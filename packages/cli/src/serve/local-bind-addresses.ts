/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンがバインドしたアドレスが「このマシン自身の
// ネットワークインターフェースに割り当てられた IP か」「IPv6 ループバック ::1 が存在するか」を
// 判定するユーティリティ。チャネルワーカー（同じマシン上で起動される子プロセス）がデーモンに
// 接続する URL を決める際、デーモントークンがローカルホストの外に出ないことを保証するために使う。
// 主な呼び出し元: run-qwen-serve.ts（チャネル用バインドの検査）、commands/channel/daemon-worker.ts
// （ワーカー側の URL 検証）、remote-quickstart.ts（接続先ループバックの選択）。
import { networkInterfaces } from 'node:os';

/**
 * Strip the URL brackets and the RFC 6874 zone identifier from an IPv6
 * literal so it can be compared against `os.networkInterfaces()`, which
 * reports the bare address and carries the scope separately. Bracket
 * stripping is load-bearing — `new URL(...).hostname` keeps brackets — but
 * the zone handling is defensive only: production callers feed this from
 * `new URL(...).hostname`, and WHATWG URL rejects zone IDs outright, so a
 * zone never survives the parse layer to reach here.
 *
 * 日本語
 * IPv6 リテラルから URL 用の角括弧と RFC 6874 のゾーン識別子（`%eth0` など）を取り除き、
 * `os.networkInterfaces()` の値と比較できるようにする（同関数は素のアドレスを返し、
 * スコープは別フィールドで持つ）。角括弧の除去は必須（`new URL(...).hostname` は括弧を残す）だが、
 * ゾーンの処理は防御的なものにすぎない: 本番の呼び出し元は `new URL(...).hostname` の値を渡し、
 * WHATWG URL パーサーはゾーン ID を拒否するので、ゾーンがここまで届くことはない。
 * 【補足】`%25` は URL エンコードされた `%`。デコードしてから `%` 以降を切り捨て、小文字化する。
 */
function bareAddress(hostname: string): string {
  const unbracketed =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  const decoded = unbracketed.replace(/%25/gi, '%');
  const zoneAt = decoded.indexOf('%');
  return (zoneAt === -1 ? decoded : decoded.slice(0, zoneAt)).toLowerCase();
}

/**
 * Whether `hostname` is an IP literal assigned to one of this machine's own
 * interfaces — that is, an address the local host answers on.
 *
 * Channel workers are always spawned on the daemon's own machine, but a
 * daemon bound to a concrete interface (`--hostname 192.168.1.100`) listens
 * on that socket ONLY: loopback is not bound, so rewriting the worker's URL
 * to `127.0.0.1` would trade a rejected URL for `ECONNREFUSED`. The worker
 * therefore dials the address the daemon actually bound, and this is how it
 * certifies that doing so keeps the daemon token on the local host — the
 * property the loopback rule existed to guarantee. Traffic to an own
 * interface address never reaches the wire; the kernel routes it back up the
 * stack.
 *
 * Literals only, on purpose. Resolving a DNS name here would put a lookup —
 * and whatever answers it — on the worker's startup path, so a non-literal
 * bind is refused at boot instead (see the channel bind guard in
 * `run-qwen-serve`), which fails loudly once rather than restart-looping
 * every worker.
 *
 * 日本語
 * `hostname` が、このマシン自身のインターフェースに割り当てられた IP リテラル（＝ローカルホストが
 * 応答するアドレス）かどうかを返す。
 *
 * チャネルワーカーは常にデーモンと同じマシン上で起動されるが、特定のインターフェースにバインドした
 * デーモン（`--hostname 192.168.1.100`）はそのソケットでしか待ち受けない。ループバックは
 * バインドされていないので、ワーカーの URL を `127.0.0.1` に書き換えても、URL 拒否が
 * `ECONNREFUSED` に変わるだけである。そのためワーカーはデーモンが実際にバインドしたアドレスに
 * 接続し、本関数によって「それでもデーモントークンはローカルホストから出ない」こと（ループバック
 * 限定ルールが本来保証したかった性質）を確認する。自インターフェースのアドレス宛ての通信は
 * ネットワーク上に出ず、カーネルがスタック内で折り返す。
 *
 * 意図的にリテラルのみを扱う。ここで DNS 名を解決すると、名前解決（とその応答者）がワーカー起動
 * 経路に入り込むため、リテラル以外のバインドは起動時に拒否する（`run-qwen-serve` のチャネル
 * バインドガード参照）。そうすれば全ワーカーが再起動ループに陥るのではなく、一度だけ明確に失敗する。
 * 【補足】`entries ?? []` は、networkInterfaces() の値が undefined になり得る型なので空配列で代替している。
 */
export function isOwnInterfaceAddress(hostname: string): boolean {
  const target = bareAddress(hostname);
  if (target === '') return false;
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.address.toLowerCase() === target) return true;
    }
  }
  return false;
}

/**
 * Whether this host has the IPv6 loopback (`::1`) assigned on any
 * interface. A wildcard `::` listener is always dual-stack under Node
 * (libuv pins `IPV6_V6ONLY=0` unless `ipv6Only` is requested), so such a
 * daemon usually answers on BOTH loopbacks — but an IPv4-less host has only
 * `::1`, and a host that binds `::` while its loopback carries no `::1`
 * (e.g. `net.ipv6.conf.lo.disable_ipv6=1`) has only `127.0.0.1`. Channel
 * workers must dial whichever one actually exists.
 *
 * 日本語
 * このホストのいずれかのインターフェースに IPv6 ループバック（`::1`）が割り当てられているかを返す。
 * Node ではワイルドカード `::` の待ち受けは常にデュアルスタック（`ipv6Only` を指定しない限り
 * libuv が `IPV6_V6ONLY=0` に固定する）なので、通常は両方のループバックで応答する。しかし
 * IPv4 の無いホストには `::1` しかなく、`::` にバインドしてもループバックに `::1` が無いホスト
 * （例: `net.ipv6.conf.lo.disable_ipv6=1`）には `127.0.0.1` しかない。チャネルワーカーは
 * 実際に存在する方へ接続しなければならない。
 * 【補足】引数 interfaces はデフォルト値付き引数で、テスト時に任意のインターフェース一覧を注入できる。
 */
export function hostAssignsIpv6Loopback(
  interfaces = networkInterfaces(),
): boolean {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv6' && entry.address === '::1') return true;
    }
  }
  return false;
}
