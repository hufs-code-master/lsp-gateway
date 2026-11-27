import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { LanguageConfig } from './config.js';

export function launch(
  command: string,
  spec: LanguageConfig,
  directory: string,
  uid?: number,
): ChildProcessWithoutNullStreams {
  /* 세션마다 달라지는 실행 인수를 실제 경로와 제한값으로 확정 */
  const expand = (value: string): string => value
    .replaceAll('{workspace}', directory)
    .replaceAll('{heapMb}', String(spec.heapMb))
    .replaceAll('{cpuCount}', String(spec.cpuCount));

  /* 인증 비밀값을 제외하고 서버 캐시와 소스 사본을 세션 정리 대상에 포함 */
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.LSP_TOKEN_SECRET;
  Object.assign(env, {
    HOME: directory, USERPROFILE: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
    XDG_CACHE_HOME: directory, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory,
    DOTNET_CLI_HOME: directory, DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1', NUGET_PACKAGES: `${directory}/.nuget`,
    GRADLE_USER_HOME: `${directory}/.gradle`,
    CARGO_HOME: `${directory}/.cargo`, CARGO_NET_OFFLINE: 'true',
  });

  /* 두 JVM 서버에 같은 제한을 JVM이 읽는 환경변수로 전달 */
  if (spec.jvm) {
    const javaDirectory = directory.replaceAll('\\', '/').replaceAll('"', '\\"');
    const flags = `-Xms64m -Xmx${spec.heapMb}m -XX:ActiveProcessorCount=${spec.cpuCount}`
      + ` -Duser.home="${javaDirectory}" -Djava.io.tmpdir="${javaDirectory}"`;
    env.JAVA_TOOL_OPTIONS = `${env.JAVA_TOOL_OPTIONS ?? ''} ${flags}`.trim();
  }

  /* 세션 종료 시 프로세스 트리까지 회수할 수 있는 형태로 실행 */
  return spawn(command, spec.args.map(expand), {
    cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    ...(uid === undefined ? {} : { uid, gid: uid }),
    detached: process.platform !== 'win32', windowsHide: true,
  });
}

async function waitForUidToExit(uid: number): Promise<void> {
  /* 그룹 밖의 보조 프로세스와 정리 도중 생성된 프로세스까지 확인 */
  const checked = new Set<string>();
  const deadline = Date.now() + 2000;
  for (;;) {
    const pids = (await readdir('/proc')).filter((pid) => /^\d+$/.test(pid) && !checked.has(pid));
    if (!pids.length) return;
    if (Date.now() >= deadline) throw new Error('could not confirm session processes exited');
    let live = false;
    for (const pid of pids) {
      try {
        const status = await readFile(`/proc/${pid}/status`, 'utf8');
        if (/^Uid:\s+(\d+)/m.exec(status)?.[1] === String(uid) && !/^State:\s+Z/m.test(status)) {
          // 세션 전용 uid라 그룹을 벗어난 보조 프로세스도 함께 종료
          live = true;
          process.kill(Number(pid), 'SIGKILL');
        } else {
          checked.add(pid);
        }
      } catch (error) {
        // 목록을 읽은 뒤 종료된 프로세스는 정리가 끝난 상태
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      }
    }
    if (live) await delay(50);
  }
}

export async function killTree(child: ChildProcessWithoutNullStreams, uid?: number): Promise<void> {
  /* 실행에 실패해 pid가 없는 프로세스는 정리할 대상이 없음 */
  if (!child.pid) return;

  /* 서버가 띄운 하위 프로세스까지 운영체제별 방식으로 강제 종료 */
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 }, () => done());
    });
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  } else {
    const signal = (name: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    signal('SIGTERM');
    await delay(150);
    // 부모가 먼저 끝나도 같은 프로세스 그룹의 자식까지 정리
    signal('SIGKILL');
  }

  /* 남은 파이프를 닫아 종료된 서버의 입출력이 이어지지 않게 정리 */
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();

  /* 종료를 잠시 기다리고 끝나지 않으면 정리 실패로 보고 */
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise<void>((done) => child.once('exit', () => done())), delay(2000)]);
  }
  if (child.exitCode === null && child.signalCode === null) throw new Error('process did not exit');

  /* 종료 신호가 처리되기 전에 같은 uid로 다음 세션이 시작되는 것을 방지 */
  if (uid !== undefined) await waitForUidToExit(uid);
}
