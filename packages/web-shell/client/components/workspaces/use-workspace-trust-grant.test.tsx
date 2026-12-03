// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  useWorkspaceTrustGrant,
  type UseWorkspaceTrustGrantOptions,
  type WorkspaceTrustGrantState,
} from './use-workspace-trust-grant';

// 【補足】このファイルの役割: ./use-workspace-trust-grant.ts（useWorkspaceTrustGrant フック）のテスト。
// このフックは未信頼ワークスペースの「信頼する」操作を担い、WorkspacesOverviewPanel.tsx と
// sidebar/WebShellSidebar.tsx から使われる。流れは:
// 1. grantTrust(ws) で daemon に信頼付与（grantWorkspaceTrust）を送り、trustPendingCwd にその cwd を立てる。
// 2. daemon 側でランタイムが非同期に作り直されるので、capabilities に trusted:true が載るまで
//    1 秒ごとに refreshCapabilities でポーリングする。
// 3. 反映されたら、または 30 秒の期限が来たら trustPendingCwd を null に戻す（ボタンを押せる状態に戻す）。
// テストはこの各段階と、失敗時・二重クリック時・未処理の Promise reject が漏れないことを検証する。

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】同じワークスペースの未信頼版と信頼済み版。props の workspaces を差し替えて「反映された」状態を作る。
const untrusted: DaemonWorkspaceCapability = {
  id: 'ws-doc',
  cwd: '/work/doc',
  primary: false,
  trusted: false,
};
const trusted: DaemonWorkspaceCapability = { ...untrusted, trusted: true };

let root: Root;
let container: HTMLDivElement;
let latest: WorkspaceTrustGrantState | undefined;

// 【補足】フックを呼んで最新の戻り値（grantTrust 関数と trustPendingCwd）を latest に保存するだけの検査用コンポーネント。
function Probe({ options }: { options: UseWorkspaceTrustGrantOptions }) {
  latest = useWorkspaceTrustGrant(options);
  return null;
}

async function render(options: UseWorkspaceTrustGrantOptions): Promise<void> {
  await act(async () => {
    root.render(<Probe options={options} />);
  });
}

// 【補足】フックに渡すオプション一式とモックを作るヘルパー。
// client.workspaceByCwd(cwd).grantWorkspaceTrust() が成功するモック、ワークスペース一覧は未信頼 1 件、
// refreshCapabilities は成功、onError とそのメッセージ 'trust failed'。overrides で一部だけ差し替えられる。
function harness(overrides: Partial<UseWorkspaceTrustGrantOptions> = {}) {
  const grantWorkspaceTrust = vi.fn().mockResolvedValue(undefined);
  const workspaceByCwd = vi.fn(() => ({ grantWorkspaceTrust }));
  const options: UseWorkspaceTrustGrantOptions = {
    client: { workspaceByCwd } as unknown as DaemonClient,
    workspaces: [untrusted],
    refreshCapabilities: vi.fn().mockResolvedValue(undefined),
    onError: vi.fn(),
    errorMessage: 'trust failed',
    ...overrides,
  };
  return { options, grantWorkspaceTrust, workspaceByCwd };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
});

// 【補足】偽タイマーを使ったテストがあっても必ず実タイマーに戻し、アンマウントでポーリングのタイマーも止める。
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('useWorkspaceTrustGrant', () => {
  // 【補足】正常系: grantTrust 直後から処理中（trustPendingCwd='/work/doc'）になり、その cwd のクライアントで
  // grantWorkspaceTrust と refreshCapabilities が 1 回ずつ呼ばれる。書き込みが終わってもまだ処理中のままで、
  // workspaces に trusted:true の版が渡って再描画されたときに初めて null に戻る。
  it('grants the clicked workspace and stays pending until the rebuild reports trusted', async () => {
    const { options, grantWorkspaceTrust, workspaceByCwd } = harness();
    await render(options);

    act(() => latest!.grantTrust(untrusted));
    expect(latest?.trustPendingCwd).toBe('/work/doc');
    await act(async () => {
      await Promise.resolve();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith('/work/doc');
    expect(grantWorkspaceTrust).toHaveBeenCalledTimes(1);
    expect(options.refreshCapabilities).toHaveBeenCalledTimes(1);
    // The grant is written, but the runtime rebuild has not landed yet.
    // 信頼の付与は書き込まれたが、ランタイムの作り直しはまだ反映されていない。
    expect(latest?.trustPendingCwd).toBe('/work/doc');

    await render({ ...options, workspaces: [trusted] });
    expect(latest?.trustPendingCwd).toBeNull();
  });

  // 【補足】daemon が信頼付与を拒否したら onError(エラー, 'trust failed') で報告し、処理中を解除し、
  // 無駄な capabilities 再取得もしない。
  it('reports a rejected grant and returns the control to a clickable state', async () => {
    const { options, grantWorkspaceTrust } = harness();
    const failure = new Error('daemon refused');
    grantWorkspaceTrust.mockRejectedValueOnce(failure);
    await render(options);

    await act(async () => {
      latest!.grantTrust(untrusted);
      await Promise.resolve();
    });

    expect(options.onError).toHaveBeenCalledWith(failure, 'trust failed');
    expect(latest?.trustPendingCwd).toBeNull();
    expect(options.refreshCapabilities).not.toHaveBeenCalled();
  });

  // 【補足】1 件目の付与が未完了の間に別のワークスペースで grantTrust しても無視される（同時に 1 件だけ）。
  // 最後に保留中の Promise を解決して、テスト終了後に処理が残らないようにしている。
  it('ignores a second grant while one is still pending', async () => {
    const { options, grantWorkspaceTrust } = harness();
    let settle: () => void = () => {};
    grantWorkspaceTrust.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    await render(options);

    act(() => latest!.grantTrust(untrusted));
    act(() =>
      latest!.grantTrust({ ...untrusted, id: 'ws-other', cwd: '/work/other' }),
    );

    expect(grantWorkspaceTrust).toHaveBeenCalledTimes(1);
    expect(latest?.trustPendingCwd).toBe('/work/doc');

    await act(async () => {
      settle();
      await Promise.resolve();
    });
  });

  // 【補足】ポーリングと期限の検証（偽タイマー使用）:
  // 1. 付与後 1 秒で refreshCapabilities が 1 回呼ばれ、まだ処理中。
  // 2. さらに 29 秒（計 30 秒）進めると、反映されないままでも処理中を解除する。
  // 3. 期限後はポーリングも止まる（5 秒進めても refresh は呼ばれない）。
  it('polls while the rebuild is outstanding and gives up at the deadline', async () => {
    vi.useFakeTimers();
    const { options } = harness();
    await render(options);

    await act(async () => {
      latest!.grantTrust(untrusted);
      await Promise.resolve();
    });
    const refresh = vi.mocked(options.refreshCapabilities!);
    refresh.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(latest?.trustPendingCwd).toBe('/work/doc');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    // A refresh that never lands must still hand the action back at the
    // deadline, rather than leaving the row disabled forever.
    // 反映されない再取得であっても、期限が来たら操作を返さなければならない。行を永久に無効のままにしてはならない。
    expect(latest?.trustPendingCwd).toBeNull();

    refresh.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  // 【補足】ポーリングの refresh が毎回失敗しても、30 秒の期限で処理中は解除される（失敗で期限タイマーが止まらないこと）。
  it('still releases at the deadline when every poll refresh rejects', async () => {
    vi.useFakeTimers();
    const { options } = harness({
      // A fresh rejection per call, so each poll tick really does reject.
      // 呼び出しごとに新しい reject を返すので、各ポーリングで本当に reject が起きる。
      refreshCapabilities: vi.fn(() =>
        Promise.reject(new Error('capabilities refresh failed')),
      ),
    });
    await render(options);

    await act(async () => {
      latest!.grantTrust(untrusted);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    // A failed reconcile must not strand the row: the deadline still fires.
    // 突き合わせ（reconcile）の失敗で行を立ち往生させてはならない: 期限は依然として発火する。
    expect(latest?.trustPendingCwd).toBeNull();
  });

  // 【補足】ポーリング中の refresh の reject を catch せずに放置すると、Node.js では「未処理の Promise reject
  // （unhandledRejection）」になり、ログが汚れたりプロセス設定によっては異常終了したりする。
  // process.on('unhandledRejection') で漏れを捕まえ、何も漏れていない（escaped が空）ことを確認する。
  // try/finally でリスナーを必ず外し、他のテストに影響させない。
  it('does not let a rejected poll refresh escape as an unhandled rejection', async () => {
    vi.useFakeTimers();
    const escaped: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      escaped.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { options } = harness({
        // A plain function, not vi.fn: the spy attaches its own handler to
        // the returned promise, which would swallow the very rejection this
        // test has to observe.
        //
        // 日本語
        // vi.fn ではなく普通の関数にする: スパイ（vi.fn）は返された Promise に自前のハンドラーを付けるため、
        // このテストが観測すべき reject そのものを握りつぶしてしまう。
        refreshCapabilities: () =>
          Promise.reject(new Error('poll refresh failed')),
      });
      await render(options);

      await act(async () => {
        latest!.grantTrust(untrusted);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      // The poll tick has run and its rejection had a chance to surface.
      // ポーリングの 1 回分が実行され、その reject が表面化する機会があった。
      // 【補足】process.nextTick を 1 回待つのは、unhandledRejection イベントがマイクロタスク処理の後に発火するため。
      await new Promise((resolve) => process.nextTick(resolve));

      expect(escaped).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
