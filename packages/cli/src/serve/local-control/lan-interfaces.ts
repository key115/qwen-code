/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Local Control（LAN 上の端末からデーモンを操作する機能）で
// 待ち受け・広告（QR コード等で表示）する IPv4 アドレスを選ぶ。
// - プライベート IPv4（RFC 1918）とリンクローカル（RFC 3927）だけを自動候補とし、VPN/トンネル/
//   仮想ブリッジ等のソフトウェアネットワークは名前で除外する（isSoftwareNetwork）。
// - 運用者が `--local-control-address` で明示したアドレスは、予約済み形でなくホストに実在すれば許可する。
// - 候補が 0 件・複数・不明・予約済みの場合は専用のエラークラスを投げる。
// 主な呼び出し元: service.ts（LocalControlService.enable → selectLanAddress）、
// routes/workspace-local-control.ts（HTTP からの有効化要求の検証）、commands/serve.ts、remote-quickstart.ts。
import { networkInterfaces } from 'node:os';

// 【補足】LAN 候補 1 件（インターフェース名とその IPv4 アドレス）。
export interface LanCandidate {
  /** OS interface name, e.g. `en0` / `wlan0`. （OS のインターフェース名。例: `en0` / `wlan0`） */
  readonly interfaceName: string;
  /** IPv4 literal to bind and advertise. （バインドして広告する IPv4 リテラル） */
  readonly address: string;
}

/**
 * Only RFC 1918 private space and RFC 3927 link-local are advertised.
 *
 * The pre-consolidation `localControlUrls` accepted every non-internal IPv4,
 * which meant a QR could point at a VPN address or — on a host with a routable
 * address — the public internet. Local Control is scoped to "same physical
 * network"; a public address is out of scope by definition, not merely
 * inadvisable, so it is refused rather than warned about — unless the
 * operator names it explicitly; see findExplicitCandidate.
 *
 * 日本語
 * 広告するのは RFC 1918 のプライベート空間と RFC 3927 のリンクローカルだけ。
 *
 * 統合前の `localControlUrls` は内部（internal）でない IPv4 をすべて受け入れていたため、
 * QR コードが VPN のアドレスや、ルーティング可能なアドレスを持つホストではパブリック
 * インターネットを指すことがあった。Local Control の対象範囲は「同じ物理ネットワーク」であり、
 * パブリックアドレスは「推奨されない」どころか定義上範囲外なので、警告ではなく拒否する
 * （運用者が明示的に指定した場合を除く。findExplicitCandidate 参照）。
 * 【補足】判定範囲: 10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、169.254.0.0/16。
 */
export function isLanIpv4(address: string): boolean {
  const octets = address.split('.').map((part) => Number(part));
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o))) {
    return false;
  }
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

// 【補足】インターフェース名から、VPN・トンネル・コンテナ/仮想マシン用ブリッジなどの
// 「ソフトウェアネットワーク」かを推定する。true なら自動候補から除外される。
export function isSoftwareNetwork(interfaceName: string): boolean {
  // `vpn` matches as a substring, deliberately looser than the bounded
  // tokens below: consumer VPN adapter names almost always END in "VPN"
  // (OpenVPN Wintun, NordVPN, ExpressVPN…) or embed it mid-word (vpnkit),
  // and no physical adapter is realistically named with that run. A
  // boundary requirement let `OpenVPN Wintun` escape — the `vpn` sits
  // inside "openvpn" with no leading boundary.
  //
  // 日本語
  // `vpn` は部分一致で判定し、下の境界付きトークンより意図的に緩くしている。一般向け VPN
  // アダプター名はほぼ必ず「VPN」で終わる（OpenVPN Wintun、NordVPN、ExpressVPN…）か語中に
  // 含む（vpnkit）うえ、物理アダプターにその並びの名前が付くことは現実的にない。境界を要求すると
  // `OpenVPN Wintun` がすり抜けてしまう（`vpn` が "openvpn" の中にあり、前に境界がない）。
  if (/vpn/i.test(interfaceName)) return true;
  // Bridge tokens stay narrow on purpose: Docker user bridges are `br-<hex>`
  // (the ID may start with a letter, so the hex run is part of the token —
  // the shared boundary alone would let `br-fa5c…` escape) and macOS
  // Thunderbolt bridges are `bridge<N>` (both virtual), while a plain `br0`
  // is the canonical libvirt bridged-LAN host interface and Windows names a
  // manual physical bridge "Network Bridge" — those carry the machine's real
  // LAN address and must stay eligible. `veth` keeps the same shape: Docker
  // peer IDs are `veth<hex>` and may be letter-led (`vethd4a1b2c`), which
  // the bare token's digit boundary let escape. Corporate SSL-VPN adapters
  // (AnyConnect, GlobalProtect, Pulse Secure, FortiClient, Cloudflare WARP)
  // carry no `vpn` substring, so their vendor names are listed explicitly —
  // including post-rename successor products (Ivanti Connect Secure is the
  // 2021 rename of Pulse Secure; Cisco Secure Client succeeds AnyConnect),
  // which escape under their new names otherwise. Each added token only
  // defers the next corner of this unbounded entrance space; the class fix
  // (structural classification instead of name matching) is tracked in
  // #9158.
  //
  // 日本語
  // ブリッジ系トークンは意図的に狭くしている: Docker のユーザーブリッジは `br-<16進>`（ID が英字で
  // 始まることがあるため 16 進の並びもトークンに含める。共通の境界だけだと `br-fa5c…` がすり抜ける）、
  // macOS の Thunderbolt ブリッジは `bridge<N>`（どちらも仮想）。一方、単なる `br0` は libvirt の
  // ブリッジ LAN ホストインターフェースの定番名であり、Windows は手動作成の物理ブリッジを
  // "Network Bridge" と名付ける。これらはマシンの実 LAN アドレスを持つので候補に残す必要がある。
  // `veth` も同じ形: Docker のピア ID は `veth<16進>` で英字始まりのこともあり（`vethd4a1b2c`）、
  // 素のトークンの数字境界ではすり抜けていた。企業向け SSL-VPN アダプター（AnyConnect、
  // GlobalProtect、Pulse Secure、FortiClient、Cloudflare WARP）は `vpn` を含まないので
  // ベンダー名を明示的に列挙する。改名後の後継製品（Ivanti Connect Secure は 2021 年に
  // Pulse Secure から改名、Cisco Secure Client は AnyConnect の後継）も含めないと新名称で
  // すり抜ける。トークンを追加しても、この際限のない入口空間の次の抜け道を先送りするだけであり、
  // 根本的な対策（名前照合ではなく構造的な分類）は #9158 で追跡している。
  // 【補足】正規表現の構造: `(^|[\s_.-])` で語の始まり、続いてトークン群のいずれか、
  // `(\d|[\s_.-]|$)` で数字・区切り・末尾のいずれかが続くこと（例: `utun3`、`tailscale0` に一致）。
  return /(^|[\s_.-])(utun|tun|tap|ppp|ipsec|wg|wireguard|tailscale|zerotier|zt[a-z0-9]*|hamachi|nordlynx|proton|wintun|docker|veth[0-9a-f]+|vmnet|vboxnet|vethernet|virtualbox|host[- ]only|podman|cni|lxcbr|lxdbr|flannel|virbr|br-[0-9a-f]+|bridge\d|anyconnect|globalprotect|pulse[\s-]secure|forticlient|fortinet|ivanti|cisco[\s_-]secure|citrix|sonicwall|cloudflare)(\d|[\s_.-]|$)/i.test(
    interfaceName,
  );
}

// 【補足】除外条件: ソフトウェアネットワーク名、IPv4 以外、internal（ループバック）、LAN 範囲外。
// Object.entries(...).sort() はインターフェース名の昇順に並べる（配列 [名前, 値] の比較は名前で決まる）。
/** Every private/link-local IPv4 the host currently has, sorted for stable output. （ホストが現在持つプライベート/リンクローカル IPv4 のすべて。出力を安定させるためソート済み） */
export function listLanCandidates(
  interfaces = networkInterfaces(),
): LanCandidate[] {
  const candidates: LanCandidate[] = [];
  for (const [interfaceName, addresses] of Object.entries(interfaces).sort()) {
    if (isSoftwareNetwork(interfaceName)) continue;
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (!isLanIpv4(address.address)) continue;
      candidates.push({ interfaceName, address: address.address });
    }
  }
  return candidates;
}

// 【補足】以下 4 つのエラークラスは selectLanAddress() 等が投げ、routes/workspace-local-control.ts が
// `code` プロパティを見て HTTP エラー応答に変換する。
// - NoLanInterfaceError: LAN 候補が 0 件
// - AmbiguousLanInterfaceError: 候補が複数（candidates を持ち、Web Shell でユーザーに選ばせる）
// - UnknownLanInterfaceError: 指定アドレスがホストに存在しない
// - ReservedLanAddressError: 指定アドレスが予約済みの形（0/8、127/8、マルチキャスト等）
export class NoLanInterfaceError extends Error {
  readonly code = 'no_lan_interface';
  constructor() {
    super(
      'No private IPv4 address is available. Local Control needs the host to ' +
        'be on a local network (Wi-Fi or Ethernet).',
    );
    this.name = 'NoLanInterfaceError';
  }
}

export class AmbiguousLanInterfaceError extends Error {
  readonly code = 'ambiguous_lan_interface';
  readonly candidates: readonly LanCandidate[];
  constructor(candidates: readonly LanCandidate[]) {
    super(
      'Multiple local networks are available; choose which one to expose: ' +
        candidates.map((c) => `${c.interfaceName} (${c.address})`).join(', '),
    );
    this.name = 'AmbiguousLanInterfaceError';
    this.candidates = candidates;
  }
}

export class UnknownLanInterfaceError extends Error {
  readonly code = 'unknown_lan_interface';
  constructor(requested: string) {
    super(
      `${requested} is not an IPv4 address this host can expose right now. ` +
        'It must be a usable address this host currently has; the network ' +
        'may have changed since the list was fetched.',
    );
    this.name = 'UnknownLanInterfaceError';
  }
}

export class ReservedLanAddressError extends Error {
  readonly code = 'reserved_lan_address';
  constructor(requested: string) {
    super(
      `${requested} is a reserved address shape (unspecified, loopback, ` +
        'multicast, or reserved range) that Local Control never accepts, ' +
        'regardless of which addresses this host currently has.',
    );
    this.name = 'ReservedLanAddressError';
  }
}

// Reserved shapes an explicit name may never legitimately pick: 0/8 is the
// unspecified address — binding it would listen on EVERY interface, the
// opposite of the singled-out pick the operator named — while 127/8
// off-loopback and 224/4 and up (multicast/reserved, 255.255.255.255
// included) can never pair a phone. The `info.internal` skip alone cannot
// catch these: it comes from the interface's loopback flag, not the address.
//
// 日本語
// 明示指定でも正当に選ぶことがあり得ない予約済みの形: 0/8 は未指定アドレスで、バインドすると
// すべてのインターフェースで待ち受けてしまう（運用者が特定のものを選んだ意図と正反対）。
// ループバック外の 127/8、および 224/4 以上（マルチキャスト/予約済み。255.255.255.255 を含む）は
// スマートフォンとペアリングできない。`info.internal` による除外だけではこれらを捕捉できない:
// そのフラグはアドレスではなくインターフェースのループバック属性から来るためである。
// 【補足】正規表現は先頭オクテットが 0、127、224〜229、230〜259 のいずれか（実質 224〜255）に一致する。
const REFUSED_EXPLICIT = /^(0|127|22[4-9]|2[3-5]\d)\./;

/** True for the reserved address shapes an explicit pick may never name. （明示指定でも決して選べない予約済みアドレスの形なら true） */
export function isRefusedExplicitAddress(address: string): boolean {
  return REFUSED_EXPLICIT.test(address);
}

/**
 * An explicit operator opt-in for addresses `isLanIpv4` refuses (#14136):
 * some enterprise intranets number their LANs from public ranges they
 * control, and an address the operator names with `--local-control-address`
 * carries the intent the automatic filter cannot. The address must still be
 * one the host actually has — matching against live interface state is what
 * keeps typo'd and absent literals refused — and must not be a reserved
 * shape (REFUSED_EXPLICIT). The enable path logs a loud warning for any
 * address accepted this way.
 *
 * 日本語
 * `isLanIpv4` が拒否するアドレスに対する、運用者による明示的なオプトイン（#14136）: 企業の
 * イントラネットには、自社が管理するパブリック範囲で LAN を番号付けしているものがあり、
 * 運用者が `--local-control-address` で指定したアドレスには自動フィルターでは読み取れない意図がある。
 * それでもアドレスはホストが実際に持つものでなければならず（稼働中のインターフェース状態と
 * 照合することで、打ち間違いや存在しないリテラルを拒否できる）、予約済みの形（REFUSED_EXPLICIT）
 * であってもならない。この方法で受理したアドレスには、有効化処理が目立つ警告をログに出す。
 * 【補足】ReturnType<typeof networkInterfaces> は「networkInterfaces 関数の戻り値の型」を
 * 取り出す TypeScript のユーティリティ型。
 */
export function findExplicitCandidate(
  address: string,
  interfaces: ReturnType<typeof networkInterfaces>,
): LanCandidate | undefined {
  if (REFUSED_EXPLICIT.test(address)) return undefined;
  const matches: LanCandidate[] = [];
  // Sorted for the same reason listLanCandidates is sorted: which interface
  // gets reported for a dual-assigned address must not depend on the OS's
  // enumeration order.
  // listLanCandidates と同じ理由でソートする: 複数インターフェースに割り当てられたアドレスで
  // どのインターフェース名を報告するかが、OS の列挙順に左右されてはならない。
  for (const [interfaceName, addresses] of Object.entries(interfaces).sort()) {
    // isSoftwareNetwork() is deliberately not a filter here: the tunnel
    // exclusion exists to stop AUTOMATIC advertising from pointing a QR at
    // an unreachable VPN address, but an operator naming the address may be
    // on exactly that setup — phone and laptop on the same corporate VPN,
    // where the tunnel interface holds the only usable address.
    //
    // 日本語
    // ここでは意図的に isSoftwareNetwork() で絞り込まない: トンネル除外は「自動」広告が QR コードで
    // 到達不能な VPN アドレスを指すのを防ぐためのものだが、アドレスを明示指定する運用者はまさに
    // その構成（スマートフォンとノート PC が同じ企業 VPN 上にあり、トンネルインターフェースが
    // 唯一使えるアドレスを持つ）かもしれない。
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address === address) matches.push({ interfaceName, address });
    }
  }
  // A dual-assigned address reports the physical interface's name: a tunnel
  // or bridge match is the less useful label for the QR and status rows.
  // 複数割り当てのアドレスでは物理インターフェースの名前を報告する: トンネルやブリッジの一致は
  // QR コードや状態表示のラベルとしては有用性が低い。
  return (
    matches.find((match) => !isSoftwareNetwork(match.interfaceName)) ??
    matches[0]
  );
}

/**
 * Every address an explicit pick could name right now: the acceptance space
 * of findExplicitCandidate, not the automatic-candidate list. Operator-facing
 * remedy hints enumerate this so a host whose usable address sits outside
 * RFC 1918/3927 space or on a VPN/tunnel interface still hears what it holds.
 * Reserved shapes stay excluded because selectLanAddress refuses them even
 * when named.
 *
 * 日本語
 * 現時点で明示指定し得るすべてのアドレス: 自動候補の一覧ではなく、findExplicitCandidate が
 * 受理し得る範囲。運用者向けの対処ヒントはこれを列挙するので、使えるアドレスが RFC 1918/3927 の
 * 範囲外や VPN/トンネルインターフェース上にあるホストでも、自分が持つアドレスを知ることができる。
 * 予約済みの形は、明示指定されても selectLanAddress が拒否するため除外したままにする。
 * 【補足】commands/serve.ts がエラー時のヒント表示に使う。
 */
export function listExplicitCandidates(
  interfaces = networkInterfaces(),
): LanCandidate[] {
  const candidates: LanCandidate[] = [];
  for (const [interfaceName, addresses] of Object.entries(interfaces).sort()) {
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (REFUSED_EXPLICIT.test(info.address)) continue;
      candidates.push({ interfaceName, address: info.address });
    }
  }
  return candidates;
}

/**
 * Pick the address to bind.
 *
 * Ambiguity is surfaced, not resolved. The Rust implementation failed outright
 * when a host had more than one LAN address and
 * the CLI printed a QR for every one, leaving the user to guess. Neither is
 * right: the caller gets {@link AmbiguousLanInterfaceError} carrying the
 * candidates so the Web Shell can ask, and can then pass `preferredAddress` to
 * commit to an answer. An explicit `preferredAddress` doubles as the opt-in
 * escape hatch for addresses outside RFC 1918/3927 space, so it is resolved
 * before the no-candidate failure — a host whose only address is a
 * public-range one has no automatic candidates, yet the explicit pick must
 * still be honored.
 *
 * The escape hatch is granted by provenance, not by the string's shape:
 * callers are the CLI's `--local-control-address` path or an HTTP enable
 * request that the route admitted only because the address is a current
 * automatic candidate or the operator's CLI-granted pick (see
 * workspace-local-control.ts).
 *
 * 日本語
 * バインドするアドレスを選ぶ。
 *
 * 曖昧さは解決せずに表に出す。Rust 実装はホストに LAN アドレスが複数あると単に失敗し、
 * CLI はすべてに対して QR コードを表示してユーザーに推測させていた。どちらも正しくない:
 * 呼び出し元は候補一覧を持つ {@link AmbiguousLanInterfaceError} を受け取るので Web Shell が
 * ユーザーに尋ねられ、その後 `preferredAddress` を渡して答えを確定できる。明示的な
 * `preferredAddress` は RFC 1918/3927 範囲外アドレスのためのオプトインの抜け道も兼ねるので、
 * 「候補なし」の失敗より先に解決する。唯一のアドレスがパブリック範囲のホストには自動候補が
 * 無いが、明示指定はそれでも尊重されなければならない。
 *
 * 抜け道は文字列の形ではなく出所（provenance）によって与えられる: 呼び出し元は CLI の
 * `--local-control-address` 経路か、アドレスが現在の自動候補であるか運用者が CLI で許可した
 * ものであるときだけルートが受け入れた HTTP 有効化リクエストである（workspace-local-control.ts 参照）。
 * 【補足】判定順: 1) 明示指定あり → 予約済みなら ReservedLanAddressError、ホストに実在すれば採用、
 * 無ければ UnknownLanInterfaceError  2) 明示指定なし → 候補 0 件なら NoLanInterfaceError、
 * 複数なら AmbiguousLanInterfaceError、1 件ならそれを返す。
 */
export function selectLanAddress(
  preferredAddress?: string,
  interfaces = networkInterfaces(),
): LanCandidate {
  const candidates = listLanCandidates(interfaces);
  if (preferredAddress !== undefined) {
    // Refused before the host-state walk so a reserved shape is reported as
    // never acceptable, not as absent.
    // ホスト状態の走査より先に拒否し、予約済みの形を「存在しない」ではなく
    // 「決して受理されない」として報告する。
    if (REFUSED_EXPLICIT.test(preferredAddress)) {
      throw new ReservedLanAddressError(preferredAddress);
    }
    const explicit = findExplicitCandidate(preferredAddress, interfaces);
    if (explicit) return explicit;
    throw new UnknownLanInterfaceError(preferredAddress);
  }
  if (candidates.length === 0) throw new NoLanInterfaceError();
  if (candidates.length > 1) throw new AmbiguousLanInterfaceError(candidates);
  return candidates[0];
}
