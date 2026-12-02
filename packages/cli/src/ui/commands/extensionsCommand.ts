/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage } from '../../utils/errors.js';
import { MessageType } from '../types.js';
import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import { t, getCurrentLanguage } from '../../i18n/index.js';
import {
  ExtensionManager,
  openBrowserSecurely,
  parseInstallSource,
  createDebugLogger,
  redactUrlCredentials,
  getExtensionDisplayName,
  getExtensionDescription,
  isExtensionCommittedWithWarningsError,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: スラッシュコマンド `/extensions` とそのサブコマンドの定義。
// 拡張機能（extension: MCP サーバー・スキル・コマンドなどを束ねた追加パッケージ）を管理する。
//   /extensions list            : インストール済み拡張の一覧をテキストで表示（全モード）
//   /extensions manage          : 管理ダイアログ（'extensions_manage'）を開く（対話モードのみ）
//   /extensions install <source>: git リポジトリやローカルパスからインストール（対話モードのみ）
//   /extensions explore <source>: 拡張の公開ギャラリーをブラウザーで開く（対話モードのみ）
// 引数なしの `/extensions` は、対話モードなら manage、それ以外なら list と同じ。
// 実処理はコアの ExtensionManager（packages/core/src/extension/）に委譲する。

const debugLogger = createDebugLogger('EXTENSIONS_COMMAND');
// 【補足】explore で開けるギャラリーの URL。Gemini CLI と Claude Code 向けの拡張の公開一覧
// （Qwen Code はこれらの形式の拡張も取り込める）。
const EXTENSION_EXPLORE_URL = {
  Gemini: 'https://geminicli.com/extensions/',
  ClaudeCode: 'https://claudemarketplaces.com/',
} as const;

// 【補足】`keyof typeof X` は「値 X の型」のキー名のユニオン型を作る構文。ここでは 'Gemini' | 'ClaudeCode'。
type ExtensionExploreSource = keyof typeof EXTENSION_EXPLORE_URL;

// 【補足】explore の action。引数のソース名から URL を引き、未知なら UI にエラーを出す。
// 存在しないキーで引くと undefined になるので、`as ExtensionExploreSource` で型だけ合わせて検索している。
// ブラウザーを開く条件は docsCommand.ts と同様（テスト環境・コンテナ型サンドボックスでは URL 表示のみ）。
async function exploreAction(context: CommandContext, args: string) {
  const mode = context.executionMode ?? 'interactive';
  if (mode !== 'interactive') {
    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: t('/extensions explore is only available in interactive mode.'),
    };
  }
  const source = args.trim();
  const extensionsUrl = source
    ? EXTENSION_EXPLORE_URL[source as ExtensionExploreSource]
    : '';
  if (!extensionsUrl) {
    context.ui.addItem(
      {
        type: MessageType.ERROR,
        text: t('Unknown extensions source: {{source}}.', { source }),
      },
      Date.now(),
    );
    return;
  }
  // Only check for NODE_ENV for explicit test mode, not for unit test framework
  // NODE_ENV は明示的なテストモードの判定だけに使い、単体テストフレームワークの検出には使わない
  if (process.env['NODE_ENV'] === 'test') {
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: t(
          'Would open extensions page in your browser: {{url}} (skipped in test environment)',
          { url: extensionsUrl },
        ),
      },
      Date.now(),
    );
  } else if (
    process.env['SANDBOX'] &&
    process.env['SANDBOX'] !== 'sandbox-exec'
  ) {
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: t('View available extensions at {{url}}', { url: extensionsUrl }),
      },
      Date.now(),
    );
  } else {
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: t('Opening extensions page in your browser: {{url}}', {
          url: extensionsUrl,
        }),
      },
      Date.now(),
    );
    try {
      await openBrowserSecurely(extensionsUrl);
    } catch (_error) {
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: t(
            'Failed to open browser. Check out the extensions gallery at {{url}}',
            { url: extensionsUrl },
          ),
        },
        Date.now(),
      );
    }
  }
  return undefined;
}

// 【補足】manage の action。対話モードならダイアログを開き、それ以外はテキスト一覧にフォールバックする。
async function listAction(context: CommandContext, args: string) {
  const mode = context.executionMode ?? 'interactive';
  if (mode !== 'interactive') {
    return listTextAction(context, args);
  }
  return {
    type: 'dialog' as const,
    dialog: 'extensions_manage' as const,
  };
}

// 【補足】インストール済み拡張をマークダウン風のテキストで一覧表示する。
// 各行: 有効/無効（✓/✗）、表示名（ロケールに応じた名前）、含まれる MCP サーバー・スキル・コマンドの数。
// 説明文は 80 文字を超えたら末尾を「…」で切り詰める。単数/複数で翻訳キーを使い分けている。
async function listTextAction(context: CommandContext, _args: string) {
  const config = context.services.config;
  if (!config) {
    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: t('Config not loaded.'),
    };
  }

  let extensions;
  try {
    extensions = config.getExtensions();
  } catch (error) {
    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: t('Failed to read extensions: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      }),
    };
  }
  if (extensions.length === 0) {
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: t('No extensions installed.'),
    };
  }

  const active = extensions.filter((e) => e.isActive);
  let output =
    t('**Installed Extensions ({{total}} total, {{active}} active)**', {
      total: String(extensions.length),
      active: String(active.length),
    }) + '\n\n';

  const locale = getCurrentLanguage();
  for (const ext of extensions) {
    const status = ext.isActive ? '✓' : '✗';
    const displayLabel = getExtensionDisplayName(ext, locale);
    const description = getExtensionDescription(ext, locale);

    const caps: string[] = [];
    const mcpCount = ext.mcpServers ? Object.keys(ext.mcpServers).length : 0;
    if (mcpCount > 0) {
      const params = { count: String(mcpCount) };
      caps.push(
        mcpCount === 1
          ? t('{{count}} MCP server', params)
          : t('{{count}} MCP servers', params),
      );
    }
    const skillCount = ext.skills?.length ?? 0;
    if (skillCount > 0) {
      const params = { count: String(skillCount) };
      caps.push(
        skillCount === 1
          ? t('{{count}} skill', params)
          : t('{{count}} skills', params),
      );
    }
    const commandCount = ext.commands?.length ?? 0;
    if (commandCount > 0) {
      const params = { count: String(commandCount) };
      caps.push(
        commandCount === 1
          ? t('{{count}} command', params)
          : t('{{count}} commands', params),
      );
    }
    const capsStr = caps.length > 0 ? ` [${caps.join(', ')}]` : '';
    output += `- [${status}] **${displayLabel}**${capsStr}\n`;
    if (description) {
      const maxLen = 80;
      const truncated =
        description.length > maxLen
          ? description.slice(0, maxLen - 1) + '…'
          : description;
      output += `  ${truncated}\n`;
    }
  }

  return {
    type: 'message' as const,
    messageType: 'info' as const,
    content: output,
  };
}

// 【補足】install の action。手順:
// 1. 対話モード以外は拒否。ExtensionManager が使えない環境（instanceof で判定）ではデバッグログを出して終える。
// 2. parseInstallSource() でソース文字列（git URL / ローカルパスなど）をインストール情報に変換する。
// 3. installExtension() でインストールし、成功したら reloadCommands() でスラッシュコマンド一覧を再読み込みする
//    （拡張が追加するコマンドを使えるようにするため）。
// 4. 「インストールは確定したが拡張の再読み込みに失敗した」エラー（isExtensionCommittedWithWarningsError）は
//    warning として表示し、コマンドの再読み込みは行う。
// URL に含まれる認証情報（https://user:token@host/... など）は redactUrlCredentials() で伏せ字にしてから表示する。
async function installAction(context: CommandContext, args: string) {
  const mode = context.executionMode ?? 'interactive';
  if (mode !== 'interactive') {
    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: t('/extensions install is only available in interactive mode.'),
    };
  }
  const extensionManager = context.services.config?.getExtensionManager();
  if (!(extensionManager instanceof ExtensionManager)) {
    debugLogger.error(
      `Cannot ${context.invocation?.name} extensions in this environment`,
    );
    return;
  }

  const source = args.trim();
  if (!source) {
    context.ui.addItem(
      {
        type: MessageType.ERROR,
        text: t('Usage: /extensions install <source>'),
      },
      Date.now(),
    );
    return;
  }

  try {
    const installMetadata = await parseInstallSource(source);
    const redactedSource = redactUrlCredentials(source);
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: t('Installing extension from "{{source}}"...', {
          source: redactedSource,
        }),
      },
      Date.now(),
    );
    const extension = await extensionManager.installExtension(installMetadata);
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: t('Extension "{{name}}" installed successfully.', {
          name: extension.name,
        }),
      },
      Date.now(),
    );
    // FIXME: refresh command controlled by ui for now, cannot be auto refreshed by extensionManager
    // FIXME: 現状コマンドの再読み込みは UI 側が制御しており、extensionManager から自動では再読み込みできない
    context.ui.reloadCommands();
  } catch (error) {
    if (isExtensionCommittedWithWarningsError(error)) {
      context.ui.addItem(
        {
          type: MessageType.WARNING,
          text: t(
            'Extension was installed but could not be reloaded: {{error}}',
            { error: redactUrlCredentials(getErrorMessage(error)) },
          ),
        },
        Date.now(),
      );
      context.ui.reloadCommands();
      return;
    }
    context.ui.addItem(
      {
        type: MessageType.ERROR,
        text: t('Failed to install extension from "{{source}}": {{error}}', {
          source: redactUrlCredentials(source),
          error: redactUrlCredentials(getErrorMessage(error)),
        }),
      },
      Date.now(),
    );
    return;
  }
  return undefined;
}

// 【補足】拡張名の補完候補を返す。呼び出されたサブコマンド名（context.invocation?.name）に応じて絞り込む:
// enable なら無効な拡張だけ、disable/restart なら有効な拡張だけ。uninstall/detail 以外では `--all` も候補に加える。
// 【補足】このファイル内のサブコマンドは enable/disable などを持たない。completeExtensions と
// completeExtensionsAndScopes は export されているが、後者が前者を呼ぶ以外にリポジトリ内（テスト含む）からの
// 参照は見当たらない。completeExtensionsExplore だけは exploreExtensionsCommand.completion で使われている。
export async function completeExtensions(
  context: CommandContext,
  partialArg: string,
) {
  let extensions = context.services.config?.getExtensions() ?? [];

  if (context.invocation?.name === 'enable') {
    extensions = extensions.filter((ext) => !ext.isActive);
  }
  if (
    context.invocation?.name === 'disable' ||
    context.invocation?.name === 'restart'
  ) {
    extensions = extensions.filter((ext) => ext.isActive);
  }
  const extensionNames = extensions.map((ext) => ext.name);
  const suggestions = extensionNames.filter((name) =>
    name.startsWith(partialArg),
  );

  if (
    context.invocation?.name !== 'uninstall' &&
    context.invocation?.name !== 'detail'
  ) {
    if ('--all'.startsWith(partialArg) || 'all'.startsWith(partialArg)) {
      suggestions.unshift('--all');
    }
  }

  return suggestions;
}

// 【補足】拡張名の各候補に `--scope user` / `--scope workspace` を付けた候補を作る。
// flatMap は「各要素を配列に変換して 1 段平坦化する」配列メソッド（Java の Stream.flatMap に相当）。
export async function completeExtensionsAndScopes(
  context: CommandContext,
  partialArg: string,
) {
  const completions = await completeExtensions(context, partialArg);
  return completions.flatMap((s) => [
    `${s} --scope user`,
    `${s} --scope workspace`,
  ]);
}

// 【補足】explore のソース名（'Gemini' / 'ClaudeCode'）の補完。
export async function completeExtensionsExplore(
  context: CommandContext,
  partialArg: string,
) {
  const suggestions = Object.keys(EXTENSION_EXPLORE_URL).filter((name) =>
    name.startsWith(partialArg),
  );

  return suggestions;
}

const exploreExtensionsCommand: SlashCommand = {
  name: 'explore',
  get description() {
    return t('Open extensions page in your browser');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: exploreAction,
  completion: completeExtensionsExplore,
};

const manageExtensionsCommand: SlashCommand = {
  name: 'manage',
  get description() {
    return t('Manage installed extensions');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: listAction,
};

const listExtensionsCommand: SlashCommand = {
  name: 'list',
  get description() {
    return t('List installed extensions');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: listTextAction,
};

const installCommand: SlashCommand = {
  name: 'install',
  get description() {
    return t('Install an extension from a git repo or local path');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: installAction,
};

export const extensionsCommand: SlashCommand = {
  name: 'extensions',
  get description() {
    return t('Manage extensions');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  subCommands: [
    listExtensionsCommand,
    manageExtensionsCommand,
    installCommand,
    exploreExtensionsCommand,
  ],
  // 【補足】`action!` の `!` は非 null アサーション（manageExtensionsCommand.action は必ず定義済み）。
  action: async (context, args) => {
    const executionMode = context.executionMode ?? 'interactive';
    if (executionMode === 'interactive') {
      return manageExtensionsCommand.action!(context, args);
    }
    return listTextAction(context, args);
  },
};
