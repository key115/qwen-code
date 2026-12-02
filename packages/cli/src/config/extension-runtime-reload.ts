/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI を再起動せずに拡張機能を読み直す 2 つの処理を提供する。
// - reloadPluginsRuntime(): 拡張全体（ツール・MCP サーバー・フックを含む）を読み直す。
//   呼び出し元: packages/cli/src/ui/commands/reload-plugins-command.ts（`/reload-plugins`）、
//   packages/cli/src/ui/opentui/opentui-dialog-mount.tsx。
// - refreshExtensionContentRuntime(): スキル・サブエージェント・コマンドなど中身だけを読み直す軽い処理。
//   呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts、packages/cli/src/ui/opentui/commands-dispatch.ts
//   （ExtensionFileWatcher が 'auto' と分類した変更を受けて自動で実行される）。
import {
  createDebugLogger,
  type Config,
  type Extension,
} from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('EXTENSION_RUNTIME_RELOAD');

// 【補足】再読み込み後に有効な拡張機能と、その構成要素の件数（ユーザーへの結果表示用）。
export interface ReloadPluginsSummary {
  extensionCount: number;
  commandCount: number;
  skillCount: number;
  agentCount: number;
  workflowCount: number;
  hookCount: number;
  mcpServerCount: number;
  lspServerCount: number;
}

// 【補足】セーフモードでは拡張の再読み込みを禁止する（例外）。拡張マネージャーのキャッシュ → ツール登録 →
// スラッシュコマンド一覧の順に読み直す。途中で失敗したら例外がそのまま呼び出し元へ伝わる。
export async function reloadPluginsRuntime(options: {
  config: Config;
  reloadCommands?: () => void | Promise<void>;
}): Promise<ReloadPluginsSummary> {
  if (options.config.isSafeMode()) {
    throw new Error('Extension reload is disabled in safe mode.');
  }
  const manager = options.config.getExtensionManager();
  await manager.refreshCache();
  await manager.refreshTools();
  await options.reloadCommands?.();
  return summarizeExtensions(options.config.getActiveExtensions());
}

// 【補足】中身だけを読み直す。セーフモードでは黙って何もしない。
// Promise.allSettled() は、一部が失敗しても全部の完了を待ち、各結果（fulfilled / rejected）を返す。
// 1 つの失敗で他の読み直しが止まらないようにし、失敗はまとめて 1 つのエラーとして最後に投げる。
// `getSkillManager()?.refreshCache()` はマネージャーが無い場合 undefined になり、allSettled では成功扱い。
export async function refreshExtensionContentRuntime(options: {
  config: Config;
  reloadCommands?: () => void | Promise<void>;
}): Promise<void> {
  if (options.config.isSafeMode()) return;

  const manager = options.config.getExtensionManager();
  const errors: unknown[] = [];
  try {
    await manager.refreshCache();
  } catch (error) {
    errors.push(error);
    debugLogger.warn(
      'refreshExtensionContentRuntime: refreshCache failed:',
      error,
    );
  }

  const settled = await Promise.allSettled([
    options.config.getSkillManager()?.refreshCache(),
    options.config.getSubagentManager()?.refreshCache(),
    options.reloadCommands?.(),
  ]);

  for (const result of settled) {
    if (result.status === 'rejected') {
      errors.push(result.reason);
      debugLogger.warn(
        'refreshExtensionContentRuntime: a refresh leg failed:',
        result.reason,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(
      errors
        .map((error) =>
          error instanceof Error ? error.message : String(error),
        )
        .join('; '),
    );
  }
}

// 【補足】reduce で全拡張の件数を合計する（Java の Stream.reduce に相当）。
function summarizeExtensions(extensions: Extension[]): ReloadPluginsSummary {
  return extensions.reduce<ReloadPluginsSummary>(
    (summary, extension) => {
      summary.extensionCount++;
      summary.commandCount += extension.commands?.length ?? 0;
      summary.skillCount += extension.skills?.length ?? 0;
      summary.agentCount += extension.agents?.length ?? 0;
      summary.workflowCount += extension.workflows?.length ?? 0;
      summary.hookCount += countHooks(extension);
      summary.mcpServerCount += Object.keys(extension.mcpServers ?? {}).length;
      summary.lspServerCount += countLspServers(extension);
      return summary;
    },
    {
      extensionCount: 0,
      commandCount: 0,
      skillCount: 0,
      agentCount: 0,
      workflowCount: 0,
      hookCount: 0,
      mcpServerCount: 0,
      lspServerCount: 0,
    },
  );
}

// 【補足】フックはイベント名 → 定義の配列 → 各定義の hooks 配列という入れ子なので、2 段の reduce で数える。
function countHooks(extension: Extension): number {
  return Object.values(extension.hooks ?? {}).reduce(
    (sum, definitions) =>
      sum +
      (definitions ?? []).reduce(
        (innerSum, definition) => innerSum + (definition.hooks?.length ?? 0),
        0,
      ),
    0,
  );
}

// 【補足】lspServers はファイルパス（文字列）なら 1 件、オブジェクトならキーの数を件数とする。
function countLspServers(extension: Extension): number {
  const lspServers = extension.config.lspServers;
  if (!lspServers) return 0;
  if (typeof lspServers === 'string') return 1;
  return Object.keys(lspServers).length;
}
