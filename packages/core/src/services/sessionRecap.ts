/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { withoutAutoMemorySnapshots } from '../memory/request-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getStartupContextLength,
  stripSystemReminderBlocks,
} from '../core/environmentContext.js';
import { runSideQuery } from '../utils/sideQuery.js';

// 【補足】このファイルの役割: ユーザーが離席から戻ったときに表示する「どこまで進めたか」の
// 短い要約（recap）を、LLM への補助クエリ（side query）で生成する。
// 主な呼び出し元:
// - packages/cli/src/ui/hooks/useAwaySummary.ts（離席復帰時の自動表示）
// - packages/cli/src/ui/commands/recapCommand.ts（/recap コマンド）
// - packages/cli/src/acp-integration/acpAgent.ts（daemon/ACP 経由の recap 要求）
// RECAP_SYSTEM_PROMPT は packages/core/src/managed-runtime/managed-side-query.ts でも再利用される。

const debugLogger = createDebugLogger('SESSION_RECAP');

// 【補足】要約対象にする直近メッセージ数の上限（古い履歴まで送ってトークンを浪費しないため）。
const RECENT_MESSAGE_WINDOW = 30;

// 【補足】要約用のシステムプロンプト。40 語未満・1〜2 文・マークダウン無しで、全体の目標と
// 現在のタスク、次の 1 アクションを書かせる。出力を <recap> タグで囲ませ、モデルが前置きの
// 推論を書いてもタグ内だけを取り出せるようにしている（extractRecap() 参照）。
// 文字列はモデルへの指示なので変更してはならない。
export const RECAP_SYSTEM_PROMPT = `You generate session recaps for a programming assistant CLI.

The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.

Output format — strict:
- Wrap your recap in <recap>...</recap> tags.
- Put NOTHING outside the tags. No preamble, no reasoning, no closing remarks.

Example:
<recap>Debugging the auth retry race condition. Next: add deterministic timing to the integration test.</recap>`;

// 【補足】履歴の末尾に付け足す最後のユーザーメッセージ（「今すぐ要約を出せ」という指示）と、
// 応答からタグ部分を抽出するための定数・正規表現（[\s\S]*? は改行を含む最短一致、i は大文字小文字無視）。
const RECAP_USER_PROMPT =
  'Generate the recap now. Wrap it in <recap>...</recap>. Nothing outside the tags.';

const RECAP_OPEN_TAG = '<recap>';
const RECAP_TAG_RE = /<recap>([\s\S]*?)<\/recap>/i;

/**
 * Generate a 1-2 sentence "where did I leave off" summary of the current
 * session. Uses the configured fast model (falls back to main model) with
 * tools disabled and a very small generation budget. Prompt mirrors
 * Claude Code's away-summary prompt for behavioral parity.
 *
 * Returns null on any failure — recap is best-effort and must never break
 * the main flow or surface errors to the user.
 *
 * 日本語
 * 現在のセッションについて「どこまでやったか」を 1〜2 文で要約する。設定された高速モデル
 * （無ければメインモデル）を、ツール無効・ごく小さな生成量で使う。プロンプトは挙動を揃えるため
 * Claude Code の離席要約（away-summary）プロンプトに倣っている。
 *
 * 失敗時はすべて null を返す。recap はベストエフォートであり、メインの処理を壊したり
 * ユーザーにエラーを見せたりしてはならない。
 *
 * 【補足】処理の流れ:
 * 1. LLM クライアントから履歴を取得（自動メモリのスナップショットは除外）。2 件未満なら中止
 * 2. filterToDialog() でツール呼び出しや思考（thought）を除いた会話だけにする
 * 3. takeRecentDialog() で直近 30 件程度に絞る（ユーザー発言から始まるよう調整）
 * 4. runSideQuery() で、メインの会話履歴を汚さない別リクエストとして要約を依頼する
 * 5. 応答から <recap> タグの中身を取り出して返す
 * abortSignal（中断シグナル）が発火していれば結果を捨てて null を返す。
 */
export async function generateSessionRecap(
  config: Config,
  abortSignal: AbortSignal,
): Promise<string | null> {
  try {
    const llmClient = config.getLlmClient();
    if (!llmClient) {
      debugLogger.debug('recap skipped: no llmClient available');
      return null;
    }

    const fullHistory = withoutAutoMemorySnapshots(
      llmClient.getHistoryShallow(),
    );
    if (fullHistory.length < 2) {
      debugLogger.debug(
        `recap skipped: history too short (${fullHistory.length} messages)`,
      );
      return null;
    }

    const dialog = filterToDialog(fullHistory);
    const recentHistory = takeRecentDialog(dialog, RECENT_MESSAGE_WINDOW);
    if (recentHistory.length === 0) {
      debugLogger.debug('recap skipped: no dialog messages after filtering');
      return null;
    }

    debugLogger.debug(
      `recap: sending side-query with ${recentHistory.length} messages`,
    );
    const result = await runSideQuery(config, {
      purpose: 'session-recap',
      contents: [
        ...recentHistory,
        { role: 'user', parts: [{ text: RECAP_USER_PROMPT }] },
      ],
      systemInstruction: RECAP_SYSTEM_PROMPT,
      config: {
        maxOutputTokens: 300,
        temperature: 0.3,
      },
      abortSignal,
      // Recap is best-effort cosmetic — don't burn the default 7 retries.
      // recap はベストエフォートの見た目上の機能なので、デフォルトの 7 回リトライを消費しない。
      maxAttempts: 1,
    });

    if (abortSignal.aborted) {
      debugLogger.debug('recap aborted by signal');
      return null;
    }

    if (!result.text) {
      debugLogger.debug('recap: model returned empty text');
      return null;
    }

    const text = extractRecap(result.text);
    if (!text) {
      debugLogger.debug('recap: failed to extract <recap> tags from response');
      return null;
    }

    debugLogger.debug(`recap generated: len=${text.length}`);
    return text;
  } catch (err) {
    debugLogger.warn(
      `Recap generation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Extract the recap from a model response. Models often emit reasoning
 * before the actual answer; the <recap>...</recap> tag lets us isolate the
 * useful part. If the close tag is missing (e.g., hit token limit mid-output),
 * take everything after the open tag. If the open tag is missing entirely,
 * return empty — better to skip than show the reasoning preamble.
 *
 * 日本語
 * モデルの応答から recap を取り出す。モデルは本題の前に推論を書くことが多いが、
 * <recap>...</recap> タグがあれば有用な部分だけを切り出せる。閉じタグが無い場合
 * （例: 出力途中でトークン上限に達した）は開きタグ以降をすべて使う。開きタグ自体が
 * 無ければ空文字を返す。推論の前置きを見せるくらいなら表示しないほうがよい。
 */
function extractRecap(raw: string): string {
  const tagged = RECAP_TAG_RE.exec(raw);
  if (tagged?.[1]) return tagged[1].trim();

  const openIdx = raw.toLowerCase().indexOf(RECAP_OPEN_TAG);
  if (openIdx === -1) return '';
  return raw.slice(openIdx + RECAP_OPEN_TAG.length).trim();
}

/**
 * Strip tool calls, tool responses, and the model's hidden reasoning from
 * history; keep only user prompts and the model's user-visible text replies.
 *
 * - A single tool response can hold a 10K-token file dump that drowns the
 *   recap LLM in irrelevant detail.
 * - "Thought" parts (`part.thought` / `part.thoughtSignature`) carry the
 *   model's internal reasoning. Including them would leak hidden chain-of-
 *   thought into the recap context and risk surfacing it as user-facing
 *   summary text.
 *
 * Each remaining message keeps only its visible text parts, and messages
 * with no remaining parts are dropped entirely.
 *
 * 日本語
 * 履歴からツール呼び出し、ツール応答、モデルの隠れた推論を取り除き、ユーザーの
 * プロンプトとモデルのユーザー向けテキスト返答だけを残す。
 *
 * - ツール応答 1 つに 1 万トークンものファイル内容が入っていることがあり、要約用 LLM が
 *   無関係な詳細に埋もれてしまう。
 * - 「思考（Thought）」パート（`part.thought` / `part.thoughtSignature`）はモデルの内部推論を
 *   含む。これを含めると隠れた思考過程（chain-of-thought）が要約のコンテキストに漏れ、
 *   ユーザー向けの要約文として表に出てしまうおそれがある。
 *
 * 残った各メッセージは見えるテキストパートだけを保持し、パートが 1 つも残らない
 * メッセージは丸ごと捨てる。
 *
 * 【補足】先頭の起動時コンテキスト（環境情報など getStartupContextLength() 件）は会話ではないので
 * 読み飛ばす。テキスト中の <system-reminder> ブロックも除去する。Content は @google/genai の
 * メッセージ型（role と parts の配列）。
 */
export function filterToDialog(history: Content[]): Content[] {
  const out: Content[] = [];
  for (const msg of history.slice(getStartupContextLength(history))) {
    if (msg.role !== 'user' && msg.role !== 'model') continue;
    const textParts: Part[] = [];
    for (const part of msg.parts ?? []) {
      if (
        typeof part?.text !== 'string' ||
        part.text.trim() === '' ||
        part.thought ||
        part.thoughtSignature
      ) {
        continue;
      }
      const text = stripSystemReminderBlocks(part.text);
      if (text.trim() === '') continue;
      textParts.push({ ...part, text });
    }
    if (textParts.length === 0) continue;
    out.push({ role: msg.role, parts: textParts });
  }
  return out;
}

/**
 * Take the most recent N messages while preserving turn structure: never
 * start the slice on a tool/model response that would dangle without its
 * preceding user message.
 *
 * 日本語
 * ターン構造を保ったまま直近 N 件のメッセージを取り出す。直前のユーザーメッセージを
 * 欠いて宙に浮くツール/モデル応答から切り出しを始めることはしない。
 * 【補足】例: 窓の開始位置がモデル応答なら、次のユーザー発言まで開始位置を後ろへずらす
 * （そのため結果は N 件より少なくなることがある）。
 */
export function takeRecentDialog(
  history: Content[],
  windowSize: number,
): Content[] {
  if (history.length <= windowSize) return history;
  let start = history.length - windowSize;
  while (start < history.length && history[start]?.role !== 'user') {
    start++;
  }
  return history.slice(start);
}
