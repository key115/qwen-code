/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lan-interfaces.ts の単体テスト。Local Control（LAN 上のスマホ等からデーモンを操作する機能）で
// 待ち受け・QR コードに載せる IPv4 アドレスの選び方を検証する。
// - listLanCandidates: 自動候補の列挙。物理 NIC のプライベート IPv4 だけを残し、VPN・トンネル・Docker 等の仮想ネットワークを名前で除外する。
// - selectLanAddress: 明示指定（第 1 引数）または自動選択で 1 つのアドレスを決める。不明・予約済み・曖昧な場合は専用エラーを投げる。
// networkInterfaces() の戻り値と同じ形のオブジェクトを手で作って渡すので、実機の NIC 構成に依存しない。
// 本体の主な呼び出し元: local-control/service.ts（LocalControlService.enable）、routes/workspace-local-control.ts。
import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  AmbiguousLanInterfaceError,
  listLanCandidates,
  NoLanInterfaceError,
  ReservedLanAddressError,
  selectLanAddress,
  UnknownLanInterfaceError,
} from './lan-interfaces.js';

// 【補足】外部向け（internal=false）の IPv4 インターフェース情報を 1 件作るヘルパー。
function ipv4(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`,
  };
}

// 【補足】自動候補の列挙。期待値の並び順は Object.entries(...).sort() による。要素 [名前, 値] は文字列化して比較されるため、
// "Ethernet 2,..." が "Ethernet,..." より前（空白 0x20 < カンマ 0x2c）、大文字始まりが小文字始まりより前になる。
describe('listLanCandidates', () => {
  // 【補足】物理 NIC（en0 / wlan0 / Ethernet 等）は残し、utun（macOS の VPN）、wg（WireGuard）、Tailscale、docker0、
  // Docker の br-<hex>、libvirt の virbr、ZeroTier（zt*）、WSL、veth、VirtualBox、Podman、CNI、LXC/LXD、flannel を除外すること。
  // これらのアドレスはスマホから届かないことが多く、QR に載せても接続できないため。
  it('keeps physical private interfaces and rejects software tunnels', () => {
    expect(
      listLanCandidates({
        en0: [ipv4('192.168.1.10')],
        wlan0: [ipv4('10.0.0.10')],
        utun4: [ipv4('10.8.0.2')],
        wg0: [ipv4('10.9.0.2')],
        'Tailscale Tunnel': [ipv4('10.10.0.2')],
        docker0: [ipv4('172.17.0.1')],
        'br-123abc': [ipv4('172.18.0.1')],
        virbr0: [ipv4('192.168.122.1')],
        zt7nnig26: [ipv4('10.147.17.2')],
        zta4b6c8d: [ipv4('10.147.17.3')],
        'vEthernet (WSL)': [ipv4('172.20.0.1')],
        vethd4a1b2c: [ipv4('172.21.0.2')],
        'VirtualBox Host-Only Network': [ipv4('192.168.56.1')],
        podman0: [ipv4('10.88.0.1')],
        'cni-podman0': [ipv4('10.89.0.1')],
        cni0: [ipv4('10.90.0.1')],
        lxcbr0: [ipv4('10.91.0.1')],
        lxdbr0: [ipv4('10.92.0.1')],
        'flannel.1': [ipv4('10.93.0.1')],
        Ethernet: [ipv4('192.168.2.10')],
        'Ethernet 2': [ipv4('192.168.3.10')],
      }),
    ).toEqual([
      { interfaceName: 'Ethernet 2', address: '192.168.3.10' },
      { interfaceName: 'Ethernet', address: '192.168.2.10' },
      { interfaceName: 'en0', address: '192.168.1.10' },
      { interfaceName: 'wlan0', address: '10.0.0.10' },
    ]);
  });

  // 【補足】名前のどこに vpn があっても、また vpn を含まない企業向け VPN 製品名でも除外されることを確認する（残るのは Ethernet 3 だけ）。
  it('rejects VPN adapters regardless of where "vpn" sits in the name', () => {
    // Consumer VPN adapters end in or embed "vpn" without a token boundary
    // (`OpenVPN Wintun`, `vpnkit`); a boundary requirement previously let
    // them through and `selectLanAddress` would auto-advertise a
    // reachable-only-through-VPN address.
    // 日本語: 一般向け VPN アダプターは、単語の区切りなしに名前の末尾や途中に "vpn" を含む（`OpenVPN Wintun`、`vpnkit`）。
    // 以前は単語境界を要求していたためこれらを通してしまい、`selectLanAddress` が VPN 経由でしか届かないアドレスを自動で広告していた。
    expect(
      listLanCandidates({
        'OpenVPN Wintun': [ipv4('10.8.0.2')],
        'OpenVPN Wintun Adapter': [ipv4('10.8.0.3')],
        NordVPN: [ipv4('10.8.1.2')],
        vpnkit: [ipv4('192.168.65.3')],
        // Corporate SSL-VPN adapters carry no `vpn` substring — the vendor
        // names are listed explicitly so a sole-candidate VPN address is
        // never silently auto-advertised in the QR.
        // 日本語: 企業向け SSL-VPN アダプターは `vpn` という部分文字列を含まない。唯一の候補が VPN のアドレスだった場合に QR で黙って自動広告されないよう、ベンダー名を明示的に列挙している。
        'Cisco AnyConnect Secure Mobility Client Virtual Adapter': [
          ipv4('10.8.2.2'),
        ],
        GlobalProtect: [ipv4('10.8.3.2')],
        'Pulse Secure Adapter': [ipv4('10.8.4.2')],
        'FortiClient Virtual Adapter': [ipv4('10.8.5.2')],
        'Cloudflare WARP': [ipv4('10.8.6.2')],
        // Post-rename successor products escape an enumerated vendor's old
        // name: Ivanti Connect Secure is Pulse Secure renamed, Cisco Secure
        // Client succeeds AnyConnect (#9106 round-7 review).
        // 日本語: 製品名の変更後の後継製品は、列挙済みベンダーの旧名をすり抜ける: Ivanti Connect Secure は Pulse Secure の改名、Cisco Secure Client は AnyConnect の後継（#9106 の第 7 ラウンドレビュー）。
        'Ivanti Connect Secure': [ipv4('10.8.7.2')],
        'Ivanti Connect Secure Virtual Adapter': [ipv4('10.8.7.3')],
        'Cisco Secure Client Virtual Adapter': [ipv4('10.8.8.2')],
        'Citrix Gateway WFP Adapter': [ipv4('10.8.9.2')],
        'SonicWall NetExtender Adapter': [ipv4('10.8.10.2')],
        'Ethernet 3': [ipv4('192.168.7.10')],
      }),
    ).toEqual([{ interfaceName: 'Ethernet 3', address: '192.168.7.10' }]);
  });

  // 【補足】「bridge」という名前でも、実 LAN に繋がる物理ブリッジ（br0、Windows の Network Bridge）は残し、仮想ブリッジの形だけを除外すること。
  it('keeps physical LAN bridges and only rejects virtual bridge shapes', () => {
    // `br0` (libvirt bridged-LAN host) and Windows "Network Bridge" are
    // physical bridges holding the machine's real LAN address; Docker's
    // `br-<hex>` (including IDs that start with a letter) and macOS
    // `bridge<N>` are the virtual shapes to reject.
    // 日本語: `br0`（libvirt のブリッジ LAN ホスト）と Windows の「Network Bridge」は、マシンの実際の LAN アドレスを持つ物理ブリッジ。
    // Docker の `br-<16進>`（英字で始まる ID を含む）と macOS の `bridge<N>` が、除外すべき仮想ブリッジの形である。
    expect(
      listLanCandidates({
        br0: [ipv4('192.168.2.50')],
        'Network Bridge': [ipv4('192.168.4.50')],
        'br-123abc': [ipv4('172.18.0.1')],
        'br-fa5c9b9bdc42': [ipv4('172.19.0.1')],
        bridge0: [ipv4('169.254.1.1')],
      }),
    ).toEqual([
      { interfaceName: 'Network Bridge', address: '192.168.4.50' },
      { interfaceName: 'br0', address: '192.168.2.50' },
    ]);
  });
});

// 【補足】アドレス選択。第 1 引数が undefined なら自動選択（候補がちょうど 1 つでなければエラー）、文字列なら運用者の明示指定。
// 明示指定は自動フィルター（プライベート範囲・ソフトウェアネットワーク除外）を上書きできるが、ループバックや予約済み範囲は常に拒否する。
describe('selectLanAddress', () => {
  // 【補足】プライベート範囲外（公開 IP 帯）のアドレスでも、明示指定ならホストが持っていれば受け入れること。
  it('accepts an explicitly named address outside RFC 1918 space (#14136)', () => {
    // Enterprise intranets are sometimes numbered from public ranges the
    // organization controls; the automatic filter refuses them, but an
    // operator naming the address supplies the intent the filter cannot.
    // 日本語: 企業のイントラネットは、組織が管理する公開アドレス範囲で番号付けされていることがある。自動フィルターはそれを拒否するが、運用者がアドレスを名指しすれば、フィルターには判断できない意図を補える。
    expect(
      selectLanAddress('203.0.113.10', { en0: [ipv4('203.0.113.10')] }),
    ).toEqual({ interfaceName: 'en0', address: '203.0.113.10' });
  });

  // 【補足】トンネル（utun4）のアドレスは自動選択では候補にならない（NoLanInterfaceError）が、明示指定なら選べること。
  it('accepts an explicitly named address on a VPN/tunnel interface', () => {
    // Phone and laptop on the same corporate VPN: the tunnel interface
    // holds the only usable address. The software-network exclusion stops
    // AUTOMATIC advertising from pointing a QR at an unreachable tunnel
    // address; an explicit name overrides it.
    // 日本語: スマホとノート PC が同じ企業 VPN に接続している場合、使えるアドレスはトンネルインターフェースのものだけ。
    // ソフトウェアネットワークの除外は、自動広告によって QR が届かないトンネルアドレスを指すのを防ぐためのもので、明示指定はそれを上書きする。
    expect(() =>
      selectLanAddress(undefined, { utun4: [ipv4('10.8.0.2')] }),
    ).toThrow(NoLanInterfaceError);
    expect(
      selectLanAddress('10.8.0.2', {
        en0: [ipv4('192.168.1.10')],
        utun4: [ipv4('10.8.0.2')],
      }),
    ).toEqual({ interfaceName: 'utun4', address: '10.8.0.2' });
  });

  // 【補足】自動候補が 0 件でも、明示指定があれば「候補なし」エラーより先に明示指定を評価すること（処理順序の検証）。
  it('resolves the explicit pick before reporting no LAN interface', () => {
    // A host whose only address is outside RFC 1918/3927 has zero automatic
    // candidates; the explicit opt-in must still be consulted rather than
    // pre-empted by the no-candidate failure.
    // 日本語: アドレスが RFC 1918/3927 の範囲外しかないホストでは自動候補が 0 件になる。それでも明示的な指定は参照されなければならず、候補なしの失敗に先回りで潰されてはならない。
    const interfaces = { en0: [ipv4('203.0.113.10')] };
    expect(() => selectLanAddress(undefined, interfaces)).toThrow(
      NoLanInterfaceError,
    );
    expect(selectLanAddress('203.0.113.10', interfaces)).toEqual({
      interfaceName: 'en0',
      address: '203.0.113.10',
    });
  });

  // 【補足】ホストが持っていないアドレスを明示指定したら UnknownLanInterfaceError。
  it('refuses an explicitly named address the host does not have', () => {
    expect(() =>
      selectLanAddress('203.0.113.99', { en0: [ipv4('192.168.1.10')] }),
    ).toThrow(UnknownLanInterfaceError);
  });

  // 【補足】127.0.0.1（ループバック）は明示指定でも ReservedLanAddressError で拒否する。LAN 上の端末からは届かないため。
  it('refuses loopback even when named explicitly', () => {
    const interfaces = {
      lo0: [{ ...ipv4('127.0.0.1'), internal: true }],
      en0: [ipv4('203.0.113.10')],
    };
    expect(() => selectLanAddress('127.0.0.1', interfaces)).toThrow(
      ReservedLanAddressError,
    );
  });

  // 【補足】自動選択で候補が複数あれば勝手に選ばず AmbiguousLanInterfaceError を投げる（利用者に選ばせる）。
  it('still surfaces ambiguity among automatic candidates', () => {
    expect(() =>
      selectLanAddress(undefined, {
        en0: [ipv4('192.168.1.10')],
        en1: [ipv4('192.168.2.10')],
      }),
    ).toThrow(AmbiguousLanInterfaceError);
  });

  // 【補足】候補が複数でも、明示指定があれば曖昧エラーより優先してその候補を選ぶこと。存在しない指定は UnknownLanInterfaceError。
  it('commits to a named address when several automatic candidates exist', () => {
    // The Web Shell's disambiguation recovery posts the picked address back;
    // the ambiguity throw must not pre-empt that commit, and the named
    // candidate must win.
    // 日本語: Web Shell の曖昧さ解消の回復処理は、選ばれたアドレスを送り返してくる。曖昧エラーがその確定を先回りで潰してはならず、指定された候補が採用されなければならない。
    const interfaces = {
      en0: [ipv4('192.168.1.10')],
      en1: [ipv4('192.168.2.10')],
    };
    expect(selectLanAddress('192.168.2.10', interfaces)).toEqual({
      interfaceName: 'en1',
      address: '192.168.2.10',
    });
    expect(() => selectLanAddress('192.168.9.9', interfaces)).toThrow(
      UnknownLanInterfaceError,
    );
  });

  // 【補足】同じアドレスがトンネルと物理 NIC の両方にある場合、物理 NIC（en0）の名前を報告すること。
  it('reports the physical interface for a dual-assigned routable address', () => {
    // A corporate-VPN host can carry the same intranet address on the tunnel
    // and the physical NIC; the tunnel is listed first so a first-match walk
    // in enumeration order would report it. The QR row, the status payload,
    // and the exposure warning all show this interfaceName, so the choice
    // must be deterministic and prefer the physical interface.
    // 日本語: 企業 VPN 利用中のホストでは、同じイントラネットアドレスがトンネルと物理 NIC の両方に付くことがある。
    // トンネルを先に列挙しているので、列挙順で最初に一致したものを返す実装ならトンネルを報告してしまう。
    // QR の行、状態ペイロード、公開警告のすべてがこの interfaceName を表示するので、選択は決定的で、かつ物理インターフェースを優先しなければならない。
    const interfaces = {
      utun4: [ipv4('203.0.113.10')],
      en0: [ipv4('203.0.113.10')],
    };
    expect(selectLanAddress('203.0.113.10', interfaces)).toEqual({
      interfaceName: 'en0',
      address: '203.0.113.10',
    });
  });

  // 【補足】名前順で先に来るソフトウェアネットワーク（bridge0）より、物理 NIC（en0）を優先すること。
  it('prefers the physical interface when a software one sorts first', () => {
    // `bridge0` sorts before `en0`: with the sort in place, only the
    // non-software preference keeps the physical label on the address.
    // 日本語: `bridge0` は `en0` より前にソートされる。ソートがある以上、物理側のラベルをこのアドレスに残せるのは「ソフトウェアでないものを優先する」処理だけ。
    const interfaces = {
      en0: [ipv4('203.0.113.10')],
      bridge0: [ipv4('203.0.113.10')],
    };
    expect(selectLanAddress('203.0.113.10', interfaces)).toEqual({
      interfaceName: 'en0',
      address: '203.0.113.10',
    });
  });

  // 【補足】物理 NIC 同士で同じアドレスを持つ場合は、名前順で先の en0 を報告すること（OS の列挙順に依存しない）。
  it('reports dual-assigned addresses in sorted interface order', () => {
    // Two physical interfaces holding the same address: the sorted walk is
    // what keeps the reported interfaceName stable across OS enumeration
    // orders (en1 is listed first on purpose).
    // 日本語: 2 つの物理インターフェースが同じアドレスを持つ場合。ソートして走査することで、OS の列挙順が変わっても報告する interfaceName が安定する（わざと en1 を先に並べている）。
    expect(
      selectLanAddress('203.0.113.10', {
        en1: [ipv4('203.0.113.10')],
        en0: [ipv4('203.0.113.10')],
      }),
    ).toEqual({ interfaceName: 'en0', address: '203.0.113.10' });
  });

  // 【補足】プライベートアドレス（自動フィルターを通る範囲）でも、トンネルと物理 NIC の重複では物理側を報告すること。
  it('keeps a dual-assigned private address on its physical interface', () => {
    // The case the candidate pre-check used to decide: an automatic-filter
    // address held by both a tunnel and the physical NIC must keep the
    // physical interfaceName even with the tunnel enumerated first.
    // 日本語: 以前は候補の事前チェックで決めていたケース。トンネルと物理 NIC の両方が持つ自動フィルター対象のアドレスは、トンネルが先に列挙されていても物理側の interfaceName を保たなければならない。
    const interfaces = {
      utun4: [ipv4('192.168.1.10')],
      en0: [ipv4('192.168.1.10')],
    };
    expect(selectLanAddress('192.168.1.10', interfaces)).toEqual({
      interfaceName: 'en0',
      address: '192.168.1.10',
    });
  });

  // 【補足】0.0.0.0（全インターフェース）、マルチキャスト 224.x、127.0.0.53 などの予約範囲は、ループバック以外の NIC にあっても拒否し、エラー文は「never accepts」（形の規則）を示すこと。
  it('refuses reserved-range addresses even when a non-loopback interface holds them', () => {
    // `internal` comes from the interface's loopback flag, so a reserved
    // address on a non-loopback interface would otherwise be accepted:
    // 0.0.0.0 would bind EVERY interface, and multicast/reserved ranges can
    // never pair a phone. The refusal names the shape rule rather than
    // claiming the host lacks the address.
    // 日本語: `internal` はインターフェースのループバックフラグから来るので、ループバック以外のインターフェース上の予約アドレスは
    // そのままだと受け入れられてしまう。0.0.0.0 は全インターフェースにバインドしてしまい、マルチキャストや予約範囲ではスマホとペアリングできない。
    // 拒否理由は「ホストがそのアドレスを持っていない」ではなく、形の規則として示す。
    for (const refused of ['0.0.0.0', '224.0.0.5', '127.0.0.53']) {
      expect(() =>
        selectLanAddress(refused, { dummy0: [ipv4(refused)] }),
      ).toThrow(ReservedLanAddressError);
      expect(() =>
        selectLanAddress(refused, { dummy0: [ipv4(refused)] }),
      ).toThrow('never accepts');
    }
  });
});
