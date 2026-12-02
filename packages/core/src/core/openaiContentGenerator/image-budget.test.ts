/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./image-budget.ts の evictOldestImagesBeyondCap（1 リクエスト内の
// 画像パート数に上限を設け、古い画像からテキストのプレースホルダーに置き換える関数）の単体テスト。
// この関数は ./converter.ts の Gemini→OpenAI メッセージ変換の最終段で呼ばれ、
// qwen-omni の「画像は最大 256 枚」制限による回復不能な 400 エラーを防ぐ。
// ここでは上限以下なら無変更・古い順に追い出す・video_url は対象外・文字列 content を許容・
// 既定上限が 256 未満、の各性質を確認する。

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import {
  DEFAULT_MAX_REQUEST_IMAGES,
  evictOldestImagesBeyondCap,
} from './image-budget.js';

type Message = OpenAI.Chat.ChatCompletionMessageParam;

// 【補足】OpenAI 形式のコンテンツパートを作る小さなヘルパー。`as const` で type を文字列リテラル型
// （'image_url' / 'text'）に固定し、SDK のユニオン型に代入できるようにしている。
const img = (url: string) => ({
  type: 'image_url' as const,
  image_url: { url },
});
const txt = (text: string) => ({ type: 'text' as const, text });

// 【補足】先頭に 'look' というテキストパート、続いて指定 URL の画像パートを並べた user メッセージを作る。
function userWithImages(urls: string[]): Message {
  return { role: 'user', content: [txt('look'), ...urls.map(img)] } as Message;
}

// 【補足】メッセージ配列全体に残っている image_url パートの数を数える検証用ヘルパー。
// content が文字列のメッセージ（Array.isArray が false）は画像を持たないので飛ばす。
function countImages(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      for (const p of m.content)
        if ((p as { type?: string }).type === 'image_url') n++;
    }
  }
  return n;
}

describe('evictOldestImagesBeyondCap', () => {
  // 【補足】画像数が上限以下なら何も追い出さず（戻り値 0）、画像もそのまま残ることを確認する。
  it('leaves a request under the cap untouched', () => {
    const messages = [userWithImages(['a', 'b', 'c'])];
    const evicted = evictOldestImagesBeyondCap(messages, 10);
    expect(evicted).toBe(0);
    expect(countImages(messages)).toBe(3);
  });

  // 【補足】上限を超えたとき、配列の先頭側（＝時系列で古い側）から追い出し、最新の cap 枚が残ることを
  // 確認する。追い出した位置はテキストのプレースホルダーに置き換わり、パート数自体は減らない。
  it('evicts the oldest images and keeps the newest cap', () => {
    // Five images across two turns; cap 3 → evict the 2 oldest.
    // 2 ターンにまたがる 5 枚の画像、上限 3 → 最も古い 2 枚を追い出す。
    const messages = [
      userWithImages(['a', 'b', 'c']),
      userWithImages(['d', 'e']),
    ];
    const evicted = evictOldestImagesBeyondCap(messages, 3);
    expect(evicted).toBe(2);
    expect(countImages(messages)).toBe(3);
    // The two oldest (a, b) became placeholders; c, d, e survive.
    // 最も古い 2 枚（a, b）はプレースホルダーになり、c, d, e が残る。
    const urls = messages
      .flatMap((m) =>
        Array.isArray(m.content) ? (m.content as unknown[]) : [],
      )
      .filter((p) => (p as { type?: string }).type === 'image_url')
      .map((p) => (p as { image_url: { url: string } }).image_url.url);
    expect(urls).toEqual(['c', 'd', 'e']);
    // Evicted slots keep a text part (message stays well-formed).
    // 追い出した位置にはテキストパートが残る（メッセージの形式は正しいまま）。
    // 【補足】期待値 3 = 元からある 'look' テキスト 1 個 + プレースホルダー 2 個。
    const firstContent = messages[0].content as Array<{ type: string }>;
    expect(firstContent.filter((p) => p.type === 'text').length).toBe(3);
  });

  // 【補足】数える・追い出す対象は image_url だけで、video_url（モデルが要求した価値の高い動画クリップ）
  // は上限が 1 でも残ることを確認する。
  it('does not touch video_url parts', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          img('a'),
          img('b'),
          { type: 'video_url', video_url: { url: 'v' } },
        ],
      } as Message,
    ];
    const evicted = evictOldestImagesBeyondCap(messages, 1);
    expect(evicted).toBe(1);
    // video_url survives; one image remains.
    // video_url は残り、画像は 1 枚だけ残る。
    const kinds = (messages[0].content as Array<{ type: string }>).map(
      (p) => p.type,
    );
    expect(kinds.filter((k) => k === 'video_url').length).toBe(1);
    expect(kinds.filter((k) => k === 'image_url').length).toBe(1);
  });

  // 【補足】content が配列ではなく文字列のメッセージ（system プロンプト等）が混ざっていても
  // 例外を出さずに読み飛ばし、配列 content の画像だけを処理することを確認する。
  it('tolerates string-content messages', () => {
    const messages: Message[] = [
      { role: 'system', content: 'hi' } as Message,
      userWithImages(['a', 'b']),
    ];
    const evicted = evictOldestImagesBeyondCap(messages, 1);
    expect(evicted).toBe(1);
    expect(countImages(messages)).toBe(1);
  });

  // 【補足】cap 引数を省略したときの既定値が、qwen-omni の上限 256 より余裕を持った値であり、
  // 300 枚を渡すとちょうど DEFAULT_MAX_REQUEST_IMAGES 枚まで減ることを確認する。
  it('defaults the cap to the qwen-omni safety margin', () => {
    expect(DEFAULT_MAX_REQUEST_IMAGES).toBeLessThan(256);
    const messages = [
      userWithImages(Array.from({ length: 300 }, (_, i) => `f${i}`)),
    ];
    evictOldestImagesBeyondCap(messages);
    expect(countImages(messages)).toBe(DEFAULT_MAX_REQUEST_IMAGES);
  });
});
