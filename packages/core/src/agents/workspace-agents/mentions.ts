/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * `@name` の解析を担当します。
 * メンションは、どのエージェントを起動するかを決める宛先指定です。メンションがあれば、本来の担当者を自動的に起こす処理を抑止します。見落とすと依頼が届かず、誤検出すれば宛先ではなかったテキストでエージェントが起動してトークンを消費します。どちらも避けるよう慎重に判定します。
 * @fileoverview `@name` parsing.
 *
 * A mention is the routing signal for the whole agent: it decides who is woken
 * and, when present, suppresses the assignee's automatic wake. So the parse
 * has to be conservative in both directions — a missed mention silently drops
 * work, and a false one wakes an agent (and spends tokens) for a string that
 * was never addressed to it.
 */

import { findAgentByName } from './store.js';
import type { WorkspaceAgent } from './types.js';

/**
 * A candidate `@token`. The character before `@` must not be an ASCII word
 * character or a dot, which is what keeps `user@example.com` and `a@b` from
 * reading as mentions of `example` and `b` — while Chinese and Japanese, which
 * put no space before `@`, still address agents ("请@迁移助手看一下").
 * Trailing punctuation is left outside the capture so "ask @alice, then @bob."
 * resolves both names. A slash immediately after the token marks a scoped
 * package or repository such as `@scope/name`, not an agent address.
 *
 * 日本語
 * `@token` の候補を見つけます。`@` の直前が ASCII の単語文字またはピリオドであれば候補から除きます。これにより `user@`example`.com` や `a@b` を `example` や `b` へのメンションと誤認せず、一方、`@` の前に空白を挟まない中国語や日本語でも宛先を指定できます（例「请`@`迁移助手看一下」）。末尾の句読点を対象から外すので、"ask @alice, then @bob." では両方の名前を解決します。トークンの直後にスラッシュがある `@scope/name` のような表記はスコープ付きのパッケージやリポジトリとして扱い、エージェントの宛先にはしません。
 */
const MENTION_PATTERN =
  /(?<![A-Za-z0-9_.])@([\p{L}\p{N}][\p{L}\p{N}_-]{0,47})/gu;

/**
 * The agent a token names. Scripts without spaces run the name into the next
 * word ("@迁移助手看一下"), so when no name matches the whole token the longest
 * name it starts with wins — unless what follows is more of an ASCII name,
 * which keeps "@alice2" from reaching "alice".
 *
 * 日本語
 * トークンが指すエージェントを決めます。分かち書きしない言語では、"@迁移助手看一下" のように名前の直後に次の語が続きます。トークン全体に一致する名前がない場合は、先頭に一致する最長の名前を選びます。ただし直後に ASCII の名前の続きがある場合は除き、"@alice2" を "alice" 宛てとして扱わないようにします。
 */
function agentForToken(
  agents: readonly WorkspaceAgent[],
  token: string,
): WorkspaceAgent | undefined {
  const exact = findAgentByName(agents, token);
  if (exact) return exact;
  const lowered = token.toLowerCase();
  let best: WorkspaceAgent | undefined;
  for (const agent of agents) {
    if (!lowered.startsWith(agent.name.toLowerCase())) continue;
    const rest = token.slice(agent.name.length);
    if (/^[A-Za-z0-9_-]/.test(rest)) continue;
    // Nor into more of a Latin word: "@maría" is not "mar", "@alice２" is not
    // "alice". A Han or kana continuation is still a separate word.
    //
    // 日本語
    // ラテン文字の単語の続きにも部分一致させません。"@maría" は "mar" ではなく、"@alice２" も
    // "alice" ではありません。後続が漢字または仮名なら別の語として扱います。
    if (/^[\p{Script=Latin}\p{Nd}]/u.test(rest)) continue;
    if (!best || agent.name.length > best.name.length) best = agent;
  }
  return best;
}

/**
 * Whether `token` is a typo of `name` rather than unrelated prose. Bounded
 * Levenshtein: the only question asked is "distance ≤ 2", so the computation
 * bails as soon as no row cell can still come back under the limit.
 *
 * 日本語
 * `token` が無関係な本文ではなく `name` のタイプミスとみなせるかを調べます。上限付きのレーベンシュタイン距離を使い、必要なのは「距離が 2 以下か」という判定だけなので、行内のどのセルも上限内に戻れなくなった時点で計算を打ち切ります。
 */
function nearMissOf(name: string, token: string): boolean {
  const a = name.toLowerCase();
  const b = token.toLowerCase();
  if (Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      rowMin = Math.min(rowMin, curr[j]!);
    }
    if (rowMin > 2) return false;
    prev = curr;
  }
  return prev[b.length]! <= 2;
}

export interface ParsedMentions {
  /** Agent ids, in first-appearance order, deduplicated. （エージェント ID を最初に現れた順に並べ、重複を取り除いたものです。） */
  ids: string[];
  /** `@tokens` that matched no agent, in first-appearance order. （どのエージェントにも一致しなかった `@tokens` を、最初に現れた順に並べます。） */
  unknown: string[];
}

/**
 * Resolves `@name` tokens in `text` against the workspace roster.
 *
 * Disabled agents still resolve. Whether a disabled agent may be *dispatched*
 * is the policy layer's decision, and swallowing the mention here would make
 * an addressed-but-disabled agent indistinguishable from a typo.
 *
 * 日本語
 * `text` 内の `@name` を、ワークスペースのエージェント一覧に照らして解決します。
 * 無効なエージェントの名前も解決します。ディスパッチを許可するかはポリシー層が判断するためです。ここで無効なエージェントへのメンションを捨てると、正しい名前で指定された休止中の宛先と、単なるタイプミスを区別できません。
 */
export function parseMentions(
  text: string,
  agents: readonly WorkspaceAgent[],
): ParsedMentions {
  const ids: string[] = [];
  const unknown: string[] = [];
  const seenIds = new Set<string>();
  const seenUnknown = new Set<string>();

  for (const match of text.matchAll(MENTION_PATTERN)) {
    const name = match[1];
    if (!name) continue;
    if (
      match.index !== undefined &&
      text[match.index + match[0].length] === '/'
    ) {
      continue;
    }
    const agent = agentForToken(agents, name);
    if (!agent) {
      // Only a near-miss of a roster name is an unknown mention. Any other
      // unmatched `@word` is prose (@media, @param, @Override) and carries no
      // routing authority — recording it would suppress the assignee fallback
      // for a string nobody addressed.
      //
      // 日本語
      // エージェント一覧の名前に近い表記だけを未知のメンションと判定します。それ以外で
      // 一致しない `@word`（@media、@param、@Override など）は本文の一部で、
      // 宛先を決める効力はありません。未知のメンションとして記録すると、誰も宛先に
      // 指定していないのに、担当者の自動起動を抑止してしまいます。
      if (!agents.some((candidate) => nearMissOf(candidate.name, name))) {
        continue;
      }
      const lowered = name.toLowerCase();
      if (!seenUnknown.has(lowered)) {
        seenUnknown.add(lowered);
        unknown.push(name);
      }
      continue;
    }
    if (seenIds.has(agent.id)) continue;
    seenIds.add(agent.id);
    ids.push(agent.id);
  }

  return { ids, unknown };
}

/**
 * `text` with `breaker` inserted after the `@` of every token
 * {@link parseMentions} resolves against `agents`, so none of them addresses
 * anyone any more. Every other `@word` (`@media`, `@scope/pkg`, a near-miss)
 * is left exactly as written.
 *
 * 日本語
 * {@link parseMentions} が `agents` に解決できる宛先トークンだけを `text` 内で無効にし、いずれのエージェントにも呼びかけないテキストを返します。メンションの抑止には `breaker` を使い、`@media`、`@scope/pkg`、名前のタイプミスなど、それ以外の `@word` は入力どおりに保ちます。
 */
export function neutralizeMentions(
  text: string,
  agents: readonly WorkspaceAgent[],
  breaker: string,
): string {
  return text.replace(
    MENTION_PATTERN,
    (token: string, name: string, offset: number) =>
      text[offset + token.length] !== '/' && agentForToken(agents, name)
        ? `@${breaker}${token.slice(1)}`
        : token,
  );
}

/**
 * The exact token an agent should paste to address another agent. Handed to
 * the model in the thread prompt so it never has to guess the spelling.
 *
 * 日本語
 * 他のエージェントを呼び出すときに貼り付ける正確なトークンです。スレッドのプロンプトでモデルに渡すため、モデルが名前の表記を推測する必要はありません。
 */
export function mentionToken(agent: WorkspaceAgent): string {
  return `@${agent.name}`;
}
