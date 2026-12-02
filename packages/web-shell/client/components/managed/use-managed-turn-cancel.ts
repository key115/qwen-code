import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { managedRequestId } from './managed-session-storage';
import type {
  ManagedAgentOperationObserver,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドセッションで実行中のターン（エージェントの 1 回の応答処理）を
// キャンセルする React フック useManagedTurnCancel を提供する。キャンセルはサーバー側の非同期
// オペレーションなので、(1) 冪等キー付きで cancel を送って operationId を得て、(2) そのオペレーションを
// 5 秒間隔で照会し、完了/失敗/復旧待ち（recovery_blocked）まで見届ける。
// キャンセル意図は sessionStorage に保存され、リロード後も同じキーで再開できる。
// 主な呼び出し元: ManagedSessionsPage.tsx（停止ボタン）、use-managed-chat-controller.ts。

// 【補足】キャンセルの進行を呼び出し元に通知するオブザーバー。onAccepted（受理）/ onSettlement（決着）は
// 基底の ManagedAgentOperationObserver から継承し、ここでは onError を追加している。
export interface ManagedTurnCancelObserver
  extends ManagedAgentOperationObserver {
  readonly onError?: (error: unknown) => void;
}

// 【補足】保存するキャンセル意図。operationId はサーバーが受理した後に付く。
interface CancelIntent {
  sessionId: string;
  turnId: string;
  idempotencyKey: string;
  operationId?: string;
}

// 【補足】sessionStorage からキャンセル意図を読み、現在のセッションのもので形式が正しければ返す。
function load(key: string, sessionId?: string): CancelIntent | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!value || typeof value !== 'object') return;
    const intent = value as Record<string, unknown>;
    if (
      intent['sessionId'] === sessionId &&
      typeof intent['turnId'] === 'string' &&
      typeof intent['idempotencyKey'] === 'string' &&
      intent['idempotencyKey'] &&
      (intent['operationId'] === undefined ||
        (typeof intent['operationId'] === 'string' && intent['operationId']))
    )
      return value as CancelIntent;
  } catch {
    /* Unreadable intent never authorizes another cancellation. */
    // （訳: 読み取れない意図が、別のキャンセルを許可することは決してない。）
  }
}

function save(key: string, intent?: CancelIntent): boolean {
  try {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function useManagedTurnCancel(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  interactive: boolean,
  refreshSummary: () => Promise<ManagedAgentSessionSummary | undefined>,
  observer?: ManagedTurnCancelObserver,
) {
  // 【補足】状態は scope（ミュータブルなオブジェクト）に持ち、render() で再描画を強制する設計。
  // scope は provider / sessionId ごとに作り直され、保存済み意図を読み込む。
  // status: stopping（停止中）/ unconfirmed（結果未確認・再試行可能）/ failed（失敗）。
  const [, render] = useReducer((value: number) => value + 1, 0);
  const observerRef = useRef(observer);
  observerRef.current = observer;
  const scope = useMemo(() => {
    const key = `qwen-managed-turn-cancel:${JSON.stringify([provider.storageKey, sessionId])}`;
    return {
      key,
      intent: load(key, sessionId),
      abort: new AbortController(),
      running: false,
      status: undefined as 'stopping' | 'unconfirmed' | 'failed' | undefined,
      error: undefined as string | undefined,
    };
  }, [provider, sessionId]);
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;

  // 【補足】キャンセル処理を 1 段進める。手順:
  // 1. operationId が無ければ cancel を冪等キー付きで送り、受理されたら operationId を保存する。
  // 2. オペレーションを照会し、ID・セッション・種別が一致するか検証する。
  // 3. completed なら意図を削除して終了、failed / cancelled なら失敗表示して意図を削除、
  //    recovery_blocked なら結果未確認（unconfirmed）とする。pending 等ならそのまま（次の tick で再照会）。
  // 4. 概要を再取得して画面のターン状態を更新する。
  // 例外時は意図を残したまま unconfirmed とし、次の tick や retry で再開する。
  const run = useCallback(async () => {
    const abort = scope.abort;
    const original = scope.intent;
    if (!original || scope.running || abort.signal.aborted) return;
    scope.running = true;
    scope.status = 'stopping';
    scope.error = undefined;
    render();
    try {
      const options = { clientId, signal: abort.signal };
      if (!original.operationId) {
        const receipt = await provider.cancel(
          original.sessionId,
          original.turnId,
          {
            ...options,
            idempotencyKey: original.idempotencyKey,
          },
        );
        if (abort.signal.aborted) return;
        if (!receipt.operationId)
          throw new Error('Cancellation operation identity missing');
        observerRef.current?.onAccepted?.(receipt);
        scope.intent = {
          ...original,
          operationId: receipt.operationId,
        };
        if (!save(scope.key, scope.intent))
          throw new Error('Cancellation storage unavailable');
      }
      const intent = scope.intent!;
      const operation = await provider.queryCancelOperation(
        intent.sessionId,
        intent.operationId!,
        options,
      );
      if (abort.signal.aborted) return;
      if (
        operation.operationId !== intent.operationId ||
        operation.sessionId !== intent.sessionId ||
        operation.type !== 'cancel'
      )
        throw new Error('Cancellation identity mismatch');
      if (
        operation.status === 'completed' ||
        operation.status === 'failed' ||
        operation.status === 'cancelled' ||
        operation.status === 'recovery_blocked'
      ) {
        observerRef.current?.onSettlement?.(operation);
      }
      if (operation.status === 'completed') {
        scope.intent = undefined;
        scope.status = undefined;
        save(scope.key);
      } else if (
        operation.status === 'failed' ||
        operation.status === 'cancelled'
      ) {
        scope.status = 'failed';
        scope.error = operation.failureCode;
        scope.intent = undefined;
        save(scope.key);
      } else if (operation.status === 'recovery_blocked') {
        scope.status = 'unconfirmed';
      }
      await refreshRef.current();
    } catch (error) {
      if (!abort.signal.aborted) {
        observerRef.current?.onError?.(error);
      }
      if (!abort.signal.aborted && scope.intent) {
        scope.status = 'unconfirmed';
        scope.error = String(error);
      }
    } finally {
      scope.running = false;
      if (!abort.signal.aborted) render();
    }
  }, [provider, clientId, scope]);

  const hasPending = scope.intent !== undefined;
  // 【補足】scope ごとに AbortController を張り替え、アンマウントやセッション切替で通信を中断する。
  useEffect(() => {
    const abort = new AbortController();
    scope.abort = abort;
    return () => abort.abort();
  }, [scope]);
  // 【補足】未完了の意図がある間、5 秒ごと（とタブが表示に戻ったとき）に run() を呼んで進行を照会する。
  // タブ非表示中は照会しない。hasPending を依存配列に入れて、意図の有無が変わったら張り直す。
  useEffect(() => {
    if (!interactive || !scope.intent) return;
    const tick = () => {
      if (document.visibilityState !== 'hidden') void run();
    };
    tick();
    const timer = setInterval(tick, 5_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [interactive, run, scope, hasPending]);

  // 【補足】ユーザーの停止操作。実行中ターン（activeTurnId）があり、キャンセル可能なら新しい意図を
  // 作って先に保存し（保存できなければ送らない）、run() を呼ぶ。既に意図があればそれを再実行する。
  async function request() {
    const current = summaryRef.current;
    if (
      !current?.activeTurnId ||
      current.sessionId !== sessionId ||
      scope.abort.signal.aborted
    )
      return;
    if (!scope.intent) {
      if (!current.capabilities.canCancel) return;
      const intent = {
        sessionId: current.sessionId,
        turnId: current.activeTurnId,
        idempotencyKey: managedRequestId(),
      };
      if (!save(scope.key, intent)) {
        scope.status = 'failed';
        scope.error = 'Cancellation storage unavailable';
        render();
        return;
      }
      scope.intent = intent;
    }
    await run();
  }

  return {
    request,
    retry: run,
    status: scope.status,
    error: scope.error,
    busy: scope.running,
    pending: scope.intent !== undefined,
  };
}
