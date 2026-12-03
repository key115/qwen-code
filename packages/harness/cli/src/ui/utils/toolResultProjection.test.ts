/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: toolResultProjection.ts の appendToolResultsToHistory() の単体テスト。
// セッション側から届いた「ツール呼び出し（toolUse）とその結果（toolResult）」の組を、
// 画面の履歴に表示する tool_group アイテムに変換して追加する処理を検証する。
// 呼び出し元は ui/session/cliSessionBridge.ts。第 2 引数は履歴へ 1 件追加するコールバック。

import { describe, expect, it } from 'vitest';
import { CoreToolCallStatus, type HistoryItemWithoutId } from '../types.js';
import { appendToolResultsToHistory } from './toolResultProjection.js';

describe('appendToolResultsToHistory', () => {
  // 【補足】複数の結果を順序どおり 1 つの tool_group にまとめ、isError に応じて Success/Error を付けること。
  // toMatchObject は「指定したフィールドだけ一致すればよい」部分一致の検証。
  it('groups results in order and retains success versus error status', () => {
    const history: HistoryItemWithoutId[] = [];
    appendToolResultsToHistory(
      [
        {
          toolUse: {
            id: 'first',
            name: 'mcp__demo__lookup',
            input: { query: 'a' },
          },
          toolResult: { content: 'ok', isError: false },
        },
        {
          toolUse: {
            id: 'second',
            name: 'mcp__demo__lookup',
            input: { query: 'b' },
          },
          toolResult: { content: 'failed', isError: true },
        },
      ],
      (item) => history.push(item),
    );
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      type: 'tool_group',
      tools: [
        { callId: 'first', status: CoreToolCallStatus.Success },
        { callId: 'second', status: CoreToolCallStatus.Error },
      ],
    });
  });

  // 【補足】toolResult には「モデルに返す内容（content）」と「ユーザーに見せる表示用の結果（toolUseResult）」があり、
  // 画面には後者（resultDisplay）を使うこと。
  // Object.freeze で入力を凍結（書き換えると strict モードでは例外）し、元データを変更しないことも確かめる。
  it('uses structured tool results and does not mutate source data', () => {
    const result = {
      toolUse: { id: 'call-1', name: 'mcp__demo__lookup', input: {} },
      toolResult: {
        content: 'model-only content',
        isError: false,
        toolUseResult: 'display result',
      },
    };
    Object.freeze(result.toolUse);
    Object.freeze(result.toolResult);
    Object.freeze(result);
    const history: HistoryItemWithoutId[] = [];
    appendToolResultsToHistory([result], (item) => history.push(item));
    expect(history[0]).toMatchObject({
      type: 'tool_group',
      tools: [{ callId: 'call-1', resultDisplay: 'display result' }],
    });
    expect(result.toolResult.content).toBe('model-only content');
  });
});
