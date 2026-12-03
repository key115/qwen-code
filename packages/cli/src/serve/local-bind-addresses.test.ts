/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: local-bind-addresses.ts の単体テスト。
// - isOwnInterfaceAddress: 文字列のアドレスが「このマシンのネットワークインターフェースが持つ IP か」を判定する。
//   角括弧 `[...]`・ゾーン識別子 `%eth0`・大文字小文字の違いを正規化してから比較できることを、実機のインターフェースで検証する。
// - hostAssignsIpv6Loopback: インターフェース表に IPv6 ループバック `::1` があるかの判定を、手作りの表と実機の表で検証する。
// これらは `qwen serve` のチャネルワーカー（commands/channel/daemon-worker.ts など）が、
// デーモントークンを外部ホストへ送らないよう接続先 URL がローカルかを確かめるのに使われる。
import { describe, expect, it } from 'vitest';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import {
  hostAssignsIpv6Loopback,
  isOwnInterfaceAddress,
} from './local-bind-addresses.js';

/**
 * `isOwnInterfaceAddress` is reached only through
 * `assertChannelWorkerDaemonUrlIsLocal` and `validateDaemonWorkerUrl`, and in
 * both of those every bracketed literal the suites feed short-circuits on
 * `isLoopbackBind` first (`[::1]` is in `LOOPBACK_BINDS`, and the wildcard
 * binds are rewritten to `127.0.0.1` before the assertion sees them). So the
 * normalisation this function does on the way to `os.networkInterfaces()` —
 * which reports BARE, lowercase addresses and carries the scope separately in
 * `scopeid` — was exercised by nothing, and deleting it shipped green.
 *
 * What a lost normalisation step costs: `qwen serve --hostname <own address>
 * --tls-cert … --channel telegram` binds fine and then refuses its own bind
 * with "does not name an address on this host … Bind to … a literal address of
 * one of this machine's interfaces" — at boot, and again in
 * `validateDaemonWorkerUrl` for every hand-launched worker.
 *
 * Driven off the host's real interfaces rather than a mock: `node:os` is
 * external to the module graph vitest transforms here, so a `vi.mock('node:os')`
 * is visible to this file but NOT to the module under test — a mocked version
 * of this suite passes against a deleted bracket strip. Every address below is
 * one this machine actually answers on, so the assertions hold on an
 * IPv4-only host too.
 *
 * 日本語
 * `isOwnInterfaceAddress` に到達する経路は `assertChannelWorkerDaemonUrlIsLocal` と `validateDaemonWorkerUrl` だけで、
 * どちらでも、既存テストが渡す角括弧付きリテラルはすべて先に `isLoopbackBind` で判定が確定してしまう
 * （`[::1]` は `LOOPBACK_BINDS` に含まれ、ワイルドカードのバインドは検査前に `127.0.0.1` へ書き換えられる）。
 * そのため、この関数が `os.networkInterfaces()`（角括弧なし・小文字のアドレスを返し、スコープは `scopeid` に別途持つ）
 * と比較するために行う正規化は、どのテストからも実行されておらず、削除してもテストは通ってしまっていた。
 *
 * 正規化の一部が失われると何が困るか: `qwen serve --hostname <自分のアドレス> --tls-cert … --channel telegram`
 * は問題なくバインドできるのに、起動時に「does not name an address on this host … Bind to … a literal address of
 * one of this machine's interfaces」と自分のバインドを拒否してしまう。手動で起動したワーカーごとに
 * `validateDaemonWorkerUrl` でも同じことが起きる。
 *
 * モックではなく実機のインターフェースで検証する理由: `node:os` は vitest がここで変換するモジュールグラフの外にあるため、
 * `vi.mock('node:os')` はこのテストファイルからは見えても、テスト対象のモジュールからは見えない。
 * そのためモック版のテストは、角括弧の除去を削除した実装に対しても通ってしまう。以下のアドレスはすべて
 * このマシンが実際に応答するものなので、IPv4 のみのホストでも検証は成り立つ。
 */
describe('isOwnInterfaceAddress', () => {
  // 【補足】現在の全インターフェースのアドレス一覧（素の形）を返すヘルパー。own はテスト収集時点のスナップショット。
  const currentAddresses = () =>
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => entry.address);

  const own = currentAddresses();

  /**
   * A shared CI host adds and drops veth interfaces while a suite runs, and
   * `isOwnInterfaceAddress` re-reads `networkInterfaces()` on every call — so
   * an address captured at collection can be gone by the time a later case
   * asserts on it, and the case then fails on a host that changed rather than
   * on a lost normalisation. That is how a release lane went red on the two
   * cases that run last here while the earlier ones passed. Intersect the
   * collection snapshot with a fresh read per case, from `node:os` rather than
   * from the function under test so no case can confirm itself, and keep the
   * vacuity guard: the loopback never churns, so this never runs empty.
   *
   * 日本語
   * 共有 CI ホストではテスト実行中に veth インターフェース（コンテナ用の仮想 NIC）が追加・削除され、しかも
   * `isOwnInterfaceAddress` は呼び出しのたびに `networkInterfaces()` を読み直す。そのため、テスト収集時に取得した
   * アドレスが後のケースの検証時には消えていることがあり、正規化の欠落ではなく「ホストが変化した」ことで失敗する。
   * 実際、リリース用のレーンで最後に実行される 2 ケースだけが失敗し、それより前のケースは通るという事象が起きた。
   * そこで、収集時のスナップショットとケースごとの最新の読み取り結果の積集合を取る。読み取りはテスト対象の関数ではなく
   * `node:os` から行い、テストが自分自身を根拠に通ることがないようにする。空振り防止のガードも残す:
   * ループバックは変化しないので、結果が空になることはない。
   */
  const stillOwn = () => {
    const current = new Set(currentAddresses());
    const stable = own.filter((address) => current.has(address));
    expect(stable.length).toBeGreaterThan(0);
    return stable;
  };

  // 【補足】前提確認: 検証に使う自アドレスが 1 つ以上あること。
  it('reports at least one own address to test against', () => {
    // Guards the loops below from passing vacuously on a host that somehow
    // reports no interfaces at all.
    // 日本語: インターフェースを 1 つも報告しないホストで、以下のループが空回りして無意味に成功するのを防ぐ。
    expect(own.length).toBeGreaterThan(0);
  });

  // 【補足】角括弧なしの素のアドレスがそのまま自アドレスと判定されること。
  it('accepts every own interface address in its bare form', () => {
    for (const address of stillOwn()) {
      expect(isOwnInterfaceAddress(address)).toBe(true);
    }
  });

  // 【補足】URL 内の IPv6 表記 `[アドレス]` でも自アドレスと判定されること（角括弧の除去を検証）。
  it('accepts an own address in the URL-bracketed form', () => {
    // The bracketed spelling is what `workerDialHost` hands back out of a
    // `https://[2001:db8::5]:8080` daemon URL, and what an operator passes to
    // `--hostname`. `os.networkInterfaces()` never reports the brackets.
    // 日本語: 角括弧付きの表記は、`workerDialHost` が `https://[2001:db8::5]:8080` のようなデーモン URL から取り出して返す形であり、
    // 運用者が `--hostname` に渡す形でもある。一方 `os.networkInterfaces()` は角括弧を付けない。
    // 【補足】IPv4 アドレスを `[127.0.0.1]` のように括弧で囲んでも、括弧除去後に一致すれば true になる。
    for (const address of stillOwn()) {
      expect(isOwnInterfaceAddress(`[${address}]`)).toBe(true);
    }
  });

  // 【補足】ゾーン識別子付き（素の `%eth0` と URL エンコードされた `%25eth0`）でも、ゾーンを除いて比較されること。
  it('strips an RFC 6874 zone identifier before matching', () => {
    // A link-local bind is unusable without a zone, so a zone-carrying literal
    // is the only form an operator can pass for one — and `networkInterfaces()`
    // keeps the scope in `scopeid`, not in `address`. Both the percent-encoded
    // URL spelling and the bare one have to survive.
    // 日本語: リンクローカル（fe80::/10）のバインドはゾーンなしでは使えないので、運用者が指定できるのはゾーン付きのリテラルだけ。
    // そして `networkInterfaces()` はスコープを `address` ではなく `scopeid` に持つ。パーセントエンコードされた URL 表記と
    // 素の表記の両方が通らなければならない。
    for (const address of stillOwn()) {
      expect(isOwnInterfaceAddress(`${address}%eth0`)).toBe(true);
      expect(isOwnInterfaceAddress(`[${address}%25eth0]`)).toBe(true);
    }
  });

  // 【補足】大文字で書かれたアドレスでも一致すること（小文字化の検証）。
  it('matches an own address case-insensitively', () => {
    // IPv6 literals are hex and an operator may type them uppercase, while
    // `networkInterfaces()` reports them lowercase.
    // 日本語: IPv6 リテラルは 16 進数なので運用者は大文字で入力しうるが、`networkInterfaces()` は小文字で報告する。
    for (const address of stillOwn()) {
      expect(isOwnInterfaceAddress(address.toUpperCase())).toBe(true);
    }
  });

  // 【補足】どのインターフェースも持たないアドレスは false になること。
  it('rejects a literal no interface holds', () => {
    // RFC 5737 TEST-NET-3 and RFC 3849's documentation prefix: reserved for
    // documentation, so no host is assigned one.
    // 日本語: RFC 5737 の TEST-NET-3 と RFC 3849 の文書用プレフィックス。文書例専用に予約されているので、どのホストにも割り当てられない。
    expect(own).not.toContain('203.0.113.255');
    expect(isOwnInterfaceAddress('203.0.113.255')).toBe(false);
    expect(isOwnInterfaceAddress('[2001:db8::ffff]')).toBe(false);
  });

  // 【補足】空文字や `[]` だけの入力は false（安全側）になること。
  it('rejects an empty or bracket-only hostname', () => {
    // `[]` strips to the empty string, which must fail closed rather than
    // match an interface that reports an empty address.
    // 日本語: `[]` は括弧除去で空文字になるが、空のアドレスを報告するインターフェースと一致させず、安全側（fail closed）で失敗しなければならない。
    expect(isOwnInterfaceAddress('')).toBe(false);
    expect(isOwnInterfaceAddress('[]')).toBe(false);
  });

  // 【補足】`localhost` のようなホスト名は DNS 解決せず false にすること（IP リテラルのみを受け付ける）。
  it('does not resolve DNS names, even ones that name this host', () => {
    // Literals only, on purpose: resolving here would put a lookup — and
    // whatever answers it — on every channel worker's startup path.
    // 日本語: 意図的にリテラルのみとする。ここで名前解決すると、すべてのチャネルワーカーの起動経路に DNS 問い合わせ（とそれに応答する何者か）が入り込んでしまう。
    expect(isOwnInterfaceAddress('localhost')).toBe(false);
  });
});

// 【補足】hostAssignsIpv6Loopback のテスト。引数にインターフェース表（networkInterfaces() と同じ形）を渡せるので、
// ここでは手作りの表（IPv4 ループバック / IPv6 ループバック / IPv6 グローバル）で判定を確認する。
// remote-quickstart.ts が接続先ループバックに ::1 を使えるかを判断するのに使う。
describe('hostAssignsIpv6Loopback', () => {
  const v4Loopback: NetworkInterfaceInfo = {
    address: '127.0.0.1',
    netmask: '255.0.0.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: true,
    cidr: '127.0.0.1/8',
  };
  const v6Loopback: NetworkInterfaceInfo = {
    address: '::1',
    netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal: true,
    cidr: '::1/128',
    scopeid: 0,
  };
  // A global IPv6 address is not the loopback — a host that binds `::` with
  // IPv6 only on non-loopback interfaces still has no `::1` to dial.
  // 日本語: グローバル IPv6 アドレスはループバックではない。`::` でバインドしていても、IPv6 がループバック以外のインターフェースにしかないホストには、接続先となる `::1` が存在しない。
  const v6Global: NetworkInterfaceInfo = {
    address: '2001:db8::5',
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: '2001:db8::5/64',
    scopeid: 2,
  };

  // 【補足】表に ::1 があれば true。
  it('reports true when the table assigns ::1', () => {
    expect(hostAssignsIpv6Loopback({ lo: [v4Loopback, v6Loopback] })).toBe(
      true,
    );
  });

  // 【補足】IPv4 ループバックのみ・グローバル IPv6 のみ・空の表ではいずれも false。
  it('reports false when no entry is ::1', () => {
    expect(hostAssignsIpv6Loopback({ lo: [v4Loopback] })).toBe(false);
    expect(hostAssignsIpv6Loopback({ eth0: [v6Global] })).toBe(false);
    expect(hostAssignsIpv6Loopback({})).toBe(false);
  });

  // 【補足】引数を省略した場合は実機の networkInterfaces() を読むこと。期待値もテスト側で実機の表から計算する。
  it('reads the live interface table when called with no argument', () => {
    const live = Object.values(networkInterfaces()).some((entries) =>
      entries?.some((info) => info.family === 'IPv6' && info.address === '::1'),
    );
    expect(hostAssignsIpv6Loopback()).toBe(live);
  });
});
