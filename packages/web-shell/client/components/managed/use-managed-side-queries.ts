import { useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { managedRequestId } from './managed-session-storage';
import {
  isManagedSideQueryActive,
  type ManagedSideQuery,
  type ManagedSideQueryContext,
  type ManagedSideQueryCreate,
  type ManagedSideQueryKind,
} from './managed-side-query-types';

// 【補足】このファイルの役割: マネージドセッションの「サイドクエリ」を管理する React フック
// useManagedSideQueries を提供する。サイドクエリはメインの会話とは別に LLM に投げる補助的な問い合わせで、
// 種類（kind）は 2 つ:
// - btw: 作業中のエージェントに割り込まずに横から質問する（`/btw` コマンド）。
// - recap: これまでの会話の要約を生成する（`/recap`）。自動 recap を有効にすると、ユーザーが
//   5 分以上タブを離れて戻ってきたとき、アイドル状態なら自動で要約を作って表示する。
// 主な呼び出し元: ManagedSessionsPage.tsx（コマンド処理とボタン）。戻り値は ManagedSideQueryPanel.tsx
// （表示パネル）に渡される。
// 型と API インターフェースは managed-side-query-types.ts、実装は java-managed-agent-provider.ts。
// 設計の要点:
// - 作成要求（intent）を sessionStorage に保存してから送信し、リロード後も同じ冪等キーで再開する。
// - 実行中のクエリは stream（AsyncIterable）で結果の更新を購読し、終わるまで追跡する。
// - 401/403/404 を受けたら権限・セッションを失ったとみなし、全状態を破棄する（revoke）。

// 【補足】「離席」と判定する時間（5 分）。これ以上離れて戻ると自動 recap の候補になる。
const AWAY_MILLIS = 5 * 60_000;
// 【補足】保存する作成意図。ユニオン型で 2 形態を表す:
// - 送信前/受理未確認: 作成リクエストと冪等キー（同じキーで再送しても二重作成されない）。
// - サーバー受理後: queryId のみ（以後は get で状態を照会する）。
type Intent =
  | { request: ManagedSideQueryCreate; idempotencyKey: string }
  | { queryId: string };

// 【補足】画面用 state。identity はどの effect 実行（provider/client/session/epoch の組）で
// 作られた値かの識別子。pending は送信中/未完了の intent を持つ kind、automatic は自動 recap の
// 設定、open は開いているパネルの kind、nextCursor は一覧の続きを読むカーソル。
interface State {
  identity: object;
  context?: ManagedSideQueryContext;
  queries: ManagedSideQuery[];
  pending: ManagedSideQueryKind[];
  automatic: boolean;
  open?: ManagedSideQueryKind;
  error?: string;
  nextCursor?: string | null;
}

// 【補足】sessionStorage から intent を読み、形式を検証して返す。`'queryId' in value` は
// プロパティの有無でユニオン型を絞り込む型ガード（in 演算子による narrowing）。
function readIntent(key: string): Intent | undefined {
  try {
    const value = JSON.parse(
      sessionStorage.getItem(key) ?? 'null',
    ) as Intent | null;
    if (!value) return undefined;
    if ('queryId' in value && typeof value.queryId === 'string') return value;
    if (
      'request' in value &&
      typeof value.idempotencyKey === 'string' &&
      ['btw', 'recap'].includes(value.request?.kind)
    )
      return value;
  } catch {
    // A malformed browser record is never sent to the server.
    // （訳: 壊れたブラウザ側の記録は、決してサーバーへ送らない。）
  }
  return undefined;
}

// 【補足】intent を保存（undefined なら削除）。保存できなければ false。
function saveIntent(key: string, intent?: Intent): boolean {
  try {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// 【補足】1 秒待つ（signal 中断で即 resolve）。ストリーム再接続の間隔に使う。
function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, 1_000);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export function useManagedSideQueries(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  options: {
    idle: boolean;
    interactive: boolean;
    btw: boolean;
    recap: boolean;
  },
) {
  // 【補足】options: idle = メイン会話がアイドル（自動 recap の発火条件）、interactive = 操作可能か、
  // btw / recap = サーバーが各機能を有効にしているか。
  // epoch を増やすと effect が作り直される（利用者スコープ actor が変わったときに使う）。
  const [epoch, setEpoch] = useState(0);
  const identity = useMemo(
    () => ({ provider, clientId, sessionId, epoch }),
    [provider, clientId, sessionId, epoch],
  );
  const latest = useRef(options);
  latest.current = options;
  const [state, setState] = useState<State>({
    identity,
    queries: [],
    pending: [],
    automatic: false,
  });
  // 【補足】effect 内のクロージャで作った操作関数群を外に公開するための ref。
  // 処理状態はすべて effect 内のローカル変数（Map/Set など）に閉じ込めており、React state は
  // update() で表示用スナップショットを渡すときにだけ使う（下の effect 参照）。
  const controller = useRef<
    | {
        identity: object;
        create: (request: ManagedSideQueryCreate) => Promise<boolean>;
        confirm: (kind: ManagedSideQueryKind) => Promise<void>;
        cancel: (query: ManagedSideQuery) => Promise<void>;
        setAutomatic: (enabled: boolean) => void;
        tick: () => void;
        mainInputAccepted: () => void;
        refresh: () => Promise<void>;
        show: (kind: ManagedSideQueryKind) => void;
        close: () => void;
        loadMore: () => Promise<void>;
      }
    | undefined
  >(undefined);

  // 【補足】メインの effect。API 未対応・セッション未選択・両機能無効なら何もしない。
  // ローカル変数の意味:
  // - actor: サーバーが返す利用者スコープのキー（保存キーに含め、利用者が変わったら作り直す）。
  // - context: サイドクエリの文脈（生成可否、メイン入力の境界 mainInputBoundary、内容版 contentVersion 等）。
  // - settingEpoch: 自動 recap 設定を変えるたびに増える世代番号（古い自動処理を無効化する）。
  // - awayAt: 離席を始めた時刻 / candidate: 自動 recap を試す候補（設定世代と境界の組）。
  // - queries: queryId → クエリ / intents: kind → 未完了の作成意図 / following: 追跡中の queryId。
  // - explicit: ユーザーが明示的に開いた/作ったクエリ / automaticDisplay: 自動表示を許可したクエリ。
  // - autoTokens: 自動 recap を作ったときの条件（版と境界）。条件が変わったら自動表示をやめる。
  useEffect(() => {
    const api = provider.sideQueries;
    if (!api || !sessionId || !(options.btw || options.recap)) {
      controller.current = undefined;
      return;
    }
    const abort = new AbortController();
    const requestOptions = { clientId, signal: abort.signal };
    let actor: string | undefined;
    let context: ManagedSideQueryContext | undefined;
    let automatic = false;
    let restored = false;
    let settingEpoch = 0;
    let awayAt: number | undefined;
    let candidate: { epoch: number; boundary: number } | undefined;
    let autoBusy = false;
    let refreshBusy = false;
    let nextCursor: string | null | undefined;
    let manualKind: ManagedSideQueryKind | undefined;
    const queries = new Map<string, ManagedSideQuery>();
    const intents = new Map<ManagedSideQueryKind, Intent>();
    const submitting = new Set<ManagedSideQueryKind>();
    const following = new Set<string>();
    const explicit = new Set<string>();
    const automaticDisplay = new Set<string>();
    const autoTokens = new Map<
      string,
      { epoch: number; version: string; boundary: number }
    >();
    const alive = () => !abort.signal.aborted;
    const key = (kind: ManagedSideQueryKind) =>
      `managed-side-query:${JSON.stringify([provider.storageKey, actor, sessionId, kind])}`;
    const preferenceKey = () =>
      `managed-auto-recap:${JSON.stringify([provider.storageKey, actor])}`;
    // 【補足】ローカル状態から表示用 state を組み立てて反映する。自動生成（automatic）のクエリは、
    // ユーザーが明示的に開いたか自動表示が許可されたものだけを一覧に出す。作成日時の昇順で並べる。
    const update = (patch: Partial<State> = {}) => {
      if (!alive()) return;
      setState((old) => ({
        ...old,
        identity,
        context,
        automatic,
        queries: [...queries.values()]
          .filter(
            (query) =>
              query.trigger !== 'automatic' ||
              explicit.has(query.queryId) ||
              automaticDisplay.has(query.queryId),
          )
          .sort((a, b) => a.createdAt - b.createdAt),
        pending: [...intents.keys()],
        nextCursor,
        ...patch,
      }));
    };
    const clearIntent = (kind: ManagedSideQueryKind) => {
      intents.delete(kind);
      saveIntent(key(kind));
    };
    // 【補足】401/403/404 のエラーなら、認証切れ・権限喪失・セッション消滅とみなしてこの effect の
    // 処理をすべて中断し、表示を空にする（true を返す）。それ以外のエラーは false（呼び出し側で処理）。
    const revoke = (error: unknown): boolean => {
      if (!alive()) return true;
      if (
        !(error instanceof JavaManagedAgentHttpError) ||
        ![401, 403, 404].includes(error.status)
      )
        return false;
      abort.abort();
      setState({ identity, queries: [], pending: [], automatic: false });
      return true;
    };
    // 【補足】サーバーから得たクエリを取り込む。resultRevision（結果の版番号）が手元より古ければ
    // 手元を維持する（順序が前後した応答による巻き戻り防止）。完了したクエリに対応する intent は消す。
    const apply = (query: ManagedSideQuery) => {
      if (!alive() || query.sessionId !== sessionId) return;
      const previous = queries.get(query.queryId);
      const retained =
        previous && previous.resultRevision >= query.resultRevision
          ? previous
          : query;
      if (manualKind === query.kind) explicit.add(query.queryId);
      queries.set(query.queryId, retained);
      if (!isManagedSideQueryActive(retained)) {
        const intent = intents.get(query.kind);
        if (intent && 'queryId' in intent && intent.queryId === query.queryId)
          clearIntent(query.kind);
      }
      update();
    };
    // 【補足】サイドクエリの文脈を取得する。利用者スコープ（actor）が前回と変わっていたら、
    // 別人の状態を混ぜないよう全状態を破棄し、epoch を増やして effect ごと作り直す。
    // メイン入力の境界や内容版が変わった自動 recap は、自動表示の対象から外す。
    const readContext = async () => {
      const value = await api.context(sessionId, requestOptions);
      if (!alive()) return undefined;
      if (actor && value.actorScopeKey !== actor) {
        abort.abort();
        setState({ identity, queries: [], pending: [], automatic: false });
        setEpoch((value) => value + 1);
        return undefined;
      }
      actor = value.actorScopeKey;
      context = value;
      if (candidate && candidate.boundary !== value.mainInputBoundary)
        candidate = undefined;
      for (const [id, token] of autoTokens) {
        if (
          token.boundary !== value.mainInputBoundary ||
          token.version !== value.contentVersion
        ) {
          autoTokens.delete(id);
          automaticDisplay.delete(id);
        }
      }
      update();
      return value;
    };
    // 【補足】自動 recap が成功で完了したとき、まだ条件が成り立つ（自動設定が同じ世代で有効、
    // アイドル、タブ表示中、会話内容とメイン入力の境界が作成時から変わっていない）ことを
    // 最新の文脈で確認してからパネルを開く。古い要約を勝手に表示しないための二重チェック。
    const displayAutomatic = async (query: ManagedSideQuery) => {
      const token = autoTokens.get(query.queryId);
      if (
        !token ||
        query.status !== 'completed' ||
        query.outcome !== 'success' ||
        !query.text?.trim()
      )
        return;
      let fresh: ManagedSideQueryContext | undefined;
      try {
        fresh = await readContext();
      } catch (error) {
        revoke(error);
        return;
      }
      if (
        alive() &&
        fresh &&
        automatic &&
        settingEpoch === token.epoch &&
        latest.current.idle &&
        latest.current.interactive &&
        !document.hidden &&
        query.source.contentVersion === token.version &&
        query.source.mainInputBoundary === token.boundary &&
        fresh.contentVersion === token.version &&
        fresh.mainInputBoundary === token.boundary
      ) {
        automaticDisplay.add(query.queryId);
        update({ open: 'recap' });
      }
    };
    // 【補足】実行中クエリの追跡。クエリが終わるまで:
    // 1. stream を afterRevision（手元の版）以降から購読し、届いたスナップショットを apply する。
    // 2. ストリームが終わったら get で最終状態を取得する。
    // 3. まだ実行中なら 1 秒待って再購読する。
    // 終了後、自動 recap なら表示判定（displayAutomatic）を行う。following で二重追跡を防ぐ。
    const follow = async (query: ManagedSideQuery) => {
      if (following.has(query.queryId) || !isManagedSideQueryActive(query))
        return;
      following.add(query.queryId);
      try {
        while (
          alive() &&
          isManagedSideQueryActive(queries.get(query.queryId) ?? query)
        ) {
          try {
            for await (const snapshot of api.stream(sessionId, query.queryId, {
              ...requestOptions,
              afterRevision: queries.get(query.queryId)?.resultRevision,
            })) {
              apply(snapshot);
              if (!isManagedSideQueryActive(snapshot)) break;
            }
            if (alive())
              apply(await api.get(sessionId, query.queryId, requestOptions));
          } catch (error) {
            if (revoke(error)) return;
          }
          if (
            alive() &&
            isManagedSideQueryActive(queries.get(query.queryId) ?? query)
          )
            await pause(abort.signal);
        }
        const settled = queries.get(query.queryId);
        if (alive() && settled) await displayAutomatic(settled);
      } finally {
        following.delete(query.queryId);
      }
    };
    // 【補足】kind の intent を実行する。queryId 形態なら get で照会、request 形態なら冪等キー付きで
    // create する。受理されたら intent を queryId 形態に置き換えて保存し、追跡（follow）を始める。
    // 失敗時: 401/408/429 以外の 4xx（404 等は revoke 済み）は再送しても無駄なので intent を消す。
    // 手動操作（manual）のときだけエラーを画面に出す。
    const run = async (
      kind: ManagedSideQueryKind,
      manual: boolean,
    ): Promise<ManagedSideQuery | undefined> => {
      const intent = intents.get(kind);
      if (!intent || submitting.has(kind)) return undefined;
      submitting.add(kind);
      try {
        const query =
          'queryId' in intent
            ? await api.get(sessionId, intent.queryId, requestOptions)
            : await api.create(sessionId, intent.request, {
                ...requestOptions,
                idempotencyKey: intent.idempotencyKey,
              });
        if (!alive()) return undefined;
        if (manual) explicit.add(query.queryId);
        const admitted = { queryId: query.queryId };
        intents.set(kind, admitted);
        saveIntent(key(kind), admitted);
        apply(query);
        update({ error: undefined });
        void follow(query);
        return query;
      } catch (error) {
        if (!alive()) return undefined;
        if (revoke(error)) return undefined;
        if (
          error instanceof JavaManagedAgentHttpError &&
          error.status >= 400 &&
          error.status < 500 &&
          ![401, 408, 429].includes(error.status)
        )
          clearIntent(kind);
        if (manual)
          update({
            error: error instanceof Error ? error.message : String(error),
          });
        return undefined;
      } finally {
        submitting.delete(kind);
        update();
      }
    };
    // 【補足】新しいサイドクエリを作る。生成不可や非操作状態なら何もしない。同じ kind の intent が
    // 残っていれば新規作成しない（kind ごとに同時 1 件）。intent を先に保存し、保存できなければ
    // 送信しない（リロード時に冪等キーを失って二重作成するのを防ぐため）。
    const create = async (
      request: ManagedSideQueryCreate,
    ): Promise<ManagedSideQuery | undefined> => {
      const manual = request.trigger !== 'automatic';
      if (
        !alive() ||
        !actor ||
        !context?.generationAvailable ||
        !latest.current.interactive
      )
        return undefined;
      if (manual) {
        manualKind = request.kind;
        update({ open: request.kind, error: undefined });
      }
      if (intents.has(request.kind)) return undefined;
      const intent = { request, idempotencyKey: managedRequestId() };
      if (!saveIntent(key(request.kind), intent)) {
        if (manual) update({ error: 'storage_unavailable' });
        return undefined;
      }
      intents.set(request.kind, intent);
      update();
      const admitted = await run(request.kind, manual);
      return admitted;
    };
    // 【補足】自動 recap を試みる。候補があり、自動設定が有効で、アイドル・操作可能・タブ表示中・
    // recap 有効のときだけ進む。最新の文脈を読み直し、候補作成時から設定世代やメイン入力境界が
    // 変わっていないこと、サーバーが自動生成を許可していること（automaticEligible）を確認してから、
    // expectedContentVersion 等の前提条件付きで recap を作る。
    const attemptAutomatic = async () => {
      if (
        !candidate ||
        autoBusy ||
        !automatic ||
        !latest.current.idle ||
        !latest.current.interactive ||
        document.hidden ||
        !latest.current.recap
      )
        return;
      autoBusy = true;
      const captured = candidate;
      candidate = undefined;
      try {
        const fresh = await readContext();
        if (
          !alive() ||
          !fresh?.contentVersion ||
          !automatic ||
          captured.epoch !== settingEpoch ||
          captured.boundary !== fresh.mainInputBoundary ||
          !latest.current.idle ||
          document.hidden ||
          !fresh.automaticEligible ||
          !fresh.generationAvailable
        )
          return;
        const query = await create({
          kind: 'recap',
          trigger: 'automatic',
          expectedContentVersion: fresh.contentVersion,
          expectedMainInputBoundary: fresh.mainInputBoundary,
        });
        if (!query || !alive()) return;
        autoTokens.set(query.queryId, {
          epoch: captured.epoch,
          version: fresh.contentVersion,
          boundary: fresh.mainInputBoundary,
        });
        const settled = queries.get(query.queryId) ?? query;
        if (!isManagedSideQueryActive(settled)) await displayAutomatic(settled);
      } catch (error) {
        revoke(error);
      } finally {
        autoBusy = false;
      }
    };
    // One-shot restore of the automatic preference and persisted intents. It
    // must run as soon as the actor is first known, not only after the first
    // refresh: a failed initial refresh leaves actor undefined, and the effect
    // never re-runs, so a later successful refresh has to pick it up.
    //
    // 日本語
    // 自動設定と保存済み intent の一度きりの復元。actor が初めて判明した時点ですぐ実行する必要があり、
    // 最初の refresh の後だけでは足りない: 初回 refresh が失敗すると actor は undefined のままで、
    // effect は再実行されないため、後で成功した refresh がこれを拾わなければならない。
    // 【補足】自動 recap の設定は利用者単位で localStorage（タブ間で共有・永続）に、
    // intent はタブ単位で sessionStorage に置いている。
    const restore = () => {
      if (restored || !alive() || !actor) return;
      restored = true;
      try {
        automatic = localStorage.getItem(preferenceKey()) === 'true';
      } catch {
        automatic = false;
      }
      for (const kind of ['btw', 'recap'] as const) {
        const intent = readIntent(key(kind));
        if (intent) {
          intents.set(kind, intent);
          void run(
            kind,
            'request' in intent ? intent.request.trigger !== 'automatic' : true,
          );
        }
      }
      update();
    };
    // 【補足】文脈と最新 50 件の一覧を読み直し、実行中のものは追跡を始める。同時実行は refreshBusy で防ぐ。
    const refresh = async () => {
      if (refreshBusy || !alive()) return;
      refreshBusy = true;
      try {
        if (!(await readContext())) return;
        restore();
        const page = await api.list(sessionId, {
          ...requestOptions,
          limit: 50,
        });
        if (!alive()) return;
        if (nextCursor === undefined) nextCursor = page.nextCursor;
        for (const query of page.items) {
          apply(query);
          void follow(query);
        }
      } catch (error) {
        revoke(error);
        // A reconnect reads persisted state again without creating another query.
        // （訳: 再接続時は保存済みの状態を読み直すだけで、新たなクエリは作らない。）
      } finally {
        refreshBusy = false;
      }
    };
    // 【補足】自動 recap の有効/無効を切り替えて localStorage に保存する。世代番号を進め、
    // 進行中の離席計測・候補・自動表示をすべてリセットする。
    const setAutomatic = (enabled: boolean) => {
      if (!actor) return;
      try {
        localStorage.setItem(preferenceKey(), enabled ? 'true' : 'false');
      } catch {
        update({ error: 'storage_unavailable' });
        return;
      }
      automatic = enabled;
      settingEpoch++;
      awayAt = undefined;
      candidate = undefined;
      autoTokens.clear();
      automaticDisplay.clear();
      update();
    };
    // 【補足】ユーザーが戻ってきた（タブ表示・ウィンドウフォーカス）ときの処理。一覧を更新し、
    // 自動設定が有効で 5 分以上離れていたなら自動 recap の候補を立てて試みる。
    // visibility / blur は離席開始時刻 awayAt を記録し、storage は他タブでの設定変更を同期する
    // （storage イベントは同じオリジンの別タブで localStorage が変わったときに発火する）。
    const returned = async () => {
      if (document.hidden) return;
      const began = awayAt;
      const returnEpoch = settingEpoch;
      awayAt = undefined;
      await refresh();
      if (
        alive() &&
        automatic &&
        returnEpoch === settingEpoch &&
        began !== undefined &&
        Date.now() - began >= AWAY_MILLIS &&
        context
      ) {
        candidate = {
          epoch: settingEpoch,
          boundary: context.mainInputBoundary,
        };
        void attemptAutomatic();
      }
    };
    const visibility = () => {
      if (document.hidden) {
        if (automatic && awayAt === undefined) awayAt = Date.now();
      } else void returned();
    };
    const blur = () => {
      if (automatic && awayAt === undefined) awayAt = Date.now();
    };
    const storage = (event: StorageEvent) => {
      if (actor && event.key === preferenceKey())
        setAutomatic(event.newValue === 'true');
    };
    // 【補足】外部公開する操作を controller に登録する。show は指定 kind のパネルを開いて
    // 既存クエリを明示表示扱いにし、mainInputAccepted はメイン会話に新しい入力が受理されたとき
    // （ManagedSessionsPage.tsx から呼ばれる）に自動 recap の候補と表示許可を破棄する。
    controller.current = {
      identity,
      create: async (request) => Boolean(await create(request)),
      refresh,
      setAutomatic,
      show: (kind) => {
        manualKind = kind;
        for (const query of queries.values())
          if (query.kind === kind) explicit.add(query.queryId);
        update({ open: kind, error: undefined });
        void refresh();
      },
      close: () => {
        manualKind = undefined;
        update({ open: undefined });
      },
      loadMore: async () => {
        if (!alive() || !nextCursor) return;
        try {
          const page = await api.list(sessionId, {
            ...requestOptions,
            cursor: nextCursor,
            limit: 50,
          });
          if (!alive()) return;
          nextCursor = page.nextCursor;
          for (const query of page.items) apply(query);
          update();
        } catch (error) {
          if (revoke(error)) return;
          if (alive())
            update({
              error: error instanceof Error ? error.message : String(error),
            });
        }
      },
      confirm: async (kind) => {
        await run(kind, true);
      },
      cancel: async (query) => {
        try {
          apply(await api.cancel(sessionId, query.queryId, requestOptions));
        } catch (error) {
          if (revoke(error)) return;
          if (alive())
            update({
              error: error instanceof Error ? error.message : String(error),
            });
        }
      },
      tick: () => {
        void attemptAutomatic();
      },
      mainInputAccepted: () => {
        candidate = undefined;
        autoTokens.clear();
        automaticDisplay.clear();
        update();
      },
    };
    // 【補足】初期化: 表示を空にし、初回読み込みと復元を行い、10 秒ごとの定期更新
    // （タブ非表示中は省略）とブラウザイベントのリスナーを登録する。クリーンアップで全て解除。
    setState({ identity, queries: [], pending: [], automatic: false });
    void (async () => {
      await refresh();
      restore();
    })();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 10_000);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', returned);
    window.addEventListener('storage', storage);
    return () => {
      abort.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', returned);
      window.removeEventListener('storage', storage);
    };
  }, [
    provider,
    clientId,
    sessionId,
    identity,
    epoch,
    options.btw,
    options.recap,
  ]);

  // 【補足】アイドル状態や操作可否が変わるたびに自動 recap を再試行する（条件が揃った瞬間に発火させる）。
  useEffect(
    () => controller.current?.tick(),
    [options.idle, options.interactive],
  );
  const visible: State =
    state.identity === identity
      ? state
      : {
          identity,
          queries: [],
          pending: [],
          automatic: false,
        };
  const available = (kind: ManagedSideQueryKind) =>
    Boolean(
      provider.sideQueries &&
        sessionId &&
        options[kind] &&
        visible.context?.generationAvailable,
    );
  // 【補足】controller が現在の identity のものであるときだけ操作を委譲する（古い effect の
  // controller を誤って呼ばないため）。
  const ownedController = () =>
    controller.current?.identity === identity ? controller.current : undefined;
  return {
    ...visible,
    available,
    show: (kind: ManagedSideQueryKind) => ownedController()?.show(kind),
    close: () => ownedController()?.close(),
    loadMore: () => ownedController()?.loadMore(),
    create: (request: ManagedSideQueryCreate) => {
      const owner = ownedController();
      return available(request.kind) && owner
        ? owner.create(request)
        : Promise.resolve(false);
    },
    confirm: (kind: ManagedSideQueryKind) => ownedController()?.confirm(kind),
    cancel: (query: ManagedSideQuery) => ownedController()?.cancel(query),
    setAutomatic: (enabled: boolean) =>
      ownedController()?.setAutomatic(enabled),
    mainInputAccepted: () => ownedController()?.mainInputAccepted(),
  };
}
