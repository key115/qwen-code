// 【補足】このファイルの役割: デーモンから届く Live 通話状態（LiveStatus.state:
// 'idle' / 'starting' / 'listening' / 'thinking' / 'speaking' / 'stopping' / 'error' / 'unavailable'）と
// ホスト側の準備状態から、「通話中か」「トグル可能か」「音声・映像をキャプチャすべきか」などを判定する
// 純粋関数群。Electron に依存しないので __tests__/live-state-policy.test.ts で単体テストされる。
// 主な呼び出し元: packages/live-host/src/main/index.ts の applyLiveStatus() / toggleLive() /
// syncVisualCapture() / IPC ハンドラ群、および startup-interaction.ts。
import type { LiveStatus, VisualSource } from '../shared/protocol.ts';

// 【補足】「通話が進行中」とみなす状態。開始処理中（starting）と終了処理中（stopping）も含む。
// new Set<LiveStatus['state']>(...) の LiveStatus['state'] はインデックスアクセス型で、
// LiveStatus の state プロパティの型（文字列リテラルのユニオン）を取り出している。
const ACTIVE_CALL_STATES = new Set<LiveStatus['state']>([
  'starting',
  'listening',
  'thinking',
  'speaking',
  'stopping',
]);

// 【補足】マイク音声をキャプチャしてデーモンへ送るべき状態。starting / stopping は含まない
// （通話確立前や終了処理中に音声を送らないため）。thinking / speaking 中も送るのは、
// ユーザーの割り込み発話（barge-in）を拾うためと考えられる【推測】。
const CAPTURE_READY_STATES = new Set<LiveStatus['state']>([
  'listening',
  'thinking',
  'speaking',
]);

// 【補足】通話が進行中か。引数を Pick<LiveStatus, 'state'> にしているので、state さえあれば
// LiveStatus 以外のオブジェクトも渡せる（構造的型付け: Java と違い、型名ではなく形で互換性が決まる）。
export function isActiveLiveCall(status: Pick<LiveStatus, 'state'>): boolean {
  return ACTIVE_CALL_STATES.has(status.state);
}

// 【補足】ショートカットやボタンでの開始／停止トグルを受け付けてよいか。
// デーモン接続済みかつホスト準備完了で、さらに「Live が利用可能」か「既に通話中（＝停止したい）」こと。
export function canToggleLive(
  status: Pick<LiveStatus, 'available' | 'state'>,
  connectionReady: boolean,
  hostReady: boolean,
): boolean {
  return (
    connectionReady &&
    hostReady &&
    (status.available || isActiveLiveCall(status))
  );
}

// 【補足】レンダラー側のマイク録音を有効にすべきか（index.ts で 'live:audio:set-capture' として通知される）。
export function shouldCaptureLiveAudio(
  status: Pick<LiveStatus, 'available' | 'state'>,
  hostReady: boolean,
): boolean {
  return (
    hostReady && status.available && CAPTURE_READY_STATES.has(status.state)
  );
}

// 【補足】映像（画面またはカメラ）を取得すべきか。映像入力設定（visualInput）があり、
// 通話 ID（callId）が割り当て済みで、stopping 以外の通話中状態であること。
// 音声と違い 'starting' を含むのは、通話開始直後から映像フィードを用意しておくためと考えられる【推測】。
export function shouldCaptureLiveVisual(
  status: Pick<LiveStatus, 'callId' | 'state'>,
  visualInput: unknown,
): boolean {
  return (
    visualInput !== undefined &&
    status.callId !== undefined &&
    ['starting', 'listening', 'thinking', 'speaking'].includes(status.state)
  );
}

// 【補足】カメラのプレビュー（レンダラーでのカメラ起動）を表示すべきか。通話前でも Live が利用可能なら
// プレビューを出すが、stopping 中は出さない。`visualInput?.source` はオプショナルチェーンで、
// visualInput が undefined なら式全体が undefined になる（Java の NullPointerException を避ける書き方）。
export function shouldShowCameraPreview(
  status: Pick<LiveStatus, 'available' | 'state'>,
  visualInput: { source: 'screen' | 'camera' } | undefined,
  connectionReady: boolean,
): boolean {
  return (
    connectionReady &&
    visualInput?.source === 'camera' &&
    status.state !== 'stopping' &&
    (status.available || isActiveLiveCall(status))
  );
}

// 【補足】映像入力の設定（ソース・モード・ディスプレイ）を変更してよいか。
// 通話していない（callId なし）か、通話中でも映像キャプチャ可能な状態であれば変更可。
export function canChangeLiveVisualInput(
  status: Pick<LiveStatus, 'callId' | 'state'>,
  visualInput: unknown,
  connectionReady: boolean,
): boolean {
  return (
    connectionReady &&
    visualInput !== undefined &&
    (status.callId === undefined ||
      shouldCaptureLiveVisual(status, visualInput))
  );
}

// 【補足】映像ソース（'screen' / 'camera'）の切替要求をデーモンへ送る必要があるか。
// 現在値と異なる場合に加え、保留中の別ソースへの切替要求がある場合（例: screen→camera 要求中に
// 再び screen を選んだ）も、保留を上書きするために true を返す。
export function shouldRequestVisualSourceChange(
  current: VisualSource,
  requested: VisualSource,
  pending?: VisualSource,
): boolean {
  return (
    requested !== current || (pending !== undefined && pending !== requested)
  );
}

// 【補足】トグル操作を「停止」と解釈すべきか。開始要求を送信済み（まだ状態が返ってきていない）
// 場合も停止扱いにすることで、連打で開始要求が二重に送られるのを防ぐ。
export function shouldStopLiveOnToggle(
  status: Pick<LiveStatus, 'state'>,
  startPending: boolean,
): boolean {
  return startPending || isActiveLiveCall(status);
}

// 【補足】UI に見せる状態の補正。デーモンが 'listening' を返していても、レンダラー側のマイク録音が
// まだ準備完了（capture-ready）していなければ 'starting' と表示する。録音できていないのに
// 「聞いています」と表示してユーザーが話し始めてしまうのを防ぐ。
// `{ ...status, state: 'starting' }` はスプレッド構文によるコピー＋上書き（元オブジェクトは変更しない）。
export function projectLiveStatusForCapture(
  status: LiveStatus,
  captureReady: boolean,
): LiveStatus {
  if (status.state !== 'listening' || captureReady) return status;
  return { ...status, state: 'starting', statusText: undefined };
}

// 【補足】セットアップ画面（権限付与や接続待ちの案内）を表示すべきか。未接続、または
// Live が利用不可かつ通話中でない場合に true。src/renderer/live-view.ts から呼ばれる。
export function shouldRenderSetup(
  status: Pick<LiveStatus, 'available' | 'state'>,
  connectionReady: boolean,
): boolean {
  return !connectionReady || (!status.available && !isActiveLiveCall(status));
}
