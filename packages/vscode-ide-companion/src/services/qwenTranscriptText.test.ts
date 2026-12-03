/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { qwenRecordToText } from './qwenTranscriptText.js';

// 【補足】このファイルの役割: qwenRecordToText()（qwenTranscriptText.ts）のユニットテスト。
// qwenRecordToText は CLI の会話履歴 JSONL の 1 レコードを、画面表示・検索・エクスポート用の
// プレーンテキストへ変換する関数。user レコードでは core の projectUserTranscriptForDisplay() を通し、
// 「ユーザーが実際に入力した文字列」を取り出し、フック（UserPromptSubmit hook）が
// `<qwen:user-prompt-submit-context>` タグで注入したコンテキストを取り除く。
// 主な利用元は qwenSessionReader.ts（セッション一覧・復元）など。
// 純粋関数なのでモックは使わず、入力レコードと期待文字列だけで検証している。

describe('qwenRecordToText', () => {
  // 【補足】systemPayload.displayText がある場合はそれを最優先で返すこと、
  // さらに displayText が空文字 '' のときも「未設定」とみなさず '' を返すことを検証する。
  // （`??` は null/undefined のときだけ右辺を使うため、'' はそのまま採用される。
  //  Java の Optional.orElse と違い、空文字は「値あり」として扱われる点に注意。）
  it('uses display metadata, including an empty display projection', () => {
    const record = {
      type: 'user',
      message: {
        parts: [
          { text: 'expanded model prompt' },
          {
            text: [
              '<qwen:user-prompt-submit-context>',
              'hook-only context',
              '</qwen:user-prompt-submit-context>',
            ].join('\n'),
          },
        ],
      },
      systemPayload: {
        displayText: 'raw @file prompt',
        hookContext: 'hook-only context',
      },
    };

    expect(qwenRecordToText(record)).toBe('raw @file prompt');
    expect(
      qwenRecordToText({
        ...record,
        systemPayload: { ...record.systemPayload, displayText: '' },
      }),
    ).toBe('');
  });

  // 【補足】バックグラウンドエージェント完了通知のような「システムが合成した user メッセージ」では、
  // displayText は UI 用の短いラベルにすぎない。この場合は displayText ではなく
  // モデルに渡した本文（parts のテキスト）を返すことを確認する。
  // core の projectUserTranscriptForDisplay() は、hookContext も末尾のフックタグ part も
  // 持たないレコードでは displayText を採用しない。その区別を固定するテスト。
  it('keeps synthetic user model text instead of its display label', () => {
    expect(
      qwenRecordToText({
        type: 'user',
        message: { parts: [{ text: 'notification model text' }] },
        systemPayload: { displayText: 'Background agent completed' },
      }),
    ).toBe('notification model text');
  });

  // 【補足】systemPayload が無い（古い形式の）レコードでも、最後の part が
  // 開始タグ〜終了タグだけで完結しているフックコンテキストなら取り除くことを確認する。
  it('strips a complete final tag-only context part', () => {
    expect(
      qwenRecordToText({
        type: 'user',
        message: {
          parts: [
            { text: 'user prompt' },
            {
              text: [
                '<qwen:user-prompt-submit-context>',
                'hook-only context',
                '</qwen:user-prompt-submit-context>',
              ].join('\n'),
            },
          ],
        },
      }),
    ).toBe('user prompt');
  });

  // 【補足】タグで囲まれていない旧形式のコンテキストは、どこまでがユーザー入力か
  // 確実に判定できない。誤ってユーザーの文章を消すより安全側に倒し、
  // 全 part を改行で連結してそのまま残すことを確認する。
  it('preserves legacy bare context without a reliable boundary', () => {
    expect(
      qwenRecordToText({
        type: 'user',
        message: {
          parts: [
            { text: 'user prompt' },
            { text: 'legacy bare hook context' },
          ],
        },
      }),
    ).toBe('user prompt\nlegacy bare hook context');
  });
});
