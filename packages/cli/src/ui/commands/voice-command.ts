/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/voice` コマンドの定義。音声入力（音声をテキストに書き起こすディクテーション）の
// 有効/無効とモードを切り替える。設定値は general.voice.enabled / general.voice.mode に保存される
// （書き込み先スコープは packages/cli/src/services/voice-settings.ts の getVoiceSettingsScope() が決める）。
// 引数: なし=トグル、hold=押している間だけ録音、tap=タップで開始/停止、off=無効化、status=状態表示。
// 有効化には音声モデル（/model --voice で選択）が必要で、録音環境が使えない理由があれば
// packages/cli/src/ui/voice/voice-availability.ts の getVoiceUnavailableReason() が返す。

import { t } from '../../i18n/index.js';
import { CommandKind, type SlashCommand } from './types.js';
import { getVoiceUnavailableReason } from '../voice/voice-availability.js';
import {
  getVoiceSettingsScope,
  isVoiceEnabled,
  readVoiceMode,
  readVoiceModel,
  type VoiceMode,
} from '../../services/voice-settings.js';

export const voiceCommand: SlashCommand = {
  name: 'voice',
  get description() {
    return t('Toggle voice dictation input');
  },
  argumentHint: '[hold|tap|off|status]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  action: (context, args) => {
    const settings = context.services.settings;
    const command = args.trim().toLowerCase();

    if (command === 'status') {
      const voiceModel = readVoiceModel(settings);
      const status = isVoiceEnabled(settings) ? 'enabled' : 'disabled';
      const modelText = voiceModel
        ? t('model: {{voiceModel}}', { voiceModel })
        : t('no voice model selected');
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Voice dictation: {{status}} (mode: {{mode}}, {{modelText}}).',
          {
            status,
            mode: readVoiceMode(settings),
            modelText,
          },
        ),
      };
    }

    if (command === 'off') {
      settings.setValue(
        getVoiceSettingsScope(settings),
        'general.voice.enabled',
        false,
      );
      return {
        type: 'message',
        messageType: 'info',
        content: t('Voice dictation disabled.'),
      };
    }

    // 【補足】ここまでで status/off は処理済み。残りの有効な値は ''（引数なし）、hold、tap だけ。
    if (command !== '' && command !== 'hold' && command !== 'tap') {
      return {
        type: 'message',
        messageType: 'warning',
        content: t('Usage: /voice [hold|tap|off|status]'),
      };
    }

    // 【補足】引数なしで既に有効ならトグルとして無効化する。無効なら以下の有効化処理に進む。
    if (command === '' && isVoiceEnabled(settings)) {
      settings.setValue(
        getVoiceSettingsScope(settings),
        'general.voice.enabled',
        false,
      );
      return {
        type: 'message',
        messageType: 'info',
        content: t('Voice dictation disabled.'),
      };
    }

    const voiceModel = readVoiceModel(settings);
    if (!voiceModel) {
      return {
        type: 'message',
        messageType: 'warning',
        content: t(
          'No voice model selected. Run /model --voice to choose one before enabling voice dictation.',
        ),
      };
    }

    const unavailableReason = getVoiceUnavailableReason();
    if (unavailableReason) {
      return {
        type: 'message',
        messageType: 'warning',
        content: unavailableReason,
      };
    }

    // 【補足】モードは引数で指定されればそれを、引数なしなら前回のモード設定を引き継ぐ。
    // 入れ子の三項演算子（条件 ? A : 条件 ? B : C）は if/else if/else と同じ意味。
    const scope = getVoiceSettingsScope(settings);
    const mode: VoiceMode =
      command === 'tap'
        ? 'tap'
        : command === 'hold'
          ? 'hold'
          : readVoiceMode(settings);
    settings.setValue(scope, 'general.voice.mode', mode);
    settings.setValue(scope, 'general.voice.enabled', true);
    return {
      type: 'message',
      messageType: 'info',
      content:
        mode === 'tap'
          ? t(
              'Voice dictation enabled (tap mode). Tap Space at an empty prompt to start, tap again or pause to stop and submit, using {{voiceModel}}.',
              { voiceModel },
            )
          : t(
              'Voice dictation enabled (hold mode). Hold Space at an empty prompt to dictate with {{voiceModel}}.',
              { voiceModel },
            ),
    };
  },
};
