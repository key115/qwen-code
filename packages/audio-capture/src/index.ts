/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/audio-capture パッケージの公開エントリ。
// C++ で書かれたネイティブアドオン（native/audio_capture.cc、miniaudio を使用）を
// node-gyp-build で読み込み、TypeScript から扱いやすい NativeAudioCaptureBackend に包んで返す。
// 主な利用者は packages/cli/src/ui/voice/native-audio-recorder.ts（音声入力のレコーダー）で、
// そこから動的 import され、読み込みに失敗すると SoX/arecord レコーダーにフォールバックする。
// 関連: install.js（インストール時のビルド）、platform.ts（OS ごとのバックエンド名）。
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformBackendName } from './platform.js';

// 【補足】OS のマイク利用許可の状態。文字列リテラルのユニオン型（union type）で、
// Java の enum に近いが実体はただの文字列。'prompt' は「まだ許可を尋ねていない」、
// 'unknown' は判定 API が無い OS／古いアドオンの場合。
export type MicrophoneAuthorizationStatus =
  | 'granted'
  | 'denied'
  | 'prompt'
  | 'unknown';

export interface AudioCaptureOptions {
  sampleRate: number;
  channels: number;
  /** Flag sustained silence so the caller can auto-stop (tap mode). （一定時間の無音を検出してフラグを立て、呼び出し側が自動停止できるようにする（タップモード用）） */
  silenceDetection?: boolean;
}

// 【補足】CLI 側に公開する録音バックエンドの契約。stopRecording() は録音全体の PCM バイト列
// （Uint8Array ≒ Java の byte[]）を返す。`?:` のメソッドは古いアドオンでは存在しないため、
// 呼び出し側は `backend.drainAudio?.()` のようにオプショナルチェーンで呼ぶ。
export interface NativeAudioCaptureBackend {
  startRecording: (options: AudioCaptureOptions) => void;
  stopRecording: () => Uint8Array;
  isRecording: () => boolean;
  /** True once sustained silence was detected. Absent on older addons. （一定時間の無音を検出すると true。古いアドオンには存在しない） */
  silenceDetected?: () => boolean;
  /** Return & clear PCM captured since the last call (for streaming uploads). （前回呼び出し以降に取り込んだ PCM を返してバッファをクリアする（ストリーミング送信用）） */
  drainAudio?: () => Uint8Array;
  /** Recent input level 0..1 (for waveform display). （直近の入力レベル 0〜1（波形表示用）） */
  audioLevel?: () => number;
  microphoneAuthorizationStatus: () => MicrophoneAuthorizationStatus;
}

// 【補足】ネイティブアドオン（.node ファイル）が実際に公開している関数の形。
// 公開インターフェースより緩く（options が Partial、microphoneAuthorizationStatus も任意）、
// 差分は createNativeAudioCaptureBackend() で吸収する。
interface NativeBinding {
  startRecording: (options?: Partial<AudioCaptureOptions>) => void;
  stopRecording: () => Uint8Array;
  isRecording: () => boolean;
  silenceDetected?: () => boolean;
  drainAudio?: () => Uint8Array;
  audioLevel?: () => number;
  microphoneAuthorizationStatus?: () => MicrophoneAuthorizationStatus;
}

// 【補足】ESM では `require` が使えないため、createRequire で CommonJS 形式の require を作る。
// node-gyp-build は CommonJS モジュールなのでこれ経由で読み込む。
const nativeRequire = createRequire(import.meta.url);
// dist/index.js → package root, which holds prebuilds/ and build/.
// dist/index.js から 2 階層上がパッケージのルートで、そこに prebuilds/ と build/ がある。
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// 【補足】ネイティブアドオンを読み込む。どの段階で失敗しても、再インストール／再ビルド方法を
// 含む 1 つの Error に包んで投げ直す。呼び出し側（CLI の native-audio-recorder.ts）は
// この例外を受けて SoX/arecord へのフォールバックを判断する。
function loadBinding(): NativeBinding {
  try {
    // Throws on unsupported platforms before touching the native layer.
    // ネイティブ層に触れる前に、未対応プラットフォームならここで例外を投げる。
    getPlatformBackendName();
    // node-gyp-build picks the matching prebuild from prebuilds/<platform>-<arch>,
    // falling back to a local build/Release compile — no compiler needed when a
    // prebuilt binary ships for the host.
    //
    // 日本語
    // node-gyp-build は prebuilds/<platform>-<arch> から一致するビルド済みバイナリを選び、
    // 無ければローカルでコンパイルした build/Release を使う。ホスト向けの prebuild が
    // 同梱されていればコンパイラは不要。
    const loadPrebuild = nativeRequire('node-gyp-build') as (
      dir: string,
    ) => NativeBinding;
    return loadPrebuild(packageRoot);
  } catch (error) {
    throw new Error(
      'Native audio capture addon could not be loaded. Reinstall ' +
        '@qwen-code/audio-capture, or run "npm run build:native" in packages/audio-capture. ' +
        `(${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

// 【補足】ネイティブバインディングを公開インターフェースに変換するファクトリ。
// - 引数の既定値 `= loadBinding()` は呼び出し時に評価される（テストではモックを渡せる）。
// - 任意メソッドは `...(cond ? { key: fn } : {})` のスプレッド構文で、存在するときだけ
//   プロパティを付ける。こうすると呼び出し側の「typeof backend.drainAudio === 'function'」
//   判定（ストリーミング対応の有無）がそのまま機能する。
// - `.call(binding)` でネイティブ関数の this をバインディング本体に固定している。
// - microphoneAuthorizationStatus が無い古いアドオンでは `?.()` と `??` で 'unknown' を返す。
export function createNativeAudioCaptureBackend(
  binding: NativeBinding = loadBinding(),
): NativeAudioCaptureBackend {
  const silenceDetected = binding.silenceDetected;
  const drainAudio = binding.drainAudio;
  const audioLevel = binding.audioLevel;
  return {
    startRecording: (options) => {
      binding.startRecording(options);
    },
    stopRecording: () => binding.stopRecording(),
    isRecording: () => binding.isRecording(),
    ...(drainAudio ? { drainAudio: () => drainAudio.call(binding) } : {}),
    ...(audioLevel ? { audioLevel: () => audioLevel.call(binding) } : {}),
    ...(silenceDetected
      ? { silenceDetected: () => silenceDetected.call(binding) }
      : {}),
    microphoneAuthorizationStatus: () =>
      binding.microphoneAuthorizationStatus?.() ?? 'unknown',
  };
}

export { getPlatformBackendName } from './platform.js';
