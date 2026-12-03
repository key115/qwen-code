/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部由来の文字列に含まれる ANSI エスケープ/制御シーケンスを無害な表記に変換する。
// 主な呼び出し元: realtime/realtime-session.ts（サーバーから来たエラーメッセージの整形）、
// daemon.ts（ログ用メッセージの整形）。端末に生の制御コードが出力されると表示崩れや
// 端末操作の悪用（ターミナルインジェクション）につながるため、出力前に必ず通す。
import ansiRegex from 'ansi-regex';

// 【補足】ansi-regex が返すのは global（g フラグ付き）の正規表現。モジュール内で 1 つを使い回すため、
// lastIndex（前回の検索位置）の状態が残る点に注意（下の lastIndex = 0 はそのリセット）。
const regex = ansiRegex();

/**
 * Ported from packages/cli/src/ui/utils/textUtils.ts (escapeAnsiCtrlCodes),
 * reduced to the string path this package actually uses: escape ANSI/control
 * sequences in untrusted text before it reaches logs or model context.
 * Returns the input unchanged when it contains no ANSI sequences.
 *
 * 日本語
 * packages/cli/src/ui/utils/textUtils.ts の escapeAnsiCtrlCodes を移植したもので、
 * このパッケージで実際に使う「文字列を受け取る経路」だけに絞っている。信頼できないテキストが
 * ログやモデルのコンテキストに届く前に、ANSI/制御シーケンスをエスケープする。
 * ANSI シーケンスを含まない場合は入力をそのまま返す。
 * 【補足】変換の具体例: ESC 文字（\x1b）を含む "\x1b[31m" は JSON.stringify で "\"\\u001b[31m\"" となり、
 * 前後の引用符を slice(1, -1) で外すことで、見た目上 `\u001b[31m` という無害な文字列として残る。
 */
export function escapeAnsiCtrlCodes(text: string): string {
  if (text.search(regex) === -1) {
    return text; // No changes return original string （変更不要なら元の文字列を返す）
  }
  regex.lastIndex = 0; // needed for global regex （g フラグ付き正規表現は位置を保持するためリセットが必要）
  return text.replace(regex, (match) => JSON.stringify(match).slice(1, -1));
}
