import { loadConfig } from './config.js';
import { Gateway } from './gateway.js';

try {
  // 세션 파일을 다른 사용자가 읽지 못하게 막은 뒤 게이트웨이 시작
  process.umask(0o077);
  const gateway = await Gateway.create(loadConfig());
  const address = await gateway.listen();
  console.info(`LSP gateway listening on ${address.address}:${address.port}`);

  // 종료 신호가 반복돼도 세션 정리는 한 번만 실행
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void gateway.close().catch(() => {
      console.error('Gateway shutdown failed; check the temporary volume.');
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Gateway startup failed');
  process.exitCode = 1;
}
