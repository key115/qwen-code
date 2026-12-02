/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { getToolResponseDisplayText } from '../utils/generateContentResponseUtilities.js';
import type { RecordToolResultOptions } from '../services/chatRecordingService.js';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import type { GoalTurnPermit } from './goal-protocol.js';
import { goalTurnContext } from './goal-turn-context.js';

/** The slice of a tool-call request this reads. （この処理が読み取る、ツール呼び出しの要求の一部分です。） */
export interface GoalToolResultRequest {
  name: string;
  args?: Record<string, unknown>;
  goalContext?: GoalTurnPermit;
}

/**
 * How a finished tool call should be recorded, so its result can become Goal
 * evidence.
 *
 * The evidence catalog derives a record's provenance from the Goal permit
 * stamped on it (`goal-evidence.ts`: no parsed goal context, no provenance,
 * no catalog entry). A tool result recorded without the stamp is therefore
 * invisible to the catalog -- and since `tool_result` is the only provenance
 * that maps to `external_fact`, an unstamped host produces a Goal that can
 * never prove anything about the world: completions citing only the model's
 * own words are refused by the verifier, and the `infeasible` and `external`
 * blockers, which require external evidence, are unreachable.
 *
 * `get_goal` and `update_goal` are stamped as `goal_runtime` instead: they are
 * the Goal's own bookkeeping, and a catalog that cited its own reads as proof
 * would be circular. Scripts and aggregate wrappers are `execution_output`:
 * they can repeat model-authored claims, so only separately recorded original
 * observations attest external facts.
 *
 * Every site that records tool results during a Goal turn routes through
 * here -- the interactive scheduler, both TUI recording paths, headless, and
 * ACP -- so the rule cannot drift between them.
 *
 * 日本語
 * 完了したツール呼び出しを、結果がゴールの証拠になるよう記録する方法です。
 * 証拠カタログはレコードに記録されたゴールの実行許可から出所を求めます。goal-evidence.ts ではゴールのコンテキストを解析できなければ、出所もカタログの項目もありません。その印なしで記録したツール結果はカタログに現れません。`external_fact` に対応する出所は `tool_result` だけなので、その印を付けないホストでは外部の事実を証明できません。モデル自身の言葉だけを参照する完了の提案は検証者が拒否し、外部の証拠が必要な `infeasible` と `external` の阻害要因も判断できません。
 * `get_goal` と `update_goal` には `goal_runtime` の印を付けます。ゴール自身の管理操作なので、カタログが自身の読み取り結果を根拠にすると循環するためです。スクリプトや結果を集約するラッパーは、モデルが書いた主張を繰り返せるため `execution_output` に分類します。外部の事実を証明するのは、別に記録した元の観測だけです。
 * 対話スケジューラー、2つの TUI の記録経路、ヘッドレス、ACP の各経路で、ゴールターン中のツール結果を記録する際はここを通るため、判定規則が食い違いません。
 */
export function goalToolResultProvenance(
  request: GoalToolResultRequest,
  responseParts?: Part[],
): RecordToolResultOptions | undefined {
  const { goalContext } = request;
  if (!goalContext) return undefined;
  const requestName = canonicalToolName(request.name);
  const bridgedName = request.args?.['name'];
  const toolName =
    requestName === ToolNames.TOOL_CALL && typeof bridgedName === 'string'
      ? canonicalToolName(bridgedName)
      : requestName;
  // The bridge resolves target names case-insensitively (tool-call.ts), so a
  // bridged "GET_GOAL" executes as get_goal; the exclusion must classify by
  // the same identity or the Goal's own bookkeeping leaks into the evidence
  // catalog as an ordinary external_fact. GET_GOAL / UPDATE_GOAL are already
  // lowercase.
  //
  // 日本語
  // ブリッジが名前を解決するときは大文字と小文字を区別しません（tool-call.ts）。
  // ブリッジ経由の "GET_GOAL" は get_goal として実行されるので、
  // 除外の判定でも同じ識別を使う必要があります。そうしないと、ゴール自身の管理操作が
  // 通常の external_fact として証拠カタログに入ります。
  // GET_GOAL と UPDATE_GOAL の定数値はすでに小文字です。
  const lowerToolName =
    typeof toolName === 'string' ? toolName.toLowerCase() : toolName;
  if (
    lowerToolName === ToolNames.GET_GOAL ||
    lowerToolName === ToolNames.UPDATE_GOAL ||
    (requestName === ToolNames.TOOL_SEARCH &&
      discoversOnlyGoalTools(responseParts))
  ) {
    return { goalContext: { ...goalContext }, provenance: 'goal_runtime' };
  }
  if (
    lowerToolName === ToolNames.EXEC ||
    lowerToolName === ToolNames.AGENT ||
    lowerToolName === ToolNames.ADVISOR ||
    lowerToolName === ToolNames.WORKFLOW ||
    // The thread tools are gone, but transcripts recorded before their removal
    // still carry thread_read results, and those restate another participant's
    // recorded text -- the wrapper class, not an original observation.
    //
    // 日本語
    // thread ツールは削除済みですが、削除前のトランスクリプトには
    // thread_read の結果が残り、別の参加者の記録済みのテキストを繰り返します。
    // 元の観測ではなくラッパーの分類に該当します。
    lowerToolName === 'thread_read'
  ) {
    return { goalContext: { ...goalContext }, provenance: 'execution_output' };
  }
  return { goalContext: { ...goalContext } };
}

function discoversOnlyGoalTools(responseParts: Part[] | undefined): boolean {
  const output = getToolResponseDisplayText(responseParts);
  // Only the complete schema block and Code Mode call hint are bookkeeping.
  // Missing, unavailable or truncated capabilities remain external facts.
  //
  // 日本語
  // 完全なスキーマブロックと Code Mode の呼び出しのヒントだけが管理用の情報です。
  // 機能の情報が欠落、利用不可、または切り詰められた場合は、引き続き外部の事実として扱います。
  const schemas = output?.match(
    /^<functions>\n([\s\S]+)\n<\/functions>(?:\n\nCall these tools through exec using tools\.<jsName>\(args\) and the required parameters above\.)?$/,
  )?.[1];
  if (!schemas) return false;
  const goalTools = new Set<string>([
    ToolNames.GET_GOAL,
    ToolNames.UPDATE_GOAL,
    ToolNames.PROPOSE_GOAL,
  ]);
  return schemas.split('\n').every((schema) => {
    const match = schema.match(/^<function>(.*)<\/function>$/);
    if (!match) return false;
    try {
      const { name } = JSON.parse(match[1]!) as Record<string, unknown>;
      return typeof name === 'string' && goalTools.has(name);
    } catch {
      return false;
    }
  });
}

/**
 * The same rule for a host that executes tools straight from the model's
 * function calls and so has no `ToolCallRequestInfo` to read a permit from.
 *
 * The permit comes from the ambient Goal turn context, which the host enters
 * around the whole turn -- including the tool calls it issues -- so a result
 * recorded here belongs to the turn that asked for it.
 *
 * 日本語
 * モデルの関数呼び出しから直接ツールを実行し、実行許可を取得する `ToolCallRequestInfo` がないホストでも、同じ規則を適用します。
 * 実行許可は周囲のゴールターンのコンテキストから取得します。ホストはツール呼び出しも含めてターン全体をそのコンテキストで実行するため、ここで記録する結果は要求したターンに属します。
 */
export function ambientGoalToolResultProvenance(
  toolName: string,
  args?: Record<string, unknown>,
  responseParts?: Part[],
): RecordToolResultOptions | undefined {
  const goalContext = goalTurnContext.getStore();
  return goalToolResultProvenance(
    {
      name: toolName,
      ...(args ? { args } : {}),
      ...(goalContext ? { goalContext } : {}),
    },
    responseParts,
  );
}

/**
 * The subtype stamp that marks a nested Code Mode tool result as an original
 * record: the outer `exec` script can discard or rewrite nested output, so
 * these separately recorded results -- not the aggregate `exec` response --
 * are the ones the Goal evidence catalog reads as attested tool facts
 * (`external_fact`). The aggregate is still catalogued, as `execution_output`,
 * which cannot prove them. The replay projections deliberately skip them
 * (`isInternalCodeModeToolResult`): internal calls have no model-emitted
 * function-call partner.
 *
 * Both writer sites own a different carrier for the stamp (the scheduler
 * merges it into `goalToolResultProvenance`'s options, the ACP session spreads
 * it into a queued record), so only the literal and the "nested results are
 * stamped" decision live here.
 *
 * 日本語
 * Code Mode の内部ツールの結果が元のレコードであることを示す、下位分類の印です。外側の `exec` スクリプトは内部の出力を破棄したり書き換えたりできるため、ゴールの証拠カタログは集約済みの `exec` の応答ではなく、別に記録した結果を確認済みの事実（`external_fact`）として読み取ります。集約結果は `execution_output` としてカタログに載せますが、外部の事実の証明にはなりません。内部呼び出しには対応するモデル出力の関数呼び出しがないため、履歴の再生用の変換では意図的に内部結果を省きます（`isInternalCodeModeToolResult`）。
 * スケジューラーは `goalToolResultProvenance` のオプションへ統合し、ACP セッションは待ち行列のレコードへ展開するため、2つの書き込み箇所が印を異なる形で保持します。ここで定義するのはリテラル値と、内部結果に印を付けるという判断だけです。
 */
export function codeModeToolResultStamp() {
  return { subtype: 'code_mode_tool_result' as const };
}
