/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM が生成したセッションタイトル文字列を「表示に使える形」に
// 正規化する純粋関数群。空白の圧縮、前後の引用符除去、文字数上限・単語数上限での切り詰めを行う。
// 主な呼び出し元は packages/harness/core/src/services/sessionTitleService.ts
// （LLM 応答から取り出したタイトルを normalizeGeneratedSessionTitle() に通す）。
// LLM は余計な引用符や長すぎる文を返しがちなので、この正規化が無いと UI のタイトル表示が崩れる。

// 【補足】タイトルの既定の最大文字数。
export const DEFAULT_SESSION_TITLE_MAX_CHARS = 80;

// 【補足】単語区切り用のセグメンタ（Intl.Segmenter）。ロケール 'und'（未指定）で単語単位に分割する。
// 日本語・中国語のようにスペースで区切らない言語でも単語境界を判定できるのが利点。
// 古い実行環境では Intl.Segmenter が無いことがあるため、その場合は null にして下の正規表現で代替する。
const wordSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('und', { granularity: 'word' })
    : null;

// 【補足】連続空白を 1 つにまとめ、前後の引用符（" や '）を取り除き、maxChars に収める。
// 切り詰めるときは、上限の 75% より後ろに空白があればそこで切って単語の途中切断を避ける。
// 例: maxChars=20 で 16 文字目より後ろに空白があれば、その空白の手前までを返す。
function sanitizeTitle(raw: string, maxChars: number): string {
  const collapsed = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  const hard = collapsed.slice(0, maxChars);
  const lastSpace = hard.lastIndexOf(' ');
  if (lastSpace > maxChars * 0.75) {
    return hard.slice(0, lastSpace).trim();
  }
  return hard.trim();
}

// 【補足】タイトルを maxWords 語以内に切り詰める（maxWords 未指定・0 なら何もしない）。
// 1. Intl.Segmenter が使えれば、単語らしい部分（isWordLike）を数え、maxWords を超えた時点で
//    maxWords 語目の末尾までで切る。単語が 1 つ以上見つかればそこで終了。
// 2. Segmenter が無い、または単語が 1 つも見つからなかった場合は、英数字（ハイフン・アポストロフィ
//    連結を含む）の正規表現で数え、maxWords 語目の末尾で切る。
function limitTitleWords(
  title: string,
  maxWords: number | undefined,
): string {
  if (!maxWords) {
    return title;
  }

  if (wordSegmenter) {
    const wordSegments: Array<{ index: number; segment: string }> = [];
    for (const part of wordSegmenter.segment(title)) {
      if (!part.isWordLike) {
        continue;
      }
      wordSegments.push({
        index: part.index,
        segment: part.segment,
      });
      if (wordSegments.length > maxWords) {
        const cutoff = wordSegments[maxWords - 1];
        return title.slice(0, cutoff.index + cutoff.segment.length).trim();
      }
    }
    if (wordSegments.length > 0) {
      return title;
    }
  }

  let seen = 0;
  let endIndex = title.length;
  const wordPattern = /[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g;
  for (const match of title.matchAll(wordPattern)) {
    seen++;
    if (seen === maxWords) {
      endIndex = (match.index ?? 0) + match[0].length;
      break;
    }
  }
  return title.slice(0, endIndex).trim();
}

// 【補足】正規化オプション。maxChars 省略時は 80 文字、maxWords 省略時は単語数制限なし。
export interface NormalizeGeneratedSessionTitleOptions {
  maxChars?: number;
  maxWords?: number;
}

// 【補足】LLM 出力（型が不明なので unknown で受ける）をタイトルとして正規化する公開関数。
// 文字列でない・空・正規化後に空になった場合は null を返し、呼び出し側は「タイトル無し」と扱う。
// unknown は Java の Object に近いが、typeof などで型を確認するまでメソッドを呼べない安全な型。
export function normalizeGeneratedSessionTitle(
  raw: unknown,
  options: NormalizeGeneratedSessionTitleOptions = {},
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const sanitized = limitTitleWords(
    sanitizeTitle(
      trimmed,
      options.maxChars ?? DEFAULT_SESSION_TITLE_MAX_CHARS,
    ),
    options.maxWords,
  );
  return sanitized || null;
}
