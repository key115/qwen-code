// 【補足】このファイルの役割: Qwen Live Host（macOS 専用の Electron アプリ）のメインプロセスの
// エントリポイント。esbuild で dist/main.cjs にバンドルされ、package.json の "main" として起動される。
// Live Host は qwen serve（デーモン、packages/cli/src/serve/live/ 配下）と WebSocket で接続し、
// 音声通話型の「Live Voice」機能のネイティブ側を担う:
//   - 画面右下に浮かぶ透明なオーバーレイウィンドウ（球体 orb UI、src/renderer）の生成・配置・復旧
//   - マイク音声の取得とデーモンへの送信、デーモンからの応答音声の再生（実処理はレンダラーの preload 側）
//   - 画面キャプチャ（appshot / ディスプレイ）・カメラ映像の取得と送信（Live への映像入力）
//   - macOS の権限（マイク・カメラ・アクセシビリティ・画面収録）の確認と要求
//   - グローバルショートカット（既定 Command+E）による通話開始／停止、メニューバー（Tray）メニュー
//   - サブエージェント窓（subagents-windows.ts）、テーマ・言語・ウィンドウ位置の保存
// デーモンとの通信は daemon-connection.ts の LiveDaemonConnection、レンダラーとの通信は ipcMain
// （'live:*' チャネル）で行う。デーモン側は packages/cli/src/serve/live/live-host-coordinator.ts が受ける。
//
// 重要な概念:
//   - epoch: デーモンが採番する通話世代番号。新しい通話・状態変化で進み、古い epoch の音声・映像・
//     受領通知は破棄される（遅延到着したデータが新しい通話に混ざるのを防ぐ）。
//   - nativeServicesActive: デーモン接続が 'ready' の間だけ true。false の間はマイク等を一切使わない。
//   - フェイルクローズ: 権限喪失や送信失敗を検知したら、まず通話・キャプチャを止めてから再チェックする。
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  isLiveLanguage,
  liveMessage,
  liveText,
  type LiveLanguage,
  type LiveMessageKey,
} from '@qwen-code/qwen-live/i18n';
import { readHostLanguage, saveHostLanguage } from './language-store.ts';
import { readHostTheme, saveHostTheme } from './theme-store.ts';
import {
  isLiveTheme,
  type LiveTheme,
  type ResolvedTheme,
} from '../shared/theme.ts';
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  systemPreferences,
  Tray,
} from 'electron';
import { AppshotReadinessMonitor } from './appshot-readiness.ts';
import { AppshotCaptureService } from './appshot-capture.ts';
import { StartupInteraction } from './startup-interaction.ts';
import { SubagentsWindows } from './subagents-windows.ts';
import {
  OVERLAY_GEOMETRY,
  type OverlayLayout,
} from '../shared/overlay-geometry.ts';
import {
  LiveDaemonConnection,
  type ConnectionSnapshot,
} from './daemon-connection.ts';
import { LiveGlobalShortcut } from './global-shortcut.ts';
import {
  isValidInputAudioFrame,
  isValidInputImageFrame,
  isValidCameraSnapshotAsset,
  fitRealtimeVisualDimensions,
  isScreenDisplayId,
  parseMemoryAction,
  MAX_INPUT_IMAGE_FRAME_BYTES,
  type HostAction,
  type HostSelfChecks,
  type LiveStatus,
  type PermissionState,
  type VisualInput,
  type VisualMode,
  type VisualSource,
} from '../shared/protocol.ts';
import { isLiveHostDiagnosticsEnabled } from '../shared/diagnostics.ts';
import type {
  HostPublicPermissions,
  HostPublicState,
  ScreenDisplay,
} from '../shared/host-api.ts';
import type {
  CameraSnapshot,
  CameraSnapshotOptions,
} from '../preload/camera-engine.ts';
import {
  clampOverlayPosition,
  isOverlayPosition,
  overlayPosition,
  type OverlayPosition,
  type DisplayWorkArea,
} from './overlay-position.ts';
import {
  readOverlayPosition,
  saveOverlayPosition,
} from './overlay-position-store.ts';
import {
  shouldActivateNativeServices,
  shouldDeactivateNativeServices,
} from './native-service-policy.ts';
import {
  isRecoverableOverlayLoadFailure,
  OverlayRecoveryController,
  type OverlayFailureReason,
} from './overlay-recovery.ts';
import {
  canChangeLiveVisualInput,
  canToggleLive,
  isActiveLiveCall,
  projectLiveStatusForCapture,
  shouldCaptureLiveAudio,
  shouldCaptureLiveVisual,
  shouldRequestVisualSourceChange,
  shouldShowCameraPreview,
  shouldStopLiveOnToggle,
} from './live-state-policy.ts';

// 【補足】macOS 以外では即終了する（ネイティブアドオンや systemPreferences が macOS 前提のため）。
if (process.platform !== 'darwin') {
  app.exit(1);
}

// 【補足】多重起動防止。既に別インスタンスが動いていればこのプロセスは終了し、既存側には
// 'second-instance' イベントが届く（ファイル末尾付近で showOverlay を呼ぶ）。
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// 【補足】Chromium の自動再生制限を解除する。ユーザーのクリック等が無くても、レンダラーが
// デーモンからの応答音声を再生できるようにするため。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName('Qwen Live Host');

// 【補足】以下はメインプロセス全体で共有するモジュールスコープの可変状態（Java でいう static フィールド群）。
// - overlay / overlayReady / rendererEventsEnabled: オーバーレイウィンドウと、そのレンダラーが
//   読み込み完了してコマンド送信・イベント受信を受け付けてよいか
// - daemon / appshotReadiness / shortcut / overlayRecovery / appshotCapture: app.whenReady() で生成される
//   サービス群（`let x: T;` と初期化なしで宣言し、後で代入している）
// - quitting / quitApproved / quitOperation / quitState: 終了処理の状態（デーモンの承認を得てから終了する）
// - nativeServicesActive / nativeServiceGeneration: ネイティブ機能の有効状態と世代番号（非同期の権限要求の
//   完了時に、その間に無効化→再有効化されていないかを判定する）
// - audioTransportFailed: 音声送信の失敗フラグ（立っている間は録音を止め、自己診断のやり直しを待つ）
// - readinessReconnect*: 準備状態が変わったときにデーモンへ再接続（readiness 再送）するためのデバウンス
let overlay: BrowserWindow | undefined;
let overlayReady = false;
let rendererEventsEnabled = false;
let tray: Tray | undefined;
let subagents: SubagentsWindows | undefined;
let daemon: LiveDaemonConnection;
let appshotReadiness: AppshotReadinessMonitor;
let shortcut: LiveGlobalShortcut;
let overlayRecovery: OverlayRecoveryController;
let appshotCapture: AppshotCaptureService;
let quitting = false;
let quitApproved = false;
let quitOperation: Promise<void> | undefined;
let quitState: HostPublicState['quitState'];
let nativeServicesActive = false;
let nativeServiceGeneration = 0;
let audioTransportFailed = false;
let readinessReconnectTimer: NodeJS.Timeout | undefined;
let readinessReconnectReason: 'readiness' | 'visual' | undefined;
let mediaPermissionTimer: NodeJS.Timeout | undefined;
let settingsOpen = false;
let language: LiveLanguage = 'en';
let theme: LiveTheme = 'system';

// 【補足】'system' テーマを含めて、実際に適用されている外観（dark / light）を OS から得る。
function resolvedTheme(): ResolvedTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}
// 【補足】オーバーレイ配置関連の状態:
// - overlayLayout: レンダラーが表示中のレイアウト（'setup' / 'orb' / 'orb-preview'）。可視矩形が変わる
// - desiredOverlayPosition / hasCustomOverlayPosition: ユーザーが希望する位置と、それがドラッグ等で
//   明示指定されたものか（false なら画面右下の既定位置に追従）
// - overlayOffset: 要求した座標と OS が実際に置いた座標の差。macOS がウィンドウ位置を補正した分を
//   レンダラーに伝え、描画位置をずらして見た目の位置を合わせる
// - pointerInteractive / pointerOverInteractive: 透明ウィンドウのマウス透過を切り替えるための状態
// - overlayDrag: ドラッグ開始時のポインタ座標とウィンドウ原点（ドラッグ中のみ値を持つ）
let overlayLayout: OverlayLayout = 'setup';
let desiredOverlayPosition: OverlayPosition | undefined;
let hasCustomOverlayPosition = false;
let overlayOffset: OverlayPosition = { x: 0, y: 0 };
let pointerInteractive = false;
let pointerOverInteractive = false;
let overlayDrag:
  | { pointer: OverlayPosition; origin: OverlayPosition }
  | undefined;
const OVERLAY_WIDTH = OVERLAY_GEOMETRY.canvas.width;
const OVERLAY_HEIGHT = OVERLAY_GEOMETRY.canvas.height;
const startupInteraction = new StartupInteraction();
// 【補足】音声・映像まわりの状態:
// - captureReadyEpoch: レンダラーのマイク録音が準備完了したと報告された epoch（UI の 'listening' 表示条件）
// - liveStartPending: 開始（toggle / new）要求を送ったが、まだデーモンから idle 以外の状態が返っていない
// - visualInput: デーモンから受け取った映像入力設定（ソース・モード・解像度・fps 等）
// - screenDisplays / screenDisplaysError: 設定パネル用のディスプレイ一覧
// - visualReady / visualError / visualCallId: 映像入力の準備状態と、どの通話向けにキャプチャ中か
// - screenFeed*: 画面のライブフィード（一定間隔の連続キャプチャ）のタイマー・多重実行防止・世代番号
// - visualGeneration: 映像設定やディスプレイ構成が変わるたびに進める世代番号（古いキャプチャ結果の破棄用）
// - pendingVisualSourceChange: 権限付与待ちなどで保留中の映像ソース切替要求
let captureReadyEpoch: number | undefined;
let liveStartPending = false;
let visualInput: VisualInput | undefined;
let screenDisplays: ScreenDisplay[] = [];
let screenDisplaysError: string | undefined;
let visualReady = false;
let visualError: string | undefined;
let visualCallId: string | undefined;
let screenFeedTimer: NodeJS.Timeout | undefined;
let screenFeedInFlight = false;
let screenFeedGeneration = 0;
let screenFeedKey: string | undefined;
let visualGeneration = 0;
let visualSourceChangeGeneration = 0;
let pendingVisualSourceChange:
  | {
      source: VisualSource;
      generation: number;
      callId?: string;
      epoch: number;
      sent: boolean;
    }
  | undefined;
// 【補足】定数:
// - READINESS_RECONNECT_DEBOUNCE_MS: 権限・自己診断の変化が落ち着くまで待ってから再接続する時間
// - VISUAL_SNAPSHOT_TIMEOUT_MS: カメラ静止画 1 枚の取得タイムアウト
// - SCREEN_LIVE_JPEG_ATTEMPTS: ライブフィード用 JPEG エンコードの試行列。サイズ上限
//   （MAX_INPUT_IMAGE_FRAME_BYTES）に収まるまで、画質→縮小率の順に段階的に落としていく
// - SCREEN_SNAPSHOT_JPEG_QUALITIES: オンデマンドのスナップショット用。縮小はせず画質だけ落とす
// `as const` は配列を読み取り専用のリテラル型として固定する（Java の不変リスト＋値の型固定に近い）。
const READINESS_RECONNECT_DEBOUNCE_MS = 2_500;
const VISUAL_SNAPSHOT_TIMEOUT_MS = 10_000;
const SCREEN_LIVE_JPEG_ATTEMPTS = [
  { scale: 1, quality: 65 },
  { scale: 1, quality: 45 },
  { scale: 1, quality: 30 },
  { scale: 0.75, quality: 55 },
  { scale: 0.75, quality: 35 },
  { scale: 0.5, quality: 50 },
  { scale: 0.5, quality: 30 },
] as const;
const SCREEN_SNAPSHOT_JPEG_QUALITIES = [80, 65, 50, 35, 20, 10] as const;
const diagnosticsEnabled = isLiveHostDiagnosticsEnabled(
  process.argv,
  process.env,
);

// 【補足】macOS 権限の状態と、ホスト自己診断（selfChecks）の結果。
// selfChecks はレンダラーの音声入出力チェック、グローバルショートカット登録、appshot（画面取得）の
// 可否で、すべて揃うと「ホスト準備完了」になる（hostReadinessBlocker() 参照）。
// これらは getReadiness コールバック経由でデーモンにも報告される。
const permissions: HostPublicPermissions = {
  microphone: 'not_determined',
  accessibility: 'not_determined',
  screenRecording: 'not_determined',
  camera: 'not_determined',
};
const selfChecks: HostSelfChecks = {
  audioInput: false,
  audioOutput: false,
  globalShortcut: false,
  appshot: false,
};
// 【補足】カメラ静止画の取得要求キュー（requestId → 待機情報）。カメラはレンダラー側で動いているため、
// メインプロセスは 'live:camera:capture-once' を送り、'live:camera:snapshot-result' で結果を受け取る。
// 同時に送信する要求は 1 件だけ（sent=true のものがある間は次を送らない）。resolve/reject は
// new Promise の解決関数で、IPC 応答が来たときに呼び出して呼び出し元の await を再開させる。
const pendingCameraSnapshots = new Map<
  string,
  {
    epoch: number;
    timer?: NodeJS.Timeout;
    sent: boolean;
    options: CameraSnapshotOptions;
    resolve: (frame: CameraSnapshot) => void;
    reject: (error: Error) => void;
  }
>();
// 【補足】connection: デーモン接続の最新スナップショット（フェーズ・機能フラグ・映像設定など）。
// live: デーモンから受け取った Live 通話状態。未接続時の初期値は「利用不可（host_disconnected）」。
let connection: ConnectionSnapshot = { phase: 'disconnected' };
let live: LiveStatus = {
  v: 1,
  available: false,
  state: 'unavailable',
  shortcut: 'Command+E',
  blocker: 'host_disconnected',
};

// 【補足】診断ログを JSON Lines 形式で標準エラー出力に書く。診断モード（起動引数や環境変数で有効化、
// shared/diagnostics.ts の isLiveHostDiagnosticsEnabled）のときだけ出力する。
function writeLiveDiagnostic(
  event: string,
  details: Readonly<Record<string, unknown>> = {},
): void {
  if (!diagnosticsEnabled) return;
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      source: 'live-host',
      event,
      ...details,
    })}\n`,
  );
}

// 【補足】診断用の音声ダンプ。環境変数 QWEN_LIVE_DIAGNOSTICS=1 かつ QWEN_LIVE_DIAGNOSTICS_DIR が
// 指定されたときだけ、送受信した PCM 音声を .pcm ファイルに書き出し、バイト数と SHA-256 を記録する
// （音声の欠落・重複などの不具合調査用）。'host-output' はデーモンからの再生音声、'host-input' はマイク入力。
interface HostAudioCapture {
  source: 'host-output' | 'host-input';
  epoch: number;
  path: string;
  stream: ReturnType<typeof createWriteStream>;
  hash: ReturnType<typeof createHash>;
  bytes: number;
}

let hostAudioCapture: HostAudioCapture | undefined;
let hostInputCapture: HostAudioCapture | undefined;

function openHostAudioCapture(
  source: HostAudioCapture['source'],
  epoch: number,
): HostAudioCapture | undefined {
  const directory = process.env['QWEN_LIVE_DIAGNOSTICS_DIR'];
  if (process.env['QWEN_LIVE_DIAGNOSTICS'] !== '1' || !directory?.trim()) {
    return undefined;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${source}-${Date.now()}-epoch-${epoch}.pcm`);
    const stream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    stream.on('error', () => undefined);
    const capture = {
      source,
      epoch,
      path,
      stream,
      hash: createHash('sha256'),
      bytes: 0,
    };
    writeLiveDiagnostic('host_audio_capture_opened', {
      captureSource: source,
      path,
      epoch,
    });
    return capture;
  } catch {
    return undefined;
  }
}

function appendAudioCapture(
  capture: HostAudioCapture,
  audio: Uint8Array,
): void {
  capture.bytes += audio.byteLength;
  capture.hash.update(audio);
  capture.stream.write(Buffer.from(audio));
}

function closeAudioCapture(
  capture: HostAudioCapture | undefined,
  reason: string,
): void {
  if (!capture) return;
  capture.stream.end();
  writeLiveDiagnostic('host_audio_capture_closed', {
    captureSource: capture.source,
    path: capture.path,
    bytes: capture.bytes,
    sha256: capture.hash.digest('hex'),
    reason,
  });
}

function appendHostAudio(audio: Uint8Array, epoch: number): void {
  if (!hostAudioCapture) {
    hostAudioCapture = openHostAudioCapture('host-output', epoch);
  }
  if (hostAudioCapture) appendAudioCapture(hostAudioCapture, audio);
}

function closeHostAudioCapture(reason: string): void {
  const capture = hostAudioCapture;
  hostAudioCapture = undefined;
  closeAudioCapture(capture, reason);
}

// 【補足】入力音声は epoch（通話世代）ごとに別ファイルにする。epoch が変わったら前のファイルを閉じて開き直す。
function appendHostInputAudio(audio: Uint8Array, epoch: number): void {
  if (hostInputCapture?.epoch !== epoch) {
    closeAudioCapture(hostInputCapture, 'epoch_changed');
    hostInputCapture = openHostAudioCapture('host-input', epoch);
  }
  if (hostInputCapture) appendAudioCapture(hostInputCapture, audio);
}

function closeHostInputCapture(reason: string): void {
  const capture = hostInputCapture;
  hostInputCapture = undefined;
  closeAudioCapture(capture, reason);
}

// 【補足】ホストが Live 通話を始められない理由（ブロッカー）を 1 つ返す。無ければ undefined。
// チェック順: マイク権限 → 映像ソース別の権限（カメラならカメラ権限、画面ならアクセシビリティ
// （live-feed モードでは不要）と画面収録）→ 音声入出力の自己診断 → ショートカット → appshot。
// 返した文字列は LiveStatus.blocker としてレンダラーのセットアップ画面に表示される。
function hostReadinessBlocker(): string | undefined {
  if (permissions.microphone !== 'granted') return 'microphone_permission';
  if (visualInput?.source === 'camera') {
    if (permissions.camera !== 'granted') return 'camera_permission';
  } else {
    if (
      visualInput?.mode !== 'live-feed' &&
      permissions.accessibility !== 'granted'
    )
      return 'accessibility_permission';
    if (permissions.screenRecording !== 'granted')
      return 'screen_recording_permission';
  }
  if (!selfChecks.audioInput) return 'audio_input';
  if (!selfChecks.audioOutput) return 'audio_output';
  if (!selfChecks.globalShortcut) return 'global_shortcut';
  if (
    visualInput?.source !== 'camera' &&
    visualInput?.mode !== 'live-feed' &&
    !selfChecks.appshot
  )
    return 'appshot';
  return undefined;
}

function isHostReady(): boolean {
  return nativeServicesActive && hostReadinessBlocker() === undefined;
}

// 【補足】UI・トレイに見せる「実効」状態。デーモンが利用可能と言っていてもホスト側にブロッカーが
// あれば利用不可に上書きし、さらに録音準備前の 'listening' を 'starting' に補正する
// （live-state-policy.ts の projectLiveStatusForCapture）。`daemon?.getEpoch()` は daemon 生成前の
// 呼び出しに備えたオプショナルチェーン。
function effectiveLiveStatus(): LiveStatus {
  const blocker = hostReadinessBlocker();
  if (live.available && blocker) {
    return { ...live, available: false, state: 'unavailable', blocker };
  }
  return projectLiveStatusForCapture(
    live,
    captureReadyEpoch === daemon?.getEpoch(),
  );
}

// 【補足】macOS のメディア権限（TCC）の状態を、ホスト共通の 3 値（granted / denied / not_determined）に変換する。
function microphonePermission(): PermissionState {
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return 'granted';
  if (status === 'denied' || status === 'restricted') return 'denied';
  return 'not_determined';
}

function cameraPermission(): PermissionState {
  const status = systemPreferences.getMediaAccessStatus('camera');
  if (status === 'granted') return 'granted';
  if (status === 'denied' || status === 'restricted') return 'denied';
  return 'not_determined';
}

// 【補足】指定の映像ソースが使える状態か。カメラはカメラ権限のみ。画面は画面収録権限に加えて、
// on-demand モード（前面アプリのスナップショット）ならアクセシビリティ権限と appshot 自己診断も必要。
function visualSourceReady(
  source: VisualSource,
  mode = visualInput?.mode,
): boolean {
  return source === 'camera'
    ? permissions.camera === 'granted'
    : permissions.screenRecording === 'granted' &&
        (mode === 'live-feed' ||
          (permissions.accessibility === 'granted' && selfChecks.appshot));
}

// 【補足】ネイティブアドオン経由でディスプレイ一覧を取り直す（設定パネル表示時やディスプレイ構成変更時）。
function refreshScreenDisplays(): void {
  try {
    screenDisplays = appshotCapture.listDisplays();
    screenDisplaysError = undefined;
  } catch {
    screenDisplays = [];
    screenDisplaysError = liveMessage('host.error.displayList');
  }
}

// 【補足】保留中の映像ソース切替を、条件が整っていればデーモンへ送信する。戻り値は「送信済みか」。
//   1. 保留が古い（世代・通話 ID・epoch が変わった、接続が切れた、変更不可状態）なら破棄して false
//   2. 対象ソースの権限がまだ揃っていなければ保留のまま false（権限監視から再度呼ばれる）
//   3. 既に送信済みなら true、未送信なら sendVisualSettings() で送って sent=true にする
// 送信できたら、映像権限変化による再接続予約（reason 'visual'）は不要になるので取り消す。
// 呼び出し元: 'live:set-visual-source' IPC、beginMediaPermissionMonitor()、AppshotReadinessMonitor のコールバック。
function applyPendingVisualSourceChange(): boolean {
  const pending = pendingVisualSourceChange;
  if (!pending) return false;
  if (
    pending.generation !== visualSourceChangeGeneration ||
    connection.phase !== 'ready' ||
    live.callId !== pending.callId ||
    daemon.getEpoch() !== pending.epoch ||
    !visualInput ||
    !canChangeLiveVisualInput(live, visualInput, true)
  ) {
    pendingVisualSourceChange = undefined;
    return false;
  }
  if (!visualSourceReady(pending.source)) return false;
  if (pending.sent) return true;
  if (!daemon.sendVisualSettings({ source: pending.source }, pending.epoch)) {
    return false;
  }
  writeLiveDiagnostic('visual_source_changed', {
    epoch: pending.epoch,
    source: pending.source,
  });
  pending.sent = true;
  cancelReadinessReconnect();
  return true;
}

// 【補足】オーバーレイのレンダラーへ渡す公開状態（shared/host-api.ts の HostPublicState）を組み立てる。
// 'live:get-state' IPC の応答と、publishState() の 'live:state' 送信で使われる。
// オブジェクトは都度コピー（{ ...permissions } 等）して、レンダラー送信後に内部状態が変わっても影響しないようにする。
function publicState(): HostPublicState {
  return {
    theme,
    resolvedTheme: resolvedTheme(),
    language,
    connection: connection.phase,
    canOpenConfig:
      connection.phase === 'ready' &&
      !quitState &&
      Boolean(daemon.getConfigFilePath()),
    ...(quitState ? { quitState } : {}),
    overlayOffset: { ...overlayOffset },
    ...(connection.error ? { connectionError: connection.error } : {}),
    ...(visualInput ? { visualInput: { ...visualInput } } : {}),
    screenDisplays,
    canSelectScreenDisplay: connection.displayCaptureV1 === true,
    ...(screenDisplaysError ? { screenDisplaysError } : {}),
    ...(connection.visualSettingsError
      ? { visualSettingsError: connection.visualSettingsError }
      : {}),
    ...(connection.memory ? { memory: connection.memory } : {}),
    ...(connection.subagentsV1 ? { subagentsV1: connection.subagentsV1 } : {}),
    live: effectiveLiveStatus(),
    permissions: { ...permissions },
    selfChecks: { ...selfChecks },
    visualReady,
    ...(visualError ? { visualError } : {}),
  };
}

// 【補足】映像入力設定が実質的に同じかを比較する（screenDisplayId 未指定は 'primary' とみなす）。
// 変わっていればローカルの映像キャプチャを止めて新設定でやり直す（onSnapshot で使用）。
function sameVisualInput(
  left: VisualInput | undefined,
  right: VisualInput | undefined,
): boolean {
  return (
    left?.source === right?.source &&
    (left?.screenDisplayId ?? 'primary') ===
      (right?.screenDisplayId ?? 'primary') &&
    left?.mode === right?.mode &&
    left?.fps === right?.fps &&
    left?.cameraWidth === right?.cameraWidth &&
    left?.cameraHeight === right?.cameraHeight &&
    left?.liveWidth === right?.liveWidth &&
    left?.liveHeight === right?.liveHeight &&
    left?.snapshotWidth === right?.snapshotWidth &&
    left?.snapshotHeight === right?.snapshotHeight
  );
}

// 【補足】状態変化を各所へ反映する中心的な関数。サブエージェント窓の更新、オーバーレイへの
// 'live:state' 送信（失敗したらレンダラーが壊れたとみなし overlayReady=false）、トレイメニュー再構築、
// 起動時自動開始の判定を順に行う。状態を変えた処理の最後でほぼ必ず呼ばれる。
function publishState(): void {
  subagents?.setTheme(theme, resolvedTheme());
  subagents?.update(
    language,
    connection.phase === 'ready',
    connection.subagentsV1,
    connection.instanceId,
    connection.subagentsControlV1 === true,
  );
  if (
    overlayReady &&
    overlay &&
    !overlay.isDestroyed() &&
    !overlay.webContents.isDestroyed()
  ) {
    try {
      overlay.webContents.send('live:state', publicState());
    } catch {
      overlayReady = false;
    }
  }
  rebuildTrayMenu();
  maybeStartStartupInteraction();
}

// 【補足】起動直後、すべての準備が整った最初のタイミングで一度だけ自動的に通話を開始する
// （startup-interaction.ts）。connection.status があればそれを優先して判定に使う。
function maybeStartStartupInteraction(): void {
  if (
    startupInteraction.shouldStart({
      connectionReady: connection.phase === 'ready',
      rendererReady: overlayReady && rendererEventsEnabled,
      hostReady:
        isHostReady() && !audioTransportFailed && quitState === undefined,
      startPending: liveStartPending,
      live: connection.status ?? live,
    })
  )
    toggleLive();
}

// 【補足】フォーカスを奪わずに（showInactive）オーバーレイを表示する。表示時に macOS が位置を
// 動かした場合は、元の論理位置（ウィンドウ座標＋overlayOffset）に戻すよう再配置する。
function showOverlay(): void {
  if (!overlay || overlay.isDestroyed()) return;
  const before = overlay.getBounds();
  const logical = {
    x: before.x + overlayOffset.x,
    y: before.y + overlayOffset.y,
  };
  overlay.showInactive();
  const after = overlay.getBounds();
  if (before.x !== after.x || before.y !== after.y)
    positionOverlay(logical, 'window-shown');
}

function persistOverlayPosition(): void {
  if (!desiredOverlayPosition) return;
  try {
    saveOverlayPosition(
      join(app.getPath('userData'), 'overlay-position.json'),
      desiredOverlayPosition,
    );
  } catch (error) {
    writeLiveDiagnostic('overlay_position_save_failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
  }
}

// 【補足】Electron の screen イベント（ディスプレイ追加・削除・メトリクス変更）のハンドラ。
// メトリクス変更のうち、位置・作業領域・倍率・回転などジオメトリに関わるものだけ再配置する。
function handleDisplayChange(
  reason: 'display-added' | 'display-removed' | 'display-metrics-changed',
  display: Electron.Display,
  changedMetrics?: string[],
): void {
  const geometryChanged =
    reason !== 'display-metrics-changed' ||
    changedMetrics?.some((metric) =>
      ['bounds', 'workArea', 'scaleFactor', 'rotation'].includes(metric),
    ) === true;
  writeLiveDiagnostic('native_display_changed', {
    reason,
    displayId: display.id,
    changedMetrics,
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor,
    rotation: display.rotation,
    geometryChanged,
    visualGeneration,
  });
  if (geometryChanged) clampOverlayToDisplays(reason);
}

// 【補足】ディスプレイ構成変更後の後始末:
//   1. ディスプレイ一覧を更新し、画面キャプチャ中なら世代を進めてフィードを作り直す
//   2. サブエージェント窓にも通知
//   3. オーバーレイが画面外にはみ出していれば作業領域内へ戻す（ドラッグ中ならドラッグを打ち切る）
function clampOverlayToDisplays(reason = 'display-change'): void {
  if (appshotCapture) refreshScreenDisplays();
  if (visualInput?.source === 'screen') {
    visualGeneration++;
    stopScreenFeed();
    syncVisualCapture();
  }
  publishState();
  subagents?.displaysChanged();
  if (!overlay || overlay.isDestroyed()) return;
  const bounds = overlay.getBounds();
  const current = {
    x: bounds.x + overlayOffset.x,
    y: bounds.y + overlayOffset.y,
  };
  const position = clampOverlayPosition(
    current,
    overlayWorkArea(current),
    OVERLAY_GEOMETRY.bounds[settingsOpen ? 'setup' : overlayLayout],
  );
  if (position.x === current.x && position.y === current.y) return;
  if (overlayDrag) persistOverlayPosition();
  overlayDrag = undefined;
  subagents?.setDragging(false);
  positionOverlay(position, reason);
  syncPointerInteractivity();
}

// 【補足】オーバーレイの orb 中心点に最も近いディスプレイの作業領域を返す
// （マルチディスプレイ環境で「どの画面に属するか」を orb 基準で決める）。
function overlayWorkArea(point: OverlayPosition): DisplayWorkArea {
  const orb = OVERLAY_GEOMETRY.orb;
  return screen.getDisplayNearestPoint({
    x: Math.round(point.x + orb.x + orb.width / 2),
    y: Math.round(point.y + orb.y + orb.height / 2),
  }).workArea;
}

// 【補足】現在のレイアウト（設定パネル表示中は 'setup'）の可視矩形に基づいてオーバーレイを再配置する。
// ユーザー指定位置があれば画面内に clamp、無ければ右下の既定位置。
function applyOverlayPosition(reason: string): void {
  if (!overlay || overlay.isDestroyed() || !desiredOverlayPosition) return;
  const area = overlayWorkArea(desiredOverlayPosition);
  const visible =
    OVERLAY_GEOMETRY.bounds[settingsOpen ? 'setup' : overlayLayout];
  const position = hasCustomOverlayPosition
    ? clampOverlayPosition(desiredOverlayPosition, area, visible)
    : overlayPosition(area, visible);
  positionOverlay(position, reason);
}

// 【補足】SubagentsWindows に渡す anchor。orb の可視矩形をスクリーン座標で返す。
// セットアップ画面表示中や終了処理中はサブエージェント窓を出さないので undefined。
function subagentsAnchor(): DisplayWorkArea | undefined {
  if (
    !overlay ||
    overlay.isDestroyed() ||
    overlayLayout === 'setup' ||
    quitState
  )
    return undefined;
  const bounds = overlay.getBounds();
  const visible = OVERLAY_GEOMETRY.bounds[overlayLayout];
  return {
    x: bounds.x + overlayOffset.x + visible.x,
    y: bounds.y + overlayOffset.y + visible.y,
    width: visible.width,
    height: visible.height,
  };
}

// 【補足】SubagentsWindows の hoverRegions。orb の動作範囲・ツールバー・ステータス表示の矩形を
// スクリーン座標に変換して返す。カーソルがこれらの上にある間はピーク表示を閉じない。
function subagentsHoverRegions(): DisplayWorkArea[] {
  if (!subagentsAnchor() || !overlay) return [];
  const bounds = overlay.getBounds();
  return [
    OVERLAY_GEOMETRY.orbMotion,
    OVERLAY_GEOMETRY.toolbar,
    OVERLAY_GEOMETRY.status,
  ].map((region) => ({
    x: bounds.x + overlayOffset.x + region.x,
    y: bounds.y + overlayOffset.y + region.y,
    width: region.width,
    height: region.height,
  }));
}

// 【補足】オーバーレイを指定座標へ移動し、OS が実際に置いた座標との差（offset）を計算する。
// macOS はウィンドウをメニューバーと重ならないよう補正することがあるため、要求位置に置けない場合がある。
// その差を 'live:overlay-offset' でレンダラーへ送り、レンダラー側で描画をずらして見た目の位置を合わせる。
function positionOverlay(
  position: OverlayPosition,
  reason: string,
  window = overlay,
): void {
  if (!window || window.isDestroyed()) return;
  const before = window.getBounds();
  if (position.x !== before.x || position.y !== before.y) {
    window.setPosition(position.x, position.y, false);
  }
  const actual = window.getBounds();
  const offset = { x: position.x - actual.x, y: position.y - actual.y };
  writeLiveDiagnostic('overlay_position', {
    reason,
    layout: overlayLayout,
    settingsOpen,
    before,
    requested: position,
    after: actual,
    offset,
  });
  if (offset.x !== overlayOffset.x || offset.y !== overlayOffset.y) {
    overlayOffset = offset;
    if (window === overlay)
      sendRendererCommand('live:overlay-offset', overlayOffset);
  }
}

// 【補足】レンダラーからのレイアウト変更通知（'live:overlay-layout'）。ドラッグを打ち切って位置を保存し、
// サブエージェントのピークを閉じ、新レイアウトの可視矩形に合わせて再配置する。
function setOverlayLayout(layout: OverlayLayout): void {
  if (overlayLayout === layout) return;
  if (overlayDrag) persistOverlayPosition();
  overlayDrag = undefined;
  subagents?.setDragging(false);
  subagents?.dismissPeek();
  overlayLayout = layout;
  if (overlayReady) applyOverlayPosition('layout-changed');
  syncPointerInteractivity();
}

// 【補足】透明オーバーレイのマウス透過を切り替える。通常は setIgnoreMouseEvents(true) で
// クリックを背後のアプリへ素通りさせ、ボタン等の上にポインタがある・設定パネル表示中・ドラッグ中だけ
// マウスを受け付ける。{ forward: true } は透過中もマウス移動イベントだけはレンダラーへ届ける指定で、
// これによりレンダラーは「インタラクティブ要素の上に来た」ことを検知して 'live:pointer-interactivity' を送れる。
function syncPointerInteractivity(): void {
  if (!overlay || overlay.isDestroyed()) {
    pointerInteractive = false;
    return;
  }
  const interactive =
    pointerOverInteractive || settingsOpen || overlayDrag !== undefined;
  if (pointerInteractive === interactive) return;
  pointerInteractive = interactive;
  overlay.setIgnoreMouseEvents(!interactive, { forward: true });
}

// 【補足】レンダラーからのドラッグ操作（'live:drag-overlay'）でオーバーレイを動かす。
// start でポインタ位置と原点を記録し、move/end では「原点＋ポインタ移動量」を画面内に clamp して配置。
// end でドラッグ状態を解除し、位置を overlay-position.json に保存する。
function dragOverlay(
  phase: 'start' | 'move' | 'end',
  x: number,
  y: number,
): void {
  if (!overlay || overlay.isDestroyed()) return;
  if (phase === 'start') {
    subagents?.setDragging(true);
    const bounds = overlay.getBounds();
    overlayDrag = {
      pointer: { x, y },
      origin: { x: bounds.x + overlayOffset.x, y: bounds.y + overlayOffset.y },
    };
  } else if (overlayDrag) {
    const desired = {
      x: Math.round(overlayDrag.origin.x + x - overlayDrag.pointer.x),
      y: Math.round(overlayDrag.origin.y + y - overlayDrag.pointer.y),
    };
    const position = clampOverlayPosition(
      desired,
      overlayWorkArea(desired),
      OVERLAY_GEOMETRY.bounds[settingsOpen ? 'setup' : overlayLayout],
    );
    desiredOverlayPosition = position;
    hasCustomOverlayPosition = true;
    positionOverlay(position, `drag-${phase}`);
    if (phase === 'end') {
      overlayDrag = undefined;
      subagents?.setDragging(false);
      persistOverlayPosition();
    }
  }
  syncPointerInteractivity();
}

function dismissSettings(): void {
  if (!settingsOpen) return;
  settingsOpen = false;
  subagents?.setBlocked(false);
  applyOverlayPosition('settings-dismissed');
  sendRendererCommand('live:settings-dismiss');
  syncPointerInteractivity();
}

// 【補足】オーバーレイの操作状態（ドラッグ・ホバー・設定パネル）をすべてリセットする。
// フォーカス喪失（blur）時は preserveSubagents=true で、固定表示のサブエージェント窓を閉じずに
// orb ホバー状態だけ解除する（サブエージェント窓へフォーカスが移った場合を考慮）。
function resetOverlayInteraction(preserveSubagents = false): void {
  subagents?.setDragging(false);
  if (!preserveSubagents) subagents?.dismissPeek();
  else subagents?.setOrbHovered(false);
  if (overlayDrag) persistOverlayPosition();
  overlayDrag = undefined;
  pointerOverInteractive = false;
  dismissSettings();
  syncPointerInteractivity();
}

// 【補足】ホストの終了処理。デーモンに終了を要求（requestQuit: 通話停止と承認を待つ）し、成功したら
// quitApproved=true にして app.quit() する。'before-quit' はこのフラグが無いと終了を止めてここへ回す。
// 多重呼び出しでは同じ Promise（quitOperation）を返す。即座に IIFE（即時実行される async 関数）で
// 非同期処理を開始し、その Promise を保持する書き方になっている。
// 失敗時は状態を 'failed' に戻してオーバーレイを再表示し、失敗理由を既知メッセージキーに照合して診断ログに残す。
function quitHost(): Promise<void> {
  startupInteraction.cancel();
  if (quitOperation) return quitOperation;
  quitting = true;
  quitState = 'pending';
  deactivateNativeServices();
  publishState();
  writeLiveDiagnostic('host_quit_requested', {
    connected: connection.phase === 'ready',
  });
  quitOperation = (async () => {
    try {
      await daemon?.requestQuit();
    } catch (error) {
      quitting = false;
      quitOperation = undefined;
      quitState = 'failed';
      const cause = error instanceof Error ? error.cause : undefined;
      writeLiveDiagnostic('host_quit_failed', {
        kind: error instanceof Error ? error.name : 'unknown',
        reason:
          (
            [
              'host.error.quitCredentials',
              'host.error.quitRejected',
              'host.error.quitAck',
              'host.error.stopFailed',
              'host.error.stopTimeout',
            ] as const
          ).find(
            (key) =>
              cause instanceof Error && cause.message === liveMessage(key),
          ) ?? (cause instanceof Error ? cause.name : 'unknown'),
      });
      publishState();
      showOverlay();
      throw new Error(liveMessage('ui.quitFailed'));
    }
    resetOverlayInteraction();
    quitApproved = true;
    app.quit();
  })();
  return quitOperation;
}

// 【補足】権限・自己診断の変化後、デバウンスしてからデーモンへ再接続する（再接続時のハンドシェイクで
// hello で最新の readiness がデーモンに報告される。daemon-connection.ts の reconnectNow() 参照）。理由の優先度は 'readiness' > 'visual' で、
// 一度 'readiness' で予約されたら 'visual' に格下げしない。'visual' の予約は、映像ソース切替を
// 設定送信だけで反映できた場合に cancelReadinessReconnect() で取り消せる。
function scheduleReadinessReconnect(
  reason: 'readiness' | 'visual' = 'readiness',
): void {
  if (!nativeServicesActive) return;
  if (readinessReconnectReason !== 'readiness')
    readinessReconnectReason = reason;
  if (readinessReconnectTimer) clearTimeout(readinessReconnectTimer);
  readinessReconnectTimer = setTimeout(() => {
    readinessReconnectTimer = undefined;
    readinessReconnectReason = undefined;
    daemon.reconnectNow();
  }, READINESS_RECONNECT_DEBOUNCE_MS);
  readinessReconnectTimer.unref();
}

function cancelReadinessReconnect(): void {
  if (readinessReconnectReason !== 'visual') return;
  if (readinessReconnectTimer) clearTimeout(readinessReconnectTimer);
  readinessReconnectTimer = undefined;
  readinessReconnectReason = undefined;
}

// 【補足】オーバーレイのレンダラーへ IPC コマンドを送る共通関数。レンダラーが未準備・破棄済みなら
// 何もしない。送信で例外が出たらレンダラー不調とみなし overlayReady=false にする。
function sendRendererCommand(channel: string, value?: unknown): void {
  if (
    !overlayReady ||
    !overlay ||
    overlay.isDestroyed() ||
    overlay.webContents.isDestroyed()
  ) {
    return;
  }
  try {
    overlay.webContents.send(channel, value);
  } catch {
    overlayReady = false;
  }
}

// 【補足】デーモンが「応答音声の終端マーカー」機能（outputAudioEndMarkerV1）に対応しているかを
// レンダラーの音声エンジンに伝える。対応時は onOutputAudioFinished で終端が明示される。
function syncOutputAudioEndMarkerMode(): void {
  sendRendererCommand(
    'live:audio:set-output-end-marker-mode',
    connection.phase === 'ready' &&
      connection.capabilities?.outputAudioEndMarkerV1 === true,
  );
}

function rejectCameraSnapshots(error: Error): void {
  for (const [requestId, pending] of pendingCameraSnapshots) {
    pendingCameraSnapshots.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(error);
  }
}

// 【補足】カメラ静止画要求キューから次の 1 件をレンダラーへ送る。カメラ未準備・送信中の要求がある場合は
// 何もしない。epoch が古くなった要求は 'stale_visual_capture' で reject して捨てる。
// Map は挿入順に反復されるので、先に来た要求から処理される（FIFO）。
function dispatchNextCameraSnapshot(): void {
  if (
    !visualReady ||
    !overlayReady ||
    !overlay ||
    overlay.isDestroyed() ||
    overlay.webContents.isDestroyed() ||
    [...pendingCameraSnapshots.values()].some((pending) => pending.sent)
  ) {
    return;
  }
  for (const [requestId, pending] of pendingCameraSnapshots) {
    if (pending.epoch !== daemon.getEpoch()) {
      pendingCameraSnapshots.delete(requestId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('stale_visual_capture'));
      continue;
    }
    pending.sent = true;
    sendRendererCommand('live:camera:capture-once', {
      requestId,
      ...pending.options,
    });
    return;
  }
}

// 【補足】画面ライブフィードを停止する。世代番号を進めるので、実行中のキャプチャが後から完了しても結果は捨てられる。
function stopScreenFeed(): void {
  screenFeedGeneration += 1;
  if (screenFeedTimer) clearInterval(screenFeedTimer);
  screenFeedTimer = undefined;
  screenFeedKey = undefined;
  screenFeedInFlight = false;
}

// 【補足】進行中の映像キャプチャ（画面フィード・カメラ静止画待ち）を打ち切る。stopLocalVisual() は
// これに加えて準備状態をクリアし、レンダラーのカメラも止める。
function resetActiveVisualCapture(): void {
  visualGeneration += 1;
  stopScreenFeed();
  rejectCameraSnapshots(new Error(liveMessage('host.error.visualStopped')));
  visualCallId = undefined;
}

function stopLocalVisual(): void {
  resetActiveVisualCapture();
  visualReady = false;
  visualError = undefined;
  sendRendererCommand('live:camera:set-capture', { enabled: false });
}

function shouldOpenCameraPreview(): boolean {
  return (
    nativeServicesActive &&
    permissions.camera === 'granted' &&
    shouldShowCameraPreview(
      effectiveLiveStatus(),
      visualInput,
      connection.phase === 'ready',
    )
  );
}

// 【補足】PNG のスクリーンショットを、デーモンへ送れるサイズの JPEG（base64 文字列）に変換する。
//   1. 最大幅・高さに収まるよう縦横比を保って基準サイズを決める（fitRealtimeVisualDimensions）
//   2. 試行列（ライブフィード用は縮小あり、スナップショット用は画質のみ）を順に試し、
//      バイト数上限（MAX_INPUT_IMAGE_FRAME_BYTES）と形式検証を満たした最初の結果を返す
//   3. どれも収まらなければ 'screen_frame_too_large' を投げる
function encodeScreenFrame(
  png: Uint8Array,
  maximumWidth: number | undefined,
  maximumHeight: number | undefined,
  liveFeed: boolean,
): { image: string; width: number; height: number } {
  const source = nativeImage.createFromBuffer(Buffer.from(png));
  if (source.isEmpty()) throw new Error('screen_image_decode_failed');
  const sourceSize = source.getSize();
  const { width: baseWidth, height: baseHeight } = fitRealtimeVisualDimensions(
    sourceSize.width,
    sourceSize.height,
    maximumWidth,
    maximumHeight,
  );
  const attempts = liveFeed
    ? SCREEN_LIVE_JPEG_ATTEMPTS
    : SCREEN_SNAPSHOT_JPEG_QUALITIES.map((quality) => ({ scale: 1, quality }));
  for (const attempt of attempts) {
    const width = Math.max(1, Math.round(baseWidth * attempt.scale));
    const height = Math.max(1, Math.round(baseHeight * attempt.scale));
    const image =
      width === sourceSize.width && height === sourceSize.height
        ? source
        : source.resize({ width, height, quality: 'best' });
    const jpeg = image.toJPEG(attempt.quality);
    const encoded = jpeg.toString('base64');
    if (
      jpeg.byteLength <= MAX_INPUT_IMAGE_FRAME_BYTES &&
      isValidInputImageFrame(encoded)
    ) {
      return { image: encoded, width, height };
    }
  }
  throw new Error('screen_frame_too_large');
}

// 【補足】画面ライブフィードの 1 フレームを取得してデーモンへ送る（startScreenFeed の setInterval から呼ばれる）。
// - 世代が古い・前回のキャプチャが未完了・設定が変わった・通話が変わった場合はスキップ
//   （screenFeedInFlight で同時実行を 1 本に制限し、遅いキャプチャが積み重ならないようにする）
// - await の後で世代を再確認し、停止後に完了した結果を送らない
// - 送信成否で visualReady / visualError を更新し、変化があったときだけ publishState()
// - 失敗時は appshotReadiness.refresh() で権限状態を確認し直す（画面収録権限の取り消し等に備える）
async function captureScreenFeed(generation: number): Promise<void> {
  const settings = visualInput;
  if (
    generation !== screenFeedGeneration ||
    screenFeedInFlight ||
    !settings ||
    settings.source !== 'screen' ||
    settings.mode !== 'live-feed' ||
    visualCallId !== live.callId
  ) {
    return;
  }
  screenFeedInFlight = true;
  try {
    const capture = await appshotCapture.captureDisplayFrame(
      settings.screenDisplayId ?? 'primary',
    );
    if (generation !== screenFeedGeneration) return;
    const frame = encodeScreenFrame(
      capture.screenshot,
      settings.liveWidth,
      settings.liveHeight,
      true,
    );
    const sent = daemon.sendVisualFrame(
      'screen',
      frame.image,
      daemon.getEpoch(),
      capture.displayId,
    );
    const nextError = sent ? undefined : 'screen_transport_rejected';
    const stateChanged = visualReady !== sent || visualError !== nextError;
    visualReady = sent;
    visualError = nextError;
    writeLiveDiagnostic('visual_frame_sent', {
      epoch: daemon.getEpoch(),
      source: 'screen',
      screenScope: 'display',
      displayId: capture.displayId,
      width: frame.width,
      height: frame.height,
      bytes: Buffer.byteLength(frame.image, 'base64'),
      ...(diagnosticsEnabled
        ? {
            frameHash: createHash('sha256')
              .update(Buffer.from(frame.image, 'base64'))
              .digest('hex')
              .slice(0, 16),
          }
        : {}),
      sent,
    });
    if (stateChanged) publishState();
  } catch (error) {
    if (generation !== screenFeedGeneration) return;
    const nextError =
      error instanceof Error ? error.message.slice(0, 128) : 'screen_failed';
    const stateChanged = visualReady || visualError !== nextError;
    visualReady = false;
    visualError = nextError;
    appshotReadiness.refresh();
    writeLiveDiagnostic('visual_capture_error', {
      source: 'screen',
      code: visualError,
    });
    if (stateChanged) publishState();
  } finally {
    if (generation === screenFeedGeneration) screenFeedInFlight = false;
  }
}

// 【補足】画面ライブフィードを開始する。epoch・ディスプレイ・fps・解像度を連結したキーが同じで
// 既に動作中なら何もしない（設定が変わったときだけ作り直す）。即座に 1 枚取得した後、
// 1000/fps ミリ秒間隔で captureScreenFeed() を呼ぶ。`() => void promise` は Promise を意図的に
// 待たない（fire-and-forget）ことを示す書き方。
function startScreenFeed(settings: VisualInput): void {
  const key = `${daemon.getEpoch()}:${settings.screenDisplayId ?? 'primary'}:${settings.fps}:${settings.liveWidth}x${settings.liveHeight}`;
  if (screenFeedTimer && screenFeedKey === key) return;
  stopScreenFeed();
  screenFeedKey = key;
  visualCallId = live.callId;
  const generation = screenFeedGeneration;
  const capture = () => void captureScreenFeed(generation);
  capture();
  screenFeedTimer = setInterval(capture, Math.round(1000 / settings.fps));
  screenFeedTimer.unref();
}

// 【補足】現在の映像設定と通話状態に合わせて映像キャプチャを同期する（状態変化のたびに呼ばれる）。
// - 映像設定なし・未接続: すべて停止
// - 画面ソース: カメラを止め、通話中かつ live-feed なら画面フィード開始、通話中の on-demand なら
//   appshot が使えるかで準備状態を決める（実際の取得は captureOnDemandVisual() で要求時に行う）
// - カメラソース: 画面フィードを止め、プレビュー表示条件を満たせばレンダラーのカメラを起動する。
//   通話中でなければ mode を 'on-demand' として渡し、プレビューのみ（フレームは送らない）にする。
function syncVisualCapture(): void {
  const settings = visualInput;
  const callActive =
    settings !== undefined &&
    visualCallId === live.callId &&
    shouldCaptureLiveVisual(live, settings) &&
    connection.phase === 'ready';
  if (!settings || connection.phase !== 'ready') {
    stopScreenFeed();
    sendRendererCommand('live:camera:set-capture', { enabled: false });
    visualReady = false;
    return;
  }
  if (settings.source === 'screen') {
    sendRendererCommand('live:camera:set-capture', { enabled: false });
    if (callActive && settings.mode === 'live-feed') startScreenFeed(settings);
    else if (callActive) {
      stopScreenFeed();
      visualReady = selfChecks.appshot;
      visualError = visualReady ? undefined : 'screen_capture_unavailable';
    } else {
      stopScreenFeed();
      visualReady = false;
      visualError = undefined;
    }
    return;
  }
  stopScreenFeed();
  const enabled = shouldOpenCameraPreview();
  sendRendererCommand('live:camera:set-capture', {
    enabled,
    ...(enabled
      ? {
          settings: {
            epoch: daemon.getEpoch(),
            mode: callActive ? settings.mode : 'on-demand',
            fps: settings.fps,
            cameraWidth: settings.cameraWidth ?? 1280,
            cameraHeight: settings.cameraHeight ?? 720,
            liveWidth: settings.liveWidth,
            liveHeight: settings.liveHeight,
          },
        }
      : {}),
  });
  if (!enabled) {
    visualReady = false;
    if (permissions.camera !== 'granted') {
      visualError = 'camera_permission_required';
    }
  }
}

// 【補足】ローカル音声を止める: 再生キューをクリアし、マイク録音を無効化（muted）する。
function stopLocalAudio(): void {
  captureReadyEpoch = undefined;
  sendRendererCommand('live:audio:clear');
  sendRendererCommand('live:audio:set-capture', {
    enabled: false,
    muted: true,
    epoch: daemon.getEpoch(),
  });
}

// 【補足】デーモンへの必須メッセージ（操作要求や再生受領通知）が送れなかったときの処理。
// 送信できない＝接続が壊れているとみなし、通話状態をエラーにして音声・映像を止め、
// レンダラーに音声自己診断のやり直しを要求したうえで、デーモンへ強制的に即時再接続する。
// 既に失敗処理済み・終了処理中なら何もしない（多重実行防止）。
function failRequiredDaemonMessage(messageType: string): void {
  if (audioTransportFailed || quitState !== undefined) return;
  writeLiveDiagnostic('host_action_failed', {
    action: messageType,
    epoch: daemon.getEpoch(),
    connection: connection.phase,
    ...(hostReadinessBlocker() ? { blocker: hostReadinessBlocker() } : {}),
  });
  liveStartPending = false;
  audioTransportFailed = true;
  selfChecks.audioInput = false;
  selfChecks.audioOutput = false;
  stopLocalVisual();
  stopLocalAudio();
  live = {
    ...live,
    available: false,
    state: 'error',
    blocker: 'host_disconnected',
    message: liveMessage('host.error.requiredMessage', { messageType }),
  };
  publishState();
  sendRendererCommand('live:audio:recheck', 'daemon_action_failed');
  daemon.forceReconnectNow();
}

// 【補足】host.action（toggle / new / stop / mute）を送信し、失敗（false または例外）なら
// failRequiredDaemonMessage() で接続をやり直す。sendRequiredPlaybackReceipt() は再生開始／完了の
// 受領通知版（デーモンは応答音声の再生進捗を知るためにこれを必要とする）。
function sendRequiredAction(action: HostAction): boolean {
  let sent = false;
  try {
    sent = daemon.sendAction(action);
  } catch {
    sent = false;
  }
  if (!sent) failRequiredDaemonMessage(action.action);
  return sent;
}

function sendRequiredPlaybackReceipt(
  messageType: 'playback_started' | 'playback_completed',
  send: () => boolean,
): void {
  if (quitState !== undefined) return;
  let sent = false;
  try {
    sent = send();
  } catch {
    sent = false;
  }
  if (!sent) failRequiredDaemonMessage(messageType);
}

// 【補足】通話停止。ローカルの映像・音声を先に止めてから、デーモンへ stop を送る（送信失敗でもマイクは確実に止まる）。
function stopLive(): void {
  startupInteraction.cancel();
  liveStartPending = false;
  stopLocalVisual();
  stopLocalAudio();
  showOverlay();
  sendRequiredAction({
    type: 'host.action',
    action: 'stop',
  });
}

// 【補足】準備状態（権限・自己診断）を失ったときのフェイルクローズ。通話中なら通話ごと停止、
// そうでなければローカルの映像・音声キャプチャだけ止める。
function failClosedForReadinessLoss(): void {
  if (isActiveLiveCall(live)) stopLive();
  else {
    stopLocalVisual();
    stopLocalAudio();
  }
}

// 【補足】音声の入出力エラー・送信拒否・レンダラー障害時の処理。音声自己診断を未完了に戻して
// 通話を止め、レンダラーに 'live:audio:recheck' で再チェックを依頼し、デバウンス付きで再接続を予約する。
function failAudioAndRecheck(reason: string): void {
  if (!nativeServicesActive) return;
  audioTransportFailed = true;
  selfChecks.audioInput = false;
  selfChecks.audioOutput = false;
  failClosedForReadinessLoss();
  publishState();
  sendRendererCommand('live:audio:recheck', reason);
  scheduleReadinessReconnect();
}

// 【補足】デーモンから届いた Live 通話状態を適用する（onSnapshot から呼ばれる）。処理の流れ:
//   1. 通話 ID が変わったら映像キャプチャをリセットし、映像対象外になったら打ち切る → syncVisualCapture()
//   2. idle 以外になったら開始要求の保留（liveStartPending）を解除
//   3. デーモン指定のショートカットに差し替え、登録に失敗したら自己診断 NG としてフェイルクローズ
//   4. マイク録音の可否を決め、epoch が変わっていれば録音準備完了（captureReadyEpoch）を取り消す
//   5. レンダラーへ録音設定・出力ミュートを送り、録音停止時は再生キューもクリア
//   6. オーバーレイを表示し publishState()
function applyLiveStatus(status: LiveStatus): void {
  live = status;
  if (shouldCaptureLiveVisual(status, visualInput)) {
    if (visualCallId !== status.callId) {
      stopLocalVisual();
      visualCallId = status.callId;
    }
  } else if (visualCallId !== undefined) {
    resetActiveVisualCapture();
    visualReady = false;
    visualError = undefined;
  }
  syncVisualCapture();
  if (status.state !== 'idle') liveStartPending = false;
  if (nativeServicesActive) {
    const state = shortcut.replace(status.shortcut);
    if (!state.healthy && selfChecks.globalShortcut) {
      selfChecks.globalShortcut = false;
      failClosedForReadinessLoss();
      scheduleReadinessReconnect();
    }
  }
  const blocker = hostReadinessBlocker();
  const captureEnabled =
    !audioTransportFailed &&
    shouldCaptureLiveAudio(
      status,
      nativeServicesActive && blocker === undefined,
    );
  const captureEpoch = daemon.getEpoch();
  if (!captureEnabled || captureReadyEpoch !== captureEpoch) {
    captureReadyEpoch = undefined;
  }
  writeLiveDiagnostic('status_applied', {
    epoch: daemon.getEpoch(),
    state: status.state,
    captureEnabled,
    available: status.available,
    ...(blocker ? { blocker } : {}),
  });
  sendRendererCommand('live:audio:set-capture', {
    enabled: captureEnabled,
    muted: status.inputMuted ?? false,
    epoch: captureEpoch,
  });
  sendRendererCommand(
    'live:audio:set-output-muted',
    status.outputMuted ?? false,
  );
  if (!captureEnabled || status.state === 'stopping') {
    closeHostInputCapture(
      status.state === 'stopping' ? 'call_stopping' : 'capture_disabled',
    );
    sendRendererCommand('live:audio:clear');
  }
  showOverlay();
  publishState();
}

// 【補足】通話の開始／停止トグル。グローバルショートカット、トレイメニュー、'live:toggle' IPC、
// 起動時自動開始から呼ばれる。通話中または開始要求中なら停止、そうでなければ条件を満たすとき
// toggle を送信して liveStartPending を立てる。newConversation() は 'new'（会話をリセットして開始）版。
function toggleLive(): void {
  startupInteraction.cancel();
  writeLiveDiagnostic('shortcut_toggle', {
    epoch: daemon.getEpoch(),
    state: live.state,
  });
  if (shouldStopLiveOnToggle(live, liveStartPending)) {
    stopLive();
    return;
  }
  showOverlay();
  if (!canToggleLive(live, connection.phase === 'ready', isHostReady())) return;
  if (
    sendRequiredAction({
      type: 'host.action',
      action: 'toggle',
      epoch: daemon.getEpoch(),
    })
  ) {
    liveStartPending = true;
  }
}

function newConversation(): void {
  startupInteraction.cancel();
  showOverlay();
  if (connection.phase !== 'ready' || !live.available || !isHostReady()) return;
  if (
    sendRequiredAction({
      type: 'host.action',
      action: 'new',
      epoch: daemon.getEpoch(),
    })
  ) {
    liveStartPending = true;
  }
}

// 【補足】マイク・カメラ権限を 2 秒間隔でポーリングする（macOS は権限変更をアプリに通知しないため）。
// 画面ソース使用中は appshot の準備状態も再確認する。権限が変わったら:
//   - マイク: 音声入力の自己診断を未完了に戻し、取り消されたらフェイルクローズ、許可されたら音声初期化
//   - カメラ: カメラ使用中なら同様にフェイルクローズまたはキャプチャ再同期
// その後、保留中のカメラ切替を再評価し、再接続を予約する。
function beginMediaPermissionMonitor(): void {
  if (mediaPermissionTimer) return;
  mediaPermissionTimer = setInterval(() => {
    if (!nativeServicesActive) return;
    const nextMicrophone = microphonePermission();
    const nextCamera = cameraPermission();
    if (
      visualInput?.source === 'screen' ||
      pendingVisualSourceChange?.source === 'screen'
    ) {
      appshotReadiness.refresh();
    }
    const microphoneChanged = nextMicrophone !== permissions.microphone;
    const cameraChanged = nextCamera !== permissions.camera;
    if (!microphoneChanged && !cameraChanged) return;
    if (microphoneChanged) {
      permissions.microphone = nextMicrophone;
      selfChecks.audioInput = false;
      if (nextMicrophone !== 'granted') {
        failClosedForReadinessLoss();
      } else {
        sendRendererCommand('live:audio:initialize', true);
      }
      scheduleReadinessReconnect();
    }
    if (cameraChanged) {
      permissions.camera = nextCamera;
      if (visualInput?.source === 'camera') {
        if (nextCamera !== 'granted') {
          failClosedForReadinessLoss();
        } else {
          syncVisualCapture();
        }
        scheduleReadinessReconnect('visual');
      }
    }
    if (pendingVisualSourceChange?.source === 'camera') {
      applyPendingVisualSourceChange();
    }
    publishState();
  }, 2_000);
  mediaPermissionTimer.unref();
}

// 【補足】デーモン接続が 'ready' になったときにネイティブ機能を起動する（native-service-policy.ts）。
// 世代番号を進め、権限と自己診断をリセットしてから、appshot 監視・権限ポーリングを開始し、
// レンダラーに音声エンジンの初期化（マイク権限があればマイクも）を指示する。
// グローバルショートカットはここではなく applyLiveStatus() の shortcut.replace() で登録される。
function activateNativeServices(): void {
  if (nativeServicesActive || quitState !== undefined) return;
  nativeServiceGeneration += 1;
  nativeServicesActive = true;
  audioTransportFailed = false;
  captureReadyEpoch = undefined;
  liveStartPending = false;
  permissions.microphone = microphonePermission();
  permissions.camera = cameraPermission();
  permissions.accessibility = 'not_determined';
  permissions.screenRecording = 'not_determined';
  selfChecks.audioInput = false;
  selfChecks.audioOutput = false;
  selfChecks.globalShortcut = false;
  selfChecks.appshot = false;
  appshotReadiness.start();
  beginMediaPermissionMonitor();
  sendRendererCommand(
    'live:audio:initialize',
    permissions.microphone === 'granted',
  );
}

// 【補足】切断・非互換・エラー時および終了時にネイティブ機能をすべて停止する。保留中の要求・タイマー・
// 診断ダンプを破棄し、ショートカット解除、appshot 監視停止、レンダラーのカメラ・音声を停止し、
// 権限・自己診断を未確定状態へ戻す（次回接続時に改めて確認する）。
function deactivateNativeServices(): void {
  resetOverlayInteraction();
  nativeServiceGeneration += 1;
  nativeServicesActive = false;
  pendingVisualSourceChange = undefined;
  visualSourceChangeGeneration += 1;
  audioTransportFailed = false;
  captureReadyEpoch = undefined;
  liveStartPending = false;
  stopLocalVisual();
  closeHostAudioCapture('native_services_stopped');
  closeHostInputCapture('native_services_stopped');
  if (readinessReconnectTimer) clearTimeout(readinessReconnectTimer);
  readinessReconnectTimer = undefined;
  readinessReconnectReason = undefined;
  if (mediaPermissionTimer) clearInterval(mediaPermissionTimer);
  mediaPermissionTimer = undefined;
  shortcut?.stop();
  appshotReadiness?.stop();
  sendRendererCommand('live:camera:deactivate');
  sendRendererCommand('live:audio:deactivate');
  permissions.microphone = 'not_determined';
  permissions.accessibility = 'not_determined';
  permissions.screenRecording = 'not_determined';
  permissions.camera = 'not_determined';
  selfChecks.audioInput = false;
  selfChecks.audioOutput = false;
  selfChecks.globalShortcut = false;
  selfChecks.appshot = false;
}

// 【補足】IPC の送信元が現在のオーバーレイウィンドウか確認する（セキュリティ上の信頼境界）。
// サブエージェント窓など他の webContents からの要求は、オーバーレイ用ハンドラでは受け付けない。
function isTrustedSender(
  event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
): boolean {
  return Boolean(
    overlay && !overlay.isDestroyed() && event.sender === overlay.webContents,
  );
}

// 【補足】macOS のカメラ権限ダイアログを表示する（askForMediaAccess は非同期でユーザーの応答を待つ）。
// 待っている間にネイティブ機能が無効化・再有効化された場合（世代番号が変化）は結果を捨てる。
// 拒否された場合はシステム設定のカメラのプライバシー設定画面を開く（一度拒否するとダイアログは再表示されないため）。
async function requestCameraPermission(
  reconnectAfterChange = true,
): Promise<boolean> {
  if (!nativeServicesActive || quitState !== undefined) return false;
  const generation = nativeServiceGeneration;
  let granted = false;
  try {
    granted = await systemPreferences.askForMediaAccess('camera');
  } catch (error) {
    writeLiveDiagnostic('camera_permission_error', {
      message: error instanceof Error ? error.message.slice(0, 256) : 'unknown',
    });
  }
  if (
    generation !== nativeServiceGeneration ||
    !nativeServicesActive ||
    quitState !== undefined
  )
    return false;
  permissions.camera = granted ? 'granted' : cameraPermission();
  writeLiveDiagnostic('camera_permission_result', {
    permission: permissions.camera,
  });
  if (!granted) {
    if (visualInput?.source === 'camera') failClosedForReadinessLoss();
    void shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
    );
  }
  publishState();
  if (reconnectAfterChange) scheduleReadinessReconnect('visual');
  return granted;
}

// 【補足】レンダラーのカメラから静止画を 1 枚取得する Promise を返す。要求をキューに積み、
// タイムアウト（10 秒）を設定してから dispatchNextCameraSnapshot() で送信を試みる。
// 結果は 'live:camera:snapshot-result' IPC ハンドラで resolve / reject される。
function requestCameraSnapshot(
  epoch: number,
  options: CameraSnapshotOptions,
): Promise<CameraSnapshot> {
  if (
    !overlayReady ||
    !overlay ||
    overlay.isDestroyed() ||
    overlay.webContents.isDestroyed()
  ) {
    return Promise.reject(new Error('camera_renderer_unavailable'));
  }
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = pendingCameraSnapshots.get(requestId);
      if (!pending) return;
      pendingCameraSnapshots.delete(requestId);
      pending.reject(new Error('camera_snapshot_timeout'));
      dispatchNextCameraSnapshot();
    }, VISUAL_SNAPSHOT_TIMEOUT_MS);
    timer.unref();
    pendingCameraSnapshots.set(requestId, {
      epoch,
      timer,
      sent: false,
      options,
      resolve,
      reject,
    });
    dispatchNextCameraSnapshot();
  });
}

// 【補足】デーモンからのオンデマンド映像取得要求（LiveDaemonConnection の captureVisual コールバック）の本体。
// LLM が「画面を見る」等のツールを呼んだときに、デーモン経由でここが呼ばれる【推測】。
// 要求が現在の設定と合っていること（設定済み on-demand、または設定なしでの組み込み画面取得）を確認後、3 系統に分岐:
//   1. カメラ: レンダラーから静止画を取得。persistAsset なら JPEG をファイル保存してパスも返す
//   2. 画面（screenScope 'display'）: 指定ディスプレイ全体をキャプチャ（ファイル保存はしない）
//   3. 画面（既定）: 前面アプリのウィンドウを appshot で取得し、アプリ名・ウィンドウタイトル・
//      アクセシビリティテキストも返す。persistAsset なら PNG を保存
// 各 await の後で epoch と visualGeneration を再確認し、待機中に通話や設定が変わっていれば
// 'stale_visual_capture' で失敗させる（古い映像を新しい通話へ渡さないため）。
async function captureOnDemandVisual(request: {
  source: VisualSource;
  screenScope?: 'display';
  screenDisplayId?: string;
  snapshotWidth?: number;
  snapshotHeight?: number;
  persistAsset?: boolean;
}): Promise<{
  source: VisualSource;
  screenScope?: 'display';
  displayId?: string;
  image: string;
  width: number;
  height: number;
  appName?: string;
  windowTitle?: string;
  accessibilityText?: string;
  screenshotPath?: string;
}> {
  const epoch = daemon.getEpoch();
  const generation = visualGeneration;
  if (request.source === 'screen') appshotReadiness.refresh();
  const configuredRequestIsCurrent =
    visualInput?.mode === 'on-demand' &&
    visualInput.source === request.source &&
    shouldCaptureLiveVisual(live, visualInput);
  const builtInScreenRequestIsCurrent =
    visualInput === undefined &&
    request.source === 'screen' &&
    isActiveLiveCall(live) &&
    isHostReady();
  if (!configuredRequestIsCurrent && !builtInScreenRequestIsCurrent) {
    throw new Error('visual_settings_changed');
  }
  if (request.source === 'camera') {
    if (permissions.camera !== 'granted') {
      throw new Error('camera_permission_required');
    }
    const frame = await requestCameraSnapshot(epoch, {
      snapshotWidth: request.snapshotWidth,
      snapshotHeight: request.snapshotHeight,
      persistAsset: request.persistAsset,
    });
    if (epoch !== daemon.getEpoch() || generation !== visualGeneration) {
      throw new Error('stale_visual_capture');
    }
    let screenshotPath: string | undefined;
    if (request.persistAsset !== false) {
      if (!frame.assetImage) throw new Error('camera_snapshot_asset_missing');
      screenshotPath = await appshotCapture.storeJpeg(
        Buffer.from(frame.assetImage, 'base64'),
      );
    }
    if (epoch !== daemon.getEpoch() || generation !== visualGeneration) {
      throw new Error('stale_visual_capture');
    }
    return {
      source: 'camera',
      image: frame.image,
      width: frame.width,
      height: frame.height,
      ...(screenshotPath ? { screenshotPath } : {}),
    };
  }

  if (request.screenScope === 'display') {
    if (
      request.source !== 'screen' ||
      request.persistAsset !== false ||
      permissions.screenRecording !== 'granted' ||
      (request.screenDisplayId ?? 'primary') !==
        (visualInput?.screenDisplayId ?? 'primary')
    )
      throw new Error(liveMessage('host.error.displayCapture'));
    const capture = await appshotCapture.captureDisplayFrame(
      request.screenDisplayId ?? 'primary',
    );
    if (epoch !== daemon.getEpoch() || generation !== visualGeneration)
      throw new Error('stale_visual_capture');
    const frame = encodeScreenFrame(
      capture.screenshot,
      request.snapshotWidth,
      request.snapshotHeight,
      true,
    );
    if (diagnosticsEnabled) {
      writeLiveDiagnostic('visual_snapshot_captured', {
        epoch,
        source: 'screen',
        screenScope: 'display',
        displayId: capture.displayId,
        width: frame.width,
        height: frame.height,
        bytes: Buffer.byteLength(frame.image, 'base64'),
        frameHash: createHash('sha256')
          .update(Buffer.from(frame.image, 'base64'))
          .digest('hex')
          .slice(0, 16),
      });
    }
    return {
      source: 'screen',
      screenScope: 'display',
      displayId: capture.displayId,
      ...frame,
    };
  }

  if (!selfChecks.appshot) throw new Error('screen_capture_unavailable');
  const capture = await appshotCapture.captureFrame();
  if (epoch !== daemon.getEpoch() || generation !== visualGeneration) {
    throw new Error('stale_visual_capture');
  }
  const frame = encodeScreenFrame(
    capture.screenshot,
    request.snapshotWidth,
    request.snapshotHeight,
    false,
  );
  const screenshotPath =
    request.persistAsset === false
      ? undefined
      : await appshotCapture.storePng(capture.screenshot);
  if (epoch !== daemon.getEpoch() || generation !== visualGeneration) {
    throw new Error('stale_visual_capture');
  }
  return {
    source: 'screen',
    ...frame,
    appName: capture.appName,
    ...(capture.windowTitle ? { windowTitle: capture.windowTitle } : {}),
    accessibilityText: capture.accessibilityText,
    ...(screenshotPath ? { screenshotPath } : {}),
  };
}

// 【補足】オーバーレイのレンダラー（preload/index.ts が公開する API）からの IPC をすべて登録する。
// app.whenReady() から 1 回だけ呼ばれる。共通方針:
//   - 送信元を isTrustedSender() で検証し、レンダラーの読み込み完了後（rendererEventsEnabled）だけ受け付ける
//   - 引数は unknown として受け、型・範囲・epoch を実行時に検証する（レンダラーは信頼境界の外）
//   - ipcMain.handle は応答（Promise）を返す要求、ipcMain.on は応答なしの通知
// 主なチャネル: 設定（テーマ・言語・映像ソース／モード／ディスプレイ・権限要求）、通話操作（toggle /
// new / stop / ミュート）、オーバーレイ操作（レイアウト・ドラッグ・ポインタ）、音声（入力フレーム・
// 再生受領・自己診断・エラー）、カメラ（フレーム・準備完了・静止画結果・エラー）、診断ログ。
function registerIpc(): void {
  // 【補足】設定ファイル（デーモンが discovery 情報で通知した configPath）を既定アプリで開く。
  // シンボリックリンクを避けるため lstat で通常ファイルであることを確認してから開く。
  ipcMain.handle('live:open-config', async (event) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      connection.phase !== 'ready' ||
      quitState
    )
      throw new Error(liveMessage('host.config.unavailable'));
    const configPath = daemon.getConfigFilePath();
    if (!configPath) throw new Error(liveMessage('host.config.unavailable'));
    try {
      if (!lstatSync(configPath).isFile()) throw new Error();
    } catch {
      throw new Error(liveMessage('host.config.inaccessible'));
    }
    try {
      const error = await shell.openPath(configPath);
      if (error) throw new Error();
    } catch {
      throw new Error(liveMessage('host.config.openFailed'));
    }
  });
  ipcMain.on('live:subagents:orb-keyboard', (event, held: unknown) => {
    if (
      isTrustedSender(event) &&
      rendererEventsEnabled &&
      typeof held === 'boolean'
    )
      subagents?.setOrbKeyboardHeld(held);
  });
  ipcMain.handle('live:set-theme', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      !isLiveTheme(value)
    )
      throw new Error(liveMessage('host.theme.invalid'));
    if (quitState) throw new Error(liveMessage('host.theme.unavailable'));
    try {
      saveHostTheme(join(app.getPath('userData'), 'theme.json'), value);
    } catch {
      throw new Error(liveMessage('host.theme.saveFailed'));
    }
    theme = value;
    nativeTheme.themeSource = value;
    publishState();
  });
  ipcMain.on('live:subagents:orb-hover', (event, hovered: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof hovered !== 'boolean'
    )
      return;
    subagents?.setOrbHovered(hovered);
  });
  // 【補足】言語変更。デーモンが言語設定機能（uiLanguageV1）に対応していればデーモンへ要求し
  // （結果は onSnapshot で反映・キャッシュされる）、未接続・非対応ならローカルの language.json に保存する。
  ipcMain.handle('live:set-language', async (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      !isLiveLanguage(value)
    )
      throw new Error(liveMessage('host.language.invalid'));
    if (quitState) throw new Error(liveMessage('host.language.unavailable'));
    if (connection.phase === 'ready' && connection.uiLanguageV1) {
      await daemon.requestLanguage(value);
      return;
    }
    try {
      saveHostLanguage(join(app.getPath('userData'), 'language.json'), value);
    } catch {
      throw new Error(liveMessage('host.language.saveFailed'));
    }
    language = value;
    publishState();
  });
  ipcMain.on('live:overlay-layout', (event, layout: unknown) => {
    if (
      !isTrustedSender(event) ||
      (layout !== 'setup' && layout !== 'orb' && layout !== 'orb-preview')
    )
      return;
    setOverlayLayout(layout);
  });
  ipcMain.handle('live:quit', (event) => {
    if (!isTrustedSender(event))
      throw new Error(liveMessage('host.error.untrustedQuit'));
    return quitHost();
  });
  ipcMain.on(
    'live:drag-overlay',
    (event, phase: unknown, x: unknown, y: unknown) => {
      if (
        !isTrustedSender(event) ||
        !rendererEventsEnabled ||
        (phase !== 'start' && phase !== 'move' && phase !== 'end') ||
        !isOverlayPosition({ x, y })
      )
        return;
      dragOverlay(phase, x as number, y as number);
    },
  );
  // 【補足】設定パネルの開閉。開いている間はウィンドウを 'setup' レイアウトの可視矩形で配置し、
  // マウス操作を受け付け、サブエージェントのピーク表示をブロックする。
  ipcMain.handle('live:settings-open', (event, open: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof open !== 'boolean'
    ) {
      throw new Error(liveMessage('host.settings.unavailable'));
    }
    if (settingsOpen === open) return;
    settingsOpen = open;
    if (open) {
      refreshScreenDisplays();
      publishState();
    }
    subagents?.setBlocked(open);
    applyOverlayPosition(open ? 'settings-opened' : 'settings-closed');
    syncPointerInteractivity();
  });
  ipcMain.handle('live:memory-action', (event, value: unknown) => {
    if (!isTrustedSender(event))
      throw new Error(liveMessage('host.error.untrustedMemory'));
    const action = parseMemoryAction(value);
    if (!action) throw new Error(liveMessage('host.error.memoryInvalid'));
    return daemon.requestMemoryAction(action);
  });
  ipcMain.handle('live:toggle', (event) => {
    if (isTrustedSender(event)) toggleLive();
  });
  ipcMain.handle('live:new-conversation', (event) => {
    if (isTrustedSender(event)) newConversation();
  });
  ipcMain.handle('live:stop', (event) => {
    if (isTrustedSender(event)) stopLive();
  });
  // 【補足】通話中にツール実行の許可待ち（pendingPermission）が発生したとき、ブラウザの Web Shell で
  // 該当セッションを開いてユーザーに許可／拒否させる。
  ipcMain.handle('live:open-web-shell-permission', async (event) => {
    if (!isTrustedSender(event) || !live.pendingPermission) return;
    const url = daemon.getWebShellSessionUrl(live.pendingPermission);
    if (url) await shell.openExternal(url);
  });
  // 【補足】マイクのミュート切替。ローカル状態とレンダラーの録音設定を即時に更新してから、
  // 入力・出力の両ミュート状態をまとめてデーモンへ通知する（楽観的更新）。
  ipcMain.handle('live:set-input-muted', (event, muted: unknown) => {
    if (!isTrustedSender(event) || typeof muted !== 'boolean') return;
    const outputMuted = live.outputMuted ?? false;
    live = { ...live, inputMuted: muted };
    sendRendererCommand('live:audio:set-capture', {
      enabled:
        !audioTransportFailed && shouldCaptureLiveAudio(live, isHostReady()),
      muted,
      epoch: daemon.getEpoch(),
    });
    sendRequiredAction({
      type: 'host.action',
      action: 'mute',
      inputMuted: muted,
      outputMuted,
      epoch: daemon.getEpoch(),
    });
    publishState();
  });
  // 【補足】レンダラーが応答音声（outputId で識別）の再生を開始／完了したことの通知。現在の epoch の
  // ものだけをデーモンへ受領通知として転送する。デーモンはこれで発話の進行（話し終わり等）を把握する【推測】。
  ipcMain.on('live:audio:playback-started', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof value !== 'object' ||
      value === null ||
      !('epoch' in value) ||
      !('outputId' in value) ||
      typeof value.epoch !== 'number' ||
      !Number.isSafeInteger(value.epoch) ||
      value.epoch !== daemon.getEpoch() ||
      typeof value.outputId !== 'number' ||
      !Number.isSafeInteger(value.outputId) ||
      value.outputId < 0
    ) {
      return;
    }
    const epoch = value.epoch;
    const outputId = value.outputId;
    sendRequiredPlaybackReceipt('playback_started', () =>
      daemon.sendPlaybackStarted(epoch, outputId),
    );
  });

  ipcMain.on('live:audio:playback-completed', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof value !== 'object' ||
      value === null ||
      !('epoch' in value) ||
      !('outputId' in value) ||
      typeof value.epoch !== 'number' ||
      !Number.isSafeInteger(value.epoch) ||
      value.epoch !== daemon.getEpoch() ||
      typeof value.outputId !== 'number' ||
      !Number.isSafeInteger(value.outputId) ||
      value.outputId < 0
    ) {
      return;
    }
    const epoch = value.epoch;
    const outputId = value.outputId;
    sendRequiredPlaybackReceipt('playback_completed', () =>
      daemon.sendPlaybackCompleted(epoch, outputId),
    );
  });

  ipcMain.handle('live:set-output-muted', (event, muted: unknown) => {
    if (!isTrustedSender(event) || typeof muted !== 'boolean') return;
    const inputMuted = live.inputMuted ?? false;
    live = { ...live, outputMuted: muted };
    sendRendererCommand('live:audio:set-output-muted', muted);
    sendRequiredAction({
      type: 'host.action',
      action: 'mute',
      inputMuted,
      outputMuted: muted,
      epoch: daemon.getEpoch(),
    });
    publishState();
  });
  // 【補足】映像ソース（screen / camera）の切替要求。手順:
  //   1. 送信元・値・変更可能状態を検証し、送る必要が無ければ終了
  //   2. 世代番号付きの保留要求（pendingVisualSourceChange）を作る
  //   3. カメラで権限が無ければ権限ダイアログを出して待つ（拒否なら終了）。
  //      画面なら必要なアクセシビリティ／画面収録権限を要求する（結果は AppshotReadinessMonitor 経由で届く）
  //   4. await 中に別の要求・通話変更・epoch 変更が無かったことを確認してから applyPendingVisualSourceChange()
  ipcMain.handle('live:set-visual-source', async (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      quitState !== undefined ||
      (value !== 'screen' && value !== 'camera') ||
      !visualInput ||
      !canChangeLiveVisualInput(live, visualInput, connection.phase === 'ready')
    ) {
      return;
    }
    const source = value as VisualSource;
    if (
      !shouldRequestVisualSourceChange(
        visualInput.source,
        source,
        pendingVisualSourceChange?.source,
      )
    ) {
      return;
    }
    const pending = {
      source,
      generation: ++visualSourceChangeGeneration,
      ...(live.callId ? { callId: live.callId } : {}),
      epoch: daemon.getEpoch(),
      sent: false,
    };
    pendingVisualSourceChange = pending;
    writeLiveDiagnostic('visual_source_requested', {
      epoch: pending.epoch,
      source,
      waitingForPermission: !visualSourceReady(source),
    });
    if (
      source === 'camera' &&
      permissions.camera !== 'granted' &&
      !(await requestCameraPermission(false))
    ) {
      return;
    }
    if (source === 'screen') {
      appshotReadiness.refresh();
      if (
        visualInput.mode !== 'live-feed' &&
        permissions.accessibility !== 'granted'
      ) {
        appshotReadiness.requestPermission('accessibility');
      }
      if (permissions.screenRecording !== 'granted') {
        appshotReadiness.requestPermission('screenRecording');
      }
    }
    if (
      pending.generation !== visualSourceChangeGeneration ||
      !isTrustedSender(event) ||
      live.callId !== pending.callId ||
      daemon.getEpoch() !== pending.epoch
    ) {
      return;
    }
    applyPendingVisualSourceChange();
  });
  // 【補足】映像モード（on-demand: 必要時に 1 枚取得 / live-feed: 一定間隔で連続送信）の切替。
  // 画面の on-demand にはアクセシビリティ権限が必要なので、無ければ要求してエラーを返す。
  ipcMain.handle('live:set-visual-mode', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      (value !== 'on-demand' && value !== 'live-feed') ||
      !visualInput ||
      !canChangeLiveVisualInput(live, visualInput, connection.phase === 'ready')
    ) {
      return;
    }
    const mode = value as VisualMode;
    const epoch = daemon.getEpoch();
    if (
      mode === 'on-demand' &&
      visualInput.source === 'screen' &&
      !visualSourceReady('screen', mode)
    ) {
      appshotReadiness.requestPermission('accessibility');
      if (!visualSourceReady('screen', mode))
        throw new Error(liveMessage('runtime.accessibilityPermission'));
    }
    try {
      if (!daemon.sendVisualSettings({ mode }, epoch)) throw new Error();
    } catch {
      writeLiveDiagnostic('visual_mode_rejected', { epoch, mode });
      throw new Error(liveMessage('host.error.visualSettingsFailed'));
    }
    writeLiveDiagnostic('visual_mode_requested', { epoch, mode });
  });
  // 【補足】キャプチャ対象ディスプレイの選択。デーモンがディスプレイ単位キャプチャ（displayCaptureV1）に
  // 対応している場合のみ。'primary' か、実在するディスプレイ ID（小文字に正規化）だけを受け付ける。
  ipcMain.handle('live:set-screen-display', (event, id: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      quitState !== undefined ||
      !isScreenDisplayId(id) ||
      !visualInput ||
      connection.displayCaptureV1 !== true ||
      !canChangeLiveVisualInput(live, visualInput, connection.phase === 'ready')
    )
      throw new Error(liveMessage('host.error.visualSettingsFailed'));
    refreshScreenDisplays();
    const selected = id.toLowerCase();
    if (
      selected !== 'primary' &&
      !screenDisplays.some((display) => display.id === selected)
    )
      throw new Error(liveMessage('host.error.displayUnavailable'));
    if (
      !daemon.sendVisualSettings(
        { screenDisplayId: selected },
        daemon.getEpoch(),
      )
    )
      throw new Error(liveMessage('host.error.visualSettingsFailed'));
  });
  // 【補足】セットアップ画面からの権限要求。マイクは askForMediaAccess で OS ダイアログを出し、
  // 待機中にネイティブ機能が作り直されていないか世代番号で確認してから反映する（拒否ならシステム設定を開く）。
  // カメラは requestCameraPermission()、アクセシビリティ／画面収録はネイティブアドオン経由で要求する。
  ipcMain.handle(
    'live:request-permission',
    async (event, permission: unknown) => {
      if (
        !isTrustedSender(event) ||
        !nativeServicesActive ||
        quitState !== undefined ||
        typeof permission !== 'string'
      ) {
        return;
      }
      if (permission === 'microphone') {
        const generation = nativeServiceGeneration;
        const granted = await systemPreferences.askForMediaAccess('microphone');
        if (
          generation !== nativeServiceGeneration ||
          !nativeServicesActive ||
          quitState !== undefined ||
          !isTrustedSender(event)
        )
          return;
        permissions.microphone = granted ? 'granted' : microphonePermission();
        selfChecks.audioInput = false;
        failClosedForReadinessLoss();
        sendRendererCommand('live:audio:initialize', granted);
        if (!granted) {
          void shell.openExternal(
            'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
          );
        }
        publishState();
        scheduleReadinessReconnect();
        return;
      }
      if (permission === 'camera') {
        await requestCameraPermission();
        return;
      }
      if (permission === 'accessibility' || permission === 'screenRecording') {
        appshotReadiness.requestPermission(permission);
      }
    },
  );
  ipcMain.handle('live:get-state', (event) => {
    if (!isTrustedSender(event))
      throw new Error(liveMessage('host.error.untrusted'));
    return publicState();
  });

  // 【補足】レンダラーで録音したマイク音声フレーム（PCM16）の受信。高頻度で届くので ipcMain.on（応答なし）。
  // ArrayBuffer.isView で型付き配列であることを確認し、同じメモリを Uint8Array として見直して
  // （コピーせずに）フレーム検証後にデーモンへ送る。送信が拒否されたら音声障害として再チェックする。
  ipcMain.on('live:audio:input', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !nativeServicesActive ||
      !rendererEventsEnabled ||
      audioTransportFailed ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.epoch !== 'number' ||
      !Number.isSafeInteger(record.epoch) ||
      record.epoch < 0 ||
      !ArrayBuffer.isView(record.pcm16)
    ) {
      return;
    }
    const valueView = record.pcm16;
    const frame = new Uint8Array(
      valueView.buffer,
      valueView.byteOffset,
      valueView.byteLength,
    );
    if (isValidInputAudioFrame(frame)) {
      appendHostInputAudio(frame, record.epoch);
      if (!daemon.sendAudio(frame, record.epoch)) {
        failAudioAndRecheck('audio_transport_rejected');
      }
    }
  });
  // 【補足】カメラのライブフィード用フレーム（JPEG base64）の受信。カメラかつ live-feed モードで
  // 映像キャプチャ中、かつ現在の epoch のものだけをデーモンへ送る。
  ipcMain.on('live:camera:frame', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !nativeServicesActive ||
      !rendererEventsEnabled ||
      visualInput?.source !== 'camera' ||
      visualInput.mode !== 'live-feed' ||
      !shouldCaptureLiveVisual(live, visualInput) ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.epoch !== 'number' ||
      !Number.isSafeInteger(record.epoch) ||
      record.epoch !== daemon.getEpoch() ||
      typeof record.image !== 'string' ||
      !isValidInputImageFrame(record.image)
    ) {
      return;
    }
    const sent = daemon.sendVisualFrame('camera', record.image, record.epoch);
    const nextError = sent ? undefined : 'camera_transport_rejected';
    const stateChanged = visualReady !== sent || visualError !== nextError;
    visualReady = sent;
    visualError = nextError;
    writeLiveDiagnostic('visual_frame_sent', {
      epoch: record.epoch,
      source: 'camera',
      bytes: Buffer.byteLength(record.image, 'base64'),
      ...(diagnosticsEnabled
        ? {
            frameHash: createHash('sha256')
              .update(Buffer.from(record.image, 'base64'))
              .digest('hex')
              .slice(0, 16),
          }
        : {}),
      sent,
    });
    if (stateChanged) publishState();
  });
  ipcMain.on('live:camera:ready', (event, epoch: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      visualInput?.source !== 'camera' ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch !== daemon.getEpoch() ||
      !shouldOpenCameraPreview()
    ) {
      return;
    }
    visualReady = true;
    visualError = undefined;
    publishState();
    dispatchNextCameraSnapshot();
  });
  // 【補足】カメラ静止画の取得結果。requestId で待機中の Promise を探し、画像・サイズ・（保存用）
  // アセット画像・epoch を検証できれば resolve、そうでなければエラーコードで reject する。
  // どちらの場合もキューの次の要求を送る。
  ipcMain.on('live:camera:snapshot-result', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    const requestId = record.requestId;
    if (typeof requestId !== 'string') return;
    const pending = pendingCameraSnapshots.get(requestId);
    if (!pending) return;
    pendingCameraSnapshots.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    if (
      record.success === true &&
      typeof record.image === 'string' &&
      isValidInputImageFrame(record.image) &&
      typeof record.width === 'number' &&
      Number.isSafeInteger(record.width) &&
      record.width > 0 &&
      typeof record.height === 'number' &&
      Number.isSafeInteger(record.height) &&
      record.height > 0 &&
      (pending.options.persistAsset === false ||
        (typeof record.assetImage === 'string' &&
          isValidCameraSnapshotAsset(record.assetImage))) &&
      pending.epoch === daemon.getEpoch()
    ) {
      pending.resolve({
        epoch: pending.epoch,
        image: record.image,
        width: record.width,
        height: record.height,
        ...(pending.options.persistAsset !== false
          ? { assetImage: record.assetImage as string }
          : {}),
      });
      dispatchNextCameraSnapshot();
      return;
    }
    const code =
      typeof record.error === 'string'
        ? record.error.slice(0, 128)
        : 'camera_snapshot_failed';
    pending.reject(new Error(code));
    dispatchNextCameraSnapshot();
  });
  ipcMain.on('live:camera:capture-error', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !nativeServicesActive ||
      !rendererEventsEnabled
    )
      return;
    const code =
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).code === 'string'
        ? String((value as Record<string, unknown>).code).slice(0, 128)
        : 'camera_unavailable';
    writeLiveDiagnostic('camera_capture_error', { code });
    permissions.camera = cameraPermission();
    rejectCameraSnapshots(new Error(code));
    if (visualInput?.source === 'camera') {
      failClosedForReadinessLoss();
    }
    visualReady = false;
    visualError = code;
    sendRendererCommand('live:camera:set-capture', { enabled: false });
    showOverlay();
    publishState();
  });
  // 【補足】レンダラー側（カメラ／音声エンジン）の診断イベントを、メインプロセスの診断ログへ中継する。
  ipcMain.on('live:camera:diagnostic', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.event !== 'string' ||
      record.event.length > 128 ||
      typeof record.details !== 'object' ||
      record.details === null ||
      Array.isArray(record.details)
    ) {
      return;
    }
    writeLiveDiagnostic(
      record.event,
      record.details as Record<string, unknown>,
    );
  });
  ipcMain.on('live:audio:diagnostic', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.event !== 'string' ||
      record.event.length > 128 ||
      typeof record.details !== 'object' ||
      record.details === null ||
      Array.isArray(record.details)
    ) {
      return;
    }
    writeLiveDiagnostic(
      record.event,
      record.details as Record<string, unknown>,
    );
  });
  // 【補足】レンダラーのマイク録音が実際に開始されたことの通知。現在の epoch で録音すべき状態なら
  // captureReadyEpoch を記録し、UI 上の状態を 'starting' から 'listening' に進める。
  ipcMain.on('live:audio:capture-ready', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return;
    }
    const epoch = (value as Record<string, unknown>).epoch;
    if (
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < 0 ||
      epoch !== daemon.getEpoch() ||
      audioTransportFailed ||
      !shouldCaptureLiveAudio(live, isHostReady())
    ) {
      return;
    }
    captureReadyEpoch = epoch;
    writeLiveDiagnostic('capture_ready_acknowledged', { epoch });
    publishState();
  });
  // 【補足】レンダラーの音声入出力デバイスの自己診断結果。両方 OK なら音声送信失敗フラグを解除し、
  // どちらか NG ならフェイルクローズ。結果が変わったときだけ再接続（readiness 再送）を予約する。
  ipcMain.on('live:audio:self-check', (event, value: unknown) => {
    if (
      !isTrustedSender(event) ||
      !nativeServicesActive ||
      !rendererEventsEnabled ||
      typeof value !== 'object' ||
      value === null
    ) {
      return;
    }
    const record = value as Record<string, unknown>;
    const nextInput = record.audioInput === true;
    const nextOutput = record.audioOutput === true;
    const changed =
      selfChecks.audioInput !== nextInput ||
      selfChecks.audioOutput !== nextOutput;
    selfChecks.audioInput = nextInput;
    selfChecks.audioOutput = nextOutput;
    if (nextInput && nextOutput) audioTransportFailed = false;
    else failClosedForReadinessLoss();
    publishState();
    if (changed) scheduleReadinessReconnect();
  });
  ipcMain.on('live:audio:capture-error', (event) => {
    if (isTrustedSender(event) && rendererEventsEnabled) {
      failAudioAndRecheck('audio_capture_error');
    }
  });
  ipcMain.on('live:audio:output-error', (event) => {
    if (isTrustedSender(event) && rendererEventsEnabled) {
      failAudioAndRecheck('audio_output_error');
    }
  });
  ipcMain.on('live:pointer-interactivity', (event, interactive: unknown) => {
    if (
      !isTrustedSender(event) ||
      !rendererEventsEnabled ||
      typeof interactive !== 'boolean'
    )
      return;
    pointerOverInteractive = interactive;
    syncPointerInteractivity();
  });
}

// 【補足】オーバーレイウィンドウを生成する（起動時と、レンダラー障害でウィンドウが壊れたときの復旧時）。
//   1. 初回は保存済み位置を読み、無ければカーソルのあるディスプレイの右下を既定位置にする
//   2. 'setup' レイアウトで配置し、各種状態をリセット
//   3. 枠なし・透明・最前面・タスクバー非表示の BrowserWindow を作る。webPreferences で
//      contextIsolation / sandbox を有効、nodeIntegration を無効にし、preload.cjs の API だけを公開
//   4. 全ワークスペース・フルスクリーン上にも表示し、初期状態はマウス透過
//   5. レンダラー障害イベントを OverlayRecoveryController に接続し、'did-finish-load' で準備完了処理
//      （位置調整・音声初期化・映像同期・状態送信）を行う
function createOverlay(): BrowserWindow {
  if (!desiredOverlayPosition) {
    const saved = readOverlayPosition(
      join(app.getPath('userData'), 'overlay-position.json'),
    );
    hasCustomOverlayPosition = saved !== undefined;
    desiredOverlayPosition =
      saved ??
      overlayPosition(
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
        OVERLAY_GEOMETRY.bounds.orb,
      );
  }
  const area = overlayWorkArea(desiredOverlayPosition);
  const position = hasCustomOverlayPosition
    ? clampOverlayPosition(
        desiredOverlayPosition,
        area,
        OVERLAY_GEOMETRY.bounds.setup,
      )
    : overlayPosition(area, OVERLAY_GEOMETRY.bounds.setup);
  overlayLayout = 'setup';
  overlayReady = false;
  rendererEventsEnabled = false;
  settingsOpen = false;
  overlayDrag = undefined;
  pointerInteractive = false;
  pointerOverInteractive = false;
  const window = new BrowserWindow({
    ...position,
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    title: 'Qwen Live Host',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      ...(diagnosticsEnabled
        ? { additionalArguments: ['--qwen-live-debug'] }
        : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  positionOverlay(position, 'window-created', window);
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  window.setIgnoreMouseEvents(true, { forward: true });
  window.on('blur', () => {
    if (window === overlay) resetOverlayInteraction(true);
  });
  window.on('move', () => {
    if (!diagnosticsEnabled || window !== overlay || window.isDestroyed())
      return;
    writeLiveDiagnostic('overlay_native_moved', {
      bounds: window.getBounds(),
      offset: { ...overlayOffset },
    });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  // 【補足】今回のロードで障害が起きていないか。障害が起きたロードでは 'did-finish-load' が来ても
  // 準備完了扱いにしない（壊れたページに状態を送らないため）。新しいロード開始でリセットされる。
  let rendererLoadHealthy = true;
  window.webContents.on('did-start-loading', () => {
    rendererLoadHealthy = true;
    if (window === overlay) {
      overlayReady = false;
      rendererEventsEnabled = false;
      resetOverlayInteraction();
    }
  });
  const handleFailure = (reason: OverlayFailureReason): void => {
    if (window !== overlay || quitting) return;
    rendererLoadHealthy = false;
    overlayRecovery.handleFailure(reason);
  };
  window.webContents.on('render-process-gone', (_event, details) => {
    writeLiveDiagnostic('renderer_process_gone', {
      reason: details.reason,
      exitCode: details.exitCode,
    });
    handleFailure('renderer_process_gone');
  });
  window.webContents.on('unresponsive', () => {
    handleFailure('renderer_unresponsive');
  });
  window.webContents.on('preload-error', (_event, _path, error) => {
    writeLiveDiagnostic('preload_failed', { kind: error.name });
    handleFailure('preload_failed');
  });
  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, _description, _url, isMainFrame) => {
      if (isRecoverableOverlayLoadFailure(errorCode, isMainFrame)) {
        handleFailure('renderer_load_failed');
      }
    },
  );
  window.once('ready-to-show', showOverlay);
  window.webContents.on('did-finish-load', () => {
    if (window !== overlay || !rendererLoadHealthy) return;
    overlayRecovery.markReady();
    rendererEventsEnabled = true;
    applyOverlayPosition('renderer-ready');
    overlayReady = true;
    sendRendererCommand('live:overlay-offset', overlayOffset);
    syncOutputAudioEndMarkerMode();
    if (nativeServicesActive) {
      sendRendererCommand(
        'live:audio:initialize',
        permissions.microphone === 'granted',
      );
      syncVisualCapture();
    }
    publishState();
  });
  void window.loadFile(join(__dirname, 'renderer', 'index.html'));
  return window;
}

// 【補足】OverlayRecoveryController の onRecover。ウィンドウが壊れていれば作り直し、生きていれば reload する。
function recoverOverlay(): void {
  if (quitting) return;
  if (!overlay || overlay.isDestroyed() || overlay.webContents.isDestroyed()) {
    overlay = createOverlay();
    return;
  }
  overlay.webContents.reload();
}

// 【補足】メニューバー（Tray）アイコンのパス。パッケージ済みなら Resources/live-host-icon.png
// （electron-builder.yml で dist/icon.png ← resources/icon.png をコピーしたもの）。開発時は
// app.getAppPath()（packages/live-host）の 1 つ上から electron/resources/brands/qwen-code/icon.png を参照する。
// 【推測】このチェックアウトには packages/electron が存在しないため、開発時はアイコンが空になる可能性がある。
function trayIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'live-host-icon.png')
    : join(
        app.getAppPath(),
        '..',
        'electron',
        'resources',
        'brands',
        'qwen-code',
        'icon.png',
      );
}

// 【補足】トレイメニュー（表示・開始・新しい会話・停止・終了）とツールチップを現在の状態で作り直す。
// publishState() のたびに呼ばれ、各項目の有効／無効が状態に追従する。stateLabels は
// Record<状態, メッセージキー> 型で、すべての状態にラベルがあることをコンパイル時に保証している。
function rebuildTrayMenu(): void {
  if (!tray) return;
  const effectiveLive = effectiveLiveStatus();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: liveText(language, 'tray.show'), click: showOverlay },
      {
        label: liveText(language, 'tray.start'),
        enabled: effectiveLive.available && !isActiveLiveCall(live),
        click: toggleLive,
      },
      {
        label: liveText(language, 'tray.new'),
        enabled: effectiveLive.available,
        click: newConversation,
      },
      {
        label: liveText(language, 'tray.stop'),
        enabled: isActiveLiveCall(live),
        click: stopLive,
      },
      { type: 'separator' },
      {
        label: liveText(language, 'tray.quit'),
        click: () => {
          void quitHost().catch(() => undefined);
        },
      },
    ]),
  );
  const stateLabels: Record<LiveStatus['state'], LiveMessageKey> = {
    idle: 'ui.ready',
    starting: 'ui.starting',
    listening: 'ui.listening',
    thinking: 'ui.thinking',
    speaking: 'ui.speaking',
    stopping: 'ui.stopping',
    error: 'ui.callEnded',
    unavailable: 'ui.unavailable',
  };
  tray.setToolTip(
    liveText(language, 'tray.tooltip', {
      state: liveText(language, stateLabels[effectiveLive.state]),
    }),
  );
}

// 【補足】Tray を作る。setTemplateImage(true) で macOS のダーク／ライトに合わせてアイコン色が自動調整される。
function createTray(): void {
  const icon = nativeImage
    .createFromPath(trayIconPath())
    .resize({ width: 18, height: 18 });
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.on('click', showOverlay);
  rebuildTrayMenu();
}

// 【補足】アプリのライフサイクルイベント:
// - 'second-instance': 二重起動されたら既存インスタンスのオーバーレイを表示する
// - 'window-all-closed': 空ハンドラを登録して、ウィンドウが全部閉じてもアプリを終了させない（常駐アプリ）
// - 'before-quit': デーモンの承認（quitApproved）が無い終了（Cmd+Q 等）はいったん止めて quitHost() に回す。
//   承認済みならネイティブ機能停止・デーモン切断・キャプチャサービスとサブエージェント窓の破棄を行う
app.on('second-instance', showOverlay);
app.on('window-all-closed', () => {});
app.on('before-quit', (event) => {
  if (!quitApproved) {
    event.preventDefault();
    void quitHost().catch(() => undefined);
    return;
  }
  quitting = true;
  writeLiveDiagnostic('host_before_quit');
  overlayRecovery?.stop();
  deactivateNativeServices();
  daemon?.stop();
  appshotCapture?.dispose();
  subagents?.dispose();
});

// 【補足】Electron の初期化完了後の起動処理。順序:
//   1. テーマ・言語のキャッシュを読み込む
//   2. Dock に出さない常駐アプリ（'accessory'）にし、IPC を登録
//   3. オーバーレイ復旧コントローラ → オーバーレイ → サブエージェント窓 → ディスプレイ監視 → Tray を生成
//   4. グローバルショートカット・appshot 準備状態監視・キャプチャサービスを生成
//   5. LiveDaemonConnection を生成してコールバックを接続し、daemon.start() でデーモン探索・接続を開始
// `void promise` は Promise を待たないことを明示する書き方（未処理 Promise の lint 警告を避ける）。
void app.whenReady().then(() => {
  theme = readHostTheme(join(app.getPath('userData'), 'theme.json'));
  nativeTheme.themeSource = theme;
  nativeTheme.on('updated', () => {
    if (!quitApproved) publishState();
  });
  language = readHostLanguage(join(app.getPath('userData'), 'language.json'));
  writeLiveDiagnostic('host_started', {
    pid: process.pid,
    parentPid: process.ppid,
    version: app.getVersion(),
  });
  app.setActivationPolicy('accessory');
  registerIpc();
  // 【補足】レンダラー障害時: イベント受付を止め、操作状態をリセットし、音声を止めて再チェックを予約する。
  // 復旧（recoverOverlay）は 500ms 後に OverlayRecoveryController が実行する。
  overlayRecovery = new OverlayRecoveryController((reason) => {
    rendererEventsEnabled = false;
    resetOverlayInteraction();
    failAudioAndRecheck(reason);
    overlayReady = false;
  }, recoverOverlay);
  overlay = createOverlay();
  subagents = new SubagentsWindows({
    baseDirectory: __dirname,
    anchor: subagentsAnchor,
    hoverRegions: subagentsHoverRegions,
    requestControl: async (request, instanceId) =>
      daemon?.requestSubagents(request, instanceId) ?? {
        type: 'error',
        code: 'unavailable',
      },
  });
  screen.on('display-added', (_event, display) => {
    handleDisplayChange('display-added', display);
  });
  screen.on('display-removed', (_event, display) => {
    handleDisplayChange('display-removed', display);
  });
  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    handleDisplayChange('display-metrics-changed', display, changedMetrics);
  });
  createTray();

  // 【補足】グローバルショートカット。押されたら toggleLive()。登録状態（healthy）が変わったら
  // 自己診断に反映し、失われたらフェイルクローズ、変化があれば再接続を予約する。
  shortcut = new LiveGlobalShortcut(globalShortcut, toggleLive, (state) => {
    const changed = selfChecks.globalShortcut !== state.healthy;
    selfChecks.globalShortcut = state.healthy;
    if (!state.healthy) failClosedForReadinessLoss();
    publishState();
    if (changed) scheduleReadinessReconnect();
  });

  // 【補足】アクセシビリティ／画面収録権限と appshot 自己診断の監視結果を反映する。
  // 保留中の画面ソース切替を再評価し、画面ソース使用中に使えなくなったらフェイルクローズ、
  // 変化があれば 'visual' 理由で再接続を予約する。
  appshotReadiness = new AppshotReadinessMonitor((state) => {
    if (!nativeServicesActive) return;
    const changed =
      permissions.accessibility !== state.accessibility ||
      permissions.screenRecording !== state.screenRecording ||
      selfChecks.appshot !== state.appshot;
    permissions.accessibility = state.accessibility;
    permissions.screenRecording = state.screenRecording;
    selfChecks.appshot = state.appshot;
    if (pendingVisualSourceChange?.source === 'screen') {
      applyPendingVisualSourceChange();
    }
    if (visualInput?.source !== 'camera' && !visualSourceReady('screen')) {
      failClosedForReadinessLoss();
    }
    publishState();
    if (changed && visualInput?.source !== 'camera') {
      scheduleReadinessReconnect('visual');
    }
  });
  appshotCapture = new AppshotCaptureService();
  refreshScreenDisplays();

  // 【補足】デーモン接続とそのコールバック群:
  // - onSubagents: サブエージェント状況の更新をサブエージェント窓へ渡す
  // - getReadiness: 接続（hello）や映像設定送信時に、ホストの権限・自己診断をデーモンへ報告するため
  // - onSnapshot: 接続フェーズや状態の変化（下記参照）
  // - onOutputAudio / onOutputAudioFinished / onClearOutput: 応答音声の再生・終端・中断（割り込み時など）
  // - setShortcut: デーモン側からのショートカット変更要求
  // - captureVisual: オンデマンド映像取得（captureOnDemandVisual）
  daemon = new LiveDaemonConnection(app.getVersion(), {
    onSubagents: (snapshot) => {
      connection = { ...connection, subagentsV1: snapshot };
      subagents?.update(
        language,
        connection.phase === 'ready',
        snapshot,
        connection.instanceId,
        connection.subagentsControlV1 === true,
      );
    },
    getReadiness: () => ({
      permissions: { ...permissions },
      selfChecks: { ...selfChecks },
    }),
    // 【補足】接続スナップショット受信時の処理:
    //   1. デーモンの言語設定が変わっていればローカルキャッシュ（language.json）に保存
    //   2. 'ready' なら映像設定を取り込み（変わっていればローカル映像を止める）、反映済みの保留切替を解除
    //   3. 'ready' 以外なら操作状態・保留切替・映像をリセット
    //   4. フェーズに応じてネイティブ機能を起動／停止。停止時は Live を利用不可（非互換なら
    //      'host_version'、それ以外は 'host_disconnected'）にする
    //   5. 通話状態があれば applyLiveStatus()、なければ publishState()
    onSnapshot: (snapshot) => {
      writeLiveDiagnostic('daemon_connection', {
        phase: snapshot.phase,
        ...(snapshot.error ? { error: snapshot.error } : {}),
        ...(snapshot.visualInput
          ? {
              visualSource: snapshot.visualInput.source,
              visualMode: snapshot.visualInput.mode,
            }
          : {}),
      });
      connection = snapshot;
      if (
        snapshot.phase === 'ready' &&
        snapshot.uiLanguageV1 &&
        language !== snapshot.uiLanguageV1.language
      ) {
        language = snapshot.uiLanguageV1.language;
        try {
          saveHostLanguage(
            join(app.getPath('userData'), 'language.json'),
            language,
          );
        } catch {
          writeLiveDiagnostic('language_cache_save_failed');
        }
      }
      syncOutputAudioEndMarkerMode();
      if (snapshot.phase === 'ready') {
        if (!sameVisualInput(visualInput, snapshot.visualInput)) {
          stopLocalVisual();
        }
        visualInput = snapshot.visualInput;
        if (
          pendingVisualSourceChange &&
          snapshot.visualInput?.source === pendingVisualSourceChange.source
        ) {
          pendingVisualSourceChange = undefined;
        }
      }
      if (snapshot.phase !== 'ready') {
        resetOverlayInteraction();
        pendingVisualSourceChange = undefined;
        stopLocalVisual();
      }
      if (shouldActivateNativeServices(snapshot.phase)) {
        activateNativeServices();
      }
      if (shouldDeactivateNativeServices(snapshot.phase)) {
        deactivateNativeServices();
        live = {
          ...live,
          available: false,
          state: 'unavailable',
          blocker:
            snapshot.phase === 'incompatible'
              ? 'host_version'
              : 'host_disconnected',
        };
      }
      if (snapshot.status) applyLiveStatus(snapshot.status);
      else publishState();
    },
    // 【補足】応答音声チャンクの受信。ネイティブ機能有効・出力ミュートでない・現在の epoch の場合のみ
    // レンダラーへ再生を指示する（古い通話の音声が遅れて届いても鳴らさない）。
    onOutputAudio: ({ audio, epoch, outputId }) => {
      if (
        nativeServicesActive &&
        !live.outputMuted &&
        epoch === daemon.getEpoch()
      ) {
        appendHostAudio(audio, epoch);
        writeLiveDiagnostic('output_frame_received', {
          epoch,
          outputId,
          bytes: audio.byteLength,
        });
        sendRendererCommand('live:audio:play', { audio, epoch, outputId });
      }
    },
    onOutputAudioFinished: ({ epoch, outputId }) => {
      if (
        !nativeServicesActive ||
        !isActiveLiveCall(live) ||
        live.outputMuted ||
        epoch !== daemon.getEpoch()
      ) {
        return;
      }
      writeLiveDiagnostic('output_audio_finished_received', {
        epoch,
        outputId,
      });
      sendRendererCommand('live:audio:output-finished', { epoch, outputId });
    },
    onClearOutput: () => {
      closeHostAudioCapture('clear_output');
      writeLiveDiagnostic('clear_output_received', {
        epoch: daemon.getEpoch(),
      });
      sendRendererCommand('live:audio:clear');
    },
    setShortcut: (accelerator) => {
      if (!nativeServicesActive) {
        return {
          success: false,
          error: liveMessage('host.error.notReady'),
        };
      }
      const state = shortcut.replace(accelerator);
      return {
        success: state.healthy,
        ...(state.error ? { error: state.error } : {}),
      };
    },
    captureVisual: captureOnDemandVisual,
  });

  daemon.start();
});

// 【補足】アプリが再アクティブ化されたとき（Finder から再度開かれた等）に、権限状態を確認し直してオーバーレイを表示する。
app.on('activate', () => {
  if (!quitting) {
    appshotReadiness?.refresh();
    showOverlay();
  }
});
