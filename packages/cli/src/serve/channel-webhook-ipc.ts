// 【補足】このファイルの役割: 外部 Webhook（routes/channel-webhooks.ts が受ける HTTP リクエスト）を
// チャネルワーカー子プロセスへ IPC（Node.js の `child.send()` / `process.on('message')`）で渡すときの
// メッセージ型・エラー型・型ガードを定義する、親子共通のプロトコル定義ファイル。
// 流れ:
//   1. routes/channel-webhooks.ts が Webhook を受け、ChannelWorkerManager 経由で enqueueWebhookTask() を呼ぶ。
//   2. channel-worker-supervisor.ts が createChannelWebhookTaskMessage() で要求を作り子へ送信し、
//      id ごとに Promise を保留してタイムアウト（CHANNEL_WEBHOOK_TASK_IPC_TIMEOUT_MS）を張る。
//   3. 子（commands/channel/daemon-worker.ts）が isChannelWebhookTaskMessage() で受信を判定し、
//      検証後に `webhook_task_result` を返す。親は isChannelWebhookTaskResultMessage() で照合して Promise を解決する。
//   4. 失敗時は ChannelWebhookEnqueueError の code を routes 側が HTTP ステータスへ変換する。
import { randomUUID } from 'node:crypto';
import type { ChannelWebhookTask } from '@qwen-code/channel-base';

// 【補足】Webhook 投入失敗の理由コード。文字列リテラルのユニオン型（union type）で、
// Java の enum に近いが実行時には単なる文字列。HTTP 応答の `code` としてクライアントにも返る。
// - channel_worker_unavailable: ワーカー未起動・IPC 送信失敗
// - channel_webhook_enqueue_timeout: IPC 応答が期限内に来なかった
// - channel_webhook_queue_full / target_unavailable / invalid_task: ワーカー側での拒否理由
// - channel_webhook_enqueue_failed: 上記以外の失敗
export type ChannelWebhookEnqueueErrorCode =
  | 'channel_worker_unavailable'
  | 'channel_webhook_enqueue_timeout'
  | 'channel_webhook_queue_full'
  | 'channel_webhook_target_unavailable'
  | 'channel_webhook_invalid_task'
  | 'channel_webhook_enqueue_failed';

// 【補足】型（コンパイル時のみ存在）とは別に、実行時に検証するための同じコード一覧。
// TypeScript の型は実行時に消える（型消去）ため、IPC で届いた値の検証には実体の Set が必要。
const CHANNEL_WEBHOOK_ENQUEUE_ERROR_CODES: ReadonlySet<string> = new Set([
  'channel_worker_unavailable',
  'channel_webhook_enqueue_timeout',
  'channel_webhook_queue_full',
  'channel_webhook_target_unavailable',
  'channel_webhook_invalid_task',
  'channel_webhook_enqueue_failed',
]);

// 【補足】Webhook 投入失敗を表す例外。コンストラクタ引数の `readonly code` は
// パラメータプロパティ（parameter property）で、宣言と同時に同名の読み取り専用フィールドになる
// （Java でいう final フィールド + コンストラクタ代入の省略形）。
export class ChannelWebhookEnqueueError extends Error {
  constructor(
    readonly code: ChannelWebhookEnqueueErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelWebhookEnqueueError';
  }
}

// 【補足】`value is X` は型ガード（type guard）。true を返した分岐内では value が X 型として扱われる。
export function isChannelWebhookEnqueueErrorCode(
  value: unknown,
): value is ChannelWebhookEnqueueErrorCode {
  return (
    typeof value === 'string' && CHANNEL_WEBHOOK_ENQUEUE_ERROR_CODES.has(value)
  );
}

// 【補足】instanceof だけでなく「code と message を持つオブジェクト」もエラーとして認める（ダックタイピング）。
// 【推測】モジュールが複数回読み込まれてクラスの同一性が崩れた場合や、IPC 越しに
// シリアライズされたエラーを受けた場合でも分類できるようにするため。
// 呼び出し元: routes/channel-webhooks.ts の classifyChannelWebhookEnqueueError()。
export function isChannelWebhookEnqueueError(
  value: unknown,
): value is ChannelWebhookEnqueueError {
  return (
    value instanceof ChannelWebhookEnqueueError ||
    (typeof value === 'object' &&
      value !== null &&
      isChannelWebhookEnqueueErrorCode((value as { code?: unknown }).code) &&
      typeof (value as { message?: unknown }).message === 'string')
  );
}

// 【補足】親 → 子 の要求メッセージ。id は応答との突き合わせ用、expiresAt は期限（エポックミリ秒）。
// 子は受信時点で期限切れなら処理せずタイムアウト結果を返す（daemon-worker.ts 参照）。
export interface ChannelWebhookTaskRequestMessage {
  type: 'webhook_task';
  id: string;
  expiresAt: number;
  task: ChannelWebhookTask;
}

// 【補足】子 → 親 の応答メッセージ。ok=false のとき code / error に失敗理由が入る。
export interface ChannelWebhookTaskResultMessage {
  type: 'webhook_task_result';
  id: string;
  ok: boolean;
  code?: ChannelWebhookEnqueueErrorCode;
  error?: string;
}

// 【補足】投入成功時に enqueueWebhookTask() が返す値。「受理した」ことだけを示し、
// タスクの実行完了は待たない（実行はワーカー側でバックグラウンドに行われる）。
export interface ChannelWebhookAccepted {
  accepted: true;
}

// 【補足】IPC 往復のタイムアウト（30 秒）。親側の setTimeout と、メッセージの expiresAt の両方に使う。
export const CHANNEL_WEBHOOK_TASK_IPC_TIMEOUT_MS = 30_000;

// 【補足】一意な id と期限を付けて要求メッセージを生成する。channel-worker-supervisor.ts の
// enqueueWebhookTask() から呼ばれる。
export function createChannelWebhookTaskMessage(
  task: ChannelWebhookTask,
): ChannelWebhookTaskRequestMessage {
  return {
    type: 'webhook_task',
    id: randomUUID(),
    expiresAt: Date.now() + CHANNEL_WEBHOOK_TASK_IPC_TIMEOUT_MS,
    task,
  };
}

// 【補足】子側で受信した未知のメッセージが Webhook 要求かを構造的に判定する型ガード。
// IPC チャネルには他種のメッセージ（配信要求など）も流れるため、type で振り分ける。
export function isChannelWebhookTaskMessage(
  value: unknown,
): value is ChannelWebhookTaskRequestMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'webhook_task' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { expiresAt?: unknown }).expiresAt === 'number' &&
    typeof (value as { task?: unknown }).task === 'object' &&
    (value as { task?: unknown }).task !== null
  );
}

// 【補足】親側で受信したメッセージが Webhook 応答かを判定する型ガード（supervisor の IPC ハンドラで使用）。
export function isChannelWebhookTaskResultMessage(
  value: unknown,
): value is ChannelWebhookTaskResultMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'webhook_task_result' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
  );
}
