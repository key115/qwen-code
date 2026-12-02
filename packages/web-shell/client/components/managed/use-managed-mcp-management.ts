import { useEffect, useMemo, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedSessionMcp,
} from './managed-agent-provider';
import type {
  ManagedMcpManagementAction,
  ManagedMcpManagementSnapshot,
  ManagedMcpServerPin,
} from './managed-mcp-management-types';
import { managedRequestId } from './managed-session-storage';
import { isNonRetryableClientError } from './managed-request-error';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  restoreManagedMcpCommand,
  saveManagedMcpCommand,
  type ManagedMcpCommandAttempt,
  type ManagedMcpCommandTarget,
} from './managed-mcp-command-storage';

// 【補足】このファイルの役割: マネージドエージェント（Java 製 managed-agent-server）上の
// セッションに対し、MCP サーバーの有効化・無効化などの「MCP 管理コマンド」を送信し、
// その非同期オペレーションの進行を追跡する React フック useManagedMcpManagement を提供する。
// 主な呼び出し元: ManagedMcpManagerPage.tsx（MCP 管理画面）。
// 関連ファイル: managed-mcp-command-storage.ts（送信途中のコマンドを sessionStorage に保存し、
// リロード後に再開できるようにする）、managed-mcp-management-types.ts（スナップショット等の型）。
// 設計の要点: コマンドは requestId / idempotencyKey（冪等キー）付きで送り、応答が失われても
// 同じキーで再送・照会できるようにしている（「二重実行しない再試行」）。

// 【補足】プロバイダーごとに「送信済みだが完了未確認のコマンド（attempt）」を保持するキャッシュ。
// WeakMap（キーが GC されると自動で消えるマップ。Java の WeakHashMap に近い）を使うので、
// provider が不要になればエントリも解放される。内側の Map のキーは scope.key（後述）。
// モジュールスコープに置くことで、コンポーネントが再マウントされても attempt が失われない。
const attempts = new WeakMap<
  ManagedAgentProvider,
  Map<string, ManagedMcpCommandAttempt>
>();

// 【補足】画面に表示する状態（React の state）。scope は「どのセッション文脈で得た値か」を示す
// 識別子で、セッション切替後に古い値を表示しないための照合に使う。
// needsRetry は「完了未確認の操作があり、再試行（retry）ボタンを出すべき」状態を表す。
interface View {
  scope: object;
  snapshot?: ManagedMcpManagementSnapshot;
  catalog?: ManagedSessionMcp;
  error?: string;
  catalogError?: string;
  busy: boolean;
  needsRetry: boolean;
}

// 【補足】MCP 管理フック本体。
// 引数: provider = サーバー API の抽象、clientId = ブラウザタブ（クライアント）識別子、
// workspaceId / sessionId = 対象のワークスペースとセッション（未選択なら undefined）。
// 戻り値: snapshot（サーバー側の MCP 管理状態）、catalog（セッションで使える MCP サーバー一覧）、
// error / catalogError、busy、needsRetry / canResume と、操作関数 refresh / submit / retry。
export function useManagedMcpManagement(
  provider: ManagedAgentProvider,
  clientId: string,
  workspaceId: string | undefined,
  sessionId: string | undefined,
) {
  // 【補足】scope は「provider + clientId + workspaceId + sessionId」の組ごとに作り直される
  // ミュータブルなオブジェクト（useMemo でキャッシュ）。React の state ではなく普通の
  // オブジェクトなので、書き換えても再描画は起きない。非同期処理の途中でセッションが
  // 切り替わったかどうかを scope.active で判定し、古い応答を捨てるために使う。
  const scope = useMemo(() => {
    let pending = attempts.get(provider);
    if (!pending) {
      pending = new Map();
      attempts.set(provider, pending);
    }
    const key = JSON.stringify([
      provider.storageKey,
      clientId,
      workspaceId,
      sessionId,
    ]);
    // 【補足】プロバイダーが storageScope を持ち、ワークスペースとセッションが決まっている
    // 場合のみ、送信途中のコマンドを sessionStorage に永続化する（タプル型の保存先キー）。
    // 起動時に保存済み attempt があれば復元し、リロード前の操作を「再開待ち」として扱う。
    const storageTarget: ManagedMcpCommandTarget | undefined =
      provider.mcpManagement?.storageScope && workspaceId && sessionId
        ? [
            provider.storageKey,
            provider.mcpManagement.storageScope,
            clientId,
            workspaceId,
            sessionId,
          ]
        : undefined;
    if (storageTarget && !pending.has(key)) {
      const stored = restoreManagedMcpCommand(storageTarget);
      if (stored) pending.set(key, stored);
    }
    // 【補足】active: 現在マウント中の scope か / busy: 操作実行中か / runId: 実行ごとの連番
    // （古い実行の finally が新しい実行の busy を解除しないための照合用）/
    // requests: 中断（abort）できる実行中リクエスト一覧 / snapshot: 最後に受理したサーバー状態。
    // `undefined as T | undefined` は TypeScript の型注釈を付けるための書き方（値は undefined）。
    return {
      key,
      storageTarget,
      active: false,
      busy: false,
      runId: 0,
      requests: new Set<AbortController>(),
      attempts: pending,
      snapshot: undefined as ManagedMcpManagementSnapshot | undefined,
    };
  }, [provider, clientId, workspaceId, sessionId]);
  const [view, setView] = useState<View>({
    scope,
    busy: false,
    needsRetry: scope.attempts.has(scope.key),
  });

  // 【補足】scope に束縛された操作関数群を作る。内部ヘルパーの役割:
  // - rememberAttempt: 完了未確認のコマンドをメモリと sessionStorage に記録／削除する。
  // - update: scope が有効なときだけ View state を部分更新する（アンマウント後の setState を防ぐ）。
  // - request: AbortController 付きで API を呼び、途中でセッションが変わっていたら例外にする。
  // - accept: サーバーのスナップショットを検証して取り込み、完了した attempt を消す。
  // - loadCatalog: セッションで利用可能な MCP サーバー一覧を取得する。
  // - run: 同時に 1 つの操作だけを実行させる排他ラッパー（busy / error の表示も管理）。
  // - observeAttempt: コマンドを送信（または operationId で照会）し、結果を検証する。
  const actions = useMemo(() => {
    const api = provider.mcpManagement;
    const rememberAttempt = (attempt?: ManagedMcpCommandAttempt) => {
      if (attempt) scope.attempts.set(scope.key, attempt);
      else scope.attempts.delete(scope.key);
      if (scope.storageTarget)
        saveManagedMcpCommand(scope.storageTarget, attempt);
    };
    // 【補足】Partial<View> は View の全プロパティを省略可能にした型（部分更新用）。
    // 現在の state が別 scope のものなら、初期値から作り直してから patch を重ねる。
    const update = (patch: Partial<View>) => {
      if (!scope.active) return;
      setView((current) => ({
        ...(current.scope === scope
          ? current
          : { scope, busy: false, needsRetry: false }),
        ...patch,
      }));
    };
    const request = async <T>(
      read: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      if (!scope.active) throw new Error('MCP Session changed.');
      // 【補足】AbortController は fetch 等を途中キャンセルするための仕組み。scope の
      // クリーンアップ（useEffect の return）で一括 abort できるよう requests に登録する。
      // throwIfAborted() は中断済みなら AbortError を投げ、遅れて届いた応答を捨てる。
      const abort = new AbortController();
      scope.requests.add(abort);
      try {
        const result = await read(abort.signal);
        abort.signal.throwIfAborted();
        if (!scope.active) throw new Error('MCP Session changed.');
        return result;
      } finally {
        scope.requests.delete(abort);
      }
    };
    const accept = (
      response: ManagedMcpManagementSnapshot,
      operationResponse = false,
    ) => {
      // 【補足】operationResponse=true（submit / operation 照会の応答）では availableServers が
      // 空で返ることがあるため、直前のスナップショットのサーバー一覧を引き継いで表示を保つ。
      // その後、応答のセッション ID が現在のものと一致するかを検証する（取り違え防止）。
      const snapshot =
        operationResponse &&
        response.availableServers.length === 0 &&
        scope.snapshot
          ? { ...response, availableServers: scope.snapshot.availableServers }
          : response;
      if (snapshot.sessionId !== sessionId)
        throw new Error('MCP management Session identity mismatch.');
      scope.snapshot = snapshot;
      const operation = snapshot.operation;
      const attempt = scope.attempts.get(scope.key);
      // 【補足】記録中の attempt と同じオペレーションが settled（完了）か failed（失敗）に
      // なったら、もう再送不要なので attempt を消す。pending / recovery_required の間は
      // needsRetry=true のままにし、画面に再試行導線を残す。
      if (
        attempt?.operationId === operation?.operationId &&
        operation &&
        ['settled', 'failed'].includes(operation.state)
      )
        rememberAttempt();
      update({
        snapshot,
        needsRetry:
          scope.attempts.has(scope.key) ||
          operation?.state === 'pending' ||
          operation?.state === 'recovery_required',
      });
    };
    const loadCatalog = async () => {
      if (!sessionId || !provider.mcp) return;
      try {
        const catalog = await request((signal) =>
          provider.mcp!.list(sessionId, { clientId, signal }),
        );
        if (catalog.session_id !== sessionId)
          throw new Error('MCP catalog Session identity mismatch.');
        update({ catalog, catalogError: undefined });
      } catch (error) {
        // 【補足】中断（AbortError）はセッション切替等による意図的なキャンセルなのでエラー表示しない。
        if (!(error instanceof DOMException && error.name === 'AbortError'))
          update({ catalogError: extractErrorDetail(error) });
      }
    };
    const run = async (work: () => Promise<void>) => {
      if (!scope.active || scope.busy) return;
      scope.busy = true;
      const runId = ++scope.runId;
      update({ busy: true, error: undefined });
      try {
        await work();
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError'))
          update({ error: extractErrorDetail(error) });
      } finally {
        // 【補足】自分が最新の実行であるときだけ busy を解除する。クリーンアップで
        // scope.busy=false にされた後に新しい run が始まっていた場合の取り違えを防ぐ。
        if (runId === scope.runId) {
          scope.busy = false;
          update({ busy: false });
        }
      }
    };
    const observeAttempt = async (
      attempt: ManagedMcpCommandAttempt,
      resume = false,
    ) => {
      if (!api || !sessionId) return;
      // 【補足】処理の流れ:
      // 1. operationId 未取得なら元のコマンドを同じ requestId / idempotencyKey で送信する
      //    （サーバー側で冪等に扱われるので、再送しても二重実行にならない）。
      //    operationId 取得済みならオペレーションの状態を照会する。
      // 2. acceptAttempt で応答が自分のコマンド（action / serverId / revision+1 / operationId）
      //    と一致するか検証し、operationId を attempt に保存する。
      // 3. 再開（resume）時に照会結果がまだ pending / recovery_required なら、元コマンドを
      //    再送してサーバー側の処理を後押しする。
      // 4. 最後に MCP カタログを読み直す。
      // expectedRevision は楽観的排他制御（optimistic locking）のための版番号で、
      // 成功すると revision が 1 増える前提で照合している。
      try {
        const submitOriginal = (signal: AbortSignal) =>
          api.submit(sessionId, attempt.command, {
            clientId,
            signal,
            requestId: attempt.requestId,
            idempotencyKey: attempt.idempotencyKey,
          });
        const acceptAttempt = (snapshot: ManagedMcpManagementSnapshot) => {
          if (
            snapshot.sessionId !== sessionId ||
            !snapshot.operation ||
            snapshot.operation.action !== attempt.command.action ||
            snapshot.operation.serverId !== attempt.command.serverId ||
            snapshot.operation.revision !==
              attempt.command.expectedRevision + 1 ||
            (attempt.operationId &&
              snapshot.operation.operationId !== attempt.operationId)
          )
            throw new Error('MCP operation identity mismatch.');
          attempt.operationId = snapshot.operation.operationId;
          rememberAttempt(attempt);
          accept(snapshot, true);
        };
        const operationId = attempt.operationId;
        const snapshot = await request((signal) =>
          operationId
            ? api.operation(sessionId, operationId, { clientId, signal })
            : submitOriginal(signal),
        );
        acceptAttempt(snapshot);
        if (
          resume &&
          operationId &&
          (snapshot.operation?.state === 'pending' ||
            snapshot.operation?.state === 'recovery_required')
        )
          acceptAttempt(await request(submitOriginal));
        await loadCatalog();
      } catch (error) {
        // 【補足】初回送信で、まだ operationId も無いうちに「再試行しても無駄な 4xx」
        // （isNonRetryableClientError）が返った場合は、サーバーが受理していないと確定するので
        // attempt を破棄して再試行導線を消す。それ以外は attempt を残し後で retry できるようにする。
        if (
          scope.active &&
          !resume &&
          !attempt.operationId &&
          isNonRetryableClientError(error)
        ) {
          rememberAttempt();
          update({ needsRetry: false });
        }
        throw error;
      }
    };
    // 【補足】外部に公開する操作:
    // - refresh: MCP 管理スナップショットとカタログを再取得する。
    // - submit: 新しい管理コマンドを送信する。未完了の attempt や pending 操作がある間は
    //   何もしない（同時に 2 つの変更を走らせない）。送信前に attempt を保存しておくことで、
    //   応答前にタブが閉じても次回 retry で同じ冪等キーで再送できる。
    // - retry: 保存済み attempt があれば再開、無ければ現在のオペレーションを照会し直す。
    return {
      refresh: () =>
        run(async () => {
          if (!api || !sessionId || !workspaceId) return;
          accept(
            await request((signal) =>
              api.query(sessionId, { clientId, signal }),
            ),
          );
          await loadCatalog();
        }),
      submit: (
        action: ManagedMcpManagementAction,
        serverId: string,
        server?: ManagedMcpServerPin,
      ) =>
        run(async () => {
          const snapshot = scope.snapshot;
          if (
            !api ||
            !sessionId ||
            !workspaceId ||
            !snapshot?.supported ||
            scope.attempts.has(scope.key) ||
            snapshot.operation?.state === 'pending' ||
            snapshot.operation?.state === 'recovery_required'
          )
            return;
          const attempt: ManagedMcpCommandAttempt = {
            command: {
              action,
              serverId,
              expectedRevision: snapshot.revision,
              ...(server ? { server } : {}),
            },
            requestId: managedRequestId(),
            idempotencyKey: managedRequestId(),
          };
          rememberAttempt(attempt);
          update({ needsRetry: true });
          await observeAttempt(attempt);
        }),
      retry: () =>
        run(async () => {
          if (!api || !sessionId || !workspaceId) return;
          const attempt = scope.attempts.get(scope.key);
          if (attempt) await observeAttempt(attempt, true);
          else if (scope.snapshot?.operation) {
            const operationId = scope.snapshot.operation.operationId;
            const snapshot = await request((signal) =>
              api.operation(sessionId, operationId, { clientId, signal }),
            );
            if (snapshot.operation?.operationId !== operationId)
              throw new Error('MCP operation identity mismatch.');
            accept(snapshot, true);
            await loadCatalog();
          }
        }),
    };
  }, [provider, clientId, workspaceId, sessionId, scope]);

  // 【補足】マウント時（または scope 変更時）に scope を有効化して初回読み込みを行い、
  // クリーンアップで無効化と実行中リクエストの一括中断を行う。`void` は Promise を
  // 意図的に待たないことを示す（未処理 Promise の lint 警告を避ける慣用句）。
  useEffect(() => {
    scope.active = true;
    void actions.refresh();
    return () => {
      scope.active = false;
      scope.busy = false;
      for (const request of scope.requests) request.abort();
      scope.requests.clear();
    };
  }, [scope, actions]);

  // 【補足】view が現在の scope のものでなければ（セッション切替直後など）古い値を返さない。
  // canResume は sessionStorage から復元した未完了コマンドがあるかどうか。
  return {
    snapshot: view.scope === scope ? view.snapshot : undefined,
    catalog: view.scope === scope ? view.catalog : undefined,
    error: view.scope === scope ? view.error : undefined,
    catalogError: view.scope === scope ? view.catalogError : undefined,
    busy: view.scope === scope && view.busy,
    needsRetry:
      view.scope === scope ? view.needsRetry : scope.attempts.has(scope.key),
    canResume: scope.attempts.has(scope.key),
    ...actions,
  };
}
