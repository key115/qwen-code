/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-broker-url.ts の
// resolveManagedRuntimeBrokerBaseUrl()（Managed Runtime ブローカーのベース URL を
// 厳格に検証・正規化する関数）のテスト。
// - 前半: managed-runtime-broker-url.fixtures.json の共通ケース表を 1 行ずつ流し、
//   「受理/拒否」と、受理時の hostname・port を検証する（テーブル駆動テスト）。
//   同じ JSON は Java 側（制御プレーンの HarnessBrokerUrlTest）も読むので、
//   TS と Java で URL の判定がずれないことを保証する役割を持つ。
// - 後半: JSON に入れられない非 ASCII ホスト（U-label）の拒否を直接検証する。
// ベース URL は managed-runtime-broker-client.ts などで使われ、宛先のすり替え防止に関わる。

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';

// 【補足】Verdict は文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// accepted=受理、invalid=不正な URL、not-origin=HTTP(S) の origin ではない、
// plain-outside-loopback=ループバック以外で平文 HTTP を使っている、の 4 種類。
type Verdict = 'accepted' | 'invalid' | 'not-origin' | 'plain-outside-loopback';
// 【補足】フィクスチャ JSON の 1 ケース分の形。hostname/port は受理時の期待値。
interface Fixture {
  url: string;
  // The verdict where the URL parser keeps the host.
  // URL パーサーがホストを受け入れた場合の判定結果。
  verdict: Verdict;
  // The host of a URL with an xn-- label. Node's URL parsers disagree on
  // some of them: ada 2.9 (Node 22) keeps xn--localhost- and refuses xn--a,
  // ada 3 (Node 24.0 to 24.19, and 25) refuses both, and ada 4 (Node 24.20
  // and later, and 26) keeps both. A parser that refuses the host makes the
  // URL invalid before the Harness's own rules apply.
  //
  // 日本語
  // xn--（Punycode）ラベルを含む URL のホスト部分。Node 内蔵の URL パーサー（ada）は
  // バージョンによって判定が分かれる: ada 2.9（Node 22）は xn--localhost- を受け入れ xn--a を拒否、
  // ada 3（Node 24.0〜24.19 と 25）は両方拒否、ada 4（Node 24.20 以降と 26）は両方受け入れる。
  // パーサーがホストを拒否した場合、Harness 独自のルールが適用される前に URL は invalid になる。
  idnaHost?: string;
  hostname?: string;
  port?: number;
}
// The control plane's preflight (HarnessBrokerUrlTest) reads the same cases,
// so the two readers of the Harness Broker URL cannot drift apart.
//
// 日本語
// 制御プレーン側の事前チェック（Java の HarnessBrokerUrlTest）も同じケース表を読むため、
// Harness ブローカー URL を解釈する 2 つの実装（TS と Java）の挙動がずれない。
// 【補足】new URL('./x.json', import.meta.url) は「このテストファイルと同じディレクトリの x.json」
// を指す ESM の定石（CommonJS の __dirname の代わり）。
const { cases } = JSON.parse(
  readFileSync(
    new URL('./managed-runtime-broker-url.fixtures.json', import.meta.url),
    'utf8',
  ),
) as { cases: Fixture[] };

// 【補足】拒否理由ごとに投げられるべきエラーメッセージ。
// Exclude<Verdict, 'accepted'> は「Verdict から 'accepted' を除いた型」（TS のユーティリティ型）で、
// Record<K, string> により 3 種類すべての拒否理由に対応表があることをコンパイル時に保証する。
const REFUSALS: Record<Exclude<Verdict, 'accepted'>, string> = {
  invalid: 'Managed Runtime Broker URL is invalid.',
  'not-origin': 'Managed Runtime Broker URL must be an HTTP(S) origin.',
  'plain-outside-loopback':
    'Managed Runtime Broker URL must use HTTPS outside the loopback interface.',
};

// Asks the running parser about the host itself, not the Node version.
// Node のバージョン番号で分岐するのではなく、実行中のパーサー自身にそのホストを解釈できるか尋ねる。
// 【補足】xn-- ホストを今の Node の URL パーサーが拒否するなら、期待値を invalid に差し替える。
// これにより Node 22/24/26 のどれで実行してもテストが正しい期待値で動く。
const readings = cases.map((fixture) => ({
  ...fixture,
  expected:
    fixture.idnaHost !== undefined &&
    !URL.canParse(`http://${fixture.idnaHost}/`)
      ? 'invalid'
      : fixture.verdict,
}));

// 【補足】it.each は配列の各要素でテストを 1 件ずつ生成する（JUnit の @ParameterizedTest に相当）。
// テスト名の $url / $expected は各要素のプロパティで置き換えられる。
describe('resolveManagedRuntimeBrokerBaseUrl', () => {
  it.each(readings)(
    'reads $url as $expected',
    ({ url, verdict, idnaHost, expected, hostname, port }) => {
      // The fixture holds this reader's verdicts only; an unknown one would
      // leave toThrow() checking just that something threw.
      //
      // 日本語
      // フィクスチャにはこの実装（TS 側）が使う判定だけが入っているはず。未知の判定値が紛れ込むと、
      // REFUSALS[expected] が undefined になり、toThrow() が「何か例外が出た」ことしか確認しなくなる。
      expect(['accepted', ...Object.keys(REFUSALS)]).toContain(verdict);
      // Every xn-- host is named, so no case rests on one parser's IDNA.
      // xn-- を含むケースはすべて idnaHost を明記させ、特定パーサーの IDNA 処理に依存するケースを残さない。
      // 【補足】URL からホスト部分を素朴に切り出し、idnaHost と一致するかを確認している。
      if (/xn--/i.test(url)) {
        expect(url.toLowerCase().split('/')[2]?.split(':')[0]).toBe(idnaHost);
      } else {
        expect(idnaHost).toBeUndefined();
      }
      if (expected !== 'accepted') {
        expect(() => resolveManagedRuntimeBrokerBaseUrl(url)).toThrow(
          REFUSALS[expected],
        );
        return;
      }
      // 【補足】受理ケース: 正規化後の hostname とポートを比較する。URL.port は既定ポート
      // （http=80, https=443）のとき空文字になるため、Number('') || defaultPort で補っている。
      const resolved = resolveManagedRuntimeBrokerBaseUrl(url);
      const defaultPort = resolved.protocol === 'https:' ? 443 : 80;
      expect({
        hostname: resolved.hostname,
        port: Number(resolved.port) || defaultPort,
      }).toEqual({ hostname, port });
    },
  );
});

// Non-ASCII hosts cannot be fixture rows: the Java reader returns UNCLASSIFIED
// for them and declaredApproximation only excuses that against an accepted
// verdict. Pin the U-label refusal here instead.
//
// 日本語
// 非 ASCII のホストはフィクスチャ表の行にできない: Java 側の判定器はそれらに UNCLASSIFIED を返し、
// declaredApproximation（既知の近似として許容する仕組み）は accepted 判定に対してしかその差を許さないため。
// そこで U-label（例: 例子.example のような Unicode 表記のドメイン）を拒否することはここで直接固定する。
// 【補足】Unicode ホストは URL パーサーで xn-- 形式に書き換えられ「表記が正準形でない」ため、
// invalid として拒否されることを確認している。見た目の似た文字によるホスト偽装の防止にもつながる。
describe('canonical host spelling (direct cases)', () => {
  it.each([
    'https://例子.example:8443',
    'https://exämple.example:8443',
    // An unrelated punycode label must not smuggle a U-label elsewhere through.
    // 無関係な Punycode ラベル（xn--foo）があっても、別のラベルにある U-label をすり抜けさせてはならない。
    'https://exämple.xn--foo:8443',
  ])('refuses non-canonical U-label host %s', (url) => {
    expect(() => resolveManagedRuntimeBrokerBaseUrl(url)).toThrow(
      'Managed Runtime Broker URL is invalid.',
    );
  });
});
