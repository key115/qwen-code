/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from './mcpServerConfig.js';
import { withMcpHostAuthentication } from './authenticationOwnership.js';
import {
  mcpOAuthCredentialIdentity,
  normalizeMcpServerUrl,
} from './oauthCredentialIdentity.js';

// 【補足】このファイルの役割: ./oauthCredentialIdentity.ts を検証する。リモート MCP サーバーの
// OAuth トークンを保存するときのキー（`<名前>|<type・url・headers のハッシュ 16 桁>`）を作る処理。
// 接続先や固定ヘッダーが変わったら別キーにして、古いトークンを別サーバーへ送らないことが目的。
// 逆に、表記ゆれ（大文字ホスト名・:443・末尾スラッシュ・ヘッダー順）では同じキーになるべき。

const URL_ = 'https://mcp.example.com/mcp';
// 【補足】設定からキー文字列だけを取り出すヘルパー（サーバー名の既定は 'github'）。
const keyOf = (config: MCPServerConfig, name = 'github') =>
  mcpOAuthCredentialIdentity(name, config)?.key;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mcpOAuthCredentialIdentity', () => {
  // 【補足】基本形: キーは「名前|16 桁 16 進」、legacyKey は旧形式（名前そのもの）。
  it('keys a server by name plus a digest of type, address and headers', () => {
    expect(mcpOAuthCredentialIdentity('github', { url: URL_ })).toEqual({
      key: expect.stringMatching(/^github\|[0-9a-f]{16}$/),
      legacyKey: 'github',
      url: URL_,
      fromPlugin: false,
    });
  });

  // 【補足】プラグインのサーバーは `plugin:<プラグイン名>:<サーバー名>` を接頭辞にし、別プラグインと衝突させない。
  it('prefixes a plugin server with the plugin name', () => {
    const identity = mcpOAuthCredentialIdentity('linear', {
      url: URL_,
      plugin: { id: 'linear@market', name: 'linear', path: '/p' },
    });

    expect(identity?.key).toMatch(/^plugin:linear:linear\|[0-9a-f]{16}$/);
    expect(identity).toMatchObject({ legacyKey: 'linear', fromPlugin: true });
  });

  it('gives each spelling of the same Streamable HTTP server one key', () => {
    const httpUrl = keyOf({ httpUrl: URL_ });

    expect(keyOf({ url: URL_, type: 'http' })).toBe(httpUrl);
    // A bare url is tried as Streamable HTTP first.
    // 種別指定のない url は、まず Streamable HTTP として試される。
    expect(keyOf({ url: URL_ })).toBe(httpUrl);
    expect(keyOf({ url: 'https://MCP.example.com:443/mcp/' })).toBe(httpUrl);
    // A config read without normalization, as `qwen mcp list` reads it.
    // 正規化せずに読み込んだ設定（`qwen mcp list` が読む形）。
    // 【補足】'streamable-http' という別名表記でも同じキーになること。
    expect(
      keyOf({ url: URL_, type: 'streamable-http' } as unknown as MCPServerConfig),
    ).toBe(httpUrl);
  });

  // 【補足】トランスポート種別・URL・固定ヘッダー・サーバー名のどれかが違えば別キーになる。
  it('is a new identity when the transport, address or static headers change', () => {
    const base = keyOf({ url: URL_ });

    expect(keyOf({ url: URL_, type: 'sse' })).not.toBe(base);
    expect(keyOf({ url: 'https://other.example.com/mcp' })).not.toBe(base);
    expect(keyOf({ url: URL_, headers: { 'X-Tenant': 'a' } })).not.toBe(base);
    expect(keyOf({ url: URL_ }, 'gitlab')).not.toBe(base);
  });

  // 【補足】接続先が変わらない差分（ヘッダーの順序、動的ヘッダー生成スクリプト、scope）は無視する。
  it('ignores what does not change the endpoint: header order, headersHelper, scope', () => {
    const headers = keyOf({ url: URL_, headers: { a: '1', b: '2' } });

    expect(keyOf({ url: URL_, headers: { b: '2', a: '1' } })).toBe(headers);
    expect(keyOf({ url: URL_, headersHelper: 'print-token' })).toBe(keyOf({ url: URL_ }));
    expect(keyOf({ url: URL_, scope: 'user' })).toBe(keyOf({ url: URL_ }));
  });

  // 【補足】${VAR} を展開してからハッシュするので、展開前・展開後の設定が同じキーになる。
  it('expands variables, so a raw and an expanded config agree', () => {
    vi.stubEnv('MCP_HOST', 'mcp.example.com');
    vi.stubEnv('MCP_TOKEN', 't0');

    expect(
      keyOf({ url: 'https://${MCP_HOST}/mcp', headers: { Authorization: '${MCP_TOKEN}' } }),
    ).toBe(keyOf({ url: URL_, headers: { Authorization: 't0' } }));
  });

  // 【補足】stdio（command）、SDK ホスト型、ホスト側が認証を担うサーバーはローカル OAuth を使わないので
  // ID 自体を持たない（undefined）。
  it('is undefined for servers that do not sign in with local OAuth', () => {
    expect(mcpOAuthCredentialIdentity('local', { command: 'node' })).toBeUndefined();
    expect(mcpOAuthCredentialIdentity('sdk', { type: 'sdk' })).toBeUndefined();
    expect(
      mcpOAuthCredentialIdentity('external', withMcpHostAuthentication({ url: URL_ })),
    ).toBeUndefined();
  });

  // 【補足】oauth.enabled: false はキー計算に影響しない。
  it('retains the endpoint identity when OAuth is not explicitly enabled', () => {
    expect(keyOf({ url: URL_, oauth: { enabled: false } })).toBe(keyOf({ url: URL_ }));
  });
});

// 【補足】URL 正規化の表形式テスト: ホスト名の小文字化、既定ポート削除、末尾 '/' 削除（ルートは除く）、
// フラグメント（#）削除、クエリは保持、URL でなければ前後空白の除去だけ。
describe('normalizeMcpServerUrl', () => {
  it.each([
    ['https://MCP.example.com/mcp', 'https://mcp.example.com/mcp'],
    ['https://mcp.example.com:443/mcp', 'https://mcp.example.com/mcp'],
    ['https://mcp.example.com/mcp/', 'https://mcp.example.com/mcp'],
    ['https://mcp.example.com/mcp#x', 'https://mcp.example.com/mcp'],
    ['https://mcp.example.com/', 'https://mcp.example.com/'],
    ['https://mcp.example.com/mcp?a=1', 'https://mcp.example.com/mcp?a=1'],
    [' not a url ', 'not a url'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeMcpServerUrl(input)).toBe(expected);
  });
});
