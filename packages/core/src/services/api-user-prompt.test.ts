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

// 【補足】CLEARED_MEDIA はマイクロコンパクション（/compress-fast）が画像などを消した後に残す
// プレースホルダー文字列。TODO_GUARD / isTodoGuard は ACP 側の「Todo Stop Guard」
// （todo が残っているのにモデルが止まろうとしたとき自動で送る継続プロンプト）を模したもので、
// excludeTextPart オプションに渡す判定関数として使う。
const CLEARED_MEDIA = '[Old inline media cleared: image/png]';
const TODO_GUARD = '[Todo Stop Guard] continue';
const isTodoGuard = (text: string) => text.startsWith('[Todo Stop Guard] ');

// 【補足】1 エントリ単位の判定ロジックの検証。オプションなしの基本挙動と、
// TUI / ACP がそれぞれ使う除外オプションの挙動を分けて確認する。
describe('isApiUserPrompt', () => {
  // 【補足】基本: 普通のプロンプトは true、モデル応答・ツール結果・リマインダーのみ・空パーツは false。
  it('accepts a plain user prompt and rejects non-prompt entries', () => {
    expect(isApiUserPrompt(user('hello'))).toBe(true);
    expect(isApiUserPrompt(model('hi'))).toBe(false);
    expect(isApiUserPrompt(toolResult())).toBe(false);
    expect(isApiUserPrompt(reminder('startup'))).toBe(false);
    expect(isApiUserPrompt({ role: 'user', parts: [] })).toBe(false);
  });

  // 【補足】リマインダーが先頭に付いていても、本文テキストがあれば本物のターンとして数える。
  // 送信時にリマインダーを同じエントリへ前置するため、これを除外すると通常のターンが数えられなくなる。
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

  // 【補足】ツール結果（functionResponse）が 1 つでも混ざっていれば、テキストがあってもプロンプトではない。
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

  // 【補足】TUI 用のオプション。メディアのみのプロンプトは TUI 上でターンとして表示されないため、
  // 消去済みプレースホルダーだけのエントリを数えると UI のターン数と API 側の数がずれる。
  describe('excludeClearedMediaPlaceholders (the TUI binding)', () => {
    // 【補足】オプション未指定（ACP 相当）では数え、指定時（TUI 相当）だけ除外することを確認。
    it('drops a placeholder-only entry only when the option is set', () => {
      expect(isApiUserPrompt(user(CLEARED_MEDIA))).toBe(true);
      expect(
        isApiUserPrompt(user(CLEARED_MEDIA), {
          excludeClearedMediaPlaceholders: true,
        }),
      ).toBe(false);
    });

    // 【補足】判定はプレースホルダーの完全な形で行うので、同じ接頭辞で始まるだけの本物の質問は除外しない。
    it('keeps a prompt that merely begins with the placeholder prefix', () => {
      const prefixed = user('[Old inline media cleared: what does this mean?');
      expect(
        isApiUserPrompt(prefixed, { excludeClearedMediaPlaceholders: true }),
      ).toBe(true);
    });

    // 【補足】画像＋質問文のプロンプトから画像だけが消された場合など、本文が残っていれば本物のターン。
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

  // 【補足】ACP 用のオプション。呼び出し側が渡す判定関数（ここでは isTodoGuard）に一致する
  // テキストパートを持つエントリを除外する。自動送信の Todo Stop Guard を「ユーザーのターン」と数えないため。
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
      // 2 つのバインディングはここで意図的に異なる: TUI 側はガードプロンプトを除外せず、ACP 側は除外する。
      // 【補足】TUI のオプション（excludeClearedMediaPlaceholders）だけを指定しても、ガードは除外されないことを確認。
      expect(
        isApiUserPrompt(user(TODO_GUARD), {
          excludeClearedMediaPlaceholders: true,
        }),
      ).toBe(true);
    });
  });

  // 【補足】ACP 用のオプション（Issue #9608）。バックグラウンドのサブエージェント等が完了したとき、
  // <task-notification> エンベロープ（包み）が user エントリとして自動配信される。
  // これはユーザーの入力ではないので巻き戻しのターン数から除外したい。ただし
  // 「本物のプロンプトに通知が合流したエントリ」や「通知文を引用しただけのプロンプト」は除外してはいけない。
  describe('excludeTaskNotifications (the ACP binding, #9608)', () => {
    const NOTIFICATION =
      '<task-notification>\n<task-id>agent-1</task-id>\n<status>completed</status>\n</task-notification>';
    const envelopeEntry = (): Content => user(NOTIFICATION);
    const deliveredEntry = (): Content => ({
      // A delivered ACP notification turn: per-turn reminders ride in the
      // same user entry as the envelope parts.
      // 配信済みの ACP 通知ターン: ターンごとのリマインダーが、エンベロープのパートと同じ user エントリに同乗する。
      role: 'user',
      parts: [
        { text: `${SYSTEM_REMINDER_OPEN}ctx${SYSTEM_REMINDER_CLOSE}` },
        { text: NOTIFICATION },
      ],
    });

    // 【補足】エンベロープ単体のエントリ: オプション指定時だけ除外される。
    it('drops a bare envelope entry only when the option is set', () => {
      expect(isApiUserPrompt(envelopeEntry())).toBe(true);
      expect(
        isApiUserPrompt(envelopeEntry(), { excludeTaskNotifications: true }),
      ).toBe(false);
    });

    // 【補足】リマインダーが同乗していても、残りが通知だけなら自動通知ターンとして除外される。
    // プランモード等でリマインダーが付くのが普通なので、これを見逃すと通知がターンとして数えられてしまう。
    it('drops a delivered turn that carries reminder parts', () => {
      expect(isApiUserPrompt(deliveredEntry())).toBe(true);
      expect(
        isApiUserPrompt(deliveredEntry(), { excludeTaskNotifications: true }),
      ).toBe(false);
    });

    // 【補足】オプション指定時でも、リマインダー＋普通の本文のエントリは除外しない（誤除外の防止）。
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
      // 合流した通知パートは本物のユーザーメッセージに同乗している。このエントリは本物のユーザーターンのままであり、
      // 巻き戻しの序数（何番目のターンか）を保持しなければならない。
      const mixed: Content = {
        role: 'user',
        parts: [{ text: 'second' }, { text: NOTIFICATION }],
      };
      expect(isApiUserPrompt(mixed, { excludeTaskNotifications: true })).toBe(
        true,
      );
    });

    // 【補足】通知タグはパート全体を包んでいる場合のみ通知とみなす。文中で引用しているだけなら本物のプロンプト。
    it('keeps a prompt that merely quotes envelope text inline', () => {
      const quoted = user(`what does this mean: ${NOTIFICATION}`);
      expect(isApiUserPrompt(quoted, { excludeTaskNotifications: true })).toBe(
        true,
      );
    });

    // 【補足】count / findCutPoint の両方にオプションが効くことの結合確認。
    // 履歴: [0]起動リマインダー [1]A [2]応答 [3]通知ターン [4]応答 [5]B
    // オプション無しでは A・通知・B の 3 件、ありでは A・B の 2 件になる。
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
      // 2 番目の本物のターンへ巻き戻すと、通知エントリ（index 3）ではなく B（index 5）で切る。
      expect(
        findApiRewindCutPoint(history, 1, { excludeTaskNotifications: true }),
      ).toBe(5);
    });
  });
});

// 【補足】findApiRewindCutPoint(history, n) は「n 番目（0 始まり）のプロンプトの直前」の配列インデックスを返す。
// 呼び出し側は history.slice(0, 戻り値) で巻き戻し後の履歴を作る。見つからなければ -1。
// 下の共通履歴では A=index1, B=index3, C=index5 で、index0 の起動リマインダーは常に残す。
describe('findApiRewindCutPoint', () => {
  const history: Content[] = [
    reminder('startup'),
    user('A'),
    model('ra'),
    user('B'),
    model('rb'),
    user('C'),
  ];

  // 【補足】最初のターン（n=0）や負の値では、起動時プレフィックス（index 0）だけを残す位置 1 を返す。
  it('rewinding to the first turn keeps only the startup prefix', () => {
    expect(findApiRewindCutPoint(history, 0)).toBe(1);
    expect(findApiRewindCutPoint(history, -1)).toBe(1);
  });

  it('cuts immediately before the target turn prompt', () => {
    expect(findApiRewindCutPoint(history, 1)).toBe(3);
    expect(findApiRewindCutPoint(history, 2)).toBe(5);
  });

  // 【補足】存在しないターン番号を要求したら -1（呼び出し側は巻き戻し不可として扱う）。
  it('returns -1 when the history holds fewer prompts than requested', () => {
    expect(findApiRewindCutPoint(history, 3)).toBe(-1);
  });

  // 【補足】ツール呼び出しの往復（model の関数呼び出し → user のツール結果）はターンとして数えない。
  // よって 2 番目のプロンプト B は index 4。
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
    // 圧縮済みプレフィックスは index 3 で終わるので、本物のプロンプトはその後ろの 1 件だけ。
    // `includeCompressed: true` を外すと合成された要約エントリも数えてしまい、ここで 3 ではなく 1 が返る。
    const history: Content[] = [...compressedPrefix(), user('real prompt')];
    expect(findApiRewindCutPoint(history, 0)).toBe(3);
    expect(findApiRewindCutPoint(history, 1)).toBe(-1);
  });

  it('shifts the boundary when the two bindings disagree', () => {
    // The same history yields different cut points under the TUI and ACP
    // bindings — which is why the divergence is an explicit option instead
    // of a copy that can drift.
    // 同じ履歴でも TUI と ACP のバインディングでは切り詰め位置が変わる — だからこそ、この違いは
    // 乖離しうるコピー実装ではなく、明示的なオプションとして持っている。
    // 【補足】TUI 相当（除外あり）では 2 番目のプロンプトは C（index 4）、
    // ACP 相当（除外なし）ではプレースホルダーのエントリ（index 2）になる。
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

// 【補足】countApiUserPrompts は本物のプロンプト数を返す。巻き戻し候補の一覧や、
// UI 側のターン数との整合確認に使われる。切り詰め側と同じ判定を使っていることを確認する。
describe('countApiUserPrompts', () => {
  // 【補足】起動リマインダーとツール結果を除き、A と B の 2 件。空履歴は 0。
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
    // カウント側にも同じガードがある: `includeCompressed: true` が無いと合成要約エントリも数えて 2 が返る。
    expect(
      countApiUserPrompts([...compressedPrefix(), user('real prompt')]),
    ).toBe(1);
  });

  // 【補足】カウントでも excludeTextPart が効く（3 件 → ガードを除いて 2 件）。
  it('honours the binding options', () => {
    const history: Content[] = [user('A'), user(TODO_GUARD), user('B')];
    expect(countApiUserPrompts(history)).toBe(3);
    expect(countApiUserPrompts(history, { excludeTextPart: isTodoGuard })).toBe(
      2,
    );
  });
});
