/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧形式（ソース文字列形式）のマーケットプレイス名を正式名に移行する処理の
// 最上位の調整役（オーケストレーター）。低レベル処理は ../legacyPluginIdentityMigration.ts にあり、
// ここではそれに加えて settings（enabledPlugins / pluginConfigs / extraKnownMarketplaces / blockedMarketplaces）
// 内の参照も書き換える。
// 主な呼び出し元: packages/harness/cli/src/ui/hooks/usePluginStartupChecks.ts（CLI 起動時のプラグインチェック）。

import {
  commitLegacyMarketplaceAliases,
  discoverLegacyMarketplaceAliases,
  migrateInstalledPluginIds,
  type LegacyMarketplaceAliases,
} from '../legacyPluginIdentityMigration.js';
import { buildPluginId, parsePluginIdentifier } from '../pluginIdentifier.js';
import { runLogger } from '../../utils/runLogger.js';

import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
} from '@qwen-code/resource';

// 【補足】移行対象の、ファイルに保存される settings スコープ（user / project / local）。
const PERSISTED_SCOPES: LoadableSettingScope[] = [
  SettingScope.User,
  SettingScope.Project,
  SettingScope.Local,
];

/**
 * Normalize legacy source-shaped marketplace identities before startup
 * reconciliation can materialize them again.
 *
 * Installed state and settings are migrated first. The known-marketplace key
 * is committed last so any interrupted/failed migration remains discoverable
 * and can be retried on the next startup.
 *
 * 日本語
 * 起動時の reconcile が旧形式（取得元の形をした）マーケットプレイスの識別子を再び実体化してしまう前に、それらを正規化する。
 *
 * インストール状態と settings を先に移行する。既知マーケットプレイス（known_marketplaces.json）のキーは
 * 最後に確定させるので、移行が中断・失敗しても次回起動時に再発見して再試行できる。
 * 【補足】戻り値は何か変更したかどうか。途中の保存失敗は例外を投げる（呼び出し側で起動時の警告等として扱う）。
 */
export async function migrateLegacyPluginIdentities(
  settings: LoadedSettings,
): Promise<boolean> {
  const aliases = await discoverLegacyMarketplaceAliases();
  if (Object.keys(aliases).length === 0) return false;

  const installed = migrateInstalledPluginIds(aliases);
  if (!installed.success) {
    throw new Error(
      'Legacy plugin identity migration could not update installed plugin state',
    );
  }

  const settingsChanged = migrateSettingsReferences(settings, aliases);
  const marketplaces = commitLegacyMarketplaceAliases(aliases);
  if (!marketplaces.success) {
    throw new Error(
      'Legacy plugin identity migration could not update known marketplaces',
    );
  }

  const changed = installed.changed || settingsChanged || marketplaces.changed;
  if (changed) {
    const summary = Object.entries(aliases)
      .map(([legacy, canonical]) => `"${legacy}" → "${canonical}"`)
      .join(', ');
    runLogger.log(`[PluginMigration] Normalized legacy identities: ${summary}`);
  }
  return changed;
}

// 【補足】各スコープの settings について、プラグイン ID やマーケットプレイス名を含む 4 つの項目を書き換える。
// mutateScope のコールバック内でまとめて変更し、1 回で保存する。`changed ||= x` は `changed = changed || x` の短縮形。
function migrateSettingsReferences(
  settings: LoadedSettings,
  aliases: LegacyMarketplaceAliases,
): boolean {
  let changed = false;

  for (const scope of PERSISTED_SCOPES) {
    let scopeChanged = false;
    const success = settings.mutateScope(scope, (editor) => {
      const scoped = editor.get([]) as Record<string, unknown>;
      const enabledPlugins = rewritePluginIdRecord(
        scoped['enabledPlugins'] as Record<string, boolean> | undefined,
        aliases,
      );
      if (enabledPlugins) {
        editor.set('enabledPlugins', enabledPlugins);
        scopeChanged = true;
      }

      const pluginConfigs = rewritePluginIdRecord(
        scoped['pluginConfigs'] as Record<string, unknown> | undefined,
        aliases,
      );
      if (pluginConfigs) {
        editor.set('pluginConfigs', pluginConfigs);
        scopeChanged = true;
      }

      const extraKnownMarketplaces = rewriteMarketplaceRecord(
        scoped['extraKnownMarketplaces'] as Record<string, unknown> | undefined,
        aliases,
      );
      if (extraKnownMarketplaces) {
        editor.set('extraKnownMarketplaces', extraKnownMarketplaces);
        scopeChanged = true;
      }

      const blockedMarketplaces = rewriteMarketplaceList(
        scoped['blockedMarketplaces'] as string[] | undefined,
        aliases,
      );
      if (blockedMarketplaces) {
        editor.set('blockedMarketplaces', blockedMarketplaces);
        scopeChanged = true;
      }
    });
    if (!success) {
      throw new Error(
        'Legacy plugin identity migration could not save settings',
      );
    }
    changed ||= scopeChanged;
  }

  return changed;
}

// 【補足】キーがプラグイン ID（"name@旧マーケットプレイス名"）のレコードを、正式名の ID に付け替える。
// 正式名の ID がすでにあればそちらを優先（上書きしない）。変更が無ければ null を返し、保存を省略させる。
function rewritePluginIdRecord<T>(
  record: Record<string, T> | undefined,
  aliases: LegacyMarketplaceAliases,
): Record<string, T> | null {
  if (!record) return null;
  const next = { ...record };
  let changed = false;

  for (const pluginId of Object.keys(record)) {
    const { name, marketplace } = parsePluginIdentifier(pluginId);
    if (!marketplace || !aliases[marketplace]) continue;
    const canonicalId = buildPluginId(name, aliases[marketplace]);
    if (!(canonicalId in next)) next[canonicalId] = record[pluginId];
    delete next[pluginId];
    changed = true;
  }

  return changed ? next : null;
}

// 【補足】キーがマーケットプレイス名のレコード（extraKnownMarketplaces）の旧キーを正式名に付け替える。
function rewriteMarketplaceRecord<T>(
  record: Record<string, T> | undefined,
  aliases: LegacyMarketplaceAliases,
): Record<string, T> | null {
  if (!record) return null;
  const next = { ...record };
  let changed = false;

  for (const [legacyName, canonicalName] of Object.entries(aliases)) {
    if (!(legacyName in next)) continue;
    if (!(canonicalName in next)) next[canonicalName] = next[legacyName];
    delete next[legacyName];
    changed = true;
  }

  return changed ? next : null;
}

// 【補足】マーケットプレイス名の配列（blockedMarketplaces）を正式名に置換し、Set で重複を除く。
function rewriteMarketplaceList(
  marketplaces: string[] | undefined,
  aliases: LegacyMarketplaceAliases,
): string[] | null {
  if (!marketplaces) return null;
  let changed = false;
  const normalized = marketplaces.map((marketplace) => {
    const canonical = aliases[marketplace];
    if (!canonical) return marketplace;
    changed = true;
    return canonical;
  });
  if (!changed) return null;
  return [...new Set(normalized)];
}
