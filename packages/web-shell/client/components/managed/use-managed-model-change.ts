import { useEffect, useRef, useState } from 'react';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedModelSelection,
  ManagedSessionModels,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';
import { withActionTimeout } from '../../utils/action-timeout';

// 【補足】このファイルの役割: マネージドセッションで使う LLM モデルを切り替える React フック
// useManagedModelChange を提供する。選択可能なモデル一覧の取得（queryOptions）、切替要求の送信
// （submit）、失敗時のエラーコード保持、サーバー側の版番号（revision）による最新状態の判定を行う。
// 主な呼び出し元: ManagedSessionsPage.tsx（モデル選択 UI）。
// 選択状態の情報源は 3 つ（セッション概要 summary、モデル一覧 options、送信成功の応答）あり、
// revision が最も大きいものを「最新の選択」として採用するのが設計の中心。

// 【補足】2 つのモデル選択のうち revision が大きい方を返す（incoming が無ければ current）。
// revision はサーバーが変更ごとに増やす単調増加の版番号で、古い応答による巻き戻りを防ぐ。
function latestSelection(
  current: ManagedModelSelection | undefined,
  incoming: ManagedModelSelection | undefined,
): ManagedModelSelection | undefined {
  return incoming && (!current || incoming.revision > current.revision)
    ? incoming
    : current;
}

export function useManagedModelChange(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
  refreshSummary: (
    signal?: AbortSignal,
  ) => Promise<ManagedAgentSessionSummary | undefined>,
  interactive: boolean,
) {
  // 【補足】key は「プロバイダー + セッション」を表す識別子。state に key を持たせ、
  // セッション切替後に前セッションの状態を表示しないよう照合する（下の visible / optionView）。
  // 旧版ではこのキーで sessionStorage に記録していた（下の effect で掃除している）。
  const key = `qwen-managed-model:${provider.storageKey}:${sessionId ?? ''}`;
  const [state, setState] = useState<{
    key: string;
    busy: boolean;
    selection?: ManagedModelSelection;
    errorCode?: string;
  }>({ key, busy: false });
  const [optionsState, setOptionsState] = useState<{
    key: string;
    options?: ManagedSessionModels;
    loading: boolean;
    error: boolean;
  }>({ key, loading: false, error: false });
  // 【補足】optionsRevision を増やすとモデル一覧の取得 effect が再実行される（再読込トリガー）。
  // running: 送信中フラグ（ref なので再描画を待たず即座に二重送信を防げる）。
  // lifetime: セッション単位の AbortController。セッション切替で中断される。
  const [optionsRevision, setOptionsRevision] = useState(0);
  const running = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  // The revision the failed write expected. A later read proving the Session
  // moved past it proves the write landed (or was superseded), so the failure
  // alert must not keep claiming the change did not happen.
  //
  // 日本語
  // 失敗した書き込みが前提としていた revision。後の読み取りでセッションがそれより先の
  // revision に進んでいると分かれば、書き込みは実際には反映された（または別の変更で上書きされた）
  // ことになるので、「変更されなかった」という失敗表示を出し続けてはならない。
  const failedRevision = useRef<number | undefined>(undefined);
  // 【補足】ref に最新値を毎レンダーで書き込むパターン。非同期コールバック（submit 等）が
  // クロージャに古い値を閉じ込めず、常に最新の summary / refreshSummary を参照できる。
  // summary が別セッションのもの（切替直後）なら undefined 扱いにする。
  const summaryRef = useRef(summary);
  summaryRef.current = summary?.sessionId === sessionId ? summary : undefined;
  const refreshRef = useRef(refreshSummary);
  refreshRef.current = refreshSummary;
  const optionsRef = useRef<{
    key: string;
    value?: ManagedSessionModels;
  }>({ key });
  const visible = state.key === key ? state : { key, busy: false };
  const optionView =
    optionsState.key === key
      ? optionsState
      : { loading: false, error: false, options: undefined };
  const selectionRef = useRef<{
    key: string;
    value?: ManagedModelSelection;
  }>({ key });
  // 【補足】4 つの候補（前回確定した選択、送信成功で得た選択、summary の選択、options の選択）
  // から revision 最大のものを選ぶ。前回値を selectionRef に保持するのは、summary 等が
  // 一時的に古い値へ戻っても表示が巻き戻らないようにするため。
  const selection = latestSelection(
    latestSelection(
      selectionRef.current.key === key ? selectionRef.current.value : undefined,
      visible.selection,
    ),
    latestSelection(
      summaryRef.current?.modelSelection,
      optionView.options?.modelSelection,
    ),
  );
  selectionRef.current = { key, value: selection };
  const selectionRevision = selection?.revision ?? 0;
  // 【補足】サーバーがこのセッションでモデル変更を許可し、かつプロバイダーが API を持つ場合のみ対応。
  const supported =
    summaryRef.current?.capabilities.modelChange === true &&
    Boolean(provider.modelChange);

  // 【補足】失敗表示の自動解除: 失敗時に記録した revision より新しい選択が観測されたら、
  // 実は書き込みが届いていたと判断して errorCode を消す。
  useEffect(() => {
    const failed = failedRevision.current;
    if (visible.errorCode === undefined || failed === undefined) return;
    if (selectionRevision <= failed) return;
    failedRevision.current = undefined;
    setState((previous) => ({ ...previous, errorCode: undefined }));
  }, [selectionRevision, visible.errorCode]);

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    running.current = false;
    failedRevision.current = undefined;
    setState({ key, busy: false });
    // 旧版待确认记录不再阻塞模型设置；存储不可用也不影响正常切换。
    // （訳: 旧バージョンが残した「確認待ち」記録はもうモデル設定をブロックしない。
    // ストレージが使えなくても通常の切替には影響しない。）
    try {
      sessionStorage.removeItem(key);
    } catch {
      // 清理历史记录失败不改变服务端的模型设置。
      // （訳: 履歴記録の削除に失敗しても、サーバー側のモデル設定は変わらない。）
    }
    return () => abort.abort();
  }, [key, provider, clientId, sessionId]);

  // 【補足】選択可能なモデル一覧を取得する effect。対応済みかつ操作可能（interactive）な場合のみ
  // queryOptions を呼ぶ。一覧側の revision が summary より新しければ、summary も再取得して
  // 画面全体の整合を取る。依存配列に optionsRevision / summary の revision を含めているため、
  // 送信完了や他タブでの変更検知のたびに取り直される。
  useEffect(() => {
    const abort = new AbortController();
    if (optionsRef.current.key !== key) optionsRef.current = { key };
    setOptionsState((current) => ({
      key,
      options: current.key === key ? current.options : undefined,
      loading: supported && interactive,
      error: false,
    }));
    if (supported && interactive && sessionId && provider.modelChange) {
      void provider.modelChange
        .queryOptions(sessionId, { clientId, signal: abort.signal })
        .then((options) => {
          if (abort.signal.aborted) return;
          optionsRef.current = { key, value: options };
          setOptionsState({ key, options, loading: false, error: false });
          if (
            options.modelSelection.revision >
            (summaryRef.current?.modelSelection?.revision ?? 0)
          ) {
            void refreshRef.current(abort.signal).catch(() => undefined);
          }
        })
        .catch(() => {
          if (!abort.signal.aborted)
            setOptionsState((current) => ({
              ...current,
              loading: false,
              error: true,
            }));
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
    summary?.modelSelection?.revision,
  ]);

  // 【補足】モデル切替を送信する。戻り値: 成功で true、失敗で false、前提条件を満たさず
  // 何もしなかった場合やセッション切替で中断した場合は undefined。
  // 手順:
  // 1. ガード: 送信中・非対応・一覧に無いモデル・現在と同じモデルなら何もしない。
  // 2. expectedRevision（現在の revision）付きで送信し、withActionTimeout で時間制限をかける。
  // 3. 応答のセッション ID / モデル ID / revision を検証し、選択を即座に確定表示する。
  // 4. 失敗時は errorCode を記録し、failedRevision を覚えておく（後で自動解除の判定に使う）。
  // 5. finally で一覧と summary を再取得し、サーバーの最新状態に合わせる。
  async function submit(modelId: string) {
    const owner = lifetime.current;
    const api = provider.modelChange;
    const current = summaryRef.current;
    const options =
      optionsRef.current.key === key ? optionsRef.current.value : undefined;
    const selected =
      selectionRef.current.key === key ? selectionRef.current.value : undefined;
    if (
      !owner ||
      owner.signal.aborted ||
      running.current ||
      !interactive ||
      !api ||
      !current ||
      current.sessionId !== sessionId ||
      current.capabilities.modelChange !== true ||
      !options?.supported ||
      !options.models.some((model) => model.modelId === modelId) ||
      modelId === selected?.modelId
    )
      return;
    running.current = true;
    failedRevision.current = undefined;
    setState((previous) => ({
      ...previous,
      busy: true,
      errorCode: undefined,
    }));
    // 【補足】要求ごとの AbortController を作り、セッション単位の owner が中断されたら連動して
    // 中断する（親子のキャンセル連鎖）。idempotencyKey は再送時の二重適用を防ぐ冪等キー。
    const abort = new AbortController();
    const stop = () => abort.abort();
    owner.signal.addEventListener('abort', stop, { once: true });
    const expectedRevision = selected?.revision ?? 0;
    try {
      const result = await withActionTimeout(
        api.submit(
          current.sessionId,
          { modelId, expectedRevision },
          {
            clientId,
            signal: abort.signal,
            idempotencyKey: managedRequestId(),
          },
        ),
        'Model change timed out',
      );
      if (owner.signal.aborted) return;
      if (
        result.sessionId !== current.sessionId ||
        result.modelSelection.modelId !== modelId ||
        !Number.isSafeInteger(result.modelSelection.revision) ||
        result.modelSelection.revision <= expectedRevision
      )
        throw new Error('Model change identity mismatch');
      // 与 DAC 一样以有效成功回执结束切换，后续刷新不能把成功重新变成待确认。
      // （訳: DAC と同様に、有効な成功応答を受け取った時点で切替を完了とする。後続の再取得で
      // 成功を「確認待ち」に戻してはならない。）
      // 【推測】DAC は acp-bridge / CLI 側（デーモン経由のセッション制御）で使われる呼称で、
      // そちらのモデル切替と同じ振る舞いに揃えるという意味と思われる。
      const acknowledged = latestSelection(
        selectionRef.current.value,
        result.modelSelection,
      );
      selectionRef.current = { key, value: acknowledged };
      setState((previous) => ({
        ...previous,
        selection: acknowledged,
      }));
      return true;
    } catch (failure) {
      if (owner.signal.aborted) return;
      // A read that later reports a revision past this one retires the alert:
      // the write landed even though its response never arrived.
      // （訳: 後の読み取りがこれより先の revision を報告したら警告を取り下げる。
      // 応答が届かなかっただけで、書き込み自体は反映されていたということだから。）
      failedRevision.current = expectedRevision;
      setState((previous) => ({
        ...previous,
        errorCode:
          failure instanceof JavaManagedAgentHttpError
            ? failure.code
            : 'failed',
      }));
      return false;
    } finally {
      owner.signal.removeEventListener('abort', stop);
      abort.abort();
      if (!owner.signal.aborted) {
        running.current = false;
        setState((previous) => ({ ...previous, busy: false }));
        setOptionsRevision((value) => value + 1);
        void refreshRef.current(owner.signal).catch(() => undefined);
      }
    }
  }

  // 【補足】blocked は描画時点の送信中状態、isBlocked() は ref を読む即時判定（イベントハンドラ用）。
  return {
    ...visible,
    selection,
    options: optionView.options,
    optionsLoading: optionView.loading,
    optionsError: optionView.error,
    supported,
    blocked: visible.busy,
    submit,
    reloadOptions: () => setOptionsRevision((value) => value + 1),
    isBlocked: () => running.current,
  };
}
