/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bundledMode.ts の isBunVirtualPath() の単体テスト。
// Bun でコンパイルした単一実行ファイルでは、同梱されたエントリーモジュールが仮想パス /$bunfs/ 配下に見える。
// isInBundledMode() はこの判定を使って「スタンドアロン実行ファイルとして動いているか」を見分ける。
import { describe, expect, it } from 'vitest';
import { isBunVirtualPath } from './bundledMode.js';

describe('bundledMode', () => {
  // 【補足】/$bunfs/ で始まるパスだけ true、通常のパスや undefined は false になることを確認する。
  it('recognizes Bun compiled virtual entry paths', () => {
    expect(isBunVirtualPath('/$bunfs/root/index.js')).toBe(true);
    expect(isBunVirtualPath('/usr/local/lib/qwen/index.js')).toBe(false);
    expect(isBunVirtualPath(undefined)).toBe(false);
  });
});
