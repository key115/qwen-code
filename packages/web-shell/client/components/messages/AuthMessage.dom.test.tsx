// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import styles from './AuthMessage.module.css';

// 【補足】このファイルの役割: Web Shell の認証・プロバイダー設定 UI（AuthMessage.tsx）の DOM テスト。
// jsdom 上に実際に React でレンダリングし、ボタンのクリックや入力を再現して以下を検証する。
//   1. カスタムプロバイダー保存後のランタイム同期（runtimeSync）結果に応じたメッセージ表示とモデル一覧の再取得
//   2. プロトコル / API（Responses / Chat Completions）選択と、それに応じた既定 Base URL
//   3. 詳細設定（トークン上限・モダリティ・音声 API）の検証と送信内容
//   4. Qwen サブスクリプション（ログイン・有効化・既定モデル切替）の各フロー
// AuthMessage は packages/web-shell/client/App.tsx から /auth 相当の操作で表示される。
// daemon-react-sdk のフック群はすべてモックし、デーモン（バックエンド）との通信は行わない。

// 【補足】React に「テスト環境で act() を使っている」と伝えるフラグ。これが無いと
// act() 利用時に「not configured to support act」の警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() は vi.mock() より先に評価されるため、モック工場関数から参照できる
// 共有オブジェクトをここで作る（vi.mock は import より前に巻き上げられるので通常の const は使えない）。
// - actions: ワークスペース単位の操作（プロバイダー取得・インストール・サブスク関連 API）のモック
// - ownerGuard / ownerState: 「セッション所有者が変わったか」を判定するガード。テストで
//   ownerState.version を増やすと、それ以前に capture() した isCurrent() が false を返す
//   （= 古い非同期処理の結果を破棄すべき状況を再現できる）
// - sessionState: useConnection() が返す接続状態（セッション ID・作業ディレクトリ等）
// - sessionActions: セッション単位の操作（モデル切替・モデル一覧再取得）のモック
const { actions, ownerGuard, ownerState, sessionState, sessionActions } =
  vi.hoisted(() => {
    const ownerState = { version: 0 };
    return {
      actions: {
        getAuthProviders: vi.fn(),
        getSubscriptionConfig: vi.fn(),
        startSubscriptionLogin: vi.fn(),
        getSubscriptionLogin: vi.fn(),
        cancelSubscriptionLogin: vi.fn(),
        getSubscriptionUserInfo: vi.fn(),
        getSubscriptionDefaultModel: vi.fn(),
        signOutSubscription: vi.fn(),
        activateSubscription: vi.fn(),
        loadProviders: vi.fn(),
        installAuthProvider: vi.fn(),
      },
      ownerGuard: {
        capture: vi.fn(() => {
          const version = ownerState.version;
          return { isCurrent: () => ownerState.version === version };
        }),
      },
      ownerState,
      sessionState: {
        sessionId: undefined as string | undefined,
        workspaceCwd: '/workspace' as string | undefined,
        sessionContext: undefined as { kind: 'standalone' } | undefined,
        status: 'connected' as 'connected' | 'connecting',
      },
      sessionActions: { setModel: vi.fn(), refreshModels: vi.fn() },
    };
  });

// 【補足】AuthMessage が使うデーモン SDK のフックを、上で用意したモックに差し替える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
  useActions: () => sessionActions,
  useConnection: () => sessionState,
  useDaemonSessionOwnerGuard: () => ownerGuard,
}));

// 【補足】モック登録後に動的 import（トップレベル await）することで、テスト対象が
// 確実にモック済みの SDK を読み込むようにしている。
const { AuthMessage } = await import('./AuthMessage');
const { SystemMessage } = await import('./SystemMessage');
const { I18nProvider } = await import('../../i18n');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

// 【補足】各テスト前にモックとセッション状態を既定値へ戻す。既定ではサブスクリプション無効、
// プロバイダーは「Custom」グループに Custom OpenAI が 1 つだけ（steps 空 = すぐ保存できる）構成。
beforeEach(() => {
  ownerState.version = 0;
  actions.loadProviders.mockReset().mockResolvedValue({
    initialized: true,
    current: {
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max(qwen-subscription)',
    },
    providers: [],
  });
  sessionState.sessionId = undefined;
  sessionState.workspaceCwd = '/workspace';
  sessionState.sessionContext = undefined;
  sessionState.status = 'connected';
  sessionActions.setModel.mockReset().mockResolvedValue({});
  sessionActions.refreshModels.mockReset().mockResolvedValue(undefined);
  actions.cancelSubscriptionLogin.mockReset().mockResolvedValue(undefined);
  actions.getSubscriptionDefaultModel
    .mockReset()
    .mockResolvedValue({ modelId: 'qwen3.8-max' });
  actions.activateSubscription.mockReset().mockResolvedValue({
    authType: 'qwen-subscription',
    modelId: 'qwen3.8-max',
    runtimeSync: { status: 'applied' },
  });
  actions.getSubscriptionConfig
    .mockReset()
    .mockResolvedValue({ enabled: false });
  actions.installAuthProvider.mockReset().mockResolvedValue({
    v: 1,
    providerId: 'custom',
    providerLabel: 'Custom provider',
    authType: 'openai',
    message: 'Provider saved.',
  });
  actions.getAuthProviders.mockResolvedValue({
    v: 1,
    workspaceCwd: '/workspace',
    providers: [
      {
        id: 'custom-openai-compatible',
        label: 'Custom OpenAI',
        description: 'Custom OpenAI-compatible provider',
        protocol: 'openai',
        steps: [],
      },
    ],
    groups: [
      {
        id: 'custom',
        label: 'Custom',
        description: 'Custom providers',
        providerIds: ['custom-openai-compatible'],
      },
    ],
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】installAuthProvider の応答に runtimeSync（実行中セッションへの反映結果）を含めた上で
// 「Custom を選んで Save」までを一気に行うヘルパー。undefined なら runtimeSync 自体を省く。
async function install(
  runtimeSync: 'applied' | 'deferred' | 'failed' | undefined,
) {
  actions.installAuthProvider.mockResolvedValue({
    v: 1,
    providerId: 'custom-openai-compatible',
    providerLabel: 'Custom OpenAI',
    authType: 'openai',
    message: 'Provider saved.',
    ...(runtimeSync ? { runtimeSync: { status: runtimeSync } } : {}),
  });
  return openAndSave();
}

// 【補足】AuthMessage を描画し、次の手順でプロバイダーを保存するヘルパー。
//   1. コンテナ div を作って AuthMessage をレンダリングし、初回の非同期読み込みを待つ
//   2. 「Custom」グループをクリック
//   3. setup が渡されていれば、途中のウィザード操作（プロトコル選択など）を実行
//   4. 「Save」をクリックし、保存処理の Promise が解決するまで待つ
// 戻り値のコールバックモックで、保存後に何が呼ばれたかを検証する。
async function openAndSave(
  setup?: (click: (text: string) => Promise<void>) => Promise<void>,
  allowAdd = true,
) {
  const onMessage = vi.fn();
  const onClose = vi.fn();
  const onChatProviderConfigured = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <I18nProvider language="en">
        <AuthMessage
          activateSessionSubscriptionModel={vi.fn()}
          onMessage={onMessage}
          onChatProviderConfigured={onChatProviderConfigured}
          onClose={onClose}
          allowAdd={allowAdd}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  // 【補足】setTimeout(0) を待つことで、マイクロタスク（Promise）とマクロタスクを一巡させ、
  // getAuthProviders などのモック Promise の解決と再レンダーを完了させる。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // 【補足】テキストが前方一致するボタンを探してクリックする（説明文付きボタンにも対応）。
  const click = async (text: string) => {
    const target = Array.from(container?.querySelectorAll('button') ?? []).find(
      (item) => item.textContent?.trim().startsWith(text),
    );
    if (!target) {
      throw new Error(`Button ${text} not found in ${container?.textContent}`);
    }
    await act(async () => {
      target.click();
      await Promise.resolve();
    });
  };
  await click('Custom');
  await setup?.(click);
  await click('Save');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { onMessage, onClose, onChatProviderConfigured };
}

// 【補足】プロバイダー保存後、実行中セッションへの反映（runtimeSync）結果に応じた振る舞いを検証する。
// 反映に失敗しても設定ファイルへの保存自体は成功しているため、ダイアログは閉じつつ警告を出す必要がある。
describe('AuthMessage runtime provider sync', () => {
  // 【補足】runtimeSync=failed: 警告付きメッセージで閉じ、モデル一覧の再取得や
  // onChatProviderConfigured（チャット側への「設定完了」通知）は行わないこと。
  it('closes after save and appends a warning when runtime sync failed', async () => {
    const { onMessage, onClose, onChatProviderConfigured } =
      await install('failed');

    expect(onMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        'Provider saved.\n\nThe change was saved, but running sessions could not be refreshed.',
      ),
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(onChatProviderConfigured).not.toHaveBeenCalled();
    expect(sessionActions.refreshModels).not.toHaveBeenCalled();
  });

  // 【補足】runtimeSync が無い / applied / deferred の場合は従来どおりの成功扱い。
  // reloadProviders: false でモデル一覧だけを再取得する（プロバイダー一覧は再読込しない）ことも確認。
  it.each([undefined, 'applied', 'deferred'] as const)(
    'keeps the existing success message for runtime sync %s',
    async (status) => {
      const { onMessage, onClose, onChatProviderConfigured } =
        await install(status);

      expect(onMessage).toHaveBeenCalledWith('Provider saved.');
      expect(onClose).toHaveBeenCalledOnce();
      expect(onChatProviderConfigured).toHaveBeenCalledOnce();
      expect(sessionActions.refreshModels).toHaveBeenCalledExactlyOnceWith(
        undefined,
        { reloadProviders: false },
      );
    },
  );

  // 【補足】モデル一覧（カタログ）の再取得が終わるまで完了メッセージ・クローズを保留することを検証。
  // refreshModels を手動で解決できる Promise にし、解決前は何も呼ばれないことを確認してから:
  //   - success: 成功メッセージで閉じる
  //   - failure: 再取得失敗でも保存済みなので警告付きメッセージで閉じる
  //   - owner-change: 待機中にセッション所有者が変わったら、古い結果として何もしない
  it.each(['success', 'failure', 'owner-change'] as const)(
    'waits for the installed model catalog before completing (%s)',
    async (outcome) => {
      let finishRefresh!: () => void;
      sessionActions.refreshModels.mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            finishRefresh = () =>
              outcome === 'failure'
                ? reject(new Error('Catalog offline'))
                : resolve();
          }),
      );
      const { onMessage, onClose } = await install('applied');
      expect(onMessage).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      if (outcome === 'owner-change') ownerState.version += 1;
      await act(async () => finishRefresh());
      if (outcome === 'owner-change') {
        expect(onMessage).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
      } else {
        expect(onMessage).toHaveBeenCalledExactlyOnceWith(
          outcome === 'failure'
            ? expect.stringContaining(
                'Provider saved.\n\nThe change was saved, but running sessions could not be refreshed.',
              )
            : 'Provider saved.',
        );
        expect(onClose).toHaveBeenCalledOnce();
      }
    },
  );

  // 【補足】インストール API の応答待ち中にセッション所有者が変わった（再接続やセッション切替）場合、
  // 遅れて届いた応答で別セッションの UI を閉じたりメッセージを出したりしないことを検証する。
  // Save ボタンが再び押せる（disabled でない）状態に戻ることも確認している。
  it('ignores an install completion after the session owner changes', async () => {
    let resolveInstall:
      | ((value: {
          v: 1;
          providerId: string;
          providerLabel: string;
          authType: string;
          message: string;
        }) => void)
      | undefined;
    actions.installAuthProvider.mockReturnValue(
      new Promise((resolve) => {
        resolveInstall = resolve;
      }),
    );
    const { onMessage, onClose } = await openAndSave();

    ownerState.version += 1;
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <AuthMessage
            activateSessionSubscriptionModel={vi.fn()}
            onMessage={onMessage}
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      resolveInstall?.({
        v: 1,
        providerId: 'custom-openai-compatible',
        providerLabel: 'Custom OpenAI',
        authType: 'openai',
        message: 'Provider saved.',
      });
      await Promise.resolve();
    });

    expect(onMessage).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const saveButton = Array.from(
      container?.querySelectorAll('button') ?? [],
    ).at(-1);
    expect(saveButton?.disabled).toBe(false);
  });
});

// 【補足】プロトコル（OpenAI 互換 / Anthropic 互換 / Gemini）と、OpenAI 互換時の API 種別
// （wireApi: Responses / Chat Completions）の選択がレビュー画面と送信内容に正しく反映されるかを検証する。
describe('AuthMessage API selection', () => {
  // 【補足】確認（レビュー）画面の <dl> から [項目名, 値] の組を取り出すヘルパー。
  const reviewRows = () => {
    const rows = Array.from(container?.querySelectorAll('dl > div') ?? []);
    return rows.map((row) => [
      row.querySelector('dt')?.textContent ?? '',
      row.querySelector('dd')?.textContent ?? '',
    ]);
  };

  beforeEach(() => {
    actions.getAuthProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      providers: [
        {
          id: 'custom-openai-compatible',
          label: 'Custom OpenAI',
          description: '',
          protocol: 'openai',
          protocolOptions: ['openai', 'anthropic', 'gemini'],
          steps: ['protocol', 'wireApi', 'models'],
          showAdvancedConfig: true,
          models: [{ id: 'same' }],
        },
      ],
      groups: [
        {
          id: 'custom',
          label: 'Custom',
          description: '',
          providerIds: ['custom-openai-compatible'],
        },
      ],
    });
    actions.installAuthProvider.mockResolvedValue({ message: 'Saved' });
  });

  // 【補足】Responses を選んでから戻る/進むをしても選択が保持され、レビュー画面と
  // installAuthProvider の引数に wireApi: 'responses' が渡ることを検証する。
  it('previews canonical Responses routing and forwards the API selection', async () => {
    await openAndSave(async (click) => {
      await click('OpenAI-compatible');
      await click('Responses');
      await click('previous');
      await click('next');
      await click('next');
      expect(reviewRows()).toContainEqual(['Protocol', 'OpenAI-compatible']);
      expect(reviewRows()).toContainEqual(['API', 'Responses']);
    });
    expect(actions.installAuthProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: 'openai',
        wireApi: 'responses',
        modelIds: ['same'],
      }),
    );
  });

  // 【補足】API 種別を切り替えたとき、Base URL が「既定値のままなら新しい既定値に更新」
  // 「ユーザーが入力済みならその値を保持」となることを検証する（customUrl=true/false の 2 パターン）。
  it.each([false, true])(
    'updates only the default endpoint when changing API (custom URL=%s)',
    async (customUrl) => {
      actions.getAuthProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        providers: [
          {
            id: 'custom-openai-compatible',
            label: 'Custom OpenAI',
            description: '',
            protocol: 'openai',
            protocolOptions: ['openai', 'anthropic'],
            steps: ['protocol', 'wireApi', 'baseUrl', 'models'],
            showAdvancedConfig: true,
            models: [{ id: 'same' }],
          },
        ],
        groups: [
          {
            id: 'custom',
            label: 'Custom',
            description: '',
            providerIds: ['custom-openai-compatible'],
          },
        ],
      });
      await openAndSave(async (click) => {
        // The custom group auto-starts its single provider at the protocol step.
        // Custom グループはプロバイダーが 1 つだけなので、自動でそのプロトコル選択ステップから始まる。
        await click('OpenAI-compatible');
        if (customUrl) {
          await click('Chat Completions');
          await act(async () =>
            fillInput('Base URL', 'https://gateway.example/v1'),
          );
          await click('previous');
        }
        await click('Responses');
        // The Responses wire dials the /v1-less default endpoint (the pipeline
        // appends /v1/responses itself); the baseUrl step must show and submit
        // it, not the Chat Completions /v1 default.
        //
        // 日本語
        // Responses API は末尾に /v1 を付けない既定エンドポイントへ接続する（パイプライン側が
        // /v1/responses を自分で付け足すため）。baseUrl ステップではその値を表示・送信すべきで、
        // Chat Completions 用の /v1 付き既定値を出してはいけない。
        const input = container?.querySelector('input');
        expect(input?.getAttribute('placeholder')).toBe(
          'https://api.openai.com',
        );
        expect(input?.value).toBe(
          customUrl ? 'https://gateway.example/v1' : 'https://api.openai.com',
        );
        await click('next');
        await click('next');
        expect(reviewRows()).toContainEqual([
          'Base URL',
          customUrl ? 'https://gateway.example/v1' : 'https://api.openai.com',
        ]);
        expect(container?.textContent).not.toContain(
          'https://api.openai.com/v1',
        );
      });
      expect(actions.installAuthProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'openai',
          wireApi: 'responses',
          baseUrl: customUrl
            ? 'https://gateway.example/v1'
            : 'https://api.openai.com',
        }),
      );
    },
  );

  // 【補足】表示順どおりのプロトコルが選ばれること、また Anthropic では API 種別の概念が無いため
  // レビュー画面に「API」行を出さず、送信内容にも wireApi を含めないことを検証する。
  it('uses the displayed protocol index and omits API for Anthropic', async () => {
    await openAndSave(async (click) => {
      await click('Anthropic');
      await click('next');
      expect(reviewRows()).toContainEqual(['Protocol', 'Anthropic-compatible']);
      expect(reviewRows().map(([label]) => label)).not.toContain('API');
    });
    expect(actions.installAuthProvider).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: 'anthropic' }),
    );
    expect(actions.installAuthProvider.mock.calls[0][0]).not.toHaveProperty(
      'wireApi',
    );
  });
});

// 【補足】テキストが（大文字小文字を無視して）完全一致するボタンをクリックするヘルパー。
async function clickButton(text: string) {
  const button = Array.from(container!.querySelectorAll('button')).find(
    (item) => item.textContent?.trim().toLowerCase() === text.toLowerCase(),
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  await act(async () => button.click());
}

// 【補足】aria-label または <label for> のテキストで input を探し、値を入力するヘルパー。
// React は value プロパティへの直接代入を検知しないため、HTMLInputElement.prototype の
// value セッターを直接呼んでから input イベントを発火させ、onChange を確実に起動させている
// （React Testing Library の fireEvent.change と同等のテクニック）。
function fillInput(label: string, value: string) {
  const input =
    container!.querySelector<HTMLInputElement>(
      `input[aria-label="${label}"]`,
    ) ??
    Array.from(container!.querySelectorAll<HTMLInputElement>('input')).find(
      (item) =>
        container!.querySelector(`label[for="${item.id}"]`)?.textContent ===
        label,
    );
  if (!input) throw new Error(`Missing input: ${label}`);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

// 【補足】詳細設定（advancedConfig）ステップまで進めるヘルパー。
// wireApi を指定すると API 種別選択ステップを含め、音声認識モデル（qwen3-asr-flash）を入力する。
// 指定しなければ重複を含むモデル ID 一覧（model-a, model-b, model-a）を入力する。
// Base URL → API Key → Model IDs と入力して Next を押し、詳細設定画面を表示した状態で返す。
async function openAdvanced(wireApi?: 'responses' | 'chat-completions') {
  actions.getAuthProviders.mockResolvedValue({
    v: 1,
    workspaceCwd: '/workspace',
    providers: [
      {
        id: 'custom',
        label: 'Custom provider',
        description: '',
        protocol: 'openai',
        showAdvancedConfig: true,
        steps: [
          ...(wireApi ? ['wireApi'] : []),
          'baseUrl',
          'apiKey',
          'models',
          'advancedConfig',
        ],
      },
    ],
    groups: [
      {
        id: 'custom',
        label: 'Custom',
        description: '',
        providerIds: ['custom'],
      },
    ],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onClose = vi.fn();
  await act(async () =>
    root!.render(
      <I18nProvider language="en">
        <AuthMessage
          activateSessionSubscriptionModel={vi.fn()}
          onMessage={vi.fn()}
          onClose={onClose}
        />
      </I18nProvider>,
    ),
  );
  await clickButton('Custom');
  if (wireApi)
    await clickButton(
      wireApi === 'responses' ? 'Responses' : 'Chat Completions',
    );
  fillInput('Base URL', 'https://models.example/v1');
  await clickButton('Next');
  fillInput('API Key', 'test-secret-do-not-display');
  await clickButton('Next');
  fillInput(
    'Model IDs',
    wireApi ? 'qwen3-asr-flash' : 'model-a, model-b, model-a',
  );
  await clickButton('Next');
  return { onClose };
}

// 【補足】詳細設定ステップ（用途・トークン上限・モダリティ）の入力検証と、
// installAuthProvider に渡す advancedConfig の内容を検証する。
describe('AuthMessage model configuration', () => {
  // 【補足】用途に「音声文字起こし（Voice transcription）」を選んだ場合、対応するのは
  // OpenAI Chat Completions API のみ。Responses ではエラー表示で保存を止め、
  // Chat Completions なら advancedConfig.purpose='voice' で保存できることを検証する。
  // コンボボックス（role="combobox"）は Radix 系 UI のためクリックでなく Enter キーで開閉している。
  it.each(['responses', 'chat-completions'] as const)(
    'validates the voice API before saving (%s)',
    async (wireApi) => {
      await openAdvanced(wireApi);
      const trigger =
        container!.querySelector<HTMLElement>('[role="combobox"]')!;
      await act(async () =>
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        ),
      );
      const voice = Array.from(
        document.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((option) => option.textContent?.trim() === 'Voice transcription');
      expect(voice).toBeDefined();
      await act(async () =>
        voice!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        ),
      );
      await clickButton('Next');
      if (wireApi === 'responses') {
        expect(
          container!.querySelector('[role="alert"]')?.textContent,
        ).toContain('OpenAI Chat Completions');
        expect(actions.installAuthProvider).not.toHaveBeenCalled();
      } else {
        await clickButton('Save');
        expect(actions.installAuthProvider).toHaveBeenCalledWith(
          expect.objectContaining({
            wireApi: 'chat-completions',
            advancedConfig: expect.objectContaining({ purpose: 'voice' }),
          }),
        );
      }
    },
  );

  // 【補足】レビュー画面にトークン上限や Base URL は出すが、API キー本体や環境変数名は出さず
  // 「Set (hidden)」と表示すること（秘密情報の画面露出防止）。保存時はモデル ID の重複が除かれ、
  // 入力していない設定項目を勝手に追加しないことも検証する。
  // replaceExisting: true は既存の詳細設定を丸ごと置き換える指示。
  it('reviews and saves token limits without exposing credentials or inventing settings', async () => {
    await openAdvanced();
    fillInput('Context window', '131072');
    fillInput('Maximum output tokens', '8192');
    await clickButton('Next');
    expect(container!.textContent).toContain('131072');
    expect(container!.textContent).toContain('8192');
    expect(container!.textContent).toContain('https://models.example/v1');
    expect(container!.textContent).not.toContain('test-secret');
    expect(container!.textContent).toContain('Set (hidden)');
    expect(container!.textContent).not.toContain('OPENAI_API_KEY');
    await clickButton('Save');
    expect(actions.installAuthProvider).toHaveBeenCalledWith({
      providerId: 'custom',
      protocol: 'openai',
      baseUrl: 'https://models.example/v1',
      apiKey: 'test-secret-do-not-display',
      modelIds: ['model-a', 'model-b'],
      advancedConfig: {
        replaceExisting: true,
        contextWindowSize: 131072,
        maxTokens: 8192,
      },
    });
  });

  // 【補足】一度入力した値を空に戻した場合、古い値を残さず「空の詳細設定（replaceExisting のみ）」を
  // 明示的に送ることを検証する。これが無いと既存設定のトークン上限が消せなくなる。
  it('submits explicit empty advanced configuration when controls are cleared', async () => {
    await openAdvanced();
    fillInput('Context window', '131072');
    fillInput('Maximum output tokens', '8192');
    fillInput('Context window', '');
    fillInput('Maximum output tokens', '');
    await clickButton('Next');
    await clickButton('Save');
    expect(actions.installAuthProvider.mock.calls[0][0].advancedConfig).toEqual(
      { replaceExisting: true },
    );
  });

  // 【補足】0 以下・小数・上限超過・指数表記・非数値は不正値として扱い、入力値は書き換えずに
  // aria-invalid とエラー表示を出して次へ進ませない（Save ボタンも出ない）ことを検証する。
  it.each(['0', '-1', '1.5', '10000001', '1e3', 'abc'])(
    'rejects invalid token limit %s without changing the input',
    async (value) => {
      await openAdvanced();
      const input = fillInput('Maximum output tokens', value);
      await clickButton('Next');
      expect(input.value).toBe(value);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        'whole number',
      );
      expect(actions.installAuthProvider).not.toHaveBeenCalled();
      expect(
        Array.from(container!.querySelectorAll('button')).some(
          (b) => b.textContent === 'Save',
        ),
      ).toBe(false);
    },
  );

  // 【補足】戻る→進むで入力値が保持されること、上限ちょうどの値（10000000 と 1）が有効なこと、
  // モダリティ（画像・音声などの入力種別）スイッチを一度 ON にして OFF に戻した場合は
  // 送信内容に modalities を含めないことを検証する。
  it('preserves limits across Back and Next and excludes disabled modalities', async () => {
    await openAdvanced();
    fillInput('Context window', '10000000');
    fillInput('Maximum output tokens', '1');
    const modality = container!.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Enable modality"]',
    )!;
    await act(async () => modality.click());
    expect(container!.querySelectorAll('[role="checkbox"]')).toHaveLength(4);
    await act(async () => modality.click());
    await clickButton('Next');
    await clickButton('Previous');
    expect(
      container!.querySelector<HTMLInputElement>(
        'input[aria-label="Context window"]',
      )?.value,
    ).toBe('10000000');
    await clickButton('Next');
    await clickButton('Save');
    expect(actions.installAuthProvider.mock.calls[0][0].advancedConfig).toEqual(
      { replaceExisting: true, contextWindowSize: 10000000, maxTokens: 1 },
    );
  });
});

// 【補足】ホスト（埋め込み先アプリ）がモデル追加を禁止（allowAdd=false）した場合の挙動を検証する。
describe('host model management', () => {
  // 【補足】最初から allowAdd=false なら Save を押してもインストールしない。
  it('does not install when model addition is disabled', async () => {
    await openAndSave(undefined, false);
    expect(actions.installAuthProvider).not.toHaveBeenCalled();
  });
  // 【補足】ウィザード表示後に allowAdd=false へ変わった場合も、保存時点の最新値を見て
  // インストールを止めること（AuthMessage 内の allowAddRef が最新値を参照する仕組みの検証）。
  it('checks the latest add policy after setup is already open', async () => {
    await openAndSave(async () => {
      await act(async () =>
        root?.render(
          <I18nProvider language="en">
            <AuthMessage
              activateSessionSubscriptionModel={vi.fn()}
              allowAdd={false}
              onMessage={vi.fn()}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
    });
    expect(actions.installAuthProvider).not.toHaveBeenCalled();
  });
});

// 【補足】Qwen サブスクリプション（getSubscriptionConfig で enabled=true のとき表示される入口）に関する
// テスト群。ログイン、既定モデルの有効化、ランタイム再読込、各種競合（再接続・セッション切替）などを扱う。
describe('subscription development entry', () => {
  // 【補足】デスクトップ用ダイアログ表示（dialog=true）で、矢印キーによる選択肢の移動と
  // Enter による確定ができること（キーボード操作のアクセシビリティ）を検証する。
  it('navigates provider choices with arrows and confirms with Enter in the desktop dialog', async () => {
    actions.getSubscriptionConfig.mockResolvedValue({ enabled: true });
    actions.getAuthProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      groups: [
        {
          id: 'qwencloud',
          label: 'QwenCloud',
          description: '',
          providerIds: ['first', 'second'],
        },
      ],
      providers: [
        { id: 'first', label: 'First', protocol: 'openai', steps: [] },
        {
          id: 'second',
          label: 'Second',
          protocol: 'openai',
          protocolOptions: ['openai', 'anthropic'],
          steps: ['protocol', 'baseUrl', 'apiKey'],
          baseUrl: [
            { label: 'Endpoint A', url: 'https://a.example/v1' },
            { label: 'Endpoint B', url: 'https://b.example/v1' },
          ],
        },
      ],
    });
    await openAuth(true);
    // 【補足】現在フォーカスされている要素に keydown を送るヘルパー。
    // 以下の手順で、1) グループ選択 2) プロバイダー選択 3) プロトコル選択 4) エンドポイント選択 を
    // キーボードだけで進める。Shift+矢印や IME 変換中（isComposing）の Enter は無視されることも確認する。
    const press = async (key: string, init: KeyboardEventInit = {}) => {
      await act(async () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      });
    };
    await press('ArrowDown');
    expect(document.activeElement?.tagName).toBe('BUTTON');
    expect(document.activeElement?.textContent).toBe('QwenCloud');
    await press('ArrowUp');
    expect(document.activeElement?.textContent).toContain('Qwen Account');
    await press('ArrowDown', { shiftKey: true });
    expect(document.activeElement?.textContent).toContain('Qwen Account');
    await press('ArrowDown');
    await press('Enter', { isComposing: true });
    expect(document.activeElement?.textContent).toContain('QwenCloud');
    await press('Enter');
    await press('ArrowDown');
    expect(document.activeElement?.textContent).toBe('Second');
    await press('Enter');
    await press('ArrowDown');
    expect(document.activeElement?.textContent).toContain('Anthropic');
    await press('ArrowUp');
    await press('Enter');
    await press('ArrowDown');
    expect(document.activeElement?.textContent).toContain('Endpoint B');
    await press('Enter');
    expect(document.querySelector('input[type="password"]')).not.toBeNull();
    expect(actions.installAuthProvider).not.toHaveBeenCalled();
  });

  // 【補足】中国語（zh-CN）表示のデスクトップホストで、サブスクリプション入口・カスタムプロバイダーの
  // ラベルや説明が翻訳済みの文言で表示されること（i18n）を検証する。
  it('uses the configured subscription entry in a Chinese desktop host', async () => {
    actions.getAuthProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/workspace',
      providers: [
        {
          id: 'custom-openai-compatible',
          label: 'Custom OpenAI',
          description: '',
          protocol: 'openai',
          steps: [],
        },
      ],
      groups: [
        {
          id: 'custom',
          label: 'Custom Provider',
          description:
            'Manually connect a local server, proxy, or unsupported provider',
          providerIds: ['custom-openai-compatible'],
        },
      ],
    });
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    await openAuth(true, 'zh-CN');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('连接供应商');
    expect(
      dialog?.querySelector('button[aria-label="Qwen 会员账号"]')?.textContent,
    ).toContain('Qwen 会员账号 新');
    expect(dialog?.textContent).toContain('在 chat.qwen.ai 订阅 Plus/Pro');
    expect(dialog?.textContent).toContain('自定义供应商');
    expect(dialog?.textContent).toContain('手动连接本地服务、代理或其他供应商');
  });

  // 【補足】サブスクリプション系テスト用に AuthMessage を描画するヘルパー。
  // dialog: デスクトップ用ダイアログ表示か / language: 表示言語 / getWorkspaceCwd: 作業ディレクトリ取得関数 /
  // standalone: セッションに紐付かない単独表示か。戻り値の rerender で同じコールバックのまま再描画でき、
  // props（standalone など）を変えた場合の挙動も検証できる。
  async function openAuth(
    dialog = false,
    language: 'en' | 'zh-CN' = 'en',
    getWorkspaceCwd?: () => string | undefined,
    standalone = false,
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();
    const onMessage = vi.fn();
    const onModelActivated = vi.fn();
    const activateSessionSubscriptionModel = vi
      .fn()
      .mockResolvedValue(undefined);
    const rerender = (nextStandalone = standalone) =>
      act(async () => {
        root!.render(
          <I18nProvider language={language}>
            <AuthMessage
              dialog={dialog}
              standalone={nextStandalone}
              getWorkspaceCwd={getWorkspaceCwd}
              onMessage={onMessage}
              onModelActivated={onModelActivated}
              activateSessionSubscriptionModel={
                activateSessionSubscriptionModel
              }
              onClose={onClose}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
    await rerender();
    return {
      onClose,
      onMessage,
      onModelActivated,
      activateSessionSubscriptionModel,
      rerender,
    };
  }
  // 【補足】ダイアログ表示時、Qwen アカウント入口は最初から選択状態（optionActive）だが、
  // 選んだだけではログインを開始しない。next でステップ 2「Authorization」に進み、
  // previous で戻ると、進行中のログインをキャンセルしてプロバイダー選択画面に戻る
  // （ダイアログが二重に開かない）ことを検証する。
  it('keeps Qwen authorization in provider step 2 and returns to the provider wizard', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    actions.startSubscriptionLogin.mockResolvedValue({
      id: 'waiting',
      status: 'waiting',
      authorizationUrl: 'https://auth.example',
    });
    actions.cancelSubscriptionLogin.mockResolvedValue(undefined);
    await openAuth(true);
    const entry = [...document.querySelectorAll('button')].find(
      (item) =>
        item.getAttribute('aria-label') === 'Qwen Account with Subscription',
    );
    expect(entry).toBeDefined();
    expect(entry!.classList.contains(styles.optionActive)).toBe(true);
    expect(document.querySelectorAll(`.${styles.optionActive}`)).toHaveLength(
      1,
    );
    expect(actions.startSubscriptionLogin).not.toHaveBeenCalled();
    const advance = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === 'next',
    );
    await act(async () => advance!.click());
    const authorization = document.querySelector('[role="dialog"]');
    expect(
      authorization?.querySelector('[aria-current="step"]')?.textContent,
    ).toContain('2Authorization');
    const next = [...authorization!.querySelectorAll('button')].find(
      (item) => item.textContent === 'next',
    );
    expect(next).toBeUndefined();
    const back = [...authorization!.querySelectorAll('button')].find(
      (item) => item.textContent === 'previous',
    );
    await act(async () => back!.click());
    expect(
      document.querySelector(
        '[role="dialog"] button[aria-label="Qwen Account with Subscription"]',
      ),
    ).not.toBeNull();
    expect(
      document
        .querySelector('button[aria-label="Qwen Account with Subscription"]')
        ?.classList.contains(styles.optionActive),
    ).toBe(true);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(actions.cancelSubscriptionLogin).toHaveBeenCalledWith('waiting');
  });
  // 【補足】Qwen 入口が通常のプロバイダーグループより前に並ぶ場合でも、グループのクリックと
  // next ボタンが同じ項目を指す（インデックスがずれない）ことを検証する。
  // ずれていると Custom を選んだつもりで Qwen ログインが始まってしまう。
  it('keeps ordinary group clicks and Next aligned when Qwen precedes the groups', async () => {
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    await openAuth(true);
    const find = (text: string) =>
      [...document.querySelectorAll('button')].find(
        (button) => button.textContent === text,
      )!;
    const custom = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Custom providers'),
    )!;
    await act(async () => custom.click());
    expect(document.body.textContent).toContain('Review');
    await act(async () => find('previous').click());
    expect(
      document
        .querySelector('button[aria-label="Qwen Account with Subscription"]')
        ?.classList.contains(styles.optionActive),
    ).toBe(false);
    expect(
      [...document.querySelectorAll(`.${styles.optionActive}`)].map(
        (element) => element.textContent,
      ),
    ).toEqual(['CustomCustom providers']);
    await act(async () => find('next').click());
    expect(document.body.textContent).toContain('Review');
    expect(actions.startSubscriptionLogin).not.toHaveBeenCalled();
  });
  // 【補足】Qwen アカウントのログイン（OAuth）開始時に認可 URL を外部ブラウザで開く方法を検証する。
  //   - desktop=true: Tauri デスクトップアプリ（window.__TAURI__ が存在）では opener プラグインを invoke
  //   - desktop=false: 通常のブラウザでは window.open(url, '_blank', 'noopener,noreferrer')
  // Cancel を押すとデーモン側のログインフローもキャンセルされることも確認する。
  it.each([false, true])(
    'uses the host OAuth session and the correct browser opener (desktop: %s)',
    async (desktop) => {
      vi.stubEnv('DEV', true);
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
      });
      actions.startSubscriptionLogin.mockResolvedValue({
        id: 'flow-1',
        status: 'waiting',
        authorizationUrl:
          'https://chat.qwen.ai/authorize?user_code=123&client=desktop&entry=qwen_code&paywallScene=desktop',
      });
      actions.cancelSubscriptionLogin.mockResolvedValue(undefined);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const invoke = vi.fn().mockResolvedValue(undefined);
      if (desktop) Object.assign(window, { __TAURI__: { core: { invoke } } });
      await openAuth();
      const button = [...container!.querySelectorAll('button')].find(
        (item) =>
          item.getAttribute('aria-label') === 'Qwen Account with Subscription',
      )!;
      await act(async () => {
        button.click();
      });
      expect(actions.startSubscriptionLogin).toHaveBeenCalledOnce();
      if (desktop) {
        expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
          url: 'https://chat.qwen.ai/authorize?user_code=123&client=desktop&entry=qwen_code&paywallScene=desktop',
        });
        expect(open).not.toHaveBeenCalled();
      } else {
        expect(open).toHaveBeenCalledWith(
          'https://chat.qwen.ai/authorize?user_code=123&client=desktop&entry=qwen_code&paywallScene=desktop',
          '_blank',
          'noopener,noreferrer',
        );
      }
      expect(actions.installAuthProvider).not.toHaveBeenCalled();
      const cancel = [...container!.querySelectorAll('button')].find(
        (item) => item.textContent === 'Cancel',
      )!;
      await act(async () => {
        cancel.click();
      });
      expect(actions.cancelSubscriptionLogin).toHaveBeenCalledWith('flow-1');
      open.mockRestore();
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
    },
  );
  // 【補足】ログイン待機中に状況が変わった場合の扱いを検証する。
  //   - reconnect: 同じ会話の再接続にすぎないので、完了後は元のワークスペース（/secondary）と
  //     元のセッションでサブスクリプションを有効化し、そのセッションのモデルを切り替える
  //   - switch session / switch workspace: 別の会話に移ったので、ログインをキャンセルし何も適用しない
  // ownerState.version を増やして「所有者が変わった」状態を作り、finishLogin で遅れて完了させている。
  it.each(['reconnect', 'switch session', 'switch workspace'] as const)(
    'continues authorization only while the original conversation is selected (%s)',
    async (change) => {
      sessionState.sessionId = 'current-session';
      sessionState.workspaceCwd = '/secondary';
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl: 'https://plans.example',
      });
      let finishLogin!: () => void;
      actions.startSubscriptionLogin.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishLogin = () =>
              resolve({
                id: 'paid',
                status: 'ready',
                userInfo: {
                  sub: 'user',
                  email: 'user@example.test',
                  member_type: 'pro',
                },
              });
          }),
      );

      const completion = await openAuth();
      const entry = container!.querySelector<HTMLButtonElement>(
        'button[aria-label="Qwen Account with Subscription"]',
      )!;
      await act(async () => entry.click());
      if (change === 'reconnect') {
        sessionState.status = 'connecting';
      } else {
        sessionState.sessionId = 'other-session';
        if (change === 'switch workspace')
          sessionState.workspaceCwd = '/primary';
      }
      ownerState.version += 1;
      await completion.rerender();
      await act(async () => finishLogin());

      if (change !== 'reconnect') {
        expect(actions.cancelSubscriptionLogin).toHaveBeenCalledWith('paid');
        expect(actions.activateSubscription).not.toHaveBeenCalled();
        expect(
          completion.activateSessionSubscriptionModel,
        ).not.toHaveBeenCalled();
        expect(completion.onMessage).not.toHaveBeenCalled();
        return;
      }
      expect(actions.activateSubscription).toHaveBeenCalledExactlyOnceWith({
        workspaceCwd: '/secondary',
        signal: expect.any(AbortSignal),
      });
      expect(
        completion.activateSessionSubscriptionModel,
      ).toHaveBeenCalledExactlyOnceWith(
        '/secondary',
        'current-session',
        'qwen3.8-max(qwen-subscription)',
      );
      expect(completion.onMessage).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Qwen Code is ready'),
      );
      expect(completion.onClose).toHaveBeenCalledOnce();
      expect(sessionActions.setModel).not.toHaveBeenCalled();
      expect(sessionActions.refreshModels).not.toHaveBeenCalled();
    },
  );

  // 【補足】デスクトップ版でサブスクリプションの設定保存自体は成功したが、その後の反映段階で失敗した場合、
  // 「保存はできたが実行中セッションに反映できなかった」警告を出してダイアログを閉じることを検証する。
  //   - runtime: activateSubscription の runtimeSync が failed
  //   - standalone-runtime: 単独表示で getSubscriptionDefaultModel の runtimeSync が failed
  //   - model: セッションのモデル切替（activateSessionSubscriptionModel）が失敗
  //   - catalog: モデル一覧の再取得（refreshModels）が失敗
  // デスクトップでは settingsScope: 'provider'（プロバイダー設定として保存）が付くことも確認する。
  // try/finally で __TAURI__ を必ず消し、他テストへデスクトップ判定が漏れないようにしている。
  it.each(['runtime', 'standalone-runtime', 'model', 'catalog'] as const)(
    'closes desktop authorization with a saved-settings warning after %s sync fails',
    async (stage) => {
      Object.assign(window, { __TAURI__: { core: { invoke: vi.fn() } } });
      try {
        const standalone = stage === 'standalone-runtime';
        sessionState.sessionId =
          stage === 'model' ? 'current-session' : undefined;
        actions.getSubscriptionConfig.mockResolvedValue({
          enabled: true,
          plansUrl: 'https://plans.example',
        });
        actions.startSubscriptionLogin.mockResolvedValue({
          id: 'paid',
          status: 'ready',
          userInfo: {
            sub: 'user',
            email: 'user@example.test',
            member_type: 'pro',
          },
        });
        const completion = await openAuth(true, 'en', undefined, standalone);
        if (stage === 'runtime') {
          actions.activateSubscription.mockResolvedValueOnce({
            modelId: 'qwen3.8-max',
            runtimeSync: { status: 'failed' },
          });
        } else if (standalone) {
          actions.getSubscriptionDefaultModel.mockResolvedValueOnce({
            modelId: 'qwen3.8-max',
            runtimeSync: { status: 'failed' },
          });
        } else if (stage === 'model') {
          completion.activateSessionSubscriptionModel.mockRejectedValueOnce(
            new Error('sync failed'),
          );
        } else {
          sessionActions.refreshModels.mockRejectedValueOnce(
            new Error('sync failed'),
          );
        }
        await act(async () =>
          document
            .querySelector<HTMLButtonElement>(
              'button[aria-label="Qwen Account with Subscription"]',
            )!
            .click(),
        );
        expect(completion.onClose).toHaveBeenCalledOnce();
        expect(completion.onMessage).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(
            'The change was saved, but running sessions could not be refreshed.',
          ),
        );
        expect(completion.onModelActivated).not.toHaveBeenCalled();
        expect(
          document.querySelector('[data-subscription-success]'),
        ).toBeNull();
        expect(document.querySelector('[role="alert"]')).toBeNull();
        expect(actions.startSubscriptionLogin).toHaveBeenCalledOnce();
        if (standalone) {
          expect(
            actions.getSubscriptionDefaultModel,
          ).toHaveBeenCalledExactlyOnceWith({
            signal: expect.any(AbortSignal),
            settingsScope: 'provider',
          });
        } else {
          expect(actions.activateSubscription).toHaveBeenCalledExactlyOnceWith({
            workspaceCwd: '/workspace',
            signal: expect.any(AbortSignal),
            settingsScope: 'provider',
          });
        }
      } finally {
        delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
      }
    },
  );

  // 【補足】こちらは「保存済み」とは言えない失敗のケース。完了メッセージもクローズもしないことを検証する。
  //   - save: 設定保存そのものが失敗 → エラー表示と「Try again」ボタン
  //   - credentials: 401 invalid_token → 認証情報が無効になった旨を表示
  //   - navigation: 反映待ちの間に別セッションへ移動し、遅れて失敗が届く → 何もしない
  //   - target: 適用先が変わったことによる AbortError → 何もしない
  it.each(['save', 'credentials', 'navigation', 'target'] as const)(
    'does not report saved-settings completion for desktop %s failure',
    async (stage) => {
      Object.assign(window, { __TAURI__: { core: { invoke: vi.fn() } } });
      try {
        sessionState.sessionId = 'current-session';
        actions.getSubscriptionConfig.mockResolvedValue({
          enabled: true,
          plansUrl: 'https://plans.example',
        });
        actions.startSubscriptionLogin.mockResolvedValue({
          id: 'paid',
          status: 'ready',
          userInfo: {
            sub: 'user',
            email: 'user@example.test',
            member_type: 'pro',
          },
        });
        const completion = await openAuth(true);
        let failSync!: (error: unknown) => void;
        if (stage === 'save') {
          actions.activateSubscription.mockRejectedValueOnce(
            new Error('save failed'),
          );
        } else if (stage === 'credentials') {
          completion.activateSessionSubscriptionModel.mockRejectedValueOnce({
            status: 401,
            body: { code: 'invalid_token' },
          });
        } else if (stage === 'target') {
          completion.activateSessionSubscriptionModel.mockRejectedValueOnce(
            new DOMException('Subscription target changed.', 'AbortError'),
          );
        } else {
          completion.activateSessionSubscriptionModel.mockReturnValueOnce(
            new Promise<void>((_resolve, reject) => {
              failSync = reject;
            }),
          );
        }
        await act(async () =>
          document
            .querySelector<HTMLButtonElement>(
              'button[aria-label="Qwen Account with Subscription"]',
            )!
            .click(),
        );
        if (stage === 'navigation') {
          sessionState.sessionId = 'other-session';
          ownerState.version += 1;
          await completion.rerender();
          await act(async () => failSync(new Error('late sync failure')));
        }
        expect(completion.onClose).not.toHaveBeenCalled();
        expect(completion.onMessage).not.toHaveBeenCalled();
        expect(completion.onModelActivated).not.toHaveBeenCalled();
        if (stage === 'save') {
          expect(document.querySelector('[role="alert"]')?.textContent).toBe(
            'save failed',
          );
          expect(document.body.textContent).toContain('Try again');
          expect(document.body.textContent).not.toContain(
            'Loading models from provider',
          );
        } else if (stage === 'credentials') {
          expect(document.body.textContent).toContain(
            'Your login credentials are no longer valid',
          );
        }
      } finally {
        delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
      }
    },
  );

  // 【補足】非ダイアログ表示でランタイム反映が失敗した場合はエラーを表示し、「Try again」で
  // ログインをやり直さず（startSubscriptionLogin は 1 回のまま）有効化だけを同じワークスペースで再試行する。
  it('retries a failed runtime reload without starting a new login', async () => {
    sessionState.sessionId = 'current-session';
    sessionState.workspaceCwd = '/secondary';
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    actions.startSubscriptionLogin.mockResolvedValue({
      id: 'paid',
      status: 'ready',
      userInfo: {
        sub: 'user',
        email: 'user@example.test',
        member_type: 'pro',
      },
    });
    actions.activateSubscription.mockResolvedValueOnce({
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'failed' },
    });
    const completion = await openAuth();
    const entry = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Qwen Account with Subscription"]',
    )!;
    await act(async () => entry.click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'Subscription runtime activation failed.',
    );
    expect(container!.textContent).not.toContain(
      'Loading models from provider',
    );
    expect(completion.onMessage).not.toHaveBeenCalled();
    expect(completion.activateSessionSubscriptionModel).not.toHaveBeenCalled();

    const retry = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Try again',
    )!;
    await act(async () => retry.click());
    expect(actions.startSubscriptionLogin).toHaveBeenCalledOnce();
    expect(
      actions.activateSubscription.mock.calls.map(
        ([target]) => target.workspaceCwd,
      ),
    ).toEqual(['/secondary', '/secondary']);
    expect(completion.onMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Qwen Code is ready'),
    );
  });

  // 【補足】ウェルカム画面の入力欄（composer）から開いた場合、接続中のワークスペース（/primary）ではなく
  // getWorkspaceCwd が返す composer 側のワークスペース（/secondary）で有効化し、まだセッションが無いので
  // onModelActivated で「次に作るセッションのモデル」として通知することを検証する。
  it('activates the subscription default in the welcome composer workspace', async () => {
    sessionState.workspaceCwd = '/primary';
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    actions.startSubscriptionLogin.mockResolvedValue({
      id: 'paid',
      status: 'ready',
      userInfo: {
        sub: 'user',
        email: 'user@example.test',
        member_type: 'pro',
      },
    });
    const completion = await openAuth(false, 'en', () => '/secondary');
    const entry = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Qwen Account with Subscription"]',
    )!;
    await act(async () => entry.click());

    expect(actions.activateSubscription).toHaveBeenCalledExactlyOnceWith({
      workspaceCwd: '/secondary',
      signal: expect.any(AbortSignal),
    });
    expect(sessionActions.refreshModels).not.toHaveBeenCalled();
    expect(actions.loadProviders).not.toHaveBeenCalled();
    expect(completion.onModelActivated).toHaveBeenCalledExactlyOnceWith(
      'qwen3.8-max(qwen-subscription)',
    );
  });

  // 【補足】ワークスペースを持たない単独（standalone）会話での有効化を検証する。
  // ワークスペース単位の activateSubscription ではなく getSubscriptionDefaultModel を使い、
  //   - draft（まだセッションが無い下書き）: onModelActivated で通知
  //   - connected / connecting（セッションあり）: そのセッションのモデルを切り替える
  // デスクトップ版のみ settingsScope: 'provider' を付ける。
  it.each([
    ['draft', false],
    ['connected', false],
    ['connecting', false],
    ['draft', true],
  ] as const)(
    'activates a no-workspace %s with the right settings scope (Desktop: %s)',
    async (target, desktop) => {
      sessionState.workspaceCwd =
        target === 'draft' ? undefined : '/private/standalone';
      sessionState.sessionId = target === 'draft' ? undefined : 'standalone';
      sessionState.sessionContext = { kind: 'standalone' };
      sessionState.status =
        target === 'connecting' ? 'connecting' : 'connected';
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl: 'https://plans.example',
      });
      actions.startSubscriptionLogin.mockResolvedValue({
        id: 'paid',
        status: 'ready',
        userInfo: {
          sub: 'user',
          email: 'user@example.test',
          member_type: 'pro',
        },
      });
      const completion = await openAuth(false, 'en', () => undefined, true);
      const entry = container!.querySelector<HTMLButtonElement>(
        'button[aria-label="Qwen Account with Subscription"]',
      )!;
      if (desktop)
        Object.assign(window, { __TAURI__: { core: { invoke: vi.fn() } } });
      try {
        await act(async () => entry.click());
      } finally {
        if (desktop)
          delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
      }

      expect(
        actions.getSubscriptionDefaultModel,
      ).toHaveBeenCalledExactlyOnceWith({
        signal: expect.any(AbortSignal),
        ...(desktop ? { settingsScope: 'provider' } : {}),
      });
      expect(actions.activateSubscription).not.toHaveBeenCalled();
      if (target === 'draft') {
        expect(completion.onModelActivated).toHaveBeenCalledExactlyOnceWith(
          'qwen3.8-max(qwen-subscription)',
        );
        expect(
          completion.activateSessionSubscriptionModel,
        ).not.toHaveBeenCalled();
      } else {
        expect(
          completion.activateSessionSubscriptionModel,
        ).toHaveBeenCalledExactlyOnceWith(
          '/private/standalone',
          'standalone',
          'qwen3.8-max(qwen-subscription)',
        );
        expect(completion.onModelActivated).not.toHaveBeenCalled();
      }
      expect(completion.onClose).toHaveBeenCalledOnce();
      expect(sessionActions.refreshModels).not.toHaveBeenCalled();
    },
  );

  // 【補足】単独会話で既定モデル取得を待っている間に、別セッションまたは別プロジェクトへ切り替えた場合、
  // 遅れて届いた結果を適用しない（古い非同期結果の破棄）ことを検証する。
  it.each(['session', 'project'] as const)(
    'ignores standalone activation after switching to another %s',
    async (change) => {
      sessionState.sessionContext = { kind: 'standalone' };
      sessionState.workspaceCwd = '/private/standalone';
      sessionState.sessionId = 'standalone';
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl: 'https://plans.example',
      });
      actions.startSubscriptionLogin.mockResolvedValue({
        id: 'paid',
        status: 'ready',
        userInfo: {
          sub: 'user',
          email: 'user@example.test',
          member_type: 'pro',
        },
      });
      let finishActivation!: () => void;
      actions.getSubscriptionDefaultModel.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishActivation = () => resolve({ modelId: 'qwen3.8-max' });
          }),
      );
      let composerWorkspace: string | undefined;
      const completion = await openAuth(
        false,
        'en',
        () => composerWorkspace,
        true,
      );
      const entry = container!.querySelector<HTMLButtonElement>(
        'button[aria-label="Qwen Account with Subscription"]',
      )!;
      await act(async () => entry.click());
      expect(actions.getSubscriptionDefaultModel).toHaveBeenCalledOnce();
      if (change === 'session') sessionState.sessionId = 'other-standalone';
      else composerWorkspace = '/workspace';
      await completion.rerender(change !== 'project');
      await act(async () => finishActivation());

      expect(
        completion.activateSessionSubscriptionModel,
      ).not.toHaveBeenCalled();
      expect(completion.onModelActivated).not.toHaveBeenCalled();
      expect(completion.onClose).not.toHaveBeenCalled();
    },
  );

  // 【補足】ウェルカム画面（セッション無し）で Plus / Pro 会員がログインした場合の完了順序を検証する。
  //   1. activateSubscription の完了を待つ（それまでは何も通知しない）
  //   2. 完了後に refreshModels でモデル一覧を再取得し、その完了も待つ
  //   3. onModelActivated → onClose の順で呼び、英語/中国語のログイン成功メッセージを出す
  // 最後にそのメッセージを SystemMessage で描画し、行末の「2 つの空白 + 改行」が Markdown の
  // 強制改行（<br>）として 3 つ描画されることも確認している。
  it.each([
    ['plus', 'en'],
    ['pro', 'en'],
    ['plus', 'zh-CN'],
    ['pro', 'zh-CN'],
  ] as const)(
    'refreshes models before completing welcome %s activation (%s)',
    async (memberType, language) => {
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
      });
      actions.startSubscriptionLogin.mockResolvedValue({
        id: 'paid-welcome',
        status: 'ready',
        userInfo: {
          sub: 'user',
          email: 'user@example.test',
          member_type: memberType,
        },
      });
      let finishActivation!: () => void;
      let finishRefresh!: () => void;
      sessionActions.refreshModels.mockImplementation(
        () => new Promise<void>((resolve) => (finishRefresh = resolve)),
      );
      actions.activateSubscription.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishActivation = () =>
              resolve({
                modelId: 'qwen3.8-max',
                runtimeSync: { status: 'applied' },
              });
          }),
      );
      const completion = await openAuth(false, language);
      const entry = [...container!.querySelectorAll('button')].find((item) =>
        item.textContent?.includes('Qwen'),
      )!;
      await act(async () => entry.click());
      expect(completion.onModelActivated).not.toHaveBeenCalled();
      expect(completion.onClose).not.toHaveBeenCalled();
      expect(completion.onMessage).not.toHaveBeenCalled();
      await act(async () => finishActivation());
      expect(sessionActions.refreshModels).toHaveBeenCalledOnce();
      expect(completion.onModelActivated).not.toHaveBeenCalled();
      expect(completion.onClose).not.toHaveBeenCalled();
      await act(async () => finishRefresh());
      expect(completion.onModelActivated).toHaveBeenCalledExactlyOnceWith(
        'qwen3.8-max(qwen-subscription)',
      );
      expect(completion.onClose).toHaveBeenCalledOnce();
      expect(completion.onMessage).toHaveBeenCalledExactlyOnceWith(
        language === 'zh-CN'
          ? `✓ 登录成功 · user@example.test  \n✓ 当前套餐：Qwen ${memberType === 'pro' ? 'Pro' : 'Plus'}，已可使用 Qwen Code  \n模型：qwen3.8-max，输入 /upgrade 升级套餐，/usage 查看用量，/model 切换模型。  \n常用命令：/usage   /upgrade   /model   /status   /logout`
          : `✓ Signed in successfully · user@example.test  \n✓ Current plan: Qwen ${memberType === 'pro' ? 'Pro' : 'Plus'}. Qwen Code is ready.  \nModel: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.  \nCommon commands: /usage   /upgrade   /model   /status   /logout`,
      );
      expect(
        completion.onModelActivated.mock.invocationCallOrder[0],
      ).toBeLessThan(completion.onClose.mock.invocationCallOrder[0]);
      expect(sessionActions.setModel).not.toHaveBeenCalled();
      await act(async () => {
        root!.render(
          <I18nProvider language={language}>
            <SystemMessage
              variant="info"
              content={completion.onMessage.mock.calls[0][0]}
            />
          </I18nProvider>,
        );
      });
      expect(container!.querySelectorAll('br')).toHaveLength(3);
      expect(container!.textContent).toContain(
        language === 'zh-CN'
          ? '模型：qwen3.8-max，输入 /upgrade 升级套餐，/usage 查看用量，/model 切换模型。'
          : 'Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.',
      );
    },
  );

  // 【補足】有効化時にサーバーが「サブスク用モデルが利用不可」系のエラーコードを返した場合、
  // 認証ダイアログは閉じるが、モデル読込エラーや再試行ボタン、サインアウトなど余計な処理は行わない。
  // 【推測】このエラーは別の経路（モデル選択 UI など）で案内されるため、ここで重ねて出さない設計。
  it.each([
    ['subscription_models_unavailable', false],
    ['subscription_model_unavailable', false],
    ['subscription_models_unavailable', true],
    ['subscription_model_unavailable', true],
  ] as const)(
    'closes authentication without extra model errors for %s (session: %s)',
    async (code, hasSession) => {
      sessionState.sessionId = hasSession ? 'current-session' : undefined;
      actions.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
      });
      actions.startSubscriptionLogin.mockResolvedValue({
        id: 'paid',
        status: 'ready',
        userInfo: {
          sub: 'user',
          email: 'user@example.test',
          member_type: 'pro',
        },
      });
      actions.activateSubscription.mockRejectedValue({
        body: {
          code,
          modelId: 'removed',
          models: ['replacement'],
        },
      });
      const completion = await openAuth(true);
      const entry = [...document.querySelectorAll('button')].find(
        (item) =>
          item.getAttribute('aria-label') === 'Qwen Account with Subscription',
      )!;
      await act(async () => entry.click());
      expect(completion.onClose).toHaveBeenCalledOnce();
      expect(document.body.textContent).not.toContain('Could not load models');
      expect(document.body.textContent).not.toContain('Run /model');
      expect(document.body.textContent).not.toContain('Try again');
      expect(sessionActions.refreshModels).not.toHaveBeenCalled();
      expect(actions.signOutSubscription).not.toHaveBeenCalled();
      expect(completion.onMessage).not.toHaveBeenCalled();
      expect(completion.onModelActivated).not.toHaveBeenCalled();
      expect(sessionActions.setModel).not.toHaveBeenCalled();
    },
  );

  // 【補足】有効化の待機中にコンポーネントがアンマウント（render(null)）された後で失敗が届いても、
  // onClose / onMessage を呼ばない（アンマウント後の状態更新・コールバック呼び出しを防ぐ）ことを検証する。
  it('ignores a late model loading failure after unmount', async () => {
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl:
        'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
    });
    actions.startSubscriptionLogin.mockResolvedValue({
      id: 'paid',
      status: 'ready',
      userInfo: {
        sub: 'user',
        email: 'user@example.test',
        member_type: 'pro',
      },
    });
    let failActivation!: (error: unknown) => void;
    actions.activateSubscription.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failActivation = reject;
        }),
    );
    const completion = await openAuth();
    const clickButton = async (label: string) => {
      const button = [...container!.querySelectorAll('button')].find((item) =>
        item.textContent?.includes(label),
      )!;
      await act(async () => button.click());
    };
    await clickButton('Qwen');
    await act(async () => root!.render(null));
    expect(completion.onClose).not.toHaveBeenCalled();
    await act(async () => {
      failActivation({ body: { code: 'subscription_models_unavailable' } });
    });
    expect(completion.onClose).not.toHaveBeenCalled();
    expect(completion.onMessage).not.toHaveBeenCalled();
  });

  // 【補足】サブスクリプション設定の取得に失敗（オフライン等）した場合は、入口ボタンを表示せず
  // ログインも開始しないことを検証する（開発用の Local Mock 表示も出さない）。
  it('keeps the subscription entry hidden when capability is disabled or unavailable', async () => {
    actions.getSubscriptionConfig.mockRejectedValue(new Error('offline'));
    await openAuth();
    expect(
      container!.querySelector(
        'button[aria-label="Qwen Account with Subscription"]',
      ),
    ).toBeNull();
    expect(container!.textContent).not.toContain('Local Mock');
    expect(actions.startSubscriptionLogin).not.toHaveBeenCalled();
  });

  // 【補足】デスクトップ版では、モデル反映（既存セッションありならセッションのモデル切替、無ければ
  // モデル一覧再取得）が完了してから、ダイアログ内に成功画面（data-subscription-success）を表示する。
  // チャットへのメッセージ（onMessage）は出さず、ユーザーが閉じるボタンを押したときだけ onClose する。
  it.each([
    ['en', 'plus', true],
    ['zh-CN', 'pro', false],
  ] as const)(
    'shows desktop success once activation completes (%s, %s)',
    async (language, plan, existingSession) => {
      (window as Window & { __TAURI__?: unknown }).__TAURI__ = {
        core: { invoke: vi.fn() },
      };
      try {
        sessionState.sessionId = existingSession
          ? 'current-session'
          : undefined;
        actions.getSubscriptionConfig.mockResolvedValue({
          enabled: true,
          plansUrl: 'https://plans.example',
        });
        actions.startSubscriptionLogin.mockResolvedValue({
          id: 'paid',
          status: 'ready',
          userInfo: {
            sub: 'user',
            name: 'User',
            email: 'long-account@example.test',
            member_type: plan,
          },
        });
        let finish!: () => void;
        const completion = await openAuth(true, language);
        const synchronize = existingSession
          ? completion.activateSessionSubscriptionModel
          : sessionActions.refreshModels;
        synchronize.mockReturnValue(
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
        );
        await act(async () =>
          document
            .querySelector<HTMLButtonElement>(
              language === 'zh-CN'
                ? 'button[aria-label="Qwen 会员账号"]'
                : 'button[aria-label="Qwen Account with Subscription"]',
            )!
            .click(),
        );
        expect(synchronize).toHaveBeenCalledOnce();
        expect(
          document.querySelector('[data-subscription-success]'),
        ).toBeNull();
        expect(completion.onClose).not.toHaveBeenCalled();
        await act(async () => finish());
        const success = document.querySelector('[data-subscription-success]')!;
        expect(success.textContent).toContain(
          language === 'en' ? 'Signed in successfully' : '登录成功',
        );
        expect(success.textContent).toContain('long-account@example.test');
        expect(success.textContent).toContain(
          plan === 'plus' ? 'Qwen Plus' : 'Qwen Pro',
        );
        expect(success.textContent).toContain('qwen3.8-max');
        expect(completion.onMessage).not.toHaveBeenCalled();
        expect(completion.onClose).not.toHaveBeenCalled();
        await act(async () =>
          document
            .querySelector<HTMLButtonElement>(
              '[role="dialog"] button[aria-label]',
            )!
            .click(),
        );
        expect(completion.onClose).toHaveBeenCalledOnce();
        expect(completion.onMessage).not.toHaveBeenCalled();
        expect(actions.activateSubscription).toHaveBeenCalledOnce();
        expect(actions.signOutSubscription).not.toHaveBeenCalled();
      } finally {
        delete (window as Window & { __TAURI__?: unknown }).__TAURI__;
      }
    },
  );

  // 【補足】無料（free）会員でログインした後に「Switch Provider」を押すと、サインアウトはせずに
  // 進行中のログインフローだけをキャンセルし、全プロバイダーグループの選択画面に戻ることを検証する。
  it('returns purchase switching to all provider groups without signing out', async () => {
    actions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      plansUrl: 'https://plans.example',
    });
    actions.startSubscriptionLogin.mockResolvedValue({
      id: 'free',
      status: 'ready',
      userInfo: {
        sub: 'user',
        name: 'User',
        email: 'free@example.test',
        member_type: 'free',
      },
    });
    actions.cancelSubscriptionLogin.mockResolvedValue(undefined);
    vi.spyOn(window, 'open').mockReturnValue(null);
    await openAuth(true);
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Qwen Account with Subscription"]',
        )!
        .click(),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Switch Provider"]',
        )!
        .click(),
    );
    expect(
      document.querySelector(
        'button[aria-label="Qwen Account with Subscription"]',
      ),
    ).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'Custom',
    );
    expect(actions.cancelSubscriptionLogin).toHaveBeenCalledWith('free');
    expect(actions.signOutSubscription).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
