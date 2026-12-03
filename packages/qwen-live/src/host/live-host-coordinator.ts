/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - Live Host（音声の入出力・画面/カメラキャプチャ・グローバルショートカットを担うネイティブアプリ）と
//   デーモンの間の WebSocket プロトコル（v9）を管理するコーディネーター。
// - packages/cli/src/serve/live/live-host-coordinator.ts（qwen serve の組み込み Live 連携）からの移植版で、
//   サブエージェント状態（subagentsV1）など qwen-live 単体版向けの拡張を含む。
// - 生成と配線: packages/qwen-live/src/daemon.ts の LiveDaemon.start() が new し、WebSocket 接続を
//   attachHost() に渡す。通話イベントは setHandlers() 経由で orchestrator/live-session.ts の LiveSession へ転送し、
//   LiveSession は LiveHostControl インターフェース（setCallState / sendOutputAudio / captureVisualContext 等）
//   としてこのクラスを呼び返す。
// - 主な概念:
//   * リース（HostLease）: 同時に接続できる Host は 1 つ。ハートビート（ping/pong）で生存確認する
//   * エポック（epoch）: 通話ごとに増える世代番号。古い通話宛てのメッセージや音声を判別して捨てるために使う
//     （通話開始時に ++nextEpoch、終了時にも ++nextEpoch するので、待機中も「次の世代番号」を持つ）
//   * ステータス（LiveStatus）: 利用可否・阻害要因（blocker）・権限状態などを集約し、host.state で Host に送る
// - Host から届く JSON はすべて parse* 関数で厳密に検証し、不正なら接続を閉じる（信頼境界）。

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  type LiveAppshotReadiness,
  type LiveDaemonMessage,
  type LiveHostAction,
  type LiveHostHello,
  type LiveHostShortcutResult,
  type LiveHostPlaybackStarted,
  type LiveHostPlaybackCompleted,
  type LiveHostVisualCaptureResult,
  type LiveHostVisualFrame,
  type LiveHostVisualSettings,
  type LiveHostStatus,
  type LiveHostMessage,
  type LiveHostMemoryAction,
  type LiveHostLanguageAction,
  type LiveLanguageResult,
  type LiveLanguageState,
  type LiveMemoryAction,
  type LiveMemoryResult,
  type LiveMemoryState,
  type LiveMuteUpdate,
  type LivePermissionState,
  type LiveProviderReadiness,
  type LiveSessionLocator,
  type LiveState,
  type LiveStatus,
  type LiveVisualInput,
  type LiveVisualSource,
} from './types.js';
import { isScreenDisplayId } from './screen-display.js';
import { LiveLogger } from '../logger.js';
import type { SubagentsSnapshot } from '../subagents/types.js';
import {
  isLiveLanguage,
  liveMessage,
  liveText,
  type LiveMessageKey,
} from '../i18n/messages.js';

// 【補足】タイムアウトと各種上限値。数値中の `_` は桁区切り（5_000 = 5000、Java と同じ書き方）。
// hello は接続後 5 秒以内、ハートビートは 5 秒間隔で、15 秒 pong が無ければ切断する。
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
const DEFAULT_SHORTCUT_TIMEOUT_MS = 5_000;
// The frame cap must admit every message the per-field caps below allow. The
// Visual capture results combine a bounded JPEG with Appshot metadata.
// フレーム（WebSocket メッセージ 1 件）の上限は、以下の項目ごとの上限が許すすべてのメッセージを
// 受け入れられる大きさでなければならない。視覚キャプチャ結果は、サイズ上限付きの JPEG と
// Appshot のメタデータ（アプリ名・ウィンドウタイトル・アクセシビリティテキスト）を組み合わせたものになる。
// 【補足】MAX_HOST_VISUAL_BASE64_LENGTH は JPEG 上限バイト数を Base64 化した長さ（3 バイト → 4 文字）。
// 入力音声フレームは「8 バイトのエポック + PCM16 データ」なので、ワイヤ上の上限はその合計になる。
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
const DEFAULT_VISUAL_CAPTURE_TIMEOUT_MS = 15_000;
const DEFAULT_VISUAL_INPUT: LiveVisualInput = {
  source: 'screen',
  mode: 'on-demand',
  fps: 1,
  liveWidth: 1280,
  liveHeight: 720,
};

// 【補足】進行中の通話 1 件の状態。state は 'unavailable' / 'idle' を除いた状態
// （starting / active / stopping など）だけを取る。coordinator はビジュアルキャプチャを許可された
// 呼び出し元セッション（LiveSession が通話 ID を登録する）、workers は作業中のバックエンドセッション。
interface LiveCall {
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

// 【補足】qwen-live 単体版で Host に送るメッセージ型。共通プロトコル（LiveDaemonMessage）に
// サブエージェント関連のフィールドと host.subagents メッセージを追加している（交差型 & とユニオン型 |）。
type StandaloneDaemonMessage =
  | (LiveDaemonMessage & {
      subagentsV1?: SubagentsSnapshot;
      subagentsControlV1?: true;
    })
  | { type: 'host.subagents'; subagentsV1: SubagentsSnapshot };
type StandaloneHostHello = LiveHostHello & { subagentsV1?: true };

// 【補足】接続中の Host 1 台分の「リース（借用権）」。
// - hello: host.hello 受信後に設定される（未受信の間は音声やその他のメッセージを受け付けない）
// - helloTimer / heartbeatTimer: hello 待ちのタイマーと ping 送信の定期タイマー
// - lastPongAt / pingId: 最後に pong を受けた時刻と、応答待ちの ping ID
// - memoryPending / memoryResults / languageResults: requestId 単位の処理中集合と結果キャッシュ
//   （Host が同じ requestId で再送しても二重実行せず、前回の結果を返すため）
interface HostLease {
  socket: WebSocket;
  hello?: StandaloneHostHello;
  helloTimer: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  lastPongAt: number;
  pingId?: string;
  memoryPending?: Set<string>;
  memoryResults?: Map<string, LiveMemoryResult>;
  languageResults?: Map<string, LiveLanguageResult>;
}

// 【補足】通話イベントのハンドラー群。daemon.ts の LiveDaemon.start() が setHandlers() で
// LiveSession のメソッド（start / stop / pushAudio / pushImage など）を登録する。
// onStop は同期・非同期どちらでもよく、{ error } を返すと停止失敗として扱われる。
// onInputAudio / onInputImage は受理したかを boolean で返す（音声が false なら通話を失敗させる）。
export interface LiveCallHandlers {
  onHostReady?: () => void | Promise<void>;
  onStart?: (call: {
    epoch: number;
    callId: string;
    mode: 'resume' | 'new';
    visualInput: LiveVisualInput;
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
  onInputImage?: (call: {
    epoch: number;
    callId: string;
    source: LiveVisualSource;
    image: string;
    displayId?: string;
  }) => boolean;
  onVisualSettings?: (call: {
    epoch: number;
    callId: string;
    visualInput: LiveVisualInput;
  }) => void;
  onPlaybackStarted?: (call: { epoch: number }) => void;
  onPlaybackCompleted?: (call: { epoch: number }) => void;
  onOutputMuted?: (call: { epoch: number }) => void;
}

// 【補足】コンストラクタのオプション。get* はその時点の状態を取得するコールバック、on* は Host からの
// 操作を反映するコールバック。helloTimeoutMs / heartbeat* / now などはテストで時間を制御するための注入点。
// getUiLanguage が渡されると、ユーザー向け文言を Host 側で翻訳できる形式（liveMessage）で送る。
export interface LiveHostCoordinatorOptions {
  daemonInstanceNonce?: string;
  daemonShutdownV1?: boolean;
  getUiLanguage?: () => LiveLanguageState;
  getSubagents?: () => SubagentsSnapshot | undefined;
  subagentsControlV1?: boolean;
  onScreenDisplayChange?: (screenDisplayId: string) => void;
  onLanguageAction?: (
    language: LiveLanguageState['language'],
  ) => LiveLanguageState;
  getProviderReadiness: () => LiveProviderReadiness;
  shortcut?: string;
  handlers?: LiveCallHandlers;
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  visualCaptureTimeoutMs?: number;
  now?: () => number;
  visualInput?: LiveVisualInput;
  logger?: LiveLogger;
  getMemoryState?: () => LiveMemoryState;
  onMemoryAction?: (
    action: LiveMemoryAction,
  ) => LiveMemoryState | Promise<LiveMemoryState>;
}

// 【補足】captureVisualContext() が返す視覚キャプチャ結果。image は Base64 の JPEG。
// 画面キャプチャの場合は Appshot 情報（前面アプリ名・ウィンドウタイトル・アクセシビリティテキスト）も含む。
export interface LiveVisualCapture {
  source: LiveVisualSource;
  screenScope?: 'display';
  displayId?: string;
  image: string;
  width: number;
  height: number;
  appName?: string;
  windowTitle?: string;
  accessibilityText?: string;
  screenshotPath?: string;
}

// 【補足】Host に host.capture_visual を送って結果待ちのキャプチャ要求。requestId をキーに Map で保持し、
// 結果受信・タイムアウト・通話終了・切断のいずれかで resolve/reject される。
interface PendingVisualCapture {
  epoch: number;
  source: LiveVisualSource;
  screenDisplayId?: string;
  persistAsset: boolean;
  timer: NodeJS.Timeout;
  resolve: (capture: LiveVisualCapture) => void;
  reject: (error: Error) => void;
}

// 【補足】Host にショートカット変更（host.set_shortcut）を依頼して確認待ちの要求（同時に 1 件まで）。
interface PendingShortcut {
  requestId: string;
  shortcut: string;
  timer: NodeJS.Timeout;
  resolve: (status: LiveStatus) => void;
  reject: (error: Error) => void;
}

// 【補足】Live Voice が利用できない（阻害要因がある）状態で通話を開始しようとしたときのエラー。
// その時点のステータスを保持し、呼び出し側（startFromHost）が Host にそのまま送り返せるようにする。
export class LiveUnavailableError extends Error {
  readonly code = 'live_unavailable' as const;

  constructor(readonly status: LiveStatus) {
    super(status.message ?? 'Live Voice is unavailable.');
    this.name = 'LiveUnavailableError';
  }
}

// 【補足】以下は Host から届いた信頼できない JSON を検証するための小さな型ガード群。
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

// 【補足】host.hello（接続直後に Host が送る自己紹介）を検証する。プロトコルバージョン、Host のバージョン・
// バンドル ID・インスタンス nonce、各権限（マイク/カメラ/アクセシビリティ/画面収録）、自己診断結果を確認する。
// プロトコルバージョンが異なる旧 Host はカメラ権限を送らないことがあるので、その場合だけカメラ欠落を許し
// 'not_determined' で補う。こうして形式としては受理し、後段の handleHello() で「互換性のない Host」
// （host_version）として正しく報告できるようにしている（不正メッセージ扱いで切断すると原因が分からなくなるため）【推測】。
function parseHello(
  value: Record<string, unknown>,
): StandaloneHostHello | undefined {
  const protocolVersion = value['protocolVersion'];
  const permissions = value['permissions'];
  const selfChecks = value['selfChecks'];
  const cameraPermission = isObject(permissions)
    ? permissions['camera']
    : undefined;
  const legacyHelloWithoutCamera =
    protocolVersion !== LIVE_HOST_PROTOCOL_VERSION &&
    cameraPermission === undefined;
  if (
    value['type'] !== 'host.hello' ||
    (value['subagentsV1'] !== undefined && value['subagentsV1'] !== true) ||
    (value['displayCaptureV1'] !== undefined &&
      value['displayCaptureV1'] !== true) ||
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
    ...(value as unknown as StandaloneHostHello),
    permissions: {
      ...permissions,
      camera: isPermissionState(cameraPermission)
        ? cameraPermission
        : 'not_determined',
    } as LiveHostHello['permissions'],
  };
}

// 【補足】host.action（ショートカット押下などのユーザー操作）を検証する。
// toggle（開始/停止の切り替え）・new（新規通話）・stop・mute（入力/出力ミュート）を受け付ける。
// epoch は任意で、指定されていれば handleAction() で現在のエポックと照合される。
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

// 【補足】Base64 文字列が「上限サイズ以内の JPEG」であることを検証する。
// 1. 長さ・4 の倍数・Base64 文字集合をチェック
// 2. デコードして、JPEG の開始マーカー（FF D8）と終了マーカー（FF D9）を確認
// 3. 再エンコードして元の文字列と一致すること（正規形の Base64 であること）を確認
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

function isVisualSource(value: unknown): value is LiveVisualSource {
  return value === 'screen' || value === 'camera';
}

// 【補足】ディスプレイ単位キャプチャの識別情報を検証する。screenScope/displayId が両方無い（従来形式）か、
// 画面ソースで screenScope='display' かつ具体的なディスプレイ UUID（'primary' 不可）であること。
function validDisplayCaptureIdentity(value: Record<string, unknown>): boolean {
  return (
    (value['screenScope'] === undefined && value['displayId'] === undefined) ||
    (value['source'] === 'screen' &&
      value['screenScope'] === 'display' &&
      value['displayId'] !== 'primary' &&
      isScreenDisplayId(value['displayId']))
  );
}

// 【補足】host.visual_frame（ライブフィードモードで Host が定期送信する画像フレーム）を検証する。
function parseVisualFrame(
  value: Record<string, unknown>,
): LiveHostVisualFrame | undefined {
  const epoch = value['epoch'];
  const image = value['image'];
  if (
    value['type'] !== 'host.visual_frame' ||
    typeof epoch !== 'number' ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !isVisualSource(value['source']) ||
    !validDisplayCaptureIdentity(value) ||
    !isBoundedVisualImage(image)
  ) {
    return undefined;
  }
  return {
    type: 'host.visual_frame',
    epoch,
    source: value['source'],
    image,
    ...(value['screenScope'] === 'display'
      ? {
          screenScope: 'display' as const,
          displayId: (value['displayId'] as string).toLowerCase(),
        }
      : {}),
  };
}

// 【補足】host.visual_settings（Host の UI で変更された視覚入力の設定と最新の権限状態）を検証する。
function parseVisualSettings(
  value: Record<string, unknown>,
): LiveHostVisualSettings | undefined {
  const epoch = value['epoch'];
  const permissions = value['permissions'];
  if (
    value['type'] !== 'host.visual_settings' ||
    typeof epoch !== 'number' ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !isVisualSource(value['source']) ||
    (value['mode'] !== 'on-demand' && value['mode'] !== 'live-feed') ||
    (value['screenDisplayId'] !== undefined &&
      !isScreenDisplayId(value['screenDisplayId'])) ||
    !isObject(permissions) ||
    !isPermissionState(permissions['camera']) ||
    !isPermissionState(permissions['accessibility']) ||
    !isPermissionState(permissions['screenRecording']) ||
    typeof value['appshot'] !== 'boolean'
  ) {
    return undefined;
  }
  return {
    type: 'host.visual_settings',
    epoch,
    source: value['source'],
    mode: value['mode'],
    ...(typeof value['screenDisplayId'] === 'string'
      ? { screenDisplayId: value['screenDisplayId'].toLowerCase() }
      : {}),
    permissions: {
      camera: permissions['camera'],
      accessibility: permissions['accessibility'],
      screenRecording: permissions['screenRecording'],
    },
    appshot: value['appshot'],
  };
}

// 【補足】host.visual_capture_result（host.capture_visual 要求への応答）を検証する。
// 失敗応答（success: false + error）、カメラ画像、画面画像（Appshot メタデータ必須）の 3 形を区別する。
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
  const source = value['source'];
  const width = value['width'];
  const height = value['height'];
  if (
    value['success'] !== true ||
    !isVisualSource(source) ||
    !isBoundedVisualImage(value['image']) ||
    !validDisplayCaptureIdentity(value) ||
    typeof width !== 'number' ||
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height <= 0 ||
    (value['screenshotPath'] !== undefined &&
      !isBoundedString(value['screenshotPath'], 4_096))
  ) {
    return undefined;
  }
  if (source === 'camera') {
    return {
      type: 'host.visual_capture_result',
      requestId: requestId as string,
      success: true,
      source,
      image: value['image'],
      width,
      height,
      ...(value['screenshotPath']
        ? { screenshotPath: value['screenshotPath'] as string }
        : {}),
    };
  }
  if (
    !isBoundedString(value['appName'], 512) ||
    (value['windowTitle'] !== undefined &&
      !isBoundedString(value['windowTitle'], 2_048)) ||
    typeof value['accessibilityText'] !== 'string' ||
    value['accessibilityText'].length > MAX_APPSHOT_TEXT_LENGTH
  ) {
    return undefined;
  }
  return {
    type: 'host.visual_capture_result',
    requestId: requestId as string,
    success: true,
    source,
    image: value['image'],
    width,
    height,
    appName: value['appName'] as string,
    ...(value['screenScope'] === 'display'
      ? {
          screenScope: 'display' as const,
          displayId: (value['displayId'] as string).toLowerCase(),
        }
      : {}),
    ...(value['windowTitle']
      ? { windowTitle: value['windowTitle'] as string }
      : {}),
    accessibilityText: value['accessibilityText'],
    ...(value['screenshotPath']
      ? { screenshotPath: value['screenshotPath'] as string }
      : {}),
  };
}

// 【補足】host.memory_action（Host のメモリ設定 UI からの操作）を検証する。action ごとに必要な項目が異なる:
// set_enabled / set_visual_enabled（有効化）、select（ライブラリ選択）、create / rename（ライブラリ作成・改名）、
// set_model（メモリ用モデル変更）。
function parseMemoryAction(
  value: Record<string, unknown>,
): LiveHostMemoryAction | undefined {
  if (
    !isBoundedString(value['requestId']) ||
    !isNonNegativeSafeInteger(value['epoch'])
  )
    return undefined;
  const base = {
    type: 'host.memory_action' as const,
    requestId: value['requestId'] as string,
    epoch: value['epoch'],
  };
  switch (value['action']) {
    case 'set_enabled':
    case 'set_visual_enabled':
      return typeof value['enabled'] === 'boolean'
        ? { ...base, action: value['action'], enabled: value['enabled'] }
        : undefined;
    case 'select':
      return isBoundedString(value['libraryId'], 64)
        ? { ...base, action: 'select', libraryId: value['libraryId'] as string }
        : undefined;
    case 'create':
      return isBoundedString(value['name'], 160)
        ? { ...base, action: 'create', name: value['name'] as string }
        : undefined;
    case 'rename':
      return isBoundedString(value['libraryId'], 64) &&
        isBoundedString(value['name'], 160)
        ? {
            ...base,
            action: 'rename',
            libraryId: value['libraryId'] as string,
            name: value['name'] as string,
          }
        : undefined;
    case 'set_model':
      return isBoundedString(value['model'], 256)
        ? { ...base, action: 'set_model', model: value['model'] as string }
        : undefined;
    default:
      return undefined;
  }
}

// 【補足】Host から届いたテキストフレームを JSON として解析し、type に応じた parse* 関数で検証する入口。
// どれにも該当しない・不正な場合は undefined を返し、呼び出し元の handleTextFrame() が接続を閉じる。
function parseHostMessage(
  text: string,
): LiveHostMessage | LiveHostLanguageAction | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  if (value['type'] === 'host.hello') return parseHello(value);
  if (value['type'] === 'host.action') return parseAction(value);
  if (value['type'] === 'host.memory_action') return parseMemoryAction(value);
  if (value['type'] === 'host.language_action') {
    if (
      !isBoundedString(value['requestId']) ||
      !isNonNegativeSafeInteger(value['epoch']) ||
      !isLiveLanguage(value['language'])
    )
      return undefined;
    return {
      type: 'host.language_action',
      requestId: value['requestId'] as string,
      epoch: value['epoch'],
      language: value['language'],
    };
  }
  if (value['type'] === 'host.visual_frame') return parseVisualFrame(value);
  if (value['type'] === 'host.visual_settings')
    return parseVisualSettings(value);
  if (value['type'] === 'host.visual_capture_result')
    return parseVisualCaptureResult(value);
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

// 【補足】OS の権限状態（granted / denied / not_determined）を、ステータスの要件表記に変換する。
function permissionRequirement(
  value: LivePermissionState,
): 'ready' | 'missing' | 'denied' {
  if (value === 'granted') return 'ready';
  if (value === 'denied') return 'denied';
  return 'missing';
}

// 【補足】内部のステータス（LiveStatus）から、Host に送ってよい項目だけを取り出して写し替える
// （内部専用フィールドを送らないための射影）。値の無い任意項目はプロパティ自体を省略する。
function projectStatusForHost(status: LiveStatus): LiveHostStatus {
  return {
    v: status.v,
    available: status.available,
    state: status.state,
    shortcut: status.shortcut,
    ...(status.blocker ? { blocker: status.blocker } : {}),
    ...(status.message ? { message: status.message } : {}),
    ...(status.callId ? { callId: status.callId } : {}),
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

// 【補足】Host 連携の中心クラス。主な状態:
// - host: 現在のリース（接続中の Host）。hadConnectedHost / lastHostFailure は未接続時の阻害要因の区別に使う
// - call: 進行中の通話。nextEpoch: 現在（待機中なら次）のエポック
// - pendingStartMode: 通話中に「新規通話」が要求された場合、停止完了後に開始するための予約
// - deactivating: Live 無効化中は Host からの開始操作を受け付けない
// - outputAudio / writableOutputId: 出力音声の区間（outputId）ごとの送信完了・再生完了の追跡
// - inputMuted / outputMuted: 入力・出力のミュート状態
// - pendingVisualCaptures / pendingShortcut: Host への問い合わせで応答待ちのもの
// - inactiveWaiters: 「通話が無くなる」のを待っている Promise の resolve 関数（deactivate() で使用）
export class LiveHostCoordinator {
  readonly daemonInstanceNonce: string;
  private readonly now: () => number;
  private readonly helloTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly visualCaptureTimeoutMs: number;
  private readonly logger: LiveLogger;
  private visualInput: LiveVisualInput;
  private shortcut: string;
  private handlers: LiveCallHandlers;
  private host?: HostLease;
  private hadConnectedHost = false;
  private lastHostFailure?: 'host_disconnected' | 'host_version';
  private providerOverride?: LiveProviderReadiness;
  private appshotReadiness: LiveAppshotReadiness = {
    state: 'unavailable',
    message: liveText('en', 'runtime.appshotUnchecked'),
  };
  private call?: LiveCall;
  private pendingStartMode?: 'new';
  private deactivating = false;
  private nextEpoch = 0;
  private nextOutputId = 0;
  private writableOutputId?: number;
  private readonly outputAudio = new Map<
    number,
    { finished: boolean; drained: boolean }
  >();
  private playbackStartedNotified = false;
  private inputMuted = false;
  private outputMuted = false;
  private lastCallError?: string;
  private readonly pendingVisualCaptures = new Map<
    string,
    PendingVisualCapture
  >();
  private pendingShortcut?: PendingShortcut;
  private readonly inactiveWaiters = new Set<() => void>();

  // 【補足】オプションの既定値を埋める。ショートカットは未指定または長すぎる場合 'Command+E'。
  constructor(private readonly options: LiveHostCoordinatorOptions) {
    this.daemonInstanceNonce = options.daemonInstanceNonce ?? randomUUID();
    this.handlers = options.handlers ?? {};
    this.now = options.now ?? Date.now;
    this.helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.visualCaptureTimeoutMs =
      options.visualCaptureTimeoutMs ?? DEFAULT_VISUAL_CAPTURE_TIMEOUT_MS;
    this.visualInput = {
      ...(options.visualInput ?? DEFAULT_VISUAL_INPUT),
    };
    this.logger = options.logger ?? new LiveLogger();
    this.appshotReadiness.message = this.uiText('runtime.appshotUnchecked');
    const shortcut = options.shortcut?.trim();
    this.shortcut =
      shortcut && shortcut.length <= MAX_SHORTCUT_LENGTH
        ? shortcut
        : DEFAULT_SHORTCUT;
  }

  // 【補足】通話イベントのハンドラーを差し替える（daemon.ts が LiveSession 生成後に呼ぶ）。
  setHandlers(handlers: LiveCallHandlers): void {
    this.handlers = handlers;
  }

  // 【補足】設定上のショートカットを（Host に確認せずに）更新して状態を配信する。
  // Host に登録を依頼して確認を待つ setShortcut() とは異なる。qwen-live 内に呼び出し元は見当たらない
  // （移植元 qwen serve 側との API 互換のため残っている）【推測】。
  setConfiguredShortcut(shortcut: string): LiveStatus {
    const normalized = shortcut.trim();
    if (normalized.length > MAX_SHORTCUT_LENGTH) {
      throw new Error('The Live shortcut is too long.');
    }
    this.shortcut = normalized;
    this.broadcastState();
    return this.getStatus();
  }

  // 【補足】Live Voice を無効化する: 進行中の通話を停止して完了を待ち、Host 接続を閉じる。
  // qwen-live 内に呼び出し元は見当たらない（移植元 qwen serve で Live を無効化する際に使う API）【推測】。
  async deactivate(): Promise<void> {
    // Host-initiated starts must not re-arm a call while the stop drains:
    // state broadcasts during 'stopping' still carry the stopping call's
    // epoch, so a host.action would otherwise pass the epoch gate.
    // 停止処理が完了するまでの間に、Host 起点の開始操作で通話を再始動させてはならない:
    // 'stopping' 中の状態配信には停止中の通話のエポックが載ったままなので、
    // そうしないと host.action がエポックの照合をすり抜けてしまう。
    this.deactivating = true;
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

  // 【補足】新しい Host の WebSocket 接続を受け入れる。呼び出し元は daemon.ts の listen() 内の upgrade 処理。
  // 1. 接続時に提示されたデーモン nonce（x-qwen-live-nonce ヘッダー）が一致しなければ 4003 で拒否
  //    （古いディスカバリー情報で別インスタンスに繋いでしまうのを防ぐ）
  // 2. 健全なリースが既にあれば 4009 で拒否。不健全（切断済み/ハートビート切れ）なら古い方を 4008 で切断
  // 3. 新しいリースを作り、hello を 5 秒待つタイマーを開始（来なければ 4000 で切断）
  // 4. message / close / error イベントを登録。`this.host !== lease` の確認で、差し替え済みの古い接続からの
  //    イベントを無視する
  // timer.unref?.() の `?.` はオプショナルチェーンで、unref が無い環境（テストの偽タイマー等）でも安全に呼ぶ。
  attachHost(socket: WebSocket, daemonNonce: string | undefined): void {
    const expectedNonce = Buffer.from(this.daemonInstanceNonce);
    const presentedNonce = Buffer.from(daemonNonce ?? '');
    if (
      expectedNonce.byteLength !== presentedNonce.byteLength ||
      !timingSafeEqual(expectedNonce, presentedNonce)
    ) {
      this.debug('host.rejected', { reason: 'daemon_nonce' });
      socket.close(4003, 'Invalid daemon instance nonce.');
      return;
    }
    if (this.host && this.isLeaseHealthy(this.host)) {
      this.debug('host.rejected', { reason: 'lease_active' });
      socket.close(4009, 'A Live Host is already connected.');
      return;
    }
    if (this.host) this.disconnectHost(this.host, 4008, 'Host lease expired.');

    // Only an accepted lease revives Live Voice: a fresh host connection is
    // the re-activation signal that ends the deactivating window.
    // 受け入れられたリースだけが Live Voice を復活させる: 新しい Host 接続が再有効化の合図となり、
    // 無効化中（deactivating）の期間を終わらせる。
    this.deactivating = false;
    const lease: HostLease = {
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
    this.debug('host.connected', {});

    socket.on('message', (data, isBinary) => {
      if (this.host !== lease) return;
      if (isBinary) this.handleAudioFrame(lease, data);
      else this.handleTextFrame(lease, data);
    });
    socket.on('close', (code = 0, reason = Buffer.alloc(0)) => {
      this.debug('host.closed', {
        code,
        reason: reason.toString('utf8').slice(0, 256),
      });
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
    socket.on('error', (error: Error) => {
      this.debug('host.error', { message: error.message.slice(0, 256) });
      if (this.host === lease) this.detachHost(lease, 'host_disconnected');
    });
  }

  getStatus(): LiveStatus {
    return this.buildStatus(true);
  }

  // 【補足】現在のステータスを組み立てる。
  // 1. requirements: Host・プロバイダー（Realtime API）・各権限・自己診断の要件ごとの状態を集める。
  //    視覚入力のソース/モードによって必要な権限が変わる（カメラならカメラ権限、画面なら画面収録、
  //    オンデマンドの画面キャプチャならアクセシビリティと Appshot も必要）
  // 2. resolveBlocker() で最優先の阻害要因を 1 つ決め、利用可否（available）を判定
  // 3. stopOnReadinessLoss が true で、通話中に利用不可になったら通話を停止する
  //    （プロバイダー確認中（checking）で他に阻害要因が無ければ通話は維持する）
  // 4. state・メッセージ・字幕・権限待ちセッションなどをまとめて返す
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
      if (this.visualInput.source === 'camera') {
        requirements.camera = permissionRequirement(hello.permissions.camera);
      } else {
        if (this.visualInput.mode === 'on-demand')
          requirements.accessibility = permissionRequirement(
            hello.permissions.accessibility,
          );
        requirements.screenRecording = permissionRequirement(
          hello.permissions.screenRecording,
        );
      }
      requirements.audioInput = hello.selfChecks.audioInput
        ? 'ready'
        : 'unavailable';
      requirements.audioOutput = hello.selfChecks.audioOutput
        ? 'ready'
        : 'unavailable';
      requirements.globalShortcut = hello.selfChecks.globalShortcut
        ? 'ready'
        : 'unavailable';
      if (
        this.visualInput.source === 'screen' &&
        this.visualInput.mode === 'on-demand'
      ) {
        requirements.appshot = hello.selfChecks.appshot
          ? appshot.state
          : 'unavailable';
      }
    } else if (
      this.visualInput.source === 'screen' &&
      this.visualInput.mode === 'on-demand' &&
      appshot.state !== 'ready'
    ) {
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
            },
          }
        : {}),
    };
  }

  // 【補足】通話を開始する（Host の操作から startFromHost() 経由で呼ばれる）。
  // - 利用不可なら LiveUnavailableError
  // - 'resume' で通話中なら既存の通話をそのまま返す
  // - 'new' で通話中なら、現在の通話を停止し、停止完了後に新規通話を開始するよう予約（pendingStartMode）
  // - 通話が無ければ startCall() で開始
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

  // 【補足】新しい通話を作り（エポックを 1 進め、通話 ID を採番）、状態を配信してから onStart ハンドラー
  // （LiveSession.start）を呼ぶ。ハンドラーの完了は待たない（void）。同期例外も非同期の reject も
  // failCall() で通話失敗として扱う。Promise.resolve(...) で包むのは、戻り値が Promise でなくても
  // .catch() を付けられるようにするため。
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
    this.debug('call.start', { epoch: call.epoch, mode });
    this.lastCallError = undefined;
    this.broadcastState();
    try {
      void Promise.resolve(
        this.handlers.onStart?.({
          epoch: call.epoch,
          callId: call.callId,
          mode,
          visualInput: { ...this.visualInput },
        }),
      ).catch(() => {
        this.failCall(call.epoch, this.uiText('runtime.startFailed'));
      });
    } catch {
      this.failCall(call.epoch, this.uiText('runtime.startFailed'));
    }
    return { epoch: call.epoch, callId: call.callId, status: this.getStatus() };
  }

  // 【補足】通話停止を開始する（予約中の新規開始も取り消す）。停止の完了は非同期（beginCallStop 参照）。
  stop(): LiveStatus {
    this.pendingStartMode = undefined;
    if (this.call) this.beginCallStop(this.call);
    return this.getStatus();
  }

  // 【補足】入力/出力のミュートを更新する。出力が新たにミュートされた場合は、再生中の音声を Host 側で
  // 破棄させ（clearOutput）、LiveSession にも通知する（onOutputMuted）。
  setMute(update: LiveMuteUpdate): LiveStatus {
    if (update.inputMuted !== undefined) {
      this.inputMuted = update.inputMuted;
    }
    if (update.outputMuted !== undefined) {
      const becameMuted = update.outputMuted && !this.outputMuted;
      this.outputMuted = update.outputMuted;
      if (becameMuted && this.call) {
        this.clearOutput(this.call.epoch);
        this.handlers.onOutputMuted?.({ epoch: this.call.epoch });
      }
    }
    this.broadcastState();
    return this.getStatus();
  }

  // 【補足】グローバルショートカットの変更を Host に依頼し、Host が登録に成功したら確定する。
  // 同時に 1 件のみ。Host が未接続・不健全なら即座に reject、5 秒以内に応答が無ければタイムアウトで reject。
  // 結果は handleShortcutResult() で受け取る。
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

  // 【補足】以下の set* 系は LiveSession から呼ばれ、指定エポックの通話が現在の通話である場合だけ状態を
  // 更新して Host に配信する（古い通話からの更新は false を返して無視）。値が変わらなければ配信しない。
  // LiveCall['state'] はインデックスアクセス型で、LiveCall の state プロパティの型を参照する。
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

  // 【補足】指定セッションが現在の通話のコーディネーターまたはワーカーかを判定する。
  isActiveSession(sessionId: string): boolean {
    const call = this.call;
    return (
      call !== undefined &&
      (call.coordinator?.sessionId === sessionId ||
        call.workers.some((worker) => worker.sessionId === sessionId))
    );
  }

  // 【補足】Host にオンデマンドの視覚キャプチャ（スクリーンショット/カメラ画像）を依頼する。
  // 呼び出し元: orchestrator/live-session.ts の captureVisualContext()（音声モデルが画面を見るツールを呼んだ時など）。
  // 条件: 通話中で、呼び出し元が登録済みのコーディネーター（LiveSession は通話 ID を登録）、Host が健全、
  // モードが on-demand、選択中ソースの権限が揃っていること。screenScope='display' はディスプレイ単位の
  // キャプチャで、Host が displayCaptureV1 に対応している必要がある。
  // 要求は requestId で pendingVisualCaptures に登録し、結果（handleVisualCaptureResult）か
  // タイムアウト（既定 15 秒）で Promise が確定する。
  captureVisualContext(
    callerSessionId: string,
    options: { persistAsset?: boolean; screenScope?: 'display' } = {},
  ): Promise<LiveVisualCapture> {
    const call = this.call;
    const host = this.host;
    const display =
      this.visualInput.source === 'screen' && options.screenScope === 'display';
    if (display && !host?.hello?.displayCaptureV1)
      return Promise.reject(
        new Error(this.uiText('runtime.displayCaptureUnsupported')),
      );
    const sourceReady =
      this.visualInput.source === 'camera'
        ? host?.hello?.permissions.camera === 'granted'
        : display
          ? host?.hello?.permissions.screenRecording === 'granted'
          : host?.hello?.permissions.accessibility === 'granted' &&
            host.hello.permissions.screenRecording === 'granted' &&
            host.hello.selfChecks.appshot;
    if (
      !call ||
      call.coordinator?.sessionId !== callerSessionId ||
      !host?.hello ||
      !this.isLeaseHealthy(host) ||
      this.visualInput.mode !== 'on-demand' ||
      !sourceReady
    ) {
      return Promise.reject(
        new Error(
          'On Demand capture is available only to the active Live session with a ready selected source.',
        ),
      );
    }
    const requestId = randomUUID();
    const source = this.visualInput.source;
    const screenDisplayId = display
      ? (this.visualInput.screenDisplayId ?? 'primary')
      : undefined;
    const snapshotWidth = display
      ? this.visualInput.liveWidth
      : source === 'camera'
        ? this.visualInput.cameraSnapshotWidth
        : this.visualInput.snapshotWidth;
    const snapshotHeight = display
      ? this.visualInput.liveHeight
      : source === 'camera'
        ? this.visualInput.cameraSnapshotHeight
        : this.visualInput.snapshotHeight;
    this.debug('visual.capture_requested', {
      epoch: call.epoch,
      source,
      ...(screenDisplayId ? { screenScope: 'display', screenDisplayId } : {}),
    });
    return new Promise<LiveVisualCapture>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingVisualCaptures.delete(requestId);
        this.debug('visual.capture_failed', {
          epoch: call.epoch,
          source,
          reason: 'timeout',
        });
        reject(new Error('Live Host On Demand capture timed out.'));
      }, this.visualCaptureTimeoutMs);
      timer.unref?.();
      this.pendingVisualCaptures.set(requestId, {
        epoch: call.epoch,
        source,
        ...(screenDisplayId ? { screenDisplayId } : {}),
        persistAsset: options.persistAsset !== false,
        timer,
        resolve,
        reject,
      });
      if (
        !this.sendHost({
          type: 'host.capture_visual',
          requestId,
          epoch: call.epoch,
          source,
          ...(screenDisplayId
            ? { screenScope: 'display' as const, screenDisplayId }
            : {}),
          ...(snapshotWidth !== undefined ? { snapshotWidth } : {}),
          ...(snapshotHeight !== undefined ? { snapshotHeight } : {}),
          ...(options.persistAsset !== undefined
            ? { persistAsset: options.persistAsset }
            : {}),
        })
      ) {
        this.rejectPendingVisualCapture(
          requestId,
          new Error('Live Host is unavailable for On Demand capture.'),
        );
      }
    });
  }

  // 【補足】Realtime プロバイダーへの到達可否を上書きする（LiveSession が接続失敗/回復時に呼ぶ）。
  // undefined を渡すと上書きを解除し、options.getProviderReadiness() の値に戻る。
  setProviderReachability(readiness?: LiveProviderReadiness): void {
    this.providerOverride = readiness;
    const status = this.getStatus();
    this.sendState(status);
  }

  // 【補足】Appshot（画面キャプチャの配送経路）の準備状態を設定する。daemon.ts は起動時に 'ready' を設定する。
  setAppshotReadiness(readiness: LiveAppshotReadiness): void {
    this.appshotReadiness = { ...readiness };
    this.sendState(this.getStatus());
  }

  // 【補足】通話を失敗として終了させる。エラーメッセージを lastCallError に残し（ステータスに 'error' として表示）、
  // 停止処理を開始する。既に停止中・別エポックなら何もしない。
  failCall(
    epoch: number,
    message = this.uiText('runtime.callFailed'),
  ): boolean {
    if (
      !this.call ||
      this.call.epoch !== epoch ||
      this.call.state === 'stopping'
    ) {
      return false;
    }
    this.debug('call.failed', { epoch, message });
    const call = this.call;
    this.pendingStartMode = undefined;
    this.lastCallError = message;
    this.beginCallStop(call);
    return true;
  }

  // 【補足】音声モデルの出力音声（PCM16）を Host にバイナリフレームで送る。
  // フレーム形式: [エポック 8 バイト（ビッグエンディアン）][outputId 8 バイト][PCM16 データ]
  // outputId は 1 回の発話（出力区間）ごとの番号で、writableOutputId が空なら新しく採番する。
  // 送らない条件: 別エポック・空/大きすぎる/奇数バイト（PCM16 は 2 バイト単位）・出力ミュート中・
  // ソケット未接続・送信バッファ滞留（1MiB 超、Host が受信し切れていない）。
  // 終了マーカー非対応の旧 Host では、追加送信のたびに区間の finished/drained をリセットする。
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
    if (this.outputMuted) return false;
    const socket = this.host?.socket;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES
    ) {
      return false;
    }
    const outputId = this.writableOutputId ?? this.allocateOutputId();
    const output = this.outputAudio.get(outputId) ?? {
      finished: false,
      drained: false,
    };
    const frame = Buffer.allocUnsafe(
      LIVE_OUTPUT_AUDIO_HEADER_BYTES + pcm16.byteLength,
    );
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    frame.writeBigUInt64BE(BigInt(outputId), LIVE_OUTPUT_AUDIO_EPOCH_BYTES);
    frame.set(pcm16, LIVE_OUTPUT_AUDIO_HEADER_BYTES);
    socket.send(frame, { binary: true });
    this.writableOutputId = outputId;
    if (!this.supportsOutputAudioEndMarker()) {
      output.finished = false;
      output.drained = false;
    }
    this.outputAudio.set(outputId, output);
    this.debug('audio.output_sent', {
      epoch,
      outputId,
      bytes: pcm16.byteLength,
      socketBufferedBytes: socket.bufferedAmount,
    });
    return true;
  }

  // 【補足】現在の出力区間の送信完了を記録する。Host が終了マーカー（outputAudioEndMarkerV1）に対応していれば
  // host.output_audio_finished を送り、以降の音声は新しい区間になる。非対応なら、既に再生完了（drained）
  // していればその場で区間を完了させる。
  finishOutputAudio(epoch: number): void {
    const call = this.call;
    const outputId = this.writableOutputId;
    if (!call || call.epoch !== epoch || outputId === undefined) {
      return;
    }
    const output = this.outputAudio.get(outputId);
    if (!output || output.finished) return;
    output.finished = true;
    if (this.supportsOutputAudioEndMarker()) {
      if (
        !this.sendHost({
          type: 'host.output_audio_finished',
          epoch,
          outputId,
        })
      ) {
        output.finished = false;
      } else {
        this.writableOutputId = undefined;
      }
      return;
    }
    if (output.drained) this.completeOutputAudio(call, outputId);
  }

  isOutputMuted(): boolean {
    return this.outputMuted;
  }

  // 【補足】出力音声の追跡をリセットし、Host に再生中/バッファ中の音声を破棄させる（割り込み・ミュート・停止時）。
  clearOutput(epoch: number): void {
    if (this.call && this.call.epoch !== epoch) return;
    this.resetOutputAudio();
    this.debug('audio.output_cleared', { epoch });
    this.sendHost({ type: 'host.clear_output', epoch });
  }

  // 【補足】デーモン停止時の破棄処理（daemon.ts の stopResources() から呼ばれる）。通話を即座に終了し、
  // Host 接続を 1001（Going Away）で閉じ、応答待ちの要求をすべて reject する。
  dispose(): void {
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
    this.rejectPendingVisualCaptures(new Error('Live Voice is shutting down.'));
    this.rejectPendingShortcut(new Error('Live Voice is shutting down.'));
    this.notifyInactive();
  }

  // 【補足】プロバイダーの準備状態。上書き値があればそれを、無ければオプションのコールバックの値を使う。
  // コールバックが例外を投げたら「設定不備」として扱う。
  private readProviderReadiness(): LiveProviderReadiness {
    if (this.providerOverride) return this.providerOverride;
    try {
      return this.options.getProviderReadiness();
    } catch {
      return {
        state: 'unavailable',
        blocker: 'provider_config',
        message: this.uiText('runtime.providerConfig'),
      };
    }
  }

  // 【補足】利用を妨げている要因を優先順に 1 つだけ返す（無ければ undefined = 利用可能）。
  // 優先順: プロバイダー → Host 未接続/非互換 → マイク権限 → カメラ権限 → ライブフィード非対応 Host →
  // アクセシビリティ権限 → 画面収録権限 → 音声入力/出力 → グローバルショートカット → Appshot。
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
    if (
      this.visualInput.source === 'camera' &&
      hello.permissions.camera !== 'granted'
    )
      return 'camera_permission';
    if (
      this.visualInput.source === 'screen' &&
      this.visualInput.mode === 'live-feed' &&
      !hello.displayCaptureV1
    )
      return 'host_version';
    if (
      this.visualInput.source === 'screen' &&
      this.visualInput.mode === 'on-demand' &&
      hello.permissions.accessibility !== 'granted'
    )
      return 'accessibility_permission';
    if (
      this.visualInput.source === 'screen' &&
      hello.permissions.screenRecording !== 'granted'
    )
      return 'screen_recording_permission';
    if (!hello.selfChecks.audioInput) return 'audio_input';
    if (!hello.selfChecks.audioOutput) return 'audio_output';
    if (!hello.selfChecks.globalShortcut) return 'global_shortcut';
    if (
      this.visualInput.source === 'screen' &&
      this.visualInput.mode === 'on-demand' &&
      !hello.selfChecks.appshot
    )
      return 'appshot';
    if (
      this.visualInput.source === 'screen' &&
      this.visualInput.mode === 'on-demand' &&
      appshot.state !== 'ready'
    )
      return 'appshot';
    return undefined;
  }

  // 【補足】阻害要因に対応するユーザー向けメッセージ。プロバイダーや Appshot が独自のメッセージを
  // 持っていればそれを優先し、それ以外は i18n キーの対応表から引く。
  // Record<K, V> は「キー K の全要素に値 V を持つオブジェクト」の型で、blocker の種類を追加して
  // 対応表に書き忘れるとコンパイルエラーになる（網羅性チェック）。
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
    if (blocker === 'appshot' && hello?.selfChecks.appshot && appshot.message) {
      return appshot.message;
    }
    const messages: Record<
      NonNullable<LiveStatus['blocker']>,
      LiveMessageKey
    > = {
      host_missing: 'runtime.hostMissing',
      host_disconnected: 'runtime.hostDisconnected',
      host_version: 'runtime.hostVersion',
      microphone_permission: 'runtime.microphonePermission',
      camera_permission: 'runtime.cameraPermission',
      accessibility_permission: 'runtime.accessibilityPermission',
      screen_recording_permission: 'runtime.screenPermission',
      audio_input: 'runtime.audioInput',
      audio_output: 'runtime.audioOutput',
      global_shortcut: 'runtime.shortcut',
      appshot: 'runtime.appshot',
      provider_config: 'runtime.providerConfig',
      provider_unreachable: 'runtime.providerUnavailable',
    };
    return this.uiText(messages[blocker]);
  }

  // 【補足】ユーザー向け文言。getUiLanguage が設定されていれば liveMessage()（キーとパラメータを埋め込んだ
  // 'qwen-live-ui:' 接頭辞付きの文字列で、Host が UI 言語に合わせて翻訳する）を、無ければ英語の文字列を返す。
  private uiText(key: LiveMessageKey): string {
    return this.options.getUiLanguage ? liveMessage(key) : liveText('en', key);
  }

  // 【補足】リースが健全か: ソケットが OPEN で、最後の pong からハートビートタイムアウト以内であること。
  private isLeaseHealthy(lease: HostLease): boolean {
    return (
      lease.socket.readyState === WebSocket.OPEN &&
      this.now() - lease.lastPongAt <= this.heartbeatTimeoutMs
    );
  }

  // 【補足】Host からのテキスト（JSON）フレームを処理する。
  // 1. RawData（Buffer / Buffer[] / ArrayBuffer のいずれか）を文字列にし、サイズ上限超過なら 1009 で切断
  // 2. parseHostMessage() で検証し、不正なら host.error を送って 1002（プロトコルエラー）で切断
  // 3. host.hello 以外は hello 受信済みでなければ切断
  // 4. type ごとの handle* メソッドに振り分ける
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
    if (message.type === 'host.visual_capture_result') {
      this.handleVisualCaptureResult(message);
      return;
    }
    if (message.type === 'host.shortcut_result') {
      this.handleShortcutResult(message);
      return;
    }
    if (message.type === 'host.playback_started') {
      this.handlePlaybackStarted(message);
      return;
    }
    if (message.type === 'host.playback_completed') {
      this.handlePlaybackCompleted(message);
      return;
    }
    if (message.type === 'host.visual_frame') {
      this.handleVisualFrame(message);
      return;
    }
    if (message.type === 'host.visual_settings') {
      this.handleVisualSettings(message);
      return;
    }
    if (message.type === 'host.memory_action') {
      void this.handleMemoryAction(lease, message);
      return;
    }
    if (message.type === 'host.language_action') {
      this.handleLanguageAction(lease, message);
      return;
    }
    if (message.type === 'host.action') this.handleAction(message);
  }

  // 【補足】Host の UI 言語変更要求を処理する。同じ requestId の再送にはキャッシュした結果を返す（冪等性）。
  // エポックが現在と異なる（通話の開始/終了をまたいだ古い要求）なら拒否する。
  // キャッシュは最大 64 件で、Map の挿入順を利用して最も古い項目から削除する（簡易 FIFO）。
  private handleLanguageAction(
    lease: HostLease,
    message: LiveHostLanguageAction,
  ): void {
    lease.languageResults ??= new Map();
    const cached = lease.languageResults.get(message.requestId);
    if (cached) {
      this.sendHost(cached);
      return;
    }
    let result: LiveLanguageResult;
    try {
      if (message.epoch !== this.nextEpoch)
        throw new Error(liveMessage('language.callChanged'));
      if (!this.options.onLanguageAction)
        throw new Error(liveMessage('language.unavailable'));
      const uiLanguageV1 = this.options.onLanguageAction(message.language);
      result = {
        type: 'host.language_result',
        requestId: message.requestId,
        ok: true,
        uiLanguageV1,
      };
    } catch (error) {
      result = {
        type: 'host.language_result',
        requestId: message.requestId,
        ok: false,
        error:
          error instanceof Error && error.message.startsWith('qwen-live-ui:')
            ? error.message
            : liveMessage('language.saveFailed'),
        ...(this.options.getUiLanguage
          ? { uiLanguageV1: this.options.getUiLanguage() }
          : {}),
      };
    }
    lease.languageResults.set(message.requestId, result);
    if (lease.languageResults.size > 64)
      lease.languageResults.delete(lease.languageResults.keys().next().value!);
    this.sendHost(result);
    this.broadcastState();
  }

  // 【補足】メモリ状態が変わったとき（MemoryService の onChange）に daemon.ts から呼ばれ、状態を再配信する。
  refreshMemoryState(): void {
    this.broadcastState();
  }

  // 【補足】サブエージェント一覧が変わったとき（LiveSession の onSubagentsChanged）に呼ばれ、
  // Host が subagentsV1 に対応していれば host.subagents で最新スナップショットを送る。
  refreshSubagentsState(): void {
    const subagentsV1 = this.options.getSubagents?.();
    if (subagentsV1 && this.host?.hello?.subagentsV1)
      this.sendHost({ type: 'host.subagents', subagentsV1 });
  }

  // 【補足】メモリ状態に「通話中はロック（locked）」を付け足して返す。
  private memoryState(): LiveMemoryState | undefined {
    const state = this.options.getMemoryState?.();
    return state ? { ...state, locked: this.call !== undefined } : undefined;
  }

  // 【補足】Host のメモリ設定操作を処理する。
  // - 同じ requestId: 結果キャッシュがあれば再送、処理中なら無視（二重実行防止）
  // - 同時処理中が 16 件以上なら「処理中」エラーを返す
  // - エポック不一致・ハンドラー無し・通話中のライブラリ選択/作成/モデル変更はエラー
  //   （通話中にメモリの参照先を変えると会話の一貫性が崩れるため【推測】）
  // - 処理後にリースが入れ替わっていたら結果を送らない
  private async handleMemoryAction(
    lease: HostLease,
    message: LiveHostMemoryAction,
  ): Promise<void> {
    lease.memoryResults ??= new Map();
    lease.memoryPending ??= new Set();
    const cached = lease.memoryResults.get(message.requestId);
    if (cached) {
      this.sendHost(cached);
      return;
    }
    if (lease.memoryPending.has(message.requestId)) return;
    if (lease.memoryPending.size >= 16) {
      this.sendHost({
        type: 'host.memory_result',
        requestId: message.requestId,
        ok: false,
        error: this.uiText('memoryUI.pending'),
      });
      return;
    }
    lease.memoryPending.add(message.requestId);
    let result: LiveMemoryResult;
    try {
      if (message.epoch !== this.nextEpoch)
        throw new Error(this.uiText('memoryUI.callChanged'));
      if (!this.options.onMemoryAction)
        throw new Error(this.uiText('memoryUI.unavailable'));
      if (
        this.call &&
        ['select', 'create', 'set_model'].includes(message.action)
      )
        throw new Error(this.uiText('memoryUI.locked'));
      await this.options.onMemoryAction(message);
      const memory = this.memoryState();
      if (!memory) throw new Error(this.uiText('memoryUI.stateUnavailable'));
      result = {
        type: 'host.memory_result',
        requestId: message.requestId,
        ok: true,
        memory,
      };
    } catch (error) {
      const memory = this.memoryState();
      result = {
        type: 'host.memory_result',
        requestId: message.requestId,
        ok: false,
        error:
          error instanceof Error
            ? error.message.slice(0, 1024)
            : this.uiText('memoryUI.updateFailed'),
        ...(memory ? { memory } : {}),
      };
    }
    lease.memoryPending.delete(message.requestId);
    if (this.host !== lease) return;
    lease.memoryResults.set(message.requestId, result);
    if (lease.memoryResults.size > 64)
      lease.memoryResults.delete(lease.memoryResults.keys().next().value!);
    this.sendHost(result);
    this.broadcastState();
  }

  // 【補足】setShortcut() の応答を処理する。requestId とショートカット文字列が一致し、成功なら確定して配信する。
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

  // 【補足】captureVisualContext() の応答を処理する。通話が変わっていないこと、要求したソースと一致すること、
  // ディスプレイ指定の有無と displayId が要求と一致すること、persistAsset 要求時に保存先パスがあることを確認し、
  // 問題なければ Promise を resolve する。デバッグログには画像そのものではなく SHA-256 の先頭 16 文字を残す。
  private handleVisualCaptureResult(
    message: LiveHostVisualCaptureResult,
  ): void {
    const pending = this.pendingVisualCaptures.get(message.requestId);
    if (!pending) return;
    const call = this.call;
    if (!call || call.epoch !== pending.epoch) {
      this.rejectPendingVisualCapture(
        message.requestId,
        new Error('The Live call changed before visual capture completed.'),
      );
      return;
    }
    this.pendingVisualCaptures.delete(message.requestId);
    clearTimeout(pending.timer);
    if (!message.success) {
      this.debug('visual.capture_failed', {
        epoch: pending.epoch,
        reason: message.error.slice(0, 256),
      });
      pending.reject(new Error(message.error));
      return;
    }
    if (message.source !== pending.source) {
      this.debug('visual.capture_failed', {
        epoch: pending.epoch,
        source: pending.source,
        reason: 'source_mismatch',
      });
      pending.reject(
        new Error('Live Host returned the wrong visual capture source.'),
      );
      return;
    }
    if (
      pending.screenDisplayId &&
      (message.source !== 'screen' ||
        message.screenScope !== 'display' ||
        !message.displayId ||
        (pending.screenDisplayId !== 'primary' &&
          message.displayId.toLowerCase() !==
            pending.screenDisplayId.toLowerCase()))
    ) {
      pending.reject(new Error(this.uiText('runtime.displayCaptureMismatch')));
      return;
    }
    if (
      !pending.screenDisplayId &&
      message.source === 'screen' &&
      message.screenScope === 'display'
    ) {
      pending.reject(new Error(this.uiText('runtime.displayCaptureMismatch')));
      return;
    }
    if (pending.persistAsset && !message.screenshotPath) {
      this.debug('visual.capture_failed', {
        epoch: pending.epoch,
        source: pending.source,
        reason: 'asset_missing',
      });
      pending.reject(
        new Error('Live Host did not persist the requested visual capture.'),
      );
      return;
    }
    this.debug('visual.capture_completed', {
      epoch: pending.epoch,
      source: message.source,
      ...(message.source === 'screen' && message.displayId
        ? { displayId: message.displayId }
        : {}),
      width: message.width,
      height: message.height,
      bytes: Buffer.byteLength(message.image, 'base64'),
      frameHash: createHash('sha256')
        .update(Buffer.from(message.image, 'base64'))
        .digest('hex')
        .slice(0, 16),
    });
    pending.resolve({
      source: message.source,
      image: message.image,
      ...(message.source === 'screen' && message.screenScope === 'display'
        ? { screenScope: 'display' as const, displayId: message.displayId }
        : {}),
      width: message.width,
      height: message.height,
      ...(message.source === 'screen'
        ? {
            appName: message.appName,
            ...(message.windowTitle
              ? { windowTitle: message.windowTitle }
              : {}),
            accessibilityText: message.accessibilityText,
            ...(message.screenshotPath
              ? { screenshotPath: message.screenshotPath }
              : {}),
          }
        : message.screenshotPath
          ? { screenshotPath: message.screenshotPath }
          : {}),
    });
  }

  // 【補足】host.hello を処理する。
  // 1. プロトコルバージョン・バンドル ID が不一致、または同じリースで別の Host インスタンスが名乗った場合は
  //    host_version として 4006 で切断
  // 2. リースに hello を記録し、hello タイマーを止めてハートビート（定期 ping）を開始
  // 3. onHostReady ハンドラーを呼ぶ（失敗は無視）
  // 4. host.welcome で、デーモンの対応機能（displayCaptureV1 / subagentsControlV1 / daemonShutdownV1 等）・
  //    エポック・視覚入力設定・ステータス・メモリ状態を返し、続けて host.state も送る
  private handleHello(lease: HostLease, hello: StandaloneHostHello): void {
    if (
      hello.protocolVersion !== LIVE_HOST_PROTOCOL_VERSION ||
      hello.bundleId !== LIVE_HOST_BUNDLE_ID ||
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
    this.debug('host.ready', {
      hostVersion: hello.hostVersion,
      protocolVersion: hello.protocolVersion,
      microphone: hello.permissions.microphone,
      camera: hello.permissions.camera,
      accessibility: hello.permissions.accessibility,
      screenRecording: hello.permissions.screenRecording,
      audioInput: hello.selfChecks.audioInput,
      audioOutput: hello.selfChecks.audioOutput,
      appshot: hello.selfChecks.appshot,
    });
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
      // 準備状態は、後の Host hello まで安全側（利用不可）のままとなる。
    }
    const status = this.getStatus();
    const memory = this.memoryState();
    this.sendHost({
      type: 'host.welcome',
      displayCaptureV1: true,
      ...(this.options.subagentsControlV1
        ? { subagentsControlV1: true as const }
        : {}),
      ...(this.host?.hello?.subagentsV1 && this.options.getSubagents
        ? { subagentsV1: this.options.getSubagents() }
        : {}),
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      daemonInstanceNonce: this.daemonInstanceNonce,
      ...(this.options.getUiLanguage
        ? { uiLanguageV1: this.options.getUiLanguage() }
        : {}),
      ...(this.options.daemonShutdownV1
        ? { daemonShutdownV1: true as const }
        : {}),
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      epoch: this.nextEpoch,
      ...(hello.capabilities?.outputAudioEndMarkerV1 === true
        ? { capabilities: { outputAudioEndMarkerV1: true as const } }
        : {}),
      visualInput: { ...this.visualInput },
      status: projectStatusForHost(status),
      ...(memory ? { memory } : {}),
    });
    this.sendState(status);
  }

  // 【補足】Host が出力音声の再生を開始した通知。通話ごと（区間がすべて完了するまで）に 1 回だけ
  // onPlaybackStarted を呼ぶ。
  private handlePlaybackStarted(message: LiveHostPlaybackStarted): void {
    const call = this.call;
    if (
      !call ||
      call.epoch !== message.epoch ||
      !this.outputAudio.has(message.outputId) ||
      this.outputMuted
    ) {
      return;
    }
    if (this.playbackStartedNotified) return;
    this.playbackStartedNotified = true;
    this.handlers.onPlaybackStarted?.({ epoch: call.epoch });
  }

  // 【補足】Host が出力区間の再生を完了した通知。終了マーカー対応の Host では、送信完了（finished）済みの
  // 区間の完了通知だけを受け付ける。送信完了と再生完了の両方が揃った区間を completeOutputAudio() で片付ける。
  private handlePlaybackCompleted(message: LiveHostPlaybackCompleted): void {
    const call = this.call;
    if (
      !call ||
      call.epoch !== message.epoch ||
      !this.outputAudio.has(message.outputId) ||
      this.outputMuted
    ) {
      return;
    }
    const output = this.outputAudio.get(message.outputId);
    if (!output) return;
    if (this.supportsOutputAudioEndMarker() && !output.finished) return;
    output.drained = true;
    if (output.finished) this.completeOutputAudio(call, message.outputId);
  }

  // 【補足】出力区間を完了させ、残りの区間が無くなったら onPlaybackCompleted を呼ぶ
  // （LiveSession はこれを「AI の発話の再生が終わった」合図として使う）。
  private completeOutputAudio(call: LiveCall, outputId: number): void {
    this.outputAudio.delete(outputId);
    if (this.writableOutputId === outputId) this.writableOutputId = undefined;
    if (this.outputAudio.size > 0) return;
    this.playbackStartedNotified = false;
    this.handlers.onPlaybackCompleted?.({ epoch: call.epoch });
  }

  private resetOutputAudio(): void {
    this.writableOutputId = undefined;
    this.outputAudio.clear();
    this.playbackStartedNotified = false;
  }

  // 【補足】ライブフィードの画像フレームを LiveSession（onInputImage）へ渡す。現在の通話・エポック・
  // ライブフィードモード・ソース・（画面なら）選択中ディスプレイと一致しないフレームは黙って捨てる。
  private handleVisualFrame(message: LiveHostVisualFrame): void {
    const call = this.call;
    if (
      !call ||
      call.epoch !== message.epoch ||
      call.state === 'stopping' ||
      this.visualInput.mode !== 'live-feed' ||
      this.visualInput.source !== message.source ||
      (message.source === 'screen' &&
        (!this.host?.hello?.displayCaptureV1 ||
          message.screenScope !== 'display' ||
          !message.displayId ||
          ((this.visualInput.screenDisplayId ?? 'primary') !== 'primary' &&
            message.displayId.toLowerCase() !==
              this.visualInput.screenDisplayId?.toLowerCase())))
    ) {
      return;
    }
    const frameHash = createHash('sha256')
      .update(Buffer.from(message.image, 'base64'))
      .digest('hex')
      .slice(0, 16);
    try {
      const accepted =
        this.handlers.onInputImage?.({
          epoch: call.epoch,
          callId: call.callId,
          source: message.source,
          image: message.image,
          ...(message.displayId ? { displayId: message.displayId } : {}),
        }) ?? false;
      this.debug('visual.frame', {
        epoch: call.epoch,
        source: message.source,
        bytes: Buffer.byteLength(message.image, 'base64'),
        frameHash,
        accepted,
      });
    } catch (error) {
      this.debug('visual.frame', {
        epoch: call.epoch,
        source: message.source,
        bytes: Buffer.byteLength(message.image, 'base64'),
        frameHash,
        accepted: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 【補足】Host の UI で視覚入力設定が変更されたときの処理。
  // 1. エポックが現在（通話中なら通話の、待機中なら次の）エポックと一致し、停止中でないことを確認
  // 2. hello に記録した権限・Appshot 状態を最新値で更新
  // 3. ディスプレイ選択が変わったら onScreenDisplayChange で永続化（失敗したら Host にエラーを返して中断）
  // 4. 設定を反映し、通話中に変更があれば応答待ちのキャプチャを取り消し、LiveSession に通知（onVisualSettings）
  private handleVisualSettings(message: LiveHostVisualSettings): void {
    const call = this.call;
    if (
      message.epoch !== (call?.epoch ?? this.nextEpoch) ||
      call?.state === 'stopping'
    ) {
      return;
    }
    const hello = this.host?.hello;
    if (hello) {
      hello.permissions.camera = message.permissions.camera;
      hello.permissions.accessibility = message.permissions.accessibility;
      hello.permissions.screenRecording = message.permissions.screenRecording;
      hello.selfChecks.appshot = message.appshot;
    }
    const changed =
      this.visualInput.source !== message.source ||
      this.visualInput.mode !== message.mode ||
      (message.screenDisplayId !== undefined &&
        (this.visualInput.screenDisplayId ?? 'primary').toLowerCase() !==
          message.screenDisplayId);
    if (
      message.screenDisplayId !== undefined &&
      (this.visualInput.screenDisplayId ?? 'primary').toLowerCase() !==
        message.screenDisplayId
    ) {
      try {
        this.options.onScreenDisplayChange?.(message.screenDisplayId);
      } catch {
        this.sendHostError(
          'invalid_message',
          this.uiText('runtime.displaySaveFailed'),
        );
        this.broadcastState();
        return;
      }
    }
    this.visualInput = {
      ...this.visualInput,
      source: message.source,
      mode: message.mode,
      ...(message.screenDisplayId !== undefined
        ? { screenDisplayId: message.screenDisplayId }
        : {}),
    };
    if (call && changed) {
      this.rejectPendingVisualCaptures(
        new Error('The visual settings changed before capture completed.'),
        call.epoch,
      );
    }
    this.debug('visual.settings', {
      epoch: message.epoch,
      source: message.source,
      mode: message.mode,
      screenDisplayId: this.visualInput.screenDisplayId ?? 'primary',
    });
    if (call && changed) {
      this.handlers.onVisualSettings?.({
        epoch: call.epoch,
        callId: call.callId,
        visualInput: { ...this.visualInput },
      });
    }
    this.broadcastState();
  }

  // 【補足】Host のユーザー操作を処理する。エポックが指定されていて現在と異なれば stale_epoch エラー
  // （例: 古い通話の画面に対する操作）。toggle は通話中なら停止、そうでなければ前回の続きで開始する。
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

  // 【補足】Host 操作による通話開始。無効化中は無視し、利用不可ならその理由をステータスとして Host に返す。
  private startFromHost(mode: 'resume' | 'new'): void {
    if (this.deactivating) return;
    try {
      this.start(mode);
    } catch (error) {
      if (error instanceof LiveUnavailableError) {
        this.debug('call.start_blocked', {
          mode,
          ...(error.status.blocker ? { blocker: error.status.blocker } : {}),
          ...(error.status.message ? { message: error.status.message } : {}),
        });
        this.sendState(error.status);
        return;
      }
      this.debug('call.start_failed', {
        mode,
        message: error instanceof Error ? error.message : String(error),
      });
      this.sendState({
        ...this.getStatus(),
        state: 'error',
        message: this.uiText('runtime.startFailed'),
      });
    }
  }

  // 【補足】Host からのマイク音声（バイナリフレーム）を処理する。
  // フレーム形式: [エポック 8 バイト（ビッグエンディアン uint64）][PCM16 データ]
  // サイズ不正や安全な整数を超えるエポックは 1009 で切断。現在の通話と異なるエポック・停止中・
  // 入力ミュート中のフレームは黙って捨てる。LiveSession（onInputAudio）が受理しなければ通話を失敗させる。
  // subarray は元バッファを共有するビューなので、Buffer.from でコピーしてから渡している。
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
        this.failCall(call.epoch, this.uiText('runtime.audioDropped'));
      }
    } catch {
      this.failCall(call.epoch, this.uiText('runtime.audioInputFailed'));
    }
  }

  // 【補足】定期的に呼ばれ、最後の pong からタイムアウト時間を超えていれば 4008 で切断、そうでなければ
  // 新しい pingId で host.ping を送る（pong は handleTextFrame で lastPongAt を更新する）。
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

  // 【補足】通話を即座に終了する（dispose() から呼ばれる）。停止ハンドラーの完了を待たず、
  // 状態を片付けてエポックを進めた後に onStop を投げっぱなしで呼ぶ。
  private finishCall(call: LiveCall): void {
    if (this.call !== call) return;
    this.pendingStartMode = undefined;
    call.state = 'stopping';
    this.sendState(this.buildStatus(false));
    this.clearOutput(call.epoch);
    this.call = undefined;
    this.notifyInactive();
    this.rejectPendingVisualCaptures(
      new Error('The Live call ended before visual capture completed.'),
      call.epoch,
    );
    ++this.nextEpoch;
    try {
      void Promise.resolve(
        this.handlers.onStop?.({ epoch: call.epoch, callId: call.callId }),
      ).catch(() => {});
    } catch {
      // The call is already stopped. Handler failures cannot restore it.
      // 通話は既に停止済み。ハンドラーが失敗しても通話を元に戻すことはできない。
    }
    this.broadcastState();
  }

  // 【補足】通常の停止手順の開始。状態を 'stopping' にして配信し、出力音声を破棄してから onStop を呼ぶ。
  // 戻り値が Promise でなければ（'then' を持たなければ）即座に、Promise なら完了後に
  // finishStoppingCall()（成功）か failStoppingCall()（失敗）へ進む。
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
      this.failStoppingCall(call, this.uiText('runtime.stopFailed'));
      return;
    }
    if (!result || !('then' in result)) {
      this.finishStoppingCall(call, result);
      return;
    }
    void Promise.resolve(result).then(
      (outcome) => this.finishStoppingCall(call, outcome),
      () => this.failStoppingCall(call, this.uiText('runtime.stopFailed')),
    );
  }

  // 【補足】停止の完了処理。{ error } が返っていれば失敗扱い。成功なら通話を消してエポックを進め、
  // 予約された新規開始（pendingStartMode）があり利用可能なら、続けて新しい通話を開始する。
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
    this.resetOutputAudio();
    this.notifyInactive();
    this.rejectPendingVisualCaptures(
      new Error('The Live call ended before visual capture completed.'),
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

  // 【補足】停止処理が失敗した場合も通話は終了させ、エラーメッセージを lastCallError に残す。
  private failStoppingCall(call: LiveCall, message: string): void {
    if (this.call !== call || call.state !== 'stopping') return;
    this.pendingStartMode = undefined;
    this.call = undefined;
    this.resetOutputAudio();
    this.notifyInactive();
    this.rejectPendingVisualCaptures(new Error(message), call.epoch);
    this.lastCallError = message;
    ++this.nextEpoch;
    this.broadcastState();
  }

  // 【補足】権限喪失や Host 切断などで利用不可になったときに通話を停止する（新規開始の予約も取り消す）。
  private stopForReadinessLoss(): void {
    const call = this.call;
    if (!call) return;
    this.pendingStartMode = undefined;
    this.beginCallStop(call);
  }

  private disconnectHost(lease: HostLease, code: number, reason: string): void {
    if (lease.socket.readyState === WebSocket.OPEN) {
      lease.socket.close(code, reason);
    }
    this.detachHost(lease, 'host_disconnected');
  }

  // 【補足】リースを切り離す: タイマーを止め、失敗理由を記録し、応答待ちのキャプチャ・ショートカット要求を
  // reject し、通話中なら停止する。既に別のリースに替わっていれば何もしない。
  private detachHost(
    lease: HostLease,
    failure: 'host_disconnected' | 'host_version',
  ): void {
    if (this.host !== lease) return;
    this.host = undefined;
    this.clearLeaseTimers(lease);
    this.lastHostFailure = failure;
    this.rejectPendingVisualCaptures(new Error('Qwen Live Host disconnected.'));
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

  private rejectPendingVisualCapture(requestId: string, error: Error): void {
    const pending = this.pendingVisualCaptures.get(requestId);
    if (!pending) return;
    this.pendingVisualCaptures.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private rejectPendingVisualCaptures(error: Error, epoch?: number): void {
    for (const [requestId, pending] of this.pendingVisualCaptures) {
      if (epoch !== undefined && pending.epoch !== epoch) continue;
      this.rejectPendingVisualCapture(requestId, error);
    }
  }

  private clearLeaseTimers(lease: HostLease): void {
    clearTimeout(lease.helloTimer);
    if (lease.heartbeatTimer) clearInterval(lease.heartbeatTimer);
  }

  private broadcastState(): void {
    this.sendState(this.getStatus());
  }

  // 【補足】host.state メッセージで現在の状態（エポック・UI 言語・視覚入力・ステータス・メモリ・
  // サブエージェント）を Host に送る。broadcastState() は最新ステータスを計算してからこれを呼ぶ。
  private sendState(status: LiveStatus): void {
    const memory = this.memoryState();
    this.sendHost({
      type: 'host.state',
      ...(this.host?.hello?.subagentsV1 && this.options.getSubagents
        ? { subagentsV1: this.options.getSubagents() }
        : {}),
      epoch: this.nextEpoch,
      ...(this.options.getUiLanguage
        ? { uiLanguageV1: this.options.getUiLanguage() }
        : {}),
      visualInput: { ...this.visualInput },
      status: projectStatusForHost(status),
      ...(memory ? { memory } : {}),
    });
  }

  // 【補足】Extract<Union, 条件> はユニオン型から条件に合う型だけを取り出す型演算。ここでは
  // host.error メッセージの code プロパティの型（許可されたエラーコード）を得ている。
  private sendHostError(
    code: Extract<LiveDaemonMessage, { type: 'host.error' }>['code'],
    message: string,
  ): void {
    this.sendHost({ type: 'host.error', code, message });
  }

  // 【補足】Host に JSON メッセージを送る。未接続なら false。送信バッファが 1MiB を超えて滞留している
  // （Host がメッセージを消費していない）場合は、メモリを使い続けないよう 4008 で切断する（背圧制御）。
  private sendHost(message: StandaloneDaemonMessage): boolean {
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

  // 【補足】出力区間 ID を採番する（1 から始まり、安全な整数の上限に達したら巻き戻す）。
  private allocateOutputId(): number {
    if (this.nextOutputId >= Number.MAX_SAFE_INTEGER) {
      this.nextOutputId = 0;
    }
    this.nextOutputId += 1;
    return this.nextOutputId;
  }

  private supportsOutputAudioEndMarker(): boolean {
    return this.host?.hello?.capabilities?.outputAudioEndMarkerV1 === true;
  }

  private debug(event: string, details: Record<string, unknown>): void {
    this.logger.debug(`${event} ${JSON.stringify(details)}`);
  }

  // 【補足】通話が無くなったら、deactivate() などで待っている Promise をすべて解決する。
  private notifyInactive(): void {
    if (this.call) return;
    for (const resolve of this.inactiveWaiters) resolve();
    this.inactiveWaiters.clear();
  }
}
