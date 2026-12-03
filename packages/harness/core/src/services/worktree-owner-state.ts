/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree（git worktree、またはフックで作られた作業ディレクトリ）の
// 「所有者（owner）」を記録するメタデータファイル（<ブランド名>-worktree.json）の読み書き。
// 所有者とは「この worktree を作り、終了時に削除してよい権限を持つセッション」のこと。
// 複数のセッション（複数の CLI プロセス）が同じ worktree に入ることがあるため、
// 別セッションが使用中の worktree を誤って削除しないよう、ここで所有権を判定する。
// 主な呼び出し元: worktreeSessionService.ts（worktree への入退出・引き継ぎ（handoff））、
// worktreeService.ts（isUnownedGitWorktree で再利用・掃除してよいか判定）、
// config/worktreeRuntime.ts（セッション終了時の deactivateWorktreeOwnership）。
// 【補足】ファイルの書き込みは「既存なら失敗する排他作成（'wx' フラグ）」や
// 「一時ファイルへ書いて rename」で行い、同時実行でも中途半端な状態が残りにくくしている。
import { BRAND_WORKTREE_OWNER_FILE } from '../config/brand.js';

/**
 * Git Worktree 的 owner 保存在经校验的私有 Git 目录；非 Git Hook 目录使用
 * 根目录下的隐藏标记。两者共用独占写入与会话身份校验，不从 cwd 推断权限。
 *
 * 日本語
 * Git worktree の所有者情報は、検証済みの Git 専用ディレクトリ（.git/worktrees/<名前>/ など、
 * checkout 内からは見えない場所）に保存する。Git でないフック製ディレクトリでは、ルート直下の
 * 隠しマーカーファイル（.<ブランド名>-worktree.json）を使う。どちらも排他的な書き込みと
 * セッション ID の照合を共通で使い、カレントディレクトリ（cwd）から権限を推測することはしない。
 */

import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { isMissingPathError } from '../utils/errors.js';
import { canonicalizeWorktreePath } from './worktree/pathIdentity.js';

const WORKTREE_OWNER_FILE = BRAND_WORKTREE_OWNER_FILE;
// 【補足】WeakMap はキー（ここでは Config オブジェクト）が GC されるとエントリも自動で消えるマップ。
// Config に独自フィールドを増やさずに、Config ごとのランダム ID を紐づけるために使う。
const ownerClaimIds = new WeakMap<object, string>();

/** 配置对象的本次占用身份；不进入 Config 公共接口或会话记录。 （Config オブジェクトの「今回の占有 ID」。Config の公開インターフェースにもセッション記録にも含めない） */
// 【補足】同じセッション ID・同じ PID でも、別の Config（例: 同一プロセス内で再初期化されたセッション）
// による占有と区別するための ID。ロールバックや終了時に「自分が書いた記録か」を確かめるのに使う。
export function getWorktreeOwnerClaimId(config: object): string {
  let claimId = ownerClaimIds.get(config);
  if (!claimId) {
    claimId = randomUUID();
    ownerClaimIds.set(config, claimId);
  }
  return claimId;
}

// 【補足】所有者メタデータファイルの中身（JSON）。
// - ownerSessionId: 所有セッション ID
// - ownerPid: 所有プロセスの PID（0 = セッション終了済み、未設定 = 旧形式）
// - ownerClaimId: 上記 getWorktreeOwnerClaimId() の値
// - originalCwd: フック製 worktree の場合の作成元ディレクトリ
// `version: 1` はリテラル型で、値 1 しか許さない（将来の形式変更の判別用）。
export interface WorktreeOwnerState {
  version: 1;
  ownerSessionId: string;
  /** 0 表示会话已关闭；缺失表示旧格式，不能据此接管其他会话。 （0 はセッションが終了済みであることを示す。未設定は旧形式で、それを根拠に他セッションの worktree を引き継いではいけない） */
  ownerPid?: number;
  ownerClaimId?: string;
  /** Hook 可返回非 Git 或外部仓库；交接时用创建来源校验身份。 （フックは Git でないディレクトリや外部リポジトリを返すことがあるため、引き継ぎ時は作成元のディレクトリで身元を確認する） */
  originalCwd?: string;
}

// 【補足】所有権取得の結果。'owned' = 自分が所有者、'owned-by-another-session' = 他セッションが所有
// （削除権限なしで「同居」として入る）、'unavailable' = 判定・書き込みができない。
export type WorktreeOwnershipClaimResult =
  | 'owned'
  | 'owned-by-another-session'
  | 'unavailable'
  /** 本次独占创建的 metadata 未能清理，调用方必须保留 JSONL 恢复依据。 （今回排他的に作成したメタデータを後片付けできなかった。呼び出し側は transcript（JSONL）上の復旧用記録を残しておく必要がある） */
  | 'cleanup-pending';

// 【補足】引き継ぎ（handoff = 別 worktree への移動や worktree からの退出）時の所有権解放の結果。
// 'already-released' は「前回の途中で解放済み」で成功扱い、'missing-hook-checkout' は
// フック製 checkout が消えていて所有者を確認できない状態。
export type WorktreeHandoffReleaseResult =
  | 'released'
  | 'already-released'
  | 'missing-hook-checkout'
  | 'owned-by-another-session'
  | 'unavailable';

/** 交接前对旧 Worktree owner 的可验证性检查结果。 （引き継ぎ前に、旧 worktree の所有者を検証できるか調べた結果） */
export type WorktreeOwnershipInspection =
  | 'owned-by-session'
  | 'owned-by-another-session'
  | 'not-owned'
  | 'unavailable';

// 【補足】JSON.parse の結果（unknown 型 = 何が入っているか不明な値）を検証して WorktreeOwnerState に変換する。
// 形式が不正なら null。`'key' in value` でプロパティの存在を確かめると、TypeScript が
// value の型を絞り込んで（narrowing）value.version などにアクセスできるようになる。
// ownerClaimId は ownerPid とセットでなければ不正、originalCwd は絶対パスのときだけ採用する。
function parseOwnerState(value: unknown): WorktreeOwnerState | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('ownerSessionId' in value) ||
    typeof value.ownerSessionId !== 'string' ||
    value.ownerSessionId.length === 0
  ) {
    return null;
  }
  if (
    'ownerPid' in value &&
    (!Number.isSafeInteger(value.ownerPid) || (value.ownerPid as number) < 0)
  )
    return null;
  if (
    'ownerClaimId' in value &&
    (typeof value.ownerClaimId !== 'string' ||
      !value.ownerClaimId ||
      !('ownerPid' in value))
  )
    return null;

  return {
    version: 1,
    ownerSessionId: value.ownerSessionId,
    ...('ownerPid' in value ? { ownerPid: value.ownerPid as number } : {}),
    ...('ownerClaimId' in value
      ? { ownerClaimId: value.ownerClaimId as string }
      : {}),
    ...('originalCwd' in value &&
    typeof value.originalCwd === 'string' &&
    path.isAbsolute(value.originalCwd)
      ? { originalCwd: value.originalCwd }
      : {}),
  };
}

/** 仅不存在可按缺失处理，访问错误不能切换 owner 的存储位置。 （「存在しない（ENOENT）」のときだけ未存在として扱う。権限エラー等のアクセス失敗を理由に所有者の保存場所を切り替えてはいけない） */
// 【補足】lstat はシンボリックリンク自体を調べる（リンク先をたどらない）。存在すれば true、
// ENOENT なら false、それ以外のエラーはそのまま投げて呼び出し側を失敗させる。
async function hasOwnerControlPath(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/** 只标识本次独占写入留下且未能清理的文件，不用于接管历史残缺 metadata。 （今回の排他書き込みで残ってしまい、削除もできなかったファイルだけを示す例外。過去から残る壊れたメタデータを引き継ぐ用途には使わない） */
// 【補足】AggregateError は複数のエラー（元の書き込みエラー + 後片付けのエラー）をまとめて持てる組み込み例外。
class IncompleteOwnerMetadataError extends AggregateError {}

/** checkout 和原仓库注册都已消失，无法排除仍存在外置 Git owner。 （checkout も元リポジトリ側の登録も消えており、外部の Git ディレクトリに所有者情報が残っている可能性を否定できない） */
class MissingHookCheckoutError extends Error {}

// 【補足】ファイルを「存在しないときだけ」新規作成して書き込む（排他作成）。
// 'wx' = 書き込み + 既存ならエラー（EEXIST）。0o600 = 所有ユーザーのみ読み書き可。
// sync() でディスクまで書き出す（fsync）。書き込み途中で失敗したら作りかけのファイルを消し、
// 消せなければ IncompleteOwnerMetadataError で「中途半端なファイルが残った」ことを知らせる。
async function writeOwnerMetadataExclusive(
  statePath: string,
  contents: string | Buffer,
): Promise<void> {
  // wx 在 try 外：未取得独占创建权时，绝不能删除已存在的文件。
  // （open('wx') を try の外に置いている理由: 排他作成に失敗した＝他者のファイルが既にある場合に、
  //  下の catch でそのファイルを削除してしまわないようにするため）
  const handle = await fs.open(statePath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      await fs.unlink(statePath);
    } catch (cleanupError) {
      if (!isMissingPathError(cleanupError)) {
        throw new IncompleteOwnerMetadataError(
          [error, cleanupError],
          `Incomplete worktree ownership metadata retained at ${statePath}. Restore access and verify ownership before repairing the file.`,
        );
      }
    }
    throw error;
  }
}

// 【補足】ディレクトリ自体を fsync し、rename/unlink/link といったディレクトリエントリの変更を
// ディスクに確定させる（POSIX では電源断対策としてファイルだけでなくディレクトリの sync も必要）。
async function syncOwnerDirectory(directory: string): Promise<void> {
  // Windows 不支持通过 Node 的目录句柄提供同等保证；不承诺跨平台断电事务。
  // （Windows では Node のディレクトリハンドル経由で同等の保証が得られないため何もしない。
  //  プラットフォームをまたいだ電源断耐性（トランザクション性）までは約束しない）
  if (process.platform === 'win32') return;
  try {
    const handle = await fs.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // 部分挂载不支持目录 fsync；真实 I/O 或权限错误仍须保留源标记并阻断迁移。
    // （一部のマウント（ファイルシステム）はディレクトリの fsync に対応していないので、その場合は警告だけ出す。
    //  本物の I/O エラーや権限エラーなら、移行元マーカーを残したまま移行を中止するため例外を投げる）
    if (
      !['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
    runLogger.warn(
      `Directory sync is unsupported at ${directory}; worktree ownership migration does not guarantee power-loss durability.`,
    );
  }
}

// 【補足】所有者メタデータファイルをどこに置く（置いてある）かを決める中心関数。
// 引数:
// - allowHookDirectory: Git でないフック製ディレクトリ（ルート直下の隠しマーカー）も対象にするか
// - mutationSessionId: 指定時は、旧形式マーカーを Git 専用ディレクトリへ移行してよい（自分の所有物の場合のみ）
// - originalCwd: 作成元ディレクトリ。checkout の .git が壊れていても元リポジトリの登録から探すために使う
// 戻り値: メタデータファイルのパス（ファイルが実在するとは限らない）。対象外なら null。
// 判定の流れ:
//   1. worktree ルート直下に .git がある → Git として扱い、gitDir（git worktree なら
//      <共通 .git>/worktrees/<名前>/）内のファイルを使う。
//      ただし旧形式の隠しマーカーも残っている場合は、内容が一致すれば移行（または旧パスを返す）、
//      不一致なら矛盾として例外。
//   2. .git が無い → フック製ディレクトリとして、ルート直下の隠しマーカーを使う。
//      originalCwd があれば、.git 指針が消えただけの Git worktree でないかを元リポジトリ側の登録で確認する。
async function resolveWorktreeOwnerStatePath(
  worktreePath: string,
  allowHookDirectory = true,
  mutationSessionId?: string,
  originalCwd?: string,
): Promise<string | null> {
  const canonicalPath = await canonicalizeWorktreePath(worktreePath);
  const hookOwnerPath = path.join(canonicalPath, `.${WORKTREE_OWNER_FILE}`);
  // 只检查当前根的 Git 标记；子目录不能借用父 checkout 的 owner。
  // （調べるのはこのルート直下の .git だけ。サブディレクトリが親 checkout の所有者情報を借用してはいけない）
  if (await hasOwnerControlPath(path.join(canonicalPath, '.git'))) {
    const layout = await resolveGitRepositoryLayout(canonicalPath);
    if (!layout || layout.worktreeRoot !== canonicalPath) {
      throw new Error('Cannot verify Git identity for worktree ownership.');
    }
    if (layout.isWorktree || allowHookDirectory) {
      const gitOwnerPath = path.join(layout.gitDir, WORKTREE_OWNER_FILE);
      if (await hasOwnerControlPath(hookOwnerPath)) {
        if (!layout.isWorktree) {
          const legacyStat = await fs.lstat(hookOwnerPath);
          const hasPrivateOwner = await hasOwnerControlPath(gitOwnerPath);
          const privateStat = hasPrivateOwner
            ? await fs.lstat(gitOwnerPath)
            : undefined;
          const legacyContents = legacyStat.isFile()
            ? await fs.readFile(hookOwnerPath)
            : undefined;
          // 不依赖 inode（某些文件系统恒为 0）；仅内容完全一致的两份有效证据可收敛。
          // （同一ファイルかどうかの判定に inode 番号は使わない（常に 0 を返すファイルシステムがあるため）。
          //  旧マーカーと Git 側ファイルの内容が完全に一致する場合だけ、同じ証拠として 1 つにまとめてよい）
          if (
            !legacyContents ||
            (privateStat &&
              (!privateStat.isFile() ||
                !legacyContents.equals(await fs.readFile(gitOwnerPath))))
          ) {
            throw new Error(
              `Conflicting Git and hook worktree ownership metadata: ${hookOwnerPath} and ${gitOwnerPath}. Both files were preserved. Verify their ownership and repair the conflicting or incomplete metadata before retrying.`,
            );
          }
          if (mutationSessionId) {
            const owner = parseOwnerState(
              JSON.parse(legacyContents.toString('utf8')),
            );
            if (!owner)
              throw new Error(
                `Invalid legacy hook ownership metadata: ${hookOwnerPath}.`,
              );
            if (owner.ownerSessionId === mutationSessionId) {
              // 独占建立私有位置后才删除旧标记；无法证明归属的历史残片仍保守保留。
              // （Git 専用ディレクトリ側にファイルを排他的に確立してから旧マーカーを削除する。
              //  自分のものと証明できない過去の残骸は、安全側に倒して残しておく）
              // 【補足】移行手順: (1) ハードリンク（link）で Git 側にも同じファイルを作る。
              // 別デバイス等でリンクできなければ排他作成でコピー。(2) 内容が変わっていないか再確認。
              // (3) ファイルとディレクトリを fsync。(4) 旧マーカーを削除。
              try {
                let fileSynced = false;
                if (!hasPrivateOwner) {
                  try {
                    await fs.link(hookOwnerPath, gitOwnerPath);
                  } catch (error) {
                    if (
                      ![
                        'EXDEV',
                        'EPERM',
                        'ENOTSUP',
                        'EOPNOTSUPP',
                        'ENOSYS',
                      ].includes((error as NodeJS.ErrnoException).code ?? '')
                    )
                      throw error;
                    // 小型 owner 文档使用已验证的字节独占写入；可捕获的失败只补偿本次创建的文件。
                    // （所有者ファイルは小さいので、検証済みのバイト列をそのまま排他作成で書く。
                    //  捕捉できた失敗では、今回作成したファイルだけを後片付けする）
                    await writeOwnerMetadataExclusive(
                      gitOwnerPath,
                      legacyContents,
                    );
                    fileSynced = true;
                  }
                }
                if (!legacyContents.equals(await fs.readFile(gitOwnerPath))) {
                  throw new Error(
                    `Worktree owner changed during migration: ${hookOwnerPath} and ${gitOwnerPath}.`,
                  );
                }
                if (!fileSynced) {
                  // FlushFileBuffers 要求写权限；r+ 不截断文件。独占复制已同步，无需再次打开。
                  // （Windows の FlushFileBuffers（fsync 相当）は書き込み権限を要求するので 'r+' で開く。
                  //  'r+' はファイルを切り詰めない。排他コピーした場合は既に同期済みなので開き直さない）
                  const handle = await fs.open(gitOwnerPath, 'r+');
                  try {
                    await handle.sync();
                  } finally {
                    await handle.close();
                  }
                }
                await syncOwnerDirectory(layout.gitDir);
                await fs.unlink(hookOwnerPath);
                return gitOwnerPath;
              } catch (error) {
                throw new Error(
                  `Worktree ownership migration from ${hookOwnerPath} to ${gitOwnerPath} is incomplete. Inspect both metadata paths. Check permissions and file locks, then retry; if the files conflict, verify ownership before manual repair.`,
                  { cause: error },
                );
              }
            }
          }
          return hookOwnerPath;
        }
        throw new Error(
          `Conflicting Git and hook worktree ownership metadata: ${hookOwnerPath} and ${gitOwnerPath}. Remove the stale checkout marker only after verifying ownership.`,
        );
      }
      return gitOwnerPath;
    }
  }
  if (!allowHookDirectory) return null;
  if (originalCwd) {
    // 交接状态没有旧 checkout 的 Hook 类型，不能把损坏的 Git 指针误判成已释放的 Hook。
    // （引き継ぎ状態には旧 checkout がフック製かどうかの情報がない。壊れた Git 指針（.git ファイル）を、
    //  解放済みのフック製ディレクトリと誤判定してはいけない）
    const registeredPath = await resolveRegisteredOwnerFallback(
      originalCwd,
      canonicalPath,
    );
    if (registeredPath) return registeredPath;
    if (!(await hasOwnerControlPath(canonicalPath))) {
      // Hook clone 的私有 Git 目录可能独立存在；checkout 消失不能证明 owner 已删除。
      // （フックで clone したものの専用 Git ディレクトリは別の場所に残っている可能性がある。
      //  checkout が消えたことは、所有者情報が削除されたことの証明にならない）
      throw new MissingHookCheckoutError(
        `Cannot verify Hook worktree ownership at ${worktreePath}. Restore the checkout and its Git pointer before retrying; ownership recovery state was preserved.`,
      );
    }
  }
  return hookOwnerPath;
}

// 【補足】所有者メタデータを読む。ファイルが無い・壊れている・判定できない場合はすべて null
// （ENOENT 以外は debug ログに残す）。「null = 所有者なし」と断定できない用途では
// inspectWorktreeOwnership() を使う。
export async function readWorktreeOwnerState(
  worktreePath: string,
  allowHookDirectory = true,
): Promise<WorktreeOwnerState | null> {
  try {
    const statePath = await resolveWorktreeOwnerStatePath(
      worktreePath,
      allowHookDirectory,
    );
    if (!statePath) return null;
    const parsed: unknown = JSON.parse(await fs.readFile(statePath, 'utf8'));
    return parseOwnerState(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      runLogger.debug(
        `Failed to read worktree owner metadata at ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }
}

/** Agent 复用与清理只接受同仓库的有效 Git Worktree，且不能存在任何 owner 证据。 （エージェントが worktree を再利用・削除してよいのは、同じリポジトリに属する有効な Git worktree で、かつ所有者の痕跡が一切ない場合だけ） */
// 【補足】commonDir（共有 .git ディレクトリ）が一致すれば同じリポジトリの worktree。
// worktreeService.ts の掃除処理から呼ばれ、true を返したものだけが削除・再利用の対象になる。
export async function isUnownedGitWorktree(
  worktreePath: string,
  repositoryRoot: string,
): Promise<boolean> {
  try {
    const [source, target] = await Promise.all([
      resolveGitRepositoryLayout(repositoryRoot),
      resolveGitRepositoryLayout(worktreePath),
    ]);
    if (!source || !target || source.commonDir !== target.commonDir) {
      return false;
    }
    const statePath = await resolveWorktreeOwnerStatePath(worktreePath, false);
    return statePath !== null && !(await hasOwnerControlPath(statePath));
  } catch {
    // 残缺标记、路径损坏或访问失败都不能当作可删除。
    // （壊れたマーカー、壊れたパス、アクセス失敗のどれも「削除してよい」とはみなさない）
    return false;
  }
}

/**
 * Atomically claims a newly-created worktree for a session.
 *
 * Existing metadata is never overwritten. A concurrent or earlier owner wins,
 * and the caller must attach without cleanup authority.
 *
 * 日本語
 * 新しく作成した worktree の所有権を、セッションのためにアトミック（不可分）に取得する。
 *
 * 既存のメタデータは決して上書きしない。同時実行または先に書き込んだ所有者が勝ち、
 * 負けた呼び出し側は後片付け（削除）の権限を持たない「同居（attach）」として入らなければならない。
 * 【補足】手順: (1) 書き込む状態を組み立てる（フック製なら originalCwd を、そうでなければ PID と占有 ID を記録）。
 * (2) 保存パスを決める。(3) 排他作成で書く。成功なら 'owned'。(4) EEXIST（既にある）なら
 * 読み直し、自分のセッション ID なら 'owned'、他なら 'owned-by-another-session'。
 * worktreeSessionService.ts の worktree 作成・進入処理から呼ばれる。
 */
export async function claimWorktreeOwnership(
  worktreePath: string,
  ownerSessionId: string,
  hookOriginalCwd?: string,
  ownerClaimId?: string,
): Promise<WorktreeOwnershipClaimResult> {
  if (!ownerSessionId) return 'unavailable';

  let statePath: string | null;
  let state: WorktreeOwnerState;
  try {
    state = {
      version: 1,
      ownerSessionId,
      ...(!hookOriginalCwd ? { ownerPid: process.pid } : {}),
      ...(!hookOriginalCwd && ownerClaimId ? { ownerClaimId } : {}),
      ...(hookOriginalCwd
        ? { originalCwd: await fs.realpath(hookOriginalCwd) }
        : {}),
    };
    statePath = await resolveWorktreeOwnerStatePath(
      worktreePath,
      hookOriginalCwd !== undefined,
      ownerSessionId,
    );
  } catch (error) {
    runLogger.warn(
      `Cannot resolve worktree owner metadata at ${worktreePath}.`,
      error,
    );
    return 'unavailable';
  }
  if (!statePath) return 'unavailable';

  try {
    await writeOwnerMetadataExclusive(
      statePath,
      `${JSON.stringify(state, null, 2)}\n`,
    );
    return 'owned';
  } catch (error) {
    if (error instanceof IncompleteOwnerMetadataError) {
      runLogger.warn(error.message, error);
      return 'cleanup-pending';
    }
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      runLogger.debug(
        `Failed to write worktree owner metadata at ${statePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 'unavailable';
    }
  }

  const existing = await readWorktreeOwnerState(
    worktreePath,
    hookOriginalCwd !== undefined,
  );
  if (!existing) return 'unavailable';
  return existing.ownerSessionId === ownerSessionId
    ? 'owned'
    : 'owned-by-another-session';
}

// 【補足】簡易判定版。読めない場合も false になる点に注意（厳密な判定は inspectWorktreeOwnership）。
export async function isWorktreeOwnedBySession(
  worktreePath: string,
  sessionId: string,
  allowHookDirectory = true,
): Promise<boolean> {
  if (!sessionId) return false;
  const state = await readWorktreeOwnerState(worktreePath, allowHookDirectory);
  return state?.ownerSessionId === sessionId;
}

/** 调用方持有路径预占锁；删除权限与其他会话的目录使用权分别判断。 （呼び出し側がパスの予約ロックを保持している前提。削除権限と、他セッションのディレクトリを使う権利は別々に判定する） */
// 【補足】既存 worktree に入るときの判定。戻り値:
// - 'claim': 所有権を取得してよい（所有者なし、終了済みセッション、自分自身、元プロセスが既に死んでいる）
// - 'attached': 使うのはよいが削除権限は持たない（他の生きているセッションが所有）
// - 'unavailable': 判定不能
// process.kill(pid, 0) はシグナルを送らずに「そのプロセスが存在するか」だけを調べる Unix の定番手法で、
// 存在しなければ ESRCH エラーになる。
export async function getWorktreeEntryOwnership(
  worktreePath: string,
  sessionId: string,
): Promise<'claim' | 'attached' | 'unavailable'> {
  const ownership = await inspectWorktreeOwnership(
    worktreePath,
    sessionId,
    false,
  );
  if (ownership === 'unavailable') return 'unavailable';
  if (ownership === 'not-owned') return 'claim';
  const state = await readWorktreeOwnerState(worktreePath, false);
  if (!state) return 'unavailable';
  if (state.ownerPid === undefined) {
    // 旧记录仍允许使用；只有原会话 Resume 才能恢复其删除权限。
    // （PID の無い旧形式の記録でも使用は許す。削除権限を取り戻せるのは、元のセッションを Resume した場合だけ）
    return state.ownerSessionId === sessionId ? 'claim' : 'attached';
  }
  if (state.ownerPid === 0) return 'claim';
  if (state.ownerPid === process.pid && state.ownerSessionId === sessionId)
    return 'claim';
  try {
    process.kill(state.ownerPid, 0);
    return 'attached';
  } catch (error) {
    // 权限错误或未知错误不能证明原进程已经退出。PID 被其他进程复用时保守附着。
    // （権限エラー（EPERM）や未知のエラーでは、元プロセスが終了したとは言えない。
    //  PID が別プロセスに再利用されている可能性もあるが、その場合も安全側に倒して attach 扱いにする）
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
      ? 'claim'
      : 'attached';
  }
}

// 【補足】既存の所有者ファイルを安全に置き換える。一時ファイルに排他作成で書き、rename で差し替える。
// rename は同一ファイルシステム内ではアトミックなので、読み手が書きかけの内容を見ることはない。
async function replaceOwnerState(
  statePath: string,
  state: WorktreeOwnerState,
): Promise<void> {
  const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
  await writeOwnerMetadataExclusive(
    temporaryPath,
    `${JSON.stringify(state, null, 2)}\n`,
  );
  try {
    await fs.rename(temporaryPath, statePath);
  } catch (error) {
    // rename 成功即提交；只在失败时清理仍属于本次写入的临时文件。
    // （rename が成功した時点で確定。失敗したときだけ、今回書いた一時ファイルを片付ける）
    await fs.unlink(temporaryPath).catch((cleanupError: unknown) => {
      if (!isMissingPathError(cleanupError))
        runLogger.warn(
          'Failed to remove temporary worktree ownership metadata.',
          cleanupError,
        );
    });
    throw error;
  }
}

/** 目标状态已持久化后再接管；调用方持有路径预占锁。 （移動先の状態を永続化してから所有権を引き継ぐ。呼び出し側がパスの予約ロックを保持している前提） */
// 【補足】既存 worktree を再利用して入るときの所有権取得。所有者ファイルが無ければ新規取得、
// あれば中身を自分のセッション ID・PID・占有 ID に書き換える（originalCwd 等は引き継ぐ）。
export async function claimReusableWorktreeOwnership(
  worktreePath: string,
  sessionId: string,
  ownerClaimId: string,
): Promise<WorktreeOwnershipClaimResult> {
  const ownership = await getWorktreeEntryOwnership(worktreePath, sessionId);
  if (ownership === 'attached') return 'owned-by-another-session';
  if (ownership !== 'claim') return 'unavailable';
  const previous = await readWorktreeOwnerState(worktreePath, false);
  if (!previous)
    return claimWorktreeOwnership(
      worktreePath,
      sessionId,
      undefined,
      ownerClaimId,
    );
  const statePath = await resolveWorktreeOwnerStatePath(worktreePath, false);
  if (!statePath) return 'unavailable';
  await replaceOwnerState(statePath, {
    ...previous,
    ownerSessionId: sessionId,
    ownerPid: process.pid,
    ownerClaimId,
  });
  return 'owned';
}

/** 进入失败时恢复原权限；只能补偿当前进程刚写入的记录。 （worktree への進入に失敗したら元の所有状態に戻す。補償（ロールバック）してよいのは、このプロセスが今書いた記録だけ） */
// 【補足】previous が null なら元々所有者なしだったのでファイルを削除する。
// 現在の記録が自分（セッション ID・PID・占有 ID すべて一致）でなければ、他者が上書きした可能性があるため例外。
export async function rollbackReusableWorktreeOwnership(
  worktreePath: string,
  sessionId: string,
  previous: WorktreeOwnerState | null,
  ownerClaimId: string,
): Promise<void> {
  const statePath = await resolveWorktreeOwnerStatePath(worktreePath, false);
  const current = await readWorktreeOwnerState(worktreePath, false);
  if (
    !statePath ||
    current?.ownerSessionId !== sessionId ||
    current.ownerPid !== process.pid ||
    current.ownerClaimId !== ownerClaimId
  ) {
    throw new Error('Cannot verify worktree ownership during entry rollback.');
  }
  if (previous) await replaceOwnerState(statePath, previous);
  else await fs.unlink(statePath);
}

/** 会话关闭时保留可恢复的所有权，但不再把该会话视为运行中。 （セッション終了時、後で Resume すれば取り戻せるよう所有権は残すが、そのセッションを実行中とはみなさなくする） */
// 【補足】ownerPid を 0 にするだけ。これで他のセッションは getWorktreeEntryOwnership() で 'claim'
// （引き継ぎ可能）と判定できる。config/worktreeRuntime.ts のセッション終了処理から呼ばれる。
export async function deactivateWorktreeOwnership(
  worktreePath: string,
  sessionId: string,
  ownerClaimId: string,
): Promise<void> {
  const statePath = await resolveWorktreeOwnerStatePath(worktreePath, false);
  const current = await readWorktreeOwnerState(worktreePath, false);
  if (
    !statePath ||
    current?.ownerSessionId !== sessionId ||
    current.ownerPid !== process.pid ||
    current.ownerClaimId !== ownerClaimId
  )
    return;
  await replaceOwnerState(statePath, { ...current, ownerPid: 0 });
}

/**
 * 严格检查某个 Worktree 是否仍由当前会话拥有。
 *
 * 普通 boolean 查询会将无法读取 metadata 的情况压缩为 false，不适合决定
 * 是否可以丢弃 owner 交接标记。交接流程必须保留不可验证状态以便恢复重试。
 *
 * 日本語
 * ある worktree がまだ現在のセッションの所有物かを厳密に調べる。
 *
 * 普通の boolean 判定ではメタデータを読めなかった場合も false に潰れてしまうため、
 * 所有者の引き継ぎマーカーを捨ててよいかの判断には向かない。引き継ぎ処理は、検証できない状態を
 * 残しておき、後で復旧・再試行できるようにしなければならない。
 * 【補足】4 値で返す: 'owned-by-session'（自分）/ 'owned-by-another-session'（他人）/
 * 'not-owned'（所有者ファイルが無いと確認できた）/ 'unavailable'（判定不能）。
 */
export async function inspectWorktreeOwnership(
  worktreePath: string,
  sessionId: string,
  allowHookDirectory = true,
  originalCwd?: string,
): Promise<WorktreeOwnershipInspection> {
  if (!sessionId) return 'unavailable';

  let checkoutMissing = false;
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) return 'unavailable';
  } catch (error) {
    if (!isMissingPathError(error)) return 'unavailable';
    if (!originalCwd) return 'not-owned';
    checkoutMissing = true;
  }

  let statePath: string | null;
  try {
    // checkout 被手工删除后，私有 Git 注册仍可能持有 owner，不能据此跳过交接。
    // （checkout が手動で削除されても、元リポジトリ側の Git 登録（.git/worktrees/<名前>/）に
    //  所有者情報が残っている可能性があるため、それを理由に引き継ぎを飛ばしてはいけない）
    statePath =
      checkoutMissing && originalCwd && !allowHookDirectory
        ? await resolveRegisteredWorktreeOwnerStatePath(
            originalCwd,
            worktreePath,
          )
        : await resolveWorktreeOwnerStatePath(
            worktreePath,
            allowHookDirectory,
            undefined,
            originalCwd,
          );
  } catch (error) {
    runLogger.warn(
      `Cannot inspect worktree owner metadata at ${worktreePath}.`,
      error,
    );
    return 'unavailable';
  }
  if (!statePath) return checkoutMissing ? 'not-owned' : 'unavailable';

  let state: WorktreeOwnerState | null;
  try {
    state = parseOwnerState(JSON.parse(await fs.readFile(statePath, 'utf8')));
  } catch (error) {
    return isMissingPathError(error) ? 'not-owned' : 'unavailable';
  }
  if (!state) return 'unavailable';
  return state.ownerSessionId === sessionId
    ? 'owned-by-session'
    : 'owned-by-another-session';
}

/**
 * Release lifecycle authority without touching the worktree itself.
 *
 * This is used when an owning session explicitly switches into another
 * existing worktree. The compare-before-delete check prevents one session
 * from clearing another session's ownership metadata.
 *
 * 日本語
 * worktree 自体には触れずに、そのライフサイクル（削除など）を管理する権限だけを手放す。
 *
 * 所有しているセッションが、明示的に別の既存 worktree へ切り替えるときに使う。
 * 削除前に中身を比較する（compare-before-delete）ことで、あるセッションが別のセッションの
 * 所有者メタデータを消してしまうのを防ぐ。
 */
export async function releaseWorktreeOwnership(
  worktreePath: string,
  sessionId: string,
  allowHookDirectory = true,
): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const statePath = await resolveWorktreeOwnerStatePath(
      worktreePath,
      allowHookDirectory,
      sessionId,
    );
    if (!statePath) return false;
    const state = await readWorktreeOwnerState(
      worktreePath,
      allowHookDirectory,
    );
    if (state?.ownerSessionId !== sessionId) return false;
    await fs.unlink(statePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      runLogger.warn(
        `Failed to release worktree owner metadata at ${worktreePath}.`,
        error,
      );
    }
    return false;
  }
}

/**
 * 以可恢复的交接语义释放旧 Worktree owner。
 *
 * 与普通 leave 不同，交接时 owner 文件已被删除表示此前步骤已完成；其他
 * 无法验证的情况必须保守保留交接标记，等待后续恢复重试。
 *
 * 日本語
 * 復旧可能な「引き継ぎ（handoff）」の意味論で、旧 worktree の所有権を解放する。
 *
 * 普通の退出（leave）と違い、引き継ぎ時に所有者ファイルが既に削除されていることは
 * 「前回の手順が完了済み」を意味する（'already-released' として成功扱い）。それ以外の
 * 検証できない状況では、安全側に倒して引き継ぎマーカーを残し、後の復旧・再試行を待たなければならない。
 * 【補足】引き継ぎマーカーは transcript 側に記録されており、プロセスが途中で落ちても次回起動時に
 * worktreeSessionService.ts がこの関数を再実行して続きから処理できる（冪等性が重要）。
 */
export async function releaseWorktreeOwnershipForHandoff(
  worktreePath: string,
  sessionId: string,
  /** 提供原项目以识别遗留 Git 注册；非 Hook 退出恢复只使用此注册表。 （元プロジェクトを渡すと、残っている Git 登録を特定できる。フック製でない worktree の退出復旧では、この登録だけを使う） */
  originalCwd?: string,
  allowHookDirectory = true,
): Promise<WorktreeHandoffReleaseResult> {
  if (!sessionId) return 'unavailable';

  if (!originalCwd) {
    try {
      const stat = await fs.stat(worktreePath);
      if (!stat.isDirectory()) return 'unavailable';
    } catch (error) {
      return isMissingPathError(error) ? 'already-released' : 'unavailable';
    }
  }

  let statePath: string | null;
  try {
    statePath =
      originalCwd && !allowHookDirectory
        ? await resolveRegisteredWorktreeOwnerStatePath(
            originalCwd,
            worktreePath,
          )
        : await resolveWorktreeOwnerStatePath(
            worktreePath,
            allowHookDirectory,
            sessionId,
            originalCwd,
          );
  } catch (error) {
    if (error instanceof MissingHookCheckoutError)
      return 'missing-hook-checkout';
    if (!isMissingPathError(error)) {
      runLogger.warn(
        `Cannot resolve pending worktree ownership at ${worktreePath}.`,
        error,
      );
    }
    return !originalCwd && isMissingPathError(error)
      ? 'already-released'
      : 'unavailable';
  }
  if (!statePath)
    return originalCwd && !allowHookDirectory
      ? 'already-released'
      : 'unavailable';

  return releaseOwnerStateFile(statePath, sessionId);
}

/**
 * 在同一 checkout 预占锁内，先定位 owner，再执行 Hook，最后按原位置核对并释放。
 * 仅用于本次已确认的删除，不持久化路径，也不能用于推断重启后的历史 owner 位置。
 *
 * 日本語
 * 同じ checkout の予約ロックを保持したまま、(1) 所有者ファイルの位置を特定し、(2) 削除用フックを実行し、
 * (3) 最初に特定した位置で所有者を照合してから解放する、という 3 段階で使う。
 * 今回確認済みの削除にだけ使い、パスは永続化しない。再起動後に過去の所有者の位置を推測する用途にも使えない。
 * 【補足】フックが checkout を消すと、後から所有者ファイルの位置を判定できなくなるため、
 * フック実行前に位置を確定し、解放処理をクロージャ（関数）として返している。
 */
export async function prepareHookWorktreeOwnershipRelease(
  worktreePath: string,
  sessionId: string,
): Promise<() => Promise<WorktreeHandoffReleaseResult>> {
  const statePath = await resolveWorktreeOwnerStatePath(
    worktreePath,
    true,
    sessionId,
  );
  if (!sessionId || !statePath) {
    throw new Error(`Cannot verify Hook worktree ownership at ${worktreePath}.`);
  }
  return () => releaseOwnerStateFile(statePath, sessionId);
}

// 【補足】所有者ファイルを読み、自分のセッション ID と一致する場合だけ削除する共通処理。
// ファイルが無ければ 'already-released'、読めなければ 'unavailable'。
async function releaseOwnerStateFile(
  statePath: string,
  sessionId: string,
): Promise<WorktreeHandoffReleaseResult> {
  let state: WorktreeOwnerState | null;
  try {
    state = parseOwnerState(JSON.parse(await fs.readFile(statePath, 'utf8')));
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ? 'already-released'
      : 'unavailable';
  }
  if (!state) return 'unavailable';
  if (state.ownerSessionId !== sessionId) {
    return 'owned-by-another-session';
  }

  try {
    await fs.unlink(statePath);
    return 'released';
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ? 'already-released'
      : 'unavailable';
  }
}

/** 缺失的 checkout 指针可用原仓库注册证明；不能覆盖仍存在的另一套 Git 身份。 （checkout の .git 指針が消えていても、元リポジトリ側の登録で worktree だったと証明できる。ただし別の Git の身元情報がまだ存在する場合はそちらを優先し、上書きしない） */
export async function hasRegisteredWorktree(
  originalCwd: string,
  worktreePath: string,
): Promise<boolean> {
  return (
    (await resolveRegisteredOwnerFallback(originalCwd, worktreePath)) !== null
  );
}

/** 共享注册回退的前置条件；释放时仍在锁内重新定位、读取并核对 owner。 （元リポジトリの登録へフォールバックする際の共通の前提チェック。実際の解放時には、ロック内で改めて位置特定・読み込み・所有者照合を行う） */
// 【補足】checkout 側に .git も隠しマーカーも無いときだけ、元リポジトリの登録を探す（あれば null を返し、通常経路に任せる）。
async function resolveRegisteredOwnerFallback(
  originalCwd: string,
  worktreePath: string,
): Promise<string | null> {
  if (
    (await hasOwnerControlPath(path.join(worktreePath, '.git'))) ||
    (await hasOwnerControlPath(
      path.join(worktreePath, `.${WORKTREE_OWNER_FILE}`),
    ))
  )
    return null;
  return resolveRegisteredWorktreeOwnerStatePath(
    originalCwd,
    worktreePath,
    true,
  );
}

/** 退出中断后 .git 指针可能已消失；只从原仓库的注册记录定位旧 owner。 （退出処理が中断された後は .git 指針が消えている可能性があるため、元リポジトリの登録記録だけから旧所有者ファイルを探す） */
// 【補足】git worktree は、元リポジトリの <共通 .git>/worktrees/<名前>/gitdir ファイルに
// 「checkout 側の .git ファイルの絶対パス」を記録している（逆リンク = backlink）。
// 手順:
//   1. 各登録ディレクトリの gitdir を読み、指す先のディレクトリが対象 worktree と一致するものを探す。
//   2. 一致が 2 つ以上あれば曖昧なので例外。1 つならその登録ディレクトリ内の所有者ファイルパスを返す。
//   3. 一致が無く、壊れた登録（gitdir 欠落など）があった場合は、それが対象だった可能性を否定できないので例外。
// パス比較は canonicalize（実パス化）+ NFC 正規化（macOS のファイル名の Unicode 表記揺れ対策）で行う。
async function resolveRegisteredWorktreeOwnerStatePath(
  originalCwd: string,
  worktreePath: string,
  allowNonGitSource = false,
): Promise<string | null> {
  const layout = await resolveGitRepositoryLayout(originalCwd);
  if (!layout) {
    if (allowNonGitSource) {
      let directory = await fs.realpath(originalCwd);
      // 无 Git 的 Hook 来源可以没有注册表；存在 Git 标记却无法解析时必须保守失败。
      // （Git でないフックの作成元なら登録が無くてもよい（null を返す）。親方向にたどって .git の
      //  痕跡があるのに解析できない場合は、安全側に倒して失敗させる）
      while (!(await hasOwnerControlPath(path.join(directory, '.git')))) {
        const parent = path.dirname(directory);
        if (parent === directory) return null;
        directory = parent;
      }
    }
    throw new Error('Cannot resolve the original Git repository.');
  }
  const canonicalize = async (directory: string) =>
    (await canonicalizeWorktreePath(directory)).normalize('NFC');
  const target = await canonicalize(worktreePath);
  const registrationsDir = path.join(layout.commonDir, 'worktrees');
  const entries = await fs
    .readdir(registrationsDir, { withFileTypes: true })
    .catch((error: unknown) => {
      if (isMissingPathError(error)) return [];
      throw error;
    });
  let ownerPath: string | null = null;
  let incompleteRegistration: string | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const gitDir = path.join(registrationsDir, entry.name);
    const backlinkPath = path.join(gitDir, 'gitdir');
    let backlink: string;
    try {
      backlink = await fs.readFile(backlinkPath, 'utf8');
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      incompleteRegistration ??= backlinkPath;
      continue;
    }
    const marker = path.resolve(gitDir, backlink.trim());
    if (!backlink.trim() || path.basename(marker) !== '.git') {
      incompleteRegistration ??= backlinkPath;
      continue;
    }
    if ((await canonicalize(path.dirname(marker))) !== target) continue;
    if (ownerPath) throw new Error('Ambiguous worktree registrations.');
    ownerPath = path.join(gitDir, WORKTREE_OWNER_FILE);
  }
  // 已找到唯一匹配时，无关的损坏注册不阻断它；没有匹配时不能据此声称已释放。
  // （一意な一致が見つかっていれば、無関係な壊れた登録があっても妨げにしない。
  //  一致が無いときは、壊れた登録がある以上「解放済み」とは主張できない）
  if (!ownerPath && incompleteRegistration) {
    throw new Error(
      `Cannot verify worktree registration for ${worktreePath}: incomplete record at ${incompleteRegistration}.`,
    );
  }
  return ownerPath;
}
