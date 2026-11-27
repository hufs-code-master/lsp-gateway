import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export const LANGUAGES = ['C', 'CPP', 'JAVA', 'PYTHON3', 'JAVASCRIPT', 'KOTLIN', 'CSHARP', 'RUST'] as const;
export type Language = (typeof LANGUAGES)[number];
export const JAVA_COMPLIANCE = '21';

export interface LanguageConfig {
  command: string;
  args: string[];
  heapMb: number;
  cpuCount: number;
  filename: string;
  jvm: boolean;
}

export interface Config {
  host: string;
  port: number;
  secret: string;
  maxSessions: number;
  sessionUidBase: number;
  idleMs: number;
  authMs: number;
  startupMs: number;
  maxMessageBytes: number;
  tempRoot: string;
  nodeTypeRoots: string[];
  languages: Record<Language, LanguageConfig>;
}

const defaults: Record<Language, LanguageConfig> = {
  C: {
    command: 'clangd', args: ['--background-index=false', '-j={cpuCount}'],
    heapMb: 0, cpuCount: 2, filename: 'main.c', jvm: false,
  },
  CPP: {
    command: 'clangd', args: ['--background-index=false', '-j={cpuCount}'],
    heapMb: 0, cpuCount: 2, filename: 'main.cpp', jvm: false,
  },
  JAVA: {
    command: 'jdtls', args: ['-data', '{workspace}/.jdtls'],
    heapMb: 768, cpuCount: 2, filename: 'Main.java', jvm: true,
  },
  PYTHON3: {
    command: 'pyright-langserver', args: ['--stdio'],
    heapMb: 0, cpuCount: 2, filename: 'main.py', jvm: false,
  },
  JAVASCRIPT: {
    command: 'typescript-language-server', args: ['--stdio'],
    heapMb: 0, cpuCount: 2, filename: 'main.js', jvm: false,
  },
  KOTLIN: {
    command: 'kotlin-language-server', args: [],
    heapMb: 768, cpuCount: 2, filename: 'Main.kt', jvm: true,
  },
  CSHARP: {
    command: 'csharp-ls', args: [],
    heapMb: 0, cpuCount: 2, filename: 'Main.cs', jvm: false,
  },
  RUST: {
    command: 'rust-analyzer', args: [],
    heapMb: 0, cpuCount: 2, filename: 'main.rs', jvm: false,
  },
};

function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${key} must be an integer >= ${min}`);
  }
  return value;
}

function strings(raw: string | undefined, fallback: string[], key: string): string[] {
  if (raw === undefined) return [...fallback];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${key} must be a JSON string array`);
  }
  return value as string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  /* 인증 비밀값이 없으면 실행 전에 중단 */
  const secret = env.LSP_TOKEN_SECRET;
  if (!secret) throw new Error('LSP_TOKEN_SECRET is required');

  /* 각 서버가 사용하는 자원 설정만 환경변수로 허용 */
  const languages = {} as Record<Language, LanguageConfig>;
  for (const language of LANGUAGES) {
    const base = defaults[language];
    const prefix = `LSP_${language}_`;
    languages[language] = {
      ...base,
      command: env[`${prefix}COMMAND`] ?? base.command,
      args: strings(env[`${prefix}ARGS`], base.args, `${prefix}ARGS`),
      heapMb: base.jvm ? integer(env, `${prefix}HEAP_MB`, base.heapMb, 64) : base.heapMb,
      cpuCount: base.jvm || language === 'C' || language === 'CPP'
        ? integer(env, `${prefix}CPU_COUNT`, base.cpuCount) : base.cpuCount,
    };
  }

  /* 공통 제한을 검증해 연결마다 같은 기준을 사용 */
  const port = integer(env, 'LSP_PORT', 3001, 0);
  if (port > 65535) throw new Error('LSP_PORT must be <= 65535');
  const maxSessions = integer(env, 'LSP_MAX_SESSIONS', 150);
  const sessionUidBase = integer(env, 'LSP_SESSION_UID_BASE', 20000);
  if (sessionUidBase + maxSessions - 1 > 0x7fffffff) {
    throw new Error('Session uids must fit in a positive signed 32-bit integer');
  }
  return {
    host: env.LSP_HOST ?? '0.0.0.0', port, secret, languages, maxSessions, sessionUidBase,
    idleMs: integer(env, 'LSP_IDLE_TIMEOUT_MS', 600_000),
    authMs: 5_000,
    startupMs: integer(env, 'LSP_STARTUP_TIMEOUT_MS', 15_000),
    maxMessageBytes: integer(env, 'LSP_MAX_MESSAGE_BYTES', 1_048_576),
    tempRoot: resolve(env.LSP_TEMP_ROOT ?? join(tmpdir(), 'hufs-lsp')),
    nodeTypeRoots: strings(env.LSP_JAVASCRIPT_TYPE_ROOTS, [], 'LSP_JAVASCRIPT_TYPE_ROOTS'),
  };
}

export async function findCommand(command: string): Promise<string | undefined> {
  /* 경로가 주어지면 그 파일만, 아니면 PATH 항목마다 후보 생성 */
  const paths = isAbsolute(command) || /[\\/]/.test(command)
    ? [resolve(command)]
    : (process.env.PATH ?? '').split(delimiter).map((entry) => join(entry, command));
  const candidates = process.platform === 'win32'
    ? paths.flatMap((candidate) => /\.(exe|com)$/i.test(candidate)
      ? [candidate] : [candidate, `${candidate}.exe`, `${candidate}.com`])
    : paths;

  /* 실행 권한이 있는 첫 후보를 사용하고 없으면 해당 언어를 비활성으로 처리 */
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch { /* 접근할 수 없는 후보는 다음 PATH 항목으로 넘김 */ }
  }
  return undefined;
}

export async function availableLanguages(config: Config): Promise<Map<Language, string>> {
  /* 실행 가능한 명령이 있는 언어만 연결에 허용 */
  const available = new Map<Language, string>();
  for (const language of LANGUAGES) {
    // 설정한 명령을 찾지 못해도 다른 언어의 실행은 허용
    const spec = config.languages[language];
    const executable = await findCommand(spec.command);
    if (executable) {
      available.set(language, executable);
      console.info(`${language}: available (${executable})`);
    } else {
      console.warn(`${language}: unavailable (command not found: ${spec.command})`);
    }
  }
  return available;
}
