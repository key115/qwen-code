/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの応答ターンが終わった後、「次に話すのはユーザーかモデルか」を判定する。
// モデルが「次に〜します」と言って止まった場合などに、自動で続きを促すために使う。
// 呼び出し元: packages/core/src/core/client.ts の sendMessageStream()。結果が 'model' なら
// 'Please continue.'（保留中のステア入力があればそちら）を送って次のターンを自動的に開始する。
// 設定で skipNextSpeakerCheck が有効な場合は呼ばれない。
// 判定手順:
//   1. 履歴の最後がツール結果（functionResponse）なら LLM に聞かずに 'model'。
//   2. 最後が中身の無いモデルメッセージなら 'model'。
//   3. それ以外は、直前のモデル応答と判定プロンプトを小さなサイドクエリ（runSideQuery）で LLM に送り、
//      JSON スキーマに沿った回答を得る。失敗したら null（＝続行しない）。

import type { Content } from '@google/genai';
import type { LlmChat } from '../core/llm-chat.js';
import { isFunctionResponse } from './messageInspectors.js';
import type { Config } from '../config/config.js';
import { createDebugLogger } from './debugLogger.js';
import { runSideQuery } from './sideQuery.js';

const debugLogger = createDebugLogger('NEXT_SPEAKER');

// 【補足】LLM への判定指示プロンプト（文字列は実行時の値なので変更不可）。要旨:
//   直前の自分の応答だけを見て、次の話者を判定せよ。規則を順に適用:
//   1. 自分が次の行動を明言している／途中で切れている → 'model'
//   2. ユーザーへの直接の質問で終わっている → 'user'
//   3. それ以外（完結している）→ 'user'
const CHECK_PROMPT = `Analyze *only* the content and structure of your immediately preceding response (your last turn in the conversation history). Based *strictly* on that response, determine who should logically speak next: the 'user' or the 'model' (you).
**Decision Rules (apply in order):**
1.  **Model Continues:** If your last response explicitly states an immediate next action *you* intend to take (e.g., "Next, I will...", "Now I'll process...", "Moving on to analyze...", indicates an intended tool call that didn't execute), OR if the response seems clearly incomplete (cut off mid-thought without a natural conclusion), then the **'model'** should speak next.
2.  **Question to User:** If your last response ends with a direct question specifically addressed *to the user*, then the **'user'** should speak next.
3.  **Waiting for User:** If your last response completed a thought, statement, or task *and* does not meet the criteria for Rule 1 (Model Continues) or Rule 2 (Question to User), it implies a pause expecting user input or reaction. In this case, the **'user'** should speak next.`;

// 【補足】構造化出力（JSON モード）用の JSON スキーマ。reasoning（理由）と next_speaker（'user' | 'model'）を必須にする。
const RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    reasoning: {
      type: 'string',
      description:
        "Brief explanation justifying the 'next_speaker' choice based *strictly* on the applicable rule and the content/structure of the preceding turn.",
    },
    next_speaker: {
      type: 'string',
      enum: ['user', 'model'],
      description:
        'Who should speak next based *only* on the preceding turn and the decision rules',
    },
  },
  required: ['reasoning', 'next_speaker'],
};

export interface NextSpeakerResponse {
  reasoning: string;
  next_speaker: 'user' | 'model';
}

// 【補足】判定不能（履歴が空、最後がモデル以外、LLM 呼び出し失敗）の場合は null を返す。
// 呼び出し側は null を「続行しない（ユーザーの番）」として扱う。
export async function checkNextSpeaker(
  chat: LlmChat,
  config: Config,
  abortSignal: AbortSignal,
  promptId: string,
): Promise<NextSpeakerResponse | null> {
  // Read the last raw history entry by design: functionResponse turns can be
  // stripped from curated history, but they are decisive for next-speaker flow.
  // 意図的に、加工前（raw）の履歴の最後のエントリを読む。functionResponse のターンは
  // 整理済み（curated）履歴からは除かれることがあるが、次の話者の判定には決定的に重要なため。
  const lastComprehensiveMessage = chat.getLastHistoryEntry();
  if (!lastComprehensiveMessage) {
    return null;
  }

  // If the last message is a user message containing only function_responses,
  // then the model should speak next.
  // 最後のメッセージが function_response だけを含むユーザーメッセージなら、次はモデルが話すべき。
  if (isFunctionResponse(lastComprehensiveMessage)) {
    return {
      reasoning:
        'The last message was a function response, so the model should speak next.',
      next_speaker: 'model',
    };
  }

  if (
    lastComprehensiveMessage.role === 'model' &&
    lastComprehensiveMessage.parts &&
    lastComprehensiveMessage.parts.length === 0
  ) {
    // 【補足】parts が空配列のモデルメッセージは API に送るとエラーになりうるため、空テキストを補って
    // 履歴を修復している（履歴オブジェクトを直接書き換える副作用がある）【推測】。
    lastComprehensiveMessage.parts.push({ text: '' });
    return {
      reasoning:
        'The last message was a filler model message with no content (nothing for user to act on), model should speak next.',
      next_speaker: 'model',
    };
  }

  // Things checked out. Let's proceed to potentially making an LLM request.
  // ここまでの確認で決まらなかったので、LLM へのリクエストに進む。

  // The next-speaker prompt only analyzes the immediately preceding response.
  // Keep the side query and its structuredClone cost bounded to that one
  // curated message rather than cloning and sending the entire chat history.
  // 次話者判定プロンプトは直前の応答だけを分析する。サイドクエリとその structuredClone のコストを、
  // 履歴全体を複製・送信するのではなく、整理済みメッセージ 1 件分に抑える。
  const [lastMessage] = chat.getHistoryTail(1, /* curated（整理済み） */ true);
  if (!lastMessage || lastMessage.role !== 'model') {
    // Cannot determine next speaker if the last turn wasn't from the model
    // or if history is empty.
    // 最後のターンがモデルからでない、または履歴が空なら次の話者は判定できない。
    return null;
  }

  const contents: Content[] = [
    lastMessage,
    { role: 'user', parts: [{ text: CHECK_PROMPT }] },
  ];

  try {
    // 【補足】runSideQuery は本会話とは別の単発 LLM 呼び出し（packages/core/src/utils/sideQuery.ts）。
    // schema を渡すと JSON 応答をパースして返す。出力言語設定は判定に不要なので付けない。
    return await runSideQuery<NextSpeakerResponse>(config, {
      contents,
      schema: RESPONSE_SCHEMA,
      abortSignal,
      promptId,
      purpose: 'next-speaker',
      skipOutputLanguagePreference: true,
    });
  } catch (error) {
    // 【補足】判定の失敗は致命的ではないので、ログだけ残して null（続行しない）にする。
    debugLogger.warn(
      'Failed to talk to the LLM endpoint when checking whether the conversation should continue.',
      error,
    );
    return null;
  }
}
