/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the lazy MCP dispatcher, which is called as one tool
 * (`mcp_call`) and names its target in the input.
 *
 * Rules are re-filtered under the qualified name, the same as the eager
 * checker in `mcp-checker.ts`.
 *
 * 日本語
 * 遅延 MCP ディスパッチャーの権限チェック。このディスパッチャーは 1 つのツール（`mcp_call`）として
 * 呼ばれ、実際の呼び出し先を入力の中で指定する。
 *
 * ルールは、`mcp-checker.ts` の即時（eager）チェッカーと同様に、完全修飾名で絞り直して評価する。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import type { ToolPermissionReason } from '../checker-reasons.js';
import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../rule-precedence.js';
import { runLogger } from '../../../utils/runLogger.js';
import { denyWithoutIdentity, judgeQualified } from './mcp-checker.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol、外部ツールサーバーとの接続規格）の
// ツールを「遅延（lazy）」方式で呼ぶ場合のチェッカー。遅延方式では MCP ツールを 1 つずつモデルに
// 登録せず、`mcp_call` という単一のツールに `toolName`（例: `mcp__github__create_issue`）を渡して
// 呼ぶ。そのため権限チェックも入力の toolName を取り出し、mcp-checker.ts の judgeQualified() で
// 通常の MCP ツールと同じ判定を行う。checker-registry.ts で MCP_CALL_TOOL_NAME に登録される。

/** What the lazy dispatcher's check needs to know about the tools on offer. （遅延ディスパッチャーのチェックが、提供中のツールについて知る必要があること） */
export interface McpCallCheckerDeps {
  /** Whether any connected server offers this qualified name. （接続中のどれかのサーバーがこの完全修飾名のツールを提供しているか） */
  isKnownTool(
    qualifiedName: string,
    ctx?: ToolCheckContext<ToolPermissionReason>,
  ): boolean;
  // 【補足】サーバーの別名（権限ルール照合用）を返す任意のメソッド。メソッド名の後の `?` は
  // 「実装しなくてもよい」の意味（Java のインターフェースの default メソッドに近い使われ方）。
  getPermissionAliases?(
    serverName: string,
    ctx?: ToolCheckContext<ToolPermissionReason>,
  ): readonly string[];
  /** Split a qualified name; a missing part means the name is malformed. （完全修飾名をサーバー名とツール名に分割する。どちらかが欠けていれば不正な名前） */
  parseQualifiedName(name: string): {
    serverName?: string;
    toolName?: string;
  };
}

/**
 * An unknown name is refused here rather than at execution: this is the earliest
 * point that can tell a typo from a tool the user has not been asked about, and
 * refusing later would mean having shown a prompt for something that cannot run.
 *
 * 日本語
 * 未知の名前は実行時ではなくここで拒否する: タイプミスと「まだユーザーに確認していないツール」を
 * 区別できる最も早い地点がここであり、後で拒否すると、実行できないものについて確認プロンプトを
 * 出してしまったことになるため。
 *
 * 【補足】判定手順: 1. toolName がなければ deny 2. 接続中サーバーにないツールなら deny
 * 3. サーバー名/ツール名に分解できなければ deny 4. judgeQualified() で通常の MCP 判定。
 * 即時実行関数式（IIFE、`(() => {...})()`）で結果を作り、最後にデバッグログを 1 行出す。
 */
export function createMcpCallToolChecker(
  deps: McpCallCheckerDeps,
): HostToolChecker {
  return {
    check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      const { toolName } = input;
      const result = ((): ToolPermissionResult => {
        if (typeof toolName !== 'string' || toolName.length === 0) {
          return denyWithoutIdentity(
            'The MCP call names no tool, so no permission rule can apply to it.',
            'mcp.no_identity.deny',
          );
        }

        if (!deps.isKnownTool(toolName, ctx)) {
          return denyWithoutIdentity(
            `No connected MCP server offers a tool named ${toolName}.`,
            'mcp.unknown_tool.deny',
          );
        }

        const parsed = deps.parseQualifiedName(toolName);
        if (!parsed.serverName || !parsed.toolName) {
          return denyWithoutIdentity(
            `${toolName} is not a qualified MCP tool name, so no permission rule can apply to it.`,
            'mcp.malformed_identity.deny',
          );
        }

        return judgeQualified(
          toolName,
          parsed.serverName,
          parsed.toolName,
          ctx,
          deps.getPermissionAliases?.(parsed.serverName, ctx),
        );
      })();
      runLogger.debug(
        `[permission-check] mcp_call target=${
          typeof toolName === 'string' && toolName.length > 0
            ? toolName
            : '<missing>'
        } mode=${ctx.mode} → ${result.kind}`,
      );
      return result;
    },
  };
}
