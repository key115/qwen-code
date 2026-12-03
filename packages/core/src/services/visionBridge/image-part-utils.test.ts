/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: image-part-utils.ts（Vision Bridge 用の Part 配列
// ユーティリティ）の単体テスト。画像 Part の判定・分割・サイズ検査・テキスト抽出・
// 画像からテキストへの置換が仕様どおりかを、モックを使わず純粋関数として検証する。
// 対象関数は vision-bridge-service.ts（runVisionBridge）や tool-result-vision-bridge.ts
// から使われるため、ここが壊れると「テキスト専用モデルに画像を渡す前の変換」全体が
// 誤動作する。
import { describe, it, expect } from 'vitest';
import type { Part } from '@google/genai';
import {
  collectText,
  hasImageParts,
  isImagePart,
  normalizeParts,
  replaceImagesWithText,
  splitImageParts,
  isUsableImagePart,
} from './image-part-utils.js';

// 【補足】共通のテスト用フィクスチャ。data の 'aGVsbG8=' は "hello" を base64 化した
// 短いダミー値。画像（image/png）・音声（audio/mpeg）・テキストの 3 種を用意し、
// 「inlineData なら何でも画像扱いしない」ことを確かめるのに使う。
const imagePart: Part = {
  inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' },
};
const audioPart: Part = {
  inlineData: { mimeType: 'audio/mpeg', data: 'aGVsbG8=' },
};
const textPart: Part = { text: 'hello' };

// 【補足】normalizeParts: PartListUnion（文字列 / 単一 Part / 混在配列のユニオン型）を
// Part[] にそろえる関数。3 つの入力形それぞれが正しく配列化されることを確認する。
describe('normalizeParts', () => {
  it('wraps a bare string as a text part', () => {
    expect(normalizeParts('hi')).toEqual([{ text: 'hi' }]);
  });

  it('wraps a single Part into an array', () => {
    expect(normalizeParts(imagePart)).toEqual([imagePart]);
  });

  it('normalizes a mixed array of strings and parts', () => {
    expect(normalizeParts(['a', imagePart])).toEqual([
      { text: 'a' },
      imagePart,
    ]);
  });
});

// 【補足】isImagePart: MIME タイプが image/ で始まり、data が空でない inlineData だけを
// 画像とみなすことを検証する。音声などを誤って画像モデルに送らないための境界条件。
describe('isImagePart', () => {
  it('accepts an inline image with data', () => {
    expect(isImagePart(imagePart)).toBe(true);
  });

  it('rejects non-image inlineData (audio)', () => {
    expect(isImagePart(audioPart)).toBe(false);
  });

  it('rejects an image part with empty data', () => {
    expect(
      isImagePart({ inlineData: { mimeType: 'image/png', data: '' } }),
    ).toBe(false);
  });

  it('rejects a text part', () => {
    expect(isImagePart(textPart)).toBe(false);
  });
});

// 【補足】hasImageParts: 入力に画像が 1 つでも含まれるかの判定。Vision Bridge を
// 起動すべきかの入口判定に使われるため、文字列入力（画像なし）と混在配列の両方を見る。
describe('hasImageParts', () => {
  it('is false for a plain string', () => {
    expect(hasImageParts('no images here')).toBe(false);
  });

  it('is true when an image part is present', () => {
    expect(hasImageParts([textPart, imagePart])).toBe(true);
  });
});

// 【補足】splitImageParts: 画像と非画像に振り分け、各グループ内で元の順序を保つことを確認。
// 音声 Part は「非画像」側に入るのがポイント。
describe('splitImageParts', () => {
  it('separates image and non-image parts preserving order', () => {
    const { imageParts, nonImageParts } = splitImageParts([
      textPart,
      imagePart,
      audioPart,
    ]);
    expect(imageParts).toEqual([imagePart]);
    expect(nonImageParts).toEqual([textPart, audioPart]);
  });
});

// 【補足】isUsableImagePart: 画像として送れるか（データが空でなく、base64 長が
// VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES ≒ 9.9 MiB 以下か）を検証する。
describe('isUsableImagePart', () => {
  it('accepts a valid image', () => {
    expect(isUsableImagePart(imagePart)).toBe(true);
  });

  it('rejects empty data', () => {
    expect(
      isUsableImagePart({ inlineData: { mimeType: 'image/png', data: '' } }),
    ).toBe(false);
  });

  it('rejects oversized data', () => {
    // 【補足】上限（約 9.9 MiB）を確実に超える 11 MiB の文字列で、サイズ超過が弾かれることを見る。
    const huge = 'a'.repeat(11 * 1024 * 1024);
    expect(
      isUsableImagePart({ inlineData: { mimeType: 'image/png', data: huge } }),
    ).toBe(false);
  });
});

// 【補足】collectText: Part 配列からテキストだけを改行で連結し前後の空白を除く。
// 画像モデルの応答（文字起こし結果）を取り出す用途を想定している。
describe('collectText', () => {
  it('joins and trims text from parts, ignoring non-text', () => {
    expect(collectText([textPart, imagePart, { text: 'world' }])).toBe(
      'hello\nworld',
    );
  });

  it('returns empty string when there is no text', () => {
    expect(collectText([imagePart])).toBe('');
  });
});

// 【補足】replaceImagesWithText: 画像 Part を文字起こしテキストに置き換える。
// 置換位置（元の画像の位置）・画像が複数ある場合の扱い（最初の位置に 1 つだけ入れ、
// 残りは削除）・画像がない場合（末尾に追記）の 3 パターンを検証する。
// 位置がずれると「どのファイルの内容か」という文脈がモデルに伝わらなくなる。
describe('replaceImagesWithText', () => {
  it('replaces the image in place, keeping surrounding parts in order', () => {
    // Mirrors the real shape: a "Content from <file>:" prefix, the image, then
    // trailing text. The transcript must land between them, not at the end.
    //
    // 日本語
    // 実際のデータ形状を再現している: 「Content from <file>:」という前置き、画像、
    // その後ろのテキスト。文字起こし結果は末尾ではなく、両者の間（画像があった位置）に入る必要がある。
    expect(
      replaceImagesWithText(
        [{ text: 'Content from a.png:' }, imagePart, { text: 'trailer' }],
        'TRANSCRIPT',
      ),
    ).toEqual([
      { text: 'Content from a.png:' },
      { text: 'TRANSCRIPT' },
      { text: 'trailer' },
    ]);
  });

  it('collapses multiple images into the first slot and drops the rest', () => {
    expect(
      replaceImagesWithText(['p', imagePart, 'q', imagePart], 'T'),
    ).toEqual([{ text: 'p' }, { text: 'T' }, { text: 'q' }]);
  });

  it('appends the text when there is no image part', () => {
    expect(replaceImagesWithText(['just text'], 'T')).toEqual([
      { text: 'just text' },
      { text: 'T' },
    ]);
  });
});
