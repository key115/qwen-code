/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as dns } from 'node:dns';
import { BlockList, isIP, SocketAddress, type LookupFunction } from 'node:net';

// 【補足】このファイルの役割: 外部へ送る HTTP(S) リクエストの宛先を検証し、SSRF（サーバーサイドリクエストフォージェリ）を防ぐ。
// 1. parseNetworkTargetUrl: URL の形式（絶対 URL、http/https、認証情報なし、public なら https 必須）を検証する。
// 2. resolveNetworkTarget: ホスト名を DNS 解決し、すべてのアドレスが許可範囲か確認した上で、
//    検証済みのアドレスに接続を固定する lookup 関数と curl/git 用の --resolve 文字列を返す。
//    こうすることで「検証時と接続時で DNS の答えが変わる」DNS リバインディング攻撃を防ぐ。
// 呼び出し元: packages/core/src/utils/network-policy.ts、packages/channels/generic-webhook/src/*.ts。
// テスト: network-policy.test.ts。

// 【補足】ポリシー種別（文字列リテラルのユニオン型。Java の enum に近いが実体はただの文字列）。
// - 'public': インターネット上の公開アドレスのみ・HTTPS 必須。
// - 'allow-private': プライベートアドレス（社内 LAN・localhost 等）も許可。HTTP はプライベート宛てのみ可。
export type NetworkPolicy = 'public' | 'allow-private';

export class NetworkPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkPolicyError';
  }
}

// 【補足】resolveNetworkTarget の戻り値。
// - url: 検証済み URL。lookup: http/https.request の lookup オプションに渡す、検証済みアドレスを返す DNS 関数。
// - address/family: 選ばれた IP アドレスとその種別（4 または 6）。
// - curlResolve: curl / git の `--resolve host:port:address` 形式の文字列（外部プロセスでも同じ IP に固定するため）。
export interface ResolvedNetworkTarget {
  url: URL;
  lookup: LookupFunction;
  address: string;
  family: 4 | 6;
  curlResolve: string;
}

// 【補足】node:net の BlockList でアドレス範囲を管理する。
// - blockedAddresses: どのポリシーでも禁止（未指定・CGNAT・リンクローカル（クラウドのメタデータ 169.254.169.254 を含む）・
//   ドキュメント用・ベンチマーク用・マルチキャスト・予約済みなど、正当な通信先にならない範囲）。
// - privateAddresses: 'allow-private' のときだけ許可（RFC 1918 のプライベート、ループバック、IPv6 ULA fc00::/7）。
// - publicIpv6Addresses: IPv6 のグローバルユニキャスト 2000::/3。これ以外の IPv6 は禁止扱い。
const blockedAddresses = new BlockList();
const privateAddresses = new BlockList();
const publicIpv6Addresses = new BlockList();
publicIpv6Addresses.addSubnet('2000::', 3, 'ipv6');

for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedAddresses.addSubnet(address, prefix, 'ipv4');
}

for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blockedAddresses.addSubnet(address, prefix, 'ipv6');
}
// The EC2 metadata endpoint is a ULA, but not a private receiver.
// EC2 のメタデータエンドポイント（IPv6 版）は ULA（fc00::/7）の範囲内だが、通常のプライベートな受信先ではないので禁止する。
blockedAddresses.addAddress('fd00:ec2::254', 'ipv6');

for (const [address, prefix] of [
  ['10.0.0.0', 8],
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  privateAddresses.addSubnet(address, prefix, 'ipv4');
}
privateAddresses.addAddress('::1', 'ipv6');
privateAddresses.addSubnet('fc00::', 7, 'ipv6');

// 【補足】Promise の完了を待つが、AbortSignal（中断シグナル）が発火したらその時点で reason を投げて抜ける。
// dns.lookup 自体は中断できないため、待機だけを打ち切る。settled フラグで resolve/reject の二重実行を防ぎ、
// 終了時にイベントリスナーを外してメモリリークを避ける。
async function waitForAbortable<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

// 【補足】URL の hostname は IPv6 だと "[::1]" のように角括弧付きになるので外す。
function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

// 【補足】IP アドレスを 'public' / 'private' / 'blocked' に分類する。
// IPv6 は SocketAddress で正規化してから判定し、IPv4 射影アドレス（::ffff:a.b.c.d）は中の IPv4 で再判定する
// （::ffff:127.0.0.1 のような表記でループバック判定をすり抜けられないようにするため）。
function addressScope(
  address: string,
  family: number,
): 'public' | 'private' | 'blocked' {
  if (family === 6) {
    address = new SocketAddress({ address, family: 'ipv6' }).address;
    if (address.startsWith('::ffff:')) {
      const mapped = address.slice('::ffff:'.length);
      return isIP(mapped) === 4 ? addressScope(mapped, 4) : 'blocked';
    }
  }
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (blockedAddresses.check(address, type)) return 'blocked';
  if (privateAddresses.check(address, type)) return 'private';
  if (family === 6 && !publicIpv6Addresses.check(address, 'ipv6')) {
    return 'blocked';
  }
  return 'public';
}

// 【補足】DNS 解決をせずに URL の形式だけを検証する（設定値の事前検証用。generic-webhook/src/config.ts 等）。
// 違反時は NetworkPolicyError を投げる。
export function parseNetworkTargetUrl(
  value: string | URL,
  policy: NetworkPolicy,
): URL {
  if (policy !== 'public' && policy !== 'allow-private') {
    throw new NetworkPolicyError('Unsupported network policy.');
  }
  let url: URL;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    throw new NetworkPolicyError('Network requests require an absolute URL.');
  }
  if (policy === 'public' && url.protocol !== 'https:') {
    throw new NetworkPolicyError('Public network requests must use HTTPS.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NetworkPolicyError('Network requests must use HTTP or HTTPS.');
  }
  if (url.username || url.password) {
    throw new NetworkPolicyError(
      policy === 'public'
        ? 'Public network requests must not use credentials.'
        : 'Network requests must not use credentials.',
    );
  }
  return url;
}

// 【補足】URL を検証・DNS 解決し、接続先を固定した情報を返す。手順:
// 1. parseNetworkTargetUrl で形式を検証。
// 2. ホストが IP リテラルならそのまま、ホスト名なら dns.lookup（all: true で全アドレス）で解決。
// 3. 解決結果の「すべて」が許可範囲であることを確認（1 つでも禁止アドレスがあれば拒否）。
// 4. http: の場合は全アドレスがプライベートでなければ拒否（平文通信はローカルネットワーク内に限定）。
// 5. 先頭のアドレスを採用し、それだけを返す lookup 関数を作る。別のホスト名で呼ばれたら ENOTFOUND にする。
export async function resolveNetworkTarget(
  value: string | URL,
  policy: NetworkPolicy,
  signal?: AbortSignal,
): Promise<ResolvedNetworkTarget> {
  signal?.throwIfAborted();
  const url = parseNetworkTargetUrl(value, policy);
  const hostname = stripIpv6Brackets(url.hostname);
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await waitForAbortable(
        dns.lookup(hostname, { all: true, verbatim: true }),
        signal,
      );
  const prefix = policy === 'public' ? 'Public network' : 'Network';
  if (addresses.length === 0) {
    throw new NetworkPolicyError(`${prefix} host did not resolve: ${hostname}`);
  }
  const scopes = addresses.map(({ address, family }) =>
    addressScope(address, family),
  );
  if (
    scopes.some(
      (scope) =>
        scope === 'blocked' || (scope === 'private' && policy === 'public'),
    )
  ) {
    throw new NetworkPolicyError(
      `${prefix} host resolved to a blocked address: ${hostname}`,
    );
  }
  if (url.protocol === 'http:' && scopes.some((scope) => scope !== 'private')) {
    throw new NetworkPolicyError(
      'HTTP network requests require private addresses.',
    );
  }

  const selected = addresses[0];
  // 【補足】Node.js の DNS lookup 互換のコールバック関数。options.all のときは配列形式、それ以外は
  // (address, family) 形式で返す必要がある。
  const lookup: LookupFunction = (requestedHostname, options, callback) => {
    if (stripIpv6Brackets(requestedHostname) !== hostname) {
      const error = new Error(
        policy === 'public'
          ? 'Pinned public network lookup hostname mismatch'
          : 'Pinned network lookup hostname mismatch',
      ) as NodeJS.ErrnoException;
      error.code = 'ENOTFOUND';
      callback(error, '', 0);
      return;
    }
    if (options.all) {
      callback(null, [selected]);
    } else {
      callback(null, selected.address, selected.family);
    }
  };
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const curlHostname = literalFamily === 6 ? `[${hostname}]` : hostname;
  const curlAddress =
    selected.family === 6 ? `[${selected.address}]` : selected.address;

  return {
    url,
    lookup,
    address: selected.address,
    family: selected.family as 4 | 6,
    curlResolve: `${curlHostname}:${port}:${curlAddress}`,
  };
}
