/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  CommandCompletionItem,
} from './types.js';
import { CommandKind } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  loadServerHierarchicalMemory,
  ConditionalRulesRegistry,
  expandHomeDir,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';

// 【補足】このファイルの役割: スラッシュコマンド `/directory`（別名 `/dir`）の定義。
// ワークスペース（エージェントがファイルを読み書きできるディレクトリ群）を管理する。
//   /directory add <path>[,<path>,...] : ディレクトリを追加し、ワークスペース設定に保存し、
//                                        QWEN.md などのメモリーを再読み込みし、モデルにも通知する
//   /directory show                    : 現在のワークスペースディレクトリを一覧表示
// パス補完関数 getSingleDirPathCompletions() は packages/cli/src/ui/commands/cdCommand.ts からも使われる。
// ワークスペースの実体は packages/core/src/utils/workspaceContext.ts の WorkspaceContext。
// 拡張子が .tsx だが JSX は使っていない（【推測】歴史的経緯）。

// 【補足】追加しようとしたディレクトリが既にワークスペースにあるかを調べ、あればその登録済みパスを返す。
// WorkspaceContext は realpath（シンボリックリンク解決後の絶対パス）で登録するので、
// 入力そのままで見つからなければ realpath に変換して再確認する。
function findExistingWorkspaceDirectory(
  directory: string,
  existingDirectories: Set<string>,
): string | undefined {
  if (existingDirectories.has(directory)) {
    return directory;
  }

  try {
    const absolutePath = path.isAbsolute(directory)
      ? directory
      : path.resolve(directory);
    const resolvedDirectory = fs.realpathSync(absolutePath);
    if (existingDirectories.has(resolvedDirectory)) {
      return resolvedDirectory;
    }
  } catch {
    // WorkspaceContext also skips unreadable paths; only report paths that
    // resolve to an existing workspace directory as already present.
    //
    // 日本語
    // WorkspaceContext も読めないパスはスキップする。既存のワークスペースディレクトリに解決される
    // パスだけを「すでに存在する」と報告する。
  }

  return undefined;
}

/**
 * Returns directory path completions for the given partial argument.
 * Supports comma-separated paths by completing only the last segment.
 *
 * 日本語
 * 入力途中の引数に対するディレクトリパスの補完候補を返す。
 * カンマ区切りの複数パスにも対応し、最後の要素だけを補完する。
 * 【補足】例: "a/,src/co" → prefix="a/,"、補完対象 "src/co" → 候補 "a/,src/commands/" など。
 */
export function getDirPathCompletions(
  partialArg: string,
): CommandCompletionItem[] {
  const lastComma = partialArg.lastIndexOf(',');
  const prefix = lastComma >= 0 ? partialArg.substring(0, lastComma + 1) : '';
  const partial =
    lastComma >= 0
      ? partialArg.substring(lastComma + 1).trimStart()
      : partialArg;

  return getPathCompletions(prefix, partial);
}

// 【補足】カンマ区切りを考慮しない 1 パス用の補完（`/cd` コマンド用）。
export function getSingleDirPathCompletions(
  partialArg: string,
): CommandCompletionItem[] {
  return getPathCompletions('', partialArg);
}

// 【補足】補完の本体。
// 1. `~` をホームディレクトリに展開（expandHomeDir）。
// 2. 入力が区切り文字で終わっていればそのディレクトリ内を、そうでなければ親ディレクトリ内を、
//    basename を接頭辞として検索する（例: "src/co" → src/ 内の "co" で始まるもの）。
// 3. ディレクトリのみ、隠しディレクトリ（`.` 始まり）は除外し、最大 8 件まで返す。
// readdirSync が失敗（存在しないパスなど）したら空配列を返す。
// 補完はキー入力のたびに呼ばれ得るが、同期 I/O（readdirSync）で単純さを優先している。
function getPathCompletions(
  prefix: string,
  partial: string,
): CommandCompletionItem[] {
  const trimmed = partial.trim();
  if (!trimmed) return [];

  const inputEndsWithSep = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const expanded = expandHomeDir(trimmed);
  const endsWithSep =
    inputEndsWithSep || expanded.endsWith('/') || expanded.endsWith(path.sep);
  const searchDir = endsWithSep ? expanded : path.dirname(expanded);
  const namePrefix = endsWithSep ? '' : path.basename(expanded);

  try {
    const children = fs
      .readdirSync(searchDir, { withFileTypes: true })
      .filter(
        (e) =>
          e.isDirectory() &&
          e.name.startsWith(namePrefix) &&
          !e.name.startsWith('.'),
      )
      .map((e) => ({
        value: prefix + path.join(searchDir, e.name) + path.sep,
        isDirectory: true,
      }));

    // When the input ends with a separator (e.g. "learn/"), also include
    // the typed directory itself so the user can select it to cd into it
    // rather than being forced to pick a child (#7318).
    //
    // 日本語
    // 入力が区切り文字で終わる場合（例: "learn/"）、入力したディレクトリ自身も候補に含める。
    // 子ディレクトリを選ばされるのではなく、そのディレクトリ自体を選んで cd できるようにするため（#7318）。
    if (endsWithSep) {
      const selfPath = prefix + searchDir;
      const normalizedSelf = selfPath.endsWith(path.sep)
        ? selfPath
        : selfPath + path.sep;
      if (!children.some((c) => c.value === normalizedSelf)) {
        children.unshift({ value: normalizedSelf, isDirectory: true });
      }
    }

    return children.slice(0, 8);
  } catch {
    return [];
  }
}

// 【補足】親コマンド。サブコマンド無しの場合は使い方を表示するだけ。
// 対話 UI と ACP で使える（非対話モードは対象外）。
export const directoryCommand: SlashCommand = {
  name: 'directory',
  altNames: ['dir'],
  get description() {
    return t('Manage workspace directories');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  action: async () => ({
    type: 'message' as const,
    messageType: 'info' as const,
    content: t('Usage: /directory add <path>[,<path>,...] or /directory show'),
  }),
  subCommands: [
    {
      name: 'add',
      get description() {
        return t(
          'Add directories to the workspace. Use comma to separate multiple paths',
        );
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'acp'] as const,
      argumentHint: '<path>[,<path>,...]',
      completion: async (_context: CommandContext, partialArg: string) =>
        getDirPathCompletions(partialArg),
      action: async (context: CommandContext, args: string) => {
        const { config, settings } = context.services;

        if (!config) {
          return {
            type: 'message' as const,
            messageType: 'error' as const,
            content: t('Configuration is not available.'),
          };
        }

        const workspaceContext = config.getWorkspaceContext();

        // 【補足】`/directory add` の処理の流れ:
        // 1. 引数をカンマで分割し、空要素を除く。
        // 2. 制限付きサンドボックスではワークスペースを後から広げられないので拒否する
        //    （起動時の --include-directories で指定してもらう）。
        // 3. 各パスを WorkspaceContext.addDirectory() で追加し、added / alreadyAdded / errors に振り分ける。
        // 4. 追加できたものをワークスペース設定 context.includeDirectories に保存（次回起動時も有効にする）。
        // 5. 設定で有効なら、追加ディレクトリの QWEN.md 等を含めて階層メモリーを再読み込みする。
        // 6. LLM クライアントにディレクトリ構成の文脈を追加で送る（addDirectoryContext）。
        // 7. 部分的な失敗があれば warning、全滅なら error として、メッセージとエラーをまとめて返す。

        const pathsToAdd = args.split(',').filter((p) => p.trim());
        if (pathsToAdd.length === 0) {
          return {
            type: 'message' as const,
            messageType: 'error' as const,
            content: t('Please provide at least one path to add.'),
          };
        }

        if (config.isRestrictiveSandbox()) {
          return {
            type: 'message' as const,
            messageType: 'error' as const,
            content: t(
              'The /directory add command is not supported in restrictive sandbox profiles. Please use --include-directories when starting the session instead.',
            ),
          };
        }

        try {
          const added: string[] = [];
          const alreadyAdded: string[] = [];
          const errors: string[] = [];
          const messages: string[] = [];

          for (const pathToAdd of pathsToAdd) {
            const directory = expandHomeDir(pathToAdd.trim());
            // 【補足】addDirectory() は検証に失敗しても例外を投げず警告ログを出すだけ
            // （packages/core/src/utils/workspaceContext.ts）。そのため追加の前後でディレクトリ一覧を比較し、
            // 実際に増えたものを「追加成功」と判定する。増えなかった場合は既存かどうかを調べる。
            // 存在しないパスなどはどちらにも入らず、結果として黙って無視される点に注意。
            const directoriesBeforeAdd = new Set(
              workspaceContext.getDirectories(),
            );
            try {
              workspaceContext.addDirectory(directory);
              const acceptedDirectories = workspaceContext
                .getDirectories()
                .filter((dir) => !directoriesBeforeAdd.has(dir));
              if (acceptedDirectories.length > 0) {
                added.push(...acceptedDirectories);
              } else {
                const existingDirectory = findExistingWorkspaceDirectory(
                  directory,
                  directoriesBeforeAdd,
                );
                if (existingDirectory) {
                  alreadyAdded.push(existingDirectory);
                }
              }
            } catch (e) {
              const error = e as Error;
              errors.push(
                t("Error adding '{{path}}': {{error}}", {
                  path: pathToAdd.trim(),
                  error: error.message,
                }),
              );
            }
          }

          if (added.length > 0) {
            // 【補足】既存の設定値（originalSettings = ファイルに書かれた生の値）と結合し、
            // Set で重複を除いてからワークスペーススコープ（.qwen/settings.json）に保存する。
            try {
              const existingIncludeDirectories =
                settings.workspace.originalSettings.context
                  ?.includeDirectories ?? [];
              const includeDirectories = Array.from(
                new Set([...existingIncludeDirectories, ...added]),
              );
              settings.setValue(
                SettingScope.Workspace,
                'context.includeDirectories',
                includeDirectories,
              );
            } catch (error) {
              errors.push(
                t('Error saving directories to workspace settings: {{error}}', {
                  error: (error as Error).message,
                }),
              );
            }
          }

          if (added.length > 0) {
            try {
              // 【補足】安全モードでは、追加ディレクトリ内のメモリーファイル（QWEN.md 等）を読み込まない
              // （信頼していない内容をプロンプトに注入しないため【推測】）。それ以外で設定
              // （shouldLoadMemoryFromIncludeDirectories）が有効なら、全ワークスペースディレクトリを対象に
              // 階層メモリーを読み直し、Config と UI（メモリーファイル数の表示）を更新する。
              // 条件付きルール（conditionalRules: 特定のパスに対してだけ適用されるルール）のレジストリも作り直す。
              if (config.isSafeMode()) {
                messages.push(
                  t(
                    'Safe mode active — skipping memory reload from include directories.',
                  ),
                );
              } else if (config.shouldLoadMemoryFromIncludeDirectories()) {
                const {
                  memoryContent,
                  fileCount,
                  contextFilePaths,
                  conditionalRules,
                  projectRoot,
                } = await loadServerHierarchicalMemory(
                  config.getWorkingDir(),
                  [...config.getWorkspaceContext().getDirectories(), ...added],
                  config.getFileService(),
                  config.getExtensionContextFilePaths(),
                  config.getFolderTrust(),
                  context.services.settings.merged.context?.importFormat ||
                    'tree',
                  config.getContextRuleExcludes(),
                  { extensionRuleSources: config.getExtensionRuleSources() },
                );
                config.setUserMemory(memoryContent);
                config.setMemoryFileCount(fileCount);
                config.setContextFilePaths(contextFilePaths);
                config.setConditionalRulesRegistry(
                  new ConditionalRulesRegistry(conditionalRules, projectRoot),
                );
                context.ui.setMemoryFileCount(fileCount);
                messages.push(
                  t(
                    'Successfully added QWEN.md files from the following directories if there are:\n- {{directories}}',
                    { directories: added.join('\n- ') },
                  ),
                );
              }
            } catch (error) {
              errors.push(
                t('Error refreshing memory: {{error}}', {
                  error: (error as Error).message,
                }),
              );
            }
          }

          if (added.length > 0) {
            // 【補足】変数名 gemini は上流（Gemini CLI）からの名残で、実体は LLM クライアント
            // （packages/core/src/core/client.ts）。addDirectoryContext() は現在のディレクトリ構成を
            // 説明するテキストを会話履歴に user メッセージとして追加し、モデルが新しいディレクトリを認識できるようにする。
            const gemini = config.getLlmClient();
            if (gemini) {
              try {
                await gemini.addDirectoryContext();
              } catch (error) {
                errors.push(
                  t('Error notifying model of new directories: {{error}}', {
                    error: (error as Error).message,
                  }),
                );
              }
            }
            messages.push(
              t('Successfully added directories:\n- {{directories}}', {
                directories: added.join('\n- '),
              }),
            );
          }

          if (alreadyAdded.length > 0) {
            const directories = Array.from(new Set(alreadyAdded));
            messages.push(
              t('Directories already in workspace:\n- {{directories}}', {
                directories: directories.join('\n- '),
              }),
            );
          }

          if (errors.length > 0) {
            return {
              type: 'message' as const,
              messageType:
                added.length > 0 ? ('warning' as const) : ('error' as const),
              content: [...messages, ...errors].join('\n'),
            };
          }

          return {
            type: 'message' as const,
            messageType: 'info' as const,
            content: messages.join('\n') || t('No directories added.'),
          };
        } catch (error) {
          return {
            type: 'message' as const,
            messageType: 'error' as const,
            content: t('Failed to process /directory add: {{message}}', {
              message: error instanceof Error ? error.message : String(error),
            }),
          };
        }
      },
    },
    {
      name: 'show',
      get description() {
        return t('Show all directories in the workspace');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'acp'] as const,
      action: async (context: CommandContext) => {
        const { config } = context.services;
        if (!config) {
          return {
            type: 'message' as const,
            messageType: 'error' as const,
            content: t('Configuration is not available.'),
          };
        }
        const directories = config.getWorkspaceContext().getDirectories();
        const directoryList = directories.map((dir) => `- ${dir}`).join('\n');
        return {
          type: 'message' as const,
          messageType: 'info' as const,
          content: t('Current workspace directories:\n{{directories}}', {
            directories: directoryList,
          }),
        };
      },
    },
  ],
};
