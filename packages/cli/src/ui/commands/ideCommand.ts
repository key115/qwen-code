/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  IdeClient,
  type File,
  logIdeConnection,
  IdeConnectionEvent,
  IdeConnectionType,
} from '@qwen-code/qwen-code-core';
import {
  QWEN_CODE_COMPANION_EXTENSION_NAME,
  getIdeInstaller,
  IDEConnectionStatus,
  ideContextStore,
} from '@qwen-code/qwen-code-core';
import path from 'node:path';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { SettingScope } from '../../config/settings.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/ide` の定義。VS Code（およびその派生エディター）との
// 連携を管理する。連携ではコンパニオン拡張（IDE 側にインストールする拡張機能）と接続し、
// 開いているファイルやカーソル位置などの文脈を受け取ったり、差分を IDE 側で表示したりする。
// 他のコマンドと違い ideCommand は「SlashCommand を返す非同期関数」で、
// packages/cli/src/services/BuiltinCommandLoader.ts がコマンド読み込み時に await して実体を得る。
// 現在の IDE と接続状態に応じて、サブコマンドの構成をその時点で決める:
//   未対応環境      → エラーを返すだけのコマンド
//   接続済み        → status / disable
//   未接続          → enable / status / install
// IDE との通信はコアの IdeClient（シングルトン。packages/core/src/ide/）が担う。

// 【補足】接続状態を 1 行のメッセージにする（✓ 接続済み / ◐ 接続中 / ✗ 切断。切断理由があれば付ける）。
function getIdeStatusMessage(ideClient: IdeClient): {
  messageType: 'info' | 'error';
  content: string;
} {
  const connection = ideClient.getConnectionStatus();
  switch (connection.status) {
    case IDEConnectionStatus.Connected:
      return {
        messageType: 'info',
        content: `✓ Connected to ${ideClient.getDetectedIdeDisplayName()}`,
      };
    case IDEConnectionStatus.Connecting:
      return {
        messageType: 'info',
        content: `◐ Connecting...`,
      };
    default: {
      let content = `✗ Disconnected`;
      if (connection?.details) {
        content += `: ${connection.details}`;
      }
      return {
        messageType: 'error',
        content,
      };
    }
  }
}

// 【補足】IDE で開いているファイルの一覧を整形する。同じファイル名（basename）が複数ある場合だけ
// 親ディレクトリ名を添えて区別する。アクティブなファイルには (active) を付ける。
// 1 周目で basename ごとの件数を数え、2 周目で表示名を決める 2 パス方式。
function formatFileList(openFiles: File[]): string {
  const basenameCounts = new Map<string, number>();
  for (const file of openFiles) {
    const basename = path.basename(file.path);
    basenameCounts.set(basename, (basenameCounts.get(basename) || 0) + 1);
  }

  const fileList = openFiles
    .map((file: File) => {
      const basename = path.basename(file.path);
      const isDuplicate = (basenameCounts.get(basename) || 0) > 1;
      const parentDir = path.basename(path.dirname(file.path));
      const displayName = isDuplicate
        ? `${basename} (/${parentDir})`
        : basename;

      return `  - ${displayName}${file.isActive ? ' (active)' : ''}`;
    })
    .join('\n');

  const infoMessage = `
(Note: The file list is limited to a number of recently accessed files within your workspace and only includes local files on disk)`;

  return `\n\nOpen files:\n${fileList}\n${infoMessage}`;
}

// 【補足】getIdeStatusMessage() と同様だが、接続済みなら ideContextStore（IDE から受け取った
// 最新の文脈を保持するストア）から開いているファイル一覧も付け加える。`/ide status` で使う。
async function getIdeStatusMessageWithFiles(ideClient: IdeClient): Promise<{
  messageType: 'info' | 'error';
  content: string;
}> {
  const connection = ideClient.getConnectionStatus();
  switch (connection.status) {
    case IDEConnectionStatus.Connected: {
      let content = `✓ Connected to ${ideClient.getDetectedIdeDisplayName()}`;
      const context = ideContextStore.get();
      const openFiles = context?.workspaceState?.openFiles;
      if (openFiles && openFiles.length > 0) {
        content += formatFileList(openFiles);
      }
      return {
        messageType: 'info',
        content,
      };
    }
    case IDEConnectionStatus.Connecting:
      return {
        messageType: 'info',
        content: `◐ Connecting...`,
      };
    default: {
      let content = `✗ Disconnected`;
      if (connection?.details) {
        content += `: ${connection.details}`;
      }
      return {
        messageType: 'error',
        content,
      };
    }
  }
}

// 【補足】Config の IDE モードを切り替え、実際の接続状態も合わせる。有効化時は接続して、
// 接続イベントをテレメトリーに記録（logIdeConnection）する。無効化時は切断する。
async function setIdeModeAndSyncConnection(
  config: Config,
  value: boolean,
): Promise<void> {
  config.setIdeMode(value);
  const ideClient = await IdeClient.getInstance();
  if (value) {
    await ideClient.connect();
    logIdeConnection(config, new IdeConnectionEvent(IdeConnectionType.SESSION));
  } else {
    await ideClient.disconnect();
  }
}

/**
 * `/ide` and every subcommand below declare
 * `supportedModes: ['interactive']`. `BuiltinCommandLoader` relies on that: it
 * only constructs this command when `config.isInteractive() !== false`, so
 * widening these modes requires widening that gate too, otherwise the command
 * would be admitted by `filterCommandsForMode` but never built.
 *
 * 日本語
 * `/ide` と以下のすべてのサブコマンドは `supportedModes: ['interactive']` を宣言している。
 * `BuiltinCommandLoader` はこれを前提にしており、`config.isInteractive() !== false` の場合にだけ
 * このコマンドを構築する。したがって対応モードを広げるときはその条件も広げる必要がある。
 * そうしないと、`filterCommandsForMode` には受け入れられるのに、コマンドが構築されないことになる。
 */
export const ideCommand = async (): Promise<SlashCommand> => {
  const ideClient = await IdeClient.getInstance();
  const currentIDE = ideClient.getCurrentIde();
  if (!currentIDE) {
    return {
      name: 'ide',
      get description() {
        return t('manage IDE integration');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive'] as const,
      action: (): SlashCommandActionReturn =>
        ({
          type: 'message',
          messageType: 'error',
          content: t(
            'IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks.',
          ),
        }) as const,
    };
  }

  // 【補足】親コマンド。subCommands は後で接続状態に応じて差し替えるため、ここでは空配列で作る。
  // action が無いので、`/ide` 単体ではサブコマンドの選択を促す扱いになる【推測】。
  const ideSlashCommand: SlashCommand = {
    name: 'ide',
    get description() {
      return t('manage IDE integration');
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    subCommands: [],
  };

  const statusCommand: SlashCommand = {
    name: 'status',
    get description() {
      return t('check status of IDE integration');
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    action: async (): Promise<SlashCommandActionReturn> => {
      const { messageType, content } =
        await getIdeStatusMessageWithFiles(ideClient);
      return {
        type: 'message',
        messageType,
        content,
      } as const;
    },
  };

  const installCommand: SlashCommand = {
    name: 'install',
    get description() {
      const ideName = ideClient.getDetectedIdeDisplayName() ?? 'IDE';
      return t('install required IDE companion for {{ideName}}', {
        ideName,
      });
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    // 【補足】install の action。手順:
    // 1. サンドボックス内（環境変数 SANDBOX が設定済み。docsCommand.ts と違い macOS の sandbox-exec も含む）
    //    からはホストの IDE に拡張を入れられないので案内のみ。
    // 2. 自動インストーラーが無い IDE なら、マーケットプレイスから手動で入れるよう案内する。
    // 3. インストール成功時は設定 ide.enabled=true を保存し、拡張が起動するまで最大 5 秒（500ms × 10 回）
    //    接続を試みる（ポーリング）。それでも接続できなければ、新しいターミナルでの再実行を促す。
    // `context.services.config!` の `!` は非 null アサーション（ここでは Config が必ずある前提）。
    action: async (context) => {
      const installer = getIdeInstaller(currentIDE);
      const isSandBox = !!process.env['SANDBOX'];
      if (isSandBox) {
        context.ui.addItem(
          {
            type: 'info',
            text: `IDE integration needs to be installed on the host. If you have already installed it, you can directly connect the ide`,
          },
          Date.now(),
        );
        return;
      }
      if (!installer) {
        const ideName = ideClient.getDetectedIdeDisplayName();
        context.ui.addItem(
          {
            type: 'error',
            text: `Automatic installation is not supported for ${ideName}. Please install the '${QWEN_CODE_COMPANION_EXTENSION_NAME}' extension manually from the marketplace.`,
          },
          Date.now(),
        );
        return;
      }

      context.ui.addItem(
        {
          type: 'info',
          text: `Installing IDE companion...`,
        },
        Date.now(),
      );

      const result = await installer.install();
      context.ui.addItem(
        {
          type: result.success ? 'info' : 'error',
          text: result.message,
        },
        Date.now(),
      );
      if (result.success) {
        context.services.settings.setValue(
          SettingScope.User,
          'ide.enabled',
          true,
        );
        // Poll for up to 5 seconds for the extension to activate.
        // 拡張機能が有効になるまで、最大 5 秒間ポーリングする。
        for (let i = 0; i < 10; i++) {
          await setIdeModeAndSyncConnection(context.services.config!, true);
          if (
            ideClient.getConnectionStatus().status ===
            IDEConnectionStatus.Connected
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }

        const { messageType, content } = getIdeStatusMessage(ideClient);
        if (messageType === 'error') {
          context.ui.addItem(
            {
              type: messageType,
              text: `Failed to automatically enable IDE integration. To fix this, run the CLI in a new terminal window.`,
            },
            Date.now(),
          );
        } else {
          context.ui.addItem(
            {
              type: messageType,
              text: content,
            },
            Date.now(),
          );
        }
      }
    },
  };

  // 【補足】enable / disable はユーザー設定 ide.enabled を保存してから接続状態を切り替え、結果を表示する。
  const enableCommand: SlashCommand = {
    name: 'enable',
    get description() {
      return t('enable IDE integration');
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    action: async (context: CommandContext) => {
      context.services.settings.setValue(
        SettingScope.User,
        'ide.enabled',
        true,
      );
      await setIdeModeAndSyncConnection(context.services.config!, true);
      const { messageType, content } = getIdeStatusMessage(ideClient);
      context.ui.addItem(
        {
          type: messageType,
          text: content,
        },
        Date.now(),
      );
    },
  };

  const disableCommand: SlashCommand = {
    name: 'disable',
    get description() {
      return t('disable IDE integration');
    },
    kind: CommandKind.BUILT_IN,
    supportedModes: ['interactive'] as const,
    action: async (context: CommandContext) => {
      context.services.settings.setValue(
        SettingScope.User,
        'ide.enabled',
        false,
      );
      await setIdeModeAndSyncConnection(context.services.config!, false);
      const { messageType, content } = getIdeStatusMessage(ideClient);
      context.ui.addItem(
        {
          type: messageType,
          text: content,
        },
        Date.now(),
      );
    },
  };

  // 【補足】コマンド構築時点（読み込み時）の接続状態でサブコマンドを決める。
  // 接続状態が変わった後に正しい候補を出すには、コマンドの再読み込みが必要になる。
  const { status } = ideClient.getConnectionStatus();
  const isConnected = status === IDEConnectionStatus.Connected;

  if (isConnected) {
    ideSlashCommand.subCommands = [statusCommand, disableCommand];
  } else {
    ideSlashCommand.subCommands = [
      enableCommand,
      statusCommand,
      installCommand,
    ];
  }

  return ideSlashCommand;
};
