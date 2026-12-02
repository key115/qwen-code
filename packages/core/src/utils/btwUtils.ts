/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { CacheSafeParams } from '../agents/forkedAgent.js';
import type { Config } from '../config/config.js';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: 「/btw」（by the way = ついでの質問）機能の共通部品。
// メインエージェントの作業を止めずに、同じ会話コンテキストを共有した軽量なフォーク（forked agent）へ
// ツールなしで 1 回だけ質問に答えさせる。ここではそのプロンプト生成と、フォークへ渡す
// キャッシュ安全パラメータ（CacheSafeParams）の組み立てを行う。
// 主な呼び出し元: packages/core/src/agents/btw-session.ts、packages/cli/src/ui/commands/advisor-command.ts、
// packages/cli/src/ui/commands/btwCommand.ts（BTW_MAX_INPUT_LENGTH による入力長チェック）。

const logger = createDebugLogger('btw');

/** Maximum input length (chars) accepted by btw routes and slash command. （btw のルートおよびスラッシュコマンドが受け付ける入力の最大長（文字数）。） */
export const BTW_MAX_INPUT_LENGTH = 4096;

// 【補足】ユーザーの質問の前に <system-reminder> を付けて、モデルに「別インスタンスとしてツールなしで
// 1 回だけ即答すること」を指示するプロンプト文字列を作る。これがなければ、フォークがメインの作業の
// 続きであるかのように振る舞ったり、ツールを使おうとして空振りしたりする【推測】。
export function buildBtwPrompt(question: string): string {
  return `<system-reminder>This is a side question from the user. You must answer this question directly in a single response.

IMPORTANT CONTEXT:
- You are a separate, lightweight agent spawned to answer this one question
- The main agent is NOT interrupted - it continues working independently in the background
- You share the conversation context but are a completely separate instance
- Do NOT reference being interrupted or what you were "previously doing" - that framing is incorrect

CRITICAL CONSTRAINTS:
- You have NO tools available - you cannot read files, run commands, search, or take any actions
- This is a one-off response - there will be no follow-up turns
- You can ONLY provide information based on what you already know from the conversation context
- NEVER say things like "Let me try...", "I'll now...", "Let me check...", or promise to take any action
- If you don't know the answer, say so - do not offer to look it up or investigate

Simply answer the question with the information you have.</system-reminder>

${question}`;
}

/**
 * Snapshot of the main conversation for a side question, followed by earlier
 * side-question exchanges. `fullHistory` takes the whole curated history so
 * the fork's request prefix matches the main agent's; otherwise only the
 * 40-entry tail a default forked chat keeps is cloned.
 *
 * 日本語
 * ついでの質問用に、メイン会話のスナップショットとそれに続く過去のついでの質問のやり取りを作る。
 * `fullHistory` を指定すると整理済み（curated）履歴の全体を使うので、フォークのリクエストの
 * 先頭部分（prefix）がメインエージェントのものと一致する。指定しない場合は、既定のフォーク会話が
 * 保持する末尾 40 件だけを複製する。
 *
 * 【補足】「request prefix が一致する」ことが重要なのは、プロバイダー側のプロンプトキャッシュ
 * （prompt caching）が先頭一致で効くため。メインと同じ履歴・同じ generationConfig・同じモデルを使えば
 * キャッシュヒットしてコストと遅延を抑えられる（型名 CacheSafeParams の由来）。
 * 取得に失敗した場合や generationConfig が無い場合は null を返し、呼び出し側がフォールバックする。
 */
export function buildBtwCacheSafeParams(
  config: Config,
  exchanges: ReadonlyArray<{ question: string; response: string }> = [],
  options: { fullHistory?: boolean } = {},
): CacheSafeParams | null {
  const llmClient = config.getLlmClient();
  try {
    const chat = llmClient.getChat();
    const generationConfig = chat.getGenerationConfig();
    if (!generationConfig) return null;
    const history: Content[] = options.fullHistory
      ? chat.getHistory(true)
      : chat.getHistoryTail(40, true);
    // 【補足】過去のついでの質問と回答を user/model の組として履歴末尾に追加し、文脈を引き継がせる。
    for (const exchange of exchanges) {
      history.push(
        { role: 'user', parts: [{ text: exchange.question }] },
        { role: 'model', parts: [{ text: exchange.response }] },
      );
    }
    return {
      // 【補足】structuredClone で深いコピーにし、フォーク側の変更がメインの設定に波及しないようにする。
      generationConfig: structuredClone(generationConfig),
      history,
      model: config.getModel() ?? '',
      version: 0,
    };
  } catch (err) {
    logger.debug(
      `buildBtwCacheSafeParams failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
