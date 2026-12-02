/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFile, mkdir, readFile, stat, truncate } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { FileManagedTerminalIdentityStore } from './managed-terminal-identity-store.js';
import {
  encodeManagedJournalSnapshot,
  MANAGED_JOURNAL_COMPACT_BYTES,
  parseManagedJournalSnapshot,
  replaceManagedJournalWithSnapshot,
  syncManagedJournalDirectory,
} from './managed-journal-snapshot.js';

// 【補足】このファイルの役割: マネージドセッションの「アクティベーション」（ユーザーメッセージ等を契機に
// セッションを 1 回実行させる要求）を、キューとリース（lease、期限付きの担当権）で管理する永続ストア。
// 状態はファイル上の追記型ジャーナル（JSON Lines、1 行 1 イベント）に記録し、起動時に再生（replay）して
// メモリ上の Map を復元する。肥大化したらスナップショット 1 行に圧縮（compaction）する。
// 状態遷移: queued（待ち）→ assigned（ワーカーがリース取得）→ released（completed / failed で終了）。
//           queued のままキャンセルされた場合も released（failed）になる。
// 同一セッション内ではキュー順（queueSequence）の最古のものしか実行できず（セッション内の直列実行）、
// リースの epoch（世代番号）で古いワーカーの書き込みを弾く（フェンシング）。
// 主な利用元: embedded-harness-scheduler.ts（EmbeddedHarnessScheduler がこのストアの上でスケジューリングする）。
// 関連: managed-journal-snapshot.ts（スナップショット圧縮）、managed-terminal-identity-store.ts（終了状態の固定保存）。

// 【補足】アクティベーションを一意に識別するキー（テナント・セッション・アクティベーション ID）。
export interface ManagedActivationIdentity {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly activationId: string;
}

// 【補足】キューに入れるアクティベーションの内容。payloadRef は実行内容（ユーザーメッセージ等）への参照、
// reason は起動理由、recovery: 'replay_safe' は「クラッシュ後に再実行しても安全」であることの宣言。
// 現状はどちらも 1 種類の値しか許さないリテラル型（将来の拡張用の枠と思われる【推測】）。
export interface ManagedActivationDescriptor extends ManagedActivationIdentity {
  readonly payloadRef: string;
  readonly reason: 'user_message';
  readonly recovery: 'replay_safe';
}

// 【補足】フェンス: 「どのワーカーが、どの世代（epoch）で担当しているか」。renew/release 時の本人確認に使う。
export interface ManagedActivationFence extends ManagedActivationIdentity {
  readonly workerId: string;
  readonly epoch: number;
}

// 【補足】リース: フェンスに有効期限（expiresAt、エポックミリ秒）を加えたもの。期限切れなら他ワーカーが再取得できる。
export interface ManagedActivationLease extends ManagedActivationFence {
  readonly expiresAt: number;
}

export type ManagedActivationOutcome = 'completed' | 'failed';

// 【補足】外部へ返す読み取り専用のスナップショット（内部状態 ActivationState の複製）。
// queueSequence はキューに入ったときのジャーナル番号で、実行順序の基準になる。
export interface ManagedActivationSnapshot {
  readonly descriptor: ManagedActivationDescriptor;
  readonly queuedAt: number;
  readonly queueSequence: number;
  readonly status: 'queued' | 'assigned' | 'released';
  readonly lease?: ManagedActivationLease;
  readonly outcome?: ManagedActivationOutcome;
  readonly releasedAt?: number;
}

// 【補足】キュー長の上限（全体・テナントごと）。enqueue() の呼び出しごとに渡される。
export interface ManagedActivationQueueLimits {
  readonly maxQueued: number;
  readonly maxQueuedPerTenant: number;
}

// 【補足】enqueue() の結果。created=false は同じ ID が既に存在した（冪等な再送）ことを示す。
export interface ManagedActivationEnqueueResult {
  readonly created: boolean;
  readonly activation: ManagedActivationSnapshot;
}

// 【補足】clock はテストで時刻を差し替えるための注入ポイント（既定は Date.now）。
export interface FileManagedActivationStoreOptions {
  readonly clock?: () => number;
}

// 【補足】キューが満杯で受け付けられなかったことを表す例外。retryable=true なので呼び出し側は後で再試行できる。
export class ManagedActivationAdmissionError extends Error {
  readonly retryable = true;

  constructor(
    readonly code: 'GLOBAL_QUEUE_FULL' | 'TENANT_QUEUE_FULL',
    message: string,
  ) {
    super(message);
    this.name = 'ManagedActivationAdmissionError';
  }
}

// 【補足】渡されたリースが古い（期限切れ・別ワーカー・別 epoch）ことを表す例外。
export class ManagedActivationStaleLeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedActivationStaleLeaseError';
  }
}

// 【補足】メモリ上の可変な内部状態（ManagedActivationSnapshot の readonly を外したもの）。
interface ActivationState {
  descriptor: ManagedActivationDescriptor;
  queuedAt: number;
  queueSequence: number;
  status: 'queued' | 'assigned' | 'released';
  lease?: ManagedActivationLease;
  outcome?: ManagedActivationOutcome;
  releasedAt?: number;
}

// 【補足】ジャーナルイベントの共通部分。v はフォーマット版、sequence は 1 から連番、at は記録時刻。
interface EventBase {
  readonly v: 1;
  readonly sequence: number;
  readonly at: number;
}

// 【補足】ジャーナルに書くイベントの判別可能ユニオン（discriminated union）。type フィールドで種類を判別し、
// TS は分岐内で型を自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
type JournalEvent =
  | (EventBase & {
      readonly type: 'activation.cancelled';
      readonly identity: ManagedActivationIdentity;
    })
  | (EventBase & {
      readonly type: 'activation.queued';
      readonly activation: ManagedActivationDescriptor;
    })
  | (EventBase & {
      readonly type: 'activation.assigned';
      readonly lease: ManagedActivationLease;
    })
  | (EventBase & {
      readonly type: 'activation.renewed';
      readonly lease: ManagedActivationLease;
    })
  | (EventBase & {
      readonly type: 'activation.released';
      readonly identity: ManagedActivationIdentity;
      readonly workerId: string;
      readonly epoch: number;
      readonly outcome: ManagedActivationOutcome;
    });

type JsonObject = Record<string, unknown>;

// 【補足】以下は JSON から読んだ値を検証する小さなヘルパー群（不正なら Error を投げる）。
// object: プレーンなオブジェクトか、text: 空でない文字列か、integer: 最小値以上の安全な整数か、
// positive / timestamp: 引数の数値検証。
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

// 【補足】identity / descriptor / lease / outcome: 不明な値（unknown）を検証して各型に変換するパーサー。
// 余分なフィールドを除いた新しいオブジェクトを返すので、入力の不要な値が内部状態に紛れ込まない。
function identity(value: unknown): ManagedActivationIdentity {
  const record = object(value, 'identity');
  return {
    tenantId: text(record, 'tenantId'),
    sessionId: text(record, 'sessionId'),
    activationId: text(record, 'activationId'),
  };
}

function descriptor(value: unknown): ManagedActivationDescriptor {
  const record = object(value, 'activation');
  const reason = record['reason'];
  if (reason !== 'user_message') {
    throw new Error('reason is invalid.');
  }
  if (record['recovery'] !== 'replay_safe') {
    throw new Error("recovery must be 'replay_safe'.");
  }
  return {
    ...identity(record),
    payloadRef: text(record, 'payloadRef'),
    reason,
    recovery: 'replay_safe',
  };
}

function lease(value: unknown): ManagedActivationLease {
  const record = object(value, 'lease');
  return {
    ...identity(record),
    workerId: text(record, 'workerId'),
    epoch: integer(record, 'epoch', 1),
    expiresAt: integer(record, 'expiresAt'),
  };
}

function outcome(value: unknown): ManagedActivationOutcome {
  if (value !== 'completed' && value !== 'failed') {
    throw new Error('outcome is invalid.');
  }
  return value;
}

// 【補足】ジャーナル先頭に置かれ得る圧縮スナップショット行（それまでの全状態を 1 行に保存したもの）。
interface JournalSnapshot {
  readonly type: 'activation.snapshot';
  readonly state: JsonObject;
}

// 【補足】ジャーナルの 1 行を解析してイベントかスナップショットに変換する。失敗時は行番号付きのエラーにする。
function parseEvent(
  line: string,
  lineNumber: number,
): JournalEvent | JournalSnapshot {
  try {
    const record = object(JSON.parse(line), 'event');
    if (record['type'] === 'activation.snapshot') {
      return {
        type: 'activation.snapshot',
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
      case 'activation.queued':
        return {
          ...base,
          type: 'activation.queued',
          activation: descriptor(record['activation']),
        };
      case 'activation.assigned':
      case 'activation.renewed':
        return { ...base, type: record['type'], lease: lease(record['lease']) };
      case 'activation.cancelled':
        return {
          ...base,
          type: 'activation.cancelled',
          identity: identity(record['identity']),
        };
      case 'activation.released':
        return {
          ...base,
          type: 'activation.released',
          identity: identity(record['identity']),
          workerId: text(record, 'workerId'),
          epoch: integer(record, 'epoch', 1),
          outcome: outcome(record['outcome']),
        };
      default:
        throw new Error('event type is unknown.');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Managed activation journal line ${lineNumber} is invalid: ${message}`,
    );
  }
}

// 【補足】Map のキー。配列を JSON 文字列化することで、区切り文字の衝突なく複合キーを作れる。
// activationKey はアクティベーション単位、sessionKey はセッション単位（epoch の管理・直列化に使う）。
function activationKey(value: ManagedActivationIdentity): string {
  return JSON.stringify([value.tenantId, value.sessionId, value.activationId]);
}

function sessionKey(value: ManagedActivationIdentity): string {
  return JSON.stringify([value.tenantId, value.sessionId]);
}

// 【補足】内部状態から外部用スナップショットを作る。structuredClone（深いコピー）で、呼び出し側が
// 返り値を書き換えても内部状態に影響しないようにしている。undefined の任意フィールドは含めない。
function snapshot(state: ActivationState): ManagedActivationSnapshot {
  return structuredClone({
    descriptor: state.descriptor,
    queuedAt: state.queuedAt,
    queueSequence: state.queueSequence,
    status: state.status,
    ...(state.lease ? { lease: state.lease } : {}),
    ...(state.outcome ? { outcome: state.outcome } : {}),
    ...(state.releasedAt === undefined ? {} : { releasedAt: state.releasedAt }),
  });
}

/** Single-process durable adapter; the same file must have only one owner. （単一プロセス用の永続アダプター。同じファイルの所有者は 1 つだけでなければならない） */
export class FileManagedActivationStore {
  // 【補足】activations: activationKey → 状態。Map は挿入順を保つので、listRunnable() の「セッションごとの最初」は
  // キュー順で最古のものになる。nextEpoch: sessionKey → 次に払い出す epoch。nextSequence: 次のジャーナル連番。
  // tail: 操作を直列化する Promise チェーン。fatalError: 復旧不能な失敗後に設定され、以後すべての操作を拒否する。
  private readonly activations = new Map<string, ActivationState>();
  private readonly nextEpoch = new Map<string, number>();
  private nextSequence = 1;
  private tail: Promise<void> = Promise.resolve();
  private fatalError: Error | undefined;
  /** File bytes known to end at a complete event boundary. （完全なイベント境界で終わっていると分かっているファイルのバイト数） */
  private syncedBytes = 0;
  // 【補足】snapshotBytes: 先頭スナップショット行のバイト数（圧縮の判定に使う）。
  // terminals: 終了（released）したアクティベーションの最終状態を固定保存する補助ストア。
  private snapshotBytes = 0;
  private readonly terminals: FileManagedTerminalIdentityStore<ManagedActivationSnapshot>;

  private constructor(
    readonly filePath: string,
    private readonly clock: () => number,
  ) {
    this.terminals = new FileManagedTerminalIdentityStore(
      filePath,
      'activation',
    );
  }

  // 【補足】ジャーナルファイルを読み込んでストアを復元する（ファイルが無ければ空のストア）。手順:
  // 1. 最後が改行で終わっていなければ、書き込み途中でクラッシュした「破れた末尾（torn tail）」とみなし、
  //    最後の改行までを有効範囲とする（1 行も完全でなく先頭が '{"v":1,' でもなければ別ファイルとみなして拒否）。
  // 2. 各行を解析して apply() で状態を再生する（スナップショット行は先頭にしか置けない）。
  // 3. 破れた末尾があればファイルを有効長に切り詰める（truncate）。
  static async open(
    filePath: string,
    options: FileManagedActivationStoreOptions = {},
  ): Promise<FileManagedActivationStore> {
    const store = new FileManagedActivationStore(
      filePath,
      options.clock ?? Date.now,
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
      throw new Error('Managed activation journal has no complete record.');
    }
    const lines = contents
      .subarray(0, validLength)
      .toString('utf8')
      .split('\n');
    lines.pop();
    lines.forEach((line, index) => {
      if (!line) {
        throw new Error(
          `Managed activation journal line ${index + 1} is empty.`,
        );
      }
      const record = parseEvent(line, index + 1);
      if (record.type === 'activation.snapshot') {
        if (index !== 0) {
          throw new Error('Managed activation snapshot must be first.');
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

  // 【補足】アクティベーションをキューに追加する（冪等）。
  // 入力は structuredClone で即座に複製する（serial で後から実行されるまでに呼び出し側が書き換えても影響しないように）。
  // 同じ ID が既にあれば、内容が完全一致なら既存の状態を created=false で返し、異なればエラー。
  // 上限超過なら ManagedActivationAdmissionError。成功したら activation.queued をジャーナルに追記する。
  enqueue(
    input: ManagedActivationDescriptor,
    limits: ManagedActivationQueueLimits,
  ): Promise<ManagedActivationEnqueueResult> {
    const capturedInput = structuredClone(input);
    const capturedLimits = structuredClone(limits);
    return this.serial(async () => {
      const at = this.getCurrentTime();
      const activation = descriptor(capturedInput);
      positive('maxQueued', capturedLimits.maxQueued);
      positive('maxQueuedPerTenant', capturedLimits.maxQueuedPerTenant);
      if (capturedLimits.maxQueuedPerTenant > capturedLimits.maxQueued) {
        throw new Error('maxQueuedPerTenant cannot exceed maxQueued.');
      }
      const existing = this.activations.get(activationKey(activation));
      if (existing) {
        if (!isDeepStrictEqual(existing.descriptor, activation)) {
          throw new Error(
            `Managed activation '${activation.activationId}' was reused with different data.`,
          );
        }
        return {
          created: false,
          activation:
            existing.status === 'released'
              ? await this.readTerminalState(existing)
              : snapshot(existing),
        };
      }

      const queued = [...this.activations.values()].filter(
        (state) => state.status === 'queued',
      );
      if (queued.length >= capturedLimits.maxQueued) {
        throw new ManagedActivationAdmissionError(
          'GLOBAL_QUEUE_FULL',
          `Managed activation queue is full (${capturedLimits.maxQueued}).`,
        );
      }
      if (
        queued.filter(
          (state) => state.descriptor.tenantId === activation.tenantId,
        ).length >= capturedLimits.maxQueuedPerTenant
      ) {
        throw new ManagedActivationAdmissionError(
          'TENANT_QUEUE_FULL',
          `Managed activation queue for tenant '${activation.tenantId}' is full (${capturedLimits.maxQueuedPerTenant}).`,
        );
      }

      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at,
        type: 'activation.queued',
        activation,
      });
      return {
        created: true,
        activation: snapshot(this.activations.get(activationKey(activation))!),
      };
    });
  }

  // 【補足】queued 状態のものだけをキャンセルする（released / failed になる）。キャンセルしたら true。
  cancelQueued(input: ManagedActivationIdentity): Promise<boolean> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const activation = identity(captured);
      const state = this.activations.get(activationKey(activation));
      if (!state || state.status !== 'queued') return false;
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at: this.getCurrentTime(),
        type: 'activation.cancelled',
        identity: activation,
      });
      return true;
    });
  }

  // 【補足】ワーカーがアクティベーションの担当権（リース）を取得する。取得できない場合は undefined:
  // 存在しない / 終了済み / 他者の有効なリースがある / 同じセッションにより古い未完了のものがある。
  // 取得できたらセッションの次の epoch を割り当て、activation.assigned を記録する（apply で nextEpoch が進む）。
  // 期限切れリースの再取得では epoch が増えるので、古いワーカーの renew/release は stale として拒否される。
  claim(
    input: ManagedActivationIdentity,
    workerId: string,
    leaseDurationMs: number,
  ): Promise<ManagedActivationLease | undefined> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const at = this.getCurrentTime();
      const activation = identity(captured);
      if (!workerId.trim()) throw new Error('workerId must be non-empty.');
      positive('leaseDurationMs', leaseDurationMs);
      const state = this.activations.get(activationKey(activation));
      if (
        !state ||
        state.status === 'released' ||
        (state.status === 'assigned' && state.lease!.expiresAt > at) ||
        !this.isOldest(state)
      ) {
        return undefined;
      }
      const expiresAt = at + leaseDurationMs;
      if (!Number.isSafeInteger(expiresAt)) {
        throw new Error('lease expiry exceeds safe integer range.');
      }
      const key = sessionKey(activation);
      const assigned: ManagedActivationLease = {
        ...activation,
        workerId,
        epoch: this.nextEpoch.get(key) ?? 1,
        expiresAt,
      };
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at,
        type: 'activation.assigned',
        lease: assigned,
      });
      return structuredClone(assigned);
    });
  }

  // 【補足】リースの期限を延長する。現在有効なリースでなければ StaleLeaseError。
  // 新しい期限が現在の期限より延びない場合は記録せず現行リースを返す（不要なジャーナル書き込みの回避）。
  renew(
    input: ManagedActivationLease,
    leaseDurationMs: number,
  ): Promise<ManagedActivationLease> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const at = this.getCurrentTime();
      const currentLease = lease(captured);
      positive('leaseDurationMs', leaseDurationMs);
      const state = this.current(currentLease, at);
      const expiresAt = at + leaseDurationMs;
      if (!Number.isSafeInteger(expiresAt)) {
        throw new Error('lease expiry exceeds safe integer range.');
      }
      if (expiresAt <= state.lease!.expiresAt) {
        return structuredClone(state.lease!);
      }
      const renewed = { ...state.lease!, expiresAt };
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at,
        type: 'activation.renewed',
        lease: renewed,
      });
      return structuredClone(renewed);
    });
  }

  // 【補足】実行完了（completed / failed）を記録して担当権を手放す。現在有効なリースでなければ StaleLeaseError。
  release(
    input: ManagedActivationLease,
    result: ManagedActivationOutcome,
  ): Promise<ManagedActivationSnapshot> {
    const capturedInput = structuredClone(input);
    const capturedResult = structuredClone(result);
    return this.serial(async () => {
      const at = this.getCurrentTime();
      const currentLease = lease(capturedInput);
      this.current(currentLease, at);
      const releaseOutcome = outcome(capturedResult);
      await this.persist({
        v: 1,
        sequence: this.nextSequence,
        at,
        type: 'activation.released',
        identity: identity(currentLease),
        workerId: currentLease.workerId,
        epoch: currentLease.epoch,
        outcome: releaseOutcome,
      });
      return snapshot(this.activations.get(activationKey(currentLease))!);
    });
  }

  // 【補足】終了済みアクティベーションの最終状態を返す（未終了・不明なら undefined）。
  readTerminal(
    input: ManagedActivationIdentity,
  ): Promise<ManagedActivationSnapshot | undefined> {
    const captured = structuredClone(input);
    return this.serial(async () => {
      const state = this.activations.get(activationKey(identity(captured)));
      return state?.status === 'released'
        ? this.readTerminalState(state)
        : undefined;
    });
  }

  // 【補足】終了状態を terminals ストアで固定・照合して返す（初回は保存、以後は同一内容であることを検証）。
  private readTerminalState(
    state: ActivationState,
  ): Promise<ManagedActivationSnapshot> {
    const { tenantId, sessionId, activationId } = state.descriptor;
    return this.terminals.read(
      [tenantId, sessionId, activationId],
      snapshot(state),
    );
  }

  get(input: ManagedActivationIdentity): ManagedActivationSnapshot | undefined {
    const state = this.activations.get(activationKey(input));
    return state ? snapshot(state) : undefined;
  }

  // 【補足】未終了（queued / assigned）のものをキュー順で返す。
  listPending(): ManagedActivationSnapshot[] {
    return [...this.activations.values()]
      .filter((state) => state.status !== 'released')
      .sort((left, right) => left.queueSequence - right.queueSequence)
      .map(snapshot);
  }

  // 【補足】今すぐ実行可能なものを返す: セッションごとに最古の未終了アクティベーションを 1 つ選び、
  // それが queued か、assigned でもリースが期限切れのもの（担当ワーカーが落ちた可能性）に限る。
  // `state.lease!` の `!` は非 null アサーション（assigned なら lease が必ずある前提を型に伝える）。
  listRunnable(): ManagedActivationSnapshot[] {
    const at = this.getCurrentTime();
    const first = new Map<string, ActivationState>();
    for (const state of this.activations.values()) {
      if (state.status === 'released') continue;
      const key = sessionKey(state.descriptor);
      if (!first.has(key)) first.set(key, state);
    }
    return [...first.values()]
      .filter(
        (state) => state.status === 'queued' || state.lease!.expiresAt <= at,
      )
      .sort((left, right) => left.queueSequence - right.queueSequence)
      .map(snapshot);
  }

  getCurrentTime(): number {
    const value = this.clock();
    timestamp('clock', value);
    return value;
  }

  // 【補足】致命的エラーで停止している場合、その原因を返す（スケジューラが停止判定に使う）。
  get haltedError(): Error | undefined {
    return this.fatalError;
  }

  // 【補足】全操作を 1 本の Promise チェーンで直列化する（Node.js はシングルスレッドだが、await を挟むと
  // 処理が交互に進むため、状態の読み取りとジャーナル追記の間に他の操作が割り込まないようにする）。
  // 致命的エラー後は以降の操作をすべて同じエラーで拒否する。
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

  // 【補足】イベントをジャーナルに追記（flush: true で fsync 相当）し、成功したら apply() でメモリに反映する。
  // 「書けてから反映」の順なので、メモリとファイルの内容が食い違わない。
  // 追記失敗時は末尾を syncedBytes まで切り詰めて修復し、修復できれば一時的な失敗として元の例外を投げるだけ（ストアは継続）、
  // 修復できなければ fatalError を設定してストアを停止する。
  private async persist(event: JournalEvent): Promise<void> {
    await this.compactIfNeeded();
    const line = Buffer.from(`${JSON.stringify(event)}\n`);
    try {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, line, {
        flush: true,
        mode: 0o600,
      });
    } catch (error) {
      // A failed append may have torn the tail. The open() loader repairs
      // exactly that by truncating to the last complete line, so do the same
      // here: if the journal is back at the last byte this store synced, the
      // write provably never happened and the failure is transient. The
      // length is observed, not assumed: truncate() extends a shorter file
      // with NUL bytes and reports success, so on its own it cannot tell a
      // torn tail apart from a journal that lost synced bytes out of band —
      // that is consistency damage, and consistency damage is fatal.
      //
      // 日本語
      // 追記に失敗すると末尾が破れている（torn）可能性がある。open() のローダーは最後の完全な行まで切り詰めることで
      // まさにそれを修復するので、ここでも同じことをする: ジャーナルがこのストアが最後に同期したバイト位置に
      // 戻っていれば、書き込みは決して起こらなかったと証明でき、失敗は一時的なものである。長さは仮定ではなく
      // 観測する: truncate() は短いファイルを NUL バイトで延長して成功を報告するので、それだけでは破れた末尾と、
      // 同期済みバイトを外部要因で失ったジャーナルとを区別できない — 後者は整合性の破損であり、整合性の破損は致命的である。
      const failure = error instanceof Error ? error : new Error(String(error));
      try {
        const { size } = await stat(this.filePath);
        if (size < this.syncedBytes) {
          throw new Error(
            `Managed activation journal holds ${size} bytes, short of` +
              ` the ${this.syncedBytes} already synced.`,
          );
        }
        // Only a torn tail needs the truncate: at exactly the synced length
        // the journal is intact and the failed write provably never
        // happened, so a no-op truncate a read-only filesystem refuses must
        // not halt the healthy store (review round 9, R9-5).
        // 切り詰めが必要なのは末尾が破れている場合だけ: ちょうど同期済みの長さならジャーナルは無傷で、
        // 失敗した書き込みは決して起こらなかったと証明できる。よって読み取り専用ファイルシステムが拒否するような
        // 無意味な truncate で、健全なストアを停止させてはならない（レビュー第 9 ラウンド、R9-5）。
        if (size > this.syncedBytes) {
          await truncate(this.filePath, this.syncedBytes);
        }
      } catch (repairError) {
        if (
          (repairError as NodeJS.ErrnoException).code !== 'ENOENT' ||
          this.syncedBytes !== 0
        ) {
          // The halt is caused by the failed repair, not the original
          // transient write failure — keep it on the causal chain.
          // 停止の原因は修復の失敗であって、元の一時的な書き込み失敗ではない — 因果の連鎖（cause）に残しておく。
          // 【補足】ただしファイル自体が存在せず（ENOENT）同期済みバイトも 0 の場合は、失うデータが無いので停止しない。
          failure.cause = repairError;
          this.fatalError = failure;
        }
      }
      throw this.fatalError ?? failure;
    }
    try {
      this.apply(event);
    } catch (error) {
      this.fatalError =
        error instanceof Error ? error : new Error(String(error));
      throw this.fatalError;
    }
    this.syncedBytes += line.byteLength;
  }

  // 【補足】スナップショット以降の追記量が閾値（MANAGED_JOURNAL_COMPACT_BYTES とスナップショットサイズの大きい方）
  // 以上になったら、現在の全状態を 1 行のスナップショットにしてジャーナルを置き換える（ログの肥大化防止）。
  // 置き換えに失敗した場合はファイル状態が不確実なので致命的エラーとして停止する。
  private async compactIfNeeded(): Promise<void> {
    if (
      this.syncedBytes - this.snapshotBytes <
      Math.max(MANAGED_JOURNAL_COMPACT_BYTES, this.snapshotBytes)
    ) {
      return;
    }
    const bytes = encodeManagedJournalSnapshot('activation.snapshot', {
      nextSequence: this.nextSequence,
      activations: [...this.activations.values()].map(snapshot),
      nextEpoch: Object.fromEntries(this.nextEpoch),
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

  // 【補足】スナップショット行から状態を復元する。nextEpoch のキーが正規の JSON 配列表現であること、
  // アクティベーションがキュー順に並び重複がないこと、assigned のリースの epoch が nextEpoch 未満であること、
  // released にだけ outcome / releasedAt があることなど、ジャーナル再生と同じ不変条件を厳密に検証する。
  private restoreSnapshot(saved: JsonObject): void {
    this.nextSequence = integer(saved, 'nextSequence', 1);
    const epochs = object(saved['nextEpoch'], 'nextEpoch');
    for (const [key, value] of Object.entries(epochs)) {
      const scope: unknown = JSON.parse(key);
      if (
        !Array.isArray(scope) ||
        scope.length !== 2 ||
        scope.some((part) => typeof part !== 'string' || !part.trim()) ||
        JSON.stringify(scope) !== key
      ) {
        throw new Error('Activation snapshot Session identity is invalid.');
      }
      this.nextEpoch.set(key, integer({ epoch: value }, 'epoch', 2));
    }
    if (!Array.isArray(saved['activations'])) {
      throw new Error('Activation snapshot activations must be an array.');
    }
    let previousSequence = 0;
    for (const item of saved['activations']) {
      const record = object(item, 'activation snapshot');
      const activation = descriptor(record['descriptor']);
      const queueSequence = integer(record, 'queueSequence', 1);
      if (
        queueSequence <= previousSequence ||
        queueSequence >= this.nextSequence ||
        this.activations.has(activationKey(activation))
      ) {
        throw new Error('Activation snapshot identity or order is invalid.');
      }
      const state: ActivationState = {
        descriptor: activation,
        queuedAt: integer(record, 'queuedAt'),
        queueSequence,
        status: record['status'] as ActivationState['status'],
      };
      if (state.status === 'assigned') {
        state.lease = lease(record['lease']);
        if (
          activationKey(state.lease) !== activationKey(activation) ||
          state.lease.epoch >= (this.nextEpoch.get(sessionKey(activation)) ?? 1)
        ) {
          throw new Error(
            'Activation snapshot lease or next epoch is invalid.',
          );
        }
      } else if (record['lease'] !== undefined) {
        throw new Error('Activation snapshot has an unexpected lease.');
      }
      if (state.status === 'released') {
        state.outcome = outcome(record['outcome']);
        state.releasedAt = integer(record, 'releasedAt');
      } else if (
        !['queued', 'assigned'].includes(state.status) ||
        record['outcome'] !== undefined ||
        record['releasedAt'] !== undefined
      ) {
        throw new Error('Activation snapshot terminal state is invalid.');
      }
      this.activations.set(activationKey(activation), state);
      previousSequence = queueSequence;
    }
  }

  // 【補足】イベントを 1 件メモリ状態に適用する（ジャーナル再生と新規追記の両方で使う唯一の状態遷移関数）。
  // 連番の飛び・重複や、不正な遷移（例: 最古でないものの assign、期限内の他者リースの横取り、期限を延ばさない renew）
  // を見つけたら例外を投げる。こうしてファイルの内容が常に正しい遷移列であることを保証する。
  private apply(event: JournalEvent): void {
    if (event.sequence !== this.nextSequence) {
      throw new Error(
        `Expected journal sequence ${this.nextSequence}, got ${event.sequence}.`,
      );
    }
    timestamp('event.at', event.at);
    if (event.type === 'activation.queued') {
      if (this.activations.has(activationKey(event.activation))) {
        throw new Error('Journal queues the same activation twice.');
      }
      this.activations.set(activationKey(event.activation), {
        descriptor: structuredClone(event.activation),
        queuedAt: event.at,
        queueSequence: event.sequence,
        status: 'queued',
      });
    } else if (event.type === 'activation.cancelled') {
      const state = this.activations.get(activationKey(event.identity));
      if (!state || state.status !== 'queued')
        throw new Error('Journal contains an invalid queued cancellation.');
      state.status = 'released';
      state.outcome = 'failed';
      state.releasedAt = event.at;
    } else if (event.type === 'activation.assigned') {
      const state = this.activations.get(activationKey(event.lease));
      const expectedEpoch = this.nextEpoch.get(sessionKey(event.lease)) ?? 1;
      if (
        !state ||
        state.status === 'released' ||
        !this.isOldest(state) ||
        (state.status === 'assigned' && state.lease!.expiresAt > event.at) ||
        event.lease.epoch !== expectedEpoch ||
        event.lease.expiresAt <= event.at
      ) {
        throw new Error('Journal contains an invalid activation assignment.');
      }
      state.status = 'assigned';
      state.lease = structuredClone(event.lease);
      this.nextEpoch.set(sessionKey(event.lease), expectedEpoch + 1);
    } else if (event.type === 'activation.renewed') {
      const state = this.current(event.lease, event.at);
      if (event.lease.expiresAt <= state.lease!.expiresAt) {
        throw new Error('Journal renewal does not extend the lease.');
      }
      state.lease = structuredClone(event.lease);
    } else {
      const state = this.current(
        {
          ...event.identity,
          workerId: event.workerId,
          epoch: event.epoch,
        },
        event.at,
      );
      state.status = 'released';
      state.outcome = event.outcome;
      state.releasedAt = event.at;
      delete state.lease;
    }
    this.nextSequence += 1;
  }

  // 【補足】指定のフェンス（ワーカー ID・epoch）が現在有効なリースと一致し、期限内であることを確認して状態を返す。
  private current(input: ManagedActivationFence, at: number): ActivationState {
    const state = this.activations.get(activationKey(input));
    if (
      !state ||
      state.status !== 'assigned' ||
      state.lease!.workerId !== input.workerId ||
      state.lease!.epoch !== input.epoch ||
      state.lease!.expiresAt <= at
    ) {
      throw new ManagedActivationStaleLeaseError(
        `Managed activation lease '${input.activationId}' at epoch ${input.epoch} is stale.`,
      );
    }
    return state;
  }

  // 【補足】同じセッションに、candidate より前にキューに入った未終了のアクティベーションが無いか（＝最古か）。
  private isOldest(candidate: ActivationState): boolean {
    const key = sessionKey(candidate.descriptor);
    return ![...this.activations.values()].some(
      (state) =>
        state.status !== 'released' &&
        state.queueSequence < candidate.queueSequence &&
        sessionKey(state.descriptor) === key,
    );
  }
}
