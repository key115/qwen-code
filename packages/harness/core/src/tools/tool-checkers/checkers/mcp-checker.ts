/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for one directly registered (eager) MCP tool.
 *
 * MCP rules are written against a tool's qualified name — `mcp__server__tool`,
 * `mcp__server__*`, `mcp__*` — and that name is not always the name the call is
 * made under: a directly registered tool carries its identity on the instance,
 * and the lazy dispatcher (see `mcp-call-checker.ts`) is invoked as one tool
 * with the qualified name in its input. Both therefore re-filter the rule set
 * under the qualified name rather than trusting the name the request arrived
 * with; otherwise `mcp__server__*` rules would be filtered out before the
 * check ever saw them.
 *
 * The two suggestions offered on the prompt are why MCP needs a check of its own
 * rather than a bare ask: approving one tool and trusting a whole server are
 * different grants, and only this module knows how to spell either.
 *
 * 日本語
 * 直接登録された（eager な）MCP ツール 1 つ分の権限チェック。
 *
 * MCP のルールはツールの完全修飾名（`mcp__server__tool`、`mcp__server__*`、`mcp__*`）に対して
 * 書かれるが、その名前が呼び出し時の名前と一致するとは限らない。直接登録されたツールは識別情報を
 * インスタンスに持ち、遅延ディスパッチャー（`mcp-call-checker.ts` 参照）は 1 つのツールとして呼ばれ
 * 完全修飾名を入力に入れる。そのためどちらも、リクエストの名前を信用せず完全修飾名でルール集合を
 * 絞り直す。そうしないと `mcp__server__*` のルールがチェックに届く前に除外されてしまう。
 *
 * MCP が単なる ask ではなく専用のチェックを必要とするのは、プロンプトで出す 2 つの提案のため:
 * 1 つのツールを承認するのとサーバー全体を信頼するのは別の許可であり、その両方の書き方を
 * 知っているのはこのモジュールだけ。
 */

import {
  composeMcpRuleName,
  composeMcpServerWildcard,
  rulesForToolName,
} from '../../../permissions/manager/decision/index.js';
import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { suggestAllow, type ToolPermissionReason } from '../checker-reasons.js';
import { normalizeMcpSegment } from '../../../mcp/tools/mcp-names.js';
import {
  askByRule,
  checkManagedToolRules,
  denyByRule,
  firstRule,
  type HostToolChecker,
  type HostToolCheckContext,
  type ToolPermissionResult,
} from '../rule-precedence.js';

// 【補足】このファイルの役割: MCP ツールの権限判定の中心。judgeQualified() が実際の判定を行い、
// - createMcpToolChecker(): 直接登録された MCP ツール用（permissions/manager/permission-manager.ts や
//   permissions/config-checker-deps.ts で MCP ツールごとに作られる）
// - mcp-call-checker.ts: 遅延方式の `mcp_call` 用
// の両方から使われる。完全修飾名は composeMcpRuleName() で `mcp__<サーバー>__<ツール>` の形に作る。

/** The identity of one MCP tool, as its rules name it. （ルールが指す形での、MCP ツール 1 つの識別情報） */
// 【補足】getPermissionAliases はサーバーの別名一覧を返す任意の関数。実体は config/config.ts の
// getMcpServerPermissionAliases() で、管理（managed）MCP サーバーなら現在名と元の名前
// （originalName）の両方を返す。これにより、どちらの名前で書かれたルールも当てはまる。
export interface McpToolIdentity {
  serverName: string;
  toolName: string;
  getPermissionAliases?: () => readonly string[];
}

/**
 * Decide a call whose qualified name is known. Rules apply under that name;
 * absent one, the prompt offers this tool or the whole server. Shared with the
 * lazy dispatcher's check.
 *
 * 日本語
 * 完全修飾名が分かっている呼び出しを判定する。ルールはその名前で適用し、該当ルールがなければ
 * プロンプトで「このツールを許可」または「サーバー全体を許可」を提案する。遅延ディスパッチャーの
 * チェックと共有する。
 *
 * 【補足】判定手順:
 * 1. 判定対象の名前一覧を作る（完全修飾名＋サーバー別名で組み立てた名前。Set で重複除去）
 * 2. 管理ルールを全名前で評価し、deny > ask > allow の順で代表を選ぶ。deny なら即返す
 * 3. ユーザーの deny ルール → 管理 ask/allow → ユーザーの ask ルール → ユーザーの allow ルールの順で判定
 * 4. どれもなければ ask（提案: `mcp__server__tool` と `mcp__server__*` の allow ルール）
 */
export function judgeQualified(
  qualifiedName: string,
  serverName: string,
  toolName: string,
  context: Pick<HostToolCheckContext, 'rules' | 'globalRules'>,
  permissionAliases: readonly string[] = [],
): ToolPermissionResult {
  const names = [
    ...new Set([
      qualifiedName,
      ...permissionAliases.map((name) =>
        composeMcpRuleName(
          normalizeMcpSegment(name),
          normalizeMcpSegment(toolName),
        ),
      ),
    ]),
  ];
  const managedDecisions = names.map((name) =>
    checkManagedToolRules(name, context.globalRules),
  );
  const managed =
    managedDecisions.find((result) => result?.kind === 'deny') ??
    managedDecisions.find((result) => result?.kind === 'ask') ??
    managedDecisions.find((result) => result?.kind === 'allow');
  if (managed?.kind === 'deny') return managed;
  const matched = names.map((name) => rulesForToolName(context.rules, name));
  const deny = matched
    .map((rules) => firstRule(rules.toolLevel.deny))
    .find(Boolean);
  if (deny) {
    return denyByRule(qualifiedName, deny);
  }
  if (managed) return managed;
  const ask = matched
    .map((rules) => firstRule(rules.toolLevel.ask))
    .find(Boolean);
  if (ask) {
    return askByRule(qualifiedName, ask);
  }
  if (matched.some((rules) => firstRule(rules.toolLevel.allow))) {
    return { kind: 'allow', extra: { decisionPoint: 'mcp.rule.allow' } };
  }

  return {
    kind: 'ask',
    reason: {
      message: `Allow MCP tool ${serverName}/${toolName}?`,
      attribution: { type: 'other', reason: 'no rule covers this MCP tool' },
      decisionPoint: 'mcp.no_rule.ask',
    },
    suggestions: [
      suggestAllow({ toolName: qualifiedName }),
      suggestAllow({
        toolName: composeMcpServerWildcard(normalizeMcpSegment(serverName)),
      }),
    ],
  };
}

/**
 * Refuse a call that cannot name the MCP tool it targets. Shared with the lazy
 * dispatcher's check.
 *
 * 日本語
 * 対象の MCP ツールを特定できない呼び出しを拒否する。遅延ディスパッチャーのチェックと共有する。
 */
export function denyWithoutIdentity(
  message: string,
  decisionPoint: string,
): ToolPermissionResult {
  return {
    kind: 'deny',
    extra: {
      decisionPoint,
      denialReason: {
        message,
        attribution: { type: 'other', reason: message },
        denialKind: 'permission-rule',
        decisionPoint,
      },
    },
  };
}

/**
 * The check for one directly registered MCP tool. Its identity comes from the
 * tool instance and is closed over at registration — MCP arguments follow the
 * server's own schema and never carry it.
 *
 * 日本語
 * 直接登録された MCP ツール 1 つ分のチェック。識別情報はツールのインスタンスから得て、登録時に
 * クロージャに閉じ込める。MCP の引数はサーバー独自のスキーマに従うので、識別情報は決して含まれない。
 *
 * 【補足】そのため check() は入力（_input）を使わない。先頭の `_` は「未使用の引数」を示す慣習。
 */
export function createMcpToolChecker(
  identity: McpToolIdentity,
): HostToolChecker {
  const qualifiedName = composeMcpRuleName(
    normalizeMcpSegment(identity.serverName),
    normalizeMcpSegment(identity.toolName),
  );
  return {
    check(
      _input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      return judgeQualified(
        qualifiedName,
        identity.serverName,
        identity.toolName,
        ctx,
        identity.getPermissionAliases?.(),
      );
    },
  };
}
