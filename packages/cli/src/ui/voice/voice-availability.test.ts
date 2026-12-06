/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { getVoiceUnavailableReason } from './voice-availability.js';

// 【補足】このファイルの役割: voice-availability.ts の getVoiceUnavailableReason() のテスト。
// この関数は「この環境で音声入力が使えない理由」を返し、使えるなら undefined を返す。
// /voice コマンド（ui/commands/voice-command.ts）などで、録音を試す前に分かりやすい理由を表示するために使われる。
// platform・env・fileExists を引数で注入できるので、実際の OS や環境変数に依存せずに検証できる。

describe('getVoiceUnavailableReason', () => {
  it('is available on supported desktop platforms', () => {
    expect(
      getVoiceUnavailableReason({ platform: 'darwin', env: {} }),
    ).toBeUndefined();
    expect(
      getVoiceUnavailableReason({ platform: 'linux', env: {} }),
    ).toBeUndefined();
    expect(
      getVoiceUnavailableReason({ platform: 'win32', env: {} }),
    ).toBeUndefined();
  });

  // 【補足】`'aix' as NodeJS.Platform` は型アサーション。macOS/Linux/Windows 以外は非対応と判定される。
  it('flags unsupported platforms', () => {
    expect(
      getVoiceUnavailableReason({
        platform: 'aix' as NodeJS.Platform,
        env: {},
      }),
    ).toMatch(/not supported/);
  });

  // 【補足】WSL（Windows Subsystem for Linux）ではマイクに直接アクセスできず、PulseAudio 経由が必要。
  // WSL を示す環境変数があり PulseAudio の設定が無ければ、WSL に関する理由を返すことを確認する。
  it.each([
    ['WSL_DISTRO_NAME', 'Ubuntu'],
    ['WSL_INTEROP', '/run/WSL/123_interop'],
  ])('flags WSL without PulseAudio (%s)', (name, value) => {
    expect(
      getVoiceUnavailableReason({
        platform: 'linux',
        env: { [name]: value },
      }),
    ).toMatch(/WSL/);
  });

  it('allows WSL when PulseAudio is configured', () => {
    expect(
      getVoiceUnavailableReason({
        platform: 'linux',
        env: {
          WSL_DISTRO_NAME: 'Ubuntu',
          PULSE_SERVER: '/mnt/wslg/PulseServer',
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】PULSE_SERVER が未設定でも、WSLg（GUI 対応 WSL）が提供する PulseAudio ソケット
  // /mnt/wslg/PulseServer が存在すれば使えると判定する。fileExists をモックしてその存在を再現している。
  it('allows WSLg when the PulseAudio socket exists', () => {
    expect(
      getVoiceUnavailableReason({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        fileExists: (path) => path === '/mnt/wslg/PulseServer',
      }),
    ).toBeUndefined();
  });
});
