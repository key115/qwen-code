/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: CLI が「切り離して（detached）」起動したバックグラウンドの子プロセス
// （シェルツールの `cmd &` やフックのコマンドなど）が、CLI 本体が強制終了された後も
// 孤児として残り続けるのを防ぐ「見張り役（guard）プロセス」を管理する。
// 仕組み:
// 1. 別の Node プロセス（guard）を起動し、標準入力（パイプ）で監視対象のプロセスグループ ID を送る
// 2. CLI 本体がどんな理由で死んでもパイプは OS によって閉じられるので、guard は stdin の 'end' で検知できる
// 3. guard は登録済みのプロセスグループにまとめて SIGKILL を送る
// 使うのは ACP/SDK/Worker など「ホストが子より先に消えうる」モード（cli/src/startup/options/acp.ts,
// sdk.ts, worker/workerRuntime.ts で enableDetachedProcessGuard()）。
// 子の起動側は core/src/utils/Shell.ts と core/src/hooks/hookRunner.ts。
// Windows ではプロセスグループの仕組みが異なるため何もしない。

// A private pipe is also a death notification: unlike signals/exit callbacks it
// closes when an IDE kills the CLI or a host terminates its Worker thread.
//
// 日本語
// 専用のパイプは「死亡通知」にもなる: シグナルや exit コールバックと違い、IDE が CLI を強制終了したときや、
// ホストが Worker スレッドを終了させたときでも、パイプは確実に閉じられる。
//
// 【補足】以下の DETACHED_PROCESS_GUARD_SOURCE は guard プロセス内で実行される JavaScript のソースコード文字列。
// `node --eval <文字列>` で実行されるか、Bun でコンパイルされたバイナリでは
// `--internal-process-guard` 引数で起動され cli/src/startup/runCli.ts が new Function() で実行する。
// 文字列内のコメント（中国語）も実行コードの一部なので変更していない。中の処理の要点:
// - snapshot(): `ps -axo pid=,pgid=,lstart=` で全プロセスを取得し、PGID → {"PID:起動時刻"} の集合を作る。
//   PID だけでなく起動時刻も見るのは、PID 再利用で無関係なプロセスを殺さないため
// - stdin の行プロトコル: `+<pgid>` = 新しいグループを登録、`-<pgid>` = 既存グループの再確認のみ
//   （終了済みで再利用されたグループを新たに乗っ取らない）
// - 1 秒ごとの refresh() で、メンバーが入れ替わり続けているグループを追跡し、消えたグループは忘れる。
//   シェルが子を起動して自分は終了する「グループリーダーから子への引き継ぎ」も 1 回だけ許す
// - stdin 終了（= 親 CLI が消えた）時に最新状態を確認し、残っているグループへ `kill(-pgid, SIGKILL)`。
//   確認できない（ps 失敗）ときは誤爆を避けて何もしない
export const DETACHED_PROCESS_GUARD_SOURCE = String.raw`
void import('node:child_process').then(({ execFileSync }) => {
// 同组后台进程可以比 Shell 活得久。用成员 PID + 启动时间识别组的连续存活，
// 不把 Shell 的 close 当成整组结束，也不长期保留无身份的 PGID。
const groups = new Map();
let buffer = '';
function snapshot() {
  try {
    const output = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,lstart='], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const result = new Map();
    for (const line of output.split('\n')) {
      const row = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!row) continue;
      const pgid = Number(row[2]);
      if (!result.has(pgid)) result.set(pgid, new Set());
      result.get(pgid).add(row[1] + ':' + row[3]);
    }
    return result;
  } catch { return undefined; }
}
function refresh() {
  if (!groups.size) return true;
  const current = snapshot();
  if (!current) return false; // 无法核实归属时不盲目发信号。
  for (const [pgid, known] of groups) {
    const members = current.get(pgid);
    if (members && continuesGroup(pgid, known, members)) {
      groups.set(pgid, members);
    } else {
      groups.delete(pgid);
    }
  }
  return true;
}
function continuesGroup(pgid, known, members) {
  if ([...known].some(member => members.has(member))) return true;
  // Shell 可以在两次快照间创建后台子进程并退出；允许这一次组长到子进程的交接。
  // 同号的新组长不是原任务，不能借此次交接重新登记。
  const leader = pgid + ':';
  return [...known].some(member => member.startsWith(leader)) &&
    ![...members].some(member => member.startsWith(leader));
}
const timer = setInterval(refresh, 1000);
timer.unref();
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    const pid = Number(line.slice(1));
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    if (line[0] !== '+' && line[0] !== '-') continue;
    // + 登记新任务；- 只刷新现有任务，不能把已复用的进程组重新认领。
    const current = snapshot();
    if (!current) continue;
    const members = current.get(pid);
    const known = groups.get(pid);
    if (members?.size && (line[0] === '+' ||
        (known && continuesGroup(pid, known, members)))) groups.set(pid, members);
    else groups.delete(pid);
  }
});
process.stdin.on('end', () => {
  clearInterval(timer);
  if (!refresh()) return;
  for (const pid of groups.keys()) {
    // Only process groups explicitly created and registered by this owner.
    try { process.kill(-pid, 'SIGKILL'); } catch {}
  }
});
});
`;

// 【補足】モジュール内の状態（プロセス全体で 1 つ）。
// - guard: 現在使用中の guard プロセス（無い／死んだら undefined。次の子起動時に作り直す）
// - enabled: このホストで guard を使うか（enableDetachedProcessGuard() で true）
// - pendingGuards: まだ終了・回収されていない guard プロセス → 終了時に resolve される Promise
//   （置き換えられた古い guard も含む。drain 時に全部の終了を待つため）
// - drainTask: drain 処理の Promise。複数回呼ばれても同じ処理を共有する
let guard: ChildProcess | undefined;
let enabled = false;
const pendingGuards = new Map<ChildProcess, Promise<void>>();
let drainTask: Promise<void> | undefined;

/** Opt in for hosts that can disappear independently of their children. No spawn. （子プロセスとは独立に消えうるホスト向けのオプトイン。この時点ではプロセスを起動しない） */
export function enableDetachedProcessGuard(): void {
  enabled = true;
  drainTask = undefined;
}

/** Call immediately before spawning a detached task, then register that child. （切り離したタスクを起動する直前に呼び、その後で子を登録すること） */
// 【補足】guard プロセスを必要になった時点で遅延起動する（既に生きていれば何もしない）。
// - Bun でコンパイルされた単一バイナリ（main が /$bunfs/ 配下）では --eval が使えないため、
//   自分自身を --internal-process-guard 付きで起動する
// - detached: true で guard 自身も別プロセスグループにし、CLI と一緒にシグナルで殺されないようにする
// - Electron 上で動く場合は ELECTRON_RUN_AS_NODE=1 を付けて素の Node として起動させる
// - 最後の unref() 群で、guard の存在が CLI プロセスの終了を妨げないようにしている
// `let reaped!: () => void;` の `!` は「後で必ず代入される」と TS に伝える確定代入アサーション。
export function prepareDetachedProcessGuard(): void {
  if (!enabled || guard || process.platform === 'win32') return;
  const compiledBun =
    (globalThis as unknown as { Bun?: { main: string } }).Bun?.main.startsWith(
      '/$bunfs/',
    ) === true;
  const instance = spawn(
    process.execPath,
    compiledBun
      ? ['--internal-process-guard']
      : ['--eval', DETACHED_PROCESS_GUARD_SOURCE],
    {
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
      windowsHide: true,
      env: {
        ...process.env,
        ...(process.versions['electron'] ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
    },
  );
  guard = instance;
  let reaped!: () => void;
  pendingGuards.set(
    instance,
    new Promise<void>((resolve) => {
      reaped = resolve;
    }),
  );
  const completed = () => {
    pendingGuards.delete(instance);
    reaped();
  };
  // Old guards can emit error/exit/close after the next task has replaced them.
  // Retry lazily on that next task; never restart from an event callback.
  //
  // 日本語
  // 古い guard は、次のタスクで置き換えられた後になって error/exit/close を発火することがある。
  // 再起動は次のタスクのときに遅延して行い、イベントコールバックの中からは決して再起動しない。
  // 【補足】release() は「今の guard が自分（instance）のときだけ」参照を外す。古い guard のイベントで
  // 新しい guard の参照を誤って消さないための確認。
  const release = (): boolean => {
    if (guard !== instance) return false;
    guard = undefined;
    return true;
  };
  instance.on('error', (error) => {
    release();
    if (instance.pid === undefined) completed();
    runLogger.warn('[process-guard] failed', error);
  });
  instance.on('exit', (code, signal) => {
    completed();
    if (release()) {
      runLogger.warn('[process-guard] exited unexpectedly', { code, signal });
    }
  });
  instance.on('close', () => {
    release();
    completed();
  });
  instance.stdin?.on('error', (error) => {
    release();
    runLogger.warn('[process-guard] registration failed', error);
  });
  instance.unref();
  (instance.stdin as typeof instance.stdin & { unref?: () => void })?.unref?.();
}

/** The child must be a POSIX process-group leader (spawn detached:true). （子は POSIX のプロセスグループリーダーである必要がある（spawn の detached:true で起動）） */
// 【補足】起動した子のプロセスグループ（PGID = 子の PID）を guard に登録する。
// guard が無い・壊れている場合は黙って何もしない（保護はベストエフォート）。
export function guardDetachedProcess(child: ChildProcess): void {
  const input = guard?.stdin;
  if (!input || input.destroyed || !child.pid) return;
  const pid = child.pid;
  input.write(`+${pid}\n`);
  // close 只通知守护重新检查进程组；重定向输出的后台子进程可能仍在运行。
  // （中国語コメントの訳）close は guard にプロセスグループの再確認を促すだけ。出力をリダイレクトした
  // バックグラウンドの孫プロセスがまだ動いている可能性があるため、ここで登録解除はしない。
  child.once('close', () => {
    if (!input.destroyed && !input.writableEnded) input.write(`-${pid}\n`);
  });
}

/** Release protection without adding a process-exit delay. （プロセス終了を遅らせずに保護を解除する） */
// 【補足】guard の stdin を閉じる → guard 側は 'end' を受けて登録済みグループを SIGKILL して終了する。
// つまり「保護の解除」= 「残っている子を片付けさせる合図」でもある。
export function stopDetachedProcessGuard(): void {
  if (!enabled) return;
  enabled = false;
  guard = undefined;
  for (const child of pendingGuards.keys()) {
    try {
      if (!child.stdin?.writableEnded) child.stdin?.end();
    } catch {
      /* Worker draining below can still wait for exit or kill. */
      // （訳）ここで失敗しても、下の Worker 用 drain 処理で終了待ちや kill ができる。
    }
  }
}

/** Worker hosts must reap children before ending their own event loop. （Worker ホストは自身のイベントループを終える前に子プロセスを回収しなければならない） */
// 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。2 回目以降の呼び出しは同じ Promise を返す。
export function drainDetachedProcessGuard(): Promise<void> {
  stopDetachedProcessGuard();
  return (drainTask ??= drainGuards());
}

async function drainGuards(): Promise<void> {
  // Include failed/replaced guards: clearing the current reference does not
  // mean its child has exited and been reaped by this Worker event loop.
  //
  // 日本語
  // 失敗した guard や置き換えられた guard も含める: 現在の参照を外しただけでは、その子プロセスが
  // 終了してこの Worker のイベントループに回収されたことにはならない。
  // 【補足】手順: 1 秒待って全 guard が終わればおしまい。終わらなければ SIGKILL を送り、
  // さらに 1 秒待っても終わらなければ例外を投げる。
  const children = [...pendingGuards.keys()];
  const exited = Promise.all(children.map((child) => pendingGuards.get(child)));
  const wait = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exited.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  if (await wait()) return;
  for (const child of children) {
    if (!pendingGuards.has(child) || !child.pid) continue;
    try {
      child.kill('SIGKILL');
    } catch {
      /* A kill error is not an exit event. */
      // （訳）kill のエラーは終了イベントではない（なので下でもう一度終了を待つ）。
    }
  }
  if (!(await wait()))
    throw new Error('Process guard did not exit after SIGKILL');
}
