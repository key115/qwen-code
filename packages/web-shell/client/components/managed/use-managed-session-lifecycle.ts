import { useEffect, useMemo, useReducer, useRef } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedLifecycleAction,
  ManagedLifecycleKind,
} from './managed-agent-provider';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: マネージドセッションの「ライフサイクル操作」（close = 終了、
// archive = アーカイブ、delete = 削除、unarchive = アーカイブ解除、close_archive = 終了後に
// アーカイブする複合操作）を実行・追跡する React フック useManagedSessionLifecycle を提供する。
// サーバー側の操作は非同期オペレーション（operationId を返し、pending → running → completed/failed
// と進む）なので、送信後にポーリングで完了まで見届ける。操作意図（intent）は sessionStorage に
// 保存され、リロードや別タブ起点の操作も途中から追跡を再開できる。
// 主な呼び出し元: ManagedSessionsPage.tsx（セッション一覧の終了/アーカイブ/削除ボタン）。
// 表示文言は managed-lifecycle-messages.ts が担当する。

// 【補足】1 件のライフサイクル操作の意図（sessionStorage に保存する単位）。
// action: ユーザーが選んだ操作 / kind: 今サーバーに送っている段階の操作
// （close_archive では最初 kind='close'、完了後に kind='archive' へ進む）。
// idempotencyKey: 送信の冪等キー / archiveKey: close_archive の後半（archive）用の冪等キー /
// operationId: サーバーが受理したオペレーション ID / failed: 確定的に失敗したか。
interface LifecycleIntent {
  sessionId: string;
  workspaceId?: string;
  action: ManagedLifecycleAction;
  kind: ManagedLifecycleKind | 'unarchive';
  idempotencyKey?: string;
  archiveKey?: string;
  operationId?: string;
  failed?: boolean;
}
// 【補足】画面表示用の操作状態。status はサーバーのオペレーション状態（pending / running /
// recovery_blocked / failed）またはクライアント側の判定（submitting / unconfirmed = 結果未確認）。
// canConfirm は保存済み intent があり「再確認/再試行」ボタンを出せることを示す。
export interface ManagedLifecycleState {
  action: ManagedLifecycleAction;
  status: string;
  busy: boolean;
  canConfirm?: boolean;
  kind?: LifecycleIntent['kind'];
  code?: string;
}

const actions = ['close', 'archive', 'delete', 'unarchive', 'close_archive'];
// 【補足】sessionStorage から保存済み intent を読み、形式を 1 件ずつ検証して不正なものを捨てる。
// sessionStorage は改ざん・旧形式の残骸がありうる外部入力なので、unknown として受けて
// 型ガード的に確認してから LifecycleIntent として扱う（Java の instanceof チェック + キャストに近い）。
// 主な条件: sessionId がキーと一致 / action と kind の組が整合（close_archive なら kind は
// close か archive で archiveKey 必須）/ idempotencyKey か operationId の少なくとも一方がある。
// JSON が壊れているなど例外時は空とする。
function read(key: string): Record<string, LifecycleIntent> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(([id, raw]) => {
        if (!raw || typeof raw !== 'object') return false;
        const item = raw as Record<string, unknown>;
        return (
          item['sessionId'] === id &&
          actions.includes(String(item['action'])) &&
          ['close', 'archive', 'delete', 'unarchive'].includes(
            String(item['kind']),
          ) &&
          (item['action'] === item['kind'] ||
            (item['action'] === 'close_archive' &&
              ['close', 'archive'].includes(String(item['kind'])) &&
              typeof item['archiveKey'] === 'string')) &&
          ((typeof item['idempotencyKey'] === 'string' &&
            !!item['idempotencyKey']) ||
            (typeof item['operationId'] === 'string' &&
              !!item['operationId'])) &&
          (item['operationId'] === undefined ||
            typeof item['operationId'] === 'string') &&
          (item['failed'] === undefined ||
            typeof item['failed'] === 'boolean') &&
          (item['workspaceId'] === undefined ||
            typeof item['workspaceId'] === 'string')
        );
      }),
    ) as Record<string, LifecycleIntent>;
  } catch {
    return {};
  }
}
// 【補足】intent 一覧を sessionStorage に保存する（空ならキーを削除）。容量超過やプライベート
// モード等で保存できなければ false を返し、呼び出し側が storage_unavailable として扱う。
function save(key: string, intents: Record<string, LifecycleIntent>): boolean {
  try {
    if (Object.keys(intents).length)
      sessionStorage.setItem(key, JSON.stringify(intents));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
// 【補足】ms ミリ秒待つ Promise。ただし signal が中断されたら即座に resolve する
// （reject しないので、呼び出し側はループ先頭の throwIfAborted() で中断を検出する）。
function pause(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve) => {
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

export function useManagedSessionLifecycle(
  provider: ManagedAgentProvider,
  clientId: string,
  summaries: readonly ManagedAgentSessionSummary[],
  onChange: (
    sessionId: string,
    action?: ManagedLifecycleAction,
    workspaceId?: string,
  ) => void,
) {
  // 【補足】状態は scope（ミュータブルなオブジェクト）に直接書き込み、表示の更新は
  // render()（カウンタを増やすだけの useReducer）で強制再描画するという設計。
  // 複数セッションの操作が並行して進むため、React state ではなく scope にまとめている。
  // onChange は操作の進展・完了時に呼ばれ、呼び出し元がセッション一覧の再取得などを行う。
  const [, render] = useReducer((value: number) => value + 1, 0);
  // 【補足】scope の中身: key = sessionStorage のキー / intents = セッション ID → 操作意図 /
  // states = 表示用状態 / runs = 実行中ループの AbortController / settled = 完了を確認済みの
  // operationId（サーバー概要に残る古い操作を再追跡しないため）/ alive = マウント中か。
  const scope = useMemo(() => {
    const key = `qwen-managed-lifecycle:${JSON.stringify([provider.storageKey, clientId])}`;
    return {
      key,
      intents: read(key),
      states: {} as Record<string, ManagedLifecycleState>,
      runs: new Map<string, AbortController>(),
      settled: new Set<string>(),
      alive: false,
    };
  }, [provider, clientId]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const changed = useRef(onChange);
  changed.current = onChange;
  const current = () => scope.alive && currentScope.current === scope;
  const update = (id: string, state: ManagedLifecycleState) => {
    if (!current()) return;
    scope.states[id] = {
      ...state,
      canConfirm: Boolean(scope.intents[id]),
      kind: scope.intents[id]?.kind,
    };
    render();
  };

  // 【補足】1 セッション分のライフサイクル操作を完了まで駆動する。同じセッションで二重に
  // 走らないよう runs で排他する。ループの流れ:
  // 1. 毎回 30 秒のタイムアウト付きで、unarchive なら直接実行、それ以外は operationId があれば
  //    照会（query）、無ければ送信（submit）する。
  // 2. 応答の sessionId / type / operationId を検証し、operationId を intent に保存（persist）。
  // 3. failed なら失敗表示して終了。completed なら、close_archive の close 段階であれば
  //    kind を archive に切り替えて続行、それ以外はループを抜ける。
  // 4. pending / running / recovery_blocked なら状態表示を更新し、1 秒（recovery_blocked は 3 秒）
  //    待って再照会する。
  // 完了後は intent を削除し、onChange(id, action, workspaceId) で呼び出し元に通知する。
  async function run(original: LifecycleIntent) {
    const api = provider.lifecycle;
    const id = original.sessionId;
    if (!api || !current() || scope.runs.has(id)) return;
    const abort = new AbortController();
    scope.runs.set(id, abort);
    // 【補足】owns(): この実行がまだ有効か（scope が生きていて、runs の登録が自分のままか）。
    // accepted: サーバーが要求を受理済みか。受理後のエラーは「確定失敗」とは見なさない。
    const owns = () => current() && scope.runs.get(id) === abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let intent = original;
    let accepted = Boolean(intent.operationId);
    let stage = 'submitting';
    update(id, { action: intent.action, status: stage, busy: true });
    const persist = () => {
      scope.intents[id] = intent;
      if (!save(scope.key, scope.intents))
        throw new Error('storage_unavailable');
    };
    try {
      while (owns()) {
        abort.signal.throwIfAborted();
        clearTimeout(timer);
        timer = setTimeout(() => abort.abort(), 30_000);
        const options = { clientId, signal: abort.signal };
        if (intent.kind === 'unarchive') {
          if (!intent.idempotencyKey) throw new Error('Missing lifecycle key');
          const session = await api.unarchive(id, {
            ...options,
            idempotencyKey: intent.idempotencyKey,
          });
          if (!owns()) return;
          if (session.sessionId !== id)
            throw new Error('Unexpected restored Session identity');
          break;
        }
        const operation = intent.operationId
          ? await api.query(id, intent.operationId, options)
          : await api.submit(intent.kind, id, {
              ...options,
              idempotencyKey: intent.idempotencyKey!,
            });
        if (!owns()) return;
        if (
          operation.sessionId !== id ||
          operation.type !== intent.kind ||
          !operation.operationId ||
          (intent.operationId && operation.operationId !== intent.operationId)
        )
          throw new Error('Lifecycle operation identity mismatch');
        clearTimeout(timer);
        accepted = true;
        intent = { ...intent, operationId: operation.operationId };
        persist();
        stage = operation.status;
        if (stage === 'failed') {
          intent = { ...intent, failed: true };
          persist();
          update(id, {
            action: intent.action,
            status: stage,
            busy: false,
            code: operation.failureCode ?? undefined,
          });
          changed.current(id);
          return;
        }
        if (stage === 'completed') {
          scope.settled.add(operation.operationId);
          // 【補足】close_archive の前半（close）が完了したら、後半の archive を新しい
          // 冪等キー（archiveKey）で開始する。operationId を消して次周回で submit させる。
          if (intent.action === 'close_archive' && intent.kind === 'close') {
            changed.current(id);
            intent = {
              ...intent,
              kind: 'archive',
              idempotencyKey: intent.archiveKey,
              operationId: undefined,
            };
            accepted = false;
            persist();
            continue;
          }
          break;
        }
        if (!['pending', 'running', 'recovery_blocked'].includes(stage))
          throw new Error('Unknown lifecycle operation status');
        update(id, {
          action: intent.action,
          status: stage,
          busy: true,
          code: operation.failureCode ?? undefined,
        });
        await pause(abort.signal, stage === 'recovery_blocked' ? 3_000 : 1_000);
      }
      if (!owns()) return;
      abort.signal.throwIfAborted();
      delete scope.intents[id];
      delete scope.states[id];
      save(scope.key, scope.intents);
      render();
      changed.current(id, intent.action, intent.workspaceId);
    } catch (error) {
      if (!owns()) return;
      // 【補足】「確定的な失敗」の判定: サーバー未受理（accepted=false）かつ 4xx で、
      // 認証(401)/権限(403)/未検出(404)/タイムアウト(408)/レート制限(429) 以外の場合。
      // これらはやり直しても結果が変わらない拒否なので intent を破棄（または失敗として保存）する。
      // それ以外（ネットワーク断、5xx、タイムアウト等）は結果不明（unconfirmed）として intent を
      // 残し、ユーザーが confirm() で再確認できるようにする。
      const definitive =
        !accepted &&
        error instanceof JavaManagedAgentHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![401, 403, 404, 408, 429].includes(error.status);
      if (definitive) {
        // A failed archive after close still retains its composite intent.
        // （訳: close の後の archive が失敗した場合も、複合操作の intent は保持したままにする。）
        // 【補足】close は既に完了しているので、intent を消すと「close 済みだがアーカイブ未了」
        // の状態を追跡できなくなる。failed=true で残し、confirm() で archive からやり直せる。
        if (intent.action === 'close_archive' && intent.kind === 'archive') {
          intent = { ...intent, failed: true };
          scope.intents[id] = intent;
          save(scope.key, scope.intents);
        } else {
          delete scope.intents[id];
          save(scope.key, scope.intents);
        }
      }
      update(id, {
        action: intent.action,
        status: definitive
          ? 'failed'
          : stage === 'recovery_blocked'
            ? stage
            : 'unconfirmed',
        busy: false,
        code:
          error instanceof JavaManagedAgentHttpError
            ? error.code
            : error instanceof Error && error.message === 'storage_unavailable'
              ? error.message
              : undefined,
      });
      changed.current(id);
    } finally {
      clearTimeout(timer);
      abort.abort();
      if (scope.runs.get(id) === abort) scope.runs.delete(id);
    }
  }

  // 【補足】マウント時、sessionStorage から復元した intent を再開する。サーバー未受理のまま
  // 確定失敗したもの（failed かつ operationId なし）は失敗表示だけ行い、それ以外は run で追跡を
  // 再開する。アンマウント時は全ループを中断する。
  useEffect(() => {
    scope.alive = true;
    for (const intent of Object.values(scope.intents)) {
      if (intent.failed && !intent.operationId)
        update(intent.sessionId, {
          action: intent.action,
          status: 'failed',
          busy: false,
        });
      else void run(intent);
    }
    return () => {
      scope.alive = false;
      for (const abort of scope.runs.values()) abort.abort();
      scope.runs.clear();
    };
    // Each scope owns its requests; render-only callbacks use refs.
    // （訳: 各 scope が自分のリクエストを所有する。描画ごとに変わるコールバックは ref 経由で使う。）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  // 【補足】サーバーのセッション概要に進行中のライフサイクル操作（lifecycleOperation）が
  // 載っていて、このタブがまだ追跡していなければ、intent を作って追跡を開始する。
  // 別タブで始めた操作や、元のタブが閉じられた操作の完了を、このタブで見届けるための処理。
  useEffect(() => {
    if (!current() || !provider.lifecycle) return;
    for (const session of summaries) {
      const op = session.lifecycleOperation;
      if (
        !op ||
        op.status === 'completed' ||
        scope.settled.has(op.operationId) ||
        scope.intents[session.sessionId]
      )
        continue;
      if (!['close', 'archive', 'delete'].includes(op.type)) continue;
      const intent: LifecycleIntent = {
        sessionId: session.sessionId,
        workspaceId: session.workspace?.workspaceId,
        action: op.type,
        kind: op.type,
        operationId: op.operationId,
      };
      scope.intents[session.sessionId] = intent;
      save(scope.key, scope.intents);
      void run(intent);
    }
    // Observations recover requests whose original tab is no longer present.
    // （訳: 元のタブがもう存在しない要求も、概要の観測によって追跡を回復する。）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summaries, scope, provider]);

  // 【補足】公開 API:
  // - states: セッション ID ごとの表示状態。
  // - blocked(id): そのセッションに未完了の操作意図があるか（他の操作ボタンを無効化する判定）。
  // - start(session, action): 新しい操作を開始する。intent を先に保存してから送信するので、
  //   保存できない環境では送信せず storage_unavailable として失敗表示する。
  // - confirm(id): 結果未確認/失敗の操作を再確認・再試行する。失敗済みなら新しい冪等キーで
  //   やり直し、未確認なら同じ intent（同じキー/operationId）で照会し直す。
  return {
    states: scope.states,
    blocked: (id?: string) => Boolean(id && scope.intents[id]),
    start(session: ManagedAgentSessionSummary, action: ManagedLifecycleAction) {
      if (!current() || !provider.lifecycle || scope.intents[session.sessionId])
        return;
      const intent: LifecycleIntent = {
        sessionId: session.sessionId,
        workspaceId: session.workspace?.workspaceId,
        action,
        kind: action === 'close_archive' ? 'close' : action,
        idempotencyKey: managedRequestId(),
        ...(action === 'close_archive'
          ? { archiveKey: managedRequestId() }
          : {}),
      };
      scope.intents[session.sessionId] = intent;
      if (!save(scope.key, scope.intents)) {
        delete scope.intents[session.sessionId];
        update(session.sessionId, {
          action,
          status: 'failed',
          busy: false,
          code: 'storage_unavailable',
        });
        return;
      }
      void run(intent);
    },
    confirm(id: string) {
      const intent = scope.intents[id];
      if (!intent || scope.runs.has(id)) return;
      if (intent.failed) {
        const next = {
          ...intent,
          failed: false,
          idempotencyKey: managedRequestId(),
          operationId: undefined,
        };
        if (!save(scope.key, { ...scope.intents, [id]: next })) {
          update(id, {
            action: intent.action,
            status: 'failed',
            busy: false,
            code: 'storage_unavailable',
          });
          return;
        }
        scope.intents[id] = next;
        void run(next);
      } else void run(intent);
    },
  };
}
