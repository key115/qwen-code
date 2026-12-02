/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHookOutput, HookEventName } from './types.js';
import type {
  HookInput,
  HookOutput,
  PreToolUseHookOutput,
  PreToolUseInput,
  UserPromptExpansionInput,
  UserPromptSubmitInput,
} from './types.js';

// 【補足】このファイルの役割: 同じイベントに複数のフックを「逐次（sequential）」実行する場合に、前のフックの出力を
// 次のフックへの入力に反映させる処理。主な呼び出し元: packages/core/src/hooks/hookRunner.ts（逐次実行ループ内）、
// packages/cli/src/serve/hosted-hook-session.ts。
// 反映内容（イベント別）:
//   - UserPromptSubmit / UserPromptExpansion: additionalContext をプロンプト末尾に追記する。
//   - PreToolUse: ツール引数（tool_input）を置き換え（updatedInput）またはマージ（旧形式の tool_input）する。

/**
 * Apply hook output to modify input for the next hook in sequential execution
 *
 * 日本語
 * 逐次実行において、フックの出力を適用して次のフック用の入力を変更する。
 * 【補足】元の入力オブジェクトは変更せず、スプレッド構文 `{ ...originalInput }` で作った浅いコピーを返す。
 * 浅いコピーなので、ネストしたオブジェクトは元と共有される点に注意（tool_input は新しいオブジェクトで置き換えている）。
 */
export function applyHookOutputToInput(
  originalInput: HookInput,
  hookOutput: HookOutput,
  eventName: HookEventName,
): HookInput {
  // Create a copy of the original input
  // 元の入力のコピーを作る。
  const modifiedInput = { ...originalInput };

  // Apply modifications based on hook output and event type
  // フックの出力とイベント種別に応じて変更を適用する。
  if (hookOutput.hookSpecificOutput) {
    switch (eventName) {
      case HookEventName.UserPromptSubmit:
        {
          const additionalContext =
            hookOutput.hookSpecificOutput['additionalContext'];
          if (
            typeof additionalContext === 'string' &&
            additionalContext &&
            'prompt' in modifiedInput
          ) {
            (modifiedInput as UserPromptSubmitInput).prompt +=
              '\n\n' + additionalContext;
          }
        }
        break;

      case HookEventName.UserPromptExpansion:
        {
          const additionalContext = createHookOutput(
            eventName,
            hookOutput,
          ).getAdditionalContext();
          if (additionalContext && 'prompt' in modifiedInput) {
            (modifiedInput as UserPromptExpansionInput).prompt +=
              '\n\n' + additionalContext;
          }
        }
        break;

      case HookEventName.PreToolUse: {
        // The canonical replacement takes precedence over the legacy
        // `tool_input` merge; an invalid one leaves the input unchanged
        // (the aggregated result still rejects the call).
        //
        // 日本語
        // 正式な置き換え（updatedInput）が旧来の `tool_input` マージより優先される。不正な置き換えの場合は
        // 入力を変更しない（集約された結果の側で、そのツール呼び出しはやはり拒否される）。
        const updatedInput = (
          createHookOutput(eventName, hookOutput) as PreToolUseHookOutput
        ).getUpdatedInput();
        if (updatedInput !== undefined) {
          if (updatedInput && 'tool_input' in modifiedInput) {
            (modifiedInput as PreToolUseInput).tool_input = updatedInput;
          }
        } else if ('tool_input' in hookOutput.hookSpecificOutput) {
          const newToolInput = hookOutput.hookSpecificOutput[
            'tool_input'
          ] as Record<string, unknown>;
          if (newToolInput && 'tool_input' in modifiedInput) {
            (modifiedInput as PreToolUseInput).tool_input = {
              ...(modifiedInput as PreToolUseInput).tool_input,
              ...newToolInput,
            };
          }
        }
        break;
      }

      default:
        // For other events, no special input modification is needed
        // その他のイベントでは、入力の特別な変更は不要。
        break;
    }
  }

  return modifiedInput;
}
