/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UI 向けのセッション内利用統計（モデル別トークン数・API 遅延/エラー・
// ツール呼び出し回数/成否・ファイル変更行数・スキル実行数・生成速度など）をメモリ上で集計するサービス。
// OpenTelemetry へのエクスポートとは独立しており、/stats ダイアログ、フッターのトークン表示、
// 使用量の永続化（packages/cli/src/utils/usage-persistence.ts）、ワークフローのトークン予算
// （packages/core/src/agents/runtime/workflow-budget.ts）などがここを読む。
// 主な入力経路:
//   - packages/core/src/telemetry/loggers.ts の logApiResponse / logApiError / logToolCall（ほか logApiCancel 等）
//     が addEvent() を呼ぶ（UiEvent 以外の種別は as でキャストして渡されるが、集計対象外として無視される）
//   - セッション再開（resume）時は packages/core/src/services/sessionService.ts / core/client.ts が
//     保存済みイベントを addReplayedEvent() で再生する
// シングルトン uiTelemetryService（ファイル末尾）として共有され、EventEmitter の 'update' イベントで
// UI（React の hooks 等）へ変更を通知する。
import { EventEmitter } from 'node:events';
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';

import { ToolCallDecision } from './tool-call-decision.js';
import type {
  ApiErrorEvent,
  ApiResponseEvent,
  ToolCallEvent,
} from './types.js';
import { MAIN_SOURCE } from '../utils/subagentNameContext.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import { outputIncludesThoughts, outputTokenCount } from './gen-ai-usage.js';

export { MAIN_SOURCE } from '../utils/subagentNameContext.js';

// 【補足】サブエージェント 1 インスタンスの識別情報（呼び出し ID・種別・タスク名）。
export interface UiSubagentIdentity {
  id: string;
  type: string;
  taskName?: string;
}

// 【補足】この集計サービスが受け付けるイベント。API 応答・API エラー・ツール呼び出しの 3 種類だけで、
// 'event.name' の値で判別できる判別可能なユニオン型（discriminated union）にしている。
// さらに Partial<{...}> との交差型で、サブエージェント情報を任意フィールドとして追加している。
export type UiEvent = (
  | (ApiResponseEvent & { 'event.name': typeof EVENT_API_RESPONSE })
  | (ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR })
  | (ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL })
) &
  Partial<{
    subagent_id: string;
    subagent_type: string;
    subagent_task_name: string;
  }>;

export {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';

// 【補足】ツール名ごとの統計。decisions はユーザー承認の内訳（承認/拒否/修正/自動承認）。
// `[ToolCallDecision.ACCEPT]: number` は計算されたプロパティキー（enum の値をキー名に使う）。
export interface ToolCallStats {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  decisions: {
    [ToolCallDecision.ACCEPT]: number;
    [ToolCallDecision.REJECT]: number;
    [ToolCallDecision.MODIFY]: number;
    [ToolCallDecision.AUTO_ACCEPT]: number;
  };
}

export interface SkillCallStats {
  count: number;
  success: number;
  fail: number;
}

export interface SkillMetrics {
  totalCalls: number;
  totalSuccess: number;
  totalFail: number;
  byName: Record<string, SkillCallStats>;
}

export interface GenerationTimingSample {
  model: string;
  /** From sending the request to its first visible output. （リクエスト送信から最初の可視出力まで） */
  ttftMs: number;
  /** From the first to the last visible output. （最初の可視出力から最後の可視出力まで） */
  generationDurationMs: number;
  /** Reasoning counted once. （推論トークンは二重計上せず 1 回だけ数える） */
  outputTokens: number;
}

// 【補足】生成速度（TTFT・生成時間・出力トークン/秒）を算出するための累積値。
// 平均 TTFT = totalTtftMs / timedRequests、出力速度 = totalOutputSpeedTokens / totalOutputSpeedDurationMs のように
// 表示側で割り算して使う。
export interface GenerationMetrics {
  timedRequests: number;
  /** Summed over every timed request. （計時できた全リクエストの合計） */
  totalTtftMs: number;
  /**
   * Generation time of the requests whose window is at least 100 ms. Older
   * clients divide `totalThroughputOutputTokens` by it, so its meaning stays.
   *
   * 日本語
   * 生成時間が 100 ms 以上のリクエストだけの生成時間合計。古いクライアントは `totalThroughputOutputTokens` を
   * これで割るため、意味を変えずに残している。
   */
  totalGenerationDurationMs: number;
  /** Output tokens of the same requests as `totalGenerationDurationMs`. （`totalGenerationDurationMs` と同じリクエスト群の出力トークン数） */
  totalThroughputOutputTokens: number;
  /** Generation time summed over every timed request, like `totalTtftMs`. （`totalTtftMs` と同様、計時できた全リクエストの生成時間合計） */
  totalTimedGenerationDurationMs: number;
  /**
   * Output tokens, reasoning counted once, of the timed requests that
   * reported any. Output speed divides them by `totalOutputSpeedDurationMs`.
   *
   * 日本語
   * 出力トークンを報告した計時済みリクエストの出力トークン合計（推論は 1 回だけ数える）。
   * 出力速度はこれを `totalOutputSpeedDurationMs` で割って求める。
   */
  totalOutputSpeedTokens: number;
  /**
   * TTFT plus generation time of the same requests as
   * `totalOutputSpeedTokens`: each one's time from sending it to its last
   * visible output.
   *
   * 日本語
   * `totalOutputSpeedTokens` と同じリクエスト群の TTFT＋生成時間の合計。つまり各リクエストの
   * 送信から最後の可視出力までの時間。
   */
  totalOutputSpeedDurationMs: number;
  last?: GenerationTimingSample;
}

/**
 * Per-model counters without the nested source breakdown. Used both as the
 * aggregate `ModelMetrics` shape (via extension) and as the value type of the
 * `bySource` map — keeping the type non-recursive.
 *
 * 日本語
 * ソース（呼び出し元）別の入れ子の内訳を持たない、モデル単位のカウンタ。集計用の `ModelMetrics` の形
 * （extends で拡張）としても、`bySource` マップの値の型としても使われ、型が再帰しないようにしている。
 * 【補足】tokens.prompt=入力、candidates=出力、cached=キャッシュヒットした入力、thoughts=推論トークン。
 */
export interface ModelMetricsCore {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
    totalErrorLatencyMs?: number;
  };
  tokens: {
    prompt: number;
    candidates: number;
    total: number;
    cached: number;
    thoughts: number;
  };
}

export interface ModelMetrics extends ModelMetricsCore {
  /**
   * Per-source breakdown. Keys are subagent names, or `MAIN_SOURCE` ("main")
   * for calls originating from the main conversation. Every API call that
   * increments an aggregate counter also increments the matching per-source
   * record so the two views stay consistent.
   *
   * 日本語
   * ソース別の内訳。キーはサブエージェント名、またはメインの会話からの呼び出しなら `MAIN_SOURCE`（"main"）。
   * 集計カウンタを増やす API 呼び出しはすべて、対応するソース別レコードも増やすので、両方の見え方が一致し続ける。
   */
  bySource: Record<string, ModelMetricsCore>;
}

/** One timed, non-internal response, for the per-request speed timeline. （リクエスト単位の速度タイムライン用の、計時済みかつ内部用でない応答 1 件） */
export interface RequestTimingSample {
  /** Event time, epoch ms. （イベント時刻。エポックミリ秒） */
  at: number;
  ttftMs: number;
  /** From the first to the last visible output. （最初の可視出力から最後の可視出力まで） */
  generationMs: number;
  /** Reasoning counted once. （推論トークンは 1 回だけ数える） */
  outputTokens: number;
  /** Subagent that issued the request; absent for the main conversation. （リクエストを発行したサブエージェント。メインの会話なら存在しない） */
  source?: string;
}

/** One failed API call. （失敗した API 呼び出し 1 件） */
export interface RequestFailureSample {
  /** Event time, epoch ms. （イベント時刻。エポックミリ秒） */
  at: number;
  /** HTTP status code, else error type, else `unknown`. （HTTP ステータスコード。無ければエラー種別、それも無ければ `unknown`） */
  kind: string;
  source?: string;
}

/**
 * Model totals for the daemon stats route. Generation timing lives here, not
 * in `ModelMetrics`, because `models` is also written to managed usage records
 * whose model entries are validated against a closed set of keys.
 *
 * 日本語
 * デーモンの統計ルート（stats route）向けのモデル別合計。生成時間の計測値は `ModelMetrics` ではなくここに置く。
 * `models` は管理された使用量レコードにも書き出され、そのモデルエントリは決められたキー集合に対して
 * 検証されるため、余計なキーを足せないからである。
 */
export interface StatsModelMetrics extends ModelMetricsCore {
  generation?: GenerationMetrics;
  /** Most recent timed responses, oldest first, capped at `MAX_TIMING_SAMPLES`. （直近の計時済み応答。古い順で、最大 `MAX_TIMING_SAMPLES` 件） */
  timingSamples?: RequestTimingSample[];
  /** Failed calls by kind, and the most recent ones (oldest first). （種類別の失敗件数と、直近の失敗一覧（古い順）） */
  failures?: {
    byKind: Record<string, number>;
    recent: RequestFailureSample[];
  };
}

/** Per-model response timeline length kept for the stats route. （統計ルート用に保持するモデル別の応答タイムライン長） */
export const MAX_TIMING_SAMPLES = 200;
/** Per-model failure timeline length kept for the stats route. （統計ルート用に保持するモデル別の失敗タイムライン長） */
export const MAX_FAILURE_SAMPLES = 50;

// 【補足】イベントの ISO 時刻文字列をエポックミリ秒に変換する。解析できなければ現在時刻を使う。
function eventTime(event: { 'event.timestamp'?: string }): number {
  const parsed = Date.parse(event['event.timestamp'] ?? '');
  return Number.isFinite(parsed) ? parsed : Date.now();
}

// 【補足】配列末尾に追加し、上限を超えたら先頭（古いもの）から削る。リングバッファ的な使い方。
function pushCapped<T>(list: T[], item: T, cap: number): void {
  list.push(item);
  if (list.length > cap) list.splice(0, list.length - cap);
}

// 【補足】集計結果全体の形。/stats 表示や使用量の永続化に使われる中心的なデータ構造。
//   - models: モデル名 → カウンタ（ソース別内訳付き）
//   - statsModels: デーモン統計ルート用（プロバイダー差を正規化したトークン数・生成速度・失敗履歴）
//   - sourceMeta / sourceMetrics: サブエージェント呼び出しインスタンス単位のメタ情報とカウンタ
//   - tools / files / skills: ツール呼び出し・ファイル変更行数・スキル実行の統計
export interface SessionMetrics {
  models: Record<string, ModelMetrics>;
  /** Provider-normalized model totals exposed by the daemon stats route. （デーモン統計ルートが公開する、プロバイダー差を正規化したモデル別合計） */
  statsModels?: Record<string, StatsModelMetrics>;
  /** Per-event output estimates; absent for models restored from raw-only history. （イベント単位の出力トークン推定値。生データのみの履歴から復元したモデルには存在しない） */
  billableOutputTokens?: Record<
    string,
    { total: number; bySource: Record<string, number> }
  >;
  generation?: GenerationMetrics;
  /**
   * Per-instance subagent metadata (invocation id → business name + agent
   * type).
   *
   * 日本語
   * サブエージェントのインスタンス単位のメタデータ（呼び出し ID → 業務上の名前＋エージェント種別）。
   */
  sourceMeta?: Record<string, { name: string; type: string }>;
  /** Per-instance subagent counters keyed by invocation id. （呼び出し ID をキーにしたサブエージェントのインスタンス単位カウンタ） */
  sourceMetrics?: Record<string, ModelMetricsCore>;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: number;
      [ToolCallDecision.REJECT]: number;
      [ToolCallDecision.MODIFY]: number;
      [ToolCallDecision.AUTO_ACCEPT]: number;
    };
    byName: Record<string, ToolCallStats>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills?: SkillMetrics;
}

const createInitialModelMetricsCore = (): ModelMetricsCore => ({
  api: {
    totalRequests: 0,
    totalErrors: 0,
    totalLatencyMs: 0,
  },
  tokens: {
    prompt: 0,
    candidates: 0,
    total: 0,
    cached: 0,
    thoughts: 0,
  },
});

// `bySource` keys are user-controlled subagent names. Using a prototype-free
// map avoids crashes when a subagent is named after an inherited Object
// member (e.g. `constructor`, `toString`, `hasOwnProperty`), which would
// otherwise short-circuit `!bySource[name]` checks and return the inherited
// prototype member as the "bucket".
// `bySource` のキーはユーザーが決めるサブエージェント名である。プロトタイプを持たないマップを使うことで、
// サブエージェントが Object から継承されたメンバー名（例: `constructor`、`toString`、`hasOwnProperty`）と
// 同じ名前だった場合のクラッシュを防ぐ。さもないと `!bySource[name]` のチェックが素通りし、継承された
// プロトタイプのメンバーが「バケット」として返ってしまう。
// 【補足】Object.create(null) は Java の HashMap に近い「純粋な辞書」を作る JavaScript の定番手法。
const createInitialModelMetrics = (): ModelMetrics => ({
  ...createInitialModelMetricsCore(),
  bySource: Object.create(null) as Record<string, ModelMetricsCore>,
});

/**
 * `structuredClone` copies own properties onto a FRESH object with
 * `Object.prototype` — it does not preserve the null prototype above, so a
 * plain clone silently re-arms the crash that comment describes, permanently,
 * for every `bySource` map it touches. Every snapshot/restore clone goes
 * through here so the guard survives a replay rollback.
 *
 * 日本語
 * `structuredClone` は自身のプロパティを `Object.prototype` を持つ「新しい」オブジェクトへコピーする。
 * 上記の null プロトタイプは保持されないため、素朴に複製すると、上のコメントが説明するクラッシュの危険が、
 * 触れたすべての `bySource` マップで恒久的に復活してしまう。スナップショット/復元の複製はすべてここを通すので、
 * リプレイのロールバック後もこのガードが保たれる。
 * 【注意: 実装との差異】このコメントは内容上 cloneSessionMetrics()（下方）の説明だが、直後にあるのは
 * MAX_TRACKED_EXECUTION_IDS 定数の宣言である（コメントの位置がずれている）。
 */
export const MAX_TRACKED_EXECUTION_IDS = 10_000;

// 【補足】SessionMetrics オブジェクトごとに、集計済みの API 呼び出しの execution_id 集合を保持する。
// WeakMap/WeakSet はキーのオブジェクトが不要になれば GC で自動的に消える（Java の WeakHashMap 相当）。
// SessionMetrics 自体に Set を持たせないのは、structuredClone や JSON 永続化の対象に含めないため【推測】。
// 利用側: packages/core/src/services/usageHistoryService.ts（使用量履歴の重複計上を避ける照合）。
const executionIdsByMetrics = new WeakMap<SessionMetrics, Set<string>>();
const successfulExecutionIdsByMetrics = new WeakMap<
  SessionMetrics,
  Set<string>
>();
// Once a long-lived session exceeds MAX_TRACKED_EXECUTION_IDS distinct ids,
// drop both sets and fall back to conservative matching rather than retaining
// an unbounded set or exposing a truncated partial id list.
// 長時間のセッションで異なる ID が MAX_TRACKED_EXECUTION_IDS 個を超えたら、両方の集合を破棄して
// 保守的な照合にフォールバックする。上限のない集合を持ち続けたり、途中で切れた不完全な ID 一覧を
// 公開したりしないため。
const executionIdsOverflowed = new WeakSet<SessionMetrics>();

// 【補足】集計済み（成功・失敗両方）の execution_id 集合を返す。溢れた後や未記録なら undefined。
export function getRequestExecutionIds(
  metrics: SessionMetrics,
): ReadonlySet<string> | undefined {
  return executionIdsByMetrics.get(metrics);
}

// 【補足】成功した API 呼び出しだけの execution_id 集合を返す。
export function getSuccessfulRequestExecutionIds(
  metrics: SessionMetrics,
): ReadonlySet<string> | undefined {
  return successfulExecutionIdsByMetrics.get(metrics);
}

function overflowExecutionIds(metrics: SessionMetrics): void {
  executionIdsOverflowed.add(metrics);
  executionIdsByMetrics.delete(metrics);
  successfulExecutionIdsByMetrics.delete(metrics);
}

// 【補足】execution_id を記録する。新規 ID で上限に達したら溢れ扱い（overflowExecutionIds）にして以後記録しない。
function recordRequestExecutionId(
  metrics: SessionMetrics,
  executionId: string | undefined,
  successful = false,
): void {
  if (!executionId || executionIdsOverflowed.has(metrics)) return;
  const ids = executionIdsByMetrics.get(metrics) ?? new Set<string>();
  if (!ids.has(executionId) && ids.size >= MAX_TRACKED_EXECUTION_IDS) {
    overflowExecutionIds(metrics);
    return;
  }
  ids.add(executionId);
  executionIdsByMetrics.set(metrics, ids);
  if (successful) {
    const successfulIds =
      successfulExecutionIdsByMetrics.get(metrics) ?? new Set<string>();
    if (
      !successfulIds.has(executionId) &&
      successfulIds.size >= MAX_TRACKED_EXECUTION_IDS
    ) {
      overflowExecutionIds(metrics);
      return;
    }
    successfulIds.add(executionId);
    successfulExecutionIdsByMetrics.set(metrics, successfulIds);
  }
}

// 【補足】SessionMetrics の深いコピー。手順:
//   1. structuredClone で丸ごと複製
//   2. WeakMap 側の execution_id 集合（と溢れフラグ）を複製先にも引き継ぐ
//   3. ユーザー由来のキーを持つ各マップ（models, bySource, sourceMeta 等）を Object.create(null) ベースに作り直す
const cloneSessionMetrics = (metrics: SessionMetrics): SessionMetrics => {
  const clone = structuredClone(metrics);
  if (executionIdsOverflowed.has(metrics)) {
    executionIdsOverflowed.add(clone);
  } else {
    const executionIds = executionIdsByMetrics.get(metrics);
    if (executionIds) {
      executionIdsByMetrics.set(clone, new Set(executionIds));
    }
    const successfulExecutionIds = successfulExecutionIdsByMetrics.get(metrics);
    if (successfulExecutionIds) {
      successfulExecutionIdsByMetrics.set(
        clone,
        new Set(successfulExecutionIds),
      );
    }
  }
  clone.models = Object.assign(
    Object.create(null) as SessionMetrics['models'],
    clone.models,
  );
  for (const model of Object.values(clone.models)) {
    model.bySource = Object.assign(
      Object.create(null) as Record<string, ModelMetricsCore>,
      model.bySource,
    );
  }
  if (clone.sourceMeta) {
    clone.sourceMeta = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['sourceMeta']>,
      clone.sourceMeta,
    );
  }
  if (clone.sourceMetrics) {
    clone.sourceMetrics = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['sourceMetrics']>,
      clone.sourceMetrics,
    );
  }
  if (clone.statsModels) {
    clone.statsModels = Object.assign(
      Object.create(null) as NonNullable<SessionMetrics['statsModels']>,
      clone.statsModels,
    );
    for (const model of Object.values(clone.statsModels)) {
      if (model.failures) {
        model.failures.byKind = Object.assign(
          Object.create(null) as Record<string, number>,
          model.failures.byKind,
        );
      }
    }
  }
  if (clone.billableOutputTokens) {
    clone.billableOutputTokens = Object.assign(
      Object.create(null) as NonNullable<
        SessionMetrics['billableOutputTokens']
      >,
      clone.billableOutputTokens,
    );
    for (const model of Object.values(clone.billableOutputTokens)) {
      model.bySource = Object.assign(
        Object.create(null) as Record<string, number>,
        model.bySource,
      );
    }
  }
  return clone;
};

const createInitialSkillMetrics = (): SkillMetrics => ({
  totalCalls: 0,
  totalSuccess: 0,
  totalFail: 0,
  byName: {},
});

/**
 * Shortest generation window in the legacy `totalGenerationDurationMs` and
 * `totalThroughputOutputTokens` sums.
 *
 * 日本語
 * 旧来の `totalGenerationDurationMs` と `totalThroughputOutputTokens` の合計に含める最短の生成時間幅。
 * 【補足】極端に短い生成時間で割るとトークン/秒が異常に大きくなるため、100 ms 未満は除外する。
 */
const LEGACY_MIN_THROUGHPUT_WINDOW_MS = 100;

const createInitialGenerationMetrics = (): GenerationMetrics => ({
  timedRequests: 0,
  totalTtftMs: 0,
  totalGenerationDurationMs: 0,
  totalThroughputOutputTokens: 0,
  totalTimedGenerationDurationMs: 0,
  totalOutputSpeedTokens: 0,
  totalOutputSpeedDurationMs: 0,
});

// 【補足】プロバイダー差を吸収した合計トークン数。total が報告されていればそれを使い、無ければ
// 入力（無ければキャッシュ分）＋出力＋（出力に推論が含まれない方式なら）推論トークン、で組み立てる。
const getEventTotalTokenCount = (event: ApiResponseEvent): number => {
  if (event.total_token_count > 0) return event.total_token_count;
  const input =
    event.input_token_count > 0
      ? event.input_token_count
      : event.cached_content_token_count;
  return (
    input +
    event.output_token_count +
    (outputIncludesThoughts(event.auth_type) ? 0 : event.thoughts_token_count)
  );
};

// 【補足】課金対象の出力トークン数（推論を二重計上しない）。判定ロジックは gen-ai-usage.ts の outputTokenCount()。
const getEventBillableOutputTokens = (event: ApiResponseEvent): number =>
  outputTokenCount(
    {
      input: event.input_token_count,
      output: event.output_token_count,
      thoughts: event.thoughts_token_count,
      total: event.total_token_count,
    },
    event.auth_type,
  );

// 【補足】subagent_id を持たない古いイベント向けに、prompt_id からサブエージェント ID を推定する。
// 旧形式の prompt_id は `<sessionId>#<subagentId>#<round>`（round は数字）だったため、それを分解して照合する。
const getLegacySubagentId = (
  event: { prompt_id?: string; subagent_name?: string },
  sessionId?: string,
): string | undefined => {
  if (
    !sessionId ||
    !event.subagent_name ||
    !event.prompt_id ||
    isInternalPromptId(event.prompt_id)
  ) {
    return undefined;
  }

  const parts = event.prompt_id.split('#');
  if (parts.length !== 3) return undefined;

  const [promptSessionId, subagentId, round] = parts;
  return promptSessionId === sessionId && subagentId && /^\d+$/.test(round)
    ? subagentId
    : undefined;
};

// 【補足】空の集計オブジェクトを生成する（各カウンタ 0）。
const createInitialMetrics = (): SessionMetrics => ({
  models: Object.create(null) as SessionMetrics['models'],
  tools: {
    totalCalls: 0,
    totalSuccess: 0,
    totalFail: 0,
    totalDurationMs: 0,
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: 0,
      [ToolCallDecision.REJECT]: 0,
      [ToolCallDecision.MODIFY]: 0,
      [ToolCallDecision.AUTO_ACCEPT]: 0,
    },
    byName: {},
  },
  files: {
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
  },
  skills: createInitialSkillMetrics(),
});

/**
 * The slice of telemetry state a session-swap replay overwrites.
 *
 * `LlmClient.initialize()` takes this snapshot immediately before it
 * replays an incoming session's stored history — it is the only caller that
 * knows whether a replay is about to happen (the decision is the client's
 * private `initializedSessionId`, not the config session id). Everything
 * after that replay can still fail: the rest of initialization,
 * background-agent recovery, building the resumed history, the UI swap. The
 * `/resume` and `/branch` catch blocks roll core back to the old session,
 * but this service has no subtraction API — `resetSession` clears one bucket
 * and `reset()` would take the surviving session's live data with it — so an
 * abandoned swap would otherwise leak a full copy of the dead session's
 * history into the process-wide totals for the life of the process, and
 * `persistSessionUsage` would later write that inflated figure out (#9833).
 *
 * Callers never take or restore snapshots directly; they open a swap
 * transaction on `LlmClient` (`beginTelemetrySwap`), which owns the
 * snapshot for exactly one swap and settles or aborts it.
 * Restore overwrites rather than subtracts, so it is safe to apply after a
 * rollback has already replayed something else on top (the `/branch`
 * rollback re-initializes the parent session).
 *
 * 日本語
 * セッション切り替え時のリプレイ（replay）が上書きするテレメトリ状態の一部分。
 *
 * `LlmClient.initialize()` は、到着したセッションの保存済み履歴をリプレイする直前にこのスナップショットを取る。
 * リプレイが行われるかを知っているのはそこだけである（判定はクライアント内部の `initializedSessionId` で行い、
 * config のセッション ID ではない）。リプレイ後の処理はまだ失敗しうる: 残りの初期化、バックグラウンド
 * エージェントの復旧、再開履歴の構築、UI の切り替え。`/resume` と `/branch` の catch ブロックは core を元の
 * セッションへ戻すが、このサービスには減算 API がない（`resetSession` は 1 つのバケットを消すだけで、`reset()`
 * では生き残っているセッションのライブデータまで消える）。そのため、放棄された切り替えは死んだセッションの
 * 履歴の完全なコピーをプロセス全体の合計にプロセス終了まで漏らし続け、後で `persistSessionUsage` がその
 * 水増しされた値を書き出してしまう（#9833）。
 *
 * 呼び出し側がスナップショットを直接取得・復元することはない。`LlmClient` 上で切り替えトランザクション
 * （`beginTelemetrySwap`）を開き、それが 1 回の切り替えについてスナップショットを所有して、確定または中止する。
 * 復元は減算ではなく上書きなので、ロールバックが既に別のものを上にリプレイした後で適用しても安全である
 * （`/branch` のロールバックは親セッションを再初期化する）。
 * 【補足】呼び出し元: packages/core/src/core/client.ts（snapshotForReplay / restoreFromReplaySnapshot）。
 */
export interface UiTelemetryReplaySnapshot {
  readonly metrics: SessionMetrics;
  readonly liveMetrics: SessionMetrics;
  readonly sessionStartTime: Date;
  readonly runStartTime: Date;
  readonly sessionId: string;
  /** Absent when the session had no bucket yet — restore removes it again. （そのセッションにまだバケットが無かった場合は存在しない。復元時に再び削除される） */
  readonly sessionMetrics: SessionMetrics | undefined;
  readonly sessionLiveMetrics: SessionMetrics | undefined;
  readonly sessionRunStartTime: Date | undefined;
  readonly sessionOutputBaseline: number | undefined;
  readonly sessionWasClosed: boolean;
  /**
   * The session the process was on when the replay began — the one a failed
   * swap rolls back to. Absent when no session was initialized yet (the
   * process's first replay). The `/branch` rollback's own re-initialize
   * replays this session, and that replay's `resetSession` wipes its live
   * bucket; only what the transcript persists comes back. Restore puts the
   * captured bucket back so in-memory-only state (skill invocations are
   * never persisted) survives the round trip.
   *
   * 日本語
   * リプレイ開始時にプロセスが乗っていたセッション。切り替えが失敗したときに戻る先。まだセッションが
   * 初期化されていなかった場合（プロセス最初のリプレイ）は存在しない。`/branch` のロールバック自身の
   * 再初期化はこのセッションをリプレイし、そのリプレイの `resetSession` がライブバケットを消す。戻ってくるのは
   * トランスクリプトに永続化された分だけである。復元時に取得しておいたバケットを戻すことで、メモリ上にしかない
   * 状態（スキル実行は永続化されない）が往復後も残る。
   */
  readonly outgoingSessionId?: string;
  /** Absent when the outgoing session had no bucket yet — restore removes it. （離脱元セッションにまだバケットが無かった場合は存在しない。復元時に削除される） */
  readonly outgoingSessionMetrics?: SessionMetrics | undefined;
  readonly outgoingSessionLiveMetrics?: SessionMetrics | undefined;
  readonly outgoingSessionRunStartTime?: Date | undefined;
  readonly outgoingSessionOutputBaseline?: number | undefined;
  readonly outgoingSessionWasClosed?: boolean;
  readonly lastPromptTokenCount: number;
  readonly lastCachedContentTokenCount: number;
}

// 【補足】集計サービス本体。Node.js の EventEmitter を継承し、集計が変わるたび 'update' を emit する
// （Java の Observer パターンに相当）。`#metrics` のような # 付きフィールドは ECMAScript のプライベート
// フィールドで、TypeScript の private と違い実行時にも外部から参照できない。
// 状態は 3 層で持つ:
//   1. #metrics: プロセス全体の表示用合計（リプレイ分も含む）
//   2. #liveMetrics: このプロセスで実際に発生した分だけ（永続化・課金用。リプレイ分を除く）
//   3. #sessionMetrics / #sessionLiveMetrics: セッション ID 別の同様のバケット（デーモン/ACP の複数セッション用）
// #closedSessions は削除済みセッションの ID を最大 1000 件記憶し、遅れて届いたイベントで復活しないようにする。
export class UiTelemetryService extends EventEmitter {
  static readonly #MAX_CLOSED_SESSIONS = 1000;
  #metrics: SessionMetrics = createInitialMetrics();
  #liveMetrics: SessionMetrics = createInitialMetrics();
  #sessionMetrics: Map<string, SessionMetrics> = new Map();
  #sessionLiveMetrics: Map<string, SessionMetrics> = new Map();
  #sessionRunStartTimes: Map<string, Date> = new Map();
  #sessionOutputBaselines: Map<string, number> = new Map();
  #closedSessions: Set<string> = new Set();
  #lastPromptTokenCount = 0;
  #lastCachedContentTokenCount = 0;
  /** Display/session lifetime. Kept intact when a new run begins. （表示上のセッションの存続期間。新しい実行（run）が始まってもそのまま保つ） */
  #sessionStartTime: Date = new Date();
  /** Lifetime of the usage counters written for the active run. （現在の実行について書き出す使用量カウンタの存続期間） */
  #runStartTime: Date = new Date();

  // 【補足】ライブ（今このプロセスで発生した）イベントを集計する。loggers.ts から呼ばれる。
  addEvent(event: UiEvent, sessionId?: string) {
    this.#record(event, sessionId, true);
  }

  /**
   * Accumulates a stored event that a resume replayed. It counts toward the
   * display aggregate — a resumed session's `/stats` legitimately shows the
   * conversation's history — but not toward {@link getLiveMetrics}, because
   * those tokens were spent by an earlier run and were already persisted then.
   * Billing them again is what made a seven-minute resume of a long
   * conversation look like it spent the whole conversation's tokens.
   *
   * 日本語
   * 再開（resume）時にリプレイされた保存済みイベントを集計する。表示用の合計には含める（再開したセッションの
   * `/stats` が会話の履歴を示すのは正当）が、{@link getLiveMetrics} には含めない。それらのトークンは以前の実行で
   * 消費され、その時点で既に永続化されているからである。これを再び課金対象にしていたせいで、長い会話を
   * 7 分間再開しただけで会話全体のトークンを消費したように見えていた。
   */
  addReplayedEvent(event: UiEvent, sessionId?: string) {
    this.#record(event, sessionId, false);
  }

  #getOrCreateSessionLiveMetrics(sessionId: string): SessionMetrics {
    let liveBucket = this.#sessionLiveMetrics.get(sessionId);
    if (!liveBucket) {
      liveBucket = createInitialMetrics();
      this.#sessionLiveMetrics.set(sessionId, liveBucket);
      this.#sessionRunStartTimes.set(sessionId, new Date());
    }
    return liveBucket;
  }

  // 【補足】集計の共通処理。対象外のイベント種別なら何もしない（#accumulateEvent が false）。
  // 全体 → （live なら）ライブ全体 → セッション別 → （live なら）セッション別ライブ の順に加算し、最後に 'update' を通知。
  // 閉じたセッション宛てのイベントはセッション別バケットには加算しない。
  #record(event: UiEvent, sessionId: string | undefined, live: boolean) {
    if (!this.#accumulateEvent(this.#metrics, event)) return;
    if (live) this.#accumulateEvent(this.#liveMetrics, event);

    if (sessionId && !this.#closedSessions.has(sessionId)) {
      if (!this.#sessionMetrics.has(sessionId)) {
        this.#sessionMetrics.set(sessionId, createInitialMetrics());
      }
      this.#accumulateEvent(
        this.#sessionMetrics.get(sessionId)!,
        event,
        sessionId,
      );
      if (live) {
        this.#accumulateEvent(
          this.#getOrCreateSessionLiveMetrics(sessionId),
          event,
        );
      }
    }

    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      event,
    });
  }

  getMetrics(): SessionMetrics {
    return this.#metrics;
  }

  /**
   * Usage this process produced itself, excluding history a resume replayed.
   * This is what cross-session usage history persists; with no replay it is
   * field-for-field identical to {@link getMetrics}.
   *
   * 日本語
   * このプロセス自身が生み出した使用量（再開時にリプレイされた履歴を除く）。セッションをまたぐ使用量履歴として
   * 永続化されるのはこちら。リプレイがなければ {@link getMetrics} とフィールド単位で同一になる。
   */
  getLiveMetrics(): SessionMetrics {
    return this.#liveMetrics;
  }

  /** Starts a new run without restarting the conversation's wall clock. （会話の経過時間の時計はリセットせずに、新しい実行を開始する） */
  resetLiveMetrics(): void {
    this.#liveMetrics = createInitialMetrics();
    this.#runStartTime = new Date();
  }

  getMetricsForSession(sessionId: string): SessionMetrics {
    return this.#sessionMetrics.get(sessionId) ?? createInitialMetrics();
  }

  /**
   * Usage produced live for a single session in this process, excluding
   * replayed or restored transcript history. Used by multi-session daemon/ACP
   * teardown to persist only that session's own delta.
   *
   * 日本語
   * このプロセス内で 1 セッションについてライブに発生した使用量（リプレイ/復元したトランスクリプト履歴を除く）。
   * マルチセッションのデーモン/ACP の終了処理で、そのセッション自身の差分だけを永続化するために使う。
   */
  getLiveMetricsForSession(sessionId: string): SessionMetrics | undefined {
    return this.#sessionLiveMetrics.get(sessionId);
  }

  getRunStartTimeForSession(sessionId: string): Date | undefined {
    return this.#sessionRunStartTimes.get(sessionId);
  }

  /**
   * Output tokens this session has been charged for so far, across every
   * model and every source — the main loop and every subagent, because each
   * content generator logs its API responses under the session that owns it.
   * Read straight from the live bucket (no clone): the workflow token budget
   * polls it on every `agent()` dispatch.
   *
   * 日本語
   * このセッションでこれまでに課金された出力トークン数。全モデル・全ソース（メインループとすべての
   * サブエージェント）を合算する。各コンテンツジェネレーターは自分を所有するセッションの下で API 応答を
   * ログ出力するためである。ライブバケットから直接読む（複製しない）: ワークフローのトークン予算は
   * `agent()` をディスパッチするたびにこれをポーリングするため。
   * 【補足】ベースライン（restoreSessionOutputTokensBaseline で復元された過去分）＋モデル別の出力トークン合計。
   */
  getTotalOutputTokens(sessionId: string): number {
    const metrics = this.#sessionMetrics.get(sessionId);
    let total = this.#sessionOutputBaselines.get(sessionId) ?? 0;
    for (const model of Object.values(metrics?.models ?? {})) {
      total += model.tokens.candidates;
    }
    return total;
  }

  // 【補足】永続化されていた出力トークン合計を復元する。現在値より大きいときだけ、その差分をベースラインに足す
  // （値を減らすことはしない）。不正な数値（NaN・負数・安全な整数範囲外）は無視する。
  // 呼び出し元: packages/core/src/managed-runtime/managed-session-diagnostics.ts。
  restoreSessionOutputTokensBaseline(sessionId: string, total: number): void {
    if (!Number.isFinite(total) || total < 0 || total > Number.MAX_SAFE_INTEGER)
      return;
    const current = this.getTotalOutputTokens(sessionId);
    if (total > current)
      this.#sessionOutputBaselines.set(
        sessionId,
        (this.#sessionOutputBaselines.get(sessionId) ?? 0) + total - current,
      );
    this.#closedSessions.delete(sessionId);
  }

  restoreSessionModelMetrics(
    sessionId: string,
    models: SessionMetrics['models'],
  ): void {
    const restoredTotal = Object.values(models).reduce(
      (total, model) => total + model.tokens.candidates,
      0,
    );
    // A warm owner already includes these requests. A cold owner restores
    // the Session ledger without charging historical requests to this process.
    // ウォームな所有者（既に集計済みのプロセス）はこれらのリクエストを含んでいる。コールドな所有者は、
    // 過去のリクエストをこのプロセスに課金せずにセッションの台帳（ledger）を復元する。
    // 【補足】セッション別バケット（#sessionMetrics）だけを書き換え、#liveMetrics には加算しない点が重要。
    if (this.getTotalOutputTokens(sessionId) >= restoredTotal) return;
    const metrics =
      this.#sessionMetrics.get(sessionId) ?? createInitialMetrics();
    metrics.models = cloneSessionMetrics({
      ...createInitialMetrics(),
      models,
    }).models;
    // Raw history has no per-event convention. Never replace its full estimate
    // with an authoritative count containing only subsequent live requests.
    // 生の履歴にはイベント単位の計数規約がない。その全体推定値を、以後のライブリクエストだけを含む
    // 「正式な」カウントで置き換えてはならない（そのため billableOutputTokens を削除しておく）。
    delete metrics.billableOutputTokens;
    this.#sessionMetrics.set(sessionId, metrics);
    this.#closedSessions.delete(sessionId);
  }

  // 【補足】スキル実行を集計する。loggers.ts の recordSkillInvocation() から呼ばれる
  // （その呼び出し元は packages/core/src/tools/skill.ts）。
  recordSkillInvocation(
    skillName: string,
    success: boolean,
    sessionId?: string,
  ): void {
    this.#accumulateSkillInvocation(this.#metrics, skillName, success);
    // Skill invocations are never replayed from a transcript, so every one of
    // them belongs to this run and must reach the persisted counters too.
    // スキル実行はトランスクリプトからリプレイされることがないので、すべてこの実行に属し、
    // 永続化されるカウンタにも必ず反映しなければならない。
    this.#accumulateSkillInvocation(this.#liveMetrics, skillName, success);

    if (sessionId && !this.#closedSessions.has(sessionId)) {
      if (!this.#sessionMetrics.has(sessionId)) {
        this.#sessionMetrics.set(sessionId, createInitialMetrics());
      }
      this.#accumulateSkillInvocation(
        this.#sessionMetrics.get(sessionId)!,
        skillName,
        success,
      );
      this.#accumulateSkillInvocation(
        this.#getOrCreateSessionLiveMetrics(sessionId),
        skillName,
        success,
      );
    }

    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
    });
  }

  getLastPromptTokenCount(): number {
    return this.#lastPromptTokenCount;
  }

  // 【補足】直近のプロンプトのトークン数（＝現在のコンテキスト使用量の目安）。UI のコンテキスト残量表示に使われる。
  setLastPromptTokenCount(lastPromptTokenCount: number): void {
    this.#lastPromptTokenCount = lastPromptTokenCount;
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
    });
  }

  getSessionStartTime(): Date {
    return this.#sessionStartTime;
  }

  /** Clock for the displayed conversation, independent of the current run. （現在の実行とは独立した、表示中の会話の時計） */
  setSessionStartTime(startTime: Date, sessionId?: string): void {
    this.#sessionStartTime = new Date(startTime);
    // The initial UI subscription can predate replay's clock binding.
    // UI の最初の購読がリプレイによる時計の設定より前に行われることがあるため、ここでも update を通知する。
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: sessionId,
    });
  }

  /** Start of the active run for persisted usage records, not the UI clock. （永続化される使用量レコード用の、現在の実行の開始時刻。UI の時計ではない） */
  getRunStartTime(): Date {
    return this.#runStartTime;
  }

  getLastCachedContentTokenCount(): number {
    return this.#lastCachedContentTokenCount;
  }

  setLastCachedContentTokenCount(count: number): void {
    this.#lastCachedContentTokenCount = count;
  }

  /**
   * Captures everything a session replay is about to overwrite, so a session
   * swap that fails after replaying can put the state back. See
   * {@link UiTelemetryReplaySnapshot} for why a snapshot is the only
   * compensation available (no subtraction API).
   *
   * `outgoingSessionId` is the session the process was on when the replay
   * begins — the swap transaction's begin-time `outgoingHint`, falling back
   * to `LlmClient.initializedSessionId`. An earlier failed swap's abort
   * clears `initializedSessionId`, so keying on it alone would capture no
   * outgoing session and lose the live bucket (#9844 review). Its bucket and
   * closed flag are captured too: the `/branch` rollback re-initializes that
   * session, and the re-initialize's `resetSession` wipes its live bucket —
   * only what the transcript persists comes back (skill invocations never
   * do), so restore must put the captured bucket back.
   *
   * 日本語
   * セッションのリプレイが上書きしようとしているものをすべて取得し、リプレイ後に切り替えが失敗した場合に
   * 状態を戻せるようにする。スナップショットが唯一の補償手段である理由（減算 API がない）は
   * {@link UiTelemetryReplaySnapshot} を参照。
   *
   * `outgoingSessionId` はリプレイ開始時にプロセスが乗っていたセッションで、切り替えトランザクションの開始時の
   * `outgoingHint`、無ければ `LlmClient.initializedSessionId` を使う。以前に失敗した切り替えの中止処理が
   * `initializedSessionId` をクリアするため、それだけをキーにすると離脱元セッションを取得できずライブバケットを
   * 失ってしまう（#9844 のレビュー）。そのバケットと closed フラグも取得する: `/branch` のロールバックはその
   * セッションを再初期化し、再初期化の `resetSession` がライブバケットを消す。戻ってくるのはトランスクリプトに
   * 永続化された分だけ（スキル実行は戻らない）なので、復元時に取得したバケットを戻さなければならない。
   * 【補足】すべて cloneSessionMetrics / new Date で深いコピーを取り、以後の変更の影響を受けないようにしている。
   */
  snapshotForReplay(
    sessionId: string,
    outgoingSessionId?: string,
  ): UiTelemetryReplaySnapshot {
    const outgoing =
      outgoingSessionId && outgoingSessionId !== sessionId
        ? outgoingSessionId
        : undefined;
    const sessionMetrics = this.#sessionMetrics.get(sessionId);
    const sessionLiveMetrics = this.#sessionLiveMetrics.get(sessionId);
    const sessionRunStartTime = this.#sessionRunStartTimes.get(sessionId);
    const outgoingSessionMetrics = outgoing
      ? this.#sessionMetrics.get(outgoing)
      : undefined;
    const outgoingSessionLiveMetrics = outgoing
      ? this.#sessionLiveMetrics.get(outgoing)
      : undefined;
    const outgoingSessionRunStartTime = outgoing
      ? this.#sessionRunStartTimes.get(outgoing)
      : undefined;
    return {
      metrics: cloneSessionMetrics(this.#metrics),
      liveMetrics: cloneSessionMetrics(this.#liveMetrics),
      sessionStartTime: new Date(this.#sessionStartTime),
      runStartTime: new Date(this.#runStartTime),
      sessionId,
      sessionMetrics: sessionMetrics
        ? cloneSessionMetrics(sessionMetrics)
        : undefined,
      sessionLiveMetrics: sessionLiveMetrics
        ? cloneSessionMetrics(sessionLiveMetrics)
        : undefined,
      sessionRunStartTime: sessionRunStartTime
        ? new Date(sessionRunStartTime)
        : undefined,
      sessionOutputBaseline: this.#sessionOutputBaselines.get(sessionId),
      sessionWasClosed: this.#closedSessions.has(sessionId),
      outgoingSessionId: outgoing,
      outgoingSessionMetrics: outgoingSessionMetrics
        ? cloneSessionMetrics(outgoingSessionMetrics)
        : undefined,
      outgoingSessionLiveMetrics: outgoingSessionLiveMetrics
        ? cloneSessionMetrics(outgoingSessionLiveMetrics)
        : undefined,
      outgoingSessionRunStartTime: outgoingSessionRunStartTime
        ? new Date(outgoingSessionRunStartTime)
        : undefined,
      outgoingSessionOutputBaseline: outgoing
        ? this.#sessionOutputBaselines.get(outgoing)
        : undefined,
      outgoingSessionWasClosed: outgoing
        ? this.#closedSessions.has(outgoing)
        : undefined,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      lastCachedContentTokenCount: this.#lastCachedContentTokenCount,
    };
  }

  /**
   * Puts back the state {@link snapshotForReplay} captured, undoing the
   * replay of an abandoned session swap. Overwrites rather than subtracts,
   * so it stays correct when applied after the rollback's own re-initialize
   * replayed something else on top. Only the snapshotted sessions' buckets
   * are touched — every other session's live data survives, which is what
   * makes this usable on a rollback path where the old session is still
   * live. Emits `update` so keyed displays re-render the restored state.
   *
   * 日本語
   * {@link snapshotForReplay} が取得した状態を戻し、放棄されたセッション切り替えのリプレイを取り消す。
   * 減算ではなく上書きなので、ロールバック自身の再初期化が別のものを上にリプレイした後で適用しても正しい。
   * 触るのはスナップショット対象のセッションのバケットだけで、他のセッションのライブデータは残る。
   * だからこそ、古いセッションがまだ生きているロールバック経路でも使える。キー付きの表示が復元後の状態を
   * 再描画できるよう `update` を通知する。
   */
  restoreFromReplaySnapshot(snapshot: UiTelemetryReplaySnapshot): void {
    this.#metrics = cloneSessionMetrics(snapshot.metrics);
    this.#liveMetrics = cloneSessionMetrics(snapshot.liveMetrics);
    this.#sessionStartTime = new Date(snapshot.sessionStartTime);
    this.#runStartTime = new Date(snapshot.runStartTime);
    this.#restoreSessionState(
      snapshot.sessionId,
      snapshot.sessionMetrics,
      snapshot.sessionLiveMetrics,
      snapshot.sessionRunStartTime,
      snapshot.sessionWasClosed,
      snapshot.sessionOutputBaseline,
    );
    if (snapshot.outgoingSessionId) {
      this.#restoreSessionState(
        snapshot.outgoingSessionId,
        snapshot.outgoingSessionMetrics,
        snapshot.outgoingSessionLiveMetrics,
        snapshot.outgoingSessionRunStartTime,
        snapshot.outgoingSessionWasClosed,
        snapshot.outgoingSessionOutputBaseline,
      );
    }
    this.#lastPromptTokenCount = snapshot.lastPromptTokenCount;
    this.#lastCachedContentTokenCount = snapshot.lastCachedContentTokenCount;
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: snapshot.outgoingSessionId,
    });
  }

  #restoreSessionState(
    sessionId: string,
    metrics: SessionMetrics | undefined,
    liveMetrics: SessionMetrics | undefined,
    runStartTime: Date | undefined,
    wasClosed: boolean | undefined,
    outputBaseline: number | undefined,
  ): void {
    if (metrics) {
      this.#sessionMetrics.set(sessionId, cloneSessionMetrics(metrics));
    } else {
      // No bucket existed before the replay; the replay created one. Drop it
      // rather than leave an empty bucket that reads as a live session.
      // リプレイ前にはバケットが無く、リプレイが作った。生きているセッションと誤読される空のバケットを
      // 残すのではなく、削除する。
      this.#sessionMetrics.delete(sessionId);
    }
    if (liveMetrics) {
      this.#sessionLiveMetrics.set(sessionId, cloneSessionMetrics(liveMetrics));
    } else {
      this.#sessionLiveMetrics.delete(sessionId);
    }
    if (runStartTime) {
      this.#sessionRunStartTimes.set(sessionId, new Date(runStartTime));
    } else {
      this.#sessionRunStartTimes.delete(sessionId);
    }
    if (outputBaseline === undefined) {
      this.#sessionOutputBaselines.delete(sessionId);
    } else {
      this.#sessionOutputBaselines.set(sessionId, outputBaseline);
    }
    if (wasClosed) {
      this.#closedSessions.add(sessionId);
    } else {
      this.#closedSessions.delete(sessionId);
    }
  }

  /**
   * Resets metrics to the initial state (used when resuming a session).
   *
   * 日本語
   * 集計を初期状態にリセットする（セッション再開時に使う）。
   * 【補足】全セッションのバケットも消える。呼び出し元: packages/core/src/services/sessionService.ts、
   * packages/cli/src/ui/commands/clearCommand.ts。
   */
  reset(): void {
    this.#metrics = createInitialMetrics();
    this.#liveMetrics = createInitialMetrics();
    this.#sessionMetrics.clear();
    this.#sessionLiveMetrics.clear();
    this.#sessionRunStartTimes.clear();
    this.#sessionOutputBaselines.clear();
    this.#closedSessions.clear();
    this.#lastPromptTokenCount = 0;
    this.#lastCachedContentTokenCount = 0;
    this.#sessionStartTime = new Date();
    this.#runStartTime = new Date();
    this.emit('update', {
      metrics: this.#metrics,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      clockSessionId: undefined,
    });
  }

  // 【補足】1 セッション分のバケットを空にする（closed 状態も解除）。/clear やリプレイ前の初期化で使われる。
  resetSession(sessionId: string): void {
    this.#sessionOutputBaselines.delete(sessionId);
    this.#sessionMetrics.set(sessionId, createInitialMetrics());
    this.#sessionLiveMetrics.delete(sessionId);
    this.#sessionRunStartTimes.delete(sessionId);
    this.#closedSessions.delete(sessionId);
  }

  // 【補足】セッションを削除し closed として記録する。closed 集合が上限を超えたら最も古いものから捨てる
  // （Set は挿入順を保持するので values().next() が最古）。呼び出し元: packages/cli/src/acp-integration/acpAgent.ts、
  // packages/cli/src/ui/commands/clearCommand.ts。
  removeSession(sessionId: string): void {
    this.#sessionOutputBaselines.delete(sessionId);
    this.#sessionMetrics.delete(sessionId);
    this.#sessionLiveMetrics.delete(sessionId);
    this.#sessionRunStartTimes.delete(sessionId);
    this.#closedSessions.add(sessionId);
    if (this.#closedSessions.size > UiTelemetryService.#MAX_CLOSED_SESSIONS) {
      const oldest = this.#closedSessions.values().next().value;
      if (oldest) this.#closedSessions.delete(oldest);
    }
  }

  // 【補足】イベント種別ごとの集計処理へ振り分ける。対応する種別なら true を返す。
  // switch で event['event.name'] を判定すると、各 case 内で event の型が自動的に絞り込まれる（型の絞り込み）。
  #accumulateEvent(
    metrics: SessionMetrics,
    event: UiEvent,
    sessionId?: string,
  ): boolean {
    switch (event['event.name']) {
      case EVENT_API_RESPONSE:
        this.#accumulateApiResponse(metrics, event, sessionId);
        return true;
      case EVENT_API_ERROR:
        this.#accumulateApiError(metrics, event, sessionId);
        return true;
      case EVENT_TOOL_CALL:
        this.#accumulateToolCall(metrics, event);
        return true;
      default:
        return false;
    }
  }

  // 【補足】API 成功応答の集計。加算先バケットは最大 4 つ:
  //   1. モデル別（models[model]）  2. モデル×ソース別（bySource）
  //   3. 統計ルート用（statsModels。sessionId 付きのバケットのみ）
  //   4. サブエージェント呼び出しインスタンス別（sourceMetrics。sessionId 付きのバケットのみ）
  // 3・4 では入力/合計トークンをプロバイダー差を吸収した値（normalized）で加算する。
  // その後、TTFT・生成時間が揃っている応答だけ生成速度メトリクスとタイミングサンプルを記録する。
  #accumulateApiResponse(
    metrics: SessionMetrics,
    event: ApiResponseEvent,
    sessionId?: string,
  ): void {
    recordRequestExecutionId(metrics, event.execution_id, true);
    const modelMetrics = this.#getOrCreateModelMetrics(metrics, event.model);
    const statsModelMetrics = sessionId
      ? this.#getOrCreateStatsModelMetrics(metrics, event.model)
      : undefined;
    const sourceMetrics = this.#getOrCreateSourceMetrics(
      modelMetrics,
      event.subagent_name ?? MAIN_SOURCE,
    );
    const invocationMetrics = sessionId
      ? this.#getOrCreateInvocationMetrics(metrics, event, sessionId)
      : undefined;
    const normalizedPromptTokens =
      event.input_token_count > 0
        ? event.input_token_count
        : event.cached_content_token_count;
    const normalizedTotalTokens = getEventTotalTokenCount(event);
    const billable = metrics.billableOutputTokens?.[event.model];
    if (billable) {
      const output = getEventBillableOutputTokens(event);
      const source = event.subagent_name ?? MAIN_SOURCE;
      billable.total += output;
      billable.bySource[source] = (billable.bySource[source] ?? 0) + output;
    }
    const accumulate = (
      bucket: ModelMetricsCore,
      prompt: number,
      total: number,
    ) => {
      bucket.api.totalRequests++;
      bucket.api.totalLatencyMs += event.duration_ms;
      bucket.tokens.prompt += prompt;
      bucket.tokens.candidates += event.output_token_count;
      bucket.tokens.total += total;
      bucket.tokens.cached += event.cached_content_token_count;
      bucket.tokens.thoughts += event.thoughts_token_count;
    };
    accumulate(modelMetrics, event.input_token_count, event.total_token_count);
    accumulate(sourceMetrics, event.input_token_count, event.total_token_count);
    if (statsModelMetrics) {
      accumulate(
        statsModelMetrics,
        normalizedPromptTokens,
        normalizedTotalTokens,
      );
    }
    if (invocationMetrics) {
      accumulate(
        invocationMetrics,
        normalizedPromptTokens,
        normalizedTotalTokens,
      );
    }

    const ttftMs = event.ttft_ms;
    const generationDurationMs = event.generation_ms;
    // Events recorded before `generation_ms` existed also predate counting
    // tool-call preparations as visible output, so their TTFT can span a
    // whole tool-call-only request. Leave them out of timing entirely.
    // `generation_ms` が存在する前に記録されたイベントは、ツール呼び出しの準備を可視出力として数える
    // ようになる前のものでもあり、その TTFT がツール呼び出しだけのリクエスト全体に及ぶことがある。
    // そうしたイベントは計時から完全に除外する。
    // 【補足】下の条件では、値が不正（非有限・負数）な場合や内部用プロンプト（isInternalPromptId）も除外している。
    if (
      ttftMs === undefined ||
      !Number.isFinite(ttftMs) ||
      ttftMs < 0 ||
      generationDurationMs === undefined ||
      !Number.isFinite(generationDurationMs) ||
      generationDurationMs < 0 ||
      isInternalPromptId(event.prompt_id)
    ) {
      return;
    }

    // Reasoning counted once: the time to the first visible output can be
    // spent on reasoning that some providers report apart from the output.
    // 推論は 1 回だけ数える: 最初の可視出力までの時間は推論に使われうるが、一部のプロバイダーは推論トークンを
    // 出力とは別枠で報告するため。
    const outputTokens = getEventBillableOutputTokens(event);
    const accumulateGeneration = (generation: GenerationMetrics) => {
      generation.timedRequests++;
      generation.totalTtftMs += ttftMs;
      generation.totalTimedGenerationDurationMs += generationDurationMs;
      if (generationDurationMs >= LEGACY_MIN_THROUGHPUT_WINDOW_MS) {
        generation.totalGenerationDurationMs += generationDurationMs;
        generation.totalThroughputOutputTokens += event.output_token_count;
      }
      // Output speed includes TTFT, so a burst of visible output cannot
      // shrink its time to zero. A request without reported output tokens
      // would add time but no tokens, so it stays out.
      // 出力速度には TTFT を含めるので、可視出力が一気に届いても時間がゼロに縮むことはない。
      // 出力トークンを報告しないリクエストは時間だけ増えてトークンが増えないため、除外する。
      if (outputTokens > 0) {
        generation.totalOutputSpeedTokens += outputTokens;
        generation.totalOutputSpeedDurationMs += ttftMs + generationDurationMs;
      }
    };

    // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子（遅延初期化のイディオム）。
    const generation = (metrics.generation ??=
      createInitialGenerationMetrics());
    accumulateGeneration(generation);
    if (statsModelMetrics) {
      accumulateGeneration(
        (statsModelMetrics.generation ??= createInitialGenerationMetrics()),
      );
      pushCapped(
        (statsModelMetrics.timingSamples ??= []),
        {
          at: eventTime(event),
          ttftMs,
          generationMs: generationDurationMs,
          outputTokens,
          ...(event.subagent_name ? { source: event.subagent_name } : {}),
        },
        MAX_TIMING_SAMPLES,
      );
    }
    generation.last = {
      model: event.model,
      ttftMs,
      generationDurationMs,
      outputTokens,
    };
  }

  // 【補足】API エラーの集計。各バケットのリクエスト数・エラー数・遅延を加算し、統計ルート用には
  // 失敗の種類（HTTP ステータス > エラー種別 > 'unknown'）別の件数と直近の失敗履歴を残す。
  #accumulateApiError(
    metrics: SessionMetrics,
    event: ApiErrorEvent,
    sessionId?: string,
  ): void {
    recordRequestExecutionId(metrics, event.execution_id);
    const modelMetrics = this.#getOrCreateModelMetrics(metrics, event.model);
    const statsModelMetrics = sessionId
      ? this.#getOrCreateStatsModelMetrics(metrics, event.model)
      : undefined;
    const sourceMetrics = this.#getOrCreateSourceMetrics(
      modelMetrics,
      event.subagent_name ?? MAIN_SOURCE,
    );
    const invocationMetrics = sessionId
      ? this.#getOrCreateInvocationMetrics(metrics, event, sessionId)
      : undefined;
    const buckets = [
      modelMetrics,
      ...(statsModelMetrics ? [statsModelMetrics] : []),
      sourceMetrics,
      ...(invocationMetrics ? [invocationMetrics] : []),
    ];

    for (const bucket of buckets) {
      bucket.api.totalRequests++;
      bucket.api.totalErrors++;
      bucket.api.totalLatencyMs += event.duration_ms;
      bucket.api.totalErrorLatencyMs =
        (bucket.api.totalErrorLatencyMs ?? 0) + event.duration_ms;
    }
    if (statsModelMetrics) {
      const kind =
        event.status_code !== undefined && event.status_code !== ''
          ? String(event.status_code)
          : event.error_type || 'unknown';
      const failures = (statsModelMetrics.failures ??= {
        byKind: Object.create(null) as Record<string, number>,
        recent: [],
      });
      failures.byKind[kind] = (failures.byKind[kind] ?? 0) + 1;
      pushCapped(
        failures.recent,
        {
          at: eventTime(event),
          kind,
          ...(event.subagent_name ? { source: event.subagent_name } : {}),
        },
        MAX_FAILURE_SAMPLES,
      );
    }
  }

  // 【補足】サブエージェント呼び出しインスタンス単位のバケットを取得/作成する。ID は subagent_id、
  // 無ければ旧形式の prompt_id から推定する。ID が無い（メイン会話）なら undefined。
  // メタ情報の名前は「タスク名 > 既存の名前 > サブエージェント名 > ID」の優先順で決める。
  #getOrCreateInvocationMetrics(
    metrics: SessionMetrics,
    event: {
      subagent_name?: string;
      subagent_type?: string;
      subagent_id?: string;
      subagent_task_name?: string;
      prompt_id?: string;
    },
    sessionId?: string,
  ): ModelMetricsCore | undefined {
    const id = event.subagent_id ?? getLegacySubagentId(event, sessionId);
    if (!id) return undefined;

    const meta = (metrics.sourceMeta ??= Object.create(null) as Record<
      string,
      { name: string; type: string }
    >);
    const existingMeta = meta[id];
    meta[id] = {
      name:
        event.subagent_task_name ??
        existingMeta?.name ??
        event.subagent_name ??
        id,
      type:
        event.subagent_type ?? existingMeta?.type ?? event.subagent_name ?? '',
    };
    const sourceMetrics = (metrics.sourceMetrics ??= Object.create(
      null,
    ) as Record<string, ModelMetricsCore>);
    return (sourceMetrics[id] ??= createInitialModelMetricsCore());
  }

  // 【補足】ツール呼び出しの集計（全体・ツール名別の回数/成否/時間/承認判断）と、ファイル編集の
  // モデル側追加・削除行数の合算。
  #accumulateToolCall(metrics: SessionMetrics, event: ToolCallEvent): void {
    const { tools, files } = metrics;
    tools.totalCalls++;
    tools.totalDurationMs += event.duration_ms;

    if (event.success) {
      tools.totalSuccess++;
    } else {
      tools.totalFail++;
    }

    if (!tools.byName[event.function_name]) {
      tools.byName[event.function_name] = {
        count: 0,
        success: 0,
        fail: 0,
        durationMs: 0,
        decisions: {
          [ToolCallDecision.ACCEPT]: 0,
          [ToolCallDecision.REJECT]: 0,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      };
    }

    const toolStats = tools.byName[event.function_name];
    toolStats.count++;
    toolStats.durationMs += event.duration_ms;
    if (event.success) {
      toolStats.success++;
    } else {
      toolStats.fail++;
    }

    if (event.decision) {
      tools.totalDecisions[event.decision]++;
      toolStats.decisions[event.decision]++;
    }

    if (event.metadata) {
      if (event.metadata['model_added_lines'] !== undefined) {
        files.totalLinesAdded += event.metadata['model_added_lines'];
      }
      if (event.metadata['model_removed_lines'] !== undefined) {
        files.totalLinesRemoved += event.metadata['model_removed_lines'];
      }
    }
  }

  // 【補足】スキル実行の集計。byName は普通のオブジェクトなので、スキル名が `__proto__` 等でも安全なよう
  // hasOwnProperty で存在確認し、Object.defineProperty で自身のプロパティとして定義している。
  #accumulateSkillInvocation(
    metrics: SessionMetrics,
    skillName: string,
    success: boolean,
  ): void {
    const skills = metrics.skills ?? createInitialSkillMetrics();
    metrics.skills = skills;

    skills.totalCalls++;
    if (success) {
      skills.totalSuccess++;
    } else {
      skills.totalFail++;
    }

    if (!Object.prototype.hasOwnProperty.call(skills.byName, skillName)) {
      Object.defineProperty(skills.byName, skillName, {
        value: {
          count: 0,
          success: 0,
          fail: 0,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    const skillStats = skills.byName[skillName];
    if (!skillStats) {
      return;
    }
    skillStats.count++;
    if (success) {
      skillStats.success++;
    } else {
      skillStats.fail++;
    }
  }

  // 【補足】モデル別バケットを取得/作成する。新規作成時は同じモデルの billableOutputTokens エントリも用意する
  // （既にモデルが存在する場合は作り直さないので、restoreSessionModelMetrics で復元されたモデルには
  // billableOutputTokens のエントリが無く、そのモデルの課金推定は加算されない）。
  #getOrCreateModelMetrics(
    metrics: SessionMetrics,
    modelName: string,
  ): ModelMetrics {
    if (!metrics.models[modelName]) {
      metrics.models[modelName] = createInitialModelMetrics();
      const billable = (metrics.billableOutputTokens ??= Object.create(
        null,
      ) as NonNullable<SessionMetrics['billableOutputTokens']>);
      billable[modelName] = {
        total: 0,
        bySource: Object.create(null) as Record<string, number>,
      };
    }
    return metrics.models[modelName];
  }

  #getOrCreateStatsModelMetrics(
    metrics: SessionMetrics,
    modelName: string,
  ): StatsModelMetrics {
    const statsModels = (metrics.statsModels ??= Object.create(null) as Record<
      string,
      StatsModelMetrics
    >);
    return (statsModels[modelName] ??= createInitialModelMetricsCore());
  }

  #getOrCreateSourceMetrics(
    modelMetrics: ModelMetrics,
    source: string,
  ): ModelMetricsCore {
    if (!modelMetrics.bySource[source]) {
      modelMetrics.bySource[source] = createInitialModelMetricsCore();
    }
    return modelMetrics.bySource[source];
  }
}

// 【補足】プロセス全体で共有するシングルトン。core/cli の各所から import して使う。
export const uiTelemetryService = new UiTelemetryService();
