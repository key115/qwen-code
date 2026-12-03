// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { I18nProvider } from '../../i18n';
import {
  useSubscription,
  type SubscriptionTransport,
} from './use-subscription';

// 【補足】このファイルの役割: use-subscription.ts の useSubscription()（Qwen サブスクリプションの
// ログイン・契約確認フローを管理するフック）が、エラー文言を UI の言語ごとに正しく出すかを検証する。
// - 呼び出し元の本体: messages/QwenSubscriptionPanel.tsx が useSubscription(transport, openExternal)
//   を使う。ここでは transport（DaemonClient のサブスクリプション系メソッドだけを持つ型）を
//   vi.fn() のモックで差し替え、サーバー通信なしでフックだけを動かす。

// 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に近い）。
// `%s` にはテスト名として各行の先頭要素（言語コード）が入る。`as const` で各行をタプル型
// （readonly ['en', '...'] のような固定長・リテラル型）にし、language を
// 言語コード型として I18nProvider に渡せるようにしている。
// 検証内容: 最初の getSubscriptionConfig が失敗（'offline'）したとき、
// 1. state が { status: 'error', message: 各言語の「認可を完了できませんでした」文言 } になる
// 2. 認可 URL をブラウザで開く openExternal が呼ばれない（失敗時に外部ページを開かない）

it.each([
  ['en', 'Could not complete authorization. Please try signing in again.'],
  ['zh-CN', '无法完成授权，请重新登录。'],
  ['zh-TW', '無法完成授權，請重新登入。'],
  ['ru', 'Не удалось завершить авторизацию. Попробуйте войти снова.'],
] as const)('renders subscription errors in %s', async (language, message) => {
  // 【補足】設定取得だけを reject（失敗）させ、他のメソッドは呼ばれない前提の空モックにする。
  const transport: SubscriptionTransport = {
    getSubscriptionConfig: vi.fn().mockRejectedValue(new Error('offline')),
    startSubscriptionLogin: vi.fn(),
    getSubscriptionLogin: vi.fn(),
    cancelSubscriptionLogin: vi.fn(),
    getSubscriptionUserInfo: vi.fn(),
    signOutSubscription: vi.fn(),
  };
  const openExternal = vi.fn();
  // 【補足】renderHook はフックを単体で描画するテスト用ヘルパー。wrapper で I18nProvider を被せ、
  // フック内の useI18n() がテスト対象の言語を返すようにしている。
  const { result, unmount } = renderHook(
    () => useSubscription(transport, openExternal),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nProvider language={language}>{children}</I18nProvider>
      ),
    },
  );
  // 【補足】設定取得は非同期なので、waitFor で条件が満たされるまで繰り返し確認する。
  await waitFor(() =>
    expect(result.current.state).toMatchObject({
      status: 'error',
      message,
    }),
  );
  expect(openExternal).not.toHaveBeenCalled();
  unmount();
});
