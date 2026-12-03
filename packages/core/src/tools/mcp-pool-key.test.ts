/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-pool-key.ts の単体テスト。
// MCP サーバーへの接続（トランスポート）は、複数セッションで同じ設定なら共有（プール）して使い回す。
// その「同じ設定か」を判定するキーが fingerprint()（設定内容のハッシュ）で、connectionIdOf() は
// 「サーバー名::fingerprint」形式の接続 ID を作る。主な利用者は mcp-transport-pool.ts / mcp-pool-entry.ts /
// mcp-client-manager.ts。
// 重要な観点: 認証情報（ヘッダー・env）が 1 バイトでも違えば別キーにしないと、他人の資格情報で
// 接続を共有してしまう（credential isolation）。一方、キーの順序やセッションごとのフィルター設定の違いでは
// 同じキーにしないと、プールが無駄に分割される。
import { describe, expect, it } from 'vitest';
import { MCPServerConfig } from '../config/config.js';
import {
  canonicalOAuth,
  connectionIdOf,
  fingerprint,
  isPoolable,
  mcpTransportOf,
  parseConnectionId,
  POOLED_TRANSPORTS_DEFAULT,
} from './mcp-pool-key.js';

/** MCPServerConfig with only the named fields set (no positional undefineds). （指定したフィールドだけを設定した MCPServerConfig。位置引数に undefined を並べずに済む） */
const cfgWith = (fields: Partial<MCPServerConfig>) =>
  Object.assign(new MCPServerConfig(), fields);
// 【補足】可変長引数からトランスポート種別の Set を作る小ヘルパー（isPoolable の第 2 引数用）。
const transports = (...kinds: Array<ReturnType<typeof mcpTransportOf>>) =>
  new Set(kinds);

describe('mcp-pool-key', () => {
  // 【補足】fingerprint(): 設定内容から 16 桁の 16 進ハッシュを作る。同値なら同じ、接続に影響する差分があれば別になること。
  describe('fingerprint', () => {
    // 【補足】拡張機能のパッケージを同じパスのまま入れ替えた場合（extensionArtifactRevision が変わる）、
    // コマンドと引数が同じでも別キーになり、古いプロセスを使い回さず再接続されること。
    it('shares the same installed artifact but reconnects after a managed package swap at the same path', () => {
      const base = { command: 'node', args: ['/extensions/probe/mcp.js'] };
      const first = { ...base, extensionArtifactRevision: 'package:1' };
      expect(fingerprint(first)).toBe(fingerprint({ ...first }));
      expect(fingerprint(first)).not.toBe(
        fingerprint({ ...base, extensionArtifactRevision: 'package:2' }),
      );
      expect(fingerprint(first)).not.toBe(fingerprint(base));
    });

    it('is stable across two MCPServerConfig instances with identical content', () => {
      const a = new MCPServerConfig('node', ['./srv.js'], { FOO: 'bar' });
      const b = new MCPServerConfig('node', ['./srv.js'], { FOO: 'bar' });
      expect(fingerprint(a)).toBe(fingerprint(b));
    });

    // 【補足】オブジェクトのキー順序はハッシュ前にソートされるため、順序違いでは同じキーになること。
    it('is stable across env-key permutations (sorted before hash)', () => {
      const a = new MCPServerConfig('node', undefined, { A: '1', B: '2' });
      const b = new MCPServerConfig('node', undefined, { B: '2', A: '1' });
      expect(fingerprint(a)).toBe(fingerprint(b));
    });

    // 【補足】Authorization ヘッダーの値が違えば必ず別キー。同じだと別ユーザーのトークンで接続を共有してしまう。
    it('diverges on any byte change in env value (critical for credential isolation)', () => {
      const a = cfgWith({
        httpUrl: 'https://api.example.com',
        headers: { Authorization: 'Bearer tokenA' },
      });
      const b = cfgWith({
        httpUrl: 'https://api.example.com',
        headers: { Authorization: 'Bearer tokenB' },
      });
      expect(fingerprint(a)).not.toBe(fingerprint(b));
    });

    it('diverges on header-key permutation only via value (keys are sorted)', () => {
      const a = cfgWith({
        httpUrl: 'https://x',
        headers: { 'X-A': '1', 'X-B': '2' },
      });
      const b = cfgWith({
        httpUrl: 'https://x',
        headers: { 'X-B': '2', 'X-A': '1' },
      });
      expect(fingerprint(a)).toBe(fingerprint(b));
    });

    // 【補足】includeTools/excludeTools/trust/description は接続後にセッション側で適用する設定なので、
    // 接続（プロセス）自体は共有できる → 同じキーになること。
    it('SAME key when includeTools/excludeTools/trust/description differ (per-session filters excluded)', () => {
      const a = cfgWith({
        command: 'node',
        args: ['s.js'],
        trust: false,
        description: 'A',
        includeTools: ['onlyA'],
        excludeTools: ['notA'],
      });
      const b = cfgWith({
        command: 'node',
        args: ['s.js'],
        trust: true,
        description: 'B',
      });
      expect(fingerprint(a)).toBe(fingerprint(b));
    });

    it.each([
      // In-range values on both sides: enforced policy differs, so the pool
      // must split. (Both 2_000_000 and 3_000_000 clamp to the same enforced
      // appResourceTimeoutMs ceiling, so the timeout arm needs in-range
      // values to keep asserting isolation.)
      //
      // 日本語
      // 両側とも範囲内の値: 実際に適用されるポリシーが異なるので、プールは分けなければならない。
      // （2_000_000 と 3_000_000 はどちらも同じ appResourceTimeoutMs の上限に丸められるので、
      // タイムアウト側のケースでは分離を検証し続けるために範囲内の値を使う。）
      { setting: 'appResourceMaxBytes', low: 2_000_000, high: 3_000_000 },
      { setting: 'appResourceTimeoutMs', low: 20_000, high: 30_000 },
    ] as const)(
      'isolates pooled tools with different $setting limits',
      ({ setting, low, high }) => {
        const base = { command: 'node' };
        expect(fingerprint(base)).not.toBe(
          fingerprint({ ...base, [setting]: low }),
        );
        expect(fingerprint({ ...base, [setting]: low })).not.toBe(
          fingerprint({ ...base, [setting]: high }),
        );
      },
    );

    // 【補足】ハッシュには「設定値そのもの」ではなく「実際に適用される値」（既定値補完・上限丸め・不正値無視の後）を使うこと。
    // 結果が同じになる設定同士でプールが無駄に分かれるのを防ぐ。
    it('hashes App resource limits at their enforced values', () => {
      const base = { command: 'node' };
      // Unset and the explicit default enforce the same 1 MiB limit.
      // 未設定と、既定値の明示指定は、どちらも同じ 1 MiB の上限になる。
      expect(fingerprint(base)).toBe(
        fingerprint({ ...base, appResourceMaxBytes: 1_048_576 }),
      );
      // Two over-ceiling values clamp to the same enforced limit.
      // 上限を超える 2 つの値は、同じ適用上限に丸められる。
      expect(fingerprint({ ...base, appResourceMaxBytes: 8_388_608 })).toBe(
        fingerprint({ ...base, appResourceMaxBytes: 4_194_304 }),
      );
      expect(fingerprint({ ...base, appResourceTimeoutMs: 2_000_000 })).toBe(
        fingerprint({ ...base, appResourceTimeoutMs: 3_000_000 }),
      );
      // A non-numeric value behaves exactly like unset at the read site.
      // 数値でない値は、読み取り側では未設定とまったく同じに扱われる。
      // 【補足】`as unknown as number` は型チェックを回避して不正な型の値を渡すための二段キャスト。
      expect(fingerprint(base)).toBe(
        fingerprint({
          ...base,
          appResourceMaxBytes: '4194304' as unknown as number,
        }),
      );
      expect(fingerprint(base)).toBe(
        fingerprint({
          ...base,
          appResourceTimeoutMs: '30000' as unknown as number,
        }),
      );
    });

    it('produces a 16-char hex string', () => {
      const fp = fingerprint(new MCPServerConfig('node'));
      expect(fp).toMatch(/^[0-9a-f]{16}$/);
    });

    // 【補足】versionNegotiation（MCP プロトコルのバージョン交渉方式）: 未指定は 'legacy' と同じ扱いで同キー、
    // 'auto' は接続時の挙動が変わるので別キーになること。
    it('separates explicit automatic negotiation from the default legacy mode', () => {
      const base = { command: 'node' } as MCPServerConfig;
      const legacy = {
        ...base,
        versionNegotiation: 'legacy',
      } as MCPServerConfig;
      const automatic = {
        ...base,
        versionNegotiation: 'auto',
      } as MCPServerConfig;

      expect(fingerprint(base)).toBe(fingerprint(legacy));
      expect(fingerprint(base)).not.toBe(fingerprint(automatic));
    });
  });

  // 【補足】canonicalOAuth(): fingerprint に含める OAuth 設定を正規化（無効設定は null に統一、配列はソート）する。
  // 「V21-9」「W88」は設計レビュー時の指摘番号と思われる【推測】。
  describe('canonicalOAuth (V21-9)', () => {
    it('collapses undefined / null / {} / {enabled:false} to the same null', () => {
      expect(canonicalOAuth(undefined)).toBeNull();
      expect(canonicalOAuth(null)).toBeNull();
      expect(canonicalOAuth({ enabled: false })).toBeNull();
    });

    it('produces stable shape for enabled configs (scope-sorted)', () => {
      const a = canonicalOAuth({ enabled: true, scopes: ['b', 'a'] });
      const b = canonicalOAuth({ enabled: true, scopes: ['a', 'b'] });
      expect(a).toEqual(b);
    });

    it('also sorts audiences (W88)', () => {
      const a = canonicalOAuth({ enabled: true, audiences: ['b', 'a'] });
      const b = canonicalOAuth({ enabled: true, audiences: ['a', 'b'] });
      expect(a).toEqual(b);
    });

    // 【補足】以前は正規化で一部フィールドが落ちていて、異なる OAuth 設定が同じキーに衝突していた（W88）。
    // 各フィールドの違いが正規化結果に反映されることを確認する回帰テスト。
    it.each([
      ['clientSecret', { clientSecret: 'shh' }],
      ['audiences', { audiences: ['aud1'] }],
      ['redirectUri', { redirectUri: 'https://x/cb' }],
      ['tokenParamName', { tokenParamName: 'access_token' }],
      ['registrationUrl', { registrationUrl: 'https://x/reg' }],
    ])(
      'distinguishes fingerprints on %s (W88 — pre-fix collided)',
      (_field, diff) => {
        const base = {
          enabled: true as const,
          clientId: 'id',
          authorizationUrl: 'https://x/authz',
          tokenUrl: 'https://x/token',
          scopes: ['a'],
        };
        const a = canonicalOAuth(base);
        const b = canonicalOAuth({ ...base, ...diff });
        expect(a).not.toEqual(b);
      },
    );
  });

  // 【補足】mcpTransportOf(): 設定のどのフィールドが埋まっているかでトランスポート種別を判定する。
  describe('mcpTransportOf', () => {
    it('classifies stdio when command present', () => {
      expect(mcpTransportOf(new MCPServerConfig('node'))).toBe('stdio');
    });
    it('classifies sdk via isSdkMcpServerConfig', () => {
      const cfg = cfgWith({ type: 'sdk' });
      expect(mcpTransportOf(cfg)).toBe('sdk');
    });
    it('classifies http when httpUrl set', () => {
      expect(mcpTransportOf(cfgWith({ httpUrl: 'https://api.x.com' }))).toBe(
        'http',
      );
    });
    it('returns unknown when no transport-defining field', () => {
      expect(mcpTransportOf(new MCPServerConfig())).toBe('unknown');
    });
  });

  // 【補足】isPoolable(): その設定の接続をプール（共有）してよいか。既定では stdio と websocket のみ共有し、
  // http は運用者が pooledTransports で明示的に有効化した場合だけ共有する。SDK MCP（同一プロセス内の
  // サーバー）は共有の意味がないので常に対象外。
  describe('isPoolable + POOLED_TRANSPORTS_DEFAULT', () => {
    it('stdio is poolable by default', () => {
      expect(
        isPoolable(new MCPServerConfig('node'), POOLED_TRANSPORTS_DEFAULT),
      ).toBe(true);
    });
    it('http is NOT poolable by default (V21 C8 / opt-in)', () => {
      const cfg = cfgWith({ httpUrl: 'https://x' });
      expect(isPoolable(cfg, POOLED_TRANSPORTS_DEFAULT)).toBe(false);
    });
    it('http IS poolable when operator opts in via pooledTransports', () => {
      const cfg = cfgWith({ httpUrl: 'https://x' });
      expect(isPoolable(cfg, transports('stdio', 'websocket', 'http'))).toBe(
        true,
      );
    });
    it('SDK MCP is never poolable (always bypass)', () => {
      const cfg = cfgWith({ type: 'sdk' });
      // Even with sdk in pooledTransports, isPoolable returns false.
      // pooledTransports に sdk を含めても、isPoolable は false を返す。
      expect(isPoolable(cfg, transports('stdio', 'websocket', 'sdk'))).toBe(
        false,
      );
    });
  });

  // 【補足】接続 ID の生成と解析が往復できること。サーバー名自体に区切り文字 "::" を含んでも、
  // 最後の "::" で分割（lastIndexOf）するので正しく復元できること。
  describe('connectionIdOf + parseConnectionId', () => {
    it.each([
      ['round-trips for normal server names', 'foo'],
      // Edge: user with namespaced server name like "ext::github".
      // 境界ケース: "ext::github" のように名前空間付きのサーバー名を使うユーザー。
      [
        'handles server names containing the :: separator by using lastIndexOf',
        'ext::github',
      ],
    ])('%s', (_title, serverName) => {
      const cfg = new MCPServerConfig('node');
      const parsed = parseConnectionId(connectionIdOf(serverName, cfg));
      expect(parsed.serverName).toBe(serverName);
      expect(parsed.fingerprint).toBe(fingerprint(cfg));
    });
  });
});
