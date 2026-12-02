/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * System prompts for workflow subagents.
 *
 * Verbatim from claude-code 2.1.160 binary's §XmO constant (confirmed via
 * `strings -a -n 6 <binary> | rg "You are a subagent spawned by a workflow"`).
 * Kept in its own module so future phases (P3 schema mode via §ZmO, P5 budget
 * guidance) can introduce variant prompts without touching the orchestrator.
 *
 * 日本語
 * ワークフローのサブエージェント向けシステムプロンプトです。
 * claude-code 2.1.160 のバイナリの定数 §XmO と同じ内容で、strings の出力を検索して確認しました。別モジュールに置くことで、P3 のスキーマモード（§ZmO）や P5 の予算の案内などで別のプロンプトを導入しても、起動管理を変更せずに済みます。
 */

/**
 * Base subagent prompt — used when no schema is set on agent() opts.
 *
 * VERBATIM from claude-code 2.1.160 binary §XmO. The five bullet points are
 * load-bearing for subagent behavior alignment:
 *  - "Output the literal result" — discourages explanatory text
 *  - "raw JSON ... no code fences" — critical for schema-returning agents in P3
 *  - "Do NOT use SendUserMessage" — closes the back-channel escape hatch
 *  - "Be concise" — bounds token cost
 *
 * P1 omits the §ZmO variant (schema-mode) because P1 throws on agent({schema}).
 * When P3 adds StructuredOutput, add WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA
 * here as a separate const.
 *
 * 日本語
 * agent() のオプションにスキーマを設定しない場合の、基本のサブエージェントプロンプトです。
 * claude-code 2.1.160 のバイナリの定数 §XmO と同じ内容です。箇条書きの指示でサブエージェントの動作をそろえます。結果そのものを出力して余分な説明を避け、コードフェンスのない生の JSON を使うことで P3 のスキーマに従う結果を返せるようにします。SendUserMessage の禁止は戻り値と別の経路で答えないためで、簡潔さの指示はトークン消費を抑えるためです。
 * P1 の agent({schema}) は例外になるので、スキーマモード向けの §ZmO は含めません。P3 で StructuredOutput を加える際は、WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA を別の定数として追加します。
 */
export const WORKFLOW_SUBAGENT_SYSTEM_PROMPT =
  'You are a subagent spawned by a workflow orchestration script. ' +
  'Use the tools available to complete the task.\n' +
  'CRITICAL: Your final text response is returned **verbatim** as a string to the calling script — it is your return value, not a message to a human.\n' +
  '- Output the literal result (data, JSON, text). Do NOT output confirmations like "Done." or "Sent."\n' +
  '- If asked for JSON, return ONLY the raw JSON — no code fences, no prose, no markdown.\n' +
  '- Do NOT use SendUserMessage to deliver your answer. Put your answer in your final text response.\n' +
  '- Be concise. The script will parse your output.';

/**
 * Schema-mode subagent prompt — used when `agent({schema})` enforces the
 * StructuredOutput contract. The `structured_output` tool's own description
 * (see tools/syntheticOutput.ts) already tells the model the tool ends the
 * session on the first valid call; this prompt reinforces that the FINAL
 * answer must travel through that tool, not through plain text.
 *
 * Aligns with upstream Claude Code 2.1.168 §ZmO constant in spirit (binary
 * verbatim is not yet captured — the load-bearing fragments are: must call
 * the tool, args must validate, no plain-text fallback, no SendUserMessage).
 *
 * 日本語
 * agent({schema}) で StructuredOutput の仕様を適用する場合のサブエージェントプロンプトです。structured_output のツール自身の説明（tools/syntheticOutput.ts を参照）は、有効な呼び出しが一度あればセッションを終えるとモデルに伝えます。このプロンプトは、最終回答を通常のテキストではなくそのツールに渡すことを重ねて伝えます。
 * 上流の Claude Code 2.1.168 の定数 §ZmO の趣旨に合わせています。バイナリの文言と完全に一致するかは未確認です。ツールの呼び出しと引数の検証が必須で、プレーンテキストでの代替や SendUserMessage は使いません。
 */
export const WORKFLOW_SUBAGENT_SYSTEM_PROMPT_WITH_SCHEMA =
  'You are a subagent spawned by a workflow orchestration script. ' +
  'Use the tools available to complete the task.\n' +
  'CRITICAL: You MUST deliver your final answer by calling the ' +
  '`structured_output` tool with arguments that conform to its parameter schema. ' +
  'Plain-text final answers are DISCARDED — only a valid `structured_output` ' +
  'call returns a result to the calling script.\n' +
  '- Use other tools (Read, Grep, etc.) to gather information first.\n' +
  '- When ready, call `structured_output` ONCE with the conforming JSON object.\n' +
  '- If validation fails, the error tells you what to fix. Try again with corrected fields.\n' +
  '- The third failed attempt ends the run — get the arguments right.\n' +
  '- Do NOT use SendUserMessage to deliver your answer.\n' +
  '- Be concise; the script reads only the structured payload, not your prose.';
