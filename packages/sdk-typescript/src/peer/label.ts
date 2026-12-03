/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Names, as sessions display and type them.
 *
 * Every name and directory in the registry was written by the process it
 * describes and ends up in listings, tool output and error messages. So it
 * is flattened to one line — control, format and bidirectional characters
 * collapsed to a space — and bounded, before anything shows it.
 *
 * 日本語
 * セッションが表示し、ユーザーが入力するときの「名前」を扱う。
 *
 * 登録簿（registry）にある名前やディレクトリはすべて、そのセッション自身のプロセスが書き込んだもので、
 * 一覧表示・ツール出力・エラーメッセージに現れる。そのため表示する前に必ず 1 行へ平坦化し
 * （制御文字・書式文字・双方向（bidi）文字は空白 1 つにまとめる）、長さを制限する。
 *
 * 【補足】このファイルの役割: 他プロセスが書いた（信用できない）名前を安全に表示するための
 * 正規化関数群。改行や bidi 制御文字を残すと、一覧表示を偽装したり端末表示を崩したりできてしまうため。
 * registry.ts（レコード読み込み時）、endpoint.ts（起動時の名前決定）、frames.ts 等から使われる。
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';

/**
 * Control and format characters, and the line and paragraph separators —
 * matched by Unicode category rather than by a list of ranges, so blocks
 * nobody thought to list (tag characters, the Mongolian vowel separator,
 * interlinear annotation marks) are covered along with zero-width spaces
 * and bidi overrides.
 *
 * 日本語
 * 制御文字・書式文字、行区切り・段落区切り文字にマッチする正規表現。範囲の列挙ではなく
 * Unicode カテゴリ（\p{Cc} 等）で指定しているので、誰も列挙を思いつかないブロック
 * （タグ文字、モンゴル語母音区切り、行間注釈記号など）もゼロ幅スペースや bidi 上書き文字と一緒に対象になる。
 * 【補足】`u` フラグは Unicode モード（\p{...} を使うのに必要）、`g` は全置換。
 */
const INVISIBLE_RUN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

const ELLIPSIS = '…';

/** Longest flattened label kept anywhere a sender names itself. （送信者が自分を名乗るすべての箇所で保持する、平坦化済みラベルの最大長） */
export const MAX_LABEL_CHARS = 200;

/** Longest name a record keeps: it is printed in a fixed-width column. （レコードに保存する名前の最大長。固定幅の列で表示されるため） */
export const MAX_SESSION_NAME_CHARS = 40;

/**
 * One line of printable text, at most {@link MAX_LABEL_CHARS} code points.
 * Counted in code points so the cut never leaves half of an astral
 * character behind.
 *
 * 日本語
 * 1 行の印字可能テキストにし、最大 {@link MAX_LABEL_CHARS} コードポイントに切り詰める。
 * コードポイント単位で数えるので、アストラル文字（絵文字など UTF-16 で 2 単位を使う文字）を
 * 半分だけ残す切り方にはならない。
 * 【補足】JS の string.length は UTF-16 コード単位数。Array.from(str) はコードポイント単位で分割する。
 * 超過時は末尾 1 文字分を省略記号「…」に置き換える。
 */
export function flattenPeerLabel(value: string): string {
  const oneLine = value.replace(INVISIBLE_RUN, ' ').trim();
  const points = Array.from(oneLine);
  return points.length > MAX_LABEL_CHARS
    ? `${points.slice(0, MAX_LABEL_CHARS - 1).join('')}${ELLIPSIS}`
    : oneLine;
}

/**
 * The name a record stores: flattened, then cut to
 * {@link MAX_SESSION_NAME_CHARS} code points. Counted in code points so an
 * astral character at the boundary is never split into a lone surrogate.
 *
 * 日本語
 * レコードに保存する名前: 平坦化してから {@link MAX_SESSION_NAME_CHARS} コードポイントに切り詰める。
 * コードポイント単位なので、境界上のアストラル文字が片割れのサロゲート（lone surrogate）に分断されることはない。
 */
export function boundSessionName(name: string): string {
  const points = Array.from(flattenPeerLabel(name));
  return points.length > MAX_SESSION_NAME_CHARS
    ? `${points.slice(0, MAX_SESSION_NAME_CHARS - 1).join('')}${ELLIPSIS}`
    : points.join('');
}

/**
 * Six hex characters of `sha256(sessionId)`: the handle that tells two
 * sessions of the same name apart. Derived rather than random, so a session
 * prints the same one every time it is listed.
 *
 * 日本語
 * `sha256(sessionId)` の先頭 6 桁の 16 進文字。同名の 2 つのセッションを見分けるための識別子（ハンドル）。
 * 乱数ではなく ID から導出するので、一覧表示のたびに同じ値になる。
 * 【補足】ユーザーは「name#abc123」のような形で宛先を指定できる（directory.ts の resolvePeerTarget 参照）。
 */
export function peerRef(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 6);
}

/**
 * A readable default name: the directory's basename plus two hex characters
 * of the session id, since two sessions in one directory is the common case.
 *
 * 日本語
 * 読みやすい既定の名前: ディレクトリのベース名 + セッション ID 由来の 16 進 2 文字。
 * 1 つのディレクトリで 2 セッション動かすのはよくあるため、接尾辞で区別する。
 * 【補足】例: cwd=/home/a/my project, ID のハッシュ先頭が "3f" → "my-project-3f"。
 * 文字・結合記号・数字・`._-` 以外は `-` に置換し、前後の `-` を除き、32 コードポイントまでに切る。
 * 空になれば "session" を使う。
 */
export function deriveSessionName(cwd: string, sessionId: string): string {
  const base = Array.from(
    path
      .basename(cwd)
      .normalize('NFC')
      .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, ''),
  )
    .slice(0, 32)
    .join('');
  const suffix = createHash('sha256')
    .update(sessionId)
    .digest('hex')
    .slice(0, 2);
  return `${base || 'session'}-${suffix}`;
}
