/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-memory-document.ts（チャネルメモリの保存形式 CHANNEL.json の
// パース・検証・シリアライズを行う純粋関数群）を検証するテスト。
// - 新形式（version 1 の JSON）は未知キー・重複キー・不正 ID・上限超過などを厳格に拒否すること。
// - 旧形式（1 行 1 エントリのテキスト）からの移行で、決定的な ID と移行元ハッシュが付くこと。
// - ファイル I/O を伴う上位処理は channel-memory.ts（channel-memory.test.ts で検証）。
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MEMORY_ID_RE,
  MAX_CHANNEL_MEMORY_ENTRIES,
  MAX_CHANNEL_MEMORY_ENTRY_CODE_POINTS,
  createChannelMemoryEntry,
  normalizeChannelMemoryText,
  parseChannelMemoryDocument,
  parseLegacyChannelMemory,
  renderChannelMemoryRecall,
  serializeChannelMemoryDocument,
} from './channel-memory-document.js';

// 【補足】テスト共通の定数・ヘルパー。ID は "m-" + 12 桁 16 進数の正しい形式。
// parse は値を JSON 文字列化してからパーサーに通す。v1 は version 1 のドキュメントを組み立てる。
const ID = 'm-123456789abc';
const T0 = '2026-07-14T00:00:00.000Z';
const parse = (value: unknown) =>
  parseChannelMemoryDocument(JSON.stringify(value));
const v1 = (...entries: unknown[]) => ({ version: 1, entries });

describe('channel memory document', () => {
  // 【補足】重複判定用の正規化: 前後の空白除去、NBSP（\u00a0）を通常の空白へ、小文字化。
  it('normalizes channel memory text', () => {
    expect(normalizeChannelMemoryText('  USE\u00a0staging  ')).toBe(
      'use staging',
    );
  });

  it('rejects unsupported document versions', () => {
    expect(() =>
      parseChannelMemoryDocument('{"version":2,"entries":[]}'),
    ).toThrow('Unsupported channel memory version');
  });

  it('rejects entries with invalid ids', () => {
    expect(() =>
      parse(v1({ id: 'bad', text: 'x' }, { id: ID, text: 'y' })),
    ).toThrow('Invalid channel memory entry');
  });

  // 【補足】省略可能なフィールド（migration・createdAt・updatedAt・createdBy）をすべて含む正しい文書がそのまま受理される。
  it('validates the complete version-1 document shape', () => {
    const value = {
      version: 1,
      migration: { legacySha256: 'a'.repeat(64) },
      entries: [
        {
          id: ID,
          text: 'Use staging',
          createdAt: T0,
          updatedAt: '2026-07-14T00:01:00.000Z',
          createdBy: 'alice',
        },
      ],
    };
    const document = parse(value);

    expect(document).toEqual(value);
    expect(CHANNEL_MEMORY_ID_RE.test(document.entries[0].id)).toBe(true);
  });

  it.each([
    // 【補足】[テスト名, 入力] の組。entries 欠落・配列でない・空白のみの text・上限超過・ID 重複・
    // 省略可能フィールドの型不正（大文字の 16 進ハッシュや null の createdAt）をいずれも拒否する。
    ['missing entries', { version: 1 }],
    ['entries is not an array', { version: 1, entries: {} }],
    ['empty text', v1({ id: ID, text: ' ' })],
    [
      'oversized text',
      v1({
        id: ID,
        text: 'x'.repeat(MAX_CHANNEL_MEMORY_ENTRY_CODE_POINTS + 1),
      }),
    ],
    ['duplicate ids', v1({ id: ID, text: 'x' }, { id: ID, text: 'y' })],
    [
      'invalid optional fields',
      {
        version: 1,
        migration: { legacySha256: 'A'.repeat(64) },
        entries: [{ id: ID, text: 'x', createdAt: null }],
      },
    ],
  ])('rejects %s', (_name, value) => {
    expect(() => parse(value)).toThrow('Invalid channel memory');
  });

  // 【補足】JSON.parse は重複キーを後勝ちで黙って受け入れるが、このパーサーは改ざんや手編集ミスの検出のため拒否する。
  it('rejects duplicate JSON object keys', () => {
    expect(() =>
      parseChannelMemoryDocument('{"version":1,"entries":[],"entries":[]}'),
    ).toThrow('Invalid channel memory document');
  });

  it.each([
    // 【補足】最上位・migration・entry のどの階層でも未知キーは拒否する（黙って捨てると情報が失われるため）。
    ['top-level', { version: 1, entries: [], futureMetadata: 'preserve me' }],
    [
      'migration',
      {
        version: 1,
        migration: {
          legacySha256: 'a'.repeat(64),
          futureMetadata: 'preserve me',
        },
        entries: [],
      },
    ],
    [
      'entry',
      v1({ id: ID, text: 'Use staging', futureMetadata: 'preserve me' }),
    ],
  ])('rejects unknown %s keys', (_level, value) => {
    expect(() => parse(value)).toThrow('Invalid channel memory');
  });

  it('rejects documents exceeding the entry limit', () => {
    const entries = Array.from(
      { length: MAX_CHANNEL_MEMORY_ENTRIES + 1 },
      (_, index) => ({
        id: `m-${index.toString(16).padStart(12, '0')}`,
        text: 'x',
      }),
    );
    expect(() => parse(v1(...entries))).toThrow('maximum number of entries');
  });

  // 【補足】文字数上限は UTF-16 のコード単位ではなくコードポイントで数える。絵文字（U+1F600）は JS の文字列長では 2 だが、
  // 1 文字として数えるので上限ちょうどまでは受理し、1 文字超えると拒否する。
  it('counts astral Unicode text by code point', () => {
    const astralCharacter = '\u{1f600}';
    const acceptedText = astralCharacter.repeat(
      MAX_CHANNEL_MEMORY_ENTRY_CODE_POINTS,
    );

    expect(parse(v1({ id: ID, text: acceptedText })).entries[0].text).toBe(
      acceptedText,
    );
    const rejectedText = acceptedText + astralCharacter;
    expect(() => parse(v1({ id: ID, text: rejectedText }))).toThrow(
      'Invalid channel memory entry',
    );
  });

  // 【補足】旧形式テキストの移行: 空行と、正規化後に重複する行（' use   STAGING '）を除外し、
  // 内容から決定的な ID を生成する（同じ入力なら何度変換しても同じ結果）。旧データには作成日時を付けず、
  // 移行元バイト列の SHA-256 を migration.legacySha256 に記録する。
  it('converts legacy lines with stable ids and a migration hash', () => {
    const raw = Buffer.from('Use staging\n\n use   STAGING \nRun tests\n');
    const first = parseLegacyChannelMemory(raw);
    const second = parseLegacyChannelMemory(raw);

    expect(first).toEqual(second);
    expect(first.entries).toHaveLength(2);
    expect(first.entries.map((entry) => entry.text)).toEqual([
      'Use staging',
      'Run tests',
    ]);
    expect(first.entries[0].id).toBe('m-5c1888e97dc2');
    expect(
      first.entries.every((entry) => CHANNEL_MEMORY_ID_RE.test(entry.id)),
    ).toBe(true);
    expect(first.entries.every((entry) => !('createdAt' in entry))).toBe(true);
    expect(first.migration?.legacySha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  // 【補足】旧形式の行テキストはトリムせずそのまま保持する（正規化は重複判定にだけ使う）。
  it('preserves surrounding whitespace in legacy entry text', () => {
    const document = parseLegacyChannelMemory(
      Buffer.from('  Keep surrounding whitespace  \n'),
    );

    expect(document.entries[0].text).toBe('  Keep surrounding whitespace  ');
  });

  it('rejects invalid UTF-8 in legacy bytes', () => {
    expect(() => parseLegacyChannelMemory(Buffer.from([0xff]))).toThrow();
  });

  // 【補足】新規エントリ作成: text はトリムされ、ID は randomHex から作られ、createdAt/updatedAt は now になる。
  it('creates a timestamped channel memory entry', () => {
    expect(
      createChannelMemoryEntry({
        text: ' Use staging ',
        createdBy: 'alice',
        now: T0,
        randomHex: 'abcdef012345',
      }),
    ).toEqual({
      id: 'm-abcdef012345',
      text: 'Use staging',
      createdAt: T0,
      updatedAt: T0,
      createdBy: 'alice',
    });
  });

  // 【補足】randomHex が小文字 16 進 12 桁でなければ（ここでは大文字）ID 形式を満たせないためエラー。
  it('rejects random values that cannot form a channel memory id', () => {
    expect(() =>
      createChannelMemoryEntry({
        text: 'Use staging',
        now: T0,
        randomHex: 'ABCDEF012345',
      }),
    ).toThrow('randomHex');
  });

  // 【補足】プロンプトへ注入する想起（recall）テキストは、メタデータを除いた text を 1 行ずつ並べたもの。
  it('renders recall text without entry metadata', () => {
    expect(
      renderChannelMemoryRecall([
        { id: 'm-abcdef012345', text: 'Use staging', createdBy: 'alice' },
        { id: ID, text: 'Run tests', updatedAt: 'now' },
      ]),
    ).toBe('Use staging\nRun tests\n');
    expect(renderChannelMemoryRecall([])).toBe('');
  });

  it('serializes a document as stable pretty JSON', () => {
    expect(serializeChannelMemoryDocument({ version: 1, entries: [] })).toBe(
      '{\n  "version": 1,\n  "entries": []\n}\n',
    );
  });

  // 【補足】シリアライズ時も検証を行い、未知キーを含む文書は書き出さずに例外にする。
  it('does not silently discard unknown keys during serialization', () => {
    const document = {
      version: 1 as const,
      entries: [],
      futureMetadata: 'preserve me',
    };

    expect(() => serializeChannelMemoryDocument(document)).toThrow(
      'Invalid channel memory document',
    );
  });
});
