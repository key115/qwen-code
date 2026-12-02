/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  findRestorableAskUserQuestion,
  lastHistoryContentFromRecords,
  parseAskUserQuestionParams,
  restorableAskUserQuestionCallIds,
} from './ask-user-question-restore.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
} from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: ./ask-user-question-restore.ts の単体テスト。
// セッション再開（load/resume）時に「末尾に残った未回答の ask_user_question（ユーザーへの質問ツール）」を
// 検出して再提示できるかを判定する純粋関数群（引数検証・末尾判定・ID 抽出・記録からの末尾取得）を検証する。
// 本番では packages/core/src/core/client.ts や packages/cli/src/acp-integration/session/ 配下
// （Session.ts、history-replay-page.ts）がこれらを使う。
// content/fnCall/fnResponse/modelText は ../test-utils/model-fixtures.ts のビルダーで、
// Gemini 形式の Content / Part リテラルを簡潔に組み立てるためのテスト用ヘルパー。

// 【補足】有効な ask_user_question 引数のサンプル（質問 1 件・選択肢 2 件。選択肢は 2〜4 件が有効範囲）。

const AUQ_ARGS = {
  questions: [
    {
      question: 'Which approach?',
      header: 'Approach',
      options: [
        { label: 'Polling', description: 'Poll the API' },
        { label: 'Webhook', description: 'Use a webhook' },
      ],
    },
  ],
};

// 【補足】ツールを生成せずに引数の構造だけを検証する parseAskUserQuestionParams() のテスト。
describe('parseAskUserQuestionParams', () => {
  it('accepts a valid questions payload', () => {
    expect(parseAskUserQuestionParams(AUQ_ARGS)).toEqual(AUQ_ARGS);
  });

  // 【補足】undefined・質問 0 件・選択肢 0 件のいずれも undefined（不正）として弾くことを確認。
  it('rejects empty or mixed invalid payloads', () => {
    expect(parseAskUserQuestionParams(undefined)).toBeUndefined();
    expect(parseAskUserQuestionParams({ questions: [] })).toBeUndefined();
    expect(
      parseAskUserQuestionParams({
        questions: [{ question: 'x', header: 'H', options: [] }],
      }),
    ).toBeUndefined();
  });
});

// 【補足】履歴の最後のエントリだけを見て復元可否を判定する findRestorableAskUserQuestion() のテスト。
describe('findRestorableAskUserQuestion', () => {
  // 【補足】正常系: モデルターンが ask_user_question だけで終わっていれば復元対象となり、
  // restorableAskUserQuestionCallIds() もその呼び出し ID の集合を返す。
  // `history.at(-1)` は配列の末尾要素（Java の list.get(list.size() - 1) に相当）。
  it('hits a trailing unanswered ask_user_question', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'pick one' }] },
      content('model', fnCall('ask_user_question', AUQ_ARGS, 'call-auq')),
    ];
    const restorable = findRestorableAskUserQuestion(history.at(-1));
    expect(restorable?.functionCalls).toEqual([
      { id: 'call-auq', name: 'ask_user_question', args: AUQ_ARGS },
    ]);
    expect(restorableAskUserQuestionCallIds(history.at(-1))).toEqual(
      new Set(['call-auq']),
    );
  });

  // 【補足】シェル実行など別のツール呼び出しが同じターンに混在している場合は復元しない。
  // 質問だけ再提示すると、もう一方のツールの結果が欠けたまま会話が進んでしまうため。
  it('does not hit mixed dangling tools in the last model turn', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'do both' }] },
      content(
        'model',
        fnCall('run_shell_command', { command: 'ls' }, 'call-bash'),
        fnCall('ask_user_question', AUQ_ARGS, 'call-auq'),
      ),
    ];
    expect(findRestorableAskUserQuestion(history.at(-1))).toBeUndefined();
  });

  // 【補足】末尾がテキストだけのモデル応答、回答（functionResponse）済みのユーザーターン、
  // 履歴が空（undefined）のいずれでも復元対象にならないことを確認。
  it('does not hit when there is no dangling model turn', () => {
    expect(findRestorableAskUserQuestion(modelText('done'))).toBeUndefined();
    expect(
      findRestorableAskUserQuestion(
        content(
          'user',
          fnResponse('ask_user_question', { output: 'answered' }, 'call-auq'),
        ),
      ),
    ).toBeUndefined();
    expect(findRestorableAskUserQuestion(undefined)).toBeUndefined();
  });

  // 【補足】ask_user_question でも引数が不正なら復元しないことを確認（ID 集合も undefined）。
  it('does not hit a trailing ask_user_question with invalid params', () => {
    const last: Content = content(
      'model',
      fnCall(
        'ask_user_question',
        {
          questions: [
            {
              question: 'Pick?',
              header: 'H',
              // fail-closed: a single-option question is invalid and
              // must degrade to the failed-tool-result fallback.
              // フェイルクローズ（fail-closed）: 選択肢が 1 つだけの質問は不正なので、
              // 復元せず「ツール失敗結果」を返すフォールバックに格下げされなければならない。
              options: [{ label: 'Only', description: 'one option' }],
            },
          ],
        },
        'call-auq',
      ),
    );
    expect(findRestorableAskUserQuestion(last)).toBeUndefined();
    expect(restorableAskUserQuestionCallIds(last)).toBeUndefined();
  });
});

// 【補足】チャット未初期化時（コールドな一括リプレイ）に、保存済みレコード列から
// API 向けの最後のメッセージを取り出す lastHistoryContentFromRecords() のテスト。
describe('lastHistoryContentFromRecords', () => {
  // 【補足】末尾の type: 'system' レコードを飛ばし、その手前のモデルメッセージを返すことを確認。
  it('returns the last non-system message', () => {
    const last = lastHistoryContentFromRecords([
      { type: 'user', message: { role: 'user', parts: [{ text: 'pick' }] } },
      {
        type: 'assistant',
        message: content(
          'model',
          fnCall('ask_user_question', AUQ_ARGS, 'call-auq'),
        ),
      },
      { type: 'system', message: { role: 'user', parts: [{ text: 'noise' }] } },
    ]);
    expect(last?.role).toBe('model');
    expect(restorableAskUserQuestionCallIds(last)).toEqual(
      new Set(['call-auq']),
    );
  });

  // 【補足】system レコードや message を持たないレコードしか無ければ undefined を返す。
  it('returns undefined when there is no API-facing message', () => {
    expect(
      lastHistoryContentFromRecords([{ type: 'system' }, { type: 'user' }]),
    ).toBeUndefined();
  });
});
