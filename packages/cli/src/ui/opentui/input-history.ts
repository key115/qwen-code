/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prompt-history navigation for the OpenTUI composer (PR1 slice 1).
 *
 * Framework-neutral port of the original `useInputHistory` hook
 * (packages/cli/src/ui/hooks/useInputHistory.ts) with identical semantics:
 *  - ↑ (HISTORY_UP / NAVIGATION_UP at the buffer edge) walks from newest to
 *    oldest submitted prompt, stashing the in-progress query on the first
 *    navigation;
 *  - ↓ walks back toward the newest entry and restores the stashed query
 *    once past it;
 *  - the position resets after every submit so the next ↑ starts at the
 *    newest entry.
 *
 * 日本語
 * OpenTUI の入力欄（composer）向けのプロンプト履歴の移動（PR1 スライス 1）。
 *
 * 元の `useInputHistory` フック（packages/cli/src/ui/hooks/useInputHistory.ts）を
 * フレームワーク非依存に移植したもので、意味論は同一:
 *  - ↑（入力バッファの端での HISTORY_UP / NAVIGATION_UP）は、送信済みプロンプトを
 *    新しいものから古いものへたどる。最初に移動したときに入力途中の内容を退避しておく;
 *  - ↓ は最新の項目の方へ戻り、それを越えると退避しておいた入力途中の内容を復元する;
 *  - 送信のたびに位置をリセットするので、次の ↑ は最新の項目から始まる。
 */

// 【補足】このファイルの役割: 入力履歴のカーソル位置だけを管理する小さなクラス。
// 呼び出し元: input-prompt.tsx が `new InputHistory(() => userMessagesRef.current)` で生成し、
// ↑/↓ キーで navigateUp()/navigateDown()、送信時に reset() を呼ぶ。
// index は「最新から数えて何番目を表示中か」（-1 = 履歴を表示していない）。
// 例: messages = [a, b, c]（古い順）で ↑ → c、↑ → b、↓ → c、↓ → 退避した下書き。

export class InputHistory {
  private index = -1;
  private originalQuery = '';

  /** `getMessages` returns submitted prompts in chronological order. （`getMessages` は送信済みプロンプトを時系列順（古い順）で返す） */
  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 自動で行う TS のパラメータプロパティ構文。配列そのものではなく取得関数を受け取るので、
  // 常に最新の履歴を参照できる。
  constructor(private readonly getMessages: () => readonly string[]) {}

  /** Mirrors `useInputHistory.navigateUp`; returns the new buffer text. （`useInputHistory.navigateUp` と同等。新しい入力バッファのテキストを返す） */
  // 【補足】戻り値 null は「何も変えない」の意味（履歴が空、または既に最古）。
  navigateUp(currentQuery: string): string | null {
    const messages = this.getMessages();
    if (messages.length === 0) return null;

    let nextIndex = this.index;
    if (this.index === -1) {
      this.originalQuery = currentQuery;
      nextIndex = 0;
    } else if (this.index < messages.length - 1) {
      nextIndex = this.index + 1;
    } else {
      return null; // already at the oldest message （既に最古のメッセージにいる）
    }

    if (nextIndex === this.index) return null;
    this.index = nextIndex;
    return messages[messages.length - 1 - nextIndex] ?? null;
  }

  /** Mirrors `useInputHistory.navigateDown`; returns the new buffer text. （`useInputHistory.navigateDown` と同等。新しい入力バッファのテキストを返す） */
  navigateDown(): string | null {
    if (this.index === -1) return null; // not navigating history （履歴を移動中ではない）
    const messages = this.getMessages();

    const nextIndex = this.index - 1;
    this.index = nextIndex;
    if (nextIndex === -1) {
      return this.originalQuery; // back past the newest entry → restore draft （最新の項目を越えて戻った → 下書きを復元）
    }
    return messages[messages.length - 1 - nextIndex] ?? null;
  }

  /** Mirrors `resetHistoryNav` — called after each submit. （`resetHistoryNav` と同等。送信のたびに呼ばれる） */
  reset(): void {
    this.index = -1;
    this.originalQuery = '';
  }

  /** Whether a history entry is currently shown in the buffer. （履歴の項目が現在入力バッファに表示されているか） */
  // 【補足】`get` 付きのメソッドはゲッター（getter）で、呼び出し側は `history.isNavigating` と
  // プロパティのように参照する（Java の isXxx() メソッドを括弧なしで呼ぶ感覚）。
  get isNavigating(): boolean {
    return this.index !== -1;
  }
}
