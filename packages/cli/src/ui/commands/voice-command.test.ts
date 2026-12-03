/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/voice` コマンド（voice-command.ts）のテスト。
// /voice は音声入力（音声認識で発話をテキスト化して入力欄に入れる機能）のオン/オフとモードを切り替える。
//   - hold: 空の入力欄で Space を押している間だけ録音
//   - tap: Space を 1 回押して開始、もう一度押すか無音で停止して送信
//   - off / status: 無効化 / 現在の状態表示
// 設定の保存は LoadedSettings.setValue（モック）で行われるので、どのスコープ（User/Workspace）の
// どのキーに何を書いたかを検証する。
import { describe, it, expect, vi } from 'vitest';
import { voiceCommand } from './voice-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { CommandContext } from './types.js';

// 【補足】テスト用の LoadedSettings（ユーザー/ワークスペース設定を統合した設定オブジェクト）を作るヘルパー。
// merged は統合後の設定値、setValue は書き込みを記録するモック、options で信頼状態などを上書きする。
function createSettings(
  merged: Record<string, unknown>,
  setValue = vi.fn(),
  options: Partial<LoadedSettings> = {},
): LoadedSettings {
  return {
    merged,
    isTrusted: false,
    workspace: { settings: {} },
    setValue,
    ...options,
  } as unknown as LoadedSettings;
}

describe('voice-command', () => {
  it('has the expected metadata', () => {
    expect(voiceCommand.name).toBe('voice');
    expect(voiceCommand.argumentHint).toBe('[hold|tap|off|status]');
    expect(voiceCommand.canRunDuringStreaming).toBe(true);
  });

  // 【補足】音声認識モデル（voiceModel）が未選択なら有効化せず、/model --voice での選択を促す警告を返す。
  it('prompts for a voice model before enabling', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings({}, setValue),
      },
    });

    const result = await voiceCommand.action!(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content:
        'No voice model selected. Run /model --voice to choose one before enabling voice dictation.',
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】モデル選択済みで引数なしの /voice は、既定の hold モードで有効化する。
  it('enables hold-mode voice dictation when a voice model is selected', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings({ voiceModel: 'qwen3-asr-flash' }, setValue),
      },
    });

    const result = await voiceCommand.action!(context, '');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.mode',
      'hold',
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.enabled',
      true,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with qwen3-asr-flash.',
    });
  });

  // 【補足】引数なしの /voice はトグル（切り替え）動作。有効中なら無効化だけを行う（setValue は 1 回）。
  it('toggles voice dictation off when bare /voice is used while enabled', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings(
          { general: { voice: { enabled: true, mode: 'tap' } } },
          setValue,
        ),
      },
    });

    const result = await voiceCommand.action!(context, '');

    expect(setValue).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.enabled',
      false,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Voice dictation disabled.',
    });
  });

  it('enables tap mode when /voice tap is used', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings({ voiceModel: 'qwen3-asr-flash' }, setValue),
      },
    });

    const result = await voiceCommand.action!(context, 'tap');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.mode',
      'tap',
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.enabled',
      true,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using qwen3-asr-flash.',
    });
  });

  // 【補足】再有効化するとき、以前選んでいた tap モードを hold に戻さず維持する。
  it('preserves tap mode when bare /voice re-enables voice dictation', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings(
          {
            voiceModel: 'qwen3-asr-flash',
            general: { voice: { enabled: false, mode: 'tap' } },
          },
          setValue,
        ),
      },
    });

    const result = await voiceCommand.action!(context, '');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.mode',
      'tap',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using qwen3-asr-flash.',
    });
  });

  // 【補足】無効化はモデル未選択でも可能（モデルが要るのは有効化のときだけ）。
  it('disables voice dictation even when no voice model is selected', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings({}, setValue),
      },
    });

    const result = await voiceCommand.action!(context, 'off');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.voice.enabled',
      false,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Voice dictation disabled.',
    });
  });

  // 【補足】ワークスペース（プロジェクト）設定側で voice.enabled が定義されている場合、ユーザー設定に書いても
  // ワークスペース側が優先されて効かない。そのため信頼済みワークスペースならワークスペーススコープに書き込む。
  it('writes to workspace scope when workspace owns voice enabled', async () => {
    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        settings: createSettings(
          {
            voiceModel: 'qwen3-asr-flash',
            general: { voice: { enabled: false } },
          },
          setValue,
          {
            isTrusted: true,
            workspace: {
              settings: { general: { voice: { enabled: false } } },
            },
          } as Partial<LoadedSettings>,
        ),
      },
    });

    await voiceCommand.action!(context, 'hold');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.voice.enabled',
      true,
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.voice.mode',
      'hold',
    );
  });

  // 【補足】status ではモード未設定時に既定値 hold を表示する。
  it('reports the current voice status', async () => {
    const context = createMockCommandContext({
      services: {
        settings: createSettings({
          voiceModel: 'qwen3-asr-flash',
          general: { voice: { enabled: true } },
        }),
      },
    }) as CommandContext;

    const result = await voiceCommand.action!(context, 'status');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Voice dictation: enabled (mode: hold, model: qwen3-asr-flash).',
    });
  });

  it('reports the configured mode in status', async () => {
    const context = createMockCommandContext({
      services: {
        settings: createSettings({
          voiceModel: 'qwen3-asr-flash',
          general: { voice: { enabled: true, mode: 'tap' } },
        }),
      },
    }) as CommandContext;

    const result = await voiceCommand.action!(context, 'status');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Voice dictation: enabled (mode: tap, model: qwen3-asr-flash).',
    });
  });

  // 【補足】不明な引数には使い方（Usage）を警告として返す。
  it('returns usage for unknown arguments', async () => {
    const context = createMockCommandContext();

    const result = await voiceCommand.action!(context, 'maybe');

    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content: 'Usage: /voice [hold|tap|off|status]',
    });
  });
});
