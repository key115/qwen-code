/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight startup performance profiler.
 *
 * Activated by setting QWEN_CODE_PROFILE_STARTUP=1. When enabled, collects
 * high-resolution timestamps at key phases of CLI startup and writes a JSON
 * report to ~/.qwen/startup-perf/ on finalization.
 *
 * Usage (already wired in index.ts / llm.tsx):
 *   initStartupProfiler()        — call once at process start to record T0
 *   profileCheckpoint('name')    — call at each phase boundary (sequential)
 *   recordStartupEvent('name', attrs?) — record a discrete event (multi-fire allowed)
 *   finalizeStartupProfile(id)   — call after last checkpoint to write report
 *
 * By default profiles inside the sandbox child process to avoid duplicate
 * reports. `qwen serve` has no sandbox child, so it is profiled directly.
 * Set QWEN_CODE_PROFILE_STARTUP_OUTER=1 to also profile the outer
 * (pre-sandbox) process for non-serve runs; outer reports are written with an
 * `outer-` filename prefix to keep them separate from sandbox-child reports.
 *
 * Zero overhead when disabled (single env var check).
 *
 * 日本語
 * 起動時の性能を測る軽量プロファイラー。
 * QWEN_CODE_PROFILE_STARTUP=1 で有効にする。起動時の主な段階で高精度のタイムスタンプを
 * 取得し、確定時に ~/.qwen/startup-perf/ へ JSON レポートを書き込む。
 * index.ts と llm.tsx には次のように組み込み済み。
 *   initStartupProfiler()        — プロセス起動時に 1 回呼び、T0 を記録する
 *   profileCheckpoint('name')    — 各段階の境界で順番に呼ぶ
 *   recordStartupEvent('name', attrs?) — 個別のイベントを記録する。同じイベントを複数回記録できる
 *   finalizeStartupProfile(id)   — 最後のチェックポイントの後に呼び、レポートを書き込む
 * 重複レポートを避けるため、既定ではサンドボックスの子プロセス内で計測する。
 * `qwen serve` にはサンドボックスの子がいないので、現在のプロセスで計測する。
 * QWEN_CODE_PROFILE_STARTUP_OUTER=1 を設定すると、それ以外の実行でも
 * サンドボックスの外側のプロセスを追加で計測する。外側のレポートにはファイル名に
 * `outer-` を付け、子プロセスのレポートと区別する。
 * 無効時は環境変数を 1 回確認するだけ。
 */
// 【補足】このファイルの役割（上の説明の補足）: 起動時間の計測結果をモジュールスコープの変数（シングルトン状態）に溜め、
// finalizeStartupProfile() で JSON レポートとして書き出す。
// 主な呼び出し元: packages/cli/src/cli.ts（initStartupProfiler）、packages/cli/src/llm.tsx（チェックポイント・イベント）、
// packages/cli/src/ui/AppContainer.tsx / packages/cli/src/nonInteractive/session.ts /
// packages/cli/src/serve/run-qwen-serve.ts（finalizeStartupProfile）、packages/cli/src/startup/startup-prefetch.ts（イベント）。
// 【注意: 実装との差異】上の英語説明は「index.ts / llm.tsx に組み込み済み」とあるが、initStartupProfiler() を
// 呼んでいるのは packages/cli/src/cli.ts（packages/cli/index.ts から動的 import される）である。
// performance.now() は高精度の単調増加タイマー（ms、小数あり）で、Java の System.nanoTime() に相当する。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

import type { StartupEventAttrs } from '@qwen-code/qwen-code-core';
import { isServeFastPathArgv } from './serve-fast-path-argv.js';

// 【補足】Checkpoint は profileCheckpoint() で記録する内部データ（絶対時刻）。StartupPhase は
// レポート用に「開始時刻・所要時間（T0 基準の ms）」へ変換したもの。StartupEvent は回数制限のない個別イベント。
interface Checkpoint {
  name: string;
  timestamp: number;
  heapUsedMb?: number;
}

export interface StartupPhase {
  name: string;
  startMs: number;
  durationMs: number;
  heapUsedMb?: number;
}

export interface StartupEvent {
  name: string;
  tMs: number;
  heapUsedMb?: number;
  attrs?: StartupEventAttrs;
}

/**
 * Derived phase summary, keyed by phase name. Values are absolute ms from T0.
 * Mirrors the spirit of Claude Code's PHASE_DEFINITIONS for nightly CI thresholds.
 * Only phases for which the underlying checkpoint/event was recorded appear.
 *
 * 日本語
 * 派生フェーズの要約。キーはフェーズ名で、時刻は T0 からの経過ミリ秒。
 * 夜間 CI のしきい値に使う Claude Code の PHASE_DEFINITIONS と同じ考え方。
 * 元になるチェックポイントやイベントを記録できたフェーズだけが現れる。
 */
export type DerivedPhases = Partial<{
  /** Time from process start to T0 (covers V8 module-eval). （プロセス起動から T0 までの時間。V8 のモジュール評価を含む。） */
  module_load: number;
  /** T0 → after_load_settings. （T0 から設定読み込み完了まで。） */
  settings_time: number;
  /** after_load_settings → after_load_cli_config. （設定読み込み完了から CLI 設定の構築完了まで。） */
  config_time: number;
  /** after_load_cli_config → after_initialize_app. （CLI 設定の構築完了からアプリ初期化完了まで。） */
  init_time: number;
  /** T0 → before_render. （T0 から UI 描画開始直前まで。） */
  pre_render: number;
  /** T0 → first_paint. （T0 から最初の画面描画まで。） */
  to_first_paint: number;
  /** T0 → input_enabled. (Real TTI.) （T0 から input_enabled まで。実際に操作できるようになるまでの時間（TTI）。） */
  to_input_enabled: number;
  /** Duration of `config.initialize()` (interactive only). （`config.initialize()` の所要時間。対話モードのみ。） */
  config_initialize_dur: number;
  /** T0 → mcp_first_tool_registered. （T0 から最初の MCP ツール登録まで。） */
  mcp_first_tool: number;
  /** T0 → mcp_all_servers_settled. （T0 からすべての MCP サーバーの接続処理が決着するまで。） */
  mcp_all_settled: number;
  /** mcp_first_tool_registered → gemini_tools_updated lag. （mcp_first_tool_registered から gemini_tools_updated までの遅延。） */
  gemini_tools_lag: number;
}>;

// 【補足】~/.qwen/startup-perf/*.json に書き出されるレポートの形。夜間 CI などでしきい値チェックに使う想定。
export interface StartupReport {
  timestamp: string;
  sessionId: string;
  /** Whether this run was an interactive UI startup. （今回の起動が対話 UI の起動だったかどうか。） */
  interactiveMode: boolean;
  /** True when the report was produced by the outer (pre-sandbox) process. （サンドボックスの外側にあるプロセスがレポートを生成した場合は true。） */
  outerProcess: boolean;
  /** Time from Node.js process start to T0 (initStartupProfiler call), covers module loading. （Node.js プロセスの起動から T0（initStartupProfiler 呼び出し）まで。モジュールの読み込みを含む。） */
  processUptimeAtT0Ms: number;
  totalMs: number;
  phases: StartupPhase[];
  events: StartupEvent[];
  /** True if the events list hit MAX_EVENTS and dropped some entries. （イベント一覧が MAX_EVENTS に達して一部を破棄した場合は true。） */
  eventsTruncated: boolean;
  derivedPhases: DerivedPhases;
  nodeVersion: string;
  platform: string;
  arch: string;
}

// 【補足】以下はプロファイラーの状態を保持するモジュールスコープ変数（プロセス内で 1 つだけ存在する。
// Java の static フィールド相当）。resetStartupProfiler() ですべて初期値に戻す。
// - enabled: 計測が有効か / finalized: レポート確定済みか（以降の記録を止める）
// - t0: 計測開始時刻（performance.now()）/ processUptimeAtT0Ms: プロセス起動から T0 までの経過時間
let enabled = false;
let captureHeap = false;
let outerProcess = false;
let interactiveMode = false;
let t0 = 0;
let processUptimeAtT0Ms = 0;
let checkpoints: Checkpoint[] = [];
let events: StartupEvent[] = [];
let eventsTruncated = false;
let finalized = false;

// Defense-in-depth cap on the events list. Under normal flow `finalized`
// stops new events shortly after `input_enabled`. This bound only matters in
// pathological paths where finalize is bypassed (e.g. crash before the mount
// effect runs while MCP still emits server-ready events).
//
// 日本語
// 二重の備えとしてイベント一覧の上限を設ける。通常は `input_enabled` の直後に
// `finalized` によって新しいイベントが止まるため、この上限が効くのは
// 確定処理を経由しない例外的な経路だけ。たとえばマウントのエフェクト前に
// クラッシュし、MCP がサーバー準備完了イベントを発行し続ける場合。
const MAX_EVENTS = 1024;

const HEAP_BYTES_TO_MB = 1 / (1024 * 1024);

// 【補足】ヒープ使用量を MB（小数第 2 位で丸め）で返す。ヒープ取得が無効なら undefined。
function snapshotHeapMb(): number | undefined {
  if (!captureHeap) return undefined;
  try {
    return (
      Math.round(process.memoryUsage().heapUsed * HEAP_BYTES_TO_MB * 100) / 100
    );
  } catch {
    return undefined;
  }
}

// 【補足】計測を開始する。有効になる条件:
// 1. QWEN_CODE_PROFILE_STARTUP=1 であること
// 2. かつ「サンドボックスの子プロセス内（SANDBOX 環境変数あり）」「QWEN_CODE_PROFILE_STARTUP_OUTER=1」
//    「`qwen serve` の起動」のいずれか
// 外側プロセスでの計測（outerProcess）は、サンドボックス外かつ serve でない場合。
export function initStartupProfiler(): void {
  // Reset any prior state so the function is idempotent.
  //
  // 日本語
  // 以前の状態をリセットし、何度呼んでも同じ結果になるようにする。
  resetStartupProfiler();

  if (process.env['QWEN_CODE_PROFILE_STARTUP'] !== '1') {
    return;
  }

  const inSandboxChild = !!process.env['SANDBOX'];
  const outerOptIn = process.env['QWEN_CODE_PROFILE_STARTUP_OUTER'] === '1';
  const serveCommand = isServeFastPathArgv(process.argv.slice(2));

  // Non-serve outer (pre-sandbox) collection requires an explicit opt-in to
  // avoid accidentally producing duplicate reports. Serve has no sandbox child,
  // so the primary startup flag should collect in the current process.
  //
  // 日本語
  // serve 以外では、意図せぬ二重レポートを避けるため、サンドボックスの外側での計測を明示的に有効にする必要がある。
  // serve にはサンドボックスの子プロセスがないため、
  // 通常の起動計測フラグで現在のプロセスを計測する。
  if (!inSandboxChild && !outerOptIn && !serveCommand) {
    return;
  }

  enabled = true;
  outerProcess = !inSandboxChild && !serveCommand;
  // Default to capturing heap snapshots at every checkpoint.
  // Disable with QWEN_CODE_PROFILE_STARTUP_NO_HEAP=1 when measuring the
  // Heisenberg overhead of the heap call itself.
  //
  // 日本語
  // 既定では、すべてのチェックポイントでヒープスナップショットを取る。
  // ヒープ情報の取得自体が測定結果に与える影響を調べるときは、
  // QWEN_CODE_PROFILE_STARTUP_NO_HEAP=1 で無効化する。
  captureHeap = process.env['QWEN_CODE_PROFILE_STARTUP_NO_HEAP'] !== '1';
  finalized = false;
  processUptimeAtT0Ms = Math.round(process.uptime() * 1000 * 100) / 100;
  t0 = performance.now();
  checkpoints = [];
  events = [];
}

// 【補足】起動の段階境界を記録する。有効かつ未確定のときだけ記録し、無効時はすぐ戻る（ゼロオーバーヘッドに近い）。
export function profileCheckpoint(name: string): void {
  if (!enabled || finalized) return;
  checkpoints.push({
    name,
    timestamp: performance.now(),
    heapUsedMb: snapshotHeapMb(),
  });
}

/**
 * Records a discrete startup event (allowed to fire multiple times).
 * Distinct from `profileCheckpoint` which is sequential and assumed unique.
 *
 * Once {@link finalizeStartupProfile} runs, further events are dropped to
 * keep memory bounded — long-running interactive sessions still call
 * `setTools()` (which emits `gemini_tools_updated`) for each MCP refresh.
 *
 * 日本語
 * 起動時の個別イベントを記録する。同じイベントが複数回発生してよい。
 * `profileCheckpoint` は連続した段階を表し、それぞれ一度だけという前提で扱う。
 * {@link finalizeStartupProfile} の実行後は、メモリ使用量を抑えるため、以降のイベントを捨てる。
 * 長時間の対話セッションでは、MCP の更新ごとに `setTools()` が引き続き呼ばれ、
 * `gemini_tools_updated` が発行されるため。
 */
export function recordStartupEvent(
  name: string,
  attrs?: StartupEventAttrs,
): void {
  if (!enabled || finalized) return;
  if (events.length >= MAX_EVENTS) {
    eventsTruncated = true;
    return;
  }
  events.push({
    name,
    tMs: Math.round((performance.now() - t0) * 100) / 100,
    heapUsedMb: snapshotHeapMb(),
    ...(attrs ? { attrs } : {}),
  });
}

/**
 * Marks this run as an interactive UI startup. Affects derived phases and
 * is recorded in the report for downstream filtering.
 *
 * 日本語
 * 今回の実行が対話 UI の起動であることを記録する。派生フェーズの計算に影響し、
 * 後続の処理がレポートを絞り込めるよう、レポートにも記録する。
 */
export function setInteractiveMode(value: boolean): void {
  if (!enabled) return;
  interactiveMode = value;
}

// 【補足】指定名の最初のチェックポイント / イベントの T0 からの経過 ms を探す小さなヘルパー（findEventMs も同様）。
function findCheckpointMs(name: string): number | undefined {
  for (const cp of checkpoints) {
    if (cp.name === name) {
      return Math.round((cp.timestamp - t0) * 100) / 100;
    }
  }
  return undefined;
}

function findEventMs(name: string): number | undefined {
  for (const ev of events) {
    if (ev.name === name) return ev.tMs;
  }
  return undefined;
}

// 【補足】記録済みのチェックポイント・イベントから DerivedPhases（各指標）を計算する。
// 片方の境界が欠けている指標はプロパティ自体を作らない（Partial 型なので省略可能）。
function computeDerivedPhases(): DerivedPhases {
  const out: DerivedPhases = {};
  out.module_load = processUptimeAtT0Ms;

  const afterSettings = findCheckpointMs('after_load_settings');
  if (afterSettings !== undefined) out.settings_time = afterSettings;

  const afterCfg = findCheckpointMs('after_load_cli_config');
  if (afterSettings !== undefined && afterCfg !== undefined) {
    out.config_time = Math.round((afterCfg - afterSettings) * 100) / 100;
  }

  const afterInit = findCheckpointMs('after_initialize_app');
  if (afterCfg !== undefined && afterInit !== undefined) {
    out.init_time = Math.round((afterInit - afterCfg) * 100) / 100;
  }

  const beforeRender = findCheckpointMs('before_render');
  if (beforeRender !== undefined) out.pre_render = beforeRender;

  const firstPaint = findCheckpointMs('first_paint');
  if (firstPaint !== undefined) out.to_first_paint = firstPaint;

  const inputEnabled = findCheckpointMs('input_enabled');
  if (inputEnabled !== undefined) out.to_input_enabled = inputEnabled;

  const ciStart = findCheckpointMs('config_initialize_start');
  const ciEnd = findCheckpointMs('config_initialize_end');
  if (ciStart !== undefined && ciEnd !== undefined) {
    out.config_initialize_dur = Math.round((ciEnd - ciStart) * 100) / 100;
  }

  const mcpFirst = findEventMs('mcp_first_tool_registered');
  if (mcpFirst !== undefined) out.mcp_first_tool = mcpFirst;

  const mcpSettled = findEventMs('mcp_all_servers_settled');
  if (mcpSettled !== undefined) out.mcp_all_settled = mcpSettled;

  // gemini_tools_lag = how long after the first MCP server finished
  // discover did the model actually receive an updated tool list. We must
  // pick the FIRST `gemini_tools_updated` event whose timestamp is >=
  // `mcp_first_tool_registered`, because earlier `setTools()` calls fire
  // from `LlmClient.initialize() -> startChat()` (built-in tools only)
  // and from `SkillTool` post-construction refresh — both happen BEFORE
  // MCP discovery starts under PR-A, so naively taking the first
  // `gemini_tools_updated` would give a misleading negative lag.
  //
  // 日本語
  // gemini_tools_lag は、最初の MCP サーバーのツール検出が終わってから、
  // モデルが更新済みのツール一覧を受け取るまでの時間。
  // タイムスタンプが `mcp_first_tool_registered` 以上の `gemini_tools_updated` のうち、
  // 最初のイベントを選ぶ必要がある。より早い `setTools()` 呼び出しは、
  // 組み込みツールだけを扱う `LlmClient.initialize() -> startChat()` や、
  // `SkillTool` の生成後の更新でも発生する。PR-A では、どちらも
  // MCP の検出開始前に発生するため、単に最初の
  // `gemini_tools_updated` を取ると、誤って負の遅延が得られる。
  if (mcpFirst !== undefined) {
    for (const ev of events) {
      if (ev.name === 'gemini_tools_updated' && ev.tMs >= mcpFirst) {
        out.gemini_tools_lag = Math.round((ev.tMs - mcpFirst) * 100) / 100;
        break;
      }
    }
  }

  return out;
}

// 【補足】現時点までの記録からレポートオブジェクトを作る（書き出しはしない）。何も記録が無ければ null。
// totalMs は最後のチェックポイントまで（チェックポイントが無ければ現在時刻まで）の時間。
// `checkpoints[...]!` の `!` は非 null アサーション。events は `[...events]` でコピーして外部からの変更を防ぐ。
export function getStartupReport(): StartupReport | null {
  if (!enabled || (checkpoints.length === 0 && events.length === 0)) {
    return null;
  }

  const phases: StartupPhase[] = [];
  let prev = t0;

  // Each phase's durationMs is the delta from the previous checkpoint (or T0
  // for the first one). Checkpoints are assumed to be recorded sequentially.
  //
  // 日本語
  // 各フェーズの durationMs は、前のチェックポイントからの差（最初のフェーズでは T0 からの差）。
  // チェックポイントは順番に記録されることを前提とする。
  for (const cp of checkpoints) {
    phases.push({
      name: cp.name,
      startMs: Math.round((prev - t0) * 100) / 100,
      durationMs: Math.round((cp.timestamp - prev) * 100) / 100,
      ...(cp.heapUsedMb !== undefined ? { heapUsedMb: cp.heapUsedMb } : {}),
    });
    prev = cp.timestamp;
  }

  const lastTimestamp =
    checkpoints.length > 0
      ? checkpoints[checkpoints.length - 1]!.timestamp
      : performance.now();

  return {
    timestamp: new Date().toISOString(),
    sessionId: 'unknown',
    interactiveMode,
    outerProcess,
    processUptimeAtT0Ms,
    totalMs: Math.round((lastTimestamp - t0) * 100) / 100,
    phases,
    events: [...events],
    eventsTruncated,
    derivedPhases: computeDerivedPhases(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
  };
}

// 【補足】計測を確定し、レポートを ~/.qwen/startup-perf/<outer-><時刻>-<sessionId>.json に同期書き込みする。
// 2 回目以降の呼び出しは無視される（finalized フラグ）。書き込みに失敗しても CLI は止めず、stderr に警告を出すだけ。
export function finalizeStartupProfile(sessionId?: string): void {
  if (!enabled || finalized) return;
  finalized = true;

  const report = getStartupReport();
  if (!report) return;

  if (sessionId) {
    report.sessionId = sessionId;
  }

  try {
    const dir = path.join(os.homedir(), '.qwen', 'startup-perf');
    fs.mkdirSync(dir, { recursive: true });

    const prefix = report.outerProcess ? 'outer-' : '';
    const filename = `${prefix}${report.timestamp.replace(/[:.]/g, '-')}-${report.sessionId}.json`;
    const filepath = path.join(dir, filename);
    fs.writeFileSync(filepath, JSON.stringify(report, null, 2), 'utf-8');
    process.stderr.write(`Startup profile written to: ${filepath}\n`);
  } catch {
    process.stderr.write('Warning: Failed to write startup profile report\n');
  }
}

// 【補足】すべての状態を初期化する。initStartupProfiler() の冒頭とテストから呼ばれる。
export function resetStartupProfiler(): void {
  enabled = false;
  captureHeap = false;
  outerProcess = false;
  interactiveMode = false;
  t0 = 0;
  processUptimeAtT0Ms = 0;
  checkpoints = [];
  events = [];
  eventsTruncated = false;
  finalized = false;
}

/**
 * Test-only: returns whether profiling is currently active. Used by the
 * cli to short-circuit the cross-package event sink registration.
 *
 * 日本語
 * テスト専用。現在、計測が有効かを返す。CLI はパッケージをまたぐイベントの受け手を
 * 登録する必要があるかどうかの早期判定に使う。
 *
 * 【注意: 実装との差異】「Test-only（テスト専用）」とあるが、実際には本番コードの
 * packages/cli/src/llm.tsx でも呼ばれ、無効時に core からのイベント受け手の登録を省くために使われている。
 */
export function isStartupProfilerEnabled(): boolean {
  return enabled;
}
