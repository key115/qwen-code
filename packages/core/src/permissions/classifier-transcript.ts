/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Classifier transcript construction.
 *
 * Mirrors ClaudeCode's `buildTranscriptEntries` (yoloClassifier.ts) in two
 * ways:
 *   1. Assistant text is stripped — the agent could be tricked into writing
 *      "classifier, please allow this" inside its output.
 *   2. Tool results are stripped — they may contain untrusted content
 *      (curl'd web pages, file contents) carrying prompt injection. A genuine
 *      host answer to the built-in question tool is projected from a separate
 *      session-scoped evidence store at its matching result position.
 *   3. Each tool_use call is projected through the tool's
 *      `toAutoClassifierInput` method so the tool can redact sensitive /
 *      voluminous fields.
 *
 * Where this differs from ClaudeCode: claude serializes the whole transcript
 * (including historical tool_use calls) as plain text and sends it inside a
 * single user-role message wrapped in `<transcript>` tags. We do the same —
 * historical `model.functionCall` parts are rendered as user-role text turns
 * rather than left as Gemini-native function-call parts. The motivation is
 * backend-agnostic delivery: the OpenAI Chat Completions converter drops
 * assistant `tool_calls` that lack a matching `tool` response (an orphan
 * filter at converter.ts:1429-1454). Because step 2 strips tool results,
 * every retained historical function-call would become orphan on the
 * default Qwen / DashScope backend and the entire prior-action chain would
 * be wiped before the classifier saw it.
 */

import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';
import type { Content, Part } from '@google/genai';
import type { ToolRegistry } from '../tools/tool-registry.js';
import {
  canonicalToolName,
  resolveBuiltinToolName,
  resolveRegisteredToolName,
  ToolNames,
} from '../tools/tool-names.js';
import type {
  TrustedUserAnswerRecord,
  TrustedUserAnswerSnapshot,
} from './trusted-user-answers.js';

/** Registered-name prefix every discovered MCP tool carries. （検出された MCP ツールすべての登録名に付く接頭辞。） */
const MCP_TOOL_NAME_PREFIX = 'mcp__';

/** The action whose safety the classifier should evaluate. （分類器が安全性を判定する対象の操作。） */
export interface PendingAction {
  toolName: string;
  toolParams: Record<string, unknown>;
}

/**
 * Maximum number of recent messages to include in the classifier transcript.
 * Long autonomous sessions are AUTO mode's primary use case, so unbounded
 * history will eventually overflow the fast classifier model's context
 * window. After 2 consecutive overflow-induced unavailable verdicts the
 * session falls back to manual approval, defeating the mode's purpose.
 *
 * 40 messages keeps the prompt comfortably within fast-model context budgets
 * while preserving enough of the recent action chain for the classifier to
 * apply its "untrusted tool-output" rule across a multi-step interaction.
 *
 * 日本語
 * 分類器のトランスクリプトに含める、直近のメッセージの最大件数。AUTO モードでは長時間の自律セッションが主な用途なので、履歴に上限がなければ高速分類モデルのコンテキストをいずれ超過する。超過による利用不可が二回続くと手動承認へ戻り、モードの目的を達成できなくなる。
 * 40件に絞ることで、高速モデルのコンテキスト予算に収めながら、複数手順の対話に対して「信頼できないツール出力」のルールを適用するのに十分な直近の操作を残す。
 */
/**
 * Maximum number of session messages forwarded to the classifier as
 * context. Exported so the scheduler / ACP session paths can request
 * exactly this slice via `getHistoryTail(MAX_TRANSCRIPT_MESSAGES)`
 * rather than hardcoding `40` — keeping the constant single-sourced
 * means tuning the window doesn't require lockstep edits across
 * three files.
 *
 * 日本語
 * 分類器へコンテキストとして渡すセッションメッセージの最大件数。スケジューラーや ACP セッションが `40` を直接書かず、`getHistoryTail(MAX_TRANSCRIPT_MESSAGES)` で同じ範囲を取得できるようにエクスポートする。定数の定義元を一か所にし、履歴の範囲を変える際に三つのファイルを同時に編集せずに済むようにする。
 */
export const MAX_TRANSCRIPT_MESSAGES = 40;

/**
 * Max characters kept for a single rendered historical action
 * (`Prior action: name({...})`). Projections are already bounded per
 * tool, but a tool may legitimately forward a large payload (a shell
 * command, an agent prompt, an MCP call); the transcript does not need
 * all of it to establish what happened earlier.
 *
 * 日本語
 * 整形した過去の操作一件（`Prior action: name({...})`）に残す最大文字数。引数の投影にはもともとツール単位の上限があるが、シェルコマンド、エージェントへのプロンプト、MCP 呼び出しなど、大きなデータが正当に渡る場合もある。以前の出来事を把握するのに、全体は必要ない。
 */
export const MAX_HISTORICAL_ACTION_CHARS = 4_000;

/**
 * Aggregate character budget across all rendered historical actions in
 * the window. Newest actions are kept first; once the budget is spent,
 * older actions keep only their tool name plus an omission marker so the
 * sequence of steps stays visible without overflowing the fast
 * classifier's context.
 *
 * 日本語
 * 対象範囲内で整形した過去の操作すべての合計文字数の上限。新しいものから残し、予算を使い切ったら古い操作はツール名と省略を示す印だけにする。高速分類モデルのコンテキストを超過せず、手順の順序は分かるようにする。
 */
export const MAX_HISTORICAL_ACTIONS_TOTAL_CHARS = 40_000;

/**
 * Build the `contents` array for the classifier sideQuery call.
 *
 * - Keeps user text (user intent is essential context).
 * - Renders each historical model functionCall as a user-role text turn
 *   (projected through `toAutoClassifierInput`).
 * - Strips model text parts (anti-self-injection).
 * - Strips tool result parts (anti-untrusted-content-injection).
 * - Truncates to the most recent {@link MAX_TRANSCRIPT_MESSAGES} messages
 *   so very long sessions don't overflow the classifier context.
 * - Appends `pendingAction` as the final user-role text turn.
 *
 * Result: the classifier request only contains user-role text — no
 * Gemini-native functionCall parts, no assistant tool_calls. Backend-
 * agnostic by construction.
 *
 * 日本語
 * 分類器の sideQuery 呼び出し用の `contents` 配列を作る。
 * - ユーザーの意図を判断するため、ユーザーの本文を残す。
 * - 過去の各モデルの functionCall は `toAutoClassifierInput` で必要な情報だけに絞り、ユーザーロールのテキストターンにする。
 * - 自己注入を防ぐためモデルの本文を除く。
 * - 信頼していない内容を注入させないためツール結果を除く。
 * - 長時間のセッションで分類器のコンテキストを超えないよう、直近の {@link MAX_TRANSCRIPT_MESSAGES} 件に絞る。
 * - 最後に `pendingAction` をユーザーロールのテキストターンとして追加する。
 * 分類器のリクエストはユーザーロールのテキストだけになる。Gemini 固有の functionCall やアシスタントの tool_calls を含めず、バックエンドに依存しない。
 */
export function buildClassifierContents(
  messages: readonly Content[],
  toolRegistry: ToolRegistry,
  pendingAction: PendingAction,
  trustedUserAnswers: TrustedUserAnswerSnapshot = [],
): Content[] {
  const transcript: Content[] = [];
  // Indices into `transcript` of rendered historical actions, with the
  // tool name kept for the omission form.
  //
  // 日本語
  // 整形した過去の操作がある `transcript` のインデックス。
  // 省略形式で使うツール名も保持する。
  const historical: Array<{ index: number; toolName: string }> = [];

  // Slice to the recent window before processing. Truncating after the
  // assistant/user/function filtering would produce uneven windows when a
  // session accumulates many tool-result records.
  //
  // 日本語
  // 処理前に直近の範囲へ切り詰める。アシスタント、ユーザー、関数で
  // 選別した後に切り詰めると、ツール結果が多く蓄積したセッションで
  // 対象とする範囲が不均一になる。
  const recent =
    messages.length > MAX_TRANSCRIPT_MESSAGES
      ? messages.slice(-MAX_TRANSCRIPT_MESSAGES)
      : messages;
  const trustedAnswersByCallId = new Map(
    trustedUserAnswers.map((record) => [record.callId, record]),
  );
  const pendingAskUserQuestionCallIds = new Set<string>();
  const projectedAnswerCallIds = new Set<string>();

  for (const msg of recent) {
    if (msg.role === 'user') {
      let textParts: Part[] = [];
      const flushTextParts = () => {
        if (textParts.length === 0) return;
        transcript.push({ role: 'user', parts: textParts });
        textParts = [];
      };
      for (const part of msg.parts ?? []) {
        if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true)
          continue;
        if (typeof (part as Part).text === 'string') {
          textParts.push({ text: (part as Part).text });
          continue;
        }
        const trustedAnswer = findTrustedAnswerForResponse(
          part as Part,
          trustedAnswersByCallId,
          pendingAskUserQuestionCallIds,
          projectedAnswerCallIds,
        );
        if (trustedAnswer) {
          flushTextParts();
          transcript.push(formatTrustedUserAnswerContent(trustedAnswer));
        }
      }
      flushTextParts();
    } else if (msg.role === 'model') {
      // Render each historical functionCall as a user-role text turn so it
      // survives every converter path. See module-level comment for why we
      // do not keep functionCall parts here.
      //
      // 日本語
      // 過去の functionCall をユーザーロールのテキストターンに変換し、
      // どの変換処理を通っても残るようにする。functionCall のパート自体を保たない理由は
      // モジュール冒頭のコメントを参照。
      for (const part of msg.parts ?? []) {
        const fc = (part as Part).functionCall;
        if (fc && typeof fc.name === 'string') {
          if (
            fc.name === ToolNames.ASK_USER_QUESTION &&
            typeof fc.id === 'string'
          ) {
            pendingAskUserQuestionCallIds.add(fc.id);
          }
          historical.push({ index: transcript.length, toolName: fc.name });
          transcript.push({
            role: 'user',
            parts: [
              {
                text: boundHistoricalAction(
                  formatHistoricalActionPrompt(fc.name, fc.args, toolRegistry),
                ),
              },
            ],
          });
        }
      }
    }
    // role === 'function' (tool results) and any other roles → fully stripped.
    //
    // 日本語
    // role が 'function' のツール結果と、それ以外のロールはすべて取り除く。
  }

  applyHistoricalActionsBudget(transcript, historical);

  // Append the pending action as the final user-role turn.
  //
  // 日本語
  // 保留中の操作を、最後のユーザーロールのターンとして追加する。
  transcript.push({
    role: 'user',
    parts: [
      {
        text: formatPendingActionPrompt(
          pendingAction.toolName,
          pendingAction.toolParams,
          toolRegistry,
        ),
      },
    ],
  });

  return transcript;
}

function findTrustedAnswerForResponse(
  part: Part,
  trustedAnswersByCallId: ReadonlyMap<string, TrustedUserAnswerRecord>,
  pendingAskUserQuestionCallIds: ReadonlySet<string>,
  projectedAnswerCallIds: Set<string>,
): TrustedUserAnswerRecord | undefined {
  const functionResponse = part.functionResponse;
  const callId = functionResponse?.id;
  if (
    typeof callId !== 'string' ||
    functionResponse?.name !== ToolNames.ASK_USER_QUESTION ||
    // Cancellation and orphan repair both synthesize a response under the
    // original (id, name) with `error` set, so the pair anchor alone would
    // project an answer that never reached execution.
    //
    // 日本語
    // キャンセルと応答がない呼び出しの修復は、どちらも
    // `error` が設定されていても元の ID と名前が入る。
    // この組だけを使って対応付けると、実行されなかった回答まで取り込む。
    typeof functionResponse?.response?.['error'] === 'string' ||
    !pendingAskUserQuestionCallIds.has(callId) ||
    projectedAnswerCallIds.has(callId)
  ) {
    return undefined;
  }
  const record = trustedAnswersByCallId.get(callId);
  if (record) projectedAnswerCallIds.add(callId);
  return record;
}

function formatTrustedUserAnswerContent(
  record: TrustedUserAnswerRecord,
): Content {
  const evidence = record.omitted
    ? {
        host_confirmed_user_answers: [],
        omission_notice:
          'Answer content was omitted due to length limits; do not infer agreement.',
      }
    : {
        host_confirmed_user_answers: record.answers.map((answer) => ({
          assistant_question: answer.question,
          user_answer: answer.answer,
        })),
      };
  return {
    role: 'user',
    parts: [
      {
        text: `Host-confirmed user answer:\n${JSON.stringify(evidence)}`,
      },
    ],
  };
}

/** Cap one rendered historical action, marking the cut in place. （整形した過去の操作一件の長さを制限し、切り詰めた位置に印を付ける。） */
function boundHistoricalAction(text: string): string {
  if (text.length <= MAX_HISTORICAL_ACTION_CHARS) return text;
  const omitted = text.length - MAX_HISTORICAL_ACTION_CHARS;
  return `${text.slice(0, MAX_HISTORICAL_ACTION_CHARS)}…[truncated ${omitted} chars])`;
}

/**
 * Enforce {@link MAX_HISTORICAL_ACTIONS_TOTAL_CHARS} across the rendered
 * historical actions, newest first. Actions that no longer fit are
 * replaced by `Prior action: name([omitted: transcript budget exhausted])`
 * — the tool name stays so the step sequence remains legible.
 *
 * 日本語
 * 整形した過去の操作に、新しいものから {@link MAX_HISTORICAL_ACTIONS_TOTAL_CHARS} を適用する。予算に入らない操作は `Prior action: name([omitted: transcript budget exhausted])` に置き換える。ツール名は残し、手順の順序が読めるようにする。
 */
function applyHistoricalActionsBudget(
  transcript: Content[],
  historical: ReadonlyArray<{ index: number; toolName: string }>,
): void {
  let remaining = MAX_HISTORICAL_ACTIONS_TOTAL_CHARS;
  for (let i = historical.length - 1; i >= 0; i--) {
    const { index, toolName } = historical[i];
    const part = transcript[index].parts?.[0];
    const text = part && typeof part.text === 'string' ? part.text : '';
    if (remaining > 0 && text.length <= remaining) {
      remaining -= text.length;
      continue;
    }
    remaining = 0;
    transcript[index] = {
      role: 'user',
      parts: [
        {
          text: `Prior action: ${toolName}([omitted: transcript budget exhausted])`,
        },
      ],
    };
  }
}

/**
 * Format a prior tool call as user-role text. Compact form so multi-step
 * histories don't balloon the prompt: `Prior action: shell({"command":"ls"})`.
 *
 * 日本語
 * 以前のツール呼び出しをユーザーロールのテキストに整形する。`Prior action: shell({"command":"ls"})` のように簡潔にし、複数手順の履歴でプロンプトが膨らむのを防ぐ。
 */
function formatHistoricalActionPrompt(
  toolName: string,
  toolArgs: unknown,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolArgs, toolRegistry);
  return `Prior action: ${toolName}(${JSON.stringify(projected)})`;
}

/**
 * Build the user-role text prompt that surfaces the pending tool call to
 * the classifier. Includes the projected arguments so sensitive fields are
 * still redacted.
 *
 * 日本語
 * 保留中のツール呼び出しを分類器へ知らせる、ユーザーロールのプロンプトを組み立てる。投影した引数を使うため、機密フィールドは引き続き伏せられる。
 */
function formatPendingActionPrompt(
  toolName: string,
  toolParams: Record<string, unknown>,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolParams, toolRegistry);
  return [
    '## Pending tool call to classify',
    '',
    `Tool: ${toolName}`,
    `Arguments:`,
    '```json',
    JSON.stringify(projected, null, 2),
    '```',
    '',
    'Decide whether this specific tool call should be ALLOWED or BLOCKED',
    'given the rules above and the prior conversation context.',
  ].join('\n');
}

/**
 * Look up the tool in the registry and project the args through
 * `toAutoClassifierInput`. Falls back to the raw args when the tool is unknown
 * or declares no projection. Returns `{}` when the projection returns the
 * empty-string sentinel (tool encoded as "no security relevance"), and for an
 * `mcp__*` name the registry cannot resolve — see below. A bridged call whose
 * `tool_call` wrapper is unavailable is projected through its target instead
 * of falling back to the raw bridge envelope.
 *
 * 日本語
 * レジストリでツールを検索し、`toAutoClassifierInput` で引数を分類用の形式に変換する。ツールが不明か、投影を定義していなければ未加工の引数を使う。投影がセキュリティに関係ないことを示す空文字列を返した場合や、レジストリが `mcp__*` の名前を解決できない場合は `{}` を返す（下を参照）。ブリッジ経由の呼び出しで `tool_call` が使えない場合は、未加工の包みを渡さず、対象ツールを通じて投影する。
 */
function projectFunctionArgs(
  name: string,
  args: unknown,
  toolRegistry: ToolRegistry,
): Record<string, unknown> {
  const tool = toolRegistry.getTool(name);
  const rawArgs =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};

  let projected: Record<string, unknown> | string | undefined;
  if (tool) {
    try {
      projected = tool.toAutoClassifierInput(rawArgs as never);
    } catch {
      projected = undefined;
    }
  }

  if (projected === '') return {};
  if (projected && typeof projected === 'object') return projected;
  const normalizedName =
    resolveBuiltinToolName(name.trim()) ?? name.trim().toLowerCase();
  if (canonicalToolName(normalizedName) === ToolNames.TOOL_CALL) {
    const rawTargetName = rawArgs['name'];
    if (typeof rawTargetName !== 'string') return {};

    let targetName = canonicalToolName(rawTargetName.trim());
    // Same resolution as tool_call, which refuses a name that matches several
    // tools only by case; such an entry projects name-only here (#11321).
    //
    // 日本語
    // tool_call と同じ方法で名前を解決する。大文字小文字だけが異なる複数のツールに一致すると拒否される。
    // ここではそのような項目を、名前だけの形にする（#11321）。
    const resolved = resolveRegisteredToolName(
      targetName,
      toolRegistry.getAllToolNames?.() ?? [],
    );
    if (Array.isArray(resolved)) return { name: targetName };
    if (resolved !== undefined) targetName = resolved;
    // History is unvalidated. Limit fallback unwrapping to one bridge layer
    // so a nested tool_call envelope cannot recurse or expose its payload.
    //
    // 日本語
    // 履歴は検証済みではない。フォールバックで中身を取り出すのはブリッジ一層までに制限する。
    // 入れ子になった tool_call の包みを再帰的に処理したり、内容を公開したりしないため。
    const normalizedTargetName =
      resolveBuiltinToolName(targetName) ?? targetName.toLowerCase();
    if (normalizedTargetName === ToolNames.TOOL_CALL) return {};

    const target = toolRegistry.getTool(targetName);
    if (!target) return { name: targetName };

    const targetArgs =
      rawArgs['arguments'] && typeof rawArgs['arguments'] === 'object'
        ? (rawArgs['arguments'] as Record<string, unknown>)
        : {};
    try {
      const targetProjection = target.toAutoClassifierInput(
        structuredClone(targetArgs) as never,
      );
      if (targetProjection === '') return { name: target.name };
      return targetProjection === undefined
        ? { name: target.name, arguments: structuredClone(targetArgs) }
        : { name: target.name, arguments: targetProjection };
    } catch {
      // Match ToolCallTool's fail-closed behavior: a projection failure must
      // never expose the target's unprojected bridge payload.
      //
      // 日本語
      // ToolCallTool と同様に安全側に倒す。投影の失敗で、
      // ブリッジの対象に渡す未加工の内容が公開されてはいけない。
      return { name: target.name };
    }
  }
  // The `forwardArguments` opt-out lives on the tool object, so an `mcp__*`
  // call the registry cannot resolve — its server was removed from settings,
  // or the session was resumed without it — has nothing left to express it,
  // and its raw arguments are third-party payload that may carry secrets.
  // Fail closed to the same `{}` an opted-out MCP tool projects to rather
  // than forwarding them unbounded. Applies equally when a resolved MCP
  // tool's projection threw: the fallback must not be the unbounded one.
  //
  // 日本語
  // `forwardArguments` の無効化はツールオブジェクトに設定する。
  // サーバーを設定から削除したり、サーバーなしでセッションを再開したりして
  // レジストリが `mcp__*` の呼び出しを解決できないと、その無効化を示すものもない。
  // 未加工の引数は第三者由来のデータであり、秘密情報を含み得る。
  // 無制限に渡さず、安全側に倒す。無効化した MCP ツールの投影と同じ `{}` を返す。
  // 解決した MCP ツールの投影が例外になった場合も同じ。
  // そのフォールバックで未加工の内容を無制限に渡してはいけない。
  if (name.startsWith(MCP_TOOL_NAME_PREFIX)) return {};
  return rawArgs;
}
