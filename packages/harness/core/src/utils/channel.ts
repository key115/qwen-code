/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Portions derived from vybestack/llxprt-code (Apache-2.0),
 * Copyright 2025 Vybestack LLC. See NOTICE for attribution details.
 */

import { getPackageJson } from './package.js';

// 【補足】このファイルの役割: package.json の version 文字列から、実行中の CLI のリリースチャネル
// （nightly / preview / stable）を判定する。
// - 判定規則: version に 'nightly' を含む、または version が取れない → NIGHTLY、'preview' を含む → PREVIEW、それ以外 → STABLE。
// - 結果は cwd ごとに Map でキャッシュし、package.json の再読み込みを避ける。
// - チャネルにより更新確認や実験的機能の有効化などの挙動を切り替える用途を想定【推測】。

// 【補足】TypeScript の文字列 enum。Java の enum と似ているが、実体は各メンバーが文字列値を持つオブジェクト。
export enum ReleaseChannel {
  NIGHTLY = 'nightly',
  PREVIEW = 'preview',
  STABLE = 'stable',
}

const cache = new Map<string, ReleaseChannel>();

/**
 * Clears the cache for testing purposes.
 *
 * 日本語
 * テスト用にキャッシュを消去する。
 *
 * @private
 */
export function _clearCache() {
  cache.clear();
}

export async function getReleaseChannel(cwd: string): Promise<ReleaseChannel> {
  // 【補足】末尾の `!`（非 null アサーション）は「has() で確認済みなので undefined ではない」とコンパイラに伝える記法。
  if (cache.has(cwd)) {
    return cache.get(cwd)!;
  }

  const packageJson = await getPackageJson(cwd);
  const version = packageJson?.version ?? '';

  let channel: ReleaseChannel;
  if (version.includes('nightly') || version === '') {
    channel = ReleaseChannel.NIGHTLY;
  } else if (version.includes('preview')) {
    channel = ReleaseChannel.PREVIEW;
  } else {
    channel = ReleaseChannel.STABLE;
  }
  cache.set(cwd, channel);
  return channel;
}

export async function isNightly(cwd: string): Promise<boolean> {
  return (await getReleaseChannel(cwd)) === ReleaseChannel.NIGHTLY;
}

export async function isPreview(cwd: string): Promise<boolean> {
  return (await getReleaseChannel(cwd)) === ReleaseChannel.PREVIEW;
}

export async function isStable(cwd: string): Promise<boolean> {
  return (await getReleaseChannel(cwd)) === ReleaseChannel.STABLE;
}
