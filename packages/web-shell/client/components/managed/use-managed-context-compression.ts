import { useEffect, useRef, useState } from 'react';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedContextCompressionOperation,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: Managed セッションの「コンテキスト圧縮（会話履歴を要約して
// コンテキストウィンドウのトークン使用量を減らす処理）」をサーバーに依頼し、完了までポーリングで
// 見届ける React フック useManagedContextCompression を提供する。
// 主な呼び出し元: ManagedSessionsPage.tsx（戻り値の controls をコンテキスト使用量 UI に渡す）。
// 設計のポイント（use-managed-approval-change.ts と同じパターン）:
// - 要求内容（intent）を sessionStorage に保存してから送信し、リロード後も同じ操作の追跡を再開できる
// - expectedCompactionRevision による楽観的並行性制御で、二重圧縮や古い状態からの圧縮を防ぐ
// - サーバーが受理したら operationId を保存し、以後は query でステータスをポーリングする
// - 他のタブ等で開始された圧縮（summary.contextCompressionOperationId）も検知して追跡する

// 【補足】保存される圧縮要求。送信前は expectedCompactionRevision + idempotencyKey、
// 受理後は operationId を持つ（どちらか一方があれば有効）。
interface CompressionIntent {
  sessionId: string;
  expectedCompactionRevision?: number;
  idempotencyKey?: string;
  operationId?: string;
}

// 【補足】sessionStorage から intent を読み、対象セッションのものか・必要な項目があるかを検証する。
function readIntent(
  key: string,
  sessionId?: string,
): CompressionIntent | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!value || typeof value !== 'object') return undefined;
    const item = value as Record<string, unknown>;
    const hasOperation =
      typeof item['operationId'] === 'string' && Boolean(item['operationId']);
    const hasRequest =
      typeof item['idempotencyKey'] === 'string' &&
      Boolean(item['idempotencyKey']) &&
      Number.isSafeInteger(item['expectedCompactionRevision']) &&
      Number(item['expectedCompactionRevision']) >= 0;
    if (item['sessionId'] !== sessionId || (!hasOperation && !hasRequest))
      return undefined;
    return value as CompressionIntent;
  } catch {
    return undefined;
  }
}

// 【補足】intent を保存（undefined なら削除）。ストレージが使えなければ false。
function persist(key: string, intent?: CompressionIntent): boolean {
  try {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// 【補足】中断可能な sleep。ms 経過、または signal が中断されたら resolve する（reject はしない）。
// ポーリング間隔の待機に使う。待機後に呼び出し側で throwIfAborted() して中断を検出する。
function pause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

// 【補足】引数:
// - provider / clientId / sessionId / summary: 対象セッションと API クライアント
// - refreshSummary: セッション概要の再取得（圧縮結果の反映確認に使う）
// - canStart: 現時点で圧縮を開始してよいか（ページ側の状態、例: ターン実行中でないか）を返す関数
// 戻り値: pending / busy / errorCode / result などの状態、controls（UI 用操作一式）、
// usageInvalidated（圧縮によりトークン使用量表示が古くなったか）、confirm（未確認操作の確認再開）。
export function useManagedContextCompression(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  refreshSummary: (
    signal?: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary | undefined>,
  canStart: () => boolean,
) {
  const key = `qwen-managed-compression:${provider.storageKey}:${sessionId ?? ''}`;
  const [state, setState] = useState<{
    key: string;
    pending?: CompressionIntent;
    busy: boolean;
    errorCode?: string;
    result?: ContextCompressionControls['result'];
    invalidatedRevision?: number;
  }>({ key, pending: readIntent(key, sessionId), busy: false });
  const pendingRef = useRef(state.pending);
  const running = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  // 【補足】settledOperation: 最後に完了を見届けた operationId。summary にまだ同じ ID が残っていても
  // 再追跡しないために使う。
  const settledOperation = useRef<string | undefined>(undefined);
  const summaryRef = useRef(summary);
  summaryRef.current = summary?.sessionId === sessionId ? summary : undefined;
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;
  const availableRef = useRef(canStart);
  availableRef.current = canStart;
  const available = canStart();
  const supported =
    Boolean(provider.contextCompression) &&
    summaryRef.current?.capabilities.contextCompression === true;

  // 【補足】圧縮操作の送信・追跡のメイン処理。処理の流れ:
  // 1) operationId があれば query（追跡再開）、無ければ submit（新規送信、冪等キー付き）
  // 2) ループ: 応答の同一性（種別・セッション・ID・リビジョン）を検証 → intent を更新保存
  //    - failed: エラーコードを表示して終了
  //    - completed: 結果（compressed / noop）とリビジョンの整合性を検証し、概要を再取得して
  //      compactionRevision が反映されていれば成功として終了
  //    - pending / running / recovery_blocked: 1 秒 → 2 秒 → 3 秒（上限）の間隔で再ポーリング
  // 3) 全体に 60 秒のタイムアウト。受理前の 4xx（401/404/408/429 を除く）は確定的失敗として intent を破棄、
  //    それ以外の失敗は 'unconfirmed' として intent を残し、後で confirm から再開できるようにする
  async function run(original: CompressionIntent) {
    const owner = lifetime.current;
    const api = provider.contextCompression;
    if (!owner || owner.signal.aborted || running.current || !api) return;
    let intent = original;
    let accepted = Boolean(intent.operationId);
    running.current = true;
    setState((current) => ({ ...current, busy: true, errorCode: undefined }));
    const abort = new AbortController();
    const stop = () => abort.abort();
    owner.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 60_000);
    const update = (pending?: CompressionIntent, errorCode?: string) => {
      if (owner.signal.aborted) return;
      pendingRef.current = pending;
      const saved = persist(key, pending);
      setState((current) => ({
        ...current,
        pending,
        errorCode: saved ? errorCode : 'storage_update_failed',
      }));
    };
    try {
      const options = { clientId, signal: abort.signal };
      let operation: ManagedContextCompressionOperation = intent.operationId
        ? await api.query(intent.sessionId, intent.operationId, options)
        : await api.submit(
            intent.sessionId,
            { expectedCompactionRevision: intent.expectedCompactionRevision! },
            { ...options, idempotencyKey: intent.idempotencyKey! },
          );
      accepted = true;
      let delay = 1_000;
      while (!owner.signal.aborted) {
        abort.signal.throwIfAborted();
        if (
          operation.type !== 'context_compression' ||
          operation.sessionId !== intent.sessionId ||
          !operation.operationId ||
          (intent.operationId &&
            operation.operationId !== intent.operationId) ||
          !Number.isSafeInteger(operation.expectedCompactionRevision) ||
          operation.expectedCompactionRevision < 0 ||
          (intent.expectedCompactionRevision !== undefined &&
            operation.expectedCompactionRevision !==
              intent.expectedCompactionRevision)
        )
          throw new Error('Context compression operation identity mismatch');
        intent = {
          ...intent,
          operationId: operation.operationId,
          expectedCompactionRevision: operation.expectedCompactionRevision,
        };
        update(
          intent,
          operation.status === 'recovery_blocked'
            ? 'recovery_blocked'
            : undefined,
        );
        if (operation.status === 'failed') {
          settledOperation.current = operation.operationId;
          update(undefined, operation.failureCode ?? 'unknown_failure');
          setState((current) => ({ ...current, result: { kind: 'failed' } }));
          try {
            await refreshRef.current(abort.signal);
          } catch {
            // The Session summary poll retries.
            // セッション概要のポーリング側でリトライされるので、ここでは無視する。
          }
          return;
        }
        if (operation.status === 'completed') {
          if (
            !['compressed', 'noop'].includes(operation.outcome ?? '') ||
            (operation.outcome === 'compressed' &&
              (!Number.isSafeInteger(operation.compactionRevision) ||
                operation.compactionRevision! <=
                  operation.expectedCompactionRevision)) ||
            (operation.outcome === 'noop' &&
              operation.compactionRevision != null &&
              operation.compactionRevision !==
                operation.expectedCompactionRevision)
          )
            throw new Error('Invalid context compression result');
          // 【補足】圧縮が行われたら、概要に反映されるまでの間「使用量表示は古い」とマークする。
          if (operation.outcome === 'compressed')
            setState((current) => ({
              ...current,
              invalidatedRevision: operation.compactionRevision!,
            }));
          const latest = await refreshRef.current(abort.signal);
          if (owner.signal.aborted) return;
          if (
            latest?.sessionId === intent.sessionId &&
            (latest.compactionRevision ?? 0) >=
              (operation.compactionRevision ??
                operation.expectedCompactionRevision)
          ) {
            settledOperation.current = operation.operationId;
            update();
            setState((current) => ({
              ...current,
              invalidatedRevision: undefined,
              result: {
                kind:
                  operation.outcome === 'compressed' ? 'compressed' : 'noop',
              },
            }));
            return;
          }
        } else if (
          !['pending', 'running', 'recovery_blocked'].includes(operation.status)
        )
          throw new Error('Unknown context compression operation status');
        await pause(abort.signal, delay);
        abort.signal.throwIfAborted();
        delay = Math.min(delay + 1_000, 3_000);
        operation = await api.query(
          intent.sessionId,
          intent.operationId!,
          options,
        );
      }
    } catch (failure) {
      if (owner.signal.aborted) return;
      const definitive =
        !accepted &&
        failure instanceof JavaManagedAgentHttpError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        ![401, 404, 408, 429].includes(failure.status);
      if (definitive) {
        update(undefined, failure.code);
        setState((current) => ({ ...current, result: { kind: 'failed' } }));
        try {
          await refreshRef.current(abort.signal);
        } catch {
          // The Session summary poll retries.
          // セッション概要のポーリング側でリトライされるので、ここでは無視する。
        }
      } else update(intent, 'unconfirmed');
    } finally {
      clearTimeout(timer);
      owner.signal.removeEventListener('abort', stop);
      abort.abort();
      if (!owner.signal.aborted) {
        running.current = false;
        setState((current) => ({ ...current, busy: false }));
      }
    }
  }

  // 【補足】key（プロバイダー + セッション）や clientId が変わったら lifetime を作り直し、
  // 保存済みで受理済み（operationId あり）の intent があれば追跡を再開する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    running.current = false;
    settledOperation.current = undefined;
    const pending = readIntent(key, sessionId);
    pendingRef.current = pending;
    setState({ key, pending, busy: false });
    if (pending?.operationId) void run(pending);
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- identity defines the operation lifetime
  }, [key, provider, clientId]);

  // 【補足】セッション概要が「進行中の圧縮操作」を報告していて、手元で追跡していなければ、
  // その操作の追跡を開始する（別タブや別クライアントが開始した圧縮にも追従するため）。
  useEffect(() => {
    const operationId = summaryRef.current?.contextCompressionOperationId;
    if (
      !operationId ||
      settledOperation.current === operationId ||
      pendingRef.current
    )
      return;
    const intent: CompressionIntent = { sessionId: sessionId!, operationId };
    pendingRef.current = intent;
    persist(key, intent);
    setState((current) => ({ ...current, pending: intent }));
    void run(intent);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- summary polling must not restart an existing query
  }, [key, provider, clientId, summary?.contextCompressionOperationId]);

  // 【補足】UI から呼ばれる圧縮開始関数。可否を確認し、現在の compactionRevision を期待値として
  // intent を作成・保存してから run を呼ぶ。保存できなければ送信しない（結果を追跡できなくなるため）。
  async function compress() {
    const current = summaryRef.current;
    if (
      !current ||
      current.sessionId !== sessionId ||
      current.capabilities.contextCompression !== true ||
      !provider.contextCompression ||
      !availableRef.current() ||
      isBlocked()
    )
      return;
    const intent: CompressionIntent = {
      sessionId: current.sessionId,
      expectedCompactionRevision: current.compactionRevision ?? 0,
      idempotencyKey: managedRequestId(),
    };
    if (!persist(key, intent)) {
      setState((value) => ({ ...value, errorCode: 'storage_unavailable' }));
      return;
    }
    pendingRef.current = intent;
    setState((value) => ({ ...value, pending: intent, result: undefined }));
    await run(intent);
  }

  // 【補足】未確認の intent がある、実行中、またはサーバー側で未完了の圧縮があれば「ブロック中」。
  function isBlocked() {
    const remote = summaryRef.current?.contextCompressionOperationId;
    return Boolean(
      pendingRef.current ||
        running.current ||
        (remote && remote !== settledOperation.current),
    );
  }

  const visible =
    state.key === key
      ? state
      : { key, pending: readIntent(key, sessionId), busy: false };
  const remote = summaryRef.current?.contextCompressionOperationId;
  const blocked = Boolean(
    visible.pending || (remote && remote !== settledOperation.current),
  );
  // 【補足】UI（hooks/useContextUsageControls の ContextCompressionControls）向けの操作一式。
  // 機能非対応かつブロック中でもなければ undefined にして、圧縮ボタン自体を表示させない。
  const controls: ContextCompressionControls | undefined =
    supported || blocked
      ? {
          canCompress: supported && available && !blocked && !visible.busy,
          compressing: blocked,
          result: visible.result,
          compress,
        }
      : undefined;
  return {
    ...visible,
    supported,
    blocked,
    controls,
    usageInvalidated: visible.invalidatedRevision !== undefined,
    isBlocked,
    confirm: async () => {
      if (pendingRef.current) await run(pendingRef.current);
    },
  };
}
