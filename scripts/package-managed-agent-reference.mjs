#!/usr/bin/env node

// 【補足】このファイルの役割: Managed Agent の「リファレンス配布物」
// （qwen-managed-agent-reference-<version>.tar.gz）を作る。中身は Spring Boot の
// サーバー JAR、起動スクリプト（bin/）、設定例（config/）、systemd のユニットファイル、
// ドキュメント、manifest.json（互換性情報）、SHA256SUMS（チェックサム）。
// .github/workflows/release-managed-agent-reference.yml から
// `--version <実験的 semver> --source-revision <SHA> --output <ディレクトリ>` で呼ばれる。
// 同じ入力からは常に同じバイト列のアーカイブができる（決定的＝deterministic）ように、
// タイムスタンプ・所有者・パーミッションを固定している。
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

import {
  CONTRACT_DOCUMENT,
  documentVersion,
} from './contract-version-utils.js';
import {
  LOCATIONS,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';

// 【補足】VERSION_PATTERN はプレリリース部（-alpha.1 など）を必須とする semver。
// 「実験的（experimental）」な配布物であることをバージョン形式で強制している。
// REVISION_PATTERN は小文字 40 桁の git コミット SHA。
// 下の 3 つは Java のパッケージ名（管理コマンドのクラス名を組み立てるため）。
const DISTRIBUTION_NAME = 'qwen-managed-agent-reference';
const PRERELEASE_IDENTIFIER =
  '(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)';
const VERSION_PATTERN = new RegExp(
  `^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)-${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*$`,
);
const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const MAIN_SOURCE_ROOT = 'packages/managed-agent-server/server/src/main/java';
const PERSISTENCE = 'com.alibaba.qwen.code.managedagent.maintenance';
const PREFLIGHT = 'com.alibaba.qwen.code.managedagent.preflight';
const WORKSPACE_RUNTIME = 'com.alibaba.qwen.code.managedagent.maintenance';

// The offline maintenance entry points, each a main class in the server jar.
// bin/qwen-managed-agent-admin runs them through Spring Boot's
// PropertiesLauncher, so the distribution ships no jar per command.
// オフラインのメンテナンス用エントリーポイント。それぞれがサーバー JAR 内の main クラス。
// bin/qwen-managed-agent-admin は Spring Boot の PropertiesLauncher を使ってこれらを
// 実行するので、配布物にはコマンドごとの JAR を含めない。
// 【補足】各要素は [サブコマンド名, main クラスの完全修飾名, ヘルプ用の説明] の 3 つ組。
// Object.freeze で実行時の変更を禁止している（Java の Collections.unmodifiableList に近い）。
export const ADMIN_COMMANDS = Object.freeze([
  [
    'storage-registration',
    `${PERSISTENCE}.WorkspaceStorageRegistrationMain`,
    'Register, fence, restore or inspect a native Workspace storage root.',
  ],
  [
    'workspace-recovery',
    `${PERSISTENCE}.WorkspaceRecoveryMain`,
    'Capture, verify or inspect a Workspace recovery bundle.',
  ],
  [
    'workspace-migration',
    `${WORKSPACE_RUNTIME}.WorkspaceMigrationMain`,
    'Retire, prepare, promote, abort or inspect a Workspace migration.',
  ],
  [
    'workspace-identity-reattest',
    `${PERSISTENCE}.WorkspaceIdentityReattestationMain`,
    'Plan, fence, retire or complete an offline macOS storage identity upgrade.',
  ],
  [
    'maintenance-recovery',
    `${PERSISTENCE}.WorkspaceMaintenanceRecoveryMain`,
    'Inspect or reconcile a Workspace held by maintenance.',
  ],
  [
    'operator-recovery',
    `${WORKSPACE_RUNTIME}.WorkspaceRecoveryCommand`,
    'Prepare, complete or inspect a Hosted Shell lease recovery.',
  ],
  [
    'resolved-configuration',
    `${PREFLIGHT}.ResolvedConfiguration`,
    'Print the Runtime state directory and auth mode the configuration resolves to.',
  ],
]);

async function sha256(file) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}

// 【補足】match: 正規表現の最初のキャプチャグループを返す（なければ例外）。
// uniqueMatch: g フラグ付きパターンでちょうど 1 か所だけ一致することを要求する
// （複数あるとどれが本物か分からないため例外にする）。
function match(text, pattern, label) {
  const result = text.match(pattern);
  if (!result) throw new Error(`Cannot read ${label}.`);
  return result[1];
}

function uniqueMatch(text, pattern, label) {
  const results = [...text.matchAll(pattern)];
  if (results.length !== 1) {
    throw new Error(`Cannot uniquely read ${label}.`);
  }
  return results[0][1];
}

// 【補足】TypeScript ソースから `/* */` と `//` のコメントを取り除いた文字列を返す
// （ブロックコメント内の改行は残し、行の構造を保つ）。コメント内に書かれた例示コードに
// 誤って正規表現が一致しないようにするため。文字列リテラル内の `//` は考慮しない簡易実装。
function withoutComments(text) {
  let output = '';
  let block = false;
  for (let index = 0; index < text.length; index += 1) {
    if (block) {
      if (text.startsWith('*/', index)) {
        block = false;
        index += 1;
      } else if (text[index] === '\n') {
        output += '\n';
      }
    } else if (text.startsWith('/*', index)) {
      block = true;
      index += 1;
    } else if (text.startsWith('//', index)) {
      index = text.indexOf('\n', index) - 1;
      if (index < -1) break;
    } else {
      output += text[index];
    }
  }
  return output;
}

// 【補足】pom.xml から、指定 artifactId の直後にある <version> の値を読み取る。
async function pomVersion(file, artifactId) {
  const text = await readFile(file, 'utf8');
  return match(
    text,
    new RegExp(
      `<artifactId>${artifactId}</artifactId>\\s*<version>([^<]+)</version>`,
    ),
    `${artifactId} version`,
  );
}

// 【補足】Flyway のマイグレーションバージョン（"1.10" のようなドット区切りの数値）を
// 数値として比較する。文字列比較だと "1.10" < "1.9" になってしまうため。
function compareMigrationVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// 【補足】Flyway マイグレーションファイル（V<version>__*.sql 等）を走査し、
// 最小と最新のバージョンを返す。manifest.json の databaseSchema に記録する。
function migrationRange(root) {
  const versions = LOCATIONS.flatMap(({ dir, suffix }) =>
    migrationFiles(
      path.join(root, 'packages/managed-agent-server', ...dir),
      suffix,
    ).map((file) => migrationVersion(path.basename(file))),
  );
  if (versions.length === 0) throw new Error('No Flyway migrations found.');
  versions.sort(compareMigrationVersions);
  return { minimum: versions[0], latest: versions.at(-1) };
}

// 【補足】ディレクトリ配下のファイルを再帰的に列挙し、POSIX 形式の相対パスを
// ソートして返す（ソートはアーカイブとチェックサムの順序を決定的にするため）。
async function listFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(
        ...(await listFiles(path.join(directory, entry.name), relative)),
      );
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files.sort();
}

// 【補足】`sha256sum` 互換形式（"<hash>  <path>"）のチェックサムファイルを書く／検証する。
async function writeChecksums(directory, files, destination) {
  const lines = [];
  for (const relative of files) {
    lines.push(`${await sha256(path.join(directory, relative))}  ${relative}`);
  }
  await writeFile(destination, `${lines.join('\n')}\n`);
}

async function verifyChecksums(directory, checksumFile) {
  const lines = (await readFile(checksumFile, 'utf8')).trim().split('\n');
  for (const line of lines) {
    const found = line.match(/^([0-9a-f]{64}) {2}(.+)$/);
    if (!found) throw new Error(`Invalid checksum line: ${line}`);
    const actual = await sha256(path.join(directory, found[2]));
    if (actual !== found[1]) {
      throw new Error(`Checksum mismatch for ${found[2]}.`);
    }
  }
}

// What the archive ships from the repository, and under which name.
// アーカイブがリポジトリから同梱するドキュメントと、アーカイブ内での名前の対応表。
export const DOCUMENTATION = Object.freeze([
  ['docs/users/managed-agent-reference-deployment.md', 'docs/deployment.md'],
  [
    'docs/users/managed-agent-reference-deployment.zh-CN.md',
    'docs/deployment.zh-CN.md',
  ],
  [
    'docs/users/managed-agent-configuration-reference.md',
    'docs/configuration.md',
  ],
  [
    'docs/users/managed-agent-configuration-reference.zh-CN.md',
    'docs/configuration.zh-CN.md',
  ],
  ['packages/managed-agent-server/README.md', 'docs/server-reference.md'],
  [
    'docs/users/hosted-workspace-recovery.md',
    'docs/hosted-workspace-recovery.md',
  ],
  [
    'docs/users/hosted-workspace-recovery.zh-CN.md',
    'docs/hosted-workspace-recovery.zh-CN.md',
  ],
  ['LICENSE', 'LICENSE'],
]);

/**
 * `text`, a document shipped from `source`, with each link to another shipped
 * document pointed at the name the archive gives it: the archive renames the
 * documents, so a link written against the repository would name a file the
 * archive does not have. Every other link is left as written: a URL or an
 * anchor names no shipped path, and an absolute path is the reader's own.
 *
 * 日本語
 * `source` から同梱するドキュメントの本文 `text` について、同梱される別のドキュメントへの
 * 各リンクを、アーカイブ内での名前を指すように書き換えたものを返す。アーカイブでは
 * ドキュメント名が変わるので、リポジトリ基準で書かれたリンクのままだと、アーカイブに
 * 存在しないファイルを指してしまう。それ以外のリンクは書かれたまま残す: URL やアンカーは
 * 同梱物のパスを指しておらず、絶対パスは読み手自身の環境のものだからである。
 * 【補足】例: docs/users/managed-agent-reference-deployment.md 内の
 * `](managed-agent-configuration-reference.md#db)` は `](configuration.md#db)` になる。
 * 正規表現は Markdown のリンク `](target#anchor)` を捕まえる。
 */
export function shippedDocumentLinks(
  text,
  source,
  documentation = DOCUMENTATION,
) {
  const shipped = new Map(documentation);
  const directory = path.posix.dirname(shipped.get(source));
  return text.replace(
    /\]\(([^()\s#]+)(#[^()\s]*)?\)/g,
    (link, target, anchor = '') => {
      // path.posix.join would read it as relative.
      // path.posix.join に渡すと相対パスとして扱われてしまうので、絶対パスはそのまま返す。
      if (target.startsWith('/')) {
        return link;
      }
      const renamed = shipped.get(
        path.posix.join(path.posix.dirname(source), target),
      );
      return renamed === undefined
        ? link
        : `](${path.posix.relative(directory, renamed)}${anchor})`;
    },
  );
}

async function copy(root, stage, source, destination) {
  const target = path.join(stage, destination);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(root, source), target);
  return target;
}

// Every launcher reads config/application.yml the same way, so the
// operator's configuration cannot depend on which one they ran.
// どの起動スクリプトも config/application.yml を同じ方法で読むので、運用者の設定が
// どのスクリプトを実行したかによって変わることはない。
// 【補足】これは POSIX sh のスクリプト文字列。SPRING_CONFIG_ADDITIONAL_LOCATION が
// 未設定なら config/application.yml を Spring の追加設定ファイルとして指定する。
// `\${...}` は JS のテンプレート置換を避けて、sh の変数展開をそのまま出力するためのエスケープ。
const LAUNCHER_PREAMBLE = `#!/usr/bin/env sh
set -eu
base="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
config="$base/config/application.yml"
if [ -f "$config" ] && [ -z "\${SPRING_CONFIG_ADDITIONAL_LOCATION:-}" ]; then
  SPRING_CONFIG_ADDITIONAL_LOCATION="file:\${config}"
  export SPRING_CONFIG_ADDITIONAL_LOCATION
fi
`;

// 【補足】launcher: サーバー起動用 bin/qwen-managed-agent-server の内容（java -jar で起動）。
// adminLauncher: bin/qwen-managed-agent-admin の内容。サブコマンド名を case 文で
// main クラスに対応付け、PropertiesLauncher の -Dloader.main で起動するクラスを切り替える。
function launcher(jar) {
  return `${LAUNCHER_PREAMBLE}exec java -jar "$base/lib/${jar}" "$@"
`;
}

function adminLauncher(jar) {
  const width = Math.max(...ADMIN_COMMANDS.map(([name]) => name.length));
  const usage = ADMIN_COMMANDS.map(
    ([name, , summary]) => `  ${name.padEnd(width)}  ${summary}`,
  );
  const cases = ADMIN_COMMANDS.map(
    ([name, main]) => `  ${name}) main=${main} ;;`,
  );
  return `${LAUNCHER_PREAMBLE}usage() {
  cat <<'USAGE'
Usage: qwen-managed-agent-admin <command> [arguments]

Offline maintenance commands. Run one without arguments for its usage.

${usage.join('\n')}
USAGE
}
case "\${1:-}" in
${cases.join('\n')}
  ''|help|-h|--help) usage; exit 0 ;;
  *) echo "qwen-managed-agent-admin: unknown command: $1" >&2; usage >&2; exit 2 ;;
esac
shift
exec java "-Dloader.main=$main" -cp "$base/lib/${jar}" \\
  org.springframework.boot.loader.launch.PropertiesLauncher "$@"
`;
}

// A renamed or removed entry point fails packaging instead of shipping a
// command that cannot start.
// エントリーポイントの名前が変わったり削除されたりした場合は、起動できないコマンドを
// 配布するのではなく、パッケージングを失敗させる。
// 【補足】ADMIN_COMMANDS の各クラスの Java ソースが存在し、
// `public static void main(String` を含むかを確認する。
async function verifyAdminCommands(root) {
  for (const [name, main] of ADMIN_COMMANDS) {
    const source = path.join(
      root,
      MAIN_SOURCE_ROOT,
      `${main.replaceAll('.', '/')}.java`,
    );
    let text;
    try {
      text = await readFile(source, 'utf8');
    } catch {
      throw new Error(`Admin command ${name} names a missing class ${main}.`);
    }
    if (!/public static void main\(String/.test(text)) {
      throw new Error(`Admin command ${name}: ${main} has no main method.`);
    }
  }
}

// 【補足】決定的な tar.gz を作る:
// 1. 全ファイルのパーミッション（bin/ は 755、他は 644）と更新日時（1970-01-01）を固定。
// 2. 所有者を root(0) に固定して ustar 形式で tar を作る（GNU tar と bsdtar で
//    オプション名が違うので、`tar --version` で判別する）。
// 3. gzip ヘッダーの mtime も 0 にして圧縮する。
// ファイル順は listFiles のソート順。これで誰がいつビルドしても同じハッシュになる。
async function createDeterministicArchive(output, rootName, stage, archive) {
  const files = await listFiles(stage);
  const timestamp = new Date(0);
  for (const relative of files) {
    const file = path.join(stage, relative);
    await chmod(file, relative.startsWith('bin/') ? 0o755 : 0o644);
    await utimes(file, timestamp, timestamp);
  }

  const tarVersion = execFileSync('tar', ['--version'], { encoding: 'utf8' });
  const ownershipArguments = tarVersion.toLowerCase().includes('bsdtar')
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--owner=0', '--group=0'];
  const tarFile = `${archive}.tmp`;
  try {
    execFileSync(
      'tar',
      [
        '-c',
        '--format=ustar',
        ...ownershipArguments,
        '-f',
        tarFile,
        '-C',
        output,
        ...files.map((file) => path.posix.join(rootName, file)),
      ],
      { stdio: 'inherit' },
    );
    await pipeline(
      createReadStream(tarFile),
      createGzip({ level: 9, mtime: 0 }),
      createWriteStream(archive),
    );
  } finally {
    await rm(tarFile, { force: true });
  }
}

// 【補足】配布物作成のメイン処理。流れ:
// 1. バージョンとソースリビジョンの形式を検証し、出力先の古い成果物を削除する。
// 2. pom.xml、package.json、API 契約ドキュメント、TypeScript/Java のソース、
//    application.yml から、互換性情報と既定値を読み取る。
// 3. 安全上重要な既定値（公開 Shell が無効、Hosted lifecycle v2 のプロファイル）が
//    想定どおりかを検証し、違えば失敗させる。
// 4. JAR、設定例、systemd ファイル、bin スクリプト、ドキュメント（リンク書き換え）を
//    ステージングディレクトリにコピーし、起動スクリプトを生成する。
// 5. manifest.json と SHA256SUMS を作って検証し、決定的なアーカイブを作る。
// 6. アーカイブに必須ファイルが入っているか確認し、外側の SHA256SUMS.txt を作る。
// 戻り値はアーカイブ・分離マニフェスト・チェックサムのパスと manifest オブジェクト。
export async function createReferenceDistribution({
  repoRoot,
  outputDirectory,
  version,
  sourceRevision,
}) {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(
      'Version must be an experimental SemVer with a prerelease.',
    );
  }
  if (!REVISION_PATTERN.test(sourceRevision)) {
    throw new Error(
      'Source revision must be a lowercase 40-character Git SHA.',
    );
  }

  const root = path.resolve(repoRoot);
  const output = path.resolve(outputDirectory);
  const rootName = `${DISTRIBUTION_NAME}-${version}`;
  const stage = path.join(output, rootName);
  const archive = path.join(output, `${rootName}.tar.gz`);
  const detachedManifest = path.join(output, `${rootName}.manifest.json`);
  const detachedChecksums = path.join(output, 'SHA256SUMS.txt');

  await mkdir(output, { recursive: true });
  await Promise.all([
    rm(stage, { recursive: true, force: true }),
    rm(archive, { force: true }),
    rm(detachedManifest, { force: true }),
    rm(detachedChecksums, { force: true }),
  ]);
  await mkdir(stage, { recursive: true });

  const serverPom = path.join(root, 'packages/managed-agent-server/pom.xml');
  const serverVersion = await pomVersion(
    serverPom,
    'qwen-managed-agent-parent',
  );
  const packageJson = JSON.parse(
    await readFile(path.join(root, 'package.json')),
  );
  const publicApi = documentVersion(
    await readFile(path.join(root, CONTRACT_DOCUMENT), 'utf8'),
  );
  if (publicApi.error) {
    throw new Error(`${CONTRACT_DOCUMENT} ${publicApi.error}.`);
  }
  const capabilities = await readFile(
    path.join(root, 'packages/sdk-typescript/src/daemon/capabilities.ts'),
    'utf8',
  );
  const brokerClient = await readFile(
    path.join(root, 'packages/cli/src/serve/managed-runtime-broker-client.ts'),
    'utf8',
  );
  const applicationConfiguration = await readFile(
    path.join(
      root,
      'packages/managed-agent-server/server/src/main/resources/application.yml',
    ),
    'utf8',
  );
  const hostedHarnessContract = await readFile(
    path.join(root, 'packages/cli/src/serve/hosted-harness-contract.ts'),
    'utf8',
  );
  const serverPomText = await readFile(serverPom, 'utf8');
  const schema = migrationRange(root);
  const publicShellDefault = uniqueMatch(
    applicationConfiguration,
    /^[ \t]*workspace-shell-enabled:[ \t]*'\$\{QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:([^}\r\n]+)\}'[ \t]*$/gm,
    'public Shell default',
  );
  if (publicShellDefault !== 'false') {
    throw new Error('Public Shell must default to false.');
  }
  const lifecycleV2ProfilesDefault = uniqueMatch(
    withoutComments(hostedHarnessContract),
    // The default may wrap across lines (Prettier splits a long `??`), so allow
    // an optional newline between the operator and the literal.
    // 既定値は複数行に折り返されることがある（Prettier が長い `??` を分割する）ので、
    // 演算子とリテラルの間に改行があってもよいようにしている。
    /^[ \t]*process\.env\[HOSTED_LIFECYCLE_V2_PROFILES_ENV\][ \t]*\?\?[ \t]*\r?\n?[ \t]*'([^'\r\n]*)'[ \t]*$/gm,
    'Hosted lifecycle v2 profile default',
  );
  // D3: ordinary files closes on v2 too, so the reference distribution advertises
  // files alongside canonical Shell by default; external-files keeps v1.
  // D3: 通常のファイル機能も v2 で完結するので、リファレンス配布物は既定で、正規の
  // Shell と並んで files も公開（advertise）する。external-files は v1 のまま。
  if (
    lifecycleV2ProfilesDefault !==
    'hosted-workspace-files/1,hosted-workspace-shell/1'
  ) {
    throw new Error(
      'Hosted lifecycle v2 profiles must default to canonical files and Shell.',
    );
  }

  const serverJar = `qwen-managed-agent-server-${serverVersion}.jar`;
  const componentSources = [
    {
      name: 'qwen-managed-agent-server',
      version: serverVersion,
      source: `packages/managed-agent-server/server/target/qwen-managed-agent-server-${serverVersion}-exec.jar`,
      destination: `lib/${serverJar}`,
      role: 'control-plane',
    },
  ];

  for (const component of componentSources) {
    await copy(root, stage, component.source, component.destination);
  }
  await copy(
    root,
    stage,
    'packages/managed-agent-server/distribution/config/application.example.yml',
    'config/application.example.yml',
  );
  const systemdFiles = [
    'qwen-hosted-harness.service',
    'qwen-managed-agent-server.service',
    'harness.env.example',
    'server.env.example',
    'README.md',
    'README.zh-CN.md',
  ];
  for (const file of systemdFiles) {
    await copy(
      root,
      stage,
      `packages/managed-agent-server/distribution/systemd/${file}`,
      `systemd/${file}`,
    );
  }
  for (const file of [
    'qwen-managed-agent-bootstrap',
    'qwen-managed-agent-bootstrap.mjs',
    'qwen-managed-agent-upgrade',
    'qwen-managed-agent-upgrade.mjs',
  ]) {
    await copy(
      root,
      stage,
      `packages/managed-agent-server/distribution/bin/${file}`,
      `bin/${file}`,
    );
  }
  for (const [source, destination] of DOCUMENTATION) {
    if (!source.endsWith('.md')) {
      await copy(root, stage, source, destination);
      continue;
    }
    const target = path.join(stage, destination);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(
      target,
      shippedDocumentLinks(
        await readFile(path.join(root, source), 'utf8'),
        source,
      ),
    );
  }

  const serverLauncher = path.join(stage, 'bin/qwen-managed-agent-server');
  const adminCommand = path.join(stage, 'bin/qwen-managed-agent-admin');
  await verifyAdminCommands(root);
  await mkdir(path.dirname(serverLauncher), { recursive: true });
  await Promise.all([
    writeFile(serverLauncher, launcher(serverJar)),
    writeFile(adminCommand, adminLauncher(serverJar)),
  ]);
  await Promise.all([chmod(serverLauncher, 0o755), chmod(adminCommand, 0o755)]);

  const components = [];
  for (const component of componentSources) {
    const file = path.join(stage, component.destination);
    components.push({
      name: component.name,
      version: component.version,
      role: component.role,
      path: component.destination,
      size: (await stat(file)).size,
      sha256: await sha256(file),
    });
  }

  const manifest = {
    schemaVersion: 1,
    name: DISTRIBUTION_NAME,
    version,
    status: 'experimental',
    source: {
      repository: 'https://github.com/QwenLM/qwen-code',
      revision: sourceRevision,
    },
    components,
    compatibility: {
      qwenCodeVersion: packageJson.version,
      hostedHarnessProfile: 'hosted-harness',
      serveProtocolVersion: match(
        capabilities,
        /SERVE_PROTOCOL_VERSION = '([^']+)'/,
        'Serve protocol version',
      ),
      managedRuntimeBrokerProtocolVersion: Number(
        match(
          brokerClient,
          /MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION = (\d+)/,
          'Runtime Broker protocol version',
        ),
      ),
      managedAgentPublicApiVersion: publicApi.version,
      java: `>=${match(
        serverPomText,
        /<java\.version>([^<]+)<\/java\.version>/,
        'Java version',
      )}`,
      node: packageJson.engines.node,
      databaseSchema: {
        migrationTool: 'Flyway',
        minimumMigrationVersion: schema.minimum,
        latestMigrationVersion: schema.latest,
      },
    },
    referenceTopology: {
      operatingSystem: 'Linux',
      javaControlPlanes: 1,
      hostTrust: 'trusted-single-host',
      runtimeBroker: 'embedded',
      database: 'MySQL 8',
    },
    defaults: {
      publicShellEnabled: publicShellDefault === 'true',
      v2CapabilityAdvertisementEnabled: lifecycleV2ProfilesDefault !== '',
    },
    documentation: {
      deployment: 'docs/deployment.md',
      deploymentChinese: 'docs/deployment.zh-CN.md',
      configuration: 'docs/configuration.md',
      configurationChinese: 'docs/configuration.zh-CN.md',
      serverReference: 'docs/server-reference.md',
      operatorRecovery: 'docs/hosted-workspace-recovery.md',
    },
  };
  const manifestFile = path.join(stage, 'manifest.json');
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  const payload = await listFiles(stage);
  await writeChecksums(stage, payload, path.join(stage, 'SHA256SUMS'));
  await verifyChecksums(stage, path.join(stage, 'SHA256SUMS'));
  await copyFile(manifestFile, detachedManifest);

  await createDeterministicArchive(output, rootName, stage, archive);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
  for (const required of [
    `${rootName}/manifest.json`,
    `${rootName}/SHA256SUMS`,
    `${rootName}/bin/qwen-managed-agent-server`,
    `${rootName}/bin/qwen-managed-agent-admin`,
    // The two launchers exec these modules.
    // 2 つの起動スクリプトはこれらのモジュールを exec する。
    `${rootName}/bin/qwen-managed-agent-bootstrap`,
    `${rootName}/bin/qwen-managed-agent-bootstrap.mjs`,
    `${rootName}/bin/qwen-managed-agent-upgrade`,
    `${rootName}/bin/qwen-managed-agent-upgrade.mjs`,
    `${rootName}/config/application.example.yml`,
    ...systemdFiles.map((file) => `${rootName}/systemd/${file}`),
  ]) {
    if (!entries.split('\n').includes(required)) {
      throw new Error(`Archive is missing ${required}.`);
    }
  }

  await writeChecksums(
    output,
    [path.basename(archive), path.basename(detachedManifest)],
    detachedChecksums,
  );
  await verifyChecksums(output, detachedChecksums);
  await rm(stage, { recursive: true, force: true });

  return { archive, detachedManifest, detachedChecksums, manifest };
}

// 【補足】CLI 入口。node:util の parseArgs で引数を読み、カレントディレクトリを
// リポジトリルートとして配布物を作り、生成したファイルのパスを出力する。
async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'source-revision': { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (!values.version || !values['source-revision'] || !values.output) {
    throw new Error(
      'Usage: package-managed-agent-reference.mjs --version <experimental-semver> --source-revision <sha> --output <directory>',
    );
  }
  const result = await createReferenceDistribution({
    repoRoot: process.cwd(),
    outputDirectory: values.output,
    version: values.version,
    sourceRevision: values['source-revision'],
  });
  console.log(result.archive);
  console.log(result.detachedManifest);
  console.log(result.detachedChecksums);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
