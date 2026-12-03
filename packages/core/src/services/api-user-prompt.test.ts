/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Content } from '@google/genai';
import {
  countApiUserPrompts,
  findApiRewindCutPoint,
  isApiUserPrompt,
} from './api-user-prompt.js';
import {
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
} from '../core/environmentContext.js';
import { modelText, userText } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: api-user-prompt.ts の単体テスト。
// 会話の巻き戻し（rewind）では「モデル送信用の履歴（API history、Gemini 形式の Content[]）の中で
// N 番目の本物のユーザープロンプトの直前で切る」必要がある。ところが 'user' ロールのエントリには
// ツール結果（functionResponse）、<system-reminder>、タスク通知、消去済みメディアのプレースホルダーなど
// ユーザーが打ち込んでいない構造上のエントリも混ざる。それらを正しく除外できるかをここで検証する。
// 検証対象:
//   1. isApiUserPrompt: 1 エントリが本物のプロンプトかの判定（オプションごとの差分を含む）
//   2. findApiRewindCutPoint: N 番目のターンへ巻き戻すときの切り詰め位置（配列インデックス）
//   3. countApiUserPrompts: 本物のプロンプト数
// 判定がずれると巻き戻しで「別のターン」が黙って切り捨てられるため、境界ケースを細かく固定している。
// 本番の呼び出し元: packages/cli/src/ui/utils/historyMapping.ts（TUI）、ACP 側の巻き戻し処理。

// 【補足】以下はテスト用の Content を手早く作るヘルパー。
// user/model は単一テキストのエントリ、reminder は <system-reminder> タグで包んだ user エントリ
// （起動時コンテキストやターンごとのリマインダーを模す）、toolResult はツール実行結果
// （functionResponse）だけを持つ user エントリ。Gemini API ではツール結果も role: 'user' で送られるため、
// 「role が user でも人間の入力ではない」ケースを作るのに使う。
const user = (text: string): Content => ({
  role: 'user',
  parts: [{ text }],
});
const model = (text: string): Content => ({
  role: 'model',
  parts: [{ text }],
});
const reminder = (text: string): Content =>
  userText(`${SYSTEM_REMINDER_OPEN}${text}${SYSTEM_REMINDER_CLOSE}`);
const toolResult = (): Content => ({
  role: 'user',
  parts: [{ functionResponse: { name: 'x', response: { output: 'ok' } } }],
});

/**
 * A summarizing-compressed session's prefix, matching
 * `detectCompressedPrefixLength`'s exact sentinels: the reminder prelude, a
 * user entry whose text contains 'Resume the prior task', and a model ack
 * whose first part is exactly 'Got it. Thanks for the additional context!'.
 * Both walks skip it via `includeCompressed: true`; without that flag the
 * synthetic summary entry counts as a real prompt and every ordinal shifts.
 *
 * 日本語
 * 要約型の圧縮（summarizing compression）を受けたセッションの先頭部分（prefix）。
 * `detectCompressedPrefixLength` が検出に使う目印（sentinel）と完全に一致させている:
 * リマインダーの前置き、'Resume the prior task' を含む user エントリ、
 * そして最初のパートがちょうど 'Got it. Thanks for the additional context!' であるモデルの応答。
 * カウント・切り詰めの両処理は `includeCompressed: true` でこの部分を読み飛ばす。
 * このフラグが無いと、合成された要約エントリが本物のプロンプトとして数えられ、すべての序数がずれる。
 * 【補足】圧縮後の履歴はユーザーが入力していない要約エントリから始まるので、それを
 * 「1 番目のターン」と数えないことを確認するためのフィクスチャ。
 */
const compressedPrefix = (): Content[] => [
  reminder('startup'),
  user('<summary>…</summary>\nResume the prior task from where it left off.'),
  modelText('Got it. Thanks for the additional context!'),
];

const CLEARED_MEDIA = '[Old inline media cleared: image/png]';
const TODO_GUARD = '[Todo Stop Guard] continue';
const isTodoGuard = (text: string) => text.startsWith('[Todo Stop Guard] ');

describe('isApiUserPrompt', () => {
  it('accepts a plain user prompt and rejects non-prompt entries', () => {
    expect(isApiUserPrompt(user('hello'))).toBe(true);
    expect(isApiUserPrompt(model('hi'))).toBe(false);
    expect(isApiUserPrompt(toolResult())).toBe(false);
    expect(isApiUserPrompt(reminder('startup'))).toBe(false);
    expect(isApiUserPrompt({ role: 'user', parts: [] })).toBe(false);
  });

  it('keeps a genuine turn that merely carries a prepended reminder', () => {
    const content: Content = {
      role: 'user',
      parts: [
        { text: `${SYSTEM_REMINDER_OPEN}ctx${SYSTEM_REMINDER_CLOSE}` },
        { text: 'the real prompt' },
      ],
    };
    expect(isApiUserPrompt(content)).toBe(true);
  });

  it('rejects an entry mixing a tool result with prompt text', () => {
    const content: Content = {
      role: 'user',
      parts: [
        { functionResponse: { name: 'x', response: { output: 'ok' } } },
        { text: 'trailing text' },
      ],
    };
    expect(isApiUserPrompt(content)).toBe(false);
  });

  describe('excludeClearedMediaPlaceholders (the TUI binding)', () => {
    it('drops a placeholder-only entry only when the option is set', () => {
      expect(isApiUserPrompt(user(CLEARED_MEDIA))).toBe(true);
      expect(
        isApiUserPrompt(user(CLEARED_MEDIA), {
          excludeClearedMediaPlaceholders: true,
        }),
      ).toBe(false);
    });

    it('keeps a prompt that merely begins with the placeholder prefix', () => {
      const prefixed = user('[Old inline media cleared: what does this mean?');
      expect(
        isApiUserPrompt(prefixed, { excludeClearedMediaPlaceholders: true }),
      ).toBe(true);
    });

    it('keeps an entry that mixes a placeholder with real prompt text', () => {
      const mixed: Content = {
        role: 'user',
        parts: [{ text: CLEARED_MEDIA }, { text: 'and my question' }],
      };
      expect(
        isApiUserPrompt(mixed, { excludeClearedMediaPlaceholders: true }),
      ).toBe(true);
    });
  });

  describe('excludeTextPart (the ACP binding)', () => {
    it('drops an entry carrying a matching text part', () => {
      expect(isApiUserPrompt(user(TODO_GUARD))).toBe(true);
      expect(
        isApiUserPrompt(user(TODO_GUARD), { excludeTextPart: isTodoGuard }),
      ).toBe(false);
    });

    it('is not applied unless the caller opts in', () => {
      // The two bindings differ here by design: the TUI binding does not
      // exclude guard prompts, the ACP binding does.
      expect(
        isApiUserPrompt(user(TODO_GUARD), {
          excludeClearedMediaPlaceholders: true,
        }),
      ).toBe(true);
    });
  });

  describe('excludeTaskNotifications (the ACP binding, #9608)', () => {
    const NOTIFICATION =
      '<task-notification>\n<task-id>agent-1</task-id>\n<status>completed</status>\n</task-notification>';
    const envelopeEntry = (): Content => user(NOTIFICATION);
    const deliveredEntry = (): Content => ({
      // A delivered ACP notification turn: per-turn reminders ride in the
      // same user entry as the envelope parts.
      role: 'user',
      parts: [
        { text: `${SYSTEM_REMINDER_OPEN}ctx${SYSTEM_REMINDER_CLOSE}` },
        { text: NOTIFICATION },
      ],
    });

    it('drops a bare envelope entry only when the option is set', () => {
      expect(isApiUserPrompt(envelopeEntry())).toBe(true);
      expect(
        isApiUserPrompt(envelopeEntry(), { excludeTaskNotifications: true }),
      ).toBe(false);
    });

    it('drops a delivered turn that carries reminder parts', () => {
      expect(isApiUserPrompt(deliveredEntry())).toBe(true);
      expect(
        isApiUserPrompt(deliveredEntry(), { excludeTaskNotifications: true }),
      ).toBe(false);
    });

    it('keeps a genuine turn that merely carries a prepended reminder', () => {
      const content: Content = {
        role: 'user',
        parts: [
          { text: `${SYSTEM_REMINDER_OPEN}ctx${SYSTEM_REMINDER_CLOSE}` },
          { text: 'the real prompt' },
        ],
      };
      expect(isApiUserPrompt(content, { excludeTaskNotifications: true })).toBe(
        true,
      );
    });

    it('keeps a real prompt that a mid-turn drain merged an envelope into', () => {
      // Merged notification parts ride a genuine user message; the entry
      // stays a real user turn and must keep its rewind ordinal.
      const mixed: Content = {
        role: 'user',
        parts: [{ text: 'second' }, { text: NOTIFICATION }],
      };
      expect(isApiUserPrompt(mixed, { excludeTaskNotifications: true })).toBe(
        true,
      );
    });

    it('keeps a prompt that merely quotes envelope text inline', () => {
      const quoted = user(`what does this mean: ${NOTIFICATION}`);
      expect(isApiUserPrompt(quoted, { excludeTaskNotifications: true })).toBe(
        true,
      );
    });

    it('shifts the rewind count back onto real prompts', () => {
      const history: Content[] = [
        reminder('startup'),
        user('A'),
        model('ra'),
        deliveredEntry(),
        model('notification reply'),
        user('B'),
      ];
      expect(countApiUserPrompts(history)).toBe(3);
      expect(
        countApiUserPrompts(history, { excludeTaskNotifications: true }),
      ).toBe(2);
      // Rewinding to the second real turn cuts at B (index 5), not at the
      // notification entry (index 3).
      expect(
        findApiRewindCutPoint(history, 1, { excludeTaskNotifications: true }),
      ).toBe(5);
    });
  });
});

describe('findApiRewindCutPoint', () => {
  const history: Content[] = [
    reminder('startup'),
    user('A'),
    model('ra'),
    user('B'),
    model('rb'),
    user('C'),
  ];

  it('rewinding to the first turn keeps only the startup prefix', () => {
    expect(findApiRewindCutPoint(history, 0)).toBe(1);
    expect(findApiRewindCutPoint(history, -1)).toBe(1);
  });

  it('cuts immediately before the target turn prompt', () => {
    expect(findApiRewindCutPoint(history, 1)).toBe(3);
    expect(findApiRewindCutPoint(history, 2)).toBe(5);
  });

  it('returns -1 when the history holds fewer prompts than requested', () => {
    expect(findApiRewindCutPoint(history, 3)).toBe(-1);
  });

  it('skips tool results rather than counting them as turns', () => {
    const withTools: Content[] = [
      user('A'),
      model('call'),
      toolResult(),
      model('ra'),
      user('B'),
    ];
    expect(findApiRewindCutPoint(withTools, 1)).toBe(4);
  });

  it('skips a summarizing-compressed prefix', () => {
    // The compressed prefix ends at index 3, so the only real prompt is the
    // one after it. Dropping `includeCompressed: true` counts the synthetic
    // summary entry too and returns 1 here instead of 3.
    const history: Content[] = [...compressedPrefix(), user('real prompt')];
    expect(findApiRewindCutPoint(history, 0)).toBe(3);
    expect(findApiRewindCutPoint(history, 1)).toBe(-1);
  });

  it('shifts the boundary when the two bindings disagree', () => {
    // The same history yields different cut points under the TUI and ACP
    // bindings — which is why the divergence is an explicit option instead
    // of a copy that can drift.
    const withPlaceholder: Content[] = [
      user('A'),
      model('ra'),
      user(CLEARED_MEDIA),
      model('rb'),
      user('C'),
    ];
    expect(
      findApiRewindCutPoint(withPlaceholder, 1, {
        excludeClearedMediaPlaceholders: true,
      }),
    ).toBe(4);
    expect(findApiRewindCutPoint(withPlaceholder, 1)).toBe(2);
  });
});

describe('countApiUserPrompts', () => {
  it('counts prompts after the startup prefix', () => {
    const history: Content[] = [
      reminder('startup'),
      user('A'),
      model('ra'),
      toolResult(),
      model('rb'),
      user('B'),
    ];
    expect(countApiUserPrompts(history)).toBe(2);
    expect(countApiUserPrompts([])).toBe(0);
  });

  it('does not count a summarizing-compressed prefix as a prompt', () => {
    // Same guard on the counting side: without `includeCompressed: true` the
    // synthetic summary entry counts and this returns 2.
    expect(
      countApiUserPrompts([...compressedPrefix(), user('real prompt')]),
    ).toBe(1);
  });

  it('honours the binding options', () => {
    const history: Content[] = [user('A'), user(TODO_GUARD), user('B')];
    expect(countApiUserPrompts(history)).toBe(3);
    expect(countApiUserPrompts(history, { excludeTextPart: isTodoGuard })).toBe(
      2,
    );
  });
});
