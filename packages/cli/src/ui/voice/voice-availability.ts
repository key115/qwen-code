/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import process from 'node:process';
import { isWsl } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// Pre-flight environment check so users get a clear message at /voice-enable
// time, instead of a cryptic recorder failure when no microphone can work
// (e.g. WSL without WSLg/PulseAudio, or an unsupported platform).
//
// 日本語
// 事前の環境チェック。マイクがそもそも使えない環境（例: WSLg/PulseAudio の無い WSL、未対応プラットフォーム）で、
// 録音器の分かりにくい失敗ではなく、/voice-enable の時点で分かりやすいメッセージをユーザーに出すためのもの。
//
// 【補足】このファイルの役割: 音声入力（voice dictation）が使えない理由を判定する。
// 呼び出し元: ui/commands/voice-command.ts（音声入力を有効化するコマンドの実行時に getVoiceUnavailableReason() を呼ぶ）。

// 【補足】判定に使う環境情報。テストで差し替えられるよう、platform・環境変数・ファイル存在確認関数を注入可能にしている。
export interface VoiceEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
}

const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = [
  'darwin',
  'linux',
  'win32',
];

/**
 * Returns a human-readable reason if voice dictation cannot work in this
 * environment, or undefined when it should be available.
 *
 * 日本語
 * この環境で音声入力が使えない場合は人が読める理由を返し、使えるはずなら undefined を返す。
 *
 * 【補足】判定順: 1. darwin / linux / win32 以外 → 未対応。
 * 2. WSL 上の Linux で、PULSE_SERVER 環境変数も WSLg の PulseAudio ソケット（/mnt/wslg/PulseServer）も無い → マイク不可。
 * メッセージは t()（i18n の翻訳関数）で利用者の言語に翻訳される。
 */
export function getVoiceUnavailableReason(
  environment: VoiceEnvironment = {
    platform: process.platform,
    env: process.env,
  },
): string | undefined {
  const { platform, env } = environment;
  const fileExists = environment.fileExists ?? existsSync;

  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    return t('Voice dictation is not supported on {{platform}}.', {
      platform,
    });
  }

  if (
    platform === 'linux' &&
    isWsl(env) &&
    !env['PULSE_SERVER'] &&
    !fileExists('/mnt/wslg/PulseServer')
  ) {
    return t(
      'Voice dictation needs microphone access, which is unavailable in this WSL session. Use WSLg/PulseAudio, or run Qwen Code on a host with a microphone.',
    );
  }

  return undefined;
}
