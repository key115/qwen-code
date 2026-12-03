/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの transcript ファイル（JSONL）への追記を、順序を守って
// まとめ書き（バッチ書き込み）するチャネル。WriterCoordinator（writer-coordinator.ts）が
// 正規化パスごとに 1 つだけ生成し、ManagedAppendChannelLease 経由で利用者に貸し出す。
// 主な特徴:
// - append() された行はすぐには書かず、flushIntervalMs（既定 100ms）待ってまとめて追記する。
// - すべてのファイル操作を Promise チェーン（operationTail）で直列化し、追記・読み取り・削除が
//   必ず受け付け順に実行されるようにする（Node.js はシングルスレッドだが await の間に別処理が
//   割り込むため、明示的な直列化が必要）。
// - 書き込みに 1 度でも失敗すると状態を 'failed' にして以後の操作をすべて拒否する（poison）。
//   壊れた可能性のあるファイルに続けて書き、親子関係の欠けた履歴を作らないため。
// services/transcript/append-channel.ts の旧実装と同じ挙動の移植版。
import * as path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { TranscriptCommitObserver } from './commit-observer.js';
import type { TranscriptEntry } from '../entry/transcript-entry.js';
import { encodeTranscriptEntry } from '../codec/transcript-entry-codec.js';
import type { AppendChannelOptions } from './append-channel-options.js';
import type { TranscriptFileSystem } from './append-channel-file-system.js';
import { nodeTranscriptFileSystem } from './append-channel-file-system.js';
import { runLogger } from '../../../utils/runLogger.js';

// 【補足】append() 1 回分の要求。複数エントリを含みうるので、全レコードが書き終わった
// （remainingRecords が 0 になった）時点で resolve する。settled は二重 resolve/reject 防止フラグ。
interface AppendRequest {
  records: PendingRecord[];
  remainingRecords: number;
  settled: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

// 【補足】書き込み待ちの 1 行分。エンコード済みバイト列・元のエントリ・属する要求を持つ。
interface PendingRecord {
  bytes: Buffer;
  entry: TranscriptEntry;
  request: AppendRequest;
}

const DEFAULT_FLUSH_INTERVAL_MS = 100;
const DEFAULT_MAX_BATCH_BYTES = 1024 * 1024;

// 【補足】型ガード: Node.js のシステムエラー（code プロパティ付き）かどうかを判定する。
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Owns the ordered append queue for exactly one canonical transcript path.
 *
 * Mirrors the legacy `AppendChannel`: it buffers entries, batches physical
 * writes, ensures trailing newlines, and poisons itself on the first I/O
 * failure. The channel contains no session, parent-chain or deduplication
 * logic — that lives in the domain writer.
 *
 * 日本語
 * 1 つの正規化済み transcript パスに対する、順序付き追記キューを所有する。
 *
 * 旧来の `AppendChannel` と同じ挙動: エントリをバッファリングし、物理書き込みをまとめ（バッチ化）、
 * ファイル末尾が改行で終わることを保証し、最初の I/O 失敗で自らを使用不能（poison）にする。
 * このチャネル自体はセッション、親チェーン（parentUuid のつながり）、重複排除のロジックを持たない。
 * それらは domain 層の writer（session-transcript-writer-impl.ts）が担う。
 */
export class AppendChannel {
  readonly filePath: string;

  private readonly flushIntervalMs: number;
  private readonly maxBatchBytes: number;
  private readonly fileSystem: TranscriptFileSystem;
  private readonly commitObserver: TranscriptCommitObserver | undefined;
  private pendingRequests: AppendRequest[] = [];
  private drainTimer: NodeJS.Timeout | undefined;
  // 【補足】operationTail: 直列化キューの末尾。新しい操作はこの Promise の then に繋がれる
  // （失敗しても次の操作が動けるよう、常に成功扱いに変換した Promise を保持する）。
  // lastScheduledOperation: 最後に積んだ操作の完了 Promise。barrier() はこれを待つ。
  // prepared: 親ディレクトリ作成と末尾改行の確認が済んでいるか。
  // state: 文字列リテラルのユニオン型で状態遷移を表す（Java の enum に近い）。
  //   open → closing → closed が正常系、書き込み失敗時は failed へ遷移する。
  private operationTail: Promise<void> = Promise.resolve();
  private lastScheduledOperation: Promise<void> = Promise.resolve();
  private prepared = false;
  private state: 'open' | 'closing' | 'failed' | 'closed' = 'open';
  private failure: unknown;
  private closePromise: Promise<void> | undefined;

  constructor(options: AppendChannelOptions) {
    this.filePath = options.filePath;
    this.flushIntervalMs =
      options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    this.fileSystem = options.fileSystem ?? nodeTranscriptFileSystem;
    this.commitObserver = options.commitObserver;
    if (this.maxBatchBytes <= 0) {
      throw new RangeError('maxBatchBytes must be greater than zero');
    }
  }

  // 【補足】エントリを追記キューに入れる。戻り値の Promise は、全エントリが物理的に書き込まれ
  // コミット通知が終わったら resolve、書き込み失敗なら reject する。
  // 空配列なら追記はせず、既存の追記の完了だけを待つ（barrier と同じ）。
  // エンコードは呼び出し時点で行うので、後から entries を変更しても書き込み内容は変わらない。
  append(entries: readonly TranscriptEntry[]): Promise<void> {
    if (entries.length === 0) {
      return this.barrier();
    }
    this.assertWritable();

    return new Promise<void>((resolve, reject) => {
      const request: AppendRequest = {
        records: [],
        remainingRecords: entries.length,
        settled: false,
        resolve,
        reject,
      };
      request.records = entries.map((entry) => ({
        bytes: encodeTranscriptEntry(entry).bytes,
        entry,
        request,
      }));
      this.pendingRequests.push(request);
      this.scheduleDrain();
    });
  }

  /** Waits for every append accepted before this call. （この呼び出しより前に受け付けたすべての追記の完了を待つ。） */
  barrier(): Promise<void> {
    this.assertUsable();
    return this.barrierInternal();
  }

  flush(): Promise<void> {
    return this.barrier();
  }

  // 【補足】ファイル末尾の最大 maxBytes バイトを読む。先に barrierInternal() で未書き込み分を
  // 書き出してから読むので、自分が append した内容は必ず含まれる。ファイルが無ければ空バッファ。
  // enqueueFileOperation の第 2 引数 `() => false` は「読み取り失敗ではチャネルを poison しない」指定。
  async readTail(maxBytes = 64 * 1024): Promise<Buffer> {
    this.assertUsable();
    if (maxBytes <= 0) {
      throw new RangeError('maxBytes must be greater than zero');
    }
    await this.barrierInternal();
    return this.enqueueFileOperation(
      async () => {
        let handle: FileHandle | undefined;
        try {
          handle = await this.fileSystem.open(this.filePath, 'r');
          const stat = await handle.stat();
          const length = Math.min(stat.size, maxBytes);
          if (length === 0) {
            return Buffer.alloc(0);
          }
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(
            buffer,
            0,
            length,
            stat.size - length,
          );
          return buffer.subarray(0, bytesRead);
        } catch (error) {
          if (isNodeError(error) && error.code === 'ENOENT') {
            return Buffer.alloc(0);
          }
          throw error;
        } finally {
          await handle?.close();
        }
      },
      () => false,
    );
  }

  /** Reads the committed transcript within this append order domain. （この追記順序ドメイン内で、確定済みの transcript 全体を読む。） */
  // 【補足】read は要求サイズより少ないバイト数しか返さないことがあるため、ループで最後まで読む。
  async readAll(): Promise<Buffer> {
    this.assertUsable();
    await this.barrierInternal();
    return this.enqueueFileOperation(
      async () => {
        let handle: FileHandle | undefined;
        try {
          handle = await this.fileSystem.open(this.filePath, 'r');
          const stat = await handle.stat();
          if (stat.size === 0) {
            return Buffer.alloc(0);
          }
          const buffer = Buffer.allocUnsafe(stat.size);
          let bytesRead = 0;
          while (bytesRead < stat.size) {
            const result = await handle.read(
              buffer,
              bytesRead,
              stat.size - bytesRead,
              bytesRead,
            );
            if (result.bytesRead === 0) {
              break;
            }
            bytesRead += result.bytesRead;
          }
          return buffer.subarray(0, bytesRead);
        } catch (error) {
          if (isNodeError(error) && error.code === 'ENOENT') {
            return Buffer.alloc(0);
          }
          throw error;
        } finally {
          await handle?.close();
        }
      },
      () => false,
    );
  }

  // 【補足】ファイルを「存在しない場合だけ」新規作成し、初期エントリを書き込む。
  // 'wx' フラグ = 既に存在すれば EEXIST で失敗する排他的作成。同じセッション ID のファイルを
  // 誤って上書きしないためのもの。パーミッションはディレクトリ 0o700・ファイル 0o600（本人のみ）。
  // 書き込み途中で失敗した場合は、自分が作ったファイルを削除して中途半端なファイルを残さない。
  // 追記待ちがある状態では順序が曖昧になるため受け付けない。
  async createExclusive(entries: readonly TranscriptEntry[]): Promise<void> {
    this.assertWritable();
    if (this.pendingRequests.length > 0) {
      throw new Error('Cannot create a transcript while appends are pending');
    }
    const payload = Buffer.concat(
      entries.map((entry) => encodeTranscriptEntry(entry).bytes),
    );
    const operation = this.enqueueFileOperation(async () => {
      await this.fileSystem.mkdir(path.dirname(this.filePath), {
        recursive: true,
        mode: 0o700,
      });
      let created = false;
      let handle: FileHandle | undefined;
      try {
        handle = await this.fileSystem.open(this.filePath, 'wx', 0o600);
        created = true;
        try {
          if (payload.length > 0) {
            await handle.writeFile(payload);
          }
        } finally {
          await handle.close();
          handle = undefined;
        }
        this.prepared = true;
        if (entries.length > 0) {
          await this.notifyCommitted(entries);
        }
      } catch (error) {
        await handle?.close().catch(() => undefined);
        if (created) {
          await this.fileSystem.rm(this.filePath, { force: true });
        }
        this.prepared = false;
        throw error;
      }
    }, () => false);
    await operation;
  }

  /** Flushes accepted appends, rejects future appends and removes the file. （受け付け済みの追記を書き出し、以後の追記を拒否したうえでファイルを削除する。） */
  // 【補足】先に state を 'closing' にするので、待っている間に来た append は assertWritable で拒否される。
  // 削除後は 'closed' になり、このチャネルは再利用されない（WriterCoordinator 側で Map から外す）。
  async deleteFile(): Promise<void> {
    this.assertUsable();
    if (this.state !== 'open') {
      throw new Error(`AppendChannel is ${this.state}`);
    }
    this.state = 'closing';
    await this.barrierInternal();
    const operation = this.enqueueFileOperation(async () => {
      await this.fileSystem.rm(this.filePath, { force: true });
      this.prepared = false;
    }, () => false);
    await operation;
    this.state = 'closed';
  }

  // 【補足】未書き込み分を書き出してからチャネルを閉じる。複数回呼ばれても安全（冪等）で、
  // 閉じる途中なら同じ closePromise を返す。failed 状態なら元の失敗を投げる。
  async close(): Promise<void> {
    if (this.state === 'closed') {
      return;
    }
    if (this.state === 'closing') {
      return this.closePromise;
    }
    if (this.state === 'failed') {
      throw this.failure;
    }
    this.state = 'closing';
    this.closePromise = (async () => {
      await this.barrierInternal();
      this.state = 'closed';
    })();
    return this.closePromise;
  }

  // 【補足】まだタイマーが無ければ flushIntervalMs 後に書き出しを予約する。短時間に連続した
  // append を 1 回の書き込みにまとめ、ディスク I/O 回数を減らすための仕組み。
  private scheduleDrain(): void {
    if (this.drainTimer !== undefined) {
      return;
    }
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.schedulePendingRequests();
    }, this.flushIntervalMs);
  }

  private cancelDrainTimer(): void {
    if (this.drainTimer !== undefined) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  // 【補足】溜まった追記要求を取り出し、書き込み操作として直列化キューに積む。
  //   1. pendingRequests を空にして手元に移す（以後の append は次のバッチになる）。
  //   2. 全レコードを maxBatchBytes ごとのチャンクに分割する。
  //   3. キューの順番が来たら、ファイル準備 → チャンクごとに appendFile → コミット通知 → 要求の resolve。
  //   4. 途中のチャンクで失敗したら、残りのチャンクに含まれる要求を reject して例外を投げる
  //      （enqueueFileOperation 側でチャネルが failed になる）。
  // `void operation.catch(...)` は「Promise を意図的に待たない」ことを示す書き方で、
  // 未処理の reject（unhandled rejection）警告を防ぎつつ、関係する全要求を reject する。
  private schedulePendingRequests(): void {
    if (this.pendingRequests.length === 0) {
      return;
    }
    const requests = this.pendingRequests;
    this.pendingRequests = [];
    const records = requests.flatMap((request) => request.records);
    const chunks = partitionRecords(records, this.maxBatchBytes);

    const operation = this.enqueueFileOperation(async () => {
      await this.prepareForAppend();
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index];
        if (!chunk) {
          continue;
        }
        try {
          await this.fileSystem.appendFile(
            this.filePath,
            Buffer.concat(chunk.map((record) => record.bytes)),
            { mode: 0o600 },
          );
          await this.notifyCommitted(chunk.map((record) => record.entry));
          acknowledgeRecords(chunk);
        } catch (error) {
          rejectRecords(chunks.slice(index).flat(), error);
          throw error;
        }
      }
    });
    void operation.catch((error: unknown) => {
      rejectRequests(requests, error);
    });
    this.lastScheduledOperation = operation;
  }

  // 【補足】最初の追記の前に 1 回だけ行う準備。親ディレクトリを作り、既存ファイルの最後の 1 バイトが
  // 改行（0x0a）でなければ改行を足す。前回のプロセスが行の途中でクラッシュしていても、
  // 新しい行が壊れた行に連結されて JSONL が読めなくなるのを防ぐ。
  private async prepareForAppend(): Promise<void> {
    if (this.prepared) {
      return;
    }
    await this.fileSystem.mkdir(path.dirname(this.filePath), {
      recursive: true,
      mode: 0o700,
    });
    const handle = await this.fileSystem.open(this.filePath, 'a+', 0o600);
    try {
      const stat = await handle.stat();
      if (stat.size > 0) {
        const tail = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(tail, 0, 1, stat.size - 1);
        if (bytesRead === 1 && tail[0] !== 0x0a) {
          await handle.write(Buffer.from('\n'), 0, 1, null);
        }
      }
    } finally {
      await handle.close();
    }
    this.prepared = true;
  }

  private async notifyCommitted(
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    if (!this.commitObserver) {
      return;
    }
    try {
      await this.commitObserver(this.filePath, entries);
    } catch (error) {
      // Post-commit observers must not poison the channel; the entries are
      // already durable. This mirrors the legacy AppendChannel behaviour.
      //
      // 日本語
      // コミット後のオブザーバー（observer）の失敗でチャネルを使用不能にしてはならない。
      // エントリはすでにディスクに永続化されているため。旧来の AppendChannel と同じ挙動。
      // 【補足】そのため例外は投げず、警告ログを出すだけにしている。
      runLogger.warn(
        `[Transcript] post-commit observer failed for ${this.filePath}`,
        error,
      );
    }
  }

  // 【補足】予約中のタイマーを取り消して溜まった追記を即座にキューへ積み、最後の操作の完了 Promise を返す。
  // 公開 barrier() と違い状態チェックをしないので、closing 中の close()/deleteFile() からも使える。
  private barrierInternal(): Promise<void> {
    this.cancelDrainTimer();
    this.schedulePendingRequests();
    return this.lastScheduledOperation;
  }

  // 【補足】assertUsable: 読み取りや待機ができるか（failed/closed でない）。
  // assertWritable: さらに closing でもない＝新しい追記を受け付けられるか。
  private assertUsable(): void {
    if (this.state === 'failed') {
      throw this.failure;
    }
    if (this.state === 'closed') {
      throw new Error('AppendChannel is closed');
    }
  }

  private assertWritable(): void {
    this.assertUsable();
    if (this.state === 'closing') {
      throw new Error('AppendChannel is closing');
    }
  }

  // 【補足】ファイル操作を直列化キューの末尾に積む中核メソッド（ジェネリクス <T> は操作の戻り値型）。
  //   1. operationTail.then(...) で前の操作の完了後に実行する。実行直前にも failed/closed を確認する。
  //   2. 失敗時、poisonOnFailure(error) が true（既定）なら state='failed' にし、待機中の要求を
  //      すべて reject する。読み取り系は `() => false` を渡して poison しない。
  //   3. operationTail は catch で常に成功扱いにしたものを保持し、1 つの失敗でチェーンが止まらないようにする。
  //   4. 呼び出し元には operation の結果そのもの（scheduled）を返す。
  private enqueueFileOperation<T>(
    operation: () => Promise<T>,
    poisonOnFailure: (error: unknown) => boolean = () => true,
  ): Promise<T> {
    const scheduled = this.operationTail.then(() => {
      if (this.state === 'failed') {
        throw this.failure;
      }
      if (this.state === 'closed') {
        throw new Error('AppendChannel is closed');
      }
      return operation();
    });
    const barrierCompletion = scheduled.then(
      () => undefined,
      (error: unknown) => {
        if (!poisonOnFailure(error)) {
          return;
        }
        this.state = 'failed';
        this.failure = error;
        this.cancelDrainTimer();
        rejectRequests(this.pendingRequests, error);
        this.pendingRequests = [];
        throw error;
      },
    );
    this.operationTail = barrierCompletion.catch(() => undefined);
    this.lastScheduledOperation = barrierCompletion;
    return scheduled;
  }
}

// 【補足】レコード列を、合計バイト数が maxBatchBytes を超えないチャンクに分割する。
// 1 レコード単体で上限を超える場合は、そのレコードだけで 1 チャンクにする（分割はしない）。
// 例: 上限 10、サイズ [4,4,4,20,3] → [[4,4],[4],[20],[3]]
function partitionRecords(
  records: readonly PendingRecord[],
  maxBatchBytes: number,
): PendingRecord[][] {
  const chunks: PendingRecord[][] = [];
  let chunk: PendingRecord[] = [];
  let chunkBytes = 0;

  for (const record of records) {
    if (chunk.length > 0 && chunkBytes + record.bytes.length > maxBatchBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(record);
    chunkBytes += record.bytes.length;
    if (record.bytes.length > maxBatchBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

// 【補足】書き込み成功したレコードについて、要求ごとの残数を減らし、0 になった要求を resolve する。
// 1 回の append が複数チャンクに分かれた場合、最後のチャンクが書けた時点で初めて resolve される。
function acknowledgeRecords(records: readonly PendingRecord[]): void {
  for (const record of records) {
    const request = record.request;
    if (request.settled) {
      continue;
    }
    request.remainingRecords--;
    if (request.remainingRecords === 0) {
      request.settled = true;
      request.resolve();
    }
  }
}

// 【補足】レコードが属する要求を重複なく集め（Set）、まとめて reject する。
function rejectRecords(
  records: readonly PendingRecord[],
  error: unknown,
): void {
  const requests = new Set(records.map((record) => record.request));
  rejectRequests([...requests], error);
}

// 【補足】まだ決着していない要求だけを reject する（resolve 済みの要求には影響しない）。
function rejectRequests(
  requests: readonly AppendRequest[],
  error: unknown,
): void {
  for (const request of requests) {
    if (!request.settled) {
      request.settled = true;
      request.reject(error);
    }
  }
}
