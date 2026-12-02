// 【補足】このファイルの役割: WeCom 自建アプリの HTTP コールバック（wecom-callback チャネル）で
// 受け取る暗号化メッセージの検証・復号と XML 解析を行う純粋関数群。
// WeCom の「メッセージ暗号化仕様」に沿って次を実装している:
// - verifyCallbackSignature(): msg_signature = SHA1(sort(token, timestamp, nonce, encrypt) を連結) の照合
// - decodeCallbackKey(): EncodingAESKey（43 文字 Base64）→ 32 バイトの AES 鍵
// - decryptCallback(): AES-256-CBC 復号と、平文フレーム（乱数16B + 長さ4B + 本文 + 受信者 corpId）の分解
// - parseCallbackXml(): <xml><Field>値</Field>...</xml> 形式の 1 階層 XML をオブジェクトに変換
// 主な呼び出し元は wecom-callback-adapter.ts（HTTP リクエスト処理と parseCallbackConfig()）。
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { SaxesParser } from 'saxes';

// 【補足】コールバックの XML を { フィールド名: 文字列 } に変換する。
// SAX（逐次）パーサー saxes を使い、次のような防御的な制限を課す:
// - DOCTYPE（DTD）は拒否（XXE（XML 外部実体）攻撃や実体展開による DoS を防ぐため）
// - ルートは <xml> のみ、深さは 2 階層まで、属性は不可、同名フィールドの重複は不可
// - フィールド外の非空白テキストは不正とみなす
// テキストと CDATA はどちらも値として連結する（WeCom は値を <![CDATA[...]]> で包むことが多い）。
// 【補足】Object.create(null) はプロトタイプを持たない空オブジェクトを作る。'__proto__' などの
// フィールド名が来てもプロトタイプ汚染（prototype pollution）が起きないようにするため。
export function parseCallbackXml(xml: string): Record<string, string> {
  const fields: Record<string, string> = Object.create(null);
  const parser = new SaxesParser();
  let depth = 0;
  let field = '';
  parser.on('doctype', () => {
    throw new Error('DTD is not supported');
  });
  parser.on('opentag', (tag) => {
    depth++;
    if (
      depth > 2 ||
      (depth === 1 && tag.name !== 'xml') ||
      Object.keys(tag.attributes).length > 0
    ) {
      throw new Error('Invalid callback XML structure');
    }
    if (depth === 2) {
      field = tag.name;
      if (Object.hasOwn(fields, field)) throw new Error('Duplicate XML field');
      fields[field] = '';
    }
  });
  const append = (value: string) => {
    if (depth === 2) fields[field] += value;
    else if (value.trim()) throw new Error('Invalid callback XML text');
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    depth--;
  });
  parser.write(xml).close();
  return fields;
}

// 【補足】EncodingAESKey（43 文字の Base64、末尾の '=' を省いた形）を検証し、'=' を補って
// デコードした 32 バイト（AES-256）の鍵を返す。形式が違えば例外。
export function decodeCallbackKey(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}$/.test(value)) {
    throw new Error('encodingAESKey must be a 43-character Base64 AES key');
  }
  const key = Buffer.from(value + '=', 'base64');
  if (key.length !== 32) {
    throw new Error('Invalid encodingAESKey');
  }
  return key;
}

// 【補足】署名検証。token・timestamp・nonce・暗号文の 4 つを辞書順に並べて連結した文字列の
// SHA1 が、クエリの msg_signature（16 進 40 文字）と一致するか確認する。不一致なら例外。
// timingSafeEqual は比較時間が一致位置に依存しない比較で、タイミング攻撃による署名推測を防ぐ。
// 先に正規表現で 40 桁の 16 進であることを確かめるのは、長さが違うと timingSafeEqual 自体が
// 例外を投げるため。
export function verifyCallbackSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  signature: string,
): void {
  const expected = createHash('sha1')
    .update([token, timestamp, nonce, encrypted].sort().join(''))
    .digest();
  if (
    !/^[a-fA-F0-9]{40}$/.test(signature) ||
    !timingSafeEqual(expected, Buffer.from(signature, 'hex'))
  ) {
    throw new Error('Invalid callback signature');
  }
}

// 【補足】暗号文（Base64）を復号し、メッセージ本文（通常は XML 文字列）を返す。手順:
//   1. Base64 の正規形であること・16 バイト（AES ブロック）の倍数であることを確認
//   2. AES-256-CBC で復号（IV は鍵の先頭 16 バイト。WeCom の仕様）。自動パディング除去は無効化
//   3. WeCom 独自の PKCS#7 パディング（ブロック長 32、1〜32 バイト）を自前で検証して除去
//   4. 平文 = 乱数 16 バイト + 本文長 4 バイト（ビッグエンディアン）+ 本文 + 受信者 ID の形を検証し、
//      末尾の受信者 ID が自社の corpId と一致することを確認（他社宛てメッセージの混入を防ぐ）
//   5. 本文を UTF-8 として厳密にデコード（fatal: true で不正なバイト列は例外）
export function decryptCallback(
  key: Buffer,
  corpId: string,
  encrypted: string,
): string {
  const ciphertext = Buffer.from(encrypted, 'base64');
  if (
    ciphertext.length === 0 ||
    ciphertext.length % 16 !== 0 ||
    ciphertext.toString('base64') !== encrypted
  ) {
    throw new Error('Invalid callback ciphertext');
  }
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const padding = padded[padded.length - 1]!;
  if (
    padding < 1 ||
    padding > 32 ||
    !padded.subarray(-padding).every((byte) => byte === padding)
  ) {
    throw new Error('Invalid callback padding');
  }
  const plaintext = padded.subarray(0, -padding);
  if (plaintext.length < 20) throw new Error('Invalid callback framing');
  const length = plaintext.readUInt32BE(16);
  const receiver = Buffer.from(corpId);
  if (
    plaintext.length !== 20 + length + receiver.length ||
    !plaintext.subarray(20 + length).equals(receiver)
  ) {
    throw new Error('Invalid callback receiver');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(
    plaintext.subarray(20, 20 + length),
  );
}
