// @vitest-environment jsdom

// 【補足】このファイルの役割: useLiveVoiceSetup.ts（Live 音声機能のセットアップ状態を取得・更新する
// React フック）のテスト。フックはデーモンの liveSetupStatus を読み込み、ホストアプリのインストール中や
// 起動待ちの間だけ 1 秒間隔でポーリングし、updateLiveSetup / retryLiveHostInstall / launchLiveHost で
// 設定を変更する。App.tsx から呼ばれ、結果は LiveVoiceSettingsCard.tsx などの設定 UI に表示される。
// 検証の観点:
//   1. デーモンがオフラインの間は読み込みを止め、復帰時に 1 回だけ再取得する
//   2. ポーリングはパネルが開いている（active）かつインストール中/起動待ちのときだけ
//   3. 古い読み込み結果が新しい変更結果を上書きしない（レース条件）
//   4. 変更（mutation）のエラーは読み込み成功で消さない
// 先頭の `@vitest-environment jsdom` で、このファイルだけブラウザ風の DOM 環境で実行する。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLiveSetupStatus } from '@qwen-code/sdk';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { getTranslator } from '../i18n';
import {
  useLiveVoiceSetup,
  type UseLiveVoiceSetupResult,
} from './useLiveVoiceSetup';

// 【補足】React に「act() を使うテスト環境だ」と伝えるフラグ。無いと act の警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】デーモンが返すセットアップ状態のテストデータ。enabled でホストの導入済み/未導入を切り替える。
function status(enabled: boolean): DaemonLiveSetupStatus {
  return {
    v: 1,
    enabled,
    keyConfigured: true,
    model: 'qwen3.5-omni-plus-realtime',
    shortcut: 'Command+E',
    install: { state: enabled ? 'installed' : 'missing' },
    live: {
      v: 1,
      available: enabled,
      state: enabled ? 'idle' : 'unavailable',
      shortcut: 'Command+E',
      requirements: { host: enabled ? 'ready' : 'missing' },
    },
  };
}

// 【補足】デーモン API クライアントのモック。useWorkspace() がこの client を返すよう差し替える。
// vi.mock のファクトリは import より先に実行されるため、参照する値は vi.hoisted() で作る。
const mocks = vi.hoisted(() => {
  const client = {
    liveSetupStatus: vi.fn(),
    updateLiveSetup: vi.fn(),
    retryLiveHostInstall: vi.fn(),
    launchLiveHost: vi.fn(),
  };
  return { client, workspace: { client } };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mocks.workspace,
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('useLiveVoiceSetup', () => {
  // 【補足】offlineDaemon() は fetch を失敗させる偽デーモン（server.healthy で復帰を制御）。
  // 手順: (1) 初回読み込みを保留にしたままオフラインを検出 → 中国語のエラー表示
  // (2) オフライン中は focus や refresh() やタイマーでも再読み込みしない
  // (3) 復帰したら 1 回だけ再取得 (4) 保留だった古い読み込みが後から完了しても新しい状態を上書きしない
  it('parks offline setup, localizes the warning and refreshes once on recovery', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    let resolveOld!: (value: DaemonLiveSetupStatus) => void;
    mocks.client.liveSetupStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValue(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup!: UseLiveVoiceSetupResult;
    // App calls this hook above the I18nProvider it renders, so the harness
    // passes its own translator instead of wrapping the component.
    // App はこのフックを、自分が描画する I18nProvider より上で呼ぶ。そのためこのテストでは
    // コンポーネントを Provider で包まず、翻訳関数を直接渡す。
    const translate = getTranslator('zh-CN');
    function Harness() {
      setup = useLiveVoiceSetup(true, true, translate);
      return <>{setup.error?.message ?? 'ok'}</>;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Harness />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      await act(async () => availability.check(true));
      expect(container.textContent).toBe('无法连接服务。');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await setup.refresh();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      expect(setup.loading).toBe(false);

      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(setup.status).toEqual(status(true));
      expect(container.textContent).toBe('ok');
      await act(async () => {
        resolveOld(status(false));
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(setup.status).toEqual(status(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(mocks.client.updateLiveSetup).not.toHaveBeenCalled();
      expect(mocks.client.retryLiveHostInstall).not.toHaveBeenCalled();
      expect(mocks.client.launchLiveHost).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      availability.dispose();
    }
  });

  // 【補足】設定の保存（update）中にデーモンが一時停止・復帰しても、復帰時の再読み込みを走らせず
  // （保存結果と競合させない）、保存完了の結果を最終状態にすることを確認する。
  it('retains an in-flight mutation across an outage without racing a recovery read', async () => {
    const { server, availability } = offlineDaemon();
    const oldStatus = { ...status(true), shortcut: 'OLD' };
    const newStatus = { ...status(true), shortcut: 'NEW' };
    mocks.client.liveSetupStatus.mockResolvedValue(oldStatus);
    let finish!: (next: DaemonLiveSetupStatus) => void;
    mocks.client.updateLiveSetup.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    let setup!: UseLiveVoiceSetupResult;
    function Harness() {
      setup = useLiveVoiceSetup(true);
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Harness />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      let mutation!: Promise<void>;
      act(() => {
        mutation = setup.update({ enabled: true });
      });
      await act(async () => availability.check(true));
      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      expect(setup.mutating).toBe(true);
      await act(async () => {
        finish(newStatus);
        await mutation;
      });
      expect(setup.status).toEqual(newStatus);
      expect(setup.mutating).toBe(false);
      expect(mocks.client.updateLiveSetup).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      availability.dispose();
    }
  });

  // 【補足】active=false（設定パネルが閉じている）では読み込まない。開くと 1 回読み、
  // インストール中（install.state='installing'）の間だけ 1 秒ごとにポーリングし、閉じると止まる。
  it('loads on opening, polls only during installation, and stops when closed', async () => {
    vi.useFakeTimers();
    mocks.client.liveSetupStatus.mockResolvedValue(status(false));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;
    function Harness({ active }: { active: boolean }) {
      setup = useLiveVoiceSetup(true, active);
      return null;
    }
    const render = async (active: boolean) => {
      await act(async () => root.render(<Harness active={active} />));
    };
    await render(false);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(setup?.supported).toBe(true);
    expect(mocks.client.liveSetupStatus).not.toHaveBeenCalled();
    await render(true);
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
    mocks.client.liveSetupStatus.mockResolvedValue({
      ...status(true),
      install: { state: 'installing' },
    });
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(4);
    await render(false);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(4);
    mocks.client.liveSetupStatus.mockResolvedValue(status(true));
    await render(true);
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(5);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(5);
    act(() => root.unmount());
  });

  // 【補足】3 つのシナリオ（読み込み失敗 / ホスト起動中 / 保存失敗）のどれでも、
  // 1 秒後のポーリングで ready 状態に回復し、ready になったらポーリングを止めることを確認する。
  it.each(['failed read', 'host starting', 'failed mutation'] as const)(
    'recovers %s while open and stops polling once ready',
    async (scenario) => {
      vi.useFakeTimers();
      const ready = {
        ...status(true),
        live: {
          ...status(true).live,
          requirements: { host: 'ready' as const },
        },
      };
      mocks.client.liveSetupStatus.mockResolvedValue(ready);
      let finishFirst!: (value: DaemonLiveSetupStatus) => void;
      if (scenario === 'failed read')
        mocks.client.liveSetupStatus.mockRejectedValueOnce(
          new Error('offline'),
        );
      if (scenario === 'host starting')
        mocks.client.liveSetupStatus.mockResolvedValueOnce({
          ...ready,
          live: { ...ready.live, requirements: { host: 'missing' } },
        });
      if (scenario === 'failed mutation')
        mocks.client.liveSetupStatus.mockReturnValueOnce(
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
        );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      let setup!: UseLiveVoiceSetupResult;
      function Harness() {
        setup = useLiveVoiceSetup(true);
        return null;
      }
      await act(async () => root.render(<Harness />));
      if (scenario === 'failed mutation') {
        mocks.client.updateLiveSetup.mockRejectedValueOnce(
          new Error('save failed'),
        );
        await act(async () => {
          await setup.update({ enabled: true }).catch(() => undefined);
          finishFirst(ready);
        });
      }
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      expect(setup.status).toEqual(ready);
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(mocks.client.liveSetupStatus).toHaveBeenCalledTimes(2);
      act(() => root.unmount());
    },
  );

  it('stops polling when an installed host never becomes ready', async () => {
    vi.useFakeTimers();
    mocks.client.liveSetupStatus.mockResolvedValue({
      ...status(true),
      live: {
        ...status(true).live,
        requirements: { host: 'missing' as const },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      useLiveVoiceSetup(true);
      return null;
    }
    await act(async () => root.render(<Harness />));
    expect(mocks.client.liveSetupStatus).toHaveBeenCalledOnce();

    // The host wait polls while it is young.
    // ホスト起動待ちは、待ち始めて間もない間はポーリングする。
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBeGreaterThan(1);

    // Once the wait budget is spent the poll stops even though the daemon
    // keeps reporting the host as missing.
    // 待ち時間の予算（HOST_READY_WAIT_MS = 30 秒）を使い切ると、デーモンがホストを missing と
    // 報告し続けていてもポーリングは止まる。
    await act(async () => vi.advanceTimersByTimeAsync(31_000));
    const settledCalls = mocks.client.liveSetupStatus.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBe(settledCalls);

    // A focus refresh still works as the recovery path.
    // それでもウィンドウの focus による再読み込みは回復手段として機能する。
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(mocks.client.liveSetupStatus.mock.calls.length).toBe(
      settledCalls + 1,
    );
    act(() => root.unmount());
  });

  // 【補足】先に始まった読み込みが、後から完了した保存の結果を古い値で上書きしないこと（レース条件の防止）。
  it('does not let an older status poll overwrite a completed mutation', async () => {
    let resolveStatus: ((value: DaemonLiveSetupStatus) => void) | undefined;
    mocks.client.liveSetupStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    mocks.client.updateLiveSetup.mockResolvedValue(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;

    function Harness() {
      setup = useLiveVoiceSetup(true);
      return <span>{setup.status?.enabled ? 'enabled' : 'disabled'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await setup?.update({ enabled: true });
    });
    expect(container.textContent).toBe('enabled');

    await act(async () => {
      resolveStatus?.(status(false));
      await Promise.resolve();
    });
    expect(container.textContent).toBe('enabled');

    act(() => root.unmount());
  });

  // 【補足】保存失敗のエラーは、その後の読み込み成功では消えず、保存が成功したときに消える。
  it('keeps mutation errors across successful status refreshes', async () => {
    mocks.client.liveSetupStatus.mockResolvedValue(status(false));
    mocks.client.updateLiveSetup
      .mockRejectedValueOnce(new Error('save failed'))
      .mockResolvedValueOnce(status(true));
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let setup: UseLiveVoiceSetupResult | undefined;

    function Harness() {
      setup = useLiveVoiceSetup(true);
      return <span>{setup.error?.message ?? 'ok'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await setup?.update({ enabled: true }).catch(() => undefined);
    });
    expect(container.textContent).toBe('save failed');

    await act(async () => {
      await setup?.refresh();
    });
    expect(container.textContent).toBe('save failed');

    await act(async () => {
      await setup?.update({ enabled: true });
    });
    expect(container.textContent).toBe('ok');

    act(() => root.unmount());
  });

  // 【補足】supported=false（デーモンが Live 機能を公開していない）なら API を一切呼ばない。
  it('does not contact setup routes when the daemon hides Live', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      return <>{String(useLiveVoiceSetup(false).supported)}</>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(container.textContent).toBe('false');
    expect(mocks.client.liveSetupStatus).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});
