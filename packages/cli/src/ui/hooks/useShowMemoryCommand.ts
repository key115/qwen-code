/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../types.js';
import { MessageType } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: 現在読み込まれているメモリ（QWEN.md 等の階層的コンテキスト
// ファイルの内容＋自動メモリ）をチャット履歴に INFO メッセージとして表示する処理を作る。
// - ファイル名は use〜 だが React フックではなく、非同期関数を返すファクトリ関数
//   createShowMemoryAction を export している。
// - 基準コミット時点で import しているのは useShowMemoryCommand.test.ts のみ。
//   実際の /memory show コマンドは packages/cli/src/ui/commands/ 配下に別実装がある。【推測】

const debugLogger = createDebugLogger('SHOW_MEMORY');

// 【補足】引数:
// - config: コア設定。null なら設定未初期化としてエラーメッセージを出して終了する。
// - settings: マージ済みユーザー設定。context.fileName（コンテキストファイル名）の取得に使う。
// - addMessage: UI の履歴にメッセージを追加するコールバック。
// 戻り値: 実行時に呼ばれる async 関数（クロージャで上記引数を保持する）。
export function createShowMemoryAction(
  config: Config | null,
  settings: LoadedSettings,
  addMessage: (message: Message) => void,
) {
  return async () => {
    if (!config) {
      addMessage({
        type: MessageType.ERROR,
        content: 'Configuration not available. Cannot show memory.',
        timestamp: new Date(),
      });
      return;
    }

    debugLogger.debug('[DEBUG] Show Memory command invoked.');

    // 【補足】表示するメモリは 3 つのセクションを連結したもの:
    // 1. getUserMemory(): QWEN.md 等から読み込んだ階層的メモリ
    // 2. getAutoMemoryPrompt(): 自動メモリ機能用のプロンプト
    // 3. getAutoMemoryContext?.(): 自動メモリのコンテキスト（メソッドが無い場合もあるので `?.()`）
    // 空白のみのセクションを除外し、`---` 区切りで結合する。
    const contextMemory = config.getUserMemory();
    const autoMemoryPrompt = config.getAutoMemoryPrompt();
    const currentMemory = [
      contextMemory,
      autoMemoryPrompt,
      config.getAutoMemoryContext?.() ?? '',
    ]
      .filter((section) => section.trim().length > 0)
      .join('\n\n---\n\n');
    const fileCount = config.getMemoryFileCount();
    const contextFileName = settings.merged.context?.fileName;
    // 【補足】context.fileName は文字列または文字列配列を取りうるため、配列に正規化する。
    const contextFileNames = Array.isArray(contextFileName)
      ? contextFileName
      : [contextFileName];

    debugLogger.debug(
      `[DEBUG] Showing memory. Content from config.getUserMemory() (first 200 chars): ${currentMemory.substring(0, 200)}...`,
    );
    debugLogger.debug(`[DEBUG] Number of context files loaded: ${fileCount}`);

    // 【補足】ファイル名が 1 種類だけならその名前（例: QWEN.md）を、複数種類なら汎用語
    // 'context' を使って「N 個のファイルから読み込んだ」と表示する。
    if (fileCount > 0) {
      const allNamesTheSame = new Set(contextFileNames).size < 2;
      const name = allNamesTheSame ? contextFileNames[0] : 'context';
      addMessage({
        type: MessageType.INFO,
        content: `Loaded memory from ${fileCount} ${name} file${
          fileCount > 1 ? 's' : ''
        }.`,
        timestamp: new Date(),
      });
    }

    if (currentMemory && currentMemory.trim().length > 0) {
      addMessage({
        type: MessageType.INFO,
        content: `Current combined memory content:\n\`\`\`markdown\n${currentMemory}\n\`\`\``,
        timestamp: new Date(),
      });
    } else {
      addMessage({
        type: MessageType.INFO,
        content:
          fileCount > 0
            ? 'Hierarchical memory (QWEN.md or other context files) is loaded but content is empty.'
            : 'No hierarchical memory (QWEN.md or other context files) is currently loaded.',
        timestamp: new Date(),
      });
    }
  };
}
