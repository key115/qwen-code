/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pem-certificate-blocks.ts の extractCertificateBlocks() /
// loadableCertificates() を、本物のオラクル（子プロセスの Node に NODE_EXTRA_CA_CERTS を読ませる）で
// 検証する仕様テスト集。運用者が指定した追加 CA ファイル（NODE_EXTRA_CA_CERTS）のうち、ワーカーの
// Node（OpenSSL の PEM ローダー）が実際に受け入れる証明書ブロックだけを、ファイル順・正規化された PEM で
// 返すことを確かめる。OpenSSL のローダーは「先頭から読み、最初の不正ブロックで止まって、それまでに読めた
// ものだけを残す（prefix-loading）」「行頭（0 桁目）のマーカーだけを認識する」「BOM・NUL・ヘッダーの扱いが
// 独特」といった癖を持つため、各テストはその挙動を 1 つずつ固定している。
// 本体の呼び出し元: channel-worker-supervisor.ts（ワーカーに渡す CA バンドルの作成）。
// コメント中の「Oracle: authorized=true/false」は、そのファイルを CA に指定した実際の TLS 接続が
// 成功したか（＝ローダーが証明書を受け入れたか）を実測した結果。「R4-2」などはレビュー指摘の番号。
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  extractCertificateBlocks,
  loadableCertificates,
} from './pem-certificate-blocks.js';

/**
 * Every expectation in this file was taken from Node 22 / OpenSSL 3 itself:
 * each shape was written to a file, pointed at through `NODE_EXTRA_CA_CERTS`
 * in a child process, and a real `tls.connect` to a server holding the leaf
 * these certificates anchor recorded whether the loader had taken them. The
 * three rounds of divergence this module has been through all came from
 * asserting what a well-formed PEM file looks like instead; the loader is the
 * only oracle that settles it.
 *
 * 日本語
 * このファイルの期待値はすべて Node 22 / OpenSSL 3 自身から取ったものである。各形をファイルに書き出し、
 * 子プロセスで `NODE_EXTRA_CA_CERTS` にそのファイルを指定し、これらの証明書が信頼の起点となる
 * リーフ証明書を持つサーバーへ実際に `tls.connect` して、ローダーが証明書を受け入れたかを記録した。
 * このモジュールが経験した 3 回の食い違いは、すべて「整形式の PEM ファイルとはこういうものだ」と
 * 決め打ちでアサートしたことが原因だった。決着をつけられるオラクルはローダーだけである。
 * 【補足】ROOT_PEM は自己署名のルート CA（CN=Probe Root CA）、LEAF_PEM はそれで署名された
 * localhost 用のリーフ証明書（CN=localhost）。
 */
const ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIIDETCCAfmgAwIBAgIUcAV/pClZmXJcMTUQ7OBXsMJfVBkwDQYJKoZIhvcNAQEL
BQAwGDEWMBQGA1UEAwwNUHJvYmUgUm9vdCBDQTAeFw0yNjA4MTkwMjIxMzRaFw0z
NjA4MTYwMjIxMzRaMBgxFjAUBgNVBAMMDVByb2JlIFJvb3QgQ0EwggEiMA0GCSqG
SIb3DQEBAQUAA4IBDwAwggEKAoIBAQDICx6ZzCl3rP/Aa33Tqb8TbFOZ7ezouwe5
7kDXA1MRFEc+gRvMP5doHiJRnhYuB9uRP+1VNGd8og8wGIY1FBtYdL1iy5rdQIF9
i+I9URdt764y88h1W5p/iMlxNO/ZeMmmZwuG0cQtdTLfQpR8QoS9kfKWGW4qGEa6
+B/ZOHRusgw5eMvG/vc8+roSttzHzbtEXrAg8GWWcCV8KQWqvN1YylJGsLWW4JGl
jDy9Q9xhPtLtYnT6zr87J/MJbdfBp0bKVveXoW2+7Nc3Ujr3gEdXhT3laQL7fFdQ
N5jW+NmVgHg5UGUjkDlusSUS44WyXdAk1NhYJimoganOafnbK9jfAgMBAAGjUzBR
MB0GA1UdDgQWBBTiORNFioXP/sD/HQpXuCMC2JN6EzAfBgNVHSMEGDAWgBTiORNF
ioXP/sD/HQpXuCMC2JN6EzAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA
A4IBAQB2Q7ivxcFlavCpt0hA6SX8Crtdg4HZYza+nLRrSDGxC0R0/c1Ax0W/nSrQ
+Cjr61zpAzFOJ516RmIKJ4La2Hv4Nwiub1rZpEMc9GXaMmgC+8Vy0rkma/RuX2ML
TjgJrasVxcR/DRB4PRDWykhdgcfp5gdubPhi/9xr1SNWyX+idR9+iJs/y/DNc9Jt
OI0+q5IPhHyu7dpgEDrOelnfSufFLl+SmS9No/EhRs1RC5zH78qsNLI8ggACOIJx
bh/8x87z7BA8oKl0WlFMNWZqOBQ1lR7cSmlhHUtC/QmJm6YNU71wpUP5+WgZHvPo
XKg878D/pA1BJ8fgC9Mrczhl6PIJ
-----END CERTIFICATE-----
`;

const LEAF_PEM = `-----BEGIN CERTIFICATE-----
MIIDJjCCAg6gAwIBAgIUNWSrcDrHDnBRI6jTNPSQCS9RJcQwDQYJKoZIhvcNAQEL
BQAwGDEWMBQGA1UEAwwNUHJvYmUgUm9vdCBDQTAeFw0yNjA4MTkwMjIxMzRaFw0z
NjA4MTYwMjIxMzRaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBANJ7RJRMFrD94mIW4/OEJUSYs1feTLKMYWGfJzgb
GHlnEILhKcVnJA+DMHZ8gvfc13oOF0+OGN7RqLHx+SL7eG7AT03PS9z7Qj1tEIpS
BxHPLkIdha9fPwtL6Pvh2Pqfsm2aAOTXT4EaQjGkrVNXe5V1JxfOjoiYV+eWKFwt
d3ABd+piE9RoTZQf30guISSw2EEhQmcutaZx6w8m725tc6ZYl8jIz3yNmgtcgFfB
5CUPmowQYFfdIxOpK7MO2PHvuYx6tcnN0rwAErtuW8bVb0iWMFqJvJfdzO+1J5jW
gT/pFYjM3jTZZlibdYHwSYGTPFArUo/Z5At8MZKXqLNKsUMCAwEAAaNsMGowGgYD
VR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAwGA1UdEwEB/wQCMAAwHQYDVR0OBBYE
FLJwKoh8gKUwkfkbgIIQEBg1zWsHMB8GA1UdIwQYMBaAFOI5E0WKhc/+wP8dCle4
IwLYk3oTMA0GCSqGSIb3DQEBCwUAA4IBAQAAcOqQ1QOnBm11zUjnamj2Co2IgWvL
HvyNQ2BTgwBVqxWtvBc0vf5VW5t9ikV+jq0uhYQJnRLZMKXlhJf73uHMsh1FRM8Z
t4HDNiD3EjHa316EnilTNVH8H+RVDstpQxo9ZXZ2ishFXBuTn1MiX74B72v3Gt5Y
u8NhUh5uAEveCCboMETItLNM6y+LwKfBazfwbnDY6MGcURjRE4/J7P2wEyIy1Ohu
ZcfT/LXbn1H8cBh1iqy9flUsQR3KRTHe84Btck0+O3KA3wGIpRGF1q/mitl7zCNJ
v6SP3sMzDfFDdKbveQk7uRIdMfMMkyDuApZHDuW1YRlQBISLn3G66YOo
-----END CERTIFICATE-----
`;

/** The certificate body lines of `pem`, markers stripped. （`pem` の本文（base64）行。BEGIN/END マーカー行は除く） */
const bodyLines = (pem: string): string[] =>
  pem.trim().split('\n').slice(1, -1);

/** `der` as a canonical `CERTIFICATE` block, whatever it decodes to. （`der` を、中身が何であれ 64 桁折り返しの正規形 `CERTIFICATE` ブロックにしたもの） */
const renderBlock = (der: Buffer): string => {
  const body = der.toString('base64');
  const wrapped: string[] = [];
  for (let at = 0; at < body.length; at += 64) {
    wrapped.push(body.slice(at, at + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${wrapped.join('\n')}\n-----END CERTIFICATE-----\n`;
};

// `tls.getCACertificates` arrives in Node 22.15, while engines still allow
// 22.0: there the loader oracle answers `legacy` and the inspection throws,
// so suites that drive the real oracle skip instead of failing.
// `tls.getCACertificates` は Node 22.15 で追加されたが、engines は 22.0 も許している。そこでは
// ローダーのオラクルが `legacy` と答えて検査が例外を投げるので、本物のオラクルを使うスイートは
// 失敗する代わりにスキップする（describe.skipIf）。
const loaderOracleAvailable = typeof tls.getCACertificates === 'function';

/**
 * What the loader takes from `contents`, asked of this suite's own Node.
 *
 * A second, independent request of the same oracle on purpose: it lets a
 * shape whose verdict is not the same on every build compare the module
 * against the loader instead of against one build's habit. The BOM shapes are
 * the ones that need it — linux/x64 takes a BOM in the header section while
 * linux/arm64 refuses it with `PEM routines::bad base64 decode`, at the same
 * Node patch and OpenSSL version (measured directly on both arches for
 * v22.23.2 and v22.23.4), so hard-coding either verdict makes the suite
 * architecture-dependent.
 *
 * 日本語
 * `contents` からローダーが受け入れるもの。このスイート自身の Node に問い合わせる。
 *
 * 同じオラクルへの、意図的に独立した 2 回目の問い合わせ。ビルドによって判定が異なる形について、
 * モジュールを特定ビルドの癖ではなくローダーそのものと比べられるようにする。それが必要なのは BOM の形で、
 * 同じ Node パッチ・同じ OpenSSL バージョンでも、linux/x64 はヘッダー部の BOM を受け入れ、linux/arm64 は
 * `PEM routines::bad base64 decode` で拒否する（v22.23.2 と v22.23.4 で両アーキテクチャを直接測定）。
 * どちらかの判定をハードコードすると、スイートがアーキテクチャ依存になってしまう。
 */
const loaderBlocks = (contents: string): string[] | undefined => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-expected-'));
  try {
    const file = path.join(dir, 'expected.pem');
    fs.writeFileSync(file, contents, { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [
        '--no-deprecation',
        '--input-type=commonjs',
        '-e',
        `const tls = require('node:tls');
         process.stdout.write(JSON.stringify(tls.getCACertificates('extra')));`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_EXTRA_CA_CERTS: file },
        timeout: 10_000,
      },
    );
    if (result.status !== 0) {
      throw new Error(`the loader oracle failed: ${result.stderr}`);
    }
    const blocks: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(blocks) || !blocks.every((b) => typeof b === 'string')) {
      throw new Error('the loader oracle answered outside its contract');
    }
    return blocks.length > 0 ? blocks.map((b) => b.trimEnd()) : undefined;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe.skipIf(!loaderOracleAvailable)('extractCertificateBlocks', () => {
  // 【補足】親プロセスの NODE_OPTIONS（ESM 強制の --input-type=module や、stdout を汚す --require）が
  // オラクル子プロセスに引き継がれると JSON 応答が壊れる。本体はオラクルの環境から NODE_OPTIONS を
  // 除去するので、結果が正しく、かつ親の process.env は書き換えられていないことを検証する。
  it('ignores NODE_OPTIONS that only affect eval-based oracle children', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ca-preload-'));
    const preload = path.join(dir, 'stdout-preload.cjs');
    fs.writeFileSync(preload, "process.stdout.write('preload noise');\n");
    const previous = process.env['NODE_OPTIONS'];
    try {
      for (const value of ['--input-type=module', `--require=${preload}`]) {
        process.env['NODE_OPTIONS'] = value;
        expect(extractCertificateBlocks(ROOT_PEM)).toEqual([ROOT_PEM.trim()]);
        expect(process.env['NODE_OPTIONS']).toBe(value);
      }
    } finally {
      if (previous === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】sourcePath に存在しないファイルを渡すと、オラクル（Node）はそのファイルを読めず何も
  // 受け入れないので、contents に有効な証明書があっても undefined になること（contents ではなく
  // ワーカーが実際に読むファイルで判定している証拠）。
  it('fails closed when the loader oracle cannot inspect its source file', () => {
    expect(
      extractCertificateBlocks(
        ROOT_PEM,
        path.join(os.tmpdir(), 'qwen-ca-source-does-not-exist.pem'),
      ),
    ).toBeUndefined();
  });

  it('takes a canonical single-certificate file verbatim', () => {
    expect(extractCertificateBlocks(ROOT_PEM)).toEqual([ROOT_PEM.trim()]);
  });

  it('walks past a marker embedded in a line of prose', () => {
    // Oracle: authorized=true. OpenSSL matches `-----BEGIN ` at the START of a
    // line, so this is a comment it never sees as a block — while counting
    // markers as unanchored substrings saw markers=2 vs blocks=1 and rejected
    // the whole file, dropping a CA the workers would have trusted.
    // Ends WITH the marker on purpose: only line-start anchoring rules this
    // out, so a mutant that merely requires the trailing `-----` still fails.
    // オラクル: authorized=true。OpenSSL は `-----BEGIN ` を「行頭」でのみ照合するので、これはブロックとして
    // 認識されないコメントである。一方、マーカーを行頭固定なしの部分文字列として数えるとマーカー=2・
    // ブロック=1 となってファイル全体を拒否し、ワーカーが信頼するはずの CA を落としていた。
    // 行末をあえてマーカーで終えている: これを除外できるのは行頭固定だけなので、末尾の `-----` を
    // 要求するだけの変異体（mutant）はやはり失敗する。
    const withProse = `# exported by -----BEGIN CERTIFICATE-----\n${ROOT_PEM}`;
    expect(extractCertificateBlocks(withProse)).toEqual([ROOT_PEM.trim()]);
  });

  it('takes a body line carrying interior whitespace', () => {
    // Oracle: authorized=true. The base64 decoder skips whitespace anywhere in
    // the body; a `[A-Za-z0-9+/=]+` line match rejected it.
    // オラクル: authorized=true。base64 デコーダーは本文中のどこにある空白も読み飛ばすが、
    // `[A-Za-z0-9+/=]+` による行単位の照合ではこれを拒否していた。
    const lines = bodyLines(ROOT_PEM);
    const split = [...lines];
    split[1] = `${split[1]!.slice(0, 10)} ${split[1]!.slice(10)}`;
    const spaced = `-----BEGIN CERTIFICATE-----\n${split.join('\n')}\n-----END CERTIFICATE-----\n`;
    expect(extractCertificateBlocks(spaced)).toEqual([ROOT_PEM.trim()]);
  });

  it('takes a block behind a BOM that is not at the start of the file', () => {
    // Oracle: authorized=true. Concatenating operator files puts a BOM in the
    // MIDDLE of the result, and a file-start-anchored strip left
    // a BOM-prefixed `-----BEGIN` line unmatched, so the second cert vanished.
    // オラクル: authorized=true。運用者のファイルを連結すると結果の「途中」に BOM（﻿）が入る。
    // ファイル先頭だけを対象に BOM を除去する実装では、BOM 付きの `-----BEGIN` 行が照合されず、
    // 2 つ目の証明書が消えていた。
    const concatenated = `${LEAF_PEM}\uFEFF${ROOT_PEM}`;
    expect(extractCertificateBlocks(concatenated)).toEqual([
      LEAF_PEM.trim(),
      ROOT_PEM.trim(),
    ]);
  });

  it('rejects a file whose only block has a fused end line', () => {
    // Oracle: authorized=false, and Node prints `Ignoring extra certs … bad
    // end line`. `cat a.pem b.pem` with no trailing newline in a.pem.
    // オラクル: authorized=false。Node は `Ignoring extra certs … bad end line` と出力する。
    // a.pem の末尾に改行が無いまま `cat a.pem b.pem` した場合（END 行と次の BEGIN 行がくっつく）。
    expect(
      extractCertificateBlocks(`${LEAF_PEM.trimEnd()}${ROOT_PEM}`),
    ).toBeUndefined();
  });

  it('keeps the certificates loaded BEFORE a fused end line', () => {
    // Oracle: authorized=true. The loader is prefix-loading, not
    // all-or-nothing: it keeps everything up to the first malformed block and
    // loses that block and everything after it. Returning `undefined` here
    // would throw away an anchor the workers do receive.
    // オラクル: authorized=true。ローダーは全部か無しか（all-or-nothing）ではなく先頭から読み込む方式で、
    // 最初の不正ブロックまでのものはすべて保持し、そのブロックと以降を失う。ここで `undefined` を
    // 返すと、ワーカーが実際には受け取る信頼の起点（anchor）を捨ててしまう。
    expect(
      extractCertificateBlocks(`${ROOT_PEM}${LEAF_PEM.trimEnd()}${LEAF_PEM}`),
    ).toEqual([ROOT_PEM.trim()]);
  });

  it('stops at a block whose body does not decode, keeping the prefix', () => {
    // Oracle: authorized=true — `bad base64 decode` ends the loop the same way
    // a bad end line does. Shape is not loadability: this body is made only of
    // base64 characters.
    // オラクル: authorized=true — `bad base64 decode` は不正な END 行と同じようにループを終わらせる。
    // 見た目の形と読み込めるかは別物で、この本文は base64 の文字だけで構成されている
    // （途中に `=` を入れてデコードできなくしている）。
    const lines = bodyLines(ROOT_PEM);
    const corrupted = [...lines];
    corrupted[1] = `${corrupted[1]!.slice(0, 10)}=${corrupted[1]!.slice(11)}`;
    const file = `${ROOT_PEM}-----BEGIN CERTIFICATE-----\n${corrupted.join('\n')}\n-----END CERTIFICATE-----\n`;
    expect(extractCertificateBlocks(file)).toEqual([ROOT_PEM.trim()]);
  });

  // 【補足】END 行が無いまま終わるブロックは受け入れられない。
  it('rejects a block that never closes', () => {
    expect(
      extractCertificateBlocks('-----BEGIN CERTIFICATE-----\nAAAA\n'),
    ).toBeUndefined();
  });

  it('takes and canonicalizes a certificate followed by extra bytes', () => {
    // R4-2. Oracle: authorized=true with no `Ignoring extra certs` warning —
    // the loader parses the DECODED BYTES and tolerates trailing content past
    // a complete DER certificate, while `new X509Certificate(<this PEM>)`
    // throws `wrong tag`. Judging the re-rendered PEM instead made this gate
    // stricter than the loader, so the block and everything behind it were
    // dropped and the operator was told the file holds nothing loadable.
    // R4-2。オラクル: authorized=true で `Ignoring extra certs` の警告も無い — ローダーは「デコード後の
    // バイト列」を解析し、完全な DER 証明書の後ろに余分な内容があっても許容する。一方
    // `new X509Certificate(<この PEM>)` は `wrong tag` で例外になる。再生成した PEM で判定していたため
    // このゲートがローダーより厳しくなり、そのブロックと以降がすべて落とされ、運用者には「読み込める
    // ものが何も無い」と伝えられていた。
    // 【補足】結果は余分な 3 バイトを除いた正規の ROOT_PEM になる（正規化される）。
    const padded = renderBlock(
      Buffer.concat([
        new X509Certificate(ROOT_PEM).raw,
        Buffer.from([0, 0, 0]),
      ]),
    );
    expect(extractCertificateBlocks(padded)).toEqual([ROOT_PEM.trim()]);
    expect(() => new X509Certificate(padded)).toThrow();
  });

  it('takes the truncated body a BEGIN marker closes', () => {
    // R4-2. Oracle: authorized=true, no warning. A BEGIN marker inside a body
    // ends that block, and what was collected so far IS the block the loader
    // takes — folding the marker into the body failed the base64 judgment on
    // its `-` characters and dropped the whole file.
    // R4-2。オラクル: authorized=true、警告なし。本文中の BEGIN マーカーはそのブロックを終わらせ、
    // それまでに集めたものがまさにローダーが受け入れるブロックになる。マーカーを本文に含めてしまうと、
    // その `-` 文字で base64 判定に失敗し、ファイル全体を落としていた。
    const file = `${ROOT_PEM.replace('-----END CERTIFICATE-----\n', '')}${LEAF_PEM}`;
    expect(extractCertificateBlocks(file)).toEqual([ROOT_PEM.trim()]);
  });

  // 【補足】ここから数件は「本文が開いている途中に BEGIN 系の行が現れたとき」の境界条件:
  // - BOM 付きの BEGIN は行頭マーカーと見なされず閉じ役にならない（結果、ブロック全体が不正）
  // - 行頭の `-----BEGIN ` で始まる行は、ラベルが何であれ開いている本文を閉じる
  // - トップレベルで不正な BEGIN が現れたらそこで停止し、それ以前の証明書だけを残す
  // - 対になった非証明書ブロック（ラベルが奇妙でも）や、末尾 `-----` の無い BEGIN 接頭辞は読み飛ばす
  // - ローダーの行バッファを埋めるほど長いマーカー（253/254 文字）では停止する
  it('does not treat a BOM-prefixed BEGIN inside a body as a closer', () => {
    const file = ROOT_PEM.replace(
      '-----END CERTIFICATE-----',
      '\uFEFF-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----',
    );
    expect(extractCertificateBlocks(file)).toBeUndefined();
  });

  it('lets a bare BEGIN prefix close an open body before trimming it', () => {
    const withoutEnd = ROOT_PEM.replace('-----END CERTIFICATE-----\n', '');
    for (const marker of ['-----BEGIN ', '-----BEGIN  ']) {
      expect(
        extractCertificateBlocks(`${withoutEnd}${marker}\n${LEAF_PEM}`),
      ).toEqual([ROOT_PEM.trim()]);
    }
  });

  it('lets any column-zero BEGIN prefix close an open body', () => {
    for (const marker of [
      '-----BEGIN BOGUS-LABEL-----',
      '-----BEGIN -----',
      '-----BEGIN BOGUS',
    ]) {
      const file = ROOT_PEM.replace(
        '-----END CERTIFICATE-----',
        `${marker}\n-----END CERTIFICATE-----`,
      );
      expect(extractCertificateBlocks(file)).toEqual([ROOT_PEM.trim()]);
    }
  });

  it('stops at a malformed top-level BEGIN attempt, keeping the prefix', () => {
    for (const marker of ['-----BEGIN BOGUS-LABEL-----', '-----BEGIN -----']) {
      expect(
        extractCertificateBlocks(`${marker}\n${ROOT_PEM}`),
      ).toBeUndefined();
      expect(
        extractCertificateBlocks(`${ROOT_PEM}${marker}\n${ROOT_PEM}`),
      ).toEqual([ROOT_PEM.trim()]);
    }
  });

  it('walks past a paired non-certificate block with an unusual label', () => {
    for (const label of ['BOGUS-LABEL', '']) {
      const block = `-----BEGIN ${label}-----\nQUJD\n-----END ${label}-----\n`;
      expect(extractCertificateBlocks(`${block}${ROOT_PEM}`)).toEqual([
        ROOT_PEM.trim(),
      ]);
    }
  });

  it('walks past a BEGIN prefix without a marker suffix', () => {
    expect(extractCertificateBlocks(`-----BEGIN BOGUS\n${ROOT_PEM}`)).toEqual([
      ROOT_PEM.trim(),
    ]);
  });

  it('stops at markers that fill the loader line buffer', () => {
    const marker = (length: number) =>
      `-----BEGIN ${'A'.repeat(length - 16)}-----`;
    expect(
      extractCertificateBlocks(`${marker(253)}\n${ROOT_PEM}`),
    ).toBeUndefined();
    expect(
      extractCertificateBlocks(`${marker(254)}\n${ROOT_PEM}`),
    ).toBeUndefined();
  });

  // 【補足】ファイル末尾（EOF）にある BEGIN マーカーは本文を閉じない（END 行の無いブロックとして不正）。
  it('does not turn a BEGIN marker at EOF into a body closer', () => {
    const withoutEnd = ROOT_PEM.replace('-----END CERTIFICATE-----\n', '');
    for (const suffix of [
      '-----BEGIN CERTIFICATE-----',
      '-----BEGIN CERTIFICATE-----\n',
    ]) {
      expect(
        extractCertificateBlocks(`${withoutEnd}${suffix}`),
      ).toBeUndefined();
    }
  });

  // 【補足】開いている証明書の後に PRIVATE KEY ブロックが続く（証明書の END が無い）場合は受け入れない。
  it('does not close an open certificate on a mismatched BEGIN label', () => {
    const withoutEnd = ROOT_PEM.replace('-----END CERTIFICATE-----\n', '');
    const key =
      '-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----\n';
    expect(extractCertificateBlocks(`${withoutEnd}${key}`)).toBeUndefined();
  });

  // 【補足】マーカー行・本文行・END 行の末尾に NUL（\0）＋ゴミがあっても、ローダーと同じく正しい証明書として
  // 読めること（【推測】ローダーが行を C 文字列として扱い、NUL 以降を見ないため）。
  it('follows the loader NUL boundary on marker and body lines', () => {
    const firstBodyLine = bodyLines(ROOT_PEM)[0]!;
    for (const file of [
      ROOT_PEM.replace(
        '-----BEGIN CERTIFICATE-----',
        '-----BEGIN CERTIFICATE-----\0junk',
      ),
      ROOT_PEM.replace(firstBodyLine, `${firstBodyLine}\0junk`),
      ROOT_PEM.replace(
        '-----END CERTIFICATE-----',
        '-----END CERTIFICATE-----\0junk',
      ),
    ]) {
      expect(extractCertificateBlocks(file)).toEqual([ROOT_PEM.trim()]);
    }
  });

  it('follows the loader BOM boundary on separators and end markers', () => {
    const body = bodyLines(ROOT_PEM).join('\n');
    for (const file of [
      `-----BEGIN CERTIFICATE-----\n\uFEFF\uFEFF\n${body}\n-----END CERTIFICATE-----\n`,
      `-----BEGIN CERTIFICATE-----\n \uFEFF\n${body}\n-----END CERTIFICATE-----\n`,
      ROOT_PEM.replace(
        '-----END CERTIFICATE-----',
        '-----END CERTIFICATE-----\uFEFF',
      ),
    ]) {
      // The loader is the oracle, and its BOM verdict is build-specific: take
      // whatever this Node answers, and hold the module to it.
      // ローダーがオラクルであり、BOM に対する判定はビルドごとに異なる。この Node が答えたものを
      // 何であれ正解とし、モジュールをそれに合わせさせる。
      expect(extractCertificateBlocks(file)).toEqual(loaderBlocks(file));
    }
  });

  // 【補足】ラベルに `:` を含むブロック（FOO:BAR）では、テスト名どおり END ラベルが終わらないヘッダーを
  // 生み、そこで停止して後続の ROOT_PEM も読まれないこと（undefined）を検証する。
  it('stops when an END label introduces an unterminated header', () => {
    const block = '-----BEGIN FOO:BAR-----\nQUJD\n-----END FOO:BAR-----\n';
    expect(extractCertificateBlocks(`${block}${ROOT_PEM}`)).toBeUndefined();
  });

  it('takes nothing behind the block a BEGIN marker closed', () => {
    // R4-2. The half that says the loader STOPS there rather than resuming at
    // the inner marker. Oracle for `[leaf without its END line][root]`:
    // authorized=FALSE (UNABLE_TO_VERIFY_LEAF_SIGNATURE) with no warning —
    // the leaf is taken, the root behind it is not. Resuming at the marker
    // would report an anchor the workers never receive.
    // R4-2。ローダーが内側のマーカーから再開するのではなく、そこで「停止する」ことを示す側の半分。
    // `[END 行の無いリーフ][ルート]` に対するオラクル: 警告なしで authorized=FALSE
    // （UNABLE_TO_VERIFY_LEAF_SIGNATURE）— リーフは受け入れられ、その後ろのルートは受け入れられない。
    // マーカーから再開すると、ワーカーが決して受け取らない信頼の起点を報告してしまう。
    const file = `${LEAF_PEM.replace('-----END CERTIFICATE-----\n', '')}${ROOT_PEM}`;
    expect(extractCertificateBlocks(file)).toEqual([LEAF_PEM.trim()]);
    const behind = `${LEAF_PEM}${LEAF_PEM.replace('-----END CERTIFICATE-----\n', '')}${ROOT_PEM}`;
    expect(extractCertificateBlocks(behind)).toEqual([
      LEAF_PEM.trim(),
      LEAF_PEM.trim(),
    ]);
  });

  // 【補足】ブロックが 1 つも無ければ空配列ではなく undefined を返す（呼び出し側の「何も無い」判定に使う）。
  it('returns undefined for a file with no block at all', () => {
    expect(extractCertificateBlocks('')).toBeUndefined();
    expect(extractCertificateBlocks('not a certificate\n')).toBeUndefined();
  });

  it('leaves a private key out of a combined cert+key file', () => {
    // The merged bundle is written to a tmpdir NODE_EXTRA_CA_CERTS never reads
    // as a key, and a SIGKILLed daemon cannot run the `exit` cleanup — so key
    // material must never reach it.
    // 統合されたバンドルは、NODE_EXTRA_CA_CERTS が鍵として読むことのない一時ディレクトリに書き出され、
    // しかも SIGKILL されたデーモンは `exit` 時の後片付けを実行できない。だから鍵の素材は決してそこに
    // 到達してはならない（証明書だけを返す）。
    const combined = `${ROOT_PEM}-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----\n`;
    expect(extractCertificateBlocks(combined)).toEqual([ROOT_PEM.trim()]);
  });

  it('walks past a block whose BEGIN marker is indented', () => {
    // Oracle: authorized=false, with no `Ignoring extra certs` warning, and
    // `openssl storeutl -certs` reports 0 — the loader anchors its marker
    // match at column 0, so an indented BEGIN is prose it never opens a block
    // on. Counting it as an anchor reported zero trust gaps at boot while
    // every worker handshake failed UNABLE_TO_VERIFY_LEAF_SIGNATURE.
    // オラクル: `Ignoring extra certs` の警告なしで authorized=false、`openssl storeutl -certs` も 0 件と
    // 報告する — ローダーはマーカーの照合を 0 桁目に固定しているので、字下げされた BEGIN はブロックを
    // 開かない散文にすぎない。これを信頼の起点として数えると、起動時には信頼の欠落ゼロと報告されながら、
    // ワーカーのハンドシェイクはすべて UNABLE_TO_VERIFY_LEAF_SIGNATURE で失敗していた。
    for (const pad of [' ', '  ', '\t']) {
      expect(extractCertificateBlocks(`${pad}${ROOT_PEM}`)).toBeUndefined();
    }
  });

  it('keeps the prefix when a later block has an indented BEGIN marker', () => {
    // Same column-0 rule, reached through the prefix-loading path: the good
    // root still anchors, the indented block does not.
    // 先頭から読み込む経路でたどり着く、同じ 0 桁目の規則。正しいルートは依然として信頼の起点になり、
    // 字下げされたブロックはならない。
    expect(extractCertificateBlocks(`${ROOT_PEM}  ${LEAF_PEM}`)).toEqual([
      ROOT_PEM.trim(),
    ]);
  });

  it('rejects a block whose END marker is indented', () => {
    // An indented END is not an end line, so the loader reads to EOF looking
    // for one and stops on `bad end line`, the same as a block that never
    // closes.
    // 字下げされた END は END 行ではないので、ローダーはそれを探して EOF まで読み、`bad end line` で
    // 停止する。閉じられないブロックと同じ扱い。
    const indentedEnd = ROOT_PEM.replace(
      '-----END CERTIFICATE-----',
      '  -----END CERTIFICATE-----',
    );
    expect(extractCertificateBlocks(indentedEnd)).toBeUndefined();
  });

  it('stops at a NON-certificate block whose body does not decode', () => {
    // Oracle: authorized=false for `bad key block + good root` while the same
    // file without the key block is authorized=true. The loader decodes every
    // block's body whatever its label, so a corrupt key block ahead of the
    // chain takes the whole file down — skipping non-certificate blocks
    // unvalidated counted an anchor the workers never received.
    // オラクル: `壊れた鍵ブロック + 正しいルート` は authorized=false、鍵ブロックを除いた同じファイルは
    // authorized=true。ローダーはラベルに関係なくすべてのブロックの本文をデコードするので、チェーンの前にある
    // 壊れた鍵ブロックがファイル全体を道連れにする。非証明書ブロックを検証せずに読み飛ばしていたため、
    // ワーカーが受け取らない信頼の起点を数えていた。
    const file = `-----BEGIN PRIVATE KEY-----\n!!!!\n-----END PRIVATE KEY-----\n${ROOT_PEM}`;
    expect(extractCertificateBlocks(file)).toBeUndefined();
  });

  it('stops at an empty block body under any label', () => {
    // Oracle: authorized=false for both shapes — an empty body is a decode
    // failure, not an empty-but-fine block.
    // オラクル: どちらの形も authorized=false — 空の本文はデコード失敗であり、「空だが問題ないブロック」ではない。
    expect(
      extractCertificateBlocks(
        `-----BEGIN FOO-----\n-----END FOO-----\n${ROOT_PEM}`,
      ),
    ).toBeUndefined();
    expect(
      extractCertificateBlocks(
        `-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n${ROOT_PEM}`,
      ),
    ).toBeUndefined();
  });

  it('takes the certificate from a key-BEFORE-cert file', () => {
    // Oracle: authorized=true, identical to the cert-only control — `cat
    // key.pem chain.pem` is a real secret-manager export shape. The
    // skip-and-continue path was only ever pinned cert-first, where a
    // stop-at-first-non-certificate mutant still ships green.
    // オラクル: 証明書だけの対照ファイルと同じく authorized=true — `cat key.pem chain.pem` は実際の
    // シークレットマネージャーが出力する形である。「読み飛ばして続行」の経路は証明書が先の形でしか
    // 固定されておらず、「最初の非証明書で停止する」変異体でもテストが通ってしまっていた。
    const keyFirst = `-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----\n${ROOT_PEM}`;
    expect(extractCertificateBlocks(keyFirst)).toEqual([ROOT_PEM.trim()]);
  });

  it('takes a block under the legacy X509 CERTIFICATE label', () => {
    // Oracle: authorized=true. `X509 CERTIFICATE` is OpenSSL's legacy alias
    // and the loader reads a certificate from it; recognising only the modern
    // spelling returned `undefined` for the whole file, so
    // `resolveWorkerCaCertPath` took the no-operator-blocks fallback and handed
    // workers the daemon cert alone.
    // オラクル: authorized=true。`X509 CERTIFICATE` は OpenSSL の旧来の別名で、ローダーはそこから証明書を
    // 読む。現代の綴りだけを認識していたためファイル全体で `undefined` を返し、`resolveWorkerCaCertPath` が
    // 「運用者のブロックなし」のフォールバックを選んで、ワーカーにはデーモンの証明書だけを渡していた。
    // 【補足】正規化された出力は `CERTIFICATE` ラベルの ROOT_PEM になる。
    const aliased = ROOT_PEM.replace(
      /(BEGIN|END) CERTIFICATE/g,
      '$1 X509 CERTIFICATE',
    );
    expect(extractCertificateBlocks(aliased)).toEqual([ROOT_PEM.trim()]);
  });

  it('stops at a body that is alphabet-valid but does not decode', () => {
    // Oracle: authorized=false, `bad base64 decode`, for both shapes — the
    // loader takes NOTHING, including the root behind them. The alphabet test
    // this replaces passed both and read straight on, counting an anchor the
    // workers never received.
    // オラクル: どちらの形も `bad base64 decode` で authorized=false — ローダーは後ろのルートも含めて
    // 何も受け入れない。これに置き換えられた文字種テストは両方を通してしまい、そのまま読み進めて、
    // ワーカーが受け取らない信頼の起点を数えていた。
    for (const body of ['====', 'AAAAA']) {
      expect(
        extractCertificateBlocks(
          `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n${ROOT_PEM}`,
        ),
      ).toBeUndefined();
    }
  });

  it('rejects a BOM in front of an END marker', () => {
    // Oracle: authorized=false — the BOM's tolerance is positional. Stripping
    // it from every line made this an ordinary end line and returned the block
    // as an anchor, while the loader takes nothing from the file.
    // オラクル: authorized=false — BOM が許されるかは位置しだい。すべての行から BOM を除去していたため、
    // これが普通の END 行になってブロックを信頼の起点として返していたが、ローダーはこのファイルから
    // 何も受け入れない。
    expect(
      extractCertificateBlocks(
        ROOT_PEM.replace(
          '-----END CERTIFICATE-----',
          '\uFEFF-----END CERTIFICATE-----',
        ),
      ),
    ).toBeUndefined();
  });

  it('rejects a BOM inside a base64 body line', () => {
    // Oracle: authorized=false, `bad base64 decode`. A BOM is not whitespace
    // to the decoder, so a `\s`-based strip silently repaired a file the
    // loader refuses.
    // オラクル: `bad base64 decode` で authorized=false。デコーダーにとって BOM は空白ではないので、
    // `\s` に基づく除去は、ローダーが拒否するファイルを黙って修復してしまっていた。
    const lines = bodyLines(ROOT_PEM);
    const withBom = [...lines];
    withBom[0] = `${withBom[0]!.slice(0, 10)}\uFEFF${withBom[0]!.slice(10)}`;
    expect(
      extractCertificateBlocks(
        `-----BEGIN CERTIFICATE-----\n${withBom.join('\n')}\n-----END CERTIFICATE-----\n`,
      ),
    ).toBeUndefined();
  });

  it('takes a block whose header section is empty', () => {
    // Both an empty line and a BOM-only line directly after BEGIN split the
    // block there, and the rest is read as data. The BOM-only line is judged
    // by the loader, not by us: x64 takes it and arm64 refuses it, so the
    // expectation is the loader's own answer for this build.
    // BEGIN の直後にある空行と BOM だけの行は、どちらもそこでブロックを（ヘッダー部と本文に）分け、
    // 残りはデータとして読まれる。BOM だけの行の判定は自分たちではなくローダーが下す: x64 は受け入れ
    // arm64 は拒否するので、期待値はこのビルドのローダー自身の答えとする。
    for (const separator of ['', '\uFEFF']) {
      const file = `-----BEGIN CERTIFICATE-----\n${separator}\n${bodyLines(ROOT_PEM).join('\n')}\n-----END CERTIFICATE-----\n`;
      expect(extractCertificateBlocks(file)).toEqual(loaderBlocks(file));
    }
  });

  // 【補足】データ領域に 2 つ目の空行が現れたら停止し、後続の証明書も読まれないこと
  // （証明書ブロック・ヘッダー付きの鍵ブロックの両方で確認）。
  it('stops when a second blank line appears in the data region', () => {
    const lines = bodyLines(ROOT_PEM);
    for (const malformed of [
      `-----BEGIN CERTIFICATE-----\n\n\n${lines.join('\n')}\n-----END CERTIFICATE-----\n${LEAF_PEM}`,
      `-----BEGIN CERTIFICATE-----\n\n${lines.join('\n')}\n\n-----END CERTIFICATE-----\n${LEAF_PEM}`,
      `-----BEGIN PRIVATE KEY-----\nComment: key\n\nQUJD\n\n-----END PRIVATE KEY-----\n${ROOT_PEM}`,
    ]) {
      expect(extractCertificateBlocks(malformed)).toBeUndefined();
    }
  });

  it('stops at a blank line that splits a body into a header section', () => {
    // Oracle: authorized=false, `not proc type` — the loader reads everything
    // before the first blank line as RFC 1421 headers, and headers without
    // `Proc-Type` fail the whole load. A hand-edited body picks this up. The
    // trailing leaf makes the stop observable: a mutant that merely SKIPS the
    // block the way it skips a well-formed encrypted key would return it.
    // オラクル: `not proc type` で authorized=false — ローダーは最初の空行より前をすべて RFC 1421 の
    // ヘッダーとして読み、`Proc-Type` の無いヘッダーは読み込み全体を失敗させる。手で編集した本文で
    // 起こりうる。末尾のリーフが停止を観測可能にしている: 整形式の暗号化鍵と同じようにこのブロックを
    // 「読み飛ばす」だけの変異体なら、リーフを返してしまう。
    const lines = bodyLines(ROOT_PEM);
    for (const separator of ['', '\uFEFF']) {
      expect(
        extractCertificateBlocks(
          `-----BEGIN CERTIFICATE-----\n${lines[0]}\n${separator}\n${lines.slice(1).join('\n')}\n-----END CERTIFICATE-----\n${LEAF_PEM}`,
        ),
      ).toBeUndefined();
    }
  });

  it('stops at a header section that carries no Proc-Type', () => {
    // Oracle: authorized=false, `not proc type`. The trailing leaf separates
    // stopping from skipping.
    // オラクル: `not proc type` で authorized=false。末尾のリーフが「停止」と「読み飛ばし」を区別する。
    expect(
      extractCertificateBlocks(
        `-----BEGIN CERTIFICATE-----\nComment: exported by hand\n\n${bodyLines(ROOT_PEM).join('\n')}\n-----END CERTIFICATE-----\n${LEAF_PEM}`,
      ),
    ).toBeUndefined();
  });

  it('stops at a header line the block never terminates', () => {
    // Oracle: authorized=false. A header with no blank line after it leaves
    // the loader's header state unresolved and it takes nothing — not even the
    // leaf behind it.
    // オラクル: authorized=false。後ろに空行の無いヘッダーはローダーのヘッダー状態を未解決のままにし、
    // 何も受け入れられない — 後ろのリーフさえも。
    expect(
      extractCertificateBlocks(
        `-----BEGIN CERTIFICATE-----\nComment: exported by hand\n${bodyLines(ROOT_PEM).join('\n')}\n-----END CERTIFICATE-----\n${LEAF_PEM}`,
      ),
    ).toBeUndefined();
  });

  it('reads past a legacy encrypted key block to the certificates behind it', () => {
    // Oracle: authorized=true. `Proc-Type:` / `DEK-Info:` are headers the
    // loader consumes as headers — it skips the key and loads every
    // certificate after it. Folding those lines into the base64 judgment
    // aborted the scan and lost the operator's CA.
    // オラクル: authorized=true。`Proc-Type:` / `DEK-Info:` はローダーがヘッダーとして消費する行で、
    // 鍵を読み飛ばしてその後のすべての証明書を読み込む。これらの行を base64 判定に含めていたため、
    // 走査が中断して運用者の CA を失っていた。
    const encryptedKey =
      '-----BEGIN RSA PRIVATE KEY-----\n' +
      'Proc-Type: 4,ENCRYPTED\n' +
      'DEK-Info: DES-EDE3-CBC,0123456789ABCDEF\n' +
      '\n' +
      'AAAA\n' +
      '-----END RSA PRIVATE KEY-----\n';
    expect(extractCertificateBlocks(`${encryptedKey}${ROOT_PEM}`)).toEqual([
      ROOT_PEM.trim(),
    ]);
  });

  it('reads past a headed NON-certificate block to the certificates behind it', () => {
    // Oracle: authorized=true for every label below, measured through real
    // NODE_EXTRA_CA_CERTS handshakes on Node v22.23.0 / OpenSSL 3.0.13. The
    // loader inspects a header section only on a block it tries to consume,
    // and it consumes certificate labels alone — so RFC 1421's
    // `Proc-Type`-first rule binds there and NOWHERE else. Applying it to
    // every label made this module return `undefined` for an operator file the
    // workers' own loader reads, and the merge then discarded the operator CA
    // and blamed marker defects the file does not have.
    //
    // `TRUSTED CERTIFICATE` belongs in this list, not with the certificate
    // labels: the loader takes no certificate from it either.
    //
    // オラクル: 以下のすべてのラベルで authorized=true（Node v22.23.0 / OpenSSL 3.0.13 での実際の
    // NODE_EXTRA_CA_CERTS ハンドシェイクで測定）。ローダーがヘッダー部を調べるのは消費しようとする
    // ブロックだけで、消費するのは証明書ラベルのみ — だから RFC 1421 の「Proc-Type が先頭」規則が
    // 効くのはそこだけで、それ以外のどこにも効かない。これをすべてのラベルに適用していたため、ワーカー
    // 自身のローダーが読める運用者ファイルに対してこのモジュールは `undefined` を返し、統合処理が運用者の CA を
    // 捨てて、ファイルに存在しないマーカーの欠陥のせいにしていた。
    //
    // `TRUSTED CERTIFICATE` は証明書ラベルではなくこのリストに属する: ローダーはそこからも証明書を
    // 受け入れない。
    for (const label of [
      'PRIVATE KEY',
      'RSA PRIVATE KEY',
      'ENCRYPTED PRIVATE KEY',
      'TRUSTED CERTIFICATE',
      'X509 CRL',
      'CERTIFICATE REQUEST',
      'PUBLIC KEY',
    ]) {
      expect(
        extractCertificateBlocks(
          `-----BEGIN ${label}-----\nComment: exported by hand\n\nQUJD\n-----END ${label}-----\n${ROOT_PEM}`,
        ),
      ).toEqual([ROOT_PEM.trim()]);
    }
  });

  it('stops at a Proc-Type header section under a certificate label', () => {
    // Oracle: authorized=false. A `Proc-Type` header does not spare a
    // certificate block — the loader goes on to DECRYPT it and aborts the file
    // `bad decrypt` with a `DEK-Info` line and `not dek info` without one.
    // Skipping such a block the way a well-formed encrypted KEY is skipped
    // read straight past a stop; the trailing leaf makes that visible.
    // オラクル: authorized=false。`Proc-Type` ヘッダーがあっても証明書ブロックは見逃されない — ローダーは
    // それを「復号」しにいき、`DEK-Info` 行があれば `bad decrypt`、無ければ `not dek info` でファイルを
    // 中断する。整形式の暗号化「鍵」と同じようにこのブロックを読み飛ばすと、停止すべき所を素通りして
    // しまう。末尾のリーフがそれを見えるようにしている。
    for (const headers of [
      'Proc-Type: 4,ENCRYPTED\nDEK-Info: DES-EDE3-CBC,0123456789ABCDEF',
      'Proc-Type: 4,ENCRYPTED',
    ]) {
      for (const label of ['CERTIFICATE', 'X509 CERTIFICATE']) {
        expect(
          extractCertificateBlocks(
            `-----BEGIN ${label}-----\n${headers}\n\n${bodyLines(ROOT_PEM).join('\n')}\n-----END ${label}-----\n${LEAF_PEM}`,
          ),
        ).toBeUndefined();
      }
    }
  });

  it('stops at a headed block whose body below the headers cannot decode', () => {
    // Oracle: authorized=false, `bad base64 decode`. The loader decodes the
    // body BELOW a header section too, so skipping a headed block without
    // judging its base64 read past a stop and reported the trailing root as an
    // anchor the workers never got. `AAAAA` is alphabet-valid and still fails,
    // and a header section with no body at all takes nothing either.
    // オラクル: `bad base64 decode` で authorized=false。ローダーはヘッダー部の「下の」本文もデコードする
    // ので、base64 を判定せずにヘッダー付きブロックを読み飛ばすと停止すべき所を素通りし、末尾のルートを
    // ワーカーが受け取らない信頼の起点として報告していた。`AAAAA` は文字種としては正しいがやはり失敗し、
    // 本文がまったく無いヘッダー部も何も受け入れられない。
    for (const body of ['!!!!', 'AAAAA', '']) {
      expect(
        extractCertificateBlocks(
          '-----BEGIN RSA PRIVATE KEY-----\n' +
            'Proc-Type: 4,ENCRYPTED\n' +
            'DEK-Info: DES-EDE3-CBC,0123456789ABCDEF\n' +
            `\n${body === '' ? '' : `${body}\n`}` +
            `-----END RSA PRIVATE KEY-----\n${ROOT_PEM}`,
        ),
      ).toBeUndefined();
    }
  });

  it('takes a body wrapped at a non-canonical column', () => {
    // Oracle: authorized=true. The decoder judges the joined body, not each
    // line, so a 63-column rewrap (some exporters do this) still loads.
    // オラクル: authorized=true。デコーダーは各行ではなく連結した本文を判定するので、63 桁での折り返し
    // （そうするエクスポーターもある）でも読み込める。
    const encoded = bodyLines(ROOT_PEM).join('');
    const rewrapped: string[] = [];
    for (let at = 0; at < encoded.length; at += 63) {
      rewrapped.push(encoded.slice(at, at + 63));
    }
    expect(
      extractCertificateBlocks(
        `-----BEGIN CERTIFICATE-----\n${rewrapped.join('\n')}\n-----END CERTIFICATE-----\n`,
      ),
    ).toEqual([ROOT_PEM.trim()]);
  });

  it('normalizes CRLF and marker/body padding to canonical PEM', () => {
    // Oracle: authorized=true for both. The bundle this feeds is written to
    // disk, so the output has to be canonical whatever the input looked like.
    // オラクル: どちらも authorized=true。これが供給するバンドルはディスクに書き出されるので、入力が
    // どんな見た目であれ出力は正規形（LF 改行・余分な空白なし）でなければならない。
    expect(extractCertificateBlocks(ROOT_PEM.replace(/\n/g, '\r\n'))).toEqual([
      ROOT_PEM.trim(),
    ]);
    const padded = ROOT_PEM.trim()
      .split('\n')
      .map((line) => (line.startsWith('-----') ? `${line}  ` : `  ${line}`))
      .join('\n');
    expect(extractCertificateBlocks(padded)).toEqual([ROOT_PEM.trim()]);
  });

  // 【補足】ローダーがトリムする空白文字（垂直タブ \v・改ページ \f）がマーカー末尾や区切り行にあっても
  // 受け入れられ、出力からは取り除かれて正規形になること。
  it('normalizes every loader-trimmed marker and separator byte', () => {
    for (const whitespace of ['\v', '\f']) {
      for (const marker of [
        ROOT_PEM.replace(
          '-----BEGIN CERTIFICATE-----',
          `-----BEGIN CERTIFICATE-----${whitespace}`,
        ),
        ROOT_PEM.replace(
          '-----END CERTIFICATE-----',
          `-----END CERTIFICATE-----${whitespace}`,
        ),
        `-----BEGIN CERTIFICATE-----\n${whitespace}\n${bodyLines(ROOT_PEM).join('\n')}\n-----END CERTIFICATE-----\n`,
      ]) {
        expect(extractCertificateBlocks(marker)).toEqual([ROOT_PEM.trim()]);
      }
    }
  });
});

// 【補足】loadableCertificates(): 受け入れられたブロックを解析済みの X509Certificate として返す入口。
describe.skipIf(!loaderOracleAvailable)('loadableCertificates', () => {
  // 【補足】返すブロックをすべて解析し、ファイル順（リーフ→ルート）の subject になっていること。
  it('parses every block it returns', () => {
    const certs = loadableCertificates(`${LEAF_PEM}${ROOT_PEM}`);
    expect(certs?.map((cert) => cert.subject)).toEqual([
      'CN=localhost',
      'CN=Probe Root CA',
    ]);
  });

  it('returns undefined when the loader would take nothing', () => {
    expect(loadableCertificates('not a certificate\n')).toBeUndefined();
  });

  it('parses a block whose body carries extra bytes past the certificate', () => {
    // R4-2. The scan's gate reads the decoded bytes, so this function must
    // carry the certificate the scan already parsed rather than re-parsing
    // the rendered PEM — which throws `wrong tag` for exactly this shape and
    // would have turned a block the loader takes into an unhandled throw at
    // boot.
    // R4-2。走査のゲートはデコード後のバイト列を読むので、この関数は再生成した PEM を解析し直すのではなく、
    // 走査が既に解析した証明書をそのまま運ばなければならない — 再解析するとまさにこの形で `wrong tag` の
    // 例外になり、ローダーが受け入れるブロックを起動時の未処理例外に変えてしまうところだった。
    const padded = renderBlock(
      Buffer.concat([
        new X509Certificate(ROOT_PEM).raw,
        Buffer.from([0, 0, 0]),
      ]),
    );
    expect(loadableCertificates(padded)?.map((cert) => cert.subject)).toEqual([
      'CN=Probe Root CA',
    ]);
  });
});
