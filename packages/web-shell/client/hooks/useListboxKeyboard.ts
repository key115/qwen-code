// 【補足】このファイルの役割: 一覧選択型ダイアログ（モデル/テーマ/承認モード/再開/削除など）の
// キーボード操作（↑↓/Home/End で強調移動、Enter/Space で確定）を共通化するフック。
// 主な利用側: client/components/dialogs/ResumeDialog.tsx、ThemeDialog.tsx、
// ApprovalModeDialog.tsx、DeleteSessionDialog.tsx、ToolsDialog.tsx など。
// Esc（閉じる）と Tab は client/components/dialogs/DialogShell.tsx が担当する。
import { useContext, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  DialogShellIdContext,
  isTopDialogShellId,
} from '../components/dialogs/DialogShell';
import { getShadowAwareActiveElement } from '../utils/dom';

export interface ListboxKeyboardOptions {
  /** Number of selectable items in the list. （一覧内の選択可能な項目数） */
  itemCount: number;
  /** Currently highlighted index, or -1 when no row is highlighted. （現在強調表示中の位置。強調行が無ければ -1） */
  activeIndex: number;
  /** Called with the next index when the user moves the highlight. （ユーザーが強調を移動したとき、移動先の位置を引数に呼ばれる） */
  onActiveIndexChange: (index: number) => void;
  /** Called with an index when the user confirms it (Enter). （ユーザーが確定（Enter）したとき、その位置を引数に呼ばれる） */
  onConfirm: (index: number) => void;
  /** Disable the listener without unmounting the host component. （ホストのコンポーネントをアンマウントせずにリスナーを無効化する） */
  enabled?: boolean;
  /**
   * Optional element that must contain the focused element for keys to act.
   * Dialogs that are not `DialogShell`s have no stack identity, so they use
   * this to stay inert while another dialog is stacked above them.
   *
   * 日本語
   * 省略可能。キー操作を有効にするには、フォーカス中の要素がこの要素の内側にある必要がある。
   * `DialogShell` でないダイアログはスタック上の識別子を持たないので、別のダイアログが
   * 上に重なっている間はこれを使って反応しないようにする。
   */
  scope?: RefObject<HTMLElement | null>;
}

export interface ListboxKeyboardResult {
  /**
   * True while the user is navigating by keyboard. Dialogs use this to suppress
   * the CSS `:hover` highlight so a cursor that happens to rest over a row —
   * e.g. when the dialog opens under the pointer — does not fight the keyboard
   * highlight. It flips back to false on a real `mousemove` (which never fires
   * from a dialog merely appearing under a stationary cursor).
   *
   * 日本語
   * ユーザーがキーボードで操作している間は true。ダイアログはこれを使って CSS の `:hover`
   * 強調を抑止する。たまたまマウスカーソルが行の上にある場合（例: ポインターの真下で
   * ダイアログが開いたとき）に、キーボードによる強調と競合しないようにするためである。
   * 実際の `mousemove` で false に戻る（静止したカーソルの下にダイアログが現れただけでは
   * mousemove は発火しない）。
   */
  keyboardMode: boolean;
}

// 【補足】位置を 0〜itemCount-1 の範囲に収める（端で止まる。循環はしない）。
function clamp(index: number, itemCount: number): number {
  if (itemCount <= 0) return 0;
  if (index < 0) return 0;
  if (index > itemCount - 1) return itemCount - 1;
  return index;
}

const BUTTON_INPUT_TYPES = new Set(['button', 'submit', 'reset']);

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
]);

/**
 * True when the focused element natively acts on Enter (a dialog button, link,
 * textarea, etc.). In that case list confirmation must yield so, e.g., Enter on
 * a focused "Delete" button triggers the button rather than toggling a row.
 * Text inputs are intentionally NOT listed here: in the searchable dialogs
 * focus never leaves the filter input, so Enter from it must still confirm —
 * but only a row the user visibly highlighted first (see the `active < 0`
 * guard in the Enter case).
 *
 * 日本語
 * フォーカス中の要素が Enter に対してネイティブに動作する場合（ダイアログのボタン、リンク、
 * textarea など）に true。その場合は一覧の確定を譲る必要がある。例えば、フォーカスされた
 * 「削除」ボタン上で Enter を押したら、行の選択切替ではなくボタンが押されるべきである。
 * テキスト入力欄は意図的にここに含めない: 検索可能なダイアログではフォーカスが絞り込み入力欄から
 * 離れないため、そこからの Enter でも確定できる必要がある。ただし、ユーザーが先に目に見える形で
 * 強調した行に限る（Enter の case にある `active < 0` のガードを参照）。
 */
function focusOwnsEnter(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    return BUTTON_INPUT_TYPES.has((el as HTMLInputElement).type);
  }
  const role = el.getAttribute('role');
  return role === 'button' || role === 'link' || role === 'menuitem';
}

/**
 * True when focus is in an editable text field, where Home/End must keep their
 * native caret behaviour (jump to start/end of the text) instead of being
 * hijacked to move the list highlight.
 *
 * 日本語
 * フォーカスが編集可能なテキスト欄にある場合に true。そこでは Home/End は本来のキャレット動作
 * （テキストの先頭/末尾へ移動）を保つべきで、一覧の強調移動に横取りしてはならない。
 */
function focusOwnsHomeEnd(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    return !NON_TEXT_INPUT_TYPES.has((el as HTMLInputElement).type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * Keyboard navigation for listbox-style dialogs (model/theme/approval/resume/…).
 *
 * Selection is driven by `activeIndex` state rather than DOM focus, so it works
 * whether focus sits on the dialog panel/listbox or on a search input. The
 * visual highlight + `scrollIntoView` already implemented by each dialog
 * reflects the active index; this hook only moves that index and confirms it.
 *
 * Enter confirms the active row, unless focus is on a control that owns Enter
 * (see {@link focusOwnsEnter}) — so, e.g., Enter on a focused "Delete" button
 * activates the button — or no row is highlighted (`activeIndex < 0`).
 * Searchable dialogs rely on the latter: they open with no highlight and reset
 * to none whenever the filter text changes, so a reflexive Enter in the search
 * box never confirms a row the user didn't visibly pick first; the first
 * ArrowDown lands on the first row. Space mirrors Enter (per the ARIA listbox
 * pattern) but additionally yields to text fields, where it types a space.
 * Escape is intentionally NOT handled here — {@link DialogShell} owns dialog
 * dismissal.
 *
 * 日本語
 * 一覧選択型ダイアログ（モデル/テーマ/承認/再開/…）向けのキーボード操作。
 *
 * 選択は DOM のフォーカスではなく `activeIndex` 状態で駆動するので、フォーカスが
 * ダイアログのパネル/一覧にあっても検索入力欄にあっても機能する。見た目の強調と
 * `scrollIntoView` は各ダイアログが既に実装しており、それが現在位置を反映する。
 * このフックは位置を動かして確定するだけである。
 *
 * Enter は現在の行を確定する。ただし、Enter を自分で処理するコントロールにフォーカスがある場合
 * （{@link focusOwnsEnter} 参照。例: フォーカスされた「削除」ボタン上の Enter はボタンを押す）、
 * または強調行が無い場合（`activeIndex < 0`）は除く。検索可能なダイアログは後者を利用している:
 * 開いた時点では強調が無く、絞り込みテキストが変わるたびに強調無しへ戻るので、
 * 検索欄での反射的な Enter が、ユーザーが目で見て選んでいない行を確定することはない。
 * 最初の ArrowDown で先頭行に移る。Space は（ARIA listbox パターンに従い）Enter と同じ動作だが、
 * テキスト欄ではスペース入力になるため、そこでも譲る。
 * Escape は意図的にここでは扱わない — ダイアログを閉じる処理は {@link DialogShell} の担当。
 */
export function useListboxKeyboard({
  itemCount,
  activeIndex,
  onActiveIndexChange,
  onConfirm,
  enabled = true,
  scope,
}: ListboxKeyboardOptions): ListboxKeyboardResult {
  const dialogShellId = useContext(DialogShellIdContext);
  // Keep latest values in a ref so the listener is bound once, not per keystroke.
  // 最新値を ref に保持し、リスナーをキー入力ごとではなく一度だけ登録するようにする。
  const stateRef = useRef({
    itemCount,
    activeIndex,
    onActiveIndexChange,
    onConfirm,
  });
  stateRef.current = { itemCount, activeIndex, onActiveIndexChange, onConfirm };

  const [keyboardMode, setKeyboardMode] = useState(false);

  useEffect(() => {
    if (!enabled) return;

    const enterKeyboardMode = () => setKeyboardMode(true);
    const exitKeyboardMode = () => setKeyboardMode(false);

    const handleKeyDown = (event: KeyboardEvent) => {
      // Only the active/topmost dialog should react. In stacked dialogs, a
      // background listbox must ignore Arrow/Enter/Space even though it also
      // has a global listener. The shell id comes from DialogShell context, so
      // focus may sit on either the search input or the list itself.
      // 反応すべきはアクティブな（最前面の）ダイアログだけ。ダイアログが重なっている場合、
      // 背面の一覧もグローバルリスナーを持っているが、Arrow/Enter/Space は無視しなければならない。
      // シェル ID は DialogShell のコンテキストから得るので、フォーカスが検索入力欄と
      // 一覧のどちらにあっても判定できる。
      if (!isTopDialogShellId(dialogShellId)) return;
      // Dialogs outside the DialogShell stack still need to yield while focus
      // is in another dialog above them. `document.activeElement` retargets to
      // the shadow host in portal mode, so resolve it from the panel's root.
      // DialogShell のスタック外にあるダイアログも、上に重なった別ダイアログにフォーカスが
      // ある間は譲る必要がある。ポータルモードでは `document.activeElement` が Shadow DOM の
      // ホスト要素に付け替えられてしまうので、パネルのルートから解決する。
      const focused = scope
        ? getShadowAwareActiveElement(scope.current)
        : document.activeElement;
      // Body means focus was dropped on non-focusable dialog chrome, which
      // still belongs to this dialog. A shadow root reports `activeElement` as
      // null in that state, so read the document for this check.
      // body にフォーカスがあるのは、フォーカス不可能なダイアログの装飾部分でフォーカスが
      // 外れた状態で、それはまだこのダイアログに属する。その状態では shadow root は
      // `activeElement` を null と報告するので、この判定には document 側を読む。
      const bodyFocused = document.activeElement === document.body;
      if (scope && !bodyFocused && !scope.current?.contains(focused)) return;
      // keyCode 229 is the cross-browser "this key belongs to the IME" marker.
      // WebKit fires `compositionend` BEFORE the committing Enter's keydown,
      // so that keydown arrives with isComposing === false — only the legacy
      // keyCode identifies it as an IME commit rather than a real Enter.
      // keyCode 229 はブラウザ共通の「このキーは IME のもの」という印。WebKit は確定の Enter の
      // keydown より「前」に `compositionend` を発火するため、その keydown は
      // isComposing === false で届く。本物の Enter ではなく IME の確定だと識別できるのは
      // 旧来の keyCode だけである。
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return;
      // Only plain keypresses drive list navigation. Modified combos are OS/text
      // shortcuts (e.g. Cmd+↑/↓ = text start/end on macOS, Shift+↑/↓ = extend
      // selection) and must reach the focused input untouched.
      // 一覧操作に使うのは修飾キーなしの押下だけ。修飾付きの組み合わせは OS/テキストの
      // ショートカット（例: macOS の Cmd+↑/↓ = テキスト先頭/末尾、Shift+↑/↓ = 選択範囲の拡張）
      // なので、フォーカス中の入力欄にそのまま届けなければならない。
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      const { itemCount: count, activeIndex: active } = stateRef.current;
      if (count <= 0) return;

      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          enterKeyboardMode();
          stateRef.current.onActiveIndexChange(clamp(active + 1, count));
          break;
        case 'ArrowUp':
          event.preventDefault();
          enterKeyboardMode();
          stateRef.current.onActiveIndexChange(clamp(active - 1, count));
          break;
        case 'Home':
          // Let an editable field keep Home for caret-to-start.
          // 編集可能な欄では Home をキャレットを先頭へ移す本来の動作に任せる。
          if (focusOwnsHomeEnd(focused)) return;
          event.preventDefault();
          enterKeyboardMode();
          stateRef.current.onActiveIndexChange(0);
          break;
        case 'End':
          if (focusOwnsHomeEnd(focused)) return;
          event.preventDefault();
          enterKeyboardMode();
          stateRef.current.onActiveIndexChange(count - 1);
          break;
        case 'Enter': {
          // Let a focused button/link/etc. handle its own Enter activation.
          // フォーカス中のボタン/リンク等には、自身の Enter による動作を任せる。
          if (focusOwnsEnter(focused)) return;
          // No highlighted row → nothing to confirm. Searchable dialogs open
          // with activeIndex -1 and reset to -1 on filter edits, so Enter in
          // the search box only ever acts on a row the user visibly chose.
          // 強調行が無い → 確定するものが無い。検索可能なダイアログは activeIndex -1 で開き、
          // 絞り込みを編集するたびに -1 に戻るので、検索欄での Enter はユーザーが目で見て
          // 選んだ行にしか作用しない。
          if (active < 0) return;
          event.preventDefault();
          stateRef.current.onConfirm(clamp(active, count));
          break;
        }
        case ' ': {
          // The ARIA listbox pattern selects on Space as well as Enter (the
          // option rows used to be native <button>s, which gave this for
          // free). Space types a space in a text field and activates a
          // focused button natively, so only treat it as "select" when the
          // list truly owns the key. preventDefault also stops the browser's
          // default page-scroll when focus sits on the scrollable list.
          // ARIA listbox パターンでは Enter と同様に Space でも選択する（以前は選択肢の行が
          // ネイティブの <button> だったので、この動作が自動で得られていた）。Space はテキスト欄では
          // スペースを入力し、フォーカス中のボタンはネイティブに押すので、一覧が本当にキーを
          // 所有しているときだけ「選択」として扱う。preventDefault は、フォーカスがスクロール可能な
          // 一覧にあるときのブラウザ既定のページスクロールも止める。
          if (focusOwnsEnter(focused) || focusOwnsHomeEnd(focused)) return;
          if (active < 0) return;
          event.preventDefault();
          stateRef.current.onConfirm(clamp(active, count));
          break;
        }
        default:
          break;
      }
    };

    // `window` bubble phase — the last stop in the propagation chain. This
    // ordering is a contract with DialogShell: its `document`-level listener
    // runs first and stops propagation on Escape/Tab, so those keys never
    // arrive here (and the defaultPrevented check above covers anything a
    // dialog control consumed). We additionally scope handling to the active
    // dialog via DialogShell context so stacked list dialogs can't drive the
    // background one. Don't move this to `document` or capture.
    // `window` のバブリング段階 — イベント伝播の最後の地点。この順序は DialogShell との約束である:
    // DialogShell の `document` レベルのリスナーが先に実行され、Escape/Tab では伝播を止めるので、
    // それらのキーはここには届かない（ダイアログ内のコントロールが消費したものは上の
    // defaultPrevented チェックで除外される）。さらに DialogShell のコンテキストで処理を
    // アクティブなダイアログに限定し、重なった一覧ダイアログが背面のものを操作できないようにしている。
    // これを `document` やキャプチャ段階に移してはならない。
    window.addEventListener('keydown', handleKeyDown);
    // `mousemove` (not `mouseenter`) marks the switch back to pointer control:
    // it only fires on genuine cursor movement, so a dialog opening under a
    // stationary pointer never yanks control away from the keyboard.
    // ポインター操作への復帰の合図には（`mouseenter` ではなく）`mousemove` を使う:
    // これは実際にカーソルが動いたときだけ発火するので、静止したポインターの下で
    // ダイアログが開いても、キーボードから操作権を奪うことはない。
    window.addEventListener('mousemove', exitKeyboardMode);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mousemove', exitKeyboardMode);
    };
  }, [dialogShellId, enabled, scope]);

  return { keyboardMode };
}
