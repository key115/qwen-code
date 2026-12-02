/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行中の OS（process.platform）から、ネイティブ録音アドオンが使う
// オーディオ API 名を決める。macOS は CoreAudio、Linux は ALSA/PulseAudio、Windows は WASAPI。
// 未対応 OS では例外を投げ、src/index.ts の loadBinding() がネイティブ層に触る前の
// 事前チェックとして呼ぶ（失敗時は CLI 側で SoX/arecord にフォールバック）。
export type NativeAudioBackendName = 'coreaudio' | 'alsa-pulse' | 'wasapi';

// 【補足】platform 引数の既定値は process.platform。テストから任意の OS 名を渡して分岐を検証できる。
export function getPlatformBackendName(
  platform: NodeJS.Platform = process.platform,
): NativeAudioBackendName {
  switch (platform) {
    case 'darwin':
      return 'coreaudio';
    case 'linux':
      return 'alsa-pulse';
    case 'win32':
      return 'wasapi';
    default:
      throw new Error(`Native audio capture is not available for ${platform}.`);
  }
}
