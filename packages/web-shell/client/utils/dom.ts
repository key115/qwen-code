// 【補足】このファイルの役割: キーボードショートカットやフォーカス管理のための DOM ヘルパー。
// Web Shell は Shadow DOM（シャドウルート: 外部ページの CSS から隔離された DOM ツリー）内に
// 描画されることがあり、その場合 document.activeElement などの通常の API が期待どおり動かないため、
// それを考慮した関数を用意している。
// 主な呼び出し元: components/SplitView.tsx、components/ChatEditor.tsx、
// components/dialogs/DialogShell.tsx、components/messages/ToolApproval.tsx など。

// 【補足】キーイベントの発生元が「文字入力できる要素」かを判定する。true のときは
// グローバルショートカット（例: 単キー操作）を発動させず、ユーザーの文字入力を優先する。
// 対象: input / textarea / select / contenteditable / CodeMirror エディタ（.cm-editor）/
// 独自にキー操作を持つ領域（data-keyboard-scope 属性）。closest() で祖先も含めて調べる。
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest(
    'input, textarea, select, [contenteditable="true"], .cm-editor, [data-keyboard-scope]',
  );
}

// document.activeElement retargets to the shadow host when focus is inside
// a shadow root (Web Shell portal mode), so resolve the active element from
// the element's own root instead.
// フォーカスがシャドウルート内にある場合（Web Shell のポータルモード）、document.activeElement は
// シャドウホスト（シャドウルートを持つ外側の要素）に差し替えられて返ってくる。そこで、要素自身の
// ルート（Document か ShadowRoot）からアクティブ要素を取得する。
export function getShadowAwareActiveElement(
  element: Element | null | undefined,
): Element | null {
  const root = element?.getRootNode();
  return root instanceof Document || root instanceof ShadowRoot
    ? root.activeElement
    : null;
}

// Use the root captured before removal; detached nodes no longer identify it.
// 要素が DOM から取り除かれる前に取得しておいたルートを渡すこと。切り離された後のノードからは
// 元のルートを特定できない。
//
// 【補足】「今どこにもフォーカスが当たっていない（誰もフォーカスを持っていない）」かを判定する。
// ダイアログやポップオーバーを閉じた後、フォーカスが宙に浮いている（body にある）場合だけ
// 入力欄などへフォーカスを戻し、ユーザーが別の場所をクリックしていたら奪わないために使う。
// 手順:
// 1. 渡されたルート（ShadowRoot か Document）の activeElement を見る。
// 2. それが「1 つ内側のシャドウホスト（expectedHost）」でも document.body でもなければ、
//    誰かがフォーカスを持っているので false。
// 3. ShadowRoot なら、そのホスト要素の属するルートへ 1 段外側に移動して繰り返す。
// 4. 最上位の Document まで誰もフォーカスを持っていなければ true。
export function isFocusUnclaimed(root: Node): boolean {
  let expectedHost: Element | null = null;
  while (root instanceof Document || root instanceof ShadowRoot) {
    const active = root.activeElement;
    if (
      active &&
      active !== expectedHost &&
      !(root instanceof Document && active === root.body)
    ) {
      return false;
    }
    if (root instanceof Document) return true;
    expectedHost = root.host;
    root = root.host.getRootNode();
  }
  return false;
}
