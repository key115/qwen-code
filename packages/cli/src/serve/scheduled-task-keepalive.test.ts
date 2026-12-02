/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Storage,
  readCronTasks,
  SessionService,
  updateCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  startScheduledTaskKeepalive,
  rehydrateScheduledTaskSessions,
} from './scheduled-task-keepalive.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';

// 【補足】このファイルの役割: packages/cli/src/serve/scheduled-task-keepalive.ts を検証する。
// - startScheduledTaskKeepalive(): 定期 tick で、スケジュールタスクに紐付いたセッションへハートビートを送り、
//   ブリッジのアイドル回収（idle reaper）で閉じられないようにする。常駐していなければ再ロード（revive）し、
//   未紐付けタスクには専用セッションを作って紐付ける（bind）。server.ts でワークスペースごとに起動される。
// - rehydrateScheduledTaskSessions(): デーモン起動時に紐付きセッションを上限付き並列で一括ロードする。
// タスクファイルは一時ディレクトリ上の本物（updateCronTasks/readCronTasks）を使い、ブリッジはスタブで差し替えて
// 呼ばれ方（beats=ハートビート先、loads=ロード要求先）を記録する。

// 【補足】テスト用タスクのファクトリ。毎日 9:00 発火の繰り返しタスクを既定に、引数で一部を上書きする。
function task(over: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 't',
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
    ...over,
  };
}

describe('scheduled-task keepalive', () => {
  let scratch: string;
  let workspace: string;
  let beats: string[];
  let loads: string[];
  // 【補足】既定のブリッジスタブ。ハートビートとロード要求は記録し、それ以外（spawnOrAttach など）は
  // 想定外の呼び出しを検出するため例外を投げる。テストごとに必要なメソッドだけスプレッドで上書きして使う。
  const bridge = {
    recordHeartbeat: (id: string) => {
      beats.push(id);
    },
    loadSession: async (req: { sessionId: string }) => {
      loads.push(req.sessionId);
    },
    resumeSession: async (req: { sessionId: string }) => {
      loads.push(req.sessionId);
    },
    spawnOrAttach: async () => {
      throw new Error('spawnOrAttach not mocked');
    },
    closeSession: async () => {
      throw new Error('closeSession not mocked');
    },
    updateSessionMetadata: () => {
      throw new Error('updateSessionMetadata not mocked');
    },
  };

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-keepalive-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    // 【補足】ランタイム保存先を一時ディレクトリへ向け、実環境の ~/.qwen を汚さない。
    Storage.setRuntimeBaseDir(scratch);
    beats = [];
    loads = [];
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】ハートビートは紐付いたセッションごとに重複なく 1 回ずつ送られ、未紐付けタスクは対象外であること。
  // あわせて、読み込んだタスク一覧が onTasksRead コールバック（配信認可の登録などに使われる）に渡されることを確認する。
  it('heartbeats each distinct bound session, skipping unbound tasks', async () => {
    const onTasksRead = vi.fn();
    await updateCronTasks(workspace, () => [
      task({
        id: 'a',
        sessionId: 'sess-1',
        delivery: {
          kind: 'channel',
          target: {
            channelName: 'dingtalk',
            type: 'user',
            id: 'user-1',
          },
        },
      }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c', sessionId: 'sess-1' }), // same session as 'a' （'a' と同じセッション）
      task({ id: 'd' }), // unbound — no session to keep alive （未紐付け — 維持すべきセッションなし）
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
      onTasksRead,
    });
    await ka.tick();
    ka.stop();
    // Deduped to the distinct bound sessions; the unbound task is skipped.
    // 紐付いたセッションごとに重複排除され、未紐付けタスクはスキップされる。
    expect(beats.sort()).toEqual(['sess-1', 'sess-2']);
    expect(onTasksRead).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 'a', sessionId: 'sess-1' }),
      ]),
    );
  });

  it('skips heartbeat and revive for disabled tasks (keeps them reap-able)', async () => {
    // A disabled task's session is intentionally left for the idle reaper — the
    // keepalive must NOT heartbeat it (which would pin it resident) and must NOT
    // revive it. This guards the `enabled === false` filter: covers both a
    // user-disabled task and one disabled by archiving (`disabledByArchive`).
    //
    // 日本語
    // 無効化されたタスクのセッションは、意図的にアイドル回収に任せる ―― keepalive はそれにハートビートを送っては
    // ならず（常駐に固定してしまう）、復帰させてもならない。これは `enabled === false` のフィルターを守るテストで、
    // ユーザーが無効化したタスクとアーカイブで無効化されたタスク（`disabledByArchive`）の両方をカバーする。
    await updateCronTasks(workspace, () => [
      task({ id: 'on', sessionId: 'sess-live' }),
      task({
        id: 'off',
        sessionId: 'sess-archived',
        enabled: false,
        disabledByArchive: true,
      }),
      task({ id: 'off2', sessionId: 'sess-userdisabled', enabled: false }),
    ]);
    // Tripwire: heartbeating a disabled session would throw here, which the tick
    // then "recovers" from by attempting a revive — so a regression that stopped
    // filtering disabled tasks would surface in BOTH `beats` and `loads`.
    //
    // 日本語
    // 仕掛け線（tripwire）: 無効なセッションにハートビートを送るとここで例外になり、tick はそれを「回復」しようとして
    // 復帰を試みる ―― そのため、無効タスクのフィルタリングをやめてしまう退行は `beats` と `loads` の「両方」に現れる。
    const guarded = {
      recordHeartbeat: (id: string) => {
        if (id !== 'sess-live') {
          throw new Error(`unexpected heartbeat for disabled session ${id}`);
        }
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: guarded,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(beats).toEqual(['sess-live']); // only the enabled task's session （有効なタスクのセッションのみ）
    expect(loads).toEqual([]); // no revive attempted for any disabled session （無効なセッションには復帰を試みない）
  });

  it('does not heartbeat or revive a bound legacy `condition` task (never pinned)', async () => {
    // A legacy precondition task fails closed — the scheduler can never fire it,
    // so keepalive must not pin its session resident (no heartbeat) nor revive
    // it. The `condition` field predates the current DurableCronTask shape, so it
    // is attached off-type to model a task written by a pre-removal version.
    //
    // 日本語
    // 旧来の前提条件（precondition）付きタスクは安全側に倒して失敗扱いになる ―― スケジューラーはそれを決して発火できないので、
    // keepalive はそのセッションを常駐に固定（ハートビート）してはならず、復帰させてもならない。`condition` フィールドは
    // 現在の DurableCronTask の形より古いものなので、削除前のバージョンが書いたタスクを模すため型の外から付け足している。
    // 【補足】`as unknown as Partial<DurableCronTask>` は型チェックを意図的に迂回する二段キャスト。
    await updateCronTasks(workspace, () => [
      task({ id: 'live', sessionId: 'sess-live' }),
      task({
        id: 'legacy',
        sessionId: 'sess-legacy',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    const guarded = {
      recordHeartbeat: (id: string) => {
        if (id !== 'sess-live') {
          throw new Error(`unexpected heartbeat for legacy session ${id}`);
        }
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: guarded,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(beats).toEqual(['sess-live']); // only the fireable task's session （発火可能なタスクのセッションのみ）
    expect(loads).toEqual([]); // no revive attempted for the legacy task （旧来タスクには復帰を試みない）
  });

  // 【補足】未紐付けの旧来 condition タスクには、専用セッションを作って紐付ける処理（spawnOrAttach）を行わないこと。
  it('does not bind an unbound legacy `condition` task', async () => {
    await updateCronTasks(workspace, () => [
      task({
        id: 'legacy-unbound',
        prompt: 'guarded',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    let spawnCount = 0;
    const noSpawn = {
      ...bridge,
      spawnOrAttach: async () => {
        spawnCount++;
        return { sessionId: 'should-not-spawn' };
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: noSpawn,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawnCount).toBe(0);
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBeUndefined(); // still unbound （未紐付けのまま）
  });

  // 【補足】紐付き済みの旧来 condition タスクのセッションに、表示名の自動設定（updateSessionMetadata）を行わないこと。
  it('does not rename a bound legacy `condition` task', async () => {
    await updateCronTasks(workspace, () => [
      task({
        id: 'legacy-bound',
        sessionId: 'legacy-sess',
        prompt: 'guarded',
        condition: 'files_changed',
      } as unknown as Partial<DurableCronTask>),
    ]);
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const naming = {
      ...bridge,
      recordHeartbeat: () => {
        // Legacy tasks are excluded from the bound set, so no heartbeat should
        // be attempted for this session in the first place.
        // 旧来タスクは紐付き集合から除外されるので、そもそもこのセッションへのハートビートは試みられないはず。
        throw new Error('unexpected heartbeat for legacy session');
      },
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(names).toEqual([]); // legacy task is never renamed （旧来タスクは改名されない）
  });

  // 【補足】タスクが無ければ何もしない。また activeWork（tick 実行中か）が tick 中だけ true になり、
  // stop() を呼んでも実行中の tick は最後まで走り切って false に戻ることを確認する（停止処理が完了待ちに使う）。
  it('heartbeats nothing (and does not throw) when there are no tasks', async () => {
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    expect(ka.activeWork).toBe(false);
    const tick = ka.tick();
    expect(ka.activeWork).toBe(true);
    ka.stop();
    expect(ka.activeWork).toBe(true);
    await expect(tick).resolves.toBeUndefined();
    expect(ka.activeWork).toBe(false);
    expect(beats).toEqual([]);
  });

  // 【補足】ハートビートが失敗した（＝常駐していない）セッションは再ロード（resumeSession）され、その要求に
  // セッション作成時のメタデータ（sourceType/sourceId）が付くこと、他のセッションのハートビートは継続することを確認する。
  it('revives a non-resident session and keeps heartbeating siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const readMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockResolvedValue({
        sourceType: 'scheduled_task',
        sourceId: 'a',
      });
    const loadRequests: unknown[] = [];
    const reviving = {
      recordHeartbeat: (id: string) => {
        if (id === 'sess-1') throw new Error('not resident');
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        loadRequests.push(req);
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    // sess-1's heartbeat failed (reaper let it go) → reloaded to resume its
    // scheduler; sess-2 was resident and still got its heartbeat.
    // sess-1 のハートビートは失敗した（回収処理が手放した）→ スケジューラーを再開させるため再ロードされた。
    // sess-2 は常駐していたので、引き続きハートビートを受けた。
    expect(loads).toEqual(['sess-1']);
    expect(beats).toEqual(['sess-2']);
    expect(loadRequests).toEqual([
      {
        sessionId: 'sess-1',
        workspaceCwd: workspace,
        sourceType: 'scheduled_task',
        sourceId: 'a',
      },
    ]);
    readMetadata.mockRestore();
  });

  // 【補足】復帰（再ロード）が失敗しても例外は tick の外に漏れず、他セッションのハートビートに影響しないこと。
  it('a failed revive is swallowed and does not block siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const reviving = {
      recordHeartbeat: (id: string) => {
        if (id === 'sess-1') throw new Error('not resident');
        beats.push(id);
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        if (req.sessionId === 'sess-1') throw new Error('transcript gone');
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await expect(ka.tick()).resolves.toBeUndefined();
    ka.stop();
    expect(loads).toEqual(['sess-1']); // revive attempted despite failing （失敗するが復帰は試みられた）
    expect(beats).toEqual(['sess-2']); // sibling unaffected （他のセッションは影響なし）
  });

  // 【補足】復帰に失敗したセッションは指数バックオフの待機に入り、直後の tick では再試行しないこと
  // （トランスクリプトが永久に消えたセッションを毎回ロードし続けないため）。
  it('backs off a failing revive instead of retrying it every tick', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const reviving = {
      recordHeartbeat: () => {
        throw new Error('not resident');
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        throw new Error('transcript gone');
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick(); // revive fails → backoff set (~intervalMs) （復帰失敗 → バックオフ設定（約 intervalMs））
    await ka.tick(); // still within backoff → revive skipped （まだバックオフ中 → 復帰はスキップ）
    ka.stop();
    expect(loads).toEqual(['sess-1']); // only the first pass tried （試みたのは 1 回目だけ）
  });

  // 【補足】前回の復帰がタイムアウトしても、ロード自体は中断できず裏で走り続ける。その間はバックオフが切れても
  // 同じセッションに 2 本目のロードを重ねて起動しないこと（in-flight の重複防止）を確認する。
  it('does not spawn a duplicate revive while a prior one is still in flight', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    let releaseLoad: (() => void) | undefined;
    const reviving = {
      recordHeartbeat: () => {
        throw new Error('not resident');
      },
      resumeSession: async (req: { sessionId: string }) => {
        loads.push(req.sessionId);
        // Hang: loadSession isn't abortable, so it keeps running past the timeout.
        // 固まらせる: loadSession は中断できないので、タイムアウト後も走り続ける。
        await new Promise<void>((resolve) => {
          releaseLoad = resolve;
        });
      },
      spawnOrAttach: async () => {
        throw new Error('not mocked');
      },
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('not mocked');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: reviving,
      boundWorkspace: workspace,
      intervalMs: 5, // tiny backoff so it expires quickly （すぐ切れるよう極小のバックオフ）
      reviveTimeoutMs: 5, // revive times out fast, but the load keeps hanging （復帰はすぐタイムアウトするが、ロードは固まったまま）
    });
    await ka.tick(); // revive starts + times out at 5ms; load still hanging （復帰開始 → 5ms でタイムアウト。ロードは固まったまま）
    await new Promise((r) => setTimeout(r, 30)); // let the backoff expire （バックオフを切れさせる）
    await ka.tick(); // past backoff, but the load is still in flight → skip （バックオフは過ぎたが、ロードがまだ実行中 → スキップ）
    ka.stop();
    expect(loads).toEqual(['sess-1']); // no duplicate spawn （重複起動なし）
    releaseLoad?.(); // let the hung load settle (cleanup) （固まったロードを決着させる（後片付け））
  });

  // 【補足】reviveTimeoutMs を指定しない既定では、keepalive 側のタイムアウト（70 秒）がブリッジ側の復元期限（60 秒）より
  // 長いので、60 秒経過時点ではまだ tick が終わらない（ブリッジの期限を先取りして打ち切らない）ことを確認する。
  // vi.useFakeTimers() で偽の時計を使い、advanceTimersByTimeAsync で時間を進めている。
  it('does not preempt the default bridge restore deadline', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1' }),
      ]);
      let releaseLoad: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const restoring = {
        ...bridge,
        recordHeartbeat: () => {
          throw new Error('not resident');
        },
        resumeSession: async () => {
          markStarted?.();
          await new Promise<void>((resolve) => {
            releaseLoad = resolve;
          });
        },
      };
      const ka = startScheduledTaskKeepalive({
        bridge: restoring,
        boundWorkspace: workspace,
        intervalMs: 60_000,
      });
      let settled = false;
      const tick = ka.tick().finally(() => {
        settled = true;
      });
      await started;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      releaseLoad?.();
      await tick;
      ka.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】stop() は何度呼んでも安全（冪等）であること。
  it('stop() is idempotent', async () => {
    const ka = startScheduledTaskKeepalive({
      bridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    ka.stop();
    expect(() => ka.stop()).not.toThrow();
  });

  // 【補足】restoreSession コールバック（git worktree を考慮したセッション復元。server.ts から渡される）が指定されていれば、
  // 復帰はブリッジの生の resumeSession ではなくそちらを経由することを確認する。
  // 生の resume を呼ぶと worktree の復元が飛ばされるため、resumeSession は reject するよう仕込んである。
  it('revives through the worktree-aware restore callback when provided', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1', sessionOwnedByTask: false }),
    ]);
    const restoreSession = vi.fn().mockResolvedValue(undefined);
    const resumeSession = vi
      .fn()
      .mockRejectedValue(new Error('raw resume bypassed worktree restore'));
    const ka = startScheduledTaskKeepalive({
      bridge: {
        ...bridge,
        recordHeartbeat: () => {
          throw new Error('not resident');
        },
        resumeSession,
      },
      restoreSession,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    try {
      await ka.tick();
      expect(restoreSession).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        workspaceCwd: workspace,
      });
      expect(resumeSession).not.toHaveBeenCalled();
    } finally {
      ka.stop();
    }
  });

  // 【補足】負荷による受付拒否（SystemOverloadedError）は「本当の失敗」とは別扱いで、
  // (a) 失敗回数を増やしもリセットもせず、(b) 次の tick ですぐ再試行できることを、時刻を細かく制御して検証する。
  it('retries at the next tick after load refusals and keeps the failure count', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1', sessionOwnedByTask: false }),
      ]);
      // Phase-accurate cadence test:
      // 1. Seed one genuine failure (failures -> 1, backoff 1x interval).
      // 2. After that backoff elapses, hit two load refusals whose settle
      //    takes 40 ms. Advance to the NEXT tick's exact phase (intervalMs
      //    after tick start, i.e. intervalMs - 40 after settle): arming
      //    nextAttemptAt at `Date.now() + intervalMs` would skip a whole tick.
      // 3. Follow with a second genuine failure: keeping the seeded count
      //    raises failures 1 -> 2 (backoff 2x interval = 20_000 ms); resetting
      //    failures to 0 on a load refusal would only back off 1x (10_000 ms).
      //
      // 日本語
      // 周期の位相まで正確に確認するテスト:
      // 1. 本当の失敗を 1 回起こす（failures -> 1、バックオフはインターバルの 1 倍）。
      // 2. そのバックオフが過ぎた後、決着に 40 ms かかる負荷による拒否を 2 回起こす。「次の tick」のちょうどの位相
      //    （tick 開始から intervalMs 後、つまり決着から intervalMs - 40 後）まで進める: nextAttemptAt を
      //    `Date.now() + intervalMs` に設定してしまう実装だと、丸々 1 tick 飛ばしてしまう。
      // 3. 続けて 2 回目の本当の失敗を起こす: 1 回目の失敗回数が保たれていれば failures は 1 -> 2
      //    （バックオフはインターバルの 2 倍 = 20_000 ms）。負荷による拒否で failures を 0 にリセットする実装だと
      //    1 倍（10_000 ms）しかバックオフしない。
      // 【補足】restoreSession は呼ばれるたびに試行時刻を記録し、システム時刻を 40 ms 進め、outcomes の順に
      // 'genuine'（本当の失敗）/'load'（負荷拒否）/'ok'（成功）を返す。
      const attemptTimes: number[] = [];
      const outcomes: Array<'genuine' | 'load' | 'ok'> = [
        'genuine',
        'load',
        'load',
        'genuine',
        'ok',
      ];
      let step = 0;
      const restoreSession = vi.fn(async () => {
        attemptTimes.push(Date.now());
        vi.setSystemTime(Date.now() + 40);
        const outcome = outcomes[step++] ?? 'ok';
        if (outcome === 'load') {
          throw new SystemOverloadedError('cpu_load', 2.5, 20);
        }
        if (outcome === 'genuine') {
          throw new Error('transcript gone');
        }
        return undefined;
      });
      const ka = startScheduledTaskKeepalive({
        bridge: {
          ...bridge,
          recordHeartbeat: () => {
            throw new Error('not resident');
          },
        },
        restoreSession,
        boundWorkspace: workspace,
        intervalMs: 10_000,
      });
      ka.stop();
      // Tick 1 at T=0: genuine failure #1 (settles at T+40 -> nextAttemptAt T+10_040).
      // tick 1（T=0）: 本当の失敗 #1（T+40 に決着 → nextAttemptAt は T+10_040）。
      // 【補足】直前の ka.stop() はインターバルタイマーとファイル監視だけを止める（tick() 自体は呼べる）。
      // 自動 tick を止め、手動の tick() 呼び出しで時刻を完全に制御するため。
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(1);

      // Tick 2 at T=10_040 (past 1x backoff): load refusal #1 (settles T+10_080).
      // tick 2（T=10_040、1 倍のバックオフ経過後）: 負荷拒否 #1（T+10_080 に決着）。
      vi.setSystemTime(attemptTimes[0] + 10_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(2);

      // Tick 3 at exact next cadence (T+20_040 = tick2Start + 10_000, only
      // 9_960 ms after settle): load refusal #2 must NOT be skipped.
      // tick 3 はちょうど次の周期（T+20_040 = tick 2 開始 + 10_000、決着からは 9_960 ms 後しか経っていない）:
      // 負荷拒否 #2 はスキップされてはならない。
      vi.setSystemTime(attemptTimes[1] + 10_000);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(3);

      // Tick 4 at exact next cadence (tick3Start + 10_000): genuine failure #2
      // (settles at +40 ms; failures 1 -> 2 => backoff 20_000 ms).
      // tick 4 はちょうど次の周期（tick 3 開始 + 10_000）: 本当の失敗 #2
      // （+40 ms で決着。failures 1 -> 2 → バックオフ 20_000 ms）。
      vi.setSystemTime(attemptTimes[2] + 10_000);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(4);
      const secondGenuineAt = attemptTimes[3];

      // One interval + settle later (10_040 ms): still suppressed because
      // failures stayed at 1 through the load refusals and became 2 (20_000 ms).
      // 1 インターバル + 決着時間後（10_040 ms）: まだ抑止される。負荷拒否の間も failures は 1 のまま保たれ、
      // その後 2 になった（20_000 ms）ため。
      vi.setSystemTime(secondGenuineAt + 10_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(4);

      // Two intervals + settle later (20_040 ms): now allowed and succeeds.
      // 2 インターバル + 決着時間後（20_040 ms）: ここで許可され、成功する。
      vi.setSystemTime(secondGenuineAt + 20_040);
      await ka.tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(attemptTimes).toHaveLength(5);
      ka.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ここからは起動時の一括ロード rehydrateScheduledTaskSessions() のテスト。
  // restoreSession コールバックが指定されていれば、生の resumeSession ではなくそちらで復元されること。
  it('rehydrates through the worktree-aware restore callback when provided', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const restoreSession = vi.fn().mockResolvedValue(undefined);
    const resumeSession = vi
      .fn()
      .mockRejectedValue(new Error('raw resume bypassed worktree restore'));

    const res = await rehydrateScheduledTaskSessions({
      bridge: { resumeSession },
      restoreSession,
      boundWorkspace: workspace,
    });

    expect(res).toEqual({ loaded: ['sess-1'], failed: [] });
    expect(restoreSession).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: workspace,
    });
    expect(resumeSession).not.toHaveBeenCalled();
  });

  // 【補足】紐付いたセッションを重複なくロードし、未紐付けは飛ばすこと。各ロード要求にセッション作成時の
  // メタデータ（sourceType/sourceId、SessionService.readCreationMetadata をスパイで差し替え）が付くことも確認する。
  it('rehydrate loads each distinct bound session, skipping unbound', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c', sessionId: 'sess-1' }), // same session as 'a' （'a' と同じセッション）
      task({ id: 'd' }), // unbound （未紐付け）
    ]);
    const readMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockImplementation(async (sessionId) => ({
        sourceType: 'scheduled_task',
        sourceId: `task-for-${sessionId}`,
      }));
    const loaded: Array<{
      sessionId: string;
      sourceType?: string;
      sourceId?: string;
    }> = [];
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async (req) => {
          loaded.push(req);
        },
      },
      boundWorkspace: workspace,
    });
    expect(loaded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: 'sess-1',
          sourceType: 'scheduled_task',
          sourceId: 'task-for-sess-1',
        }),
        expect.objectContaining({
          sessionId: 'sess-2',
          sourceType: 'scheduled_task',
          sourceId: 'task-for-sess-2',
        }),
      ]),
    );
    expect(res.loaded.sort()).toEqual(['sess-1', 'sess-2']);
    expect(res.failed).toEqual([]);
    readMetadata.mockRestore();
  });

  // 【補足】トランスクリプトが消えたセッションは failed に記録して onError で通知し、他のセッションのロードは続けること。
  it('rehydrate records a gone session as failed but keeps loading siblings', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'gone' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const errors: string[] = [];
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async (req) => {
          if (req.sessionId === 'gone') throw new Error('missing transcript');
        },
      },
      boundWorkspace: workspace,
      onError: (sid) => errors.push(sid),
    });
    expect(res.loaded).toEqual(['sess-2']);
    expect(res.failed).toEqual(['gone']);
    expect(errors).toEqual(['gone']);
  });

  // 【補足】タスクが無ければブリッジを一切呼ばず、空の結果を返すこと。
  it('rehydrate is a no-op when there are no tasks', async () => {
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          throw new Error('should not be called');
        },
      },
      boundWorkspace: workspace,
    });
    expect(res).toEqual({ loaded: [], failed: [] });
  });

  // 【補足】負荷による受付拒否（SystemOverloadedError）は一時的なものなので、failed にも onError にも計上せずスキップすること
  // （後の keepalive の tick で復帰される）。
  it('skips load-admission refusals during rehydrate without recording failure or alerting', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
    ]);
    const onError = vi.fn();
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async ({ sessionId }) => {
          if (sessionId === 'sess-1') {
            throw new SystemOverloadedError('cpu_load', 3.0, 5);
          }
        },
      },
      boundWorkspace: workspace,
      onError,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(res.failed).toEqual([]);
    expect(res.loaded).toEqual(['sess-2']);
  });

  it('rehydrates in bounded batches, not all sessions at once', async () => {
    // Each loadSession forks a child; loading all (up to 50) at once would spike
    // the host. Seed more sessions than the concurrency cap and assert the
    // in-flight count never exceeds it.
    // loadSession はそれぞれ子プロセスを fork する。全部（最大 50）を一度にロードするとホストの負荷が跳ね上がる。
    // 同時実行上限より多いセッションを用意し、実行中の数が上限を決して超えないことを確認する。
    // 【補足】上限は scheduled-task-keepalive.ts の REHYDRATE_MAX_CONCURRENCY（4）。
    const many = Array.from({ length: 12 }, (_, i) =>
      task({ id: `t${i}`, sessionId: `s${i}` }),
    );
    await updateCronTasks(workspace, () => many);
    let inFlight = 0;
    let maxInFlight = 0;
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
        },
      },
      boundWorkspace: workspace,
    });
    expect(res.loaded).toHaveLength(12); // all still loaded （全件ロードはされる）
    expect(maxInFlight).toBeLessThanOrEqual(4); // but batched, never all at once （ただし分割され、一度に全部ではない）
  });

  it('completes the sweep even when loads hang past the timeout (never wedges)', async () => {
    // loadSession isn't abortable. If a worker awaited each hung load until it
    // truly settled, enough never-settling loads would pin every worker and the
    // whole boot sweep would never complete — later task sessions would never
    // rehydrate. The timeout must free the worker to drain the rest of the queue;
    // a hung load is recorded failed and left running in the background. This is
    // the regression guard for that pre-fix deadlock: with the old "await the
    // load after timeout" behavior this test would hang and time out.
    //
    // 日本語
    // loadSession は中断できない。もしワーカーが、固まった各ロードが本当に決着するまで待つと、決して決着しない
    // ロードが十分な数あれば全ワーカーが拘束され、起動時の一巡処理全体が永遠に終わらない ―― 後続のタスクの
    // セッションが再水和（rehydrate）されなくなる。タイムアウトでワーカーを解放し、キューの残りを処理させなければならない。
    // 固まったロードは failed として記録し、裏で走らせたままにする。これは修正前のデッドロックに対する回帰防止テストで、
    // 以前の「タイムアウト後もロードを待つ」挙動だとこのテストは固まってタイムアウトする。
    const many = Array.from({ length: 12 }, (_, i) =>
      task({ id: `t${i}`, sessionId: `s${i}` }),
    );
    await updateCronTasks(workspace, () => many);
    let started = 0;
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        // Never resolves — a genuinely hung, non-abortable load.
        // 決して解決しない ― 本当に固まった、中断不能なロード。
        resumeSession: () => {
          started++;
          return new Promise<void>(() => {});
        },
      },
      boundWorkspace: workspace,
      loadTimeoutMs: 20,
    });
    expect(res.failed).toHaveLength(12); // every session recorded failed... （全セッションが failed として記録され…）
    expect(res.loaded).toHaveLength(0);
    expect(started).toBe(12); // ...and every queued session was still attempted （…それでもキューの全セッションが試行された）
  });

  // 【補足】rehydrate でも既定タイムアウト（70 秒）がブリッジの復元期限（60 秒）を先取りしないこと。
  // 60 秒経過時点でまだ決着せず、ロード完了後に loaded として記録されることを偽タイマーで確認する。
  it('does not preempt the default bridge restore deadline during rehydrate', async () => {
    vi.useFakeTimers();
    try {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-1' }),
      ]);
      let releaseLoad: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const rehydrate = rehydrateScheduledTaskSessions({
        bridge: {
          resumeSession: async () => {
            markStarted?.();
            await new Promise<void>((resolve) => {
              releaseLoad = resolve;
            });
          },
        },
        boundWorkspace: workspace,
      });
      let settled = false;
      void rehydrate.finally(() => {
        settled = true;
      });
      await started;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(settled).toBe(false);
      releaseLoad?.();
      await expect(rehydrate).resolves.toEqual({
        loaded: ['sess-1'],
        failed: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】setTimeout が扱える最大値（2^31-1 ms）を超えるタイムアウトを指定すると、Node.js は 1 ms に丸めて
  // 即時発火してしまう。そこで上限超過時は監視タイマー自体を無効化し、ロードが正常に完了することを確認する。
  it('disables an overflowing rehydrate watchdog delay', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
    ]);
    const res = await rehydrateScheduledTaskSessions({
      bridge: {
        resumeSession: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      },
      boundWorkspace: workspace,
      loadTimeoutMs: 2_147_483_648,
    });
    expect(res).toEqual({ loaded: ['sess-1'], failed: [] });
  });

  // 【補足】未紐付けタスクには、tick で専用セッションを作成（spawnOrAttach、sessionScope: 'thread'）し、
  // プロンプトを表示名として自動設定（titleSource: 'auto'）し、タスクファイルに sessionId を書き戻すことを確認する。
  it('binds an unbound task to a dedicated session and writes sessionId to disk', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'unbound-1', prompt: 'check build' }),
    ]);
    const spawns: unknown[] = [];
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const binding = {
      ...bridge,
      spawnOrAttach: async (req: unknown) => {
        spawns.push(req);
        return { sessionId: 'new-sess-1' };
      },
      closeSession: async () => {},
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: binding,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toEqual({
      workspaceCwd: workspace,
      sessionScope: 'thread',
      sourceType: 'scheduled_task',
      sourceId: 'unbound-1',
    });
    expect(names).toHaveLength(1);
    expect(names[0]![0]).toBe('new-sess-1');
    expect(names[0]![1].displayName).toBe('check build');
    expect(names[0]![1].titleSource).toBe('auto');
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('new-sess-1');
  });

  // 【補足】タスクが所有するセッション（既定）は 1 度だけ自動命名し（2 回 tick しても 1 回）、
  // 呼び出し側が所有するセッション（sessionOwnedByTask: false）は改名しないことを確認する。
  it('renames task-owned sessions once without renaming caller-owned ones', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'bound-1', sessionId: 'existing-sess', prompt: 'lint' }),
      task({
        id: 'caller-bound',
        sessionId: 'caller-sess',
        sessionOwnedByTask: false,
      }),
    ]);
    const names: Array<
      [string, { displayName?: string; titleSource?: 'manual' | 'auto' }]
    > = [];
    const naming = {
      ...bridge,
      updateSessionMetadata: (
        id: string,
        m: { displayName?: string; titleSource?: 'manual' | 'auto' },
      ) => {
        names.push([id, m]);
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    await ka.tick();
    ka.stop();
    expect(names).toHaveLength(1);
    expect(names[0]![0]).toBe('existing-sess');
    expect(names[0]![1].displayName).toBe('lint');
    expect(names[0]![1].titleSource).toBe('auto');
  });

  // 【補足】無効化された未紐付けタスクにはセッションを作らないこと。
  it('does not bind disabled unbound tasks', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'disabled-unbound', enabled: false }),
    ]);
    let spawnCount = 0;
    const noSpawn = {
      ...bridge,
      spawnOrAttach: async () => {
        spawnCount++;
        return { sessionId: 'should-not-spawn' };
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: noSpawn,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(spawnCount).toBe(0);
  });

  // 【補足】命名（updateSessionMetadata）が失敗しても、紐付け（sessionId の書き戻し）は完了すること。
  it('still binds a task when updateSessionMetadata fails', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'name-fail', prompt: 'test prompt' }),
    ]);
    const naming = {
      ...bridge,
      spawnOrAttach: async () => ({ sessionId: 'bound-despite-naming-fail' }),
      closeSession: async () => {},
      updateSessionMetadata: () => {
        throw new Error('metadata service down');
      },
    };
    const ka = startScheduledTaskKeepalive({
      bridge: naming,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('bound-despite-naming-fail');
  });

  it('rolls back the spawned session when the task vanishes before write', async () => {
    // Seed an unbound task, then replace it with a different task between the
    // keepalive's read and the updateCronTasks callback — simulating a
    // concurrent delete. The spawned session must be closed AND its persisted
    // transcript removed.
    //
    // 日本語
    // 未紐付けタスクを用意し、keepalive の読み込みと updateCronTasks のコールバックの間に別のタスクへ置き換える ――
    // 並行削除を模している。作成されたセッションは閉じられ（close）、かつ永続化されたトランスクリプトも削除されなければならない。
    const closed: string[] = [];
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const rollbackBridge = {
      ...bridge,
      spawnOrAttach: async () => {
        // Simulate concurrent deletion: remove the task from disk right after
        // spawn returns (before updateCronTasks's read-modify-write).
        // 並行削除を模す: spawn が戻る直前（updateCronTasks の読み込み→変更→書き込みより前）に、ディスクからタスクを消す。
        await updateCronTasks(workspace, () => []);
        return { sessionId: 'orphan-sess' };
      },
      closeSession: async (id: string) => {
        closed.push(id);
      },
      markSessionCatalogChanged: vi.fn(),
      updateSessionMetadata: () => {},
    };
    await updateCronTasks(workspace, () => [
      task({ id: 'will-vanish', prompt: 'doomed' }),
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge: rollbackBridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(closed).toContain('orphan-sess');
    expect(removeSpy).toHaveBeenCalledWith('orphan-sess');
    // The persisted removal succeeded, so the catalog clock advances.
    // 永続化された削除が成功したので、セッションカタログの変更時刻（clock）が進む。
    expect(rollbackBridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    removeSpy.mockRestore();
  });

  it('rolls back when another process binds the task before write', async () => {
    // Another keepalive/process binds the same task between our spawn and
    // our updateCronTasks lock. Our spawned session must be rolled back.
    // 別の keepalive／プロセスが、こちらの spawn と updateCronTasks のロック取得の間に同じタスクを紐付ける。
    // こちらが作ったセッションはロールバックされなければならない。
    const closed: string[] = [];
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const raceBridge = {
      ...bridge,
      spawnOrAttach: async () => {
        // Simulate another process binding the task.
        // 別プロセスがタスクを紐付けたことを模す。
        await updateCronTasks(workspace, (list) =>
          list.map((t) =>
            t.id === 'raced' ? { ...t, sessionId: 'other-sess' } : t,
          ),
        );
        return { sessionId: 'our-orphan' };
      },
      closeSession: async (id: string) => {
        closed.push(id);
      },
      markSessionCatalogChanged: vi.fn(),
      updateSessionMetadata: () => {},
    };
    await updateCronTasks(workspace, () => [
      task({ id: 'raced', prompt: 'contested' }),
    ]);
    const ka = startScheduledTaskKeepalive({
      bridge: raceBridge,
      boundWorkspace: workspace,
      intervalMs: 60_000,
    });
    await ka.tick();
    ka.stop();
    expect(closed).toContain('our-orphan');
    // The persisted removal succeeded, so the catalog clock advances.
    // 永続化された削除が成功したので、セッションカタログの変更時刻（clock）が進む。
    expect(raceBridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    // The other process's sessionId is preserved.
    // 別プロセスの sessionId は保持される（上書きしない）。
    const tasks = await readCronTasks(workspace);
    expect(tasks[0]!.sessionId).toBe('other-sess');
    removeSpy.mockRestore();
  });

  it('a hung spawnOrAttach does not stall subsequent ticks', async () => {
    // spawnOrAttach is not abortable — if it hangs, the keepalive must time
    // out and move on so later ticks can still heartbeat/revive other
    // sessions. Use a tiny interval so the backoff expires fast.
    // spawnOrAttach は中断できない ―― 固まった場合、keepalive はタイムアウトして先へ進み、後の tick でも他の
    // セッションへのハートビート／復帰ができるようにしなければならない。バックオフがすぐ切れるよう極小のインターバルを使う。
    await updateCronTasks(workspace, () => [
      task({ id: 'hung', prompt: 'will hang' }),
      task({ id: 'ok', sessionId: 'healthy-sess', prompt: 'fine' }),
    ]);
    let releaseSpawn: (() => void) | undefined;
    const hungBridge = {
      ...bridge,
      spawnOrAttach: () =>
        new Promise<{ sessionId: string }>((resolve) => {
          releaseSpawn = () => resolve({ sessionId: 'late-sess' });
        }),
      closeSession: async () => {},
      updateSessionMetadata: () => {},
    };
    const ka = startScheduledTaskKeepalive({
      bridge: hungBridge,
      boundWorkspace: workspace,
      intervalMs: 50,
      spawnTimeoutMs: 50,
    });
    // First tick: spawn hangs → timeout fires → tick completes.
    // 最初の tick: spawn が固まる → タイムアウト発火 → tick 完了。
    await ka.tick();
    // healthy-sess should still get heartbeated despite the hung spawn.
    // spawn が固まっていても、healthy-sess にはハートビートが送られるはず。
    expect(beats).toContain('healthy-sess');
    ka.stop();
    // Clean up the hung spawn.
    // 固まった spawn を後片付けする。
    releaseSpawn?.();
  });

  // 【補足】タイムアウト後に遅れて spawn が成功したセッションは不要なので後片付けされるが、
  // closeSession の完了を待ってからトランスクリプトを削除（removeSession）すること（順序の保証）を確認する。
  // 閉じる前に削除すると、まだ動いている子プロセスがトランスクリプトを書き戻してしまう恐れがあるため。【推測】
  it('waits for close before deleting a late spawned transcript', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'hung', prompt: 'will resolve late' }),
    ]);
    let resolveSpawn!: (value: { sessionId: string }) => void;
    let finishClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const closeSession = vi.fn(() => closeGate);
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const ka = startScheduledTaskKeepalive({
      bridge: {
        ...bridge,
        spawnOrAttach: () =>
          new Promise<{ sessionId: string }>((resolve) => {
            resolveSpawn = resolve;
          }),
        closeSession,
      },
      boundWorkspace: workspace,
      intervalMs: 50,
      spawnTimeoutMs: 5,
    });

    await ka.tick();
    resolveSpawn({ sessionId: 'late-sess' });
    await vi.waitFor(() =>
      expect(closeSession).toHaveBeenCalledWith('late-sess'),
    );
    expect(removeSpy).not.toHaveBeenCalled();

    finishClose();
    await vi.waitFor(() => expect(removeSpy).toHaveBeenCalledWith('late-sess'));
    ka.stop();
    removeSpy.mockRestore();
  });

  // 【補足】rehydrate の onTasksRead で、チャネル配信（DingTalk 等への結果送信）付きタスクを配信認可ストア
  // （ChannelDeliveryAuthorizationStore）に登録すると、前回発火（lastFiredAt）より新しい発火時刻（ここでは + 1 分）の
  // 配信要求が認可（consume が true）されることを確認する。
  // server.ts では同様のコールバックで、スケジュール実行結果の外部チャネル配信を許可している。
  it('rehydration onTasksRead populates the authorization store for delivery-enabled tasks', async () => {
    const authorizations = new ChannelDeliveryAuthorizationStore();
    await updateCronTasks(workspace, () => [
      task({
        id: 'del-1',
        sessionId: 'sess-del',
        recurring: true,
        lastFiredAt: 1_700_000_000_000,
        delivery: {
          kind: 'channel',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      }),
      task({ id: 'no-del', sessionId: 'sess-plain' }),
    ]);

    const result = await rehydrateScheduledTaskSessions({
      bridge,
      boundWorkspace: workspace,
      onTasksRead: (tasks) => {
        for (const t of tasks) {
          if (!t.delivery || !t.sessionId) continue;
          authorizations.registerScheduledTask(workspace, {
            sessionId: t.sessionId,
            taskId: t.id,
            target: t.delivery.target,
            recurring: t.recurring,
            ...(typeof t.lastFiredAt === 'number'
              ? { lastFiredAt: t.lastFiredAt }
              : {}),
          });
        }
      },
    });

    expect(result.loaded).toContain('sess-del');
    const firedAt = 1_700_000_000_000 + 60_000;
    expect(
      authorizations.consume(workspace, {
        sessionId: 'sess-del',
        deliveryId: `del-1:${firedAt}`,
        source: 'scheduled',
        taskId: 'del-1',
        firedAt,
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      }),
    ).toBe(true);
  });
});
