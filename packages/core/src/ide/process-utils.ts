/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';

// 【補足】このファイルの役割: CLI 自身のプロセスから親プロセスを辿り、CLI を起動した IDE（VS Code 等）の
// プロセス ID とコマンドラインを推定する。
// 呼び出し元: ide-client.ts の IdeClient.getInstance()（getIdeProcessInfo()）。得られた PID は
// IDE 拡張が書き出す接続情報ファイル（ポート番号等）を特定するのに、コマンドは detect-ide.ts で
// 本物の VS Code かフォークかを判定するのに使われる。
// OS により方式が異なる: Unix は ps コマンドで 1 段ずつ親を辿り、Windows は PowerShell でプロセス表を一括取得する。

// 【補足】promisify はコールバック形式の Node.js API を Promise を返す関数に変換し、await で使えるようにする。
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// 【補足】親プロセスを辿る最大段数。循環や異常なプロセスツリーで無限ループしないための上限。
const MAX_TRAVERSAL_DEPTH = 32;

// 【補足】指定 PID の親 PID・プロセス名・コマンドラインを `ps` で取得する（Unix 専用）。
// `ps -o ppid=,command=` は見出し無しで「親 PID と完全なコマンドライン」を出力する。
// 失敗時や出力が空のときは parentPid: 0 を返し、呼び出し側の探索を止めさせる。
// pid は数値なのでシェルに埋め込んでもコマンド注入の心配は無い。
async function getProcessInfo(pid: number): Promise<{
  parentPid: number;
  name: string;
  command: string;
}> {
  // Only used for Unix systems (macOS and Linux)
  // Unix 系（macOS と Linux）でのみ使う
  try {
    const command = `ps -o ppid=,command= -p ${pid}`;
    const { stdout } = await execAsync(command);
    const trimmedStdout = stdout.trim();
    if (!trimmedStdout) {
      return { parentPid: 0, name: '', command: '' };
    }
    const parts = trimmedStdout.split(/\s+/);
    const ppidString = parts[0];
    const parentPid = parseInt(ppidString, 10);
    const fullCommand = trimmedStdout.substring(ppidString.length).trim();
    const processName = path.basename(fullCommand.split(' ')[0]);
    return {
      parentPid: isNaN(parentPid) ? 1 : parentPid,
      name: processName,
      command: fullCommand,
    };
  } catch (_e) {
    return { parentPid: 0, name: '', command: '' };
  }
}
/**
 * Finds the IDE process info on Unix-like systems.
 *
 * The strategy is to find the shell process that spawned the CLI, and then
 * find that shell's parent process (the IDE). To get the true IDE process,
 * we traverse one level higher to get the grandparent.
 *
 * 日本語
 * Unix 系システムで IDE のプロセス情報を探す。
 *
 * 方針: CLI を起動したシェルプロセスを見つけ、次にそのシェルの親プロセス（IDE）を見つける。
 * 本当の IDE プロセスを得るため、さらに 1 段上（祖父母プロセス）まで辿る。
 * 【補足】例: qwen(node) → zsh → Code Helper(ptyhost) → Code（IDE 本体）。シェルが見つからないまま
 * ルートに達した場合は、最後に辿り着いたプロセスを返す。
 *
 * @returns A promise that resolves to the PID and command of the IDE process. （IDE プロセスの PID とコマンドに解決される Promise）
 */
async function getIdeProcessInfoForUnix(): Promise<{
  pid: number;
  command: string;
}> {
  const shells = ['zsh', 'bash', 'sh', 'tcsh', 'csh', 'ksh', 'fish', 'dash'];
  let currentPid = process.pid;

  for (let i = 0; i < MAX_TRAVERSAL_DEPTH; i++) {
    try {
      const { parentPid, name } = await getProcessInfo(currentPid);

      const isShell = shells.some((shell) => name === shell);
      if (isShell) {
        // The direct parent of the shell is often a utility process (e.g. VS
        // Code's `ptyhost` process). To get the true IDE process, we need to
        // traverse one level higher to get the grandparent.
        //
        // 日本語
        // シェルの直接の親は、多くの場合ユーティリティプロセス（例: VS Code の `ptyhost` プロセス）。
        // 本当の IDE プロセスを得るには、もう 1 段上の祖父母プロセスまで辿る必要がある。
        let idePid = parentPid;
        try {
          const { parentPid: grandParentPid } = await getProcessInfo(parentPid);
          if (grandParentPid > 1) {
            idePid = grandParentPid;
          }
        } catch {
          // Ignore if getting grandparent fails, we'll just use the parent pid.
          // 祖父母の取得に失敗しても無視し、親の PID をそのまま使う。
        }
        const { command: ideCommand } = await getProcessInfo(idePid);
        return { pid: idePid, command: ideCommand };
      }

      if (parentPid <= 1) {
        break; // Reached the root （ルート（init 等、PID 1）に到達した）
      }
      currentPid = parentPid;
    } catch (_e) {
      // Process in chain died
      // 辿っている途中のプロセスが終了していた
      break;
    }
  }

  const { command } = await getProcessInfo(currentPid);
  return { pid: currentPid, command };
}

// 【補足】Windows のプロセス表を Map に格納する際の 1 件分の情報。
interface ProcessInfo {
  pid: number;
  parentPid: number;
  name: string;
  command: string;
}

// 【補足】PowerShell の Win32_Process を JSON 化した生データ（フィールド名は PascalCase、欠ける可能性あり）。
interface RawProcessInfo {
  ProcessId?: number;
  ParentProcessId?: number;
  Name?: string;
  CommandLine?: string;
}

/**
 * Fetches the entire process table on Windows.
 *
 * 日本語
 * Windows でプロセス表全体を取得する。
 * 【補足】1 回の PowerShell 呼び出しで全プロセスを取得し、PID → 情報の Map にする（親を 1 段ずつ問い合わせると
 * そのたびに PowerShell を起動することになり遅いため【推測】）。maxBuffer を 10 MiB に広げているのは、プロセス数が多いと出力が大きくなるため。
 * 失敗時は空の Map を返す（呼び出し側がフォールバックする）。
 */
async function getProcessTableWindows(): Promise<Map<number, ProcessInfo>> {
  const processMap = new Map<number, ProcessInfo>();
  try {
    const powershellCommand =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', powershellCommand],
      { maxBuffer: 10 * 1024 * 1024 },
    );

    if (!stdout.trim()) {
      return processMap;
    }

    let processes: RawProcessInfo | RawProcessInfo[];
    try {
      processes = JSON.parse(stdout);
    } catch (_e) {
      return processMap;
    }

    // 【補足】ConvertTo-Json は要素が 1 件だけだと配列ではなく単一オブジェクトを出力するので、配列に揃える。
    if (!Array.isArray(processes)) {
      processes = [processes];
    }

    for (const p of processes) {
      if (p && typeof p.ProcessId === 'number') {
        processMap.set(p.ProcessId, {
          pid: p.ProcessId,
          parentPid: p.ParentProcessId || 0,
          name: p.Name || '',
          command: p.CommandLine || '',
        });
      }
    }
  } catch (_e) {
    // Fallback or error handling if PowerShell fails
    // PowerShell が失敗した場合のフォールバック/エラー処理（ここでは何もせず空の Map を返す）
  }
  return processMap;
}

// 【補足】Windows 版の IDE プロセス推定。自プロセスから親方向へ祖先を集め、上から 3 番目の祖先を IDE とみなす
// ヒューリスティック（経験則）を使う。
async function getIdeProcessInfoForWindows(): Promise<{
  pid: number;
  command: string;
}> {
  // Fetch the entire process table in one go.
  // プロセス表全体を一度に取得する。
  const processMap = await getProcessTableWindows();

  const myPid = process.pid;
  const myProc = processMap.get(myPid);

  if (!myProc) {
    // Fallback: return current process info if snapshot fails
    // フォールバック: スナップショット取得に失敗したら現在のプロセス情報を返す
    return { pid: myPid, command: '' };
  }

  // Perform tree traversal in memory
  // メモリ上でプロセスツリーを辿る（ancestors[0] が自プロセス、末尾が最上位の祖先）
  const ancestors: ProcessInfo[] = [];
  let curr: ProcessInfo | undefined = myProc;

  for (let i = 0; i < MAX_TRAVERSAL_DEPTH && curr; i++) {
    ancestors.push(curr);

    if (curr.parentPid === 0 || !processMap.has(curr.parentPid)) {
      // Parent process not in map, stop traversal
      // 親プロセスが Map に無い（終了済み等）ので探索を止める
      break;
    }
    curr = processMap.get(curr.parentPid);
  }

  // Use heuristic: return the great-grandparent (ancestors[length-3])
  // ヒューリスティック: 曾祖父母（ancestors[length-3]）を返す
  // 【注意: 実装との差異】ancestors は自プロセスから上へ並ぶため、ancestors[length-3] は
  // 「自プロセスの曾祖父母」ではなく「最上位の祖先から数えて 3 番目（最上位の孫）」に当たる。
  // 自プロセスの曾祖父母（ancestors[3]）と一致するのは、ancestors（自プロセスを含む）の長さがちょうど 6 のときだけ。
  if (ancestors.length >= 3) {
    const target = ancestors[ancestors.length - 3];
    return { pid: target.pid, command: target.command };
  } else if (ancestors.length > 0) {
    const target = ancestors[ancestors.length - 1];
    return { pid: target.pid, command: target.command };
  }

  return { pid: myPid, command: myProc.command };
}

/**
 * Traverses up the process tree to find the process ID and command of the IDE.
 *
 * This function uses different strategies depending on the operating system
 * to identify the main application process (e.g., the main VS Code window
 * process).
 *
 * If the IDE process cannot be reliably identified, it will return the
 * top-level ancestor process ID and command as a fallback.
 *
 * 日本語
 * プロセスツリーを上へ辿り、IDE のプロセス ID とコマンドを見つける。
 *
 * メインのアプリケーションプロセス（例: VS Code のメインウィンドウのプロセス）を特定するため、
 * OS に応じて異なる戦略を使う。
 *
 * IDE プロセスを確実に特定できない場合は、フォールバックとして最上位の祖先プロセスの ID とコマンドを返す。
 *
 * @returns A promise that resolves to the PID and command of the IDE process. （IDE プロセスの PID とコマンドに解決される Promise）
 */
export async function getIdeProcessInfo(): Promise<{
  pid: number;
  command: string;
}> {
  const platform = os.platform();

  if (platform === 'win32') {
    return getIdeProcessInfoForWindows();
  }

  return getIdeProcessInfoForUnix();
}
