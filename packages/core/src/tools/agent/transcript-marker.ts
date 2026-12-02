/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（Agent ツール）の結果が出力上限で切り詰められたとき、
// 結果の先頭に置く「以前の出力は省略された。全文はトランスクリプトファイルにある」という目印の
// 文字列を生成する。呼び出し元は packages/core/src/tools/agent/agent.ts の
// composeIncompleteResult()。省略部分を後から read_file ツールで読めるよう、ファイルパスを示す。
// 文言を 1 か所に集約しているので、packages/core/src/core/coreToolScheduler.test.ts などの
// テストも同じ関数で期待値を組み立て、出力短縮処理がこの目印を壊さないことを確認している。
import { ToolNames } from '../tool-names.js';

const EARLIER_OUTPUT_OMITTED = '[earlier output omitted]';
const MARKER_PREFIX = 'The full output is in ';
const MARKER_SUFFIX = `. Read it with the ${ToolNames.READ_FILE} tool.`;

/**
 * The marker `composeIncompleteResult` places above a trimmed subagent result.
 * The transcript path it names is the only handle to the omitted head, so a
 * consumer that shortens the text must keep the line whole.
 *
 * 日本語
 * `composeIncompleteResult` が、切り詰められたサブエージェント結果の上に置く目印（マーカー）。
 * マーカーが示すトランスクリプトのパスは、省略された先頭部分にたどり着く唯一の手がかりなので、
 * テキストを短縮する側はこの行を途中で切らずに丸ごと残さなければならない。
 *
 * 【補足】生成例: "[earlier output omitted]\nThe full output is in /path/x.jsonl. Read it with the read_file tool.\n"
 * （ツール名は ToolNames.READ_FILE の値になる）
 */
export function buildTranscriptMarker(transcriptPath: string): string {
  return `${EARLIER_OUTPUT_OMITTED}\n${MARKER_PREFIX}${transcriptPath}${MARKER_SUFFIX}\n`;
}
