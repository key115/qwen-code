/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントのファイル編集ツール（edit / write_file / notebook_edit 等）が
// ファイルを変更する直前の内容をバックアップし、会話のターン（ユーザー入力 1 回 = promptId 1 つ）ごとに
// スナップショット（チェックポイント）として管理するサービス。`/rewind` で指定ターン時点の状態に戻したり、
// ターンごとの差分（diff）を表示したりするのに使う。
// 【補足】主な呼び出し元:
// - packages/core/src/core/client.ts: ターン開始時に makeSnapshot(prompt_id)。
// - packages/core/src/tools/edit.ts / write-file.ts / notebook-edit.ts / shell.ts: 変更前に trackEdit(filePath)。
// - packages/core/src/config/config.ts: new FileHistoryService(...) と、セッション再開時の restoreFromSnapshots()。
// - packages/cli/src/ui/hooks/useTurnDiffs.ts: getTurnDiff() でターン差分を UI に表示。
// - packages/cli/src/serve/managed-runtime-file-history.ts 等: RetainedFileHistoryStorage を使う管理ランタイム経路。
// 【補足】バックアップの保存先: ~/.qwen/file-history/<sessionId>/<パスの SHA-256 先頭16桁>@v<版番号>。
// スナップショット自体はセッションの JSONL 記録に onSnapshotUpdated コールバック経由で永続化される。
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  diffLines,
  structuredPatch,
  type StructuredPatchHunk as Hunk,
} from 'diff';
import { Storage } from '../config/storage.js';
import { renameWithRetry } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { MAX_DIFF_SIZE_BYTES } from '../utils/gitDiff.js';
import {
  digestFileReadSource,
  readFileHandleBytes,
  type DescriptorFileReadSource,
} from '../utils/file-read-source.js';
import { MAX_SNAPSHOTS } from './file-history-limits.js';

export { MAX_SNAPSHOTS } from './file-history-limits.js';

const debugLogger = createDebugLogger('FILE_HISTORY');

// 【補足】null は「スナップショット時点でファイルが存在しなかった」ことを表す（巻き戻し時は削除する）。
type BackupFileName = string | null;

// 【補足】1 ファイル分のバックアップ記録。version はファイルごとに単調増加する版番号。
export interface FileHistoryBackup {
  backupFileName: BackupFileName;
  version: number;
  backupTime: Date;
  // Set when makeSnapshot's per-file backup attempt threw. Distinguishes
  // "we have a confirmed backup of this file at this snapshot" from
  // "we tried to capture this file at this snapshot but failed (so the
  // attached backup, if any, is older than this turn)". Rewind / diff
  // surface failed paths via filesFailed instead of silently restoring
  // stale content as if it were current.
  //
  // 日本語
  // makeSnapshot のファイル単位のバックアップ試行が例外を投げたときに設定される。
  // 「このスナップショット時点でのこのファイルの確実なバックアップがある」状態と、
  // 「このスナップショット時点でこのファイルを取得しようとしたが失敗した（そのため付いているバックアップが
  // あったとしても、それはこのターンより古い）」状態を区別する。Rewind / diff は、古い内容を現在のものとして
  // 黙って復元する代わりに、失敗したパスを filesFailed で表面化させる。
  failed?: boolean;
}

// 【補足】バックアップをローカルの ~/.qwen/file-history ではなく別のストレージ（例:
// packages/cli/src/serve/managed-csi-file-backend.ts の ManagedCsiFileBackend）に保持するための抽象。
// これが渡された場合（retainedStorage あり）は、失敗を握りつぶさず例外として呼び出し側に伝える方針になる。
// - withWorkingFile: 作業ファイルを開いてディスクリプタを渡す（存在しなければ null）。
// - withBackupFile: バックアップファイルを開いてディスクリプタを渡す。
// - createBackup: 作業ファイルのバックアップを作る。
export interface RetainedFileHistoryStorage {
  withWorkingFile<T>(
    path: string,
    operation: (source: DescriptorFileReadSource | null) => Promise<T>,
  ): Promise<T>;
  withBackupFile<T>(
    name: string,
    operation: (source: DescriptorFileReadSource) => Promise<T>,
  ): Promise<T>;
  createBackup(path: string, version: number): Promise<FileHistoryBackup>;
}

// 【補足】retainedStorage 経由で開いたファイルを UTF-8 テキストとして読む。存在しなければ空、
// MAX_DIFF_SIZE_BYTES を超えれば 'oversized'。読んだバイト数が stat のサイズと違えば（読み込み中の変更）例外。
async function readRetainedText(
  source: DescriptorFileReadSource | null,
): Promise<EndpointRead> {
  if (!source) return { kind: 'ok', content: '', exists: false };
  if (source.stats.size > MAX_DIFF_SIZE_BYTES)
    return { kind: 'oversized', exists: true };
  const bytes = await readFileHandleBytes(source.fileHandle, source.stats.size);
  if (bytes.length !== source.stats.size)
    throw new Error('Retained file changed while reading.');
  return { kind: 'ok', content: bytes.toString('utf8'), exists: true };
}

// 【補足】1 ターン分のスナップショット。trackedFileBackups は「追跡パス → そのターン開始時点のバックアップ」。
// Record<K, V> はキー K・値 V のオブジェクト型（Java の Map<String, V> に近いが、実体は普通のオブジェクト）。
export interface FileHistorySnapshot {
  promptId: string;
  trackedFileBackups: Record<string, FileHistoryBackup>;
  /** Original turn endpoint when the following turn has been deleted. （後続ターンが削除された場合の、元のターンの終端状態） */
  diffAfterBackups?: Record<string, FileHistoryBackup>;
  timestamp: Date;
}

// 【補足】サービスの内部状態。trackedFiles はこれまでに追跡したことのある全ファイル（追跡パス）の集合。
export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
}

// 【補足】スナップショットが更新されたときに呼ばれるコールバック型（セッション記録への永続化用）。
type FileHistorySnapshotRecorder = (snapshot: FileHistorySnapshot) => void;

export interface DiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

// 【補足】巻き戻しの結果。filesChanged は復元・削除したファイル、filesFailed は復元できなかったファイル。
export interface RewindResult {
  filesChanged: string[];
  filesFailed: string[];
}

// 【補足】1 ターン・1 ファイル分の差分。hunks は diff ライブラリの structuredPatch が返す変更塊（ハンク）。
export interface TurnFileDiff {
  filePath: string;
  hunks: Hunk[];
  isNewFile: boolean;
  isDeleted: boolean;
  linesAdded: number;
  linesRemoved: number;
  /** True when the before/after content exceeded `MAX_DIFF_SIZE_BYTES` and
   *  hunk generation was skipped to keep dialog memory bounded. The stats
   *  remain a best-effort line-count delta.
   *  （変更前/後の内容が `MAX_DIFF_SIZE_BYTES` を超え、ダイアログのメモリ使用量を抑えるためハンク生成を
   *  省略した場合に true。統計値はベストエフォートの行数差分のまま残る。） */
  oversized: boolean;
  /** True when either endpoint's content contains NUL bytes (the standard
   *  binary sniff). Hunks are empty in that case — rendering them as text
   *  would corrupt the terminal or freeze the renderer.
   *  （どちらかの終端の内容に NUL バイトが含まれる場合（標準的なバイナリ判定）に true。その場合ハンクは空になる。
   *  テキストとして描画すると端末が崩れたりレンダラーが固まったりするため。） */
  isBinary: boolean;
}

export interface TurnDiff {
  promptId: string;
  timestamp: Date;
  files: TurnFileDiff[];
  stats: {
    filesChanged: number;
    linesAdded: number;
    linesRemoved: number;
    /** Upper bound on candidate files dropped because the turn touched
     *  more than `MAX_TURN_DIFF_FILES`. It is intentionally counted at
     *  the candidate layer (pre-diff) rather than the diff layer (post-
     *  filter for unchanged), so a turn editing 600 files with cap 500
     *  reports `filesOmitted = 100` regardless of how many of the
     *  processed 500 turn out to have no actual change. Some of the
     *  100 may also have had no change — we can't know without paying
     *  the read the cap was specifically meant to avoid. Treat it as
     *  "up to N more files were not surfaced".
     *  （ターンが `MAX_TURN_DIFF_FILES` を超えるファイルに触れたために除外された候補ファイル数の上限値。
     *  意図的に差分層（変更なしを除外した後）ではなく候補層（差分計算前）で数えるので、上限 500 で 600 ファイルを
     *  編集したターンは、処理した 500 件のうち実際には変更が無かったものが何件あっても `filesOmitted = 100` を報告する。
     *  その 100 件の中にも変更が無かったものがあるかもしれないが、上限がまさに避けようとした読み込みをしなければ
     *  分からない。「最大 N 件のファイルが表示されなかった」と解釈すること。） */
    filesOmitted: number;
  };
}

// 【補足】バックアップを置くディレクトリ名（~/.qwen/file-history/<sessionId>/）。
export const FILE_HISTORY_DIR = 'file-history';

// ---------------------------------------------------------------------------
// Serialization types for JSONL persistence
// （JSONL 永続化用のシリアライズ型）
// ---------------------------------------------------------------------------
// 【補足】Date は JSON にそのまま入らないため ISO 8601 文字列に変換した形。セッション記録（JSONL）に保存され、
// セッション再開時に deserializeSnapshots() で FileHistorySnapshot に戻される。

export interface SerializedFileHistorySnapshot {
  promptId: string;
  trackedFileBackups: Record<string, SerializedFileHistoryBackup>;
  diffAfterBackups?: Record<string, SerializedFileHistoryBackup>;
  timestamp: string;
}

export interface SerializedFileHistoryBackup {
  backupFileName: string | null;
  version: number;
  backupTime: string;
  failed?: boolean;
}

// 【補足】`failed: backup.failed || undefined` により false のときはキー自体が JSON から消え、記録が小さくなる。
function serializeBackups(backups: Record<string, FileHistoryBackup>) {
  return Object.fromEntries(
    Object.entries(backups).map(([path, backup]) => [
      path,
      {
        backupFileName: backup.backupFileName,
        version: backup.version,
        backupTime: backup.backupTime.toISOString(),
        failed: backup.failed || undefined,
      },
    ]),
  );
}

export function serializeSnapshot(
  s: FileHistorySnapshot,
): SerializedFileHistorySnapshot {
  return {
    promptId: s.promptId,
    timestamp: s.timestamp.toISOString(),
    trackedFileBackups: serializeBackups(s.trackedFileBackups),
    ...(s.diffAfterBackups
      ? { diffAfterBackups: serializeBackups(s.diffAfterBackups) }
      : {}),
  };
}

// 【補足】不正な日時文字列でも例外にせず、エポック（1970-01-01）を返す（壊れた記録で復元全体が失敗しないように）。
function safeParseDate(iso: string): Date {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function deserializeBackups(
  backups: Record<string, SerializedFileHistoryBackup>,
) {
  return Object.fromEntries(
    Object.entries(backups).map(([path, backup]) => [
      path,
      {
        backupFileName: backup.backupFileName,
        version: backup.version,
        backupTime: safeParseDate(backup.backupTime),
        failed: backup.failed,
      },
    ]),
  );
}

export function deserializeSnapshots(
  arr: SerializedFileHistorySnapshot[],
): FileHistorySnapshot[] {
  return arr.map((s) => ({
    promptId: s.promptId,
    timestamp: safeParseDate(s.timestamp),
    trackedFileBackups: deserializeBackups(s.trackedFileBackups),
    ...(s.diffAfterBackups
      ? { diffAfterBackups: deserializeBackups(s.diffAfterBackups) }
      : {}),
  }));
}
/** Per-turn read-fanout cap. Each candidate file may read up to two backups,
 *  so 500 files ≈ 1000 concurrent opens — safely under the typical 4096 fd
 *  ceiling and well below `ulimit -n` defaults on Linux/macOS.
 *  （ターンあたりの読み込み並列数の上限。候補ファイルごとに最大 2 つのバックアップを読む可能性があるので、
 *  500 ファイル ≈ 1000 件の同時 open となり、一般的な 4096 のファイルディスクリプタ上限に安全に収まり、
 *  Linux/macOS の `ulimit -n` の既定値よりも十分小さい。） */
const MAX_TURN_DIFF_FILES = 500;
/** How many bytes to scan for NUL when sniffing binary content. Matches
 *  git's heuristic and is enough to catch the common cases (PNG/JPEG/PDF
 *  headers, ELF/Mach-O magic) without re-scanning the entire file.
 *  （バイナリ判定で NUL を探すバイト数。git のヒューリスティックと同じで、ファイル全体を走査し直さなくても
 *  よくあるケース（PNG/JPEG/PDF のヘッダー、ELF/Mach-O のマジックナンバー）を検出するには十分。） */
const BINARY_SNIFF_BYTES = 8 * 1024;

// 【補足】例外が「ファイルが存在しない（ENOENT）」エラーかを判定する型安全なヘルパー（catch の e は unknown 型のため）。
function isENOENT(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    (e as { code: string }).code === 'ENOENT'
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

// 【補足】バックアップファイル名 = 元パスの SHA-256 の先頭 16 桁 + `@v<版>`。パスをそのまま使わないのは、
// ディレクトリ構造やファイル名の文字種に依存せず平坦な 1 ディレクトリに置くため【推測】。
// 同じパス・同じ版なら常に同じ名前になる（決定的）ので、並行呼び出しでも同じ最終パスを共有する。
function getBackupFileName(filePath: string, version: number): string {
  const fileNameHash = createHash('sha256')
    .update(filePath)
    .digest('hex')
    .slice(0, 16);
  return `${fileNameHash}@v${version}`;
}

// 【補足】バックアップファイル名をセッションのバックアップディレクトリ内の絶対パスに解決する。
// 記録（JSONL）由来の名前に `../` などが含まれてディレクトリ外を指す（パストラバーサル）場合は例外にする（セキュリティ対策）。
function resolveBackupPath(backupFileName: string, sessionId: string): string {
  const baseDir = resolve(
    Storage.getGlobalQwenDir(),
    FILE_HISTORY_DIR,
    sessionId,
  );
  const backupPath = resolve(baseDir, backupFileName);
  if (!backupPath.startsWith(baseDir + sep)) {
    throw new Error(`backupFileName escapes base directory: ${backupFileName}`);
  }
  return backupPath;
}

// Copy `src` to `dst`, creating the destination directory if it doesn't exist.
// Returns 'src-missing' if the source file is gone (e.g. deleted between an
// earlier `stat` and this call) so callers can distinguish that from a real
// I/O failure instead of treating every ENOENT as a missing target dir.
// `src` を `dst` にコピーする。コピー先ディレクトリが無ければ作成する。
// コピー元ファイルが消えている場合（例: 先の `stat` とこの呼び出しの間に削除された）は 'src-missing' を返すので、
// 呼び出し側はすべての ENOENT をコピー先ディレクトリ不在とみなすのではなく、本物の I/O 失敗と区別できる。
// 【補足】まずコピーを試し、ENOENT ならコピー元の存在を確認 → あればディレクトリを作って再コピー、という
// 「楽観的に試してから失敗時に対処する」順序で、通常ケースの mkdir を省いている。
async function safeCopyFile(
  src: string,
  dst: string,
  mode = 0,
): Promise<'ok' | 'src-missing'> {
  try {
    await copyFile(src, dst, mode);
    return 'ok';
  } catch (e: unknown) {
    if (!isENOENT(e)) throw e;
    if (!(await pathExists(src))) return 'src-missing';
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst, mode);
    return 'ok';
  }
}

// 【補足】ローカル保存用のバックアップ作成。手順:
// 1. 元ファイルを stat。存在しなければ backupFileName: null（「無かった」という記録）を返す。
// 2. 一意な一時ファイル（<最終パス>.<UUID>.tmp）へ COPYFILE_EXCL（既存なら失敗）でコピー。
// 3. 書き込めるよう一時的に権限を付け、fsync でディスクに確定させる。
// 4. 元ファイルと同じパーミッションに戻し、renameWithRetry で最終パスにアトミックに公開する。
// 5. 途中で失敗したら一時ファイルを削除して例外を再送出する。
async function createBackup(
  filePath: string,
  version: number,
  sessionId: string,
): Promise<FileHistoryBackup> {
  const backupFileName = getBackupFileName(filePath, version);
  const backupPath = resolveBackupPath(backupFileName, sessionId);

  let srcStats: Stats;
  try {
    srcStats = await stat(filePath);
  } catch (e: unknown) {
    if (isENOENT(e)) {
      return { backupFileName: null, version, backupTime: new Date() };
    }
    throw e;
  }

  // Publish only complete backups: a crash mid-copy must never leave a
  // truncated blob at the final path, which later reads would treat as a
  // valid checkpoint. The temporary suffix is unique per call because
  // concurrent captures share the deterministic final path (see trackEdit);
  // a shared name would collide on COPYFILE_EXCL and let one call's failure
  // cleanup delete another's in-progress copy.
  // 完全なバックアップだけを公開する: コピー途中でクラッシュしても、切り詰められたデータを最終パスに
  // 残してはならない（後の読み込みがそれを有効なチェックポイントとして扱ってしまうため）。並行して行われる取得は
  // 決定的な最終パスを共有する（trackEdit 参照）ので、一時ファイルの接尾辞は呼び出しごとに一意にしている。
  // 共有名だと COPYFILE_EXCL で衝突し、ある呼び出しの失敗時の後始末が別の呼び出しの進行中のコピーを消してしまう。
  const temporaryPath = `${backupPath}.${randomUUID()}.tmp`;
  try {
    const result = await safeCopyFile(
      filePath,
      temporaryPath,
      constants.COPYFILE_EXCL,
    );
    if (result === 'src-missing') {
      // The copy may have created the temporary file before the source
      // vanished (Windows can interrupt an open-file copy); leave nothing
      // behind. Best-effort: a failed unlink is swept with the session.
      // コピー元が消える前にコピーが一時ファイルを作っている可能性がある（Windows では開いているファイルの
      // コピーが中断されうる）ので、何も残さない。ベストエフォート: unlink に失敗してもセッションと一緒に掃除される。
      await unlink(temporaryPath).catch(() => undefined);
      return { backupFileName: null, version, backupTime: new Date() };
    }
    // copyFile carries the source's mode onto the temporary, which may be
    // read-only; make it writable for the flush, then re-apply the exact
    // source mode before publication (checkOriginFileChanged compares it).
    // copyFile はコピー元のパーミッションを一時ファイルに引き継ぐため読み取り専用の場合がある。flush のために
    // 書き込み可能にし、公開前に元と全く同じパーミッションを再適用する（checkOriginFileChanged がそれを比較するため）。
    // 【補足】0o7777 は特殊ビットを含むパーミッション部分のマスク、0o600 は所有者の読み書き権限。
    await chmod(temporaryPath, (srcStats.mode & 0o7777) | 0o600);
    // Flush the copied bytes before publication: rename is atomic in the
    // metadata sense, but without fsync a host crash could still expose a
    // zero-filled backup (atomicWriteFile's flush contract, issue #16896
    // triage note 1). A sync failure routes through the cleanup below.
    // 公開前にコピーしたバイトをディスクに flush する: rename はメタデータの意味ではアトミックだが、fsync が無いと
    // ホストのクラッシュでゼロ埋めのバックアップが見えてしまう可能性がある（atomicWriteFile の flush 契約、
    // issue #16896 のトリアージメモ 1）。sync の失敗は下の後始末処理に流れる。
    const handle = await open(temporaryPath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporaryPath, srcStats.mode);
    // Same publication step as atomicWriteFile / mods store: transient
    // EPERM/EACCES (Windows concurrent access, AV scans) retry with backoff;
    // any other error rethrows into the caller's failed-entry semantics.
    // atomicWriteFile / mods ストアと同じ公開手順: 一時的な EPERM/EACCES（Windows の同時アクセス、
    // ウイルス対策ソフトのスキャン）はバックオフ付きで再試行する。それ以外のエラーは再送出し、
    // 呼び出し側の「失敗エントリ」の扱いに委ねる。
    // 【補足】引数 3, 50 は最大リトライ回数と待ち時間（ミリ秒）の基準値（utils/atomicFileWrite.ts の renameWithRetry(src, dest, retries, delayMs)）。
    await renameWithRetry(temporaryPath, backupPath, 3, 50);
  } catch (e: unknown) {
    await unlink(temporaryPath).catch((cleanupError: unknown) => {
      if (!isENOENT(cleanupError)) {
        debugLogger.warn(
          `FileHistory: failed to remove incomplete backup ${temporaryPath}: ${cleanupError}`,
        );
      }
    });
    throw e;
  }

  return { backupFileName, version, backupTime: new Date() };
}

// 【補足】バックアップを元のパスにコピーして復元し、パーミッションも元に戻す。
// バックアップが見つからなければ false（呼び出し側が filesFailed に入れる）。
// 【補足】【推測】createBackup と違い一時ファイル + rename を使わない直接コピーなので、復元自体はアトミックではない。
async function restoreBackup(
  filePath: string,
  backupFileName: string,
  sessionId: string,
): Promise<boolean> {
  const backupPath = resolveBackupPath(backupFileName, sessionId);

  let backupStats: Stats;
  try {
    backupStats = await stat(backupPath);
  } catch (e: unknown) {
    if (isENOENT(e)) {
      debugLogger.error(`FileHistory: Backup file not found: ${backupPath}`);
      return false;
    }
    throw e;
  }

  const result = await safeCopyFile(backupPath, filePath);
  if (result === 'src-missing') {
    debugLogger.error(
      `FileHistory: Backup file disappeared during restore: ${backupPath}`,
    );
    return false;
  }

  await chmod(filePath, backupStats.mode);
  return true;
}

// 【補足】現在の作業ファイルがバックアップと異なるかを判定する（true = 変更あり）。
// 判定順: パーミッション → サイズ → 内容のバイト比較（retainedStorage 経由ならダイジェスト比較）。
// 安いチェックで早期に差分を検出し、内容の読み込みを最小限にする。判定できない場合は安全側に倒して true。
// 主な呼び出し元: makeSnapshot()（前回バックアップを継承できるか）と applySnapshot()（復元が必要か）。
async function checkOriginFileChanged(
  originalFile: string,
  backupFileName: string,
  sessionId: string,
  originalStatsHint?: Stats,
  retainedStorage?: RetainedFileHistoryStorage,
): Promise<boolean> {
  if (retainedStorage)
    return retainedStorage.withBackupFile(backupFileName, async (backup) =>
      retainedStorage.withWorkingFile(
        originalFile,
        async (original) =>
          !original ||
          original.stats.mode !== backup.stats.mode ||
          original.stats.size !== backup.stats.size ||
          (await digestFileReadSource(original)) !==
            (await digestFileReadSource(backup)),
      ),
    );
  const backupPath = resolveBackupPath(backupFileName, sessionId);

  let originalStats: Stats | null = originalStatsHint ?? null;
  if (!originalStats) {
    try {
      originalStats = await stat(originalFile);
    } catch (e: unknown) {
      if (!isENOENT(e)) return true;
    }
  }

  // Treat any failure to stat the backup (including ENOENT) as "changed" so
  // callers attempt the restore: applySnapshot will surface the missing
  // backup via restoreBackup → filesFailed, and makeSnapshot will create a
  // fresh backup. The previous ENOENT branch silently reported "unchanged"
  // when both the working file and the backup had been deleted, which let
  // rewind report success even though the snapshot expected the file to
  // exist.
  // バックアップの stat の失敗（ENOENT を含む）はすべて「変更あり」として扱い、呼び出し側に復元を試みさせる:
  // applySnapshot は欠けたバックアップを restoreBackup → filesFailed で表面化させ、makeSnapshot は新しい
  // バックアップを作る。以前の ENOENT 分岐は、作業ファイルとバックアップの両方が削除されていた場合に黙って
  // 「変更なし」と報告しており、スナップショットではファイルが存在するはずなのに rewind が成功を報告していた。
  let backupStats: Stats;
  try {
    backupStats = await stat(backupPath);
  } catch {
    return true;
  }

  if (originalStats === null) return true;

  if (
    originalStats.mode !== backupStats.mode ||
    originalStats.size !== backupStats.size
  ) {
    return true;
  }

  try {
    const [originalContent, backupContent] = await Promise.all([
      readFile(originalFile),
      readFile(backupPath),
    ]);
    return !originalContent.equals(backupContent);
  } catch {
    return true;
  }
}

// 【補足】1 ファイルについて、バックアップ（変更前）と現在の作業ファイル（変更後）の行単位の差分統計を数える。
// diff ライブラリの diffLines() の結果から追加行数・削除行数を合計する。両方存在しなければ変更なし扱い。
// ローカル経路ではエラーをログに出して空の統計を返し、retainedStorage 経路では例外を再送出する。
async function computeDiffStatsForFile(
  originalFile: string,
  backupFileName: string | undefined,
  sessionId: string,
  retainedStorage?: RetainedFileHistoryStorage,
): Promise<DiffStats> {
  const filesChanged: string[] = [];
  let insertions = 0;
  let deletions = 0;

  try {
    let originalContent: string | null;
    let backupContent: string | null;
    if (retainedStorage) {
      const original = await retainedStorage.withWorkingFile(
        originalFile,
        readRetainedText,
      );
      const backup = backupFileName
        ? await retainedStorage.withBackupFile(backupFileName, readRetainedText)
        : { kind: 'ok' as const, content: '', exists: false };
      if (original.kind !== 'ok' || backup.kind !== 'ok')
        throw new Error('Retained diff stats exceed the content limit.');
      originalContent = original.exists ? original.content : null;
      backupContent = backup.exists ? backup.content : null;
    } else {
      const backupPath = backupFileName
        ? resolveBackupPath(backupFileName, sessionId)
        : undefined;
      [originalContent, backupContent] = await Promise.all([
        readFileOrNull(originalFile),
        backupPath ? readFileOrNull(backupPath) : null,
      ]);
    }

    if (originalContent === null && backupContent === null) {
      return { filesChanged, insertions, deletions };
    }

    filesChanged.push(originalFile);

    const changes = diffLines(backupContent ?? '', originalContent ?? '');
    for (const c of changes) {
      if (c.added) insertions += c.count || 0;
      if (c.removed) deletions += c.count || 0;
    }
  } catch (error) {
    if (retainedStorage) throw error;
    debugLogger.error(`FileHistory: Error generating diffStats: ${error}`);
  }

  return { filesChanged, insertions, deletions };
}

/** Discriminated-union outcome of an endpoint read. Adding an explicit
 *  `kind` to every variant lets the compiler enforce branch coverage and
 *  removes the manual `as` casts the previous shape forced on callers.
 *  （終端（差分の片側）読み込み結果の判別可能ユニオン型。すべてのバリアントに明示的な `kind` を付けることで、
 *  コンパイラが分岐の網羅性を検査でき、以前の形が呼び出し側に強いていた手動の `as` キャストが不要になる。） */
interface EndpointReadOk {
  kind: 'ok';
  content: string;
  exists: boolean;
}

interface EndpointReadUnreadable {
  kind: 'unreadable';
}

/** Sentinel returned when the underlying file is too large to read into memory
 *  safely. Caller treats the row as oversized without ever holding the bytes.
 *  （対象ファイルが大きすぎてメモリに安全に読み込めない場合に返す目印。呼び出し側はバイトを一切保持せずに
 *  その行を oversized として扱う。） */
interface EndpointReadOversized {
  kind: 'oversized';
  /** True when the path exists (only meaningful for the worktree branch — a
   *  backup record with a real `backupFileName` always implies the file existed
   *  at snapshot time).
   *  （パスが存在する場合に true（作業ツリー側でのみ意味がある。実際の `backupFileName` を持つバックアップ記録は、
   *  スナップショット時点でファイルが存在したことを常に意味する）。） */
  exists: boolean;
}

// 【補足】3 種類の結果のユニオン。`switch (r.kind)` などで分岐すると、各分岐内で型が自動的に絞り込まれる。
type EndpointRead =
  | EndpointReadOk
  | EndpointReadUnreadable
  | EndpointReadOversized;

/**
 * Read one endpoint of a turn diff (either a snapshot backup or, when the
 * "after" endpoint is the live worktree, the file on disk).
 *
 * Returns `'unreadable'` when the underlying file exists but cannot be
 * read (permission flip, EBUSY, decoding failure, etc.). `getTurnDiff`
 * skips rows for which either endpoint is unreadable, so the dialog
 * never fabricates phantom hunks against an empty string we never
 * actually had. ENOENT is treated as a genuine absence — for the live
 * worktree that means the file was deleted; for a backup with a real
 * `backupFileName` it means the snapshot is corrupt and is reported
 * as unreadable.
 *
 * Returns `{ kind: 'oversized' }` when the on-disk file is larger than
 * `MAX_DIFF_SIZE_BYTES`. We `stat()` first and bail before allocating —
 * otherwise a 2 GB `write_file` blob would be slurped into the Node heap
 * just for the downstream `Buffer.byteLength` check to reject it, OOM-ing
 * the dialog before the cap can fire. The dialog renders these rows as
 * "(oversized — diff omitted)" without ever holding the bytes.
 *
 * 日本語
 * ターン差分の一方の終端（スナップショットのバックアップ、または「後」の終端が現在の作業ツリーの場合は
 * ディスク上のファイル）を読む。
 *
 * 対象ファイルが存在するのに読めない場合（パーミッションの変化、EBUSY、デコード失敗など）は `'unreadable'` を返す。
 * `getTurnDiff` はどちらかの終端が読めない行をスキップするので、ダイアログが実際には持っていなかった空文字列に対する
 * 架空のハンクを作り出すことはない。ENOENT は本当に存在しないものとして扱う — 作業ツリーならファイルが削除されたことを
 * 意味し、実際の `backupFileName` を持つバックアップならスナップショットが壊れていることを意味するので unreadable として報告する。
 *
 * ディスク上のファイルが `MAX_DIFF_SIZE_BYTES` より大きい場合は `{ kind: 'oversized' }` を返す。メモリを確保する前に
 * `stat()` して打ち切る — そうしないと 2 GB の `write_file` のデータが下流の `Buffer.byteLength` チェックで弾かれるためだけに
 * Node のヒープへ丸ごと読み込まれ、上限チェックが働く前にダイアログがメモリ不足（OOM）になる。ダイアログはこれらの行を
 * バイトを一切保持せずに「(oversized — diff omitted)」と表示する。
 */
async function readEndpointContent(
  backup: FileHistoryBackup | undefined,
  worktreePath: string | undefined,
  sessionId: string,
  retainedStorage?: RetainedFileHistoryStorage,
): Promise<EndpointRead> {
  if (retainedStorage) {
    if (backup?.failed) throw new Error('Retained backup is unavailable.');
    if (worktreePath !== undefined)
      return retainedStorage.withWorkingFile(worktreePath, readRetainedText);
    if (!backup || backup.backupFileName === null)
      return { kind: 'ok', content: '', exists: false };
    return retainedStorage.withBackupFile(
      backup.backupFileName,
      readRetainedText,
    );
  }
  if (worktreePath !== undefined) {
    return readPathWithSizeGuard(worktreePath, 'worktree');
  }
  if (!backup) return { kind: 'ok', content: '', exists: false };
  if (backup.backupFileName === null) {
    return { kind: 'ok', content: '', exists: false };
  }
  const backupPath = resolveBackupPath(backup.backupFileName, sessionId);
  return readPathWithSizeGuard(backupPath, 'backup');
}

/**
 * Stat-then-read against a single open file descriptor. Using `open()` +
 * `fstat()` + `readFile({ fd })` closes the TOCTOU window that a separate
 * `stat()` + `readFile()` pair would leave open: a concurrent `write_file`
 * appending to the same path between the two syscalls would otherwise grow
 * past `MAX_DIFF_SIZE_BYTES` and slip the OOM guard.
 *
 * Operating on the same inode also means the size we check matches the
 * bytes we read — Node's `readFile(fd)` reads the underlying file from
 * offset 0 regardless of how the path entry shifts in the meantime.
 *
 * 日本語
 * 1 つのファイルディスクリプタに対して stat してから読む。`open()` + `fstat()` + `readFile({ fd })` を使うことで、
 * `stat()` と `readFile()` を別々に呼んだ場合に残る TOCTOU（検査と使用の時間差）の隙を塞ぐ: そうしないと、2 つの
 * システムコールの間に同じパスへ追記する並行 `write_file` によってファイルが `MAX_DIFF_SIZE_BYTES` を超えて大きくなり、
 * OOM ガードをすり抜けてしまう。
 *
 * 同じ inode を操作するので、検査したサイズと読んだバイトも一致する — Node の `readFile(fd)` は、その間にパスの
 * エントリがどう変わろうと、対象ファイルをオフセット 0 から読む。
 */
async function readPathWithSizeGuard(
  path: string,
  kind: 'worktree' | 'backup',
): Promise<EndpointRead> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, 'r');
  } catch (e: unknown) {
    if (isENOENT(e)) {
      // Worktree: genuine deletion → absence. Backup: snapshot recorded a
      // file we can no longer find → unreadable (lying about an empty
      // before-state would synthesize a fake every-line-added hunk).
      // 作業ツリー: 本当の削除 → 存在しない扱い。バックアップ: スナップショットが記録したファイルが見つからない
      // → unreadable（変更前の状態を空だと偽ると、全行追加の偽のハンクを合成してしまう）。
      if (kind === 'worktree') {
        return { kind: 'ok', content: '', exists: false };
      }
      return { kind: 'unreadable' };
    }
    debugLogger.error(`FileHistory: ${kind} open failed for ${path}: ${e}`);
    return { kind: 'unreadable' };
  }
  try {
    const st = await fh.stat();
    if (st.size > MAX_DIFF_SIZE_BYTES) {
      return { kind: 'oversized', exists: true };
    }
    try {
      const text = await fh.readFile('utf-8');
      return { kind: 'ok', content: text, exists: true };
    } catch (e: unknown) {
      debugLogger.error(`FileHistory: ${kind} read failed for ${path}: ${e}`);
      return { kind: 'unreadable' };
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Binary sniff. Scans both the head and the tail of the string so a long
 * text prefix can't bury a binary payload past the head window — git's
 * heuristic only looks at the head, which is sufficient when invoked on
 * file open but not when an attacker / faulty generator can craft mixed
 * inputs. Content past MAX_DIFF_SIZE_BYTES is already short-circuited as
 * `oversized` upstream, so this stays cheap.
 *
 * 日本語
 * バイナリ判定。文字列の先頭と末尾の両方を走査するので、長いテキストの前置きでバイナリのペイロードを
 * 先頭ウィンドウより後ろに埋もれさせることはできない — git のヒューリスティックは先頭しか見ないが、それはファイルを
 * 開いた時点で呼ぶ場合には十分でも、攻撃者や不具合のある生成器が混在した入力を作れる場合には不十分。
 * MAX_DIFF_SIZE_BYTES を超える内容は上流で `oversized` として既に打ち切られているので、この処理は安価なまま。
 */
function looksBinary(content: string): boolean {
  const len = content.length;
  if (len === 0) return false;
  const headEnd = Math.min(len, BINARY_SNIFF_BYTES);
  for (let i = 0; i < headEnd; i++) {
    if (content.charCodeAt(i) === 0) return true;
  }
  if (len > BINARY_SNIFF_BYTES) {
    const tailStart = Math.max(headEnd, len - BINARY_SNIFF_BYTES);
    for (let i = tailStart; i < len; i++) {
      if (content.charCodeAt(i) === 0) return true;
    }
  }
  return false;
}

// 【補足】テキストの行数を数える（末尾が改行で終わる場合はその後の空行を数えない）。例: 'a\nb' → 2、'a\nb\n' → 2。
function countLines(text: string): number {
  if (text === '') return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) count++;
  }
  // A trailing newline already accounted for the final empty token; don't
  // double-count it as an extra line.
  // 末尾の改行は最後の空トークンとして既に数えられているので、余分な 1 行として二重に数えない。
  if (text.charCodeAt(text.length - 1) === 10) count--;
  return count;
}

/**
 * Tracks file edits made through the assistant's `edit` and `write_file`
 * tools so `/rewind` can roll the workspace back to the state at a chosen
 * turn boundary.
 *
 * Scope (intentional, mirrors upstream claude-code): only files touched
 * via `edit` and `write_file` are tracked. Changes made via
 * `run_shell_command` (`sed -i`, `cp`, `mv`, `rm`, `npm` scripts, `git`
 * apply, etc.) and any out-of-tool manual edits are NOT captured, and
 * `/rewind` cannot restore them.
 *
 * 日本語
 * アシスタントの `edit` と `write_file` ツールによるファイル編集を追跡し、`/rewind` でワークスペースを選んだ
 * ターン境界の状態に巻き戻せるようにする。
 *
 * 対象範囲（意図的なもので、上流の claude-code に合わせている）: `edit` と `write_file` で触れたファイルだけを追跡する。
 * `run_shell_command` による変更（`sed -i`、`cp`、`mv`、`rm`、`npm` スクリプト、`git` apply など）や、ツール外での
 * 手動編集は取得されず、`/rewind` でも復元できない。
 * 【注意: 実装との差異】現在の実装では notebook-edit.ts や shell.ts（packages/core/src/tools/shell.ts の
 * sed による編集を検出した場合の trackEdit 呼び出し）からも trackEdit が呼ばれており、`edit`/`write_file` 以外の経路も一部追跡対象になっている。
 *
 * 【補足】動作の流れ:
 * 1. ターン開始時に makeSnapshot(promptId) — 前のスナップショットで追跡中のファイルを取り込み、変わっていなければ
 *    前回のバックアップを継承する（重複保存を避ける最適化）。
 * 2. ツールがファイルを変更する直前に trackEdit(filePath) — 現在のスナップショットにまだ無ければバックアップを作る。
 * 3. /rewind 時は対象スナップショットを applySnapshot() で適用し、各ファイルをバックアップから復元
 *    （バックアップが null なら削除）する。
 */
export class FileHistoryService {
  private state: FileHistoryState = {
    snapshots: [],
    trackedFiles: new Set(),
  };

  private readonly sessionId: string;
  private readonly enabled: boolean;
  private readonly cwd: string;
  private readonly onSnapshotUpdated?: FileHistorySnapshotRecorder;

  // 【補足】引数: sessionId（バックアップディレクトリ名）、enabled（無効なら全操作が何もしない）、
  // cwd（追跡パスを相対化する基準）、onSnapshotUpdated（永続化用コールバック）、retainedStorage（任意の外部ストレージ）。
  // `private readonly retainedStorage?` はパラメータプロパティで、フィールド宣言と代入を兼ねる。
  constructor(
    sessionId: string,
    enabled: boolean,
    cwd: string,
    onSnapshotUpdated?: FileHistorySnapshotRecorder,
    private readonly retainedStorage?: RetainedFileHistoryStorage,
  ) {
    this.sessionId = sessionId;
    this.enabled = enabled;
    this.cwd = cwd;
    this.onSnapshotUpdated = onSnapshotUpdated;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getSnapshots(): FileHistorySnapshot[] {
    return this.state.snapshots;
  }

  // 【補足】スナップショット更新をコールバックで通知する。ローカル経路では失敗をログだけにし本処理を止めないが、
  // retainedStorage 経路では永続化失敗を致命的として再送出する。
  private recordSnapshotUpdate(snapshot: FileHistorySnapshot): void {
    try {
      this.onSnapshotUpdated?.(snapshot);
    } catch (error) {
      if (this.retainedStorage) throw error;
      debugLogger.error(`FileHistory: recordSnapshotUpdate failed: ${error}`);
    }
  }

  // 【補足】セッション再開時に、記録から読み戻したスナップショットで状態を置き換える。
  // 古い記録は絶対パスで保存されている可能性があるため【推測】 maybeShortenFilePath() で cwd 相対の追跡パスに移行（migrate）する。
  // Object.create(null) はプロトタイプを持たない空オブジェクトで、`__proto__` などのキー名でも安全に辞書として使える。
  // 呼び出し元: packages/core/src/config/config.ts、packages/cli/src/acp-integration/session/Session.ts。
  restoreFromSnapshots(snapshots: FileHistorySnapshot[]): void {
    if (this.retainedStorage && snapshots.length > MAX_SNAPSHOTS)
      throw new Error('Retained history exceeds its snapshot limit.');
    const trackedFiles = new Set<string>();
    const migrated: FileHistorySnapshot[] = [];
    for (const snapshot of snapshots) {
      const trackedFileBackups: Record<string, FileHistoryBackup> =
        Object.create(null);
      for (const [p, backup] of Object.entries(snapshot.trackedFileBackups)) {
        const trackingPath = this.maybeShortenFilePath(p);
        trackedFiles.add(trackingPath);
        trackedFileBackups[trackingPath] = backup;
      }
      migrated.push({
        ...snapshot,
        trackedFileBackups,
        ...(snapshot.diffAfterBackups
          ? {
              diffAfterBackups: Object.fromEntries(
                Object.entries(snapshot.diffAfterBackups).map(([p, backup]) => {
                  const trackingPath = this.maybeShortenFilePath(p);
                  trackedFiles.add(trackingPath);
                  return [trackingPath, backup];
                }),
              ),
            }
          : {}),
      });
    }
    this.state = {
      snapshots: migrated,
      trackedFiles,
    };
  }

  // 【補足】復元したスナップショットが参照するバックアップファイルが実在するか確認し、無いものは failed にする。
  // 呼び出し元: packages/core/src/config/config.ts（restoreFromSnapshots の直後に非同期で実行）。
  async validateRestoredSnapshots(): Promise<void> {
    // Collect unique backup file names to stat (dedup: many snapshots share
    // the same backup file via the inheritance optimization in makeSnapshot).
    // stat する一意なバックアップファイル名を集める（重複排除: makeSnapshot の継承最適化により、
    // 多くのスナップショットが同じバックアップファイルを共有する）。
    const uniqueNames = new Set<string>();
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (this.retainedStorage && backup.failed)
          throw new Error('Retained backup is unavailable.');
        if (backup.backupFileName !== null && !backup.failed) {
          uniqueNames.add(backup.backupFileName);
        }
      }
    }
    if (uniqueNames.size === 0) return;

    // Parallel stat with bounded concurrency to avoid fd exhaustion.
    // ファイルディスクリプタの枯渇を避けるため、同時実行数を制限して並列に stat する。
    // 【補足】200 件ずつのバッチに分け、各バッチ内は joinOperations()（Promise.all 相当）で並列実行する。
    const BATCH_SIZE = 200;
    const missing = new Set<string>();
    const names = [...uniqueNames];
    for (let i = 0; i < names.length; i += BATCH_SIZE) {
      const batch = names.slice(i, i + BATCH_SIZE);
      const results = await this.joinOperations(
        batch.map(async (name) => {
          if (this.retainedStorage) {
            await this.retainedStorage.withBackupFile(name, async () => {});
            return true;
          }
          let backupPath: string;
          try {
            backupPath = resolveBackupPath(name, this.sessionId);
          } catch (e) {
            debugLogger.error(
              `FileHistory: rejected backupFileName during validation: ${name}: ${e}`,
            );
            return false;
          }
          try {
            await stat(backupPath);
            return true;
          } catch (error) {
            if (isENOENT(error)) return false;
            throw error;
          }
        }),
      );
      for (let j = 0; j < batch.length; j++) {
        if (!results[j]) missing.add(batch[j]);
      }
    }

    if (missing.size === 0) return;

    // Single synchronous pass to mark failures — minimizes the mutation
    // window so concurrent makeSnapshot/trackEdit see a consistent state.
    // 失敗のマークは 1 回の同期的なパスで行う — 変更が起きる時間幅を最小にし、並行する makeSnapshot/trackEdit が
    // 一貫した状態を見るようにする。
    // 【補足】JavaScript はシングルスレッドなので、await を挟まない同期ループの途中に他の非同期処理が割り込むことはない。
    const affectedSnapshots = new Set<FileHistorySnapshot>();
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (backup.backupFileName && missing.has(backup.backupFileName)) {
          backup.failed = true;
          affectedSnapshots.add(snapshot);
        }
      }
    }
    for (const snapshot of affectedSnapshots) {
      this.recordSnapshotUpdate(snapshot);
    }

    debugLogger.warn(
      `FileHistory: ${missing.size} restored backup file(s) missing on disk`,
    );
  }

  // 【補足】ツールがファイルを変更する直前に呼ばれ、現在（最新）のスナップショットにそのファイルの
  // 変更前バックアップが無ければ作成する。同じターン内で同じファイルを何度編集しても、バックアップは最初の 1 回だけ
  // （= ターン開始時点の内容）になる。
  // 呼び出し元: packages/core/src/tools/edit.ts, write-file.ts, notebook-edit.ts, shell.ts など。
  async trackEdit(filePath: string): Promise<void> {
    if (!this.enabled) return;

    const trackingPath = this.maybeShortenFilePath(filePath);
    const mostRecent = this.state.snapshots.at(-1);

    if (!mostRecent) {
      if (this.retainedStorage)
        throw new Error('Retained history requires a current snapshot.');
      debugLogger.error('FileHistory: Missing most recent snapshot');
      return;
    }

    const existing = mostRecent.trackedFileBackups[trackingPath];
    // Skip only when we already have a confirmed (non-failed) backup. If
    // the existing entry is marked `failed` (because makeSnapshot's
    // per-file backup attempt threw earlier), let trackEdit retry: this
    // is the next chance to capture the file's pre-edit state under
    // hopefully-recovered I/O conditions. Without this allowance the
    // failed marker would stay sticky until the file content changes
    // again, permanently poisoning rewind for that file.
    // 確実な（失敗していない）バックアップが既にある場合だけスキップする。既存エントリが `failed`（makeSnapshot の
    // ファイル単位のバックアップ試行が以前に例外を投げたため）なら trackEdit に再試行させる: これは、I/O 状況が
    // 回復していることを期待して、ファイルの編集前の状態を取得する次の機会である。この許可が無いと、ファイルの内容が
    // 再び変わるまで失敗マーカーが残り続け、そのファイルの rewind を永久に壊してしまう。
    if (this.retainedStorage && existing?.failed)
      throw new Error('Retained backup is unavailable.');
    if (existing && !existing.failed) {
      if (this.retainedStorage && existing.backupFileName !== null)
        await this.retainedStorage.withBackupFile(
          existing.backupFileName,
          async () => {},
        );
      return;
    }

    const maxVersion = this.getMaxVersion(trackingPath);

    let backup: FileHistoryBackup;
    try {
      backup = this.retainedStorage
        ? await this.retainedStorage.createBackup(filePath, maxVersion + 1)
        : await createBackup(filePath, maxVersion + 1, this.sessionId);
    } catch (error) {
      if (this.retainedStorage) throw error;
      debugLogger.error(`FileHistory: trackEdit failed: ${error}`);
      return;
    }

    // Re-check after async backup — concurrent calls write the same
    // deterministic path, so the second overwrites the first harmlessly.
    // 非同期のバックアップの後で再確認する — 並行呼び出しは同じ決定的なパスに書くので、2 つ目が 1 つ目を無害に上書きする。
    // 【補足】await の間に新しいスナップショットが作られたり削除されたりした（mostRecent が state から外れた）場合は記録しない。
    if (!this.state.snapshots.includes(mostRecent)) {
      return;
    }

    // Allow overwriting a `failed` entry so the heal path actually
    // records the fresh backup (otherwise we'd leave the failed marker
    // in place even though we successfully captured the file).
    // `failed` エントリの上書きを許可し、回復経路が新しいバックアップを実際に記録するようにする（そうしないと、
    // ファイルの取得に成功したのに失敗マーカーが残ったままになる）。
    const current = mostRecent.trackedFileBackups[trackingPath];
    if (!current || current.failed) {
      mostRecent.trackedFileBackups[trackingPath] = backup;
      this.state.trackedFiles.add(trackingPath);
      this.recordSnapshotUpdate(mostRecent);
      debugLogger.debug(
        `FileHistory: Tracked file modification for ${filePath}`,
      );
    }
  }

  /**
   * Creates the next turn snapshot. Callers that need session persistence must
   * record `getSnapshots().at(-1)` after this resolves.
   *
   * 日本語
   * 次のターンのスナップショットを作成する。セッションの永続化が必要な呼び出し側は、これが完了した後に
   * `getSnapshots().at(-1)` を記録しなければならない。
   * 【補足】呼び出し元: packages/core/src/core/client.ts（ターン開始時）、packages/core/src/tools/managed-tool-file-history.ts。
   * `at(-1)` は配列の末尾要素を返す（負のインデックスは末尾から数える）。
   */
  async makeSnapshot(promptId: string): Promise<void> {
    if (!this.enabled) return;
    if (this.retainedStorage && this.state.snapshots.length >= MAX_SNAPSHOTS)
      throw new Error('Retained history has reached its snapshot limit.');

    const trackedFileBackups: Record<string, FileHistoryBackup> =
      Object.create(null);
    const mostRecent = this.state.snapshots.at(-1);

    // 【補足】前のスナップショットがある場合、追跡中の全ファイルについて並列に次の処理を行う:
    // - ファイルが存在しない → backupFileName: null を記録（巻き戻し時に削除される）。
    // - 前回のバックアップから変わっていない → 前回のバックアップをそのまま再利用（コピー不要）。
    // - 変わっている（または前回が failed）→ 新しい版番号でバックアップを作成。
    // - 失敗 → failed: true のエントリを記録（ローカル経路のみ。retainedStorage なら例外）。
    if (mostRecent) {
      await this.joinOperations(
        Array.from(this.state.trackedFiles, async (trackingPath) => {
          try {
            const filePath = this.maybeExpandFilePath(trackingPath);
            const latestBackup = mostRecent.trackedFileBackups[trackingPath];
            const nextVersion = this.getMaxVersion(trackingPath) + 1;
            if (this.retainedStorage) {
              if (latestBackup?.failed)
                throw new Error('Retained backup is unavailable.');
              if (
                latestBackup &&
                latestBackup.backupFileName !== null &&
                !(await checkOriginFileChanged(
                  filePath,
                  latestBackup.backupFileName,
                  this.sessionId,
                  undefined,
                  this.retainedStorage,
                ))
              ) {
                trackedFileBackups[trackingPath] = latestBackup;
              } else {
                trackedFileBackups[trackingPath] =
                  await this.retainedStorage.createBackup(
                    filePath,
                    nextVersion,
                  );
              }
              return;
            }

            let fileStats: Stats | undefined;
            try {
              fileStats = await stat(filePath);
            } catch (e: unknown) {
              if (!isENOENT(e)) throw e;
            }

            if (!fileStats) {
              trackedFileBackups[trackingPath] = {
                backupFileName: null,
                version: nextVersion,
                backupTime: new Date(),
              };
              return;
            }

            if (
              latestBackup &&
              !latestBackup.failed &&
              latestBackup.backupFileName !== null &&
              !(await checkOriginFileChanged(
                filePath,
                latestBackup.backupFileName,
                this.sessionId,
                fileStats,
              ))
            ) {
              // The previous snapshot has a confirmed (non-failed) backup of
              // an unchanged file — reuse it. We must NOT reach this branch
              // when `latestBackup.failed` is set: copying that entry forward
              // would carry the `failed` flag into every subsequent snapshot
              // for as long as the file stays unchanged, permanently
              // poisoning rewind for that file. Instead we fall through and
              // retry `createBackup`, which either heals (transient I/O
              // recovered) or honestly records another failed entry.
              // 前のスナップショットに、変更されていないファイルの確実な（失敗していない）バックアップがある — それを
              // 再利用する。`latestBackup.failed` が設定されている場合はこの分岐に来てはならない: そのエントリを引き継ぐと、
              // ファイルが変わらない限り後続のすべてのスナップショットに `failed` フラグを持ち込み、そのファイルの rewind を
              // 永久に壊してしまう。代わりに下へ進んで `createBackup` を再試行し、回復する（一時的な I/O 障害が直った）か、
              // 正直にもう一度失敗エントリを記録する。
              trackedFileBackups[trackingPath] = latestBackup;
              return;
            }

            trackedFileBackups[trackingPath] = await createBackup(
              filePath,
              nextVersion,
              this.sessionId,
            );
          } catch (error) {
            if (this.retainedStorage) throw error;
            debugLogger.error(
              `FileHistory: Failed to backup file ${trackingPath}: ${error}`,
            );
            // Record the failure rather than letting the inheritance loop
            // silently copy the previous snapshot's backup — that would
            // make a rewind to this snapshot restore the file to its
            // pre-failure content as if it were the captured state of
            // this turn.
            // 下の継承ループが前のスナップショットのバックアップを黙ってコピーするのに任せず、失敗を記録する —
            // そうしないと、このスナップショットへの rewind が、ファイルを失敗前の内容に、このターンで取得した状態で
            // あるかのように復元してしまう。
            const previous = mostRecent?.trackedFileBackups[trackingPath];
            trackedFileBackups[trackingPath] = {
              backupFileName: previous?.backupFileName ?? null,
              version: this.getMaxVersion(trackingPath) + 1,
              backupTime: new Date(),
              failed: true,
            };
          }
        }),
      );
    }

    // 【補足】上の並列処理で値が入らなかったファイル（通常は無いが念のため）について、前のスナップショットの
    // バックアップを継承する。`in` 演算子はオブジェクトにそのキーがあるかを調べる。
    for (const trackingPath of this.state.trackedFiles) {
      if (trackingPath in trackedFileBackups) continue;
      const inherited = mostRecent?.trackedFileBackups[trackingPath];
      if (inherited) trackedFileBackups[trackingPath] = inherited;
    }

    const newSnapshot: FileHistorySnapshot = {
      promptId,
      trackedFileBackups,
      timestamp: new Date(),
    };

    // 【補足】保持上限 MAX_SNAPSHOTS（100）を超えたら古いスナップショットから捨て、
    // どのスナップショットからも参照されなくなったバックアップファイルを削除する。
    this.state.snapshots.push(newSnapshot);
    if (this.state.snapshots.length > MAX_SNAPSHOTS) {
      const overflow = this.state.snapshots.length - MAX_SNAPSHOTS;
      const removed = this.state.snapshots.slice(0, overflow);
      this.state.snapshots = this.state.snapshots.slice(overflow);
      await this.cleanupOrphanedBackups(removed);
    }

    debugLogger.debug(
      `FileHistory: Added snapshot for ${promptId}, tracking ${this.state.trackedFiles.size} files`,
    );
  }

  // 【補足】指定 promptId のターン開始時点にワークスペースのファイルを巻き戻す。
  // truncateHistory が true かつ全ファイルの復元に成功した場合は、それより後のスナップショットを破棄する。
  // 呼び出し元: packages/cli/src/ui/utils/session-rewind.ts、packages/cli/src/ui/commands/restoreCommand.ts、
  // packages/cli/src/acp-integration/acpAgent.ts など。
  async rewind(
    promptId: string,
    truncateHistory = true,
  ): Promise<RewindResult> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot rewind.');
    if (!this.enabled) return { filesChanged: [], filesFailed: [] };

    // Refuse a shared key before truncation can prune the wrong backups.
    // 切り詰めで誤ったバックアップを削除してしまう前に、共有されたキー（同じ promptId が複数）を拒否する。
    let matches = 0;
    for (const snapshot of this.state.snapshots) {
      if (snapshot.promptId === promptId) matches++;
    }
    if (matches > 1) {
      throw new Error(
        'The selected snapshot shares its checkpoint identity with another turn',
      );
    }

    const targetSnapshot = this.findSnapshot(promptId);
    if (!targetSnapshot) {
      throw new Error('The selected snapshot was not found');
    }

    debugLogger.debug(`FileHistory: Rewinding to snapshot for ${promptId}`);
    const result = await this.applySnapshot(targetSnapshot);

    if (truncateHistory && result.filesFailed.length === 0) {
      const targetIdx = this.state.snapshots.indexOf(targetSnapshot);
      if (targetIdx >= 0) {
        const removed = this.state.snapshots.slice(targetIdx + 1);
        this.state.snapshots = this.state.snapshots.slice(0, targetIdx + 1);
        this.state.trackedFiles = new Set(
          this.state.snapshots.flatMap((s) => [
            ...Object.keys(s.trackedFileBackups),
            ...Object.keys(s.diffAfterBackups ?? {}),
          ]),
        );
        await this.cleanupOrphanedBackups(removed);
      }
    }

    debugLogger.debug(`FileHistory: Finished rewinding to ${promptId}`);
    return result;
  }

  // 【補足】指定ターンへ巻き戻した場合に変わるファイルの一覧と行数統計（巻き戻しのプレビュー）を計算する。
  // 「スナップショット時点のバックアップ」と「現在の作業ファイル」を比較する。
  // 呼び出し元: packages/cli/src/ui/components/RewindSelector.tsx など。
  async getDiffStats(promptId: string): Promise<DiffStats | undefined> {
    if (!this.enabled) return undefined;

    const targetSnapshot = this.findSnapshot(promptId);
    if (!targetSnapshot) return undefined;

    const results = await this.joinOperations(
      Array.from(this.state.trackedFiles, async (trackingPath) => {
        try {
          const filePath = this.maybeExpandFilePath(trackingPath);
          const targetBackup = targetSnapshot.trackedFileBackups[trackingPath];

          // The backup attempt failed at the target snapshot; we cannot
          // produce a meaningful diff against a content we never captured,
          // so omit this file from the preview rather than show a diff
          // versus an older inherited backup.
          // 対象スナップショットでバックアップの試行が失敗している。取得していない内容に対して意味のある差分は
          // 作れないので、古い継承されたバックアップとの差分を見せるのではなく、このファイルをプレビューから除外する。
          if (targetBackup?.failed) {
            if (this.retainedStorage)
              throw new Error('Retained backup is unavailable.');
            return null;
          }

          // 【補足】対象スナップショットにエントリが無い（そのターンより後で初めて追跡された）ファイルは、
          // 版 1（最初に追跡したときの状態）のバックアップと比較する。
          const backupFileName: BackupFileName | undefined = targetBackup
            ? targetBackup.backupFileName
            : this.getBackupFileNameFirstVersion(trackingPath);

          if (backupFileName === undefined) return null;

          const stats = await computeDiffStatsForFile(
            filePath,
            backupFileName === null ? undefined : backupFileName,
            this.sessionId,
            this.retainedStorage,
          );
          if (stats?.insertions || stats?.deletions) {
            return { filePath, stats };
          }
          // 【補足】行の増減が 0 でも、「スナップショット時点で存在せず今は存在する」（空ファイルの新規作成など）なら
          // 巻き戻しで削除されるので変更ありとして数える。
          if (
            backupFileName === null &&
            (this.retainedStorage
              ? await this.retainedStorage.withWorkingFile(
                  filePath,
                  async (source) => source !== null,
                )
              : await pathExists(filePath))
          ) {
            return { filePath, stats };
          }
          return null;
        } catch (error) {
          if (this.retainedStorage) throw error;
          debugLogger.error(
            `FileHistory: Error computing diff stats: ${error}`,
          );
          return null;
        }
      }),
    );

    const filesChanged: string[] = [];
    let insertions = 0;
    let deletions = 0;
    for (const r of results) {
      if (!r) continue;
      filesChanged.push(r.filePath);
      insertions += r.stats?.insertions || 0;
      deletions += r.stats?.deletions || 0;
    }
    return { filesChanged, insertions, deletions };
  }

  /**
   * Compute the file-level diff produced *during* the turn identified by
   * `promptId`. The turn's snapshot captures the workspace state at the
   * start of that turn (before any of its tool-driven edits), so:
   *   - "before" = this snapshot's backups
   *   - "after"  = the next snapshot's backups, or the live worktree if this
   *               is the most recent turn
   *
   * Only files whose backup pointer differs between the two endpoints (or
   * whose content differs in the most-recent-turn case) are returned.
   * Files that the snapshotter failed to capture are silently skipped:
   * we can't produce a meaningful per-turn diff without a known "before",
   * and surfacing a wrong hunk is worse than hiding the row.
   *
   * 日本語
   * `promptId` で識別されるターンの *間に* 発生したファイル単位の差分を計算する。ターンのスナップショットはそのターンの
   * 開始時点（ツールによる編集の前）のワークスペース状態を記録しているので:
   *   - 「前」= このスナップショットのバックアップ
   *   - 「後」= 次のスナップショットのバックアップ。これが最新のターンなら現在の作業ツリー
   *
   * 2 つの終端の間でバックアップの指し先が異なる（最新ターンの場合は内容が異なる）ファイルだけを返す。
   * スナップショット作成時に取得に失敗したファイルは黙ってスキップする: 既知の「前」が無ければ意味のあるターン単位の
   * 差分は作れず、誤ったハンクを表示するのは行を隠すよりも悪い。
   * 【補足】呼び出し元: packages/cli/src/ui/hooks/useTurnDiffs.ts（/diff ダイアログのターン差分表示）。
   */
  async getTurnDiff(promptId: string): Promise<TurnDiff | undefined> {
    if (!this.enabled) return undefined;

    // `findSnapshotIndex` mirrors `findSnapshot`'s last-occurrence-wins
    // tie-break so `/rewind` and `/diff` agree on which snapshot a reused
    // promptId resolves to. In normal sessions promptIds are unique per
    // submission, so this is defensive.
    // `findSnapshotIndex` は `findSnapshot` と同じく「最後に出現したものを優先」する規則を使うので、再利用された
    // promptId がどのスナップショットに解決されるかについて `/rewind` と `/diff` の判断が一致する。通常のセッションでは
    // promptId は送信ごとに一意なので、これは防御的な措置である。
    const targetIdx = this.findSnapshotIndex(promptId);
    if (targetIdx < 0) return undefined;

    // 【補足】末尾の `!` は非 null アサーション（non-null assertion）で、「undefined ではない」とコンパイラに伝える。
    // 「後」の終端は、後続ターンが削除済みなら diffAfterBackups、そうでなければ次のスナップショット、最新なら undefined（作業ツリー）。
    const target = this.state.snapshots[targetIdx]!;
    const nextSnapshot = target.diffAfterBackups
      ? { ...target, trackedFileBackups: target.diffAfterBackups }
      : targetIdx + 1 < this.state.snapshots.length
        ? this.state.snapshots[targetIdx + 1]
        : undefined;

    // Candidates are restricted to files that target's snapshot actually
    // tracked. A file that first shows up in the *next* snapshot's backups
    // (because trackEdit added it during turn N+1) didn't change during
    // turn N — including it would either fast-path to no-op or, worse,
    // produce a phantom "new file" hunk attributed to the wrong turn.
    // `trackEdit` mutates `mostRecent` in place, so by the time we read
    // target.trackedFileBackups it already contains every file touched
    // during target's turn, including newly created or deleted ones.
    // Sort so the cap below is deterministic. `Object.keys` order is
    // spec-defined as insertion order for string keys, but sorting makes
    // the kept-vs-dropped split reproducible across runs that may insert
    // in different orders (e.g. a session resumed from disk vs. one that
    // grew live), which matters for both reviewer reproducibility and
    // for the truncation log line below.
    // 候補は、対象スナップショットが実際に追跡していたファイルに限定する。*次の* スナップショットのバックアップに
    // 初めて現れるファイル（ターン N+1 の間に trackEdit が追加したため）はターン N の間には変わっていない — 含めると
    // 高速経路で何もしないか、さらに悪いことに誤ったターンに帰属する架空の「新規ファイル」ハンクを生成してしまう。
    // `trackEdit` は `mostRecent` をその場で変更するので、target.trackedFileBackups を読む時点では、新規作成・削除された
    // ものも含め、対象ターンの間に触れたすべてのファイルが既に入っている。
    // 下の上限処理を決定的にするためにソートする。`Object.keys` の順序は文字列キーについては仕様上挿入順だが、ソートすることで
    // 挿入順が異なりうる実行間（例: ディスクから再開したセッションと、実行中に成長したセッション）でも、残す/捨てる分け方が
    // 再現可能になる。これはレビュアーの再現性と、下の切り詰めログ行の両方にとって重要である。
    const candidatePaths = Object.keys(target.trackedFileBackups).sort((a, b) =>
      a.localeCompare(b),
    );

    // Cap concurrent file reads. Each candidate reads up to two backups,
    // so a 250-file turn would issue ~500 simultaneous opens — enough to
    // hit ulimit -n on common CI configurations. The cap is bounded by
    // the same constant the git path uses (MAX_FILES_FOR_DETAILS = 500
    // files total), with two reads each → 1000 open()s worst case, still
    // comfortably below the typical 4096 fd ceiling.
    // ファイルの同時読み込みに上限を設ける。各候補は最大 2 つのバックアップを読むので、250 ファイルのターンは約 500 件の
    // 同時 open を発行する — 一般的な CI 構成で ulimit -n に達するのに十分な数である。上限は git 経路が使うのと同じ定数
    // （MAX_FILES_FOR_DETAILS = 合計 500 ファイル）で抑え、各 2 回の読み込みで最悪 1000 回の open() となり、
    // 一般的な 4096 のファイルディスクリプタ上限よりも十分小さい。
    // 【補足】上限は候補ファイル数を 500 件に切り詰めることで実現しており、残った最大 500 件は joinOperations()
    // （Promise.all）で一斉に並列実行される（よって同時 open は最悪約 1000 件に収まる）。
    const filesOmitted = Math.max(
      0,
      candidatePaths.length - MAX_TURN_DIFF_FILES,
    );
    if (filesOmitted > 0) {
      debugLogger.warn(
        `FileHistory: getTurnDiff truncating ${filesOmitted} files for prompt ${promptId} (cap: ${MAX_TURN_DIFF_FILES})`,
      );
    }
    const cappedPaths = candidatePaths.slice(0, MAX_TURN_DIFF_FILES);
    const results = await this.joinOperations(
      cappedPaths.map((trackingPath) =>
        this.computeTurnFileDiff(trackingPath, target, nextSnapshot),
      ),
    );

    const files: TurnFileDiff[] = [];
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const r of results) {
      if (!r) continue;
      files.push(r);
      totalAdded += r.linesAdded;
      totalRemoved += r.linesRemoved;
    }
    files.sort((a, b) => a.filePath.localeCompare(b.filePath));

    return {
      promptId,
      timestamp: target.timestamp,
      files,
      stats: {
        filesChanged: files.length,
        linesAdded: totalAdded,
        linesRemoved: totalRemoved,
        filesOmitted,
      },
    };
  }

  // 【補足】computeTurnFileDiffUnsafe() をラップし、ローカル経路では 1 ファイルの失敗を null（行を出さない）に変換する。
  private async computeTurnFileDiff(
    trackingPath: string,
    before: FileHistorySnapshot,
    after: FileHistorySnapshot | undefined,
  ): Promise<TurnFileDiff | null> {
    try {
      return await this.computeTurnFileDiffUnsafe(trackingPath, before, after);
    } catch (e) {
      if (this.retainedStorage) throw e;
      // Per-file isolation: a structuredPatch crash, a transient read
      // error, anything thrown from a single candidate must not poison
      // the whole turn's Promise.all and silently erase every row.
      // Log + drop the row, surface the rest.
      // ファイル単位の分離: structuredPatch のクラッシュ、一時的な読み込みエラーなど、1 つの候補から投げられたものが
      // ターン全体の Promise.all を失敗させ、すべての行を黙って消してしまってはならない。ログに出して行を落とし、残りは表示する。
      debugLogger.error(
        `FileHistory: computeTurnFileDiff failed for ${trackingPath}: ${e}`,
      );
      return null;
    }
  }

  private async computeTurnFileDiffUnsafe(
    trackingPath: string,
    before: FileHistorySnapshot,
    after: FileHistorySnapshot | undefined,
  ): Promise<TurnFileDiff | null> {
    // `trackingPath` is repo-relative (or absolute for files outside cwd)
    // per `maybeShortenFilePath`; matches the convention `fetchGitDiff` uses
    // for the Current source so the dialog renders both consistently.
    // `absoluteFilePath` is used only for live-worktree I/O below.
    // `trackingPath` は `maybeShortenFilePath` によりリポジトリ相対（cwd 外のファイルなら絶対）パス。これは Current
    // ソースに対して `fetchGitDiff` が使う規約と一致するので、ダイアログは両方を一貫して表示できる。
    // `absoluteFilePath` は下の現在の作業ツリーへの I/O にだけ使う。
    const absoluteFilePath = this.maybeExpandFilePath(trackingPath);

    const beforeBackup = before.trackedFileBackups[trackingPath];
    if (beforeBackup?.failed) {
      if (this.retainedStorage)
        throw new Error('Retained backup is unavailable.');
      return null;
    }

    let afterBackup: FileHistoryBackup | undefined;
    let afterFromWorktree = false;
    if (after) {
      afterBackup = after.trackedFileBackups[trackingPath];
      if (afterBackup?.failed) {
        if (this.retainedStorage)
          throw new Error('Retained backup is unavailable.');
        return null;
      }
    } else {
      afterFromWorktree = true;
    }

    // Fast path: when both endpoints point at the exact same backup file,
    // we know without reading anything that the file did not change during
    // this turn. `makeSnapshot` reuses unchanged backups verbatim, so this
    // skips the bulk of files in any long-running session.
    //
    // Guard: require `beforeBackup !== undefined`. With the current
    // candidatePaths construction (keys(target.trackedFileBackups) only)
    // both endpoints can never both be undefined for a real input, but
    // future refactors that broaden the candidate set should not let an
    // `undefined === undefined` match silently swallow a newly created
    // file as "unchanged".
    // 高速経路: 両方の終端がまったく同じバックアップファイルを指していれば、何も読まなくてもこのターンの間にファイルが
    // 変わっていないと分かる。`makeSnapshot` は変更のないバックアップをそのまま再利用するので、長時間のセッションでは
    // これでファイルの大部分をスキップできる。
    //
    // ガード: `beforeBackup !== undefined` を必須にする。現在の candidatePaths の作り方（keys(target.trackedFileBackups) のみ）
    // では実際の入力で両方の終端が undefined になることはないが、将来の候補集合を広げるリファクタリングで
    // `undefined === undefined` の一致が新規作成ファイルを黙って「変更なし」として飲み込まないようにする。
    if (
      !afterFromWorktree &&
      beforeBackup !== undefined &&
      beforeBackup.backupFileName === afterBackup?.backupFileName &&
      beforeBackup.version === afterBackup?.version
    ) {
      if (this.retainedStorage && beforeBackup.backupFileName !== null)
        await this.retainedStorage.withBackupFile(
          beforeBackup.backupFileName,
          async () => {},
        );
      return null;
    }

    const beforeRead = await readEndpointContent(
      beforeBackup,
      undefined,
      this.sessionId,
      this.retainedStorage,
    );
    // A non-null backup name that fails to read means we cannot produce a
    // trustworthy "before" content — fabricating an empty string would
    // present every line as a fresh addition. Skip the row instead, but
    // log so a missing/permission-flipped backup leaves a trace.
    // null でないバックアップ名が読めないということは、信頼できる「前」の内容を作れないことを意味する — 空文字列を
    // でっち上げるとすべての行が新規追加として表示される。代わりに行をスキップするが、バックアップの欠落や
    // パーミッション変化の痕跡が残るようにログに出す。
    if (beforeRead.kind === 'unreadable') {
      debugLogger.warn(
        `FileHistory: skipping turn diff for ${trackingPath}: before backup unreadable`,
      );
      return null;
    }

    const afterRead = afterFromWorktree
      ? await readEndpointContent(
          undefined,
          absoluteFilePath,
          this.sessionId,
          this.retainedStorage,
        )
      : await readEndpointContent(
          afterBackup,
          undefined,
          this.sessionId,
          this.retainedStorage,
        );
    if (afterRead.kind === 'unreadable') {
      debugLogger.warn(
        `FileHistory: skipping turn diff for ${trackingPath}: after ${afterFromWorktree ? 'worktree' : 'backup'} unreadable`,
      );
      return null;
    }

    // Pre-read size guard tripped — either endpoint sits above the cap.
    // Bail before any content work so a 2 GB blob never lands in the heap;
    // we cannot compute precise +N/-M stats without reading, but the row
    // still shows up with the oversized badge and is treated correctly by
    // the dialog (Enter is gated, hint surfaces "use git diff"). The
    // discriminated union (.kind) lets tsc narrow `.exists` access without
    // any manual casts.
    // 読み込み前のサイズガードが作動した — どちらかの終端が上限を超えている。内容を処理する前に打ち切り、2 GB のデータが
    // ヒープに載らないようにする。読まずに正確な +N/-M 統計は計算できないが、行は oversized バッジ付きで表示され、
    // ダイアログで正しく扱われる（Enter は無効化され、ヒントに「use git diff」が表示される）。判別可能ユニオン（.kind）に
    // より、tsc は手動のキャスト無しで `.exists` へのアクセスを絞り込める。
    if (beforeRead.kind === 'oversized' || afterRead.kind === 'oversized') {
      const beforeExists = beforeRead.exists;
      const afterExists = afterRead.exists;
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: 0,
        linesRemoved: 0,
        oversized: true,
        isBinary: false,
      };
    }

    // Both endpoints now narrow to EndpointReadOk.
    // ここで両方の終端は EndpointReadOk 型に絞り込まれている。
    const { content: beforeContent, exists: beforeExists } = beforeRead;
    const { content: afterContent, exists: afterExists } = afterRead;

    if (beforeContent === afterContent && beforeExists === afterExists) {
      return null;
    }

    // Binary sniff: scanning either endpoint catches changes against a
    // text→binary or binary→text flip. Feeding NUL-laced strings into
    // `structuredPatch` and then through `DiffRenderer` can produce
    // garbage output or hang the terminal, so surface them as a binary
    // row with no hunks (mirrors the git path's binary handling).
    // バイナリ判定: どちらかの終端を走査することで、テキスト→バイナリ、バイナリ→テキストの切り替わりを伴う変更も捕捉する。
    // NUL を含む文字列を `structuredPatch` に渡し、さらに `DiffRenderer` に通すと、ゴミ出力になったり端末が固まったり
    // しうるので、ハンクの無いバイナリ行として表示する（git 経路のバイナリ処理と同様）。
    const isBinary = looksBinary(beforeContent) || looksBinary(afterContent);
    if (isBinary) {
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: 0,
        linesRemoved: 0,
        oversized: false,
        isBinary: true,
      };
    }

    // Cap the patch input to keep dialog memory bounded: a single 50MB
    // generated file should not allocate hundreds of MB of hunk strings
    // when `/diff` opens. Report the file with stats but no hunks; the
    // dialog renders an "(oversized — diff omitted)" tag for these.
    // ダイアログのメモリ使用量を抑えるため patch の入力に上限を設ける: 50MB の生成ファイル 1 つで、`/diff` を開いたときに
    // 数百 MB のハンク文字列を確保するべきではない。統計付き・ハンク無しでファイルを報告し、ダイアログはこれらに
    // 「(oversized — diff omitted)」タグを表示する。
    // 【補足】事前の stat によるサイズガードは通過していても、UTF-8 デコード後の文字列のバイト長は元より大きくなりうる
    // （不正なバイトが 3 バイトの U+FFFD に置き換わる等）ため、その場合の保険と【推測】。
    const oversized =
      Buffer.byteLength(beforeContent, 'utf8') > MAX_DIFF_SIZE_BYTES ||
      Buffer.byteLength(afterContent, 'utf8') > MAX_DIFF_SIZE_BYTES;

    if (oversized) {
      // Coarse line-count delta so the file row still shows a meaningful
      // `+N -M` summary. Counting newlines is O(n) but allocates nothing
      // extra past the strings we already hold.
      // ファイル行に意味のある `+N -M` の要約がまだ表示されるよう、大まかな行数差分を計算する。改行を数えるのは O(n) だが、
      // 既に保持している文字列以外に余分なメモリ確保はしない。
      const beforeLines = beforeExists ? countLines(beforeContent) : 0;
      const afterLines = afterExists ? countLines(afterContent) : 0;
      return {
        filePath: trackingPath,
        hunks: [],
        isNewFile: !beforeExists && afterExists,
        isDeleted: beforeExists && !afterExists,
        linesAdded: Math.max(0, afterLines - beforeLines),
        linesRemoved: Math.max(0, beforeLines - afterLines),
        oversized: true,
        isBinary: false,
      };
    }

    // 【補足】diff ライブラリの structuredPatch(旧名, 新名, 旧内容, 新内容, 旧ヘッダー, 新ヘッダー, { context: 3 })。
    // context: 3 は各ハンクの前後に 3 行の変更なし行を含める（`git diff` の既定と同じ）。
    // 各ハンクの lines は '+'（追加）/'-'（削除）/' '（文脈）で始まる文字列の配列。
    const patch = structuredPatch(
      trackingPath,
      trackingPath,
      beforeContent,
      afterContent,
      '',
      '',
      { context: 3 },
    );

    let linesAdded = 0;
    let linesRemoved = 0;
    for (const h of patch.hunks) {
      for (const line of h.lines) {
        if (line.startsWith('+')) linesAdded++;
        else if (line.startsWith('-')) linesRemoved++;
      }
    }

    if (patch.hunks.length === 0 && linesAdded === 0 && linesRemoved === 0) {
      return null;
    }

    return {
      filePath: trackingPath,
      hunks: patch.hunks,
      isNewFile: !beforeExists && afterExists,
      isDeleted: beforeExists && !afterExists,
      linesAdded,
      linesRemoved,
      oversized: false,
      isBinary: false,
    };
  }

  private findSnapshot(promptId: string): FileHistorySnapshot | undefined {
    return this.state.snapshots[this.findSnapshotIndex(promptId)];
  }

  /** Same matching rule as `findSnapshot` (last occurrence wins) but
   *  returns the slot index so callers that need the neighbour snapshot
   *  (e.g. `getTurnDiff`) don't have to re-scan. Returns -1 on miss.
   *  （`findSnapshot` と同じ一致規則（最後に出現したものを優先）だが、配列上の位置を返すので、隣のスナップショットを
   *  必要とする呼び出し側（例: `getTurnDiff`）が再走査しなくて済む。見つからなければ -1 を返す。） */
  private findSnapshotIndex(promptId: string): number {
    for (let i = this.state.snapshots.length - 1; i >= 0; i--) {
      if (this.state.snapshots[i]!.promptId === promptId) {
        return i;
      }
    }
    return -1;
  }

  // 【補足】スナップショットを作業ツリーに適用する（rewind の本体）。追跡中の各ファイルについて:
  // - failed → 復元せず filesFailed へ。
  // - エントリ無し → 版 1 のバックアップ（最初に追跡した時点の状態）を使う。それも無ければ filesFailed。
  // - backupFileName が null → スナップショット時点で存在しなかったので削除する。
  // - 現在の内容がバックアップと異なれば restoreBackup() で復元する。
  // ファイルは 1 つずつ順に処理する（並列にしない）。
  private async applySnapshot(
    targetSnapshot: FileHistorySnapshot,
  ): Promise<RewindResult> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot restore.');
    const filesChanged: string[] = [];
    const filesFailed: string[] = [];
    for (const trackingPath of this.state.trackedFiles) {
      try {
        const filePath = this.maybeExpandFilePath(trackingPath);
        const targetBackup = targetSnapshot.trackedFileBackups[trackingPath];

        // makeSnapshot couldn't capture this file at the target turn.
        // Surface it as failed instead of restoring the carried-over
        // (older) backup as if it were the captured state.
        // makeSnapshot は対象ターンでこのファイルを取得できなかった。引き継がれた（古い）バックアップを
        // 取得した状態であるかのように復元するのではなく、失敗として表面化させる。
        if (targetBackup?.failed) {
          filesFailed.push(filePath);
          continue;
        }

        const backupFileName: BackupFileName | undefined = targetBackup
          ? targetBackup.backupFileName
          : this.getBackupFileNameFirstVersion(trackingPath);

        if (backupFileName === undefined) {
          debugLogger.error(
            'FileHistory: Error finding the backup file to apply',
          );
          filesFailed.push(filePath);
          continue;
        }

        if (backupFileName === null) {
          try {
            await unlink(filePath);
            debugLogger.debug(`FileHistory: Deleted ${filePath}`);
            filesChanged.push(filePath);
          } catch (e: unknown) {
            if (!isENOENT(e)) throw e;
          }
          continue;
        }

        if (
          await checkOriginFileChanged(filePath, backupFileName, this.sessionId)
        ) {
          const restored = await restoreBackup(
            filePath,
            backupFileName,
            this.sessionId,
          );
          if (restored) {
            debugLogger.debug(
              `FileHistory: Restored ${filePath} from ${backupFileName}`,
            );
            filesChanged.push(filePath);
          } else {
            filesFailed.push(filePath);
          }
        }
      } catch (error) {
        debugLogger.error(
          `FileHistory: Error restoring file ${trackingPath}: ${error}`,
        );
        filesFailed.push(this.maybeExpandFilePath(trackingPath));
      }
    }
    return { filesChanged, filesFailed };
  }

  // 【補足】そのファイルの版 1（初めて追跡したとき = 最初の編集前の状態）のバックアップ名を探す。
  private getBackupFileNameFirstVersion(
    trackingPath: string,
  ): BackupFileName | undefined {
    for (const snapshot of this.state.snapshots) {
      for (const backup of [
        snapshot.trackedFileBackups[trackingPath],
        snapshot.diffAfterBackups?.[trackingPath],
      ]) {
        if (backup !== undefined && backup.version === 1)
          return backup.backupFileName;
      }
    }
    return undefined;
  }

  // 【補足】全スナップショットを通したそのファイルの最大版番号（次のバックアップは +1 になる）。
  private getMaxVersion(trackingPath: string): number {
    let maxVersion = 0;
    for (const snapshot of this.state.snapshots) {
      for (const existing of [
        snapshot.trackedFileBackups[trackingPath],
        snapshot.diffAfterBackups?.[trackingPath],
      ]) {
        if (existing && existing.version > maxVersion)
          maxVersion = existing.version;
      }
    }
    return maxVersion;
  }

  // Best-effort: delete on-disk backup files referenced only by `removedSnapshots`
  // and not by any surviving snapshot. Backup files are content-deduplicated
  // across snapshots (see makeSnapshot's reuse of latestBackup), so we must
  // skip any name still in the live set.
  // ベストエフォート: `removedSnapshots` からのみ参照され、残っているどのスナップショットからも参照されていない
  // ディスク上のバックアップファイルを削除する。バックアップファイルはスナップショット間で内容による重複排除がされている
  // （makeSnapshot での latestBackup の再利用を参照）ので、まだ生きている集合に含まれる名前はスキップしなければならない。
  private async cleanupOrphanedBackups(
    removedSnapshots: FileHistorySnapshot[],
  ): Promise<void> {
    if (this.retainedStorage)
      throw new Error('Retained history cannot delete backups.');
    const liveBackups = new Set<string>();
    for (const s of this.state.snapshots) {
      for (const b of [
        ...Object.values(s.trackedFileBackups),
        ...Object.values(s.diffAfterBackups ?? {}),
      ]) {
        if (b.backupFileName !== null) liveBackups.add(b.backupFileName);
      }
    }

    const toDelete = new Set<string>();
    for (const s of removedSnapshots) {
      for (const b of [
        ...Object.values(s.trackedFileBackups),
        ...Object.values(s.diffAfterBackups ?? {}),
      ]) {
        if (b.backupFileName !== null && !liveBackups.has(b.backupFileName)) {
          toDelete.add(b.backupFileName);
        }
      }
    }

    await Promise.all(
      Array.from(toDelete, async (name) => {
        try {
          await unlink(resolveBackupPath(name, this.sessionId));
        } catch (e: unknown) {
          if (!isENOENT(e)) {
            debugLogger.error(`FileHistory: cleanup failed for ${name}: ${e}`);
          }
        }
      }),
    );
  }

  // 【補足】複数の非同期処理の完了を待つ。ローカル経路では Promise.all（最初の失敗で即 reject）。
  // retainedStorage 経路では Promise.allSettled で全件の完了を待ってから、失敗があれば AggregateError（複数例外の束）で
  // まとめて投げる — 途中で失敗しても他の処理が開いたハンドル等が完了・後始末されるまで待つため【推測】。
  private async joinOperations<T>(operations: Array<Promise<T>>): Promise<T[]> {
    if (!this.retainedStorage) return Promise.all(operations);
    const results = await Promise.allSettled(operations);
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length)
      throw new AggregateError(errors, 'Retained history operation failed.');
    return results.map((result) => {
      if (result.status !== 'fulfilled')
        throw new Error('Retained operation did not complete.');
      return result.value;
    });
  }

  // 【補足】cwd 配下の絶対パスを cwd 相対の「追跡パス」に変換する（cwd 外ならそのまま絶対パス）。
  // 記録を相対パスで持つことで、表示が短くなり git diff の表記とも揃う。
  private maybeShortenFilePath(filePath: string): string {
    if (!isAbsolute(filePath)) return filePath;
    if (filePath.startsWith(this.cwd + sep) || filePath === this.cwd) {
      return relative(this.cwd, filePath);
    }
    return filePath;
  }

  // 【補足】追跡パスを実際の I/O 用の絶対パスに戻す（maybeShortenFilePath の逆変換）。
  private maybeExpandFilePath(filePath: string): string {
    if (isAbsolute(filePath)) return filePath;
    return join(this.cwd, filePath);
  }
}
