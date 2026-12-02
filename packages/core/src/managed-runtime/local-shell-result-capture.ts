/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:os';
import type {
  ShellExecutionResult,
  ShellRawCaptureSink,
} from '../services/shellExecutionService.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import {
  impliedStatus,
  MANAGED_TOOL_RESULT_KINDS,
  MANAGED_TOOL_RESULT_LIMITS,
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultManifest,
  parseToolResultPage,
  type ToolResultContentDescriptor,
  type ToolResultEnvelope,
  type ToolResultPageReference,
  type ToolResultSegment,
} from './managed-tool-result.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';

// 【補足】このファイルの役割: フォアグラウンド Shell 実行 1 回分の生出力（stdout/stderr のバイト列）を
// 欠落なく保存する「キャプチャ sink（ShellRawCaptureSink の実装）」。
// ShellExecutionService（packages/core/src/services/shellExecutionService.ts）が出力チャンクごとに
// write() を await しながら呼び、ストリーム終了時に finish()、最後にツール側が finalize() で
// 結果エンベロープ（ToolResultEnvelope）を得る。
// 保存の階層構造:
//   セグメント（最大 1MiB の生バイト、ToolResultSegmentStore に保存）
//   → ページ（最大 512 セグメントの一覧 JSON、セッションリソースとして公開）
//   → マニフェスト（全ストリームのページ参照・ダイジェスト・終了コード等、最終的な目録）
// 主な利用元: managed-shell-result-session.ts の prepare()（sink 生成）、
// packages/cli/src/serve/managed-runtime-tool-executor.ts、hosted-shell-publisher.ts。

// 【補足】1 セグメントのサイズ（1MiB）と、1 ページにまとめるセグメント数（512 個 = 512MiB 分）。
const SEGMENT_BYTES = 1024 * 1024;
const SEGMENTS_PER_PAGE = 512;

type StreamId = 'stdout' | 'stderr';

// 【補足】ストリーム（stdout / stderr）ごとの可変状態。
// buffer/used: 未公開セグメントの作業バッファとその使用量、hash: ストリーム全体の SHA-256（逐次更新）、
// pages: 公開済みページ参照、pendingSegments: まだページに入れていない公開済みセグメント、
// byteLength: 保存済みバイト数、ordinal: 次のセグメント番号、pageOffset/pageOrdinal: 次ページの開始位置・開始番号、
// observed: 受け取った総バイト数（保存失敗分も含む。プレビューが切り詰められたかの判定に使う）、
// ended: finish 済み、sealed: ストアで完全性を確定（seal）済み。
interface StreamState {
  readonly id: StreamId;
  buffer: Buffer;
  readonly hash: ReturnType<typeof createHash>;
  readonly pages: ToolResultPageReference[];
  readonly pendingSegments: ToolResultSegment[];
  used: number;
  byteLength: number;
  ordinal: number;
  pageOffset: number;
  pageOrdinal: number;
  observed: number;
  ended: boolean;
  sealed: boolean;
  /** Serializes buffer use: the pipe pause is advisory, and Node resumes it on exit. （バッファ利用を直列化する: パイプの一時停止は努力目標にすぎず、Node はプロセス終了時に再開してしまうため） */
  // 【補足】Promise チェーンをキューとして使う手法。write()/finish() は前の処理の then に繋ぐことで、
  // 同じストリームの append/end が並行実行されず必ず順番に処理される（Java の単一スレッド Executor に近い）。
  queue: Promise<void>;
}

// 【補足】ストリーム状態の初期値を作る。Buffer.allocUnsafe は 0 初期化しない高速な確保（used までしか読まない前提）。
function stream(id: StreamId): StreamState {
  return {
    id,
    buffer: Buffer.allocUnsafe(SEGMENT_BYTES),
    hash: createHash('sha256'),
    pages: [],
    pendingSegments: [],
    used: 0,
    byteLength: 0,
    ordinal: 0,
    pageOffset: 0,
    pageOrdinal: 0,
    observed: 0,
    ended: false,
    sealed: false,
    queue: Promise.resolve(),
  };
}

// 【補足】シグナル番号（例: 15）を名前（例: 'SIGTERM'）に変換する。os.constants.signals から逆引きする。
function signalName(value: number | null): string | null {
  if (value === null) return null;
  return (
    Object.entries(constants.signals).find(
      ([name, number]) => name.startsWith('SIG') && number === value,
    )?.[0] ?? null
  );
}

/** Captures one foreground Shell invocation into retained Session segments. （フォアグラウンド Shell 呼び出し 1 回分を、保持されるセッションのセグメントへキャプチャする） */
export class LocalShellResultCapture implements ShellRawCaptureSink {
  private readonly streams = {
    stdout: stream('stdout'),
    stderr: stream('stderr'),
  };
  // 【補足】started: プロセスが起動したか、processResult: 終了コード等の物理的な結果、
  // failed/failureReason: 保存失敗の有無と理由、finalEnvelope: finalize() の結果キャッシュ（2 回目以降は同じ値を返す）。
  private started = false;
  private processResult: ShellExecutionResult | null = null;
  private failed = false;
  private failureReason:
    | 'storage_failed'
    | 'size_limit'
    | 'quota_exhausted'
    | null = null;
  private finalEnvelope: ToolResultEnvelope | null = null;

  // 【補足】store: セグメント保存先、resources: ページ・マニフェストの公開先、identity: キャプチャの期待 ID、
  // assertWritable: 各書き込み前に呼ぶ「まだ書き込み権があるか」の確認（既定は何もしない）。
  // フォアグラウンドは 1 回で完結するので revision は必ず 1。
  constructor(
    private readonly store: ToolResultSegmentStore,
    private readonly resources: ManagedSessionResourceStore,
    readonly identity: ToolResultExpectedIdentity,
    private readonly assertWritable: () => Promise<void> = async () => {},
  ) {
    if (identity.revision !== 1) {
      throw new Error('Foreground Shell capture requires revision 1.');
    }
  }

  setStarted(_pid: number): void {
    this.started = true;
  }

  setProcessResult(result: ShellExecutionResult): void {
    this.processResult = result;
  }

  /**
   * The background lane's platform-stop marker (#13856 A8). This capture
   * serves the foreground lane, whose envelope has no stop projection, so
   * the marker is accepted and intentionally unused here; the remote
   * capture (managed-shell-publisher) is the one that forwards it.
   *
   * 日本語
   * バックグラウンド系統のプラットフォーム停止マーカー（#13856 A8）。このキャプチャは
   * フォアグラウンド系統を担当し、そのエンベロープには停止の射影（stop projection）がないため、
   * マーカーは受け付けるが意図的にここでは使わない。転送するのはリモートキャプチャ
   * （managed-shell-publisher）の方である。
   */
  setStopRequested(): void {}

  // 【補足】キャプチャの転送経路が壊れたことを外部から通知する。以後の書き込みは無視され、結果は storage_failed 扱い。
  failCapture(): void {
    this.fail(new Error('Capture transport failed.'));
  }

  // 【補足】出力チャンクを受け取る。observed は即座に加算し、実際のバッファ追記は queue に繋いで順番に行う。
  // 戻り値の Promise を呼び出し側（ShellExecutionService）が await することで背圧（backpressure）になる。
  write(id: StreamId, chunk: Buffer): Promise<void> {
    const state = this.streams[id];
    state.observed += chunk.byteLength;
    return (state.queue = state.queue.then(() => this.append(state, chunk)));
  }

  // 【補足】チャンクを 1MiB のセグメントバッファに詰め、満杯になるたびに publishSegment() で保存する。
  // チャンクがバッファ境界をまたぐ場合はループで分割コピーする。失敗時は例外を投げず fail() で記録する
  // （Shell 実行自体は止めず、最終結果でキャプチャ不完全として報告するため）。
  private async append(state: StreamState, chunk: Buffer): Promise<void> {
    if (this.failed || state.ended) return;
    try {
      for (let offset = 0; offset < chunk.byteLength; ) {
        const length = Math.min(
          SEGMENT_BYTES - state.used,
          chunk.byteLength - offset,
        );
        chunk.copy(state.buffer, state.used, offset, offset + length);
        state.used += length;
        offset += length;
        if (state.used === SEGMENT_BYTES) await this.publishSegment(state);
      }
    } catch (cause) {
      this.fail(cause);
    }
  }

  // 【補足】ストリームの終了通知。complete=false は出力が途中で打ち切られたことを意味する。
  finish(id: StreamId, complete: boolean): Promise<void> {
    const state = this.streams[id];
    return (state.queue = state.queue.then(() => this.end(state, complete)));
  }

  // 【補足】残りのバッファを最後のセグメントとして保存し、完全な場合のみストアで seal（総セグメント数・
  // 総バイト数・ダイジェストを確定）する。hash.copy() はハッシュ状態を複製して digest するので元の状態を壊さない。
  private async end(state: StreamState, complete: boolean): Promise<void> {
    const id = state.id;
    if (state.ended) return;
    state.ended = true;
    try {
      if (!this.failed && state.used > 0) await this.publishSegment(state);
      if (!this.failed && complete) {
        const sealed = await this.store.seal({
          captureId: this.identity.captureId,
          streamId: id,
          segmentCount: state.ordinal,
          byteLength: state.byteLength,
          digest: state.hash.copy().digest('hex'),
        });
        if (sealed.status !== 'ok') throw new Error(sealed.code);
        state.sealed = true;
      }
    } catch (cause) {
      this.fail(cause);
    } finally {
      // Later writes are ignored; the retained bytes live in the store.
      // 以降の書き込みは無視される。保持すべきバイトはストア側にある。（バッファのメモリを解放する）
      state.buffer = Buffer.alloc(0);
      state.used = 0;
    }
  }

  // 【補足】失敗を記録する。エラーメッセージが 'size_limit' / 'quota_exhausted' ならその理由、
  // それ以外（ストアの拒否コード managed_tool_result_* を載せた Error を含む）はすべて 'storage_failed' に分類する。
  // 'size_limit' は本クラス内で投げる Error、'quota_exhausted' はリモート公開側
  // （packages/cli/src/serve/remote-shell-result-publication.ts）が投げる Error のメッセージ。
  private fail(cause: unknown): void {
    this.failed = true;
    this.failureReason =
      cause instanceof Error && cause.message === 'size_limit'
        ? 'size_limit'
        : cause instanceof Error && cause.message === 'quota_exhausted'
          ? 'quota_exhausted'
          : 'storage_failed';
  }

  // 【補足】作業バッファの内容を 1 セグメントとしてストアに保存し、ハッシュ・バイト数・番号を進める。
  // セグメント番号が上限を超えると size_limit。512 個たまったらページとして公開する。
  private async publishSegment(state: StreamState): Promise<void> {
    await this.assertWritable();
    if (state.ordinal > MANAGED_TOOL_RESULT_LIMITS.maxOrdinal) {
      throw new Error('size_limit');
    }
    const bytes = state.buffer.subarray(0, state.used);
    const published = await this.store.publish({
      captureId: this.identity.captureId,
      streamId: state.id,
      ordinal: state.ordinal,
      bytes,
    });
    if (published.status !== 'ok') throw new Error(published.code);
    state.hash.update(bytes);
    state.byteLength += bytes.byteLength;
    state.pendingSegments.push({
      byteLength: published.result.byteLength,
      digest: published.result.digest,
    });
    state.ordinal++;
    state.used = 0;
    if (state.pendingSegments.length === SEGMENTS_PER_PAGE) {
      await this.publishPage(state);
    }
  }

  // 【補足】pendingSegments を 1 ページ（JSON）にまとめ、検証（parseToolResultPage）してから
  // セッションリソースとして公開する。ページ数やページサイズが上限を超えると size_limit。
  // 公開後は次ページの開始オフセット・開始番号を進め、pendingSegments を空にする（length = 0 で配列を空にする JS の慣用句）。
  private async publishPage(state: StreamState): Promise<void> {
    if (state.pendingSegments.length === 0) return;
    await this.assertWritable();
    if (state.pages.length >= MANAGED_TOOL_RESULT_LIMITS.maxPagesPerStream) {
      this.failureReason = 'size_limit';
      throw new Error('size_limit');
    }
    const page = parseToolResultPage({
      toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
      type: 'page',
      captureId: this.identity.captureId,
      streamId: state.id,
      firstOrdinal: state.pageOrdinal,
      offset: state.pageOffset,
      segments: state.pendingSegments,
    });
    const bytes = Buffer.from(JSON.stringify(page));
    if (bytes.byteLength > MANAGED_TOOL_RESULT_LIMITS.maxPageBytes) {
      this.failureReason = 'size_limit';
      throw new Error('size_limit');
    }
    const ref = await this.resources.publish(
      MANAGED_TOOL_RESULT_KINDS.page,
      bytes,
    );
    const byteLength = state.pendingSegments.reduce(
      (length, segment) => length + segment.byteLength,
      0,
    );
    state.pages.push({
      ref,
      segmentCount: state.pendingSegments.length,
      byteLength,
    });
    state.pageOffset += byteLength;
    state.pageOrdinal += state.pendingSegments.length;
    state.pendingSegments.length = 0;
  }

  // 【補足】キャプチャを締めくくり、ツール結果のエンベロープを返す（2 回目以降はキャッシュを返す）。
  // 1. プロセスが起動していなければ capture: null の not_started エンベロープ。
  // 2. 起動済みなら残りのページを公開し、ストリームごとの内容記述子（sealed / incomplete）を作る。
  // 3. 記述子から captureStatus（complete / partial / unavailable）を導き、マニフェストを検証・公開する。
  // 4. マニフェストの公開に失敗したら captureStatus は 'unavailable'。deliveryStatus は常に 'pending'
  //    （履歴への受理は後で ManagedShellResultSession.accept() が行う）。
  // previewTruncated: 実際の出力量が、モデルへ渡すプレビュー（rawOutput、最大 30,000 バイト）を超えたか。
  async finalize(
    executionStatus: ToolResultEnvelope['executionStatus'],
    responseParts: readonly unknown[],
    error?: { readonly message: string; readonly type?: string },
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
    if (!this.processResult) {
      throw new Error('Started Shell has no physical outcome.');
    }
    if (executionStatus === 'not_started') {
      throw new Error('Started Shell cannot have a not_started result.');
    }
    let pagesAvailable = !this.failed;
    if (pagesAvailable) {
      for (const state of Object.values(this.streams)) {
        try {
          await this.publishPage(state);
        } catch (cause) {
          this.fail(cause);
          pagesAvailable = false;
          break;
        }
      }
    }
    const contents: ToolResultContentDescriptor[] = pagesAvailable
      ? Object.values(this.streams).map((state) => ({
          streamId: state.id,
          role: state.id,
          mimeType: 'application/octet-stream',
          state: state.sealed ? 'sealed' : 'incomplete',
          byteLength: state.byteLength,
          digest: state.hash.copy().digest('hex'),
          missingRanges: state.sealed
            ? []
            : [{ start: state.byteLength, end: null }],
          body: { pages: state.pages },
        }))
      : [];
    // An open descriptor cannot be part of this finalize — the envelope's
    // status set has no 'pending'; the shared rule only differs there.
    //
    // 日本語
    // 開いたままの記述子はこの finalize には含まれ得ない — エンベロープの状態集合には 'pending' がなく、
    // 共通ルール（impliedStatus）との違いはそこだけである。（そのため pending は partial に読み替える）
    const implied = impliedStatus(contents);
    const captureStatus = implied === 'pending' ? 'partial' : implied;
    const captureReason =
      captureStatus === 'complete'
        ? null
        : (this.failureReason ?? 'producer_lost');
    let manifestRef = null;
    try {
      const manifest = parseToolResultManifest({
        toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
        type: 'manifest',
        ...this.identity,
        executionStatus,
        exitCode: this.processResult.exitCode,
        signal: signalName(this.processResult.signal),
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus,
        captureReason,
        upstreamTruncated: false,
        contents,
      });
      const bytes = Buffer.from(JSON.stringify(manifest));
      if (bytes.byteLength > MANAGED_TOOL_RESULT_LIMITS.maxManifestBytes) {
        throw new Error('size_limit');
      }
      await this.assertWritable();
      manifestRef = await this.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.manifest,
        bytes,
      );
    } catch (cause) {
      this.fail(cause);
    }
    const status = manifestRef ? captureStatus : 'unavailable';
    this.finalEnvelope = {
      executionStatus,
      responseParts,
      ...(error ? { error } : {}),
      capture: {
        captureStatus: status,
        captureReason: manifestRef
          ? captureReason
          : (this.failureReason ?? 'storage_failed'),
        manifest: manifestRef,
        previewTruncated:
          this.streams.stdout.observed + this.streams.stderr.observed >
          Math.min(this.processResult.rawOutput.byteLength, 30_000),
        deliveryStatus: 'pending',
      },
    };
    return this.finalEnvelope;
  }
}
