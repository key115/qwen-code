/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Barrel export for the input processing pipeline.
 *
 * Public API surface for the `@qwen-code/core` input module.
 *
 * 日本語
 * 入力処理パイプライン（input processing pipeline）のバレル（barrel）エクスポート。
 * `@qwen-code/core` の input モジュールが外部に公開する API の窓口。
 */

// 【補足】このファイルの役割: input ディレクトリ配下の各モジュールから公開 API だけを再エクスポートする。
// 呼び出し側（例: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts）は
// 個々のファイルではなくこのファイル経由で executeUserInput() などを import する。
// 全体の流れ: 1) text-expander で貼り付けテキストのプレースホルダーを展開 →
// 2) executor.executeUserInput() がコマンドのバッチを受け取り →
// 3) processor.processUserInput() が 1 コマンドずつ処理（画像は image-pipeline、
//    送信元に応じたラップは origin-content-wrapping）し、会話履歴に追加するメッセージを返す。
// `export type { ... }` は型だけを再エクスポートする構文で、コンパイル後の JS からは消える
// （Java にはない概念。実行時に存在しない型を誤って値として読み込まないための ESM 向けの書き方）。

// ── Types ──
// （型定義）
export type {
  PastedContent,
  CommandMode,
  QueuePriority,
  MessageOrigin,
  QueuedCommand,
  SelectedSkillInput,
  ProcessInputRequest,
  ProcessInputResult,
  ProcessInputContext,
} from './types.js';

// ── Origin content wrapping ──
// （送信元に応じたコンテンツのラップ）
export {
  deriveOrigin,
  unwrapPeerMessageText,
  wrapContentByOrigin,
  wrapTextByOrigin,
} from './origin-content-wrapping.js';

// ── Text expansion utilities ──
// （テキスト展開ユーティリティ）
export {
  expandPastedTextRefs,
  filterOrphanedImages,
  parseImagePlaceholderIds,
  restoreImagePlaceholderText,
} from './text-expander.js';

// ── Image pipeline ──
// （画像パイプライン）
export {
  preparePastedImage,
  materializePastedContents,
  storeImages,
  resizePastedImage,
  processPastedImages,
  addImageMetadataMessage,
} from './image-pipeline.js';
export type {
  ResizedImage,
  ImagePipelineResult,
  DegradedPastedImage,
} from './image-pipeline.js';

// ── Core processor ──
// （中核の入力処理）
export { processUserInput, resizeImageBlocks } from './processor.js';
export type { ProcessInputFullContext } from './processor.js';

// ── Batch executor ──
// （バッチ実行）
export { executeUserInput } from './executor.js';
export type { ExecuteInputContext, ExecuteInputResult } from './executor.js';
