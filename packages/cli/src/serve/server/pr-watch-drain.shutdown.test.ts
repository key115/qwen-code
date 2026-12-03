/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pr-watch-drain.ts のシャットダウン関連（PrWatchDrainState.idle() と
// stopPrWatch()）のユニットテスト。PR ウォッチの所有者（owner）レコードは「同時に 1 つの daemon だけが
// ウォッチを担当する」ための排他ファイルで、シャットダウン時は
//   1. タイマー停止 → 2. 実行中のティック・休眠セッション復元（restore）の完了待ち → 3. レコード解放
// の順で行わなければならない（早く解放すると後継 daemon と処理が重なり二重配信になる）。
// ここでは Promise の「ゲート」（resolve を外に取り出して任意のタイミングで開く）を使い、
// 処理途中の状態を作って idle()/stopPrWatch() が早すぎる解決・解放をしないことを確かめる。
// 本体の呼び出し元は packages/cli/src/serve/server/session-pr-refresh.ts（stopPrWatch）。
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
  stopPrWatch,
  type PrWatchDrainDeps,
  type PrWatchDrainState,
} from './pr-watch-drain.js';
import {
  claimPrWatchOwnershipSync,
  prWatchOwnerPath,
  readPrWatchStateSync,
  releaseOwnedPrWatchSync,
  writePrWatchStateSync,
  type PrWatchIdentity,
} from './pr-watch-store.js';

// 【補足】テスト共通のフィクスチャ: 監視対象 PR の識別子、保留エントリの配信キー、基準時刻。
const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};
const KEY = 'pr-state:owner/repo#42:ci_failure:aaa';
const T0 = '2026-11-08T00:00:00.000Z';

let dir: string;
let state: PrWatchDrainState;
let locks: PathMutexRegistry;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-shutdown-'));
  state = createPrWatchDrainState();
  locks = new PathMutexRegistry();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function runtime(): WorkspaceRuntime {
  return {
    workspaceCwd: '/ws',
    trusted: true,
    primary: false,
  } as unknown as WorkspaceRuntime;
}

function binding(): SessionPrBindingSummary {
  return {
    sessionId: 's1',
    workspaceCwd: '/ws',
    prs: [{ number: 42, url: 'https://github.com/owner/repo/pull/42' }],
  };
}

// 【補足】ウォッチファイルに ci_failure の保留（pending）エントリを 1 件書き込み、ドレインに配信対象を作る。
function seedPending(): void {
  writePrWatchStateSync(dir, identity, {
    pr: identity,
    observedAt: T0,
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    pending: [
      { type: 'ci_failure', key: KEY, summary: 'CI failing', detectedAt: T0 },
    ],
  });
}

// 【補足】ドレインの依存（PrWatchDrainDeps）の既定スタブ。セッションは常にライブ、受付は成功、
// 自分の push 台帳は無し（undefined）。overrides で一部だけ差し替えられる。
function makeDeps(overrides: Partial<PrWatchDrainDeps> = {}): PrWatchDrainDeps {
  return {
    watchDir: dir,
    locks,
    scanBindings: async () => ({ bindings: [binding()], partial: false }),
    resolveRuntime: () => runtime(),
    isSessionLive: () => true,
    wakeSession: async () => ({ kind: 'unavailable' }),
    admitPrompt: async () => ({ deduplicated: false }),
    readPushedHeads: async () => undefined,
    now: () => Date.parse(T0) + 60_000,
    log: () => {},
    ...overrides,
  };
}

// 【補足】isSessionLive を false にしてセッションを「休眠」扱いにし、wakeSession（復元）を
// ゲートが開くまで保留させる。ドレインは復元を待たずに発行（off-tick restore）するので、
// state.restoring に 1 件残った状態を作れる。
/** A restore held open until the returned gate is opened. （返されたゲートが開かれるまで保留される復元） */
function gatedWake(): { deps: Partial<PrWatchDrainDeps>; open: () => void } {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open,
    deps: {
      isSessionLive: () => false,
      wakeSession: () =>
        gate.then(() => ({
          kind: 'restored' as const,
          release: async () => {},
        })),
    },
  };
}

// 【補足】PrWatchDrainState.idle(): 実行中のティックも復元も無くなったときに解決される Promise。
// stopPrWatch がレコード解放前にこれを待つ。
describe('PrWatchDrainState.idle', () => {
  it('resolves immediately when nothing is in flight', async () => {
    await expect(state.idle()).resolves.toBeUndefined();
  });

  // 【補足】scanBindings をゲートで止めてティックを実行中のままにし、idle() が先に解決しないことを確認する。
  // await Promise.resolve() はマイクロタスクを 1 回進めるための待機。
  it('waits for a running tick', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const deps = makeDeps({
      scanBindings: () => gate.then(() => ({ bindings: [], partial: false })),
    });
    const tick = runPrWatchDrainTick([runtime()], deps, state);
    let settled = false;
    const idle = state.idle().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    open();
    await tick;
    await idle;
    expect(settled).toBe(true);
  });

  it('waits for an off-tick restore and resolves once it settles', async () => {
    seedPending();
    const wake = gatedWake();
    const deps = makeDeps(wake.deps);
    await runPrWatchDrainTick([runtime()], deps, state);
    expect(state.restoring.size).toBe(1);
    let settled = false;
    const idle = state.idle().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    wake.open();
    await idle;
    expect(settled).toBe(true);
    expect(state.restoring.size).toBe(0);
  });

  it('does not wait on an admitted mark left by a failed recording write', async () => {
    // That mark is a retry the next owner performs, not work in flight;
    // waiting on it would hold shutdown open forever.
    // 日本語: そのマークは次の所有者が行う再試行であって、処理中の作業ではない。
    // それを待つとシャットダウンが永遠に終わらなくなる。
    state.inFlight.set(KEY, { sessionId: 's1', admitted: true, group: null });
    await expect(state.idle()).resolves.toBeUndefined();
  });

  it('does not settle at tick end while a restore is still in flight', async () => {
    // A restore is dispatched, then a second tick runs and ends. settleIfIdle
    // fires at that tick's end with the restore still in flight and must not
    // resolve — idle()'s fast-path check cannot cover this, because the waiter
    // was registered while both were active.
    // 日本語: 復元を発行した後、2 つ目のティックが走って終わる。そのティック終了時に settleIfIdle が
    // 呼ばれるが、復元はまだ処理中なので解決してはならない。待機者は両方が動いている間に登録されたため、
    // idle() の即時判定（fast path）ではこのケースを確認できない。
    seedPending();
    const wake = gatedWake();
    await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
    expect(state.restoring.size).toBe(1);
    let openScan: () => void = () => {};
    const scanGate = new Promise<void>((resolve) => {
      openScan = resolve;
    });
    const second = runPrWatchDrainTick(
      [runtime()],
      makeDeps({
        scanBindings: () =>
          scanGate.then(() => ({ bindings: [], partial: false })),
      }),
      state,
    );
    await Promise.resolve();
    let settled = false;
    const idle = state.idle().then(() => {
      settled = true;
    });
    openScan();
    await second;
    await Promise.resolve();
    // The tick ended but the restore has not: still not idle.
    // 日本語: ティックは終わったが復元は終わっていない: まだ idle ではない。
    expect(settled).toBe(false);
    wake.open();
    await idle;
    expect(settled).toBe(true);
  });

  it('does not settle at restore end while another tick is still running', async () => {
    seedPending();
    const wake = gatedWake();
    await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
    expect(state.restoring.size).toBe(1);
    // A second tick is now in flight, parked on its scan.
    // 日本語: 2 つ目のティックが実行中で、スキャンで止まっている。
    let openScan: () => void = () => {};
    const scanGate = new Promise<void>((resolve) => {
      openScan = resolve;
    });
    const second = runPrWatchDrainTick(
      [runtime()],
      makeDeps({
        scanBindings: () =>
          scanGate.then(() => ({ bindings: [], partial: false })),
      }),
      state,
    );
    await Promise.resolve();
    let settled = false;
    const idle = state.idle().then(() => {
      settled = true;
    });
    wake.open();
    await vi.waitFor(() => expect(state.restoring.size).toBe(0));
    await Promise.resolve();
    // The restore settled but the second tick has not: still not idle.
    // 日本語: 復元は終わったが 2 つ目のティックは終わっていない: まだ idle ではない。
    expect(settled).toBe(false);
    openScan();
    await second;
    await idle;
    expect(settled).toBe(true);
  });

  // 【補足】idle() の待機者は Set で管理され、解決時に全員がまとめて解決されることを確認する。
  it('settles every waiter, not just the first', async () => {
    const wake = gatedWake();
    seedPending();
    await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
    const all = Promise.all([state.idle(), state.idle(), state.idle()]);
    wake.open();
    await expect(all).resolves.toHaveLength(3);
  });
});

// 【補足】stopPrWatch(): タイマー停止 → 作業完了待ち（タイムアウト付き）→ 所有者レコード解放、の順序と、
// 「解放してはいけない」各ケース（作業が残っている、他人のレコード、読めないレコード）を検証する。
describe('stopPrWatch', () => {
  // 【補足】最初にタイマーが止められ、所有していたレコードが削除されてログが出ること。
  it('stops the timer and releases the record once idle', async () => {
    expect(claimPrWatchOwnershipSync(dir, () => {}).kind).toBe('claimed');
    const order: string[] = [];
    const logs: string[] = [];
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => order.push('stop'),
      log: (m) => {
        logs.push(m);
        order.push('log');
      },
    });
    expect(order[0]).toBe('stop');
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
    expect(logs.some((l) => l.includes('released the owner record'))).toBe(
      true,
    );
  });

  it('keeps the record until an in-flight restore settles', async () => {
    claimPrWatchOwnershipSync(dir, () => {});
    seedPending();
    const wake = gatedWake();
    await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
    const stopped = stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      timeoutMs: 5_000,
    });
    // A macrotask, not a microtask: one microtask turn is too early to observe
    // a release that must not happen, which would make the assertion vacuous.
    // 日本語: マイクロタスクではなくマクロタスク（setImmediate）で待つ: マイクロタスク 1 回では
    // 「起きてはならない解放」を観測するには早すぎ、アサーションが無意味になる。
    await new Promise((resolve) => setImmediate(resolve));
    // Still in flight: releasing now would let a successor overlap.
    // 日本語: まだ処理中: 今解放すると後継者と重なってしまう。
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    wake.open();
    await stopped;
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
  });

  it('keeps the record until the claim-holding tick settles', async () => {
    // Drain-idle alone is not enough: the observation holds the claim without
    // ever entering a drain tick.
    // 日本語: ドレインが idle というだけでは不十分: 観測側はドレインティックに入らずに所有権を保持している。
    // 【補足】waitForTick は観測ティック（session-pr-refresh.ts 側）の完了を待つためのフック。
    claimPrWatchOwnershipSync(dir, () => {});
    let openTick: () => void = () => {};
    const tickGate = new Promise<void>((resolve) => {
      openTick = resolve;
    });
    const stopped = stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      waitForTick: () => tickGate,
      timeoutMs: 5_000,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    openTick();
    await stopped;
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
  });

  // 【補足】ティックがシャットダウンの待ち時間（timeoutMs）を超えた場合は、レコードを残してログを出す。
  it('keeps the record when the tick outlasts the shutdown wait', async () => {
    claimPrWatchOwnershipSync(dir, () => {});
    const logs: string[] = [];
    let openTick: () => void = () => {};
    const tickGate = new Promise<void>((resolve) => {
      openTick = resolve;
    });
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      waitForTick: () => tickGate,
      timeoutMs: 20,
      log: (m) => logs.push(m),
    });
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    expect(logs.some((l) => l.includes('keeping the owner record'))).toBe(true);
    openTick();
  });

  it('keeps the record on timeout rather than letting a successor overlap', async () => {
    claimPrWatchOwnershipSync(dir, () => {});
    seedPending();
    const wake = gatedWake();
    const logs: string[] = [];
    await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      timeoutMs: 20,
      log: (m) => logs.push(m),
    });
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    expect(logs.some((l) => l.includes('keeping the owner record'))).toBe(true);
    // The pending entry is untouched: the successor resumes it.
    // 日本語: 保留エントリには手を付けない: 後継者がそれを再開する。
    const stored = readPrWatchStateSync(dir, identity);
    expect(stored.kind).toBe('state');
    wake.open();
    await vi.waitFor(() => expect(state.restoring.size).toBe(0));
  });

  // 【補足】自分が所有権を取っていない（claim していない）なら、何も解放せずログも出さない。
  it('releases nothing when this daemon never claimed', async () => {
    const logs: string[] = [];
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      log: (m) => logs.push(m),
    });
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
    expect(logs).toEqual([]);
  });

  it('leaves a foreign owner record alone', async () => {
    claimPrWatchOwnershipSync(dir, () => {});
    // A record this machine cannot verify blocks the claim and must survive
    // our shutdown: it is not ours to remove.
    // 日本語: このマシンで検証できないレコードは所有権の取得を妨げ、こちらのシャットダウン後も
    // 残らなければならない: 削除するのは自分の役目ではない。
    // 【補足】procStart（プロセス開始時刻のトークン）を別の値にして「他の起動のプロセス」を装っている。
    writeFileSync(
      prWatchOwnerPath(dir),
      JSON.stringify({
        pid: process.pid,
        procStart: 'foreign-boot:0',
        startedAt: new Date().toISOString(),
      }),
    );
    await stopPrWatch({ state, watchDir: dir, stopTimer: () => {} });
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
  });

  it('refuses a foreign PID namespace even when the process token matches', async () => {
    // The token really is this process's, so `isSameProcess` accepts it — and
    // where no token is readable (macOS/Windows) it degrades to PID liveness.
    // The claim still refuses the record, so the release must apply the claim's
    // identity rule too. Reproduces on every platform, not just those two.
    // 日本語: トークンは本当にこのプロセスのものなので `isSameProcess` は受け入れる — また
    // トークンが読めない環境（macOS/Windows）では PID の生存確認に縮退する。それでも所有権の取得は
    // このレコードを拒否するので、解放側も取得側と同じ同一性ルールを適用しなければならない。
    // これら 2 つの OS に限らず、すべてのプラットフォームで再現する。
    // 【補足】pidNs は PID 名前空間（Linux のコンテナ等で PID が別空間になる仕組み）の識別子。
    expect(claimPrWatchOwnershipSync(dir, () => {}).kind).toBe('claimed');
    const ownerPath = prWatchOwnerPath(dir);
    const record = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
      pidNs?: number | null;
    };
    writeFileSync(
      ownerPath,
      JSON.stringify({ ...record, pidNs: (record.pidNs ?? 0) + 1 }),
    );
    expect(claimPrWatchOwnershipSync(dir, () => {}).kind).toBe('blocked');
    expect(releaseOwnedPrWatchSync(dir)).toBe('foreign');
    expect(existsSync(ownerPath)).toBe(true);
  });

  it('refuses a record held by another live process', async () => {
    // The PID comparison is load-bearing on its own. With no process token
    // recorded — the macOS/Windows shape — liveness alone accepts any live
    // PID, so nothing else in the release path stops it.
    // 日本語: PID の比較はそれ単体で重要な役割を担う。プロセストークンが記録されていない場合
    // （macOS/Windows の形）、生存確認だけではどの生存 PID も受け入れてしまい、解放経路で他に止めるものが無い。
    // 【補足】実際に子プロセス（node -e）を起動して「別の生存プロセス」の PID を用意し、finally で必ず kill する。
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      { stdio: 'ignore' },
    );
    try {
      const pid = child.pid;
      expect(pid).toBeTypeOf('number');
      expect(pid).not.toBe(process.pid);
      const ownerPath = prWatchOwnerPath(dir);
      writeFileSync(
        ownerPath,
        JSON.stringify({
          pid,
          procStart: null,
          startedAt: new Date().toISOString(),
        }),
      );
      expect(releaseOwnedPrWatchSync(dir)).toBe('foreign');
      expect(existsSync(ownerPath)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('logs a refused release but stays silent when it never claimed', async () => {
    // An operator has to be able to tell "released", "kept — work in flight",
    // "kept — release refused" and "never claimed" apart.
    // 日本語: 運用者は「解放した」「残した — 処理中の作業あり」「残した — 解放拒否」「そもそも取得していない」
    // を区別できなければならない。
    const logs: string[] = [];
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      log: (m) => logs.push(m),
    });
    expect(logs).toEqual([]);

    claimPrWatchOwnershipSync(dir, () => {});
    writeFileSync(
      prWatchOwnerPath(dir),
      JSON.stringify({
        pid: process.pid,
        procStart: 'foreign-boot:0',
        startedAt: new Date().toISOString(),
      }),
    );
    logs.length = 0;
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      log: (m) => logs.push(m),
    });
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    expect(logs).toEqual([
      'PR watch: shutdown finished but kept the owner record (foreign)',
    ]);
  });

  it('reports an unreadable owner record rather than a clean release', async () => {
    claimPrWatchOwnershipSync(dir, () => {});
    writeFileSync(prWatchOwnerPath(dir), '{ not json', 'utf8');
    const logs: string[] = [];
    await stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      log: (m) => logs.push(m),
    });
    expect(logs).toEqual([
      'PR watch: shutdown finished but kept the owner record (unreadable)',
    ]);
  });

  it('waits for a restore the tick dispatches after shutdown began', async () => {
    // Shutdown lands mid-observation: drain-idle is already true, and the tick
    // then enters a drain and dispatches a restore that outlives it. Sampling
    // the two arms in parallel releases the record while that restore is still
    // admitting; drain-idle has to be sampled after the tick ends.
    // 日本語: シャットダウンが観測の途中に来る: ドレインは既に idle で、その後ティックがドレインに入り、
    // 自分より長生きする復元を発行する。2 つの待機を並列にサンプリングすると、その復元がまだ受付中なのに
    // レコードを解放してしまう。ドレインの idle はティック終了後にサンプリングしなければならない。
    claimPrWatchOwnershipSync(dir, () => {});
    seedPending();
    const wake = gatedWake();
    let openTick: () => void = () => {};
    const tickGate = new Promise<void>((resolve) => {
      openTick = resolve;
    });
    const stopped = stopPrWatch({
      state,
      watchDir: dir,
      stopTimer: () => {},
      waitForTick: async () => {
        await tickGate;
        // The tick's drain runs to completion, leaving a restore in flight.
        // 日本語: ティックのドレインは最後まで走り、復元を 1 件処理中のまま残す。
        await runPrWatchDrainTick([runtime()], makeDeps(wake.deps), state);
      },
      timeoutMs: 5_000,
    });
    let released = false;
    void stopped.then(() => {
      released = true;
    });
    openTick();
    await vi.waitFor(() => expect(state.restoring.size).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(released).toBe(false);
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    wake.open();
    await stopped;
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
  });
});
