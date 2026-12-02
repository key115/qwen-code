/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight configuration for memory/context file naming.
 * Extracted from memoryTool.ts to avoid loading the full tool module
 * when only the filename configuration is needed.
 *
 * 日本語
 * メモリ/コンテキストファイルの命名に関する軽量な設定。
 * ファイル名の設定だけが必要なときに、ツールモジュール全体を読み込まずに済むよう
 * memoryTool.ts から切り出したもの。
 *
 * 【補足】このファイルの役割: 実体は packages/core/src/utils/memory-constants.ts にあり、
 * ここはその再エクスポート（re-export）だけを行う互換用の窓口。QWEN.md / AGENTS.md などの
 * コンテキストファイル名や、メモリ節の見出し（MEMORY_SECTION_HEADER）を参照する場所が使う。
 * 【推測】旧パス（tools/memory-config）からの import を壊さないために残されている。
 * 現在の参照はテスト（packages/core/src/config/config.test.ts、packages/core/src/memory/const.test.ts）が中心。
 * 【注意: 実装との差異】コメント中の memoryTool.ts は packages/core には存在せず
 * （packages/harness/core 側にのみ残っている）、core の関連ツールは
 * manage-memory.ts / search-memory.ts になっている。
 */
export {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  getAllGeminiMdFilenames,
  getAllMemoryFilenames,
  getCurrentGeminiMdFilename,
  getCurrentMemoryFilename,
  MEMORY_SECTION_HEADER,
  setGeminiMdFilename,
  setMemoryFilename,
} from '../utils/memory-constants.js';
