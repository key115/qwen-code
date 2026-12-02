/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:os';
import type { ShellRawCaptureSink } from '../services/shellExecutionService.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import {
  impliedStatus,
  MANAGED_TOOL_RESULT_KINDS,
  MANAGED_TOOL_RESULT_LIMITS,
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultManifest,
  parseToolResultManifestBytes,
  parseToolResultPage,
  type ToolResultContentDescriptor,
  type ToolResultEnvelope,
  type ToolResultPageReference,
  type ToolResultSegment,
  type ToolResultStoreOutcome,
} from './managed-tool-result.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';

// H3 of #12827: the open-ended counterpart of LocalShellResultCapture. A
// foreground invocation seals once at exit; a background Shell keeps writing
// for its whole life, so this sink publishes bounded segments and pages as
// they arrive and refreshes the manifest into the next revision at each
// page, keeping `executionStatus: 'unknown'` and streams `open` until exit,
// so a reader never waits for the process to end. Exit seals the streams
// and publishes the final revision with the physical fields. Worker
// replacement does not continue a stream here — the pipe died with the old
// worker; recovery attaches the unit and caps the stream (see
// docs/design/2026-10-03-managed-shell-monitor-runtime.md).
//
// 日本語
// #12827 の H3: LocalShellResultCapture の「終わりのない（open-ended）」版。フォアグラウンド呼び出しは
// 終了時に 1 回だけ seal するが、バックグラウンド Shell は生きている間ずっと書き続ける。そのためこの sink は、
// 上限付きのセグメントとページを到着順に公開し、ページごとにマニフェストを次の改訂（revision）へ更新する。
// 終了までは `executionStatus: 'unknown'`、ストリームは `open` のままにしておくので、読み手はプロセス終了を
// 待つ必要がない。終了時にストリームを seal し、物理的なフィールド（終了コード・シグナル）を含む最終改訂を
// 公開する。ワーカーが入れ替わってもここでストリームを継続することはない — パイプは古いワーカーと共に
// 失われている。復旧処理はユニットを接続し直してストリームに上限（cap）をかける
// （docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照）。
//
// 【補足】このファイルの役割: バックグラウンド Shell / Monitor の出力を、実行中も読めるよう
// 「セグメント → ページ → マニフェスト（改訂ごとに新しい版）」の形で逐次永続化する sink。
// 主な利用元: local-shell-stream-result-session.ts の prepare()、
// packages/cli/src/serve/managed-background-delivery.ts（ワーカー所有の配信系統。128KiB セグメント・revisionPerSegment）、
// packages/cli/src/serve/hosted-shell-publisher.ts（onBrokenAnnounce の設定）。
// 並行性の要点: ストリームごとの queue（書き込み順序）、flushChain（ページ公開の直列化）、
// publishChain（マニフェスト改訂の直列化）の 3 種類の Promise チェーンで整合性を保っている。

// 【補足】既定のセグメントサイズ（1MiB）と 1 ページあたりのセグメント数（512）。

const SEGMENT_BYTES = 1024 * 1024;
const SEGMENTS_PER_PAGE = 512;

// 【補足】キャプチャの挙動を調整するオプション（すべて省略可能）。segmentsPerPage は 1 ページのセグメント数。
export interface LocalShellStreamCaptureOptions {
  readonly segmentsPerPage?: number;
  /** Background worker-owned captures use 128 KiB so one flush fits one
   * delivery request; the Harness foreground lane keeps the 1 MiB default.
   * （バックグラウンドのワーカー所有キャプチャは、1 回のフラッシュが 1 回の配信リクエストに収まるよう
   * 128 KiB を使う。ハーネスのフォアグラウンド系統は既定の 1 MiB のまま） */
  readonly segmentBytes?: number;
  /** Invoked after every manifest revision publishes, with its ref. The
   * worker-owned lane turns each revision into one delivery entry.
   * （マニフェストの各改訂が公開されるたびに、その参照（ref）を引数に呼ばれる。
   * ワーカー所有の系統は各改訂を 1 件の配信エントリに変換する） */
  readonly onRevision?: (ref: ManagedSessionDurableRef) => void | Promise<void>;
  /** Publish a revision for every segment by re-publishing the open last
   * page with it, up to `segmentsPerPage` segments, instead of opening a
   * page per segment: frequent small flushes then spend ordinals, not the
   * stream's few pages.
   * （セグメントごとに改訂を公開する。セグメントごとに新しいページを開くのではなく、開いている最後のページを
   * `segmentsPerPage` 個までそのセグメントを足して公開し直す。これにより頻繁な小さいフラッシュが、
   * ストリームに少ししかないページ枠ではなくセグメント番号（ordinal）を消費するようになる） */
  readonly revisionPerSegment?: boolean;
}

type StreamId = 'stdout' | 'stderr';
const BOTH: readonly StreamId[] = ['stdout', 'stderr'];

// 【補足】ストリーム（stdout / stderr）ごとの可変状態。フォアグラウンド版（local-shell-result-capture.ts）に加え、
// openSegments（成長中の最後のページ）、flushChain（ページ公開の直列化）、frozenSnapshot（マニフェストに載せる
// 記述子の確定スナップショット）を持つ。
interface StreamState {
  readonly id: StreamId;
  buffer: Buffer;
  readonly hash: ReturnType<typeof createHash>;
  readonly pages: ToolResultPageReference[];
  readonly pendingSegments: ToolResultSegment[];
  /** The segments of the last page while it may still grow. （まだ成長し得る最後のページに含まれるセグメント） */
  openSegments: ToolResultSegment[];
  used: number;
  byteLength: number;
  ordinal: number;
  pageOffset: number;
  pageOrdinal: number;
  ended: boolean;
  sealed: boolean;
  queue: Promise<void>;
  /** Serializes every page flush of this stream — its own page closes and
   * the flush a manifest build performs — so a descriptor is only ever
   * frozen at a point where pages, digest, byte length and the pending
   * batch form one consistent boundary.
   * （このストリームのページフラッシュ — 自身のページ締めと、マニフェスト構築が行うフラッシュの両方 — を
   * すべて直列化する。これにより記述子は、ページ・ダイジェスト・バイト長・保留バッチが 1 つの一貫した
   * 境界をなす時点でのみ凍結される） */
  flushChain: Promise<void>;
  /** The descriptor as its last flush froze it: an append after the
   * boundary opens a fresh page rather than touching the snapshot.
   * （直近のフラッシュが凍結した時点の記述子。境界より後の追記は、このスナップショットに触れず
   * 新しいページを開く） */
  frozenSnapshot: ToolResultContentDescriptor;
}

// 【補足】ストリーム状態の初期値。frozenSnapshot は「空・open」の記述子（digest は空入力の SHA-256）で始まる。
function stream(id: StreamId, segmentBytes: number): StreamState {
  return {
    id,
    buffer: Buffer.allocUnsafe(segmentBytes),
    hash: createHash('sha256'),
    pages: [],
    pendingSegments: [],
    openSegments: [],
    used: 0,
    byteLength: 0,
    ordinal: 0,
    pageOffset: 0,
    pageOrdinal: 0,
    ended: false,
    sealed: false,
    queue: Promise.resolve(),
    flushChain: Promise.resolve(),
    frozenSnapshot: {
      streamId: id,
      role: id,
      mimeType: 'application/octet-stream',
      state: 'open',
      byteLength: 0,
      digest: createHash('sha256').digest('hex'),
      missingRanges: [],
      body: { pages: [] },
    },
  };
}

// 【補足】キャプチャが壊れた（以後書けない）理由。cancelled は強制停止による打ち切り。
interface BrokenCapture {
  readonly reason:
    | 'quota_exhausted'
    | 'size_limit'
    | 'storage_failed'
    | 'cancelled';
}

// 【補足】`implements ShellRawCaptureSink` で ShellExecutionService の生出力 sink として渡せる。
// TS のインターフェース実装は構造的型付け（structural typing）なので、Java と違い implements は
// 型チェックのための宣言で、実行時の継承関係は生まない。
export class LocalShellStreamCapture implements ShellRawCaptureSink {
  private readonly segmentBytes: number;
  private readonly segmentsPerPage: number;
  private readonly revisionPerSegment: boolean;
  private readonly onRevision?: (
    ref: ManagedSessionDurableRef,
  ) => void | Promise<void>;
  private readonly streams: { stdout: StreamState; stderr: StreamState };
  private started = false;
  // 【補足】broken: 一度設定されたら戻らないラッチ（latch）。revision: 公開済みマニフェストの最新改訂番号。
  // manifestRef: 最新改訂の参照。processOutcome: setProcessResult() で受け取った終了コード・シグナル名。
  private broken: BrokenCapture | null = null;
  private revision = 0;
  private manifestRef: ManagedSessionDurableRef | null = null;
  private finalEnvelope: ToolResultEnvelope | null = null;
  private processOutcome: {
    readonly exitCode: number | null;
    readonly signalName: string | null;
  } | null = null;

  constructor(
    private readonly store: ToolResultSegmentStore,
    private readonly resources: ManagedSessionResourceStore,
    readonly identity: ToolResultExpectedIdentity,
    private readonly assertWritable: () => Promise<void> = async () => {},
    options: LocalShellStreamCaptureOptions = {},
  ) {
    this.segmentBytes = options.segmentBytes ?? SEGMENT_BYTES;
    this.segmentsPerPage = options.segmentsPerPage ?? SEGMENTS_PER_PAGE;
    this.onRevision = options.onRevision;
    this.revisionPerSegment = options.revisionPerSegment ?? false;
    this.streams = {
      stdout: stream('stdout', this.segmentBytes),
      stderr: stream('stderr', this.segmentBytes),
    };
  }

  setStarted(_pid: number): void {
    this.started = true;
  }

  /** The caller's explicit broken mark, matching the foreground sink API. （呼び出し側による明示的な破損マーク。フォアグラウンド sink の API に合わせたもの） */
  failCapture(): void {
    this.fail(new Error('Capture transport failed.'));
  }

  /** The forced-stop broken mark: the unqueued tail is dropped, and the
   * final revision declares the gap with the stop reason rather than
   * admitting bytes the stop never delivered.
   * （強制停止による破損マーク: キューに入っていない末尾は捨てられ、最終改訂は停止が届けなかった
   * バイトを受理するのではなく、停止理由とともに欠落（gap）を宣言する） */
  cancelCapture(): void {
    this.fail(new Error('cancelled'));
  }

  setProcessResult(result: {
    exitCode: number | null;
    signal: number | null;
  }): void {
    this.processOutcome = {
      exitCode: result.exitCode,
      signalName: signalName(result.signal),
    };
  }

  // 【補足】`get` はゲッター（プロパティとして capture.brokenReason のように読める。Java の getXxx() 相当）。
  get brokenReason(): BrokenCapture | null {
    return this.broken;
  }

  get currentManifest(): ManagedSessionDurableRef | null {
    return this.manifestRef;
  }

  // 【補足】最初のマニフェスト（改訂 1、unknown / open）を公開してその参照を返す。既に公開済みならそれを返す（冪等）。
  // 実行開始直後に読み手が参照できるマニフェストを用意するために呼ばれる。
  async open(): Promise<ManagedSessionDurableRef> {
    if (this.manifestRef !== null) return this.manifestRef;
    return await this.publish('unknown', null, null);
  }

  // 【補足】出力チャンクをストリームの queue に繋いで順番に append する（背圧のため Promise を返す）。
  write(id: StreamId, chunk: Buffer): Promise<void> {
    const state = this.streams[id];
    return (state.queue = state.queue.then(() => this.append(state, chunk)));
  }

  // 【補足】チャンクをセグメントバッファに詰め、満杯になるたびにセグメントとして公開する。失敗は fail() で記録する。
  private async append(state: StreamState, chunk: Buffer): Promise<void> {
    if (this.broken || state.ended) return;
    try {
      for (let offset = 0; offset < chunk.byteLength; ) {
        const length = Math.min(
          this.segmentBytes - state.used,
          chunk.byteLength - offset,
        );
        chunk.copy(state.buffer, state.used, offset, offset + length);
        state.used += length;
        offset += length;
        if (state.used === this.segmentBytes) await this.publishSegment(state);
      }
    } catch (cause) {
      this.fail(cause);
    }
  }

  finish(id: StreamId, complete: boolean): Promise<void> {
    const state = this.streams[id];
    return (state.queue = state.queue.then(() => this.end(state, complete)));
  }

  // 【補足】ストリーム終了処理: 残りバッファを公開（ページ締めは後回し）→ 完全なら seal（競合時は再試行）
  // → 保留中セグメントがあればページを公開してマニフェスト改訂を出す。最後にバッファを解放する。
  private async end(state: StreamState, complete: boolean): Promise<void> {
    if (state.ended) return;
    state.ended = true;
    try {
      if (!this.broken && state.used > 0)
        await this.publishSegment(state, true);
      if (!this.broken && complete) {
        await this.withConflictRetry(() =>
          this.store.seal({
            captureId: this.identity.captureId,
            streamId: state.id,
            segmentCount: state.ordinal,
            byteLength: state.byteLength,
            digest: state.hash.copy().digest('hex'),
          }),
        );
        state.sealed = true;
      }
      // The revision of an ended stream publishes only after its seal
      // decision: a sealed-or-incomplete descriptor may never change again.
      // 終了したストリームの改訂は、seal するか否かの判断の後にのみ公開する:
      // sealed または incomplete の記述子は二度と変わってはならないため。
      if (!this.broken && state.pendingSegments.length > 0) {
        await this.publishPage(state);
      }
    } catch (cause) {
      this.fail(cause);
    } finally {
      state.buffer = Buffer.alloc(0);
      state.used = 0;
    }
  }

  private fail(cause: unknown): void {
    if (this.broken) return;
    this.broken = {
      reason:
        cause instanceof Error && cause.message === 'size_limit'
          ? 'size_limit'
          : cause instanceof Error && cause.message === 'quota_exhausted'
            ? 'quota_exhausted'
            : cause instanceof Error && cause.message === 'cancelled'
              ? 'cancelled'
              : 'storage_failed',
    };
    // The latch is silent forever, but the manifest must stop advertising
    // a healthy open capture the moment the stream goes blind: mark every
    // stream blind here and queue one sole announcement behind the
    // left-most stream's in-flight work, so the degradation revision
    // publishes ahead of every settle attempt — finalize awaits it.
    //
    // 日本語
    // ラッチは以後ずっと沈黙するが、ストリームが見えなくなった瞬間に、マニフェストは健全な open キャプチャを
    // 宣伝するのをやめなければならない: ここで全ストリームを見えない（ended）状態にし、左端のストリーム（stdout）の
    // 実行中の処理の後ろに、唯一の告知（announceBroken）を 1 つだけキューに入れる。これにより劣化を示す改訂が
    // どの決着（settle）の試みよりも先に公開される — finalize はこれを await する。
    for (const id of BOTH) this.streams[id].ended = true;
    const owner = this.streams['stdout'];
    this.announcing = owner.queue = owner.queue.then(() =>
      this.announceBroken(),
    );
  }

  // 【補足】announcing: 破損告知の Promise（finalize が待つ）。announced: 告知を 1 回だけにするフラグ。
  private announcing: Promise<void> | undefined;
  private announced = false;
  /**
   * A landed blind-capture revision must push the record forward itself,
   * so nothing keeps advertising a healthy capture past the break.
   *
   * 日本語
   * 公開された「見えないキャプチャ」の改訂は、自らレコードを前に進めなければならない。
   * そうすれば破損後に健全なキャプチャを宣伝し続けるものがなくなる。
   * 【補足】packages/cli/src/serve/hosted-shell-publisher.ts が設定する公開フィールドのコールバック。
   */
  onBrokenAnnounce?: (ref: ManagedSessionDurableRef) => Promise<void>;

  // 【補足】破損を反映したマニフェスト改訂（captureReason に破損理由）を 1 度だけ公開し、コールバックに通知する。
  private async announceBroken(): Promise<void> {
    if (this.announced) return;
    this.announced = true;
    try {
      const ref = await this.publish('unknown', null, null);
      if (this.onBrokenAnnounce) await this.onBrokenAnnounce(ref);
    } catch {
      // The announcement is itself best-effort: the last revision that did
      // publish stands, and finalize stays the sole writer of the settled
      // envelope — a later successful publish replaces this one's ref.
      // 告知自体もベストエフォート: 公開できた最後の改訂が有効なまま残り、決着したエンベロープを書くのは
      // 引き続き finalize だけである — 後で公開に成功すれば、その参照がこれに取って代わる。
    }
  }

  /** One transient conflict gets two more asks before it latches. （一時的な競合 1 回につき、ラッチする前にあと 2 回まで問い合わせる） */
  // 【補足】ストアが managed_tool_result_conflict を返した場合のみ最大 3 回まで試行し、それ以外のエラーや
  // 3 回目の失敗ではエラーコードをメッセージとする Error を投げる（fail() が理由に変換する）。
  // `<Result>` はジェネリクス（Java の <T> と同様）。
  private async withConflictRetry<Result>(
    call: () => Promise<ToolResultStoreOutcome<Result>>,
  ): Promise<Result> {
    for (let attempt = 1; ; attempt++) {
      const outcome = await call();
      if (outcome.status === 'ok') return outcome.result;
      if (outcome.code !== 'managed_tool_result_conflict' || attempt === 3)
        throw new Error(outcome.code);
    }
  }

  // 【補足】作業バッファを 1 セグメントとして保存し、状態を進める。deferPageClose=true（end() から）でなければ、
  // revisionPerSegment のとき毎回、そうでなければページが満杯のときにページを公開する。
  private async publishSegment(
    state: StreamState,
    deferPageClose = false,
  ): Promise<void> {
    await this.assertWritable();
    if (state.ordinal > MANAGED_TOOL_RESULT_LIMITS.maxOrdinal) {
      throw new Error('size_limit');
    }
    const bytes = state.buffer.subarray(0, state.used);
    const published = await this.withConflictRetry(() =>
      this.store.publish({
        captureId: this.identity.captureId,
        streamId: state.id,
        ordinal: state.ordinal,
        bytes,
      }),
    );
    state.hash.update(bytes);
    state.byteLength += bytes.byteLength;
    state.pendingSegments.push({
      byteLength: published.byteLength,
      digest: published.digest,
    });
    state.ordinal++;
    state.used = 0;
    if (
      !deferPageClose &&
      (this.revisionPerSegment ||
        state.pendingSegments.length === this.segmentsPerPage)
    ) {
      await this.publishPage(state);
    }
  }

  /** Publishes the buffered partial segment without ending the stream, so
   * output becomes durable without waiting for the segment to fill. The
   * worker-owned lane arms this on a short idle interval after each write.
   * （バッファ中の途中セグメントをストリームを終了させずに公開する。これにより、セグメントが満杯になるのを
   * 待たずに出力が永続化される。ワーカー所有の系統は、各書き込みの後の短いアイドル間隔でこれを仕掛ける）
   * 【補足】呼び出し元: packages/cli/src/serve/managed-background-delivery.ts。 */
  flushPartial(id: StreamId): Promise<void> {
    const state = this.streams[id];
    return (state.queue = state.queue.then(async () => {
      if (this.broken || state.ended || state.used === 0) return;
      try {
        await this.publishSegment(state);
      } catch (cause) {
        this.fail(cause);
      }
    }));
  }

  // 【補足】保留中のセグメントがあればページをフラッシュし、続けてマニフェストの新しい改訂を公開する。
  private async publishPage(state: StreamState): Promise<void> {
    if (state.pendingSegments.length === 0) return;
    await this.flushQueued(state);
    await this.publish('unknown', null, null);
  }

  /**
   * Every page flush runs on the stream's own chain: a flush arriving
   * while another is mid-publish runs strictly after it, so the empty-
   * pending early return never freezes live counters against pages an
   * in-flight sibling has not yet committed. The chain itself must never
   * latch on one flush's refusal — flushPage already restored its batch.
   *
   * 日本語
   * すべてのページフラッシュはストリーム自身のチェーン上で実行される: 別のフラッシュが公開途中の間に
   * 到着したフラッシュは、厳密にその後で実行される。そのため「保留が空なら早期 return」の分岐が、
   * 実行中の兄弟フラッシュがまだコミットしていないページに対して生のカウンタを凍結してしまうことはない。
   * チェーン自体は 1 回のフラッシュの拒否でラッチしてはならない — flushPage が既にバッチを元に戻している。
   * 【補足】task は呼び出し元に返して失敗を伝え、チェーンには catch 済みの Promise を繋ぐ
   * （1 回の失敗でチェーン全体が reject され続けるのを防ぐ）。
   */
  private flushQueued(state: StreamState): Promise<void> {
    const task = state.flushChain.then(() => this.flushPage(state));
    state.flushChain = task.catch(() => undefined);
    return task;
  }

  /**
   * Publishes the contents of the pending page without refreshing the
   * manifest. Every accounting read derives from the batch spliced out up
   * front: an append landing mid-`await` — possible when a manifest
   * revision flushes this stream from the other stream's queue — starts a
   * fresh pending page instead of being counted here and then discarded.
   * Every call — empty or after a complete page — freezes the descriptor
   * snapshot at its own boundary, so the snapshot the revision built
   * later still names exactly what this particular flush had at hand.
   *
   * 日本語
   * 保留中ページの内容を、マニフェストを更新せずに公開する。すべての集計値は、最初に切り出した（splice）
   * バッチから導出する: `await` の途中に届いた追記 — マニフェスト改訂がもう一方のストリームの queue から
   * このストリームをフラッシュするときに起こり得る — は、ここで数えられた後に捨てられるのではなく、
   * 新しい保留ページを始める。すべての呼び出し — 空の場合も、完全なページの後も — は、記述子の
   * スナップショットをその呼び出し自身の境界で凍結する。そのため後で改訂が組み立てたスナップショットは、
   * まさにそのフラッシュが手元に持っていた内容を正確に示す。
   * 【注意: 実装との差異】この JSDoc の内容（保留ページの公開）は直下の freezeSnapshot() ではなく、
   * その次の flushPage() の説明になっている。freezeSnapshot() 自体は記述子スナップショットを作って保存するだけ。
   */
  private freezeSnapshot(
    state: StreamState,
    digest: string,
    byteLength: number,
  ): void {
    state.frozenSnapshot = {
      streamId: state.id,
      role: state.id,
      mimeType: 'application/octet-stream',
      state: state.sealed ? 'sealed' : state.ended ? 'incomplete' : 'open',
      // The used buffer is still in memory, so its bytes sit behind the
      // running digest chain: byteLength counts only published segments.
      // 使用中のバッファはまだメモリ上にあり、そのバイトは逐次ダイジェストの連鎖の外にある:
      // byteLength は公開済みセグメントのみを数える。
      byteLength,
      digest,
      // Only an ended-but-unsealed stream reports a missing tail: an
      // open stream has nothing provably missing yet.
      // 末尾の欠落を報告するのは「終了したが seal されていない」ストリームだけ:
      // open のストリームには、まだ欠落していると証明できるものがない。
      missingRanges:
        state.ended && !state.sealed ? [{ start: byteLength, end: null }] : [],
      body: {
        pages: [...state.pages],
      } as ToolResultContentDescriptor['body'],
    };
  }

  // 【補足】flushPage の手順:
  // 1. 保留が空なら現在値でスナップショットを凍結して終了。
  // 2. revisionPerSegment で最後のページがまだ成長可能なら、そのページを置き換える（reopened）。
  //    新規ページが必要でページ数上限に達していれば size_limit。
  // 3. 保留セグメントを splice(0) で一括で取り出し（以降の追記は次のページへ）、この時点のダイジェストと
  //    バイト長を凍結値として控える。
  // 4. ページ JSON を検証・公開し、pages を更新してスナップショットを凍結。失敗時はバッチを元に戻して再スロー。
  private async flushPage(state: StreamState): Promise<void> {
    if (state.pendingSegments.length === 0) {
      this.freezeSnapshot(
        state,
        state.hash.copy().digest('hex'),
        state.byteLength,
      );
      return;
    }
    await this.assertWritable();
    // A grown last page replaces its predecessor at the same position,
    // which the descriptor successor rule admits for an open stream.
    // 成長した最後のページは同じ位置で前のページを置き換える。これは open ストリームについて
    // 記述子の後継ルール（successor rule）が認めている。
    const reopened =
      state.openSegments.length > 0 &&
      state.openSegments.length + state.pendingSegments.length <=
        this.segmentsPerPage
        ? state.pages[state.pages.length - 1]
        : undefined;
    if (
      !reopened &&
      state.pages.length >= MANAGED_TOOL_RESULT_LIMITS.maxPagesPerStream
    ) {
      throw new Error('size_limit');
    }
    const added = state.pendingSegments.splice(0);
    const segments = reopened ? [...state.openSegments, ...added] : added;
    // The two integers that freeze must carry come from exactly this
    // boundary: anything appended meanwhile opens a fresh page, never
    // sneaks into the revision being built right now.
    // 凍結が持つべき 2 つの整数（ダイジェストとバイト長）は、まさにこの境界から取る: その間に追記されたものは
    // 新しいページを開き、今組み立て中の改訂に紛れ込むことは決してない。
    const frozenDigest = state.hash.copy().digest('hex');
    const frozenByteLength = state.byteLength;
    const page = parseToolResultPage({
      toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
      type: 'page',
      captureId: this.identity.captureId,
      streamId: state.id,
      firstOrdinal: state.pageOrdinal - (reopened?.segmentCount ?? 0),
      offset: state.pageOffset - (reopened?.byteLength ?? 0),
      segments,
    });
    const bytes = Buffer.from(JSON.stringify(page));
    if (bytes.byteLength > MANAGED_TOOL_RESULT_LIMITS.maxPageBytes) {
      throw new Error('size_limit');
    }
    try {
      const ref = await this.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.page,
        bytes,
      );
      const byteLength = added.reduce(
        (length, segment) => length + segment.byteLength,
        0,
      );
      const reference = {
        ref,
        segmentCount: segments.length,
        byteLength: (reopened?.byteLength ?? 0) + byteLength,
      };
      if (reopened) state.pages[state.pages.length - 1] = reference;
      else state.pages.push(reference);
      if (this.revisionPerSegment) state.openSegments = segments;
      state.pageOffset += byteLength;
      state.pageOrdinal += added.length;
      this.freezeSnapshot(state, frozenDigest, frozenByteLength);
    } catch (cause) {
      // A refused page write restores its batch so the degradation
      // announcement and any later settle flush can try again; a spliced
      // batch that stayed lost would make every later revision's descriptor
      // irreconcilable with its pages.
      // ページ書き込みが拒否されたらバッチを元に戻し、劣化の告知や後の決着フラッシュが再試行できるようにする。
      // 切り出したバッチが失われたままだと、以後のすべての改訂の記述子がそのページと整合しなくなる。
      state.pendingSegments.unshift(...added);
      throw cause;
    }
  }

  /**
   * Publishes the next manifest revision: `unknown` and `open` while
   * running, settled fields once sealed. A pending revision's successor
   * may only extend what it recorded, and a fully sealed revision gets
   * exactly one settled leg, by the shared `isToolResultManifestSuccessor`
   * rules. The manifest validator requires each descriptor's pages to sum
   * to its byte length, so each stream's hash and byte length freeze at
   * the splice boundary of its own flush — an append after the boundary
   * opens a fresh page, never lands inside this revision. The publish
   * itself is single-flight: revision numbers only ever advance in commit
   * order, so two overlapping flushes can never collide or skip.
   *
   * 日本語
   * 次のマニフェスト改訂を公開する: 実行中は `unknown` と `open`、seal 後は決着したフィールドを持つ。
   * 共通の `isToolResultManifestSuccessor` ルールにより、保留中（pending）改訂の後継はその記録を拡張することしか
   * できず、完全に seal された改訂は決着した版をちょうど 1 つだけ持つ。マニフェストの検証器は各記述子の
   * ページの合計がバイト長と一致することを要求するので、各ストリームのハッシュとバイト長は自身のフラッシュの
   * 切り出し境界で凍結される — 境界の後の追記は新しいページを開き、この改訂に入ることはない。
   * 公開自体はシングルフライト（同時に 1 つだけ実行）: 改訂番号はコミット順にのみ進むので、
   * 重なった 2 つのフラッシュが衝突したり番号を飛ばしたりすることはない。
   */
  private async publish(
    executionStatus: 'success' | 'error' | 'cancelled' | 'unknown',
    exitCode: number | null,
    signal: string | null,
  ): Promise<ManagedSessionDurableRef> {
    const task = this.publishChain.then(() =>
      this.publishSnapshot(executionStatus, exitCode, signal),
    );
    // A failed publish must not wedge the chain: the next publish retries
    // its same step fresh, with a new snapshot under the same revision
    // slot — fail-stop stays inside the attempt that failed.
    // 失敗した公開でチェーンを詰まらせてはならない: 次の公開は同じ改訂枠で、新しいスナップショットを使って
    // 同じ手順を新たにやり直す — 失敗による停止は失敗した試行の中に留まる。
    this.publishChain = task.catch(() => undefined);
    return task;
  }

  private publishChain: Promise<unknown> = Promise.resolve();

  // 【補足】両ストリームをフラッシュして凍結スナップショットを集め、impliedStatus で captureStatus を導き、
  // マニフェスト（revision + 1）を検証・公開する。公開に成功して初めて revision を進め、onRevision を呼ぶ。
  // captureReason は pending / complete 以外のとき、破損理由（なければ producer_lost）を入れる。
  private async publishSnapshot(
    executionStatus: 'success' | 'error' | 'cancelled' | 'unknown',
    exitCode: number | null,
    signal: string | null,
  ): Promise<ManagedSessionDurableRef> {
    const contents: ToolResultContentDescriptor[] = [];
    for (const id of BOTH) {
      const state = this.streams[id];
      await this.flushQueued(state);
      contents.push(state.frozenSnapshot);
    }
    const broken = this.broken;
    const captureStatus = impliedStatus(contents);
    const manifest = parseToolResultManifest({
      toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
      type: 'manifest',
      ...this.identity,
      revision: this.revision + 1,
      executionStatus,
      exitCode,
      signal,
      captureScope: 'process_pipes',
      capturePolicy: 'complete_required',
      captureStatus,
      captureReason:
        captureStatus === 'pending' || captureStatus === 'complete'
          ? null
          : (broken?.reason ?? 'producer_lost'),
      upstreamTruncated: false,
      contents,
    });
    const bytes = Buffer.from(JSON.stringify(manifest));
    if (bytes.byteLength > MANAGED_TOOL_RESULT_LIMITS.maxManifestBytes) {
      throw new Error('size_limit');
    }
    await this.assertWritable();
    this.manifestRef = await this.resources.publish(
      MANAGED_TOOL_RESULT_KINDS.manifest,
      bytes,
    );
    this.revision += 1;
    if (this.onRevision) await this.onRevision(this.manifestRef);
    return this.manifestRef;
  }

  // 【補足】キャプチャを決着させ、ツール結果エンベロープを返す（2 回目以降はキャッシュ）。
  // 1. プロセス未起動なら not_started。
  // 2. 物理的な結果（引数 outcome か setProcessResult の値）が必須。
  // 3. 未終了のストリームを finish(id, false)（不完全扱い）で閉じ、破損告知の完了を待つ。
  // 4. 最終改訂を公開し、それを読み直して captureStatus / captureReason を得る（pending は partial に読み替え）。
  // 5. 失敗したら unavailable のエンベロープにする（例外は外に出さない）。
  // `Exclude<T, U>` は T のユニオンから U を除いた型（ここでは not_started 以外の実行状態）。
  async finalize(
    executionStatus: Exclude<
      ToolResultEnvelope['executionStatus'],
      'not_started'
    >,
    responseParts: readonly unknown[],
    error: { readonly message: string; readonly type?: string } | undefined,
    outcome?: {
      readonly exitCode: number | null;
      readonly signalName: string | null;
    },
  ): Promise<ToolResultEnvelope> {
    if (this.finalEnvelope) return this.finalEnvelope;
    if (!this.started) {
      this.finalEnvelope = {
        executionStatus: 'not_started',
        responseParts,
        ...(error ? { error } : {}),
        capture: null,
      };
      return this.finalEnvelope;
    }
    const settled = outcome ?? this.processOutcome;
    if (!settled) {
      throw new Error('Finalized Shell capture has no physical outcome.');
    }
    for (const id of BOTH) {
      if (!this.streams[id].ended) await this.finish(id, false);
    }
    // The last revision contracts the unfinished tail to the boundary of
    // the sealed, retained prefix; anything lost mid-write is a gap, not
    // admitted bytes. A writability failure at settle time must not escape:
    // the last published revision stands (the cap rule for a dying worker),
    // and the envelope degrades to unavailable with the named reason.
    //
    // 日本語
    // 最後の改訂は、未完了の末尾を seal 済みで保持されたプレフィックスの境界まで縮める。書き込み途中で失われたものは
    // 欠落（gap）であり、受理されたバイトではない。決着時の書き込み可能性チェックの失敗を外に漏らしてはならない:
    // 最後に公開された改訂が有効なまま残り（終了しかけのワーカーに対する cap ルール）、エンベロープは
    // 名前付きの理由とともに unavailable に劣化する。
    await this.announcing;
    try {
      const ref = await this.publish(
        executionStatus,
        settled.exitCode,
        settled.signalName,
      );
      const contents = parseToolResultManifestBytes(
        await this.resources.read(ref),
      );
      const captureStatus: Exclude<
        (typeof contents)['captureStatus'],
        'pending'
      > =
        contents.captureStatus === 'pending'
          ? 'partial'
          : contents.captureStatus;
      this.finalEnvelope = {
        executionStatus,
        responseParts,
        ...(error ? { error } : {}),
        capture: {
          captureStatus,
          captureReason: contents.captureReason,
          manifest: ref,
          previewTruncated: false,
          deliveryStatus: 'pending',
        },
      };
    } catch (cause) {
      this.fail(cause);
      this.finalEnvelope = {
        executionStatus,
        responseParts,
        ...(error ? { error } : {}),
        capture: {
          captureStatus: 'unavailable',
          captureReason: this.broken?.reason ?? 'storage_failed',
          manifest: null,
          previewTruncated: false,
          deliveryStatus: 'pending',
        },
      };
    }
    return this.finalEnvelope;
  }
}

// 【補足】シグナル番号を 'SIGTERM' などの名前に変換する（os.constants.signals からの逆引き）。
function signalName(value: number | null): string | null {
  if (value === null) return null;
  return (
    Object.entries(constants.signals).find(
      ([name, number]) => name.startsWith('SIG') && number === value,
    )?.[0] ?? null
  );
}
