/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: powershell_tool 機能ゲート（./powerShellTool.ts）のテスト。
// Windows で Bash ツールの代わりに PowerShell ツールを公開するかを QCS（リモート設定）で決めるゲートで、
// 利用元は tools/powerShellFeatureGate.ts。値の形式（boolean / JSON / オブジェクト）の受け付け、
// 不正値で直前の有効値を保持すること、トップレベルの null だけは「明示的な無効」として扱うことを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】設定サービス（../index.js）をモック化。モックオブジェクト自体をモジュールの中身として返している。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));
vi.mock('../index.js', () => mocks);
import {
  _resetPowerShellToolFeatureGateForTesting,
  hasPowerShellToolQcsValue,
  isPowerShellToolQcsEnabled,
  POWERSHELL_TOOL_FEATURE_GATE,
  registerPowerShellToolFeature,
} from './powerShellTool.js';

vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

describe('config-service/features/powerShellTool', () => {
  let onChange: (value: unknown) => void;
  // 【補足】購読コールバックを onChange に保存し、モジュール内の状態を _resetPowerShellToolFeatureGateForTesting() で初期化する。
  beforeEach(() => {
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    mocks.subscribeConfigValue.mockImplementation(
      (_key: string, listener: (value: unknown) => void) => {
        onChange = listener;
        return () => {};
      },
    );
    _resetPowerShellToolFeatureGateForTesting();
  });

  // 【補足】登録直後は値を受け取っていないので無効で、hasPowerShellToolQcsValue()（QCS から値を受け取ったか）も false。
  it('registers disabled by default', () => {
    registerPowerShellToolFeature();
    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      POWERSHELL_TOOL_FEATURE_GATE,
      expect.any(Function),
    );
    expect(isPowerShellToolQcsEnabled()).toBe(false);
    expect(hasPowerShellToolQcsValue()).toBe(false);
  });

  // 【補足】true、JSON 文字列 '{"enabled":false}'、{ enabled: true } のいずれの形式でも反映されることを確認する。
  it('accepts boolean, JSON, and object gate payloads', () => {
    registerPowerShellToolFeature();
    onChange(true);
    expect(isPowerShellToolQcsEnabled()).toBe(true);
    onChange('{"enabled":false}');
    expect(isPowerShellToolQcsEnabled()).toBe(false);
    onChange({ enabled: true });
    expect(isPowerShellToolQcsEnabled()).toBe(true);
    expect(hasPowerShellToolQcsValue()).toBe(true);
  });

  // 【補足】解釈できない値（'not-json'）は無視し、直前の有効値（true）を保持することを確認する。
  it('keeps the last valid value for malformed payloads', () => {
    registerPowerShellToolFeature();
    onChange(true);
    onChange('not-json');
    expect(isPowerShellToolQcsEnabled()).toBe(true);
  });

  // 【補足】enabled が null や欠落しているオブジェクトも「使える値が無い」とみなし、直前の有効値を保持することを確認する。
  it('keeps the last valid value for objects without a usable enabled field', () => {
    registerPowerShellToolFeature();
    onChange(true);
    onChange({ enabled: null });
    expect(isPowerShellToolQcsEnabled()).toBe(true);
    onChange({});
    expect(isPowerShellToolQcsEnabled()).toBe(true);
  });

  // 【補足】getConfigValue() で読めた値（true）は保持され、その後ソースから値が取れなくなっても（undefined）有効のままであることを確認する。
  it('reads the current source value and retains it when unavailable', () => {
    mocks.getConfigValue.mockReturnValue(true);
    expect(isPowerShellToolQcsEnabled()).toBe(true);
    mocks.getConfigValue.mockReturnValue(undefined);
    registerPowerShellToolFeature();
    onChange(undefined);
    expect(isPowerShellToolQcsEnabled()).toBe(true);
  });

  // 【補足】トップレベルの null は「値なし」ではなく明示的な無効として扱われることを確認する（undefined との違いに注意）。
  it('treats a top-level null payload as disabled', () => {
    registerPowerShellToolFeature();
    onChange(true);
    onChange(null);
    expect(isPowerShellToolQcsEnabled()).toBe(false);
  });
});
