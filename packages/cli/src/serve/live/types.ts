/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live（リアルタイム音声・映像会話）機能で、デーモン（qwen serve）と
// Host（音声入出力端末。ネイティブの macOS アプリ packages/live-host、またはブラウザの Web Shell）の間を
// WebSocket で流れるメッセージの型・定数を定義する。型定義のみで実行時ロジックはほぼ無い。
// - `LiveHostMessage` は Host → デーモン、`LiveDaemonMessage` はデーモン → Host の JSON メッセージ。
// - 音声はバイナリフレームで送られ、先頭に epoch（通話世代番号）等のヘッダーが付く（下の *_BYTES 定数）。
// - 主な利用元: packages/cli/src/serve/live/live-host-coordinator.ts（メッセージの検証・送受信）、
//   live-session-coordinator.ts / qwen-realtime-session.ts（状態 LiveStatus の更新）。
// - packages/qwen-live/src/host/types.ts にも同内容のコピーがある（プロトコルを両側で共有するため）。
// 【補足】`type` フィールドの文字列リテラルで種類を判別する「判別可能ユニオン（discriminated union）」を
// 多用している。Java の sealed interface + instanceof に近く、`switch (msg.type)` で型が自動的に絞り込まれる。

// 【補足】プロトコル版。hello の protocolVersion がこれと一致しない Host は非互換として切断される。
// `as const` で型が number ではなくリテラル型 9 になる。バンドル ID は接続経路（native / browser）ごとに期待値が決まる。
export const LIVE_HOST_PROTOCOL_VERSION = 9 as const;
export const LIVE_HOST_BUNDLE_ID = 'com.alibaba.qwen-code.live-host' as const;
export const LIVE_WEB_HOST_BUNDLE_ID =
  'com.alibaba.qwen-code.web-shell' as const;

/**
 * Which kind of audio endpoint holds the Host lease. Fixed by the ingress
 * route (`/live/host` vs `/live/web`), never trusted from the hello.
 *
 * 日本語
 * Host のリース（同時に 1 つだけ持てる音声端末としての占有権）を持っているのがどの種類の音声端末か。
 * 接続してきた経路（`/live/host` か `/live/web` か）で決まり、hello の自己申告は決して信用しない。
 */
export type LiveHostKind = 'native' | 'browser';

// 【補足】映像入力の取得元（画面 or カメラ）と取得方式（必要時だけ撮る on-demand / 常時送る live-feed）。
export type LiveVisualSource = 'screen' | 'camera';
export type LiveVisualMode = 'on-demand' | 'live-feed';

// 【補足】Live の「メモリ（記憶ライブラリ）」設定の状態。Host の UI に表示され、LiveMemoryAction で変更される。
export interface LiveMemoryState {
  enabled: boolean;
  visualEnabled: boolean;
  libraryId: string;
  model: string;
  libraries: Array<{ id: string; name: string }>;
  locked: boolean;
  error?: string;
}

// 【補足】Host からのメモリ設定変更要求。action ごとに必要なフィールドが異なるユニオン型。
// LiveHostMemoryAction は交差型（`&`）で、これに type / requestId / epoch を足したもの（Java の継承に近い合成）。
// 結果は requestId を対応付けた LiveMemoryResult（ok: true/false で判別）で返される。
export type LiveMemoryAction =
  | { action: 'set_enabled'; enabled: boolean }
  | { action: 'set_visual_enabled'; enabled: boolean }
  | { action: 'select'; libraryId: string }
  | { action: 'create'; name: string }
  | { action: 'rename'; libraryId: string; name: string }
  | { action: 'set_model'; model: string };

export type LiveHostMemoryAction = LiveMemoryAction & {
  type: 'host.memory_action';
  requestId: string;
  epoch: number;
};

export type LiveMemoryResult =
  | {
      type: 'host.memory_result';
      requestId: string;
      ok: true;
      memory: LiveMemoryState;
    }
  | {
      type: 'host.memory_result';
      requestId: string;
      ok: false;
      error: string;
      memory?: LiveMemoryState;
    };

// 【補足】デーモンが Host に指示する映像入力の設定（取得元・方式・fps・解像度など）。
// host.welcome / host.state に載せて送られる。
export interface LiveVisualInput {
  source: LiveVisualSource;
  mode: LiveVisualMode;
  screenDisplayId?: string;
  fps: number;
  cameraWidth?: number;
  cameraHeight?: number;
  cameraSnapshotWidth?: number;
  cameraSnapshotHeight?: number;
  liveWidth: number;
  liveHeight: number;
  snapshotWidth?: number;
  snapshotHeight?: number;
}
// 【補足】音声バイナリフレームのヘッダー長（バイト）。
// - 入力（Host → デーモン）: [epoch: 8 バイト big-endian][PCM16 音声本体]
// - 出力（デーモン → Host）: [epoch: 8 バイト][outputId: 8 バイト][PCM16 音声本体]
// epoch で古い通話の音声を、outputId で発話（再生単位）を識別する。
// live-host-coordinator.ts の sendOutputAudio() / 入力音声の受信処理で使われる。
export const LIVE_INPUT_AUDIO_EPOCH_BYTES = 8;
export const LIVE_OUTPUT_AUDIO_EPOCH_BYTES = 8;
export const LIVE_OUTPUT_AUDIO_ID_BYTES = 8;
export const LIVE_OUTPUT_AUDIO_HEADER_BYTES =
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES + LIVE_OUTPUT_AUDIO_ID_BYTES;

// 【補足】Live 通話の状態遷移。idle → starting → listening（聞き取り中）→ thinking（応答生成中）
// → speaking（読み上げ中）→ listening … と巡り、終了時に stopping → idle。unavailable は前提条件不足、error は失敗。
export type LiveState =
  | 'unavailable'
  | 'idle'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'stopping'
  | 'error';

// 【補足】Live を開始できない理由（ブロッカー）。Host 未接続・権限不足・音声デバイス不良・
// プロバイダー設定不備などを UI に伝え、ユーザーが何を直せばよいかを示すために使う。
export type LiveBlocker =
  | 'host_missing'
  | 'host_disconnected'
  | 'host_version'
  | 'microphone_permission'
  | 'camera_permission'
  | 'accessibility_permission'
  | 'screen_recording_permission'
  | 'audio_input'
  | 'audio_output'
  | 'global_shortcut'
  | 'appshot'
  | 'provider_config'
  | 'provider_unreachable';

export type LiveRequirementState =
  | 'ready'
  | 'missing'
  | 'denied'
  | 'unavailable'
  | 'checking';

// 【補足】Live 通話と結び付いた（応答を担当する）エージェントセッションの所在。ワークスペースとセッション ID で特定する。
export interface LiveSessionLocator {
  workspaceCwd: string;
  workspaceId?: string;
  sessionId: string;
}

// 【補足】Host とクライアント UI に配信される Live の状態スナップショット。v はスキーマ版。
// requirements は各前提条件（マイク・画面収録権限・プロバイダー等）の準備状態。
// `Partial<Record<K, V>>` は「キー K の一部を持つ、値が V のオブジェクト」（Java の Map<K,V> を型で固定した感覚）。
export interface LiveStatus {
  v: 1;
  available: boolean;
  state: LiveState;
  shortcut: string;
  blocker?: LiveBlocker;
  message?: string;
  callId?: string;
  coordinator?: LiveSessionLocator;
  inputMuted?: boolean;
  outputMuted?: boolean;
  transcript?: string;
  caption?: string;
  statusText?: string;
  pendingPermission?: {
    workspaceId: string;
    sessionId: string;
  };
  requirements?: Partial<
    Record<
      | 'host'
      | 'microphone'
      | 'camera'
      | 'accessibility'
      | 'screenRecording'
      | 'audioInput'
      | 'audioOutput'
      | 'globalShortcut'
      | 'appshot'
      | 'provider',
      LiveRequirementState
    >
  >;
  host?: {
    version?: string;
    protocolVersion?: number;
    kind?: LiveHostKind;
  };
}

export type LiveHostStatus = LiveStatus;

export type LivePermissionState = 'granted' | 'denied' | 'not_determined';

// 【補足】Host が接続直後に送る最初のメッセージ。プロトコル版・バンドル ID・インスタンス識別子、
// OS 権限の状態（permissions）、デバイス自己診断結果（selfChecks）を申告する。デーモンは検証後に
// host.welcome を返す（live-host-coordinator.ts）。instanceNonce は同じ接続で hello が再送されたときに同一 Host かを判定するのに使う。
export interface LiveHostHello {
  type: 'host.hello';
  /** Optional; when present it must match the ingress route's kind. （任意。指定する場合は接続経路の種別と一致しなければならない） */
  kind?: LiveHostKind;
  displayCaptureV1?: true;
  protocolVersion: number;
  hostVersion: string;
  bundleId: string;
  instanceNonce: string;
  capabilities?: {
    outputAudioEndMarkerV1: true;
  };
  permissions: {
    microphone: LivePermissionState;
    camera: LivePermissionState;
    accessibility: LivePermissionState;
    screenRecording: LivePermissionState;
  };
  selfChecks: {
    audioInput: boolean;
    audioOutput: boolean;
    globalShortcut: boolean;
    appshot: boolean;
    /**
     * A browser Host sets this when it can answer `host.capture_visual` from a
     * screen the user shares with it. Absent on Hosts that predate the field
     * and on every native Host, which captures through Appshot instead.
     *
     * 日本語
     * ユーザーが共有した画面から `host.capture_visual` に応答できるとき、ブラウザ Host がこれを設定する。
     * このフィールドより前の Host と、すべてのネイティブ Host では存在しない（ネイティブ Host は
     * 代わりに Appshot でキャプチャする）。
     */
    screenShare?: boolean;
  };
}

// 【補足】Host 上のユーザー操作（ショートカットやボタン）。toggle=開始/停止切替、new=新規通話、
// stop=停止、mute=入力/出力ミュート。epoch があれば現在の通話世代と照合し、古い操作は無視される。
export type LiveHostAction =
  | {
      type: 'host.action';
      action: 'toggle' | 'new' | 'stop';
      epoch?: number;
    }
  | {
      type: 'host.action';
      action: 'mute';
      inputMuted?: boolean;
      outputMuted?: boolean;
      epoch?: number;
    };

// 【補足】以下、Host → デーモンの個別メッセージ。pong=心拍（host.ping）への応答、shortcut_result=
// ショートカット変更の結果、playback_started/completed=出力音声（outputId 単位）の再生開始・完了通知。
export interface LiveHostPong {
  type: 'host.pong';
  pingId: string;
}

export interface LiveHostShortcutResult {
  type: 'host.shortcut_result';
  requestId: string;
  shortcut: string;
  success: boolean;
  error?: string;
}

export interface LiveHostPlaybackStarted {
  type: 'host.playback_started';
  epoch: number;
  outputId: number;
}

export interface LiveHostPlaybackCompleted {
  type: 'host.playback_completed';
  epoch: number;
  outputId: number;
}

// 【補足】live-feed モードで Host が送る映像フレーム（image は Base64 の画像）。
export interface LiveHostVisualFrame {
  type: 'host.visual_frame';
  epoch: number;
  source: LiveVisualSource;
  image: string;
  screenScope?: 'display';
  displayId?: string;
}

export interface LiveHostVisualSettings {
  type: 'host.visual_settings';
  epoch: number;
  source: LiveVisualSource;
  mode: LiveVisualMode;
  screenDisplayId?: string;
  permissions: {
    camera: LivePermissionState;
    accessibility: LivePermissionState;
    screenRecording: LivePermissionState;
  };
  appshot: boolean;
}

// 【補足】デーモンの host.capture_visual 要求に対する応答（requestId で対応付け）。
// success と source で 3 通りに判別される: 画面（アプリ名・アクセシビリティテキスト付き）/ カメラ / 失敗。
// screenshotPath はネイティブ Host が自分で保存したファイルのパス。ブラウザ Host の場合は無視され、
// デーモンが visual-capture-store.ts で image を保存し直す。
export type LiveHostVisualCaptureResult =
  | {
      type: 'host.visual_capture_result';
      requestId: string;
      success: true;
      source: 'screen';
      screenScope?: 'display';
      displayId?: string;
      image: string;
      width: number;
      height: number;
      appName: string;
      windowTitle?: string;
      accessibilityText: string;
      screenshotPath?: string;
    }
  | {
      type: 'host.visual_capture_result';
      requestId: string;
      success: true;
      source: 'camera';
      image: string;
      width: number;
      height: number;
      screenshotPath?: string;
    }
  | {
      type: 'host.visual_capture_result';
      requestId: string;
      success: false;
      error: string;
    };

// 【補足】Host UI の表示言語の状態・変更要求・結果。メモリ設定と同様に requestId で要求と結果を対応付ける。
export type LiveLanguageState = { language: 'en' | 'zh-CN' };
export type LiveHostLanguageAction = {
  type: 'host.language_action';
  requestId: string;
  epoch: number;
  language: LiveLanguageState['language'];
};
export type LiveLanguageResult =
  | {
      type: 'host.language_result';
      requestId: string;
      ok: true;
      uiLanguageV1: LiveLanguageState;
    }
  | {
      type: 'host.language_result';
      requestId: string;
      ok: false;
      error: string;
      uiLanguageV1?: LiveLanguageState;
    };

// 【補足】画面フィード（画面を連続送信する機能）の開始・停止・フレーム送信と、そのフェーズ。
// feedId で 1 回分のフィードを識別する。
export type LiveScreenFeedPhase =
  | 'starting'
  | 'streaming'
  | 'stopped'
  | 'error';

export type LiveScreenFeedMessage =
  | {
      type: 'host.screen_feed_start';
      epoch: number;
      feedId: string;
    }
  | { type: 'host.screen_feed_stop'; epoch: number; feedId: string }
  | {
      type: 'host.screen_feed_frame';
      epoch: number;
      feedId: string;
      image: string;
    };

// 【補足】Host → デーモンで送られうる JSON メッセージの全種類（判別可能ユニオン）。
export type LiveHostMessage =
  | LiveScreenFeedMessage
  | LiveHostHello
  | LiveHostAction
  | LiveHostMemoryAction
  | LiveHostPong
  | LiveHostShortcutResult
  | LiveHostPlaybackStarted
  | LiveHostPlaybackCompleted
  | LiveHostVisualFrame
  | LiveHostVisualSettings
  | LiveHostVisualCaptureResult;

// 【補足】デーモン → Host で送られうる JSON メッセージの全種類。主なもの:
// - host.welcome: hello 受理時の初回応答（対応機能フラグ *V1、心拍間隔、現在の epoch と状態）
// - host.state: 状態が変わるたびに送る更新
// - host.ping: 心拍。Host は host.pong で応答する
// - host.clear_output: 再生中の出力音声を破棄させる（ユーザーの割り込み時など）
// - host.capture_visual: 画面/カメラのスナップショットを要求する
// - host.error: 不正メッセージや古い epoch に対するエラー
// `xxxV1?: true` は「この機能に対応している」ことを示す任意フラグで、古い相手との互換性を保つために使われる。
export type LiveDaemonMessage =
  | {
      type: 'host.screen_feed_state';
      epoch: number;
      feedId: string;
      phase: LiveScreenFeedPhase;
      message?: string;
    }
  | {
      type: 'host.welcome';
      screenFeedV1?: true;
      protocolVersion: typeof LIVE_HOST_PROTOCOL_VERSION;
      daemonInstanceNonce: string;
      daemonShutdownV1?: true;
      displayCaptureV1?: true;
      uiLanguageV1?: LiveLanguageState;
      heartbeatIntervalMs: number;
      epoch: number;
      capabilities?: {
        outputAudioEndMarkerV1: true;
      };
      visualInput?: LiveVisualInput;
      memory?: LiveMemoryState;
      status: LiveHostStatus;
    }
  | {
      type: 'host.state';
      epoch: number;
      uiLanguageV1?: LiveLanguageState;
      visualInput?: LiveVisualInput;
      memory?: LiveMemoryState;
      status: LiveHostStatus;
    }
  | LiveMemoryResult
  | LiveLanguageResult
  | { type: 'host.ping'; pingId: string }
  | { type: 'host.clear_output'; epoch: number }
  | { type: 'host.output_audio_finished'; epoch: number; outputId: number }
  | { type: 'host.set_shortcut'; requestId: string; shortcut: string }
  | {
      type: 'host.capture_visual';
      requestId: string;
      epoch: number;
      source: LiveVisualSource;
      screenScope?: 'display';
      screenDisplayId?: string;
      snapshotWidth?: number;
      snapshotHeight?: number;
      persistAsset?: boolean;
    }
  | {
      type: 'host.error';
      code: 'invalid_message' | 'stale_epoch';
      message: string;
    };

export interface LiveMuteUpdate {
  inputMuted?: boolean;
  outputMuted?: boolean;
}

// 【補足】上流プロバイダー（DashScope Realtime）と Appshot（画面キャプチャ機能）の準備状態。
// `Extract<A, B>` は ユニオン A のうち B に該当するメンバーだけを取り出すユーティリティ型で、
// ここでは blocker をプロバイダー関連の 2 種類に制限している。
export interface LiveProviderReadiness {
  state: 'ready' | 'checking' | 'unavailable';
  blocker?: Extract<LiveBlocker, 'provider_config' | 'provider_unreachable'>;
  message?: string;
}

export interface LiveAppshotReadiness {
  state: 'ready' | 'checking' | 'unavailable';
  message?: string;
}
