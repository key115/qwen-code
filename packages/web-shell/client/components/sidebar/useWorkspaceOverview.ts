/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';

// 【補足】このファイルの役割: 1 つのワークスペース（cwd）について、MCP サーバー・スキル・拡張機能・
// チャネル・コンテキスト（メモリファイル）・フックの概要件数（facet）をデーモンから定期取得する
// React フック useWorkspaceOverview を提供する。集計・マージ処理は ./workspaceOverviewModel.ts。
// 主な呼び出し元: sidebar/WorkspaceSection.tsx（サイドバーのワークスペース行のチップ表示）、
// workspaces/WorkspacesOverviewPanel.tsx（ワークスペース一覧パネル）。
// 取得タイミング: マウント時・ウィンドウ focus 時・ポーリング（既定 30 秒、タブ表示中のみ）・reloadToken 変更時。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  dropExpiredFacets,
  mergeOverviewSnapshots,
  summarizeChannels,
  summarizeContext,
  summarizeExtensions,
  summarizeHooks,
  summarizeMcp,
  summarizeSkills,
  type WorkspaceOverviewItem,
  type WorkspaceOverviewSnapshot,
} from './workspaceOverviewModel';

/**
 * Overview facets change on the order of minutes (a server reconnects, a
 * skill is installed); the git chip already polls at 60s. 30s keeps a
 * reconnect visible within one glance without turning N expanded workspaces
 * into a request storm.
 *
 * 日本語
 * 概要の各項目（facet）が変化するのは分単位（サーバーの再接続、スキルのインストールなど）であり、
 * git チップはすでに 60 秒間隔でポーリングしている。30 秒なら再接続をすぐ目に見える形で反映しつつ、
 * N 個の展開中ワークスペースがリクエストの嵐（request storm）を起こすこともない。
 */
export const WORKSPACE_OVERVIEW_POLL_MS = 30_000;

/**
 * A facet keeps its last known value across this many consecutive rounds
 * that did not answer for it, then reads as unavailable. Three rounds is a
 * blip's worth (about 90 s at the default cadence), not a rollback's.
 *
 * 日本語
 * ある facet について応答が得られないラウンドがこの回数連続するまでは最後に分かった値を保持し、
 * それを超えたら「利用不可」として扱う。3 ラウンドは一時的な瞬断（blip）程度
 * （既定の間隔で約 90 秒）であり、ロールバックのような長期の変化を想定した長さではない。
 */
export const WORKSPACE_OVERVIEW_MAX_MISSES = 3;

export interface UseWorkspaceOverviewOptions {
  /** Fetch only while true; false clears the snapshot and stops polling. （true の間だけ取得する。false にするとスナップショットを消去しポーリングを止める） */
  enabled: boolean;
  items?: readonly WorkspaceOverviewItem[];
  /** Bump to force a refetch (the sidebar's reload token). （値を増やすと強制的に再取得する。サイドバーのリロードトークン） */
  reloadToken?: number;
  pollIntervalMs?: number;
}

export interface WorkspaceOverviewResult {
  overview: WorkspaceOverviewSnapshot | undefined;
}

/**
 * Fetch every requested facet for one workspace. Facets fail independently:
 * a daemon that predates one of the routes, or a transient error on one call,
 * leaves that facet `undefined` and the others intact. Calls are deferred to
 * a microtask so a client whose handle lacks a method (older SDK, test
 * double) rejects instead of throwing synchronously out of the hook.
 *
 * 日本語
 * 1 つのワークスペースについて、要求された facet をすべて取得する。facet は互いに独立して失敗する:
 * そのルートを持たない古いデーモンや、1 回の呼び出しの一時的なエラーは、その facet を `undefined`
 * にするだけで他の facet には影響しない。呼び出しはマイクロタスク（microtask）に遅延させるため、
 * ハンドルにメソッドが無いクライアント（古い SDK やテストダブル）でも、フックから同期的に例外を
 * 投げるのではなく Promise の reject になる。
 * 【補足】`Promise.resolve().then(call)` とすることで、call() 内で同期的に発生した TypeError 等も
 * reject として `.catch` で拾える。Promise.all で 6 種類を並行に取得する。
 */
export async function fetchWorkspaceOverview(
  client: DaemonClient,
  workspaceCwd: string,
  items: ReadonlySet<WorkspaceOverviewItem>,
): Promise<WorkspaceOverviewSnapshot> {
  const handle = client.workspaceByCwd(workspaceCwd);
  const facet = <T>(
    wanted: boolean,
    call: () => Promise<T>,
  ): Promise<T | undefined> =>
    wanted
      ? Promise.resolve()
          .then(call)
          .catch(() => undefined)
      : Promise.resolve(undefined);
  // Summarizing inside the wrapper keeps a malformed body (an intermediary
  // or mixed-version daemon answering 200 with a reduced shape) as isolated
  // as a rejected call: that facet stays unknown, the others still land.
  // ラッパーの中で集計（summarize）まで行うことで、不正な形のレスポンス（中継サーバーや
  // バージョン混在のデーモンが縮退した形で 200 を返す場合）も、reject された呼び出しと同様に
  // 隔離される: その facet は不明のままで、他の facet は反映される。
  const [mcp, skills, extensions, channels, context, hooks] = await Promise.all(
    [
      facet(items.has('mcp'), async () =>
        summarizeMcp(await handle.workspaceMcp()),
      ),
      facet(items.has('skills'), async () =>
        summarizeSkills(await handle.workspaceSkills()),
      ),
      facet(items.has('extensions'), async () =>
        summarizeExtensions(await handle.workspaceExtensions()),
      ),
      facet(items.has('channels'), async () =>
        summarizeChannels(await handle.workspaceChannels()),
      ),
      facet(items.has('context'), async () =>
        summarizeContext(await handle.workspaceMemory()),
      ),
      facet(items.has('hooks'), async () =>
        summarizeHooks(await handle.workspaceHooks()),
      ),
    ],
  );
  return {
    ...(mcp ? { mcp } : {}),
    ...(skills ? { skills } : {}),
    ...(extensions ? { extensions } : {}),
    ...(channels ? { channels } : {}),
    ...(context ? { context } : {}),
    ...(hooks ? { hooks } : {}),
    fetchedAt: Date.now(),
  };
  // 【補足】`...(mcp ? { mcp } : {})` は条件付きスプレッド。値が undefined の facet はキー自体を
  // 含めない（`mcp: undefined` を作らない）ための TypeScript/JavaScript の定番イディオム。
}

// 【補足】戻り値 overview は、取得済み facet の集計スナップショット（未取得なら undefined）。
// デーモンが利用不可（availability-context）のときは取得せず、保持中の facet を失効させる。
export function useWorkspaceOverview(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  {
    enabled,
    items = DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
    reloadToken,
    pollIntervalMs = WORKSPACE_OVERVIEW_POLL_MS,
  }: UseWorkspaceOverviewOptions,
): WorkspaceOverviewResult {
  const available = useDaemonAvailability() === 'available';
  const controller = useDaemonAvailabilityController();
  const [overview, setOverview] = useState<WorkspaceOverviewSnapshot>();
  const requestIdRef = useRef(0);
  // Miss budgets live per bookkeeping session: the epoch advances at every
  // reset boundary (cwd change, disable) so a round launched before a reset
  // can neither book misses into the fresh session nor zero them with a
  // stale success. Rounds inside one unbroken session keep accumulating —
  // the hang case below depends on superseded rounds still counting.
  // 未応答（miss）の回数はブックキーピングのセッション単位で管理する: リセットの境目
  // （cwd 変更、無効化）ごとに epoch を進めるので、リセット前に開始されたラウンドが新しい
  // セッションに miss を計上したり、古い成功で miss を 0 に戻したりできない。1 つの途切れない
  // セッション内のラウンドは累積し続ける — 後述のハング時の扱いは、置き換えられた（superseded）
  // ラウンドも数えることに依存している。
  const epochRef = useRef(0);
  // Consecutive rounds each facet went unanswered; bounds the carry-over.
  // facet ごとの連続未応答ラウンド数。古い値を持ち越す期間の上限を決める。
  // 【補足】`Partial<Record<K, V>>` は「K の各キーを省略可能に持つオブジェクト」型（Java の Map<K,V> に近い）。
  const missesRef = useRef<Partial<Record<WorkspaceOverviewItem, number>>>({});
  // The workspace the bookkeeping belongs to; a round from another cwd that
  // lands late must not touch it.
  // ブックキーピングが属するワークスペース。別の cwd のラウンドが遅れて届いても触らせない。
  const cwdRef = useRef(workspaceCwd);
  cwdRef.current = workspaceCwd;
  // Order-insensitive identity so a caller passing a fresh array literal each
  // render does not restart the poll loop.
  // 順序に依存しない識別キー。呼び出し側が毎回新しい配列リテラルを渡しても
  // ポーリングループが再始動しないようにする。
  // 【補足】items を重複除去・ソートして文字列化し、それを useMemo の依存にしている
  // （React の依存比較は参照比較なので、配列のままだと毎描画で変化扱いになる）。
  const itemsKey = [...new Set(items)].sort().join(',');
  const requested = useMemo(
    () =>
      new Set(itemsKey.split(',').filter(Boolean) as WorkspaceOverviewItem[]),
    [itemsKey],
  );
  const active = enabled && Boolean(workspaceCwd) && requested.size > 0;

  // Refreshes stay internal (mount, focus, poll tick, reload token): the
  // section refreshes through the sidebar's reload token, and exposing a
  // trigger would invite callers to bypass the visibility gating.
  // 再取得は内部に閉じている（マウント、focus、ポーリング、リロードトークン）: セクションは
  // サイドバーのリロードトークン経由で更新するものであり、トリガーを公開すると呼び出し側が
  // 表示状態による制御（visibility gating）を迂回しかねない。
  // 【補足】処理手順:
  // 1. 無効・デーモン利用不可・cwd 無しなら何もしない
  // 2. requestId / cwd / epoch を記録してから fetchWorkspaceOverview() を await
  // 3. 戻った時点で利用不可・cwd 変更・epoch 変更なら結果を捨てる
  // 4. facet ごとに miss 回数を更新し、上限に達したものを expired とする
  // 5. 最新ラウンドなら mergeOverviewSnapshots() でマージ、古いラウンドなら失効分だけ反映
  const reload = useCallback(async () => {
    if (
      !active ||
      !available ||
      !workspaceCwd ||
      (controller && controller.getSnapshot() !== 'available')
    )
      return;
    const requestId = ++requestIdRef.current;
    const cwd = workspaceCwd;
    const epoch = epochRef.current;
    const next = await fetchWorkspaceOverview(client, cwd, requested);
    if (controller && controller.getSnapshot() !== 'available') return;
    if (cwd !== cwdRef.current) return;
    // Started before the last bookkeeping reset: its budget no longer
    // exists, and the snapshot it could expire was already cleared.
    // 最後のブックキーピングのリセットより前に開始されたラウンド: その miss 予算はもう存在せず、
    // 失効させうるスナップショットもすでに消去済み。
    if (epoch !== epochRef.current) return;
    // Bookkeeping runs for every round that lands, superseded or not: the
    // SDK's request deadline equals the poll cadence, so while the daemon
    // hangs each round times out just after the next tick has replaced it.
    // If only current rounds counted, misses would never accumulate and the
    // chips would freeze on pre-hang counts for the whole hang.
    // ブックキーピングは、置き換えられたかどうかに関係なく、届いたすべてのラウンドで行う:
    // SDK のリクエスト期限はポーリング間隔と同じなので、デーモンがハングしている間は各ラウンドが
    // 次のティックで置き換えられた直後にタイムアウトする。最新ラウンドだけを数えると miss が
    // 累積せず、ハングの間ずっとチップがハング前の件数のまま固まってしまう。
    const expired = new Set<WorkspaceOverviewItem>();
    for (const item of requested) {
      const misses = next[item] ? 0 : (missesRef.current[item] ?? 0) + 1;
      missesRef.current[item] = misses;
      if (misses >= WORKSPACE_OVERVIEW_MAX_MISSES) expired.add(item);
    }
    if (requestId !== requestIdRef.current) {
      // A superseded round's data is stale, but an expiry it observed is
      // real: drop those facets and leave the rest to the current round.
      // 置き換えられたラウンドのデータは古いが、それが観測した失効は本物: その facet は
      // 削除し、残りは現在のラウンドに任せる。
      if (expired.size > 0) {
        setOverview(
          (previous) => previous && dropExpiredFacets(previous, expired),
        );
      }
      return;
    }
    setOverview((previous) =>
      mergeOverviewSnapshots(previous, next, requested, expired),
    );
  }, [active, available, client, controller, requested, workspaceCwd]);

  // A snapshot belongs to one workspace: switching cwd on a live hook must
  // not let the previous workspace's facets carry over into the next merge.
  // スナップショットは 1 つのワークスペースに属する: フックが生きたまま cwd が切り替わった場合、
  // 前のワークスペースの facet が次のマージに持ち越されてはならない。
  useEffect(() => {
    epochRef.current += 1;
    missesRef.current = {};
    setOverview(undefined);
  }, [workspaceCwd]);

  useEffect(() => {
    if (!active) {
      // Invalidate any in-flight round so it cannot land after the clear.
      // 実行中のラウンドを無効化し、消去後に結果が反映されないようにする。
      requestIdRef.current += 1;
      epochRef.current += 1;
      missesRef.current = {};
      setOverview(undefined);
      return;
    }
    if (!available) {
      // A paused poll cannot book a miss, so a facet the daemon can no longer
      // answer would otherwise keep rendering its pre-outage count. The
      // fallback snapshot matters when the `!active` branch above already
      // cleared `overview`: consumers fall back to `retainedOverview`, so an
      // undefined result here would leave the pre-outage counts showing.
      // 一時停止中のポーリングは miss を計上できないので、デーモンがもう応答できない facet が
      // 停止前の件数を表示し続けてしまう。そのため要求中の facet をすべて失効させる。
      // フォールバックのスナップショット（`{ fetchedAt: 0 }`）は、上の `!active` 分岐ですでに
      // `overview` が消去されている場合に意味を持つ: 利用側は `retainedOverview` にフォールバック
      // するため、ここで undefined を返すと停止前の件数が表示されたままになる。
      setOverview((previous) =>
        dropExpiredFacets(previous ?? { fetchedAt: 0 }, requested),
      );
      return;
    }
    // 【補足】有効かつ利用可能なら即時取得し、focus イベントと setInterval によるポーリングを登録する。
    // `void` は Promise を意図的に待たない（floating promise の lint 回避）ことを示す。
    // クリーンアップ関数でリスナーとタイマーを解除する（依存値の変化・アンマウント時）。
    void reload();
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, pollIntervalMs);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [active, available, pollIntervalMs, reload, reloadToken, requested]);

  return { overview };
}
