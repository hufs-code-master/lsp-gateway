import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyToken } from '../src/auth.js';
import { frame, FrameDecoder } from '../src/framing.js';
import { UriMapper } from '../src/protocol.js';
import { loadConfig } from '../src/config.js';
import { createWorkspace, createWorkspaceDirectory } from '../src/workspace.js';

const secret = 'test-secret';

function token(claims: unknown): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

test('config defaults to 150 sessions and a uid pool starting at 20000', () => {
  const config = loadConfig({ LSP_TOKEN_SECRET: secret });
  assert.equal(config.maxSessions, 150);
  assert.equal(config.sessionUidBase, 20000);
  assert.equal(loadConfig({ LSP_TOKEN_SECRET: secret, LSP_SESSION_UID_BASE: '25000' }).sessionUidBase,
    25000);
  assert.throws(() => loadConfig({ LSP_TOKEN_SECRET: secret, LSP_SESSION_UID_BASE: '0' }));
});

test('token: valid signature and claims', () => {
  for (const lang of ['CPP', 'RUST']) {
    const claims = { mid: 1, cid: 2, lang, exp: 200 };
    assert.deepEqual(verifyToken(token(claims), secret, 100), claims);
  }
});

test('Rust workspace: a dependency-free binary crate matches the judge edition', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lsp-rust-test-'));
  try {
    const config = loadConfig({ LSP_TOKEN_SECRET: secret, LSP_TEMP_ROOT: root });
    const directory = await createWorkspaceDirectory(config);
    await createWorkspace(config, 'RUST', directory);
    assert.equal(await readFile(join(directory, 'main.rs'), 'utf8'), '');
    assert.equal(await readFile(join(directory, 'Cargo.toml'), 'utf8'),
      '[package]\nname = "main"\nversion = "0.1.0"\nedition = "2021"\n'
      + '\n[[bin]]\nname = "main"\npath = "main.rs"\n');
  } finally {
    await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

test('token: tampering, expiry and malformed claims are refused', () => {
  // 정상 토큰 하나를 변조 입력의 기준으로 준비
  const valid = token({ mid: 1, cid: 2, lang: 'CPP', exp: 200 });

  // 서명 변조, 만료, 다른 비밀값, 덧붙인 문자, 잘못된 클레임을 모두 거절
  assert.throws(() => verifyToken(`A${valid.slice(1)}`, secret, 100));
  assert.throws(() => verifyToken(valid, secret, 200));
  assert.throws(() => verifyToken(valid, 'wrong-secret', 100));
  assert.throws(() => verifyToken(`${valid}=`, secret, 100));
  assert.throws(() => verifyToken(token({ mid: 0, cid: 2, lang: 'CPP', exp: 200 }), secret, 100));
  assert.throws(() => verifyToken(token({ mid: 1, cid: 2, lang: 'RUBY', exp: 200 }), secret, 100));
});

test('URI mapping: nested values, workspace edits and rootPath round trip without changing source', () => {
  // 공개 작업 경로와 본문을 함께 보내 변환 범위를 확인
  const directory = resolve('test workspace', 'session-one');
  const mapper = new UriMapper(directory);
  const message = {
    jsonrpc: '2.0', id: 1, method: 'test', params: {
      rootUri: 'file:///workspace', rootPath: '/workspace',
      workspaceFolders: [{ uri: 'file:///workspace', name: 'workspace' }],
      textDocument: { uri: 'file:///workspace/main.cpp', text: 'file:///workspace' },
      changes: { 'file:///workspace/main.cpp': [{ newText: 'file:///workspace' }] },
      documentation: { kind: 'plaintext', value: 'file:///workspace' },
    },
  };

  // 내부 경로로 변환한 메시지가 본문을 보존한 채 원래 경로로 복원되는지 확인
  const mapped = mapper.map(message, true);
  const params = mapped.params as Record<string, unknown>;
  assert.equal(params.rootUri, pathToFileURL(directory).href);
  assert.equal(params.rootPath, directory);
  assert.deepEqual(JSON.parse(JSON.stringify(params.textDocument)), {
    uri: pathToFileURL(join(directory, 'main.cpp')).href, text: 'file:///workspace',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(mapper.map(mapped, false))), message);

  // 클라이언트의 작업 경로 이탈은 계속 거절
  for (const uri of ['file:///workspace-other/main.cpp', 'file:///workspace/../outside',
    'file:///workspace/%2e%2e/outside', 'file:///workspace/a%2fb', 'file://remote/workspace']) {
    assert.throws(() => mapper.map({ jsonrpc: '2.0', method: 'test', params: { uri } }, true));
  }

  // 서버가 가리키는 외부 파일의 URI는 그대로 보존
  const uri = pathToFileURL(resolve(directory, '..', 'session-other', 'main.cpp')).href;
  const mappedOutside = mapper.map({ jsonrpc: '2.0', method: 'test', params: { uri } }, false);
  assert.equal((mappedOutside.params as { uri: string }).uri, uri);
});

test('stdio framing: split headers, split UTF-8 bodies and coalesced messages', () => {
  // 여러 바이트 문자가 든 메시지와 일반 메시지를 이어 붙여 준비
  const first = JSON.stringify({ jsonrpc: '2.0', result: '한글 🐈' });
  const second = JSON.stringify({ jsonrpc: '2.0', id: 2, result: null });
  const bytes = Buffer.concat([frame(first), frame(second)]);

  // 한 바이트씩 넣어도 한 번에 넣은 경우와 같은 메시지로 복원
  const decoder = new FrameDecoder(1024);
  const messages: string[] = [];
  for (const byte of bytes) messages.push(...decoder.push(Buffer.from([byte])));
  assert.deepEqual(messages, [first, second]);
  assert.deepEqual(new FrameDecoder(1024).push(bytes), [first, second]);

  // 상한 초과, 음수, 중복 Content-Length 헤더는 거절
  assert.throws(() => new FrameDecoder(10).push(Buffer.from('Content-Length: 11\r\n\r\n')));
  assert.throws(() => new FrameDecoder(10).push(Buffer.from('Content-Length: -1\r\n\r\n')));
  assert.throws(() => new FrameDecoder(10)
    .push(Buffer.from('Content-Length: 1\r\nContent-Length: 1\r\n\r\na')));
});
