/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';

/**
 * Resident-set sampling for a process tree, used by the daemon's shell-task
 * detail surface.
 *
 * Two deliberate compromises:
 * - RSS overcounts shared pages (dynamic libraries, shared memory are counted
 *   once per process) and undercounts swapped-out pages. It answers "roughly
 *   how much is this task holding", not "what does the system charge it".
 * - The pid is sampled only while the registry still says `running`. A process
 *   that exits between the status read and the sample can have its pid reused
 *   before `ps` runs; the window is small, and a stale number is preferable to
 *   blocking the read path on a start-time probe.
 *
 * 日本語
 * プロセスツリーの常駐セットサイズ（RSS: Resident Set Size、実メモリ使用量）をサンプリングする。
 * デーモンのシェルタスク詳細表示で使われる。
 *
 * 意図的な 2 つの妥協:
 * - RSS は共有ページ（動的ライブラリや共有メモリはプロセスごとに重複して数えられる）を多めに数え、
 *   スワップアウトされたページは少なめに数える。答えているのは「このタスクがおおよそどれだけ
 *   メモリを抱えているか」であって、「システムがこのタスクにいくら課金するか」ではない。
 * - pid のサンプリングは、レジストリがまだ `running` と言っている間だけ行う。ステータス読み取りと
 *   サンプリングの間に終了したプロセスは、`ps` 実行前に pid が再利用される可能性があるが、その時間窓は
 *   小さく、開始時刻の確認で読み取り経路をブロックするよりは古い数値の方がましである。
 */

// 【補足】このファイルの役割: 上記のとおり、ps（Windows は PowerShell の Get-CimInstance）で全プロセス表を取得し、
// 指定 pid を根とするツリーの RSS 合計（バイト）を算出する。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（シェルタスクの詳細情報に memory を載せる）。

const SAMPLE_TIMEOUT_MS = 2_000;
const SAMPLE_MAX_BUFFER = 4 * 1024 * 1024;
/** `ps` reports RSS in 1024-byte units on both macOS and Linux. （macOS・Linux とも `ps` は RSS を 1024 バイト単位で報告する。） */
const PS_RSS_UNIT_BYTES = 1024;
/** `Win32_Process.WorkingSetSize` is already in bytes. （`Win32_Process.WorkingSetSize` は既にバイト単位。） */
const WINDOWS_RSS_UNIT_BYTES = 1;

// 【補足】プロセス表の 1 行（pid・親 pid・RSS）。
export interface ProcessTableRow {
  pid: number;
  ppid: number;
  /** Resident set size in the unit the platform reports. （プラットフォームが報告する単位での RSS。） */
  rss: number;
}

/** Parses `pid ppid rss` triplets, one per line, ignoring anything else. （1 行 1 組の `pid ppid rss` を解析し、それ以外の行は無視する。） */
export function parseProcessTable(output: string): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rss: Number(match[3]),
    });
  }
  return rows;
}

/**
 * Sums RSS over the tree rooted at `rootPid` (the root included).
 * Returns `undefined` when the root is absent, which is the truthful answer
 * for a process that already exited.
 *
 * 日本語
 * `rootPid` を根とするツリー（根を含む）の RSS を合計する。
 * 根が存在しない場合は `undefined` を返す。既に終了したプロセスに対してはそれが正しい答えである。
 *
 * 【補足】処理手順:
 * 1. pid→RSS と 親pid→子pid 一覧 の 2 つの Map を作る。
 * 2. スタック（pending）を使った深さ優先探索で子孫を辿り、RSS×単位バイトを加算する。
 * 3. visited で同じ pid を二重に数えない（pid 再利用で親子関係が循環しても無限ループしない）。
 */
export function sumProcessTreeRssBytes(
  rows: readonly ProcessTableRow[],
  rootPid: number,
  rssUnitBytes: number,
): number | undefined {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;

  const rssByPid = new Map<number, number>();
  const childrenByPid = new Map<number, number[]>();
  for (const row of rows) {
    rssByPid.set(row.pid, row.rss);
    const siblings = childrenByPid.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else childrenByPid.set(row.ppid, [row.pid]);
  }
  if (!rssByPid.has(rootPid)) return undefined;

  let total = 0;
  const pending = [rootPid];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const pid = pending.pop()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    total += (rssByPid.get(pid) ?? 0) * rssUnitBytes;
    const children = childrenByPid.get(pid);
    if (children) pending.push(...children);
  }
  return total;
}

// 【補足】コールバック形式の execFile を Promise 化した小さなラッパー。タイムアウト 2 秒・出力上限 4MiB。
// windowsHide はWindows でコンソールウィンドウを一瞬表示させないためのオプション。
function run(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: SAMPLE_TIMEOUT_MS,
        maxBuffer: SAMPLE_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/**
 * Samples resident memory for the process tree rooted at `rootPid`, in bytes.
 * Returns `undefined` when the tree cannot be sampled (root gone, `ps`
 * unavailable, timeout). Never throws.
 *
 * 日本語
 * `rootPid` を根とするプロセスツリーの常駐メモリをバイト単位でサンプリングする。
 * ツリーをサンプリングできない場合（根が消えた、`ps` が使えない、タイムアウト）は `undefined` を返す。
 * 例外は決して投げない。
 */
export async function sampleProcessTreeRssBytes(
  rootPid: number,
): Promise<number | undefined> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;
  try {
    if (process.platform === 'win32') {
      const stdout = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2}" -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize }',
      ]);
      return sumProcessTreeRssBytes(
        parseProcessTable(stdout),
        rootPid,
        WINDOWS_RSS_UNIT_BYTES,
      );
    }
    const stdout = await run('ps', ['-axo', 'pid=,ppid=,rss=']);
    return sumProcessTreeRssBytes(
      parseProcessTable(stdout),
      rootPid,
      PS_RSS_UNIT_BYTES,
    );
  } catch {
    return undefined;
  }
}
