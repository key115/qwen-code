/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonSkills.ts（Skills = エージェントが必要に応じて読み込む手順書・能力パッケージ、
// の一覧取得と有効化/インストール/削除を行う React フック）の単体テスト。
// このフックはデーモンの機能フラグ（capabilities.features）で 2 つのモードを切り替えるため、両方を検証する:
//   - レガシーモード（フラグ無し）: actions.loadSkillsStatus 等の旧ルート。プライマリワークスペースのみ対応。
//   - 分割モード（'workspace_skills_config_runtime'）: 設定上の一覧（config）と、実行中ランタイムが実際に
//     読み込んだ一覧（runtime）を別々に取得し、ランタイムが最新（同じ runtimeEpoch = 再起動の世代番号）のときだけマージする。
//     ランタイム状態は 5 秒ごとに runtimeStatus() で監視し、世代や revision の変化で再取得する。
// ポーリングを含むテストは vi.useFakeTimers() + advanceTimersByTimeAsync(5_000) で 1 周期ずつ進めて確認する。

// 【補足】React に「act() で囲むテスト環境」だと伝えるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.mock() のファクトリから参照するモックをまとめて vi.hoisted() で作る。
//   - legacyStatus: レガシールートが返す Skill 一覧（'legacy' の 1 件）
//   - workspaceClient: client.workspaceByCwd() が返すワークスペース専用クライアント（分割モードのルート）
//   - client: global スコープ向けの操作（アーカイブインストール等）を持つクライアント
//   - actions: レガシーモード用の操作群
//   - context.current: useDaemonWorkspace() の戻り値。capabilities.features を書き換えてモードを切り替える
//   - signals.current: ワークスペースイベントのバージョン番号（skillsVersion 等）。進めると再読み込みが走る
const mocks = vi.hoisted(() => {
  const legacyStatus = {
    v: 1 as const,
    workspaceCwd: '/work/a',
    initialized: true,
    skills: [{ name: 'legacy', status: 'ok' as const }],
  };
  const workspaceClient = {
    workspaceConfigSkills: vi.fn(),
    workspaceRuntimeSkills: vi.fn(),
    runtimeStatus: vi.fn(),
    ensureRuntime: vi.fn(),
    setWorkspaceConfigSkillEnabled: vi.fn(),
    installWorkspaceConfigSkill: vi.fn(),
    installWorkspaceConfigSkillArchive: vi.fn(),
    getWorkspaceSkillInstallAttempt: vi.fn(),
    deleteWorkspaceConfigSkill: vi.fn(),
  };
  const client = {
    workspaceByCwd: vi.fn(() => workspaceClient),
    installWorkspaceConfigSkill: vi.fn(),
    installWorkspaceConfigSkillArchive: vi.fn(),
    getWorkspaceSkillInstallAttempt: vi.fn(),
    deleteWorkspaceConfigSkill: vi.fn(),
  };
  const actions = {
    loadSkillsStatus: vi.fn(async () => legacyStatus),
    setWorkspaceSkillEnabled: vi.fn(),
    installWorkspaceSkill: vi.fn(),
    deleteWorkspaceSkill: vi.fn(),
  };
  return {
    actions,
    client,
    context: {
      current: {
        actions,
        capabilities: { features: [] as string[] },
        client,
        workspaceCwd: '/work/a',
      },
    },
    legacyStatus,
    signals: {
      current: undefined as
        | undefined
        | {
            settingsVersion: number;
            skillsVersion: number;
            extensionsVersion: number;
          },
    },
    workspaceClient,
  };
});

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => mocks.context.current,
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => mocks.signals.current,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonSkills } = await import('./useDaemonSkills.js');

describe('useDaemonSkills', () => {
  let container: HTMLDivElement;
  let root: Root;
  let result: ReturnType<typeof useDaemonSkills> | undefined;

  // 【補足】autoLoad 付きでフックを呼ぶテスト用コンポーネントと、それを（再）描画するヘルパー。
  // フックの戻り値は外側の result 変数に書き出して検証に使う。
  function HookHost() {
    result = useDaemonSkills({ autoLoad: true });
    return null;
  }

  async function renderHook(): Promise<void> {
    await act(async () => root.render(<HookHost />));
  }

  // 【補足】各テスト前に、レガシーモード（features=[]）・イベント無しの状態に戻し、
  // 呼び出し履歴を消したうえで、レガシー操作の既定の戻り値を設定し直す。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    result = undefined;
    mocks.signals.current = undefined;
    mocks.context.current.capabilities.features = [];
    for (const fn of [
      ...Object.values(mocks.actions),
      ...Object.values(mocks.workspaceClient),
      mocks.client.installWorkspaceConfigSkill,
      mocks.client.installWorkspaceConfigSkillArchive,
      mocks.client.getWorkspaceSkillInstallAttempt,
      mocks.client.deleteWorkspaceConfigSkill,
    ]) {
      fn.mockClear();
    }
    mocks.actions.loadSkillsStatus.mockResolvedValue(mocks.legacyStatus);
    mocks.actions.setWorkspaceSkillEnabled.mockResolvedValue({ changed: true });
    mocks.actions.installWorkspaceSkill.mockResolvedValue({
      skillName: 'review',
      scope: 'workspace',
      installedPath: '/work/a/.qwen/skills/review/SKILL.md',
    });
    mocks.actions.deleteWorkspaceSkill.mockResolvedValue({
      skillName: 'review',
      scope: 'workspace',
      deleted: true,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】旧デーモン（機能フラグ無し）では読み込み・有効化・インストール・削除のすべてが旧ルート（actions）を使い、
  // 分割モード用のルート（workspaceConfigSkills / ensureRuntime）は呼ばないことを検証する。
  it('keeps legacy daemons on the legacy Skills routes', async () => {
    await renderHook();
    expect(mocks.actions.loadSkillsStatus).toHaveBeenCalledOnce();
    expect(mocks.workspaceClient.workspaceConfigSkills).not.toHaveBeenCalled();

    await act(async () => {
      await result?.ensureRuntime();
      await result?.setEnabled('review', false, { clientId: 'client-1' });
      await result?.install({
        name: 'review',
        scope: 'workspace',
        source: { type: 'folder', path: '/tmp/review' },
      });
      await result?.remove('review', 'workspace');
    });

    expect(mocks.workspaceClient.ensureRuntime).not.toHaveBeenCalled();
    expect(mocks.actions.setWorkspaceSkillEnabled).toHaveBeenCalledOnce();
    expect(mocks.actions.installWorkspaceSkill).toHaveBeenCalledOnce();
    expect(mocks.actions.deleteWorkspaceSkill).toHaveBeenCalledOnce();
  });

  // 【補足】'skill_archive_install' 対応時のアーカイブ（zip 等）インストールの振り分けを検証する:
  //   - scope 'workspace' → ワークスペース専用クライアント、scope 'global' → client（ワークスペース非依存）
  //   - インストール試行の結果照会（lookupInstallAttempt）も同じ振り分けで、timeoutMs 5 秒付き
  //   - これらはランタイムの起動（ensureRuntime）を必要とせず、レガシーの installWorkspaceSkill も使わない
  it('selects the native archive owner and keeps receipt reads independent of runtime activation', async () => {
    mocks.context.current.capabilities.features = ['skill_archive_install'];
    await renderHook();
    const upload = {
      name: 'example',
      data: new Blob(['zip']),
      signal: new AbortController().signal,
    };
    await act(async () => {
      await result?.installArchive(upload, 'workspace');
      await result?.installArchive(upload, 'global');
      await result?.lookupInstallAttempt('workspace', 'attempt-workspace');
      await result?.lookupInstallAttempt('global', 'attempt-global');
    });
    expect(
      mocks.workspaceClient.installWorkspaceConfigSkillArchive,
    ).toHaveBeenCalledExactlyOnceWith(upload);
    expect(
      mocks.client.installWorkspaceConfigSkillArchive,
    ).toHaveBeenCalledExactlyOnceWith(upload);
    expect(
      mocks.workspaceClient.getWorkspaceSkillInstallAttempt,
    ).toHaveBeenCalledExactlyOnceWith('attempt-workspace', {
      timeoutMs: 5_000,
    });
    expect(
      mocks.client.getWorkspaceSkillInstallAttempt,
    ).toHaveBeenCalledExactlyOnceWith('attempt-global', { timeoutMs: 5_000 });
    expect(mocks.workspaceClient.ensureRuntime).not.toHaveBeenCalled();
    expect(mocks.actions.installWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】デーモンがアーカイブインストールに未対応なら、リクエストを送らずに 'unavailable' を含むエラーで
  // reject することを検証する（未対応ルートを叩いて 404 等の分かりにくいエラーになるのを防ぐ）。
  it('does not start an archive request when the capability is absent', async () => {
    await renderHook();
    await expect(
      result!.installArchive(
        { name: 'example', data: new Blob(['zip']) },
        'workspace',
      ),
    ).rejects.toThrow('unavailable');
    expect(
      mocks.workspaceClient.installWorkspaceConfigSkillArchive,
    ).not.toHaveBeenCalled();
    expect(
      mocks.client.installWorkspaceConfigSkillArchive,
    ).not.toHaveBeenCalled();
  });

  // 【補足】ensureRuntime() の失敗の伝え方を検証する:
  //   - 通常呼び出しは reject せず undefined を返す（エラーは prepareError に記録し、一覧の error には入れない）
  //   - { throwOnError: true } を指定した呼び出し側にだけ例外を投げる
  //   - 起動自体は成功しても capabilities.skills.error（Skill カタログの異常）があればそれも例外として扱う
  it('propagates activation errors only to callers that request them', async () => {
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.ensureRuntime.mockRejectedValue(
      new Error('activation unavailable'),
    );
    await renderHook();
    await act(async () => {
      await expect(result!.ensureRuntime()).resolves.toBeUndefined();
      await expect(
        result!.ensureRuntime({ throwOnError: true }),
      ).rejects.toThrow('activation unavailable');
    });
    expect(result!.error).toBeUndefined();
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      runtimeLive: true,
      capabilities: {
        skills: {
          state: 'error',
          error: { message: 'Skill catalog unavailable' },
        },
      },
    });
    await act(async () => {
      await expect(
        result!.ensureRuntime({ throwOnError: true }),
      ).rejects.toThrow('Skill catalog unavailable');
    });
  });

  // 【補足】レガシーモードで別ワークスペース（/work/secondary）が指定された場合、プライマリワークスペースの
  // 旧ルートへ誤って流さず、「プライマリのみ対応」のエラーにすることを検証する
  // （流してしまうと別ワークスペースの画面にプライマリの Skill が表示・変更されてしまう）。
  it('does not route a legacy secondary workspace to primary', async () => {
    function SecondaryHookHost() {
      result = useDaemonSkills({
        autoLoad: true,
        workspaceCwd: '/work/secondary',
      });
      return null;
    }

    await act(async () => root.render(<SecondaryHookHost />));

    expect(result?.error?.message).toBe(
      'Legacy Skills management supports only the primary workspace.',
    );
    expect(mocks.actions.loadSkillsStatus).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムの一覧の runtimeEpoch（3）が現在のランタイム世代（4）と一致しない場合、
  // その古い一覧（'stale-runtime'）はマージせず config の一覧だけを表示することを検証する。
  // あわせて、分割モードの setEnabled は workspaceClient.setWorkspaceConfigSkillEnabled に clientId 付きで流れること、
  // 機能フラグを外して再描画するとレガシーの一覧に戻ることも確認している。
  it('keeps config Skills when the runtime epoch does not match', async () => {
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [{ name: 'configured', status: 'ok' }],
    });
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });
    mocks.workspaceClient.workspaceRuntimeSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      runtimeEpoch: 3,
      skills: [{ name: 'stale-runtime', status: 'ok' }],
    });

    await renderHook();
    await act(async () => {
      await result?.ensureRuntime();
      await result?.setEnabled('configured', false, {
        clientId: 'client-1',
      });
    });

    expect(result?.skills.map((skill) => skill.name)).toEqual(['configured']);
    expect(
      mocks.workspaceClient.setWorkspaceConfigSkillEnabled,
    ).toHaveBeenCalledWith('configured', false, { clientId: 'client-1' });

    mocks.context.current.capabilities.features = [];
    await renderHook();
    expect(result?.skills.map((skill) => skill.name)).toEqual(['legacy']);
  });

  // 【補足】ワークスペースイベントの skillsVersion が進んだら Skill 一覧を再読み込みすることを検証する
  // （デーモンからの SSE イベントで別タブ・CLI 側の変更を反映するため）。
  it('reloads Skills when the workspace skill version changes', async () => {
    mocks.signals.current = {
      settingsVersion: 0,
      skillsVersion: 0,
      extensionsVersion: 0,
    };

    await renderHook();
    expect(mocks.actions.loadSkillsStatus).toHaveBeenCalledOnce();

    mocks.signals.current = {
      ...mocks.signals.current,
      skillsVersion: 1,
    };
    await renderHook();

    expect(mocks.actions.loadSkillsStatus).toHaveBeenCalledTimes(2);
  });

  // 【補足】ランタイムの停止と再起動への追従を検証する（runtimeStatus の戻り値を周期ごとに変えている）:
  //   1. ensureRuntime 後: 世代 4 のランタイム一覧がマージされ ['configured', 'runtime-4']
  //   2. 1 周期目: ランタイムが停止（cold / runtimeLive: false / skills: stale）→ 古いランタイム一覧を外し config のみ
  //   3. 2 周期目: 新しい世代 5 で稼働 → ensureRuntime を再実行し ['configured', 'runtime-5']
  it('drops a stopped runtime catalog and prepares a new epoch', async () => {
    vi.useFakeTimers();
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [{ name: 'configured', status: 'ok' }],
    });
    mocks.workspaceClient.workspaceRuntimeSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 4,
        skills: [{ name: 'runtime-4', status: 'ok' }],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 5,
        skills: [{ name: 'runtime-5', status: 'ok' }],
      });
    mocks.workspaceClient.ensureRuntime
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 4,
        capabilities: {
          skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
        },
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 5,
        capabilities: {
          skills: { state: 'ready', revision: 1, runtimeEpoch: 5 },
        },
      });
    mocks.workspaceClient.runtimeStatus
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        state: 'cold',
        runtimeLive: false,
        runtimeEpoch: 4,
        capabilities: {
          skills: { state: 'stale', revision: 1, runtimeEpoch: 4 },
        },
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 5,
        capabilities: {
          skills: { state: 'starting', revision: 1, runtimeEpoch: 5 },
        },
      });

    await renderHook();
    await act(async () => {
      await result?.ensureRuntime();
    });
    expect(result?.skills.map((skill) => skill.name)).toEqual([
      'configured',
      'runtime-4',
    ]);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result?.skills.map((skill) => skill.name)).toEqual(['configured']);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.workspaceClient.ensureRuntime).toHaveBeenCalledTimes(2);
    expect(result?.skills.map((skill) => skill.name)).toEqual([
      'configured',
      'runtime-5',
    ]);
  });

  // 【補足】ensureRuntime 時点では Skill が準備中（starting）でランタイム一覧も未初期化 → config のみ表示。
  // 次の監視周期で ready になったことを検知したらランタイム一覧を読み直し、マージ表示になることを検証する。
  it('loads the runtime catalog when background preparation becomes ready', async () => {
    vi.useFakeTimers();
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [{ name: 'configured', status: 'ok' }],
    });
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'starting', revision: 1, runtimeEpoch: 4 },
      },
    });
    mocks.workspaceClient.workspaceRuntimeSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: false,
        runtimeEpoch: 4,
        skills: [],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 4,
        skills: [{ name: 'runtime', status: 'ok' }],
      });
    mocks.workspaceClient.runtimeStatus.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });

    await renderHook();
    await act(async () => {
      await result?.ensureRuntime();
    });
    expect(result?.skills.map((skill) => skill.name)).toEqual(['configured']);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result?.skills.map((skill) => skill.name)).toEqual([
      'configured',
      'runtime',
    ]);
  });

  // 【補足】ランタイム一覧の取得が一時的に失敗しても（error に表示）、次の監視周期で自動的に再試行し、
  // 成功したらマージ表示になりエラーが消えることを検証する（ユーザーが手動で再読み込みしなくて済む）。
  it('retries a failed runtime catalog load after the daemon is ready', async () => {
    vi.useFakeTimers();
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [{ name: 'configured', status: 'ok' }],
    });
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });
    mocks.workspaceClient.workspaceRuntimeSkills
      .mockRejectedValueOnce(new Error('temporary runtime failure'))
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 4,
        skills: [{ name: 'runtime-only', status: 'ok' }],
      });
    mocks.workspaceClient.runtimeStatus.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });

    await renderHook();
    await act(async () => {
      await result?.ensureRuntime();
    });
    expect(result?.skills.map((skill) => skill.name)).toEqual(['configured']);
    expect(result?.error?.message).toBe('temporary runtime failure');

    await act(async () => vi.advanceTimersByTimeAsync(5_000));

    expect(mocks.workspaceClient.workspaceRuntimeSkills).toHaveBeenCalledTimes(
      2,
    );
    expect(result?.skills.map((skill) => skill.name)).toEqual([
      'configured',
      'runtime-only',
    ]);
    expect(result?.error).toBeUndefined();
  });

  // 【補足】runtimeStatus の skills.revision が 1 → 2 に変わったら config と runtime を読み直すことを検証する。
  // config の再取得は 1 回目に失敗するよう仕込んであり、両方成功しないと基準値（coordinatorStatus）を更新しないため、
  // 次の周期でもう一度読み直す（workspaceConfigSkills が 2 → 3 回）ことまで確認している。
  it('reloads the runtime catalog when its revision changes', async () => {
    vi.useFakeTimers();
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    const configStatus = {
      v: 1 as const,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [],
    };
    mocks.workspaceClient.workspaceConfigSkills
      .mockResolvedValueOnce(configStatus)
      .mockRejectedValueOnce(new Error('temporary config failure'))
      .mockResolvedValue(configStatus);
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });
    mocks.workspaceClient.workspaceRuntimeSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 4,
        skills: [{ name: 'runtime-1', status: 'ok' }],
      })
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        runtimeEpoch: 4,
        skills: [{ name: 'runtime-2', status: 'ok' }],
      });
    mocks.workspaceClient.runtimeStatus.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 2, runtimeEpoch: 4 },
      },
    });

    await renderHook();
    await act(async () => {
      await result?.ensureRuntime();
    });
    expect(result?.skills.map((skill) => skill.name)).toEqual(['runtime-1']);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result?.skills.map((skill) => skill.name)).toEqual(['runtime-2']);
    expect(mocks.workspaceClient.workspaceConfigSkills).toHaveBeenCalledTimes(
      2,
    );

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.workspaceClient.workspaceConfigSkills).toHaveBeenCalledTimes(
      3,
    );
  });

  // 【補足】分割モードでの手動 reload() は config の読み直しに加えて ensureRuntime（ランタイムの起動確認と
  // ランタイム一覧の取得）も行うことを検証する。
  it('ensures the runtime during a manual reload', async () => {
    mocks.context.current.capabilities.features = [
      'workspace_skills_config_runtime',
    ];
    mocks.workspaceClient.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      skills: [],
    });
    mocks.workspaceClient.ensureRuntime.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      state: 'active',
      runtimeLive: true,
      runtimeEpoch: 4,
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 4 },
      },
    });
    mocks.workspaceClient.workspaceRuntimeSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      runtimeEpoch: 4,
      skills: [],
    });

    await renderHook();
    await act(async () => {
      await result?.reload();
    });

    expect(mocks.workspaceClient.ensureRuntime).toHaveBeenCalledOnce();
    expect(mocks.workspaceClient.workspaceRuntimeSkills).toHaveBeenCalledOnce();
  });
});
