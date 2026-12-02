/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CommandKind, type SlashCommand } from './types.js';
import { getSingleDirPathCompletions } from './directoryCommand.js';
import { resolvePath } from '@qwen-code/qwen-code-core';
import {
  isFolderTrustEnabled,
  loadTrustedFolders,
  TrustLevel,
} from '../../config/trustedFolders.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/cd <path>` の定義（対話モード専用）。
// 実行中のセッションの作業ディレクトリ（ターゲットディレクトリ）を別のフォルダーへ移す。
// 主な処理: 引数解析 → パス解決 → 各種ガード（実行中ターン・制限付きサンドボックス・
// バックグラウンドエージェント）→ 信頼済みフォルダー（Folder Trust）の確認 →
// Config.relocateWorkingDirectory()（packages/core/src/config/config.ts）で移動 →
// モデルへ「作業ディレクトリが変わった」文脈を通知。
// services/BuiltinCommandLoader.ts で登録される。補完は directoryCommand.ts の関数を流用する。

// 【補足】信頼確認待ちのパスを覚えておくモジュールレベルのキャッシュ。
// キーは確認前に実行されたコマンド文字列（例: `/cd ../foo`）、値は解決済みの実パス。
// 1 回目の実行で確認ダイアログ（confirm_action）を返し、ユーザーが承認すると同じコマンドが
// overwriteConfirmed=true で再実行されるので、そのとき「確認したパスと同じか」を照合する。
// 確認されずに放置されたエントリが溜まり続けないよう、上限（50 件）に達したら全消去する。
const MAX_PENDING_TRUST_CONFIRMATIONS = 50;
const pendingTrustedPathConfirmations = new Map<string, string>();

// 【補足】引数のパスを解釈する。全体が引用符で囲まれていれば外し、そうでなければ
// バックスラッシュによるエスケープ（`\ ` や `\'` など）を解除する（シェル風の入力に対応）。
function parsePathArgument(input: string): string {
  const trimmed = input.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed.replace(/\\([\\\s'"])/g, '$1');
}

// 【補足】現在のディレクトリ基準でパスを絶対パスに解決する（`~` の展開などは core の resolvePath が担当）。
// NUL 文字（'\0'）を含むパスはファイル API の誤動作や検査のすり抜けにつながるため拒否する（セキュリティ対策）。
function resolveCdPath(input: string, baseDir: string): string {
  if (input.includes('\0') || baseDir.includes('\0')) {
    throw new Error('Path contains null bytes.');
  }

  return path.normalize(resolvePath(baseDir, input));
}

export const cdCommand: SlashCommand = {
  name: 'cd',
  get description() {
    return t('Move this session to a new working directory');
  },
  kind: CommandKind.BUILT_IN,
  argumentHint: '<path>',
  supportedModes: ['interactive'] as const,
  completion: async (_context, partialArg) =>
    getSingleDirPathCompletions(partialArg),
  action: async (context, args) => {
    const targetArg = parsePathArgument(args);
    if (!targetArg) {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: 'Usage: /cd <path>',
      };
    }

    const { config } = context.services;
    if (!config) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: 'Configuration is not available.',
      };
    }

    // 【補足】モデル応答やツール実行の途中で作業ディレクトリを変えると、実行中の処理が
    // 古い/新しいディレクトリのどちらを前提にしているか曖昧になるため拒否する。
    if (context.ui.isIdleRef.current === false) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content:
          'Cannot change directory while a response or tool call is in progress.',
      };
    }

    // 【補足】制限付きサンドボックスはセッション開始時のディレクトリを前提に構成されるため、移動できない。
    if (config.isRestrictiveSandbox()) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content:
          'The /cd command is not supported in restrictive sandbox profiles. Start a new session in the target directory instead.',
      };
    }

    const oldDir = config.getTargetDir();
    let targetPath: string;
    try {
      targetPath = resolveCdPath(targetArg, oldDir);
    } catch (error) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: error instanceof Error ? error.message : String(error),
      };
    }

    let stats;
    try {
      stats = await fs.stat(targetPath);
    } catch {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: `Couldn't find a directory at ${targetPath}.`,
      };
    }

    if (!stats.isDirectory()) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: `${targetPath} is not a directory.`,
      };
    }

    // 【補足】シンボリックリンクを解決した実パス（realpath）同士で比較・登録する。
    // Promise.all で 2 つを並行に実行し、失敗したら元のパスを使う。
    const [realOldDir, realTargetPath] = await Promise.all([
      fs.realpath(oldDir).catch(() => oldDir),
      fs.realpath(targetPath).catch(() => targetPath),
    ]);

    // 【補足】上の await の間にユーザーが中断した、または別のターンが始まった場合は何もせず終了する。
    if (context.abortSignal?.aborted || !context.ui.isIdleRef.current) {
      return;
    }

    if (realTargetPath === realOldDir) {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: `Already in ${realTargetPath}.`,
      };
    }

    // 【補足】ワークスペースに固定されていない（workspacePinned でない）バックグラウンドエージェントが
    // 実行中なら移動を拒否する。移動すると、それらのエージェントの作業場所がずれてしまうため。
    if (
      config
        .getBackgroundTaskRegistry()
        .getAll()
        .some(
          (task) =>
            task.isBackgrounded &&
            task.status === 'running' &&
            !task.workspacePinned,
        )
    ) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: t(
          'Wait for background agents to finish or stop them in /tasks before changing directories.',
        ),
      };
    }

    // 【補足】フォルダー信頼機能が有効で、移動先がまだ信頼されていない場合の確認フロー。
    //   1 回目: 移動先を pendingTrustedPathConfirmations に登録し、confirm_action を返す
    //          （ui/hooks/slashCommandProcessor.ts が確認ダイアログを表示する）。
    //   2 回目: ユーザーが承認すると overwriteConfirmed=true で同じコマンドが再実行される。
    //          登録済みのパスと一致すれば trustedTargetPath に記録し、移動成功後に信頼設定を保存する。
    // 確認から再実行までの間にリンク先が変わった場合などは一致せず、再度確認を求める。
    let trustedTargetPath: string | undefined;
    if (isFolderTrustEnabled(context.services.settings.merged)) {
      const trustedFolders = loadTrustedFolders();
      if (trustedFolders.isPathTrusted(realTargetPath) !== true) {
        const rawInvocation = context.invocation?.raw || `/cd ${targetArg}`;
        const confirmedPath =
          pendingTrustedPathConfirmations.get(rawInvocation);
        if (
          context.overwriteConfirmed &&
          confirmedPath &&
          confirmedPath === realTargetPath
        ) {
          pendingTrustedPathConfirmations.delete(rawInvocation);
          trustedTargetPath = realTargetPath;
        } else {
          if (
            !pendingTrustedPathConfirmations.has(rawInvocation) &&
            pendingTrustedPathConfirmations.size >=
              MAX_PENDING_TRUST_CONFIRMATIONS
          ) {
            pendingTrustedPathConfirmations.clear();
          }
          pendingTrustedPathConfirmations.set(rawInvocation, realTargetPath);
          return {
            type: 'confirm_action' as const,
            prompt: `Move this session to ${realTargetPath}? Qwen Code will be able to read, edit, and execute files there. This folder will be trusted for future sessions.`,
            originalInvocation: {
              raw: rawInvocation,
            },
          };
        }
      }
    }

    // 【補足】ここから先は状態を変更する。beginCommit() が false なら（コマンドがキャンセル済み等で）
    // もう確定できないので何もせず終了する。
    if (context.beginCommit?.() === false) {
      return;
    }

    // 【補足】移動自体は成功したが付随処理（メモリファイル再読込・MCP 再接続・信頼設定保存・
    // モデルへの文脈通知）が失敗した場合は、警告としてまとめてメッセージに添える。
    const warnings: string[] = [];
    try {
      const relocation = await config.relocateWorkingDirectory(
        realTargetPath,
        realTargetPath,
      );
      if (relocation.memoryRefreshError) {
        warnings.push(
          `Memory refresh failed: ${
            relocation.memoryRefreshError instanceof Error
              ? relocation.memoryRefreshError.message
              : String(relocation.memoryRefreshError)
          }`,
        );
      }
      if (relocation.mcpRefreshError) {
        warnings.push(
          `MCP refresh failed: ${
            relocation.mcpRefreshError instanceof Error
              ? relocation.mcpRefreshError.message
              : String(relocation.mcpRefreshError)
          }`,
        );
      }
    } catch (error) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: `Couldn't move to ${realTargetPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (trustedTargetPath) {
      try {
        loadTrustedFolders().setValue(
          trustedTargetPath,
          TrustLevel.TRUST_FOLDER,
        );
      } catch (error) {
        warnings.push(
          `Trust setting update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 【補足】会話履歴に「作業ディレクトリが旧→新に変わった」旨の文脈を追加し、
    // モデルが以降のツール呼び出しで新しいパスを前提にできるようにする。
    try {
      await config
        .getLlmClient()
        ?.addWorkingDirectoryChangedContext(realOldDir, realTargetPath);
    } catch (error) {
      warnings.push(
        `Model context refresh failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return {
      type: 'message' as const,
      messageType:
        warnings.length > 0 ? ('warning' as const) : ('info' as const),
      content:
        warnings.length > 0
          ? `Moved to ${realTargetPath}. ${warnings.join(' ')}`
          : `Moved to ${realTargetPath}.`,
    };
  },
};
