/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  extensionForMimeType,
  formatByteSize,
  isBinaryContentType,
  looksLikeText,
  persistBinaryContent,
  sniffFileKind,
} from './binary-content.js';

// 【補足】このファイルの役割: binary-content.ts（取得したレスポンス本文がバイナリかテキストか、
// 実際は何の形式かを判定し、バイナリならディスクへ保存するユーティリティ群）の単体テスト。
// 主な利用元は packages/core/src/tools/web-fetch.ts（Web 取得ツール）。バイナリを誤ってテキストとして
// LLM に渡すと文字化けした大量のトークンを消費し、逆にテキストをバイナリ扱いすると内容が読めなくなるため、
// Content-Type・マジックバイト（ファイル先頭の識別用バイト列）・ファイル名の各判定経路を網羅的に検証している。
// it.each は入力と期待値の表を使ったパラメータ化テスト（JUnit の @ParameterizedTest に相当）。

// 【補足】Content-Type だけでバイナリか判定する。text/* や JSON・XML・YAML 系、空文字はテキスト扱い（false）、
// PDF・ZIP・画像・音声・動画・Office 文書などはバイナリ扱い（true）。

describe('isBinaryContentType', () => {
  it.each([
    ['text/html', false],
    ['text/plain; charset=utf-8', false],
    ['text/markdown', false],
    ['application/json', false],
    ['application/vnd.api+json', false],
    ['application/xml', false],
    ['image/svg+xml', false],
    ['application/javascript', false],
    ['application/x-www-form-urlencoded', false],
    ['application/yaml', false],
    ['application/x-yaml', false],
    ['application/x-ndjson', false],
    ['application/toml', false],
    ['', false],
    ['application/wasm', true],
    ['application/vnd.ms-powerpoint', true],
    ['application/x-tar', true],
    ['application/x-rar-compressed', true],
    ['application/vnd.rar', true],
    ['application/java-archive', true],
    ['font/woff2', true],
    ['application/pdf', true],
    ['application/zip', true],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', true],
    ['application/octet-stream', true],
    ['image/png', true],
    ['audio/mpeg', true],
    ['video/mp4', true],
    ['application/vnd.oasis.opendocument.text', true],
  ])('%s → %s', (contentType, expected) => {
    expect(isBinaryContentType(contentType)).toBe(expected);
  });
});

// 【補足】本文の中身を見て実質テキストかを判定する。NUL バイト（0x00）を含むもの、
// UTF-8 として不正なバイト列（0x81 の連続）は false。日本語/中国語などのマルチバイト文字は true。
describe('looksLikeText', () => {
  it('accepts printable UTF-8, rejects NUL bytes and invalid sequences', () => {
    expect(looksLikeText(Buffer.from('plain text\nwith 中文 too\n'))).toBe(
      true,
    );
    expect(looksLikeText(Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
    expect(looksLikeText(Buffer.alloc(64, 0x81))).toBe(false);
  });
});

// 【補足】MIME タイプから保存時の拡張子を決める。`; charset=...` などのパラメーターは無視し、
// 未知の型や undefined は汎用の 'bin' にフォールバックする。
describe('extensionForMimeType', () => {
  it.each([
    ['application/pdf', 'pdf'],
    ['application/pdf; charset=binary', 'pdf'],
    [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'xlsx',
    ],
    ['image/jpeg', 'jpg'],
    ['application/vnd.ms-powerpoint', 'ppt'],
    ['application/x-gzip', 'gz'],
    ['application/x-tar', 'tar'],
    ['application/x-7z-compressed', '7z'],
    ['application/vnd.rar', 'rar'],
    ['application/wasm', 'wasm'],
    ['application/octet-stream', 'bin'],
    ['who/knows', 'bin'],
    [undefined, 'bin'],
  ])('%s → %s', (mimeType, expected) => {
    expect(extensionForMimeType(mimeType)).toBe(expected);
  });
});

// 【補足】バイナリを一時ディレクトリへ実際に書き込んで検証する（モックではなく本物のファイルシステムを使用）。
// beforeEach で mkdtempSync により一意な一時ディレクトリを作り、afterEach で丸ごと削除する。
describe('persistBinaryContent', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-content-test-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes raw bytes with a mime-derived extension', async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    const result = await persistBinaryContent(
      bytes,
      'pdf',
      dir,
      'webfetch-test-1',
    );
    expect(result).toEqual({
      filepath: path.join(dir, 'webfetch-test-1.pdf'),
      size: bytes.length,
      ext: 'pdf',
    });
    expect(fs.readFileSync(path.join(dir, 'webfetch-test-1.pdf'))).toEqual(
      bytes,
    );
  });

  // 【補足】保存ファイルは所有者のみ読み書き可能（0600）であること。取得した内容に機密情報が含まれうるため。
  // Windows は POSIX のパーミッションがないので skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'writes binary content mode 0600',
    async () => {
      await persistBinaryContent(
        Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]),
        'pdf',
        dir,
        'webfetch-test-1',
      );
      expect(
        fs.statSync(path.join(dir, 'webfetch-test-1.pdf')).mode & 0o777,
      ).toBe(0o600);
    },
  );

  it('creates the target directory when missing', async () => {
    const nested = path.join(dir, 'does', 'not', 'exist');
    const result = await persistBinaryContent(
      Buffer.from('x'),
      'bin',
      nested,
      'id',
    );
    expect('filepath' in result && result.filepath).toBe(
      path.join(nested, 'id.bin'),
    );
  });

  // 【補足】書き込み失敗時は例外を投げず { error } を返す契約。呼び出し側（web-fetch.ts）が
  // ツール結果としてエラー内容を LLM に返せるようにするため。
  it('returns an error instead of throwing on unwritable paths', async () => {
    const filePath = path.join(dir, 'occupied');
    fs.writeFileSync(filePath, 'a plain file, not a directory');
    const result = await persistBinaryContent(
      Buffer.from('x'),
      'bin',
      filePath, // dir path collides with an existing file （ディレクトリのパスが既存ファイルと衝突している）
      'id',
    );
    expect('error' in result).toBe(true);
  });
});

// 【補足】バイト数を人が読みやすい単位（bytes / KB / MB / GB）に整形する。小数点以下 .0 は省く。
describe('formatByteSize', () => {
  it.each([
    [0, '0 bytes'],
    [512, '512 bytes'],
    [1024, '1KB'],
    [1536, '1.5KB'],
    [10 * 1024 * 1024, '10MB'],
    [3 * 1024 * 1024 * 1024, '3GB'],
  ])('%d → %s', (bytes, expected) => {
    expect(formatByteSize(bytes)).toBe(expected);
  });
});

// 【補足】sniffFileKind: マジックバイト・Content-Disposition のファイル名・URL のパス・Content-Type を
// 組み合わせて実際のファイル形式を推定する。優先順位の概略:
// 1. マジックバイトが一致すればそれを採用（extensionSource: 'magic'）。
//    ただし ZIP は xlsx/pptx/jar などの「中身が ZIP の形式」があるため、ファイル名や Content-Type で細分化する。
// 2. ファイル名（Content-Disposition → URL の順）に既知の拡張子があれば採用（'name'）。
// 3. Content-Type の対応表（'mime'）、最後に 'bin'（'fallback'）。
describe('sniffFileKind', () => {
  const PDF = Buffer.from('%PDF-1.4 junk');
  const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
  const GZ = Buffer.from([0x1f, 0x8b, 0x08]);
  const TEXT = Buffer.from('plain old text');
  const URL = 'https://example.com/files/download';
  const OCTET = 'application/octet-stream';

  /** Named-field call; omitted headers are empty and the URL is generic. （名前付き引数風に呼ぶヘルパー。省略したヘッダーは空文字、URL は拡張子のない汎用 URL になる。） */
  const sniff = (
    bytes: Buffer,
    { contentType = '', contentDisposition = '', url = URL } = {},
  ) => sniffFileKind(bytes, contentType, contentDisposition, url);

  it('identifies PDFs by magic bytes regardless of content type', () => {
    expect(sniff(PDF, { contentType: OCTET })).toEqual({
      extension: 'pdf',
      mimeType: 'application/pdf',
      magicMatched: true,
      extensionSource: 'magic',
    });
  });

  it('refines ZIP magic to office extensions via Content-Disposition', () => {
    const kind = sniff(ZIP, {
      contentType: OCTET,
      contentDisposition: 'attachment; filename="report.xlsx"',
    });
    expect(kind.extension).toBe('xlsx');
    expect(kind.magicMatched).toBe(true);
  });

  it('refines ZIP magic to office extensions via URL path', () => {
    const kind = sniff(ZIP, {
      contentType: OCTET,
      url: 'https://example.com/deck.pptx',
    });
    expect(kind.extension).toBe('pptx');
  });

  it('falls back to zip for unrefined ZIP containers', () => {
    expect(sniff(ZIP).extension).toBe('zip');
  });

  it('refines ZIP magic via the declared Content-Type when names are generic', () => {
    // The default URL is a generic /files/download with no useful extension.
    // 既定の URL は汎用的な /files/download で、役に立つ拡張子を含まない。
    const kind = sniff(ZIP, {
      contentType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(kind.extension).toBe('xlsx');
  });

  it('reports how the extension was determined', () => {
    expect(
      sniff(TEXT, { contentDisposition: 'attachment; filename="fw.bin"' })
        .extensionSource,
    ).toBe('name');
    expect(
      sniff(TEXT, { contentType: 'application/pdf' }).extensionSource,
    ).toBe('mime');
    expect(sniff(TEXT).extensionSource).toBe('fallback');
  });

  it('identifies gzip by magic bytes', () => {
    expect(sniff(GZ).extension).toBe('gz');
  });

  it.each([
    // RAR4: Rar!\x1A\x07\x00 （RAR4 形式のマジックバイト）
    [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x33])],
    // RAR5: Rar!\x1A\x07\x01\x00 （RAR5 形式のマジックバイト）
    [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])],
  ])('identifies RAR archives by magic bytes', (bytes) => {
    expect(sniff(bytes, { contentType: OCTET })).toEqual({
      extension: 'rar',
      mimeType: 'application/vnd.rar',
      magicMatched: true,
      extensionSource: 'magic',
    });
  });

  it('refines ZIP magic to jar via filename or Content-Type', () => {
    const byName = sniff(ZIP, {
      contentType: OCTET,
      contentDisposition: 'attachment; filename="library.jar"',
    });
    expect(byName.extension).toBe('jar');
    expect(byName.magicMatched).toBe(true);
    // Every real JAR carries ZIP magic, so the java-archive mime mapping
    // must survive the ZIP refinement rather than degrade to .zip.
    // 日本語: 本物の JAR は必ず ZIP のマジックバイトを持つので、java-archive の MIME 対応付けは
    // ZIP の細分化処理を経ても .zip に格下げされず残らなければならない。
    const byMime = sniff(ZIP, { contentType: 'application/java-archive' });
    expect(byMime.extension).toBe('jar');
  });

  it.each([
    [Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), 'png', 'image/png'],
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), 'jpg', 'image/jpeg'],
    [Buffer.from('GIF89a....'), 'gif', 'image/gif'],
    [Buffer.from('RIFF\0\0\0\0WEBPVP8 '), 'webp', 'image/webp'],
  ])('identifies image magic bytes → %s', (bytes, ext, mime) => {
    const kind = sniff(bytes as Buffer);
    expect(kind.extension).toBe(ext);
    expect(kind.mimeType).toBe(mime);
    expect(kind.magicMatched).toBe(true);
  });

  // 【補足】RFC 5987 の `filename*=UTF-8''<名前>` 形式（非 ASCII ファイル名用のエンコード指定付き）も解釈できること。
  it('uses RFC 5987 filename* when present', () => {
    const kind = sniff(TEXT, {
      contentType: OCTET,
      contentDisposition: "attachment; filename*=UTF-8''r13031cp.pdf",
    });
    expect(kind.extension).toBe('pdf');
    expect(kind.magicMatched).toBe(false);
    // RFC 5987 allows a non-empty language tag between the quotes.
    // 日本語: RFC 5987 では引用符の間に空でない言語タグ（例: 'en'）を書いてもよい。
    expect(
      sniff(TEXT, {
        contentDisposition: "attachment; filename*=UTF-8'en'report.xlsx",
      }).extension,
    ).toBe('xlsx');
  });

  it('recognizes archive extensions from headerless URLs', () => {
    const kind = sniff(TEXT, { url: 'https://example.com/backup/archive.tar' });
    expect(kind.extension).toBe('tar');
    expect(kind.extensionSource).toBe('name');
  });

  it('uses the URL extension when headers say nothing', () => {
    const kind = sniff(TEXT, {
      contentType: OCTET,
      url: 'https://example.com/audio/track.mp3?sig=abc',
    });
    expect(kind.extension).toBe('mp3');
  });

  it('falls back to the content-type map, then bin', () => {
    expect(sniff(TEXT, { contentType: 'application/pdf' }).extension).toBe(
      'pdf',
    );
    expect(sniff(TEXT, { contentType: 'who/knows' }).extension).toBe('bin');
  });

  // 【補足】.exe のように既知の対応表にない拡張子は採用せず 'bin' にする（任意の拡張子で保存させないため）。
  it('ignores unknown extensions in filenames', () => {
    const kind = sniff(TEXT, {
      contentDisposition: 'attachment; filename="script.exe"',
    });
    expect(kind.extension).toBe('bin');
  });
});
