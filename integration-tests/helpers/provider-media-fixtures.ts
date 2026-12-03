/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロバイダーへのメディア（画像・PDF）送信ゲートで使うテスト用ファイルを
// その場で生成する。外部ファイルに頼らず、8x6 ピクセルの実画像（sharp で生成）と、最小構成の PDF を
// 手組みで作る。呼び出し元: hosted-provider-media-driver.ts（各ケースの添付ファイル生成）、
// provider-media-fixtures.node-test.ts（生成物が実際にデコード／Poppler 処理できるかの検証）。
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';

// 【補足】メディアゲートのケース名一覧。画像 4 形式、PDF の扱い 3 種（ネイティブ送信・テキスト抽出・
// ページ描画）、画像無効・画像欠落・PDF サイズ超過、および start/execute 段階で応答が失われるケース。
// `as const` を付けると要素が文字列リテラル型の readonly タプルになり、下の MediaCase 型
// （`(typeof MEDIA_CASES)[number]` = 各要素のユニオン型）を配列から導出できる（Java の enum に近い使い方）。
export const MEDIA_CASES = [
  'png',
  'jpeg',
  'webp',
  'gif',
  'native-pdf',
  'pdf-text',
  'pdf-render',
  'image-disabled',
  'image-missing',
  'pdf-too-large',
  'lost-start',
  'lost-execute',
] as const;

export type MediaCase = (typeof MEDIA_CASES)[number];

// 【補足】1 ページの最小 PDF を生成する。text=true ならページにテキスト "provider media text proof" を描く
// （pdftotext で抽出可能）、false なら 8x6 の画像だけを描く（テキスト抽出は空になり、描画経路が必要になる）。
// 手順: 6 個のオブジェクト（Catalog, Pages, Page, Contents, Font, Image）を並べ、各オブジェクトの
// バイトオフセットを記録して xref（相互参照表）と trailer を書く。padding は %%EOF の後ろに付ける
// コメント行のバイト数で、ファイルサイズだけを調整する（サイズ上限の境界テスト用）。
export function pdfFixture(text: boolean, padding = 0): Buffer {
  const stream = text
    ? Buffer.from('BT /F1 4 Tf 5 20 Td (provider media text proof) Tj ET')
    : Buffer.from('q 72 0 0 54 0 0 cm /Im1 Do Q');
  const image = deflateSync(Buffer.alloc(8 * 6 * 3, 93));
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 54] ' +
        '/Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> ' +
        '/Contents 4 0 R >>',
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream'),
    ]),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.concat([
      Buffer.from(
        '<< /Type /XObject /Subtype /Image /Width 8 /Height 6 ' +
          '/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode ' +
          `/Length ${image.length} >>\nstream\n`,
      ),
      image,
      Buffer.from('\nendstream'),
    ]),
  ];
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  let size = chunks[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(size);
    const chunk = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      object,
      Buffer.from('\nendobj\n'),
    ]);
    chunks.push(chunk);
    size += chunk.length;
  }
  chunks.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets
          .slice(1)
          .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
          .join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
        `startxref\n${size}\n%%EOF\n` +
        (padding ? '%' + 'p'.repeat(padding) + '\n' : ''),
    ),
  );
  return Buffer.concat(chunks);
}

// 【補足】ケース名からファイル名・MIME・バイト列を作る。PDF 系（と lost-execute）は PDF を返し、
// サイズを pdf-too-large は約 600 KiB、native-pdf / lost-execute は約 560 KiB に水増しする
// （node-test 側で 576 KiB を境に上限超過/未満になることを確認している）。それ以外は sharp で画像を生成する。
// replacement=true は「同じファイルの差し替え版」で、PDF は 17 バイト多く、画像は色を変えて内容を変える
// （差し替え後に古い内容がキャッシュから使われないことの検証用）。
export async function mediaFixture(name: MediaCase, replacement = false) {
  if (name.includes('pdf') || name === 'lost-execute') {
    return {
      filename: 'proof.pdf',
      mime: 'application/pdf',
      bytes: pdfFixture(
        name === 'pdf-text',
        (name === 'pdf-too-large'
          ? 600 * 1024
          : name === 'native-pdf' || name === 'lost-execute'
            ? 560 * 1024
            : 0) + (replacement ? 17 : 0),
      ),
    };
  }
  const format = ['jpeg', 'webp', 'gif'].includes(name) ? name : 'png';
  const bytes = await sharp({
    create: {
      width: 8,
      height: 6,
      channels: 3,
      background: replacement ? '#ed2161' : '#2161ed',
    },
  })
    .toFormat(format as 'png' | 'jpeg' | 'webp' | 'gif')
    .toBuffer();
  return { filename: `proof.${format}`, mime: `image/${format}`, bytes };
}
