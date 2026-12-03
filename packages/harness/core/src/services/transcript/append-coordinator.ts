/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Entry } from '../../protocol/transcript/entry.js';
import {
  AppendChannel,
  type AppendChannelOptions,
  type TranscriptCommitEntry,
  type TranscriptCommitObserver,
  type TranscriptFileSystem,
} from './append-channel.js';
import {
  canonicalizeTranscriptPath,
  type TranscriptPathFileSystem,
} from './paths.js';

// 【補足】このファイルの役割: プロセス全体で「1 つのファイルパス = 1 つの AppendChannel」を保証する
// コーディネーター（WriterCoordinator）と、利用者に貸し出すリース（AppendChannelLease）を提供する。
// パスはまず canonicalizeTranscriptPath で正規化するので、シンボリックリンク経由などの別表記でも同じチャネルになる。
// 同じファイルに 2 つのチャネルができると追記順序が保証されず行が混ざるため、この一元管理が必要。
// 生成元: transcript/store.ts と sessions/domain/impl/writer/default-session-transcript-store.ts。

export interface WriterCoordinatorOptions {
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  fileSystem?: TranscriptFileSystem & TranscriptPathFileSystem;
  commitObserver?: TranscriptCommitObserver;
}

// 【補足】チャネルと、それを現在借りているリースの数（参照カウント）。
interface ChannelState {
  readonly channel: AppendChannel;
  leases: number;
}

// 【補足】acquire() で借りる「チャネル利用権」。利用者は終わったら必ず release() する。
// release 後に操作するとエラーになる（解放済みリソースの誤用を防ぐ）。
export interface AppendChannelLease {
  readonly filePath: string;
  append(entries: readonly Entry[]): Promise<void>;
  barrier(): Promise<void>;
  flush(): Promise<void>;
  /** 仅用于域外准备后的短时校验/同步接管，不能在回调内再次 barrier。 */
  // ドメイン外で準備を済ませた後の、短時間の検証や同期的な引き継ぎ専用。コールバック内で再度 barrier してはならない。
  withExclusiveRead<T>(callback: () => Promise<T>): Promise<T>;
  readTail(maxBytes?: number): Promise<Buffer>;
  readAll(): Promise<Buffer>;
  release(): Promise<void>;
}

/** Process-scoped coordinator that owns one append order domain per path. （パスごとに 1 つの追記順序ドメインを所有する、プロセス単位のコーディネーター。） */
export class WriterCoordinator {
  private readonly options: WriterCoordinatorOptions;
  private readonly channels = new Map<string, ChannelState>();
  private readonly commitObservers = new Set<TranscriptCommitObserver>();
  private closed = false;

  constructor(options: WriterCoordinatorOptions = {}) {
    this.options = options;
    if (options.commitObserver) {
      this.commitObservers.add(options.commitObserver);
    }
  }

  // 【補足】コミット通知の購読を追加し、購読解除用の関数を返す（Java のリスナー登録 + Disposable に相当）。
  addCommitObserver(observer: TranscriptCommitObserver): () => void {
    this.assertOpen();
    this.commitObservers.add(observer);
    return () => {
      this.commitObservers.delete(observer);
    };
  }

  // 【補足】パスを正規化し、既存チャネルがあれば共有、無ければ作成してリースを返す。
  // 正規化は非同期（await 中に close される可能性がある）なので、前後 2 回 assertOpen で確認している。
  async acquire(filePath: string): Promise<AppendChannelLease> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    this.assertOpen();
    const state = this.ensureChannelState(canonicalPath);
    state.leases++;
    return new ManagedAppendChannelLease(this, canonicalPath, state.channel);
  }

  async barrier(filePath: string): Promise<void> {
    const canonicalPath = await this.canonicalizePath(filePath);
    await this.channels.get(canonicalPath)?.channel.barrier();
  }

  // 【補足】チャネルを経由せずに書かれたエントリ（別経路での書き込み）を、購読者へ通知するための口。
  async publishCommittedEntries(
    filePath: string,
    entries: readonly TranscriptCommitEntry[],
  ): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    await this.notifyCommitted(canonicalPath, entries);
  }

  async deleteFile(filePath: string): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    const state = this.ensureChannelState(canonicalPath);
    await state.channel.deleteFile();
    this.channels.delete(canonicalPath);
  }

  async createFileExclusive(
    filePath: string,
    entries: readonly Entry[],
  ): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    const state = this.ensureChannelState(canonicalPath);
    await state.channel.createExclusive(entries);
  }

  async flushAll(): Promise<void> {
    await Promise.all(
      [...this.channels.values()].map((state) => state.channel.flush()),
    );
  }

  // 【補足】全チャネルを並行して閉じる。Promise.allSettled は一部が失敗しても全部の完了を待つ
  // （Promise.all は最初の失敗で即座に reject するので、閉じ残しが出る）。最初の失敗だけを投げる。
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const states = [...this.channels.values()];
    const results = await Promise.allSettled(
      states.map((state) => state.channel.close()),
    );
    this.channels.clear();
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) {
      throw rejected.reason;
    }
  }

  /**
   * Drops one lease. `discard` evicts the channel so the next `acquire()` builds
   * a fresh one — used when the channel failed and is permanently poisoned.
   * Eviction is skipped while other leases still hold this channel, otherwise a
   * later `acquire()` would create a second append order domain for the path.
   *
   * 日本語
   * リースを 1 つ解放する。`discard` が true の場合はチャネルを Map から追い出し、次の `acquire()` で
   * 新しいチャネルが作られるようにする（チャネルが失敗して恒久的に毒された（poisoned）場合に使う）。
   * ただし他のリースがまだこのチャネルを保持している間は追い出さない。さもないと、後の `acquire()` が
   * 同じパスに 2 つ目の追記順序ドメインを作ってしまう。
   */
  release(
    canonicalPath: string,
    channel: AppendChannel,
    discard: boolean,
  ): void {
    const state = this.channels.get(canonicalPath);
    if (!state || state.channel !== channel) {
      return;
    }
    if (state.leases > 0) {
      state.leases--;
    }
    if (discard && state.leases === 0) {
      this.channels.delete(canonicalPath);
    }
  }

  private ensureChannelState(canonicalPath: string): ChannelState {
    let state = this.channels.get(canonicalPath);
    if (!state) {
      state = {
        channel: new AppendChannel(this.channelOptions(canonicalPath)),
        leases: 0,
      };
      this.channels.set(canonicalPath, state);
    }
    return state;
  }

  private channelOptions(filePath: string): AppendChannelOptions {
    return {
      filePath,
      ...(this.options.flushIntervalMs !== undefined
        ? { flushIntervalMs: this.options.flushIntervalMs }
        : {}),
      ...(this.options.maxBatchBytes !== undefined
        ? { maxBatchBytes: this.options.maxBatchBytes }
        : {}),
      ...(this.options.fileSystem
        ? { fileSystem: this.options.fileSystem }
        : {}),
      commitObserver: this.notifyCommitted,
    };
  }

  // 【補足】各チャネルから呼ばれるコミット通知を、登録済みの全 observer に配信する。
  // アロー関数のプロパティにしているのは、channelOptions で関数として渡しても this が束縛されたままになるため
  // （通常のメソッドを渡すと this が失われる。JS 特有の注意点）。失敗は AggregateError にまとめて投げる。
  private readonly notifyCommitted: TranscriptCommitObserver = async (
    filePath,
    entries,
  ) => {
    if (this.commitObservers.size === 0) {
      return;
    }
    const results = await Promise.allSettled(
      [...this.commitObservers].map((observer) => observer(filePath, entries)),
    );
    const failures: unknown[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        failures.push(result.reason as unknown);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Transcript commit observer failed');
    }
  };

  /** Resolves a transcript path without acquiring or creating a write channel. （書き込みチャネルの取得・作成をせずに、トランスクリプトのパスを正規化する。） */
  canonicalizePath(filePath: string): Promise<string> {
    this.assertOpen();
    return canonicalizeTranscriptPath(filePath, this.options.fileSystem);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('WriterCoordinator is closed');
    }
  }
}

// 【補足】AppendChannelLease の実装。各操作はチャネルへ委譲するだけだが、release 済みかを毎回チェックする。
class ManagedAppendChannelLease implements AppendChannelLease {
  readonly filePath: string;
  private released = false;

  constructor(
    private readonly coordinator: WriterCoordinator,
    filePath: string,
    private readonly channel: AppendChannel,
  ) {
    this.filePath = filePath;
  }

  append(entries: readonly Entry[]): Promise<void> {
    this.assertActive();
    return this.channel.append(entries);
  }

  barrier(): Promise<void> {
    this.assertActive();
    return this.channel.barrier();
  }

  flush(): Promise<void> {
    return this.barrier();
  }

  withExclusiveRead<T>(callback: () => Promise<T>): Promise<T> {
    this.assertActive();
    return this.channel.withExclusiveRead(callback);
  }

  readTail(maxBytes?: number): Promise<Buffer> {
    this.assertActive();
    return this.channel.readTail(maxBytes);
  }

  readAll(): Promise<Buffer> {
    this.assertActive();
    return this.channel.readAll();
  }

  // 【補足】解放前に保留中の書き込みを待つ（barrier）。barrier が失敗した = チャネルが壊れている
  // ので failed=true（discard）としてコーディネーターに伝え、次回 acquire で新しいチャネルを作らせる。
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    let failed = true;
    try {
      await this.channel.barrier();
      failed = false;
    } finally {
      this.coordinator.release(this.filePath, this.channel, failed);
    }
  }

  private assertActive(): void {
    if (this.released) {
      throw new Error('AppendChannelLease is released');
    }
  }
}
