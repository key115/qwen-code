// 【補足】このファイルの役割: CI のセルフホスト（pool）ランナー用 JDK インストールスクリプト
// .github/scripts/install-pool-jdk.sh の振る舞いを検証する vitest テスト。
// このスクリプトは .github/workflows/sdk-java.yml の「Set up Java (pool fallback)」ステップから、
// actions/setup-java が失敗したとき（Adoptium API への問い合わせが固まる等）のフォールバックとして呼ばれる。
// スクリプトは (1) setup-java が作った tool cache があればそれを使い、(2) なければミラーから固定版の
// JDK アーカイブを取得し SHA-256 で検証して独自名前空間（qwen-pool-jdk）に置き、(3) JAVA_HOME 等を
// GITHUB_ENV / GITHUB_PATH に書き出す。
// テストでは curl / sha256sum / uname / flock を小さな Python スクリプト（shim）に差し替え、
// ネットワークなし・一時ディレクトリ内だけで、成功・失敗・並行実行の各ケースを再現する。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import semver from 'semver';
import { afterEach, describe, expect, it } from 'vitest';

// 【補足】resolve() はカレントディレクトリ基準なので、テストはリポジトリルート（scripts/tests の
// vitest 設定のルート）から実行される前提。fixtures には各テストで作った一時ディレクトリを積み、
// afterEach で毎回すべて削除する（splice(0) で配列を空にしつつ中身を取り出している）。
const script = resolve('.github/scripts/install-pool-jdk.sh');
const fixtures = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true });
});

// The directory actions/setup-java actually keys its tool-cache entry by:
// getToolcacheVersionName() rewrites the first '+' of Adoptium's semver to '-'
// BEFORE tc.cacheDir() applies semver.clean(), and clean() keeps a prerelease.
// semver.clean(semver) alone would drop the build suffix and never match.
//
// 日本語
// actions/setup-java が tool cache のエントリを実際に置くディレクトリ名を再現する関数。
// setup-java の getToolcacheVersionName() は、tc.cacheDir() が semver.clean() をかける「前に」
// Adoptium のバージョン文字列の最初の '+' を '-' に置き換える。clean() はプレリリース部（'-' 以降）を
// 残すので、ビルド番号がディレクトリ名に残る。semver.clean() をそのまま使うとビルドサフィックス
// （'+' 以降）が落ちてしまい、ディレクトリ名が一致しない。
// 【補足】例: '11.0.32+101' → '11.0.32-101'、'21.0.13+9.0.LTS' → '21.0.13-9.0.LTS'。
// clean() が null を返した場合は元の文字列をそのまま使う（`||` によるフォールバック）。
function toolcacheVersionName(version) {
  return semver.clean(version.replace('+', '-')) || version;
}

// 【補足】テスト用の隔離環境（一時ディレクトリ）を組み立てるファクトリ関数。
// mode でシム（偽コマンド）の振る舞いを切り替える:
//   'ok'        … 正常にダウンロードできる（0.15 秒待ってからコピー）
//   'network'   … curl が終了コード 22 で失敗する（ダウンロード不可）
//   'checksum'  … ダウンロードしたファイルを壊し、チェックサム不一致を起こす
//   'publisher' … curl が 'release' ファイルが置かれるまで待つ（並行して setup-java が完了する状況の再現）
//   'lock'      … flock が常に失敗し、ロック待ちタイムアウトを再現する
// 戻り値は、環境変数を作る prepare、同期実行 run、非同期実行 start、書き出された JAVA_HOME を読む home、
// ダウンロード回数を数える downloads などのヘルパーをまとめたオブジェクト。
function fixture(mode = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'pool-jdk-test-'));
  fixtures.push(root);
  const bin = join(root, 'bin');
  const cache = join(root, 'cache');
  const payload = join(root, 'payload');
  for (const dir of [bin, cache, join(payload, 'jdk-fixture/bin')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(payload, 'jdk-fixture/bin/java'), 'verified-jdk');
  const archive = join(root, 'fixture.tgz');
  expect(
    spawnSync('tar', ['-czf', archive, '-C', payload, 'jdk-fixture']).status,
  ).toBe(0);
  const digest = createHash('sha256')
    .update(readFileSync(archive))
    .digest('hex');
  // 【補足】本物の JDK の代わりに 'jdk-fixture/bin/java' だけを含む小さな tar.gz を作り、
  // その SHA-256 を digest に控える（後で sha256sum シムが比較に使う）。
  // shim() は bin/ に実行可能な Python スクリプトを書き出す。PATH の先頭に bin/ を置くことで、
  // シェルスクリプトが呼ぶ uname / curl / sha256sum / flock をこの偽物に差し替える。
  // 【補足】curl シムは呼ばれるたびに 'downloads' ファイルへ 1 行追記し（ダウンロード回数の計測用）、
  // 'download-started' を作って「ダウンロード開始」をテスト側に知らせる。
  const shim = (name, body) =>
    writeFileSync(join(bin, name), `#!/usr/bin/env python3\n${body}`, {
      mode: 0o755,
    });
  shim('uname', 'print("x86_64")\n');
  shim(
    'curl',
    `import os, pathlib, shutil, sys, time
root = pathlib.Path(os.environ['FIXTURE'])
if os.environ['MODE'] == 'network': sys.exit(22)
with (root / 'downloads').open('a') as f: f.write('download\\n')
(root / 'download-started').touch()
if os.environ['MODE'] == 'publisher':
    deadline = time.monotonic() + 5
    while not (root / 'release').exists():
        if time.monotonic() > deadline: sys.exit(23)
        time.sleep(.01)
else: time.sleep(.15)
output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])
shutil.copyfile(root / 'fixture.tgz', output)
if os.environ['MODE'] == 'checksum': output.write_bytes(b'corrupted')
`,
  );
  // The pinned archive is replaced by a tiny offline fixture. Compute its
  // real digest; this still fails if the script bypasses a checksum rejection.
  //
  // 日本語
  // 固定（pin）された本物のアーカイブは、オフラインの小さなフィクスチャに置き換えている。
  // そのため sha256sum シムはフィクスチャの実ダイジェストを計算して比較する。スクリプトが
  // チェックサム不一致を無視して先へ進むようなバグがあれば、このテストは依然として失敗する。
  // 【補足】シムは、スクリプトが本来の 11/x64 用ピン値を渡していること、`--check --status`
  // で呼んでいることも assert で確認している。
  shim(
    'sha256sum',
    `import hashlib, os, pathlib, sys
expected, path = sys.stdin.read().strip().split(None, 1)
assert expected == '5c3f68887c325d36d852ba534303e1f5f1f5cae7d6cc1e951d73e0d8e98a058d'
assert sys.argv[1:] == ['--check', '--status']
sys.exit(hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest() != '${digest}')
`,
  );
  if (mode === 'lock') {
    shim('flock', 'import sys\nsys.exit(73)\n');
  } else if (process.platform !== 'linux') {
    // Linux uses its real flock CLI. macOS has no flock command; retain
    // kernel locking there through the same inherited file descriptor.
    // Linux では本物の flock コマンドを使う。macOS には flock コマンドがないため、
    // 継承した同じファイルディスクリプタ（fd 9）を通してカーネルのロックを取るシムで代用する。
    shim(
      'flock',
      `import fcntl, sys
fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_UN if '-u' in sys.argv else fcntl.LOCK_EX)
`,
    );
  }
  // 【補足】shared は setup-java 自身が使う tool cache のパス（Java 11 / x64 の場合）。
  // prepare(name) はジョブごとの RUNNER_TEMP を作り、GitHub Actions ランナーが渡す環境変数
  // （RUNNER_TOOL_CACHE, GITHUB_ENV, GITHUB_PATH 等）を模した env オブジェクトを返す。
  // `...process.env` はスプレッド構文で、既存の環境変数をコピーしたうえで上書きしている。
  const shared = join(
    cache,
    'Java_Temurin-Hotspot_jdk',
    toolcacheVersionName('11.0.32+101'),
    'x64',
  );
  const prepare = (name) => {
    const temp = join(root, name);
    mkdirSync(temp);
    return {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      MODE: mode,
      FIXTURE: root,
      JAVA_SPEC: '11',
      RUNNER_TOOL_CACHE: cache,
      RUNNER_TEMP: temp,
      GITHUB_ENV: join(temp, 'env'),
      GITHUB_PATH: join(temp, 'path'),
    };
  };
  // 【補足】run は同期実行（終了まで待つ）、start は非同期実行で Promise を返す。
  // 並行実行のテストでは start を 2 つ同時に走らせ、Promise.all で両方の完了を待つ。
  // home は GITHUB_ENV に書かれた 'JAVA_HOME=...' から値部分を取り出す。
  // downloads は curl シムが記録した行数＝ダウンロード回数を返す。
  const run = (env) =>
    spawnSync('bash', [script], { env, encoding: 'utf8', timeout: 10_000 });
  const start = (env) => {
    const child = spawn('bash', [script], { env, timeout: 10_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => {
      stdout += data;
    });
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  };
  const home = (env) =>
    readFileSync(env.GITHUB_ENV, 'utf8').trim().slice('JAVA_HOME='.length);
  const downloads = () =>
    existsSync(join(root, 'downloads'))
      ? readFileSync(join(root, 'downloads'), 'utf8').trim().split('\n').length
      : 0;
  return { root, cache, shared, prepare, run, start, home, downloads };
}

// 【補足】tool cache に「既にインストール済みの JDK」を置く。marker は完了マーカー
// （setup-java は `<dir>.complete` という兄弟ファイルを置く）。null を渡すとマーカーなし＝
// インストール途中の状態を再現できる。戻り値の inode 番号（ino）は、後でファイルが
// 置き換えられていない（同一ファイルのまま）ことを確認するために使う。
function seed(shared, marker = `${shared}.complete`) {
  mkdirSync(join(shared, 'bin'), { recursive: true });
  writeFileSync(join(shared, 'bin/java'), 'in-use-jdk');
  if (marker) writeFileSync(marker, '');
  return statSync(join(shared, 'bin/java')).ino;
}

function success(result) {
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
}

// 【補足】bash スクリプトと POSIX のロックに依存するため Windows ではスキップする。
// skipIf は条件が真のとき describe 全体をスキップする vitest の API。
describe.skipIf(process.platform === 'win32')(
  'pool JDK cache publication',
  () => {
    // 【補足】Java バージョン × CPU アーキテクチャごとに、
    // (1) キャッシュがない（cold）ときはミラー URL が正しいファイル名で組み立てられること
    //     （network モードなので失敗し、エラーメッセージに URL が出る）、
    // (2) setup-java 形式のディレクトリ名でキャッシュがある（warm）ときはそれを JAVA_HOME に使い、
    //     ファイルを置き換えない（inode が同じ）こと、を検証する。
    // 列は [JAVA_SPEC, uname -m の値, setup-java が使うバージョン, ミラー上のリリース名]。
    it.each([
      ['11', 'x86_64', '11.0.32+101', '11.0.32.1_1'],
      ['11', 'aarch64', '11.0.32+101', '11.0.32.1_1'],
      ['17', 'aarch64', '17.0.20+101', '17.0.20.1_1'],
      ['17', 'x86_64', '17.0.21+9', '17.0.21_9'],
      ['21', 'aarch64', '21.0.13+9.0.LTS', '21.0.13_9'],
      ['21', 'x86_64', '21.0.13+9.0.LTS', '21.0.13_9'],
      ['25', 'aarch64', '25.0.5+8.0.LTS', '25.0.5_8'],
    ])(
      'uses mirror and normalized setup-java coordinates for Java %s on %s',
      (spec, machine, setupVersion, release) => {
        const f = fixture('network');
        const cacheArch = machine === 'x86_64' ? 'x64' : 'arm64';
        const mirrorArch = cacheArch === 'arm64' ? 'aarch64' : 'x64';
        writeFileSync(
          join(f.root, 'bin/uname'),
          `#!/usr/bin/env python3\nprint('${machine}')\n`,
          { mode: 0o755 },
        );
        const cold = f.run({ ...f.prepare('cold'), JAVA_SPEC: spec });
        expect(cold.status).not.toBe(0);
        expect(cold.stdout).toContain(
          `::error::could not download https://mirrors.tuna.tsinghua.edu.cn/Adoptium/${spec}/jdk/${mirrorArch}/linux/OpenJDK${spec}U-jdk_${mirrorArch}_linux_hotspot_${release}.tar.gz`,
        );
        const shared = join(
          f.cache,
          'Java_Temurin-Hotspot_jdk',
          toolcacheVersionName(setupVersion),
          cacheArch,
        );
        const inode = seed(shared);
        const warm = { ...f.prepare('warm'), JAVA_SPEC: spec };
        success(f.run(warm));
        expect(f.home(warm)).toBe(shared);
        expect(statSync(join(shared, 'bin/java')).ino).toBe(inode);
      },
    );

    // 【補足】独自名前空間 qwen-pool-jdk を「ディレクトリではなくファイル」にして作成不能にしても、
    // setup-java の完了済みキャッシュがあればそれを使って成功し、JAVA_HOME・PATH・
    // Maven の toolchains.xml がそのキャッシュを指すことを確認する。
    it('reuses setup-java sibling completion markers when the private namespace cannot be created', () => {
      const f = fixture('network');
      writeFileSync(join(f.cache, 'qwen-pool-jdk'), 'not a directory');
      const inode = seed(f.shared);
      const env = f.prepare('job');
      success(f.run(env));
      expect(f.home(env)).toBe(f.shared);
      expect(statSync(join(f.shared, 'bin/java')).ino).toBe(inode);
      expect(readFileSync(env.GITHUB_PATH, 'utf8').trim()).toBe(
        `${f.shared}/bin`,
      );
      expect(
        readFileSync(
          join(env.RUNNER_TEMP, 'setup-java-m2', 'toolchains.xml'),
          'utf8',
        ),
      ).toContain(`<jdkHome>${f.shared}</jdkHome>`);
    });

    // 【補足】同じく名前空間が作れず、かつキャッシュもない場合は「安全側に失敗（fail closed）」し、
    // GITHUB_ENV を書かない（中途半端な JAVA_HOME を後続ステップに渡さない）ことを確認する。
    it('fails closed when the private namespace cannot be created on a cold install', () => {
      const f = fixture('network');
      writeFileSync(join(f.cache, 'qwen-pool-jdk'), 'not a directory');
      const env = f.prepare('cold');
      const result = f.run(env);
      expect(result.status).not.toBe(0);
      // `mkdir` itself prints "cannot create directory", so the script's own
      // marker is what has to be asserted here.
      // `mkdir` 自体も "cannot create directory" と出力するため、ここではスクリプト独自の
      // エラーマーカー（'::error::cannot create'）を確認する必要がある。
      expect(`${result.stdout}${result.stderr}`).toContain(
        '::error::cannot create',
      );
      expect(existsSync(env.GITHUB_ENV)).toBe(false);
    });

    // 【補足】完了マーカーだけ残って JDK 本体ディレクトリがない壊れた状態では、
    // マーカーを信用せず再ダウンロード（1 回）して JDK を置き直すことを確認する。
    it('reinstalls a private JDK when only its completion marker remains', () => {
      const f = fixture();
      const toolDir = join(f.cache, 'qwen-pool-jdk/11.0.32-101');
      mkdirSync(toolDir, { recursive: true });
      writeFileSync(join(toolDir, 'x64.complete'), '');
      const env = f.prepare('job');
      success(f.run(env));
      expect(f.downloads()).toBe(1);
      expect(existsSync(join(f.home(env), 'bin/java'))).toBe(true);
    });

    // 【補足】旧形式（ディレクトリ内部に .complete を置く）の setup-java エントリは完了とみなさず、
    // かつ削除・上書きもしない（inode 不変）。代わりに独自名前空間へインストールし、
    // 2 回目のジョブはその完了済みインストールを再利用してダウンロードが 1 回で済むことを確認する。
    it('keeps legacy internal-marker entries intact and reuses its own completed installation', () => {
      const f = fixture();
      const inode = seed(f.shared, join(f.shared, '.complete'));
      const first = f.prepare('first');
      success(f.run(first));
      const home = f.home(first);
      expect(home).toBe(join(f.cache, 'qwen-pool-jdk/11.0.32-101/x64'));
      expect(home.startsWith(`${f.cache}${sep}`)).toBe(true);
      expect(home.startsWith(join(f.cache, 'Java_Temurin-Hotspot_jdk'))).toBe(
        false,
      );
      expect(existsSync(`${home}.complete`)).toBe(true);
      expect(statSync(join(f.shared, 'bin/java')).ino).toBe(inode);
      const installed = statSync(join(home, 'bin/java')).ino;
      const second = f.prepare('second');
      success(f.run(second));
      expect(f.home(second)).toBe(home);
      expect(statSync(join(home, 'bin/java')).ino).toBe(installed);
      expect(f.downloads()).toBe(1);
    });

    // 【補足】競合状態のテスト。フォールバックがダウンロード中に、別ジョブの setup-java が
    // 共有エントリのインストールを完了させるケースを再現する。手順:
    //   1. マーカーなし（未完了）の setup-java エントリを置き、スクリプトを非同期起動する
    //   2. curl シムが 'download-started' を作るまでポーリングで待つ
    //   3. setup-java が完了したかのように java を書き換え、.complete を置く
    //   4. 'release' を置いて curl シムを先へ進める
    // setup-java は我々のロックを取らないため、スクリプトがその名前空間に書き込むと
    // 使用中の JDK を壊しかねない。共有エントリが無傷で残り、JAVA_HOME は独自側を指すことを確認する。
    it('preserves a setup-java entry completed during the fallback download', async () => {
      const f = fixture('publisher');
      const inode = seed(f.shared, null);
      const env = f.prepare('job');
      const completed = f.start(env);
      const deadline = Date.now() + 5_000;
      while (!existsSync(join(f.root, 'download-started'))) {
        if (Date.now() > deadline)
          throw new Error('fallback never reached download');
        await setTimeout(10);
      }
      writeFileSync(join(f.shared, 'bin/java'), 'setup-java-finished');
      writeFileSync(`${f.shared}.complete`, '');
      writeFileSync(join(f.root, 'release'), '');
      success(await completed);
      expect(statSync(join(f.shared, 'bin/java')).ino).toBe(inode);
      expect(readFileSync(join(f.shared, 'bin/java'), 'utf8')).toBe(
        'setup-java-finished',
      );
      expect(existsSync(`${f.shared}.complete`)).toBe(true);
      expect(f.home(env)).not.toBe(f.shared);
    });

    // 【補足】同じホストで 2 つのジョブが同時にキャッシュなしで起動しても、flock のロックで
    // 直列化され、ダウンロードは 1 回だけ・両者が同じ JAVA_HOME を使うことを確認する。
    it('serializes two cold fallback jobs into one installation', async () => {
      const f = fixture();
      const envs = [f.prepare('first'), f.prepare('second')];
      for (const result of await Promise.all(envs.map(f.start)))
        success(result);
      expect(f.home(envs[0])).toBe(f.home(envs[1]));
      expect(f.downloads()).toBe(1);
    });

    // 【補足】ダウンロード失敗・チェックサム不一致・ロック待ちタイムアウトの各失敗で、
    // 非 0 で終了し、理由がログに出て、GITHUB_ENV を書かず、完了マーカー（.complete）を
    // 1 つも残さない（壊れた JDK を次のジョブが「完了済み」と誤認しない）ことを確認する。
    // ロック失敗時はダウンロード自体が始まらないことも確認する。
    it.each([
      ['network', 'could not download'],
      ['checksum', 'checksum mismatch'],
      ['lock', 'timed out waiting'],
    ])('fails closed on %s failure', (mode, reason) => {
      const f = fixture(mode);
      const env = f.prepare('job');
      const result = f.run(env);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain(reason);
      expect(existsSync(env.GITHUB_ENV)).toBe(false);
      expect(
        readdirSync(f.cache, { recursive: true }).filter((p) =>
          p.endsWith('.complete'),
        ),
      ).toHaveLength(0);
      if (mode === 'lock') expect(f.downloads()).toBe(0);
    });
  },
);
