/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Reading and checking the `mcpServers` of the user settings file. */
// ユーザー設定ファイルの `mcpServers` を読み取り、検証する。
// 【補足】このファイルの役割: デーモンの MCP 管理 API がユーザー設定（~/.qwen/settings.json 等）
// の mcpServers を扱うための補助関数群。読み取り可否の確認、変数展開前の生データ取得、
// 楽観的排他制御用のバージョン（ハッシュ）計算、保存前の設定検証を提供する。
// 利用先: 同ディレクトリの writes.ts / queries.ts / poolSync.ts / authorization.ts / daemonMcpService.ts。

import { createHash } from 'node:crypto';
import { isRecord, resolveMcpTransportType } from '@qwen-code/core';
import type { LoadedSettings } from '../../../config/settings.js';
import { skipInvalidMcpServerConfigs } from '../../../config/settingsCompatibility.js';
import { DaemonMcpError } from './errors.js';

/** Throws when the user settings file could not be read. */
// ユーザー設定ファイルを読み取れなければ例外を投げる。
export function requireReadable(settings: LoadedSettings): LoadedSettings {
  if (settings.isUserSettingsLoadRejected()) {
    throw new DaemonMcpError(
      'SETTINGS_UNREADABLE',
      'User settings could not be read; fix the file and try again.',
    );
  }
  return settings;
}

/** `mcpServers` as written in the user settings file (variables unexpanded). */
// ユーザー設定ファイルに書かれたままの `mcpServers`。変数は展開しない。
export function rawUserMcpServers(
  settings: LoadedSettings,
): Record<string, unknown> {
  const raw = (settings.user.originalSettings as Record<string, unknown>)[
    'mcpServers'
  ];
  return isRecord(raw) ? raw : {};
}

/** sha256 of the canonical `mcpServers` JSON: insensitive to key order. */
// 正規化した `mcpServers` の JSON の sha256。キーの順序に依存しない。
// 【補足】このハッシュはバージョン番号として使われ、書き込み時に「読んだ時から設定が
// 変わっていないか」を確かめる楽観的ロック（VERSION_CONFLICT エラー。writes.ts）に利用される。
export function mcpConfigVersion(mcpServers: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(mcpServers ?? {}))
    .digest('hex');
}

// 【補足】オブジェクトのキーを再帰的にソートした JSON 文字列を作る（正規化 JSON）。
// 同じ内容ならキーの並び順が違っても同じ文字列＝同じハッシュになる。
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Why an entry cannot be saved or loaded, one line per problem; empty when it
 * can. The settings loader's rules, plus a transport settings can hold.
 */
// 項目を保存または読み込めない理由を、問題１つにつき１行で示す。問題がなければ空。
// 設定ローダーの規則に加えて、設定に保存できる通信方式かを調べる。
export function configIssues(configKey: string, config: unknown): string[] {
  // 【補足】設定ローダーの検証関数 skipInvalidMcpServerConfigs() を再利用するため、
  // 1 件だけ入った mcpServers を持つ仮の設定（probe）を作って通す。structuredClone は
  // 深いコピーで、検証処理が元の config を変更しても影響しないようにする。
  if (!isRecord(config)) return ['config must be an object.'];
  const probe = { mcpServers: { [configKey]: structuredClone(config) } };
  const skipped = skipInvalidMcpServerConfigs(probe);
  if (skipped.length > 0) return skipped.map((entry) => entry.reason);
  const transport = resolveMcpTransportType(config);
  if (transport === undefined) {
    return ['config needs a command (stdio) or a url.'];
  }
  if (transport === 'sdk-hosted') {
    return ['SDK-hosted servers cannot be saved to settings.'];
  }
  return [];
}
