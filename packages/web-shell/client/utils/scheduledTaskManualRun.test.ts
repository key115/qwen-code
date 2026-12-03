import { describe, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  createScheduledTaskCancellation,
  runScheduledTaskManually,
} from './scheduledTaskManualRun';

// 【補足】このファイルの役割: utils/scheduledTaskManualRun.ts の runScheduledTaskManually() のテスト。
// スケジュールタスク（cron で定期/単発実行されるプロンプト）を、ユーザーが画面
// （components/dialogs/ScheduledTasksDialog.tsx）から「今すぐ実行」したときの処理。
// 手元の task は古いスナップショットかもしれないため、次の手順で安全に実行する:
//   1. listScheduledTasks で最新版（fresh）を取り直し、同じ id・同じ sessionId のものが「ちょうど 1 件」あるか確認
//   2. assertScheduledTaskOwnerSelection でセッション所有者の選択がサポートされているか確認
//   3. 過負荷で手動実行を拒否すべきか（shouldRefuseManualRun）確認
//   4. タスク種別で分岐:
//      - per_run（実行ごとに新しい子セッション）: デーモンの runScheduledTask だけ呼ぶ（onRunPrompt は呼ばない）
//      - recurring（繰り返し・既存セッション）: 先に onRunPrompt でプロンプトを投入し、成功したら runScheduledTask で
//        「実行した」と記録する（投入失敗時に偽の実行記録を残さないため）。投入直前（beforeDispatch）に再検証する
//      - one-shot（単発・既存セッション）: 先に runScheduledTask で消費（予定時刻に二重実行されないよう）してから投入
// 非同期処理の途中で状況が変わる（タスク削除・画面の切り替え・所有者変更）ことへの防御が多く、
// 各テストは「待機中の Promise を手動で解放する」手法で、その割り込みタイミングを再現している。
// ハンドラーの意味:
//   - isCurrent: 呼び出し元の UI スコープ（ワークスペース等）がまだ有効か
//   - isStale: タスク/所有者の削除が確定したか
//   - isOwnerCurrent: 単発タスクの元の SDK 所有者（セッションクライアント）がまだ有効か
//   - isDirectDispatchCurrent: per_run のデーモン直接実行経路がまだ有効か
// 第 4 引数 `(key) => key` は翻訳関数 t のスタブ（翻訳キーをそのまま返す）。

// 【補足】テスト用のスケジュールタスクを作るファクトリー。既定は「繰り返し・有効・persistent モード・session-a 所属」。
function makeTask(
  overrides: Partial<DaemonScheduledTask> = {},
): DaemonScheduledTask {
  return {
    id: 'shared-id',
    name: null,
    cron: '0 9 * * *',
    prompt: 'PROMPT_A',
    recurring: true,
    enabled: true,
    createdAt: 0,
    lastFiredAt: null,
    nextRunAt: null,
    sessionId: 'session-a',
    sessionMode: 'persistent',
    runs: [],
    workspaceId: 'ws-a',
    workspaceCwd: '/workspace/a',
    ...overrides,
  };
}

describe('runScheduledTaskManually owner matching', () => {
  // 【補足】最新一覧で同じ id のタスクが別セッションのものしかない、または同じ所有者で複数件ある場合は、
  // どれを実行すべきか確定できないので実行を拒否し、一覧を再読み込み（reload）してエラーを出す。
  it.each([
    [
      'a different session',
      [makeTask({ sessionId: 'session-b', prompt: 'PROMPT_B' })],
    ],
    ['multiple records for one owner', [makeTask(), makeTask()]],
  ])('refuses a same-id fresh record matching %s', async (_label, tasks) => {
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue(tasks),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn();
    const onError = vi.fn();
    const reload = vi.fn();

    await runScheduledTaskManually(
      makeTask(),
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload,
        onError,
      },
    );

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });

  // 【補足】所有者選択の確認が失敗（例: デーモンが未対応）したら、プロンプト投入も記録もせずにエラー報告する。
  it('checks owner selection before admitting a recurring prompt', async () => {
    const task = makeTask();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi
        .fn()
        .mockRejectedValue(new Error('owner selection unsupported')),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.assertScheduledTaskOwnerSelection).toHaveBeenCalledWith(
      'session-a',
    );
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'owner selection unsupported' }),
      'scheduledTasks.error.runFailed',
    );
  });

  // 【補足】所有者確認（能力のネゴシエーション）を待っている間にタスクが削除された場合の割り込みテスト。
  // assertScheduledTaskOwnerSelection を未解決の Promise にしておき、その間に deleted=true にしてから解放する。
  // 削除はユーザー自身の操作なので、エラーも出さずに静かに中止すること。
  it('does not admit a prompt after deletion during capability negotiation', async () => {
    const task = makeTask();
    let releaseCapability!: () => void;
    let deleted = false;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseCapability = resolve;
          }),
      ),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    const running = runScheduledTaskManually(
      task,
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload: vi.fn(),
        onError,
        isStale: () => deleted,
      },
    );
    await vi.waitFor(() =>
      expect(actions.assertScheduledTaskOwnerSelection).toHaveBeenCalledOnce(),
    );
    deleted = true;
    releaseCapability();
    await running;

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】繰り返しタスクで、プロンプト投入（onRunPrompt）の完了を待つ間に削除が確定したら、実行記録はしない。
  // 削除されていなければ 1 回記録する。また onRunPrompt の第 4 引数（再生時の受け付けガード）が
  // 削除状態をそのまま反映することも確認する。mock.calls[0]?.[3] は「1 回目の呼び出しの 4 番目の引数」。
  it.each([
    { deleted: true, expectedRecordings: 0 },
    { deleted: false, expectedRecordings: 1 },
  ])(
    'checks confirmed deletion ($deleted) after recurring prompt resolution before recording',
    async ({ deleted, expectedRecordings }) => {
      const task = makeTask();
      let stale = false;
      let releaseAdmission!: () => void;
      const admission = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn().mockReturnValue(admission);
      const onError = vi.fn();

      const running = runScheduledTaskManually(
        task,
        actions,
        onRunPrompt,
        (key) => key,
        {
          reload: vi.fn(),
          onError,
          isStale: () => stale,
        },
      );
      await vi.waitFor(() => expect(onRunPrompt).toHaveBeenCalledOnce());
      stale = deleted;
      releaseAdmission();
      await running;

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(
        expectedRecordings,
      );
      const replayGuard = onRunPrompt.mock.calls[0]?.[3] as
        | (() => boolean)
        | undefined;
      expect(replayGuard?.()).toBe(deleted);
      expect(onRunPrompt).toHaveBeenCalledWith(
        'PROMPT_A',
        'session-a',
        '/workspace/a',
        expect.any(Function),
        expect.any(Function),
      );
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】再生ガードに渡すのは「削除確定（isStale）」だけで、isCurrent（UI スコープ）は含めない。
  // 投入後に画面スコープが外れても、既に受け付けたプロンプトは取り消さず記録まで行う。
  it('passes only confirmed deletion as the replay admission guard', async () => {
    const task = makeTask();
    let current = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const isStale = vi.fn().mockReturnValue(false);
    const onRunPrompt = vi.fn(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale,
    });

    expect(onRunPrompt.mock.calls[0]?.[3]).toBe(isStale);
    expect(isStale()).toBe(false);
    expect(actions.runScheduledTask).toHaveBeenCalledExactlyOnceWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
  });

  // 【補足】isStale が渡されない場合でも、投入直前（beforeDispatch）に HTTP で一覧を取り直す再検証は行う。
  // ここでは onRunPrompt の中でリモート側のタスクを消してから beforeDispatch を呼び、
  // 2 回目の一覧取得で消えていることを検出して AbortError で中止・記録なし・エラー報告になることを確認する。
  it('retains HTTP revalidation when confirmed deletion is omitted', async () => {
    const task = makeTask();
    let remoteTask: DaemonScheduledTask | undefined = task;
    const actions = {
      listScheduledTasks: vi.fn(async () => (remoteTask ? [remoteTask] : [])),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onError = vi.fn();
    const onRunPrompt = vi.fn(
      async (
        _prompt: string,
        _sessionId: string | null,
        _workspaceCwd?: string,
        taskIsStale?: () => boolean,
        beforeDispatch?: () => void | Promise<void>,
      ) => {
        expect(taskIsStale?.()).toBe(false);
        remoteTask = undefined;
        await beforeDispatch?.();
      },
    );

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2);
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AbortError' }),
      'scheduledTasks.error.runFailed',
    );
  });

  // 【補足】（R22 はレビュー指摘の番号と思われる【推測】）受け付け済みの繰り返し実行は、
  // その後に所有者（UI スコープ）が変わっても記録すること。記録しないと実行したのに履歴が残らない。
  it('R22 records an admitted recurring run after an owner change', async () => {
    const task = makeTask();
    let current = true;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn().mockImplementation(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale: () => false,
    });

    expect(actions.runScheduledTask).toHaveBeenCalledExactlyOnceWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
  });

  // 【補足】繰り返しタスクの投入失敗時のエラー報告の切り分け:
  //   - 通常のエラーでスコープ有効 → 報告する
  //   - AbortError でスコープも外れた（画面が切り替わった）→ 報告しない（もう見ていない画面のエラーは雑音）
  //   - createScheduledTaskCancellation（実行先の差し替えによる意図的な取り消し）→ スコープ有効でも報告しない
  // いずれの場合も実行記録はしない。
  it.each([
    { error: new Error('admission failed'), current: true, reported: true },
    {
      error: new DOMException('target changed', 'AbortError'),
      current: false,
      reported: false,
    },
    {
      error: createScheduledTaskCancellation('runtime replaced'),
      current: true,
      reported: false,
    },
  ])(
    'reports recurring admission failure with cancellation isolation ($reported)',
    async ({ error, current, reported }) => {
      const task = makeTask();
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn(),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onError = vi.fn();
      let scopeCurrent = true;
      const onRunPrompt = vi.fn(async () => {
        scopeCurrent = current;
        throw error;
      });

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => scopeCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).not.toHaveBeenCalled();
      if (reported) {
        expect(onError).toHaveBeenCalledExactlyOnceWith(
          error,
          'scheduledTasks.error.runFailed',
        );
      } else {
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】投入直前の再検証（2 回目の listScheduledTasks）が待たされている間に、呼び出し元のスコープが
  // 外れたかどうかで結果が変わることを確認する。外れていれば beforeDispatch が例外を投げて投入されない
  // （admitted=0）。mockResolvedValueOnce / mockImplementationOnce で 1 回目と 2 回目の応答を変えている。
  it.each([
    { remainsCurrent: true, admissions: 1, recordings: 1 },
    { remainsCurrent: false, admissions: 0, recordings: 0 },
  ])(
    'checks caller scope across queued revalidation ($remainsCurrent)',
    async ({ remainsCurrent, admissions, recordings }) => {
      const task = makeTask();
      let current = true;
      let releaseRevalidation!: () => void;
      const revalidation = new Promise<void>((resolve) => {
        releaseRevalidation = resolve;
      });
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockImplementationOnce(async () => {
            await revalidation;
            return [task];
          }),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      let admitted = 0;
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
        admitted += 1;
      });
      const onError = vi.fn();

      const running = runScheduledTaskManually(
        task,
        actions,
        onRunPrompt,
        (key) => key,
        {
          reload: vi.fn(),
          onError,
          isCurrent: () => current,
          isStale: () => false,
        },
      );
      await vi.waitFor(() => expect(onRunPrompt).toHaveBeenCalledOnce());
      current = remainsCurrent;
      releaseRevalidation();
      await running;

      expect(admitted).toBe(admissions);
      expect(actions.runScheduledTask).toHaveBeenCalledTimes(recordings);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】単発タスクの投入中は、同じセッションを読み直すことで SDK のクライアントインスタンスが
  // 入れ替わる（isOwnerCurrent が false になる）のが正常な流れ。これでは中止せず（taskIsStale は false）、
  // 一方で UI スコープ自体が変わった場合は中止（taskIsStale が true）になることを確認する。
  it('allows bound one-shot admission across a same-session SDK reload while still rejecting scope changes', async () => {
    const task = makeTask({ recurring: false });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    let ownerCurrent = true;
    let scopeCurrent = true;
    const onError = vi.fn();
    const onOneShotError = vi.fn();
    const onRunPrompt = vi.fn(
      async (
        _prompt: string,
        _sessionId: string | null,
        _workspaceCwd?: string,
        taskIsStale?: () => boolean,
      ) => {
        // Simulates App.runTaskManually -> loadSidebarSession replacing the
        // SDK DaemonSessionClient instance for the same session/workspace.
        // App.runTaskManually → loadSidebarSession が、同じセッション/ワークスペースに対して
        // SDK の DaemonSessionClient インスタンスを置き換える状況を模擬している。
        ownerCurrent = false;
        expect(taskIsStale?.()).toBe(false);
        scopeCurrent = false;
        expect(taskIsStale?.()).toBe(true);
      },
    );

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      onOneShotError,
      isCurrent: () => scopeCurrent,
      isOwnerCurrent: () => ownerCurrent,
      isStale: () => false,
    });

    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(onOneShotError).not.toHaveBeenCalled();
  });

  // 【補足】手元のスナップショットは単発だが、最新版では繰り返しに変わっていた場合、判定には最新版（fresh）の
  // recurring を使う。繰り返しタスクでは所有者変更を中止理由にしないため、投入失敗はエラーとして報告される。
  it('uses fresh.recurring when surfacing onRunPrompt failure after a concurrent flip to recurring', async () => {
    const staleOneShot = makeTask({ recurring: false });
    const freshRecurring = makeTask({ recurring: true });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([freshRecurring]),
      runScheduledTask: vi.fn(),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    let ownerCurrent = true;
    const failure = new Error('Timed out waiting for session replay');
    const onRunPrompt = vi.fn(async () => {
      ownerCurrent = false;
      throw failure;
    });
    const onError = vi.fn();

    await runScheduledTaskManually(
      staleOneShot,
      actions,
      onRunPrompt,
      (key) => key,
      {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isOwnerCurrent: () => ownerCurrent,
        isStale: () => false,
      },
    );

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      failure,
      'scheduledTasks.error.runFailed',
    );
  });

  // 【補足】投入は成功したが実行記録（runScheduledTask）が失敗した場合、そのエラーを報告する。
  it('surfaces recurring recording failure when the scope remains current', async () => {
    const task = makeTask();
    const recordError = new Error('record failed');
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockRejectedValue(recordError),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async () => {});
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      isCurrent: () => true,
      isStale: () => false,
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      recordError,
      'scheduledTasks.error.runFailed',
    );
  });

  // 【補足】正常系: 一意に特定できたタスクを、そのセッション・ワークスペースで実行し、記録する。
  it('runs the unique task from the expected session', async () => {
    const task = makeTask();
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(onRunPrompt).toHaveBeenCalledWith(
      'PROMPT_A',
      'session-a',
      '/workspace/a',
      expect.any(Function),
      expect.any(Function),
    );
    expect(onRunPrompt.mock.calls[0]?.[3]?.()).toBe(false);
    expect(actions.runScheduledTask).toHaveBeenCalledWith(
      'shared-id',
      'ws-a',
      'session-a',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】別のクライアント（別タブや別端末）で投入直前にタスクが削除された場合、
  // 2 回目の一覧取得（ワークスペース 'ws-a' 指定）で検出して記録せずエラーにする。
  it.each([
    { crossClientDeleted: true, expectedRecordings: 0 },
    { crossClientDeleted: false, expectedRecordings: 1 },
  ])(
    'revalidates a recurring task before dispatch (crossClientDeleted=$crossClientDeleted)',
    async ({ crossClientDeleted, expectedRecordings }) => {
      const task = makeTask();
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockResolvedValueOnce(crossClientDeleted ? [] : [task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
      });
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isStale: () => false,
      });

      expect(actions.listScheduledTasks).toHaveBeenCalledTimes(2);
      expect(actions.listScheduledTasks).toHaveBeenNthCalledWith(2, 'ws-a');
      expect(actions.runScheduledTask).toHaveBeenCalledTimes(
        expectedRecordings,
      );
      if (crossClientDeleted) {
        expect(onError).toHaveBeenCalledOnce();
      } else {
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】投入待ちの間に sessionMode や recurring が変更された場合、古い前提での投入は拒否する
  // （例: per_run に変わったのに既存セッションへ投入すると、意図しない場所でプロンプトが実行される）。
  it.each([
    ['sessionMode', makeTask({ sessionMode: 'per_run' })],
    ['recurring', makeTask({ recurring: false })],
  ])(
    'rejects the old dispatch when %s changes during replay',
    async (_change, changedTask) => {
      const task = makeTask();
      let controllerDispatches = 0;
      const actions = {
        listScheduledTasks: vi
          .fn()
          .mockResolvedValueOnce([task])
          .mockResolvedValueOnce([changedTask]),
        runScheduledTask: vi.fn(),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn(async (...args: unknown[]) => {
        const beforeDispatch = args[4] as
          | (() => void | Promise<void>)
          | undefined;
        await beforeDispatch?.();
        controllerDispatches++;
      });
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isStale: () => false,
      });

      expect(controllerDispatches).toBe(0);
      expect(actions.runScheduledTask).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  // 【補足】per_run タスクはデーモンが新しい子セッションで実行するので、onRunPrompt は決して呼ばない。
  // さらに isDirectDispatchCurrent が false（直接実行経路が無効）なら runScheduledTask も呼ばない。
  it.each([
    { directCurrent: true, expectedRuns: 1 },
    { directCurrent: false, expectedRuns: 0 },
  ])(
    'guards per_run direct dispatch with isDirectDispatchCurrent ($directCurrent)',
    async ({ directCurrent, expectedRuns }) => {
      const task = makeTask({ sessionMode: 'per_run' });
      const actions = {
        listScheduledTasks: vi.fn().mockResolvedValue([task]),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn();
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isDirectDispatchCurrent: () => directCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(expectedRuns);
      expect(onRunPrompt).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】単発タスクは消費（runScheduledTask）すると取り消せないので、最新版の読み込み直後に
  // 元の所有者がまだ有効かを確認し、無効なら消費も投入もしない（一覧取得のモック内で所有者状態を変えている）。
  it.each([
    { ownerRemainsCurrent: true, expectedRuns: 1, expectedPrompts: 1 },
    { ownerRemainsCurrent: false, expectedRuns: 0, expectedPrompts: 0 },
  ])(
    'guards one-shot consumption with isOwnerCurrent after fresh read ($ownerRemainsCurrent)',
    async ({ ownerRemainsCurrent, expectedRuns, expectedPrompts }) => {
      const task = makeTask({ recurring: false });
      let ownerCurrent = true;
      const actions = {
        listScheduledTasks: vi.fn().mockImplementation(async () => {
          ownerCurrent = ownerRemainsCurrent;
          return [task];
        }),
        runScheduledTask: vi.fn().mockResolvedValue(task),
        assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
      };
      const onRunPrompt = vi.fn().mockResolvedValue(undefined);
      const onError = vi.fn();

      await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
        reload: vi.fn(),
        onError,
        isCurrent: () => true,
        isOwnerCurrent: () => ownerCurrent,
        isStale: () => false,
      });

      expect(actions.runScheduledTask).toHaveBeenCalledTimes(expectedRuns);
      expect(onRunPrompt).toHaveBeenCalledTimes(expectedPrompts);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】単発タスクは投入前に消費済みなので、再検証で一覧を取り直すと「存在しない」と判定されてしまう。
  // そのため単発タスクでは投入直前の再取得を行わない（一覧取得は 1 回だけ）。
  it('does not re-list a consumed one-shot before prompt dispatch', async () => {
    const task = makeTask({ recurring: false });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValueOnce([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async (...args: unknown[]) => {
      const beforeDispatch = args[4] as
        | (() => void | Promise<void>)
        | undefined;
      await beforeDispatch?.();
    });
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
    });

    expect(actions.listScheduledTasks).toHaveBeenCalledOnce();
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】単発タスクの再生ガードは「スコープが外れた」か「削除確定」のどちらでも true（中止）になる。
  // 繰り返しタスク（削除だけを見る）と違い、スコープ外れによる取り消しも独立して保持されることを確認する。
  it('preserves one-shot owner cancellation separately from deletion', async () => {
    const task = makeTask({ recurring: false });
    let current = true;
    let deleted = false;
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn(async () => {
      current = false;
    });

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      isCurrent: () => current,
      isStale: () => deleted,
    });

    const replayGuard = onRunPrompt.mock.calls[0]?.[3] as
      | (() => boolean)
      | undefined;
    expect(replayGuard?.()).toBe(true);
    deleted = true;
    current = true;
    expect(replayGuard?.()).toBe(true);
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  });

  // 【補足】過負荷（同時実行が多すぎる等）で手動実行を拒否すべきときは、単発タスクを消費する前に止め、
  // onOverloadRefused で通知する（通常のエラー報告ではない）。
  it('refuses a manual run before consuming a one-shot when shouldRefuseManualRun returns true', async () => {
    const task = makeTask({ recurring: false, sessionMode: 'per_run' });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onRunPrompt = vi.fn();
    const onOverloadRefused = vi.fn();
    const onError = vi.fn();

    await runScheduledTaskManually(task, actions, onRunPrompt, (key) => key, {
      reload: vi.fn(),
      onError,
      shouldRefuseManualRun: () => true,
      onOverloadRefused,
    });

    expect(onOverloadRefused).toHaveBeenCalledOnce();
    expect(actions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】拒否判定が false なら通常どおり実行する（per_run なので runScheduledTask が 1 回呼ばれる）。
  it('proceeds with a manual run when shouldRefuseManualRun returns false', async () => {
    const task = makeTask({ recurring: true, sessionMode: 'per_run' });
    const actions = {
      listScheduledTasks: vi.fn().mockResolvedValue([task]),
      runScheduledTask: vi.fn().mockResolvedValue(task),
      assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    };
    const onOverloadRefused = vi.fn();

    await runScheduledTaskManually(task, actions, vi.fn(), (key) => key, {
      reload: vi.fn(),
      onError: vi.fn(),
      shouldRefuseManualRun: () => false,
      onOverloadRefused,
    });

    expect(onOverloadRefused).not.toHaveBeenCalled();
    expect(actions.runScheduledTask).toHaveBeenCalledOnce();
  });
});
