/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';

// 【補足】このファイルの役割: 疑似端末（pty）上で動くシェルを終了させる際に、シグナルを送るべき
// プロセスを漏れなく列挙する。ルートの子孫（親 pid 経由）に加え、同じセッション（Linux の sid）や
// 同じ制御端末（macOS の tdev）に属するプロセスも対象に含める。
// 主な呼び出し元: packages/core/src/utils/bun-pty.ts、packages/core/src/services/web-terminal-registry.ts
// （端末を閉じるときに孤児プロセスを残さないため）。

/** The processes a POSIX pty owns, as listed by {@link collectPtyProcessTree}. （{@link collectPtyProcessTree} が列挙する、POSIX pty が所有するプロセス群。） */
export interface PtyProcessTree {
  /** The root first (unless it was reaped), then in discovery order. （先頭がルート（回収済みでなければ）、以降は発見順。） */
  pids: number[];
  /** The root's session id (Linux) or controlling tty (macOS), if known. （ルートのセッション ID（Linux）または制御端末（macOS）。分かれば設定。） */
  scope: string | undefined;
  /** `ps` start time per listed pid: tells a later scan's same process from a recycled pid. （列挙した各 pid の `ps` 開始時刻。後のスキャンで同一プロセスか再利用 pid かを見分けるのに使う。） */
  started: Map<number, string>;
}

// 【補足】ps の 1 行分。scope はセッション ID または tty、started は開始時刻文字列（lstart）。
interface ProcessRow {
  pid: number;
  parentPid: number;
  scope: string | undefined;
  started: string;
}

// 【補足】「同じ端末に属する」ことを判定するための ps の列名。Linux は sid（セッション ID）、
// macOS は tdev（制御端末デバイス）。それ以外（Windows 等）は undefined で、親子関係だけで辿る。
const SCOPE_COLUMN =
  process.platform === 'linux'
    ? 'sid'
    : process.platform === 'darwin'
      ? 'tdev'
      : undefined;

function listProcesses(): ProcessRow[] {
  const scoped = SCOPE_COLUMN ? [`${SCOPE_COLUMN}=`] : [];
  // A ps without lstart (busybox) still yields the tree, only without the
  // start times a later scan needs to carry members over.
  // lstart 列を持たない ps（busybox など）でもツリー自体は得られる。ただし、後のスキャンで
  // メンバーを引き継ぐのに必要な開始時刻は得られない。
  // 【補足】まず lstart 付きで試し、失敗（出力なし）なら lstart 無しで再試行する。LC_ALL=C は
  // 開始時刻の書式をロケールに依存させないため。
  for (const columns of [
    ['pid=', 'ppid=', ...scoped, 'lstart='],
    ['pid=', 'ppid=', ...scoped],
  ]) {
    const result = spawnSync('ps', ['-A', '-o', columns.join(',')], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      maxBuffer: 8 * 1024 * 1024,
      timeout: 2_000,
    });
    // A timed-out scan keeps what it printed; a refused column prints nothing.
    // タイムアウトしたスキャンはそれまでの出力を保持する。受け付けられない列指定では何も出力されない。
    if (!result.stdout?.trim()) continue;
    return result.stdout.split('\n').flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      const pid = Number(fields[0]);
      const parentPid = Number(fields[1]);
      if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) return [];
      const scope = SCOPE_COLUMN ? fields[2] : undefined;
      const started = fields.slice(SCOPE_COLUMN ? 3 : 2).join(' ');
      return [{ pid, parentPid, scope, started }];
    });
  }
  return [];
}

/**
 * Lists the processes a POSIX pty owns: the root, its descendants by parent
 * pid, and every other process in the root's session (Linux `sid`) or on its
 * controlling terminal (macOS `tdev`). Signalling the root's process group is
 * not enough: an interactive shell runs each foreground job in its own group,
 * and a job that outlives its shell is reparented away from the root.
 *
 * Pass the result of an earlier scan as `previous` to list the tree again
 * later. Its members are kept while they are still the same process (same
 * start time). Once the root has been reaped (`rootReaped`), it is no longer
 * listed, and its scope is reused only where it still names the same
 * session: a Linux session id outlives its leader unless that pid now leads
 * a new process, while macOS drops the controlling tty with the session
 * leader and may hand the device to another session.
 *
 * Returns only the root when `ps` cannot run.
 *
 * 日本語
 * POSIX pty が所有するプロセスを列挙する: ルート、親 pid によるその子孫、そしてルートのセッション
 * （Linux の `sid`）またはその制御端末（macOS の `tdev`）にいる他のすべてのプロセス。ルートの
 * プロセスグループにシグナルを送るだけでは不十分である: 対話シェルはフォアグラウンドジョブごとに
 * 別のグループで実行し、シェルより長生きしたジョブはルートから別の親へ付け替えられる（reparent）からだ。
 *
 * 以前のスキャン結果を `previous` に渡すと、後で再度ツリーを列挙できる。その時のメンバーは、まだ
 * 同じプロセス（開始時刻が同じ）である間は保持される。ルートが回収済み（`rootReaped`）になると
 * ルートは列挙されなくなり、そのスコープは同じセッションを指している場合にのみ再利用される:
 * Linux のセッション ID は、その pid が新しいプロセスのリーダーになっていない限りリーダーより長く残るが、
 * macOS はセッションリーダーと共に制御端末を手放し、そのデバイスを別のセッションに渡すことがある。
 *
 * `ps` を実行できない場合はルートだけを返す。
 */
export function collectPtyProcessTree(
  rootPid: number,
  previous?: PtyProcessTree,
  rootReaped = false,
): PtyProcessTree {
  const rows = listProcesses();
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  // 【補足】スコープの決定（ネストした三項演算子）:
  // - ルート回収済み: Linux(sid) で、かつルート pid が現存しない（＝別プロセスに再利用されていない）場合のみ
  //   前回のスコープを使う。macOS(tdev) は tty が他セッションに渡り得るので使わない。
  // - ルート健在: 現在のルート行のスコープ、取れなければ前回のスコープ。
  // '0'（sid なし）や '??'（制御端末なし）は「スコープ無し」として扱う。
  let scope = rootReaped
    ? SCOPE_COLUMN === 'sid' && !byPid.has(rootPid)
      ? previous?.scope
      : undefined
    : (byPid.get(rootPid)?.scope ?? previous?.scope);
  if (scope === '0' || scope === '??') scope = undefined;

  // 【補足】前回のメンバーのうち、開始時刻が一致する（＝pid 再利用ではない）ものだけを引き継ぐ。
  const targets = new Set<number>();
  if (!rootReaped) targets.add(rootPid);
  for (const pid of previous?.pids ?? []) {
    const started = previous?.started.get(pid);
    if (pid !== rootPid && started && byPid.get(pid)?.started === started) {
      targets.add(pid);
    }
  }
  // 【補足】不動点反復: 「親が対象」または「同じスコープ」の行を対象に追加し、追加が無くなるまで繰り返す。
  // pid 1（init）は誤って kill しないよう常に除外する。
  let found = true;
  while (found) {
    found = false;
    for (const { pid, parentPid, scope: rowScope } of rows) {
      if (
        pid > 1 &&
        !targets.has(pid) &&
        (targets.has(parentPid) || (scope !== undefined && rowScope === scope))
      ) {
        targets.add(pid);
        found = true;
      }
    }
  }
  const started = new Map<number, string>();
  for (const pid of targets) {
    const row = byPid.get(pid);
    if (row?.started) started.set(pid, row.started);
  }
  return { pids: [...targets], scope, started };
}
