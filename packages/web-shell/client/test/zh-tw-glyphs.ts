/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The CLI's zh and zh-TW packs translate one key set and are hand-corrected for
// Taiwan, so a Han character the Simplified pack uses and the Traditional pack
// never uses is a Simplified-only glyph. Deriving the class from that corpus
// catches a Simplified paste anywhere; the hand-enumerated class this replaces
// missed most of them (本轮已结束, Qwen 订阅). Glyphs both scripts share
// (析/表/置/系/存) appear in the Traditional pack and drop out by construction.
//
// 日本語
// CLI の zh（簡体字中国語）と zh-TW（繁体字中国語）の言語パックは同じキー集合を翻訳しており、zh-TW は台湾向けに
// 手で校正されている。したがって「簡体字パックでは使われ、繁体字パックでは一度も使われない漢字」は簡体字専用の
// 字形とみなせる。このコーパス（文字の集合）から文字クラスを導出すれば、どこに簡体字が貼り付けられても検出できる。
// 以前の手書きで列挙した文字クラスは、その大半（本轮已结束, Qwen 订阅 など）を見逃していた。両方の字体で共通の
// 字形（析/表/置/系/存）は繁体字パックにも現れるので、作り方の性質上自動的に除外される。
// 【補足】このファイルの役割: SIMPLIFIED_ONLY_GLYPHS（簡体字専用文字の正規表現）をエクスポートする。
// Web Shell の zh-TW 翻訳に簡体字が混入していないかをチェックするテスト（client/i18n.test.ts 等）が使う。
// トップレベル await でモジュール読み込み時に CLI の言語パック（packages/cli/src/i18n/locales/*.js）を読む。

// jsdom rewrites import.meta.url to an http URL; dirname stays a real path.
// jsdom は import.meta.url を http の URL に書き換えるが、import.meta.dirname は実ファイルパスのまま残る。
// 【補足】そのため dirname を基準にリポジトリのルート（4 階層上）を求めている。
const repoRoot = resolve(import.meta.dirname, '../../../..');
// 【補足】CJK 統合漢字（拡張 A を含む）の範囲。漢字以外（記号・英字など）を除外するために使う。
const HAN = /[㐀-鿿]/;

// 【補足】指定ロケールの CLI 言語パックを動的 import し、全訳文に現れる漢字の集合を返す。
// 値は文字列または文字列配列なので flat() で平坦化してから連結している。
async function packCharacters(locale: 'zh' | 'zh-TW'): Promise<Set<string>> {
  const { default: pack } = (await import(
    pathToFileURL(`${repoRoot}/packages/cli/src/i18n/locales/${locale}.js`).href
  )) as { default: Record<string, string | string[]> };
  const text = Object.values(pack).flat().join('');
  return new Set([...text].filter((char) => HAN.test(char)));
}

// Valid Traditional glyphs the CLI pack renders with another word (克隆→複製,
// 套餐→方案, 宿主→主機, 捕獲→擷取, 逐項→詳細, 折疊→摺疊, 光標→游標, 抓取→擷取,
// 身份驗證→驗證) or drops (那裡), so the corpus difference alone would red on
// correct Web Shell copy that uses them.
//
// 日本語
// 繁体字として正しい字形だが、CLI のパックでは別の語に置き換えている（克隆→複製, 套餐→方案, 宿主→主機,
// 捕獲→擷取, 逐項→詳細, 折疊→摺疊, 光標→游標, 抓取→擷取, 身份驗證→驗證）か、使っていない（那裡）もの。
// コーパスの差分だけで判定すると、これらを使った正しい Web Shell の文言でテストが赤くなってしまうので除外する。
const TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS = new Set([
  '隆',
  '那',
  '餐',
  '宿',
  '捕',
  '逐',
  '折',
  '光',
  '抓',
  '身',
]);

const simplified = await packCharacters('zh');
const traditional = await packCharacters('zh-TW');

// 【補足】「簡体字パックにあり、繁体字パックに無く、例外リストにも無い」文字を [...] の文字クラスにした正規表現。
// 例: SIMPLIFIED_ONLY_GLYPHS.test('订阅') は true になる想定。
export const SIMPLIFIED_ONLY_GLYPHS = new RegExp(
  `[${[...simplified]
    .filter(
      (char) =>
        !traditional.has(char) &&
        !TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS.has(char),
    )
    .join('')}]`,
);
