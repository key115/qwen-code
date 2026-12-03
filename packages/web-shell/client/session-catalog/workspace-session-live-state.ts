// 【補足】このファイルの役割: ワークスペースごとに「セッションのライブ状態」（実行中ターンの有無、
// バックグラウンドタスク等）をデーモンへ定期ポーリングし、セッション一覧キャッシュ
// （session-catalog-store.ts の SessionCatalogStore）へ反映する React フック。
// 加えて、ライブ状態に含まれるカタログのバージョンが変わったら一覧全体を取り直す「照合（reconcile）」を行い、
// サイドバー用のセッショングループ一覧も返す。
// 呼び出し元: App.tsx、components/sidebar/WebShellSidebar.tsx、components/SessionOverviewPanel.tsx。
// 流れ: 定期タイマー/可視化/ストアからの起床要求 → poll() → ライブ状態を適用
//       → 必要なら reconcile()（一覧の取り直しとコミット）。
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionCatalogVersion,
  DaemonSessionGroupCatalog,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  type StagedWorkspaceSessionCatalog,
} from './session-catalog-store';
import { resolveSessionLiveStatePollInterval } from './session-live-state-poll-interval';

export { SESSION_LIVE_STATE_POLL_MS } from './session-live-state-poll-interval';
// 【補足】ライブ状態の取得や照合が失敗した後、次に再試行するまでの待ち時間（30 秒）。
export const SESSION_LIVE_STATE_ERROR_RETRY_MS = 30_000;
/**
 * Consecutive live-state request failures before the retained snapshot is
 * dropped as no longer current. Failures are spaced by
 * `SESSION_LIVE_STATE_ERROR_RETRY_MS`, so this is a ~minute of a channel that
 * cannot answer — long enough to ride out a daemon restart, short enough that
 * a pane held loading by this authority is released while the turn is still
 * interesting (#9487).
 *
 * 日本語
 * ライブ状態のリクエストが何回連続で失敗したら、保持しているスナップショットを「もう最新ではない」
 * として破棄するか。失敗は `SESSION_LIVE_STATE_ERROR_RETRY_MS` 間隔で起きるので、これは応答できない
 * 状態が約 1 分続くことを意味する。デーモンの再起動をやり過ごすには十分長く、この情報源のせいで
 * 読み込み中のまま保持されているペインを、そのターンにまだ関心があるうちに解放できる程度には短い（#9487）。
 */
export const SESSION_LIVE_STATE_STALE_AFTER_FAILURES = 3;
// 【補足】一覧全体の照合（reconcile）を繰り返す最短間隔（10 秒）。イベントが多発しても
// 一覧 API を叩きすぎないためのクールダウン。
export const SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS = 10_000;

// 【補足】ワークスペース 1 つ分のポーリング状態（フック内のローカル変数として保持し、再描画は起こさない）。
// - acceptedVersion: 最後にコミットできた一覧のカタログバージョン。ライブ状態のバージョンと違えば照合が必要
// - inFlight: リクエスト中か（同時に 2 本走らせない）
// - liveRetryAt / reconcileRetryAt: 失敗後、この時刻（ms）まではポーリング/照合を控える
// - lastReconcileAt / invalidationReconcileAt: 直近の照合時刻（クールダウン判定用）
// - fallbackAttempted: ライブ状態 API が使えないとき、一覧の直接取得（フォールバック）を済ませたか
// - interactiveRefreshRequested: ユーザー操作起因の即時更新要求（待ち時間を無視する）
// - reconcileRequested / invalidationRequested: 照合の要求（前者はクールダウン無視、後者はクールダウン適用）
interface WorkspacePollState {
  workspaceCwd: string;
  acceptedVersion?: DaemonSessionCatalogVersion;
  inFlight: boolean;
  liveRetryAt: number;
  reconcileRetryAt: number;
  lastReconcileAt: number;
  fallbackAttempted: boolean;
  interactiveRefreshRequested: boolean;
  reconcileRequested: boolean;
  invalidationRequested: boolean;
  invalidationReconcileAt: number;
}

interface WorkspaceSessionLiveStateOptions {
  enabled: boolean;
  pollIntervalMs?: number;
  workspaceCwds: readonly string[];
  groupWorkspaceCwds: readonly string[];
}

// 【補足】カタログバージョンの比較。generation（デーモン再起動等で変わる世代）と revision
// （一覧が変わるたびに増える番号）の両方が一致すれば同じ版。両方 undefined も一致扱い。
function versionsEqual(
  left: DaemonSessionCatalogVersion | undefined,
  right: DaemonSessionCatalogVersion | undefined,
): boolean {
  return (
    left?.generation === right?.generation && left?.revision === right?.revision
  );
}

// 【補足】セッショングループ一覧の内容比較。中身が同じなら古いオブジェクトを使い続け、
// React の state 更新（＝再描画）を省くために使う。
function groupCatalogsEqual(
  left: DaemonSessionGroupCatalog,
  right: DaemonSessionGroupCatalog,
): boolean {
  if (left.groups.length !== right.groups.length) return false;
  if (left.colorOptions.length !== right.colorOptions.length) return false;
  const rightById = new Map(right.groups.map((group) => [group.id, group]));
  for (const group of left.groups) {
    const other = rightById.get(group.id);
    if (
      !other ||
      other.name !== group.name ||
      other.color !== group.color ||
      other.order !== group.order
    ) {
      return false;
    }
  }
  return left.colorOptions.every(
    (color, index) => color === right.colorOptions[index],
  );
}

// 【補足】フック本体。引数:
// - client: デーモン API クライアント
// - enabled: false ならポーリングしない
// - pollIntervalMs: ポーリング間隔（不正値なら既定 5 秒）
// - workspaceCwds: ライブ状態を追跡するワークスペースの作業ディレクトリ一覧
// - groupWorkspaceCwds: そのうちセッショングループも取得するワークスペース
// 戻り値: ワークスペース cwd → セッショングループ一覧 の Map。
export function useWorkspaceSessionLiveState(
  client: DaemonClient,
  {
    enabled,
    pollIntervalMs: configuredPollIntervalMs,
    workspaceCwds,
    groupWorkspaceCwds,
  }: WorkspaceSessionLiveStateOptions,
): ReadonlyMap<string, DaemonSessionGroupCatalog> {
  const available = useDaemonAvailability() === 'available';
  const controller = useDaemonAvailabilityController();
  const availableRef = useRef(available);
  availableRef.current = available;
  const catalogStore = useMemo(() => getSessionCatalogStore(client), [client]);
  const pollIntervalMs = resolveSessionLiveStatePollInterval(
    configuredPollIntervalMs,
  );
  const pollAllRef = useRef<(() => void) | undefined>(undefined);
  // 【補足】配列は描画ごとに新しい参照になりうるため、重複除去・ソートして改行区切りの文字列キーに
  // してから useMemo する。内容が同じなら同じ配列参照になり、下の useEffect が無駄に再実行されない。
  const targetsKey = [...new Set(workspaceCwds)].sort().join('\n');
  const targets = useMemo(
    () => targetsKey.split('\n').filter(Boolean),
    [targetsKey],
  );
  const groupTargetsKey = [...new Set(groupWorkspaceCwds)].sort().join('\n');
  const groupTargets = useMemo(
    () => new Set(groupTargetsKey.split('\n').filter(Boolean)),
    [groupTargetsKey],
  );
  const groupTargetsRef = useRef(groupTargets);
  useEffect(() => {
    groupTargetsRef.current = groupTargets;
  }, [groupTargets]);
  const [groupCatalogs, setGroupCatalogs] = useState<
    ReadonlyMap<string, DaemonSessionGroupCatalog>
  >(() => new Map());

  // 【補足】対象ワークスペースが変わったら、対象外になったワークスペースのグループ一覧を捨てる
  // （変化が無ければ同じ Map を返して再描画を避ける）。
  useEffect(() => {
    const activeTargets = new Set(targets);
    setGroupCatalogs((current) => {
      if (!enabled) {
        return current.size === 0 ? current : new Map();
      }
      if (
        [...current.keys()].every(
          (cwd) => activeTargets.has(cwd) && groupTargets.has(cwd),
        )
      ) {
        return current;
      }
      const next = new Map<string, DaemonSessionGroupCatalog>();
      for (const [cwd, catalog] of current) {
        if (activeTargets.has(cwd) && groupTargets.has(cwd)) {
          next.set(cwd, catalog);
        }
      }
      return next;
    });
    // Group-membership growth (e.g. toggling the session source back to
    // Tasks) must fetch groups for newly covered workspaces; the polling
    // loop below intentionally does not restart on groupTargets changes.
    // （グループ取得対象が増えた場合（例: セッションの表示元を Tasks に戻した）は、新たに対象になった
    // ワークスペースのグループを取得しなければならない。下のポーリングループは、groupTargets の変化では
    // 意図的に再起動しないので、ここで更新要求を出す）
    if (!enabled) return;
    for (const cwd of groupTargets) {
      if (activeTargets.has(cwd)) {
        catalogStore.requestWorkspaceLiveStateRefresh(cwd);
      }
    }
  }, [catalogStore, enabled, groupTargets, targets]);

  // 【補足】ポーリングループ本体のセットアップ（対象や client が変わるたびに作り直す）。
  // retainWorkspaceLiveState でストアに「このワークスペースのライブ状態を使う」と参照登録し、
  // クリーンアップで解放する（参照カウント方式）。disposed はアンマウント後に非同期処理の結果を
  // 反映しないためのフラグ。
  useEffect(() => {
    if (!enabled || targets.length === 0) return;
    let disposed = false;
    const releaseLiveState = targets.map((workspaceCwd) =>
      catalogStore.retainWorkspaceLiveState(workspaceCwd),
    );
    const states = targets.map<WorkspacePollState>((workspaceCwd) => ({
      workspaceCwd,
      inFlight: false,
      liveRetryAt: 0,
      reconcileRetryAt: 0,
      lastReconcileAt: Number.NEGATIVE_INFINITY,
      fallbackAttempted: false,
      interactiveRefreshRequested: false,
      reconcileRequested: false,
      invalidationRequested: false,
      invalidationReconcileAt: Number.NEGATIVE_INFINITY,
    }));

    const publishGroups = (
      workspaceCwd: string,
      catalog: DaemonSessionGroupCatalog | undefined,
    ) => {
      if (!catalog || disposed) return;
      setGroupCatalogs((current) => {
        const previous = current.get(workspaceCwd);
        if (previous && groupCatalogsEqual(previous, catalog)) {
          return current;
        }
        const next = new Map(current);
        next.set(workspaceCwd, catalog);
        return next;
      });
    };

    // 【補足】ライブ状態を取得し、リクエスト開始時刻を添えて返す。開始時刻は、ストア側で
    // 「このリクエストより後に起きた変化を古い応答で上書きしない」判定に使われる。
    const readLiveState = async (workspaceCwd: string) => {
      const requestStartedAt = performance.now();
      return {
        ...(await client.getWorkspaceSessionLiveState(workspaceCwd)),
        requestStartedAt,
      };
    };

    const stageCatalogBundle = async (
      state: WorkspacePollState,
    ): Promise<
      [StagedWorkspaceSessionCatalog, DaemonSessionGroupCatalog | undefined]
    > => {
      // Groups and sessions are independent failure domains: a failing
      // groups endpoint must not discard a committable staged catalog.
      // （グループとセッションは独立した障害領域。グループ API が失敗しても、コミット可能な
      // 準備済み（staged）一覧を捨ててはならない。そのためグループ側の失敗は undefined に変換する）
      // 【補足】stage は「一覧を取得してまだ反映しない」段階。後で commitWorkspaceRefresh で反映する
      // 2 段階方式により、取得中に起きた変更と矛盾する古い一覧の反映を拒否できる。
      const groupRequest = groupTargetsRef.current.has(state.workspaceCwd)
        ? client
            .workspaceByCwd(state.workspaceCwd)
            .listSessionGroups()
            .catch(() => undefined)
        : Promise.resolve(undefined);
      return await Promise.all([
        catalogStore.stageWorkspaceRefresh(state.workspaceCwd),
        groupRequest,
      ]);
    };

    // 【補足】ライブ状態 API が失敗したときの代替。一覧を直接取得してコミットし、成功なら true。
    const loadFallbackBundle = async (
      state: WorkspacePollState,
    ): Promise<boolean> => {
      const [stagedCatalog, groups] = await stageCatalogBundle(state);
      if (disposed || !catalogStore.commitWorkspaceRefresh(stagedCatalog)) {
        return false;
      }
      publishGroups(state.workspaceCwd, groups);
      return true;
    };

    // 【補足】ストアに溜まった更新要求を取り出し（取り出すと消える）、照合要求フラグへ変換する。
    // 'interactive'（ユーザー操作）→ reconcileRequested、'invalidated'（ライフサイクルイベント）
    // → invalidationRequested。
    const consumeRefreshRequest = (state: WorkspacePollState): void => {
      const request = catalogStore.consumeWorkspaceLiveStateRefreshRequest(
        state.workspaceCwd,
      );
      const interactive = request === 'interactive';
      state.reconcileRequested = state.reconcileRequested || interactive;
      state.invalidationRequested =
        state.invalidationRequested || request === 'invalidated';
    };

    // 【補足】照合（reconcile）: 一覧全体を取り直して、整合性を確認したうえでコミットする。
    // 手順:
    // 1. 一覧（とグループ）を stage する（まだ反映しない）
    // 2. もう一度ライブ状態（liveB）を読み、適用する
    // 3. 取得前のライブ状態（liveA）と後（liveB）のカタログバージョンが同じなら、取得中に一覧は
    //    変わっていない → stage した一覧をコミットし、acceptedVersion を更新
    // 4. バージョンが違う、またはコミットが拒否された場合は、allowTrailing なら liveB を基準に
    //    もう 1 回だけやり直す（再帰。2 回目は allowTrailing=false で無限ループしない）
    // 前後でバージョンを挟み撃ちにすることで、「取得途中で変化した一覧」を誤って確定させない。
    const reconcile = async (
      state: WorkspacePollState,
      liveA: DaemonWorkspaceSessionLiveState,
      allowTrailing: boolean,
    ): Promise<void> => {
      consumeRefreshRequest(state);
      state.lastReconcileAt = Date.now();
      const [stagedCatalog, groups] = await stageCatalogBundle(state);
      if (disposed || !availableRef.current) return;
      const liveB = await readLiveState(state.workspaceCwd);
      if (disposed || !availableRef.current) return;
      catalogStore.applyLiveState(
        state.workspaceCwd,
        liveB.sessions,
        liveB.requestStartedAt,
      );
      if (versionsEqual(liveA.catalogVersion, liveB.catalogVersion)) {
        if (!catalogStore.commitWorkspaceRefresh(stagedCatalog)) {
          if (allowTrailing) {
            await reconcile(state, liveB, false);
            return;
          }
          // A persistently refused commit (e.g. revision bumped mid-staging
          // every time) must clear the request flags — otherwise they keep
          // bypassing the cooldown and the loop re-runs a full reconcile on
          // every 2s tick with no decay.
          // （コミットが拒否され続ける場合（例: 毎回 stage の途中で revision が上がる）も要求フラグは
          // クリアしなければならない。そうしないとフラグがクールダウンを素通りさせ続け、ループが 2 秒ごとの
          // tick のたびに減衰なしで完全な照合を繰り返してしまう）
          // 【注意: 実装との差異】「2s tick」とあるが、現在の既定ポーリング間隔は
          // SESSION_LIVE_STATE_POLL_MS = 5 秒（設定で変更可）。
          state.reconcileRequested = false;
          state.invalidationRequested = false;
          return;
        }
        catalogStore.applyLiveState(
          state.workspaceCwd,
          liveB.sessions,
          liveB.requestStartedAt,
        );
        state.acceptedVersion = liveB.catalogVersion;
        state.reconcileRequested = false;
        state.invalidationRequested = false;
        publishGroups(state.workspaceCwd, groups);
        return;
      }
      if (allowTrailing) await reconcile(state, liveB, false);
      else {
        state.reconcileRequested = false;
        state.invalidationRequested = false;
      }
    };

    // 【補足】1 ワークスペース分のポーリング 1 回。手順:
    // 1. 破棄済み・デーモン利用不可・実行中・タブ非表示なら何もしない（非表示タブで通信しない）
    // 2. 失敗後の待機時間内なら、ユーザー操作起因の要求でない限り何もしない
    // 3. 送信前に「完了記録済みのセッション活動」のスナップショットを取り、ライブ状態を取得
    // 4. 失敗時: 再試行時刻を設定し、連続失敗が閾値に達したらスナップショットを無効化。
    //    まだ一覧が一度も確定していなければ、フォールバックで一覧を直接取得
    // 5. 成功時: ライブ状態を適用し、活動記録を解消。ライブ状態で吸収できなかった活動は照合を要求
    // 6. バージョン不一致や照合要求があり、クールダウン外なら reconcile() を実行
    // finish() は inFlight を下ろし、実行中に来た即時更新要求があれば続けてもう 1 回 poll する。
    const poll = async (state: WorkspacePollState): Promise<void> => {
      if (
        disposed ||
        !availableRef.current ||
        (controller && controller.getSnapshot() !== 'available') ||
        state.inFlight ||
        (typeof document !== 'undefined' && document.hidden)
      ) {
        return;
      }
      const bypassRetry = state.interactiveRefreshRequested;
      if (!bypassRetry && Date.now() < state.liveRetryAt) return;
      state.interactiveRefreshRequested = false;
      state.inFlight = true;
      const finish = (): void => {
        state.inFlight = false;
        if (state.interactiveRefreshRequested) void poll(state);
      };
      // Contract: only a response from a request started after a completion
      // was recorded may settle it, so the pending set is snapshotted before
      // the request goes out. Completions recorded mid-flight keep their
      // newer sequence and settle on the next tick.
      // （約束: ある完了が記録された「後に」開始したリクエストの応答だけが、その完了を解消できる。
      // そのため保留中の集合はリクエスト送信前にスナップショットする。送信中に記録された完了は
      // より新しい連番を持つので、次の tick で解消される）
      // 【補足】例: ターン完了を記録 → その前に出したリクエストの応答はまだ「実行中」を返しうるので、
      // それで完了扱いにすると表示が逆戻りする。送信前に記録済みのものだけを対象にして防ぐ。
      const pendingActivity = catalogStore.snapshotSessionActivity(
        state.workspaceCwd,
      );
      // 【補足】Awaited<ReturnType<typeof f>> は「非同期関数 f が最終的に返す値の型」を取り出す型演算。
      let live: Awaited<ReturnType<typeof readLiveState>>;
      try {
        live = await readLiveState(state.workspaceCwd);
      } catch (error) {
        if (disposed) return;
        // 【補足】デーモン自体が落ちている場合は、可用性監視（availability）側が扱うので
        // ここでは失敗回数に数えない。
        if (
          isDaemonUnavailableError(error) ||
          (controller && controller.getSnapshot() !== 'available')
        ) {
          finish();
          return;
        }
        state.liveRetryAt = Date.now() + SESSION_LIVE_STATE_ERROR_RETRY_MS;
        // Only backoff-paced failures count. Interactive refreshes bypass
        // `liveRetryAt`, so a user deleting or archiving a few sessions during
        // a 10s daemon restart could otherwise push the streak to the
        // threshold seconds apart — dropping the snapshot inside the very blip
        // the threshold exists to ride out.
        // （待機間隔どおりに起きた失敗だけを数える。ユーザー操作起因の更新は `liveRetryAt` を無視するので、
        // 10 秒間のデーモン再起動中にユーザーがいくつかセッションを削除/アーカイブすると、数秒おきに
        // 連続失敗数が閾値に達してしまいかねない。そうなると、閾値がやり過ごすために存在するはずの
        // 一時的な瞬断の最中にスナップショットを捨ててしまう）
        if (
          !bypassRetry &&
          catalogStore.recordLiveStateFailure(state.workspaceCwd) ===
            SESSION_LIVE_STATE_STALE_AFTER_FAILURES
        ) {
          // The channel has stopped answering. Retaining the last snapshot
          // would let a reader keep vouching for a turn nobody can confirm.
          // （情報源が応答しなくなった。最後のスナップショットを保持し続けると、誰も確認できない
          // ターンを読み手が「実行中」と保証し続けることになる）
          catalogStore.markWorkspaceLiveStateUnavailable(state.workspaceCwd);
        }
        console.warn('[session-live-state] request failed:', error);
        if (!state.acceptedVersion && !state.fallbackAttempted) {
          try {
            // Only a committed fallback latches; a failed or uncommitted
            // attempt stays retryable on the next live-state failure.
            // （コミットまで成功したフォールバックだけを「済み」として固定する。失敗やコミットされ
            // なかった試行は、次にライブ状態が失敗したときに再試行できるままにする）
            state.fallbackAttempted = await loadFallbackBundle(state);
          } catch (fallbackError) {
            if (
              !disposed &&
              !isDaemonUnavailableError(fallbackError) &&
              (!controller || controller.getSnapshot() === 'available')
            ) {
              console.warn(
                '[session-live-state] initial catalog fallback failed:',
                fallbackError,
              );
            }
          }
        }
        finish();
        return;
      }
      if (disposed || !availableRef.current) {
        finish();
        return;
      }
      const absorbedActivity = catalogStore.applyLiveState(
        state.workspaceCwd,
        live.sessions,
        live.requestStartedAt,
      );
      state.liveRetryAt = 0;
      if (pendingActivity) {
        for (const [sessionId, sequence] of pendingActivity) {
          // applyLiveState reports which sessions absorbed a usable watermark
          // on a loaded active page; anything else (missing row, absent or
          // invalid stamp, row outside the loaded catalog) falls back to the
          // rate-limited full reconcile.
          // （applyLiveState は、読み込み済みのアクティブなページ上で、使える基準値（watermark）を
          // 吸収できたセッションを報告する。それ以外（行が無い、スタンプが無い/不正、読み込み済み一覧の外の行）
          // は、頻度制限付きの完全な照合にフォールバックする）
          if (!absorbedActivity.has(sessionId)) {
            state.invalidationRequested = true;
          }
          catalogStore.resolveSessionActivity(
            state.workspaceCwd,
            sessionId,
            sequence,
          );
        }
      }
      consumeRefreshRequest(state);
      const bypassReconcileRetry =
        bypassRetry || state.interactiveRefreshRequested;
      state.interactiveRefreshRequested = false;
      if (
        !state.reconcileRequested &&
        !state.invalidationRequested &&
        versionsEqual(state.acceptedVersion, live.catalogVersion)
      ) {
        finish();
        return;
      }
      // Interactive requests bypass the reconcile cooldown. Lifecycle
      // invalidations get one prompt reconcile per cooldown window — tracked
      // on a separate timestamp so a single local create stays immediate
      // while sustained event churn stays rate-limited.
      // （ユーザー操作起因の要求は照合のクールダウンを無視する。ライフサイクルの無効化通知は
      // クールダウン期間ごとに 1 回だけ即座に照合する。これを別のタイムスタンプで管理することで、
      // ローカルでの 1 回の作成はすぐ反映しつつ、イベントが続けて大量に来る場合は頻度制限を保つ）
      if (
        (!bypassReconcileRetry && Date.now() < state.reconcileRetryAt) ||
        (!state.reconcileRequested &&
          (state.invalidationRequested
            ? Date.now() - state.invalidationReconcileAt
            : Date.now() - state.lastReconcileAt) <
            SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS)
      ) {
        finish();
        return;
      }
      try {
        if (state.invalidationRequested && !state.reconcileRequested) {
          state.invalidationReconcileAt = Date.now();
        }
        await reconcile(state, live, true);
        state.reconcileRetryAt = 0;
      } catch (error) {
        if (
          !disposed &&
          !isDaemonUnavailableError(error) &&
          (!controller || controller.getSnapshot() === 'available')
        ) {
          state.reconcileRetryAt =
            Date.now() + SESSION_LIVE_STATE_ERROR_RETRY_MS;
          console.warn('[session-live-state] reconciliation failed:', error);
        }
      } finally {
        finish();
      }
    };

    // Interactive refresh requests (explicit refresh(), expiring
    // maxAgeMs subscriptions, group-membership growth) and recorded turn
    // completions wake the loop immediately instead of waiting for the
    // next periodic tick.
    // （ユーザー操作起因の更新要求（明示的な refresh()、期限切れになる maxAgeMs 購読、グループ取得対象の
    // 増加）や、記録されたターン完了は、次の定期 tick を待たずにすぐループを起こす）
    // 【補足】タブが再表示されたとき（visibilitychange）も全ワークスペースを即ポーリングする。
    // pollAllRef に入れておき、下の定期タイマー用 useEffect からも呼べるようにする。
    const stopWake = catalogStore.onLiveStateWake(
      (workspaceCwd, bypassRetry) => {
        const state = states.find(
          (candidate) => candidate.workspaceCwd === workspaceCwd,
        );
        if (!state) return;
        if (bypassRetry) state.interactiveRefreshRequested = true;
        void poll(state);
      },
    );
    const onVisibilityWake = (): void => {
      if (typeof document !== 'undefined' && document.hidden) return;
      for (const state of states) void poll(state);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityWake);
    }
    pollAllRef.current = onVisibilityWake;
    for (const state of states) void poll(state);
    return () => {
      disposed = true;
      pollAllRef.current = undefined;
      stopWake();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityWake);
      }
      for (const release of releaseLiveState) release();
    };
  }, [catalogStore, client, controller, enabled, targets]);

  // 【補足】定期タイマーの管理。デーモン利用可能なら即 1 回 + pollIntervalMs ごとにポーリング。
  // 利用不可の間はポーリングを止め、代わりに「失敗閾値 × 再試行間隔」（約 90 秒）後に
  // スナップショットを無効化するタイマーを仕掛ける。
  useEffect(() => {
    if (!enabled || targets.length === 0) return;
    if (!available) {
      // Paused polling cannot advance the failure streak, so expire locally.
      // （ポーリングが止まっていると連続失敗数が増えないので、ここでローカルに期限切れにする）
      const timeout = window.setTimeout(() => {
        for (const cwd of targets)
          catalogStore.markWorkspaceLiveStateUnavailable(cwd);
      }, SESSION_LIVE_STATE_STALE_AFTER_FAILURES * SESSION_LIVE_STATE_ERROR_RETRY_MS);
      return () => window.clearTimeout(timeout);
    }
    pollAllRef.current?.();
    const interval = window.setInterval(
      () => pollAllRef.current?.(),
      pollIntervalMs,
    );
    return () => window.clearInterval(interval);
  }, [available, catalogStore, client, enabled, pollIntervalMs, targets]);

  return groupCatalogs;
}
