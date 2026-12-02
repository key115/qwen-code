/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type PermissionDecision,
  type ToolInvocation,
  type ToolResult,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: Live（リアルタイム音声会話）モードで、バックエンドのエージェントが
// ユーザーに「声で」伝えたい重要な更新を送るためのツール `speak_to_user` を実装する。
// 通常の応答テキストは音声化されないため、読み上げさせたい場合はこのツールを呼ぶ必要がある
// （live-backend-instructions.ts の指示文と対応）。
// 主な呼び出し元: packages/cli/src/acp-integration/session/Session.ts で new SpeakToUserTool(...) を生成し、
// executor としてデーモンへの拡張メソッド SERVE_CONTROL_EXT_METHODS.liveSpeakToUser 呼び出しを注入する。

// 【補足】ツール名と、読み上げメッセージの最大文字数（JSON Schema の maxLength に使う）。
export const SPEAK_TO_USER_TOOL_NAME = 'speak_to_user' as const;
export const MAX_SPEAK_TO_USER_MESSAGE_CHARS = 32_000;

export interface SpeakToUserParams {
  message: string;
}

// 【補足】実際に読み上げを依頼する関数の型。false を返したら「音声が切断されていて読み上げられなかった」を意味する
// （Session.ts の実装はデーモン応答の accepted が false のとき false を返す）。void / true は成功扱い。
export type SpeakToUserExecutor = (message: string) => Promise<void | boolean>;

class SpeakToUserInvocation extends BaseToolInvocation<
  SpeakToUserParams,
  ToolResult
> {
  constructor(
    params: SpeakToUserParams,
    private readonly speak: SpeakToUserExecutor,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Speak an important Live update';
  }

  // 【補足】ユーザー確認なしで実行を許可する（既定の権限判定を 'allow' にする）。
  override getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve('allow');
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const delivered = await this.speak(this.params.message);
    signal.throwIfAborted();
    // 【補足】音声が切断済みで読み上げできなかった場合は、モデルに「作業を続け、この内容は最終テキストに
    // 含めること。新しい音声通話が始まるまで再試行しないこと」と伝える。`=== false` で厳密比較し、
    // void（undefined）は成功として扱う。
    if (delivered === false) {
      return {
        llmContent:
          'Voice disconnected before this update could be spoken. Continue the task and include this update in the final text response. Do not retry speech until a new voice call is active.',
        returnDisplay: `Voice disconnected; update not spoken: ${this.params.message}`,
      };
    }
    return {
      llmContent: 'The voice update was sent.',
      returnDisplay: 'Spoke to user',
    };
  }
}

// 【補足】ツールの宣言側。super() の末尾 4 つの真偽値は isOutputMarkdown(true)・canUpdateOutput(false)・
// shouldDefer(false)・alwaysLoad(true)。Kind.Other は読み取り/編集などに分類されない種別。
// パラメータは 1〜MAX_SPEAK_TO_USER_MESSAGE_CHARS 文字の message のみ。
export class SpeakToUserTool extends BaseDeclarativeTool<
  SpeakToUserParams,
  ToolResult
> {
  constructor(private readonly speak: SpeakToUserExecutor) {
    super(
      SPEAK_TO_USER_TOOL_NAME,
      'SpeakToUser',
      'Speak an important voice chat update to the user. Use this sparingly ' +
        'and only during an active voice chat. Automatic backend Qwen Code ' +
        'text is silent context and is not automatically spoken. The message ' +
        'is spoken verbatim by the voice model, so write it for speech. Final ' +
        'assistant text is not automatically spoken; call this tool if the ' +
        'user should hear something.',
      Kind.Other,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_SPEAK_TO_USER_MESSAGE_CHARS,
          },
        },
        required: ['message'],
      },
      true,
      false,
      false,
      true,
    );
  }

  protected createInvocation(
    params: SpeakToUserParams,
  ): ToolInvocation<SpeakToUserParams, ToolResult> {
    return new SpeakToUserInvocation(params, this.speak);
  }
}
