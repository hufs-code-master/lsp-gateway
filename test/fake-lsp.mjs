import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

writeFileSync(join(process.cwd(), 'fake.pid'), String(process.pid));
if (process.argv.includes('--child')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', windowsHide: true,
  });
  writeFileSync(join(process.cwd(), 'fake-child.pid'), String(child.pid));
}

let buffer = Buffer.alloc(0);
function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(header.subarray(0, 7));
  process.stdout.write(Buffer.concat([header.subarray(7), body]));
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    // 분할된 프레임이 모두 모인 메시지만 테스트 응답에 사용
    const end = buffer.indexOf('\r\n\r\n');
    if (end === -1) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);

    // 요청에는 결과를 돌려주고 클라이언트 응답은 로그 알림으로 되돌려 도달 여부를 확인
    if (message.method === 'test/crash') process.exit(1);
    if (message.id !== undefined) {
      if (message.method === undefined) {
        send({ jsonrpc: '2.0', method: 'window/logMessage', params: {
          type: 3, message: JSON.stringify(message.result),
        } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: {
          ...message.params, pid: process.pid,
        } });
      }
    } else if (message.method === 'initialized') {
      send({ jsonrpc: '2.0', id: 'configuration', method: 'workspace/configuration',
        params: { items: [] } });
    } else if (message.method === 'textDocument/didOpen') {
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
        uri: message.params.textDocument.uri, diagnostics: [{
          range, message: 'test diagnostic', relatedInformation: [{
            location: { uri: 'file:///usr/include/stdio.h', range }, message: 'system header',
          }],
        }],
      } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
