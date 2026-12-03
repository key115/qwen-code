/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮後の履歴に「セッション告知（compaction prefix）」を引き継ぐ処理と、
// 保持された末尾（preserved segment）の表示制御。
// - retainCompactionPrefix: 要約メッセージの直後に、skill 一覧・環境情報・日付などのセッション告知を再配置する
//   （fork-compact.ts から呼ばれる）。これが無いと圧縮後に Skill/Agent/MCP の一覧を再送したり失ったりする。
// - getCompactionReplayMessages: 圧縮結果を UI に再生する際、保持済み assistant メッセージを重複表示しないよう印を付ける
//   （event-bus/llm/request-preparation.ts、cli の sessionCompactCommand.ts から呼ばれる）。
// - isSessionStartHookOutput: SessionStart フック出力かを判定（apply-post-compact.ts でも使用）。
import { randomUUID } from 'node:crypto';
import { HookEventName } from '../hooks/types.js';
import type { Message } from './message-types.js';

// 【補足】境界マーカーの compactMetadata.preservedSegment.messageUuids に含まれる assistant メッセージに
// isVisibleInTranscriptOnly: true を付けたコピーを返す。保持区間が無ければ履歴をそのまま返す。
export function getCompactionReplayMessages(
  history: readonly Message[],
): readonly Message[] {
  const boundary = history.find(
    (message) =>
      message.type === 'system' && message.subtype === 'compact_boundary',
  );
  const messageUuids =
    boundary?.type === 'system'
      ? boundary.compactMetadata?.preservedSegment?.messageUuids
      : undefined;
  if (!messageUuids?.length) return history;

  const preservedUuids = new Set(messageUuids);
  // 仅标记交付副本，原始历史仍供持久化、恢复和模型上下文使用。
  // 渡すコピーにだけ印を付ける。元の履歴は永続化・復元・モデルのコンテキストにそのまま使われる。
  return history.map((message) =>
    message.type === 'assistant' && preservedUuids.has(message.uuid)
      ? { ...message, isVisibleInTranscriptOnly: true }
      : message,
  );
}

// 【補足】attachment のうち、SessionStart イベントのフック出力（hook_output / hook_success）かを判定する。
// attachment の型ごとにイベント名を持つキーが異なる（hookEventName / hookEvent）点に注意。
export function isSessionStartHookOutput(message: Message): boolean {
  if (message.type !== 'attachment') return false;
  const attachment = message.attachment;
  if (attachment.type === 'hook_output') {
    return attachment['hookEventName'] === HookEventName.SessionStart;
  }
  if (attachment.type === 'hook_success') {
    return attachment['hookEvent'] === HookEventName.SessionStart;
  }
  return false;
}

// These announcements describe the session, rather than a historical tool read.
// これらの告知は過去のツール読み取りではなく、セッション自体を説明するもの（圧縮後も残すべき添付の種類）。
const PREFIX_ATTACHMENTS = new Set([
  'skill_listing',
  'agent_listing_delta',
  'environment',
  'session_context',
  'date',
  'hook_additional_context',
  'hook_success',
  'hook_output',
  'auto_mode',
  'mcp_instructions_delta',
  'mcp_lazy_tools_delta',
  'subagent_listing',
]);

/** Retain session announcements independently of the summarized conversation. （要約された会話とは独立に、セッション告知を保持する。） */
// 【補足】newHistory を破壊的に変更する（戻り値なし）。手順:
// 1. newHistory 中の要約メッセージ（isCompactSummary の user）を探し、isCompactionPrefix を付ける。
// 2. 旧履歴にすでに prefix 印付きのメッセージがあればそれを、無ければ最初の assistant 応答より前の
//    告知系 attachment と meta user メッセージを prefix として採用する。
// 3. SessionStart フック出力を除き、新しい UUID を振って要約の直後に splice で挿入する。
// 4. 保持区間（preservedMessages）があれば、境界の compactMetadata に head/anchor/tail の UUID を記録し、
//    resume 時に既存レコードを新しい prefix の後ろへ繋ぎ直せるようにする。
export function retainCompactionPrefix(
  history: readonly Message[],
  newHistory: Message[],
  preservedMessages: readonly Message[] = [],
): void {
  const summary = newHistory.find(
    (m) => m.type === 'user' && m.isCompactSummary,
  );
  if (!summary) return;
  summary.isCompactionPrefix = true;
  const existing = history.filter(
    (m) => m.isCompactionPrefix && !m.isCompactSummary,
  );
  const firstResponse = history.findIndex((m) => m.type === 'assistant');
  const initial = firstResponse < 0 ? [] : history.slice(0, firstResponse);
  const prefix = existing.length
    ? existing
    : initial.filter(
        (m) =>
          (m.type === 'attachment' &&
            PREFIX_ATTACHMENTS.has(m.attachment.type)) ||
          (m.type === 'user' &&
            m.isMeta === true &&
            !m.isCompactSummary &&
            !m.isVirtual),
      );
  newHistory.splice(
    newHistory.indexOf(summary) + 1,
    0,
    // SessionStart(compact) supplies fresh context, including for resumed legacy prefixes.
    // SessionStart(compact) フックが新しいコンテキストを供給するので（resume した旧形式の prefix も含め）ここでは除外する。
    ...prefix.filter((m) => !isSessionStartHookOutput(m)).map((m) => ({
      ...m,
      // These are fresh post-boundary context records; retained responses keep IDs.
      // これらは境界後の新しいコンテキストレコードなので新 UUID を振る。保持された応答は ID を維持する。
      uuid: randomUUID(),
      isCompactionPrefix: true,
    })),
  );
  const boundary = newHistory.find(
    (message) =>
      message.type === 'system' && message.subtype === 'compact_boundary',
  );
  const anchor = newHistory.at(-1);
  if (
    boundary?.type === 'system' &&
    boundary.compactMetadata &&
    anchor &&
    preservedMessages.length > 0
  ) {
    // The tail already exists on disk. Link its original UUIDs after the new
    // prefix when resuming instead of appending duplicate conversation records.
    // 末尾区間はすでにディスク上にある。resume 時は会話レコードを重複追記せず、
    // 元の UUID を新しい prefix の後ろへリンクする。
    boundary.compactMetadata.preservedSegment = {
      headUuid: preservedMessages[0]!.uuid,
      anchorUuid: anchor.uuid,
      tailUuid: preservedMessages.at(-1)!.uuid,
      messageUuids: preservedMessages.map((message) => message.uuid),
    };
  }
}
