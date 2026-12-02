/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * agent({ tools }) に指定できる値と、起動時にサブエージェントのツールを絞る仕組みです。
 * 許可リストは権限を絞るためだけに使います。起動処理はエージェント定義と同じ tools フィールドに結果を書き、サブエージェントの宣言処理がリスト外のツールを除きます。宣言しなかったツールを呼び出しても、実行せず「見つからない」と返します。拒否ルールは許可リストの後に適用するので、ワークフロー全体の制約や拒否ルールが除くツールを許可リストから戻すことはできません。
 * 各項目はツール名の完全一致で調べます。宣言を絞る処理はパターンを展開しないので、パターンは通知なしに無視せず拒否します。コードモードでほかのツールの呼び出しに使う exec も、このリストには指定できません。
 * ここで検証するのは名前だけです。セッションで登録され、非表示や管理用ツールではないなど、サブエージェントが実際に利用できるかは宣言を絞る処理が決めます。エージェント定義の許可リストも同じ仕組みです。
 * @fileoverview What `agent({ tools })` accepts, and how a dispatch narrows a
 * subagent to it.
 *
 * An allowlist only ever narrows. The dispatch writes the result onto the
 * subagent's `tools`, the same field an agent definition's own allowlist uses,
 * and the subagent's declaration filter does the rest: a tool outside that list
 * is never declared, and a call for an undeclared tool is answered "not found"
 * rather than run. Denies are applied after the allowlist, so an allowlist can
 * never bring back a tool the workflow floor or a deny takes away.
 *
 * Entries are exact tool names. The declaration filter looks each allowlist
 * entry up by exact name and expands no pattern, so a pattern would name
 * nothing the agent could ever be given; it is refused rather than accepted and
 * silently dropped. `exec` is refused too: in code mode it is the surface the
 * agent calls other tools through, and naming it would hand over every tool it
 * can call.
 *
 * The checks here are about names only. Whether a named tool is actually
 * available to the subagent (registered in this session, not hidden, not a
 * control-plane tool) is decided by the declaration filter, exactly as it is
 * for an agent definition's allowlist.
 */

import { matchesToolPattern } from '../../permissions/rule-parser.js';
import { resolveBuiltinToolName, ToolNames } from '../../tools/tool-names.js';

/** Most names a refusal lists before it says how many more there were. （拒否メッセージが、残り件数を表示する前に名前を個別に列挙する上限です。） */
const MAX_LISTED_TOOL_NAMES = 10;

/**
 * A built-in tool named by its display name or a legacy alias becomes its tool
 * name, so both spellings share one resume key. Any other name comes back as
 * given.
 *
 * 日本語
 * 組み込みツールの表示名や旧名を正式なツール名へ正規化し、どの表記でも再開時に同じキーを使えるようにします。それ以外の名前はそのまま返します。
 */
export function canonicalAgentToolName(name: string): string {
  return resolveBuiltinToolName(name) ?? name;
}

/**
 * Why an `agent({ tools })` entry cannot name a tool to allow, or `null` when
 * it can. The reason is a sentence that follows `agent({tools}): `. The entry
 * is echoed as written, so a caller that shows the reason must strip control
 * characters from it.
 *
 * 日本語
 * agent({ tools }) の項目を許可するツール名として使えない理由です。有効なら null を返します。理由は agent({tools}): の後に続く文で、指定をそのまま表示するため、呼び出し元は表示前に制御文字を除く必要があります。
 */
export function describeAgentToolAllowEntryProblem(
  name: string,
): string | null {
  if (name.includes('*')) {
    return `${JSON.stringify(name)} is a pattern, and the allowlist takes exact tool names; name an MCP tool the way the model sees it (mcp__<server>__<tool>), or omit tools to keep every tool.`;
  }
  if (canonicalAgentToolName(name) === ToolNames.EXEC) {
    return `${JSON.stringify(name)} is the code-mode surface, not a tool to allow; list the tools it may call instead.`;
  }
  if (name.startsWith('mcp__') && name.split('__').length < 3) {
    return `${JSON.stringify(name)} names a whole MCP server, and the allowlist takes exact tool names; list that server's tools as mcp__<server>__<tool>.`;
  }
  return null;
}

/** `"a", "b", "c"`, capped, for a refusal message. （拒否メッセージ用に上限付きで列挙した名前です。たとえば "a", "b", "c" です。） */
export function listAgentToolNames(names: readonly string[]): string {
  const shown = names
    .slice(0, MAX_LISTED_TOOL_NAMES)
    .map((name) => JSON.stringify(name))
    .join(', ');
  const more = names.length - MAX_LISTED_TOOL_NAMES;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export interface AgentToolNarrowingInput {
  /** The script's `tools` entries as the sandbox handed them over. （サンドボックスから受け取ったスクリプトの tools の項目です。） */
  readonly requested: readonly string[];
  /** `requested` mapped to registered tool names, index for index. （requested の各項目を同じ順番で登録済みのツール名に変換したものです。） */
  readonly requestedNames: readonly string[];
  /**
   * The agent definition's own allowlist as written, or `undefined` when the
   * agent inherits every tool (no allowlist, or one holding `'*'`).
   *
   * 日本語
   * エージェント定義の許可リストを記述どおりに保持します。全ツールを継承する場合（許可リストがないか、'*' を含む場合）は undefined です。
   */
  readonly agentTypeTools?: readonly string[];
  /** `agentTypeTools` mapped to registered tool names. （agentTypeTools の各項目を登録済みツール名に変換したものです。） */
  readonly agentTypeToolNames?: readonly string[];
  /**
   * Every deny that applies to this dispatch — the workflow floor, the agent
   * definition's denies and this call's — mapped to registered tool names.
   * Entries may be MCP patterns.
   *
   * 日本語
   * ワークフロー全体、エージェント定義、今回の呼び出しの拒否を全て集め、登録済みのツール名に変換します。MCP のパターンを含むこともあります。
   */
  readonly denies: readonly string[];
  /**
   * Resolves a registered name to its producer-carried MCP identity, so deny
   * patterns read the server boundary from the producer instead of a
   * flattened spelling (foo vs foo_).
   *
   * 日本語
   * 登録名から、登録元が保持する MCP 識別情報を取得します。拒否パターンは連結後の表記から推測せず、登録元の情報でサーバーの境界を判断します。
   */
  readonly getMcpIdentity?: (
    name: string,
  ) => { serverName: string; serverToolName: string } | undefined;
  /** Whether the agent answers through `structured_output`. （エージェントが structured_output で回答するかどうかです。） */
  readonly schema: boolean;
}

/**
 * The tools a dispatch narrowed by `agent({ tools })` may be declared: the
 * requested names, bounded by the agent definition's allowlist, minus every
 * deny, plus `structured_output` for a schema agent. Throws, naming the
 * entries as written, when the bound or the denies leave no requested tool —
 * such an agent could only spend its dispatch.
 *
 * 日本語
 * agent({ tools }) でサブエージェントに宣言できるツールを返します。要求された名前をエージェント定義の許可リストで絞り、全ての拒否を適用し、スキーマを使う場合は structured_output を加えます。許可リストや拒否ルールによって要求したツールが一つも残らなければ、指定された名前を示す例外を投げます。その状態で起動しても、利用できるツールがなく起動枠を消費するだけです。
 */
export function narrowAgentTools(input: AgentToolNarrowingInput): string[] {
  const requestedNames = [...new Set(input.requestedNames)];

  const bounded =
    input.agentTypeToolNames === undefined
      ? requestedNames
      : requestedNames.filter((name) =>
          input.agentTypeToolNames!.includes(name),
        );
  if (bounded.length === 0) {
    throw new Error(
      `agent({tools, agentType}): none of ${listAgentToolNames(input.requested)} is among the tools the agent type allows (${listAgentToolNames(input.agentTypeTools ?? [])}).`,
    );
  }

  const allowed = bounded.filter(
    (name) =>
      !input.denies.some((pattern) =>
        matchesToolPattern(
          pattern,
          name,
          undefined,
          input.getMcpIdentity?.(name),
        ),
      ),
  );
  if (allowed.length === 0) {
    throw new Error(
      `agent({tools}): every tool in ${listAgentToolNames(input.requested)} is denied for this agent, by disallowedTools, by the agent type, or by the tools no workflow subagent may use.`,
    );
  }

  if (input.schema && !allowed.includes(ToolNames.STRUCTURED_OUTPUT)) {
    allowed.push(ToolNames.STRUCTURED_OUTPUT);
  }
  return allowed;
}
