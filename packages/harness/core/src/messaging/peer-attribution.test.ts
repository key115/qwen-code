/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * How a peer message names its sender, and how much of its body is shown.
 *
 * Both halves are the point at which sender-authored text becomes something a
 * terminal renders, so the assertions here are as much about what is *not*
 * carried through as about what is.
 *
 * 日本語
 * ピアメッセージが送信者をどう名乗らせるか、そして本文をどこまで表示するか。
 *
 * どちらも「送信者が書いたテキスト」が端末に描画されるものへと変わる地点なので、ここでの検証は
 * 「何が表示されるか」と同じくらい「何が持ち込まれ*ない*か」に関するものでもある。
 *
 * 【補足】このファイルの役割: peer-message-preview.ts の表示用関数を検証する。
 * - formatPeerAttribution(): 送信者ラベル（名前＋ハンドル）を作る。ハンドルは送信者の自己申告ではなく
 *   返信先アドレスから導出するので、名前を偽っても本当の返信先が分かる
 * - boundPeerBodyForFeed(): TUI のフィードに出す本文を行数・行長で切り詰め、制御文字を除去する
 * 送信者は信頼できない（任意の文字列を送れる）ので、ANSI エスケープ等で画面を書き換えられないことが重要。
 */

import { describe, expect, it } from 'vitest';
import { peerHandle, toUdsAddress } from './peer-address.js';
import {
  MAX_FEED_BODY_LINES,
  MAX_FEED_BODY_LINE_LENGTH,
  UNKNOWN_PEER_LABEL,
  boundPeerBodyForFeed,
  formatPeerAttribution,
  joinPeerAttribution,
  labelCarriesHandle,
} from './peer-message-preview.js';

// 【補足】テスト用のソケットパスと、そこから導出したアドレス・ハンドル（例: `4f` のような 2 桁の 16 進）。
const SOCKET = '/tmp/test-socks/4242.sock';
const ADDRESS = toUdsAddress(SOCKET);
const HANDLE = peerHandle(SOCKET);

describe('formatPeerAttribution', () => {
  /**
   * The ordinary case. An untitled session signs itself `base-<handle>`, and the
   * handle we derive from its address is the same one — so repeating it would
   * print the same two characters twice on every row a user ever sees.
   *
   * 日本語
   * 通常のケース。タイトルの無いセッションは `base-<handle>` と名乗り、こちらがアドレスから導出する
   * ハンドルも同じものになる。それを繰り返すと、ユーザーが目にするすべての行で同じ 2 文字が二重に出てしまう。
   */
  it('does not repeat a handle the claimed name already carries', () => {
    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: `peer-cli-4-${HANDLE}`,
    });

    expect(attribution).toEqual({ name: `peer-cli-4-${HANDLE}` });
    expect(joinPeerAttribution(attribution)).toBe(`peer-cli-4-${HANDLE}`);
  });

  // 【補足】タイトル付きセッション（名前 'bar'）はハンドルを含まないので、`-<handle>` を後ろに付けて区別できるようにする。
  it('appends the handle to a titled session, which carries none', () => {
    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: 'bar',
    });

    expect(attribution).toEqual({ name: 'bar', handleSuffix: `-${HANDLE}` });
  });

  /**
   * A teammate relaying through a session signs `<session> / <member>`, so the
   * segment that carries the handle is the one before the separator.
   *
   * 日本語
   * セッション経由で中継するチームメイトは `<セッション> / <メンバー>` と名乗るので、
   * ハンドルを含むのは区切り文字より前の部分である。
   */
  it('reads the session segment of a relayed name', () => {
    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: `peer-cli-4-${HANDLE} / Reviewer`,
    });

    expect(attribution.handleSuffix).toBeUndefined();
  });

  /**
   * The whole reason the handle is derived rather than read. A sender is free to
   * claim any name; it is not free to choose the address replies go to, so a
   * name whose handle disagrees with that address gets both shown.
   *
   * 日本語
   * ハンドルを（名前から）読み取らずに（アドレスから）導出する理由はまさにこれ。送信者はどんな名前でも
   * 名乗れるが、返信の届くアドレスは自由に選べない。だから名前に含まれるハンドルがアドレスと食い違う場合は両方を表示する。
   * 【補足】例: 他人になりすまして 'peer-cli-4-99' と名乗っても、本物のハンドル `-<HANDLE>` が併記されて偽装が見破れる。
   */
  it('shows both when the claimed handle disagrees with the address', () => {
    const claimed = 'peer-cli-4-99';
    expect(claimed.endsWith(`-${HANDLE}`)).toBe(false);

    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: claimed,
    });

    expect(attribution).toEqual({ name: claimed, handleSuffix: `-${HANDLE}` });
  });

  // 【補足】名前の申告がなければハンドルだけで表示する。
  it('names the handle alone when no name was claimed', () => {
    expect(formatPeerAttribution({ from: ADDRESS })).toEqual({
      name: `-${HANDLE}`,
    });
  });

  // 【補足】名前も UDS アドレスも無い（または 'mailbox:' のような扱えないアドレス）なら、既定のラベル UNKNOWN_PEER_LABEL を使う。
  it('falls back to a placeholder with neither a name nor a usable address', () => {
    expect(formatPeerAttribution({})).toEqual({ name: UNKNOWN_PEER_LABEL });
    expect(formatPeerAttribution({ from: 'mailbox:someone' })).toEqual({
      name: UNKNOWN_PEER_LABEL,
    });
  });

  /**
   * Sanitizing inside the formatter rather than at each surface is what makes it
   * impossible for one of them to forget. A name is one line of chrome, so
   * newlines collapse too — a sender must not be able to push the row apart.
   *
   * 日本語
   * 無害化（sanitize）を各表示箇所ではなくこの整形関数の中で行うことで、どこかの表示箇所が無害化を
   * 忘れるという事態を起こり得なくしている。名前は UI 装飾（chrome）の 1 行なので改行も 1 つにまとめる。
   * 送信者が行を押し広げられてはならない。
   */
  it('strips escapes and collapses whitespace in a claimed name', () => {
    // ESC, a bidi override, a zero-width space and a box-drawing character: the
    // things that let a name repaint the screen or impersonate this CLI's
    // chrome. What survives is inert text — `[2J` without its ESC is four
    // characters, not a clear-screen.
    //
    // 日本語
    // ESC、双方向テキストの上書き文字（bidi override）、ゼロ幅スペース、罫線文字。これらは名前に
    // 画面を描き直させたり、この CLI の UI 装飾になりすまさせたりできるものだ。残るのは無害なテキストで、
    // ESC の付かない `[2J` はただの 4 文字であり、画面クリアの命令ではない。
    const hostile = '\u001b[2Jwiped\u202e\u200b\u2500\nsecond line';

    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: hostile,
    });

    expect(attribution.name).toBe('[2Jwiped second line');
    for (const unsafe of ['\u001b', '\u202e', '\u200b', '\u2500', '\n']) {
      expect(attribution.name).not.toContain(unsafe);
    }
  });

  // 【補足】極端に長い名前は 80 文字以内に切り詰める（1 行の表示を壊さないため）。
  it('bounds an absurdly long claimed name', () => {
    const attribution = formatPeerAttribution({
      from: ADDRESS,
      claimedName: 'x'.repeat(500),
    });

    expect(attribution.name.length).toBeLessThanOrEqual(80);
  });
});

describe('labelCarriesHandle', () => {
  // 【補足】labelCarriesHandle(): ラベルが既にハンドルを含むか。セッション部分（' / ' より前）の末尾 `-<handle>` だけを一致とみなし、
  // 先頭にある場合やメンバー部分（' / ' の後ろ）にある場合は一致としない。
  it('matches only a trailing suffix on the session segment', () => {
    expect(labelCarriesHandle('project-4f', '4f')).toBe(true);
    expect(labelCarriesHandle('project-4f / Reviewer', '4f')).toBe(true);
    expect(labelCarriesHandle('4f-project', '4f')).toBe(false);
    expect(labelCarriesHandle('project / Reviewer-4f', '4f')).toBe(false);
  });
});

describe('boundPeerBodyForFeed', () => {
  // 【補足】普通の本文はそのまま通すが、ESC 文字だけは除去される（色変更などの ANSI エスケープを無効化）。omittedLines は省略した行数。
  it('passes an ordinary body through, sanitized', () => {
    const bounded = boundPeerBodyForFeed('pong \u001b[31m— still here');

    expect(bounded).toEqual({
      body: 'pong [31m— still here',
      omittedLines: 0,
    });
  });

  /**
   * The inbound frame cap is a megabyte and the feed is neither scrollable nor
   * cheap to redraw, so one peer must not be able to push everything else off
   * the screen.
   *
   * 日本語
   * 受信フレームの上限は 1 MB で、フィードはスクロールできず再描画も安くない。だから 1 つのピアが
   * 他のすべてを画面外へ押し出せてはならない。
   * 【補足】上限 MAX_FEED_BODY_LINES 行を超えた分は切り捨て、何行省いたかを omittedLines で返す（表示側で「…他 N 行」と出せる）。
   */
  it('caps the line count and reports what it dropped', () => {
    const lines = Array.from({ length: MAX_FEED_BODY_LINES + 7 }, (_, i) =>
      String(i),
    );
    const bounded = boundPeerBodyForFeed(lines.join('\n'));

    expect(bounded.body.split('\n')).toHaveLength(MAX_FEED_BODY_LINES);
    expect(bounded.omittedLines).toBe(7);
  });

  // 【補足】1 行が長すぎる場合は MAX_FEED_BODY_LINE_LENGTH 文字で切り、末尾に '…' を 1 文字付ける（だから長さは +1）。
  it('caps a single very long line', () => {
    const bounded = boundPeerBodyForFeed('x'.repeat(MAX_FEED_BODY_LINE_LENGTH * 2));

    expect(bounded.body).toHaveLength(MAX_FEED_BODY_LINE_LENGTH + 1);
    expect(bounded.body.endsWith('…')).toBe(true);
  });

  /** Rendering an empty envelope as blank space says less than saying so. （空のエンベロープを空白として描画するより、「空です」と明示したほうが伝わる） */
  it('stands in for an empty body', () => {
    expect(boundPeerBodyForFeed('   \n  ').body).toBe('(empty message)');
  });
});
