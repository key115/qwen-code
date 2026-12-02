/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared, engine-agnostic expectations for the readline kill/word-delete
 * shortcuts (ctrl+k / ctrl+u / ctrl+w) on a single-line text field.
 *
 * Both the shared text-buffer (engine B) and the Settings inline value editor
 * (engine C, `useInlineEditBuffer`) must satisfy these cases, so both test
 * suites import this table. It is pure data: each engine's test applies the
 * shortcut through its own mechanism (buffer reducer vs. edit-buffer reducer)
 * and asserts against the shared expected result. `cursor` is a codepoint
 * index, which is unambiguous for a single line.
 */
// 1 行のテキスト入力欄で readline 方式の Ctrl+K、Ctrl+U、Ctrl+W により行や単語を削除した後の、エンジン共通の期待値。
// 共有テキストバッファー（エンジン B）と設定値の行内エディター useInlineEditBuffer（エンジン C）の両方で同じ表をインポートする。
// 表はデータのみとし、それぞれのテストで固有のリデューサーを通じてキー操作を行い、共通の結果と照合する。
// cursor は 1 行内で一意に定まるコードポイント位置。
export interface KillLineExpectation {
  /** Buffer text after the operation. */
  // 操作後のバッファーのテキスト。
  text: string;
  /** Codepoint cursor position after the operation. */
  // 操作後のカーソルのコードポイント位置。
  cursor: number;
}

export interface KillLineCase {
  name: string;
  /** Initial single-line text. */
  // 初期の 1 行のテキスト。
  text: string;
  /** Initial codepoint cursor position. */
  // 初期カーソルのコードポイント位置。
  cursor: number;
  /** Expected result of ctrl+k (delete to end of line). */
  // Ctrl+K による行末までの削除後の期待値。
  killRight: KillLineExpectation;
  /** Expected result of ctrl+u (delete to start of line). */
  // Ctrl+U による行頭までの削除後の期待値。
  killLeft: KillLineExpectation;
  /** Expected result of ctrl+w (delete word left). */
  // Ctrl+W による左の単語の削除後の期待値。
  wordLeft: KillLineExpectation;
}

export const KILL_LINE_CASES: readonly KillLineCase[] = [
  {
    name: 'mid-string',
    text: 'hello world',
    cursor: 5,
    killRight: { text: 'hello', cursor: 5 },
    killLeft: { text: ' world', cursor: 0 },
    wordLeft: { text: ' world', cursor: 0 },
  },
  {
    name: 'at start',
    text: 'hello',
    cursor: 0,
    killRight: { text: '', cursor: 0 },
    killLeft: { text: 'hello', cursor: 0 }, // no-op （何もしない）
    wordLeft: { text: 'hello', cursor: 0 }, // no-op （何もしない）
  },
  {
    name: 'at end',
    text: 'hello',
    cursor: 5,
    killRight: { text: 'hello', cursor: 5 }, // no-op （何もしない）
    killLeft: { text: '', cursor: 0 },
    wordLeft: { text: '', cursor: 0 },
  },
  {
    name: 'empty',
    text: '',
    cursor: 0,
    killRight: { text: '', cursor: 0 }, // no-op （何もしない）
    killLeft: { text: '', cursor: 0 }, // no-op （何もしない）
    wordLeft: { text: '', cursor: 0 }, // no-op （何もしない）
  },
  {
    name: 'trailing whitespace',
    text: 'foo ',
    cursor: 4,
    killRight: { text: 'foo ', cursor: 4 }, // no-op （何もしない）
    killLeft: { text: '', cursor: 0 },
    // ctrl+w skips the trailing space then deletes the word.
    // Ctrl+W は末尾の空白を飛ばしてから単語を削除する。
    wordLeft: { text: '', cursor: 0 },
  },
  {
    name: 'CJK',
    text: '你好世界',
    cursor: 2,
    killRight: { text: '你好', cursor: 2 },
    killLeft: { text: '世界', cursor: 0 },
    wordLeft: { text: '世界', cursor: 0 },
  },
];
