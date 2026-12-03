/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/core';
import { getRuntimeDefaultValue } from './runtimeSettingsUtils.js';

// 【補足】このファイルの役割: getRuntimeDefaultValue()（./runtimeSettingsUtils.ts）の単体テスト。
// 設定スキーマ上で runtimeDefaultSource が指定された一部の設定（自動メモリ、dream など）は、
// 既定値が静的な値ではなく実行時の Config の状態で決まる。設定画面（ui/components/SettingsDialog.tsx）が
// 「未設定時に表示する既定値」を求めるときに使われる。
// 【補足】Config のフェイク。自動メモリのプロジェクトスコープは有効、ユーザースコープは無効、dream は有効。

function createConfig(): Config {
  return {
    isAutoMemoryProjectScopeEnabled: () => true,
    isAutoMemoryUserScopeEnabled: () => false,
    getDreamSettings: () => ({ enabled: true }),
    isSdkMemoryRequestActive: () => false,
    isInteractive: () => true,
  } as unknown as Config;
}

describe('getRuntimeDefaultValue', () => {
  // 【補足】runtimeDefaultSource を持つ設定は、フェイク Config の値がそのまま既定値として返ることを確認する。
  it('uses schema metadata to resolve runtime-owned defaults', () => {
    const config = createConfig();

    expect(getRuntimeDefaultValue('autoMemoryEnabled', config)).toBe(true);
    expect(
      getRuntimeDefaultValue('autoMemoryUserScopeEnabled', config),
    ).toBe(false);
    expect(getRuntimeDefaultValue('dream.enabled', config)).toBe(true);
  });

  // 【補足】通常の設定（スキーマの静的な default で決まるもの）には undefined を返し、
  // 呼び出し側が通常の既定値の処理を使うことを確認する。
  it('leaves ordinary schema defaults to the normal settings path', () => {
    expect(
      getRuntimeDefaultValue('promptSuggestionEnabled', createConfig()),
    ).toBeUndefined();
  });
});
