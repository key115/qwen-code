/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WriterCoordinator,
  type WriterCoordinatorOptions,
} from './append-coordinator.js';
import type {
  TranscriptCommitEntry,
  TranscriptCommitObserver,
} from './append-channel.js';
import type { Entry } from '../../protocol/transcript/entry.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  SessionTranscriptWriter,
  type RelocateSessionTranscriptOptions,
  type SessionWriterMetadataSnapshot,
  type SessionTranscriptWriterOptions,
} from './session-writer.js';
import * as fs from 'node:fs/promises';
import { matchesTranscriptSnapshot } from './snapshot.js';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import { isNodeError } from '../../utils/errors.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
  type ResumeTranscriptResult,
  type TranscriptResumeReadState,
} from './repository.js';
import {
  beginResumeRead,
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';
import { TranscriptWriterHandle } from './writer-handle.js';

// 【補足】このファイルの役割: トランスクリプト（会話履歴 JSONL）の書き込み側を束ねる「ストア」。
// プロセス全体で 1 つ（packages/harness/core/src/config/config.ts で生成）作られ、次を管理する:
// - セッションごとの SessionTranscriptWriter（session-writer.ts）を「セッション ID + 正規化パス」単位で共有し、
//   参照カウントで寿命を管理する（acquireSessionWriter / releaseWriter）
// - 同一ファイルへの書き込み順序を WriterCoordinator（append-coordinator.ts）で直列化する
// - 既存セッション再開時は、resume-reader / repository.ts でファイルを読んで Writer の状態を復元（hydrate）する
// - ファイルの移動（relocate）、削除、fork 用ファイルの作成
// 利用側には TranscriptWriterHandle（writer-handle.ts）を返し、ハンドル経由で解放させる。

// 【補足】Writer を復元するための状態: 既存メッセージ UUID 一覧と、メインチェーンの親（次に書くメッセージの parentUuid）。
// `extends` でメタデータ（タイトル等）のスナップショット型を継承している。
export interface SessionWriterStateSnapshot
  extends SessionWriterMetadataSnapshot {
  readonly messageUuids: readonly string[];
  readonly mainParentUuid?: string | null;
}

// 【補足】Writer 状態の読み込み元を差し替えるための注入口（主にテスト用。下の constructor のコメント参照）。
export interface SessionWriterStateSource {
  loadSessionWriterState(
    filePath: string,
    sessionId: string,
  ): Promise<SessionWriterStateSnapshot>;
}

export interface TranscriptStoreOptions {
  readonly stateSource?: SessionWriterStateSource;
  readonly repository?: TranscriptRepository;
  readonly coordinator?: WriterCoordinator;
  readonly coordinatorOptions?: WriterCoordinatorOptions;
}

// 【補足】Writer 取得時のオプション。`Omit<T, 'channel'>` は T から channel プロパティを除いた型
// （channel はストアが用意するので呼び出し側は渡さない）。
export interface AcquireSessionWriterOptions
  extends Omit<SessionTranscriptWriterOptions, 'channel'> {
  filePath: string;
  initialWorkspaceDirectories?: readonly string[];
  /** 显式磁盘冷恢复身份；种子缺失或绑定失效时也不能共享已有 Writer。 （ディスクからの「コールド再開」であることを明示する識別子。事前に読んだ状態（種）が無い・紐付けが無効になった場合でも、既存の Writer を共有してはならない。） */
  coldResume?: { readonly attempt: ResumeReadAttempt };
  /** 仅用于恢复同一 Session 的同一文件；刷新先异步准备，再同步提交。 （同じセッションの同じファイルを再開するときだけ使う。再読み込み（refresh）は、まず非同期で準備し、その後に同期的に確定（commit）する。） */
  // 【補足】state は事前に読んだ resume 結果。onRefresh は、Writer 取得までの間にファイルが変わっていて読み直した場合に
  // 呼ばれ、新しい内容を UI 等に反映する「確定関数」を返す。確定関数は排他区間内で await なしに実行される。
  // finishOnAccept=true なら Writer 取得成功時に attempt.finish() する。
  resume?: {
    readonly state: TranscriptResumeReadState;
    readonly finishOnAccept?: boolean;
    readonly onRefresh: (
      session: ResumeTranscriptResult,
      state: TranscriptResumeReadState,
    ) => (() => void) | Promise<() => void>;
  };
}

export interface AcquireExistingSessionWriterOptions {
  filePath: string;
  sessionId: string;
}

export interface ManagedSessionWriterState {
  key: string;
  readonly writer: SessionTranscriptWriter;
  filePath: string;
  retain(): boolean;
  release(): Promise<boolean>;
  forceClose(): Promise<void>;
}

// 【補足】共有される Writer 1 つ分の状態。参照カウント（references）とライフサイクル（open → closing → closed）を持つ。
// - retain(): open のときだけ参照を 1 増やして true。閉じかけ/閉じた後は false（呼び出し側が取り直す）
// - release(): 参照を 1 減らし、0 になったら Writer を閉じて true を返す
// - forceClose(): 参照数に関係なく閉じる。閉じている最中なら同じ Promise を返す（多重 close 防止）
// key / filePath は relocate（ファイル移動）時に書き換わるので readonly ではない。
class SessionWriterState implements ManagedSessionWriterState {
  references = 0;
  lifecycle: 'open' | 'closing' | 'closed' = 'open';
  closePromise: Promise<void> | undefined;

  constructor(
    public key: string,
    public filePath: string,
    readonly writer: SessionTranscriptWriter,
  ) {}

  retain(): boolean {
    if (this.lifecycle !== 'open') {
      return false;
    }
    this.references++;
    return true;
  }

  async release(): Promise<boolean> {
    if (this.references > 0) {
      this.references--;
    }
    if (this.references > 0 || this.lifecycle !== 'open') {
      return false;
    }
    await this.forceClose();
    return true;
  }

  async forceClose(): Promise<void> {
    if (this.lifecycle === 'closed') {
      return;
    }
    if (this.lifecycle === 'closing') {
      return this.closePromise;
    }
    this.lifecycle = 'closing';
    this.closePromise = this.writer.close().finally(() => {
      this.lifecycle = 'closed';
    });
    return this.closePromise;
  }
}

/** Process-scoped composition root for transcript writer state and file order. （トランスクリプトの Writer 状態とファイルへの書き込み順序をまとめる、プロセス単位の組み立て起点（composition root）。） */
// 【補足】states は key（セッション ID + "\0" + 正規化パス）→ Writer 状態の Promise。
// Promise を入れておくのは、Writer の生成（ファイル読み込みを伴い時間がかかる）中に同じキーで
// 別の取得要求が来ても、同じ生成結果を待たせて Writer が 2 つできないようにするため。
// 生成された主な場所: packages/harness/core/src/config/config.ts、
// packages/harness/cli/src/headless/headlessSession.ts など。
export class TranscriptStore {
  private readonly stateSource: SessionWriterStateSource | undefined;
  private readonly coordinator: WriterCoordinator;
  private readonly transcriptRepository: TranscriptRepository;
  private readonly states = new Map<
    string,
    Promise<ManagedSessionWriterState>
  >();
  private closed = false;

  constructor(options: TranscriptStoreOptions = {}) {
    this.coordinator =
      options.coordinator ?? new WriterCoordinator(options.coordinatorOptions);
    this.transcriptRepository =
      options.repository ??
      new TranscriptRepository({
        beforeStrongRead: (filePath) => this.coordinator.barrier(filePath),
      });
    // 注入缝仅保留给普通 Writer；生产缺省状态读取统一走有界恢复入口。
    // 差し替え口（stateSource）は通常の Writer 向けにだけ残している。本番の既定の状態読み込みは、
    // すべて予算付きの resume 読み取り入口（repository.readForResume）を通す。
    // 【補足】beforeStrongRead に barrier を渡すことで、リポジトリが「確実な読み取り」をする前に、
    // そのファイルへの書き込み待ちを全部フラッシュさせる。
    this.stateSource = options.stateSource;
  }

  repository(): TranscriptRepository {
    return this.transcriptRepository;
  }

  addCommitObserver(observer: TranscriptCommitObserver): () => void {
    this.assertOpen();
    return this.coordinator.addCommitObserver(observer);
  }

  // 【補足】ディスクに確定（commit）済みのエントリを、登録済みの監視者（observer）に通知する。
  // 監視者側の失敗は書き込み自体の失敗ではないので、警告ログだけ出して握りつぶす。
  async publishCommittedEntries(
    filePath: string,
    entries: readonly TranscriptCommitEntry[],
  ): Promise<void> {
    this.assertOpen();
    try {
      await this.coordinator.publishCommittedEntries(filePath, entries);
    } catch (error) {
      runLogger.warn(
        `[Transcript] post-commit observer failed for ${filePath}`,
        error,
      );
    }
  }

  // 【補足】セッション用 Writer を取得する中心メソッド。手順:
  // 1. coldResume と resume で別々の attempt が渡されていたら矛盾なので 'unsafe'
  // 2. coordinator.acquire() でファイル単位の書き込みチャネルを確保（パスはここで正規化される）
  // 3. 同じキーの Writer が既にあれば共有（チャネルは返却）。ただし再開（coldResume）中なら
  //    既存 Writer とは状態が食い違う恐れがあるので 'conflict'
  // 4. 無ければ createState() で生成し、Promise を states に登録。失敗したら自動で登録を消す
  // 5. retain() に失敗（閉じかけ）した場合は、閉じ終わるのを待ってから取り直す（再帰）
  // 6. TranscriptWriterHandle に包んで返す
  async acquireSessionWriter(
    options: AcquireSessionWriterOptions,
  ): Promise<TranscriptWriterHandle> {
    this.assertOpen();
    const attempt =
      options.coldResume?.attempt ?? options.resume?.state.attempt;
    const coldResume = options.coldResume !== undefined || options.resume?.state.attempt !== undefined;
    attempt?.check();
    if (
      options.coldResume &&
      options.resume?.state.attempt &&
      options.resume.state.attempt !== options.coldResume.attempt
    ) {
      throw new ResumeReadError('unsafe');
    }
    const channel = await this.coordinator.acquire(options.filePath);
    const key = makeWriterStateKey(options.sessionId, channel.filePath);
    let statePromise: Promise<ManagedSessionWriterState>;
    try {
      this.assertOpen();
      attempt?.check();
      const existing = this.states.get(key);
      if (existing) {
        if (coldResume) throw new ResumeReadError('conflict');
        statePromise = existing;
        await channel.release();
      } else {
        // 检查与登记间不 await，自己创建的 promise 不进入共享冲突分支。
        // 存在チェックから登録までの間に await を挟まないので、自分で作った Promise が
        // 「既存を共有する（衝突）」分岐に入ることはない。
        // 【補足】JS はシングルスレッドで、await しない限り他の処理に割り込まれないため、get → set がアトミックになる。
        statePromise = this.createState(
          key,
          channel.filePath,
          channel,
          options,
        );
        this.states.set(key, statePromise);
        void statePromise.catch(() => {
          if (this.states.get(key) === statePromise) {
            this.states.delete(key);
          }
        });
      }
    } catch (error) {
      await channel.release().catch(() => undefined);
      throw error;
    }

    const state = await statePromise;
    if (!state.retain()) {
      // 冷恢复只能获取一次，不能递归等待自己的状态或改动他人的关闭流程。
      // コールド再開は 1 回しか取得できない。自分の状態を再帰的に待ったり、他者の close 処理に手を出したりしてはいけない。
      if (coldResume) throw new ResumeReadError('conflict');
      await state.forceClose();
      if (this.states.get(key) === statePromise) {
        this.states.delete(key);
      }
      return this.acquireSessionWriter(options);
    }
    if (options.resume?.finishOnAccept) attempt?.finish();
    return new TranscriptWriterHandle(this, state);
  }

  /**
   * Retains a writer that is already active without loading transcript state.
   *
   * Active-session operations use this path when a second open of the same
   * transcript is unsafe or would omit pending in-memory entries.
   *
   * 日本語
   * 既に動いている Writer を、トランスクリプトの状態を読み込まずに保持（retain）する。
   * 動作中セッションに対する操作は、同じトランスクリプトを 2 回開くと危険な場合や、
   * メモリ上にある未書き込みのエントリが抜け落ちてしまう場合に、この経路を使う。
   * 【補足】該当 Writer が無い・閉じかけなら undefined を返す（新規には作らない）。
   */
  async acquireExistingSessionWriter(
    options: AcquireExistingSessionWriterOptions,
  ): Promise<TranscriptWriterHandle | undefined> {
    this.assertOpen();
    const canonicalPath = await this.coordinator.canonicalizePath(
      options.filePath,
    );
    const key = makeWriterStateKey(options.sessionId, canonicalPath);

    const statePromise = this.states.get(key);
    if (!statePromise) {
      return undefined;
    }

    const state = await statePromise;
    if (this.states.get(key) !== statePromise || !state.retain()) {
      return undefined;
    }
    return new TranscriptWriterHandle(this, state);
  }

  acquireSubagentWriter(
    options: AcquireSessionWriterOptions,
  ): Promise<TranscriptWriterHandle> {
    return this.acquireSessionWriter(options);
  }

  async releaseWriter(state: ManagedSessionWriterState): Promise<void> {
    // A throwing release still leaves the writer closed, so evict either way.
    // release が例外を投げても Writer は閉じた状態になるので、どちらの場合も states から外す。
    // 【補足】参照がまだ残っていて閉じなかった場合（closed=false）だけは登録を残す。
    let closed = true;
    try {
      closed = await state.release();
    } finally {
      if (closed) {
        await this.deleteStateIfCurrent(state);
      }
    }
  }

  // 【補足】Writer のトランスクリプトファイルを別パスへ移動する（例: worktree へ移ったセッション）。
  // 手順:
  // 1. 移動先パスを正規化し、移動先キーで別の Writer が動いていればエラー
  // 2. 移動先キーに「予約」Promise を登録し、並行する acquire が移動先に別 Writer を作れないようにする
  // 3. writer.relocate() に、移動先チャネル確保 + ファイル移動（moveTranscriptFileExclusive）を行うコールバックを渡す
  // 4. 成功したら commitRelocatedState() で states のキーを付け替え、予約を実体で resolve する
  // 5. 失敗時、物理移動だけ成功していたらキーは付け替えてからエラーを投げる。移動前の失敗なら予約を取り消す
  async relocateWriter(
    state: ManagedSessionWriterState,
    options: RelocateSessionTranscriptOptions,
  ): Promise<void> {
    this.assertOpen();
    const targetFilePath = await this.coordinator.canonicalizePath(
      options.filePath,
    );
    const targetKey = makeWriterStateKey(
      state.writer.getSessionId(),
      targetFilePath,
    );
    const existingTarget = this.states.get(targetKey);
    if (existingTarget && targetKey !== state.key) {
      throw new Error(
        `Cannot relocate transcript: target writer is already active at ${targetFilePath}`,
      );
    }

    const sourceKey = state.key;
    let resolveTargetReservation:
      | ((value: ManagedSessionWriterState) => void)
      | undefined;
    let rejectTargetReservation: ((reason: unknown) => void) | undefined;
    let targetReservation: Promise<ManagedSessionWriterState> | undefined;
    if (sourceKey !== targetKey) {
      targetReservation = new Promise<ManagedSessionWriterState>(
        (resolve, reject) => {
          resolveTargetReservation = resolve;
          rejectTargetReservation = reject;
        },
      );
      // Reserve the target key before touching the filesystem so a concurrent
      // acquire cannot construct a second writer for the destination bucket.
      // ファイルシステムに触る前に移動先キーを予約しておき、並行する acquire が移動先に
      // 2 つ目の Writer を作れないようにする。
      this.states.set(targetKey, targetReservation);
      void targetReservation.catch(() => undefined);
    }

    try {
      await state.writer.relocate(
        { ...options, filePath: targetFilePath },
        async (sourceFilePath, preparedTargetPath, sourceFileMayBeMissing) => {
          const targetChannel =
            await this.coordinator.acquire(preparedTargetPath);
          try {
            await moveTranscriptFileExclusive(
              sourceFilePath,
              preparedTargetPath,
              sourceFileMayBeMissing,
            );
            return targetChannel;
          } catch (error) {
            await targetChannel.release().catch(() => undefined);
            throw error;
          }
        },
      );
    } catch (error) {
      // The physical move and the context markers are two separate I/O
      // stages. If the move succeeded but appending `relocated` or
      // `worktree-state` failed, the writer has already switched channels.
      // Keep the store keyed to the writer's real path so a later acquire
      // cannot create a second independent writer for the same JSONL.
      // 物理的なファイル移動と、文脈マーカー（relocated 等）の追記は別々の I/O 段階。移動は成功したのに
      // `relocated` や `worktree-state` の追記が失敗した場合、Writer は既にチャネルを切り替えている。
      // ストアのキーを Writer の実際のパスに合わせておき、後の acquire が同じ JSONL に対して
      // 独立した 2 つ目の Writer を作れないようにする。
      if (
        sourceKey !== targetKey &&
        state.writer.getSessionFilePath() === targetFilePath
      ) {
        await this.commitRelocatedState(
          state,
          sourceKey,
          targetKey,
          targetFilePath,
          targetReservation,
          resolveTargetReservation,
        );
        throw error;
      }
      if (
        targetReservation &&
        this.states.get(targetKey) === targetReservation
      ) {
        this.states.delete(targetKey);
      }
      rejectTargetReservation?.(error);
      throw error;
    }

    if (sourceKey !== targetKey) {
      await this.commitRelocatedState(
        state,
        sourceKey,
        targetKey,
        targetFilePath,
        targetReservation,
        resolveTargetReservation,
      );
    }
  }

  // 【補足】移動元キーの登録を（それがこの state なら）消し、state の key / filePath を移動先に書き換え、
  // 移動先キーに state を登録する（予約が生きていれば予約 Promise を resolve、無ければ新規登録）。
  private async commitRelocatedState(
    state: ManagedSessionWriterState,
    sourceKey: string,
    targetKey: string,
    targetFilePath: string,
    targetReservation: Promise<ManagedSessionWriterState> | undefined,
    resolveTargetReservation:
      | ((value: ManagedSessionWriterState) => void)
      | undefined,
  ): Promise<void> {
    const sourceState = this.states.get(sourceKey);
    if (sourceState && (await sourceState.catch(() => undefined)) === state) {
      this.states.delete(sourceKey);
    }
    state.key = targetKey;
    state.filePath = targetFilePath;
    if (
      targetReservation &&
      this.states.get(targetKey) === targetReservation
    ) {
      resolveTargetReservation?.(state);
    } else {
      this.states.set(targetKey, Promise.resolve(state));
    }
  }

  private async deleteStateIfCurrent(
    state: ManagedSessionWriterState,
  ): Promise<void> {
    const current = this.states.get(state.key);
    // Swallow a rejected state promise: it is already self-evicting via the
    // catch installed in acquireSessionWriter, and rethrowing here would mask
    // whichever error brought us into release.
    // reject された状態 Promise はここで握りつぶす。acquireSessionWriter で付けた catch により既に自分で
    // 登録解除されるし、ここで投げ直すと、release に至った本来のエラーを覆い隠してしまうため。
    if (current && (await current.catch(() => undefined)) === state) {
      this.states.delete(state.key);
    }
  }

  // 【補足】トランスクリプトを削除する。チャネルを一度確保してパスを正規化 → そのファイルを使っている
  // すべての Writer を強制クローズして登録解除 → coordinator 経由でファイルを削除。
  // 注意: Promise.all は states の値（Promise）を待つので、生成に失敗した Promise があると reject される。
  async deleteTranscript(filePath: string): Promise<void> {
    this.assertOpen();
    const probe = await this.coordinator.acquire(filePath);
    const canonicalPath = probe.filePath;
    await probe.release();
    const matchingStates = await Promise.all(
      [...this.states.values()].map((state) => state),
    );
    await Promise.all(
      matchingStates
        .filter((state) => state.filePath === canonicalPath)
        .map((state) => state.forceClose()),
    );
    for (const state of matchingStates) {
      if (state.filePath === canonicalPath) {
        this.states.delete(state.key);
      }
    }
    await this.coordinator.deleteFile(canonicalPath);
  }

  createForkTranscript(
    filePath: string,
    entries: readonly Entry[],
  ): Promise<void> {
    this.assertOpen();
    return this.coordinator.createFileExclusive(filePath, entries);
  }

  flushAll(): Promise<void> {
    this.assertOpen();
    return this.coordinator.flushAll();
  }

  // 【補足】ストア全体を閉じる（プロセス終了時など）。Promise.allSettled で、一部の Writer の close に失敗しても
  // 残りを必ず閉じ切り、最後に最初の失敗理由だけを投げる。
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const states = await Promise.allSettled([...this.states.values()]);
    const initializedStates = states.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const writerResults = await Promise.allSettled(
      initializedStates.map((state) => state.forceClose()),
    );
    this.states.clear();
    const coordinatorResult = await Promise.allSettled([
      this.coordinator.close(),
    ]);
    const rejected = [...writerResults, ...coordinatorResult].find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) {
      throw rejected.reason;
    }
  }

  // 【補足】Writer を生成して SessionWriterState に包む。hydrate は「読み込んだ状態から Writer を組み立てる」関数で、
  // 既存メッセージ UUID・メインチェーンの親・メタデータ・作業ディレクトリを Writer に流し込む。
  // `Awaited<ReturnType<WriterCoordinator['acquire']>>` は「acquire() が返す Promise の中身の型」を取り出す型演算。
  private async createState(
    key: string,
    canonicalPath: string,
    channel: Awaited<ReturnType<WriterCoordinator['acquire']>>,
    options: AcquireSessionWriterOptions,
  ): Promise<SessionWriterState> {
    const borrowedAttempt =
      options.coldResume?.attempt ?? options.resume?.state.attempt;
    const hydrate = (snapshot: SessionWriterStateSnapshot) => {
      const writer = new SessionTranscriptWriter({
        channel,
        sessionId: options.sessionId,
        cwd: options.cwd,
        entrypoint: options.entrypoint,
        ...(options.userType ? { userType: options.userType } : {}),
        ...(options.version ? { version: options.version } : {}),
        ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
      });
      // 已存在但尚无消息的 JSONL 也已物化；显式 null parent 表示空的持久化链。
      // 存在するがまだメッセージの無い JSONL も、既にファイルとして実体化している。
      // 親が明示的に null なのは「保存済みの空のチェーン」を意味する（undefined＝情報なし、とは区別する）。
      if (
        snapshot.messageUuids.length > 0 ||
        snapshot.mainParentUuid !== undefined
      ) {
        writer.initializeExistingTranscript(
          snapshot.messageUuids,
          snapshot.mainParentUuid,
        );
      }
      writer.hydrateSessionMetadata(snapshot);
      if (options.initialWorkspaceDirectories) {
        writer.primeWorkspaceDirectories(options.initialWorkspaceDirectories);
      }
      return writer;
    };
    try {
      const writer = await this.loadWriterState(
        canonicalPath,
        channel,
        options,
        borrowedAttempt,
        hydrate,
      );
      return new SessionWriterState(key, canonicalPath, writer);
    } catch (error) {
      // 仅释放本次 channel，清理失败不能盖掉恢复失败的稳定原因。
      // 今回確保したチャネルだけを解放する。後片付けの失敗で、復元失敗の本来の（安定した）理由を上書きしてはいけない。
      await channel.release().catch(() => undefined);
      throw error;
    }
  }

  // 【補足】Writer の初期状態を決めて hydrate する。経路は 4 つ:
  // A. 事前に読んだ resume 状態があり（validResume）、ファイルがまだその時点のままなら、そのまま採用
  // B. テスト用の stateSource が注入されていれば、それを使う（再開系では使わない）
  // C. 再開でない新規 Writer で、ファイルがまだ存在しなければ空の Writer
  // D. それ以外はファイルを readForResume() で読み直し、排他区間内でスナップショットを再確認して採用。
  //    読み直し中にまたファイルが変わったら retrySnapshot() で再試行（全体で 1 回まで）
  // accept() は channel.withExclusiveRead() 内（書き込みと排他）で、スナップショット一致を確認してから
  // await を挟まずに hydrate + commit するので、確認と採用の間に書き込みが割り込むことはない。
  private async loadWriterState(
    filePath: string,
    channel: Awaited<ReturnType<WriterCoordinator['acquire']>>,
    options: AcquireSessionWriterOptions,
    borrowedAttempt: ResumeReadAttempt | undefined,
    hydrate: (snapshot: SessionWriterStateSnapshot) => SessionTranscriptWriter,
  ): Promise<SessionTranscriptWriter> {
    const resume = options.resume;
    const validResume =
      resume &&
      resume.state.sessionId === options.sessionId &&
      (await this.coordinator.canonicalizePath(resume.state.filePath)) ===
        filePath
        ? resume
        : undefined;
    const accept = (
      state: TranscriptResumeReadState | undefined,
      attempt: ResumeReadAttempt | undefined,
      commit?: () => void,
    ) =>
      channel.withExclusiveRead(async () => {
        attempt?.check();
        if (!(await matchesTranscriptSnapshot(filePath, state?.snapshot))) {
          return undefined;
        }
        this.assertOpen();
        attempt?.check();
        // 最终校验后没有 await：Writer hydration 与已接线数据同步接管。
        // 最後の検証の後には await が無い。Writer の hydrate と、既に結び付けたデータの引き継ぎを同期的に行う。
        const writer = hydrate(state?.writerState ?? { messageUuids: [] });
        attempt?.check();
        commit?.();
        return writer;
      });

    if (validResume && validResume.state.snapshot.inode !== 0) {
      const writer = borrowedAttempt
        ? await borrowedAttempt.run(() =>
            accept(validResume.state, borrowedAttempt),
          )
        : await accept(validResume.state, undefined);
      if (writer) return writer;
    } else if (
      !validResume &&
      this.stateSource &&
      !options.coldResume &&
      !borrowedAttempt
    ) {
      // 兼容普通 Writer 的测试注入；冷恢复/携带 attempt 的状态不能走此旁路。
      // 通常の Writer 向けのテスト注入との互換用。コールド再開や attempt 付きの状態はこの抜け道を通ってはいけない。
      const snapshot = await this.stateSource.loadSessionWriterState(
        filePath,
        options.sessionId,
      );
      return channel.withExclusiveRead(async () => {
        this.assertOpen();
        return hydrate(snapshot);
      });
    }

    if (!validResume && !options.coldResume && !borrowedAttempt) {
      const emptyWriter = await accept(undefined, undefined);
      if (emptyWriter) return emptyWriter;
    }
    const attempt = borrowedAttempt ?? await beginResumeRead();
    try {
    return await attempt.run(async () => {
      if (validResume) attempt.retrySnapshot();
      // 读取和接管共用重读额度，不能在每一层各重试一次。
      // 読み取りと引き継ぎは読み直しの回数枠を共有する。各層でそれぞれ 1 回ずつ再試行してはいけない。
      // 【補足】validResume がある場合は冒頭で retrySnapshot() を消費済み（事前読み取りが古くなったため）なので 1 回だけ読む。
      const maxReads = validResume ? 1 : 2;
      for (let read = 0; read < maxReads; read++) {
        attempt.check();
        const fresh = await this.transcriptRepository.readForResume(filePath, {
          sessionId: options.sessionId,
          attempt,
          consistency: 'flush-pending',
          resumeSessionAt: validResume?.state.resumeSessionAt,
          resumeDropsTurn: validResume?.state.resumeDropsTurn,
        });
        // 仅首次无种子读取允许不存在的新会话，失效后的缺失不能伪装为空 Writer。
        // ファイルが存在しない新規セッションを許すのは、事前状態なしの初回読み取りだけ。
        // 一度無効になった後にファイルが消えていた場合を、空の Writer に見せかけてはいけない。
        if (!fresh && (options.coldResume || validResume || read > 0)) {
          throw new ResumeReadError('snapshot');
        }
        const state = fresh ? createBoundedResumeReadState(fresh) : undefined;
        // legacy/workspace 查询及所有异步回调均留在追加域外，不先修改 messages。
        // 旧形式やワークスペースの問い合わせ、すべての非同期コールバックは追記の排他区間の外で行い、
        // 先に messages を書き換えることはしない。
        // 【補足】onRefresh は準備だけ行い「確定関数」を返す。実際の反映は accept() の排他区間内で commit() として行う。
        const commit =
          fresh && validResume
            ? await validResume.onRefresh(fresh, state!)
            : undefined;
        attempt.check();
        const writer = await accept(state, attempt, commit);
        if (writer) return writer;
        attempt.retrySnapshot();
      }
      throw new ResumeReadError('snapshot');
    });
    } finally {
      if (!borrowedAttempt) attempt.finish();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('TranscriptStore is closed');
    }
  }
}

// 【補足】states のキー。NUL 文字（\0）はパスにもセッション ID にも現れないので、安全な区切り文字として使える。
function makeWriterStateKey(sessionId: string, canonicalPath: string): string {
  return `${sessionId}\0${canonicalPath}`;
}

/** Moves one transcript without ever replacing an existing target session. （トランスクリプトを 1 つ移動する。移動先に既存のセッションがあっても決して上書きしない。） */
// 【補足】rename ではなく「ハードリンク作成 → 元を削除」で移動する。fs.link は移動先が既にあると EEXIST で失敗するので、
// 他セッションのファイルを誤って上書きしない。分岐:
// 1. EEXIST で、移動元と移動先が同じ inode（前回のプロセスがリンク後に落ちた）なら、元を消して完了
// 2. 移動元が無くてもよい場合（sourceFileMayBeMissing）で ENOENT なら、移動先に空ファイルを排他作成（'wx'）
// 3. EXDEV（別ファイルシステム間でリンク不可）なら COPYFILE_EXCL で排他コピー
// 4. それ以外のエラーは投げる
// 最後に元ファイルを削除。削除に失敗したら移動先を消して元に戻し、エラーを投げる。
async function moveTranscriptFileExclusive(
  sourceFilePath: string,
  targetFilePath: string,
  sourceFileMayBeMissing: boolean,
): Promise<void> {
  if (sourceFilePath === targetFilePath) {
    return;
  }
  await fs.mkdir(path.dirname(targetFilePath), {
    recursive: true,
    mode: 0o700,
  });

  try {
    await fs.link(sourceFilePath, targetFilePath);
  } catch (error) {
    if (isNodeError(error) && error.code === 'EEXIST') {
      const [sourceStat, targetStat] = await Promise.all([
        fs.stat(sourceFilePath),
        fs.stat(targetFilePath),
      ]);
      if (
        Number.isSafeInteger(sourceStat.ino) &&
        sourceStat.ino > 0 &&
        sourceStat.dev === targetStat.dev &&
        sourceStat.ino === targetStat.ino
      ) {
        // 仅可靠 inode 可证明硬链接迁移已完成；零值或精度丢失不能作为删源依据。
        // 两个路径确指同一文件时，可继续上次进程未完成的 unlink。
        // 信頼できる inode だけが「ハードリンクによる移動は完了済み」の証明になる。0 や精度落ちした値を、
        // 移動元削除の根拠にしてはいけない。2 つのパスが確かに同じファイルを指すときは、前回のプロセスが
        // やり残した unlink を続行してよい。
        await fs.unlink(sourceFilePath);
        return;
      }
    }
    if (
      sourceFileMayBeMissing &&
      isNodeError(error) &&
      error.code === 'ENOENT'
    ) {
      const handle = await fs.open(targetFilePath, 'wx', 0o600);
      await handle.close();
      return;
    }
    if (!isNodeError(error) || error.code !== 'EXDEV') {
      throw error;
    }
    await fs.copyFile(
      sourceFilePath,
      targetFilePath,
      fsConstants.COPYFILE_EXCL,
    );
  }

  try {
    await fs.unlink(sourceFilePath);
  } catch (error) {
    await fs.rm(targetFilePath, { force: true }).catch(() => undefined);
    throw error;
  }
}
