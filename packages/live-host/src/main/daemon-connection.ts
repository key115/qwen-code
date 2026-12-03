// 【補足】このファイルの役割: Live Host（Electron のメインプロセス）とデーモン（qwen-live / qwen serve）との
// WebSocket 接続（/live/host）を管理する LiveDaemonConnection を定義する。
// - src/main/index.ts で new LiveDaemonConnection(app.getVersion(), callbacks) として 1 つだけ作られる。
// - discovery.ts の DiscoveryMonitor でディスカバリーファイルを監視し、デーモンの URL・トークンが変わるたびに接続し直す。
// - 接続後は host.hello → host.welcome のハンドシェイクを行い、以降はテキストフレーム（JSON の制御メッセージ）と
//   バイナリフレーム（音声 PCM）をやり取りする。メッセージ形式と上限値は src/shared/protocol.ts に定義されている。
// - デーモン側の相手は packages/cli/src/serve/live/live-host-coordinator.ts（または packages/qwen-live の同名ファイル）。
// 重要な概念:
// - epoch: デーモンが採番する通話の世代番号。古い epoch の音声・映像・要求は破棄する
// - welcomed: welcome を受け取りハンドシェイクが完了したか。完了前は hello 以外を送らない
// - 状態は ConnectionSnapshot として onSnapshot コールバックで index.ts へ通知される
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  isLiveLanguage,
  liveMessage,
  liveText,
  displayLiveMessage,
  type LiveLanguage,
} from '@qwen-code/qwen-live/i18n';
import WebSocket, { type RawData } from 'ws';
import {
  MAX_SUBAGENTS_CONTROL_BYTES,
  parseSubagentsControlRequest,
  parseSubagentsControlResult,
  type SubagentsControlRequest,
  type SubagentsControlResult,
  type SubagentsSnapshot,
} from '@qwen-code/qwen-live/subagents';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_PROTOCOL_VERSION,
  MAX_CONTROL_FRAME_BYTES,
  MAX_INPUT_AUDIO_WIRE_FRAME_BYTES,
  MAX_OUTPUT_AUDIO_WIRE_FRAME_BYTES,
  MAX_SOCKET_BUFFERED_BYTES,
  decodeOutputAudioFrame,
  encodeInputAudioFrame,
  encodeHostControlMessage,
  isValidInputImageFrame,
  isScreenDisplayId,
  parseDaemonControlMessage,
  parseMemoryAction,
  type DaemonControlMessage,
  type HostAction,
  type HostCapabilities,
  type HostPermissions,
  type HostSelfChecks,
  type HostControlMessage,
  type LiveStatus,
  type MemoryAction,
  type MemoryState,
  type OutputAudioFrame,
  type PlaybackIdentity,
  type VisualInput,
  type VisualSource,
  type UiLanguageState,
} from '../shared/protocol.ts';
import {
  buildHostWebSocketUrl,
  buildWebShellSessionUrl,
  DiscoveryMonitor,
  resolveDiscoveryPath,
  type DiscoveryResult,
  type LiveDiscoveryRecord,
} from './discovery.ts';
import { BoundedReconnectPolicy } from './reconnect-policy.ts';

// 【補足】HANDSHAKE_TIMEOUT_MS: 接続から welcome 受信までの上限。DEFAULT_HEARTBEAT_INTERVAL_MS: welcome で間隔を受け取るまでの既定値。
// EXHAUSTED_RETRY_DELAY_MS: 再接続ポリシーの試行回数を使い切った後、改めて接続を試みるまでの待ち時間。
// QUIT_TIMEOUT_MS: 終了要求（/live/quit や stop アクション）の応答待ちの上限。
const HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const EXHAUSTED_RETRY_DELAY_MS = 30_000;
const QUIT_TIMEOUT_MS = 75_000;

// 【補足】接続の段階。disconnected（未接続）→ connecting（接続中）→ ready（welcome 受信済み）。
// incompatible はプロトコルバージョン不一致、error はディスカバリー不正・認証失敗・再接続断念など。
export type ConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'ready'
  | 'incompatible'
  | 'error';

// 【補足】index.ts（UI・トレイ・権限処理）へ通知する接続状態のスナップショット。
// *V1 の項目はデーモンが対応している拡張機能（welcome で通知される）とその状態。instanceId はデーモンのインスタンスノンス。
export type ConnectionSnapshot = {
  phase: ConnectionPhase;
  error?: string;
  visualSettingsError?: string;
  capabilities?: HostCapabilities;
  visualInput?: VisualInput;
  memory?: MemoryState;
  uiLanguageV1?: UiLanguageState;
  subagentsV1?: SubagentsSnapshot;
  subagentsControlV1?: true;
  displayCaptureV1?: true;
  instanceId?: string;
  status?: LiveStatus;
};

// 【補足】Host 側の準備状態（macOS の権限と自己診断結果）。hello や visual_settings でデーモンへ送る。
export type HostReadiness = {
  permissions: HostPermissions;
  selfChecks: HostSelfChecks;
};

// 【補足】制御メッセージを送ってよいかの判定。ソケットが開いていて、hello 以外はハンドシェイク完了後であり、
// 送信バッファ（bufferedAmount）が上限以下であること。バッファ超過時は送らずに捨てて、メモリが溜まり続けるのを防ぐ。
// `Parameters<typeof f>[0]` は関数 f の第 1 引数の型を取り出す型演算。
export function canSendHostControlMessage(
  message: Parameters<typeof encodeHostControlMessage>[0],
  socketOpen: boolean,
  welcomed: boolean,
  bufferedAmount: number,
): boolean {
  return (
    socketOpen &&
    (message.type === 'host.hello' || welcomed) &&
    bufferedAmount <= MAX_SOCKET_BUFFERED_BYTES
  );
}

// 【補足】index.ts が渡すコールバック群。デーモンからの受信内容（スナップショット、音声、再生終了、出力クリア、
// サブエージェント）の通知と、デーモンから依頼される処理（ショートカット変更、映像キャプチャ）の実行を担う。
// `?:` 付きは任意（未指定なら対応する要求に失敗を返す）。
type ConnectionCallbacks = {
  getReadiness: () => HostReadiness;
  onSnapshot: (snapshot: ConnectionSnapshot) => void;
  onSubagents?: (snapshot: SubagentsSnapshot) => void;
  onOutputAudio: (frame: OutputAudioFrame) => void;
  onOutputAudioFinished: (identity: PlaybackIdentity) => void;
  onClearOutput: () => void;
  setShortcut?: (shortcut: string) => { success: boolean; error?: string };
  captureVisual?: (request: {
    source: VisualSource;
    screenScope?: 'display';
    screenDisplayId?: string;
    snapshotWidth?: number;
    snapshotHeight?: number;
    persistAsset?: boolean;
  }) => Promise<{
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
  }>;
};

// 【補足】キャプチャ失敗時にデーモンへ返すエラーメッセージの最大文字数。
const MAX_VISUAL_CAPTURE_ERROR_CHARS = 1_024;

// 【補足】captureVisual コールバックが返す Promise の中身の型を取り出したもの
// （NonNullable で undefined を除き、ReturnType で戻り値型、Awaited で Promise を剥がす）。
type VisualCapture = Awaited<
  ReturnType<NonNullable<ConnectionCallbacks['captureVisual']>>
>;

// 【補足】キャプチャ結果をデーモンへ返す host.visual_capture_result メッセージを作る。
// 画面（screen）ならアプリ名・ウィンドウタイトル・アクセシビリティテキストを含め、カメラなら画像のみ。
// JSON にしたときに MAX_CONTROL_FRAME_BYTES を超える場合は、アクセシビリティテキストを二分探索で
// 収まる最大の長さまで切り詰める。テキストを空にしても収まらなければ（画像が大きすぎる）エラーにする。
function visualCaptureResultMessage(
  requestId: string,
  result: VisualCapture,
): HostControlMessage {
  const message = (accessibilityText?: string): HostControlMessage =>
    result.source === 'screen'
      ? {
          type: 'host.visual_capture_result',
          requestId,
          success: true,
          source: 'screen',
          ...(result.screenScope === 'display'
            ? { screenScope: 'display' as const, displayId: result.displayId }
            : {}),
          image: result.image,
          width: result.width,
          height: result.height,
          appName: result.appName ?? 'Unknown',
          ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
          accessibilityText: accessibilityText ?? '',
          ...(result.screenshotPath
            ? { screenshotPath: result.screenshotPath }
            : {}),
        }
      : {
          type: 'host.visual_capture_result',
          requestId,
          success: true,
          source: 'camera',
          image: result.image,
          width: result.width,
          height: result.height,
          ...(result.screenshotPath
            ? { screenshotPath: result.screenshotPath }
            : {}),
        };
  const fits = (candidate: HostControlMessage) =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') <=
    MAX_CONTROL_FRAME_BYTES;
  const accessibilityText = result.accessibilityText ?? '';
  if (fits(message(accessibilityText))) return message(accessibilityText);
  let lower = 0;
  let upper = accessibilityText.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (fits(message(accessibilityText.slice(0, middle)))) lower = middle;
    else upper = middle - 1;
  }
  const bounded = message(accessibilityText.slice(0, lower));
  if (!fits(bounded)) {
    throw new Error(liveMessage('host.error.captureTooLarge'));
  }
  return bounded;
}

// 【補足】ws ライブラリの受信データ（Buffer / ArrayBuffer / 分割フレームの Buffer 配列）を 1 つの Buffer にまとめる。
function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  throw new Error('Unsupported WebSocket frame representation');
}

// 【補足】デーモンとの接続を 1 本だけ保持し、接続・再接続・ハンドシェイク・ハートビート・各種要求応答を管理するクラス。
// 主なフィールド:
// - hostInstanceNonce: この Host プロセス固有の乱数。hello で送り、デーモンが Host のインスタンスを識別する
// - currentRecord / currentSignature: 現在の接続先（ディスカバリー情報）とその要約
// - socket: 現在の WebSocket。各イベントハンドラーは `socket !== this.socket` で古いソケットのイベントを無視する
// - intentionalClose: 自分から閉じた（再接続不要な）切断かどうか
// - pendingLanguageRequest / pendingMemoryRequest: 応答待ちの要求（同時に 1 件まで。requestId で応答と対応付ける）
// - pendingVisualSelection: デーモンへ送ったが、まだ host.state で反映が確認できていない映像入力の設定
// - shutdownTarget / quitTarget: デーモンが停止 API（daemonShutdownV1）に対応している場合の、終了要求の送り先
export class LiveDaemonConnection {
  private readonly hostInstanceNonce = randomBytes(24).toString('base64url');
  private readonly reconnectPolicy: BoundedReconnectPolicy;
  private readonly discovery: DiscoveryMonitor;
  private currentRecord: LiveDiscoveryRecord | undefined;
  private currentSignature = '';
  private socket: WebSocket | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private handshakeTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private intentionalClose = false;
  private welcomed = false;
  private epoch = 0;
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private capabilities: HostCapabilities | undefined;
  private visualInput: VisualInput | undefined;
  private memory: MemoryState | undefined;
  private uiLanguageV1: UiLanguageState | undefined;
  private subagentsV1: SubagentsSnapshot | undefined;
  private subagentsControlV1: true | undefined;
  private displayCaptureV1: true | undefined;
  private pendingLanguageRequest:
    | {
        requestId: string;
        epoch: number;
        language: LiveLanguage;
        timer: NodeJS.Timeout;
        resolve: (language: LiveLanguage) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  private pendingMemoryRequest:
    | {
        requestId: string;
        epoch: number;
        timer: NodeJS.Timeout;
        resolve: (memory: MemoryState) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  private pendingVisualSelection:
    | (Pick<VisualInput, 'source' | 'mode' | 'screenDisplayId'> & {
        epoch: number;
      })
    | undefined;
  private snapshot: ConnectionSnapshot = { phase: 'disconnected' };
  private shutdownTarget: LiveDiscoveryRecord | undefined;
  private quitTarget: LiveDiscoveryRecord | undefined;
  private quitPromise: Promise<void> | undefined;
  private quitRequested = false;

  constructor(
    private readonly hostVersion: string,
    private readonly callbacks: ConnectionCallbacks,
    discoveryPath = resolveDiscoveryPath(),
    private readonly retryOptions: {
      policy?: BoundedReconnectPolicy;
      exhaustedRetryDelayMs?: number;
    } = {},
  ) {
    this.reconnectPolicy = retryOptions.policy ?? new BoundedReconnectPolicy();
    this.discovery = new DiscoveryMonitor(discoveryPath, (result) => {
      this.handleDiscovery(result);
    });
  }

  // 【補足】ディスカバリーファイルの監視を開始する（見つかれば handleDiscovery 経由で接続する）。終了要求後は何もしない。
  start(): void {
    if (this.quitRequested) return;
    this.discovery.start();
  }

  // 【補足】監視・再接続を止めてソケットを閉じる。終了要求の処理中でなければ disconnected を通知する。
  stop(): void {
    this.discovery.stop();
    this.cancelReconnect();
    this.closeSocket(1000, 'host stopping');
    if (!this.quitRequested) {
      this.shutdownTarget = undefined;
      this.publish({ phase: 'disconnected' });
    }
  }

  // 【補足】Host の終了時にデーモン側の Live も止めるよう依頼する（index.ts のアプリ終了処理から呼ばれる）。
  // 1. 二重呼び出しなら同じ Promise を返す
  // 2. 監視・再接続・ハートビートを止め、以降の自動再接続を禁止する（quitRequested）
  // 3. quitConnection で停止を依頼し、成功したらソケットを閉じる
  // 4. 失敗したら quitPromise を消して再試行できるようにし、エラー状態を通知して例外を投げ直す
  requestQuit(): Promise<void> {
    if (this.quitPromise) return this.quitPromise;
    const socket =
      this.welcomed && this.socket?.readyState === WebSocket.OPEN
        ? this.socket
        : undefined;
    const target = this.quitTarget ?? this.shutdownTarget;
    if (target) this.quitTarget = { ...target };
    this.quitRequested = true;
    this.discovery.stop();
    this.cancelReconnect();
    this.clearHeartbeatTimer();
    this.intentionalClose = true;
    this.quitPromise = this.quitConnection(socket, target).then(
      () => {
        this.closeSocket(1000, 'host quitting');
        this.shutdownTarget = undefined;
        this.quitTarget = undefined;
      },
      (cause: unknown) => {
        this.quitPromise = undefined;
        const error = new Error(liveMessage('host.error.quitUnconfirmed'), {
          cause,
        });
        this.publish({ phase: 'error', error: error.message });
        throw error;
      },
    );
    return this.quitPromise;
  }

  // 【補足】process.kill(pid, 0) はシグナルを送らずにプロセスの存在だけを確かめる。ESRCH（該当プロセスなし）なら終了済み。
  private isShutdownProcessGone(target: LiveDiscoveryRecord): boolean {
    try {
      process.kill(target.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH';
    }
  }

  // 【補足】デーモンへ停止を依頼する。
  // - 停止 API に対応したデーモン（target あり）: HTTP POST /live/quit にトークンとノンスを付けて送り、
  //   応答の { stopped: true, instanceNonce } が自分の接続先と一致することを確認する。
  //   接続拒否（ECONNREFUSED）でプロセスも既に存在しなければ、停止済みとして成功扱いにする
  // - 非対応のデーモン: WebSocket で host.action（stop）を送り、送信完了を待つ
  // redirect: 'error' はリダイレクトで別ホストへトークンを送らないため、AbortSignal.timeout は応答待ちの上限。
  private async quitConnection(
    socket: WebSocket | undefined,
    target: LiveDiscoveryRecord | undefined,
  ): Promise<void> {
    if (target) {
      if (!target.token)
        throw new Error(liveMessage('host.error.quitCredentials'));
      const url = new URL(buildHostWebSocketUrl(target.url));
      url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
      url.pathname = '/live/quit';
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${target.token}`,
            'x-qwen-live-nonce': target.instanceNonce,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(QUIT_TIMEOUT_MS),
        });
      } catch (error) {
        if (
          (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause
            ?.code === 'ECONNREFUSED' &&
          this.isShutdownProcessGone(target)
        )
          return;
        throw error;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(liveMessage('host.error.quitRejected'));
      }
      const receipt: unknown = await response.json();
      if (
        typeof receipt !== 'object' ||
        receipt === null ||
        !('stopped' in receipt) ||
        receipt.stopped !== true ||
        !('instanceNonce' in receipt) ||
        typeof receipt.instanceNonce !== 'string' ||
        !this.nonceMatches(receipt.instanceNonce, target.instanceNonce)
      ) {
        throw new Error(liveMessage('host.error.quitAck'));
      }
      return;
    }
    if (!socket) return;
    const action: HostAction = {
      type: 'host.action',
      action: 'stop',
      epoch: this.epoch,
    };
    if (
      !canSendHostControlMessage(
        action,
        socket.readyState === WebSocket.OPEN,
        true,
        socket.bufferedAmount,
      )
    )
      throw new Error(liveMessage('host.error.stopFailed'));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(liveMessage('host.error.stopTimeout'))),
        QUIT_TIMEOUT_MS,
      );
      timer.unref();
      socket.send(encodeHostControlMessage(action), (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    });
  }

  // 【補足】権限などの準備状態が変わったときに index.ts から呼ばれ、新しい状態を hello で伝えるため正常に閉じて接続し直す。
  reconnectNow(): void {
    if (this.quitRequested) return;
    this.reconnectPolicy.reset();
    this.cancelReconnect();
    if (!this.currentRecord) return;
    this.closeSocket(1001, 'host readiness changed');
    this.connect(this.currentRecord);
  }

  // 【補足】送信失敗などで接続が壊れている疑いがあるとき用。close ハンドシェイクを待たず terminate() で即座に切断して再接続する。
  forceReconnectNow(): void {
    if (this.quitRequested) return;
    this.reconnectPolicy.reset();
    this.cancelReconnect();
    if (!this.currentRecord) return;
    this.terminateSocket();
    this.connect(this.currentRecord);
  }

  sendAction(action: HostAction): boolean {
    return this.sendControl(action);
  }

  // 【補足】サブエージェント（バックグラウンドのエージェントタスク）の一覧取得・停止・権限承認などを
  // HTTP POST /live/subagents でデーモンへ依頼する（サブエージェント窓から呼ばれる）。
  // - expectedInstance: 要求を出した時点のデーモンのインスタンス。異なれば stale_instance（古い画面からの要求）
  // - current(): 要求中に接続先やソケットが変わっていないかの確認。応答受信前後で何度もチェックする
  // - 応答本文はストリームで読み、MAX_SUBAGENTS_CONTROL_BYTES を超えたら打ち切る（巨大な応答でメモリを使い切らないため）
  // - 応答の内容が要求と対応しているか（list なら page、stop なら同じ taskId、承認なら同じ requestHandle と結果）を検証する
  // 失敗は例外ではなく { type: 'error', code } で返す。
  async requestSubagents(
    request: SubagentsControlRequest,
    expectedInstance: string,
  ): Promise<SubagentsControlResult> {
    const action = parseSubagentsControlRequest(request);
    if (!action) return { type: 'error', code: 'invalid_request' };
    const target = this.currentRecord;
    const socket = this.socket;
    if (!target || target.instanceNonce !== expectedInstance)
      return { type: 'error', code: 'stale_instance' };
    if (!this.subagentsControlV1) return { type: 'error', code: 'unsupported' };
    const current = () =>
      this.currentRecord === target &&
      this.socket === socket &&
      socket?.readyState === WebSocket.OPEN &&
      this.welcomed &&
      this.snapshot.phase === 'ready' &&
      !this.quitRequested;
    if (!target.token || !current())
      return { type: 'error', code: 'unavailable' };
    const url = new URL(buildHostWebSocketUrl(target.url));
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.pathname = '/live/subagents';
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-qwen-live-nonce': target.instanceNonce,
          'content-type': 'application/json',
        },
        body: JSON.stringify(action),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!current()) {
        await response.body?.cancel();
        return { type: 'error', code: 'stale_instance' };
      }
      if (
        !response.body ||
        Number(response.headers.get('content-length')) >
          MAX_SUBAGENTS_CONTROL_BYTES
      ) {
        await response.body?.cancel();
        return { type: 'error', code: 'action_failed' };
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_SUBAGENTS_CONTROL_BYTES) {
          await reader.cancel();
          return { type: 'error', code: 'action_failed' };
        }
        chunks.push(chunk.value);
      }
      if (!current()) return { type: 'error', code: 'stale_instance' };
      if (response.status === 409)
        return { type: 'error', code: 'stale_instance' };
      const result = parseSubagentsControlResult(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
      );
      if (!result || (!response.ok && result.type !== 'error'))
        return { type: 'error', code: 'action_failed' };
      if (
        result.type !== 'error' &&
        (action.action === 'list'
          ? result.type !== 'page' ||
            (result.page.selected !== undefined &&
              result.page.selected.id !== action.selectedId)
          : result.type !== 'outcome' ||
            (action.action === 'stop'
              ? result.taskId !== action.taskId ||
                !['stopping', 'stopped', 'already_ended'].includes(
                  result.outcome,
                )
              : result.requestHandle !== action.requestHandle ||
                result.outcome !==
                  (action.decision === 'allow' ? 'allowed' : 'denied')))
      )
        return { type: 'error', code: 'action_failed' };
      return result;
    } catch {
      return {
        type: 'error',
        code: current() ? 'action_failed' : 'stale_instance',
      };
    }
  }

  // 【補足】Live のメモリ（会話の記憶・モデル設定など）の操作を WebSocket の host.memory_action で依頼し、
  // 対応する host.memory_result を Promise で待つ（30 秒でタイムアウト）。
  // 同時に 1 件だけ受け付け、通話中（memory.locked）は select / create / set_model を拒否する。
  // Promise の resolve/reject を pendingMemoryRequest に保存しておき、メッセージ受信時に呼ぶ（Java の CompletableFuture に近い）。
  requestMemoryAction(action: MemoryAction): Promise<MemoryState> {
    const parsed = parseMemoryAction(action);
    if (!parsed)
      return Promise.reject(new Error(liveMessage('host.error.memoryInvalid')));
    if (!this.welcomed || this.snapshot.phase !== 'ready' || !this.memory) {
      return Promise.reject(
        new Error(liveMessage('host.error.memoryUnavailable')),
      );
    }
    if (this.pendingMemoryRequest) {
      return Promise.reject(new Error(liveMessage('host.error.memoryBusy')));
    }
    if (
      this.memory.locked &&
      ['select', 'create', 'set_model'].includes(parsed.action)
    ) {
      return Promise.reject(new Error(liveMessage('host.error.endCallFirst')));
    }
    const requestId = randomBytes(16).toString('hex');
    return new Promise<MemoryState>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectMemoryRequest(
          new Error(liveMessage('host.error.memoryTimeout')),
        );
      }, 30_000);
      timer.unref();
      this.pendingMemoryRequest = {
        requestId,
        epoch: this.epoch,
        timer,
        resolve,
        reject,
      };
      try {
        if (
          !this.sendControl({
            type: 'host.memory_action',
            requestId,
            epoch: this.epoch,
            ...parsed,
          })
        ) {
          this.rejectMemoryRequest(
            new Error(liveMessage('host.error.memorySendFailed')),
          );
        }
      } catch (error) {
        this.rejectMemoryRequest(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  // 【補足】UI 言語の変更を host.language_action で依頼し、host.language_result を待つ。構造は requestMemoryAction と同じ。
  requestLanguage(language: LiveLanguage): Promise<LiveLanguage> {
    if (!isLiveLanguage(language))
      return Promise.reject(new Error(liveMessage('host.language.invalid')));
    if (!this.welcomed || this.snapshot.phase !== 'ready' || !this.uiLanguageV1)
      return Promise.reject(
        new Error(liveMessage('host.language.unavailable')),
      );
    if (this.pendingLanguageRequest)
      return Promise.reject(new Error(liveMessage('host.language.busy')));
    const requestId = randomBytes(16).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          this.rejectLanguageRequest(
            new Error(liveMessage('host.language.timeout')),
          ),
        30_000,
      );
      timer.unref();
      this.pendingLanguageRequest = {
        requestId,
        epoch: this.epoch,
        language,
        timer,
        resolve,
        reject,
      };
      try {
        if (
          !this.sendControl({
            type: 'host.language_action',
            requestId,
            epoch: this.epoch,
            language,
          })
        )
          this.rejectLanguageRequest(
            new Error(liveMessage('host.language.sendFailed')),
          );
      } catch (error) {
        this.rejectLanguageRequest(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  // 【補足】マイクの PCM16 フレームを epoch 付きのバイナリフレームにしてデーモンへ送る（index.ts の 'live:audio:input' 処理から）。
  // 現在の epoch と一致しない（古い通話の）音声や、送信バッファが溢れそうなときは送らず false を返す。
  sendAudio(frame: Uint8Array, epoch: number): boolean {
    const socket = this.socket;
    const encoded = encodeInputAudioFrame(epoch, frame);
    if (
      !socket ||
      this.quitRequested ||
      !this.welcomed ||
      epoch !== this.epoch ||
      socket.readyState !== WebSocket.OPEN ||
      socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES ||
      !encoded ||
      encoded.byteLength > MAX_INPUT_AUDIO_WIRE_FRAME_BYTES
    ) {
      return false;
    }
    socket.send(encoded, { binary: true });
    return true;
  }

  // 【補足】画面/カメラの静止画（base64）を host.visual_frame で送る。画面の場合は displayCaptureV1 対応のデーモンにだけ、
  // 具体的なディスプレイ ID（'primary' ではない UUID）付きで送る。カメラの場合は displayId を付けない。
  sendVisualFrame(
    source: VisualSource,
    image: string,
    epoch: number,
    displayId?: string,
  ): boolean {
    if (
      !this.welcomed ||
      epoch !== this.epoch ||
      !isValidInputImageFrame(image) ||
      (source === 'screen' &&
        (!this.displayCaptureV1 ||
          displayId === 'primary' ||
          !isScreenDisplayId(displayId))) ||
      (source === 'camera' && displayId !== undefined)
    ) {
      return false;
    }
    try {
      return this.sendControl({
        type: 'host.visual_frame',
        epoch,
        source,
        image,
        ...(displayId
          ? {
              screenScope: 'display' as const,
              displayId: displayId.toLowerCase(),
            }
          : {}),
      });
    } catch {
      return false;
    }
  }

  // 【補足】映像入力の設定（ソース・モード・ディスプレイ）の変更を host.visual_settings でデーモンへ送る。
  // 未確定の変更（pendingVisualSelection）があればそれを基準に差分を重ね、現在の権限・Appshot 可否も一緒に送る。
  // 送れたら pendingVisualSelection に記録し、以前の設定エラー表示を消す。`Partial<Pick<...>>` は一部の項目だけを持つ型。
  sendVisualSettings(
    update: Partial<Pick<VisualInput, 'source' | 'mode' | 'screenDisplayId'>>,
    epoch: number,
  ): boolean {
    const current =
      this.pendingVisualSelection?.epoch === epoch
        ? this.pendingVisualSelection
        : this.visualInput;
    if (
      !this.welcomed ||
      epoch !== this.epoch ||
      !current ||
      (update.source === undefined &&
        update.mode === undefined &&
        update.screenDisplayId === undefined) ||
      (update.screenDisplayId !== undefined &&
        (!this.displayCaptureV1 || !isScreenDisplayId(update.screenDisplayId)))
    ) {
      return false;
    }
    const next = { ...current, ...update };
    if (next.screenDisplayId)
      next.screenDisplayId = next.screenDisplayId.toLowerCase();
    const readiness = this.callbacks.getReadiness();
    try {
      const sent = this.sendControl({
        type: 'host.visual_settings',
        epoch,
        source: next.source,
        mode: next.mode,
        ...(next.screenDisplayId && this.displayCaptureV1
          ? { screenDisplayId: next.screenDisplayId }
          : {}),
        permissions: {
          camera: readiness.permissions.camera,
          accessibility: readiness.permissions.accessibility,
          screenRecording: readiness.permissions.screenRecording,
        },
        appshot: readiness.selfChecks.appshot,
      });
      if (sent) {
        this.pendingVisualSelection = { ...next, epoch };
        if (this.snapshot.visualSettingsError) {
          const snapshot = { ...this.snapshot };
          delete snapshot.visualSettingsError;
          this.publish(snapshot);
        }
      }
      return sent;
    } catch {
      return false;
    }
  }

  getSnapshot(): ConnectionSnapshot {
    return this.snapshot;
  }

  getEpoch(): number {
    return this.epoch;
  }

  // 【補足】権限承認待ちのセッションを WebShell で開くための URL（トークン付き）を作る。
  getWebShellSessionUrl(
    target: NonNullable<LiveStatus['pendingPermission']>,
  ): string | undefined {
    return this.currentRecord
      ? buildWebShellSessionUrl(this.currentRecord, target)
      : undefined;
  }

  // 【補足】接続が ready のときだけ、デーモンが通知した設定ファイル（config.json）のパスを返す。
  getConfigFilePath(): string | undefined {
    if (
      this.quitRequested ||
      !this.welcomed ||
      this.snapshot.phase !== 'ready' ||
      this.socket?.readyState !== WebSocket.OPEN
    )
      return undefined;
    return this.currentRecord?.configPath;
  }

  // 【補足】DiscoveryMonitor から結果が届いたときの処理。
  // - ready 以外: 接続先を忘れてソケットを閉じ、missing なら disconnected、invalid なら error（理由付き）を通知する
  // - ready で内容が同じかつ接続中: 何もしない
  // - ready で内容が変わった: 停止先が別インスタンスになったら shutdownTarget を捨て、再接続ポリシーをリセットして接続し直す
  private handleDiscovery(result: DiscoveryResult): void {
    if (this.quitRequested) return;
    if (result.kind !== 'ready') {
      this.currentRecord = undefined;
      this.currentSignature = '';
      this.cancelReconnect();
      this.closeSocket(1001, 'daemon discovery unavailable');
      this.publish({
        phase: result.kind === 'missing' ? 'disconnected' : 'error',
        ...(result.kind === 'invalid' ? { error: result.reason } : {}),
      });
      return;
    }

    if (result.signature === this.currentSignature && this.socket) return;
    if (
      this.shutdownTarget &&
      (this.shutdownTarget.instanceNonce !== result.record.instanceNonce ||
        this.shutdownTarget.pid !== result.record.pid ||
        this.shutdownTarget.url !== result.record.url ||
        this.shutdownTarget.token !== result.record.token)
    )
      this.shutdownTarget = undefined;
    this.currentRecord = result.record;
    this.currentSignature = result.signature;
    this.reconnectPolicy.reset();
    this.cancelReconnect();
    this.closeSocket(1001, 'daemon discovery changed');
    this.connect(result.record);
  }

  // 【補足】WebSocket 接続を張り、各イベントハンドラーを登録する。
  // - 接続ヘッダーにデーモンのインスタンスノンスとトークン（Bearer）を付ける
  // - maxPayload で受信フレームの上限を制御メッセージ・音声フレームの大きい方に制限し、圧縮（perMessageDeflate）は使わない
  // 各ハンドラーは先頭で `socket !== this.socket` を確認し、置き換え済みの古いソケットのイベントを無視する。
  private connect(record: LiveDiscoveryRecord): void {
    if (this.socket || this.quitRequested) return;
    this.capabilities = undefined;
    this.visualInput = undefined;
    this.pendingVisualSelection = undefined;
    this.publish({ phase: 'connecting' });

    const headers: Record<string, string> = {
      'X-Qwen-Live-Nonce': record.instanceNonce,
    };
    if (record.token) headers.Authorization = `Bearer ${record.token}`;

    const socket = new WebSocket(buildHostWebSocketUrl(record.url), {
      headers,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      maxPayload: Math.max(
        MAX_CONTROL_FRAME_BYTES,
        MAX_OUTPUT_AUDIO_WIRE_FRAME_BYTES,
      ),
      perMessageDeflate: false,
    });
    this.socket = socket;
    this.intentionalClose = false;
    this.welcomed = false;

    // 【補足】接続できたら host.hello で Host の情報（プロトコルバージョン、バージョン、バンドル ID、インスタンスノンス、
    // 対応機能、権限、自己診断）を送り、HANDSHAKE_TIMEOUT_MS 以内に welcome が来なければ 4008 で閉じる。
    socket.on('open', () => {
      if (socket !== this.socket) return;
      const readiness = this.callbacks.getReadiness();
      this.sendControl({
        type: 'host.hello',
        displayCaptureV1: true,
        subagentsV1: true,
        protocolVersion: LIVE_PROTOCOL_VERSION,
        hostVersion: this.hostVersion,
        bundleId: LIVE_HOST_BUNDLE_ID,
        instanceNonce: this.hostInstanceNonce,
        capabilities: { outputAudioEndMarkerV1: true },
        permissions: readiness.permissions,
        selfChecks: readiness.selfChecks,
      });
      this.handshakeTimer = setTimeout(() => {
        if (!this.welcomed) socket.close(4008, 'handshake timeout');
      }, HANDSHAKE_TIMEOUT_MS);
      this.handshakeTimer.unref();
    });

    // 【補足】受信処理。バイナリは応答音声（welcome 前なら不正）、テキストは JSON の制御メッセージ。
    // サイズ超過・解析失敗・welcome 前の welcome 以外のメッセージはプロトコル違反として切断する
    // （1002 = protocol error、1009 = message too big。WebSocket の標準クローズコード）。
    socket.on('message', (data, isBinary) => {
      if (socket !== this.socket || this.quitRequested) return;
      if (isBinary) {
        if (!this.welcomed) {
          socket.close(1002, 'audio before welcome');
          return;
        }
        const frame = decodeOutputAudioFrame(rawDataToBuffer(data));
        if (!frame) {
          socket.close(1009, 'invalid audio frame');
          return;
        }
        this.callbacks.onOutputAudio(frame);
        return;
      }

      const encoded = rawDataToBuffer(data);
      if (encoded.byteLength > MAX_CONTROL_FRAME_BYTES) {
        socket.close(1009, 'control frame too large');
        return;
      }
      const message = parseDaemonControlMessage(encoded.toString('utf8'));
      if (!message) {
        socket.close(1002, 'invalid control frame');
        return;
      }

      if (!this.welcomed && message.type !== 'host.welcome') {
        socket.close(1002, 'welcome required');
        return;
      }

      switch (message.type) {
        // 【補足】ハンドシェイク完了。プロトコルバージョンとデーモンのノンス（ディスカバリーファイルの値と一致するか）を検証し、
        // 不一致なら再接続しない切断（intentionalClose）にする。一致すれば epoch・対応機能・各種状態を保存して ready を通知する。
        case 'host.welcome':
          if (message.protocolVersion !== LIVE_PROTOCOL_VERSION) {
            this.intentionalClose = true;
            socket.close(4006, 'protocol mismatch');
            this.publish({ phase: 'incompatible', error: 'host_version' });
            return;
          }
          if (
            !this.nonceMatches(
              message.daemonInstanceNonce,
              record.instanceNonce,
            )
          ) {
            this.intentionalClose = true;
            socket.close(4003, 'daemon nonce mismatch');
            this.publish({ phase: 'error', error: 'daemon_identity' });
            return;
          }
          this.welcomed = true;
          this.shutdownTarget = message.daemonShutdownV1
            ? { ...record }
            : undefined;
          this.epoch = message.epoch;
          this.capabilities = message.capabilities;
          this.visualInput = message.visualInput;
          this.memory = message.memory;
          this.uiLanguageV1 = message.uiLanguageV1;
          this.subagentsV1 = message.subagentsV1;
          this.subagentsControlV1 = message.subagentsControlV1;
          this.displayCaptureV1 = message.displayCaptureV1;
          this.pendingVisualSelection = undefined;
          this.heartbeatIntervalMs = message.heartbeatIntervalMs;
          this.clearHandshakeTimer();
          this.reconnectPolicy.reset();
          this.armHeartbeat(message.heartbeatIntervalMs);
          this.publish({
            phase: 'ready',
            instanceId: record.instanceNonce,
            ...(this.capabilities
              ? { capabilities: { ...this.capabilities } }
              : {}),
            ...(this.visualInput
              ? { visualInput: { ...this.visualInput } }
              : {}),
            ...(this.memory ? { memory: this.memory } : {}),
            ...(this.uiLanguageV1 ? { uiLanguageV1: this.uiLanguageV1 } : {}),
            ...(this.subagentsV1 ? { subagentsV1: this.subagentsV1 } : {}),
            ...(this.subagentsControlV1 ? { subagentsControlV1: true } : {}),
            ...(this.displayCaptureV1 ? { displayCaptureV1: true } : {}),
            status: message.status,
          });
          break;
        // 【補足】通話状態の更新。古い epoch は無視し、epoch が変わったら応答待ちの言語・メモリ要求を失敗させ、
        // 新しい通話なら再生中の音声を消す（onClearOutput）。サブエージェント情報は revision が新しいときだけ採用し、
        // 送った映像設定が反映された（または epoch が変わった）ら pendingVisualSelection を消す。
        case 'host.state':
          if (message.epoch < this.epoch) break;
          if (
            this.pendingLanguageRequest &&
            this.pendingLanguageRequest.epoch !== message.epoch
          )
            this.rejectLanguageRequest(
              new Error(liveMessage('host.language.changedCall')),
            );
          if (
            this.pendingMemoryRequest &&
            this.pendingMemoryRequest.epoch !== message.epoch
          ) {
            this.rejectMemoryRequest(
              new Error(liveMessage('host.error.memoryCallChanged')),
            );
          }
          if (message.epoch > this.epoch) this.callbacks.onClearOutput();
          this.epoch = message.epoch;
          this.memory = message.memory;
          this.uiLanguageV1 = message.uiLanguageV1;
          if (
            message.subagentsV1 &&
            (!this.subagentsV1 ||
              message.subagentsV1.revision >= this.subagentsV1.revision)
          )
            this.subagentsV1 = message.subagentsV1;
          if (message.visualInput) {
            this.visualInput = message.visualInput;
            if (
              this.pendingVisualSelection &&
              (this.pendingVisualSelection.epoch !== message.epoch ||
                (this.pendingVisualSelection.source ===
                  message.visualInput.source &&
                  this.pendingVisualSelection.mode ===
                    message.visualInput.mode &&
                  (this.pendingVisualSelection.screenDisplayId ?? 'primary') ===
                    (message.visualInput.screenDisplayId ?? 'primary')))
            ) {
              this.pendingVisualSelection = undefined;
            }
          }
          this.publish({
            phase: 'ready',
            instanceId: record.instanceNonce,
            ...(this.snapshot.visualSettingsError
              ? { visualSettingsError: this.snapshot.visualSettingsError }
              : {}),
            ...(this.capabilities
              ? { capabilities: { ...this.capabilities } }
              : {}),
            ...(this.visualInput
              ? { visualInput: { ...this.visualInput } }
              : {}),
            ...(this.memory ? { memory: this.memory } : {}),
            ...(this.uiLanguageV1 ? { uiLanguageV1: this.uiLanguageV1 } : {}),
            ...(this.subagentsV1 ? { subagentsV1: this.subagentsV1 } : {}),
            ...(this.subagentsControlV1 ? { subagentsControlV1: true } : {}),
            ...(this.displayCaptureV1 ? { displayCaptureV1: true } : {}),
            status: message.status,
          });
          break;
        // 【補足】サブエージェント情報の差分更新。revision が今より新しいときだけ反映してサブエージェント窓へ通知する。
        case 'host.subagents': {
          if (
            !this.subagentsV1 ||
            message.subagentsV1.revision <= this.subagentsV1.revision
          )
            break;
          this.subagentsV1 = message.subagentsV1;
          this.snapshot = { ...this.snapshot, subagentsV1: this.subagentsV1 };
          this.callbacks.onSubagents?.(this.subagentsV1);
          break;
        }
        // 【補足】言語変更の応答。requestId が応答待ちの要求と一致するときだけ処理し、要求と異なる言語が返ったら失敗にする。
        case 'host.language_result': {
          const pending = this.pendingLanguageRequest;
          if (!pending || pending.requestId !== message.requestId) break;
          if (
            message.ok &&
            message.uiLanguageV1.language !== pending.language
          ) {
            this.rejectLanguageRequest(
              new Error(liveMessage('host.language.invalid')),
            );
            break;
          }
          clearTimeout(pending.timer);
          this.pendingLanguageRequest = undefined;
          if (message.uiLanguageV1) {
            this.uiLanguageV1 = message.uiLanguageV1;
            this.publish({ ...this.snapshot, uiLanguageV1: this.uiLanguageV1 });
          }
          if (message.ok) pending.resolve(message.uiLanguageV1.language);
          else pending.reject(new Error(message.error));
          break;
        }
        // 【補足】メモリ操作の応答。requestId が一致すれば最新のメモリ状態を反映して Promise を解決する。
        case 'host.memory_result': {
          const pending = this.pendingMemoryRequest;
          if (!pending || pending.requestId !== message.requestId) break;
          clearTimeout(pending.timer);
          this.pendingMemoryRequest = undefined;
          if (message.memory) {
            this.memory = message.memory;
            this.publish({ ...this.snapshot, memory: this.memory });
          }
          if (message.ok) pending.resolve(message.memory);
          else pending.reject(new Error(message.error));
          break;
        }
        // 【補足】ハートビート。ping を受けるたびにタイムアウトを延長し、pong を返す。
        case 'host.ping':
          this.armHeartbeat(this.heartbeatIntervalMs);
          this.sendControl({ type: 'host.pong', pingId: message.pingId });
          break;
        case 'host.clear_output':
          if (message.epoch === this.epoch) {
            this.callbacks.onClearOutput();
          }
          break;
        case 'host.output_audio_finished':
          if (
            this.capabilities?.outputAudioEndMarkerV1 === true &&
            message.epoch === this.epoch
          ) {
            this.callbacks.onOutputAudioFinished({
              epoch: message.epoch,
              outputId: message.outputId,
            });
          }
          break;
        // 【補足】デーモン（WebShell の設定）からのショートカット変更依頼。index.ts の setShortcut で登録し、結果を返す。
        // デーモンへ返すエラー文言は英語（'en'）に固定する。
        case 'host.set_shortcut': {
          const result = this.callbacks.setShortcut?.(message.shortcut) ?? {
            success: false,
            error: liveText('en', 'host.error.shortcutUnavailable'),
          };
          this.sendControl({
            type: 'host.shortcut_result',
            requestId: message.requestId,
            shortcut: message.shortcut,
            ...result,
            ...(result.error
              ? { error: displayLiveMessage('en', result.error) }
              : {}),
          });
          break;
        }
        // 【補足】デーモンからのオンデマンドキャプチャ要求。epoch が古ければ即座に失敗を返し、そうでなければ非同期で撮影する。
        case 'host.capture_visual':
          if (message.epoch !== this.epoch) {
            this.sendControl({
              type: 'host.visual_capture_result',
              requestId: message.requestId,
              success: false,
              error: liveText('en', 'host.error.visualStale'),
            });
            break;
          }
          void this.captureVisual(message);
          break;
        // 【補足】デーモンからのエラー通知。映像設定の変更待ちだった場合は、その設定エラーとして UI に表示させる。
        case 'host.error': {
          const visualSettingsError = this.pendingVisualSelection
            ? (message.message ?? message.code)
            : this.snapshot.visualSettingsError;
          this.pendingVisualSelection = undefined;
          this.publish({
            ...this.snapshot,
            phase: this.welcomed ? 'ready' : 'error',
            error: message.message ?? message.code,
            ...(visualSettingsError ? { visualSettingsError } : {}),
          });
          break;
        }
      }
    });

    // 【補足】通信エラー。意図的な切断でなければ error を通知する（再接続は続く close イベント側で行う）。
    socket.on('error', () => {
      if (socket !== this.socket || this.intentionalClose) return;
      this.publish({ phase: 'error', error: 'daemon_connection' });
    });

    // 【補足】切断時の後始末と再接続判断。
    // - 意図的な切断: 再接続しない（ready だった場合のみ disconnected を通知）
    // - 4006（プロトコル不一致）/ 4003（ノンス不一致）: デーモン側から拒否されたので再接続しない
    // - それ以外: disconnected を通知して scheduleReconnect で再接続を予約する
    socket.on('close', (code) => {
      if (socket !== this.socket) return;
      this.socket = undefined;
      this.welcomed = false;
      this.capabilities = undefined;
      this.clearHandshakeTimer();
      this.clearHeartbeatTimer();
      if (this.intentionalClose) {
        if (!this.quitPromise && this.snapshot.phase === 'ready')
          this.publish({ phase: 'disconnected', error: 'daemon_disconnected' });
        return;
      }
      if (code === 4006) {
        this.publish({ phase: 'incompatible', error: 'host_version' });
        return;
      }
      if (code === 4003) {
        this.publish({ phase: 'error', error: 'daemon_identity' });
        return;
      }
      this.publish({ phase: 'disconnected', error: 'daemon_disconnected' });
      this.scheduleReconnect();
    });
  }

  // 【補足】BoundedReconnectPolicy（reconnect-policy.ts）から次の待ち時間を得て再接続を予約する。
  // 試行回数を使い切った（undefined）ら daemon_reconnect_exhausted を通知し、長めの待ち時間（既定 30 秒）後にポリシーを
  // リセットして再挑戦する。タイマーは unref() してアプリ終了を妨げない。
  private scheduleReconnect(): void {
    if (!this.currentRecord || this.reconnectTimer || this.quitRequested)
      return;
    const delay = this.reconnectPolicy.nextDelayMs();
    if (delay === undefined) {
      this.publish({ phase: 'error', error: 'daemon_reconnect_exhausted' });
      this.reconnectTimer = setTimeout(
        () => {
          this.reconnectTimer = undefined;
          if (!this.currentRecord) return;
          this.reconnectPolicy.reset();
          this.connect(this.currentRecord);
        },
        Math.max(
          1,
          this.retryOptions.exhaustedRetryDelayMs ?? EXHAUSTED_RETRY_DELAY_MS,
        ),
      );
      this.reconnectTimer.unref();
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.currentRecord) this.connect(this.currentRecord);
    }, delay);
    this.reconnectTimer.unref();
  }

  // 【補足】制御メッセージを JSON にして送る共通処理。送れなかった場合は false（呼び出し側で失敗扱い）。
  private sendControl(message: HostControlMessage): boolean {
    const socket = this.socket;
    if (
      !socket ||
      this.quitRequested ||
      !canSendHostControlMessage(
        message,
        socket.readyState === WebSocket.OPEN,
        this.welcomed,
        socket.bufferedAmount,
      )
    ) {
      return false;
    }
    socket.send(encodeHostControlMessage(message));
    return true;
  }

  // 【補足】応答音声の再生開始・完了をデーモンへ知らせる（デーモンが発話のタイミングを把握するため【推測】）。
  sendPlaybackStarted(epoch: number, outputId: number): boolean {
    return this.sendControl({ type: 'host.playback_started', epoch, outputId });
  }

  sendPlaybackCompleted(epoch: number, outputId: number): boolean {
    return this.sendControl({
      type: 'host.playback_completed',
      epoch,
      outputId,
    });
  }

  // 【補足】host.capture_visual 要求を処理する。
  // 1. コールバック未設定、または display 指定なのにデーモンが displayCaptureV1 非対応なら失敗を返す
  // 2. index.ts の captureOnDemandVisual に撮影を依頼する
  // 3. 結果のソースやディスプレイが要求と一致するか確認する
  // 4. 撮影中に epoch やソケットが変わっていたら結果を捨てる（古い通話へ画像を送らない）
  // 5. 成功なら visualCaptureResultMessage、失敗なら英語のエラーメッセージ（最大 1024 文字）を返す
  private async captureVisual(
    request: Extract<DaemonControlMessage, { type: 'host.capture_visual' }>,
  ): Promise<void> {
    const capture = this.callbacks.captureVisual;
    const socket = this.socket;
    if (!capture) {
      this.sendControl({
        type: 'host.visual_capture_result',
        requestId: request.requestId,
        success: false,
        error: liveText('en', 'host.error.visualUnavailable'),
      });
      return;
    }
    try {
      if (request.screenScope === 'display' && !this.displayCaptureV1)
        throw new Error(liveMessage('runtime.displayCaptureUnsupported'));
      const result = await capture({
        source: request.source,
        ...(request.screenScope
          ? {
              screenScope: request.screenScope,
              screenDisplayId: request.screenDisplayId ?? 'primary',
            }
          : {}),
        ...(request.snapshotWidth !== undefined
          ? { snapshotWidth: request.snapshotWidth }
          : {}),
        ...(request.snapshotHeight !== undefined
          ? { snapshotHeight: request.snapshotHeight }
          : {}),
        ...(request.persistAsset !== undefined
          ? { persistAsset: request.persistAsset }
          : {}),
      });
      if (result.source !== request.source) {
        throw new Error(liveText('en', 'host.error.visualWrongSource'));
      }
      if (
        request.screenScope === 'display' &&
        (result.screenScope !== 'display' ||
          result.displayId === 'primary' ||
          !isScreenDisplayId(result.displayId) ||
          ((request.screenDisplayId ?? 'primary') !== 'primary' &&
            result.displayId.toLowerCase() !==
              request.screenDisplayId?.toLowerCase()))
      )
        throw new Error(liveMessage('runtime.displayCaptureMismatch'));
      if (request.screenScope === undefined && result.screenScope !== undefined)
        throw new Error(liveMessage('runtime.displayCaptureMismatch'));
      if (
        !this.welcomed ||
        request.epoch !== this.epoch ||
        socket !== this.socket
      )
        return;
      this.sendControl(visualCaptureResultMessage(request.requestId, result));
    } catch (error) {
      if (
        !this.welcomed ||
        request.epoch !== this.epoch ||
        socket !== this.socket
      )
        return;
      const message =
        error instanceof Error && error.message
          ? displayLiveMessage('en', error.message).slice(
              0,
              MAX_VISUAL_CAPTURE_ERROR_CHARS,
            )
          : liveText('en', 'host.error.visualFailed');
      this.sendControl({
        type: 'host.visual_capture_result',
        requestId: request.requestId,
        success: false,
        error: message,
      });
    }
  }

  // 【補足】ソケットを正常に閉じる（close ハンドシェイクを行う）。拡張機能の状態をリセットし、
  // 応答待ちの言語・メモリ要求を「切断」エラーで失敗させる。intentionalClose を立てて再接続させない。
  private closeSocket(code: number, reason: string): void {
    this.displayCaptureV1 = undefined;
    this.subagentsV1 = undefined;
    this.subagentsControlV1 = undefined;
    this.rejectLanguageRequest(
      new Error(liveMessage('host.language.disconnected')),
    );
    this.uiLanguageV1 = undefined;
    this.rejectMemoryRequest(
      new Error(liveMessage('host.error.memoryDisconnected')),
    );
    this.memory = undefined;
    const socket = this.socket;
    if (!socket) return;
    this.intentionalClose = true;
    this.socket = undefined;
    this.welcomed = false;
    this.capabilities = undefined;
    this.pendingVisualSelection = undefined;
    this.clearHandshakeTimer();
    this.clearHeartbeatTimer();
    socket.close(code, reason);
  }

  // 【補足】closeSocket と同じ後始末をした上で、close ハンドシェイクを待たずに terminate() で強制切断する。
  private terminateSocket(): void {
    this.displayCaptureV1 = undefined;
    this.subagentsV1 = undefined;
    this.subagentsControlV1 = undefined;
    this.rejectLanguageRequest(
      new Error(liveMessage('host.language.disconnected')),
    );
    this.uiLanguageV1 = undefined;
    this.rejectMemoryRequest(
      new Error(liveMessage('host.error.memoryDisconnected')),
    );
    this.memory = undefined;
    const socket = this.socket;
    if (!socket) return;
    this.intentionalClose = true;
    this.socket = undefined;
    this.welcomed = false;
    this.capabilities = undefined;
    this.clearHandshakeTimer();
    this.clearHeartbeatTimer();
    socket.terminate();
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
  }

  // 【補足】ハートビート監視のタイマーを（再）設定する。間隔の 3 倍（最低 3 秒）ping が来なければ 4008 で切断し、
  // close ハンドラー経由で再接続させる。
  private armHeartbeat(intervalMs: number): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setTimeout(
      () => {
        this.socket?.close(4008, 'heartbeat timeout');
      },
      Math.max(3_000, intervalMs * 3),
    );
    this.heartbeatTimer.unref();
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  // 【補足】ノンスを定数時間比較（timingSafeEqual）する。比較時間から値を推測されるタイミング攻撃を防ぐ。
  // timingSafeEqual は長さが違うと例外になるので先に長さを比べる。
  private nonceMatches(received: string, expected: string): boolean {
    const left = Buffer.from(received);
    const right = Buffer.from(expected);
    return left.byteLength === right.byteLength && timingSafeEqual(left, right);
  }

  // 【補足】スナップショットを保存して onSnapshot で index.ts へ通知する。ready 以外になったら応答待ちの要求を失敗させる。
  private publish(snapshot: ConnectionSnapshot): void {
    if (snapshot.phase !== 'ready') {
      this.rejectLanguageRequest(
        new Error(liveMessage('host.language.disconnected')),
      );
      this.uiLanguageV1 = undefined;
      this.rejectMemoryRequest(
        new Error(liveMessage('host.error.memoryDisconnected')),
      );
    }
    this.snapshot = snapshot;
    this.callbacks.onSnapshot(snapshot);
  }

  // 【補足】応答待ちの要求があれば、タイマーを止めて Promise を reject する（rejectLanguageRequest も同じ）。
  private rejectMemoryRequest(error: Error): void {
    const pending = this.pendingMemoryRequest;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingMemoryRequest = undefined;
    pending.reject(error);
  }

  private rejectLanguageRequest(error: Error): void {
    const pending = this.pendingLanguageRequest;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingLanguageRequest = undefined;
    pending.reject(error);
  }
}
