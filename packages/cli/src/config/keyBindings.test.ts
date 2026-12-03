/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { KeyBindingConfig } from './keyBindings.js';
import { Command, defaultKeyBindings } from './keyBindings.js';

// 【補足】このファイルの役割: keyBindings.ts の既定キー割り当て（defaultKeyBindings）の
// 整合性テスト。Command 列挙（enum）に新しいコマンドを追加したのに割り当てを書き忘れる、
// key と sequence を同時に指定する、といった定義ミスを検出する。
// defaultKeyBindings は UI のキー入力処理（ui/keyMatchers.ts 等）が参照する。

describe('keyBindings config', () => {
  describe('defaultKeyBindings', () => {
    // 【補足】Object.values(Command) で列挙子の値を全件取り出し、すべてに配列の割り当てが
    // あることを確認する（割り当て漏れがあると、そのコマンドはキーで起動できなくなる）。
    it('should have bindings for all commands', () => {
      const commands = Object.values(Command);

      for (const command of commands) {
        expect(defaultKeyBindings[command]).toBeDefined();
        expect(Array.isArray(defaultKeyBindings[command])).toBe(true);
      }
    });

    it('should have valid key binding structures', () => {
      for (const [_, bindings] of Object.entries(defaultKeyBindings)) {
        for (const binding of bindings) {
          // Each binding should have either key or sequence, but not both
          //
          // 日本語
          // 各割り当ては key または sequence の一方を持ち、両方は持たない。
          const hasKey = binding.key !== undefined;
          const hasSequence = binding.sequence !== undefined;

          expect(hasKey || hasSequence).toBe(true);
          expect(hasKey && hasSequence).toBe(false);

          // Modifier properties should be boolean or undefined
          //
          // 日本語
          // 修飾キーのプロパティは boolean または undefined。
          if (binding.ctrl !== undefined) {
            expect(typeof binding.ctrl).toBe('boolean');
          }
          if (binding.shift !== undefined) {
            expect(typeof binding.shift).toBe('boolean');
          }
          if (binding.command !== undefined) {
            expect(typeof binding.command).toBe('boolean');
          }
          if (binding.paste !== undefined) {
            expect(typeof binding.paste).toBe('boolean');
          }
        }
      }
    });

    // 【補足】KeyBindingConfig 型への代入がコンパイルできること自体が、型の互換性チェックを兼ねる。
    it('should export all required types', () => {
      // Basic type checks
      //
      // 日本語
      // 基本的な型の確認
      expect(typeof Command.HOME).toBe('string');
      expect(typeof Command.END).toBe('string');

      // Config should be readonly
      //
      // 日本語
      // 設定は読み取り専用でなければならない。
      const config: KeyBindingConfig = defaultKeyBindings;
      expect(config[Command.HOME]).toBeDefined();
    });

    // 【補足】音声入力のプッシュ・トゥ・トーク（押している間だけ録音）は修飾キーなしの
    // Space に割り当てられることを固定する（ctrl/meta が false であることも含めて一致を確認）。
    it('should bind voice push-to-talk to bare Space by default', () => {
      expect(defaultKeyBindings[Command.VOICE_PUSH_TO_TALK]).toEqual([
        { key: 'space', ctrl: false, meta: false },
      ]);
    });
  });
});
