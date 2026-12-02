/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions install <source>` の実装。
// git リポジトリ URL / GitHub リリース / ローカルパスやアーカイブ / アーカイブ URL / npm パッケージ /
// Claude マーケットプレイス（marketplace-url:plugin-name）から拡張機能をインストールする。
// 1. parseInstallSource() で入力文字列の種類（type）を判定する。
// 2. 種類と組み合わせられないオプション（--ref, --auto-update, --registry）を検証する。
// 3. ExtensionManager を生成して installExtension() を実行（同意確認は標準入力の Y/n）。
// 4. --scope 指定時はスコープ設定を保存し、完了メッセージを表示する。
// utils.ts の getExtensionManager() を使わず自前で生成するのは、--consent で同意確認を省略する
// 関数を差し込むため【推測】。親コマンドは packages/cli/src/commands/extensions.tsx。

import type { CommandModule } from 'yargs';

import {
  ExtensionManager,
  isExtensionCommittedWithWarningsError,
  parseInstallSource,
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
  type ExtensionScope,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { loadSettings } from '../../config/settings.js';
import {
  requestConsentOrFail,
  requestConsentNonInteractive,
  requestChoicePluginNonInteractive,
} from './consent.js';
import { t, getCurrentLanguage } from '../../i18n/index.js';

interface InstallArgs {
  source: string;
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
  consent?: boolean;
  registry?: string;
  scope?: string;
}

// "workspace" is accepted as an alias of "project" to match enable/disable.
// enable や disable と合わせ、workspace を project の別名として受け付ける。
function normalizeScope(scope: string | undefined): ExtensionScope {
  return scope === 'project' || scope === 'workspace' ? 'project' : 'user';
}

// 【補足】extensionManager を try の外で `let` 宣言しているのは、catch 側（警告付き完了時の
// スコープ保存）でも参照するため。生成前に失敗した場合は undefined のまま。
export async function handleInstall(args: InstallArgs) {
  const scope = normalizeScope(args.scope);
  let extensionManager: ExtensionManager | undefined;
  try {
    const installMetadata = await parseInstallSource(args.source);

    // 【補足】以下はオプションの組み合わせ検証。
    // - --ref / --auto-update は git・GitHub リリース・npm・アーカイブ URL 以外（ローカル、マーケットプレイス等）では不可。
    // - --ref は npm（@version で指定する）とアーカイブ URL でも不可。
    // - --registry は npm 専用で、指定されたらインストールメタデータに registryUrl として渡す。

    if (
      installMetadata.type !== 'git' &&
      installMetadata.type !== 'github-release' &&
      installMetadata.type !== 'npm' &&
      installMetadata.type !== 'archive-url'
    ) {
      if (args.ref || args.autoUpdate) {
        throw new Error(
          t(
            '--ref and --auto-update are not applicable for marketplace extensions.',
          ),
        );
      }
    }

    if (
      (installMetadata.type === 'npm' ||
        installMetadata.type === 'archive-url') &&
      args.ref
    ) {
      throw new Error(
        t(
          installMetadata.type === 'npm'
            ? '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).'
            : '--ref is not applicable for archive URL extensions.',
        ),
      );
    }

    if (installMetadata.type !== 'npm' && args.registry) {
      throw new Error(t('--registry is only applicable for npm extensions.'));
    }

    if (installMetadata.type === 'npm' && args.registry) {
      installMetadata.registryUrl = args.registry;
    }

    // 【補足】--consent 指定時は「何もせず即解決する Promise」を返す関数に差し替え、
    // セキュリティリスクの確認プロンプトを省略する（CI 等の非対話環境向け）。
    // それ以外は requestConsentOrFail に requestConsentNonInteractive を bind で部分適用し、
    // 同意しなければ例外になる関数を作る。
    const requestConsent = args.consent
      ? () => Promise.resolve()
      : requestConsentOrFail.bind(null, requestConsentNonInteractive);
    const workspaceDir = process.cwd();
    const settings = loadSettings(workspaceDir).merged;
    extensionManager = new ExtensionManager({
      workspaceDir,
      locale: getCurrentLanguage(),
      isWorkspaceTrusted: isWorkspaceTrusted(settings).isTrusted ?? true,
      requestConsent,
      requestChoicePlugin: requestChoicePluginNonInteractive,
      usageStatisticsEnabled: resolveUsageStatisticsEnabled(
        settings.privacy?.usageStatisticsEnabled,
      ),
      proxy: resolveExtensionTelemetryProxy(settings.proxy),
    });
    await extensionManager.refreshCache();

    // 【補足】installExtension の引数は位置引数で、(メタデータ, 同意関数, 設定入力関数=未指定,
    // cwd, 旧版の設定=未指定（新規インストール）, 初期の有効化範囲) の順。
    // project スコープならこのワークスペースのみで有効化、それ以外はユーザー全体で有効化する。
    const extension = await extensionManager.installExtension(
      {
        ...installMetadata,
        ref: args.ref,
        autoUpdate: args.autoUpdate,
        allowPreRelease: args.allowPreRelease,
      },
      requestConsent,
      undefined,
      workspaceDir,
      undefined,
      scope === 'project'
        ? { scope: 'workspace', workspacePath: workspaceDir }
        : { scope: 'user' },
    );
    if (args.scope) {
      try {
        extensionManager.setExtensionScope(extension.name, scope);
      } catch (scopeError) {
        writeStderrLine(
          `Warning: Extension installed, but failed to save scope preference: ${getErrorMessage(scopeError)}`,
        );
      }
    }
    writeStdoutLine(
      scope === 'project'
        ? t(
            'Extension "{{name}}" installed successfully and enabled for the current workspace.',
            { name: extension.name },
          )
        : t('Extension "{{name}}" installed successfully and enabled.', {
            name: extension.name,
          }),
    );
  } catch (error) {
    // 【補足】ExtensionCommittedWithWarningsError は「インストール自体は確定済みだが警告がある」
    // ことを示す。この場合は失敗扱いにせず、スコープ設定を保存してから警告だけ表示して正常終了する。
    // その他のエラーは stderr に出して終了コード 1。
    if (isExtensionCommittedWithWarningsError(error)) {
      if (args.scope && extensionManager) {
        try {
          extensionManager.setExtensionScope(error.identity.name, scope);
        } catch (scopeError) {
          writeStderrLine(
            `Warning: Extension installed, but failed to save scope preference: ${getErrorMessage(scopeError)}`,
          );
        }
      }
      writeStderrLine(`Warning: ${getErrorMessage(error)}`);
      return;
    }
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const installCommand: CommandModule = {
  command: 'install <source>',
  describe: t(
    'Installs an extension from a git repository URL, local path or archive, archive URL, npm package (name or @scope/name), or claude marketplace (marketplace-url:plugin-name).',
  ),
  builder: (yargs) =>
    yargs
      .positional('source', {
        describe: t(
          'The github URL, local path or archive, archive URL, or marketplace source (marketplace-url:plugin-name) of the extension to install.',
        ),
        type: 'string',
        demandOption: true,
      })
      .option('ref', {
        describe: t('The git ref to install from.'),
        type: 'string',
      })
      .option('auto-update', {
        describe: t('Enable auto-update for this extension.'),
        type: 'boolean',
      })
      .option('pre-release', {
        describe: t('Enable pre-release versions for this extension.'),
        type: 'boolean',
      })
      .option('registry', {
        describe: t('Custom npm registry URL (only for npm extensions).'),
        type: 'string',
      })
      .option('consent', {
        describe: t(
          'Acknowledge the security risks of installing an extension and skip the confirmation prompt.',
        ),
        type: 'boolean',
        default: false,
      })
      .option('scope', {
        describe: t(
          'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).',
        ),
        type: 'string',
        choices: ['user', 'project', 'workspace'],
      })
      .check((argv) => {
        if (!argv.source) {
          throw new Error(t('The source argument must be provided.'));
        }
        return true;
      }),
  handler: async (argv) => {
    await handleInstall({
      source: argv['source'] as string,
      ref: argv['ref'] as string | undefined,
      autoUpdate: argv['auto-update'] as boolean | undefined,
      allowPreRelease: argv['pre-release'] as boolean | undefined,
      consent: argv['consent'] as boolean | undefined,
      registry: argv['registry'] as string | undefined,
      scope: argv['scope'] as string | undefined,
    });
  },
};
