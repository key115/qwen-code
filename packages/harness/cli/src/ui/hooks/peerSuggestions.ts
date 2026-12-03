/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Peer-session rows for the `@` completion.
 *
 * See docs/designs/2026-08-17-at-mention-peer-sessions.md §6.5.
 */
// @ 補完に表示するピアセッションの行。
// docs/designs/2026-08-17-at-mention-peer-sessions.md の 6.5 節を参照。

// 【補足】このファイルの役割: peerRoster.ts が持つピアセッション一覧から、`@` 補完の候補行
// （Suggestion: 表示ラベル label・挿入値 value・説明 description）を作る純粋関数。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useAtCompletion.ts（ファイル候補・エージェント候補と並べて表示）。
// - 候補を選ぶと `@<ラベル>` が入力され、送信時にそのラベルがピアセッションの宛先として解決される。

import {
  escapePeerLabel,
  humanizeAge,
  mentionableLabelFor,
  unescapePath,
  type PeerEntry,
} from '@qwen-code/core';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

/**
 * Most peer rows offered at once.
 *
 * Well under the 8 rows the suggestion list shows, because `@file` is the
 * dominant use of this completion and a peer block tall enough to fill the
 * window would bury it.
 */
// 一度に提示するピアの最大行数。
// 主な用途は @file によるファイル補完なので、一覧に出る 8 行より十分少なくし、ピアが表示欄を埋めてファイルを隠すのを防ぐ。
export const MAX_PEER_SUGGESTIONS = 5;

/**
 * Whether a row answers to this partial.
 *
 * Two prefix tests, neither redundant. The whole-key test carries a spaced
 * label — the key starts with the label, so `fix lo` finds `Fix build bug`,
 * which no single segment could. The segment test carries the handle fallback —
 * for a session titled `fix <Button> render` the key reads
 * `-46 fix <button> render`, so `fix` finds it even though the key starts with
 * `-46`.
 *
 * Deliberately not the fuzzy match the neighbouring sources use: peer rows
 * compete for a hard cap of five, and a relevance-ranked slice whose contents
 * shift with the pattern is not worth the ranking here.
 */
// 入力途中の文字列に行が一致するか、二種類の前方一致で判定する。
// キー全体との比較では空白を含むラベルを、各部分との比較ではキーの先頭がハンドルになった場合も後に続く単語を検索できる。
// 周囲の候補源と違い、ピア行は上限 5 件を取り合う。
// 入力ごとに関連度で候補が入れ替わる検索にする利点は乏しいため、あいまい一致は使わない。
// 【補足】例: searchKey = "fix build bug fix build bug" のとき、partial = "fix b" は全体の前方一致で、
// partial = "build" は空白区切りの部分（segment）の前方一致でヒットする。
function matchesPartial(searchKey: string, partial: string): boolean {
  if (searchKey.startsWith(partial)) return true;
  return searchKey.split(' ').some((segment) => segment.startsWith(partial));
}

/**
 * Rows for the live peers whose label answers to `partial`.
 *
 * An empty partial yields nothing: the bare `@` keeps showing files and agents
 * exactly as it does today, and never pays for a peer listing.
 */
// ラベルが partial に一致する稼働中のピアを返す。
// 空の検索語なら何も返さない。
// @ 単独では従来どおりファイルとエージェントだけを表示し、ピアの列挙も行わない。
export function peerSuggestionRows(
  peers: readonly PeerEntry[],
  partial: string,
  now: number = Date.now(),
): Suggestion[] {
  // 【補足】引数 now は「経過時間」表示（started 5m ago など）の基準時刻。デフォルト引数なので通常は省略され、
  // テストでは固定値を渡して結果を安定させる。
  if (partial === '') return [];

  // The pattern arrives lowercased and still backslash-escaped, because the
  // token scanner cuts at the next *unescaped* space. Nothing case-sensitive
  // may be derived from it — every string on the row comes from the roster.
  // トークンの走査はエスケープされていない次の空白までで切るため、検索語は小文字化され、バックスラッシュのエスケープも残った状態で届く。
  // ここから大文字小文字を区別すべき値は作らず、各行の文字列はすべて実際の一覧から取得する。
  const needle = unescapePath(partial).toLowerCase();
  if (needle === '') return [];

  const rows: Suggestion[] = [];
  for (const peer of peers) {
    if (rows.length >= MAX_PEER_SUGGESTIONS) break;

    // undefined means no form of this peer's name is both safe to render and
    // provably resolvable — omit it rather than offer a label that fails.
    // undefined は、安全に表示でき、かつ確実に宛先へ解決できる名前の表現がこのピアにないことを示す。
    // 使えないラベルを提示せず、一覧から省く。
    const label = mentionableLabelFor(peers, peer);
    if (label === undefined) continue;

    // Matched on more than it inserts, so a peer whose title was rejected is
    // still findable by typing that title even though the row inserts `-46`.
    // 挿入する値より広い範囲で検索する。
    // タイトルが採用できず、行が -46 を挿入する場合でも、そのタイトルを入力してピアを見つけられる。
    const searchKey = [label, peer.displayName, peer.baseName]
      .join(' ')
      .toLowerCase();
    if (!matchesPartial(searchKey, needle)) continue;

    // 【補足】説明欄（description）に「session · <タイトル> · <状態> · started <経過時間>」を
    // ` · ` 区切りで並べる。`...(条件 ? [] : [値])` は条件付きで要素を追加するスプレッド構文の定番の書き方。
    const facts = [
      'session',
      // Only when the label is not already the title, so an ordinary row does
      // not say the same thing twice. Display-only: the title never reaches
      // `value`, and never reaches the model.
      // 通常の行で同じ内容を二度出さないよう、ラベルがすでにタイトルと同じなら追加しない。
      // タイトルは表示専用で、value にもモデルにも渡さない。
      ...(peer.displayName === label ? [] : [peer.displayName]),
      peer.session.status ?? 'unknown',
      `started ${humanizeAge(peer.session.startedAt, now)}`,
    ];

    rows.push({
      // Displayed with the `@` the user already typed, so a session row reads
      // as a mention rather than as a bare word sitting among file paths.
      // Display only: `value` is what gets inserted, and it replaces the text
      // *after* the `@`, so carrying the sigil here cannot double it.
      // 入力済みの @ とともに表示し、ファイルパスに混ざる単語ではなくメンションだと分かるようにする。
      // これは表示だけで、実際には value が @ より後の部分だけを置き換えるため、@ が二重に挿入されることはない。
      label: `@${label}`,
      value: escapePeerLabel(label),
      description: facts.join(' · '),
    });
  }
  return rows;
}
