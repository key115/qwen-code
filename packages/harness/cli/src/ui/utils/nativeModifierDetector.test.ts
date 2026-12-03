/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: nativeModifierDetector.ts のテスト。macOS では、修飾キー（Shift / Ctrl / Alt / Cmd）が
// 今押されているかをネイティブアドオン（C 言語で書いた拡張モジュール modifiers.node）で OS に直接問い合わせる。
// Terminal.app は Shift+Enter と Enter を同じバイト列で送るため、端末入力だけでは区別できないことへの対策
// （contexts/KeypressContext.tsx で使われる）。実際のキーの状態は実行時に変わるので、値ではなく型だけを確認する。
import { describe, expect, it } from 'vitest';
import {
  getPressedModifiers,
  isModifierPressed,
  isNativeModifierDetectionAvailable,
  prewarmNativeModifierDetector,
} from './nativeModifierDetector.js';

describe('nativeModifierDetector', () => {
  // 【補足】it.runIf(条件) は条件が true のときだけ実行するテスト。macOS では同梱のアドオンを読み込めて、
  // 事前読み込み（prewarm）も成功し、4 つの修飾キーの状態が真偽値で返ることを確認する。
  it.runIf(process.platform === 'darwin')(
    'loads and prewarms the bundled binding on macOS',
    () => {
      expect(isNativeModifierDetectionAvailable()).toBe(true);
      expect(prewarmNativeModifierDetector()).toBe(true);

      const state = getPressedModifiers();
      expect(state).toEqual({
        shift: expect.any(Boolean),
        ctrl: expect.any(Boolean),
        alt: expect.any(Boolean),
        cmd: expect.any(Boolean),
      });
      expect(isModifierPressed('shift')).toEqual(expect.any(Boolean));
    },
  );

  // 【補足】macOS 以外ではアドオンを使わず、「利用不可」「状態は null」「押されていない（false）」を返す。
  // 例外を投げずに安全に機能を無効化できることを確認する。
  it.runIf(process.platform !== 'darwin')(
    'stays unavailable outside macOS',
    () => {
      expect(isNativeModifierDetectionAvailable()).toBe(false);
      expect(prewarmNativeModifierDetector()).toBe(false);
      expect(getPressedModifiers()).toBeNull();
      expect(isModifierPressed('shift')).toBe(false);
    },
  );
});
