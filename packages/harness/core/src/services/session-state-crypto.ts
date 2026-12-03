/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { isRecord } from '../utils/markdownUtils.js';
import { normalizePath } from '../utils/paths.js';

// 【補足】このファイルの役割: セッション状態（state.json の中身。トークン使用量カウンタや
// ワークスペースのメタデータ）を AES-256-GCM で暗号化/復号する。
// - 主な利用者: ./session-state-store.ts（保存時に encrypt、読み込み時に decrypt）。
// - AES-GCM は「認証付き暗号（AEAD）」で、改ざんされると復号時に認証タグ（tag）の検証で失敗する。
// - AAD（Additional Authenticated Data: 暗号化はしないが改ざん検知の対象に含める追加データ）に
//   sessionId とプロジェクトルートのハッシュを入れている。これにより、別セッション/別プロジェクトの
//   state.json をコピーしてきても復号に失敗する（取り違え・差し替えの検知）。

// 【補足】使用する暗号アルゴリズム名（Node.js の crypto に渡す文字列）。鍵 32 バイト、nonce 12 バイトが標準。

export const SESSION_STATE_ALGORITHM = 'aes-256-gcm';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;

/**
 * Fixed AES-256 master key for session state encryption.
 *
 * Session state does NOT contain highly sensitive secrets — it stores token
 * usage counters and workspace metadata.  A fixed key keeps the implementation
 * dead-simple (no keychain, no key-file, no external dependency) while still
 * preventing casual inspection.
 *
 * To offline-decrypt a user's state.json you only need this key and the
 * projectRoot that was active when the state was written.
 *
 * 日本語
 * セッション状態の暗号化に使う固定の AES-256 マスター鍵。
 *
 * セッション状態には機密性の高い秘密情報は含まれない — 保存するのはトークン使用量の
 * カウンタとワークスペースのメタデータだけである。固定鍵にすることで実装を極めて単純に保ち
 * （キーチェーンも鍵ファイルも外部依存も不要）、それでも気軽に中身を覗かれることは防げる。
 *
 * ユーザーの state.json をオフラインで復号するには、この鍵と、状態を書き込んだ時点で
 * 有効だった projectRoot だけがあればよい。
 *
 * 【補足】つまりこれは本格的な秘匿ではなく「難読化＋改ざん/取り違え検知」が目的。
 * 下の prettier-ignore は 8 バイトずつ並べた表示を整形で崩さないための指定。
 */
// prettier-ignore
export const SESSION_STATE_MASTER_KEY = Buffer.from([
  0x2c, 0x06, 0x60, 0x9f, 0x43, 0x89, 0xac, 0x86,
  0x98, 0x34, 0x9d, 0xf8, 0x0f, 0xdb, 0x31, 0x72,
  0xe1, 0x11, 0xc3, 0x25, 0x47, 0x97, 0x91, 0x5f,
  0xd6, 0xe2, 0x09, 0xa9, 0xfa, 0x60, 0x7d, 0xe8,
]);

// 【補足】マスター鍵の取得方法を差し替えるためのインターフェース（テストや将来の鍵管理方式に備えた抽象）。
// 現状の実装は下の FixedSessionStateKeyProvider のみ。
export interface SessionStateKeyProvider {
  getMasterKey(): Promise<Buffer>;
}

// 【補足】暗号化/復号時に AAD を作るための文脈情報。暗号化時と復号時で同じ値でないと復号に失敗する。
// segmentKey は 1 セッション内で複数のレコード（区画）を別々に暗号化する場合の識別子（任意）。
export interface SessionStateEncryptionContext {
  sessionId: string;
  projectRoot: string;
  segmentKey?: string;
}

// 【補足】実際に AAD として使うデータ。projectRoot は生のパスでなく SHA-256 ハッシュにして持つ。
export interface SessionStateAad {
  sessionId: string;
  projectHash: string;
  segmentKey?: string;
}

// 【補足】暗号化済みレコード（ファイルに書き出す形）。キー名をファイルサイズ節約のため 1 文字にしている:
// c = 作成日時（createdAt）、u = 更新日時（updatedAt）、n = nonce（Base64）、
// p = 暗号文 ciphertext（Base64）、t = 認証タグ auth tag（Base64）。
export interface SessionStateSealedRecord {
  c: string;
  u: string;
  n: string;
  p: string;
  t: string;
}

// 【補足】暗号処理全般のエラー（鍵長不正・形式不正など）。
export class SessionStateCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionStateCryptoError';
  }
}

// 【補足】復号（認証タグ検証）に失敗したことを示すエラー。改ざん・鍵違い・AAD 違いで発生する。
// 呼び出し側は instanceof でこの種類を見分け、「壊れた状態ファイル」として扱える。
export class SessionStateDecryptionError extends SessionStateCryptoError {
  constructor(message: string) {
    super(message);
    this.name = 'SessionStateDecryptionError';
  }
}

/**
 * Returns the built-in fixed master key. No keychain, no file I/O.
 *
 * 日本語
 * 組み込みの固定マスター鍵を返す。キーチェーンもファイル入出力も使わない。
 */
export class FixedSessionStateKeyProvider implements SessionStateKeyProvider {
  async getMasterKey(): Promise<Buffer> {
    return SESSION_STATE_MASTER_KEY;
  }
}

// 【補足】暗号化/復号の本体。コンストラクタ引数の `private readonly keyProvider` は TypeScript の
// 「パラメータプロパティ」構文で、宣言と代入を一度に行う（Java でフィールド宣言＋this.x = x を書くのと同じ）。
export class SessionStateCrypto {
  constructor(private readonly keyProvider: SessionStateKeyProvider) {}

  // 【補足】平文（JSON 文字列）を暗号化して SessionStateSealedRecord を返す。
  // 1. 鍵を取得し長さを検証  2. 毎回ランダムな nonce を生成（GCM では同じ鍵で nonce を再利用すると危険）
  // 3. AAD を設定して暗号化  4. 認証タグを取り出し、日時と一緒に Base64 で詰める。
  // options.createdAt を渡すと既存レコードの作成日時を引き継げる（更新時用）。

  async encrypt(
    plaintext: string,
    context: SessionStateEncryptionContext,
    options: { createdAt?: string; updatedAt?: string } = {},
  ): Promise<SessionStateSealedRecord> {
    const masterKey = await this.keyProvider.getMasterKey();
    validateMasterKey(masterKey);

    const nonce = crypto.randomBytes(NONCE_BYTES);
    const aad = buildSessionStateAad(context);
    const aadBuffer = Buffer.from(stableStringifyAad(aad), 'utf8');
    const cipher = crypto.createCipheriv(
      SESSION_STATE_ALGORITHM,
      masterKey,
      nonce,
    );
    cipher.setAAD(aadBuffer);

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const now = options.updatedAt ?? new Date().toISOString();

    return {
      c: options.createdAt ?? now,
      u: now,
      n: nonce.toString('base64'),
      p: ciphertext.toString('base64'),
      t: tag.toString('base64'),
    };
  }

  // 【補足】暗号化済みレコードを復号して平文を返す。context は暗号化時と同じでなければならない。
  // decipher.final() の時点で認証タグが検証され、不一致なら例外 → SessionStateDecryptionError に変換する。
  async decrypt(
    envelope: SessionStateSealedRecord,
    context: SessionStateEncryptionContext,
  ): Promise<string> {
    validateEnvelope(envelope);

    const expectedAad = buildSessionStateAad(context);
    const masterKey = await this.keyProvider.getMasterKey();
    validateMasterKey(masterKey);

    const decipher = crypto.createDecipheriv(
      SESSION_STATE_ALGORITHM,
      masterKey,
      Buffer.from(envelope.n, 'base64'),
    );
    decipher.setAAD(Buffer.from(stableStringifyAad(expectedAad), 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.t, 'base64'));
    const chunks = [decipher.update(Buffer.from(envelope.p, 'base64'))];

    try {
      chunks.push(decipher.final());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SessionStateDecryptionError(
        `Failed to read session state record: ${message}`,
      );
    }
    return Buffer.concat(chunks).toString('utf8');
  }
}

// 【補足】文脈情報から AAD を組み立てる。projectRoot は normalizePath で表記揺れ（区切り文字等）を
// 揃えてからハッシュ化する。segmentKey は空でなければ含める（スプレッド構文 ...{} による条件付きプロパティ）。
export function buildSessionStateAad(
  context: SessionStateEncryptionContext,
): SessionStateAad {
  return {
    sessionId: context.sessionId,
    projectHash: crypto
      .createHash('sha256')
      .update(normalizePath(context.projectRoot), 'utf8')
      .digest('hex'),
    ...(context.segmentKey ? { segmentKey: context.segmentKey } : {}),
  };
}

// 【補足】AAD を毎回同じキー順の JSON 文字列にする。暗号化時と復号時でバイト列が 1 文字でも
// 違うと認証に失敗するため、キーの並び順を明示的に固定している。
function stableStringifyAad(aad: SessionStateAad): string {
  return JSON.stringify({
    sessionId: aad.sessionId,
    projectHash: aad.projectHash,
    ...(aad.segmentKey ? { segmentKey: aad.segmentKey } : {}),
  });
}

function validateMasterKey(masterKey: Buffer): void {
  if (masterKey.length !== KEY_BYTES) {
    throw new SessionStateCryptoError(
      `Session state master key must be ${KEY_BYTES} bytes.`,
    );
  }
}

// 【補足】ファイルから読んだレコードが期待する形（5 つの文字列フィールド）か実行時に確認する。
// TypeScript の型は実行時には消える（型消去）ため、外部データはこうして手で検証する必要がある。
function validateEnvelope(envelope: SessionStateSealedRecord): void {
  if (
    !isRecord(envelope) ||
    typeof envelope.c !== 'string' ||
    typeof envelope.u !== 'string' ||
    typeof envelope.n !== 'string' ||
    typeof envelope.p !== 'string' ||
    typeof envelope.t !== 'string'
  ) {
    throw new SessionStateCryptoError(
      'Session state record uses an unsupported format.',
    );
  }
}
