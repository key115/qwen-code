/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-origin read-only daemon clients for the multi-daemon Web Shell
 * (#13727): the sidebar needs live workspace/session views of every
 * connected host at once, ahead of full multi-provider support.
 *
 * Each host gets ONE stable `DaemonClient` (memoized by origin + token), so
 * client-keyed catalog stores keep their caches across renders. Fan-out
 * clients carry that origin's own per-origin token and are used for read
 * paths only (capabilities, session listings); session creation and every
 * mutation go through the focused provider or an explicit one-shot call that
 * immediately hands the session to the focused provider.
 *
 * Polling is shared: one `capabilities()` round per tracked origin every
 * 30 s, no matter how many components subscribe (the composer picker, the
 * sidebar host groups and the App-level fan-out all read the same store).
 *
 * 日本語
 * 複数 daemon 対応の Web Shell（#13727）向けの、オリジン別の読み取り専用 daemon クライアント。
 * 完全なマルチプロバイダー対応に先立ち、サイドバーは接続中の全ホストのワークスペース／
 * セッションのライブ表示を同時に必要とする。
 *
 * 各ホストには安定した `DaemonClient` が 1 つだけ割り当てられる（オリジン + トークンでメモ化）ので、
 * クライアントをキーにしたカタログストアはレンダーをまたいでキャッシュを保てる。ファンアウト用
 * クライアントはそのオリジン自身のトークンを持ち、読み取り経路（capabilities、セッション一覧）にのみ
 * 使う。セッション作成やあらゆる変更操作は、フォーカス中のプロバイダーか、作成したセッションを
 * 即座にフォーカス中プロバイダーへ引き渡す明示的な 1 回限りの呼び出しを経由する。
 *
 * ポーリングは共有される: 購読するコンポーネントの数に関係なく、追跡中のオリジンごとに 30 秒に
 * 1 回だけ `capabilities()` を呼ぶ（コンポーザーのピッカー、サイドバーのホストグループ、App レベルの
 * ファンアウトがすべて同じストアを読む）。
 *
 * 【補足】このファイルの役割: 上記のとおりモジュールレベルの共有ストア（fanoutStore）と、それを
 * React から購読するフック（useHostCapabilities / useHostFanout / useFanoutOrigins）を提供する。
 * 呼び出し元: components/workspaces/WorkspaceHostProjects.tsx、components/sidebar/WebShellSidebar.tsx、
 * client/App.tsx、config/daemon-target.tsx。
 * 【補足】useSyncExternalStore は React 外部のストア（ここでは Map）を購読するための公式フックで、
 * subscribe（変更通知の登録）と getSnapshot（現在値の取得）を渡す。getSnapshot は変更が無い限り
 * 同じ参照を返す必要があるため、ラウンドごとに不変のスナップショットを作り直している（publishSnapshot）。
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import { getDaemonToken } from './daemon';
import { useRemoteConnections } from './remote-connections';
import { useWorkspaceHosts } from './workspace-hosts';
import { useDaemonTargetOptional } from './daemon-target';

// 【補足】ホストとの接続状態: 初回応答待ち / 応答あり / 到達不可 / 認証エラー。
export type HostConnectionStatus =
  | 'connecting'
  | 'online'
  | 'offline'
  | 'unauthorized';

// 【補足】オリジン → { クライアント, 作成時のトークン } のキャッシュ（モジュールスコープのシングルトン）。
const clients = new Map<
  string,
  { client: DaemonClient; token: string | undefined }
>();

/**
 * Stable read-only client for `origin`. Recreated only when the stored
 * per-origin token changed; a client whose daemon vanished stays online as an
 * instance (its next request fails) and its entry is dropped when the host
 * loses its last subscriber.
 *
 * 日本語
 * `origin` 用の安定した読み取り専用クライアント。保存されているオリジン別トークンが変わったときだけ
 * 作り直す。daemon が消えたクライアントもインスタンスとしては残り（次のリクエストが失敗する）、
 * そのホストの最後の購読者がいなくなった時点でエントリが破棄される。
 */
export function getHostClient(origin: string): DaemonClient {
  const existing = clients.get(origin);
  const token = getDaemonToken(origin);
  if (existing && existing.token === token) return existing.client;
  existing?.client.dispose();
  const client = new DaemonClient({ baseUrl: origin, token });
  clients.set(origin, { client, token });
  return client;
}

function dropHostClient(origin: string): void {
  clients.get(origin)?.client.dispose();
  clients.delete(origin);
}

const POLL_MS = 30_000;
const UNAUTHORIZED_PATTERN = /401|unauthori[sz]ed/i;
// 【補足】エラーメッセージに 401 / unauthorized（unauthorised）が含まれれば認証エラーと判定する。

export const HOST_FANOUT_POLL_MS = POLL_MS;

export interface HostCapabilitiesState {
  workspaces: DaemonCapabilities['workspaces'];
  /** Feature tags of the same round, for consumers that gate UI per host. （同じラウンドで得た機能タグ。ホストごとに UI を出し分ける利用側向け） */
  features: DaemonCapabilities['features'] | undefined;
  status: HostConnectionStatus;
  /** Bumps on every content-changed refresh so poll consumers resubscribe. （内容が変わった更新のたびに増え、ポーリング利用側に再購読させる） */
  generation: number;
}

interface HostFanoutEntry extends HostCapabilitiesState {
  listeners: Set<() => void>;
  /** Immutable per-round snapshot handed to useSyncExternalStore. （useSyncExternalStore に渡すラウンドごとの不変スナップショット） */
  snapshot: HostCapabilitiesState;
}

/** Monotonic store version: bumped on every settled poll round. （単調増加するストアのバージョン。ポーリングのラウンドが完了するたびに増える） */
let storeVersion = 0;
const versionListeners = new Set<() => void>();

function storeVersionSnapshot(): number {
  return storeVersion;
}

// 【補足】notify はストア全体の購読者（useHostFanout）へ、notifyOrigin は特定オリジンの購読者
// （useHostCapabilities）へ変更を通知する。
function notify(): void {
  storeVersion += 1;
  for (const listener of versionListeners) listener();
}

function notifyOrigin(origin: string): void {
  const entry = fanoutStore.get(origin);
  if (!entry) return;
  for (const listener of entry.listeners) listener();
}

/**
 * Module-level fan-out store: one poller per origin, shared by every
 * consumer. The sidebar groups, the composer picker and any other
 * `useHostFanout`/`useHostCapabilities` subscriber observe the same rounds —
 * N hosts cost N `capabilities()` requests per interval, never one per
 * consumer. The interval runs while at least one origin is tracked.
 *
 * 日本語
 * モジュールレベルのファンアウトストア: オリジンごとにポーラーは 1 つで、すべての利用側が共有する。
 * サイドバーのグループ、コンポーザーのピッカー、その他の `useHostFanout`/`useHostCapabilities` の
 * 購読者は同じラウンドを観測する。N 個のホストなら 1 間隔あたり N 回の `capabilities()` で済み、
 * 利用側ごとに増えることはない。少なくとも 1 つのオリジンを追跡している間だけインターバルが動く。
 */
const fanoutStore = new Map<string, HostFanoutEntry>();
let pollTimer: number | undefined;

// 【補足】1 オリジン分のポーリング。await の後で fanoutStore を引き直しているのは、
// 応答待ちの間に購読者がいなくなりエントリが削除された（untrack された）場合に結果を捨てるため。
async function pollOrigin(origin: string): Promise<void> {
  const entry = fanoutStore.get(origin);
  if (!entry) return;
  try {
    const capabilities = await getHostClient(origin).capabilities();
    const current = fanoutStore.get(origin);
    if (!current) return;
    // Generation feeds WorkspaceSection's reloadToken: bumping it on every
    // poll re-runs the whole session catalog and visibly flickers the
    // sidebar every 30 s. Only a really different snapshot may advance it.
    // 日本語: generation は WorkspaceSection の reloadToken に渡される。ポーリングのたびに増やすと
    // セッションカタログ全体が再実行され、30 秒ごとにサイドバーが目に見えてちらつく。
    // 本当に内容が異なるスナップショットのときだけ進めてよい。
    const changed =
      current.workspaces === undefined ||
      workspacesSignature(current.workspaces) !==
        workspacesSignature(capabilities.workspaces);
    current.workspaces = capabilities.workspaces;
    current.features = capabilities.features;
    current.status = 'online';
    if (changed) current.generation += 1;
    publishSnapshot(current);
    notifyOrigin(origin);
    notify();
  } catch (error) {
    const current = fanoutStore.get(origin);
    if (!current) return;
    // Failed rounds keep the last known workspaces for that host.
    // 日本語: 失敗したラウンドでは、そのホストの最後に分かっていたワークスペースを保持する（状態だけ更新）。
    current.status = isUnauthorized(error) ? 'unauthorized' : 'offline';
    publishSnapshot(current);
    notifyOrigin(origin);
    notify();
  }
}

function publishSnapshot(entry: HostFanoutEntry): void {
  entry.snapshot = {
    workspaces: entry.workspaces,
    features: entry.features,
    status: entry.status,
    generation: entry.generation,
  };
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof Error
    ? UNAUTHORIZED_PATTERN.test(error.message)
    : UNAUTHORIZED_PATTERN.test(String(error));
}

/** Content address for a workspaces snapshot: id + identity fields. （ワークスペーススナップショットの内容アドレス: id と識別に関わるフィールドを連結した文字列） */
function workspacesSignature(
  workspaces: DaemonCapabilities['workspaces'],
): string {
  return (workspaces ?? [])
    .map((workspace) =>
      [
        workspace.id,
        workspace.cwd,
        workspace.displayName ?? '',
        workspace.trusted ? '1' : '0',
        workspace.primary ? '1' : '0',
        workspace.kind ?? '',
        workspace.removable ? '1' : '0',
      ].join(''),
    )
    .join('');
}

function ensurePollTimer(): void {
  if (pollTimer !== undefined || fanoutStore.size === 0) return;
  pollTimer = window.setInterval(() => {
    for (const origin of fanoutStore.keys()) void pollOrigin(origin);
  }, POLL_MS);
}

function stopPollTimerIfIdle(): void {
  if (pollTimer === undefined || fanoutStore.size > 0) return;
  window.clearInterval(pollTimer);
  pollTimer = undefined;
}

// 【補足】trackOrigin: 未追跡のオリジンならエントリを作成し、即座に 1 回ポーリングして
// 共有タイマーを開始する。untrackOrigin: エントリを削除し、追跡対象が無くなればタイマーを止める。
function trackOrigin(origin: string): HostFanoutEntry {
  let entry = fanoutStore.get(origin);
  if (!entry) {
    entry = {
      workspaces: undefined,
      features: undefined,
      status: 'connecting',
      generation: 0,
      listeners: new Set(),
      snapshot: {
        workspaces: undefined,
        features: undefined,
        status: 'connecting',
        generation: 0,
      },
    };
    fanoutStore.set(origin, entry);
    void pollOrigin(origin);
    ensurePollTimer();
  }
  return entry;
}

function untrackOrigin(origin: string): void {
  fanoutStore.delete(origin);
  stopPollTimerIfIdle();
}

/**
 * Live `capabilities().workspaces` + connection status for one fan-out host.
 * Shares the store's single poll round with every other consumer; the last
 * successful payload survives later failures (status flips to
 * offline/unauthorized but the rows keep rendering) and hosts are always
 * polled with their own per-origin client.
 *
 * 日本語
 * 1 つのファンアウト対象ホストについて、ライブな `capabilities().workspaces` と接続状態を返す。
 * ストアの単一のポーリングラウンドを他のすべての利用側と共有する。最後に成功したペイロードは
 * その後の失敗でも残り（状態は offline/unauthorized に変わるが行は描画され続ける）、各ホストは
 * 常にそのオリジン専用のクライアントでポーリングされる。
 * 【補足】refresh() は refreshTick を増やし、useEffect 経由でそのオリジンを即時ポーリングする。
 * 最後の購読者が外れると追跡とクライアントを破棄する。
 */
export function useHostCapabilities(origin: string): HostCapabilitiesState & {
  refresh: () => void;
} {
  const subscribe = useMemo(
    () => (listener: () => void) => {
      const entry = trackOrigin(origin);
      entry.listeners.add(listener);
      return () => {
        const current = fanoutStore.get(origin);
        if (!current) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
          untrackOrigin(origin);
          dropHostClient(origin);
        }
      };
    },
    [origin],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => fanoutStore.get(origin)?.snapshot,
  );
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    if (refreshTick > 0) void pollOrigin(origin);
  }, [origin, refreshTick]);
  const state: HostCapabilitiesState = snapshot ?? {
    workspaces: undefined,
    features: undefined,
    status: 'connecting',
    generation: 0,
  };
  return { ...state, refresh: () => setRefreshTick((tick) => tick + 1) };
}

/**
 * The single ordered host set both the sidebar fan-out and App composers
 * render from: every saved workspace host and connected remote origin, minus
 * the focused daemon (its own UI comes from the interactive provider), plus
 * the page origin when focused remote — the "way back" group. Memoized on
 * content so consumers can pass it straight into `useHostFanout`.
 *
 * 日本語
 * サイドバーのファンアウトと App のコンポーザーの両方が描画に使う、順序付きの単一のホスト集合:
 * 保存済みのワークスペースホストと接続中のリモートオリジンすべてから、フォーカス中の daemon
 * （その UI は対話用プロバイダーが担う）を除き、リモートにフォーカス中ならページのオリジン
 * （「戻る」ためのグループ）を加える。内容でメモ化しているので、利用側はそのまま `useHostFanout` に渡せる。
 */
export function useFanoutOrigins(): string[] {
  const hosts = useWorkspaceHosts();
  const connections = useRemoteConnections();
  const focused = useDaemonTargetOptional()?.activeOrigin;
  const pageOrigin = window.location.origin;
  return useMemo(() => {
    const origins = new Set<string>([
      ...hosts.map((host) => host.origin),
      ...connections,
    ]);
    const active = focused ?? '';
    origins.delete(active);
    if (active && active !== pageOrigin) {
      origins.add(pageOrigin);
    } else if (active === pageOrigin) {
      origins.delete(pageOrigin);
    }
    return [...origins].sort();
  }, [hosts, connections, focused, pageOrigin]);
}

/**
 * Live connection state + a client for every `origins` entry, drawn from the
 * shared per-origin store: subscribing here never adds a second poller — the
 * composer picker and the sidebar groups observe the same rounds. Failed
 * hosts keep their last-known snapshot; hosts that lose their last
 * subscriber are dropped from the client pool.
 *
 * 日本語
 * `origins` の各エントリについて、ライブな接続状態とクライアントを共有のオリジン別ストアから返す。
 * ここで購読しても 2 つ目のポーラーが増えることはない（コンポーザーのピッカーとサイドバーの
 * グループは同じラウンドを観測する）。失敗したホストは最後のスナップショットを保持し、最後の
 * 購読者を失ったホストはクライアントプールから削除される。
 * 【補足】origins 配列は呼び出しごとに新しい参照になり得るため、内容を連結した文字列を依存配列の
 * キーにして（下の eslint-disable はそのため）、内容が同じなら subscribe を作り直さないようにしている。
 */
export function useHostFanout(origins: readonly string[]): {
  clientsByOrigin: ReadonlyMap<string, DaemonClient>;
  statusByOrigin: ReadonlyMap<string, HostConnectionStatus>;
  workspacesByOrigin: ReadonlyMap<
    string,
    DaemonCapabilities['workspaces'] | undefined
  >;
  refreshAll: () => void;
} {
  const stableOrigins = useMemo(
    () => [...new Set(origins)].sort(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [origins.join('')],
  );
  const subscribe = useMemo(
    () => (listener: () => void) => {
      for (const origin of stableOrigins) {
        trackOrigin(origin).listeners.add(listener);
      }
      return () => {
        for (const origin of stableOrigins) {
          const entry = fanoutStore.get(origin);
          if (!entry) continue;
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            untrackOrigin(origin);
            dropHostClient(origin);
          }
        }
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stableOrigins.join('')],
  );
  useSyncExternalStore(subscribe, storeVersionSnapshot, storeVersionSnapshot);
  const clientsByOrigin = new Map<string, DaemonClient>();
  const statusByOrigin = new Map<string, HostConnectionStatus>();
  const workspacesByOrigin = new Map<
    string,
    DaemonCapabilities['workspaces'] | undefined
  >();
  for (const origin of stableOrigins) {
    const entry = fanoutStore.get(origin);
    clientsByOrigin.set(origin, getHostClient(origin));
    statusByOrigin.set(origin, entry?.status ?? 'connecting');
    workspacesByOrigin.set(origin, entry?.workspaces);
  }
  return {
    clientsByOrigin,
    statusByOrigin,
    workspacesByOrigin,
    refreshAll: () => {
      for (const origin of stableOrigins) void pollOrigin(origin);
    },
  };
}
