/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { VoiceRecorder } from '../hooks/use-voice-input.js';
import { createVoiceRecorder } from './voice-recorder.js';

// 【補足】このファイルの役割: voice-recorder.ts の createVoiceRecorder() のテスト。
// これは複数の録音バックエンドを優先順位付きで試す「フォールバック付き録音器」を作る:
// ネイティブ録音（@qwen-code/audio-capture）→ SoX →（Linux のみ）arecord。
// 呼び出し元は ui/hooks/use-prompt-voice-input.ts。各バックエンドの生成関数を引数で注入できるので、
// ここでは偽の録音器を渡して、選択順・フォールバック時のログ・ストリーミング対応の判定・インスタンス再利用を検証する。

// 【補足】core のデバッグロガーをモックし、警告ログ（warn）の呼び出しを検証できるようにする。
const debugLogger = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => debugLogger,
}));

// 【補足】成功する偽の録音器を作るヘルパー。overrides で start を失敗させる等の差し替えができる。
function recorder(overrides: Partial<VoiceRecorder> = {}): VoiceRecorder {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    }),
    ...overrides,
  };
}

describe('createVoiceRecorder', () => {
  it('uses native audio capture before shell fallbacks', async () => {
    const nativeRecorder = recorder();
    const soxRecorder = recorder();

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'darwin',
    });

    await voiceRecorder.start();
    const audio = await voiceRecorder.stop();

    expect(nativeRecorder.start).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.stop).toHaveBeenCalledTimes(1);
    expect(soxRecorder.start).not.toHaveBeenCalled();
    expect(audio).toEqual({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    });
  });

  it('falls back to sox when native audio capture is unavailable', async () => {
    const nativeRecorder = recorder({
      start: vi.fn().mockRejectedValue(new Error('native unavailable')),
    });
    const soxRecorder = recorder();

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'darwin',
    });

    await voiceRecorder.start();
    await voiceRecorder.stop();

    expect(nativeRecorder.start).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.stop).not.toHaveBeenCalled();
    expect(soxRecorder.start).toHaveBeenCalledTimes(1);
    expect(soxRecorder.stop).toHaveBeenCalledTimes(1);
  });

  // 【補足】ネイティブ録音が使えずフォールバックしたとき、原因が分からなくならないよう警告ログに残すことを確認する回帰テスト。
  it('logs the native backend failure when degrading to the fallback (#5583)', async () => {
    const nativeRecorder = recorder({
      start: vi
        .fn()
        .mockRejectedValue(
          new Error('Native audio capture addon could not be loaded.'),
        ),
    });
    const soxRecorder = recorder();

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'darwin',
    });

    await voiceRecorder.start();

    expect(debugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Native audio capture addon could not be loaded.',
      ),
    );
    expect(soxRecorder.start).toHaveBeenCalledTimes(1);
  });

  // 【補足】Linux では SoX を arecord より優先する。SoX は無音検出による自動停止ができるため、
  // タップモード（キーを 1 回押して話し、黙ると自動で止まる操作）で必要になる。
  it('prefers sox before arecord on Linux so tap mode can auto-stop on silence', async () => {
    const nativeRecorder = recorder({
      start: vi.fn().mockRejectedValue(new Error('native unavailable')),
    });
    const arecordRecorder = recorder();
    const soxRecorder = recorder();

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createArecordRecorder: vi.fn(() => arecordRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'linux',
    });

    await voiceRecorder.start({ silenceDetection: true });
    await voiceRecorder.stop();

    expect(soxRecorder.start).toHaveBeenCalledWith({
      silenceDetection: true,
    });
    expect(soxRecorder.stop).toHaveBeenCalledTimes(1);
    expect(arecordRecorder.start).not.toHaveBeenCalled();
  });

  // 【補足】supportsStreaming() は「録音中の PCM を少しずつ取り出してリアルタイム ASR に送れるか」を示す。
  // 実際に使われているバックエンドの申告をそのまま返し、シェル（SoX 等）にフォールバックした場合は
  // drain を持っていても false になることを確認する。
  it('reports streaming support from the active native recorder', async () => {
    const nativeRecorder = recorder({
      supportsStreaming: vi.fn(() => true),
    });

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => recorder()),
      platform: 'darwin',
    });

    await voiceRecorder.start();

    expect(voiceRecorder.supportsStreaming?.()).toBe(true);
  });

  it('reports no streaming support after falling back to shell recording', async () => {
    const nativeRecorder = recorder({
      start: vi.fn().mockRejectedValue(new Error('native unavailable')),
    });
    const soxRecorder = recorder({
      drain: vi.fn(() => new Uint8Array(0)),
    });

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'darwin',
    });

    await voiceRecorder.start();

    expect(voiceRecorder.supportsStreaming?.()).toBe(false);
  });

  // 【補足】warmup（事前読み込み）・microphoneStatus（マイク権限照会）・start で同じバックエンドを使い回し、
  // 生成関数が 1 回しか呼ばれないことを確認する（毎回作り直すとネイティブアドオンの再読み込み等が無駄に発生する）。
  it('reuses backend instances across warmup, status, and start', async () => {
    const nativeRecorder = recorder({
      warmup: vi.fn().mockResolvedValue(undefined),
      microphoneStatus: vi.fn().mockResolvedValue('granted'),
    });
    const createNativeRecorder = vi.fn(() => nativeRecorder);

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder,
      createSoxRecorder: vi.fn(() => recorder()),
      platform: 'darwin',
    });

    await voiceRecorder.warmup?.();
    await expect(voiceRecorder.microphoneStatus?.()).resolves.toBe('granted');
    await voiceRecorder.start();

    expect(createNativeRecorder).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.warmup).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.microphoneStatus).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.start).toHaveBeenCalledTimes(1);
  });

  // 【補足】warmup の失敗は致命的ではなくログに残すだけで、その後の start() は通常どおりフォールバックできることを確認する。
  it('logs warmup failures and still lets start fall back', async () => {
    const nativeRecorder = recorder({
      warmup: vi.fn().mockRejectedValue(new Error('native load failed')),
      start: vi.fn().mockRejectedValue(new Error('native unavailable')),
    });
    const soxRecorder = recorder();

    const voiceRecorder = createVoiceRecorder({
      createNativeRecorder: vi.fn(() => nativeRecorder),
      createSoxRecorder: vi.fn(() => soxRecorder),
      platform: 'darwin',
    });

    await voiceRecorder.warmup?.();
    await voiceRecorder.start();

    expect(debugLogger.warn).toHaveBeenCalledWith(
      '[voice] recorder warmup failed:',
      new Error('native load failed'),
    );
    expect(soxRecorder.start).toHaveBeenCalledTimes(1);
  });
});
