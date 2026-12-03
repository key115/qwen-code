/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The subject is an agent that was never launched, on a review that certified the
// diff anyway.
//
// Every other check in this skill asks a question of an agent that ran — was it
// given the diff, did it open it, was it handed the prompt the CLI built. An agent
// that does not run leaves no transcript to ask, so its absence is invisible
// precisely because it is an absence. Dogfooded against a real PR, Agent 0 (issue
// fidelity) was simply not launched, and nothing in the run could tell.
//
// The cure is a list of who should have been there, derived from something other
// than the thing doing the launching. These tests pin that derivation.
// 日本語
// ここで扱うのは、一度も起動されなかったのに、レビューが差分を承認してしまった担当エージェントである。
// このスキルの他の検査はすべて「実行された」エージェントに問いかける（差分を渡されたか、開いたか、CLI が作ったプロンプトを受け取ったか）。
// 実行されなかったエージェントは問いかけるべき実行記録（transcript）を残さないので、その不在は不在であるがゆえに見えない。
// 実際の PR で試したところ、Agent 0（issue との整合性）が単に起動されておらず、実行中の何もそれに気づけなかった。
// 対策は「誰がいるべきだったか」の一覧を、起動する側とは別のものから導くことである。これらのテストはその導出を固定する。
// 【補足】このファイルの役割: roster.ts（計画 JSON から「起動必須の担当エージェント一覧」を決める requiredAgents ほか）のテスト。
// reviewMode（pr-worktree / local / diff-only の判定）、構成ゲート isTerritoryFanOut（ステップ 3A = 観点別 / 3B = 領域分担）、
// effort（medium / high）やリポジトリコンテキストによる担当の増減、hasExecutableScript（script-lint が必要か）、
// isPromptPath（指示ファイルの検出）を検証する。本体の利用元: lib/coverage.ts（check-coverage）、agent-prompt.ts（--roster）、compose-review.ts など。
// 役割 ID の意味（'0' = issue 整合性、'1a'〜'1e'、'2'〜'7'、'6a'〜'6d' = 敵対的ペルソナ等）は agent-briefs.ts を参照。

import { describe, it, expect } from 'vitest';
import {
  requiredAgents,
  reviewMode,
  isTerritoryFanOut,
  hasExecutableScript,
  isPromptPath,
} from './roster.js';

/** A same-repo PR: a worktree to build in, a PR number to check an issue against. （同一リポジトリの PR: ビルド用のワークツリーと、issue と照合する PR 番号を持つ） */
const PR = {
  diffPathAbsolute: '/d.txt',
  prNumber: '6766',
  ownerRepo: 'QwenLM/qwen-code',
  worktreePath: '.qwen/tmp/review-pr-6766',
  files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
  chunks: [{ id: 1, startLine: 1, endLine: 100 }],
  srcDiffLines: 200,
  diffLines: 300,
};

// 【補足】計画を受け取り、requiredAgents が返す担当のキー（'0'、'1a'、'chunk-1'、'invariant-a--<path>' など）だけの配列にする。
// `plan as never` は型検査を回避するためのキャスト。テストでは不完全・不正な形の計画もわざと渡すので、RosterPlan 型に縛らない。
const keys = (plan: unknown) => requiredAgents(plan as never).map((a) => a.key);

// 【補足】reviewMode は計画のフィールドからレビューの種類を推定する: worktreePath があれば pr-worktree（PR をワークツリーに展開）、
// untrackedFiles があれば local（未コミットの変更）、どちらもなければ diff-only（クロスリポジトリの軽量レビュー）。
describe('reviewMode — inferred from what the capturing command wrote', () => {
  it('is a PR worktree when there is a worktree', () => {
    expect(reviewMode(PR)).toBe('pr-worktree');
  });

  it('is local when the capture reported the untracked files it swept in', () => {
    expect(reviewMode({ untrackedFiles: [] })).toBe('local');
  });

  it('is diff-only when there is neither — the cross-repo lightweight path', () => {
    expect(reviewMode({ chunks: [] })).toBe('diff-only');
  });
});

// 【補足】構成ゲート isTerritoryFanOut: srcDiffLines が 500 超、または diffLines が 3200 超ならステップ 3B（領域ごとに分担）。
// `%o` は vitest のテスト名の書式指定で、引数のオブジェクトを名前に埋め込む。
describe('the topology gate', () => {
  it.each([
    [{ srcDiffLines: 500, diffLines: 3200 }, false],
    [{ srcDiffLines: 501, diffLines: 3200 }, true],
    [{ srcDiffLines: 500, diffLines: 3201 }, true],
    // Test code is where diff size lies: 200 production lines shipping 3 000 lines
    // of tests is a small change, and carving it into territories would spend most
    // of the reviewers on test files.
    // テストコードは差分の大きさを偽る。本番コード 200 行に 3,000 行のテストが付いても小さな変更であり、
    // それを領域に分割するとレビュー担当の大半をテストファイルに費やしてしまう。
    [{ srcDiffLines: 200, diffLines: 3000 }, false],
  ])('%o → territory fan-out: %s', (plan, expected) => {
    expect(isTerritoryFanOut(plan)).toBe(expected);
  });
});

// 【補足】ステップ 3A（小さめの差分）での担当一覧。観点ごとの担当がそれぞれ差分全体を読む。
// effort（medium で 6a〜6d を外す）、PR の有無（0 と 6d）、ツリーの有無（1c、7、prose-exec）、削除の有無（1b）、
// リポジトリコンテキスト（repositoryContext.requiredAgents）による追加とその制限を検証する。
describe('requiredAgents — Step 3A', () => {
  it('uses one reviewer only for the captured navigation profile', () => {
    expect(keys({ ...PR, reviewProfile: 'docs-nav' })).toEqual(['docs-nav']);
    expect(keys({ ...PR, reviewProfile: 'unknown' })).toContain('2');
    expect(keys(PR)).toContain('6a');
  });
  it('demands every dimension, because every dimension walks the whole diff', () => {
    expect(keys(PR)).toEqual(
      expect.arrayContaining([
        '0',
        '1a',
        '1c',
        '2',
        '3a',
        '3b',
        '3c',
        '4',
        '5',
        '6a',
        '6b',
        '6c',
        '7',
      ]),
    );
    // And no territory agents: there are none at this size.
    // そして領域担当（chunk-*）はいない。この規模では領域を作らないため。
    expect(keys(PR).filter((k) => k.startsWith('chunk-'))).toEqual([]);
  });

  it('drops the adversarial personas when the plan records medium effort, but keeps every other dimension', () => {
    // The personas (6a/6b/6c) are a high-only dimension; a balanced (medium)
    // review deliberately does not launch them, so they must not be *required*
    // — otherwise check-coverage flags them missing and exits 3, halting every
    // small-diff medium review. The effort is read from the plan itself
    // (`plan.effort`, written by the capturing command), never from a caller
    // argument — a roster the caller could shrink is a roster that gets shrunk.
    // ペルソナ（6a/6b/6c）は high 専用の観点で、バランス型（medium）のレビューは意図的に起動しない。そのため「必須」にしてはならない。
    // 必須にすると check-coverage が不足と判定して終了コード 3 で止まり、小さな差分の medium レビューがすべて停止する。
    // effort は呼び出し側の引数ではなく、計画自身（取得コマンドが書いた `plan.effort`）から読む。呼び出し側が縮められる一覧は、いずれ縮められてしまう。
    const med = keys({ ...PR, effort: 'medium' });
    expect(med).not.toContain('6a');
    expect(med).not.toContain('6b');
    expect(med).not.toContain('6c');
    // The counter-frame audit is a persona-tier depth pass: same gate.
    // 反対視点（counter-frame）の監査 6d はペルソナ層の深掘りなので、同じゲートに従う。
    expect(med).not.toContain('6d');
    expect(med).toEqual(
      expect.arrayContaining(['0', '1a', '2', '3a', '3b', '3c', '4', '5', '7']),
    );
    // High, and the default (no effort recorded), still demand them.
    // high と、既定（effort の記録なし）では引き続き必須。
    expect(keys({ ...PR, effort: 'high' })).toEqual(
      expect.arrayContaining(['6a', '6b', '6c', '6d']),
    );
    expect(keys(PR)).toEqual(expect.arrayContaining(['6a', '6b', '6c', '6d']));
    // The counter-frame audit alone survives the 3B topology switch: the
    // author's frame spans territories, so it stays a whole-diff agent there —
    // and a chunked PR with a strong narrative is the most frame-capturable
    // shape. Same effort gate as in 3A.
    // 3B の構成に切り替わっても残るのは反対視点の監査だけ。作者の視点（frame）は領域をまたぐので、そこでも差分全体を見る担当のままである。
    // しかも強い説明文を持つ分割された PR は、最も視点に引きずられやすい形である。effort のゲートは 3A と同じ。
    const fanOut = keys({ ...PR, srcDiffLines: 900, diffLines: 4000 });
    expect(fanOut).not.toContain('6a');
    expect(fanOut).toContain('6d');
    expect(
      keys({ ...PR, srcDiffLines: 900, diffLines: 4000, effort: 'medium' }),
    ).not.toContain('6d');
    // And no frame without a PR: a local or file-path review has no
    // description to counter and no incident to replay — 6d is gated on the
    // PR identity exactly as Agent 0 is, in both topologies.
    // PR がなければ視点もない。ローカルやファイルパス指定のレビューには反論すべき説明も再現すべき事例もない。
    // 6d は Agent 0 と同じく、どちらの構成でも PR の識別情報で制限される。
    const noPr = { ...PR, prNumber: undefined, ownerRepo: undefined };
    expect(keys(noPr)).not.toContain('6d');
    expect(keys({ ...noPr, srcDiffLines: 900, diffLines: 4000 })).not.toContain(
      '6d',
    );
    // But NO mode gate: an identity-bearing cross-repo lightweight review
    // keeps 6d — it reads the diff and the PR context, needing no tree. A
    // `&& mode !== 'diff-only'` "reconciliation" at either add site would
    // silently drop the counter-frame audit from exactly the lightweight PR
    // reviews the SKILL narration promises it to.
    // ただしモードによる制限はない。識別情報のあるクロスリポジトリの軽量レビューでも 6d は残る（差分と PR の文脈を読むだけでツリーは不要）。
    // どちらかの追加箇所に `&& mode !== 'diff-only'` という「整合化」を入れると、SKILL の説明が 6d を約束している軽量 PR レビューから、まさにその監査が黙って消える。
    expect(keys({ ...PR, worktreePath: undefined })).toContain('6d');
    expect(
      keys({
        ...PR,
        worktreePath: undefined,
        srcDiffLines: 900,
        diffLines: 4000,
      }),
    ).toContain('6d');
  });

  it('owes the prose-execution audit when the diff touches an instruction file — or when its file list is unknown', () => {
    // No prompt file in the diff: no prose to execute, no agent.
    // 差分にプロンプトファイルがなければ、実行すべき文章もなく、担当も不要。
    expect(keys(PR)).not.toContain('prose-exec');
    const withSkill = {
      ...PR,
      files: [
        ...PR.files,
        { path: 'packages/core/src/skills/bundled/review/SKILL.md' },
      ],
    };
    // A prompt file plus a tree: owed — and at medium too, unlike the
    // personas: on a prompt-file diff it is the highest-yield agent there is.
    // プロンプトファイルとツリーがあれば必要。しかもペルソナと違って medium でも必要。プロンプトファイルの差分では最も成果の大きい担当だからである。
    expect(keys(withSkill)).toContain('prose-exec');
    expect(keys({ ...withSkill, effort: 'medium' })).toContain('prose-exec');
    // Both topologies: a chunked PR touching SKILL.md still owes the execution.
    // どちらの構成でも同じ。SKILL.md に触れる分割された PR でも実行監査は必要。
    expect(
      keys({ ...withSkill, srcDiffLines: 900, diffLines: 4000 }),
    ).toContain('prose-exec');
    // And in BOTH tree'd modes: a local (uncommitted-change) review runs the
    // repository's tooling too, so `mode !== 'diff-only'` owes the audit there
    // as well — narrowing the gate to pr-worktree alone must fail here.
    // ツリーを持つ両方のモードで必要。ローカル（未コミットの変更）レビューもリポジトリのツールを実行するので、`mode !== 'diff-only'` ならそこでも監査が必要。
    // 条件を pr-worktree だけに狭めると、ここで失敗しなければならない。
    expect(
      keys({ ...withSkill, worktreePath: undefined, untrackedFiles: [] }),
    ).toContain('prose-exec');
    // Reserved directories hold their files under any basename, and the
    // pipeline's rules file is prose it provably follows: each owes the
    // audit even as the diff's ONLY prompt-path change.
    // 予約ディレクトリ内のファイルは名前によらず読み込まれ、パイプライン自身のルールファイルも確実に従われる文章である。
    // どちらも差分の唯一のプロンプトパスの変更であっても監査が必要。
    expect(
      keys({
        ...PR,
        files: [{ path: '.qwen/commands/release-notes.test.md' }],
      }),
    ).toContain('prose-exec');
    expect(
      keys({ ...PR, files: [{ path: '.qwen/review-rules.md' }] }),
    ).toContain('prose-exec');
    // A references-only diff in a skill bundle owes it too: the directory
    // marker, not the SKILL.md filename, is what rosters the audit — a PR
    // changing only `references/posting.md` (the recipe behind the
    // pipeline's one sanctioned write to a pull request) got none before.
    // スキルバンドル内の references だけの差分でも必要。監査の要否を決めるのは SKILL.md というファイル名ではなくディレクトリの目印である。
    // 以前は `references/posting.md`（パイプラインが PR に書き込む唯一の認められた手順の元）だけを変える PR には監査が付かなかった。
    expect(
      keys({
        ...PR,
        files: [
          {
            path: 'packages/core/src/skills/bundled/review/references/persistence.md',
          },
        ],
      }),
    ).toContain('prose-exec');
    // But never without a tree to run the repository's tooling in.
    // ただしリポジトリのツールを実行するツリーがなければ、決して必要としない。
    expect(
      keys({
        files: withSkill.files,
        chunks: [],
      }),
    ).not.toContain('prose-exec');
    // No `files[]` at all — a plan an older CLI wrote — is "we do not know",
    // and the answer is the one 1b gives the same input: run the audit (one
    // empty-scope return) rather than let the skew drop the role its only
    // add site owes. A recorded EMPTY list gets the same fail-safe answer
    // (`hasDeletions` is pinned the same way): the audit runs and returns a
    // documented empty scope.
    // `files[]` がまったくない（古い CLI が書いた計画）のは「分からない」であり、同じ入力に対して 1b と同じ答え、つまり監査を実行する（空の範囲を返すだけ）。
    // バージョン差のせいで、唯一の追加箇所が負うべき担当を落とさないためである。
    // 記録された「空の一覧」も同じ安全側の答えになり（`hasDeletions` も同様に固定されている）、監査は実行されて、文書化された空の範囲を返す。
    expect(keys({ ...PR, files: undefined })).toContain('prose-exec');
    expect(keys({ ...PR, files: 'junk' as unknown as never })).toContain(
      'prose-exec',
    );
    expect(keys({ ...PR, files: [] })).toContain('prose-exec');
  });

  it('skips the removed-behavior audit on a diff that removes nothing', () => {
    expect(keys(PR)).not.toContain('1b');
    expect(
      keys({
        ...PR,
        files: [{ path: 'a.ts', kind: 'source', removedLines: 3 }],
      }),
    ).toContain('1b');
  });

  it('runs the audit when the plan does not say — not knowing is not "no"', () => {
    // An agent with nothing to find costs one return. A removed guard nobody looked
    // for costs whatever it was guarding.
    // 見つけるものがない担当のコストは 1 回の返答だけ。誰も探さなかった削除済みのガードのコストは、それが守っていたものすべてである。
    expect(keys({ ...PR, files: [] })).toContain('1b');
  });

  it('asks nothing of a lightweight review that it cannot do', () => {
    // Cross-repo: the diff and nothing else. No tree to grep, none to build, and no
    // PR number in the plan to fetch an issue against. Demanding those would fail
    // every such review for not doing something impossible.
    // クロスリポジトリ: 差分以外に何もない。grep するツリーもビルドするツリーもなく、計画に issue を取得する PR 番号もない。
    // それらを要求すると、不可能なことをしなかったという理由で、そうしたレビューがすべて失敗してしまう。
    const light = { ...PR, worktreePath: undefined, prNumber: undefined };
    expect(keys(light)).not.toContain('7');
    expect(keys(light)).not.toContain('1c');
    expect(keys(light)).not.toContain('0');
    expect(keys(light)).toContain('2');
  });

  it.each([
    ['6766', true], // fetch-pr writes the number as a string （fetch-pr は番号を文字列で書く）
    [6766, true], // …a number is fine too （数値でもよい）
    [undefined, false],
    [null, false],
    [0, false],
    ['0', false],
    ['', false],
    ['not-a-number', false],
  ])('gates Agent 0 and 6d on prNumber %o → %s', (prNumber, expected) => {
    // The number arrives from a plan file, so a corrupted or absent value must
    // fail closed to "no PR" rather than demanding an issue agent that has nothing
    // to fetch — but a legitimate numeric string must still count, or every real
    // PR review loses Agent 0.
    // 番号は計画ファイルから来るので、壊れた値や欠落した値は「PR なし」として安全側に倒し、取得できるものがない issue 担当を要求してはならない。
    // 一方で正しい数字の文字列は数えなければならない。さもないと実際の PR レビューがすべて Agent 0 を失う。
    const k = keys({ ...PR, prNumber });
    expect(k.includes('0')).toBe(expected);
    // The counter-frame audit shares the prNumber conjunct, pinned here in
    // ISOLATION (ownerRepo still present): dropping `isPositivePrNumber` from
    // `countersFrame` would otherwise ship green, roster 6d on a plan its brief
    // builder throws on, and wedge `agent-prompt --roster` for the whole review.
    // 反対視点の監査も prNumber の条件を共有しており、ここでは単独で（ownerRepo は残したまま）固定する。
    // `countersFrame` から `isPositivePrNumber` を外してもテストが通ってしまうと、指示書の生成が例外を投げる計画に 6d が載り、
    // レビュー全体で `agent-prompt --roster` が動かなくなる。
    expect(k.includes('6d')).toBe(expected);
  });

  it('gates the counter-frame audit on ownerRepo in isolation too', () => {
    // A valid prNumber with no ownerRepo still has no frame to fetch: the
    // ownerRepo conjunct of `countersFrame` must hold on its own, or dropping it
    // rosters 6d on a plan the brief builder rejects.
    // prNumber が有効でも ownerRepo がなければ取得すべき視点がない。`countersFrame` の ownerRepo 条件は単独でも効く必要があり、
    // 外すと指示書の生成が拒否する計画に 6d が載ってしまう。
    expect(keys({ ...PR, ownerRepo: undefined })).not.toContain('6d');
  });

  it('asks for no issue-fidelity agent on a local review — there is no issue', () => {
    const local = {
      ...PR,
      worktreePath: undefined,
      prNumber: undefined,
      untrackedFiles: [],
    };
    expect(keys(local)).not.toContain('0');
    // But there IS a tree, so the tracer and the build still run.
    // ただしツリーはあるので、追跡担当（1c）とビルド（7）は実行する。
    expect(keys(local)).toEqual(expect.arrayContaining(['1c', '7']));
  });

  it('requires existing roles recorded by validated repository context without duplicates', () => {
    const context = {
      version: 1,
      provider: 'fake-provider',
      label: 'Example project',
      domains: ['runtime'],
      relatedPaths: ['src/runtime.ts'],
      recommendedTests: ['test:runtime'],
      requiredConfigurations: ['linux-x64'],
      requiredAgents: ['1a', '1b'],
      unverifiedDimensions: ['Alternate runtime was not exercised'],
      verificationNotes: ['Use the repository native test runner'],
    };
    // 1b is policy-permitted but data-gated away here (the diff deletes
    // nothing); a context may require it back. 1a is already required and
    // must not duplicate.
    // 1b は方針上は許可されているが、ここではデータ（差分に削除がない）によって外れている。コンテキストはそれを必須に戻せる。
    // 1a はすでに必須なので重複させてはならない。
    const roster = keys({ ...PR, repositoryContext: context });
    expect(roster).toContain('1b');
    expect(roster.filter((role) => role === '1a')).toHaveLength(1);
  });

  it('does not let repository context override the effort, topology, or mode gates', () => {
    // A manifest may require agents the policy already runs; it may not
    // inflate or wedge the run by re-adding roles the policy excludes.
    // マニフェストは方針がすでに実行する担当を必須にできるが、方針が除外する役割を加え直して、実行を膨らませたり止めたりしてはならない。
    const context = (requiredAgents: string[]) => ({
      version: 1,
      provider: 'fake-provider',
      label: 'Example project',
      domains: [],
      relatedPaths: [],
      recommendedTests: [],
      requiredConfigurations: [],
      requiredAgents,
      unverifiedDimensions: [],
      verificationNotes: [],
    });

    // The adversarial personas are a high-effort dimension: a medium review
    // stays medium even when the repository names them.
    // 敵対的ペルソナは high 専用の観点。リポジトリが名指ししても、medium のレビューは medium のまま。
    const medium = keys({
      ...PR,
      effort: 'medium',
      repositoryContext: context(['6a', '6b', '6c']),
    });
    expect(medium).not.toContain('6a');
    expect(medium).not.toContain('6b');
    expect(medium).not.toContain('6c');
    // At high effort the same requirement is honoured (and deduplicated).
    // high なら同じ要求を受け入れる（重複は除く）。
    expect(
      keys({ ...PR, repositoryContext: context(['6a']) }).filter(
        (role) => role === '6a',
      ),
    ).toHaveLength(1);

    // A lightweight review has no tree to grep: 1c cannot be required back.
    // 軽量レビューには grep するツリーがないので、1c を必須に戻すことはできない。
    const light = {
      ...PR,
      worktreePath: undefined,
      prNumber: undefined,
      repositoryContext: context(['1c']),
    };
    expect(keys(light)).not.toContain('1c');

    // test-matrix is a fan-out role: a manifest cannot require it into a
    // whole-diff (Step 3A) review, whose flow is not built around it — the
    // denial half of the gate, which a `return fanOut` → `return true`
    // regression would silently drop.
    // test-matrix は領域分担用の役割なので、マニフェストが全体差分（ステップ 3A）のレビューに必須として加えることはできない（その流れは test-matrix を前提にしていない）。
    // これはゲートの拒否側で、`return fanOut` → `return true` への退行があると黙って消えてしまう。
    expect(
      keys({ ...PR, repositoryContext: context(['test-matrix']) }),
    ).not.toContain('test-matrix');

    // A Step 3B fan-out keeps its topology: whole-diff dimension walkers and
    // the high-effort personas stay out, while 3B's own roles are honoured.
    // ステップ 3B の分担は構成を保つ。差分全体を歩く観点担当と high 専用のペルソナは入れず、3B 固有の役割は受け入れる。
    const big = { ...PR, srcDiffLines: 5000, diffLines: 6000 };
    const fanOut = keys({
      ...big,
      repositoryContext: context(['1b', '2', '6a', 'test-matrix']),
    });
    expect(fanOut).not.toContain('2');
    expect(fanOut).not.toContain('6a');
    expect(fanOut.filter((role) => role === 'test-matrix')).toHaveLength(1);
    expect(fanOut).toContain('1b');

    // 6d keeps the persona tier's effort gate: a manifest cannot re-add the
    // counter-frame audit to a medium review (a `case '6d': return true`
    // mutant ships the tier contract's contradiction green).
    // 6d はペルソナ層の effort ゲートを保つ。マニフェストが medium のレビューに反対視点の監査を加え直すことはできない
    // （`case '6d': return true` という変異体では、層の契約の矛盾がテストを通ってしまう）。
    expect(
      keys({ ...PR, effort: 'medium', repositoryContext: context(['6d']) }),
    ).not.toContain('6d');
    // …and the identity half of the same gate: a manifest cannot conjure a
    // frame onto a PR-less review — the 6d brief builder throws on such a
    // plan, so honouring this would wedge `agent-prompt --roster` for every
    // local review of a repo whose manifest names 6d (the
    // `return plan.effort !== 'medium'` mutant ships exactly that).
    // 同じゲートの識別情報側: マニフェストは PR のないレビューに視点を作り出せない。6d の指示書生成はそうした計画で例外を投げるので、
    // 受け入れるとマニフェストに 6d を書いたリポジトリのローカルレビューすべてで `agent-prompt --roster` が止まる
    // （`return plan.effort !== 'medium'` という変異体がまさにそれを起こす）。
    expect(
      keys({
        ...PR,
        prNumber: undefined,
        ownerRepo: undefined,
        repositoryContext: context(['6d']),
      }),
    ).not.toContain('6d');
    // prose-exec cannot be required into a review with no tree to execute
    // in — check-coverage would exit 3 demanding an agent that can only
    // whiff.
    // 実行するツリーのないレビューに prose-exec を必須として加えることはできない。check-coverage が空振りしかできない担当を要求して終了コード 3 になる。
    expect(
      keys({
        ...PR,
        worktreePath: undefined,
        repositoryContext: context(['prose-exec']),
      }),
    ).not.toContain('prose-exec');
    // …but on a tree'd review with NO prompt-path files, the manifest
    // re-add is honoured — the escape hatch isPromptPath's doc comment
    // promises, which a `case 'prose-exec': return false` mutant would
    // silently kill.
    // ただしツリーのあるレビューでプロンプトパスのファイルがない場合は、マニフェストによる追加を受け入れる。
    // isPromptPath のドキュメントコメントが約束する抜け道であり、`case 'prose-exec': return false` という変異体はこれを黙って無効にしてしまう。
    expect(
      keys({ ...PR, repositoryContext: context(['prose-exec']) }),
    ).toContain('prose-exec');
  });

  it('fails closed on a present-but-invalid repository context', () => {
    // Full wire shape but version 2: the exact-keys check passes, the
    // version gate throws. A try/catch-return-null wrapper around
    // repositoryContextOf would silently drop every context-required role
    // from the roster AND the coverage certification — certifying a run
    // where the agents the repository required never launched.
    // 形式は完全だがバージョンが 2: キーの厳密な一致チェックは通り、バージョンの検査が例外を投げる。
    // repositoryContextOf を try/catch で包んで null を返すようにすると、コンテキストが要求した役割が担当一覧からも網羅性の認定からも黙って消え、
    // リポジトリが要求した担当が起動していない実行を認定してしまう。
    const future = {
      version: 2,
      provider: 'fake-provider',
      label: 'Example project',
      domains: [],
      relatedPaths: [],
      recommendedTests: [],
      requiredConfigurations: [],
      requiredAgents: [],
      unverifiedDimensions: [],
      verificationNotes: [],
    };
    expect(() => keys({ ...PR, repositoryContext: future })).toThrow(
      'unsupported repositoryContext version',
    );
  });

  it('keeps the generic roster when repository context is absent', () => {
    expect(keys(PR)).not.toContain('test-matrix');
  });
});

// 【補足】#9788 で Agent 1a から独立させた 2 つの観点: 1d（言語固有の落とし穴）と 1e（ラッパー / プロキシ型の確認）。
// どちらも high 専用で、1e はさらに計画の wrapperSignal が明示的に false のときだけ外れる。
describe('requiredAgents — the angles promoted out of Agent 1a (#9788)', () => {
  it('requires the language-pitfall scan at high effort, like the personas', () => {
    expect(keys(PR)).toContain('1d');
    expect(keys({ ...PR, effort: 'high' })).toContain('1d');
    // Not knowing the effort fails safe to the full roster.
    // effort が分からなければ、安全側の全担当一覧になる。
    expect(keys({ ...PR, effort: undefined })).toContain('1d');
  });

  it('drops both angles when the plan records medium effort', () => {
    // They are a high-effort dimension, exactly like the personas: a balanced
    // review deliberately skips them, so requiring them would halt every
    // medium review of a small diff at check-coverage.
    // これらはペルソナと同じく high 専用の観点。バランス型のレビューは意図的に省くので、必須にすると小さな差分の medium レビューがすべて check-coverage で止まる。
    const med = keys({ ...PR, effort: 'medium' });
    expect(med).not.toContain('1d');
    expect(med).not.toContain('1e');
  });

  it('requires the wrapper/proxy check unless the plan explicitly says no wrapping type', () => {
    // No signal recorded — a plan an older CLI wrote — is not "no wrappers",
    // it is "we do not know", and the safe answer is to run the check: this
    // change removes the clause from 1a, so a miss here leaves the class
    // owned by nobody.
    // シグナルの記録がない（古い CLI が書いた計画）のは「ラッパーがない」ではなく「分からない」であり、安全な答えはチェックを実行すること。
    // この変更で 1a からその項目が外れたので、ここで取りこぼすとその種類の問題を誰も担当しなくなる。
    expect(keys(PR)).toContain('1e');
    expect(keys({ ...PR, wrapperSignal: true })).toContain('1e');
    expect(keys({ ...PR, wrapperSignal: 'nope' })).toContain('1e');
    expect(keys({ ...PR, wrapperSignal: false })).not.toContain('1e');
    // The explicit false drops ONLY 1e: 1d is unconditional at high effort,
    // so a refactor nesting `add('1d')` inside the wrapper gate must fail
    // here — every other fixture omits the field, which reads as true.
    // 明示的な false で外れるのは 1e だけ。1d は high では無条件なので、リファクタリングで `add('1d')` をラッパーのゲート内に入れたらここで失敗する必要がある。
    // 他のフィクスチャはすべてこのフィールドを省略しており、それは true として読まれる。
    expect(keys({ ...PR, wrapperSignal: false })).toContain('1d');
  });

  it('does not demand either in a Step 3B fan-out — a chunk agent owns the dimensions for its lines', () => {
    const big = { ...PR, srcDiffLines: 5000, diffLines: 6000 };
    expect(keys(big)).not.toContain('1d');
    expect(keys(big)).not.toContain('1e');
  });
});

// 【補足】hasExecutableScript は差分にシェルスクリプト・GitHub Actions のワークフロー・Dockerfile などが含まれ、
// script-lint の報告が必要かを判定する述語（compose-review.ts と script-lint コマンドが共有）。担当エージェントではない。
describe('hasExecutableScript — the script-lint gate predicate', () => {
  // No longer an agent requirement: the orchestrator runs `qwen review
  // script-lint` and compose-review reads its report. This predicate is what
  // both share to decide whether the lint was OWED — detected by path, the same
  // `pathTool` the command dispatches on, so the two cannot disagree.
  // もはや担当エージェントの要件ではない。オーケストレーターが `qwen review script-lint` を実行し、compose-review がその報告を読む。
  // この述語は両者が「lint が必要だったか」を判断するために共有するもので、コマンドの振り分けと同じ `pathTool` によりパスで検出するので、両者の判断が食い違わない。
  it('is never in the agent roster', () => {
    const plan = { ...PR, files: [{ path: 'deploy.sh', kind: 'source' }] };
    expect(keys(plan)).not.toContain('script-lint');
  });

  it.each([
    ['deploy.sh', true],
    ['scripts/build.bash', true],
    ['.github/workflows/ci.yml', true],
    ['Dockerfile', true],
    ['docker/api.Dockerfile', true],
    ['src/pay.ts', false], // production TS: nothing a shell linter owns （本番の TS はシェル用 lint の対象外）
    ['README.md', false],
    ['config.yml', false], // yaml, but not a workflow （YAML だがワークフローではない）
  ])('a diff touching %s is an executable script: %s', (path, owed) => {
    expect(hasExecutableScript({ files: [{ path }] })).toBe(owed);
  });

  it('is true when any one file among many is an executable script', () => {
    expect(
      hasExecutableScript({
        files: [
          { path: 'src/a.ts' },
          { path: 'src/b.ts' },
          { path: '.husky/pre-commit.sh' },
        ],
      }),
    ).toBe(true);
  });

  it('trusts fileLines only in pr-worktree — a true deletion is exempt there, but never in local/diff-only', () => {
    const wt = { worktreePath: '.qwen/tmp/review-pr-1' }; // pr-worktree mode （pr-worktree モード）
    // pr-worktree: fileLines is a real post-image count, so 0 is a TRUE deletion
    // (no file to lint) and is exempt...
    // pr-worktree: fileLines は変更後の実際の行数なので、0 は本当の削除（lint するファイルがない）であり対象外…
    expect(
      hasExecutableScript({
        ...wt,
        files: [{ path: 'gone.sh', fileLines: 0 }],
      }),
    ).toBe(false);
    // ...while a surviving file (fileLines > 0) with addedLines 0 — a removed `fi`
    // that breaks a `.sh` — is still owed.
    // …一方、残っているファイル（fileLines > 0）で addedLines が 0 の場合（`.sh` を壊す `fi` の削除など）は、引き続き lint が必要。
    expect(
      hasExecutableScript({
        ...wt,
        files: [{ path: 'broke.sh', addedLines: 0, fileLines: 12 }],
      }),
    ).toBe(true);
    // local/diff-only: the report builder writes fileLines 0 for EVERY file (no
    // post-image), so 0 is "unknown", NOT "deleted" — a surviving script must still
    // be owed, or a missing report would pass uncapped. This is the fail-open fix.
    // local / diff-only: 報告の生成側はすべてのファイルに fileLines 0 を書く（変更後のファイルがない）ので、0 は「削除」ではなく「不明」。
    // 残っているスクリプトは lint が必要とすべきで、さもないと報告の欠落が上限なしで通ってしまう。これがフェイルオープンの修正である。
    expect(
      hasExecutableScript({
        untrackedFiles: [], // local mode （ローカルモード）
        files: [{ path: 'deploy.sh', fileLines: 0 }],
      }),
    ).toBe(true);
    // Absent fileLines fails safe to owed.
    // fileLines がなければ安全側で「必要」とする。
    expect(
      hasExecutableScript({
        ...wt,
        files: [{ path: 'kept.sh', addedLines: 3 }],
      }),
    ).toBe(true);
  });
});

// 【補足】ステップ 3B（大きな差分）での担当一覧。チャンク（領域）ごとに chunk-N、領域をまたぐ test-matrix / 1c / 0 / 7 などを要求し、
// 観点別の担当は要求しない。heavy（大きく書き換えた）ファイルには不変条件の担当 invariant-a/b/c を 3 つ付ける。
describe('requiredAgents — Step 3B', () => {
  const BIG = {
    ...PR,
    srcDiffLines: 5000,
    diffLines: 6000,
    chunks: [
      { id: 1, startLine: 1, endLine: 400 },
      { id: 2, startLine: 401, endLine: 800 },
      { id: 3, startLine: 801, endLine: 1200 },
    ],
  };

  it('demands one agent per territory, plus the ones no territory can see', () => {
    expect(keys(BIG)).toEqual(
      expect.arrayContaining([
        'chunk-1',
        'chunk-2',
        'chunk-3',
        'test-matrix',
        '1c',
        '0',
        '7',
      ]),
    );
  });

  it('does not demand the dimension agents — a chunk agent owns them for its lines', () => {
    for (const dim of [
      '1a',
      '2',
      '3a',
      '3b',
      '3c',
      '4',
      '5',
      '6a',
      '6b',
      '6c',
    ]) {
      expect(keys(BIG)).not.toContain(dim);
    }
  });

  it('demands three invariant agents per heavily-rewritten file', () => {
    // One agent holding all eight checks found one of five real invariant defects
    // in a rewritten file; the same model split three ways found all five.
    // 8 つの検査をすべて 1 担当に持たせると、書き換えられたファイルの実在する不変条件の欠陥 5 件のうち 1 件しか見つからなかった。
    // 同じモデルを 3 つに分けると 5 件すべてが見つかった。
    const heavy = {
      ...BIG,
      files: [
        { path: 'src/big.ts', kind: 'source', removedLines: 9, heavy: true },
        { path: 'src/small.ts', kind: 'source', removedLines: 1, heavy: false },
      ],
    };
    expect(keys(heavy)).toEqual(
      expect.arrayContaining([
        'invariant-a--src/big.ts',
        'invariant-b--src/big.ts',
        'invariant-c--src/big.ts',
      ]),
    );
    expect(keys(heavy)).not.toContain('invariant-a--src/small.ts');
  });

  it('a heavy INTERACTION file KEEPS its invariant agents', () => {
    // The skip that used to live here rested on the merge base holding still
    // between rounds: an interaction file's full-range slice is only "already
    // cleared" while the base it is measured against has not moved. Nothing
    // enforces that — a backward base move (retargeting the PR to an older
    // base) is accepted by the anchor gate — and then the file's slice
    // carries hunks no round has read, with these three the only agents that
    // would walk them. Its chunk agent is briefed for the seam alone.
    // 以前ここにあった省略は、ラウンド間でマージベースが動かないことを前提にしていた。相互作用ファイルの全範囲スライスが「確認済み」と言えるのは、基準とするベースが動いていない間だけである。
    // それを保証するものはなく、ベースの後退（PR をより古いベースへ向け直す）はアンカーのゲートでも受け入れられる。
    // するとそのファイルのスライスには、どのラウンドも読んでいないハンクが含まれ、それを読むのはこの 3 担当だけになる。そのファイルのチャンク担当は継ぎ目（seam）のみを指示されている。
    const base = {
      ...BIG,
      files: [
        { path: 'src/delta.ts', kind: 'source', removedLines: 9, heavy: true },
        { path: 'src/seam.ts', kind: 'source', removedLines: 9, heavy: true },
      ],
    };
    const incremental = {
      ...base,
      incremental: {
        scope: {
          anchor: 'abc1234def567890',
          deltaFiles: ['src/delta.ts'],
          interaction: [
            { path: 'src/seam.ts', importsChanged: ['src/delta.ts'] },
          ],
        },
      },
    };
    const k = keys(incremental as typeof base);
    expect(k).toContain('invariant-a--src/delta.ts');
    expect(k).toContain('invariant-a--src/seam.ts');
    expect(k).toContain('invariant-b--src/seam.ts');
    expect(k).toContain('invariant-c--src/seam.ts');
  });
});

// 【補足】heavy なファイルがあっても、差分全体が 3A の規模なら不変条件担当は要求しない（3A では起動されないため）。
describe('a heavy file in a Step-3A-sized diff', () => {
  it('does NOT demand invariant agents — Step 3A never launches them', () => {
    // `heavy` is decided independently of topology: a 300-line source file with
    // ~120 changed lines clears the rewrite-ratio branch while `srcDiffLines` stays
    // under 500 — a Step 3A review. Requiring invariant agents there demanded agents
    // the review never launches, and `check-coverage` then exit-3'd an otherwise
    // complete small PR. (A real finding from a human review of this change.)
    // `heavy` は構成とは独立に決まる。300 行のソースファイルで約 120 行を変えると書き換え率の条件を満たすが、`srcDiffLines` は 500 未満でステップ 3A のレビューのままになる。
    // そこで不変条件担当を必須にすると、レビューが決して起動しない担当を要求し、`check-coverage` が本来完了している小さな PR を終了コード 3 で止めていた（この変更の人によるレビューで実際に見つかった問題）。
    const smallButHeavy = {
      ...PR, // srcDiffLines 200, diffLines 300 → Step 3A （ステップ 3A）
      files: [
        {
          path: 'src/rewritten.ts',
          kind: 'source',
          removedLines: 40,
          heavy: true,
        },
      ],
    };
    expect(isTerritoryFanOut(smallButHeavy)).toBe(false);
    const k = keys(smallButHeavy);
    expect(k).not.toContain('invariant-a--src/rewritten.ts');
    expect(k).not.toContain('invariant-b--src/rewritten.ts');
    expect(k).not.toContain('invariant-c--src/rewritten.ts');
    // It is still a normal 3A review: the dimension agents each walk the whole diff,
    // and one that walks the whole diff already sees both ends of the file.
    // 通常の 3A レビューのままである。観点担当はそれぞれ差分全体を読み、差分全体を読む担当はすでにファイルの両端を見ている。
    expect(k).toEqual(expect.arrayContaining(['1a', '2', '6a']));
  });
});

// 【補足】#10104 の修正確認ラウンド（増分レビューで incremental.posture が 'critical'）の担当一覧。
// 差分が小さくてもチャンク分担の構成になり、Agent 0（issue 整合性）は残す。posture がなければ通常の 3A として扱う。
// `'critical' as const` はリテラル型 'critical' として扱わせる指定（string に広がらないようにする）。
describe('the fix-audit roster (#10104)', () => {
  const posture = {
    since: 'a'.repeat(40),
    effective: true,
    posture: 'critical' as const,
    scope: {
      anchor: 'a'.repeat(40),
      deltaFiles: ['src/a.ts'],
      interaction: [],
    },
  };

  it('keeps Agent 0 and the territory shape on a small delta', () => {
    const plan = {
      prNumber: '123',
      ownerRepo: 'o/r',
      worktreePath: '/wt',
      srcDiffLines: 120,
      diffLines: 300,
      chunks: [{ id: 1 }, { id: 2 }],
      files: [{ path: 'src/a.ts', removedLines: 1, fileLines: 10 }],
      incremental: posture,
    };
    const keys = requiredAgents(plan).map((a) => a.key);
    // The posture's first draft dropped Agent 0 here on the claim that the
    // one Critical-grade fidelity regression — a fix commit removing
    // behaviour the issue required — is the removed-behavior audit's
    // territory. A probe through the real pipeline disproved the claim (see
    // the roster's gate comment): the class is invisible to every
    // diff-bounded auditor, so the round keeps the one pass that re-checks
    // head against the issue.
    // この方針の初稿では、ここで Agent 0 を外していた。根拠は、Critical 級の唯一の整合性の退行（issue が求める振る舞いを修正コミットが取り除く）は削除された振る舞いの監査の担当範囲だ、というもの。
    // 実際のパイプラインでの検証がその主張を否定した（roster のゲートのコメント参照）。その種類は差分の範囲に限られた監査者には見えないので、
    // ラウンドには head を issue と照合し直す唯一の確認を残す。
    expect(keys).toContain('0');
    // The chunk fan-out, not the 3A dimension set — the posture flips the
    // shared predicate whatever the narrowed delta's size says.
    // 3A の観点セットではなくチャンクの分担になる。縮小した差分の大きさが何であれ、この方針が共有の述語を切り替える。
    expect(keys).toContain('chunk-1');
    expect(keys).toContain('chunk-2');
    expect(keys).toContain('test-matrix');
    expect(keys).not.toContain('1a');
    expect(keys).not.toContain('6a');
    // The cross-chunk safety nets stay.
    // チャンクをまたぐ安全網は残す。
    expect(keys).toContain('1b');
    expect(keys).toContain('1c');
    expect(keys).toContain('7');
  });

  it('keeps Agent 0 on a fix-audit round whose published scope shows no deletion', () => {
    // The canonical hole the exclusion rationale claimed covered: behaviour
    // the PR itself added is absent at the merge base and, once a fix
    // commit removes it, absent at head — `base..head` displays it on
    // NEITHER side, `removedLines` stays 0, `hasDeletions` drops 1b, and no
    // chunk territory shows the removal. Issue fidelity reads head against
    // the issue whatever the diff displays, so the roster must require it
    // exactly on this shape.
    // 除外の理由づけが「カバー済み」とした典型的な穴: PR 自身が追加した振る舞いはマージベースには存在せず、修正コミットがそれを取り除くと head にも存在しない。
    // `base..head` はそれをどちらの側にも表示せず、`removedLines` は 0 のまま、`hasDeletions` は 1b を外し、どのチャンク領域にも削除は現れない。
    // issue 整合性の担当は、差分の表示に関係なく head を issue と照合するので、担当一覧はまさにこの形でそれを必須にしなければならない。
    const plan = {
      prNumber: '123',
      ownerRepo: 'o/r',
      worktreePath: '/wt',
      srcDiffLines: 120,
      diffLines: 300,
      chunks: [{ id: 1 }],
      files: [{ path: 'src/a.ts', removedLines: 0, fileLines: 10 }],
      incremental: posture,
    };
    const keys = requiredAgents(plan).map((a) => a.key);
    expect(keys).toContain('0');
  });

  it('keeps Agent 0 on the same plan without the posture', () => {
    const plan = {
      prNumber: '123',
      ownerRepo: 'o/r',
      worktreePath: '/wt',
      srcDiffLines: 120,
      diffLines: 300,
      chunks: [{ id: 1 }],
      files: [{ path: 'src/a.ts', removedLines: 1, fileLines: 10 }],
      incremental: { ...posture, posture: undefined },
    };
    const keys = requiredAgents(plan).map((a) => a.key);
    expect(keys).toContain('0');
    // …and reads as 3A: the dimension set, no chunk agents.
    // …そして 3A として読まれる。観点セットがあり、チャンク担当はない。
    expect(keys).toContain('1a');
    expect(keys).not.toContain('chunk-1');
  });

  it('gives a heavy file its invariant agents under the posture', () => {
    const plan = {
      prNumber: '123',
      ownerRepo: 'o/r',
      worktreePath: '/wt',
      srcDiffLines: 120,
      diffLines: 300,
      chunks: [{ id: 1 }],
      files: [
        { path: 'src/a.ts', removedLines: 0, fileLines: 10, heavy: true },
      ],
      incremental: posture,
    };
    const keys = requiredAgents(plan).map((a) => a.key);
    expect(keys).toContain('invariant-a--src/a.ts');
    expect(keys).toContain('invariant-b--src/a.ts');
    expect(keys).toContain('invariant-c--src/a.ts');
  });
});

// 【補足】isPromptPath は「エージェントが指示として従うファイル」（スキル、エージェント定義、AGENTS.md / CLAUDE.md 等、
// スラッシュコマンド、レビュールール、prompt / brief を名前に含むファイル）を検出する。true なら prose-exec（文章の実行監査）が必要になる。
describe('isPromptPath — the instruction-file detector', () => {
  it.each([
    // Skills, agent definitions, prompt directories, and prompt/brief-named files.
    // スキル、エージェント定義、プロンプト用ディレクトリ、名前に prompt / brief を含むファイル。
    ['packages/core/src/skills/bundled/review/SKILL.md', true],
    ['.claude/agents/reviewer.md', true],
    ['.qwen/agents/helper.md', true],
    ['src/prompts/system.txt', true],
    ['packages/cli/src/commands/review/lib/agent-briefs.ts', true],
    ['packages/cli/src/commands/review/agent-prompt.ts', true],
    ['docs/system-prompt.md', true],
    // Root guidance files, by each ecosystem's reserved name — standing
    // instructions with operational recipes, the motivating incident's shape.
    // 各エコシステムで予約された名前のルートのガイダンスファイル。運用手順を含む常設の指示で、きっかけとなった事例と同じ形。
    ['AGENTS.md', true],
    ['CLAUDE.md', true],
    ['QWEN.md', true],
    ['packages/cli/GEMINI.md', true],
    ['.github/copilot-instructions.md', true],
    // Slash-command definitions are prompts too — and the dot-directories
    // count NESTED as well as at the root (a `(^|\/)` → `(^)` mutant flips
    // only the nested form, the false-negative direction the doc calls the
    // expensive one).
    // スラッシュコマンドの定義もプロンプトである。ドットディレクトリはルートだけでなく入れ子でも数える
    // （`(^|\/)` → `(^)` という変異体は入れ子の形だけを反転させ、ドキュメントが高くつくと述べる見逃し方向の誤りになる）。
    ['.claude/commands/deploy.md', true],
    ['.qwen/commands/review.md', true],
    ['packages/x/.claude/agents/foo.md', true],
    // A file in a reserved directory is followed under ANY name:
    // FileCommandLoader globs **/*.md with no test filter, so a command
    // named `release-notes.test` loads live and a `.test.` basename must
    // not hide the file from the execution audit.
    // 予約ディレクトリ内のファイルは、どんな名前でも指示として従われる。FileCommandLoader はテスト除外なしで **/*.md を読み込むので、
    // `release-notes.test` という名前のコマンドも実際に読み込まれる。`.test.` を含む名前で実行監査から外してはならない。
    ['.qwen/commands/release-notes.test.md', true],
    ['.claude/agents/reviewer.test.md', true],
    ['prompts/system.test.md', true],
    // The pipeline's own review rules: load-rules reads them first and
    // bakes them into every brief, so a rules-only diff owes the audit —
    // the pre-merge review is the only gate that can execute the change.
    // パイプライン自身のレビュールール: load-rules が最初に読み込んですべての指示書に組み込むので、ルールだけの差分でも監査が必要。
    // その変更を実際に実行できるゲートはマージ前のレビューだけである。
    ['.qwen/review-rules.md', true],
    // Skill bundles, by the loader's own marker: everything prose in the
    // directory holding a SKILL.md is read AND followed (SKILL.md says so
    // of `references/posting.md` and `references/persistence.md`), so the
    // `skills/` segment rosters the audit — not one more filename. Code and
    // the bundle's own unit tests under the same segment do not: the tests
    // pin the prose, they are not followed as it.
    // スキルバンドルはローダー自身の目印で判定する。SKILL.md を含むディレクトリ内の文章はすべて読まれ、かつ従われる
    // （SKILL.md 自身が `references/posting.md` と `references/persistence.md` についてそう述べている）。
    // そのため監査の要否を決めるのはファイル名の追加ではなく `skills/` という区間である。同じ区間にあるコードやバンドル自身のユニットテストは対象外（テストは文章を固定するだけで、指示として従われはしない）。
    ['packages/core/src/skills/bundled/review/references/posting.md', true],
    ['packages/core/src/skills/bundled/review/references/persistence.md', true],
    ['.qwen/skills/triage/references/pr-workflow.md', true],
    ['packages/core/src/skills/skill-manager.ts', false],
    ['packages/core/src/skills/skill-manager.test.ts', false],
    ['packages/core/src/skills/bundled/review/SKILL.test.ts', false],
    // Singular and embedded tokens — the alternation's both halves (a
    // `briefs`-only or `prompt`-only mutant flips one of these).
    // 単数形と埋め込みのトークン。選択パターンの両側を確認する（`briefs` だけ、または `prompt` だけを見る変異体では、どちらかが反転する）。
    ['docs/brief.md', true],
    ['docs/my-prompts.md', true],
    // Test code ABOUT prompts pins them; it is not itself followed as one —
    // both exclusion spellings.
    // プロンプト「について」のテストコードはプロンプトを固定するだけで、それ自体が指示として従われることはない。除外の 2 つの綴り（.test / .spec）を確認する。
    ['packages/cli/src/commands/review/agent-prompt.test.ts', false],
    ['src/review-brief.spec.ts', false],
    // Ordinary code and docs.
    // 通常のコードとドキュメント。
    ['packages/cli/src/commands/review/drive.ts', false],
    ['README.md', false],
    // A token match, not a substring match: promptness must be a word.
    // 部分文字列ではなくトークンとして一致させる。prompt であることは単語単位で判定しなければならない。
    ['src/prompter.ts', false],
  ])('%s → %s', (path, expected) => {
    expect(isPromptPath(path)).toBe(expected);
  });
});
