/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelMessage,
  ModelRedactedThinkingBlock,
  ModelTextBlock,
  ModelThinkingBlock,
  ModelToolUseBlock,
} from '../event/modelCompleteEvent.js';

// 【補足】このファイルの役割: ストリームが途中で終わったときの「部分的なメッセージ」（スナップショット）の型。
// DefaultModelStreamAggregator.getPartialResult() が返す。完成したブロックは blocks に、
// まだ閉じていない（content_block_stop を受け取っていない）ブロックは openBlocks に入る。
// 以下、各型の中国語 JSDoc の訳を直下に付ける。

/** 未闭合文本块中已收到的正文，可为空字符串。 */
// （訳）閉じていないテキストブロックで受信済みの本文。空文字列のこともある。
export type ModelPartialTextBlock = ModelTextBlock;

/** 未闭合思考块中已收到的内容，签名不保证完整。 */
// （訳）閉じていない思考（thinking）ブロックで受信済みの内容。署名（signature）が完全である保証はない。
export type ModelPartialThinkingBlock = ModelThinkingBlock;

/** 未闭合密文思考块中已收到的不透明内容。 */
// （訳）閉じていない暗号化思考（redacted_thinking）ブロックで受信済みの、中身を解釈できない（opaque）データ。
export type ModelPartialRedactedThinkingBlock = ModelRedactedThinkingBlock;

/** 未闭合工具块；即使参数已是合法 JSON，也不代表可执行调用。 */
// （訳）閉じていないツール呼び出しブロック。引数がたまたま正しい JSON になっていても、実行してよい呼び出しを意味しない。
// 【補足】`Omit<T, 'input'>` は T から input フィールドを除いた型。解析済みの input は持たせず、
// 生の JSON 断片（inputJson）だけを持たせることで、誤って実行に使われないようにしている。
export type ModelPartialToolUseBlock = Omit<ModelToolUseBlock, 'input'>;

/** 对应 ModelContentBlock 的残缺内容，不依赖聚合器内部 Buffer。 */
// （訳）ModelContentBlock に対応する未完成の内容。集約器内部のバッファ型には依存しない。
export type ModelPartialBlock =
  | ModelPartialTextBlock
  | ModelPartialThinkingBlock
  | ModelPartialRedactedThinkingBlock
  | ModelPartialToolUseBlock;

/**
 * 流终止后的内容快照，包含已闭合完整块和未闭合残缺块，不作为事件 yield。
 * blocks 按原始 index 保存已闭合完整块，未闭合位置保留数组空位。
 * stopReason 仅保留已收到的停止原因，不表示整轮成功完成。
 *
 * 日本語
 * ストリーム終了後の内容のスナップショット。閉じた完成ブロックと閉じていない未完成ブロックを含み、イベントとしては yield しない。
 * blocks は閉じた完成ブロックを元の index の位置に保存し、閉じていない位置は配列の空き（hole）のまま残す。
 * stopReason は受信済みの停止理由を保持するだけで、ターン全体が正常完了したことは意味しない。
 *
 * 【補足】例: index 0 のテキストが完成し index 1 のツール呼び出しが途中で切れた場合、
 * blocks = [textBlock, <空き>]、openBlocks = Map { 1 => toolUse の部分データ } となる。
 */
export interface ModelPartialMessage extends ModelMessage {
  /** 以原始 index 保存未闭合块的标准残缺内容。 （元の index をキーに、閉じていないブロックの未完成内容を標準形式で保存する） */
  readonly openBlocks: ReadonlyMap<number, ModelPartialBlock>;
}
