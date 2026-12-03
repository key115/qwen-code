/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { expandMcpEnvVars } from './mcpEnvExpansion.js';

// 【補足】このファイルの役割: ./mcpEnvExpansion.ts の expandMcpEnvVars() を検証する。
// MCP サーバー設定（URL・ヘッダー・command など）に書かれた `${VAR}` / `${VAR:-default}` を
// 環境変数の値で置き換える関数で、connector/stdioConnector.ts や connector/transport/support.ts
// などから呼ばれる。シェル風の書式のうち波括弧付きだけを対象にし、URL の %XX エンコードや
// Windows 形式 %VAR% を誤って展開しないことが重要。

describe('expandMcpEnvVars', () => {
  // 【補足】展開に使う環境変数の代わり。EMPTY は「存在するが空文字」のケース用。
  const env = {
    API_HOST: 'https://api.example.com',
    TOKEN: 'secret123',
    EMPTY: '',
  };

  it('expands ${VAR}', () => {
    expect(expandMcpEnvVars('${API_HOST}/mcp', env)).toBe(
      'https://api.example.com/mcp',
    );
  });

  it('expands ${VAR:-default} when var exists', () => {
    expect(expandMcpEnvVars('${API_HOST:-fallback}/mcp', env)).toBe(
      'https://api.example.com/mcp',
    );
  });

  it('uses default value when var is missing', () => {
    expect(expandMcpEnvVars('${MISSING:-fallback}/mcp', env)).toBe(
      'fallback/mcp',
    );
  });

  // 【補足】未定義かつ既定値なしなら、空文字にせず元の文字列を残す（設定ミスに気付けるように）。
  it('preserves original when var is missing with no default', () => {
    expect(expandMcpEnvVars('${MISSING}/mcp', env)).toBe('${MISSING}/mcp');
  });

  // 【補足】波括弧なしの $VAR は展開しない（URL やコマンド中の $ を誤爆しないため）。
  it('does NOT expand bare $VAR', () => {
    expect(expandMcpEnvVars('$API_HOST/mcp', env)).toBe('$API_HOST/mcp');
  });

  it('does NOT expand Windows %VAR%', () => {
    expect(expandMcpEnvVars('%API_HOST%/mcp', env)).toBe('%API_HOST%/mcp');
  });

  // 【補足】%3A などの URL パーセントエンコーディングを %VAR% 形式と誤認して壊さないこと。
  it('preserves URL percent-encoding', () => {
    const input =
      'http://127.0.0.1:52347/legokit/ai-slides?workspace=C%3A%5CUsers%5Cexample%5Cworkspace%5Cmq7h382zcsw8dk3u';
    expect(expandMcpEnvVars(input, env)).toBe(input);
  });

  it('returns empty string unchanged', () => {
    expect(expandMcpEnvVars('', env)).toBe('');
  });

  // 【補足】値が空文字の変数は「存在する」ので空文字で置き換えられる。
  it('handles empty env value', () => {
    expect(expandMcpEnvVars('prefix-${EMPTY}-suffix', env)).toBe(
      'prefix--suffix',
    );
  });

  it('handles multiple vars in one string', () => {
    expect(expandMcpEnvVars('${API_HOST}/auth?token=${TOKEN}', env)).toBe(
      'https://api.example.com/auth?token=secret123',
    );
  });

  it('preserves multiple missing vars', () => {
    expect(expandMcpEnvVars('${FOO}/${BAR}', env)).toBe('${FOO}/${BAR}');
  });

  // 【補足】既定値の中に ':' が含まれても（http://...）、最初の ':-' だけで変数名と既定値を分けること。
  it('splits on first :- only', () => {
    expect(expandMcpEnvVars('${MISSING:-http://default}', env)).toBe(
      'http://default',
    );
  });
});
