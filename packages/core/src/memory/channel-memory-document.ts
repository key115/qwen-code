/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（Slack/Telegram 等の外部チャットボット連携）ごとの
// 「チャネルメモリ」の保存形式（CHANNEL.json）を定義し、厳格なパース・検証・シリアライズを行う純粋関数群。
// ファイル I/O やロックは channel-memory.ts が担当し、このファイルはデータ形式のみに責任を持つ。
// 旧形式（1 行 1 エントリのプレーンテキスト CHANNEL.md）から新形式への移行用パーサーも含む。
// 主な利用者: packages/core/src/memory/channel-memory.ts（その関数群が CLI 経由のコールバックとして
// packages/channels/base/src/ChannelBase.ts から間接的に使われる）。

import { createHash } from 'node:crypto';

// 【補足】ドキュメント形式のバージョンと各種上限値。
// エントリ ID は "m-" + 12 桁の 16 進数（例: m-0123abcd4567）。
export const CHANNEL_MEMORY_DOCUMENT_VERSION = 1;
export const MAX_CHANNEL_MEMORY_ENTRIES = 500;
export const MAX_CHANNEL_MEMORY_ENTRIES_PER_REQUEST = 10;
export const MAX_CHANNEL_MEMORY_ENTRY_CODE_POINTS = 2_000;
export const CHANNEL_MEMORY_ID_RE = /^m-[a-f0-9]{12}$/u;

export interface ChannelMemoryEntry {
  id: string;
  text: string;
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
}

// 【補足】CHANNEL.json のトップレベル構造。`version: 1` はリテラル型（値 1 のみ許す型）。
// migration.legacySha256 は旧 CHANNEL.md から移行した場合に、移行元ファイルの SHA-256 を記録する
// （channel-memory.ts の verifyDualFileState() が新旧ファイルの整合性確認に使う）。
export interface ChannelMemoryDocument {
  version: 1;
  migration?: { legacySha256: string };
  entries: ChannelMemoryEntry[];
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した分岐では value がその型として扱われる。
// Java の instanceof 後のキャストを関数で表現するイメージ。配列と null はオブジェクト扱いしない。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidDocument(message = 'Invalid channel memory document'): Error {
  return new Error(message);
}

// 【補足】許可されていないキーが 1 つでもあれば不正とする（未知フィールドを黙って受け入れない厳格な検証）。
function validateKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  message?: string,
): void {
  const allowed = new Set(allowedKeys);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw invalidDocument(message);
  }
}

// 【補足】1 エントリを検証して新しいオブジェクトとして返す。条件:
// - id が "m-" + 12 桁 16 進数、text が空白のみでなく 2000 コードポイント以下
//   （Array.from(text) は UTF-16 単位でなくコードポイント単位で数えるため、絵文字等も 1 文字扱い）
// - 任意項目 createdAt/updatedAt/createdBy は存在すれば文字列であること
function validateEntry(value: unknown): ChannelMemoryEntry {
  if (!isRecord(value)) {
    throw invalidDocument('Invalid channel memory entry');
  }
  validateKeys(
    value,
    ['id', 'text', 'createdAt', 'updatedAt', 'createdBy'],
    'Invalid channel memory entry',
  );

  const { id, text } = value;
  if (
    typeof id !== 'string' ||
    !CHANNEL_MEMORY_ID_RE.test(id) ||
    typeof text !== 'string' ||
    text.trim().length === 0 ||
    Array.from(text).length > MAX_CHANNEL_MEMORY_ENTRY_CODE_POINTS
  ) {
    throw invalidDocument('Invalid channel memory entry');
  }

  const entry: ChannelMemoryEntry = { id, text };
  for (const key of ['createdAt', 'updatedAt', 'createdBy'] as const) {
    if (key in value) {
      if (typeof value[key] !== 'string') {
        throw invalidDocument('Invalid channel memory entry');
      }
      entry[key] = value[key];
    }
  }
  return entry;
}

// 【補足】パース済みの任意の値をドキュメントとして検証し、正規化した新しいオブジェクトを返す。
// バージョン一致・エントリ数上限・ID 重複なし・migration 形式（64 桁 16 進）を確認する。
// serializeChannelMemoryDocument() でも書き込み前の再検証に使われる。
function parseDocumentValue(value: unknown): ChannelMemoryDocument {
  if (!isRecord(value)) {
    throw invalidDocument();
  }
  validateKeys(value, ['version', 'migration', 'entries']);
  if (!('version' in value) || typeof value['version'] !== 'number') {
    throw invalidDocument();
  }
  if (value['version'] !== CHANNEL_MEMORY_DOCUMENT_VERSION) {
    throw invalidDocument('Unsupported channel memory version');
  }
  if (!Array.isArray(value['entries'])) {
    throw invalidDocument();
  }
  if (value['entries'].length > MAX_CHANNEL_MEMORY_ENTRIES) {
    throw invalidDocument('Channel memory exceeds maximum number of entries');
  }

  const ids = new Set<string>();
  const entries = value['entries'].map((value) => {
    const entry = validateEntry(value);
    if (ids.has(entry.id)) {
      throw invalidDocument('Invalid channel memory entry');
    }
    ids.add(entry.id);
    return entry;
  });

  let migration: ChannelMemoryDocument['migration'];
  if ('migration' in value) {
    if (
      !isRecord(value['migration']) ||
      typeof value['migration']['legacySha256'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value['migration']['legacySha256'])
    ) {
      throw invalidDocument();
    }
    validateKeys(value['migration'], ['legacySha256']);
    migration = { legacySha256: value['migration']['legacySha256'] };
  }

  return migration
    ? { version: 1, migration, entries }
    : { version: 1, entries };
}

function parseJson(raw: string): unknown {
  return new JsonParser(raw).parse();
}

// 【補足】自前の厳格な JSON パーサー。標準の JSON.parse と違い、
// - 重複キーをエラーにする（JSON.parse は後勝ちで黙って上書きする）
// - オブジェクトを Object.create(null)（プロトタイプ無し）で作り、defineProperty で値を設定するため
//   "__proto__" キーによるプロトタイプ汚染（prototype pollution）を防げる
// 文字列リテラル単体のデコードだけは JSON.parse に任せている（エスケープ処理の再実装を避けるため）。
class JsonParser {
  private index = 0;

  constructor(private readonly input: string) {}

  parse(): unknown {
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.input.length) {
      throw new Error('Unexpected trailing JSON');
    }
    return value;
  }

  private parseValue(): unknown {
    this.skipWhitespace();
    const character = this.input[this.index];
    if (character === '{') {
      return this.parseObject();
    }
    if (character === '[') {
      return this.parseArray();
    }
    if (character === '"') {
      return this.parseString();
    }
    if (character === '-' || /\d/u.test(character ?? '')) {
      return this.parseNumber();
    }
    for (const [literal, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (this.input.startsWith(literal, this.index)) {
        this.index += literal.length;
        return value;
      }
    }
    throw new Error('Invalid JSON value');
  }

  private parseObject(): Record<string, unknown> {
    this.index++;
    const object: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    const keys = new Set<string>();
    this.skipWhitespace();
    if (this.input[this.index] === '}') {
      this.index++;
      return object;
    }

    while (true) {
      this.skipWhitespace();
      if (this.input[this.index] !== '"') {
        throw new Error('Invalid JSON object key');
      }
      const key = this.parseString();
      if (keys.has(key)) {
        throw new Error('Duplicate JSON object key');
      }
      keys.add(key);
      this.skipWhitespace();
      if (this.input[this.index] !== ':') {
        throw new Error('Invalid JSON object separator');
      }
      this.index++;
      Object.defineProperty(object, key, {
        configurable: true,
        enumerable: true,
        value: this.parseValue(),
        writable: true,
      });
      this.skipWhitespace();
      if (this.input[this.index] === '}') {
        this.index++;
        return object;
      }
      if (this.input[this.index] !== ',') {
        throw new Error('Invalid JSON object delimiter');
      }
      this.index++;
    }
  }

  private parseArray(): unknown[] {
    this.index++;
    const array: unknown[] = [];
    this.skipWhitespace();
    if (this.input[this.index] === ']') {
      this.index++;
      return array;
    }

    while (true) {
      array.push(this.parseValue());
      this.skipWhitespace();
      if (this.input[this.index] === ']') {
        this.index++;
        return array;
      }
      if (this.input[this.index] !== ',') {
        throw new Error('Invalid JSON array delimiter');
      }
      this.index++;
    }
  }

  // 【補足】閉じ引用符までを走査（バックスラッシュは次の 1 文字ごと読み飛ばす）し、
  // 切り出した範囲を JSON.parse でデコードする。制御文字（U+0020 未満）の生埋め込みは不正。
  private parseString(): string {
    const start = this.index;
    this.index++;
    while (this.index < this.input.length) {
      const character = this.input[this.index];
      if (character === '\\') {
        this.index += 2;
        continue;
      }
      if (character === '"') {
        this.index++;
        const value = JSON.parse(
          this.input.slice(start, this.index),
        ) as unknown;
        if (typeof value !== 'string') {
          throw new Error('Invalid JSON string');
        }
        return value;
      }
      if (character < ' ') {
        throw new Error('Invalid JSON string');
      }
      this.index++;
    }
    throw new Error('Unterminated JSON string');
  }

  private parseNumber(): number {
    const match = this.input
      .slice(this.index)
      .match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u);
    if (!match) {
      throw new Error('Invalid JSON number');
    }
    this.index += match[0].length;
    return Number(match[0]);
  }

  private skipWhitespace(): void {
    while (/[ \t\r\n]/u.test(this.input[this.index] ?? '')) {
      this.index++;
    }
  }
}

// 【補足】重複判定用の正規化。NFKC（全角英数→半角など互換文字の統一）→前後空白除去→連続空白を 1 つに→小文字化。
// 保存されるテキスト自体は正規化しない（比較キーとしてのみ使う）。
export function normalizeChannelMemoryText(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// 【補足】CHANNEL.json の文字列をパース・検証する公開入口。JSON 構文エラーは詳細を隠し
// "Invalid channel memory document" に統一して投げる。
export function parseChannelMemoryDocument(raw: string): ChannelMemoryDocument {
  if (typeof raw !== 'string') {
    throw invalidDocument();
  }
  let value: unknown;
  try {
    value = parseJson(raw);
  } catch {
    throw invalidDocument();
  }
  return parseDocumentValue(value);
}

// 【補足】旧形式 CHANNEL.md（1 行 = 1 エントリ）を新形式ドキュメントへ変換する。手順:
// 1. UTF-8 として厳格にデコード（不正バイトなら例外: fatal: true）
// 2. 各行を正規化し、空行と正規化後に重複する行をスキップ
// 3. ID は「正規化テキスト + NUL + 行番号」の SHA-256 先頭 12 桁から決定的に生成（同じ入力なら毎回同じ ID）
// 4. 元ファイル全体の SHA-256 を migration.legacySha256 に記録
export function parseLegacyChannelMemory(raw: Buffer): ChannelMemoryDocument {
  const entries: ChannelMemoryEntry[] = [];
  const normalizedTexts = new Set<string>();
  const ids = new Set<string>();
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(raw);

  for (const [sourceLineIndex, line] of decoded
    .split(/\r\n|\n|\r/u)
    .entries()) {
    const normalizedText = normalizeChannelMemoryText(line);
    if (!normalizedText || normalizedTexts.has(normalizedText)) {
      continue;
    }
    normalizedTexts.add(normalizedText);

    const digest = createHash('sha256')
      .update(`${normalizedText}\0${sourceLineIndex}`)
      .digest('hex');
    const id = `m-${digest.slice(0, 12)}`;
    if (ids.has(id)) {
      throw new Error('Channel memory legacy ID collision');
    }
    ids.add(id);
    entries.push(validateEntry({ id, text: line }));
    if (entries.length > MAX_CHANNEL_MEMORY_ENTRIES) {
      throw new Error('Channel memory exceeds maximum number of entries');
    }
  }

  return {
    version: 1,
    migration: {
      legacySha256: createHash('sha256').update(raw).digest('hex'),
    },
    entries,
  };
}

// 【補足】新規エントリを作る。乱数部分（randomHex）と時刻（now）は呼び出し側から注入する設計で、
// テストで決定的な値を渡せるようにしている【推測】。channel-memory.ts の addChannelMemoryEntries() 等から呼ばれる。
export function createChannelMemoryEntry(input: {
  text: string;
  createdBy?: string;
  now: string;
  randomHex: string;
}): ChannelMemoryEntry {
  if (!/^[a-f0-9]{12}$/u.test(input.randomHex)) {
    throw new Error('Invalid randomHex for channel memory entry');
  }
  const text = input.text.trim();
  const entry = validateEntry({ id: `m-${input.randomHex}`, text });
  entry.createdAt = input.now;
  entry.updatedAt = input.now;
  if (input.createdBy !== undefined) {
    entry.createdBy = input.createdBy;
  }
  return entry;
}

// 【補足】エントリ本文を改行区切りのテキストにする（LLM へ渡す想起用テキスト）。空なら空文字列。
export function renderChannelMemoryRecall(
  entries: readonly ChannelMemoryEntry[],
): string {
  return entries.length === 0
    ? ''
    : `${entries.map((entry) => entry.text).join('\n')}\n`;
}

// 【補足】書き込み前に parseDocumentValue() で再検証してから整形 JSON（末尾改行付き）にする。
// 不正な状態のドキュメントがディスクに書かれるのを防ぐ。
export function serializeChannelMemoryDocument(
  document: ChannelMemoryDocument,
): string {
  return `${JSON.stringify(parseDocumentValue(document), null, 2)}\n`;
}
