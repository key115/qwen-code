/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Speculation Tool Gate
 *
 * Determines which tool calls are allowed during speculative execution.
 * Returns 'allow' for safe read-only tools, 'redirect' for write tools
 * (only when approval mode permits), or 'boundary' to stop speculation.
 *
 * SECURITY: Speculation bypasses the normal permission/approval flow.
 * Write tools are ONLY redirected to overlay when the user's approval mode
 * already permits automatic edits (auto-edit or yolo). In default/plan mode,
 * write tools hit boundary — no silent writes without user consent.
 */

import { ToolNames } from '../tools/tool-names.js';
import {
  classifyShellCommandSafety,
  classifyShellCommandSafetyInDirectory,
} from '../utils/shellAstParser.js';
import { ApprovalMode } from '../config/config.js';
import { unescapePath, PATH_ARG_KEYS } from '../utils/paths.js';
import type { OverlayFs } from './overlayFs.js';

export interface ToolGateResult {
  action: 'allow' | 'redirect' | 'boundary';
  reason?: string;
}

/** Tools that are safe to execute without any restriction during speculation （先行実行中に追加の制限なしに実行できるツールです。） */
const SAFE_READ_ONLY_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  // web_fetch and web_search excluded — they require user confirmation
  // for external network requests, which speculation bypasses
  //
  // 日本語
  // 外部ネットワークへの要求にはユーザーの確認が必要なので、web_fetch と web_search は除外します。
  // 先行実行ではその確認を行いません。
]);

/** Tools that produce file writes — must be redirected to overlay （ファイルを書き込むツールは、書き込み先をオーバーレイに切り替える必要があります。） */
const WRITE_TOOLS = new Set<string>([ToolNames.EDIT, ToolNames.WRITE_FILE]);

/** Tools that should always stop speculation （先行実行を必ず打ち切るツールです。） */
const BOUNDARY_TOOLS = new Set<string>([
  ToolNames.AGENT,
  ToolNames.SKILL,
  ToolNames.TODO_WRITE,
  ToolNames.MEMORY,
  ToolNames.ASK_USER_QUESTION,
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.TEAM_PLAN_APPROVAL,
  ToolNames.WEB_FETCH,
  ToolNames.WEB_SEARCH,
]);

/**
 * Evaluate whether a tool call is allowed during speculative execution.
 *
 *
 * 日本語
 * ツール呼び出しを先行実行で許可するかどうかを判定します。
 * @param toolName - The tool's internal name (from ToolNames)
 *
 * ToolNames に定義されたツールの内部名です。
 * @param args - The tool call arguments
 *
 * ツール呼び出しの引数です。
 * @param overlayFs - The overlay filesystem for path rewriting
 *
 * パスの書き換えに使うオーバーレイファイルシステムです。
 * @param approvalMode - The user's current approval mode
 *
 * ユーザーの現在の承認モードです。
 * @param cwd - Default execution directory for shell commands
 *
 * シェルコマンドの既定の実行ディレクトリです。
 * @returns Gate result: allow, redirect, or boundary
 *
 * 許可（allow）、書き込み先の変更（redirect）、打ち切り（boundary）のいずれかです。
 */
export async function evaluateToolCall(
  toolName: string,
  args: Record<string, unknown>,
  overlayFs: OverlayFs,
  approvalMode: ApprovalMode,
  cwd?: string,
): Promise<ToolGateResult> {
  // Safe read-only tools — allow, but resolve paths through overlay
  //
  // 日本語
  // 安全な読み取り専用ツールは許可し、読み取るパスはオーバーレイを通じて解決します。
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    // Rewrite read paths to overlay if file was previously written there
    //
    // 日本語
    // 対象ファイルがすでにオーバーレイに書かれていれば、読み取りパスもそこへ変更します。
    await resolveReadPaths(args, overlayFs);
    return { action: 'allow' };
  }

  // Write tools — only redirect to overlay if approval mode permits auto-edits
  //
  // 日本語
  // 書き込みツールの出力先をオーバーレイに変えて実行できるのは、承認モードが自動編集を許可する場合だけです。
  if (WRITE_TOOLS.has(toolName)) {
    if (
      approvalMode === ApprovalMode.AUTO_EDIT ||
      approvalMode === ApprovalMode.AUTO ||
      approvalMode === ApprovalMode.YOLO
    ) {
      return { action: 'redirect', reason: `write_tool:${toolName}` };
    }
    // In default/plan mode, writes are a boundary — don't silently edit
    //
    // 日本語
    // default または plan モードの場合、書き込み要求の時点で処理を打ち切り、許可を得ずに編集しません。
    return {
      action: 'boundary',
      reason: `write_tool_no_auto:${toolName}`,
    };
  }

  // Shell — use AST parser for accurate read-only detection
  //
  // 日本語
  // シェルコマンドが読み取り専用か正確に判定するため、AST パーサーを使います。
  if (toolName === ToolNames.SHELL) {
    const command = typeof args['command'] === 'string' ? args['command'] : '';
    const directory =
      typeof args['directory'] === 'string' && args['directory']
        ? args['directory']
        : cwd;
    if (
      command &&
      (await (directory
        ? classifyShellCommandSafetyInDirectory(command, directory)
        : classifyShellCommandSafety(command))) === 'read-only'
    ) {
      return { action: 'allow' };
    }
    return {
      action: 'boundary',
      reason: `shell:${command.slice(0, 50) || 'empty'}`,
    };
  }

  // Known boundary tools
  //
  // 日本語
  // 先行実行を打ち切ることが定義されているツールです。
  if (BOUNDARY_TOOLS.has(toolName)) {
    return { action: 'boundary', reason: `denied_tool:${toolName}` };
  }

  // Unknown tools (including MCP/discovered) — boundary for safety
  //
  // 日本語
  // MCP や自動検出から得たものを含め、不明なツールは安全のため先行実行を打ち切ります。
  return { action: 'boundary', reason: `unknown_tool:${toolName}` };
}

/**
 * Resolve read path arguments through the overlay filesystem.
 * If a file was previously written to the overlay, redirect reads there.
 * Mutates the args object in place.
 *
 * 日本語
 * オーバーレイファイルシステムを使って読み取りパスの引数を解決します。
 * ファイルがオーバーレイに書き込まれていれば、そちらを読み取ります。
 * args オブジェクトを直接変更します。
 */
async function resolveReadPaths(
  args: Record<string, unknown>,
  overlayFs: OverlayFs,
): Promise<void> {
  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === 'string') {
      args[key] = overlayFs.resolveReadPath(
        unescapePath(String(args[key]).trim()),
      );
      return;
    }
  }
}

/**
 * Rewrite file path arguments to point to the overlay filesystem.
 * Mutates the args object in place.
 *
 * 日本語
 * ファイルパスの引数を、オーバーレイファイルシステムを指すように書き換えます。
 * args オブジェクトを直接変更します。
 */
export async function rewritePathArgs(
  args: Record<string, unknown>,
  overlayFs: OverlayFs,
): Promise<void> {
  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === 'string') {
      args[key] = await overlayFs.redirectWrite(
        unescapePath(String(args[key]).trim()),
      );
      return;
    }
  }
}
