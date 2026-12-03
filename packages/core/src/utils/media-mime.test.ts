/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  normalizeMediaMimeType,
  resolveAudioMimeAndFormat,
  stripBase64DataUriPrefix,
} from './media-mime.js';

// 【補足】このファイルの役割: media-mime.ts（音声・動画・画像の MIME タイプを正規化するユーティリティ）のテスト。
// 呼び出し元は core/openaiContentGenerator/converter.ts、core/openaiResponsesContentGenerator/
// responses-converter.ts など、Gemini 形式のメッセージを OpenAI 互換 API 形式へ変換する箇所。
// OpenAI 互換 API は音声を 'wav' / 'mp3' などの format 名で受け取るため、'audio/x-wav' のような
// 古い別名やパラメータ付き MIME を標準形にそろえる必要がある。
describe('mediaMime', () => {
  // 【補足】normalizeMediaMimeType のテーブル駆動テスト（[入力, 期待値]）。
  //   - 'x-' 付きの非標準な別名を標準名へ（audio/x-wav → audio/wav、audio/x-mp3 → audio/mpeg）
  //   - '; codecs=...' などのパラメータを除去、前後の空白除去、小文字化
  //   - 'constructor' / 'toString' は「別名の対応表をオブジェクトで引いたときに Object.prototype の
  //     メソッドが誤ってヒットしないか」の確認。単に小文字化された文字列が返るのが正しい
  //   - undefined / null は undefined
  // `null as unknown as string | undefined` は、型上は許されない null を無理やり渡すための型アサーション。
  it.each([
    ['audio/x-wav', 'audio/wav'],
    ['audio/x-wav; codecs=1', 'audio/wav'],
    [' AUDIO/WAVE ', 'audio/wav'],
    ['audio/vnd.wave', 'audio/wav'],
    ['audio/x-mp3', 'audio/mpeg'],
    ['audio/x-mpeg', 'audio/mpeg'],
    ['audio/mpeg3', 'audio/mpeg'],
    ['audio/x-ogg; codecs=opus', 'audio/ogg'],
    ['audio/x-flac', 'audio/flac'],
    ['audio/x-aac', 'audio/aac'],
    ['audio/x-m4a', 'audio/m4a'],
    ['audio/webm;codecs=opus', 'audio/webm'],
    ['VIDEO/WEBM; codecs="vp9,opus"', 'video/webm'],
    ['image/JPEG; charset=utf-8', 'image/jpeg'],
    ['constructor', 'constructor'],
    ['toString', 'tostring'],
    [undefined, undefined],
    [null as unknown as string | undefined, undefined],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeMediaMimeType(input)).toBe(expected);
  });

  // 【補足】resolveAudioMimeAndFormat: 音声 MIME から標準 MIME と format 名（'wav', 'mp3' など）の組を返す。
  // 'constructor' / 'toString' のようなプロトタイプ上の名前や、音声でない 'image/png' は undefined になること。
  // プロトタイプ参照を防がないと、対応表 obj['constructor'] が関数を返して不正な format を API に送ってしまう。
  it('resolves canonical audio MIME and format safely without prototype lookups', () => {
    expect(resolveAudioMimeAndFormat('audio/x-wav; codecs=1')).toEqual({
      mimeType: 'audio/wav',
      format: 'wav',
    });
    expect(resolveAudioMimeAndFormat('audio/webm;codecs=opus')).toEqual({
      mimeType: 'audio/webm',
      format: 'webm',
    });
    expect(resolveAudioMimeAndFormat('audio/x-mp3')).toEqual({
      mimeType: 'audio/mpeg',
      format: 'mp3',
    });
    expect(resolveAudioMimeAndFormat('audio/x-mpeg')).toEqual({
      mimeType: 'audio/mpeg',
      format: 'mp3',
    });
    expect(resolveAudioMimeAndFormat('audio/mpeg3')).toEqual({
      mimeType: 'audio/mpeg',
      format: 'mp3',
    });
    expect(resolveAudioMimeAndFormat('audio/x-ogg; codecs=opus')).toEqual({
      mimeType: 'audio/ogg',
      format: 'ogg',
    });
    expect(resolveAudioMimeAndFormat('constructor')).toBeUndefined();
    expect(resolveAudioMimeAndFormat('toString')).toBeUndefined();
    expect(resolveAudioMimeAndFormat('image/png')).toBeUndefined();
  });

  // 【補足】stripBase64DataUriPrefix: 'data:audio/wav;base64,XXXX' 形式の Data URI から
  // 先頭の 'data:...;base64,' を取り除き、Base64 本体だけを返す。'DATA:' の大文字、charset などの追加パラメータ、
  // RFC 2397 で認められている MIME 省略形（'data:;base64,'）にも対応し、元から生の Base64 ならそのまま返すこと。
  it('strips base64 data URI prefixes including RFC 2397 empty-MIME and preserves raw base64', () => {
    expect(stripBase64DataUriPrefix('data:audio/wav;base64,UklGRg==')).toBe(
      'UklGRg==',
    );
    expect(
      stripBase64DataUriPrefix('DATA:audio/mpeg;charset=utf-8;base64,SUQz'),
    ).toBe('SUQz');
    expect(stripBase64DataUriPrefix('data:;base64,UklGRg==')).toBe('UklGRg==');
    expect(stripBase64DataUriPrefix('UklGRg==')).toBe('UklGRg==');
  });
});
