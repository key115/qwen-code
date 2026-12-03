/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript-entry-codec.ts（transcript エントリ ⇔ JSONL の 1 行の変換）のテスト。
// encodeTranscriptEntry はエントリを「JSON + 改行」の UTF-8 バイト列にし、追記チャネルがそのまま書き込む。
// decodeTranscriptLine は 1 行を読み、結果を kind で区別した判別共用体（discriminated union）で返す:
//   'entry'（既知のエントリ）/ 'unknown'（知らない type）/ 'malformed'（JSON として壊れている）。
// 読み込み側（FileSystemSessionReader 等）は kind を見て、壊れた行や未知の行を安全に読み飛ばせる。
import { describe, expect, it } from 'vitest';
import {
  decodeTranscriptLine,
  encodeTranscriptEntry,
} from './transcript-entry-codec.js';

describe('encodeTranscriptEntry', () => {
  // 【補足】メタデータのエントリが 1 行の JSON とその末尾の改行（JSONL の行区切り）になること。
  // `as const` は 'last-prompt' を string ではなくリテラル型として扱わせ、エントリの型に適合させるため。
  it('encodes a metadata entry with a trailing newline', () => {
    const entry = {
      type: 'last-prompt' as const,
      sessionId: 's1',
      lastPrompt: 'hello',
    };
    const encoded = encodeTranscriptEntry(entry);
    expect(encoded.bytes.toString('utf8')).toBe(
      '{"type":"last-prompt","sessionId":"s1","lastPrompt":"hello"}\n',
    );
  });
});

describe('decodeTranscriptLine', () => {
  // 【補足】既知の type（ここでは tag）の行はそのままエントリとして復元される。
  // `if (decoded.kind === 'entry')` は型の絞り込み（narrowing）で、その中でだけ decoded.entry にアクセスできる。
  it('decodes a known entry', () => {
    const line = '{"type":"tag","sessionId":"s1","tag":"todo"}';
    const decoded = decodeTranscriptLine(line);
    expect(decoded.kind).toBe('entry');
    if (decoded.kind === 'entry') {
      expect(decoded.entry).toEqual({
        type: 'tag',
        sessionId: 's1',
        tag: 'todo',
      });
    }
  });

  // 【補足】メッセージ系エントリで会話チェーン用の項目が欠けている場合、parentUuid は null、
  // isSidechain は false で補われる（古い形式や手書きの記録でも後続処理が落ちないように）。
  it('normalizes missing chain fields on message entries', () => {
    const line =
      '{"type":"user","uuid":"u1","timestamp":"2026-01-01T00:00:00.000Z","message":{}}';
    const decoded = decodeTranscriptLine(line);
    expect(decoded.kind).toBe('entry');
    if (decoded.kind === 'entry') {
      expect(decoded.entry).toMatchObject({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        isSidechain: false,
      });
    }
  });

  // 【補足】知らない type の行は 'unknown' として報告される（新しいバージョンが書いた行を古い版が読む場合など）。
  it('flags unknown entry types', () => {
    const line = '{"type":"unknown-type","x":1}';
    const decoded = decodeTranscriptLine(line);
    expect(decoded.kind).toBe('unknown');
  });

  // 【補足】JSON として解析できない行は 'malformed'（書き込み途中でのクラッシュによる途切れた行など）。
  it('flags malformed JSON', () => {
    const line = '{not json';
    const decoded = decodeTranscriptLine(line);
    expect(decoded.kind).toBe('malformed');
  });
});
