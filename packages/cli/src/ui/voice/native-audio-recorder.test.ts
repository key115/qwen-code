/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createNativeAudioRecorder } from './native-audio-recorder.js';

// 【補足】このファイルの役割: native-audio-recorder.ts（ネイティブアドオン @qwen-code/audio-capture を使う録音器）のテスト。
// この録音器は voice-recorder.ts の createVoiceRecorder() で最優先のバックエンドとして使われる。
// 実際のアドオンは読み込まず、loadBackend オプションで startRecording / stopRecording 等を持つ
// 偽バックエンド（vi.fn() の集まり）を注入し、録音の開始・停止・無音検出・二重起動防止・
// パッケージ欠落時のエラーメッセージを検証する。

describe('createNativeAudioRecorder', () => {
  // 【補足】音声認識（ASR）向けにモノラル・16kHz で録音を開始し、停止時に WAV データ（audio/wav）を返すことを確認する。
  it('records mono 16k audio through the native capture backend', async () => {
    const backend = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(() => new Uint8Array([1, 2, 3])),
      isRecording: vi.fn(() => false),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };

    const recorder = createNativeAudioRecorder({
      loadBackend: () => backend,
    });

    await recorder.start();
    const audio = await recorder.stop();

    expect(backend.startRecording).toHaveBeenCalledWith({
      sampleRate: 16000,
      channels: 1,
      silenceDetection: false,
    });
    expect(backend.stopRecording).toHaveBeenCalledTimes(1);
    expect(audio).toEqual({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    });
  });

  // 【補足】無音検出を有効にすると、ネイティブ側の silenceDetected() を一定間隔（200ms）でポーリングし、
  // true になったら onAutoStop コールバックで自動停止を通知する。偽タイマーで時間を進めて確認する。
  // 最初の 400ms はまだ無音でないので呼ばれず、silent=true にした後の 400ms で 1 回だけ呼ばれる。
  it('polls the silence flag and auto-stops when silence is detected', async () => {
    vi.useFakeTimers();
    try {
      let silent = false;
      const backend = {
        startRecording: vi.fn(),
        stopRecording: vi.fn(() => new Uint8Array([1])),
        isRecording: vi.fn(() => true),
        silenceDetected: vi.fn(() => silent),
        microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
      };
      const onAutoStop = vi.fn();
      const recorder = createNativeAudioRecorder({
        loadBackend: () => backend,
      });

      await recorder.start({ silenceDetection: true, onAutoStop });
      expect(backend.startRecording).toHaveBeenCalledWith({
        sampleRate: 16000,
        channels: 1,
        silenceDetection: true,
      });

      await vi.advanceTimersByTimeAsync(400);
      expect(onAutoStop).not.toHaveBeenCalled();

      silent = true;
      await vi.advanceTimersByTimeAsync(400);
      expect(onAutoStop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ポーリング自体が例外を投げた場合も、録音が止まらなくなるのを避けるため自動停止扱いにする。
  it('auto-stops when native silence polling fails', async () => {
    vi.useFakeTimers();
    try {
      const backend = {
        startRecording: vi.fn(),
        stopRecording: vi.fn(() => new Uint8Array([1])),
        isRecording: vi.fn(() => true),
        silenceDetected: vi.fn(() => {
          throw new Error('silence poll failed');
        }),
        microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
      };
      const onAutoStop = vi.fn();
      const recorder = createNativeAudioRecorder({
        loadBackend: () => backend,
      });

      await recorder.start({ silenceDetection: true, onAutoStop });
      await vi.advanceTimersByTimeAsync(200);

      expect(onAutoStop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a second start while already recording', async () => {
    const backend = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(() => new Uint8Array([1])),
      isRecording: vi.fn(() => true),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };
    const recorder = createNativeAudioRecorder({
      loadBackend: () => backend,
    });

    await recorder.start();
    await expect(recorder.start()).rejects.toThrow(/already recording/);

    expect(backend.startRecording).toHaveBeenCalledTimes(1);
  });

  // 【補足】バックエンドの読み込み（非同期）中にもう一度 start() が呼ばれた場合の競合（race）を確認する。
  // resolveBackend を外に取り出して読み込み完了のタイミングをテスト側で制御し、
  // 2 回目の start() が即座に拒否され、読み込みも録音開始も 1 回だけであることを検証する。
  it('rejects concurrent starts while the backend is loading', async () => {
    const backend = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(() => new Uint8Array([1])),
      isRecording: vi.fn(() => true),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };
    type Backend = typeof backend;
    let resolveBackend: (backend: Backend) => void = () => {};
    const loadBackend = vi.fn(
      () =>
        new Promise<Backend>((resolve) => {
          resolveBackend = resolve;
        }),
    );
    const recorder = createNativeAudioRecorder({ loadBackend });

    const firstStart = recorder.start();
    await expect(recorder.start()).rejects.toThrow(/already recording/);
    resolveBackend(backend);
    await firstStart;

    expect(loadBackend).toHaveBeenCalledTimes(1);
    expect(backend.startRecording).toHaveBeenCalledTimes(1);
  });

  // 【補足】読み込み失敗後に内部状態（起動中フラグ等）が残らず、再試行できることを確認する。
  it('allows retry after backend loading fails', async () => {
    const backend = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(() => new Uint8Array([1])),
      isRecording: vi.fn(() => true),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };
    const loadBackend = vi
      .fn()
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce(backend);
    const recorder = createNativeAudioRecorder({ loadBackend });

    await expect(recorder.start()).rejects.toThrow('load failed');
    await recorder.start();

    expect(loadBackend).toHaveBeenCalledTimes(2);
    expect(backend.startRecording).toHaveBeenCalledTimes(1);
  });

  // 【補足】@qwen-code/audio-capture は optional 依存なので、npm のミラーや社内レジストリ経由のインストールで
  // 欠落することがある。その場合は原因（ミラー/プライベートレジストリ）とパッケージ名を含む分かりやすい
  // エラーに置き換えることを確認する。メッセージ文字列とエラーコード（ERR_MODULE_NOT_FOUND 等）の両方で判定される。
  it('explains mirror registry installs when the native package is missing', async () => {
    const recorder = createNativeAudioRecorder({
      loadBackend: () => {
        throw new Error(
          "Cannot find package '@qwen-code/audio-capture' imported from /qwen/dist/cli.js",
        );
      },
    });

    await expect(recorder.start()).rejects.toThrow(
      /mirror or private registry/,
    );
    await expect(recorder.start()).rejects.toThrow(/@qwen-code\/audio-capture/);
  });

  it.each(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'])(
    'explains mirror registry installs for %s native package errors',
    async (code) => {
      const error = Object.assign(
        new Error('missing @qwen-code/audio-capture dependency'),
        { code },
      );
      const recorder = createNativeAudioRecorder({
        loadBackend: () => {
          throw error;
        },
      });

      await expect(recorder.start()).rejects.toThrow(
        /mirror or private registry/,
      );
      await expect(recorder.start()).rejects.toThrow(
        /@qwen-code\/audio-capture/,
      );
    },
  );

  // 【補足】逆に、パッケージは存在するがアドオンの読み込みに失敗した（既に説明付きのエラー）場合や、
  // 録音開始時の失敗は「パッケージ欠落」と誤解させないよう、元のエラーをそのまま投げることを確認する。
  it('does not rewrite wrapped native addon load failures as missing packages', async () => {
    const loadError = new Error(
      "Native audio capture addon could not be loaded. Reinstall @qwen-code/audio-capture, or use the SoX fallback. (Cannot find module 'node-gyp-build')",
    );
    const recorder = createNativeAudioRecorder({
      loadBackend: () => {
        throw loadError;
      },
    });

    await expect(recorder.start()).rejects.toBe(loadError);
  });

  it('does not explain native start failures as missing packages', async () => {
    const startError = new Error(
      "Cannot find package '@qwen-code/audio-capture' while starting",
    );
    const backend = {
      startRecording: vi.fn(() => {
        throw startError;
      }),
      stopRecording: vi.fn(() => new Uint8Array([1])),
      isRecording: vi.fn(() => false),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };
    const recorder = createNativeAudioRecorder({
      loadBackend: () => backend,
    });

    await expect(recorder.start()).rejects.toBe(startError);

    expect(backend.startRecording).toHaveBeenCalledTimes(1);
  });

  // 【補足】stop() が失敗（空の音声など）しても録音状態がリセットされ、次の start()/stop() が使えることを確認する。
  it('allows retry after native stop throws', async () => {
    const backend = {
      startRecording: vi.fn(),
      stopRecording: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('Native audio capture produced empty audio.');
        })
        .mockReturnValueOnce(new Uint8Array([1])),
      isRecording: vi.fn(() => false),
      microphoneAuthorizationStatus: vi.fn(() => 'unknown' as const),
    };
    const recorder = createNativeAudioRecorder({
      loadBackend: () => backend,
    });

    await recorder.start();
    await expect(recorder.stop()).rejects.toThrow(/empty audio/);
    await recorder.start();
    await recorder.stop();

    expect(backend.startRecording).toHaveBeenCalledTimes(2);
    expect(backend.stopRecording).toHaveBeenCalledTimes(2);
  });
});
