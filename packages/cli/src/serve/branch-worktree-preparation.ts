/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションを「分岐（branch）」して新しい git worktree
// 上で続きを実行する機能の、準備処理とクラッシュ復旧を担う。
// - worktree 作成は複数ステップ（worktree 作成 → マーカー作成 → サイドカー作成 → 分岐実行）
//   にまたがるため、途中でデーモンが落ちても後片付けできるよう、進行状況を
//   「ジャーナル」ファイル（.branch-worktree-<sessionId>.json）にフェーズとして記録する
//   （データベースの WAL / 先行書き込みログに近い考え方）。
// - 呼び出し元:
//   - packages/cli/src/serve/routes/session.ts のセッション分岐ルート:
//     resolveBranchWorktreeBaseCheckout / isBranchWorktreeCreationSupported で可否判定し、
//     createBranchWorktreeJournal / updateBranchWorktreeJournal で進捗を記録する
//   - packages/cli/src/serve/routes/workspace-git.ts: worktree 分岐が可能かを UI に返す
//   - packages/cli/src/serve/run-qwen-serve.ts: 起動時に recoverBranchWorktreePreparations
//     で前回の中断した準備を復旧・掃除する
// ファイル操作は O_EXCL / O_NOFOLLOW・inode 照合・fsync を多用し、シンボリックリンク攻撃や
// 競合、電源断に対して堅牢にしている。

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  readWorktreeSessionMarker,
  worktreeBranchForSlug,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  clearWorktreeSessionDurable,
  readWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  assertWorktreeRootContainment,
  getWorktreeRootPrefixes,
  parseWorktreeRoot,
  validateWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import { isWithinRoot } from '../config/path-comparison.js';

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する。
const execFileAsync = promisify(execFile);
// 【補足】ジャーナルファイルの最大サイズ。読み込み時にこれを超えたら不正とみなす。
const BRANCH_WORKTREE_JOURNAL_MAX_BYTES = 64 * 1024;

// 【補足】分岐元のチェックアウト情報（resolveBranchWorktreeBaseCheckout の戻り値）。
// - repoTop: メインリポジトリのトップディレクトリ（実パス）
// - checkoutCwd: 分岐元セッションが実際に動いているチェックアウト（worktree の場合あり）
// - headCommit: 分岐の起点となる HEAD のコミット
// - branch: 現在のブランチ名（detached なら 'HEAD'）
export interface BranchWorktreeBaseCheckout {
  repoTop: string;
  checkoutCwd: string;
  headCommit: string;
  branch: string;
}

// 【補足】準備処理の進行フェーズ。おおむね上から順に進む:
//   planned → worktree-created → marker-created → sidecar-ready → mutation-dispatched
// 失敗・中断時の後片付けは cleanup-intent → worktree-removed →
// branch-deleted / branch-preserved（終端）と進む。
// 復旧処理（recoverBranchWorktreePreparations）はこのフェーズを見て何をすべきか判断する。
export type BranchWorktreePreparationPhase =
  | 'planned'
  | 'worktree-created'
  | 'marker-created'
  | 'sidecar-ready'
  | 'mutation-dispatched'
  | 'cleanup-intent'
  | 'worktree-removed'
  | 'branch-deleted'
  | 'branch-preserved';

// 【補足】ジャーナルファイルの中身（JSON）。ownerToken/pid/hostname は「どのプロセスが
// 書いたか」を識別し、復旧時に所有者がまだ生きているか判定するのに使う。
// markerCreated / sidecarCreated は「自分が作ったリソースか」を記録し、
// 他者のリソースを誤って消さないための根拠になる。
export interface BranchWorktreePreparationJournal {
  version: 1;
  ownerToken: string;
  pid: number;
  hostname: string;
  createdAt: string;
  targetSessionId: string;
  slug: string;
  worktreePath: string;
  /** Repository-relative worktree root used at preparation time. Absent on
   * journals from older builds, which fall back to the active root.
   * （準備時に使ったリポジトリ相対の worktree ルート。古いビルドのジャーナルには
   * 無く、その場合は現在有効なルートにフォールバックする） */
  worktreeRoot?: string;
  worktreeBranch: string;
  repoTop: string;
  baseCommit: string;
  sidecarPath: string;
  markerCreated: boolean;
  sidecarCreated: boolean;
  phase: BranchWorktreePreparationPhase;
  /** Repo-relative paths the dirty carry applied; the rollback gate
   * exempts exactly these. Absent on journals from older builds.
   * （未コミット変更の持ち越し（dirty carry）で適用したリポジトリ相対パス。
   * ロールバック時の安全チェックはちょうどこれらのパスだけを例外扱いする。
   * 古いビルドのジャーナルには無い）
   * 【補足】持ち越したファイルは「worktree が汚れている」判定から除外しないと、
   * 自分で持ち込んだ変更のせいで worktree の削除が拒否されてしまう。 */
  carriedPaths?: string[];
}

// 【補足】ジャーナル読み込み時のフェーズ値検証（isPreparationJournal）に使う許可リスト。
const PREPARATION_PHASES = new Set<BranchWorktreePreparationPhase>([
  'planned',
  'worktree-created',
  'marker-created',
  'sidecar-ready',
  'mutation-dispatched',
  'cleanup-intent',
  'worktree-removed',
  'branch-deleted',
  'branch-preserved',
]);

// 【補足】ディレクトリ自体を fsync し、ファイルの作成・リネーム・削除（ディレクトリ
// エントリーの変更）を電源断後も確実に残す。Windows ではディレクトリを開いて
// sync できないため、エラーは無視する。
async function fsyncDirectory(directory: string): Promise<void> {
  try {
    const handle = await fs.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
}

// 【補足】lstat（シンボリックリンクを辿らない）で存在確認する。ENOENT のみ false、
// 権限エラーなどそれ以外は例外として投げ直す（「不明」を「無い」と誤判定しないため）。
async function pathExists(filePath: string): Promise<boolean> {
  return await fs
    .lstat(filePath)
    .then(() => true)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
}

// 【補足】新規ファイルを安全に排他作成して書き込む。手順:
//   1. O_CREAT|O_EXCL（既存なら失敗）+ O_NOFOLLOW（シンボリックリンクなら失敗）、
//      パーミッション 0600 で開く
//   2. 開いたものが通常ファイルでハードリンク数 1 であることを確認
//   3. 書き込み → fsync
//   4. パスを lstat し直し、dev/ino（デバイス番号・inode 番号）が開いたファイルと同じか確認
//      （途中でパスが差し替えられていないことの検証）
//   5. 失敗した場合は、自分が作ったファイル（inode が一致するもの）だけを削除する
async function writeExclusiveFile(
  filePath: string,
  contents: string,
): Promise<void> {
  const handle = await fs.open(
    filePath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let openedStat: Awaited<ReturnType<typeof handle.stat>> | undefined;
  let completed = false;
  try {
    openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.nlink !== 1) {
      throw new Error('Branch worktree journal must be a regular file');
    }
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    const finalStat = await fs.lstat(filePath);
    if (
      !finalStat.isFile() ||
      finalStat.nlink !== 1 ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      throw new Error('Branch worktree journal path changed');
    }
    completed = true;
  } finally {
    await handle.close();
    if (!completed && openedStat) {
      await fs
        .lstat(filePath)
        .then(async (pathStat) => {
          if (
            pathStat.isFile() &&
            pathStat.nlink === 1 &&
            pathStat.dev === openedStat!.dev &&
            pathStat.ino === openedStat!.ino
          ) {
            await fs.unlink(filePath);
          }
        })
        .catch(() => {});
    }
  }
}

// 【補足】ジャーナルを厳格に読み込む。lstat → O_NOFOLLOW で open → fstat → 読み込み →
// 再 lstat と、各段階で「通常ファイル・ハードリンク 1・同じ inode・上限サイズ以下」を
// 確認し、TOCTOU（確認と使用の間の差し替え）攻撃や巨大ファイルを拒否する。
// 上限 +1 バイトのバッファで読み、上限を超えて読めたらサイズ超過と判断する。
async function readStrictFile(filePath: string): Promise<string> {
  const pathStat = await fs.lstat(filePath);
  if (!pathStat.isFile() || pathStat.nlink !== 1) {
    throw new Error('Branch worktree journal must be a regular file');
  }
  const handle = await fs.open(
    filePath,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
  );
  try {
    const openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      openedStat.nlink !== 1 ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino ||
      openedStat.size > BRANCH_WORKTREE_JOURNAL_MAX_BYTES
    ) {
      throw new Error('Branch worktree journal path changed');
    }
    const buffer = Buffer.alloc(BRANCH_WORKTREE_JOURNAL_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > BRANCH_WORKTREE_JOURNAL_MAX_BYTES) {
      throw new Error('Branch worktree journal is too large');
    }
    const contents = buffer.subarray(0, bytesRead).toString('utf8');
    const finalStat = await fs.lstat(filePath);
    if (
      !finalStat.isFile() ||
      finalStat.nlink !== 1 ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      throw new Error('Branch worktree journal path changed');
    }
    return contents;
  } finally {
    await handle.close();
  }
}

// 【補足】ジャーナルはサイドカー（worktree セッション情報ファイル）と同じディレクトリ
// （chats ディレクトリ）に `.branch-worktree-<分岐先セッションID>.json` として置く。
export function getBranchWorktreeJournalPath(
  sidecarPath: string,
  targetSessionId: string,
): string {
  return path.join(
    path.dirname(sidecarPath),
    `.branch-worktree-${targetSessionId}.json`,
  );
}

// 【補足】準備開始時に 'planned' フェーズのジャーナルを新規作成する
// （routes/session.ts から worktree 作成の前に呼ばれる）。ownerToken はランダム UUID で、
// 以降の更新時に「自分が作ったジャーナルか」を確認するのに使う。
// ディレクトリは 0700、ファイルは 0600 で作成し、他ユーザーから読めないようにする。
export async function createBranchWorktreeJournal(args: {
  journalPath: string;
  targetSessionId: string;
  slug: string;
  worktreePath: string;
  worktreeRoot?: string;
  worktreeBranch: string;
  repoTop: string;
  baseCommit: string;
  sidecarPath: string;
}): Promise<BranchWorktreePreparationJournal> {
  const normalizedRoot =
    args.worktreeRoot !== undefined
      ? parseWorktreeRoot(args.worktreeRoot).normalized
      : undefined;
  const journal: BranchWorktreePreparationJournal = {
    version: 1,
    ownerToken: crypto.randomUUID(),
    pid: process.pid,
    hostname: os.hostname(),
    createdAt: new Date().toISOString(),
    targetSessionId: args.targetSessionId,
    slug: args.slug,
    worktreePath: args.worktreePath,
    ...(normalizedRoot !== undefined ? { worktreeRoot: normalizedRoot } : {}),
    worktreeBranch: args.worktreeBranch,
    repoTop: args.repoTop,
    baseCommit: args.baseCommit,
    sidecarPath: args.sidecarPath,
    markerCreated: false,
    sidecarCreated: false,
    phase: 'planned',
  };
  await fs.mkdir(path.dirname(args.journalPath), {
    recursive: true,
    mode: 0o700,
  });
  await writeExclusiveFile(args.journalPath, `${JSON.stringify(journal)}\n`);
  await fsyncDirectory(path.dirname(args.journalPath));
  return journal;
}

// 【補足】ジャーナルのフェーズを進める。手順:
//   1. ディスク上の内容を厳格に読み、メモリ上の current と各フィールド（carriedPaths 以外）が一致するか確認
//      （別プロセスに書き換えられていたら所有権が変わったとみなして例外）
//   2. 新しいフェーズを設定し、markerCreated / sidecarCreated はフェーズに応じて
//      true に「だけ」更新する（一度 true になったら戻らない）
//   3. 一時ファイルに排他作成で書き込み → rename で原子的に置き換え → ディレクトリを fsync
// 戻り値の新しいジャーナルを呼び出し側が次回の current として使う。
export async function updateBranchWorktreeJournal(
  journalPath: string,
  current: BranchWorktreePreparationJournal,
  phase: BranchWorktreePreparationPhase,
): Promise<BranchWorktreePreparationJournal> {
  const onDisk = JSON.parse(
    await readStrictFile(journalPath),
  ) as BranchWorktreePreparationJournal;
  if (
    onDisk.version !== 1 ||
    onDisk.ownerToken !== current.ownerToken ||
    onDisk.pid !== current.pid ||
    onDisk.hostname !== current.hostname ||
    onDisk.createdAt !== current.createdAt ||
    onDisk.targetSessionId !== current.targetSessionId ||
    onDisk.slug !== current.slug ||
    onDisk.worktreePath !== current.worktreePath ||
    onDisk.worktreeRoot !== current.worktreeRoot ||
    onDisk.worktreeBranch !== current.worktreeBranch ||
    onDisk.repoTop !== current.repoTop ||
    onDisk.baseCommit !== current.baseCommit ||
    onDisk.sidecarPath !== current.sidecarPath ||
    onDisk.markerCreated !== current.markerCreated ||
    onDisk.sidecarCreated !== current.sidecarCreated ||
    onDisk.phase !== current.phase
  ) {
    throw new Error('Branch worktree journal ownership changed');
  }
  const next = {
    ...current,
    phase,
    markerCreated:
      current.markerCreated ||
      phase === 'marker-created' ||
      phase === 'sidecar-ready' ||
      phase === 'mutation-dispatched',
    sidecarCreated:
      current.sidecarCreated ||
      phase === 'sidecar-ready' ||
      phase === 'mutation-dispatched',
  };
  const tempPath = `${journalPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeExclusiveFile(tempPath, `${JSON.stringify(next)}\n`);
  try {
    await fs.rename(tempPath, journalPath);
    await fsyncDirectory(path.dirname(journalPath));
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
  return next;
}

// 【補足】ジャーナルを削除し、ディレクトリを fsync して削除を永続化する。
// 既に無い（ENOENT）場合は成功扱い（冪等）。
export async function clearBranchWorktreeJournalDurable(
  journalPath: string,
): Promise<void> {
  await fs.unlink(journalPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await fsyncDirectory(path.dirname(journalPath)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );
}

// 【補足】終端フェーズに達した準備のメタデータ（サイドカーとジャーナル）を片付ける。
// サイドカーは自分が作ったもの（sidecarCreated）だけ消す。作っていないのに存在する
// 場合は所有者不明として警告し、ジャーナルも残して手動対応に回す。
async function clearTerminalMetadata(
  journalPath: string,
  journal: BranchWorktreePreparationJournal,
  warn?: (message: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  if (journal.sidecarCreated) {
    await clearWorktreeSessionDurable(journal.sidecarPath);
  } else if (await pathExists(journal.sidecarPath)) {
    warn?.('branch worktree recovery sidecar ownership is unknown', {
      targetSessionId: journal.targetSessionId,
    });
    return;
  }
  await clearBranchWorktreeJournalDurable(journalPath);
}

// 【補足】chats ディレクトリごとに実行中の復旧処理の Promise を保持し、同じディレクトリに
// 対する並行した復旧呼び出しを 1 つにまとめる（二重に後片付けしないため）。
const recoveryByChatsDir = new Map<string, Promise<void>>();
// 【補足】作成から 2 分未満のジャーナルは「まだ準備中かもしれない」ので復旧対象にしない。
const RECOVERY_REQUEST_AGE_MS = 2 * 60_000;

// 【補足】ジャーナルを書いたプロセスがまだ生きているか。別ホストなら確認できないので
// 安全側に倒して「生きている」とみなす。process.kill(pid, 0) はシグナルを送らず存在確認
// だけを行い、ESRCH（該当プロセス無し）なら死んでいる。EPERM などは生きている扱い。
function ownerProcessIsAlive(journal: BranchWorktreePreparationJournal) {
  if (journal.hostname !== os.hostname()) return true;
  try {
    process.kill(journal.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// 【補足】JSON.parse した値がジャーナルとして妥当かを検証する型ガード。
// 戻り値型 `value is X` は TypeScript の「型述語（type predicate）」で、true を返した
// 分岐では value が X 型に絞り込まれる。ディスク上のファイルは改ざんされうるので、
// UUID（v4）形式、絶対パス、コミットハッシュ（40〜64 桁の 16 進）、slug の妥当性などを
// 一つずつ確認する。
function isPreparationJournal(
  value: unknown,
): value is BranchWorktreePreparationJournal {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['version'] === 1 &&
    typeof record['ownerToken'] === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      record['ownerToken'],
    ) &&
    typeof record['pid'] === 'number' &&
    Number.isInteger(record['pid']) &&
    record['pid'] > 0 &&
    typeof record['hostname'] === 'string' &&
    typeof record['createdAt'] === 'string' &&
    typeof record['targetSessionId'] === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      record['targetSessionId'],
    ) &&
    typeof record['slug'] === 'string' &&
    GitWorktreeService.validateUserWorktreeSlug(record['slug']) === null &&
    typeof record['worktreePath'] === 'string' &&
    path.isAbsolute(record['worktreePath']) &&
    (record['worktreeRoot'] === undefined ||
      (typeof record['worktreeRoot'] === 'string' &&
        validateWorktreeRoot(record['worktreeRoot']) === undefined)) &&
    typeof record['worktreeBranch'] === 'string' &&
    typeof record['repoTop'] === 'string' &&
    path.isAbsolute(record['repoTop']) &&
    typeof record['baseCommit'] === 'string' &&
    /^[0-9a-f]{40,64}$/i.test(record['baseCommit']) &&
    typeof record['sidecarPath'] === 'string' &&
    path.isAbsolute(record['sidecarPath']) &&
    typeof record['markerCreated'] === 'boolean' &&
    typeof record['sidecarCreated'] === 'boolean' &&
    typeof record['phase'] === 'string' &&
    PREPARATION_PHASES.has(record['phase'] as BranchWorktreePreparationPhase) &&
    (record['carriedPaths'] === undefined ||
      (Array.isArray(record['carriedPaths']) &&
        record['carriedPaths'].every((x) => typeof x === 'string')))
  );
}

// 【補足】デーモン起動時（run-qwen-serve.ts）に、前回中断された worktree 準備を復旧・掃除する。
// 各ジャーナルについて概ね次の順で判断する:
//   1. 読み込み・形式検証に失敗 → 警告してファイルは残す
//   2. パス・リポジトリ・ブランチ名などの同一性が一致しない → 警告してスキップ
//   3. 分岐先セッションが既に存在する → 準備は成功済みなのでジャーナルだけ消す
//      （自分が作っていないサイドカーが存在する場合は所有者不明として警告しスキップ）
//   4. 終端フェーズ（branch-deleted / branch-preserved）→ メタデータを片付ける
//   5. mutation-dispatched → 結果不明なのでリソースは残す
//   6. 新しすぎる / 所有プロセスが生存中 → まだ進行中かもしれないので触らない
//   7. planned → worktree が無ければジャーナル削除、あれば残す
//   8. worktree-removed → ブランチの後始末（削除 or 保持）だけ行う
//   9. それ以外 → 使用中でなければ cleanup-intent に進め、worktree を削除して
//      ブランチを後始末し、メタデータを片付ける
// assertGenerationOpen はデーモンの世代（再起動・停止中でないか）を確認するフックで、
// 破壊的操作の直前に呼んで、停止処理と競合しないようにする。
// 戻り値は Promise で、同じ chats ディレクトリへの並行呼び出しは同じ Promise を共有する。
export function recoverBranchWorktreePreparations(args: {
  workspaceCwd: string;
  sessionService: SessionService;
  worktreeRoot?: string;
  assertGenerationOpen?: () => void;
  isWorktreeOccupied?: (worktreePath: string) => boolean;
  warn?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<void> {
  // 【補足】ダミーのセッション ID でサイドカーのパスを求め、その親ディレクトリを
  // chats ディレクトリとして得る（ディレクトリを直接返す API が無いための工夫）。
  const probeSidecar = args.sessionService.getWorktreeSessionPath(
    '00000000-0000-4000-8000-000000000000',
  );
  const chatsDir = path.dirname(probeSidecar);
  const current = recoveryByChatsDir.get(chatsDir);
  if (current) return current;
  // 【補足】即時実行の async 関数（IIFE）で復旧処理本体を Promise 化し、終了時
  // （finally）に Map から外す。
  const recovery = (async () => {
    const entries = await fs.readdir(chatsDir).catch(() => []);
    if (!entries.some((name) => name.startsWith('.branch-worktree-'))) return;
    let fallbackRootError: string | undefined;
    try {
      parseWorktreeRoot(args.worktreeRoot);
    } catch (error) {
      fallbackRootError =
        error instanceof Error ? error.message : String(error);
    }
    const workspaceCwd = await fs.realpath(args.workspaceCwd).catch(() => null);
    const discoveredRepoTop = workspaceCwd
      ? await new GitWorktreeService(workspaceCwd)
          .getRepoTopLevel()
          .catch(() => null)
      : null;
    const runtimeRepoTop = discoveredRepoTop
      ? await fs.realpath(discoveredRepoTop).catch(() => null)
      : null;
    if (runtimeRepoTop === null) {
      args.warn?.('branch worktree recovery workspace is unavailable', {
        workspace: args.workspaceCwd,
      });
      return;
    }
    for (const name of entries) {
      if (!/^\.branch-worktree-[0-9a-f-]{36}\.json$/i.test(name)) continue;
      args.assertGenerationOpen?.();
      const journalPath = path.join(chatsDir, name);
      let journal: BranchWorktreePreparationJournal;
      try {
        const parsed: unknown = JSON.parse(await readStrictFile(journalPath));
        if (!isPreparationJournal(parsed)) throw new Error('invalid shape');
        journal = parsed;
      } catch (error) {
        args.warn?.('invalid branch worktree recovery journal preserved', {
          journalPath,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const effectiveRoot =
        journal.worktreeRoot !== undefined
          ? parseWorktreeRoot(journal.worktreeRoot)
          : parseWorktreeRoot(undefined);
      if (effectiveRoot === undefined) {
        args.warn?.('branch worktree recovery skipped: invalid worktree.root', {
          workspace: args.workspaceCwd,
          targetSessionId: journal.targetSessionId,
          error: fallbackRootError,
        });
        continue;
      }
      const expectedJournalPath = getBranchWorktreeJournalPath(
        journal.sidecarPath,
        journal.targetSessionId,
      );
      const worktreeService = new GitWorktreeService(runtimeRepoTop, {
        worktreeRoot: effectiveRoot.normalized,
      });
      const journalRepoTop = await fs
        .realpath(journal.repoTop)
        .catch(() => null);
      if (
        expectedJournalPath !== journalPath ||
        journal.sidecarPath !==
          args.sessionService.getWorktreeSessionPath(journal.targetSessionId) ||
        journalRepoTop !== runtimeRepoTop ||
        path.resolve(
          journal.repoTop,
          ...effectiveRoot.segments,
          journal.slug,
        ) !== path.resolve(journal.worktreePath) ||
        // Detached managed worktrees record '' (no branch ref); named
        // ones must still match their canonical worktree-<slug> branch.
        // （detached 状態の管理 worktree は ''（ブランチ参照なし）を記録する。
        // 名前付きのものは正規の worktree-<slug> ブランチと一致しなければならない）
        (journal.worktreeBranch !== '' &&
          journal.worktreeBranch !== worktreeBranchForSlug(journal.slug))
      ) {
        args.warn?.('branch worktree recovery journal identity mismatch', {
          targetSessionId: journal.targetSessionId,
        });
        continue;
      }
      if (
        await args.sessionService.sessionExistsInAnyState(
          journal.targetSessionId,
        )
      ) {
        await clearBranchWorktreeJournalDurable(journalPath);
        continue;
      }
      if (!journal.sidecarCreated && (await pathExists(journal.sidecarPath))) {
        args.warn?.('branch worktree recovery sidecar ownership is unknown', {
          targetSessionId: journal.targetSessionId,
        });
        continue;
      }
      if (
        journal.phase === 'branch-deleted' ||
        journal.phase === 'branch-preserved'
      ) {
        await clearTerminalMetadata(journalPath, journal, args.warn);
        continue;
      }
      if (journal.phase === 'mutation-dispatched') {
        args.warn?.('branch worktree outcome remains unknown; resources kept', {
          targetSessionId: journal.targetSessionId,
        });
        continue;
      }
      const createdAt = Date.parse(journal.createdAt);
      if (
        !Number.isFinite(createdAt) ||
        Date.now() - createdAt < RECOVERY_REQUEST_AGE_MS ||
        ownerProcessIsAlive(journal)
      ) {
        continue;
      }
      if (journal.phase === 'planned') {
        if (!(await pathExists(journal.worktreePath))) {
          await clearBranchWorktreeJournalDurable(journalPath);
        } else {
          args.warn?.('planned branch worktree residue preserved', {
            targetSessionId: journal.targetSessionId,
          });
        }
        continue;
      }
      if (journal.phase === 'worktree-removed') {
        args.assertGenerationOpen?.();
        const finalized =
          await worktreeService.finalizePreparedUserWorktreeBranch(
            journal.slug,
            journal.baseCommit,
            journal.worktreeBranch !== '',
          );
        if (!finalized.success) {
          args.warn?.('branch worktree recovery could not finalize branch', {
            targetSessionId: journal.targetSessionId,
            error: finalized.error,
          });
          continue;
        }
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          finalized.branchPreserved ? 'branch-preserved' : 'branch-deleted',
        );
        if (finalized.branchPreserved) {
          args.warn?.('branch worktree recovery preserved branch', {
            targetSessionId: journal.targetSessionId,
            branch: journal.worktreeBranch,
          });
        }
        await clearTerminalMetadata(journalPath, journal, args.warn);
        continue;
      }
      // 【補足】ここから先は worktree を削除する破壊的な経路。生きているセッションが
      // その worktree を使っていないかを確認し、不明なら何もしない（安全側）。
      let occupied = false;
      try {
        occupied = args.isWorktreeOccupied?.(journal.worktreePath) ?? false;
      } catch (error) {
        args.warn?.('branch worktree live occupancy is unknown', {
          targetSessionId: journal.targetSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (occupied) {
        args.warn?.('branch worktree is still occupied by a live session', {
          targetSessionId: journal.targetSessionId,
        });
        continue;
      }
      if (journal.phase !== 'cleanup-intent') {
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'cleanup-intent',
        );
      }
      // 【補足】worktree が残っている場合: マーカーファイルの所有者が分岐先セッションと
      // 一致するか確認してから削除する。削除完了直後のコールバックでフェーズを
      // worktree-removed に進め、その後ブランチの削除 / 保持結果を記録する。
      // worktree が既に無い場合: git の worktree 登録も無いと確認できたときだけ、
      // ブランチの後始末に進む。
      if (await pathExists(journal.worktreePath)) {
        const markerOwner = await readWorktreeSessionMarker(
          journal.worktreePath,
        );
        if (
          (journal.markerCreated && markerOwner !== journal.targetSessionId) ||
          (markerOwner !== null && markerOwner !== journal.targetSessionId)
        ) {
          args.warn?.('branch worktree recovery marker owner changed', {
            targetSessionId: journal.targetSessionId,
          });
          continue;
        }
        args.assertGenerationOpen?.();
        const removed = await worktreeService.removePreparedUserWorktree(
          journal.slug,
          journal.markerCreated || markerOwner === journal.targetSessionId
            ? journal.targetSessionId
            : null,
          journal.baseCommit,
          async () => {
            journal = await updateBranchWorktreeJournal(
              journalPath,
              journal,
              'worktree-removed',
            );
            args.assertGenerationOpen?.();
          },
          journal.worktreeBranch !== '',
          journal.carriedPaths,
        );
        if (!removed.success) {
          args.warn?.('branch worktree recovery refused cleanup', {
            targetSessionId: journal.targetSessionId,
            error: removed.error,
          });
          continue;
        }
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          removed.branchPreserved ? 'branch-preserved' : 'branch-deleted',
        );
      } else {
        const registered = await worktreeService
          .isPreparedUserWorktreeRegistered(journal.slug)
          .catch(() => undefined);
        if (registered !== false) {
          args.warn?.('branch worktree registry state remains unknown', {
            targetSessionId: journal.targetSessionId,
          });
          continue;
        }
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-removed',
        );
        args.assertGenerationOpen?.();
        const finalized =
          await worktreeService.finalizePreparedUserWorktreeBranch(
            journal.slug,
            journal.baseCommit,
            journal.worktreeBranch !== '',
          );
        if (!finalized.success) {
          args.warn?.('branch worktree recovery could not finalize branch', {
            targetSessionId: journal.targetSessionId,
            error: finalized.error,
          });
          continue;
        }
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          finalized.branchPreserved ? 'branch-preserved' : 'branch-deleted',
        );
        if (finalized.branchPreserved) {
          args.warn?.('branch worktree recovery preserved branch', {
            targetSessionId: journal.targetSessionId,
            branch: journal.worktreeBranch,
          });
        }
      }
      await clearTerminalMetadata(journalPath, journal, args.warn);
    }
  })().finally(() => {
    recoveryByChatsDir.delete(chatsDir);
  });
  recoveryByChatsDir.set(chatsDir, recovery);
  return recovery;
}

// 【補足】`git rev-parse --git-common-dir` で、worktree 間で共有される .git ディレクトリの
// 実パスを求める。2 つのチェックアウトが同じリポジトリに属するかの判定に使う。失敗時は null。
async function resolveGitCommonDir(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--git-common-dir'],
      {
        cwd,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: gitEnv(),
      },
    );
    return await fs.realpath(path.resolve(cwd, stdout.trim()));
  } catch {
    return null;
  }
}

// 【補足】分岐元セッションの実行スナップショットから、分岐の起点となるチェックアウトを
// 特定する。条件を満たさなければ null（= worktree 分岐は不可）を返す。手順:
//   1. ワークスペースとスナップショットのパスを realpath で正規化し、一致を確認
//   2. ワークスペースとセッションの実効 cwd がそれぞれ git リポジトリで、トップを取得
//   3. 実効 cwd が別の worktree 内なら、同じ git common dir・サイドカー・スナップショット・
//      マーカーがすべてこのセッションを指し、かつ管理下の worktree ルート内にあることを確認
//      （他人の worktree や管理外のディレクトリを起点にしないため）
//   4. 同じリポジトリなら実効 cwd がリポジトリ内にあることを確認
//   5. HEAD のコミットと現在のブランチを取得して返す
// 呼び出し元: routes/session.ts（分岐実行）、routes/workspace-git.ts（可否判定）。
export async function resolveBranchWorktreeBaseCheckout(args: {
  workspaceCwd: string;
  sessionId: string;
  snapshot: BridgeSessionExecutionSnapshot;
  sidecarPath: string;
  worktreeRoot?: string;
}): Promise<BranchWorktreeBaseCheckout | null> {
  let parsedWorktreeRoot;
  try {
    parsedWorktreeRoot = parseWorktreeRoot(args.worktreeRoot);
  } catch {
    return null;
  }
  const workspaceCwd = await fs.realpath(args.workspaceCwd).catch(() => null);
  const snapshotWorkspace = await fs
    .realpath(args.snapshot.workspaceCwd)
    .catch(() => null);
  const effectiveCwd = await fs
    .realpath(args.snapshot.effectiveCwd)
    .catch(() => null);
  if (
    workspaceCwd === null ||
    snapshotWorkspace !== workspaceCwd ||
    effectiveCwd === null
  ) {
    return null;
  }

  const workspaceGit = new GitWorktreeService(workspaceCwd, {
    worktreeRoot: parsedWorktreeRoot.normalized,
  });
  if (!(await workspaceGit.isGitRepository())) return null;
  const repoTop = await workspaceGit.getRepoTopLevel().catch(() => null);
  if (repoTop === null) return null;
  const canonicalRepoTop = await fs.realpath(repoTop).catch(() => null);
  if (canonicalRepoTop === null) return null;

  const effectiveGit = new GitWorktreeService(effectiveCwd, {
    worktreeRoot: parsedWorktreeRoot.normalized,
  });
  if (!(await effectiveGit.isGitRepository())) return null;
  const checkoutTop = await effectiveGit.getRepoTopLevel().catch(() => null);
  if (checkoutTop === null) return null;
  const canonicalCheckoutTop = await fs.realpath(checkoutTop).catch(() => null);
  if (canonicalCheckoutTop === null) return null;

  if (canonicalCheckoutTop !== canonicalRepoTop) {
    const [workspaceCommonDir, checkoutCommonDir] = await Promise.all([
      resolveGitCommonDir(canonicalRepoTop),
      resolveGitCommonDir(canonicalCheckoutTop),
    ]);
    const sidecar = await readWorktreeSession(args.sidecarPath).catch(
      () => null,
    );
    const sidecarPath = sidecar
      ? await fs.realpath(sidecar.worktreePath).catch(() => null)
      : null;
    const snapshotPath = args.snapshot.worktree
      ? await fs.realpath(args.snapshot.worktree.path).catch(() => null)
      : null;
    const managedRoot = path.join(
      canonicalRepoTop,
      ...parsedWorktreeRoot.segments,
    );
    const workspaceManagedRoot = path.join(
      workspaceCwd,
      ...parsedWorktreeRoot.segments,
    );
    const managedRootOk = await assertWorktreeRootContainment(
      canonicalRepoTop,
      managedRoot,
      parsedWorktreeRoot,
      path.join(canonicalRepoTop, '.git'),
    ).then(
      () => true,
      () => false,
    );
    const workspaceRootOk = await assertWorktreeRootContainment(
      workspaceCwd,
      workspaceManagedRoot,
      parsedWorktreeRoot,
      path.join(workspaceCwd, '.git'),
    ).then(
      () => true,
      () => false,
    );
    const workspaceOwnsCheckout =
      workspaceRootOk &&
      isWithinRoot(canonicalCheckoutTop, workspaceManagedRoot) &&
      sidecar?.workspaceCwd !== undefined &&
      (await fs.realpath(sidecar.workspaceCwd).catch(() => null)) ===
        workspaceCwd;
    const markerOwner = await readWorktreeSessionMarker(canonicalCheckoutTop);
    if (
      workspaceCommonDir === null ||
      checkoutCommonDir !== workspaceCommonDir ||
      sidecar === null ||
      sidecarPath !== canonicalCheckoutTop ||
      snapshotPath !== canonicalCheckoutTop ||
      markerOwner !== args.sessionId ||
      (!workspaceOwnsCheckout &&
        !(managedRootOk && isWithinRoot(canonicalCheckoutTop, managedRoot)))
    ) {
      return null;
    }
  } else if (!isWithinRoot(effectiveCwd, canonicalRepoTop)) {
    return null;
  }

  // 【補足】NO_EXEC_CONFIG は `-c core.fsmonitor= -c log.showSignature=false` に展開され、
  // リポジトリ側の設定（fsmonitor ヘルパーや gpg.program）経由で任意のプログラムが
  // 実行されるのを防ぐ（packages/core/src/utils/gitUtils.ts で定義）。
  const headCommit = await execFileAsync(
    'git',
    [...NO_EXEC_CONFIG, 'rev-parse', 'HEAD'],
    {
      cwd: canonicalCheckoutTop,
      timeout: 30_000,
      env: gitEnv(),
    },
  )
    .then(({ stdout }) => stdout.trim())
    .catch(() => undefined);
  if (!headCommit) return null;
  const branch = await effectiveGit.getCurrentBranch().catch(() => 'HEAD');
  return {
    repoTop: canonicalRepoTop,
    checkoutCwd: canonicalCheckoutTop,
    headCommit,
    branch: branch || 'HEAD',
  };
}

// 【補足】実際に worktree を作れる環境かを判定する。
//   1. worktree ルートまでの各階層のうち既存のものがディレクトリであることを確認し、
//      最も深い既存ディレクトリに書き込み権限（fs.access の 2 = W_OK）があるか確認
//   2. `git worktree list` が動くこと（worktree 機能が使えること）
//   3. HEAD コミットに worktree セッションのマーカーファイルが追跡（コミット）されて
//      いないこと（追跡されていると、マーカーによる所有者判定が壊れるため）
// いずれかで例外が出れば false。
export async function isBranchWorktreeCreationSupported(
  base: BranchWorktreeBaseCheckout,
  worktreeRoot?: string,
): Promise<boolean> {
  try {
    const parsedWorktreeRoot = parseWorktreeRoot(worktreeRoot);
    let writableTarget = base.repoTop;
    for (const candidate of getWorktreeRootPrefixes(
      base.repoTop,
      parsedWorktreeRoot.normalized,
    )) {
      const stat = await fs
        .lstat(candidate)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
      if (stat === null) break;
      if (!stat.isDirectory()) return false;
      writableTarget = candidate;
    }
    await fs.access(writableTarget, 2);
    const [, trackedMarker] = await Promise.all([
      execFileAsync('git', ['worktree', 'list', '--porcelain'], {
        cwd: base.checkoutCwd,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: gitEnv(),
      }),
      execFileAsync(
        'git',
        [
          'ls-tree',
          '-z',
          '--name-only',
          base.headCommit,
          '--',
          WORKTREE_SESSION_FILE,
        ],
        {
          cwd: base.checkoutCwd,
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: gitEnv(),
        },
      ),
    ]);
    return trackedMarker.stdout.length === 0;
  } catch {
    return false;
  }
}
