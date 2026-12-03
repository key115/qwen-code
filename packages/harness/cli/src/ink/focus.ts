/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ブラウザーの document.activeElement / focus() / blur() を真似た、
// Ink 端末 UI 用のフォーカス管理（FocusManager）と、ノードからルート・FocusManager を引く補助関数を定義する。
// - ink.tsx の Ink コンストラクターが ink-root ノードに `new FocusManager(() => false)` を設定する。
// - reconciler.ts の commitMount()（autoFocus 属性）から handleAutoFocus()、
//   removeChild() / removeChildFromContainer() から handleNodeRemoved() が呼ばれる。
// - Tab 移動の候補は tabIndex 属性（0 以上の数値）を持つノード。
// 【補足】ink.tsx では配信関数として `() => false` を渡しているため、現状 focus/blur イベントは
// どのハンドラーにも届かず、activeElement の状態管理だけが働く【推測】。

import type { DOMElement } from './dom.js';
import { FocusEvent } from './events/focus-event.js';

// 【補足】フォーカス履歴スタックの上限。超えたら最も古い履歴（先頭）から捨てる。
const MAX_FOCUS_STACK = 32;

/**
 * DOM-like focus manager for the Ink terminal UI.
 *
 * Pure state — tracks activeElement and a focus stack. Has no reference
 * to the tree; callers pass the root when tree walks are needed.
 *
 * Stored on the root DOMElement so any node can reach it by walking
 * parentNode (like browser's `node.ownerDocument`).
 */
// Ink の端末 UI 用の DOM に似たフォーカス管理。
// 状態として activeElement とフォーカス履歴のスタックを保持し、ツリーへの参照は持たない。
// ツリーをたどるときだけ呼び出し側がルートを渡す。
// ルートの DOMElement に保存するので、ブラウザーの node.ownerDocument のようにどのノードからでも parentNode をたどって取得できる。
export class FocusManager {
  // 【補足】現在フォーカスを持つノード。null はどこにもフォーカスがない状態。
  activeElement: DOMElement | null = null;
  private dispatchFocusEvent: (
    target: DOMElement,
    event: FocusEvent,
  ) => boolean;
  private enabled = true;
  private focusStack: DOMElement[] = [];

  constructor(
    dispatchFocusEvent: (target: DOMElement, event: FocusEvent) => boolean,
  ) {
    this.dispatchFocusEvent = dispatchFocusEvent;
  }

  // 【補足】node にフォーカスを移す。手順:
  // 1. 既にフォーカス中、または disable() 中なら何もしない。
  // 2. 直前の要素を履歴スタックへ積み（重複は除去、上限超過なら古いものを破棄）、blur を配信。
  // 3. activeElement を差し替え、focus イベント（relatedTarget = 直前の要素）を配信。
  focus(node: DOMElement): void {
    if (node === this.activeElement) return;
    if (!this.enabled) return;

    const previous = this.activeElement;
    if (previous) {
      // Deduplicate before pushing to prevent unbounded growth from Tab cycling
      // Tab で巡回するたびにスタックが際限なく増えないよう、追加前に重複を除く。
      const idx = this.focusStack.indexOf(previous);
      if (idx !== -1) this.focusStack.splice(idx, 1);
      this.focusStack.push(previous);
      if (this.focusStack.length > MAX_FOCUS_STACK) this.focusStack.shift();
      this.dispatchFocusEvent(previous, new FocusEvent('blur', node));
    }
    this.activeElement = node;
    this.dispatchFocusEvent(node, new FocusEvent('focus', previous));
  }

  blur(): void {
    if (!this.activeElement) return;

    const previous = this.activeElement;
    this.activeElement = null;
    this.dispatchFocusEvent(previous, new FocusEvent('blur', null));
  }

  /**
   * Called by the reconciler when a node is removed from the tree.
   * Handles both the exact node and any focused descendant within
   * the removed subtree. Dispatches blur and restores focus from stack.
   */
  // ノードをツリーから外したとき、リコンサイラーが呼ぶ。
  // 削除したノード自身とその子孫のフォーカスを扱い、blur を配信してスタックからフォーカスを戻す。
  handleNodeRemoved(node: DOMElement, root: DOMElement): void {
    // Remove the node and any descendants from the stack
    // ノードとその子孫をスタックから取り除く。
    this.focusStack = this.focusStack.filter(
      (n) => n !== node && isInTree(n, root),
    );

    // Check if activeElement is the removed node OR a descendant
    // activeElement が削除したノード自身またはその子孫か確認する。
    if (!this.activeElement) return;
    if (this.activeElement !== node && isInTree(this.activeElement, root)) {
      return;
    }

    const removed = this.activeElement;
    this.activeElement = null;
    this.dispatchFocusEvent(removed, new FocusEvent('blur', null));

    // Restore focus to the most recent still-mounted element
    // まだマウントされているうち、直近にフォーカスされた要素へ戻す。
    while (this.focusStack.length > 0) {
      const candidate = this.focusStack.pop()!;
      if (isInTree(candidate, root)) {
        this.activeElement = candidate;
        this.dispatchFocusEvent(candidate, new FocusEvent('focus', removed));
        return;
      }
    }
  }

  handleAutoFocus(node: DOMElement): void {
    this.focus(node);
  }

  // 【補足】クリックされたノードが tabIndex（数値）を持つ場合だけフォーカスする（ブラウザーと同じ方針）。
  handleClickFocus(node: DOMElement): void {
    const tabIndex = node.attributes['tabIndex'];
    if (typeof tabIndex !== 'number') return;
    this.focus(node);
  }

  enable(): void {
    this.enabled = true;
  }

  disable(): void {
    this.enabled = false;
  }

  focusNext(root: DOMElement): void {
    this.moveFocus(1, root);
  }

  focusPrevious(root: DOMElement): void {
    this.moveFocus(-1, root);
  }

  // 【補足】Tab / Shift+Tab 相当の移動。direction はリテラル型のユニオン `1 | -1` で、
  // Java の int と違いこの 2 値以外はコンパイルエラーになる。
  // ツリー順（深さ優先）に並べた候補の中で循環的に次/前へ進む。未フォーカスなら先頭/末尾から始める。
  private moveFocus(direction: 1 | -1, root: DOMElement): void {
    if (!this.enabled) return;

    const tabbable = collectTabbable(root);
    if (tabbable.length === 0) return;

    const currentIndex = this.activeElement
      ? tabbable.indexOf(this.activeElement)
      : -1;

    const nextIndex =
      currentIndex === -1
        ? direction === 1
          ? 0
          : tabbable.length - 1
        : (currentIndex + direction + tabbable.length) % tabbable.length;

    const next = tabbable[nextIndex];
    if (next) {
      this.focus(next);
    }
  }
}

// 【補足】root 以下を深さ優先で走査し、tabIndex >= 0 のノードを文書順に集める（テキストノードは除外）。
function collectTabbable(root: DOMElement): DOMElement[] {
  const result: DOMElement[] = [];
  walkTree(root, result);
  return result;
}

function walkTree(node: DOMElement, result: DOMElement[]): void {
  const tabIndex = node.attributes['tabIndex'];
  if (typeof tabIndex === 'number' && tabIndex >= 0) {
    result.push(node);
  }

  for (const child of node.childNodes) {
    if (child.nodeName !== '#text') {
      walkTree(child, result);
    }
  }
}

// 【補足】node から親をたどって root に到達できるか（＝まだ root 配下にマウントされているか）を判定する。
function isInTree(node: DOMElement, root: DOMElement): boolean {
  let current: DOMElement | undefined = node;
  while (current) {
    if (current === root) return true;
    current = current.parentNode;
  }
  return false;
}

/**
 * Walk up to root and return it. The root is the node that holds
 * the FocusManager — like browser's `node.getRootNode()`.
 */
// 親をたどってルートを返す。
// ブラウザーの node.getRootNode() に相当し、ルートが FocusManager を保持する。
export function getRootNode(node: DOMElement): DOMElement {
  let current: DOMElement | undefined = node;
  while (current) {
    if (current.focusManager) return current;
    current = current.parentNode;
  }
  // 【補足】アンマウント途中などでルートから切り離されていると到達する。
  // reconciler.ts の removeChildFromContainer() はこの例外を try/catch で握りつぶしている。
  throw new Error('Node is not in a tree with a FocusManager');
}

/**
 * Walk up to root and return its FocusManager.
 * Like browser's `node.ownerDocument` — focus belongs to the root.
 */
// 親をたどってルートの FocusManager を返す。
// ブラウザーの node.ownerDocument と同様、フォーカスはルートに属する。
export function getFocusManager(node: DOMElement): FocusManager {
  return getRootNode(node).focusManager!;
}
