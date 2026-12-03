/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerChatViewProviders } from './chatViewRegistration.js';

// 【補足】このファイルの役割:
// - chatViewRegistration.ts の registerChatViewProviders() が、サイドバー用チャットビューを
//   正しい ID・オプションで VS Code に登録しているかを検証するユニットテスト。
// - 本物の VS Code API はテスト環境（Node.js 上の vitest）には存在しないため、'vscode' モジュールを
//   丸ごとモックに差し替え、registerWebviewViewProvider の呼び出し内容だけを確認する。
// - 登録されたビュー ID は package.json の contributes.views と一致している必要があり、
//   ずれるとサイドバーにチャット画面が表示されなくなる。それを防ぐのがこのテストの目的。

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られ、通常の変数宣言より先に実行される。
// そのためモック関数は vi.hoisted() の中で作り、ファクトリとテスト本体の両方から参照できるようにする。
// 戻り値 { dispose } は VS Code の Disposable を模したもので、context.subscriptions に積まれる。
const { registerWebviewViewProvider } = vi.hoisted(() => ({
  registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock('vscode', () => ({
  window: {
    registerWebviewViewProvider,
  },
}));

describe('registerChatViewProviders', () => {
  // 【補足】vscode.ExtensionContext の代わりの最小限のオブジェクト。登録結果（Disposable）が
  // subscriptions に積まれるかだけを見たいので、他のプロパティは持たせていない。
  // 各テスト前に配列とモックの呼び出し履歴をリセットし、テスト間で状態が漏れないようにする。
  const context = { subscriptions: [] as Array<{ dispose: () => void }> };

  beforeEach(() => {
    context.subscriptions = [];
    registerWebviewViewProvider.mockClear();
  });

  // 【補足】検証内容:
  // 1. registerWebviewViewProvider がちょうど 1 回呼ばれる（サイドバー 1 つだけを登録）。
  // 2. 第 1 引数のビュー ID が 'qwen-code.chatView.sidebar'（package.json の定義と一致）。
  // 3. 第 3 引数で retainContextWhenHidden: true を指定している（サイドバーを隠しても会話状態を保持）。
  // 4. 返された Disposable が context.subscriptions に積まれている（拡張の無効化時に自動解除される）。
  // createProvider は呼ばれないので中身のない vi.fn() でよい（Webview 表示時に初めて呼ばれる）。
  it('registers the sidebar host with retained webview context', () => {
    const createProvider = vi.fn();

    registerChatViewProviders({
      context: context as never,
      createViewProvider: createProvider,
    });

    expect(registerWebviewViewProvider).toHaveBeenCalledTimes(1);
    // 【補足】mock.calls の型は引数なしの vi.fn() から推論されるため空タプルになっている。
    // 実際の引数（ID, provider, options）を型付きで読むために unknown 経由でキャストしている。
    const calls = registerWebviewViewProvider.mock.calls as unknown as Array<
      [
        string,
        unknown,
        { webviewOptions: { retainContextWhenHidden: boolean } },
      ]
    >;

    expect(calls[0]?.[0]).toBe('qwen-code.chatView.sidebar');
    expect(calls[0]?.[2]).toEqual({
      webviewOptions: { retainContextWhenHidden: true },
    });
    expect(context.subscriptions).toHaveLength(1);
  });
});
