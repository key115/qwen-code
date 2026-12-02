/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getPackageJson } from './package.js';

export async function getCliVersion(): Promise<string> {
  const pkgJson = await getPackageJson();
  return process.env['CLI_VERSION'] || pkgJson?.version || 'unknown';
}

/**
 * Format the version for display. Real semver releases get a "v" prefix
 * ("v0.19.4"); a non-semver fallback such as "unknown" (from getCliVersion when
 * the package version can't be resolved) is shown as-is so we never render a
 * bogus "vunknown".
 *
 * 日本語
 * 表示用にバージョンを整形する。有効な semver のリリースには "v" を付ける（"v0.19.4"）。
 * パッケージのバージョンを解決できず getCliVersion が返す "unknown" など、
 * semver でない代替値はそのまま表示し、"vunknown" などを表示しない。
 */
export function formatVersionLabel(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}
