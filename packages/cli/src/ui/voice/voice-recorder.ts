/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type {
  RecordedVoiceAudio,
  VoiceRecorder,
  VoiceRecorderStartOptions,
} from '../hooks/use-voice-input.js';
import { createArecordRecorder } from './arecord-recorder.js';
import { createNativeAudioRecorder } from './native-audio-recorder.js';
import { createSoxRecorder } from './sox-recorder.js';

// 【補足】このファイルの役割: 複数の録音バックエンド（ネイティブ録音 / SoX / arecord）を優先順に試し、
// 最初に起動できたものを使う「フォールバック付き録音器」を作る。
// 呼び出し元: ui/hooks/use-prompt-voice-input.ts（createVoiceRecorder() で生成して ref に保持）。
// 録音器のインターフェース VoiceRecorder は ui/hooks/use-voice-input.ts で定義されている。
const debugLogger = createDebugLogger('VOICE_RECORDER');

// 【補足】各バックエンドの生成関数とプラットフォームを差し替えるためのオプション（主にテスト用）。
interface VoiceRecorderOptions {
  createNativeRecorder?: () => VoiceRecorder;
  createArecordRecorder?: () => VoiceRecorder;
  createSoxRecorder?: () => VoiceRecorder;
  platform?: NodeJS.Platform;
}

// 【補足】factories（生成関数の配列）の順に試す。生成済みの録音器は recorders マップでキャッシュし、
// 同じバックエンドを何度も作り直さない（Map のキーに関数そのものを使っている）。
// activeRecorder は start() に成功して現在録音中のバックエンド。
// `constructor(private readonly factories: ...)` はパラメータプロパティ（引数宣言と同時にフィールドを定義する TS の省略記法）。
class FallbackVoiceRecorder implements VoiceRecorder {
  private activeRecorder: VoiceRecorder | null = null;
  private readonly recorders = new Map<() => VoiceRecorder, VoiceRecorder>();

  constructor(private readonly factories: Array<() => VoiceRecorder>) {}

  private recorderFor(factory: () => VoiceRecorder): VoiceRecorder {
    let recorder = this.recorders.get(factory);
    if (!recorder) {
      recorder = factory();
      this.recorders.set(factory, recorder);
    }
    return recorder;
  }

  // 【補足】順に start() を試し、成功した時点で終了。全滅したら各失敗理由を連結した例外を投げる。
  async start(options?: VoiceRecorderStartOptions): Promise<void> {
    const errors: string[] = [];

    for (const factory of this.factories) {
      const recorder = this.recorderFor(factory);
      try {
        await recorder.start(options);
        this.activeRecorder = recorder;
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        // Surface each backend failure so a missing native prebuild — which
        // otherwise silently degrades to the SoX/arecord fallback — is
        // diagnosable in debug logs instead of invisible. See #5583.
        //
        // 日本語
        // 各バックエンドの失敗をログに出す。ネイティブのビルド済みバイナリ（prebuild）が無いと、
        // 通常は黙って SoX/arecord のフォールバックに格下げされて気付けないため、デバッグログで診断できるようにする。#5583 を参照。
        debugLogger.warn(
          `[voice] recorder backend unavailable, trying fallback: ${message}`,
        );
      }
    }

    throw new Error(
      `Voice recording is unavailable. ${errors.filter(Boolean).join(' ')}`,
    );
  }

  // 【補足】録音中のバックエンドを停止して録音データ（RecordedVoiceAudio）を返す。開始前に呼ぶと例外。
  async stop(): Promise<RecordedVoiceAudio> {
    const recorder = this.activeRecorder;
    if (!recorder) {
      throw new Error('Voice recorder was not started.');
    }
    this.activeRecorder = null;
    return recorder.stop();
  }

  // Best-effort preload of any backend that supports it (the native one).
  // 対応しているバックエンド（ネイティブ録音）を可能な範囲で事前読み込みする（失敗しても構わない best-effort）。
  async warmup(): Promise<void> {
    for (const factory of this.factories) {
      try {
        await this.recorderFor(factory).warmup?.();
      } catch (error) {
        debugLogger.warn('[voice] recorder warmup failed:', error);
        // Ignore — start() will still try/fall back at record time.
        // 無視する — 録音開始時に start() が改めて試行・フォールバックする。
      }
    }
  }

  // 【補足】以下 3 つは録音中バックエンドへの委譲。未対応・未録音なら既定値（空配列 / false / 0）を返す。
  // `?.()` はメソッドが存在するときだけ呼ぶオプショナル呼び出し、`??` は null/undefined のときの既定値。
  drain(): Uint8Array {
    return this.activeRecorder?.drain?.() ?? new Uint8Array(0);
  }

  supportsStreaming(): boolean {
    return this.activeRecorder?.supportsStreaming?.() ?? false;
  }

  audioLevel(): number {
    return this.activeRecorder?.audioLevel?.() ?? 0;
  }

  // Permission from the first backend that can report it (the native one).
  // マイク権限は、報告できる最初のバックエンド（ネイティブ録音）から取得する。
  async microphoneStatus(): Promise<
    'granted' | 'denied' | 'prompt' | 'unknown'
  > {
    for (const factory of this.factories) {
      const recorder = this.recorderFor(factory);
      if (recorder.microphoneStatus) {
        try {
          return await recorder.microphoneStatus();
        } catch {
          // Try the next backend.
          // 次のバックエンドを試す。
        }
      }
    }
    return 'unknown';
  }
}

// 【補足】バックエンドの優先順: Linux はネイティブ → SoX → arecord、それ以外（macOS / Windows）はネイティブ → SoX。
export function createVoiceRecorder(
  options: VoiceRecorderOptions = {},
): VoiceRecorder {
  const platform = options.platform ?? process.platform;
  const factories: Array<() => VoiceRecorder> = [
    options.createNativeRecorder ?? createNativeAudioRecorder,
  ];
  // arecord (ALSA) only exists on Linux; elsewhere it would just fail fast.
  // arecord（ALSA）は Linux にしか無い。他の OS で試してもすぐ失敗するだけなので加えない。
  if (platform === 'linux') {
    factories.push(options.createSoxRecorder ?? createSoxRecorder);
    factories.push(options.createArecordRecorder ?? createArecordRecorder);
  } else {
    factories.push(options.createSoxRecorder ?? createSoxRecorder);
  }
  return new FallbackVoiceRecorder(factories);
}
