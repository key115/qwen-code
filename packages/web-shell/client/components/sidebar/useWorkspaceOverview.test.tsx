// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import type { DaemonAvailability } from '../../daemon/availability.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';
import {
  WORKSPACE_OVERVIEW_MAX_MISSES,
  WORKSPACE_OVERVIEW_POLL_MS,
  useWorkspaceOverview,
  type UseWorkspaceOverviewOptions,
  type WorkspaceOverviewResult,
} from './useWorkspaceOverview';

// 【補足】このファイルの役割: useWorkspaceOverview.ts（1 つのワークスペースについて MCP サーバー・スキル・拡張機能・
// チャネル・コンテキスト（メモリファイル）・フックの概要件数＝facet をデーモンから定期取得する React フック）のテスト。
// 主な呼び出し元は WorkspaceSection.tsx（サイドバーのワークスペース行のチップ表示）と WorkspacesOverviewPanel.tsx。
// 主な観点:
// 1. 要求された facet（items）だけを取得し、1 つが失敗・メソッド欠落・不正な応答でも他は表示する
// 2. cwd 変更・無効化・reloadToken による「ラウンド」（1 回分の一括取得）の切り替えで、古いラウンドの結果を捨てる
// 3. 一時的な失敗では直前の値を保持し、連続 WORKSPACE_OVERVIEW_MAX_MISSES（3）回応答が無ければ facet を失効させる
// 4. ポーリング（既定 30 秒）はタブ表示中のみ行い、ウィンドウ focus 時にも再取得する
// 偽タイマーでポーリング時刻を制御し、各 API は vi.fn() のモックで成功・失敗・保留を切り替える。
//
// 【補足】React の act() 環境であることを知らせるグローバルフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】ワークスペース API ハンドル（client.workspaceByCwd(cwd) の戻り値）が持つ各 facet 取得メソッドのモック。
const workspaceMcp = vi.fn();
const workspaceSkills = vi.fn();
const workspaceExtensions = vi.fn();
const workspaceChannels = vi.fn();
const workspaceMemory = vi.fn();
const workspaceHooks = vi.fn();
const workspaceByCwd = vi.fn();

// 【補足】workspaceByCwd が指定のハンドルを返すモック client を作る。ハンドルから一部メソッドを抜くことで
// 「古いデーモンでそのルートが無い」状況も再現できる。
function makeClient(handle: Record<string, unknown>): DaemonClient {
  workspaceByCwd.mockImplementation(() => handle);
  return { workspaceByCwd } as unknown as DaemonClient;
}

// 【補足】全 facet のメソッドを持つ標準ハンドル。
const fullHandle = {
  workspaceMcp,
  workspaceSkills,
  workspaceExtensions,
  workspaceChannels,
  workspaceMemory,
  workspaceHooks,
};

// 【補足】スキルが count 個あるスキル状態の応答を作るヘルパー（件数の変化で「どのラウンドの結果か」を見分ける）。
function skillsStatus(count: number) {
  return {
    v: 1,
    workspaceCwd: '/w',
    initialized: true,
    skills: Array.from({ length: count }, (_, index) => ({
      name: `skill-${index}`,
    })),
  };
}

// 【補足】latest には直近の描画でフックが返した値が入る。
let root: Root;
let container: HTMLDivElement;
let latest: WorkspaceOverviewResult | undefined;

// 【補足】フックを呼んで戻り値を latest に書き出すだけの検査用コンポーネント。
function Probe({
  client,
  cwd,
  options,
}: {
  client: DaemonClient;
  cwd: string | undefined;
  options: UseWorkspaceOverviewOptions;
}) {
  latest = useWorkspaceOverview(client, cwd, options);
  return null;
}

// 【補足】Probe を描画する。availability（デーモン可用性の監視オブジェクト）が渡されたときだけ
// DaemonAvailabilityContext.Provider で包み、「デーモンが利用不可」の状態をフックへ伝えられるようにする。
async function render(
  client: DaemonClient,
  cwd: string | undefined,
  options: UseWorkspaceOverviewOptions,
  availability?: DaemonAvailability,
): Promise<void> {
  await act(async () => {
    const probe = <Probe client={client} cwd={cwd} options={options} />;
    root.render(
      availability ? (
        <DaemonAvailabilityContext.Provider value={availability}>
          {probe}
        </DaemonAvailabilityContext.Provider>
      ) : (
        probe
      ),
    );
  });
}

// 【補足】マイクロタスク（解決済み Promise のコールバック）を 2 段分流し、モック API の応答と状態更新を反映させる。
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】偽タイマーと描画先を用意し、各 facet API の既定応答を設定する:
// MCP 1 台接続済み、スキル 1 個、拡張機能 2 個（有効 1）、チャネル 1 つ接続済み、
// メモリファイル 2 件・ルール 5 件、フック 1 個。
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
  vi.clearAllMocks();
  workspaceMcp.mockResolvedValue({
    v: 1,
    workspaceCwd: '/w',
    initialized: true,
    discoveryState: 'completed',
    servers: [
      {
        kind: 'mcp_server',
        name: 'a',
        status: 'ok',
        transport: 'stdio',
        disabled: false,
        mcpStatus: 'connected',
      },
    ],
  });
  workspaceSkills.mockResolvedValue(skillsStatus(1));
  workspaceExtensions.mockResolvedValue({
    v: 1,
    workspaceId: 'w',
    workspaceCwd: '/w',
    trusted: true,
    desiredGeneration: 0,
    appliedGeneration: 0,
    extensions: [
      { extensionId: 'a', effectiveActivation: 'enabled' },
      { extensionId: 'b', effectiveActivation: 'disabled' },
    ],
  });
  workspaceChannels.mockResolvedValue({
    revision: '0',
    instances: { gh: { runtime: { state: 'connected' } } },
  });
  workspaceMemory.mockResolvedValue({
    v: 1,
    workspaceCwd: '/w',
    initialized: true,
    files: [],
    totalBytes: 0,
    fileCount: 2,
    ruleCount: 5,
  });
  workspaceHooks.mockResolvedValue({
    v: 1,
    workspaceCwd: '/w',
    initialized: true,
    disabled: false,
    hooks: [{ name: 'lint' }],
    events: {},
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

describe('useWorkspaceOverview', () => {
  // 【補足】enabled=false（ポップオーバーが閉じている等）なら一切取得しない。
  it('does not fetch while disabled', async () => {
    await render(makeClient(fullHandle), '/w', { enabled: false });
    await flush();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    expect(latest?.overview).toBeUndefined();
  });

  // 【補足】items で指定した facet（mcp と context）の API だけを呼び、他の facet は undefined のまま。
  // 応答は表示用の要約（configured / connected 件数など）に変換される。
  it('fetches only the requested facets', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['mcp', 'context'],
    });
    await flush();
    expect(workspaceByCwd).toHaveBeenCalledWith('/w');
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    expect(workspaceMemory).toHaveBeenCalledTimes(1);
    expect(workspaceSkills).not.toHaveBeenCalled();
    expect(workspaceExtensions).not.toHaveBeenCalled();
    expect(workspaceChannels).not.toHaveBeenCalled();
    expect(workspaceHooks).not.toHaveBeenCalled();
    expect(latest?.overview?.mcp).toMatchObject({
      configured: 1,
      connected: 1,
    });
    expect(latest?.overview?.context).toEqual({
      initialized: true,
      fileCount: 2,
      ruleCount: 5,
    });
    expect(latest?.overview?.skills).toBeUndefined();
    expect(latest?.overview?.extensions).toBeUndefined();
    expect(latest?.overview?.channels).toBeUndefined();
    expect(latest?.overview?.hooks).toBeUndefined();
  });

  // 【補足】拡張機能・チャネル・フックの facet も、要求されれば取得して件数に要約する。
  it('maps the daemon-side and opt-in facets when requested', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['extensions', 'channels', 'hooks'],
    });
    await flush();
    expect(workspaceExtensions).toHaveBeenCalledTimes(1);
    expect(workspaceChannels).toHaveBeenCalledTimes(1);
    expect(workspaceHooks).toHaveBeenCalledTimes(1);
    expect(workspaceMcp).not.toHaveBeenCalled();
    expect(latest?.overview).toMatchObject({
      extensions: { total: 2, active: 1 },
      channels: { configured: 1, connected: 1, failed: 0 },
      hooks: { initialized: true, count: 1, disabled: false },
    });
  });

  // 【補足】スキル取得が失敗しても、メモリ取得メソッドが存在しなくても（古いデーモン）、MCP は表示される。
  // `const { workspaceMemory: _omit, ...withoutMemory } = fullHandle` は分割代入で特定プロパティだけを除いたコピーを作る書き方。
  it('keeps other facets when one call fails and survives a missing method', async () => {
    workspaceSkills.mockRejectedValue(new Error('404'));
    const { workspaceMemory: _omit, ...withoutMemory } = fullHandle;
    await render(makeClient(withoutMemory), '/w', {
      enabled: true,
      items: ['mcp', 'skills', 'context'],
    });
    await flush();
    expect(latest?.overview?.mcp).toBeDefined();
    expect(latest?.overview?.skills).toBeUndefined();
    expect(latest?.overview?.context).toBeUndefined();
  });

  // 【補足】チャネルが 200 だが中身の欠けた応答を返すと要約処理が例外を投げる。その facet だけ不明扱いにして、
  // 正常な MCP は表示される。
  it('keeps other facets when one answers with a malformed body', async () => {
    // A reduced 200 body makes the summarizer throw; that facet stays
    // unknown and the healthy ones still land.
    // 中身が欠けた 200 の応答では要約処理（summarizer）が例外を投げる。その facet は不明のままにし、
    // 正常な facet は通常どおり反映される。
    workspaceChannels.mockResolvedValue({});
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['mcp', 'channels'],
    });
    await flush();
    expect(latest?.overview?.mcp).toBeDefined();
    expect(latest?.overview?.channels).toBeUndefined();
  });

  // 【補足】items にスキルを追加したら追加分を取得し、items を空にしたら概要全体が undefined になる。
  it('fetches a facet added to the requested set', async () => {
    const client = makeClient(fullHandle);
    await render(client, '/w', { enabled: true, items: ['mcp'] });
    await flush();
    expect(workspaceSkills).not.toHaveBeenCalled();
    await render(client, '/w', { enabled: true, items: ['mcp', 'skills'] });
    await flush();
    expect(workspaceSkills).toHaveBeenCalledTimes(1);
    expect(latest?.overview?.skills?.total).toBe(1);
    await render(client, '/w', { enabled: true, items: [] });
    await flush();
    expect(latest?.overview).toBeUndefined();
  });

  // 【補足】旧 cwd（/w）の MCP 取得を保留にしたまま cwd を /w2 に変えると、新 cwd で取得し直す。
  // その後に旧 cwd の応答（'stale' サーバー）が遅れて届いても、新 cwd の表示（0 台）を上書きしない。
  it('refetches for a new cwd and discards the old cwd round still in flight', async () => {
    let resolveOld: (value: unknown) => void = () => {};
    const oldMcp = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    const newMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/w2',
      initialized: true,
      discoveryState: 'completed',
      servers: [],
    });
    workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/w2' ? { workspaceMcp: newMcp } : { workspaceMcp: oldMcp },
    );
    const client = { workspaceByCwd } as unknown as DaemonClient;
    await render(client, '/w', { enabled: true, items: ['mcp'] });
    await flush();
    expect(oldMcp).toHaveBeenCalledTimes(1);
    await render(client, '/w2', { enabled: true, items: ['mcp'] });
    await flush();
    expect(workspaceByCwd).toHaveBeenCalledWith('/w2');
    expect(latest?.overview?.mcp?.configured).toBe(0);
    await act(async () => {
      resolveOld({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        discoveryState: 'completed',
        servers: [
          {
            kind: 'mcp_server',
            name: 'stale',
            status: 'ok',
            transport: 'stdio',
            disabled: false,
            mcpStatus: 'connected',
          },
        ],
      });
    });
    await flush();
    expect(latest?.overview?.mcp?.configured).toBe(0);
  });

  // 【補足】reloadToken で 2 回目のラウンドを開始し、先に届いた新しい結果（2 個）を表示した後、
  // 1 回目のラウンドが古い結果（1 個）で遅れて解決しても無視する。
  it('ignores an older round that lands after a newer one', async () => {
    let resolveSlow: (value: unknown) => void = () => {};
    workspaceSkills
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      )
      .mockResolvedValueOnce(skillsStatus(2));
    const client = makeClient(fullHandle);
    await render(client, '/w', {
      enabled: true,
      items: ['skills'],
      reloadToken: 0,
    });
    await flush();
    expect(latest?.overview).toBeUndefined();
    // Round 2 (reload token) lands first.
    // 2 回目のラウンド（reloadToken による）が先に届く。
    await render(client, '/w', {
      enabled: true,
      items: ['skills'],
      reloadToken: 1,
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
    // Round 1 resolves late with older data and must not win.
    // 1 回目のラウンドが古いデータで遅れて解決するが、こちらが勝ってはいけない。
    await act(async () => {
      resolveSlow(skillsStatus(1));
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
  });

  // 【補足】失敗が続いても MAX_MISSES - 1 回までは直前の値（1 個）を表示し続け、MAX_MISSES 回目で facet を消す
  // （古い値を永遠に表示し続けない）。その後に成功すれば再び表示される。
  it('drops a facet after consecutive unanswered rounds', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['skills'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(1);
    workspaceSkills.mockRejectedValue(new Error('route gone'));
    for (let round = 1; round < WORKSPACE_OVERVIEW_MAX_MISSES; round += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1_000);
      });
      await flush();
      expect(latest?.overview?.skills?.total).toBe(1);
    }
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(latest?.overview?.skills).toBeUndefined();
    // A later answer restores it.
    // その後の応答で再び表示される。
    workspaceSkills.mockResolvedValue(skillsStatus(4));
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(4);
  });

  // 【補足】前の cwd で取得したスキル件数を、次の cwd（スキル取得に失敗する）へ「直前の値」として持ち越さない。
  // 失敗時の値保持は同じワークスペース内の一時的な失敗に限る。
  it('never carries a facet from the previous cwd into the next one', async () => {
    const wMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      discoveryState: 'completed',
      servers: [],
    });
    const w2Mcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/w2',
      initialized: true,
      discoveryState: 'completed',
      servers: [],
    });
    workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/w2'
        ? { workspaceMcp: w2Mcp, workspaceSkills }
        : { workspaceMcp: wMcp, workspaceSkills },
    );
    const client = { workspaceByCwd } as unknown as DaemonClient;
    await render(client, '/w', { enabled: true, items: ['mcp', 'skills'] });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(1);
    // The next workspace cannot answer skills at all.
    // 次のワークスペースはスキルにまったく応答できない。
    workspaceSkills.mockRejectedValue(new Error('no route'));
    await render(client, '/w2', { enabled: true, items: ['mcp', 'skills'] });
    await flush();
    expect(latest?.overview?.mcp).toBeDefined();
    expect(latest?.overview?.skills).toBeUndefined();
  });

  // 【補足】デーモンが応答しなくなった（ハング）場合の失効テスト。リクエストのタイムアウトとポーリング間隔が同じなので、
  // 各ラウンドは次のラウンドに置き換えられた直後にタイムアウトで失敗する。「現在のラウンドの失敗だけ数える」
  // 実装だと失敗が一度も数えられず古い値が凍結表示されるため、置き換え済みのラウンドの失敗も数えることを確認する。
  it('expires facets during a hang even though every round is superseded', async () => {
    // The SDK's request deadline equals the poll cadence: once the daemon
    // stops answering, each round times out right after the next tick has
    // replaced it, so no round is ever "current" when it lands.
    // SDK のリクエスト期限はポーリング間隔と等しい: デーモンが応答しなくなると、各ラウンドは次の tick で
    // 置き換えられた直後にタイムアウトするため、結果が届いた時点で「現在の」ラウンドであるものは 1 つも無い。
    const timeoutMs = WORKSPACE_OVERVIEW_POLL_MS;
    workspaceMcp.mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('request timed out')), timeoutMs);
        }),
    );
    workspaceMcp.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      discoveryState: 'completed',
      servers: [
        {
          kind: 'mcp_server',
          name: 'a',
          status: 'ok',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
        },
      ],
    });
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['mcp'],
    });
    await flush();
    expect(latest?.overview?.mcp?.configured).toBe(1);
    // Each tick starts a round and lets the previous one time out just after
    // it was superseded; the facet is still carried over until three such
    // rounds have gone unanswered.
    // 各 tick で新しいラウンドが始まり、前のラウンドは置き換えられた直後にタイムアウトする。
    // そうした未応答のラウンドが 3 回になるまでは、facet は引き継がれたまま表示される。
    for (let tick = 1; tick <= WORKSPACE_OVERVIEW_MAX_MISSES; tick += 1) {
      await act(async () => {
        vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
      });
      await flush();
      expect(latest?.overview?.mcp?.configured).toBe(1);
    }
    await act(async () => {
      vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
    });
    await flush();
    // The third unanswered round expires the facet: unavailable, not frozen.
    // 3 回目の未応答ラウンドで facet は失効する: 古い値で凍結せず「利用不可」として扱う。
    expect(latest?.overview?.mcp).toBeUndefined();
  });

  // 【補足】共有のデーモン可用性監視（DaemonAvailability）が「利用不可」になった場合のテスト。
  // offlineDaemon() はオフラインで始まる偽デーモンのフィクスチャで、availability.check(true) で利用不可を確定させる。
  // 1. 接続中に MCP を表示 → 2. ポップオーバーを閉じる（enabled=false）→ 3. 利用不可を確定 →
  // 4. 障害中に再度開くと、保持していた古いスナップショットではなく「facet 無し」の概要が表示される。
  it('expires the shown facets when the shared daemon goes unavailable', async () => {
    const { availability } = offlineDaemon('http://daemon');
    try {
      await render(
        makeClient(fullHandle),
        '/w',
        { enabled: true, items: ['mcp'] },
        availability,
      );
      await flush();
      expect(latest?.overview?.mcp).toBeDefined();
      // Close the popover before the outage: the `!active` branch clears the
      // live snapshot, so only the retained one could still show the facets.
      // 障害の前にポップオーバーを閉じる: `!active` の分岐でライブのスナップショットは消えるので、
      // facet を表示し得るのは保持（retained）されたスナップショットだけになる。
      await render(
        makeClient(fullHandle),
        '/w',
        { enabled: false, items: ['mcp'] },
        availability,
      );
      await flush();
      expect(latest?.overview).toBeUndefined();
      await act(async () => {
        await availability.check(true);
      });
      await flush();
      // Reopening during the outage must overwrite the retained snapshot with
      // a defined, facet-less one instead of leaving it untouched.
      // 障害中に開き直したときは、保持されたスナップショットをそのまま残さず、
      // 定義済みだが facet を持たないスナップショットで上書きしなければならない。
      await render(
        makeClient(fullHandle),
        '/w',
        { enabled: true, items: ['mcp'] },
        availability,
      );
      await flush();
      expect(latest?.overview).toBeDefined();
      expect(latest?.overview?.mcp).toBeUndefined();
    } finally {
      availability.dispose();
    }
  });

  // 【補足】/w → /w2 → /w と往復（round trip）した場合、往復前の /w のラウンドが遅れて失敗しても、
  // cwd が同じ '/w' だからといって現在のセッションの失敗回数に数えない。数えてしまうと猶予が 1 回分減り、
  // 本当の失敗 2 回で早すぎる失効が起きる。
  it('does not book a round from before a cwd round trip into the new session', async () => {
    let rejectHeld: (reason: unknown) => void = () => {};
    workspaceSkills
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectHeld = reject;
          }),
      )
      .mockResolvedValueOnce(skillsStatus(9))
      .mockResolvedValueOnce(skillsStatus(2))
      .mockRejectedValue(new Error('daemon down'));
    const client = makeClient(fullHandle);
    // Round held in flight for /w, then an A→B→A round trip.
    // /w のラウンドを実行中のまま保留し、その後 A→B→A と往復する。
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await render(client, '/w2', { enabled: true, items: ['skills'] });
    await flush();
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
    // The held round lands rejected; it passes the cwd guard (both '/w')
    // but belongs to the session before the round trip.
    // 保留していたラウンドが失敗として届く。cwd のチェック（どちらも '/w'）は通過するが、
    // これは往復前のセッションに属するラウンドである。
    await act(async () => {
      rejectHeld(new Error('request timed out'));
    });
    await flush();
    // Two real failures are still inside the three-round grace.
    // 本当の失敗 2 回は、まだ 3 ラウンドの猶予の範囲内。
    for (let tick = 1; tick <= WORKSPACE_OVERVIEW_MAX_MISSES - 1; tick += 1) {
      await act(async () => {
        vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
      });
      await flush();
    }
    expect(latest?.overview?.skills?.total).toBe(2);
    // The third real failure expires it.
    // 本当の失敗が 3 回目になると失効する。
    await act(async () => {
      vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
    });
    await flush();
    expect(latest?.overview?.skills).toBeUndefined();
  });

  // 【補足】前のテストの逆: 往復前のラウンドが遅れて「成功」しても、そのデータは捨て、現在のセッションの
  // 失敗回数（miss budget）もリセットしない。リセットされると失効が不当に先延ばしされる。
  it('does not let a stale success from before a round trip refill the miss budget', async () => {
    let resolveHeld: (value: unknown) => void = () => {};
    workspaceSkills
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveHeld = resolve;
          }),
      )
      .mockResolvedValueOnce(skillsStatus(9))
      .mockResolvedValueOnce(skillsStatus(2))
      .mockRejectedValue(new Error('daemon down'));
    const client = makeClient(fullHandle);
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await render(client, '/w2', { enabled: true, items: ['skills'] });
    await flush();
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
    // Two unanswered rounds spend most of the grace.
    // 未応答のラウンド 2 回で猶予の大半を使い切る。
    for (let tick = 1; tick <= WORKSPACE_OVERVIEW_MAX_MISSES - 1; tick += 1) {
      await act(async () => {
        vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
      });
      await flush();
    }
    expect(latest?.overview?.skills?.total).toBe(2);
    // The pre-round-trip round lands a late success: its data is already
    // discarded, and it must not zero the current session's misses either.
    // 往復前のラウンドが遅れて成功として届く: そのデータは既に破棄済みであり、
    // 現在のセッションの失敗回数をゼロに戻すこともしてはいけない。
    await act(async () => {
      resolveHeld(skillsStatus(1));
    });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
    });
    await flush();
    expect(latest?.overview?.skills).toBeUndefined();
  });

  // 【補足】ラウンド実行中に一度無効化して再度有効化した（折りたたんで再展開した）場合も、
  // 無効化前のラウンドの失敗を新しいセッションの失敗回数に数えない（2 回の失敗ではまだ失効しない）。
  it('does not book a round from before a disable/enable cycle into the new session', async () => {
    let rejectHeld: (reason: unknown) => void = () => {};
    workspaceSkills
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectHeld = reject;
          }),
      )
      .mockResolvedValueOnce(skillsStatus(2))
      .mockRejectedValue(new Error('daemon down'));
    const client = makeClient(fullHandle);
    // Collapse while the round is in flight, then expand again.
    // ラウンドの実行中に折りたたみ、再び展開する。
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await render(client, '/w', { enabled: false, items: ['skills'] });
    await render(client, '/w', { enabled: true, items: ['skills'] });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
    await act(async () => {
      rejectHeld(new Error('request timed out'));
    });
    await flush();
    for (let tick = 1; tick <= WORKSPACE_OVERVIEW_MAX_MISSES - 1; tick += 1) {
      await act(async () => {
        vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS);
      });
      await flush();
    }
    expect(latest?.overview?.skills?.total).toBe(2);
  });

  // 【補足】無効化で概要は消え、再度有効化したらポーリングを待たずすぐ取得し直す。
  it('refetches as soon as it is enabled again', async () => {
    const client = makeClient(fullHandle);
    await render(client, '/w', { enabled: true, items: ['mcp'] });
    await flush();
    expect(latest?.overview?.mcp).toBeDefined();
    await render(client, '/w', { enabled: false, items: ['mcp'] });
    await flush();
    expect(latest?.overview).toBeUndefined();
    await render(client, '/w', { enabled: true, items: ['mcp'] });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(2);
    expect(latest?.overview?.mcp).toBeDefined();
  });

  // 【補足】1 回だけの一時的な失敗（blip）では、直前の値を表示し続ける（表示がちらつかない）。
  it('keeps the last known value of a facet across a transient failure', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['skills'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(1);
    workspaceSkills.mockRejectedValueOnce(new Error('blip'));
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(workspaceSkills).toHaveBeenCalledTimes(2);
    expect(latest?.overview?.skills?.total).toBe(1);
  });

  // 【補足】次のポーリングで新しい値が成功したら、それで表示を更新する。
  it('lands a later successful round over the previous snapshot', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['skills'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(1);
    workspaceSkills.mockResolvedValueOnce(skillsStatus(2));
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await flush();
    expect(latest?.overview?.skills?.total).toBe(2);
  });

  // 【補足】タブが非表示（visibilityState === 'hidden'）の間はポーリングを止め、表示に戻れば再開する。
  // ウィンドウの focus イベントでも即座に再取得する。jsdom の visibilityState は defineProperty で差し替えている。
  it('polls only while the document is visible and refetches on focus', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['mcp'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(2);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(3);
  });

  // 【補足】ポーリング間隔の既定値は 30 秒。1ms 手前では呼ばれず、ちょうどで呼ばれる境界値テスト。
  it('polls at the 30s default when no interval is given', async () => {
    await render(makeClient(fullHandle), '/w', {
      enabled: true,
      items: ['mcp'],
    });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(WORKSPACE_OVERVIEW_POLL_MS - 1);
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(2);
  });

  // 【補足】無効化したら概要を消し、以後時間が経ってもポーリングしない。
  it('clears the snapshot and stops polling once disabled', async () => {
    const client = makeClient(fullHandle);
    await render(client, '/w', {
      enabled: true,
      items: ['mcp'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(latest?.overview?.mcp).toBeDefined();
    await render(client, '/w', {
      enabled: false,
      items: ['mcp'],
      pollIntervalMs: 1_000,
    });
    await flush();
    expect(latest?.overview).toBeUndefined();
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
  });

  // 【補足】取得中に無効化された場合、その後に届いた応答は反映しない。
  it('drops a round still in flight when disabled before it lands', async () => {
    let resolveMcp: (value: unknown) => void = () => {};
    workspaceMcp.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMcp = resolve;
        }),
    );
    const client = makeClient(fullHandle);
    await render(client, '/w', { enabled: true, items: ['mcp'] });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    expect(latest?.overview).toBeUndefined();
    await render(client, '/w', { enabled: false, items: ['mcp'] });
    await act(async () => {
      resolveMcp({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        servers: [],
      });
    });
    await flush();
    expect(latest?.overview).toBeUndefined();
  });

  // 【補足】reloadToken（外部からの再読み込み要求）が変わったら取得し直す。
  it('refetches when the reload token changes', async () => {
    const client = makeClient(fullHandle);
    await render(client, '/w', {
      enabled: true,
      items: ['mcp'],
      reloadToken: 0,
    });
    await flush();
    await render(client, '/w', {
      enabled: true,
      items: ['mcp'],
      reloadToken: 1,
    });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(2);
  });

  // 【補足】items が毎回新しい配列でも、内容（順序違いを含む）が同じなら再取得しない。
  // 呼び出し側が毎回配列リテラルを渡しても無駄なリクエストが発生しないようにするため。
  it('does not refetch for a fresh but equal items array', async () => {
    const client = makeClient(fullHandle);
    await render(client, '/w', { enabled: true, items: ['mcp', 'skills'] });
    await flush();
    await render(client, '/w', { enabled: true, items: ['skills', 'mcp'] });
    await flush();
    await render(client, '/w', { enabled: true, items: ['mcp', 'skills'] });
    await flush();
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    expect(workspaceSkills).toHaveBeenCalledTimes(1);
  });
});
