/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runNativeSubscriptionAction,
  type NativeSubscriptionActionOptions,
} from './native-subscription-auth.js';

// 【補足】このファイルの役割: runNativeSubscriptionAction()（handlers/native-subscription-auth.ts）の単体テスト。
// この関数は Qwen サブスクリプション（有料プラン）アカウントの「ログアウト（logout）」と
// 「アップグレード（upgrade: 料金プランページをブラウザで開く）」を、VS Code ネイティブの QuickPick で実行する。
// 呼び出し元は providers/WebViewProvider.ts（AuthMessageHandler 経由で 'logout' / 'upgrade' を受けたとき）。
// 主な検証観点:
//   - 未サインイン / 機能無効 / 別モデル使用中なら何もせず 'unavailable' を返す
//   - 非同期の確認中に状態が変わったり、呼び出し元が中断（AbortSignal）した場合に誤って操作しない（競合対策）
//   - 通信失敗時の Retry、429 の Retry-After 待ち、ログに秘密情報（トークン）を出さないこと
// 【補足】モック:
//   - vscode.window.createQuickPick → 下の Picker クラス（本物の QuickPick の最小限の代用品）を返す
//   - vscode.env.openExternal → 外部ブラウザを開く API。既定で「開けた（true）」を返す
//   - logger.warn → ログ内容（秘密情報が混ざらないか）を検査するための spy
const mocks = vi.hoisted(() => ({
  createQuickPick: vi.fn(),
  openExternal: vi.fn(async (_url: string) => true),
  warn: vi.fn(),
}));
vi.mock('vscode', () => ({
  window: { createQuickPick: mocks.createQuickPick },
  env: { openExternal: mocks.openExternal },
  Uri: { parse: (url: string) => url },
  QuickPickItemKind: { Separator: -1 },
}));

vi.mock('../../utils/logger.js', () => ({ logger: { warn: mocks.warn } }));

// 【補足】QuickPick の偽物。テストから操作しやすいよう次の機能を持つ:
//   - items / selectedItems / busy などのプロパティは、実装側が書き込んだ値をそのまま保持する
//   - onDidAccept / onDidHide でコールバックを Set に登録し、dispose で解除できる（イベント購読の再現）
//   - select(label): 該当ラベルの項目を選択状態にし、accept コールバックを呼ぶ＝ユーザーが選んで Enter した操作
//   - hide(): hide コールバックを呼ぶ＝ユーザーが Esc などでピッカーを閉じた操作
//   - status(): 区切り（kind === -1）項目のラベルを連結して返す。実装は状態メッセージ
//     （「確認中…」「プランページを開いた」等）を区切り行として表示するので、それを読み取るためのもの
class Picker {
  title = '';
  placeholder = '';
  value = '';
  busy = false;
  ignoreFocusOut = false;
  items: Array<{
    label: string;
    value: string;
    kind?: number;
    detail?: string;
  }> = [];
  selectedItems: Array<{ label: string; value: string }> = [];
  accepts = new Set<() => void>();
  hides = new Set<() => void>();
  show = vi.fn();
  hide = vi.fn(() => this.hides.forEach((callback) => callback()));
  dispose = vi.fn();
  status() {
    return this.items
      .filter((item) => item.kind === -1)
      .map((item) => item.label)
      .join('\n');
  }
  onDidAccept(callback: () => void) {
    this.accepts.add(callback);
    return { dispose: () => this.accepts.delete(callback) };
  }
  onDidHide(callback: () => void) {
    this.hides.add(callback);
    return { dispose: () => this.hides.delete(callback) };
  }
  select(label: string) {
    const item = this.items.find((item) => item.label === label);
    expect(item, `native item ${label}`).toBeDefined();
    this.selectedItems = [item!];
    [...this.accepts].forEach((callback) => callback());
  }
}

// 【補足】テストごとの準備一式を作る関数（fixture）。
//   - transport: デーモンとの通信（getSubscriptionConfig / signOutSubscription）のモック。既定は
//     「機能有効・サインイン済み・plansUrl あり」と「サインアウト成功」
//   - owner: 呼び出し元を表す AbortController。owner.abort() で「ワークスペースが切り替わった」等の中断を再現する
//   - isSubscriptionModel: 現在のモデルがサブスクリプション用か。既定は true
//   - run(action): 上記を渡して runNativeSubscriptionAction を実行し、結果の Promise を返す
// 【補足】`NativeSubscriptionActionOptions['transport']` は型のプロパティの型を取り出すインデックスアクセス型。
type Transport = NativeSubscriptionActionOptions['transport'];
function fixture() {
  const picker = new Picker();
  mocks.createQuickPick.mockReturnValue(picker);
  const owner = new AbortController();
  const transport = {
    getSubscriptionConfig: vi
      .fn<Transport['getSubscriptionConfig']>()
      .mockResolvedValue({
        enabled: true,
        signedIn: true,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
      }),
    signOutSubscription: vi
      .fn<Transport['signOutSubscription']>()
      .mockResolvedValue(undefined),
  };
  const isSubscriptionModel = vi.fn().mockResolvedValue(true);
  return {
    picker,
    owner,
    transport,
    isSubscriptionModel,
    run: (action: NativeSubscriptionActionOptions['action']) =>
      runNativeSubscriptionAction({
        transport,
        signal: owner.signal,
        action,
        isSubscriptionModel,
      }),
  };
}
// 【補足】偽タイマー（fake timers）を 0 ミリ秒進めつつ、溜まっている Promise の後続処理（マイクロタスク）を
// 実行させる。非同期処理が「次の待ち」まで進むのを待つためのヘルパー。
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

// 【補足】各テストでモック履歴をリセットし、偽タイマーを有効にする（リトライ待ちの delay を即座に進められるように）。
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('native subscription authentication', () => {
  // 【補足】「モデル確認（isSubscriptionModel）の完了を待っている間にサインアウトされた」という競合を再現する。
  // 1. isSubscriptionModel を未解決の Promise にして処理を途中で止める
  // 2. その間に getSubscriptionConfig の返り値を「未サインイン」に変える
  // 3. finish(true) でモデル確認を完了させる
  // → 実装がモデル確認後にログイン状態を取り直して再確認し、'unavailable' で終わること
  //   （ブラウザを開かず、サインアウトも呼ばないこと）を検証する。古い状態のまま操作しないための確認。
  it.each(['logout', 'upgrade'] as const)(
    'rechecks login after the %s model query completes',
    async (action) => {
      const f = fixture();
      let finish!: (value: boolean) => void;
      f.isSubscriptionModel.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
      );
      const result = f.run(action);
      await settle();
      f.transport.getSubscriptionConfig.mockResolvedValue({
        enabled: true,
        signedIn: false,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
      });
      finish(true);
      await settle();
      await expect(result).resolves.toEqual({ kind: 'unavailable' });
      expect(mocks.openExternal).not.toHaveBeenCalled();
      expect(f.transport.signOutSubscription).not.toHaveBeenCalled();
    },
  );
  // 【補足】未サインイン（signedIn=false）の場合と、サインイン済みだが別のモデル接続を使っている場合
  // （isSubscriptionModel=false）の両方で、操作が拒否され 'unavailable' になることを検証する。
  // upgrade は案内の QuickPick を出すので、'Done' を選んで閉じてから結果を確認する。
  it.each(['logout', 'upgrade'] as const)(
    'rejects %s when signed out or using another model connection',
    async (action) => {
      for (const signedIn of [false, true]) {
        const f = fixture();
        f.transport.getSubscriptionConfig.mockResolvedValue({
          enabled: true,
          signedIn,
          plansUrl:
            'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
        });
        f.isSubscriptionModel.mockResolvedValue(false);
        const result = f.run(action);
        await settle();
        expect(f.transport.signOutSubscription).not.toHaveBeenCalled();
        expect(mocks.openExternal).not.toHaveBeenCalled();
        if (action === 'upgrade') f.picker.select('Done');
        await expect(result).resolves.toEqual({ kind: 'unavailable' });
      }
    },
  );
  // 【補足】サブスクリプション機能自体が無効（enabled: false）の場合:
  //   - logout: ピッカーを出さず即座に 'unavailable'
  //   - upgrade: 「Sign in to Qwen」の案内を表示し、Retry は出さない（再試行しても無意味なため）。'Done' で 'unavailable'
  it.each(['logout', 'upgrade'] as const)(
    'does not perform %s when the subscription capability is disabled',
    async (action) => {
      const f = fixture();
      f.transport.getSubscriptionConfig.mockResolvedValue({ enabled: false });
      const result = f.run(action);
      await settle();
      if (action === 'logout') {
        await expect(result).resolves.toEqual({ kind: 'unavailable' });
        expect(mocks.createQuickPick).not.toHaveBeenCalled();
        return;
      }
      expect(f.picker.status()).toContain('Sign in to Qwen');
      expect(f.transport.signOutSubscription).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();
      expect(f.picker.items.map((item) => item.label)).not.toContain('Retry');
      f.picker.select('Done');
      await expect(result).resolves.toEqual({ kind: 'unavailable' });
    },
  );

  // 【補足】upgrade の最初の設定取得が通信エラー（'offline'）で失敗したとき、使える選択肢として Retry だけを出し、
  // 「Use another provider」（別プロバイダーへ切り替える項目。【推測】以前のログインフローの名残で、
  // 現在の実装には存在しない）が出ないことも念のため確認している。
  // Retry を選ぶと再取得が成功し、プランページが開かれて最終的に 'upgrade-opened' になる。
  it.each(['upgrade'] as const)(
    'offers only a usable Retry after a shortcut %s failure',
    async (action) => {
      const f = fixture();
      f.transport.getSubscriptionConfig.mockRejectedValueOnce(
        new Error('offline'),
      );
      const result = f.run(action);
      await settle();
      expect(f.picker.items.map((item) => item.label)).toContain('Retry');
      expect(f.picker.items.map((item) => item.label)).not.toContain(
        'Use another provider',
      );
      f.picker.select('Retry');
      await settle();
      f.picker.select('Done');
      await expect(result).resolves.toEqual({
        kind: 'upgrade-opened',
      });
    },
  );

  // 【補足】logout の正常系: ピッカーを出さずにサインアウトし、'signed-out' を返すことを検証する。
  // getSubscriptionConfig が 2 回呼ばれるのは、最初の確認とサインアウト直前の再確認のため。
  it('logs out without opening a native picker or showing a success row', async () => {
    const f = fixture();
    const result = f.run('logout');
    await settle();
    expect(mocks.createQuickPick).not.toHaveBeenCalled();
    expect(f.transport.signOutSubscription).toHaveBeenCalledOnce();
    expect(f.transport.getSubscriptionConfig).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toEqual({ kind: 'signed-out' });
  });

  // 【補足】upgrade で、プランページを開く直前の最終確認（2 回目の getSubscriptionConfig）の最中に
  // 呼び出し元が中断（owner.abort()）された場合、確認結果が問題なくてもブラウザを開かず 'cancelled' になること。
  // mockResolvedValueOnce（1 回目は即解決）→ mockImplementationOnce（2 回目は手動で解決）の組み合わせで
  // 「2 回目の呼び出しの途中」というタイミングを作っている。
  it('does not open plans when the model owner is invalidated during the final account check', async () => {
    const f = fixture();
    let finish!: (config: {
      enabled: boolean;
      signedIn: boolean;
      plansUrl: string;
    }) => void;
    f.transport.getSubscriptionConfig
      .mockResolvedValueOnce({
        enabled: true,
        signedIn: true,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const result = f.run('upgrade');
    await settle();
    f.owner.abort();
    finish({
      enabled: true,
      signedIn: true,
      plansUrl:
        'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
    });
    await expect(result).resolves.toEqual({ kind: 'cancelled' });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  // 【補足】upgrade の正常系: OAuth ログインなどは始めず、plansUrl をそのままブラウザで開き、
  // 「plans opened」を表示する。アカウント状態は変えない（サインアウトしない）。'Done' で 'upgrade-opened'。
  it('opens upgrade plans directly without starting OAuth or changing account state', async () => {
    const f = fixture();
    const result = f.run('upgrade');
    await settle();
    expect(mocks.openExternal).toHaveBeenCalledWith(
      'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
    );
    expect(f.picker.status()).toContain('plans opened');
    expect(f.transport.signOutSubscription).not.toHaveBeenCalled();
    f.picker.select('Done');
    await expect(result).resolves.toEqual({ kind: 'upgrade-opened' });
  });

  // 【補足】upgrade の最初の設定取得中（「Checking your Qwen account…」を表示している間）に呼び出し元が中断された場合、
  // 取得が後から成功してもブラウザを開かず 'cancelled' になることを検証する。
  // 確認中の表示文言とプレースホルダー（'Filter options'）も合わせて確認している。
  it('does not open plans when the owner changes while fetching upgrade configuration', async () => {
    const f = fixture();
    let finish!: (config: { enabled: boolean; plansUrl: string }) => void;
    f.transport.getSubscriptionConfig.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const result = f.run('upgrade');
    await settle();
    expect(f.picker.status()).toBe('Checking your Qwen account…');
    expect(f.picker.placeholder).toBe('Filter options');
    f.owner.abort();
    finish({
      enabled: true,
      plansUrl:
        'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=plugin',
    });
    await expect(result).resolves.toEqual({ kind: 'cancelled' });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  // 【補足】openExternal が false（ブラウザを開けなかった）を返したら「Unable to open」と Retry を表示し、
  // Retry で再度開けたら 'upgrade-opened' になることを検証する。
  it('offers Retry when the browser refuses to open plans', async () => {
    const f = fixture();
    mocks.openExternal.mockResolvedValueOnce(false);
    const result = f.run('upgrade');
    await settle();
    expect(f.picker.status()).toContain('Unable to open');
    f.picker.select('Retry');
    await settle();
    f.picker.select('Done');
    await expect(result).resolves.toEqual({ kind: 'upgrade-opened' });
  });

  // 【補足】サインアウト失敗の段階（errorStage）による扱いの違いを検証する:
  //   - revoke: ローカルのサインアウトは済んでおり、サーバー側のトークン失効だけ失敗 → 成功扱い（'signed-out'）
  //   - cleanup: ローカルの後片付け自体が失敗 → エラーとして呼び出し元へ伝える（Promise が reject される）
  // どちらもピッカーは出さない。
  it.each(['revoke', 'cleanup'] as const)(
    'distinguishes a %s failure from successful local signout',
    async (stage) => {
      const f = fixture();
      f.transport.signOutSubscription.mockRejectedValueOnce({
        body: { errorStage: stage },
      });
      const result = f.run('logout');
      if (stage === 'revoke')
        await expect(result).resolves.toEqual({ kind: 'signed-out' });
      else
        await expect(result).rejects.toMatchObject({
          body: { errorStage: 'cleanup' },
        });
      expect(mocks.createQuickPick).not.toHaveBeenCalled();
    },
  );

  // 【補足】サインアウト処理の完了待ちの間にピッカーが閉じられても、完了したサインアウトは取り消さず 'signed-out' を返す。
  // ただし呼び出し元自体が中断（owner.abort()）された場合は 'cancelled' を返す。両方のケースを it.each で検証する。
  // 【補足】`let finish!: ...` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション
  // （definite assignment assertion）。Promise のコンストラクタ内で代入するため必要。
  it.each([false, true])(
    'keeps completed local signout after closing the picker (owner aborted: %s)',
    async (abortOwner) => {
      const f = fixture();
      let finish!: () => void;
      f.transport.signOutSubscription.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const result = f.run('logout');
      await settle();
      f.picker.hide();
      if (abortOwner) f.owner.abort();
      finish();
      await expect(result).resolves.toEqual({
        kind: abortOwner ? 'cancelled' : 'signed-out',
      });
      expect(mocks.createQuickPick).not.toHaveBeenCalled();
    },
  );

  // 【補足】429（レート制限）エラーで retryAfterMs: 1000 が返った場合の検証:
  //   1. 待機中は「Waiting before retry」を表示し、Retry はまだ出さない
  //   2. 約 1 秒後に Retry が表示される（このテストは実時間の待ちを見るため vi.useRealTimers() で本物のタイマーに戻し、
  //      vi.waitFor で条件が満たされるまで繰り返し確認する）
  //   3. 警告ログにはエラーコード・ステータス・アクションだけを出し、エラー本文に含まれていた access_token
  //      （'private-secret'）は UI の項目にもログにも一切出さない（秘密情報の漏えい防止）
  //   4. Retry で再取得に成功するとプランページが開かれ、'Done' で 'upgrade-opened'
  it('respects Retry-After and logs only safe error metadata', async () => {
    vi.useRealTimers();
    const f = fixture();
    f.transport.getSubscriptionConfig.mockRejectedValueOnce({
      status: 429,
      body: {
        code: 'rate_limited',
        retryAfterMs: 1000,
        access_token: 'private-secret',
      },
    });
    const result = f.run('upgrade');
    await vi.waitFor(() => {
      expect(f.picker.status()).toContain('Waiting before retry');
      expect(f.picker.items.some((item) => item.label === 'Retry')).toBe(false);
    });
    await vi.waitFor(
      () => {
        expect(f.picker.items.some((item) => item.label === 'Retry')).toBe(
          true,
        );
      },
      { timeout: 2000 },
    );
    expect(mocks.warn).toHaveBeenCalledWith(
      '[QwenSubscription] Request failed',
      {
        code: 'rate_limited',
        status: 429,
        action: 'upgrade',
      },
    );
    expect(
      JSON.stringify([f.picker.items, mocks.warn.mock.calls]),
    ).not.toContain('private-secret');
    f.picker.select('Retry');
    await vi.waitFor(() => expect(f.picker.status()).toContain('plans opened'));
    f.picker.select('Done');
    await expect(result).resolves.toEqual({ kind: 'upgrade-opened' });
  });
});
