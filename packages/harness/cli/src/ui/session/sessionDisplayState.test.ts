/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { historyDisplay } from './sessionDisplayState.js';

// 【補足】このファイルの役割: sessionDisplayState.ts の historyDisplay() を検証する。
// セッションに保存された履歴レコード（SDK 形式の user / assistant / system メッセージなど）を、
// TUI の履歴表示項目（HistoryItemWithoutId: 'user' / 'gemini'（AI 応答） / 'info' / 'error' など）に変換する関数。
// セッションを復元・接続したときに、過去の会話を画面に再表示するために使われる。

describe('generic session history display', () => {
  // 【補足】通常の会話（ユーザー・AI 応答）と system 通知（info / error）を表示項目に変換し、
  // 既に表示形式で保存されているレコード（tool_group）は同じオブジェクトのまま通すことを検証。
  it('renders conversation messages and notices while retaining stored display records', () => {
    const tool = { type: 'tool_group', tools: [] };
    expect(
      historyDisplay([
        { type: 'user', message: { role: 'user', content: 'question' } },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'answer' }],
          },
        },
        { type: 'system', level: 'info', content: 'interrupted' },
        { type: 'system', level: 'error', content: 'failed' },
        tool,
      ]),
    ).toEqual([
      { type: 'user', text: 'question' },
      { type: 'gemini', text: 'answer' },
      { type: 'info', text: 'interrupted' },
      { type: 'error', text: 'failed' },
      tool,
    ]);
  });
  // 【補足】画面に出すべきでないものは除外する: 内部的に挿入されたプロンプト（isMeta: true）、
  // ツール結果だけのユーザーメッセージ（API 上は user ロールで送られるがユーザーの発言ではない）、空の AI 応答。
  it('does not render synthetic prompts, tool results or empty assistant content', () => {
    expect(
      historyDisplay([
        {
          type: 'user',
          isMeta: true,
          message: { role: 'user', content: 'internal' },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tool-1', content: 'done' },
            ],
          },
        },
        { type: 'assistant', message: { role: 'assistant', content: [] } },
      ]),
    ).toEqual([]);
  });
  // 【補足】ユーザーが送った画像は失わず、images（media_type と data）として表示項目に残す。
  it('preserves images in ordinary conversation history', () => {
    expect(
      historyDisplay([
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'image',
                },
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        type: 'user',
        text: '',
        images: [{ media_type: 'image/png', data: 'image' }],
      },
    ]);
  });
});
