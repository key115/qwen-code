/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live Voice（音声でエージェントと会話する機能）において、デーモンと「Host」
// （マイク・スピーカー・画面キャプチャを担う音声エンドポイント）との WebSocket 接続を管理する調停役。
// - Host には 2 種類ある: macOS ネイティブアプリ（/live/host、kind='native'）と Web Shell のブラウザタブ
//   （/live/web、kind='browser'）。同時に接続できる Host は 1 つだけ（リース: lease）。
// - server.ts で `new LiveHostCoordinator(...)` が作られ、WebSocket ルートから attachHost() / attachBrowserHost()
//   が呼ばれる。通話の開始/停止/音声入力は setHandlers() で登録したハンドラー経由で
//   live-session-coordinator.ts（LiveSessionCoordinator）に渡される。
// - 主な責務: (1) Host からのメッセージ（hello・操作・音声・画面フィード・Appshot 結果）の厳格な検証、
//   (2) 準備状況（権限・セルフチェック・プロバイダー）から LiveStatus を計算し Host に配信、
//   (3) 通話（LiveCall）のライフサイクルを epoch（通話世代番号）で管理、(4) 心拍（ping/pong）による死活監視。
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import { getErrorMessage } from '../../utils/errors.js';
import {
  LiveVisualCaptureStore,
  type LiveVisualCaptureSink,
} from './visual-capture-store.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_WEB_HOST_BUNDLE_ID,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  type LiveAppshotReadiness,
  type LiveDaemonMessage,
  type LiveHostAction,
  type LiveScreenFeedMessage,
  type LiveScreenFeedPhase,
  type LiveHostHello,
  type LiveHostKind,
  type LiveHostShortcutResult,
  type LiveHostVisualCaptureResult,
  type LiveHostStatus,
  type LiveHostMessage,
  type LiveMuteUpdate,
  type LivePermissionState,
  type LiveProviderReadiness,
  type LiveSessionLocator,
  type LiveState,
  type LiveStatus,
} from './types.js';

// 【補足】タイムアウトとサイズ上限。Host は外部プロセス/ブラウザなので、すべての入力に上限を設けて
// メモリ枯渇やログ肥大化を防ぐ。画像の base64 長は「バイト数 / 3 を切り上げて × 4」で求まる。
// 入力音声フレームは「8 バイトの epoch ヘッダー + PCM16 本体（最大 64 KiB）」。
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
const DEFAULT_SHORTCUT_TIMEOUT_MS = 5_000;
const MAX_HOST_TEXT_BYTES = 512 * 1024;
const MAX_HOST_AUDIO_BYTES = 64 * 1024;
const MAX_HOST_VISUAL_IMAGE_BYTES = 190 * 1024;
const MAX_HOST_VISUAL_BASE64_LENGTH =
  Math.ceil(MAX_HOST_VISUAL_IMAGE_BYTES / 3) * 4;
const MAX_HOST_AUDIO_WIRE_BYTES =
  LIVE_INPUT_AUDIO_EPOCH_BYTES + MAX_HOST_AUDIO_BYTES;
const MAX_DAEMON_AUDIO_BYTES = 256 * 1024;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_VERSION_LENGTH = 128;
const MAX_TRANSCRIPT_LENGTH = 8_192;
const MAX_STATUS_TEXT_LENGTH = 512;
const DEFAULT_SHORTCUT = 'Command+E';
const MAX_SHORTCUT_LENGTH = 128;
const MAX_APPSHOT_TEXT_LENGTH = 32_000;
const DEFAULT_APPSHOT_TIMEOUT_MS = 15_000;

// 【補足】環境変数 QWEN_LIVE_DIAGNOSTICS=1 のときだけ、診断イベントを JSON 1 行で stderr に出す（音声送出のデバッグ用）。
function writeLiveHostDiagnostic(
  event: string,
  details: Readonly<Record<string, string | number | boolean | undefined>>,
): void {
  if (process.env['QWEN_LIVE_DIAGNOSTICS'] !== '1') return;
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      source: 'live-host-coordinator',
      event,
      ...details,
    })}\n`,
  );
}

// 【補足】進行中の通話 1 件の状態。epoch は通話ごとに単調増加する世代番号で、古い通話宛ての
// 音声・操作・結果を見分けて捨てるために使う。coordinator は通話を担当する会話セッション、workers はその配下の
// ワーカーセッション。`Exclude<LiveState, ...>` はユニオン型から指定メンバーを除いた型（通話中は
// 'unavailable' / 'idle' にならない）。
interface LiveCall {
  screenFeedId?: string;
  epoch: number;
  callId: string;
  mode: 'resume' | 'new';
  state: Exclude<LiveState, 'unavailable' | 'idle'>;
  transcript?: string;
  caption?: string;
  statusText?: string;
  coordinator?: LiveSessionLocator;
  pendingPermission: boolean;
  workers: LiveSessionLocator[];
}

// 【補足】Host 接続 1 本分のリース。hello を受け取るまでは helloTimer が走り、受け取った後は heartbeatTimer で
// 定期的に ping を送る。lastPongAt / pingId で直近の pong 応答を追跡する。
interface HostLease {
  kind: LiveHostKind;
  socket: WebSocket;
  hello?: LiveHostHello;
  helloTimer: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  lastPongAt: number;
  pingId?: string;
}

// 【補足】通話イベントのハンドラー（server.ts の liveCoordinator.setHandlers() で登録）。
// - beforeStart: 開始前の準備（会話ランタイム確保・discovery の確認）。失敗すれば開始しない。
// - onStart / onStop: LiveSessionCoordinator の start/stop。onStop は { error } を返して「安全に止められなかった」と伝えられる。
// - onInputAudio: マイク音声を渡す。false を返すと「取りこぼした」とみなし通話を失敗させる。
// - onScreenFeed: ブラウザ Host からの画面共有フレーム。
export interface LiveCallHandlers {
  onScreenFeed?: (message: LiveScreenFeedMessage) => void;
  beforeStart?: () => Promise<void>;
  onHostReady?: () => void | Promise<void>;
  onStart?: (call: {
    epoch: number;
    callId: string;
    mode: 'resume' | 'new';
  }) => void | Promise<void>;
  onStop?: (call: {
    epoch: number;
    callId: string;
  }) => void | { error: string } | Promise<void | { error: string }>;
  onInputAudio?: (call: {
    epoch: number;
    callId: string;
    pcm16: Buffer;
  }) => boolean;
}

// 【補足】コンストラクターのオプション。getProviderReadiness は音声 LLM プロバイダー（リアルタイム API）の準備状況を返す。
// now や各タイムアウトはテストで差し替えるための注入ポイント。
export interface LiveHostCoordinatorOptions {
  daemonInstanceNonce?: string;
  getProviderReadiness: () => LiveProviderReadiness;
  shortcut?: string;
  handlers?: LiveCallHandlers;
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  appshotTimeoutMs?: number;
  visualCaptures?: LiveVisualCaptureSink;
  now?: () => number;
}

// 【補足】Appshot（画面のスナップショット）の結果。エージェントが画面について答えるために使う
// （アプリ名・ウィンドウ名・アクセシビリティテキスト・保存先のスクリーンショットパス）。
export interface LiveVisualCapture {
  appName: string;
  windowTitle?: string;
  accessibilityText: string;
  screenshotPath: string;
}

// 【補足】Host に要求して応答待ちの Appshot / ショートカット変更。Promise の resolve/reject を保持しておき、
// Host からの結果メッセージ受信時やタイムアウト時に決着させる（要求 ID で応答を対応付ける）。
interface PendingAppshot {
  epoch: number;
  timer: NodeJS.Timeout;
  resolve: (capture: LiveVisualCapture) => void;
  reject: (error: Error) => void;
}

interface PendingShortcut {
  requestId: string;
  shortcut: string;
  timer: NodeJS.Timeout;
  resolve: (status: LiveStatus) => void;
  reject: (error: Error) => void;
}

// 【補足】Live が使えない（準備が整っていない）ときのエラー。status を持たせて、呼び出し側（HTTP ルート等）が
// ブロッカーの詳細をそのまま返せるようにする。`'live_unavailable' as const` でコードをリテラル型に固定する。
export class LiveUnavailableError extends Error {
  readonly code = 'live_unavailable' as const;

  constructor(readonly status: LiveStatus) {
    super(status.message ?? 'Live Voice is unavailable.');
    this.name = 'LiveUnavailableError';
  }
}

export class LiveBrowserHostUnsupportedError extends Error {
  readonly code = 'live_browser_host_unsupported' as const;

  constructor(readonly feature: 'screen') {
    super('This browser cannot share a screen with Live Voice.');
    this.name = 'LiveBrowserHostUnsupportedError';
  }
}

// 【補足】以下は Host から届く JSON（信頼できない入力）を検証する型ガード群。
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength = MAX_ID_LENGTH): boolean {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPermissionState(value: unknown): value is LivePermissionState {
  return (
    value === 'granted' || value === 'denied' || value === 'not_determined'
  );
}

function isHostKind(value: unknown): value is LiveHostKind {
  return value === 'native' || value === 'browser';
}

/**
 * A browser Host owns only the microphone and the audio devices. It has no
 * Accessibility, Screen Recording, global shortcut or Appshot surface, so its
 * hello may omit them; they are normalized to the fail-closed value. The shape
 * is selected by bundle id here and re-checked against the ingress route's
 * kind in `handleHello`.
 *
 * 日本語
 * ブラウザ Host が持つのはマイクとオーディオデバイスだけ。アクセシビリティ、画面収録、グローバルショートカット、
 * Appshot の機能を持たないので、hello でそれらを省略してよい。省略された項目はフェイルクローズ側の値
 * （未許可・利用不可）に正規化される。形式の選択はここでバンドル ID によって行い、`handleHello` で
 * 接続経路（ingress route）の種別と改めて照合する。
 */
function parseBrowserHello(
  value: Record<string, unknown>,
): LiveHostHello | undefined {
  const protocolVersion = value['protocolVersion'];
  const permissions = value['permissions'];
  const selfChecks = value['selfChecks'];
  const kind = value['kind'];
  if (
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    !isBoundedString(value['hostVersion'], MAX_VERSION_LENGTH) ||
    !isBoundedString(value['instanceNonce']) ||
    (kind !== undefined && !isHostKind(kind)) ||
    !isObject(permissions) ||
    !isPermissionState(permissions['microphone']) ||
    !isObject(selfChecks) ||
    typeof selfChecks['audioInput'] !== 'boolean' ||
    typeof selfChecks['audioOutput'] !== 'boolean'
  ) {
    return undefined;
  }
  return {
    type: 'host.hello',
    ...(kind !== undefined ? { kind } : {}),
    protocolVersion,
    hostVersion: value['hostVersion'] as string,
    bundleId: LIVE_WEB_HOST_BUNDLE_ID,
    instanceNonce: value['instanceNonce'] as string,
    permissions: {
      microphone: permissions['microphone'],
      camera: 'not_determined',
      accessibility: 'not_determined',
      screenRecording: 'not_determined',
    },
    selfChecks: {
      audioInput: selfChecks['audioInput'],
      audioOutput: selfChecks['audioOutput'],
      globalShortcut: false,
      appshot: false,
      // Absent on a Host that predates the field, which then never gets asked
      // for a screen.
      // このフィールドより古い Host では存在しない。その場合、画面を要求されることはない。
      screenShare: selfChecks['screenShare'] === true,
    },
  };
}

// 【補足】host.hello（接続直後に Host が送る自己紹介: プロトコル版・Host 版・権限状態・セルフチェック結果）を検証する。
// ブラウザ Host のバンドル ID なら parseBrowserHello() へ委譲する。ネイティブ Host では camera 権限が
// 後から追加されたため、旧プロトコルの hello に camera が無くても受理し 'not_determined' で補う
// （その後 handleHello() でプロトコル版不一致として拒否され、「非互換」と表示できる）。
function parseHello(value: Record<string, unknown>): LiveHostHello | undefined {
  if (
    value['type'] === 'host.hello' &&
    value['bundleId'] === LIVE_WEB_HOST_BUNDLE_ID
  ) {
    return parseBrowserHello(value);
  }
  const protocolVersion = value['protocolVersion'];
  const permissions = value['permissions'];
  const selfChecks = value['selfChecks'];
  if (value['kind'] !== undefined && !isHostKind(value['kind'])) {
    return undefined;
  }
  const cameraPermission = isObject(permissions)
    ? permissions['camera']
    : undefined;
  const legacyHelloWithoutCamera =
    protocolVersion !== LIVE_HOST_PROTOCOL_VERSION &&
    cameraPermission === undefined;
  if (
    value['type'] !== 'host.hello' ||
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    !isBoundedString(value['hostVersion'], MAX_VERSION_LENGTH) ||
    !isBoundedString(value['bundleId']) ||
    !isBoundedString(value['instanceNonce']) ||
    !isObject(permissions) ||
    !isPermissionState(permissions['microphone']) ||
    (!isPermissionState(cameraPermission) && !legacyHelloWithoutCamera) ||
    !isPermissionState(permissions['accessibility']) ||
    !isPermissionState(permissions['screenRecording']) ||
    !isObject(selfChecks) ||
    typeof selfChecks['audioInput'] !== 'boolean' ||
    typeof selfChecks['audioOutput'] !== 'boolean' ||
    typeof selfChecks['globalShortcut'] !== 'boolean' ||
    typeof selfChecks['appshot'] !== 'boolean'
  ) {
    return undefined;
  }
  return {
    ...(value as unknown as LiveHostHello),
    permissions: {
      ...permissions,
      camera: isPermissionState(cameraPermission)
        ? cameraPermission
        : 'not_determined',
    } as LiveHostHello['permissions'],
  };
}

// 【補足】host.action（ユーザー操作: toggle=開始/停止の切替、new=新規通話、stop=停止、mute=ミュート切替）を検証する。
// epoch は任意で、指定された場合は handleAction() で現在の通話世代と照合される。
function parseAction(
  value: Record<string, unknown>,
): LiveHostAction | undefined {
  if (value['type'] !== 'host.action') return undefined;
  const action = value['action'];
  const epoch = value['epoch'];
  if (
    epoch !== undefined &&
    (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0)
  ) {
    return undefined;
  }
  if (action === 'toggle' || action === 'new' || action === 'stop') {
    return {
      type: 'host.action',
      action,
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  if (action === 'mute') {
    const inputMuted = value['inputMuted'];
    const outputMuted = value['outputMuted'];
    if (
      (inputMuted === undefined && outputMuted === undefined) ||
      (inputMuted !== undefined && typeof inputMuted !== 'boolean') ||
      (outputMuted !== undefined && typeof outputMuted !== 'boolean')
    ) {
      return undefined;
    }
    return {
      type: 'host.action',
      action,
      ...(inputMuted !== undefined ? { inputMuted } : {}),
      ...(outputMuted !== undefined ? { outputMuted } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  return undefined;
}

// 【補足】画像が「上限サイズ内の正しい base64 で、デコードすると JPEG（先頭 FF D8・末尾 FF D9）」かを検証する。
// 再エンコードして元の文字列と一致するかも確認し、非正規な base64 を拒否する。
function isBoundedVisualImage(image: unknown): image is string {
  if (
    typeof image !== 'string' ||
    image.length === 0 ||
    image.length > MAX_HOST_VISUAL_BASE64_LENGTH ||
    image.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(image)
  ) {
    return false;
  }
  const jpeg = Buffer.from(image, 'base64');
  return (
    jpeg.byteLength >= 4 &&
    jpeg.byteLength <= MAX_HOST_VISUAL_IMAGE_BYTES &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[jpeg.byteLength - 2] === 0xff &&
    jpeg[jpeg.byteLength - 1] === 0xd9 &&
    jpeg.toString('base64') === image
  );
}

// 【補足】Appshot 結果（host.visual_capture_result）を検証する。失敗結果（success: false + error）も正規の応答として扱う。
function parseVisualCaptureResult(
  value: Record<string, unknown>,
): LiveHostVisualCaptureResult | undefined {
  const requestId = value['requestId'];
  if (
    value['type'] !== 'host.visual_capture_result' ||
    !isBoundedString(requestId)
  ) {
    return undefined;
  }
  if (value['success'] === false && isBoundedString(value['error'], 1_024)) {
    return {
      type: 'host.visual_capture_result',
      requestId: requestId as string,
      success: false,
      error: value['error'] as string,
    };
  }
  const width = value['width'];
  const height = value['height'];
  if (
    value['success'] !== true ||
    value['source'] !== 'screen' ||
    !isBoundedVisualImage(value['image']) ||
    typeof width !== 'number' ||
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    !isBoundedString(value['appName'], 512) ||
    (value['windowTitle'] !== undefined &&
      !isBoundedString(value['windowTitle'], 2_048)) ||
    typeof value['accessibilityText'] !== 'string' ||
    value['accessibilityText'].length > MAX_APPSHOT_TEXT_LENGTH ||
    // A browser Host has no filesystem on this machine and sends no path; the
    // daemon persists the image itself. Which Hosts may omit it is decided in
    // `handleVisualCaptureResult`, where the lease kind is known.
    // 日本語
    // ブラウザ Host はこのマシン上にファイルシステムを持たず、パスを送ってこない。画像はデーモン自身が保存する。
    // どの Host がパスを省略してよいかは、リース種別が分かる `handleVisualCaptureResult` で判断する。
    (value['screenshotPath'] !== undefined &&
      !isBoundedString(value['screenshotPath'], 4_096))
  ) {
    return undefined;
  }
  return {
    type: 'host.visual_capture_result',
    requestId: requestId as string,
    success: true,
    source: 'screen',
    image: value['image'],
    width,
    height,
    appName: value['appName'] as string,
    ...(value['windowTitle']
      ? { windowTitle: value['windowTitle'] as string }
      : {}),
    accessibilityText: value['accessibilityText'],
    ...(value['screenshotPath'] !== undefined
      ? { screenshotPath: value['screenshotPath'] as string }
      : {}),
  };
}

// 【補足】Host からのテキストフレームを JSON としてパースし、type ごとに検証して型付きメッセージにする。
// どの形式にも当てはまらなければ undefined（呼び出し側の handleTextFrame() が接続を切る）。
// 画面フィード（screen_feed_*）、hello、action、Appshot 結果、pong、ショートカット変更結果、再生開始/完了を扱う。
function parseHostMessage(text: string): LiveHostMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  if (
    value['type'] === 'host.screen_feed_start' ||
    value['type'] === 'host.screen_feed_stop' ||
    value['type'] === 'host.screen_feed_frame'
  ) {
    const epoch = value['epoch'];
    const feedId = value['feedId'];
    if (!isNonNegativeSafeInteger(epoch) || !isBoundedString(feedId))
      return undefined;
    const base = { epoch, feedId: feedId as string };
    if (value['type'] === 'host.screen_feed_stop') {
      return { type: value['type'], ...base };
    }
    if (value['type'] === 'host.screen_feed_start') {
      return { type: value['type'], ...base };
    }
    return isBoundedVisualImage(value['image'])
      ? { type: value['type'], ...base, image: value['image'] }
      : undefined;
  }
  if (value['type'] === 'host.hello') return parseHello(value);
  if (value['type'] === 'host.action') return parseAction(value);
  if (value['type'] === 'host.visual_capture_result') {
    return parseVisualCaptureResult(value);
  }
  if (value['type'] === 'host.pong' && isBoundedString(value['pingId'])) {
    return { type: 'host.pong', pingId: value['pingId'] as string };
  }
  if (value['type'] === 'host.shortcut_result') {
    const requestId = value['requestId'];
    const shortcut = value['shortcut'];
    const success = value['success'];
    const error = value['error'];
    if (
      isBoundedString(requestId) &&
      typeof shortcut === 'string' &&
      shortcut.length <= MAX_SHORTCUT_LENGTH &&
      typeof success === 'boolean' &&
      (error === undefined ||
        (typeof error === 'string' && error.length <= 1_024))
    ) {
      return {
        type: 'host.shortcut_result',
        requestId: requestId as string,
        shortcut,
        success,
        ...(error ? { error } : {}),
      };
    }
  }
  if (
    value['type'] === 'host.playback_started' &&
    isNonNegativeSafeInteger(value['epoch']) &&
    isNonNegativeSafeInteger(value['outputId'])
  ) {
    return {
      type: 'host.playback_started',
      epoch: value['epoch'],
      outputId: value['outputId'],
    };
  }
  if (
    value['type'] === 'host.playback_completed' &&
    isNonNegativeSafeInteger(value['epoch']) &&
    isNonNegativeSafeInteger(value['outputId'])
  ) {
    return {
      type: 'host.playback_completed',
      epoch: value['epoch'],
      outputId: value['outputId'],
    };
  }
  return undefined;
}

// 【補足】OS の権限状態を、UI の「要件」表示（ready / missing / denied）に変換する。
function permissionRequirement(
  value: LivePermissionState,
): 'ready' | 'missing' | 'denied' {
  if (value === 'granted') return 'ready';
  if (value === 'denied') return 'denied';
  return 'missing';
}

// 【補足】LiveStatus から Host に送ってよい項目だけを射影（projection）してコピーする。coordinator（会話セッションの位置情報）
// はブラウザ Host にだけ含める（Web Shell がそのセッションを表示するため）【推測】。
// `...(cond ? { key } : {})` は条件付きでプロパティを足す TypeScript/JavaScript の定番パターン。
function projectStatusForHost(
  status: LiveStatus,
  includeCoordinator = false,
): LiveHostStatus {
  return {
    v: status.v,
    available: status.available,
    state: status.state,
    shortcut: status.shortcut,
    ...(status.blocker ? { blocker: status.blocker } : {}),
    ...(status.message ? { message: status.message } : {}),
    ...(status.callId ? { callId: status.callId } : {}),
    ...(includeCoordinator && status.coordinator
      ? { coordinator: { ...status.coordinator } }
      : {}),
    ...(status.inputMuted !== undefined
      ? { inputMuted: status.inputMuted }
      : {}),
    ...(status.outputMuted !== undefined
      ? { outputMuted: status.outputMuted }
      : {}),
    ...(status.transcript ? { transcript: status.transcript } : {}),
    ...(status.caption ? { caption: status.caption } : {}),
    ...(status.statusText ? { statusText: status.statusText } : {}),
    ...(status.pendingPermission
      ? { pendingPermission: { ...status.pendingPermission } }
      : {}),
    ...(status.requirements
      ? { requirements: { ...status.requirements } }
      : {}),
    ...(status.host ? { host: { ...status.host } } : {}),
  };
}

// 【補足】調停役本体。主なフィールド:
// - host: 現在のリース（最大 1 つ）。hadConnectedHost / lastHostFailure は「未接続」「切断」「非互換」の区別用。
// - call: 進行中の通話。pendingStartMode は「今の通話を止めたら新規通話を始める」予約。
// - actionGeneration: 開始/停止操作の世代番号。非同期の beforeStart 待ちの間に別操作が来たら古い操作を無効化する。
// - nextEpoch / nextOutputId / activeOutputId: 通話世代番号と、出力音声（発話単位）の ID。
// - pendingAppshots / pendingShortcut: Host に要求して応答待ちのもの。inactiveWaiters: 通話終了を待つ Promise の resolve 群。
export class LiveHostCoordinator {
  readonly daemonInstanceNonce: string;
  private readonly now: () => number;
  private readonly helloTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly appshotTimeoutMs: number;
  private shortcut: string;
  private handlers: LiveCallHandlers;
  private host?: HostLease;
  private hadConnectedHost = false;
  private lastHostFailure?: 'host_disconnected' | 'host_version';
  private providerOverride?: LiveProviderReadiness;
  private appshotReadiness: LiveAppshotReadiness = {
    state: 'unavailable',
    message: 'The dedicated Appshot channel has not been verified.',
  };
  private call?: LiveCall;
  private pendingStartMode?: 'new';
  private actionGeneration = 0;
  private nextEpoch = 0;
  private nextOutputId = 0;
  private activeOutputId?: number;
  private inputMuted = false;
  private outputMuted = false;
  private lastCallError?: string;
  private readonly pendingAppshots = new Map<string, PendingAppshot>();
  private readonly visualCaptures: LiveVisualCaptureSink;
  private pendingShortcut?: PendingShortcut;
  private readonly inactiveWaiters = new Set<() => void>();

  // 【補足】daemonInstanceNonce はデーモン起動ごとの乱数で、discovery ファイル（discovery.ts）にも書かれる。
  // ネイティブ Host はこれを接続時のヘッダーで提示し、正しいデーモンに繋いでいることを証明する。
  constructor(private readonly options: LiveHostCoordinatorOptions) {
    this.daemonInstanceNonce = options.daemonInstanceNonce ?? randomUUID();
    this.handlers = options.handlers ?? {};
    this.now = options.now ?? Date.now;
    this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.appshotTimeoutMs =
      options.appshotTimeoutMs ?? DEFAULT_APPSHOT_TIMEOUT_MS;
    this.visualCaptures =
      options.visualCaptures ?? new LiveVisualCaptureStore();
    const shortcut = options.shortcut?.trim();
    this.shortcut =
      shortcut && shortcut.length <= MAX_SHORTCUT_LENGTH
        ? shortcut
        : DEFAULT_SHORTCUT;
  }

  setHandlers(handlers: LiveCallHandlers): void {
    this.handlers = handlers;
  }

  setConfiguredShortcut(shortcut: string): LiveStatus {
    const normalized = shortcut.trim();
    if (normalized.length > MAX_SHORTCUT_LENGTH) {
      throw new Error('The Live shortcut is too long.');
    }
    this.shortcut = normalized;
    this.broadcastState();
    return this.getStatus();
  }

  // 【補足】Live Voice を無効化する（server.ts から呼ばれる）。通話中なら停止を開始し、完全に終わる
  // （notifyInactive() が呼ばれる）まで待ってから Host 接続を閉じる。
  async deactivate(): Promise<void> {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) {
      const stopped = new Promise<void>((resolve) => {
        this.inactiveWaiters.add(resolve);
      });
      this.stop();
      await stopped;
    }
    if (!this.host) return;
    const lease = this.host;
    if (lease.socket.readyState === WebSocket.OPEN) {
      lease.socket.close(1001, 'Live Voice disabled.');
    }
    this.detachHost(lease, 'host_disconnected');
  }

  // 【補足】ネイティブ Host の接続を受け付ける（server.ts の /live/host ルート、nonce は x-qwen-live-nonce ヘッダー）。
  // timingSafeEqual は比較時間が内容に依存しない比較で、タイミング攻撃による nonce 推測を防ぐ。
  // 長さが違うと timingSafeEqual は例外を投げるので、先に長さを比べている。
  attachHost(socket: WebSocket, daemonNonce: string | undefined): void {
    const expectedNonce = Buffer.from(this.daemonInstanceNonce);
    const presentedNonce = Buffer.from(daemonNonce ?? '');
    if (
      expectedNonce.byteLength !== presentedNonce.byteLength ||
      !timingSafeEqual(expectedNonce, presentedNonce)
    ) {
      socket.close(4003, 'Invalid daemon instance nonce.');
      return;
    }
    this.acquireLease(socket, 'native', false);
  }

  /**
   * Admits the Web Shell as the audio endpoint. The daemon-instance nonce is a
   * request header browsers cannot set; this ingress is authenticated by the
   * WS upgrade listener (bearer subprotocol, loopback/CSRF) instead, and the
   * page is served by this very daemon, so there is no other instance to
   * confuse it with.
   *
   * 日本語
   * Web Shell を音声エンドポイントとして受け入れる。デーモンインスタンスの nonce はブラウザが設定できない
   * リクエストヘッダーで渡すものなので、この入口は代わりに WS アップグレードのリスナー（bearer サブプロトコル、
   * ループバック/CSRF 対策）で認証される。また、ページはまさにこのデーモンが配信しているので、
   * 取り違える別インスタンスは存在しない。
   */
  attachBrowserHost(socket: WebSocket, options: { takeover?: boolean } = {}) {
    this.acquireLease(socket, 'browser', options.takeover === true);
  }

  // 【補足】リースを取得する。既存の健全なリースがあれば優先順位で判定し、置き換えない場合は新しい接続を 4009 で閉じ、
  // 置き換える場合は既存の接続を 4010 で閉じる。既存リースが不健全（切断済み・心拍切れ）なら 4008 で切ってから置き換える。その後 hello 待ちタイマーを張り、
  // socket の message/close/error イベントを購読する。各ハンドラーは `this.host !== lease` なら無視する
  // （置き換えられた古い接続からのイベントで新しい状態を壊さないため）。
  // `unref?.()` はタイマーが Node.js プロセスの終了を妨げないようにする呼び出し（`?.` は存在すれば呼ぶ）。
  private acquireLease(
    socket: WebSocket,
    kind: LiveHostKind,
    takeover: boolean,
  ): void {
    const current = this.host;
    if (current && this.isLeaseHealthy(current)) {
      // Single lease. A native Host is a superset (visual context, global
      // shortcut) the user installed on purpose, so it supersedes a browser
      // tab; a browser never displaces a native Host, and displaces another
      // browser only when the user explicitly asked to take over.
      //
      // 日本語
      // リースは 1 つだけ。ネイティブ Host はユーザーが意図的にインストールした上位互換（画面コンテキスト、
      // グローバルショートカット）なのでブラウザタブより優先する。ブラウザがネイティブ Host を追い出すことはなく、
      // 別のブラウザを追い出すのはユーザーが明示的に引き継ぎ（takeover）を求めた場合だけ。
      const supersedes =
        current.kind === 'browser' && (kind === 'native' || takeover);
      if (!supersedes) {
        socket.close(4009, 'A Live Host is already connected.');
        return;
      }
      this.disconnectHost(
        current,
        4010,
        kind === 'native'
          ? 'Superseded by native Live Host.'
          : 'Superseded by another Web Shell tab.',
      );
    } else if (current) {
      this.disconnectHost(current, 4008, 'Host lease expired.');
    }

    const lease: HostLease = {
      kind,
      socket,
      lastPongAt: this.now(),
      helloTimer: setTimeout(() => {
        if (this.host === lease && !lease.hello) {
          socket.close(4000, 'Host hello timeout.');
          this.detachHost(lease, 'host_disconnected');
        }
      }, this.helloTimeoutMs),
    };
    lease.helloTimer.unref?.();
    this.host = lease;

    socket.on('message', (data, isBinary) => {
      if (this.host !== lease) return;
      if (isBinary) this.handleAudioFrame(lease, data);
      else this.handleTextFrame(lease, data);
    });
    socket.on('close', () => {
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
    socket.on('error', () => {
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
  }

  // 【補足】画面共有フィードの状態（開始中/稼働/エラー等）をブラウザ Host に通知する。現在の通話・フィード ID と
  // 一致しなければ送らない（古いフィード宛ての通知を防ぐ）。
  setScreenFeedState(
    epoch: number,
    feedId: string,
    phase: LiveScreenFeedPhase,
    message?: string,
  ): boolean {
    if (
      this.host?.kind !== 'browser' ||
      this.call?.epoch !== epoch ||
      this.call.screenFeedId !== feedId
    )
      return false;
    return this.sendHost({
      type: 'host.screen_feed_state',
      epoch,
      feedId,
      phase,
      ...(message ? { message: message.slice(0, 2_000) } : {}),
    });
  }

  getStatus(): LiveStatus {
    return this.buildStatus(true);
  }

  // 【補足】現在の LiveStatus を組み立てる中核処理。手順:
  // 1. 各要件（Host・プロバイダー・マイク・権限・セルフチェック・Appshot）の状態を requirements に集める。
  //    ブラウザ Host とネイティブ Host で見る項目が異なる。
  // 2. resolveBlocker() で「使えない理由」を 1 つ決め、available を判定する。
  // 3. stopOnReadinessLoss=true で、使えなくなったのに通話中なら通話を止める（副作用あり）。ただしプロバイダーが
  //    'checking'（確認中）なだけなら通話を維持する。
  // 4. 状態・メッセージ・通話情報・Host 情報をまとめて返す。
  private buildStatus(stopOnReadinessLoss: boolean): LiveStatus {
    const provider = this.readProviderReadiness();
    const appshot = this.appshotReadiness;
    const hello = this.host?.hello;
    const requirements: NonNullable<LiveStatus['requirements']> = {
      host: hello
        ? 'ready'
        : this.lastHostFailure === 'host_version'
          ? 'unavailable'
          : this.hadConnectedHost
            ? 'unavailable'
            : 'missing',
      provider:
        provider.state === 'ready'
          ? 'ready'
          : provider.state === 'checking'
            ? 'checking'
            : 'unavailable',
    };
    if (hello) {
      requirements.microphone = permissionRequirement(
        hello.permissions.microphone,
      );
    }
    if (hello && this.host?.kind === 'browser') {
      requirements.audioInput = hello.selfChecks.audioInput
        ? 'ready'
        : 'unavailable';
      requirements.audioOutput = hello.selfChecks.audioOutput
        ? 'ready'
        : 'unavailable';
      requirements.appshot = appshot.state;
    } else if (hello) {
      requirements.accessibility = permissionRequirement(
        hello.permissions.accessibility,
      );
      requirements.screenRecording = permissionRequirement(
        hello.permissions.screenRecording,
      );
      requirements.audioInput = hello.selfChecks.audioInput
        ? 'ready'
        : 'unavailable';
      requirements.audioOutput = hello.selfChecks.audioOutput
        ? 'ready'
        : 'unavailable';
      requirements.globalShortcut = hello.selfChecks.globalShortcut
        ? 'ready'
        : 'unavailable';
      requirements.appshot = hello.selfChecks.appshot
        ? appshot.state
        : 'unavailable';
    } else if (appshot.state !== 'ready') {
      requirements.appshot = appshot.state;
    }

    const blocker = this.resolveBlocker(provider, appshot, hello);
    const providerChecking = provider.state === 'checking';
    const available = !providerChecking && blocker === undefined;
    const preserveCheckingCall =
      providerChecking && blocker === undefined && this.call !== undefined;
    if (
      !available &&
      this.call &&
      stopOnReadinessLoss &&
      !preserveCheckingCall
    ) {
      this.stopForReadinessLoss();
    }
    const active = this.call;
    return {
      v: 1,
      available,
      shortcut: this.shortcut,
      state: preserveCheckingCall
        ? (active?.state ?? 'starting')
        : available
          ? (active?.state ?? (this.lastCallError ? 'error' : 'idle'))
          : 'unavailable',
      ...(blocker ? { blocker } : {}),
      ...(blocker
        ? { message: this.blockerMessage(blocker, provider, appshot, hello) }
        : this.lastCallError
          ? { message: this.lastCallError }
          : {}),
      ...(active ? { callId: active.callId } : {}),
      ...(active?.coordinator ? { coordinator: active.coordinator } : {}),
      inputMuted: this.inputMuted,
      outputMuted: this.outputMuted,
      ...(active?.transcript ? { transcript: active.transcript } : {}),
      ...(active?.caption ? { caption: active.caption } : {}),
      ...(active?.statusText ? { statusText: active.statusText } : {}),
      ...(active?.pendingPermission && active.coordinator?.workspaceId
        ? {
            pendingPermission: {
              workspaceId: active.coordinator.workspaceId,
              sessionId: active.coordinator.sessionId,
            },
          }
        : {}),
      requirements,
      ...(hello
        ? {
            host: {
              version: hello.hostVersion,
              protocolVersion: hello.protocolVersion,
              ...(this.host?.kind === 'browser'
                ? { kind: 'browser' as const }
                : {}),
            },
          }
        : {}),
    };
  }

  // 【補足】通話開始の要求（HTTP ルートや Host の操作から）。beforeStart() を await している間に別の開始/停止操作が
  // あれば actionGeneration が変わるので、自分の操作は破棄して現在の状態を返す（後勝ち）。
  async requestStart(mode: 'resume' | 'new'): Promise<LiveStatus> {
    const generation = ++this.actionGeneration;
    this.pendingStartMode = undefined;
    try {
      await this.handlers.beforeStart?.();
    } catch (error) {
      if (generation !== this.actionGeneration) return this.getStatus();
      throw error;
    }
    if (generation !== this.actionGeneration) return this.getStatus();
    return this.start(mode).status;
  }

  // 【補足】同期的な開始処理。
  // - 使えなければ LiveUnavailableError。
  // - 'resume' で通話中なら既存の通話を返す。
  // - 'new' で通話中なら、今の通話の停止を始めて pendingStartMode='new' を予約する（停止完了時の
  //   finishStoppingCall() で新規通話が始まる）。
  // - 通話が無ければ startCall()。
  start(mode: 'resume' | 'new'): {
    epoch: number;
    callId: string;
    status: LiveStatus;
  } {
    const status = this.getStatus();
    if (!status.available) throw new LiveUnavailableError(status);
    if (mode === 'resume' && this.call) {
      return {
        epoch: this.call.epoch,
        callId: this.call.callId,
        status,
      };
    }
    if (this.call) {
      const replacedCall = this.call;
      this.pendingStartMode = 'new';
      this.beginCallStop(replacedCall);
      const reportedCall = this.call ?? replacedCall;
      return {
        epoch: reportedCall.epoch,
        callId: reportedCall.callId,
        status: this.getStatus(),
      };
    }
    return this.startCall(mode);
  }

  // 【補足】新しい epoch と callId で通話を作り、状態を配信してから onStart ハンドラーを呼ぶ。
  // ハンドラーは同期で例外を投げることも、Promise を reject することもあり得るので両方を捕まえて failCall() する。
  // `void Promise.resolve(...)` は「結果を待たない（fire-and-forget）」ことを明示する書き方。
  private startCall(mode: 'resume' | 'new'): {
    epoch: number;
    callId: string;
    status: LiveStatus;
  } {
    const call: LiveCall = {
      epoch: ++this.nextEpoch,
      callId: randomUUID(),
      mode,
      state: 'starting',
      pendingPermission: false,
      workers: [],
    };
    this.call = call;
    this.lastCallError = undefined;
    this.broadcastState();
    try {
      void Promise.resolve(
        this.handlers.onStart?.({
          epoch: call.epoch,
          callId: call.callId,
          mode,
        }),
      ).catch(() => {
        this.failCall(call.epoch, 'Live Voice failed to start.');
      });
    } catch {
      this.failCall(call.epoch, 'Live Voice failed to start.');
    }
    return { epoch: call.epoch, callId: call.callId, status: this.getStatus() };
  }

  stop(): LiveStatus {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) this.beginCallStop(this.call);
    return this.getStatus();
  }

  setMute(update: LiveMuteUpdate): LiveStatus {
    if (update.inputMuted !== undefined) {
      this.inputMuted = update.inputMuted;
    }
    if (update.outputMuted !== undefined) {
      this.outputMuted = update.outputMuted;
      if (update.outputMuted && this.call) this.clearOutput(this.call.epoch);
    }
    this.broadcastState();
    return this.getStatus();
  }

  // 【補足】グローバルショートカットを変更する。ネイティブ Host に host.set_shortcut を送り、
  // host.shortcut_result で登録成功が確認できてから確定する（5 秒でタイムアウト）。同時に 1 件だけ受け付ける。
  // ブラウザ Host の場合は確認相手がいないので、設定値を保存するだけで即座に確定する。
  setShortcut(shortcut: string): Promise<LiveStatus> {
    const normalized = shortcut.trim();
    if (normalized.length > MAX_SHORTCUT_LENGTH) {
      return Promise.reject(new Error('The Live shortcut is too long.'));
    }
    if (normalized === this.shortcut) {
      return Promise.resolve(this.getStatus());
    }
    if (this.pendingShortcut) {
      return Promise.reject(
        new Error('Another Live shortcut update is already in progress.'),
      );
    }
    const host = this.host;
    if (!host?.hello || !this.isLeaseHealthy(host)) {
      return Promise.reject(
        new Error('Qwen Live Host must be connected to change the shortcut.'),
      );
    }
    if (host.kind === 'browser') {
      // A page cannot register a global shortcut, so there is nothing to
      // confirm. The value is still the user's setting: keep it, and the next
      // native Host picks it up from its welcome.
      // 日本語
      // ページはグローバルショートカットを登録できないので、確認すべきことは何もない。それでも値はユーザーの設定
      // なので保持し、次に接続するネイティブ Host が welcome でそれを受け取る。
      return Promise.resolve(this.setConfiguredShortcut(normalized));
    }
    const requestId = randomUUID();
    return new Promise<LiveStatus>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectPendingShortcut(
          new Error('Qwen Live Host did not confirm the shortcut change.'),
        );
      }, DEFAULT_SHORTCUT_TIMEOUT_MS);
      timer.unref?.();
      this.pendingShortcut = {
        requestId,
        shortcut: normalized,
        timer,
        resolve,
        reject,
      };
      if (
        !this.sendHost({
          type: 'host.set_shortcut',
          requestId,
          shortcut: normalized,
        })
      ) {
        this.rejectPendingShortcut(
          new Error('Qwen Live Host is unavailable for shortcut changes.'),
        );
      }
    });
  }

  // 【補足】以下の set* 系は LiveSessionCoordinator から呼ばれ、通話の表示状態（状態・担当セッション・権限待ち・
  // 文字起こし・字幕・ステータス文・ワーカー）を更新して Host に配信する。epoch が現在の通話と違えば false
  // （古い通話からの更新を無視する）。値が変わらなければ配信しない。
  setCallState(epoch: number, state: LiveCall['state']): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    if (this.call.state === state) return true;
    this.call.state = state;
    this.broadcastState();
    return true;
  }

  setCoordinator(epoch: number, locator: LiveSessionLocator): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    this.call.coordinator = locator;
    this.broadcastState();
    return true;
  }

  setPendingPermission(epoch: number, pending: boolean): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    if (this.call.pendingPermission === pending) return true;
    this.call.pendingPermission = pending;
    this.broadcastState();
    return true;
  }

  setTranscript(epoch: number, transcript: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = transcript.slice(0, MAX_TRANSCRIPT_LENGTH);
    if (this.call.transcript === truncated) return true;
    this.call.transcript = truncated;
    this.broadcastState();
    return true;
  }

  setCaption(epoch: number, caption: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = caption.slice(0, MAX_TRANSCRIPT_LENGTH);
    if (this.call.caption === truncated) return true;
    this.call.caption = truncated || undefined;
    this.broadcastState();
    return true;
  }

  setStatusText(epoch: number, statusText?: string): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const truncated = statusText?.trim().slice(0, MAX_STATUS_TEXT_LENGTH);
    if (this.call.statusText === truncated) return true;
    this.call.statusText = truncated || undefined;
    this.broadcastState();
    return true;
  }

  setWorkers(epoch: number, workers: readonly LiveSessionLocator[]): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    this.call.workers = [...workers];
    this.broadcastState();
    return true;
  }

  isActiveSession(sessionId: string): boolean {
    const call = this.call;
    return (
      call !== undefined &&
      (call.coordinator?.sessionId === sessionId ||
        call.workers.some((worker) => worker.sessionId === sessionId))
    );
  }

  // 【補足】Appshot（画面キャプチャ）を Host に要求する。server.ts 経由でエージェントのツールから呼ばれる。
  // 呼び出し元が現在の通話の担当セッションであり、Host が健全で必要な権限を持つ場合だけ要求を送る。
  // 結果は handleVisualCaptureResult() で決着し、appshotTimeoutMs（既定 15 秒）で打ち切る。
  captureVisualContext(callerSessionId: string): Promise<LiveVisualCapture> {
    const call = this.call;
    const host = this.host;
    const browser = host?.kind === 'browser';
    if (browser && host?.hello && !host.hello.selfChecks.screenShare) {
      return Promise.reject(new LiveBrowserHostUnsupportedError('screen'));
    }
    if (
      !call ||
      call.coordinator?.sessionId !== callerSessionId ||
      !host?.hello ||
      !this.isLeaseHealthy(host) ||
      // Accessibility, Screen Recording and the Appshot self-check describe the
      // native Host's macOS surface. A browser has none of them: the user's own
      // grant is the screen it chose to share, and it reports that it can be
      // asked through `selfChecks.screenShare`.
      // 日本語
      // アクセシビリティ、画面収録、Appshot セルフチェックはネイティブ Host の macOS 機能を表す。ブラウザには
      // どれも無い。ユーザー自身の許可は「共有すると選んだ画面」そのものであり、要求できるかどうかは
      // `selfChecks.screenShare` で報告される。
      (!browser &&
        (host.hello.permissions.accessibility !== 'granted' ||
          host.hello.permissions.screenRecording !== 'granted' ||
          !host.hello.selfChecks.appshot))
    ) {
      return Promise.reject(
        new Error(
          'Appshot is available only to the active Live session with a ready Host.',
        ),
      );
    }
    const requestId = randomUUID();
    return new Promise<LiveVisualCapture>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAppshots.delete(requestId);
        reject(new Error('Live Host Appshot timed out.'));
      }, this.appshotTimeoutMs);
      timer.unref?.();
      this.pendingAppshots.set(requestId, {
        epoch: call.epoch,
        timer,
        resolve,
        reject,
      });
      if (
        !this.sendHost({
          type: 'host.capture_visual',
          requestId,
          epoch: call.epoch,
          source: 'screen',
        })
      ) {
        this.rejectPendingAppshot(
          requestId,
          new Error('Live Host is unavailable for Appshot.'),
        );
      }
    });
  }

  setProviderReachability(readiness?: LiveProviderReadiness): void {
    this.providerOverride = readiness;
    const status = this.getStatus();
    this.sendState(status);
  }

  setAppshotReadiness(readiness: LiveAppshotReadiness): void {
    this.appshotReadiness = { ...readiness };
    this.sendState(this.getStatus());
  }

  // 【補足】通話をエラー終了させる。lastCallError に記録して停止処理を開始する（状態表示が 'error' になる）。
  failCall(epoch: number, message = 'Live Voice failed.'): boolean {
    if (!this.call || this.call.epoch !== epoch) return false;
    const call = this.call;
    this.pendingStartMode = undefined;
    this.lastCallError = message;
    this.beginCallStop(call);
    return true;
  }

  // 【補足】LLM の音声応答（PCM16）を Host にバイナリフレームで送る（live-session-coordinator.ts から呼ばれる）。
  // フレーム形式: [epoch: 8 バイト big-endian][outputId: 8 バイト big-endian][PCM16 本体]。
  // outputId は発話単位の ID で、clearOutput() されるまで同じ値を使い続ける。
  // ソケットの送信バッファが 1 MiB を超えていたら（Host が受信しきれていない）false を返し、呼び出し側に伝える。
  // 出力ミュート中は送らずに true（成功扱い）を返す。
  sendOutputAudio(epoch: number, pcm16: Uint8Array): boolean {
    if (
      !this.call ||
      this.call.epoch !== epoch ||
      pcm16.byteLength === 0 ||
      pcm16.byteLength > MAX_DAEMON_AUDIO_BYTES ||
      pcm16.byteLength % 2 !== 0
    ) {
      return false;
    }
    if (this.outputMuted) return true;
    const socket = this.host?.socket;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES
    ) {
      return false;
    }
    const outputId = this.activeOutputId ?? this.allocateOutputId();
    const frame = Buffer.allocUnsafe(
      LIVE_OUTPUT_AUDIO_HEADER_BYTES + pcm16.byteLength,
    );
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    frame.writeBigUInt64BE(BigInt(outputId), LIVE_OUTPUT_AUDIO_EPOCH_BYTES);
    frame.set(pcm16, LIVE_OUTPUT_AUDIO_HEADER_BYTES);
    socket.send(frame, { binary: true });
    this.activeOutputId = outputId;
    writeLiveHostDiagnostic('output_audio_sent', {
      epoch,
      outputId,
      bytes: pcm16.byteLength,
      socketBufferedBytes: socket.bufferedAmount,
    });
    return true;
  }

  // 【補足】再生中の音声を破棄させる（割り込み・停止・ミュート時）。次の音声は新しい outputId になる。
  clearOutput(epoch: number): void {
    if (this.call && this.call.epoch !== epoch) return;
    this.activeOutputId = undefined;
    writeLiveHostDiagnostic('clear_output_sent', { epoch });
    this.sendHost({ type: 'host.clear_output', epoch });
  }

  // 【補足】デーモン終了時の破棄。通話を即座に終わらせ、Host を切断し、待機中の要求をすべて reject する。
  dispose(): void {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    if (this.call) this.finishCall(this.call);
    if (this.host) {
      const lease = this.host;
      this.host = undefined;
      this.clearLeaseTimers(lease);
      if (lease.socket.readyState === WebSocket.OPEN) {
        lease.socket.close(1001, 'Daemon shutting down.');
      }
    }
    this.rejectPendingAppshots(new Error('Live Voice is shutting down.'));
    this.rejectPendingShortcut(new Error('Live Voice is shutting down.'));
    this.visualCaptures.dispose();
    this.notifyInactive();
  }

  private readProviderReadiness(): LiveProviderReadiness {
    if (this.providerOverride) return this.providerOverride;
    try {
      return this.options.getProviderReadiness();
    } catch {
      return {
        state: 'unavailable',
        blocker: 'provider_config',
        message: 'Live provider configuration is invalid.',
      };
    }
  }

  // 【補足】Live を使えない理由（ブロッカー）を優先順位順に 1 つ決める。プロバイダー → Host 接続 → マイク権限 →
  // （ブラウザなら）音声入出力 → Appshot、（ネイティブなら）アクセシビリティ → 画面収録 → 音声入出力 →
  // ショートカット → Appshot。undefined なら利用可能。
  private resolveBlocker(
    provider: LiveProviderReadiness,
    appshot: LiveAppshotReadiness,
    hello: LiveHostHello | undefined,
  ): LiveStatus['blocker'] {
    if (provider.state === 'unavailable') {
      return provider.blocker ?? 'provider_config';
    }
    if (!hello) {
      if (this.lastHostFailure === 'host_version') return 'host_version';
      return this.hadConnectedHost ? 'host_disconnected' : 'host_missing';
    }
    if (hello.permissions.microphone !== 'granted') {
      return 'microphone_permission';
    }
    if (this.host?.kind === 'browser') {
      if (!hello.selfChecks.audioInput) return 'audio_input';
      if (!hello.selfChecks.audioOutput) return 'audio_output';
      // `appshot` readiness doubles as "the Live conversation runtime is
      // bound"; that still gates a browser call. Only the Host-side
      // self-check is native-only.
      // 日本語
      // `appshot` の準備状況は「Live の会話ランタイムが結び付いている」ことも兼ねているので、ブラウザでの通話も
      // これで止められる。ネイティブ専用なのは Host 側のセルフチェックだけ。
      if (appshot.state !== 'ready') return 'appshot';
      return undefined;
    }
    if (hello.permissions.accessibility !== 'granted') {
      return 'accessibility_permission';
    }
    if (hello.permissions.screenRecording !== 'granted') {
      return 'screen_recording_permission';
    }
    if (!hello.selfChecks.audioInput) return 'audio_input';
    if (!hello.selfChecks.audioOutput) return 'audio_output';
    if (!hello.selfChecks.globalShortcut) return 'global_shortcut';
    if (!hello.selfChecks.appshot) return 'appshot';
    if (appshot.state !== 'ready') return 'appshot';
    return undefined;
  }

  private blockerMessage(
    blocker: NonNullable<LiveStatus['blocker']>,
    provider: LiveProviderReadiness,
    appshot: LiveAppshotReadiness,
    hello: LiveHostHello | undefined,
  ): string {
    if (
      (blocker === 'provider_config' || blocker === 'provider_unreachable') &&
      provider.message
    ) {
      return provider.message;
    }
    if (
      blocker === 'appshot' &&
      (hello?.selfChecks.appshot || this.host?.kind === 'browser') &&
      appshot.message
    ) {
      // A browser Host has no self-check to fail: for it this blocker only
      // ever means the daemon-side Live runtime is not ready yet.
      // ブラウザ Host には失敗しうるセルフチェックが無いので、このブロッカーは常に
      // 「デーモン側の Live ランタイムがまだ準備できていない」ことを意味する。
      return appshot.message;
    }
    const messages: Record<NonNullable<LiveStatus['blocker']>, string> = {
      host_missing: 'Qwen Live Host is not connected.',
      host_disconnected: 'Qwen Live Host disconnected.',
      host_version: 'Qwen Live Host is not protocol-compatible.',
      microphone_permission: 'Microphone permission is required.',
      camera_permission: 'Camera permission is required.',
      accessibility_permission: 'Accessibility permission is required.',
      screen_recording_permission: 'Screen Recording permission is required.',
      audio_input: 'Live Host audio input self-check failed.',
      audio_output: 'Live Host audio output self-check failed.',
      global_shortcut: 'Live Host global shortcut self-check failed.',
      appshot: 'Appshot self-check failed.',
      provider_config: 'Live provider configuration is invalid.',
      provider_unreachable: 'The Live provider is unreachable.',
    };
    return messages[blocker];
  }

  // 【補足】リースが健全か: ソケットが開いていて、最後の pong から心拍タイムアウト（既定 15 秒）以内。
  private isLeaseHealthy(lease: HostLease): boolean {
    return (
      lease.socket.readyState === WebSocket.OPEN &&
      this.now() - lease.lastPongAt <= this.heartbeatTimeoutMs
    );
  }

  // 【補足】Host からのテキスト（JSON）フレームの処理。手順:
  // 1. RawData（Buffer / Buffer[] / ArrayBuffer のいずれか）を文字列にし、512 KiB 超なら 1009 で切断。
  // 2. パースできなければエラーを返して 1002（プロトコル違反）で切断。
  // 3. hello なら handleHello()。hello 前の他メッセージは切断。
  // 4. pong・画面フィード・Appshot 結果・ショートカット結果をそれぞれ処理し、残りは handleAction() へ。
  private handleTextFrame(lease: HostLease, data: RawData): void {
    const text = Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : Buffer.from(data).toString('utf8');
    if (Buffer.byteLength(text) > MAX_HOST_TEXT_BYTES) {
      lease.socket.close(1009, 'Host message is too large.');
      return;
    }
    const message = parseHostMessage(text);
    if (!message) {
      this.sendHostError('invalid_message', 'Invalid Live Host message.');
      lease.socket.close(1002, 'Invalid Live Host message.');
      return;
    }
    if (message.type === 'host.hello') {
      this.handleHello(lease, message);
      return;
    }
    if (!lease.hello) {
      lease.socket.close(1002, 'host.hello must be the first message.');
      return;
    }
    if (message.type === 'host.pong') {
      if (message.pingId === lease.pingId) {
        lease.lastPongAt = this.now();
        lease.pingId = undefined;
      }
      return;
    }
    if (
      message.type === 'host.screen_feed_start' ||
      message.type === 'host.screen_feed_stop' ||
      message.type === 'host.screen_feed_frame'
    ) {
      const call = this.call;
      if (
        lease.kind !== 'browser' ||
        !lease.hello.selfChecks.screenShare ||
        !this.handlers.onScreenFeed
      ) {
        this.sendHostError(
          'invalid_message',
          'Screen sharing is unavailable on this host.',
        );
        return;
      }
      if (
        !call ||
        call.epoch !== message.epoch ||
        !['listening', 'thinking', 'speaking'].includes(call.state)
      ) {
        this.sendHostError(
          'stale_epoch',
          'Screen sharing requires the current active call.',
        );
        return;
      }
      if (message.type === 'host.screen_feed_start') {
        // Retransmission must not restart an already admitted feed.
        // 再送によって、既に受け入れたフィードを再始動してはならない。
        if (call.screenFeedId === message.feedId) return;
        call.screenFeedId = message.feedId;
      } else if (call.screenFeedId !== message.feedId) {
        return;
      }
      try {
        this.handlers.onScreenFeed(message);
      } catch {
        this.setScreenFeedState(
          call.epoch,
          message.feedId,
          'error',
          'Screen sharing failed. Stop sharing and share again.',
        );
      }
      return;
    }
    if (message.type === 'host.visual_capture_result') {
      this.handleVisualCaptureResult(lease, message);
      return;
    }
    if (message.type === 'host.shortcut_result') {
      this.handleShortcutResult(message);
      return;
    }
    // Standalone extensions are not advertised by the built-in Live daemon
    // and are unreachable because this parser intentionally omits them.
    // 日本語
    // スタンドアロン版の拡張メッセージは組み込みの Live デーモンでは対応を告知（advertise）しておらず、
    // このパーサーが意図的に扱わないため到達しない。
    // 【補足】visual_frame / visual_settings / memory_action は parseHostMessage() が受理しないので実際には来ないが、
    // 型の上では LiveHostMessage ユニオンに含まれるため明示的に除外している。playback_started / playback_completed は
    // パースはされるが、ここでは何もせず無視する。
    if (
      message.type === 'host.playback_started' ||
      message.type === 'host.playback_completed' ||
      message.type === 'host.visual_frame' ||
      message.type === 'host.visual_settings' ||
      message.type === 'host.memory_action'
    ) {
      return;
    }
    this.handleAction(message);
  }

  // 【補足】ショートカット変更結果。要求 ID と要求したショートカットが一致し、成功した場合だけ確定する。
  private handleShortcutResult(message: LiveHostShortcutResult): void {
    const pending = this.pendingShortcut;
    if (!pending || message.requestId !== pending.requestId) return;
    this.pendingShortcut = undefined;
    clearTimeout(pending.timer);
    if (message.shortcut !== pending.shortcut) {
      pending.reject(
        new Error('Qwen Live Host returned a mismatched shortcut.'),
      );
      return;
    }
    if (!message.success) {
      pending.reject(
        new Error(
          message.error || 'The Live shortcut could not be registered.',
        ),
      );
      return;
    }
    this.shortcut = pending.shortcut;
    const status = this.getStatus();
    this.sendState(status);
    pending.resolve(status);
  }

  // 【補足】Appshot 結果の処理。要求時と通話（epoch）が変わっていたら破棄。ブラウザ Host の場合は画像を
  // デーモン自身が保存（visual-capture-store.ts）してそのパスを使い、ネイティブ Host の場合は Host が保存したパスを使う。
  private handleVisualCaptureResult(
    lease: HostLease,
    message: LiveHostVisualCaptureResult,
  ): void {
    const pending = this.pendingAppshots.get(message.requestId);
    if (!pending) return;
    const call = this.call;
    if (!call || call.epoch !== pending.epoch) {
      this.rejectPendingAppshot(
        message.requestId,
        new Error('The Live call changed before Appshot completed.'),
      );
      return;
    }
    this.pendingAppshots.delete(message.requestId);
    clearTimeout(pending.timer);
    if (!message.success) {
      pending.reject(new Error(message.error));
      return;
    }
    if (message.source !== 'screen') {
      pending.reject(
        new Error('Qwen Live Host returned a non-screen Appshot.'),
      );
      return;
    }
    const describe = (screenshotPath: string): LiveVisualCapture => ({
      appName: message.appName,
      ...(message.windowTitle ? { windowTitle: message.windowTitle } : {}),
      accessibilityText: message.accessibilityText,
      screenshotPath,
    });
    if (lease.kind === 'browser') {
      // Whatever path a browser names would be a path on *this* machine that a
      // remote page chose, so it is dropped unread. The daemon writes the image
      // it has already bounded and checked, and owns the only path that leaves
      // here.
      // 日本語
      // ブラウザが指定するパスは、リモートのページが選んだ「このマシン上の」パスになってしまうので、読まずに捨てる。
      // デーモンは既にサイズ制限と検査を済ませた画像を自ら書き出し、ここから外に出る唯一のパスを自分で所有する。
      this.visualCaptures
        .store(Buffer.from(message.image, 'base64'))
        .then((screenshotPath) => pending.resolve(describe(screenshotPath)))
        .catch((error: unknown) =>
          pending.reject(
            new Error(
              `The shared screen could not be saved: ${getErrorMessage(error)}`,
            ),
          ),
        );
      return;
    }
    if (!message.screenshotPath) {
      pending.reject(
        new Error('Qwen Live Host did not persist the requested Appshot.'),
      );
      return;
    }
    pending.resolve(describe(message.screenshotPath));
  }

  // 【補足】hello の受理。プロトコル版・バンドル ID（接続経路の種別に対応するもの）・kind が一致し、再 hello なら
  // instanceNonce が前回と同じであることを要求する。不一致なら「非互換」として 4006 で切断。
  // 受理したら心拍タイマーを開始し、onHostReady を呼び、host.welcome（デーモン nonce・心拍間隔・epoch・状態）を返す。
  private handleHello(lease: HostLease, hello: LiveHostHello): void {
    if (
      hello.protocolVersion !== LIVE_HOST_PROTOCOL_VERSION ||
      hello.bundleId !==
        (lease.kind === 'browser'
          ? LIVE_WEB_HOST_BUNDLE_ID
          : LIVE_HOST_BUNDLE_ID) ||
      (hello.kind !== undefined && hello.kind !== lease.kind) ||
      (lease.hello && lease.hello.instanceNonce !== hello.instanceNonce)
    ) {
      this.lastHostFailure = 'host_version';
      this.detachHost(lease, 'host_version');
      lease.socket.close(4006, 'Incompatible Live Host.');
      return;
    }
    lease.hello = hello;
    lease.lastPongAt = this.now();
    this.hadConnectedHost = true;
    this.lastHostFailure = undefined;
    clearTimeout(lease.helloTimer);
    if (!lease.heartbeatTimer) {
      lease.heartbeatTimer = setInterval(
        () => this.heartbeat(lease),
        this.heartbeatIntervalMs,
      );
      lease.heartbeatTimer.unref?.();
    }
    try {
      void Promise.resolve(this.handlers.onHostReady?.()).catch(
        () => undefined,
      );
    } catch {
      /* readiness remains fail-closed until a later Host hello */
      // 後の Host hello までは、準備状況はフェイルクローズ（利用不可側）のまま。
    }
    const status = this.getStatus();
    this.sendHost({
      type: 'host.welcome',
      ...(lease.kind === 'browser' && this.handlers.onScreenFeed
        ? { screenFeedV1: true as const }
        : {}),
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      daemonInstanceNonce: this.daemonInstanceNonce,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      epoch: this.nextEpoch,
      status: projectStatusForHost(status, lease.kind === 'browser'),
    });
    this.sendState(status);
  }

  // 【補足】Host 上のユーザー操作を実行する。epoch 付きの操作は、通話中ならその epoch、通話外なら次の epoch と
  // 一致しなければ stale_epoch エラー（古い画面状態に基づく操作を防ぐ）。
  private handleAction(action: LiveHostAction): void {
    if (
      action.epoch !== undefined &&
      action.epoch !== (this.call?.epoch ?? this.nextEpoch)
    ) {
      this.sendHostError('stale_epoch', 'The Live action epoch is stale.');
      return;
    }
    switch (action.action) {
      case 'toggle':
        if (this.call) this.stop();
        else this.startFromHost('resume');
        return;
      case 'new':
        this.startFromHost('new');
        return;
      case 'stop':
        this.stop();
        return;
      case 'mute':
        this.setMute(action);
        return;
      default:
        return;
    }
  }

  // 【補足】Host 操作からの開始。例外は投げずに状態として Host に返す（所有権エラーならそのメッセージを表示）。
  private startFromHost(mode: 'resume' | 'new'): void {
    void this.requestStart(mode).catch((error: unknown) => {
      if (error instanceof LiveUnavailableError) {
        this.sendState(error.status);
        return;
      }
      this.lastCallError =
        error instanceof ConversationRuntimeOwnershipError
          ? error.message
          : 'Live Voice failed to start.';
      this.sendState(this.buildStatus(false));
    });
  }

  // 【補足】Host からのバイナリフレーム（マイク音声）の処理。形式: [epoch: 8 バイト big-endian][PCM16 本体]。
  // サイズ・偶数長（16bit サンプル）を検証し、現在の通話宛てで停止中でも入力ミュート中でもなければ onInputAudio に渡す。
  // Buffer.from(pcm16) でコピーするのは、subarray が元バッファを共有するため（後続処理で保持しても安全にする）。
  private handleAudioFrame(lease: HostLease, data: RawData): void {
    if (!lease.hello) {
      lease.socket.close(1002, 'host.hello must precede audio.');
      return;
    }
    const audio = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    if (
      audio.byteLength <= LIVE_INPUT_AUDIO_EPOCH_BYTES ||
      audio.byteLength > MAX_HOST_AUDIO_WIRE_BYTES ||
      (audio.byteLength - LIVE_INPUT_AUDIO_EPOCH_BYTES) % 2 !== 0
    ) {
      lease.socket.close(1009, 'Invalid Live audio frame.');
      return;
    }
    const encodedEpoch = audio.readBigUInt64BE(0);
    if (encodedEpoch > BigInt(Number.MAX_SAFE_INTEGER)) {
      lease.socket.close(1009, 'Invalid Live audio frame.');
      return;
    }
    const epoch = Number(encodedEpoch);
    const call = this.call;
    if (
      !call ||
      epoch !== call.epoch ||
      call.state === 'stopping' ||
      this.inputMuted
    ) {
      return;
    }
    const pcm16 = audio.subarray(LIVE_INPUT_AUDIO_EPOCH_BYTES);
    try {
      const accepted = this.handlers.onInputAudio?.({
        epoch,
        callId: call.callId,
        pcm16: Buffer.from(pcm16),
      });
      if (accepted === false) {
        this.failCall(call.epoch, 'Live Voice audio transport dropped input.');
      }
    } catch {
      this.failCall(call.epoch, 'Live Voice audio input failed.');
    }
  }

  // 【補足】心拍: 最後の pong から一定時間経っていれば切断、そうでなければ新しい pingId で ping を送る。
  private heartbeat(lease: HostLease): void {
    if (this.host !== lease) return;
    if (this.now() - lease.lastPongAt > this.heartbeatTimeoutMs) {
      this.disconnectHost(lease, 4008, 'Live Host heartbeat timed out.');
      return;
    }
    const pingId = randomUUID();
    lease.pingId = pingId;
    this.sendHost({ type: 'host.ping', pingId });
  }

  // 【補足】通話を即座に終わらせる（dispose 用）。onStop の結果は待たない。
  private finishCall(call: LiveCall): void {
    if (this.call !== call) return;
    this.pendingStartMode = undefined;
    call.state = 'stopping';
    this.sendState(this.buildStatus(false));
    this.clearOutput(call.epoch);
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(
      new Error('The Live call ended before Appshot completed.'),
      call.epoch,
    );
    ++this.nextEpoch;
    try {
      void Promise.resolve(
        this.handlers.onStop?.({ epoch: call.epoch, callId: call.callId }),
      ).catch(() => {});
    } catch {
      // The call is already stopped. Handler failures cannot restore it.
      // 通話は既に停止している。ハンドラーの失敗で元に戻すことはできない。
    }
    this.broadcastState();
  }

  // 【補足】通話の停止を開始する。状態を 'stopping' にして音声出力を消し、onStop を呼ぶ。
  // onStop が同期値を返せば即 finishStoppingCall()、Promise なら決着後に処理する（`'then' in result` で Promise 判定）。
  private beginCallStop(call: LiveCall): void {
    if (this.call !== call || call.state === 'stopping') return;
    call.state = 'stopping';
    this.sendState(this.buildStatus(false));
    this.clearOutput(call.epoch);
    let result: void | { error: string } | Promise<void | { error: string }>;
    try {
      result = this.handlers.onStop?.({
        epoch: call.epoch,
        callId: call.callId,
      });
    } catch {
      this.failStoppingCall(call, 'Live Voice failed to stop safely.');
      return;
    }
    if (!result || !('then' in result)) {
      this.finishStoppingCall(call, result);
      return;
    }
    void Promise.resolve(result).then(
      (outcome) => this.finishStoppingCall(call, outcome),
      () => this.failStoppingCall(call, 'Live Voice failed to stop safely.'),
    );
  }

  // 【補足】停止完了。通話を消して epoch を進め、待機者に通知する。pendingStartMode が予約されていて
  // 利用可能なら新しい通話をそのまま開始する（「新規通話」操作の後半）。
  private finishStoppingCall(
    call: LiveCall,
    outcome: void | { error: string },
  ): void {
    if (this.call !== call || call.state !== 'stopping') return;
    if (outcome?.error) {
      this.failStoppingCall(call, outcome.error);
      return;
    }
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(
      new Error('The Live call ended before Appshot completed.'),
      call.epoch,
    );
    ++this.nextEpoch;
    const pendingStartMode = this.pendingStartMode;
    this.pendingStartMode = undefined;
    if (pendingStartMode) {
      const status = this.getStatus();
      if (status.available) {
        this.startCall(pendingStartMode);
        return;
      }
    }
    this.broadcastState();
  }

  // 【補足】安全に停止できなかった場合。予約された開始は取り消し、エラーとして記録する。
  private failStoppingCall(call: LiveCall, message: string): void {
    if (this.call !== call || call.state !== 'stopping') return;
    this.pendingStartMode = undefined;
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingAppshots(new Error(message), call.epoch);
    this.lastCallError = message;
    ++this.nextEpoch;
    this.broadcastState();
  }

  private stopForReadinessLoss(): void {
    ++this.actionGeneration;
    this.pendingStartMode = undefined;
    const call = this.call;
    if (!call) return;
    this.beginCallStop(call);
  }

  private disconnectHost(lease: HostLease, code: number, reason: string): void {
    if (lease.socket.readyState === WebSocket.OPEN) {
      lease.socket.close(code, reason);
    }
    this.detachHost(lease, 'host_disconnected');
  }

  // 【補足】リースを外す。タイマー解除、待機中の要求の reject、通話の停止（Host が無ければ通話を続けられないため）。
  private detachHost(
    lease: HostLease,
    failure: 'host_disconnected' | 'host_version',
  ): void {
    if (this.host !== lease) return;
    this.host = undefined;
    this.clearLeaseTimers(lease);
    this.lastHostFailure = failure;
    this.rejectPendingAppshots(new Error('Qwen Live Host disconnected.'));
    this.rejectPendingShortcut(new Error('Qwen Live Host disconnected.'));
    this.stopForReadinessLoss();
  }

  private rejectPendingShortcut(error: Error): void {
    const pending = this.pendingShortcut;
    if (!pending) return;
    this.pendingShortcut = undefined;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectPendingAppshot(requestId: string, error: Error): void {
    const pending = this.pendingAppshots.get(requestId);
    if (!pending) return;
    this.pendingAppshots.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectPendingAppshots(error: Error, epoch?: number): void {
    for (const [requestId, pending] of this.pendingAppshots) {
      if (epoch !== undefined && pending.epoch !== epoch) continue;
      this.rejectPendingAppshot(requestId, error);
    }
  }

  private clearLeaseTimers(lease: HostLease): void {
    clearTimeout(lease.helloTimer);
    if (lease.heartbeatTimer) clearInterval(lease.heartbeatTimer);
  }

  private broadcastState(): void {
    this.sendState(this.getStatus());
  }

  private sendState(status: LiveStatus): void {
    this.sendHost({
      type: 'host.state',
      epoch: this.nextEpoch,
      status: projectStatusForHost(status, this.host?.kind === 'browser'),
    });
  }

  private sendHostError(
    code: Extract<LiveDaemonMessage, { type: 'host.error' }>['code'],
    message: string,
  ): void {
    this.sendHost({ type: 'host.error', code, message });
  }

  // 【補足】Host へ JSON メッセージを送る。送信バッファが溜まりすぎていれば（Host が受信を処理していない）
  // 切断して false を返す — 遅い相手によるデーモンのメモリ肥大化を防ぐためのバックプレッシャー対策。
  private sendHost(message: LiveDaemonMessage): boolean {
    const lease = this.host;
    const socket = lease?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
      this.disconnectHost(lease, 4008, 'Live Host is not consuming messages.');
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }

  private allocateOutputId(): number {
    if (this.nextOutputId >= Number.MAX_SAFE_INTEGER) {
      this.nextOutputId = 0;
    }
    this.nextOutputId += 1;
    return this.nextOutputId;
  }

  // 【補足】通話が無くなったら、deactivate() 等で終了を待っている Promise をすべて解決する。
  private notifyInactive(): void {
    if (this.call) return;
    for (const resolve of this.inactiveWaiters) resolve();
    this.inactiveWaiters.clear();
  }
}
