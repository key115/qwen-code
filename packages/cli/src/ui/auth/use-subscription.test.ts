// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: use-subscription.ts の useSubscription() フックの単体テスト。
// このフックは Qwen 購読（Plus / Pro）サインインの状態機械で、次の流れを管理する:
//   1. デバイス認可フロー（OAuth device authorization）でユーザーコードを取得し、ブラウザで認可ページを開く
//   2. 認可完了後のユーザー情報から会員種別を判定（有料なら ready、無料なら purchase-required）
//   3. purchase-required なら 5 秒ごとに会員状態をポーリング（最大 120 秒）
//   4. ready になったら onActivate（実体は activate-subscription.ts）を自動で 1 回呼ぶ
// 画面側は SubscriptionDialog.tsx。検証の主眼は「キャンセル・アンマウント・アカウント切り替えで
// 古い非同期処理の結果が新しい状態を壊さないこと」「勝手にサインアウトしないこと」「Retry-After を守ること」。
// 用語: 「lifetime（試行の生存期間）」= フック内の 1 回のサインイン試行。props が変わる（rerender）か
// アカウント切り替えで新しい lifetime が始まり、古い lifetime の AbortController は中断される。
// vi.useFakeTimers() で時間を偽装し、advanceTimersByTimeAsync で 5 秒・120 秒などを瞬時に進めている。
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import {
  subscriptionAuthorizationUrl,
  useSubscription,
} from './use-subscription.js';

// 【補足】外部依存の代役:
// - QwenSubscriptionSession（core）: getUserInfo（会員情報取得）/ signIn（デバイス認可）/ signOut（資格情報削除）
// - openBrowserSecurely: 実際にブラウザを開かず、開こうとした URL を記録する
// - i18n の t(): 翻訳せず英語メッセージをそのまま返す（文言の検証を言語設定に依存させない）
const mocks = vi.hoisted(() => ({
  getUserInfo: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  browser: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getUserInfo = mocks.getUserInfo;
    signIn = mocks.signIn;
    signOut = mocks.signOut;
  },
}));
vi.mock('@qwen-code/qwen-code-core/utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mocks.browser,
}));
vi.mock('../../i18n/index.js', () => ({ t: (message: string) => message }));

// 【補足】無料会員のユーザー情報（既定値）。
const free = {
  sub: 'user-1',
  name: 'Test',
  email: 'test@example.invalid',
  member_type: 'free',
};
// 【補足】会員情報（userinfo）照会のネットワークエラーを作るヘルパー。最後の引数は失敗した段階（stage）。
const queryFailure = () =>
  new SubscriptionOAuthError(
    'network_error',
    undefined,
    undefined,
    undefined,
    'userinfo',
  );
// 【補足】デバイス認可レスポンスのサンプル。user_code をブラウザ URL に埋め込み、device_code は URL に出さない。
const device = {
  device_code: 'synthetic-device',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://chat.qwen.ai/device',
  verification_uri_complete: 'https://chat.qwen.ai/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
  expiresAt: Date.now() + 600_000,
};
// 【補足】signIn の振る舞いを「デバイスコードを通知（onDevice）→ 認可完了して info を返す」に設定する。
function authorize(info = free) {
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    return info;
  });
}
// 【補足】各テストの前に偽タイマーへ切り替え、モックと環境変数を初期化する。既定は
// 「無料会員として即座に認可完了」。DEV を消すのは開発モード専用の分岐を通らないようにするため【推測】。
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  vi.stubEnv('QWEN_HOME', '/tmp/subscription-hook-test');
  vi.stubEnv('QWEN_OAUTH_BASE_URL', 'https://auth.qwen.ai');
  vi.stubEnv('QWEN_OAUTH_CLIENT_ID', 'qwen-code-cli');
  mocks.browser.mockResolvedValue(undefined);
  mocks.getUserInfo.mockResolvedValue(free);
  mocks.signOut.mockResolvedValue(undefined);
  authorize();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
// 【補足】保留中の Promise の後続処理（マイクロタスク）を 1 回流して、React の状態更新を確定させる。
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

// 【補足】QWEN_OAUTH_BASE_URL などの環境変数が未設定でも、本番の既定値で OAuth を開始し、
// 本番の認可 URL（client=cli 等のパラメータ付き）をブラウザで開くことを確認する。
it('starts OAuth without environment configuration', async () => {
  vi.stubEnv('QWEN_OAUTH_BASE_URL', undefined);
  vi.stubEnv('QWEN_OAUTH_CLIENT_ID', undefined);
  vi.stubEnv('QWEN_HOME', undefined);
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    return free;
  });
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(mocks.signIn).toHaveBeenCalledOnce();
  expect(mocks.browser).toHaveBeenCalledWith(
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  );
  expect(result.current.state.status).toBe('purchase-required');
  unmount();
});

// 【補足】subscriptionAuthorizationUrl() が user_code だけを URL に入れ、秘密である device_code を含めないこと。
it('uses the production browser URL without exposing the device code', () => {
  expect(subscriptionAuthorizationUrl(device)).toBe(
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  );
});

// 【補足】無料・Lite・未知のプランなど有料でない会員種別では、認可ページだけを開き（プランページは自動で開かない）、
// purchase-required（表示名は先頭大文字化）になって購入待ちポーリングを続けることを確認する。
// 後半: openPlans() でプランページを開く → 5 秒後に 1 回照会 → アンマウントで signal が中断され、
// 以後は時間を進めても照会が増えない（ポーリングが確実に止まる）こと。
it.each([
  ['free', 'Free'],
  ['FREE', 'Free'],
  ['LiTe', 'Lite'],
  ['go', 'Go'],
  ['lite', 'Lite'],
  ['enterprise', 'Enterprise'],
  ['VIP', 'Vip'],
])(
  'opens only authorization for fresh %s membership and keeps polling',
  async (member_type, plan) => {
    mocks.signIn.mockImplementation(async (onDevice) => {
      onDevice(device);
      return { ...free, member_type };
    });
    const { result, unmount } = renderHook(() => useSubscription());
    await flush();
    expect(result.current.email).toBe(free.email);
    expect(result.current.state).toEqual({
      status: 'purchase-required',
      plan,
    });
    expect(result.current.canCheckAgain).toBe(false);
    expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
      'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
    ]);
    act(() => result.current.openPlans());
    expect(mocks.browser).toHaveBeenCalledTimes(2);
    expect(mocks.browser).toHaveBeenLastCalledWith(
      'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli',
    );
    expect(mocks.signIn).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mocks.getUserInfo).toHaveBeenCalledTimes(1);
    const signal: AbortSignal = mocks.signIn.mock.calls[0][1];
    unmount();
    expect(signal.aborted).toBe(true);
    const calls = mocks.getUserInfo.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.getUserInfo).toHaveBeenCalledTimes(calls);
  },
);

// 【補足】suppressBrowserLaunch（ブラウザ自動起動の抑止。SSH 先などを想定）でも認可自体は開始し、
// ユーザーコードを画面表示用に保持することを確認する。
it('requests authorization even when browser auto-opening is suppressed', async () => {
  const { result, unmount } = renderHook(() =>
    useSubscription({ suppressBrowserLaunch: true }),
  );
  await flush();
  expect(mocks.signIn).toHaveBeenCalledOnce();
  expect(mocks.getUserInfo).not.toHaveBeenCalled();
  expect(mocks.browser).not.toHaveBeenCalled();
  expect(result.current.deviceAuth?.user_code).toBe(device.user_code);
  expect(result.current.state.status).toBe('purchase-required');
  unmount();
});

// 【補足】ローカルに保存済みの資格情報があっても、それで会員状態を復元せず、毎回新しい認可を待つことを確認する。
// 認可待ち（waiting）の間は getUserInfo も signOut も onActivate も呼ばれない。
// 認可が完了したら、有料なら ready になって onActivate（signal と認可 URL 付き）が呼ばれる。
it.each(['free', 'plus', 'pro'])(
  'waits for new authorization instead of restoring saved %s membership',
  async (member_type) => {
    mocks.getUserInfo.mockResolvedValue({ ...free, member_type });
    let finish!: (info: typeof free) => void;
    mocks.signIn.mockImplementation((onDevice) => {
      onDevice(device);
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const onActivate = vi.fn().mockResolvedValue(undefined);
    const { result, unmount } = renderHook(() =>
      useSubscription({ onActivate }),
    );
    await flush();
    expect(result.current.state.status).toBe('waiting');
    expect(mocks.getUserInfo).not.toHaveBeenCalled();
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(onActivate).not.toHaveBeenCalled();
    expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
      'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
    ]);
    await act(async () => finish({ ...free, member_type }));
    expect(result.current.state.status).toBe(
      member_type === 'free' ? 'purchase-required' : 'ready',
    );
    expect(mocks.signIn).toHaveBeenCalledOnce();
    if (member_type !== 'free') {
      expect(onActivate).toHaveBeenCalledWith(
        expect.any(AbortSignal),
        'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
      );
    }
    unmount();
  },
);

// 【補足】ダイアログを開き直す（フックを再マウントする）たびに、新しいデバイス認可（別のユーザーコード）を始めること。
it('opens a new device authorization on every explicit entry', async () => {
  mocks.signIn
    .mockImplementationOnce(async (onDevice) => {
      onDevice(device);
      return free;
    })
    .mockImplementationOnce(async (onDevice) => {
      onDevice({ ...device, user_code: 'NEXT-CODE' });
      return free;
    });
  const first = renderHook(() => useSubscription());
  await flush();
  first.unmount();
  const second = renderHook(() => useSubscription());
  await flush();
  expect(mocks.signIn).toHaveBeenCalledTimes(2);
  expect(mocks.getUserInfo).not.toHaveBeenCalled();
  expect(mocks.signOut).not.toHaveBeenCalled();
  expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
    'https://chat.qwen.ai/authorize?user_code=NEXT-CODE&client=cli&entry=qwen_code&paywallScene=cli',
  ]);
  second.unmount();
});

// 【補足】「別のアカウントを使う」（switchAccount）の手順を検証する:
//   1. 連打しても signOut は 1 回だけ、古い試行の signal は中断、表示は waiting に戻りメール・コードも消える
//   2. signOut（資格情報の削除）が終わるまでは新しい認可を始めない（古い資格情報で照会もしない）
//   3. 削除完了後に新しいデバイス認可を始め、（抑止されていなければ）新しい URL をブラウザで開く
//   4. 新アカウントが Pro なら ready になり、onActivate が 1 回呼ばれる
it.each([false, true])(
  'clears credentials before authorizing another account (suppressBrowserLaunch=%s)',
  async (suppressBrowserLaunch) => {
    mocks.getUserInfo.mockResolvedValue(null);
    let finishCleanup!: () => void;
    mocks.signOut.mockReturnValue(
      new Promise<void>((resolve) => {
        finishCleanup = resolve;
      }),
    );
    let finishLogin!: (info: typeof free) => void;
    mocks.signIn
      .mockImplementationOnce(async (onDevice) => {
        onDevice(device);
        return free;
      })
      .mockImplementationOnce((onDevice) => {
        onDevice({ ...device, user_code: 'NEXT-CODE' });
        return new Promise((resolve) => {
          finishLogin = resolve;
        });
      });
    const onActivate = vi.fn().mockResolvedValue(undefined);
    const hook = renderHook(() =>
      useSubscription({ suppressBrowserLaunch, onActivate }),
    );
    await flush();
    const oldSignal = mocks.signIn.mock.calls[0][1] as AbortSignal;
    act(() => {
      void hook.result.current.switchAccount();
      void hook.result.current.switchAccount();
    });
    expect(mocks.signOut).toHaveBeenCalledOnce();
    expect(oldSignal.aborted).toBe(true);
    expect(hook.result.current.state.status).toBe('waiting');
    expect(hook.result.current.deviceAuth).toBeUndefined();
    expect(hook.result.current.email).toBe('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mocks.getUserInfo).not.toHaveBeenCalled();
    expect(mocks.signIn).toHaveBeenCalledOnce();
    await act(async () => finishCleanup());
    expect(mocks.signIn).toHaveBeenCalledTimes(2);
    expect(hook.result.current.deviceAuth?.verification_uri_complete).toContain(
      'user_code=NEXT-CODE',
    );
    if (suppressBrowserLaunch) expect(mocks.browser).not.toHaveBeenCalled();
    else
      expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
        'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
        'https://chat.qwen.ai/authorize?user_code=NEXT-CODE&client=cli&entry=qwen_code&paywallScene=cli',
      ]);
    await act(async () =>
      finishLogin({ ...free, email: 'next@example.test', member_type: 'pro' }),
    );
    expect(hook.result.current.email).toBe('next@example.test');
    expect(hook.result.current.state).toEqual({ status: 'ready', plan: 'Pro' });
    expect(onActivate).toHaveBeenCalledOnce();
    hook.unmount();
  },
);

// 【補足】アカウント切り替えの資格情報削除（signOut）が終わる前に、キャンセル・アンマウント・新しい lifetime
// （props 変更による再開始）が起きた場合、遅れて削除が完了しても、照会・ブラウザ起動・サインインを
// 新たに始めないことを確認する（古い処理が新しい状態を乗っ取らない）。
it.each(['cancel', 'unmount', 'new lifetime'] as const)(
  'ignores late account cleanup after %s',
  async (action) => {
    let finish!: () => void;
    mocks.signOut.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const hook = renderHook(
      ({ suppressBrowserLaunch }) => useSubscription({ suppressBrowserLaunch }),
      { initialProps: { suppressBrowserLaunch: false } },
    );
    await flush();
    act(() => {
      void hook.result.current.switchAccount();
    });
    if (action === 'cancel') act(() => hook.result.current.cancel());
    else if (action === 'unmount') hook.unmount();
    else {
      hook.rerender({ suppressBrowserLaunch: true });
      await flush();
    }
    const signIns = mocks.signIn.mock.calls.length;
    const queries = mocks.getUserInfo.mock.calls.length;
    const opened = mocks.browser.mock.calls.length;
    await act(async () => finish());
    expect(mocks.getUserInfo).toHaveBeenCalledTimes(queries);
    expect(mocks.browser).toHaveBeenCalledTimes(opened);
    expect(mocks.signIn).toHaveBeenCalledTimes(signIns);
    if (action !== 'unmount') hook.unmount();
  },
);

// 【補足】切り替え処理の完了直後にキャンセルした場合も、キューに残った新しいサインインが再開されないこと。
it('does not restart a queued account switch after cancel', async () => {
  let finish!: () => void;
  mocks.signOut.mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  mocks.getUserInfo.mockResolvedValueOnce(free).mockResolvedValue(null);
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    return free;
  });
  const hook = renderHook(() => useSubscription());
  await flush();
  const opened = mocks.browser.mock.calls.length;
  let switching!: Promise<void>;
  act(() => {
    switching = hook.result.current.switchAccount();
  });
  await act(async () => {
    finish();
    await switching;
    hook.result.current.cancel();
  });
  expect(mocks.getUserInfo).not.toHaveBeenCalled();
  expect(mocks.signIn).toHaveBeenCalledOnce();
  expect(mocks.browser).toHaveBeenCalledTimes(opened);
  hook.unmount();
});

// 【補足】切り替え時の資格情報削除が失敗した場合（ローカル削除の失敗 / サーバー側の失効の失敗）、
// エラーを表示したままにし、新しい認可を始めないことを確認する。
it.each(['cleanup', 'revoke'] as const)(
  'keeps account-switch %s failures visible without starting authorization',
  async (stage) => {
    mocks.signOut.mockRejectedValue(
      new SubscriptionOAuthError(
        'credentials_error',
        undefined,
        undefined,
        undefined,
        stage,
      ),
    );
    const hook = renderHook(() => useSubscription());
    await flush();
    await act(async () => {
      await hook.result.current.switchAccount();
    });
    expect(hook.result.current.state).toMatchObject({
      status: 'error',
      message: expect.stringContaining(
        stage === 'cleanup'
          ? 'remove local Qwen credentials'
          : 'signed out locally',
      ),
    });
    expect(mocks.signIn).toHaveBeenCalledOnce();
    expect(mocks.getUserInfo).not.toHaveBeenCalled();
    hook.unmount();
  },
);

// 【補足】旧アカウントの会員照会が進行中にアカウントを切り替えた場合、その照会の signal は中断され、
// 遅れて結果（pro）が返ってきても新しい試行の状態（waiting）を上書きしないこと。
it('ignores a late old membership query after switching accounts', async () => {
  let finishQuery!: (info: typeof free) => void;
  mocks.getUserInfo
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishQuery = resolve;
      }),
    )
    .mockResolvedValue(null);
  mocks.signIn
    .mockImplementationOnce(async (onDevice) => {
      onDevice(device);
      return free;
    })
    .mockImplementation((onDevice) => {
      onDevice({ ...device, user_code: 'NEXT-CODE' });
      return new Promise(() => {});
    });
  const hook = renderHook(() => useSubscription());
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  const signal = mocks.getUserInfo.mock.calls[0][0] as AbortSignal;
  await act(async () => {
    await hook.result.current.switchAccount();
  });
  expect(signal.aborted).toBe(true);
  await act(async () => finishQuery({ ...free, member_type: 'pro' }));
  expect(hook.result.current.state.status).toBe('waiting');
  expect(hook.result.current.deviceAuth?.verification_uri_complete).toContain(
    'NEXT-CODE',
  );
  hook.unmount();
});

// 【補足】旧アカウントで 429（Retry-After 60 秒）を受けていても、切り替え（資格情報削除の成功）後は
// その待ち時間を引き継がず、新アカウントの照会はすぐ再試行できることを確認する。
it('discards the previous account cooldown after successful cleanup', async () => {
  mocks.signIn
    .mockImplementationOnce(async (onDevice) => {
      onDevice(device);
      return free;
    })
    .mockRejectedValueOnce(queryFailure());
  mocks.getUserInfo
    .mockRejectedValueOnce(
      new SubscriptionOAuthError(
        'rate_limited',
        429,
        undefined,
        60_000,
        'userinfo',
      ),
    )
    .mockResolvedValue(free);
  const hook = renderHook(() => useSubscription());
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(hook.result.current.canCheckAgain).toBe(true);
  await act(async () => {
    await hook.result.current.switchAccount();
  });
  expect(hook.result.current.state.status).toBe('query-error');
  await act(async () => hook.result.current.checkAgain());
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(2);
  expect(hook.result.current.state.status).toBe('purchase-required');
  hook.unmount();
});

// 【補足】購入待ちの自動ポーリングは 120 秒で止まり、以後は手動の再確認（checkAgain）のみ。
// checkAgain を連打しても照会は 1 回だけ（多重実行防止）で、結果メッセージが表示されることを確認する。
it('stops automatic polling at 120 seconds and allows a single manual query', async () => {
  const { result, unmount } = renderHook(() =>
    useSubscription({ suppressBrowserLaunch: true }),
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(result.current.canCheckAgain).toBe(true);
  const calls = mocks.getUserInfo.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(calls);
  await act(async () => {
    result.current.checkAgain();
    result.current.checkAgain();
  });
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(calls + 1);
  expect(result.current.state).toMatchObject({
    canCheckAgain: true,
    message: expect.stringContaining('No active Plus or Pro'),
  });
  unmount();
});

// 【補足】ポーリング中の照会が失敗したら自動ポーリングを止めて手動再確認を促す。その後の再確認で
// Pro を確認できたら、再認可（signIn のやり直し）なしで ready になることを確認する。
it('stops on query failure, then can discover a purchased plan without reauthorizing', async () => {
  mocks.getUserInfo
    .mockRejectedValueOnce(queryFailure())
    .mockResolvedValue({ ...free, member_type: 'pro' });
  const { result, unmount } = renderHook(() =>
    useSubscription({ suppressBrowserLaunch: true }),
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(result.current.canCheckAgain).toBe(true);
  expect(result.current.state).toMatchObject({
    message: expect.stringContaining(
      "Couldn't check your subscription status. Please try again.",
    ),
  });
  await act(async () => {
    result.current.checkAgain();
  });
  expect(result.current.state).toEqual({ status: 'ready', plan: 'Pro' });
  expect(mocks.signIn).toHaveBeenCalledOnce();
  unmount();
});

// 【補足】未知の会員種別もサーバーが返した名前（先頭大文字化）で表示する。
it('displays an unknown membership by its returned name', async () => {
  authorize({ ...free, member_type: 'unknown' });
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state).toEqual({
    status: 'purchase-required',
    plan: 'Unknown',
  });
  unmount();
});

// 【補足】保存済みのリフレッシュトークンが失効していても（getUserInfo が invalid_grant）、
// 明示的なサインインはその影響を受けず、新しい認可で ready になることを確認する。
it('does not let stale saved refresh credentials block explicit authorization', async () => {
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    return { ...free, member_type: 'pro' };
  });
  mocks.getUserInfo.mockRejectedValue(
    new SubscriptionOAuthError(
      'invalid_grant',
      400,
      undefined,
      undefined,
      'refresh',
    ),
  );
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state).toEqual({
    status: 'ready',
    plan: 'Pro',
  });
  expect(mocks.signIn).toHaveBeenCalledOnce();
  expect(mocks.getUserInfo).not.toHaveBeenCalled();
  expect(mocks.browser).toHaveBeenCalledWith(
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  );
  unmount();
});

// 【補足】デバイスコードの有効期限切れ（expired_token）では画面を離れず timeout 状態を表示する。
it('shows timeout instead of navigating away when the device code expires', async () => {
  mocks.getUserInfo.mockResolvedValue(null);
  mocks.signIn.mockRejectedValue(new SubscriptionOAuthError('expired_token'));
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state.status).toBe('timeout');
  unmount();
});

// 【補足】キャンセルはポーリングを止める（signal 中断・以後照会しない）だけで、サインアウトはしない。
it('cancels membership polling without signing out', async () => {
  const { result, unmount } = renderHook(() =>
    useSubscription({ suppressBrowserLaunch: true }),
  );
  await flush();
  const signal: AbortSignal = mocks.signIn.mock.calls[0][1];
  act(() => result.current.cancel());
  expect(signal.aborted).toBe(true);
  expect(mocks.signOut).not.toHaveBeenCalled();
  const calls = mocks.getUserInfo.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150_000);
  });
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(calls);
  unmount();
});

// 【補足】手動再確認の照会中にキャンセルした場合も、その照会の signal を中断し、サインアウトはしない。
// mockImplementationOnce で「abort されたら reject する」照会を作り、中断が伝わることを確認している。
it('cancels a pending manual membership query without signing out', async () => {
  mocks.getUserInfo.mockRejectedValueOnce(queryFailure());
  const { result, unmount } = renderHook(() =>
    useSubscription({ suppressBrowserLaunch: true }),
  );
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  mocks.getUserInfo.mockImplementationOnce(
    (signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  act(() => result.current.checkAgain());
  expect(result.current.checking).toBe(true);
  await act(async () => result.current.cancel());
  expect(mocks.signOut).not.toHaveBeenCalled();
  expect((mocks.getUserInfo.mock.calls.at(-1)![0] as AbortSignal).aborted).toBe(
    true,
  );
  unmount();
});

// 【補足】認可直後の最初の会員照会が失敗した場合は query-error を表示し、ブラウザ（プランページ）は開かない。
// 再確認で保存済み資格情報から無料会員と分かったら購入待ちに入るが、その場合もプランページを自動で開かない。
// エラー詳細（'private detail'）を画面に出さないことも【推測】意図している。
it('recovers a first userinfo failure using saved credentials and starts purchase waiting only after confirmation', async () => {
  mocks.getUserInfo.mockResolvedValue(free);
  mocks.signIn.mockRejectedValue(
    new SubscriptionOAuthError(
      'network_error',
      undefined,
      'private detail',
      undefined,
      'userinfo',
    ),
  );
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state.status).toBe('query-error');
  expect(mocks.browser).not.toHaveBeenCalled();
  act(() => result.current.checkAgain());
  await flush();
  expect(result.current.state).toEqual({
    status: 'purchase-required',
    plan: 'Free',
  });
  expect(mocks.signIn).toHaveBeenCalledTimes(1);
  expect(mocks.browser).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(result.current.canCheckAgain).toBe(true);
  expect(mocks.browser).not.toHaveBeenCalled();
  unmount();
});

// 【補足】最初の照会失敗 → 再確認で購入待ちに入っても、ブラウザで開くのは最初の認可ページ 1 回だけ。
it('does not reopen plans when the first membership query after authorization is retried', async () => {
  mocks.getUserInfo.mockResolvedValue(free);
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    throw new SubscriptionOAuthError(
      'network_error',
      undefined,
      undefined,
      undefined,
      'userinfo',
    );
  });
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state.status).toBe('query-error');
  act(() => result.current.checkAgain());
  await flush();
  expect(result.current.state.status).toBe('purchase-required');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(2);
  expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  ]);
  unmount();
});

// 【補足】トークン交換（exchange）段階の invalid_grant は「認可を完了できなかった」と表示し、
// リフレッシュ段階の「資格情報が無効になった」とは区別する。サーバーの詳細文言（秘密を含みうる）は表示しない。
it('keeps exchange invalid_grant distinct from refresh session expiry', async () => {
  mocks.getUserInfo.mockResolvedValue(null);
  mocks.signIn.mockRejectedValue(
    new SubscriptionOAuthError(
      'invalid_grant',
      400,
      'synthetic-secret',
      undefined,
      'exchange',
    ),
  );
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  expect(result.current.state).toMatchObject({
    status: 'error',
    message: expect.stringContaining('Could not complete authorization'),
  });
  expect(JSON.stringify(result.current.state)).not.toContain(
    'credentials are no longer valid',
  );
  expect(JSON.stringify(result.current.state)).not.toContain(
    'synthetic-secret',
  );
  unmount();
});

// 【補足】429 で Retry-After（60 秒）を受けたら、その時刻までは手動再確認しても照会を送らない。
// 60 秒経過後の再確認で Plus を確認し ready になることを確認する。
it('does not repeat a membership request before Retry-After, then recovers', async () => {
  mocks.getUserInfo
    .mockRejectedValueOnce(
      new SubscriptionOAuthError(
        'rate_limited',
        429,
        undefined,
        60_000,
        'userinfo',
      ),
    )
    .mockResolvedValue({ ...free, member_type: 'plus' });
  const { result, unmount } = renderHook(() => useSubscription());
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  act(() => {
    result.current.checkAgain();
    result.current.checkAgain();
  });
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    result.current.checkAgain();
  });
  expect(result.current.state).toEqual({ status: 'ready', plan: 'Plus' });
  unmount();
});

// 【補足】有料会員なら自動で有効化（onActivate）を呼び、失敗したらエラーを connectionError に表示、
// connect()（Retry ボタン）で再実行して成功すればエラーが消えることを確認する。
it('activates a paid account, displays activation errors, and permits retry', async () => {
  authorize({ ...free, member_type: 'pro' });
  const onActivate = vi
    .fn()
    .mockRejectedValueOnce(new Error('model configuration failed'))
    .mockResolvedValue(undefined);
  const hook = renderHook(() => useSubscription({ onActivate }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(hook.result.current.state.status).toBe('ready');
  expect(onActivate).toHaveBeenCalledTimes(1);
  expect(hook.result.current.connectionError).toBe(
    'model configuration failed',
  );
  await act(async () => {
    await hook.result.current.connect();
  });
  expect(hook.result.current.connectionError).toBeUndefined();
  expect(onActivate).toHaveBeenCalledTimes(2);
  hook.unmount();
});

// 【補足】有効化でサーバーから 429（Retry-After 30 秒）が返ったら、そのメッセージを表示し続け、
// 30 秒経つまでは connect() しても onActivate を呼ばないことを確認する。
it('retains backend activation errors and observes Retry-After in the CLI', async () => {
  authorize({ ...free, member_type: 'pro' });
  const onActivate = vi
    .fn()
    .mockRejectedValue(
      new SubscriptionOAuthError(
        'rate_limited',
        429,
        'Please wait before trying again.',
        30_000,
      ),
    );
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  expect(hook.result.current.connectionError).toBe(
    'Please wait before trying again.',
  );
  await act(async () => {
    await hook.result.current.connect();
  });
  expect(onActivate).toHaveBeenCalledOnce();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
    await hook.result.current.connect();
  });
  expect(onActivate).toHaveBeenCalledTimes(2);
  hook.unmount();
});

// 【補足】有効化中にリフレッシュトークン失効が起きたら error 状態にするが、勝手に再サインイン（signIn）はしない。
it('leaves CLI readiness on activation refresh expiry without implicitly signing in', async () => {
  authorize({ ...free, member_type: 'pro' });
  const onActivate = vi
    .fn()
    .mockRejectedValue(
      new SubscriptionOAuthError(
        'invalid_grant',
        400,
        undefined,
        undefined,
        'refresh',
      ),
    );
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  expect(hook.result.current.state).toMatchObject({
    status: 'error',
    message: expect.stringContaining('credentials are no longer valid'),
  });
  expect(mocks.signIn).toHaveBeenCalledOnce();
  hook.unmount();
});

// 【補足】新たに認可された有料会員は、会員種別の大文字小文字に関係なく自動で 1 回だけ有効化される。
// rerender（再レンダー）しても再実行されないこと。
it.each(['plus', 'pro', 'PLUS', 'Pro', 'pLuS'] as const)(
  'automatically activates newly authorized %s membership once',
  async (member_type) => {
    authorize({ ...free, member_type });
    const onActivate = vi.fn().mockResolvedValue(undefined);
    const hook = renderHook(() => useSubscription({ onActivate }));
    await flush();
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
    );
    hook.rerender();
    await flush();
    expect(onActivate).toHaveBeenCalledTimes(1);
    hook.unmount();
  },
);

// 【補足】購入待ちポーリングで有料会員を確認したら自動で有効化する。
it('automatically activates after purchase polling confirms membership', async () => {
  mocks.getUserInfo.mockResolvedValue({ ...free, member_type: 'pro' });
  const onActivate = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  expect(onActivate).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(onActivate).toHaveBeenCalledTimes(1);
  hook.unmount();
});

// 【補足】認可直後に有料と分かった場合、ブラウザは認可ページの 1 回だけ開き、有効化は 1 回呼ばれる。
it('automatically activates a newly authorized paid account', async () => {
  mocks.signIn.mockImplementation(async (onDevice) => {
    onDevice(device);
    return { ...free, member_type: 'pro' };
  });
  const onActivate = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  expect(mocks.signIn).toHaveBeenCalledOnce();
  expect(onActivate).toHaveBeenCalledWith(
    expect.any(AbortSignal),
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  );
  expect(onActivate).toHaveBeenCalledOnce();
  expect(mocks.browser.mock.calls.map(([url]) => url)).toEqual([
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  ]);
  hook.unmount();
});

// 【補足】最初の会員照会が失敗 → 手動再確認で Plus と分かった場合も、自動で有効化する。
it('automatically activates after a failed initial membership query is retried', async () => {
  mocks.signIn.mockImplementationOnce(async (onDevice) => {
    onDevice(device);
    throw queryFailure();
  });
  mocks.getUserInfo.mockResolvedValue({ ...free, member_type: 'plus' });
  const onActivate = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  expect(hook.result.current.state.status).toBe('query-error');
  expect(onActivate).not.toHaveBeenCalled();
  await act(async () => {
    hook.result.current.checkAgain();
    await Promise.resolve();
  });
  expect(onActivate).toHaveBeenCalledOnce();
  expect(onActivate).toHaveBeenCalledWith(
    expect.any(AbortSignal),
    'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=cli&entry=qwen_code&paywallScene=cli',
  );
  expect(hook.result.current.connectionError).toBeUndefined();
  hook.unmount();
});

// 【補足】ポーリング失敗後の手動再確認で Pro と分かった場合も、自動で有効化する。
it('automatically activates when manual purchase recovery confirms Pro', async () => {
  mocks.getUserInfo
    .mockRejectedValueOnce(queryFailure())
    .mockResolvedValue({ ...free, member_type: 'pro' });
  const onActivate = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(() => useSubscription({ onActivate }));
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(hook.result.current.canCheckAgain).toBe(true);
  expect(onActivate).not.toHaveBeenCalled();
  await act(async () => {
    hook.result.current.checkAgain();
    await Promise.resolve();
  });
  expect(onActivate).toHaveBeenCalledOnce();
  hook.unmount();
});

// 【補足】onActivate は最新の props の関数を使う（first ではなく latest が呼ばれる）。
// 自動有効化は 1 回だけで、失敗後にコールバックが差し替わっても時間経過で勝手に再試行せず、
// connect() で明示的に再試行したときだけ新しい retry が呼ばれることを確認する。
it('reads the latest activation callback without retrying automatically on rerenders', async () => {
  let confirm!: (info: typeof free) => void;
  mocks.signIn.mockReturnValue(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  const first = vi.fn().mockResolvedValue(undefined);
  const latest = vi.fn().mockRejectedValue(new Error('activation failed'));
  const retry = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(({ onActivate }) => useSubscription({ onActivate }), {
    initialProps: { onActivate: first },
  });
  hook.rerender({ onActivate: latest });
  await act(async () => confirm({ ...free, member_type: 'pro' }));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  expect(hook.result.current.connectionError).toBe('activation failed');
  hook.rerender({ onActivate: retry });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(retry).not.toHaveBeenCalled();
  await act(async () => {
    await hook.result.current.connect();
  });
  expect(retry).toHaveBeenCalledOnce();
  hook.unmount();
});

// 【補足】有効化の処理中にキャンセル / アンマウントすると、onActivate に渡した signal が中断される。
// 遅れて有効化処理が戻ってきても成功扱いにせず（completed が呼ばれない）、エラー表示も出さないこと。
it.each(['cancel', 'unmount'] as const)(
  'stops pending activation on %s and suppresses a late success',
  async (action) => {
    authorize({ ...free, member_type: 'pro' });
    let finish!: () => void;
    let signal!: AbortSignal;
    const completed = vi.fn();
    const onActivate = vi.fn(async (owner: AbortSignal) => {
      signal = owner;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      owner.throwIfAborted();
      completed();
    });
    const hook = renderHook(() => useSubscription({ onActivate }));
    await flush();
    expect(hook.result.current.connecting).toBe(true);
    act(() => {
      if (action === 'cancel') hook.result.current.cancel();
      else hook.unmount();
    });
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(completed).not.toHaveBeenCalled();
    expect(hook.result.current.connectionError).toBeUndefined();
    if (action === 'cancel') hook.unmount();
  },
);

// 【補足】前の lifetime で有料確認・有効化（失敗）した後、props 変更で新しい lifetime が始まった場合、
// 前の確認結果を使って有効化せず、新しい認可で有料が確認されたときに初めて 2 回目の有効化をする。
it('does not activate a new lifetime from the previous paid confirmation', async () => {
  authorize({ ...free, member_type: 'pro' });
  let confirm!: (info: typeof free) => void;
  const onActivate = vi.fn().mockRejectedValue(new Error('offline'));
  const hook = renderHook(
    ({ suppressBrowserLaunch }) =>
      useSubscription({ suppressBrowserLaunch, onActivate }),
    { initialProps: { suppressBrowserLaunch: false } },
  );
  await flush();
  expect(onActivate).toHaveBeenCalledOnce();
  mocks.signIn.mockReturnValue(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  hook.rerender({ suppressBrowserLaunch: true });
  await flush();
  expect(hook.result.current.state.status).toBe('waiting');
  expect(onActivate).toHaveBeenCalledOnce();
  await act(async () => confirm({ ...free, member_type: 'pro' }));
  expect(onActivate).toHaveBeenCalledTimes(2);
  hook.unmount();
});

// 【補足】多重実行防止フラグ（busy）の取り扱いの回帰テスト。古い lifetime の有効化が後から終わっても、
// 新しい lifetime で実行中の会員照会のガードを解除してはいけない（解除すると checkAgain で照会が二重に走る）。
it('does not let an old activation release a new lifetime membership-query guard', async () => {
  let finishOldActivation!: () => void;
  let confirmNewMembership!: (info: typeof free) => void;
  mocks.signIn
    .mockResolvedValueOnce({ ...free, member_type: 'pro' })
    .mockRejectedValueOnce(queryFailure());
  mocks.getUserInfo.mockReturnValueOnce(
    new Promise((resolve) => {
      confirmNewMembership = resolve;
    }),
  );
  const onActivate = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishOldActivation = resolve;
      }),
    )
    .mockResolvedValue(undefined);
  const hook = renderHook(
    ({ suppressBrowserLaunch }) =>
      useSubscription({ suppressBrowserLaunch, onActivate }),
    { initialProps: { suppressBrowserLaunch: false } },
  );
  await flush();
  expect(onActivate).toHaveBeenCalledOnce();
  hook.rerender({ suppressBrowserLaunch: true });
  await flush();
  expect(hook.result.current.state.status).toBe('query-error');
  act(() => hook.result.current.checkAgain());
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(1);
  await act(async () => finishOldActivation());
  act(() => hook.result.current.checkAgain());
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(1);
  expect(hook.result.current.checking).toBe(true);
  await act(async () => confirmNewMembership({ ...free, member_type: 'pro' }));
  expect(onActivate).toHaveBeenCalledTimes(2);
  hook.unmount();
});

// 【補足】上と同様に、古い lifetime の会員照会が後から終わっても、新しい lifetime の照会ガードを解除しないこと。
// 新しい照会の結果だけが状態（ready）に反映されることを確認する。
it('does not let an old membership query release a new lifetime query guard', async () => {
  let confirmOld!: (info: typeof free) => void;
  let confirmNew!: (info: typeof free) => void;
  mocks.signIn.mockRejectedValue(queryFailure());
  mocks.getUserInfo
    .mockReturnValueOnce(
      new Promise((resolve) => {
        confirmOld = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        confirmNew = resolve;
      }),
    );
  const hook = renderHook(
    ({ suppressBrowserLaunch }) => useSubscription({ suppressBrowserLaunch }),
    { initialProps: { suppressBrowserLaunch: false } },
  );
  await flush();
  act(() => hook.result.current.checkAgain());
  hook.rerender({ suppressBrowserLaunch: true });
  await flush();
  act(() => hook.result.current.checkAgain());
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(2);
  await act(async () => confirmOld({ ...free, member_type: 'pro' }));
  act(() => hook.result.current.checkAgain());
  expect(mocks.getUserInfo).toHaveBeenCalledTimes(2);
  await act(async () => confirmNew({ ...free, member_type: 'pro' }));
  expect(hook.result.current.state.status).toBe('ready');
  hook.unmount();
});
