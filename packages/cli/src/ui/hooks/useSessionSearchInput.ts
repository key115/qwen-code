/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Owns the search-query state and the editing-key handler used by the
 * session picker while it's in search mode.
 *
 * Scoped intentionally narrow: this hook only knows how to mutate the
 * query (append a printable char, pop a char, clear) and how to ask
 * its parent to leave search mode. Mode transitions, navigation
 * (Enter / ↑ / ↓ / Ctrl+C), list-only shortcuts (Ctrl+B branch
 * toggle, Space-preview), and the "implicit entry" fallback that
 * seeds the query from list mode are all the parent's responsibility
 * — kept out of here so the search editor can be reasoned about as a
 * small, append-only buffer with a few escape hatches.
 *
 * Inspired by claude-code's `useSearchInput` but trimmed to qwen's
 * current feature set: no cursor movement, no kill ring, no word-wise
 * editing. Adding those later only requires extending this hook —
 * the outer picker stays untouched.
 *
 * 日本語
 * セッションピッカーが検索モードのときに使う、検索クエリの状態と編集キーのハンドラーを
 * 受け持つ。
 *
 * 意図的に責務を狭くしている: このフックが知っているのはクエリの変更方法（表示可能な文字の追加、
 * 1 文字削除、全消去）と、親に検索モードの終了を依頼する方法だけ。モード遷移、移動操作
 * （Enter / ↑ / ↓ / Ctrl+C）、リストモード専用のショートカット（Ctrl+B のブランチ切り替え、
 * Space でのプレビュー）、そしてリストモードからクエリを初期入力する「暗黙の検索開始」の
 * フォールバックは、すべて親の責務である。これらをここから外すことで、検索エディターを
 * いくつかの脱出口を持つ小さな追記専用バッファとして理解できるようにしている。
 *
 * claude-code の `useSearchInput` を参考にしているが、qwen の現在の機能に合わせて削っている:
 * カーソル移動なし、kill ring（削除テキストの保管領域）なし、単語単位の編集なし。
 * 後でこれらを追加する場合もこのフックを拡張するだけでよく、外側のピッカーには手を入れずに済む。
 *
 * 【補足】このファイルの役割（呼び出し元）:
 * - packages/cli/src/ui/hooks/useSessionPicker.ts（/resume 等のセッション選択 UI のロジック）
 * - packages/cli/src/ui/opentui/session-picker.tsx（OpenTUI 版のセッションピッカー）
 * - packages/cli/src/ui/components/SettingsDialog.tsx は isDeletionKey 等の判定関数だけを再利用する。
 */

import { useCallback, useRef, useState } from 'react';
import type { Key } from './useKeypress.js';

// 【補足】削除キーとみなすキー名。
const DELETION_KEY_NAMES = new Set(['backspace', 'delete']);
// 【補足】Intl.Segmenter で文字列を「書記素（grapheme）」単位に分割する。絵文字や結合文字
// （例: 家族の絵文字、濁点付き文字）は複数の UTF-16 コード単位から成るので、単純な
// slice(0, -1) だと文字が壊れる。ユーザーが見る「1 文字」単位で削除するために使う。
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

function splitGraphemes(value: string): string[] {
  return Array.from(graphemeSegmenter.segment(value), ({ segment }) => segment);
}

// 【補足】最後の 1 書記素を取り除いた文字列を返す（Backspace の動作）。
export function removeLastGrapheme(value: string): string {
  const graphemes = splitGraphemes(value);
  graphemes.pop();
  return graphemes.join('');
}

/**
 * Normalize deletion-key detection so Windows terminals that deliver
 * Backspace as the raw DEL byte (0x7F) without setting `name` are still
 * recognised.  The `name` field is the primary signal; the sequence-byte
 * fallback covers the case where the terminal emulator or ink-testing-library
 * does not normalise the key name on Windows.
 *
 * The byte fallback is guarded by `!key.ctrl && !key.meta` so that
 * Ctrl+H (`name: 'h'`, `ctrl: true`, `sequence: '\b'`) is not
 * misidentified as a deletion key.
 *
 * 日本語
 * 削除キーの判定を正規化し、Backspace を `name` を設定しない生の DEL バイト（0x7F）として
 * 送ってくる Windows の端末でも認識できるようにする。`name` フィールドが主な判定材料で、
 * シーケンスのバイトによる代替判定は、端末エミュレーターや ink-testing-library が Windows 上で
 * キー名を正規化しない場合をカバーする。
 *
 * バイトによる代替判定は `!key.ctrl && !key.meta` で守られているので、Ctrl+H
 * （`name: 'h'`, `ctrl: true`, `sequence: '\b'`）が削除キーと誤認されることはない。
 */
export const isDeletionKey = (key: Key): boolean =>
  DELETION_KEY_NAMES.has(key.name) ||
  (!key.ctrl &&
    !key.meta &&
    (key.sequence === '\x7f' || key.sequence === '\b'));

/**
 * True when the key represents a single printable character that
 * should be appended to the search buffer. Excludes:
 *   - any modified key (Ctrl/Meta combos handled separately);
 *   - bracketed pastes (a multi-line paste should never silently
 *     become a search query);
 *   - control characters (C0 and C1, including CSI);
 *   - DEL (0x7F) — Backspace's sequence byte, otherwise it would
 *     slip past the printable check and produce a literal DEL
 *     character in the query.
 *
 * Exported because the picker's outer keypress handler reuses this
 * predicate to recognize the "implicit search entry" gesture (any
 * printable letter typed in list mode flips into search and seeds
 * the query). Sharing the definition keeps the two paths in sync.
 *
 * 日本語
 * キーが、検索バッファに追加すべき 1 つの表示可能な文字を表すとき true。次を除外する:
 *   - 修飾キー付きのキー（Ctrl/Meta の組み合わせは別に処理する）
 *   - ブラケットペースト（複数行の貼り付けが黙って検索クエリになってはならない）
 *   - 制御文字（C0 と C1。CSI を含む）
 *   - DEL（0x7F）— Backspace のシーケンスバイト。除外しないと表示可能判定をすり抜け、
 *     クエリに DEL 文字そのものが入ってしまう。
 *
 * export しているのは、ピッカー外側のキー入力ハンドラーが「暗黙の検索開始」操作（リストモードで
 * 表示可能な文字を打つと検索モードに切り替わり、その文字でクエリを初期化する）の判定に
 * この述語を再利用するため。定義を共有することで 2 つの経路の挙動がずれないようにしている。
 *
 * 【補足】判定手順: 修飾/ペーストなら false → 書記素がちょうど 1 個でなければ false →
 * 先頭コードポイントが 0x20 以上、かつ DEL（0x7F）でも C1 制御文字（0x80〜0x9F）でもなければ true。
 */
export function isPrintableSearchChar(key: Key): boolean {
  if (key.ctrl || key.meta || key.paste) return false;
  const graphemes = splitGraphemes(key.sequence);
  if (graphemes.length !== 1) return false;
  const code = graphemes[0].codePointAt(0);
  if (code === undefined) return false;
  return code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f);
}

export interface UseSessionSearchInputOptions {
  /**
   * Called when the search frame should yield back to list mode —
   * fires synchronously when a non-empty → empty query transition
   * occurs (Esc, Ctrl+U/L, or the last Backspace), detected via a
   * ref-backed setter. The parent typically maps this to
   * `setViewMode('list')`.
   *
   * **Timing note**: `onExitToList` fires from within the state
   * updater, *before* React re-renders. At callback invocation time
   * `searchQueryRef.current` is already the new (empty) value, but
   * the `searchQuery` state variable still holds the old value. Parents
   * should rely on their own state for the current query, not on the
   * `searchQuery` return value.
   *
   * 日本語
   * 検索枠がリストモードに戻るべきときに呼ばれる。クエリが「空でない → 空」に遷移したとき
   * （Esc、Ctrl+U/L、最後の Backspace）に同期的に発火し、検出は ref を使った setter で行う。
   * 親は通常これを `setViewMode('list')` に対応づける。
   *
   * **タイミングの注意**: `onExitToList` は state の更新処理の中、つまり React が再レンダリング
   * する *前* に発火する。コールバック呼び出し時点で `searchQueryRef.current` はすでに新しい
   * （空の）値だが、`searchQuery` の state 変数はまだ古い値を持っている。親は現在のクエリについて
   * 戻り値の `searchQuery` ではなく自身の state を頼るべきである。
   */
  onExitToList: () => void;
}

export interface UseSessionSearchInputResult {
  /** Current query text. （現在のクエリ文字列。） */
  searchQuery: string;
  /**
   * Imperative setter — the parent uses this for "implicit entry"
   * (typing in list mode seeds the query) without going through
   * `handleSearchKey`. Functional updaters are supported and
   * recommended whenever the new value depends on the previous one.
   *
   * **Side effect**: when called with a value that transitions the
   * query from non-empty to empty, synchronously calls
   * `onExitToList()` via a ref-backed check *before* React re-renders.
   * The `searchQuery` state still holds the old value inside the
   * callback; parents should rely on their own state for the current
   * query value.
   *
   * 日本語
   * 命令的な setter。親は「暗黙の検索開始」（リストモードでの入力がクエリを初期化する）に、
   * `handleSearchKey` を経由せずこれを使う。関数形式の更新（updater）にも対応しており、
   * 新しい値が前の値に依存する場合は常にそちらを推奨する。
   *
   * **副作用**: クエリを空でない値から空に遷移させる値で呼ばれると、React の再レンダリング
   * *前* に、ref を使ったチェックによって同期的に `onExitToList()` を呼ぶ。コールバック内では
   * `searchQuery` の state はまだ古い値なので、親は現在のクエリ値について自身の state を頼ること。
   */
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  /**
   * Process a key event that arrived while the picker is in search
   * mode. Always treated as the final handler for that key — the
   * search input has exclusive ownership of the keyboard while
   * focused, so anything this function doesn't recognize is
   * intentionally swallowed by the caller. (Mode-independent
   * shortcuts that need to fire in search mode — Enter, ↑/↓,
   * Ctrl+C — are routed by the parent before this delegate.)
   *
   * 日本語
   * ピッカーが検索モード中に届いたキーイベントを処理する。そのキーの最終ハンドラーとして
   * 常に扱われる — フォーカス中は検索入力がキーボードを独占するので、この関数が認識しない
   * キーは呼び出し側で意図的に握りつぶされる。（検索モード中にも発火させる必要があるモード
   * 非依存のショートカット — Enter、↑/↓、Ctrl+C — は、この委譲先より前に親が振り分ける。）
   */
  handleSearchKey: (key: Key) => void;
}

export function useSessionSearchInput(
  options: UseSessionSearchInputOptions,
): UseSessionSearchInputResult {
  const { onExitToList } = options;
  const [searchQuery, rawSetSearchQuery] = useState('');
  const searchQueryRef = useRef('');
  // 【補足】searchQueryRef は state と同じ値を同期的に保持する ref（useStateAndRef と同じ発想）。
  // onExitToListRef はレンダリングごとに最新のコールバックで上書きされ、useCallback 内から
  // 依存配列に入れずに最新版を呼べるようにする（「最新 ref」パターン）。
  const onExitToListRef = useRef(onExitToList);
  onExitToListRef.current = onExitToList;

  /**
   * Ref-backed setter that detects the non-empty → empty transition
   * synchronously, without waiting for a `useEffect` flush.
   *
   * The synchronous ref check is the primary exit path.  The
   * `useEffect` that previously drove this was vulnerable to a
   * one-frame delay on Windows where the component rendered in
   * search mode with an empty query before the effect fired,
   * causing the "Press / to search" hint to be absent.
   *
   * `onExitToList` is read from a ref so that `handleSearchKey`
   * (which depends on `setSearchQuery`) does not need to be
   * recreated when the parent passes a new callback reference.
   *
   * 日本語
   * ref を使った setter で、「空でない → 空」の遷移を `useEffect` の実行を待たずに同期的に検出する。
   *
   * この同期的な ref チェックが主要な終了経路である。以前これを担っていた `useEffect` は、
   * Windows 上で 1 フレーム遅れる問題があり、effect が発火する前に空のクエリのまま検索モードで
   * 描画されてしまい、「Press / to search」のヒントが表示されなかった。
   *
   * `onExitToList` を ref から読むのは、（`setSearchQuery` に依存する）`handleSearchKey` を、
   * 親が新しいコールバック参照を渡してきたときに作り直さずに済ませるため。
   */
  const setSearchQuery = useCallback(
    (nextValue: React.SetStateAction<string>) => {
      const prev = searchQueryRef.current;
      const next =
        typeof nextValue === 'function'
          ? (nextValue as (value: string) => string)(prev)
          : nextValue;

      searchQueryRef.current = next;
      rawSetSearchQuery(next);

      if (prev !== '' && next === '') {
        onExitToListRef.current();
      }
    },
    [],
  );

  const handleSearchKey = useCallback(
    (key: Key): void => {
      const { name, sequence, ctrl } = key;

      if (name === 'escape') {
        // Drop the query; the ref-backed setter fires onExitToList
        // synchronously when the transition is non-empty → empty.
        // クエリを破棄する。「空でない → 空」の遷移なら ref ベースの setter が
        // onExitToList を同期的に発火する。
        setSearchQuery('');
        return;
      }

      if (isDeletionKey(key)) {
        // Pop one char. The ref-backed setter detects when the last
        // char is removed and exits to list mode immediately.
        // 1 文字削除する。最後の文字が消えたことを ref ベースの setter が検出し、
        // 即座にリストモードへ戻る。
        setSearchQuery(removeLastGrapheme);
        return;
      }

      if (ctrl && (name === 'u' || name === 'l')) {
        // Wipe the query and exit via the ref-backed setter.
        // クエリを全消去し、ref ベースの setter 経由で検索モードを抜ける。
        setSearchQuery('');
        return;
      }

      if (isPrintableSearchChar(key)) {
        setSearchQuery((q) => q + sequence);
        return;
      }

      // Anything else (Ctrl+B, Tab, Page keys, …) is silently
      // swallowed by the caller — search owns the keyboard.
      // それ以外（Ctrl+B、Tab、Page 系キーなど）は呼び出し側で黙って握りつぶされる —
      // 検索中はキーボードを検索入力が独占する。
    },
    [setSearchQuery],
  );

  return { searchQuery, setSearchQuery, handleSearchKey };
}
