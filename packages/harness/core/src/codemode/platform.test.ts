/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCodeModeSupported } from './settings.js';

// 【補足】このファイルの役割: settings.ts の isCodeModeSupported() のテスト。
// CodeMode（スクリプトでツールを組み合わせて実行する機能）は対応 OS（darwin / linux / win32）と
// CPU（x64 / arm64）でのみ有効にし、HarmonyOS（OHOS）ビルドでは無効にする。
// 非対応環境で機能を有効と宣伝してしまうと、実行時に失敗するため、その判定を固定している。
// vi.stubEnv() は process.env を一時的に書き換えるモック。afterEach で毎回元に戻す。
afterEach(() => vi.unstubAllEnvs());

describe('CodeMode platform availability', () => {
  // 【補足】3 つの対応 OS それぞれで x64 / arm64 が対応扱いになること（CLI_OHOS_BUILD は未設定にする）。
  it.each(['darwin', 'linux', 'win32'] as const)(
    'supports %s on x64 and arm64',
    (platform) => {
      vi.stubEnv('CLI_OHOS_BUILD', undefined);
      expect(isCodeModeSupported(platform, 'x64')).toBe(true);
      expect(isCodeModeSupported(platform, 'arm64')).toBe(true);
    },
  );
  // 【補足】HarmonyOS のランタイムは process.platform が 'linux' を返すため、OS 名では区別できない。
  // ビルド時フラグ CLI_OHOS_BUILD=true で除外されることを確認する。
  it('excludes HarmonyOS even when its runtime identifies as Linux', () => {
    vi.stubEnv('CLI_OHOS_BUILD', 'true');
    expect(isCodeModeSupported('linux', 'arm64')).toBe(false);
  });
  // 【補足】FreeBSD や 32 ビット CPU（arm / ia32）など対象外の組み合わせは false になること。
  it('does not advertise unsupported OS or CPU targets', () => {
    vi.stubEnv('CLI_OHOS_BUILD', undefined);
    expect(isCodeModeSupported('freebsd', 'x64')).toBe(false);
    expect(isCodeModeSupported('linux', 'arm')).toBe(false);
    expect(isCodeModeSupported('win32', 'ia32')).toBe(false);
  });
});
