import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { verifyToken, type Claims } from './auth.js';
import { availableLanguages, type Config, type Language } from './config.js';
import { FrameDecoder, frame } from './framing.js';
import { UriMapper, parseRpc, type RpcMessage } from './protocol.js';
import { DocumentMirror, createWorkspace, createWorkspaceDirectory, removeWorkspace } from './workspace.js';
import { killTree, launch } from './process.js';

export const CLOSE = {
  protocol: 4400, auth: 4401, unavailable: 4402, capacity: 4403,
  replaced: 4404, idle: 4405, server: 4406, overflow: 4408,
} as const;

const isolateSessions = process.platform === 'linux' && process.getuid?.() === 0;

const clientMethods = new Set([
  'initialize', 'initialized', 'shutdown', 'exit', '$/cancelRequest',
  'textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose',
  'textDocument/completion', 'completionItem/resolve', 'textDocument/hover',
  'textDocument/signatureHelp',
]);

function dataBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

class Session {
  claims: Claims | undefined;
  closing = false;
  private ready = false;
  private authenticating = false;
  private uid: number | undefined;
  private directory: string | undefined;
  private child: ChildProcessWithoutNullStreams | undefined;
  private mapper: UriMapper | undefined;
  private mirror: DocumentMirror | undefined;
  private starting: Promise<void> = Promise.resolve();
  private queue: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private queuedMessages = 0;
  private stopped: Promise<void> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private startupTimer: NodeJS.Timeout | undefined;
  private readonly authTimer: NodeJS.Timeout;

  constructor(private readonly gateway: Gateway, private readonly socket: WebSocket) {
    this.authTimer = setTimeout(() => this.fail(CLOSE.auth, 'auth failed'), gateway.config.authMs);
    socket.on('message', (data, binary) => this.message(dataBuffer(data), binary));
    socket.on('close', () => this.fail(1000, 'closed'));
    socket.on('error', () => this.fail(CLOSE.protocol, 'connection error'));
  }

  private fail(code: number, reason: string): void {
    void this.stop(code, reason).catch(() => this.gateway.cleanupFailed());
  }

  private message(data: Buffer, binary: boolean): void {
    /* 종료 중인 세션과 텍스트가 아닌 입력은 전달 전에 차단 */
    if (this.closing) return;
    if (binary) {
      this.fail(this.ready ? CLOSE.protocol : CLOSE.auth, this.ready ? 'text required' : 'auth failed');
      return;
    }

    /* 인증과 서버 준비가 끝난 연결만 LSP 메시지 처리에 진입 */
    if (!this.ready) {
      // 인증 뒤 서버를 시작하는 동안 들어온 메시지는 순서를 보장할 수 없어 거부
      if (this.authenticating) {
        this.fail(CLOSE.protocol, 'wait for ready');
        return;
      }

      // 첫 메시지의 인증 실패는 언어 서버를 시작하기 전에 차단
      clearTimeout(this.authTimer);
      try {
        const message: unknown = JSON.parse(data.toString('utf8'));
        if (typeof message !== 'object' || message === null
          || (message as { type?: unknown }).type !== 'auth'
          || typeof (message as { token?: unknown }).token !== 'string') {
          throw new Error('auth failed');
        }
        this.claims = verifyToken((message as { token: string }).token, this.gateway.config.secret);
      } catch {
        this.fail(CLOSE.auth, 'auth failed');
        return;
      }

      // 서버 준비가 끝나기 전에는 후속 메시지를 받지 않음
      this.authenticating = true;
      this.startupTimer = setTimeout(() => this.fail(CLOSE.unavailable, 'language unavailable'),
        this.gateway.config.startupMs);
      this.starting = this.start();
      void this.starting.catch((error: unknown) => {
        const refusal = error instanceof Refusal ? error : undefined;
        this.fail(refusal?.code ?? CLOSE.unavailable, refusal?.message ?? 'language unavailable');
      });
      return;
    }

    /* 입력 대기열을 제한해 느린 서버가 메모리를 계속 점유하지 않도록 처리 */
    this.touch();
    this.queuedBytes += data.length;
    this.queuedMessages++;
    if (this.queuedBytes > this.gateway.config.maxMessageBytes * 2 || this.queuedMessages > 128) {
      this.fail(CLOSE.overflow, 'client too fast');
      return;
    }

    /* 문서 반영과 서버 전달 순서를 유지하고 허용하지 않은 메서드는 이 연결에서 거절 */
    this.queue = this.queue.then(async () => {
      // 서버가 보낸 요청의 응답은 메서드 제한 없이 전달
      if (this.closing) return;
      const message = parseRpc(data.toString('utf8'));
      if (typeof message.method === 'string' && !clientMethods.has(message.method)) {
        if ('id' in message) {
          this.socket.send(JSON.stringify({
            jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' },
          }));
        }
        return;
      }

      const mapped = this.mapper!.map(message, true);
      if (this.claims!.lang === 'RUST' && mapped.method === 'initialize') {
        // 저장 알림이 없어 낡은 cargo 진단이 남지 않도록 native 진단만 사용
        (mapped.params as RpcMessage).initializationOptions = {
          checkOnSave: false,
          cargo: { buildScripts: { enable: false } },
          procMacro: { enable: false },
        };
      }

      // 파일 상태를 먼저 맞춰 서버가 디스크를 읽어도 최신 본문을 사용
      await this.mirror!.apply(mapped);
      if (this.closing) return;

      // 내부 경로로 늘어난 크기까지 확인한 뒤 stdio 프레임으로 전달
      const encoded = JSON.stringify(mapped);
      if (Buffer.byteLength(encoded) > this.gateway.config.maxMessageBytes) {
        throw new Error('message too large after URI mapping');
      }
      await new Promise<void>((done, reject) => {
        this.child!.stdin.write(frame(encoded), (error) => error ? reject(error) : done());
      });
    }).catch(() => this.fail(CLOSE.protocol, 'invalid LSP message')).finally(() => {
      this.queuedBytes -= data.length;
      this.queuedMessages--;
    });
  }

  private touch(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.fail(CLOSE.idle, 'idle timeout'),
      this.gateway.config.idleMs);
  }

  private async start(): Promise<void> {
    /* 회원 교체와 용량 확인을 거쳐 실행할 명령 확보 */
    const claims = this.claims!;
    const { command, uid } = await this.gateway.admit(this, claims);
    this.uid = uid;
    if (this.closing) return;

    /* 세션 전용 작업 경로를 만들고 그사이 종료되면 중단 */
    const config = this.gateway.config;
    const spec = config.languages[claims.lang];
    const owner = isolateSessions ? uid : undefined;
    this.directory = await createWorkspaceDirectory(config, owner);
    await createWorkspace(config, claims.lang, this.directory, owner);
    if (this.closing) return;

    /* 경로 변환기와 문서 사본을 준비한 뒤 언어 서버 실행 */
    this.mapper = new UriMapper(this.directory);
    this.mirror = new DocumentMirror(this.directory, spec, config.maxMessageBytes, owner);
    this.child = launch(command, spec, this.directory, owner);

    /* 서버 출력을 공개 경로로 바꿔 전달하고 클라이언트가 밀리면 세션 종료 */
    const decoder = new FrameDecoder(config.maxMessageBytes);
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.closing) return;
      try {
        for (const raw of decoder.push(chunk)) {
          const mapped = JSON.stringify(this.mapper!.map(parseRpc(raw), false));
          if (!this.ready || this.socket.readyState !== WebSocket.OPEN
            || Buffer.byteLength(mapped) > config.maxMessageBytes
            || this.socket.bufferedAmount + Buffer.byteLength(mapped) > config.maxMessageBytes * 2) {
            throw new Error('server output overflow');
          }
          this.socket.send(mapped, (error) => {
            if (error) this.fail(CLOSE.server, 'language server stopped');
          });
        }
      } catch {
        this.fail(CLOSE.server, 'invalid server message');
      }
    });

    /* 참가자 소스가 담길 수 있는 서버 로그는 버리고 스트림 오류는 세션 종료로 처리 */
    this.child.stderr.resume();
    this.child.on('error', () => this.fail(CLOSE.unavailable, 'language unavailable'));
    this.child.on('exit', () => this.fail(CLOSE.server, 'language server stopped'));
    this.child.stdout.on('error', () => this.fail(CLOSE.server, 'language server stopped'));
    this.child.stderr.on('error', () => this.fail(CLOSE.server, 'language server stopped'));
    this.child.stdin.on('error', () => this.fail(CLOSE.server, 'language server stopped'));

    /* 실행 실패가 시작 오류로 이어지도록 프로세스 생성까지 대기 */
    await new Promise<void>((done, reject) => {
      this.child!.once('spawn', done);
      this.child!.once('error', reject);
    });

    /* 시작 제한 시간을 해제하고 클라이언트에 준비 완료 알림 */
    if (this.closing) return;
    clearTimeout(this.startupTimer);
    this.ready = true;
    this.socket.send(JSON.stringify({ type: 'ready' }));
    this.touch();
  }

  stop(code: number, reason: string): Promise<void> {
    /* 중복 종료가 같은 정리 작업을 공유하도록 상태와 타이머를 먼저 확정 */
    if (this.stopped) return this.stopped;
    this.closing = true;
    clearTimeout(this.authTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.startupTimer);

    /* 응답하지 않는 소켓도 제한 시간 뒤 회수 */
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code, reason);
    const forceClose = setTimeout(() => this.socket.terminate(), 1000);
    forceClose.unref();
    this.socket.once('close', () => clearTimeout(forceClose));

    /* 프로세스와 파일이 정리된 세션만 용량을 반납 */
    this.stopped = (async () => {
      // 시작 작업이 만든 자원을 빠뜨리지 않도록 완료까지 대기
      await this.starting.catch(() => undefined);

      // stdin을 읽지 않는 서버도 정리할 수 있도록 프로세스를 먼저 종료
      if (this.child) await killTree(this.child, isolateSessions ? this.uid : undefined);
      await this.queue;

      // 대기 중인 파일 쓰기가 끝난 뒤 디렉터리와 용량을 회수
      if (this.directory) await removeWorkspace(this.directory);
      this.gateway.release(this, this.uid);
    })();
    return this.stopped;
  }
}

class Refusal extends Error {
  constructor(readonly code: number, reason: string) { super(reason); }
}

export class Gateway {
  readonly http: Server;
  private readonly ws: WebSocketServer;
  private readonly connections = new Set<Session>();
  private readonly assignedUids = new Set<number>();
  private readonly members = new Map<number, Session>();
  private admission: Promise<unknown> = Promise.resolve();
  private shuttingDown = false;
  private cleanupError = false;
  private shutdown: Promise<void> | undefined;

  constructor(readonly config: Config, private readonly commands: Map<Language, string>) {
    /* 상태 확인 경로만 응답하고 느린 HTTP 요청은 제한 시간으로 차단 */
    this.http = createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/healthz') {
        response.writeHead(this.shuttingDown || this.cleanupError ? 503 : 200,
          { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(this.shuttingDown || this.cleanupError ? 'unhealthy\n' : 'ok\n');
      } else {
        response.writeHead(request.url === '/lsp' ? 426 : 404);
        response.end();
      }
    });
    this.http.headersTimeout = 10_000;
    this.http.requestTimeout = 10_000;

    /* LSP 업그레이드만 받고 연결 수가 상한을 넘으면 세션 없이 바로 종료 */
    this.ws = new WebSocketServer({
      noServer: true, maxPayload: config.maxMessageBytes, perMessageDeflate: false,
    });
    this.http.on('upgrade', (request, socket, head) => {
      if (request.method !== 'GET' || request.url !== '/lsp' || this.shuttingDown) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      this.ws.handleUpgrade(request, socket, head, (client) => {
        if (this.connections.size >= config.maxSessions * 2) {
          client.on('error', () => undefined);
          client.close(CLOSE.capacity, 'capacity reached');
          const timer = setTimeout(() => client.terminate(), 1000);
          timer.unref();
          client.once('close', () => clearTimeout(timer));
          return;
        }
        this.connections.add(new Session(this, client));
      });
    });
  }

  static async create(config: Config): Promise<Gateway> {
    return new Gateway(config, await availableLanguages(config));
  }

  async listen(): Promise<AddressInfo> {
    await new Promise<void>((done, reject) => {
      this.http.once('error', reject);
      this.http.listen(this.config.port, this.config.host, () => {
        this.http.off('error', reject);
        done();
      });
    });
    if (!isolateSessions) console.info('Session uid isolation is off (requires Linux and uid 0).');
    return this.http.address() as AddressInfo;
  }

  admit(session: Session, claims: Claims): Promise<{ command: string; uid: number }> {
    const result = this.admission.then(async () => {
      // 같은 회원의 기존 세션을 먼저 회수하고 그사이 종료됐는지 다시 확인
      if (session.closing || this.shuttingDown) throw new Refusal(CLOSE.server, 'gateway stopping');
      const previous = this.members.get(claims.mid);
      if (previous) await previous.stop(CLOSE.replaced, 'session replaced');
      if (session.closing || this.shuttingDown) throw new Refusal(CLOSE.server, 'gateway stopping');

      // 실행할 수 없는 언어에는 uid를 배정하지 않음
      const command = this.commands.get(claims.lang);
      if (!command) throw new Refusal(CLOSE.unavailable, 'language unavailable');

      // 언어에 관계없이 정리가 끝난 uid만 새 세션에 배정
      const { sessionUidBase, maxSessions } = this.config;
      for (let uid = sessionUidBase; uid < sessionUidBase + maxSessions; uid++) {
        if (this.assignedUids.has(uid)) continue;
        this.assignedUids.add(uid);
        this.members.set(claims.mid, session);
        return { command, uid };
      }
      throw new Refusal(CLOSE.capacity, 'capacity reached');
    });
    this.admission = result.catch(() => undefined);
    return result;
  }

  release(session: Session, uid: number | undefined): void {
    if (uid !== undefined) this.assignedUids.delete(uid);
    this.connections.delete(session);
    if (session.claims && this.members.get(session.claims.mid) === session) {
      this.members.delete(session.claims.mid);
    }
  }

  cleanupFailed(): void {
    this.cleanupError = true;
    console.error('Session cleanup failed; capacity retained. Check the temporary volume.');
  }

  close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.shuttingDown = true;
    this.shutdown = (async () => {
      // 새 연결을 막고 모든 세션의 정리가 끝날 때까지 대기
      const httpClosed = new Promise<void>((done) => this.http.close(() => done()));
      this.http.closeIdleConnections();
      const results = await Promise.allSettled([...this.connections]
        .map((session) => session.stop(1001, 'gateway stopping')));
      await new Promise<void>((done) => this.ws.close(() => done()));
      await httpClosed;

      // 정리하지 못한 세션이 하나라도 있으면 종료 실패로 보고
      if (results.some((result) => result.status === 'rejected') || this.cleanupError) {
        throw new Error('gateway shutdown could not clean every session');
      }
    })();
    return this.shutdown;
  }
}
