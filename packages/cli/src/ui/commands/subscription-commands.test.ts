/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { logoutCommand, upgradeCommand } from './subscription-commands.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { AvailableModel } from '@qwen-code/qwen-code-core/models/types.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: Qwen サブスクリプション用スラッシュコマンド `/logout` と `/upgrade`
// （subscription-commands.ts）の単体テスト。主に検証すること:
//   - 未サインイン・別プロバイダー選択時は副作用（サインアウト・ブラウザ起動）なしで案内だけ返す
//   - /logout は資格情報だけを消し、選択中のプロバイダーやモデル・設定ファイルは変えない
//   - リモートのトークン失効（revoke）だけ失敗したら警告付きで完了、ローカル削除失敗ならエラー
//   - 応答中（isIdleRef.current === false）はサインアウトを拒否する
//   - /upgrade はプランページの URL をブラウザで開き、開けない場合も URL を表示する
//   - 中国語 UI の文言

// 【補足】QwenSubscriptionSession とブラウザ起動関数をモックにする。vi.mock のファクトリは
// import より先に実行されるため、参照するスパイは vi.hoisted() で先に作っておく必要がある。
// クラスのモックはフィールドとしてスパイを持たせるので、`new QwenSubscriptionSession()` で
// 何度インスタンス化しても同じスパイが呼ばれる。
const mocks = vi.hoisted(() => ({
  browser: vi.fn(),
  signOut: vi.fn(),
  isSignedIn: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    signOut = mocks.signOut;
    isSignedIn = mocks.isSignedIn;
  },
}));
vi.mock('@qwen-code/qwen-code-core/utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mocks.browser,
}));
// 【補足】既定では「サインイン済み・サインアウト成功・ブラウザ起動成功」の状態から始める。
beforeEach(() => {
  mocks.isSignedIn.mockReset().mockReturnValue(true);
  mocks.browser.mockReset().mockResolvedValue(undefined);
  mocks.signOut.mockReset().mockResolvedValue(undefined);
});

// 【補足】it.each は同じテストを引数違いで複数回実行する（JUnit の @ParameterizedTest 相当）。
// テスト名の `$name` には各コマンドの name プロパティが埋め込まれる。
// 認証方式はサブスクリプションのままでも、サインアウト済みなら両コマンドとも案内だけ返すことを確認する。
it.each([logoutCommand, upgradeCommand])(
  'rejects $name after logout while the subscription model remains selected',
  async (command) => {
    mocks.isSignedIn.mockReturnValue(false);
    expect(await command.action!(memberContext(), '')).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.browser).not.toHaveBeenCalled();
  },
);

// 【補足】「サブスクリプション会員としてログインしている」状態の CommandContext を作るヘルパー。
// config / settings はコマンドが呼ぶ可能性のあるメソッドだけをスパイで持たせ、
// 「呼ばれていないこと」（モデル切替や設定書き換えが起きないこと）を後で検証できるようにしている。
// function 宣言は巻き上げ（hoisting）されるので、定義より上のテストからも呼べる。
function memberContext() {
  return createMockCommandContext({
    services: {
      config: {
        getAuthType: () => 'qwen-subscription',
        clearAuth: vi.fn(),
        setSubscriptionPlan: vi.fn(),
        getBackgroundTaskRegistry: () => ({ abortAll: vi.fn() }),
        getAllConfiguredModels: vi.fn(() => []),
        switchModel: vi.fn().mockResolvedValue(undefined),
        getContentGeneratorConfig: vi.fn(() => undefined),
        isBrowserLaunchSuppressed: () => false,
      },
      settings: {
        isTrusted: true,
        merged: {},
        user: { settings: {} },
        workspace: {
          settings: {
            security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
          },
        },
        forScope: vi.fn(() => ({
          settings: {
            security: { auth: { selectedType: 'qwen-subscription' } },
          },
        })),
        setValue: vi.fn(),
      },
    },
    ui: { isIdleRef: { current: true } },
  });
}

// 【補足】サインアウトの正常系。資格情報の削除（signOut）と契約プラン情報のクリアだけを行い、
// clearAuth・switchModel・settings.setValue は呼ばない（＝プロバイダー/モデル選択は維持）。
// 実行中の /btw（脇道の質問）も中断（cancelBtw）される。成功時は返り値なし（undefined）。
it('signs out without changing the selected provider or model', async () => {
  const context = memberContext();
  expect(await logoutCommand.action!(context, '')).toBeUndefined();
  expect(mocks.signOut).toHaveBeenCalledOnce();
  expect(context.services.config?.clearAuth).not.toHaveBeenCalled();
  expect(context.services.config?.switchModel).not.toHaveBeenCalled();
  expect(context.services.config?.setSubscriptionPlan).toHaveBeenCalledWith(
    undefined,
  );
  expect(context.services.settings.setValue).not.toHaveBeenCalled();
  expect(context.ui.cancelBtw).toHaveBeenCalledOnce();
  expect(context.ui.addItem).not.toHaveBeenCalled();
});

// 【補足】別プロバイダー（Bailian = Alibaba Cloud の DashScope、OpenAI 互換 API）のモデル定義。
// 「他のプロバイダーが設定されていても、サインアウト時に勝手にそちらへ切り替えない」ことを
// 確認するために使う。
const bailianModel: AvailableModel = {
  id: 'qwen3.6-plus',
  label: 'Bailian',
  authType: AuthType.USE_OPENAI,
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  envKey: 'LOGOUT_TEST_BAILIAN_KEY',
};

it('keeps the subscription model even when another provider is configured', async () => {
  const context = memberContext();
  vi.mocked(context.services.config!.getAllConfiguredModels).mockReturnValue([
    bailianModel,
  ]);
  await logoutCommand.action!(context, '');
  expect(context.services.config!.switchModel).not.toHaveBeenCalled();
  expect(context.services.config!.clearAuth).not.toHaveBeenCalled();
  expect(context.services.settings.setValue).not.toHaveBeenCalled();
});

// 【補足】管理者設定などで認証方式が強制（enforcedType）されている場合も、別プロバイダーへ
// 切り替えずにサインアウトだけ完了することを確認する。
it('respects an enforced subscription provider without switching to another provider', async () => {
  const context = memberContext();
  context.services.settings.merged.security = {
    auth: { enforcedType: AuthType.QWEN_SUBSCRIPTION },
  };
  vi.mocked(context.services.config!.getAllConfiguredModels).mockReturnValue([
    bailianModel,
  ]);
  expect(await logoutCommand.action!(context, '')).toBeUndefined();
  expect(context.services.config!.switchModel).not.toHaveBeenCalled();
  expect(context.ui.addItem).not.toHaveBeenCalled();
});

// 【補足】SubscriptionOAuthError の最後の引数 stage が 'revoke'（サーバー側のトークン失効段階）で
// 失敗した場合。ローカルの資格情報は消えているのでサインアウト自体は完了扱いにし、
// 警告メッセージを履歴に追加（addItem）する。
it('finishes local logout even if remote revocation fails', async () => {
  const context = memberContext();
  mocks.signOut.mockRejectedValue(
    new SubscriptionOAuthError(
      'network_error',
      undefined,
      'private-token',
      undefined,
      'revoke',
    ),
  );
  vi.mocked(context.services.config!.getAllConfiguredModels).mockReturnValue([
    bailianModel,
  ]);
  expect(await logoutCommand.action!(context, '')).toBeUndefined();
  expect(context.services.config!.switchModel).not.toHaveBeenCalled();
  expect(context.services.config?.clearAuth).not.toHaveBeenCalled();
  expect(context.ui.addItem).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'warning',
      text: 'You are signed out locally, but the remote session could not be revoked.',
    }),
    expect.any(Number),
  );
});

// 【補足】stage が 'cleanup'（ローカル資格情報の削除段階）で失敗した場合は、まだサインイン状態が
// 残っているので「サインアウトした」と表示せず、/btw 中断などの後始末も行わずにエラーを返す。
it('does not claim logout or clear the runtime when deleting credentials fails', async () => {
  const context = memberContext();
  mocks.signOut.mockRejectedValue(
    new SubscriptionOAuthError(
      'access_denied',
      undefined,
      'private-token',
      undefined,
      'cleanup',
    ),
  );
  expect(await logoutCommand.action!(context, '')).toMatchObject({
    type: 'message',
    messageType: 'error',
  });
  expect(context.services.config?.clearAuth).not.toHaveBeenCalled();
  expect(context.services.settings.setValue).not.toHaveBeenCalled();
  expect(context.ui.addItem).not.toHaveBeenCalled();
  expect(context.ui.cancelBtw).not.toHaveBeenCalled();
});

// 【補足】モデルが応答中（isIdleRef.current = false）は、実行中のリクエストから資格情報を
// 奪わないようサインアウトを拒否して警告を返す。
it('rejects logout while a response is active', async () => {
  const busy = memberContext();
  busy.ui.isIdleRef.current = false;
  expect(await logoutCommand.action!(busy, '')).toMatchObject({
    messageType: 'warning',
  });
  expect(mocks.signOut).not.toHaveBeenCalled();
  expect(busy.services.config?.clearAuth).not.toHaveBeenCalled();
});

it('opens the existing Qwen Code plans page from /upgrade', async () => {
  const context = memberContext();
  const result = await upgradeCommand.action!(context, '');
  expect(mocks.browser).toHaveBeenCalledWith(
    'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli',
  );
  expect(result).toMatchObject({
    type: 'message',
    messageType: 'info',
    content: expect.stringContaining(
      'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli',
    ),
  });
});

// 【補足】ブラウザ起動が抑止されている環境（SSH 接続先など）では起動せず URL を info で表示し、
// 起動に失敗した場合はエラーメッセージに URL を含めて、ユーザーが手動で開けるようにする。
// 内部エラーの文言（'private error'）は表示に漏らさないことも併せて確認している。
it('provides a usable plans URL when browser launch is suppressed or fails', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        isBrowserLaunchSuppressed: () => true,
      },
    },
  });
  expect(await upgradeCommand.action!(context, '')).toMatchObject({
    messageType: 'info',
    content: expect.stringContaining('/?memberPlan=qwen_code'),
  });
  expect(mocks.browser).not.toHaveBeenCalled();
  mocks.browser.mockRejectedValue(new Error('private error'));
  expect(await upgradeCommand.action!(memberContext(), '')).toMatchObject({
    messageType: 'error',
    content:
      'Could not open your browser. Visit https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli',
  });
});

// 【補足】サブスクリプション以外のすべての認証方式（未設定 undefined を含む）で、
// 両コマンドが案内文だけを返し、サインアウト・ブラウザ起動・設定変更などの副作用を一切起こさないこと。
// QWEN_OAUTH（旧来の Qwen OAuth ログイン）もサブスクリプションとは別扱いである点に注意。
it.each([
  undefined,
  AuthType.USE_OPENAI,
  AuthType.USE_OPENAI_RESPONSES,
  AuthType.USE_ANTHROPIC,
  AuthType.USE_GEMINI,
  AuthType.USE_VERTEX_AI,
  AuthType.QWEN_OAUTH,
])(
  'only explains subscription commands for a %s connection without side effects',
  async (authType) => {
    const context = memberContext();
    vi.spyOn(context.services.config!, 'getAuthType').mockReturnValue(authType);

    expect(await logoutCommand.action!(context, '')).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'This connection does not require /logout. Use /auth to switch model providers.',
    });
    expect(await upgradeCommand.action!(context, '')).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'This command is only available with Qwen Subscription login. Use /auth to sign in to Qwen Subscription.',
    });
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.browser).not.toHaveBeenCalled();
    expect(context.services.config?.clearAuth).not.toHaveBeenCalled();
    expect(context.services.settings.setValue).not.toHaveBeenCalled();
    expect(context.ui.cancelBtw).not.toHaveBeenCalled();
  },
);

// 【補足】UI 言語を中国語に切り替え、承認済みの翻訳文言が使われることを確認する。
// try/finally で必ず英語に戻し、他のテストへ言語設定が漏れないようにしている。
it('uses the approved Chinese messages for a non-subscription connection', async () => {
  await setLanguageAsync('zh');
  try {
    const context = createMockCommandContext({
      services: { config: { getAuthType: () => AuthType.USE_OPENAI } },
    });
    expect(await logoutCommand.action!(context, '')).toMatchObject({
      content:
        '当前连接无需通过 /logout 退出。如需切换模型服务，请使用 /auth。',
    });
    expect(await upgradeCommand.action!(context, '')).toMatchObject({
      content:
        '此命令仅适用于 Qwen 订阅登录。如需使用 Qwen 订阅，请通过 /auth 登录。',
    });
  } finally {
    await setLanguageAsync('en');
  }
});
