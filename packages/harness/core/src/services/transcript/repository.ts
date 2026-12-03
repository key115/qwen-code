/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { drainTranscriptSteps, runTranscriptSteps } from './cooperative.js';
import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  applyTranscriptCompatibility,
  applyTranscriptCompatibilitySteps,
} from './compatibility.js';
import {
  resolveTranscriptChainSteps,
  resolveTranscriptChain,
  isMessageInAgentScope,
  type ResolvedTranscriptChain,
  TranscriptConsistencyError,
  type TranscriptGraphView,
  type LeafSelectionPolicy,
} from './graph-resolver.js';
import { buildTranscriptIndex, type TranscriptIndex } from './index.js';
import {
  buildFileHistorySnapshotChain,
  dropMalformedAttachments,
  projectContentReplacements,
  projectTranscriptSession,
  type ProjectedTranscriptSession,
  type TranscriptProjectionView,
} from './resume-projector.js';
import {
  EntryScanner,
  scanTranscriptBuffer,
  type ScanProfile,
} from './scanner.js';
import type {
  SessionWriterStateSnapshot,
  SessionWriterStateSource,
} from './store.js';
import type { TranscriptWorktreeSession } from '../../protocol/transcript/entry.js';
import type { TranscriptFileSnapshot } from './scanner.js';
import type { TranscriptMetadataView } from './index.js';
import {
  beginResumeRead,
  isResumeReadError,
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';
import {
  readBoundedTranscript,
  readBoundedTranscriptIndex,
} from './resume-reader.js';
import { selectHistoricalLineage } from './historical-lineage.js';
import { assertResumeDropsTurn } from '../resumeSessionAt.js';

// 【補足】このファイルの役割: トランスクリプト読み込みの高レベル窓口（TranscriptRepository）。
// 低レベルの部品を次の順に組み合わせて、「再開できるセッション」を組み立てる:
//   scanner.ts（ファイル読み込み）→ index.ts（インデックス化）→ compatibility.ts（旧形式の補正）
//   → graph-resolver.ts（会話チェーンの解決）→ resume-projector.ts（実行時メッセージへの射影）
// 用途ごとのメソッド:
// - readForResume: セッション再開用（読み取り予算 attempt と上限付きリーダーを使う）。
// - readForFork: 会話の fork（分岐コピー）用の完全な履歴。
// - loadIndex / resolveSession / resolveBuffer: 一般的な読み込み・射影。
// - loadSessionWriterState: 書き込み側（SessionWriter）が追記を再開するための初期状態。
// 主な呼び出し元: transcript/store.ts、CLI の utils/resumeSessionData.ts、
// thread-manager/thread-session/threadSession.ts、thread-manager/open/createForkTranscript.ts。

/** 两阶段恢复的明确结果；局部 index 不跨越读取边界。 */
// 2 段階の復元（読み取り → 書き込み側の初期化）における明確な結果。局所的な index は読み取り境界を越えて持ち出さない。
// 【補足】メモリ節約のため、巨大になりうる index 全体ではなく、再開に必要な射影結果と書き込み状態だけを返す。
export interface ResumeTranscriptResult {
  readonly filePath: string;
  readonly sessionId: string;
  readonly snapshot: TranscriptFileSnapshot;
  readonly metadata: TranscriptMetadataView;
  readonly messages: ProjectedTranscriptSession['messages'];
  readonly chain: ProjectedTranscriptSession['chain'];
  readonly fileHistorySnapshots: ProjectedTranscriptSession['fileHistorySnapshots'];
  readonly contentReplacements: ProjectedTranscriptSession['contentReplacements'];
  readonly worktreeStates: readonly TranscriptWorktreeSession[];
  readonly originalCwd?: string;
  readonly writerState: SessionWriterStateSnapshot;
  readonly runtimeTailUuid: string | null;
  readonly attempt: ResumeReadAttempt;
  readonly retainedEntries: number;
  readonly retainedMessageCount: number;
  readonly hasCompactBoundary: boolean;
  readonly resumeSessionAt?: string;
  readonly resumeDropsTurn?: string;
}

export interface ResumeTranscriptReadOptions {
  /** Fork 需要完整历史，禁止 compact 尾段裁剪。 */
  // Fork には完全な履歴が必要なので、compact 境界以降だけを残す末尾切り詰めを禁止する。
  readonly view?: 'historical';
  readonly sessionId: string;
  readonly attempt: ResumeReadAttempt;
  readonly consistency?: 'disk-snapshot' | 'flush-pending';
  readonly resumeSessionAt?: string;
  readonly resumeDropsTurn?: string;
}
// 【補足】consistency: 'disk-snapshot' はディスク上の現状をそのまま読む、'flush-pending' は読む前に
// 書き込み待ちの追記をフラッシュさせる（beforeStrongRead）。resumeSessionAt は指定メッセージ時点で再開する場合の UUID、
// resumeDropsTurn はその際に捨ててよいと宣言されたターンの UUID（安全確認用）。

/** 转交同一 attempt，生命周期仍由恢复编排层负责。 */
// 同じ attempt（読み取り予算）を引き渡す。そのライフサイクル（finish の呼び出し）は引き続き復元のオーケストレーション層が担う。
export function createBoundedResumeReadState(
  result: ResumeTranscriptResult,
): TranscriptResumeReadState {
  return {
    filePath: result.filePath,
    sessionId: result.sessionId,
    snapshot: result.snapshot,
    writerState: result.writerState,
    runtimeTailUuid: result.runtimeTailUuid,
    worktreeStates: result.worktreeStates,
    attempt: result.attempt,
    resumeSessionAt: result.resumeSessionAt,
    resumeDropsTurn: result.resumeDropsTurn,
  };
}

/** 完整恢复读取派生的 Writer 初始化状态和历史目录，不保留完整 index。 */
// 完全な復元読み取りから導出した、Writer の初期化状態と履歴ディレクトリ情報。完全な index は保持しない。
export interface TranscriptResumeReadState {
  readonly filePath: string;
  readonly sessionId: string;
  readonly snapshot: TranscriptFileSnapshot;
  readonly writerState: SessionWriterStateSnapshot;
  /** 普通恢复投影的尾节点；可能与保留未完成工具调用的持久化尾不同。 */
  // 通常の復元射影における末尾ノード。未完了のツール呼び出しを保持した永続化上の末尾とは異なる場合がある。
  readonly runtimeTailUuid: string | null;
  readonly worktreeStates: readonly TranscriptWorktreeSession[];
  readonly attempt?: ResumeReadAttempt;
  readonly resumeSessionAt?: string;
  readonly resumeDropsTurn?: string;
}

export interface TranscriptReadOptions {
  readonly profile?: ScanProfile;
  readonly consistency?: 'disk-snapshot' | 'flush-pending';
}

export interface ResolveSessionOptions extends TranscriptReadOptions {
  readonly sessionId?: string;
  readonly leafUuid?: string | null;
  readonly leafPolicy?: LeafSelectionPolicy;
  /** Defaults to runtime; historical operations must opt in explicitly. （既定は runtime。historical を使う操作は明示的に指定しなければならない。） */
  readonly view?: TranscriptProjectionView;
}

// 【補足】scanner: ファイル読み込み器（テストで差し替え可能）。beforeStrongRead: 'flush-pending' 読み取りの前に
// 呼ばれるフック。store.ts が「書き込み待ちを先にファイルへ反映する」処理を注入する。
export interface TranscriptRepositoryOptions {
  readonly scanner?: EntryScanner;
  readonly beforeStrongRead?: (filePath: string) => Promise<void>;
}

/** High-level read boundary for indexes, resume projection and writer hydration. （インデックス作成、レジューム用射影、ライターの状態復元（hydration）のための高レベルな読み取り境界。） */
export class TranscriptRepository implements SessionWriterStateSource {
  private readonly scanner: EntryScanner;
  private readonly beforeStrongRead?: (filePath: string) => Promise<void>;

  constructor(options: TranscriptRepositoryOptions = {}) {
    this.scanner = options.scanner ?? new EntryScanner();
    this.beforeStrongRead = options.beforeStrongRead;
  }

  /** Fork 消费完整历史投影；读取名额由本方法持有并释放，不转交 Writer。 */
  // Fork は完全な履歴の射影を使う。読み取り枠（attempt）はこのメソッドが取得・解放し、Writer には引き渡さない。
  // 【補足】beginResumeRead は同時に走る読み込みの数を制限する枠を取得する。finally で必ず finish() して返却する。
  async readForFork(
    filePath: string,
    sessionId: string,
  ): Promise<Pick<
    ResumeTranscriptResult,
    'chain' | 'metadata' | 'fileHistorySnapshots' | 'contentReplacements'
  > | null> {
    const attempt = await beginResumeRead();
    try {
      const result = await this.readForResume(filePath, {
        sessionId,
        attempt,
        view: 'historical',
        consistency: 'flush-pending',
      });
      if (!result) return null;
      const { chain, metadata, fileHistorySnapshots, contentReplacements } =
        result;
      return { chain, metadata, fileHistorySnapshots, contentReplacements };
    } finally {
      attempt.finish();
    }
  }

  /** 专用恢复读取借用 attempt；不改变 full/historical 的默认职责。 */
  // 再開専用の読み取りで、attempt は呼び出し元から借りる。full/historical の既定の役割は変えない。
  // 【補足】処理の流れ:
  // 1. 必要なら書き込み待ちをフラッシュし、中断・予算をチェックする。
  // 2. readBoundedTranscript（resume-reader.ts）でファイルを読みインデックスを作り、コールバックで以下を行う:
  //    a. 互換補正とチェーン解決（resumeSessionAt 指定時や fork は historical ビュー）。
  //    b. resumeSessionAt 指定時はその地点で系列を切り、捨てる部分が宣言どおりか assertResumeDropsTurn で確認。
  //    c. 実行時メッセージへ射影し、書き込み側の初期状態（次の親 UUID、タイトル等）を作る。
  //    d. 最新の worktree 状態から元の作業ディレクトリ（originalCwd）を取り出す。
  // 3. 読み取り中にファイルが変化した（reason 'snapshot'）場合は、同じ attempt で最初から読み直す。
  async readForResume(
    filePath: string,
    options: ResumeTranscriptReadOptions,
  ): Promise<ResumeTranscriptResult | null> {
    const started = performance.now();
    runLogger.debug('[transcript.resume.read.started]', {
      session_id: options.sessionId,
    });
    try {
      return await options.attempt.run(async () => {
        if (options.consistency === 'flush-pending') {
          await this.beforeStrongRead?.(filePath);
        }
        options.attempt.check();
        const read = () =>
          readBoundedTranscript(
            filePath,
            options,
            this.scanner,
            async (index, messageUuids, retainedEntries) => {
              const { compatible, resolved, view } = await runTranscriptSteps(
                this.resolveIndexSteps(index, {
                  sessionId: options.sessionId,
                  view:
                    options.resumeSessionAt || options.view === 'historical'
                      ? 'historical'
                      : 'runtime',
                }),
                options.attempt,
              );
              const selection = options.resumeSessionAt
                ? selectHistoricalLineage(
                    dropMalformedAttachments(resolved.messages),
                    options.resumeSessionAt,
                    'through-target',
                  )
                : undefined;
              if (options.resumeSessionAt && !selection)
                throw new ResumeReadError('unsafe');
              if (selection)
                assertResumeDropsTurn(
                  selection.discardedChain,
                  options.resumeDropsTurn,
                );
              // Select the requested historical boundary before consuming content;
              // discarded future records must not prevent recovery at that point.
              // content を使う前に、要求された過去の境界を選択する。捨てられる未来側のレコードが
              // 壊れていても、その地点での復元を妨げてはならない。
              const session = projectTranscriptSession(
                index,
                compatible,
                selection
                  ? { ...resolved, messages: selection.retainedChain }
                  : resolved,
                selection ? 'runtime' : view,
              );
              const {
                messages,
                chain,
                contentReplacements: replacements,
              } = session;
              const state = this.createResumeReadState(
                session,
                options.sessionId,
                this.writerStateFromChain(
                  index,
                  options.sessionId,
                  session.resolved,
                ),
              );
              const lastWorktree = index.entriesInFileOrder.findLast(
                ({ entry }) =>
                  entry.type === 'worktree-state' &&
                  entry.sessionId === options.sessionId &&
                  entry.worktreeSession !== null,
              )?.entry;
              const originalCwd =
                lastWorktree?.type === 'worktree-state'
                  ? lastWorktree.worktreeSession?.originalCwd
                  : undefined;
              return {
                filePath,
                sessionId: options.sessionId,
                snapshot: index.snapshot,
                metadata: index.metadata,
                messages,
                chain,
                // Historical selection truncates conversation only. Keep the
                // full lineage's rollback snapshots, as before bounded reads.
                // 過去地点の選択で切り詰めるのは会話だけ。上限付き読み取り導入前と同じく、
                // 系列全体のロールバック用スナップショット（ファイル変更履歴）は保持する。
                fileHistorySnapshots: selection
                  ? buildFileHistorySnapshotChain(
                      index,
                      dropMalformedAttachments(resolved.messages),
                    )
                  : session.fileHistorySnapshots,
                contentReplacements: replacements,
                worktreeStates: state.worktreeStates,
                ...(originalCwd ? { originalCwd } : {}),
                writerState: {
                  ...state.writerState,
                  messageUuids,
                  ...(selection
                    ? {
                        mainParentUuid: selection.retainedLeafUuid,
                        contentReplacements: [
                          ...(replacements.get(options.sessionId) ?? []),
                        ],
                      }
                    : {}),
                },
                runtimeTailUuid: messages.at(-1)?.uuid ?? null,
                attempt: options.attempt,
                retainedEntries,
                retainedMessageCount: index.messagesByUuid.size,
                hasCompactBoundary: session.compatible.hasCompactBoundary,
                resumeSessionAt: options.resumeSessionAt,
                resumeDropsTurn: options.resumeDropsTurn,
              };
            },
          );
        for (;;) {
          try {
            return await read();
          } catch (error) {
            if (!isResumeReadError(error) || error.reason !== 'snapshot')
              throw error;
            // 失效重读不退还 bytesRead：同一 attempt 的累计 I/O 预算仍生效。
            // 默认 8 GiB 覆盖不超过 4 GiB 的候选文件完整重读一次；更大的文件
            // 若持续变化，第二次扫描按 budget 失败而不是无限追赶。
            // スナップショット失効による再読み込みでも bytesRead は払い戻さない。同じ attempt の累積 I/O 予算は有効なまま。
            // 既定の 8 GiB は、4 GiB 以下の候補ファイルなら完全な再読み込みを 1 回まかなえる。それより大きいファイルが
            // 変化し続ける場合は、際限なく追いかけるのではなく、2 回目のスキャンが予算超過で失敗する。
            // 【注意: 実装との差異】resume-read-budget.ts の DEFAULT_RESUME_READ_LIMITS では maxReadBytes が
            // Infinity（無制限）になっており、既定の 8 GiB 上限は現在の実装には存在しない。呼び出し側が
            // limits を明示しない限り、変化し続けるファイルでは再読み込みが繰り返されうる。
            options.attempt.retrySnapshot();
          }
        }
      });
    } catch (error) {
      runLogger.warn('[transcript.resume.read.failed]', {
        session_id: options.sessionId,
        reason: isResumeReadError(error) ? error.reason : 'io',
        elapsedMs: Math.round(performance.now() - started),
        ...options.attempt.stats,
      });
      throw error;
    }
  }

  /** Complete index, including inactive branches, under an owned read budget. （非アクティブな分岐も含む完全なインデックスを、自身が所有する読み取り予算の下で読む。） */
  async loadBoundedIndex(
    filePath: string,
    options: Pick<TranscriptReadOptions, 'consistency'> & {
      signal?: AbortSignal;
    } = {},
  ): Promise<TranscriptIndex | null> {
    return this.withBoundedIndex(filePath, options, async (index) => index);
  }

  /** Projection and full-index verification share one snapshot and read budget. （射影と完全インデックスの検証が、同じスナップショットと読み取り予算を共有する。） */
  async resolveBoundedSession(
    filePath: string,
    options: ResolveSessionOptions & { signal?: AbortSignal } = {},
  ): Promise<ProjectedTranscriptSession | null> {
    return this.withBoundedIndex(filePath, options, (index, attempt) =>
      runTranscriptSteps(this.projectIndexSteps(index, options), attempt),
    );
  }

  // 【補足】読み取り枠の取得 → 上限付きインデックス読み込み → project コールバック → 枠の解放、を共通化したもの。
  // ファイル変化（snapshot）による失敗時は読み直す。
  private async withBoundedIndex<T>(
    filePath: string,
    options: Pick<TranscriptReadOptions, 'consistency'> & {
      signal?: AbortSignal;
    },
    project: (index: TranscriptIndex, attempt: ResumeReadAttempt) => Promise<T>,
  ): Promise<T | null> {
    const attempt = await beginResumeRead({ signal: options.signal });
    try {
      return await attempt.run(async () => {
        if (options.consistency === 'flush-pending')
          await this.beforeStrongRead?.(filePath);
        for (;;) {
          try {
            return await readBoundedTranscriptIndex(
              filePath,
              attempt,
              this.scanner,
              (index) => project(index, attempt),
            );
          } catch (error) {
            if (!isResumeReadError(error) || error.reason !== 'snapshot')
              throw error;
            attempt.retrySnapshot();
          }
        }
      });
    } finally {
      attempt.finish();
    }
  }

  // 【補足】予算管理なしの単純なインデックス読み込み。ファイルが無ければ null（新規セッション等）。
  // profile で全体読み込みか、圧縮後の末尾だけ読むかを選べる。
  async loadIndex(
    filePath: string,
    options: TranscriptReadOptions = {},
  ): Promise<TranscriptIndex | null> {
    if (options.consistency === 'flush-pending') {
      await this.beforeStrongRead?.(filePath);
    }
    try {
      const started = performance.now();
      const profile = options.profile ?? { kind: 'full' };
      const scanned = await this.scanner.scan(filePath, profile);
      const index = buildTranscriptIndex(scanned);
      runLogger.debug('[transcript.read]', {
        profile: profile.kind,
        bytesRead: scanned.bytesRead,
        retainedEntries: scanned.lines.length,
        elapsedMs: Math.round(performance.now() - started),
      });
      return index;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  // 【補足】ファイルを読んで、会話チェーン解決と射影まで行う。historical ビューでは圧縮前の履歴も
  // 必要なので、必ず全体読み込み（full）にする。
  async resolveSession(
    filePath: string,
    options: ResolveSessionOptions = {},
  ): Promise<ProjectedTranscriptSession | null> {
    const view = options.view ?? 'runtime';
    const index = await this.loadIndex(filePath, {
      ...(options.consistency ? { consistency: options.consistency } : {}),
      ...(view === 'historical'
        ? { profile: { kind: 'full' } as const }
        : options.profile
          ? { profile: options.profile }
          : {}),
    });
    if (!index) {
      return null;
    }
    return this.projectIndex(index, options);
  }

  /** Resolves bytes captured through an active writer's append order domain. （アクティブなライターの追記順序ドメインを通じて取得したバイト列を解決する。） */
  // 【補足】AppendChannel.readAll() で書き込み途中でない状態のバイト列を受け取り、ファイルを再度開かずに解析する。
  resolveBuffer(
    filePath: string,
    buffer: Buffer,
    options: ResolveSessionOptions = {},
  ): ProjectedTranscriptSession {
    return this.projectIndex(
      buildTranscriptIndex(scanTranscriptBuffer(filePath, buffer)),
      options,
    );
  }

  private projectIndex(
    index: TranscriptIndex,
    options: ResolveSessionOptions,
  ): ProjectedTranscriptSession {
    return drainTranscriptSteps(this.projectIndexSteps(index, options));
  }

  private *projectIndexSteps(
    index: TranscriptIndex,
    options: ResolveSessionOptions,
  ): Generator<void, ProjectedTranscriptSession> {
    const { compatible, resolved, view } = yield* this.resolveIndexSteps(
      index,
      options,
    );
    return projectTranscriptSession(index, compatible, resolved, view);
  }

  // 【補足】互換補正 → 葉の決定 → チェーン解決の共通ステップ。葉の決定順:
  // 1. options.leafUuid が指定されていれば、それがセッションに属するか検証して使う。
  // 2. 無ければ、active-leaf レコード（最後に記録された現在位置）を検証して使う。
  //    無効なら undefined にして、graph-resolver の既定選択にフォールバックする。
  private *resolveIndexSteps(
    index: TranscriptIndex,
    options: ResolveSessionOptions,
  ) {
    const view = options.view ?? 'runtime';
    const compatible = yield* applyTranscriptCompatibilitySteps(index, {
      retainPreCompactHistory: view === 'historical',
    });
    const marker = options.sessionId
      ? index.metadata.activeLeaves.get(options.sessionId)
      : index.metadata.latestActiveLeaf;
    const expectedSessionId = options.sessionId ?? marker?.sessionId;
    let effectiveLeaf = options.leafUuid;
    if (effectiveLeaf !== undefined) {
      assertLeafBelongsToSession(compatible, effectiveLeaf, expectedSessionId);
    } else {
      effectiveLeaf = resolvePersistedActiveLeaf(
        compatible,
        marker,
        expectedSessionId,
        options.leafPolicy,
      );
    }
    const resolved = yield* resolveTranscriptChainSteps(
      compatible,
      effectiveLeaf,
      options.leafPolicy,
      view,
    );
    yield;
    return { compatible, resolved, view };
  }

  // 【補足】SessionWriterStateSource インターフェースの実装。書き込み側が既存ファイルへの追記を
  // 再開するときに、既知の UUID 一覧（重複書き込み防止）や次の親 UUID などを得る。
  async loadSessionWriterState(
    filePath: string,
    sessionId: string,
  ): Promise<SessionWriterStateSnapshot> {
    const index = await this.loadIndex(filePath, {
      consistency: 'flush-pending',
    });
    if (!index) {
      return { messageUuids: [] };
    }
    return this.buildSessionWriterState(index, sessionId);
  }

  // 【補足】射影結果から再開用の状態を作る。worktree 状態はファイル末尾から新しい順に集め、
  // 同じパスの組み合わせは 1 つにまとめる（後片付け対象のパス候補として使われる）。
  createResumeReadState(
    session: ProjectedTranscriptSession,
    sessionId: string,
    writerState?: SessionWriterStateSnapshot,
  ): TranscriptResumeReadState {
    const index = session.index;
    const worktreeStates: TranscriptWorktreeSession[] = [];
    const artifactPaths = new Set<string>();
    for (
      let offset = index.entriesInFileOrder.length - 1;
      offset >= 0;
      offset--
    ) {
      const entry = index.entriesInFileOrder[offset].entry;
      if (
        entry.type === 'worktree-state' &&
        entry.sessionId === sessionId &&
        entry.worktreeSession?.sessionId === sessionId
      ) {
        const state = entry.worktreeSession;
        const key = JSON.stringify([
          state.originalCwd,
          state.worktreePath,
          state.worktreeCwd,
        ]);
        // 历史产物只需要路径候选，重复进入同一 checkout 不保留重复状态。
        // 過去の成果物にはパス候補だけが必要なので、同じ checkout に繰り返し入った場合でも重複した状態は保持しない。
        if (!artifactPaths.has(key)) {
          artifactPaths.add(key);
          worktreeStates.push(state);
        }
      }
    }
    return {
      filePath: index.filePath,
      sessionId,
      snapshot: index.snapshot,
      writerState:
        writerState ?? this.buildSessionWriterState(index, sessionId),
      runtimeTailUuid: session.messages.at(-1)?.uuid ?? null,
      worktreeStates,
    };
  }

  private buildSessionWriterState(
    index: TranscriptIndex,
    sessionId: string,
  ): SessionWriterStateSnapshot {
    const compatible = applyTranscriptCompatibility(index);
    const marker = index.metadata.activeLeaves.get(sessionId);
    const activeLeaf = resolvePersistedActiveLeaf(
      compatible,
      marker,
      sessionId,
    );
    const resolved = resolveTranscriptChain(compatible, activeLeaf);
    return this.writerStateFromChain(index, sessionId, resolved);
  }

  // 【補足】解決済みチェーンとメタデータから、ライターの初期状態を作る。
  // mainParentUuid は次に追記するメッセージの親（= 現在の葉）。値がある項目だけをスプレッド構文で含める。
  private writerStateFromChain(
    index: TranscriptIndex,
    sessionId: string,
    resolved: ResolvedTranscriptChain,
  ): SessionWriterStateSnapshot {
    const mainParentUuid = resolved.leafUuid ?? null;
    const metadata = index.metadata;
    const customTitle = metadata.customTitles.get(sessionId);
    const aiTitle = metadata.aiTitles.get(sessionId);
    const lastPrompt = metadata.lastPrompts.get(sessionId);
    const tag = metadata.tags.get(sessionId);
    const workspaceDirectories = metadata.workspaceDirectories.get(sessionId);
    const runtimeConfig = metadata.runtimeConfigs.get(sessionId);
    const mode = metadata.modes.get(sessionId);
    const contentReplacements = projectContentReplacements(
      index,
      resolved.messages,
    ).get(sessionId);
    return {
      messageUuids: [...index.messagesByUuid.keys()],
      mainParentUuid,
      ...(customTitle ? { customTitle } : {}),
      ...(aiTitle ? { aiTitle } : {}),
      ...(lastPrompt ? { lastPrompt } : {}),
      ...(tag ? { tag } : {}),
      ...(workspaceDirectories
        ? { workspaceDirectories: [...workspaceDirectories] }
        : {}),
      ...(runtimeConfig ? { runtimeConfig } : {}),
      ...(mode ? { mode } : {}),
      contentReplacements: [...(contentReplacements ?? [])],
    };
  }
}

// 【補足】active-leaf レコードが指す葉を検証する。
// - レコードが無い → undefined（既定選択）、leafUuid が null → null（明示的に空の会話）。
// - 葉が存在しない / 別セッション / 別エージェント → 警告ログを出して undefined（既定選択にフォールバック）。
function resolvePersistedActiveLeaf(
  graph: TranscriptGraphView,
  marker:
    | { readonly sessionId: string; readonly leafUuid: string | null }
    | undefined,
  expectedSessionId: string | undefined,
  leafPolicy?: LeafSelectionPolicy,
): string | null | undefined {
  if (!marker || marker.leafUuid === null) {
    return marker?.leafUuid;
  }

  const leafUuid = marker.leafUuid;
  const leaf = graph.messagesByUuid.get(leafUuid);
  if (!leaf) {
    logInvalidActiveLeaf(
      { sessionId: marker.sessionId, leafUuid },
      expectedSessionId,
      'missing',
    );
    return undefined;
  }
  if (expectedSessionId && leaf.sessionId !== expectedSessionId) {
    logInvalidActiveLeaf(
      { sessionId: marker.sessionId, leafUuid },
      expectedSessionId,
      'session-mismatch',
    );
    return undefined;
  }
  if (!isMessageInAgentScope(leaf, leafPolicy?.agentId)) {
    logInvalidActiveLeaf(
      { sessionId: marker.sessionId, leafUuid },
      expectedSessionId,
      'agent-mismatch',
    );
    return undefined;
  }
  return leafUuid;
}

function logInvalidActiveLeaf(
  marker: { readonly sessionId: string; readonly leafUuid: string },
  expectedSessionId: string | undefined,
  reason: 'missing' | 'session-mismatch' | 'agent-mismatch',
): void {
  runLogger.warn(
    'transcript.active_leaf.invalid',
    `session=${expectedSessionId ?? marker.sessionId}`,
    `leaf=${marker.leafUuid}`,
    `reason=${reason}`,
    'fallback=default-leaf',
  );
}

// 【補足】呼び出し側が明示した葉が別セッションのものなら例外にする（フォールバックしない）。
function assertLeafBelongsToSession(
  graph: TranscriptGraphView,
  leafUuid: string | null | undefined,
  sessionId: string | undefined,
): void {
  if (!leafUuid || !sessionId) {
    return;
  }
  const leaf = graph.messagesByUuid.get(leafUuid);
  if (leaf && leaf.sessionId !== sessionId) {
    throw new TranscriptConsistencyError(
      leafUuid,
      `Active transcript leaf ${leafUuid} does not belong to session ${sessionId}.`,
    );
  }
}
