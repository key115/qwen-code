import { describe, it, expect } from 'vitest';
import { createDecipheriv, createCipheriv } from 'node:crypto';
import { encryptAesEcb, computeMd5, parseAesKey } from './media.js';

/**
 * Test the AES key parsing and decryption logic used in media.ts.
 * decryptAesEcb remains private, so keep only that helper here.
 *
 * 日本語
 * media.ts で使っている AES 鍵の解析と復号ロジックをテストする。
 * decryptAesEcb は media.ts 内で非公開（export されていない）なので、同等のヘルパーだけをここに置く。
 */

// 【補足】このファイルの役割: WeChat CDN 上のメディア（画像/ファイル）の暗号化・復号まわりを検証する。
// WeChat の CDN メディアは AES-128-ECB で暗号化されており、鍵（aes_key）は base64 で渡される。
// - parseAesKey(): 受信メッセージの aes_key を 16 バイトの鍵に変換（monitor/WeixinAdapter のダウンロード処理で使用）
// - encryptAesEcb()/computeMd5(): send.ts のメディア送信（アップロード前の暗号化とチェックサム計算）で使用
// 下の decryptAesEcb は media.ts の非公開関数と同じ実装の複製で、暗号化結果の往復（round-trip）確認に使う。

function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

describe('Weixin media crypto', () => {
  // 【補足】aes_key には 2 つの形式がある:
  // (a) 16 バイトの生の鍵を base64 化したもの
  // (b) 32 文字の 16 進文字列（hex）を ASCII のまま base64 化したもの（hex として解釈すると 16 バイト）
  // どちらも 16 バイト鍵に正しく変換でき、それ以外は "Invalid aes_key" で失敗することを検証する。
  describe('parseAesKey', () => {
    it('accepts 16-byte raw key encoded in base64', () => {
      const raw = Buffer.alloc(16, 0xab);
      const b64 = raw.toString('base64');
      const result = parseAesKey(b64);
      expect(result).toEqual(raw);
      expect(result.length).toBe(16);
    });

    it('accepts 32-char hex string encoded in base64', () => {
      // 32 hex chars → 16 bytes when parsed as hex
      // 16 進 32 文字 → hex として解釈すると 16 バイトになる
      const hexStr = 'aabbccdd11223344aabbccdd11223344';
      const b64 = Buffer.from(hexStr, 'ascii').toString('base64');
      const result = parseAesKey(b64);
      expect(result.length).toBe(16);
      expect(result.toString('hex')).toBe(hexStr);
    });

    it('throws for invalid key length', () => {
      const bad = Buffer.alloc(20, 0x00).toString('base64');
      expect(() => parseAesKey(bad)).toThrow('Invalid aes_key');
    });

    it('throws for 32-byte non-hex content', () => {
      // 32 bytes but not valid hex characters
      // 長さは 32 バイトだが 16 進文字ではない（hex として解釈できないので拒否されるべき）
      const nonHex = Buffer.from('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'ascii');
      const b64 = nonHex.toString('base64');
      expect(() => parseAesKey(b64)).toThrow('Invalid aes_key');
    });
  });

  // 【補足】Node.js 標準の createCipheriv で暗号化したデータを decryptAesEcb で元に戻せるか（往復一致）を確認する。
  describe('decryptAesEcb', () => {
    it('encrypts then decrypts round-trip', () => {
      const key = Buffer.alloc(16, 0x42);
      const plaintext = Buffer.from('Hello, WeChat media decryption!');

      // Encrypt
      // 暗号化する
      const cipher = createCipheriv('aes-128-ecb', key, null);
      const ciphertext = Buffer.concat([
        cipher.update(plaintext),
        cipher.final(),
      ]);

      // Decrypt
      // 復号する
      const decrypted = decryptAesEcb(ciphertext, key);
      expect(decrypted.toString()).toBe(plaintext.toString());
    });

    it('handles empty plaintext', () => {
      const key = Buffer.alloc(16, 0x01);
      const cipher = createCipheriv('aes-128-ecb', key, null);
      const ciphertext = Buffer.concat([
        cipher.update(Buffer.alloc(0)),
        cipher.final(),
      ]);
      const decrypted = decryptAesEcb(ciphertext, key);
      expect(decrypted.length).toBe(0);
    });
  });
});

// 【補足】送信用の encryptAesEcb を検証する。ECB モードは IV（初期化ベクトル）を使わないため、
// 同じ鍵・同じ平文なら常に同じ暗号文になる（決定的）。また標準の復号で元に戻せることも確認する。
describe('encryptAesEcb', () => {
  it('encrypts data deterministically', () => {
    const key = Buffer.alloc(16, 0xab);
    const plaintext = Buffer.from('test data for encryption');
    const ciphertext1 = encryptAesEcb(plaintext, key);
    const ciphertext2 = encryptAesEcb(plaintext, key);
    expect(ciphertext1).toEqual(ciphertext2);
  });

  it('encrypts then decrypts round-trip', () => {
    const key = Buffer.alloc(16, 0x42);
    const plaintext = Buffer.from('Hello, WeChat media upload!');

    const ciphertext = encryptAesEcb(plaintext, key);
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    expect(decrypted.toString()).toBe(plaintext.toString());
  });

  it('handles empty plaintext', () => {
    const key = Buffer.alloc(16, 0x01);
    const ciphertext = encryptAesEcb(Buffer.alloc(0), key);
    // ECB with empty input produces empty output (no padding block needed
    // when input is exactly 0 bytes — behavior varies by implementation)
    // At minimum the result should be decryptable
    //
    // 日本語
    // ECB で空入力を暗号化すると空出力になる（入力がちょうど 0 バイトのときはパディングブロックが不要
    // —— 挙動は実装によって異なる）。
    // 少なくとも、結果が復号できることは保証されるべき。
    // 【補足】Node.js（OpenSSL）の既定は PKCS#7 パディングなので、実際には空入力でも 16 バイトの
    // パディングブロックが出力される。上の英語コメントの「空出力」は一般論で、ここでは復号結果が 0 バイトになることだけを検証している。
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    expect(decrypted.length).toBe(0);
  });
});

// 【補足】アップロード時に送る MD5 チェックサム（16 進文字列）が、既知の値（"hello world" と空データ）と一致するか確認する。
describe('computeMd5', () => {
  it('computes expected MD5', () => {
    const data = Buffer.from('hello world');
    expect(computeMd5(data)).toBe('5eb63bbbe01eeed093cb22bb8f5acdc3');
  });

  it('computes MD5 of empty buffer', () => {
    expect(computeMd5(Buffer.alloc(0))).toBe(
      'd41d8cd98f00b204e9800998ecf8427e',
    );
  });
});
