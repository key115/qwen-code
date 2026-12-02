/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import {
  printRemoteQuickstart,
  quickstartPrintMode,
  remoteQuickstartAddresses,
  tokenQrNoEffectReason,
} from './remote-quickstart.js';

// 【補足】このファイルの役割: packages/cli/src/serve/remote-quickstart.ts の単体テスト。
// `qwen serve` 起動時に stdout へ出す「クイックスタート」ブロック（接続 URL・生成トークン・Web Shell 用 QR）について、
// - quickstartPrintMode: バインド済みアドレスから表示レベル（full / token-only / silent）を決める
// - tokenQrNoEffectReason: --token-qr が効かない理由（Web Shell 未マウント / ループバック）を返す
// - remoteQuickstartAddresses: ワイルドカードバインド時に案内する LAN アドレスの選別
// - printRemoteQuickstart: 実際の出力内容、特に「トークンが QR 以外の行に漏れない」ことと
//   tokenQrMode（policy / force / veto）・TTY かどうかによる QR 抑止
// を検証する。本番の呼び出し元は packages/cli/src/serve/run-qwen-serve.ts。
// stdout 書き込み（writeStdoutLineSafe）と QR 描画（qrcode-terminal）はモックし、出力行を配列として検査する。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、通常の const をファクトリ内で参照すると未初期化になる。
// line = 1 行出力、generate = QR 生成、level = QR の誤り訂正レベル設定 のモック。
const mocks = vi.hoisted(() => ({
  line: vi.fn(),
  generate: vi.fn(),
  level: vi.fn(),
}));
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStdoutLineSafe: mocks.line,
}));
vi.mock('qrcode-terminal', () => ({
  default: { generate: mocks.generate, setErrorLevel: mocks.level },
}));

// 【補足】process.stdout.isTTY（stdout が対話端末かどうか）をテストごとに差し替えるヘルパー。
// isTTY は通常の代入ができない場合があるため Object.defineProperty で上書きし、configurable: true で
// 後から元に戻せるようにする。undefined は「パイプやログに取り込まれた非対話 stdout」を表す。
const originalIsTTY = process.stdout.isTTY;
function stubIsTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdout, 'isTTY', {
    value,
    configurable: true,
  });
}

afterEach(() => {
  vi.clearAllMocks();
  stubIsTTY(originalIsTTY);
});

// 【補足】os.networkInterfaces() が返す NetworkInterfaceInfo を作るファクトリ。IPv6 の場合だけ
// scopeid が必須なので、family で分岐して型に合うオブジェクトを返す（TypeScript の判別可能なユニオン型対策）。
function iface(
  address: string,
  family: 'IPv4' | 'IPv6',
  internal = false,
): NetworkInterfaceInfo {
  return family === 'IPv4'
    ? {
        address,
        netmask: '255.255.255.0',
        family,
        mac: '00:00:00:00:00:00',
        internal,
        cidr: null,
      }
    : {
        address,
        netmask: 'ffff:ffff::',
        family,
        mac: '00:00:00:00:00:00',
        internal,
        cidr: null,
        scopeid: 0,
      };
}

// 【補足】典型的な開発マシンを模したインターフェース構成。
// - lo0: ループバック（internal=true）
// - docker0 / br-*: コンテナブリッジ、utun4: VPN（いずれもソフトウェアネットワークとして除外されるべき）
// - en0: 物理 NIC。プライベート IPv4、リンクローカル IPv6（fe80::）、グローバル IPv6（240e:）、ULA（fd12:）を持つ
const interfaces = {
  lo0: [iface('127.0.0.1', 'IPv4', true), iface('::1', 'IPv6', true)],
  docker0: [iface('172.17.0.1', 'IPv4')],
  'br-1a2b3c': [iface('172.18.0.1', 'IPv4')],
  utun4: [iface('30.170.221.40', 'IPv4')],
  en0: [
    iface('192.168.1.7', 'IPv4'),
    iface('fe80::1', 'IPv6'),
    iface('240e:391::5', 'IPv6'),
    iface('fd12:3456::1', 'IPv6'),
  ],
};

// 【補足】表示レベルの判定。第 2 引数 generated は「トークンがこのプロセスで自動生成されたか」。
describe('quickstartPrintMode', () => {
  // 【補足】ワイルドカードや明示的な非ループバックアドレスでは、トークンの由来によらず常に 'full'。
  it('prints the full block for every non-loopback bound address', () => {
    for (const bound of ['0.0.0.0', '::', '192.168.1.7', '2001:db8::2']) {
      expect(quickstartPrintMode(bound, true)).toBe('full');
      expect(quickstartPrintMode(bound, false)).toBe('full');
    }
  });

  // 【補足】ループバックでも生成トークンだけは表示する（オペレーターが他に知る手段がないため）。
  // 127.0.0.53 のような 127/8 内の別アドレスや角括弧付き [::1] もループバックとして扱われることを確認する。
  it('prints only the generated bearer on a loopback bound address', () => {
    for (const bound of ['127.0.0.1', '127.0.0.53', '::1', '[::1]']) {
      expect(quickstartPrintMode(bound, true)).toBe('token-only');
    }
  });

  // 【補足】オペレーター自身が指定したトークン + ループバックでは何も出さない（従来挙動の維持）。
  it('stays silent for an operator token on a loopback bound address', () => {
    for (const bound of ['127.0.0.1', '::1', '[::1]']) {
      expect(quickstartPrintMode(bound, false)).toBe('silent');
    }
  });

  it('keys off the bound address, not the operator spelling', () => {
    // A DNS name that resolves to loopback binds loopback only: its socket
    // reports a loopback bound address, so no undialable LAN list or QR may
    // follow — while a generated bearer still prints (the operator's only
    // way in).
    //
    // 日本語
    // ループバックに解決される DNS 名はループバックにしかバインドしない。そのソケットは
    // ループバックのバインド済みアドレスを報告するので、接続不能な LAN 一覧や QR を続けて出してはならない。
    // ただし生成トークンは引き続き表示する（オペレーターの唯一の入手手段のため）。
    // 【補足】関数は表記（例: 'localhost'）ではなくバインド後のアドレスだけを受け取るので、
    // ここでは解決後の値（127.0.0.1 / ::1）を渡している。
    expect(quickstartPrintMode('127.0.0.1', true)).toBe('token-only');
    expect(quickstartPrintMode('::1', true)).toBe('token-only');
    expect(quickstartPrintMode('127.0.0.1', false)).toBe('silent');
  });
});

// 【補足】--token-qr（または設定 serve.tokenQr）を指定したのに効果がない場合の診断メッセージのテスト。
// run-qwen-serve.ts はこの戻り値を stderr に出し、「指定したのに黙って無視される」状態をなくす。
describe('tokenQrNoEffectReason', () => {
  // 【補足】要求されていなければ何も報告しない。
  it('stays silent when nobody requested the token QR', () => {
    expect(
      tokenQrNoEffectReason({
        requested: false,
        webShellMounted: false,
        boundAddress: '127.0.0.1',
        generated: false,
      }),
    ).toBeUndefined();
  });

  // 【補足】Web Shell が未マウント（--no-web 等）なら、その旨を理由として返す。
  it('names the unmounted Web Shell first', () => {
    expect(
      tokenQrNoEffectReason({
        requested: true,
        webShellMounted: false,
        boundAddress: '0.0.0.0',
        generated: false,
      }),
    ).toContain('because the Web Shell is not mounted.');
  });

  it('names the unmounted Web Shell first even on a loopback bind', () => {
    // The discriminating input: on a non-loopback address the loopback
    // branch is unreachable, so the case above stays green under a swapped
    // branch order; only this input pins which cause is named first.
    //
    // 日本語
    // 判別に効く入力: 非ループバックアドレスではループバック分岐に到達しないので、
    // 分岐の順序を入れ替えても上のケースは成功したままになる。どちらの原因を先に挙げるかを
    // 固定できるのは、この入力（Web Shell 未マウント かつ ループバック）だけである。
    expect(
      tokenQrNoEffectReason({
        requested: true,
        webShellMounted: false,
        boundAddress: '127.0.0.1',
        generated: false,
      }),
    ).toContain('because the Web Shell is not mounted.');
  });

  // 【補足】Web Shell はあるがループバックにバインドしている場合は、ループバックが理由として返る。
  it('names the loopback bind when the Web Shell is mounted', () => {
    expect(
      tokenQrNoEffectReason({
        requested: true,
        webShellMounted: true,
        boundAddress: '127.0.0.1',
        generated: false,
      }),
    ).toContain('a loopback listener prints no quickstart QR.');
  });

  it('names the loopback bind for a generated token too', () => {
    // `token-only` mode still prints the bearer as text, but no QR — so the
    // diagnostic is the same, and this pins that the loopback cause does not
    // depend on `generated`.
    //
    // 日本語
    // `token-only` モードでもトークンは平文で表示されるが QR は出ない。したがって診断は同じであり、
    // このテストでループバックという原因が `generated` に依存しないことを固定する。
    expect(
      tokenQrNoEffectReason({
        requested: true,
        webShellMounted: true,
        boundAddress: '127.0.0.1',
        generated: true,
      }),
    ).toContain('a loopback listener prints no quickstart QR.');
  });

  // 【補足】Web Shell あり + ワイルドカードバインドなら QR は出せるので理由なし（undefined）。
  it('reports nothing when the QR can print', () => {
    expect(
      tokenQrNoEffectReason({
        requested: true,
        webShellMounted: true,
        boundAddress: '0.0.0.0',
        generated: false,
      }),
    ).toBeUndefined();
  });
});

it('advertises only the private LAN population for wildcard binds', () => {
  // docker0/br-*/utun4 are software networks, the public IPv6 and fe80:: are
  // not dialable-from-phone material: none may become a URL or the QR.
  //
  // 日本語
  // docker0 / br-* / utun4 はソフトウェアネットワークであり、パブリック IPv6 と fe80:: は
  // スマホから接続する対象にならない。どれも URL や QR にしてはならない。
  // 【補足】0.0.0.0（IPv4 ワイルドカード）では Local=127.0.0.1 と en0 の IPv4 のみ。
  // ::（デュアルスタック）では Local=[::1]（lo0 に ::1 があるため）と、en0 の IPv4 + ULA（fd12:）が加わる。
  // 引数は (bind 表記, バインド済みアドレス, ポート, TLS 有無, インターフェース一覧)。
  expect(
    remoteQuickstartAddresses('0.0.0.0', '0.0.0.0', 43210, false, interfaces),
  ).toEqual([
    { label: 'Local', url: 'http://127.0.0.1:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
  ]);
  expect(
    remoteQuickstartAddresses('::', '::', 43210, false, interfaces),
  ).toEqual([
    { label: 'Local', url: 'http://[::1]:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
    { label: 'Network (en0)', url: 'http://[fd12:3456::1]:43210' },
  ]);
});

// 【補足】ワイルドカードかどうかはオペレーターの表記（'0', '0.0', ' 0.0.0.0 ' 等）ではなく、
// バインド済みアドレスで判定されることを確認する。ipv4Shape を基準値として、各表記で同じ結果になるかを比べる。
it('reads wildcard-ness from the bound address, not the spelling', () => {
  const ipv4Shape = remoteQuickstartAddresses(
    '0.0.0.0',
    '0.0.0.0',
    43210,
    false,
    { en0: [iface('192.168.1.7', 'IPv4')] },
  );
  // inet_aton abbreviations and IPv6-zero spellings bind to the canonical
  // wildcard, and the IPv4-mapped wildcard plus the whitespace-bearing
  // defensive fallback normalise here.
  //
  // 日本語
  // inet_aton の省略表記や IPv6 のゼロ表記は正規のワイルドカードにバインドされ、
  // IPv4 マップ形式のワイルドカードと空白を含む防御的フォールバックはここで正規化される。
  for (const spelling of ['0', '0.0', '0.0.0.0', ' 0.0.0.0 ']) {
    expect(
      remoteQuickstartAddresses(spelling, '0.0.0.0', 43210, false, {
        en0: [iface('192.168.1.7', 'IPv4')],
      }),
    ).toEqual(ipv4Shape);
  }
  expect(
    remoteQuickstartAddresses(
      '::ffff:0.0.0.0',
      '::ffff:0.0.0.0',
      43210,
      false,
      {
        en0: [iface('192.168.1.7', 'IPv4')],
      },
    ),
  ).toEqual(ipv4Shape);
  expect(
    remoteQuickstartAddresses('::0', '::', 43210, false, {
      en0: [iface('192.168.1.7', 'IPv4')],
    }),
  ).toEqual([
    { label: 'Local', url: 'http://127.0.0.1:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
  ]);
  // The defensive fallback (boot hands opts.hostname over when the socket
  // address is unavailable) can carry whitespace or casing; that
  // normalisation lives in the entries helper and stays exercised here.
  //
  // 日本語
  // 防御的フォールバック（ソケットのアドレスが取れないとき、起動処理が opts.hostname を代わりに渡す）では
  // 空白や大文字が混じりうる。その正規化はエントリ生成ヘルパー（remoteQuickstartEntries）にあり、ここで検証され続ける。
  for (const bound of [' 0.0.0.0 ', '::FFFF:0.0.0.0']) {
    expect(
      remoteQuickstartAddresses('0.0.0.0', bound, 43210, false, {
        en0: [iface('192.168.1.7', 'IPv4')],
      }),
    ).toEqual(ipv4Shape);
  }
});

// 【補足】:: でバインドしていても、ホストに IPv6 ループバック（::1）が割り当てられていなければ
// Local は 127.0.0.1 と表示する（実際に応答するループバックを選ぶ）。次のテストはその逆の場合。
it('picks the loopback the :: listener actually answers on', () => {
  const noV6Loopback = { en0: [iface('192.168.1.7', 'IPv4')] };
  expect(
    remoteQuickstartAddresses('::', '::', 43210, false, noV6Loopback),
  ).toEqual([
    { label: 'Local', url: 'http://127.0.0.1:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
  ]);
});

it('prints Local as [::1] when the host assigns the IPv6 loopback', () => {
  expect(
    remoteQuickstartAddresses('::', '::', 43210, false, {
      lo0: [iface('127.0.0.1', 'IPv4', true), iface('::1', 'IPv6', true)],
      en0: [iface('192.168.1.7', 'IPv4')],
    }),
  ).toEqual([
    { label: 'Local', url: 'http://[::1]:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
  ]);
});

it('never advertises a ULA parked on a software interface', () => {
  // A VPN/VM adapter can hold a fc00::/7 address; the dual-stack ULA sweep
  // must skip software interfaces exactly like the IPv4 LAN sweep does, or
  // the QR would point at an address only the host can dial.
  //
  // 日本語
  // VPN や VM のアダプターが fc00::/7 アドレスを持つことがある。デュアルスタックの ULA 走査も
  // IPv4 の LAN 走査と同じくソフトウェアインターフェースを除外しなければならない。
  // さもないと QR がホスト自身からしか接続できないアドレスを指してしまう。
  expect(
    remoteQuickstartAddresses('::', '::', 43210, false, {
      lo0: [iface('::1', 'IPv6', true)],
      utun4: [iface('fd12:3456::9', 'IPv6')],
      en0: [iface('192.168.1.7', 'IPv4'), iface('fd12:3456::1', 'IPv6')],
    }),
  ).toEqual([
    { label: 'Local', url: 'http://[::1]:43210' },
    { label: 'Network (en0)', url: 'http://192.168.1.7:43210' },
    { label: 'Network (en0)', url: 'http://[fd12:3456::1]:43210' },
  ]);
});

// 【補足】明示的な IPv6 バインド + TLS では、https スキームで IPv6 を角括弧で囲んだ URL
// （https://[2001:db8::2]:43210）を 1 件だけ返すことを確認する。
it('uses concrete TLS IPv6 authorities and the actual bound port', () => {
  expect(
    remoteQuickstartAddresses('2001:db8::2', '2001:db8::2', 43210, true, {}),
  ).toEqual([{ label: 'Address', url: 'https://[2001:db8::2]:43210' }]);
});

it('prints the operator spelling for an explicit non-loopback bind', () => {
  // Classification keys off the bound address (not a wildcard here) while the
  // printed URL keeps the operator's own name — a DNS name that resolves
  // public is exactly the shape a named host produces.
  //
  // 日本語
  // 分類はバインド済みアドレス（ここではワイルドカードではない）で行う一方、表示する URL には
  // オペレーター自身が指定した名前を使う。パブリックに解決される DNS 名は、ホスト名指定がまさに生む形である。
  expect(
    remoteQuickstartAddresses('myhost.example', '203.0.113.5', 4170, false, {}),
  ).toEqual([{ label: 'Address', url: 'http://myhost.example:4170' }]);
});

// 【補足】ゾーン付きリンクローカル（fe80::1%en0）はブラウザで使える URL にできないので空配列。
// インターフェースが 1 つもないワイルドカードでは Local だけが返る。
it('stays quiet about zone-scoped explicit binds and empty fixtures', () => {
  expect(
    remoteQuickstartAddresses('fe80::1%en0', 'fe80::1%en0', 43210, false, {}),
  ).toEqual([]);
  expect(
    remoteQuickstartAddresses('0.0.0.0', '0.0.0.0', 43210, false, {}),
  ).toEqual([{ label: 'Local', url: 'http://127.0.0.1:43210' }]);
});

// 【補足】ここから printRemoteQuickstart（実際の出力）のテスト。
// 生成トークン + Web Shell ありの場合、QR の URL フラグメントにだけトークン（URL エンコード済み
// `#token=a%2Bb%2Fc`）が入り、アドレス行など他の行にはトークンが生でもエンコード形でも現れないことを確認する。
// トークンを意図的に出す行は「Generated bearer token ...」の 1 行だけ。
// mockImplementationOnce で qrcode.generate がコールバックに 'QR-SENTINEL' を渡すようにし、
// その描画結果がそのまま出力されることも確認している。
// 【補足】URL のフラグメント（# 以降）はブラウザからサーバーに送信されないため、トークンを
// アクセスログ等に残さずに Web Shell へ渡せる、という設計と考えられる【推測】。
it('encodes credentials only in deliberate QR output, not address lines', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR-SENTINEL\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'a+b/c',
    generated: true,
    web: true,
  });
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170/#token=a%2Bb%2Fc',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line).toHaveBeenCalledWith('Address: http://192.168.1.2:4170');
  expect(mocks.line).toHaveBeenCalledWith(
    'Scan to open Web Shell: http://192.168.1.2:4170 (Address)',
  );
  expect(mocks.line).toHaveBeenCalledWith(
    'SECRET QR: grants daemon access. Do not share.',
  );
  expect(mocks.line).toHaveBeenCalledWith('QR-SENTINEL');
  // The generated-token line is the credential's deliberate delivery channel;
  // every OTHER line must stay token-free in both raw and URL-encoded form.
  // 生成トークン行は資格情報を意図的に届けるための経路である。それ以外のすべての行は、
  // 生の形でも URL エンコードされた形でもトークンを含んではならない。
  const incidental = mocks.line.mock.calls
    .flat()
    .filter((line: string) => !line.startsWith('Generated bearer token'))
    .join('\n');
  expect(incidental).not.toContain('a+b/c');
  expect(incidental).not.toMatch(/token=/);
  expect(
    mocks.line.mock.calls.filter((call: string[]) =>
      call[0].startsWith('Generated bearer token'),
    ),
  ).toHaveLength(1);
});

// 【補足】TLS 有効時はアドレス行と QR の URL が https になり、「HTTP is unencrypted」警告が出ないことを確認する。
it('prints https authorities and omits the plaintext warning under TLS', async () => {
  stubIsTTY(true);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: true,
    token: 'gen-token-tls',
    generated: true,
    web: true,
  });
  expect(mocks.line).toHaveBeenCalledWith('Address: https://192.168.1.2:4170');
  expect(mocks.generate).toHaveBeenCalledWith(
    'https://192.168.1.2:4170/#token=gen-token-tls',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain(
    'HTTP is unencrypted',
  );
});

// 【補足】生成トークン行が決まった文言でちょうど 1 回だけ出ること（web: false なので QR なし）、
// 非 TLS では平文警告が出ることを確認する。
it('prints the generated bearer line verbatim, exactly once', async () => {
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'gen-token-abc',
    generated: true,
    web: false,
  });
  expect(mocks.line).toHaveBeenCalledWith(
    'Generated bearer token (secret; changes on restart): gen-token-abc',
  );
  expect(
    mocks.line.mock.calls.filter((call: string[]) =>
      call[0].includes('gen-token-abc'),
    ),
  ).toHaveLength(1);
  // Positive direction of the TLS mirror above: the plaintext warning is
  // printed on a non-TLS bind, not merely absent under TLS.
  // 上の TLS テストの対になる肯定方向の確認: 平文警告は TLS 時に出ないだけでなく、
  // 非 TLS バインドでは実際に表示される。
  expect(mocks.line).toHaveBeenCalledWith(
    expect.stringContaining('HTTP is unencrypted'),
  );
});

// 【補足】'localhost' 表記でも実際のバインド先が 127.0.0.1 なら token-only モードになり、
// 出力がトークン行とループバック説明行の 2 行だけ（QR なし）であることを toEqual で網羅的に確認する。
it('prints only the bearer and the loopback note on a loopback bind', async () => {
  await printRemoteQuickstart({
    bind: 'localhost',
    boundAddress: '127.0.0.1',
    port: 4170,
    tls: false,
    token: 'gen-token-abc',
    generated: true,
    web: true,
  });
  expect(mocks.line.mock.calls.flat()).toEqual([
    'Generated bearer token (secret; changes on restart): gen-token-abc',
    'The listener bound loopback, so no network address or QR is printed; ' +
      'local clients must present this bearer.',
  ]);
  expect(mocks.generate).not.toHaveBeenCalled();
});

// 【補足】オペレーター指定トークン + ループバック（::1）では silent モードで一切出力しない。
it('prints nothing for an operator token on a loopback bind', async () => {
  await printRemoteQuickstart({
    bind: 'localhost',
    boundAddress: '::1',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
  });
  expect(mocks.line).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
});

// 【補足】セキュリティ上もっとも重要なケース: 安定した（オペレーター指定の）トークン + 非対話 stdout
// （コンテナ/systemd ログに取り込まれる状況）では、トークン入り QR を出さず、
// アドレスだけの QR と「--token-qr で強制できる」旨のヒントを出す。トークンはどの行にも現れない。
it('withholds the token-bearing QR for a stable token on captured stdout, printing a hint and an address-only QR', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
  });
  // The degraded QR encodes the bare address — already printed as plain text
  // — and nothing else; the token reaches no line in raw or encoded form.
  // Exhaustive, not existential: a second generate call carrying the token
  // would leak the bearer while every assertion below stayed green.
  //
  // 日本語
  // 縮退した QR は素のアドレス（既に平文で表示済み）だけをエンコードし、それ以外は含まない。
  // トークンは生でもエンコード形でもどの行にも現れない。
  // 「存在する」ではなく「すべて」を確認する: トークン入りの 2 回目の generate 呼び出しがあれば
  // トークンが漏れるのに、下のアサーションはすべて成功してしまうため。
  expect(mocks.generate).toHaveBeenCalledOnce();
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170',
    { small: true },
    expect.any(Function),
  );
  for (const call of mocks.generate.mock.calls) {
    expect(String(call[0])).not.toContain('#token=');
  }
  expect(mocks.line).toHaveBeenCalledWith(
    'Token-bearing QR suppressed: stable operator token with ' +
      'non-interactive stdout. Pass --token-qr to print it anyway.',
  );
  expect(mocks.line).toHaveBeenCalledWith(
    'Address-only QR: the Web Shell will ask for the bearer token.',
  );
  expect(mocks.line).toHaveBeenCalledWith('Address: http://192.168.1.2:4170');
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain(
    'stable-secret',
  );
});

// 【補足】同じ状況でも tokenQrMode: 'force'（--token-qr 指定）なら、トークン入り QR と
// 「SECRET QR」警告を出し、抑止メッセージは出さないことを確認する。
it('prints the token-bearing QR for a stable token on captured stdout when tokenQr opts in', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
    tokenQrMode: 'force',
  });
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170/#token=stable-secret',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line).toHaveBeenCalledWith(
    'SECRET QR: grants daemon access. Do not share.',
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain('suppressed');
});

// 【補足】tokenQrMode: 'veto'（--no-token-qr 指定）で抑止された場合、抑止理由を「明示的に無効化された」と
// 説明し、「--token-qr を付けよ」という（ユーザーの意図と矛盾する）助言は出さないことを確認する。
it('attributes the suppression to the veto instead of advising the flag just passed', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
    tokenQrMode: 'veto',
  });
  expect(mocks.line).toHaveBeenCalledWith(
    'Token-bearing QR suppressed: the token QR was explicitly ' +
      'disabled for this run.',
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain(
    'Pass --token-qr',
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain(
    'stable-secret',
  );
});

// 【補足】対話端末（isTTY=true）で本来ならトークン入り QR を出す状況でも、veto が優先され
// アドレスのみの QR になることを確認する。
it('honors an explicit veto at an interactive terminal too', async () => {
  stubIsTTY(true);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
    tokenQrMode: 'veto',
  });
  expect(mocks.generate).toHaveBeenCalledOnce();
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain(
    'stable-secret',
  );
});

it('honors an explicit veto for a generated token, which still prints as text', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'gen-token-veto',
    generated: true,
    web: true,
    tokenQrMode: 'veto',
  });
  // The QR degrades to the address, but the generated bearer keeps its own
  // plain-text delivery line, so the veto costs the operator nothing.
  // QR はアドレスのみに縮退するが、生成トークンには専用の平文行が残るので、
  // veto してもオペレーターは何も失わない。
  expect(mocks.generate).toHaveBeenCalledOnce();
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170',
    { small: true },
    expect.any(Function),
  );
  for (const call of mocks.generate.mock.calls) {
    expect(String(call[0])).not.toContain('#token=');
  }
  expect(mocks.line).toHaveBeenCalledWith(
    'Generated bearer token (secret; changes on restart): gen-token-veto',
  );
});

// The two cases below pass the shape production actually sends by default:
// the caller resolves the posture once, so "nobody requested it" arrives as
// 'policy' — a distinction a resolved boolean cannot express, since its
// `false` conflates "not requested" with "explicitly vetoed" and gating the
// veto on it suppressed the QR on every default run.
//
// 日本語
// 以下の 2 ケースは、本番が既定で実際に送る形を渡している。呼び出し元は方針を一度だけ解決するので、
// 「誰も要求していない」は 'policy' として届く。解決済みの真偽値ではこの区別を表現できない。
// その `false` は「要求されていない」と「明示的に拒否された」を混同してしまい、
// それを veto の条件にしたことで、既定の起動のたびに QR が抑止されていた（過去の不具合）。
it('still QRs a generated token when the caller resolved the default policy', async () => {
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'gen-token-abc',
    generated: true,
    web: true,
    tokenQrMode: 'policy',
  });
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170/#token=gen-token-abc',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line).toHaveBeenCalledWith(
    'SECRET QR: grants daemon access. Do not share.',
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain('suppressed');
});

it('still QRs a stable token at a TTY when the caller resolved the default policy', async () => {
  stubIsTTY(true);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
    tokenQrMode: 'policy',
  });
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170/#token=stable-secret',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line.mock.calls.flat().join('\n')).not.toContain('suppressed');
});

// 【補足】tokenQrMode 省略（= policy）でも、対話端末なら安定トークン入り QR を出し、
// 描画結果（'QR'）が出力されることを確認する。
it('QRs a stable token only at an interactive terminal', async () => {
  stubIsTTY(true);
  mocks.generate.mockImplementationOnce(
    (_url: string, _options: unknown, callback: (code: string) => void) =>
      callback('QR\n'),
  );
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
  });
  expect(mocks.generate).toHaveBeenCalledOnce();
  // Payload, not just call count: suppression now also calls generate (with
  // the bare address), so only the payload pins the interactive path.
  // 呼び出し回数だけでなく中身を確認する: 抑止時も（素のアドレスで）generate が呼ばれるようになったので、
  // 対話経路を固定できるのは渡された内容だけである。
  expect(mocks.generate).toHaveBeenCalledWith(
    'http://192.168.1.2:4170/#token=stable-secret',
    { small: true },
    expect.any(Function),
  );
  expect(mocks.line).toHaveBeenCalledWith('QR');
});

// 【補足】web: false（--no-web、API 専用）では QR を一切出さず、生成トークンは 1 行だけ表示する。
it('prints generated API credentials but never QR for no-web', async () => {
  stubIsTTY(true);
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'secret',
    generated: true,
    web: false,
  });
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(
    mocks.line.mock.calls
      .flat()
      .filter((line: string) => line.includes('secret')),
  ).toHaveLength(1);
});

it('prints only the QR-unavailable fallback when the renderer fails', async () => {
  // A suppression hint beside the fallback would advise --token-qr where no
  // QR can print at all — the renderer failed, not the policy.
  // フォールバック行と並べて抑止ヒントを出すと、QR がそもそも表示できない状況で --token-qr を勧めてしまう。
  // 失敗したのはレンダラーであって方針ではない。
  // 【補足】generate が例外を投げても printRemoteQuickstart は落ちず、「QR unavailable」行だけを出すことを確認する。
  stubIsTTY(undefined);
  mocks.generate.mockImplementationOnce(() => {
    throw new Error('render failed');
  });
  await printRemoteQuickstart({
    bind: '192.168.1.2',
    boundAddress: '192.168.1.2',
    port: 4170,
    tls: false,
    token: 'stable-secret',
    generated: false,
    web: true,
  });
  const output = mocks.line.mock.calls.flat().join('\n');
  expect(output).toContain(
    'QR unavailable; enter the bearer token at the daemon address.',
  );
  expect(output).not.toContain('Pass --token-qr');
  expect(output).not.toContain('stable-secret');
});

// 【補足】QR にできる候補アドレスがない（ゾーン付きリンクローカルへの明示バインド）場合、
// generate を呼ばずに「QR unavailable」行を出すことを確認する。
it('prints the QR fallback when no candidate address exists', async () => {
  await printRemoteQuickstart({
    bind: 'fe80::1%en0',
    boundAddress: 'fe80::1%en0',
    port: 4170,
    tls: false,
    token: 'secret',
    generated: true,
    web: true,
  });
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.line).toHaveBeenCalledWith(
    'QR unavailable; enter the bearer token at the daemon address.',
  );
});

// 【補足】stdout 書き込みが EPIPE（読み手が先に終了、例: `qwen serve | head`）で例外を投げても、
// printRemoteQuickstart は reject せず undefined で解決する＝デーモンを巻き添えにしないことを確認する。
it('survives a throwing stdout writer', async () => {
  mocks.line.mockImplementation(() => {
    throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  });
  try {
    await expect(
      printRemoteQuickstart({
        bind: '192.168.1.2',
        boundAddress: '192.168.1.2',
        port: 4170,
        tls: false,
        token: 'secret',
        generated: true,
        web: true,
      }),
    ).resolves.toBeUndefined();
  } finally {
    // mockImplementation survives clearAllMocks; restore the no-op or every
    // later print in this file would be swallowed by the outer catch.
    // mockImplementation は clearAllMocks 後も残る。何もしない実装に戻さないと、
    // このファイルの後続の出力がすべて外側の catch に飲み込まれてしまう。
    mocks.line.mockImplementation(() => undefined);
  }
});

// 【補足】ワイルドカードバインド時の列挙と、QR に使う候補アドレスの選び方のテスト群。
describe('wildcard enumeration and QR candidate', () => {
  afterEach(() => stubIsTTY(undefined));

  // 【補足】ゾーン ID 付き（%en0）の ULA は URL にできないので除外され、ゾーンなしの ULA だけが残る。
  it('drops scoped ULA addresses on dual-stack wildcards', () => {
    expect(
      remoteQuickstartAddresses('::', '::', 4170, false, {
        en0: [iface('fd12::1%en0', 'IPv6'), iface('fd12::2', 'IPv6')],
      }),
    ).toEqual([
      { label: 'Local', url: 'http://127.0.0.1:4170' },
      { label: 'Network (en0)', url: 'http://[fd12::2]:4170' },
    ]);
  });

  // 【補足】リンクローカル（169.254.x.x）とプライベート（192.168.x.x）が両方あれば、QR には後者を選ぶ。
  it('QRs the routable private address, not a link-local one', async () => {
    mocks.generate.mockImplementationOnce(
      (_url: string, _options: unknown, callback: (code: string) => void) =>
        callback('QR\n'),
    );
    await printRemoteQuickstart({
      bind: '0.0.0.0',
      boundAddress: '0.0.0.0',
      port: 4170,
      tls: false,
      token: 'generated-token-000000',
      generated: true,
      web: true,
      interfaces: {
        en0: [iface('169.254.9.9', 'IPv4'), iface('192.168.1.7', 'IPv4')],
      },
    });
    expect(mocks.generate).toHaveBeenCalledWith(
      'http://192.168.1.7:4170/#token=generated-token-000000',
      { small: true },
      expect.any(Function),
    );
  });

  // 【補足】リンクローカルしかない場合は、それを QR 候補としてフォールバックで使う。
  it('falls back to a link-local address when nothing else exists', async () => {
    mocks.generate.mockImplementationOnce(
      (_url: string, _options: unknown, callback: (code: string) => void) =>
        callback('QR\n'),
    );
    await printRemoteQuickstart({
      bind: '0.0.0.0',
      boundAddress: '0.0.0.0',
      port: 4170,
      tls: false,
      token: 'generated-token-000000',
      generated: true,
      web: true,
      interfaces: { en0: [iface('169.254.9.9', 'IPv4')] },
    });
    expect(mocks.generate).toHaveBeenCalledWith(
      'http://169.254.9.9:4170/#token=generated-token-000000',
      { small: true },
      expect.any(Function),
    );
  });

  it('says so when a wildcard bind has interfaces but no dialable candidate', async () => {
    // A stable operator token at a captured stdout: the fallback line must
    // come from the missing-candidate guard, not from the QR suppression
    // path — deleting the guard would return silently here.
    //
    // 日本語
    // 安定したオペレーター用トークン + 取り込まれる stdout の状況: フォールバック行は QR 抑止経路からではなく、
    // 候補なしガードから出なければならない。ガードを削除すると、ここでは黙って return してしまう。
    // 【補足】ループバック・docker0・パブリック IPv4（203.0.113.7）しかないので、案内できる LAN 候補がない。
    await printRemoteQuickstart({
      bind: '0.0.0.0',
      boundAddress: '0.0.0.0',
      port: 4170,
      tls: false,
      token: 'stable-secret',
      generated: false,
      web: true,
      interfaces: {
        lo0: [iface('127.0.0.1', 'IPv4', true)],
        docker0: [iface('172.17.0.1', 'IPv4')],
        en0: [iface('203.0.113.7', 'IPv4')],
      },
    });
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.line).toHaveBeenCalledWith(
      'QR unavailable; enter the bearer token at the daemon address.',
    );
    // Pins the ordering the design relies on: the suppression hint lives
    // below the candidate guard, so hoisting it would advise --token-qr
    // where no QR can print at all.
    // 設計が前提とする順序を固定する: 抑止ヒントは候補ガードより後にあるので、それを前に移すと
    // QR がそもそも出せない状況で --token-qr を勧めてしまう。
    expect(mocks.line.mock.calls.flat().join('\n')).not.toContain('suppressed');
  });
});
