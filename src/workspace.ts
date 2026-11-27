import { constants } from 'node:fs';
import { chmod, chown, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JAVA_COMPLIANCE, type Config, type Language, type LanguageConfig } from './config.js';
import type { RpcMessage } from './protocol.js';

export async function createWorkspaceDirectory(config: Config, uid?: number): Promise<string> {
  /* 임시 루트는 세션이 자기 경로로 진입하는 데 필요한 권한만 허용 */
  const mode = uid === undefined ? 0o300 : 0o711;
  await mkdir(config.tempRoot, { recursive: true, mode });
  if (uid === undefined) {
    await chmod(config.tempRoot, mode);
  } else {
    // 공유 임시 경로에서 링크를 따라 다른 디렉터리의 권한을 바꾸지 않도록 제한
    const root = await open(config.tempRoot, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await root.chown(0, 0);
      await root.chmod(mode);
    } finally {
      await root.close();
    }
  }
  return mkdtemp(join(config.tempRoot, 'session-'));
}

export async function createWorkspace(
  config: Config,
  language: Language,
  directory: string,
  uid?: number,
): Promise<void> {
  /* 언어 서버가 단일 파일 프로젝트로 인식하도록 언어별 설정 파일 구성 */
  const files: Record<string, string> = { [config.languages[language].filename]: '' };
  if (language === 'C' || language === 'CPP') {
    files['compile_flags.txt'] = `-std=${language === 'C' ? 'c17' : 'c++17'}\n`;
  }
  if (language === 'JAVA') {
    await mkdir(join(directory, '.settings'), { mode: 0o700 });
    files['.project'] = '<projectDescription>\n'
      + '  <name>Main</name>\n'
      + '  <buildSpec><buildCommand><name>org.eclipse.jdt.core.javabuilder</name>'
      + '<arguments /></buildCommand></buildSpec>\n'
      + '  <natures><nature>org.eclipse.jdt.core.javanature</nature></natures>\n'
      + '</projectDescription>\n';
    files['.classpath'] = '<classpath>\n'
      + '  <classpathentry kind="src" path="" excluding=".jdtls/**|.jdtls-config/**|.classes/**" />\n'
      + '  <classpathentry kind="con" path="org.eclipse.jdt.launching.JRE_CONTAINER/'
      + `org.eclipse.jdt.internal.debug.ui.launcher.StandardVMType/JavaSE-${JAVA_COMPLIANCE}" />\n`
      + '  <classpathentry kind="output" path=".classes" />\n'
      + '</classpath>\n';
    // 실행 JDK뿐 아니라 프로젝트의 문법과 API 수준도 채점 환경에 맞춤
    files['.settings/org.eclipse.jdt.core.prefs'] = 'eclipse.preferences.version=1\n'
      + `org.eclipse.jdt.core.compiler.compliance=${JAVA_COMPLIANCE}\n`
      + `org.eclipse.jdt.core.compiler.source=${JAVA_COMPLIANCE}\n`
      + `org.eclipse.jdt.core.compiler.codegen.targetPlatform=${JAVA_COMPLIANCE}\n`
      + 'org.eclipse.jdt.core.compiler.release=enabled\n'
      + 'org.eclipse.jdt.core.compiler.problem.enablePreviewFeatures=disabled\n';
  }
  if (language === 'JAVASCRIPT') {
    files['jsconfig.json'] = JSON.stringify({
      compilerOptions: {
        allowJs: true, checkJs: true, noEmit: true, target: 'ES2022',
        module: 'NodeNext', moduleResolution: 'NodeNext',
        ...(config.nodeTypeRoots.length ? { typeRoots: config.nodeTypeRoots, types: ['node'] } : {}),
      },
      include: ['main.js'], typeAcquisition: { enable: false },
    });
  }
  if (language === 'CSHARP') {
    // 채점 서버와 같은 .NET 10 기본 언어 버전, 암시적 using, nullable 설정으로 분석
    files['Main.csproj'] = '<Project Sdk="Microsoft.NET.Sdk">\n'
      + '  <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework>'
      + '<ImplicitUsings>enable</ImplicitUsings><Nullable>annotations</Nullable>'
      + '<EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>\n'
      + '  <ItemGroup><Compile Include="Main.cs" /></ItemGroup>\n</Project>\n';
    files['NuGet.Config'] = '<configuration><packageSources><clear /></packageSources></configuration>\n';
  }
  if (language === 'RUST') {
    // 채점 서버가 rustc에 edition 2021을 명시하므로 같은 에디션으로 분석
    files['Cargo.toml'] = '[package]\nname = "main"\nversion = "0.1.0"\nedition = "2021"\n'
      + '\n[[bin]]\nname = "main"\npath = "main.rs"\n';
  }

  /* 초기 파일을 모두 준비한 뒤 세션 디렉터리의 소유권을 마지막에 이전 */
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(directory, name), text, { mode: 0o600 });
  }
  if (uid !== undefined) {
    for (const name of await readdir(directory, { recursive: true })) {
      await chown(join(directory, name), uid, uid);
    }
    await chown(directory, uid, uid);
  }
}

export async function removeWorkspace(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export class DocumentMirror {
  private text = '';
  private opened = false;

  constructor(
    private readonly directory: string,
    private readonly spec: LanguageConfig,
    private readonly maxBytes: number,
    private readonly uid?: number,
  ) {}

  private async write(text: string): Promise<void> {
    const path = join(this.directory, this.spec.filename);
    if (this.uid === undefined) return writeFile(path, text, { mode: 0o600 });

    /* 세션이 경로를 교체해도 root는 직접 연 파일에만 기록 */
    let file;
    let created = false;
    try {
      file = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      file = await open(path, 'wx', 0o600);
      created = true;
    }
    try {
      if (created) {
        await file.chown(this.uid, this.uid);
      } else {
        // 다른 파일과 연결된 경로가 root 권한으로 덮어써지는 것을 방지
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== this.uid || stat.nlink !== 1) {
          throw new Error('unexpected document file');
        }
        await file.truncate(0);
      }
      await file.writeFile(text);
    } finally {
      await file.close();
    }
  }

  async apply(message: RpcMessage): Promise<void> {
    /* 단일 문서의 열기와 전체 변경 및 닫기만 파일에 반영 */
    if (!['textDocument/didOpen', 'textDocument/didChange',
      'textDocument/didClose'].includes(String(message.method))) return;
    const params = message.params as unknown as {
      textDocument: { uri: string; text?: string };
      contentChanges?: { text: string; range?: unknown }[];
    };
    if (!params?.textDocument || typeof params.textDocument.uri !== 'string'
      || resolve(fileURLToPath(params.textDocument.uri)) !== join(this.directory, this.spec.filename)) {
      throw new Error('unexpected document');
    }

    /* 범위 편집은 지원하지 않아 클라이언트의 전체 본문만 허용 */
    let next = this.text;
    if (message.method === 'textDocument/didOpen') {
      if (typeof params.textDocument.text !== 'string') throw new Error('invalid document text');
      next = params.textDocument.text;
      this.opened = true;
    } else if (message.method === 'textDocument/didChange') {
      if (!this.opened || !Array.isArray(params.contentChanges)) throw new Error('document not open');
      for (const change of params.contentChanges) {
        if (typeof change?.text !== 'string' || 'range' in change) {
          throw new Error('invalid document change');
        }
        next = change.text;
        if (Buffer.byteLength(next) > this.maxBytes) throw new Error('document too large');
      }
    } else if (message.method === 'textDocument/didClose') {
      this.opened = false;
      next = '';
    }

    /* 파일 반영이 끝난 뒤에만 다음 메시지를 처리 */
    if (Buffer.byteLength(next) > this.maxBytes) throw new Error('document too large');
    await this.write(next);
    this.text = next;
  }
}
