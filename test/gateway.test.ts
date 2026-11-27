import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs, { chmod, mkdtemp, readdir, readFile, rmdir, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, type RawData } from 'ws';
import { Gateway, CLOSE } from '../src/gateway.js';
import { loadConfig, LANGUAGES, type Config, type Language } from '../src/config.js';

const secret = 'bridge-test-secret';
const fake = resolve('test/fake-lsp.mjs');

function token(mid: number, lang: Language = 'CPP'): string {
  const payload = Buffer.from(JSON.stringify({ mid, cid: 7, lang,
    exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

class Client {
  readonly socket: WebSocket;
  readonly closed: Promise<{ code: number; reason: string }>;
  private messages: string[] = [];
  private waiting: ((message: string) => void) | undefined;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.closed = new Promise((done) => this.socket.once('close', (code, reason) =>
      done({ code, reason: reason.toString() })));
    this.socket.on('message', (data: RawData) => {
      const value = data.toString();
      if (this.waiting) {
        const waiting = this.waiting;
        this.waiting = undefined;
        waiting(value);
      } else this.messages.push(value);
    });
    this.socket.on('error', () => undefined);
  }

  async open(): Promise<void> {
    await new Promise<void>((done, reject) => {
      this.socket.once('open', done);
      this.socket.once('error', reject);
    });
  }

  send(value: unknown): void { this.socket.send(JSON.stringify(value)); }

  async receive(): Promise<unknown> {
    const queued = this.messages.shift();
    const raw = queued ?? await new Promise<string>((done, reject) => {
      const timer = setTimeout(() => reject(new Error('message timeout')), 5000);
      this.waiting = (message) => { clearTimeout(timer); done(message); };
      void this.closed.then(({ code, reason }) => {
        clearTimeout(timer);
        reject(new Error(`socket closed before message: ${code} ${reason}`));
      });
    });
    return JSON.parse(raw) as unknown;
  }
}

async function fixture(t: TestContext, overrides: Partial<Config> = {}, cleanupFailure = false) {
  /* 실제 자식 프로세스로 경로 매핑과 정리를 확인할 환경 준비 */
  const root = await mkdtemp(join(tmpdir(), 'lsp-test-'));
  const config = loadConfig({ LSP_TOKEN_SECRET: secret, LSP_TEMP_ROOT: root });
  for (const language of LANGUAGES) {
    config.languages[language].command = process.execPath;
    config.languages[language].args = [fake, '--child'];
  }
  Object.assign(config, { host: '127.0.0.1', port: 0, idleMs: 10_000 }, overrides);

  /* 테스트가 끝나면 프로세스와 임시 파일이 모두 회수되는지 확인 */
  const gateway = await Gateway.create(config);
  const address = await gateway.listen();
  const clients: Client[] = [];
  t.after(async () => {
    if (cleanupFailure) {
      await assert.rejects(gateway.close(), /could not clean every session/);
      for (const name of await sessionNames(root)) await fs.rm(join(root, name), { recursive: true });
    } else {
      await gateway.close();
    }
    clients.forEach((client) => client.socket.terminate());
    assert.deepEqual(await sessionNames(root), []);
    await rmdir(root);
  });

  /* 연결마다 별도 클라이언트를 만들어 인증과 교체 흐름을 재현 */
  async function connect(mid?: number, lang: Language = 'CPP'): Promise<Client> {
    // 소켓이 열린 다음에만 인증 메시지를 전송
    const client = new Client(`ws://127.0.0.1:${address.port}/lsp`);
    clients.push(client);
    await client.open();
    if (mid !== undefined) client.send({ type: 'auth', token: token(mid, lang) });
    return client;
  }
  async function refused(mid: number, lang?: Language): Promise<number> {
    const client = await connect(mid, lang);
    return (await client.closed).code;
  }
  return { root, gateway, config, connect, refused, port: address.port };
}

async function sessionNames(root: string): Promise<string[]> {
  /* 목록 권한은 테스트의 정리 검증 동안에만 일시 허용 */
  const mode = (await stat(root)).mode & 0o777;
  if (mode & 0o400) return readdir(root);
  await chmod(root, mode | 0o400);
  try {
    return await readdir(root);
  } finally {
    await chmod(root, mode);
  }
}

function beforeRemoval(t: TestContext, wait: () => Promise<void>): () => void {
  const remove = fs.rm;
  const mocked = t.mock.method(fs, 'rm', async (...args: Parameters<typeof remove>) => {
    await wait();
    await remove(...args);
  });
  syncBuiltinESMExports();
  return () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
}

async function eventually(check: () => Promise<boolean>, timeout = 6000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('condition did not become true');
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('bridge maps requests and diagnostics, mirrors source, then cleans the process tree',
  { timeout: 15_000 }, async (t) => {
    // 인증 후 내부 경로가 공개 경로로 복원되는지 확인
    const { root, connect } = await fixture(t);
    const client = await connect(1);
    assert.deepEqual(await client.receive(), { type: 'ready' });
    client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      rootUri: 'file:///workspace', rootPath: '/workspace',
      workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
    } });
    const response = await client.receive() as { result: { rootUri: string; pid: number } };
    assert.equal(response.result.rootUri, 'file:///workspace');

    // 세션 디렉터리의 초기 설정 파일과 실제 프로세스 실행 확인
    const [name] = await sessionNames(root);
    const directory = join(root, name!);
    assert.equal(await readFile(join(directory, 'compile_flags.txt'), 'utf8'), '-std=c++17\n');
    const pid = response.result.pid;
    const childPid = Number(await readFile(join(directory, 'fake-child.pid'), 'utf8'));
    assert.ok(running(pid));
    assert.ok(running(childPid));

    // 본문의 URI 문자열은 바꾸지 않고 실제 파일에 반영
    client.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: {
      uri: 'file:///workspace/main.cpp', languageId: 'cpp', version: 1,
      text: 'file:///workspace\n한글',
    } } });
    const diagnostics = await client.receive() as { params: { uri: string } };
    assert.equal(diagnostics.params.uri, 'file:///workspace/main.cpp');
    assert.equal(await readFile(join(directory, 'main.cpp'), 'utf8'), 'file:///workspace\n한글');

    // 전체 본문 변경이 다음 요청보다 먼저 디스크에 반영되는지 확인
    client.send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: {
      textDocument: { uri: 'file:///workspace/main.cpp', version: 2 },
      contentChanges: [{ text: 'file:///workspace\n수정' }],
    } });
    client.send({ jsonrpc: '2.0', id: 2, method: 'textDocument/hover', params: {} });
    await client.receive();
    assert.equal(await readFile(join(directory, 'main.cpp'), 'utf8'), 'file:///workspace\n수정');

    // 연결 종료 뒤 자식 프로세스까지 회수되는지 확인
    client.socket.close();
    await client.closed;
    await eventually(async () => (await sessionNames(root)).length === 0);
    await eventually(async () => !running(pid) && !running(childPid));
  });

test('same member replaces its old session even at global capacity', { timeout: 15_000 }, async (t) => {
  // 전역 용량을 채운 상태에서 같은 회원의 재연결을 준비
  const { connect, root } = await fixture(t, { maxSessions: 1 });
  const first = await connect(10);
  assert.deepEqual(await first.receive(), { type: 'ready' });
  const [oldDirectory] = await sessionNames(root);

  // 기존 세션을 먼저 회수해야 새 언어의 세션이 생성되는지 확인
  const second = await connect(10, 'JAVA');
  assert.equal((await first.closed).code, CLOSE.replaced);
  assert.deepEqual(await second.receive(), { type: 'ready' });
  const directories = await sessionNames(root);
  assert.equal(directories.length, 1);
  assert.notEqual(directories[0], oldDirectory);
});

test('Rust initialization fixes native diagnostics and disables cargo checks and macro processes',
  { timeout: 15_000 }, async (t) => {
    const { connect } = await fixture(t);
    const client = await connect(1, 'RUST');
    assert.deepEqual(await client.receive(), { type: 'ready' });

    // 옵션을 생략하거나 반대로 요청해도 같은 값으로 고정되는지 확인
    for (const initializationOptions of [undefined, {
      checkOnSave: true, cargo: { buildScripts: { enable: true } },
      procMacro: { enable: true },
    }]) {
      client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        rootUri: 'file:///workspace', capabilities: { textDocument: { completion: {} } },
        initializationOptions,
      } });
      const response = await client.receive() as { result: {
        rootUri: string; capabilities: unknown; initializationOptions: unknown;
      } };
      assert.equal(response.result.rootUri, 'file:///workspace');
      assert.deepEqual(response.result.capabilities, { textDocument: { completion: {} } });
      assert.deepEqual(response.result.initializationOptions, {
        checkOnSave: false, cargo: { buildScripts: { enable: false } },
        procMacro: { enable: false },
      });
    }
  });

test('uid pool fills one global cap and reuses a uid only after workspace cleanup',
  { timeout: 15_000 }, async (t) => {
    const { refused, config, gateway, root } = await fixture(t, {
      maxSessions: 2, sessionUidBase: 25000,
    });
    const admit = t.mock.method(gateway, 'admit');
    const lastUid = async () => (await admit.mock.calls.at(-1)!.result!).uid;
    // 작업 파일 준비를 실패시켜 자식 프로세스 없이 정리 시점을 제어
    config.languages.CPP.filename = join('missing', 'main.cpp');
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const pending = [first.promise, second.promise];
    const restore = beforeRemoval(t, async () => { await pending.shift(); });
    try {
      assert.equal(await refused(1), CLOSE.unavailable);
      assert.equal(await lastUid(), 25000);
      assert.equal(await refused(2), CLOSE.unavailable);
      assert.equal(await lastUid(), 25001);

      // 소켓이 닫혀도 정리 중인 두 세션이 전역 용량을 점유
      assert.equal(await refused(3, 'JAVA'), CLOSE.capacity);
      assert.equal((await sessionNames(root)).length, 2);

      // 첫 회원이 다시 입장하면 정리를 마친 uid만 재사용
      first.resolve();
      assert.equal(await refused(1), CLOSE.unavailable);
      assert.equal(await lastUid(), 25000);
    } finally {
      first.resolve();
      second.resolve();
      restore();
    }
  });

test('failed workspace cleanup retains the uid and reports an unhealthy gateway',
  { timeout: 15_000 }, async (t) => {
    const { refused, config, root, port } = await fixture(t, { maxSessions: 1 }, true);
    config.languages.CPP.filename = join('missing', 'main.cpp');
    const restore = beforeRemoval(t, async () => { throw new Error('removal failed'); });
    try {
      assert.equal(await refused(1), CLOSE.unavailable);
      await eventually(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).status === 503);
      assert.equal(await refused(2), CLOSE.capacity);
      assert.equal((await sessionNames(root)).length, 1);
    } finally {
      restore();
    }
  });

test('idle timeout kills the server and removes participant source',
  { timeout: 15_000 }, async (t) => {
    // 유휴 종료 대상이 될 실제 프로세스와 소스 파일 준비
    const { connect, root } = await fixture(t, { idleMs: 300 });
    const client = await connect(1);
    assert.deepEqual(await client.receive(), { type: 'ready' });
    client.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: {
      uri: 'file:///workspace/main.cpp', languageId: 'cpp', version: 1, text: 'int main() {}',
    } } });
    await client.receive();
    client.send({ jsonrpc: '2.0', id: 1, method: 'textDocument/hover', params: {} });
    const response = await client.receive() as { result: { pid: number } };

    // 시간 초과 뒤 소스와 프로세스를 함께 회수하는지 확인
    assert.equal((await client.closed).code, CLOSE.idle);
    await eventually(async () => (await sessionNames(root)).length === 0);
    assert.equal(running(response.result.pid), false);
  });

test('auth timeout, bad auth, unavailable commands and unexpected routes are refused',
  { timeout: 15_000 }, async (t) => {
    // 인증되지 않은 연결은 프로세스를 만들기 전에 종료
    const { languages } = loadConfig({
      LSP_TOKEN_SECRET: secret, LSP_CSHARP_COMMAND: resolve('test', 'missing-language-server'),
    });
    const { connect, refused, port, root } = await fixture(t, { authMs: 100, languages });
    const idle = await connect();
    assert.equal((await idle.closed).code, CLOSE.auth);
    const invalid = await connect();
    invalid.send({ type: 'auth', token: 'tampered.token' });
    assert.equal((await invalid.closed).code, CLOSE.auth);

    // 실행 파일을 찾지 못한 언어로 인증하면 서버를 띄우지 않고 거절
    assert.equal(await refused(2, 'CSHARP'), CLOSE.unavailable);

    // 잘못된 요청 뒤에도 게이트웨이 상태와 빈 작업 경로를 유지
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/lsp`)).status, 426);
    assert.deepEqual(await sessionNames(root), []);
  });

test('disallowed methods are refused while the session and client responses stay usable',
  { timeout: 15_000 }, async (t) => {
    // 허용 목록 밖의 요청은 세션 종료 없이 메서드 오류로 응답
    const { connect } = await fixture(t);
    const client = await connect(1);
    assert.deepEqual(await client.receive(), { type: 'ready' });
    client.send({ jsonrpc: '2.0', id: 0, method: 'workspace/executeCommand', params: {} });
    assert.deepEqual(await client.receive(), {
      jsonrpc: '2.0', id: 0, error: { code: -32601, message: 'Method not found' },
    });

    // 허용 목록 밖의 알림을 무시한 뒤에도 정상 요청을 전달
    client.send({ jsonrpc: '2.0', method: 'textDocument/didSave', params: {
      textDocument: { uri: 'file:///outside/main.cpp' },
    } });
    client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const response = await client.receive() as { id: number; result: { pid: number } };
    assert.equal(response.id, 1);
    assert.ok(response.result.pid);
    assert.equal(client.socket.readyState, WebSocket.OPEN);

    // 서버가 보낸 요청의 응답은 메서드 없이도 서버에 도달
    client.send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    const request = await client.receive() as { id: string; method: string };
    assert.equal(request.method, 'workspace/configuration');
    client.send({ jsonrpc: '2.0', id: request.id, result: [] });
    const acknowledgement = await client.receive() as { params: { message: string } };
    assert.deepEqual(JSON.parse(acknowledgement.params.message), []);
  });

test('a diagnostic with a system header URI preserves the session',
  { timeout: 15_000 }, async (t) => {
    // 실제 진단처럼 작업 파일과 외부 헤더 위치를 함께 수신
    const { connect } = await fixture(t);
    const client = await connect(1);
    assert.deepEqual(await client.receive(), { type: 'ready' });
    client.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: {
      uri: 'file:///workspace/main.cpp', languageId: 'cpp', version: 1, text: '#include <stdio.h>',
    } } });
    const diagnostic = await client.receive() as { params: {
      uri: string; diagnostics: { relatedInformation: { location: { uri: string } }[] }[];
    } };
    assert.equal(diagnostic.params.uri, 'file:///workspace/main.cpp');
    assert.equal(diagnostic.params.diagnostics[0]!.relatedInformation[0]!.location.uri,
      'file:///usr/include/stdio.h');

    // 외부 URI를 전달한 뒤에도 같은 연결에서 후속 요청 처리
    client.send({ jsonrpc: '2.0', id: 1, method: 'textDocument/hover', params: {} });
    const response = await client.receive() as { id: number; result: { pid: number } };
    assert.equal(response.id, 1);
    assert.ok(response.result.pid);
    assert.equal(client.socket.readyState, WebSocket.OPEN);
  });
