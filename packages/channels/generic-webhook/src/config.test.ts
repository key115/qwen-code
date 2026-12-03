/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 汎用 Webhook チャネル（generic-webhook。任意の HTTP(S) エンドポイントへ
// エージェントの通知を POST する送信専用チャネル）の設定検証のテスト。
// 対象は config.ts の parseGenericWebhookConfig()（実行時の検証）と、index.ts の plugin 定義
// （plugin.management.validateConfig = 設定画面での保存前検証）。
// 重要な観点: 不正な URL / トークンを確実に拒否すること、そしてエラーメッセージに秘密情報
// （URL のクエリや Bearer トークン）をそのまま書き出さないこと（ログや UI への漏えい防止）。
import { describe, expect, it } from 'vitest';
import { parseNetworkTargetUrl } from '@qwen-code/network-policy';
import { parseGenericWebhookConfig } from './config.js';
import { plugin } from './index.js';

describe('generic webhook configuration', () => {
  // 【補足】プラグインのメタデータ: 送信専用（outboundOnly）、既定の送信先は固定 ID 'default'。
  // webhookUrl と bearerToken は秘密情報（kind: 'secret'）として画面上で伏せ字にされる。
  // envResolvableConfigFields に bearerToken があるので `$環境変数名` でトークンを参照できる
  // （webhookUrl は必須項目として別経路で環境変数参照が展開される）。allowPrivateNetwork は真偽値の項目。
  it('keeps URL and Bearer authentication secret and declares the logical target', () => {
    expect(plugin.outboundOnly).toBe(true);
    expect(plugin.defaultDeliveryTarget).toEqual({
      type: 'chat',
      id: 'default',
      label: 'Configured endpoint',
    });
    expect(plugin.requiredConfigFields).toEqual(['webhookUrl']);
    expect(plugin.envResolvableConfigFields).toEqual(['bearerToken']);
    expect(plugin.management?.fields).toMatchObject([
      {
        key: 'webhookUrl',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      { key: 'bearerToken', kind: 'secret', envResolvable: true },
      { key: 'allowPrivateNetwork', kind: 'boolean' },
    ]);
  });

  // 【補足】URL はポート・パス・クエリを含めて元の文字列のまま保持すること。allowPrivateNetwork が無ければ
  // networkPolicy は 'public'（公開ネットワークの HTTPS のみ）、true なら 'allow-private'（127.0.0.1 や http も許可）。
  // 既定を public にするのは、SSRF（サーバーから内部ネットワークへの不正アクセス）を防ぐため。
  it('preserves a complete endpoint and defaults to the public policy', () => {
    const webhookUrl = 'https://receiver.example:8443/a%20b?key=private-value';
    expect(parseGenericWebhookConfig({ webhookUrl })).toEqual({
      webhookUrl,
      networkPolicy: 'public',
    });
    expect(
      parseGenericWebhookConfig({
        webhookUrl: 'http://127.0.0.1:8080/deliver',
        allowPrivateNetwork: true,
        bearerToken: 'a-Z_0.~+/==',
      }),
    ).toEqual({
      webhookUrl: 'http://127.0.0.1:8080/deliver',
      networkPolicy: 'allow-private',
      bearerToken: 'a-Z_0.~+/==',
    });
  });

  // 【補足】設定値は元の文字列のまま保存しつつ、実際の送信時は @qwen-code/network-policy の parseNetworkTargetUrl() が
  // 標準的な正規化（末尾スラッシュ補完、大文字→小文字、既定ポート 443 の省略、国際化ドメインの Punycode 化、
  // 非 ASCII パスのパーセントエンコード）を行う。これらの入力が正当な URL として受け入れられることを確認する。
  it.each([
    ['https://receiver.example', 'https://receiver.example/'],
    ['HTTPS://RECEIVER.EXAMPLE:443/hook', 'https://receiver.example/hook'],
    ['https://例子.测试/hook', 'https://xn--fsqu00a.xn--0zwm56d/hook'],
    [
      'https://receiver.example/通知?状态=完成',
      'https://receiver.example/%E9%80%9A%E7%9F%A5?%E7%8A%B6%E6%80%81=%E5%AE%8C%E6%88%90',
    ],
  ])('allows standard URL normalization for %s', (webhookUrl, href) => {
    const config = parseGenericWebhookConfig({ webhookUrl });
    expect(config.webhookUrl).toBe(webhookUrl);
    expect(plugin.management!.validateConfig!({ webhookUrl })).toBeUndefined();
    expect(
      parseNetworkTargetUrl(config.webhookUrl, config.networkPolicy).href,
    ).toBe(href);
  });

  // 【補足】不正な URL の一覧: 未設定・空、スキーム無し / 不完全、前後の空白・改行、空白・NUL・バックスラッシュ、
  // ユーザー情報（user:pass@）、フラグメント（#）、https 以外のスキーム、範囲外ポート、public ポリシーでの http、
  // 展開されていない環境変数参照。いずれも例外になり、しかも validateConfig のエラーメッセージに
  // 'private-value'（URL に含まれる秘密の一部を模した文字列）が出てこないことを確認する。
  it.each([
    undefined,
    null,
    '',
    'receiver.example/path',
    'https:receiver.example/path',
    'https:///receiver.example/path',
    ' https://receiver.example',
    'https://receiver.example\n',
    'https://receiver.example/has space',
    'https://receiver.example/\u0000private-value',
    'https://receiver.example\\private-value',
    'https://user:private-value@receiver.example',
    'https://@receiver.example',
    'https://receiver.example/#private-value',
    'https://receiver.example/#',
    'ftp://receiver.example/private-value',
    'https://receiver.example:99999/private-value',
    'http://receiver.example/private-value',
    '$UNRESOLVED_ENDPOINT',
  ])(
    'rejects an invalid runtime endpoint without echoing it: %s',
    (webhookUrl) => {
      expect(() => parseGenericWebhookConfig({ webhookUrl })).toThrow(
        'Generic webhook URL must be',
      );
      expect(
        String(plugin.management!.validateConfig!({ webhookUrl })),
      ).not.toContain('private-value');
    },
  );

  // 【補足】不正な Bearer トークン: 空・空白・スペース入り、CRLF を含む（HTTP ヘッダーインジェクション =
  // 改行で別のヘッダーを差し込む攻撃）、非 ASCII、`=` だけ、未展開の環境変数参照、文字列以外。
  // エラーメッセージは固定文で、トークンの値は含めない。
  it.each([
    '',
    ' ',
    'token with space',
    'private-value\r\nInjected: yes',
    'é',
    '=',
    '$UNRESOLVED_TOKEN',
    42,
    null,
  ])('rejects invalid Bearer values without echoing them', (bearerToken) => {
    const config = { webhookUrl: 'https://receiver.example', bearerToken };
    expect(() => parseGenericWebhookConfig(config)).toThrow(
      /^Generic webhook Bearer token must be a valid non-empty token\.$/,
    );
    expect(String(plugin.management!.validateConfig!(config))).not.toContain(
      'private-value',
    );
  });

  // 【補足】設定画面での検証（validateConfig）では、値がまだ `$CUSTOM_URL` のような環境変数参照のままなので
  // それを許可する。ただし他の項目（トークンの形式、allowPrivateNetwork が真偽値か）は引き続き検証し、
  // 参照名として不正な形（`$CUSTOM-URL`、末尾の改行）は拒否する。
  // 一方 parseGenericWebhookConfig() では allowPrivateNetwork に null / 1 / 'false'（文字列）を渡すと拒否される
  // （'false' を真と誤解釈する事故を防ぐため、厳密に boolean だけを受け付ける）。
  it('allows references only during management validation and still checks other fields', () => {
    const validate = plugin.management!.validateConfig!;
    expect(
      validate({ webhookUrl: '$CUSTOM_URL', bearerToken: '$CUSTOM_TOKEN' }),
    ).toBeUndefined();
    expect(
      validate({ webhookUrl: '$CUSTOM_URL', bearerToken: 'bad token' }),
    ).toMatch(/Bearer token/);
    expect(
      validate({ webhookUrl: '$CUSTOM_URL', allowPrivateNetwork: 'true' }),
    ).toMatch(/boolean/);
    expect(validate({ webhookUrl: '$CUSTOM-URL' })).toMatch(/URL/);
    expect(validate({ webhookUrl: '$CUSTOM_URL\n' })).toMatch(/URL/);
    expect(
      validate({
        webhookUrl: 'https://receiver.example',
        bearerToken: '$BAD-TOKEN',
      }),
    ).toMatch(/Bearer token/);
    for (const value of [null, 1, 'false']) {
      expect(() =>
        parseGenericWebhookConfig({
          webhookUrl: 'https://receiver.example',
          allowPrivateNetwork: value,
        }),
      ).toThrow(/boolean/);
    }
  });
});
