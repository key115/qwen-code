// 【補足】このファイルの役割: window 全体の keydown を、少し遅延させてから購読する
// フックを提供する。ダイアログ/ステータス表示などが Esc 等のキーで閉じる処理に使う。
// 主な利用側: client/components/messages/McpStatusMessage.tsx、
// client/components/messages/TasksStatusMessage.tsx。
// 遅延させる理由【推測】: 表示を開いたキー押下（例: Enter）が同じイベントで
// そのまま新しいリスナーにも届き、開いた直後に閉じてしまうのを防ぐため。
import { useEffect, useRef } from 'react';
import { isEditableTarget } from '../utils/dom';

/**
 * Returns true when the event target is inside a `[data-keyboard-scope]`
 * container — meaning the dialog owns the keyboard, so even editable
 * targets (inputs) should still let the dialog's handler run.
 *
 * 日本語
 * イベントの発生元が `[data-keyboard-scope]` コンテナの内側なら true を返す。
 * これは「ダイアログがキーボードを所有している」ことを意味するので、
 * 編集可能な要素（input）上であってもダイアログのハンドラーを実行させる。
 */
function isInsideKeyboardScope(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest('[data-keyboard-scope]');
}

// 【補足】handler は ref に保持し、最新の関数を常に呼ぶ（いわゆる「最新値 ref」パターン）。
// これによりリスナーの付け外しは deps 変更時と delayMs 経過時だけで済む。
// 入力欄でのタイピング中（編集可能要素が対象）は、キーボードスコープ内を除き無視する。
// defaultPrevented 済みのイベント（他のハンドラーが処理済み）も無視する。
export function useDelayedGlobalKeyDown(
  handler: (event: KeyboardEvent) => void,
  deps: readonly unknown[],
  delayMs = 50,
): void {
  const handlerRef = useRef(handler);

  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        isEditableTarget(event.target) &&
        !isInsideKeyboardScope(event.target)
      )
        return;
      handlerRef.current(event);
    };
    const timer = setTimeout(() => {
      window.addEventListener('keydown', listener);
    }, delayMs);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
