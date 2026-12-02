/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割:
// - あるプロセス（PID）の子孫プロセス（子・孫…）の PID を OS 横断で列挙し、まとめて SIGTERM を送る。
// - 主な呼び出し元: packages/core/src/tools/mcp-pool-entry.ts（PoolEntry.shutdown）と
//   packages/core/src/tools/mcp-client-manager.ts。MCP サーバーを `npx ...` や `uvx ...` 経由で起動すると
//   実体のサーバーは孫プロセスになるため、直接の子だけ kill すると取り残される（リーク）。それを防ぐ。
// - 方式: まずプロセス表のスナップショット（Unix: `ps -A`、Windows: PowerShell の Get-CimInstance）を
//   1 回取得してメモリ上で幅優先探索（BFS）し、失敗したら PID ごとの問い合わせ（pgrep -P など）にフォールバックする。
const debugLogger = createDebugLogger('PidDescendants');
// 【補足】promisify でコールバック形式の execFile を Promise 版に変換し、await で使えるようにしている。
const execFileAsync = promisify(execFile);

/**
 * Wall-clock budget for each individual snapshot / per-pid query call.
 * Bounded so a hung process-table walk can't stall pool shutdown.
 *
 * 日本語
 * スナップショット取得や PID ごとの問い合わせ 1 回あたりの実時間の上限。
 * プロセス表の走査がハングしてもプールのシャットダウンが止まらないよう制限する。
 */
const QUERY_TIMEOUT_MS = 2_000;

/**
 * cap
 * for `execFile`'s internal stdout buffer on the snapshot path. Default
 * is 1MB, which is enough for ~30k-process hosts (~30 bytes/line) but
 * an 8MB cap covers >250k-process pathological cases without forcing
 * the truncation-or-fallback branch on real machines. The cap applies
 * only to the snapshot family of calls; the per-pid `pgrep -P` fallback
 * has a tiny output (just the children of one pid) and uses the default.
 *
 * 日本語
 * スナップショット経路での `execFile` 内部 stdout バッファの上限（cap）。既定値は 1MB で、
 * 約 3 万プロセスのホスト（1 行約 30 バイト）なら足りるが、8MB にしておけば 25 万プロセス超の
 * 異常なケースもカバーでき、実機で「切り詰め or フォールバック」分岐に入らずに済む。
 * この上限はスナップショット系の呼び出しにのみ適用する。PID ごとの `pgrep -P` フォールバックは
 * 出力が小さい（1 つの PID の子だけ）ので既定値を使う。
 * 【補足】出力が maxBuffer を超えると execFile はエラーで reject し、フォールバック経路に入る。
 */
const SNAPSHOT_MAXBUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Hard cap on recursion depth + total descendants returned. Defense
 * against runaway process trees (forkbomb-style) or pathological
 * containers with thousands of children — pool shutdown should not
 * spend more than ~10s on pid enumeration regardless.
 *
 * 日本語
 * 再帰の深さと返す子孫総数の上限。暴走したプロセスツリー（フォーク爆弾のようなもの）や、
 * 何千もの子を持つ異常なコンテナへの防御である。どんな場合でもプールのシャットダウンが
 * PID 列挙に約 10 秒以上かけるべきではない。
 */
const MAX_DESCENDANTS = 256;
const MAX_DEPTH = 8;

/**
 * Return all descendant PIDs (children, grandchildren, …) of `rootPid`.
 *
 * Cross-platform implementation per `docs/design/f2-mcp-transport-pool.md`
 * Uses this from `PoolEntry.shutdown()` to SIGTERM
 * wrapped server processes (`npx @modelcontextprotocol/server-X`,
 * `uvx ...`, `pnpm dlx ...`) that would otherwise leak when the
 * pool entry's primary child is killed.
 *
 *
 * the implementation switched from per-pid `pgrep -P <pid>` BFS
 * (Linux/macOS) / per-pid `Get-CimInstance -Filter "ParentProcessId=$p"`
 * BFS (Windows) — which forked one subprocess per node visited — to
 * a single process-table snapshot followed by an in-memory tree walk.
 * Two motivations: (1) ~B^D fork count → 1 fork per call, on the
 * hot pool-shutdown path; (2) snapshot consistency — pre-fix BFS
 * could miss descendants that forked between adjacent BFS levels.
 *
 * Behavior:
 *   - Linux/macOS: `ps -A -o pid=,ppid=` snapshot, in-memory BFS walk
 *     over the parsed `Map<ppid, pid[]>`.
 *   - Windows: PowerShell `Get-CimInstance Win32_Process` →
 *     `ConvertTo-Csv` snapshot of all `(ProcessId, ParentProcessId)`
 *     rows, in-memory walk.
 *   - Either platform: graceful degradation if the snapshot tool is
 *     missing / blocked / times out — falls back to per-pid BFS
 *     (preserves the pre-fix code path so BusyBox `ps` <v1.28 without
 *     `-o` support, distroless containers without `ps`, etc. still
 *     behave at-least-as-well as before). If BOTH the snapshot AND
 *     the fallback fail, returns empty so the caller's SIGTERM step
 *     skips and the OS reaps orphans (Linux init, Windows job objects).
 *
 * Returns descendants in **breadth-first order** — children before
 * grandchildren. Caller typically iterates back-to-front so deepest
 * processes get SIGTERM first.
 *
 * 日本語
 * `rootPid` のすべての子孫 PID（子、孫、…）を返す。
 *
 * `docs/design/f2-mcp-transport-pool.md` に沿った OS 横断の実装。
 * `PoolEntry.shutdown()` から使い、ラップされたサーバープロセス
 * （`npx @modelcontextprotocol/server-X`、`uvx ...`、`pnpm dlx ...`）に SIGTERM を送る。
 * これをしないと、プールエントリの直接の子を kill したときにそれらが取り残される（リーク）。
 *
 * 実装は、PID ごとの `pgrep -P <pid>` による BFS（Linux/macOS）や、PID ごとの
 * `Get-CimInstance -Filter "ParentProcessId=$p"` による BFS（Windows）— 訪れたノードごとに
 * サブプロセスを 1 つフォークしていた — から、1 回のプロセス表スナップショット＋メモリ上での
 * ツリー走査へ切り替えた。動機は 2 つ: (1) 頻繁に通るプールシャットダウン経路で、フォーク回数を
 * 約 B^D（分岐数のツリー深さ乗）から 1 呼び出しあたり 1 回へ減らす; (2) スナップショットの一貫性 —
 * 修正前の BFS は、隣接する BFS 階層の間にフォークされた子孫を見逃すことがあった。
 *
 * 挙動:
 *   - Linux/macOS: `ps -A -o pid=,ppid=` のスナップショットを取り、解析した
 *     `Map<ppid, pid[]>` 上をメモリ内で BFS 走査する。
 *   - Windows: PowerShell の `Get-CimInstance Win32_Process` → `ConvertTo-Csv` で、
 *     全 `(ProcessId, ParentProcessId)` 行のスナップショットを取り、メモリ内で走査する。
 *   - どちらの OS でも: スナップショット用ツールが無い/ブロックされた/タイムアウトした場合は
 *     穏やかに縮退し、PID ごとの BFS にフォールバックする（修正前のコード経路を残しているので、
 *     `-o` 非対応の BusyBox `ps` <v1.28 や `ps` の無い distroless コンテナなども、少なくとも以前と
 *     同程度には動く）。スナップショットとフォールバックの「両方」が失敗したら空配列を返すので、
 *     呼び出し元の SIGTERM 手順はスキップされ、孤児プロセスは OS が回収する（Linux の init、Windows のジョブオブジェクト）。
 *
 * 子孫は **幅優先順（breadth-first order）**、つまり子が孫より先に並ぶ。呼び出し元は通常、
 * 末尾から先頭へ走査して最も深いプロセスから SIGTERM を送る。
 * 【補足】不正な rootPid（非整数・0 以下）や例外発生時は空配列を返し、決して throw しない。
 */
export async function listDescendantPids(rootPid: number): Promise<number[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  try {
    if (process.platform === 'win32') {
      return await listDescendantPidsWin(rootPid);
    }
    return await listDescendantPidsUnix(rootPid);
  } catch (err) {
    debugLogger.warn(
      `listDescendantPids(${rootPid}) failed: ${String(
        err instanceof Error ? err.message : err,
      )}. Returning empty — orphans will be OS-reaped.`,
    );
    return [];
  }
}

// 【補足】Unix 系: スナップショット取得に成功すればメモリ内走査、失敗すれば pgrep による逐次 BFS。
async function listDescendantPidsUnix(root: number): Promise<number[]> {
  let tree: Map<number, number[]> | undefined;
  try {
    tree = await snapshotProcessTreeUnix();
  } catch (err) {
    debugLogger.warn(
      `Unix snapshot via 'ps -A' failed (${
        err instanceof Error ? err.message : String(err)
      }); falling back to per-pid pgrep BFS`,
    );
  }
  if (tree) {
    return walkDescendants(tree, root);
  }
  return await listDescendantPidsUnixPgrepFallback(root);
}

async function snapshotProcessTreeUnix(): Promise<Map<number, number[]>> {
  // `ps -A -o pid=,ppid=`
  //   -A: all processes (POSIX, equivalent to -e; -A is unambiguous
  //       across BSD/SysV — BSD historically used -e for env display).
  //   -o pid=,ppid=: pid + ppid columns; trailing `=` suppresses each
  //       column header (POSIX standard).
  // Output is "<pid> <ppid>" per line, no header.
  //
  // 日本語
  // `ps -A -o pid=,ppid=` の意味:
  //   -A: 全プロセス（POSIX。-e と同等だが、-A は BSD/SysV 間で曖昧さが無い —
  //       BSD では歴史的に -e が環境変数表示の意味だった）。
  //   -o pid=,ppid=: pid と ppid の列。末尾の `=` で各列のヘッダーを抑止する（POSIX 標準）。
  // 出力は 1 行に "<pid> <ppid>"、ヘッダー無し。
  // 【補足】結果は「親 PID → 子 PID の配列」の Map に変換して返す。
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid='], {
    timeout: QUERY_TIMEOUT_MS,
    maxBuffer: SNAPSHOT_MAXBUFFER_BYTES,
  });
  const childrenByPpid = new Map<number, number[]>();
  let parsedRows = 0;
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const ppid = Number.parseInt(m[2], 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    if (!Number.isFinite(ppid) || ppid < 0) continue;
    parsedRows += 1;
    const arr = childrenByPpid.get(ppid);
    if (arr) arr.push(pid);
    else childrenByPpid.set(ppid, [pid]);
  }
  if (parsedRows === 0) {
    // Snapshot tool ran but produced no parseable lines (e.g. BusyBox
    // `ps` without `-o` support echoing usage). Treat as failure so
    // the caller's catch falls back to per-pid pgrep.
    // スナップショット用ツールは動いたが解析可能な行が 1 行も無かった（例: `-o` 非対応の
    // BusyBox `ps` が使い方を出力した）。失敗として扱い、呼び出し元の catch で
    // PID ごとの pgrep にフォールバックさせる。
    throw new Error(
      `'ps -A -o pid=,ppid=' returned no parseable rows (stdout length=${stdout.length})`,
    );
  }
  return childrenByPpid;
}

// 【補足】フォールバック: `pgrep -P <pid>` で直接の子を 1 階層ずつ問い合わせる BFS。
// キュー（配列の shift/push）に {pid, depth} を積み、MAX_DEPTH / MAX_DESCENDANTS で打ち切る。
// `queue.shift()!` の `!` は「undefined ではない」と型チェッカーに断言する非 null アサーション。
async function listDescendantPidsUnixPgrepFallback(
  root: number,
): Promise<number[]> {
  const all: number[] = [];
  const queue: Array<{ pid: number; depth: number }> = [
    { pid: root, depth: 0 },
  ];
  while (queue.length && all.length < MAX_DESCENDANTS) {
    const { pid, depth } = queue.shift()!;
    if (depth >= MAX_DEPTH) continue;
    let children: number[] = [];
    try {
      const { stdout } = await execFileAsync('pgrep', ['-P', String(pid)], {
        timeout: QUERY_TIMEOUT_MS,
      });
      children = stdout
        .split('\n')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    } catch (err) {
      // `pgrep` exits with code 1 when no children — execFile rejects
      // on non-zero exit. Treat that as the common case (no children),
      // not an error.
      // `pgrep` は子が無いと終了コード 1 で終わり、execFile は非 0 終了で reject する。
      // これはよくあるケース（子が無い）として扱い、エラーとはみなさない。
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code: number }).code === 1
      ) {
        continue;
      }
      throw err;
    }
    for (const child of children) {
      if (all.length >= MAX_DESCENDANTS) break;
      all.push(child);
      queue.push({ pid: child, depth: depth + 1 });
    }
  }
  return all;
}

// 【補足】Windows 版: 構造は Unix 版と同じ（スナップショット → 失敗時は PID ごとの CIM 問い合わせ）。
async function listDescendantPidsWin(root: number): Promise<number[]> {
  let tree: Map<number, number[]> | undefined;
  try {
    tree = await snapshotProcessTreeWin();
  } catch (err) {
    debugLogger.warn(
      `Windows snapshot via Get-CimInstance failed (${
        err instanceof Error ? err.message : String(err)
      }); falling back to per-pid filter BFS`,
    );
  }
  if (tree) {
    return walkDescendants(tree, root);
  }
  return await listDescendantPidsWinPerPidFallback(root);
}

async function snapshotProcessTreeWin(): Promise<Map<number, number[]>> {
  // Single-shot CIM query for ALL processes' (ProcessId,
  // ParentProcessId), CSV-formatted for stable parsing.
  // no integer
  // interpolation into the script; this query takes no parameters
  // (we filter in-memory after the snapshot returns).
  //
  // explicit
  // `-Delimiter ","` on `ConvertTo-Csv`. Pre-fix PowerShell 5.1
  // honored the system locale's list separator (semicolon on
  // German / French / Dutch / etc.), so the regex
  // `^"(\d+)","(\d+)"$` below never matched on those locales →
  // snapshot threw → fell back to the slower per-pid CIM path
  // (~0.5-1s extra PowerShell startup latency per descendant on
  // every shutdown). Forcing comma normalizes the output across
  // locales / PS versions.
  //
  // 日本語
  // 全プロセスの (ProcessId, ParentProcessId) を 1 回の CIM 問い合わせで取得し、安定して
  // 解析できるよう CSV 形式にする。スクリプトに整数を埋め込む補間（interpolation）は無い。
  // この問い合わせはパラメータを取らない（スナップショット取得後にメモリ内で絞り込む）。
  //
  // `ConvertTo-Csv` には `-Delimiter ","` を明示する。修正前は PowerShell 5.1 がシステムロケールの
  // リスト区切り文字（ドイツ語/フランス語/オランダ語などではセミコロン）に従っていたため、
  // 下の正規表現 `^"(\d+)","(\d+)"$` がそれらのロケールで一致せず → スナップショットが throw →
  // 遅い PID ごとの CIM 経路にフォールバックしていた（シャットダウンのたびに子孫 1 つあたり
  // 約 0.5〜1 秒の PowerShell 起動遅延が追加）。カンマを強制することでロケールや PS の
  // バージョンにかかわらず出力を統一する。
  const script =
    'Get-CimInstance -ClassName Win32_Process ' +
    '| Select-Object ProcessId,ParentProcessId ' +
    '| ConvertTo-Csv -NoTypeInformation -Delimiter ","';
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: QUERY_TIMEOUT_MS, maxBuffer: SNAPSHOT_MAXBUFFER_BYTES },
  );
  const childrenByPpid = new Map<number, number[]>();
  let parsedRows = 0;
  // CSV: first line is header `"ProcessId","ParentProcessId"`,
  // subsequent lines are `"<pid>","<ppid>"`.
  // CSV: 1 行目はヘッダー `"ProcessId","ParentProcessId"`、以降の行は `"<pid>","<ppid>"`。
  // 【補足】そのため i = 1 から走査する。改行は Windows の CRLF にも対応するため /\r?\n/ で分割する。
  const lines = stdout.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].match(/^"(\d+)","(\d+)"$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const ppid = Number.parseInt(m[2], 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    if (!Number.isFinite(ppid) || ppid < 0) continue;
    parsedRows += 1;
    const arr = childrenByPpid.get(ppid);
    if (arr) arr.push(pid);
    else childrenByPpid.set(ppid, [pid]);
  }
  if (parsedRows === 0) {
    throw new Error(
      `Get-CimInstance snapshot returned no parseable rows (stdout length=${stdout.length})`,
    );
  }
  return childrenByPpid;
}

async function listDescendantPidsWinPerPidFallback(
  root: number,
): Promise<number[]> {
  const all: number[] = [];
  const queue: Array<{ pid: number; depth: number }> = [
    { pid: root, depth: 0 },
  ];
  while (queue.length && all.length < MAX_DESCENDANTS) {
    const { pid, depth } = queue.shift()!;
    if (depth >= MAX_DEPTH) continue;
    let children: number[] = [];
    try {
      // CIM is the modern replacement for `wmic` (deprecated in
      // Win10 21H1+). Single-line script so we can pass via -Command.
      //
      // bind the pid to
      // a PowerShell `$p` variable instead of interpolating the
      // integer directly into the `-Filter` string. The entry-point
      // guard (`Number.isInteger(rootPid) && rootPid > 0`) plus
      // `parseInt` filtering already make injection impossible
      // today, but a future relaxation of either guard would turn an
      // interpolated `${pid}` into a command-injection vector. The
      // `$p` binding is parsed by PowerShell as a numeric variable,
      // so even a contrived non-integer would be rejected by the
      // `-Filter` parser rather than executed as PowerShell.
      //
      // 日本語
      // CIM は `wmic`（Win10 21H1 以降で非推奨）の現代的な後継。-Command で渡せるよう 1 行のスクリプトにする。
      //
      // PID は `-Filter` 文字列に整数を直接埋め込まず、PowerShell の `$p` 変数に束縛する。
      // 入口のガード（`Number.isInteger(rootPid) && rootPid > 0`）と `parseInt` による絞り込みで、
      // 現時点でもインジェクションは不可能だが、将来どちらかのガードが緩められると、埋め込んだ `${pid}` が
      // コマンドインジェクションの経路になりうる。`$p` の束縛は PowerShell に数値変数として解釈されるため、
      // 仮に整数でない値が来ても PowerShell として実行されるのではなく `-Filter` のパーサーで拒否される。
      const script =
        `$p = ${pid}; ` +
        `Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$p" ` +
        `| Select-Object -ExpandProperty ProcessId`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: QUERY_TIMEOUT_MS },
      );
      children = stdout
        .split(/\r?\n/)
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    } catch (err) {
      // PowerShell may be missing (very rare on modern Windows) or
      // blocked by AppLocker. Log + degrade.
      // PowerShell が無い（最近の Windows ではごく稀）か、AppLocker でブロックされている場合がある。
      // ログを出して縮退する（この PID の子は諦めて次へ進む）。
      debugLogger.warn(
        `Windows pid descendant query failed for ${pid}: ${String(
          err instanceof Error ? err.message : err,
        )}`,
      );
      continue;
    }
    for (const child of children) {
      if (all.length >= MAX_DESCENDANTS) break;
      all.push(child);
      queue.push({ pid: child, depth: depth + 1 });
    }
  }
  return all;
}

/**
 *
 * shared in-memory BFS over a snapshot tree. Replaces both
 * platforms' per-node subprocess forks once the snapshot has been
 * obtained. Same MAX_DESCENDANTS / MAX_DEPTH caps as the legacy
 * fallback path. Returns BFS order — children before grandchildren.
 *
 * `visited`
 * set prevents BFS revisits when the snapshot captures a PID-reuse
 * cycle (rare but possible on busy hosts with rapid pid churn
 * between snapshot start and parse — Linux pid wraparound can make
 * `ps -A` show a freed pid in a different parent's children list,
 * producing an A→B / B→A cycle). Pre-fix the cycle would fill the
 * MAX_DESCENDANTS=256 quota with duplicate entries and starve
 * legitimate descendants. The per-pid `pgrep` BFS fallback had the
 * same theoretical issue but was less exposed because each
 * `pgrep -P pid` call only returns DIRECT children; the snapshot
 * captures the whole tree at once. `root` is seeded into `visited`
 * so a malformed snapshot listing root as a descendant of one of
 * its own children doesn't re-enqueue root.
 *
 * 日本語
 * スナップショットのツリーに対する、両 OS 共通のメモリ内 BFS。スナップショットを取得できた後は、
 * 両 OS でのノードごとのサブプロセスフォークを置き換える。上限 MAX_DESCENDANTS / MAX_DEPTH は
 * 旧来のフォールバック経路と同じ。BFS 順（子が孫より先）で返す。
 *
 * `visited` 集合は、スナップショットが PID 再利用による循環を捉えてしまった場合の再訪問を防ぐ
 * （稀だが、スナップショット開始から解析までの間に PID が激しく入れ替わる忙しいホストでは起こりうる —
 * Linux の PID の一周（wraparound）により、解放済み PID が `ps -A` で別の親の子として表示され、
 * A→B / B→A の循環が生じる）。修正前は循環によって MAX_DESCENDANTS=256 の枠が重複エントリで埋まり、
 * 正当な子孫が締め出されていた。PID ごとの `pgrep` BFS フォールバックも理論上は同じ問題を持つが、
 * 各 `pgrep -P pid` 呼び出しは「直接の」子しか返さないので影響を受けにくかった（スナップショットは
 * ツリー全体を一度に捉える）。`root` を最初から `visited` に入れておくことで、壊れたスナップショットが
 * root を自分の子の子孫として載せていても root を再びキューに積まない。
 */
function walkDescendants(tree: Map<number, number[]>, root: number): number[] {
  const all: number[] = [];
  const visited = new Set<number>([root]);
  const queue: Array<{ pid: number; depth: number }> = [
    { pid: root, depth: 0 },
  ];
  while (queue.length && all.length < MAX_DESCENDANTS) {
    const { pid, depth } = queue.shift()!;
    if (depth >= MAX_DEPTH) continue;
    const children = tree.get(pid);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      if (all.length >= MAX_DESCENDANTS) break;
      all.push(child);
      queue.push({ pid: child, depth: depth + 1 });
    }
  }
  return all;
}

/**
 * Send SIGTERM to a list of pids, tolerating per-pid failures
 * (already exited, permission denied, etc.). On Windows, Node's
 * `process.kill(pid, 'SIGTERM')` polyfills to `TerminateProcess`
 * (similar to `taskkill /F`) — so the same call works cross-platform
 * and we don't shell out to taskkill. Returns the count of pids
 * that were successfully signaled.
 *
 * Pre-fix docstring claimed a Windows-specific
 * `taskkill /F` branch that didn't exist in the implementation.
 *
 * Caller's responsibility to handle the root pid separately (which
 * is typically already being shutdown via `client.disconnect()` →
 * `transport.close()` in `McpClient`).
 *
 * 日本語
 * PID の一覧に SIGTERM を送る。PID ごとの失敗（既に終了済み、権限不足など）は許容する。
 * Windows では Node の `process.kill(pid, 'SIGTERM')` が `TerminateProcess`（`taskkill /F` に近い）
 * で代替実装されるため、同じ呼び出しが OS 横断で動き、taskkill を別途起動する必要はない。
 * シグナル送信に成功した PID の数を返す。
 *
 * 修正前のドキュメントコメントは、実装に存在しない Windows 専用の `taskkill /F` 分岐があると
 * 主張していた。
 *
 * ルート PID の扱いは呼び出し元の責任（通常は `McpClient` の `client.disconnect()` →
 * `transport.close()` で既に終了処理中である）。
 */
export function sigtermPids(pids: readonly number[]): number {
  let signaled = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      signaled += 1;
    } catch (err) {
      // ESRCH (no such process) is the expected case for already-
      // exited descendants; log everything else at debug.
      // ESRCH（該当プロセス無し）は既に終了した子孫では想定内のケース。それ以外は debug レベルでログに出す。
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code: string }).code !== 'ESRCH'
      ) {
        debugLogger.debug(
          `SIGTERM ${pid} failed: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
  }
  return signaled;
}
