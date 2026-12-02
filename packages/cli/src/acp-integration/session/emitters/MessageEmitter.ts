/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テキスト系のセッション更新（ユーザー発話・エージェント応答・思考
// （thought）・使用量（usage）・ゴール（goal）カード・Stop フック通知・スラッシュコマンド出力など）を
// ACP の `agent_message_chunk` / `user_message_chunk` / `usage_update` 形式に変換して送るエミッター。
// 主な呼び出し元: Session.ts（ライブのモデル応答・フック・スラッシュコマンド処理）、
// SubAgentTracker.ts（サブエージェントの出力・使用量の転送）、recovered-goal-update.ts
// （buildGoalStatusUpdate / buildGoalStateUpdate を使った履歴復元）。
// 【補足】多くの更新は本文 text を空にして `_meta` に独自データを載せる。ACP 標準の
// フィールドには無い Qwen 固有情報を、標準準拠のクライアントを壊さずに運ぶための拡張領域が `_meta`。
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { hasFullSessionContext, type SubagentMeta } from '../types.js';
import {
  createTranscriptMessageUpdate,
  createTranscriptUsageUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import {
  apiActivityTracker,
  projectGoalCard,
  type GoalRecord,
  type GoalSnapshotV2,
  type GoalStateCause,
  type ToolArtifact,
  type VisionBridgeResult,
} from '@qwen-code/qwen-code-core';
import { BaseEmitter } from './base-emitter.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { HistoryItemGoalStatus } from '../../../ui/types.js';

/**
 * Build the `goalStatus` card without sending it.
 *
 * Split out of {@link MessageEmitter.emitGoalStatus} so the bulk load-replay
 * path can place the card inside its `LOAD_REPLAY` envelope instead of
 * streaming it. See `Session.renderRecoveredGoalUpdates`.
 *
 * 日本語
 * `goalStatus` カードを送信せずに組み立てるだけの関数。
 *
 * {@link MessageEmitter.emitGoalStatus} から切り出したもの。セッション読み込み時の
 * 一括リプレイ経路が、カードを逐次ストリーミングする代わりに `LOAD_REPLAY` エンベロープ
 * （まとめて送る包み）の中へ入れられるようにするため。`Session.renderRecoveredGoalUpdates` を参照。
 * 【補足】`Omit<T, 'id' | 'type'>` は型 T から指定プロパティを除いた型を作るユーティリティ型
 * （Java には直接の対応物がない）。UI 側の HistoryItemGoalStatus から id/type を除いた形を送る。
 */
export function buildGoalStatusUpdate(
  status: Omit<HistoryItemGoalStatus, 'id' | 'type'>,
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      goalStatus: status,
    },
  };
}

/**
 * Build the `goalState` card without sending it.
 *
 * Split out of {@link MessageEmitter.emitGoalState}; see
 * {@link buildGoalStatusUpdate} for why the render/send split exists.
 *
 * 日本語
 * `goalState` カードを送信せずに組み立てる。
 *
 * {@link MessageEmitter.emitGoalState} から切り出したもの。組み立てと送信を分けている理由は
 * {@link buildGoalStatusUpdate} を参照。
 * 【補足】cause（状態変化の原因）がある場合のみ projectGoalCard（コア側）で表示用の
 * goalStatus カードも生成し、スナップショット本体（goalState）と一緒に `_meta` へ載せる。
 * previousGoal は直前のゴールで、差分（例: 達成・置き換え）の表示判断に使われる【推測】。
 */
export function buildGoalStateUpdate(
  snapshot: GoalSnapshotV2,
  cause?: GoalStateCause,
  previousGoal: GoalRecord | null = null,
): SessionUpdate {
  const goalStatus = cause
    ? projectGoalCard({ v: 2, cause, snapshot }, previousGoal)
    : undefined;
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      goalState: snapshot,
      ...(goalStatus ? { goalStatus } : {}),
    },
  };
}

/**
 * Handles emission of text message chunks (user, agent, thought).
 *
 * This emitter is responsible for sending message content to the ACP client
 * in a consistent format, regardless of whether the message comes from
 * normal flow, history replay, or other sources.
 *
 * 日本語
 * テキストメッセージのチャンク（ユーザー・エージェント・思考）の送出を担当する。
 *
 * このエミッターは、メッセージが通常フロー・履歴リプレイ・その他どこから来たかに関わらず、
 * 一貫した形式でメッセージ内容を ACP クライアントへ送る役割を持つ。
 */
export class MessageEmitter extends BaseEmitter {
  /**
   * Emits a StopHookLoop event when Stop hooks create a loop.
   * This informs the client that Stop hooks have been executed multiple times.
   *
   * 日本語
   * Stop フックがループを起こしたとき（Stop フックがターン終了を拒否し続け、再実行が
   * 繰り返されたとき）に StopHookLoop イベントを送出する。
   * Stop フックが複数回実行されたことをクライアントに知らせる。
   * 【補足】呼び出し元: Session.ts のターン終了処理（Stop フック評価後）。
   *
   * @param iterationCount - The current iteration count（現在の繰り返し回数）
   * @param reasons - Array of reasons from each Stop hook execution（各 Stop フック実行が返した理由の配列）
   * @param stopHookCount - Number of Stop hooks that were executed（実行された Stop フックの数）
   */
  async emitStopHookLoop(
    iterationCount: number,
    reasons: string[],
    stopHookCount: number,
  ): Promise<void> {
    await this.sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        stopHookLoop: {
          iterationCount,
          reasons,
          stopHookCount,
        },
      },
    });
  }

  // 【補足】Stop フックがエージェントを停止させた理由をクライアントへ通知する。
  // `qwenDiscreteMessage: true` は、クライアント側で前後のメッセージと連結せず
  // 独立した通知として描画させるための Qwen 独自フラグ【推測】。
  async emitStopHookNotice(stopReason: string): Promise<void> {
    // ACP clients concatenate agent content into the model's answer.
    // ACP クライアントはエージェントの content をモデルの回答に連結してしまう。
    // 【補足】そのため本文 text は空にし、通知内容（stopReason）は `_meta` 側にだけ載せる。
    await this.sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        source: 'stop_hook_notice',
        qwenDiscreteMessage: true,
        stopReason,
      },
    });
  }

  // 【補足】ゴールの状態カード（goalStatus）を送る。goalState が渡されれば `_meta` に追記する。
  // 呼び出し元: Session.ts（ゴール復元時に、復元できない / 旧形式のゴールを打ち切る
  // 補完カードを送る経路。例: #supersedeUnrestorableGoal）。
  async emitGoalStatus(
    status: Omit<HistoryItemGoalStatus, 'id' | 'type'>,
    goalState?: unknown,
  ): Promise<void> {
    const update = buildGoalStatusUpdate(status);
    if (goalState) {
      update._meta = { ...update._meta, goalState };
    }
    await this.sendUpdate(update);
  }

  // 【補足】ゴール状態のスナップショット（v2）を送る。Session.ts でゴールストアを subscribe した
  // コールバックから呼ばれる。
  async emitGoalState(
    snapshot: GoalSnapshotV2,
    cause?: GoalStateCause,
    previousGoal: GoalRecord | null = null,
  ): Promise<void> {
    await this.sendUpdate(buildGoalStateUpdate(snapshot, cause, previousGoal));
  }

  /**
   * Emits a user message chunk.
   *
   * 日本語
   * ユーザーメッセージのチャンクを送出する。
   * 【補足】options.source は発話の出所（例: 自動投入されたメッセージなど）を `_meta.source` で示す。
   *
   * @param text - The user message text content（ユーザーメッセージ本文）
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering（メッセージ順序付け用のサーバー側タイムスタンプ。ISO 文字列またはミリ秒。省略可）
   */
  async emitUserMessage(
    text: string,
    timestamp?: string | number,
    options: { source?: string } = {},
  ): Promise<void> {
    await this.sendUpdate(
      createTranscriptMessageUpdate({
        role: 'user',
        text,
        timestamp,
        ...(options.source ? { extra: { source: options.source } } : {}),
      }),
    );
  }

  /**
   * Emits an agent thought chunk.
   *
   * 日本語
   * エージェントの思考（thought / reasoning）チャンクを送出する。
   * 【補足】subagentMeta が渡された場合はサブエージェント由来であることを `_meta` に付与し、
   * クライアントが親エージェントの出力と区別できるようにする（SubAgentTracker.ts から渡される）。
   *
   * @param text - The thought text content（思考テキスト）
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering（順序付け用のタイムスタンプ。省略可）
   */
  async emitAgentThought(
    text: string,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    await this.sendUpdate(
      createTranscriptMessageUpdate({
        role: 'assistant',
        thought: true,
        text,
        timestamp,
        ...(subagentMeta ? { extra: { ...subagentMeta } } : {}),
      }),
    );
  }

  /**
   * Emits an agent message chunk.
   *
   * 日本語
   * エージェントの応答メッセージのチャンクを送出する。
   *
   * @param text - The agent message text content（エージェント応答本文）
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering（順序付け用のタイムスタンプ。省略可）
   */
  async emitAgentMessage(
    text: string,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    await this.sendUpdate(
      createTranscriptMessageUpdate({
        role: 'assistant',
        text,
        timestamp,
        ...(subagentMeta ? { extra: { ...subagentMeta } } : {}),
      }),
    );
  }

  // 【補足】ビジョンブリッジ（画像を別の「ブリッジ用モデル」で説明文に変換し、画像を含まない形で
  // 主モデルへ渡す仕組み。packages/core/src/services/visionBridge/vision-bridge-service.ts）
  // の結果通知を送る。modelId は "provider:model" 形式のため、正規表現で先頭の "provider:" を除いて
  // 表示名にする。egressOccurred は画像とプロンプトがブリッジ用モデルのエンドポイントへ実際に
  // 送信されたかどうか（データの送信先を利用者に明示するため）。
  // 呼び出し元: Session.ts のプロンプト処理。
  async emitVisionBridgeNotice(
    text: string,
    result: VisionBridgeResult,
  ): Promise<void> {
    await this.sendUpdate(
      createTranscriptMessageUpdate({
        role: 'assistant',
        text,
        extra: {
          source: 'vision_bridge_notice',
          qwenDiscreteMessage: true,
          visionBridgeNotice: {
            status: result.status,
            convertedCount: result.convertedCount,
            omittedCount: result.omittedCount,
            ...(result.modelId
              ? { modelName: result.modelId.replace(/^[^:]+:/, '') }
              : {}),
            ...(result.modelEndpoint
              ? { modelEndpoint: result.modelEndpoint }
              : {}),
            egressOccurred: result.egressOccurred === true,
          },
        },
      }),
    );
  }

  // 【補足】スラッシュコマンド（/stats 等）の出力テキストを `source: 'slash_command'` 付きで送る。
  // 呼び出し元: Session.ts のスラッシュコマンド実行処理。
  async emitSlashCommandOutput(
    text: string,
    timestamp?: string | number,
    artifacts?: readonly ToolArtifact[],
    /**
     * Extra `_meta` keys for clients that render slash-command output
     * themselves. Spread first, so a payload can never displace `source`, the
     * typed `sessionArtifacts`, nor the `timestamp` this emitter adds when the
     * caller supplied one.
     *
     * 日本語
     * スラッシュコマンドの出力を自前で描画するクライアント向けの追加 `_meta` キー。
     * 最初に展開（spread）するため、ペイロードが `source`、型付きの `sessionArtifacts`、
     * 呼び出し側が指定したときにこのエミッターが付ける `timestamp` を上書きすることはない。
     * 【補足】オブジェクトリテラル内のスプレッドは「後に書いたキーが勝つ」ため、先頭に置くことで優先度を下げている。
     */
    extra?: Record<string, unknown>,
  ): Promise<void> {
    const epochMs = BaseEmitter.toEpochMs(timestamp);
    await this.sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      _meta: {
        ...extra,
        source: 'slash_command',
        // Deliberately not `artifacts`: the bridge's sanitizer strips that key
        // from every published frame and only ingests it on tool_call_update
        // frames, so a slash-command payload under that name would be dropped.
        // 意図的に `artifacts` という名前にしていない: ブリッジのサニタイザーは公開される全フレームから
        // そのキーを取り除き、tool_call_update フレームでのみ取り込むため、
        // その名前でスラッシュコマンドのペイロードを載せると捨てられてしまう。
        ...(artifacts?.length ? { sessionArtifacts: artifacts } : {}),
        ...(epochMs != null ? { timestamp: epochMs } : {}),
      },
    });
  }

  /**
   * Emits usage metadata.
   *
   * 日本語
   * 使用量メタデータ（トークン数など）を送出する。
   * 【補足】処理の流れ:
   * 1. ctx.cumulativeUsage があれば有限値だけを累積する（PlanEmitter のタスク別統計用）。
   * 2. ライブ実行（durationMs あり）なら apiActivityTracker から API エラー / リトライ回数を取り出す（drain）。
   * 3. Qwen 独自の使用量フレーム（`_meta.usage` 等）を送る。
   * 4. ライブかつメインセッションなら、ACP 標準の `usage_update`（コンテキスト使用量 used/size）も送る。
   * 呼び出し元: Session.ts（モデル応答完了時）、SubAgentTracker.ts（サブエージェントの使用量転送）。
   */
  async emitUsageMetadata(
    usageMetadata: GenerateContentResponseUsageMetadata,
    text: string = '',
    durationMs?: number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    // ORDERING INVARIANT: this runs before PlanEmitter.emitPlan within a turn —
    // usage advances the cumulative accumulator, then the plan update snapshots
    // it. Reordering or batching emissions so a plan is sent before its turn's
    // usage would zero out that task's per-task stats.
    //
    // Only fold in finite values: a NaN/Infinity from a provider (or a NaN that
    // slips through `?? 0`, since `NaN ?? 0 === NaN`) would poison the running
    // total forever (`NaN + x === NaN`), so every later snapshot would fail
    // extractTodoStats's Number.isFinite check and silently show "not captured"
    // for the rest of the session. apiTimeMs only advances on the live path
    // (a per-turn duration is present), keeping API time live-only on replay.
    //
    // 日本語
    // 順序の不変条件: ターン内ではこれが PlanEmitter.emitPlan より先に実行される —
    // 使用量で累積値を進め、その後プラン更新がそれをスナップショットする。送出順を入れ替えたり
    // まとめたりしてプランがそのターンの使用量より先に送られると、そのタスクの統計が 0 になる。
    //
    // 有限値だけを加算する: プロバイダーから来た NaN/Infinity（あるいは `NaN ?? 0 === NaN` なので
    // `?? 0` をすり抜けた NaN）は累計値を永久に汚染し（`NaN + x === NaN`）、以後のすべての
    // スナップショットが extractTodoStats の Number.isFinite チェックに失敗して、セッションの残り期間
    // ずっと「未取得（not captured）」と黙って表示されてしまう。apiTimeMs はライブ経路
    // （ターンごとの所要時間がある場合）でのみ進めるので、リプレイ時に API 時間が加算されることはない。
    // 【補足】`??`（Null 合体演算子）は null/undefined のときだけ右辺を使う。NaN は対象外なので注意。
    const cumulative = this.ctx.cumulativeUsage;
    if (cumulative) {
      const addFinite = (
        total: number,
        value: number | null | undefined,
      ): number =>
        typeof value === 'number' && Number.isFinite(value)
          ? total + value
          : total;
      cumulative.promptTokens = addFinite(
        cumulative.promptTokens,
        usageMetadata.promptTokenCount,
      );
      cumulative.candidateTokens = addFinite(
        cumulative.candidateTokens,
        usageMetadata.candidatesTokenCount,
      );
      cumulative.cachedTokens = addFinite(
        cumulative.cachedTokens,
        usageMetadata.cachedContentTokenCount,
      );
      cumulative.apiTimeMs = addFinite(cumulative.apiTimeMs, durationMs);
    }

    // A live model round is discriminated by a present `durationMs` (replay
    // frames omit it). Only then do we drain the model-API-error / auto-retry
    // counters onto this frame's `_meta`, so the daemon host's metrics ring
    // windows the increments alongside token burn and LLM latency. Draining on
    // a replayed frame would consume real pending counts the bridge ignores for
    // replay, silently dropping them — hence the `durationMs` guard. Absent /
    // zero keys keep no-error frames byte-identical to before.
    //
    // 日本語
    // ライブのモデル呼び出しラウンドは `durationMs` の有無で判別する（リプレイフレームには無い）。
    // その場合に限り、モデル API エラー / 自動リトライのカウンターを取り出して（drain）このフレームの
    // `_meta` に載せる。これによりデーモンホストのメトリクス用リングバッファが、トークン消費量や
    // LLM レイテンシと同じ時間窓で増分を集計できる。リプレイフレームで取り出すと、ブリッジがリプレイでは
    // 無視する実際の保留カウントを消費してしまい、黙って失われる — だから `durationMs` で守っている。
    // キーが無い / 0 の場合は載せないので、エラーの無いフレームは従来とバイト単位で同一のままになる。
    // 【補足】apiActivityTracker はコア側のプロセス全体で共有されるカウンター。drain() は値を返すと同時に 0 にリセットする。
    let activityMeta: Record<string, unknown> = {};
    if (typeof durationMs === 'number') {
      const activity = apiActivityTracker.drain();
      activityMeta = {
        ...(activity.errors > 0 ? { apiErrors: activity.errors } : {}),
        ...(activity.retries > 0 ? { apiRetries: activity.retries } : {}),
      };
    }

    await this.sendUpdate(
      createTranscriptUsageUpdate(usageMetadata, {
        text,
        extra: {
          ...(typeof durationMs === 'number' ? { durationMs } : {}),
          ...activityMeta,
          ...subagentMeta,
        },
      }),
    );

    // ACP clients such as JetBrains render context occupancy from the
    // standard usage_update frame rather than Qwen's private `_meta.usage`.
    // Emit it only for a live main-session model round: replay frames do not
    // have a duration, and subagent usage describes a separate context window
    // that must not replace the parent session's indicator.
    //
    // 日本語
    // JetBrains などの ACP クライアントは、Qwen 独自の `_meta.usage` ではなく標準の usage_update
    // フレームからコンテキスト占有率を描画する。これはライブのメインセッションのモデル呼び出し時だけ
    // 送る: リプレイフレームには所要時間が無く、サブエージェントの使用量は別のコンテキストウィンドウを
    // 表すので、親セッションの表示を置き換えてはならない。
    // 【補足】hasFullSessionContext は型ガード（戻り値型 `context is SessionContext`）。true の後は
    // this.ctx が config を持つ型として扱え、getContentGeneratorConfig() を呼べるようになる。
    if (
      !Number.isFinite(durationMs) ||
      subagentMeta ||
      !hasFullSessionContext(this.ctx)
    ) {
      return;
    }

    // 【補足】used = プロンプト側トークン数（＝現在コンテキストを占有している量）。無ければ合計で代用。
    // size = モデルのコンテキストウィンドウ長。どちらも安全な非負整数でなければ送らない。
    const used =
      usageMetadata.promptTokenCount ?? usageMetadata.totalTokenCount;
    const size = this.ctx.config.getContentGeneratorConfig()?.contextWindowSize;
    if (
      typeof used !== 'number' ||
      !Number.isSafeInteger(used) ||
      used < 0 ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size <= 0
    ) {
      return;
    }

    await this.sendUpdate({
      sessionUpdate: 'usage_update',
      used,
      size,
    });
  }

  /**
   * Emits a message chunk based on role and thought flag.
   * This is the unified method that handles all message types.
   *
   * 日本語
   * ロールと思考フラグに応じてメッセージチャンクを送出する。
   * すべてのメッセージ種別を扱う統一メソッド。
   * 【補足】role === 'user' のときは subagentMeta を使わない（ユーザー発話はサブエージェント由来にならないため）。
   *
   * @param text - The message text content（メッセージ本文）
   * @param role - Whether this is a user or assistant message（ユーザーかアシスタントか。`'user' | 'assistant'` は文字列リテラルのユニオン型）
   * @param isThought - Whether this is an assistant thought (only applies to assistant role)（アシスタントの思考かどうか。assistant ロールにのみ有効）
   * @param timestamp - Optional server-side timestamp (ISO string or ms) for message ordering（順序付け用のタイムスタンプ。省略可）
   */
  async emitMessage(
    text: string,
    role: 'user' | 'assistant',
    isThought: boolean = false,
    timestamp?: string | number,
    subagentMeta?: SubagentMeta,
  ): Promise<void> {
    if (role === 'user') {
      return this.emitUserMessage(text, timestamp);
    }
    return isThought
      ? this.emitAgentThought(text, timestamp, subagentMeta)
      : this.emitAgentMessage(text, timestamp, subagentMeta);
  }
}
