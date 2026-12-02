/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions ...` サブコマンド群の共通ヘルパー。
// - getExtensionManager(): 非対話 CLI 用に ExtensionManager を組み立てる（同意・選択は標準入力で行う）
// - resolveExtensionCommandScope(): --scope 文字列を SettingScope に正規化・検証する
// - extensionToOutputString(): `extensions list` 等で使う拡張機能 1 件分の表示文字列を作る
// 主な呼び出し元: ./list.ts, ./enable.ts, ./disable.ts, ./link.ts, ./update.ts, ./settings.ts,
// ./sources.ts、および packages/cli/src/commands/channel/runtime.ts。
// 対話 UI（TUI）側は config.getExtensionManager() で別のインスタンスを使うので、ここは CLI 専用。

import {
  ExtensionManager,
  redactUrlCredentials,
  getExtensionDisplayName,
  getExtensionDescription,
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
  type Extension,
} from '@qwen-code/qwen-code-core';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  requestConsentOrFail,
  requestConsentNonInteractive,
  requestChoicePluginNonInteractive,
} from './consent.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import * as os from 'node:os';
import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import { t, getCurrentLanguage } from '../../i18n/index.js';

// 【補足】カレントディレクトリをワークスペースとして設定（settings.json の統合結果）を読み込み、
// ExtensionManager を生成してキャッシュ（インストール済み拡張機能の一覧）を読み込んでから返す。
// - requestConsent: `.bind(null, requestConsentNonInteractive)` で第 1 引数を固定した部分適用。
//   インストール/更新時の同意確認を標準入力の Y/n で行う関数になる（Java のラムダで引数を束縛するのに近い）。
// - isWorkspaceTrusted: 信頼判定が未確定（undefined）なら `?? true` で信頼済み扱いにする。
// - usageStatisticsEnabled / proxy: テレメトリ送信の可否と経由するプロキシ。
export async function getExtensionManager(): Promise<ExtensionManager> {
  const workspaceDir = process.cwd();
  const settings = loadSettings(workspaceDir).merged;
  const extensionManager = new ExtensionManager({
    workspaceDir,
    locale: getCurrentLanguage(),
    requestConsent: requestConsentOrFail.bind(
      null,
      requestConsentNonInteractive,
    ),
    requestChoicePlugin: requestChoicePluginNonInteractive,
    isWorkspaceTrusted: isWorkspaceTrusted(settings).isTrusted ?? true,
    usageStatisticsEnabled: resolveUsageStatisticsEnabled(
      settings.privacy?.usageStatisticsEnabled,
    ),
    proxy: resolveExtensionTelemetryProxy(settings.proxy),
  });
  await extensionManager.refreshCache();
  return extensionManager;
}

// 【補足】CLI から指定可能なスコープは User と Workspace のみ。System / SystemDefaults は
// 拡張機能の有効化設定では非対応（ExtensionManager 側でも例外になる）。
const EXTENSION_COMMAND_SCOPES = [SettingScope.User, SettingScope.Workspace];

function extensionCommandScopesList(): string {
  return EXTENSION_COMMAND_SCOPES.map((s) => s.toLowerCase()).join(', ');
}

// 【補足】--scope の文字列を大文字小文字を無視して SettingScope に変換する。
// 未指定（undefined / 空文字）なら User を返し、該当しなければ使用可能な値を列挙した例外を投げる。
// 各コマンドの yargs check() と handler の両方から呼ばれる。
export function resolveExtensionCommandScope(
  scope: string | undefined,
): SettingScope {
  if (!scope) {
    return SettingScope.User;
  }

  const normalized = scope.toLowerCase();
  const matched = EXTENSION_COMMAND_SCOPES.find(
    (candidate) => candidate.toLowerCase() === normalized,
  );
  if (matched) {
    return matched;
  }

  throw new Error(
    t('Invalid scope: {{scope}}. Please use one of {{scopes}}.', {
      scope,
      scopes: extensionCommandScopesList(),
    }),
  );
}

// 【補足】拡張機能 1 件の詳細を複数行テキストにする。先頭の ✓/✗ はワークスペース（workspaceDir）で
// 有効かどうか。User 側の有効判定はホームディレクトリをパスとして問い合わせる。
// inline=true なら ✓/✗ を省く。インストール元 URL は redactUrlCredentials() で認証情報を伏せ、
// 説明文は stripAnsi() で ANSI エスケープを除去する（第三者由来の文字列で端末表示を乱されないため）。
// 以降はコンテキストファイル・コマンド・スキル・エージェント・ワークフロー・MCP サーバーを
// 存在する場合のみ列挙する。呼び出し元: ./list.ts。
export function extensionToOutputString(
  extension: Extension,
  extensionManager: ExtensionManager,
  workspaceDir: string,
  inline = false,
): string {
  const cwd = workspaceDir;
  const userEnabled = extensionManager.isEnabled(
    extension.config.name,
    os.homedir(),
  );
  const workspaceEnabled = extensionManager.isEnabled(
    extension.config.name,
    cwd,
  );

  const status = workspaceEnabled ? chalk.green('✓') : chalk.red('✗');
  const locale = getCurrentLanguage();
  const displayLabel = getExtensionDisplayName(extension, locale);
  let output = `${inline ? '' : status} ${displayLabel} (${extension.config.version})`;
  const desc = getExtensionDescription(extension, locale);
  if (desc) {
    output += `\n ${t('Description:')} ${stripAnsi(desc)}`;
  }
  output += `\n ${t('Path:')} ${extension.path}`;
  if (extension.installMetadata) {
    output += `\n ${t('Source:')} ${redactUrlCredentials(extension.installMetadata.source)} (${t('Type:')} ${extension.installMetadata.type})`;
    if (extension.installMetadata.originSource) {
      output += `\n ${t('Origin:')} ${extension.installMetadata.originSource}`;
    }
    if (extension.installMetadata.ref) {
      output += `\n ${t('Ref:')} ${extension.installMetadata.ref}`;
    }
    if (extension.installMetadata.releaseTag) {
      output += `\n ${t('Release tag:')} ${extension.installMetadata.releaseTag}`;
    }
  }
  output += `\n ${t('Enabled (User):')} ${userEnabled}`;
  output += `\n ${t('Enabled (Workspace):')} ${workspaceEnabled}`;
  if (extension.contextFiles.length > 0) {
    output += `\n ${t('Context files:')}`;
    extension.contextFiles.forEach((contextFile) => {
      output += `\n  ${contextFile}`;
    });
  }
  if (extension.commands && extension.commands.length > 0) {
    output += `\n ${t('Commands:')}`;
    extension.commands.forEach((command) => {
      output += `\n  /${command}`;
    });
  }
  if (extension.skills && extension.skills.length > 0) {
    output += `\n ${t('Skills:')}`;
    extension.skills.forEach((skill) => {
      output += `\n  ${skill.name}`;
    });
  }
  if (extension.agents && extension.agents.length > 0) {
    output += `\n ${t('Agents:')}`;
    extension.agents.forEach((agent) => {
      output += `\n  ${agent.name}`;
    });
  }
  if (extension.workflows && extension.workflows.length > 0) {
    output += `\n ${t('Workflows:')}`;
    extension.workflows.forEach((workflow) => {
      output += `\n  /${workflow.name}`;
    });
  }
  if (extension.config.mcpServers) {
    output += `\n ${t('MCP servers:')}`;
    Object.keys(extension.config.mcpServers).forEach((key) => {
      output += `\n  ${key}`;
    });
  }
  return output;
}
