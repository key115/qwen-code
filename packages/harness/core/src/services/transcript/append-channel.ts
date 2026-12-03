/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import type { Entry } from '../../protocol/transcript/entry.js';
import { isNodeError } from '../../utils/errors.js';
import {
  EXECUTION_ENVIRONMENT_ERROR_CODES,
  getExecutionEnvironmentError,
} from '../../utils/fsErrorMessages.js';
import { runLogger } from '../../utils/runLogger.js';
import { encodeTranscriptEntry } from './entry-codec.js';

// 【補足】このファイルの役割: 1 つのトランスクリプト JSONL ファイルへの「追記（append）」を
// 順序どおり・安全に行うチャネル（AppendChannel）を実装する。
// 主な仕組み:
// - append() で受け付けたエントリはすぐには書かず、flushIntervalMs（既定 100ms）待ってまとめて書く（バッチ化）。
// - ファイル操作はすべて operationTail という Promise チェーンに直列に積む（1 ファイル = 1 本の順序キュー）。
//   Java でいえば単一スレッドの Executor にタスクを投げるのに近い。
// - 書き込みが途中で失敗したら、そのバッチ分の書きかけバイトを truncate で巻き戻す（ロールバック）。
// - 前回プロセスが行の途中でクラッシュして残った不完全な末尾行は、次回追記前に修復/削除する。
// - 書き込み成功後に commitObserver へ通知し、上位（インデックス更新など）が反映できるようにする。
// このクラスはセッション・親子チェーン・重複排除の知識を持たない（それらは session-writer.ts 等の責務）。
// 生成元: append-coordinator.ts の WriterCoordinator（パスごとに 1 つだけ生成して共有する）。

// 【補足】使用するファイル操作だけを抽象化したインターフェース。テストで失敗を注入するために差し替える。
export interface TranscriptFileSystem {
  mkdir(
    directoryPath: string,
    options: { recursive: true; mode: number },
  ): Promise<unknown>;
  open(
    filePath: string,
    flags: string | number,
    mode?: number,
  ): Promise<FileHandle>;
  appendFile(
    filePath: string,
    data: Uint8Array,
    options: { mode: number; flag?: number },
  ): Promise<void>;
  rm(filePath: string, options: { force: boolean }): Promise<void>;
}

export const nodeTranscriptFileSystem: TranscriptFileSystem = {
  mkdir: (directoryPath, options) => fs.mkdir(directoryPath, options),
  open: (filePath, flags, mode) => fs.open(filePath, flags, mode),
  appendFile: (filePath, data, options) =>
    fs.appendFile(filePath, data, options),
  rm: (filePath, options) => fs.rm(filePath, options),
};

export interface AppendChannelOptions {
  filePath: string;
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  fileSystem?: TranscriptFileSystem;
  commitObserver?: TranscriptCommitObserver;
}

// 【補足】サブエージェントのメタデータ通知用エントリ。トランスクリプト本体には書かれず、
// コミット通知（observer）経由でのみ流れる追加情報。【推測】サブエージェント一覧表示などで使われる。
export interface AgentMetadataCommitEntry {
  type: 'agent_metadata';
  agentType: string;
  toolUseId?: string;
  description?: string;
  invocationName?: string;
  teamName?: string;
  isolation?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  color?: string;
}

export type TranscriptCommitEntry = Entry | AgentMetadataCommitEntry;

/** Receives the exact entries covered by one successful physical write. （1 回の物理書き込みが成功したときに、その書き込みに含まれたエントリをそのまま受け取る。） */
export type TranscriptCommitObserver = (
  filePath: string,
  entries: readonly TranscriptCommitEntry[],
) => void | Promise<void>;

// 【補足】append() 1 回分の要求。複数レコードを含み、全レコードの書き込み完了で resolve される。
// remainingRecords が 0 になったら完了、settled は二重に resolve/reject しないためのフラグ。
interface AppendRequest {
  records: PendingRecord[];
  remainingRecords: number;
  settled: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface PendingRecord {
  bytes: Buffer;
  entry: Entry;
  request: AppendRequest;
}

// 【補足】既定値: 100ms ごとにまとめて書き込み、1 回の appendFile は最大 1MiB まで。
const DEFAULT_FLUSH_INTERVAL_MS = 100;
const DEFAULT_MAX_BATCH_BYTES = 1024 * 1024;

/**
 * Owns the ordered append queue for exactly one canonical transcript path.
 * The channel does not contain session, parent-chain or deduplication logic.
 *
 * 日本語
 * 1 つの正規化済みトランスクリプトパスに対する、順序付き追記キューを所有する。
 * このチャネルはセッション、親チェーン、重複排除のロジックを一切含まない。
 *
 * 【補足】状態遷移: open（通常）→ closing（close/delete 処理中）→ closed（終了）。
 * 致命的な失敗時は failed になり、以後の操作はすべてその失敗を投げる（「毒された（poisoned）」状態）。
 */
export class AppendChannel {
  readonly filePath: string;

  private readonly flushIntervalMs: number;
  private readonly maxBatchBytes: number;
  private readonly fileSystem: TranscriptFileSystem;
  private readonly commitObserver: TranscriptCommitObserver | undefined;
  private pendingRequests: AppendRequest[] = [];
  private drainTimer: NodeJS.Timeout | undefined;
  // 【補足】operationTail: 直列キューの末尾。新しい操作はこの Promise の then に連結される。
  // lastScheduledOperation: 最後に積んだ操作の完了 Promise。barrier() はこれを待つ。
  // prepared: ディレクトリ作成と不完全末尾の修復が済んだか（ファイルごとに最初の 1 回だけ行う）。
  private operationTail: Promise<void> = Promise.resolve();
  private lastScheduledOperation: Promise<void> = Promise.resolve();
  private prepared = false;
  // A failed physical append may have written bytes. Repair this exact boundary
  // before accepting another batch; a failed rollback must never be forgotten.
  // 失敗した物理追記でも、一部のバイトが書かれている可能性がある。次のバッチを受け付ける前に
  // この境界（size: 書き込み前のファイルサイズ）まで正確に修復する。ロールバックが失敗しても、
  // その事実を忘れてはならない（次回の書き込み前に必ず再試行する）。
  private rollback:
    | { size: number; records: readonly PendingRecord[] }
    | undefined;
  private state: 'open' | 'closing' | 'failed' | 'closed' = 'open';
  private failure: unknown;
  private closePromise: Promise<void> | undefined;

  constructor(options: AppendChannelOptions) {
    this.filePath = options.filePath;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    this.fileSystem = options.fileSystem ?? nodeTranscriptFileSystem;
    this.commitObserver = options.commitObserver;
    if (this.maxBatchBytes <= 0) {
      throw new RangeError('maxBatchBytes must be greater than zero');
    }
  }

  // 【補足】エントリを追記キューに入れ、実際にファイルへ書かれたら resolve する Promise を返す。
  // ここではエンコード（JSON 化）だけを先に行い、書き込みはタイマー（scheduleDrain）に任せる。
  // 空配列なら書くものが無いので barrier() と同じ（それまでの書き込み完了を待つだけ）。
  append(entries: readonly Entry[]): Promise<void> {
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

  /** Waits for every append accepted before this call. （この呼び出しより前に受け付けた全追記の完了を待つ。） */
  // 【補足】タイマーを待たずに保留中の要求を即座にスケジュールするので、実質「今すぐフラッシュ」になる。
  barrier(): Promise<void> {
    this.assertUsable();
    return this.barrierInternal();
  }

  flush(): Promise<void> {
    return this.barrier();
  }

  /**
   * 将短时最终校验与接管排入追加顺序域；失败不污染已有写入通道。
   * 回调不能再次 barrier 或申请准入。读取须在域外取得名额，并在回调内使用有界读取器。
   *
   * 日本語
   * 短時間の最終検証や引き継ぎ（takeover）処理を、追記の順序ドメイン（同じ直列キュー）に組み込んで実行する。
   * 失敗しても既存の書き込みチャネルを汚染（failed 状態に）しない。
   * コールバック内で再び barrier を呼んだり、読み取り枠（admission）を取得してはならない。
   * 読み取り枠はドメインの外で事前に取得し、コールバック内では上限付きリーダーを使うこと。
   *
   * 【補足】コールバック内で barrier を呼ぶと、自分自身の完了を待つことになりデッドロックする。
   * 第 2 引数の () => false は「失敗してもチャネルを failed にしない」という指定。
   */
  withExclusiveRead<T>(callback: () => Promise<T>): Promise<T> {
    this.assertUsable();
    this.cancelDrainTimer();
    this.schedulePendingRequests();
    const priorCompletion = this.lastScheduledOperation;
    return this.enqueueFileOperation(
      async () => {
        // 沿用 barrier 的失败语义，不能越过尚未成功的追加直接接管。
        // barrier と同じ失敗セマンティクスに従う。まだ成功していない追記を飛び越えて引き継いではならない。
        await priorCompletion;
        return callback();
      },
      () => false,
    );
  }

  // 【補足】保留中の追記を書き終えてから、ファイル末尾の最大 maxBytes（既定 64KiB）を読む。
  // 末尾だけで足りる用途（直近のエントリ確認など）で全体読み込みを避けるため。ファイルが無ければ空 Buffer。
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

  /** Reads the committed transcript within this append order domain. （この追記順序ドメイン内で、コミット済みのトランスクリプト全体を読む。） */
  // 【補足】キュー内で実行するため、読み取り中に他の追記が割り込んで中途半端な状態を読むことはない。
  // handle.read は要求より少なく返すことがあるので、ループで stat.size まで読み切る。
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

  // 【補足】保留中の追記を書き切ってから closed にする。二重 close は同じ Promise を返す（冪等）。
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

  /** Flushes accepted appends, rejects future appends and removes the file. （受け付け済みの追記を書き出し、以後の追記を拒否してからファイルを削除する。） */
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
    });
    await operation;
    this.state = 'closed';
  }

  /** Creates a new transcript without a check-then-create race. （「存在確認してから作成」の競合状態を起こさずに新規トランスクリプトを作成する。） */
  // 【補足】'wx' フラグ（排他作成: 既に存在すれば EEXIST で失敗）で開くことで、存在確認と作成を
  // OS レベルで原子的に行う。初期エントリの書き込みに失敗したら、作ったファイルを削除して元に戻す。
  // ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き可）で作成し、会話内容を他ユーザーから守る。
  async createExclusive(entries: readonly Entry[]): Promise<void> {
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

  // 【補足】まだタイマーが無ければ flushIntervalMs 後に書き込みを開始するタイマーを仕掛ける。
  // 短時間に連続する append をまとめて 1 回の書き込みにするためのデバウンス。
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

  // 【補足】保留中の要求をすべて取り出し、1 つのファイル操作としてキューに積む。処理手順:
  // 1. prepareForAppend で初回準備（ディレクトリ作成・不完全な末尾行の修復）。
  // 2. 読み書きハンドルを開き、前回の失敗ロールバックが残っていればまず実行。
  // 3. 現在のサイズを rollback に記録してから、maxBatchBytes ごとのチャンクに分けて追記。
  // 4. 途中で失敗したら記録したサイズまで巻き戻して例外を再送出（巻き戻し失敗時は rollback を残す）。
  // 5. 全バッチ成功後に observer へ通知し、各 append() の Promise を resolve する。
  private schedulePendingRequests(): void {
    if (this.pendingRequests.length === 0) {
      return;
    }
    const requests = this.pendingRequests;
    this.pendingRequests = [];
    const records = requests.flatMap((request) => request.records);
    const chunks = partitionRecords(records, this.maxBatchBytes);

    const operation = this.enqueueFileOperation(
      async () => {
        await this.prepareForAppend();
        // 仅在批次开始时重建缺失文件；Windows 回滚需要不带 O_APPEND 的读写句柄。
        // 消えたファイルの再作成はバッチ開始時にだけ行う（O_CREAT）。Windows でのロールバック（truncate）には
        // O_APPEND を付けない読み書きハンドルが必要。
        const handle = await this.fileSystem.open(
          this.filePath,
          fsConstants.O_RDWR | fsConstants.O_CREAT,
          0o600,
        );
        try {
          await this.rollbackAppend(handle);
          const startSize = (await handle.stat()).size;
          this.rollback = { size: startSize, records };
          try {
            for (const chunk of chunks) {
              await this.fileSystem.appendFile(
                this.filePath,
                Buffer.concat(chunk.map((record) => record.bytes)),
                {
                  mode: 0o600,
                  flag: fsConstants.O_WRONLY | fsConstants.O_APPEND,
                },
              );
            }
          } catch (error) {
            try {
              await this.rollbackAppend(handle);
            } catch (rollbackError) {
              // The next append must retry rollback before writing anything.
              // Preserve the original failure for the user-facing diagnosis.
              // 次の追記では、何かを書く前に必ずロールバックを再試行しなければならない
              // （this.rollback を残したままにする）。ユーザー向けの診断には元の失敗を保持して投げる。
              runLogger.warn(
                'transcript.append.rollback_failed',
                rollbackError,
              );
            }
            throw error;
          }
        } finally {
          await handle.close();
        }
        this.rollback = undefined;
        // Publish only after the entire batch succeeds. A failed batch has no
        // acknowledged prefix, so callers can retry without duplicate records.
        // バッチ全体が成功した後でのみ公開（通知）する。失敗したバッチには「確定済みの先頭部分」が
        // 存在しないため、呼び出し側は重複レコードを生まずに再試行できる。
        await this.notifyCommitted(records.map((record) => record.entry));
        acknowledgeRecords(records);
      },
      // 权限恢复、占用解除或句柄失效后的重试仍先回滚原批次，不重建通道。
      // 権限の回復、ファイル使用中（ロック）の解除、ハンドル失効の後に行う再試行でも、まず元のバッチを
      // ロールバックする。チャネルは作り直さない。
      // 【補足】この関数は poisonOnFailure（失敗時にチャネルを failed にするか）の判定。
      // ENOENT/EBADF や容量不足・アクセス拒否・ビジーといった一時的/環境由来のエラーは false
      // （= 毒さない。その append だけ失敗させ、次の append で再試行可能）。それ以外は true で failed にする。
      (error) => {
        if (
          isNodeError(error) &&
          (error.code === 'ENOENT' || error.code === 'EBADF')
        ) {
          return false;
        }
        const code = getExecutionEnvironmentError(error)?.code;
        return (
          code !== EXECUTION_ENVIRONMENT_ERROR_CODES.storageInsufficient &&
          code !== EXECUTION_ENVIRONMENT_ERROR_CODES.filesystemAccessDenied &&
          code !== EXECUTION_ENVIRONMENT_ERROR_CODES.filesystemBusy
        );
      },
    );
    // 【補足】void は「この Promise を意図的に待たない」ことを示す慣用句。失敗時はこのバッチの要求だけ reject する。
    void operation.catch((error: unknown) => {
      rejectRequests(requests, error);
    });
    this.lastScheduledOperation = operation;
  }

  // 【補足】前回失敗したバッチの書きかけバイトを取り除く。安全のため、truncate の前に
  // 「記録サイズ以降のバイト列が、自分が書こうとしたレコードの先頭部分と完全一致するか」を
  // 64KiB ずつ比較して確かめる。一致しない（他プロセスが書いた等）なら、他人のデータを消さないよう例外にする。
  private async rollbackAppend(handle: FileHandle): Promise<void> {
    const rollback = this.rollback;
    if (!rollback) return;
    const size = (await handle.stat()).size;
    const suffixLength = size - rollback.size;
    const expectedLength = rollback.records.reduce(
      (sum, record) => sum + record.bytes.length,
      0,
    );
    const changed = () =>
      new Error(
        'Transcript changed after a failed append; refusing to discard unrelated data',
      );
    if (suffixLength < 0 || suffixLength > expectedLength) throw changed();
    // The coordinator serializes this process, but another process can still
    // touch the file. Never truncate bytes that are not our attempted append.
    // このプロセス内はコーディネーターが直列化しているが、別プロセスがファイルに触れる可能性は残る。
    // 自分が試みた追記以外のバイトは絶対に切り捨てない。
    let checked = 0;
    const buffer = Buffer.alloc(Math.min(suffixLength, 64 * 1024));
    for (const record of rollback.records) {
      for (
        let offset = 0;
        offset < record.bytes.length && checked < suffixLength;

      ) {
        const length = Math.min(
          buffer.length,
          record.bytes.length - offset,
          suffixLength - checked,
        );
        const { bytesRead } = await handle.read(
          buffer,
          0,
          length,
          rollback.size + checked,
        );
        if (
          bytesRead !== length ||
          !buffer
            .subarray(0, length)
            .equals(record.bytes.subarray(offset, offset + length))
        ) {
          throw changed();
        }
        offset += length;
        checked += length;
      }
    }
    if ((await handle.stat()).size !== size) throw changed();
    await handle.truncate(rollback.size);
    this.rollback = undefined;
  }

  // 【補足】ファイル操作を直列キュー（operationTail）の末尾に連結する中核メソッド。
  // - 前の操作が終わってから operation を実行する（Promise の then 連結で順序を保証）。
  // - 実行時に failed/closed なら即座に失敗。
  // - 失敗したとき poisonOnFailure(error) が true ならチャネルを failed にし、保留中の要求も全て reject。
  // - operationTail には catch 済みの Promise を入れるので、1 つの失敗で後続操作の連鎖が止まらない。
  // 戻り値は operation 自体の結果（成功値または例外）。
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

  // 【補足】最初の追記前に 1 回だけ実行する準備処理。
  // 1. 親ディレクトリを作成（0o700）。ENOENT は作成直後に消された等の競合として 1 回だけ再試行する。
  // 2. ファイル末尾 1 バイトが改行でなければ、前回のクラッシュ等で行が途中で切れている可能性がある。
  // 3. 末尾から最後の改行位置を探し、その後ろ（未終端の末尾部分）を JSON.parse してみる。
  //    - 完全な JSON（改行だけ無い古い形式）なら改行を 1 バイト足して保持する。
  //    - 壊れていれば最後の改行位置まで truncate して捨てる（警告ログを出す）。
  // これをしないと、新しい行が壊れた行に連結され、両方とも読めなくなる。
  private async prepareForAppend(allowRetry = true): Promise<void> {
    if (this.prepared) {
      return;
    }
    let handle: FileHandle;
    try {
      await this.fileSystem.mkdir(path.dirname(this.filePath), {
        recursive: true,
        mode: 0o700,
      });
      // Windows O_APPEND handles lack FILE_WRITE_DATA and cannot truncate an
      // incomplete tail. Open read/write without O_TRUNC to preserve history;
      // only the subsequent batch writes need append semantics.
      // Windows の O_APPEND ハンドルは FILE_WRITE_DATA 権限を持たず、不完全な末尾を truncate できない。
      // 履歴を保つため O_TRUNC なしの読み書きモードで開く。追記セマンティクスが必要なのは、
      // その後のバッチ書き込みだけである。
      handle = await this.fileSystem.open(
        this.filePath,
        fsConstants.O_RDWR | fsConstants.O_CREAT,
        0o600,
      );
    } catch (error) {
      if (allowRetry && isNodeError(error) && error.code === 'ENOENT') {
        return this.prepareForAppend(false);
      }
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (stat.size > 0) {
        const tail = Buffer.allocUnsafe(1);
        const { bytesRead } = await handle.read(tail, 0, 1, stat.size - 1);
        if (bytesRead === 1 && tail[0] !== 0x0a) {
          // A previous process may have stopped in the middle of a JSONL
          // record. Preserve complete records, including legacy ones without
          // LF, but remove an undecodable suffix before appending new data.
          // 前のプロセスが JSONL レコードの途中で停止した可能性がある。LF の無い古い形式を含め
          // 完全なレコードは保持し、新しいデータを追記する前にデコードできない末尾部分だけを取り除く。
          const pieces: Buffer[] = [];
          let offset = stat.size;
          let tailStart = 0;
          while (offset > 0) {
            const length = Math.min(offset, 64 * 1024);
            offset -= length;
            const piece = Buffer.alloc(length);
            const result = await handle.read(piece, 0, length, offset);
            if (result.bytesRead !== length) {
              throw new Error('Transcript changed while preparing its tail');
            }
            const newline = piece.lastIndexOf(0x0a);
            pieces.push(piece.subarray(newline + 1));
            if (newline !== -1) {
              tailStart = offset + newline + 1;
              break;
            }
          }
          const suffix = Buffer.concat(pieces.reverse()).toString('utf8');
          let complete = false;
          try {
            JSON.parse(suffix);
            complete = true;
          } catch {
            // Only the unterminated suffix is eligible for repair.
            // 修復対象になるのは、改行で終わっていない末尾部分だけ。
          }
          if (complete) {
            await handle.write(Buffer.from('\n'), 0, 1, stat.size);
          } else {
            await handle.truncate(tailStart);
            runLogger.warn('transcript.append.discarded_incomplete_tail', {
              bytes: stat.size - tailStart,
            });
          }
        }
      }
    } finally {
      await handle.close();
    }
    this.prepared = true;
  }

  // 【補足】コミット通知。observer の失敗はログに残すだけで、書き込み自体は成功扱いのまま
  // （ファイルには既に書かれているため、ここで失敗にすると再試行で重複が生じる）。
  private async notifyCommitted(entries: readonly Entry[]): Promise<void> {
    if (!this.commitObserver) {
      return;
    }
    try {
      await this.commitObserver(this.filePath, entries);
    } catch (error) {
      runLogger.warn(
        `[Transcript] post-commit observer failed for ${this.filePath}`,
        error,
      );
    }
  }

  // 【補足】assertWritable: 新規書き込み可能か（open 状態のみ）。assertUsable: 読み取りや barrier が可能か
  // （closing 中も可、failed/closed は不可）。
  private assertWritable(): void {
    this.assertUsable();
    if (this.state !== 'open') {
      throw new Error(`AppendChannel is ${this.state}`);
    }
  }

  private assertUsable(): void {
    if (this.state === 'failed') {
      throw this.failure;
    }
    if (this.state === 'closed') {
      throw new Error('AppendChannel is closed');
    }
  }

  private barrierInternal(): Promise<void> {
    this.cancelDrainTimer();
    this.schedulePendingRequests();
    return this.lastScheduledOperation;
  }
}

// 【補足】レコード列を合計 maxBatchBytes 以下のチャンクに分割する。1 レコード単体で上限を
// 超える場合は、そのレコードだけで 1 チャンクにする（レコードを分割はしない）。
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

// 【補足】書き込み済みレコードを要求ごとに数え、要求内の全レコードが書けたらその append() を resolve する。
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
