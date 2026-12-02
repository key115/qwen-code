/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクトの自動メモリを整理（重複統合・分割・古い情報の修正）する
// 「ドリーム（dream）」の実行本体。dreamAgentPlanner.ts のサブエージェントを走らせ、その前後のファイル状態を
// スナップショットで比較して、変更の検証・削除操作の適用（dream-operations.ts）・インデックス（MEMORY.md）再構築・
// メタデータ記録・テレメトリ送信を行う。
// 主な呼び出し元: packages/core/src/memory/manager.ts の runDream()（自動実行）と runManualDream()（/dream 手動実行）、
// packages/cli/src/acp-integration/acpAgent.ts。スナップショット関連関数は user-dream.ts（ユーザーメモリ版）でも再利用される。

import * as fs from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import { listTrustedMemoryMarkdownFiles } from './trusted-memory-filesystem.js';
import { planManagedAutoMemoryDreamByAgent } from './dreamAgentPlanner.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildProjectMemoryIndexLocked,
} from './indexer.js';
import {
  markProjectMemoryIndexPendingLocked,
  updateProjectMemoryMetadata,
  withProjectMemoryCommit,
} from './project-commit.js';
import { ensureAutoMemoryScaffold } from './store.js';
import type { AutoMemoryType } from './types.js';
import { logMemoryDream, MemoryDreamEvent } from '../telemetry/index.js';
import * as path from 'node:path';
import {
  parseAutoMemoryTopicDocument,
  validateStructuredAutoMemoryDocument,
} from './scan.js';
import { scanMemoryMetadataMigrationCandidates } from './metadata-migration.js';
import {
  applyDreamOperations,
  type AppliedDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';

// 【補足】ドリーム 1 回の結果。作成・更新・削除・統合・分割・キーワード補完の件数と、更新されたメモリ種別。
export interface AutoMemoryDreamResult {
  touchedTopics: AutoMemoryType[];
  createdEntries: number;
  updatedEntries: number;
  deletedEntries: number;
  dedupedEntries: number;
  splitEntries: number;
  keywordBackfilled: number;
  /**
   * True when the on-disk corpus changed in ways the reported counters do
   * not cover: the dream agent holds a shell, so an unreported write or
   * delete never reaches the (agent-reported) counters, and MEMORY.md is
   * excluded from the snapshots entirely. Drives the fail-closed index
   * rebuild; the counters stay agent-attributed.
   *
   * 日本語
   * 報告されるカウンターでは捉えきれない形でディスク上のメモリ群が変わったときに true になります。
   * ドリーム用エージェントはシェルを使えるので、報告されない書き込みや削除は（エージェントの報告に基づく）
   * カウンターに反映されません。また MEMORY.md はスナップショットから完全に除外されています。
   * この値はフェイルクローズ（fail-closed、迷ったら安全側に倒す）なインデックス再構築を駆動します。
   * カウンター自体は引き続きエージェントの報告に基づきます。
   */
  hasFilesystemChanges?: boolean;
  systemMessage?: string;
}

// 【補足】スナップショット内の 1 ファイル分の情報。内容全文・メモリ種別・キーワード数・構造が有効かどうか。
export interface DreamSnapshotEntry {
  content: string;
  type?: AutoMemoryType;
  keywordCount: number;
  valid: boolean;
}

// 【補足】メモリルート配下の .md ファイル（MEMORY.md を除く）を読み、相対パス → DreamSnapshotEntry の Map を作る。
// ドリーム実行の前後で取得し、差分から何が変わったかを判定するために使う。
// 読めないファイル（ENOENT/EACCES）は除外し、パースに失敗しても valid=false として記録する。
export async function snapshotDreamFiles(
  memoryRoot: string,
  scope: 'project' | 'user' = 'project',
  owner?: ProjectMemoryOwner,
): Promise<Map<string, DreamSnapshotEntry>> {
  // Enumerate through the trusted helper every other memory scanner uses: a
  // directory named `*.md` or an unreadable file must not fail the whole
  // dream with EISDIR/EACCES, and a symlinked entry must never contribute
  // out-of-root bytes to the snapshot. Only the user-owned root may itself
  // be a symlink (dotfiles layout) — a symlinked in-repo project root is
  // refused, matching the scan and write paths.
  //
  // 日本語
  // 他のすべてのメモリスキャナーが使う信頼済みヘルパー経由で列挙します。`*.md` という名前のディレクトリや
  // 読めないファイルがあっても、EISDIR/EACCES でドリーム全体を失敗させてはいけません。また、シンボリックリンクの
  // エントリがルート外のデータをスナップショットに持ち込むことは決してあってはなりません。ルート自体が
  // シンボリックリンクでよいのはユーザー所有のルート（dotfiles 構成）だけで、リポジトリ内のプロジェクトルートが
  // シンボリックリンクなら拒否します。これはスキャンや書き込みの経路と同じ扱いです。
  const files = await listTrustedMemoryMarkdownFiles(
    memoryRoot,
    getMemoryRootTrustedAnchor(memoryRoot, owner),
    AUTO_MEMORY_INDEX_FILENAME,
    { followRootSymlink: scope === 'user' },
  );
  const snapshot = new Map<string, DreamSnapshotEntry>();
  await Promise.all(
    files.map(async ({ relativePath, resolvedPath }) => {
      let content: string;
      try {
        content = await fs.readFile(resolvedPath, 'utf-8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES') return;
        throw error;
      }

      let parsed: ReturnType<typeof parseAutoMemoryTopicDocument> = null;
      try {
        parsed = parseAutoMemoryTopicDocument(
          path.join(memoryRoot, relativePath),
          content,
          0,
          relativePath,
          scope,
        );
      } catch {
        parsed = null;
      }
      snapshot.set(relativePath, {
        content,
        type: parsed?.type,
        keywordCount: parsed?.keywords.length ?? 0,
        valid: validateStructuredAutoMemoryDocument(content).valid,
      });
    }),
  );
  return snapshot;
}

// 【補足】前後のスナップショットを比較し、作成・更新・削除の件数と、キーワードが 0 件から補われた件数
// （keywordBackfilled）、影響を受けたメモリ種別を数える。includedPaths を渡すとそのパスだけを数える
// （エージェントが報告した書き込み先に限定し、同時に起きた無関係な書き込みを含めないため）。
export function diffDreamSnapshots(
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
): {
  touchedTopics: AutoMemoryType[];
  createdEntries: number;
  updatedEntries: number;
  deletedEntries: number;
  keywordBackfilled: number;
} {
  let createdEntries = 0;
  let updatedEntries = 0;
  let deletedEntries = 0;
  let keywordBackfilled = 0;
  const touchedTopics = new Set<AutoMemoryType>();

  for (const [relativePath, entry] of after) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    const previous = before.get(relativePath);
    if (!previous) {
      createdEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
    } else if (previous.content !== entry.content) {
      updatedEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
      if (previous.keywordCount === 0 && entry.keywordCount > 0) {
        keywordBackfilled += 1;
      }
    }
  }
  for (const [relativePath, entry] of before) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    if (!after.has(relativePath)) {
      deletedEntries += 1;
      if (entry.type) touchedTopics.add(entry.type);
    }
  }

  return {
    touchedTopics: [...touchedTopics],
    createdEntries,
    updatedEntries,
    deletedEntries,
    keywordBackfilled,
  };
}

// 【補足】内容が変わった（または新規作成された）ファイルが、構造的に有効なメモリ文書かを検証し、
// 無効なものがあれば例外を投げてドリームを失敗させる。
export function validateDreamSnapshotChanges(
  before: Map<string, DreamSnapshotEntry>,
  after: Map<string, DreamSnapshotEntry>,
  includedPaths?: ReadonlySet<string>,
  options: { skipPreviouslyInvalid?: boolean } = {},
): void {
  for (const [relativePath, entry] of after) {
    if (includedPaths && !includedPaths.has(relativePath)) continue;
    const previous = before.get(relativePath);
    // A document already invalid before the run is not this run's failure —
    // skipping it keeps pre-existing junk (or a concurrent writer's
    // half-saved file) from failing every dream. Only the unfiltered pass
    // skips: a path the agent reported writing is held to the strict guard,
    // because repairing invalid documents is the dream's job.
    //
    // 日本語
    // 実行前からすでに無効だった文書は、この実行の失敗ではありません。それを飛ばすことで、以前からあるゴミ
    // （や、同時に書き込んでいる別プロセスの保存途中のファイル）のせいで毎回ドリームが失敗するのを防ぎます。
    // 飛ばすのはフィルターなしの検査のときだけです。エージェントが書き込んだと報告したパスには厳格な検査を
    // 適用します。無効な文書を修復するのはドリームの役目だからです。
    if (options.skipPreviouslyInvalid && previous && !previous.valid) {
      continue;
    }
    if (previous?.content !== entry.content && !entry.valid) {
      throw new Error(
        `Dream produced an invalid memory document: ${relativePath}`,
      );
    }
  }
}

// 【補足】エージェントが報告したファイルパス（絶対または相対）を、メモリルートからの POSIX 形式の相対パスに変換する。
// ルート外やルート自身を指すパスは除外する。
export function dreamRelativePaths(
  memoryRoot: string,
  filePaths: readonly string[],
): Set<string> {
  const relativePaths = new Set<string>();
  for (const filePath of filePaths) {
    const relativePath = path.relative(
      memoryRoot,
      path.resolve(memoryRoot, filePath),
    );
    if (
      relativePath !== '' &&
      relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath)
    ) {
      relativePaths.add(relativePath.split(path.sep).join('/'));
    }
  }
  return relativePaths;
}

// 【補足】エージェントによるドリームの実行と検証。手順:
// 1. 前回の残骸の `.dream-operations.json` を削除し、実行前スナップショット（before）を取る
// 2. planManagedAutoMemoryDreamByAgent() でエージェントを実行（失敗時はマニフェストを消して再スロー）
// 3. 実行後スナップショット（written）を取り、報告されたパスを厳格に、全変更を緩く（以前から無効なものは除外）検証
// 4. プロジェクトメモリのロック内で削除操作を適用し、削除があればインデックスを再構築
// 5. 最終スナップショット（after）と比較して件数を集計し、結果を返す
// どこかで例外が起きた場合もマニフェストを削除してから再スローする。
async function runDreamByAgent(
  projectRoot: string,
  config: Config,
  abortSignal?: AbortSignal,
  options: {
    suppressChatRecording?: boolean;
    projectMemoryOwner?: ProjectMemoryOwner;
  } = {},
): Promise<AutoMemoryDreamResult> {
  const owner = options.projectMemoryOwner;
  const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
  await fs.rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), {
    force: true,
  });
  const before = await snapshotDreamFiles(memoryRoot, 'project', owner);
  let result;
  try {
    result = await planManagedAutoMemoryDreamByAgent(
      config,
      projectRoot,
      abortSignal,
      options,
    );
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
  let operations: AppliedDreamOperations;
  let after: Map<string, DreamSnapshotEntry>;
  try {
    const written = await snapshotDreamFiles(memoryRoot, 'project', owner);
    const writtenPaths = dreamRelativePaths(
      memoryRoot,
      result.filesWritten ?? result.filesTouched,
    );
    validateDreamSnapshotChanges(before, written, writtenPaths);
    // Fail closed on the filesystem, not the agent's self-report: the dream
    // agent holds a shell, so a write it does not report (a heredoc with
    // broken frontmatter, an `rm`) still lands on disk. Validate every
    // document whose content changed, not only the reported paths — this
    // must fire BEFORE applyDreamOperations unlinks the merge sources.
    //
    // 日本語
    // エージェントの自己申告ではなく、ファイルシステムの実態に基づいてフェイルクローズにします。ドリーム用
    // エージェントはシェルを使えるので、報告しない書き込み（フロントマターが壊れた heredoc や `rm` など）も
    // ディスクに反映されます。報告されたパスだけでなく、内容が変わったすべての文書を検証します。
    // この検証は、applyDreamOperations が統合元のファイルを削除する「前」に実行しなければなりません。
    validateDreamSnapshotChanges(before, written, undefined, {
      skipPreviouslyInvalid: true,
    });
    abortSignal?.throwIfAborted();
    operations = await withProjectMemoryCommit(
      memoryRoot,
      async () => {
        const applied = await applyDreamOperations(
          memoryRoot,
          before,
          abortSignal,
          () => markProjectMemoryIndexPendingLocked(memoryRoot, owner),
        );
        if (applied.deletedPaths.length > 0) {
          await rebuildProjectMemoryIndexLocked(memoryRoot, owner);
        }
        return applied;
      },
      owner,
    );
    after = await snapshotDreamFiles(memoryRoot, 'project', owner);
    for (const deletedPath of operations.deletedPaths) {
      writtenPaths.add(deletedPath);
    }
    // The reported counters keep the agent-reported filter (unattributed
    // concurrent writes must not count as the dream's work), but the
    // rebuild gate needs the unfiltered diff.
    //
    // 日本語
    // 報告するカウンターには、エージェントの報告に基づくフィルターを残します（出所の分からない同時書き込みを
    // ドリームの成果として数えてはいけないため）。一方、再構築するかどうかの判定にはフィルターなしの差分が必要です。
    const changes = diffDreamSnapshots(before, after, writtenPaths);
    const observed = diffDreamSnapshots(before, after);
    return {
      ...changes,
      dedupedEntries: operations.dedupedEntries,
      splitEntries: operations.splitEntries,
      hasFilesystemChanges:
        observed.createdEntries +
          observed.updatedEntries +
          observed.deletedEntries >
          0 ||
        // MEMORY.md is the snapshots' excluded filename, so the diff can
        // never see a hand-written index; its rebuild trigger comes from
        // the reported write set.
        //
        // 日本語
        // MEMORY.md はスナップショットから除外されるファイル名なので、差分では手書きされたインデックスを
        // 検出できません。その再構築のきっかけは、報告された書き込み先の集合から得ます。
        writtenPaths.has(AUTO_MEMORY_INDEX_FILENAME),
      systemMessage: `Managed auto-memory dream (agent): ${
        result.finalText
          ? result.finalText.trim().slice(0, 300)
          : `updated ${result.filesTouched.length} file(s)`
      }`,
    };
  } catch (error) {
    await fs
      .rm(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME), { force: true })
      .catch(() => {});
    throw error;
  }
}

// 【補足】プロジェクトのドリームの公開エントリーポイント。手順:
// 1. スキャフォールドを用意し、config が無ければ例外（フォークしたエージェントの実行に必要）
// 2. 手動実行で、メタデータ移行（metadata migration）が保留中なら、整理せずにスキップ結果を返す
// 3. runDreamByAgent() で整理を実行
// 4. 中断済みならインデックスを再構築せずに返す。変更があれば MEMORY.md を再構築
// 5. recordMetadata 指定時はメタデータを更新し、テレメトリ（logMemoryDream）を送信する
export async function runManagedAutoMemoryDream(
  projectRoot: string,
  now = new Date(),
  config?: Config,
  abortSignal?: AbortSignal,
  options: {
    trigger?: 'auto' | 'manual';
    projectMemoryOwner?: ProjectMemoryOwner;
    recordMetadata?: boolean;
    suppressChatRecording?: boolean;
    // Manual runs pass the session so the metadata's same-session dedupe
    // (lastDreamSessionId / recentSessionIdsSinceDream) suppresses a
    // redundant auto-dream right after, matching writeDreamManualRunToMetadata.
    //
    // 日本語
    // 手動実行ではセッションを渡します。これによりメタデータの同一セッション重複排除
    // （lastDreamSessionId / recentSessionIdsSinceDream）が働き、直後の冗長な自動ドリームを抑止します。
    // writeDreamManualRunToMetadata と同じ動作です。
    sessionId?: string;
    // Filled in by MemoryManager, which owns migrationStallCountByDomain. The
    // manual migration gate below has to honour the same stall exemption the
    // scheduled gates do, or a migration that gave up for this session would
    // keep refusing /dream while pointing the user at it.
    //
    // 日本語
    // migrationStallCountByDomain を管理する MemoryManager が設定します。下の手動実行用の移行ゲートは、
    // スケジュール実行のゲートと同じ「停滞時の除外」を守らなければなりません。さもないと、このセッションで
    // 諦めた移行が、ユーザーにその移行を案内しながら /dream を拒否し続けてしまいます。
    migrationStalled?: boolean;
  } = {},
): Promise<AutoMemoryDreamResult> {
  const owner = options.projectMemoryOwner ?? config?.getProjectMemoryOwner?.();
  await ensureAutoMemoryScaffold(projectRoot, now, owner);
  const t0 = Date.now();

  if (!config) {
    throw new Error(
      'Managed auto-memory dream requires config for forked-agent execution.',
    );
  }

  if (
    options.trigger === 'manual' &&
    // A stalled migration (MIGRATION_STALL_LIMIT) never drains its candidates,
    // so it must not suppress consolidation forever — the same exemption the
    // scheduled project/user gates in MemoryManager carry.
    //
    // 日本語
    // 停滞した移行（MIGRATION_STALL_LIMIT）は候補を消化しきれないので、整理を永久に止めてはいけません。
    // MemoryManager のスケジュール実行用のプロジェクト/ユーザーのゲートと同じ除外です。
    !options.migrationStalled &&
    // In structured mode the migration this message points at can never be
    // scheduled (scheduleMetadataMigration short-circuits 'complete') and
    // the mode cannot regress to legacy inside the process, so the gate's
    // remedy would be a dead end. The sibling schedulers deliberately skip
    // this gate in structured mode too. Opting out of the structured protocol
    // is the same dead end one step earlier: the migration is never scheduled
    // at all, so pointing the user at it points at nothing.
    //
    // 日本語
    // structured モードでは、このメッセージが案内する移行は決してスケジュールされません
    // （scheduleMetadataMigration は 'complete' で即座に終わります）。また、プロセス内でモードが legacy に
    // 戻ることもないので、ゲートが示す対処法は行き止まりになります。兄弟のスケジューラーも、structured モードでは
    // 意図的にこのゲートを飛ばします。構造化プロトコルを無効にしている場合も、一歩手前で同じ行き止まりです。
    // 移行そのものが一切スケジュールされないので、ユーザーに案内しても何も指していないことになります。
    config.getStructuredMemoryRecallEnabled() &&
    config.getMemoryRecallMode() !== 'structured' &&
    (
      await scanMemoryMetadataMigrationCandidates(
        getAutoMemoryRoot(projectRoot, owner),
        'project',
        abortSignal,
        owner,
      )
    ).length > 0
  ) {
    return {
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage:
        'Managed auto-memory dream skipped: memory metadata migration is pending.',
    };
  }

  const agentResult = await runDreamByAgent(projectRoot, config, abortSignal, {
    suppressChatRecording: options.suppressChatRecording,
    projectMemoryOwner: owner,
  });
  // Cancel-aware ordering:
  //   1. If aborted before this point, return the agent's partial result
  //      WITHOUT rebuilding the index — index rebuild can be expensive
  //      and re-running a cancelled dream cycle next time will rebuild
  //      against the latest topic files anyway.
  //   2. If still alive, deterministically rebuild the generated index.
  // Scheduler-gating metadata (`lastDreamAt`, `lastDreamSessionId`,
  // `lastDreamTouchedTopics`, `lastDreamStatus`) is intentionally NOT
  // written here — `MemoryManager.runDream` owns the atomic
  // status-flip + metadata-write sequence to close the cancel race
  // window where a writeFile finishing concurrently with a cancel
  // could persist gating metadata for a record the manager is about
  // to mark `'cancelled'`.
  //
  // 日本語
  // 中断を考慮した順序:
  //   1. この時点までに中断されていたら、インデックスを再構築せずにエージェントの部分的な結果を返します。
  //      インデックスの再構築はコストが高いことがあり、中断されたドリームを次回やり直すときに、
  //      最新のトピックファイルに対してどのみち再構築されます。
  //   2. まだ中断されていなければ、生成されるインデックスを決定的に再構築します。
  // スケジューラーの判定に使うメタデータ（`lastDreamAt`、`lastDreamSessionId`、`lastDreamTouchedTopics`、
  // `lastDreamStatus`）は、意図的にここでは書き込みません。`MemoryManager.runDream` が、状態の切り替えと
  // メタデータ書き込みを不可分（atomic）な一連の処理として受け持ちます。これにより、キャンセルと同時に
  // writeFile が完了して、マネージャーが `'cancelled'` にしようとしている記録の判定用メタデータが
  // 保存されてしまう、という競合の隙間を塞ぎます。
  if (abortSignal?.aborted) return agentResult;
  // Deleting a file whose frontmatter cannot be parsed yields no touched
  // topic, so gating on touchedTopics alone would skip the rebuild and leave
  // MEMORY.md pointing at deleted files (and record the run as a noop).
  //
  // 日本語
  // フロントマターをパースできないファイルを削除しても、touchedTopics には何も入りません。そのため
  // touchedTopics だけで判定すると再構築を飛ばしてしまい、MEMORY.md が削除済みのファイルを指したままになります
  // （さらに、その実行を noop として記録してしまいます）。
  const hasChanges =
    agentResult.createdEntries +
      agentResult.updatedEntries +
      agentResult.deletedEntries >
      0 ||
    agentResult.touchedTopics.length > 0 ||
    agentResult.hasFilesystemChanges === true;
  if (hasChanges) {
    await rebuildManagedAutoMemoryIndex(projectRoot, owner);
  }
  if (options.recordMetadata) {
    await updateDreamMetadataResult(
      projectRoot,
      now,
      agentResult.touchedTopics,
      options.sessionId,
      hasChanges,
      owner,
    );
  }

  logMemoryDream(
    config,
    new MemoryDreamEvent({
      trigger: options.trigger ?? 'auto',
      status: hasChanges ? 'updated' : 'noop',
      deduped_entries: agentResult.dedupedEntries,
      created_entries: agentResult.createdEntries,
      updated_entries: agentResult.updatedEntries,
      deleted_entries: agentResult.deletedEntries,
      split_entries: agentResult.splitEntries,
      keyword_backfilled: agentResult.keywordBackfilled,
      touched_topics: agentResult.touchedTopics,
      duration_ms: Date.now() - t0,
    }),
  );
  return agentResult;
}

// 【補足】メタデータに最終ドリーム時刻・更新トピック・状態を記録する。より新しい記録があれば上書きしない。
// sessionId があれば、そのセッションを最終ドリームのセッションとし、以降のセッション一覧を空にする
// （スケジューラーが同一セッションで再度自動ドリームを走らせないため）。失敗しても無視する（ベストエフォート）。
async function updateDreamMetadataResult(
  projectRoot: string,
  now: Date,
  touchedTopics: AutoMemoryType[],
  sessionId?: string,
  hasChanges = touchedTopics.length > 0,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  try {
    await updateProjectMemoryMetadata(
      projectRoot,
      now,
      (metadata) => {
        const iso = now.toISOString();
        if (metadata.lastDreamAt && metadata.lastDreamAt > iso) return;
        metadata.lastDreamAt = iso;
        metadata.lastDreamTouchedTopics = touchedTopics;
        metadata.lastDreamStatus = hasChanges ? 'updated' : 'noop';
        if (sessionId !== undefined) {
          metadata.lastDreamSessionId = sessionId;
          metadata.recentSessionIdsSinceDream = [];
        }
      },
      owner,
    );
  } catch {
    // Best-effort metadata bump.
    // メタデータの更新はベストエフォート（失敗しても無視）です。
  }
}

/**
 * Record that the user manually ran /dream. Called from the CLI command's
 * onComplete callback after the main agent turn finishes writing memory files.
 * Writes lastDreamAt, lastDreamSessionId, and resets recentSessionIdsSinceDream
 * so that the scheduler's same-session dedupe check prevents a redundant
 * auto-dream from firing in the same session.
 *
 * 日本語
 * ユーザーが /dream を手動で実行したことを記録します。メインエージェントのターンがメモリファイルの書き込みを
 * 終えた後、CLI コマンドの onComplete コールバックから呼ばれます。lastDreamAt と lastDreamSessionId を書き込み、
 * recentSessionIdsSinceDream をリセットします。これにより、スケジューラーの同一セッション重複排除チェックが働き、
 * 同じセッションで冗長な自動ドリームが起動するのを防ぎます。
 * 【補足】実際には packages/core/src/memory/manager.ts の writeDreamManualRun() 経由で呼ばれる。
 */
export async function writeDreamManualRunToMetadata(
  projectRoot: string,
  sessionId: string,
  now = new Date(),
  owner?: ProjectMemoryOwner,
): Promise<void> {
  return updateDreamMetadataResult(
    projectRoot,
    now,
    [],
    sessionId,
    false,
    owner,
  );
}
