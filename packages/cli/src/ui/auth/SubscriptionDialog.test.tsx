/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: SubscriptionDialog.tsx（/auth で「Qwen 購読（Plus / Pro）」を選んだときの
// サインイン画面）のレンダリングとキーボード操作のテスト。
// 状態遷移ロジックを持つ useSubscription()（use-subscription.ts）は丸ごとモック（下の flow）に置き換え、
// 「この状態ならこのメニューが出る／このキーでこのコールバックが呼ばれる」という表示層の振る舞いだけを検証する。
// 共通の観点として「どの操作でもサインアウトしない（Sign out を出さない）」ことを何度も確認している。
// renderWithProviders は Ink（ターミナル用 React）のテスト描画ヘルパーで、lastFrame() で最後の画面文字列、
// stdin.write() でキー入力を擬似的に送れる。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setTimeout as settle } from 'node:timers/promises';
import { renderWithProviders } from '../../test-utils/render.js';
import {
  isSlowTestHost,
  slowHostBudgetMs,
} from '../../test-utils/slow-test-host.js';
import type { SubscriptionState } from './use-subscription.js';
import { SubscriptionDialog } from './SubscriptionDialog.js';

// 【補足】以下 3 つの定数はテストの待ち時間の上限。CI の遅いマシンだけ長めにして、普段の実行は速く失敗させる。
// The macOS nightly legs run on contended 3-core hosts where the ink
// keypress-to-render chain can exceed vi.waitFor's 1s default budget (the
// canCheckAgain=true keyboard case failed three of four nights). 5s still
// timed out under the extreme contention of dispatch 43574338804 (cli 2/3,
// 734s of test time across workers), so raise to 15s on a slow host via the
// repo's slowHostBudgetMs helper (idle hosts keep the fast budget).
//
// 日本語
// macOS の夜間 CI ジョブは 3 コアを奪い合うホストで動き、ink の「キー入力 → 再描画」の連鎖が
// vi.waitFor の既定予算 1 秒を超えることがある（canCheckAgain=true のキーボードのケースが 4 晩中 3 晩失敗した）。
// 5 秒でも dispatch 43574338804 の極端な混雑（cli 2/3、ワーカー合計 734 秒のテスト時間）ではタイムアウトしたため、
// リポジトリ共通の slowHostBudgetMs ヘルパーで、遅いホストでは 15 秒に引き上げる（空いているホストは速い予算のまま）。
const WAIT_FOR_TIMEOUT = slowHostBudgetMs(5_000, 15_000);
// The keyboard case's Enter-to-activation wait gets a larger slow-host
// budget: a starved keypress is delivered late, not discarded, so the wait
// absorbs the latency with a single press instead of re-sending (a re-send
// loop would mask a swallowed first press and could double-fire; R3-2).
// The case ceiling is owned by packages/cli/vitest.config.ts (60s on the
// macOS runner), which keeps the chained waits under it without a runtime
// vi.setConfig that would outrank the autofix gate's --testTimeout (R4-1).
//
// 日本語
// キーボードのケースで Enter から有効化までを待つ時間は、遅いホストでさらに大きな予算にする:
// 処理が詰まったキー入力は破棄されるのではなく遅れて届くので、1 回だけ押してその遅延を待機で吸収する
// （再送ループにすると、1 回目の入力が飲み込まれる不具合を隠してしまい、二重発火の恐れもある; R3-2）。
// テストケース全体の上限は packages/cli/vitest.config.ts が持つ（macOS ランナーでは 60 秒）。
// これにより連続した待機がその上限内に収まり、autofix ゲートの --testTimeout より優先されてしまう
// 実行時の vi.setConfig を使わずに済む（R4-1）。
const ENTER_WAIT_TIMEOUT = slowHostBudgetMs(5_000, 40_000);
// The chained selection + Enter waits can reach ~55s on a saturated host,
// so the case ceiling must sit above them on ANY slow host, not only the
// macOS runner the config keys on. The fast arm stays undefined to inherit
// the lane grant (never outrank the autofix gate's --testTimeout; R4-1).
//
// 日本語
// 選択と Enter の連続した待機は、飽和したホストでは約 55 秒に達しうるので、ケースの上限は
// 設定ファイルが対象にしている macOS ランナーに限らず、あらゆる遅いホストでそれより上にする必要がある。
// 速いホスト側は undefined のままにしてレーンの上限を継承する（autofix ゲートの --testTimeout より
// 優先しない; R4-1）。
const CEILING_MS = isSlowTestHost() ? 60_000 : undefined;

// 【補足】useSubscription() が返すオブジェクトの偽物。各テストは flow.state などを書き換えてから描画し、
// connect / openPlans / checkAgain / switchAccount / cancel などの vi.fn() が呼ばれたかを検査する。
// vi.hoisted() にしているのは、ファイル先頭へ巻き上げられる vi.mock() のファクトリから参照するため。
// deviceAuth はデバイス認可フロー（ブラウザで開く URL とユーザーコード）のサンプル値。
const flow = vi.hoisted(() => ({
  state: { status: 'waiting' } as SubscriptionState,
  email: 'tester@example.com',
  deviceAuth: {
    device_code: 'test-device',
    user_code: 'BCDF-GHJK',
    verification_uri: 'https://chat.qwen.ai/authorize',
    verification_uri_complete:
      'https://chat.qwen.ai/authorize?user_code=BCDF-GHJK&client=cli&entry=qwen_code&paywallScene=cli',
    expires_in: 600,
    interval: 5,
    expiresAt: Date.now() + 600_000,
  },
  checking: false,
  connecting: false,
  connectionError: undefined as string | undefined,
  modelSelectionRequired: false,
  connect: vi.fn(),
  canCheckAgain: false,
  openPlans: vi.fn(),
  checkAgain: vi.fn(),
  switchAccount: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('./use-subscription.js', () => ({ useSubscription: () => flow }));
// 【補足】各テスト前に flow を既定の「ブラウザでの認可待ち（waiting）」状態へ戻す。
beforeEach(() => {
  vi.clearAllMocks();
  flow.state = { status: 'waiting' };
  flow.checking = false;
  flow.connectionError = undefined;
  flow.modelSelectionRequired = false;
  flow.connecting = false;
  flow.canCheckAgain = false;
});
afterEach(() => vi.restoreAllMocks());

describe('SubscriptionDialog', { timeout: CEILING_MS }, () => {
  // 【補足】認可待ち画面で本物の認可 URL（client=cli 付き）が出て、ダミー値（LOCAL-MOCK）が出ないこと、
  // Esc（'\u001b'）で onBack と flow.cancel（進行中のポーリング中断）が 1 回ずつ呼ばれることを確認する。
  // settle(100) は入力ハンドラーが登録されるまで少し待つための単純なスリープ。
  it('shows the real authorization link and cancels without signing out', async () => {
    const onBack = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={onBack} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('client=cli');
      expect(ui.lastFrame()).not.toContain('LOCAL-MOCK');
      await settle(100);
      ui.stdin.write('\u001b');
      await vi.waitFor(() => expect(onBack).toHaveBeenCalledTimes(1), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      expect(flow.cancel).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  // 【補足】有料プランが無い（purchase-required）状態のメニュー操作。
  // '\u001b[13u' は kitty キーボードプロトコル形式の Enter、'\u001b[B' は下矢印。
  // 1 回目の Enter で「プランを見る」（openPlans）、下矢印→Enter で「プロバイダー切り替え」を選び、
  // 切り替え時はポーリングを cancel するが onBack（前画面へ戻る）は呼ばないことを確認する。
  it('opens plans and switches provider during purchase polling without signing out', async () => {
    flow.state = { status: 'purchase-required', plan: 'Free' };
    const onBack = vi.fn();
    const onSwitchProvider = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog
        onBack={onBack}
        onSwitchProvider={onSwitchProvider}
      />,
    );
    try {
      expect(ui.lastFrame()).toContain('tester@example.com');
      expect(ui.lastFrame()).not.toContain('Retry Connection');
      expect(ui.lastFrame()).not.toContain('Sign out');
      await settle(100);
      ui.stdin.write('\u001b[13u');
      await vi.waitFor(() => expect(flow.openPlans).toHaveBeenCalledOnce(), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      ui.stdin.write('\u001b[B');
      await vi.waitFor(
        () => expect(ui.lastFrame()).toContain('› Switch Provider'),
        { timeout: WAIT_FOR_TIMEOUT },
      );
      await settle(100);
      ui.stdin.write('\u001b[13u');
      await vi.waitFor(() => expect(onSwitchProvider).toHaveBeenCalledOnce(), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      expect(flow.cancel).toHaveBeenCalledOnce();
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  // 【補足】購入待ちがタイムアウトして再確認可能（canCheckAgain）な状態で、確認中（checking）なら
  // Retry Connection と「確認中…」だけが出て、他のメニューは隠れることを確認する。
  it('shows Retry Connection after purchase timeout and disables it while checking', () => {
    flow.state = {
      status: 'purchase-required',
      plan: 'Free',
      message: 'test timeout',
    };
    flow.canCheckAgain = true;
    flow.checking = true;
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={vi.fn()} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('Retry Connection');
      expect(ui.lastFrame()).toContain('Checking your subscription…');
      expect(ui.lastFrame()).not.toContain('View Plans');
      expect(ui.lastFrame()).not.toContain('Switch Provider');
      expect(ui.lastFrame()).not.toContain('Sign out');
    } finally {
      ui.unmount();
    }
  });

  // 【補足】「別のアカウントを使う」をキーボードで選んで Enter 1 回で switchAccount が呼ばれることを確認する。
  // canCheckAgain の有無でメニュー項目の数が変わるため、下矢印を押す回数を変えている（true なら 1 回、false なら 2 回）。
  it.each([false, true])(
    'switches account with the keyboard (canCheckAgain=%s)',
    async (canCheckAgain) => {
      flow.state = { status: 'purchase-required', plan: 'Free' };
      flow.canCheckAgain = canCheckAgain;
      const onBack = vi.fn();
      const onSwitchProvider = vi.fn();
      const ui = renderWithProviders(
        <SubscriptionDialog
          onBack={onBack}
          onSwitchProvider={onSwitchProvider}
        />,
      );
      try {
        expect(ui.lastFrame()).toContain('Use another account');
        await settle(100);
        for (let index = 0; index < (canCheckAgain ? 1 : 2); index++) {
          ui.stdin.write('\u001b[B');
          await settle(50);
        }
        await vi.waitFor(
          () => expect(ui.lastFrame()).toContain('› Use another account'),
          { timeout: WAIT_FOR_TIMEOUT },
        );
        // Let the input handler's closure pick up the new selection, then land
        // a single Enter. A starved keypress is delivered late, not discarded,
        // so the wait's budget absorbs the latency; re-sending would mask a
        // swallowed first press (the "one press activates the selection"
        // property this case exists to pin) and could double-fire when two
        // presses are in flight (R3-2).
        //
        // 日本語
        // 入力ハンドラーのクロージャが新しい選択を取り込むのを待ってから、Enter を 1 回だけ送る。
        // 詰まったキー入力は破棄されず遅れて届くので、待機の予算でその遅延を吸収する。再送すると、
        // 1 回目の入力が飲み込まれる不具合（このケースが固定したい「1 回押せば選択が実行される」性質）を隠し、
        // 2 回分の入力が同時に処理中だと二重発火しうる（R3-2）。
        await settle(150);
        ui.stdin.write('\u001b[13u');
        await vi.waitFor(
          () => expect(flow.switchAccount).toHaveBeenCalledOnce(),
          { timeout: ENTER_WAIT_TIMEOUT },
        );
        expect(onBack).not.toHaveBeenCalled();
        expect(flow.cancel).not.toHaveBeenCalled();
        // A mis-routed press must not pass silently: pin that no OTHER menu
        // item was activated (a regression that lands Enter on the stale
        // selection would fire one of these instead of switchAccount).
        //
        // 日本語
        // 誤った項目に届いた入力を見逃さないよう、他のメニュー項目が実行されていないことも固定する
        // （古い選択位置に Enter が届く回帰があると、switchAccount の代わりにこれらのどれかが呼ばれる）。
        expect(flow.openPlans).not.toHaveBeenCalled();
        expect(flow.checkAgain).not.toHaveBeenCalled();
        expect(onSwitchProvider).not.toHaveBeenCalled();
      } finally {
        ui.unmount();
      }
    },
  );

  // 【補足】有料会員と確認できた（ready）後は自動で有効化が走るので、Connect ボタンや Sign out は出さず
  // 「モデル読み込み中」を表示することを確認する。
  it('waits for automatic activation without a Connect or Sign out menu', () => {
    flow.state = { status: 'ready', plan: 'Plus' };
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={vi.fn()} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('Loading models from provider…');
      expect(ui.lastFrame()).not.toContain('› Connect');
      expect(ui.lastFrame()).not.toContain('Sign out');
    } finally {
      ui.unmount();
    }
  });

  // 【補足】有効化時に保存済みモデルが使えないと分かった（modelSelectionRequired）場合、
  // Retry は出さず「/model を実行して」と案内するだけにし、Esc で onModelSelectionRequired
  // （ダイアログを閉じて入力欄へ戻る）を呼ぶことを確認する。onBack や再接続（connect）はしない。
  it('only points to /model and returns to the input without signing out', async () => {
    flow.state = { status: 'ready', plan: 'Pro' };
    flow.connectionError =
      'The selected model, removed, is no longer available. Run /model to choose another model.';
    flow.modelSelectionRequired = true;
    const onBack = vi.fn();
    const onModelSelectionRequired = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog
        onBack={onBack}
        onModelSelectionRequired={onModelSelectionRequired}
        onSwitchProvider={vi.fn()}
      />,
    );
    try {
      expect(ui.lastFrame()).toContain('Run /model');
      expect(ui.lastFrame()).not.toContain('Retry');
      await settle(100);
      ui.stdin.write('\u001b');
      await vi.waitFor(
        () => expect(onModelSelectionRequired).toHaveBeenCalledOnce(),
        { timeout: WAIT_FOR_TIMEOUT },
      );
      expect(onBack).not.toHaveBeenCalled();
      expect(flow.connect).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  // 【補足】有料会員でない状態で再確認可能なとき、Enter で checkAgain（会員状態の再照会）だけを呼び、
  // プランページを開いたりダイアログを離れたりしないことを確認する。
  it('retries inactive membership without opening plans or leaving the dialog', async () => {
    flow.state = { status: 'purchase-required', plan: 'Free' };
    flow.canCheckAgain = true;
    const onBack = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={onBack} onSwitchProvider={vi.fn()} />,
    );
    try {
      await settle(100);
      expect(ui.lastFrame()).toContain('Retry Connection');
      expect(ui.lastFrame()).not.toContain('View Plans');
      expect(ui.lastFrame()).not.toContain('Switch Provider');
      ui.stdin.write('\u001b[13u');
      await vi.waitFor(() => expect(flow.checkAgain).toHaveBeenCalledOnce(), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      expect(flow.openPlans).not.toHaveBeenCalled();
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  // 【補足】最初の会員状態照会が失敗（query-error）したとき、エラー表示を残したまま（「何かキーを押して」で
  // 閉じる表示にしない）、Enter で照会だけを再試行することを確認する。
  it('keeps a first membership query error visible and retries only the query', async () => {
    flow.state = {
      status: 'query-error',
      message: "Couldn't check your subscription status. Please try again.",
    };
    const onBack = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={onBack} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('Retry Connection');
      expect(ui.lastFrame()).not.toContain('Press any key');
      await settle(100);
      ui.stdin.write('\u001b[13u');
      await vi.waitFor(() => expect(flow.checkAgain).toHaveBeenCalledTimes(1), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  // 【補足】有効化が失敗した（connectionError が空文字でも「発生済み」扱い）とき、Retry を表示し、
  // Enter で connect（有効化の再実行）を呼ぶことを確認する。
  it('retries activation after failure without leaving the dialog', async () => {
    flow.state = { status: 'ready', plan: 'Pro' };
    flow.connectionError = '';
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={vi.fn()} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('Retry');
      expect(ui.lastFrame()).not.toContain('› Connect');
      expect(ui.lastFrame()).not.toContain('Loading models from provider');
      await settle(100);
      ui.stdin.write('\u001b[13u');
      await vi.waitFor(() => expect(flow.connect).toHaveBeenCalledOnce(), {
        timeout: WAIT_FOR_TIMEOUT,
      });
    } finally {
      ui.unmount();
    }
  });

  // 【補足】有効化の処理中（connecting）に Esc を押すと、cancel と onBack が呼ばれ、connect は再実行されないこと。
  it('cancels while automatic activation is pending', async () => {
    flow.state = { status: 'ready', plan: 'Pro' };
    flow.connecting = true;
    const onBack = vi.fn();
    const ui = renderWithProviders(
      <SubscriptionDialog onBack={onBack} onSwitchProvider={vi.fn()} />,
    );
    try {
      expect(ui.lastFrame()).toContain('Loading models from provider…');
      expect(ui.lastFrame()).not.toContain('Retry');
      await settle(100);
      ui.stdin.write('\u001b');
      await vi.waitFor(() => expect(onBack).toHaveBeenCalledOnce(), {
        timeout: WAIT_FOR_TIMEOUT,
      });
      expect(flow.cancel).toHaveBeenCalledOnce();
      expect(flow.connect).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });
});
