/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  boundSessionName,
  deriveSessionName,
  flattenPeerLabel,
  MAX_LABEL_CHARS,
  MAX_SESSION_NAME_CHARS,
  peerRef,
} from '../../../src/peer/label.js';

// 【補足】このファイルの役割: src/peer/label.ts（他セッションから受け取った名前・説明などの表示用正規化と、
// セッション名・参照 ID の生成）のテスト。他セッションが名乗る名前は信頼できない入力なので、
// 改行・制御文字・書式文字（ゼロ幅文字など）・双方向テキスト制御文字（U+202E など）を除いて 1 行にし、
// 長さを制限してから表示する。これによりターミナル表示の崩しや、別名への偽装を防ぐ。
// 長さは UTF-16 のコード単位ではなくコードポイント（Array.from で数える）で数え、
// 絵文字などのサロゲートペア（2 コード単位で 1 文字）を途中で切らないことも重要な検証点。

describe('labels', () => {
  // 【補足】改行・タブ・U+202E（右から左への上書き）・U+200B（ゼロ幅空白）などの見えない文字の並びは
  // 空白 1 つに置き換え、最後に前後の空白を除く（この例では末尾の U+202E/U+200B は trim で消える）。
  it('flattens control, format and bidirectional characters to one line', () => {
    expect(flattenPeerLabel('  voice\n\tbridge\u202e\u200b ')).toBe(
      'voice bridge',
    );
  });

  // 【補足】MAX_LABEL_CHARS（200）を超えたら切り詰め、末尾を省略記号「…」にする。
  it('caps a flattened label with an ellipsis', () => {
    const flattened = flattenPeerLabel('x'.repeat(500));
    expect(flattened).toHaveLength(MAX_LABEL_CHARS);
    expect(flattened.endsWith('…')).toBe(true);
  });

  // 【補足】登録簿に書くセッション名は MAX_SESSION_NAME_CHARS（40）コードポイントまで。末尾の 1 つは省略記号なので、
  // その直前（at(-2)）が欠けていない絵文字であることで、サロゲートペアを分断していないことを確かめる。空白だけなら空文字。
  it('bounds a record name in code points, never splitting a surrogate pair', () => {
    const name = boundSessionName('\u{1F600}'.repeat(60));
    const points = Array.from(name);
    expect(points).toHaveLength(MAX_SESSION_NAME_CHARS);
    expect(points.at(-2)).toBe('\u{1F600}');
    expect(boundSessionName(' \n ')).toBe('');
  });

  // 【補足】ref は sessionId の SHA-256 ハッシュ先頭 6 桁の 16 進数（同じ入力なら同じ値、違えば異なる値）。
  // 同名セッションを `名前 [ref]` で区別するために使う。
  it('derives a stable six-character ref from the session id', () => {
    expect(peerRef('abc')).toMatch(/^[0-9a-f]{6}$/);
    expect(peerRef('abc')).toBe(peerRef('abc'));
    expect(peerRef('abc')).not.toBe(peerRef('abd'));
  });

  // 【補足】名前が指定されないときの既定名は「作業ディレクトリ名の文字・数字・._- 以外をハイフンに置き換えたもの
  // + '-' + sessionId のハッシュ由来の 2 桁」（例: 'my project!' → 'my-project-xx'）。
  // ルート '/' のようにディレクトリ名が無い場合は 'session-xx'。
  it('derives a default name from the directory and the session id', () => {
    expect(deriveSessionName('/home/me/my project!', 'id')).toMatch(
      /^my-project-[0-9a-f]{2}$/,
    );
    expect(deriveSessionName('/', 'id')).toMatch(/^session-[0-9a-f]{2}$/);
  });
});

describe('labels — by category and by code point', () => {
  // 【補足】書式文字は個別の列挙ではなく Unicode の一般カテゴリー（Cf = Format）で判定するので、
  // タグ文字（U+E0041 など）、モンゴル語母音区切り（U+180E）、行間注釈制御（U+FFF9）のような
  // 見落とされがちな文字も空白に置き換えられること。
  it('collapses format characters by category, including blocks nobody lists', () => {
    expect(flattenPeerLabel('voice\u{E0041}\u{E0042}bridge')).toBe(
      'voice bridge',
    );
    expect(flattenPeerLabel('a\u180eb')).toBe('a b');
    expect(flattenPeerLabel('a\ufff9b')).toBe('a b');
  });

  // 【補足】表示ラベルの上限もコードポイント単位で、絵文字（サロゲートペア）を途中で切らないこと。
  it('caps a label in code points, never splitting a surrogate pair', () => {
    const points = Array.from(flattenPeerLabel('\u{1F600}'.repeat(250)));
    expect(points).toHaveLength(MAX_LABEL_CHARS);
    expect(points.at(-2)).toBe('\u{1F600}');
  });
});
