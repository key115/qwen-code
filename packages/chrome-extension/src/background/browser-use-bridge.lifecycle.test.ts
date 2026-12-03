/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';

// 【補足】このファイルの役割: browser-use-bridge.js（Chrome 拡張の Browser Use ブリッジ）の
// 「タブの所有権とライフサイクル」に関する細かい競合・障害ケースを検証するテスト集。
// 主要な概念:
// - セッション（browserSessionId）: エージェント側の 1 接続。複数セッション（ここでは 'test-session' と 'B'）が同時に存在しうる
// - タブの所有権（tabOwners）: どのセッションがそのタブを操作中か。他セッションが奪おうとすると TAB_OWNERSHIP_CONFLICT
// - agentOwnedTabs: エージェントが作成/派生させた（閉じてよい）タブ。managedTabs: グループ化等の後始末が残っているタブ
// - 派生タブ（derivedTabParents）: エージェントの入力直後に制御中タブから開いたポップアップ
// - ユーザーによるキャンセル: Chrome のデバッグ中バーで「キャンセル」→ debugger.onDetach（reason: canceled_by_user）
// - Service Worker の再起動: 状態は chrome.storage.session に保存され、restoreState() で復元・後始末される
// 手法: ブリッジのソースを node:vm で実行し、偽の chrome API を注入する。偽タイマーで時間を制御し、
// gate()/pauseCommand() で特定の非同期処理を任意のタイミングまで止めて競合状態を再現する。

const source = await readFile(
  new URL('./browser-use-bridge.js', import.meta.url),
  'utf8',
);
afterEach(() => vi.useRealTimers());

// 【補足】chrome.webNavigation.onCreatedNavigationTarget（あるタブから新しいタブ/ポップアップが開かれた）
// イベントの引数を、タブ情報から組み立てるヘルパー。pendingUrl（遷移予定の URL）があればそれを優先する。
function navigationTarget(tab: {
  id: number;
  openerTabId: number;
  url: string;
  pendingUrl?: string;
}) {
  return {
    tabId: tab.id,
    sourceTabId: tab.openerTabId,
    timeStamp: Date.now(),
    url: tab.pendingUrl || tab.url,
  };
}

// 【補足】テストごとの環境（fixture）を作る:
// 1. 偽タイマーを有効化し、各 chrome.*.onXxx.addListener で登録されたリスナーを listeners に集める（emit で発火できる）
// 2. 仮想タブ（id 1 の https ページ）、デバッガのアタッチ状態（attached）、storage.session（saved）などを用意
// 3. ブリッジのソースを vm で実行し、内部の dispatch や状態コレクションを取り出して api とする
// 4. 'test-session' と 'B' の 2 セッションを開いた状態で返す
// 引数 alarms/localState を前回の fixture から引き継ぐと「Service Worker の再起動」を再現できる。
// startupStorageFailure: true なら起動時の storage.session.get を 1 回失敗させる。
async function fixture(
  alarms = new Map<string, chrome.alarms.AlarmCreateInfo>(),
  localState: Record<string, unknown> = {},
  startupStorageFailure = false,
) {
  vi.useFakeTimers();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const event = (name: string) => ({
    addListener: (listener: (...args: unknown[]) => void) =>
      listeners.set(name, listener),
  });
  const emit = (name: string, ...args: unknown[]) =>
    listeners.get(name)?.(...args);
  const tabs = new Map<number, Record<string, unknown>>([
    [1, { id: 1, url: 'https://example.test', windowId: 1, groupId: -1 }],
  ]);
  const attached = new Set<number>();
  const saved: Record<string, unknown> = {};
  const port = {
    onMessage: event('message'),
    onDisconnect: event('disconnect'),
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  let nextTab = 2;
  let nextGroup = 10;
  const chromeApi = {
    runtime: { id: 'extension-id', connectNative: vi.fn(() => port) },
    alarms: {
      onAlarm: event('alarm'),
      create: vi.fn(
        async (name: string, info: chrome.alarms.AlarmCreateInfo) => {
          alarms.set(name, info);
        },
      ),
      get: vi.fn(async (name: string) => alarms.get(name)),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({ ...localState })),
        set: vi.fn(async (value: Record<string, unknown>) => {
          Object.assign(localState, structuredClone(value));
        }),
      },
      session: {
        get: vi.fn(async () => saved),
        set: vi.fn(async (value: Record<string, unknown>) => {
          Object.assign(saved, structuredClone(value));
        }),
      },
    },
    tabs: {
      query: vi.fn(async () => [...tabs.values()]),
      get: vi.fn(async (id: number) => {
        if (!tabs.has(id)) throw new Error('No tab');
        return tabs.get(id);
      }),
      create: vi.fn(async () => {
        const id = nextTab++;
        const tab = { id, url: 'about:blank', windowId: 1, groupId: -1 };
        tabs.set(tab.id, tab);
        return tab;
      }),
      remove: vi.fn(async (id: number) => {
        tabs.delete(id);
        attached.delete(id);
        emit('removed', id);
      }),
      group: vi.fn(async (arg: { tabIds: number[]; groupId?: number }) => {
        const groupId = arg.groupId ?? nextGroup++;
        for (const id of arg.tabIds) tabs.get(id)!.groupId = groupId;
        return groupId;
      }),
      ungroup: vi.fn(async (id: number) => {
        if (tabs.has(id)) tabs.get(id)!.groupId = -1;
      }),
      onRemoved: event('removed'),
    },
    webNavigation: { onCreatedNavigationTarget: event('navigationTarget') },
    tabGroups: {
      get: vi.fn(async () => ({ title: 'Qwen Browser' })),
      update: vi.fn(async () => ({})),
    },
    debugger: {
      attach: vi.fn(async ({ tabId }: { tabId: number }) => {
        if (attached.has(tabId))
          throw new Error('Another debugger is already attached');
        attached.add(tabId);
      }),
      detach: vi.fn(async ({ tabId }: { tabId: number }) => {
        attached.delete(tabId);
      }),
      sendCommand: vi.fn(async () => ({})),
      onDetach: event('detached'),
      onEvent: event('debuggerEvent'),
    },
  };
  if (startupStorageFailure)
    chromeApi.storage.session.get.mockRejectedValueOnce(
      new Error('storage temporarily unavailable'),
    );
  const context = vm.createContext({
    chrome: chromeApi,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    Date,
    Error,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    atob,
  });
  vm.runInContext(source, context);
  const api = vm.runInContext(
    `({dispatch: (method, params = {}) => dispatch(method, params, 'test-session'), sessionDispatch: dispatch, restoreState, sessions, attachedTabs, agentOwnedTabs, managedTabs, tabOwners, derivedTabParents})`,
    context,
  ) as {
    sessionDispatch(
      method: string,
      params: Record<string, unknown>,
      session: string,
    ): Promise<unknown>;
    sessions: Map<string, unknown>;
    restoreState(): Promise<void>;
    dispatch(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<unknown>;
    attachedTabs: Set<number>;
    agentOwnedTabs: Set<number>;
    managedTabs: Set<number>;
    tabOwners: Map<number, unknown>;
    derivedTabParents: Map<number, number>;
  };
  await vi.advanceTimersByTimeAsync(0);
  await api.sessionDispatch('session.open', {}, 'test-session');
  await api.sessionDispatch('session.open', {}, 'B');
  return {
    ...api,
    chromeApi,
    tabs,
    attached,
    saved,
    localState,
    alarms,
    emit,
    port,
  };
}

// 【補足】「関門（gate）」ヘルパー。block() は finish() が呼ばれるまで完了しない Promise を返し、
// モック内で await block() すると、その処理をテスト側が指定したタイミングまで止められる。
// finish() 時に block() が実際に呼ばれていたか（entered）も確認し、意図した処理を止めたことを保証する。
function gate() {
  let resolve!: () => void;
  let entered = false;
  const wait = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    block() {
      entered = true;
      return wait;
    },
    finish() {
      expect(entered).toBe(true);
      resolve();
    },
  };
}

const ownershipConflict = { code: 'TAB_OWNERSHIP_CONFLICT' };

type Fixture = Awaited<ReturnType<typeof fixture>>;

// 【補足】よく使う補助関数:
// - Fixture: fixture() の戻り値の型（Awaited で Promise を外し、ReturnType で関数の戻り値型を取得）
// - pauseCommand: 次の debugger.sendCommand 1 回を保留し、再開用の finish を返す
// - pendingCommand: 保留される cdp.send を実際に投げ、進行中のコマンドを作る
// - pressEnter: Enter キー入力（派生ポップアップを許可する「エージェント入力」の一種）を送る
// - popupTab: id 3 のポップアップ（既定では id 1 から開かれた）を仮想タブに追加する
// - claimB: セッション B から同じタブにアタッチを試みる（所有権の競合確認用）
function pauseCommand(f: Fixture) {
  const { block, finish } = gate();
  f.chromeApi.debugger.sendCommand.mockImplementationOnce(async () => {
    await block();
    return {};
  });
  return finish;
}

async function pendingCommand(f: Fixture, tabId = 1) {
  const finish = pauseCommand(f);
  const command = f.dispatch('cdp.send', { tabId, method: 'Runtime.evaluate' });
  await vi.advanceTimersByTimeAsync(0);
  return { command, finish };
}

const pressEnter = (f: Fixture, tabId = 1) =>
  f.dispatch('cdp.send', {
    tabId,
    method: 'Input.dispatchKeyEvent',
    params: { type: 'keyDown', key: 'Enter' },
  });

function popupTab(f: Fixture, overrides = {}) {
  const popup = {
    id: 3,
    openerTabId: 1,
    url: 'https://popup.test',
    windowId: 1,
    ...overrides,
  };
  f.tabs.set(popup.id, popup);
  return popup;
}

const claimB = (f: Fixture, tabId = 1) =>
  f.sessionDispatch('tabs.attach', { tabId }, 'B');

// 【補足】Service Worker 再起動後の復元: 前の Worker が所有していたタブ（1, 3）は閉じずにユーザーへ返し、
// グループを解除し、保存済みの所有権・派生関係を空にする。存在しないタブ（99）は単に無視される。
test('preserves abandoned pages, releases their ownership and ungroups them on worker recovery', async () => {
  const f = await fixture();
  f.tabs.set(3, {
    id: 3,
    url: 'https://example.test/other',
    windowId: 2,
    groupId: 10,
  });
  Object.assign(f.saved, {
    agentOwnedTabs: [1, 3, 99],
    derivedTabParents: [[99, 1]],
  });

  await expect(f.restoreState()).resolves.toBeUndefined();

  expect(f.chromeApi.tabs.ungroup).toHaveBeenCalledWith(3);
  expect(f.tabs.get(3)?.groupId).toBe(-1);
  expect(f.saved.agentOwnedTabs).toEqual([]);
  expect(f.saved.derivedTabParents).toEqual([]);
  expect(f.tabs.has(1)).toBe(true);
});

// 【補足】Chrome がデバッガを実際に解放する（detach の完了）まで、detach の完了報告も再アタッチも待つこと。
// 待たずに再アタッチすると "Another debugger is already attached" で失敗してしまう。
test('detach and reattach wait for Chrome to actually release its debugger', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  const { block, finish } = gate();
  f.chromeApi.debugger.detach.mockImplementationOnce(async ({ tabId }) => {
    await block();
    f.attached.delete(tabId);
  });
  let released = false;
  const release = f.dispatch('tabs.detach', { tabId: 1 }).then(() => {
    released = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  let reattached = false;
  const attach = f.dispatch('tabs.attach', { tabId: 1 }).then(() => {
    reattached = true;
  });
  // Observe rejections immediately too, so the red baseline has no unhandled rejection.
  // reject もすぐに観測しておき、修正前（テストが赤になる状態）でも未処理の reject（unhandled rejection）が出ないようにする。
  const result = Promise.allSettled([release, attach]);
  await vi.advanceTimersByTimeAsync(500);
  expect(released).toBe(false);
  expect(reattached).toBe(false);
  expect(f.chromeApi.debugger.attach).toHaveBeenCalledTimes(1);
  finish();
  expect(await result).toEqual([
    { status: 'fulfilled', value: undefined },
    { status: 'fulfilled', value: undefined },
  ]);
  expect(f.attached.has(1)).toBe(true);
});

// 【補足】detach が失敗したら「アタッチ中」のまま扱い、成功と報告しないこと（再試行で正しく解放できる）。
test('failed detach retains attachment and does not report successful release', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.chromeApi.debugger.detach.mockRejectedValueOnce(new Error('detach failed'));
  await expect(f.dispatch('tabs.detach', { tabId: 1 })).rejects.toThrow(
    'detach failed',
  );
  expect(f.attachedTabs.has(1)).toBe(true);
  await f.dispatch('tabs.detach', { tabId: 1 });
  expect(f.attachedTabs.has(1)).toBe(false);
});

// 【補足】カーソル表示オーバーレイの注入は補助的（advisory）なもの。その CDP コマンドが応答しなくても、
// デバッガの解放（detach）を妨げないこと。
test('a pending advisory overlay does not block debugger release', async () => {
  const f = await fixture();
  const finish = pauseCommand(f);
  const attaching = f.dispatch('tabs.attach', { tabId: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.attached.has(1)).toBe(true);
  let released = false;
  const release = f.dispatch('tabs.detach', { tabId: 1 }).then(() => {
    released = true;
  });
  await vi.advanceTimersByTimeAsync(500);
  expect(released).toBe(true);
  expect(f.attached.has(1)).toBe(false);
  finish();
  await Promise.all([attaching, release]);
});

// 【補足】他のツール（DevTools 等）が既にアタッチしているタブには TAB_DEBUGGER_CONFLICT を返し、
// 相手のデバッガを勝手にデタッチしないこと。
test('a foreign debugger still causes a conflict and is never detached', async () => {
  const f = await fixture();
  f.attached.add(1);
  await expect(f.dispatch('tabs.attach', { tabId: 1 })).rejects.toMatchObject({
    code: 'TAB_DEBUGGER_CONFLICT',
  });
  expect(f.chromeApi.debugger.detach).not.toHaveBeenCalled();
});

// 【補足】キー入力のうちポップアップを開きうるのは Enter（フォーム送信等）だけとみなし、
// スペースキー入力の後に開いたポップアップは派生タブとして扱わないこと（%j は値を JSON 形式で表示）。
test.each([' ', 'Enter'])(
  'only Enter input can claim a later popup (key=%j)',
  async (key) => {
    const f = await fixture();
    await f.dispatch('tabs.attach', { tabId: 1 });
    await f.dispatch('cdp.send', {
      tabId: 1,
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyDown', key, text: key },
    });
    const popup = popupTab(f);
    f.emit('navigationTarget', navigationTarget(popup));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.agentOwnedTabs.has(3)).toBe(key === 'Enter');
    expect(f.derivedTabParents.has(3)).toBe(key === 'Enter');
  },
);

test('a popup known only by its pending URL stays controllable', async () => {
  // `chrome.tabs.onCreated` delivers a cross-origin popup with an empty `url`
  // and the destination in `pendingUrl`. The claim already keys on
  // `pendingUrl`; the runtime's immediate `tabs.get` must not then reject the
  // same tab as unsupported because it only looked at `url`.
  //
  // 日本語
  // `chrome.tabs.onCreated` はクロスオリジンのポップアップを、`url` が空で遷移先が `pendingUrl` に入った状態で届ける。
  // 所有権の取得（claim）は既に `pendingUrl` を見ている。その直後のランタイムの `tabs.get` が `url` だけを見て、
  // 同じタブを「非対応」として拒否してはならない。
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  await pressEnter(f);
  const popup = popupTab(f, { url: '', pendingUrl: 'https://popup.test/cart' });
  f.emit('navigationTarget', navigationTarget(popup));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.agentOwnedTabs.has(3)).toBe(true);
  await expect(f.dispatch('tabs.get', { tabId: 3 })).resolves.toMatchObject({
    providerTabId: 3,
  });
  await expect(f.dispatch('tabs.attach', { tabId: 3 })).resolves.toBeDefined();
});

// 【補足】tabs.create の途中（所有権の保存、またはデバッガのアタッチ）で失敗したら、
// 作ったばかりの新しいタブだけを閉じ、所有権などの状態も残さないこと（既存のユーザータブ 1 は無傷）。
test.each(['persist', 'attach'])(
  'create failure during %s removes only the new tab',
  async (stage) => {
    const f = await fixture();
    if (stage === 'persist')
      f.chromeApi.storage.session.set.mockRejectedValueOnce(
        new Error('create failed'),
      );
    if (stage === 'attach')
      f.chromeApi.debugger.attach.mockRejectedValueOnce(
        new Error('create failed'),
      );
    f.chromeApi.tabs.remove.mockImplementationOnce(async (id) => {
      f.tabs.delete(id);
      f.attached.delete(id);
    });
    await expect(f.dispatch('tabs.create', {})).rejects.toThrow(
      'create failed',
    );
    expect([...f.tabs.keys()]).toEqual([1]);
    expect(f.agentOwnedTabs.size).toBe(0);
    expect(f.derivedTabParents.size).toBe(0);
    expect(f.attached.size).toBe(0);
    expect(f.saved.agentOwnedTabs).toEqual([]);
  },
);

// 【補足】派生ポップアップをユーザーがキャンセル（デバッグ中バーで取り消し）したら、グループ解除・所有権と派生関係の削除・
// 永続状態の更新を行い、バックエンドへ qwenBrowser.detached を通知すること。ユーザーの意思を最優先するため。
test('user cancellation releases derived ownership, grouping and persisted state', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  await pressEnter(f);
  const popup = popupTab(f);
  f.emit('navigationTarget', navigationTarget(popup));
  await vi.advanceTimersByTimeAsync(0);
  await f.dispatch('tabs.attach', { tabId: 3 });
  f.attached.delete(3);
  f.emit('detached', { tabId: 3 }, 'canceled_by_user');
  await vi.advanceTimersByTimeAsync(0);
  expect(f.tabs.get(3)?.groupId).toBe(-1);
  expect(f.agentOwnedTabs.has(3)).toBe(false);
  expect(f.derivedTabParents.has(3)).toBe(false);
  expect(f.saved.agentOwnedTabs).toEqual([]);
  expect(f.saved.derivedTabParents).toEqual([]);
  expect(await f.dispatch('tabs.queryDerived', {})).toEqual([]);
  expect(f.port.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'qwenBrowser.detached', tabId: 3 }),
  );
});

// 【補足】ネイティブホストが居ない（切断された）とき、毎秒再接続したりストレージを書き換えたりせず、
// chrome.alarms で 30 秒（0.5 分）後に再接続を予約すること。Service Worker は停止されうるので setTimeout ではなく alarm を使う。
// 再接続後は ping に応答し、60 秒以上経っても余計な再接続や切断をしないことも確認する。
test('an absent host waits for an alarm without rewriting session state or retrying every second', async () => {
  const f = await fixture();
  const writes = f.chromeApi.storage.session.set.mock.calls.length;
  f.emit('disconnect');
  await vi.advanceTimersByTimeAsync(29_000);
  expect(f.chromeApi.runtime.connectNative).toHaveBeenCalledTimes(1);
  expect(f.chromeApi.storage.session.set).toHaveBeenCalledTimes(writes);
  expect(f.alarms.size).toBe(1);
  const [name, info] = [...f.alarms][0]!;
  expect(info.delayInMinutes).toBe(0.5);
  f.alarms.delete(name);
  f.emit('alarm', { name });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.chromeApi.runtime.connectNative).toHaveBeenCalledTimes(2);
  await f.sessionDispatch('session.open', {}, 'reconnected-session');
  f.emit('message', {
    type: 'request',
    browserSessionId: 'reconnected-session',
    id: 'ping',
    method: 'ping',
    params: {},
  });
  await vi.advanceTimersByTimeAsync(61_000);
  expect(f.port.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'ping', ok: true }),
  );
  expect(f.chromeApi.runtime.connectNative).toHaveBeenCalledTimes(2);
  expect(f.port.disconnect).not.toHaveBeenCalled();
});

// 【補足】再接続 alarm が予約済みの状態で Worker が再起動したら、すぐに接続し直さず予約済みの alarm を待つこと
// （ホストプロセスを二重に起動しないため）。前の fixture の alarms を引き継いで再起動を再現している。
test('worker restart preserves the scheduled retry instead of starting another host', async () => {
  const first = await fixture();
  first.emit('disconnect');
  await vi.advanceTimersByTimeAsync(0);
  const restarted = await fixture(first.alarms, first.localState);
  expect(restarted.chromeApi.runtime.connectNative).not.toHaveBeenCalled();
  const name = [...restarted.alarms.keys()][0]!;
  restarted.alarms.delete(name);
  restarted.emit('alarm', { name });
  await vi.advanceTimersByTimeAsync(0);
  expect(restarted.chromeApi.runtime.connectNative).toHaveBeenCalledTimes(1);
});

// 【補足】別タブのグループ化が保留中でも、ユーザーキャンセルによる所有権の解除はすぐに永続化され、
// グループ化の完了後にキャンセルされたタブの ungroup も実行されること。
test('user cancellation persists even while grouping another tab is pending', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.agentOwnedTabs.add(1);
  f.managedTabs.add(1);
  f.tabs.get(1)!.groupId = 10;
  const { block, finish } = gate();
  f.chromeApi.tabs.group.mockImplementationOnce(async () => {
    await block();
    return 10;
  });
  const creating = f.dispatch('tabs.create', {});
  await vi.advanceTimersByTimeAsync(0);
  f.emit('detached', { tabId: 1 }, 'canceled_by_user');
  await vi.advanceTimersByTimeAsync(0);
  expect(f.saved.agentOwnedTabs).not.toContain(1);
  finish();
  await creating;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.chromeApi.tabs.ungroup).toHaveBeenCalledWith(1);
});

// 【補足】tabs.create 中のグループ化失敗（ユーザーがタブをドラッグ中など）は致命的ではないので、
// 新しいタブは閉じずに所有・アタッチしたままにする。解放後はセッション B が取得できる。
test('a grouping failure during create keeps the new tab owned and attached', async () => {
  const f = await fixture();
  f.chromeApi.tabs.group.mockRejectedValueOnce(
    new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
  );
  await expect(f.dispatch('tabs.create', {})).resolves.toMatchObject({
    providerTabId: 2,
  });
  expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
  expect(f.tabs.has(2)).toBe(true);
  expect(f.attached.has(2)).toBe(true);
  expect(f.agentOwnedTabs.has(2)).toBe(true);
  expect(f.saved.agentOwnedTabs).toEqual([2]);
  await f.dispatch('tabs.release', { tabId: 2 });
  await vi.advanceTimersByTimeAsync(3000);
  // Never grouped, so there is nothing to ungroup.
  // 一度もグループ化されていないので、ungroup するものは無い。
  expect(f.chromeApi.tabs.ungroup).not.toHaveBeenCalled();
  await expect(claimB(f, 2)).resolves.toBeNull();
  expect(f.saved.agentOwnedTabs).toEqual([]);
});

// 【補足】以下 2 つはタブ消失の扱い。閉じようとしたタブが既に無ければ成功扱い（目的は達成済み）、
// アタッチ前にタブが消えていたら STALE_TAB エラーで報告する。
test('closing an owned tab that already vanished is not a failure', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.chromeApi.tabs.remove.mockRejectedValueOnce(
    new Error('No tab with id: 1.'),
  );
  await expect(f.dispatch('tabs.close', { tabId: 1 })).resolves.toBeNull();
});

test('a tab vanishing before the debugger attaches is reported as stale', async () => {
  const f = await fixture();
  f.chromeApi.debugger.attach.mockRejectedValueOnce(
    new Error('No tab with id: 1.'),
  );
  await expect(f.dispatch('tabs.attach', { tabId: 1 })).rejects.toMatchObject({
    code: 'STALE_TAB',
  });
  expect(f.attachedTabs.has(1)).toBe(false);
});

// 【補足】タブ一覧のタイトル・URL は SDK のスキーマ上限（20,000 文字）に切り詰めること。
// 超えると SDK 側の検証で応答全体が拒否されてしまう。タイトルが無いタブは null になる。
test('listed tab titles and urls stay within the SDK schema bound', async () => {
  const f = await fixture();
  f.tabs.set(4, {
    id: 4,
    title: 't'.repeat(30_000),
    url: `https://example.test/?q=${'u'.repeat(30_000)}`,
    windowId: 1,
    groupId: -1,
  });
  const listed = (await f.dispatch('tabs.queryOpen', {})) as Array<{
    providerTabId: number;
    title: string | null;
    url: string | null;
  }>;
  const long = listed.find((tab) => tab.providerTabId === 4);
  expect(long?.url?.length).toBe(20_000);
  expect(long?.url?.startsWith('https://example.test/?q=u')).toBe(true);
  expect(long?.title?.length).toBe(20_000);
  const short = listed.find((tab) => tab.providerTabId === 1);
  expect(short?.url).toBe('https://example.test');
  expect(short?.title).toBeNull();
});

// 【補足】アタッチ処理中（debugger.attach が保留中）でも所有権は先に予約されるので、セッション B の同時取得は競合エラーになる。
// また、そのタブ（子フレームの CDP セッション含む）の CDP イベントは所有者セッション宛てに転送される。
test('concurrent claims reserve ownership before debugger attachment and route events to their owner', async () => {
  const f = await fixture();
  const { block, finish } = gate();
  f.chromeApi.debugger.attach.mockImplementationOnce(async ({ tabId }) => {
    await block();
    f.attached.add(tabId);
  });
  const attaching = f.dispatch('tabs.attach', { tabId: 1 });
  await vi.advanceTimersByTimeAsync(0);
  await expect(claimB(f)).rejects.toMatchObject(ownershipConflict);
  finish();
  await attaching;
  f.emit(
    'debuggerEvent',
    { tabId: 1, sessionId: 'child-frame' },
    'Runtime.consoleAPICalled',
    {},
  );
  expect(f.port.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      browserSessionId: 'test-session',
      sessionId: 'child-frame',
      tabId: 1,
    }),
  );
  expect(f.chromeApi.debugger.attach).toHaveBeenCalledTimes(1);
});

// 【補足】セッション A と B がそれぞれ別のタブグループを持つ状態で A を閉じても、B のタブ・グループ・進行中の操作に
// 影響しないこと。A のタブは graceful（正常終了）なら閉じ、disconnected（接続断）ならページを残してユーザーへ返す。
// A の名前変更が A のグループだけを更新することも確認する。
test.each(['graceful', 'disconnected'] as const)(
  'closing A (%s) preserves B operations, tabs and session group',
  async (reason) => {
    const f = await fixture();
    await f.dispatch('session.name', { name: 'A work' });
    await f.sessionDispatch('session.name', { name: 'B work' }, 'B');
    await f.dispatch('tabs.create');
    await f.sessionDispatch('tabs.create', {}, 'B');
    const groupB = f.tabs.get(3)!.groupId;
    expect(groupB).not.toBe(f.tabs.get(2)!.groupId);
    await f.dispatch('tabs.create');
    expect(f.tabs.get(4)!.groupId).toBe(f.tabs.get(2)!.groupId);
    expect(f.tabs.get(4)!.groupId).not.toBe(groupB);
    f.chromeApi.tabGroups.update.mockClear();
    await f.dispatch('session.name', { name: 'A renamed' });
    expect(f.chromeApi.tabGroups.update).toHaveBeenCalledExactlyOnceWith(
      f.tabs.get(2)!.groupId,
      { title: 'A renamed', color: 'blue' },
    );
    expect(f.tabs.get(3)!.groupId).toBe(groupB);
    const finish = pauseCommand(f);
    const operationB = f.sessionDispatch(
      'cdp.send',
      { tabId: 3, method: 'Runtime.evaluate' },
      'B',
    );
    await vi.advanceTimersByTimeAsync(0);
    await f.dispatch('session.close', { reason });
    expect(f.tabs.has(2)).toBe(reason === 'disconnected');
    expect(f.attached.has(2)).toBe(false);
    expect(f.tabs.has(3)).toBe(true);
    expect(f.attached.has(3)).toBe(true);
    expect(f.tabs.get(3)!.groupId).toBe(groupB);
    finish();
    await expect(operationB).resolves.toEqual({});
    await expect(
      f.sessionDispatch('cdp.send', { tabId: 3, method: 'Page.enable' }, 'B'),
    ).resolves.toEqual({});
    await expect(f.dispatch('session.close', { reason })).resolves.toBeNull();
  },
);

// 【補足】セッションを閉じたとき、コマンド実行中のタブ（1）だけはコマンドと後始末が終わるまで隔離（他セッションが取得不可）し、
// 暇なタブ（2）はすぐに B が取得できること。隔離が解けた後は B が 1 を取得でき、A からは操作できない。
test('closing a session quarantines its busy tab, and only that tab, until the command and debugger cleanup finish', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  await f.dispatch('tabs.create');
  const { command: pending, finish } = await pendingCommand(f);
  const closing = f.dispatch('session.close', { reason: 'disconnected' });
  await vi.advanceTimersByTimeAsync(300);
  await closing;
  expect(f.attached.has(1)).toBe(false);
  expect(f.attached.has(2)).toBe(false);
  await expect(claimB(f)).rejects.toMatchObject(ownershipConflict);
  await claimB(f, 2);
  finish();
  await pending;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.tabs.has(1)).toBe(true);
  expect(f.attached.has(1)).toBe(false);
  expect(f.attached.has(2)).toBe(true);
  await expect(claimB(f)).resolves.toBeNull();
  await expect(f.dispatch('tabs.detach', { tabId: 1 })).rejects.toThrow();
  expect(f.attached.has(1)).toBe(true);
});

// 【補足】Enter 入力で alert 等のダイアログが出ると、入力コマンドの応答はダイアログが閉じるまで返らない。
// そこで同じタブへの Page.handleJavaScriptDialog は入力の完了を待たずに実行できなければならない（待つとデッドロック）。
test('a dialog handler can progress while an input acknowledgement is pending', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  const finish = pauseCommand(f);
  const input = pressEnter(f);
  await vi.advanceTimersByTimeAsync(0);
  await expect(
    f.dispatch('cdp.send', {
      tabId: 1,
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true },
    }),
  ).resolves.toEqual({});
  finish();
  await input;
});

// 【補足】tabs.create の途中でクライアントが切断された場合、要求は 'Browser backend disconnected' で失敗し、
// 後から完成したタブは閉じずに残して所有権だけ解放する（B が取得できる）。
test('a tab finishing creation after client loss is preserved and its ownership released', async () => {
  const f = await fixture();
  const { block, finish } = gate();
  f.chromeApi.tabs.create.mockImplementationOnce(async () => {
    await block();
    const tab = { id: 2, url: 'about:blank', windowId: 1, groupId: -1 };
    f.tabs.set(2, tab);
    return tab;
  });
  const creating = f.dispatch('tabs.create');
  const rejected = creating.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  const closing = f.dispatch('session.close', { reason: 'disconnected' });
  await vi.advanceTimersByTimeAsync(300);
  await closing;
  finish();
  expect(await rejected).toMatchObject({
    message: 'Browser backend disconnected',
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.tabs.has(2)).toBe(true);
  expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
  await expect(claimB(f, 2)).resolves.toBeNull();
});

// 【補足】Native Messaging 経由（wire）の要求は、session.open で登録済みのセッションからでなければ失敗する（ok: false）。
// 応答には要求と同じ browserSessionId を付け、どのセッションへの応答か識別できるようにする。
test('wire requests require session registration and responses echo session identity', async () => {
  const f = await fixture();
  for (const [id, method, ok] of [
    ['unregistered', 'tabs.create', false],
    ['register', 'session.open', true],
    ['registered', 'tabs.create', true],
  ] as const) {
    f.emit('message', {
      type: 'request',
      id,
      browserSessionId: 'wire-session',
      method,
      params: {},
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id, browserSessionId: 'wire-session', ok }),
    );
  }
});

// 【補足】Worker 再起動後の復元で、前の所有者のデバッガのデタッチに失敗したら、所有権（もう存在しないセッション名義）を
// 保持したままにし、新しい取得を拒否する。中途半端な状態のタブを他のセッションに渡さないため。
test('worker recovery retains an unavailable owner when debugger cleanup fails', async () => {
  const f = await fixture();
  Object.assign(f.saved, {
    tabOwners: [[1, 'old-worker-session']],
    agentOwnedTabs: [1],
  });
  f.attached.add(1);
  f.chromeApi.debugger.detach.mockRejectedValueOnce(
    new Error('Chrome temporarily unavailable'),
  );
  await f.restoreState();
  expect(f.tabs.has(1)).toBe(true);
  expect(f.attached.has(1)).toBe(true);
  await expect(f.dispatch('tabs.attach', { tabId: 1 })).rejects.toMatchObject(
    ownershipConflict,
  );
  expect(f.saved.agentOwnedTabs).toEqual([1]);
});

// 【補足】コマンド実行中のタブを解放（release）またはユーザーキャンセルしても、実行中の処理と後始末が終わるまでは
// 予約状態のまま（自セッションも B も取得不可）。終わった後はグループ解除され、B が取得できる。
test.each(['release', 'cancellation'])(
  '%s keeps a busy tab reserved until outstanding work and cleanup complete',
  async (mode) => {
    const f = await fixture();
    await f.dispatch('tabs.create');
    const { command, finish } = await pendingCommand(f, 2);
    if (mode === 'release') void f.dispatch('tabs.release', { tabId: 2 });
    else {
      f.attached.delete(2);
      f.emit('detached', { tabId: 2 }, 'canceled_by_user');
    }
    await expect(f.dispatch('tabs.attach', { tabId: 2 })).rejects.toMatchObject(
      ownershipConflict,
    );
    await expect(claimB(f, 2)).rejects.toMatchObject(ownershipConflict);
    finish();
    await command;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tabs.get(2)!.groupId).toBe(-1);
    await expect(claimB(f, 2)).resolves.toBeNull();
    await expect(f.dispatch('tabs.detach', { tabId: 2 })).rejects.toMatchObject(
      ownershipConflict,
    );
    expect(f.attached.has(2)).toBe(true);
  },
);

// 【補足】短命なセッションを 12 回開閉しても sessions Map が増え続けない（メモリリークしない）こと、
// および閉じたセッションをもう一度閉じてもエラーにならない（冪等: idempotent）ことを確認する。
test('completed sessions are reclaimed and repeated close remains idempotent', async () => {
  const f = await fixture();
  const baseline = f.sessions.size;
  for (let index = 0; index < 12; index++) {
    const id = `short-lived-${index}`;
    await f.sessionDispatch('session.open', {}, id);
    await f.sessionDispatch('session.name', { name: id }, id);
    await f.sessionDispatch('tabs.create', {}, id);
    await f.sessionDispatch('session.close', { reason: 'graceful' }, id);
    expect(f.sessions.size).toBe(baseline);
    await expect(
      f.sessionDispatch('session.close', { reason: 'disconnected' }, id),
    ).resolves.toBeNull();
  }
});

// 【補足】セッションを閉じても、実行中のコマンドや失敗した後始末（detach 失敗）で所有タブが残っている間は
// セッション情報を保持し、タブが無くなった（閉じられた）時点で初めて破棄する。
test('pending and failed cleanup retains a session until no owned tabs remain', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  const { command, finish } = await pendingCommand(f);
  f.chromeApi.debugger.detach.mockRejectedValueOnce(new Error('detach failed'));
  const closing = f.dispatch('session.close', { reason: 'disconnected' });
  await vi.advanceTimersByTimeAsync(300);
  await closing;
  expect(f.sessions.has('test-session')).toBe(true);
  finish();
  await command;
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sessions.has('test-session')).toBe(true);
  f.tabs.delete(1);
  f.emit('removed', 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sessions.has('test-session')).toBe(false);
});

// 【補足】派生ポップアップの所有権は、それを開かせた制御中タブ（1）のセッションに属する。opener（window.opener 上の親）が 1 の場合も、
// 別タブ（B 所有の 2）が opener でナビゲーション元が 1 の場合も同様。開いた元のタブを閉じても所有は続き、
// B の一覧には出ず B は取得できない。tabs.get の保留中（判定途中）でも B の取得は競合として拒否される。
test.each(['opener', 'background navigation source'])(
  '%s owns its popup through opener closure and excludes B',
  async (source) => {
    const f = await fixture();
    if (source === 'background navigation source') {
      f.tabs.set(2, {
        id: 2,
        url: 'https://other.test',
        windowId: 1,
        groupId: -1,
      });
      await claimB(f, 2);
    }
    await f.dispatch('tabs.attach', { tabId: 1 });
    await pressEnter(f);
    const popup = popupTab(f, {
      openerTabId: source === 'opener' ? 1 : 2,
      groupId: -1,
    });
    const { block, finish } = gate();
    if (source === 'background navigation source')
      f.chromeApi.tabs.get.mockImplementationOnce(async () => {
        await block();
        return popup;
      });
    f.emit('navigationTarget', { ...navigationTarget(popup), sourceTabId: 1 });
    await vi.advanceTimersByTimeAsync(0);
    if (source === 'background navigation source')
      await expect(claimB(f, 3)).rejects.toMatchObject(ownershipConflict);
    await f.dispatch('tabs.close', { tabId: 1 });
    if (source === 'background navigation source') {
      finish();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(f.derivedTabParents.get(3)).toBe(1);
    expect(f.port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSessionId: 'test-session',
        tabId: 3,
        method: 'qwenBrowser.derivedTabTracked',
        params: { openerTabId: 1 },
      }),
    );
    expect(await f.sessionDispatch('tabs.queryDerived', {}, 'B')).toEqual([]);
    expect(await f.dispatch('tabs.queryDerived')).toEqual([
      expect.objectContaining({ providerTabId: 3 }),
    ]);
    await expect(claimB(f, 3)).rejects.toMatchObject(ownershipConflict);
  },
);

// 【補足】A のアタッチ（取得）が失敗したとき、そのタブを読み取り中の B の処理（tabs.get）がまだ残っていれば、
// 最後の読み手である B の処理が終わった時点で A の失敗した予約を解放する（予約が永久に残らないこと）。
test('the last reader releases a failed claim belonging to another session', async () => {
  const f = await fixture();
  const { block, finish } = gate();
  f.chromeApi.tabs.get.mockRejectedValueOnce(
    new Error('temporary lookup failure'),
  );
  f.chromeApi.tabs.get.mockImplementationOnce(async () => {
    await block();
    return f.tabs.get(1);
  });
  const claim = f.dispatch('tabs.attach', { tabId: 1 });
  const reader = f.sessionDispatch('tabs.get', { tabId: 1 }, 'B');
  await expect(claim).rejects.toThrow();
  expect(f.tabOwners.has(1)).toBe(true);
  finish();
  await reader;
  expect(f.tabOwners.has(1)).toBe(false);
  await expect(claimB(f)).resolves.toBeNull();
});

// 【補足】解放・ユーザーキャンセル・セッション終了のいずれでも、ungroup が失敗したら 1 秒後に再試行する。
// 再試行が成功するまでは managedTabs に残し、他セッション（B）へタブを渡さない。
test.each(['release', 'cancellation', 'session'])(
  '%s retries failed ungrouping without giving another session the tab early',
  async (mode) => {
    const f = await fixture();
    await f.dispatch('tabs.create');
    f.chromeApi.tabs.ungroup.mockRejectedValueOnce(
      new Error('tab is being dragged'),
    );
    if (mode === 'release') {
      await expect(f.dispatch('tabs.release', { tabId: 2 })).rejects.toThrow(
        'dragged',
      );
    } else if (mode === 'cancellation') {
      f.attached.delete(2);
      f.emit('detached', { tabId: 2 }, 'canceled_by_user');
    } else {
      await f.dispatch('session.close', { reason: 'disconnected' });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.chromeApi.tabs.ungroup).toHaveBeenCalledTimes(1);
    expect(f.saved.managedTabs).toContain(2);
    await expect(claimB(f, 2)).rejects.toMatchObject(ownershipConflict);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.chromeApi.tabs.ungroup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.chromeApi.tabs.ungroup).toHaveBeenCalledTimes(2);
    expect(f.tabs.get(2)!.groupId).toBe(-1);
    expect(f.saved.managedTabs).toEqual([]);
    await expect(claimB(f, 2)).resolves.toBeNull();
  },
);

// 【補足】ユーザーキャンセル後の ungroup が保留中にセッションが正常終了（graceful close）しても、
// ungroup の義務は失われず、完了後に所有権が解放される。キャンセルされたタブは閉じない（ユーザーのものとして返す）。
test('user cancellation retains the ungroup obligation through concurrent graceful close', async () => {
  const f = await fixture();
  await f.dispatch('tabs.create');
  const { block, finish } = gate();
  f.chromeApi.tabs.ungroup.mockImplementationOnce(async (id) => {
    await block();
    f.tabs.get(id)!.groupId = -1;
  });
  f.attached.delete(2);
  f.emit('detached', { tabId: 2 }, 'canceled_by_user');
  const closing = f.dispatch('session.close', { reason: 'graceful' });
  await vi.advanceTimersByTimeAsync(300);
  await closing;
  expect(f.tabs.has(2)).toBe(true);
  expect(f.saved.agentOwnedTabs).toEqual([]);
  expect(f.saved.managedTabs).toEqual([2]);
  expect(f.tabOwners.has(2)).toBe(true);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.tabs.get(2)!.groupId).toBe(-1);
  expect(f.tabOwners.has(2)).toBe(false);
  expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
});

// 【補足】Worker 再起動後の復元で ungroup が一時的に失敗しても、1 秒後に再試行して後始末を完了させる。
test('worker recovery retries cleanup and preserves pending cancellation ungrouping', async () => {
  const f = await fixture();
  Object.assign(f.saved, {
    managedTabs: [1],
    agentOwnedTabs: [],
    tabOwners: [[1, 'old-session']],
  });
  f.tabs.get(1)!.groupId = 10;
  f.chromeApi.tabs.ungroup.mockRejectedValueOnce(
    new Error('temporary failure'),
  );
  await f.restoreState();
  expect(f.tabOwners.has(1)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.tabs.get(1)!.groupId).toBe(-1);
  expect(f.tabOwners.has(1)).toBe(false);
  expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
});

// 【補足】「因果ウィンドウ（causal window）」の検証。エージェント入力の開始時刻から一定時間内に開いたポップアップだけを派生タブとする。
// 具体例: 入力前に開いた 3 → 対象外 / mousePressed(10000)〜mouseReleased(10010) の間の 10005 に開いた 3 → 対象
// / 入力開始前の 9999 に開いた 4 → 対象外 / Enter(14000) より前の 13000 に開いた 5 → 対象外 / 3 秒後に開いた 6 → 対象外。
// 入力が重なっても（press と release）ウィンドウの開始は最初の入力の時刻のまま保たれることを確認する。
test('overlapping input events preserve the beginning of the popup causal window', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  const popup = popupTab(f);
  const open = (tabId: number, timeStamp = Date.now()) =>
    f.emit('navigationTarget', {
      ...navigationTarget(popup),
      tabId,
      timeStamp,
    });
  open(3);
  expect(f.tabOwners.has(3)).toBe(false);
  vi.setSystemTime(10000);
  await f.dispatch('cdp.send', {
    tabId: 1,
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mousePressed', button: 'left' },
  });
  vi.setSystemTime(10010);
  await f.dispatch('cdp.send', {
    tabId: 1,
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseReleased', button: 'left' },
  });
  open(3, 10005);
  expect(f.tabOwners.has(3)).toBe(true);
  open(4, 9999);
  expect(f.tabOwners.has(4)).toBe(false);
  vi.setSystemTime(14000);
  await pressEnter(f);
  open(5, 13000);
  expect(f.tabOwners.has(5)).toBe(false);
  await vi.advanceTimersByTimeAsync(3000);
  open(6);
  expect(f.tabOwners.has(6)).toBe(false);
  expect(f.chromeApi.tabs.group).toHaveBeenCalledTimes(1);
});

// 【補足】ダイアログで止まった入力コマンドがある状態で解放/クローズ/セッション終了をすると、
// 先に detach（または remove）してレンダラーの処理を終わらせてから、その処理の完了を待つこと（逆順だと永久に待つ）。
// モックでは detach/remove が呼ばれた瞬間に保留中のコマンドを完了させ、この順序を再現している。
test.each(['tabs.release', 'tabs.close', 'session.close'])(
  '%s terminates dialog-blocked renderer work before waiting for it',
  async (method) => {
    const f = await fixture();
    await f.dispatch('tabs.create');
    const finish = pauseCommand(f);
    const input = pressEnter(f, 2);
    await vi.advanceTimersByTimeAsync(0);
    const detach = f.chromeApi.debugger.detach.getMockImplementation()!;
    f.chromeApi.debugger.detach.mockImplementationOnce(async (target) => {
      finish();
      await detach(target);
    });
    const remove = f.chromeApi.tabs.remove.getMockImplementation()!;
    f.chromeApi.tabs.remove.mockImplementationOnce(async (id) => {
      finish();
      await remove(id);
    });
    await f.dispatch(
      method,
      method === 'session.close' ? { reason: 'disconnected' } : { tabId: 2 },
    );
    await input;
    expect(f.attached.has(2)).toBe(false);
    expect(f.tabOwners.has(2)).toBe(false);
    expect(f.tabs.has(2)).toBe(method !== 'tabs.close');
  },
);

// 【補足】モーダル表示中などでオーバーレイの破棄コマンドが応答しないときは、約 250ms 待って detach を優先する。
// ただし古い処理が終わるまでは所有権を保持し、B には渡さない。
test('overlay teardown yields to detach on a modal and retains ownership until old work settles', async () => {
  const f = await fixture();
  await f.dispatch('tabs.create');
  const finish = pauseCommand(f);
  const releasing = f.dispatch('tabs.release', { tabId: 2 });
  await vi.advanceTimersByTimeAsync(251);
  expect(f.attached.has(2)).toBe(false);
  await expect(claimB(f, 2)).rejects.toMatchObject(ownershipConflict);
  finish();
  await releasing;
  await claimB(f, 2);
  expect(f.attached.has(2)).toBe(true);
});

// 【補足】tabs.create がタブ ID 割り当て後・所有権の永続化待ちの間に、そのタブへ release/close が来た場合、
// 作成処理を失敗させ、デバッガのアタッチもしないこと。release ならタブは残し、close ならタブを閉じる。
test.each(['tabs.release', 'tabs.close'])(
  '%s sees all post-allocation creation work while persistence is pending',
  async (method) => {
    const f = await fixture();
    const { block, finish } = gate();
    f.chromeApi.storage.session.set.mockImplementationOnce(block);
    const created = f.dispatch('tabs.create').catch(() => 'failed');
    await vi.advanceTimersByTimeAsync(0);
    const releasing = f.dispatch(method, { tabId: 2 });
    await vi.advanceTimersByTimeAsync(0);
    finish();
    expect(await created).toBe('failed');
    await releasing;
    expect(f.tabOwners.has(2)).toBe(false);
    expect(f.attached.has(2)).toBe(false);
    expect(f.chromeApi.debugger.attach).not.toHaveBeenCalled();
    expect(f.tabs.has(2)).toBe(method === 'tabs.release');
  },
);

// 【補足】起動時の状態復元（storage.session.get）が失敗したら接続せず、既存の再接続 alarm で復元からやり直すこと。
test('a failed startup restore is retried by the existing reconnect alarm', async () => {
  const f = await fixture(new Map(), {}, true);
  expect(f.chromeApi.runtime.connectNative).not.toHaveBeenCalled();
  expect(f.alarms.has('browser-use-reconnect')).toBe(true);
  f.alarms.delete('browser-use-reconnect');
  f.emit('alarm', { name: 'browser-use-reconnect' });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.chromeApi.storage.session.get).toHaveBeenCalledTimes(2);
  expect(f.chromeApi.runtime.connectNative).toHaveBeenCalledTimes(1);
});

// 【補足】オーバーレイ注入用の CDP コマンドが保留しても、アタッチは約 250ms で完了扱いになる。
// 解放時はその保留中の処理を追跡し続け、終わるまで所有権を保持する。終わった後に古いオーバーレイ処理が
// 追加のコマンドを送らないこと、B が取得できることも確認する。
test.each(['Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate'])(
  'pending overlay %s does not block attach and remains tracked through release',
  async (blockedMethod) => {
    const f = await fixture();
    const { block, finish } = gate();
    let blocked = false;
    f.chromeApi.debugger.sendCommand.mockImplementation(
      async (...args: unknown[]) => {
        if (!blocked && args[1] === blockedMethod) {
          blocked = true;
          await block();
        }
        return { identifier: 'overlay-test' };
      },
    );
    let attached = false;
    const attaching = f.dispatch('tabs.attach', { tabId: 1 }).then(() => {
      attached = true;
    });
    await vi.advanceTimersByTimeAsync(251);
    expect(attached).toBe(true);
    await attaching;
    expect(f.attached.has(1)).toBe(true);

    const releasing = f.dispatch('tabs.release', { tabId: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.attached.has(1)).toBe(false);
    expect(f.tabOwners.has(1)).toBe(true);
    await expect(claimB(f)).rejects.toMatchObject(ownershipConflict);
    const commandsBeforeOldOverlaySettles =
      f.chromeApi.debugger.sendCommand.mock.calls.length;
    finish();
    await releasing;
    expect(f.tabOwners.has(1)).toBe(false);
    expect(f.chromeApi.debugger.sendCommand.mock.calls.length).toBe(
      commandsBeforeOldOverlaySettles,
    );
    await expect(claimB(f)).resolves.toBeNull();
    expect(f.attached.has(1)).toBe(true);
  },
);

// 【補足】解放（release）処理中に同じタブの close が来たら、「閉じた」と嘘の報告をせず所有権競合エラーを返す。
// タブは閉じられずに残り、グループも解除される。
test('close during a pending release reports a conflict instead of claiming the page was closed', async () => {
  const f = await fixture();
  await f.dispatch('tabs.create');
  const { block, finish } = gate();
  f.chromeApi.tabs.ungroup.mockImplementationOnce(async (id) => {
    await block();
    f.tabs.get(id)!.groupId = -1;
  });
  const releasing = f.dispatch('tabs.release', { tabId: 2 });
  await vi.advanceTimersByTimeAsync(0);
  const closing = f
    .dispatch('tabs.close', { tabId: 2 })
    .catch((error: unknown) => error);
  finish();
  await releasing;
  expect(await closing).toMatchObject(ownershipConflict);
  expect(f.tabs.has(2)).toBe(true);
  expect(f.tabs.get(2)!.groupId).toBe(-1);
  expect(f.chromeApi.tabs.remove).not.toHaveBeenCalled();
});

// 【補足】ユーザーがキャンセルした直後に届いたコマンドは TAB_NOT_OWNED で拒否し、勝手に再アタッチして
// タブを取り戻さないこと（ユーザーの「やめて」という意思を尊重する）。
test('a command racing user cancellation does not take the tab back', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.attached.delete(1);
  f.emit('detached', { tabId: 1 }, 'canceled_by_user');
  await vi.advanceTimersByTimeAsync(0);
  await expect(
    f.dispatch('cdp.send', { tabId: 1, method: 'Page.captureScreenshot' }),
  ).rejects.toMatchObject({ code: 'TAB_NOT_OWNED' });
  expect(f.chromeApi.debugger.attach).toHaveBeenCalledTimes(1);
  expect(f.tabOwners.has(1)).toBe(false);
});

// 【補足】既に所有権が失効した（detach 済みの）タブの release を何度呼んでもエラーにならない（冪等）。
test('releasing a claim whose ownership already lapsed stays idempotent', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  await f.dispatch('tabs.detach', { tabId: 1 });
  expect(f.tabOwners.has(1)).toBe(false);
  await expect(f.dispatch('tabs.release', { tabId: 1 })).resolves.toBeNull();
  await expect(f.dispatch('tabs.release', { tabId: 1 })).resolves.toBeNull();
});

// 【補足】close が失敗して再試行待ちの間にユーザーがキャンセルしたら、再試行で閉じるのをやめて単なる解放に切り替える
// （ユーザーが使い続けたいタブを閉じないため）。
test('user cancellation turns a pending close retry into a release', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.chromeApi.tabs.remove.mockRejectedValueOnce(
    new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
  );
  await expect(f.dispatch('tabs.close', { tabId: 1 })).rejects.toThrow(
    'dragging',
  );
  f.attached.delete(1);
  f.emit('detached', { tabId: 1 }, 'canceled_by_user');
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.chromeApi.tabs.remove).toHaveBeenCalledTimes(1);
  expect(f.tabs.has(1)).toBe(true);
  expect(f.tabOwners.has(1)).toBe(false);
});

test('closing a session drops its pending close retry', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.chromeApi.tabs.remove.mockRejectedValueOnce(
    new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
  );
  await expect(f.dispatch('tabs.close', { tabId: 1 })).rejects.toThrow(
    'dragging',
  );
  await f.dispatch('session.close', { reason: 'disconnected' });
  await vi.advanceTimersByTimeAsync(2000);
  // The borrowed tab goes back to the user; a surviving retry would close it.
  // 借りていたタブはユーザーに返す。close の再試行が生き残っていると、そのタブを閉じてしまう。
  expect(f.chromeApi.tabs.remove).toHaveBeenCalledTimes(1);
  expect(f.tabs.has(1)).toBe(true);
  expect(f.tabOwners.has(1)).toBe(false);
  expect(f.sessions.has('test-session')).toBe(false);
});

// 【補足】tabs.remove が完了しない場合、5 秒でタイムアウトし、タブを固まったまま（wedged）にせず解放する。
// エラーメッセージは「タブが開いたまま」の旨を伝え、バックエンドへ qwenBrowser.detached を通知し、B が取得可能になる。
test('a close that Chrome never confirms releases the tab instead of wedging it', async () => {
  const f = await fixture();
  await f.dispatch('tabs.create');
  // A "Leave site?" prompt answered with Stay: tabs.remove never settles.
  // 「このサイトを離れますか?」の確認に「留まる」と答えた状態: tabs.remove が決して完了しない。
  f.chromeApi.tabs.remove.mockImplementationOnce(() => new Promise(() => {}));
  const closing = f.dispatch('tabs.close', { tabId: 2 }).then(
    () => 'closed',
    (error: Error) => error.message,
  );
  await vi.advanceTimersByTimeAsync(4999);
  await expect(claimB(f, 2)).rejects.toMatchObject(ownershipConflict);
  await vi.advanceTimersByTimeAsync(1);
  expect(await closing).toContain('kept the tab open');
  expect(f.port.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      browserSessionId: 'test-session',
      method: 'qwenBrowser.detached',
      tabId: 2,
    }),
  );
  expect(f.tabs.has(2)).toBe(true);
  expect(f.attached.has(2)).toBe(false);
  expect(f.saved.tabOwners).toEqual([]);
  await expect(claimB(f, 2)).resolves.toBeNull();
  await f.dispatch('session.close', { reason: 'graceful' });
  expect(f.sessions.has('test-session')).toBe(false);
});

// 【補足】17MB のような巨大な CDP イベントは Native Messaging の上限を超えるので、ホストへ送らずに捨てる。
// その後の通常サイズのイベントは問題なく転送されること（接続が壊れないこと）を確認する。
test('an oversized debugger event is dropped instead of reaching the Host', async () => {
  const f = await fixture();
  await f.dispatch('tabs.attach', { tabId: 1 });
  f.emit('debuggerEvent', { tabId: 1 }, 'Runtime.consoleAPICalled', {
    text: 'x'.repeat(17 * 1024 * 1024),
  });
  f.emit('debuggerEvent', { tabId: 1 }, 'Page.loadEventFired', {});
  const methods = f.port.postMessage.mock.calls.map(
    ([message]) => (message as { method?: string }).method,
  );
  expect(methods).not.toContain('Runtime.consoleAPICalled');
  expect(methods).toContain('Page.loadEventFired');
});
