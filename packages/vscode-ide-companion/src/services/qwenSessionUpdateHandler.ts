/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Qwen Session Update Handler
 *
 * Handles session updates from ACP and dispatches them to appropriate callbacks
 *
 * 日本語
 * Qwen セッション更新ハンドラー。
 * ACP（Agent Client Protocol）から届くセッション更新通知を受け取り、種類ごとに適切なコールバックへ振り分ける。
 */

// 【補足】このファイルの役割:
// - CLI（qwen エージェント）は ACP の `session/update` 通知でストリーミング応答・思考・ツール呼び出し・
//   計画（plan）・モード変更などを VS Code 拡張へ送ってくる。このクラスはその通知 1 件を解釈し、
//   `sessionUpdate` フィールドの値で switch して QwenAgentCallbacks の該当メソッドを呼ぶ「ディスパッチャー」。
// - packages/vscode-ide-companion/src/services/qwenAgentManager.ts でインスタンス化され、
//   ACP 接続から通知が来るたびに handleSessionUpdate() が呼ばれる。
// - コールバックの先は最終的に Webview（チャット UI）への postMessage につながる。
// - Java でいえば「イベント種別ごとに Listener を呼び分ける Visitor/Dispatcher」に近い。

import { logger } from '../utils/logger.js';
import type {
  SessionNotification,
  AvailableCommand,
} from '@agentclientprotocol/sdk';
import type { SessionUpdateMeta } from '../types/acpTypes.js';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type {
  QwenAgentCallbacks,
  UsageStatsPayload,
} from '../types/chatTypes.js';

/**
 * Qwen Session Update Handler class
 * Processes various session update events and calls appropriate callbacks
 *
 * 日本語
 * Qwen セッション更新ハンドラークラス。
 * 各種セッション更新イベントを処理し、対応するコールバックを呼び出す。
 * 【補足】コールバックはすべて任意（optional）なので、未登録のものは呼ばずに無視するか、
 * onStreamChunk などへフォールバックする。
 */
export class QwenSessionUpdateHandler {
  private callbacks: QwenAgentCallbacks;

  constructor(callbacks: QwenAgentCallbacks) {
    this.callbacks = callbacks;
  }

  /**
   * Update callbacks
   *
   * 日本語
   * コールバック一式を差し替える。
   * 【補足】qwenAgentManager.ts はまず空のコールバック `{}` で生成し、後から UI 側の
   * コールバックが揃った時点でこのメソッドで差し替える。
   *
   * @param callbacks - New callback collection（新しいコールバック一式）
   */
  updateCallbacks(callbacks: QwenAgentCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Handle session update
   *
   * 日本語
   * セッション更新を処理する。
   * 【補足】主な種別と行き先:
   * 1. user_message_chunk → onStreamChunk（ユーザー発言のテキスト。【推測】セッション再生時など）
   * 2. agent_message_chunk → 通常は onStreamChunk、通知系メッセージは onMessage で確定メッセージとして保存
   * 3. agent_thought_chunk → onThoughtChunk（モデルの思考過程）
   * 4. tool_call / tool_call_update → onToolCall（ツール実行の開始・進捗・結果）
   * 5. plan → onPlan（TODO リスト形式の計画）
   * 6. current_mode_update → onModeChanged（承認モードの変更）
   * 7. available_commands_update → onAvailableCommands / onAvailableSkills（スラッシュコマンド・スキル一覧）
   *
   * @param data - ACP session update data（ACP のセッション更新データ）
   */
  handleSessionUpdate(data: SessionNotification): void {
    const update = data.update;
    // 【補足】update はユニオン型だが、ここでは種別判定用の文字列だけを取り出すため
    // 型アサーション（`as`。Java のキャストに近いが実行時チェックはない）で読む。
    const sessionUpdate = (update as { sessionUpdate?: string }).sessionUpdate;

    switch (sessionUpdate) {
      case 'user_message_chunk': {
        const text = this.getTextContent(
          (update as { content?: unknown }).content,
        );
        if (text && this.callbacks.onStreamChunk) {
          this.callbacks.onStreamChunk(text);
        }
        break;
      }

      case 'agent_message_chunk': {
        const meta = (update as { _meta?: SessionUpdateMeta | null })._meta;
        // 【補足】Stop フック（hooks 機能）が出した通知の場合は、本文ではなく
        // _meta.stopReason の文字列を表示テキストとして使う。
        const stopReason =
          meta?.source === 'stop_hook_notice' &&
          typeof meta.stopReason === 'string'
            ? meta.stopReason
            : undefined;
        const text =
          stopReason ??
          this.getTextContent((update as { content?: unknown }).content);
        // An older CLI with MessageRewriteMiddleware active emits a rewritten
        // summary (_meta.rewritten === true) in addition to the original chunk, and
        // both carry qwenDiscreteMessage. Persist only the original here so the
        // notification is not stored twice; the rewritten copy falls through to
        // onStreamChunk like any other streamed text.
        //
        // 日本語
        // MessageRewriteMiddleware が有効な古い CLI は、元のチャンクに加えて書き換え後の要約
        // （_meta.rewritten === true）も送ってくる。両方とも qwenDiscreteMessage を持つため、
        // 通知が二重に保存されないよう、ここでは元のチャンクだけを保存する。書き換え版は
        // 他のストリーミングテキストと同様に onStreamChunk へ流れる。
        // 【補足】「discrete message（独立メッセージ）」とは、ストリームの途中経過ではなく
        // バックグラウンドタスク完了通知のように 1 件で完結したメッセージのこと。
        const isDiscreteMessage =
          (meta?.qwenDiscreteMessage === true ||
            meta?.source === 'background_notification') &&
          meta?.rewritten !== true;
        if (text && isDiscreteMessage && this.callbacks.onMessage) {
          const source =
            typeof meta?.source === 'string' ? meta.source : undefined;
          // Forward the originating ACP session id so the webview can persist
          // background-notification follow-ups against the conversation that
          // owns the session, not whichever conversation happens to be active
          // in the panel right now. Without this, switching conversations
          // between triggering a background task and receiving its reply leaks
          // the reply (and its full chat-history context) into the wrong
          // conversation's persisted message store.
          //
          // 日本語
          // 発信元の ACP セッション ID も渡す。これにより Webview は、バックグラウンド通知の
          // 追跡メッセージを「いまパネルで開いている会話」ではなく「そのセッションを所有する会話」に
          // 保存できる。これがないと、バックグラウンドタスクを起動してから返答が届くまでの間に
          // 会話を切り替えた場合、返答（とその会話履歴全体のコンテキスト）が別の会話の
          // 保存メッセージに混入してしまう。
          const sessionId =
            typeof data.sessionId === 'string' ? data.sessionId : undefined;
          this.callbacks.onMessage({
            role: 'assistant',
            content: text,
            timestamp:
              typeof meta?.timestamp === 'number' ? meta.timestamp : Date.now(),
            ...(source ? { source } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
          // 【補足】`...(cond ? {k} : {})` は値があるときだけプロパティを追加する TS/JS の定番イディオム。
          // 下の分岐: stopReason 由来のテキストはストリームとしては流さない（通知専用のため）。
        } else if (
          text &&
          stopReason === undefined &&
          this.callbacks.onStreamChunk
        ) {
          this.callbacks.onStreamChunk(text);
        }
        // 【補足】チャンクの _meta にトークン使用量が載っていれば UI のトークン表示を更新する。
        this.emitUsageMeta(meta);
        break;
      }

      case 'agent_thought_chunk': {
        const text = this.getTextContent(
          (update as { content?: unknown }).content,
        );
        if (text) {
          if (this.callbacks.onThoughtChunk) {
            this.callbacks.onThoughtChunk(text);
          } else if (this.callbacks.onStreamChunk) {
            // Fallback to regular stream processing
            // 通常のストリーム処理にフォールバックする（思考用コールバックが未登録の場合）
            logger.log(
              '[SessionUpdateHandler] 🧠 Falling back to onStreamChunk',
            );
            this.callbacks.onStreamChunk(text);
          }
        }
        this.emitUsageMeta(
          (update as { _meta?: SessionUpdateMeta | null })._meta,
        );
        break;
      }

      case 'tool_call': {
        // Handle new tool call
        // 新しいツール呼び出しを処理する
        // 【補足】`'toolCallId' in update` は型ガード（type guard）。in 演算子でプロパティの存在を
        // 確認すると、TypeScript はその分岐内で update を toolCallId を持つ型に絞り込む。
        if (this.callbacks.onToolCall && 'toolCallId' in update) {
          const meta = update._meta as SessionUpdateMeta | undefined;
          const timestamp =
            typeof meta?.timestamp === 'number' ? meta.timestamp : undefined;
          this.callbacks.onToolCall({
            toolCallId: update.toolCallId as string,
            kind: (update.kind as string) || undefined,
            title: (update.title as string) || undefined,
            status: (update.status as string) || undefined,
            rawInput: update.rawInput,
            rawOutput: (update as { rawOutput?: unknown }).rawOutput,
            content: update.content as
              | Array<Record<string, unknown>>
              | undefined,
            locations: update.locations as
              | Array<{ path: string; line?: number | null }>
              | undefined,
            ...(timestamp !== undefined && { timestamp }),
          });
        }
        break;
      }

      case 'tool_call_update': {
        // 【補足】_meta.toolLifecycle だけを伝える更新（status も content も持たない）は
        // UI に表示すべき変化がないので無視する。無視しないと空の更新でツールカードが上書きされる。
        // それ以外は tool_call と同じ形で onToolCall に渡し、UI 側で toolCallId をキーにマージされる。
        if (
          update._meta?.['toolLifecycle'] !== undefined &&
          !('status' in update) &&
          !('content' in update)
        ) {
          break;
        }
        if (this.callbacks.onToolCall && 'toolCallId' in update) {
          const meta = update._meta as SessionUpdateMeta | undefined;
          const timestamp =
            typeof meta?.timestamp === 'number' ? meta.timestamp : undefined;
          this.callbacks.onToolCall({
            toolCallId: update.toolCallId as string,
            kind: (update.kind as string) || undefined,
            title: (update.title as string) || undefined,
            status: (update.status as string) || undefined,
            rawInput: update.rawInput,
            rawOutput: (update as { rawOutput?: unknown }).rawOutput,
            content: update.content as
              | Array<Record<string, unknown>>
              | undefined,
            locations: update.locations as
              | Array<{ path: string; line?: number | null }>
              | undefined,
            ...(timestamp !== undefined && { timestamp }),
          });
        }
        break;
      }

      case 'plan': {
        if ('entries' in update) {
          const entries = update.entries as Array<{
            content: string;
            priority: 'high' | 'medium' | 'low';
            status: 'pending' | 'in_progress' | 'completed';
          }>;

          if (this.callbacks.onPlan) {
            this.callbacks.onPlan(entries);
          } else if (this.callbacks.onStreamChunk) {
            // Fallback to stream processing
            // ストリーム処理にフォールバックする（計画を番号付きテキストに整形して流す）
            const planText =
              '\n📋 Plan:\n' +
              entries
                .map(
                  (entry, i) =>
                    `${i + 1}. [${entry.priority}] ${entry.content}`,
                )
                .join('\n');
            this.callbacks.onStreamChunk(planText);
          }
        }
        break;
      }

      case 'current_mode_update': {
        // Notify UI about mode change
        // モード変更を UI に通知する（承認モード: plan / default / auto-edit / yolo など）
        try {
          const modeId = (
            update as unknown as { currentModeId?: ApprovalModeValue }
          ).currentModeId;
          if (modeId && this.callbacks.onModeChanged) {
            this.callbacks.onModeChanged(modeId);
          }
        } catch (err) {
          logger.warn(
            '[SessionUpdateHandler] Failed to handle mode update',
            err,
          );
        }
        break;
      }

      case 'available_commands_update': {
        // Notify UI about available commands
        // 利用可能なコマンドを UI に通知する
        // 【補足】スキル一覧は ACP 標準ではないため _meta.availableSkills に載ってくる。
        // 無い場合も空配列で通知し、UI 側の古い一覧をクリアする。
        try {
          const commands = (
            update as unknown as { availableCommands?: AvailableCommand[] }
          ).availableCommands;
          if (commands && this.callbacks.onAvailableCommands) {
            this.callbacks.onAvailableCommands(commands);
          }

          const meta = (update as { _meta?: SessionUpdateMeta | null })._meta;
          if (this.callbacks.onAvailableSkills) {
            this.callbacks.onAvailableSkills(meta?.availableSkills ?? []);
          }
        } catch (err) {
          logger.warn(
            '[SessionUpdateHandler] Failed to handle available commands update',
            err,
          );
        }
        break;
      }

      default:
        logger.log(
          '[SessionUpdateHandler] Unhandled session update type:',
          sessionUpdate,
        );
        break;
    }
  }

  // 【補足】ACP の content ブロック（{ type: 'text', text: '...' } など）から text だけを安全に取り出す。
  // 画像など text を持たないブロックや不正な値なら undefined を返す。
  private getTextContent(content: unknown): string | undefined {
    if (!content || typeof content !== 'object') {
      return undefined;
    }
    const text = (content as { text?: unknown }).text;
    return typeof text === 'string' ? text : undefined;
  }

  // 【補足】_meta に含まれるトークン使用量（usage）と所要時間（durationMs）を
  // onUsageUpdate で UI に通知する。CLI のバージョンによりフィールド名が異なる
  // （inputTokens と promptTokens など）ため、新旧どちらの名前でも読めるよう `??` で相互補完し、
  // 新旧両方の名前で値を詰めて渡す（UI 側がどちらの名前を参照しても動くようにするため）。
  private emitUsageMeta(meta?: SessionUpdateMeta | null): void {
    if (!meta || !this.callbacks.onUsageUpdate) {
      return;
    }

    const raw = meta.usage as Record<string, unknown> | null | undefined;
    if (!raw && meta.durationMs == null) return;
    const usage = raw
      ? {
          // SDK field names
          // SDK のフィールド名
          inputTokens:
            (raw['inputTokens'] as number | null | undefined) ??
            (raw['promptTokens'] as number | null | undefined),
          outputTokens:
            (raw['outputTokens'] as number | null | undefined) ??
            (raw['completionTokens'] as number | null | undefined),
          thoughtTokens:
            (raw['thoughtTokens'] as number | null | undefined) ??
            (raw['thoughtsTokens'] as number | null | undefined),
          totalTokens: raw['totalTokens'] as number | null | undefined,
          cachedReadTokens:
            (raw['cachedReadTokens'] as number | null | undefined) ??
            (raw['cachedTokens'] as number | null | undefined),
          cachedWriteTokens: raw['cachedWriteTokens'] as
            | number
            | null
            | undefined,
          // Legacy compat
          // 旧フィールド名との互換用
          promptTokens:
            (raw['promptTokens'] as number | null | undefined) ??
            (raw['inputTokens'] as number | null | undefined),
          completionTokens:
            (raw['completionTokens'] as number | null | undefined) ??
            (raw['outputTokens'] as number | null | undefined),
          thoughtsTokens:
            (raw['thoughtsTokens'] as number | null | undefined) ??
            (raw['thoughtTokens'] as number | null | undefined),
          cachedTokens:
            (raw['cachedTokens'] as number | null | undefined) ??
            (raw['cachedReadTokens'] as number | null | undefined),
        }
      : undefined;

    const payload: UsageStatsPayload = {
      usage,
      durationMs: meta.durationMs ?? undefined,
    };

    this.callbacks.onUsageUpdate(payload);
  }
}
