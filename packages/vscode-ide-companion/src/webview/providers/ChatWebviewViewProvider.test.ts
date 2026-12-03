/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ChatWebviewViewProvider } from './ChatWebviewViewProvider.js';

// 【補足】このファイルの役割: ChatWebviewViewProvider（サイドバー等のビューに Webview を出す
// VS Code の WebviewViewProvider 実装）の単体テスト。chatViewRegistration.ts で生成される。
// 本体は重い WebViewProvider（エージェント接続などを持つ）をファクトリー関数で「最初に表示されたとき」
// だけ作る遅延生成（lazy creation）を行うので、その振る舞いを検証する。
// 【補足】'vscode' モジュールは VS Code 実行時にしか存在しないため、空オブジェクトでモックしている
// （このクラスは型以外で vscode API を使わないので空で足りる）。
vi.mock('vscode', () => ({}));

describe('ChatWebviewViewProvider', () => {
  // 【補足】VS Code がビューを開いたとき（resolveWebviewView）に初めてファクトリーが呼ばれ、
  // 生成したプロバイダーの attachToView() にビュー本体と viewType が渡されることを検証する。
  // `as never` は型チェックを黙らせるためのキャスト（テスト用の不完全なモックを渡すため）。
  it('lazily creates the WebViewProvider on first resolveWebviewView call', async () => {
    const mockProvider = {
      attachToView: vi.fn().mockResolvedValue(undefined),
    };
    const factory = vi.fn(() => mockProvider);

    const viewProvider = new ChatWebviewViewProvider(factory as never);

    const mockWebviewView = {
      webview: {},
      viewType: 'qwen-code.chatView.sidebar',
    };

    await viewProvider.resolveWebviewView(mockWebviewView as never);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(mockProvider.attachToView).toHaveBeenCalledWith(
      mockWebviewView,
      'qwen-code.chatView.sidebar',
    );
  });

  // 【補足】ビューが閉じて再度開かれる等で resolveWebviewView が複数回呼ばれても、
  // プロバイダーは作り直さず同じものに付け直す（attachToView だけ毎回呼ぶ）ことを検証する。
  // 作り直すと会話状態やエージェント接続が失われてしまう。
  it('reuses the same WebViewProvider on subsequent calls', async () => {
    const mockProvider = {
      attachToView: vi.fn().mockResolvedValue(undefined),
    };
    const factory = vi.fn(() => mockProvider);

    const viewProvider = new ChatWebviewViewProvider(factory as never);

    const mockView1 = { webview: {}, viewType: 'sidebar' };
    const mockView2 = { webview: {}, viewType: 'sidebar' };

    await viewProvider.resolveWebviewView(mockView1 as never);
    await viewProvider.resolveWebviewView(mockView2 as never);

    // Factory should only be called once (lazy creation)
    // ファクトリーは 1 回だけ呼ばれるべき（遅延生成なので）
    expect(factory).toHaveBeenCalledTimes(1);
    // But attachToView should be called for each resolve
    // ただし attachToView は resolve のたびに呼ばれるべき
    expect(mockProvider.attachToView).toHaveBeenCalledTimes(2);
  });
});
