/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM の利用量（トークン数・リクエスト数・ツール呼び出し・スキル・変更行数など）を
// セッション単位で集計し、グローバルな `~/.qwen/usage_record.jsonl` に永続化・読み込み・集約するサービス。
// 主な処理は次の 4 系統:
//   1. 書き込み: persistSessionUsage()（packages/cli/src/utils/usage-persistence.ts から終了・/clear・
//      /resume・/branch・ACP セッション終了時に呼ばれる）
//   2. 削除前の救済: prepare/commitUsageBeforeTranscriptDeletion()（packages/core/src/services/sessionService.ts が
//      トランスクリプト（セッション JSONL）削除前に呼び、利用量が失われないよう記録を残す）
//   3. 読み込み: loadUsageHistory()（CLI の /stats、packages/cli/src/ui/utils/statsDataService.ts）と
//      loadUsageHistoryWithLive()（デーモンの利用量ダッシュボード、packages/core/src/services/usage-dashboard-service.ts）
//   4. 集約: aggregateUsage() で期間（today/week/month/all）ごとのレポートを作る
// 永続化されていないセッション（デーモン / Web Shell など）は、各セッションのトランスクリプト内の
// `ui_telemetry` レコードを再生（replay）して利用量を再構築する。同一セッションの重複計上を避けるため、
// 「累積スナップショット」「実行単位（runScoped）」「トランスクリプト再構築（transcriptRebuild）」
// 「補完分（transcriptSupplement）」という出自（provenance）の違いを区別して重複排除する点が最も複雑な部分。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Storage } from '../config/storage.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  getRequestExecutionIds,
  getSuccessfulRequestExecutionIds,
  UiTelemetryService,
} from '../telemetry/uiTelemetry.js';
import type { SessionMetrics } from '../telemetry/uiTelemetry.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import type { ChatRecord } from './chatRecordingService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import {
  extractJsonStringField,
  unescapeJsonString,
} from '../utils/sessionStorageUtils.js';
import { isLifecycleUiTelemetryEvent } from '../utils/transcript-records.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/**
 * Trailing window used by {@link loadUsageHistoryWithLive} when merging
 * non-persisted (daemon / Web Shell / in-progress) sessions into the history.
 *
 * Sized to cover the largest summary/daily range the usage-dashboard exposes
 * (month = 30 days) plus margin, so the hero totals, breakdown tiles, and the
 * per-day line/bar charts are exact. Crucially it is NOT sized for the full
 * heatmap span (~12 months): persisted `usage_record.jsonl` records of any age
 * are always unioned in, so the heatmap keeps its full history, but a *never-
 * persisted* daemon session older than this window is not replayed — that cell
 * undercounts slightly. That cosmetic gap is a deliberate trade for load
 * latency: replaying a full year of transcripts costs ~13s here vs. ~1.7s for
 * this window (heavy Web Shell users accumulate thousands of unpersisted
 * transcripts). Widen only alongside a cheaper scan.
 *
 * 日本語
 * {@link loadUsageHistoryWithLive} が、永続化されていない（デーモン / Web Shell / 実行中の）
 * セッションを履歴へマージするときに使う「直近 N 日」の窓（trailing window）。
 *
 * 利用量ダッシュボードが提供する最大の集計/日次範囲（month = 30 日）に余裕を足した大きさにしてあり、
 * ヒーロー合計値・内訳タイル・日別の折れ線/棒グラフが正確になる。重要なのは、ヒートマップ全体の期間
 * （約 12 か月）に合わせたサイズでは「ない」こと: 永続化済みの `usage_record.jsonl` のレコードは
 * 古さに関係なく常に結合（union）されるのでヒートマップは全履歴を保つが、この窓より古い
 * 「一度も永続化されていない」デーモンセッションは再生されず、そのセルはわずかに少なく数えられる。
 * この見た目上の欠落は読み込み遅延とのトレードオフとして意図的に受け入れている:
 * 1 年分のトランスクリプト再生は約 13 秒かかるのに対し、この窓なら約 1.7 秒で済む
 * （Web Shell のヘビーユーザーは未永続化のトランスクリプトが数千件たまる）。
 * 窓を広げるのは、より安価なスキャン手段と併せてのみにすること。
 */
const LIVE_REBUILD_WINDOW_DAYS = 35;
/**
 * Bounded concurrency for the transcript replay scan. Overlaps the disk reads
 * of independent transcripts on a cold cache; the per-file summaries are still
 * deduped in directory order afterwards, so the result is order-identical to a
 * sequential scan.
 *
 * 日本語
 * トランスクリプト再生スキャンの同時実行数の上限。キャッシュが冷えた状態で、独立した
 * トランスクリプトのディスク読み込みを重ね合わせる。ファイルごとの要約は後でディレクトリ順に
 * 重複排除されるので、結果は逐次スキャンと同じ順序になる。
 * 【補足】rebuildFromSessionJsonl() の Phase 2 で、この数だけ worker（async 関数）を Promise.all で
 * 並べて共有カーソルからファイルを取り合う。Node.js はシングルスレッドなので `cursor++` に競合はない。
 */
const REBUILD_CONCURRENCY = 8;

// 【補足】usage_record.jsonl の 1 行に対応するレコード型。1 セッション（または 1 実行）分の利用量を表す。
// Java でいう DTO に近いが、TypeScript の interface は実行時には存在しない（型チェック専用）。
// `version: 1` はリテラル型で、値が 1 以外なら型エラーになる。
// `?` 付きのフィールドは古いバージョンで書かれたレコードには存在しない可能性がある（後方互換）。
export interface UsageSummaryRecord {
  version: 1;
  sessionId: string;
  timestamp: number;
  startTime: number;
  project: string;
  durationMs: number;
  totalLatencyMs?: number;
  models: Record<
    string,
    {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      thoughtsTokens: number;
      totalTokens: number;
      totalLatencyMs?: number;
      /** Failed attempts, which the successful-response ledger does not contain. （失敗した試行回数。成功応答の台帳（ledger）には含まれない） */
      errors?: number;
      errorLatencyMs?: number;
    }
  >;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<
      string,
      { count: number; success: number; fail: number; totalDurationMs?: number }
    >;
  };
  files: {
    linesAdded: number;
    linesRemoved: number;
  };
  /** Optional — older records (written before skills were tracked) omit it. （任意項目。スキル追跡導入前に書かれた古いレコードには存在しない） */
  skills?: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<string, { count: number; success: number; fail: number }>;
  };
  /**
   * True when the counters cover only the run that wrote them, so two records
   * under one sessionId with disjoint windows are additive. Absent on records
   * written before run-scoped persistence, and on records reconstructed from a
   * whole transcript: those carry cumulative counters, making several records
   * under one id copies of the same spend rather than separate runs.
   *
   * 日本語
   * カウンターがそれを書いた「その実行（run）」だけを対象にしている場合に true。このとき、同じ
   * sessionId で時間窓が重ならない 2 つのレコードは足し算できる。実行単位の永続化導入前に書かれた
   * レコードや、トランスクリプト全体から再構築したレコードには存在しない: それらは累積カウンターを
   * 持つため、同じ id の複数レコードは別々の実行ではなく同じ消費量のコピーである。
   */
  runScoped?: boolean;
  /** True when built from a transcript's event-time telemetry records. （トランスクリプト内のイベント時刻付きテレメトリーレコードから構築した場合に true） */
  transcriptRebuild?: boolean;
  /** Locally unique requests behind these counters; absent on older records. （このカウンターの元になった、ローカルで一意なリクエスト ID 群。古いレコードには無い） */
  requestExecutionIds?: string[];
  /** Successful responses only; failed requests have no token-ledger row. （成功応答のみ。失敗リクエストにはトークン台帳の行が無い） */
  successfulRequestExecutionIds?: string[];
  /** Ephemeral identified activity after known runs, not a fresh run write. （既知の実行の後に識別された一時的な活動分。新しい実行の書き込みではない） */
  transcriptSupplement?: boolean;
}

// 【補足】トランスクリプト削除前の救済処理を「準備（読み取りのみ）」と「確定（書き込み）」の 2 段階に
// 分けるための受け渡し用の型。sessionService.ts が prepare → 削除 → commit の順に使う。
export interface PreparedUsageBeforeTranscriptDeletion {
  usagePath: string;
  record: UsageSummaryRecord;
}

// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実行時の値はただの文字列。
export type TimeRange = 'today' | 'week' | 'month' | 'all';

// 【補足】aggregateUsage() の戻り値。期間内の全レコードを合算した集計結果で、/stats 画面や
// 利用量ダッシュボードの表示データになる。
export interface AggregatedReport {
  timeRange: TimeRange;
  periodStart: Date;
  periodEnd: Date;
  sessionCount: number;
  totalDurationMs: number;
  totalLatencyMs: number;
  totalRequests: number;
  models: Record<
    string,
    {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      thoughtsTokens: number;
      totalTokens: number;
      totalLatencyMs: number;
    }
  >;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    topTools: Array<{
      name: string;
      count: number;
      success: number;
      fail: number;
      totalDurationMs: number;
    }>;
  };
  files: {
    linesAdded: number;
    linesRemoved: number;
  };
  skills: {
    totalCalls: number;
    topSkills: Array<{
      name: string;
      count: number;
      success: number;
      fail: number;
    }>;
  };
  projects: Array<{
    path: string;
    sessionCount: number;
    totalDurationMs: number;
    totalTokens: number;
  }>;
}

// 【補足】永続化先のパス（通常 `~/.qwen/usage_record.jsonl`）。全プロジェクト共通の 1 ファイルで、
// 1 行 1 JSON（JSONL）の追記専用ログとして使う。
function getUsageHistoryPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'usage_record.jsonl');
}

// 【補足】この実行で記録に値する活動（API リクエストかスキル呼び出し）があったかを判定する。
// 何もしていないセッションで空レコードを書かないためのガード。
// packages/cli/src/utils/usage-persistence.ts や StatsDialog.tsx から呼ばれる。
export function hasRunActivity(metrics: SessionMetrics): boolean {
  return (
    Object.values(metrics.models).some((m) => m.api.totalRequests > 0) ||
    (metrics.skills?.totalCalls ?? 0) > 0
  );
}

// 【補足】メトリクスを「実行単位（runScoped: true）」のレコードに変換する。スプレッド構文 `...` で
// metricsToUsageRecord() の結果をコピーし、runScoped を追加している（Java のビルダーでの上書きに近い）。
export function metricsToRunUsageRecord(
  sessionId: string,
  project: string,
  startTime: number,
  endTime: number,
  metrics: SessionMetrics,
): UsageSummaryRecord {
  return {
    ...metricsToUsageRecord(sessionId, project, startTime, endTime, metrics),
    runScoped: true,
  };
}

// 【補足】現在の実行の利用量を usage_record.jsonl に 1 行同期追記する。
// packages/cli/src/utils/usage-persistence.ts の persistLiveUsage()（終了時の persistRunUsageOnExit()、
// /resume・/branch 時の flushRunUsageOnSessionSwap()）と persistSessionUsageOnClose()（/clear の
// clearCommand.ts、ACP の acpAgent.ts）経由で呼ばれる。同期書き込み（writeLineSync）なのはプロセス終了直前でも確実に書き切るため【推測】。
export function persistSessionUsage(params: {
  sessionId: string;
  startTime: Date;
  endTime: Date;
  project: string;
  metrics: SessionMetrics;
}): void {
  const { sessionId, startTime, endTime, project, metrics } = params;
  const record = metricsToRunUsageRecord(
    sessionId,
    project,
    startTime.getTime(),
    endTime.getTime(),
    metrics,
  );
  jsonl.writeLineSync(getUsageHistoryPath(), record);
}

// 【補足】UiTelemetryService が集計したセッションメトリクス（SessionMetrics）を、永続化用の
// UsageSummaryRecord 形式に変換する純粋関数。トランスクリプト再生（summarizeTranscriptFile）でも共用する。
//   - models: モデル名ごとのトークン数・リクエスト数・レイテンシ。エラーがある場合のみ errors 系を付与。
//   - totalTokens は total が 0 なら prompt + candidates + thoughts から補完する。
//   - requestExecutionIds は重複排除で使うため、順序に依存しないようソートして保存する。
// `Object.create(null)` はプロトタイプを持たない空オブジェクトで、モデル名が `__proto__` などでも安全。
export function metricsToUsageRecord(
  sessionId: string,
  project: string,
  startTime: number,
  endTime: number,
  metrics: SessionMetrics,
): UsageSummaryRecord {
  const models = Object.create(null) as UsageSummaryRecord['models'];
  const requestExecutionIds = getRequestExecutionIds(metrics);
  const successfulRequestExecutionIds =
    getSuccessfulRequestExecutionIds(metrics);
  let totalLatencyMs = 0;
  for (const [name, m] of Object.entries(metrics.models)) {
    totalLatencyMs += m.api.totalLatencyMs;
    models[name] = {
      requests: m.api.totalRequests,
      inputTokens: m.tokens.prompt,
      outputTokens: m.tokens.candidates,
      cachedTokens: m.tokens.cached,
      thoughtsTokens: m.tokens.thoughts,
      totalTokens:
        m.tokens.total ||
        m.tokens.prompt + m.tokens.candidates + m.tokens.thoughts,
      totalLatencyMs: m.api.totalLatencyMs,
      ...(m.api.totalErrors > 0
        ? {
            errors: m.api.totalErrors,
            errorLatencyMs: m.api.totalErrorLatencyMs ?? 0,
          }
        : {}),
    };
  }
  const toolsByName: UsageSummaryRecord['tools']['byName'] = {};
  for (const [name, stats] of Object.entries(metrics.tools.byName)) {
    toolsByName[name] = {
      count: stats.count,
      success: stats.success,
      fail: stats.fail,
      totalDurationMs: stats.durationMs,
    };
  }
  return {
    version: 1,
    sessionId,
    timestamp: endTime,
    startTime,
    project,
    durationMs: endTime - startTime,
    totalLatencyMs,
    models,
    tools: {
      totalCalls: metrics.tools.totalCalls,
      totalSuccess: metrics.tools.totalSuccess,
      totalFail: metrics.tools.totalFail,
      byName: toolsByName,
    },
    files: {
      linesAdded: metrics.files.totalLinesAdded,
      linesRemoved: metrics.files.totalLinesRemoved,
    },
    ...(requestExecutionIds
      ? { requestExecutionIds: [...requestExecutionIds].sort() }
      : {}),
    ...(successfulRequestExecutionIds
      ? {
          successfulRequestExecutionIds: [
            ...successfulRequestExecutionIds,
          ].sort(),
        }
      : {}),
    ...(metrics.skills
      ? {
          skills: {
            totalCalls: metrics.skills.totalCalls,
            totalSuccess: metrics.skills.totalSuccess,
            totalFail: metrics.skills.totalFail,
            byName: Object.fromEntries(
              Object.entries(metrics.skills.byName).map(([name, s]) => [
                name,
                { count: s.count, success: s.success, fail: s.fail },
              ]),
            ),
          },
        }
      : {}),
  };
}

/**
 * Trailing lines up to this many characters are parsed after the loop so a
 * `}{`-glued final line still recovers its last record's timestamp. Larger
 * trailing lines (a session that idled right after a big tool call ends on a
 * multi-megabyte `tool_result`) are NOT JSON-parsed; their last top-level
 * `timestamp` is extracted as raw text instead (still glued-line aware).
 *
 * 日本語
 * 末尾行がこの文字数以下なら、ループ後に JSON パースする。これにより `}{` で連結されてしまった
 * 最終行でも最後のレコードのタイムスタンプを回収できる。これより大きい末尾行（大きなツール呼び出し
 * 直後にアイドルになったセッションは、数 MB の `tool_result` で終わる）は JSON パース「しない」。
 * 代わりに最後のトップレベル `timestamp` を生テキストとして抽出する（連結行にも対応）。
 * 【補足】`}{` 連結行とは、追記中にプロセスが中断され改行が書かれずに次のレコードが続いた壊れた行のこと。
 */
const MAX_TRAILING_PARSE_CHARS = 64 * 1024;

/** Detect a root-level fork marker without JSON-parsing a large tool payload. （大きなツールペイロードを JSON パースせずに、ルート階層のフォークマーカーを検出する） */
// 【補足】文字列内かどうか・エスケープ中かどうか・括弧の深さ（depth）を追う小さな状態機械（state machine）。
// depth === 1（トップレベルオブジェクトの直下）にある `"forkedFrom"` キーだけを true とし、
// 直前が `{` か `,`、直後が `:` であること（＝値ではなくキーであること）も確認する。
// forkedFrom は /branch などで親セッションから引き継いだレコードの印で、利用量の二重計上を防ぐために除外する。
function hasTopLevelForkedFrom(line: string): boolean {
  const key = '"forkedFrom"';
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      if (depth === 1 && line.startsWith(key, i)) {
        let before = i - 1;
        while (before >= 0 && /[ \t]/.test(line[before]!)) before--;
        let after = i + key.length;
        while (after < line.length && /[ \t]/.test(line[after]!)) after++;
        if (
          (line[before] === '{' || line[before] === ',') &&
          line[after] === ':'
        ) {
          return true;
        }
      }
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return false;
}

/** Slice top-level JSON objects, including objects glued by an interrupted append. （トップレベルの JSON オブジェクトを切り出す。中断された追記で連結されたオブジェクトも分割する） */
// 【補足】例: `{"a":1}{"b":2}` → [`{"a":1}`, `{"b":2}`]。パースはせず、depth が 0 に戻った位置で切るだけ。
function splitTranscriptObjects(line: string): string[] {
  const records: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') {
      if (c === '{' && depth === 0) start = i;
      depth++;
    } else if (c === '}' || c === ']') {
      if (depth > 0) {
        depth--;
        if (c === '}' && depth === 0 && start >= 0) {
          records.push(line.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return records;
}

/** Remove inherited records while retaining every subsequent native record. （親から引き継いだレコードを除去し、その後のこのセッション固有のレコードはすべて残す） */
// 【補足】処理の流れ:
//   1. `"forkedFrom"` という部分文字列が無ければ（大半の行）そのまま返す（最速経路）。
//   2. 小さい行は寛容パース（parseLineTolerant）して forkedFrom を持つレコードを除外し、再度文字列化する。
//   3. 大きい行はパースせず、状態機械で切り出してトップレベル forkedFrom を持つものを除外する。
function retainTranscriptRows(line: string, filePath: string): string[] {
  if (!line.includes('"forkedFrom"')) return [line];
  if (line.length <= MAX_TRAILING_PARSE_CHARS) {
    return jsonl
      .parseLineTolerant<ChatRecord>(line, filePath)
      .filter((record) => !Object.hasOwn(record, 'forkedFrom'))
      .map((record) => JSON.stringify(record));
  }
  // Never JSON-parse a large payload merely to discover a fork marker.
  // フォークマーカーを見つけるためだけに大きなペイロードを JSON パースしてはならない。
  return splitTranscriptObjects(line).filter(
    (record) => !hasTopLevelForkedFrom(record),
  );
}

/**
 * Extracts the LAST top-level record's own `timestamp` from a raw JSONL line
 * without JSON-parsing it, for trailing lines too large to parse. Walks the
 * line with a brace/string/escape state machine and accepts a `timestamp` key
 * only at depth 1 (a direct child of a top-level object), so a nested
 * `timestamp` inside the record's payload (e.g. a tool_result's
 * `functionResponse.response`) can never hijack the record's own end time.
 * For a `}{`-glued line the last top-level fragment's timestamp wins. Returns
 * undefined when no well-formed top-level timestamp is present (corrupt tail),
 * letting the caller fall back.
 *
 * 日本語
 * パースするには大きすぎる末尾行から、JSON パースせずに「最後の」トップレベルレコード自身の
 * `timestamp` を取り出す。括弧/文字列/エスケープの状態機械で行を走査し、`timestamp` キーは
 * depth 1（トップレベルオブジェクトの直接の子）にあるものだけを受け付ける。そのため、レコードの
 * ペイロード内部にネストした `timestamp`（例: tool_result の `functionResponse.response`）が
 * レコード自身の終了時刻を乗っ取ることは決してない。`}{` 連結行では最後のトップレベル断片の
 * タイムスタンプが採用される。正しい形のトップレベル timestamp が無い場合（末尾が壊れている）は
 * undefined を返し、呼び出し元にフォールバックさせる。
 */
function extractLastTopLevelTimestamp(line: string): string | undefined {
  const KEY = '"timestamp"';
  let depth = 0;
  let inString = false;
  let escape = false;
  let last: string | undefined;
  const n = line.length;
  for (let i = 0; i < n; i++) {
    const c = line[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      if (depth === 1 && line.startsWith(KEY, i)) {
        let j = i + KEY.length;
        while (j < n && (line[j] === ' ' || line[j] === '\t')) j++;
        if (line[j] === ':') {
          j++;
          while (j < n && (line[j] === ' ' || line[j] === '\t')) j++;
          if (line[j] === '"') {
            let k = j + 1;
            let esc = false;
            let closed = false;
            while (k < n) {
              const vc = line[k];
              if (esc) esc = false;
              else if (vc === '\\') esc = true;
              else if (vc === '"') {
                closed = true;
                break;
              }
              k++;
            }
            if (closed) {
              last = unescapeJsonString(line.slice(j + 1, k));
              i = k; // resume after the value's closing quote （値の閉じ引用符の直後から走査を再開する）
              continue;
            }
          }
        }
      }
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return last;
}

/**
 * Replays a session transcript's `ui_telemetry` records into a usage
 * summary. Returns null for an empty transcript; `record` is null when the
 * transcript has no telemetry events (or unparseable timestamps) — the
 * sessionId is still reported so callers can dedupe by session. A read error
 * is rethrown (not collapsed into null) so the caller never memoizes a failed
 * scan as an authoritative "no usage" result.
 *
 * Single implementation shared by the rebuild migration and the
 * pre-deletion salvage (#7384) so the two can never drift.
 *
 * Streams the file and JSON-parses only the first record, the lines that could
 * carry telemetry (`"ui_telemetry"` is a necessary substring of every such
 * record), and a small trailing line. The bulk of a transcript is large
 * tool-result payloads that contribute nothing to usage; parsing them
 * dominated the dashboard load (multi-GB histories took ~80s). The end
 * timestamp comes from the trailing record — parsed when the trailing line is
 * small, or extracted as raw text (last top-level match, glued-line aware)
 * when it is large — with a per-line fallback for a corrupt trailing line.
 *
 * 日本語
 * セッションのトランスクリプトにある `ui_telemetry` レコードを再生（replay）して利用量サマリーを作る。
 * 空のトランスクリプトなら null を返す。テレメトリーイベントが無い（またはタイムスタンプが
 * パースできない）場合は `record` が null になるが、呼び出し元がセッション単位で重複排除できるよう
 * sessionId は返す。読み込みエラーは null に潰さず再スロー（rethrow）する。こうして呼び出し元が
 * 失敗したスキャンを「利用量なし」という確定結果としてメモ化（キャッシュ）することを防ぐ。
 *
 * 再構築マイグレーションと削除前の救済処理（#7384）で共有する唯一の実装であり、両者がずれることはない。
 *
 * ファイルはストリームで読み、JSON パースするのは「最初のレコード」「テレメトリーを含みうる行
 * （`"ui_telemetry"` はそのようなレコードに必ず含まれる部分文字列）」「小さな末尾行」だけ。
 * トランスクリプトの大部分は利用量に無関係な大きなツール結果ペイロードであり、それらのパースが
 * ダッシュボード読み込みの支配的コストだった（数 GB の履歴で約 80 秒）。終了時刻は末尾レコードから
 * 取る: 末尾行が小さければパースし、大きければ生テキストとして抽出する（最後のトップレベル一致、
 * 連結行対応）。末尾行が壊れている場合は行ごとのフォールバックを使う。
 *
 * 【補足】引数の意味:
 *   - beforeMs: この時刻以降のイベントは除外する（後続の既知の実行（run）が自分で記録している範囲）
 *   - afterMs: 既知の最後の実行の終了時刻。これより後で ID 付きの API 呼び出しは「補完分（supplement）」
 *     として別レコードに集める
 *   - excludedRequestIds: 既知の実行が既に持っているリクエスト ID（補完分から除外）
 *   - projectScope: ヘッダー（先頭レコード）の sessionId と cwd を読んだ後に、そのプロジェクト/セッション
 *     固有の境界値へ差し替えるためのマップ群。呼び出し元へ結果を書き戻す出力欄（rejectedSupplemental 等）も兼ねる
 * 呼び出し元: rebuildFromSessionJsonl() の Phase 2、および prepareUsageBeforeTranscriptDeletion()。
 */
async function summarizeTranscriptFile(
  filePath: string,
  beforeMs?: number,
  afterMs?: number,
  excludedRequestIds?: ReadonlySet<string>,
  projectScope?: {
    beforeMsBySession?: ReadonlyMap<string, number>;
    afterMsBySession?: ReadonlyMap<string, number>;
    knownRequestIdsBySession?: ReadonlyMap<string, ReadonlySet<string>>;
    callerBeforeMs?: number;
    callerProjectRoot?: string;
    futureOwnedRequestIdsBySession?: ReadonlyMap<string, ReadonlySet<string>>;
    futureOwnedRequestIdsKey?: string;
    futureOwnedRequestKeysBySession?: ReadonlyMap<string, string>;
    futureWindowsBySession?: ReadonlyMap<
      string,
      ReadonlyArray<{ start: number; end: number }>
    >;
    expectedSupplementalKey?: string;
    rejectedSupplemental?: boolean;
  },
): Promise<TranscriptSummary> {
  // 【補足】本番と同じ UiTelemetryService にイベントを流し込むことで、ライブ実行時と同じ集計ロジックで
  // メトリクスを再現する（集計ロジックの二重実装を避ける設計）。
  const telemetry = new UiTelemetryService();
  // 【補足】既知の実行より後の API 呼び出しを execution_id ごとにまとめる。後で 1 リクエスト = 1 補完レコードになる。
  const supplementalRequests = new Map<
    string,
    { events: UiEvent[]; startTime: number; endTime: number }
  >();
  let effectiveBeforeMs = beforeMs;
  let effectiveAfterMs = afterMs;
  let effectiveExcludedRequestIds = excludedRequestIds;
  let effectiveFutureOwnedRequestIds: ReadonlySet<string> | undefined;
  let effectiveFutureWindows:
    | ReadonlyArray<{ start: number; end: number }>
    | undefined;
  let replayProjectKey: string | undefined;
  let collectSupplements =
    (effectiveAfterMs !== undefined && Number.isFinite(effectiveAfterMs)) ||
    projectScope !== undefined;
  let suppressedFutureOwnedResponse = false;
  let hasIndependentToolEvidence = false;
  let hasEvents = false;
  let firstEventTime: number | undefined;
  let latestEventTime: number | undefined;
  let maxObservedTime: number | undefined;
  let hasUnreadableTime = false;
  let header: ChatRecord | null = null;
  let lastLine = '';
  let lastTsFallback: string | undefined;

  // Open through the shared no-follow helper (read-only, O_NONBLOCK where
  // available) and recheck the type on the opened fd: the check-then-use window
  // spans the whole enumeration, so a path swapped to a writerless FIFO after
  // Phase 1 must not park the load. O_NONBLOCK keeps the open from blocking; the
  // fd-level isFile() check below is what refuses a non-regular file. Symlink
  // policy: the helper refuses a symlinked final component (ELOOP), unlike the
  // symlink-following Phase-1 statSync prefilter, so a symlinked transcript is
  // skipped. That refusal applies to every caller of this shared reader — the
  // dashboard replay, the persisting migration, and the pre-deletion salvage —
  // so a symlinked transcript's usage is neither replayed, migrated, nor
  // salvaged. The session-list readers follow the link, so the session still
  // appears there without its usage.
  //
  // 日本語
  // 共有の no-follow ヘルパー（読み取り専用、使える環境では O_NONBLOCK）で開き、開いた fd 上で
  // 種別を再確認する: 「確認してから使う」までの隙間は列挙処理全体にまたがるので、Phase 1 の後で
  // 書き手のいない FIFO（名前付きパイプ）に差し替えられたパスで読み込みが止まってはならない。
  // O_NONBLOCK は open がブロックしないようにするためのもので、非通常ファイルを拒否するのは
  // 下の fd レベルの isFile() チェックである。シンボリックリンクの方針: シンボリックリンクを辿る
  // Phase 1 の statSync 事前フィルタと違い、このヘルパーは最終要素がシンボリックリンクなら拒否する
  // （ELOOP）ので、シンボリックリンクのトランスクリプトはスキップされる。この拒否は共有リーダーの
  // 全呼び出し元（ダッシュボードの再生、永続化するマイグレーション、削除前の救済）に適用されるため、
  // シンボリックリンクのトランスクリプトの利用量は再生・移行・救済のいずれもされない。セッション一覧の
  // リーダーはリンクを辿るので、そのセッションは一覧には（利用量なしで）表示される。
  // 【補足】TOCTOU（Time-of-check to time-of-use）競合への対策。
  const handle = await openNoFollow(filePath, { nonBlocking: true }).catch(
    async (error: unknown) => {
      // A volume with no inode numbers (FAT/exFAT, some SMB) cannot prove
      // identity, and a usage replay is not identity-sensitive: degrade to the
      // plain non-blocking open, keeping the fd-level isFile() recheck below as
      // the type guard (the gitDiff.ts posture). A genuine symlink refusal or
      // identity race keeps code ELOOP and must still throw.
      //
      // 日本語
      // inode 番号を持たないボリューム（FAT/exFAT、一部の SMB）では同一性を証明できず、また利用量の
      // 再生は同一性に敏感な処理ではない: そのため通常の非ブロッキング open に格下げし、型ガードとしては
      // 下の fd レベルの isFile() 再確認を残す（gitDiff.ts と同じ方針）。本物のシンボリックリンク拒否や
      // 同一性の競合は ELOOP コードのままなので、引き続き例外を投げなければならない。
      if (!isUnverifiableIdentityError(error)) throw error;
      return fs.promises.open(
        filePath,
        fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
      );
    },
  );
  // Own the fd explicitly (autoClose: false + finally close). The finally closes
  // the descriptor on every exit — including a stat() that rejects before any
  // stream exists to close it, which would otherwise leak the fd on each retry.
  //
  // 日本語
  // fd の所有権を明示的に持つ（autoClose: false + finally で close）。finally はどの終了経路でも
  // ディスクリプタを閉じる。ストリームが作られる前に stat() が reject した場合も含まれ、そうしないと
  // リトライのたびに fd がリークする。
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(`non-regular transcript: ${filePath}`);
    }
    const fileStream = handle.createReadStream({ autoClose: false });
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });
    try {
      for await (const rawLine of rl) {
        for (const line of retainTranscriptRows(rawLine, filePath)) {
          if (line.trim().length === 0) continue;
          // Skip inherited parent records, but keep later branch-native input,
          // telemetry and tools. Never JSON-parse a large tool payload merely
          // to test this marker; that would defeat the selective scan.
          // First-match extraction: a record's own `timestamp` precedes any nested
          // payload, so this is the record's timestamp even on huge tool-result
          // lines. Tolerant of non-compact writers (spaces around the colon).
          //
          // 日本語
          // 親から引き継いだレコードはスキップするが、その後のブランチ固有の入力・テレメトリー・
          // ツールは残す。このマーカーを調べるためだけに大きなツールペイロードを JSON パースしては
          // ならない（選択的スキャンの意味がなくなる）。
          // 最初の一致を取り出す: レコード自身の `timestamp` はネストしたペイロードより前にあるので、
          // 巨大なツール結果の行でもこれがレコードのタイムスタンプになる。非コンパクトな書き手
          // （コロン前後の空白）にも寛容。
          // 【補足】前半 3 行（フォーク除外）の処理は、この位置ではなく上の
          // retainTranscriptRows() で既に行われている。
          const ts = extractJsonStringField(line, 'timestamp');
          const rowTime = ts === undefined ? NaN : Date.parse(ts);
          if (Number.isFinite(rowTime)) {
            maxObservedTime = Math.max(maxObservedTime ?? rowTime, rowTime);
          } else {
            hasUnreadableTime = true;
          }
          // 【補足】最初のレコード（ヘッダー）だけはパースし、sessionId と cwd から
          // `${sessionId}\0${cwd}` というキーを作る。projectScope があれば、このキーで
          // セッション固有の境界（beforeMs / afterMs / 既知リクエスト ID / 将来の実行の時間窓）を引き直す。
          // expectedSupplementalKey と一致しない（別プロジェクト/別セッションの）ファイルは
          // rejectedSupplemental を立てて即 null を返す。
          if (!header) {
            const recs = jsonl.parseLineTolerant<ChatRecord>(line, filePath);
            if (recs.length > 0) {
              const candidateHeader = recs[0]!;
              header = candidateHeader;
              if (projectScope) {
                const key = `${candidateHeader.sessionId}\0${candidateHeader.cwd}`;
                if (
                  candidateHeader.sessionId &&
                  typeof candidateHeader.cwd === 'string'
                ) {
                  const supplementalKey = projectScope.expectedSupplementalKey;
                  if (
                    supplementalKey !== undefined &&
                    supplementalKey !== key
                  ) {
                    projectScope.rejectedSupplemental = true;
                    return null;
                  }
                  replayProjectKey = key;
                  effectiveFutureOwnedRequestIds =
                    projectScope?.futureOwnedRequestIdsBySession?.get(key);
                  effectiveFutureWindows =
                    projectScope.futureWindowsBySession?.get(key);
                  projectScope.futureOwnedRequestIdsKey =
                    projectScope.futureOwnedRequestKeysBySession?.get(key);
                }
                const callerBeforeMs =
                  projectScope.callerProjectRoot === undefined ||
                  candidateHeader.cwd === projectScope.callerProjectRoot
                    ? projectScope.callerBeforeMs
                    : undefined;
                if (callerBeforeMs !== undefined) {
                  effectiveBeforeMs =
                    effectiveBeforeMs === undefined
                      ? callerBeforeMs
                      : Math.min(effectiveBeforeMs, callerBeforeMs);
                }
                const projectBeforeMs =
                  projectScope.beforeMsBySession?.get(key);
                if (projectBeforeMs !== undefined) {
                  effectiveBeforeMs =
                    effectiveBeforeMs === undefined
                      ? projectBeforeMs
                      : Math.min(effectiveBeforeMs, projectBeforeMs);
                }
                effectiveAfterMs =
                  projectScope.afterMsBySession?.get(key) ?? effectiveAfterMs;
                effectiveExcludedRequestIds =
                  projectScope.knownRequestIdsBySession?.get(key) ??
                  effectiveExcludedRequestIds;
                collectSupplements =
                  effectiveAfterMs !== undefined &&
                  Number.isFinite(effectiveAfterMs);
              }
            }
          }

          // An unreadable row time cannot prove that the event enters the
          // future run's window; retain it rather than truncating usage.
          // 読めない行時刻では、そのイベントが将来の実行の時間窓に入ると証明できないので、
          // 利用量を切り捨てるのではなく残す。
          const included =
            effectiveBeforeMs === undefined ||
            !Number.isFinite(rowTime) ||
            rowTime < effectiveBeforeMs;
          if (
            !included &&
            !collectSupplements &&
            effectiveFutureWindows === undefined
          )
            continue;
          if (included) {
            lastLine = line;
            if (ts !== undefined && Number.isFinite(rowTime)) {
              lastTsFallback = ts;
            }
          }

          // 【補足】`"ui_telemetry"` を含む行だけをパースする（選択的スキャン）。各イベントについて:
          //   1. 利用量イベント（api_response / api_error / tool_call）かどうかと、イベント時刻を求める。
          //   2. 将来の実行（future run）が自分で記録済みの時間窓・リクエスト ID に入るものは除外し、
          //      本来数えられていたはずなら suppressedFutureOwnedResponse を立てる。
          //   3. 残ったものを telemetry.addEvent() で集計し、開始/終了時刻を更新する。
          //   4. afterMs より後で、既知でない execution_id を持つ API イベントは補完分（supplement）として別に集める。
          if (line.includes('"ui_telemetry"')) {
            for (const record of jsonl.parseLineTolerant<ChatRecord>(
              line,
              filePath,
            )) {
              if (
                record.type !== 'system' ||
                record.subtype !== 'ui_telemetry'
              ) {
                continue;
              }
              const payload = record.systemPayload as
                | { uiEvent?: UiEvent }
                | undefined;
              const event = payload?.uiEvent;
              if (
                !event ||
                typeof event !== 'object' ||
                isLifecycleUiTelemetryEvent(event)
              ) {
                continue;
              }
              const eventName = event['event.name'];
              const usageEvent =
                eventName === 'qwen-code.api_response' ||
                eventName === 'qwen-code.api_error' ||
                eventName === 'qwen-code.tool_call';
              const eventTime = Date.parse(event['event.timestamp'] ?? '');
              const effectiveTime = Number.isFinite(eventTime)
                ? eventTime
                : rowTime;
              if (Number.isFinite(effectiveTime)) {
                maxObservedTime = Math.max(
                  maxObservedTime ?? effectiveTime,
                  effectiveTime,
                );
              } else {
                hasUnreadableTime = true;
              }
              const isPostRunTool =
                effectiveAfterMs !== undefined &&
                Number.isFinite(effectiveAfterMs) &&
                eventName === 'qwen-code.tool_call' &&
                Number.isFinite(effectiveTime) &&
                effectiveTime >= effectiveAfterMs;
              const eventBoundaryTime = Number.isFinite(rowTime)
                ? rowTime
                : effectiveTime;
              const eventExecutionId = (event as { execution_id?: unknown })
                .execution_id;
              const ownedApiEvent =
                (eventName === 'qwen-code.api_response' ||
                  eventName === 'qwen-code.api_error') &&
                typeof eventExecutionId === 'string' &&
                eventExecutionId.length > 0 &&
                effectiveFutureOwnedRequestIds?.has(eventExecutionId);
              const inFutureOwnedWindow =
                Number.isFinite(eventBoundaryTime) &&
                ((eventName !== 'qwen-code.api_response' &&
                  eventName !== 'qwen-code.api_error') ||
                  ownedApiEvent) &&
                (effectiveFutureWindows?.some(
                  (window) =>
                    eventBoundaryTime >= window.start &&
                    eventBoundaryTime <= window.end,
                ) ??
                  false);
              const eventIncluded =
                (!inFutureOwnedWindow ||
                  (eventName === 'qwen-code.tool_call' &&
                    eventBoundaryTime !== effectiveTime)) &&
                (effectiveBeforeMs === undefined ||
                  !Number.isFinite(eventBoundaryTime) ||
                  eventBoundaryTime < effectiveBeforeMs ||
                  (effectiveFutureWindows !== undefined &&
                    effectiveFutureWindows[0] !== undefined &&
                    eventBoundaryTime >= effectiveFutureWindows[0].start &&
                    eventBoundaryTime <=
                      Math.max(
                        ...effectiveFutureWindows.map((window) => window.end),
                      )));
              if (
                eventName === 'qwen-code.tool_call' &&
                (!inFutureOwnedWindow || eventBoundaryTime !== effectiveTime)
              ) {
                hasIndependentToolEvidence = true;
              }
              if (
                (eventName === 'qwen-code.api_response' ||
                  eventName === 'qwen-code.api_error') &&
                typeof eventExecutionId === 'string' &&
                eventExecutionId.length > 0 &&
                eventIncluded &&
                effectiveFutureOwnedRequestIds?.has(eventExecutionId)
              ) {
                const wouldHaveBeenCounted =
                  included ||
                  (collectSupplements &&
                    !effectiveExcludedRequestIds?.has(eventExecutionId) &&
                    effectiveAfterMs !== undefined &&
                    Number.isFinite(effectiveAfterMs) &&
                    effectiveTime > effectiveAfterMs);
                if (wouldHaveBeenCounted) {
                  suppressedFutureOwnedResponse = true;
                }
                continue;
              }
              if (eventIncluded && usageEvent && !isPostRunTool) {
                lastLine = line;
                if (ts !== undefined && Number.isFinite(rowTime)) {
                  lastTsFallback = ts;
                }
                telemetry.addEvent(event);
                hasEvents = true;
                if (Number.isFinite(effectiveTime)) {
                  firstEventTime = Math.min(
                    firstEventTime ?? effectiveTime,
                    effectiveTime,
                  );
                  latestEventTime = Math.max(
                    latestEventTime ?? effectiveTime,
                    effectiveTime,
                  );
                }
              }
              if (!collectSupplements || effectiveAfterMs === undefined)
                continue;
              const executionId = (event as { execution_id?: unknown })
                .execution_id;
              if (
                (eventName === 'qwen-code.api_response' ||
                  eventName === 'qwen-code.api_error') &&
                typeof executionId === 'string' &&
                executionId.length > 0 &&
                !effectiveExcludedRequestIds?.has(executionId) &&
                Number.isFinite(effectiveTime) &&
                effectiveTime > effectiveAfterMs
              ) {
                const request = supplementalRequests.get(executionId) ?? {
                  events: [],
                  startTime: effectiveTime,
                  endTime: effectiveTime,
                };
                request.events.push(event);
                request.startTime = Math.min(request.startTime, effectiveTime);
                request.endTime = Math.max(request.endTime, effectiveTime);
                supplementalRequests.set(executionId, request);
              }
            }
          }
        }
      }
    } catch (e) {
      // Rethrow read errors (EMFILE/EACCES/EIO/EBUSY, …) rather than returning
      // null: a failed scan must not be memoized as an authoritative "no usage"
      // result, or one transient error hides the session until its file changes.
      // The rebuild worker's catch skips the cache write, so the next load retries.
      //
      // 日本語
      // 読み込みエラー（EMFILE/EACCES/EIO/EBUSY など）は null を返さず再スローする: 失敗したスキャンを
      // 「利用量なし」という確定結果としてメモ化してはならない。そうすると一時的なエラー 1 回で、
      // ファイルが変更されるまでそのセッションが見えなくなる。再構築ワーカーの catch はキャッシュ
      // 書き込みをスキップするので、次回の読み込みで再試行される。
      debugLogger.debug(
        `summarizeTranscriptFile: cannot read ${filePath}: ${e}`,
      );
      throw e;
    } finally {
      rl.close();
      fileStream.destroy();
    }
  } finally {
    // Closing is best-effort: a close() failure must not discard a scan whose
    // bytes were fully read, nor mask a pending read error (the no-follow-open
    // helper guards its own close the same way).
    //
    // 日本語
    // close はベストエフォート: close() の失敗で、バイトを読み切ったスキャン結果を捨ててはならず、
    // 保留中の読み込みエラーを隠してもならない（no-follow-open ヘルパーも自分の close を同じように守っている）。
    await handle.close().catch((closeErr: unknown) => {
      debugLogger.debug(
        `summarizeTranscriptFile: close failed for ${filePath}: ${closeErr}`,
      );
    });
  }

  if (!header) return null;
  const sessionId = header.sessionId;
  if (!sessionId) return null;
  const supplements = [...supplementalRequests.values()].map(
    ({ events, startTime, endTime }) => {
      const telemetry = new UiTelemetryService();
      for (const event of events) telemetry.addEvent(event);
      return {
        ...metricsToUsageRecord(
          sessionId,
          header.cwd,
          startTime,
          endTime,
          telemetry.getMetrics(),
        ),
        transcriptRebuild: true as const,
        transcriptSupplement: true as const,
      };
    },
  );
  if (!hasEvents) {
    return {
      sessionId,
      projectKey: replayProjectKey,
      beforeMs: effectiveBeforeMs,
      afterMs: effectiveAfterMs,
      excludedRequestIdsKey: effectiveExcludedRequestIds
        ? JSON.stringify([...effectiveExcludedRequestIds].sort())
        : undefined,
      futureOwnedRequestIdsKey: projectScope?.futureOwnedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }

  // Only parse a small trailing line (cheap `}{`-glued recovery). A large
  // trailing line is exactly the payload this scan exists to skip, so it is
  // never JSON-parsed; take its last TOP-LEVEL timestamp via a depth-aware raw
  // scan so a glued large tail ends at the later record while a nested payload
  // timestamp can never hijack the record's own end time.
  //
  // 日本語
  // パースするのは小さな末尾行だけ（`}{` 連結の安価な回復）。大きな末尾行はまさにこのスキャンが
  // 飛ばすためのペイロードなので、決して JSON パースしない。代わりに深さを意識した生テキスト走査で
  // 最後の「トップレベル」timestamp を取る。これで連結された大きな末尾は後ろのレコードの時刻で終わり、
  // ネストしたペイロードの timestamp がレコード自身の終了時刻を乗っ取ることもない。
  let endTs: string | undefined;
  if (lastLine.length <= MAX_TRAILING_PARSE_CHARS) {
    const lastRecs = jsonl.parseLineTolerant<ChatRecord>(lastLine, filePath);
    endTs =
      lastRecs.length > 0
        ? lastRecs[lastRecs.length - 1]!.timestamp
        : lastTsFallback;
  } else {
    endTs = extractLastTopLevelTimestamp(lastLine) ?? lastTsFallback;
  }
  const headerStart = new Date(header.timestamp).getTime();
  const parsedEnd = endTs ? Date.parse(endTs) : NaN;
  const parsedFallback = lastTsFallback ? Date.parse(lastTsFallback) : NaN;
  const fallbackEnd = Number.isFinite(parsedFallback)
    ? parsedFallback
    : Number.isFinite(headerStart)
      ? headerStart
      : (latestEventTime ?? NaN);
  // A malformed tail timestamp must not erase otherwise measurable usage.
  // 末尾のタイムスタンプが壊れていても、他の手段で計測できる利用量を消してはならない。
  // 【補足】終了時刻の優先順: 末尾レコードの timestamp → 最後に取り込んだ行の timestamp →
  // ヘッダーの timestamp → 最後のイベント時刻。
  const endTime = Number.isFinite(parsedEnd)
    ? parsedEnd
    : Number.isFinite(fallbackEnd)
      ? fallbackEnd
      : (latestEventTime ?? NaN);
  // An out-of-order header cannot make a run's duration negative. Without a
  // readable header, only times from events actually counted provide a start.
  // 順序の乱れたヘッダーによって実行時間が負になることはない（min で終了時刻以下に抑える）。
  // 読めるヘッダーが無い場合は、実際に集計したイベントの時刻だけを開始時刻の根拠にする。
  const startTime = Number.isFinite(headerStart)
    ? Math.min(headerStart, endTime)
    : firstEventTime !== undefined && Number.isFinite(endTime)
      ? Math.min(firstEventTime, endTime)
      : NaN;
  if (isNaN(startTime) || isNaN(endTime)) {
    return {
      sessionId,
      projectKey: replayProjectKey,
      beforeMs: effectiveBeforeMs,
      afterMs: effectiveAfterMs,
      excludedRequestIdsKey: effectiveExcludedRequestIds
        ? JSON.stringify([...effectiveExcludedRequestIds].sort())
        : undefined,
      futureOwnedRequestIdsKey: projectScope?.futureOwnedRequestIdsKey,
      record: null,
      ...(supplements.length > 0 ? { supplements } : {}),
    };
  }
  const record: UsageSummaryRecord = {
    ...metricsToUsageRecord(
      sessionId,
      header.cwd,
      startTime,
      endTime,
      telemetry.getMetrics(),
    ),
    transcriptRebuild: true,
  };
  // 【補足】将来の実行が所有する API 応答を除外しただけで、独立したツール呼び出しの証拠も無いレコードは
  // WeakSet に印を付けておく。後段の重複排除（replay reduction）でこの印を参照する。
  if (suppressedFutureOwnedResponse && !hasIndependentToolEvidence) {
    futureOwnedReplayRecords.add(record);
  }
  return {
    sessionId,
    projectKey: replayProjectKey,
    beforeMs: effectiveBeforeMs,
    afterMs: effectiveAfterMs,
    excludedRequestIdsKey: effectiveExcludedRequestIds
      ? JSON.stringify([...effectiveExcludedRequestIds].sort())
      : undefined,
    futureOwnedRequestIdsKey: projectScope?.futureOwnedRequestIdsKey,
    maxObservedTime,
    hasUnreadableTime,
    record,
    ...(supplements.length > 0 ? { supplements } : {}),
  };
}

/**
 * A run can replace a transcript only when its window covers the entire
 * transcript. Ordinary cumulative records retain their legacy authority.
 *
 * 日本語
 * 実行（run）レコードがトランスクリプトを置き換えられるのは、その時間窓がトランスクリプト全体を
 * 覆う場合だけ。通常の累積レコードは従来どおりの権威（それがあれば十分）を保つ。
 * 【補足】既存の usage_record.jsonl に、再構築したレコード（rebuilt）を既にカバーするレコードがあるかを
 * 判定する。true なら削除前の救済で書き込む必要がない。
 */
function isTranscriptAlreadyCovered(
  existing: UsageSummaryRecord,
  rebuilt: UsageSummaryRecord,
): boolean {
  if (
    existing.sessionId !== rebuilt.sessionId ||
    existing.project !== rebuilt.project
  )
    return false;
  if (existing.runScoped !== true && existing.transcriptRebuild !== true)
    return true;
  return (
    existing.startTime <= rebuilt.startTime &&
    existing.timestamp >= rebuilt.timestamp
  );
}

// 【補足】トランスクリプト削除前の救済の「準備」段階（読み取りのみ）。トランスクリプトを再生して
// レコードを作り、既に usage_record.jsonl でカバーされていれば null を返す。
// packages/core/src/services/sessionService.ts の prepareUsageSalvageBestEffort() が削除前に呼び、
// 変更前チェックをすべて通過してファイルを消した後で commitUsageSalvageBestEffort() が確定する。
// 2 段階に分けるのは、拒否されたライフサイクル変更で利用量が確定してしまうのを避けるため
// （sessionService.ts 側のコメントによる）。内部の例外は捕捉して null を返す。
export async function prepareUsageBeforeTranscriptDeletion(
  transcriptPath: string,
): Promise<PreparedUsageBeforeTranscriptDeletion | null> {
  try {
    const summarized = await summarizeTranscriptFile(transcriptPath);
    const rebuilt = summarized?.record;
    if (!rebuilt) return null;

    const usagePath = getUsageHistoryPath();
    try {
      if (fs.existsSync(usagePath)) {
        const existing = await jsonl.read<UsageSummaryRecord>(usagePath);
        if (
          existing.some((record) => isTranscriptAlreadyCovered(record, rebuilt))
        ) {
          return null;
        }
      }
    } catch (e) {
      // Unreadable history: write anyway — the read side dedupes by
      // sessionId (last-wins), so a duplicate is bounded and preferable to
      // silently losing the session's usage.
      // 履歴が読めない場合でも書き込む: 読み取り側は sessionId で重複排除する（後勝ち）ので、
      // 重複は限定的であり、セッションの利用量を黙って失うよりはましである。
      debugLogger.debug(
        `persistUsageBeforeTranscriptDeletion: cannot read history: ${e}`,
      );
    }
    return { usagePath, record: rebuilt };
  } catch (e) {
    debugLogger.debug(`prepareUsageBeforeTranscriptDeletion: ${e}`);
    return null;
  }
}

// 【補足】救済の「確定」段階。prepare と commit の間に他プロセスが書き込んだ可能性があるので、
// usage_record.jsonl を同期的に読み直して再確認してから 1 行追記する。書いたら true。例外は投げない。
export function commitUsageBeforeTranscriptDeletion(
  prepared: PreparedUsageBeforeTranscriptDeletion,
): boolean {
  try {
    if (fs.existsSync(prepared.usagePath)) {
      const alreadyPersisted = fs
        .readFileSync(prepared.usagePath, 'utf8')
        .split(/\r?\n/)
        .some((line) => {
          const trimmed = line.trim();
          return (
            trimmed.length > 0 &&
            jsonl
              .parseLineTolerant<UsageSummaryRecord>(
                trimmed,
                prepared.usagePath,
              )
              .some((record) =>
                isTranscriptAlreadyCovered(record, prepared.record),
              )
          );
        });
      if (alreadyPersisted) return false;
    }
    jsonl.writeLineSync(prepared.usagePath, prepared.record);
    return true;
  } catch (e) {
    debugLogger.debug(`commitUsageBeforeTranscriptDeletion: ${e}`);
    return false;
  }
}

/**
 * Salvages a session's usage before transcript deletion (#7384). Never throws,
 * and skips sessions that already have a persisted authoritative summary.
 *
 * 日本語
 * トランスクリプト削除前にセッションの利用量を救済する（#7384）。例外は投げず、権威ある要約が
 * 既に永続化されているセッションはスキップする。
 * 【補足】prepare と commit を続けて実行するだけの簡易版。
 */
export async function persistUsageBeforeTranscriptDeletion(
  transcriptPath: string,
): Promise<boolean> {
  const prepared = await prepareUsageBeforeTranscriptDeletion(transcriptPath);
  return prepared ? commitUsageBeforeTranscriptDeletion(prepared) : false;
}

// 【補足】読み込んだ履歴配列が「どのトランスクリプト群（root 配下、sessionId → ファイルパス）から
// 作られたか」を表す付帯情報。配列そのものにプロパティを足さず、下の WeakMap で配列オブジェクトに
// 紐付ける（配列が GC されれば自動的に消える。Java の WeakHashMap に近い）。
export interface TranscriptScope {
  readonly root: string;
  readonly pathsBySessionId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly projectKeysBySession?: ReadonlyMap<string, ReadonlySet<string>>;
}

const transcriptScopesByHistory = new WeakMap<
  readonly UsageSummaryRecord[],
  TranscriptScope
>();

export function withTranscriptScope(
  records: UsageSummaryRecord[],
  scope: TranscriptScope,
): UsageSummaryRecord[] {
  transcriptScopesByHistory.set(records, scope);
  return records;
}

export function getTranscriptScope(
  records: readonly UsageSummaryRecord[],
): TranscriptScope | undefined {
  return transcriptScopesByHistory.get(records);
}

// 【補足】sessionId → そのセッションが記録されたプロジェクトパスの集合、というマップを作る
// （existing があればコピーしてから追記する。引数は変更しない）。
export function projectKeysFromRecords(
  records: readonly UsageSummaryRecord[],
  existing?: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const projects = new Map(
    [...(existing ?? [])].map(
      ([sessionId, keys]) => [sessionId, new Set(keys)] as const,
    ),
  );
  for (const record of records) {
    if (typeof record.project !== 'string' || record.project.length === 0) {
      continue;
    }
    const keys = projects.get(record.sessionId) ?? new Set<string>();
    keys.add(record.project);
    projects.set(record.sessionId, keys);
  }
  return projects;
}

function projectSessionKey(record: UsageSummaryRecord): string {
  return `${record.sessionId}\0${record.project}`;
}

function hasUsablePersistedIdentity(record: UsageSummaryRecord): boolean {
  return (
    record.version === 1 &&
    typeof record.sessionId === 'string' &&
    record.sessionId.length > 0 &&
    (record.project === undefined || typeof record.project === 'string')
  );
}

// 【補足】`\0`（NUL 文字）はパスにも ID にも現れないので、2 つの値を連結する区切り文字として安全。
// hasUsablePersistedIdentity() は JSONL から読んだ（型が保証されない）レコードが識別に使えるかを確認する。
// replayRunStartTime() は startTime が無い古いレコードでも timestamp - durationMs で開始時刻を推定する。
function replayRunStartTime(record: UsageSummaryRecord): number | undefined {
  if (Number.isFinite(record.startTime) && record.startTime >= 0) {
    return record.startTime;
  }
  if (
    !Number.isFinite(record.timestamp) ||
    !Number.isFinite(record.durationMs) ||
    record.durationMs < 0
  ) {
    return undefined;
  }
  const derived = record.timestamp - record.durationMs;
  return derived >= 0 && derived <= record.timestamp ? derived : undefined;
}

// The API id is removed before replay reduction; retain its ownership privately.
// API の ID は再生結果の縮約（replay reduction）前に取り除かれるので、その所有情報はここで非公開に保持する。
const futureOwnedReplayRecords = new WeakSet<UsageSummaryRecord>();

// 【補足】rebuildFromSessionJsonl()（トランスクリプト再生による利用量再構築）のオプション。
// loadUsageHistory() と loadUsageHistoryWithLive() がそれぞれの用途に合わせて組み立てて渡す。
interface RebuildFromSessionJsonlOptions {
  /** Owning root for projects/chats; defaults to the global Qwen directory. （projects/chats を持つルート。既定はグローバルな Qwen ディレクトリ） */
  qwenHomeDir?: string;
  /** Durable records already loaded by the caller, shared read-only. （呼び出し元が既に読み込んだ永続化済みレコード。読み取り専用で共有） */
  knownRecords?: readonly UsageSummaryRecord[];
  /**
   * Session to exclude from the one-time persistence migration (the caller's
   * in-progress session — {@link persistSessionUsage} writes its authoritative
   * record on `/clear` or exit). It is still returned in the rebuilt records.
   *
   * 日本語
   * 一度きりの永続化マイグレーションから除外するセッション（呼び出し元の実行中セッション。
   * その権威あるレコードは `/clear` や終了時に {@link persistSessionUsage} が書く）。
   * 再構築したレコードの戻り値には引き続き含まれる。
   */
  skipSessionInRebuild?: string;
  /** If known, limit the active-session exclusion to this exact project. （分かっていれば、実行中セッションの除外をこのプロジェクトに限定する） */
  currentProjectRoot?: string;
  /** Persist rebuilt records as a migration. Read-only callers pass `false`. （再構築レコードをマイグレーションとして永続化する。読み取り専用の呼び出し元は `false` を渡す） */
  persist?: boolean;
  /** Shared read clock when an outer loader partitions persisted records. （外側のローダーが永続化済みレコードを分割する際に共有する読み取り時刻） */
  readAt?: number;
  /**
   * Only replay transcripts whose file mtime is at/after this epoch-ms. Bounds
   * the scan when merging recent live sessions into an already-persisted
   * history (see {@link loadUsageHistoryWithLive}); undefined replays all.
   *
   * 日本語
   * ファイルの mtime がこのエポックミリ秒以降のトランスクリプトだけを再生する。永続化済みの履歴に
   * 最近のライブセッションをマージするときのスキャン範囲を制限する（{@link loadUsageHistoryWithLive}
   * 参照）。undefined ならすべて再生する。
   */
  sinceMs?: number;
  /**
   * Session ids whose cumulative records already cover the whole transcript,
   * or which have a real transcript reconstruction. A run-only id must not be
   * skipped: its older transcript may belong to a disjoint run.
   *
   * 日本語
   * 累積レコードがトランスクリプト全体を既にカバーしている、または本物のトランスクリプト再構築を
   * 持つセッション ID。実行単位（run）のレコードしかない ID はスキップしてはならない: その古い
   * トランスクリプトは別の（重ならない）実行に属している可能性がある。
   */
  skipSessionIds?: ReadonlySet<string>;
  /**
   * A single verified project chats directory, use only for scoped replay.
   * Unscoped loads and ambiguous/duplicate project identities enumerate all
   * project directories to preserve first-occurrence order.
   *
   * 日本語
   * 検証済みの単一プロジェクトの chats ディレクトリ。スコープ付き再生でのみ使う。スコープなしの
   * 読み込みや、プロジェクトの識別が曖昧/重複する場合は、最初の出現順を保つため全プロジェクト
   * ディレクトリを列挙する。
   */
  projectChatsDirs?: readonly string[];
  /** Restrict replay to known run ids rather than discovering other sessions. （他のセッションを探索せず、既知の実行の ID に再生を限定する） */
  onlySessionIds?: ReadonlySet<string>;
  /** Exact known run keys allowed outside sinceMs, addressed by transcript path. （sinceMs の範囲外でも許可する既知の実行キー。トランスクリプトのパスで引く） */
  supplementalTranscriptPaths?: ReadonlyMap<string, string>;
  /** Map project/session keys to the earliest boundary of their own runs. （プロジェクト/セッションキー → そのセッション自身の実行の最も早い境界時刻） */
  beforeMsBySession?: ReadonlyMap<string, number>;
  /** Optional raw-id boundary given explicitly by the loadUsageHistory caller. （loadUsageHistory の呼び出し元が明示的に渡す、生の ID 単位の境界時刻。任意） */
  beforeMsByCallerSession?: ReadonlyMap<string, number>;
  /** Preserve independently identified calls after the latest known run end. （既知の最後の実行終了より後で、独立に識別された呼び出しを残すための境界時刻） */
  afterMsBySession?: ReadonlyMap<string, number>;
  /** API calls already owned by known runs, for suppression of duplicate tails. （既知の実行が既に所有している API 呼び出し。重複した末尾を抑制するために使う） */
  knownRequestIdsBySession?: ReadonlyMap<string, ReadonlySet<string>>;
}

// 【補足】summarizeTranscriptFile() の戻り値。`| null` は空/ヘッダー無しのトランスクリプトを表す。
// 境界値（beforeMs 等）を一緒に返すのは、キャッシュエントリの有効性判定（同じ境界で再生したか）に使うため。
type TranscriptSummary = {
  sessionId: string;
  /** Project/session key chosen by the actual header and its own scope. （実際のヘッダーとそのスコープから選ばれたプロジェクト/セッションキー） */
  projectKey?: string;
  /** Replay boundaries actually applied after identifying that header. （ヘッダーを識別した後に実際に適用した再生境界） */
  beforeMs?: number;
  afterMs?: number;
  excludedRequestIdsKey?: string;
  futureOwnedRequestIdsKey?: string;
  maxObservedTime?: number;
  hasUnreadableTime?: boolean;
  record: UsageSummaryRecord | null;
  supplements?: UsageSummaryRecord[];
} | null;

interface ReplayCacheEntry {
  mtimeMs: number;
  size: number;
  projectKey?: string;
  beforeMs?: number;
  afterMs?: number;
  excludedRequestIdsKey?: string;
  futureOwnedRequestIdsKey?: string;
  summarized: TranscriptSummary;
}

/**
 * In-process, per-transcript replay cache for the read-only live merge. The
 * daemon is long-lived, so a transcript is re-read only when its file
 * signature (mtime/size) or exact temporal boundary changes. Transcripts are
 * append-only, so any growth changes the size and invalidates the entry. Kept
 * in memory (not on disk) to preserve the "opening the dashboard never writes
 * `~/.qwen`" invariant. Replaced wholesale each load so entries for transcripts
 * that aged out of the window are pruned.
 *
 * 日本語
 * 読み取り専用のライブマージで使う、プロセス内・トランスクリプト単位の再生キャッシュ。デーモンは
 * 長時間動き続けるので、トランスクリプトを読み直すのはファイルのシグネチャ（mtime/size）か正確な
 * 時間境界が変わったときだけ。トランスクリプトは追記専用なので、増えれば必ず size が変わりエントリが
 * 無効になる。「ダッシュボードを開いても `~/.qwen` には決して書き込まない」という不変条件を守るため
 * ディスクではなくメモリに置く。読み込みのたびに丸ごと置き換えるので、時間窓から外れた
 * トランスクリプトのエントリは刈り取られる。
 * 【補足】ルート（qwenHomeDir）ごとにキャッシュを持ち、最大 MAX_REPLAY_CACHE_ROOTS 個まで保持する。
 * Map は挿入順を保つので、get 時に delete → set し直すことで簡易的な LRU（最近使ったものを末尾へ）になる。
 */
const MAX_REPLAY_CACHE_ROOTS = 64;
const replayCachesByRoot = new Map<string, Map<string, ReplayCacheEntry>>();

/** Bound retained runtime roots without deleting reconstructible evidence. （保持するランタイムルートの数を制限する。再構築可能な証拠（トランスクリプト）は削除しない） */
function getReplayCacheForRoot(
  root: string,
): Map<string, ReplayCacheEntry> | undefined {
  const cached = replayCachesByRoot.get(root);
  if (cached) {
    replayCachesByRoot.delete(root);
    replayCachesByRoot.set(root, cached);
  }
  return cached;
}

function setReplayCacheForRoot(
  root: string,
  cache: Map<string, ReplayCacheEntry>,
): void {
  replayCachesByRoot.delete(root);
  replayCachesByRoot.set(root, cache);
  if (replayCachesByRoot.size > MAX_REPLAY_CACHE_ROOTS) {
    const oldest = replayCachesByRoot.keys().next().value;
    if (oldest !== undefined) replayCachesByRoot.delete(oldest);
  }
}

// 【補足】指定セッション群のトランスクリプトがある chats ディレクトリを、永続化済みレコードの
// project から一意に特定できれば、その一覧を返す（スキャン対象を絞れる）。1 つでも曖昧
// （候補 0 個/2 個以上、ファイルが見つからない等）なら undefined を返し、呼び出し側は全ディレクトリ探索に戻る。
function scopedProjectChatsDirs(
  records: readonly UsageSummaryRecord[],
  sessionIds: ReadonlySet<string> | undefined,
  currentSessionId?: string,
  projectRoot?: string,
): string[] | undefined {
  if (!sessionIds || sessionIds.size === 0) return undefined;
  const callerVerifiedRoot =
    projectRoot !== undefined &&
    records
      .filter((record) => sessionIds.has(record.sessionId))
      .every((record) => record.project === projectRoot);
  const chatsDirs = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const recordChatsDirs = new Set(
      records
        .filter((record) => record.sessionId === sessionId && record.project)
        .map((record) =>
          path.join(new Storage(record.project).getProjectDir(), 'chats'),
        ),
    );
    // The caller supplies a verified workspace only for its active session.
    // Unknown or unrelated ids must still use directory discovery.
    // 呼び出し元が検証済みのワークスペースを渡すのは自分の実行中セッションについてだけ。
    // 未知または無関係な ID は引き続きディレクトリ探索を使わなければならない。
    if (
      recordChatsDirs.size === 0 &&
      sessionId === currentSessionId &&
      projectRoot
    ) {
      recordChatsDirs.add(
        path.join(new Storage(projectRoot).getProjectDir(), 'chats'),
      );
    }
    if (recordChatsDirs.size !== 1) return undefined;
    if (
      sessionId === currentSessionId &&
      projectRoot &&
      records.some(
        (record) =>
          record.sessionId === sessionId && record.project !== projectRoot,
      )
    ) {
      // A same-id record elsewhere cannot bound the active project's transcripts.
      // 別の場所にある同じ ID のレコードでは、実行中プロジェクトのトランスクリプト範囲を限定できない。
      return undefined;
    }
    const chatsDir = [...recordChatsDirs][0]!;
    try {
      if (
        (!callerVerifiedRoot || sessionId === currentSessionId) &&
        !fs.existsSync(path.join(chatsDir, `${sessionId}.jsonl`))
      ) {
        // Persisted metadata can predate a transcript move. Retain discovery.
        // 永続化されたメタデータはトランスクリプトの移動より古いことがある。探索を維持する。
        return undefined;
      }
    } catch {
      return undefined;
    }
    chatsDirs.set(path.dirname(chatsDir), chatsDir);
  }
  return chatsDirs.size > 0
    ? [...chatsDirs.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, chatsDir]) => chatsDir)
    : undefined;
}

/** Test-only: clear the per-transcript replay cache between cases. （テスト専用: テストケース間でトランスクリプト単位の再生キャッシュをクリアする） */
export function _resetReplayCacheForTest(): void {
  replayCachesByRoot.clear();
}

// 【補足】`~/.qwen/projects/*/chats/*.jsonl`（セッションのトランスクリプト）を再生して利用量レコードを
// 再構築する中核関数。loadUsageHistory()（スコープなしの全体移行時は既定で persist=true: 結果を
// usage_record.jsonl へ移行書き込み。スコープ付きの補完時は persist=false）と
// loadUsageHistoryWithLive()（persist=false: 読み取り専用、メモリ内キャッシュを使用）から呼ばれる。
// 大まかな流れ:
//   0. 既知レコードから「読み取り時刻より未来に終わる実行」が所有するリクエスト ID と時間窓を集める
//      （これらは再生から除外し、二重計上を防ぐ）。
//   1. Phase 1: chats ディレクトリを列挙し、stat/ファイル名による安価なフィルタで候補を選ぶ。
//   2. Phase 2: 候補を REBUILD_CONCURRENCY 並列で summarizeTranscriptFile() にかける（キャッシュがあれば再利用）。
//   3. 結果をディレクトリ順に重複排除し、persist なら追記、そうでなければキャッシュを差し替えて返す。
async function rebuildFromSessionJsonl(
  options: RebuildFromSessionJsonlOptions = {},
): Promise<UsageSummaryRecord[]> {
  const {
    qwenHomeDir,
    knownRecords = [],
    skipSessionInRebuild,
    currentProjectRoot,
    persist = true,
    readAt,
    sinceMs,
    skipSessionIds,
    projectChatsDirs,
    onlySessionIds = new Set<string>(),
    supplementalTranscriptPaths,
    beforeMsBySession,
    beforeMsByCallerSession,
    afterMsBySession,
    knownRequestIdsBySession,
  } = options;
  const readNow = readAt ?? Date.now();
  const futureOwnedRequestIdsBySession = new Map<string, Set<string>>();
  const futureWindowsBySession = new Map<
    string,
    Array<{ start: number; end: number }>
  >();
  for (const record of knownRecords) {
    if (
      record.transcriptSupplement === true ||
      !Number.isFinite(record.timestamp) ||
      record.timestamp <= readNow ||
      !Array.isArray(record.requestExecutionIds) ||
      record.requestExecutionIds.length === 0
    ) {
      continue;
    }
    const key = projectSessionKey(record);
    const ids = futureOwnedRequestIdsBySession.get(key) ?? new Set<string>();
    for (const id of record.requestExecutionIds) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
    if (ids.size === 0) continue;
    futureOwnedRequestIdsBySession.set(key, ids);
    const startTime = replayRunStartTime(record);
    if (startTime === undefined) continue;
    const windows = futureWindowsBySession.get(key) ?? [];
    windows.push({ start: startTime, end: record.timestamp });
    windows.sort((left, right) => left.start - right.start);
    futureWindowsBySession.set(key, windows);
  }
  const futureOwnerKeysBySession = new Map(
    [...futureOwnedRequestIdsBySession].map(
      ([key, ids]) =>
        [
          key,
          JSON.stringify([
            [...ids].sort(),
            futureWindowsBySession.get(key) ?? [],
          ]),
        ] as const,
    ),
  );
  const projectsDir = path.join(
    qwenHomeDir ?? Storage.getGlobalQwenDir(),
    'projects',
  );
  const pathsBySessionId = new Map<string, Set<string>>();
  const scopeProjectKeys = new Map<string, Set<string>>();
  const scope = {
    root: path.dirname(projectsDir),
    pathsBySessionId,
    projectKeysBySession: scopeProjectKeys,
  } satisfies TranscriptScope;
  try {
    if (!fs.existsSync(projectsDir)) return withTranscriptScope([], scope);
  } catch (e) {
    debugLogger.debug(
      `rebuildFromSessionJsonl: cannot access projectsDir: ${e}`,
    );
    return withTranscriptScope([], scope);
  }

  // Cache the exact temporal scope separately for each file, so a bounded
  // supplement cannot borrow a whole-transcript snapshot or disable every
  // unrelated file's ordinary warm read.
  // ファイルごとに正確な時間スコープを分けてキャッシュする。こうすることで、範囲を限定した補完分が
  // トランスクリプト全体のスナップショットを借用したり、無関係なファイルの通常のウォーム読み込みを
  // 無効化したりすることがない。
  // 【補足】キャッシュを使うのは読み取り専用（persist=false）のときだけ。cachedReplayFile() は、
  // 許可されたプロジェクトキーと「将来の実行の所有情報」が一致するエントリだけを返す。
  const useCache = !persist;
  const replayCacheRoot = path.resolve(
    qwenHomeDir ?? Storage.getGlobalQwenDir(),
  );
  const nextCache = useCache ? new Map<string, ReplayCacheEntry>() : null;
  const cachedReplayFile = (
    filePath: string,
    authorizedKeys?: ReadonlySet<string>,
  ): ReplayCacheEntry | undefined => {
    const cached = useCache
      ? getReplayCacheForRoot(replayCacheRoot)?.get(filePath)
      : undefined;
    if (cached && authorizedKeys?.size) {
      const authorized =
        authorizedKeys.size === 1
          ? cached.projectKey === [...authorizedKeys][0]
          : cached.projectKey !== undefined &&
            authorizedKeys.has(cached.projectKey);
      if (!authorized) return undefined;
    }
    if (cached?.projectKey !== undefined) {
      const currentKey = futureOwnerKeysBySession.get(cached.projectKey);
      if (
        cached.futureOwnedRequestIdsKey !== undefined ||
        currentKey !== undefined
      ) {
        if (cached.futureOwnedRequestIdsKey !== currentKey) return undefined;
      }
    }
    return cached;
  };
  let chatsDirs: readonly string[];
  if (projectChatsDirs) {
    chatsDirs = projectChatsDirs;
  } else {
    try {
      chatsDirs = fs
        .readdirSync(projectsDir)
        .map((projDir) => path.join(projectsDir, projDir, 'chats'));
    } catch (e) {
      debugLogger.debug(
        `rebuildFromSessionJsonl: cannot read projectsDir: ${e}`,
      );
      return withTranscriptScope([], scope);
    }
  }

  // 【補足】既知レコードから索引を作る:
  //   - projectKeysBySession: sessionId → そのセッションの「sessionId\0project」キー集合
  //   - maxCumulativeTimestampByKey: キーごとの累積（非 runScoped・非再構築）レコードの最新時刻
  //   - coveredProjectKeysBySession / coveredTranscriptPathsBySession: 既にカバー済みでスキップ可能なキー/パス
  const projectKeysBySession = new Map<string, Set<string>>();
  const coveredProjectKeysBySession = new Map<string, Set<string>>();
  const maxCumulativeTimestampByKey = new Map<string, number>();
  for (const record of knownRecords) {
    const key = projectSessionKey(record);
    const keys =
      projectKeysBySession.get(record.sessionId) ?? new Set<string>();
    keys.add(key);
    projectKeysBySession.set(record.sessionId, keys);
    if (
      record.runScoped !== true &&
      record.transcriptRebuild !== true &&
      Number.isFinite(record.timestamp)
    ) {
      const prior = maxCumulativeTimestampByKey.get(key);
      if (prior === undefined || record.timestamp > prior) {
        maxCumulativeTimestampByKey.set(key, record.timestamp);
      }
    }
    if (skipSessionIds?.has(key)) {
      const coveredKeys =
        coveredProjectKeysBySession.get(record.sessionId) ?? new Set<string>();
      coveredKeys.add(key);
      coveredProjectKeysBySession.set(record.sessionId, coveredKeys);
    }
  }

  const coveredTranscriptPathsBySession = new Map<string, Set<string>>();
  for (const record of knownRecords) {
    if (!record.project || !skipSessionIds?.has(projectSessionKey(record))) {
      continue;
    }
    try {
      const expected = path.join(
        new Storage(record.project, replayCacheRoot).getProjectDir(),
        'chats',
        `${record.sessionId}.jsonl`,
      );
      const paths =
        coveredTranscriptPathsBySession.get(record.sessionId) ??
        new Set<string>();
      paths.add(expected);
      coveredTranscriptPathsBySession.set(record.sessionId, paths);
    } catch {
      // An unknown project/path pair cannot authorize skipping a file replay.
      // 未知のプロジェクト/パスの組では、ファイル再生のスキップを許可できない。
    }
  }
  const skippedSessionIds = new Set(
    [...(skipSessionIds ?? [])].map((key) => key.split('\0')[0]!),
  );
  // Phase 1 — enumerate candidate transcripts in directory order, applying the
  // cheap stat/name filters before any file read.
  // Phase 1 — 候補のトランスクリプトをディレクトリ順に列挙し、ファイルを読む前に安価な
  // stat/名前フィルタを適用する。
  const selectedSessionIds = new Set(
    [...onlySessionIds].map((key) => key.split('\0')[0]!),
  );
  const replayBoundariesByCaller = beforeMsByCallerSession;
  const candidates: Array<{ filePath: string; stats?: fs.Stats }> = [];
  for (const chatsDir of chatsDirs) {
    let files: Array<string | fs.Dirent<string>>;
    if (projectChatsDirs && selectedSessionIds.size > 0) {
      files = [...selectedSessionIds].map((id) => `${id}.jsonl`);
    } else {
      try {
        // The prompt terminal ledger sidecar (<id>.ledger.jsonl) is not a
        // transcript — only real session JSONL files carry usage evidence.
        // プロンプト終端台帳のサイドカー（<id>.ledger.jsonl）はトランスクリプトではない。
        // 利用量の証拠を持つのは本物のセッション JSONL ファイルだけ。
        files = fs
          .readdirSync(chatsDir, { withFileTypes: true })
          .filter(
            (entry) =>
              entry.name.endsWith('.jsonl') &&
              !entry.name.endsWith('.ledger.jsonl'),
          );
      } catch (e) {
        debugLogger.debug(
          `rebuildFromSessionJsonl: cannot read chatsDir ${chatsDir}: ${e}`,
        );
        continue;
      }
    }

    for (const file of files) {
      const fileName = typeof file === 'string' ? file : file.name;
      const fileSessionId = path.basename(fileName, '.jsonl');
      if (selectedSessionIds.size > 0 && !selectedSessionIds.has(fileSessionId))
        continue;

      const filePath = path.join(chatsDir, fileName);
      const paths = pathsBySessionId.get(fileSessionId) ?? new Set<string>();
      const isRegularEntry = typeof file !== 'string' && file.isFile();
      const mightBeCovered =
        (projectKeysBySession.get(fileSessionId)?.size ?? 0) <= 1 &&
        skippedSessionIds.has(fileSessionId);
      if (isRegularEntry) {
        paths.add(filePath);
        pathsBySessionId.set(fileSessionId, paths);
      }
      if (
        mightBeCovered &&
        isRegularEntry &&
        coveredTranscriptPathsBySession.get(fileSessionId)?.has(filePath)
      ) {
        const authorizedKeys = coveredProjectKeysBySession.get(fileSessionId);
        const cached = cachedReplayFile(filePath, authorizedKeys);
        if (
          authorizedKeys?.size === 1 &&
          cached?.projectKey === [...authorizedKeys][0]
        ) {
          let stats: fs.Stats;
          try {
            stats = fs.statSync(filePath);
          } catch (e) {
            debugLogger.debug(
              `rebuildFromSessionJsonl: cannot stat ${filePath}: ${e}`,
            );
            continue;
          }
          candidates.push({ filePath, stats });
          continue;
        }
      }
      let stats: fs.Stats;
      try {
        stats = fs.statSync(filePath);
      } catch (e) {
        debugLogger.debug(
          `rebuildFromSessionJsonl: cannot stat ${filePath}: ${e}`,
        );
        continue;
      }
      // Cheap prefilter: skip non-regular entries here to avoid a wasted
      // open/fstat/close per special file. It is not what keeps the load from
      // wedging — the scan opens with O_NONBLOCK, so no open can block, and the
      // fd-level isFile() recheck in summarizeTranscriptFile is what refuses a
      // non-regular file swapped in after this enumeration.
      //
      // 日本語
      // 安価な事前フィルタ: 非通常エントリはここでスキップし、特殊ファイルごとに無駄な
      // open/fstat/close をしないようにする。読み込みが固まるのを防いでいるのはこれではない —
      // スキャンは O_NONBLOCK で開くので open がブロックすることはなく、この列挙の後に差し替えられた
      // 非通常ファイルを拒否するのは summarizeTranscriptFile 内の fd レベルの isFile() 再確認である。
      if (!stats.isFile()) {
        debugLogger.debug(
          `rebuildFromSessionJsonl: skipping non-regular entry ${filePath}`,
        );
        continue;
      }
      paths.add(filePath);
      pathsBySessionId.set(fileSessionId, paths);
      candidates.push({ filePath, stats });
    }
  }

  // 【補足】候補を実際に再生するものへ絞り込む。既にカバー済みで、キャッシュが同じファイル状態・
  // 境界なしの結果を持っていれば、再生せずキャッシュを次世代へ引き継ぐ。sinceMs（直近の時間窓）より
  // 古いファイルは、補完用に明示的に要求されたもの（supplementalTranscriptPaths）を除いて捨てる。
  const replayCandidates: Array<{
    filePath: string;
    stats: fs.Stats;
    usedSupplementalExemption: boolean;
  }> = [];
  for (const { filePath, stats: priorStats } of candidates) {
    const sessionId = path.basename(filePath, '.jsonl');
    if (
      (projectKeysBySession.get(sessionId)?.size ?? 0) <= 1 &&
      pathsBySessionId.get(sessionId)?.size === 1 &&
      skippedSessionIds.has(sessionId) &&
      !selectedSessionIds.has(sessionId) &&
      coveredTranscriptPathsBySession.get(sessionId)?.has(filePath)
    ) {
      const authorizedKeys = coveredProjectKeysBySession.get(sessionId);
      const cached = cachedReplayFile(filePath);
      const authorizedKey =
        authorizedKeys?.size === 1 ? [...authorizedKeys][0] : undefined;
      const maxCumulative =
        authorizedKey !== undefined
          ? maxCumulativeTimestampByKey.get(authorizedKey)
          : undefined;
      const cachedRecord = cached?.summarized?.record;
      const hasNewerSnapshot =
        (cached?.summarized?.supplements?.length ?? 0) > 0 ||
        (cachedRecord !== undefined &&
          cachedRecord !== null &&
          (maxCumulative === undefined ||
            cachedRecord.timestamp > maxCumulative));
      if (
        authorizedKey !== undefined &&
        cached?.projectKey === authorizedKey &&
        cached.mtimeMs === priorStats?.mtimeMs &&
        cached.size === priorStats?.size &&
        cached.beforeMs === undefined &&
        cached.afterMs === undefined &&
        cached.excludedRequestIdsKey === undefined &&
        cached.futureOwnedRequestIdsKey === undefined &&
        !hasNewerSnapshot
      ) {
        if (nextCache) nextCache.set(filePath, cached);
        continue;
      }
    }
    let stats = priorStats;
    if (!stats) {
      try {
        stats = fs.statSync(filePath);
      } catch (e) {
        debugLogger.debug(
          `rebuildFromSessionJsonl: cannot stat ${filePath}: ${e}`,
        );
        continue;
      }
    }
    if (!stats.isFile()) {
      debugLogger.debug(
        `rebuildFromSessionJsonl: skipping non-regular entry ${filePath}`,
      );
      continue;
    }
    // An explicitly requested run may need an older boundary supplement;
    // unrelated unrecorded transcripts still honor the trailing window.
    // 明示的に要求された実行には、より古い境界の補完分が必要なことがある。無関係で未記録の
    // トランスクリプトは引き続き直近の時間窓に従う。
    const outsideTrailingWindow =
      sinceMs !== undefined && stats.mtimeMs < sinceMs;
    const usedSupplementalExemption =
      outsideTrailingWindow &&
      (supplementalTranscriptPaths?.has(filePath) ?? false);
    if (outsideTrailingWindow && !usedSupplementalExemption) {
      continue;
    }
    replayCandidates.push({ filePath, stats, usedSupplementalExemption });
  }

  // Phase 2 — summarize each candidate (replay-cache hit or selective scan)
  // with bounded concurrency. Summaries are keyed by path so the dedup below
  // can still walk them in directory order.
  // Phase 2 — 各候補を同時実行数を制限しながら要約する（再生キャッシュのヒット、または選択的スキャン）。
  // 要約はパスをキーに保持するので、下の重複排除は引き続きディレクトリ順に辿れる。
  // 【補足】worker を REBUILD_CONCURRENCY 個起動し、共有の cursor から次の候補を取る（ワーカープール方式）。
  // await の間に他の worker が進むが、`cursor++` 自体は同期処理なので同じ候補を 2 回取ることはない。
  // キャッシュは「同じプロジェクトキー・mtime・size・境界値」の場合のみ再利用し、それ以外は再スキャンする。
  const summarizedByPath = new Map<string, TranscriptSummary>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < replayCandidates.length) {
      const { filePath, stats, usedSupplementalExemption } =
        replayCandidates[cursor++]!;
      try {
        let summarized: TranscriptSummary;
        let rejectedSupplemental = false;
        const sessionId = path.basename(filePath, '.jsonl');
        const authorizedKeys = coveredTranscriptPathsBySession
          .get(sessionId)
          ?.has(filePath)
          ? coveredProjectKeysBySession.get(sessionId)
          : undefined;
        const cached = cachedReplayFile(filePath, authorizedKeys);
        const projectKey = cached?.projectKey;
        const scopedBeforeMs = projectKey
          ? beforeMsBySession?.get(projectKey)
          : undefined;
        const cachedProjectRoot = cached?.projectKey?.split('\0')[1];
        const callerBeforeMs =
          currentProjectRoot === undefined ||
          cachedProjectRoot === currentProjectRoot
            ? replayBoundariesByCaller?.get(sessionId)
            : undefined;
        const beforeMs =
          callerBeforeMs === undefined
            ? scopedBeforeMs
            : scopedBeforeMs === undefined
              ? callerBeforeMs
              : Math.min(callerBeforeMs, scopedBeforeMs);
        const afterMs = projectKey
          ? afterMsBySession?.get(projectKey)
          : undefined;
        const excludedRequestIds = projectKey
          ? knownRequestIdsBySession?.get(projectKey)
          : undefined;
        const excludedRequestIdsKey = excludedRequestIds
          ? JSON.stringify([...excludedRequestIds].sort())
          : undefined;
        if (
          cached &&
          cached.projectKey === projectKey &&
          cached.mtimeMs === stats.mtimeMs &&
          cached.size === stats.size &&
          cached.afterMs === afterMs &&
          cached.excludedRequestIdsKey === excludedRequestIdsKey &&
          cached.futureOwnedRequestIdsKey ===
            cached.summarized?.futureOwnedRequestIdsKey &&
          (!usedSupplementalExemption ||
            supplementalTranscriptPaths?.get(filePath) === cached.projectKey) &&
          (cached.beforeMs === beforeMs ||
            (cached.beforeMs === undefined &&
              beforeMs !== undefined &&
              cached.summarized?.record?.transcriptRebuild === true &&
              cached.summarized.hasUnreadableTime !== true &&
              cached.summarized.maxObservedTime !== undefined &&
              cached.summarized.maxObservedTime < beforeMs))
        ) {
          summarized = cached.summarized;
        } else {
          const scopeArgs = {
            beforeMsBySession,
            afterMsBySession,
            knownRequestIdsBySession,
            callerBeforeMs: replayBoundariesByCaller?.get(sessionId),
            callerProjectRoot: currentProjectRoot,
            futureOwnedRequestIdsBySession,
            futureOwnedRequestKeysBySession: futureOwnerKeysBySession,
            futureWindowsBySession,
            expectedSupplementalKey: usedSupplementalExemption
              ? supplementalTranscriptPaths?.get(filePath)
              : undefined,
            rejectedSupplemental: false,
          };
          summarized = await summarizeTranscriptFile(
            filePath,
            beforeMs,
            afterMs,
            excludedRequestIds,
            scopeArgs,
          );
          rejectedSupplemental = scopeArgs.rejectedSupplemental === true;
        }
        if (nextCache && !rejectedSupplemental) {
          nextCache.set(filePath, {
            mtimeMs: stats.mtimeMs,
            size: stats.size,
            projectKey: summarized?.projectKey,
            beforeMs: summarized?.beforeMs ?? beforeMs,
            afterMs: summarized?.afterMs ?? afterMs,
            excludedRequestIdsKey:
              summarized?.excludedRequestIdsKey ?? excludedRequestIdsKey,
            futureOwnedRequestIdsKey: summarized?.futureOwnedRequestIdsKey,
            summarized,
          });
        }
        summarizedByPath.set(filePath, summarized);
      } catch (e) {
        debugLogger.debug(
          `rebuildFromSessionJsonl: failed to process ${filePath}: ${e}`,
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: REBUILD_CONCURRENCY }, () => worker()),
  );

  for (const summarized of summarizedByPath.values()) {
    if (!summarized?.projectKey) continue;
    const separator = summarized.projectKey.indexOf('\0');
    if (separator < 1) continue;
    const sessionId = summarized.projectKey.slice(0, separator);
    const project = summarized.projectKey.slice(separator + 1);
    const keys = scopeProjectKeys.get(sessionId) ?? new Set<string>();
    keys.add(project);
    scopeProjectKeys.set(sessionId, keys);
  }

  // Phase 3 — keep one authoritative record per project/session in directory
  // order. A shared id in another project is not a superseding conversation.
  // Phase 3 — プロジェクト/セッションごとに権威あるレコードを 1 つだけ、ディレクトリ順で残す。
  // 別プロジェクトで同じ ID が使われていても、それは上書きする会話ではない。
  const results: UsageSummaryRecord[] = [];
  const seenSessionIds = new Set<string>();
  for (const { filePath } of replayCandidates) {
    const summarized = summarizedByPath.get(filePath);
    if (!summarized) continue;
    const key = summarized.record
      ? projectSessionKey(summarized.record)
      : filePath;
    if (seenSessionIds.has(key)) continue;
    seenSessionIds.add(key);
    if (summarized.record) results.push(summarized.record);
    if (summarized.supplements) results.push(...summarized.supplements);
  }

  // Swap in the freshly-built cache so entries for transcripts that aged out
  // of the window (or were deleted) are pruned rather than accumulating.
  // 新しく作ったキャッシュに差し替えることで、時間窓から外れた（または削除された）
  // トランスクリプトのエントリが蓄積せずに刈り取られる。
  if (nextCache) setReplayCacheForRoot(replayCacheRoot, nextCache);

  // Persist rebuilt records as a one-time migration so later reads are fast.
  // Read-only callers (e.g. the daemon dashboard, which serves a GET) pass
  // `persist: false` so opening the dashboard never writes to `~/.qwen`.
  // 以後の読み込みを速くするため、再構築したレコードを一度きりのマイグレーションとして永続化する。
  // 読み取り専用の呼び出し元（例: GET を処理するデーモンのダッシュボード）は `persist: false` を
  // 渡すので、ダッシュボードを開いても `~/.qwen` には決して書き込まない。
  // 【補足】書き込まないもの: 実行中のセッション、境界付きで再生したもの、補完分、既にカバー済みの再構築レコード。
  if (persist && results.length > 0) {
    const usagePath = getUsageHistoryPath();
    const persistedCoverage = [...knownRecords];
    for (const record of results) {
      // Skip the in-progress current session: persistSessionUsage() will write
      // its authoritative record on /clear or exit. Writing here would create
      // a permanent duplicate in usage_record.jsonl (issue #4994).
      // 実行中の現在のセッションはスキップする: その権威あるレコードは /clear や終了時に
      // persistSessionUsage() が書く。ここで書くと usage_record.jsonl に恒久的な重複ができる（issue #4994）。
      if (
        skipSessionInRebuild &&
        record.sessionId === skipSessionInRebuild &&
        (!currentProjectRoot || record.project === currentProjectRoot)
      )
        continue;
      if (beforeMsBySession?.has(projectSessionKey(record))) continue;
      if (
        replayBoundariesByCaller?.has(record.sessionId) &&
        (!currentProjectRoot || record.project === currentProjectRoot)
      )
        continue;
      if (record.transcriptSupplement === true) continue;
      if (
        record.transcriptRebuild === true &&
        persistedCoverage.some((existing) =>
          isTranscriptAlreadyCovered(existing, record),
        )
      )
        continue;
      jsonl.writeLineSync(usagePath, record);
      persistedCoverage.push(record);
    }
  }

  return withTranscriptScope(results, scope);
}

/**
 * Collapses repeated records for one session/project pair.
 *
 * Cumulative records (no `runScoped`) carry the conversation's whole spend, so
 * several under one id are copies of it and the last is the most complete:
 * last-wins. That also protects users whose `usage_record.jsonl` already holds
 * duplicates from issue #4994.
 *
 * Run-scoped records carry only their own run's spend, so disjoint windows are
 * separate runs and must all survive — collapsing them would silently drop
 * every run but the last. Coverage candidates are added only after both
 * directions are considered, so a covered bridge cannot remain as an extra
 * request. An ordinary cumulative record loses to a run-scoped one. Transcript reconstructions have separate
 * provenance: disjoint history survives, equal windows duplicate, and a
 * reconstruction that wholly covers a run's window and counters can replace
 * it without adding both. Partially overlapping reconstructions are dropped
 * rather than guessing at unknown overlap. Run boundaries may also limit a
 * reconstruction to events before the earliest run. Those supplements stay
 * in memory rather than becoming a new whole-session authority.
 *
 * 日本語
 * 1 つのセッション/プロジェクトの組に対する重複レコードをまとめる。
 *
 * 累積レコード（`runScoped` なし）は会話全体の消費量を持つので、同じ id の複数レコードはその
 * コピーであり、最後のものが最も完全: 後勝ち（last-wins）。これは issue #4994 により
 * `usage_record.jsonl` に既に重複を抱えているユーザーも守る。
 *
 * 実行単位（run-scoped）のレコードは自分の実行の消費量だけを持つので、時間窓が重ならないものは
 * 別々の実行であり、すべて残さなければならない — まとめてしまうと最後以外のすべての実行が黙って
 * 失われる。カバー候補は両方向を検討した後でのみ追加するので、カバー済みの橋渡しレコードが余分な
 * リクエストとして残ることはない。通常の累積レコードは実行単位のレコードに負ける。トランスクリプト
 * 再構築は別の出自（provenance）を持つ: 重ならない履歴は残り、同じ時間窓は重複とみなし、実行の
 * 時間窓とカウンターを完全に覆う再構築は、両方を足すことなくその実行を置き換えられる。部分的に
 * 重なる再構築は、未知の重なりを推測するのではなく捨てる。実行の境界によって、再構築が最も早い
 * 実行より前のイベントに限定されることもある。そうした補完分は、新たなセッション全体の権威には
 * ならずメモリ内に留まる。
 * 【注意: 実装との差異】この JSDoc は内容上、直下の requestIdsOverlap() ではなく
 * 下の dedupBySessionId() の説明である。requestIdsOverlap() 自体は「2 つのレコードの
 * requestExecutionIds に共通の ID があるか」を返す（どちらかが ID を持たなければ undefined＝判定不能）。
 */
function requestIdsOverlap(
  left: UsageSummaryRecord,
  right: UsageSummaryRecord,
): boolean | undefined {
  if (!left.requestExecutionIds || !right.requestExecutionIds) return undefined;
  const rightIds = new Set(right.requestExecutionIds);
  return left.requestExecutionIds.some((id) => rightIds.has(id));
}

// 【補足】両方の ID 配列が妥当（空文字なし・重複なし）で、共通の ID を持ちつつ、どちらかにしか無い
// ID もある（＝一部だけ重なる）場合に true。
function requestIdsPartiallyOverlap(
  left: UsageSummaryRecord,
  right: UsageSummaryRecord,
): boolean {
  const leftIds = left.requestExecutionIds;
  const rightIds = right.requestExecutionIds;
  if (
    !leftIds?.every((id) => typeof id === 'string' && id.length > 0) ||
    !rightIds?.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return false;
  }
  const shared = new Set(rightIds);
  const uniqueLeft = new Set(leftIds);
  return (
    uniqueLeft.size === leftIds.length &&
    shared.size === rightIds.length &&
    leftIds.some((id) => shared.has(id)) &&
    (leftIds.some((id) => !shared.has(id)) ||
      rightIds.some((id) => !uniqueLeft.has(id)))
  );
}

// 【補足】一方のレコードがもう一方を吸収するとき、スキル集計はより多くを記録している側（totalCalls →
// totalSuccess → totalFail → byName の網羅度の順で比較）を採用して winner に載せ替える。
function withCoveredRunSkills(
  winner: UsageSummaryRecord,
  covered: UsageSummaryRecord,
): UsageSummaryRecord {
  const source = [winner, covered].sort(
    (left, right) =>
      (right.skills?.totalCalls ?? 0) - (left.skills?.totalCalls ?? 0) ||
      (right.skills?.totalSuccess ?? 0) - (left.skills?.totalSuccess ?? 0) ||
      (right.skills?.totalFail ?? 0) - (left.skills?.totalFail ?? 0) ||
      byNameCoverage(right.skills?.byName ?? {}) -
        byNameCoverage(left.skills?.byName ?? {}),
  )[0]!;
  if (source === winner || !source.skills) return winner;
  return {
    ...winner,
    skills: {
      ...source.skills,
      byName: Object.fromEntries(
        Object.entries(source.skills.byName ?? {}).map(([name, metrics]) => [
          name,
          { ...metrics },
        ]),
      ),
    },
  };
}

// Model execution identity does not prove best-effort tool/file telemetry survived.
// モデル実行の ID が一致しても、ベストエフォートのツール/ファイルのテレメトリーが残っている証明にはならない。
// 【補足】そのため、ツール呼び出し数・変更行数についても rebuilt が run 以上であることを別途確認する。
function toolsAndFilesCoverRun(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
): boolean {
  if (
    !rebuilt.tools?.byName ||
    !run.tools?.byName ||
    !rebuilt.files ||
    !run.files
  ) {
    return false;
  }
  return (
    rebuilt.tools.totalCalls >= run.tools.totalCalls &&
    rebuilt.tools.totalSuccess >= run.tools.totalSuccess &&
    rebuilt.tools.totalFail >= run.tools.totalFail &&
    Object.entries(run.tools.byName).every(([name, counters]) => {
      const full = rebuilt.tools.byName[name];
      return (
        full &&
        full.count >= counters.count &&
        full.success >= counters.success &&
        full.fail >= counters.fail
      );
    }) &&
    rebuilt.files.linesAdded >= run.files.linesAdded &&
    rebuilt.files.linesRemoved >= run.files.linesRemoved
  );
}

function rebuildCoversRun(
  rebuilt: UsageSummaryRecord,
  run: UsageSummaryRecord,
  allowLaterStart = false,
): boolean {
  // Exit/persist is a separate clock from the last transcript event.
  // 終了/永続化の時刻は、トランスクリプトの最後のイベントとは別の時計である。
  // 【補足】rebuildCoversRun(): 再構築レコード（rebuilt）が実行レコード（run）を完全に包含するか —
  // 開始時刻・全リクエスト ID・モデルごとの全カウンター・ツール/ファイルがすべて run 以上なら true。
  if (!allowLaterStart && rebuilt.startTime > run.startTime) return false;
  if (
    run.requestExecutionIds &&
    rebuilt.requestExecutionIds &&
    !run.requestExecutionIds.every((id) =>
      rebuilt.requestExecutionIds!.includes(id),
    )
  ) {
    return false;
  }
  if (!!run.requestExecutionIds !== !!rebuilt.requestExecutionIds) return false;
  const fields = [
    'requests',
    'errors',
    'inputTokens',
    'outputTokens',
    'cachedTokens',
    'thoughtsTokens',
    'totalTokens',
  ] as const;
  if (!run.models || !rebuilt.models) return false;
  return (
    Object.entries(run.models).every(([model, counters]) => {
      const full = rebuilt.models[model];
      return (
        full &&
        fields.every((field) => (full[field] ?? 0) >= (counters[field] ?? 0))
      );
    }) && toolsAndFilesCoverRun(rebuilt, run)
  );
}

// 【補足】重複排除の本体（説明は上の requestIdsOverlap() に付いた英語 JSDoc を参照）。
// 「sessionId\0project」キーでグループ化し、グループごとに:
//   1. 実行単位レコードが無ければ、最後の累積レコードか最新の再構築レコードの一方だけを残す。
//   2. 実行単位レコードは、時間窓とリクエスト ID が重なるもの同士だけを統合し、他はすべて残す。
//   3. 最新の再構築/ID 付きスナップショットが実行を包含できるなら、それで置き換える（スキルは実行側から足し戻す）。
//   4. 補完分は、そのリクエスト ID がまだどこにも数えられていない場合だけ追加する。
// 呼び出し元: このファイルの loadUsageHistory()・deduplicateIdentifiedRootHistory() など、
// packages/cli/src/ui/utils/statsDataService.ts、packages/core/src/services/usage-dashboard-service.ts。
export function dedupBySessionId(
  records: UsageSummaryRecord[],
): UsageSummaryRecord[] {
  const groups = new Map<string, UsageSummaryRecord[]>();
  for (const r of records) {
    const key = projectSessionKey(r);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }

  const out: UsageSummaryRecord[] = [];
  for (const group of groups.values()) {
    const runs = group.filter((r) => r.runScoped === true);
    const rebuilt = group.filter(
      (r) => r.transcriptRebuild === true && r.transcriptSupplement !== true,
    );
    const supplements = group.filter((r) => r.transcriptSupplement === true);
    if (runs.length === 0) {
      const last = group[group.length - 1]!;
      const newestRebuild = rebuilt.length
        ? rebuilt.reduce((latest, record) =>
            record.timestamp > latest.timestamp ? record : latest,
          )
        : undefined;
      // Replay can emit a whole snapshot beside its own bounded tail.
      // 再生は、自身の範囲限定の末尾（補完分）と並べて全体のスナップショットも出力することがある。
      const validRequestIds = (ids: readonly string[] | undefined) =>
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.every((id) => typeof id === 'string' && id.length > 0) &&
        new Set(ids).size === ids.length;
      const coversSupplement =
        newestRebuild !== undefined &&
        last.transcriptSupplement === true &&
        validRequestIds(last.requestExecutionIds) &&
        validRequestIds(newestRebuild.requestExecutionIds) &&
        rebuildCoversRun(newestRebuild, last, true);
      if (
        newestRebuild &&
        (newestRebuild.timestamp > last.timestamp || coversSupplement)
      ) {
        out.push(newestRebuild);
      } else {
        out.push(last);
      }
      continue;
    }
    const kept: UsageSummaryRecord[] = [];
    for (const r of runs) {
      let candidateRun = r;
      let keepRun = true;
      for (let i = kept.length - 1; i >= 0; i--) {
        const k = kept[i]!;
        const overlaps = k.startTime < r.timestamp && r.startTime < k.timestamp;
        // Exact windows, including zero-length ones, are duplicate copies.
        // 長さ 0 のものを含め、時間窓が完全に一致するものは重複コピーである。
        const sameWindow =
          k.startTime === r.startTime && k.timestamp === r.timestamp;
        if ((overlaps || sameWindow) && requestIdsOverlap(k, r) !== false) {
          const partialOverlap = requestIdsPartiallyOverlap(k, r);
          if (!partialOverlap || rebuildCoversRun(candidateRun, k, true)) {
            kept.splice(i, 1);
            candidateRun = withCoveredRunSkills(candidateRun, k);
          } else if (rebuildCoversRun(k, candidateRun, true)) {
            kept[i] = withCoveredRunSkills(k, candidateRun);
            keepRun = false;
            break;
          }
        }
      }
      if (keepRun) kept.push(candidateRun);
    }
    const coveringSnapshots = [
      ...rebuilt,
      ...group.filter(
        (record) =>
          record.runScoped !== true &&
          record.transcriptRebuild !== true &&
          record.transcriptSupplement !== true &&
          identifiedConsumptionKey(record) !== undefined,
      ),
    ];
    const latestRebuild = coveringSnapshots.length
      ? coveringSnapshots.reduce((latest, record) =>
          record.timestamp > latest.timestamp ? record : latest,
        )
      : undefined;
    if (latestRebuild) {
      const compatibleRuns: UsageSummaryRecord[] = [];
      const coveredRuns: UsageSummaryRecord[] = [];
      let canKeepRebuild = true;
      for (const run of kept) {
        if (run.requestExecutionIds && latestRebuild.requestExecutionIds) {
          if (rebuildCoversRun(latestRebuild, run)) {
            coveredRuns.push(run);
          } else if (requestIdsOverlap(latestRebuild, run) === false) {
            compatibleRuns.push(run);
          } else if (
            requestIdsPartiallyOverlap(latestRebuild, run) &&
            (latestRebuild.requestExecutionIds?.length ?? 0) >
              (run.requestExecutionIds?.length ?? 0) &&
            rebuildCoversRun(latestRebuild, run, true)
          ) {
            coveredRuns.push(run);
          } else {
            canKeepRebuild = false;
            break;
          }
          continue;
        }
        if (
          run.timestamp === latestRebuild.timestamp &&
          run.startTime === latestRebuild.startTime
        ) {
          canKeepRebuild = false;
          break;
        }
        if (
          run.timestamp <= latestRebuild.startTime ||
          latestRebuild.timestamp <= run.startTime
        ) {
          compatibleRuns.push(run);
        } else if (!rebuildCoversRun(latestRebuild, run)) {
          canKeepRebuild = false;
          break;
        } else {
          coveredRuns.push(run);
        }
      }
      if (canKeepRebuild) {
        if (coveredRuns.length === 0) {
          out.push(latestRebuild);
        } else {
          // Transcript replay has no skill-invocation channel. These known
          // per-run counts are retained instead of discarding the whole
          // reconstruction merely because skills cannot be replayed.
          // トランスクリプト再生にはスキル呼び出しの経路が無い。スキルを再生できないという理由だけで
          // 再構築全体を捨てる代わりに、既知の実行ごとのスキル件数をここで引き継ぐ。
          const skills = {
            totalCalls: latestRebuild.skills?.totalCalls ?? 0,
            totalSuccess: latestRebuild.skills?.totalSuccess ?? 0,
            totalFail: latestRebuild.skills?.totalFail ?? 0,
            byName: Object.assign(
              Object.create(null),
              latestRebuild.skills?.byName,
            ),
          };
          for (const run of coveredRuns) {
            if (!run.skills) continue;
            skills.totalCalls += run.skills.totalCalls;
            skills.totalSuccess += run.skills.totalSuccess;
            skills.totalFail += run.skills.totalFail;
            for (const [name, metrics] of Object.entries(
              run.skills.byName ?? {},
            )) {
              const current = skills.byName[name];
              skills.byName[name] = {
                count: (current?.count ?? 0) + metrics.count,
                success: (current?.success ?? 0) + metrics.success,
                fail: (current?.fail ?? 0) + metrics.fail,
              };
            }
          }
          out.push({ ...latestRebuild, skills });
        }
      }
      out.push(
        ...(canKeepRebuild
          ? compatibleRuns
          : [
              ...(latestRebuild.runScoped !== true &&
              latestRebuild.transcriptRebuild !== true
                ? [latestRebuild]
                : []),
              ...kept,
            ]),
      );
    } else {
      out.push(...kept);
    }
    for (const supplement of supplements) {
      const alreadyCounted = out.some((record) =>
        supplement.requestExecutionIds?.some((id) =>
          record.requestExecutionIds?.includes(id),
        ),
      );
      if (!alreadyCounted) out.push(supplement);
    }
  }

  if (out.length < records.length) {
    debugLogger.debug(
      `dedupBySessionId: removed ${records.length - out.length} duplicate record(s)`,
    );
  }
  return out;
}

// 【補足】「同じ消費の複製か」を判定するための同一性キーを作る。sessionId・project・ソート済み
// リクエスト ID・モデルごとの全カウンターを JSON 文字列にしたもので、2 つのレコードのキーが一致すれば
// 同一の消費のコピーとみなせる。ID 数とリクエスト数が一致しないなど、識別情報が不完全・不正なら undefined。
// 補完分（transcriptSupplement）は対象外。usage-dashboard-service.ts でも使われる。
export function identifiedConsumptionKey(
  record: UsageSummaryRecord,
): string | undefined {
  const ids = record.requestExecutionIds;
  if (
    typeof record.sessionId !== 'string' ||
    record.sessionId.length === 0 ||
    typeof record.project !== 'string' ||
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== 'string' || id.length === 0) ||
    !record.models ||
    typeof record.models !== 'object' ||
    record.transcriptSupplement === true
  ) {
    return undefined;
  }
  let requests = 0;
  const models = Object.entries(record.models)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, metrics]) => {
      if (metrics === null || typeof metrics !== 'object') return undefined;
      const consumption = [
        metrics.requests,
        metrics.errors ?? 0,
        metrics.inputTokens,
        metrics.outputTokens,
        metrics.cachedTokens,
        metrics.thoughtsTokens,
        metrics.totalTokens,
      ];
      if (
        consumption.some((value) => !Number.isSafeInteger(value) || value < 0)
      ) {
        return undefined;
      }
      requests += metrics.requests;
      return [name, ...consumption] as const;
    });
  if (
    models.some((model) => model === undefined) ||
    ids.length !== requests ||
    new Set(ids).size !== ids.length ||
    !Number.isSafeInteger(requests)
  ) {
    return undefined;
  }
  // Matching ID sets do not prove a copy when their consumption differs.
  // ID の集合が一致しても、消費量が異なればコピーである証明にはならない（だから models もキーに含める）。
  return JSON.stringify([
    record.sessionId,
    record.project,
    [...ids].sort(),
    models,
  ]);
}

// 【補足】以下 3 つは「どちらのレコードがより多くの情報を持っているか」を比べるための小さな指標関数。
// byNameCoverage: 名前別カウンターの合計、toolDurationCoverage: ツール実行時間の合計、
// hasFiniteRecordClock: 時刻系フィールドがすべて有限数か。
function byNameCoverage(
  byName:
    | Record<string, { count: number; success: number; fail: number }>
    | undefined,
): number {
  if (!byName || typeof byName !== 'object') return 0;
  return Object.values(byName).reduce(
    (total, metrics) =>
      metrics
        ? total +
          (metrics.count ?? 0) +
          (metrics.success ?? 0) +
          (metrics.fail ?? 0)
        : total,
    0,
  );
}

function toolDurationCoverage(
  tools: UsageSummaryRecord['tools'] | undefined,
): number {
  if (!tools?.byName || typeof tools.byName !== 'object') return 0;
  return Object.values(tools.byName).reduce(
    (total, metrics) => total + (metrics?.totalDurationMs ?? 0),
    0,
  );
}

function hasFiniteRecordClock(record: UsageSummaryRecord): boolean {
  return (
    Number.isFinite(record.timestamp) &&
    Number.isFinite(record.startTime) &&
    Number.isFinite(record.durationMs)
  );
}

// 【補足】複数の履歴配列をまたいで、identifiedConsumptionKey() が一致する（＝同一消費のコピーである）
// レコードを 1 つに統合する。引数の配列を splice でその場で書き換える（破壊的変更）点に注意。
// 統合時は、時刻は権威ある実行レコードから、ツール/ファイル/スキルは最も多く記録している
// レコードから、レイテンシはモデルごとの最大値を採る。
// 戻り値は、runDeltas に含まれていた実行差分のうち統合後も残ったレコードの集合。
// 呼び出し元: reconcileEndedWithFutureDeltas()、packages/core/src/services/usage-dashboard-service.ts。
export function deduplicateIdentifiedRootHistory(
  histories: UsageSummaryRecord[][],
  runDeltas?: ReadonlySet<UsageSummaryRecord>,
  preserveNativeProvenance = false,
): Set<UsageSummaryRecord> {
  const retainedRunDeltas = new Set<UsageSummaryRecord>();
  const groups = new Map<string, UsageSummaryRecord[]>();
  for (const history of new Set(histories)) {
    for (const record of history) {
      const key = identifiedConsumptionKey(record);
      if (key === undefined) continue;
      const group = groups.get(key);
      if (group) group.push(record);
      else groups.set(key, [record]);
    }
  }
  const removed = new Set<UsageSummaryRecord>();
  const replacements = new Map<UsageSummaryRecord, UsageSummaryRecord>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const originals = new Map<UsageSummaryRecord, UsageSummaryRecord>();
    // Only an exact full-consumption match permits treating a native snapshot
    // as a candidate copy of a run-scoped record for this local reduction.
    // 消費全体が完全一致する場合に限り、このローカルな縮約のためにネイティブのスナップショットを
    // 実行単位レコードのコピー候補として扱ってよい。
    // 【補足】元レコードを汚さないようコピーを作り、originals でコピー → 元レコードを逆引きできるようにする。
    const compared = group.map((record) => {
      const copy =
        record.transcriptRebuild === true
          ? { ...record }
          : { ...record, runScoped: true };
      originals.set(copy, record);
      return copy;
    });
    const native = compared.filter(
      (record) => record.transcriptRebuild === true,
    );
    const durable = compared.filter(
      (record) => record.transcriptRebuild !== true,
    );
    const latestValid = (records: UsageSummaryRecord[]) =>
      records
        .filter(hasFiniteRecordClock)
        .reduce<
          UsageSummaryRecord | undefined
        >((latest, record) => (latest === undefined || record.timestamp >= latest.timestamp ? record : latest), undefined);
    const validNative = latestValid(native);
    const selectedNative = validNative ?? native.at(-1);
    const selectedDurable = latestValid(durable) ?? durable.at(-1);
    const reduced = dedupBySessionId([
      ...(selectedDurable ? [selectedDurable] : []),
      ...(selectedNative ? [selectedNative] : []),
    ]);
    if (reduced.length !== 1) continue;
    const reducedRecord = reduced[0]!;
    const original =
      originals.get(reducedRecord) ??
      (reducedRecord.transcriptRebuild === true
        ? selectedNative && originals.get(selectedNative)
        : selectedDurable && originals.get(selectedDurable));
    if (!original) continue;
    const durableOriginal = selectedDurable
      ? originals.get(selectedDurable)
      : undefined;
    const authoritativeRun =
      durableOriginal?.runScoped === true ? durableOriginal : undefined;
    const clockSource =
      authoritativeRun && hasFiniteRecordClock(authoritativeRun)
        ? authoritativeRun
        : hasFiniteRecordClock(reducedRecord)
          ? reducedRecord
          : (validNative ?? reducedRecord);
    const merged = {
      ...reducedRecord,
      timestamp: clockSource.timestamp,
      startTime: clockSource.startTime,
      durationMs: clockSource.durationMs,
      runScoped: authoritativeRun?.runScoped ?? original.runScoped,
      transcriptRebuild: preserveNativeProvenance
        ? original.transcriptRebuild
        : authoritativeRun
          ? authoritativeRun.transcriptRebuild
          : original.transcriptRebuild,
    };
    const toolSource = [...group].sort(
      (a, b) =>
        (b.tools?.totalCalls ?? 0) - (a.tools?.totalCalls ?? 0) ||
        (b.tools?.totalSuccess ?? 0) - (a.tools?.totalSuccess ?? 0) ||
        (b.tools?.totalFail ?? 0) - (a.tools?.totalFail ?? 0) ||
        byNameCoverage(b.tools?.byName ?? {}) -
          byNameCoverage(a.tools?.byName ?? {}) ||
        (b.tools ? toolDurationCoverage(b.tools) : 0) -
          (a.tools ? toolDurationCoverage(a.tools) : 0),
    )[0]!;
    const fileSource = [...group].sort(
      (a, b) =>
        (b.files?.linesAdded ?? 0) +
        (b.files?.linesRemoved ?? 0) -
        ((a.files?.linesAdded ?? 0) + (a.files?.linesRemoved ?? 0)),
    )[0]!;
    const skillSource = [...group].sort(
      (a, b) =>
        (b.skills?.totalCalls ?? 0) - (a.skills?.totalCalls ?? 0) ||
        (b.skills?.totalSuccess ?? 0) - (a.skills?.totalSuccess ?? 0) ||
        (b.skills?.totalFail ?? 0) - (a.skills?.totalFail ?? 0) ||
        byNameCoverage(b.skills?.byName ?? {}) -
          byNameCoverage(a.skills?.byName ?? {}),
    )[0]!;
    merged.tools = {
      totalCalls: toolSource.tools?.totalCalls ?? 0,
      totalSuccess: toolSource.tools?.totalSuccess ?? 0,
      totalFail: toolSource.tools?.totalFail ?? 0,
      byName: Object.fromEntries(
        Object.entries(toolSource.tools?.byName ?? {}).map(
          ([name, metrics]) => [name, { ...metrics }],
        ),
      ),
    };
    merged.files = {
      linesAdded: fileSource.files?.linesAdded ?? 0,
      linesRemoved: fileSource.files?.linesRemoved ?? 0,
    };
    if (skillSource.skills) {
      merged.skills = {
        ...skillSource.skills,
        byName: Object.fromEntries(
          Object.entries(skillSource.skills.byName ?? {}).map(
            ([name, metrics]) => [name, { ...metrics }],
          ),
        ),
      };
    }
    const modelNames = [...group].flatMap((record) =>
      Object.entries(record.models).map(([model]) => model),
    );
    merged.models = Object.fromEntries(
      [...new Set(modelNames)].map((model) => {
        const metrics = reducedRecord.models[model];
        return [
          model,
          {
            ...metrics,
            totalLatencyMs: Math.max(
              ...group.map(
                (record) => record.models[model]?.totalLatencyMs ?? 0,
              ),
            ),
            errorLatencyMs: Math.max(
              ...group.map(
                (record) => record.models[model]?.errorLatencyMs ?? 0,
              ),
            ),
          },
        ];
      }),
    );
    merged.totalLatencyMs = Object.values(merged.models).reduce(
      (total, metrics) => total + (metrics.totalLatencyMs ?? 0),
      0,
    );
    if (merged.runScoped === undefined) delete merged.runScoped;
    if (merged.transcriptRebuild === undefined) delete merged.transcriptRebuild;
    const successfulIdCandidates = group
      .map((record) => record.successfulRequestExecutionIds)
      .filter((ids): ids is string[] => Array.isArray(ids));
    const inheritedIds = successfulIdCandidates[0];
    if (
      inheritedIds &&
      merged.successfulRequestExecutionIds === undefined &&
      new Set(inheritedIds).size === inheritedIds.length &&
      successfulIdCandidates.every(
        (ids) =>
          new Set(ids).size === ids.length &&
          JSON.stringify([...ids].sort()) ===
            JSON.stringify([...inheritedIds].sort()),
      )
    ) {
      merged.successfulRequestExecutionIds = [...inheritedIds];
    }
    replacements.set(group[0]!, merged);
    if (authoritativeRun && runDeltas?.has(authoritativeRun)) {
      retainedRunDeltas.add(merged);
    }
    for (const record of group.slice(1)) removed.add(record);
  }
  for (const history of new Set(histories)) {
    const retained = history
      .filter((record) => !removed.has(record))
      .map((record) => replacements.get(record) ?? record);
    for (const record of retained) {
      if (runDeltas?.has(record)) retainedRunDeltas.add(record);
    }
    history.splice(0, history.length, ...retained);
  }
  return retainedRunDeltas;
}

// 【補足】終了済みのレコード群（records）と、timestamp が読み取り時刻より未来にある
// 実行の差分（futureDeltas）・スナップショット（futureSnapshots）を突き合わせて 1 つの履歴にまとめる。
// 未来側に累積スナップショットがあるセッションの、終了済み側の累積レコードは除外してから結合する。
function reconcileEndedWithFutureDeltas(
  records: UsageSummaryRecord[],
  futureDeltas: UsageSummaryRecord[],
  futureSnapshots: UsageSummaryRecord[],
): UsageSummaryRecord[] {
  const futureDeltaSet = new Set(futureDeltas);
  const future = [...futureSnapshots, ...futureDeltas];
  const retainedRunDeltas = deduplicateIdentifiedRootHistory(
    [future],
    futureDeltaSet,
    true,
  );
  const reducedFuture = dedupBySessionId([
    ...future.filter(
      (record) => !futureDeltaSet.has(record) && !retainedRunDeltas.has(record),
    ),
    ...future.filter((record) => retainedRunDeltas.has(record)),
  ]);
  const cumulativeFutureKeys = new Set(futureSnapshots.map(projectSessionKey));
  const combined = [
    ...dedupBySessionId(
      records.filter(
        (record) =>
          record.transcriptSupplement === true ||
          record.runScoped === true ||
          !cumulativeFutureKeys.has(projectSessionKey(record)),
      ),
    ),
    ...reducedFuture,
  ];
  deduplicateIdentifiedRootHistory([combined], undefined, true);
  return combined;
}

// 【補足】再構築レコードのうち、未来に終わる既知の実行が既に所有しているリクエストしか含まないもの
// （および、それを除外した結果中身が空になったもの）を取り除く。rebuildFromSessionJsonl() の
// 冒頭と同じ基準（timestamp > now）で「未来の実行」を判定する。
function withoutFutureOwnedRebuilds(
  records: readonly UsageSummaryRecord[],
  knownRecords: readonly UsageSummaryRecord[],
  now: number,
): UsageSummaryRecord[] {
  const ownedIds = new Map<string, Set<string>>();
  for (const record of knownRecords) {
    if (
      record.transcriptSupplement === true ||
      !Number.isFinite(record.timestamp) ||
      record.timestamp <= now ||
      !Array.isArray(record.requestExecutionIds) ||
      record.requestExecutionIds.length === 0
    ) {
      continue;
    }
    const key = projectSessionKey(record);
    const ids = ownedIds.get(key) ?? new Set<string>();
    for (const id of record.requestExecutionIds) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
    if (ids.size > 0) ownedIds.set(key, ids);
  }
  if (ownedIds.size === 0) return [...records];
  return records.filter((record) => {
    const ids = ownedIds.get(projectSessionKey(record));
    if (
      ids &&
      futureOwnedReplayRecords.has(record) &&
      (record.requestExecutionIds?.length ?? 0) === 0 &&
      Object.values(record.models).every(
        (model) => model.requests === 0 && (model.errors ?? 0) === 0,
      )
    ) {
      return false;
    }
    if (!ids || !identifiedConsumptionKey(record)) return true;
    return record.requestExecutionIds!.some((id) => !ids.has(id));
  });
}

// 【補足】永続化済みレコードから、トランスクリプト再生の範囲（どのセッションを再生/スキップするか、
// セッションごとの before/after 境界、既知のリクエスト ID）を決めた結果。
// transcriptReplayScope() が作り、rebuildFromSessionJsonl() のオプションに変換される。
interface TranscriptReplayScope {
  onlySessionIds: Set<string>;
  skipSessionIds: Set<string>;
  coveredSessionKeys: Set<string>;
  beforeMsBySession: Map<string, number>;
  afterMsBySession: Map<string, number>;
  knownRequestIdsBySession: Map<string, Set<string>>;
}

// 【補足】永続化済みレコードを 1 件ずつ見て再生範囲を決める。主なルール:
//   - 権威あるスナップショット（終了済みの再構築レコード）や終了済みの累積レコードがあるキー
//     → skipSessionIds（再生不要。ただし onlySessionIds に入ったキーは最後に skip から外す）
//   - 実行単位レコードや未来に終わるレコードがあるキー → onlySessionIds（再生対象に限定）
//   - 実行単位レコードの終了時刻の最大値 → afterMsBySession（それ以降の呼び出しは補完分候補）
//   - 実行単位レコードのリクエスト ID → knownRequestIdsBySession（補完分から除外）
//   - 実行単位レコードの開始時刻の最小値 → beforeMsBySession（それ以降は実行側が記録済みなので再生しない）
// refreshTranscriptSnapshots=true（ライブ読み込み）では、再構築スナップショットも権威とみなさず再生し直す。
function transcriptReplayScope(
  records: UsageSummaryRecord[],
  currentSessionId?: string,
  refreshTranscriptSnapshots = false,
  readNow = Date.now(),
): TranscriptReplayScope {
  const scope: TranscriptReplayScope = {
    onlySessionIds: new Set(),
    skipSessionIds: new Set(),
    coveredSessionKeys: new Set(),
    beforeMsBySession: new Map(),
    afterMsBySession: new Map(),
    knownRequestIdsBySession: new Map(),
  };
  const now = readNow;
  const authoritativeKeys = new Set(
    refreshTranscriptSnapshots
      ? []
      : records
          .filter(
            (record) =>
              record.transcriptRebuild === true &&
              (record.transcriptSupplement === true || record.timestamp <= now),
          )
          .map(projectSessionKey),
  );
  for (const record of records) {
    const key = projectSessionKey(record);
    if (
      record.transcriptSupplement !== true &&
      Number.isFinite(record.timestamp) &&
      record.timestamp > now &&
      !authoritativeKeys.has(key)
    ) {
      scope.onlySessionIds.add(key);
    }
    if (record.runScoped === true && !authoritativeKeys.has(key)) {
      scope.onlySessionIds.add(key);
    }
    if (authoritativeKeys.has(key)) {
      scope.skipSessionIds.add(key);
      scope.beforeMsBySession.delete(key);
      continue;
    }
    if (
      record.runScoped === true &&
      Number.isFinite(record.timestamp) &&
      (!Array.isArray(record.requestExecutionIds) ||
        replayRunStartTime(record) !== undefined)
    ) {
      const previous = scope.afterMsBySession.get(key);
      if (previous === undefined || record.timestamp > previous) {
        scope.afterMsBySession.set(key, record.timestamp);
      }
    }
    if (record.runScoped === true && Number.isFinite(record.timestamp)) {
      // Execution IDs identify consumed responses even without a usable start.
      // 使える開始時刻が無くても、実行 ID によって消費済みの応答を識別できる。
      for (const id of Array.isArray(record.requestExecutionIds)
        ? record.requestExecutionIds
        : []) {
        const known =
          scope.knownRequestIdsBySession.get(key) ?? new Set<string>();
        known.add(id);
        scope.knownRequestIdsBySession.set(key, known);
      }
    }
    if (
      record.runScoped !== true &&
      (record.transcriptRebuild !== true || !refreshTranscriptSnapshots) &&
      record.sessionId !== currentSessionId &&
      (record.transcriptSupplement === true || record.timestamp <= now)
    ) {
      scope.skipSessionIds.add(key);
    }
    const startTime = replayRunStartTime(record);
    if (
      record.runScoped === true &&
      Number.isFinite(record.timestamp) &&
      record.timestamp > now &&
      startTime !== undefined
    ) {
      const previous = scope.beforeMsBySession.get(key);
      if (previous === undefined || startTime < previous) {
        scope.beforeMsBySession.set(key, startTime);
      }
    }
    // A corrupt end cannot truncate ordinary replay with response identity.
    // An identity-less legacy run retains its bounded supplement fallback.
    // 壊れた終了時刻があっても、応答 ID を持つ通常の再生を切り詰めることはできない。
    // ID を持たない旧形式の実行は、範囲限定の補完という代替手段を保持する。
    if (
      record.runScoped === true &&
      (!refreshTranscriptSnapshots || !record.requestExecutionIds) &&
      !authoritativeKeys.has(key) &&
      startTime !== undefined &&
      (refreshTranscriptSnapshots ||
        Number.isFinite(record.timestamp) ||
        record.requestExecutionIds === undefined)
    ) {
      const previous = scope.beforeMsBySession.get(key);
      if (previous === undefined || startTime < previous) {
        scope.beforeMsBySession.set(key, startTime);
      }
    }
  }
  scope.coveredSessionKeys = new Set(
    [...scope.skipSessionIds].filter(
      (key) => !scope.onlySessionIds.has(key) || authoritativeKeys.has(key),
    ),
  );
  for (const key of scope.onlySessionIds) {
    scope.skipSessionIds.delete(key);
  }
  if (currentSessionId) scope.onlySessionIds.add(currentSessionId);
  return scope;
}

// 【補足】CLI の /stats 用に利用量履歴を読み込む（packages/cli/src/ui/utils/statsDataService.ts から呼ばれる）。
//   1. usage_record.jsonl を読み、識別情報が使えるレコードだけ残す。
//   2. 全セッションが既にカバー済みで未来のレコードも無ければ、重複排除して即返す（高速経路）。
//   3. そうでなければ rebuildFromSessionJsonl() でトランスクリプトを再生して不足分を補い、
//      終了済み/未来のレコードを reconcileEndedWithFutureDeltas() で統合して返す。
// skipSessionInRebuild には呼び出し元の実行中セッション ID を渡す（永続化マイグレーションから除外するため）。
export async function loadUsageHistory(
  skipSessionInRebuild?: string,
  options?: {
    persistRebuild?: boolean;
    projectRoot?: string;
    beforeMsBySession?: ReadonlyMap<string, number>;
    readAt?: number;
  },
): Promise<UsageSummaryRecord[]> {
  let persisted: UsageSummaryRecord[] = [];
  let fullHistory: UsageSummaryRecord[] = [];
  try {
    const records = await jsonl.read<UsageSummaryRecord>(getUsageHistoryPath());
    fullHistory = records.filter(hasUsablePersistedIdentity);
    persisted = fullHistory;
  } catch (e) {
    debugLogger.debug(`loadUsageHistory: failed to read usage file: ${e}`);
  }

  const readNow = options?.readAt ?? Date.now();
  const scope = transcriptReplayScope(
    fullHistory,
    skipSessionInRebuild,
    false,
    readNow,
  );
  const scoped = fullHistory.length > 0 && scope.onlySessionIds.size > 0;
  const selectedSessionIds = new Set(
    [...scope.onlySessionIds].map((key) => key.split('\0')[0]!),
  );
  const skippedSessionKeys = scope.coveredSessionKeys;
  // A migrated snapshot from another project does not prove that the active
  // project's own same-id transcript has been inspected.
  // 別プロジェクトから移行されたスナップショットがあっても、実行中プロジェクト自身の同じ ID の
  // トランスクリプトが検査済みであることの証明にはならない。
  const activeProjectIsCovered =
    !skipSessionInRebuild ||
    (options?.projectRoot !== undefined &&
      scope.skipSessionIds.has(
        `${skipSessionInRebuild}\0${options.projectRoot}`,
      ));
  // An empty history needs the original full migration, not a scope limited
  // to the active session. That protects other old transcripts before the
  // in-progress session is excluded from durable migration.
  // 履歴が空の場合は、実行中セッションに限定したスコープではなく、元々の全体マイグレーションが必要。
  // これにより、実行中セッションを永続化マイグレーションから除外する前に、他の古いトランスクリプトを守れる。
  const requestedProjectsAreCovered = [...scope.onlySessionIds].every((key) =>
    key === skipSessionInRebuild
      ? activeProjectIsCovered
      : skippedSessionKeys.has(key),
  );
  if (
    fullHistory.length > 0 &&
    (!scoped || requestedProjectsAreCovered) &&
    activeProjectIsCovered &&
    !fullHistory.some(
      (record) =>
        Number.isFinite(record.timestamp) && record.timestamp > readNow,
    )
  ) {
    const records = dedupBySessionId(persisted);
    const root = Storage.getGlobalQwenDir();
    const pathsBySessionId = new Map<string, Set<string>>();
    for (const record of records) {
      if (!record.runScoped && !record.transcriptRebuild) continue;
      let expectedPath: string;
      try {
        expectedPath = path.join(
          new Storage(record.project, root).getProjectDir(),
          'chats',
          `${record.sessionId}.jsonl`,
        );
        if (!fs.statSync(expectedPath).isFile()) continue;
      } catch {
        continue;
      }
      const paths = pathsBySessionId.get(record.sessionId) ?? new Set<string>();
      paths.add(expectedPath);
      pathsBySessionId.set(record.sessionId, paths);
    }
    return withTranscriptScope(records, {
      root,
      pathsBySessionId,
      projectKeysBySession: projectKeysFromRecords(records),
    });
  }
  const beforeMsBySession = new Map(scope.beforeMsBySession);
  const beforeMsByCallerSession = options?.beforeMsBySession;
  const rebuilt = await rebuildFromSessionJsonl({
    skipSessionInRebuild,
    currentProjectRoot: options?.projectRoot,
    knownRecords: fullHistory,
    skipSessionIds: scope.skipSessionIds,
    onlySessionIds: scoped ? scope.onlySessionIds : undefined,
    projectChatsDirs: scoped
      ? scopedProjectChatsDirs(
          fullHistory,
          selectedSessionIds,
          skipSessionInRebuild,
          options?.projectRoot,
        )
      : undefined,
    beforeMsBySession: beforeMsBySession.size ? beforeMsBySession : undefined,
    beforeMsByCallerSession,
    afterMsBySession: scope.afterMsBySession.size
      ? scope.afterMsBySession
      : undefined,
    knownRequestIdsBySession: scope.knownRequestIdsBySession.size
      ? scope.knownRequestIdsBySession
      : undefined,
    // Scoped supplements are ephemeral, never an authoritative disk migration.
    // スコープ付きの補完分は一時的なもので、権威あるディスクへのマイグレーションには決してしない。
    persist: scoped ? false : (options?.persistRebuild ?? true),
    readAt: readNow,
  });
  // 【補足】読み取り時刻 readNow を境に「終了済み」と「未来（timestamp > readNow）」に分け、
  // 未来側はさらに実行差分（runScoped）とスナップショットに分けてから統合する。
  const endedRebuilt = withoutFutureOwnedRebuilds(
    rebuilt,
    fullHistory,
    readNow,
  );
  const endedPersisted = persisted.filter(
    (record) =>
      record.transcriptSupplement === true ||
      !Number.isFinite(record.timestamp) ||
      record.timestamp <= readNow,
  );
  const futurePersisted = persisted.filter(
    (record) =>
      record.transcriptSupplement !== true &&
      Number.isFinite(record.timestamp) &&
      record.timestamp > readNow,
  );
  const futureDeltas = futurePersisted.filter(
    (record) => record.runScoped === true,
  );
  const futureSnapshots = futurePersisted.filter(
    (record) => record.runScoped !== true,
  );
  const records = reconcileEndedWithFutureDeltas(
    [...endedRebuilt, ...endedPersisted],
    futureDeltas,
    futureSnapshots,
  );
  const transcriptScope = getTranscriptScope(rebuilt);
  return transcriptScope
    ? withTranscriptScope(records, {
        ...transcriptScope,
        projectKeysBySession: projectKeysFromRecords(
          records,
          transcriptScope.projectKeysBySession,
        ),
      })
    : records;
}

// 【補足】usage_record.jsonl をそのまま読む（再生・重複排除なし）。読めなければ空配列。
// usage-dashboard-service.ts と loadUsageHistoryWithLive() から使われる。
export async function loadPersistedUsageHistory(
  qwenHomeDir?: string,
): Promise<UsageSummaryRecord[]> {
  try {
    const records = await jsonl.read<UsageSummaryRecord>(
      path.join(
        qwenHomeDir ?? Storage.getGlobalQwenDir(),
        'usage_record.jsonl',
      ),
    );
    return records.filter(hasUsablePersistedIdentity);
  } catch (error) {
    debugLogger.debug(
      `loadPersistedUsageHistory: failed to read usage file: ${error}`,
    );
    return [];
  }
}

/**
 * Load the durable usage history **and** merge in sessions that were never
 * written to `usage_record.jsonl` — notably daemon / Web Shell sessions (only
 * the TUI `/clear` path persists usage) and any still-in-progress session.
 *
 * Unlike {@link loadUsageHistory}, whose migration supplements only known
 * run-scoped ids when a history file exists, this also considers transcripts
 * with no persisted row. Legacy cumulative records and actual transcript
 * rebuilds remain authoritative snapshots. Run-scoped increments may instead
 * coexist with disjoint earlier transcript history. This is what the daemon
 * usage-dashboard reads so its totals reflect live Web Shell activity.
 * Read-only: never writes `usage_record.jsonl`.
 *
 * The transcript scan is bounded to a trailing window (mtime-based) so an
 * established history does not pay a full cross-project replay on every load.
 *
 * 日本語
 * 永続化済みの利用量履歴を読み込み、**さらに** `usage_record.jsonl` に一度も書かれなかった
 * セッション — 特にデーモン / Web Shell のセッション（利用量を永続化するのは TUI の `/clear` 経路だけ）
 * や、まだ実行中のセッション — をマージする。
 *
 * {@link loadUsageHistory} は、履歴ファイルが存在する場合のマイグレーションで既知の実行単位 ID しか
 * 補完しないが、こちらは永続化された行を持たないトランスクリプトも対象にする。旧形式の累積レコードと
 * 実際のトランスクリプト再構築は権威あるスナップショットのまま。一方、実行単位の増分は、それと
 * 重ならないより古いトランスクリプト履歴と共存できる。デーモンの利用量ダッシュボードはこれを読むので、
 * その合計にはライブの Web Shell の活動が反映される。読み取り専用: `usage_record.jsonl` には決して書かない。
 *
 * トランスクリプトのスキャンは（mtime ベースの）直近の時間窓に制限されるので、履歴が蓄積済みの場合でも
 * 読み込みのたびにプロジェクト横断の全再生を払うことはない。
 * 【注意: 実装との差異】【推測】「利用量を永続化するのは TUI の `/clear` 経路だけ」という記述は古い
 * 可能性がある。現在は packages/cli/src/utils/usage-persistence.ts により終了時・/resume・/branch、
 * および ACP セッションのクローズ時（acpAgent.ts の persistSessionUsageOnClose()）にも永続化される。
 * 呼び出し元: packages/core/src/services/usage-dashboard-service.ts。
 */
export async function loadUsageHistoryWithLive(options?: {
  /**
   * Only replay transcripts touched at/after this epoch-ms. Defaults to a
   * {@link LIVE_REBUILD_WINDOW_DAYS}-day trailing window (covers the dashboard's
   * summary + daily charts; see the constant for the heatmap trade-off).
   *
   * 日本語
   * このエポックミリ秒以降に更新されたトランスクリプトだけを再生する。既定は
   * {@link LIVE_REBUILD_WINDOW_DAYS} 日の直近の時間窓（ダッシュボードの集計と日別グラフをカバーする。
   * ヒートマップとのトレードオフは定数の説明を参照）。
   */
  sinceMs?: number;
  /** Explicit owning root of projects/chats, not the ambient runtime root. （projects/chats を所有するルートを明示する。周囲のランタイムのルートではない） */
  qwenHomeDir?: string;
  /** Already-read durable records for this particular transcript root. （このトランスクリプトルートについて既に読み込んだ永続化済みレコード） */
  persistedRecords?: readonly UsageSummaryRecord[];
  /** Return only replay results when false; durable records still bound replay. （false なら再生結果だけを返す。永続化済みレコードは引き続き再生範囲の制限に使う） */
  includePersistedRecords?: boolean;
  /** Unpartitioned durable-history presence for bounded transcript discovery. （分割前の永続化履歴が存在するか。トランスクリプト探索を時間窓で制限するかの判断に使う） */
  hasPersistedHistory?: boolean;
  /** Keep replay ownership and the ended/future split on the same clock. （再生の所有判定と終了済み/未来の分割を同じ時刻基準で行うための読み取り時刻） */
  readAt?: number;
}): Promise<UsageSummaryRecord[]> {
  const now = options?.readAt ?? Date.now();
  const allPersisted = options?.persistedRecords
    ? [...options.persistedRecords]
    : await loadPersistedUsageHistory(options?.qwenHomeDir);
  const inWindow = (record: UsageSummaryRecord) =>
    record.transcriptSupplement === true ||
    !Number.isFinite(record.timestamp) ||
    record.timestamp <= now;
  const endedPersisted = allPersisted.filter(inWindow);
  const futurePersisted = allPersisted.filter(
    (record) =>
      record.transcriptSupplement !== true &&
      Number.isFinite(record.timestamp) &&
      record.timestamp > now,
  );

  const scope = transcriptReplayScope(allPersisted, undefined, true, now);
  const persistedIds = scope.skipSessionIds;

  // Even with run-scoped records, an incremental live merge still bounds
  // unrecorded transcripts by mtime. Only an empty history uses the original
  // full replay; sinceMs: 0 remains the explicit unbounded escape hatch.
  // 実行単位のレコードがあっても、増分のライブマージでは未記録のトランスクリプトを mtime で制限する。
  // 履歴が空の場合だけ元々の全再生を使う。sinceMs: 0 は、明示的に無制限にするための抜け道として残る。
  const sinceMs =
    options?.sinceMs ??
    ((options?.hasPersistedHistory ?? allPersisted.length > 0)
      ? now - LIVE_REBUILD_WINDOW_DAYS * MS_PER_DAY
      : undefined);
  // 【補足】再生対象（onlySessionIds）の各キーについて、期待されるトランスクリプトパス → キーの対応を作る。
  // これらは時間窓の外でも再生を許可される（補完の例外）。同じパスに別のキーが対応する曖昧な場合は除外する。
  const supplementalTranscriptPaths = new Map<string, string>();
  const ambiguousSupplementalPaths = new Set<string>();
  for (const record of allPersisted) {
    const key = projectSessionKey(record);
    if (!record.project || !scope.onlySessionIds.has(key)) {
      continue;
    }
    try {
      const expected = path.join(
        new Storage(
          record.project,
          options?.qwenHomeDir ?? Storage.getGlobalQwenDir(),
        ).getProjectDir(),
        'chats',
        `${record.sessionId}.jsonl`,
      );
      const existing = supplementalTranscriptPaths.get(expected);
      if (existing !== undefined && existing !== key) {
        supplementalTranscriptPaths.delete(expected);
        ambiguousSupplementalPaths.add(expected);
      } else if (!ambiguousSupplementalPaths.has(expected)) {
        supplementalTranscriptPaths.set(expected, key);
      }
    } catch {
      // An unknown project/path pair cannot grant a replay exemption.
      // 未知のプロジェクト/パスの組には再生の例外を与えられない。
    }
  }

  const rebuilt = await rebuildFromSessionJsonl({
    qwenHomeDir: options?.qwenHomeDir,
    knownRecords: allPersisted,
    persist: false,
    readAt: now,
    sinceMs,
    skipSessionIds: persistedIds,
    supplementalTranscriptPaths,
    beforeMsBySession: scope.beforeMsBySession.size
      ? scope.beforeMsBySession
      : undefined,
    afterMsBySession: scope.afterMsBySession.size
      ? scope.afterMsBySession
      : undefined,
    knownRequestIdsBySession: scope.knownRequestIdsBySession.size
      ? scope.knownRequestIdsBySession
      : undefined,
  });

  // Provenance and window checks preserve disjoint runs per project/session.
  // 出自と時間窓のチェックにより、プロジェクト/セッションごとの重ならない実行は保持される。
  const endedRebuilt = withoutFutureOwnedRebuilds(rebuilt, allPersisted, now);
  const futureDeltas = futurePersisted.filter(
    (record) => record.runScoped === true,
  );
  const futureSnapshots = futurePersisted.filter(
    (record) => record.runScoped !== true,
  );
  const merged = reconcileEndedWithFutureDeltas(
    options?.includePersistedRecords === false
      ? endedRebuilt
      : [...endedRebuilt, ...endedPersisted],
    options?.includePersistedRecords === false ? [] : futureDeltas,
    options?.includePersistedRecords === false ? [] : futureSnapshots,
  );
  const transcriptScope = getTranscriptScope(rebuilt);
  return transcriptScope
    ? withTranscriptScope(merged, {
        ...transcriptScope,
        projectKeysBySession: projectKeysFromRecords(
          merged,
          transcriptScope.projectKeysBySession,
        ),
      })
    : merged;
}

// 【補足】期間指定（TimeRange）を開始/終了の Date に変換する。today はローカル時刻の当日 0 時から、
// week/month は当日 0 時の 7 日前/30 日前から、all はエポック（1970 年）から現在まで。
// statsDataService.ts と usage-dashboard-service.ts からも使われる。
export function getTimeRangeBounds(
  range: TimeRange,
  now: Date = new Date(),
): {
  start: Date;
  end: Date;
} {
  const end = now;
  let start: Date;
  switch (range) {
    case 'today': {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    }
    case 'week': {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7);
      break;
    }
    case 'month': {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30);
      break;
    }
    case 'all':
      start = new Date(0);
      break;
    default:
      start = new Date(0);
      break;
  }
  return { start, end };
}

// 【補足】重複排除済みのレコード群を期間で絞り込み、1 つのレポート（AggregatedReport）に合算する。
// 補完分（transcriptSupplement）はトークン/リクエスト数だけ加算し、セッション数・所要時間・ツール・
// ファイル・スキルには数えない（【推測】補完分は既存の実行に付随する断片であり、独立したセッションではないため）。
// timestamp が不正なレコードは range === 'all' のときだけ含める。
// 呼び出し元: packages/cli/src/ui/utils/statsDataService.ts、packages/core/src/services/usage-dashboard-service.ts。
export function aggregateUsage(
  records: UsageSummaryRecord[],
  range: TimeRange,
): AggregatedReport {
  const { start, end } = getTimeRangeBounds(range);
  const filtered = records.filter((r) => {
    const ts = r.timestamp;
    if (!Number.isFinite(ts)) return range === 'all';
    return ts >= start.getTime() && ts <= end.getTime();
  });

  const models: AggregatedReport['models'] = Object.create(null);
  let totalCalls = 0;
  let totalSuccess = 0;
  let totalFail = 0;
  let totalDurationMs = 0;
  let totalLatencyMs = 0;
  let totalRequests = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  const toolCounts = new Map<
    string,
    { count: number; success: number; fail: number; totalDurationMs: number }
  >();
  const skillCounts = new Map<
    string,
    { count: number; success: number; fail: number }
  >();
  let totalSkillCalls = 0;
  const projectMap = new Map<
    string,
    {
      sessionCount: number;
      totalDurationMs: number;
      totalTokens: number;
    }
  >();

  for (const r of filtered) {
    if (!r.models || !r.tools?.byName || !r.files) continue;
    if (r.transcriptSupplement !== true) {
      totalDurationMs += r.durationMs;
      totalCalls += r.tools.totalCalls;
      totalSuccess += r.tools.totalSuccess;
      totalFail += r.tools.totalFail;
      linesAdded += r.files.linesAdded;
      linesRemoved += r.files.linesRemoved;
    }
    totalLatencyMs += r.totalLatencyMs ?? 0;

    for (const [name, m] of Object.entries(r.models)) {
      totalRequests += m.requests;
      const existing = models[name];
      if (existing) {
        existing.requests += m.requests;
        existing.inputTokens += m.inputTokens;
        existing.outputTokens += m.outputTokens;
        existing.cachedTokens += m.cachedTokens;
        existing.thoughtsTokens += m.thoughtsTokens;
        existing.totalTokens += m.totalTokens;
        existing.totalLatencyMs += m.totalLatencyMs ?? 0;
      } else {
        models[name] = { ...m, totalLatencyMs: m.totalLatencyMs ?? 0 };
      }
    }

    if (r.transcriptSupplement !== true) {
      for (const [name, stats] of Object.entries(r.tools.byName)) {
        const existing = toolCounts.get(name);
        if (existing) {
          existing.count += stats.count;
          existing.success += stats.success;
          existing.fail += stats.fail;
          existing.totalDurationMs += stats.totalDurationMs ?? 0;
        } else {
          toolCounts.set(name, {
            count: stats.count,
            success: stats.success,
            fail: stats.fail,
            totalDurationMs: stats.totalDurationMs ?? 0,
          });
        }
      }
    }

    if (r.skills && r.transcriptSupplement !== true) {
      totalSkillCalls += r.skills.totalCalls;
      for (const [name, s] of Object.entries(r.skills.byName ?? {})) {
        const existing = skillCounts.get(name);
        if (existing) {
          existing.count += s.count;
          existing.success += s.success;
          existing.fail += s.fail;
        } else {
          skillCounts.set(name, {
            count: s.count,
            success: s.success,
            fail: s.fail,
          });
        }
      }
    }

    let sessionTokens = 0;
    for (const m of Object.values(r.models)) {
      sessionTokens += m.totalTokens;
    }
    const proj = projectMap.get(r.project);
    if (proj) {
      proj.sessionCount += r.transcriptSupplement === true ? 0 : 1;
      proj.totalDurationMs +=
        r.transcriptSupplement === true ? 0 : r.durationMs;
      proj.totalTokens += sessionTokens;
    } else {
      projectMap.set(r.project, {
        sessionCount: r.transcriptSupplement === true ? 0 : 1,
        totalDurationMs: r.transcriptSupplement === true ? 0 : r.durationMs,
        totalTokens: sessionTokens,
      });
    }
  }

  const topTools = [...toolCounts.entries()]
    .map(([name, stats]) => ({ name, ...stats }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // Cap like topTools so the aggregate (and the dashboard payload) stays
  // bounded when a range spans many distinct skills.
  // topTools と同様に上限を設け、期間内に多数の異なるスキルがあっても集計結果（とダッシュボードの
  // ペイロード）が一定の大きさに収まるようにする。
  const topSkills = [...skillCounts.entries()]
    .map(([name, s]) => ({ name, ...s }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);

  const projects = [...projectMap.entries()]
    .map(([p, stats]) => ({ path: p, ...stats }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    timeRange: range,
    periodStart: start,
    periodEnd: end,
    sessionCount: filtered.filter((r) => r.transcriptSupplement !== true)
      .length,
    totalDurationMs,
    totalLatencyMs,
    totalRequests,
    models,
    tools: { totalCalls, totalSuccess, totalFail, topTools },
    files: { linesAdded, linesRemoved },
    skills: { totalCalls: totalSkillCalls, topSkills },
    projects,
  };
}
