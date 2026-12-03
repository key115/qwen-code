/**
 * CDN download with AES-128-ECB decryption.
 * Ported from cc-weixin/plugins/weixin/src/media.ts (download path only).
 *
 * 日本語
 * AES-128-ECB 復号付きの CDN ダウンロード。
 * cc-weixin/plugins/weixin/src/media.ts から移植（ダウンロード経路のみ）。
 */

// 【補足】このファイルの役割: WeChat のメディア（画像・ファイル）は CDN 上に AES-128-ECB で暗号化されて置かれる。
// - 受信側: WeixinAdapter.ts の handleInboundWithMedia() が downloadAndDecrypt() で取得・復号する
// - 送信側: send.ts の sendImage() が encryptAesEcb() と computeMd5() を使ってアップロード用データを作る
// ECB モードはブロック単位で独立に暗号化する方式で、一般には推奨されないが、WeChat の CDN プロトコルが
// これを要求しているので合わせている。パディングは Node の既定（PKCS#7）。

import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';

function buildCdnDownloadUrl(encryptedQueryParam: string): string {
  return `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Parse aes_key from CDNMedia into a raw 16-byte Buffer.
 * Two encodings exist:
 *   - base64(raw 16 bytes)
 *   - base64(hex string of 16 bytes)
 *
 * 日本語
 * CDNMedia の aes_key を 16 バイトの生の Buffer に変換する。
 * エンコード方式は 2 種類ある:
 *   - base64(生の 16 バイト)
 *   - base64(16 バイトを 16 進文字列にしたもの) … デコード後 32 文字の 16 進文字列になる
 * 【補足】どちらにも当てはまらなければ例外を投げる（呼び出し元で「ダウンロード失敗」として扱われる）。
 * send.ts の sendImage() は後者の形式（base64(16 進文字列)）で鍵を送っている。
 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, 'base64');
  if (decoded.length === 16) {
    return decoded;
  }
  if (
    decoded.length === 32 &&
    /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))
  ) {
    return Buffer.from(decoded.toString('ascii'), 'hex');
  }
  throw new Error(
    `Invalid aes_key: expected 16 raw bytes or 32 hex chars, got ${decoded.length} bytes`,
  );
}

/** Download encrypted media from CDN and decrypt it. （暗号化されたメディアを CDN からダウンロードして復号する） */
// 【補足】40 秒でタイムアウトする（AbortController + setTimeout）。finally で必ずタイマーを解除し、
// 成功・失敗どちらでもタイマーがプロセスを生かし続けないようにしている。
export async function downloadAndDecrypt(
  encryptQueryParam: string,
  aesKey: string,
): Promise<Buffer> {
  const url = buildCdnDownloadUrl(encryptQueryParam);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 40000);

  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`CDN download failed: HTTP ${resp.status}`);
    }

    const ciphertext = Buffer.from(await resp.arrayBuffer());
    const keyBuf = parseAesKey(aesKey);
    return decryptAesEcb(ciphertext, keyBuf);
  } finally {
    clearTimeout(timeout);
  }
}

/** AES-128-ECB encryption for CDN upload. （CDN アップロード用の AES-128-ECB 暗号化） */
// 【推測】戻り値の型 Buffer<ArrayBuffer> は、fetch の body に渡せる（SharedArrayBuffer ではない）ことを
// 型で保証するための指定（api.ts の uploadToCdn() の引数型と一致させている）。
export function encryptAesEcb(
  plaintext: Buffer,
  key: Buffer,
): Buffer<ArrayBuffer> {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** Compute MD5 hash of a buffer, returning hex string. （バッファの MD5 ハッシュを計算し、16 進文字列で返す） */
// 【補足】セキュリティ目的ではなく、getuploadurl に渡す元ファイルの整合性チェック値（rawfilemd5）として使う。
export function computeMd5(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}
