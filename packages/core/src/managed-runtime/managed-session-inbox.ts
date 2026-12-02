/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Session に届いたユーザーメッセージの「受信箱
// （inbox）」をファイル（JSONL 形式の追記ジャーナル）で永続化するアダプター。
// メッセージは次の状態を辿る:
//   admitted（受理）→ processing（処理中、フェンス付き）→ finished（completed/failed/cancelled）
// processing へ進むには事前に activationReady フラグ（markActivationReady）が必要。
// admitted のままキャンセル要求されると、processing を経ずに finished（cancelled）になる。
// 各状態遷移は 1 行のイベントとしてファイルに追記され、起動時に全行を再生（replay）
// してメモリ上の状態を復元する（イベントソーシング）。一定サイズを超えると
// スナップショット 1 行に圧縮（compaction）する。
// 主な利用元: managed-prompt-admission.ts（プロンプト受付時に admit/beginProcessing/finish 等を呼ぶ）。
// 関連: managed-activation-store.ts（フェンス・アクティベーション）、
// managed-journal-snapshot.ts（圧縮）、managed-terminal-identity-store.ts（終了済み状態の保存）。
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, truncate } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { FileManagedTerminalIdentityStore } from './managed-terminal-identity-store.js';
import type {
  ManagedActivationFence,
  ManagedActivationOutcome,
} from './managed-activation-store.js';
import { MANAGED_SESSION_LIMITS } from './managed-session-records.js';
import {
  encodeManagedJournalSnapshot,
  MANAGED_JOURNAL_COMPACT_BYTES,
  parseManagedJournalSnapshot,
  replaceManagedJournalWithSnapshot,
  syncManagedJournalDirectory,
} from './managed-journal-snapshot.js';

// 【補足】JSON で表現可能な値の再帰的なユニオン型。Java には直接対応するものがない
// （Jackson の JsonNode に近い）。
export type ManagedSessionJsonValue =
  | null
  | boolean
  | number
  | string
  | ManagedSessionJsonValue[]
  | { [key: string]: ManagedSessionJsonValue };

// 【補足】メッセージの一意キー（テナント・Session・メッセージ ID の 3 つ組）。
// `extends` は Java のインターフェース継承と同様にフィールドを引き継ぐ。
export interface ManagedSessionMessageIdentity {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly messageId: string;
}

export interface ManagedSessionUserMessageInput
  extends ManagedSessionMessageIdentity {
  readonly payload: unknown;
}

export interface ManagedSessionUserMessage
  extends ManagedSessionMessageIdentity {
  readonly payloadRef: string;
  readonly payload: ManagedSessionJsonValue;
}

// 【補足】未完了（finished 以外）メッセージ数の上限。全体とテナント単位の 2 段階で、
// 1 テナントが受信箱を占有するのを防ぐ。
export interface ManagedSessionInboxLimits {
  readonly maxPending: number;
  readonly maxPendingPerTenant: number;
}

// 【補足】外部に返すメッセージ状態の読み取り専用コピー。`?:` はオプショナル
// （存在しない場合がある）プロパティ。fence は processing 開始後、outcome/finishedAt は
// finished 後にのみ存在する。
export interface ManagedSessionMessageSnapshot {
  readonly message: ManagedSessionUserMessage;
  readonly admittedAt: number;
  readonly admissionSequence: number;
  readonly activationReady: boolean;
  readonly state: 'admitted' | 'processing' | 'finished';
  readonly fence?: ManagedActivationFence;
  readonly outcome?: ManagedActivationOutcome | 'cancelled';
  readonly cancelRequested?: boolean;
  readonly finishedAt?: number;
}

export interface ManagedSessionInboxAdmissionResult {
  readonly created: boolean;
  readonly message: ManagedSessionMessageSnapshot;
}

export interface FileManagedSessionInboxOptions {
  readonly clock?: () => number;
  readonly maxPayloadBytes?: number;
}

// 【補足】受信箱が満杯で受理できないエラー。retryable=true なので呼び出し側は
// 時間をおいて再試行できる。コンストラクタ引数の `readonly code` はパラメータ
// プロパティ（引数宣言と同時にフィールドを定義する TypeScript 独自の構文）。
export class ManagedSessionInboxAdmissionError extends Error {
  readonly retryable = true;

  constructor(
    readonly code: 'GLOBAL_INBOX_FULL' | 'TENANT_INBOX_FULL',
    message: string,
  ) {
    super(message);
    this.name = 'ManagedSessionInboxAdmissionError';
  }
}

// 【補足】同じメッセージ ID が異なる内容で再送された場合のエラー（冪等キーの衝突）。
export class ManagedSessionMessageConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionMessageConflictError';
  }
}

// 【補足】古いフェンス（epoch が古いワーカー）からの操作を拒否するエラー。
// フェンシング（fencing token）により、別ワーカーに処理が引き継がれた後で
// 旧ワーカーが状態を書き換える事故を防ぐ。
export class ManagedSessionMessageStaleFenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionMessageStaleFenceError';
  }
}

// 【補足】メモリ上で保持する可変のメッセージ状態（外部へは snapshot() でコピーして渡す）。
interface MessageState {
  message: ManagedSessionUserMessage;
  admittedAt: number;
  admissionSequence: number;
  activationReady: boolean;
  state: 'admitted' | 'processing' | 'finished';
  fence?: ManagedActivationFence;
  outcome?: ManagedActivationOutcome | 'cancelled';
  cancelRequested?: boolean;
  finishedAt?: number;
}

interface EventBase {
  readonly v: 1;
  readonly sequence: number;
  readonly at: number;
}

// 【補足】ジャーナルに 1 行ずつ書かれるイベント。`type` フィールドで種類を区別する
// 判別可能ユニオン（discriminated union）で、`A & B` は交差型（両方のフィールドを持つ）。
// sequence は 1 から連番で、欠番や重複があれば apply() が拒否する。
type InboxEvent =
  | (EventBase & {
      readonly type: 'user.message.cancel_requested';
      readonly identity: ManagedSessionMessageIdentity;
    })
  | (EventBase & {
      readonly type: 'user.message.admitted';
      readonly message: ManagedSessionUserMessage;
    })
  | (EventBase & {
      readonly type: 'user.message.activation_ready';
      readonly identity: ManagedSessionMessageIdentity;
    })
  | (EventBase & {
      readonly type: 'user.message.processing';
      readonly identity: ManagedSessionMessageIdentity;
      readonly fence: ManagedActivationFence;
    })
  | (EventBase & {
      readonly type: 'user.message.finished';
      readonly identity: ManagedSessionMessageIdentity;
      readonly fence: ManagedActivationFence;
      readonly outcome: ManagedActivationOutcome | 'cancelled';
    });

type JsonObject = Record<string, unknown>;

const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_IDENTITY_BYTES = 512;

// 【補足】以下 object/text/integer/positive/timestamp/identity/fence/outcome は、
// ファイルから読んだ値や外部入力を検証して型付きの値に変換する小さなバリデーター群。
function object(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object.`);
  }
  return value as JsonObject;
}

function text(value: JsonObject, field: string): string {
  const result = value[field];
  if (typeof result !== 'string' || result.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string.`);
  }
  if (Buffer.byteLength(result, 'utf8') > MAX_IDENTITY_BYTES) {
    throw new Error(
      `${field} must be no larger than ${MAX_IDENTITY_BYTES} UTF-8 bytes.`,
    );
  }
  return result;
}

function integer(value: JsonObject, field: string, minimum = 0): number {
  const result = value[field];
  if (!Number.isSafeInteger(result) || (result as number) < minimum) {
    throw new Error(`${field} must be a safe integer >= ${minimum}.`);
  }
  return result as number;
}

function positive(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
}

function timestamp(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer.`);
  }
}

function identity(value: unknown): ManagedSessionMessageIdentity {
  const record = object(value, 'identity');
  return {
    tenantId: text(record, 'tenantId'),
    sessionId: text(record, 'sessionId'),
    messageId: text(record, 'messageId'),
  };
}

function fence(value: unknown): ManagedActivationFence {
  const record = object(value, 'fence');
  return {
    tenantId: text(record, 'tenantId'),
    sessionId: text(record, 'sessionId'),
    activationId: text(record, 'activationId'),
    workerId: text(record, 'workerId'),
    epoch: integer(record, 'epoch', 1),
  };
}

function outcome(value: unknown): ManagedActivationOutcome | 'cancelled' {
  if (value !== 'completed' && value !== 'failed' && value !== 'cancelled') {
    throw new Error('outcome is invalid.');
  }
  return value;
}

// 【補足】任意の値を「正規化された JSON 値」に変換する。拒否するもの: 深さ超過、
// 非有限数（NaN/Infinity）、関数・undefined 等の非 JSON 値、循環参照、
// プレーンでないオブジェクト（クラスインスタンス）、シンボルキー。-0 は 0 に揃える。
// seen は現在の再帰経路上のオブジェクト集合で、finally で外すことで
// 「同じオブジェクトが複数箇所から参照される」だけなら許容し、循環だけを検出する。
function canonicalJson(
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
): ManagedSessionJsonValue {
  if (depth > MANAGED_SESSION_LIMITS.maxJsonDepth) {
    throw new Error(
      `payload exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
    );
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('payload numbers must be finite.');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') {
    throw new Error('payload must contain only JSON values.');
  }
  if (seen.has(value)) throw new Error('payload must not contain cycles.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalJson(item, seen, depth + 1));
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('payload objects must be plain JSON objects.');
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error('payload objects must not contain symbol keys.');
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        canonicalJson(item, seen, depth + 1),
      ]),
    );
  } finally {
    seen.delete(value);
  }
}

// 【補足】入力を検証してユーザーメッセージに変換する。payload は正規化しサイズを確認、
// payloadRef は ID から決定的に計算した値を使い、指定されていれば一致を確認する。
function message(
  value: unknown,
  maxPayloadBytes: number,
): ManagedSessionUserMessage {
  const record = object(value, 'message');
  const messageIdentity = identity(record);
  const payload = canonicalJson(record['payload'], new WeakSet());
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxPayloadBytes) {
    throw new Error(
      `payload exceeds the maximum size of ${maxPayloadBytes} UTF-8 bytes.`,
    );
  }
  const expectedPayloadRef = managedSessionPayloadRef(messageIdentity);
  const suppliedPayloadRef = record['payloadRef'];
  if (
    suppliedPayloadRef !== undefined &&
    suppliedPayloadRef !== expectedPayloadRef
  ) {
    throw new Error('payloadRef does not match the message identity.');
  }
  return {
    ...messageIdentity,
    payloadRef: expectedPayloadRef,
    payload,
  };
}

interface InboxSnapshot {
  readonly type: 'inbox.snapshot';
  readonly state: JsonObject;
}

// 【補足】ジャーナル 1 行を解析してイベントまたはスナップショットに変換する。
// エラー時は行番号付きのメッセージに包み直して投げる（破損箇所の特定のため）。
function parseEvent(
  line: string,
  lineNumber: number,
  maxPayloadBytes: number,
): InboxEvent | InboxSnapshot {
  try {
    const record = object(JSON.parse(line), 'event');
    if (record['type'] === 'inbox.snapshot') {
      return {
        type: 'inbox.snapshot',
        state: parseManagedJournalSnapshot(record),
      };
    }
    if (record['v'] !== 1) throw new Error('version is unsupported.');
    const base = {
      v: 1 as const,
      sequence: integer(record, 'sequence', 1),
      at: integer(record, 'at'),
    };
    switch (record['type']) {
      case 'user.message.admitted':
        return {
          ...base,
          type: 'user.message.admitted',
          message: message(record['message'], maxPayloadBytes),
        };
      case 'user.message.activation_ready':
        return {
          ...base,
          type: 'user.message.activation_ready',
          identity: identity(record['identity']),
        };
      case 'user.message.cancel_requested':
        return {
          ...base,
          type: 'user.message.cancel_requested',
          identity: identity(record['identity']),
        };
      case 'user.message.processing':
        return {
          ...base,
          type: 'user.message.processing',
          identity: identity(record['identity']),
          fence: fence(record['fence']),
        };
      case 'user.message.finished':
        return {
          ...base,
          type: 'user.message.finished',
          identity: identity(record['identity']),
          fence: fence(record['fence']),
          outcome: outcome(record['outcome']),
        };
      default:
        throw new Error('event type is unknown.');
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Managed Session inbox line ${lineNumber} is invalid: ${detail}`,
    );
  }
}

// 【補足】Map のキー用に 3 つ組を JSON 配列文字列化する（区切り文字の衝突を避けられる）。
function messageKey(value: ManagedSessionMessageIdentity): string {
  return JSON.stringify([value.tenantId, value.sessionId, value.messageId]);
}

// 【補足】内部状態の深いコピー（structuredClone）を返す。未設定のオプショナル項目は
// キーごと省略する（条件付きスプレッド `...(cond ? {...} : {})` の定番パターン）。
function snapshot(state: MessageState): ManagedSessionMessageSnapshot {
  return structuredClone({
    message: state.message,
    admittedAt: state.admittedAt,
    admissionSequence: state.admissionSequence,
    activationReady: state.activationReady,
    state: state.state,
    ...(state.cancelRequested ? { cancelRequested: true } : {}),
    ...(state.fence ? { fence: state.fence } : {}),
    ...(state.outcome ? { outcome: state.outcome } : {}),
    ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
  });
}

// 【補足】フェンスがこのメッセージ用か確認する。activationId はメッセージ ID と
// 同一である前提（1 メッセージ = 1 アクティベーション）。
function fenceMatchesMessage(
  messageIdentity: ManagedSessionMessageIdentity,
  activationFence: ManagedActivationFence,
): boolean {
  return (
    messageIdentity.tenantId === activationFence.tenantId &&
    messageIdentity.sessionId === activationFence.sessionId &&
    messageIdentity.messageId === activationFence.activationId
  );
}

// 【補足】メッセージ ID から決定的に導出するペイロード参照文字列
// （`managed-user-message:v1:` + SHA-256 の base64url）。
export function managedSessionPayloadRef(
  value: ManagedSessionMessageIdentity,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([value.tenantId, value.sessionId, value.messageId]))
    .digest('base64url');
  return `managed-user-message:v1:${digest}`;
}

/** Single-process durable adapter; the same file must have only one owner. （単一プロセス用の永続アダプター。同じファイルの所有者は 1 つだけでなければならない） */
// 【補足】ファイルロックは取らないので、複数プロセスから同じファイルを開くと壊れる。
// 全ての変更操作は serial() で直列化され、persist() で 1 行追記してから apply() で
// メモリに反映する（先にディスク、後にメモリ = 書き込み順の保証）。
// 書き込みに失敗すると fatalError がセットされ、以後の操作はすべて拒否される
// （ディスクとメモリの不整合を抱えたまま動き続けないため）。
// 終了済みメッセージの最終状態は、読まれた時点で terminals（FileManagedTerminalIdentityStore、
// `<filePath>.terminal-identities/` 配下）に書き込み 1 回限りで固定される。
export class FileManagedSessionInbox {
  private readonly messages = new Map<string, MessageState>();
  private nextSequence = 1;
  private tail: Promise<void> = Promise.resolve();
  private fatalError: Error | undefined;
  private syncedBytes = 0;
  private snapshotBytes = 0;
  private readonly terminals: FileManagedTerminalIdentityStore<ManagedSessionMessageSnapshot>;

  private constructor(
    readonly filePath: string,
    private readonly clock: () => number,
    private readonly maxPayloadBytes: number,
  ) {
    this.terminals = new FileManagedTerminalIdentityStore(filePath, 'inbox');
  }

  // 【補足】ファクトリメソッド（コンストラクタは private）。ファイルを読み込んで状態を復元する:
  //   1. ファイルが無ければ空の受信箱を返す
  //   2. 末尾が改行で終わらなければ、最後の行は書き込み途中のクラッシュによる
  //      破損（torn write）とみなし、最後の完全な行までを有効とする
  //      （完全な行が 1 つも無く、先頭がイベント形式でもなければ壊れたファイルとして例外）
  //   3. 各行を解析し、先頭行のスナップショットなら restoreSnapshot、他は apply で再生
  //   4. 不完全な末尾を truncate で切り捨てる
  static async open(
    filePath: string,
    options: FileManagedSessionInboxOptions = {},
  ): Promise<FileManagedSessionInbox> {
    const maxPayloadBytes =
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    positive('maxPayloadBytes', maxPayloadBytes);
    const store = new FileManagedSessionInbox(
      filePath,
      options.clock ?? Date.now,
      maxPayloadBytes,
    );
    let contents: Buffer;
    try {
      contents = await readFile(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return store;
      throw error;
    }
    const complete =
      contents.length === 0 || contents[contents.length - 1] === 0x0a;
    const validLength = complete
      ? contents.length
      : contents.lastIndexOf(0x0a) + 1;
    if (
      !complete &&
      validLength === 0 &&
      contents.subarray(0, 7).toString() !== '{"v":1,'
    ) {
      throw new Error('Managed Session inbox has no complete record.');
    }
    const lines = contents
      .subarray(0, validLength)
      .toString('utf8')
      .split('\n');
    lines.pop();
    lines.forEach((line, index) => {
      if (!line) {
        throw new Error(`Managed Session inbox line ${index + 1} is empty.`);
      }
      const record = parseEvent(line, index + 1, maxPayloadBytes);
      if (record.type === 'inbox.snapshot') {
        if (index !== 0) {
          throw new Error('Managed Session inbox snapshot must be first.');
        }
        store.restoreSnapshot(record.state);
        store.snapshotBytes = Buffer.byteLength(line) + 1;
      } else {
        store.apply(record);
      }
    });
    if (store.snapshotBytes > 0) await syncManagedJournalDirectory(filePath);
    if (!complete) await truncate(filePath, validLength);
    store.syncedBytes = validLength;
    return store;
  }

  // 【補足】メッセージを受理する。入力は呼び出し時点で structuredClone して取り込む
  // （serial の待ち中に呼び出し側がオブジェクトを変更しても影響を受けないため）。
  // 同じ ID が既にあれば内容一致を確認して既存状態を返す（created=false、冪等）。
  // 新規なら全体・テナント単位の未完了件数上限を確認してから admitted イベントを追記する。
  admit(
    input: ManagedSessionUserMessageInput,
    limits: ManagedSessionInboxLimits,
  ): Promise<ManagedSessionInboxAdmissionResult> {
    let capturedInput: ManagedSessionUserMessageInput;
    try {
      capturedInput = structuredClone(input);
    } catch (error) {
      return Promise.reject(error);
    }
    const capturedLimits = {
      maxPending: limits.maxPending,
      maxPendingPerTenant: limits.maxPendingPerTenant,
    };
    return this.serial(async () => {
      const at = this.getCurrentTime();
      positive('maxPending', capturedLimits.maxPending);
      positive('maxPendingPerTenant', capturedLimits.maxPendingPerTenant);
      if (capturedLimits.maxPendingPerTenant > capturedLimits.maxPending) {
        throw new Error('maxPendingPerTenant cannot exceed maxPending.');
      }
      const admittedMessage = message(capturedInput, this.maxPayloadBytes);
      const existing = this.messages.get(messageKey(admittedMessage));
      if (existing) {
        if (!isDeepStrictEqual(existing.message, admittedMessage)) {
          throw new ManagedSessionMessageConflictError(
            `Managed Session message ${JSON.stringify(admittedMessage.messageId)} was reused with different data.`,
          );
        }
        return {
          created: false,
          message:
            existing.state === 'finished'
              ? await this.readTerminalState(existing)
              : snapshot(existing),
        };
      }

      const pending = [...this.messages.values()].filter(
        (state) => state.state !== 'finished',
      );
      if (pending.length >= capturedLimits.maxPending) {
        throw new ManagedSessionInboxAdmissionError(
          'GLOBAL_INBOX_FULL',
          `Managed Session inbox is full (${capturedLimits.maxPending}).`,
        );
      }
      if (
        pending.filter(
          (state) => state.message.tenantId === admittedMessage.tenantId,
        ).length >= capturedLimits.maxPendingPerTenant
      ) {
        throw new ManagedSessionInboxAdmissionError(
          'TENANT_INBOX_FULL',
          `Managed Session inbox for tenant ${JSON.stringify(admittedMessage.tenantId)} is full (${capturedLimits.maxPendingPerTenant}).`,
        );
      }

      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at,
        type: 'user.message.admitted',
        message: admittedMessage,
      });
      return {
        created: true,
        message: snapshot(this.messages.get(messageKey(admittedMessage))!),
      };
    });
  }

  // 【補足】メッセージを「起動準備完了」にする（既にそうなら何もしない＝冪等）。
  // processing に進めるのはこの印が付いたメッセージだけ。
  markActivationReady(
    input: ManagedSessionMessageIdentity,
  ): Promise<ManagedSessionMessageSnapshot> {
    const capturedInput = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      messageId: input.messageId,
    };
    return this.serial(async () => {
      const messageIdentity = identity(capturedInput);
      const state = this.required(messageIdentity);
      if (state.activationReady) return snapshot(state);
      if (state.state !== 'admitted') {
        throw new Error('Managed Session message is already finished.');
      }
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at: this.getCurrentTime(),
        type: 'user.message.activation_ready',
        identity: messageIdentity,
      });
      return snapshot(this.required(messageIdentity));
    });
  }

  // 【補足】ワーカーがフェンス付きで処理を開始する。同一フェンスでの再呼び出しは冪等に
  // 成功、より大きい epoch のフェンスは処理の引き継ぎ（takeover）として受け入れ、
  // 同じか小さい epoch は古いフェンスとして拒否する。finished 済みも拒否。
  beginProcessing(
    input: ManagedSessionMessageIdentity,
    inputFence: ManagedActivationFence,
  ): Promise<ManagedSessionMessageSnapshot> {
    const capturedInput = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      messageId: input.messageId,
    };
    const capturedFence = {
      tenantId: inputFence.tenantId,
      sessionId: inputFence.sessionId,
      activationId: inputFence.activationId,
      workerId: inputFence.workerId,
      epoch: inputFence.epoch,
    };
    return this.serial(async () => {
      const messageIdentity = identity(capturedInput);
      const activationFence = fence(capturedFence);
      const state = this.required(messageIdentity);
      this.assertFenceIdentity(messageIdentity, activationFence);
      if (!state.activationReady) {
        throw new Error('Managed Session message activation is not ready.');
      }
      if (state.state === 'finished') {
        throw this.staleFence(messageIdentity, activationFence);
      }
      if (state.fence) {
        if (isDeepStrictEqual(state.fence, activationFence)) {
          return snapshot(state);
        }
        if (activationFence.epoch <= state.fence.epoch) {
          throw this.staleFence(messageIdentity, activationFence);
        }
      }
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at: this.getCurrentTime(),
        type: 'user.message.processing',
        identity: messageIdentity,
        fence: activationFence,
      });
      return snapshot(this.required(messageIdentity));
    });
  }

  // 【補足】キャンセル要求を記録する。admitted（未処理）なら apply() で即座に
  // finished/cancelled になり、processing 中なら cancelRequested フラグだけ立てて
  // 処理側が finish(..., 'cancelled') するのを待つ。
  requestCancel(
    input: ManagedSessionMessageIdentity,
  ): Promise<ManagedSessionMessageSnapshot> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const messageIdentity = identity(captured);
      const state = this.required(messageIdentity);
      if (state.state === 'finished' || state.cancelRequested)
        return snapshot(state);
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at: this.getCurrentTime(),
        type: 'user.message.cancel_requested',
        identity: messageIdentity,
      });
      return snapshot(this.required(messageIdentity));
    });
  }

  // 【補足】処理を終了状態にする。現在のフェンスと完全一致する processing 中の
  // メッセージだけが終了できる。既に finished なら、同じフェンス・同じ結果の再呼び出しは
  // 冪等に成功し、それ以外は古いフェンスとして拒否する。
  finish(
    input: ManagedSessionMessageIdentity,
    inputFence: ManagedActivationFence,
    inputOutcome: ManagedActivationOutcome | 'cancelled',
  ): Promise<ManagedSessionMessageSnapshot> {
    const capturedInput = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      messageId: input.messageId,
    };
    const capturedFence = {
      tenantId: inputFence.tenantId,
      sessionId: inputFence.sessionId,
      activationId: inputFence.activationId,
      workerId: inputFence.workerId,
      epoch: inputFence.epoch,
    };
    const capturedOutcome = inputOutcome;
    return this.serial(async () => {
      const messageIdentity = identity(capturedInput);
      const activationFence = fence(capturedFence);
      const finishedOutcome = outcome(capturedOutcome);
      const state = this.required(messageIdentity);
      this.assertFenceIdentity(messageIdentity, activationFence);
      if (state.state === 'finished') {
        if (
          isDeepStrictEqual(state.fence, activationFence) &&
          state.outcome === finishedOutcome
        ) {
          return snapshot(state);
        }
        throw this.staleFence(messageIdentity, activationFence);
      }
      if (
        state.state !== 'processing' ||
        !isDeepStrictEqual(state.fence, activationFence)
      ) {
        throw this.staleFence(messageIdentity, activationFence);
      }
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at: this.getCurrentTime(),
        type: 'user.message.finished',
        identity: messageIdentity,
        fence: activationFence,
        outcome: finishedOutcome,
      });
      return snapshot(this.required(messageIdentity));
    });
  }

  // 【補足】終了済みメッセージの最終状態を返す（未終了・不明なら undefined）。
  // terminals ストア経由で返すため、最終状態は最初に読まれた時点の内容で
  // 1 度だけファイルに固定され、以後は常に同じ内容が返る（readTerminalState 参照）。
  readTerminal(
    input: ManagedSessionMessageIdentity,
  ): Promise<ManagedSessionMessageSnapshot | undefined> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const state = this.messages.get(messageKey(identity(captured)));
      return state?.state === 'finished'
        ? this.readTerminalState(state)
        : undefined;
    });
  }

  // 【補足】terminals.read は、ID ごとのファイルが未作成なら現在のスナップショットを
  // 書き込み（hard link による原子的な作成）、既にあればその保存済み内容を返す。
  // これにより finished 後のスナップショット（例: finishedAt）が安定した値になる。
  private readTerminalState(
    state: MessageState,
  ): Promise<ManagedSessionMessageSnapshot> {
    const { tenantId, sessionId, messageId } = state.message;
    return this.terminals.read(
      [tenantId, sessionId, messageId],
      snapshot(state),
    );
  }

  get(
    input: ManagedSessionMessageIdentity,
  ): ManagedSessionMessageSnapshot | undefined {
    const state = this.messages.get(messageKey(input));
    return state ? snapshot(state) : undefined;
  }

  getByPayloadRef(
    input: ManagedSessionMessageIdentity,
    payloadRef: string,
  ): ManagedSessionMessageSnapshot | undefined {
    if (payloadRef !== managedSessionPayloadRef(input)) {
      throw new Error('payloadRef does not match the message identity.');
    }
    return this.get(input);
  }

  listPending(): ManagedSessionMessageSnapshot[] {
    return [...this.messages.values()]
      .filter((state) => state.state !== 'finished')
      .sort((left, right) => left.admissionSequence - right.admissionSequence)
      .map(snapshot);
  }

  listAll(): ManagedSessionMessageSnapshot[] {
    return [...this.messages.values()]
      .sort((left, right) => left.admissionSequence - right.admissionSequence)
      .map(snapshot);
  }

  // 【補足】書き込み失敗で停止している場合、その原因エラー（ゲッター）。
  get haltedError(): Error | undefined {
    return this.fatalError;
  }

  private getCurrentTime(): number {
    const value = this.clock();
    timestamp('clock', value);
    return value;
  }

  // 【補足】操作を Promise チェーン（tail）に繋いで 1 つずつ実行する非同期ミューテックス。
  // Node.js はシングルスレッドだが、await を挟む操作同士は交互に進みうるので、
  // 状態確認→追記の間に別操作が割り込まないよう直列化する。tail は成功・失敗の
  // どちらでも継続させ、1 つの失敗が後続を巻き込まないようにする。
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => {
      if (this.fatalError) throw this.fatalError;
      return operation();
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // 【補足】必要なら圧縮してから、イベントを 1 行追記する。flush: true で
  // ディスクへの書き出しを待ち、mode 0o600 で所有者のみ読み書き可能にする。
  // 追記成功後に apply() でメモリへ反映する。失敗は致命的エラーとして記録する。
  private async persist(event: InboxEvent): Promise<void> {
    await this.compactIfNeeded();
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
    try {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, bytes, { flush: true, mode: 0o600 });
      this.apply(event);
      this.syncedBytes += bytes.byteLength;
    } catch (error) {
      this.fatalError =
        error instanceof Error ? error : new Error(String(error));
      throw this.fatalError;
    }
  }

  // 【補足】スナップショット以降に追記されたバイト数が閾値（MANAGED_JOURNAL_COMPACT_BYTES と
  // 前回スナップショットサイズの大きい方）以上なら、現在の全状態を 1 行のスナップショットに
  // まとめてファイルを置き換える。閾値に前回サイズを含めることで、圧縮コストが
  // 追記量に対して償却（amortized）される。
  private async compactIfNeeded(): Promise<void> {
    if (
      this.syncedBytes - this.snapshotBytes <
      Math.max(MANAGED_JOURNAL_COMPACT_BYTES, this.snapshotBytes)
    ) {
      return;
    }
    const bytes = encodeManagedJournalSnapshot('inbox.snapshot', {
      nextSequence: this.nextSequence,
      messages: [...this.messages.values()].map(snapshot),
    });
    try {
      await replaceManagedJournalWithSnapshot(this.filePath, bytes);
      this.syncedBytes = this.snapshotBytes = bytes.byteLength;
    } catch (error) {
      this.fatalError =
        error instanceof Error ? error : new Error(String(error));
      throw this.fatalError;
    }
  }

  // 【補足】スナップショットから状態を復元する。各メッセージについて、admissionSequence が
  // 昇順かつ nextSequence 未満であること、ID の重複が無いこと、状態とフィールドの組み合わせ
  // （processing ならフェンス必須、admitted ならフェンス・キャンセル要求なし、finished なら
  // 結果と終了時刻あり等）が整合していることを厳密に検証する。破損データを信用しないため。
  private restoreSnapshot(saved: JsonObject): void {
    this.nextSequence = integer(saved, 'nextSequence', 1);
    if (!Array.isArray(saved['messages'])) {
      throw new Error('Inbox snapshot messages must be an array.');
    }
    let previousSequence = 0;
    for (const item of saved['messages']) {
      const record = object(item, 'message snapshot');
      const savedMessage = message(record['message'], this.maxPayloadBytes);
      const admissionSequence = integer(record, 'admissionSequence', 1);
      if (
        admissionSequence <= previousSequence ||
        admissionSequence >= this.nextSequence ||
        this.messages.has(messageKey(savedMessage)) ||
        typeof record['activationReady'] !== 'boolean' ||
        (record['cancelRequested'] !== undefined &&
          record['cancelRequested'] !== true)
      ) {
        throw new Error(
          'Inbox snapshot identity, order, or flags are invalid.',
        );
      }
      const state: MessageState = {
        message: savedMessage,
        admittedAt: integer(record, 'admittedAt'),
        admissionSequence,
        activationReady: record['activationReady'],
        state: record['state'] as MessageState['state'],
      };
      if (record['cancelRequested'] === true) state.cancelRequested = true;
      if (record['fence'] !== undefined) {
        state.fence = fence(record['fence']);
        this.assertFenceIdentity(savedMessage, state.fence);
        if (!state.activationReady) {
          throw new Error(
            'Inbox snapshot fence requires activation readiness.',
          );
        }
      }
      if (state.state === 'finished') {
        state.outcome = outcome(record['outcome']);
        state.finishedAt = integer(record, 'finishedAt');
        if (
          !state.fence &&
          !(state.cancelRequested && state.outcome === 'cancelled')
        ) {
          throw new Error('Inbox snapshot terminal has no processing fence.');
        }
      } else if (
        !['admitted', 'processing'].includes(state.state) ||
        record['outcome'] !== undefined ||
        record['finishedAt'] !== undefined
      ) {
        throw new Error('Inbox snapshot terminal state is invalid.');
      }
      if (
        (state.state === 'processing' && !state.fence) ||
        (state.state === 'admitted' && (state.fence || state.cancelRequested))
      ) {
        throw new Error('Inbox snapshot processing state is invalid.');
      }
      this.messages.set(messageKey(savedMessage), state);
      previousSequence = admissionSequence;
    }
  }

  // 【補足】イベントをメモリ上の状態に適用する状態機械。起動時の再生と persist() 後の
  // 反映の両方で使うので、不正な遷移（連番の不一致、二重受理、古いフェンス等）は
  // 例外にする。`event.type` で分岐すると各分岐内で event の型が自動的に絞り込まれる。
  private apply(event: InboxEvent): void {
    if (event.sequence !== this.nextSequence) {
      throw new Error(
        `Expected inbox sequence ${this.nextSequence}, got ${event.sequence}.`,
      );
    }
    timestamp('event.at', event.at);
    if (event.type === 'user.message.admitted') {
      if (this.messages.has(messageKey(event.message))) {
        throw new Error('Inbox admits the same message twice.');
      }
      this.messages.set(messageKey(event.message), {
        message: structuredClone(event.message),
        admittedAt: event.at,
        admissionSequence: event.sequence,
        activationReady: false,
        state: 'admitted',
      });
    } else if (event.type === 'user.message.activation_ready') {
      const state = this.required(event.identity);
      if (state.activationReady || state.state !== 'admitted') {
        throw new Error(
          'Inbox contains an invalid activation readiness marker.',
        );
      }
      state.activationReady = true;
    } else if (event.type === 'user.message.cancel_requested') {
      const state = this.required(event.identity);
      if (state.state === 'finished' || state.cancelRequested)
        throw new Error('Inbox contains an invalid cancellation request.');
      state.cancelRequested = true;
      if (state.state === 'admitted') {
        state.state = 'finished';
        state.outcome = 'cancelled';
        state.finishedAt = event.at;
      }
    } else if (event.type === 'user.message.processing') {
      const state = this.required(event.identity);
      this.assertFenceIdentity(event.identity, event.fence);
      if (
        !state.activationReady ||
        state.state === 'finished' ||
        (state.fence !== undefined && event.fence.epoch <= state.fence.epoch)
      ) {
        throw new Error('Inbox contains an invalid processing fence.');
      }
      state.state = 'processing';
      state.fence = structuredClone(event.fence);
    } else {
      const state = this.required(event.identity);
      this.assertFenceIdentity(event.identity, event.fence);
      if (
        state.state !== 'processing' ||
        !isDeepStrictEqual(state.fence, event.fence)
      ) {
        throw new Error('Inbox contains an invalid message terminal.');
      }
      state.state = 'finished';
      state.outcome = event.outcome;
      state.finishedAt = event.at;
    }
    this.nextSequence += 1;
  }

  private required(input: ManagedSessionMessageIdentity): MessageState {
    const state = this.messages.get(messageKey(input));
    if (!state) {
      throw new Error(
        `Managed Session message ${JSON.stringify(input.messageId)} not found.`,
      );
    }
    return state;
  }

  private assertFenceIdentity(
    messageIdentity: ManagedSessionMessageIdentity,
    activationFence: ManagedActivationFence,
  ): void {
    if (!fenceMatchesMessage(messageIdentity, activationFence)) {
      throw new Error('Activation fence does not match the message identity.');
    }
  }

  private staleFence(
    messageIdentity: ManagedSessionMessageIdentity,
    activationFence: ManagedActivationFence,
  ): ManagedSessionMessageStaleFenceError {
    return new ManagedSessionMessageStaleFenceError(
      `Managed Session message ${JSON.stringify(messageIdentity.messageId)} fence at epoch ${activationFence.epoch} is stale.`,
    );
  }
}
