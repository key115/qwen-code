/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  attachmentUriForName,
  daemonPromptImageToBlob,
  toDaemonPromptContent,
} from './promptContent.js';

// 【補足】このファイルの役割: promptContent.ts（ユーザー入力のテキスト・画像・添付ファイルを、
// daemon に送る ACP のコンテンツブロック配列 text / image / resource に変換する処理）のユニットテスト。
// actions.ts のプロンプト送信で使われる変換なので、ブロックの順序・本文中の添付トークン
// （`@attachment:///...`）・画像 MIME の別名（mimeType / media_type）の正規化が、daemon 側
// （LLM に渡すプロンプト組み立て・トランスクリプト表示）の期待どおりになっていることを固定する。
// 純粋な変換関数なのでモックは使わない。
describe('attachmentUriForName', () => {
  // 【補足】空白などは encodeURIComponent でエンコードされる（括弧はエンコード対象外なのでそのまま）。
  it('uses the encoded file name as the attachment id', () => {
    expect(attachmentUriForName('my file (1).json')).toBe(
      'attachment:///my%20file%20(1).json',
    );
  });
});

// 【補足】Base64 画像を Blob（添付アップロード用のバイナリ）に変換する処理のテスト。
describe('daemonPromptImageToBlob', () => {
  // 【補足】'AQID' は バイト列 [1, 2, 3] の Base64。Blob の MIME タイプも引き継がれることを確認する。
  it('decodes raw base64 image data', async () => {
    const blob = daemonPromptImageToBlob({
      data: 'AQID',
      mimeType: 'image/png',
    });

    expect(blob.type).toBe('image/png');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      Uint8Array.of(1, 2, 3),
    );
  });

  // 【補足】`data:image/jpeg;base64,` という data URL の接頭辞は取り除いてからデコードする。
  // MIME はスネークケースの別名 media_type からも読めること（'BAUG' = [4, 5, 6]）。
  it('strips a data URI prefix before decoding', async () => {
    const blob = daemonPromptImageToBlob({
      data: 'data:image/jpeg;base64,BAUG',
      media_type: 'image/jpeg',
    });

    expect(blob.type).toBe('image/jpeg');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      Uint8Array.of(4, 5, 6),
    );
  });
});

// 【補足】toDaemonPromptContent(テキスト, 画像[], ファイル[]) のテスト。
// 戻り値は常に先頭が text ブロックで、その後に image、最後に resource（ファイル）が並ぶ。
describe('toDaemonPromptContent', () => {
  it('keeps text prompts as the first daemon content block', () => {
    expect(toDaemonPromptContent('hello')).toEqual([
      { type: 'text', text: 'hello' },
    ]);
  });

  // 【補足】テキスト内容（text）を持たない添付（ここでは Blob だけの PDF）はインラインで送れないため
  // 例外にする。黙って落とすと、ユーザーは添付したつもりなのに LLM には届かない事故になる。
  it('rejects file resources whose content is unavailable', () => {
    expect(() =>
      toDaemonPromptContent(
        'check',
        [],
        [{ name: 'report.pdf', data: new Blob(['pdf']) }],
      ),
    ).toThrow('File attachment content is unavailable: report.pdf');
  });

  // 【補足】画像の MIME が mimeType / media_type のどちらで来ても、daemon 側の正式なキー
  // mimeType に揃えた image ブロックになる。
  it('normalizes image aliases into daemon image content blocks', () => {
    expect(
      toDaemonPromptContent('look', [
        { data: 'a', mimeType: 'image/png' },
        { data: 'b', media_type: 'image/jpeg' },
      ]),
    ).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'a', mimeType: 'image/png' },
      { type: 'image', data: 'b', mimeType: 'image/jpeg' },
    ]);
  });

  // 【補足】本文が空で画像だけのプロンプトでも、空の text ブロックを先頭に置く（形を一定に保つ）。
  // BMP のような珍しい形式も変換時に弾いたり変えたりしない。
  it('preserves an image-only BMP prompt as canonical daemon content', () => {
    expect(
      toDaemonPromptContent('', [{ data: 'Qk0=', mimeType: 'image/bmp' }]),
    ).toEqual([
      { type: 'text', text: '' },
      { type: 'image', data: 'Qk0=', mimeType: 'image/bmp' },
    ]);
  });

  // 【補足】テキストファイルは resource ブロック（uri・mimeType・本文）として埋め込み、さらに本文末尾に
  // 空行を挟んで `@attachment:///app.log` トークンを追記する。トークンはトランスクリプト上で
  // 「どこにどの添付があったか」を示し、resource の uri と対応づけるための目印。
  it('embeds text files as resource blocks with transcript tokens', () => {
    expect(
      toDaemonPromptContent(
        'check this',
        [],
        [{ name: 'app.log', text: 'line1\nline2', media_type: 'text/plain' }],
      ),
    ).toEqual([
      {
        type: 'text',
        text: 'check this\n\n@attachment:///app.log',
      },
      {
        type: 'resource',
        resource: {
          uri: 'attachment:///app.log',
          mimeType: 'text/plain',
          text: 'line1\nline2',
        },
      },
    ]);
  });

  // 【補足】複数ファイルのトークンは改行区切りで並び、各トークンは対応する resource の uri と完全一致する。
  // mimeType を指定しなかったファイルの resource には mimeType キー自体が付かない。
  it('keeps the token identical to the resource uri and joins multiple files', () => {
    const content = toDaemonPromptContent(
      'look',
      [],
      [
        { name: 'a.log', text: 'aaa' },
        { name: 'b.md', text: 'bbb', mimeType: 'text/markdown' },
      ],
    );
    expect(content[0]).toEqual({
      type: 'text',
      text: 'look\n\n@attachment:///a.log\n@attachment:///b.md',
    });
    expect(content[1]).toEqual({
      type: 'resource',
      resource: { uri: 'attachment:///a.log', text: 'aaa' },
    });
    expect(content[2]).toEqual({
      type: 'resource',
      resource: {
        uri: 'attachment:///b.md',
        mimeType: 'text/markdown',
        text: 'bbb',
      },
    });
  });

  // 【補足】`/review` のようなスラッシュコマンドは本文を書き換えるとコマンドとして解釈できなくなるため
  // トークンは追記しない。ただし添付ファイル自体（resource）は送る。
  it('omits token lines for slash commands while still sending resources', () => {
    expect(
      toDaemonPromptContent('/review', [], [{ name: 'app.log', text: 'x' }]),
    ).toEqual([
      { type: 'text', text: '/review' },
      {
        type: 'resource',
        resource: { uri: 'attachment:///app.log', text: 'x' },
      },
    ]);
  });

  // 【補足】本文が空なら、先頭の空行なしでトークンだけを text ブロックにする。
  it('uses bare tokens as the text block when the prompt is file-only', () => {
    expect(
      toDaemonPromptContent('', [], [{ name: 'app.log', text: 'x' }])[0],
    ).toEqual({ type: 'text', text: '@attachment:///app.log' });
  });

  // 【補足】ブロック順序は text → image → resource で固定。
  it('orders text, images, then files', () => {
    expect(
      toDaemonPromptContent(
        'both',
        [{ data: 'a', mimeType: 'image/png' }],
        [{ name: 'app.log', text: 'x' }],
      ),
    ).toEqual([
      { type: 'text', text: 'both\n\n@attachment:///app.log' },
      { type: 'image', data: 'a', mimeType: 'image/png' },
      {
        type: 'resource',
        resource: { uri: 'attachment:///app.log', text: 'x' },
      },
    ]);
  });
});
