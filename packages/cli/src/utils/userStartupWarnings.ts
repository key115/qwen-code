/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { canUseRipgrep } from '@qwen-code/qwen-code-core/utils/ripgrepUtils.js';

// 【補足】このファイルの役割: CLI 起動時に表示する「ユーザー向け警告」（ルートディレクトリで起動している、
// ripgrep が使えない、など）を収集する。
// 主な呼び出し元: packages/cli/src/llm.tsx（起動時の警告一覧の組み立て）。
// 各チェックは WarningCheck（id と非同期の check 関数）として定義し、WARNING_CHECKS に並べるだけで追加できる
// （Java でいえば Strategy パターンの実装を List に登録する形）。check は警告文字列か、問題なしなら null を返す。
type WarningCheckOptions = {
  workspaceRoot: string;
  useRipgrep: boolean;
  useBuiltinRipgrep: boolean;
};

type WarningCheck = {
  id: string;
  check: (options: WarningCheckOptions) => Promise<string | null>;
};

// Individual warning checks
//
// 日本語
// 警告ごとのチェック
// 【補足】ワークスペースの実パス（シンボリックリンク解決後）がファイルシステムのルートなら警告する。
// path.dirname(x) === x になるのはルート（`/` や Windows の `C:\`）だけ、という性質を使った判定。
// ルートで起動すると、ファイル探索やコンテキスト収集の対象がディスク全体に広がってしまうため。
const rootDirectoryCheck: WarningCheck = {
  id: 'root-directory',
  check: async (options: WarningCheckOptions) => {
    try {
      const workspaceRealPath = await fs.realpath(options.workspaceRoot);
      const errorMessage =
        'Warning: You are running Qwen Code in the root directory. Your entire folder structure will be used for context. It is strongly recommended to run in a project-specific directory.';

      // Check for Unix root directory
      //
      // 日本語
      // Unix のルートディレクトリか確認する。
      if (path.dirname(workspaceRealPath) === workspaceRealPath) {
        return errorMessage;
      }

      return null;
    } catch (_err: unknown) {
      return 'Could not verify the current directory due to a file system error.';
    }
  },
};

// 【補足】ripgrep 使用が有効な設定のときだけ、実際に ripgrep（組み込み版またはシステム版）が使えるかを確認する。
// 使えない場合は組み込みの grep 実装にフォールバックする旨を警告する。
const ripgrepAvailabilityCheck: WarningCheck = {
  id: 'ripgrep-availability',
  check: async (options: WarningCheckOptions) => {
    if (!options.useRipgrep) {
      return null;
    }

    try {
      const isAvailable = await canUseRipgrep(options.useBuiltinRipgrep);
      if (!isAvailable) {
        return 'Ripgrep not available: Please install ripgrep globally to enable faster file content search. Falling back to built-in grep.';
      }
      return null;
    } catch (error) {
      return `Ripgrep not available: ${error instanceof Error ? error.message : 'Unknown error'}. Falling back to built-in grep.`;
    }
  },
};

// All warning checks
//
// 日本語
// すべての警告チェック
const WARNING_CHECKS: readonly WarningCheck[] = [
  rootDirectoryCheck,
  ripgrepAvailabilityCheck,
];

// 【補足】すべてのチェックを Promise.all で並行実行し、null 以外（＝警告あり）のメッセージだけを返す。
export async function getUserStartupWarnings(
  options: WarningCheckOptions,
): Promise<string[]> {
  const results = await Promise.all(
    WARNING_CHECKS.map((check) => check.check(options)),
  );
  return results.filter((msg) => msg !== null);
}
