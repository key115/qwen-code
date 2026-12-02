/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` 起動時に標準出力へ表示する「クイックスタート」情報を組み立てる。
// - 接続先 URL（Local / Network）、自動生成された Bearer トークン、Web Shell を開く QR コードを出力する。
// - 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（listen 完了後に printRemoteQuickstart、
//   --token-qr 指定が無効な場合の警告に tokenQrNoEffectReason）。
// - 重要な設計: トークンを含む QR はログ（コンテナ/systemd）に秘密が残る危険があるため、
//   生成トークンか対話端末か明示指定の場合のみ出力する。出力失敗でデーモンを落とさない。
import { networkInterfaces } from 'node:os';
import { formatHostForAuthority, isLoopbackAddress } from './loopback-binds.js';
import { hostAssignsIpv6Loopback } from './local-bind-addresses.js';
import {
  isSoftwareNetwork,
  listLanCandidates,
} from './local-control/lan-interfaces.js';
import { writeStdoutLineSafe } from '../utils/stdioHelpers.js';

/** RFC 4291 unique-local addresses (fc00::/7) — the IPv6 private space. （RFC 4291 のユニークローカルアドレス（fc00::/7）— IPv6 のプライベート空間） */
function isUlaIpv6(address: string): boolean {
  return /^(?:fc|fd)/iu.test(address);
}

/** RFC 3927 link-local IPv4 — admitted by isLanIpv4 but rarely dialable. （RFC 3927 のリンクローカル IPv4 — isLanIpv4 では許可されるが、実際に接続できることは少ない） */
function isLinkLocalIpv4(address: string): boolean {
  return address.startsWith('169.254.');
}

/**
 * How much of the startup block a listener may print. Wildcard-ness and
 * loopback-ness are read from the address the socket actually bound, not from
 * the operator-typed spelling, so inet_aton and IPv6-zero variants (`0`,
 * `0::`, `[::0]`, …) behave like the canonical wildcards and a DNS name that
 * resolves to loopback never advertises undialable addresses. A generated
 * bearer is printed even on a loopback bind — it is the operator's only way
 * in — while an operator-supplied token on loopback prints nothing, matching
 * the pre-quickstart behavior.
 *
 * 日本語
 * リスナーが起動ブロックをどこまで表示してよいかを決める。ワイルドカードかどうか・ループバックかどうかは、
 * オペレーターが入力した表記ではなくソケットが実際にバインドしたアドレスから判定する。これにより
 * inet_aton 形式や IPv6 のゼロ表記の変種（`0`, `0::`, `[::0]` など）も正規のワイルドカードと同様に扱われ、
 * ループバックに解決される DNS 名が接続不能なアドレスを案内することもない。自動生成された Bearer トークンは
 * ループバックでも表示する（それがオペレーターの唯一の入手手段のため）。一方、オペレーターが指定した
 * トークンでループバックの場合は何も表示しない（クイックスタート導入前と同じ挙動）。
 * 【補足】戻り値: 'full'＝アドレス・トークン・QR まで表示、'token-only'＝トークンのみ、'silent'＝何も表示しない。
 */
export function quickstartPrintMode(
  boundAddress: string,
  generated: boolean,
): 'full' | 'token-only' | 'silent' {
  if (!isLoopbackAddress(boundAddress)) return 'full';
  return generated ? 'token-only' : 'silent';
}

/**
 * Why a requested token QR cannot print, or `undefined` when it can. Covers
 * the two causes that are known before the printer runs: an unmounted Web
 * Shell (`--no-web`, unresolved assets) and a loopback bind, which prints no
 * QR — `quickstartPrintMode` answers `token-only` or `silent` there, and both
 * collapse to this one cause, so `generated` cannot change the result (a
 * generated bearer still gets its own plain-text line from the printer). The
 * flag exists to remove silent no-ops, so both causes are named on stderr.
 * The third inert case — no dialable LAN candidate to encode — is discovered
 * inside the printer and reported by its own `QR unavailable` line on stdout.
 *
 * 日本語
 * 要求されたトークン QR が表示できない理由を返す。表示できる場合は `undefined`。プリンター実行前に
 * 分かる 2 つの原因を扱う: Web Shell が未マウント（`--no-web` やアセット未解決）の場合と、QR を表示しない
 * ループバックバインドの場合。後者では `quickstartPrintMode` が `token-only` か `silent` を返すが、どちらも
 * この 1 つの原因にまとまるため、`generated` は結果を変えない（生成トークンはプリンターが別途平文で 1 行表示する）。
 * このフラグは「黙って何もしない」状態をなくすためのものなので、両方の原因を stderr に明示する。
 * 3 つ目の無効ケース（QR にできる接続可能な LAN 候補が無い）はプリンター内部で判明し、
 * stdout の `QR unavailable` 行で報告される。
 */
export function tokenQrNoEffectReason(input: {
  requested: boolean;
  webShellMounted: boolean;
  boundAddress: string;
  generated: boolean;
}): string | undefined {
  if (!input.requested) return undefined;
  if (!input.webShellMounted)
    return 'qwen serve: --token-qr / serve.tokenQr has no effect because the Web Shell is not mounted.';
  if (quickstartPrintMode(input.boundAddress, input.generated) !== 'full')
    return 'qwen serve: --token-qr / serve.tokenQr has no effect on this bind: a loopback listener prints no quickstart QR.';
  return undefined;
}

// 【補足】表示用アドレス 1 件。label は "Local" / "Network (en0)" / "Address" などの見出し、
// address は QR 候補選びでリンクローカル判定に使う生アドレス。
interface QuickstartAddress {
  label: string;
  url: string;
  address: string;
}

/**
 * Enumerate the addresses worth printing for a listener. （リスナーについて表示する価値のあるアドレスを列挙する。）
 */
// 【補足】公開版は label と url だけを返す（現状の利用元は remote-quickstart.test.ts のみ）。内部では address 付きの
// remoteQuickstartEntries() を使う。
export function remoteQuickstartAddresses(
  bind: string,
  boundAddress: string,
  port: number,
  tls: boolean,
  interfaces = networkInterfaces(),
): Array<{ label: string; url: string }> {
  return remoteQuickstartEntries(bind, boundAddress, port, tls, interfaces).map(
    ({ label, url }) => ({ label, url }),
  );
}

// 【補足】実際のアドレス列挙処理。
// - 明示的なアドレスにバインドしていればそのアドレス 1 件だけを返す。
// - ワイルドカード（0.0.0.0 / ::）なら Local（127.0.0.1 または ::1）+ LAN のプライベート IPv4 候補、
//   さらに `::`（デュアルスタック）なら物理インターフェースの IPv6 ULA も加える。
function remoteQuickstartEntries(
  bind: string,
  boundAddress: string,
  port: number,
  tls: boolean,
  interfaces: ReturnType<typeof networkInterfaces>,
): QuickstartAddress[] {
  const scheme = tls ? 'https' : 'http';
  const url = (host: string) =>
    `${scheme}://${formatHostForAuthority(host)}:${port}`;
  // Node canonicalises most wildcard spellings into the bound address (`0`
  // → `0.0.0.0`, `::0` → `::`); the IPv4-mapped form and stray whitespace
  // (the defensive fallback to the operator spelling) are normalised here so
  // every wildcard listener enumerates alike.
  //
  // 日本語
  // Node はほとんどのワイルドカード表記をバインド済みアドレスに正規化する（`0` → `0.0.0.0`,
  // `::0` → `::`）。IPv4 マップ形式と余分な空白（オペレーター表記への防御的フォールバック）は
  // ここで正規化し、どのワイルドカードリスナーも同じように列挙されるようにする。
  const bound = boundAddress.trim().toLowerCase();
  const ipv4Wildcard = bound === '0.0.0.0' || bound === '::ffff:0.0.0.0';
  if (!ipv4Wildcard && bound !== '::') {
    // An explicit bind: print exactly what the operator chose, except a
    // zone-scoped literal (fe80::1%en0), which has no browser-usable URL
    // form; the plain "listening on" line still prints.
    //
    // 日本語
    // 明示的なバインド: オペレーターが選んだものをそのまま表示する。ただしゾーン付きリテラル
    // （fe80::1%en0）はブラウザで使える URL 形式が無いので除く（「listening on」行自体は表示される）。
    if (bind.trim().includes('%')) return [];
    return [{ label: 'Address', url: url(bind), address: bind }];
  }
  const localAddress =
    !ipv4Wildcard && hostAssignsIpv6Loopback(interfaces) ? '::1' : '127.0.0.1';
  const addresses: QuickstartAddress[] = [
    { label: 'Local', url: url(localAddress), address: localAddress },
  ];
  // Advertise Local Control's private IPv4 population (RFC 1918 plus RFC 3927
  // link-local) and, on dual-stack wildcard binds, fc00::/7 ULAs of physical
  // interfaces. Software interfaces (VPN, container bridges, VM adapters) and
  // routable public addresses never become a printed URL or a QR, so the
  // scan-from-phone affordance cannot point at an address the phone cannot
  // dial — or at the public internet over plain HTTP. The name-based software
  // filter is a heuristic (see #9158), not a guarantee.
  //
  // 日本語
  // Local Control と同じプライベート IPv4 の集合（RFC 1918 と RFC 3927 リンクローカル）、および
  // デュアルスタックのワイルドカードバインドでは物理インターフェースの fc00::/7 ULA を案内する。
  // ソフトウェアインターフェース（VPN、コンテナブリッジ、VM アダプター）や外部ルーティング可能な
  // パブリックアドレスは URL や QR にしない。これにより「スマホでスキャン」機能が、スマホから接続できない
  // アドレスや、平文 HTTP でのパブリックインターネットを指すことがない。名前ベースのソフトウェア判定は
  // ヒューリスティック（#9158 参照）であり保証ではない。
  for (const candidate of listLanCandidates(interfaces)) {
    addresses.push({
      label: `Network (${candidate.interfaceName})`,
      url: url(candidate.address),
      address: candidate.address,
    });
  }
  if (!ipv4Wildcard) {
    // A `::` listener is dual-stack under Node, so IPv6 ULAs are dialable too.
    // Node では `::` リスナーはデュアルスタックなので、IPv6 ULA にも接続できる。
    for (const [name, entries] of Object.entries(interfaces).sort()) {
      if (isSoftwareNetwork(name)) continue;
      for (const entry of entries ?? []) {
        if (entry.internal || entry.family !== 'IPv6') continue;
        // Scoped link-local IPv6 URLs are not supported by browsers, and
        // globally routable IPv6 is out of scope for a LAN quickstart.
        //
        // 日本語
        // スコープ付きリンクローカル IPv6 の URL はブラウザが対応しておらず、
        // グローバルにルーティング可能な IPv6 は LAN 向けクイックスタートの対象外。
        if (entry.address.includes('%') || !isUlaIpv6(entry.address)) continue;
        addresses.push({
          label: `Network (${name})`,
          url: url(entry.address),
          address: entry.address,
        });
      }
    }
  }
  return addresses;
}

// 【補足】クイックスタートブロックを stdout に出力するエントリポイント。処理の流れ:
// 1. quickstartPrintMode で表示レベルを決定（silent / token-only なら早期 return）。
// 2. アドレス一覧、生成トークン、HTTP の場合の暗号化警告を表示。
// 3. Web Shell 有効時は QR 用の候補アドレスを選び、トークン埋め込みの可否を判定して QR を描画する。
// qrcode-terminal は動的 import（await import）で必要時のみ読み込み、起動コストを抑える。
export async function printRemoteQuickstart(input: {
  bind: string;
  boundAddress: string;
  port: number;
  tls: boolean;
  token: string;
  generated: boolean;
  web: boolean;
  /**
   * The token-QR posture, resolved once by the caller from the flag and the
   * setting: `'force'` prints the credential-bearing QR even when the
   * default policy would withhold it, `'veto'` suppresses it on every path
   * (a generated bearer still prints as plain text), and `'policy'` — or an
   * omitted field — applies the default suppression. One resolved field,
   * not a requested/vetoed boolean pair whose two falses would mean
   * opposite things one hop apart.
   *
   * 日本語
   * トークン QR の方針。呼び出し元がフラグと設定から一度だけ解決したもの: `'force'` は既定方針なら
   * 出さない場合でも認証情報入りの QR を表示し、`'veto'` はすべての経路で抑止する（生成トークンは平文では
   * 表示される）。`'policy'`（またはフィールド省略）は既定の抑止ルールを適用する。requested/vetoed の
   * 2 つの真偽値にしないのは、両方 false が 1 ホップ先で正反対の意味になってしまうのを避けるため。
   */
  tokenQrMode?: 'policy' | 'force' | 'veto';
  interfaces?: ReturnType<typeof networkInterfaces>;
}): Promise<void> {
  // An informational block whose reader going away (`qwen serve | head`) must
  // never take the already-listening daemon down with it: the serve entry
  // point installs a broken-pipe guard, and every write here goes through
  // the non-throwing helper.
  //
  // 日本語
  // 情報表示ブロックなので、読み手がいなくなっても（`qwen serve | head` など）既に待ち受け中のデーモンを
  // 巻き添えにしてはならない。serve のエントリポイントが broken-pipe（EPIPE）ガードを設置しており、
  // ここでの書き込みはすべて例外を投げないヘルパー（writeStdoutLineSafe）を通す。
  try {
    const mode = quickstartPrintMode(input.boundAddress, input.generated);
    if (mode === 'silent') return;
    if (mode === 'token-only') {
      writeStdoutLineSafe(
        `Generated bearer token (secret; changes on restart): ${input.token}`,
      );
      writeStdoutLineSafe(
        'The listener bound loopback, so no network address or QR is ' +
          'printed; local clients must present this bearer.',
      );
      return;
    }
    const addresses = remoteQuickstartEntries(
      input.bind,
      input.boundAddress,
      input.port,
      input.tls,
      input.interfaces ?? networkInterfaces(),
    );
    for (const address of addresses)
      writeStdoutLineSafe(`${address.label}: ${address.url}`);
    if (input.generated) {
      writeStdoutLineSafe(
        `Generated bearer token (secret; changes on restart): ${input.token}`,
      );
    }
    if (!input.tls)
      writeStdoutLineSafe(
        'HTTP is unencrypted. Use the existing TLS options for encrypted remote access.',
      );
    if (!input.web) return;
    // Prefer a routable private address for the QR: link-local entries are
    // admitted by the LAN filter but rarely dialable from a phone.
    //
    // 日本語
    // QR にはルーティング可能なプライベートアドレスを優先する。リンクローカルは LAN フィルターでは
    // 許可されるが、スマホから接続できることはまれなため。
    const candidate =
      addresses.find(
        (address) =>
          address.label !== 'Local' && !isLinkLocalIpv4(address.address),
      ) ?? addresses.find((address) => address.label !== 'Local');
    if (!candidate) {
      writeStdoutLineSafe(
        'QR unavailable; enter the bearer token at the daemon address.',
      );
      return;
    }
    // The QR may encode the resolved bearer. That happens when the
    // credential is the ephemeral one this process generated (it has no
    // other delivery channel), when the operator is at an interactive
    // terminal, or when the operator explicitly opted in via --token-qr /
    // serve.tokenQr; otherwise a stable operator token must not be
    // re-published into captured stdout (container/systemd logs) on every
    // restart. A pty-allocated container counts as interactive, so its logs
    // remain secret-bearing by design. An explicit --no-token-qr vetoes the
    // QR on every path, including the two above — a generated bearer is
    // still printed as plain text on its own line, so the veto costs
    // access to nothing. The suppressed case still delivers the address by
    // QR — the same URL is printed as plain text above, so the marginal
    // disclosure is zero, and the Web Shell's auth gate asks for the token
    // on arrival.
    //
    // 日本語
    // QR には解決済みの Bearer トークンを埋め込むことがある。それは、(1) 資格情報がこのプロセスで
    // 生成した一時的なもの（他に受け渡し経路が無い）、(2) オペレーターが対話端末にいる、(3) --token-qr /
    // serve.tokenQr で明示的にオプトインした、のいずれかの場合。それ以外では、安定したオペレーター用
    // トークンを、再起動のたびに取り込まれる stdout（コンテナ/systemd ログ）へ再公開してはならない。
    // pty を割り当てたコンテナは対話扱いなので、そのログは設計上秘密を含みうる。明示的な --no-token-qr は
    // 上記 2 つを含むすべての経路で QR を拒否する — 生成トークンは別行に平文で表示されるので、拒否しても
    // アクセス手段は失われない。抑止した場合も QR でアドレスは渡す — 同じ URL は上で平文表示済みなので
    // 追加の開示は無く、Web Shell の認証ゲートが到着時にトークンを尋ねる。
    const suppressTokenQr =
      input.tokenQrMode === 'veto' ||
      (!input.generated &&
        !process.stdout.isTTY &&
        input.tokenQrMode !== 'force');
    try {
      const { default: qrcode } = (await import('qrcode-terminal')) as {
        default: typeof import('qrcode-terminal');
      };
      qrcode.setErrorLevel('Q');
      qrcode.generate(
        suppressTokenQr
          ? candidate.url
          : `${candidate.url}/#token=${encodeURIComponent(input.token)}`,
        { small: true },
        (code) => {
          // The hint is emitted only once a QR is actually rendered: when
          // the renderer itself fails, the catch below already reports the
          // QR as unavailable, and advising --token-qr there would point the
          // operator at a flag that cannot produce one.
          //
          // 日本語
          // このヒントは QR が実際に描画されたときだけ出す。描画処理自体が失敗した場合は下の catch が
          // QR 利用不可を報告するので、そこで --token-qr を勧めると、QR を作れないフラグを案内してしまう。
          if (suppressTokenQr)
            writeStdoutLineSafe(
              input.tokenQrMode === 'veto'
                ? 'Token-bearing QR suppressed: the token QR was ' +
                    'explicitly disabled for this run.'
                : 'Token-bearing QR suppressed: stable operator token with ' +
                    'non-interactive stdout. Pass --token-qr to print it anyway.',
            );
          writeStdoutLineSafe(
            `Scan to open Web Shell: ${candidate.url} (${candidate.label})`,
          );
          writeStdoutLineSafe(
            suppressTokenQr
              ? 'Address-only QR: the Web Shell will ask for the bearer token.'
              : 'SECRET QR: grants daemon access. Do not share.',
          );
          writeStdoutLineSafe(code.trimEnd());
        },
      );
    } catch {
      writeStdoutLineSafe(
        'QR unavailable; enter the bearer token at the daemon address.',
      );
    }
  } catch {
    // Startup information never fails the daemon.
    // 起動時の情報表示が原因でデーモンが失敗することは決してない。
  }
}
