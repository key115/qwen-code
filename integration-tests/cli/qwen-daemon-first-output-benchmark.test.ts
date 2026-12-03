/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Opt-in daemon first-output benchmark.
 *
 * The single-bundle mode records a cold/warm two-session baseline. The
 * comparison mode runs paired control/candidate processes in balanced AB/BA
 * order. Every process, workspace, home, qwen home, and listener is isolated.
 *
 * Latency figures are only meaningful when nothing else competes for the host,
 * so this file is excluded from the shared integration config and must run
 * under its own serial config:
 *   QWEN_FIRST_OUTPUT_BENCHMARK=1 QWEN_SANDBOX=false BENCHMARK_CLI_PATH=... \
 *     npx vitest run --config integration-tests/vitest.firstoutput.config.ts
 *
 * See readBenchmarkConfig() for the intentionally strict bundle-path contract.
 *
 * 日本語
 * 明示的に有効化したときだけ動く、daemon の「最初の出力（first output）」ベンチマーク。
 *
 * single-bundle（単一バンドル）モードは、cold（1 回目）/ warm（2 回目）の 2 セッションから成る
 * ベースラインを記録する。comparison（比較）モードは、control（対照）/ candidate（候補）の
 * プロセスを AB/BA の釣り合った順序でペアにして実行する。すべてのプロセス、ワークスペース、
 * HOME、QWEN_HOME、リスナーは互いに隔離される。
 *
 * 遅延の数値はホスト上で他に競合する処理が無いときにしか意味を持たないため、このファイルは
 * 共有の統合テスト設定から除外されており、専用の直列実行設定で動かす必要がある（上記コマンド）。
 *
 * バンドルパスについて意図的に厳格な取り決めは readBenchmarkConfig() を参照。
 *
 * 【補足】このファイルの役割: 「ユーザーがプロンプトを送ってから最初のモデル出力が届くまで」を
 * 段階ごとに分解して計測し、ビルド成果物（バンドル）同士の性能差を統計的に判定する。
 * 全体の流れ:
 * 1. readBenchmarkConfig() で環境変数から single / compare モードとバンドルを決める
 * 2. 1 サンプル＝1 プロセス（runProcessSample）: 隔離ディレクトリを作り、遅延 50ms の
 *    フェイク OpenAI プロバイダーと daemon を起動し、セッション（single は 2 つ、compare は 1 つ）を実行
 * 3. 1 セッション（runSession）: セッション作成 → SSE 購読 → プロンプト送信 → 終端イベントまで、
 *    各段階の時刻を FirstOutputTracker（_first-output-benchmark.ts）で記録
 * 4. 結果を artifact（JSON）に組み立て、パーセンタイル・ブートストラップ信頼区間で判定し、
 *    .qwen/investigations/daemon-first-output-benchmark/<時刻>/ に JSON と Markdown を出力する
 * 統計処理・判定ロジック・Markdown 生成は integration-tests/cli/_first-output-benchmark.ts にある。
 * 計測を汚さないため、プロセスリーク（残留子プロセス）を厳しく検出して失敗扱いにする。
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, it } from 'vitest';

import {
  DaemonClient,
  type DaemonEvent,
  type DaemonSession,
} from '@qwen-code/sdk';
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_FIRST_OUTPUT_EVENT_BUFFER_LIMIT,
  DEFAULT_MATERIAL_THRESHOLD_MS,
  DEFAULT_ORDER_SENSITIVITY_THRESHOLD_MS,
  FIRST_OUTPUT_BENCHMARK_VERSION,
  FirstOutputTracker,
  computeFirstOutputSessionTimings,
  evaluateSingleBundlePrototypeGate,
  findInvalidTimings,
  measuredPairCountForDwell,
  nullablePercentiles,
  pairedCandidateControlStats,
  parseBenchmarkPostSessionDwell,
  renderFirstOutputBenchmarkMarkdown,
  validateExpectedFinalText,
  validatePromptAcceptance,
  type FirstOutputBenchmarkArtifactV2,
  type FirstOutputFailure,
  type FirstOutputFailureCode,
  type FirstOutputMetricName,
  type FirstOutputPairResult,
  type FirstOutputPairedMetricSummary,
  type FirstOutputProcessRunResult,
  type FirstOutputSessionRunResult,
  type FirstOutputSingleMetricSummary,
} from './_first-output-benchmark.js';
import {
  countDescendants,
  LISTENING_LINE_RE,
  sleep,
} from './_daemon-harness.js';
import { writeSnapshotArtifacts } from './_daemon-perf-report.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】有効化と前提条件。QWEN_SANDBOX は「未設定」ではなく厳密に 'false' であることを
// readBenchmarkConfig() で要求する（サンドボックス越しの計測は意味が無いため）。
const ENABLED = process.env['QWEN_FIRST_OUTPUT_BENCHMARK'] === '1';
const SANDBOX_DISABLED = process.env['QWEN_SANDBOX'] === 'false';
const SKIP = !ENABLED || process.platform === 'win32';

// 【補足】サンプル数とタイムアウトの定数群。
// - SINGLE_*: single モードはウォームアップ 2 プロセス + 計測 50 プロセス、各プロセスで 2 セッション
// - COMPARE_*: compare モードはウォームアップ 2 ペア、各プロセスで 1 セッション（計測ペア数は 10 か 30）
// - PROVIDER_DELAY_MS: フェイクプロバイダーが応答前に待つ時間（実 LLM の応答待ちの代わり）
// - *_TIMEOUT_BUDGET_MS: 各段階の最大待ち時間を積み上げて、最悪ケースでのテスト全体の
//   タイムアウト（BENCHMARK_TEST_TIMEOUT_MS = 最大予算 × 1.25 + 5 分）を算出している
const SINGLE_WARMUPS = 2;
const SINGLE_MEASURED = 50;
const COMPARE_WARMUP_PAIRS = 2;
const SINGLE_SESSIONS_PER_PROCESS = 2;
const COMPARE_SESSIONS_PER_PROCESS = 1;
const PROVIDER_DELAY_MS = 50;
const BOOT_TIMEOUT_MS = 35_000;
const TURN_TIMEOUT_MS = 30_000;
const SDK_FETCH_TIMEOUT_MS = TURN_TIMEOUT_MS + 5_000;
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const DESCENDANT_EXIT_TIMEOUT_MS = 5_000;
const EMERGENCY_CLEANUP_TIMEOUT_MS = 60_000;
const MAX_POST_SESSION_DWELL_MS = 500;
const SESSION_TIMEOUT_BUDGET_MS =
  SDK_FETCH_TIMEOUT_MS * 2 +
  TURN_TIMEOUT_MS * 3 +
  PROCESS_EXIT_TIMEOUT_MS +
  MAX_POST_SESSION_DWELL_MS;
const PROCESS_TIMEOUT_BUDGET_MS = (sessionCount: 1 | 2) =>
  BOOT_TIMEOUT_MS +
  sessionCount * SESSION_TIMEOUT_BUDGET_MS +
  PROCESS_EXIT_TIMEOUT_MS * 3 +
  DESCENDANT_EXIT_TIMEOUT_MS * 2;
const SINGLE_RUN_TIMEOUT_BUDGET_MS =
  (SINGLE_WARMUPS + SINGLE_MEASURED) *
  PROCESS_TIMEOUT_BUDGET_MS(SINGLE_SESSIONS_PER_PROCESS);
const COMPARE_RUN_TIMEOUT_BUDGET_MS =
  (COMPARE_WARMUP_PAIRS + 30) *
  2 *
  PROCESS_TIMEOUT_BUDGET_MS(COMPARE_SESSIONS_PER_PROCESS);
const BENCHMARK_TEST_TIMEOUT_MS =
  Math.ceil(
    Math.max(SINGLE_RUN_TIMEOUT_BUDGET_MS, COMPARE_RUN_TIMEOUT_BUDGET_MS) *
      1.25,
  ) +
  5 * 60_000;
// 【補足】プロンプトは常に 128 文字に揃える（長さの違いが計測値に影響しないように）。
// EXPECTED_ANSWER はフェイクプロバイダーが返す固定の回答で、最終テキストの検証に使う。
const PROMPT_LENGTH = 128;
const TOKEN = 'daemon-first-output-benchmark-token';
const EXPECTED_ANSWER = 'benchmark response complete';
const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUTPUT_DIR = path.join(
  REPOSITORY_ROOT,
  '.qwen',
  'investigations',
  'daemon-first-output-benchmark',
  new Date().toISOString().replace(/[:.]/g, '').replace(/Z$/, ''),
);
// 【補足】ブートストラップ（リサンプリングによる信頼区間推定）の乱数シード。固定することで
// 同じデータから毎回同じ信頼区間が得られる（結果の再現性）。
const BOOTSTRAP_SEED = 0x51f02026;
// 【補足】このベンチマークが所有する「生きているリソース」の登録簿。正常系では各サンプルの
// finally で削除されるが、例外やタイムアウトで取り残された場合は afterAll の
// cleanupActiveResources() がここを見て緊急停止・削除する（プロセス/ポート/一時ファイルのリーク防止）。
const activeDaemons = new Set<BenchmarkDaemon>();
const activeProcessGroups = new Set<ActiveProcessGroup>();
const activeFakeProviders = new Set<FakeOpenAIServer>();
const activeTempDirs = new Set<string>();
const activeCompileCacheDirs = new Set<string>();
let promptSequence = 0;

// 【補足】バンドルの役割。single は単独計測、control は比較の基準（変更前）、
// candidate は比較対象（変更後）。PairOrder の AB は control → candidate の順、BA はその逆。
// 順序を交互にするのは「先に走った方が有利/不利」という順序効果を打ち消すため。
type BundleRole = 'single' | 'control' | 'candidate';
type PairOrder = 'AB' | 'BA';

// 【補足】解決済みバンドル。シンボリックリンクを解決した実パスと SHA-256 を持ち、
// control と candidate が実は同じファイルだった、という設定ミスを検出できるようにする。
// compileCacheDir はバリアントごとに専用の Node コンパイルキャッシュ（NODE_COMPILE_CACHE）。
interface ResolvedBundle {
  role: BundleRole;
  configuredPath: string;
  realPath: string;
  sha256: string;
  compileCacheDir: string;
}

interface SingleBenchmarkConfig {
  mode: 'single';
  bundle: ResolvedBundle;
  postSessionDwellMs: 0;
}

interface CompareBenchmarkConfig {
  mode: 'compare';
  control: ResolvedBundle;
  candidate: ResolvedBundle;
  postSessionDwellMs: 0 | 100 | 500;
  measuredPairs: 10 | 30;
}

// 【補足】`mode` プロパティで区別される判別可能ユニオン（discriminated union）。
// `config.mode === 'single'` と比較すると、TypeScript がその分岐内で型を自動的に絞り込む
// （Java の instanceof によるダウンキャストを、プロパティ値で行うイメージ）。
type BenchmarkConfig = SingleBenchmarkConfig | CompareBenchmarkConfig;

// 【補足】起動済み daemon 1 つ分の情報。時刻は performance.now() 基準のミリ秒。
interface BenchmarkDaemon {
  client: DaemonClient;
  child: ChildProcess;
  pid: number;
  processStartedAtMs: number;
  daemonReadyAtMs: number;
  port: number;
  stdout: { value: string };
  stderr: { value: string };
  processGroup: ActiveProcessGroup;
}

// 【補足】daemon のプロセスグループと、観測した子孫プロセス（ACP 子・MCP 孫）の PID 集合。
// daemon が先に終了すると子孫を pgrep でたどれなくなるため、生きているうちに PID を記録しておき、
// 停止後にそれらがすべて消えたかを確認する。descendantSnapshotComplete は列挙が成功したかどうか。
interface ActiveProcessGroup {
  child: ChildProcess;
  pid: number;
  descendantPids: Set<number>;
  descendantSnapshotComplete: boolean;
}

interface ProviderTiming {
  prompt: string;
  requestAtMs: number;
  readyAtMs: number;
}

// 【補足】1 プロセス（＝1 サンプル）分の結果。失敗情報と後始末の結果も含む。
// safeToContinue が false なら、リソースの停止を確認できなかったので後続のサンプルを
// 走らせない（残留プロセスが次の計測を汚すため）。
interface ProcessSample {
  sampleId: string;
  role: BundleRole;
  bundleRealPath: string;
  bundleSha256: string;
  order: PairOrder | null;
  pairIndex: number | null;
  warmup: boolean;
  pid: number | null;
  processStartedAtMs: number | null;
  daemonReadyAtMs: number | null;
  daemonPort: number | null;
  fakeProviderPort: number | null;
  sessions: FirstOutputSessionRunResult[];
  failure: FirstOutputFailure | null;
  safeToContinue: boolean;
  stdout: string;
  stderr: string;
  cleanup: {
    completed: boolean;
    daemonExited: boolean;
    residualProcessCount: number;
    failure: FirstOutputFailure | null;
  };
  deferredTempRoot: string | null;
}

// 【補足】フェイクプロバイダーが受け付けるべきリクエスト。プロンプトごとに 1 回だけ届くことを
// count で検証し、到着時刻と応答準備完了時刻を timing に記録する。
interface ExpectedRequest {
  prompt: string;
  count: number;
  timing?: ProviderTiming;
}

// 【補足】プロバイダー側で検出した失敗を外へ伝えるための入れ物（ハンドラ内の例外は
// HTTP エラーになるだけで呼び出し側には届かないため、オブジェクト経由で共有する）。
interface ProviderFailureState {
  value: FirstOutputFailure | null;
}

// 【補足】失敗コード（FirstOutputFailureCode）付きの例外。artifact の failuresByCode で
// 失敗の種類別に集計できるようにするため、汎用 Error ではなくこれを投げる。
// `readonly code` のようにコンストラクタ引数に修飾子を付けると、同名のプロパティが自動で
// 宣言・代入される（TypeScript のパラメータプロパティ。Java のフィールド宣言 + 代入を省略できる）。
class BenchmarkFailure extends Error {
  constructor(
    readonly code: FirstOutputFailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'BenchmarkFailure';
  }
}

// 【補足】daemon の起動（listening 待ち）に失敗したときの例外。起動失敗後の後始末の結果
// （残留プロセス数、続行して安全か等）も運び、runProcessSample() がサンプル結果に反映する。
class BenchmarkSpawnFailure extends BenchmarkFailure {
  constructor(
    primary: FirstOutputFailure,
    readonly pid: number,
    readonly stdout: string,
    readonly stderr: string,
    readonly processStartedAtMs: number,
    readonly cleanupFailure: FirstOutputFailure | null,
    readonly residualProcessCount: number,
    readonly safeToContinue: boolean,
    readonly daemonExited: boolean,
  ) {
    super(primary.code, primary.message);
    this.name = 'BenchmarkSpawnFailure';
  }
}

// 【補足】停止処理後も子孫プロセスが生き残っていたことを表す例外。
class ResidualProcessFailure extends BenchmarkFailure {
  constructor(
    message: string,
    readonly residualProcessCount: number,
  ) {
    super('residual_process', message);
    this.name = 'ResidualProcessFailure';
  }
}

// 【補足】withTimeout() が期限切れのときに投げる例外。呼び出し側はこれかどうかで
// 「タイムアウト」と「その他の失敗」の失敗コードを使い分ける。
class BenchmarkTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms.`);
    this.name = 'BenchmarkTimeoutError';
  }
}

// 【補足】任意の例外を { code, message } 形式の失敗に変換する。BenchmarkFailure ならその
// コードを使い、それ以外は fallback（既定は harness_error＝計測ハーネス側の問題）にする。
function firstOutputFailure(
  error: unknown,
  fallback: FirstOutputFailureCode = 'harness_error',
): FirstOutputFailure {
  return error instanceof BenchmarkFailure
    ? { code: error.code, message: error.message }
    : { code: fallback, message: errorMessage(error) };
}

// 【補足】環境変数からベンチマーク設定を読み、矛盾があれば即座に例外を投げる（曖昧な設定で
// 長時間の計測を走らせて誤った結論を出すのを防ぐため、意図的に厳格にしている）。
// - BENCHMARK_CLI_PATH のみ → single モード（dwell・計測ペア数の指定は不可）
// - BENCHMARK_CONTROL_CLI_PATH と BENCHMARK_CANDIDATE_CLI_PATH の両方 → compare モード
// - 両系統の混在、片方だけ、どちらも無し → エラー
// compare モードでは、2 つのバンドルの実パスやハッシュが同一ならエラー（比較にならないため）。
// BENCHMARK_POST_SESSION_DWELL_MS（0/100/500ms）は SSE 接続後プロンプト送信までの待機時間で、
// 500ms の場合は計測ペア数 10（診断専用）、それ以外は 30 と決まっている（measuredPairCountForDwell）。
function readBenchmarkConfig(): BenchmarkConfig {
  if (!SANDBOX_DISABLED) {
    throw new Error(
      'Invalid first-output benchmark config: QWEN_SANDBOX must be exactly false.',
    );
  }
  const singlePath = process.env['BENCHMARK_CLI_PATH']?.trim();
  const controlPath = process.env['BENCHMARK_CONTROL_CLI_PATH']?.trim();
  const candidatePath = process.env['BENCHMARK_CANDIDATE_CLI_PATH']?.trim();
  const hasSingle = Boolean(singlePath);
  const hasControl = Boolean(controlPath);
  const hasCandidate = Boolean(candidatePath);

  if (hasSingle && (hasControl || hasCandidate)) {
    throw new Error(
      'Invalid first-output benchmark config: BENCHMARK_CLI_PATH cannot be ' +
        'combined with BENCHMARK_CONTROL_CLI_PATH or ' +
        'BENCHMARK_CANDIDATE_CLI_PATH.',
    );
  }
  if (hasControl !== hasCandidate) {
    throw new Error(
      'Invalid first-output benchmark config: compare mode requires both ' +
        'BENCHMARK_CONTROL_CLI_PATH and BENCHMARK_CANDIDATE_CLI_PATH.',
    );
  }
  if (!hasSingle && !hasControl) {
    throw new Error(
      'Invalid first-output benchmark config: set BENCHMARK_CLI_PATH for ' +
        'single mode, or set both BENCHMARK_CONTROL_CLI_PATH and ' +
        'BENCHMARK_CANDIDATE_CLI_PATH for compare mode.',
    );
  }

  if (hasSingle) {
    if (process.env['BENCHMARK_POST_SESSION_DWELL_MS'] !== undefined) {
      throw new Error(
        'Invalid first-output benchmark config: ' +
          'BENCHMARK_POST_SESSION_DWELL_MS is compare-only.',
      );
    }
    if (process.env['BENCHMARK_MEASURED_PAIRS'] !== undefined) {
      throw new Error(
        'Invalid first-output benchmark config: ' +
          'BENCHMARK_MEASURED_PAIRS is compare-only.',
      );
    }
    return {
      mode: 'single',
      bundle: resolveBundle(singlePath!, 'single'),
      postSessionDwellMs: 0,
    };
  }

  // Parsed only after the compare-only rejections above, so an unsupported
  // value in single mode reports that the variable is compare-only rather than
  // listing the dwell values compare mode would have accepted.
  //
  // 日本語
  // 上の「compare 専用」の拒否チェックの後でだけ解析する。こうすることで、single モードで
  // 未対応の値が指定された場合に、compare モードなら受け付けた dwell 値の一覧を出すのではなく、
  // 「この変数は compare 専用である」と報告できる。
  const dwell = parseBenchmarkPostSessionDwell(
    process.env['BENCHMARK_POST_SESSION_DWELL_MS'],
  );
  const control = resolveBundle(controlPath!, 'control');
  const candidate = resolveBundle(candidatePath!, 'candidate');
  if (control.realPath === candidate.realPath) {
    throw new Error(
      'Invalid first-output benchmark config: control and candidate resolve ' +
        `to the same bundle (${control.realPath}).`,
    );
  }
  if (control.sha256 === candidate.sha256) {
    throw new Error(
      'Invalid first-output benchmark config: control and candidate bundle ' +
        `hashes are identical (${control.sha256}).`,
    );
  }
  return {
    mode: 'compare',
    control,
    candidate,
    postSessionDwellMs: dwell,
    measuredPairs: measuredPairCountForDwell(
      dwell,
      process.env['BENCHMARK_MEASURED_PAIRS'],
    ),
  };
}

// 【補足】バンドルパスを絶対パス化 → realpath でシンボリックリンク解決 → 通常ファイルか確認 →
// SHA-256 を計算し、バリアント専用のコンパイルキャッシュ用一時ディレクトリを作る。
// キャッシュディレクトリはベンチマーク全体で使い回し（ウォームアップで温める）、
// 終了時に cleanupActiveResources() で削除する。
function resolveBundle(input: string, role: BundleRole): ResolvedBundle {
  const configuredPath = path.resolve(input);
  let realPath: string;
  try {
    realPath = fs.realpathSync(configuredPath);
  } catch (error) {
    throw new Error(
      `Invalid ${role} bundle path ${JSON.stringify(input)}: ${errorMessage(error)}`,
    );
  }
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(
      `Invalid ${role} bundle path ${JSON.stringify(input)}: expected a file.`,
    );
  }
  const compileCacheDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `qwen-first-output-cache-${role}-`),
  );
  activeCompileCacheDirs.add(compileCacheDir);
  return {
    role,
    configuredPath,
    realPath,
    sha256: createHash('sha256')
      .update(fs.readFileSync(realPath))
      .digest('hex'),
    compileCacheDir,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】指定バンドルで `qwen serve` を起動し、listening 行が出るまで待って
// DaemonClient（@qwen-code/sdk の HTTP クライアント）付きの BenchmarkDaemon を返す。
// - detached: true で子プロセスを新しいプロセスグループのリーダーにし、後でグループごと停止できるようにする
// - --max-sessions 0 はセッション数上限の無効化
// - 起動に失敗した場合は、その場でプロセスグループを停止してから BenchmarkSpawnFailure を投げる
//   （停止に失敗したら safeToContinue=false として以降のサンプルを止める）
// processStartedAtMs は spawn 直前の時刻で、各「process → X」指標の起点になる。
async function spawnBenchmarkDaemon(
  bundle: ResolvedBundle,
  workspace: string,
  env: NodeJS.ProcessEnv,
): Promise<BenchmarkDaemon> {
  const processStartedAtMs = performance.now();
  const child = spawn(
    process.execPath,
    [
      bundle.realPath,
      'serve',
      '--port',
      '0',
      '--token',
      TOKEN,
      '--hostname',
      '127.0.0.1',
      '--workspace',
      workspace,
      // The benchmark measures first-output latency, not the host-load
      // gate; a shared runner's real load must not pause session creation.
      // このベンチマークが測るのは最初の出力までの遅延であり、ホスト負荷による受付制御
      // （load admission）ではない。共有ランナーの実際の負荷でセッション作成が保留されてはならない。
      '--no-load-admission',
      '--max-sessions',
      '0',
    ],
    {
      cwd: workspace,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const pid = child.pid;
  if (!pid) {
    throw new Error(`Failed to spawn ${bundle.role} daemon: no child pid.`);
  }
  const processGroup: ActiveProcessGroup = {
    child,
    pid,
    descendantPids: new Set(),
    descendantSnapshotComplete: false,
  };
  activeProcessGroups.add(processGroup);

  const stdout = { value: '' };
  const stderr = { value: '' };
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout.value += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.value += chunk.toString();
  });

  let port: number;
  try {
    port = await waitForListening(child, stdout, stderr);
  } catch (error) {
    const primary = firstOutputFailure(error);
    let cleanupFailure: FirstOutputFailure | null = null;
    let residualProcessCount = 0;
    let safeToContinue = true;
    try {
      await terminateTrackedProcessGroup(processGroup);
      activeProcessGroups.delete(processGroup);
    } catch (cleanupError) {
      safeToContinue = false;
      cleanupFailure ??= firstOutputFailure(cleanupError, 'cleanup_timeout');
      residualProcessCount =
        cleanupError instanceof ResidualProcessFailure
          ? cleanupError.residualProcessCount
          : 0;
    }
    throw new BenchmarkSpawnFailure(
      primary,
      pid,
      tailUtf8(stdout.value),
      tailUtf8(stderr.value),
      processStartedAtMs,
      cleanupFailure,
      residualProcessCount,
      safeToContinue,
      hasChildExited(child),
    );
  }

  const daemon: BenchmarkDaemon = {
    client: new DaemonClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
      fetchTimeoutMs: SDK_FETCH_TIMEOUT_MS,
    }),
    child,
    pid,
    processStartedAtMs,
    daemonReadyAtMs: performance.now(),
    port,
    stdout,
    stderr,
    processGroup,
  };
  activeDaemons.add(daemon);
  return daemon;
}

// 【補足】stdout に listening 行が現れるのを待ち、ポート番号を返す。
// 決着の条件: listening 行を検出（resolve）/ 子プロセスの終了・spawn エラー
// （daemon_exited_before_listen で reject）/ BOOT_TIMEOUT_MS 経過（daemon_boot_timeout で reject）。
// settled フラグで二重決着を防ぎ、cleanup() でイベントリスナーとタイマーを確実に外す。
// stdout の蓄積は呼び出し元のリスナーが行い、ここでは蓄積済みの全文を毎回照合する。
function waitForListening(
  child: ChildProcess,
  stdout: { value: string },
  stderr: { value: string },
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      clearTimeout(timer);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = () => {
      const port = stdout.value.match(LISTENING_LINE_RE)?.groups?.['port'];
      if (!port || settled) return;
      settled = true;
      cleanup();
      resolve(Number(port));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(
        new BenchmarkFailure(
          'daemon_exited_before_listen',
          `Daemon exited before listening (code=${code}, signal=${signal}).\n` +
            `stdout:\n${tailUtf8(stdout.value)}\nstderr:\n${tailUtf8(stderr.value)}`,
        ),
      );
    };
    const onError = (error: Error) => {
      fail(
        new BenchmarkFailure(
          'daemon_exited_before_listen',
          `Daemon spawn failed: ${error.message}`,
          { cause: error },
        ),
      );
    };
    const timer = setTimeout(() => {
      fail(
        new BenchmarkFailure(
          'daemon_boot_timeout',
          `Daemon did not listen within ${BOOT_TIMEOUT_MS}ms.\n` +
            `stdout:\n${tailUtf8(stdout.value)}\nstderr:\n${tailUtf8(stderr.value)}`,
        ),
      );
    }, BOOT_TIMEOUT_MS);
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

// 【補足】daemon のプロセスグループを停止し、登録簿から外す。失敗時は例外を投げる。
// 戻り値は常に null（呼び出し側で `cleanupFailure ??= ...` と合成するための形）。
async function terminateBenchmarkDaemon(
  daemon: BenchmarkDaemon,
): Promise<null> {
  await terminateTrackedProcessGroup(daemon.processGroup);
  activeDaemons.delete(daemon);
  activeProcessGroups.delete(daemon.processGroup);
  return null;
}

// 【補足】daemon 配下の ACP 子プロセス（コマンドラインに `--acp` を含むもの）と MCP 孫プロセスの
// PID を、重複を除いて返す。実際の列挙は _daemon-harness.ts の countDescendants()（pgrep -P）が行う。
function benchmarkDescendantPids(pid: number): number[] {
  const descendants = benchmarkDescendants(pid);
  return [
    ...new Set([...descendants.acpChildren, ...descendants.mcpGrandchildren]),
  ];
}

function benchmarkDescendants(pid: number) {
  return countDescendants(pid, {
    acpFilter: '(^|[[:space:]])--acp([[:space:]]|$)',
  });
}

function rememberDescendantPids(
  processGroup: ActiveProcessGroup,
  descendantPids: readonly number[],
): void {
  for (const descendantPid of descendantPids) {
    processGroup.descendantPids.add(descendantPid);
  }
}

// 【補足】記録済みの子孫も含めてプロセスグループを停止し、残留が無いことを確認する。手順:
// 1. daemon がまだ生きていれば、今の子孫 PID を列挙して記録に追加する
// 2. terminateProcessGroup() で SIGTERM → 必要なら SIGKILL を送り、生き残った PID を受け取る
// 3. 消えた PID は記録から外す
// 4. 生き残りがあれば ResidualProcessFailure、子孫の列挙に失敗していれば cleanup_timeout を投げる
//    （列挙できていない＝見落とした子孫がいるかもしれないので「安全に停止できた」とは言えない）
async function terminateTrackedProcessGroup(
  processGroup: ActiveProcessGroup,
): Promise<void> {
  let enumerationFailure: FirstOutputFailure | null = null;
  if (!hasChildExited(processGroup.child)) {
    try {
      rememberDescendantPids(
        processGroup,
        benchmarkDescendantPids(processGroup.pid),
      );
      processGroup.descendantSnapshotComplete = true;
    } catch (error) {
      processGroup.descendantSnapshotComplete = false;
      enumerationFailure = firstOutputFailure(error, 'cleanup_timeout');
    }
  }

  const trackedPids = [...processGroup.descendantPids];
  const remainingPids = await terminateProcessGroup(
    processGroup.child,
    trackedPids,
  );
  for (const trackedPid of trackedPids) {
    if (!remainingPids.includes(trackedPid)) {
      processGroup.descendantPids.delete(trackedPid);
    }
  }
  if (remainingPids.length > 0) {
    throw new ResidualProcessFailure(
      `Tracked descendants survived teardown: ${remainingPids.join(', ')}.`,
      remainingPids.length,
    );
  }
  if (!processGroup.descendantSnapshotComplete) {
    throw new BenchmarkFailure(
      'cleanup_timeout',
      enumerationFailure?.message ??
        'Descendant enumeration did not complete before the process-group leader exited.',
    );
  }
}

// 【補足】プロセスグループ全体に SIGTERM を送り、リーダー（daemon）と子孫の終了を待つ。
// リーダーが終了しなければ SIGKILL で再試行し、それでも終わらなければ cleanup_timeout を投げる。
// 戻り値は期限内に終了しなかった子孫の PID 一覧。
async function terminateProcessGroup(
  child: ChildProcess,
  descendantPids: number[],
): Promise<number[]> {
  const pid = child.pid;
  if (!pid) return descendantPids;

  if (!hasChildExited(child)) {
    signalProcessGroup(pid, 'SIGTERM');
  }
  await waitForChildExit(child, PROCESS_EXIT_TIMEOUT_MS);
  let remaining = await waitForDescendantsExit(
    descendantPids,
    DESCENDANT_EXIT_TIMEOUT_MS,
  );

  if (!hasChildExited(child)) {
    signalProcessGroup(pid, 'SIGKILL');
    await waitForChildExit(child, PROCESS_EXIT_TIMEOUT_MS);
    remaining = await waitForDescendantsExit(
      remaining,
      DESCENDANT_EXIT_TIMEOUT_MS,
    );
  }
  if (!hasChildExited(child)) {
    throw new BenchmarkFailure(
      'cleanup_timeout',
      `Daemon process group ${pid} did not exit after SIGKILL.`,
    );
  }

  return remaining;
}

// 【補足】指定 PID 群が終了するまで 25ms 間隔でポーリングし、期限までに残った PID を返す。
// 子孫は直接の子ではないので 'exit' イベントを受け取れず、ポーリングで確認するしかない。
async function waitForDescendantsExit(
  descendantPids: readonly number[],
  timeoutMs: number,
): Promise<number[]> {
  const deadline = performance.now() + timeoutMs;
  let remaining = descendantPids.filter(isProcessAlive);
  while (remaining.length > 0 && performance.now() < deadline) {
    await sleep(25);
    remaining = remaining.filter(isProcessAlive);
  }
  return remaining;
}

// 【補足】負の PID を指定してプロセスグループ全体にシグナルを送る。ESRCH（該当プロセス無し＝
// すでに全員終了済み）は正常として無視し、それ以外のエラーは再送出する。
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') throw error;
  }
}

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// 【補足】子プロセスの終了を最大 timeoutMs 待つ。終了したら true、期限切れなら false
// （例外は投げない。判断は呼び出し側に任せる）。
function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (hasChildExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

// 【補足】シグナル 0 を送ると実際には何も送らず「プロセスが存在するか」だけを確認できる
// （POSIX の慣用句）。ESRCH なら存在しない、EPERM なら存在するが権限が無い（＝生きている）。
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function fakeProviderPort(server: FakeOpenAIServer): number {
  const port = Number(new URL(server.baseUrl).port);
  if (!Number.isSafeInteger(port) || port <= 0) {
    throw new Error(
      `Fake provider returned an invalid base URL: ${server.baseUrl}`,
    );
  }
  return port;
}

// 【補足】daemon 用の隔離された環境変数を作る。親プロセスの環境は PATH 以外引き継がない
// （開発者の API キーや設定が計測に混入しないように）。主な設定:
// - HOME / QWEN_HOME / TMPDIR / XDG_* をサンプル専用の一時ディレクトリへ向ける
// - NODE_COMPILE_CACHE をバリアント専用のコンパイルキャッシュへ向ける
// - ワークスペースを信頼済みフォルダとして trustedFolders.json に登録する
//   （未信頼だと確認ダイアログ等で挙動が変わるため）
// - テレメトリ・更新チェック・色付き出力を無効化し、ロケールとタイムゾーンを固定する
// - OPENAI_* をフェイクプロバイダーへ向け、モデル名を fake-model にする
function isolatedDaemonEnv(
  home: string,
  qwenHome: string,
  tempDir: string,
  workspace: string,
  fakeServer: FakeOpenAIServer,
  bundle: ResolvedBundle,
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  if (process.env['PATH']) inherited['PATH'] = process.env['PATH'];
  const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
  fs.writeFileSync(
    trustedFoldersPath,
    JSON.stringify({ [fs.realpathSync(workspace)]: 'TRUST_FOLDER' }),
  );
  return {
    ...inherited,
    HOME: home,
    QWEN_HOME: qwenHome,
    TMPDIR: tempDir,
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    NODE_COMPILE_CACHE: bundle.compileCacheDir,
    QWEN_SANDBOX: 'false',
    QWEN_CODE_INTEGRATION_TEST: 'true',
    QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
    QWEN_TELEMETRY_ENABLED: 'false',
    QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
    CI: 'true',
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    NO_COLOR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: fakeServer.baseUrl,
    OPENAI_MODEL: 'fake-model',
    QWEN_MODEL: 'fake-model',
  };
}

// 【補足】サンプルごとの一時ディレクトリ構造（root/workspace, root/home/.qwen, root/tmp）を作り、
// フォローアップ提案（enableFollowupSuggestions）を無効にした settings.json を置く。
// 【推測】フォローアップ提案は回答後に追加のモデル呼び出しを発生させ、プロバイダーへの
// リクエスト数（プロンプトごとに 1 回）の検証を壊すため無効化している。
function prepareIsolatedDirectories(sampleId: string): {
  root: string;
  workspace: string;
  home: string;
  qwenHome: string;
  tempDir: string;
} {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), `qwen-first-output-${sampleId}-`),
  );
  activeTempDirs.add(root);
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const qwenHome = path.join(home, '.qwen');
  const tempDir = path.join(root, 'tmp');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(qwenHome, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({
      ui: { enableFollowupSuggestions: false },
    }),
  );
  return { root, workspace, home, qwenHome, tempDir };
}

// 【補足】連番マーカー入りの一意なプロンプトを作り、'x' で 128 文字に埋める。
// 一意にすることで、フェイクプロバイダーが受け取ったリクエストがどのセッションのものかを
// メッセージ本文から特定できる。
function makePrompt(): string {
  promptSequence++;
  const marker = `first-output-${String(promptSequence).padStart(6, '0')}`;
  const prefix = `Reply with one short sentence. Benchmark marker: ${marker}. `;
  if (prefix.length > PROMPT_LENGTH) {
    throw new Error('Benchmark prompt prefix exceeded its fixed width.');
  }
  return prefix.padEnd(PROMPT_LENGTH, 'x');
}

// 【補足】時刻計測付きのフェイク OpenAI プロバイダーを起動する。各リクエストについて:
// 1. stream=true かつ model=fake-model であることを確認する
// 2. messages の中に期待プロンプトがちょうど 1 つ含まれることを確認し、どのセッションかを特定する
// 3. 同じプロンプトが 2 回以上届いたら失敗（リトライ等による二重送信の検出）
// 4. 到着時刻を記録し、PROVIDER_DELAY_MS 待ってから準備完了時刻を記録して固定の回答を返す
// 違反は failureState に最初の 1 件だけ記録し（`??=` は左辺が null/undefined のときだけ代入）、
// 例外を投げてリクエストを失敗させる。keepAlive: false で応答ごとに接続を閉じ、
// 接続の再利用による計測のばらつきを無くす。
function startTimedFakeProvider(
  expectedRequests: Map<string, ExpectedRequest>,
  failureState: ProviderFailureState,
): Promise<FakeOpenAIServer> {
  return startFakeOpenAIServer(
    async ({ body }) => {
      if (body['stream'] !== true || body['model'] !== 'fake-model') {
        const message =
          'Benchmark Provider requires stream=true and model=fake-model.';
        failureState.value ??= {
          code: 'harness_error',
          message,
        };
        throw new Error(message);
      }
      const messages = JSON.stringify(body['messages'] ?? []);
      const matches = [...expectedRequests.values()].filter(({ prompt }) =>
        messages.includes(prompt),
      );
      if (matches.length !== 1) {
        const message = `Expected exactly one benchmark prompt in provider request, found ${matches.length}.`;
        failureState.value ??= {
          code: 'provider_request_count_mismatch',
          message,
        };
        throw new Error(message);
      }
      const expected = matches[0];
      expected.count++;
      if (expected.count !== 1) {
        const message = `Benchmark prompt reached the provider ${expected.count} times.`;
        failureState.value ??= {
          code: 'provider_request_count_mismatch',
          message,
        };
        throw new Error(message);
      }
      const requestAtMs = performance.now();
      await sleep(PROVIDER_DELAY_MS);
      const readyAtMs = performance.now();
      expected.timing = {
        prompt: expected.prompt,
        requestAtMs,
        readyAtMs,
      };
      return { content: EXPECTED_ANSWER };
    },
    { keepAlive: false },
  );
}

// 【補足】1 セッション分の計測。ordinal は同じプロセス内で何番目のセッションか
// （1 = cold: ACP 子プロセスの準備を含む、2 = warm: 準備済み）。手順:
// 1. セッションを作成（sessionScope: 'thread' で毎回新規）
// 2. SSE 購読をバックグラウンドで開始し、届いたイベントを FirstOutputTracker に渡す。
//    epoch（購読確立の合図）を受けたら sseReady を記録する
// 3. SSE 準備完了から postSessionDwellMs 経過するまで待つ
// 4. promptNonBlocking でプロンプトを送り、受理（promptId）を検証してトラッカーに伝える
// 5. 対応する終端イベントを待ち、出力の種類・最終回答テキスト・プロバイダーへのリクエスト数を検証する
// 6. /daemon/status からプロンプトのキュー待ち時間を取得する
// 7. finally で SSE とプロンプトを中断し、各時刻から所要時間（timings）を計算して返す
// 失敗は例外として投げず、結果の failure に格納して返す（呼び出し側が集計できるように）。
async function runSession(
  daemon: BenchmarkDaemon,
  workspace: string,
  ordinal: 1 | 2,
  postSessionDwellMs: number,
  expectedRequests: Map<string, ExpectedRequest>,
): Promise<FirstOutputSessionRunResult> {
  const prompt = makePrompt();
  const expectedRequest: ExpectedRequest = { prompt, count: 0 };
  expectedRequests.set(prompt, expectedRequest);

  const sessionCreateStart = performance.now();
  let session: DaemonSession | undefined;
  let promptId: string | null = null;
  let abort: AbortController | undefined;
  let promptAbort: AbortController | undefined;
  let streamTask: Promise<void> | undefined;
  let failure: FirstOutputFailure | null = null;
  let cleanupFailure: FirstOutputFailure | null = null;
  let daemonPromptQueueWaitMs: number | null = null;
  const tracker = new FirstOutputTracker();
  const timestamps: FirstOutputSessionRunResult['timestamps'] = {
    sessionCreateStart,
    sessionReady: null,
    sseReady: null,
    promptStart: null,
    promptAccepted: null,
    userEcho: null,
    providerRequestArrival: null,
    providerReady: null,
    firstModelOutput: null,
    firstAnswerText: null,
    terminal: null,
  };

  try {
    try {
      session = await daemon.client.createOrAttachSession({
        workspaceCwd: workspace,
        sessionScope: 'thread',
      });
    } catch (error) {
      throw new BenchmarkFailure(
        'session_create_failed',
        `Session creation failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    if (!session.sessionId || !session.clientId) {
      throw new BenchmarkFailure(
        'session_create_failed',
        'Session creation returned a malformed response.',
      );
    }
    timestamps.sessionReady = performance.now();

    // 【補足】SSE 購読を即時実行の async 関数で起動し、その Promise を streamTask に保持する
    // （await しないので購読は裏で進み、この関数はプロンプト送信へ進める）。
    // epochReady / terminalReady は外から resolve/reject できる Promise（deferred）で、
    // ストリーム側から「接続確立」「終端到達」をメイン側へ通知するのに使う。
    // terminalReady に空の catch を付けているのは、待つ前に reject された場合の
    // 「未処理の Promise 拒否（unhandled rejection）」警告を防ぐため。
    abort = new AbortController();
    const epochReady = deferred<void>();
    const terminalReady = deferred<void>();
    void terminalReady.promise.catch(() => undefined);
    streamTask = (async () => {
      try {
        for await (const event of daemon.client.subscribeEvents(
          session!.sessionId,
          {
            signal: abort!.signal,
            onEpoch: () => {
              if (timestamps.sseReady === null) {
                timestamps.sseReady = performance.now();
                epochReady.resolve();
              }
            },
          },
        )) {
          tracker.push(event as DaemonEvent, performance.now());
          if (tracker.snapshot().terminal !== null) {
            terminalReady.resolve();
            return;
          }
        }
        const streamEnded = new BenchmarkFailure(
          'sse_stream_ended',
          'SSE stream ended before the matching prompt terminal.',
        );
        epochReady.reject(streamEnded);
        terminalReady.reject(streamEnded);
      } catch (error) {
        if (!abort!.signal.aborted) {
          epochReady.reject(error);
          terminalReady.reject(
            new BenchmarkFailure(
              'sse_stream_ended',
              `SSE stream failed: ${errorMessage(error)}`,
              { cause: error },
            ),
          );
        }
      }
    })();

    try {
      await withTimeout(
        epochReady.promise,
        TURN_TIMEOUT_MS,
        'SSE epoch readiness',
      );
    } catch (error) {
      throw new BenchmarkFailure(
        error instanceof BenchmarkTimeoutError
          ? 'sse_connect_timeout'
          : 'sse_stream_ended',
        `SSE connection failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    // The dwell exists to give a candidate genuinely idle time before the
    // prompt, so it is anchored to SSE readiness rather than session readiness.
    // The SSE connect sits between the two: anchoring to sessionReady lets a
    // slow connect consume the whole window, silently degrading the scenario
    // into an immediate-prompt run that still reports its configured dwell.
    //
    // 日本語
    // dwell（待機時間）は、プロンプト送信前に candidate へ本当に何もしない時間を与えるためにある。
    // そのため起点はセッション準備完了ではなく SSE 準備完了にしている。SSE 接続は両者の間に
    // 挟まるので、sessionReady を起点にすると、接続が遅い場合にその時間で待機枠を使い切ってしまい、
    // 設定どおりの dwell を報告しながら実際には「即時プロンプト」のシナリオへ黙って劣化してしまう。
    // 【補足】【推測】dwell は、セッション作成後にバックグラウンドで進む準備処理（予熱など）が
    // プロンプト前に完了する余地を与え、その効果を測るためのシナリオ。
    if (timestamps.sseReady === null) {
      throw new BenchmarkFailure(
        'harness_error',
        'SSE readiness resolved without recording a timestamp.',
      );
    }
    const promptNotBefore = timestamps.sseReady + postSessionDwellMs;
    if (performance.now() < promptNotBefore) {
      await sleep(promptNotBefore - performance.now());
    }

    // 【補足】promptNonBlocking はプロンプトを投入して受理（promptId）だけを返す API で、
    // 応答本文は SSE で別途届く。受理に失敗した場合、トラッカー側ですでに具体的な失敗
    // （例: イベントバッファ溢れ）を検出していればそちらのコードを優先する。
    // `Awaited<ReturnType<DaemonClient['promptNonBlocking']>>` は「メソッドの戻り値の
    // Promise を解いた型」を型レベルで取り出す書き方。
    timestamps.promptStart = performance.now();
    promptAbort = new AbortController();
    let accepted: Awaited<ReturnType<DaemonClient['promptNonBlocking']>>;
    try {
      accepted = await withTimeout(
        daemon.client.promptNonBlocking(
          session.sessionId,
          {
            prompt: [{ type: 'text', text: prompt }],
          },
          promptAbort.signal,
          session.clientId,
        ),
        TURN_TIMEOUT_MS,
        'prompt acceptance',
      );
    } catch (error) {
      promptAbort.abort();
      const snapshot = tracker.snapshot();
      if (snapshot.failureCode !== null) {
        throw new BenchmarkFailure(
          snapshot.failureCode,
          snapshot.failureMessage ?? snapshot.failureCode,
        );
      }
      throw new BenchmarkFailure(
        error instanceof BenchmarkTimeoutError
          ? 'prompt_accept_timeout'
          : 'prompt_rejected',
        `Prompt acceptance failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    const acceptance = validatePromptAcceptance(accepted);
    if (acceptance.kind === 'failure') {
      throw new BenchmarkFailure(
        acceptance.failure.code,
        acceptance.failure.message,
      );
    }
    // 【補足】受理した promptId をトラッカーに伝えると、受理前にバッファされていたイベントが
    // まとめて照合される。その時点ですでに終端（または失敗）が確定していれば、
    // ストリーム側からの通知を待たずに terminalReady を解決する。
    timestamps.promptAccepted = performance.now();
    promptId = acceptance.promptId;
    tracker.acceptPrompt(promptId);
    const acceptedSnapshot = tracker.snapshot();
    if (
      acceptedSnapshot.terminal !== null ||
      acceptedSnapshot.failureCode !== null
    ) {
      terminalReady.resolve();
    }

    try {
      await withTimeout(
        terminalReady.promise,
        TURN_TIMEOUT_MS,
        'matching prompt terminal',
      );
    } catch (error) {
      const snapshot = tracker.snapshot();
      if (snapshot.failureCode !== null) {
        throw new BenchmarkFailure(
          snapshot.failureCode,
          snapshot.failureMessage ?? snapshot.failureCode,
        );
      }
      if (error instanceof BenchmarkFailure) throw error;
      throw new BenchmarkFailure(
        snapshot.firstOutput === null
          ? 'first_output_timeout'
          : 'terminal_timeout',
        errorMessage(error),
        { cause: error },
      );
    }
    // 【補足】終端到達後の検証。次のどれかに違反したら、計測値として信用できないので失敗にする:
    // - 有効な最初の出力と終端がある / ユーザーメッセージのエコーが中継された
    // - 最初の出力が answer_text（回答本文）である / 最終回答が EXPECTED_ANSWER と一致する
    // - プロバイダーへのリクエストがちょうど 1 回で、時刻が記録されている
    // - /daemon/status の promptQueueWait の件数がこのセッションの通し番号と一致する
    //   （隔離された daemon なので、他のプロンプトが混ざっていないことの確認になる）
    const tracked = tracker.snapshot();
    if (tracked.failureCode !== null) {
      throw new BenchmarkFailure(
        tracked.failureCode,
        tracked.failureMessage ?? tracked.failureCode,
      );
    }
    if (!tracked.runEligible || !tracked.firstOutput || !tracked.terminal) {
      throw new BenchmarkFailure(
        'harness_error',
        `Prompt ${promptId} completed without an eligible output and terminal.`,
      );
    }
    if (!tracked.userEcho) {
      throw new BenchmarkFailure(
        'harness_error',
        `Prompt ${promptId} completed without a matching relayed user echo.`,
      );
    }
    if (tracked.firstOutput.kind !== 'answer_text') {
      throw new BenchmarkFailure(
        'unexpected_output_kind',
        `Expected answer_text as first output, received ${tracked.firstOutput.kind}.`,
      );
    }
    const finalTextFailure = validateExpectedFinalText(
      tracked.finalAnswerText,
      EXPECTED_ANSWER,
    );
    if (finalTextFailure) {
      throw new BenchmarkFailure(
        finalTextFailure.code,
        finalTextFailure.message,
      );
    }
    if (expectedRequest.count !== 1 || !expectedRequest.timing) {
      throw new BenchmarkFailure(
        'provider_request_count_mismatch',
        `Expected exactly one target generation request, observed ${expectedRequest.count}.`,
      );
    }
    const daemonStatus = await daemon.client.daemonStatus();
    const queueWait = daemonStatus.runtime.perf?.promptQueueWait;
    if (
      queueWait?.count !== ordinal ||
      queueWait.lastMs === null ||
      !Number.isFinite(queueWait.lastMs) ||
      queueWait.lastMs < 0
    ) {
      throw new BenchmarkFailure(
        'harness_error',
        `Expected isolated daemon prompt queue-wait sample ${ordinal}, ` +
          `received count=${String(queueWait?.count)} lastMs=${String(
            queueWait?.lastMs,
          )}.`,
      );
    }
    daemonPromptQueueWaitMs = queueWait.lastMs;
  } catch (error) {
    failure = firstOutputFailure(error);
  } finally {
    promptAbort?.abort();
    abort?.abort();
    if (streamTask) {
      try {
        await withTimeout(streamTask, PROCESS_EXIT_TIMEOUT_MS, 'SSE shutdown');
      } catch (error) {
        cleanupFailure ??= firstOutputFailure(error, 'cleanup_timeout');
      }
    }
  }

  // 【補足】成功・失敗にかかわらず、記録できた時刻から所要時間を計算する。
  // 負の値など不正な所要時間があれば null にして harness_error を記録する（集計を汚さないため）。
  const tracked = tracker.snapshot();
  if (expectedRequest.timing) {
    timestamps.providerRequestArrival = expectedRequest.timing.requestAtMs;
    timestamps.providerReady = expectedRequest.timing.readyAtMs;
  }
  timestamps.userEcho = tracked.userEcho?.receivedAtMs ?? null;
  timestamps.firstModelOutput = tracked.firstOutput?.receivedAtMs ?? null;
  timestamps.firstAnswerText = tracked.firstAnswer?.receivedAtMs ?? null;
  timestamps.terminal = tracked.terminal?.receivedAtMs ?? null;
  const timings = computeFirstOutputSessionTimings(
    timestamps,
    daemon.processStartedAtMs,
    daemonPromptQueueWaitMs,
  );
  const invalidMetrics = findInvalidTimings(timings);
  if (invalidMetrics.length > 0) {
    failure ??= {
      code: 'harness_error',
      message: `Invalid durations: ${invalidMetrics
        .map(([key, value]) => `${key}=${value}`)
        .join(', ')}`,
    };
    for (const [key] of invalidMetrics) timings[key] = null;
  }

  return {
    ordinal,
    sessionId: session?.sessionId ?? null,
    promptId,
    timestamps,
    timings,
    firstOutput: tracked.firstOutput,
    firstAnswer: tracked.firstAnswer,
    finalAnswerText: tracked.finalAnswerText,
    terminal: tracked.terminal,
    providerRequestCount: expectedRequest.count,
    runEligible: failure === null && tracked.runEligible,
    answerMetricEligible: failure === null && tracked.answerMetricEligible,
    failure,
    cleanupFailure,
    diagnostics: {
      promptLength: prompt.length,
      promptSha256: createHash('sha256').update(prompt).digest('hex'),
      bufferedBeforeAcceptanceCount: tracked.bufferedBeforeAcceptanceCount,
      matchingEventCount: tracked.matchingEventCount,
      matchingTerminalCount: tracked.matchingTerminalCount,
      sseReadyBeforePrompt:
        timestamps.sseReady !== null &&
        timestamps.promptStart !== null &&
        timestamps.sseReady <= timestamps.promptStart,
      actualProviderDelayMs: duration(
        timestamps.providerReady,
        timestamps.providerRequestArrival,
      ),
    },
  };
}

// 【補足】2 時刻の差。どちらかが未記録（null）なら null。
function duration(end: number | null, start: number | null): number | null {
  return end === null || start === null ? null : end - start;
}

// 【補足】外部から resolve/reject できる Promise を作る（Java の CompletableFuture に近い）。
// `let resolve!:` の `!` は確定代入アサーションで、「Promise のコンストラクタ内で必ず代入される」
// ことを TypeScript に伝え、未初期化エラーを抑える。
function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】Promise に期限を付ける。期限内に決着すればその結果を、期限切れなら
// BenchmarkTimeoutError を返す。元の処理自体は中断しない（中断は AbortController 側で行う）。
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new BenchmarkTimeoutError(label, timeoutMs));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// 【補足】1 プロセス＝1 サンプルを実行する。手順:
// 1. 隔離ディレクトリを作り、フェイクプロバイダーと daemon を起動する
// 2. sessionCount 個のセッションを順に runSession() で実行する。2 セッションの場合は、
//    cold と warm が同じ 1 つの ACP 子プロセスを使ったことを PID で確認する
//    （別プロセスだと warm の比較が成り立たないため）。失敗したらそこで打ち切る
// 3. セッションをクローズし、2 つのセッション ID とプロンプト ID が別々であることを確認する
// 4. finally で daemon を停止し、プロバイダーへのリクエスト総数がセッション数と一致するかを
//    daemon 終了「後」に確認する（終了間際の余計なリクエストも捕捉するため）
// 5. プロバイダーを閉じ、安全に続行できる場合のみ一時ディレクトリを削除する
//    （停止を確認できない場合は、プロセスが使用中かもしれないので削除を後回しにする）
// 例外は投げず、すべて ProcessSample の failure / cleanup に記録して返す。
async function runProcessSample(options: {
  sampleId: string;
  bundle: ResolvedBundle;
  order: PairOrder | null;
  pairIndex: number | null;
  warmup: boolean;
  postSessionDwellMs: number;
  sessionCount: 1 | 2;
}): Promise<ProcessSample> {
  let dirs: ReturnType<typeof prepareIsolatedDirectories> | undefined;
  const expectedRequests = new Map<string, ExpectedRequest>();
  const providerFailureState: ProviderFailureState = { value: null };
  let fakeServer: FakeOpenAIServer | undefined;
  let daemon: BenchmarkDaemon | undefined;
  let spawnFailure: BenchmarkSpawnFailure | undefined;
  const sessions: FirstOutputSessionRunResult[] = [];
  let failure: FirstOutputFailure | null = null;
  let cleanupFailure: FirstOutputFailure | null = null;
  let residualProcessCount = 0;
  let firstSessionAcpPids: number[] | null = null;
  let safeToContinue = true;

  try {
    dirs = prepareIsolatedDirectories(options.sampleId);
    fakeServer = await startTimedFakeProvider(
      expectedRequests,
      providerFailureState,
    );
    activeFakeProviders.add(fakeServer);
    daemon = await spawnBenchmarkDaemon(
      options.bundle,
      dirs.workspace,
      isolatedDaemonEnv(
        dirs.home,
        dirs.qwenHome,
        dirs.tempDir,
        dirs.workspace,
        fakeServer,
        options.bundle,
      ),
    );

    for (let ordinal = 1; ordinal <= options.sessionCount; ordinal += 1) {
      const session = await runSession(
        daemon,
        dirs.workspace,
        ordinal as 1 | 2,
        options.postSessionDwellMs,
        expectedRequests,
      );
      sessions.push(session);
      cleanupFailure ??= session.cleanupFailure;
      if (options.sessionCount === 2 && session.failure === null) {
        const descendants = benchmarkDescendants(daemon.pid);
        rememberDescendantPids(daemon.processGroup, [
          ...descendants.acpChildren,
          ...descendants.mcpGrandchildren,
        ]);
        const acpPids = descendants.acpChildren.sort(
          (left, right) => left - right,
        );
        session.diagnostics = { ...session.diagnostics, acpPids };
        if (ordinal === 1) {
          firstSessionAcpPids = acpPids;
        } else if (
          firstSessionAcpPids === null ||
          firstSessionAcpPids.length !== 1 ||
          acpPids.length !== 1 ||
          firstSessionAcpPids[0] !== acpPids[0]
        ) {
          failure = {
            code: 'harness_error',
            message:
              'Cold and warm sessions did not use the same single ACP child process.',
          };
        }
      }
      if (session.failure !== null || session.cleanupFailure !== null) {
        failure ??= providerFailureState.value ?? session.failure;
        break;
      }
    }

    for (const session of sessions) {
      if (!session.sessionId) continue;
      try {
        await daemon.client.closeSession(session.sessionId, undefined);
      } catch (error) {
        cleanupFailure ??= {
          code: 'cleanup_timeout',
          message: `Session close failed: ${errorMessage(error)}`,
        };
      }
    }

    if (
      failure === null &&
      cleanupFailure === null &&
      options.sessionCount === 2
    ) {
      const [first, second] = sessions;
      if (
        !first ||
        !second ||
        first.sessionId === second.sessionId ||
        first.promptId === second.promptId
      ) {
        failure = {
          code: 'harness_error',
          message:
            'The two sessionScope=thread benchmark turns did not retain distinct session and prompt ids.',
        };
      }
    }
  } catch (error) {
    if (error instanceof BenchmarkSpawnFailure) {
      spawnFailure = error;
      cleanupFailure ??= error.cleanupFailure;
      residualProcessCount = error.residualProcessCount;
      safeToContinue = error.safeToContinue;
    }
    failure ??= firstOutputFailure(error);
  } finally {
    if (daemon && activeDaemons.has(daemon)) {
      try {
        const processCleanupFailure = await terminateBenchmarkDaemon(daemon);
        cleanupFailure ??= processCleanupFailure;
      } catch (error) {
        safeToContinue = false;
        cleanupFailure ??= firstOutputFailure(error, 'cleanup_timeout');
        residualProcessCount =
          error instanceof ResidualProcessFailure
            ? error.residualProcessCount
            : residualProcessCount;
      }
    }
    failure ??= providerFailureState.value;
    if (
      fakeServer &&
      failure === null &&
      cleanupFailure === null &&
      (expectedRequests.size !== options.sessionCount ||
        fakeServer.requests.length !== options.sessionCount ||
        [...expectedRequests.values()].some((request) => request.count !== 1))
    ) {
      failure = {
        code: 'provider_request_count_mismatch',
        message:
          'Provider request-count invariant failed after daemon exit: ' +
          `expected exactly one generation for each of ${options.sessionCount} ` +
          `sessions, saw ${fakeServer.requests.length} total request(s).`,
      };
    }
    if (fakeServer) {
      try {
        await withTimeout(
          fakeServer.close(),
          PROCESS_EXIT_TIMEOUT_MS,
          'Fake Provider shutdown',
        );
        activeFakeProviders.delete(fakeServer);
      } catch (error) {
        safeToContinue = false;
        cleanupFailure ??= {
          code: 'cleanup_timeout',
          message: `Fake Provider close failed: ${errorMessage(error)}`,
        };
      }
    }
    if (dirs && safeToContinue) {
      try {
        fs.rmSync(dirs.root, { recursive: true, force: true });
        activeTempDirs.delete(dirs.root);
      } catch (error) {
        cleanupFailure ??= {
          code: 'cleanup_timeout',
          message: `Temporary-state cleanup failed: ${errorMessage(error)}`,
        };
      }
    }
  }

  // 【補足】失敗時だけ daemon の stdout/stderr の末尾を結果に含める（成功時は成果物を小さく保つ）。
  const failed = failure !== null || cleanupFailure !== null;
  return {
    sampleId: options.sampleId,
    role: options.bundle.role,
    bundleRealPath: options.bundle.realPath,
    bundleSha256: options.bundle.sha256,
    order: options.order,
    pairIndex: options.pairIndex,
    warmup: options.warmup,
    pid: daemon?.pid ?? spawnFailure?.pid ?? null,
    processStartedAtMs:
      daemon?.processStartedAtMs ?? spawnFailure?.processStartedAtMs ?? null,
    daemonReadyAtMs: daemon?.daemonReadyAtMs ?? null,
    daemonPort: daemon?.port ?? null,
    fakeProviderPort: fakeServer ? fakeProviderPort(fakeServer) : null,
    sessions,
    failure,
    safeToContinue,
    stdout: failed
      ? tailUtf8(daemon?.stdout.value ?? spawnFailure?.stdout ?? '')
      : '',
    stderr: failed
      ? tailUtf8(daemon?.stderr.value ?? spawnFailure?.stderr ?? '')
      : '',
    cleanup: {
      completed: cleanupFailure === null,
      daemonExited:
        daemon !== undefined
          ? hasChildExited(daemon.child)
          : spawnFailure !== undefined
            ? spawnFailure.daemonExited
            : true,
      residualProcessCount,
      failure: cleanupFailure,
    },
    deferredTempRoot: dirs && activeTempDirs.has(dirs.root) ? dirs.root : null,
  };
}

// 【補足】文字列の末尾 4KB（バイト単位）だけを返す。ログを成果物に載せる際の肥大化防止。
// 【推測】バイト境界でマルチバイト文字が分断された場合、先頭に置換文字が入ることがある。
function tailUtf8(value: string): string {
  const bytes = Buffer.from(value);
  return bytes.subarray(Math.max(0, bytes.length - 4_096)).toString();
}

// 【補足】single モード: ウォームアップ 2 プロセス（コンパイルキャッシュを温める）→ 計測 50 プロセスを
// 直列に実行する。どれか 1 つでも失敗したらその時点でサンプリングを打ち切る
// （失敗の連鎖や汚れた状態で計測を続けないため）。
async function runSingleSamples(config: SingleBenchmarkConfig): Promise<{
  warmups: ProcessSample[];
  measured: ProcessSample[];
}> {
  const warmups: ProcessSample[] = [];
  const measured: ProcessSample[] = [];
  for (let index = 1; index <= SINGLE_WARMUPS; index++) {
    logProgress(`single warmup ${index}/${SINGLE_WARMUPS}`);
    const sample = await runProcessSample({
      sampleId: `single-warmup-${index}`,
      bundle: config.bundle,
      order: null,
      pairIndex: null,
      warmup: true,
      postSessionDwellMs: 0,
      sessionCount: SINGLE_SESSIONS_PER_PROCESS,
    });
    warmups.push(sample);
    if (!isSuccessfulProcessSample(sample, SINGLE_SESSIONS_PER_PROCESS)) {
      return { warmups, measured };
    }
  }
  for (let index = 1; index <= SINGLE_MEASURED; index++) {
    logProgress(`single measured ${index}/${SINGLE_MEASURED}`);
    const sample = await runProcessSample({
      sampleId: `single-measured-${index}`,
      bundle: config.bundle,
      order: null,
      pairIndex: null,
      warmup: false,
      postSessionDwellMs: 0,
      sessionCount: SINGLE_SESSIONS_PER_PROCESS,
    });
    measured.push(sample);
    if (!isSuccessfulProcessSample(sample, SINGLE_SESSIONS_PER_PROCESS)) {
      return { warmups, measured };
    }
  }
  return { warmups, measured };
}

// 【補足】集計前の比較ペア 1 組（control と candidate のプロセスサンプル）。
interface RawPair {
  pairIndex: number;
  order: PairOrder;
  warmup: boolean;
  control: ProcessSample;
  candidate: ProcessSample;
  safeToContinue: boolean;
}

// 【補足】compare モード: ウォームアップ 2 ペア（AB と BA を 1 回ずつ）→ 計測ペアを
// 奇数番目は AB、偶数番目は BA の順で交互に実行する。ペアが無効になったら打ち切る。
async function runComparisonPairs(
  config: CompareBenchmarkConfig,
): Promise<{ warmups: RawPair[]; measured: RawPair[] }> {
  const warmups: RawPair[] = [];
  const measured: RawPair[] = [];
  const warmupOrders: PairOrder[] = ['AB', 'BA'];
  for (let index = 1; index <= COMPARE_WARMUP_PAIRS; index++) {
    const order = warmupOrders[index - 1];
    logProgress(
      `compare warmup pair ${index}/${COMPARE_WARMUP_PAIRS} (${order})`,
    );
    const pair = await runComparisonPair(config, index, order, true);
    warmups.push(pair);
    if (!isSuccessfulRawPair(pair)) return { warmups, measured };
  }
  for (let index = 1; index <= config.measuredPairs; index++) {
    const order: PairOrder = index % 2 === 1 ? 'AB' : 'BA';
    logProgress(
      `compare measured pair ${index}/${config.measuredPairs} (${order})`,
    );
    const pair = await runComparisonPair(config, index, order, false);
    measured.push(pair);
    if (!isSuccessfulRawPair(pair)) return { warmups, measured };
  }
  return { warmups, measured };
}

// 【補足】1 ペアを指定の順序で実行する。1 本目（arm）のリソース停止を確認できなかった場合
// （safeToContinue=false）は、2 本目を起動せずに「未実行」のダミーサンプルで埋める。
// `as const` はタプル型（要素数と順序が固定の配列型）として推論させる指定。
async function runComparisonPair(
  config: CompareBenchmarkConfig,
  pairIndex: number,
  order: PairOrder,
  warmup: boolean,
): Promise<RawPair> {
  const sequence =
    order === 'AB'
      ? ([config.control, config.candidate] as const)
      : ([config.candidate, config.control] as const);
  const samples: ProcessSample[] = [];
  for (const [position, bundle] of sequence.entries()) {
    const sampleId =
      `${warmup ? 'warmup' : 'measured'}-pair-${pairIndex}-` +
      `${position + 1}-${bundle.role}`;
    const sample = await runProcessSample({
      sampleId,
      bundle,
      order,
      pairIndex,
      warmup,
      postSessionDwellMs: config.postSessionDwellMs,
      sessionCount: COMPARE_SESSIONS_PER_PROCESS,
    });
    samples.push(sample);
    if (!sample.safeToContinue && position === 0) {
      const skippedBundle = sequence[1];
      samples.push(
        skippedProcessSample(
          `${warmup ? 'warmup' : 'measured'}-pair-${pairIndex}-2-${skippedBundle.role}`,
          skippedBundle,
          order,
          pairIndex,
          warmup,
        ),
      );
      break;
    }
  }
  const control = samples.find((sample) => sample.role === 'control');
  const candidate = samples.find((sample) => sample.role === 'candidate');
  if (!control || !candidate) {
    throw new Error(`Comparison pair ${pairIndex} lost a variant result.`);
  }
  return {
    pairIndex,
    order,
    warmup,
    control,
    candidate,
    safeToContinue: samples.every((sample) => sample.safeToContinue),
  };
}

// 【補足】サンプルが成功か: 失敗・後始末失敗が無く、セッション数が期待どおりで、
// 全セッションが計測対象として有効（runEligible）であること。
// 引数を構造的な型（必要なプロパティだけ）で受けるので、ProcessSample と
// FirstOutputProcessRunResult の両方を渡せる（TypeScript の構造的型付け。Java の名前的型付けとの違い）。
function isSuccessfulProcessSample(
  sample: {
    failure: FirstOutputFailure | null;
    cleanup: { failure: FirstOutputFailure | null };
    sessions: readonly FirstOutputSessionRunResult[];
  },
  expectedSessions: 1 | 2,
): boolean {
  return (
    sample.failure === null &&
    sample.cleanup.failure === null &&
    sample.sessions.length === expectedSessions &&
    sample.sessions.every((session) => session.runEligible)
  );
}

function isSuccessfulRawPair(pair: RawPair): boolean {
  return (
    pair.safeToContinue &&
    isSuccessfulProcessSample(pair.control, COMPARE_SESSIONS_PER_PROCESS) &&
    isSuccessfulProcessSample(pair.candidate, COMPARE_SESSIONS_PER_PROCESS)
  );
}

// 【補足】起動しなかった arm を表すダミーのサンプル（harness_error として記録される）。
function skippedProcessSample(
  sampleId: string,
  bundle: ResolvedBundle,
  order: PairOrder,
  pairIndex: number,
  warmup: boolean,
): ProcessSample {
  return {
    sampleId,
    role: bundle.role,
    bundleRealPath: bundle.realPath,
    bundleSha256: bundle.sha256,
    order,
    pairIndex,
    warmup,
    pid: null,
    processStartedAtMs: null,
    daemonReadyAtMs: null,
    daemonPort: null,
    fakeProviderPort: null,
    sessions: [],
    failure: {
      code: 'harness_error',
      message:
        "Arm was not started because the preceding arm's owned resources could not be verified as stopped.",
    },
    safeToContinue: false,
    stdout: '',
    stderr: '',
    cleanup: {
      completed: true,
      daemonExited: true,
      residualProcessCount: 0,
      failure: null,
    },
    deferredTempRoot: null,
  };
}

function logProgress(message: string): void {
  console.log(`[first-output-benchmark] ${message}`);
}

// 【補足】集計する指標の一覧。名前は「起点 To 終点 Ms」の形で、例えば
// promptToFirstModelOutputMs は「プロンプト送信 → 最初のモデル出力受信」の所要時間。
// 並び順のインデックスは compare モードのブートストラップのシード差分（index × 10）に使われるので、
// 既存の指標の位置を変えると過去の結果と再現性が合わなくなる。
const METRICS: readonly FirstOutputMetricName[] = [
  'processToListenMs',
  'processToSessionReadyMs',
  'sseReadyToPromptMs',
  'promptToProviderRequestArrivalMs',
  'promptToFirstModelOutputMs',
  'promptToFirstAnswerTextMs',
  'providerReadyToFirstModelOutputMs',
  'processToFirstModelOutputMs',
  'promptToTerminalMs',
  // Appended so existing metrics keep their bootstrap seed offsets.
  // 既存の指標がブートストラップのシードオフセットを維持できるよう、末尾に追加している。
  'promptToAcceptanceMs',
  'acceptanceToProviderRequestArrivalMs',
  'promptToUserEchoMs',
  'userEchoToProviderRequestArrivalMs',
  'daemonPromptQueueWaitMs',
];

// 【補足】内部用の ProcessSample を、成果物（artifact）用の FirstOutputProcessRunResult 形式へ変換する。
function toProcessRun(
  sample: ProcessSample,
  sampleIndex: number,
  orderPosition: 1 | 2 | null,
): FirstOutputProcessRunResult {
  return {
    variant: sample.role,
    sampleIndex,
    pairIndex: sample.pairIndex,
    orderPosition,
    measured: !sample.warmup,
    pid: sample.pid,
    timestamps: {
      processStart: sample.processStartedAtMs,
      daemonReady: sample.daemonReadyAtMs,
    },
    processToListenMs: duration(
      sample.daemonReadyAtMs,
      sample.processStartedAtMs,
    ),
    sessions: sample.sessions,
    failure: sample.failure,
    cleanup: sample.cleanup,
    stdout: sample.stdout,
    stderr: sample.stderr,
    diagnostics: {
      sampleId: sample.sampleId,
      bundleRealPath: sample.bundleRealPath,
      bundleSha256: sample.bundleSha256,
      daemonPort: sample.daemonPort,
      fakeProviderPort: sample.fakeProviderPort,
      deferredTempRoot: sample.deferredTempRoot,
    },
  };
}

// 【補足】RawPair を成果物用のペア結果へ変換する。順序から各 arm の実行位置（1 番目/2 番目）を決め、
// どちらかに失敗・後始末失敗・無効なセッションがあれば、理由を連結してペアを無効（valid=false）にする。
function toPairResult(
  pair: RawPair,
  sampleIndex: number,
): FirstOutputPairResult {
  const controlPosition: 1 | 2 = pair.order === 'AB' ? 1 : 2;
  const candidatePosition: 1 | 2 = pair.order === 'AB' ? 2 : 1;
  const control = toProcessRun(pair.control, sampleIndex, controlPosition);
  const candidate = toProcessRun(
    pair.candidate,
    sampleIndex,
    candidatePosition,
  );
  const invalidReasons = [control, candidate].flatMap((run) => {
    const reasons: string[] = [];
    if (run.failure) reasons.push(`${run.variant}:${run.failure.code}`);
    if (run.cleanup.failure) {
      reasons.push(`${run.variant}:cleanup:${run.cleanup.failure.code}`);
    }
    if (run.sessions.some((session) => !session.runEligible)) {
      reasons.push(`${run.variant}:ineligible_session`);
    }
    return reasons;
  });
  return {
    pairIndex: pair.pairIndex,
    order: pair.order,
    control,
    candidate,
    valid: invalidReasons.length === 0,
    invalidReason:
      invalidReasons.length === 0 ? null : invalidReasons.join(', '),
  };
}

// 【補足】セッション結果から指定の指標値を取り出す。processToListenMs はセッション単位ではなく
// プロセス単位の指標なので null を返す。switch が全ケースを網羅しているため、指標名のユニオン型に
// 値が増えると戻り値が無い経路ができて型エラーになり、追加漏れに気付ける。
function sessionMetric(
  session: FirstOutputSessionRunResult,
  metric: FirstOutputMetricName,
): number | null {
  switch (metric) {
    case 'processToSessionReadyMs':
      return session.timings.processToSessionReadyMs;
    case 'sseReadyToPromptMs':
      return session.timings.sseReadyToPromptMs;
    case 'promptToAcceptanceMs':
      return session.timings.promptToAcceptanceMs;
    case 'acceptanceToProviderRequestArrivalMs':
      return session.timings.acceptanceToProviderRequestArrivalMs;
    case 'promptToUserEchoMs':
      return session.timings.promptToUserEchoMs;
    case 'userEchoToProviderRequestArrivalMs':
      return session.timings.userEchoToProviderRequestArrivalMs;
    case 'daemonPromptQueueWaitMs':
      return session.timings.daemonPromptQueueWaitMs;
    case 'promptToProviderRequestArrivalMs':
      return session.timings.promptToProviderRequestArrivalMs;
    case 'promptToFirstModelOutputMs':
      return session.timings.promptToFirstModelOutputMs;
    case 'promptToFirstAnswerTextMs':
      return session.timings.promptToFirstAnswerTextMs;
    case 'providerReadyToFirstModelOutputMs':
      return session.timings.providerReadyToFirstModelOutputMs;
    case 'processToFirstModelOutputMs':
      return session.timings.processToFirstModelOutputMs;
    case 'promptToTerminalMs':
      return session.timings.promptToTerminalMs;
    case 'processToListenMs':
      return null;
  }
}

// 【補足】single モードの指標集計。processToListenMs はプロセス単位で全体（all）を、
// それ以外はセッション番号別（session_1 = cold、session_2 = warm）のパーセンタイルを出す。
// 失敗したプロセスの値は null として除外される（nullablePercentiles）。
function buildSingleMetricSummary(
  runs: readonly FirstOutputProcessRunResult[],
  metric: FirstOutputMetricName,
): FirstOutputSingleMetricSummary {
  if (metric === 'processToListenMs') {
    return {
      all: nullablePercentiles(
        runs.map((run) =>
          isSuccessfulRun(run) ? run.processToListenMs : null,
        ),
      ),
      bySession: {},
    };
  }
  const bySession: Record<string, ReturnType<typeof nullablePercentiles>> = {};
  for (const ordinal of [1, 2] as const) {
    bySession[`session_${ordinal}`] = nullablePercentiles(
      runs.map((run) => {
        if (!isSuccessfulRun(run)) return null;
        const session = run.sessions.find(
          (candidate) => candidate.ordinal === ordinal,
        );
        return session ? sessionMetric(session, metric) : null;
      }),
    );
  }
  return {
    all: null,
    bySession,
  };
}

// 【補足】compare モードの指標集計。各ペアの candidate − control の差から、中央値・ブートストラップ
// 信頼区間・順序効果を算出し、improved / regressed / inconclusive / invalid を判定する
// （pairedCandidateControlStats）。compare モードは 1 プロセス 1 セッションなので session_1 のみ。
// seedOffset で指標ごとに乱数シードをずらし、指標間でリサンプリングが相関しないようにする。
function buildPairedMetricSummary(
  pairs: readonly FirstOutputPairResult[],
  metric: FirstOutputMetricName,
  seedOffset: number,
): FirstOutputPairedMetricSummary {
  if (metric === 'processToListenMs') {
    return {
      all: pairedCandidateControlStats(
        pairs.map((pair) => ({
          order: pair.order,
          valid: pair.valid,
          controlMs: pair.control.processToListenMs,
          candidateMs: pair.candidate.processToListenMs,
        })),
        pairedOptions(seedOffset),
      ),
      bySession: {},
    };
  }

  const sessionStats = pairedCandidateControlStats(
    pairs.map((pair) => ({
      order: pair.order,
      valid: pair.valid,
      controlMs: metricForOrdinal(pair.control, 1, metric),
      candidateMs: metricForOrdinal(pair.candidate, 1, metric),
    })),
    pairedOptions(seedOffset),
  );
  return {
    all: null,
    bySession: { session_1: sessionStats },
  };
}

// 【補足】プロセス結果から、指定番号のセッションの指標値を取り出す（無ければ null）。
function metricForOrdinal(
  run: FirstOutputProcessRunResult,
  ordinal: number,
  metric: FirstOutputMetricName,
): number | null {
  const session = run.sessions.find(
    (candidate) => candidate.ordinal === ordinal,
  );
  return session ? sessionMetric(session, metric) : null;
}

// 【補足】対比較統計のオプション。materialThresholdMs は「実務上意味のある差」とみなす最小の差、
// orderSensitivityThresholdMs は AB/BA で結論が食い違うときに順序効果ありとみなす差。
function pairedOptions(seedOffset: number): {
  seed: number;
  bootstrapIterations: number;
  materialThresholdMs: number;
  orderSensitivityThresholdMs: number;
} {
  return {
    seed: BOOTSTRAP_SEED + seedOffset,
    bootstrapIterations: DEFAULT_BOOTSTRAP_ITERATIONS,
    materialThresholdMs: DEFAULT_MATERIAL_THRESHOLD_MS,
    orderSensitivityThresholdMs: DEFAULT_ORDER_SENSITIVITY_THRESHOLD_MS,
  };
}

// 【補足】全モード共通の成果物フィールド（バージョン、取得時刻、git コミット、ホスト情報）。
// CPU 数やロードアベレージも記録し、計測時にホストが混雑していなかったかを後から確認できるようにする。
// `Pick<T, K>` は型 T からプロパティ K だけを抜き出したユーティリティ型。
function commonArtifactFields(): Pick<
  FirstOutputBenchmarkArtifactV2,
  'version' | 'benchmark' | 'capturedAt' | 'harnessGitCommit' | 'platform'
> {
  const cpus = os.cpus();
  const loadAverage = os.loadavg() as [number, number, number];
  return {
    version: FIRST_OUTPUT_BENCHMARK_VERSION,
    benchmark: 'daemon-first-output',
    capturedAt: new Date().toISOString(),
    harnessGitCommit: gitHead(),
    platform: {
      os: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? 'unknown',
      logicalCpuCount: cpus.length,
      availableCpuCount: os.availableParallelism(),
      totalMemoryBytes: os.totalmem(),
      loadAverage,
    },
  };
}

// 【補足】成果物に記録する共通の計測条件（シード、プロバイダー遅延、dwell、プロンプト形状、各タイムアウト）。
function commonConfig(postSessionDwellMs: number): {
  seed: number;
  providerDelayMs: number;
  providerConnection: 'close-per-response';
  postSessionDwellMs: number;
  promptShape: string;
  expectedAnswer: string;
  maxBufferedEvents: number;
  providerRequestsPerSession: number;
  timeoutsMs: Record<string, number>;
} {
  return {
    seed: BOOTSTRAP_SEED,
    providerDelayMs: PROVIDER_DELAY_MS,
    providerConnection: 'close-per-response',
    postSessionDwellMs,
    promptShape:
      `Unique fixed-width ${PROMPT_LENGTH}-character prompt with a ` +
      'zero-padded per-session marker',
    expectedAnswer: EXPECTED_ANSWER,
    maxBufferedEvents: DEFAULT_FIRST_OUTPUT_EVENT_BUFFER_LIMIT,
    providerRequestsPerSession: 1,
    timeoutsMs: {
      daemonBoot: BOOT_TIMEOUT_MS,
      sdkFetch: SDK_FETCH_TIMEOUT_MS,
      promptTurn: TURN_TIMEOUT_MS,
      streamShutdown: PROCESS_EXIT_TIMEOUT_MS,
      providerShutdown: PROCESS_EXIT_TIMEOUT_MS,
      processExit: PROCESS_EXIT_TIMEOUT_MS,
      descendantExit: DESCENDANT_EXIT_TIMEOUT_MS,
      emergencyCleanup: EMERGENCY_CLEANUP_TIMEOUT_MS,
      outerTest: BENCHMARK_TEST_TIMEOUT_MS,
    },
  };
}

// 【補足】成果物に記録するバリアント（バンドル）の識別情報とコンパイルキャッシュの方針。
function variantDescriptor(bundle: ResolvedBundle): {
  cliPath: string;
  realpath: string;
  sha256: string;
  compileCache: {
    policy: 'fixed-private-per-variant-warmed';
    directory: string;
  };
} {
  return {
    cliPath: bundle.configuredPath,
    realpath: bundle.realPath,
    sha256: bundle.sha256,
    compileCache: {
      policy: 'fixed-private-per-variant-warmed',
      directory: bundle.compileCacheDir,
    },
  };
}

// 【補足】single モードの成果物を組み立てる。
// 1. 全指標をセッション別に集計する
// 2. ウォームアップ・計測が全件そろって全件成功したか（complete）を判定する
// 3. 「プロバイダー準備のプロトタイプ（試作）を作る価値があるか」のゲートを評価する
//    （evaluateSingleBundlePrototypeGate）。cold − warm の「プロンプト → プロバイダー到着」時間の差について、
//    ブートストラップ 95% 信頼区間の下限が 25ms 以上、または cold の最初の出力 P50 の 10% 以上なら通過
// 4. outcome は invalid（不完全）/ prototype_allowed（ゲート通過）/ stop（改善余地が小さい）のいずれか
// single モードは 1 つのバンドルの現状を測るだけで、最適化の効果を主張するものではない。
function buildSingleArtifact(
  config: SingleBenchmarkConfig,
  raw: Awaited<ReturnType<typeof runSingleSamples>>,
): FirstOutputBenchmarkArtifactV2 {
  const warmupRuns = raw.warmups.map((sample, index) =>
    toProcessRun(sample, index + 1, null),
  );
  const runs = raw.measured.map((sample, index) =>
    toProcessRun(sample, index + 1, null),
  );
  const metrics: Partial<
    Record<FirstOutputMetricName, FirstOutputSingleMetricSummary>
  > = {};
  for (const metric of METRICS) {
    metrics[metric] = buildSingleMetricSummary(runs, metric);
  }
  const successfulRuns = runs.filter(isSuccessfulRun).length;
  const measuredComplete = runs.length === SINGLE_MEASURED;
  const measuredValid = measuredComplete && successfulRuns === SINGLE_MEASURED;
  const warmupsComplete = warmupRuns.length === SINGLE_WARMUPS;
  const validWarmups = warmupRuns.filter(isSuccessfulRun).length;
  const warmupsValid = warmupsComplete && validWarmups === SINGLE_WARMUPS;
  const coldProviderP50 =
    metrics['promptToProviderRequestArrivalMs']?.bySession['session_1']
      ?.distribution?.p50 ?? null;
  const warmProviderP50 =
    metrics['promptToProviderRequestArrivalMs']?.bySession['session_2']
      ?.distribution?.p50 ?? null;
  const coldFirstOutputP50 =
    metrics['promptToFirstModelOutputMs']?.bySession['session_1']?.distribution
      ?.p50 ?? null;
  const complete = warmupsValid && measuredValid;
  const gate = evaluateSingleBundlePrototypeGate({
    complete,
    coldWarmPairedDeltasMs: coldWarmProviderDeltas(runs),
    seed: BOOTSTRAP_SEED,
    coldPromptToProviderRequestP50Ms: coldProviderP50,
    warmPromptToProviderRequestP50Ms: warmProviderP50,
    coldPromptToFirstModelOutputP50Ms: coldFirstOutputP50,
  });
  const providerDeltaMs = gate.providerDeltaMs;
  const gatePassed = gate.passed;
  const outcome = !complete
    ? 'invalid'
    : gatePassed
      ? 'prototype_allowed'
      : 'stop';
  return {
    ...commonArtifactFields(),
    mode: 'single',
    config: {
      ...commonConfig(0),
      warmupRuns: SINGLE_WARMUPS,
      measuredRuns: SINGLE_MEASURED,
      variant: variantDescriptor(config.bundle),
    },
    warmupRuns,
    runs,
    summary: {
      expectedRuns: SINGLE_MEASURED,
      successfulRuns,
      failedRuns: runs.length - successfulRuns,
      failuresByCode: countRunFailures([...warmupRuns, ...runs]),
      metrics,
      decision: {
        outcome,
        reasons: [
          measuredComplete
            ? `All ${SINGLE_MEASURED} measured processes ran.`
            : `Only ${runs.length}/${SINGLE_MEASURED} measured processes ran before the first invalid process stopped sampling.`,
          measuredValid
            ? `Paired cold-minus-warm Provider-arrival median: ${
                gate.pairedMedianDeltaMs === null
                  ? 'n/a'
                  : `${gate.pairedMedianDeltaMs.toFixed(1)}ms`
              }, 95% CI ${
                gate.bootstrapMedianCi95 === null
                  ? 'n/a'
                  : `[${gate.bootstrapMedianCi95.lowMs.toFixed(1)}, ${gate.bootstrapMedianCi95.highMs.toFixed(1)}]`
              }.`
            : `Only ${successfulRuns}/${SINGLE_MEASURED} measured processes were valid.`,
          warmupsComplete
            ? `Both compile-cache warmup processes ran.`
            : `Only ${warmupRuns.length}/${SINGLE_WARMUPS} compile-cache warmup processes ran before the first invalid process stopped sampling.`,
          warmupsValid
            ? 'Both compile-cache warmup processes were valid.'
            : `Only ${validWarmups}/${SINGLE_WARMUPS} compile-cache warmup processes were valid.`,
          gatePassed
            ? 'The baseline permits a separate Provider-preparation prototype.'
            : 'The baseline does not permit production Provider-preparation changes.',
          'Single-bundle measurements do not claim an optimization.',
        ],
        gate: {
          coldPromptToProviderRequestP50Ms: coldProviderP50,
          warmPromptToProviderRequestP50Ms: warmProviderP50,
          providerDeltaMs,
          pairedMedianDeltaMs: gate.pairedMedianDeltaMs,
          bootstrapMedianCi95: gate.bootstrapMedianCi95,
          coldPromptToFirstModelOutputP50Ms: coldFirstOutputP50,
          absoluteThresholdMs: gate.absoluteThresholdMs,
          relativeThresholdRatio: gate.relativeThresholdRatio,
          passed: gatePassed,
        },
      },
    },
  };
}

// 【補足】compare モードの成果物を組み立てる。判定の主指標は session 1 の
// processToFirstModelOutputMs（プロセス起動 → 最初のモデル出力）。
// - ウォームアップ・計測ペアがすべて有効なら主指標の判定（improved / regressed / inconclusive）を採用
// - 計測ペア数 10（dwell 500ms）は診断専用なので、有効でも常に inconclusive
// - それ以外は invalid
// 理由（reasons）には、判定の根拠と、この成果物が評価していない範囲を明記する。
function buildPairedArtifact(
  config: CompareBenchmarkConfig,
  raw: Awaited<ReturnType<typeof runComparisonPairs>>,
): FirstOutputBenchmarkArtifactV2 {
  const warmups = raw.warmups.map((pair, index) =>
    toPairResult(pair, index + 1),
  );
  const pairs = raw.measured.map((pair, index) =>
    toPairResult(pair, index + 1),
  );
  const metrics: Partial<
    Record<FirstOutputMetricName, FirstOutputPairedMetricSummary>
  > = {};
  for (const [index, metric] of METRICS.entries()) {
    metrics[metric] = buildPairedMetricSummary(pairs, metric, index * 10);
  }
  const primary =
    metrics['processToFirstModelOutputMs']?.bySession['session_1'];
  if (!primary) {
    throw new Error('Primary paired metric summary was not produced.');
  }
  const validPairs = pairs.filter((pair) => pair.valid).length;
  const measuredComplete = pairs.length === config.measuredPairs;
  const measuredValid = measuredComplete && validPairs === config.measuredPairs;
  const warmupsValid =
    warmups.length === COMPARE_WARMUP_PAIRS &&
    warmups.every((pair) => pair.valid);
  const diagnosticOnly = config.measuredPairs === 10;
  const comparisonOutcome =
    measuredValid && warmupsValid
      ? diagnosticOnly
        ? 'inconclusive'
        : primary.decision
      : 'invalid';
  return {
    ...commonArtifactFields(),
    mode: 'paired',
    config: {
      ...commonConfig(config.postSessionDwellMs),
      warmupPairs: COMPARE_WARMUP_PAIRS,
      measuredPairs: config.measuredPairs,
      bootstrapIterations: DEFAULT_BOOTSTRAP_ITERATIONS,
      materialThresholdMs: DEFAULT_MATERIAL_THRESHOLD_MS,
      orderSensitivityThresholdMs: DEFAULT_ORDER_SENSITIVITY_THRESHOLD_MS,
      variants: {
        control: variantDescriptor(config.control),
        candidate: variantDescriptor(config.candidate),
      },
    },
    warmups,
    pairs,
    summary: {
      expectedPairs: config.measuredPairs,
      validPairs,
      invalidPairs: pairs.length - validPairs,
      failuresByCode: countPairFailures([...warmups, ...pairs]),
      metrics,
      decision: {
        outcome: comparisonOutcome,
        scope: 'primary_metric_only',
        publicationGateEvaluated: false,
        primaryMetric: 'processToFirstModelOutputMs',
        primarySession: 1,
        reasons: [
          ...(diagnosticOnly
            ? [
                'The 10-pair 500ms scenario is diagnostic-only and cannot produce a decision-bearing outcome.',
              ]
            : []),
          primary.decisionReason,
          warmupsValid
            ? 'Both compile-cache warmup pairs were valid.'
            : 'At least one compile-cache warmup pair failed.',
          measuredComplete
            ? `All ${config.measuredPairs} measured pairs ran.`
            : `Only ${pairs.length}/${config.measuredPairs} measured pairs ran before the first invalid pair stopped sampling.`,
          measuredValid
            ? `All ${config.measuredPairs} measured pairs were valid.`
            : `Only ${validPairs}/${config.measuredPairs} measured pairs were valid.`,
          `Session 1 median candidate-control delta: ${
            primary.medianDeltaMs === null
              ? 'n/a'
              : `${primary.medianDeltaMs.toFixed(1)}ms`
          }.`,
          'Each comparison arm measures one cold thread session.',
          'This artifact does not evaluate cross-scenario, resource, or publication gates.',
        ],
      },
    },
  };
}

// 【補足】成功した各プロセスについて「cold − warm」の差（プロンプト → プロバイダー到着）を集める。
// 同じプロセス内の 2 セッションを対にすることで、プロセス間のばらつきを打ち消す（対応のある比較）。
function coldWarmProviderDeltas(
  runs: readonly FirstOutputProcessRunResult[],
): number[] {
  const deltas: number[] = [];
  for (const run of runs.filter(isSuccessfulRun)) {
    const coldMs = metricForOrdinal(run, 1, 'promptToProviderRequestArrivalMs');
    const warmMs = metricForOrdinal(run, 2, 'promptToProviderRequestArrivalMs');
    if (coldMs !== null && warmMs !== null) deltas.push(coldMs - warmMs);
  }
  return deltas;
}

// 【補足】single モード（2 セッション）前提での成功判定。
function isSuccessfulRun(run: FirstOutputProcessRunResult): boolean {
  return isSuccessfulProcessSample(run, SINGLE_SESSIONS_PER_PROCESS);
}

// 【補足】失敗コードごとの件数を数える（本体の失敗と後始末の失敗の両方）。
function countRunFailures(
  runs: readonly FirstOutputProcessRunResult[],
): Partial<Record<FirstOutputFailureCode, number>> {
  const counts: Partial<Record<FirstOutputFailureCode, number>> = {};
  for (const run of runs) {
    for (const failure of [run.failure, run.cleanup.failure]) {
      if (!failure) continue;
      counts[failure.code] = (counts[failure.code] ?? 0) + 1;
    }
  }
  return counts;
}

function countPairFailures(
  pairs: readonly FirstOutputPairResult[],
): Partial<Record<FirstOutputFailureCode, number>> {
  return countRunFailures(
    pairs.flatMap((pair) => [pair.control, pair.candidate]),
  );
}

// 【補足】設定エラーなどで計測自体ができなかったときの成果物。要求されたモードを環境変数から推定し、
// 失敗理由とともに outcome=invalid として記録する（失敗時も成果物を残して原因を追えるようにする）。
function buildFatalArtifact(
  failure: FirstOutputFailure,
): FirstOutputBenchmarkArtifactV2 {
  const hasSingle = Boolean(process.env['BENCHMARK_CLI_PATH']?.trim());
  const hasPaired = Boolean(
    process.env['BENCHMARK_CONTROL_CLI_PATH']?.trim() ||
      process.env['BENCHMARK_CANDIDATE_CLI_PATH']?.trim(),
  );
  return {
    ...commonArtifactFields(),
    mode: 'failed',
    config: {
      requestedMode:
        hasSingle === hasPaired ? 'unknown' : hasSingle ? 'single' : 'paired',
    },
    failure,
    summary: {
      failuresByCode: { [failure.code]: 1 },
      decision: {
        outcome: 'invalid',
        reasons: [failure.message],
      },
    },
  };
}

// 【補足】ハーネスのある作業ツリーの HEAD コミットを取得する（取得できなければ null）。
// _daemon-harness.ts にも同名の関数があるが、こちらはこのファイル専用のローカル実装。
function gitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// 【補足】緊急後始末（afterAll から呼ばれる）。登録簿に残っているプロセスグループを停止し、
// フェイクプロバイダーを閉じる。そこまで全部成功した場合に限り一時ディレクトリと
// コンパイルキャッシュを削除する（プロセスが残っている可能性があるのに削除しないため）。
// 1 件でも失敗があれば AggregateError（複数の例外をまとめる組み込み例外）で報告する。
async function cleanupActiveResources(): Promise<void> {
  const failures: unknown[] = [];
  for (const processGroup of [...activeProcessGroups]) {
    try {
      await terminateTrackedProcessGroup(processGroup);
      activeProcessGroups.delete(processGroup);
      for (const daemon of activeDaemons) {
        if (daemon.processGroup === processGroup) {
          activeDaemons.delete(daemon);
        }
      }
    } catch (error) {
      failures.push(error);
    }
  }
  for (const fakeProvider of [...activeFakeProviders]) {
    try {
      await withTimeout(
        fakeProvider.close(),
        PROCESS_EXIT_TIMEOUT_MS,
        'Fake Provider emergency shutdown',
      );
      activeFakeProviders.delete(fakeProvider);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) {
    for (const tempDir of [...activeTempDirs]) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
        activeTempDirs.delete(tempDir);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const cacheDir of [...activeCompileCacheDirs]) {
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
        activeCompileCacheDirs.delete(cacheDir);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'One or more benchmark-owned resources survived emergency cleanup.',
    );
  }
}

// 【補足】テスト本体（1 件のみ）。設定を読み、モードに応じて計測と成果物の組み立てを行う。
// 例外が出ても finally で成果物（失敗時は buildFatalArtifact）を必ず書き出してから、
// 例外を再送出する。成果物の outcome が invalid の場合もテスト失敗にする。
// 設定解決前の例外は invalid_configuration、解決後は harness_error として分類する。
(SKIP ? describe.skip : describe).sequential(
  'daemon first-output benchmark (opt-in, POSIX-only)',
  { retry: 0 },
  () => {
    afterAll(cleanupActiveResources, EMERGENCY_CLEANUP_TIMEOUT_MS);

    it(
      'records a single baseline or balanced paired comparison',
      async () => {
        let artifact: FirstOutputBenchmarkArtifactV2 | undefined;
        let runError: unknown;
        let configResolved = false;
        try {
          const config = readBenchmarkConfig();
          configResolved = true;
          artifact =
            config.mode === 'single'
              ? buildSingleArtifact(config, await runSingleSamples(config))
              : buildPairedArtifact(config, await runComparisonPairs(config));
        } catch (error) {
          runError = error;
          artifact = buildFatalArtifact(
            firstOutputFailure(
              error,
              configResolved ? 'harness_error' : 'invalid_configuration',
            ),
          );
        } finally {
          if (artifact) {
            writeSnapshotArtifacts(
              OUTPUT_DIR,
              'daemon-first-output-benchmark-v2',
              artifact,
              renderFirstOutputBenchmarkMarkdown(artifact),
              'first-output-benchmark',
            );
          }
        }

        if (runError !== undefined) throw runError;
        if (
          artifact.mode === 'failed' ||
          artifact.summary.decision.outcome === 'invalid'
        ) {
          throw new Error(
            'First-output benchmark produced an invalid artifact.',
          );
        }
      },
      BENCHMARK_TEST_TIMEOUT_MS,
    );
  },
);
