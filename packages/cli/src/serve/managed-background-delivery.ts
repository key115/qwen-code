/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { ShellExecutionResult } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  type ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import { LocalShellStreamCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-stream-capture.js';
import { ResourceToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import {
  BACKGROUND_SEGMENT_BYTES,
  BACKGROUND_SEGMENTS_PER_PAGE,
  MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
  type ManagedDeliveryEntry,
  type ManagedDeliveryResource,
  type ManagedMonitorStopReason,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import { monitorNotificationText } from './hosted-monitor-notification.js';
import type {
  ManagedShellCaptureSink,
  ToolResultAcknowledgement,
} from './managed-runtime-tool-executor.js';
import type { ShellPublisherDescriptor } from './managed-shell-publisher.js';

// Phase 3b of #17453, Slice 1: the worker owns the background capture. The
// running SHA-256 lives in this process for the stream's whole life, so a
// Harness restart continues the same capture instead of reporting
// producer_lost. Everything that must become durable is a numbered delivery
// entry; the worker drops an entry only after a consumer acknowledges it.
//
// 日本語
// #17453 のフェーズ 3b、スライス 1: バックグラウンド出力のキャプチャはワーカーが所有する。ストリームの
// 実行中ずっと SHA-256 の計算状態がこのプロセス内にあるので、Harness が再起動しても producer_lost を
// 報告せず同じキャプチャを継続できる。永続化すべきものはすべて番号付きの配信エントリー（delivery entry）と
// なり、ワーカーはコンシューマーが確認応答（ack）した後にのみエントリーを破棄する。
//
// 【補足】このファイルの役割（まとめ）: managed-runtime ワーカー上のバックグラウンド Shell / Monitor の
// 出力を、順序番号（deliverySeq）付きのアウトボックス（outbox）に積み、配信先へ確実に届ける仕組み。
// - WorkerDeliveryResourceStore: 出力の断片やマニフェストなどのリソースをメモリに保持するストア
// - BackgroundDeliveryRun: 1 実行分のアウトボックスと配信状態。'attached'（常駐 Harness へ push）と
//   'held'（push できず保持中。Broker がロングポーリングで pull）の 2 モードを持つ
// - WorkerBackgroundCaptureSink: core の LocalShellStreamCapture を包み、マニフェストの改訂ごとに
//   output エントリー、終了時に terminal エントリーを積む
// - WorkerMonitorPolicy: Monitor（出力行を監視して通知する機能）の行分割・デバウンス・アイドル
//   タイムアウト・最大イベント数を実装し、observation エントリーを積む
// 生成は managed-shell-publisher.ts、利用は managed-runtime-tool-executor.ts。配信先の受け口は
// hosted-shell-publisher.ts（operation: 'deliver'）、Broker の pull は managed-shell-publisher.ts の pullForStage 呼び出し。

// 【補足】各定数: 部分行のフラッシュ待ち 250ms、実行ごとのアウトボックス上限 8MiB、push 再試行の
// 指数バックオフ（1 秒から最大 30 秒）、Monitor のデバウンス下限 1 秒。
const PARTIAL_FLUSH_MS = 250;
/** Per-run outbox budget, sized above the largest single flush batch. （実行ごとのアウトボックス容量。1 回のフラッシュで積まれる最大量より大きくしてある） */
const RUN_OUTBOX_BYTES = 8 * 1024 * 1024;
const PUSH_RETRY_BASE_MS = 1000;
const PUSH_RETRY_MAX_MS = 30_000;
const MONITOR_DEBOUNCE_FLOOR_MS = 1000;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 【補足】バッファ済みリソース 1 件。index は挿入順の通し番号（since/release の基準）。
interface BufferedResource {
  readonly index: number;
  readonly ref: ManagedSessionDurableRef;
  readonly bytes: Buffer;
}

/**
 * The worker's local resource store: it computes every complete
 * ManagedSessionDurableRef without contacting the Store, buffers the bytes,
 * and tracks insertion order so each manifest revision can carry exactly the
 * resources it introduced. Republishing under the same ID and digest is a
 * no-op; a different digest under the same ID is a conflict.
 *
 * 日本語
 * ワーカーのローカルなリソースストア: Store に問い合わせずに完全な ManagedSessionDurableRef をすべて
 * 計算し、バイト列をバッファし、挿入順を追跡して、各マニフェスト改訂がそれによって新たに導入された
 * リソースだけを正確に運べるようにする。同じ ID・同じダイジェストでの再公開は何もしない。同じ ID で
 * ダイジェストが異なれば競合（例外）とする。
 * 【補足】ref（参照）は resourceId・kind・バイト長・SHA-256 ダイジェストを持ち、受信側はこれで内容の
 * 完全性を検証できる。publish/read は async だが実際はメモリ操作のみ（インターフェース互換のため）。
 */
export class WorkerDeliveryResourceStore {
  private readonly byId = new Map<string, BufferedResource>();
  private ordered: BufferedResource[] = [];
  private nextIndex = 0;

  async publish(
    kind: string,
    bytes: Buffer,
    resourceId?: string,
  ): Promise<ManagedSessionDurableRef> {
    const id = resourceId ?? randomUUID();
    const digest = sha256(bytes);
    const existing = this.byId.get(id);
    if (existing) {
      if (
        existing.ref.digest !== digest ||
        existing.ref.byteLength !== bytes.byteLength ||
        existing.ref.kind !== kind
      ) {
        throw new Error('Worker delivery resource identity conflicts.');
      }
      return existing.ref;
    }
    const ref: ManagedSessionDurableRef = {
      resourceId: id,
      kind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest,
    };
    const entry: BufferedResource = {
      index: this.nextIndex++,
      ref,
      bytes: Buffer.from(bytes),
    };
    this.byId.set(id, entry);
    this.ordered.push(entry);
    return ref;
  }

  async read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const entry = this.byId.get(ref.resourceId);
    if (!entry) throw new Error('Worker delivery resource is unavailable.');
    return Buffer.from(entry.bytes);
  }

  /** The resources published strictly after the marker, in insertion order. （マーカーより厳密に後に公開されたリソースを、挿入順に返す） */
  // 【補足】配信エントリーに同梱するため、バイト列は base64 文字列にして返す（JSON で運べるように）。
  since(marker: number): ManagedDeliveryResource[] {
    return this.ordered
      .filter((entry) => entry.index > marker)
      .map((entry) => ({
        ref: entry.ref,
        bytesBase64: entry.bytes.toString('base64'),
      }));
  }

  // 【補足】これまでに公開した最後のリソースの index（未公開なら -1）。
  get watermark(): number {
    return this.nextIndex - 1;
  }

  /** Drops everything at or before the marker, whose bytes an enqueued
   * entry already carries, except the newest manifest: the capture reads
   * its final revision back after delivering it. */
  // マーカー以前のもの（そのバイト列は既にキューに積まれたエントリーが運んでいる）をすべて破棄する。
  // ただし最新のマニフェストは残す: キャプチャは配信後に最終改訂を読み戻すため。
  // 【補足】メモリ使用量を抑えるための解放処理。findLast は配列を後ろから探す ES2023 のメソッド。
  release(marker: number): void {
    const manifest = this.ordered.findLast(
      (entry) =>
        entry.index <= marker &&
        entry.ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest,
    );
    for (const entry of this.ordered) {
      if (entry.index <= marker && entry !== manifest) {
        this.byId.delete(entry.ref.resourceId);
      }
    }
    this.ordered = this.ordered.filter(
      (entry) => entry.index > marker || entry === manifest,
    );
  }
}

// 【補足】エントリーを JSON 化したときのバイト数（アウトボックス容量やリクエスト上限の計算に使う）。
function entryBytes(entry: ManagedDeliveryEntry): number {
  return Buffer.byteLength(JSON.stringify(entry));
}

// 【補足】配信モード。attached: 常駐 Harness の publisher に push 中。held: push 先が無い／失敗したので
// エントリーを保持し、Broker の pull（pullForStage）か再接続を待つ。
export type DeliveryMode = 'attached' | 'held';

// 【補足】pull の結果状態。superseded は、より新しい pull に置き換えられたことを表す。
export type ObservationPullStatus = 'held' | 'attached' | 'superseded';

// 【補足】Broker の pull に返すバッチ。ackedThrough: 確認済みの最終 deliverySeq、closed: 実行が終わり
// アウトボックスも空になったか、entries: 返すエントリー。
export interface ObservationPullBatch {
  readonly status: ObservationPullStatus;
  readonly ackedThrough: number;
  readonly closed: boolean;
  readonly entries: readonly ManagedDeliveryEntry[];
}

/**
 * One background run's ordered outbox and its delivery state. The worker
 * pushes to the resident Harness while attached; a failed push switches to
 * held, keeps the entries until a consumer acknowledges them, and retries
 * the installed publisher with backoff.
 *
 * 日本語
 * 1 つのバックグラウンド実行の、順序付きアウトボックスとその配信状態。ワーカーは attached の間は
 * 常駐 Harness へ push する。push に失敗すると held に切り替え、コンシューマーが確認応答するまで
 * エントリーを保持し、設定済みの publisher へバックオフ付きで再試行する。
 * 【補足】主な状態:
 * - outbox / outboxBytes: 未確認のエントリーとその合計バイト数、nextSeq: 次に割り当てる deliverySeq
 * - appliedThrough: コンシューマーが適用済みと応答した最大 deliverySeq
 * - descriptor / writerGeneration: 現在の push 先（URL とトークン）と、その書き手の世代番号
 * - pushing / retryTimer / retryAttempt: 進行中の push と再試行の状態
 * - stopping / tailDropped: 強制停止中か、末尾を破棄し始めたか
 * - terminalEmitted / terminalReceipt / receiptWaiters: 終了エントリーとその受領応答
 * - roomWaiters: アウトボックスの空きを待つ書き込み、stageWaiter: Broker のロングポーリング待機（最大 1 つ）
 */
export class BackgroundDeliveryRun {
  private readonly outbox: ManagedDeliveryEntry[] = [];
  private nextSeq = 1;
  private outboxBytes = 0;
  private appliedThrough = 0;
  private mode: DeliveryMode = 'held';
  private descriptor: ShellPublisherDescriptor | undefined;
  private writerGeneration = 0;
  private pushing: Promise<void> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;
  private stopping = false;
  private tailDropped = false;
  private terminalEmitted = false;
  private terminalReceipt: ToolResultAcknowledgement | undefined;
  private readonly receiptWaiters: Array<
    (receipt: ToolResultAcknowledgement) => void
  > = [];
  private readonly roomWaiters: Array<() => void> = [];
  private stageWaiter:
    | {
        readonly afterSeq: number;
        readonly maxEntries: number;
        readonly timer: ReturnType<typeof setTimeout>;
        readonly resolve: (batch: ObservationPullBatch) => void;
      }
    | undefined;
  private closed = false;
  /** Called once a consumer acknowledged the terminal entry. （コンシューマーが終了エントリーを確認応答した時点で 1 回呼ばれる） */
  onDrained?: () => void;

  constructor(
    readonly executionCallId: string,
    readonly bindingGeneration: string,
    readonly recordDomain: 'child_run' | 'monitor_run',
  ) {}

  get deliveryMode(): DeliveryMode {
    return this.mode;
  }

  get lastApplied(): number {
    return this.appliedThrough;
  }

  get pendingCount(): number {
    return this.outbox.length;
  }

  get isClosedOrTerminal(): boolean {
    return this.closed || this.terminalEmitted;
  }

  /** A newer (or same) writer generation replaces the publisher; older refused. （より新しい（または同じ）書き手世代は publisher を置き換える。古い世代は拒否する） */
  // 【補足】Harness が（再）接続したときに呼ばれ、attached に切り替えて保持中のエントリーの push を始める。
  // 待機中の Broker の pull には 'attached' を返して終わらせる（以後は Harness が配信を担う）。
  attach(
    descriptor: ShellPublisherDescriptor,
    writerGeneration: number,
  ): boolean {
    if (writerGeneration < this.writerGeneration) return false;
    this.descriptor = descriptor;
    this.writerGeneration = writerGeneration;
    this.mode = 'attached';
    this.retryAttempt = 0;
    this.finishStageWaiter('attached', []);
    void this.pushPending();
    return true;
  }

  // 【補足】publisher を外して held に戻す。世代番号が古い detach は無視する（新しい接続を外さないため）。
  detach(writerGeneration?: number): boolean {
    if (
      writerGeneration !== undefined &&
      writerGeneration < this.writerGeneration
    ) {
      return false;
    }
    if (writerGeneration !== undefined) {
      this.writerGeneration = writerGeneration;
    }
    this.mode = 'held';
    this.descriptor = undefined;
    this.wakeStageWaiterIfReady();
    return true;
  }

  /** A forced stop (§4.4): release the write queue parked on the byte
   * budget so the stop's finish and finalize never wait on a process
   * blocked on its own output pipes. The reserved terminal slot stays
   * open; whether the unqueued tail is dropped is decided per entry by
   * `waitForRoom`, only while the outbox is actually full. */
  // 強制停止（§4.4）: バイト容量待ちで止まっている書き込みキューを解放し、停止に伴う finish と finalize が、
  // 自分の出力パイプで詰まっているプロセスを決して待たないようにする。予約された終了エントリーの枠は
  // 開いたまま。キューに入っていない末尾を破棄するかどうかは、アウトボックスが実際に満杯の間だけ
  // `waitForRoom` がエントリーごとに判断する。
  requestStop(): void {
    this.stopping = true;
    for (const waiter of this.roomWaiters.splice(0)) waiter();
  }

  /** Resolves once the outbox has room for `size` more bytes. The capture's
   * write queue awaits this, so a full outbox pauses the process through its
   * own pipe backpressure — bounded and visible, never a silent loss.
   * Returns false when the entry must be dropped: a closed run, or a
   * forced stop whose full outbox drops the unqueued tail. The first such
   * drop latches `tailDropped`, so the tail is one contiguous suffix — a
   * later entry can never resume past a dropped one and break the
   * sequence contiguity the consumer enforces. */
  // アウトボックスに `size` バイト分の空きができた時点で解決する。キャプチャの書き込みキューがこれを待つので、
  // アウトボックスが満杯になるとプロセス自身のパイプの背圧（backpressure）でプロセスが一時停止する —
  // 上限があり目に見える形であって、黙って失われることは決してない。エントリーを破棄すべき場合
  // （実行が閉じている、または強制停止中でアウトボックスが満杯なのでキュー外の末尾を捨てる）は false を返す。
  // 最初の破棄で `tailDropped` がラッチされるので、末尾は連続した 1 つの後半部分となる — 後のエントリーが
  // 破棄されたエントリーを飛び越えて再開し、コンシューマーが強制する順序番号の連続性を壊すことはない。
  // 【補足】アウトボックスが空なら、容量超過でも 1 件は必ず受け入れる（大きな 1 件で永久に詰まらないため）。
  private async waitForRoom(size: number): Promise<boolean> {
    while (
      !this.closed &&
      !this.stopping &&
      this.outboxBytes + size > RUN_OUTBOX_BYTES &&
      this.outbox.length > 0
    ) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
    if (this.closed || this.tailDropped) return false;
    if (
      this.outboxBytes + size <= RUN_OUTBOX_BYTES ||
      this.outbox.length === 0
    ) {
      return true;
    }
    this.tailDropped = true;
    return false;
  }

  // 【補足】アウトボックスに積み、モードに応じて held なら待機中の pull を起こし、attached なら push する。
  private enqueue(entry: ManagedDeliveryEntry): void {
    if (this.closed) return;
    const size = entryBytes(entry);
    this.outbox.push(entry);
    this.outboxBytes += size;
    if (this.mode === 'held') {
      this.wakeStageWaiterIfReady();
    } else {
      void this.pushPending();
    }
  }

  nextDeliverySeq(): number {
    return this.nextSeq++;
  }

  /** Returns whether the entry was enqueued; a dropped entry consumes no
   * deliverySeq, so the next enqueued entry stays contiguous. */
  // エントリーを積めたかを返す。破棄されたエントリーは deliverySeq を消費しないので、次に積まれる
  // エントリーの番号は連続したままになる。
  // 【補足】output エントリー: マニフェスト（出力の目次）の改訂と、その改訂で新たに増えたリソースを運ぶ。
  async enqueueOutput(
    manifestRef: ManagedSessionDurableRef,
    manifestRevision: number,
    resources: ManagedDeliveryResource[],
  ): Promise<boolean> {
    const body = {
      executionCallId: this.executionCallId,
      bindingGeneration: this.bindingGeneration,
      kind: 'output' as const,
      manifestRef,
      manifestRevision,
      resources,
    };
    // Size with the sequence the entry would draw now; the budget is a
    // soft bound, so a digit gained while parked never matters.
    // 今割り当てられるはずの番号でサイズを見積もる。容量は緩い上限なので、待機中に番号の桁が
    // 1 つ増えても問題にならない。
    if (
      !(await this.waitForRoom(
        entryBytes({ ...body, deliverySeq: this.nextSeq }),
      ))
    ) {
      return false;
    }
    this.enqueue({ ...body, deliverySeq: this.nextDeliverySeq() });
    return true;
  }

  // 【補足】observation エントリー（Monitor の観測）: 観測番号、出力行、通知（モデルへの入力として
  // 差し込む内容の参照など）、関連リソースを運ぶ。WorkerMonitorPolicy.flush() から呼ばれる。
  async enqueueObservation(
    sequence: number,
    lines: readonly string[],
    notification: {
      inputId: string;
      turnId: string;
      contentRef: ManagedSessionDurableRef;
      admissionRef: ManagedSessionDurableRef;
    } | null,
    resources: ManagedDeliveryResource[],
  ): Promise<boolean> {
    const body = {
      executionCallId: this.executionCallId,
      bindingGeneration: this.bindingGeneration,
      kind: 'observation' as const,
      sequence,
      lines,
      notification,
      resources,
    };
    if (
      !(await this.waitForRoom(
        entryBytes({ ...body, deliverySeq: this.nextSeq }),
      ))
    ) {
      return false;
    }
    this.enqueue({ ...body, deliverySeq: this.nextDeliverySeq() });
    return true;
  }

  /** The reserved terminal slot: a forced stop always gets through. （予約された終了エントリーの枠: 強制停止でも必ず通る） */
  // 【補足】terminal エントリー: 結果エンベロープ、終了の証拠（終了コード/シグナル）、停止要求の有無、
  // 実行状態、最終マニフェスト参照、残りのリソースを運ぶ。容量待ちをせず、1 回だけ積まれる。
  enqueueTerminal(
    envelope: ToolResultEnvelope,
    evidence: { exitCode: number | null; exitSignal: string | null } | null,
    stopRequested: boolean,
    executionStatus: 'success' | 'error' | 'cancelled',
    manifestRef: ManagedSessionDurableRef | null,
    resources: ManagedDeliveryResource[],
    monitorStopReason?: ManagedMonitorStopReason,
  ): void {
    if (this.terminalEmitted) return;
    this.terminalEmitted = true;
    // On a forced stop with a full outbox, drop the unqueued tail: the exit
    // proof must never wait on a process blocked on its own output pipes.
    // アウトボックスが満杯の状態で強制停止した場合は、キュー外の末尾を捨てる: 終了の証明が、
    // 自分の出力パイプで詰まっているプロセスを待つことがあってはならない。
    this.enqueue({
      deliverySeq: this.nextDeliverySeq(),
      executionCallId: this.executionCallId,
      bindingGeneration: this.bindingGeneration,
      kind: 'terminal',
      envelope,
      evidence,
      stopRequested,
      executionStatus,
      manifestRef,
      resources,
      ...(monitorStopReason ? { monitorStopReason } : {}),
    });
  }

  /** Pushes to the installed publisher; held with one installed is a push
   * that failed, so the retry timer drives this too. A newer attach during
   * a push takes over once that push returns. */
  // 設定済みの publisher へ push する。publisher が設定済みで held なのは push に失敗した状態なので、
  // 再試行タイマーもこれを駆動する。push 中に新しい attach があれば、その push が戻った後に引き継ぐ。
  // 【補足】処理の流れ: 1) リクエスト上限に収まるだけエントリーをまとめる 2) deliverRpc で送信
  // 3) 応答の appliedThrough まで確認済みとしてアウトボックスから取り除く 4) 応答に receipt（終了エントリーの
  // 受領）があれば待機者に通知 5) アウトボックスが空になるか publisher が変わるまで繰り返す。
  private async pushPending(): Promise<void> {
    if (this.pushing || !this.descriptor || this.outbox.length === 0) return;
    const descriptor = this.descriptor;
    this.pushing = (async () => {
      try {
        while (this.outbox.length > 0 && this.descriptor === descriptor) {
          // Size the batch as it is sent: the request wrapper plus a comma
          // between entries.
          // 送信時と同じ形でバッチのサイズを測る: リクエストの外枠＋エントリー間のカンマ。
          const request = {
            operation: 'deliver',
            executionCallId: this.executionCallId,
            entries: [] as ManagedDeliveryEntry[],
          };
          let requestBytes = Buffer.byteLength(JSON.stringify(request));
          for (const entry of this.outbox) {
            const size =
              entryBytes(entry) + (request.entries.length > 0 ? 1 : 0);
            if (
              request.entries.length > 0 &&
              requestBytes + size > MANAGED_DELIVERY_REQUEST_LIMIT_BYTES
            ) {
              break;
            }
            request.entries.push(entry);
            requestBytes += size;
          }
          const reply = await deliverRpc(descriptor, request);
          const appliedThrough = Number(reply['appliedThrough']);
          if (!Number.isSafeInteger(appliedThrough)) {
            throw new Error('Delivery acknowledgement is invalid.');
          }
          this.advanceAckedPrefix(appliedThrough);
          this.retryAttempt = 0;
          if (this.mode === 'held' && this.descriptor === descriptor) {
            this.mode = 'attached';
            this.finishStageWaiter('attached', []);
          }
          const receipt = reply['receipt'];
          if (receipt && typeof receipt === 'object') {
            this.terminalReceipt = receipt as ToolResultAcknowledgement;
            for (const waiter of this.receiptWaiters.splice(0)) {
              waiter(this.terminalReceipt);
            }
          }
        }
      } catch {
        // A failed push is not a capture failure: switch to held, keep the
        // entries for the next consumer and retry this publisher, unless a
        // newer attach already owns delivery. Any waiter on the terminal
        // receipt is released as blocked rather than hanging.
        //
        // 日本語
        // push の失敗はキャプチャの失敗ではない: held に切り替え、次のコンシューマーのためにエントリーを
        // 保持し、この publisher へ再試行する（ただし既に新しい attach が配信を引き継いでいれば何もしない）。
        // 終了エントリーの受領を待つ者は、止まったままにせず blocked として解放する。
        if (this.descriptor === descriptor) {
          this.mode = 'held';
          this.wakeStageWaiterIfReady();
          this.scheduleRetry();
        }
        for (const waiter of this.receiptWaiters.splice(0)) {
          waiter({
            executionCallId: this.executionCallId,
            manifest: null,
            deliveryStatus: 'blocked',
            historyRevision: null,
          });
        }
      } finally {
        this.pushing = undefined;
        if (this.descriptor !== descriptor) void this.pushPending();
      }
    })();
    return this.pushing;
  }

  // 【補足】指数バックオフで再試行を予約する（1 秒, 2 秒, 4 秒, … 最大 30 秒）。タイマーは unref し、
  // 再試行待ちだけでプロセスが終了できなくなることを避ける。
  private scheduleRetry(): void {
    if (this.retryTimer || this.closed) return;
    const delay = Math.min(
      PUSH_RETRY_MAX_MS,
      PUSH_RETRY_BASE_MS * 2 ** this.retryAttempt,
    );
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.pushPending();
    }, delay);
    if (typeof this.retryTimer.unref === 'function') this.retryTimer.unref();
  }

  /** A consumer's acknowledgement: the Harness's applied watermark or the
   * Broker's staging one. */
  // コンシューマーの確認応答: Harness の適用済み番号、または Broker のステージング済み番号。
  // 【補足】ackedThrough 以下のエントリーをアウトボックスの先頭から取り除き、空きを待つ書き込みを起こし、
  // 終了エントリーまで確認済みになったら onDrained を呼ぶ。
  private advanceAckedPrefix(ackedThrough: number): void {
    if (ackedThrough <= this.appliedThrough) return;
    this.appliedThrough = ackedThrough;
    while (
      this.outbox.length > 0 &&
      this.outbox[0].deliverySeq <= ackedThrough
    ) {
      const dropped = this.outbox.shift()!;
      this.outboxBytes -= entryBytes(dropped);
    }
    if (this.outboxBytes < RUN_OUTBOX_BYTES) {
      for (const waiter of this.roomWaiters.splice(0)) waiter();
    }
    if (this.terminalEmitted && this.outbox.length === 0) this.onDrained?.();
  }

  // 【補足】afterSeq より後のエントリーを、件数上限とリクエストのバイト上限に収まる範囲で選ぶ
  // （ただし最低 1 件は返す）。
  private selectStageBatch(
    afterSeq: number,
    maxEntries: number,
  ): ManagedDeliveryEntry[] {
    const batch: ManagedDeliveryEntry[] = [];
    let batchBytes = 0;
    for (const entry of this.outbox) {
      if (entry.deliverySeq <= afterSeq) continue;
      const size = entryBytes(entry);
      if (
        batch.length > 0 &&
        (batch.length >= maxEntries ||
          batchBytes + size > MANAGED_DELIVERY_REQUEST_LIMIT_BYTES)
      ) {
        break;
      }
      batch.push(entry);
      batchBytes += size;
      if (
        batch.length >= maxEntries ||
        batchBytes > MANAGED_DELIVERY_REQUEST_LIMIT_BYTES
      ) {
        break;
      }
    }
    return batch;
  }

  // 【補足】待機中の Broker の pull を、指定の状態とエントリーで終わらせる（タイマーも解除）。
  private finishStageWaiter(
    status: ObservationPullStatus,
    entries: readonly ManagedDeliveryEntry[],
  ): void {
    const waiter = this.stageWaiter;
    if (!waiter) return;
    this.stageWaiter = undefined;
    clearTimeout(waiter.timer);
    waiter.resolve({
      status,
      ackedThrough: this.appliedThrough,
      closed: this.isClosedOrTerminal && this.outbox.length === 0,
      entries,
    });
  }

  // 【補足】返せるエントリーができた／実行が終わった／attached になった場合に、待機中の pull を起こす。
  private wakeStageWaiterIfReady(): void {
    const waiter = this.stageWaiter;
    if (!waiter) return;
    if (this.mode === 'attached') {
      this.finishStageWaiter('attached', []);
      return;
    }
    const batch = this.selectStageBatch(waiter.afterSeq, waiter.maxEntries);
    if (batch.length > 0 || this.isClosedOrTerminal) {
      this.finishStageWaiter('held', batch);
    }
  }

  /**
   * Lease-fenced Broker staging pull. Keeps only the newest waiting long poll
   * per run so a fresh pull immediately supersedes an older waiting pull.
   *
   * 日本語
   * リースで保護された、Broker によるステージング用の pull。実行ごとに最新の待機中ロングポーリングだけを
   * 保持するので、新しい pull は古い待機中の pull を直ちに置き換える。
   * 【補足】ロングポーリング: 返すエントリーが無ければ waitMs の間待ち、その間に新しいエントリーが来るか
   * 実行が終われば即座に応答する。managed-shell-publisher.ts から呼ばれる。
   */
  pullForStage(params: {
    readonly afterSeq: number;
    readonly ackThrough?: number;
    readonly waitMs?: number;
    readonly maxEntries?: number;
  }): Promise<ObservationPullBatch> {
    this.finishStageWaiter('superseded', []);
    // A Harness holding a publisher applies the outbox itself and may not
    // have drained what the Broker staged meanwhile, so only a run no
    // Harness holds lets a staging acknowledgement trim it.
    // publisher を持つ Harness はアウトボックスを自分で適用しており、その間に Broker がステージングしたものを
    // まだ取り込んでいないかもしれない。そのため、ステージングの確認応答でアウトボックスを削れるのは、
    // どの Harness も保持していない実行に限る。
    if (params.ackThrough !== undefined && !this.descriptor) {
      this.advanceAckedPrefix(params.ackThrough);
    }
    const maxEntries = params.maxEntries ?? 64;
    if (this.mode === 'attached') {
      return Promise.resolve({
        status: 'attached',
        ackedThrough: this.appliedThrough,
        closed: this.isClosedOrTerminal && this.outbox.length === 0,
        entries: [],
      });
    }
    const immediate = this.selectStageBatch(params.afterSeq, maxEntries);
    const waitMs = params.waitMs ?? 0;
    if (immediate.length > 0 || waitMs === 0 || this.isClosedOrTerminal) {
      return Promise.resolve({
        status: 'held',
        ackedThrough: this.appliedThrough,
        closed: this.isClosedOrTerminal && this.outbox.length === 0,
        entries: immediate,
      });
    }
    return new Promise<ObservationPullBatch>((resolve) => {
      const timer = setTimeout(() => {
        if (this.stageWaiter?.resolve === resolve) {
          const entries =
            this.mode === 'held'
              ? this.selectStageBatch(params.afterSeq, maxEntries)
              : [];
          this.finishStageWaiter(
            this.mode === 'attached' ? 'attached' : 'held',
            entries,
          );
        }
      }, waitMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.stageWaiter = {
        afterSeq: params.afterSeq,
        maxEntries,
        timer,
        resolve,
      };
    });
  }

  /** Resolves with the terminal receipt once the terminal entry is applied. （終了エントリーが適用された時点で、その受領応答で解決する） */
  async terminalAcknowledgement(): Promise<ToolResultAcknowledgement> {
    if (this.terminalReceipt) return this.terminalReceipt;
    if (this.mode === 'held' || !this.descriptor) {
      // No live consumer: the entry stays in the outbox; report blocked with
      // the manifest the worker already sealed, exactly as a lost publisher
      // does today, without failing the capture.
      // 生きているコンシューマーがいない: エントリーはアウトボックスに残る。現状 publisher を失った場合と
      // まったく同じく、キャプチャを失敗させずに、ワーカーが既に確定（seal）したマニフェストと共に
      // blocked を報告する。
      // 【補足】ここでは manifest: null を返すが、呼び出し元の managed-shell-publisher.ts の accept() が
      // `receipt.manifest ?? envelope.capture?.manifest` で確定済みマニフェストを補うので、最終的な応答には
      // マニフェストが入る。
      return {
        executionCallId: this.executionCallId,
        manifest: null,
        deliveryStatus: 'blocked',
        historyRevision: null,
      };
    }
    return new Promise((resolve) => {
      this.receiptWaiters.push(resolve);
      void this.pushPending();
    });
  }

  // 【補足】実行を閉じる。以後のエントリーは積まれず、再試行を止め、あらゆる待機者（pull・空き待ち・
  // 受領待ち）を解放する（受領待ちには blocked を返す）。
  close(): void {
    this.closed = true;
    this.mode = 'held';
    this.descriptor = undefined;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.wakeStageWaiterIfReady();
    for (const waiter of this.roomWaiters.splice(0)) waiter();
    for (const waiter of this.receiptWaiters.splice(0)) {
      waiter({
        executionCallId: this.executionCallId,
        manifest: null,
        deliveryStatus: 'blocked',
        historyRevision: null,
      });
    }
  }
}

// 【補足】publisher（Harness 側の受け口 hosted-shell-publisher.ts）へ配信リクエストを POST する。
// Bearer トークン認証、リダイレクト禁止、30 秒タイムアウト。応答が 2xx でない、または
// `Cache-Control: no-store` が付いていなければ拒否として扱う（【推測】想定外の中継・キャッシュを経由した
// 応答を受け入れないため）。
async function deliverRpc(
  descriptor: ShellPublisherDescriptor,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > MANAGED_DELIVERY_REQUEST_LIMIT_BYTES) {
    throw new Error('Delivery request is too large.');
  }
  const response = await fetch(descriptor.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${descriptor.token}`,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok || response.headers.get('cache-control') !== 'no-store') {
    await response.body?.cancel();
    throw new Error('Delivery was refused.');
  }
  return (await response.json()) as Record<string, unknown>;
}

// 【補足】シグナル番号（例: 15）を名前（例: 'SIGTERM'）に変換する。不明なら null。
function signalName(value: number | null): string | null {
  if (value === null) return null;
  return (
    Object.entries(constants.signals).find(
      ([name, number]) => name.startsWith('SIG') && number === value,
    )?.[0] ?? null
  );
}

/**
 * The worker-owned background capture sink. It runs LocalShellStreamCapture
 * over a local segment store and resource buffer, turns each manifest
 * revision into an output delivery entry, and the finalize into a terminal
 * entry. Push failure never fails the capture.
 *
 * 日本語
 * ワーカーが所有するバックグラウンド出力のキャプチャ先（sink）。ローカルのセグメントストアとリソース
 * バッファの上で LocalShellStreamCapture を動かし、マニフェストの各改訂を output 配信エントリーに、
 * 確定処理（finalize）を terminal エントリーに変換する。push の失敗でキャプチャが失敗することはない。
 * 【補足】出力の流れ: write()（プロセスの stdout/stderr チャンク）→ LocalShellStreamCapture がセグメントに
 * 分割して保存 → 改訂ごとに onRevision() → BackgroundDeliveryRun.enqueueOutput()。
 * 一定時間（PARTIAL_FLUSH_MS）書き込みが無ければ、改行で終わっていない部分も flushPartial で吐き出す。
 */
export class WorkerBackgroundCaptureSink implements ManagedShellCaptureSink {
  readonly resources: WorkerDeliveryResourceStore;
  readonly capture: LocalShellStreamCapture;
  private readonly segmentStore: ResourceToolResultSegmentStore;
  private lastResourceMarker = -1;
  private stopRequested = false;
  private processResult: ShellExecutionResult | null = null;
  private readonly flushTimers = {
    stdout: undefined as ReturnType<typeof setTimeout> | undefined,
    stderr: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  private monitorPolicy: WorkerMonitorPolicy | undefined;

  constructor(
    readonly identity: ToolResultExpectedIdentity,
    readonly run: BackgroundDeliveryRun,
  ) {
    this.resources = new WorkerDeliveryResourceStore();
    this.segmentStore = new ResourceToolResultSegmentStore(this.resources);
    this.capture = new LocalShellStreamCapture(
      this.segmentStore,
      this.resources,
      identity,
      async () => {},
      {
        segmentBytes: BACKGROUND_SEGMENT_BYTES,
        segmentsPerPage: BACKGROUND_SEGMENTS_PER_PAGE,
        revisionPerSegment: true,
        onRevision: (ref) => this.onRevision(ref),
      },
    );
  }

  private async onRevision(ref: ManagedSessionDurableRef): Promise<void> {
    const resources = this.resources.since(this.lastResourceMarker);
    const marker = this.resources.watermark;
    const manifest = JSON.parse(
      (await this.resources.read(ref)).toString('utf8'),
    ) as { revision: number };
    if (await this.run.enqueueOutput(ref, manifest.revision, resources)) {
      this.lastResourceMarker = marker;
      this.resources.release(marker);
    } else {
      // A dropped revision means the stop found the outbox full: freeze
      // the capture so the buffered tail is dropped and the final revision
      // declares the gap (§4.4). The marker stays put so the terminal
      // entry carries the dropped revision's resources — the manifest it
      // settles must never name bytes the applier did not receive.
      //
      // 日本語
      // 改訂が破棄されたということは、停止時にアウトボックスが満杯だったということ: キャプチャを凍結して
      // バッファ中の末尾を捨て、最終改訂がその欠落を宣言するようにする（§4.4）。マーカーは動かさず、
      // 終了エントリーが破棄された改訂のリソースも運ぶようにする — 確定するマニフェストが、適用側が
      // 受け取っていないバイト列を指すことがあってはならない。
      this.capture.cancelCapture();
    }
  }

  setStarted(pid: number): void {
    this.capture.setStarted(pid);
  }

  setProcessResult(result: ShellExecutionResult): void {
    this.processResult = result;
    this.capture.setProcessResult({
      exitCode: result.exitCode,
      signal: result.signal,
    });
  }

  setStopRequested(): void {
    this.stopRequested = true;
    this.run.requestStop();
  }

  failCapture(): void {
    this.capture.failCapture();
  }

  // 【補足】以下 2 つは ManagedShellCaptureSink インターフェースの実装。ワーカー所有のキャプチャは
  // publisher を失ってもキャプチャ自体は失われない（エントリーが保持される）ので常に false を返す。
  isLostCaptureResult(_envelope: ToolResultEnvelope): boolean {
    return false;
  }

  recordPublisherLoss(_envelope: ToolResultEnvelope): boolean {
    return false;
  }

  write(stream: 'stdout' | 'stderr', chunk: Buffer): Promise<void> {
    this.armPartialFlush(stream);
    if (this.monitorPolicy && stream === 'stdout') {
      this.monitorPolicy.onChunk(chunk);
    }
    return this.capture.write(stream, chunk);
  }

  private armPartialFlush(stream: 'stdout' | 'stderr'): void {
    if (this.flushTimers[stream]) clearTimeout(this.flushTimers[stream]);
    this.flushTimers[stream] = setTimeout(() => {
      this.flushTimers[stream] = undefined;
      void this.capture.flushPartial(stream);
    }, PARTIAL_FLUSH_MS);
    if (typeof this.flushTimers[stream]!.unref === 'function') {
      this.flushTimers[stream]!.unref();
    }
  }

  finish(stream: 'stdout' | 'stderr', complete: boolean): Promise<void> {
    if (this.flushTimers[stream]) {
      clearTimeout(this.flushTimers[stream]);
      this.flushTimers[stream] = undefined;
    }
    return this.capture.finish(stream, complete);
  }

  // 【補足】キャプチャを確定し、終了エントリーを積む。1) フラッシュタイマー解除 2) キャプチャを確定して
  // エンベロープを得る 3) Monitor があれば末尾の観測を先に積む 4) プロセスの終了情報から証拠を作る
  // 5) 未送信のリソース（最終マニフェスト以外の古いマニフェストは除外）を添えて enqueueTerminal。
  // `ToolResultEnvelope['executionStatus']` はインデックスアクセス型で、そのプロパティの型を取り出す。
  async finalize(
    executionStatus: ToolResultEnvelope['executionStatus'],
    responseParts: readonly unknown[],
    error?: { readonly message: string; readonly type?: string },
  ): Promise<ToolResultEnvelope> {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (this.flushTimers[stream]) {
        clearTimeout(this.flushTimers[stream]);
        this.flushTimers[stream] = undefined;
      }
    }
    const status =
      executionStatus === 'not_started' ? 'cancelled' : executionStatus;
    const envelope = await this.capture.finalize(status, responseParts, error);
    // Flush the monitor's tail window before the terminal entry, so the last
    // observation lands ahead of the settle exactly as the resident loop does.
    // 終了エントリーより先に Monitor の末尾ウィンドウを吐き出し、常駐ループと同じく最後の観測が
    // 確定より前に届くようにする。
    let monitorStopReason: ManagedMonitorStopReason | undefined;
    if (this.monitorPolicy) {
      monitorStopReason = await this.monitorPolicy.flushTail();
    }
    const physical = this.processResult;
    const evidence =
      physical && (physical.exitCode !== null || physical.signal !== null)
        ? {
            exitCode: physical.exitCode,
            exitSignal: signalName(physical.signal),
          }
        : null;
    const manifestRef = envelope.capture?.manifest ?? null;
    // Of the revisions a forced stop dropped, only the settled manifest is
    // ever read; their other manifests would only crowd the request limit.
    // 強制停止で破棄された改訂のうち、読まれるのは確定したマニフェストだけ。それ以外のマニフェストは
    // リクエスト上限を圧迫するだけなので除く。
    const resources = manifestRef
      ? this.resources
          .since(this.lastResourceMarker)
          .filter(
            ({ ref }) =>
              ref.kind !== MANAGED_TOOL_RESULT_KINDS.manifest ||
              ref.resourceId === manifestRef.resourceId,
          )
      : [];
    this.lastResourceMarker = this.resources.watermark;
    this.resources.release(this.lastResourceMarker);
    this.run.enqueueTerminal(
      envelope,
      evidence,
      this.stopRequested,
      status,
      manifestRef,
      resources,
      monitorStopReason,
    );
    return envelope;
  }

  attachMonitorPolicy(policy: WorkerMonitorPolicy): void {
    this.monitorPolicy = policy;
  }

  async close(): Promise<void> {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (this.flushTimers[stream]) clearTimeout(this.flushTimers[stream]);
    }
    this.monitorPolicy?.disarm();
    await this.segmentStore.close();
  }
}

/**
 * The Monitor policy in the worker: line splitting, debounce windows, the
 * idle timeout and maxEvents. It assigns the observation sequence when the
 * observation is made, so the notification identity is fixed then, not at
 * commit. A quota or idle stop terminates the unit and emits the terminal
 * entry with its stop reason.
 *
 * 日本語
 * ワーカー内の Monitor ポリシー: 行分割、デバウンスのウィンドウ、アイドルタイムアウト、maxEvents。
 * 観測番号は確定（commit）時ではなく観測した時点で割り当てるので、通知の識別子もその時点で決まる。
 * 上限（quota）やアイドルによる停止はユニットを終了させ、停止理由付きの終了エントリーを出す。
 * 【補足】動作: stdout のチャンクを行に分割して溜め、デバウンス間隔（最低 1 秒）ごとに溜まった行を
 * 1 つの観測（通知）としてまとめて積む。観測数が maxEvents に達するか、idleTimeoutMs の間観測が無ければ
 * terminate() でプロセスを止める。managed-runtime-tool-executor.ts が生成して sink に取り付ける。
 */
export class WorkerMonitorPolicy {
  private readonly decoder = new StringDecoder('utf8');
  private remainder = '';
  private buffered: string[] = [];
  private sequence: number;
  private window: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  private stopReason: ManagedMonitorStopReason = 'exited';
  /** Its own store, so an observation carries only its notification and
   * never the capture's output. */
  // 専用のストアを持つので、観測は自分の通知だけを運び、キャプチャの出力を運ぶことはない。
  private readonly resources = new WorkerDeliveryResourceStore();
  private lastResourceMarker = -1;

  constructor(
    private readonly run: BackgroundDeliveryRun,
    private readonly params: {
      readonly monitorId: string;
      readonly executionCallId: string;
      readonly description: string;
      readonly maxEvents: number;
      readonly idleTimeoutMs: number;
      readonly debounceMs: number;
      readonly startSequence: number;
    },
    private readonly terminate: () => Promise<boolean>,
    private readonly onNotification?: () => void,
  ) {
    this.sequence = params.startSequence;
    this.armWindow();
    this.armIdle();
  }

  // 【補足】stdout チャンクを UTF-8 として逐次デコードし（StringDecoder はマルチバイト文字の途中で
  // 切れたチャンクも正しく扱う）、改行ごとに行として溜める。改行の無い残りが 4096 文字を超えたら
  // 切り詰めて 1 行として扱う（巨大な 1 行でメモリを食い潰さないため）。
  onChunk(chunk: Buffer): void {
    if (this.ended) return;
    this.remainder += this.decoder.write(chunk);
    let at = this.remainder.indexOf('\n');
    while (at >= 0) {
      const line = this.remainder.slice(0, at);
      this.remainder = this.remainder.slice(at + 1);
      if (line.length > 0) this.buffered.push(line);
      at = this.remainder.indexOf('\n');
    }
    if (this.remainder.length > 4096) {
      this.buffered.push(this.remainder.slice(0, 4096) + '...');
      this.remainder = '';
    }
  }

  private armWindow(): void {
    const ms = Math.max(this.params.debounceMs, MONITOR_DEBOUNCE_FLOOR_MS);
    this.window = setTimeout(() => {
      void this.flush().then(async () => {
        if (this.ended) return;
        if (this.sequence >= this.params.maxEvents) {
          await this.autoStop('max_events');
        } else {
          this.armWindow();
        }
      });
    }, ms);
    if (typeof this.window.unref === 'function') this.window.unref();
  }

  private armIdle(): void {
    if (this.ended) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      void this.autoStop('idle_timeout');
    }, this.params.idleTimeoutMs);
    if (typeof this.idle.unref === 'function') this.idle.unref();
  }

  // 【補足】溜まった行を 1 つの観測として積む。観測番号を進め、通知本文（monitorNotificationText）と
  // 受け入れ情報（admission）をリソースとして公開し、enqueueObservation する。積めたらリソースを解放する。
  // inputId は `<monitorId>:notify:<番号>` で、再送されても同じ識別子になる（冪等性のため）。
  private async flush(): Promise<void> {
    if (this.ended || this.buffered.length === 0) return;
    const lines = this.buffered;
    this.buffered = [];
    this.sequence += 1;
    const inputId = `${this.params.monitorId}:notify:${this.sequence}`;
    const contentRef = await this.resources.publish(
      'managed-input',
      Buffer.from(
        JSON.stringify({
          text: monitorNotificationText({
            monitorId: this.params.monitorId,
            toolUseId: this.params.executionCallId,
            description: this.params.description,
            eventCount: this.sequence,
            lines,
          }),
        }),
        'utf8',
      ),
    );
    const admissionRef = await this.resources.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    );
    const resources = this.resources.since(this.lastResourceMarker);
    const marker = this.resources.watermark;
    if (
      await this.run.enqueueObservation(
        this.sequence,
        lines,
        { inputId, turnId: inputId, contentRef, admissionRef },
        resources,
      )
    ) {
      this.lastResourceMarker = marker;
      this.resources.release(marker);
    }
    this.onNotification?.();
    this.armIdle();
  }

  private async autoStop(reason: ManagedMonitorStopReason): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.stopReason = reason;
    this.disarm();
    await this.terminate();
  }

  /**
   * The exit's tail window: commit it unless a quota or idle stop already
   * ended observing, then report the policy stop reason. As in the resident
   * loop, the physical end supersedes the quota. It never terminates the
   * unit: it runs on that unit's completion path, which terminate awaits.
   *
   * 日本語
   * 終了時の末尾ウィンドウ: 上限やアイドルによる停止で既に観測が終わっていなければそれを確定し、
   * ポリシー上の停止理由を報告する。常駐ループと同様、物理的な終了は上限より優先される。この処理は
   * ユニットを決して終了させない: これはそのユニットの完了経路上で実行され、terminate がその完了を待つため
   * （ここで terminate すると互いに待ち合って止まる）。
   */
  async flushTail(): Promise<ManagedMonitorStopReason> {
    this.remainder += this.decoder.end();
    if (this.remainder.length > 0) {
      this.buffered.push(this.remainder);
      this.remainder = '';
    }
    await this.flush();
    this.ended = true;
    this.disarm();
    return this.stopReason;
  }

  // 【補足】デバウンスとアイドルのタイマーを両方解除する。
  disarm(): void {
    if (this.window) clearTimeout(this.window);
    if (this.idle) clearTimeout(this.idle);
    this.window = undefined;
    this.idle = undefined;
  }
}
