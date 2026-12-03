/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, afterAll, it } from 'vitest';
import {
  InteractiveSession,
  sendAboutUntilRendered,
} from '../interactive/interactive-session.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import {
  descendants,
  descriptors,
  observe,
  sameProcess,
} from './process-observer.js';
import {
  sha,
  save,
  inventory,
  inventoryEntry,
  until,
  cells,
  checkout,
  ownedCommand,
  type Entry,
} from './npm-distribution-fixture.js';

// 【補足】このファイルの役割: 「実際に npm でインストールした Qwen Code」の受け入れテスト（配布物テスト）。
// CI（.github/workflows/tui-parity.yml）で integration-tests/vitest.distribution.config.ts により実行される。
// 事前に bind-distribution-artifact.ts が作った受領書（QWEN_DISTRIBUTION_ARTIFACT）で監査済み tarball を受け取り、
// 1. beforeAll: tarball の中身とハッシュを検証し、`npm install --global` と `npx`（npm exec）の 2 通り ×
//    ライフサイクルスクリプト有効/無効（--ignore-scripts）の 2 通り = 4 レイアウトを、隔離した HOME/prefix/cache に作る。
// 2. 各テスト: 4 レイアウト × 3 モードで CLI を PTY 上で起動し、想定どおりの実行ファイルで動き、自然終了することを確認する。
//    - native: OpenTUI レンダラー。npm 版は Node から同梱の非公開 Bun（@oven/bun-*）へ処理を引き渡し（handoff）、
//      Bun が OpenTUI のネイティブライブラリ（libopentui）を読み込むことを /proc や lsof で確認する。
//    - no-relaunch-strict: QWEN_CODE_NO_RELAUNCH で引き渡しを禁止し、strict 指定なので起動失敗になることを確認する。
//    - no-relaunch-fallback: 同じく引き渡し禁止だが strict ではないので、Node + Ink にフォールバックして動くことを確認する。
// 3. 実行前後で、ソース・ツール（git/node/npm）・tarball・インストール先が一切変更されていないこと（frozenInputs）も確認する。
// 各段階の証跡（JSON・端末出力）は base ディレクトリ以下に保存され、CI のアーティファクトとして調査に使われる。

// 【補足】リポジトリのルート。import.meta.url は ESM での自ファイルの URL（CommonJS の __dirname の代わり）。
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const base =
  process.env['QWEN_DISTRIBUTION_OUT'] ??
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-distribution-'));
fs.mkdirSync(base, { recursive: true });
// 【補足】テストに使う Node / npm は環境変数で明示的に指定させる。未指定だと 'ACTUAL_NODE_REQUIRED' という
// 存在しないパスを realpathSync して即座に失敗するので、「暗黙に別の Node で試験してしまう」ことを防げる。
const node = fs.realpathSync(
  process.env['QWEN_DISTRIBUTION_NODE'] ?? 'ACTUAL_NODE_REQUIRED',
);
const npm = fs.realpathSync(
  process.env['QWEN_DISTRIBUTION_NPM'] ?? 'MATCHING_NPM_REQUIRED',
);
const expectedNode = process.env['QWEN_DISTRIBUTION_NODE_VERSION'];
const runnerGitPath = execFileSync('/bin/sh', ['-c', 'command -v git'], {
  encoding: 'utf8',
  timeout: 10_000,
}).trim();
assert.ok(path.isAbsolute(runnerGitPath));
const runnerGit = fs.realpathSync(runnerGitPath);
// 【補足】テスト開始時点のソースの同一性（HEAD と未コミット差分のハッシュ）。
// tools は使用する git/node/npm の実体パス・ハッシュ・パーミッションの控え。
// どちらも frozenInputs() で「テスト中に変更されていないか」を比較する基準になる。
const initialSource = checkout(root);
const tools = {
  git: {
    path: runnerGit,
    sha256: sha(runnerGit),
    mode: fs.statSync(runnerGit).mode & 0o777,
  },
  node: { path: node, sha256: sha(node), mode: fs.statSync(node).mode & 0o777 },
  npm: { path: npm, sha256: sha(npm), mode: fs.statSync(npm).mode & 0o777 },
};
// 【補足】対応する 4 つのプラットフォームごとに、同梱される Bun パッケージ名と
// OpenTUI ネイティブライブラリ（パッケージ内の opentui-assets 配下の相対パス）を対応付ける表。
// Record<K, V> は Java の Map<K, V> に近い「キーが文字列のオブジェクト」の型。
const hosts: Record<string, { bun: string; native: string }> = {
  'darwin-arm64': {
    bun: '@oven/bun-darwin-aarch64',
    native: '@opentui/core-darwin-arm64/libopentui.dylib',
  },
  'darwin-x64': {
    bun: '@oven/bun-darwin-x64',
    native: '@opentui/core-darwin-x64/libopentui.dylib',
  },
  'linux-arm64': {
    bun: '@oven/bun-linux-aarch64',
    native: '@opentui/core-linux-arm64/libopentui.so',
  },
  'linux-x64': {
    bun: '@oven/bun-linux-x64',
    native: '@opentui/core-linux-x64/libopentui.so',
  },
};
const host = hosts[`${process.platform}-${process.arch}`];
// 【補足】受領書（AUDITED-ARTIFACT.json）の形。source はビルド元ソースの同一性、
// tarball は npm pack の成果物、files は tarball に含まれる全ファイルの目録（published-files.json）。
type Artifact = {
  source: { head: string; diff: string };
  tarball: { path: string; sha256: string; bytes: number };
  files: { path: string; sha256: string };
};
// 【補足】1 つのインストール形態（レイアウト）の情報。beforeAll で 4 つ作られ、テストが id で参照する。
// kind は 'global' | 'npx' のユニオン型（Java の enum に近いが、文字列リテラルそのものが型になる）。
// installRoot はインストールで変化しうるディレクトリの根、installation はその直後の目録（以後不変であるべき）。
// bun / native は実際にロードされるべき Bun 実行ファイルとネイティブライブラリの実体パス。
type Layout = {
  id: string;
  kind: 'global' | 'npx';
  ignoreScripts: boolean;
  out: string;
  home: string;
  cwd: string;
  prefix: string;
  cache: string;
  env: NodeJS.ProcessEnv;
  packageRoot: string;
  installRoot: string;
  bin: string;
  bun: string;
  native: string;
  installation: Record<string, Entry>;
};
const layouts: Layout[] = [];
let artifact: Artifact;
let artifactReceipt: { path: string; sha256: string };
let published: Record<string, Entry>;
let distBefore: Record<string, Entry>;
// 【補足】テストの入力が「凍結」されていること、つまりソース・git/node/npm・受領書・tarball・
// リポジトリの dist/ がテスト開始時から 1 バイトも変わっていないことを確認する。
// 例えばインストール処理が誤ってリポジトリの dist/ を書き換えた場合に、その結果で合格してしまうのを防ぐ。
function frozenInputs() {
  assert.deepEqual(checkout(root), initialSource);
  assert.equal(sha(runnerGit), tools.git.sha256);
  assert.equal(fs.statSync(runnerGit).mode & 0o777, tools.git.mode);
  assert.equal(sha(node), tools.node.sha256);
  assert.equal(sha(npm), tools.npm.sha256);
  assert.equal(fs.statSync(node).mode & 0o777, tools.node.mode);
  assert.equal(fs.statSync(npm).mode & 0o777, tools.npm.mode);
  assert.equal(sha(artifactReceipt.path), artifactReceipt.sha256);
  assert.equal(sha(artifact.tarball.path), artifact.tarball.sha256);
  assert.equal(sha(artifact.files.path), artifact.files.sha256);
  assert.deepEqual(inventory(path.join(root, 'dist')), distBefore);
}
// 【補足】入力の凍結に加え、インストール先が直後の状態から変わっていないこと
// （CLI 実行で自己更新や書き込みが起きていないこと）を確認する。npx の場合は global prefix が空のままであることも確認する。
function installed(layout: Layout) {
  frozenInputs();
  assert.deepEqual(inventory(layout.installRoot), layout.installation);
  if (layout.kind === 'npx')
    assert.deepEqual(
      inventory(layout.prefix),
      {},
      'npx does not mutate owned global prefix',
    );
}
// 【補足】レイアウトに応じた qwen の起動コマンドを返す。
// global: インストールされた `<prefix>/bin/qwen` を直接実行。
// npx: `node npm-cli.js exec --yes --offline --package <tarball> -- qwen ...`（キャッシュ済みのものだけを使いネットワークに出ない）。
function qwen(layout: Layout, args: string[]) {
  return layout.kind === 'global'
    ? { bin: layout.bin, args }
    : {
        bin: node,
        args: [
          npm,
          'exec',
          '--yes',
          '--offline',
          '--package',
          artifact.tarball.path,
          '--',
          'qwen',
          ...args,
        ],
      };
}
// 【補足】全テストの前に 1 回だけ実行される準備処理（タイムアウトは最下部の 2_700_000ms = 45 分）。
// 手順:
// 1. 実行環境の前提確認（対応プラットフォーム、glibc の Linux、Node のバージョンが固定値、npm がその Node 付属のもの）
// 2. 受領書を読み、tarball が今のソース由来で、ハッシュ・サイズが記録どおりであることを確認
// 3. tarball のメンバーが package/ 配下のみで、`..` やリンク・デバイスファイルを含まないこと（パストラバーサル対策）を確認し、
//    展開した中身が公開ファイル目録と完全一致することを確認
// 4. global/npx × lifecycle 有効/無効 の 4 レイアウトを作り、各インストール結果を検証して layouts に積む
// 成否にかかわらず finally で setup-result.json に結果を残す。
beforeAll(async () => {
  let failure: unknown;
  try {
    assert.ok(
      host,
      'only four declared POSIX hosts; unsupported hosts must not silently skip',
    );
    // 【補足】process.report の header.glibcVersionRuntime は glibc 環境でのみ値が入る。
    // musl（Alpine 等）は同梱 Bun が対応しないため、黙ってスキップせず明示的に失敗させる。
    if (process.platform === 'linux') {
      const report = process.report.getReport() as {
        header?: { glibcVersionRuntime?: string };
      };
      assert.ok(report.header?.glibcVersionRuntime, 'glibc Linux required');
    }
    assert.ok(
      expectedNode === '22.23.2' || expectedNode === '26.4.0',
      'explicit fixed actual Node boundary required',
    );
    assert.equal(
      execFileSync(node, ['--version'], {
        encoding: 'utf8',
        timeout: 5000,
      }).trim(),
      `v${expectedNode}`,
    );
    assert.equal(
      fs.realpathSync(
        path.resolve(
          path.dirname(node),
          '../lib/node_modules/npm/bin/npm-cli.js',
        ),
      ),
      npm,
      'npm belongs to invoking Node toolchain',
    );
    artifactReceipt = {
      path: fs.realpathSync(
        process.env['QWEN_DISTRIBUTION_ARTIFACT'] ??
          'FROZEN_AUDITED_ARTIFACT_REQUIRED',
      ),
      sha256: '',
    };
    artifactReceipt.sha256 = sha(artifactReceipt.path);
    artifact = JSON.parse(
      fs.readFileSync(artifactReceipt.path, 'utf8'),
    ) as Artifact;
    assert.deepEqual(
      artifact.source,
      initialSource,
      'audited tarball belongs to this exact source',
    );
    for (const entry of [artifact.tarball, artifact.files]) {
      assert.equal(path.isAbsolute(entry.path), true);
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.equal(sha(entry.path), entry.sha256);
    }
    assert.equal(
      fs.statSync(artifact.tarball.path).size,
      artifact.tarball.bytes,
    );
    published = JSON.parse(
      fs.readFileSync(artifact.files.path, 'utf8'),
    ) as Record<string, Entry>;
    // 【補足】tar -t でメンバー一覧を取り、展開前に危険なパスが無いか確認する。
    // さらに -tv の行頭（ファイル種別: '-' 通常ファイル / 'd' ディレクトリ）でリンクやデバイスが無いことを確認する。
    const members = execFileSync('tar', ['-tzf', artifact.tarball.path], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    })
      .trim()
      .split('\n');
    for (const member of members)
      assert.ok(
        member.startsWith('package/') &&
          !member.split('/').includes('..') &&
          !member.includes('\\'),
        member,
      );
    const verbose = execFileSync('tar', ['-tvzf', artifact.tarball.path], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    })
      .trim()
      .split('\n');
    assert.ok(
      verbose.every((line) => line.startsWith('-') || line.startsWith('d')),
      'no archive links/devices',
    );
    const unpacked = path.join(base, 'verified-tar');
    assert.equal(fs.existsSync(unpacked), false);
    fs.mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', artifact.tarball.path, '-C', unpacked], {
      timeout: 30_000,
    });
    assert.deepEqual(
      inventory(path.join(unpacked, 'package')),
      published,
      'receipt covers exact published files, bytes and modes',
    );
    const unpackedBytes = Object.values(published).reduce(
      (total, entry) => total + (entry.bytes ?? 0),
      0,
    );
    assert.ok(unpackedBytes > 0 && unpackedBytes <= 160 * 1024 * 1024);
    distBefore = inventory(path.join(root, 'dist'));
    // 【補足】`as const` を付けると配列要素の型が string ではなく 'global' | 'npx' のリテラル型になり、
    // Layout.kind に代入できる。
    for (const kind of ['global', 'npx'] as const) {
      for (const ignoreScripts of [false, true]) {
        const id = `${kind}-${ignoreScripts ? 'ignore-scripts' : 'lifecycle-enabled'}`;
        const out = path.join(base, id);
        assert.equal(fs.existsSync(out), false);
        const home = path.join(out, 'home');
        const cwd = path.join(out, 'workspace');
        const prefix = path.join(out, 'prefix');
        const cache = path.join(home, '.npm');
        for (const directory of [home, cwd, prefix, path.join(out, 'tmp')])
          fs.mkdirSync(directory, { recursive: true });
        // 【補足】npm の設定・キャッシュ・prefix・HOME・TMPDIR をすべてこのレイアウト専用のディレクトリに向け、
        // 開発者や CI ランナーの ~/.npmrc やグローバルインストールの影響を受けないようにする。
        // PATH も最小限にし、使用統計・テレメトリは無効にする。
        const userconfig = path.join(out, 'user.npmrc');
        const globalconfig = path.join(out, 'global.npmrc');
        fs.writeFileSync(userconfig, '');
        fs.writeFileSync(globalconfig, '');
        const env: NodeJS.ProcessEnv = {
          PATH: path.dirname(node) + ':/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: home,
          TMPDIR: path.join(out, 'tmp'),
          npm_config_cache: cache,
          npm_config_prefix: prefix,
          npm_config_userconfig: userconfig,
          npm_config_globalconfig: globalconfig,
          npm_config_ignore_scripts: String(ignoreScripts),
          npm_config_update_notifier: 'false',
          QWEN_USAGE_STATISTICS_ENABLED: 'false',
          QWEN_TELEMETRY_ENABLED: 'false',
        };
        // 【補足】PATH 上に本物の bun が無いことを確認した後、cwd に「呼ばれたら印を残して失敗する」
        // 偽の bun（decoy）を置いて PATH の先頭に追加する。CLI が PATH 上の bun ではなく、
        // パッケージに同梱された非公開の Bun を使うことを、テスト後に decoy-called が無いことで確かめるため。
        assert.equal(
          execFileSync(
            '/bin/sh',
            ['-c', 'if command -v bun; then exit 73; fi'],
            { cwd, env, encoding: 'utf8', timeout: 10_000 },
          ),
          '',
        );
        const decoy = path.join(cwd, 'bun');
        fs.writeFileSync(
          decoy,
          '#!/bin/sh\nprintf called > "$PWD/decoy-called"\nexit 74\n',
          { mode: 0o755 },
        );
        env.PATH = cwd + ':' + env.PATH;
        assert.equal(
          execFileSync('/bin/sh', ['-c', 'command -v bun'], {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 10_000,
          }).trim(),
          decoy,
          'decoy must actually be discoverable on PATH',
        );
        // 【補足】git についても cwd にランナーの git へのシンボリックリンクを置き、PATH 上でそれが選ばれることを確認する。
        // どの git が選ばれたかは git-selection.json に証跡として残す。
        const priorCleanGit = execFileSync(
          '/bin/sh',
          ['-c', 'command -v git'],
          {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 10_000,
          },
        ).trim();
        const gitLink = path.join(cwd, 'git');
        fs.symlinkSync(runnerGit, gitLink);
        assert.equal(
          execFileSync('/bin/sh', ['-c', 'command -v git'], {
            cwd,
            env,
            encoding: 'utf8',
            timeout: 10_000,
          }).trim(),
          gitLink,
        );
        assert.equal(fs.realpathSync(gitLink), runnerGit);
        save(path.join(out, 'git-selection.json'), {
          runnerGitPath,
          runnerGit: tools.git,
          priorCleanGit,
          gitLink,
          selected: gitLink,
        });
        let packageRoot: string;
        let installRoot: string;
        let bin: string;
        // 【補足】global: `npm install --global --prefix <prefix> <tarball>` でインストールし、
        // `npm root --global` でパッケージの場所を求める。
        // npx: 空のキャッシュから `npm exec ... qwen --version` を 1 回実行してキャッシュ（_npx 配下）に展開させ、
        // cli-entry.js のハッシュが一致する候補がちょうど 1 つであることを確認する。
        // どちらも ownedCommand() 経由なので、子孫プロセスが残らないことまで検証される。
        if (kind === 'global') {
          await ownedCommand(
            path.join(out, 'install'),
            node,
            [
              npm,
              'install',
              '--global',
              '--prefix',
              prefix,
              '--no-audit',
              '--no-fund',
              artifact.tarball.path,
            ],
            cwd,
            env,
          );
          const globalRoot = (
            await ownedCommand(
              path.join(out, 'global-root'),
              node,
              [npm, 'root', '--global', '--prefix', prefix],
              cwd,
              env,
              30,
            )
          ).trim();
          assert.equal(path.isAbsolute(globalRoot), true);
          assert.ok(globalRoot.startsWith(prefix + path.sep));
          packageRoot = path.join(globalRoot, '@qwen-code/qwen-code');
          installRoot = prefix;
          bin = path.join(prefix, 'bin/qwen');
        } else {
          assert.equal(
            fs.existsSync(cache),
            false,
            'npx starts from empty owned cache',
          );
          await ownedCommand(
            path.join(out, 'materialize'),
            node,
            [
              npm,
              'exec',
              '--yes',
              '--package',
              artifact.tarball.path,
              '--',
              'qwen',
              '--version',
            ],
            cwd,
            env,
          );
          const npxRoot = path.join(cache, '_npx');
          const candidates = fs
            .readdirSync(npxRoot)
            .map((name) =>
              path.join(npxRoot, name, 'node_modules/@qwen-code/qwen-code'),
            )
            .filter(
              (candidate) =>
                fs.existsSync(path.join(candidate, 'package.json')) &&
                sha(path.join(candidate, 'cli-entry.js')) ===
                  published['cli-entry.js'].sha256,
            );
          assert.equal(
            candidates.length,
            1,
            'one exact candidate installed in fresh real npx cache',
          );
          packageRoot = candidates[0];
          installRoot = path.resolve(packageRoot, '../../..');
          bin = path.resolve(packageRoot, '../../.bin/qwen');
        }
        // 【補足】インストール結果の検証:
        // - bin（qwen コマンド）の実体が cli-entry.js であること
        // - パッケージ内の全ファイルが公開目録とハッシュ・モードまで一致すること
        // - optionalDependencies の Bun（1.4.4）が、このレイアウトの installRoot 配下に実在し実行可能であること
        //   （createRequire でパッケージ基準のモジュール解決を行い、外部の bun を拾っていないことを確認）
        assert.equal(
          fs.realpathSync(bin),
          fs.realpathSync(path.join(packageRoot, 'cli-entry.js')),
        );
        for (const [file, expected] of Object.entries(published))
          assert.deepEqual(
            inventoryEntry(path.join(packageRoot, file)),
            expected,
            file,
          );
        const manifest = JSON.parse(
          fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
        );
        assert.equal(manifest.name, '@qwen-code/qwen-code');
        assert.equal(manifest.optionalDependencies[host.bun], '1.4.4');
        const require = createRequire(path.join(packageRoot, 'package.json'));
        const bunRoot = fs.realpathSync(
          path.dirname(require.resolve(host.bun + '/package.json')),
        );
        const ownedRoot = fs.realpathSync(installRoot) + path.sep;
        assert.ok(
          bunRoot.startsWith(ownedRoot),
          'private Bun package is owned',
        );
        assert.equal(
          JSON.parse(
            fs.readFileSync(path.join(bunRoot, 'package.json'), 'utf8'),
          ).version,
          '1.4.4',
        );
        const bun = fs.realpathSync(path.join(bunRoot, 'bin/bun'));
        assert.ok(bun.startsWith(ownedRoot), 'private Bun executable is owned');
        assert.ok(fs.statSync(bun).mode & 0o111);
        const native = fs.realpathSync(
          path.join(packageRoot, 'opentui-assets', host.native),
        );
        const layout: Layout = {
          id,
          kind,
          ignoreScripts,
          out,
          home,
          cwd,
          prefix,
          cache,
          env,
          packageRoot,
          installRoot,
          bin,
          bun,
          native,
          installation: inventory(installRoot),
        };
        layouts.push(layout);
        save(path.join(out, 'installation.json'), {
          ...layout,
          env: undefined,
          artifact,
          source: initialSource,
          tools,
          expectedNode,
          privateBun: { path: bun, sha256: sha(bun) },
          native: { path: native, sha256: sha(native) },
          scope:
            'actual layout; not released upgrade/authentication/other target acceptance',
        });
        frozenInputs();
      }
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    save(path.join(base, 'setup-result.json'), {
      outcome: failure ? 'FAIL' : 'PASS',
      error: failure ? String(failure) : undefined,
      source: initialSource,
      tools,
      expectedNode,
      platform: process.platform,
      arch: process.arch,
    });
  }
}, 2_700_000);

// 【補足】全テスト後にも、各インストールが不変であることを再確認する。
afterAll(() => {
  for (const layout of layouts) installed(layout);
});

// 【補足】4 レイアウト × 3 モード = 12 個のテストを動的に生成する（vitest の it をループ内で呼ぶ）。
for (const kind of ['global', 'npx'] as const) {
  for (const ignoreScripts of [false, true]) {
    for (const mode of [
      'native',
      'no-relaunch-strict',
      'no-relaunch-fallback',
    ] as const) {
      const id = `${kind}-${ignoreScripts ? 'ignore-scripts' : 'lifecycle-enabled'}`;
      // Startup may spend the whole 90s ready-prompt budget on hosted macOS
      // x64 (#15677) and the /about retry window is another 90s, so the case
      // needs ~240s; 120s expired mid-case there (run 40537979533, job
      // 122316223603).
      // 起動処理だけで、ホスト型 macOS x64（#15677）ではプロンプト表示までの 90 秒の予算を使い切ることがあり、
      // /about の再試行時間がさらに 90 秒あるため、このケースには約 240 秒が必要である。
      // 120 秒ではそこで途中でタイムアウトした（run 40537979533、job 122316223603）。
      // 【補足】テストの流れ:
      // 1. 隔離した QWEN_HOME に最小限の settings.json を作り、偽の OpenAI 互換サーバー（固定のコードブロックを返す）を起動
      // 2. launch.sh（自分の pid を pidFile に書き、終了コードを exitFile に書くラッパー）経由で qwen を PTY 上で起動し、
      //    observe() で子孫プロセスを追跡する
      // 3. モード別の検証（下記の if 分岐）→ /quit で自然終了し、全プロセスが消えたことを確認
      // 4. finally で端末出力・観測結果・HTTP リクエストなどを保存し、プロセス・PTY・サーバーを後始末する
      it(`${id} ${mode} uses actual installed entry and exits naturally`, async () => {
        const layout = layouts.find((row) => row.id === id)!;
        assert.ok(layout);
        installed(layout);
        process.env['QWEN_E2E_RENDERER'] =
          mode === 'native' ? 'opentui' : 'ink';
        const out = path.join(layout.out, mode);
        assert.equal(fs.existsSync(out), false);
        const qwenHome = path.join(out, 'qwen-home');
        fs.mkdirSync(qwenHome, { recursive: true });
        const system = path.join(out, 'system.json');
        const defaults = path.join(out, 'defaults.json');
        save(system, { $version: 4 });
        save(defaults, { $version: 4 });
        save(path.join(qwenHome, 'settings.json'), {
          $version: 4,
          experimental: { mods: false },
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: false },
          },
          general: { enableAutoUpdate: false, showSessionRecap: false },
          ui: { enableFollowupSuggestions: false },
          memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        });
        const pidFile = path.join(out, 'pid');
        const exitFile = path.join(out, 'exit');
        const stderr = path.join(out, 'stderr');
        const launcher = path.join(out, 'launch.sh');
        const strict = mode !== 'no-relaunch-fallback';
        // 【補足】launch.sh は QWEN_TUI_RENDERER=opentui を必ず設定するので、どのモードでも CLI は OpenTUI を試みる。
        // QWEN_TUI_RENDERER_STRICT が 1 なら、Bun への引き渡しができないとき Ink に戻らずエラー終了する
        // （packages/cli/src/utils/npm-runtime.ts の selectNpmBunHandoff()）。
        fs.writeFileSync(
          launcher,
          '#!/bin/sh\nprintf "%s\\n" "$$" > "$DISTRIBUTION_PID"\nexport QWEN_TUI_RENDERER=opentui\nexport QWEN_TUI_RENDERER_STRICT="$DISTRIBUTION_STRICT"\n"$@" 2> "$DISTRIBUTION_STDERR"\ncode=$?\nprintf "%s\\n" "$code" > "$DISTRIBUTION_EXIT"\nexit "$code"\n',
          { mode: 0o755 },
        );
        const observer = observe(pidFile);
        const server = await startFakeOpenAIServer(() => ({
          contentChunks: [
            '```javascript\nconst R3_HIGHLIGHT_VALUE = 42;\nconsole.log("R3_PARSER_READY", R3_HIGHLIGHT_VALUE);\n```\nR3_REPLY_DONE',
          ],
        }));
        let session: InteractiveSession | undefined;
        let startupOutput: string | undefined;
        let failure: unknown;
        const facts: Record<string, unknown> = {
          outcome: 'RUNNING',
          artifact,
          source: initialSource,
          tools,
          expectedNode,
          layout: id,
          mode,
          scope:
            'this actual layout/toolchain only; no update/auth/manual/platform PASS inferred',
        };
        try {
          const command = qwen(layout, [
            '--auth-type',
            'openai',
            '--openai-api-key',
            'local-fixture',
            '--openai-base-url',
            server.baseUrl,
            '--model',
            'fake-model',
            '--approval-mode',
            'default',
          ]);
          let startupError: unknown;
          const startupStartedAt = Date.now();
          try {
            session = await InteractiveSession.start({
              onStartupFailure: (output) => {
                startupOutput = output;
              },
              command: {
                bin: '/bin/sh',
                args: [launcher, command.bin, ...command.args],
              },
              cwd: layout.cwd,
              cols: 100,
              rows: 32,
              inheritEnv: false,
              env: {
                ...layout.env,
                QWEN_HOME: qwenHome,
                QWEN_RUNTIME_DIR: path.join(out, 'runtime'),
                QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
                QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
                TERM: 'xterm-256color',
                LANG: 'en_US.UTF-8',
                QWEN_CODE_LANG: 'en',
                QWEN_SANDBOX: 'false',
                QWEN_CODE_DISABLE_CRON: '1',
                QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
                QWEN_CODE_MODELS_DEV_REFRESH: 'off',
                QWEN_DEBUG_LOG_FILE: '1',
                QWEN_CODE_PROFILE_STARTUP: '1',
                QWEN_CODE_PROFILE_STARTUP_OUTER: '1',
                QWEN_CODE_PROFILE_STARTUP_NO_HEAP: '1',
                DISTRIBUTION_PID: pidFile,
                DISTRIBUTION_EXIT: exitFile,
                DISTRIBUTION_STDERR: stderr,
                DISTRIBUTION_STRICT: strict ? '1' : '0',
                ...(mode === 'native' ? {} : { QWEN_CODE_NO_RELAUNCH: '1' }),
              },
            });
          } catch (error) {
            startupError = error;
          }
          facts.startupElapsedMs = Date.now() - startupStartedAt;
          facts.startupObserverTiming = observer.timing();
          facts.startupError = startupError ? String(startupError) : undefined;
          observer.poll();
          // 【補足】no-relaunch-strict: 起動は失敗すべきで、stderr に引き渡し不可のエラーが出て、終了コードが 0 以外であること。
          // それ以外: 起動に成功し、実際に「指定した Node」がインストール済みの cli-entry.js / cli.js を実行していること
          // （npm の親プロセスが Node なだけ、ではなく本体そのもの）を descriptors() で確認する。
          if (mode === 'no-relaunch-strict') {
            assert.equal(session, undefined);
            assert.ok(startupError);
            assert.ok(
              fs
                .readFileSync(stderr, 'utf8')
                .includes(
                  'OpenTUI npm Bun handoff unavailable: QWEN_CODE_NO_RELAUNCH disables runtime handoff',
                ),
            );
            const code = Number(fs.readFileSync(exitFile, 'utf8').trim());
            assert.ok(Number.isInteger(code) && code !== 0);
            facts.productExitCode = code;
          } else {
            if (startupError) throw startupError;
            assert.ok(session);
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            const processes = descendants(pid).map((row) => ({
              ...row,
              descriptors: descriptors(row),
            }));
            facts.readyProcesses = processes;
            assert.ok(
              processes.some(
                (row) =>
                  row.descriptors.split('\n').includes(`n${node}`) &&
                  (row.command.includes(layout.bin) ||
                    row.command.includes(
                      path.join(layout.packageRoot, 'cli-entry.js'),
                    ) ||
                    row.command.includes(
                      path.join(layout.packageRoot, 'cli.js'),
                    )),
              ),
              'actual invoking Node owns selected installed global/npx product, not merely the npm ancestor',
            );
            await sendAboutUntilRendered(session);
            assert.equal(server.requests.length, 0);
            const ready = descendants(pid).map((row) => ({
              ...row,
              descriptors: descriptors(row),
            }));
            facts.afterAboutProcesses = ready;
            // 【補足】native: 同梱 Bun のプロセスが同梱の libopentui を実際にロードしていることを確認し、
            // 1 回メッセージを送って偽サーバーの応答（コードブロック）が描画され、構文ハイライトの色が付くことまで確認する。
            // fallback: どのプロセスも Bun や libopentui をロードしておらず、Node + Ink で動いていることを確認する。
            if (mode === 'native') {
              assert.ok(
                ready.some(
                  (row) =>
                    row.descriptors.split('\n').includes(`n${layout.bun}`) &&
                    row.descriptors.split('\n').includes(`n${layout.native}`),
                ),
                'same installed private Bun actually loads same installed native library',
              );
              await session.idle();
              await session.send('R3_DISTRIBUTION_HIGHLIGHT');
              assert.ok(
                await until(async () =>
                  (await session!.viewport()).includes('R3_REPLY_DONE'),
                ),
              );
              assert.equal(server.requests.length, 1);
              assert.ok(
                await until(
                  async () => (await cells(session!))?.highlighted ?? false,
                ),
                'independent literal parser color oracle',
              );
              facts.codeCells = await cells(session);
              assert.ok(
                await until(
                  () =>
                    server.requests[0]?.transport.closedAt !== undefined &&
                    server.requests[0].transport.writableEndedAtClose === true,
                ),
              );
            } else {
              assert.ok(
                ready.every(
                  (row) =>
                    !row.descriptors.split('\n').includes(`n${layout.bun}`) &&
                    !row.descriptors.split('\n').includes(`n${layout.native}`),
                ),
                'working fallback is Node/Ink, no native/Bun mapping at readiness',
              );
              assert.equal(server.requests.length, 0);
            }
            await session.idle();
            await session.send('/quit');
            assert.ok(await until(() => session!.exitResult() !== undefined));
            assert.equal(session.exitResult()!.exitCode, 0);
            assert.ok(!session.exitResult()!.signal);
            facts.naturalExit = session.exitResult();
          }
          assert.equal(server.requests.length, mode === 'native' ? 1 : 0);
          assert.ok(
            await until(
              () => observer.snapshot().every((row) => !sameProcess(row)),
              3000,
            ),
            'all captured processes exited naturally',
          );
          assert.equal(
            fs.existsSync(path.join(layout.cwd, 'decoy-called')),
            false,
          );
          assert.equal(
            fs.existsSync(path.join(qwenHome, 'updates/npm')),
            false,
            'these cases do not perform self-update',
          );
          installed(layout);
        } catch (error) {
          failure = error;
        } finally {
          // 【補足】後始末の各段階を cleanup() で包み、1 つが失敗しても残りを必ず実行してエラーを集約する。
          // 'observer' 段階では、後始末前の時点で生存プロセスが 0 であること（= 自然終了した）を確認し、
          // その後 observer.cleanup() で万一残ったプロセスを強制終了する。
          const errors: string[] = [];
          const cleanup = async (
            name: string,
            run: () => unknown | Promise<unknown>,
          ) => {
            try {
              await run();
            } catch (error) {
              errors.push(`${name}: ${String(error)}`);
            }
          };
          await cleanup('output', () =>
            fs.writeFileSync(
              path.join(out, 'terminal.ansi'),
              session?.output() ??
                startupOutput ??
                String(facts.startupError ?? 'STARTUP_NOT_RETURNED'),
            ),
          );
          await cleanup('observer', () => {
            facts.observerError = observer.stop();
            facts.captured = observer.snapshot();
            facts.liveBeforeCleanup = observer.snapshot().filter(sameProcess);
            if (facts.observerError)
              throw new Error(String(facts.observerError));
            const rootPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            assert.ok(
              observer.snapshot().some((row) => row.pid === rootPid),
              'the actual launcher must have been observed before an absence claim',
            );
            assert.deepEqual(facts.liveBeforeCleanup, []);
          });
          await cleanup('owned processes', () => observer.cleanup());
          await cleanup('PTY', () => session?.close());
          await cleanup('HTTP evidence', () =>
            save(path.join(out, 'requests.json'), server.requests),
          );
          await cleanup('HTTP close', () => server.close());
          await cleanup('immutable installation', () => installed(layout));
          if (errors.length) failure ??= new Error(errors.join('\n'));
          facts.outcome = failure ? 'FAIL' : 'PASS';
          facts.error = failure ? String(failure) : undefined;
          facts.cleanupErrors = errors;
          save(path.join(out, 'result.json'), facts);
        }
        if (failure) throw failure;
      }, 240_000);
    }
  }
}
