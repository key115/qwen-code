/**
 * SPDX-License-Identifier: Apache-2.0
 * Run after npm run build. Uses real, pinned interpreters and the built updater;
 * intentionally independent of Vitest's Bun module loader and coverage support.
 */
// （上記: npm run build の後に実行すること。固定バージョンの本物のインタープリター（Node / Bun）と
// ビルド済みのアップデーターを使う。Vitest の Bun 用モジュールローダーやカバレッジ機能とは
// 意図的に切り離している）
// 【補足】このファイルの役割: スタンドアロン版（Node または Bun ランタイム同梱の配布形態）の
// 自己アップデート処理（packages/cli/src/ui/standalone-update.ts のビルド成果物）を、本物の
// ランタイムで検証する回帰テストスクリプト。`npm run test:standalone:runtimes[:ci]` から実行される。
// 3 つの起動モード:
// 1. `--ci`: 固定バージョンの Node / Bun アーカイブをダウンロード（ハッシュ検証付き）して展開し、
//    自分自身を通常モードで子プロセス起動する。
// 2. 通常モード（引数なし）: 自己署名 TLS 証明書を作り、Node と Bun それぞれをホストにして
//    `--worker` モードを順に起動する。
// 3. `--worker <root> <node> <bun> <host>`: ローカル HTTPS の偽アップデートサーバーを立て、
//    更新・ロールバック・各種失敗ケースを多数のシナリオで検証する（本体）。
// assert は node:assert/strict（JUnit の assertEquals 等に相当、失敗すると例外）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { createHash } from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fetchVerifiedArchive,
  sweepRuntimeCache,
} from './lib/runtime-archive-cache.js';
import {
  BUN_VERSION,
  NODE_VERSION,
  RUNTIME_ARCHIVE_DIGESTS,
} from './lib/standalone-runtime-pins.js';

const script = fileURLToPath(import.meta.url);
const repo = path.dirname(path.dirname(script));
// The release pool shares a runner with the rest of the matrix, so these
// subprocess probes run about twice as slowly there: in release run
// 39621619809 (v0.26.0, then capped at 300 s per worker and 600 s outer) the
// node worker passed at 294 s while the bun worker was SIGTERM'd at 301 s, so
// bun's full duration was never observed. Main has since raised those caps to
// 600 s / 1200 s (#15025); this change brings both DOWN, deriving the outer
// spawn from the worker cap so the closed budget fits quality_scripts'
// 30-minute ceiling: 2 x 540 s + 60 s setup. Each process's setup shares that
// small cap so a slow download, tar or probe fails on its own budget instead
// of consuming a worker's share of the outer cap. release-workflow.test.js
// checks the closed budget against the job's total.
//
// 日本語
// リリース用のランナープールはマトリクスの他ジョブとランナーを共有するため、これらの
// サブプロセスによる検査はそこで約 2 倍遅くなる。リリース実行 39621619809（v0.26.0、当時は
// ワーカーごと 300 秒・外側 600 秒の上限）では、node ワーカーは 294 秒で通過したが、bun ワーカーは
// 301 秒で SIGTERM され、bun の全所要時間は観測できなかった。その後 main では上限が
// 600 秒 / 1200 秒に引き上げられた（#15025）。この変更では両方を *引き下げ*、外側の spawn の上限を
// ワーカー上限から導出して、閉じた予算が quality_scripts の 30 分上限に収まるようにする:
// 2 × 540 秒 + 60 秒のセットアップ。各プロセスのセットアップもこの小さな上限を共有するので、
// 遅いダウンロード・tar・検査は、ワーカーの取り分を食いつぶす前にそれ自身の予算で失敗する。
// release-workflow.test.js がこの閉じた予算をジョブ全体の上限と照合している。
const SETUP_TIMEOUT_MS = 60_000;
const WORKER_TIMEOUT_MS = 540_000;
const CI_TIMEOUT_MS = 2 * WORKER_TIMEOUT_MS + SETUP_TIMEOUT_MS;
// 【補足】sha = ファイルの SHA-256（スナップショット比較用）。run = 子プロセスを同期実行し、
// エラー・シグナル・非 0 終了をすべて assert で失敗扱いにして stdout を返すヘルパー。
const sha = (file) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const run = (bin, args, options = {}) => {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  assert.equal(result.error, undefined, `${bin}: ${result.error}`);
  assert.equal(result.signal, null, `${bin}: ${result.signal}`);
  assert.equal(result.status, 0, `${bin}: ${result.stderr}`);
  return result.stdout.trim();
};

// A setup phase shares one deadline across its downloads, extractions and
// probes: each call spends what remains instead of inheriting run()'s 300 s
// default, and fetchVerifiedArchive's per-attempt 300 s signal is replaced by
// the same budget. Wrapped here rather than by lowering run()'s default, which
// also serves the worker/updater fixtures.
//
// 日本語
// セットアップ段階は、ダウンロード・展開・検査のすべてで 1 つの締め切りを共有する: 各呼び出しは
// run() の既定値 300 秒を引き継ぐのではなく残り時間だけを使い、fetchVerifiedArchive の
// 試行ごとの 300 秒シグナルも同じ予算に置き換える。run() の既定値を下げるのではなくここで
// 包んでいるのは、run() がワーカー／アップデーターのフィクスチャでも使われるため。
// 【補足】AbortSignal.timeout(ms) は指定時間後に自動で中断される中断シグナル（AbortSignal）。
const makeSetupBudget = () => {
  const deadline = Date.now() + SETUP_TIMEOUT_MS;
  const remaining = () => Math.max(1, deadline - Date.now());
  return {
    run: (bin, args) => run(bin, args, { timeout: remaining() }),
    fetch: (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(remaining()) }),
  };
};

// 【補足】ワーカー本体。node または bun で起動され（host）、ビルド済みの standalone-update.js を
// import して、以下を順に検証する:
// 1. インストール情報の判定とレジストリ問い合わせ（Bun では npm を呼ばないこと）
// 2. node / bun 両ペイロードでの更新 → ロールバック（プロジェクトの preload が実行されないこと）
// 3. バージョン不一致・バージョン表記の正規化・環境変数 CLI_VERSION による偽装の扱い
// 4. CLI 欠落・構文エラー・異常終了・別ランタイムのバイナリなど失敗ケースで何も変更されないこと
// 5. 不正な manifest.json でネットワーク・一時ディレクトリ確保の前に拒否されること
// 失敗時は、どのフェーズ（phase）で失敗したかを JSON で stderr に出してから再 throw する。
async function worker(root, node, bun, expectedHost) {
  const host = process.versions.bun ? 'bun' : 'node';
  assert.equal(host, expectedHost);
  assert.equal(
    host === 'bun' ? process.versions.bun : process.version,
    host === 'bun' ? BUN_VERSION : `v${NODE_VERSION}`,
  );
  console.log(
    JSON.stringify({
      host,
      version: process.version,
      bun: process.versions.bun,
      binarySha256: sha(process.execPath),
    }),
  );
  const started = performance.now();
  let phase = 'setup';
  const originalExecFile = childProcess.execFile;
  let probeCount = 0;
  // 【補足】child_process.execFile を差し替えて（モンキーパッチ）、アップデーターが新バイナリを
  // 検査（スモークテスト）する呼び出しの所要時間・結果をログに出す。syncBuiltinESMExports() は、
  // CommonJS 側で書き換えたビルトインモジュールの値を ESM の名前付き import にも反映させる Node の API。
  childProcess.execFile = (command, args, options, callback) => {
    const probeStarted = performance.now();
    const probePhase = args[0] === '-e' ? 'identity' : args.at(-1);
    return originalExecFile(command, args, options, (err, out, stderr) => {
      probeCount++;
      console.log(
        JSON.stringify({
          host,
          phase,
          probePhase,
          elapsedMs: Math.round(performance.now() - probeStarted),
          code: err?.code ?? 0,
          signal: err?.signal ?? null,
          killed: err?.killed ?? false,
        }),
      );
      callback(err, out, stderr);
    });
  };
  syncBuiltinESMExports();
  const originalEnv = { ...process.env };
  const originalCwd = process.cwd();
  const tmp = path.join(root, 'tmp');
  const home = path.join(root, 'home');
  const compileCache = path.join(root, 'node-compile-cache');
  for (const dir of [tmp, home]) fs.mkdirSync(dir);
  Object.assign(process.env, {
    HOME: home,
    QWEN_HOME: path.join(home, '.qwen'),
    NODE_COMPILE_CACHE: compileCache,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    SHELL: '/bin/sh',
    QWEN_REQUIRE_SIGNATURE: '0',
    QWEN_UPDATE_TEST_ENV: 'preserved',
  });
  delete process.env.NODE_DISABLE_COMPILE_CACHE;
  // Observe allocations before importing the real built module. Bun 1.3.14
  // does not synchronize named builtin bindings; only claim zero allocations
  // on a host whose successful update passes the positive control below.
  //
  // 日本語
  // 本物のビルド済みモジュールを import する前に、一時ディレクトリの確保（mkdtempSync）を観測できる
  // ようにしておく。Bun 1.3.14 は名前付きビルトインのバインディングを同期しないため、「確保ゼロ」を
  // 主張するのは、更新成功時に下の陽性対照（positive control）を通過したホストだけにする。
  const allocations = [];
  const originalMkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...args) => {
    allocations.push(String(prefix));
    return originalMkdtemp(prefix, ...args);
  };
  syncBuiltinESMExports();
  const modulePath = path.join(
    repo,
    'packages/cli/dist/src/ui/standalone-update.js',
  );
  const {
    performStandaloneUpdate,
    prepareStandaloneUpdate,
    rollbackStandaloneUpdate,
  } = await import(pathToFileURL(modulePath).href);
  console.log(
    JSON.stringify({
      moduleSha256: sha(modulePath),
      sourceSha256: sha(
        path.join(repo, 'packages/cli/src/ui/standalone-update.ts'),
      ),
    }),
  );
  const target = `${process.platform}-${process.arch}`;
  const requests = [];
  let archive, filename, sums;
  // 【補足】ローカルの偽アップデートサーバー（HTTPS、自己署名証明書）。dist-tags（最新版 1.2.3）、
  // SHA256SUMS（チェックサム）、アーカイブ本体を返し、署名ファイル SHA256SUMS.sig は 404 にする
  // （QWEN_REQUIRE_SIGNATURE=0 で署名なしを許可）。requests に受信 URL を記録し、後で検証する。
  const server = https.createServer(
    {
      key: fs.readFileSync(path.join(path.dirname(root), 'key.pem')),
      cert: fs.readFileSync(path.join(path.dirname(root), 'cert.pem')),
    },
    (req, res) => {
      requests.push(req.url);
      if (req.url === '/-/package/%40qwen-code%2Fqwen-code/dist-tags') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ latest: '1.2.3' }));
      } else if (req.url.endsWith('/SHA256SUMS.sig')) {
        res.writeHead(404);
        res.end();
      } else if (req.url.endsWith('/SHA256SUMS')) res.end(sums);
      else if (req.url.endsWith('/' + filename))
        fs.createReadStream(archive).pipe(res);
      else {
        res.writeHead(404);
        res.end();
      }
    },
  );
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.QWEN_UPDATE_BASE_URL = `https://127.0.0.1:${server.address().port}`;
    const binaries = { node, bun };
    const { getInstallationInfo, getNpmCliPath } = await import(
      pathToFileURL(
        path.join(repo, 'packages/cli/dist/src/utils/installationInfo.js'),
      ).href
    );
    const { fetchGlobalNpmUpdateInfo } = await import(
      pathToFileURL(
        path.join(repo, 'packages/cli/dist/src/ui/utils/updateCheck.js'),
      ).href
    );
    // 【補足】シナリオ「real-installation-registry-entry」: スタンドアロン版のディレクトリ構成を偽装し、
    // getInstallationInfo がスタンドアロンと判定すること、更新確認で Node ホストは npm view を
    // 1 回呼び、Bun ホストは npm を呼ばずにレジストリへ直接 HTTP で問い合わせることを確認する。
    const detected = path.join(root, 'detected-install');
    for (const subdir of ['bin', 'lib', 'node/bin', `${host}/bin`])
      fs.mkdirSync(path.join(detected, subdir), { recursive: true });
    fs.copyFileSync(binaries[host], path.join(detected, host, 'bin', host));
    fs.chmodSync(path.join(detected, host, 'bin', host), 0o755);
    if (host === 'bun')
      fs.writeFileSync(
        path.join(detected, 'node/bin/node'),
        '#!/usr/bin/env sh\nexec "$(dirname "$0")/../../bun/bin/bun" "$@"\n',
        { mode: 0o755 },
      );
    fs.writeFileSync(path.join(detected, 'bin/qwen'), '#!/usr/bin/env sh\n', {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(detected, 'lib/cli.js'), '');
    fs.writeFileSync(
      path.join(detected, 'manifest.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        target,
        runtime: host,
        version: '1.0.0',
      }),
    );
    const savedArgv = process.argv[1];
    const registryEnv = { ...process.env };
    const registryRequestStart = requests.length;
    let npmCalls = 0;
    try {
      process.argv[1] = path.join(detected, 'lib/cli.js');
      for (const key of Object.keys(process.env))
        if (/^npm_config_/i.test(key)) delete process.env[key];
      Object.assign(process.env, {
        npm_config_registry: process.env.QWEN_UPDATE_BASE_URL,
        npm_config_userconfig: path.join(home, 'user.npmrc'),
        npm_config_globalconfig: path.join(home, 'global.npmrc'),
      });
      assert.equal(getInstallationInfo('', false).isStandalone, true);
      const info = await fetchGlobalNpmUpdateInfo(
        '@qwen-code/qwen-code',
        '1.0.0',
        'latest',
        async (command, args) => {
          npmCalls++;
          assert.equal(host, 'node', 'Bun standalone must not invoke npm');
          assert.equal(command, process.execPath);
          assert.deepEqual(args, [
            getNpmCliPath(),
            'view',
            '@qwen-code/qwen-code',
            'dist-tags.latest',
            '--json',
            '--global',
          ]);
          return { stdout: '"1.2.3"', stderr: '' };
        },
      );
      assert.equal(info.latest, '1.2.3');
      assert.equal(npmCalls, host === 'node' ? 1 : 0);
      assert.deepEqual(
        requests.slice(registryRequestStart),
        host === 'bun' ? ['/-/package/%40qwen-code%2Fqwen-code/dist-tags'] : [],
      );
      console.log(
        JSON.stringify({
          host,
          scenario: 'real-installation-registry-entry',
          npmCalls,
          requests: requests.slice(registryRequestStart),
        }),
      );
    } finally {
      process.argv[1] = savedArgv;
      for (const key of Object.keys(process.env))
        if (!(key in registryEnv)) delete process.env[key];
      Object.assign(process.env, registryEnv);
    }
    // 【補足】snapshot = ディレクトリ内容を（名前, ハッシュ）の木として取得し、更新前後の比較に使う。
    // installFixture = 「現在のインストール（installed）」と「前回のバックアップ（installed.old）」を作る。
    // clean = 失敗時に一時ファイルが残らず、installed / installed.old だけが残っていることを確認する。
    let allocationObservable = false;
    const snapshot = (dir) =>
      fs
        .readdirSync(dir)
        .sort()
        .map((name) => {
          const file = path.join(dir, name);
          return [
            name,
            fs.statSync(file).isDirectory() ? snapshot(file) : sha(file),
          ];
        });
    const installFixture = (dir, manifest) => {
      const live = path.join(dir, 'installed');
      fs.mkdirSync(live, { recursive: true });
      fs.mkdirSync(live + '.old');
      fs.mkdirSync(path.join(live, 'lib'));
      for (const entry of ['cli.js', 'cli-entry.js']) {
        fs.writeFileSync(
          path.join(live, 'lib', entry),
          "console.log('1.0.0');",
        );
      }

      fs.writeFileSync(
        path.join(live, 'manifest.json'),
        JSON.stringify(manifest),
      );
      fs.writeFileSync(path.join(live, 'sentinel'), 'original live');
      fs.writeFileSync(path.join(live + '.old', 'sentinel'), 'original backup');
      return live;
    };
    const clean = (dir) => {
      assert.deepEqual(fs.readdirSync(tmp).sort(), []);
      assert.deepEqual(fs.readdirSync(dir).sort(), [
        'installed',
        'installed.old',
      ]);
    };
    // Each host exercises both real payload interpreters. Reuse each unsigned
    // archive across cwd scenarios; all network requests still use verified TLS.
    // （各ホストで、本物のペイロード用インタープリター 2 種の両方を試す。署名なしアーカイブは cwd の
    // シナリオ間で使い回す。ネットワークリクエストはすべて検証付き TLS を使う）
    // 【補足】ペイロードには悪意ある bunfig.toml（preload 指定）を仕込み、アーカイブ内の設定が
    // 検査時に実行されないこと（archiveMarker が作られないこと）も確認する。
    for (const runtime of ['node', 'bun']) {
      const payload = path.join(root, `payload-${runtime}`, 'qwen-code');
      fs.mkdirSync(path.join(payload, runtime, 'bin'), { recursive: true });
      fs.copyFileSync(
        binaries[runtime],
        path.join(payload, runtime, 'bin', runtime),
      );
      fs.chmodSync(path.join(payload, runtime, 'bin', runtime), 0o755);
      fs.mkdirSync(path.join(payload, 'lib'));
      const archiveMarker = path.join(root, `archive-preload-${runtime}`);
      fs.writeFileSync(
        path.join(payload, 'bunfig.toml'),
        'preload = ["./archive-preload.cjs"]\n',
      );
      fs.writeFileSync(
        path.join(payload, 'archive-preload.cjs'),
        `require('fs').writeFileSync(${JSON.stringify(archiveMarker)},'executed');`,
      );

      const cli = path.join(payload, 'lib', 'cli.js');
      const launcher = path.join(payload, 'lib', 'cli-entry.js');
      fs.writeFileSync(launcher, 'import "./cli.js";');
      fs.writeFileSync(
        path.join(payload, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '1.2.3',
          target,
          runtime,
        }),
      );
      filename = `qwen-code-${target}${runtime === 'bun' ? '-opentui-preview' : ''}.tar.gz`;
      archive = path.join(root, filename);
      const packArchive = () => {
        const uncompressedArchive = archive.slice(0, -3);
        run('tar', [
          '-cf',
          uncompressedArchive,
          '-C',
          path.dirname(payload),
          'qwen-code',
        ]);
        // Avoid repeated compression work for the real interpreter fixtures.
        // （本物のインタープリターを含むフィクスチャの圧縮を何度も繰り返さないよう、圧縮レベル 0 にする）
        fs.writeFileSync(
          archive,
          gzipSync(fs.readFileSync(uncompressedArchive), { level: 0 }),
        );
        fs.rmSync(uncompressedArchive);
        sums = `${sha(archive)}  ${filename}\n`;
      };
      const writePayload = (source, version = '1.2.3') => {
        fs.writeFileSync(
          path.join(payload, 'manifest.json'),
          JSON.stringify({
            name: '@qwen-code/qwen-code',
            version,
            target,
            runtime,
          }),
        );
        fs.writeFileSync(cli, source);
      };
      const pack = (source, version) => {
        writePayload(source, version);
        packArchive();
      };
      pack(
        "if(process.env.QWEN_UPDATE_TEST_ENV!=='preserved')process.exit(19);console.log('1.2.3');",
      );
      // 【補足】cwd 系シナリオ: 更新処理中のカレントディレクトリや環境変数（NODE_OPTIONS / BUN_OPTIONS）、
      // bunfig.toml に「プロジェクト側の preload」を仕込んでも、新バイナリの検査時にそれが実行されない
      // ことを確認する（信頼できないプロジェクトのコードがアップデーター経由で動くのを防ぐ）。
      // noisy = preload が出力も行う、silent = 出力なし、version-* = --version 時だけ動く preload、
      // test / run = bunfig.toml の [test] / [run] セクション、legacy = runtime 未記載の古い manifest。
      // 各シナリオで「更新 → manifest が 1.2.3 → ロールバックで元に戻る」を検証する。
      for (const scenario of [
        'clean',
        'noisy',
        'silent',
        'version-noisy',
        'version-silent',
        'test',
        'run',
        'legacy',
      ]) {
        if (scenario === 'legacy' && runtime !== 'node') continue;
        phase = `${runtime}/${scenario}`;
        const dir = path.join(root, `${runtime}-${scenario}`);
        const live = installFixture(dir, {
          version: '1.0.0',
          target,
          ...(scenario === 'legacy' ? {} : { runtime }),
        });
        const before = snapshot(live);
        const cwd = path.join(root, `cwd-${runtime}-${scenario}`);
        fs.mkdirSync(cwd);
        const marker = path.join(cwd, 'marker');
        const noisy = scenario.includes('noisy');
        const versionOnly = scenario.startsWith('version-');
        const preload = path.join(cwd, 'preload.cjs');
        fs.writeFileSync(
          preload,
          `${versionOnly ? "if(process.argv.includes('--version')){" : ''}require('fs').writeFileSync(${JSON.stringify(marker)},'executed');${noisy ? "console.log('project preload output');" : ''}${versionOnly ? '}' : ''}`,
        );
        if (versionOnly) {
          run(binaries[runtime], ['-e', ''], {
            cwd,
            env: {
              ...process.env,
              NODE_OPTIONS: `--require ${preload}`,
              BUN_OPTIONS: `--preload ${preload}`,
            },
          });
          assert.equal(
            fs.existsSync(marker),
            false,
            'version fixture affected identity',
          );
          run(binaries[runtime], [cli, '--version'], {
            cwd,
            env: {
              ...process.env,
              NODE_OPTIONS: `--require ${preload}`,
              BUN_OPTIONS: `--preload ${preload}`,
            },
          });
          assert.equal(
            fs.existsSync(marker),
            true,
            'version fixture did not execute',
          );
          fs.rmSync(marker);
        }
        if (!['clean', 'legacy'].includes(scenario))
          fs.writeFileSync(
            path.join(cwd, 'bunfig.toml'),
            `${['test', 'run'].includes(scenario) ? `[${scenario}]\n` : ''}preload = ["./preload.cjs"]\n`,
          );
        // Also plant the shared temp root: cwd=os.tmpdir() is insufficient.
        // （共有の一時ディレクトリのルートにも仕込む: cwd=os.tmpdir() にするだけでは対策として不十分なため）
        fs.writeFileSync(
          path.join(tmp, 'bunfig.toml'),
          `preload = [${JSON.stringify(preload)}]\n`,
        );
        process.env.NODE_OPTIONS = `--require ${preload}`;
        process.env.BUN_OPTIONS = `--preload ${preload}`;
        const envBefore = { ...process.env };
        const ai = allocations.length,
          ri = requests.length;
        process.chdir(cwd);
        try {
          const pending = await prepareStandaloneUpdate(live, '1.2.3');
          try {
            assert.equal(await pending.activate(), 'done');
          } finally {
            pending.cleanup();
          }
        } finally {
          process.chdir(originalCwd);
        }
        assert.deepEqual({ ...process.env }, envBefore);
        assert.equal(
          fs.existsSync(marker),
          false,
          `${runtime}/${scenario}: preload executed`,
        );
        assert.equal(
          JSON.parse(fs.readFileSync(path.join(live, 'manifest.json'))).version,
          '1.2.3',
        );
        assert.equal(
          fs.existsSync(archiveMarker),
          false,
          'archive config executed',
        );
        assert.deepEqual(
          snapshot(live + '.old').filter(
            ([name]) => name !== '.qwen-rollback-info.json',
          ),
          before,
        );
        assert.deepEqual(rollbackStandaloneUpdate(live), { ok: true });
        assert.deepEqual(
          snapshot(live).filter(
            ([name]) => name !== '.qwen-rollback-info.json',
          ),
          before,
        );
        assert.equal(fs.existsSync(live + '.old'), false);
        assert.deepEqual(
          requests
            .slice(ri)
            .map((url) => path.basename(url))
            .sort(),
          ['SHA256SUMS', 'SHA256SUMS.sig', filename].sort(),
        );
        const observed = allocations.slice(ai);
        if (host === 'node') {
          for (const prefix of [
            'qwen-code-update-',
            '.qwen-code-update-',
            'qwen-code-smoke-',
          ])
            assert(
              observed.some((p) => path.basename(p) === prefix),
              `allocation positive control: ${prefix}`,
            );
          allocationObservable = true;
        }
        fs.rmSync(path.join(tmp, 'bunfig.toml'));
        assert.deepEqual(fs.readdirSync(tmp), []);
        assert.deepEqual(fs.readdirSync(dir), ['installed']);
        console.log(
          JSON.stringify({
            runtime,
            scenario,
            result: 'updated-and-rolled-back',
            allocations: observed,
            allocationObservable,
          }),
        );
      }
      delete process.env.NODE_OPTIONS;
      delete process.env.BUN_OPTIONS;
      // Both update paths consume the same archive. Build each payload once;
      // repeatedly compressing real runtime binaries can exhaust CI's budget.
      // （両方の更新経路（direct = performStandaloneUpdate、prepared = prepareStandaloneUpdate →
      // activate）は同じアーカイブを使う。ペイロードは 1 回だけ作る。本物のランタイムバイナリを
      // 何度も圧縮すると CI の時間予算を使い切りかねない）
      // 【補足】ここでは新 CLI が期待と違うバージョン（0.0.9 / 9.9.9）を出力する場合に、
      // スモークテスト失敗として拒否され、ディレクトリが一切変更されないことを確認する。
      for (const actualVersion of ['0.0.9', '9.9.9']) {
        phase = `${runtime}/mismatch/${actualVersion}`;
        pack(
          `if(process.env.QWEN_UPDATE_TEST_ENV!=='preserved')process.exit(19);console.log(${JSON.stringify(actualVersion)});`,
        );
        for (const mode of ['direct', 'prepared']) {
          phase = `${runtime}/${mode}/mismatch/${actualVersion}`;
          const dir = path.join(root, `${runtime}-${mode}-${actualVersion}`);
          const live = installFixture(dir, {
            version: '1.0.0',
            runtime,
            target,
          });
          const before = snapshot(dir);
          const envBefore = { ...process.env };
          const pending =
            mode === 'prepared'
              ? await prepareStandaloneUpdate(live, '1.2.3')
              : undefined;
          try {
            await assert.rejects(
              pending
                ? pending.activate()
                : performStandaloneUpdate(live, '1.2.3'),
              {
                message:
                  'Smoke test failed: CLI version does not match the expected version',
              },
            );
          } finally {
            pending?.cleanup();
          }
          assert.deepEqual(snapshot(dir), before);
          assert.deepEqual({ ...process.env }, envBefore);
          assert.equal(fs.existsSync(archiveMarker), false);
          clean(dir);
          console.log(
            JSON.stringify({
              host,
              runtime,
              mode,
              actualVersion,
              rejected: true,
            }),
          );
        }
      }
      // 【補足】バージョン表記の正規化: 'v1.2.3' と '1.2.3'、プレリリース版の 'v' 有無などを
      // 同一とみなして更新が成功することを確認する。
      for (const [requested, manifest, actual] of [
        ['v1.2.3', '1.2.3', 'v1.2.3'],
        ['1.2.3-rc.1', '1.2.3-rc.1', 'v1.2.3-rc.1'],
      ]) {
        phase = `${runtime}/normalized/${requested}`;
        pack(`console.log(${JSON.stringify(actual)});`, manifest);
        for (const mode of ['direct', 'prepared']) {
          phase = `${runtime}/${mode}/normalized/${requested}`;
          const dir = path.join(root, `${runtime}-${mode}-${requested}`);
          const live = installFixture(dir, {
            version: '1.0.0',
            runtime,
            target,
          });
          const before = snapshot(live);
          const pending =
            mode === 'prepared'
              ? await prepareStandaloneUpdate(live, requested)
              : undefined;
          try {
            assert.equal(
              await (pending
                ? pending.activate()
                : performStandaloneUpdate(live, requested)),
              'done',
            );
          } finally {
            pending?.cleanup();
          }
          assert.equal(
            JSON.parse(fs.readFileSync(path.join(live, 'manifest.json')))
              .version,
            manifest,
          );
          assert.deepEqual(rollbackStandaloneUpdate(live), { ok: true });
          assert.deepEqual(
            snapshot(live).filter(
              ([name]) => name !== '.qwen-rollback-info.json',
            ),
            before,
          );
          assert.equal(fs.existsSync(live + '.old'), false);
          assert.deepEqual(fs.readdirSync(tmp), []);
          assert.deepEqual(fs.readdirSync(dir), ['installed']);
          console.log(
            JSON.stringify({
              host,
              runtime,
              mode,
              requested,
              actual,
              result: 'updated-and-rolled-back',
            }),
          );
        }
      }
      // Keep the production wrapper separate from the CLI it launches.
      // （本番用のラッパー（scripts/cli-entry.js）は、それが起動する CLI とは別ファイルのままにする）
      const wrapper = fs.readFileSync(
        path.join(repo, 'scripts/cli-entry.js'),
        'utf8',
      );
      fs.writeFileSync(launcher, wrapper);
      // 【補足】ambient-wrapper シナリオ: 親プロセスの環境変数 CLI_VERSION（ラッパーが表示に使う）や
      // QWEN_CODE_RELAUNCH_ARGS が残っていても、それに騙されず新 CLI の実際のバージョンで判定すること
      // を確認する。まず陽性対照として「CLI_VERSION を渡せば出力が変わる」ことを確かめてから検証する。
      for (const actualVersion of ['1.2.3', '0.0.9', '9.9.9']) {
        phase = `${runtime}/ambient/${actualVersion}`;
        const ambientVersion = actualVersion === '1.2.3' ? '9.9.9' : '1.2.3';
        fs.writeFileSync(
          path.join(payload, 'lib/package.json'),
          JSON.stringify({
            name: '@qwen-code/qwen-code',
            type: 'module',
            version: actualVersion,
          }),
        );
        pack(
          `console.log(process.env.CLI_VERSION || ${JSON.stringify(actualVersion)});`,
        );
        for (const mode of ['direct', 'prepared']) {
          phase = `${runtime}/${mode}/ambient/${actualVersion}`;
          const legStarted = performance.now();
          const controlEnv = { ...process.env };
          for (const key of Object.keys(controlEnv))
            if (
              /^(NODE_OPTIONS|BUN_OPTIONS|CLI_VERSION|QWEN_CODE_RELAUNCH_ARGS)$/i.test(
                key,
              )
            )
              delete controlEnv[key];
          assert.equal(
            run(binaries[runtime], [launcher, '--version'], {
              env: controlEnv,
            }),
            actualVersion,
          );
          assert.equal(
            run(binaries[runtime], [launcher, '--version'], {
              env: { ...controlEnv, CLI_VERSION: ambientVersion },
            }),
            ambientVersion,
            'wrapper pollution positive control',
          );
          const dir = path.join(
            root,
            `${runtime}-${mode}-ambient-${actualVersion}`,
          );
          const live = installFixture(dir, {
            version: '1.0.0',
            runtime,
            target,
          });
          const before = snapshot(dir);
          const parentEnv = { ...process.env };
          process.env.CLI_VERSION = ambientVersion;
          process.env.QWEN_CODE_RELAUNCH_ARGS = '["--version"]';
          const envBefore = { ...process.env };
          let pending;
          try {
            pending =
              mode === 'prepared'
                ? await prepareStandaloneUpdate(live, '1.2.3')
                : undefined;
            const update = pending
              ? pending.activate()
              : performStandaloneUpdate(live, '1.2.3');
            if (actualVersion === '1.2.3') {
              assert.equal(await update, 'done');
              assert.equal(
                sha(path.join(live, 'lib', path.basename(cli))),
                sha(cli),
              );
              assert.equal(
                JSON.parse(fs.readFileSync(path.join(live, 'manifest.json')))
                  .version,
                '1.2.3',
              );
              assert.deepEqual(
                snapshot(live + '.old').filter(
                  ([name]) => name !== '.qwen-rollback-info.json',
                ),
                before.find(([name]) => name === 'installed')[1],
              );
              assert.deepEqual(rollbackStandaloneUpdate(live), { ok: true });
              assert.deepEqual(
                snapshot(live).filter(
                  ([name]) => name !== '.qwen-rollback-info.json',
                ),
                before.find(([name]) => name === 'installed')[1],
              );
              assert.equal(fs.existsSync(live + '.old'), false);
            } else {
              await assert.rejects(update, {
                message:
                  'Smoke test failed: CLI version does not match the expected version',
              });
              assert.deepEqual(snapshot(dir), before);
            }
            assert.deepEqual({ ...process.env }, envBefore);
            assert.equal(fs.existsSync(archiveMarker), false);
          } finally {
            pending?.cleanup();
            for (const key of ['CLI_VERSION', 'QWEN_CODE_RELAUNCH_ARGS']) {
              if (key in parentEnv) process.env[key] = parentEnv[key];
              else delete process.env[key];
            }
          }
          assert.deepEqual({ ...process.env }, parentEnv);
          if (
            runtime === 'node' &&
            mode === 'direct' &&
            actualVersion === '1.2.3'
          ) {
            assert.ok(
              fs
                .readdirSync(compileCache, {
                  recursive: true,
                  withFileTypes: true,
                })
                .some((entry) => entry.isFile()),
              'Node payload probes must create compile-cache files',
            );
          }
          assert.deepEqual(fs.readdirSync(tmp), []);
          assert.deepEqual(
            fs.readdirSync(dir).sort(),
            actualVersion === '1.2.3'
              ? ['installed']
              : ['installed', 'installed.old'],
          );
          console.log(
            JSON.stringify({
              host,
              runtime,
              mode,
              actualVersion,
              ambientVersion,
              wrapperSha256: sha(path.join(repo, 'scripts/cli-entry.js')),
              scenario: 'ambient-wrapper',
              result:
                actualVersion === '1.2.3'
                  ? 'updated-and-rolled-back'
                  : 'rejected',
              elapsedMs: Math.round(performance.now() - legStarted),
            }),
          );
        }
      }
      // 【補足】CLI 本体の欠落・構文エラー・ランチャー側の構文エラーで、それぞれ固有のエラーメッセージで
      // 拒否されること、ディレクトリが変更されないことを確認する。
      for (const state of ['missing', 'syntax-error', 'launcher-error']) {
        phase = `${runtime}/${state}`;
        fs.writeFileSync(launcher, wrapper);
        fs.writeFileSync(
          path.join(payload, 'lib/package.json'),
          JSON.stringify({ type: 'module', version: '1.2.3' }),
        );
        writePayload(
          state === 'launcher-error'
            ? 'console.log("1.2.3");'
            : 'export const invalid = ;',
        );
        if (state === 'launcher-error') {
          fs.writeFileSync(launcher, 'export const invalid = ;');
        }
        if (state === 'missing') {
          fs.rmSync(cli);
        }
        packArchive();
        for (const mode of ['direct', 'prepared']) {
          phase = `${runtime}/${mode}/${state}`;
          if (state !== 'launcher-error')
            assert.equal(
              run(binaries[runtime], [launcher, '--version']),
              '1.2.3',
              'metadata-only positive control',
            );
          const dir = path.join(root, `${runtime}-${mode}-cli-${state}`);
          const live = installFixture(dir, { runtime, target });
          const before = snapshot(dir);
          const pending =
            mode === 'prepared'
              ? await prepareStandaloneUpdate(live, '1.2.3')
              : undefined;
          try {
            await assert.rejects(
              pending
                ? pending.activate()
                : performStandaloneUpdate(live, '1.2.3'),
              state === 'missing'
                ? /Smoke test failed: CLI entry not found at /
                : state === 'launcher-error'
                  ? /Smoke test failed: launcher could not load CLI/
                  : /Smoke test failed: new binary exited with code 1/,
            );
          } finally {
            pending?.cleanup();
          }
          assert.deepEqual(snapshot(dir), before);
          clean(dir);
          console.log(
            JSON.stringify({
              host,
              runtime,
              mode,
              scenario: `cli-${state}`,
              rejected: true,
            }),
          );
        }
      }
      fs.rmSync(path.join(payload, 'lib/package.json'));
      fs.writeFileSync(launcher, 'import "./cli.js";');
      // Real interpreter failures: malformed CLI version and nonzero exit.
      // （本物のインタープリターでの失敗: 不正なバージョン出力と、非 0 での終了）
      for (const [failure, source, message] of [
        [
          'version',
          "console.log('private child output');",
          'Smoke test failed: unexpected version output',
        ],
        [
          'exit',
          "console.error('private child output');process.exit(23);",
          'Smoke test failed: new binary exited with code 23',
        ],
      ]) {
        phase = `${runtime}/${failure}`;
        pack(source);
        const dir = path.join(root, `${runtime}-${failure}`);
        const live = installFixture(dir, { runtime, target });
        const before = snapshot(dir);
        await assert.rejects(performStandaloneUpdate(live, '1.2.3'), {
          message,
        });
        assert.deepEqual(snapshot(dir), before);
        clean(dir);
        console.log(JSON.stringify({ runtime, failure, rejected: true }));
      }
      // A real interpreter of the OTHER runtime must not satisfy identity.
      // （もう一方のランタイムの本物のインタープリターでは、本人確認（identity）を満たしてはならない。
      // 例: bun 用ペイロードに node バイナリを入れても拒否される）
      phase = `${runtime}/identity-mismatch`;
      fs.copyFileSync(
        binaries[runtime === 'bun' ? 'node' : 'bun'],
        path.join(payload, runtime, 'bin', runtime),
      );
      pack("console.log('1.2.3');");
      const dir = path.join(root, `${runtime}-identity`);
      const live = installFixture(dir, { runtime, target });
      const before = snapshot(dir);
      await assert.rejects(performStandaloneUpdate(live, '1.2.3'), {
        message:
          'Smoke test failed: interpreter identity does not match the expected runtime and target',
      });
      assert.deepEqual(snapshot(dir), before);
      clean(dir);
      console.log(
        JSON.stringify({ runtime, failure: 'identity', rejected: true }),
      );
    }
    // Installed manifest gate: direct and prepared must reject before network,
    // lock, download/extract allocation, or any live/backup changes.
    // （インストール済み manifest の関門: direct / prepared のどちらも、ネットワーク通信・ロック・
    // ダウンロード／展開用の確保・現行版やバックアップの変更より前に拒否しなければならない）
    // 【補足】index 0〜4 は形式不正（null / 数値 / 文字列 / 真偽値 / 配列）、5〜6 は未知のランタイム。
    for (const mode of ['direct', 'prepared']) {
      const update =
        mode === 'direct' ? performStandaloneUpdate : prepareStandaloneUpdate;
      for (const [index, manifest] of [
        null,
        123,
        'private manifest content',
        true,
        [],
        { target, runtime: null },
        { target, runtime: 'deno' },
      ].entries()) {
        phase = `manifest/${mode}/${index}`;
        const dir = path.join(root, `manifest-${mode}-${index}`);
        const live = installFixture(dir, manifest);
        const before = snapshot(dir),
          ai = allocations.length,
          ri = requests.length;
        await assert.rejects(update(live, '1.2.3'), (error) => {
          if (index < 5) {
            assert(
              error.message.startsWith(
                `Invalid installed standalone manifest at ${path.join(live, 'manifest.json')}.`,
              ),
            );
            assert.match(error.message, /known-good backup/);
            assert.match(
              error.message,
              /same runtime flavor in a new directory/,
            );
          } else {
            assert.equal(error.message, 'Unknown standalone runtime');
          }
          return true;
        });
        assert.deepEqual(snapshot(dir), before);
        assert.equal(requests.length, ri);
        if (allocationObservable) assert.deepEqual(allocations.slice(ai), []);
        clean(dir);
        console.log(
          JSON.stringify({
            mode,
            manifestCase: index,
            rejected: true,
            zeroAllocationsVerified: allocationObservable,
          }),
        );
      }
    }
    console.log(
      JSON.stringify({
        host,
        complete: true,
        unsignedFixture: 'checksum-only; signature 404',
        tlsVerification: true,
        elapsedMs: Math.round(performance.now() - started),
        probeCount,
        rawProbeObservable: probeCount > 0,
        tmpResidue: fs.readdirSync(tmp),
      }),
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        host,
        failurePhase: phase,
        elapsedMs: Math.round(performance.now() - started),
        probeCount,
        rawProbeObservable: probeCount > 0,
      }),
    );
    throw err;
  } finally {
    childProcess.execFile = originalExecFile;
    process.chdir(originalCwd);
    fs.mkdtempSync = originalMkdtemp;
    syncBuiltinESMExports();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const key of Object.keys(process.env))
      if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }
}

// Existing test:scripts CI invokes this mode. Provision only the two fixed
// runtime tools; package manifests and the dependency lock remain unchanged.
// （既存の test:scripts の CI がこのモードを呼ぶ。用意するのは固定の 2 つのランタイムだけで、
// パッケージのマニフェストや依存ロックファイルは変更しない）
// 【補足】PINNED_NODE / PINNED_BUN が設定されていればそれを使い、なければ nodejs.org と
// npm レジストリ（@oven/bun-*）からアーカイブを取得して、scripts/lib/standalone-runtime-pins.js の
// ハッシュ値で検証してから展開する。最後に自分自身を通常モードで起動する。
async function ci() {
  if (process.platform === 'win32') {
    console.log(
      'Standalone runtime regression: POSIX-only fixture; Windows not covered',
    );
    return;
  }
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'standalone-runtime-tools-'),
  );
  const setup = makeSetupBudget();
  // Persistent runners point this at a host-wide directory, so each archive
  // is downloaded once per host instead of on every run.
  // （常駐ランナーではこれをホスト全体のディレクトリに向けるので、各アーカイブは実行ごとではなく
  // ホストごとに 1 回だけダウンロードされる）
  const cacheDir = process.env.QWEN_STANDALONE_RUNTIME_CACHE;
  const used = [];
  const fetchArchive = (url, filename, pin) => {
    used.push(filename);
    return fetchVerifiedArchive(url, filename, pin, {
      cacheDir,
      fetchImpl: setup.fetch,
    });
  };
  try {
    let node = process.env.PINNED_NODE;
    let bun = process.env.PINNED_BUN;
    const platform = `${process.platform}-${process.arch}`;
    const digests = RUNTIME_ARCHIVE_DIGESTS[platform];
    assert(
      digests || (node && bun),
      `no pinned runtime archives for ${platform}; set PINNED_NODE and PINNED_BUN`,
    );
    if (!node) {
      const filename = `node-v${NODE_VERSION}-${process.platform}-${process.arch}.tar.gz`;
      const base =
        process.env.QWEN_TEST_NODE_BASE_URL ||
        `https://nodejs.org/dist/v${NODE_VERSION}/`;
      const source = new URL(base);
      assert.equal(source.protocol, 'https:', 'runtime source must use HTTPS');
      assert.equal(
        source.username + source.password,
        '',
        'runtime source must not contain credentials',
      );
      assert(base.endsWith('/'), 'runtime source must end with /');
      const bytes = await fetchArchive(base + filename, filename, {
        digest: (data) => createHash('sha256').update(data).digest('hex'),
        expected: digests.node,
      });
      const archive = path.join(root, 'node.tgz');
      fs.writeFileSync(archive, bytes);
      setup.run('tar', ['-xzf', archive, '-C', root]);
      node = path.join(root, filename.slice(0, -7), 'bin/node');
    }
    if (!bun) {
      const name = `bun-${process.platform}-${process.arch === 'arm64' ? 'aarch64' : process.arch}`;
      const filename = `${name}-${BUN_VERSION}.tgz`;
      const bytes = await fetchArchive(
        `https://registry.npmjs.org/@oven/${name}/-/${filename}`,
        filename,
        {
          digest: (data) =>
            'sha512-' + createHash('sha512').update(data).digest('base64'),
          expected: digests.bun,
        },
      );
      const dir = path.join(root, 'bun');
      fs.mkdirSync(dir);
      const archive = path.join(root, 'bun.tgz');
      fs.writeFileSync(archive, bytes);
      setup.run('tar', ['-xzf', archive, '-C', dir]);
      bun = path.join(dir, 'package/bin/bun');
    }
    // Only now: sweeping after the first archive would remove the second one
    // if neither had been used for a week.
    // （このタイミングで初めて掃除する: 1 つ目のアーカイブ取得直後に掃除すると、両方とも 1 週間
    // 使われていなかった場合に 2 つ目を消してしまうため）
    if (cacheDir) sweepRuntimeCache(cacheDir, used);
    const result = spawnSync(node, [script], {
      env: { ...process.env, PINNED_NODE: node, PINNED_BUN: bun },
      stdio: 'inherit',
      timeout: CI_TIMEOUT_MS,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, 'fixed runtime regression failed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 【補足】エントリポイント。引数で --ci / --worker / 通常モードを振り分ける（ファイル冒頭の説明参照）。
// 通常モードでは openssl で localhost（127.0.0.1）用の自己署名証明書を作り、NODE_EXTRA_CA_CERTS で
// 信頼させる（TLS 検証を無効化せずにローカル HTTPS サーバーと通信するため）。
if (process.argv[2] === '--ci') {
  await ci();
} else if (process.argv[2] === '--worker') {
  await worker(...process.argv.slice(3));
} else {
  assert.notEqual(
    process.platform,
    'win32',
    'This POSIX tar fixture does not cover Windows updates',
  );
  const setup = makeSetupBudget();
  const node = setup.run(process.env.PINNED_NODE || process.execPath, [
    '-p',
    'process.execPath',
  ]);
  const bun = setup.run(process.env.PINNED_BUN || 'bun', [
    '-p',
    'process.execPath',
  ]);
  assert.equal(setup.run(node, ['--version']), `v${NODE_VERSION}`);
  assert.equal(setup.run(bun, ['--version']), BUN_VERSION);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'standalone-runtime-test-'),
  );
  try {
    const config = path.join(root, 'openssl.cnf');
    fs.writeFileSync(
      config,
      '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n',
    );
    setup.run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      config,
      '-keyout',
      path.join(root, 'key.pem'),
      '-out',
      path.join(root, 'cert.pem'),
    ]);
    const env = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: path.join(root, 'cert.pem'),
    };
    delete env.NODE_TLS_REJECT_UNAUTHORIZED;
    for (const key of Object.keys(env))
      if (/^(NODE_OPTIONS|BUN_OPTIONS)$/i.test(key)) delete env[key];
    for (const [host, bin] of [
      ['node', node],
      ['bun', bun],
    ]) {
      const dir = path.join(root, host);
      fs.mkdirSync(dir);
      const workerStarted = performance.now();
      const result = spawnSync(
        bin,
        [script, '--worker', dir, node, bun, host],
        {
          cwd: root,
          env,
          encoding: 'utf8',
          // This bounds the whole sequential matrix, not an individual probe.
          // （これは個々の検査ではなく、順に実行するマトリクス全体の上限）
          timeout: WORKER_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      process.stdout.write(result.stdout || '');
      process.stderr.write(result.stderr || '');
      console.log(
        JSON.stringify({
          host,
          actualExitCode: result.status,
          signal: result.signal,
          errorCode: result.error?.code ?? null,
          elapsedMs: Math.round(performance.now() - workerStarted),
        }),
      );
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.status, 0, `${host} worker failed`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
