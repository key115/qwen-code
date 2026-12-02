/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as dns } from 'node:dns';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveNetworkTarget } from './network-policy.js';

// 【補足】このファイルの役割: 拡張機能のダウンロード先 URL を検証する resolveNetworkTarget() の単体テスト。
// 実体は packages/core/src/utils/network-policy.ts（policy が 'public' のときだけ
// @qwen-code/network-policy パッケージに委譲）で、extension/network-policy.ts はその再エクスポート。
// 'public' ポリシーは SSRF（サーバーサイドリクエストフォージェリ）対策として、ループバック・リンクローカル・
// プライベート IP への接続を拒否し、検証済み IP に接続先を固定（pin）する lookup / curlResolve を返す。
// github.ts / npm.ts / marketplace.ts のダウンロード処理がこれを使う。
// DNS 解決は vi.spyOn(dns, 'lookup') で差し替え、実ネットワークに依存しないようにしている。

describe('resolveNetworkTarget', () => {
  // 【補足】各テスト後に spyOn で差し替えた dns.lookup を元に戻し、テスト間でモックが漏れないようにする。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】ポリシー未指定なら検証しない: ループバック（127.0.0.1）でもそのまま通り、lookup も返さないこと。
  it('leaves unrestricted targets unchanged', async () => {
    const target = await resolveNetworkTarget('http://127.0.0.1/archive');

    expect(target.url.toString()).toBe('http://127.0.0.1/archive');
    expect(target.lookup).toBeUndefined();
  });

  // 【補足】URL オブジェクトを渡した場合は同一インスタンスを返し（toBe で参照の同一性を確認）、
  // 認証情報付き・ftp でも DNS 解決を一切行わないこと（ポリシー無しの経路は従来どおり）を確認する。
  it('preserves the unrestricted URL object without applying shared policy', async () => {
    const lookup = vi.spyOn(dns, 'lookup');
    const url = new URL('ftp://user:secret@localhost/archive#part');
    const target = await resolveNetworkTarget(url);

    expect(target).toEqual({ url });
    expect(target.url).toBe(url);
    expect(lookup).not.toHaveBeenCalled();
  });

  // 【補足】'public' でも URL の標準的な正規化（前後空白の除去・既定ポート 443 の省略）とフラグメントを保持し、
  // 戻り値のキーが url / lookup / curlResolve の 3 つであること（呼び出し側の期待する形）を確認する。
  it('keeps public normalization, fragments and the original return shape', async () => {
    const target = await resolveNetworkTarget(
      ' \nhttps://8.8.8.8:443/archive#part\t',
      'public',
    );

    expect(target.url.href).toBe('https://8.8.8.8/archive#part');
    expect(Object.keys(target).sort()).toEqual([
      'curlResolve',
      'lookup',
      'url',
    ]);
  });

  // 【補足】不正な URL では new URL() 由来の TypeError がそのまま伝わること、
  // また中断済みの AbortSignal なら URL 解析より先に中断理由（reason）で reject されることを確認する。
  it('preserves native invalid-URL errors and checks cancellation first', async () => {
    await expect(resolveNetworkTarget('invalid URL')).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(
      resolveNetworkTarget('invalid URL', 'public'),
    ).rejects.toBeInstanceOf(TypeError);
    const reason = new Error('cancelled');
    await expect(
      resolveNetworkTarget('invalid URL', undefined, AbortSignal.abort(reason)),
    ).rejects.toBe(reason);
  });

  // 【補足】'public' では http を拒否し、URL に認証情報（user:secret@）が含まれる場合も拒否すること。
  it('requires credential-free HTTPS for public targets', async () => {
    await expect(
      resolveNetworkTarget('http://example.com/archive', 'public'),
    ).rejects.toThrow('must use HTTPS');
    await expect(
      resolveNetworkTarget('https://user:secret@example.com/archive', 'public'),
    ).rejects.toThrow('must not use credentials');
  });

  // 【補足】it.each は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // IP リテラルで指定された禁止アドレス（ループバック、クラウドのメタデータ 169.254.169.254、IPv4 射影 IPv6、
  // サイトローカル fec0::、特殊用途の 2001::/3fff:: 帯、ユニークローカル fc00:: など）がすべて拒否されることを確認する。
  it.each([
    'https://127.0.0.1/archive',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/archive',
    'https://[::ffff:7f00:1]/archive',
    'https://[fec0::1]/archive',
    'https://[2001::1]/archive',
    'https://[3fff::1]/archive',
    'https://[3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff]/archive',
    'https://[fc00::1]/archive',
  ])('rejects blocked literal address %s', async (url) => {
    await expect(resolveNetworkTarget(url, 'public')).rejects.toThrow(
      'resolved to a blocked address',
    );
  });

  // 【補足】DNS が複数アドレスを返し、その中に 1 つでもプライベート IP（10.0.0.1）が混ざっていれば拒否すること。
  // 公開 IP だけ検査して通すと DNS リバインディング等で内部に接続されうるため、全件検査が必要。
  // `as never` はモックの戻り値型を合わせるための型キャスト（実行時には影響しない）。
  it('rejects a DNS answer set containing a private address', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ] as never);

    await expect(
      resolveNetworkTarget('https://packages.example/archive', 'public'),
    ).rejects.toThrow('resolved to a blocked address');
  });

  // 【補足】検証済みの IP に接続先を固定することを確認する。返された lookup を呼ぶと再解決せず 8.8.8.8 を返し、
  // curlResolve は curl の --resolve 形式（host:port:ip）になる。検証後に DNS の答えが変わる攻撃（TOCTOU）への対策。
  it('pins the validated address for the connection', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
    ] as never);

    const target = await resolveNetworkTarget(
      'https://packages.example:8443/archive',
      'public',
    );
    const callback = vi.fn();
    target.lookup?.('packages.example', { family: 0 }, callback);

    expect(callback).toHaveBeenCalledWith(null, '8.8.8.8', 4);
    expect(target.curlResolve).toBe('packages.example:8443:8.8.8.8');
  });

  // 【補足】DNS 解決が永遠に終わらない（解決しない Promise を返す）状況でも、呼び出し元が
  // AbortController.abort() すれば中断理由で即座に reject されること（ハングしないこと）を確認する。
  it('stops waiting for DNS when the caller aborts', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      () => new Promise(() => undefined),
    );
    const controller = new AbortController();
    const reason = new Error('resolution cancelled');

    const target = resolveNetworkTarget(
      'https://packages.example/archive',
      'public',
      controller.signal,
    );
    controller.abort(reason);

    await expect(target).rejects.toBe(reason);
  });

  // 【補足】公開 IPv6 アドレスは許可され、curlResolve では IPv6 を角括弧で囲んだ形式になること。
  it('allows public IPv6 targets', async () => {
    const target = await resolveNetworkTarget(
      'https://[2606:4700:4700::1111]/archive',
      'public',
    );

    expect(target.curlResolve).toBe(
      '[2606:4700:4700::1111]:443:[2606:4700:4700::1111]',
    );
  });
});
