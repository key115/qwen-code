/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーがプロンプトを送信したときに UserPromptSubmit フックを実行し、
// 「送信をブロックするか」「プロンプトに添える追加コンテキストは何か」を呼び出し元へ返す。
// 呼び出し元: packages/core/src/core/client.ts（admitUserPrompt 系の処理）、
// packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/acp-integration/session/Session.ts など。
// フックは直接実行せず、メッセージバス（confirmation-bus）経由で HOOK_EXECUTION_REQUEST を送り、
// config/config.ts の HOOK_EXECUTION_REQUEST 購読ハンドラー（HookSystem 経由で hookEventHandler.ts が実行）が返す
// HOOK_EXECUTION_RESPONSE を待つ（リクエスト/レスポンス型の非同期通信）。
// 返された additionalContext は user-prompt-submit-context.ts でタグに包まれ、LLM へ送るメッセージ末尾に付く。

import type { Config } from '../config/config.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import {
  captureHookExecutionOwner,
  type HookExecutionOwner,
} from './hook-execution-context.js';
import { createHookOutput, type UserPromptSource } from './types.js';

// 【補足】フックの判断結果。blockReason があれば送信を拒否（理由をユーザーに表示）、
// additionalContext があればプロンプトに追加コンテキストとして添える。
export interface UserPromptSubmitDecision {
  blockReason?: string;
  additionalContext?: string;
}

// 【補足】UserPromptSubmit フックを実行する。
// 引数: prompt はモデルに送るプロンプト、submittedPrompt はユーザーが送信した元の文字列（undefined なら入力に含めない）、
// signal は中断シグナル（AbortSignal）、owner はフック実行の所有者（省略時は現在のコンテキストから取得）、
// source は別セッションから送られたプロンプトの場合の送信元。
// 戻り値: フックが無効/未設定、またはメッセージバスが無ければ undefined（＝何もしない）。
// 処理手順:
//  1. フック全体が無効、またはこのイベントのフックが登録されていなければ即 return（不要なバス通信を避ける）。
//  2. メッセージバスで HOOK_EXECUTION_REQUEST を送り、await で応答を待つ。
//  3. 応答の output を UserPromptSubmit 用の HookOutput に変換し、block/deny または continue:false なら blockReason を返す。
//  4. それ以外は（無害化済みの）additionalContext を返す。
// `config.getDisableAllHooks?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し
// （テスト用の部分的な Config モックでも落ちないようにするため【推測】）。
// `...(cond ? { key } : {})` は条件付きでプロパティを追加するスプレッド構文の定石。
export async function runUserPromptSubmit(
  config: Config,
  prompt: string,
  submittedPrompt: string | undefined,
  signal?: AbortSignal,
  owner?: HookExecutionOwner,
  source?: UserPromptSource,
): Promise<UserPromptSubmitDecision | undefined> {
  if (
    config.getDisableAllHooks?.() ||
    !config.hasHooksForEvent?.('UserPromptSubmit')
  ) {
    return undefined;
  }
  const messageBus = config.getMessageBus?.();
  if (!messageBus) return undefined;
  const response = await messageBus.request<
    HookExecutionRequest,
    HookExecutionResponse
  >(
    {
      type: MessageBusType.HOOK_EXECUTION_REQUEST,
      owner: owner ?? captureHookExecutionOwner(config),
      eventName: 'UserPromptSubmit',
      input: {
        prompt,
        ...(submittedPrompt !== undefined
          ? { submitted_prompt: submittedPrompt }
          : {}),
        ...(source ? { source } : {}),
      },
      ...(signal ? { signal } : {}),
    },
    MessageBusType.HOOK_EXECUTION_RESPONSE,
  );
  const output = response.output
    ? createHookOutput('UserPromptSubmit', response.output)
    : undefined;
  if (output?.isBlockingDecision() || output?.shouldStopExecution()) {
    return { blockReason: output.getEffectiveReason() };
  }
  return { additionalContext: output?.getAdditionalContext() };
}
