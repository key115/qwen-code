/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: hosted-harness-profile.ts の validateHostedHarnessProfile()（`qwen serve
// --profile hosted-harness` 起動時のオプション検証）と hostedHarnessMaxSessions()（同時セッション上限の読み取り）の
// ユニットテスト。Hosted Harness は制御プレーンの背後でだけ動く専用プロファイルなので、ループバック限定・
// HTTP ブリッジ必須・Bearer トークン必須・Web UI や WebSocket トンネル不可といった制約が、起動前に
// 例外で正しく強制されるか（そして通常のデーモン起動は妨げないか）を確認する。
// 本番での呼び出し元: packages/cli/src/serve/run-qwen-serve.ts、server.ts。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hostedHarnessMaxSessions,
  validateHostedHarnessProfile,
} from './hosted-harness-profile.js';

// 【補足】通常の `qwen serve` 相当の最小オプション（ループバック + HTTP ブリッジ）。各テストはこれに上書きして使う。
// `as const` はリテラル型 'http-bridge' として扱わせる指定（付けないと string 型に広がり ServeOptions の mode 型に合わない）。
const options = {
  port: 0,
  hostname: '127.0.0.1',
  mode: 'http-bridge' as const,
};

describe('Hosted Harness profile', () => {
  // 【補足】profile 未指定（通常のデーモン）なら、ハーネス専用の検証は行わず例外を投げないことを検証する。
  it('leaves the ordinary daemon available', () => {
    expect(() => validateHostedHarnessProfile(options)).not.toThrow();
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        experimentalPairedEngines: true,
      }),
    ).not.toThrow();
  });

  // 【補足】hosted-harness の必須条件（ループバック、HTTP ブリッジ、トークン、Web UI 無効、sha256 の能力ダイジェスト）を
  // すべて満たす構成が受理されることを検証する。
  it('accepts loopback no-tool deployment credentials', () => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        profile: 'hosted-harness',
        token: 'harness-secret',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      }),
    ).not.toThrow();
  });

  // 【補足】Runtime Broker（ランタイム仲介サービス）の URL とトークンを両方指定した構成が受理されることを検証する。
  it('accepts the Hosted Broker credential pair', () => {
    const privateOptions = {
      ...options,
      profile: 'hosted-harness' as const,
      token: 'harness-secret',
      serveWebShell: false,
      hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
      managedRuntimeBrokerUrl: 'http://127.0.0.1:8080',
      managedRuntimeBrokerToken: 'broker-secret',
    };
    expect(() => validateHostedHarnessProfile(privateOptions)).not.toThrow();
  });

  // 【補足】正しい hosted 構成から 1 項目だけ不正な値に変えたとき、それぞれ該当するエラーメッセージで拒否されることを検証する。
  // 例: 0.0.0.0 で待ち受け（外部公開）、native モード、空トークン、Web UI 有効、WebSocket トンネル、ブラウザ Origin 許可、
  // Broker の URL だけ指定（トークン無し）、不正な形式のダイジェスト。
  // `({ error, ...option })` は分割代入で error を取り出し、残りのプロパティを option にまとめる構文。
  it.each([
    { hostname: '0.0.0.0', error: 'loopback' },
    { mode: 'native' as const, error: '--http-bridge' },
    { token: '', error: 'bearer token' },
    { serveWebShell: true, error: '--no-web' },
    { enableSessionShell: true, error: 'WebSocket tunnels' },
    { clientMcpOverWs: true, error: 'WebSocket tunnels' },
    { cdpTunnelOverWs: true, error: 'WebSocket tunnels' },
    { allowOrigins: ['https://example.com'], error: 'browser origins' },
    {
      experimentalPairedEngines: true,
      error: 'does not pair execution engines',
    },
    {
      managedRuntimeBrokerUrl: 'http://127.0.0.1:8080',
      error: 'both URL and token',
    },
    { hostedHarnessCapabilityDigest: 'invalid', error: 'sha256' },
  ])('rejects invalid hosted configuration: %j', ({ error, ...option }) => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        profile: 'hosted-harness',
        token: 'harness-secret',
        serveWebShell: false,
        hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
        ...option,
      }),
    ).toThrow(error);
  });

  // 【補足】未実装の実験的な Managed Gateway / Runtime ワーカー系オプションは、profile に関係なく拒否されることを検証する。
  // experimentalManagedRuntimeToken: '' のように空文字でも「指定された」とみなして拒否する点に注意。
  it.each([
    { experimentalManagedAgents: true },
    { experimentalManagedRuntimeWorker: true },
    { experimentalManagedRuntimeAutoLocal: true },
    { experimentalManagedRuntimeUrl: 'http://127.0.0.1:8080' },
    { experimentalManagedRuntimeToken: '' },
  ])('rejects an unsupported experimental option: %j', (option) => {
    expect(() =>
      validateHostedHarnessProfile({ ...options, ...option }),
    ).toThrow('not implemented');
  });

  // 【補足】ワークプール（制御プレーンから仕事を取得するポーリング方式）関連の環境変数の検証。
  // vi.stubEnv で環境変数を一時的に差し替え、afterEach の vi.unstubAllEnvs() で元に戻してテスト間の干渉を防ぐ。
  describe('work pull', () => {
    const hosted = {
      ...options,
      profile: 'hosted-harness' as const,
      token: 'harness-secret',
      serveWebShell: false,
      hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
    };
    afterEach(() => vi.unstubAllEnvs());

    // 【補足】ワーク URL とインスタンス ID（プール内でこのプロセスを識別する ID）が揃っていれば受理されることを検証する。
    it('accepts a pool member with a work URL', () => {
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_URL', 'http://127.0.0.1:8081');
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', 'pod-a');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
    });

    // 【補足】ワーク URL 指定時の拒否条件を検証する: インスタンス ID が無い / ループバック以外なのに HTTP（HTTPS 必須）/
    // TLS 証明書指定（取得した仕事はこのプロセス自身の平文ループバックリスナー経由で読むため TLS とは両立しない）。
    // テスト名の `$error` は Vitest の it.each でオブジェクトのプロパティを埋め込む記法。
    it.each([
      {
        url: 'http://127.0.0.1:8081',
        error: 'requires QWEN_HOSTED_HARNESS_INSTANCE_ID',
      },
      {
        url: 'http://managed-agent.internal',
        instanceId: 'pod-a',
        error: 'HTTPS outside the loopback interface',
      },
      {
        url: 'http://127.0.0.1:8081',
        instanceId: 'pod-a',
        tlsCert: 'cert.pem',
        error: 'does not support TLS',
      },
    ])('rejects $error', ({ url, instanceId, tlsCert, error }) => {
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_URL', url);
      vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', instanceId);
      expect(() =>
        validateHostedHarnessProfile({ ...hosted, tlsCert }),
      ).toThrow(error);
    });

    // 【補足】同時に常駐できるセッション数の上限（QWEN_HOSTED_HARNESS_MAX_SESSIONS）に正の整数を指定すると、受理されてその値が読めることを検証する。
    it('accepts a positive resident Session limit', () => {
      vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_SESSIONS', '200');
      expect(() => validateHostedHarnessProfile(hosted)).not.toThrow();
      expect(hostedHarnessMaxSessions()).toBe(200);
    });

    // 【補足】空文字・0・負数・小数・先頭 0・数字以外・10 桁以上（上限は 9 桁）を、正の整数でないとして拒否することを検証する。
    it.each(['', '0', '-1', '1.5', '01', 'ten', '1000000000'])(
      'rejects the resident Session limit %j',
      (value) => {
        vi.stubEnv('QWEN_HOSTED_HARNESS_MAX_SESSIONS', value);
        expect(() => validateHostedHarnessProfile(hosted)).toThrow(
          'QWEN_HOSTED_HARNESS_MAX_SESSIONS must be a positive integer',
        );
      },
    );
  });

  // 【補足】hosted-harness 以外のプロファイルで Broker 用オプションを指定したら拒否することを検証する（指定ミスの見落とし防止）。
  it('rejects broker options outside hosted mode', () => {
    expect(() =>
      validateHostedHarnessProfile({
        ...options,
        managedRuntimeBrokerToken: 'secret',
      }),
    ).toThrow('require --profile hosted-harness');
  });
});
