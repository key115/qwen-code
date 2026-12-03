/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worktree-aware session discovery.
 *
 * Provides helpers to discover same-repo worktree paths from Git metadata and
 * to list or resolve transcript sessions across those worktrees.
 *
 * 日本語
 * worktree を考慮したセッション探索。
 *
 * Git のメタデータから同じリポジトリに属する worktree のパスを見つけ出し、
 * それらの worktree をまたいで transcript（会話ログ）セッションを一覧・解決するための補助関数群。
 */

// 【補足】このファイルの役割:
// transcript は「プロジェクトのパス」ごとに ~/.qwen/projects/<パスをサニタイズした名前>/ という
// 置き場（このファイルでは bucket と呼ぶ）に保存される。git worktree を使うと同じリポジトリでも
// checkout ごとにパスが違うため、bucket が分かれてしまい、別 worktree で行った会話が
// --resume の一覧に出てこない。そこで本ファイルは:
//   1. 同じリポジトリの worktree 一覧を Git メタデータから求める（getSameRepoWorktreePaths）
//   2. ~/.qwen/projects/ 配下の bucket のうち、それらの worktree に属するものを探す
//      （名前の一致に加え、JSONL 内の cwd を読んで所属を推定する）
//   3. 複数 bucket のセッションをまとめて一覧化・番号付けし、ID や番号から再開対象を解決する
// を提供する。主な呼び出し元: packages/harness/cli/src/utils/sessionUtils.ts、
// cli/src/startup/rootCommandHandler.ts（--resume / --continue）、cli/src/acp/acpServer.ts、
// cli/src/headless/sessionResume.ts。1 bucket 内の読み込み自体は transcriptSessionService.ts に委ねる。

import {
  realpathSync,
  existsSync,
  createReadStream,
  statSync,
} from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import * as nodePath from 'node:path';
import { createInterface } from 'node:readline';
import { runLogger } from '../utils/runLogger.js';
import { isNodeError } from '../utils/errors.js';
import {
  CONFIG_DIR,
  sanitizePath,
  MAX_SANITIZED_LENGTH,
} from '../utils/paths.js';
import {
  getTranscriptProjectDir,
  getTranscriptProjectsDir,
} from './transcript-paths.js';
import {
  listTranscriptSessions,
  isSafeSessionFileStem,
  resolveTranscriptSessionById,
  type ListTranscriptSessionsOptions,
  type TranscriptSessionInfo,
  type ResolveTranscriptSessionResult,
  TranscriptSessionError,
} from './transcriptSessionService.js';
import { SessionStateStore } from './session-state-store.js';
import {
  getLegacyWorktreeState,
  projectLegacyWorktreeState,
  type PersistedWorktreeState,
} from './legacyWorktreeSessionState.js';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { decodeTranscriptLine } from './transcript/entry-codec.js';
import { beginResumeRead, isResumeReadError, type ResumeReadAttempt } from './transcript/resume-read-budget.js';

/**
 * Resolve symlinks, falling back to the original path on failure.
 *
 * 日本語
 * シンボリックリンクを解決した実パスを返す。失敗した場合（パスが存在しない等）は元のパスをそのまま返す。
 */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// ---------------------------------------------------------------------------
// Same-repo worktree path discovery
// （同じリポジトリに属する worktree パスの探索）
// ---------------------------------------------------------------------------

/**
 * Returns the absolute paths of all worktrees belonging to the same git
 * repository as `cwd`.
 *
 * - Reads the common Git directory and linked worktree gitdir files directly.
 * - The worktree containing `cwd` is placed first; others are sorted
 *   alphabetically.
 * - Returns an empty array when repository metadata is unavailable or `cwd`
 *   is not inside a repository.
 * - All paths are NFC-normalized for macOS compatibility.
 *
 * 日本語
 * `cwd` と同じ git リポジトリに属するすべての worktree の絶対パスを返す。
 *
 * - `git worktree list` コマンドは使わず、共通 Git ディレクトリ（commonDir）と、
 *   リンクされた各 worktree の gitdir ファイルを直接読む。
 * - `cwd` を含む worktree を先頭に置き、残りはアルファベット順に並べる。
 * - リポジトリのメタデータが取れない場合や `cwd` がリポジトリ外の場合は空配列を返す。
 * - macOS との互換のため、すべてのパスを Unicode の NFC 形式に正規化する
 *   （macOS のファイルシステムは濁点等を分解形 NFD で返すことがあり、文字列比較がずれるため）。
 * 【補足】手順:
 *   1. メインの checkout（commonDir が <repo>/.git ならその親）と現在の worktree を集合に入れる。
 *   2. <commonDir>/worktrees/<名前>/gitdir（checkout 側の .git ファイルへのパス）を読み、
 *      その場所が本当に同じ commonDir を指す worktree かを確認してから追加する。
 *   3. cwd を含む最も深い（長い）パスを「現在の worktree」として先頭にする。
 */
export async function getSameRepoWorktreePaths(cwd: string): Promise<string[]> {
  try {
    // Resolve symlinks on the input cwd for consistent comparison
    // (e.g., macOS /var/folders -> /private/var/folders).
    // （比較をぶれさせないため、入力 cwd のシンボリックリンクを解決する。
    //  例: macOS では /var/folders が実際には /private/var/folders を指す）
    const resolvedCwd = safeRealpath(cwd);

    const layout = await resolveGitRepositoryLayout(cwd);
    if (!layout) return [];

    const worktreePaths = new Set<string>();
    worktreePaths.add(safeRealpath(layout.worktreeRoot).normalize('NFC'));
    if (nodePath.basename(layout.commonDir) === '.git') {
      worktreePaths.add(
        safeRealpath(nodePath.dirname(layout.commonDir)).normalize('NFC'),
      );
    }

    const linkedWorktreesDir = nodePath.join(layout.commonDir, 'worktrees');
    const entries = await readdir(linkedWorktreesDir, {
      withFileTypes: true,
    }).catch(() => []);
    const linkedPaths = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          try {
            const privateGitDir = nodePath.join(linkedWorktreesDir, entry.name);
            const gitFile = (
              await readFile(nodePath.join(privateGitDir, 'gitdir'), 'utf8')
            ).trim();
            if (!gitFile) return null;
            const resolvedGitFile = nodePath.isAbsolute(gitFile)
              ? gitFile
              : nodePath.resolve(privateGitDir, gitFile);
            const candidateRoot = nodePath.dirname(resolvedGitFile);
            const candidateLayout = await resolveGitRepositoryLayout(
              candidateRoot,
            );
            if (
              !candidateLayout?.isWorktree ||
              normalizePathForCompare(candidateLayout.commonDir) !==
                normalizePathForCompare(layout.commonDir)
            ) {
              return null;
            }
            return safeRealpath(candidateLayout.worktreeRoot).normalize('NFC');
          } catch {
            return null;
          }
        }),
    );
    for (const linkedPath of linkedPaths) {
      if (linkedPath) worktreePaths.add(linkedPath);
    }

    // Sort: current worktree first (the one containing cwd), then alphabetically.
    // Use longest matching path to find the most specific worktree containing cwd.
    //
    // 日本語
    // 並び順: 現在の worktree（cwd を含むもの）を先頭に、残りはアルファベット順。
    // cwd を含む worktree のうち最も具体的な（パスが最長の）ものを選ぶ。
    // 【補足】managed worktree は <repo>/.qwen/worktrees/<slug> のようにメイン checkout の内側にあるため、
    // 単純に「cwd を含むか」だけだとメイン checkout も一致してしまう。最長一致でこれを避ける。
    const normalizedCwd = resolvedCwd.normalize('NFC');
    let currentWorktree: string | undefined;
    for (const p of worktreePaths) {
      if (normalizedCwd === p || normalizedCwd.startsWith(p + nodePath.sep)) {
        if (!currentWorktree || p.length > currentWorktree.length) {
          currentWorktree = p;
        }
      }
    }

    const others = [...worktreePaths]
      .filter((p) => p !== currentWorktree)
      .sort();

    const result = currentWorktree ? [currentWorktree, ...others] : [...others];

    runLogger.debug(
      `[worktree-discovery] getSameRepoWorktreePaths(${cwd}): found ${result.length} worktree(s)`,
    );

    return result;
  } catch (error) {
    runLogger.debug(
      `[worktree-discovery] getSameRepoWorktreePaths failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

// ---------------------------------------------------------------------------
// Path normalization helpers
// （パス正規化の補助関数）
// ---------------------------------------------------------------------------

/**
 * Normalizes a path for reliable comparison: resolves symlinks, normalizes
 * Unicode (NFC), and resolves to absolute.
 *
 * 日本語
 * 確実に比較できるようパスを正規化する: シンボリックリンクを解決し、Unicode を NFC に正規化し、絶対パスにする。
 */
export function normalizePathForCompare(p: string): string {
  const resolved = safeRealpath(p);
  return nodePath.resolve(resolved).normalize('NFC');
}

/**
 * Returns true if `child` is the same path as `parent` or a subdirectory of it.
 * Uses `path.relative()` to avoid startsWith false positives like
 * `/tmp/repo-extra` matching `/tmp/repo`.
 *
 * 日本語
 * `child` が `parent` と同じパス、またはそのサブディレクトリなら true を返す。
 * 文字列の startsWith だと `/tmp/repo-extra` が `/tmp/repo` に一致してしまう誤判定が起きるため、
 * `path.relative()` を使う（相対パスが '..' で始まらず絶対パスでもなければ内側）。
 */
export function isSameOrChildPath(child: string, parent: string): boolean {
  const childNorm = normalizePathForCompare(child);
  const parentNorm = normalizePathForCompare(parent);
  const rel = nodePath.relative(parentNorm, childNorm);
  return (
    rel === '' || (!!rel && !rel.startsWith('..') && !nodePath.isAbsolute(rel))
  );
}

// ---------------------------------------------------------------------------
// Worktree-aware session listing
// （worktree を考慮したセッション一覧）
// ---------------------------------------------------------------------------

/**
 * Represents a discovered transcript bucket with full identity.
 *
 * 日本語
 * 見つかった transcript の置き場（bucket）を、その身元情報一式とともに表す。
 */
interface TranscriptBucket {
  /** The real project root for this bucket (used for SessionStateStore, resume write-back). （この bucket の本当のプロジェクトルート。SessionStateStore や、再開後の書き戻し先に使う） */
  bucketProjectRoot: string;
  /** Absolute path to `~/.qwen/projects/<sanitized>`. Used for listing JSONL files. （bucket ディレクトリの絶対パス。JSONL ファイルの列挙に使う） */
  bucketProjectDir: string;
  /** The git worktree root that owns this bucket. （この bucket を所有する git worktree のルート） */
  ownerWorktreePath: string;
  /** Path to display in UI for source attribution. （どこ由来のセッションかを UI に表示するためのパス） */
  displaySourcePath: string;
}

// 【補足】現在の worktree ルートと、同じリポジトリに属すると判定された bucket の一覧。
interface TranscriptBucketSet {
  currentWorktreeRoot: string;
  buckets: TranscriptBucket[];
}

/**
 * JSONL 中的项目路径与实际存储目录匹配后，得到的仓库归属。
 *
 * 日本語
 * JSONL 内に記録されたプロジェクトパスが実際の保存ディレクトリ（bucket 名）と一致したときに得られる、リポジトリ上の所属。
 */
interface InferredBucketOwnership {
  /** 保留原始路径拼写，以便继续定位既有存储目录。 （元のパス表記をそのまま保持する。既存の保存ディレクトリを引き続き特定できるようにするため） */
  projectRoot: string;
  /** The worktree path that actually owns this cwd. （この cwd を実際に所有している worktree のパス） */
  ownerWorktreePath: string;
}

/**
 * Returns the managed worktree root encoded in a transcript cwd when that
 * worktree is no longer registered with Git.
 *
 * Managed worktrees live below `<repo>/<CONFIG_DIR>/worktrees/<slug>`. Once a
 * worktree is removed, its old cwd still sits below the main repository path,
 * so a plain parent-path match would incorrectly attribute its transcript to
 * the main worktree.
 *
 * 日本語
 * transcript の cwd が「既に Git から登録解除された managed worktree」の中を指している場合、
 * その managed worktree のルートを返す。
 *
 * managed worktree（Qwen Code が自分で作る worktree）は `<repo>/<CONFIG_DIR>/worktrees/<slug>` の下に置かれる。
 * worktree を削除した後も、その古い cwd はメインリポジトリのパスの内側にあるため、
 * 単純に親パスで照合すると、その transcript をメイン worktree のものと誤って判定してしまう。
 * 【補足】例: cwd = /repo/.qwen/worktrees/feat-x/src で feat-x が登録済み一覧に無ければ
 * /repo/.qwen/worktrees/feat-x を返す。
 */
function findRemovedManagedWorktreeRoot(
  projectRoot: string,
  worktreePaths: string[],
): string | undefined {
  const registered = new Set(worktreePaths.map(normalizePathForCompare));

  for (const worktreePath of worktreePaths) {
    const container = nodePath.join(
      normalizePathForCompare(worktreePath),
      CONFIG_DIR,
      'worktrees',
    );
    const relative = nodePath.relative(container, projectRoot);
    if (
      !relative ||
      relative.startsWith('..') ||
      nodePath.isAbsolute(relative)
    ) {
      continue;
    }

    const [slug] = relative.split(nodePath.sep);
    if (!slug) continue;

    const managedWorktreeRoot = nodePath.join(container, slug);
    if (!registered.has(managedWorktreeRoot)) {
      return managedWorktreeRoot;
    }
  }

  return undefined;
}

// 【補足】candidatePath が既知の worktree そのもの、または既知 worktree 直下の managed worktree
// （<worktree>/<CONFIG_DIR>/worktrees/<slug>、ちょうど 1 階層）であれば true。
function isRecognizedWorktreeOwner(
  candidatePath: string,
  knownWorktreePaths: readonly string[],
): boolean {
  const normalizedCandidate = normalizePathForCompare(candidatePath);
  if (
    knownWorktreePaths.some(
      (worktreePath) =>
        normalizePathForCompare(worktreePath) === normalizedCandidate,
    )
  ) {
    return true;
  }

  return knownWorktreePaths.some((worktreePath) => {
    const managedWorktreeContainer = nodePath.join(
      normalizePathForCompare(worktreePath),
      CONFIG_DIR,
      'worktrees',
    );
    const relative = nodePath.relative(
      managedWorktreeContainer,
      normalizedCandidate,
    );
    return (
      !!relative &&
      !relative.startsWith('..') &&
      !nodePath.isAbsolute(relative) &&
      !relative.includes(nodePath.sep)
    );
  });
}

// 【補足】bucket 内の JSONL を更新日時の新しい順に最大 maxFiles 件返す。
// 所属推定に使うのは最近のファイルだけで十分なため、全ファイルを読まずに済ませる。
async function listRecentTranscriptFiles(
  bucketDir: string,
  maxFiles: number,
): Promise<string[]> {
  const files = await readdir(bucketDir);
  return (
    await Promise.all(
      files
        .filter((file) => file.endsWith('.jsonl'))
        .map(async (file) => {
          const filePath = nodePath.join(bucketDir, file);
          try {
            const stats = await stat(filePath);
            return { file, mtimeMs: stats.mtimeMs };
          } catch {
            return null;
          }
        }),
    )
  )
    .filter((entry): entry is { file: string; mtimeMs: number } => !!entry)
    .sort((left, right) =>
      right.mtimeMs !== left.mtimeMs
        ? right.mtimeMs - left.mtimeMs
        : right.file.localeCompare(left.file),
    )
    .slice(0, maxFiles)
    .map((entry) => nodePath.join(bucketDir, entry.file));
}

// 【補足】最近の JSONL それぞれから、記録されたプロジェクトルート（bucket 名と一致する cwd）を読み出す。
async function readRecentTranscriptProjectRoots(
  bucketDir: string,
  maxFiles = 3,
): Promise<string[]> {
  const filePaths = await listRecentTranscriptFiles(bucketDir, maxFiles);
  const roots: string[] = [];
  for (const filePath of filePaths) {
    const projectRoot = await readTranscriptBucketProjectRoot(filePath);
    if (projectRoot) {
      roots.push(projectRoot);
    }
  }
  return roots;
}

/**
 * 从最近的 JSONL 读取与 bucket 匹配的项目路径，再校验其仓库归属。
 * Hook 的执行目录可位于其他仓库；它不能替代原项目的存储身份。
 *
 * 日本語
 * 最近の JSONL から bucket と一致するプロジェクトパスを読み取り、そのパスがどのリポジトリ（worktree）に
 * 属するかを検証する。フックで作られた作業ディレクトリは別リポジトリにあることもあるが、
 * それを元プロジェクトの保存上の身元の代わりにしてはいけない。
 * 【補足】bucket 名はパスをサニタイズ（/ を - に置換等）したもので、長いパスは切り詰め + ハッシュ化されるため
 * 名前から元のパスを完全には復元できない。そこで JSONL の中身から実パスを得て所属を判定する。
 */
async function inferBucketOwnership(
  bucketDir: string,
  worktreePaths: string[],
  maxFiles = 3,
): Promise<InferredBucketOwnership | null> {
  try {
    const projectRoots = await readRecentTranscriptProjectRoots(
      bucketDir,
      maxFiles,
    );
    for (const projectRoot of projectRoots) {
      const removedManagedWorktreeRoot = findRemovedManagedWorktreeRoot(
        projectRoot,
        worktreePaths,
      );
      if (removedManagedWorktreeRoot) {
        return {
          projectRoot,
          ownerWorktreePath: removedManagedWorktreeRoot,
        };
      }

      // Find the longest (most specific) matching worktree path.
      // （一致する worktree パスのうち最長＝最も具体的なものを探す）
      let bestMatch: string | undefined;
      for (const wtPath of worktreePaths) {
        if (isSameOrChildPath(projectRoot, wtPath)) {
          if (!bestMatch || wtPath.length > bestMatch.length) {
            bestMatch = wtPath;
          }
        }
      }
      // A nested independent repository is still a filesystem child of the
      // current checkout. Only accept the path match when Git confirms that
      // both locations share the same common directory (linked worktrees do;
      // nested repositories do not).
      //
      // 日本語
      // 入れ子になった独立リポジトリ（checkout 内に別の git clone を置いた場合など）も、
      // ファイルシステム上は現在の checkout の子である。そのため、Git で両者が同じ共通ディレクトリ
      // （commonDir）を共有していると確認できた場合だけパスの一致を採用する
      // （リンクされた worktree は共有している。入れ子のリポジトリは共有していない）。
      if (
        bestMatch &&
        (await pathsBelongToSameGitRepository(projectRoot, bestMatch))
      ) {
        return { projectRoot, ownerWorktreePath: bestMatch };
      }
    }
  } catch {
    // Bucket dir unreadable.
    // （bucket ディレクトリが読めない。所属不明として null を返す）
  }
  return null;
}

// 【補足】2 つのパスが同じ commonDir（共有 .git ディレクトリ）を持つ＝同じリポジトリかを判定する。
async function pathsBelongToSameGitRepository(
  left: string,
  right: string,
): Promise<boolean> {
  const [leftCommonDir, rightCommonDir] = await Promise.all([
    readGitCommonDir(left),
    readGitCommonDir(right),
  ]);
  return (
    leftCommonDir !== undefined &&
    rightCommonDir !== undefined &&
    leftCommonDir === rightCommonDir
  );
}

async function readGitCommonDir(cwd: string): Promise<string | undefined> {
  const layout = await resolveGitRepositoryLayout(cwd);
  return layout ? normalizePathForCompare(layout.commonDir) : undefined;
}

/**
 * 流式读取存储归属，不依赖启动元数据的行数。项目路径必须与实际 bucket
 * 编码相符；旧 bucket 仍可使用消息 cwd，不能被 Worktree 的 originalCwd 误改。
 *
 * 日本語
 * JSONL をストリームで 1 行ずつ読み、保存上の所属（どのプロジェクトパスの bucket か）を求める。
 * 起動時メタデータが何行目にあるかには依存しない。採用するプロジェクトパスは、実際の bucket 名の
 * エンコード結果と一致しなければならない。古い bucket ではメッセージの cwd も使えるが、
 * worktree の originalCwd によって誤った所属に書き換えられてはならない。
 * 【補足】候補は worktree-state の originalCwd、workspace-directories の各ディレクトリ、各エントリの cwd。
 * sanitizePath(候補) が bucket 名と一致した最初の候補を返す。
 * strict = true のときは読み取りエラーを呼び出し側へ投げる（削除対象の確認など、読めないことを無視できない用途）。
 * readline の `for await` は 1 行ずつ非同期に読むので、巨大ファイルでもメモリを圧迫しない。
 */
async function readTranscriptBucketProjectRoot(
  filePath: string,
  strict = false,
  attempt?: ResumeReadAttempt,
): Promise<string | null> {
  const bucketName = normalizeTranscriptBucketNameForCompare(
    nodePath.basename(nodePath.dirname(filePath)),
  );
  const sessionId = nodePath.basename(filePath, '.jsonl');
  const stream = createReadStream(filePath, {
    encoding: 'utf8',
    signal: attempt?.signal,
  });
  const rl = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const rawLine of rl) {
      attempt?.check();
      const line = rawLine.trim();
      if (!line) continue;
      const decoded = decodeTranscriptLine(line);
      if (decoded.kind !== 'entry') continue;
      const entry = decoded.entry;
      if ('sessionId' in entry && entry.sessionId !== sessionId) continue;
      const candidates =
        entry.type === 'worktree-state'
          ? [entry.worktreeSession?.originalCwd]
          : entry.type === 'workspace-directories'
            ? entry.directories
            : 'cwd' in entry
              ? [entry.cwd]
              : [];
      for (const candidate of candidates) {
        if (
          typeof candidate === 'string' &&
          nodePath.isAbsolute(candidate) &&
          normalizeTranscriptBucketNameForCompare(sanitizePath(candidate)) ===
            bucketName
        ) {
          return candidate;
        }
      }
    }
  } catch (error) {
    if (strict) throw error;
    // Browsing may skip unreadable files; deletion must surface read errors.
    // （一覧表示では読めないファイルを飛ばしてよいが、削除処理では読み取りエラーを表に出す必要がある）
  } finally {
    // 【補足】途中で return してもストリームとファイルハンドルを確実に閉じる。
    rl.close();
    stream.destroy();
  }
  return null;
}

// 【補足】Windows のファイルシステムは大文字小文字を区別しないため、bucket 名の比較を小文字に揃える。
function normalizeTranscriptBucketNameForCompare(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

/**
 * 物理项目身份：跟随 symlink/junction（Windows 同时展开 8.3 短名）后的路径，
 * 用于判断两个字面路径是否指向同一目录。路径不可访问时退回字面绝对路径。
 *
 * 日本語
 * 物理的なプロジェクトの身元キー: シンボリックリンク / ジャンクションをたどった後のパス
 * （Windows では 8.3 形式の短い名前も展開する）。2 つの文字列上のパスが同じディレクトリを指すかの判定に使う。
 * パスにアクセスできない場合は、文字どおりの絶対パスにフォールバックする。
 */
function toProjectIdentityKey(projectPath: string): string {
  let resolved: string;
  try {
    resolved = realpathSync.native(projectPath);
  } catch {
    resolved = projectPath;
  }
  // realpath preserves the filesystem's spelling. Unicode normalization (or
  // case folding on case-sensitive Windows directories) is not file identity.
  // （realpath はファイルシステム上の表記をそのまま保つ。Unicode 正規化や、大文字小文字を
  //  区別する設定の Windows ディレクトリでの大小文字の同一視は、ファイルの同一性を意味しないので行わない）
  return nodePath.resolve(resolved);
}

/**
 * 判断两个字面路径是否为同一物理目录：先比较解析后的路径，再比较文件身份
 * （POSIX 为 st_dev + st_ino，Windows 为卷序列号 + FileID），覆盖 bind mount
 * 等 realpath 无法归一的别名。路径不可访问时只按解析后的路径判断。
 *
 * 日本語
 * 2 つのパスが物理的に同じディレクトリかを判定する。まず解決後のパスを比べ、次にファイルの身元
 * （POSIX ではデバイス番号 st_dev + inode 番号 st_ino、Windows ではボリュームシリアル番号 + FileID）を比べる。
 * これで bind mount のように realpath では同一化できない別名もカバーする。
 * パスにアクセスできない場合は解決後パスの比較結果だけで判断する。
 * 【補足】`{ bigint: true }` は inode 等を BigInt（`0n` のような任意精度整数）で返させるオプション。
 * Windows の FileID は 64 ビットで JavaScript の number（倍精度浮動小数点）では精度が落ちるため。
 * ino が 0 のファイルシステム（同一性を保証できない）では一致とみなさない。
 */
function isSameProjectDirectory(left: string, right: string): boolean {
  if (toProjectIdentityKey(left) === toProjectIdentityKey(right)) return true;
  try {
    const leftStat = statSync(left, { bigint: true });
    const rightStat = statSync(right, { bigint: true });
    return (
      leftStat.isDirectory() &&
      rightStat.isDirectory() &&
      leftStat.ino !== 0n &&
      leftStat.dev === rightStat.dev &&
      leftStat.ino === rightStat.ino
    );
  } catch {
    return false;
  }
}

/**
 * 返回会话记录中与所在 bucket 名编码一致的项目路径，即写入时用来派生该
 * bucket 的项目根。旧记录没有可识别路径时返回 undefined。
 *
 * 日本語
 * セッション情報に記録されたパスのうち、所属 bucket の名前とエンコード結果が一致するもの、
 * つまり書き込み時にその bucket 名を導くのに使われたプロジェクトルートを返す。
 * 古い記録で判別できるパスがない場合は undefined。
 */
function findRecordedBucketOwnerPath(
  session: TranscriptSessionInfo,
  bucketProjectDir: string,
): string | undefined {
  const bucketName = normalizeTranscriptBucketNameForCompare(
    nodePath.basename(bucketProjectDir),
  );
  const candidates = [
    session.worktreeSession?.originalCwd,
    session.originalCwd,
    ...(session.directories ?? []),
    session.cwd,
  ];
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === 'string' &&
      nodePath.isAbsolute(candidate) &&
      normalizeTranscriptBucketNameForCompare(sanitizePath(candidate)) ===
        bucketName,
  );
}

/**
 * bucket 名是项目路径的有损编码，不同目录（如等长的非 ASCII 目录名）会折叠进
 * 同一个 bucket。会话记录的归属路径指向另一个物理目录时，它属于折叠进来的
 * 其他项目，当前项目不能列出或恢复它。
 *
 * 日本語
 * bucket 名はプロジェクトパスの非可逆（lossy）なエンコードなので、別々のディレクトリ
 * （例: 同じ長さの非 ASCII 名ディレクトリ。英数字以外はすべて '-' に置換されるため）が同じ bucket に
 * まとめられてしまうことがある。セッション記録の所属パスが別の物理ディレクトリを指している場合、
 * それはまとめて入り込んだ他プロジェクトのセッションなので、現在のプロジェクトで一覧表示・再開してはいけない。
 * 【補足】例: /work/日本 と /work/中国 はどちらも -work--- のような同じ bucket 名になりうる。
 */
function belongsToFoldedForeignProject(
  session: TranscriptSessionInfo,
  bucket: Pick<TranscriptBucket, 'bucketProjectRoot' | 'bucketProjectDir'>,
): boolean {
  const ownerPath = findRecordedBucketOwnerPath(
    session,
    bucket.bucketProjectDir,
  );
  return (
    ownerPath !== undefined &&
    !isSameProjectDirectory(ownerPath, bucket.bucketProjectRoot)
  );
}

/**
 * Discovers all project buckets under `~/.qwen/projects/` that belong to
 * any of the given worktree paths. This includes:
 * - Exact matches (the worktree root itself, e.g., `/repo` → `-repo`)
 * - Subdirectory matches (e.g., `/repo/packages/foo` → `-repo-packages-foo`)
 *
 * For subdirectory buckets, ownership is validated using the project path
 * recorded in the bucket's JSONL files. This prevents sibling repos with
 * similar sanitized names (e.g., `/tmp/repo-subdir` vs `/tmp/repo/subdir`)
 * from being incorrectly included.
 *
 * 日本語
 * `~/.qwen/projects/` 配下の bucket のうち、与えられたいずれかの worktree パスに属するものをすべて見つける。対象は:
 * - 完全一致（worktree ルートそのもの。例: `/repo` → `-repo`）
 * - サブディレクトリ一致（例: `/repo/packages/foo` → `-repo-packages-foo`。サブディレクトリで起動した場合）
 *
 * サブディレクトリの bucket は、その bucket の JSONL に記録されたプロジェクトパスを使って所属を検証する。
 * これにより、サニタイズ後の名前が似ている兄弟リポジトリ（例: `/tmp/repo-subdir` と `/tmp/repo/subdir`、
 * どちらも `-tmp-repo-subdir` になる）を誤って含めることを防ぐ。
 * 【補足】手順: (1) 各 worktree の bucket を完全一致として追加。(2) projects ディレクトリを走査し、
 * 名前の接頭辞で候補を絞る。(3) 候補ごとに inferBucketOwnership() を並列実行して所属を確定。
 */
async function discoverSameRepoBuckets(
  worktreePaths: string[],
): Promise<TranscriptBucket[]> {
  const indexed = worktreePaths.map((wtPath) => {
    // 根路径已带分隔符，生成子目录前缀前先去掉它，避免 C:\ 编码后重复追加 -。
    // 这里只调整匹配前缀，实际存储目录和后续 Git 归属校验仍使用原路径。
    // （ルートパス（例: C:\ や /）は末尾に区切り文字が付いているので、サブディレクトリ用の接頭辞を作る前に
    //  取り除く。そうしないと C:\ のエンコード結果の後ろに '-' が重複して付く。ここで調整するのは照合用の
    //  接頭辞だけで、実際の保存ディレクトリやその後の Git 所属検証には元のパスを使う）
    const prefixRoot = wtPath.endsWith(nodePath.sep)
      ? wtPath.slice(0, -1)
      : wtPath;
    return {
      path: wtPath,
      prefix: normalizeTranscriptBucketNameForCompare(sanitizePath(prefixRoot)),
      // 长路径使用未截断的编码前缀筛选候选，再通过 transcript cwd 验证归属。
      // （長いパスでは、切り詰める前のエンコード済み接頭辞で候補を絞り、その後 transcript の cwd で所属を検証する）
      rawPrefix: normalizeTranscriptBucketNameForCompare(
        prefixRoot.replace(/[^a-zA-Z0-9]/g, '-'),
      ),
    };
  });

  // Always include the worktree roots themselves as exact buckets.
  // （worktree ルート自身の bucket は、ディレクトリが実在しなくても常に完全一致の bucket として含める）
  const seen = new Set<string>();
  const results: TranscriptBucket[] = [];
  for (const wt of worktreePaths) {
    const key = normalizeTranscriptBucketNameForCompare(sanitizePath(wt));
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        bucketProjectRoot: wt,
        bucketProjectDir: getTranscriptProjectDir(wt),
        ownerWorktreePath: wt,
        displaySourcePath: wt,
      });
    }
  }

  // Scan ~/.qwen/projects/ for subdirectory buckets.
  // （~/.qwen/projects/ を走査してサブディレクトリの bucket を探す）
  try {
    const projectsDir = getTranscriptProjectsDir();
    if (!existsSync(projectsDir)) {
      return results;
    }

    const dirents = await readdir(projectsDir, { withFileTypes: true });

    // Collect candidate subdirectory buckets for parallel validation.
    // （並列で検証するため、サブディレクトリ bucket の候補をまず集める）
    const candidates: Array<{
      dirName: string;
      bucketDir: string;
    }> = [];

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const dirName = dirent.name;
      const dirNameForCompare =
        normalizeTranscriptBucketNameForCompare(dirName);
      if (seen.has(dirNameForCompare)) continue;

      for (const { prefix, rawPrefix } of indexed) {
        // For short paths: rawPrefix === prefix, use prefix + '-' for exact prefix match.
        // For long paths (rawPrefix > MAX_SANITIZED_LENGTH): the dirName is truncated+hashed
        // so it will be shorter than rawPrefix. Use the truncated raw prefix for candidate
        // detection; transcript cwd validation will filter out false positives.
        //
        // 日本語
        // 短いパス: rawPrefix === prefix なので、prefix + '-' で接頭辞が正確に一致するかを見る。
        // 長いパス（rawPrefix が MAX_SANITIZED_LENGTH 超）: ディレクトリ名は切り詰め + ハッシュ付与されて
        // rawPrefix より短くなる。そこで切り詰めた rawPrefix で候補を検出し、誤検出は後段の
        // transcript cwd による検証で取り除く。
        const candidatePrefix =
          rawPrefix.length > MAX_SANITIZED_LENGTH
            ? rawPrefix.slice(0, MAX_SANITIZED_LENGTH)
            : rawPrefix;
        const isCandidate =
          (dirNameForCompare.startsWith(candidatePrefix + '-') ||
            dirNameForCompare.startsWith(prefix + '-')) &&
          dirNameForCompare !== prefix;
        if (isCandidate) {
          candidates.push({
            dirName,
            bucketDir: nodePath.join(projectsDir, dirName),
          });
          break;
        }
      }
    }

    // 校验 JSONL 的项目路径及 Git 归属，路径前缀只用于筛选候选。
    // （JSONL に記録されたプロジェクトパスと Git 上の所属を検証する。パス接頭辞は候補の絞り込みにしか使わない）
    const validations = await Promise.all(
      candidates.map(async (candidate) => {
        const ownership = await inferBucketOwnership(
          candidate.bucketDir,
          worktreePaths,
        );
        return { ...candidate, ownership };
      }),
    );

    for (const { dirName, bucketDir, ownership } of validations) {
      if (ownership) {
        seen.add(normalizeTranscriptBucketNameForCompare(dirName));
        results.push({
          bucketProjectRoot: ownership.projectRoot,
          bucketProjectDir: bucketDir,
          ownerWorktreePath: ownership.ownerWorktreePath,
          displaySourcePath: ownership.projectRoot,
        });
      } else {
        runLogger.debug(
          `[worktree-discovery] skipping bucket "${dirName}": prefix matched but transcript project ownership could not be verified`,
        );
      }
    }
  } catch (error) {
    runLogger.debug(
      `[worktree-discovery] failed to scan projects dir: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return results;
}

// 【補足】現在のプロジェクトから「同じリポジトリの bucket 一式」を求める。
// Git リポジトリでなければ（worktreePaths が空）、下の論理 bucket 1 つだけになる。
async function getSameRepoTranscriptBucketSet(
  currentProjectRoot: string,
): Promise<TranscriptBucketSet> {
  const worktreePaths = await getSameRepoWorktreePaths(currentProjectRoot);
  const currentWorktreeRoot = worktreePaths[0] ?? currentProjectRoot;
  const buckets =
    worktreePaths.length === 0
      ? []
      : await discoverSameRepoBuckets(worktreePaths);

  // getSameRepoWorktreePaths resolves cwd through realpath, so a symlinked
  // launch cwd (logical !== real) yields buckets keyed only by the real path.
  // Sessions are written under the logical cwd bucket, so always include it or
  // resume/list would never find them.
  //
  // 日本語
  // getSameRepoWorktreePaths は cwd を realpath で解決するので、シンボリックリンク経由で起動した場合
  // （論理パス !== 実パス）、bucket は実パスをキーにしたものしか得られない。しかしセッションは
  // 論理 cwd の bucket に書き込まれるため、それを常に含めないと、再開や一覧でそのセッションが見つからない。
  const logicalBucket: TranscriptBucket = {
    bucketProjectRoot: currentProjectRoot,
    bucketProjectDir: getTranscriptProjectDir(currentProjectRoot),
    ownerWorktreePath: currentWorktreeRoot,
    displaySourcePath: currentProjectRoot,
  };
  const logicalDirKey = normalizeTranscriptBucketNameForCompare(
    logicalBucket.bucketProjectDir,
  );
  const alreadyPresent = buckets.some(
    (bucket) =>
      normalizeTranscriptBucketNameForCompare(bucket.bucketProjectDir) ===
      logicalDirKey,
  );

  return {
    currentWorktreeRoot,
    buckets: alreadyPresent ? buckets : [logicalBucket, ...buckets],
  };
}

// 【補足】同一リポジトリ横断の一覧取得オプション。各項目の意味は transcriptSessionService.ts の
// ListTranscriptSessionsOptions と同じで、currentProjectRoot が探索の起点になる。
export interface ListSameRepoTranscriptSessionsOptions {
  currentProjectRoot: string;
  currentSessionId?: string;
  includeFullContent?: boolean;
  lightweight?: boolean;
  forResume?: boolean;
  resumeAttempt?: ResumeReadAttempt;
}

// 【補足】2 つの範囲（scope）の一覧。current = 現在の worktree のセッションのみ、
// all = 同じリポジトリの全 worktree のセッション。ピッカーで表示範囲を切り替えるのに使う。
export interface TranscriptSessionScopes {
  current: TranscriptSessionInfo[];
  all: TranscriptSessionInfo[];
}

interface LoadedTranscriptBucket {
  bucket: TranscriptBucket;
  sessions: TranscriptSessionInfo[];
}

// 【補足】旧形式（JSONL ではなく別ファイル = sidecar に保存されていた）worktree 状態を読む。読めなければ null。
async function readSessionWorktreeState(
  projectRoot: string,
  sessionId: string,
): Promise<PersistedWorktreeState | null> {
  try {
    return await getLegacyWorktreeState(
      new SessionStateStore({ projectRoot, sessionId }),
    );
  } catch (error) {
    runLogger.debug(
      `[worktree-discovery] failed to read worktree state for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * Adds transcript storage, logical-project, and worktree-source identity to a
 * session.
 *
 * A worktree session may keep writing its transcript to the original bucket
 * (for example when an explicit cwd is also supplied). In that case the
 * JSONL worktree state is authoritative when present. The legacy sidecar is
 * consulted only for transcripts written before `worktree-state` existed.
 * transcriptProjectRoot remains unchanged for resume write-back.
 *
 * 日本語
 * セッション情報に、transcript の保存場所・論理プロジェクト・出所の worktree という 3 種類の身元情報を付け加える。
 *
 * worktree 内のセッションでも、transcript は元の bucket に書き続けることがある
 * （例: cwd も明示的に指定された場合）。その場合、JSONL 内の worktree 状態があればそれを正とする。
 * 旧形式の sidecar ファイルは、`worktree-state` エントリが存在する以前に書かれた transcript に対してだけ参照する。
 * transcriptProjectRoot は、再開後の書き戻し先として変更しない。
 * 【補足】結果として session.sourceWorktreePath が設定されるのは「現在の worktree 以外から来たセッション」だけで、
 * UI はこれを使って「別 worktree のセッション」と表示する。
 * logicalWorktreePathsByProjectRoot は Git 探索結果の Promise キャッシュで、同じプロジェクトに対する
 * getSameRepoWorktreePaths() の重複実行を避ける（Promise をキャッシュするので並行呼び出しでも 1 回で済む）。
 */
async function annotateSessionSource(
  session: TranscriptSessionInfo,
  bucket: TranscriptBucket,
  currentWorktreeRoot: string,
  knownWorktreePaths: readonly string[],
  logicalWorktreePathsByProjectRoot: Map<string, Promise<string[]>>,
): Promise<void> {
  session.transcriptProjectRoot = bucket.bucketProjectRoot;
  session.transcriptProjectDir = bucket.bucketProjectDir;

  let ownerWorktreePath = bucket.ownerWorktreePath;
  let displaySourcePath = bucket.displaySourcePath;
  let worktreeState = session.worktreeSession;
  if (worktreeState === undefined) {
    const legacyState = await readSessionWorktreeState(
      bucket.bucketProjectRoot,
      session.id,
    );
    if (legacyState) {
      worktreeState = projectLegacyWorktreeState(legacyState);
      // 将旧 sidecar 投影到与 JSONL 相同的公开 Session 结构，使
      // Headless、ACP 与 TUI 共用兼容行为，且不覆盖显式 null。
      // （旧 sidecar の内容を JSONL 由来と同じ公開セッション構造へ写し替え、ヘッドレス・ACP・TUI が
      //  同じ互換動作を共有できるようにする。明示的な null（worktree から退出済み）は上書きしない。
      //  ここに来るのは worktreeState === undefined の場合だけなので null は保たれる）
      session.worktreeSession = worktreeState;
      session.cwd = worktreeState.worktreePath;
    }
  }
  const logicalProjectPath =
    worktreeState?.originalCwd ??
    session.originalCwd ??
    session.directories?.[0] ??
    bucket.bucketProjectRoot;
  session.displayProjectPath = logicalProjectPath;

  // 【補足】出所 worktree の決定:
  //   (a) worktree 状態があり、そのパスが既知の worktree なら、それを出所とする。
  //   (b) worktree 状態がなく、追加ディレクトリ[0]（論理プロジェクト）が bucket と違う場合は、
  //       その論理プロジェクトが現在と同じリポジトリに属するか Git で確認し、属するならその worktree を出所とする。
  //   (c) それ以外は bucket の所有 worktree のまま。
  if (
    worktreeState?.worktreePath &&
    isRecognizedWorktreeOwner(worktreeState.worktreePath, knownWorktreePaths)
  ) {
    ownerWorktreePath = worktreeState.worktreePath;
    displaySourcePath = worktreeState.worktreePath;
  } else if (
    !worktreeState &&
    session.directories?.[0] &&
    normalizePathForCompare(logicalProjectPath) !==
      normalizePathForCompare(bucket.bucketProjectRoot)
  ) {
    const logicalProjectRootKey = normalizePathForCompare(logicalProjectPath);
    let logicalWorktreePathsPromise =
      logicalWorktreePathsByProjectRoot.get(logicalProjectRootKey);
    if (!logicalWorktreePathsPromise) {
      logicalWorktreePathsPromise = getSameRepoWorktreePaths(logicalProjectPath);
      logicalWorktreePathsByProjectRoot.set(
        logicalProjectRootKey,
        logicalWorktreePathsPromise,
      );
    }
    const logicalWorktreePaths = await logicalWorktreePathsPromise;
    const belongsToCurrentRepo = logicalWorktreePaths.some(
      (worktreePath) =>
        normalizePathForCompare(worktreePath) ===
        normalizePathForCompare(currentWorktreeRoot),
    );
    const logicalOwnerWorktreePath = logicalWorktreePaths[0];
    if (belongsToCurrentRepo && logicalOwnerWorktreePath) {
      ownerWorktreePath = logicalOwnerWorktreePath;
      displaySourcePath = logicalProjectPath;
    }
  }

  if (
    normalizePathForCompare(ownerWorktreePath) !==
    normalizePathForCompare(currentWorktreeRoot)
  ) {
    session.sourceWorktreePath = displaySourcePath;
  }
}

// 【補足】複数 bucket のセッションを統合する: 同じ ID は更新日時が新しい方を残し、新しい順に並べて
// index を 1 から振り直す。map で新しいオブジェクトを作るので、scope ごとに別々の index を持てる。
function dedupeSortAndIndexSessions(
  loadedBuckets: LoadedTranscriptBucket[],
  scope: 'current' | 'all',
): TranscriptSessionInfo[] {
  const dedupedById = new Map<string, TranscriptSessionInfo>();
  for (const { sessions } of loadedBuckets) {
    for (const session of sessions) {
      const existing = dedupedById.get(session.id);
      if (
        !existing ||
        new Date(session.lastUpdated).getTime() >
          new Date(existing.lastUpdated).getTime()
      ) {
        if (existing) {
          runLogger.debug(
            `[worktree-discovery] duplicate session id ${session.id} in ${scope} scope: keeping ${session.transcriptProjectRoot} over ${existing.transcriptProjectRoot}`,
          );
        }
        dedupedById.set(session.id, session);
      }
    }
  }

  return Array.from(dedupedById.values())
    .sort(
      (left, right) =>
        new Date(right.lastUpdated).getTime() -
        new Date(left.lastUpdated).getTime(),
    )
    .map((session, index) => ({
      ...session,
      index: index + 1,
    }));
}

/**
 * Lists transcript sessions for the current worktree and all same-repo
 * worktrees in a single bucket scan.
 *
 * Each scope is deduplicated independently. This preserves a current-worktree
 * copy when another worktree contains a newer transcript with the same session
 * id, while retaining the existing newest-copy behavior for the all-worktrees
 * scope.
 *
 * 日本語
 * 1 回の bucket 走査で、現在の worktree のセッション一覧と、同じリポジトリの全 worktree のセッション一覧を両方作る。
 *
 * 重複除去は scope ごとに独立して行う。これにより、別の worktree に同じセッション ID のより新しい
 * transcript があっても current 側では現在の worktree のコピーを残しつつ、all 側では従来どおり
 * 最新のコピーを採用する、という動作になる。
 * 【補足】手順: (1) bucket 一式を求める。(2) 各 bucket を並列に listTranscriptSessions() で読む。
 * (3) 折り込まれた他プロジェクトのセッション（belongsToFoldedForeignProject と同じ考え方）を除外。
 * (4) annotateSessionSource() で出所情報を付与。(5) current / all それぞれで重複除去・番号付け。
 * 主な呼び出し元: packages/harness/cli/src/utils/sessionUtils.ts（セッションピッカー）。
 */
export async function listSameRepoTranscriptSessionScopes(
  options: ListSameRepoTranscriptSessionsOptions,
): Promise<TranscriptSessionScopes> {
  const {
    currentProjectRoot,
    currentSessionId,
    includeFullContent,
    lightweight,
  } = options;
  const listOpts: ListTranscriptSessionsOptions = {
    includeFullContent,
    lightweight: options.forResume ? true : lightweight,
    forResume: options.forResume,
    resumeAttempt: options.resumeAttempt,
  };
  const { currentWorktreeRoot, buckets } =
    await getSameRepoTranscriptBucketSet(currentProjectRoot);
  const worktreeCount = new Set(
    buckets.map((bucket) => bucket.ownerWorktreePath),
  ).size;
  const logicalWorktreePathsByProjectRoot = new Map<
    string,
    Promise<string[]>
  >();
  const knownWorktreePaths = buckets.map(
    (bucket) => bucket.ownerWorktreePath,
  );

  runLogger.debug(
    `[worktree-discovery] listing session scopes across ${buckets.length} bucket(s) from ${worktreeCount} worktree(s)`,
  );

  const loadedBuckets = await Promise.all(
    buckets.map(async (bucket) => {
      try {
        const candidates = await listTranscriptSessions(
          bucket.bucketProjectRoot,
          currentSessionId,
          { ...listOpts, projectDir: bucket.bucketProjectDir },
        );
        const sessions: TranscriptSessionInfo[] = [];
        for (const session of candidates) {
          options.resumeAttempt?.check();
          let ownerPath = findRecordedBucketOwnerPath(
            session,
            bucket.bucketProjectDir,
          );
          if (!ownerPath && session.isMetadataOnly) {
            // A bounded catalog can miss a cwd inside a large message line.
            // Only a complete ownership probe may establish that old data has
            // no project identity; an unreadable file must not be admitted.
            //
            // 日本語
            // 上限付きのカタログ読み取りでは、巨大なメッセージ行の中にある cwd を見落とすことがある。
            // 古いデータに「プロジェクトの身元情報が無い」と確定できるのは完全な所属調査だけであり、
            // 読めなかったファイルを一覧に入れてはいけない（そのため strict = true で読み、失敗したら除外する）。
            try {
              ownerPath =
                (await readTranscriptBucketProjectRoot(
                  session.sessionPath,
                  true,
                  options.resumeAttempt,
                )) ?? undefined;
            } catch (error) {
              options.resumeAttempt?.check();
              if (isResumeReadError(error)) throw error;
              runLogger.debug(
                `[worktree-discovery] skipping session ${session.id}: ownership probe failed: ${String(error)}`,
              );
              continue;
            }
          }
          if (
            ownerPath &&
            !isSameProjectDirectory(ownerPath, bucket.bucketProjectRoot)
          ) continue;
          session.transcriptScopeProjectRoot = bucket.bucketProjectRoot;
          sessions.push(session);
        }
        await Promise.all(
          sessions.map((session) =>
            annotateSessionSource(
              session,
              bucket,
              currentWorktreeRoot,
              knownWorktreePaths,
              logicalWorktreePathsByProjectRoot,
            ),
          ),
        );
        // 【補足】`satisfies T` は「この値が型 T に適合するか検査するが、値の型自体は推論結果のまま」にする
        // TypeScript 4.9 以降の構文（`as T` のような強制キャストとは異なり、型エラーを隠さない）。
        return { bucket, sessions } satisfies LoadedTranscriptBucket;
      } catch (error) {
        // 【補足】再開目的での予算超過・キャンセルは全体を止める。それ以外の bucket 単位の失敗は空扱いで続行。
        if (options.forResume && isResumeReadError(error)) throw error;
        runLogger.debug(
          `[worktree-discovery] failed to list sessions for bucket ${bucket.bucketProjectRoot}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { bucket, sessions: [] } satisfies LoadedTranscriptBucket;
      }
    }),
  );

  // 【補足】current 範囲は「出所が別 worktree でない」（sourceWorktreePath 未設定の）セッションだけ。
  const currentBuckets = loadedBuckets.map(({ bucket, sessions }) => ({
      bucket,
      sessions: sessions.filter((session) => !session.sourceWorktreePath),
    }));

  return {
    current: dedupeSortAndIndexSessions(currentBuckets, 'current'),
    all: dedupeSortAndIndexSessions(loadedBuckets, 'all'),
  };
}

/**
 * Lists transcript sessions across the current project root and all
 * same-repo worktrees. Each returned session carries source tracking
 * fields (`transcriptProjectRoot`, `transcriptProjectDir`,
 * `sourceWorktreePath`) so resume can rebind the writer to the correct
 * transcript bucket, plus `displayProjectPath` for presentation.
 *
 * 日本語
 * 現在のプロジェクトルートと、同じリポジトリの全 worktree をまたいで transcript セッションを一覧する。
 * 返す各セッションには出所を追跡するフィールド（`transcriptProjectRoot`、`transcriptProjectDir`、
 * `sourceWorktreePath`）が付いているので、再開時に writer を正しい bucket へ結び直せる。
 * 表示用の `displayProjectPath` も付く。
 */
export async function listSameRepoTranscriptSessions(
  options: ListSameRepoTranscriptSessionsOptions,
): Promise<TranscriptSessionInfo[]> {
  const scopes = await listSameRepoTranscriptSessionScopes(options);
  return scopes.all;
}

// 【補足】全プロジェクト横断一覧のオプション（--resume のピッカーで「すべてのプロジェクト」を選んだ場合など）。
export interface ListAllProjectTranscriptSessionsOptions {
  currentSessionId?: string;
  includeFullContent?: boolean;
  lightweight?: boolean;
}

/**
 * Lists sessions from every directly stored transcript project bucket.
 *
 * The project root is recovered from recent transcript project metadata rather
 * than from the lossy sanitized bucket name. Unreadable or unidentifiable
 * buckets are skipped so one damaged project does not block the browser.
 *
 * 日本語
 * ~/.qwen/projects/ 直下にあるすべての bucket からセッションを一覧する（リポジトリを問わない）。
 *
 * プロジェクトルートは、非可逆なサニタイズ済み bucket 名からではなく、最近の transcript に記録された
 * プロジェクト情報から復元する。読めない・身元を特定できない bucket は飛ばすので、
 * 1 つの壊れたプロジェクトのせいでセッションブラウザー全体が使えなくなることはない。
 */
export async function listAllProjectTranscriptSessions(
  options: ListAllProjectTranscriptSessionsOptions = {},
): Promise<TranscriptSessionInfo[]> {
  const projectsDir = getTranscriptProjectsDir();
  let dirents;
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    runLogger.debug(
      `[worktree-discovery] failed to scan all project buckets: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }

  const loadedBuckets = await Promise.all(
    dirents
      .filter((dirent) => dirent.isDirectory())
      .map(async (dirent) => {
        const bucketProjectDir = nodePath.join(projectsDir, dirent.name);
        try {
          const [bucketProjectRoot] =
            await readRecentTranscriptProjectRoots(bucketProjectDir);
          if (!bucketProjectRoot) {
            runLogger.debug(
              `[worktree-discovery] skipping all-project bucket "${dirent.name}": transcript project identity unavailable`,
            );
            return null;
          }

          const sessions = await listTranscriptSessions(
            bucketProjectRoot,
            options.currentSessionId,
            {
              includeFullContent: options.includeFullContent,
              lightweight: options.lightweight,
              projectDir: bucketProjectDir,
            },
          );
          await Promise.all(
            sessions.map(async (session) => {
              session.transcriptProjectRoot = bucketProjectRoot;
              session.transcriptProjectDir = bucketProjectDir;
              let worktreeState = session.worktreeSession;
              if (worktreeState === undefined) {
                const legacyState = await readSessionWorktreeState(
                  bucketProjectRoot,
                  session.id,
                );
                if (legacyState) {
                  worktreeState = projectLegacyWorktreeState(legacyState);
                  session.worktreeSession = worktreeState;
                }
              }
              session.displayProjectPath =
                worktreeState?.originalCwd ??
                session.originalCwd ??
                session.directories?.[0] ??
                bucketProjectRoot;
            }),
          );
          return {
            bucket: {
              bucketProjectRoot,
              bucketProjectDir,
              ownerWorktreePath: bucketProjectRoot,
              displaySourcePath: bucketProjectRoot,
            },
            sessions,
          } satisfies LoadedTranscriptBucket;
        } catch (error) {
          runLogger.debug(
            `[worktree-discovery] failed to list all-project bucket "${dirent.name}": ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      }),
  );

  return dedupeSortAndIndexSessions(
    loadedBuckets.filter(
      (bucket): bucket is LoadedTranscriptBucket => bucket !== null,
    ),
    'all',
  );
}

// 【補足】削除対象として特定されたセッションファイル。transcriptProjectRoot はセッション状態
// （SessionStateStore）の後片付けに必要で、空の JSONL などで特定できない場合は省略される。
export interface TranscriptDeletionTarget {
  sessionPath: string;
  transcriptProjectRoot?: string;
}

/**
 * Locate the exact persisted file for deletion, including empty transcripts.
 * Unlike the session browser, this never samples other files or requires
 * resumable messages. Only ENOENT means absence; I/O errors must reach callers.
 *
 * 日本語
 * 削除するために、保存されている正確なファイルを特定する（空の transcript も対象）。
 * セッションブラウザーと違い、他のファイルを抜き取り調査したり、再開可能なメッセージを要求したりはしない。
 * 「存在しない」とみなすのは ENOENT のときだけで、それ以外の I/O エラーは呼び出し側へ伝えなければならない。
 * 【補足】手順: (1) 全 bucket から <sessionId>.jsonl を探す。(2) 複数あれば、現在のプロジェクトの bucket →
 * 更新日時が新しい順 → パス名順で 1 つ選ぶ。(3) そのプロジェクトルートを特定する。
 * 誤って別のファイルを消したり、状態ファイルだけを取り残したりしないよう、曖昧な状況では例外にする方針。
 */
export async function findTranscriptSessionForDeletion(
  currentProjectRoot: string,
  sessionId: string,
): Promise<TranscriptDeletionTarget | undefined> {
  if (!isSafeSessionFileStem(sessionId)) {
    throw TranscriptSessionError.invalidSessionIdentifier(sessionId);
  }
  const projectsDir = getTranscriptProjectsDir();
  let entries;
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const currentDir = getTranscriptProjectDir(currentProjectRoot);
  const candidates: Array<{ sessionPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionPath = nodePath.join(
      projectsDir,
      entry.name,
      `${sessionId}.jsonl`,
    );
    try {
      const info = await stat(sessionPath);
      if (!info.isFile()) {
        throw new Error(`Session transcript is not a file: ${sessionPath}`);
      }
      candidates.push({ sessionPath, mtimeMs: info.mtimeMs });
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      // Do not report an orphaned worktree owner as successfully deleted.
      // （JSONL が無いのに状態ファイル（state.json）だけが残っている場合、worktree の所有者情報などが
      //  孤立している可能性がある。それを「削除成功」と報告しないよう例外にする）
      const statePath = nodePath.join(
        projectsDir,
        entry.name,
        sessionId,
        'state.json',
      );
      try {
        await stat(statePath);
      } catch (stateError) {
        if (isNodeError(stateError) && stateError.code === 'ENOENT') continue;
        throw stateError;
      }
      throw new Error(
        `Session state exists without its transcript: ${statePath}`,
      );
    }
  }
  // 【補足】`Number(bool)` は true → 1、false → 0。`a || b` は a が 0（同順位）のときだけ b で比較する、
  // という複数キーソートのイディオム。
  candidates.sort((a, b) => {
    const aCurrent = nodePath.dirname(a.sessionPath) === currentDir;
    const bCurrent = nodePath.dirname(b.sessionPath) === currentDir;
    return (
      Number(bCurrent) - Number(aCurrent) ||
      b.mtimeMs - a.mtimeMs ||
      a.sessionPath.localeCompare(b.sessionPath)
    );
  });
  const selected = candidates[0];
  if (!selected) return undefined;
  const transcriptProjectRoot =
    nodePath.dirname(selected.sessionPath) === currentDir
      ? currentProjectRoot
      : ((await readTranscriptBucketProjectRoot(selected.sessionPath, true)) ??
        undefined);
  if (!transcriptProjectRoot) {
    // An empty JSONL can be deleted by path, but must not bypass legacy state
    // whose project root is required for decoding and ownership settlement.
    // （空の JSONL ならパス指定で削除してよい。ただし旧形式の状態ファイルがある場合は、その解読と
    //  所有権の後始末にプロジェクトルートが必要なので、素通りしてはいけない）
    const statePath = nodePath.join(
      nodePath.dirname(selected.sessionPath),
      sessionId,
      'state.json',
    );
    try {
      await stat(statePath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT')
        return { sessionPath: selected.sessionPath };
      throw error;
    }
    throw new Error(
      `Cannot determine the project root for session state: ${statePath}`,
    );
  }
  return { sessionPath: selected.sessionPath, transcriptProjectRoot };
}

// ---------------------------------------------------------------------------
// Worktree-aware session resolution
// （worktree を考慮したセッションの解決 = 再開対象の決定と読み込み）
// ---------------------------------------------------------------------------

/** 列表允许跳过坏 sidecar，但选定会话后必须严格解析，不能把读取失败写成普通状态。 （一覧では壊れた sidecar を飛ばしてよいが、セッションを選んだ後は厳密に解析する。読み取り失敗を「worktree なし」という普通の状態として扱ってはいけない） */
// 【補足】ここでは getLegacyWorktreeState() の例外を握りつぶさない（readSessionWorktreeState との違い）。
// 結果として worktreeSession は「オブジェクト（worktree 中）」か「null（worktree なし）」に確定する。
async function resolveResumeWorktreeSession(
  result: ResolveTranscriptSessionResult,
  projectRoot: string,
): Promise<ResolveTranscriptSessionResult> {
  if (result.sessionInfo.worktreeSession === undefined) {
    // 完整恢复读取已经确认 JSONL 无状态；直接兼容 sidecar，避免再读一次 JSONL。
    // （再開用の完全な読み取りで JSONL に worktree 状態が無いことは確認済み。JSONL を読み直さず、
    //  直接 sidecar で互換処理する）
    const legacy = await getLegacyWorktreeState(
      new SessionStateStore({
        projectRoot,
        sessionId: result.sessionInfo.id,
      }),
    );
    result.sessionInfo.worktreeSession = legacy
      ? projectLegacyWorktreeState(legacy)
      : null;
  }
  return result;
}

/**
 * Builds a full resolve result by reading the transcript for a selected session.
 *
 * 日本語
 * 選ばれたセッションの transcript を読み込み、完全な解決結果（再開用データ）を組み立てる。
 * 【補足】一覧（多くは isMetadataOnly の軽量情報）から選ばれたセッションについて:
 *   1. 記録された bucket から全文を読む（resolveTranscriptSessionById）。
 *   2. 別プロジェクトが折り込まれたセッションでないか再確認する（一覧作成後に変化した可能性があるため）。
 *   3. worktree 状態を確定させる（resolveResumeWorktreeSession）。
 * 失敗時は、この関数の中で開始した読み取り試行だけを finish() して同時実行枠を解放する。
 */
async function buildSessionResolveResult(
  session: TranscriptSessionInfo,
  attempt?: ResumeReadAttempt,
  signal?: AbortSignal,
): Promise<ResolveTranscriptSessionResult> {
  const projectRoot =
    session.transcriptProjectRoot ??
    session.cwd ??
    session.directories?.[0] ??
    nodePath.dirname(session.sessionPath);
  const resolved = await resolveTranscriptSessionById(
    projectRoot,
    session.id,
    session.isCurrentSession ? session.id : undefined,
    {
      projectDir:
        session.transcriptProjectDir ?? nodePath.dirname(session.sessionPath),
      resumeAttempt: attempt,
      signal,
    },
  );
  if (!resolved) {
    throw new TranscriptSessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Session "${session.id}" has no resumable content.`,
    );
  }
  const sessionInfo = {
    ...session,
    ...resolved.sessionInfo,
    index: session.index,
    isMetadataOnly: false,
  };
  try {
    if (
      session.transcriptScopeProjectRoot &&
      belongsToFoldedForeignProject(resolved.sessionInfo, {
        bucketProjectRoot: session.transcriptScopeProjectRoot,
        bucketProjectDir:
          session.transcriptProjectDir ?? nodePath.dirname(session.sessionPath),
      })
    ) {
      throw TranscriptSessionError.invalidSessionIdentifier(session.id);
    }
    const result = await resolveResumeWorktreeSession(
      {
        ...resolved,
        displayInfo: `Session ${session.index}: ${sessionInfo.firstUserMessage} (${sessionInfo.messageCount} messages, updated ${sessionInfo.lastUpdated})`,
        sessionInfo,
      },
      projectRoot,
    );
    result.resumeAttempt?.check();
    return result;
  } catch (error) {
    if (!attempt) resolved.resumeAttempt?.finish();
    throw error;
  }
}

/**
 * Resolves the exact session selected by the browser using its persisted path.
 *
 * 日本語
 * セッションブラウザー（ピッカー）で選ばれたセッションを、その保存パスを使って正確に解決する。
 */
export async function resolveSelectedTranscriptSession(
  session: TranscriptSessionInfo,
  signal?: AbortSignal,
): Promise<ResolveTranscriptSessionResult> {
  return buildSessionResolveResult(session, undefined, signal);
}

// 【補足】UUID 指定の再開での高速経路。現在のプロジェクトの bucket に該当セッションがあり、
// かつ JSONL に worktree 状態（オブジェクトまたは null）が記録されている新形式なら、
// Git の worktree 列挙や sidecar 読み取りをせずにそのまま返す。旧形式（undefined）なら null を返して通常経路へ。
async function resolveAuthoritativeCurrentBucketSession(
  currentProjectRoot: string,
  sessionId: string,
  currentSessionId: string | undefined,
  attempt: ResumeReadAttempt,
): Promise<ResolveTranscriptSessionResult | null> {
  const result = await resolveTranscriptSessionById(
    currentProjectRoot,
    sessionId,
    currentSessionId,
    { resumeAttempt: attempt },
  );
  if (!result || result.sessionInfo.worktreeSession === undefined) {
    return null;
  }
  const currentBucket = {
    bucketProjectRoot: currentProjectRoot,
    bucketProjectDir: getTranscriptProjectDir(currentProjectRoot),
  };
  if (belongsToFoldedForeignProject(result.sessionInfo, currentBucket)) {
    return null;
  }

  result.sessionInfo.transcriptProjectRoot = currentProjectRoot;
  result.sessionInfo.transcriptProjectDir = currentBucket.bucketProjectDir;
  result.sessionInfo.displayProjectPath =
    result.sessionInfo.worktreeSession?.originalCwd ??
    result.sessionInfo.originalCwd ??
    result.sessionInfo.directories?.[0] ??
    currentProjectRoot;
  return result;
}

function isNumericSessionIndex(value: string): boolean {
  const index = Number.parseInt(value, 10);
  return !Number.isNaN(index) && String(index) === value && index > 0;
}

// 【補足】同じリポジトリの bucket 群から、指定 ID の JSONL を探して解決する。
// 複数の bucket に同じ ID がある場合は更新日時の新しい順に試し、読めて、かつ折り込まれた
// 他プロジェクトのものでない最初の 1 件を返す。
async function resolveSameRepoTranscriptSessionByIdFromBuckets(
  bucketSet: TranscriptBucketSet,
  sessionId: string,
  currentSessionId: string | undefined,
  attempt: ResumeReadAttempt,
): Promise<ResolveTranscriptSessionResult | null> {
  if (!isSafeSessionFileStem(sessionId)) return null;
  const logicalWorktreePathsByProjectRoot = new Map<string, Promise<string[]>>();
  const candidates: Array<{ bucket: TranscriptBucket; modified: number }> = [];
  for (const bucket of bucketSet.buckets) {
    attempt.check();
    try {
      const snapshot = await stat(nodePath.join(bucket.bucketProjectDir, `${sessionId}.jsonl`));
      if (snapshot.isFile()) candidates.push({ bucket, modified: snapshot.mtimeMs });
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
  }
  candidates.sort((left, right) => right.modified - left.modified);
  for (const { bucket } of candidates) {
    try {
      const result = await resolveTranscriptSessionById(
        bucket.bucketProjectRoot,
        sessionId,
        currentSessionId,
        { projectDir: bucket.bucketProjectDir, resumeAttempt: attempt },
      );
      if (!result) continue;
      if (belongsToFoldedForeignProject(result.sessionInfo, bucket)) {
        runLogger.debug(
          `[worktree-discovery] skipping session ${sessionId} in bucket ${bucket.bucketProjectDir}: it belongs to another project folded into the same bucket name`,
        );
        continue;
      }
      await annotateSessionSource(
        result.sessionInfo,
        bucket,
        bucketSet.currentWorktreeRoot,
        bucketSet.buckets.map((candidateBucket) => candidateBucket.ownerWorktreePath),
        logicalWorktreePathsByProjectRoot,
      );
      attempt.check();
      return result;
    } catch (error) {
      if (isResumeReadError(error)) throw error;
      runLogger.debug(
        `[worktree-discovery] failed direct session lookup for bucket ${bucket.bucketProjectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return null;
}

/**
 * 同一物理目录经 junction、symlink、bind mount、不同盘符或 8.3 短名进入时，字面路径不同，
 * 会话写在另一个 bucket。按 UUID 恢复且已知 bucket 未命中时，扫描其他 bucket
 * 中的同名 transcript，仅接受记录的项目路径与当前项目指向同一物理目录的会话。
 *
 * 日本語
 * 同じ物理ディレクトリでも、ジャンクション・シンボリックリンク・bind mount・別のドライブレター・
 * 8.3 形式の短い名前を経由して入ると文字列上のパスが変わり、セッションは別の bucket に書かれる。
 * UUID 指定で再開しようとして既知の bucket で見つからなかった場合、他の bucket から同名の transcript を探し、
 * そこに記録されたプロジェクトパスが現在のプロジェクトと物理的に同じディレクトリを指すセッションだけを採用する。
 */
async function resolveAliasBucketSessionById(
  bucketSet: TranscriptBucketSet,
  currentProjectRoot: string,
  sessionId: string,
  currentSessionId: string | undefined,
  attempt: ResumeReadAttempt,
): Promise<ResolveTranscriptSessionResult | null> {
  if (!isSafeSessionFileStem(sessionId)) return null;
  const projectsDir = getTranscriptProjectsDir();
  const searched = new Set(
    bucketSet.buckets.map((bucket) =>
      normalizeTranscriptBucketNameForCompare(
        nodePath.basename(bucket.bucketProjectDir),
      ),
    ),
  );
  let dirents;
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  const candidates: Array<{ bucketProjectDir: string; modified: number }> = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    if (searched.has(normalizeTranscriptBucketNameForCompare(dirent.name))) {
      continue;
    }
    attempt.check();
    const bucketProjectDir = nodePath.join(projectsDir, dirent.name);
    try {
      const snapshot = await stat(
        nodePath.join(bucketProjectDir, `${sessionId}.jsonl`),
      );
      if (snapshot.isFile()) {
        candidates.push({ bucketProjectDir, modified: snapshot.mtimeMs });
      }
    } catch (error) {
      // 其他项目的 bucket 不可读时只跳过，不影响当前会话的恢复结论。
      // （他プロジェクトの bucket が読めなくても飛ばすだけで、現在のセッションの再開判断には影響させない）
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        runLogger.debug(
          `[worktree-discovery] skipping unreadable bucket ${bucketProjectDir} during alias lookup: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => right.modified - left.modified);
  for (const { bucketProjectDir } of candidates) {
    try {
      const ownerPath = await readTranscriptBucketProjectRoot(
        nodePath.join(bucketProjectDir, `${sessionId}.jsonl`),
      );
      if (!ownerPath || !isSameProjectDirectory(ownerPath, currentProjectRoot)) {
        continue;
      }
      const bucket: TranscriptBucket = {
        bucketProjectRoot: ownerPath,
        bucketProjectDir,
        ownerWorktreePath: bucketSet.currentWorktreeRoot,
        displaySourcePath: ownerPath,
      };
      const result = await resolveTranscriptSessionById(
        ownerPath,
        sessionId,
        currentSessionId,
        { projectDir: bucketProjectDir, resumeAttempt: attempt },
      );
      if (!result) continue;
      await annotateSessionSource(
        result.sessionInfo,
        bucket,
        bucketSet.currentWorktreeRoot,
        [bucketSet.currentWorktreeRoot],
        new Map(),
      );
      attempt.check();
      runLogger.debug(
        `[worktree-discovery] resolved session ${sessionId} from alias bucket ${bucketProjectDir} (recorded project ${ownerPath})`,
      );
      return result;
    } catch (error) {
      if (isResumeReadError(error)) throw error;
      runLogger.debug(
        `[worktree-discovery] failed alias session lookup for bucket ${bucketProjectDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return null;
}

/**
 * Resolves a session identifier (UUID or numeric index) across the
 * current project root and all same-repo worktrees.
 *
 * The returned `ResolveTranscriptSessionResult` includes source tracking
 * fields on `sessionInfo` so the resume chain can rebind the transcript
 * writer to the correct bucket.
 *
 * 日本語
 * セッション指定（UUID または番号）を、現在のプロジェクトルートと同じリポジトリの全 worktree をまたいで解決する。
 *
 * 返される `ResolveTranscriptSessionResult` の `sessionInfo` には出所追跡用のフィールドが含まれるので、
 * 再開処理の後続で transcript writer を正しい bucket に結び直せる。
 * 【補足】--resume <引数> の処理本体。packages/harness/cli/src/startup/rootCommandHandler.ts などから呼ばれる。
 * 読み取り試行（beginResumeRead）はここで開始し、失敗時だけここで finish する
 * （成功時は結果の resumeAttempt を通じて呼び出し側が再開完了後に解放する）。
 */
export async function resolveSameRepoTranscriptSession(
  currentProjectRoot: string,
  resumeArg: string,
  currentSessionId?: string,
): Promise<ResolveTranscriptSessionResult> {
  const attempt = await beginResumeRead();
  try {
    return await resolveSameRepoTranscriptSessionWithAttempt(currentProjectRoot, resumeArg, currentSessionId, attempt);
  } catch (error) {
    attempt.finish();
    throw error;
  }
}

// 【補足】解決の本体。
//   - 数値以外（UUID 等）: (1) 現在 bucket の高速経路 → (2) 同リポジトリの bucket 群 → (3) 別名 bucket の順に探す。
//   - 数値: 同リポジトリ横断の一覧（all 範囲）を作り、その番号（1 = 最新）のセッションを選ぶ。
async function resolveSameRepoTranscriptSessionWithAttempt(
  currentProjectRoot: string,
  resumeArg: string,
  currentSessionId: string | undefined,
  attempt: ResumeReadAttempt,
): Promise<ResolveTranscriptSessionResult> {
  const trimmed = resumeArg.trim();
  if (!isNumericSessionIndex(trimmed)) {
    // 新 JSONL 已用对象或 null 明确标记会话类型。UUID 在当前 bucket
    // 直接命中时不再承担 Git Worktree 枚举和旧 sidecar 读取成本。
    // （新形式の JSONL は、セッションの種類（worktree 中か否か）をオブジェクトまたは null で明示している。
    //  UUID が現在の bucket で直接見つかれば、Git worktree の列挙や旧 sidecar の読み取りコストを払わずに済む）
    const currentBucket = await resolveAuthoritativeCurrentBucketSession(
      currentProjectRoot,
      trimmed,
      currentSessionId,
      attempt,
    );
    if (currentBucket) {
      return currentBucket;
    }

    const bucketSet = await getSameRepoTranscriptBucketSet(currentProjectRoot);
    const direct = await resolveSameRepoTranscriptSessionByIdFromBuckets(
      bucketSet,
      trimmed,
      currentSessionId,
      attempt,
    );
    const found =
      direct ??
      (await resolveAliasBucketSessionById(
        bucketSet,
        currentProjectRoot,
        trimmed,
        currentSessionId,
        attempt,
      ));
    if (found) {
      return resolveResumeWorktreeSession(
        found,
        found.sessionInfo.transcriptProjectRoot ?? currentProjectRoot,
      );
    }
    const searchedDirs = [
      ...new Set(bucketSet.buckets.map((bucket) => bucket.bucketProjectDir)),
    ];
    const dirInfo =
      searchedDirs.length > 0
        ? `\n  Searched current project and same-repo worktrees:\n${searchedDirs.map((d) => `    - ${d}`).join('\n')}`
        : '';
    throw new TranscriptSessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Invalid session identifier "${trimmed}".${dirInfo}\n  Use --list-sessions to see available sessions.`,
    );
  }

  const sessions = await listSameRepoTranscriptSessions({
    currentProjectRoot,
    currentSessionId,
    forResume: true,
    resumeAttempt: attempt,
  });

  if (sessions.length === 0) {
    const worktreePaths = await getSameRepoWorktreePaths(currentProjectRoot);
    const searchInfo =
      worktreePaths.length > 1
        ? ` Searched ${worktreePaths.length} same-repo worktrees.`
        : '';
    throw new TranscriptSessionError(
      'NO_SESSIONS_FOUND',
      `No previous sessions found for ${currentProjectRoot}.${searchInfo}\n  Use --list-sessions to see available sessions.`,
    );
  }

  let selected: TranscriptSessionInfo | undefined;

  // Try exact UUID match.
  // （まず UUID の完全一致を試す）
  selected = sessions.find((session) => session.id === trimmed);

  // Try numeric index match.
  // （次に番号での一致を試す）
  if (!selected) {
    const index = Number.parseInt(trimmed, 10);
    if (
      !Number.isNaN(index) &&
      String(index) === trimmed &&
      index > 0 &&
      index <= sessions.length
    ) {
      selected = sessions[index - 1];
    }
  }

  if (!selected) {
    const searchedDirs = [
      ...new Set(sessions.map((s) => s.transcriptProjectDir ?? '')),
    ].filter(Boolean);
    const dirInfo =
      searchedDirs.length > 0
        ? `\n  Searched current project and same-repo worktrees:\n${searchedDirs.map((d) => `    - ${d}`).join('\n')}`
        : '';
    throw new TranscriptSessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Invalid session identifier "${trimmed}".${dirInfo}\n  Use --list-sessions to see available sessions.`,
    );
  }

  // 【補足】全文読み込みの前に一覧配列を空にしてメモリを解放する。
  sessions.length = 0;
  return buildSessionResolveResult(selected, attempt);
}

/**
 * Resolves the most recently updated session across same-repo worktrees.
 *
 * 日本語
 * 同じリポジトリの全 worktree の中で、最も新しく更新されたセッションを解決する（--continue 用）。
 */
export async function resolveLatestSameRepoTranscriptSession(
  currentProjectRoot: string,
  currentSessionId?: string,
): Promise<ResolveTranscriptSessionResult> {
  const attempt = await beginResumeRead();
  try {
    const selected = await selectLatestSameRepoTranscriptSession(
      currentProjectRoot,
      currentSessionId,
      attempt,
    );
    return await buildSessionResolveResult(selected, attempt);
  } catch (error) {
    attempt.finish();
    throw error;
  }
}

/** Select the source without loading messages. A daemon session reads them after the close/flush barrier. （メッセージは読み込まずに、再開元のセッションだけを選ぶ。デーモン側のセッションは、close/flush の同期点を越えた後でメッセージを読む） */
// 【補足】選択と読み込みを分けているのは、まだ書き込み中かもしれないセッションを、
// writer の close/flush が完了してから読むため（読み込みが早すぎると最後の数行を取りこぼす）。
export async function selectLatestSameRepoTranscriptSession(
  currentProjectRoot: string,
  currentSessionId: string | undefined,
  attempt: ResumeReadAttempt,
): Promise<TranscriptSessionInfo> {
  const sessions = await listSameRepoTranscriptSessions({
    currentProjectRoot,
    currentSessionId,
    forResume: true,
    resumeAttempt: attempt,
  });

  if (sessions.length === 0) {
    const worktreePaths = await getSameRepoWorktreePaths(currentProjectRoot);
    const searchInfo =
      worktreePaths.length > 1
        ? ` Searched ${worktreePaths.length} same-repo worktrees.`
        : '';
    throw new TranscriptSessionError(
      'NO_SESSIONS_FOUND',
      `No previous sessions found for ${currentProjectRoot}.${searchInfo}`,
    );
  }

  return sessions[0];
}
