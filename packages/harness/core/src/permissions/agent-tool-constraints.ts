/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（agent ツールで起動される子エージェント）の権限を、
// 親セッションの権限マネージャより「狭める」ラッパーを作る。
// packages/harness/core/src/agents/agent-setup.ts から、エージェント定義に disallowedTools や
// bashCommandClamp（Bash で許すコマンド形の限定）がある場合に呼ばれる。
// ここで拒否されなかった呼び出しは、すべて親の SessionPermissionManager が通常どおり判定する。
// つまりこのラッパーは権限を広げることは決してなく、追加の deny だけを行う。
import type {
  PermissionDecision,
  PermissionRequest,
} from './manager/decision/index.js';
import type { SessionPermissionManager } from './manager/session-permission-manager.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';
import { agentToolDenyMatches } from '../tools/agent-tool-constraints.js';
import { MCP_CALL_TOOL_NAME } from '../tools/mcp-lazy/constants.js';
import {
  resolveToolName,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
} from '../tools/tool-names.js';
import {
  commandMatchesRule,
  stripSafeWrappers,
} from '../tools/shell-permissions/shellPermissions.js';
import { analyzeShellCommand } from '../tools/shell-permissions/shellCommandAnalysis.js';
import {
  getBashClampCommandSegments,
  initializeShellParsers,
} from '../utils/shell-utils.js';

/** A narrowing wrapper: the parent still decides every call that passes it. （権限を狭めるラッパー。ここを通過した呼び出しは引き続き親がすべて判定する） */
// 【補足】引数:
// - parent: 親セッションの権限マネージャ
// - denies: 禁止ツールのルール一覧（例: 'Write', 'mcp__server__*'）
// - bashCommandClamp: Bash で許可するコマンド形（例: 'Bash(git status)'）。指定時はこれ以外の Bash を拒否する
// 戻り値: parent と同じ型のオブジェクト（Proxy）。制約が何もなければ parent をそのまま返す。
export function constrainAgentPermissions(
  parent: SessionPermissionManager,
  denies: readonly string[],
  bashCommandClamp?: readonly string[],
): SessionPermissionManager {
  if (!denies.length && !bashCommandClamp?.length) return parent;

  // 【補足】制約チェック本体。違反していれば deny の判定結果を返し、問題なければ undefined を返す。
  // 判定は次の順:
  // 1. denies に一致するか（MCP の遅延呼び出しツール経由なら実際の呼び先ツール名でも照合）
  // 2. bashCommandClamp があるのに PowerShell を使おうとしていないか（別インタプリタでの抜け道を塞ぐ）
  // 3. Bash の場合、コマンドを構文解析して各セグメントが clamp のいずれかに一致するか
  const checkConstraint = async (
    request: PermissionRequest,
  ): Promise<PermissionDecision<ToolPermissionReason> | undefined> => {
    let message: string | undefined;
    // 【補足】MCP_CALL_TOOL_NAME は MCP ツールを遅延ロードで呼ぶ汎用ツール。実際の対象ツール名は
    // input.toolName に入っているので、それでも deny ルールと照合する（ラッパー名だけ見ると素通りするため）。
    const lazyTarget = request.input['toolName'];
    const target =
      request.toolName === MCP_CALL_TOOL_NAME && typeof lazyTarget === 'string'
        ? lazyTarget
        : request.toolName;
    if (
      denies.some(
        (rule) =>
          agentToolDenyMatches(rule, request.toolName) ||
          agentToolDenyMatches(rule, target),
      )
    ) {
      message = `Permission to use ${request.toolName} has been denied by this agent's disallowedTools.`;
    } else if (
      bashCommandClamp?.length &&
      resolveToolName(request.toolName) === POWERSHELL_TOOL_NAME
    ) {
      message = `Permission to use PowerShell has been denied by this agent's bashCommandClamp: Bash command restrictions cannot authorize a different interpreter.`;
    } else if (
      bashCommandClamp?.length &&
      resolveToolName(request.toolName) === SHELL_TOOL_NAME
    ) {
      // 【補足】Bash コマンドを tree-sitter 等のパーサーで分解し、パイプや && で連結された各部分
      // （セグメント）がすべて clamp ルールに一致するかを調べる。
      // コマンド置換 $(...) などの入れ子実行や、解析不能な動的構文を含む場合は「検証不能」として拒否する
      // （安全側に倒す設計）。
      const command = request.input['command'];
      await initializeShellParsers();
      const segments =
        typeof command === 'string'
          ? getBashClampCommandSegments(command)
          : null;
      const analysis =
        typeof command === 'string' ? analyzeShellCommand(command) : null;
      const unverifiable =
        !segments?.length ||
        !analysis ||
        analysis.features.hasNestedExecution ||
        analysis.features.hasUnknownDynamicSyntax;
      const spans = unverifiable
        ? []
        : [...new Set([...analysis.topLevelSegments, ...segments])];
      const unmatched = spans.find(
        (span) =>
          !bashCommandClamp.some((rule) => {
            // 【補足】'Bash(git status)' から括弧内の 'git status' を取り出す
            const content = rule.slice(SHELL_TOOL_NAME.length + 1, -1);
            return (
              commandMatchesRule(span, content, false) ||
              commandMatchesRule(stripSafeWrappers(span), content, false)
            );
          }),
      );
      if (unverifiable || unmatched !== undefined) {
        message = `Permission to use Bash has been denied by this agent's bashCommandClamp: ${unverifiable ? 'the command cannot be verified' : `command '${unmatched}' matches none of the clamped forms`}.`;
      }
    }
    if (!message) return undefined;
    // 【補足】ツール判定（toolCheck）段階で deny になったという形の判定結果を組み立てる。
    // 通常の PermissionDecision と同じ形にすることで、呼び出し側は特別扱いせずに拒否メッセージを扱える。
    return {
      kind: 'deny',
      decidedBy: 'toolCheck',
      toolName: request.toolName,
      input: request.input,
      toolUseId: request.toolUseId,
      denialMessage: message,
      reason: { message, attribution: { type: 'other', reason: message } },
      toolCheck: { kind: 'deny' },
      history: [],
      stages: [{ stage: 'toolCheck', verdict: 'deny' }],
    };
  };

  const check: SessionPermissionManager['check'] = async (request, context) => {
    const denied = await checkConstraint(request);
    if (denied) return denied;
    const decision = await parent.check(request, context);
    // Hooks/ask handlers can rewrite input; the approved command must also fit.
    // フックや確認ハンドラーは入力を書き換えられるので、承認後のコマンドも制約に合う必要がある。
    if (decision.kind === 'allow') {
      return (
        (await checkConstraint({ ...request, input: decision.input })) ??
        decision
      );
    }
    return decision;
  };
  // 【補足】JavaScript の Proxy で parent を包み、check と checkWithChecker だけを差し替える。
  // それ以外のプロパティやメソッドは parent のものをそのまま返す（メソッドは this が parent になるよう bind）。
  // Java でいう動的プロキシ（java.lang.reflect.Proxy）に近く、継承せずに一部メソッドだけを横取りできる。
  const constrained = new Proxy(parent, {
    get(target, property) {
      if (property === 'check') return check;
      if (property === 'checkWithChecker') {
        const checkWithChecker: SessionPermissionManager['checkWithChecker'] =
          async (request, checker, override) =>
            (await checkConstraint(request)) ??
            parent.checkWithChecker(request, checker, override);
        return checkWithChecker;
      }
      const value = target[property as keyof SessionPermissionManager];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return constrained;
}
