import { useEffect, useRef, useState } from 'react';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedApprovalMode,
  ManagedAgentSessionSummary,
  ManagedSessionApproval,
} from './managed-agent-provider';
import { isManagedApprovalMode } from './managed-agent-provider';
import { managedPermissionRulesEqual } from './managed-agent-provider';
import type { ManagedPermissionRules } from './managed-agent-provider';
import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: Managed セッションの「承認モード（ツール実行をどこまで自動許可するか）」
// やプランモード、権限ルール（permission rules）の変更を行う React フック useManagedApprovalChange を提供する。
// 主な呼び出し元: ManagedSessionsPage.tsx（承認モード切り替え UI）。
// 設計のポイント:
// - 変更要求（intent）を送信前に sessionStorage に保存し、送信結果が不明（タイムアウト・リロード等）でも
//   同じ冪等キー（idempotencyKey）で「確認の続行（confirm）」ができるようにする
// - 楽観的並行性制御: expectedRevision（現在の承認リビジョン）を送り、サーバー側で競合を検出させる
// - 送信成功後もセッション概要とオプションを読み直し、変更が本当に反映されたかを確認してから完了とする

// 【補足】保存される変更要求（intent）の形。sessionStorage に JSON で保存される。
interface ApprovalIntent {
  sessionId: string;
  approvalMode: ManagedApprovalMode;
  expectedRevision: number;
  idempotencyKey: string;
  requestId: string;
  planMode?: boolean;
  permissionRules?: ManagedPermissionRules;
}

// 【補足】sessionStorage から保存済みの intent を読み、形式を実行時に検証する。
// 別セッションのもの・壊れたデータ・ストレージ使用不可の場合は undefined を返す。
// permissionRules は core パッケージの parseManagedPermissionRules で再検証（不正なら例外 → catch）。
function readIntent(
  key: string,
  sessionId: string | undefined,
): ApprovalIntent | undefined {
  try {
    const item: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!item || typeof item !== 'object') return undefined;
    const value = item as Record<string, unknown>;
    if (
      value['sessionId'] !== sessionId ||
      !isManagedApprovalMode(value['approvalMode']) ||
      typeof value['idempotencyKey'] !== 'string' ||
      !value['idempotencyKey'] ||
      typeof value['requestId'] !== 'string' ||
      !value['requestId'] ||
      !Number.isSafeInteger(value['expectedRevision']) ||
      Number(value['expectedRevision']) < 0 ||
      (value['planMode'] !== undefined &&
        typeof value['planMode'] !== 'boolean')
    )
      return undefined;
    return {
      ...(item as ApprovalIntent),
      ...(value['permissionRules'] === undefined
        ? {}
        : {
            permissionRules: parseManagedPermissionRules(
              value['permissionRules'],
            ),
          }),
    };
  } catch {
    return undefined;
  }
}

// 【補足】intent を保存（undefined なら削除）する。ストレージが使えなければ false を返す。
function persist(key: string, intent?: ApprovalIntent): boolean {
  try {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// 【補足】「確定的な失敗」を表すサーバーのエラーコード。これらはリトライしても結果が変わらないので、
// 保存済み intent を破棄してエラーを表示する。それ以外の失敗は結果不明（'unconfirmed'）として intent を残す。
const DEFINITIVE_ERRORS = new Set([
  'unsupported_approval_mode',
  'approval_selection_conflict',
  'turn_active',
  'session_context_busy',
  'session_operation_forbidden',
  'unsupported_feature',
  'invalid_permission_rules',
]);

// 【補足】引数:
// - provider: Managed API クライアント（provider.approvalChange が承認変更 API）
// - clientId: ブラウザ単位のクライアント ID
// - sessionId / summary: 対象セッションとその概要（現在の承認モード・リビジョン・フェーズ等）
// - refreshSummary: セッション概要を再取得する関数（変更の反映確認に使う）
// - interactive: 操作可能な画面か（読み取り専用表示なら false）
// 戻り値: pending（未確認の変更要求）、busy、errorCode、options（選択可能なモード等）、
// submit（変更開始）、confirm（未確認の変更の確認を再実行）、reloadOptions などを含むオブジェクト。
export function useManagedApprovalChange(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  refreshSummary: (
    signal?: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary | undefined>,
  interactive: boolean,
) {
  const key = `qwen-managed-approval:${provider.storageKey}:${sessionId ?? ''}`;
  const [state, setState] = useState<{
    key: string;
    pending?: ApprovalIntent;
    busy: boolean;
    errorCode?: string;
  }>({ key, pending: readIntent(key, sessionId), busy: false });
  const [optionsState, setOptionsState] = useState<{
    key: string;
    options?: ManagedSessionApproval;
    loading: boolean;
    error: boolean;
  }>({ key, loading: false, error: false });
  // 【補足】optionsRevision を +1 するとオプション読み込み用の useEffect が再実行される。
  const [optionsRevision, setOptionsRevision] = useState(0);
  // 【補足】以下の ref は非同期処理（run / submit）から最新値を参照するためのもの。
  // - running: 送信処理の多重実行防止フラグ
  // - lifetime: 現在のセッション（key）に紐づく AbortController。セッション切り替えやアンマウントで中断され、
  //   古い非同期処理が新しい状態を書き換えないようにする
  const pendingRef = useRef(state.pending);
  const running = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const summaryRef = useRef(summary);
  summaryRef.current = summary?.sessionId === sessionId ? summary : undefined;
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;
  const optionsRef = useRef<ManagedSessionApproval | undefined>(undefined);
  const supported =
    summaryRef.current?.capabilities.approvalModeChange === true &&
    Boolean(provider.approvalChange);

  // 【補足】key（＝プロバイダー + セッション）が変わるたびに lifetime を作り直し、保存済み intent を読み込む。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    running.current = false;
    const pending = readIntent(key, sessionId);
    pendingRef.current = pending;
    setState({ key, pending, busy: false });
    return () => abort.abort();
  }, [key, provider, clientId, sessionId]);

  // 【補足】選択可能な承認モード等のオプションを取得する。サーバー側のリビジョンが手元の概要より
  // 新しければ、概要も再取得して整合させる。
  useEffect(() => {
    const abort = new AbortController();
    optionsRef.current = undefined;
    setOptionsState({ key, loading: supported && interactive, error: false });
    if (supported && interactive && sessionId && provider.approvalChange) {
      void provider.approvalChange
        .queryOptions(sessionId, { clientId, signal: abort.signal })
        .then(async (options) => {
          if (abort.signal.aborted) return;
          optionsRef.current = options;
          setOptionsState({ key, options, loading: false, error: false });
          if (
            options.approvalRevision >
            (summaryRef.current?.approvalRevision ?? 0)
          ) {
            try {
              await refreshRef.current(abort.signal);
            } catch {
              /* The summary poll retries. （概要のポーリング側でリトライされるので、ここでは無視する） */
            }
          }
        })
        .catch(() => {
          if (!abort.signal.aborted)
            setOptionsState({ key, loading: false, error: true });
        });
    }
    return () => abort.abort();
  }, [
    key,
    provider,
    clientId,
    sessionId,
    supported,
    interactive,
    optionsRevision,
    summary?.approvalRevision,
  ]);

  // 【補足】intent を実際に送信し、反映を確認する。処理の流れ:
  // 1) 実行可能条件（未中断・非実行中・操作可能・同一セッション）を確認
  // 2) 30 秒のタイムアウトと lifetime の中断を連動させた AbortController を用意
  // 3) api.submit で送信（冪等キー・requestId は intent に保存済みのものを再利用）
  // 4) 応答の内容が intent と一致し、リビジョンが進んでいることを検証
  // 5) セッション概要を再取得し、承認モード・プランモードが反映されたか確認
  // 6) 権限ルールを変更した場合はオプションを再取得して反映を確認
  // 7) 成功なら intent を削除。確定的エラーなら intent を削除してエラー表示、それ以外は 'unconfirmed' で保持
  async function run(intent: ApprovalIntent) {
    const owner = lifetime.current;
    const api = provider.approvalChange;
    if (
      !owner ||
      owner.signal.aborted ||
      running.current ||
      !interactive ||
      !api ||
      intent.sessionId !== sessionId ||
      summaryRef.current?.sessionId !== sessionId
    )
      return;
    running.current = true;
    setState((current) => ({ ...current, busy: true, errorCode: undefined }));
    const abort = new AbortController();
    const stop = () => abort.abort();
    owner.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 30_000);
    let accepted = false;
    // 【補足】pending の更新を ref・sessionStorage・state に同時反映するヘルパー。
    // 保存に失敗したら errorCode を 'storage_unavailable' に置き換える。
    const update = (pending?: ApprovalIntent, errorCode?: string) => {
      if (owner.signal.aborted) return;
      pendingRef.current = pending;
      const saved = persist(key, pending);
      setState((current) => ({
        ...current,
        pending,
        errorCode: saved ? errorCode : 'storage_unavailable',
      }));
    };
    try {
      const result = await api.submit(
        intent.sessionId,
        {
          approvalMode: intent.approvalMode,
          expectedRevision: intent.expectedRevision,
          ...(intent.planMode === undefined
            ? {}
            : { planMode: intent.planMode }),
          ...(intent.permissionRules === undefined
            ? {}
            : { permissionRules: intent.permissionRules }),
        },
        {
          clientId,
          signal: abort.signal,
          idempotencyKey: intent.idempotencyKey,
          requestId: intent.requestId,
        },
      );
      accepted = true;
      if (owner.signal.aborted) return;
      if (
        result.sessionId !== intent.sessionId ||
        result.approvalMode !== intent.approvalMode ||
        (intent.planMode !== undefined &&
          result.planMode !== intent.planMode) ||
        (intent.permissionRules !== undefined &&
          !managedPermissionRulesEqual(
            result.permissionRules,
            intent.permissionRules,
          )) ||
        !Number.isSafeInteger(result.approvalRevision) ||
        result.approvalRevision <= intent.expectedRevision
      )
        throw new Error('Approval change identity mismatch');
      const latest = await refreshRef.current(abort.signal);
      if (owner.signal.aborted) return;
      const revision = latest?.approvalRevision ?? 0;
      if (
        latest?.sessionId !== intent.sessionId ||
        revision < result.approvalRevision ||
        (revision === result.approvalRevision &&
          (latest.approvalMode !== intent.approvalMode ||
            (intent.planMode !== undefined &&
              latest.planMode !== intent.planMode)))
      )
        throw new Error('Approval selection is not confirmed');
      if (
        intent.permissionRules !== undefined &&
        revision === result.approvalRevision
      ) {
        const confirmed = await api.queryOptions(intent.sessionId, {
          clientId,
          signal: abort.signal,
        });
        if (owner.signal.aborted) return;
        if (
          confirmed.approvalRevision < result.approvalRevision ||
          (confirmed.approvalRevision === result.approvalRevision &&
            !managedPermissionRulesEqual(
              confirmed.permissionRules,
              intent.permissionRules,
            ))
        )
          throw new Error('Permission rules are not confirmed');
      }
      update();
      setOptionsRevision((value) => value + 1);
      return true;
    } catch (failure) {
      if (owner.signal.aborted) return;
      // 【補足】サーバーが受理した後（accepted）の失敗は「反映確認の失敗」なので確定的エラーとはみなさない。
      // `instanceof` で HTTP エラークラスかを判定してから status / code を参照している（型の絞り込み）。
      const definitive =
        !accepted &&
        failure instanceof JavaManagedAgentHttpError &&
        [400, 403, 409].includes(failure.status) &&
        DEFINITIVE_ERRORS.has(failure.code);
      if (definitive) {
        update(undefined, failure.code);
        setOptionsRevision((value) => value + 1);
        try {
          await refreshRef.current(abort.signal);
        } catch {
          /* The summary poll retries. （概要のポーリング側でリトライされるので、ここでは無視する） */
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

  // 【補足】UI から呼ばれる変更開始関数。送信してよい条件をすべて確認したうえで intent を作成・保存し、run を呼ぶ。
  // 主な拒否条件: 処理中/未確認の変更がある、機能非対応、選択不可のモード、
  // 実行中ターンの最中（ライブ変更に非対応、またはプラン/権限ルール変更を含む場合）、
  // 手元のリビジョンがオプションと不一致（古い情報に基づく変更の防止）、現在と同じ内容。
  // intent の保存に失敗したら送信しない（結果不明時に確認を続行できなくなるため）。
  async function submit(
    approvalMode: ManagedApprovalMode,
    planMode?: boolean,
    permissionRules?: ManagedPermissionRules,
  ) {
    const current = summaryRef.current;
    const options = optionsRef.current;
    if (
      !lifetime.current ||
      lifetime.current.signal.aborted ||
      running.current ||
      pendingRef.current ||
      !interactive ||
      !current ||
      current.sessionId !== sessionId ||
      current.capabilities.approvalModeChange !== true ||
      !provider.approvalChange ||
      !options?.supported ||
      (permissionRules !== undefined &&
        options.permissionRulesSupported !== true) ||
      (planMode !== undefined && options.planModeSupported !== true) ||
      !options.availableApprovalModes.includes(approvalMode) ||
      (!['created', 'completed', 'failed', 'cancelled'].includes(
        current.phase,
      ) &&
        (permissionRules !== undefined ||
          planMode !== undefined ||
          options.liveSupported !== true ||
          current.phase === 'cancelling')) ||
      options.approvalRevision !== (current.approvalRevision ?? 0) ||
      (approvalMode === current.approvalMode &&
        (planMode === undefined || planMode === Boolean(current.planMode)) &&
        (permissionRules === undefined ||
          managedPermissionRulesEqual(
            permissionRules,
            options.permissionRules,
          )))
    )
      return;
    const intent: ApprovalIntent = {
      sessionId: current.sessionId,
      approvalMode,
      expectedRevision: options.approvalRevision,
      idempotencyKey: managedRequestId(),
      requestId: managedRequestId(),
      ...(planMode === undefined ? {} : { planMode }),
      ...(permissionRules === undefined
        ? {}
        : {
            permissionRules: parseManagedPermissionRules(permissionRules),
          }),
    };
    if (!persist(key, intent)) {
      setState((value) => ({ ...value, errorCode: 'storage_unavailable' }));
      return;
    }
    pendingRef.current = intent;
    setState((value) => ({ ...value, pending: intent }));
    return run(intent);
  }

  // 【補足】state の key が現在の key と異なる（セッション切り替え直後で useEffect がまだ走っていない）
  // 描画では、古いセッションの状態を見せないよう、その場で sessionStorage から読み直した値を使う。
  const visible =
    state.key === key
      ? state
      : { key, pending: readIntent(key, sessionId), busy: false };
  const optionView =
    optionsState.key === key
      ? optionsState
      : { key, loading: supported, error: false };
  return {
    ...visible,
    options: optionView.options,
    optionsLoading: optionView.loading,
    optionsError: optionView.error,
    supported,
    blocked: Boolean(visible.pending),
    submit,
    confirm: () =>
      pendingRef.current ? run(pendingRef.current) : Promise.resolve(undefined),
    reloadOptions: () => setOptionsRevision((value) => value + 1),
    isBlocked: () => Boolean(pendingRef.current) || running.current,
  };
}
