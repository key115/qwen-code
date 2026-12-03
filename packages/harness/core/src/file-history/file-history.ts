/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ファイル履歴（チェックポイント）機能。AI エージェントがツールでファイルを編集する前に
// ファイルの中身をバックアップしておき、後から「このメッセージ時点の状態」に巻き戻せる（rewind）ようにする。
// 仕組みの概要:
//   1. ユーザーのプロンプトごとに makeSnapshot(messageId) でスナップショット（各ファイルのバックアップ参照の一覧）を作る
//   2. 編集系ツール（tools/edit.ts, tools/write-file.ts, tools/notebook-edit.ts）が編集直前に trackEdit() を呼び、
//      まだ追跡していないファイルの元の内容をバックアップする
//   3. rewindDetailed(messageId) でバックアップからファイルを復元する。getDiffStats() は巻き戻した場合の差分量を返す
// バックアップ本体は <設定ディレクトリ>/file-history/<sessionId>/<uuid>@v<version> に保存され、
// スナップショットのメタデータは recordSnapshot コールバック経由でセッションの transcript（JSONL）に永続化される。
// 呼び出し元の例: packages/cli/src/acp-integration/session/Session.ts（makeSnapshot）、packages/cli/src/serve/managed-runtime-file-history.ts。

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import { randomUUID } from 'node:crypto';
import { diffLines } from 'diff';
import { constants, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】バックアップファイル名。null は「その時点でファイルが存在しなかった」ことを表す（巻き戻し時はファイルを削除する）。
type BackupFileName = string | null;

// 【補足】1 ファイル分のバックアップ情報。version はそのファイルのバックアップの通し番号（1 が最初の元の状態）。
export interface FileHistoryBackup {
  backupFileName: BackupFileName;
  /** Capture failed; backupFileName is an unpublished backup id, never null. （取得失敗。backupFileName は公開されなかったバックアップ ID で、null にはならない） */
  captureFailed?: true;
  version: number;
  backupTime: Date;
}

// 【補足】あるメッセージ（messageId）時点のスナップショット。trackedFileBackups は「追跡パス → バックアップ」の対応表。
export interface FileHistorySnapshot {
  messageId: string;
  trackedFileBackups: Record<string, FileHistoryBackup>;
  timestamp: Date;
  /** 产生快照时的运行 checkout；旧 JSONL 不含该字段。 （スナップショット作成時に実行していた checkout（作業ディレクトリ）。古い JSONL にはこのフィールドがない） */
  cwd?: string;
}

// 【補足】マネージャーが保持するメモリ上の状態。trackedFiles は一度でも編集されたファイルの追跡パス集合（cwd 内なら相対パス）。
export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
  snapshotSequence: number;
}

// 【補足】巻き戻した場合の差分統計（変更ファイル、追加行数、削除行数、計算に失敗したファイル）。
export interface FileHistoryDiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  failedFiles?: FileHistoryRewindResult['failedFiles'];
}

export interface FileHistoryRewindResult {
  filesChanged: string[];
  failedFiles: Array<{ path: string; error: string }>;
}

// 【補足】transcript に記録する 1 件分。isSnapshotUpdate=true は既に記録済みのスナップショットの更新を意味する。
export interface FileHistorySnapshotRecord {
  messageId: string;
  snapshot: FileHistorySnapshot;
  isSnapshotUpdate: boolean;
}

/** Existing callers can surface partial restoration without a new wire result type. （既存の呼び出し元が、新しい通信用結果型を追加せずに「一部だけ復元できた」ことを表示できるようにする） */
export function formatFileHistoryRewindFailure(
  result: FileHistoryRewindResult,
): string | undefined {
  if (!result.failedFiles.length) return undefined;
  return `File rewind incomplete: ${result.filesChanged.length} file(s) restored; ${result.failedFiles.length} file(s) could not be restored: ${result.failedFiles.map((file) => file.path).join(', ')}.`;
}

// 【補足】FileHistoryManager のコンストラクタ引数。enabled=false なら全操作が何もしない。checkpointRoot 省略時は resolveFileCheckpointRoot() の既定値。
interface FileHistoryManagerOptions {
  cwd: string;
  sessionId: string;
  enabled?: boolean;
  /** Worktree 会话不兼容未记录 checkout 的旧快照，避免相对路径映射到错误目录。 （Worktree セッションでは checkout 未記録の古いスナップショットを受け付けない。相対パスが誤ったディレクトリに対応付くのを防ぐため） */
  acceptLegacySnapshots?: boolean;
  checkpointRoot?: string;
  recordSnapshot?: (entry: FileHistorySnapshotRecord) => Promise<void> | void;
}

// 【補足】メモリに保持するスナップショットの上限。超えたら古いものから捨てる（makeSnapshot 参照）。
const MAX_SNAPSHOTS = 100;

/**
 * Private hand-off from the daemon process to a materialized Worker. This is
 * intentionally not a Host/SDK option: the daemon owns the persistent root.
 *
 * 日本語
 * daemon プロセスから実体化された Worker へ渡す内部専用の環境変数名。
 * Host/SDK のオプションにしていないのは意図的で、永続化ルートの所有者は daemon だから。
 */
export const ENV_DAEMON_FILE_CHECKPOINT_ROOT = `${BRAND_FIXED_ENV_PREFIX}INTERNAL_DAEMON_FILE_CHECKPOINT_ROOT`;

// 【補足】既定のチェックポイント保存先（グローバル設定ディレクトリ/file-history）を返す。
export function getFileCheckpointRoot(
  configDir = Storage.getGlobalConfigDir(),
): string {
  return path.join(configDir, 'file-history');
}

/** 当前进程的 checkpoint 根；daemon 可通过私有 env 覆盖给 Worker。 （現在のプロセスのチェックポイントルート。daemon は内部用の環境変数で Worker 向けに上書きできる） */
// 【補足】優先順位: 引数 → 環境変数 ENV_DAEMON_FILE_CHECKPOINT_ROOT → getFileCheckpointRoot()。
export function resolveFileCheckpointRoot(
  checkpointRoot?: string,
): string {
  const configured =
    checkpointRoot ?? process.env[ENV_DAEMON_FILE_CHECKPOINT_ROOT];
  return path.resolve(
    configured?.trim() ? configured : getFileCheckpointRoot(),
  );
}

// 【補足】セッション 1 つ分のバックアップディレクトリを丸ごと削除する。
// sessionId に "../" などを入れてルート外を消す（パストラバーサル）のを防ぐため、
// 解決後のパスの親がルート直下であることを確認してから rm する。
export async function deleteFileCheckpointSession(
  checkpointRoot: string,
  sessionId: string,
): Promise<void> {
  const root = path.resolve(checkpointRoot);
  const target = path.resolve(root, sessionId);
  if (!sessionId || path.dirname(target) !== root) {
    throw new Error(`Invalid file checkpoint Session id: ${sessionId}`);
  }
  await rm(target, { recursive: true, force: true });
}

/**
 * Copy every backup blob referenced by `snapshots` from the source session's
 * checkpoint directory into the target session's directory. Fork creation calls
 * this up front so resuming the new session never has to write or copy again.
 *
 * 日本語
 * snapshots が参照するすべてのバックアップ本体（blob）を、元セッションのチェックポイントディレクトリから
 * 対象セッションのディレクトリへコピーする。フォーク作成時に先にこれを呼ぶので、
 * 新セッションを再開するときに書き込みやコピーをやり直す必要がない。
 * 【補足】まずハードリンク（link）を試し、失敗したら通常コピーにフォールバックする（ディスク容量と速度の節約）。
 * strict=true の場合は対象ディレクトリを作り直し、1 件でも失敗したら全体を削除して AggregateError を投げる。
 */
export async function copyFileHistoryBackupFiles(options: {
  checkpointRoot: string;
  sourceSessionId: string;
  targetSessionId: string;
  snapshots: readonly FileHistorySnapshot[];
  strict?: boolean;
}): Promise<void> {
  const root = path.resolve(options.checkpointRoot);
  const targetDir = path.join(root, options.targetSessionId);
  const strict = options.strict === true;
  if (strict) {
    await rm(targetDir, { recursive: true, force: true });
  }
  await mkdir(targetDir, { recursive: true });

  const backupFileNames = new Set<string>();
  for (const snapshot of options.snapshots) {
    for (const backup of Object.values(snapshot.trackedFileBackups)) {
      // captureFailed 的 id 从未发布成 blob；跳过，避免把已知失败当成缺失。
      // （訳）captureFailed の ID は blob として公開されていないのでスキップする。既知の失敗を「欠落」と誤認しないため。
      if (!backup.captureFailed && backup.backupFileName) {
        backupFileNames.add(backup.backupFileName);
      }
    }
  }

  const copyFailures: Array<{ backupFileName: string; error: unknown }> = [];
  await Promise.all(
    Array.from(backupFileNames, async (backupFileName) => {
      const sourcePath = path.join(
        root,
        options.sourceSessionId,
        backupFileName,
      );
      const targetPath = path.join(targetDir, backupFileName);
      try {
        await link(sourcePath, targetPath);
      } catch (error) {
        // 【補足】EEXIST（既に存在）は以前のコピー済みとみなして成功扱い。それ以外（別ファイルシステム等でリンク不可）は copyFile で再試行。
        if (isErrno(error, 'EEXIST')) {
          return;
        }
        try {
          await copyFile(sourcePath, targetPath);
        } catch (copyError) {
          if (isErrno(copyError, 'EEXIST')) {
            return;
          }
          copyFailures.push({ backupFileName, error: copyError });
          runLogger.warn(
            `FileHistory: 迁移备份失败 (${backupFileName})`,
            copyError,
          );
        }
      }
    }),
  );

  if (copyFailures.length > 0) {
    runLogger.warn(
      `FileHistory: session ${options.sourceSessionId} -> ${options.targetSessionId} 迁移完成，但有 ${copyFailures.length} 个备份文件未迁移。`,
    );
    if (strict) {
      await rm(targetDir, { recursive: true, force: true });
      throw new AggregateError(
        copyFailures.map(({ error }) => error),
        `FileHistory: failed to copy ${copyFailures.length} checkpoint backup file(s) for fork ${options.targetSessionId}.`,
      );
    }
  }
}

// 【補足】1 セッション分のファイル履歴を管理するクラス。state（スナップショット一覧と追跡ファイル集合）は
// 基本的に新しいオブジェクトに差し替える形（イミュータブル更新）で更新される。これは await 中に state が
// 差し替わった（reset/rebase された）ことを参照比較で検出できるようにするため。
export class FileHistoryManager {
  private cwd: string;
  private readonly checkpointRoot: string;
  private sessionId: string;
  private readonly enabled: boolean;
  private readonly acceptLegacySnapshots: boolean;
  private recordSnapshot?: (
    entry: FileHistorySnapshotRecord,
  ) => Promise<void> | void;
  private state: FileHistoryState = {
    snapshots: [],
    trackedFiles: new Set<string>(),
    snapshotSequence: 0,
  };
  // 【補足】transcript へ記録済みの messageId。trackEdit() で「新規記録」か「更新」かを判定するのに使う。
  private persistedSnapshotMessageIds = new Set<string>();

  constructor(options: FileHistoryManagerOptions) {
    this.cwd = path.resolve(options.cwd);
    this.checkpointRoot = resolveFileCheckpointRoot(options.checkpointRoot);
    this.sessionId = options.sessionId;
    this.enabled = options.enabled ?? true;
    this.acceptLegacySnapshots = options.acceptLegacySnapshots ?? true;
    this.recordSnapshot = options.recordSnapshot;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  setRecorder(
    recordSnapshot:
      | ((entry: FileHistorySnapshotRecord) => Promise<void> | void)
      | undefined,
  ): void {
    this.recordSnapshot = recordSnapshot;
  }

  getState(): Readonly<FileHistoryState> {
    return this.state;
  }

  getSnapshots(): FileHistorySnapshot[] {
    return [...this.state.snapshots];
  }

  reset(): void {
    this.state = {
      snapshots: [],
      trackedFiles: new Set<string>(),
      snapshotSequence: 0,
    };
    this.persistedSnapshotMessageIds.clear();
  }

  /** 切换运行 checkout 时不允许复用旧 checkout 的相对路径快照。 （実行中の checkout を切り替えたとき、旧 checkout の相対パスによるスナップショットを再利用させない） */
  // 【補足】Worktree への Enter/Exit 等で作業ディレクトリが変わったときに呼ばれる【推測】。状態を全リセットし、直前のメッセージ ID だけ引き継ぐ。
  rebaseCwd(cwd: string): void {
    const nextCwd = path.resolve(cwd);
    if (nextCwd === this.cwd) {
      return;
    }
    const messageId = this.state.snapshots.at(-1)?.messageId;
    this.cwd = nextCwd;
    this.reset();
    if (messageId) {
      // Enter/Exit 可以发生在同一轮工具调用中；保留消息锚点，首次编辑时
      // 为新 checkout 创建备份，不继承旧 checkout 的任何文件或备份。
      // （訳）Enter/Exit は同じツール呼び出しラウンドの中で起こりうる。メッセージのアンカーは残しておき、
      // 新しい checkout で最初に編集したときにバックアップを作る。旧 checkout のファイルやバックアップは一切引き継がない。
      this.state.snapshots.push({
        messageId,
        cwd: nextCwd,
        timestamp: new Date(),
        trackedFileBackups: {},
      });
      this.state.snapshotSequence = 1;
    }
  }

  // 【補足】transcript から読み込んだスナップショット一覧でメモリ上の状態を復元する（セッション再開時）。
  // JSON から戻した値は Date が文字列になっているので new Date() で戻し、追跡パスを正規化し、
  // cwd が合わないスナップショット（isSnapshotCompatible）は捨てる。
  restoreStateFromSnapshots(snapshots: readonly FileHistorySnapshot[]): void {
    if (!this.enabled) {
      this.reset();
      return;
    }

    const normalizedSnapshots: FileHistorySnapshot[] = [];
    const trackedFiles = new Set<string>();
    for (const snapshot of snapshots) {
      if (!this.isSnapshotCompatible(snapshot)) {
        continue;
      }
      const snapshotCwd = snapshot.cwd ? path.resolve(snapshot.cwd) : undefined;
      const trackedFileBackups: Record<string, FileHistoryBackup> = {};
      for (const [filePath, backup] of Object.entries(
        snapshot.trackedFileBackups,
      )) {
        const trackingPath = this.normalizeTrackingPath(filePath);
        trackedFiles.add(trackingPath);
        trackedFileBackups[trackingPath] = {
          ...backup,
          backupTime: new Date(backup.backupTime),
        };
      }
      normalizedSnapshots.push({
        ...snapshot,
        ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
        timestamp: new Date(snapshot.timestamp),
        trackedFileBackups,
      });
    }

    this.state = {
      snapshots: normalizedSnapshots,
      trackedFiles,
      snapshotSequence: normalizedSnapshots.length,
    };
    this.persistedSnapshotMessageIds = new Set(
      normalizedSnapshots.map((snapshot) => snapshot.messageId),
    );
  }

  // 【補足】別セッション（再開元・フォーク元）のスナップショットからこのセッションの状態を再構築する。
  //   1. 互換性のあるスナップショットだけを選ぶ
  //   2. 元セッションと ID が違えば、バックアップ本体をこのセッションのディレクトリにコピー
  //   3. メモリ上の状態を復元
  //   4. persistToTranscript=true なら新セッションの transcript にもスナップショットを記録し直す
  async rehydrateFromResume(options: {
    sourceSessionId: string;
    snapshots: readonly FileHistorySnapshot[];
    persistToTranscript?: boolean;
    /** Fork creation already copied every blob; resume only restores memory. （フォーク作成時に blob はすべてコピー済みなので、再開時はメモリ上の状態だけ復元する） */
    copyBackupFiles?: boolean;
    strictBackupCopy?: boolean;
  }): Promise<void> {
    if (!this.enabled) {
      this.reset();
      return;
    }

    const {
      sourceSessionId,
      snapshots,
      persistToTranscript = false,
      copyBackupFiles = true,
      strictBackupCopy = false,
    } = options;
    const compatibleSnapshots = snapshots.filter((snapshot) =>
      this.isSnapshotCompatible(snapshot),
    );
    if (copyBackupFiles && sourceSessionId !== this.sessionId) {
      await copyFileHistoryBackupFiles({
        checkpointRoot: this.checkpointRoot,
        sourceSessionId,
        targetSessionId: this.sessionId,
        snapshots: compatibleSnapshots,
        strict: strictBackupCopy,
      });
    }

    this.restoreStateFromSnapshots(compatibleSnapshots);

    if (!persistToTranscript || !this.recordSnapshot) {
      return;
    }

    for (const snapshot of this.state.snapshots) {
      await this.recordSnapshot({
        messageId: snapshot.messageId,
        snapshot,
        isSnapshotUpdate: false,
      });
      this.persistedSnapshotMessageIds.add(snapshot.messageId);
    }
  }

  // 【補足】新しいメッセージ（ユーザーのプロンプト）の開始時に呼ばれ、追跡中の全ファイルの現在の状態を記録する。
  // 各追跡ファイルについて:
  //   - ファイルが無い → backupFileName: null（巻き戻し時は削除）
  //   - 前回バックアップから内容が変わっていない → 前回のバックアップをそのまま再利用（ディスク節約）
  //   - 変わっている → 新しいバージョンのバックアップを作成
  //   - 例外 → captureFailed のバックアップ（復元不可だが編集は続けられる）
  // ファイルごとの処理は Promise.all で並列に行う。
  async makeSnapshot(messageId: string): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const captured = this.state;
    const trackedFileBackups: Record<string, FileHistoryBackup> = {};
    const mostRecentSnapshot = captured.snapshots.at(-1);

    if (mostRecentSnapshot) {
      await Promise.all(
        Array.from(captured.trackedFiles, async (trackingPath) => {
          const filePath = this.toAbsolutePath(trackingPath);
          const latestBackup =
            mostRecentSnapshot.trackedFileBackups[trackingPath];
          const nextVersion = latestBackup ? latestBackup.version + 1 : 1;
          try {
            const fileStats = await this.tryStat(filePath);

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
              !latestBackup.captureFailed &&
              typeof latestBackup.backupFileName === 'string' &&
              !(await this.checkOriginFileChanged(
                filePath,
                latestBackup.backupFileName,
                fileStats,
              ))
            ) {
              trackedFileBackups[trackingPath] = latestBackup;
              return;
            }

            trackedFileBackups[trackingPath] = await this.createBackup(
              filePath,
              nextVersion,
            );
          } catch (error) {
            trackedFileBackups[trackingPath] = this.unavailableBackup(
              filePath,
              nextVersion,
              error,
            );
          }
        }),
      );
    }

    // 【補足】await 中に trackEdit() 等で追跡ファイルが増えていた場合、そのファイルは上のループで処理されていないので、
    // 最新スナップショットのバックアップを引き継いで欠けを埋める。
    const lastSnapshot = this.state.snapshots.at(-1);
    if (lastSnapshot) {
      for (const trackingPath of this.state.trackedFiles) {
        if (trackedFileBackups[trackingPath]) {
          continue;
        }
        const inherited = lastSnapshot.trackedFileBackups[trackingPath];
        if (inherited) {
          trackedFileBackups[trackingPath] = inherited;
        }
      }
    }

    const newSnapshot: FileHistorySnapshot = {
      messageId,
      trackedFileBackups,
      timestamp: new Date(),
      cwd: this.cwd,
    };
    const snapshots = [...this.state.snapshots, newSnapshot];
    this.state = {
      ...this.state,
      snapshots:
        snapshots.length > MAX_SNAPSHOTS
          ? snapshots.slice(-MAX_SNAPSHOTS)
          : snapshots,
      snapshotSequence: this.state.snapshotSequence + 1,
    };

    // 【補足】バックアップが 1 件も無い（まだ何も編集していない）スナップショットは transcript に記録しない。
    if (Object.keys(newSnapshot.trackedFileBackups).length > 0) {
      await this.persistSnapshot(newSnapshot, false);
    }
  }

  // 【補足】編集系ツールがファイルを書き換える直前に呼ぶ。最新スナップショットにまだこのファイルが無ければ、
  // 編集前の内容を version 1 としてバックアップし、スナップショットと追跡集合に追加する。
  // これが無いと「AI が初めて触ったファイル」を元に戻せない。
  // 呼び出し元: packages/harness/core/src/tools/edit.ts, write-file.ts, notebook-edit.ts。
  async trackEdit(filePath: string, messageId: string): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const absoluteFilePath = path.resolve(filePath);
    const trackingPath = this.toTrackingPath(absoluteFilePath);
    const mostRecent = this.state.snapshots.at(-1);

    if (!mostRecent || mostRecent.messageId !== messageId) {
      return;
    }

    if (mostRecent.trackedFileBackups[trackingPath]) {
      return;
    }

    const backup = await this.createBackup(absoluteFilePath, 1);
    const freshMostRecent = this.state.snapshots.at(-1);
    if (
      !freshMostRecent ||
      freshMostRecent.messageId !== messageId ||
      // rebase/reset 后即使 messageId 相同，旧异步备份也不能写入新快照。
      // （訳）rebase/reset の後は、messageId が同じでも古い非同期バックアップを新しいスナップショットに書き込んではならない。
      // 【補足】timestamp は Date オブジェクトなので !== は参照比較。スナップショットが作り直されたら別オブジェクトになるため検出できる。
      freshMostRecent.timestamp !== mostRecent.timestamp ||
      freshMostRecent.trackedFileBackups[trackingPath]
    ) {
      return;
    }

    const updatedSnapshot: FileHistorySnapshot = {
      ...freshMostRecent,
      cwd: this.cwd,
      trackedFileBackups: {
        ...freshMostRecent.trackedFileBackups,
        [trackingPath]: backup,
      },
    };
    const nextSnapshots = [...this.state.snapshots];
    nextSnapshots[nextSnapshots.length - 1] = updatedSnapshot;
    const nextTrackedFiles = new Set(this.state.trackedFiles);
    nextTrackedFiles.add(trackingPath);
    this.state = {
      ...this.state,
      snapshots: nextSnapshots,
      trackedFiles: nextTrackedFiles,
    };

    await this.persistSnapshot(
      updatedSnapshot,
      this.persistedSnapshotMessageIds.has(messageId),
    );
  }

  // 【補足】rewindDetailed() の簡易版。復元したファイルの一覧だけを返す。
  async rewind(messageId: string): Promise<string[]> {
    return (await this.rewindDetailed(messageId)).filesChanged;
  }

  // 【補足】指定メッセージ時点のスナップショットへファイルを巻き戻す。追跡中の各ファイルについて:
  //   1. 対象スナップショットにバックアップが無ければ、そのファイルの最初のバックアップ（version 1 = AI が触る前の状態）を使う
  //   2. バックアップが null → その時点では存在しなかったのでファイルを削除
  //   3. バックアップ本体が存在し、現在の内容と異なれば復元
  // ファイル単位の失敗は集めて failedFiles として返し、他のファイルの復元は続ける。
  async rewindDetailed(messageId: string): Promise<FileHistoryRewindResult> {
    if (!this.enabled) {
      return { filesChanged: [], failedFiles: [] };
    }

    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      throw new Error(`未找到 messageId=${messageId} 对应的文件快照。`);
    }

    const filesChanged: string[] = [];
    const rewindFailures: Array<{ filePath: string; error: unknown }> = [];
    for (const trackingPath of this.state.trackedFiles) {
      const filePath = this.toAbsolutePath(trackingPath);
      try {
        const targetBackup =
          targetSnapshot.trackedFileBackups[trackingPath] ??
          this.getFirstBackup(trackingPath, this.state);
        const backupFileName = targetBackup?.backupFileName;

        if (backupFileName === undefined || targetBackup?.captureFailed) {
          throw new Error('No usable backup was captured for this checkpoint.');
        }

        if (backupFileName === null) {
          try {
            await unlink(filePath);
            filesChanged.push(filePath);
          } catch (error) {
            if (!isErrno(error, 'ENOENT')) {
              throw error;
            }
          }
          continue;
        }

        // A missing source and missing backup are not proof of a valid restore.
        // （訳）元ファイルもバックアップも無いことは、正しく復元できた証拠にはならない。
        if (!(await this.tryStat(this.resolveBackupPath(backupFileName)))) {
          throw new Error('The checkpoint backup is missing.');
        }
        if (await this.checkOriginFileChanged(filePath, backupFileName)) {
          await this.restoreBackup(filePath, backupFileName);
          filesChanged.push(filePath);
        }
      } catch (error) {
        rewindFailures.push({ filePath, error });
        runLogger.warn(`FileHistory: 回退文件失败 (${filePath})`, error);
      }
    }

    if (rewindFailures.length > 0) {
      runLogger.warn(
        `FileHistory: messageId=${messageId} 回退完成，但有 ${rewindFailures.length} 个文件恢复失败。`,
      );
    }

    return {
      filesChanged,
      failedFiles: rewindFailures.map(({ filePath, error }) => ({
        path: filePath,
        error: error instanceof Error ? error.message : String(error),
      })),
    };
  }

  // 【補足】指定メッセージのスナップショットが存在するか（UI で巻き戻しを選べるかの判定に使う）。
  canRewind(messageId: string): boolean {
    return this.state.snapshots.some(
      (snapshot) => snapshot.messageId === messageId,
    );
  }

  // 【補足】指定スナップショット以降に、追跡ファイルのいずれかが変更されたか。1 つでも変わっていれば即 true を返す。
  async hasAnyChanges(messageId: string): Promise<boolean> {
    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      return false;
    }

    for (const trackingPath of this.state.trackedFiles) {
      const filePath = this.toAbsolutePath(trackingPath);
      const targetBackup =
        targetSnapshot.trackedFileBackups[trackingPath] ??
        this.getFirstBackup(trackingPath, this.state);
      const backupFileName = targetBackup?.backupFileName;

      if (backupFileName === undefined || targetBackup?.captureFailed) {
        return true; // Keep the checkpoint visible so its failure can be explained. （チェックポイントを表示し続け、失敗理由を説明できるようにする）
      }
      if (backupFileName === null) {
        if (await pathExists(filePath)) {
          return true;
        }
        continue;
      }
      if (await this.checkOriginFileChanged(filePath, backupFileName)) {
        return true;
      }
    }

    return false;
  }

  // 【補足】指定スナップショットへ巻き戻した場合の差分統計を計算する（UI のプレビュー表示用）。
  // diffLines(現在, バックアップ) で比較するので、insertions は「巻き戻すと追加される行」、deletions は「巻き戻すと消える行」になる。
  async getDiffStats(
    messageId: string,
  ): Promise<FileHistoryDiffStats | undefined> {
    const targetSnapshot = this.state.snapshots.findLast(
      (snapshot) => snapshot.messageId === messageId,
    );
    if (!targetSnapshot) {
      return undefined;
    }

    const filesChanged: string[] = [];
    const failedFiles: FileHistoryRewindResult['failedFiles'] = [];
    let insertions = 0;
    let deletions = 0;

    for (const trackingPath of this.state.trackedFiles) {
      const filePath = this.toAbsolutePath(trackingPath);
      const targetBackup =
        targetSnapshot.trackedFileBackups[trackingPath] ??
        this.getFirstBackup(trackingPath, this.state);
      const backupFileName = targetBackup?.backupFileName;

      let stats: FileHistoryDiffStats;
      try {
        if (backupFileName === undefined || targetBackup?.captureFailed) {
          throw new Error('No usable backup was captured for this checkpoint.');
        }
        stats = await this.computeDiffStatsForFile(
          filePath,
          backupFileName === null ? undefined : backupFileName,
        );
      } catch (error) {
        failedFiles.push({
          path: filePath,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (
        (stats.insertions > 0 || stats.deletions > 0) &&
        !filesChanged.includes(filePath)
      ) {
        filesChanged.push(filePath);
      } else if (backupFileName === null && (await pathExists(filePath))) {
        filesChanged.push(filePath);
      }

      insertions += stats.insertions;
      deletions += stats.deletions;
    }

    return {
      filesChanged,
      insertions,
      deletions,
      ...(failedFiles.length ? { failedFiles } : {}),
    };
  }

  // 【補足】元ファイルがバックアップと異なるかを判定する。高速化のため段階的にチェックする:
  //   1. どちらかが存在しない → 変更あり
  //   2. パーミッション（mode）かサイズが違う → 変更あり
  //   3. 元ファイルの更新時刻がバックアップより古い → 変更なし（バックアップ後に触られていない）
  //   4. それ以外は中身をバイト比較（Buffer.equals）
  async checkOriginFileChanged(
    originalFile: string,
    backupFileName: string,
    originalStatsHint?: Stats,
  ): Promise<boolean> {
    const backupPath = this.resolveBackupPath(backupFileName);

    let originalStats: Stats | null = originalStatsHint ?? null;
    if (!originalStats) {
      originalStats = await this.tryStat(originalFile);
    }
    const backupStats = await this.tryStat(backupPath);

    if (originalStats === null || backupStats === null) {
      return true;
    }
    if (
      originalStats.mode !== backupStats.mode ||
      originalStats.size !== backupStats.size
    ) {
      return true;
    }
    if (originalStats.mtimeMs < backupStats.mtimeMs) {
      return false;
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

  // 【補足】recordSnapshot コールバックで transcript にスナップショットを書く。失敗してもプロセス内では使えるので警告ログだけ出す。
  private async persistSnapshot(
    snapshot: FileHistorySnapshot,
    isSnapshotUpdate: boolean,
  ): Promise<void> {
    if (!this.recordSnapshot) {
      return;
    }
    try {
      await this.recordSnapshot({
        messageId: snapshot.messageId,
        snapshot,
        isSnapshotUpdate,
      });
      this.persistedSnapshotMessageIds.add(snapshot.messageId);
    } catch (error) {
      runLogger.warn(
        'FileHistory: Failed to persist checkpoint; it is only available in this process.',
        error,
      );
    }
  }


  // 【補足】バックアップ取得に失敗したときの記録を作る。captureFailed=true を付け、巻き戻し時に「復元不可」として扱わせる。
  private unavailableBackup(
    filePath: string,
    version: number,
    error: unknown,
    backupFileName = `${randomUUID()}@v${version}`,
  ): FileHistoryBackup {
    runLogger.warn(
      `FileHistory: Failed to capture ${filePath}; editing may continue, but this file cannot be restored to this checkpoint.`,
      error,
    );
    return {
      backupFileName,
      captureFailed: true,
      version,
      backupTime: new Date(),
    };
  }

  private async createBackup(
    filePath: string,
    version: number,
  ): Promise<FileHistoryBackup> {
    // checkout 切换或重启后版本号可能重用，备份标识必须独立，不能覆盖旧 JSONL 引用的内容。
    // （訳）checkout の切り替えや再起動の後はバージョン番号が再利用されうるので、バックアップの識別子は独立させ、古い JSONL が参照する内容を上書きしないようにする。
    const backupFileName = `${randomUUID()}@v${version}`;
    const backupPath = this.resolveBackupPath(backupFileName);

    // Publish only a complete backup. Older readers ignore captureFailed and
    // safely see a missing final file; they must never read a partial copy.
    //
    // 日本語
    // 完全なバックアップだけを公開する。古いリーダーは captureFailed を無視するが、最終ファイルが無いだけなら安全に扱える。
    // 書きかけのコピーを読ませることだけは絶対に避けなければならない。
    // 【補足】手順: 一時ファイル（.tmp）へ COPYFILE_EXCL（既存なら失敗）でコピー → パーミッションを合わせる → rename で本番名へ。
    // rename は同一ファイルシステム内でアトミックなので、他から見て「完全なファイルが突然現れる」形になる。
    // ディレクトリが無い（ENOENT）場合は作ってから再試行する。元ファイルが無ければ backupFileName: null を返す。
    const temporaryPath = `${backupPath}.tmp`;
    try {
      let sourceStats: Stats;
      try {
        sourceStats = await stat(filePath);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          return { backupFileName: null, version, backupTime: new Date() };
        }
        throw error;
      }
      try {
        await copyFile(filePath, temporaryPath, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
        await mkdir(path.dirname(temporaryPath), { recursive: true });
        await copyFile(filePath, temporaryPath, constants.COPYFILE_EXCL);
      }
      await chmod(temporaryPath, sourceStats.mode);
      await rename(temporaryPath, backupPath);
      return { backupFileName, version, backupTime: new Date() };
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch((cleanupError) => {
        runLogger.warn(
          'FileHistory: Failed to remove incomplete backup.',
          cleanupError,
        );
      });
      return this.unavailableBackup(filePath, version, error, backupFileName);
    }
  }

  // 【補足】バックアップから元のパスへファイルをコピーで戻し、パーミッションも復元する。親ディレクトリが消えていれば作り直す。
  private async restoreBackup(
    filePath: string,
    backupFileName: string,
  ): Promise<void> {
    const backupPath = this.resolveBackupPath(backupFileName);
    const backupStats = await stat(backupPath);

    try {
      await copyFile(backupPath, filePath);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw error;
      }
      await mkdir(path.dirname(filePath), { recursive: true });
      await copyFile(backupPath, filePath);
    }

    await chmod(filePath, backupStats.mode);
  }

  // 【補足】1 ファイル分の差分行数を計算する。backupFileName 未指定は「その時点では存在しなかった」ことを表し、空文字列と比較する。
  private async computeDiffStatsForFile(
    filePath: string,
    backupFileName?: string,
  ): Promise<FileHistoryDiffStats> {
    const [currentContent, backupContent] = await Promise.all([
      readFileOrNull(filePath),
      backupFileName
        ? readFileOrNull(this.resolveBackupPath(backupFileName))
        : Promise.resolve(null),
    ]);

    if (backupFileName && backupContent === null) {
      throw new Error('The checkpoint backup is missing.');
    }
    if (currentContent === null && backupContent === null) {
      return { filesChanged: [], insertions: 0, deletions: 0 };
    }

    const changes = diffLines(
      currentContent?.toString('utf8') ?? '',
      backupContent?.toString('utf8') ?? '',
    );
    let insertions = 0;
    let deletions = 0;
    for (const change of changes) {
      if (change.added) {
        insertions += change.count ?? 0;
      }
      if (change.removed) {
        deletions += change.count ?? 0;
      }
    }

    return {
      filesChanged: [filePath],
      insertions,
      deletions,
    };
  }

  private resolveBackupPath(
    backupFileName: string,
    sessionId = this.sessionId,
  ): string {
    return path.join(this.getSessionBackupDir(sessionId), backupFileName);
  }

  private getSessionBackupDir(sessionId = this.sessionId): string {
    return path.join(this.checkpointRoot, sessionId);
  }

  // 【補足】そのファイルの最初のバックアップ（version 1、つまり AI が初めて編集する直前の状態）を探す。
  private getFirstBackup(
    trackingPath: string,
    state: FileHistoryState,
  ): FileHistoryBackup | undefined {
    for (const snapshot of state.snapshots) {
      const backup = snapshot.trackedFileBackups[trackingPath];
      if (backup && backup.version === 1) {
        return backup;
      }
    }
    return undefined;
  }

  // 【補足】cwd 配下のファイルは cwd からの相対パス、それ以外は絶対パスを追跡キーにする。相対にしておくとフォーク等で場所が変わっても対応付けられる。
  private toTrackingPath(filePath: string): string {
    const absolutePath = path.resolve(filePath);
    if (
      absolutePath.startsWith(this.cwd + path.sep) ||
      absolutePath === this.cwd
    ) {
      return path.relative(this.cwd, absolutePath) || '.';
    }
    return absolutePath;
  }

  private normalizeTrackingPath(trackingPath: string): string {
    if (path.isAbsolute(trackingPath)) {
      return this.toTrackingPath(trackingPath);
    }
    return path.normalize(trackingPath) || '.';
  }

  // 【補足】スナップショットの cwd が現在の cwd と一致するか。cwd を持たない古いスナップショットは acceptLegacySnapshots の設定に従う。
  private isSnapshotCompatible(snapshot: FileHistorySnapshot): boolean {
    if (!snapshot.cwd) {
      return this.acceptLegacySnapshots;
    }
    return path.resolve(snapshot.cwd) === this.cwd;
  }

  private toAbsolutePath(trackingPath: string): string {
    return path.isAbsolute(trackingPath)
      ? trackingPath
      : path.resolve(this.cwd, trackingPath);
  }

  // 【補足】stat の結果を返す。ファイルが無い（ENOENT）ときだけ null にし、権限エラー等は投げ直す。
  private async tryStat(filePath: string): Promise<Stats | null> {
    try {
      return await stat(filePath);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return null;
      }
      throw error;
    }
  }
}

async function readFileOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return null;
    }
    throw error;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return false;
    }
    throw error;
  }
}

// 【補足】Node.js のファイル操作エラーかつ code が一致するかを調べる型ガード（戻り値型 `error is ...` により、true のとき error の型が絞り込まれる）。
function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
