/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: configure.ts の `qwen channel configure-weixin [action]` コマンドの端末出力テスト。
// ログイン処理本体（@qwen-code/channel-weixin/login）とアカウント保存（.../accounts）はモックにし、
// コマンドが QR コードの URL・進捗（スキャン済み・期限切れ・再発行）を標準エラーへ、結果メッセージを標準出力へ
// 正しい順序で書くこと、status / clear 動作で秘密情報（token）を表示しないことを検証する。
// コマンドは packages/cli/src/commands/channel.ts で yargs に登録される。

// The terminal output moved out of `login.ts` into this command, so the
// command is now the only place that decides what an operator sees. Nothing
// else in the suite reads its stderr.
// 端末表示の処理が login.ts からこのコマンドに移り、運用者が見る内容を決めるのはここだけになった。
// このテスト群の他の箇所は標準エラーを読まない。
// 【補足】vi.hoisted で作ったモック関数は vi.mock の工場関数より先に用意されるので、下の vi.mock から参照できる。
const startLogin = vi.hoisted(() => vi.fn());
const waitForLogin = vi.hoisted(() => vi.fn());
const loadAccount = vi.hoisted(() => vi.fn());
const saveAccount = vi.hoisted(() => vi.fn());
const clearAccount = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/channel-weixin/login', () => ({
  startLogin,
  waitForLogin,
}));
vi.mock('@qwen-code/channel-weixin/accounts', () => ({
  loadAccount,
  saveAccount,
  clearAccount,
  DEFAULT_BASE_URL: 'https://ilinkai.weixin.qq.com',
}));

// 【補足】モック登録後に動的 import する（トップレベル await は ESM で使える）。
const { configureWeixinCommand } = await import('./configure.js');

// 【補足】yargs の CommandModule.handler は argv 全体の型を要求するため、テストでは action だけを渡せる型に
// 二段キャストして直接呼び出す（yargs のパース処理は通さない）。

type Handler = (argv: { action?: string }) => Promise<void>;
const run = (action?: string) =>
  (configureWeixinCommand.handler as unknown as Handler)({ action });

let stderr: string[];
let stdout: string[];

// 【補足】各テストの前に標準エラー・標準出力への書き込みを配列に横取りし（実際には端末へ出さない）、
// モックの呼び出し履歴をリセットする。loadAccount は既定で「未保存（null）」を返す。
beforeEach(() => {
  stderr = [];
  stdout = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
  startLogin.mockReset();
  waitForLogin.mockReset();
  loadAccount.mockReset();
  saveAccount.mockReset();
  clearAccount.mockReset();
  loadAccount.mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('configure-weixin terminal output', () => {
  // 【補足】ログイン開始時に QR コードの URL と案内文を標準エラーへ出し、接続成功後に
  // 結果を標準出力へ出してトークンを保存することを検証する。
  it('prints the QR URL and the scan prompt before waiting', async () => {
    startLogin.mockResolvedValue({
      qrcodeId: 'qr-1',
      qrcodeUrl: 'https://scan.example/qr-1',
    });
    waitForLogin.mockResolvedValue({
      connected: true,
      token: 'tok',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      message: 'Connected to WeChat successfully!',
    });

    await run();

    expect(stderr.join('')).toBe(
      'QR code URL: https://scan.example/qr-1\n' +
        'Scan this URL with WeChat.\n' +
        'Scan the QR code with WeChat to connect.\n',
    );
    // The result message is stdout, not stderr — the split is part of the
    // output contract this test exists to hold.
    // 結果メッセージの出力先は標準出力。
    // このテストは標準エラーとの使い分けも検証する。
    expect(stdout.join('')).toContain('Connected to WeChat successfully!');
    expect(saveAccount).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'tok' }),
    );
  });

  // 【補足】サーバーが QR コードの URL を返さない場合は URL 行を出さず、案内文だけを出すことを検証する。
  it('omits the URL lines when the server sends no image content', async () => {
    startLogin.mockResolvedValue({ qrcodeId: 'qr-1' });
    waitForLogin.mockResolvedValue({
      connected: true,
      token: 'tok',
      message: 'Connected to WeChat successfully!',
    });

    await run();

    expect(stderr.join('')).toBe('Scan the QR code with WeChat to connect.\n');
    expect(stdout.join('')).toContain('Connected to WeChat successfully!');
  });

  // 【補足】waitForLogin の onEvent コールバックで届く進捗イベント（scanned → expired → 新しい qrcode）を、
  // 受け取った順に端末へ表示することを検証する。QR コードが期限切れで再発行された場合に、
  // 新しい URL が再表示されることが利用者にとって重要。
  it('prints scan, expiry and the replacement QR in order', async () => {
    startLogin.mockResolvedValue({
      qrcodeId: 'qr-1',
      qrcodeUrl: 'https://scan.example/qr-1',
    });
    waitForLogin.mockImplementation(
      async (params: {
        onEvent?: (event: Record<string, unknown>) => void;
      }) => {
        params.onEvent?.({ type: 'scanned' });
        params.onEvent?.({ type: 'expired' });
        params.onEvent?.({
          type: 'qrcode',
          qrcodeId: 'qr-2',
          qrcodeUrl: 'https://scan.example/qr-2',
        });
        return {
          connected: true,
          token: 'tok',
          message: 'Connected to WeChat successfully!',
        };
      },
    );

    await run();

    expect(stderr.join('')).toBe(
      'QR code URL: https://scan.example/qr-1\n' +
        'Scan this URL with WeChat.\n' +
        'Scan the QR code with WeChat to connect.\n' +
        'QR code scanned, waiting for confirmation...\n' +
        'QR code expired, refreshing...\n' +
        'QR code URL: https://scan.example/qr-2\n' +
        'Scan this URL with WeChat.\n' +
        'Scan the QR code with WeChat to connect.\n',
    );
    expect(stdout.join('')).toContain('Connected to WeChat successfully!');
  });

  // 【補足】status は保存日時とユーザー ID を表示するがトークンは表示しないこと、clear は認証情報を削除すること、
  // どちらもログイン処理（startLogin）を呼ばないことを検証する。
  it('reports status and clears without touching the login helpers', async () => {
    loadAccount.mockReturnValue({
      token: 'tok',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'u-1',
      savedAt: '2026-11-09T00:00:00.000Z',
    });

    await run('status');
    expect(stdout.join('')).toContain(
      'WeChat account configured (saved 2026-11-09T00:00:00.000Z)',
    );
    expect(stdout.join('')).toContain('User ID: u-1');
    expect(stdout.join('')).not.toContain('tok');

    stdout.length = 0;
    await run('clear');
    expect(clearAccount).toHaveBeenCalledOnce();
    expect(stdout.join('')).toBe('WeChat credentials cleared.\n');
    expect(startLogin).not.toHaveBeenCalled();
  });
});
