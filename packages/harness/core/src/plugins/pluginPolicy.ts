/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組織ポリシー（設定の plugins.blockedMarketplaces）によって
// プラグインが強制的に使えないかを判定する。マーケットプレイス名の比較は大文字小文字を区別しない。
// 呼び出し元: management/pluginEnableDisable.ts、management/pluginInstallationHelpers.ts、
// management/pluginRuntimeState.ts（一覧表示からブロック対象を除外）など。

// 【補足】ブロック対象マーケットプレイス名の一覧を小文字化し、重複を除いた配列で返す。
// 引数が undefined なら空配列。
export function getEffectiveBlockedMarketplaces(
  blockedMarketplaces: readonly string[] | undefined,
): string[] {
  const effective = new Map<string, string>();

  for (const marketplace of blockedMarketplaces ?? []) {
    const normalized = marketplace.toLowerCase();
    effective.set(normalized, normalized);
  }
  return Array.from(effective.values());
}

/**
 * Check if a plugin is force-disabled by policy.
 *
 * 日本語
 * プラグインがポリシーによって強制無効化されているかを調べる。
 *
 * @param pluginId - Plugin identifier (e.g., "my-plugin@marketplace") （プラグイン ID。例: "my-plugin@marketplace"）
 * @param settings - Merged settings object (or just the plugins section) （マージ済み設定オブジェクト。plugins セクションだけでも可）
 */
export function isPluginBlockedByPolicy(
  pluginId: string,
  settings: {
    plugins?: {
      disabled?: string[];
      blockedMarketplaces?: string[];
    };
  },
): boolean {
  const pluginsConfig = settings.plugins;
  if (!pluginsConfig) return false;

  // NOTE: plugins.disabled[] is the normal user toggle list managed by
  // setPluginEnabledOp — it is NOT an organization policy.  Treating it
  // as a block here would prevent re-enabling any previously disabled
  // plugin (the policy check fires before the mutation that removes the
  // entry from disabled[]).  Only blockedMarketplaces is a true policy.
  // 注意: plugins.disabled[] は setPluginEnabledOp が管理する通常のユーザー用オン/オフ一覧であり、
  // 組織ポリシーではない。ここでそれをブロック扱いにすると、一度無効化したプラグインを二度と
  // 有効化できなくなる（disabled[] からエントリを消す変更より先にポリシーチェックが走るため）。
  // 本当のポリシーは blockedMarketplaces だけである。

  // Check blocked marketplaces
  // ブロック対象のマーケットプレイスかを確認する（ID の最後の '@' より後ろをマーケットプレイス名とみなす）
  const atIndex = pluginId.lastIndexOf('@');
  const effectiveBlockedMarketplaces = getEffectiveBlockedMarketplaces(
    pluginsConfig.blockedMarketplaces,
  );
  if (atIndex > 0 && effectiveBlockedMarketplaces.length) {
    const marketplace = pluginId.slice(atIndex + 1);
    if (effectiveBlockedMarketplaces.includes(marketplace.toLowerCase())) {
      return true;
    }
  }

  return false;
}
