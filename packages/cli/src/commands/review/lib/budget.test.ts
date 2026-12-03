/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: budget.ts（差分の大きさから「どれだけレビューするか」の予算を導き、計画（plan）に
// 記録して全員が読む仕組み）のユニットテスト。主な検証対象:
//   - reviewBudget: インラインの観点数（inlineAngles）・候補の下限（candidateFloor）・スイープ（sweep）・
//     専門家エージェントの上限（specialistCap）・検証の分担幅（verifyShard）・ツール呼び出し予算・逆監査のラウンド上限
//   - launchToolBudget: 起動ごとのツール呼び出し上限
//   - budgetGapDisclosures / stripBudgetGapLines: エージェントの返答中の「Budget gap: ...」（予算不足で打ち切った
//     確認の開示行）の解析。英語・中国語の「該当なし」表現を落とし、本物の開示だけを残す
//   - reverseAuditRoundCap / reverseAuditRoundTier / cappedRoundTier / sizeTier: 規模区分（small/large/huge）ごとの
//     逆監査ラウンド上限と、計画に保存された値の読み取り・制限
//   - isFixAuditRound / isTerritoryFanOut / interactionEntryOf: 増分レビュー（修正確認ラウンド）の判定
// 主な利用元: packages/cli/src/commands/review/agent-prompt.ts、compose-review.ts、emit-workflow.ts、lib/coverage.ts、
// lib/roster.ts、lib/retirement.ts、lib/deadline.ts など。
import { describe, expect, it } from 'vitest';
import {
  MAX_CANDIDATE_FLOOR,
  MAX_INLINE_ANGLES,
  MIN_INLINE_ANGLES,
  VERIFY_SHARD,
  budgetGapDisclosures,
  stripBudgetGapLines,
  launchToolBudget,
  reverseAuditRoundCap,
  reverseAuditRoundTier,
  sizeTier,
  cappedRoundTier,
  reviewBudget as deriveReviewBudget,
  isFixAuditRound,
  isTerritoryFanOut,
  interactionEntryOf,
  type BudgetContext,
  type BudgetInput,
} from './budget.js';
import { expectWithinLatencyBudget } from '../../../test-utils/latency-budget.js';

// 【補足】テスト用の reviewBudget ラッパー。`Omit<BudgetInput, 'changedFiles'> & { changedFiles?: number }` は
// 「changedFiles を省略可能にした BudgetInput」という交差型（intersection type）で、省略時は 1 を補う。
// `budget(src, diff)` はソース行数と全体の行数だけを指定する短縮形（diffLines の既定値は srcDiffLines）。
const reviewBudget = (
  input: Omit<BudgetInput, 'changedFiles'> & { changedFiles?: number },
  context?: BudgetContext,
) => deriveReviewBudget({ changedFiles: 1, ...input }, context);

const budget = (srcDiffLines: number, diffLines = srcDiffLines) =>
  reviewBudget({ srcDiffLines, diffLines });

// 【補足】インラインの観点数（angles）が差分の大きさに応じて 3〜6 の範囲で増えること、テストや文章の行では
// 増え方が抑えられることを検証する。
describe('reviewBudget — inline angles scale with what there is to see', () => {
  it('walks the floor of three on a trivial diff', () => {
    // The three that are always worth walking are defined by HOW they walk —
    // line-by-line, deleted lines, the language's own pitfalls — and each is
    // answerable on a diff of any size.
    // 常に確認する価値がある 3 つの観点は「どう」確認するか（1 行ずつ、削除行、その言語固有の落とし穴）で定義され、
    // どれもどんな大きさの差分にも適用できる。
    expect(budget(9).inlineAngles).toBe(MIN_INLINE_ANGLES);
  });

  it('earns an angle per 60 source lines', () => {
    expect(budget(59).inlineAngles).toBe(3);
    expect(budget(60).inlineAngles).toBe(4);
    expect(budget(120).inlineAngles).toBe(5);
    expect(budget(180).inlineAngles).toBe(6);
  });

  it('caps at the six angles that exist', () => {
    // There is no seventh angle to unlock, so a huge diff must not ask for one.
    // 解禁すべき 7 つ目の観点は存在しないので、巨大な差分でもそれを求めてはならない。
    expect(budget(50_000).inlineAngles).toBe(MAX_INLINE_ANGLES);
  });

  it('counts source lines, not diff lines — tests must not buy angles', () => {
    // The same reasoning as the topology gate: a 40-line production change
    // shipping 900 lines of new tests is a small change.
    // トポロジーのゲートと同じ理屈で、本番コードの 40 行の変更に新しいテストが 900 行付いていても、それは小さな変更である。
    const mostlyTests = budget(40, 940);
    expect(mostlyTests.inlineAngles).toBe(4);
    expect(budget(940, 940).inlineAngles).toBe(MAX_INLINE_ANGLES);
  });

  it('still earns angles on a large all-prose diff, at a coarser rate', () => {
    // Prose carries less a reviewer can get wrong, not none — and three angles
    // over two thousand lines is the dilution this budget exists to avoid.
    // 文章はレビュー担当者が誤り得る内容が少ないが、ゼロではない。2,000 行に対して 3 つの観点だけでは、この予算が避けたい希釈になる。
    expect(budget(0, 2000).inlineAngles).toBeGreaterThan(MIN_INLINE_ANGLES);
    // But a docs diff of the same size never reaches what its source-line
    // equivalent would.
    // ただし同じ大きさのドキュメントの差分が、同等のソース行の差分に並ぶことはない。
    expect(budget(0, 2000).inlineAngles).toBeLessThanOrEqual(
      budget(2000, 2000).inlineAngles,
    );
  });
});

// 【補足】low（低負荷）設定での候補指摘の下限が min(変更ファイル数, 4) になり、差分の行数には依存しないことを検証する。
describe('reviewBudget — low-effort candidate floor', () => {
  it.each([
    [0, 0],
    [1, 1],
    [3, 3],
    [4, 4],
    [12, 4],
  ])(
    'targets min(%i changed files, 4) candidates',
    (changedFiles, expected) => {
      expect(
        reviewBudget({
          srcDiffLines: 120,
          diffLines: 120,
          changedFiles,
        }).candidateFloor,
      ).toBe(expected);
    },
  );

  it('is independent of diff lines and capped by its one exported maximum', () => {
    expect(
      reviewBudget({
        srcDiffLines: 50_000,
        diffLines: 50_000,
        changedFiles: 1,
      }).candidateFloor,
    ).toBe(1);
    expect(
      reviewBudget({
        srcDiffLines: 1,
        diffLines: 1,
        changedFiles: 50_000,
      }).candidateFloor,
    ).toBe(MAX_CANDIDATE_FLOOR);
  });
});

// 【補足】スイープ（差分全体を見渡す追加の確認）を 25 ソース行未満ではスキップし、それ以上、または文章だけの大きな差分では実行することを検証する。
describe('reviewBudget — the sweep', () => {
  it('is skipped on a diff small enough to hold entirely in view', () => {
    expect(budget(10).sweep).toBe(false);
    expect(budget(24).sweep).toBe(false);
  });

  it('runs from 25 source lines up', () => {
    expect(budget(25).sweep).toBe(true);
    expect(budget(4000).sweep).toBe(true);
  });

  it('runs on a large diff that has no source lines at all', () => {
    expect(budget(0, 900).sweep).toBe(true);
  });
});

// 【補足】ドメイン専門家エージェントの上限が、80 行未満では 0、80〜2999 行では 2、3000 行以上（巨大）では 0 になることを検証する。
describe('reviewBudget — domain specialists', () => {
  it('are not available below the floor: 40 lines are usually all one thing', () => {
    // "One domain dominates the diff" is a judgement, and a judgement made about
    // forty lines finds a dominant domain every time.
    // 「1 つのドメインが差分を占める」は判断であり、40 行についての判断は毎回占めるドメインを見つけてしまう。
    expect(budget(79).specialistCap).toBe(0);
  });

  it('are capped at two once the diff is big enough for dominance to mean something', () => {
    expect(budget(80).specialistCap).toBe(2);
    expect(budget(2999).specialistCap).toBe(2);
  });

  it('shed to zero on a huge diff — the marginal pass that tips it into a timeout', () => {
    // At/above the huge floor an Agent 8 whole-diff pass on top of the base
    // fan-out is what a too-big-to-finish review can least afford.
    // 巨大の下限以上では、基本の展開に加えて Agent 8 の差分全体の確認を行うことは、終わりきらないほど大きなレビューが最も負担できないものである。
    expect(budget(3000).specialistCap).toBe(0);
    expect(budget(10_000).specialistCap).toBe(0);
  });

  it('read source lines only — a test-heavy diff does not unlock them', () => {
    expect(budget(20, 3000).specialistCap).toBe(0);
  });

  it('shed on a huge non-source diff — the gate keys on effective, not src', () => {
    // A docs/lockfile-dominated diff (small src, enormous total) is huge by the
    // effective measure, so Agent 8 sheds even though src alone clears the 80
    // floor. Pins `effective < HUGE_DIFF_FLOOR` against a slip back to `src`,
    // which would restore specialistCap: 2 in exactly the timeout band this
    // gate exists to shed it from.
    //
    // 日本語
    // ドキュメントやロックファイルが大半の差分（ソースは少なく全体は膨大）は実効的な行数で見ると巨大なので、
    // ソースだけなら 80 の下限を超えていても Agent 8 は外れる。`effective < HUGE_DIFF_FLOOR` を固定し、`src` に
    // 戻る誤りを防ぐ。戻すと、このゲートが外すために存在するタイムアウトの帯域で、まさに specialistCap: 2 が復活してしまう。
    expect(
      reviewBudget({ srcDiffLines: 100, diffLines: 30_000 }).specialistCap,
    ).toBe(0);
  });
});

// 【補足】検証（verify）エージェントが 1 回に受け持つ指摘数（VERIFY_SHARD）は差分の大きさに関係なく一定であることを検証する。
describe('reviewBudget — the verify shard is flat', () => {
  it('does not move with diff size', () => {
    // It is a fact about how much a verifier can re-trace before its quality
    // collapses on the tail of its list — a property of the verifier, not of the
    // diff. It lives here so it has one home.
    // これは、検証担当者がリストの後半で質が崩れる前にどれだけ追跡し直せるかという事実で、差分ではなく検証担当者の性質である。
    // 一か所で管理できるよう、ここに置いている。
    expect(budget(5).verifyShard).toBe(VERIFY_SHARD);
    expect(budget(100_000).verifyShard).toBe(VERIFY_SHARD);
  });
});

// 【補足】負数・NaN・Infinity・フィールド欠落といった壊れた入力でも例外を投げず、最も安価な側（ただし最低限の作業は残す）に倒れることを検証する。
describe('reviewBudget — garbled input fails toward the cheap end, never throws', () => {
  // 【補足】it.each にタプル（[名前, 値]）の配列を渡し、`%s` にテスト名として 1 つ目の要素を埋め込む。
  it.each([
    ['negative', -5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('treats a %s source count as zero', (_name, value) => {
    const b = reviewBudget({
      srcDiffLines: value,
      diffLines: value,
    });
    expect(b.inlineAngles).toBe(MIN_INLINE_ANGLES);
    expect(b.sweep).toBe(false);
    expect(b.specialistCap).toBe(0);
    // The floors are the MINIMUM work, not the maximum: a garbled input still
    // walks three angles and still verifies.
    // 下限は作業の「最小値」であって最大値ではない。壊れた入力でも 3 つの観点を確認し、検証も行う。
    expect(b.verifyShard).toBe(VERIFY_SHARD);
  });

  it('survives missing fields', () => {
    // 【補足】`{} as never` は型チェックを意図的にすり抜けるためのキャスト。実行時にフィールドが欠けた入力を再現する。
    const b = reviewBudget({} as never);
    expect(b.inlineAngles).toBe(MIN_INLINE_ANGLES);
    expect(b.verifyShard).toBe(VERIFY_SHARD);
  });

  it('never returns a budget that reviews nothing', () => {
    for (const n of [0, 1, 7, 25, 80, 500, 5000]) {
      const b = budget(n);
      expect(b.inlineAngles).toBeGreaterThanOrEqual(MIN_INLINE_ANGLES);
      expect(b.verifyShard).toBeGreaterThan(0);
    }
  });
});

// 【補足】エージェントごとのツール呼び出し予算: 下限 30、実効的な行数 20 行ごとに 1 回増加、上限 60 であることを検証する。
describe('reviewBudget — the agent tool budget', () => {
  it('floors at 30 on a small diff', () => {
    expect(
      reviewBudget({ srcDiffLines: 40, diffLines: 60 }).agentToolBudget,
    ).toBe(32);
    expect(
      reviewBudget({ srcDiffLines: 0, diffLines: 0 }).agentToolBudget,
    ).toBe(30);
  });

  it('earns a call per twenty effective lines', () => {
    expect(
      reviewBudget({ srcDiffLines: 300, diffLines: 400 }).agentToolBudget,
    ).toBe(45);
  });

  it('caps at 60 — a wanderer must not out-earn the ceiling', () => {
    expect(
      reviewBudget({ srcDiffLines: 5000, diffLines: 6000 }).agentToolBudget,
    ).toBe(60);
  });

  it('a large all-prose diff earns budget at the coarse effective rate', () => {
    // effective = max(src, total/8): prose still has lines to walk.
    // 実効的な行数 = max(ソース行数, 全体の行数 / 8)。文章にも確認すべき行はある。
    expect(
      reviewBudget({ srcDiffLines: 0, diffLines: 3200 }).agentToolBudget,
    ).toBe(50);
  });
});

// 【補足】launchToolBudget(計画上の上限, 担当範囲の文字数（null なら差分全体）, 必須の読み取り回数):
// 起動ごとのツール呼び出し上限を計算する。担当範囲から導いた値は計画の値を下げることしかできず、
// 必須の読み取りは上限の「上に」加算し、壊れた入力は下限に倒れることを検証する。
describe('launchToolBudget — the per-launch ceiling', () => {
  it('derives a scoped allowance from the territory, same rate and clamps', () => {
    expect(launchToolBudget(60, 0, 0)).toBe(30);
    expect(launchToolBudget(60, 217, 0)).toBe(40);
    expect(launchToolBudget(60, 5000, 0)).toBe(60);
  });

  it('never lets a territory raise a launch above the plan allowance', () => {
    // The plan's recorded number is the authority every launch answers to;
    // the scoped derivation may only lower it.
    // 計画に記録された値は、すべての起動が従う権威である。担当範囲からの導出はそれを下げることしかできない。
    expect(launchToolBudget(35, 5000, 0)).toBe(35);
    expect(launchToolBudget(42, 217, 0)).toBe(40);
  });

  it('a whole-diff launch (null territory) uses the plan allowance as-is', () => {
    expect(launchToolBudget(42, null, 0)).toBe(42);
  });

  it('clamps the plan value in both directions', () => {
    // A version-skewed or hand-edited plan carrying 0.5 or 100000 must not
    // become a three-call or a hundred-thousand-call brief.
    // バージョンの食い違いや手作業の編集で 0.5 や 100000 を持つ計画を、3 回や 10 万回の呼び出しの指示にしてはならない。
    expect(launchToolBudget(0.5, null, 0)).toBe(30);
    expect(launchToolBudget(100_000, null, 0)).toBe(60);
    expect(launchToolBudget(100_000, 5000, 0)).toBe(60);
  });

  it('mandatory reads ride on top of the allowance, never inside it', () => {
    // The finding this pins: a whole-diff role on a 25,000-line diff is
    // ASSIGNED 63 chunk reads — a flat cap would be exhausted by the reading
    // list before any analysis began.
    // これが固定する指摘: 25,000 行の差分での差分全体担当の役割には 63 回の区画の読み取りが「割り当てられる」。
    // 一律の上限だと、分析を始める前に読み取りリストだけで使い切ってしまう。
    expect(launchToolBudget(60, 25_000, 63)).toBe(60 + 63);
    expect(launchToolBudget(60, 100, 2)).toBe(35 + 2);
  });

  it('garbled inputs fail toward the floor, never throw', () => {
    expect(launchToolBudget(Number.NaN, Number.NaN, Number.NaN)).toBe(30);
    expect(launchToolBudget(-5, -40, -3)).toBe(30);
    expect(launchToolBudget(42, 100, Number.POSITIVE_INFINITY)).toBe(35);
  });

  it('caps the TOTAL — the reads term must not erase the clamped ceiling', () => {
    // The reads come from the same unchecked-cast plan as the allowance:
    // a garbled chars of 1e9 flowed through as a forty-thousand-call
    // brief while the same plan's inflated allowance was dutifully
    // clamped to 60. Legitimate reading lists stay untouched.
    // 読み取り回数は、上限と同じ未検証のキャストの計画から来る。壊れた 1e9 の文字数が 4 万回の呼び出しの指示として
    // 流れ込む一方で、同じ計画の水増しされた上限はきちんと 60 に制限されていた。正当な読み取りリストには影響しない。
    expect(launchToolBudget(60, 400, 40_004)).toBe(200);
    expect(launchToolBudget(60, 25_000, 63)).toBe(123);
  });
});

// 【補足】budgetGapDisclosures: エージェントの返答から「Budget gap: <打ち切った確認>」の開示行を抜き出す唯一のパーサー。
// 開示の取りこぼし（＝深さが足りないのに全部確認したと認定）と、「該当なし」の幻の開示（＝無駄なラウンド・誤った開示）の
// 両方向の誤りを、英語・中国語の実例で 1 つずつ固定している。
describe('budgetGapDisclosures — the one parser of the disclosure format', () => {
  it('parses plain fixed-format lines', () => {
    expect(
      budgetGapDisclosures(
        'No issues found — walked it all.\n' +
          'Budget gap: callers of parseArgs outside packages/cli\n' +
          'Budget gap: the removed retry path',
      ),
    ).toEqual([
      'callers of parseArgs outside packages/cli',
      'the removed retry path',
    ]);
  });

  it('tolerates the markdown furniture an LLM writes its own lists in', () => {
    // A disclosure lost to a bullet point is unobservable: nothing
    // downstream can tell "no gaps" from "gaps we failed to parse". The
    // fullwidth colon is deliberate too — this skill's outputs are
    // bilingual, and Chinese prose uses `：`.
    //
    // 日本語
    // 箇条書きのせいで失われた開示は観測できない。下流では「ギャップなし」と「解析に失敗したギャップ」を区別できない。
    // 全角コロンも意図的に許容している。このスキルの出力は 2 言語で、中国語の文章は `：` を使う。
    for (const line of [
      '- Budget gap: the check',
      '* Budget gap: the check',
      '1. Budget gap: the check',
      '**Budget gap:** the check',
      '`Budget gap: the check`',
      'Budget gap：the check',
      // A zh-narrating agent's budget stop must be as visible as an
      // English one — the receipt regex next door accepts zh receipts.
      // 中国語で語るエージェントの予算による中断も、英語と同じく見えなければならない。隣の受領行の正規表現も中国語の受領を受け付ける。
      '预算缺口：the check',
      '预算不足: the check',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual(['the check']);
    }
  });

  it('does not read a QUOTATION of the format as a use of it', () => {
    // This repo reviews its own PRs: an agent reviewing this very diff
    // quotes these strings out of the brief and the skill. Blockquotes,
    // fenced code and an unclosed code span are citations, not
    // disclosures — the same self-reference hazard transcripts.ts guards
    // for tool-call parsing.
    //
    // 日本語
    // このリポジトリは自身の PR をレビューする。この差分そのものをレビューするエージェントは、指示書やスキルから
    // これらの文字列を引用する。引用ブロック、フェンスコード、閉じていないコードスパンは引用であって開示ではない。
    // transcripts.ts がツール呼び出しの解析で防いでいる自己参照の危険と同じである。
    expect(
      budgetGapDisclosures('> Budget gap: the removed retry path in fetch-pr'),
    ).toEqual([]);
    expect(
      budgetGapDisclosures(
        '```\nBudget gap: inside a fence\n```\nafter the fence',
      ),
    ).toEqual([]);
    expect(
      budgetGapDisclosures(
        '- `Budget gap: <the check>`, which check-coverage parses out of the transcripts',
      ),
    ).toEqual([]);
  });

  it('requires the gap on the SAME line as its marker', () => {
    // A bare header used to capture the following line — turning an
    // explicit denial into a phantom disclosure and swallowing the first
    // item of a header-plus-list shape.
    // 以前は単独の見出し行が次の行を取り込んでいた。明示的な否定が幻の開示になり、見出しと箇条書きの形では最初の項目を飲み込んでいた。
    expect(
      budgetGapDisclosures('Budget gap:\nNo further checks were cut short.'),
    ).toEqual([]);
    expect(
      budgetGapDisclosures('**Budget gap:**\n- item one\n- item two'),
    ).toEqual([]);
  });

  it('drops non-answers in any punctuation, not only bare tokens', () => {
    // `Budget gap: None.` is the agent saying it has nothing to disclose;
    // a phantom gap costs real rounds downstream (a chunk that never
    // retires, an Approve that discloses "None." under its LGTM).
    // `Budget gap: None.` はエージェントが開示するものはないと言っている。幻のギャップは下流で実際のラウンドを消費する
    // （いつまでも完了しない区画や、LGTM の下に「None.」を開示する Approve）。
    for (const line of [
      'Budget gap: <the check>',
      'Budget gap: none',
      'Budget gap: None.',
      'Budget gap: None (all checks completed)',
      'Budget gap: (none — all planned checks completed)',
      'Budget gap: (None.)',
      'Budget gap: N/A - stayed under budget',
      'Budget gap: (N/A - stayed under budget)',
      'Budget gap: none — all planned checks completed',
      'Budget gap: nothing skipped',
      'Budget gap: no gaps',
      // The rest of the drop vocabulary, pinned — this regex is a live
      // edit site, and a narrowing that turns `no checks` into a phantom
      // gap must not ship green.
      // 落とす語彙の残りも固定する。この正規表現は頻繁に編集される箇所であり、`no checks` を幻のギャップに変えてしまう
      // 絞り込みが、テストを通ったまま出荷されてはならない。
      'Budget gap: no checks',
      'Budget gap: nothing',
      'Budget gap: n/a',
      'Budget gap: none — planned checks completed',
      'Budget gap: none — every check covered',
      'Budget gap: none — everything completed',
      // The found / to-report non-answers, and inner paren padding.
      // 「見つからない」「報告なし」系の該当なしの答えと、括弧の内側の余白。
      'Budget gap: none found',
      'Budget gap: nothing to report',
      'Budget gap: no gaps found',
      'Budget gap: none ( all checks completed)',
      'Budget gap:',
      // The trailing budget adverbial after the completion word — three of
      // these reached two posted bodies in one live round (2026-08-13,
      // PRs #9013/#9045) because the completion word was not final.
      // 完了を表す語の後に予算についての副詞句が続く形。完了の語が末尾でなかったため、1 回の実際のラウンド
      // （2026-08-13、PR #9013/#9045）でこのうち 3 つが 2 件の投稿本文にまで届いた。
      'Budget gap: none — all checks above completed within budget.',
      'Budget gap: none — all checks I started were completed within budget.',
      'Budget gap: none — all checks my dimension defines were completed within budget.',
      'Budget gap: none — all planned checks done under the tool budget',
      'Budget gap: None (all checks completed within the tool-call budget)',
      // One vocabulary across the idiom family: `below` in the completion
      // tail, and the stayed idiom with the same qualifiers the tail takes —
      // including the space-separated `tool call` form the regex accepts.
      // 慣用句の系統全体で同じ語彙を使う。完了の末尾の `below` と、末尾と同じ修飾語を取る stayed の慣用句
      // （正規表現が受け付ける空白区切りの `tool call` の形を含む）。
      'Budget gap: none — all checks completed below budget.',
      'Budget gap: none — stayed inside budget.',
      'Budget gap: none — stayed under the tool budget',
      'Budget gap: none — stayed below the tool-call budget.',
      'Budget gap: none — all checks completed within the tool call budget.',
      'Budget gap: none — stayed within the tool call budget',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
  });

  it('drops the SAME non-answers written in Chinese', () => {
    // Measured on a live review of PR #9094 under `outputLanguage: 中文`: the
    // reverse-audit agent returned the first line below — "none — all checks
    // completed, the tool budget was NOT reached" — and the composed body
    // published `Not explored to full depth (tool budget reached)` quoting it.
    // The line DETECTOR was already bilingual; only this classifier was not.
    //
    // 日本語
    // `outputLanguage: 中文` での PR #9094 の実際のレビューで測定した。逆監査エージェントが下の最初の行
    // （「なし — すべての確認を完了し、ツール予算の上限には達していない」）を返し、組み立てた本文はそれを引用して
    // `Not explored to full depth (tool budget reached)` と公開した。行の「検出器」は既に 2 言語対応だったが、この分類器だけがそうでなかった。
    for (const line of [
      'Budget gap: 无 — 所有检查均完成，未触及工具预算上限。',
      '预算缺口：无 — 所有检查均完成，未触及工具预算上限。',
      'Budget gap: 无',
      'Budget gap: 无。',
      'Budget gap: 没有',
      'Budget gap: 不适用',
      'Budget gap: 暂无缺口',
      'Budget gap: 没有跳过的检查',
      'Budget gap: 无，所有计划内的检查均已完成',
      'Budget gap: 无 — 所有计划检查均已完成。',
      'Budget gap: (无 — 所有检查均完成)',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
  });

  it('keeps the REAL Chinese gaps the first cut of this branch swallowed', () => {
    // Probed on a live review of this very change (PR #9175, R1-1). Each line
    // is a real disclosure the unnarrowed branch classified as "nothing to
    // disclose", which is the direction that certifies depth nobody reached.
    // この変更そのものの実際のレビュー（PR #9175、R1-1）で調べた。各行は本物の開示だが、絞り込む前の分岐は
    // 「開示するものなし」に分類していた。誰も到達していない深さを認定する方向の誤りである。
    for (const line of [
      // The lookbehinds see ONE character: the char before 完成 is 有.
      // 後読み（lookbehind）は 1 文字しか見ない。完成の前の文字は 有 である。
      'Budget gap: 无 — 检查还没有完成',
      'Budget gap: 无 — 单元测试尚未完成',
      // A gap clause AFTER the completion word: the tail is a budget
      // adverbial, not forty free characters.
      // 完了の語の「後」にあるギャップの節。末尾は予算についての副詞句であって、40 文字の自由な文字列ではない。
      'Budget gap: 无 — 安全检查完成，渗透测试未进行',
      'Budget gap: 无 — 所有单元测试完成，集成测试没有运行',
      // A gap clause BEFORE it: the completion clause must open with an
      // all-done head, exactly as the English branch requires.
      // 完了の語の「前」にあるギャップの節。英語の分岐が求めるのと同じく、完了の節は「すべて完了」を表す語で始まらなければならない。
      'Budget gap: 无 — 3 项未运行，其余完成',
      'Budget gap: 无 — 渗透测试失败，单元测试完成',
      'Budget gap: 无 — 除 Windows 矩阵外均已完成',
      'Budget gap: 无 — 所有检查均未完成',
    ]) {
      expect(budgetGapDisclosures(line)).toHaveLength(1);
    }
  });

  it('keeps every evasion two live review rounds found', () => {
    // Round 2 of the review on this change walked through the span-based
    // clause four different ways. The closed vocabulary answers all of them
    // structurally: a sentence carrying a gap is built from pieces the clause
    // does not contain, so it cannot match at all.
    //
    // 日本語
    // この変更のレビューの第 2 ラウンドは、範囲ベースの節を 4 通りの方法ですり抜けた。閉じた語彙は構造的にそのすべてに
    // 答える。ギャップを含む文は、その節が含まない部品から組み立てられるので、まったく一致し得ない。
    for (const line of [
      // Inability modifiers the one-character lookbehind could not see.
      // 1 文字の後読みでは見えない、能力を否定する修飾語。
      'Budget gap: 无 — 所有检查未能完成',
      'Budget gap: 无 — 所有检查没法完成',
      'Budget gap: 无 — 所有检查不能完成',
      'Budget gap: 无 — 所有检查难以完成',
      'Budget gap: 无 — 所有检查不曾完成',
      // A negation separated from the completion word by an adverbial.
      // 副詞句によって完了の語から離れた否定。
      'Budget gap: 无 — 所有检查均未按时完成',
      // A hedged completion.
      // 曖昧にした完了。
      'Budget gap: 无 — 所有检查基本完成',
      // The span sliding past a negated completion to a later affirmed one.
      // 否定された完了を越えて、後ろの肯定された完了まで範囲がずれる形。
      'Budget gap: 无 — 集成测试未完成，单元测试完成',
      // A gap clause the span swallowed on either side of the completion word.
      // 完了の語の前後どちらかで範囲が飲み込んだギャップの節。
      'Budget gap: 无 — 3 项未运行，其余完成',
      'Budget gap: 无 — 安全检查完成，渗透测试未进行',
      'Budget gap: 无 — 所有单元测试完成，但集成测试没有运行',
      // A real gap that merely opens with the token's characters.
      // トークンの文字で始まるだけの本物のギャップ。
      'Budget gap: 无法验证 Windows 矩阵的集成测试',
      'Budget gap: 无障碍检查未运行',
      // "did not check" — a live gap the bare-noun token shape swallowed: the
      // brief mandates a Budget gap line ONLY when a check was cut short, so a
      // compliant agent writing these is asserting one.
      // 「確認しなかった」— 裸の名詞のトークン形が飲み込んでいた実際のギャップ。指示書は確認が打ち切られたときに
      // 「だけ」Budget gap 行を求めているので、これを書く指示どおりのエージェントは打ち切りを主張している。
      'Budget gap: 没有检查',
      'Budget gap: 无检查',
      'Budget gap: 暂无检查',
    ]) {
      expect(budgetGapDisclosures(line)).toHaveLength(1);
    }
  });

  it('still drops the real-world no-answer it was built for', () => {
    // The live sentence from PR #9094, plus the shapes a model actually
    // writes around it. These are the ONLY thing the clause may swallow.
    // PR #9094 の実際の文と、モデルが実際にその周りに書く形。この節が飲み込んでよいのはこれら「だけ」である。
    for (const line of [
      'Budget gap: 无 — 所有检查均完成，未触及工具预算上限。',
      'Budget gap: 无 —— 所有计划内的检查均已完成',
      'Budget gap: 无：全部检查均已完成',
      'Budget gap: 无，上述工作均已完成',
      'Budget gap: 暂无缺口',
      'Budget gap: 没有跳过的检查',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
  });

  it('strips full-width parens too — a CJK IME wraps the same no-answer', () => {
    // The strip knew only the ASCII pair, so `（无 — 所有检查均完成）`
    // survived as a phantom gap in exactly the output language the ZH
    // branch exists for — the #9094 incident shape, wearing the paren
    // form a Chinese keyboard produces by default.
    //
    // 日本語
    // 除去処理は ASCII の括弧しか知らなかったので、`（无 — 所有检查均完成）` は、中国語の分岐が対象とする出力言語で
    // まさに幻のギャップとして残った。#9094 の事故の形が、中国語キーボードが既定で出す括弧をまとっただけである。
    for (const line of [
      'Budget gap: （无 — 所有检查均完成）',
      'Budget gap: （无）',
      '预算缺口：（没有跳过的检查）',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
    // A wrapped placeholder's inner tail judges identically to the bare
    // form: bare `无？`/`无、` lose those tails to the fold-key strip before
    // the classifier sees them, so the wrapped forms drop too — identical
    // content cannot split bare-vs-wrapped.
    // 包まれた該当なしの答えの内側の末尾は、裸の形と同じに判定される。裸の `无？`/`无、` は分類器が見る前に
    // 畳み込みキーの除去で末尾を失うので、包まれた形も落ちる。同じ内容が裸と包まれた形で判定が分かれてはならない。
    for (const line of ['Budget gap: （无？）', 'Budget gap: （无、）']) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
    // Only a SYMMETRIC pair unwraps, and a real gap inside full-width
    // parens survives — over-disclosure is the safe direction.
    // 外すのは「対称な」括弧の組だけで、全角括弧の中の本物のギャップは残る。開示し過ぎるのは安全な方向である。
    expect(
      budgetGapDisclosures('Budget gap: （无法验证 Windows 矩阵的集成测试）'),
    ).toEqual(['（无法验证 Windows 矩阵的集成测试）']);
  });

  it('closes the same split for ENGLISH no-answers wearing a CJK tail', () => {
    // The normalize strip (TRAILING_GAP_CHAR_RE) is bilingual, so bare
    // `none。` judges as `none` and drops — but a wrapped twin kept its
    // inner tail: the EN tail classes in PLACEHOLDER_GAP_RE are ASCII-only,
    // so `(none。)` survived as a phantom gap while its identical bare form
    // dropped. The exact bare-vs-wrapped split the test above closed for
    // the ZH branch, left open on the EN one — measured by the review on
    // this PR: under a CJK output language `Budget gap: (none。)` spends a
    // MAX_GAPS_PER_AGENT slot and an orchestrator ruling on a no-answer.
    // The inner text must judge character-for-character as its bare twin,
    // so the wrapped forms drop too — in both paren shapes.
    //
    // 日本語
    // 正規化の除去（TRAILING_GAP_CHAR_RE）は 2 言語対応なので、裸の `none。` は `none` と判定されて落ちる。
    // しかし包まれた形は内側の末尾を保持していた。PLACEHOLDER_GAP_RE の英語の末尾クラスは ASCII だけなので、
    // `(none。)` は幻のギャップとして残り、同一の裸の形は落ちていた。上のテストが中国語の分岐で塞いだのと
    // まったく同じ裸と包まれた形の食い違いが、英語の分岐では開いたままだった（この PR のレビューで判明）。
    // CJK の出力言語では `Budget gap: (none。)` が MAX_GAPS_PER_AGENT の枠とオーケストレーターの判断を
    // 該当なしの答えに費やす。内側の文字列は裸の形と 1 文字ずつ同じに判定されなければならず、包まれた形も
    // 両方の括弧の形で落ちる。
    for (const line of [
      'Budget gap: none。',
      'Budget gap: (none。)',
      'Budget gap: （none。）',
      'Budget gap: none - stayed under budget。',
      'Budget gap: (none - stayed under budget。)',
      'Budget gap: (N/A - stayed under budget。)',
      'Budget gap: (none — all checks completed。)',
    ]) {
      expect(budgetGapDisclosures(line)).toEqual([]);
    }
    // A REAL gap keeps its CJK tail in both forms — the strip equalizes
    // judgment, never swallows.
    // 本物のギャップは両方の形で CJK の末尾を保つ。除去は判定をそろえるだけで、飲み込むことはない。
    expect(budgetGapDisclosures('Budget gap: (渗透测试未进行。)')).toEqual([
      '(渗透测试未进行。)',
    ]);
  });

  it('folds a Chinese gap restated with and without a trailing full stop', () => {
    // The fold key promises one disclosure per gap; a key that stripped only
    // ASCII trailing punctuation kept `渗透测试未进行。` and `渗透测试未进行`
    // as two, double-spending MAX_GAPS_PER_AGENT slots.
    // 畳み込みキーは 1 つのギャップにつき 1 つの開示を約束する。ASCII の末尾の句読点しか除かないキーは
    // `渗透测试未进行。` と `渗透测试未进行` を 2 つとして残し、MAX_GAPS_PER_AGENT の枠を二重に消費していた。
    const text = [
      'Budget gap: 渗透测试未进行。',
      'some other line',
      'Budget gap: 渗透测试未进行',
    ].join('\n');
    expect(budgetGapDisclosures(text)).toEqual(['渗透测试未进行。']);

    // Both CJK full stops — 。(U+3002) and ．(U+FF0E) — are ZH_TAIL
    // characters, and the fold key must strip both: covering only one left
    // the double-spend open for the other.
    // CJK の句点 。(U+3002) と ．(U+FF0E) はどちらも ZH_TAIL の文字で、畳み込みキーは両方を除かなければならない。
    // 片方だけでは、もう一方で二重消費が残っていた。
    const ff0e = [
      'Budget gap: 渗透测试未进行．',
      'some other line',
      'Budget gap: 渗透测试未进行',
    ].join('\n');
    expect(budgetGapDisclosures(ff0e)).toEqual(['渗透测试未进行．']);
  });

  it('keeps a REAL Chinese gap — 无法 is a prefix of the token, not the token', () => {
    // Chinese has no word boundary, so a token is only a token when
    // punctuation, whitespace or end-of-text follows it. `无法验证…`
    // ("unable to verify…") is the exact failure this guard exists for:
    // dropping it would certify work that never happened.
    //
    // 日本語
    // 中国語には単語の区切りがないので、句読点・空白・文末が続く場合にだけトークンはトークンとなる。
    // `无法验证…`（「検証できない…」）は、まさにこのガードが防ぐための失敗である。落とすと、行われなかった作業を認定してしまう。
    expect(
      budgetGapDisclosures('Budget gap: 无法验证 Windows 矩阵的集成测试'),
    ).toEqual(['无法验证 Windows 矩阵的集成测试']);
    // A completion clause that is negated, or that carves out an exception,
    // is a real gap in either language.
    // 否定された完了の節や、例外を設ける完了の節は、どちらの言語でも本物のギャップである。
    expect(budgetGapDisclosures('Budget gap: 无 — 所有检查均未完成')).toEqual([
      '无 — 所有检查均未完成',
    ]);
    expect(
      budgetGapDisclosures('Budget gap: 无 — 除 Windows 矩阵外均已完成'),
    ).toEqual(['无 — 除 Windows 矩阵外均已完成']);
    expect(budgetGapDisclosures('Budget gap: 无障碍检查未运行')).toEqual([
      '无障碍检查未运行',
    ]);
  });

  it('keeps a REAL gap in parentheses — the paren strip fires only for placeholders', () => {
    // The strip exists for `(none — all planned checks completed)`; a
    // genuine parenthesized disclosure must survive it …
    // この除去は `(none — all planned checks completed)` のためにある。括弧に入った本物の開示はそれを生き残らなければならない……
    expect(budgetGapDisclosures('Budget gap: (chunk 2 unfetchable)')).toEqual([
      '(chunk 2 unfetchable)',
    ]);
    // … including the ones that merely START with a placeholder token: the
    // greedy leading-token class swallows them otherwise, certifying work
    // that never happened.
    // ……該当なしのトークンで「始まる」だけのものも含めて。さもないと貪欲な先頭トークンのクラスがそれを飲み込み、
    // 行われなかった作業を認定してしまう。
    for (const gap of [
      '(none of the chunk-2 checks ran — the runner died)',
      '(N/A — the Windows runner was unavailable)',
      '(no checks ran on Windows — runner unavailable)',
    ]) {
      expect(budgetGapDisclosures(`Budget gap: ${gap}`)).toEqual([gap]);
    }
    // A completion HEAD is not a completion: these merely continue with
    // an "all done" word. Dropping them certifies work that never
    // happened — the exact failure the paren strip exists to kill.
    // 完了の「頭」は完了ではない。これらは「すべて終わった」の語で続くだけである。落とすと行われなかった作業を
    // 認定する。括弧の除去がなくすために存在する失敗そのものである。
    for (const gap of [
      '(no checks — all deferred to follow-up)',
      '(nothing — every check crashed)',
      '(none — all 5 Windows checks failed to start)',
      '(none — all planned checks completed except the Windows matrix)',
    ]) {
      expect(budgetGapDisclosures(`Budget gap: ${gap}`)).toEqual([gap]);
    }
    // … and inner text merely STARTING with the template/dash shapes is
    // not a template or a dash run — the classifier is anchored, never
    // prefix-matching.
    // ……そしてテンプレートやダッシュの形で「始まる」だけの内側の文字列は、テンプレートでもダッシュの並びでもない。
    // 分類器は先頭と末尾を固定しており、接頭辞一致ではない。
    for (const gap of [
      '(<integration tests on Windows> runner unavailable)',
      '(- second-order callers untested)',
      '(* flaky reruns pending)',
    ]) {
      expect(budgetGapDisclosures(`Budget gap: ${gap}`)).toEqual([gap]);
    }
  });

  it('keeps a REAL gap bare too — one strict judgment for both forms', () => {
    // The identical gaps without parentheses are the brief's canonical
    // form; they must survive the same strict shapes, not fall to a
    // greedier bare-path class.
    // 括弧のない同じギャップは指示書の正規の形である。より貪欲な裸用のクラスに負けず、同じ厳格な形を生き残らなければならない。
    for (const gap of [
      'none of the chunk-2 checks ran — the runner died',
      'N/A — the Windows runner was unavailable',
      'no checks ran on Windows — runner unavailable',
      'no checks — all deferred to follow-up',
      'nothing — every check crashed',
      'none — all 5 Windows checks failed to start',
      'none — all planned checks completed except the Windows matrix',
      // The budget adverbial is end-anchored like its siblings: a clause
      // continuing past it discloses skipped work — in both branch forms.
      // 予算の副詞句も兄弟と同様に末尾固定。それを越えて続く節は、どちらの分岐の形でも飛ばした作業の開示である。
      'none — all checks completed within budget, but the Windows matrix never ran',
      'None (all checks completed within the tool-call budget, but the Windows matrix never ran)',
      '<integration tests on Windows> runner unavailable',
    ]) {
      expect(budgetGapDisclosures(`Budget gap: ${gap}`)).toEqual([gap]);
    }
  });

  // 【補足】stayed の慣用句・否定された完了・例外付きの完了の形は本物のギャップとして残すことを、裸と括弧付きの両方で検証する。
  it('keeps the stayed / negated-completion / exception shapes — real gaps that brush the idioms', () => {
    for (const gap of [
      // The stayed idiom is end-anchored: text continuing past `budget`
      // discloses skipped work, and `stayed` heading somewhere else
      // entirely is no completion at all.
      // stayed の慣用句は末尾固定である。`budget` を越えて続く文字列は飛ばした作業の開示であり、
      // まったく別の場所に向かう `stayed` は完了ではない。
      'N/A - stayed under budget, but the Windows matrix never ran',
      'no checks — stayed queued behind the runner outage',
      'none — stayed under budget but skipped the Windows matrix',
      // A completion word that is NEGATED is a failure report ending in
      // "completed", not completion.
      // 「否定された」完了の語は、"completed" で終わる失敗の報告であって完了ではない。
      'none — all checks crashed, none completed',
      'no checks — all deferred, nothing finished',
      // An exception quantifier between head and completion word restricts
      // the claim — `all but X completed` names the X that was not.
      // 頭と完了の語の間の例外の数量詞は主張を限定する。`all but X completed` は完了しなかった X を挙げている。
      'none — all but the Windows checks completed',
      'none — all but one check completed',
    ]) {
      expect(budgetGapDisclosures(`Budget gap: ${gap}`)).toEqual([gap]);
      expect(budgetGapDisclosures(`Budget gap: (${gap})`)).toEqual([
        `(${gap})`,
      ]);
    }
  });

  it('folds duplicate disclosures into one gap', () => {
    // An agent commonly states its gap mid-return and restates it in the
    // closing summary — one gap, not two, and duplicates must not consume
    // the count cap either.
    // エージェントは途中でギャップを述べ、最後の要約で再度述べることがよくある。それは 2 つではなく 1 つのギャップであり、
    // 重複が件数の上限を消費してもならない。
    expect(
      budgetGapDisclosures(
        'Budget gap: second-order callers\n' +
          'more prose\n' +
          'Budget gap: Second-order callers',
      ),
    ).toEqual(['second-order callers']);
    // … whether or not the restatement wraps the gap in parentheses …
    // ……言い直しがギャップを括弧で包んでいてもいなくても……
    expect(
      budgetGapDisclosures(
        'Budget gap: auth flow untested\n' + 'Budget gap: (auth flow untested)',
      ),
    ).toEqual(['auth flow untested']);
    // … and the fold survives sentence punctuation INSIDE the parens —
    // a parenthesized sentence naturally ends in a period.
    // ……そして畳み込みは括弧の「内側」の文の句読点があっても成り立つ。括弧に入った文は自然とピリオドで終わる。
    expect(
      budgetGapDisclosures(
        'Budget gap: (auth flow untested.)\n' +
          'Budget gap: auth flow untested',
      ),
    ).toEqual(['(auth flow untested.)']);
  });

  // 【補足】端末と投稿本文に届く文字列を無害化（制御文字・行区切り・双方向制御文字を空白に置換）し、
  // 1 件あたり約 160 文字、1 エージェントあたり 8 件に制限することを検証する。
  it('sanitizes and caps what will reach a terminal and the posted body', () => {
    // C1 controls, the Unicode line separators and the bidi overrides are
    // as dangerous as C0 — and U+2028 must not silently truncate the gap.
    // C1 制御文字、Unicode の行区切り、双方向の上書き文字は C0 と同じく危険であり、U+2028 でギャップが黙って切り詰められてはならない。
    const laundered = budgetGapDisclosures(
      'Budget gap: first\u2028second \u009b\u202epart',
    )[0];
    expect(laundered).toBe('first second   part');
    const long = budgetGapDisclosures(`Budget gap: ${'a'.repeat(500)}`)[0];
    expect([...long].length).toBeLessThanOrEqual(161);
    const many = budgetGapDisclosures(
      Array.from({ length: 20 }, (_, i) => `Budget gap: check ${i}`).join('\n'),
    );
    expect(many).toHaveLength(8);
  });

  it('strips markdown wrappers only in pairs — never one side', () => {
    // A trailing-only strip turned balanced Markdown into an orphan
    // backtick that pairs with the next gap's on the joined line and
    // swallows the text between them.
    // 末尾だけを除く処理は、対になった Markdown を孤立したバッククォートに変え、それが結合した行で次のギャップの
    // バッククォートと対になって、間の文字列を飲み込んでいた。
    expect(budgetGapDisclosures('Budget gap: **trace the callers**')).toEqual([
      'trace the callers',
    ]);
    expect(budgetGapDisclosures('Budget gap: callers of `parseFoo`')).toEqual([
      'callers of `parseFoo`',
    ]);
  });

  // 【補足】病的な入力（大量の改行・空白・タブ・中国語の繰り返し）でも正規表現の破滅的バックトラッキングを起こさず、
  // 線形時間で処理できることを、実測時間（expectWithinLatencyBudget、上限 1000ms × 並列実行時の倍率）で検証する。
  it('stays linear on pathological inputs', () => {
    // The previous single multiline regex was measured at 5.8 s on 98 KB
    // of newlines — quadratic backtracking from every line start. The
    // line-based scan has no cross-line class to backtrack over.
    // 以前の単一の複数行正規表現は、98 KB の改行に対して 5.8 秒かかった。各行頭からの二次的なバックトラッキングが
    // 原因である。行単位の走査には、行をまたいでバックトラックするクラスがない。
    const pathological =
      '-\n'.repeat(49_000) + ' \n> - '.repeat(20_000) + ' '.repeat(40_000);
    const t0 = performance.now();
    expect(budgetGapDisclosures(pathological)).toEqual([]);
    expectWithinLatencyBudget(performance.now() - t0, 1000, {
      poolMultiplier: 20,
    });
    // The placeholder classifier's own hazard shape — a token followed by
    // a long whitespace run — must stay linear too; it was measured
    // quadratic (seconds at 40k spaces) when its quantifiers overlapped.
    // 該当なしの分類器自身の危険な形（トークンの後に長い空白が続く）も線形でなければならない。量指定子が重なっていた
    // 頃は二次的（4 万個の空白で数秒）と測定された。
    const spaced = `Budget gap: (none${' '.repeat(160_000)}x)`;
    const t1 = performance.now();
    expect(budgetGapDisclosures(spaced)).toHaveLength(1);
    expectWithinLatencyBudget(performance.now() - t1, 1000, {
      poolMultiplier: 20,
    });
    // The line matcher's own hazard shape — a long indentation run on a
    // line that is NOT a disclosure. The pre-rewrite matcher's overlapping
    // `[ \t]*` pair backtracked quadratically here (seconds at 40k tabs);
    // the disclosure on the line above pins that a real gap still parses
    // out of the same text.
    // 行の照合器自身の危険な形は、開示ではない行の長いインデントである。書き換え前の照合器の重なった `[ \t]*` の組は
    // ここで二次的にバックトラックしていた（4 万個のタブで数秒）。上の行の開示は、同じ文字列から本物のギャップが
    // 引き続き解析できることを固定する。
    const indented = `Budget gap: ok\n${'\t'.repeat(40_000)}not a gap line`;
    const t2 = performance.now();
    expect(budgetGapDisclosures(indented)).toEqual(['ok']);
    expectWithinLatencyBudget(performance.now() - t2, 1000, {
      poolMultiplier: 20,
    });
    // The Chinese clause's own hazard shape: a token, a separator, then a long
    // run that never reaches a completion word. Its first cut chained four
    // optional groups across `\s*` — the overlapping shape this test exists
    // for — and this input is what walks it.
    // 中国語の節自身の危険な形は、トークン、区切り、そして完了の語に決して届かない長い並びである。最初の実装は
    // `\s*` をまたいで 4 つの省略可能なグループを連ねていた（このテストが対象とする重なった形）。この入力がそれを辿る。
    const zhPathological = `Budget gap: 无 — ${'检查 '.repeat(20_000)}`;
    const t3 = performance.now();
    expect(budgetGapDisclosures(zhPathological)).toHaveLength(1);
    expectWithinLatencyBudget(performance.now() - t3, 1000, {
      poolMultiplier: 20,
    });
    // And a deep-indented bullet disclosure still matches — the leading
    // whitespace lives inside the optional bullet group, not beside it.
    // そして深くインデントされた箇条書きの開示も一致する。先頭の空白は箇条書きの省略可能なグループの中にあり、その隣にはない。
    expect(
      budgetGapDisclosures(`${'\t'.repeat(4000)}- Budget gap: the check`),
    ).toEqual(['the check']);
  });
});

// 【補足】stripBudgetGapLines: 「調べた範囲で問題なし」という受領の文から開示行だけを取り除き、
// 受領そのものを開示と切り離して判定できるようにする関数のテスト。引用（> ...）はそのまま残す。
describe('stripBudgetGapLines — the receipt judged without its disclosures', () => {
  it('removes exactly the disclosure lines and keeps everything else', () => {
    expect(
      stripBudgetGapLines(
        'No new issues found — re-walked the territory.\n' +
          'Budget gap: the two remaining call-site traces\n' +
          'Everything else held.',
      ),
    ).toBe(
      'No new issues found — re-walked the territory.\nEverything else held.',
    );
  });

  it('leaves quotations of the format in place', () => {
    const text = '> Budget gap: quoted from the brief';
    expect(stripBudgetGapLines(text)).toBe(text);
  });
});

// 【補足】逆監査のラウンド上限が、規模区分ごとに 3A（差分全体を 1 人で担当）= 10、3B（区画ごとに担当）= 5、
// 巨大（明示的な期限あり）= 3 になることを検証する。3A/3B の境界は isTerritoryFanOut と同じ判定を使う。
describe('reviewBudget — the reverse-audit round cap', () => {
  it('gives each topology its own cap: ten on 3A, five on 3B, three when huge (with a clock)', () => {
    // The cap prices a ROUND, and a round costs two orders of magnitude more
    // in one topology than another: one auditor on 3A, one per non-retired
    // chunk on 3B, ~90 min on a huge PR (five of which cannot finish the PRs
    // that timed out to zero). Hence three tiers rather than one number —
    // ten on 3A because the marginal round there is a single agent on a diff
    // small enough to hold in one context, three when huge because that is
    // one audit round above the convergence floor of two (the all-dry
    // rounds-1-and-2 shape converges under any cap of two or more).
    //
    // 日本語
    // 上限は「ラウンド」の値段を付ける。ラウンドの費用はトポロジーによって 2 桁違う: 3A では監査者 1 人、
    // 3B では未完了の区画ごとに 1 人、巨大な PR では約 90 分（そのうち 5 ラウンドでは、ゼロのままタイムアウトした
    // PR を終えられない）。だから 1 つの数値ではなく 3 段階にする。3A で 10 なのは、そこでの追加のラウンドが
    // 1 つのコンテキストに収まる小さな差分に対するエージェント 1 人だから。巨大で 3 なのは、収束の下限 2 より
    // 1 ラウンド多いから（ラウンド 1 と 2 がどちらも指摘なしの形は、2 以上のどんな上限でも収束する）。
    expect(
      reviewBudget({ srcDiffLines: 100, diffLines: 100 }).reverseAuditRounds,
    ).toBe(10);
    expect(
      reviewBudget({ srcDiffLines: 2999, diffLines: 2999 }).reverseAuditRounds,
    ).toBe(5);
    expect(
      reviewBudget(
        { srcDiffLines: 3000, diffLines: 3000 },
        { hasDeadline: true },
      ).reverseAuditRounds,
    ).toBe(3);
    expect(
      reviewBudget(
        { srcDiffLines: 10_000, diffLines: 12_000 },
        { hasDeadline: true },
      ).reverseAuditRounds,
    ).toBe(3);
  });

  it('switches tiers on the topology gate, not on a second set of numbers', () => {
    // The 3A/3B boundary is `isTerritoryFanOut`'s — src ≤ 500 AND total ≤
    // 3200 — and this is what pins that the cap reads that predicate rather
    // than a copy of its constants that could drift from it. Both clauses:
    // either one crossing moves the plan to the 3B cap.
    // 3A/3B の境界は `isTerritoryFanOut` のもの（src ≤ 500 かつ total ≤ 3200）であり、このテストは上限がその述語を
    // 読み、ずれ得る定数のコピーを読んでいないことを固定する。両方の条件を確認する。どちらか一方を越えれば計画は 3B の上限に移る。
    expect(
      reviewBudget({ srcDiffLines: 500, diffLines: 3200 }).reverseAuditRounds,
    ).toBe(10);
    expect(
      reviewBudget({ srcDiffLines: 501, diffLines: 3200 }).reverseAuditRounds,
    ).toBe(5);
    expect(
      reviewBudget({ srcDiffLines: 500, diffLines: 3201 }).reverseAuditRounds,
    ).toBe(5);
    // …and the huge floor wins over the topology gate: a 3B diff at 3000
    // effective lines caps at three, not five.
    // ……そして巨大の下限はトポロジーのゲートより優先する。実効 3000 行の 3B の差分は 5 ではなく 3 が上限になる。
    expect(
      reviewBudget(
        { srcDiffLines: 3000, diffLines: 3200 },
        { hasDeadline: true },
      ).reverseAuditRounds,
    ).toBe(3);
  });

  it('keys on effective lines, not raw source — a huge lockfile diff caps too', () => {
    // effective = max(src, floor(total/8)); a mostly-generated 30,000-line
    // diff with little source still costs a huge reverse audit to re-read.
    // Pins the `effective`-vs-`src` dependence the mutation `effective` →
    // `src` would otherwise survive.
    //
    // 日本語
    // 実効的な行数 = max(src, floor(total/8))。ソースが少なくほとんど生成物の 3 万行の差分でも、巨大な逆監査で
    // 読み直す費用はかかる。`effective` を `src` に変える変異が生き残ってしまう依存関係を固定する。
    expect(
      reviewBudget(
        { srcDiffLines: 100, diffLines: 30_000 },
        { hasDeadline: true },
      ).reverseAuditRounds,
    ).toBe(3);
    expect(reviewBudget({ srcDiffLines: 100, diffLines: 30_000 }).sweep).toBe(
      true,
    );
  });

  // 【補足】どの大きさでもラウンド上限が収束に必要な最小値（3）を下回らないことを検証する。
  it('never drops below the convergence minimum', () => {
    for (const n of [0, 1, 50, 3000, 100_000]) {
      expect(
        reviewBudget({ srcDiffLines: n, diffLines: n }).reverseAuditRounds,
      ).toBeGreaterThanOrEqual(3);
    }
  });
});

// 【補足】reverseAuditRoundCap(計画, 期限の有無): 計画に保存された reverseAuditRounds を読む唯一の関数のテスト。
// 保存値は [3, その規模区分の上限] の範囲内の整数なら尊重し、範囲外・非整数・欠落・壊れた値なら区分の上限を使う。
// サイズが読めない計画は large 区分（5）に倒す（最も多いラウンドを与えないため）。
// SMALL / LARGE / HUGE はそれぞれ small・large・huge 区分に入る差分サイズのフィクスチャ。
describe('reverseAuditRoundCap — the one reader of the plan field', () => {
  const SMALL = { srcDiffLines: 100, diffLines: 100 };
  const LARGE = { srcDiffLines: 600, diffLines: 1000 };
  const HUGE = { srcDiffLines: 5000, diffLines: 5000 };

  it('passes a value the plan owns through, at every tier', () => {
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 10 } },
        true,
      ),
    ).toBe(10);
    expect(
      reverseAuditRoundCap(
        { ...LARGE, budget: { reverseAuditRounds: 5 } },
        true,
      ),
    ).toBe(5);
    expect(
      reverseAuditRoundCap(
        { ...HUGE, budget: { reverseAuditRounds: 3 } },
        true,
      ),
    ).toBe(3);
    // Below its tier but in band is honoured — nothing here inflates a cap
    // the plan itself wrote smaller.
    // 区分より下でも範囲内なら尊重する。計画自身が小さく書いた上限をここで水増しすることはない。
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 5 } },
        true,
      ),
    ).toBe(5);
  });

  it('honours a stored value in the INTERIOR of the tier-relative band', () => {
    // Every other case here sits on a boundary — at the floor, at the tier, or
    // outside — and a boundary-only suite cannot tell a tier-relative bound
    // from a constant one: mutating `v <= tier` to `v <= LARGE_…ROUNDS` passed
    // all 57 tests before these three. The interior is where the two differ.
    //
    // 日本語
    // 他のケースはすべて境界（下限、区分の上限、範囲外）にあり、境界だけのスイートでは区分に相対的な上限と
    // 定数の上限を区別できない。`v <= tier` を `v <= LARGE_…ROUNDS` に変異させても、この 3 つを足す前の 57 個の
    // テストはすべて通っていた。両者が異なるのは内側である。
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 7 } },
        true,
      ),
    ).toBe(7);
    expect(
      reverseAuditRoundCap(
        { ...LARGE, budget: { reverseAuditRounds: 4 } },
        true,
      ),
    ).toBe(4);
    // The same mutation read from the other side: a constant bound of five
    // would hand a HUGE plan the four rounds it stores, past the finishability
    // tier that is the whole reason that tier exists.
    // 同じ変異を反対側から見る。定数の上限 5 だと、HUGE の計画に保存された 4 ラウンドを渡してしまい、
    // その区分が存在する理由そのものである「終わりきれるか」の区分を越える。
    expect(
      reverseAuditRoundCap(
        { ...HUGE, budget: { reverseAuditRounds: 4 } },
        true,
      ),
    ).toBe(3);
  });

  it('clamps to the plan’s own tier, so a hand edit cannot cross topologies', () => {
    // The field is CLI-written and nothing here is the caller's to override.
    // The first two are what distinguish a tier clamp from a single global
    // bound of ten, which would have honoured both; the third (11 on a SMALL
    // plan) is clamped either way and is here for the upper edge, not for the
    // comparison.
    //
    // 日本語
    // このフィールドは CLI が書くもので、ここには呼び出し側が上書きしてよいものはない。最初の 2 つが、区分による
    // 制限と、両方を尊重してしまう 10 という単一の全体上限とを区別する。3 つ目（SMALL の計画で 11）はどちらでも
    // 制限されるので、比較のためではなく上端のためにある。
    expect(
      reverseAuditRoundCap(
        { ...HUGE, budget: { reverseAuditRounds: 10 } },
        true,
      ),
    ).toBe(3);
    expect(
      reverseAuditRoundCap(
        { ...LARGE, budget: { reverseAuditRounds: 10 } },
        true,
      ),
    ).toBe(5);
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 11 } },
        true,
      ),
    ).toBe(10);
  });

  it('reads absent, out-of-band and garbled values as the tier', () => {
    // The range is floored at HUGE_REVERSE_AUDIT_ROUNDS (3) — the smallest
    // cap the CLI writes — so 1 and 2 read as the tier, not as themselves.
    // Not because either always forces a non-converged stop: an all-dry loop
    // DOES converge under a cap of two, since the convergence check runs
    // before the cap gate. One cannot converge at all (it refuses the pair's
    // second member), and two leaves no round for a loop that reports
    // anything — so neither buys a cheaper review, only a capped verdict.
    //
    // 日本語
    // 範囲の下限は HUGE_REVERSE_AUDIT_ROUNDS（3）、つまり CLI が書く最小の上限なので、1 と 2 はそれ自身ではなく
    // 区分の値として読む。どちらも常に未収束の停止を強いるからではない。収束の確認は上限のゲートより先に行うので、
    // 全部指摘なしのループは上限 2 でも収束する。1 ではまったく収束できず（組の 2 つ目を拒否する）、2 では
    // 何かを報告するループに使えるラウンドが残らない。どちらも安いレビューにはならず、上限に達した判定になるだけである。
    for (const bad of [0, 1, 2, 2.5, '1', null] as unknown[]) {
      expect(
        reverseAuditRoundCap(
          { ...SMALL, budget: { reverseAuditRounds: bad } },
          true,
        ),
      ).toBe(10);
      expect(
        reverseAuditRoundCap(
          { ...HUGE, budget: { reverseAuditRounds: bad } },
          true,
        ),
      ).toBe(3);
    }
    // A plan with no `reverseAuditRounds` at all reads as its tier. A plan
    // that HAS one in band keeps it — see the legacy-value test below.
    // `reverseAuditRounds` を持たない計画は区分の値として読む。範囲内の値を持つ計画はそれを保つ（下の旧値のテスト参照）。
    expect(reverseAuditRoundCap(SMALL, true)).toBe(10);
    expect(reverseAuditRoundCap({ ...SMALL, budget: {} }, true)).toBe(10);
    expect(reverseAuditRoundCap(HUGE, true)).toBe(3);
  });

  it('rejects an in-band NON-INTEGER — the only guard that can catch it', () => {
    // 2.5 above is rejected by the integer guard itself (the chain tests
    // `Number.isInteger` before the `>= 3` floor), so it says nothing about
    // what the floor would have caught on its own: delete the integer guard
    // and 2.5 still falls to the floor, leaving the suite green while
    // `reverseAuditRounds: 3.5` becomes a cap of 3.5. These values sit inside
    // every tier's band and above the floor, so the integer check is the ONLY
    // thing between them and a fractional round cap.
    //
    // 日本語
    // 上の 2.5 は整数のガード自体で拒否される（`>= 3` の下限より前に `Number.isInteger` を判定する）ので、下限だけで
    // 何を防げたかについては何も言わない。整数のガードを消しても 2.5 は下限で落ち、スイートは通ったまま
    // `reverseAuditRounds: 3.5` が上限 3.5 になる。これらの値はどの区分でも範囲内かつ下限より上なので、
    // 整数の判定だけが小数のラウンド上限を防ぐ。
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 3.5 } },
        true,
      ),
    ).toBe(10);
    expect(
      reverseAuditRoundCap(
        { ...LARGE, budget: { reverseAuditRounds: 4.5 } },
        true,
      ),
    ).toBe(5);
  });

  it('honours a legacy in-band value instead of migrating it to the tier', () => {
    // A CLI that predates tiering wrote 5, and 5 is inside a 3A plan's [3, 10]
    // band. The plan states a number; a reader of a CLI-written field does not
    // get to override it. Only an absent or out-of-band value reaches the tier
    // — pinning the claim the doc comment used to get wrong in the other
    // direction ("a legacy 3A plan gets the ten rounds its topology earns").
    //
    // 日本語
    // 区分導入前の CLI は 5 を書いており、5 は 3A の計画の [3, 10] の範囲内にある。計画は数値を明言しており、
    // CLI が書いたフィールドの読み手はそれを上書きしてよくない。区分の値になるのは欠落か範囲外の値だけである。
    // 以前のドキュメントコメントが逆方向に誤っていた主張（「旧 3A の計画は、そのトポロジーが得る 10 ラウンドを得る」）を固定する。
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 5 } },
        true,
      ),
    ).toBe(5);
    expect(
      reverseAuditRoundCap(
        { ...SMALL, budget: { reverseAuditRounds: 3 } },
        true,
      ),
    ).toBe(3);
  });

  it('treats a COERCIBLE garbage size as unsized, not as a zero-line diff', () => {
    // `Number()` turns each of these into a finite number, so a coerce-then-
    // isFinite check calls them all usable and sizes the plan from a value it
    // never received. `null`, `''`, `false` and `[]` coerce to 0 and land on
    // the SMALL tier — ten rounds, the most expensive cap — for a plan whose
    // size is not known; `-5` lands there too once floored; `'1'` and
    // `'3000'` coerce to real counts and are sized as though a string were a
    // line count, `'3000'` reaching the HUGE tier rather than the fallback.
    // `JSON.stringify` writes a NaN line count as `null`, so the first shape
    // is the one a corrupted plan actually arrives in.
    //
    // 日本語
    // `Number()` はこれらをすべて有限の数に変えるので、変換してから isFinite で判定すると全部使えると見なし、受け取って
    // いない値から計画の大きさを決めてしまう。`null`・`''`・`false`・`[]` は 0 になり、サイズが不明な計画なのに
    // SMALL の区分（最も高価な 10 ラウンド）に入る。`-5` も切り捨て後はそこに入る。`'1'` と `'3000'` は実際の数に
    // 変換され、文字列を行数のように扱って大きさを決め、`'3000'` は代替値ではなく HUGE の区分に届く。
    // `JSON.stringify` は NaN の行数を `null` として書くので、壊れた計画が実際に届くのは最初の形である。
    for (const bad of [null, '', false, [], -5, '1', '3000'] as unknown[]) {
      expect(
        reverseAuditRoundCap({ srcDiffLines: bad, diffLines: bad }, true),
      ).toBe(5);
      // …including when only ONE of the pair is garbage.
      // ……組の片方「だけ」が壊れている場合も含めて。
      expect(
        reverseAuditRoundCap({ srcDiffLines: 100, diffLines: bad }, true),
      ).toBe(5);
      expect(
        reverseAuditRoundCap({ srcDiffLines: bad, diffLines: 100 }, true),
      ).toBe(5);
    }
    // A numeric-string size must not buy a tier a hand edit could not: "1"
    // would otherwise coerce a 5,800-line plan into the SMALL tier through
    // the very clamp that exists to stop it.
    // 数字の文字列のサイズで、手作業の編集では得られない区分を得てはならない。さもないと "1" が、それを防ぐために
    // 存在する制限を通じて、5,800 行の計画を SMALL の区分に変えてしまう。
    expect(
      reverseAuditRoundCap(
        {
          srcDiffLines: '1',
          diffLines: '1',
          budget: { reverseAuditRounds: 10 },
        },
        true,
      ),
    ).toBe(5);
    // Zero is a real size — an empty diff is a small diff, not an unsized one.
    // ゼロは実際のサイズである。空の差分は小さな差分であって、サイズ不明ではない。
    expect(reverseAuditRoundCap({ srcDiffLines: 0, diffLines: 0 }, true)).toBe(
      10,
    );
  });

  it('does not let reviewBudget RECORD a tier for a size it never received', () => {
    // The write path is the other half: `sane()` launders garbage into 0, and
    // 0 is a perfectly good small diff, so sizing the tier from the saned pair
    // persisted ten rounds into the plan where the flat cap persisted five.
    // 書き込み側はもう片方である。`sane()` は壊れた値を 0 に洗浄し、0 はまっとうな小さな差分なので、洗浄後の組から
    // 区分を決めると、一律の上限なら 5 を保存していた計画に 10 ラウンドを保存してしまっていた。
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      expect(
        reviewBudget({ srcDiffLines: bad, diffLines: bad }).reverseAuditRounds,
      ).toBe(5);
    }
    expect(reviewBudget({} as never).reverseAuditRounds).toBe(5);
    // …while a genuinely empty diff still records the small tier.
    // ……一方、本当に空の差分では small の区分を記録する。
    expect(
      reviewBudget({ srcDiffLines: 0, diffLines: 0 }).reverseAuditRounds,
    ).toBe(10);
  });

  it('reads a plan with no usable size as the large tier — today’s value', () => {
    // The skew case cannot be sized, and an unsized plan could be the
    // 5,800-line one. Falling back to the large tier means such a plan is
    // never handed MORE rounds than every plan already runs with.
    // 食い違いのケースはサイズを決められず、サイズ不明の計画は 5,800 行のものかもしれない。large の区分に倒すことで、
    // そのような計画に、どの計画も既に使っている以上のラウンドを渡すことはない。
    expect(reverseAuditRoundCap(undefined, true)).toBe(5);
    expect(reverseAuditRoundCap({}, true)).toBe(5);
    expect(
      reverseAuditRoundCap({ budget: { reverseAuditRounds: 10 } }, true),
    ).toBe(5);
    expect(
      reverseAuditRoundCap(
        {
          srcDiffLines: 'x',
          diffLines: 10,
          budget: { reverseAuditRounds: 10 },
        },
        true,
      ),
    ).toBe(5);
  });
});

// 【補足】予算の各フィールドが JSON.stringify で計画に書き出されても失われない（列挙可能な自身のプロパティである）ことを検証する。
describe('reviewBudget — the budget survives the trip through the plan', () => {
  it('agentToolBudget is an enumerable field of the returned object', () => {
    // The plan is written with JSON.stringify(report); a field that were a
    // getter on a prototype, or added only under some inputs, would silently
    // vanish from the plan every consumer reads. Assert the runtime shape,
    // not just the type.
    //
    // 日本語
    // 計画は JSON.stringify(report) で書かれる。プロトタイプ上のゲッターや、一部の入力でだけ追加されるフィールドは、
    // すべての利用側が読む計画から黙って消えてしまう。型だけでなく実行時の形を確認する。
    const b = reviewBudget({ srcDiffLines: 10, diffLines: 10 });
    expect(Object.keys(b)).toContain('agentToolBudget');
    expect(Object.keys(b)).toContain('reverseAuditRounds');
    expect(
      (JSON.parse(JSON.stringify(b)) as Record<string, unknown>)[
        'agentToolBudget'
      ],
    ).toBe(30);
  });
});

// 【補足】cappedRoundTier(サイズ, 操作者の上限, 期限の有無): 操作者（ユーザー設定）がラウンド上限を指定しても、
// 区分の値を「下げる」ことしかできず、上げられないことを検証する。下限（3）未満や非整数の指定は無視する。
describe('cappedRoundTier — the operator ceiling may only lower a tier', () => {
  const SMALL = { srcDiffLines: 100, diffLines: 100 };
  const LARGE = { srcDiffLines: 600, diffLines: 1000 };
  const HUGE = { srcDiffLines: 5000, diffLines: 5000 };

  it('lowers each tier to what the operator asked for', () => {
    expect(cappedRoundTier(SMALL, 4, true)).toBe(4);
    expect(cappedRoundTier(SMALL, 3, true)).toBe(3);
    expect(cappedRoundTier(LARGE, 3, true)).toBe(3);
    expect(cappedRoundTier(SMALL, 9, true)).toBe(9);
  });

  it('REFUSES to raise any tier — the asymmetry is the whole knob', () => {
    // A single operator-chosen count is what tiering removed: it is wrong for
    // at least one topology, and most wrong for the one whose cap exists to
    // stop six-hour reviews that post nothing. 20 buys nothing anywhere.
    // 操作者が選ぶ単一の回数こそ、区分化が取り除いたものである。少なくとも 1 つのトポロジーには誤りで、何も投稿しない
    // 6 時間のレビューを止めるために上限があるトポロジーにとって最も誤っている。20 はどこでも何の得にもならない。
    expect(cappedRoundTier(HUGE, 5, true)).toBe(3);
    expect(cappedRoundTier(HUGE, 20, true)).toBe(3);
    expect(cappedRoundTier(LARGE, 10, true)).toBe(5);
    expect(cappedRoundTier(SMALL, 20, true)).toBe(10);
    // Equal to the tier is not a lowering either — it changes nothing, and
    // reading it as "honoured" would make a later tier change silently pinned
    // to a number the operator picked against a different tier.
    // 区分と等しい値も下げることにはならない。何も変えず、それを「尊重した」と読むと、後で区分が変わったときに、
    // 操作者が別の区分に対して選んだ数値に黙って固定されてしまう。
    expect(cappedRoundTier(SMALL, 10, true)).toBe(10);
  });

  it('refuses a ceiling below the convergence minimum', () => {
    // Neither one nor two buys a cheaper review, though not for the same
    // reason: one refuses the convergence pair's second member so the loop can
    // never reach two dry audits, while two lets an all-dry loop converge (the
    // convergence check runs before the cap gate) but leaves no round for a
    // loop that reports anything. Both end in a capped verdict.
    //
    // 日本語
    // 1 も 2 も安いレビューにはならないが、理由は同じではない。1 は収束の組の 2 つ目を拒否するので、ループは
    // 2 回連続の指摘なしの監査に決して到達できない。2 は全部指摘なしのループを収束させる（収束の確認は上限の
    // ゲートより先に行う）が、何かを報告するループに使えるラウンドが残らない。どちらも上限に達した判定で終わる。
    for (const bad of [0, 1, 2, -3]) {
      expect(cappedRoundTier(SMALL, bad, true)).toBe(10);
      expect(cappedRoundTier(HUGE, bad, true)).toBe(3);
    }
  });

  it('ignores a ceiling that is not a whole number', () => {
    for (const bad of [3.5, Number.NaN, Number.POSITIVE_INFINITY] as number[]) {
      expect(cappedRoundTier(SMALL, bad, true)).toBe(10);
    }
    expect(cappedRoundTier(SMALL, undefined, true)).toBe(10);
  });

  it('lowers what reviewBudget RECORDS, so every reader sees one number', () => {
    // The setting has to reach the plan, not the gate: `reverseAuditRoundCap`
    // clamps a stored value into the tier band, and a lowered value is inside
    // it, so the reader honours it with no knowledge of the setting at all.
    // 設定は判定ゲートではなく計画に届かなければならない。`reverseAuditRoundCap` は保存値を区分の範囲に制限し、
    // 下げた値はその内側にあるので、読み手は設定について何も知らなくてもそれを尊重する。
    const b = reviewBudget(
      { srcDiffLines: 100, diffLines: 100 },
      { operatorRoundCap: 4 },
    );
    expect(b.reverseAuditRounds).toBe(4);
    expect(reverseAuditRoundCap({ ...SMALL, budget: b }, true)).toBe(4);
    // …and an unset ceiling records the tier, exactly as before this setting.
    // ……そして上限を設定しなければ、この設定の導入前とまったく同じく区分の値を記録する。
    expect(
      reviewBudget({ srcDiffLines: 100, diffLines: 100 }).reverseAuditRounds,
    ).toBe(10);
  });

  // 【補足】操作者の上限が reverseAuditRounds 以外の予算フィールドに影響しないことを、両者を 0 にそろえて比較することで検証する。
  it('does not let the ceiling touch any other budget field', () => {
    const plain = reviewBudget({ srcDiffLines: 900, diffLines: 900 });
    const capped = reviewBudget(
      { srcDiffLines: 900, diffLines: 900 },
      { operatorRoundCap: 3 },
    );
    expect({ ...capped, reverseAuditRounds: 0 }).toEqual({
      ...plain,
      reverseAuditRounds: 0,
    });
  });
});

// 【補足】巨大な差分のラウンド削減（5 → 3）は、明示的な期限（CI のエポックや `--deadline`）があるときだけ適用されることを検証する。
describe('the huge reduction applies only under an explicit clock — a ceiling to fit inside', () => {
  const HUGE = { srcDiffLines: 5000, diffLines: 5000 };
  const LARGE = { srcDiffLines: 900, diffLines: 900 };
  const SMALL = { srcDiffLines: 100, diffLines: 100 };

  it('a huge diff without an explicit clock is just a large 3B diff', () => {
    // Three is not a claim that a huge diff converges sooner — it has more
    // defects and more territory, and on recall it deserves MORE rounds. It is
    // a claim that five ~90-minute rounds do not fit a six-hour ceiling. The
    // premise is an EXPLICIT clock — CI's epoch or `--deadline` — not the
    // presence of a wall: the plan's default wall is sized above the run,
    // so under it the premise is absent, and trading recall away to fit a
    // ceiling that is not there is a pure loss on exactly the tier where
    // recall matters most.
    //
    // 日本語
    // 3 は、巨大な差分のほうが早く収束するという主張ではない。欠陥も担当範囲も多く、再現率の観点ではむしろ「多くの」
    // ラウンドに値する。これは、約 90 分のラウンドを 5 回行うと 6 時間の上限に収まらないという主張である。前提は
    // 「明示的な」期限（CI のエポックか `--deadline`）であって、壁（時間の上限）の存在ではない。計画の既定の壁は
    // 実行より大きく設定されているので、その下では前提がなく、存在しない上限に収めるために再現率を犠牲にするのは、
    // 再現率が最も重要な区分での純粋な損失である。
    expect(reverseAuditRoundTier(HUGE, false)).toBe(5);
    expect(reverseAuditRoundTier(HUGE, true)).toBe(3);
    expect(reviewBudget(HUGE, { hasDeadline: false }).reverseAuditRounds).toBe(
      5,
    );
    expect(reviewBudget(HUGE).reverseAuditRounds).toBe(5); // absent === no clock （省略 === 期限なし）
  });

  it('changes nothing for any other topology — this is the huge tier’s rule alone', () => {
    for (const clock of [true, false]) {
      expect(reverseAuditRoundTier(SMALL, clock)).toBe(10);
      expect(reverseAuditRoundTier(LARGE, clock)).toBe(5);
    }
    // …including the unsized fallback, which is the large tier either way.
    // ……サイズ不明の代替値も含めて。こちらはどちらの場合でも large の区分である。
    expect(reverseAuditRoundTier({}, true)).toBe(5);
    expect(reverseAuditRoundTier({}, false)).toBe(5);
  });

  it('the operator ceiling still only lowers, on both sides of the clock', () => {
    // Without a clock the huge tier is 5, so an operator asking for 4 now gets
    // it — the ceiling composes with the wider tier rather than being masked
    // by the reduction.
    // 期限がなければ巨大の区分は 5 なので、4 を求める操作者はそれを得る。上限は削減に隠されるのではなく、広い区分と組み合わさる。
    expect(cappedRoundTier(HUGE, 4, false)).toBe(4);
    expect(cappedRoundTier(HUGE, 4, true)).toBe(3); // 4 >= tier 3: no raise （4 >= 区分の 3 なので引き上げない）
    expect(cappedRoundTier(HUGE, 20, false)).toBe(5);
    expect(cappedRoundTier(HUGE, 2, false)).toBe(5); // below the floor （下限を下回る）
  });

  it('the reader clamps a recorded value against the tier IT sees', () => {
    // The four clock combinations across capture and gate, all safe. A plan
    // captured without a clock records 5; read under a clock the band is
    // [3, 3] and it is cut to 3 — conservative, which is the right direction
    // when a wall turns out to exist after all.
    // 取得時と判定時の期限の有無の 4 通りの組み合わせは、どれも安全である。期限なしで取得した計画は 5 を記録し、
    // 期限ありで読むと範囲は [3, 3] なので 3 に切り詰められる。保守的であり、結局壁があったと分かったときには正しい方向である。
    const noClock = { ...HUGE, budget: { reverseAuditRounds: 5 } };
    expect(reverseAuditRoundCap(noClock, false)).toBe(5);
    expect(reverseAuditRoundCap(noClock, true)).toBe(3);
    const withClock = { ...HUGE, budget: { reverseAuditRounds: 3 } };
    expect(reverseAuditRoundCap(withClock, true)).toBe(3);
    expect(reverseAuditRoundCap(withClock, false)).toBe(3); // in [3,5], honoured （[3,5] の範囲内なので尊重する）
  });
});

// 【補足】isFixAuditRound: 計画の incremental ブロックが「修正確認ラウンド」（posture: 'critical' の増分レビュー）を
// 正しく表しているかの判定と、それがトポロジー（isTerritoryFanOut）とラウンド上限の区分をどう切り替えるかを検証する（#10104）。
// POSTURE は有効な増分レビューの計画断片のフィクスチャ。
describe('isFixAuditRound and the topology override (#10104)', () => {
  const POSTURE = {
    incremental: {
      since: 'a'.repeat(40),
      effective: true,
      posture: 'critical',
      scope: { anchor: 'a'.repeat(40), deltaFiles: ['x.ts'], interaction: [] },
    },
  };

  it('reads the posture only from a well-formed effective block', () => {
    expect(isFixAuditRound(POSTURE)).toBe(true);
    expect(isFixAuditRound({})).toBe(false);
    expect(isFixAuditRound({ incremental: null })).toBe(false);
    expect(
      isFixAuditRound({
        incremental: { ...POSTURE.incremental, effective: false },
      }),
    ).toBe(false);
    expect(
      isFixAuditRound({
        incremental: { ...POSTURE.incremental, scope: undefined },
      }),
    ).toBe(false);
    expect(
      isFixAuditRound({
        incremental: { ...POSTURE.incremental, posture: 'CRITICAL' },
      }),
    ).toBe(false);
  });

  it('refuses the scopes the brief builder refuses — one bar across readers', () => {
    // `incrementalScopeOf` degrades to full scope when the delta list is
    // empty beside an empty interaction list, and when it carries a
    // non-string element; the shape readers must refuse the same plans, or
    // the roster fans out per territory while every brief runs full-scope.
    //
    // 日本語
    // `incrementalScopeOf` は、差分のリストが空で相互作用のリストも空のとき、また文字列でない要素を含むときに
    // 全体範囲へ退化する。形を読む側も同じ計画を拒否しなければならない。さもないと、名簿は担当範囲ごとに展開するのに
    // 各指示書は全体範囲で実行されることになる。
    const scope = POSTURE.incremental.scope;
    const divergent = [
      { ...scope, deltaFiles: [], interaction: [] },
      { ...scope, deltaFiles: ['x.ts', 42] },
      { ...scope, deltaFiles: [''] },
    ];
    for (const s of divergent) {
      expect(
        isFixAuditRound({
          incremental: { ...POSTURE.incremental, scope: s },
        }),
      ).toBe(false);
    }
    // …and neither shape flips the topology or the round-cap tier.
    // ……そしてどちらの形もトポロジーやラウンド上限の区分を切り替えない。
    const small = { srcDiffLines: 120, diffLines: 400 };
    expect(
      isTerritoryFanOut({
        ...small,
        incremental: { ...POSTURE.incremental, scope: divergent[0] },
      }),
    ).toBe(false);
    expect(
      reverseAuditRoundTier(
        {
          ...small,
          incremental: { ...POSTURE.incremental, scope: divergent[1] },
        },
        false,
      ),
    ).toBe(10);

    // …but a delta list mixing a valid path with an empty string is one the
    // brief builder ACCEPTS — `incrementalScopeOf` rejects only non-string
    // elements and filters '' AFTER admission — so the shape readers must
    // accept it too, or the briefs render an incremental frame while every
    // isFixAuditRound reader goes full: the exact two-reader disagreement
    // this bar exists to eliminate.
    //
    // 日本語
    // ……しかし有効なパスと空文字列が混じった差分のリストは、指示書の組み立て側が「受け付ける」ものである
    // （`incrementalScopeOf` は文字列でない要素だけを拒否し、'' は受け付けた「後」で除く）。形を読む側もそれを
    // 受け付けなければならない。さもないと指示書は増分の枠組みで描かれるのに、isFixAuditRound の読み手はすべて
    // 全体扱いになる。この基準がなくすために存在する、2 つの読み手の食い違いそのものである。
    expect(
      isFixAuditRound({
        incremental: {
          ...POSTURE.incremental,
          scope: { ...scope, deltaFiles: ['x.ts', ''] },
        },
      }),
    ).toBe(true);
    expect(
      isTerritoryFanOut({
        ...small,
        incremental: {
          ...POSTURE.incremental,
          scope: { ...scope, deltaFiles: ['x.ts', ''] },
        },
      }),
    ).toBe(true);
  });

  it('flips a small plan into the territory fan-out', () => {
    const small = { srcDiffLines: 120, diffLines: 400 };
    expect(isTerritoryFanOut(small)).toBe(false);
    expect(isTerritoryFanOut({ ...small, ...POSTURE })).toBe(true);
  });

  it('prices the round cap at the territory tier it flips to', () => {
    const small = { srcDiffLines: 120, diffLines: 400 };
    expect(reverseAuditRoundTier(small, false)).toBe(10);
    expect(reverseAuditRoundTier({ ...small, ...POSTURE }, false)).toBe(5);
    // …while the size reading the default wall shares never sees the
    // posture: a posture is not a size, so the same plan reads the same
    // tier with or without its incremental block.
    // ……一方、既定の壁と共有するサイズの読み取りは姿勢（posture）を見ない。姿勢はサイズではないので、同じ計画は
    // 増分ブロックの有無にかかわらず同じ区分を読む。
    expect(sizeTier({ ...small, ...POSTURE })).toBe('small');
    // The huge finishability ruling still wins under an explicit clock.
    // 明示的な期限の下では、巨大な差分の「終わりきれるか」の判定が引き続き優先する。
    const huge = { srcDiffLines: 4000, diffLines: 5000, ...POSTURE };
    expect(reverseAuditRoundTier(huge, true)).toBe(3);
  });

  it('stamps the flipped tier into the recorded budget', () => {
    const small = { srcDiffLines: 120, diffLines: 400 };
    expect(reviewBudget(small, {}).reverseAuditRounds).toBe(10);
    expect(
      reviewBudget(small, { incremental: POSTURE.incremental })
        .reverseAuditRounds,
    ).toBe(5);
  });
});

// 【補足】interactionEntryOf: 計画の相互作用エントリ（変更ファイルを import しているファイルの情報）を、
// 指示書が描画する形 `{ path, importsChanged }` だけに正規化し、描画できないエントリは null で拒否することを検証する（#10136）。
describe('interactionEntryOf — one admission for every interaction-entry reader (#10136)', () => {
  it('keeps the edge and nothing else an entry carries', () => {
    expect(
      interactionEntryOf({
        path: 'src/b.ts',
        importsChanged: ['src/a.ts'],
        seam: { kept: 1, total: 2 },
        note: 'a field no reader renders',
      }),
    ).toEqual({ path: 'src/b.ts', importsChanged: ['src/a.ts'] });
  });

  it('refuses an entry the briefs would not render', () => {
    for (const raw of [
      null,
      'src/b.ts',
      { importsChanged: ['src/a.ts'] },
      { path: '', importsChanged: ['src/a.ts'] },
      { path: 'src/b.ts' },
      { path: 'src/b.ts', importsChanged: [] },
      { path: 'src/b.ts', importsChanged: ['', 3] },
    ]) {
      expect(interactionEntryOf(raw)).toBeNull();
    }
  });
});

// 【補足】sizeTier: ラウンド上限と既定の壁（時間の上限）が共有する規模区分の判定。small / large / huge を
// 同じ算術で決め、壊れた・欠けたサイズは large とし、reverseAuditRoundTier と全区分で一致することを検証する。
describe('sizeTier — the one topology reading the caps and the default wall share', () => {
  it('names the three tiers by the same arithmetic the round cap uses', () => {
    expect(sizeTier({ srcDiffLines: 100, diffLines: 100 })).toBe('small');
    expect(sizeTier({ srcDiffLines: 500, diffLines: 3200 })).toBe('small'); // at both floors （両方の下限ちょうど）
    expect(sizeTier({ srcDiffLines: 501, diffLines: 501 })).toBe('large'); // src past the floor （src が下限を超える）
    expect(sizeTier({ srcDiffLines: 10, diffLines: 3201 })).toBe('large'); // total past the floor （total が下限を超える）
    expect(sizeTier({ srcDiffLines: 2999, diffLines: 2999 })).toBe('large');
    expect(sizeTier({ srcDiffLines: 3000, diffLines: 3000 })).toBe('huge');
    // An all-non-source diff counts at an eighth: 24,000 total → 3,000 effective.
    // ソース以外だけの差分は 1/8 で数える: 全体 24,000 行 → 実効 3,000 行。
    expect(sizeTier({ srcDiffLines: 0, diffLines: 24_000 })).toBe('huge');
    expect(sizeTier({ srcDiffLines: 0, diffLines: 23_999 })).toBe('large');
  });

  it('reads garbled or missing sizes as the large tier, like the cap does', () => {
    for (const bad of [
      {},
      { srcDiffLines: 100 },
      { diffLines: 100 },
      { srcDiffLines: -1, diffLines: 100 },
      { srcDiffLines: Number.NaN, diffLines: 100 },
      { srcDiffLines: '100' as unknown as number, diffLines: 100 },
    ]) {
      expect(sizeTier(bad)).toBe('large');
    }
  });

  it('agrees with reverseAuditRoundTier on every tier, both sides of the clock', () => {
    const byTier = { small: 10, large: 5, huge: 3 } as const;
    for (const size of [
      { srcDiffLines: 100, diffLines: 100 },
      { srcDiffLines: 900, diffLines: 900 },
      { srcDiffLines: 5000, diffLines: 5000 },
      {},
    ]) {
      const tier = sizeTier(size);
      expect(reverseAuditRoundTier(size, true)).toBe(byTier[tier]);
      expect(reverseAuditRoundTier(size, false)).toBe(
        tier === 'huge' ? 5 : byTier[tier],
      );
    }
  });
});
