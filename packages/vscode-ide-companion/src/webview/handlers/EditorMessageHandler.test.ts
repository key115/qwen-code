/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: EditorMessageHandler（handlers/EditorMessageHandler.ts）のうち、
// Webview から届く 'openExternalUrl' メッセージ（チャット内のリンク、特に認証用 URL を外部ブラウザで開く要求）
// の処理を検証する単体テスト。Webview は信頼できない入力源として扱われるため、危険な URL を拒否できるかが主眼。
// 【補足】vi.hoisted() はモック用の関数を vi.mock() より先に作るための仕組み。vi.mock() はファイル先頭へ
// 巻き上げ（hoist）られて import より前に実行されるので、通常の const はまだ初期化されておらず参照できない。
// ここでは vscode.env.openExternal（外部ブラウザで開く API）と vscode.Uri.parse を差し替え、
// parse は { url } をそのまま返すようにして「どの URL で開こうとしたか」を検査しやすくしている。
const { openExternal, parse } = vi.hoisted(() => ({
  openExternal: vi.fn(),
  parse: vi.fn((url: string) => ({ url })),
}));
vi.mock('vscode', () => ({ env: { openExternal }, Uri: { parse } }));

import { EditorMessageHandler } from './EditorMessageHandler.js';

// 【補足】「external browser host bridge」= Webview から依頼されたブラウザ起動を、
// デーモン（エージェント側プロセス）ではなく VS Code（拡張ホスト）経由で行う仕組み。
// handler のコンストラクタ引数のうち、このテストで使うのは最後の send（Webview への返信関数）だけなので、
// 他は空オブジェクトや null で済ませている。
describe('external browser host bridge', () => {
  const send = vi.fn();
  const handler = new EditorMessageHandler(
    {} as never,
    {} as never,
    null,
    send,
  );
  // 【補足】各テスト前にモックの呼び出し履歴を消し、openExternal を「開けた（true）」状態に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
    openExternal.mockResolvedValue(true);
  });

  // 【補足】正常系: canHandle() が 'openExternalUrl' を担当と判定し、https の認証 URL が
  // そのまま vscode.env.openExternal に渡されること、成功時は Webview へエラーを返さないことを検証する。
  it('opens an authorization URL through VS Code instead of the daemon host', async () => {
    const url =
      'https://chat.qwen.ai/authorize?user_code=123&client=plugin&entry=qwen_code&paywallScene=plugin';
    expect(handler.canHandle('openExternalUrl')).toBe(true);
    await handler.handle({ type: 'openExternalUrl', data: { url } });
    expect(openExternal).toHaveBeenCalledWith({ url });
    expect(send).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストを複数の入力で繰り返す仕組み（JUnit の @ParameterizedTest に相当）。
  // 次の各 URL はすべて拒否され、openExternal は呼ばれず、Webview に 'error' が返ることを検証する:
  //   - command: … VS Code のコマンド実行 URI（ウィンドウを閉じる等の操作をさせられる）
  //   - file: … ローカルファイルを開かせる
  //   - javascript: … スクリプト実行
  //   - 'not a URL' … new URL() のパースに失敗する不正な文字列
  //   - https://user:secret@… … 資格情報入りの URL（フィッシングに使われがちな形式）
  //   - undefined … url が文字列でない
  // テスト名の %s には各入力値が埋め込まれる。
  it.each([
    'command:workbench.action.closeWindow',
    'file:///private/data',
    'javascript:alert(1)',
    'not a URL',
    'https://user:secret@example.com',
    undefined,
  ])('rejects unsafe or malformed URLs: %s', async (url) => {
    await handler.handle({ type: 'openExternalUrl', data: { url } });
    expect(openExternal).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: 'error',
      data: { message: expect.any(String) },
    });
  });

  // 【補足】openExternal が false（ブラウザを開けなかった）を返した場合に、
  // 「表示されているリンクを使ってください」というエラーを Webview に返すことを検証する。
  // 認証フローでは画面に URL も表示しているので、ユーザーは手動でそのリンクを開いて続行できる。
  it('reports browser opening failures without losing the displayed authorization link', async () => {
    openExternal.mockResolvedValue(false);
    await handler.handle({
      type: 'openExternalUrl',
      data: {
        url: 'https://chat.qwen.ai/authorize?user_code=123&client=plugin&entry=qwen_code&paywallScene=plugin',
      },
    });
    expect(send).toHaveBeenCalledWith({
      type: 'error',
      data: {
        message: 'Could not open the browser. Please use the displayed link.',
      },
    });
  });
});
