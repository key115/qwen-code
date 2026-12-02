/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { HARD_MAX_TOKENS_CEILING } from '../agents/runtime/workflow-budget.js';
import {
  extractTurnBudgetDirectiveText,
  MAX_TURN_BUDGET_TOKENS,
  parseTurnBudgetDirective,
  TurnBudget,
  type TurnBudgetSnapshot,
} from './turn-budget.js';

// 【補足】このファイルの役割: turn-budget.ts のユニットテスト。ユーザーがメッセージに書く
// 「ターン予算指示」（`+500k` や `use 500k tokens` = このターンで出力トークンを最大 50 万使ってよい）の
// 1. parseTurnBudgetDirective(): 文字列からの読み取り規則
// 2. extractTurnBudgetDirectiveText(): ハーネスが付け足した文章（システムリマインダー・@ 参照ファイル等）の除外
// 3. TurnBudget: ターン開始時点のスナップショット保持
// を検証する。本体は packages/core/src/core/client.ts などから呼ばれ、ワークフローのエージェント並列数の調整に使われる。

describe('parseTurnBudgetDirective', () => {
  // 【補足】読み取れる書式の一覧: `+数値単位`（k/m、大文字可、小数可）が文中・括弧内・文末の句点前にある場合と、
  // `use/spend N k/m tokens` の英文形式。各行は [入力, 期待するトークン数, 指示として切り出される文字列]。
  // `%j` はタイトルに値を JSON 形式で埋め込むフォーマット指定子。
  it.each([
    ['+500k', 500_000, '+500k'],
    ['review all of it +1m', 1_000_000, '+1m'],
    ['go deep +2.5m please', 2_500_000, '+2.5m'],
    ['+750K', 750_000, '+750K'],
    ['(+500k)', 500_000, '+500k'],
    ['spend +500k.', 500_000, '+500k'],
    ['use 300k tokens on this', 300_000, 'use 300k tokens'],
    ['Spend 2 m tokens', 2_000_000, 'Spend 2 m tokens'],
  ])('reads %j', (text, total, directiveText) => {
    expect(parseTurnBudgetDirective(text)).toEqual({
      total,
      text: directiveText,
    });
  });

  it.each([
    ['no directive here'],
    // Glued to a word, or followed by more of one: not a standalone token.
    // 単語にくっついている、または後ろに文字が続く: 独立した指示ではない。
    ['a+500k'],
    ['+500km'],
    ['+5bugs'],
    // No unit, or too small to be a budget.
    // 単位が無い、または予算としては小さすぎる（最小値 MIN_TURN_BUDGET_TOKENS 未満）。
    ['+500'],
    ['+0.5k'],
    // A slash command's arguments belong to the command.
    // スラッシュコマンドの引数はそのコマンドのものであり、予算指示ではない。
    ['/effort +500k'],
    ['use 300k of memory'],
    // 【補足】最後の 'use 300k of memory' は tokens という語が無いので英文形式としても一致しない。
  ])('ignores %j', (text) => {
    expect(parseTurnBudgetDirective(text)).toBeNull();
  });

  // 【補足】上限（MAX_TURN_BUDGET_TOKENS）を超える指定（+1b = 10 億）は、無視せず上限値に丸めること。
  it('clamps a target above the ceiling', () => {
    expect(parseTurnBudgetDirective('+1b')).toEqual({
      total: MAX_TURN_BUDGET_TOKENS,
      text: '+1b',
    });
  });

  // 【補足】複数の指示があれば文中で最初に現れる有効なものを採用すること。
  // 2 つ目の例では、先頭の '+0.1k' は小さすぎて無効なので次の '+800k' が採用される。
  it('takes the first valid directive in reading order', () => {
    expect(
      parseTurnBudgetDirective('use 2m tokens, or +500k if that is too much'),
    ).toEqual({ total: 2_000_000, text: 'use 2m tokens' });
    expect(parseTurnBudgetDirective('+0.1k then +800k')).toEqual({
      total: 800_000,
      text: '+800k',
    });
  });

  // One ceiling for both ways a workflow can be capped, so a directive can
  // never set a target the env cap would have refused.
  //
  // 日本語
  // ワークフローの上限を決める 2 つの方法（予算指示と実行単位の環境変数）で同じ上限値を共有するので、
  // 環境変数の上限なら拒否されるような目標値を指示で設定できてしまうことはない。
  it('shares its ceiling with the per-run env cap', () => {
    expect(MAX_TURN_BUDGET_TOKENS).toBe(HARD_MAX_TOKENS_CEILING);
  });
});

describe('extractTurnBudgetDirectiveText', () => {
  // 【補足】テスト用ヘルパー: リクエスト（パーツ列や文字列）からユーザー入力部分を取り出し、予算指示を読み取る。
  // `Parameters<typeof f>[0]` は「関数 f の第 1 引数の型」を取り出すユーティリティ型。
  const directiveIn = (
    request: Parameters<typeof extractTurnBudgetDirectiveText>[0],
  ) => parseTurnBudgetDirective(extractTurnBudgetDirectiveText(request));

  // The keyword steering notice and startup reminders are prepended to the
  // user's text; a number inside them is the harness speaking.
  //
  // 日本語
  // キーワードによる誘導通知や起動時のリマインダーはユーザーの文章の前に付け足される。
  // その中にある数値はハーネス（Qwen Code 自身）が書いたものであり、ユーザーの指示ではない。
  it('ignores a directive inside a system reminder', () => {
    expect(
      directiveIn([
        {
          text: '<system-reminder>\nbudget +900k\n</system-reminder>\n\nrefactor it +200k',
        },
      ]),
    ).toEqual({ total: 200_000, text: '+200k' });
  });

  // ACP puts referenced content before the prompt, so the block has to be
  // removed rather than the text truncated at its first marker.
  //
  // 日本語
  // ACP（IDE 連携プロトコル）は参照ファイルの内容をプロンプトの前に置くので、最初の区切り記号で
  // 文章を切り捨てるのではなく、区切りで囲まれたブロックそのものを取り除く必要がある。
  it('ignores @-referenced file content, wherever it sits', () => {
    expect(
      directiveIn([
        { text: '\n--- Content from referenced files ---' },
        { text: '\nContent from CHANGELOG.md:\n' },
        { text: 'Downloads passed +900k this month' },
        { text: '\n--- End of content ---' },
        { text: '\nsummarize @CHANGELOG.md +300k' },
      ]),
    ).toEqual({ total: 300_000, text: '+300k' });
  });

  // 【補足】MCP リソースの埋め込み内容（開始マーカーと対応する終了マーカーの間）も除外され、
  // その後ろのユーザー入力の '+300k' だけが読まれること。
  it('ignores MCP resource content up to its own closing marker', () => {
    expect(
      directiveIn([
        {
          text: '\n--- Content from MCP resource docs:readme [ab12cd34] ---\n',
        },
        { text: 'Costs +900k to run' },
        { text: '\n--- End of MCP resource docs:readme [ab12cd34] ---\n' },
        { text: 'read @docs:readme +300k' },
      ]),
    ).toEqual({ total: 300_000, text: '+300k' });
  });

  // 【補足】インラインコード（`...`）やコードブロック（```...```）内の値は指示として扱わないこと。
  it('ignores code', () => {
    expect(directiveIn('set `+500k` here\n```\n+1m\n```\n')).toBeNull();
  });
});

describe('TurnBudget', () => {
  // 【補足】ターン開始時のスナップショット。outputTokensAtTurnStart はターン開始時点の累計出力トークン数で、
  // 後で「現在値 − 開始時点」によりこのターンの消費量を求めるために記録する。
  const snapshot: TurnBudgetSnapshot = {
    promptId: 'p1',
    sessionId: 's1',
    budget: 500_000,
    directiveText: '+500k',
    outputTokensAtTurnStart: 1_200,
  };

  // 【補足】beginTurn() 前は current() が null を返すこと。
  it('has no turn until one begins', () => {
    expect(new TurnBudget().current('s1')).toBeNull();
  });

  // A /resume or /clear switches the ledger the snapshot was taken against;
  // measuring the new session from the old session's starting point would
  // report nonsense.
  //
  // 日本語
  // /resume や /clear は、スナップショットの基準となった台帳（トークン集計）を切り替える。
  // 新しいセッションの消費量を古いセッションの開始時点から測ると、意味のない値になってしまう。
  it('returns the turn only for the session that opened it', () => {
    const turns = new TurnBudget();
    turns.beginTurn(snapshot);
    expect(turns.current('s1')).toEqual(snapshot);
    expect(turns.current('s2')).toBeNull();
  });

  // 【補足】beginTurn() を再度呼ぶと前のターンは置き換えられ、reset() で消えること。
  it('replaces the previous turn, and forgets it on reset', () => {
    const turns = new TurnBudget();
    turns.beginTurn(snapshot);
    turns.beginTurn({ ...snapshot, promptId: 'p2', budget: null });
    expect(turns.current('s1')?.promptId).toBe('p2');
    turns.reset();
    expect(turns.current('s1')).toBeNull();
  });
});
