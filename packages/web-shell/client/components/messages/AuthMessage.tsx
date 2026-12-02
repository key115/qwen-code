// 【補足】このファイルの役割: Web Shell の「モデルプロバイダーの認証設定（/auth）」ウィザード UI。
// ユーザーがプロバイダー（OpenAI 互換・Anthropic・Gemini・各社クラウド・カスタム等）を選び、
// プロトコル / API 種別 / Base URL / API キー / モデル ID / 詳細設定を順に入力して daemon に登録する。
// - 呼び出し元: ../../App.tsx（showAuthDialog のとき <AuthMessage dialog ... /> としてダイアログ表示）
// - daemon との通信: useWorkspaceActions() の getAuthProviders()（選択肢カタログ取得）と
//   installAuthProvider()（設定の保存）。実体は ../../daemon/workspace/actions.ts。
// - Qwen サブスクリプション（契約プラン）を選んだ場合は ./QwenSubscriptionPanel.tsx の
//   QwenSubscriptionFlow に画面ごと切り替わる。
// 画面遷移（view）: groups（大分類）→ providers（プロバイダー）→ step（入力ステップ群）→ review（確認）→ 保存。
// キーボード（↑↓ / Enter）だけでも操作できるよう、フォーカス管理を自前で行っている。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useDaemonSessionOwnerGuard,
  useActions,
  useConnection,
  useWorkspaceActions,
  type DaemonAuthProviderBaseUrlOption,
  type DaemonAuthProviderCatalog,
  type DaemonAuthProviderDescriptor,
  type DaemonAuthProviderInstallRequest,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isDesktopShell, openExternalUrl } from '../../utils/externalOpen';
import { QwenSubscriptionFlow } from './QwenSubscriptionPanel';
import { DialogShell } from '../dialogs/DialogShell';
import { Checkbox } from '../ui/checkbox';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '../ui/field';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { isVoiceModelId } from '../../voice/voiceModels';
import { Switch } from '../ui/switch';
import styles from './AuthMessage.module.css';
import { QwenSubscriptionEntry } from './QwenSubscriptionEntry';

// 【補足】最初の画面下部に表示する利用規約・プライバシーポリシーのリンク先。
const TOS_PRIVACY_URL =
  'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/';

// 【補足】ウィザードの画面状態を表す文字列リテラルのユニオン型（Java の enum に近い）。
type AuthView = 'groups' | 'providers' | 'step' | 'review';
// 【補足】`X['groups'][number]` はインデックスアクセス型で、「groups 配列の要素の型」を取り出す。
// SDK 側の型定義から派生させることで、型を二重定義しない。
type AuthGroup = DaemonAuthProviderCatalog['groups'][number];
// Derived so the SDK union stays the single source of truth: a re-declared
// literal union here is what let the daemon emit a group id this file denied.
// SDK のユニオン型を唯一の正（single source of truth）に保つため派生させている。以前はここで
// リテラルのユニオンを再宣言していたため、daemon が送ってきたグループ ID をこのファイルが
// 受け付けない（型上許されない）という不整合が起きた。
type AuthGroupId = AuthGroup['id'];
// 【補足】ModelWireApi: OpenAI 互換プロトコルで使う API 形式。Chat Completions API か Responses API か。
// AuthStep: プロバイダーごとに daemon が指定する入力ステップの種類（provider.steps に並ぶ）。
// protocol=プロトコル選択、wireApi=API 形式、baseUrl=接続先、apiKey=API キー、models=モデル ID、
// advancedConfig=用途・思考モード・マルチモーダル・トークン上限などの詳細設定。
type ModelWireApi = 'chat-completions' | 'responses';
type AuthStep =
  | 'protocol'
  | 'wireApi'
  | 'baseUrl'
  | 'apiKey'
  | 'models'
  | 'advancedConfig';

// 【補足】props の意味:
// - dialog: DialogShell（モーダル）で包んで表示するか
// - standalone: プロジェクト（ワークスペース）に属さない単独セッション向けか（デスクトップ版）
// - allowAdd: プロバイダー追加を許可するか（管理ポリシーで禁止されることがある）
// - onMessage: 結果やエラーを会話ログへ status / error メッセージとして流すコールバック
// - onModelActivated: サブスクリプション有効化後に選ぶべきモデル ID を親へ通知
// - onChatProviderConfigured: 用途 chat のプロバイダー設定が成功したとき
// - getWorkspaceCwd: 現在の入力欄が対象とするワークスペースのパスを返す
// - activateSessionSubscriptionModel: 既存セッションのモデルをサブスクリプションのモデルへ切り替える
// - onClose: ウィザードを閉じる
interface AuthMessageProps {
  dialog?: boolean;
  standalone?: boolean;
  allowAdd?: boolean;
  onMessage: (text: string, type?: 'status' | 'error') => void;
  onModelActivated?: (modelId: string) => void;
  onChatProviderConfigured?: () => void;
  getWorkspaceCwd?: () => string | undefined;
  activateSessionSubscriptionModel: (
    workspaceCwd: string | undefined,
    sessionId: string,
    modelId: string,
  ) => Promise<void>;
  onClose: () => void;
}

// 【補足】選択肢ボタン 1 つ分。T は value に入る文字列リテラル型（ジェネリクス）。
interface Option<T extends string> {
  value: T;
  label: string;
  description?: string;
}

// 【補足】プロトコル選択ステップの全選択肢。実際に表示するのは、プロバイダーが許可する
// protocolOptions に含まれるものだけ（下の protocolOptions の useMemo で絞り込む）。
function getProtocolOptions(
  t: (key: string, vars?: Record<string, string | number>) => string,
): Array<Option<string>> {
  return [
    {
      value: 'openai',
      label: t('auth.protocol.openai'),
      description: t('auth.protocol.openaiDesc'),
    },
    {
      value: 'anthropic',
      label: t('auth.protocol.anthropic'),
      description: t('auth.protocol.anthropicDesc'),
    },
    {
      value: 'gemini',
      label: t('auth.protocol.gemini'),
      description: t('auth.protocol.geminiDesc'),
    },
  ];
}

// 【補足】プロバイダーが Base URL を指定していない場合の既定の接続先を、プロトコルと API 形式から決める。
function defaultBaseUrl(protocol: string, wireApi?: ModelWireApi): string {
  if (protocol === 'anthropic') return 'https://api.anthropic.com/v1';
  if (protocol === 'gemini') return 'https://generativelanguage.googleapis.com';
  // The Responses wire dials the /v1-less default endpoint (the pipeline
  // appends /v1/responses itself); the Chat Completions wire keeps /v1.
  // Responses API 形式では /v1 を含まない既定エンドポイントへ接続する（/v1/responses は
  // パイプライン側が自分で付け足すため）。Chat Completions 形式は /v1 付きのままにする。
  if (protocol === 'openai-responses' || wireApi === 'responses') {
    return 'https://api.openai.com';
  }
  return 'https://api.openai.com/v1';
}

// 【補足】プロバイダーが推奨するモデル ID 一覧をカンマ区切り文字列にする（入力欄の初期値・プレースホルダー用）。
// NonNullable<T> は T から null / undefined を除いた型。
function modelIds(provider: DaemonAuthProviderDescriptor | null): string {
  return (
    provider?.models
      ?.map(
        (model: NonNullable<DaemonAuthProviderDescriptor['models']>[number]) =>
          model.id,
      )
      .join(', ') ?? ''
  );
}

// 【補足】上部のステップ表示（ピル）に出す各ステップの見出し。Base URL の見出しはプロバイダー側で
// 上書きできる（uiLabels.baseUrlStepTitle。例: packages/core の alibaba-coding-plan プリセットは 'Region'）。
function titleForStep(
  step: AuthStep,
  provider: DaemonAuthProviderDescriptor,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (step === 'protocol') return t('auth.step.protocol');
  if (step === 'wireApi') return t('auth.step.api');
  if (step === 'baseUrl') {
    return provider.uiLabels?.baseUrlStepTitle ?? t('auth.step.baseUrl');
  }
  if (step === 'apiKey') return t('auth.step.apiKey');
  if (step === 'models') return t('auth.step.models');
  return t('auth.step.advanced');
}

// 【補足】コンテキスト長・最大出力トークン入力の検証。空欄は「自動」なので有効、
// 入力があれば 1〜10,000,000 の整数でなければ無効（true を返す）。10_000_000 の _ は数値区切り。
function invalidTokenLimit(value: string): boolean {
  return (
    value.trim() !== '' &&
    (!/^\d+$/.test(value.trim()) ||
      Number(value) < 1 ||
      Number(value) > 10_000_000)
  );
}

// 【補足】カンマ区切りのモデル ID 入力を、前後空白除去・空要素除去・重複除去（Set）した配列にする。
function normalizeModelIds(value: string): string[] {
  return [
    ...new Set(
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  ];
}

// 【補足】ウィザード本体。主な状態:
// - catalog: daemon から取得したグループ・プロバイダーの定義一覧
// - view / groupIndex / providerIndex / stepIndex / optionIndex: 現在の画面と各リストの選択位置
// - provider 以降の useState 群: 入力中のフォーム値（プロトコル、Base URL、API キー、モデル、詳細設定）
// - subscriptionTarget: Qwen サブスクリプションの手続き画面を開いている間だけ値が入る
// 分割代入の既定値（allowAdd = true など）は、props 省略時の値（Java のオーバーロードの代わり）。
export function AuthMessage({
  onMessage,
  onModelActivated,
  onChatProviderConfigured,
  getWorkspaceCwd,
  activateSessionSubscriptionModel,
  onClose,
  allowAdd = true,
  dialog = false,
  standalone = false,
}: AuthMessageProps) {
  // 【補足】「最新値を ref に写す」パターン。useCallback 内の非同期処理が、依存配列に入れずとも
  // 常に最新の allowAdd / connection を読めるようにする（毎レンダーで上書き）。
  const allowAddRef = useRef(allowAdd);
  allowAddRef.current = allowAdd;
  const { t } = useI18n();
  const fieldId = useId();
  const openExternalLink = useExternalLinkOpener();
  const workspaceActions = useWorkspaceActions();
  const sessionActions = useActions();
  const connection = useConnection();
  const sessionOwnerGuard = useDaemonSessionOwnerGuard();
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  // 【補足】セッション所有者ガード: capture() で「今の接続先（セッション/ワークスペース）」のスナップショットを
  // 取り、後で isCurrent() が false なら接続先が切り替わったと判断する。非同期処理の完了時に、
  // 別セッションへ移った後の古い結果を画面へ反映しないための仕組み
  // （../../daemon/session/DaemonSessionProvider.tsx の useDaemonSessionOwnerGuard）。
  // 切り替わりを検知したらレンダー中にスナップショットを取り直し、ownerChanged を下の useEffect で使う。
  // saveOperationRef: 保存操作の世代番号。新しい保存や所有者変更で番号を進め、古い保存の結果を無視する。
  const ownerRef = useRef(sessionOwnerGuard.capture());
  const ownerChanged = !ownerRef.current.isCurrent();
  if (ownerChanged) ownerRef.current = sessionOwnerGuard.capture();
  const saveOperationRef = useRef(0);
  const [catalog, setCatalog] = useState<DaemonAuthProviderCatalog>();
  const [subscriptionTarget, setSubscriptionTarget] = useState<{
    workspaceCwd: string | undefined;
    sessionId: string | undefined;
    sessionWorkspaceCwd: string | undefined;
    standalone: boolean;
  }>();
  // 【補足】サブスクリプション有効化の対象（どのワークスペース・どのセッションに適用するか）を算出する。
  // - standalone なら workspaceCwd は無し。そうでなければ getWorkspaceCwd()（無ければ接続中の cwd）。
  // - sessionId は「現在接続中のセッションが対象と一致する場合」だけ採用する
  //   （standalone 同士、またはワークスペースが同じとき）。違えば undefined で、新規/モデル選択のみになる。
  const getSubscriptionContext = useCallback(() => {
    const current = connectionRef.current;
    const workspaceCwd = standalone
      ? undefined
      : getWorkspaceCwd
        ? getWorkspaceCwd()
        : current.workspaceCwd;
    const sessionId =
      (standalone && current.sessionContext?.kind === 'standalone') ||
      (!standalone && workspaceCwd === current.workspaceCwd)
        ? current.sessionId
        : undefined;
    return {
      workspaceCwd,
      sessionId,
      sessionWorkspaceCwd: sessionId ? current.workspaceCwd : undefined,
      standalone,
    };
  }, [getWorkspaceCwd, standalone]);
  const {
    workspaceCwd: subscriptionWorkspace,
    sessionId: subscriptionSession,
    sessionWorkspaceCwd: subscriptionSessionWorkspace,
  } = getSubscriptionContext();
  // 【補足】サブスクリプション画面を開いた後に対象（ワークスペース/セッション）が変わったら、
  // 誤った対象へ適用しないよう画面を閉じる（subscriptionTarget を undefined に戻す）。
  const subscriptionTargetChanged =
    subscriptionTarget !== undefined &&
    (subscriptionTarget.workspaceCwd !== subscriptionWorkspace ||
      subscriptionTarget.sessionId !== subscriptionSession ||
      subscriptionTarget.sessionWorkspaceCwd !== subscriptionSessionWorkspace ||
      subscriptionTarget.standalone !== standalone);
  useEffect(() => {
    if (subscriptionTargetChanged) setSubscriptionTarget(undefined);
  }, [subscriptionTargetChanged]);
  const startSubscription = useCallback(() => {
    setSubscriptionTarget(getSubscriptionContext());
  }, [getSubscriptionContext]);
  // 【補足】daemon にサブスクリプション機能が有効か問い合わせ、有効なら最初の画面に入口を出す。
  // AbortController でアンマウント・再実行時に通信を中断し、所有者が変わっていたら結果を捨てる。
  // 失敗は無視（入口を出さないだけ）。ownerChanged を依存配列に入れ、接続先が変わったら再取得する。
  const [subscriptionEnabled, setSubscriptionEnabled] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const owner = sessionOwnerGuard.capture();
    setSubscriptionEnabled(false);
    void workspaceActions
      .getSubscriptionConfig({ signal: abort.signal })
      .then((config) => {
        if (!abort.signal.aborted && owner.isCurrent())
          setSubscriptionEnabled(config.enabled);
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [workspaceActions, sessionOwnerGuard, ownerChanged]);
  const [view, setView] = useState<AuthView>('groups');
  const [groupIndex, setGroupIndex] = useState(0);
  const [providerIndex, setProviderIndex] = useState(0);
  const [setupBackView, setSetupBackView] = useState<AuthView>('providers');
  const [stepIndex, setStepIndex] = useState(0);
  const [groupId, setGroupId] = useState<AuthGroupId>('qwencloud');
  const [provider, setProvider] = useState<DaemonAuthProviderDescriptor | null>(
    null,
  );
  const [protocol, setProtocol] = useState('openai');
  const [wireApi, setWireApi] = useState<ModelWireApi>('chat-completions');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState('');
  const [thinking, setThinking] = useState(false);
  const [modality, setModality] = useState(false);
  const [modalityImage, setModalityImage] = useState(true);
  const [modalityVideo, setModalityVideo] = useState(true);
  const [modalityAudio, setModalityAudio] = useState(false);
  const [modalityPdf, setModalityPdf] = useState(false);
  const [purpose, setPurpose] = useState<'chat' | 'image' | 'voice'>('chat');
  const [contextWindow, setContextWindow] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // 【補足】初回表示時にプロバイダーカタログ（グループ・プロバイダー・各ステップ定義）を daemon から取得する。
  useEffect(() => {
    workspaceActions
      .getAuthProviders()
      .then((next) => {
        setCatalog(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
  }, [workspaceActions]);

  // 【補足】groupOffset: サブスクリプション入口を先頭に出す場合、groupIndex の 0 番がその入口に
  // なるため、グループ一覧のインデックスは 1 ずれる。そのずれ量。
  // providers: 選択中グループに属するプロバイダー ID をカタログの実体に引き当てたもの。
  // `(item): item is X => !!item` はユーザー定義型ガードで、filter 後の配列型から undefined を除く。
  const groups = useMemo(() => catalog?.groups ?? [], [catalog]);
  const hasSubscriptionEntry = allowAdd && subscriptionEnabled;
  const groupOffset = hasSubscriptionEntry ? 1 : 0;
  const providers = useMemo(() => {
    const ids =
      groups.find((group: AuthGroup) => group.id === groupId)?.providerIds ??
      [];
    return ids
      .map((id: string) =>
        catalog?.providers.find(
          (item: DaemonAuthProviderDescriptor) => item.id === id,
        ),
      )
      .filter(
        (
          item: DaemonAuthProviderDescriptor | undefined,
        ): item is DaemonAuthProviderDescriptor => !!item,
      );
  }, [catalog, groupId, groups]);

  // 【補足】steps: 実際に辿る入力ステップ。API 形式（wireApi）の選択は OpenAI 互換プロトコルのときだけ意味があるので、
  // それ以外のプロトコルでは除外する。
  // protocolOptions: プロバイダーが許可するプロトコルのみ（未指定なら provider.protocol の 1 つ）。
  // isInputStep: テキスト入力のステップか（Base URL が選択肢配列で与えられている場合は選択式）。
  // shouldReview: 最後に確認画面を挟むかどうか（詳細設定を見せるプロバイダーのみ）。
  const steps = useMemo(
    () =>
      (provider?.steps ?? []).filter(
        (step) => step !== 'wireApi' || protocol === 'openai',
      ),
    [provider?.steps, protocol],
  );
  const protocolOptions = useMemo(
    () =>
      getProtocolOptions(t).filter((option) =>
        (provider?.protocolOptions ?? [provider?.protocol]).includes(
          option.value,
        ),
      ),
    [provider, t],
  );
  const apiOptions: Array<Option<ModelWireApi>> = [
    { value: 'chat-completions', label: t('auth.api.chatCompletions') },
    { value: 'responses', label: t('auth.api.responses') },
  ];
  const currentStep = steps[stepIndex] as AuthStep | undefined;
  const shouldReview = provider?.showAdvancedConfig === true;
  const isInputStep =
    currentStep === 'apiKey' ||
    currentStep === 'models' ||
    (currentStep === 'baseUrl' && !Array.isArray(provider?.baseUrl));

  const [optionIndex, setOptionIndex] = useState(0);

  // 【補足】画面やステップが変わるたびに、現在の選択位置の選択肢ボタンへフォーカスを移す
  // （キーボード操作の起点を保つため）。選択肢ボタンは data-web-shell-auth-option 属性で探す。
  useEffect(() => {
    const index =
      view === 'groups'
        ? groupIndex
        : view === 'providers'
          ? providerIndex
          : optionIndex;
    bodyRef.current
      ?.querySelectorAll<HTMLButtonElement>('[data-web-shell-auth-option]')
      [index]?.focus({ preventScroll: true });
  }, [
    view,
    groupIndex,
    providerIndex,
    optionIndex,
    currentStep,
    loading,
    hasSubscriptionEntry,
    subscriptionTarget,
  ]);

  // 【補足】API 形式ステップに入ったら、現在の wireApi に対応する選択肢を選択状態にする。
  useEffect(() => {
    if (currentStep === 'wireApi') {
      setOptionIndex(wireApi === 'responses' ? 1 : 0);
    }
  }, [wireApi, currentStep]);

  // 【補足】接続先が変わったら進行中の保存を無効化（世代番号を進める）し、保存中表示とエラーを消す。
  useEffect(() => {
    if (!ownerChanged) return;
    saveOperationRef.current += 1;
    setSaving(false);
    setError(null);
  }, [ownerChanged]);

  // 【補足】プロバイダーを選んだときにフォームを初期化して入力ステップへ進む。
  // - 'openai-responses' プロトコルは UI 上「openai + Responses 形式」として扱う。
  // - Base URL: 文字列ならそれ、選択肢配列なら先頭、未指定ならプロトコルからの既定値。
  // - ステップが 1 つも無いプロバイダーは直接確認画面へ。
  // backView は「戻る」で戻る画面（カスタムはグループ画面から直接来るので 'groups'）。
  const startProvider = useCallback(
    (
      nextProvider: DaemonAuthProviderDescriptor,
      backView: AuthView = 'providers',
    ) => {
      setProvider(nextProvider);
      setSetupBackView(backView);
      const nextProtocol =
        nextProvider.protocolOptions?.[0] ?? nextProvider.protocol;
      const nextWireApi: ModelWireApi =
        nextProtocol === 'openai-responses' ? 'responses' : 'chat-completions';
      setProtocol(
        nextProtocol === 'openai-responses' ? 'openai' : nextProtocol,
      );
      setWireApi(nextWireApi);
      if (typeof nextProvider.baseUrl === 'string') {
        setBaseUrl(nextProvider.baseUrl);
      } else if (Array.isArray(nextProvider.baseUrl)) {
        setBaseUrl(nextProvider.baseUrl[0]?.url ?? '');
      } else {
        setBaseUrl(defaultBaseUrl(nextProtocol, nextWireApi));
      }
      setApiKey('');
      setModels(modelIds(nextProvider));
      setThinking(false);
      setModality(false);
      setModalityImage(true);
      setModalityVideo(true);
      setModalityAudio(false);
      setModalityPdf(false);
      setPurpose('chat');
      setContextWindow('');
      setMaxTokens('');
      setStepIndex(0);
      setOptionIndex(0);
      setError(null);
      setView(nextProvider.steps.length > 0 ? 'step' : 'review');
    },
    [],
  );

  // 【補足】「前へ」の動作。groups では閉じる、providers → groups、review → 最後のステップ
  // （ステップが無ければ来た画面）、step の途中なら 1 つ前、先頭ステップなら来た画面へ戻る。
  const goBack = useCallback(() => {
    setError(null);
    if (view === 'groups') {
      onClose();
      return;
    }
    if (view === 'providers') {
      setView('groups');
      return;
    }
    if (view === 'review') {
      if (steps.length === 0) {
        setView(setupBackView);
        return;
      }
      setView('step');
      setStepIndex(Math.max(0, steps.length - 1));
      return;
    }
    if (stepIndex > 0) {
      setStepIndex((idx) => idx - 1);
      setOptionIndex(0);
      return;
    }
    setView(setupBackView);
  }, [onClose, setupBackView, stepIndex, steps.length, view]);

  // 【補足】詳細設定ステップの入力値から、daemon に送る advancedConfig オブジェクトを組み立てる。
  // `...(条件 ? { key: 値 } : {})` は「条件を満たすときだけプロパティを足す」スプレッド構文のイディオム。
  // - replaceExisting: 同じプロバイダーの既存設定を置き換える
  // - purpose: chat 以外（image / voice）のときだけ送る
  // - enableThinking / multimodal / maxTokens: chat 用途のときだけ有効
  // - contextWindowSize: 入力があり妥当なときだけ（空欄は自動）
  const advancedConfig = useMemo<
    DaemonAuthProviderInstallRequest['advancedConfig']
  >(() => {
    if (!steps.includes('advancedConfig')) return undefined;
    const config: NonNullable<
      DaemonAuthProviderInstallRequest['advancedConfig']
    > = {
      replaceExisting: true,
      ...(purpose !== 'chat' ? { purpose } : {}),
      ...(purpose === 'chat' && thinking ? { enableThinking: true } : {}),
      ...(purpose === 'chat' && modality
        ? {
            multimodal: {
              ...(modalityImage ? { image: true } : {}),
              ...(modalityVideo ? { video: true } : {}),
              ...(modalityAudio ? { audio: true } : {}),
              ...(modalityPdf ? { pdf: true } : {}),
            },
          }
        : {}),
      ...(contextWindow.trim() && !invalidTokenLimit(contextWindow)
        ? { contextWindowSize: Number(contextWindow) }
        : {}),
      ...(purpose === 'chat' &&
      maxTokens.trim() &&
      !invalidTokenLimit(maxTokens)
        ? { maxTokens: Number(maxTokens) }
        : {}),
    };
    return config;
  }, [
    steps,
    purpose,
    thinking,
    modality,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindow,
    maxTokens,
  ]);

  // 【補足】詳細設定の検証。問題があればエラーメッセージを出して false を返す。
  // 1. voice 用途: OpenAI 互換 + Chat Completions 形式 + 全モデルが音声認識モデル（isVoiceModelId）であること
  // 2. image 用途: Base URL が https で、クエリ文字列・フラグメントを含まないこと
  //    （new URL() が例外を投げる不正な URL も含めて catch でまとめて扱う）
  // 3. トークン上限の入力値が妥当であること（最大出力トークンは chat のときだけ検査）
  // 4. マルチモーダル ON なら少なくとも 1 種類の入力形式が選ばれていること
  const validateAdvanced = useCallback(() => {
    if (!steps.includes('advancedConfig')) return true;
    if (
      purpose === 'voice' &&
      (protocol !== 'openai' ||
        wireApi === 'responses' ||
        !normalizeModelIds(models).every(isVoiceModelId))
    ) {
      setError(t('auth.purpose.voiceHint'));
      return false;
    }
    if (purpose === 'image') {
      try {
        const url = new URL(baseUrl.trim());
        if (url.protocol !== 'https:' || url.search || url.hash)
          throw new Error();
      } catch {
        setError(t('auth.purpose.imageHint'));
        return false;
      }
    }
    for (const [value, label] of [
      [contextWindow, 'auth.advanced.contextWindow'],
      [purpose === 'chat' ? maxTokens : '', 'auth.advanced.maxTokens'],
    ]) {
      if (invalidTokenLimit(value)) {
        setError(t('auth.advanced.tokenLimitInvalid', { field: t(label) }));
        return false;
      }
    }
    if (
      purpose === 'chat' &&
      modality &&
      !modalityImage &&
      !modalityVideo &&
      !modalityAudio &&
      !modalityPdf
    ) {
      setError(t('auth.advanced.modalitiesRequired'));
      return false;
    }
    return true;
  }, [
    purpose,
    protocol,
    wireApi,
    models,
    baseUrl,
    steps,
    contextWindow,
    maxTokens,
    modality,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    t,
  ]);

  // 【補足】設定の保存（daemon の installAuthProvider 呼び出し）。
  // 1. 追加不可・未選択・保存中・検証失敗なら何もしない。
  // 2. 世代番号を進め、完了時に isCurrent()（同じ保存操作かつ同じ接続先）でなければ結果を捨てる。
  // 3. 成功後、daemon 側のランタイム同期（runtimeSync）が失敗していなければ refreshModels で
  //    モデル一覧を再取得する。どちらかが失敗したら成功メッセージに「同期失敗」の注記を付ける。
  // 4. 結果を onMessage で会話ログへ流し、ウィザードを閉じる。失敗時はエラー表示して開いたまま。
  // wireApi は OpenAI 互換で、かつプロバイダーが wireApi ステップを持つ場合だけ送る。
  const save = useCallback(() => {
    if (!allowAddRef.current || !provider || saving || !validateAdvanced())
      return;
    const owner = ownerRef.current;
    const operation = ++saveOperationRef.current;
    const isCurrent = () =>
      saveOperationRef.current === operation && owner.isCurrent();
    setSaving(true);
    setError(null);
    workspaceActions
      .installAuthProvider({
        providerId: provider.id,
        protocol,
        ...(protocol === 'openai' && provider.steps.includes('wireApi')
          ? { wireApi }
          : {}),
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        modelIds: normalizeModelIds(models),
        advancedConfig,
      })
      .then(async (result) => {
        if (!isCurrent()) return;
        let syncFailed = result.runtimeSync?.status === 'failed';
        if (!syncFailed) {
          try {
            await sessionActions.refreshModels(undefined, {
              reloadProviders: false,
            });
          } catch {
            syncFailed = true;
          }
        }
        if (!isCurrent()) return;
        if (!syncFailed && purpose === 'chat') onChatProviderConfigured?.();
        onMessage(
          syncFailed
            ? `${result.message}\n\n${t('settings.models.runtimeSyncFailed')}`
            : result.message,
        );
        onClose();
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onMessage(message, 'error');
      })
      .finally(() => {
        if (isCurrent()) setSaving(false);
      });
  }, [
    wireApi,
    apiKey,
    baseUrl,
    advancedConfig,
    validateAdvanced,
    models,
    onChatProviderConfigured,
    onClose,
    onMessage,
    protocol,
    provider,
    purpose,
    saving,
    sessionActions,
    t,
    workspaceActions,
  ]);

  // 【補足】「次へ」の動作。現在のステップの入力を検証してから次のステップへ進む。
  // 最後のステップなら、確認画面を挟むプロバイダーは review へ、そうでなければ即保存する。
  // Base URL 未入力時はプレースホルダーの既定値を採用し、http(s):// で始まらなければエラー。
  const goNext = useCallback(() => {
    if (!provider || saving) return;
    if (currentStep === 'baseUrl') {
      const effective = baseUrl.trim() || defaultBaseUrl(protocol, wireApi);
      if (!effective) {
        setError(t('auth.baseUrlRequired'));
        return;
      }
      if (!/^https?:\/\//i.test(effective)) {
        setError(t('auth.baseUrlInvalid'));
        return;
      }
      if (!baseUrl.trim()) setBaseUrl(effective);
    }
    if (currentStep === 'apiKey' && apiKey.trim().length === 0) {
      setError(t('auth.apiKeyRequired'));
      return;
    }
    if (currentStep === 'models' && normalizeModelIds(models).length === 0) {
      setError(t('auth.modelsRequired'));
      return;
    }
    if (currentStep === 'advancedConfig' && !validateAdvanced()) return;
    setError(null);
    if (stepIndex >= steps.length - 1) {
      if (shouldReview) {
        setView('review');
      } else {
        save();
      }
    } else {
      setStepIndex((idx) => idx + 1);
      setOptionIndex(0);
    }
  }, [
    wireApi,
    apiKey,
    baseUrl,
    currentStep,
    models,
    saving,
    validateAdvanced,
    protocol,
    provider,
    save,
    shouldReview,
    stepIndex,
    steps.length,
    t,
  ]);

  // 【補足】Enter キーや「次へ」ボタンで、現在フォーカス/選択中の選択肢を確定する処理。
  // - groups: 先頭のサブスクリプション入口ならサブスクリプション画面へ。'custom' グループは
  //   プロバイダー選択を飛ばして、グループ内の最初のプロバイダーで直接入力ステップを開始する。
  // - providers: 選択したプロバイダーで開始。review: 保存。
  // - step: 選択式ステップ（protocol / wireApi / 選択肢型 baseUrl）なら値を反映して goNext()。
  //   protocol を選び直したら wireApi は Chat Completions に戻し、Base URL も既定値に戻す。
  // 下の activateAtIndex() はクリックされた選択肢の index を直接受け取る版で、ほぼ同じ分岐を持つ。
  const activate = useCallback(() => {
    if (view === 'groups') {
      if (hasSubscriptionEntry && groupIndex === 0) {
        startSubscription();
        return;
      }
      const group = groups[groupIndex - groupOffset];
      if (!group) return;
      if (group.id === 'custom') {
        const customProvider = group.providerIds
          .map((id: string) =>
            catalog?.providers.find(
              (item: DaemonAuthProviderDescriptor) => item.id === id,
            ),
          )
          .find(
            (
              item: DaemonAuthProviderDescriptor | undefined,
            ): item is DaemonAuthProviderDescriptor => !!item,
          );
        if (customProvider) startProvider(customProvider, 'groups');
        return;
      }
      setGroupId(group.id);
      setProviderIndex(0);
      setView('providers');
      return;
    }
    if (view === 'providers') {
      const selected = providers[providerIndex];
      if (selected) startProvider(selected, 'providers');
      return;
    }
    if (view === 'review') {
      save();
      return;
    }
    if (!provider || !currentStep) return;
    if (currentStep === 'protocol') {
      const value = protocolOptions[optionIndex]?.value;
      if (value) {
        setProtocol(value);
        setWireApi('chat-completions');
        if (!provider.baseUrl) setBaseUrl(defaultBaseUrl(value));
      }
      goNext();
      return;
    }
    if (currentStep === 'wireApi') {
      const nextWireApi: ModelWireApi =
        optionIndex === 1 ? 'responses' : 'chat-completions';
      // A wire change re-derives the default endpoint; a no-op re-selection
      // must not clobber a baseUrl the user already typed.
      // API 形式を変えたら既定のエンドポイントを導き直す。ただし同じ形式を選び直しただけ（何も変わらない）
      // の場合や、ユーザーがすでに Base URL を手入力している場合は上書きしてはならない。
      if (
        nextWireApi !== wireApi &&
        !provider.baseUrl &&
        baseUrl === defaultBaseUrl(protocol, wireApi)
      ) {
        setBaseUrl(defaultBaseUrl(protocol, nextWireApi));
      }
      setWireApi(nextWireApi);
      goNext();
      return;
    }
    if (currentStep === 'baseUrl' && Array.isArray(provider.baseUrl)) {
      const selected = provider.baseUrl[optionIndex];
      if (selected) setBaseUrl(selected.url);
      goNext();
      return;
    }
    goNext();
  }, [
    wireApi,
    baseUrl,
    currentStep,
    catalog,
    goNext,
    hasSubscriptionEntry,
    startSubscription,
    groupOffset,
    groupIndex,
    groups,
    optionIndex,
    provider,
    providerIndex,
    protocol,
    protocolOptions,
    providers,
    save,
    startProvider,
    view,
  ]);

  // 【補足】クリック版の確定処理。groups 画面の index はサブスクリプション入口を含まない
  // グループ一覧上の位置（renderOptions に渡したリストの index）なので、groupOffset は引かない。
  const activateAtIndex = useCallback(
    (index: number) => {
      if (view === 'groups') {
        const group = groups[index];
        if (!group) return;
        if (group.id === 'custom') {
          const customProvider = group.providerIds
            .map((id: string) =>
              catalog?.providers.find(
                (item: DaemonAuthProviderDescriptor) => item.id === id,
              ),
            )
            .find(
              (
                item: DaemonAuthProviderDescriptor | undefined,
              ): item is DaemonAuthProviderDescriptor => !!item,
            );
          if (customProvider) startProvider(customProvider, 'groups');
          return;
        }
        setGroupId(group.id);
        setProviderIndex(0);
        setView('providers');
        return;
      }
      if (view === 'providers') {
        const selected = providers[index];
        if (selected) startProvider(selected, 'providers');
        return;
      }
      if (!provider || !currentStep) {
        if (view === 'review') save();
        return;
      }
      if (currentStep === 'protocol') {
        const value = protocolOptions[index]?.value;
        if (value) {
          setProtocol(value);
          setWireApi('chat-completions');
          if (!provider.baseUrl) setBaseUrl(defaultBaseUrl(value));
        }
        goNext();
        return;
      }
      if (currentStep === 'wireApi') {
        const nextWireApi: ModelWireApi =
          index === 1 ? 'responses' : 'chat-completions';
        if (
          nextWireApi !== wireApi &&
          !provider.baseUrl &&
          baseUrl === defaultBaseUrl(protocol, wireApi)
        ) {
          setBaseUrl(defaultBaseUrl(protocol, nextWireApi));
        }
        setWireApi(nextWireApi);
        goNext();
        return;
      }
      if (currentStep === 'baseUrl' && Array.isArray(provider.baseUrl)) {
        const selected = provider.baseUrl[index];
        if (selected) setBaseUrl(selected.url);
        goNext();
        return;
      }
    },
    [
      wireApi,
      baseUrl,
      currentStep,
      catalog,
      goNext,
      groups,
      provider,
      protocol,
      protocolOptions,
      providers,
      save,
      startProvider,
      view,
    ],
  );

  // 【補足】選択肢ボタン一覧を描画する汎用関数（ジェネリクス <T extends string> 付きのアロー関数）。
  // フォーカスで選択位置を更新し、クリックで activateAtIndex() により確定する。
  const renderOptions = <T extends string>(
    options: Array<Option<T>>,
    selected: number,
    onSelect: (index: number) => void,
  ) => (
    <div className={styles.options}>
      {options.map((option, index) => (
        <button
          type="button"
          key={option.value}
          data-web-shell-auth-option
          disabled={saving}
          className={`${styles.option} ${selected === index ? styles.optionActive : ''}`}
          onFocus={() => onSelect(index)}
          onClick={() => {
            onSelect(index);
            activateAtIndex(index);
          }}
        >
          <div className={styles.optionText}>
            <div className={styles.label}>{option.label}</div>
            {option.description && (
              <div className={styles.description}>{option.description}</div>
            )}
          </div>
        </button>
      ))}
    </div>
  );

  // 【補足】現在の入力ステップの中身を描画する。
  // - protocol / wireApi / 選択肢型 baseUrl: renderOptions による選択式
  // - baseUrl（自由入力）/ apiKey / models: テキスト入力。Enter で goNext()。親の onKeyDown に
  //   拾われないよう stopPropagation する。API キーは type="password" と autoComplete="new-password"
  //   でブラウザに保存済みパスワードを自動入力させない。
  // - advancedConfig: 用途（chat / image / voice）、思考モード・マルチモーダルのスイッチ、
  //   入力形式のチェックボックス、コンテキスト長・最大出力トークンの数値入力。
  //   `[...] as const` でタプルの各要素の型（キー名・setter・i18n キー）を固定し、map で分割代入している。
  const renderStep = () => {
    if (!provider || !currentStep) return null;
    if (currentStep === 'protocol') {
      return renderOptions(protocolOptions, optionIndex, setOptionIndex);
    }
    if (currentStep === 'wireApi') {
      return renderOptions(apiOptions, optionIndex, setOptionIndex);
    }
    if (currentStep === 'baseUrl') {
      if (Array.isArray(provider.baseUrl)) {
        return renderOptions(
          provider.baseUrl.map((option: DaemonAuthProviderBaseUrlOption) => ({
            value: option.url,
            label: option.label,
            description: option.url,
          })),
          optionIndex,
          setOptionIndex,
        );
      }
      return (
        <>
          <div className={styles.text}>{t('auth.baseUrlPrompt')}</div>
          <input
            className={styles.input}
            value={baseUrl}
            aria-label={t('auth.step.baseUrl')}
            disabled={saving}
            placeholder={defaultBaseUrl(protocol, wireApi)}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                goNext();
              }
            }}
            autoFocus
          />
          {provider.documentationUrl && (
            <a
              className={styles.link}
              href={provider.documentationUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) =>
                openExternalLink(event, provider.documentationUrl)
              }
            >
              {t('auth.documentation')}
            </a>
          )}
        </>
      );
    }
    if (currentStep === 'apiKey') {
      return (
        <>
          {provider.documentationUrl && (
            <a
              className={styles.link}
              href={provider.documentationUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) =>
                openExternalLink(event, provider.documentationUrl)
              }
            >
              {t('auth.documentation')}: {provider.documentationUrl}
            </a>
          )}
          <input
            className={styles.input}
            type="password"
            value={apiKey}
            aria-label={t('auth.step.apiKey')}
            autoComplete="new-password"
            disabled={saving}
            placeholder={
              provider.apiKeyPlaceholder ?? t('auth.apiKeyPlaceholder')
            }
            onChange={(event) => {
              setApiKey(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                goNext();
              }
            }}
            autoFocus
          />
        </>
      );
    }
    if (currentStep === 'models') {
      const defaultIds = modelIds(provider);
      return (
        <>
          {defaultIds && (
            <div className={styles.muted}>
              {t('auth.modelsPrompt', { modelIds: defaultIds })}
            </div>
          )}
          <input
            className={styles.input}
            value={models}
            aria-label={t('auth.step.models')}
            disabled={saving}
            placeholder={defaultIds || t('auth.modelsPlaceholder')}
            onChange={(event) => {
              setModels(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                goNext();
              }
            }}
            autoFocus
          />
        </>
      );
    }
    return (
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${fieldId}-purpose`}>
            {t('auth.purpose.label')}
          </FieldLabel>
          <Select
            value={purpose}
            disabled={saving}
            onValueChange={(value) => {
              setPurpose(value as typeof purpose);
              setError(null);
            }}
          >
            <SelectTrigger
              id={`${fieldId}-purpose`}
              aria-label={t('auth.purpose.label')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['chat', 'image', 'voice'] as const).map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`auth.purpose.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {purpose !== 'chat' && (
            <FieldDescription>
              {t(`auth.purpose.${purpose}Hint`)}
            </FieldDescription>
          )}
        </Field>

        <p className="text-sm text-muted-foreground">
          {t('auth.advanced.prompt')}
        </p>
        {purpose === 'chat' &&
          (
            [
              [
                'thinking',
                thinking,
                setThinking,
                'auth.advanced.thinking',
                'auth.advanced.thinkingDesc',
              ],
              [
                'modality',
                modality,
                setModality,
                'auth.advanced.modality',
                'auth.advanced.modalityDesc',
              ],
            ] as const
          ).map(([key, checked, setChecked, label, description]) => (
            <Field orientation="horizontal" key={key}>
              <FieldContent>
                <FieldLabel htmlFor={`${fieldId}-${key}`}>
                  {t(label)}
                </FieldLabel>
                <FieldDescription id={`${fieldId}-${key}-hint`}>
                  {t(description)}
                </FieldDescription>
              </FieldContent>
              <Switch
                id={`${fieldId}-${key}`}
                checked={checked}
                disabled={saving || purpose !== 'chat'}
                aria-label={t(label)}
                aria-describedby={`${fieldId}-${key}-hint`}
                onCheckedChange={(value) => {
                  setChecked(value);
                  setError(null);
                }}
              />
            </Field>
          ))}
        {purpose === 'chat' && modality && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {(
              [
                [
                  'image',
                  modalityImage,
                  setModalityImage,
                  'auth.advanced.modalityImage',
                ],
                [
                  'video',
                  modalityVideo,
                  setModalityVideo,
                  'auth.advanced.modalityVideo',
                ],
                [
                  'audio',
                  modalityAudio,
                  setModalityAudio,
                  'auth.advanced.modalityAudio',
                ],
                [
                  'pdf',
                  modalityPdf,
                  setModalityPdf,
                  'auth.advanced.modalityPdf',
                ],
              ] as const
            ).map(([key, checked, setChecked, label]) => (
              <Field orientation="horizontal" key={key}>
                <Checkbox
                  id={`${fieldId}-${key}`}
                  checked={checked}
                  disabled={saving || purpose !== 'chat'}
                  onCheckedChange={(value) => {
                    setChecked(value === true);
                    setError(null);
                  }}
                />
                <FieldLabel htmlFor={`${fieldId}-${key}`}>
                  {t(label)}
                </FieldLabel>
              </Field>
            ))}
          </div>
        )}
        <div className="grid gap-5 sm:grid-cols-2">
          {(
            [
              [
                'context',
                contextWindow,
                setContextWindow,
                'auth.advanced.contextWindow',
                'auth.advanced.contextDesc',
              ],
              [
                'output',
                maxTokens,
                setMaxTokens,
                'auth.advanced.maxTokens',
                'auth.advanced.maxTokensDesc',
              ],
            ] as const
          )
            .filter(([key]) => purpose === 'chat' || key === 'context')
            .map(([key, value, setValue, label, description]) => (
              <Field key={key} data-invalid={invalidTokenLimit(value)}>
                <FieldLabel htmlFor={`${fieldId}-${key}`}>
                  {t(label)}
                </FieldLabel>
                <Input
                  id={`${fieldId}-${key}`}
                  aria-label={t(label)}
                  inputMode="numeric"
                  value={value}
                  placeholder={t('common.auto')}
                  disabled={saving || (key === 'output' && purpose !== 'chat')}
                  aria-invalid={invalidTokenLimit(value)}
                  aria-describedby={`${fieldId}-${key}-hint`}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      event.stopPropagation();
                      goNext();
                    }
                  }}
                />
                <FieldDescription id={`${fieldId}-${key}-hint`}>
                  {invalidTokenLimit(value)
                    ? t('auth.advanced.tokenLimitInvalid', { field: t(label) })
                    : t(description)}
                </FieldDescription>
              </Field>
            ))}
        </div>
      </FieldGroup>
    );
  };

  // 【補足】確認画面に表示する [見出し, 値] の組の配列。API キーそのものは表示せず「設定済み/未設定」のみ。
  // 条件付きの行はスプレッド（...(条件 ? [行] : [])）で足している。
  const review = provider
    ? [
        [t('auth.step.provider'), t(provider.label)],
        [
          t('auth.step.protocol'),
          getProtocolOptions(t).find((option) => option.value === protocol)
            ?.label ?? protocol,
        ],
        ...(steps.includes('wireApi')
          ? [
              [
                t('auth.step.api'),
                apiOptions.find((option) => option.value === wireApi)?.label ??
                  wireApi,
              ],
            ]
          : []),
        [t('auth.step.baseUrl'), baseUrl.trim()],
        [
          t('auth.step.apiKey'),
          apiKey.trim() ? t('auth.apiKeySet') : t('auth.notSet'),
        ],
        [t('auth.step.models'), normalizeModelIds(models).join(', ')],
        ...(steps.includes('advancedConfig')
          ? [[t('auth.purpose.label'), t(`auth.purpose.${purpose}`)]]
          : []),
        ...(steps.includes('advancedConfig')
          ? [
              [
                t('auth.advanced.thinking'),
                advancedConfig?.enableThinking
                  ? t('common.enabled')
                  : t('auth.advanced.defaults'),
              ],
              [
                t('auth.advanced.modality'),
                (
                  [
                    ['image', 'auth.advanced.modalityImage'],
                    ['video', 'auth.advanced.modalityVideo'],
                    ['audio', 'auth.advanced.modalityAudio'],
                    ['pdf', 'auth.advanced.modalityPdf'],
                  ] as const
                )
                  .filter(([key]) => advancedConfig?.multimodal?.[key])
                  .map(([, label]) => t(label))
                  .join(', ') || t('auth.advanced.defaults'),
              ],
              [
                t('auth.advanced.contextWindow'),
                advancedConfig?.contextWindowSize ??
                  t('auth.advanced.defaults'),
              ],
              [
                t('auth.advanced.maxTokens'),
                advancedConfig?.maxTokens ?? t('auth.advanced.defaults'),
              ],
            ]
          : []),
      ]
    : [];

  // 【補足】上部ステップ表示のラベル一覧（グループ → プロバイダー → 各入力ステップ → 確認）と、
  // 現在何番目か（activeStep、1 始まり）。
  const stepItems = useMemo(() => {
    const items = [t('auth.step.group'), t('auth.step.provider')];
    if (provider) {
      items.push(
        ...steps.map((step) => titleForStep(step as AuthStep, provider, t)),
      );
      if (shouldReview) items.push(t('auth.review'));
    }
    return items;
  }, [provider, shouldReview, steps, t]);

  const activeStep = useMemo(() => {
    if (view === 'groups') return 1;
    if (view === 'providers') return 2;
    if (view === 'step') return Math.min(3 + stepIndex, stepItems.length);
    return stepItems.length;
  }, [stepIndex, stepItems.length, view]);

  // 【補足】本文部分。即時実行関数（IIFE）で view ごとの JSX を 1 つの値として作る。
  // groups 画面ではサブスクリプション入口（QwenSubscriptionEntry）、グループ一覧、利用規約リンクを表示。
  const body = (() => {
    if (loading)
      return <div className={styles.muted}>{t('common.loading')}</div>;
    if (view === 'groups') {
      return (
        <>
          {hasSubscriptionEntry && (
            <QwenSubscriptionEntry
              selected={groupIndex === 0}
              onFocus={() => setGroupIndex(0)}
              onClick={() => {
                setGroupIndex(0);
                startSubscription();
              }}
            />
          )}
          {renderOptions(
            groups.map((group: AuthGroup) => ({
              value: group.id,
              label: t(group.label),
              description: t(group.description),
            })),
            groupIndex - groupOffset,
            (index) => setGroupIndex(index + groupOffset),
          )}
          <div className={styles.terms}>
            <div>{t('auth.termsTitle')}:</div>
            <a
              className={styles.link}
              href={TOS_PRIVACY_URL}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => openExternalLink(event, TOS_PRIVACY_URL)}
            >
              {TOS_PRIVACY_URL}
            </a>
          </div>
        </>
      );
    }
    if (view === 'providers') {
      return renderOptions(
        providers.map((item: DaemonAuthProviderDescriptor) => ({
          value: item.id,
          label: t(item.label),
          description: t(item.description),
        })),
        providerIndex,
        setProviderIndex,
      );
    }
    if (view === 'step') return renderStep();
    return (
      <>
        <div className={styles.text}>{t('auth.reviewText')}</div>
        <dl className="grid gap-3 rounded-lg border border-border bg-background p-4 text-sm">
          {review.map(([label, value]) => (
            <div
              key={label}
              className="grid gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-4"
            >
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="m-0 break-words [overflow-wrap:anywhere]">
                {value}
              </dd>
            </div>
          ))}
        </dl>
        {provider?.showAdvancedConfig && (
          <div className={styles.text}>{t(`auth.purpose.${purpose}Hint`)}</div>
        )}
      </>
    );
  })();

  // 【補足】右下の主ボタン（「次へ」/「保存」）の動作。確認画面なら保存、入力系ステップなら検証して次へ、
  // 選択系なら現在の選択を確定する。
  const primaryAction = () => {
    if (view === 'review') {
      save();
      return;
    }
    if (isInputStep || currentStep === 'advancedConfig') {
      goNext();
      return;
    }
    activate();
  };

  // 【補足】サブスクリプション手続き中はウィザードの代わりに QwenSubscriptionFlow を表示する。
  // onActivate（有効化処理）の流れ:
  // - assertTarget(): 中断シグナル（AbortSignal）が発火していないか、対象のワークスペース/セッションが
  //   開始時から変わっていないかを各 await の後に確認し、変わっていれば AbortError を投げて中断する。
  // - standalone（プロジェクト外の単独セッション）: 既定のサブスクリプションモデルを取得し、
  //   既存セッションがあればそのモデルを切り替え、無ければ onModelActivated で親に選択させる。
  // - ワークスペース: activateSubscription で設定を保存し、セッションがあればモデル切り替え、
  //   無ければ（同じワークスペースに接続中なら）モデル一覧を再取得してから親へ通知する。
  // - デスクトップ版（isDesktopShell）では settingsScope: 'provider' を付け、daemon 側
  //   （packages/cli/src/serve/routes/workspace-subscription.ts）に設定ファイルへの保存も行わせる。
  //   standalone で 'provider' を付けない場合、daemon はモデル ID を選んで返すだけで設定は保存しない。
  // モデル ID には `(qwen-subscription)` を付けて、どの認証経路のモデルかを区別するセレクター文字列にする。
  // 外部リンクはデスクトップ版ではネイティブの外部オープン、ブラウザ版では window.open（noopener）で開く。
  if (subscriptionTarget && !subscriptionTargetChanged)
    return (
      <QwenSubscriptionFlow
        dialog={dialog}
        desktopSuccess={dialog && isDesktopShell()}
        transport={workspaceActions}
        onActivate={async (signal, onSettingsSaved) => {
          const { workspaceCwd, sessionId, sessionWorkspaceCwd, standalone } =
            subscriptionTarget;
          const assertTarget = () => {
            signal.throwIfAborted();
            const current = getSubscriptionContext();
            if (
              current.workspaceCwd !== workspaceCwd ||
              current.sessionId !== sessionId ||
              current.sessionWorkspaceCwd !== sessionWorkspaceCwd ||
              current.standalone !== standalone
            )
              throw new DOMException(
                'Subscription target changed.',
                'AbortError',
              );
          };
          assertTarget();
          const desktop = isDesktopShell();
          if (standalone) {
            const { modelId, runtimeSync } =
              await workspaceActions.getSubscriptionDefaultModel({
                signal,
                ...(desktop ? { settingsScope: 'provider' } : {}),
              });
            assertTarget();
            if (desktop) {
              onSettingsSaved();
              if (runtimeSync?.status === 'failed')
                throw new Error('Subscription runtime activation failed.');
            }
            const selector = `${modelId}(qwen-subscription)`;
            if (sessionId) {
              await activateSessionSubscriptionModel(
                sessionWorkspaceCwd,
                sessionId,
                selector,
              );
              assertTarget();
            } else {
              onModelActivated?.(selector);
            }
            return modelId;
          }
          if (!workspaceCwd)
            throw new Error('Subscription activation requires a workspace.');
          const result = await workspaceActions.activateSubscription({
            workspaceCwd,
            signal,
            ...(desktop ? { settingsScope: 'provider' } : {}),
          });
          assertTarget();
          onSettingsSaved();
          if (result.runtimeSync.status === 'failed')
            throw new Error('Subscription runtime activation failed.');
          const modelId = `${result.modelId}(qwen-subscription)`;
          if (sessionId) {
            await activateSessionSubscriptionModel(
              sessionWorkspaceCwd,
              sessionId,
              modelId,
            );
            assertTarget();
            return result.modelId;
          }
          if (
            connectionRef.current.status === 'connected' &&
            connectionRef.current.workspaceCwd === workspaceCwd
          ) {
            await sessionActions.refreshModels(
              (target) => {
                if (target.sessionId || target.workspaceCwd !== workspaceCwd)
                  throw new Error('Workspace changed.');
              },
              { reloadProviders: false },
            );
            assertTarget();
          }
          onModelActivated?.(modelId);
          return result.modelId;
        }}
        onActivated={(message) => {
          if (message) onMessage(message);
          onClose();
        }}
        onModelsUnavailable={onClose}
        onClose={() => setSubscriptionTarget(undefined)}
        onOtherProviders={() => {
          setSubscriptionTarget(undefined);
          setView('groups');
        }}
        onOpenExternal={(url) => {
          if (isDesktopShell()) {
            return openExternalUrl(url);
          } else {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }}
      />
    );

  // 【補足】パネル全体のキーボード操作（↑↓ で選択移動、Enter で確定）。以下の場合は何もしない:
  // 読み込み中・保存中・既に処理済み（defaultPrevented）・IME 変換中（isComposing / keyCode 229。
  // 日本語入力の確定 Enter を誤って拾わないため）・修飾キー付き・選択肢以外のボタンや入力欄にフォーカスがある。
  // 選択位置を更新したらボタンへフォーカスし、scrollIntoView で見える位置までスクロールする。
  // 最後に dialog モードなら DialogShell で包んで返す。
  const content = (
    <div
      className={styles.panel}
      onKeyDown={(event) => {
        if (
          loading ||
          saving ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        const options = Array.from(
          bodyRef.current?.querySelectorAll<HTMLButtonElement>(
            '[data-web-shell-auth-option]',
          ) ?? [],
        );
        if (options.length === 0) return;
        const target = event.target as HTMLElement;
        const focusedOption = target.closest<HTMLButtonElement>(
          '[data-web-shell-auth-option]',
        );
        if (
          !focusedOption &&
          target.closest('button, a, input, textarea, select')
        )
          return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          if (focusedOption) focusedOption.click();
          else activate();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          const current =
            view === 'groups'
              ? groupIndex
              : view === 'providers'
                ? providerIndex
                : optionIndex;
          const index = Math.max(
            0,
            Math.min(
              options.length - 1,
              current + (event.key === 'ArrowDown' ? 1 : -1),
            ),
          );
          if (view === 'groups') setGroupIndex(index);
          else if (view === 'providers') setProviderIndex(index);
          else setOptionIndex(index);
          options[index]?.focus({ preventScroll: true });
          options[index]?.scrollIntoView({ block: 'nearest' });
        }
      }}
    >
      <div className={styles.steps}>
        {stepItems.map((label, index) => {
          const stepNumber = index + 1;
          return (
            <div
              key={`${stepNumber}:${label}`}
              className={`${styles.stepPill} ${
                stepNumber === activeStep ? styles.stepPillActive : ''
              } ${stepNumber < activeStep ? styles.stepPillDone : ''}`}
            >
              <span className={styles.stepNumber}>{stepNumber}</span>
              <span className={styles.stepLabel}>{label}</span>
            </div>
          );
        })}
      </div>
      <div ref={bodyRef} className={styles.body}>
        {body}
      </div>
      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.actionButton}
          onClick={goBack}
          disabled={view === 'groups' || loading || saving}
        >
          {t('common.previous')}
        </button>
        <button
          type="button"
          className={styles.actionButton}
          onClick={primaryAction}
          disabled={loading || saving}
        >
          {view === 'review'
            ? saving
              ? t('auth.saving')
              : t('auth.save')
            : t('common.next')}
        </button>
      </div>
    </div>
  );
  return dialog ? (
    <DialogShell title={t('auth.title')} size="lg" onClose={onClose}>
      {content}
    </DialogShell>
  ) : (
    content
  );
}
