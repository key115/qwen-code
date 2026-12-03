/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript ファイルへの書き込みチャネル（AppendChannel）を
// 正規化パスごとに 1 つだけ保持し、利用者へ参照カウント付きのリースとして貸し出す管理役。
// 生成元: domain/impl/writer/default-session-transcript-store.ts（オプションで差し替え可）。
// 同じファイルを複数の writer が同時に開いても、追記はすべて 1 つのチャネルで直列化されるので
// 行が混ざったり順序が入れ替わったりしない。
// services/transcript/append-coordinator.ts の旧実装と同じ挙動の移植版。
import type { TranscriptCommitObserver } from './commit-observer.js';
import type { TranscriptEntry } from '../entry/transcript-entry.js';
import { AppendChannel } from './append-channel.js';
import type { AppendChannelOptions } from './append-channel-options.js';
import type { AppendChannelLease } from './append-channel-lease.js';
import { ManagedAppendChannelLease } from './managed-append-channel-lease.js';
import type { WriterCoordinatorOptions } from './writer-coordinator-options.js';
import { canonicalizeTranscriptPath } from '../path/transcript-path-canonicalizer.js';

// 【補足】パスごとの管理情報。leases は現在貸し出し中のリース数（参照カウント）。
interface ChannelState {
  readonly channel: AppendChannel;
  leases: number;
}

/**
 * Process-scoped coordinator that owns one append order domain per path.
 *
 * It keeps exactly one
 * {@link AppendChannel} per canonical transcript path and hands out reference-
 * counted leases. When a lease releases with a failure the channel is evicted
 * so the next acquire builds a fresh ordering domain.
 *
 * 日本語
 * パスごとに 1 つの追記順序ドメイン（append order domain）を所有する、プロセス単位のコーディネーター。
 *
 * 正規化済み transcript パスごとに {@link AppendChannel} をちょうど 1 つ保持し、
 * 参照カウント付きのリースを貸し出す。リースが失敗付きで解放されるとチャネルを破棄（evict）し、
 * 次の acquire で新しい順序ドメインが作られるようにする。
 */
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

  // 【補足】コミット通知の購読を追加する。戻り値は購読解除用の関数（呼ぶと Set から削除される）。
  // Java の「リスナー登録 → 解除用ハンドルを返す」パターンを関数で表現したもの。
  addCommitObserver(observer: TranscriptCommitObserver): () => void {
    this.assertOpen();
    this.commitObservers.add(observer);
    return () => {
      this.commitObservers.delete(observer);
    };
  }

  // 【補足】パスを正規化し、そのパスのチャネルを（無ければ作って）リースとして貸し出す。
  // await の間に close() される可能性があるので、正規化の後でもう一度 assertOpen() している。
  async acquire(filePath: string): Promise<AppendChannelLease> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    this.assertOpen();
    const state = this.ensureChannelState(canonicalPath);
    state.leases++;
    return new ManagedAppendChannelLease(this, canonicalPath, state.channel);
  }

  // 【補足】指定パスに既存チャネルがあれば、その未書き込み分の完了を待つ（無ければ何もしない）。
  async barrier(filePath: string): Promise<void> {
    const canonicalPath = await this.canonicalizePath(filePath);
    await this.channels.get(canonicalPath)?.channel.barrier();
  }

  // 【補足】チャネルを経由せずに書かれたエントリを、コミット済みとして購読者へ通知する。
  // 【推測】ファイル全体の書き換えなど AppendChannel 以外で永続化した内容を購読者に反映させるための口。
  // こちらはチャネル内の通知と違い、購読者の失敗が AggregateError として呼び出し元に伝わる。
  async publishCommittedEntries(
    filePath: string,
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    await this.notifyCommitted(canonicalPath, entries);
  }

  // 【補足】チャネル経由でファイルを削除し（受け付け済み追記を書き出してから削除）、チャネルを Map から外す。
  async deleteFile(filePath: string): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    const state = this.ensureChannelState(canonicalPath);
    await state.channel.deleteFile();
    this.channels.delete(canonicalPath);
  }

  // 【補足】ファイルを排他的に新規作成し、初期エントリを書き込む（AppendChannel.createExclusive を参照）。
  async createFileExclusive(
    filePath: string,
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    this.assertOpen();
    const canonicalPath = await this.canonicalizePath(filePath);
    const state = this.ensureChannelState(canonicalPath);
    await state.channel.createExclusive(entries);
  }

  // 【補足】全チャネルの未書き込み分を並行に書き出す。DefaultSessionTranscriptStore.flush() から呼ばれる。
  async flushAll(): Promise<void> {
    await Promise.all(
      [...this.channels.values()].map((state) => state.channel.flush()),
    );
  }

  // 【補足】全チャネルを閉じる。Promise.allSettled で 1 つが失敗しても他のチャネルは最後まで閉じ、
  // その後に最初の失敗を投げる（Promise.all だと最初の失敗で待つのをやめてしまう）。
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
   *
   * 日本語
   * リースを 1 つ返却する。`discard` が true ならチャネルを破棄し、次の `acquire()` で新しいチャネルが
   * 作られるようにする。チャネルが失敗して恒久的に使用不能（poisoned）になったときに使う。
   *
   * 【補足】ManagedAppendChannelLease.release() から呼ばれる。既に別のチャネルに置き換わっている
   * （state.channel !== channel）場合は古いリースの返却なので無視する。破棄は「残りリースが 0」の
   * ときだけ行うため、他の利用者が使用中のチャネルは即座には消えない。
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

  // 【補足】パスに対応するチャネルを取得し、無ければ新規作成して登録する（get-or-create）。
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

  // 【補足】コーディネーターの設定から AppendChannel 用オプションを組み立てる。
  // 未指定（undefined）の項目は含めず、チャネル側の既定値が使われるようにしている。
  // commitObserver には常に notifyCommitted を渡し、全チャネルのコミットをここで一括配信する。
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

  // 【補足】登録済みの全購読者へ並行に通知し、失敗があれば AggregateError（複数例外の束）で投げる。
  // メソッドではなくアロー関数のフィールドにしているのは、channelOptions() でコールバックとして
  // 渡したときにも `this` がこのインスタンスに束縛されたままになるため（JavaScript 特有の this 問題対策）。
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

  /** Resolves a transcript path without acquiring or creating a write channel. （書き込みチャネルを取得・作成せずに transcript パスを正規化する。） */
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
