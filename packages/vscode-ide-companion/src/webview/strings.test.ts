/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createChromeStrings, readLanguage } from './strings.js';

// 【補足】このファイルの役割: VS Code 拡張の Webview で使う UI 文言テーブル（strings.ts）のテストです。
// - readLanguage(): Webview の <html lang> やブラウザ言語から 'en' / 'zh-CN' / 'zh-TW' のどれを使うか決める関数。
// - createChromeStrings(lang): 言語ごとの文言を「キー → 文字列」で引く関数を返すファクトリ。
// 検証内容は (1) 言語判定、(2) 特定の文言が意図どおりの内容を持つこと、
// (3) 繁体字（zh-TW）テーブルに簡体字専用の漢字が混ざっていないこと、の 3 種類です。
// `@vitest-environment jsdom` 指定により、テストはブラウザの DOM（document 等）を模した環境で動きます。

// Same oracle as web-shell's client/test/zh-tw-glyphs.ts, which this package
// cannot import: the CLI's hand-corrected packs translate one key set, so a Han
// glyph the Simplified pack uses and the Traditional pack never uses is
// Simplified-only. Valid Traditional glyphs the CLI zh-TW pack renders with a
// different word (套餐→方案, 光標→游標, 抓取→擷取, 身份驗證→驗證) are excluded.
//
// 日本語
// web-shell の client/test/zh-tw-glyphs.ts と同じ判定基準（oracle）だが、このパッケージからは
// import できないため複製している。CLI の言語パック（人手で修正済み）は簡体字版と繁体字版が
// 同じキー集合を訳しているので、「簡体字パックでは使われ、繁体字パックでは一度も使われない漢字」は
// 簡体字専用の字とみなせる。ただし繁体字としても正しいが、CLI の zh-TW パックでは別の語に
// 置き換えているために出てこない字（套餐→方案, 光標→游標, 抓取→擷取, 身份驗證→驗證）は除外する。
// 【補足】HAN は CJK 統合漢字（拡張 A 〜 基本ブロック）の範囲にマッチする正規表現で、漢字だけを抜き出すのに使う。
const HAN = /[㐀-鿿]/;
const TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS = new Set(['餐', '光', '抓', '身']);

// 【補足】CLI パッケージの言語パック（packages/cli/src/i18n/locales/<locale>.js）を動的 import し、
// その全訳文に含まれる漢字の集合（Set）を返す。値が string[] のエントリもあるため flat() で平坦化している。
// pathToFileURL を使うのは、ESM の動的 import() がファイルパスではなく URL を要求するため（Windows 対策も兼ねる）。
async function packCharacters(locale: 'zh' | 'zh-TW'): Promise<Set<string>> {
  const file = resolve(
    import.meta.dirname,
    `../../../cli/src/i18n/locales/${locale}.js`,
  );
  const { default: pack } = (await import(pathToFileURL(file).href)) as {
    default: Record<string, string | string[]>;
  };
  const text = Object.values(pack).flat().join('');
  return new Set([...text].filter((char) => HAN.test(char)));
}

// 【補足】readLanguage() の言語判定テスト。document.documentElement.lang（<html lang="...">）を書き換えて
// 判定結果を確認する。afterEach で lang を空に戻し、テスト間で状態が漏れないようにしている。
describe('readLanguage', () => {
  afterEach(() => {
    document.documentElement.lang = '';
  });

  it('resolves zh-CN from the webview language', () => {
    document.documentElement.lang = 'zh-cn';
    expect(readLanguage()).toBe('zh-CN');
  });

  // 【補足】小文字の 'zh-cn' でも 'zh-CN' と判定される（内部で toLowerCase してから比較するため）。
  // 次のテストは、zh-TW を簡体字扱いせず、繁体字テーブル（新建會話）と簡体字テーブル（新建会话）を
  // 取り違えないことを確認する。'zh' で前方一致させるだけだと zh-TW も簡体字になってしまう不具合を防ぐ。
  it('keeps Traditional Chinese out of the Simplified catalog', () => {
    document.documentElement.lang = 'zh-TW';
    expect(readLanguage()).toBe('zh-TW');
    expect(createChromeStrings('zh-TW')('header.newSession')).toBe('新建會話');
    expect(createChromeStrings('zh-CN')('header.newSession')).toBe('新建会话');
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // 台湾・繁体字表記・香港・マカオの各言語タグがすべて繁体字テーブルに解決されることを確認する。
  it.each(['zh-TW', 'zh-tw', 'zh-Hant', 'zh-HK', 'zh-MO'])(
    'resolves %s to the Traditional catalog',
    (lang) => {
      document.documentElement.lang = lang;
      expect(readLanguage()).toBe('zh-TW');
      expect(createChromeStrings(readLanguage())('header.newSession')).toBe(
        '新建會話',
      );
    },
  );

  // 【補足】lang が空なら navigator.language（jsdom の既定は 'en-US'）にフォールバックし、'en' になる。
  it('falls back to the navigator language when lang is unset', () => {
    document.documentElement.lang = '';
    expect(readLanguage()).toBe('en');
  });
});

describe('boot.preAuthHostGate', () => {
  // The 403 fires exactly when the client-side forwarded port differs from
  // the daemon's bound port, so its arrival proves the forward destination
  // is already right. The copy must aim at the client-side port — wording
  // that only re-points the forward destination leads nowhere.
  //
  // 日本語
  // 403 エラーが返るのは「クライアント側で転送しているポート番号」と「デーモンが待ち受けている
  // ポート番号」が異なるときに限られる。つまり 403 が届いた時点で、転送先自体は正しいと分かる。
  // そのため案内文はクライアント側のポートを直すよう指示しなければならず、転送先の向け直しだけを
  // 促す文言ではユーザーが解決できない。
  // 【補足】そこで全言語の文言に、例として「4170:localhost:4170」（SSH ポートフォワードの指定例）と、
  // 「同じポート番号にする」趣旨（英語: same port number、中国語: 一致）が含まれることを検証している。
  it('names the client-side port lever in every catalog', () => {
    const en = createChromeStrings('en')('boot.preAuthHostGate');
    const zh = createChromeStrings('zh-CN')('boot.preAuthHostGate');
    const tw = createChromeStrings('zh-TW')('boot.preAuthHostGate');
    expect(en).toMatch(/4170:localhost:4170/);
    expect(zh).toMatch(/4170:localhost:4170/);
    expect(tw).toMatch(/4170:localhost:4170/);
    expect(en).toMatch(/same port number|same port the daemon listens on/i);
    expect(zh).toMatch(/一致/);
    expect(tw).toMatch(/一致/);
  });
});

// 【補足】過去のプロンプトを編集しようとした際、チェックポイントに「プロンプトの識別子（identity）」が
// 無くて編集できない場合の文言テスト。英語・簡体字の両方で、識別子が無いことが原因だと分かる文言
// （'no prompt identity' / '身份'）になっていることを確認し、他の失敗理由と区別できるようにしている。
describe('composer.editIdentityUnavailable', () => {
  it('distinguishes missing checkpoint identities in both locales', () => {
    expect(
      createChromeStrings('en')('composer.editIdentityUnavailable'),
    ).toContain('no prompt identity');
    expect(
      createChromeStrings('zh-CN')('composer.editIdentityUnavailable'),
    ).toContain('身份');
  });
});

// 【補足】繁体字テーブル（strings.ts 内の ZH_TW）に簡体字専用の漢字が紛れ込んでいないかを検査する。
// 手順:
// 1. CLI の簡体字パック・繁体字パックそれぞれから漢字集合を作る。
// 2. 「簡体字にあり繁体字に無い（かつ除外リストに無い）字」だけを集めた文字クラス正規表現 [...] を作る。
// 3. strings.ts のソースを文字列として読み込み、`const ZH_TW: ...` から次の `\n};` までを切り出す。
// 4. その範囲がこの正規表現に一致しない（＝簡体字専用字を含まない）ことを確認する。
// 翻訳時に簡体字を繁体字へ変換し忘れるミスを自動検出するのが目的。
describe('Traditional chrome table', () => {
  it('carries no Simplified-only glyph', async () => {
    const simplified = await packCharacters('zh');
    const traditional = await packCharacters('zh-TW');
    const glyphs = new RegExp(
      `[${[...simplified]
        .filter(
          (char) =>
            !traditional.has(char) &&
            !TRADITIONAL_GLYPHS_THE_CLI_PACK_OMITS.has(char),
        )
        .join('')}]`,
    );
    const source = readFileSync(
      resolve(import.meta.dirname, 'strings.ts'),
      'utf8',
    );
    const start = source.indexOf(
      'const ZH_TW: Record<ChromeStringKey, string>',
    );
    expect(start).toBeGreaterThan(-1);
    const table = source.slice(start, source.indexOf('\n};', start));
    expect(table).not.toMatch(glyphs);
  });
});
