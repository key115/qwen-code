/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-composer-integrations.ts が公開する
// DAEMON_COMPOSER_INTEGRATIONS（デーモン接続版 Web Shell のコンポーザー＝入力欄に
// 差し込む UI 部品の束）が、本物の VoiceButton / LiveVoiceButton /
// BranchPickerPopover を指していることを確認するテスト。
// composer-integrations.ts の ComposerIntegrations は差し替え可能な部品の型で、
// App.tsx などからデーモン版の実装として渡される【推測】。スタブや別実装に
// 置き換わっていないことを参照の同一性（toBe）で保証する。
import { describe, expect, it } from 'vitest';
import { LiveVoiceButton } from '../../live/LiveVoiceButton';
import { VoiceButton } from '../../voice/VoiceButton';
import { BranchPickerPopover } from '../BranchPickerPopover';
import { DAEMON_COMPOSER_INTEGRATIONS } from './daemon-composer-integrations';

describe('DAEMON_COMPOSER_INTEGRATIONS', () => {
  // 【補足】toBe は Java の == 相当（参照の同一性）で比較する。toEqual のような構造比較ではない。
  it('binds the real daemon composer controls', () => {
    expect(DAEMON_COMPOSER_INTEGRATIONS.VoiceButton).toBe(VoiceButton);
    expect(DAEMON_COMPOSER_INTEGRATIONS.LiveVoiceButton).toBe(LiveVoiceButton);
    expect(DAEMON_COMPOSER_INTEGRATIONS.BranchPickerPopover).toBe(
      BranchPickerPopover,
    );
  });
});
