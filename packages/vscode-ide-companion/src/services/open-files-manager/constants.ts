/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code で「最近開いたファイル一覧」を管理する
// open-files-manager（packages/vscode-ide-companion/src/open-files-manager.ts）が使う上限値の定義。
// ここで決めた上限は、CLI 側（Qwen Code エージェント）へ送る IDE コンテキスト（IdeContext）の
// サイズを抑えるために使われる。text-handler.ts / notebook-handler.ts から参照される。

// 【補足】IDE コンテキストとして保持する「最近開いたファイル」の最大件数。
// これを超えると最も古いもの（配列の末尾）から捨てられる（utils.ts の enforceMaxFiles）。
export const MAX_FILES = 10;
// 【補足】エディタで選択中のテキストを CLI に渡すときの最大文字数。
// 巨大な選択範囲をそのまま送るとプロンプト（コンテキストウィンドウ）を圧迫するため切り詰める。
export const MAX_SELECTED_TEXT_LENGTH = 16384; // 16 KiB limit （16 KiB の上限。厳密には UTF-16 の文字数で数えている）
