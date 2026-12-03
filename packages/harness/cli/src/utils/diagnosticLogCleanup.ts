/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isNodeError, runLogger, sessionLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: core の DiagnosticLogger（sessionLogger/runLogger）が書き出す診断ログのうち、
// 30 日より古いものを削除する。deferredStartupTasks.ts の runStartupCleanup() から 1 日 1 回程度呼ばれる。
// ログの置き場所（logsRoot 配下）:
//  - runs/<runId>/        : CLI プロセス 1 回の実行（run）ごとのディレクトリ
//  - sessions/**/<runId>.jsonl|.log : セッションごとのログ断片（segment）
//  - latest               : 最新 run を指すシンボリックリンク
// runId は "2026-01-02T03-04-05-678Z-p1234" のような「開始時刻 + -p<PID>」形式。
// 現在の run・latest の run・まだ動いているプロセスの run は保護して削除しない。

// 【補足】保持期間 30 日（ミリ秒）。
const DIAGNOSTIC_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// 【補足】削除結果の集計。failed は deferredStartupTasks.ts でセンチネル更新可否の判定に使われる
// （1 件でも失敗があれば次回起動時に再実行される）。
export interface DiagnosticLogCleanupResult {
  disabled: boolean;
  scannedRuns: number;
  deletedRuns: number;
  scannedSegments: number;
  deletedSegments: number;
  skipped: number;
  failed: number;
}

// 【補足】すべて省略可能。テストではログの場所・現在の runId・現在時刻を差し替えるために使う。
export interface DiagnosticLogCleanupOptions {
  logsRoot?: string;
  currentRunId?: string;
  now?: Date;
  debugMode?: boolean;
}

interface RunEntry {
  runId: string;
  dirPath: string;
  timestamp: Date;
}

interface SegmentEntry {
  runId: string;
  filePath: string;
  timestamp: Date;
}

interface RunEntryScanResult {
  entries: RunEntry[];
  scanned: number;
  failed: number;
}

interface SegmentEntryScanResult {
  entries: SegmentEntry[];
  scanned: number;
  failed: number;
}

function createResult(): DiagnosticLogCleanupResult {
  return {
    disabled: false,
    scannedRuns: 0,
    deletedRuns: 0,
    scannedSegments: 0,
    deletedSegments: 0,
    skipped: 0,
    failed: 0,
  };
}

function isNotFound(error: unknown): boolean {
  return isNodeError(error) && error.code === 'ENOENT';
}

// 【補足】ログのルートディレクトリを求める。現在の run ディレクトリ（logsRoot/runs/<runId>）から
// 2 階層上がった場所がルートになる。
function resolveLogsRoot(options: DiagnosticLogCleanupOptions): string {
  if (options.logsRoot) {
    return options.logsRoot;
  }
  return path.dirname(path.dirname(sessionLogger.getRunDir()));
}

// 【補足】`latest` シンボリックリンクのリンク先パスの最後の要素を runId として返す（/ と \\ の両方で分割）。
async function readLatestRunId(logsRoot: string): Promise<string | undefined> {
  try {
    const target = await fs.readlink(path.join(logsRoot, 'latest'));
    const parts = target.split(/[\\/]+/).filter(Boolean);
    return parts.at(-1);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

// 【補足】runId の先頭に埋め込まれた開始時刻を Date に変換する。ファイル名に ':' を使えない OS があるため
// 時刻の区切りが '-' になっている。例: "2026-01-02T03-04-05-678+09-00-p1" → "2026-01-02T03:04:05.678+09:00"。
// 形式に合わなければ undefined を返し、呼び出し側はディレクトリの更新時刻で代用する。
function parseRunTimestamp(runId: string): Date | undefined {
  const match = runId.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})(Z|[+-]\d{2}-\d{2})(?:-|$)/,
  );
  if (!match) {
    return undefined;
  }

  const timezone =
    match[6] === 'Z'
      ? 'Z'
      : `${match[6].slice(0, 3)}:${match[6].slice(4)}`;
  const timestamp = new Date(
    `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}${timezone}`,
  );
  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp;
}

async function readRunTimestamp(
  runId: string,
  runDir: string,
): Promise<Date> {
  const timestamp = parseRunTimestamp(runId);
  if (timestamp) {
    return timestamp;
  }
  return (await fs.stat(runDir)).mtime;
}

// 【補足】runs/ 直下のディレクトリを列挙し、それぞれの日時を求める。調査中に消えた（ENOENT）ものは
// 別プロセスが既に削除したとみなして失敗に数えない。
async function listRunEntries(runsDir: string): Promise<RunEntryScanResult> {
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) {
      return {
        entries: [],
        scanned: 0,
        failed: 0,
      };
    }
    throw error;
  }

  const runs: RunEntry[] = [];
  let scanned = 0;
  let failed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    scanned++;
    const dirPath = path.join(runsDir, entry.name);
    try {
      runs.push({
        runId: entry.name,
        dirPath,
        timestamp: await readRunTimestamp(entry.name, dirPath),
      });
    } catch (error) {
      if (!isNotFound(error)) {
        failed++;
        runLogger.warn(
          `Failed to inspect diagnostic run ${entry.name}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  return { entries: runs, scanned, failed };
}

// 【補足】この run/segment を削除してはいけないかを判定する。
//  1. 現在の run や latest の run なら保護。
//  2. 名前末尾の -p<PID> から PID を取り出し、`process.kill(pid, 0)` で生存確認する。
//     シグナル 0 は実際には何も送らず「そのプロセスが存在するか」だけを調べる Unix の慣用句。
//  3. ESRCH（そのプロセスは存在しない）が返ったときだけ削除可。生存中や判定不能なら保護し、
//     結果を protectedRunIds にキャッシュして同じ runId を何度も調べないようにする。
function isRunProtected(runId: string, protectedRunIds: Set<string>): boolean {
  if (protectedRunIds.has(runId)) {
    return true;
  }

  // DiagnosticLogger appends "-p<PID>" to both run and segment names.
  // DiagnosticLogger は実行名とセグメント名の両方に "-p<PID>" を付ける。
  const match = runId.match(/-p(\d+)$/);
  const pid = match ? Number(match[1]) : undefined;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }

  try {
    process.kill(pid, 0);
  } catch (error) {
    // Only ESRCH confirms exit. Permission/inspection failures must not
    // cause deletion of logs that may still have an active writer.
    // 終了を確認できるのは ESRCH の場合だけ。権限不足や状態を
    // 調べられないことを理由に、まだ書き込み中かもしれないログを削除しない。
    if (isNodeError(error) && error.code === 'ESRCH') {
      return false;
    }
  }

  // PID reuse can retain an old run longer; prefer that to deleting live logs.
  // PID の再利用によって古い実行のログが長く残る場合があるが、動作中のログを削除するより安全。
  protectedRunIds.add(runId);
  return true;
}

function identifyRunsToDelete(
  runs: RunEntry[],
  cutoffTime: number,
  protectedRunIds: Set<string>,
): RunEntry[] {
  return runs.filter(
    (run) =>
      run.timestamp.getTime() < cutoffTime &&
      !isRunProtected(run.runId, protectedRunIds),
  );
}

async function deleteRunDirs(
  runsToDelete: RunEntry[],
  result: DiagnosticLogCleanupResult,
): Promise<void> {
  for (const run of runsToDelete) {
    try {
      await fs.rm(run.dirPath, { recursive: true, force: true });
      result.deletedRuns++;
    } catch (error) {
      result.failed++;
      runLogger.warn(
        `Failed to delete diagnostic run ${run.runId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

// 【補足】sessions/ 配下を再帰的に辿り、.jsonl/.log ファイルを segment として集める。
// segment の日時はファイルの更新時刻（最後に書き込まれた時刻）を使う。
async function listSegmentEntries(
  sessionsDir: string,
): Promise<SegmentEntryScanResult> {
  const segments: SegmentEntry[] = [];
  let scanned = 0;
  let failed = 0;

  async function walk(dir: string): Promise<void> {
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }
      if (!entry.isFile() || !/\.(jsonl|log)$/.test(entry.name)) {
        continue;
      }
      scanned++;
      const runId = entry.name.replace(/\.(jsonl|log)$/, '');
      try {
        const timestamp = (await fs.stat(entryPath)).mtime;
        segments.push({
          runId,
          filePath: entryPath,
          timestamp,
        });
      } catch (error) {
        if (!isNotFound(error)) {
          failed++;
          runLogger.warn(
            `Failed to inspect diagnostic segment ${entryPath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }

  await walk(sessionsDir);
  return { entries: segments, scanned, failed };
}

function identifySegmentsToDelete(
  segments: SegmentEntry[],
  cutoffTime: number,
  protectedRunIds: Set<string>,
): SegmentEntry[] {
  return segments.filter(
    (segment) =>
      segment.timestamp.getTime() < cutoffTime &&
      !isRunProtected(segment.runId, protectedRunIds),
  );
}

async function deleteSegmentFiles(
  segmentsToDelete: SegmentEntry[],
  result: DiagnosticLogCleanupResult,
): Promise<void> {
  const parentDirs = new Set<string>();
  for (const segment of segmentsToDelete) {
    try {
      await fs.rm(segment.filePath, { force: true });
      parentDirs.add(path.dirname(segment.filePath));
      result.deletedSegments++;
    } catch (error) {
      result.failed++;
      runLogger.warn(
        `Failed to delete diagnostic segment ${segment.filePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  await removeEmptyParents(parentDirs);
}

// 【補足】segment 削除で空になった親ディレクトリを最大 3 階層まで上に向かって削除する。
// fs.rmdir は空でないと失敗するので、失敗した時点でそのパスの処理を打ち切る（中身のあるディレクトリは残る）。
// 深いパスから順に処理するため、パス長の降順でソートしている。
async function removeEmptyParents(parentDirs: Set<string>): Promise<void> {
  const dirs = [...parentDirs].sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    let current = dir;
    for (let depth = 0; depth < 3; depth++) {
      try {
        await fs.rmdir(current);
      } catch {
        break;
      }
      current = path.dirname(current);
    }
  }
}

// 【補足】公開関数。手順: 保持期限の算出 → 保護対象 runId の決定 → 古い run ディレクトリ削除 →
// 古い segment ファイル削除 → 集計。全体を try/catch で囲み、例外を投げずに結果オブジェクトで返す
// （後片付けの失敗が CLI の起動を妨げないようにするため）。
// skipped は「走査したが削除も失敗もしなかった（＝期限内または保護中の）」件数。
export async function cleanupDiagnosticLogs(
  options: DiagnosticLogCleanupOptions = {},
): Promise<DiagnosticLogCleanupResult> {
  const result = createResult();
  const now = options.now ?? new Date();

  try {
    const cutoffTime = now.getTime() - DIAGNOSTIC_LOG_RETENTION_MS;

    const logsRoot = resolveLogsRoot(options);
    const runsDir = path.join(logsRoot, 'runs');
    const sessionsDir = path.join(logsRoot, 'sessions');
    const currentRunId = options.currentRunId ?? sessionLogger.getRunId();
    const latestRunId = await readLatestRunId(logsRoot);
    const protectedRunIds = new Set(
      [currentRunId, latestRunId].filter((runId): runId is string => !!runId),
    );

    const runScan = await listRunEntries(runsDir);
    const runs = runScan.entries;
    result.scannedRuns = runScan.scanned;
    result.failed += runScan.failed;

    const runsToDelete = identifyRunsToDelete(
      runs,
      cutoffTime,
      protectedRunIds,
    );
    await deleteRunDirs(runsToDelete, result);

    const segmentScan = await listSegmentEntries(sessionsDir);
    const segments = segmentScan.entries;
    result.scannedSegments = segmentScan.scanned;
    result.failed += segmentScan.failed;

    const segmentsToDelete = identifySegmentsToDelete(
      segments,
      cutoffTime,
      protectedRunIds,
    );
    await deleteSegmentFiles(segmentsToDelete, result);

    result.skipped =
      result.scannedRuns +
      result.scannedSegments -
      result.deletedRuns -
      result.deletedSegments -
      result.failed;

    if (
      options.debugMode &&
      (result.deletedRuns > 0 || result.deletedSegments > 0)
    ) {
      runLogger.debug(
        `Diagnostic log cleanup: deleted runs=${result.deletedRuns}, segments=${result.deletedSegments}, skipped=${result.skipped}, failed=${result.failed}`,
      );
    }
  } catch (error) {
    result.failed++;
    runLogger.warn(
      `Diagnostic log cleanup failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return result;
}
