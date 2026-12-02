/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtendedSystemInfo } from './systemInfo.js';
import { t } from '../i18n/index.js';
import {
  findProviderByCredentials,
  resolveMetadataKey,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: ./systemInfo.ts が収集したシステム情報（ExtendedSystemInfo）を、
// 画面表示用の「ラベル + 値」の配列に整形する。値が空の項目は表示しない。
// 主な呼び出し元: components/AboutBox.tsx（/about の表示）、opentui/dialogs-settings.tsx、
// commands/bugCommand.ts（/bug の報告本文）。redactProxy は opentui/item-projection.ts からも使われる。

/**
 * Field configuration for system information display
 * （システム情報表示用のフィールド設定）
 */
export interface SystemInfoField {
  label: string;
  key: keyof ExtendedSystemInfo;
}

// 【補足】実際に表示する 1 行分（翻訳済みラベルと整形済みの値）。
export interface SystemInfoDisplayField {
  label: string;
  value: string;
}

// 【補足】表示順に各フィールドを組み立てる。t() は i18n の翻訳関数（ラベルを表示言語に変換）。
// 'LSP' は固有名なので翻訳しない。Fast Model が未設定ならメインモデルを表示する。
export function getSystemInfoFields(
  info: ExtendedSystemInfo,
): SystemInfoDisplayField[] {
  const fields: SystemInfoDisplayField[] = [];

  addField(fields, t('Qwen Code'), formatCliVersion(info));
  addField(fields, t('Runtime'), formatRuntime(info));
  addField(fields, t('IDE Client'), info.ideClient);
  addField(fields, 'LSP', info.lspStatus ?? '');
  addField(fields, t('OS'), formatOs(info));
  addField(fields, t('Auth'), formatAuth(info));
  addField(fields, t('Base URL'), formatBaseUrl(info));
  addField(fields, t('Model'), info.modelVersion);
  addField(fields, t('Fast Model'), info.fastModel || info.modelVersion);
  addField(fields, t('Agent Loop'), info.agentLoop ?? '');
  addField(fields, t('Session ID'), info.sessionId);
  addField(fields, t('Sandbox'), info.sandboxEnv);
  addField(fields, t('Proxy'), formatProxy(info.proxy));
  addField(fields, t('Memory Usage'), info.memoryUsage);

  return fields;
}

// 【補足】値が空文字のときは追加しない（未取得の情報を空欄で表示しないため）。
function addField(
  fields: SystemInfoDisplayField[],
  label: string,
  value: string,
): void {
  if (value) {
    fields.push({ label, value });
  }
}

function formatCliVersion(info: ExtendedSystemInfo): string {
  if (!info.cliVersion) {
    return '';
  }
  if (!info.gitCommit) {
    return info.cliVersion;
  }
  return `${info.cliVersion} (${info.gitCommit})`;
}

function formatRuntime(info: ExtendedSystemInfo): string {
  if (!info.nodeVersion && !info.npmVersion) {
    return '';
  }
  const node = info.nodeVersion ? `Node.js ${info.nodeVersion}` : '';
  const npm = info.npmVersion ? `npm ${info.npmVersion}` : '';
  return joinParts([node, npm], ' / ');
}

function formatOs(info: ExtendedSystemInfo): string {
  return joinParts(
    [info.osPlatform, info.osArch, formatOsRelease(info.osRelease)],
    ' ',
  ).trim();
}

function formatOsRelease(release: string): string {
  if (!release) {
    return '';
  }
  return `(${release})`;
}

// 【補足】認証方式の表示名を決める。判定順は
// 1. 'qwen-subscription' → "Qwen Subscription"
// 2. Base URL と API キーの環境変数名から既知のプロバイダー（コア側の管理プロバイダー定義）に一致すれば
//    そのプロバイダー名
// 3. 'oauth' で始まる、または 'qwen-oauth' → "Qwen OAuth"
// 4. それ以外 → "API Key - <認証種別>"
function formatAuth(info: ExtendedSystemInfo): string {
  if (!info.selectedAuthType) {
    return '';
  }

  if (info.selectedAuthType === 'qwen-subscription') {
    return 'Qwen Subscription';
  }

  const managedProvider = findProviderByCredentials(
    info.baseUrl,
    info.apiKeyEnvKey,
  );
  if (managedProvider && resolveMetadataKey(managedProvider)) {
    return t(managedProvider.label);
  }

  if (
    info.selectedAuthType.startsWith('oauth') ||
    info.selectedAuthType === 'qwen-oauth'
  ) {
    return 'Qwen OAuth';
  }

  return `API Key - ${info.selectedAuthType}`;
}

// 【補足】OAuth 認証（'oauth' で始まる、または 'qwen-oauth'）では Base URL を表示しない
// （【推測】ユーザーが指定した値ではなく、表示しても意味が薄いため）。
function formatBaseUrl(info: ExtendedSystemInfo): string {
  if (!info.selectedAuthType || !info.baseUrl) {
    return '';
  }

  if (
    info.selectedAuthType.startsWith('oauth') ||
    info.selectedAuthType === 'qwen-oauth'
  ) {
    return '';
  }

  return info.baseUrl;
}

function formatProxy(proxy?: string): string {
  if (!proxy) {
    return 'no proxy';
  }
  return redactProxy(proxy);
}

// 【補足】プロキシ URL に含まれる認証情報（http://user:pass@host のユーザー名・パスワード）を
// "***" に置き換える。/bug の報告などに秘密情報が漏れないようにするためのセキュリティ対策。
// URL として解析できない文字列の場合は、正規表現で "//...@" 部分をまとめて伏せ字にするフォールバックを行う。
export function redactProxy(proxy: string): string {
  try {
    const url = new URL(proxy);
    if (url.username || url.password) {
      url.username = url.username ? '***' : '';
      url.password = url.password ? '***' : '';
    }
    return url.toString();
  } catch {
    return proxy.replace(/\/\/[^/]*@/, '//***@');
  }
}

function joinParts(parts: string[], separator: string): string {
  return parts.filter((part) => part).join(separator);
}
