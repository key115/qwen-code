/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * daemon open 的 fork：把源 transcript 复制成归新会话 id 的副本，并返回恢复数据。
 *
 * fork 必须显式复制——按新 id 去物化目录找 transcript 会得到空历史。源通过
 * `runtimeSnapshot` 传入：物化目录不在进程级配置根下，过不了 `createFork` 的
 * 包含性校验；目标 transcript 落在真实配置根，与 SessionState 同根。
 *
 * 日本語
 * daemon の open における fork: fork 元の transcript を新しいセッション id 所属のコピーとして複製し、
 * 復元用データを返す。
 *
 * fork は明示的に複製しなければならない — 新しい id で物化（materialized）ディレクトリから transcript を
 * 探しても空の履歴しか得られない。fork 元は `runtimeSnapshot` として渡す: 物化ディレクトリはプロセス単位の
 * 設定ルート配下に無いため、`createFork` の包含性チェック（パスが設定ルート内にあるか）を通らない。
 * fork 先の transcript は本来の設定ルートに置き、SessionState と同じルートにする。
 *
 * 【補足】このファイルの役割: thread-manager/threadManager.ts のセッションオープン処理が、fork 指定
 * （ThreadForkRequest）を受けたときに createForkTranscript() を呼び、結果を toThreadResumeData() で
 * ThreadSession 用の復元データに変換する。その後の組み立てに失敗したら rollbackForkTranscript() で
 * 作った成果物を削除する。実際の複製処理は core の ForkSessionService.createFork() が担う。
 * transcript = 会話記録（JSONL 等のエントリの連鎖）、SessionState = セッションのメタ状態、
 * checkpoint = ファイル変更の履歴スナップショット。
 */

import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  ForkSessionService,
  extractLastAssistantModelFromTranscript,
  runLogger,
  toAttachedForkWorktreeSession,
  TranscriptStore,
  type ForkSessionRuntimeSnapshot,
  type TranscriptSessionInfo,
  type TranscriptWorktreeSession,
} from '@qwen-code/core';
import type { ThreadResumeData } from '../thread-session/contract/threadResumeData.js';

// 【補足】fork の結果。ThreadResumeData（復元データ）に、作成した transcript のパスと
// 所属 project root を加えたもの（ロールバック時に使う）。
export interface CreatedForkTranscript extends ThreadResumeData {
  readonly sessionPath: string;
  /** 目标 transcript 所属的 project root；回滚时用它做路径归属校验。 （fork 先 transcript が属する project root。ロールバック時にパスの帰属確認に使う） */
  readonly projectRoot: string;
}

/** fork 产物 → ThreadSession 的恢复数据。 （fork の成果物 → ThreadSession の復元データへの変換） */
export function toThreadResumeData(
  fork: CreatedForkTranscript,
): ThreadResumeData {
  return {
    forkTranscriptEntries: fork.forkTranscriptEntries,
    resumeState: fork.resumeState,
    messages: fork.messages,
    fileHistorySnapshots: fork.fileHistorySnapshots,
    sourceSessionId: fork.sourceSessionId,
    ...(fork.model === undefined ? {} : { model: fork.model }),
    ...(fork.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: fork.reasoningEffort }),
    ...(fork.contextWindow === undefined
      ? {}
      : { contextWindow: fork.contextWindow }),
    ...(fork.generation === undefined ? {} : { generation: fork.generation }),
    ...(fork.directories === undefined
      ? {}
      : { directories: fork.directories }),
    ...(fork.worktreeSession === undefined
      ? {}
      : { worktreeSession: fork.worktreeSession }),
  };
}

/**
 * open 在 fork 之后、会话装配之前失败时，删掉刚创建的 fork 产物（transcript /
 * SessionState / checkpoint）。fork 自身的中途失败由 `createFork` 回滚；这里补的是
 * 「fork 已成功、session 没建成」这段生命周期。
 *
 * 日本語
 * open が fork の後、セッションの組み立て前に失敗した場合に、作成したばかりの fork 成果物（transcript /
 * SessionState / checkpoint）を削除する。fork 自体の途中失敗は `createFork` がロールバックする。ここで
 * 補うのは「fork は成功したが、セッションが作れなかった」というライフサイクルの区間。
 * 【補足】TranscriptStore は使い終わったら必ず close() する（finally で保証）。
 */
export async function rollbackForkTranscript(input: {
  readonly fork: CreatedForkTranscript;
  readonly sessionId: string;
  readonly originalError?: unknown;
}): Promise<void> {
  const store = new TranscriptStore();
  try {
    await new ForkSessionService(store).deleteForkArtifacts({
      projectRoot: input.fork.projectRoot,
      sessionId: input.sessionId,
      sessionPath: input.fork.sessionPath,
      originalError: input.originalError,
    });
  } finally {
    await store.close();
  }
}

/** 与 `materializedTranscript.ts` 的 projectKey 派生同源：先 resolve 再 realpath，失败退回绝对路径。 （`materializedTranscript.ts` の projectKey 導出と同じ方式: まず resolve し次に realpath（シンボリックリンク解決）、失敗したら絶対パスに戻す） */
async function canonicalCwd(cwd: string | undefined): Promise<string> {
  const absolute = resolve(cwd ?? process.cwd());
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

/**
 * 从源 transcript fork 出 `targetSessionId` 的副本，返回路径与恢复数据。
 * 源不可读时抛错，不退化成空会话。
 *
 * 日本語
 * fork 元の transcript から `targetSessionId` のコピーを fork し、パスと復元データを返す。
 * fork 元が読めなければエラーを投げ、空のセッションに退化させない。
 *
 * 【補足】処理手順:
 * 1. 専用の TranscriptStore を開き、readForFork() で fork 元の会話チェーンとメタデータを読む。
 * 2. メタデータ（ディレクトリ、実行時設定、タイトル等）を ForkSessionRuntimeSnapshot に詰める。
 * 3. fork 先の worktree / タイトル / project root / cwd を、入力 → fork 元 → 既定値の順で決める。
 * 4. ForkSessionService.createFork() で新 id の transcript を書き出す（resumeSessionAt 等の切り詰めも含む）。
 * 5. 復元データ（messages、モデル設定など）を返し、finally で store を閉じる。
 * 各段階の所要時間は log()（runLogger）で '[fork-transcript]' として記録する。
 */
export async function createForkTranscript(input: {
  /** 入口解析出的源 transcript 绝对路径（物化目录或真实配置根均可）。 （入口が解決した fork 元 transcript の絶対パス（物化ディレクトリでも本来の設定ルートでもよい）） */
  readonly sourcePath: string;
  /** 源会话 id（`--resume` 的值）。 （fork 元のセッション id（`--resume` の値）） */
  readonly sourceSessionId: string;
  /** 源 transcript 所属的 project bucket；缺省按目标 project root 投影会话信息。 （fork 元 transcript が属する project bucket。省略時は fork 先の project root でセッション情報を投影する） */
  readonly sourceProjectRoot?: string;
  /** 入口已解析的源会话信息（worktree / artifact root）；缺省由 transcript 投影。 （入口が解決済みの fork 元セッション情報（worktree / artifact root）。省略時は transcript から投影する） */
  readonly sourceSessionInfo?: TranscriptSessionInfo;
  /** fork 出来的新会话 id（必须是合法 UUID，`createFork` 会校验）。 （fork で作る新しいセッション id（正しい UUID であること。`createFork` が検証する）） */
  readonly targetSessionId: string;
  /** 目标 transcript 的 project bucket；缺省按 cwd 的 realpath。 （fork 先 transcript の project bucket。省略時は cwd の realpath） */
  readonly targetProjectRoot?: string;
  /** 目标工作目录；缺省按目标 worktree 或 project root。 （fork 先の作業ディレクトリ。省略時は fork 先 worktree または project root） */
  readonly targetCwd?: string;
  /** fork 是否接管源 worktree；缺省 null。 （fork が fork 元の worktree を引き継ぐか。省略時は null） */
  readonly targetWorktreeSession?: TranscriptWorktreeSession | null;
  /** 新会话标题；缺省沿用源标题。 （新セッションのタイトル。省略時は fork 元のタイトルを引き継ぐ） */
  readonly targetTitle?: string;
  /** checkpoint 迁移的严格模式；缺省非严格。 （checkpoint 移行の厳格モード。省略時は非厳格） */
  readonly strictFileHistoryRestore?: boolean;
  readonly cwd?: string;
  /** Retain creation entries only for the initial mirror replay. */
  // 作成時の項目は、ミラーの初回再生で使う分だけ残す。
  readonly sessionMirror?: boolean;
  /**
   * `--resume-session-at`：只保留源历史链到该 entry UUID（含）；缺席即整链 fork。
   * 截断在 sessionId 改写前按源 UUID 选取；命中不到直接抛错，不产出带陈旧分支的会话。
   *
   * 日本語
   * `--resume-session-at`: fork 元の履歴チェーンをその entry UUID まで（その entry を含む）だけ残す。
   * 指定が無ければチェーン全体を fork する。切り詰めは sessionId を書き換える前に fork 元の UUID で選び、
   * 一致しなければ即座にエラーを投げ、古いブランチを含むセッションは作らない。
   */
  readonly resumeSessionAt?: string;
  /** `--resume-drops-turn`：截断丢弃的必须正好是这一轮，否则拒绝（防陈旧视图误删新到达的工作）。 （`--resume-drops-turn`: 切り詰めで捨てるのがちょうどこのターンでなければ拒否する（古いビューを元に、新しく届いた作業を誤って消すのを防ぐ）） */
  readonly resumeDropsTurn?: string;
}): Promise<CreatedForkTranscript> {
  const startedAt = Date.now();
  const log = (
    phase: string,
    event: 'started' | 'finished' | 'failed',
    details?: Record<string, unknown>,
  ) => {
    runLogger.log('[fork-transcript]', {
      phase,
      event,
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      ...details,
    });
  };
  log('open', 'started');
  const storeStartedAt = Date.now();
  const store = new TranscriptStore();
  log('store_open', 'finished', { durationMs: Date.now() - storeStartedAt });
  try {
    // 只读解析：historical 视图保留 pre-compact 历史，flush-pending 与 readPersistedSource 同式。
    // 読み取り専用の解決: historical ビューは圧縮（compact）前の履歴を保持し、未書き込み分の flush は readPersistedSource と同じ方式。
    const resolveStartedAt = Date.now();
    const resolved = await store.repository().readForFork(input.sourcePath, input.sourceSessionId);
    log('resolve_source', 'finished', {
      durationMs: Date.now() - resolveStartedAt,
      entries: resolved?.chain.length ?? 0,
      snapshots: resolved?.fileHistorySnapshots.length ?? 0,
    });
    if (!resolved) {
      throw new Error(
        `fork source transcript "${input.sourceSessionId}" is not loadable`,
      );
    }

    const metadata = resolved.metadata;
    const sourceId = input.sourceSessionId;
    const directories = metadata.workspaceDirectories.get(sourceId);
    const runtimeConfig = metadata.runtimeConfigs.get(sourceId);
    const mode = metadata.modes.get(sourceId);
    const tag = metadata.tags.get(sourceId);
    const customTitle = metadata.customTitles.get(sourceId);
    const aiTitle = metadata.aiTitles.get(sourceId);
    const lastPrompt = metadata.lastPrompts.get(sourceId);
    const contentReplacements = resolved.contentReplacements.get(sourceId);
    const sourceWorktree = metadata.worktreeSessions.get(sourceId);

    // 字段映射与 ForkSessionService.readPersistedSource 同式；messages 不必给——
    // readRuntimeSnapshot 会按 transcriptChain 用 runtime 投影自己算。
    //
    // 日本語
    // フィールドの対応は ForkSessionService.readPersistedSource と同じ方式。messages は渡さなくてよい —
    // readRuntimeSnapshot が transcriptChain から実行時の投影で自ら算出する。
    const runtimeSnapshot: ForkSessionRuntimeSnapshot = {
      transcriptChain: [...resolved.chain],
      fileHistorySnapshots: [...resolved.fileHistorySnapshots],
      directories: directories ? [...directories] : undefined,
      workspaceDirectories: directories ? [...directories] : undefined,
      runtimeConfig,
      mode,
      tag,
      customTitle,
      aiTitle,
      lastPrompt,
      contentReplacements: contentReplacements
        ? contentReplacements.map((replacement) => ({ ...replacement }))
        : [],
    };

    const cwdStartedAt = Date.now();
    // 入口没声明目标 worktree 时继承源会话的：fork 接管当前 checkout（lifecycle 降为
    // attached、不带源会话的清理权）。显式传 null 表示落在普通目录，尊重入参。
    //
    // 日本語
    // 入口が fork 先の worktree を宣言していなければ fork 元のものを引き継ぐ: fork は現在の checkout を
    // 引き継ぐ（lifecycle は attached に格下げされ、fork 元セッションが持つ後片付けの権限は持たない）。
    // 明示的に null が渡された場合は通常ディレクトリに置くことを意味し、入力を尊重する。
    // 【補足】`!== undefined` で判定しているのは、null（明示的に無し）と undefined（未指定）を区別するため。
    const targetWorktreeSession =
      input.targetWorktreeSession !== undefined
        ? input.targetWorktreeSession
        : sourceWorktree
          ? toAttachedForkWorktreeSession(sourceWorktree, input.targetSessionId)
          : null;
    // 目标标题缺省沿用源标题（custom 优先、ai 兜底）；有 title 时才写
    // custom-title，否则源标题会丢失。
    //
    // 日本語
    // fork 先のタイトルは既定で fork 元のタイトルを引き継ぐ（ユーザー設定の custom を優先し、AI 生成の
    // タイトルで補う）。title があるときだけ custom-title を書き込む。さもないと fork 元のタイトルが失われる。
    const targetTitle = input.targetTitle ?? customTitle ?? aiTitle;
    // projectRoot 是目标 transcript 的归属桶：接管 worktree 时落在主仓根（originalCwd），
    // 而不是 worktree 路径自己的桶，后续按主仓根的 resume / list 才找得到它。
    //
    // 日本語
    // projectRoot は fork 先 transcript の所属バケット: worktree を引き継ぐ場合は worktree パス自身の
    // バケットではなくメインリポジトリのルート（originalCwd）に置く。そうしないと、後でメインリポジトリの
    // ルート基準で resume / list したときに見つからない。
    const projectRoot =
      input.targetProjectRoot ??
      targetWorktreeSession?.originalCwd ??
      (await canonicalCwd(input.cwd));
    const targetCwd =
      input.targetCwd ??
      targetWorktreeSession?.worktreeCwd ??
      targetWorktreeSession?.worktreePath ??
      projectRoot;
    log('canonical_cwd', 'finished', {
      durationMs: Date.now() - cwdStartedAt,
    });
    const forkStartedAt = Date.now();
    const fork = await new ForkSessionService(store).createFork({
      projectRoot,
      targetCwd,
      sourceSessionId: input.sourceSessionId,
      // runtimeSnapshot 是权威源；不能把物化目录的 sourcePath 当作 sourceSessionPath
      // 传进去——createFork 的包含性校验会按配置根拼出另一个路径并拒绝。
      //
      // 日本語
      // runtimeSnapshot が正式な情報源。物化ディレクトリの sourcePath を sourceSessionPath として渡しては
      // ならない — createFork の包含性チェックが設定ルートから別のパスを組み立てて拒否してしまう。
      sourceProjectRoot: input.sourceProjectRoot,
      sourceSessionInfo: input.sourceSessionInfo,
      targetSessionId: input.targetSessionId,
      targetTitle,
      strictFileHistoryRestore: input.strictFileHistoryRestore,
      runtimeSnapshot,
      // 截断点在源头（source UUID）命中，必须在 createFork 里做——它改写 sessionId 之后
      // 就再也认不出源 UUID 了。缺席时 selectForkSourceAt 原样返回整链。
      //
      // 日本語
      // 切り詰め位置は fork 元（source UUID）で一致させる必要があり、createFork の中で行わなければならない —
      // sessionId を書き換えた後では fork 元の UUID を識別できなくなる。指定が無ければ selectForkSourceAt は
      // チェーン全体をそのまま返す。
      ...(input.resumeSessionAt === undefined
        ? {}
        : { resumeSessionAt: input.resumeSessionAt }),
      ...(input.resumeDropsTurn === undefined
        ? {}
        : { resumeDropsTurn: input.resumeDropsTurn }),
      targetWorktreeSession,
    });
    log('create_fork', 'finished', {
      durationMs: Date.now() - forkStartedAt,
      messages: fork.messages?.length ?? 0,
      snapshots: fork.fileHistorySnapshots?.length ?? 0,
    });
    log('total', 'finished', { durationMs: Date.now() - startedAt });
    return {
      sessionPath: fork.sessionPath,
      projectRoot,
      ...(input.sessionMirror ? { forkTranscriptEntries: fork.entries } : {}),
      resumeState: fork.resumeState,
      messages: fork.messages,
      fileHistorySnapshots: fork.fileHistorySnapshots,
      sourceSessionId: input.sourceSessionId,
      // 运行时恢复事实：headless / ACP 迁移到 ThreadManager 后直接消费这些字段，
      // 不再从 fork 的 messages / runtimeConfig 重新拼 resumedSessionData。
      //
      // 日本語
      // 実行時の復元に使う事実: headless / ACP が ThreadManager へ移行した後はこれらのフィールドを直接使い、
      // fork の messages / runtimeConfig から resumedSessionData を組み立て直すことはしない。
      model:
        fork.runtimeConfig?.model ??
        extractLastAssistantModelFromTranscript(fork.messages),
      reasoningEffort: fork.runtimeConfig?.reasoningEffort,
      contextWindow: fork.runtimeConfig?.contextWindow,
      generation: fork.runtimeConfig?.generation,
      directories: fork.directories ?? undefined,
      worktreeSession: fork.worktreeSession,
    };
  } finally {
    // 独立 store 只为这一次读源 + 写副本，没有长活写入器；关掉释放协调器，避免泄漏。
    // この専用 store は今回の「fork 元の読み取り + コピーの書き込み」のためだけのもので、長く生きる書き込み役は無い。閉じてコーディネータを解放し、リークを防ぐ。
    const closeStartedAt = Date.now();
    await store.close();
    log('close_store', 'finished', {
      durationMs: Date.now() - closeStartedAt,
    });
  }
}
