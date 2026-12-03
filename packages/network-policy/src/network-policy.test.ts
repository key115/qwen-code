/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as dns, type LookupAddress } from 'node:dns';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  NetworkPolicyError,
  parseNetworkTargetUrl,
  resolveNetworkTarget,
} from './network-policy.js';

// 【補足】このファイルの役割: network-policy.ts（外部送信先の URL と DNS 解決結果を検証して SSRF を防ぐモジュール）の単体テスト。
// - parseNetworkTargetUrl: URL 形式だけの検証（DNS を引かない）
// - resolveNetworkTarget: IP アドレス範囲のポリシー（public / allow-private）、DNS の全回答の検査、
//   検証済みアドレスへの接続固定（lookup / curlResolve）、中断（AbortSignal）
// 実際の DNS には問い合わせず、node:dns の promises.lookup を vi.spyOn で差し替えて回答を固定する。
//
// 【補足】mockDns: dns.lookup が指定のアドレス配列を返すようにする。as never は型を合わせるための逃げ（オーバーロードが多いため）。
function mockDns(addresses: LookupAddress[]) {
  return vi.spyOn(dns, 'lookup').mockResolvedValue(addresses as never);
}

// 【補足】IP アドレスから URL を作る。IPv6（':' を含む）は URL の仕様どおり [ ] で囲む。
function addressUrl(address: string, protocol = 'https:'): string {
  const host = address.includes(':') ? `[${address}]` : address;
  return `${protocol}//${host}/deliver`;
}

// 【補足】各テスト後に spyOn の差し替えを元に戻し、テスト間でモックが漏れないようにする。
afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseNetworkTargetUrl', () => {
  // 【補足】ポリシー引数が渡されなかった（undefined）場合に「緩い側（allow-private）」とみなさず拒否すること。
  // 設定漏れがそのまま内部ネットワークへのアクセス許可にならない（fail closed）ための確認。
  it('does not turn a missing runtime policy into private access', () => {
    expect(() =>
      parseNetworkTargetUrl('http://127.0.0.1/', undefined as never),
    ).toThrow(NetworkPolicyError);
  });

  // 【補足】設定値の検証時点では DNS を引かない（起動時に名前解決できなくても設定エラーにしない）こと。
  it('validates configuration without resolving the hostname', () => {
    const lookup = vi.spyOn(dns, 'lookup');
    const target = parseNetworkTargetUrl(
      'http://receiver.internal:8080/deliver',
      'allow-private',
    );

    expect(target.href).toBe('http://receiver.internal:8080/deliver');
    expect(lookup).not.toHaveBeenCalled();
  });

  // 【補足】URL 内の認証情報（user:secret@）はどのポリシーでも拒否する。ログ等への資格情報漏えいを防ぐため。
  // it.each は配列の各値でテストを繰り返す（JUnit の @ParameterizedTest 相当）。%s にはその値が入る。
  it.each(['public', 'allow-private'] as const)(
    'rejects embedded credentials under %s policy',
    (policy) => {
      expect(() =>
        parseNetworkTargetUrl('https://user:secret@example.com/', policy),
      ).toThrow(NetworkPolicyError);
    },
  );

  // 【補足】public での http、ftp などの非対応スキーム、相対 URL を拒否すること。
  it.each([
    ['http://example.com/', 'public'],
    ['ftp://example.com/', 'allow-private'],
    ['/relative', 'allow-private'],
  ] as const)('rejects %s with policy %s', (url, policy) => {
    expect(() => parseNetworkTargetUrl(url, policy)).toThrow(
      NetworkPolicyError,
    );
  });

  // 【補足】既存の呼び出し元との互換性: 前後の空白・制御文字の除去、ホストの小文字化、既定ポートの省略、フラグメント保持。URL オブジェクトを渡せばそのまま返す。
  it('preserves URL normalization and fragments for existing public callers', () => {
    const target = parseNetworkTargetUrl(
      ' \nhttps://EXAMPLE.com:443/archive#part\t',
      'public',
    );
    expect(target.href).toBe('https://example.com/archive#part');
    expect(parseNetworkTargetUrl(target, 'public')).toBe(target);
  });
});

describe('resolveNetworkTarget address policies', () => {
  // 【補足】プライベートアドレス（10/8・127/8・172.16/12・192.168/16・::1・fc00::/7・IPv4 射影形式の同等アドレス）は:
  // - public ポリシーでは拒否
  // - allow-private では http / https とも許可
  // IP リテラルの URL なので DNS は一切引かない（lookup が呼ばれない）ことも確認する。
  it.each([
    '10.0.0.1',
    '10.255.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    '::1',
    'fc00::1',
    'fdff:ffff:ffff:ffff:ffff:ffff:ffff:fffe',
    '::ffff:127.0.0.1',
    '::ffff:c0a8:1',
  ])('requires private opt-in for %s', async (address) => {
    const lookup = vi.spyOn(dns, 'lookup');
    await expect(
      resolveNetworkTarget(addressUrl(address), 'public'),
    ).rejects.toThrow(NetworkPolicyError);

    for (const protocol of ['http:', 'https:']) {
      const target = await resolveNetworkTarget(
        addressUrl(address, protocol),
        'allow-private',
      );
      expect(target.url.protocol).toBe(protocol);
      expect(target.address).toBeTruthy();
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  // 【補足】どのポリシーでも決して許可しない特殊用途アドレスの一覧。例:
  // 0.0.0.0/8（未指定）、100.64/10（キャリアグレード NAT。100.100.100.200 はクラウドのメタデータサーバー）、
  // 169.254/16（リンクローカル。169.254.169.254 は AWS 等のメタデータサーバー）、ドキュメント用・ベンチマーク用範囲、
  // マルチキャスト・予約・ブロードキャスト、IPv6 のリンクローカル・マルチキャスト・NAT64（64:ff9b::）・Teredo / 6to4（2001::/23, 2002::/16）、
  // AWS の IPv6 メタデータ（fd00:ec2::254、省略なし表記も含む）、IPv4 射影/変換形式で上記を包んだもの。
  // メタデータサーバーに到達されるとクラウドの認証情報が盗まれうるため、allow-private でも拒否する。
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '100.127.255.254',
    '169.254.169.254',
    '169.254.1.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.254',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '64:ff9b::a00:1',
    '2001::1',
    '2001:1::1',
    '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff',
    '2001:db8::1',
    '2002::1',
    '2002:a00:1::',
    '2002:7f00:1::',
    '2002:a9fe:a9fe::',
    '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    '3fff::1',
    'fd00:ec2::254',
    'fd00:0ec2:0000:0000:0000:0000:0000:0254',
    '::ffff:169.254.169.254',
    '::ffff:6464:64c8',
    '::ffff:0:7f00:1',
    '::ffff:0:a9fe:a9fe',
    '::ffff:0:808:808',
    '::ffff:1:808:808',
  ])('never permits the special address %s', async (address) => {
    for (const policy of ['public', 'allow-private'] as const) {
      await expect(
        resolveNetworkTarget(addressUrl(address), policy),
      ).rejects.toThrow(NetworkPolicyError);
    }
  });

  // 【補足】公開アドレスは HTTPS なら両ポリシーで許可、HTTP は拒否（盗聴・改ざん防止のため public 宛ては HTTPS 必須）。
  // 範囲の境界のすぐ外側の値（100.63.x / 100.128.x / 172.15.x / 172.32.x / 2001:200:: など）で、範囲判定の境界ミスがないことも確認する。
  // クエリやフラグメントを含む URL が変更されずに返ることも見ている。
  it.each([
    '8.8.8.8',
    '100.63.255.254',
    '100.128.0.1',
    '172.15.255.254',
    '172.32.0.1',
    '2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    '2001:200::',
    '2001:4860:4860::8888',
    '2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    '2003::',
    '2606:4700:4700::1111',
    '::ffff:808:808',
  ])('allows public HTTPS but rejects public HTTP at %s', async (address) => {
    const url = `${addressUrl(address)}?topic=build%20result&tag=a&tag=b#details`;
    for (const policy of ['public', 'allow-private'] as const) {
      const target = await resolveNetworkTarget(url, policy);
      expect(target.url.href).toBe(url);
      await expect(
        resolveNetworkTarget(addressUrl(address, 'http:'), policy),
      ).rejects.toThrow(NetworkPolicyError);
    }
  });

  // 【補足】DNS が複数アドレスを返した場合は「全部」を検査する。HTTP（平文）はプライベート宛てのみ許可なので、
  // 1 つでも公開アドレスが混じれば拒否。HTTPS なら allow-private で通り、先頭の 10.0.0.1 に固定される。
  // public ではプライベートアドレスが含まれるので拒否。
  it('requires every HTTP answer to be private, even when the first is private', async () => {
    mockDns([
      { address: '10.0.0.1', family: 4 },
      { address: '8.8.8.8', family: 4 },
    ]);

    await expect(
      resolveNetworkTarget('http://receiver.test/', 'allow-private'),
    ).rejects.toThrow('require private addresses');
    await expect(
      resolveNetworkTarget('https://receiver.test/', 'allow-private'),
    ).resolves.toMatchObject({ address: '10.0.0.1', family: 4 });
    await expect(
      resolveNetworkTarget('https://receiver.test/', 'public'),
    ).rejects.toThrow(NetworkPolicyError);
  });

  // 【補足】2 番目以降の DNS 回答にメタデータアドレスが紛れていても見逃さないこと（先頭だけ見る実装の回帰を防ぐ）。
  it.each(['public', 'allow-private'] as const)(
    'checks later DNS answers for metadata under %s policy',
    async (policy) => {
      mockDns([
        { address: '8.8.8.8', family: 4 },
        { address: 'fd00:ec2::254', family: 6 },
      ]);

      await expect(
        resolveNetworkTarget('https://receiver.test/', policy),
      ).rejects.toThrow(NetworkPolicyError);
    },
  );

  // 【補足】DNS が省略なし表記や大文字で返す IPv6（IPv4 射影形式のループバック・AWS メタデータ）も正しく分類できること。mockResolvedValueOnce は次の 1 回だけ別の値を返す。
  it('classifies expanded mapped IPv6 and metadata DNS answers', async () => {
    const lookup = mockDns([{ address: '0:0:0:0:0:ffff:7f00:1', family: 6 }]);
    await expect(
      resolveNetworkTarget('http://receiver.test/', 'allow-private'),
    ).resolves.toMatchObject({ address: '0:0:0:0:0:ffff:7f00:1', family: 6 });

    lookup.mockResolvedValueOnce([
      { address: 'FD00:0EC2:0:0:0:0:0:0254', family: 6 },
    ] as never);
    await expect(
      resolveNetworkTarget('https://receiver.test/', 'allow-private'),
    ).rejects.toThrow(NetworkPolicyError);
  });

  // 【補足】IPv4 射影形式（::ffff:a.b.c.d）に似ているが別物の IPv6 回答は、公開アドレスの後に来ても拒否すること。
  it.each([
    '::ffff:0:7f00:1',
    '::ffff:0:a9fe:a9fe',
    '0:0:0:0:ffff:0:808:808',
    '::ffff:1:808:808',
  ])(
    'rejects a non-mapped IPv6 DNS answer after a public answer: %s',
    async (address) => {
      mockDns([
        { address: '8.8.8.8', family: 4 },
        { address, family: 6 },
      ]);
      for (const policy of ['public', 'allow-private'] as const) {
        await expect(
          resolveNetworkTarget('https://receiver.test/', policy),
        ).rejects.toThrow(NetworkPolicyError);
      }
    },
  );

  // 【補足】IPv4 射影 IPv6 の様々な表記（省略・ゼロ埋め・大文字・ドット表記混在）について [アドレス, public で許可?, allow-private で許可?] を確認する。
  // 許可される場合は、正規化した文字列ではなく DNS が返した生の表記のまま address / curlResolve / lookup に使われること
  // （表記を書き換えると接続先が変わる・curl が解釈できない等の不整合を防ぐ）。
  it.each([
    ['::ffff:8.8.8.8', true, true],
    ['0:0:0:0:0:ffff:808:808', true, true],
    ['0::ffff:0808:0808', true, true],
    ['0000:0000:0000:0000:0000:FFFF:8.8.8.8', true, true],
    ['::ffff:127.0.0.1', false, true],
    ['0:0:0:0:0:ffff:7f00:1', false, true],
    ['0::FFFF:127.0.0.1', false, true],
    ['::ffff:169.254.169.254', false, false],
    ['0:0:0:0:0:ffff:a9fe:a9fe', false, false],
    ['0::FFFF:169.254.169.254', false, false],
  ] as const)(
    'classifies the raw mapped DNS answer %s without changing the pinned address',
    async (address, publicAllowed, privateAllowed) => {
      mockDns([{ address, family: 6 }]);
      for (const [policy, allowed] of [
        ['public', publicAllowed],
        ['allow-private', privateAllowed],
      ] as const) {
        const pending = resolveNetworkTarget('https://receiver.test/', policy);
        if (!allowed) {
          await expect(pending).rejects.toThrow(NetworkPolicyError);
          continue;
        }
        const target = await pending;
        expect(target.address).toBe(address);
        expect(target.family).toBe(6);
        expect(target.curlResolve).toBe(`receiver.test:443:[${address}]`);
        const callback = vi.fn();
        target.lookup('receiver.test', { all: true }, callback);
        expect(callback).toHaveBeenCalledWith(null, [{ address, family: 6 }]);
      }
    },
  );
});

describe('resolved connection targets', () => {
  // 【補足】DNS 解決後に返る lookup は「最初に検証したアドレス」に固定される:
  // 1. 初回解決で 10.0.0.1 と ::1 が返る → 先頭の 10.0.0.1 を選ぶ
  // 2. その後 DNS の答えをメタデータアドレスに変えても（DNS リバインディング攻撃の再現）、lookup は 10.0.0.1 を返し続ける
  // 3. lookup の 2 つの呼び出し形式（単一アドレス / all: true の配列）の両方に対応し、DNS は 1 回しか引かない
  // 4. curl / git 用の --resolve 文字列も同じアドレスになる
  it('pins one checked answer for both direct lookup forms and proxy callers', async () => {
    const dnsLookup = mockDns([
      { address: '10.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ]);
    const target = await resolveNetworkTarget(
      'http://receiver.test:8080/deliver',
      'allow-private',
    );
    dnsLookup.mockResolvedValue([
      { address: '169.254.169.254', family: 4 },
    ] as never);
    const callback = vi.fn();
    target.lookup('receiver.test', { family: 0 }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, '10.0.0.1', 4);
    target.lookup('receiver.test', { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [
      { address: '10.0.0.1', family: 4 },
    ]);
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(dnsLookup).toHaveBeenCalledWith('receiver.test', {
      all: true,
      verbatim: true,
    });
    expect(target).toMatchObject({
      address: '10.0.0.1',
      family: 4,
      curlResolve: 'receiver.test:8080:10.0.0.1',
    });
  });

  // 【補足】固定済みの lookup を別ホスト名の解決に流用されたら ENOTFOUND を返し、検証していない宛先へ接続させないこと。
  it('refuses to use a pinned lookup for another hostname', async () => {
    mockDns([{ address: '8.8.8.8', family: 4 }]);
    const target = await resolveNetworkTarget(
      'https://receiver.test/',
      'public',
    );
    const callback = vi.fn();
    target.lookup('other.test', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ENOTFOUND' }),
      '',
      0,
    );
  });

  // 【補足】IPv6 リテラル URL で、curlResolve に [ ] 付き表記とスキームの既定ポート（http なら 80）が入ること。
  it('preserves IPv6 address syntax and the protocol default port', async () => {
    const target = await resolveNetworkTarget('http://[::1]/', 'allow-private');
    expect(target.curlResolve).toBe('[::1]:80:[::1]');
    expect(target).toMatchObject({ address: '::1', family: 6 });
    const callback = vi.fn();
    target.lookup('[::1]', { family: 6 }, callback);
    expect(callback).toHaveBeenCalledWith(null, '::1', 6);
  });

  // 【補足】DNS 回答が空なら許可しない（fail closed）。
  it('fails closed on an empty DNS answer', async () => {
    mockDns([]);
    await expect(
      resolveNetworkTarget('https://receiver.test/', 'public'),
    ).rejects.toThrow(NetworkPolicyError);
  });

  // 【補足】DNS 自体の失敗（EAI_AGAIN 等）は NetworkPolicyError に包まず元のエラーをそのまま投げる。呼び出し側が一時的な通信エラーとして再試行判定できるようにするため。
  it('preserves DNS failures for transport error classification', async () => {
    const error = Object.assign(new Error('DNS unavailable'), {
      code: 'EAI_AGAIN',
    });
    vi.spyOn(dns, 'lookup').mockRejectedValue(error);
    await expect(
      resolveNetworkTarget('https://receiver.test/', 'public'),
    ).rejects.toBe(error);
  });

  // 【補足】すでに中断済みの AbortSignal を渡すと、URL 検証や DNS 解決を始める前に中断理由（reason）で reject すること。
  it('does not begin resolution when already cancelled', async () => {
    const lookup = vi.spyOn(dns, 'lookup');
    const reason = new Error('cancelled');
    await expect(
      resolveNetworkTarget('invalid URL', 'public', AbortSignal.abort(reason)),
    ).rejects.toBe(reason);
    expect(lookup).not.toHaveBeenCalled();
  });

  // 【補足】DNS 応答が返らない（永遠に解決しない Promise）状況でも、中断すれば待たずに reason で reject すること。
  it('stops waiting for DNS on cancellation', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      () => new Promise(() => undefined),
    );
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const pending = resolveNetworkTarget(
      'https://receiver.test/',
      'allow-private',
      controller.signal,
    );
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});
