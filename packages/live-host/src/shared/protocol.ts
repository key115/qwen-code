// 【補足】このファイルの役割: Live Host（macOS 常駐の Electron アプリ）とデーモン（Qwen Code の
// Live サーバー。packages/qwen-live/src/host/live-host-coordinator.ts 等）の間で WebSocket 上を流れる
// メッセージの「プロトコル定義」を一元管理する。
//   - テキストフレーム: JSON の制御メッセージ。Host→デーモンは HostControlMessage、
//     デーモン→Host は DaemonControlMessage（type フィールドで種類を判別するユニオン型）。
//   - バイナリフレーム: マイク入力音声（epoch ヘッダー + PCM16）と TTS 出力音声（epoch + outputId + PCM16）。
// 受信側は parseDaemonControlMessage() で「信用しない入力」として厳密に検証し、
// 送信側は encodeHostControlMessage() で送信前に自己検証する。
// 主な利用者: src/main/daemon-connection.ts（送受信の本体）、src/main/index.ts、
// src/preload/camera-engine.ts（カメラ画像の検証）、src/renderer/memory-panel.ts（メモリ操作の検証）。
// テストは src/main/__tests__/protocol.test.ts、memory-protocol.test.ts。
import { isLiveLanguage, type LiveLanguage } from '@qwen-code/qwen-live/i18n';
import {
  parseSubagentsSnapshot,
  type SubagentsSnapshot,
} from '@qwen-code/qwen-live/subagents';

// 【補足】プロトコル版。host.hello で送り、host.welcome の版と一致しなければ daemon-connection.ts が
// 'incompatible' として再接続しない切断にする。メッセージ形式を変えたら上げる必要がある。
export const LIVE_PROTOCOL_VERSION = 9;
// 【補足】以下はフレームサイズ等の上限値（バイト）。悪意ある/壊れたピアによるメモリ枯渇を防ぐ。
//   - CONTROL: JSON 制御フレーム 512KiB、INPUT_AUDIO: マイク音声 1 フレーム 64KiB、
//     INPUT_IMAGE: リアルタイム送信する JPEG 1 枚 190KiB、CAPTURE_ASSET: 保存用スナップショット 8MiB。
//   - *_EPOCH_BYTES / *_ID_BYTES: バイナリフレーム先頭のヘッダー長（64bit 整数 = 8 バイト）。
//   - *_WIRE_FRAME_BYTES: ヘッダーを含めた実際の送受信サイズの上限。
//   - MAX_SOCKET_BUFFERED_BYTES: WebSocket の未送信バッファ上限（超えたら音声送信を諦める）。
//   - VISUAL 系: 画像の幅・高さの下限/上限（REALTIME は Full HD、MAX は 8K まで）。
export const LIVE_HOST_BUNDLE_ID = 'com.alibaba.qwen-code.live-host';
export const MAX_CONTROL_FRAME_BYTES = 512 * 1024;
export const MAX_INPUT_AUDIO_FRAME_BYTES = 64 * 1024;
export const MAX_INPUT_IMAGE_FRAME_BYTES = 190 * 1024;
export const MAX_CAPTURE_ASSET_BYTES = 8 * 1024 * 1024;
export const INPUT_AUDIO_EPOCH_BYTES = 8;
export const MAX_INPUT_AUDIO_WIRE_FRAME_BYTES =
  INPUT_AUDIO_EPOCH_BYTES + MAX_INPUT_AUDIO_FRAME_BYTES;
export const MAX_OUTPUT_AUDIO_FRAME_BYTES = 256 * 1024;
export const OUTPUT_AUDIO_EPOCH_BYTES = 8;
export const OUTPUT_AUDIO_ID_BYTES = 8;
export const OUTPUT_AUDIO_HEADER_BYTES =
  OUTPUT_AUDIO_EPOCH_BYTES + OUTPUT_AUDIO_ID_BYTES;
export const MAX_OUTPUT_AUDIO_WIRE_FRAME_BYTES =
  OUTPUT_AUDIO_HEADER_BYTES + MAX_OUTPUT_AUDIO_FRAME_BYTES;
export const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
export const MAX_REALTIME_VISUAL_WIDTH = 1920;
export const MAX_REALTIME_VISUAL_HEIGHT = 1080;
export const MIN_VISUAL_WIDTH = 160;
export const MAX_VISUAL_WIDTH = 7680;
export const MIN_VISUAL_HEIGHT = 120;
export const MAX_VISUAL_HEIGHT = 4320;

// 【補足】映像入力のソース（画面 or カメラ）とモード。'on-demand' はモデルが必要なときだけ
// host.capture_visual で 1 枚取得、'live-feed' は fps に従って host.visual_frame を連続送信する。
export type VisualSource = 'screen' | 'camera';
export type VisualMode = 'on-demand' | 'live-feed';
export type UiLanguageState = { language: LiveLanguage };

// 【補足】デーモンから来た UI 言語状態を検証する。不正なら undefined（以降の parse 関数も同じ方針:
// 例外を投げず undefined を返し、呼び出し元がメッセージ全体を破棄する）。
function parseUiLanguageState(value: unknown): UiLanguageState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const language = (value as Record<string, unknown>).language;
  return isLiveLanguage(language) ? { language } : undefined;
}

// 【補足】Live 用の長期メモリ（会話内容を記憶するライブラリ）の状態。libraryId は選択中のライブラリ、
// locked は通話中などで変更できない状態、model はメモリ処理に使うモデル名【推測】。
export type MemoryState = {
  enabled: boolean;
  visualEnabled: boolean;
  libraryId: string;
  model: string;
  libraries: Array<{ id: string; name: string }>;
  locked: boolean;
  error?: string;
};

// 【補足】メモリ設定への操作。action フィールドで種類を判別する判別可能ユニオン（discriminated union）で、
// switch (x.action) の各 case 内では TypeScript が残りのフィールド型を自動で絞り込む。
// Java の sealed interface + record の組み合わせに近い。
export type MemoryAction =
  | { action: 'set_enabled'; enabled: boolean }
  | { action: 'set_visual_enabled'; enabled: boolean }
  | { action: 'select'; libraryId: string }
  | { action: 'create'; name: string }
  | { action: 'rename'; libraryId: string; name: string }
  | { action: 'set_model'; model: string };

// 【補足】host.memory_action への応答。requestId で要求と対応付け、ok で成否を判別する。
export type MemoryResult =
  | {
      type: 'host.memory_result';
      requestId: string;
      ok: true;
      memory: MemoryState;
    }
  | {
      type: 'host.memory_result';
      requestId: string;
      ok: false;
      error: string;
      memory?: MemoryState;
    };

// 【補足】デーモンが決める映像入力設定。live*: live-feed 時の解像度、snapshot*: 単発取得時の解像度、
// camera*: カメラの取得解像度。screenDisplayId は 'primary' または UUID（isScreenDisplayId 参照）。
export type VisualInput = {
  source: VisualSource;
  mode: VisualMode;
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
};

// 【補足】ディスプレイ ID の型ガード。'primary'（主画面）または 36 文字の UUID 形式のみ許可する。
// 正規表現の i フラグで大文字も許すが、parse 側で toLowerCase() して正規化している。
export function isScreenDisplayId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value === 'primary' ||
      (value.length === 36 &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
          value,
        )))
  );
}

// 【補足】TTS 出力音声 1 発話の識別子。epoch（通話の世代）+ outputId（その中の発話番号）。
// 再生開始/完了通知（host.playback_started / completed）で使う。
export type PlaybackIdentity = {
  epoch: number;
  outputId: number;
};

// 【補足】Host とデーモンが合意する追加機能フラグ。outputAudioEndMarkerV1 は
// 「出力音声の終了を host.output_audio_finished で明示通知する」機能（双方が合意したときだけ
// daemon-connection.ts がこの通知を処理する）。
export type HostCapabilities = {
  outputAudioEndMarkerV1: true;
};

// 【補足】`&` は交差型（intersection type）。PlaybackIdentity のフィールドに audio を足した型になる。
export type OutputAudioFrame = PlaybackIdentity & {
  audio: Uint8Array;
};

// 【補足】元画像サイズを、アスペクト比を保ったままリアルタイム送信用の上限（既定 1920x1080、
// 引数でさらに小さくできる）に収まるよう縮小したサイズを返す。拡大はしない（scale の上限は 1）。
// 例: 3840x2160 → 1920x1080、1000x500 → そのまま。
// `??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse 相当）。
// 主な呼び出し元: src/preload/camera-engine.ts、src/main/index.ts（画面キャプチャ縮小）。
export function fitRealtimeVisualDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maximumWidth?: number,
  maximumHeight?: number,
): { width: number; height: number } {
  const widthLimit = Math.min(
    maximumWidth ?? MAX_REALTIME_VISUAL_WIDTH,
    MAX_REALTIME_VISUAL_WIDTH,
  );
  const heightLimit = Math.min(
    maximumHeight ?? MAX_REALTIME_VISUAL_HEIGHT,
    MAX_REALTIME_VISUAL_HEIGHT,
  );
  const scale = Math.min(
    1,
    widthLimit / sourceWidth,
    heightLimit / sourceHeight,
  );
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}

// 【補足】macOS の権限（TCC）の状態。not_determined はまだユーザーに尋ねていない状態。
export type PermissionState = 'granted' | 'denied' | 'not_determined';

export type HostPermissions = {
  microphone: PermissionState;
  camera: PermissionState;
  accessibility: PermissionState;
  screenRecording: PermissionState;
};

// 【補足】Host 自身の動作確認結果。audioInput/Output: 音声デバイスの初期化、globalShortcut:
// グローバルショートカット登録、appshot: ネイティブ画面取得モジュールが使えるか。
export type HostSelfChecks = {
  audioInput: boolean;
  audioOutput: boolean;
  globalShortcut: boolean;
  appshot: boolean;
  /**
   * Browser Hosts only: they answer `host.capture_visual` from a screen the
   * user shares with the page. This Host captures through Appshot and never
   * sets it.
   *
   * 日本語
   * ブラウザ版 Host 専用: ユーザーがページに共有した画面から `host.capture_visual` に応答する。
   * このネイティブ Host は Appshot で画面を取得するため、この値を設定しない。
   */
  screenShare?: boolean;
};

// 【補足】音声通話の状態遷移。idle → starting → listening（ユーザー発話待ち）→ thinking（モデル処理中）
// → speaking（TTS 再生中）→ listening … を繰り返し、終了時は stopping → idle。
// unavailable は前提条件不足（blocker に理由）、error は異常終了。
export type LiveCallState =
  | 'unavailable'
  | 'idle'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'stopping'
  | 'error';

// 【補足】デーモンが管理する Live 通話の状態。v はスキーマ版（現状 1 固定のリテラル型）。
//   - blocker: 開始できない理由コード（例: 'host_disconnected'）。
//   - transcript / caption / statusText: ユーザー発話の文字起こし・応答字幕・状態表示文言。
//   - pendingPermission: ツール実行の承認待ちがあるワークスペース/セッション（Web Shell で承認させる）。
//   - requirements: 各前提条件の準備状況。Partial<Record<K, V>> は「K の各キーを省略可能に持つオブジェクト」。
export type LiveStatus = {
  v: 1;
  available: boolean;
  state: LiveCallState;
  shortcut: string;
  blocker?: string;
  message?: string;
  callId?: string;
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
      'ready' | 'missing' | 'denied' | 'unavailable' | 'checking'
    >
  >;
  host?: {
    version?: string;
    protocolVersion?: number;
    /**
     * `'browser'` when a Web Shell page holds the Host lease over `/live/web`.
     * The daemon omits it for this native Host.
     *
     * 日本語
     * Web Shell のページが `/live/web` 経由で Host のリース（占有権）を持っているときは `'browser'`。
     * このネイティブ Host の場合、デーモンはこのフィールドを省略する。
     */
    kind?: 'native' | 'browser';
  };
};

// 【補足】接続直後に Host が最初に送るハンドシェイクメッセージ（daemon-connection.ts で送信）。
// 版・バンドル ID・instanceNonce（Host インスタンスごとの乱数。多重起動や再起動の区別用）、
// 対応機能フラグ（*V1: true）、権限と自己診断結果を伝える。デーモンは host.welcome で応答する。
export type HostHello = {
  type: 'host.hello';
  /** Fixed by the ingress route on the daemon; this Host never sends it. （デーモン側の受付ルートで固定される値で、この Host は送らない） */
  kind?: 'native';
  displayCaptureV1?: true;
  subagentsV1?: true;
  protocolVersion: number;
  hostVersion: string;
  bundleId: typeof LIVE_HOST_BUNDLE_ID;
  instanceNonce: string;
  capabilities?: HostCapabilities;
  permissions: HostPermissions;
  selfChecks: HostSelfChecks;
};

// 【補足】ユーザー操作（ショートカット・ボタン）をデーモンへ伝えるメッセージ。
// toggle: 通話開始/停止、new: 新しい会話、stop: 停止、mute: マイク/スピーカーのミュート状態。
// epoch を付けると「その通話に対する操作」として、古い通話への誤操作を防げる。
export type HostAction =
  | { type: 'host.action'; action: 'toggle' | 'new' | 'stop'; epoch?: number }
  | {
      type: 'host.action';
      action: 'mute';
      inputMuted: boolean;
      outputMuted: boolean;
      epoch?: number;
    };

// 【補足】Host → デーモンの全制御メッセージ（type で判別）。主なもの:
//   - host.pong: host.ping（ハートビート）への応答。
//   - host.shortcut_result: host.set_shortcut（ショートカット変更要求）の結果。
//   - host.playback_started / completed: TTS 音声の再生開始/完了通知（割り込み判定などに使われる【推測】）。
//   - host.visual_frame: live-feed モードで送る JPEG（base64）。
//   - host.visual_settings: ユーザーが UI で変えた映像設定と権限状態。
//   - host.visual_capture_result: host.capture_visual への応答（画面なら前面アプリ名・
//     アクセシビリティテキストも含む）。success で成功/失敗を判別。
export type HostControlMessage =
  | HostHello
  | HostAction
  | {
      type: 'host.language_action';
      requestId: string;
      epoch: number;
      language: LiveLanguage;
    }
  | (MemoryAction & {
      type: 'host.memory_action';
      requestId: string;
      epoch: number;
    })
  | { type: 'host.pong'; pingId: string }
  | {
      type: 'host.shortcut_result';
      requestId: string;
      shortcut: string;
      success: boolean;
      error?: string;
    }
  | { type: 'host.playback_started'; epoch: number; outputId: number }
  | { type: 'host.playback_completed'; epoch: number; outputId: number }
  | {
      type: 'host.visual_frame';
      epoch: number;
      source: VisualSource;
      image: string;
      screenScope?: 'display';
      displayId?: string;
    }
  | {
      type: 'host.visual_settings';
      epoch: number;
      source: VisualSource;
      mode: VisualMode;
      screenDisplayId?: string;
      permissions: Pick<
        HostPermissions,
        'camera' | 'accessibility' | 'screenRecording'
      >;
      appshot: boolean;
    }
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

// 【補足】デーモン → Host の全制御メッセージ。主なもの:
//   - host.welcome: ハンドシェイク応答。ハートビート間隔・現在の epoch・各種状態の初期値を含む。
//   - host.state: 通話状態などの更新通知。host.subagents: サブエージェント一覧の更新。
//   - host.language_result / host.memory_result: Host からの要求への応答。
//   - host.clear_output: 再生中/キュー中の出力音声を破棄させる（ユーザーの割り込み時など）。
//   - host.capture_visual: 画面/カメラ画像 1 枚の取得要求。persistAsset なら保存用の高解像度版も。
//   - host.error: エラー通知（code は機械判定用）。
export type DaemonControlMessage =
  | {
      type: 'host.welcome';
      protocolVersion: number;
      daemonInstanceNonce: string;
      daemonShutdownV1?: true;
      displayCaptureV1?: true;
      heartbeatIntervalMs: number;
      epoch: number;
      capabilities?: HostCapabilities;
      visualInput?: VisualInput;
      memory?: MemoryState;
      uiLanguageV1?: UiLanguageState;
      subagentsV1?: SubagentsSnapshot;
      subagentsControlV1?: true;
      status: LiveStatus;
    }
  | {
      type: 'host.state';
      epoch: number;
      visualInput?: VisualInput;
      memory?: MemoryState;
      uiLanguageV1?: UiLanguageState;
      subagentsV1?: SubagentsSnapshot;
      status: LiveStatus;
    }
  | { type: 'host.subagents'; subagentsV1: SubagentsSnapshot }
  | {
      type: 'host.language_result';
      requestId: string;
      ok: true;
      uiLanguageV1: UiLanguageState;
    }
  | {
      type: 'host.language_result';
      requestId: string;
      ok: false;
      error: string;
      uiLanguageV1?: UiLanguageState;
    }
  | MemoryResult
  | { type: 'host.ping'; pingId: string }
  | { type: 'host.clear_output'; epoch: number }
  | { type: 'host.output_audio_finished'; epoch: number; outputId: number }
  | { type: 'host.set_shortcut'; requestId: string; shortcut: string }
  | {
      type: 'host.capture_visual';
      requestId: string;
      epoch: number;
      source: VisualSource;
      screenScope?: 'display';
      screenDisplayId?: string;
      snapshotWidth?: number;
      snapshotHeight?: number;
      persistAsset?: boolean;
    }
  | { type: 'host.error'; code: string; message?: string };

// 【補足】受信した state 文字列の検証用集合。型（LiveCallState）は実行時に存在しないため、
// 実行時チェック用に同じ値を Set として持っている（Java の enum.valueOf のような仕組みは無い）。
const LIVE_STATES = new Set<LiveCallState>([
  'unavailable',
  'idle',
  'starting',
  'listening',
  'thinking',
  'speaking',
  'stopping',
  'error',
]);

// 【補足】「配列でも null でもない普通のオブジェクト」かを判定する型ガード。JSON 検証の起点。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】capabilities は既知のキー 1 つだけを厳密に許可する（未知の機能が混ざっていたら不正扱い）。
function parseHostCapabilities(value: unknown): HostCapabilities | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    value.outputAudioEndMarkerV1 !== true
  ) {
    return undefined;
  }
  return { outputAudioEndMarkerV1: true };
}

// 【補足】長さ上限付きの文字列取り出し。文字列でない/長すぎる場合は undefined。
// 受信データの各文字列フィールドに上限を課して巨大データを弾くための共通ヘルパー。
function boundedString(
  value: unknown,
  maximumLength: number,
): string | undefined {
  return typeof value === 'string' && value.length <= maximumLength
    ? value
    : undefined;
}

// 【補足】メモリライブラリ ID の形式（英数字始まり、最大 64 文字、英数字・_・- のみ）。
const MEMORY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// 【補足】ライブラリ名/モデル名の検証。空白のみ不可、文字数上限（Array.from で数えるので
// サロゲートペアの絵文字も 1 文字扱い）、\p{C}（制御文字・不可視文字などの Unicode カテゴリ C）を禁止。

function memoryName(value: unknown, maximumLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Array.from(value).length <= maximumLength &&
    !/\p{C}/u.test(value)
  );
}

// 【補足】メモリ操作要求を検証して正規化（名前の前後空白を trim）する。
// renderer/memory-panel.ts（UI 入力の事前検証）と encodeHostControlMessage（送信前検証）から呼ばれる。
export function parseMemoryAction(value: unknown): MemoryAction | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.action) {
    case 'set_enabled':
    case 'set_visual_enabled':
      return typeof value.enabled === 'boolean'
        ? { action: value.action, enabled: value.enabled }
        : undefined;
    case 'select':
      return typeof value.libraryId === 'string' &&
        MEMORY_ID.test(value.libraryId)
        ? { action: value.action, libraryId: value.libraryId }
        : undefined;
    case 'create':
      return memoryName(value.name, 80)
        ? { action: value.action, name: value.name.trim() }
        : undefined;
    case 'rename':
      return typeof value.libraryId === 'string' &&
        MEMORY_ID.test(value.libraryId) &&
        memoryName(value.name, 80)
        ? {
            action: value.action,
            libraryId: value.libraryId,
            name: value.name.trim(),
          }
        : undefined;
    case 'set_model':
      return memoryName(value.model, 256)
        ? { action: value.action, model: value.model.trim() }
        : undefined;
    default:
      return undefined;
  }
}

// 【補足】デーモンから受け取ったメモリ状態を検証する。ライブラリ ID の重複（seen で検出）も不正扱い。
// 既知のフィールドだけを詰め直した新しいオブジェクトを返すので、未知のフィールドは捨てられる。
export function parseMemoryState(value: unknown): MemoryState | undefined {
  if (
    !isRecord(value) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.visualEnabled !== 'boolean' ||
    typeof value.locked !== 'boolean' ||
    typeof value.libraryId !== 'string' ||
    !MEMORY_ID.test(value.libraryId) ||
    !memoryName(value.model, 256) ||
    !Array.isArray(value.libraries) ||
    (value.error !== undefined &&
      boundedString(value.error, 1024) === undefined)
  ) {
    return undefined;
  }
  const libraries: MemoryState['libraries'] = [];
  const seen = new Set<string>();
  for (const library of value.libraries) {
    if (
      !isRecord(library) ||
      typeof library.id !== 'string' ||
      !MEMORY_ID.test(library.id) ||
      !memoryName(library.name, 80) ||
      seen.has(library.id)
    ) {
      return undefined;
    }
    seen.add(library.id);
    libraries.push({ id: library.id, name: library.name });
  }
  return {
    enabled: value.enabled,
    visualEnabled: value.visualEnabled,
    libraryId: value.libraryId,
    model: value.model,
    libraries,
    locked: value.locked,
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}

// 【補足】以下 2 つは LiveStatus.requirements の検証用。キー一覧を as const で読み取り専用タプルにし、
// for...of で回したときに key が 'host' | 'microphone' | ... のリテラル型になるようにしている。

const REQUIREMENT_STATES = new Set([
  'ready',
  'missing',
  'denied',
  'unavailable',
  'checking',
]);

const REQUIREMENT_KEYS = [
  'host',
  'microphone',
  'camera',
  'accessibility',
  'screenRecording',
  'audioInput',
  'audioOutput',
  'globalShortcut',
  'appshot',
  'provider',
] as const;

// 【補足】デーモンから受け取った通話状態を検証する。必須フィールド（v=1、available、shortcut、state）が
// 不正ならメッセージ全体を拒否し、任意フィールドは不正なものを個別に捨てて（ベストエフォートで）残す。
// 文字列には用途ごとに長さ上限（transcript/caption は 8192 など）を課す。
export function parseLiveStatus(value: unknown): LiveStatus | undefined {
  const shortcut = isRecord(value)
    ? boundedString(value.shortcut, 128)
    : undefined;
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.available !== 'boolean' ||
    shortcut === undefined
  ) {
    return undefined;
  }
  if (
    typeof value.state !== 'string' ||
    !LIVE_STATES.has(value.state as LiveCallState)
  ) {
    return undefined;
  }

  const status: LiveStatus = {
    v: 1,
    available: value.available,
    state: value.state as LiveCallState,
    shortcut,
  };
  const blocker = boundedString(value.blocker, 128);
  const message = boundedString(value.message, 1_024);
  const callId = boundedString(value.callId, 256);
  const transcript = boundedString(value.transcript, 8_192);
  const caption = boundedString(value.caption, 8_192);
  const statusText = boundedString(value.statusText, 512);
  if (blocker) status.blocker = blocker;
  if (message) status.message = message;
  if (callId) status.callId = callId;
  if (transcript) status.transcript = transcript;
  if (caption) status.caption = caption;
  if (statusText) status.statusText = statusText;
  if (isRecord(value.pendingPermission)) {
    const workspaceId = boundedString(value.pendingPermission.workspaceId, 512);
    const sessionId = boundedString(value.pendingPermission.sessionId, 256);
    if (workspaceId && sessionId) {
      status.pendingPermission = { workspaceId, sessionId };
    }
  }
  if (typeof value.inputMuted === 'boolean')
    status.inputMuted = value.inputMuted;
  if (typeof value.outputMuted === 'boolean')
    status.outputMuted = value.outputMuted;
  if (isRecord(value.requirements)) {
    const requirements: NonNullable<LiveStatus['requirements']> = {};
    for (const key of REQUIREMENT_KEYS) {
      const requirement = value.requirements[key];
      if (
        typeof requirement === 'string' &&
        REQUIREMENT_STATES.has(requirement)
      ) {
        requirements[key] = requirement as NonNullable<
          LiveStatus['requirements']
        >[typeof key];
      }
    }
    status.requirements = requirements;
  }
  if (isRecord(value.host)) {
    const version = boundedString(value.host.version, 128);
    const protocolVersion = Number.isSafeInteger(value.host.protocolVersion)
      ? Number(value.host.protocolVersion)
      : undefined;
    status.host = {
      ...(version ? { version } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    };
  }
  return status;
}

// 【補足】映像入力設定の検証。サイズ系は「幅と高さはペアで指定」かつ整数かつ範囲内であること、
// fps は 0.1〜10 であることを確認する。screenDisplayId は小文字に正規化して返す。
// `...(cond ? { x } : {})` はスプレッド構文で「条件を満たすときだけプロパティを足す」定石。
function parseVisualInput(value: unknown): VisualInput | undefined {
  if (!isRecord(value)) return undefined;
  const source = value.source;
  const mode = value.mode;
  const cameraWidth = value.cameraWidth;
  const cameraHeight = value.cameraHeight;
  const hasCameraSize = cameraWidth !== undefined || cameraHeight !== undefined;
  const cameraSnapshotWidth = value.cameraSnapshotWidth;
  const cameraSnapshotHeight = value.cameraSnapshotHeight;
  const hasCameraSnapshotSize =
    cameraSnapshotWidth !== undefined || cameraSnapshotHeight !== undefined;
  const snapshotWidth = value.snapshotWidth;
  const snapshotHeight = value.snapshotHeight;
  const hasSnapshotSize =
    snapshotWidth !== undefined || snapshotHeight !== undefined;
  if (
    (source !== 'screen' && source !== 'camera') ||
    (mode !== 'on-demand' && mode !== 'live-feed') ||
    (value.screenDisplayId !== undefined &&
      !isScreenDisplayId(value.screenDisplayId)) ||
    typeof value.fps !== 'number' ||
    !Number.isFinite(value.fps) ||
    value.fps < 0.1 ||
    value.fps > 10 ||
    (hasCameraSize &&
      (!Number.isInteger(cameraWidth) ||
        Number(cameraWidth) < MIN_VISUAL_WIDTH ||
        Number(cameraWidth) > 3840 ||
        !Number.isInteger(cameraHeight) ||
        Number(cameraHeight) < MIN_VISUAL_HEIGHT ||
        Number(cameraHeight) > 2160)) ||
    (hasCameraSnapshotSize &&
      (!Number.isInteger(cameraSnapshotWidth) ||
        Number(cameraSnapshotWidth) < MIN_VISUAL_WIDTH ||
        Number(cameraSnapshotWidth) > MAX_VISUAL_WIDTH ||
        !Number.isInteger(cameraSnapshotHeight) ||
        Number(cameraSnapshotHeight) < MIN_VISUAL_HEIGHT ||
        Number(cameraSnapshotHeight) > MAX_VISUAL_HEIGHT)) ||
    !Number.isInteger(value.liveWidth) ||
    Number(value.liveWidth) < MIN_VISUAL_WIDTH ||
    Number(value.liveWidth) > 3840 ||
    !Number.isInteger(value.liveHeight) ||
    Number(value.liveHeight) < MIN_VISUAL_HEIGHT ||
    Number(value.liveHeight) > 2160 ||
    (hasSnapshotSize &&
      (!Number.isInteger(snapshotWidth) ||
        Number(snapshotWidth) < MIN_VISUAL_WIDTH ||
        Number(snapshotWidth) > MAX_VISUAL_WIDTH ||
        !Number.isInteger(snapshotHeight) ||
        Number(snapshotHeight) < MIN_VISUAL_HEIGHT ||
        Number(snapshotHeight) > MAX_VISUAL_HEIGHT))
  ) {
    return undefined;
  }
  return {
    source,
    mode,
    ...(typeof value.screenDisplayId === 'string'
      ? { screenDisplayId: value.screenDisplayId.toLowerCase() }
      : {}),
    fps: value.fps,
    ...(typeof cameraWidth === 'number' ? { cameraWidth } : {}),
    ...(typeof cameraHeight === 'number' ? { cameraHeight } : {}),
    ...(typeof cameraSnapshotWidth === 'number' ? { cameraSnapshotWidth } : {}),
    ...(typeof cameraSnapshotHeight === 'number'
      ? { cameraSnapshotHeight }
      : {}),
    liveWidth: Number(value.liveWidth),
    liveHeight: Number(value.liveHeight),
    ...(typeof snapshotWidth === 'number' ? { snapshotWidth } : {}),
    ...(typeof snapshotHeight === 'number' ? { snapshotHeight } : {}),
  };
}

// 【補足】デーモンから受信したテキストフレーム（JSON 文字列）を検証して型付きメッセージに変換する。
// 呼び出し元: src/main/daemon-connection.ts の WebSocket 'message' ハンドラ。
// 処理の流れ:
//   1. バイト数が MAX_CONTROL_FRAME_BYTES を超えたら即拒否（JSON.parse する前に弾いて負荷を抑える）。
//   2. JSON.parse（失敗したら undefined）。type が文字列でなければ拒否。
//   3. type ごとに必須フィールドを検証し、既知のフィールドだけで新しいオブジェクトを組み立てて返す。
//   4. 未知の type は undefined（呼び出し元で無視される）。
// 例外を投げずに undefined を返す設計なので、呼び出し側は「不正メッセージ = 無視」で済む。
export function parseDaemonControlMessage(
  data: string,
): DaemonControlMessage | undefined {
  if (Buffer.byteLength(data, 'utf8') > MAX_CONTROL_FRAME_BYTES)
    return undefined;

  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.type !== 'string') return undefined;

  // 【補足】welcome: ハンドシェイク応答。任意フィールドも「存在するのに不正」なら全体を拒否する（厳格）。
  // heartbeatIntervalMs はデーモンの値を 1〜30 秒に丸めて、極端な値で Host が暴走しないようにする。
  if (value.type === 'host.welcome') {
    const uiLanguageV1 = parseUiLanguageState(value.uiLanguageV1);
    const subagentsV1 = parseSubagentsSnapshot(value.subagentsV1);
    const status = parseLiveStatus(value.status);
    const daemonInstanceNonce = boundedString(value.daemonInstanceNonce, 256);
    const capabilities =
      value.capabilities === undefined
        ? undefined
        : parseHostCapabilities(value.capabilities);
    const visualInput =
      value.visualInput === undefined
        ? undefined
        : parseVisualInput(value.visualInput);
    const memory =
      value.memory === undefined ? undefined : parseMemoryState(value.memory);
    if (
      !Number.isSafeInteger(value.protocolVersion) ||
      !Number.isSafeInteger(value.heartbeatIntervalMs) ||
      !Number.isSafeInteger(value.epoch) ||
      Number(value.epoch) < 0 ||
      !daemonInstanceNonce ||
      (value.daemonShutdownV1 !== undefined &&
        value.daemonShutdownV1 !== true) ||
      (value.displayCaptureV1 !== undefined &&
        value.displayCaptureV1 !== true) ||
      (value.capabilities !== undefined && !capabilities) ||
      (value.visualInput !== undefined && !visualInput) ||
      (value.memory !== undefined && !memory) ||
      (value.uiLanguageV1 !== undefined && !uiLanguageV1) ||
      (value.subagentsV1 !== undefined && !subagentsV1) ||
      (value.subagentsControlV1 !== undefined &&
        value.subagentsControlV1 !== true) ||
      !status
    ) {
      return undefined;
    }
    return {
      type: 'host.welcome',
      protocolVersion: Number(value.protocolVersion),
      daemonInstanceNonce,
      ...(value.daemonShutdownV1 === true
        ? { daemonShutdownV1: true as const }
        : {}),
      ...(value.displayCaptureV1 === true
        ? { displayCaptureV1: true as const }
        : {}),
      heartbeatIntervalMs: Math.min(
        30_000,
        Math.max(1_000, Number(value.heartbeatIntervalMs)),
      ),
      epoch: Number(value.epoch),
      ...(capabilities ? { capabilities } : {}),
      ...(visualInput ? { visualInput } : {}),
      ...(memory ? { memory } : {}),
      ...(uiLanguageV1 ? { uiLanguageV1 } : {}),
      ...(subagentsV1 ? { subagentsV1 } : {}),
      ...(value.subagentsControlV1 === true
        ? { subagentsControlV1: true as const }
        : {}),
      status,
    };
  }

  if (value.type === 'host.state') {
    const uiLanguageV1 = parseUiLanguageState(value.uiLanguageV1);
    const subagentsV1 = parseSubagentsSnapshot(value.subagentsV1);
    const status = parseLiveStatus(value.status);
    const visualInput =
      value.visualInput === undefined
        ? undefined
        : parseVisualInput(value.visualInput);
    const memory =
      value.memory === undefined ? undefined : parseMemoryState(value.memory);
    return status &&
      Number.isSafeInteger(value.epoch) &&
      Number(value.epoch) >= 0 &&
      (value.visualInput === undefined || visualInput) &&
      (value.memory === undefined || memory) &&
      (value.uiLanguageV1 === undefined || uiLanguageV1) &&
      (value.subagentsV1 === undefined || subagentsV1)
      ? {
          type: 'host.state',
          epoch: Number(value.epoch),
          ...(visualInput ? { visualInput } : {}),
          ...(memory ? { memory } : {}),
          ...(uiLanguageV1 ? { uiLanguageV1 } : {}),
          ...(subagentsV1 ? { subagentsV1 } : {}),
          status,
        }
      : undefined;
  }

  if (value.type === 'host.subagents') {
    const subagentsV1 = parseSubagentsSnapshot(value.subagentsV1);
    return subagentsV1 ? { type: 'host.subagents', subagentsV1 } : undefined;
  }

  if (value.type === 'host.language_result') {
    const requestId = boundedString(value.requestId, 128);
    const uiLanguageV1 = parseUiLanguageState(value.uiLanguageV1);
    if (!requestId || (value.uiLanguageV1 !== undefined && !uiLanguageV1))
      return undefined;
    if (value.ok === true && uiLanguageV1)
      return {
        type: 'host.language_result',
        requestId,
        ok: true,
        uiLanguageV1,
      };
    const error = boundedString(value.error, 1024);
    return value.ok === false && error
      ? {
          type: 'host.language_result',
          requestId,
          ok: false,
          error,
          ...(uiLanguageV1 ? { uiLanguageV1 } : {}),
        }
      : undefined;
  }

  if (value.type === 'host.memory_result') {
    const requestId = boundedString(value.requestId, 128);
    const memory =
      value.memory === undefined ? undefined : parseMemoryState(value.memory);
    if (!requestId || (value.memory !== undefined && !memory)) return undefined;
    if (value.ok === true && memory) {
      return { type: 'host.memory_result', requestId, ok: true, memory };
    }
    const error = boundedString(value.error, 1024);
    return value.ok === false && error
      ? {
          type: 'host.memory_result',
          requestId,
          ok: false,
          error,
          ...(memory ? { memory } : {}),
        }
      : undefined;
  }

  if (value.type === 'host.ping') {
    const pingId = boundedString(value.pingId, 128);
    return pingId ? { type: 'host.ping', pingId } : undefined;
  }

  if (value.type === 'host.clear_output') {
    return Number.isSafeInteger(value.epoch) && Number(value.epoch) >= 0
      ? { type: 'host.clear_output', epoch: Number(value.epoch) }
      : undefined;
  }

  if (value.type === 'host.output_audio_finished') {
    return Number.isSafeInteger(value.epoch) &&
      Number(value.epoch) >= 0 &&
      Number.isSafeInteger(value.outputId) &&
      Number(value.outputId) >= 0
      ? {
          type: 'host.output_audio_finished',
          epoch: Number(value.epoch),
          outputId: Number(value.outputId),
        }
      : undefined;
  }

  if (value.type === 'host.set_shortcut') {
    const requestId = boundedString(value.requestId, 128);
    const shortcut = boundedString(value.shortcut, 128);
    return requestId && shortcut !== undefined
      ? { type: 'host.set_shortcut', requestId, shortcut }
      : undefined;
  }

  if (value.type === 'host.capture_visual') {
    const requestId = boundedString(value.requestId, 128);
    const source = value.source;
    const snapshotWidth = value.snapshotWidth;
    const snapshotHeight = value.snapshotHeight;
    const persistAsset = value.persistAsset;
    const hasSnapshotSize =
      snapshotWidth !== undefined || snapshotHeight !== undefined;
    return requestId &&
      Number.isSafeInteger(value.epoch) &&
      Number(value.epoch) >= 0 &&
      (source === 'screen' || source === 'camera') &&
      (value.screenScope === undefined ||
        (value.screenScope === 'display' && source === 'screen')) &&
      (value.screenDisplayId === undefined ||
        (value.screenScope === 'display' &&
          isScreenDisplayId(value.screenDisplayId))) &&
      (!hasSnapshotSize ||
        (Number.isInteger(snapshotWidth) &&
          Number(snapshotWidth) >= MIN_VISUAL_WIDTH &&
          Number(snapshotWidth) <= MAX_VISUAL_WIDTH &&
          Number.isInteger(snapshotHeight) &&
          Number(snapshotHeight) >= MIN_VISUAL_HEIGHT &&
          Number(snapshotHeight) <= MAX_VISUAL_HEIGHT)) &&
      (persistAsset === undefined || typeof persistAsset === 'boolean')
      ? {
          type: 'host.capture_visual',
          requestId,
          epoch: Number(value.epoch),
          source,
          ...(value.screenScope === 'display'
            ? { screenScope: 'display' as const }
            : {}),
          ...(typeof value.screenDisplayId === 'string'
            ? { screenDisplayId: value.screenDisplayId.toLowerCase() }
            : {}),
          ...(typeof snapshotWidth === 'number' ? { snapshotWidth } : {}),
          ...(typeof snapshotHeight === 'number' ? { snapshotHeight } : {}),
          ...(typeof persistAsset === 'boolean' ? { persistAsset } : {}),
        }
      : undefined;
  }

  if (value.type === 'host.error') {
    const code = boundedString(value.code, 128);
    const message = boundedString(value.message, 1_024);
    if (!code) return undefined;
    return message
      ? { type: 'host.error', code, message }
      : { type: 'host.error', code };
  }

  return undefined;
}

// 【補足】Host → デーモンの制御メッセージを JSON 文字列にする。型だけでは保証できない値の範囲
// （epoch が非負の安全な整数か、JPEG が正しいか、displayId の形式など）を送信前に検証し、
// 不正なら例外を投げる（＝自分側のバグを早期に検出する）。サイズ上限超過も例外。
// 呼び出し元: src/main/daemon-connection.ts の各送信処理。
export function encodeHostControlMessage(message: HostControlMessage): string {
  if (
    message.type === 'host.hello' &&
    message.displayCaptureV1 !== undefined &&
    message.displayCaptureV1 !== true
  )
    throw new Error('Invalid display capture capability');
  if (
    message.type === 'host.hello' &&
    message.subagentsV1 !== undefined &&
    message.subagentsV1 !== true
  )
    throw new Error('Invalid subagents capability');
  if (
    message.type === 'host.language_action' &&
    (!isLiveLanguage(message.language) ||
      !boundedString(message.requestId, 128) ||
      !Number.isSafeInteger(message.epoch) ||
      message.epoch < 0)
  )
    throw new Error('Invalid Live Host language action');
  if (
    message.type === 'host.memory_action' &&
    (!Number.isSafeInteger(message.epoch) ||
      message.epoch < 0 ||
      !boundedString(message.requestId, 128) ||
      !parseMemoryAction(message))
  ) {
    throw new Error('Invalid Live Host memory action');
  }
  if (
    message.type === 'host.visual_frame' &&
    (!Number.isSafeInteger(message.epoch) ||
      message.epoch < 0 ||
      (message.source !== 'screen' && message.source !== 'camera') ||
      ((message.screenScope !== undefined || message.displayId !== undefined) &&
        (message.source !== 'screen' ||
          message.screenScope !== 'display' ||
          message.displayId === 'primary' ||
          !isScreenDisplayId(message.displayId))) ||
      !isValidInputImageFrame(message.image))
  ) {
    throw new Error('Invalid Live Host visual frame');
  }
  if (
    message.type === 'host.visual_settings' &&
    (!Number.isSafeInteger(message.epoch) ||
      message.epoch < 0 ||
      (message.source !== 'screen' && message.source !== 'camera') ||
      (message.mode !== 'on-demand' && message.mode !== 'live-feed') ||
      (message.screenDisplayId !== undefined &&
        !isScreenDisplayId(message.screenDisplayId)) ||
      !['granted', 'denied', 'not_determined'].includes(
        message.permissions.camera,
      ) ||
      !['granted', 'denied', 'not_determined'].includes(
        message.permissions.accessibility,
      ) ||
      !['granted', 'denied', 'not_determined'].includes(
        message.permissions.screenRecording,
      ) ||
      typeof message.appshot !== 'boolean')
  ) {
    throw new Error('Invalid Live Host visual settings');
  }
  if (
    message.type === 'host.visual_capture_result' &&
    message.success &&
    (!isValidInputImageFrame(message.image) ||
      !Number.isSafeInteger(message.width) ||
      message.width <= 0 ||
      !Number.isSafeInteger(message.height) ||
      message.height <= 0)
  ) {
    throw new Error('Invalid Live Host visual capture');
  }
  if (
    message.type === 'host.visual_capture_result' &&
    message.success &&
    message.source === 'screen' &&
    (message.screenScope !== undefined || message.displayId !== undefined) &&
    (message.screenScope !== 'display' ||
      message.displayId === 'primary' ||
      !isScreenDisplayId(message.displayId))
  )
    throw new Error('Invalid Live Host display capture');
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CONTROL_FRAME_BYTES) {
    throw new Error('Live Host control frame exceeds the protocol limit');
  }
  return encoded;
}

// 【補足】リアルタイム送信用 JPEG（base64）の検証（上限 190KiB）。
export function isValidInputImageFrame(image: string): boolean {
  return isValidJpegImage(image, MAX_INPUT_IMAGE_FRAME_BYTES);
}

// 【補足】保存用カメラスナップショット JPEG（base64）の検証（上限 8MiB）。preload/camera-engine.ts から呼ばれる。
export function isValidCameraSnapshotAsset(image: string): boolean {
  return isValidJpegImage(image, MAX_CAPTURE_ASSET_BYTES);
}

// 【補足】base64 文字列が「正しい JPEG」かを検証する:
//   1. 文字数がデコード後上限に収まるか（base64 は 3 バイト → 4 文字）、4 の倍数か、base64 文字のみか。
//   2. デコードして先頭が SOI マーカー 0xFFD8、末尾が EOI マーカー 0xFFD9 か。
//   3. 再エンコードして元と一致するか（正規形でない base64 を拒否）。
function isValidJpegImage(image: string, maximumBytes: number): boolean {
  const maxBase64Chars = Math.ceil(maximumBytes / 3) * 4;
  if (
    image.length === 0 ||
    image.length > maxBase64Chars ||
    image.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(image)
  ) {
    return false;
  }
  const jpeg = Buffer.from(image, 'base64');
  return (
    jpeg.byteLength >= 4 &&
    jpeg.byteLength <= maximumBytes &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[jpeg.byteLength - 2] === 0xff &&
    jpeg[jpeg.byteLength - 1] === 0xd9 &&
    jpeg.toString('base64') === image
  );
}

// 【補足】マイク音声フレームの検証。PCM16（16bit 符号付き整数サンプル）なのでバイト数は偶数である必要がある。
export function isValidInputAudioFrame(frame: ArrayBufferView): boolean {
  return (
    frame.byteLength > 0 &&
    frame.byteLength <= MAX_INPUT_AUDIO_FRAME_BYTES &&
    frame.byteLength % 2 === 0
  );
}

// 【補足】マイク音声のバイナリフレームを作る。形式: [epoch: 8 バイト big-endian 符号なし][PCM16 本体]。
// epoch を付けることでデーモンは古い通話の音声を破棄できる。不正な入力なら undefined。
// 呼び出し元: src/main/daemon-connection.ts の sendAudio()。
// DataView.setBigUint64(offset, value, false) の false は big-endian（ネットワークバイトオーダー）指定。
export function encodeInputAudioFrame(
  epoch: number,
  pcm16: ArrayBufferView,
): Uint8Array | undefined {
  if (
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !isValidInputAudioFrame(pcm16)
  ) {
    return undefined;
  }
  const frame = new Uint8Array(INPUT_AUDIO_EPOCH_BYTES + pcm16.byteLength);
  new DataView(frame.buffer).setBigUint64(0, BigInt(epoch), false);
  frame.set(
    new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength),
    INPUT_AUDIO_EPOCH_BYTES,
  );
  return frame;
}

// 【補足】TTS 出力音声（PCM16）本体の検証（上限 256KiB、偶数バイト）。
export function isValidOutputAudioFrame(frame: ArrayBufferView): boolean {
  return (
    frame.byteLength > 0 &&
    frame.byteLength <= MAX_OUTPUT_AUDIO_FRAME_BYTES &&
    frame.byteLength % 2 === 0
  );
}

// 【補足】出力音声フレームの作成。形式: [epoch 8 バイト][outputId 8 バイト][PCM16]（いずれも big-endian）。
// 本来はデーモン側が送る形式で、この Host パッケージ内ではテスト（__tests__）からのみ使われる。
export function encodeOutputAudioFrame(
  epoch: number,
  outputId: number,
  pcm16: ArrayBufferView,
): Uint8Array | undefined {
  if (
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !Number.isSafeInteger(outputId) ||
    outputId < 0 ||
    !isValidOutputAudioFrame(pcm16)
  ) {
    return undefined;
  }
  const frame = new Uint8Array(OUTPUT_AUDIO_HEADER_BYTES + pcm16.byteLength);
  const header = new DataView(frame.buffer);
  header.setBigUint64(0, BigInt(epoch), false);
  header.setBigUint64(OUTPUT_AUDIO_EPOCH_BYTES, BigInt(outputId), false);
  frame.set(
    new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength),
    OUTPUT_AUDIO_HEADER_BYTES,
  );
  return frame;
}

// 【補足】デーモンから受信したバイナリフレームを epoch / outputId / 音声本体に分解する。
// 呼び出し元: src/main/daemon-connection.ts の WebSocket 受信処理。
// BigInt で読んだ 64bit 値が Number.MAX_SAFE_INTEGER（2^53-1）を超えると number に正確に
// 変換できないため拒否する。audio はコピーせず元バッファの一部を参照するビュー（Uint8Array）。
export function decodeOutputAudioFrame(
  frame: ArrayBufferView,
): OutputAudioFrame | undefined {
  if (
    frame.byteLength <= OUTPUT_AUDIO_HEADER_BYTES ||
    frame.byteLength > MAX_OUTPUT_AUDIO_WIRE_FRAME_BYTES
  ) {
    return undefined;
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const epoch = view.getBigUint64(0, false);
  const outputId = view.getBigUint64(OUTPUT_AUDIO_EPOCH_BYTES, false);
  if (
    epoch > BigInt(Number.MAX_SAFE_INTEGER) ||
    outputId > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return undefined;
  }
  const audio = new Uint8Array(
    frame.buffer,
    frame.byteOffset + OUTPUT_AUDIO_HEADER_BYTES,
    frame.byteLength - OUTPUT_AUDIO_HEADER_BYTES,
  );
  if (!isValidOutputAudioFrame(audio)) return undefined;
  return { epoch: Number(epoch), outputId: Number(outputId), audio };
}
