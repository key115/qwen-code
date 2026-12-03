/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PromptRenderInputs,
  PromptSectionDescriptor,
  PromptSectionInput,
} from '../types.js';

// 【補足】このファイルの役割: 「本文がすべて PromptRenderInputs（../render-inputs.ts で生成）の
// 1 項目から来る section」を簡潔に宣言するためのヘルパー inputSection() を提供する。
// 利用例: ./core-full.ts の 'core.using_tools.full'、./preferences.ts の言語・出力スタイル節。

/** inputSection() 自行派生 cacheVariant / render，其余轴由调用方声明。 （cacheVariant と render は inputSection() 自身が導出し、それ以外の軸（id/order 等）は呼び出し側が宣言する。） */
// 【補足】Omit<T, K> は型 T からプロパティ K を除いた型を作る TypeScript のユーティリティ型。
type InputSectionMeta = Omit<
  PromptSectionDescriptor,
  'cacheVariant' | 'render'
>;

/**
 * 声明一个内容完全来自 {@link PromptRenderInputs} 某个条目的 section。
 *
 * cacheVariant 与 render 由同一个 `pick` 派生，因此缓存键不可能和渲染出的文本
 * 失同步。每个 section 各手写一遍 `?? 'none'` / `?? null` 时就会漏——
 * preference.language 等动态输入都需要正确携带 cacheVariant。
 *
 * 日本語
 * 内容が {@link PromptRenderInputs} のある 1 項目だけから来る section を宣言する。
 *
 * cacheVariant と render を同じ `pick` 関数から導出するので、キャッシュキーと描画テキストが
 * ずれることはありえない。section ごとに `?? 'none'` / `?? null` を手書きすると書き漏れが起きる。
 * preference.language のような動的な入力は、正しく cacheVariant を持たせる必要がある。
 *
 * 【補足】pick が undefined を返す（入力が無い）場合、cacheVariant は 'none'、本文は null
 * （= 節を出力しない）になる。
 */
export function inputSection(
  meta: InputSectionMeta,
  pick: (inputs: PromptRenderInputs) => PromptSectionInput | undefined,
): PromptSectionDescriptor {
  return {
    ...meta,
    cacheVariant: (context) =>
      pick(context.renderInputs)?.cacheVariant ?? 'none',
    render: (context) => pick(context.renderInputs)?.compute() ?? null,
  };
}
