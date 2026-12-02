/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The one rule for "does this address stay inside the process".
 *
 * `send_message` tries its in-process routes before it looks at peer
 * sessions, and `list_agents` must advertise a peer only under a string
 * those routes will not intercept — so both, and the near-miss suggester
 * that feeds the model addresses too, ask this predicate rather than each
 * keeping a copy of the routing table that can drift.
 *
 * 日本語
 * 「このアドレスはプロセス内で完結するか」を判定する唯一のルール。
 *
 * `send_message` はピアセッションを見る前にプロセス内の経路（エージェントチーム）を試す。
 * そして `list_agents` は、それらの経路に横取りされない文字列でのみピアを公開しなければならない。
 * そのため両者に加え、モデルにアドレス候補を提示する近似候補サジェスト機能も、各自で
 * ずれうるルーティング表のコピーを持つのではなく、この述語（predicate）に問い合わせる。
 */

// 【補足】このファイルの役割: 宛先文字列が「同一プロセス内のチーム（リーダー/メンバー）宛て」か
// 「別セッション（ピア）宛て」かを判定する isInProcessRecipient() を提供する。
// 呼び出し元: packages/core/src/tools/send-message.ts（送信経路の決定と予約名チェック）、
// packages/core/src/tools/list-agents.ts（予約名と衝突するピアは素の名前ではなく `name [ref]` 形式で
// 表示させる。advertisablePeerAddress() の isReserved として渡す）。

import { sanitizeName } from '../agents/team/teamHelpers.js';
import { LEADER_NAME } from '../agents/team/types.js';

/** The slice of a team file the routing rule reads. （ルーティング規則が読み取るチームファイルの一部分。） */
// 【補足】チームファイル全体の型に依存せず、必要なフィールドだけを宣言している（構造的型付け）。
// ReadonlyArray は読み取り専用配列で、この関数が配列を変更しないことを型で示す。
export interface InProcessRoutingTeam {
  leadAgentId: string;
  members: ReadonlyArray<{ name: string }>;
}

/**
 * True when `send_message` routes `address` somewhere inside this process.
 *
 * `*` is the team broadcast keyword and is claimed before any team check
 * — with no team it errors rather than falling through, so it can never
 * name a peer. The leader handle, the lead agent id, and member names
 * (matched the way `TeamManager.sendMessage` matches them: sanitized) are
 * in-process only while a team is active; with none, a session that
 * happens to be named `leader` is reachable like any other.
 *
 * 日本語
 * `send_message` が `address` をこのプロセス内のどこかへ配送するなら true。
 *
 * `*` はチームのブロードキャスト用キーワードで、どのチーム判定よりも先に確保される。
 * チームが無いときはフォールスルーせずエラーになるので、ピアの名前になることは決してない。
 * リーダーのハンドル、リードエージェント ID、メンバー名（`TeamManager.sendMessage` と同じく
 * サニタイズしてから照合）がプロセス内扱いになるのはチームが有効な間だけ。チームが無ければ、
 * たまたま `leader` という名前のセッションにも他と同様に到達できる。
 */
export function isInProcessRecipient(
  address: string,
  team: InProcessRoutingTeam | null | undefined,
): boolean {
  if (address === '*') return true;
  if (!team) return false;
  if (address.toLowerCase() === LEADER_NAME) return true;
  if (address === team.leadAgentId) return true;
  const sanitized = sanitizeName(address);
  return team.members.some((member) => member.name === sanitized);
}
