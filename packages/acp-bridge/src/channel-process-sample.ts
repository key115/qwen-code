/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Linux の /proc ファイルシステムから ACP エージェント子プロセスの
// 状態（CPU 使用量・プロセス状態・待機チャネル・常駐メモリ）を 1 回分読み取る。
// channel-startup.ts が生存監視（channel-liveness.ts の startChannelLivenessMonitor）に
// `sampleProcess: () => sampleChannelProcess(info.channel.pid)` として渡し、
// 「応答は無いが CPU を使っている＝忙しいだけ」かどうかの判定と、kill 前の証拠ログに使う。
// Linux 以外では常に undefined を返し、監視は従来どおりのタイムアウト判定にフォールバックする。
import * as fs from 'node:fs';

// 【補足】プロセス状態のスナップショット 1 件分。
export interface ChannelProcessSample {
  /** `utime + stime` from `/proc/<pid>/stat`, in clock ticks. （`/proc/<pid>/stat` の `utime + stime`（ユーザー時間 + カーネル時間）。単位はクロックティック） */
  cpuTicks: number;
  /** Field 3 of `/proc/<pid>/stat` (`R`, `S`, `D`, `T`, `Z`, …). （`/proc/<pid>/stat` の第 3 フィールド。R=実行中, S=割り込み可能スリープ, D=割り込み不可スリープ, T=停止, Z=ゾンビ など） */
  state: string;
  /** Kernel wait channel; `'0'` when the kernel reports no symbolic wait, `''` when unreadable. （カーネルの待機チャネル（wchan: プロセスが待っているカーネル関数名）。シンボル名での待機が無いと `'0'`、読めなければ `''`） */
  wchan: string;
  /** `VmRSS` from `/proc/<pid>/status`, in bytes; `0` when unreadable. （`/proc/<pid>/status` の `VmRSS`（常駐メモリ量）をバイト単位で。読めなければ `0`） */
  rssBytes: number;
}

/**
 * Pure parser for the fields the liveness monitor needs. `comm` (field 2)
 * is parenthesized and may itself contain spaces and ')' — a process named
 * "my ) proc" is legal — so anchor on the LAST ')' and count from there,
 * the same technique as `core/src/utils/process-liveness.ts`. After
 * "<pid> (<comm>) " the state (field 3) is index 0, `utime` (field 14) is
 * index 11, and `stime` (field 15) is index 12.
 *
 * 日本語
 * 生存監視に必要なフィールドだけを取り出す純粋なパーサー。`comm`（第 2 フィールド、
 * プロセス名）は括弧で囲まれ、それ自体に空白や ')' を含み得る — "my ) proc" という
 * プロセス名も合法 — ので、最後の ')' を基準にしてそこから数える。
 * `core/src/utils/process-liveness.ts` と同じ手法。"<pid> (<comm>) " の後では、
 * state（第 3 フィールド）がインデックス 0、`utime`（第 14 フィールド）がインデックス 11、
 * `stime`（第 15 フィールド）がインデックス 12 になる。
 * 【補足】形式が想定外（')' が無い、フィールド不足、数値でない）なら undefined を返す。
 */
export function parseProcStat(
  raw: string,
): { state: string; cpuTicks: number } | undefined {
  const commEnd = raw.lastIndexOf(')');
  if (commEnd === -1) return undefined;
  const fields = raw
    .slice(commEnd + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 13) return undefined;
  const state = fields[0];
  const utime = fields[11];
  const stime = fields[12];
  if (!state || !/^\d+$/.test(utime) || !/^\d+$/.test(stime)) {
    return undefined;
  }
  return { state, cpuTicks: Number(utime) + Number(stime) };
}

/**
 * One best-effort snapshot of the agent child for the liveness monitor's
 * busy-grace decision and failure evidence. Returns `undefined` wherever
 * the snapshot cannot be trusted (non-Linux, invalid pid, unreadable or
 * malformed `/proc`); callers must then fall back to the unmodified
 * timeout accounting rather than guess.
 *
 * 日本語
 * 生存監視の「忙しい間の猶予（busy-grace）」判定と障害証拠のための、エージェント子プロセスの
 * ベストエフォートなスナップショットを 1 回取る。スナップショットを信用できない場合
 * （Linux 以外、不正な pid、`/proc` が読めない・形式が不正）は `undefined` を返す。その場合
 * 呼び出し側は推測せず、手を加えていない通常のタイムアウト集計にフォールバックしなければならない。
 * 【補足】readFileSync（同期 I/O）だが /proc は仮想ファイルなので高速。stat が読めなければ
 * サンプル全体を諦め、wchan・RSS は証拠用なので読めなくても既定値で続行する。
 */
export function sampleChannelProcess(
  pid: number | undefined,
): ChannelProcessSample | undefined {
  if (process.platform !== 'linux') return undefined;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  let stat: { state: string; cpuTicks: number } | undefined;
  try {
    stat = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
  if (!stat) return undefined;
  let wchan = '';
  try {
    wchan = fs.readFileSync(`/proc/${pid}/wchan`, 'utf8').trim();
  } catch {
    // Running processes report '0'; unreadable degrades to ''.
    // 実行中のプロセスは '0' を報告する。読めない場合は '' に格下げする。
  }
  let rssBytes = 0;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    if (match) rssBytes = Number(match[1]) * 1024;
  } catch {
    // Evidence-only field; a missing RSS must not void the sample.
    // 証拠用だけのフィールドなので、RSS が無くてもサンプル全体を無効にしてはならない。
  }
  return { cpuTicks: stat.cpuTicks, state: stat.state, wchan, rssBytes };
}
