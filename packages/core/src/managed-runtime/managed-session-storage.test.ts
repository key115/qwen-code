/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-session-storage.ts の scanManagedSessionJournal（ジャーナル JSONL の走査）が、
// ヘッダー行のサイズ上限（MANAGED_SESSION_LIMITS.maxHeaderBytes = 65536 バイト）をちょうど境界で
// 正しく判定するかを検証する。上限ちょうどは受理、1 バイト超は拒否（off-by-one の回帰防止）。
// 入力には共有契約フィクスチャ contracts/managed-session-store-v1.fixtures.json の genesis トランザクション
// （エンジン宣言行 + ヘッダー行）を使い、ヘッダー行だけを空白で水増しして長さを調整する。
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_SESSION_LIMITS,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { scanManagedSessionJournal } from './managed-session-storage.js';

const fixture = JSON.parse(
  await readFile(
    new URL(
      './contracts/managed-session-store-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  genesisTransaction: { jsonl: string };
  sessionKey: ManagedSessionKey;
};

// 【補足】jsonl は「エンジン宣言行\nヘッダー行\n」の 2 行。engineLine は改行込みの 1 行目、
// headerLine は末尾改行を除いた 2 行目。headerBytes は元のヘッダー行の UTF-8 バイト数。
const jsonl = fixture.genesisTransaction.jsonl;
const sessionKey = fixture.sessionKey;
const engineLine = jsonl.slice(0, jsonl.indexOf('\n') + 1);
const headerLine = jsonl.slice(jsonl.indexOf('\n') + 1, jsonl.length - 1);
const headerBytes = Buffer.byteLength(headerLine, 'utf8');

/**
 * The genesis log, its header line padded with whitespace between a key
 * and its colon to the given byte length.
 *
 * 日本語
 * genesis ログを返す。ヘッダー行は、キーとコロンの間に空白を挟むことで指定バイト長まで水増しされている。
 * 【補足】JSON ではキーとコロンの間の空白は許されるため、意味を変えずに行の長さだけを伸ばせる。
 * 水増し後の長さが狙いどおりかを expect で確認してから Buffer を組み立てる。
 */
function genesisWithHeaderBytes(bytes: number): Buffer {
  const padded = headerLine.replace(
    '"uuid":"header-record"',
    `"uuid"${' '.repeat(bytes - headerBytes)}:"header-record"`,
  );
  expect(Buffer.byteLength(padded, 'utf8')).toBe(bytes);
  return Buffer.from(engineLine + padded + '\n', 'utf8');
}

// 【補足】境界値テスト: 上限 + 1 バイトは「exceeds 65536 UTF-8 bytes」エラー、上限ちょうどは受理されて
// ヘッダーの createdBy（フィクスチャ値 'fixture'）が読めることを確認する。
// `scan.header?.createdBy` の `?.` はオプショナルチェーンで、header が undefined なら例外でなく undefined を返す。
describe('scanManagedSessionJournal record line caps', () => {
  it('refuses a header line one byte past the declared header cap', () => {
    expect(() =>
      scanManagedSessionJournal(
        genesisWithHeaderBytes(MANAGED_SESSION_LIMITS.maxHeaderBytes + 1),
        sessionKey,
      ),
    ).toThrow(/exceeds 65536 UTF-8 bytes/);
  });

  it('still accepts a header line at the declared cap', () => {
    const scan = scanManagedSessionJournal(
      genesisWithHeaderBytes(MANAGED_SESSION_LIMITS.maxHeaderBytes),
      sessionKey,
    );
    expect(scan.header?.createdBy).toBe('fixture');
  });
});
