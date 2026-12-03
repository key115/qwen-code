// 【補足】このファイルの役割: wecom-callback-crypto.ts（WeCom 自建アプリのコールバックで使う
// 署名検証・AES 復号・XML 解析）の単体テスト。
// - 公式 SDK サンプルの固定値（fixture）で「本物の WeCom と同じ計算になるか」を確認する
// - 署名・鍵・受信者 ID・暗号文・パディング・フレーム長の不正をそれぞれ確実に拒否するか確認する
// - XML パーサーが CDATA を保持し、実体参照を 1 回だけ展開し、DTD などの危険な入力を拒否するか確認する
// 本体は wecom-callback-adapter.ts の HTTP ハンドラから呼ばれるため、ここが壊れると
// 偽造リクエストを受け入れたり、正規のメッセージを捨てたりする（セキュリティ上重要）。
import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeCallbackKey,
  decryptCallback,
  parseCallbackXml,
  verifyCallbackSignature,
} from './wecom-callback-crypto.js';

// Published SDK fixture, predating redaction of the sample configuration:
// https://github.com/sbzhu/weworkapi_python/blob/27220fbe9d5251d46101e33751568eae9f413666/callback/Sample.py
//
// 日本語
// 公開されている WeCom SDK のサンプル値（サンプル設定が伏字化される前の版のもの）を使う。
// 【補足】自前で暗号化した値だけで検証すると「暗号化と復号が同じ誤りを持つ」ケースを見逃すため、
// 独立した実装（公式 Python SDK）が出力した値で互換性を確認している。
const key = decodeCallbackKey('6qkdMrq68nTKduznJYO1A37W2oEgpkMUvkttRToqhUt');
const encrypted =
  'fsi1xnbH4yQh0+PJxcOdhhK6TDXkjMyhEPA7xB2TGz6b+g7xyAbEkRxN/3cNXW9qdqjnoVzEtpbhnFyq6SVHyA==';

describe('WeCom callback protocol', () => {
  // 【補足】URL 検証（コールバック URL 登録時の echostr ハンドシェイク）相当の値で、
  // 署名が通ること（例外が出ないこと）と、復号結果が SDK サンプルの期待値になることを確認する。
  it('verifies and decrypts the independent WeCom SDK handshake fixture', () => {
    verifyCallbackSignature(
      'hJqcu3uJ9Tn2gXPmxx2w9kkCkCE2EPYo',
      '1476416373',
      '47744683',
      encrypted,
      '012bc692d0a58dd4b10f8dfe5c4ac00ae211ebeb',
    );
    expect(decryptCallback(key, 'ww1436e0e65a779aee', encrypted)).toBe(
      '1288432023552776189',
    );
  });

  // 【補足】異常系をまとめて確認する:
  //   1. token が違えば署名不一致
  //   2. 署名が 16 進 40 桁でなければ（timingSafeEqual に渡す前に）拒否
  //   3. EncodingAESKey の形式不正
  //   4. 受信者 corpId が違う（他社宛てメッセージ）
  //   5. Base64 として正規でない暗号文
  it('rejects invalid signature, key, receiver and ciphertext', () => {
    expect(() =>
      verifyCallbackSignature(
        'wrong',
        '1476416373',
        '47744683',
        encrypted,
        '012bc692d0a58dd4b10f8dfe5c4ac00ae211ebeb',
      ),
    ).toThrow('signature');
    expect(() => verifyCallbackSignature('', '', '', '', 'not-hex')).toThrow(
      'signature',
    );
    expect(() => decodeCallbackKey('bad')).toThrow('AES key');
    expect(() => decryptCallback(key, 'another-corp', encrypted)).toThrow(
      'receiver',
    );
    expect(() => decryptCallback(key, '', 'junk')).toThrow('ciphertext');
  });

  // 【補足】WeCom のパディングは 1〜32 バイト。範囲外（0 と 33）のパディング値で埋めた平文を
  // 自動パディング無しで暗号化し、復号側が範囲チェックで拒否することを確かめる。
  // it.each は配列の各値でテストを 1 本ずつ生成する（JUnit の @ParameterizedTest に近い）。
  it.each([0, 33])('rejects invalid padding length %s', (padding) => {
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.alloc(32, padding)),
      cipher.final(),
    ]).toString('base64');
    expect(() => decryptCallback(key, '', ciphertext)).toThrow('padding');
  });

  // 【補足】2 つのケースを順に作る:
  //   1. 末尾 1 バイトが 2（= パディング 2 バイト）なのに、その前のバイトが 2 でない → padding エラー
  //   2. 末尾 12 バイトを 12 で埋めて正しいパディングにし、本文長フィールド（オフセット 16 の
  //      4 バイト）に 0xffffffff を入れる → 実際の長さと合わないので receiver（フレーム）エラー。
  //      巨大な長さを信用して範囲外を読まないことの確認。
  it('rejects inconsistent padding bytes and oversized framing', () => {
    const encrypt = (data: Buffer) => {
      const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
      cipher.setAutoPadding(false);
      return Buffer.concat([cipher.update(data), cipher.final()]).toString(
        'base64',
      );
    };
    const padded = Buffer.alloc(32);
    padded[31] = 2;
    expect(() => decryptCallback(key, '', encrypt(padded))).toThrow('padding');
    padded.fill(12, 20);
    padded.writeUInt32BE(0xffffffff, 16);
    expect(() => decryptCallback(key, '', encrypt(padded))).toThrow('receiver');
  });

  // 【補足】CDATA 内の前後空白や `<world>` はそのまま残り、CDATA 外の `&amp;&lt;` は 1 回だけ
  // `&<` に展開されることを確認する（二重デコードすると利用者の本文が書き換わってしまう）。
  it('preserves CDATA and decodes entities exactly once', () => {
    expect(
      parseCallbackXml(
        '<xml><Content><![CDATA[  hello <world> ]]>&amp;&lt;</Content><MsgId>123</MsgId></xml>',
      ),
    ).toEqual({ Content: '  hello <world> &<', MsgId: '123' });
  });

  // 【補足】拒否すべき XML の例: DTD 付き（XXE/実体展開攻撃）、同名フィールドの重複、
  // 3 階層目の入れ子、ルートが <xml> でない、閉じタグ不整合、ルートが複数。
  // どれも「解釈が曖昧になる or 攻撃に使える」入力なので例外にする。
  it.each([
    '<!DOCTYPE xml [<!ENTITY x "bad">]><xml><Content>&x;</Content></xml>',
    '<xml><MsgId>1</MsgId><MsgId>2</MsgId></xml>',
    '<xml><Content><nested/></Content></xml>',
    '<other/>',
    '<xml><Content></xml>',
    '<xml/><xml/>',
  ])('rejects ambiguous or unsafe XML: %s', (xml) => {
    expect(() => parseCallbackXml(xml)).toThrow();
  });
});
