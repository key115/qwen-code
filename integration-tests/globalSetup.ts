/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: integration-tests の vitest の globalSetup（vitest.config.ts、
// vitest.firstoutput.config.ts、vitest.terminal-bench.config.ts で指定）。全テストファイルの前に setup()、
// 後に teardown() が 1 回ずつ呼ばれる。主な処理:
//   1. 実行専用の一時的なグローバル qwen ディレクトリ（QWEN_HOME）を用意し、ホストの状態から隔離する
//   2. CLI 統合テストと SDK E2E テスト用の出力ディレクトリを .integration-tests/ 下に作り、古いものを掃除する
//   3. テスト用の環境変数（TEST_CLI_PATH など）を設定する
//   4. 終了時に一時ディレクトリを削除し、必要ならメモリーファイル（QWEN.md）を元に戻す
// 単体テストは globalSetup.test.ts。

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
// ローカルと CI のテスト実行でテーマの挙動を揃えるため、NO_COLOR 環境変数を解除する。
// 【補足】ESM の import 宣言は巻き上げられて先に評価されるため、この削除が実行されるのは
// 下の import 先モジュールの読み込み後になる。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

import {
  copyFile,
  mkdir,
  readdir,
  rm,
  readFile,
  stat,
  writeFile,
  unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONTEXT_FILENAME, Storage } from '@qwen-code/qwen-code-core';

import { removeScratchDir } from './scratch-dir.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const integrationTestsDir = join(rootDir, '.integration-tests');
let runDir = ''; // Make runDir accessible in teardown （teardown からも runDir を参照できるようにする）
let sdkE2eRunDir = ''; // SDK E2E test run directory （SDK E2E テストの実行ディレクトリ）

// Resolved before the redirect below, so setup() can still find the host's
// real global qwen dir.
// 下のリダイレクト（QWEN_HOME の差し替え）より前に解決しておくので、setup() からホストの本物の
// グローバル qwen ディレクトリ（通常 ~/.qwen）を参照できる。
const hostQwenDir = Storage.getGlobalQwenDir();

// These suites spawn the real CLI, which reads the global qwen dir for
// settings, saved memories, tool-usage history, and extensions. Inherited
// from the host, that dir is live user state and the run is only as
// reproducible as whatever happens to sit in it. Hosted runners have an empty
// `~/.qwen` and never noticed; the persistent pool (#10085) does not, and
// there a populated `~/.qwen/memories` made managed auto-memory recall issue
// its own model request ahead of the agent's first turn. The SDK suites
// script the fake OpenAI server by `requestIndex`, so that extra request
// shifted every index: each scripted tool call landed on the recall selector
// and the turn under test got the trailing text instead — 42 reds across
// permission-control and tool-control that no hosted runner could reproduce.
//
// Give the run its own global qwen dir, seeded with the host's configuration
// but none of its accumulated files (see carryOverHostConfig). It lives
// outside the worktree so that copy never lands in a tracked tree. A caller
// that pins QWEN_HOME — globalSetup.test.ts, or someone reproducing against
// real state — keeps it, and owns its lifecycle.
//
// 日本語
// これらのスイートは本物の CLI を起動し、CLI は設定・保存済みメモリー・ツール使用履歴・拡張機能のために
// グローバル qwen ディレクトリを読む。ホストから引き継ぐと、そのディレクトリは生きたユーザー状態であり、
// 実行の再現性はそこにたまたま置かれているもの次第になる。ホスト型ランナーの `~/.qwen` は空なので
// 誰も気付かなかったが、永続プール（#10085）ではそうではなく、そこでは中身のある `~/.qwen/memories`
// のせいで、管理型の自動メモリー想起（managed auto-memory recall）がエージェントの最初のターンより先に
// 独自のモデルリクエストを発行した。SDK スイートはフェイク OpenAI サーバーを `requestIndex` で台本化
// しているため、その余分なリクエストがすべてのインデックスをずらした: 台本のツール呼び出しはどれも想起の
// セレクターに当たり、テスト対象のターンには末尾のテキストが渡った。結果、permission-control と
// tool-control で 42 件の失敗が出たが、どのホスト型ランナーでも再現できなかった。
//
// そこで実行ごとに専用のグローバル qwen ディレクトリを与える。ホストの設定は引き継ぐが、蓄積された
// ファイルは一切引き継がない（carryOverHostConfig を参照）。コピーが追跡対象のツリーに入らないよう
// ワークツリーの外に置く。QWEN_HOME を固定している呼び出し側（globalSetup.test.ts や、実際の状態で
// 再現しようとしている人）はそれを維持し、そのライフサイクルも自分で管理する。
const HERMETIC_HOME_PREFIX = 'qwen-e2e-home-';
const hermeticQwenHome = join(
  tmpdir(),
  `${HERMETIC_HOME_PREFIX}${process.pid}-${Date.now()}`,
);
const ownsQwenHome = !process.env['QWEN_HOME'];
if (ownsQwenHome) {
  process.env['QWEN_HOME'] = hermeticQwenHome;
}
// 【補足】ownsQwenHome は「このモジュールが QWEN_HOME を作って所有するか」。true のときだけ
// setup() で作成し teardown() で削除する。モデル一覧（models.dev）の更新もネットワーク依存を避けるため止める。
process.env['QWEN_CODE_MODELS_DEV_REFRESH'] = 'off';

// Read after the redirect so the save/restore below, the spawned CLIs, and
// the tests all agree on one global qwen dir.
// リダイレクトの後に読むことで、下の保存/復元、起動される CLI、テストのすべてが
// 同じ 1 つのグローバル qwen ディレクトリを使うようにする。
const memoryFilePath = join(
  Storage.getGlobalQwenDir(),
  DEFAULT_CONTEXT_FILENAME,
);
let originalMemoryContent: string | null = null;

/**
 * Carries the host's configuration — and only that — into the hermetic global
 * qwen dir.
 *
 * The suites that talk to a real model rely on ambient auth. CI supplies it
 * through the environment, but a developer's typically lives in
 * `~/.qwen/settings.json`: as credentials under `security.auth`, as provider
 * keys in the `env` block, or as routing in `model` / `modelProviders`. There
 * is no subset of those that is safe to carry alone, so the file goes across
 * whole and a developer's setup keeps working exactly as it does today.
 *
 * What deliberately does not come across is everything the dir accumulates as
 * files: saved memories, tool-usage history, extensions, skills, commands.
 * That is the state a run has no business depending on, and the state that
 * made these suites fail. Carrying settings.json forward keeps whatever the
 * persistent pool relies on for credentials — its `~/.qwen` is populated,
 * which is how the memories got there — so this narrows the blast radius to
 * the files without gambling on where CI's auth comes from.
 *
 * 日本語
 * ホストの設定（それだけ）を、隔離された（hermetic）グローバル qwen ディレクトリへ持ち込む。
 *
 * 本物のモデルと通信するスイートは、環境にある認証情報に頼っている。CI は環境変数で供給するが、開発者の
 * 認証は通常 `~/.qwen/settings.json` にある: `security.auth` 下の認証情報として、`env` ブロックの
 * プロバイダーキーとして、あるいは `model` / `modelProviders` のルーティングとして。それらのうち単独で
 * 持ち込んでも安全な部分集合は存在しないので、ファイルを丸ごと持ち込み、開発者の環境が今と全く同じように
 * 動き続けるようにする。
 *
 * 意図的に持ち込まないのは、ディレクトリにファイルとして蓄積されるものすべて: 保存済みメモリー、
 * ツール使用履歴、拡張機能、スキル、コマンド。それらは実行が依存すべきでない状態であり、実際にこれらの
 * スイートを失敗させた状態でもある。settings.json を持ち込むことで、永続プールが認証情報として頼っている
 * ものは維持される（そのプールの `~/.qwen` には中身があり、それがメモリーが入り込んだ経緯でもある）。
 * こうして CI の認証の出どころに賭けることなく、影響範囲をファイルに絞り込む。
 */
async function carryOverHostConfig() {
  // CI supplies auth through the environment. A pool host's live settings can
  // select an auth type that conflicts with the tests' credentials, failing
  // every spawned CLI; keep CI runs independent of that state.
  // CI は環境変数で認証を供給する。プールホストの実際の設定が、テストの認証情報と衝突する認証方式を
  // 選んでしまい、起動されるすべての CLI を失敗させることがある。CI の実行はその状態から独立させる。
  if (process.env['CI']) return;
  for (const fileName of ['settings.json', 'oauth_creds.json']) {
    await copyFile(
      join(hostQwenDir, fileName),
      join(hermeticQwenHome, fileName),
    ).catch(() => {
      // Absent on a machine that has never run the CLI, and absent for
      // whichever auth type the developer is not using.
      // CLI を一度も実行していないマシンでは存在せず、開発者が使っていない認証方式のファイルも存在しない。
    });
  }
}

/**
 * Removes scratch homes an earlier run could not. Teardown's cleanup is
 * best-effort by design, so on a persistent runner the ones it gives up on
 * would otherwise pile up forever. The age floor keeps this clear of any run
 * in flight on the same host: a full E2E run finishes well inside it.
 *
 * 日本語
 * 以前の実行が削除できなかった一時ホームを取り除く。teardown の後片付けは設計上ベストエフォートなので、
 * 永続ランナーでは、あきらめたものが放っておくと永遠に溜まり続ける。経過時間の下限（24 時間）により、
 * 同じホストで実行中の他の run には触れない: E2E 全体の実行はその時間内に十分収まる。
 * 【補足】対象は OS の一時ディレクトリ直下の `qwen-e2e-home-` で始まるエントリー。scratch-dir.ts の
 * ACP_HOME_PREFIX / HOSTED_HOME_PREFIX もこの接頭辞の下に置かれ、同じ掃除の対象になる。
 */
async function sweepLeakedQwenHomes() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    const entries = await readdir(tmpdir());
    await Promise.all(
      entries
        .filter(
          (entry) =>
            entry.startsWith(HERMETIC_HOME_PREFIX) &&
            join(tmpdir(), entry) !== hermeticQwenHome,
        )
        .map(async (entry) => {
          const dir = join(tmpdir(), entry);
          try {
            if ((await stat(dir)).mtimeMs < cutoff) {
              await rm(dir, { recursive: true, force: true, maxRetries: 3 });
            }
          } catch {
            // Raced with the run that owns it, or still not removable.
            // 所有する run と競合したか、まだ削除できない状態。
          }
        }),
    );
  } catch {
    // Housekeeping must never fail a run.
    // 掃除処理が実行全体を失敗させてはならない。
  }
}

// 【補足】vitest が全テストの前に 1 回呼ぶ。QWEN_HOME を所有する場合はその準備、メモリーファイルの退避、
// 出力ディレクトリの作成と古い実行結果の掃除（最新 5 件を残す）、テスト用環境変数の設定を行う。
// globalSetup で設定した process.env はテストワーカーにも引き継がれる。
export async function setup() {
  if (ownsQwenHome) {
    await mkdir(hermeticQwenHome, { recursive: true });
    await carryOverHostConfig();
    await sweepLeakedQwenHomes();
  }

  try {
    originalMemoryContent = await readFile(memoryFilePath, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw e;
    }
    // File doesn't exist, which is fine.
    // ファイルが存在しないのは問題ない。
  }

  // Setup for CLI integration tests
  // CLI 統合テスト用の準備
  runDir = join(integrationTestsDir, `${Date.now()}`);
  await mkdir(runDir, { recursive: true });

  // Setup for SDK E2E tests (separate directory with prefix)
  // SDK E2E テスト用の準備（接頭辞付きの別ディレクトリ）
  sdkE2eRunDir = join(integrationTestsDir, `sdk-e2e-${Date.now()}`);
  await mkdir(sdkE2eRunDir, { recursive: true });

  // Clean up old test runs, but keep the latest few for debugging
  // 古いテスト実行を掃除する。ただしデバッグ用に最新のいくつかは残す。
  // 【補足】ディレクトリ名は Date.now() のミリ秒値なので、文字列ソートでほぼ古い順に並ぶ。
  try {
    const testRuns = await readdir(integrationTestsDir);

    // Clean up old CLI integration test runs (without sdk-e2e- prefix)
    // 古い CLI 統合テストの実行を掃除する（sdk-e2e- 接頭辞なし）
    const cliTestRuns = testRuns.filter((run) => !run.startsWith('sdk-e2e-'));
    if (cliTestRuns.length > 5) {
      const oldRuns = cliTestRuns.sort().slice(0, cliTestRuns.length - 5);
      await Promise.all(
        oldRuns.map((oldRun) =>
          rm(join(integrationTestsDir, oldRun), {
            recursive: true,
            force: true,
          }),
        ),
      );
    }

    // Clean up old SDK E2E test runs (with sdk-e2e- prefix)
    // 古い SDK E2E テストの実行を掃除する（sdk-e2e- 接頭辞あり）
    const sdkTestRuns = testRuns.filter((run) => run.startsWith('sdk-e2e-'));
    if (sdkTestRuns.length > 5) {
      const oldRuns = sdkTestRuns.sort().slice(0, sdkTestRuns.length - 5);
      await Promise.all(
        oldRuns.map((oldRun) =>
          rm(join(integrationTestsDir, oldRun), {
            recursive: true,
            force: true,
          }),
        ),
      );
    }
  } catch (e) {
    console.error('Error cleaning up old test runs:', e);
  }

  // Environment variables for CLI integration tests
  // CLI 統合テスト用の環境変数
  process.env['INTEGRATION_TEST_FILE_DIR'] = runDir;
  process.env['QWEN_CODE_INTEGRATION_TEST'] = 'true';
  process.env['TELEMETRY_LOG_FILE'] = join(runDir, 'telemetry.log');

  // Environment variables for SDK E2E tests
  // SDK E2E テスト用の環境変数
  // 【補足】TEST_CLI_PATH はバンドル済み CLI（dist/cli.js）。各テストのヘルパーがこれを起動する。
  process.env['E2E_TEST_FILE_DIR'] = sdkE2eRunDir;
  process.env['TEST_CLI_PATH'] = join(rootDir, 'dist/cli.js');

  if (process.env['KEEP_OUTPUT']) {
    console.log(`Keeping output for test run in: ${runDir}`);
    console.log(`Keeping output for SDK E2E test run in: ${sdkE2eRunDir}`);
  }
  process.env['VERBOSE'] = process.env['VERBOSE'] ?? 'false';

  console.log(`\nIntegration test output directory: ${runDir}`);
  console.log(`SDK E2E test output directory: ${sdkE2eRunDir}`);
  console.log(`CLI path: ${process.env['TEST_CLI_PATH']}`);
}

// 【補足】vitest が全テストの後に 1 回呼ぶ。出力ディレクトリ（KEEP_OUTPUT=true なら残す）と
// 一時 QWEN_HOME を削除する。QWEN_HOME を所有していない場合だけメモリーファイルを元に戻す。
export async function teardown() {
  // Cleanup the CLI test run directory unless KEEP_OUTPUT is set
  // KEEP_OUTPUT が設定されていなければ CLI テストの実行ディレクトリを削除する
  if (process.env['KEEP_OUTPUT'] !== 'true' && runDir) {
    await rm(runDir, { recursive: true, force: true });
  }

  // Cleanup the SDK E2E test run directory unless KEEP_OUTPUT is set
  // KEEP_OUTPUT が設定されていなければ SDK E2E テストの実行ディレクトリを削除する
  if (process.env['KEEP_OUTPUT'] !== 'true' && sdkE2eRunDir) {
    await rm(sdkE2eRunDir, { recursive: true, force: true });
  }

  // Only when the memory file is the host's. Under a hermetic home it sits in
  // the scratch dir removed just below, so there is nothing to put back.
  // メモリーファイルがホストのものである場合に限る。隔離ホームの下では、メモリーファイルはすぐ下で
  // 削除する一時ディレクトリの中にあるので、元に戻すものは何もない。
  if (!ownsQwenHome) {
    await restoreMemoryFile();
  }

  // Not gated on KEEP_OUTPUT: this is a scratch dir rather than a test
  // artifact, and it holds a copy of the developer's credentials.
  // KEEP_OUTPUT には左右されない: これはテストの成果物ではなく一時ディレクトリであり、
  // 開発者の認証情報のコピーを保持しているため（セキュリティ上、必ず削除する）。
  if (ownsQwenHome) {
    await removeScratchDir(hermeticQwenHome);
  }
}

// 【補足】setup() で退避したメモリーファイル（QWEN.md）の内容を書き戻す。元々存在しなかった場合は、
// テストが作ったファイルを削除する。どちらも失敗しても例外は投げない。
async function restoreMemoryFile() {
  if (originalMemoryContent !== null) {
    try {
      await mkdir(dirname(memoryFilePath), { recursive: true });
      await writeFile(memoryFilePath, originalMemoryContent, 'utf-8');
    } catch (e) {
      // Best-effort restore: on the persistent pool runners a privileged job
      // can leave a readable-but-unwritable QWEN.md behind, and the throw
      // turned every all-green E2E run on that host red with no failing test
      // ('Startup Error: EACCES'; #10325). Keep the warning visible so the
      // poisoned host is still diagnosable.
      // ベストエフォートの復元: 永続プールのランナーでは、特権ジョブが読めるが書けない QWEN.md を残すことが
      // あり、例外を投げると、そのホストではすべてが成功した E2E 実行が、失敗したテストが無いのに赤になって
      // いた（'Startup Error: EACCES'; #10325）。汚染されたホストを診断できるよう、警告は表示しておく。
      console.error(`Warning: could not restore ${memoryFilePath}:`, e);
    }
  } else {
    try {
      await unlink(memoryFilePath);
    } catch {
      // File might not exist if the test failed before creating it.
      // テストがファイルを作る前に失敗した場合、ファイルは存在しないかもしれない。
    }
  }
}
