// 【補足】このファイルの役割: 一覧ダイアログの検索欄の状態管理フック。IME（日本語/中国語入力）の
// 変換中は絞り込みを行わず、確定時にだけ絞り込み値を更新する。
// 主な利用側: client/components/dialogs/ResumeDialog.tsx、DeleteSessionDialog.tsx、
// HelpDialog.tsx、client/components/managed/ManagedSurfaceDecisionsDialog.tsx など。
import {
  useCallback,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
} from 'react';

export interface FilterInputProps {
  value: string;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => void;
}

export interface UseFilterInputResult {
  /**
   * Committed value to filter by. Only changes once a keystroke is committed,
   * never while an IME composition is in flight, so filtering a list by this
   * value does not refilter/relayout on every intermediate pinyin character.
   *
   * 日本語
   * 絞り込みに使う確定済みの値。キー入力が確定したときだけ変わり、IME 変換中には
   * 決して変わらない。そのため、この値で一覧を絞り込んでも、ピンイン（や日本語のかな）の
   * 途中文字ごとに再絞り込み・再レイアウトが走らない。
   */
  filterValue: string;
  /** Spread onto the search `<input>` (carries the raw value + IME handlers). （検索用 `<input>` にスプレッドで渡す。生の値と IME 用ハンドラーを含む） */
  inputProps: FilterInputProps;
}

/**
 * Search-field state for filterable list dialogs, hardened against IME
 * composition jitter: the field reflects every keystroke while the committed
 * `filterValue` (used to filter) updates only on non-composition input and on
 * `compositionend`.
 *
 * `onFilterChange` fires with the committed value whenever it changes — dialogs
 * use it to reset their own selection/cursor state.
 *
 * 日本語
 * 絞り込み可能な一覧ダイアログ向けの検索欄の状態。IME 変換中の揺れに強くしてある:
 * 入力欄自体はすべてのキー入力を反映する一方、絞り込みに使う確定値 `filterValue` は
 * 変換中でない入力と `compositionend` のときだけ更新する。
 *
 * `onFilterChange` は確定値が変わるたびにその値で呼ばれる。ダイアログはこれを使って
 * 自身の選択/カーソル状態をリセットする。
 * 【補足】使い方: `<input {...inputProps} />` とし、一覧は filterValue で絞り込む。
 */
export function useFilterInput(
  onFilterChange?: (value: string) => void,
): UseFilterInputResult {
  const [inputValue, setInputValue] = useState('');
  const [filterValue, setFilterValue] = useState('');
  const composingRef = useRef(false);
  const committedRef = useRef('');
  const onFilterChangeRef = useRef(onFilterChange);
  onFilterChangeRef.current = onFilterChange;
  // 【補足】コールバックを ref に入れることで、commit の useCallback 依存を空にし、
  // 呼び出し側が毎回新しい関数を渡しても commit/onChange の参照が変わらないようにしている。

  const commit = useCallback((value: string) => {
    // `compositionend` fires even when the composition was cancelled and the
    // text is back to what it was. A no-op commit must not signal a filter
    // change — dialogs reset their selection/cursor state on that signal, so
    // a cancelled composition would wipe e.g. the delete dialog's checkmarks.
    // `compositionend` は、変換がキャンセルされてテキストが元に戻った場合にも発火する。
    // 値が変わらない確定では絞り込み変更を通知してはならない。ダイアログはその通知で
    // 選択/カーソル状態をリセットするため、キャンセルした変換で例えば削除ダイアログの
    // チェックマークが消えてしまう。
    if (value === committedRef.current) return;
    committedRef.current = value;
    setFilterValue(value);
    onFilterChangeRef.current?.(value);
  }, []);

  const onChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const value = event.target.value;
      setInputValue(value);
      // Skip filtering while an IME composition is in flight; compositionend
      // commits the final value.
      // IME 変換中は絞り込みをスキップする。最終的な値は compositionend で確定する。
      if (!composingRef.current) commit(value);
    },
    [commit],
  );

  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLInputElement>) => {
      composingRef.current = false;
      const value = event.currentTarget.value;
      // Most browsers follow compositionend with an `input` event that syncs
      // the controlled value, but that's not guaranteed — sync it here too so
      // the field can never display a stale preedit while the list already
      // filters by the committed text.
      // 多くのブラウザは compositionend の後に `input` イベントを送り、制御された値を
      // 同期してくれるが、それは保証されない。ここでも同期しておくことで、一覧が確定済み
      // テキストで絞り込まれているのに入力欄には古い変換途中の文字が表示される、
      // という状態を決して起こさない。
      setInputValue(value);
      commit(value);
    },
    [commit],
  );

  return {
    filterValue,
    inputProps: {
      value: inputValue,
      onChange,
      onCompositionStart,
      onCompositionEnd,
    },
  };
}
