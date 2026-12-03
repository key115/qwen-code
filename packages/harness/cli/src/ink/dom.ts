/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink の「仮想 DOM」ノードの型と操作関数を定義する。
// React は描画先（ホスト環境）を差し替えられる設計で、ブラウザーでは本物の DOM を、Ink では
// ここで定義する軽量なノード木（DOMElement / TextNode）を操作する。
// - reconciler.ts（React の react-reconciler 実装）が createNode / appendChildNode /
//   insertBeforeNode / removeChildNode / setStyle などを呼んでノード木を組み立てる。
// - 各ノードは Yoga（Flexbox レイアウトエンジン、layout/engine.ts 経由）のノード yogaNode を持ち、
//   ink.tsx がフレームごとにレイアウトを計算する。
// - render-node-to-output.ts がノード木を走査して画面バッファーに描く。
// 変更があったノードと祖先には dirty フラグを立て、変化のない部分の描画を省略（blit 最適化）する。

import type { FocusManager } from './focus.js';
import { createLayoutNode } from './layout/engine.js';
import type { LayoutNode } from './layout/node.js';
import { LayoutMeasureMode } from './layout/node.js';
import measureText from './measure-text.js';
import { addPendingClear, nodeCache } from './node-cache.js';
import squashTextNodes from './squash-text-nodes.js';
import type { Styles, TextStyles } from './styles.js';
import { expandTabs } from './tabstops.js';
import wrapText from './wrap-text.js';

// 【補足】全ノード共通のプロパティ。DOMElement と TextNode はこれと交差型（`&`）で合成される。
type InkNode = {
  parentNode: DOMElement | undefined;
  yogaNode?: LayoutNode;
  style: Styles;
};

// 【補足】ノード名は文字列リテラルのユニオン型で列挙する（Java の enum に近いが実体はただの文字列）。
// 'ink-root' は木の根、'ink-box' は <Box>、'ink-text' は <Text>、'ink-virtual-text' は <Text> 内に
// 入れ子になった <Text>、'ink-raw-ansi' は整形済み ANSI 文字列をそのまま描くノード。
export type TextName = '#text';
export type ElementNames =
  | 'ink-root'
  | 'ink-box'
  | 'ink-text'
  | 'ink-virtual-text'
  | 'ink-link'
  | 'ink-progress'
  | 'ink-raw-ansi';

export type NodeNames = ElementNames | TextName;

// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMElement = {
  nodeName: ElementNames;
  attributes: Record<string, DOMNodeAttribute>;
  childNodes: DOMNode[];
  textStyles?: TextStyles;

  // Internal properties
  // Called by the reconciler after each commit. Only marks layout dirty —
  // the actual calculateLayout happens once per frame in ensureLayout.
  // 内部プロパティ。
  // 各コミット後にリコンサイラーが呼び、レイアウトに再計算が必要なことを記す。
  // 実際の calculateLayout は ensureLayout でフレームごとに一度だけ実行する。
  onComputeLayout?: () => void;
  // Set on the root by Ink. Computes layout now if it is dirty; a no-op
  // otherwise. Used by readers that must not see stale geometry.
  // Ink がルートに設定する。
  // レイアウトに変更があればその場で計算し、それ以外は何もしない。
  // 座標や寸法の最新版が必要な呼び出し元が使う。
  ensureLayout?: () => void;
  onRender?: () => void;
  onImmediateRender?: () => void;
  // Used to skip empty renders during React 19's effect double-invoke in test mode
  // テストモードで React 19 がエフェクトを二度呼ぶとき、空の描画を省くために使う。
  hasRenderedContent?: boolean;

  // When true, this node needs re-rendering
  // true なら、このノードを描画し直す必要がある。
  dirty: boolean;
  // Set by the reconciler's hideInstance/unhideInstance; survives style updates.
  // リコンサイラーの hideInstance と unhideInstance が設定し、スタイルを更新しても維持する。
  isHidden?: boolean;
  // Event handlers set by the reconciler for the capture/bubble dispatcher.
  // Stored separately from attributes so handler identity changes don't
  // mark dirty and defeat the blit optimization.
  // キャプチャーとバブリングによるイベントの配信用にリコンサイラーが設定するハンドラー。
  // 属性とは分けて保持し、ハンドラーの参照が変わっただけで再描画が要求され、画面領域を転送する最適化が無効になるのを防ぐ。
  _eventHandlers?: Record<string, unknown>;

  // Scroll state for overflow: 'scroll' boxes. scrollTop is the number of
  // rows the content is scrolled down by. scrollHeight/scrollViewportHeight
  // are computed at render time and stored for imperative access. stickyScroll
  // auto-pins scrollTop to the bottom when content grows.
  // overflow が scroll のボックスのスクロール状態。
  // scrollTop は内容を下にスクロールした行数。
  // scrollHeight と scrollViewportHeight は描画時に計算して保存し、命令的な操作からも参照できる。
  // stickyScroll は内容が増えたときに scrollTop を最下部に固定する。
  scrollTop?: number;
  // Accumulated scroll delta not yet applied to scrollTop. The renderer
  // drains this at SCROLL_MAX_PER_FRAME rows/frame so fast flicks show
  // intermediate frames instead of one big jump. Direction reversal
  // naturally cancels (pure accumulator, no target tracking).
  // scrollTop にまだ反映していないスクロール量の合計。
  // 描画側が毎フレーム最大 SCROLL_MAX_PER_FRAME 行ずつ反映するため、素早くスクロールしても一度に飛ばず途中のフレームが見える。
  // 目標位置は保持せず移動量を足し引きするので、逆向きに動かした分は自然に相殺される。
  pendingScrollDelta?: number;
  // Render-time clamp bounds for virtual scroll. useVirtualScroll writes
  // the currently-mounted children's coverage span; render-node-to-output
  // clamps scrollTop to stay within it. Prevents blank screen when
  // scrollTo's direct write races past React's async re-render — instead
  // of painting spacer (blank), the renderer holds at the edge of mounted
  // content until React catches up (next commit updates these bounds and
  // the clamp releases). Undefined = no clamp (sticky-scroll, cold start).
  // 仮想スクロールで描画時に適用する位置の上下限。
  // useVirtualScroll が現在マウントされている子要素の範囲を書き込み、render-node-to-output が scrollTop をその範囲に収める。
  // scrollTo の書き込みが React の非同期再描画に先行しても、余白だけの画面を描かず、マウント済みの内容の端で待つ。
  // 次のコミットで範囲が更新されると先へ進める。
  // 未定義なら制限しない（末尾への追従時や初回起動時）。
  scrollClampMin?: number;
  scrollClampMax?: number;
  scrollHeight?: number;
  scrollViewportHeight?: number;
  scrollViewportTop?: number;
  stickyScroll?: boolean;
  // Set by ScrollBox.scrollToElement; render-node-to-output reads
  // el.yogaNode.getComputedTop() (FRESH — same Yoga pass as scrollHeight)
  // and sets scrollTop = top + offset, then clears this. Unlike an
  // imperative scrollTo(N) which bakes in a number that's stale by the
  // time the throttled render fires, the element ref defers the position
  // read to paint time. One-shot.
  // ScrollBox.scrollToElement が設定する。
  // 描画時に render-node-to-output が scrollHeight と同じ Yoga の計算結果から el.yogaNode.getComputedTop() を読み、scrollTop をその位置とオフセットの和にしてから設定を消す。
  // scrollTo(N) で数値を固定すると描画の順番が来るまでに古くなり得るが、要素の参照を渡せば実際に描く時点の位置を使える。
  // 一度だけ適用する。
  scrollAnchor?: { el: DOMElement; offset: number };
  // Only set on ink-root. The document owns focus — any node can
  // reach it by walking parentNode, like browser getRootNode().
  // ink-root にだけ設定する。
  // フォーカスを管理するのは document。
  // ブラウザーの getRootNode() のように、どのノードからも parentNode をたどって参照できる。
  focusManager?: FocusManager;
} & InkNode;

export type TextNode = {
  nodeName: TextName;
  nodeValue: string;
} & InkNode;

// 【補足】条件型（conditional type）と `infer` による型計算。T の nodeName が '#text' なら TextNode、
// それ以外なら DOMElement になる。型引数を省略した DOMNode は TextNode | DOMElement のユニオン。
// 実行時には何も生成しない、コンパイル時だけの型の仕組み（Java のジェネリクスより表現力が高い）。
// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMNode<T = { nodeName: NodeNames }> = T extends {
  nodeName: infer U;
}
  ? U extends '#text'
    ? TextNode
    : DOMElement
  : never;

// eslint-disable-next-line @typescript-eslint/naming-convention
export type DOMNodeAttribute = boolean | string | number;

// 【補足】要素ノードを生成する。reconciler.ts の createInstance() から呼ばれる。
// レイアウトに参加しない要素（virtual-text / link / progress）には Yoga ノードを作らない。
// ink-text と ink-raw-ansi は中身の文字列から大きさが決まるので、Yoga に「計測関数
// （measure function）」を登録し、レイアウト計算中に Yoga から寸法を問い合わせてもらう。
// `bind(null, node)` は第 1 引数を node に固定した新しい関数を作る（部分適用）。
export const createNode = (nodeName: ElementNames): DOMElement => {
  const needsYogaNode =
    nodeName !== 'ink-virtual-text' &&
    nodeName !== 'ink-link' &&
    nodeName !== 'ink-progress';
  const node: DOMElement = {
    nodeName,
    style: {},
    attributes: {},
    childNodes: [],
    parentNode: undefined,
    yogaNode: needsYogaNode ? createLayoutNode() : undefined,
    dirty: false,
  };

  if (nodeName === 'ink-text') {
    node.yogaNode?.setMeasureFunc(measureTextNode.bind(null, node));
  } else if (nodeName === 'ink-raw-ansi') {
    node.yogaNode?.setMeasureFunc(measureRawAnsiNode.bind(null, node));
  }

  return node;
};

// 【補足】子ノードを末尾に追加する。既に別の親にいる場合は先に外す（DOM の appendChild と同じ動作）。
// DOM 側の childNodes と Yoga 側の子リストの両方を更新し、親を dirty にする。
export const appendChildNode = (
  node: DOMElement,
  childNode: DOMElement,
): void => {
  if (childNode.parentNode) {
    removeChildNode(childNode.parentNode, childNode);
  }

  childNode.parentNode = node;
  node.childNodes.push(childNode);

  if (childNode.yogaNode) {
    node.yogaNode?.insertChild(
      childNode.yogaNode,
      node.yogaNode.getChildCount(),
    );
  }

  markDirty(node);
};

export const insertBeforeNode = (
  node: DOMElement,
  newChildNode: DOMNode,
  beforeChildNode: DOMNode,
): void => {
  if (newChildNode.parentNode) {
    removeChildNode(newChildNode.parentNode, newChildNode);
  }

  newChildNode.parentNode = node;

  const index = node.childNodes.indexOf(beforeChildNode);

  if (index >= 0) {
    // Calculate yoga index BEFORE modifying childNodes.
    // We can't use DOM index directly because some children (like ink-progress,
    // ink-link, ink-virtual-text) don't have yogaNodes, so DOM indices don't
    // match yoga indices.
    // childNodes を変更する前に Yoga 側のインデックスを計算する。
    // ink-progress、ink-link、ink-virtual-text など yogaNode を持たない子があるため、DOM 側のインデックスとは一致しない。
    let yogaIndex = 0;
    if (newChildNode.yogaNode && node.yogaNode) {
      for (let i = 0; i < index; i++) {
        if (node.childNodes[i]?.yogaNode) {
          yogaIndex++;
        }
      }
    }

    node.childNodes.splice(index, 0, newChildNode);

    if (newChildNode.yogaNode && node.yogaNode) {
      node.yogaNode.insertChild(newChildNode.yogaNode, yogaIndex);
    }

    markDirty(node);
    return;
  }

  node.childNodes.push(newChildNode);

  if (newChildNode.yogaNode) {
    node.yogaNode?.insertChild(
      newChildNode.yogaNode,
      node.yogaNode.getChildCount(),
    );
  }

  markDirty(node);
};

export const removeChildNode = (
  node: DOMElement,
  removeNode: DOMNode,
): void => {
  if (removeNode.yogaNode) {
    removeNode.parentNode?.yogaNode?.removeChild(removeNode.yogaNode);
  }

  // Collect cached rects from the removed subtree so they can be cleared
  // 削除した部分木に記憶されている矩形を集め、後から消去できるようにする。
  collectRemovedRects(node, removeNode);

  removeNode.parentNode = undefined;

  const index = node.childNodes.indexOf(removeNode);
  if (index >= 0) {
    node.childNodes.splice(index, 1);
  }

  markDirty(node);
};

// 【補足】削除された部分木の各ノードが前フレームで描いた矩形（nodeCache に記録）を
// 「消去待ち」として登録する。次の描画でその領域を空白で塗り直し、残像が残らないようにする。
function collectRemovedRects(
  parent: DOMElement,
  removed: DOMNode,
  underAbsolute = false,
): void {
  if (removed.nodeName === '#text') return;
  const elem = removed as DOMElement;
  // If this node or any ancestor in the removed subtree was absolute,
  // its painted pixels may overlap non-siblings — flag for global blit
  // disable. Normal-flow removals only affect direct siblings, which
  // hasRemovedChild already handles.
  // 削除した部分木の中でこのノードまたは祖先が絶対配置だった場合、描画した領域が兄弟以外とも重なり得るため、画面転送の最適化を全体で無効にする印を付ける。
  // 通常の配置による削除で影響するのは直接の兄弟だけで、こちらは hasRemovedChild で処理できる。
  const isAbsolute = underAbsolute || elem.style.position === 'absolute';
  const cached = nodeCache.get(elem);
  if (cached) {
    addPendingClear(parent, cached, isAbsolute);
    nodeCache.delete(elem);
  }
  for (const child of elem.childNodes) {
    collectRemovedRects(parent, child, isAbsolute);
  }
}

export const setAttribute = (
  node: DOMElement,
  key: string,
  value: DOMNodeAttribute,
): void => {
  // Skip 'children' - React handles children via appendChild/removeChild,
  // not attributes. React always passes a new children reference, so
  // tracking it as an attribute would mark everything dirty every render.
  // children は省く。
  // React は子を属性経由ではなく appendChild と removeChild で扱う。
  // children の参照は毎回新しくなるので、属性として追跡すると描画のたびに全体が変更扱いになる。
  if (key === 'children') {
    return;
  }
  // Skip if unchanged
  // 変更がなければ処理を省く。
  if (node.attributes[key] === value) {
    return;
  }
  node.attributes[key] = value;
  markDirty(node);
};

export const setStyle = (node: DOMNode, style: Styles): void => {
  // Compare style properties to avoid marking dirty unnecessarily.
  // React creates new style objects on every render even when unchanged.
  // 不要な再描画を防ぐため、スタイルの各プロパティを比較する。
  // React は値が変わらなくても、描画するたびに新しいスタイルオブジェクトを作る。
  if (stylesEqual(node.style, style)) {
    return;
  }
  node.style = style;
  markDirty(node);
};

export const setTextStyles = (
  node: DOMElement,
  textStyles: TextStyles,
): void => {
  // 【注意: 実装との差異】現在の Text.tsx に buildTextStyles という関数は無い（React Compiler 出力の
  // 本体内で textStyles を組み立てている）。比較が必要という趣旨は変わらない。
  // Same dirty-check guard as setStyle: React (and buildTextStyles in Text.tsx)
  // allocate a new textStyles object on every render even when values are
  // unchanged, so compare by value to avoid markDirty -> yoga re-measurement
  // on every Text re-render.
  // setStyle と同じ変更判定。
  // React や Text.tsx の buildTextStyles は値が同じでも描画のたびに新しい textStyles を作る。
  // 値を比較し、Text の再描画ごとに markDirty から Yoga の再計測が実行されるのを防ぐ。
  if (shallowEqual(node.textStyles, textStyles)) {
    return;
  }
  node.textStyles = textStyles;
  markDirty(node);
};

function stylesEqual(a: Styles, b: Styles): boolean {
  return shallowEqual(a, b);
}

// 【補足】浅い比較（shallow equal）。トップレベルのプロパティを === で比べるだけで、入れ子の
// オブジェクトの中身までは見ない。`<T extends object>` は型引数 T をオブジェクト型に制約する
// ジェネリクス（Java の `<T extends Object>` に相当）。
function shallowEqual<T extends object>(
  a: T | undefined,
  b: T | undefined,
): boolean {
  // Fast path: same object reference (or both undefined)
  // 同じオブジェクト参照（または両方 undefined）なら簡単に判定できる。
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;

  // Get all keys from both objects
  // 両方のオブジェクトからすべてのキーを取得する。
  const aKeys = Object.keys(a) as (keyof T)[];
  const bKeys = Object.keys(b) as (keyof T)[];

  // Different number of properties
  // プロパティの数が異なる。
  if (aKeys.length !== bKeys.length) return false;

  // Compare each property
  // 各プロパティを比較する。
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }

  return true;
}

export const createTextNode = (text: string): TextNode => {
  const node: TextNode = {
    nodeName: '#text',
    nodeValue: text,
    yogaNode: undefined,
    parentNode: undefined,
    style: {},
  };

  setTextNodeValue(node, text);

  return node;
};

// 【補足】ink-text ノード用の Yoga 計測関数。レイアウト計算中に「幅 width で描いたら何行×何列に
// なるか」を答える。手順:
// 1. 子のテキストノードを 1 つの文字列に連結（squashTextNodes）し、タブを展開する。
// 2. 折り返さない場合の寸法を測り、幅制約なし・または収まるならそのまま返す。
// 3. 収まらなければ textWrap 設定（wrap / truncate など）に従って折り返し・切り詰めてから測り直す。
const measureTextNode = function (
  node: DOMNode,
  width: number,
  widthMode: LayoutMeasureMode,
): { width: number; height: number } {
  const rawText =
    node.nodeName === '#text' ? node.nodeValue : squashTextNodes(node);

  // Expand tabs for measurement (worst case: 8 spaces each).
  // Actual tab expansion happens in output.ts based on screen position.
  // 計測用に、タブ一つを最大の空白 8 個として展開する。
  // 実際の展開は output.ts で画面上の位置に応じて行う。
  const text = expandTabs(rawText);

  const dimensions = measureText(text, width);

  // Undefined mode means Yoga is asking for the intrinsic size of this node
  // without any width constraint. The `width` parameter is NaN in this case
  // (from yoga-layout's native implementation). Return natural dimensions
  // directly — wrapping text against NaN would crash Bun.wrapAnsi.
  // モードが未定義なら、Yoga は幅に制約のない場合のノード本来の寸法を求めている。
  // このとき yoga-layout のネイティブ実装から渡される width は NaN。
  // この幅で折り返すと Bun.wrapAnsi が異常終了するため、本来の寸法を直接返す。
  if (widthMode === LayoutMeasureMode.Undefined) {
    return dimensions;
  }

  // Text fits into container, no need to wrap
  // テキストがコンテナに収まるので折り返しは不要。
  if (dimensions.width <= width) {
    return dimensions;
  }

  // This is happening when <Box> is shrinking child nodes and layout asks
  // if we can fit this text node in a <1px space, so we just say "no"
  // Box が子を縮め、レイアウト処理が幅 1 ピクセル未満の領域にこのテキストが収まるか問い合わせる場合。
  // ここでは収まらないと答える。
  if (dimensions.width >= 1 && width > 0 && width < 1) {
    return dimensions;
  }

  const textWrap = node.style?.textWrap ?? 'wrap';
  const wrappedText = wrapText(text, width, textWrap);

  return measureText(wrappedText, width);
};

// ink-raw-ansi nodes hold pre-rendered ANSI strings with known dimensions.
// No stringWidth, no wrapping, no tab expansion — the producer (e.g. ColorDiff)
// already wrapped to the target width and each line is exactly one terminal row.
// ink-raw-ansi ノードには寸法が確定した描画済み ANSI 文字列が入る。
// ColorDiff などの生成元で指定幅に折り返し、各行は端末の 1 行に一致するので、文字幅の計算、折り返し、タブ展開は不要。
const measureRawAnsiNode = function (node: DOMElement): {
  width: number;
  height: number;
} {
  return {
    width: node.attributes['rawWidth'] as number,
    height: node.attributes['rawHeight'] as number,
  };
};

/**
 * Mark a node and all its ancestors as dirty for re-rendering.
 * Also marks yoga dirty for text remeasurement if this is a text node.
 */
// ノードとすべての祖先に再描画が必要なことを記す。
// テキストノードの場合は、Yoga にもテキストの再計測が必要なことを記す。
export const markDirty = (node?: DOMNode): void => {
  let current: DOMNode | undefined = node;
  let markedYoga = false;

  while (current) {
    if (current.nodeName !== '#text') {
      (current as DOMElement).dirty = true;
      // Only mark yoga dirty on leaf nodes that have measure functions
      // 計測関数を持つ葉ノードだけに Yoga の再計測を要求する。
      if (
        !markedYoga &&
        (current.nodeName === 'ink-text' ||
          current.nodeName === 'ink-raw-ansi') &&
        current.yogaNode
      ) {
        current.yogaNode.markDirty();
        markedYoga = true;
      }
    }
    current = current.parentNode;
  }
};

// 【補足】テキストノードの文字列を更新する。reconciler.ts の commitTextUpdate() などから呼ばれる。
export const setTextNodeValue = (node: TextNode, text: string): void => {
  if (typeof text !== 'string') {
    text = String(text);
  }

  // Skip if unchanged
  // 変更がなければ処理を省く。
  if (node.nodeValue === text) {
    return;
  }

  node.nodeValue = text;
  markDirty(node);
};

// Clear yogaNode references recursively before freeing.
// freeRecursive() frees the node and ALL its children, so we must clear
// all yogaNode references to prevent dangling pointers.
// 解放前に yogaNode の参照を再帰的に消す。
// freeRecursive() はノードとすべての子を解放するので、解放済みの領域を指す参照を残さない。
// 【補足】Yoga（yoga-layout）は WebAssembly 側にメモリを持つ実装があり、JavaScript の GC 任せにできず明示的な
// 解放（free）が必要。解放後に古い参照を使うと不正メモリアクセスになるので、参照を undefined にする。
// `'childNodes' in node` は in 演算子による型ガードで、DOMElement の場合だけ子を再帰処理する。
export const clearYogaNodeReferences = (node: DOMElement | TextNode): void => {
  if ('childNodes' in node) {
    for (const child of node.childNodes) {
      clearYogaNodeReferences(child);
    }
  }
  node.yogaNode = undefined;
};
