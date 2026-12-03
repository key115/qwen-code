/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonChannelEventList } from '../types.js';

// 【補足】このファイルの役割: useDaemonChannelEvents.ts（Channel イベント journal を定期ポーリングする
// React フック）の単体テスト。jsdom 上で createRoot + act() により小さなテスト用コンポーネントを描画し、
// フックの戻り値（data / loading / error）とデーモン呼び出し回数を検証する。
// 主な検証点:
//   1. ワークスペースを切り替えたとき、前のワークスペースのイベントを表示し続けないこと（待機中・失敗時）
//   2. タブ非表示（document.visibilityState === 'hidden'）の間はポーリングしないこと
//   3. 再表示が何度起きてもポーリングのループが 1 本に保たれること
// 本物のデーモンには接続せず、DaemonWorkspaceProvider をモックして actions / client を差し替えている。

// 【補足】vi.hoisted() はファイル先頭（vi.mock() より前）に巻き上げて実行されるブロック。
// vi.mock() のファクトリは import より先に評価されるため、そこから参照するモック関数はここで作る必要がある。
//   - actions.listChannelEvents: Provider と同じワークスペースのときに呼ばれる取得関数
//   - client.workspaceByCwd: 別ワークスペース用クライアント（qualifiedWorkspace）を返す
//   - qualifiedWorkspace.workspaceChannelEvents: 別ワークスペースのときに呼ばれる取得関数
//   - context.current: Provider 側の workspaceCwd。テストごとに書き換えられるよう可変オブジェクトにしている
const { actions, client, context, qualifiedWorkspace } = vi.hoisted(() => {
  const qualifiedWorkspace = { workspaceChannelEvents: vi.fn() };
  const client = { workspaceByCwd: vi.fn(() => qualifiedWorkspace) };
  return {
    actions: { listChannelEvents: vi.fn() },
    client,
    context: {
      current: { workspaceCwd: '/workspace-a' as string | undefined },
    },
    qualifiedWorkspace,
  };
});

// 【補足】フックが内部で呼ぶ useDaemonWorkspace() をモックし、本物の Provider/デーモン接続なしで
// actions と client を注入する。
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    ...context.current,
    client,
    actions,
  }),
}));

// 【補足】モック登録後に動的 import（トップレベル await）でテスト対象を読み込む。
// 静的 import だとモックより先に評価される懸念があるため、この書き方にしている。
const { useDaemonChannelEvents } = await import('./useDaemonChannelEvents.js');

// 【補足】指定した Channel 名のイベントを 1 件だけ持つ journal を作るテストデータ生成関数。
// 戻り値の channel 名で「どのワークスペースのデータが表示されているか」を見分ける。
function journal(channel: string): DaemonChannelEventList {
  return {
    events: [
      {
        at: '2026-11-02T00:00:00.000Z',
        channel,
        type: 'poll',
        outcome: 'ok',
      },
    ],
    truncated: false,
  };
}

// 【補足】外部から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// リクエストを「保留中」のまま止めておき、テスト側の好きなタイミングで完了・失敗させるために使う。
// `let resolve!:` の `!` は「代入前に使わない」とコンパイラに伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useDaemonChannelEvents', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テスト前の初期化。IS_REACT_ACT_ENVIRONMENT=true は「act() で囲んだテスト環境」であることを
  // React に伝え、act 警告を正しく扱わせるためのフラグ。描画先の div を作り、モックの呼び出し履歴を消す。
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    context.current = { workspaceCwd: '/workspace-a' };
    actions.listChannelEvents.mockReset();
    qualifiedWorkspace.workspaceChannelEvents.mockReset();
    client.workspaceByCwd.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】ワークスペース A → B に切り替え、B の取得が保留中の間は A のイベントを表示しない（data=undefined、
  // loading=true）ことを検証する。フック実装はスナップショットに queryKey を付けて不一致データを隠しており、
  // これが無いと「B を選んだのに A の Channel 名が見える」誤表示になる。
  // A は Provider と同じワークスペースなので actions 経由、B は別ワークスペースなので client.workspaceByCwd 経由になる。
  it('hides the previous workspace events while the next request is pending', async () => {
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));
    const pending = deferred<DaemonChannelEventList>();
    qualifiedWorkspace.workspaceChannelEvents.mockReturnValue(pending.promise);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;

    function TestComponent({ cwd }: { cwd: string }) {
      result = useDaemonChannelEvents({ workspaceCwd: cwd });
      return null;
    }

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-a" />) as ReactNode),
    );
    expect(result?.data?.events.map((event) => event.channel)).toEqual([
      'alpha-bot',
    ]);

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-b" />) as ReactNode),
    );
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-b');
    expect(result?.data).toBeUndefined();
    expect(result?.loading).toBe(true);

    await act(async () => {
      pending.resolve(journal('beta-bot'));
    });
    expect(result?.data?.events.map((event) => event.channel)).toEqual([
      'beta-bot',
    ]);
  });

  // 【補足】B の取得が失敗した場合も、リソースが保持している A の古いデータを出さず、error だけを返すことを検証する。
  it('hides the previous workspace events when the next request fails', async () => {
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));
    const failing = deferred<DaemonChannelEventList>();
    qualifiedWorkspace.workspaceChannelEvents.mockReturnValue(failing.promise);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;

    function TestComponent({ cwd }: { cwd: string }) {
      result = useDaemonChannelEvents({ workspaceCwd: cwd });
      return null;
    }

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-a" />) as ReactNode),
    );
    expect(result?.data?.events).toHaveLength(1);

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-b" />) as ReactNode),
    );
    await act(async () => {
      failing.reject(new Error('workspace-b unavailable'));
    });

    expect(result?.data).toBeUndefined();
    expect(result?.error?.message).toBe('workspace-b unavailable');
  });

  // 【補足】タブ非表示中はポーリングしないことを検証する（放置タブがデーモンに負荷をかけ続けないため）。
  // 手順:
  //   1. 非表示のまま描画し 20 秒進めても取得 0 回
  //   2. 表示に戻して visibilitychange を発火 → 即座に 1 回取得
  //   3. 5 秒（CHANNEL_EVENTS_RELOAD_MS）進めると 2 回目
  //   4. 再び非表示にすると、それ以降は増えない
  // vi.useFakeTimers() で setTimeout を仮想時間に置き換え、advanceTimersByTimeAsync で時間を進めている。
  it('does not poll while the tab is hidden and resumes when it is visible', async () => {
    // 【補足】jsdom の document.visibilityState は読み取り専用なので、defineProperty で getter を差し替えて切り替える。
    const setVisibility = (value: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
    };
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));

    function TestComponent() {
      useDaemonChannelEvents({ workspaceCwd: '/workspace-a' });
      return null;
    }

    vi.useFakeTimers();
    setVisibility('hidden');
    try {
      await act(async () => root.render((<TestComponent />) as ReactNode));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(actions.listChannelEvents).not.toHaveBeenCalled();

      setVisibility('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(2);

      setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(2);
    } finally {
      // 【補足】他のテストに影響しないよう、表示状態と実タイマーを必ず元に戻す。
      setVisibility('visible');
      vi.useRealTimers();
    }
  });

  // 【補足】リクエスト処理中にタブの非表示/再表示が繰り返されてもポーリングループが 1 本のままであることを検証する
  // 回帰テスト。以前は再表示のたびに run() が追加起動され、各ループがタイマーを張るため、
  // 遅いレスポンス中のタブ切り替えで journal 読み込みが倍々に増えていた（実装側の inFlight フラグで防いでいる）。
  it('keeps one polling loop when visibility is restored mid-request', async () => {
    const setVisibility = (value: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
    };
    // Every request stays pending until the test releases it, so a visibility
    // restore lands in the middle of an in-flight cycle.
    //
    // 日本語
    // どのリクエストもテストが解放するまで保留のままにする。これにより、タブの再表示が
    // 処理中（in-flight）のサイクルの途中に起きる状況を作る。
    const pending: Array<{ resolve: (value: DaemonChannelEventList) => void }> =
      [];
    actions.listChannelEvents.mockImplementation(() => {
      const d = deferred<DaemonChannelEventList>();
      pending.push(d);
      return d.promise;
    });

    function TestComponent() {
      useDaemonChannelEvents({ workspaceCwd: '/workspace-a' });
      return null;
    }
    // 【補足】保留中の最古のリクエストを完了させ、完了後の schedule()（次のタイマー設定）まで進めるヘルパー。
    const release = async () => {
      const d = pending.shift();
      expect(d).toBeDefined();
      await act(async () => {
        d!.resolve(journal('alpha-bot'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    };

    vi.useFakeTimers();
    setVisibility('visible');
    try {
      await act(async () => root.render((<TestComponent />) as ReactNode));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      // Three overlapping hide/show cycles while that request is pending. Each
      // one used to start another run, and every run schedules its own timer.
      //
      // 日本語
      // そのリクエストが保留中の間に、非表示/再表示を 3 回重ねる。以前はこの 1 回ごとに
      // 別の run が始まり、それぞれが自分のタイマーを張っていた。
      for (let cycle = 0; cycle < 3; cycle += 1) {
        setVisibility('hidden');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        setVisibility('visible');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
      }
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      await release();
      // One request per interval, not one per overlapping cycle.
      // 間隔ごとにリクエストは 1 回だけ。重なったサイクルの数だけ増えてはいけない。
      for (let interval = 0; interval < 3; interval += 1) {
        const before = actions.listChannelEvents.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(actions.listChannelEvents.mock.calls.length - before).toBe(1);
        await release();
      }
      expect(pending).toHaveLength(0);
    } finally {
      setVisibility('visible');
      vi.useRealTimers();
    }
  });
});
