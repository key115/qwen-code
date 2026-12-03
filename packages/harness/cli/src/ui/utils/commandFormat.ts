/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Utilities for formatting slash command invocations and their results into
 * structured XML tags for the LLM transcript. The tags allow the model to
 * distinguish command metadata from command output in conversation history.
 *
 * Escape policy:
 *   - User-authored input (command name / args / bash input) is inserted
 *     verbatim. The user is the author and is not defending against themselves.
 *   - External / tool output (bash stdout/stderr, local command stdout) is
 *     XML-escaped so the model cannot be confused by tags emitted by external
 *     processes.
 */
// スラッシュコマンドの呼び出しと結果を、モデル用の会話記録の XML タグに整形する。
// これで会話履歴内のコマンドのメタデータと出力を区別できる。
// コマンド名、引数、bash 入力などユーザー自身が書いたものはそのまま入れる。
// 外部プロセスの出力したタグをモデルが取り違えないよう、bash の標準出力・標準エラーやローカルコマンドの出力を XML エスケープする。

// 【補足】（上の説明の補足）ユーザーが打ったスラッシュコマンド（/vim など）やシェルモード（! で始まる bash 実行）の
// 入力と結果は、そのままではモデルから見えない。ここで XML 風のタグで包んだ文字列を作り、会話履歴に挿入することで、
// 次のターン以降モデルが「ユーザーが何を実行し、何が出力されたか」を参照できるようにする。
// 主な呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts。
// 外部出力を escapeXml でエスケープするのはプロンプトインジェクション（出力に紛れた偽のタグでモデルを混乱させる攻撃）対策。
import {
  buildSlashCommandMetadata,
  escapeXml,
  LOCAL_COMMAND_STDOUT_TAG,
} from '@qwen-code/core';
import { buildSlashCommandMetadataFromRawInvocation } from '../../utils/slashCommandMetadata.js';

/**
 * Formats a slash command invocation for the LLM transcript.
 *
 * @param commandName  The bare command name, e.g. `"vim"` (without the leading `/`).
 * @param args         The argument string that follows the command name, may be empty.
 *
 * @example
 * formatCommandInput('vim', '')
 * // "<command-message>vim</command-message>\n<command-name>/vim</command-name>"
 */
// スラッシュコマンドの呼び出しをモデル用の会話記録に整形する。
// commandName は vim など先頭の / を除いた名前、args はコマンド名の後の引数文字列で、空でもよい。
// 【補足】`args || undefined` は空文字列を undefined に変換し、引数なしとして扱わせるための書き方。
export function formatCommandInput(commandName: string, args: string): string {
  return buildSlashCommandMetadata(commandName, args || undefined);
}

/**
 * Parses a raw slash command invocation (e.g. `"/export session.txt"`) and
 * returns the formatted command input string for the LLM transcript.
 *
 * Returns `null` if the input does not look like a slash command.
 */
// スラッシュコマンドの元の入力を解析し、モデル用の会話記録に整形した文字列を返す。
// 入力がスラッシュコマンドの形でなければ null を返す。
export function formatRawCommandInput(rawInvocation: string): string | null {
  return buildSlashCommandMetadataFromRawInvocation(rawInvocation);
}

/**
 * Wraps a slash command's text result in a `<local-command-stdout>` tag
 * for the LLM transcript.
 *
 * @param output  The human-readable result text produced by the command.
 *
 * @example
 * formatCommandOutput('Entered Vim mode. Run /vim again to exit.')
 * // "<local-command-stdout>Entered Vim mode. Run /vim again to exit.</local-command-stdout>"
 */
// コマンドが返した人向けのテキスト output を local-command-stdout タグで囲み、モデル用の会話記録にする。
export function formatCommandOutput(output: string): string {
  return `<${LOCAL_COMMAND_STDOUT_TAG}>${escapeXml(output)}</${LOCAL_COMMAND_STDOUT_TAG}>`;
}

// ---------------------------------------------------------------------------
// Shell mode (bash) formatting — used to inject shell command output into the
// LLM conversation history so the model can reference it in subsequent turns.
// ---------------------------------------------------------------------------
// シェルモード（bash）の出力をモデル用の会話履歴に挿入し、以降のターンで参照できるようにするための整形。

/** Wraps the user's shell command in an XML tag for the LLM transcript. */
// ユーザーが入力したシェルコマンドを、モデル用の会話記録の XML タグで囲む。
// 【補足】コマンド文字列はユーザー自身が書いたものなのでエスケープしない（上の Escape policy 参照）。
export function formatBashInput(command: string): string {
  return `<bash-input>${command}</bash-input>`;
}

/** Wraps shell command stdout/stderr in XML tags for the LLM transcript. */
// シェルコマンドの標準出力と標準エラーを、モデル用の会話記録の XML タグで囲む。
export function formatBashOutput(stdout: string, stderr: string): string {
  return `<bash-stdout>${escapeXml(stdout)}</bash-stdout><bash-stderr>${escapeXml(stderr)}</bash-stderr>`;
}
