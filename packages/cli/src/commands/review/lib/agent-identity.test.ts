/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// One parser for the identity line `agent-prompt` bakes into every launch —
// shared by cost-ledger (row labels) and coverage (disclosure labels), which
// previously each carried their own copy of this grammar.
// `agent-prompt` が各起動プロンプトに組み込む識別行を解析する共通のパーサー。
// 以前は cost-ledger（行ラベル）と coverage（開示項目のラベル）がそれぞれ同じ構文を実装していた。

import { describe, expect, it } from 'vitest';
import {
  labelFromIdentityLine,
  labelFromLaunchPrompt,
} from './agent-identity.js';

describe('labelFromIdentityLine', () => {
  it('parses the role, keeping round and owned-file suffixes distinct', () => {
    expect(
      labelFromIdentityLine('You are review agent `security` — inspect auth'),
    ).toBe('agent security');
    // Rounds separate pipeline stages that share a role — reverse-audit
    // rounds 1 and 2 must not fold into one indistinguishable label.
    // 同じ役割を持つ処理の段階をラウンド番号で区別する。
    // 逆監査のラウンド1と2に同じラベルを付けない。
    expect(
      labelFromIdentityLine(
        'You are review agent `reverse-audit` — Reverse audit agent (round 2).',
      ),
    ).toBe('agent reverse-audit (round 2)');
    // An invariant role launches once per heavy file; the full path is the
    // distinguisher (same-basename files exist across a monorepo).
    // 不変条件の確認役は規模の大きなファイルごとに一度起動する。
    // モノレポ内では同名のファイルがあるので、完全なパスで区別する。
    expect(
      labelFromIdentityLine(
        'You are review agent `invariant-a` — Whole-file invariants. Your file: `packages/cli/src/a.ts`.',
      ),
    ).toBe('agent invariant-a (packages/cli/src/a.ts)');
    // A chunk role labels as its chunk id, matching coverage's chunk labels.
    // 差分の一区画を担当する役割には、その区画の ID をラベルとして使い、coverage の区画ラベルとそろえる。
    expect(
      labelFromIdentityLine(
        'You are review agent `chunk 3 of 7` — the territory agent for lines 120-260 of the diff.',
      ),
    ).toBe('chunk 3');
    // Both suffixes on one line (agent-prompt emits them independently):
    // round wins — losing it folds two rounds of the same owned file into
    // one cost-ledger row, the exact fold the round suffix prevents.
    // agent-prompt は二つの接尾辞を独立に付ける。
    // 同じ行に両方あればラウンドを優先する。
    // 失うと同じファイルの二つのラウンドが cost-ledger の一行にまとまり、ラウンドを付けた目的が損なわれる。
    expect(
      labelFromIdentityLine(
        'You are review agent `invariant-a` — Whole-file invariants (round 2). Your file: `packages/cli/src/a.ts`.',
      ),
    ).toBe('agent invariant-a (round 2)');
  });

  it('tolerates a trailing carriage return — CRLF prompts must still parse', () => {
    // Callers split on `\n` alone (cost-ledger slices at the first `\n`), so
    // a CRLF-recorded prompt hands this parser a `\r`-terminated line; a
    // parse that fails there falls back to first-line prose for EVERY agent.
    // 呼び出し元は改行だけで分割する（cost-ledger は最初の改行で切る）。
    // CRLF 形式で記録したプロンプトの行は CR で終わる。
    // これで解析に失敗すると、全エージェントのラベルに先頭行の説明文が使われてしまう。
    expect(
      labelFromIdentityLine('You are review agent `security` — inspect auth\r'),
    ).toBe('agent security');
    expect(
      labelFromLaunchPrompt(
        'context line\r\nYou are review agent `6c` — Undirected audit.\r\nbody\r\n',
      ),
    ).toBe('agent 6c');
  });

  it('returns null for anything that is not an identity line', () => {
    expect(
      labelFromIdentityLine('PR #9045 modifies getAuthTypeFromEnv().'),
    ).toBeNull();
    expect(labelFromIdentityLine('')).toBeNull();
    // A mid-line mention is a quote, not an identity.
    // 行の途中にある識別行の文言は引用であり、そのエージェント自身の識別情報ではない。
    expect(
      labelFromIdentityLine(
        'as noted, You are review agent `security` was launched earlier',
      ),
    ).toBeNull();
  });
});

describe('labelFromLaunchPrompt', () => {
  it('finds the identity line under a launcher-prepended context line', () => {
    // Twelve live finders shared one PR-summary first line; a first-line-only
    // read labelled every disclosure with the same truncated PR quote.
    // 実際の12個の探索エージェントで、PR の要約が同じ先頭行に入っていた。
    // 先頭行だけを読むと、すべての開示項目に、切り詰められた同じ PR の引用が表示されてしまった。
    expect(
      labelFromLaunchPrompt(
        'PR #9045 (fixes issue #9025) modifies getAuthTypeFromEnv().\n\n' +
          'You are review agent `6c` — Agent 6c: Undirected audit.\n' +
          'Read your brief first.',
      ),
    ).toBe('agent 6c');
  });

  it("takes the agent's OWN line, which precedes anything quoted below it", () => {
    // CLI-built launches put the identity on line one; quoted identity lines
    // (a findings section citing another agent) sit below and must lose.
    // CLI が作る起動プロンプトは一行目に本人の識別情報を置く。
    // 下の方の指摘欄などで他のエージェントの識別行を引用しても、そちらは採用しない。
    expect(
      labelFromLaunchPrompt(
        'You are review agent `verify` — Verification agent (round 2).\n' +
          'Prior findings:\n' +
          'You are review agent `security` — inspect auth\n',
      ),
    ).toBe('agent verify (round 2)');
  });

  it('returns null when no line is an identity line', () => {
    expect(
      labelFromLaunchPrompt('Security review of the whole diff.'),
    ).toBeNull();
  });

  it('differs from the identity-line entry point on a quoted-below prompt', () => {
    // The two entry points are NOT interchangeable, and each caller's choice
    // is load-bearing. A CLI-built launch carries its identity on line one;
    // anything below can QUOTE another agent's. Coverage scans (its launches
    // arrive with orchestrator context prepended); cost-ledger refuses to,
    // because a scan would label its row by the quote and fold two agents'
    // costs into one. Consolidating both callers on either entry point must
    // fail here.
    // 二つの入り口には異なる役割がある。
    // CLI で作った起動プロンプトの本人の識別情報は一行目にあり、それ以降には別のエージェントの識別行を引用できる。
    // coverage はオーケストレーターが前置きを足したプロンプトを読むので、識別行を探す。
    // cost-ledger が同じ探索をすると引用のラベルを自身の行に付け、二つのエージェントの費用を一つにまとめかねない。
    // どちらかの入り口に統一する変更はこのテストで検出する。
    const quotedBelow =
      'Context: the orchestrator rewrote this launch.\n' +
      'You are review agent `verify` — Verification (round 4).\n';

    // Scanning finds the identity wherever it sits…
    // 全体を走査すれば、識別行がどこにあっても見つかる。
    expect(labelFromLaunchPrompt(quotedBelow)).toBe('agent verify (round 4)');
    // …while cost-ledger's feed — line one alone — refuses it, leaving the
    // caller's own fallback (the transcript's file id) in place.
    // 一方、cost-ledger が与える一行目だけでは一致しない。
    // 呼び出し元の代替値である実行記録のファイル ID が使われる。
    expect(labelFromIdentityLine(quotedBelow.split('\n')[0])).toBeNull();
  });
});
