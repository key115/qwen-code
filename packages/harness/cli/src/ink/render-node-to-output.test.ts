/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import type { StyledSegment } from './squash-text-nodes.js';
import {
  applyStylesToWrappedText,
  buildCharToSegmentMap,
} from './render-node-to-output.js';

// 【補足】このファイルの役割: render-node-to-output.ts の applyStylesToWrappedText() のテスト。
// この関数は、折り返し済みのプレーンテキスト（wrapped）に、折り返し前の区間（StyledSegment: 文字列＋色＋リンク）ごとの
// スタイルとハイパーリンク（OSC 8）を、文字位置の対応をたどって付け直す。折り返しで空白が消える／残ると
// 文字位置がずれるため、どちらの場合でもスタイルとリンク範囲が正しい文字に付くことを検証する。
const SESSION_URL =
  'https://example.com/agents/session/qs_01kz87vg4wzd4878em4hhzm3x3';

// Mirrors what InfoMessage produces for the /remote-control banner: leading
// indent, prose, the space before the link, then the link itself.
// /remote-control のバナーで InfoMessage が生成する並びに合わせる。
// 先頭のインデント、説明文、リンクの前の空白、最後にリンク本体が続く。
const segments: StyledSegment[] = [
  { text: '    ', styles: { color: '#73b78e' } },
  { text: 'Scan the QR or visit:', styles: { color: '#73b78e' } },
  { text: ' ', styles: { color: '#73b78e' } },
  {
    text: SESSION_URL,
    styles: { color: '#6ad86c', underline: true },
    hyperlink: SESSION_URL,
  },
];

// 【補足】全区間を連結した折り返し前の文字列と、色指定（SGR、ESC[...m）を取り除くヘルパー。
const plainText = segments.map((segment) => segment.text).join('');

function stripSgr(value: string): string {
  return value.replace(/\u001B\[[0-9;]*m/g, '');
}

// 【補足】折り返し済み文字列にスタイルを付け直し、行ごとに分割して返すテスト用ラッパー。
// buildCharToSegmentMap() は「元の文字列の各文字がどの区間に属するか」の対応表を作る。
function styleWrapped(
  wrapped: string,
  styledSegments: StyledSegment[] = segments,
  original: string = plainText,
): string[] {
  return applyStylesToWrappedText(
    wrapped,
    styledSegments,
    buildCharToSegmentMap(styledSegments),
    original,
    false,
  ).split('\n');
}

/** Text covered by the OSC 8 hyperlink on the given styled line. */
// 指定した装飾付きの行で OSC 8 のリンク範囲に入るテキスト。
function hyperlinkText(styledLine: string): string | undefined {
  const match = /\u001B]8;;[^\u0007]*\u0007([\s\S]*?)\u001B]8;;\u0007/.exec(
    styledLine,
  );
  return match ? stripSgr(match[1]!) : undefined;
}

describe('applyStylesToWrappedText', () => {
  // 【補足】折り返し位置の空白が 1 行目の末尾に残る場合でも、2 行目の URL 全体がリンクになること。
  it('links the whole URL when the wrap keeps the break-point space', () => {
    const lines = styleWrapped(`    Scan the QR or visit: \n${SESSION_URL}`);

    expect(hyperlinkText(lines[1]!)).toBe(SESSION_URL);
  });

  it('links the whole URL when the wrap swallowed the break-point space', () => {
    // Regression for the /remote-control banner: a wrap implementation that
    // drops the space it breaks on used to shift the continuation line by one
    // character, leaving the leading `h` outside the OSC 8 range so the
    // clickable text became `ttps://…`.
    // /remote-control バナーの回帰テスト。
    // 折り返し位置の空白を捨てる実装では続きの行が 1 文字ずれ、先頭の h が OSC 8 の範囲から外れて、クリックできる部分が「ttps://…」になっていた。
    const lines = styleWrapped(`    Scan the QR or visit:\n${SESSION_URL}`);

    expect(hyperlinkText(lines[1]!)).toBe(SESSION_URL);
    expect(stripSgr(lines[1]!).startsWith('\u001B]8;;')).toBe(true);
  });

  // 【補足】空白を保持して折り返した（空白 3 つが行末 2 つ＋次行先頭 1 つに分かれた）場合も、
  // 文字が欠けたり区間の境界（赤 → 青）がずれたりしないこと。
  it('keeps segment boundaries when wrapping preserves whitespace', () => {
    const boundarySegments: StyledSegment[] = [
      { text: 'AAAA', styles: { color: '#ff0000' } },
      { text: '   ', styles: { color: '#ff0000' } },
      { text: 'BBBB', styles: { color: '#0000ff' } },
    ];
    const boundaryPlain = boundarySegments
      .map((segment) => segment.text)
      .join('');
    const lines = styleWrapped(
      'AAAA  \n BBBB',
      boundarySegments,
      boundaryPlain,
    );

    expect(lines.map(stripSgr)).toEqual(['AAAA  ', ' BBBB']);
  });
});
