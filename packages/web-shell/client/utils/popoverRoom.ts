/**
 * The top clearance a host declares for upward-opening popovers through
 * `--web-shell-popover-safe-top`, or `undefined` when it declares none. A
 * declared `0px` stays 0 instead of falling back to a default.
 *
 * 日本語
 * 上方向に開くポップオーバーのために、ホスト（Web Shell を埋め込むページ）が CSS 変数
 * `--web-shell-popover-safe-top` で宣言した上端の余白（px）を返す。宣言がなければ `undefined`。
 * `0px` が宣言された場合は既定値に置き換えず 0 のまま返す。
 * 【補足】このファイルの役割: 入力欄の上に開くポップオーバー（履歴検索パネル、@ 参照パネル）が
 * 画面上端やホストのヘッダーの下に潜り込まないよう、使える高さを計算するヘルパー。
 * 主な呼び出し元: components/ChatEditor.tsx（popoverTopEdge）、components/AtMentionPanel.tsx（readPopoverSafeTop）。
 */
export function readPopoverSafeTop(element: Element): number | undefined {
  const value = Number.parseFloat(
    getComputedStyle(element).getPropertyValue('--web-shell-popover-safe-top'),
  );
  return Number.isFinite(value) ? value : undefined;
}

// Shared floor for the two upward-opening popovers (the history search panel
// and the @ reference panel), so raising it for one raises it for both.
// 上方向に開く 2 つのポップオーバー（履歴検索パネルと @ 参照パネル）で共有する最小の高さ。
// 片方を引き上げればもう片方も一緒に上がるようにしている。
export const POPOVER_MIN_HEIGHT = 96;

// 【補足】これらの overflow 値を持つ祖先要素は、はみ出した子要素を切り取って（clip して）描画しない。
const CLIPPING_OVERFLOW = /^(auto|scroll|hidden|clip|overlay)$/;

/**
 * The highest viewport y at which a popover positioned inside `anchor` is still
 * painted: below the top edge of every ancestor that clips its overflow, and
 * below the host's declared safe top.
 *
 * With no declared safe top the bound starts at 0, because an in-flow popover
 * is already bounded by the clipping ancestors this walk measures. A popover
 * portaled out of that chain has no clipping ancestor to measure and needs a
 * numeric allowance instead — see AtMentionPanel's
 * `readPopoverSafeTop(anchor) ?? 48`. Keep the two defaults distinct: folding
 * the 48 in here would steal room from in-flow popovers, and folding the 0
 * into AtMentionPanel would let it rise under a host header that declares
 * nothing.
 *
 * 日本語
 * `anchor` の内側に配置したポップオーバーが、まだ描画される（切り取られない）ビューポート上の
 * 最も上の y 座標を返す。overflow を切り取るすべての祖先要素の上端より下、かつホストが宣言した
 * 安全な上端より下になる。
 *
 * 安全な上端の宣言がなければ 0 から始める。通常のフロー内にあるポップオーバーは、この処理が
 * 測っている切り取り祖先によってすでに範囲が制限されるためである。一方、ポータル（portal）で
 * その祖先チェーンの外へ出したポップオーバーには測るべき切り取り祖先がないので、代わりに数値の
 * 余白が必要になる（AtMentionPanel の `readPopoverSafeTop(anchor) ?? 48` を参照）。
 * 2 つの既定値は分けておくこと。48 をここに取り込むとフロー内のポップオーバーの領域を奪い、
 * 0 を AtMentionPanel に取り込むと、何も宣言していないホストのヘッダーの下まで
 * ポップオーバーがせり上がってしまう。
 *
 * 【補足】手順: anchor の親から document.body まで祖先をたどり、overflowY が切り取り系の要素が
 * あればその上端（getBoundingClientRect().top）との最大値を取る。
 */
export function popoverTopEdge(anchor: Element): number {
  let top = readPopoverSafeTop(anchor) ?? 0;
  for (
    let node = anchor.parentElement;
    node && node !== document.body;
    node = node.parentElement
  ) {
    if (CLIPPING_OVERFLOW.test(getComputedStyle(node).overflowY)) {
      top = Math.max(top, node.getBoundingClientRect().top);
    }
  }
  return top;
}
