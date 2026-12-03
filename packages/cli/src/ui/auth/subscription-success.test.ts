/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subscription-success.ts の subscriptionSuccessMessage() の単体テスト。
// この関数は Qwen 購読（Plus / Pro）でのサインインに成功した直後、チャット履歴に表示する
// 複数行の案内メッセージを作る（呼び出し元: useAuth.ts と opentui/dialogs-auth.tsx）。
// ここでは (1) 中国語 UI での文言と行構成、(2) 実際のモデル名・アカウントが埋め込まれること、
// (3) ブラウザ用 URL が「モデル行」と「よく使うコマンド行」の間に入ること、を確認する。
// 表示言語は i18n のグローバル状態なので、afterEach で必ず英語に戻して他テストへの影響を防ぐ。
import { afterEach, expect, it } from 'vitest';
import { setLanguageAsync } from '../../i18n/index.js';
import { subscriptionSuccessMessage } from './subscription-success.js';

afterEach(() => setLanguageAsync('en'));

// 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest 相当）。
// %s にはプラン名が入る。member_type の 'plus' / 'pro' が 'Plus' / 'Pro' に整形されることも見ている。
it.each(['plus', 'pro'])(
  'renders the four-line Chinese summary for %s',
  async (plan) => {
    await setLanguageAsync('zh');
    const message = subscriptionSuccessMessage(
      {
        sub: 'user',
        name: 'Builder',
        email: 'builder@example.com',
        member_type: plan,
      },
      'qwen3.8-flash',
    );
    expect(message.split('\n')).toEqual([
      '✓ 登录成功 · builder@example.com',
      `✓ 当前套餐：Qwen ${plan === 'plus' ? 'Plus' : 'Pro'}，已可使用 Qwen Code`,
      '  模型：qwen3.8-flash，输入 /upgrade 升级套餐，/usage 查看用量，/model 切换模型，/effort 修改思考强度。',
      '  常用命令：/usage   /upgrade   /model   /effort   /status   /logout',
    ]);
  },
);

// 【補足】固定文言ではなく、引数で渡したメールアドレスとサーバーが返したモデル名が
// そのまま表示されることを確認する（モデル名をハードコードしていないことの回帰防止）。
it('uses the actual selected model and account in the English summary', async () => {
  await setLanguageAsync('en');
  expect(
    subscriptionSuccessMessage(
      {
        sub: 'user',
        name: 'Other',
        email: 'other@example.com',
        member_type: 'pro',
      },
      'server-returned-model',
    ).split('\n'),
  ).toEqual([
    '✓ Signed in successfully · other@example.com',
    '✓ Current plan: Qwen Pro. Qwen Code is ready.',
    '  Model: server-returned-model. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.',
    '  Common commands: /usage   /upgrade   /model   /effort   /status   /logout',
  ]);
});

// 【補足】第 3 引数 authorizationUrl を渡すと「ブラウザが開かなかった場合はこちら」の行と URL が追加される。
// indexOf の大小比較で、URL が「Model:」行の後・「Common commands:」行の前に並ぶ順序を検証している。
it('keeps the actual browser link between the model and common commands', () => {
  const url =
    'https://chat.qwen.ai/authorize?user_code=TEST-CODE&client=cli&entry=qwen_code&paywallScene=cli';
  const message = subscriptionSuccessMessage(
    {
      sub: 'user',
      name: 'Builder',
      email: 'builder@example.com',
      member_type: 'pro',
    },
    'server-model',
    url,
  );
  expect(message).toContain("If the browser didn't open, visit:");
  expect(message.indexOf('Model:')).toBeLessThan(message.indexOf(url));
  expect(message.indexOf(url)).toBeLessThan(
    message.indexOf('Common commands:'),
  );
});
