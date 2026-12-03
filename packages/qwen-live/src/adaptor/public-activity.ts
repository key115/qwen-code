/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP の session/update 通知（sessionUpdate）から、ユーザー（音声モデル）に見せてよい
// 「公開アクティビティ」だけを抜き出して BackendEvent の 'activity' に変換する。
// 呼び出し元: acp-adaptor.ts（ACP 通知の処理）と qwen-code-adaptor.ts（qwen serve の SSE イベント処理）。
import { isRecord, stripControlSequences } from './adaptor-utils.js';
import type { BackendEvent } from './types.js';

// 【補足】update の sessionUpdate 種別ごとの変換:
// - agent_message_chunk: エージェントの発話テキスト。バックグラウンドタスク由来の通知（_meta.source）は除外する。
// - plan: 計画エントリ（最大 24 件）を "[status] 内容" 形式の行にする。不明な status は pending 扱い。
// - tool_call_update: ツール呼び出しのタイトル・状態・テキスト内容を連結する。
// - その他: undefined（無視）。
// 最後に制御文字（ANSI エスケープなど）を除去して 8192 文字に切り詰め、空なら undefined を返す。
// 戻り値の型 Extract<BackendEvent, { type: 'activity' }> は、ユニオン型から type が 'activity' の
// メンバーだけを取り出す TypeScript のユーティリティ型。
export function publicActivity(
  update: Record<string, unknown>,
  jobRef?: string,
): Extract<BackendEvent, { type: 'activity' }> | undefined {
  const kind = update['sessionUpdate'];
  let activity: 'message' | 'plan' | 'tool';
  let text = '';
  if (kind === 'agent_message_chunk') {
    const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
    if (
      meta?.['source'] === 'background_task_completed' ||
      meta?.['source'] === 'background_notification' ||
      meta?.['source'] === 'background_notification_turn_started'
    )
      return;
    const content = update['content'];
    if (!isRecord(content) || typeof content['text'] !== 'string') return;
    activity = 'message';
    text = content['text'];
  } else if (kind === 'plan') {
    if (!Array.isArray(update['entries'])) return;
    activity = 'plan';
    text = update['entries']
      .slice(0, 24)
      .flatMap((entry) => {
        if (!isRecord(entry) || typeof entry['content'] !== 'string') return [];
        const status = ['pending', 'in_progress', 'completed'].includes(
          String(entry['status']),
        )
          ? String(entry['status'])
          : 'pending';
        return [`[${status}] ${entry['content'].slice(0, 1024)}`];
      })
      .join('\n');
  } else if (kind === 'tool_call_update') {
    activity = 'tool';
    const parts: string[] = [];
    if (typeof update['title'] === 'string') parts.push(update['title']);
    if (
      ['pending', 'in_progress', 'completed', 'failed'].includes(
        String(update['status']),
      )
    )
      parts.push(`[${String(update['status'])}]`);
    if (Array.isArray(update['content'])) {
      for (const part of update['content'].slice(0, 24)) {
        if (!isRecord(part) || part['type'] !== 'content') continue;
        const content = part['content'];
        if (
          isRecord(content) &&
          content['type'] === 'text' &&
          typeof content['text'] === 'string'
        )
          parts.push(content['text']);
      }
    }
    text = parts.join('\n');
  } else return;
  text = stripControlSequences(text).slice(0, 8192);
  if (!text) return;
  return {
    type: 'activity',
    kind: activity,
    text,
    ...(jobRef ? { jobRef } : {}),
  };
}
