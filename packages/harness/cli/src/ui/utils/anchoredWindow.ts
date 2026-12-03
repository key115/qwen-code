/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 長い一覧（例: 会話履歴）の末尾側だけを表示する「窓（window）」を計算する純粋関数。
// 新しい項目が追加されるたびに窓の開始位置を 1 件ずつずらすと、表示済みの行が毎回すべて動いて
// 再描画が重くなる。そこで開始位置（アンカー）を固定したまま step 件までは窓を伸ばし、
// 超えたら一気に capacity 件まで縮める（バッチ単位で進める）。
// 主な利用元: hooks/useAnchoredWindow.ts（React フックとしてアンカーを保持する）。
// アンカーは「開始位置の項目のキー」と「その位置（index）」の組。null なら先頭から。
export type AnchoredWindowAnchor<Key> = {
  key: Key;
  index: number;
} | null;

// 【補足】capacity: 通常時に表示する件数。step: アンカーを動かさずに追加で許す件数。
// keyOf: 項目から一意のキーを取り出す関数（項目の挿入・削除で位置がずれてもアンカーを見つけ直すため）。
// <Item, Key> はジェネリクス（Java と同様の型パラメーター）。
export interface AnchoredWindowOptions<Item, Key> {
  capacity: number;
  step: number;
  keyOf: (item: Item) => Key;
}

export interface AnchoredWindowResult<Item, Key> {
  items: readonly Item[];
  startIndex: number;
  anchor: AnchoredWindowAnchor<Key>;
}

/**
 * Keeps a stable prefix anchor while allowing the window to grow by `step`.
 * Once `capacity + step` is exceeded, the anchor advances in one batch and
 * the returned window shrinks back to `capacity` items.
 */
// ウィンドウの先頭の基準位置を保ちながら、step 件分の拡張を許す。
// capacity + step を超えると、基準位置をまとめて進めてウィンドウを capacity 件に戻す。
export function anchoredWindow<Item, Key>(
  items: readonly Item[],
  anchor: AnchoredWindowAnchor<Key>,
  options: AnchoredWindowOptions<Item, Key>,
): AnchoredWindowResult<Item, Key> {
  const { capacity, step, keyOf } = options;
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError('anchoredWindow capacity must be a positive integer');
  }
  if (!Number.isInteger(step) || step < 0) {
    throw new RangeError('anchoredWindow step must be a non-negative integer');
  }

  // 【補足】開始位置の決め方:
  //   1. 保存していた index の位置に同じキーの項目がまだあれば、そのまま使う（高速な通常経路）。
  //   2. なければ全体からキーを探す（前方に項目が挿入・削除された場合）。
  //   3. キーが見つからず、保存した index が範囲内なら index をそのまま使う。
  // Object.is は === とほぼ同じだが、NaN 同士を等しいとみなす点などが異なる厳密な比較。
  let startIndex = 0;
  if (anchor) {
    const itemAtStoredIndex = items[anchor.index];
    const keyStillAtStoredIndex =
      itemAtStoredIndex !== undefined &&
      Object.is(keyOf(itemAtStoredIndex), anchor.key);
    const foundIndex = keyStillAtStoredIndex
      ? anchor.index
      : items.findIndex((item) => Object.is(keyOf(item), anchor.key));

    if (foundIndex >= 0) {
      startIndex = foundIndex;
    } else if (anchor.index >= 0 && anchor.index < items.length) {
      startIndex = anchor.index;
    }
  }

  // 【補足】窓が capacity + step を超えたら、末尾から capacity 件の位置まで開始位置を一気に進める。
  // 例: capacity=100, step=20 なら 120 件までは開始位置を固定し、121 件目で末尾 100 件に縮める。
  if (items.length - startIndex > capacity + step) {
    startIndex = items.length - capacity;
  }

  // 【補足】アンカーが前回と同じなら同じオブジェクトを返す。参照が変わらなければ
  // 呼び出し側（React）は状態更新による余計な再描画を避けられる。
  const itemAtStart = items[startIndex];
  const nextAnchor =
    itemAtStart === undefined
      ? null
      : anchor &&
          anchor.index === startIndex &&
          Object.is(anchor.key, keyOf(itemAtStart))
        ? anchor
        : { key: keyOf(itemAtStart), index: startIndex };

  return {
    items: startIndex === 0 ? items : items.slice(startIndex),
    startIndex,
    anchor: nextAnchor,
  };
}
