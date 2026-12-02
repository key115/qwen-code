/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { NativeAudioCaptureBackend } from '@qwen-code/audio-capture';

// 【補足】このファイルの役割: ネイティブアドオン（optional 依存パッケージ @qwen-code/audio-capture、
// OS の録音 API を直接呼ぶ C/C++ 等の拡張モジュール）を使う VoiceRecorder 実装。
// 外部コマンド不要で、ストリーミング用 PCM の取り出し（drain）、入力レベル、マイク権限照会、無音検出に対応する。
// voice-recorder.ts の createVoiceRecorder() が最優先のバックエンドとして使い、失敗時は SoX / arecord にフォールバックする。
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type {
  RecordedVoiceAudio,
  VoiceRecorder,
  VoiceRecorderStartOptions,
} from '../hooks/use-voice-input.js';

// Native silence detection sets a flag we poll for; older addons lack it.
// ネイティブ側の無音検出はフラグを立てるので、それを定期的にポーリングする。古いアドオンにはこの機能が無い。
const SILENCE_POLL_INTERVAL_MS = 200;
const debugLogger = createDebugLogger('VOICE_NATIVE_RECORDER');
const AUDIO_CAPTURE_PACKAGE = '@qwen-code/audio-capture';

// 【補足】loadBackend: バックエンドを読み込む関数（テストでモックに差し替える）。同期・非同期どちらの戻り値も許す。
interface NativeAudioRecorderOptions {
  loadBackend?: () =>
    | NativeAudioCaptureBackend
    | Promise<NativeAudioCaptureBackend>;
}

// 【補足】backend = 録音中のバックエンド（null なら未録音）、silencePoll = 無音検出のポーリング用タイマー、
// starting = 起動処理中フラグ（await 中に start() が二重に呼ばれるのを防ぐ）。
class NativeAudioRecorder implements VoiceRecorder {
  private backend: NativeAudioCaptureBackend | null = null;
  private silencePoll: ReturnType<typeof setInterval> | null = null;
  private starting = false;

  constructor(
    private readonly loadBackend: () =>
      | NativeAudioCaptureBackend
      | Promise<NativeAudioCaptureBackend>,
  ) {}

  private clearSilencePoll(): void {
    if (this.silencePoll) {
      clearInterval(this.silencePoll);
      this.silencePoll = null;
    }
  }

  // Pay the dynamic-import + dlopen cost up front so the first start() is warm.
  // 動的 import とネイティブライブラリの読み込み（dlopen）のコストを先に払っておき、最初の start() を速くする。
  async warmup(): Promise<void> {
    await this.loadBackend();
  }

  async microphoneStatus(): Promise<
    'granted' | 'denied' | 'prompt' | 'unknown'
  > {
    const backend = await this.loadBackend();
    return backend.microphoneAuthorizationStatus();
  }

  drain(): Uint8Array {
    return this.backend?.drainAudio?.() ?? new Uint8Array(0);
  }

  supportsStreaming(): boolean {
    return typeof this.backend?.drainAudio === 'function';
  }

  audioLevel(): number {
    return this.backend?.audioLevel?.() ?? 0;
  }

  // 【補足】処理の流れ: 1. 二重起動チェック → 2. バックエンド読み込み（パッケージ欠落なら分かりやすいエラーに変換）
  // → 3. 16kHz・モノラルで録音開始 → 4. 無音検出が有効で onAutoStop が渡され、バックエンドが対応していれば
  // 200ms ごとにポーリングし、無音を検出したら（または検出処理自体が失敗したら）onAutoStop() で自動停止を依頼する。
  async start(options: VoiceRecorderStartOptions = {}): Promise<void> {
    if (this.backend || this.starting) {
      throw new Error('Native voice recorder is already recording.');
    }
    this.starting = true;
    let backend: NativeAudioCaptureBackend;
    try {
      try {
        backend = await this.loadBackend();
      } catch (loadError) {
        throw explainMissingNativePackage(loadError);
      }
      const silenceDetection = options.silenceDetection === true;
      backend.startRecording({
        sampleRate: 16000,
        channels: 1,
        silenceDetection,
      });
      this.backend = backend;
      this.starting = false;

      const { onAutoStop } = options;
      if (silenceDetection && onAutoStop && backend.silenceDetected) {
        this.silencePoll = setInterval(() => {
          try {
            if (this.backend?.silenceDetected?.()) {
              this.clearSilencePoll();
              onAutoStop();
            }
          } catch (error) {
            this.clearSilencePoll();
            debugLogger.warn(
              '[voice] silence detection failed, auto-stopping:',
              error,
            );
            onAutoStop();
          }
        }, SILENCE_POLL_INTERVAL_MS);
      }
    } catch (error) {
      this.starting = false;
      throw error;
    }
  }

  async stop(): Promise<RecordedVoiceAudio> {
    this.clearSilencePoll();
    if (!this.backend) {
      throw new Error('Native voice recorder was not started.');
    }

    try {
      const data = this.backend.stopRecording();
      return {
        data,
        mimeType: 'audio/wav',
      };
    } finally {
      this.backend = null;
    }
  }
}

// 【補足】既定の読み込み関数。optional 依存なので静的 import せず、動的 import（await import()）で必要時にだけ読む
// （パッケージが無い環境でも CLI 全体の起動が失敗しないようにするため）。
async function loadDefaultBackend(): Promise<NativeAudioCaptureBackend> {
  const { createNativeAudioCaptureBackend } = await import(
    '@qwen-code/audio-capture'
  );
  return createNativeAudioCaptureBackend();
}

// 【補足】パッケージ欠落エラーなら、ミラー/プライベートレジストリが optional パッケージを同期していない可能性を
// 説明するエラーに包み直す（元のエラーは cause に保持）。それ以外のエラーはそのまま返す。
function explainMissingNativePackage(error: unknown): unknown {
  if (!(error instanceof Error) || !isMissingNativePackageError(error)) {
    return error;
  }

  debugLogger.warn(
    '[voice] native package missing:',
    error.message,
    (error as NodeJS.ErrnoException).code,
  );
  return new Error(
    `Native voice capture package '${AUDIO_CAPTURE_PACKAGE}' is missing. ` +
      'If Qwen Code was installed from a mirror or private registry, the ' +
      'registry may not have synced this optional package. Reinstall from ' +
      'https://registry.npmjs.org or make sure the configured registry ' +
      `provides ${AUDIO_CAPTURE_PACKAGE}. (${error.message})`,
    { cause: error },
  );
}

// 【補足】ESM（ERR_MODULE_NOT_FOUND）/ CommonJS（MODULE_NOT_FOUND）のエラーコード、またはメッセージの文言で、
// 欠落しているのが @qwen-code/audio-capture 自体かを判定する（その依存先の欠落とは区別する）。
function isMissingNativePackageError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
    return error.message.includes(AUDIO_CAPTURE_PACKAGE);
  }

  return (
    error.message.includes(AUDIO_CAPTURE_PACKAGE) &&
    (error.message.startsWith('Cannot find package') ||
      error.message.startsWith('Cannot find module'))
  );
}

export function createNativeAudioRecorder(
  options: NativeAudioRecorderOptions = {},
): VoiceRecorder {
  return new NativeAudioRecorder(options.loadBackend ?? loadDefaultBackend);
}
