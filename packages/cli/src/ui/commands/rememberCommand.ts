/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/remember <text>` の定義。
// 指定した内容を永続的なメモリとして保存するよう、LLM に依頼する（submit_prompt）。
// コマンド自体はファイルを書かず、モデルがツールを使って保存する。
// - 管理メモリ（managed memory）が使える場合: buildManagedRememberPrompt() で、メモリディレクトリの
//   トピックファイルへ保存させるプロンプトを作る
// - 使えない場合（--bare モード等）: buildBareRememberPrompt() で QWEN.md に追記させ、
//   refreshContextFilesOnWrite: true で書き込み後にコンテキストファイル由来の指示を再読み込みさせる
// プロンプト生成は packages/core/src/memory/remember.ts。登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import {
  buildBareRememberPrompt,
  buildManagedRememberPrompt,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';

export const rememberCommand: SlashCommand = {
  name: 'remember',
  get description() {
    return t('Save a durable memory to the memory system.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  argumentHint: '<text to remember>',
  action: (context: CommandContext, args): SlashCommandActionReturn | void => {
    const fact = args.trim();
    if (!fact) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Usage: /remember <text to remember>'),
      };
    }

    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const useManagedMemory = config?.isManagedMemoryAvailable() ?? false;

    // 【補足】`config.getProjectMemoryOwner?.()` はオプショナルなメソッド呼び出し。
    // メソッドが存在しなければ呼ばずに undefined になる（Java には無い、メソッド自体の存在確認付き呼び出し）。
    if (useManagedMemory) {
      return {
        type: 'submit_prompt',
        content: buildManagedRememberPrompt(fact, config.getProjectRoot(), {
          projectMemoryOwner: config.getProjectMemoryOwner?.(),
        }),
      };
    }

    // --bare mode: ask the agent to save to QWEN.md using its native
    // file tools.
    // --bare モード: エージェントに、組み込みのファイルツールを使って QWEN.md へ保存するよう依頼する。
    return {
      type: 'submit_prompt',
      content: buildBareRememberPrompt(fact),
      refreshContextFilesOnWrite: true,
    };
  },
};
