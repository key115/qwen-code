/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みの会話記録（ChatRecord[]、ディスク上の JSONL トランスクリプト）を、
// ACP の SessionUpdate 列として ACP クライアントへ再送（replay）する HistoryReplayer を提供する。
// 実際の「記録 → 更新」への射影ロジックは acp-bridge の TranscriptReplayMachine（packages/acp-bridge/src/
// transcript-replay.ts）が担い、このクラスはそれを駆動して ctx.sendUpdate() に流す薄いアダプター。
// 主な呼び出し元:
// - session/Session.ts: セッション読み込み時の一括再生 replay()
// - session/history-replay-page.ts: ページ単位の再生 replayPage()（大きな履歴を分割して送る）
// - ui/utils/export/collect.ts: 会話エクスポート時の再生
// - acpAgent.ts: HistoryReplayer.v2GoalBootstrap() で Goal 表示の初期状態を作る
import type {
  ChatRecord,
  GoalSnapshotV2,
  GoalStateCause,
  HistoryGap,
} from '@qwen-code/qwen-code-core';
import {
  parseGoalSnapshotV2,
  parseGoalStateCause,
  projectGoalCard,
} from '@qwen-code/qwen-code-core';
import {
  createTranscriptReplayMachine,
  MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE,
  type PendingTranscriptToolCall,
  type TranscriptReplayMachine,
  type TranscriptReplayPresentationAdapter,
  type TranscriptReplayStateV1,
} from '@qwen-code/acp-bridge/transcriptReplay';
import type { SessionEmitterContext } from './types.js';
import {
  buildToolResultContentPrefix,
  ToolCallEmitter,
} from './emitters/tool-call-emitter.js';
import { formatHistoryGapNotice } from '../../ui/utils/history-gap-notice.js';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';

// 【補足】結果が記録されていないツール呼び出しを再生の最後に「失敗」として閉じる際のメッセージ（acp-bridge 側の定数の別名）。
export const MISSING_TOOL_RESULT_MESSAGE =
  MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE;

// 【補足】再生中に「呼び出しは記録されているが結果がまだ出てきていない」ツール呼び出し。
// ページ再生では次ページへ持ち越す必要があるため、この形（CLI 側の旧形式）でシリアライズ可能に保持する。
// acp-bridge 側の PendingTranscriptToolCall とはフィールド名が少し異なり、ファイル末尾の 2 関数で相互変換する。
export interface PendingReplayToolCall {
  callId: string;
  toolName: string;
  resolvedToolName?: string;
  timestamp?: string;
  recordId: string;
  /**
   * The id the transcript recorded, when it differs from `callId` because a
   * collision forced a rewrite. Carried across pages so a timing frame on a
   * later page still resolves to the call the tool_call update went out with.
   *
   * 日本語
   * ID の衝突により書き換えが必要になり `callId` と異なる場合の、トランスクリプトに記録された元の ID。
   * ページをまたいで持ち越すので、後のページにあるタイミング（timing）フレームも、tool_call 更新を送ったときの
   * 呼び出しに正しく対応付けられる。
   */
  rawCallId?: string;
  /** Set once a timing frame has claimed this call. （タイミングフレームがこの呼び出しに対応付けられたら設定される。`true` リテラル型なので値は true か未設定のみ） */
  timingMatched?: true;
}

// 【補足】replayPage() のオプション。
// - pendingToolCalls: 前ページから持ち越した未完了のツール呼び出し
// - finalizeDangling: true なら最後に未完了の呼び出しを「結果なし（失敗）」として閉じる
// - skipFinalizeCallIds: 上記の終了処理から除外する呼び出し ID（まだ実行中のライブ呼び出しなど）
// - gaps: 履歴の欠落区間（欠落を知らせる通知を差し込む）
// - goalState / goalCause: 再生開始時点の Goal 状態
export interface HistoryReplayPageOptions {
  pendingToolCalls?: PendingReplayToolCall[];
  finalizeDangling?: boolean;
  skipFinalizeCallIds?: ReadonlySet<string>;
  gaps?: HistoryGap[];
  goalState?: GoalSnapshotV2;
  goalCause?: GoalStateCause;
  /**
   * Emit a timing frame per `ui_telemetry` record. Paged replay opts in; the
   * bulk `replay()` path, which runs against a fixed update cap, does not.
   *
   * 日本語
   * `ui_telemetry` 記録ごとにタイミングフレームを送る。ページ再生はこれを有効にするが、
   * 送信更新数に固定上限がある一括 `replay()` の経路では有効にしない。
   */
  includeTiming?: boolean;
}

// 【補足】replayPage() の戻り値。次ページ再生に引き継ぐ状態（未完了呼び出しと再生マシンのスナップショット）。
export interface HistoryReplayPageState {
  pendingToolCalls: PendingReplayToolCall[];
  replay: TranscriptReplayStateV1;
}

// 【補足】再生の先頭でクライアントに送る Goal 表示の初期状態（ブートストラップ）。
// 実行中（set / checking）の Goal カードの内容と、元になった Goal スナップショットを持つ。
// recovered-goal-update.ts でも、同じ内容を二重送信しないかの判定に使われる。
export interface HistoryReplayGoalBootstrap {
  goalStatus: {
    kind: 'set' | 'checking';
    condition: string;
    iterations?: number;
    setAt?: number;
    durationMs?: number;
    lastReason?: string;
  };
  goalState?: GoalSnapshotV2;
}

/**
 * Handles replaying session history on session load.
 *
 * Uses the unified emitters to ensure consistency with normal flow.
 * This ensures that replayed history looks identical to how it would
 * have appeared during the original session.
 *
 * 日本語
 * セッション読み込み時のセッション履歴の再生を担当する。
 *
 * 通常フローと一貫性を保つため、統一された Emitter を使う。これにより、再生された履歴は
 * 元のセッション中に表示されたものと同じ見た目になる。
 */
export class HistoryReplayer {
  private readonly toolCallEmitter: ToolCallEmitter;
  private machine: TranscriptReplayMachine;

  // 【補足】ctx は更新の送信先（Session 本体、またはエクスポート用の簡易コンテキスト）。
  // ToolCallEmitter はツールのメタデータ（タイトル・種別など）解決に使う。
  constructor(private readonly ctx: SessionEmitterContext) {
    this.toolCallEmitter = new ToolCallEmitter(ctx);
    this.machine = this.createMachine();
  }

  // 【補足】記録全体を一括で再生する（Session.ts のセッション読み込み、エクスポートから呼ばれる）。
  // 1. goalBootstrap があれば、空テキストの agent_message_chunk の _meta に Goal 状態を載せて先頭で送る。
  // 2. replayPage() で全記録を 1 ページとして再生する。finalizeDangling は既定 true（未完了呼び出しを閉じる）。
  // 3. 最後に必ず（finally）アクティブレコード ID をクリアし、以降の送信が古い記録に紐付かないようにする。
  async replay(
    records: ChatRecord[],
    gaps?: HistoryGap[],
    options: {
      initialGoalState?: GoalSnapshotV2;
      initialGoalCause?: GoalStateCause;
      goalBootstrap?: HistoryReplayGoalBootstrap;
      skipFinalizeCallIds?: ReadonlySet<string>;
      finalizeDangling?: boolean;
    } = {},
  ): Promise<void> {
    try {
      if (options.goalBootstrap) {
        const update = {
          sessionUpdate: 'agent_message_chunk' as const,
          content: { type: 'text' as const, text: '' },
          _meta: {
            ...(options.goalBootstrap.goalState
              ? { goalState: options.goalBootstrap.goalState }
              : {}),
            goalStatus: options.goalBootstrap.goalStatus,
          },
        };
        await this.sendUpdate(update);
      }
      await this.replayPage(records, {
        finalizeDangling: options.finalizeDangling ?? true,
        gaps,
        ...(options.skipFinalizeCallIds
          ? { skipFinalizeCallIds: options.skipFinalizeCallIds }
          : {}),
        ...(options.initialGoalState
          ? { goalState: options.initialGoalState }
          : {}),
        ...(options.initialGoalCause
          ? { goalCause: options.initialGoalCause }
          : {}),
      });
    } finally {
      this.setActiveRecordId(null);
    }
  }

  // 【補足】永続化された生データ（unknown）から Goal 表示の初期状態を作る静的メソッド（acpAgent.ts から呼ばれる）。
  // スナップショット・原因の解析に失敗した、Goal が active でない、またはカード種別が set / checking 以外
  // （＝実行中でない）なら undefined を返す。`const { kind, ...goalStatus } = ...` は分割代入で、
  // kind だけを取り出し残りのプロパティを goalStatus にまとめる（Java にはない構文）。
  static v2GoalBootstrap(
    rawGoalState: unknown,
    rawGoalCause: unknown,
  ): HistoryReplayGoalBootstrap | undefined {
    const goalState = parseGoalSnapshotV2(rawGoalState);
    const goalCause = parseGoalStateCause(rawGoalCause);
    if (!goalState?.goal || goalState.goal.status !== 'active' || !goalCause) {
      return undefined;
    }
    const { kind, ...goalStatus } = projectGoalCard({
      v: 2,
      cause: goalCause,
      snapshot: goalState,
    });
    if (kind !== 'set' && kind !== 'checking') {
      return undefined;
    }
    return { goalStatus: { ...goalStatus, kind }, goalState };
  }

  // 【補足】記録の 1 ページ分を再生する。処理の流れ:
  // 1. オプション（持ち越し状態）から新しい再生マシンを作る。
  // 2. 各記録を machine.project() で 0 個以上の更新に射影し、送信前に送信元レコード ID を設定して送る。
  //    途中で失敗したらそこで中断し、エラーを保存しておく。
  // 3. finalizeDangling なら未完了のツール呼び出しを「結果なし」として閉じる更新を送る。
  //    こちらは 1 件失敗しても残りを送り続け、最初のエラーだけ保持する（`??=` は左辺が null/undefined のときだけ代入）。
  // 4. マシンのスナップショットを取り、累積使用量を ctx に書き戻して、次ページ用の状態を作る。
  // 5. エラーがあれば投げる。両方失敗した場合は AggregateError（複数エラーをまとめる組み込みエラー）にする。
  async replayPage(
    records: ChatRecord[],
    options: HistoryReplayPageOptions = {},
  ): Promise<HistoryReplayPageState> {
    this.machine = this.createMachine(options);
    let replayError: unknown;
    try {
      for (const record of records) {
        for (const emission of this.machine.project(record)) {
          this.setActiveRecordId(
            emission.sourceRecordId,
            emission.sourceTimestamp,
          );
          await this.sendUpdate(emission.update);
        }
      }
    } catch (error) {
      replayError = error;
    }

    let danglingError: unknown;
    if (options.finalizeDangling === true) {
      for (const emission of this.machine.finalize()) {
        this.setActiveRecordId(
          emission.sourceRecordId,
          emission.sourceTimestamp,
        );
        try {
          await this.sendUpdate(emission.update);
        } catch (error) {
          danglingError ??= error;
        }
      }
    }

    const replay = this.machine.snapshot();
    this.copyCumulativeUsage(replay);
    const state = {
      pendingToolCalls: replay.pendingToolCalls.map(toLegacyPendingToolCall),
      replay,
    };
    this.setActiveRecordId(null);

    if (replayError && danglingError) {
      throw new AggregateError(
        [replayError, danglingError],
        'Replay and dangling-cleanup both failed',
      );
    }
    if (replayError) throw replayError;
    if (danglingError) throw danglingError;
    return state;
  }

  // 【補足】現在の再生マシンが保持する未完了ツール呼び出しを旧形式で返す。
  getPendingToolCalls(): PendingReplayToolCall[] {
    return this.machine
      .snapshot()
      .pendingToolCalls.map(toLegacyPendingToolCall);
  }

  // 【補足】現在の再生マシンの状態スナップショットを返す。
  getReplayState(): TranscriptReplayStateV1 {
    return this.machine.snapshot();
  }

  // 【補足】再生マシンを作る。初期状態には、持ち越しの未完了呼び出し、累積使用量（ctx にあればコピー、
  // 無ければ 0）、Goal 状態を入れる。onDiagnostic では、Goal 条件文の形式不正だけを標準エラーに出力する
  // （それ以外の診断は黙って無視する）。
  private createMachine(
    options: HistoryReplayPageOptions = {},
  ): TranscriptReplayMachine {
    const cumulative = this.ctx.cumulativeUsage;
    const initialState: TranscriptReplayStateV1 = {
      v: 1,
      pendingToolCalls: (options.pendingToolCalls ?? []).map(
        toPendingTranscriptToolCall,
      ),
      cumulativeUsage: cumulative
        ? { ...cumulative }
        : {
            promptTokens: 0,
            cachedTokens: 0,
            candidateTokens: 0,
            apiTimeMs: 0,
          },
      ...(options.goalState ? { goalState: options.goalState } : {}),
      ...(options.goalCause ? { goalCause: options.goalCause } : {}),
    };
    return createTranscriptReplayMachine({
      initialState,
      gaps: options.gaps,
      presentation: this.presentationAdapter(),
      ...(options.skipFinalizeCallIds
        ? { skipFinalizeCallIds: options.skipFinalizeCallIds }
        : {}),
      ...(options.includeTiming ? { includeTiming: true } : {}),
      onDiagnostic: (diagnostic) => {
        if (
          diagnostic.code === 'malformed_part' &&
          diagnostic.path ===
            'systemPayload.outputHistoryItems.goalStatus.condition'
        ) {
          writeStderrLineSafe(`qwen: ${diagnostic.message}`);
        }
      },
    });
  }

  // 【補足】再生マシンに渡す表示用アダプター。ツールのメタデータ解決、履歴欠落の通知文の整形、
  // ツール結果の前置コンテンツ生成を CLI 側の実装で提供する（acp-bridge は CLI の UI 実装に依存しないため）。
  private presentationAdapter(): TranscriptReplayPresentationAdapter {
    return {
      resolveToolMetadata: (toolName, args) =>
        this.toolCallEmitter.resolveToolMetadata(toolName, { ...args }),
      formatHistoryGap: (gap) => formatHistoryGapNotice(gap),
      buildToolResultContentPrefix,
    };
  }

  // 【補足】`Parameters<F>[0]` は関数型 F の第 1 引数の型を取り出すユーティリティ型（ここでは SessionUpdate）。
  private async sendUpdate(
    update: Parameters<SessionEmitterContext['sendUpdate']>[0],
  ): Promise<void> {
    await this.ctx.sendUpdate(update);
  }

  // 【補足】再生マシンで累積した使用量を ctx.cumulativeUsage に書き戻す。オブジェクトを差し替えず
  // プロパティを上書きするのは、MessageEmitter / PlanEmitter が同じオブジェクト参照を共有しているため。
  private copyCumulativeUsage(state: TranscriptReplayStateV1): void {
    const cumulative = this.ctx.cumulativeUsage;
    if (!cumulative) return;
    cumulative.promptTokens = state.cumulativeUsage.promptTokens;
    cumulative.cachedTokens = state.cumulativeUsage.cachedTokens;
    cumulative.candidateTokens = state.cumulativeUsage.candidateTokens;
    cumulative.apiTimeMs = state.cumulativeUsage.apiTimeMs;
  }

  private setActiveRecordId(recordId: string | null, timestamp?: string): void {
    this.ctx.setActiveRecordId?.(recordId, timestamp);
  }
}

// 【補足】CLI 側の旧形式（PendingReplayToolCall）→ acp-bridge 側の形式（PendingTranscriptToolCall）への変換。
// recordId ⇔ sourceRecordId、timestamp ⇔ sourceTimestamp の名前の違いを吸収し、未設定の任意項目は含めない。
function toPendingTranscriptToolCall(
  pending: PendingReplayToolCall,
): PendingTranscriptToolCall {
  return {
    callId: pending.callId,
    toolName: pending.toolName,
    ...(pending.resolvedToolName
      ? { resolvedToolName: pending.resolvedToolName }
      : {}),
    sourceRecordId: pending.recordId,
    ...(pending.timestamp ? { sourceTimestamp: pending.timestamp } : {}),
    ...(pending.rawCallId ? { rawCallId: pending.rawCallId } : {}),
    ...(pending.timingMatched ? { timingMatched: true as const } : {}),
  };
}

// 【補足】上の逆変換（acp-bridge 形式 → CLI 側の旧形式）。
function toLegacyPendingToolCall(
  pending: PendingTranscriptToolCall,
): PendingReplayToolCall {
  return {
    callId: pending.callId,
    toolName: pending.toolName,
    ...(pending.resolvedToolName
      ? { resolvedToolName: pending.resolvedToolName }
      : {}),
    recordId: pending.sourceRecordId,
    ...(pending.sourceTimestamp ? { timestamp: pending.sourceTimestamp } : {}),
    ...(pending.rawCallId ? { rawCallId: pending.rawCallId } : {}),
    ...(pending.timingMatched ? { timingMatched: true as const } : {}),
  };
}
