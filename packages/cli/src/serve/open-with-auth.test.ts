/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: open-with-auth.ts の applyOpenWithAuth() のユニットテスト。
// `qwen serve --open-with-auth` の前処理として、(1) ループバック以外・Web Shell 無効・Web Shell 未ビルドを
// 拒否すること、(2) 既存トークン（--token オプション > 環境変数 QWEN_SERVER_TOKEN）を優先すること、
// (3) 無ければ 256 ビットの一時トークンを生成し、それを環境変数にも stderr にも漏らさないこと、を検証する。
// 本体の呼び出し元: packages/cli/src/serve/fast-path.ts、packages/cli/src/commands/serve.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServeOptions } from './types.js';
import { applyOpenWithAuth } from './open-with-auth.js';

// 【補足】Web Shell のビルド成果物ディレクトリの解決をモックする（既定は「存在する」）。
// vi.hoisted() により vi.mock() のファクトリより先に用意される。
const mockResolveWebShellDir = vi.hoisted(() =>
  vi.fn<() => string | undefined>(() => '/tmp/web-shell'),
);

vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: mockResolveWebShellDir,
}));

// 【補足】ループバック・http-bridge モードの最小構成 ServeOptions を作るヘルパー。
// `Partial<T>` は全プロパティを省略可能にした型で、テストごとに一部だけ上書きできる。
function options(overrides: Partial<ServeOptions> = {}): ServeOptions {
  return {
    hostname: '127.0.0.1',
    mode: 'http-bridge',
    port: 4170,
    ...overrides,
  };
}

// 【補足】テストが環境変数 QWEN_SERVER_TOKEN を書き換えるため、元の値を保存して afterEach で復元する。
const originalServerToken = process.env['QWEN_SERVER_TOKEN'];

describe('applyOpenWithAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveWebShellDir.mockReturnValue('/tmp/web-shell');
    delete process.env['QWEN_SERVER_TOKEN'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalServerToken === undefined) {
      delete process.env['QWEN_SERVER_TOKEN'];
    } else {
      process.env['QWEN_SERVER_TOKEN'] = originalServerToken;
    }
  });

  // 【補足】トークン未設定時: 32 バイト（256 ビット）を base64url にした 43 文字のトークンを生成し、
  // 環境変数には書き込まない（子プロセスへ漏れないように）。stderr には案内文だけを出し、
  // トークン値そのものは出力しない（ログ経由の漏洩防止）ことを検証する。
  it('generates a 256-bit base64url token without mutating the environment', () => {
    const serveOptions = options();
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    applyOpenWithAuth(serveOptions);
    expect(serveOptions.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(serveOptions.token!, 'base64url')).toHaveLength(32);
    expect(process.env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(stderrWrites.join('')).toContain(
      'temporary bearer authentication enabled',
    );
    expect(stderrWrites.join('')).not.toContain(serveOptions.token);
  });

  // 【補足】次の 3 テストはトークンの優先順位（resolveServeToken）: オプション指定が環境変数より優先され、
  // 前後の空白はトリムされる。空白のみのオプションは環境変数を「覆い隠した」うえで未設定扱いとなり、
  // 環境変数へフォールバックせず新しい一時トークンが生成される。
  it('preserves an explicit option token over the environment', () => {
    process.env['QWEN_SERVER_TOKEN'] = 'env-token';
    const serveOptions = options({ token: ' option-token ' });

    applyOpenWithAuth(serveOptions);

    expect(serveOptions.token).toBe('option-token');
  });

  it('preserves an environment token when no option is set', () => {
    process.env['QWEN_SERVER_TOKEN'] = ' env-token ';
    const serveOptions = options();

    applyOpenWithAuth(serveOptions);

    expect(serveOptions.token).toBe('env-token');
  });

  it('treats an explicitly whitespace-only option as absent after it shadows the environment', () => {
    process.env['QWEN_SERVER_TOKEN'] = 'env-token';
    const serveOptions = options({ token: '  ' });

    applyOpenWithAuth(serveOptions);

    expect(serveOptions.token).not.toBe('env-token');
    expect(serveOptions.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。全インターフェースへの
  // バインドや --no-web 指定では、ブラウザを自動で開く前提が崩れるので拒否すること。
  it.each([
    [
      options({ hostname: '0.0.0.0' }),
      '--open-with-auth requires a loopback --hostname.',
    ],
    [
      options({ serveWebShell: false }),
      '--open-with-auth requires the Web Shell; omit --no-web.',
    ],
  ])('rejects an ineligible invocation', (serveOptions, message) => {
    expect(() => applyOpenWithAuth(serveOptions)).toThrow(message);
  });

  it('requires built Web Shell assets', () => {
    mockResolveWebShellDir.mockReturnValue(undefined);

    expect(() => applyOpenWithAuth(options())).toThrow(
      '--open-with-auth requires built Web Shell assets.',
    );
  });

  // 【補足】ループバックとみなす表記（大文字小文字・127.0.0.0/8・IPv6 の角括弧有無）をすべて受け付けること。
  it.each(['localhost', 'LOCALHOST', '127.0.0.1', '127.0.0.2', '::1', '[::1]'])(
    'accepts the existing loopback bind %s',
    (hostname) => {
      const serveOptions = options({ hostname });
      applyOpenWithAuth(serveOptions);
      expect(serveOptions.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    },
  );

  // 【補足】トークンが設定済みでも、ループバック以外へのバインドは拒否すること（検査順序の保証）。
  it('rejects non-loopback even when a token is already configured', () => {
    expect(() =>
      applyOpenWithAuth(
        options({ hostname: '192.168.1.2', token: 'configured' }),
      ),
    ).toThrow('--open-with-auth requires a loopback --hostname.');
  });
});
