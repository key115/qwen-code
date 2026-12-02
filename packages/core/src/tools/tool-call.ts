/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AnyDeclarativeTool,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  canonicalToolName,
  resolveRegisteredToolName,
  ToolDisplayNames,
  ToolNames,
} from './tool-names.js';
import {
  deferredDeclarationFingerprint,
  type ToolRegistry,
} from './tool-registry.js';
import {
  getExcludedToolUnavailableMessage,
  getLeaderOnlyToolUnavailableMessage,
  getSubagentPlanToolUnavailableMessage,
  isLeaderOnlyToolUnavailableInSubagent,
  isPlanLifecycleToolUnavailableInSubagent,
  isSubagentLikeExecutionContext,
  isToolExcludedForCurrentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';

// 【補足】このファイルの役割: 遅延ツール（deferred tool）を呼び出すための「橋渡し」ツール
// `tool_call` の定義と、その呼び出し内容を実際のツールへ解決する resolveDeferredToolCall() を提供する。
// 背景: トークン節約のため、一部のツールは最初の関数宣言リストに載せず（shouldDefer）、
// モデルはまず `tool_search`（tool-search.ts）でスキーマを確認し、次に
// `tool_call({ name, arguments })` で間接的に呼び出す。
// - resolveDeferredToolCall は packages/core/src/core/coreToolScheduler.ts と
//   packages/cli/src/acp-integration/session/Session.ts から呼ばれ、包み（envelope）を
//   開いて本来のツールと引数に差し替える。権限確認やフックは差し替え後のツールに対して適用される。
// - ToolCallTool.execute() 自体は直接実行されることを想定しておらず、スケジューラーを
//   通さずに呼ばれた場合はエラーを返す。

// 【補足】tool_call に渡される引数。name は遅延ツール名、arguments はそのツールへの引数。
export interface ToolCallParams {
  name: string;
  arguments: Record<string, unknown>;
}

// 【補足】解決結果のユニオン型。成功時は { tool, arguments }、失敗時は { error, errorType, ... }。
// 呼び出し側は `'error' in resolution` のようなプロパティ存在チェックで分岐する
// （Java の sealed interface + instanceof による分岐に近い）。
export type DeferredToolCallResolution =
  | {
      tool: AnyDeclarativeTool;
      arguments: Record<string, unknown>;
    }
  | {
      error: Error;
      errorType: ToolErrorType;
      /** Validated target identity for per-tool parameter-error accounting. （ツールごとのパラメータエラー集計に使う、検証済みの対象ツール名。） */
      targetName?: string;
    };

export interface DeferredToolCallOptions {
  /** Omission keeps AgentTool excluded in subagent contexts. （省略すると、サブエージェント内では AgentTool が除外されたままになる。） */
  maxSubagentDepth?: number;
}

// 【補足】橋渡しが拒否・キャンセルされたときのエラーメッセージ先頭の目印。
// キャンセル側は cli/src/ui/hooks/useReactToolScheduler.ts や ACP の Session.ts で付与される。
export const DEFERRED_TOOL_CALL_REFUSAL_PREFIX = '[tool_call bridge refused] ';
export const DEFERRED_TOOL_CALL_CANCELLATION_PREFIX =
  '[tool_call bridge cancelled] ';

function bridgeRefusal(message: string): Error {
  return new Error(`${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`);
}

/**
 * Names the target in a validation error its own `build()` raised after
 * tool_call unwrapped it. Unlabelled, "params must have required property
 * 'url'" reads as a fault in tool_call's `{name, arguments}` envelope
 * (#12889). Only relabels a rejection the target already made, so it can never
 * refuse a call the target would accept.
 *
 * 日本語
 * tool_call が包みを開いた後に、対象ツール自身の `build()` が出した検証エラーへ対象ツール名を付ける。
 * 名前が無いと「params must have required property 'url'」は、tool_call の
 * `{name, arguments}` という包みの不備のように読めてしまう（#12889）。
 * 対象ツールがすでに出した拒否のラベルを付け替えるだけなので、対象ツールが受け入れる呼び出しを
 * これが拒否することは決してない。
 */
export function describeBridgedArgumentError(
  targetName: string,
  message: string,
): string {
  return `Deferred tool "${targetName}" (called through ${ToolNames.TOOL_CALL}) rejected the arguments: ${message.replace(/\.$/, '')}. Pass arguments matching the schema returned by ${ToolNames.TOOL_SEARCH} for "${targetName}".`;
}

// 【補足】tool_call の包み（envelope = { name, arguments }）を検証し、実行すべき本来のツールと
// 引数に解決する。拒否理由ごとに順番にチェックし、最初に引っかかったところでエラーを返す:
// 1. tool_call 自体がレジストリから取得できるか（遅延構築を ensureTool で行う）
// 2. 包みの形式が正しいか（bridge.build で JSON Schema 検証）
// 3. 名前を正式名へ解決（旧名 → 大文字小文字違い）。複数候補なら曖昧として拒否
// 4. tool_call / tool_search 自身を呼ぼうとしていないか
// 5. 対象ツールが登録済みか
// 6. サブエージェント／チームメンバーで使えないツールではないか（ポリシーによる拒否）
// 7. 対象が本当に「遅延かつ隠れている」ツールか（見えているなら直接呼ぶべき）
// 8. 宣言の可否ゲート、tool_search が登録されているか
// 9. 現在のコンテキストで tool_search によるスキーマ確認（review）済みで、その後変更されていないか
// すべて通れば引数を structuredClone（深いコピー）して返す。
export async function resolveDeferredToolCall(
  registry: ToolRegistry,
  envelope: Record<string, unknown>,
  options?: DeferredToolCallOptions,
): Promise<DeferredToolCallResolution> {
  let bridge: AnyDeclarativeTool | undefined;
  try {
    bridge = await registry.ensureTool(ToolNames.TOOL_CALL);
  } catch (error) {
    return {
      error: bridgeRefusal(
        `tool_call could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  if (!bridge) {
    return {
      error: bridgeRefusal('tool_call is not registered in this session.'),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }

  let invocation: ToolInvocation<ToolCallParams, ToolResult>;
  try {
    invocation = bridge.build(envelope) as ToolInvocation<
      ToolCallParams,
      ToolResult
    >;
  } catch (error) {
    return {
      error: bridgeRefusal(
        error instanceof Error ? error.message : String(error),
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
    };
  }

  let targetName = canonicalToolName(invocation.params.name);
  // Same resolution as tool_search's select: mode, so the tool invoked is
  // the tool whose schema was reviewed.
  // tool_search の select: モードと同じ解決方法を使うことで、呼び出されるツールが
  // スキーマを確認したツールと一致するようにする。
  const resolved = resolveRegisteredToolName(
    targetName,
    registry.getAllToolNames?.() ?? [],
  );
  if (Array.isArray(resolved)) {
    return {
      error: bridgeRefusal(
        `"${invocation.params.name}" matches more than one registered tool by case (${resolved.join(', ')}). Call tool_call with the exact name.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
    };
  }
  if (resolved !== undefined) {
    targetName = resolved;
  }
  if (
    targetName === ToolNames.TOOL_CALL ||
    targetName === ToolNames.TOOL_SEARCH
  ) {
    return {
      error: bridgeRefusal(
        `tool_call cannot invoke bridge tool "${targetName}".`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName,
    };
  }

  let target: AnyDeclarativeTool | undefined;
  try {
    target = await registry.ensureTool(targetName);
  } catch (error) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${invocation.params.name}" could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  if (!target) {
    // The remedy must not advertise a bridge half that is not registered in
    // this session (a `tool_search` deny rule or `--exclude-tools tool_search`
    // leaves tool_call as the only half).
    // 対処方法の案内では、このセッションで登録されていない橋渡しの片割れを勧めてはいけない
    // （`tool_search` の拒否ルールや `--exclude-tools tool_search` があると tool_call だけが残る）。
    const remedy = registry.getTool(ToolNames.TOOL_SEARCH)
      ? ' Run tool_search again to inspect the available tools.'
      : ' No deferred-tool discovery is available in this session.';
    return {
      error: bridgeRefusal(
        `Deferred tool "${invocation.params.name}" is not registered in this session.${remedy}`,
      ),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    };
  }
  // Policy denials precede the hidden-tool gate because excluded control
  // tools are often non-deferred and need their specific denial messages.
  // ポリシーによる拒否は「隠れたツールか」のゲートより先に判定する。除外される制御用ツールは
  // 遅延ツールでないことが多く、それぞれ専用の拒否メッセージが必要なため。
  if (isPlanLifecycleToolUnavailableInSubagent(target.name)) {
    return {
      error: bridgeRefusal(getSubagentPlanToolUnavailableMessage(target.name)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  if (isLeaderOnlyToolUnavailableInSubagent(target.name)) {
    return {
      error: bridgeRefusal(getLeaderOnlyToolUnavailableMessage(target.name)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  // Reuse prepareTools's exclusion predicate so hidden invocation cannot
  // bypass the subagent/teammate declaration policy.
  // prepareTools と同じ除外判定を再利用し、隠れた経路の呼び出しで
  // サブエージェント／チームメンバーの宣言ポリシーを迂回できないようにする。
  if (
    isSubagentLikeExecutionContext() &&
    isToolExcludedForCurrentContext(target.name, options?.maxSubagentDepth)
  ) {
    return {
      error: bridgeRefusal(getExcludedToolUnavailableMessage(target.name)),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }

  if (!registry.isDeferredAndHidden(target.name)) {
    return {
      error: bridgeRefusal(
        `Tool "${target.name}" is already visible to the model or is not deferred. Call it directly instead of using tool_call.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }
  // Invocation must honor the same capability gate as declaration and
  // discovery. Test registries without the optional gate remain valid.
  // 呼び出しも、宣言や発見と同じ能力ゲート（capability gate）に従わなければならない。
  // この任意のゲートを持たないテスト用レジストリはそのまま有効とする。
  // 【補足】`isToolDeclared?.(...)` はオプショナルチェーンによるメソッド呼び出しで、
  // メソッドが未定義なら undefined になる。`=== false` と明示比較して、未定義の場合は通す。
  if (registry.isToolDeclared?.(target.name) === false) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" is not declared in this session, so it cannot be invoked via tool_call.`,
      ),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }
  // The bridge has two halves: discovery (tool_search) and invocation
  // (tool_call). When tool_search is unregistered the hidden target cannot
  // be reviewed, and client.ts already reports such tools as unreachable for
  // the session — resolution must agree instead of invoking by name.
  // 橋渡しには発見（tool_search）と呼び出し（tool_call）の 2 つの片割れがある。tool_search が
  // 未登録だと隠れた対象ツールのスキーマを確認できず、client.ts はすでにそのようなツールを
  // このセッションでは到達不能と報告している — 名前だけで呼び出すのではなく、解決結果もそれに合わせる。
  if (!registry.getTool(ToolNames.TOOL_SEARCH)) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" is unreachable in this session: tool_search is not registered, so the ToolSearch + ToolCall bridge is incomplete and deferred tools cannot be invoked via tool_call.`,
      ),
      errorType: ToolErrorType.EXECUTION_DENIED,
    };
  }

  // The arguments must be written against a schema the model currently has.
  // A review is recorded when tool_search returns the schema and rebuilt
  // from surviving results after history replacement, so a tool
  // never reviewed here, or whose review left context with a compaction,
  // clear or rewind, is refused rather than run by name (#12569). A registry
  // that does not define the lookup at all is deliberately not gated: both
  // production callers (coreToolScheduler, the ACP Session) pass a
  // ToolRegistry, which always defines it, so only partial test registries
  // reach that branch.
  //
  // 日本語
  // 引数は、モデルが現在持っているスキーマに沿って書かれていなければならない。スキーマ確認
  // （review）は tool_search がスキーマを返したときに記録され、履歴が置き換えられた後は
  // 残っている結果から再構築される。そのため、ここで一度も確認されていないツールや、圧縮
  // （compaction）・クリア・巻き戻し（rewind）で確認結果がコンテキストから消えたツールは、
  // 名前だけで実行されずに拒否される（#12569）。参照メソッドをまったく定義していないレジストリは
  // 意図的にゲートしない: 本番の呼び出し側（coreToolScheduler、ACP の Session）はどちらも
  // 必ずそれを定義している ToolRegistry を渡すので、その分岐に来るのは部分的なテスト用レジストリだけ。
  const reviewed = registry.getReviewedDeclaration?.(target.name);
  if (
    typeof registry.getReviewedDeclaration === 'function' &&
    reviewed === undefined
  ) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" has no verified schema review in the current context. Run tool_search with select:${target.name} and call it with the returned schema.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }
  // A hidden tool whose declaration or MCP server changed since tool_search
  // returned it would run arguments written against a schema the model no
  // longer has, possibly on a replacement server.
  // tool_search が返した後に宣言や MCP サーバーが変わった隠れたツールは、モデルがもう持っていない
  // スキーマに沿って書かれた引数で、場合によっては置き換わったサーバー上で実行されてしまう。
  // 【補足】そのため確認時に記録した指紋（fingerprint）と現在の宣言の指紋を比較する
  // （deferredDeclarationFingerprint は tool-registry.ts で定義）。
  if (
    reviewed !== undefined &&
    reviewed !== deferredDeclarationFingerprint(target)
  ) {
    return {
      error: bridgeRefusal(
        `Deferred tool "${target.name}" changed since tool_search last returned it. Run tool_search with select:${target.name} and call it with the current schema.`,
      ),
      errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      targetName: target.name,
    };
  }

  return {
    tool: target,
    arguments: structuredClone(invocation.params.arguments),
  };
}

// 【補足】tool_call の実行オブジェクト。本来はスケジューラーが resolveDeferredToolCall で
// 対象ツールに差し替えるため、ここの execute() が呼ばれるのは経路を誤った場合だけで、
// 常にエラー結果を返す（権限・フック・承認を素通りさせないための安全弁）。
class ToolCallInvocation extends BaseToolInvocation<
  ToolCallParams,
  ToolResult
> {
  getDescription(): string {
    return this.params.name;
  }

  execute(_signal: AbortSignal): Promise<ToolResult> {
    const message =
      'tool_call must be dispatched through the tool scheduler so the underlying tool keeps its permissions, hooks, and approvals.';
    return Promise.resolve({
      llmContent: `Error: ${message}`,
      returnDisplay: message,
      error: { message, type: ToolErrorType.EXECUTION_FAILED },
    });
  }
}

// 【補足】`tool_call` ツール本体の宣言。モデルに見せる名前・説明・パラメータの JSON Schema を持つ。
// コンストラクター末尾の true/false 群は BaseDeclarativeTool（tools.ts）の
// isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=false, alwaysLoad=true に対応し、
// 最後の文字列は tool_search のキーワード検索用ヒント（searchHint）。
// alwaysLoad=true なので、遅延が既定の状況でも tool_call は常に宣言リストに含まれる。
export class ToolCallTool extends BaseDeclarativeTool<
  ToolCallParams,
  ToolResult
> {
  static readonly Name = ToolNames.TOOL_CALL;

  constructor(private readonly registry?: ToolRegistry) {
    super(
      ToolCallTool.Name,
      ToolDisplayNames.TOOL_CALL,
      'Invokes a deferred tool after its schema has been reviewed with tool_search. Pass the exact deferred tool name and arguments matching the reviewed schema. Permissions, hooks, and approvals apply to the underlying tool.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Exact deferred tool name returned by tool_search.',
            minLength: 1,
          },
          arguments: {
            type: 'object',
            description:
              'Arguments matching the deferred tool schema returned by tool_search.',
          },
        },
        required: ['name', 'arguments'],
        additionalProperties: false,
      },
      true,
      false,
      false,
      true,
      'deferred bridge invoke execute',
    );
  }

  override toAutoClassifierInput(
    params: ToolCallParams,
  ): Record<string, unknown> {
    // History parts are unvalidated: a malformed bridged entry may carry a
    // non-string name. Dereferencing it would throw, and the caller's catch
    // falls back to the raw envelope — leaking unredacted arguments into the
    // classifier prompt. Coerce first and fail closed on the name alone.
    //
    // 日本語
    // 履歴中の Part は未検証なので、不正な形の橋渡しエントリーが文字列でない name を持つことがある。
    // それを参照すると例外になり、呼び出し側の catch が生の包みにフォールバックしてしまう —
    // 秘匿化されていない引数が分類器（classifier）のプロンプトへ漏れる。そこで先に型を強制変換し、
    // 名前だけを返す安全側（fail closed）に倒す。
    // 【補足】toAutoClassifierInput は、AUTO 権限モードの分類器（permissions/ 配下）に渡す
    // 「ツール呼び出しの要約」を作るメソッド。tool_call の場合は包みを開いて対象ツール側の
    // 射影（projection）に委ねる。
    const rawName = typeof params.name === 'string' ? params.name : '';
    const targetName = canonicalToolName(rawName);
    if (rawName === '') {
      return { name: targetName };
    }
    let target = this.registry?.getTool(targetName);

    // Keep classifier projection aligned with deferred-call resolution. A
    // name that matches several tools by case is refused there, so it
    // resolves to no target here and projects name-only.
    // 分類器向けの射影を遅延呼び出しの解決と揃える。大文字小文字の違いで複数ツールに一致する
    // 名前は解決側で拒否されるので、ここでも対象なしとして名前だけを射影する。
    if (!target && this.registry) {
      const resolved = resolveRegisteredToolName(
        targetName,
        this.registry.getAllToolNames?.() ?? [],
      );
      if (typeof resolved === 'string') {
        target = this.registry.getTool(resolved);
      }
    }

    // Never expose the raw bridge envelope when the target is unavailable:
    // it may contain secrets that only the target's projection knows how to
    // redact. The target identity still preserves the prior-action chain.
    // 対象が利用できないときは、生の包みを決して公開しない: 対象ツールの射影だけが秘匿化方法を
    // 知っている秘密情報を含む可能性があるため。対象の名前だけでも、過去の操作の連なりは保たれる。
    if (!target) {
      return { name: targetName };
    }

    // A nested tool_call envelope resolves back to this wrapper (the
    // case-insensitive lookup above admits case variants too), and
    // unwrapping it would recurse without a depth bound.
    // resolveDeferredToolCall refuses to execute that nesting and the
    // sibling fallback in classifier-transcript.ts stops at one bridge
    // layer, so the projection must agree: name-only, under the resolved
    // registered name.
    //
    // 日本語
    // 入れ子の tool_call の包みはこのラッパー自身に解決され（上の大文字小文字を無視した検索は
    // 大文字小文字違いも受け入れる）、それを開くと深さの上限なしに再帰してしまう。
    // resolveDeferredToolCall はその入れ子の実行を拒否し、classifier-transcript.ts の兄弟側の
    // フォールバックも橋渡し 1 層で止まるので、射影もそれに合わせる: 解決済みの登録名で、名前だけ。
    if (target.name === ToolNames.TOOL_CALL) {
      return { name: target.name };
    }

    try {
      // 【補足】射影結果の意味（tools.ts の toAutoClassifierInput の規約）: '' は
      // 「セキュリティ上の関連なし（名前だけ記録）」、undefined は「生の引数にフォールバック」、
      // それ以外は射影済みの値。
      const projected = target.toAutoClassifierInput(
        structuredClone(params.arguments) as never,
      );
      if (projected === '') {
        return { name: target.name };
      }
      if (projected === undefined) {
        return {
          name: target.name,
          arguments: structuredClone(params.arguments),
        };
      }
      return { name: target.name, arguments: projected };
    } catch {
      // Projection errors must fail closed rather than leaking unprojected
      // arguments into the AUTO classifier transcript.
      // 射影でエラーが起きたら、射影していない引数を AUTO 分類器のトランスクリプトに漏らすのではなく、
      // 安全側（fail closed）に倒す。
      return { name: target.name };
    }
  }

  protected createInvocation(
    params: ToolCallParams,
  ): ToolInvocation<ToolCallParams, ToolResult> {
    return new ToolCallInvocation(params);
  }
}
