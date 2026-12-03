/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pr-watch-observation.ts（PR ウォッチの「観測」側）の単体テスト。3 部構成:
// 1. detectPrTransitions(): 前回状態と新しい観測から遷移（head_change / ci_failure / merge_conflict /
//    state_change）を検出する純粋関数。初回の黙った初期化、エッジトリガー、購読フィルター、冪等キー、
//    上限件数、要約文の言語（en / zh）を検証する。
// 2. observeWorkspacePrBindings(): 1 ワークスペース分の紐付き PR を view（gh の代わりにモック関数）し、
//    実際の一時ディレクトリ上のウォッチファイルへ書き込む処理。許可ホスト、ローテーション、期限、
//    重複排除、失敗の隔離、フェイルクローズ、遅い view の巻き戻し防止などを検証する。
// 3. runPrWatchObservationTick(): 所有権取得からワークスペース巡回までの 1 ティック。
// 本番では session-pr-refresh.ts のタイマーから runPrWatchObservationTick() が呼ばれる。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FetchGitHubPullRequestViewResult,
  GitHubPullRequestView,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  detectPrTransitions,
  normalizeWatchHost,
  observeWorkspacePrBindings,
  prWatchIdentityFromUrl,
  runPrWatchObservationTick,
  PR_WATCH_VIEW_CAP,
  type PrWatchObservation,
  type PrWatchObservationDeps,
} from './pr-watch-observation.js';
import {
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_PENDING_CAP,
  prWatchFilePath,
  prWatchOwnerPath,
  readPrWatchStateSync,
  prWatchFileKey,
  writePrWatchStateSync,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

// 【補足】session-pr-bindings.js のうち scanWorkspaceBindings だけをモックに差し替え、他の export は本物を使う
// （importOriginal で元モジュールを読み込みスプレッドで残す）。既定では何も紐付けを返さない（false を返す）。
// runPrWatchObservationTick のテストで、各ワークスペースの紐付き PR を任意に注入するために使う。
// vi.mock は import より先に評価されるよう vitest によって巻き上げ（hoist）られる。
vi.mock('../routes/session-pr-bindings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../routes/session-pr-bindings.js')>();
  return { ...actual, scanWorkspaceBindings: vi.fn(async () => false) };
});

// 【補足】テスト全体で使う既定の PR 識別子（github.com の owner/repo の PR #42）。
const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};

// 【補足】既定の観測値（open・head は 'a'×40・CI passing）を作り、overrides で一部を上書きする。
// mergeable を省略すると GitHub の UNKNOWN（計算中）扱いになる点に注意。
function obs(overrides: Partial<PrWatchObservation> = {}): PrWatchObservation {
  return {
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    ...overrides,
  };
}

// 【補足】5 分間隔の検出時刻。detectPrTransitions は時計を使わない純粋関数なので、時刻は引数で与える。
const T0 = '2026-11-08T00:00:00.000Z';
const T1 = '2026-11-08T00:05:00.000Z';
const T2 = '2026-11-08T00:10:00.000Z';
const T3 = '2026-11-08T00:15:00.000Z';

// 【補足】遷移の配列から種別だけを取り出す（順序込みで比較するためのヘルパー）。
function types(transitions: Array<{ type: string }>): string[] {
  return transitions.map((t) => t.type);
}

// 【補足】要約文（summary）の言語切り替えを検証するグループ。要約は検出時に生成されウォッチファイルに
// 永続化されるため、言語が変えてよいのは summary だけで、冪等キーや状態は言語に依存してはならない。
describe('detectPrTransitions language', () => {
  // 【補足】ベースライン済みの前回状態と、head 変更・CI 失敗・コンフリクトの 3 遷移を同時に起こす観測。
  const previous: PrWatchState = {
    pr: identity,
    observedAt: T0,
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    mergeable: 'mergeable',
    ciFired: [],
    pending: [],
    delivered: [],
  };
  const firing = obs({
    headSha: 'b'.repeat(40),
    checks: 'failing',
    mergeable: 'conflicting',
    failingChecks: ['build', 'test'],
  });

  // 【補足】検証内容: 言語未指定と 'en' の要約が完全一致し（既存呼び出し側の出力が変わらない）、
  // 'en' / 'zh' それぞれ期待どおりの文言になること。SHA やチェック名はどちらの言語でもそのまま埋め込まれる。
  it('renders each summary in zh and leaves en byte-identical', () => {
    const absent = detectPrTransitions(identity, previous, firing, T0);
    const en = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'zh',
    );
    expect(absent.transitions.map((t) => t.summary)).toEqual(
      en.transitions.map((t) => t.summary),
    );
    expect(en.transitions.map((t) => t.summary)).toEqual([
      `head changed ${'a'.repeat(40)} → ${'b'.repeat(40)}`,
      'CI failing: build, test',
      'merge conflict detected',
    ]);
    expect(zh.transitions.map((t) => t.summary)).toEqual([
      `head 变更 ${'a'.repeat(40)} → ${'b'.repeat(40)}`,
      'CI 失败：build, test',
      '检测到合并冲突',
    ]);
  });

  // 【補足】検証内容: 冪等キーは言語によらず同一であり、summary 以外の状態（pending の他の項目を含む）も
  // 同一であること。キーが言語で変わると、ロケール変更をまたいで二重配信が起きうるため。
  it('keeps every transition key language-independent', () => {
    const en = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'zh',
    );
    expect(zh.transitions.map((t) => t.key)).toEqual(
      en.transitions.map((t) => t.key),
    );
    // Everything except the localized prose must be identical: the stored
    // summary is the only field the language is allowed to change.
    // ローカライズされた文章以外はすべて同一でなければならない: 言語が変えてよいのは、保存される
    // summary フィールドだけである。
    // 【補足】`{ summary: _summary, ...rest }` は分割代入で summary を取り除き、残りを rest に集める書き方。
    const strip = (state: PrWatchState) => ({
      ...state,
      pending: (state.pending ?? []).map(
        ({ summary: _summary, ...rest }) => rest,
      ),
    });
    expect(strip(zh.state)).toEqual(strip(en.state));
  });

  // 【補足】検証内容: 失敗チェック名が分からない場合、要約は名前なしの 'CI failing' / 'CI 失败' になること。
  it('renders the bare CI summary per language when no check names are known', () => {
    const noNames = obs({
      headSha: 'b'.repeat(40),
      checks: 'failing',
      mergeable: 'mergeable',
    });
    const en = detectPrTransitions(
      identity,
      previous,
      noNames,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      noNames,
      T0,
      undefined,
      'zh',
    );
    expect(en.transitions.map((t) => t.summary)).toContain('CI failing');
    expect(zh.transitions.map((t) => t.summary)).toContain('CI 失败');
  });

  // 【補足】検証内容: merged / closed の state_change 要約が言語ごとに訳されること、および冪等キーは
  // 訳文ではなく生の状態ペア（open→merged 等）から作られ、言語間で同一であること。
  it('localizes the state_change prose and keeps the token bytes', () => {
    const merged = obs({ state: 'merged', headSha: 'a'.repeat(40) });
    const closed = obs({ state: 'closed', headSha: 'a'.repeat(40) });
    const enM = detectPrTransitions(
      identity,
      previous,
      merged,
      T0,
      undefined,
      'en',
    );
    const zhM = detectPrTransitions(
      identity,
      previous,
      merged,
      T0,
      undefined,
      'zh',
    );
    const enC = detectPrTransitions(
      identity,
      previous,
      closed,
      T0,
      undefined,
      'en',
    );
    const zhC = detectPrTransitions(
      identity,
      previous,
      closed,
      T0,
      undefined,
      'zh',
    );
    expect(enM.transitions.map((t) => t.summary)).toEqual(['PR merged']);
    expect(zhM.transitions.map((t) => t.summary)).toEqual(['PR 已合并']);
    expect(enC.transitions.map((t) => t.summary)).toEqual(['PR closed']);
    expect(zhC.transitions.map((t) => t.summary)).toEqual(['PR 已关闭']);
    // The key still uses the raw state pair, never the localized prose.
    // キーは引き続き生の状態ペアを使い、ローカライズされた文章は決して使わない。
    expect(zhM.transitions.map((t) => t.key)).toEqual(
      enM.transitions.map((t) => t.key),
    );
  });

  // 【補足】検証内容: force-push で head が巻き戻った場合でも、zh の要約は中立的な「变更（変更）」であり、
  // 「前进（前進）」のような向きを含む表現を使わないこと。
  it('does not claim the head advanced when it moved back', () => {
    // head_change fires on any inequality, including a force-push rewind.
    // head_change は不一致なら何でも発火する。force-push による巻き戻しも含む。
    const rewound = obs({ headSha: 'a'.repeat(40) });
    const ahead = { ...previous, headSha: 'b'.repeat(40) };
    const zh = detectPrTransitions(
      identity,
      ahead,
      rewound,
      T0,
      undefined,
      'zh',
    );
    const summary = zh.transitions.find(
      (t) => t.type === 'head_change',
    )?.summary;
    expect(summary).toContain('head 变更');
    expect(summary).not.toContain('前进');
  });
});

// 【補足】detectPrTransitions の遷移検出ロジック本体を検証するグループ。
describe('detectPrTransitions', () => {
  // 【補足】検証内容: 前回状態が無い初回観測は、CI 失敗・コンフリクト中でも遷移を出さず、観測値だけを
  // 保存すること（ウォッチ開始時点で既にある問題を「新しい出来事」として通知しないため）。
  it('initialises a first observation silently even when failing and conflicting', () => {
    const { state, transitions } = detectPrTransitions(
      identity,
      undefined,
      obs({ checks: 'failing', mergeable: 'conflicting', title: 'First' }),
      T0,
    );
    expect(transitions).toEqual([]);
    expect(state.headSha).toBe('a'.repeat(40));
    expect(state.checks).toBe('failing');
    expect(state.mergeable).toBe('conflicting');
    expect(state.title).toBe('First');
    expect(state.observedAt).toBe(T0);
    expect(state.pending).toBeUndefined();
    expect(state.ciFired).toBeUndefined();
  });

  // 【補足】検証内容: state と observedAt だけの簡易（slim）ファイル（一覧経由で作られ headSha を持たない）
  // に初めて完全な view が来たときも、ベースライン未確立として黙って値を埋めるだけであること。
  it('fills a slim-only file silently on its first full view', () => {
    const slim: PrWatchState = {
      pr: identity,
      state: 'open',
      observedAt: T0,
    };
    const { state, transitions } = detectPrTransitions(
      identity,
      slim,
      obs({ checks: 'failing', mergeable: 'conflicting' }),
      T1,
    );
    expect(transitions).toEqual([]);
    expect(state.headSha).toBe('a'.repeat(40));
    expect(state.checks).toBe('failing');
    expect(state.mergeable).toBe('conflicting');
  });

  // 【補足】検証内容: head が変われば head_change が発火し、キーに種別、要約に新しい head が含まれること。
  it('fires head_change when the head differs', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(types(next.transitions)).toEqual(['head_change']);
    expect(next.transitions[0].key).toContain('head_change');
    expect(next.transitions[0].summary).toContain('b'.repeat(40));
  });

  // 【補足】検証内容: head が同じなら何も発火しないこと。
  it('does not fire head_change when the head is unchanged', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(identity, first.state, obs(), T1);
    expect(next.transitions).toEqual([]);
  });

  // 【補足】検証内容: 購読（events）未指定なら全種別が記録されること（head_change と ci_failure の両方）。
  it('records every type when no subscription is given', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40), checks: 'failing' }),
      T1,
    );
    expect(types(next.transitions)).toEqual(['head_change', 'ci_failure']);
  });

  // 【補足】検証内容: 購読していない種別（head_change）は戻り値の遷移からも pending からも除かれること。
  it('drops an unsubscribed type from both the transitions and pending', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40), checks: 'failing' }),
      T1,
      new Set(['ci_failure']),
    );
    expect(types(next.transitions)).toEqual(['ci_failure']);
    expect((next.state.pending ?? []).map((entry) => entry.type)).toEqual([
      'ci_failure',
    ]);
  });

  // 【補足】検証内容: 4 種類が同時に起きても、購読している state_change だけが残ること。
  it('keeps only the subscribed type when several fire at once', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({
        headSha: 'b'.repeat(40),
        checks: 'failing',
        mergeable: 'conflicting',
        state: 'closed',
      }),
      T1,
      new Set(['state_change']),
    );
    expect(types(next.transitions)).toEqual(['state_change']);
  });

  // 【補足】検証内容: ci_failure を購読していなくても ciFired（CI 失敗を発火済みの head 履歴）には記録され、
  // 後から ci_failure を購読しても、既に失敗していた同じ head について遡って発火しないこと。
  it('still records ciFired for an unsubscribed ci_failure', () => {
    // Subscribing later must not fire retroactively for a head that was
    // already failing: the bookkeeping is deliberately not filtered, the
    // same rule that makes a first observation initialise silently.
    // 後から購読しても、既に失敗していた head について遡って発火してはならない: 記録（bookkeeping）は
    // 意図的にフィルターしない。最初の観測を黙って初期化させるのと同じ規則。
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
      new Set(['head_change']),
    );
    expect(s1.transitions).toEqual([]);
    expect(s1.state.ciFired).toEqual([headA]);

    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'failing' }),
      T2,
      new Set(['head_change', 'ci_failure']),
    );
    expect(s2.transitions).toEqual([]);
  });

  // 【補足】検証内容: head A で CI 失敗 → head B で CI 失敗 → force-push で A に戻る、という流れで、
  // ci_failure は head ごとに 1 回（A と B の計 2 回）だけ発火し、A への再訪では head_change だけが出ること。
  it('fires ci_failure once per head across a force-push revisit', () => {
    const headA = 'a'.repeat(40);
    const headB = 'b'.repeat(40);
    // Baseline A as passing so its first failure fires and enters ciFired.
    // A を passing でベースライン化し、その最初の失敗が発火して ciFired に入るようにする。
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    expect(s0.transitions).toEqual([]);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['ci_failure']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headB, checks: 'failing' }),
      T2,
    );
    expect(types(s2.transitions)).toEqual(['head_change', 'ci_failure']);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ headSha: headA, checks: 'failing' }),
      T3,
    );
    // Back to A: head_change fires, ci_failure does not (A is in ciFired).
    // ci_failure fired twice total (A at s1, B at s2), not three times.
    // A に戻る: head_change は発火するが、ci_failure は発火しない（A は ciFired にある）。
    // ci_failure の発火は合計 2 回（s1 で A、s2 で B）で、3 回ではない。
    expect(types(s3.transitions)).toEqual(['head_change']);
    expect(s3.state.ciFired).toEqual([headA, headB]);
  });

  // 【補足】検証内容: 新しい head の最初の観測が既に failing なら、head_change と同時に ci_failure も発火すること
  // （新しい head では比較がリセットされる）。
  it('fires ci_failure for a new head whose first observation is failing', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: 'b'.repeat(40), checks: 'failing' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['head_change', 'ci_failure']);
  });

  // 【補足】検証内容: 同じ head が失敗し続けている間は ci_failure を再発火しないこと（エッジトリガー）。
  it('does not fire ci_failure again while the same head keeps failing', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['ci_failure']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'failing' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
  });

  // 【補足】検証内容: 初回観測で既に失敗していた PR は、2 回目の観測でも同じ head で失敗が続く限り何も発火せず、
  // ciFired も空のままであること（初回は黙って初期化するので ciFired に入らないが、「前回も failing」で抑止される）。
  it('fires nothing when a PR is already failing at its first two observations', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA, checks: 'failing' }),
      T0,
    );
    expect(s0.transitions).toEqual([]);
    // The next sweep still failing on the same head is not a new edge, even
    // though the silent first observation never put the head in ciFired.
    // 次の巡回で同じ head がまだ失敗していても、新しいエッジではない。黙って初期化した最初の観測が
    // その head を ciFired に入れていなくても同じ。
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(s1.transitions).toEqual([]);
    expect(s1.state.ciFired).toBeUndefined();
  });

  // 【補足】検証内容: 同じ head で失敗 → 回復（passing）→ 再び失敗、となっても、その head が ciFired の履歴に
  // 残っている限り 2 回目の ci_failure は出ないこと（フレーキーなテストで何度も通知しないため）。
  it('does not re-fire ci_failure after recovery while the head stays in history', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'passing' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ headSha: headA, checks: 'failing' }),
      T3,
    );
    // Still once per head: A is in ciFired, so no second ci_failure.
    // それでも head ごとに 1 回: A は ciFired にあるので、2 回目の ci_failure は無い。
    expect(s3.transitions).toEqual([]);
  });

  // 【補足】検証内容: ci_failure の要約に載る失敗チェック名は最大 5 件（FAILING_CHECKS_IN_SUMMARY）で、
  // 6 件目は切り捨てられること。
  it('names up to five failing checks in the ci_failure summary', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const names = [
      'w1 / j1',
      'w2 / j2',
      'w3 / j3',
      'w4 / j4',
      'w5 / j5',
      'w6 / j6',
    ];
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ checks: 'failing', failingChecks: names }),
      T1,
    );
    const failure = s1.transitions.find((t) => t.type === 'ci_failure');
    expect(failure?.summary).toBe(
      'CI failing: w1 / j1, w2 / j2, w3 / j3, w4 / j4, w5 / j5',
    );
  });

  // 【補足】検証内容: merge_conflict はコンフリクト状態に「入った」ときだけ発火するエッジトリガーで、
  // conflicting → mergeable → conflicting と往復すれば 2 回発火すること。
  it('edge-triggers merge_conflict (conflicting → mergeable → conflicting fires twice)', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['merge_conflict']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'mergeable' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ mergeable: 'conflicting' }),
      T3,
    );
    expect(types(s3.transitions)).toEqual(['merge_conflict']);
  });

  // 【補足】検証内容: コンフリクトが続いている間は再発火しないこと。
  it('does not re-fire merge_conflict while the PR stays conflicting', () => {
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ mergeable: 'mergeable' }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['merge_conflict']);
    // Edge-triggered, not level-triggered: a second consecutive conflicting
    // observation must not append another merge_conflict (or a PR that stays
    // conflicting would prompt every tick until the pending cap evicts).
    // レベルトリガーではなくエッジトリガー: 連続 2 回目の conflicting 観測で merge_conflict を追加しては
    // ならない（さもないと、コンフリクトが続く PR が、pending の上限で押し出されるまで毎ティック通知してしまう）。
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'conflicting' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
  });

  // 【補足】検証内容: mergeable が UNKNOWN（未指定）の観測が続いた後で初めて conflicting になったら発火すること
  // （一度も分かっていないマージ可否は「非コンフリクト」とみなす）。
  it('fires a first conflicting after UNKNOWN views', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    // mergeable UNKNOWN (absent) — stored stays undefined.
    // mergeable が UNKNOWN（未指定）— 保存値は undefined のまま。
    const s1 = detectPrTransitions(identity, s0.state, obs(), T1);
    expect(s1.state.mergeable).toBeUndefined();
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'conflicting' }),
      T2,
    );
    expect(types(s2.transitions)).toEqual(['merge_conflict']);
  });

  // 【補足】検証内容: UNKNOWN の観測は保存済みの mergeable（conflicting）を上書きせず、何も発火しないこと。
  // 上書きすると、次に conflicting が来たとき誤って再発火してしまう。
  it('preserves the stored mergeable on UNKNOWN and emits nothing', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    const s2 = detectPrTransitions(identity, s1.state, obs(), T2);
    expect(s2.transitions).toEqual([]);
    expect(s2.state.mergeable).toBe('conflicting');
  });

  // 【補足】検証内容: state_change は open から離れるとき（closed / merged）だけ発火し、再オープン（→open）では
  // 発火しないこと。再オープン後に再び閉じれば（ここでは merged）また発火する。
  it('fires state_change leaving open and again after a reopen', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ state: 'closed' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['state_change']);
    expect(s1.transitions[0].summary).toBe('PR closed');
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ state: 'open' }),
      T2,
    );
    // Reopen returns to open: no state_change (it only fires leaving open).
    // 再オープンで open に戻る: state_change は出ない（open から離れるときだけ発火する）。
    expect(s2.transitions).toEqual([]);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ state: 'merged' }),
      T3,
    );
    expect(types(s3.transitions)).toEqual(['state_change']);
    expect(s3.transitions[0].summary).toBe('PR merged');
  });

  // 【補足】検証内容: リポジトリ名が長く冪等キーが上限（200 文字）を超える場合、キーは
  // 'pr-state:h:<40 桁 hex>'（SHA-256 の先頭 40 桁）に置き換えられ、同じ入力からは常に同じキーになること。
  it('hashes an over-length key deterministically', () => {
    const longIdentity: PrWatchIdentity = {
      host: 'github.com',
      repo: `${'o'.repeat(120)}/${'r'.repeat(120)}`,
      number: 42,
    };
    const s0 = detectPrTransitions(longIdentity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      longIdentity,
      s0.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    const key = s1.transitions[0].key;
    expect(key).toMatch(/^pr-state:h:[0-9a-f]{40}$/);
    // Deterministic: same inputs reproduce the same key.
    // 決定的: 同じ入力からは同じキーが再現される。
    const again = detectPrTransitions(
      longIdentity,
      s0.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(again.transitions[0].key).toBe(key);
  });

  // 【補足】検証内容: 配信時にキーへロールグループの接尾辞（最長 ':untyped' の 8 文字）が付くことを見越して、
  // 生キーが「接尾辞込みで 200 文字以内」ならそのまま、1 文字でも超えるならハッシュ化されること（境界値テスト）。
  it('reserves room for the role-group suffix at the key cap boundary', () => {
    // raw key length is 131 + repo.length for a head_change between two
    // 40-char heads at PR #42: repo 61 -> raw 192 (192 + ':untyped' = 200,
    // kept literal); repo 62 -> raw 193 (193 + 8 = 201 > 200, must hash).
    // PR #42 で 40 文字の head 同士の head_change の場合、生キーの長さは 131 + repo の長さ:
    // repo が 61 文字 → 生キー 192（192 + ':untyped' = 200 で、そのまま使う）。
    // repo が 62 文字 → 生キー 193（193 + 8 = 201 > 200 なので、ハッシュ化が必要）。
    const headChangeKey = (repo: string): string => {
      const id: PrWatchIdentity = { host: 'github.com', repo, number: 42 };
      const s0 = detectPrTransitions(id, undefined, obs(), T0);
      const s1 = detectPrTransitions(
        id,
        s0.state,
        obs({ headSha: 'b'.repeat(40) }),
        T1,
      );
      return s1.transitions[0].key;
    };
    const atCap = headChangeKey(`${'o'.repeat(30)}/${'r'.repeat(30)}`);
    expect(atCap.startsWith('pr-state:')).toBe(true);
    expect(atCap.length + ':untyped'.length).toBeLessThanOrEqual(200);
    const overCap = headChangeKey(`${'o'.repeat(30)}/${'r'.repeat(31)}`);
    expect(overCap).toMatch(/^pr-state:h:[0-9a-f]{40}$/);
    expect(overCap.length + ':untyped'.length).toBeLessThanOrEqual(200);
  });

  // 【補足】検証内容: 上限を超えて CI 失敗の head が増えても ciFired は PR_WATCH_CI_FIRED_CAP 件に保たれ、
  // 残るのは最新の head であること（末尾が最後に失敗した head）。
  it('keeps the newest ciFired heads at the cap', () => {
    let state = detectPrTransitions(identity, undefined, obs(), T0).state;
    for (let i = 0; i < PR_WATCH_CI_FIRED_CAP + 3; i += 1) {
      const head = `${i}`.padStart(40, '0');
      state = detectPrTransitions(
        identity,
        state,
        obs({ headSha: head, checks: 'failing' }),
        new Date(Date.parse(T0) + (i + 1) * 60_000).toISOString(),
      ).state;
    }
    expect(state.ciFired).toHaveLength(PR_WATCH_CI_FIRED_CAP);
    expect(state.ciFired?.[state.ciFired.length - 1]).toBe(
      `${PR_WATCH_CI_FIRED_CAP + 2}`.padStart(40, '0'),
    );
  });

  // 【補足】検証内容: 配信されないまま pending が上限を超えると、古いものから捨てられ最新 CAP 件が残ること。
  it('caps pending at the limit, dropping the oldest', () => {
    let state = detectPrTransitions(identity, undefined, obs(), T0).state;
    const total = PR_WATCH_PENDING_CAP + 4;
    const at = (i: number) =>
      new Date(Date.parse(T0) + i * 60_000).toISOString();
    // Each head change appends a pending transition; nothing drains here.
    // head 変更のたびに pending の遷移が追加される。ここでは何もドレイン（配信）しない。
    for (let i = 0; i < total; i += 1) {
      state = detectPrTransitions(
        identity,
        state,
        obs({ headSha: `${i}`.padStart(40, '0') }),
        at(i + 1),
      ).state;
    }
    expect(state.pending).toHaveLength(PR_WATCH_PENDING_CAP);
    // Pin the direction, not just the length: the newest entries survive.
    // The oldest surviving transition is iteration (total - cap), stamped
    // total - cap + 1; the newest is the final iteration, stamped total. A
    // slice(0, cap) that keeps the oldest would pass the length assertion
    // but fail both endpoints.
    // 長さだけでなく向きも固定する: 残るのは最新のエントリ。生き残る最古の遷移は (total - cap) 回目の反復で、
    // 時刻 total - cap + 1 が刻まれる。最新は最後の反復で、時刻 total。最古を残す slice(0, cap) では、
    // 長さの検査は通っても両端の検査に失敗する。
    expect(state.pending?.[0]?.detectedAt).toBe(
      at(total - PR_WATCH_PENDING_CAP + 1),
    );
    expect(state.pending?.[PR_WATCH_PENDING_CAP - 1]?.detectedAt).toBe(
      at(total),
    );
  });

  // 【補足】検証内容: 観測で状態を作り直しても、lastBoundAt（最後に紐付いた時刻）と delivered（配信済みキー）は
  // 前回から引き継がれること。これらは観測ではなく配信・紐付け側が管理する項目のため。
  it('preserves lastBoundAt and delivered across observations', () => {
    const previous: PrWatchState = {
      pr: identity,
      lastBoundAt: T0,
      observedAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      delivered: ['pr-state:owner/repo#42:head_change:x:y'],
    };
    const { state } = detectPrTransitions(
      identity,
      previous,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(state.lastBoundAt).toBe(T0);
    expect(state.delivered).toEqual(previous.delivered);
  });
});

// 【補足】以下は observeWorkspacePrBindings / runPrWatchObservationTick テスト用のヘルパー。
// prUrl: PR の URL を作る。binding: 1 セッション分の紐付け要約（SessionPrBindingSummary）を作る。
// okResult: gh による PR view 成功結果（FetchGitHubPullRequestViewResult）を作る。
function prUrl(
  number: number,
  repo = 'owner/repo',
  host = 'github.com',
): string {
  return `https://${host}/${repo}/pull/${number}`;
}

function binding(
  number: number,
  state?: 'open' | 'merged' | 'closed',
  repo = 'owner/repo',
  host = 'github.com',
): SessionPrBindingSummary {
  return {
    sessionId: 's1',
    workspaceCwd: '/ws',
    prs: [
      {
        number,
        url: prUrl(number, repo, host),
        ...(state !== undefined ? { state } : {}),
      },
    ],
  };
}

function okResult(
  url: string,
  overrides: Partial<GitHubPullRequestView> = {},
): FetchGitHubPullRequestViewResult {
  return {
    kind: 'ok',
    view: {
      url,
      title: 'Title',
      headSha: 'a'.repeat(40),
      state: 'open',
      checks: 'passing',
      failingChecks: [],
      ...overrides,
    },
  };
}

// 【補足】observeWorkspacePrBindings を、実際の一時ウォッチディレクトリとロック（PathMutexRegistry）で動かす
// グループ。gh による PR view は viewPullRequest にモック関数を渡して置き換える。
describe('observeWorkspacePrBindings', () => {
  let dir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-obs-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】observeWorkspacePrBindings に渡す依存を作る。許可ホストは github.com のみ、現在時刻は T1 固定。
  // overrides で events / eventsForHost / log / now などを差し替える。
  function makeDeps(
    view: (url: string) => Promise<FetchGitHubPullRequestViewResult>,
    overrides: Partial<PrWatchObservationDeps> = {},
  ): PrWatchObservationDeps {
    return {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(T1),
      ...overrides,
    };
  }

  // 【補足】検証内容: ホスト正規化（小文字化・`www.` 除去）と、PR URL からのウォッチ識別子の導出。
  // `/files` 付きの URL も同じ PR として扱い、URL でない文字列は undefined になること。
  it('normalises hosts and derives the watch identity from a binding URL', () => {
    expect(normalizeWatchHost('WWW.GitHub.com')).toBe('github.com');
    expect(prWatchIdentityFromUrl(prUrl(42))).toEqual(identity);
    expect(
      prWatchIdentityFromUrl('https://www.github.com/owner/repo/pull/42/files'),
    ).toEqual(identity);
    expect(prWatchIdentityFromUrl('not a url')).toBeUndefined();
  });

  // 【補足】検証内容: 1 回目の巡回はファイルを作るだけで pending は空、2 回目に head が変わると
  // pending に head_change が積まれること（ファイル経由で前回状態が引き継がれる一連の流れの確認）。
  // `!` は非 null アサーション（undefined でないとコンパイラに伝える。実行時検査はない）。
  it('writes a first observation silently and a later head change to pending', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const first = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
    );
    expect(first).toEqual({ consumed: 1, observed: 1, failed: 0 });
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const stored = readPrWatchStateSync(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
      expect(stored.state.pending).toBeUndefined();
    }
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const second = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    expect(second.observed).toBe(1);
    const after = readPrWatchStateSync(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual(['head_change']);
    }
  });

  // 【補足】検証内容: deps.events で ci_failure だけを購読すると、head_change も起きているのに
  // ウォッチファイルの pending には ci_failure だけが書かれること。
  it('writes no transition the subscription excludes', async () => {
    // The sweep-level witness for the view call site. The detector's filter
    // has its own direct cases, but only this one proves the sweep passes its
    // subscription down: dropping `deps.events` at the call site leaves every
    // other case in this file green.
    // view 呼び出し箇所に対する巡回レベルの証人（witness）。検出器のフィルターには専用の直接テストがあるが、
    // 巡回が購読を下位に渡していることを証明するのはこのテストだけ: 呼び出し箇所で `deps.events` を
    // 落としても、このファイルの他のケースはすべて通ってしまう。
    const view = vi.fn(async (url: string) => okResult(url));
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40), checks: 'failing' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        now: () => Date.parse(T2),
        events: new Set(['ci_failure']),
      }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const after = readPrWatchStateSync(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual(['ci_failure']);
    }
  });

  // 【補足】検証内容: ホストごとの購読（eventsForHost）が空集合を返すホストの PR は、許可ホストであっても
  // view 自体を行わない（consumed 0）こと。GitHub API の呼び出しを無駄にしないため。
  it('skips a host the per-host subscription does not cover, without a view', async () => {
    // Under the alias, an allowed host no channel covers subscribes nothing.
    // Spending a view there would be a request nobody can receive.
    // エイリアス下では、どのチャネルも対象としない許可ホストは何も購読しない。
    // そこで view を消費しても、誰も受け取れないリクエストになるだけ。
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, undefined, 'owner/repo', 'ghe.example.com')],
      makeDeps(view, {
        allowedHosts: new Set(['github.com', 'ghe.example.com']),
        eventsForHost: (host) =>
          host === 'github.com' ? new Set(['head_change']) : new Set(),
      }),
    );
    expect(result).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: events（全種別）と eventsForHost（ci_failure のみ）の両方が渡されたとき、
  // ホストごとの購読が優先され、pending には ci_failure だけが入ること。
  it('prefers the per-host subscription over the global set', async () => {
    // The alias path passes no global set; the per-host one must be the one
    // the detector sees, or every type would fire on an aliased host.
    // エイリアス経路はグローバル集合を渡さない。検出器が見るのはホストごとの集合でなければならず、
    // さもないとエイリアス対象のホストで全種別が発火してしまう。
    const view = vi.fn(async (url: string) => okResult(url));
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40), checks: 'failing' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        now: () => Date.parse(T2),
        events: new Set([
          'head_change',
          'ci_failure',
          'merge_conflict',
          'state_change',
        ]),
        eventsForHost: () => new Set(['ci_failure']),
      }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const after = readPrWatchStateSync(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual(['ci_failure']);
    }
  });

  // 【補足】検証内容: view 結果の mergeable がウォッチファイルと検出器まで届き、conflicting への変化で
  // merge_conflict が pending に積まれること（view → 観測値の変換 observationFromView の配線確認）。
  it('plumbs the view mergeable into the watch file and conflict detection', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const view = vi.fn(async (url: string) =>
      okResult(url, { mergeable: 'mergeable' }),
    );
    // Baseline observation initialises silently.
    // ベースラインの観測は黙って初期化する。
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T0) }),
    );
    // A conflicting view must reach the detector: the watch file carries
    // mergeable and a merge_conflict pending entry (pins observationFromView).
    // conflicting の view は検出器まで届かなければならない: ウォッチファイルには mergeable と
    // merge_conflict の pending エントリが入る（observationFromView を固定する）。
    view.mockImplementation(async (url: string) =>
      okResult(url, { mergeable: 'conflicting' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(1);
    const stored = readPrWatchStateSync(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.mergeable).toBe('conflicting');
      expect(stored.state.pending?.map((p) => p.type)).toEqual([
        'merge_conflict',
      ]);
    }
  });

  // 【補足】検証内容: 許可ホスト外（gitlab.com）の紐付けは view せずにスキップされること。
  // 任意のホストへ gh を向けさせないためのセキュリティ上の制限。
  it('skips a binding on a non-allowed host without any view call', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, undefined, 'owner/repo', 'gitlab.com')],
      makeDeps(view),
    );
    expect(result).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: www.github.com は正規化により github.com と同一視され、許可ホストとして view されること。
  it('treats www.github.com as the allowed github.com', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, undefined, 'owner/repo', 'www.github.com')],
      makeDeps(view),
    );
    expect(result.observed).toBe(1);
    expect(view).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: view 結果の PR 番号が紐付けと異なる（#99）場合は破棄して failed に数え、
  // ウォッチファイルを作らないこと（別 PR の状態を誤って記録しないため）。
  it('discards a view that returns another number', async () => {
    const view = vi.fn(async () => okResult(prUrl(99)));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
    );
    expect(result).toEqual({ consumed: 1, observed: 0, failed: 1 });
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect(readPrWatchStateSync(dir, id).kind).toBe('absent');
  });

  // 【補足】検証内容: view が 2 回連続で失敗すると警告が 1 回だけ出て、成功でストリークがリセットされ、
  // 再び 2 回連続で失敗すると 2 回目の警告が出ること。viewFailures は呼び出し側が持つティック横断の Map。
  it('warns once after two consecutive failed views and resets on success', async () => {
    // The alias's views run with the daemon's gh, not the channel's token: a
    // PR it cannot read gets nothing, and the operator must be told once per
    // failure streak rather than once per tick.
    // エイリアスの view はチャネルのトークンではなく daemon の gh で実行される: 読めない PR には何も
    // 届かないので、オペレーターにはティックごとではなく、失敗ストリークごとに 1 回知らせなければならない。
    const viewFailures = new Map<string, { count: number; warned: boolean }>();
    const log = vi.fn();
    const view = vi.fn(
      async (_url: string): Promise<FetchGitHubPullRequestViewResult> => {
        throw new Error('gh: not found');
      },
    );
    const deps = makeDeps(view, { log, viewFailures });
    const run = () => observeWorkspacePrBindings([binding(42)], deps);
    await run();
    await run();
    const warnings = () =>
      log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('consecutive view failures'));
    expect(warnings()).toHaveLength(1);
    // A successful view resets the streak; the next streak warns again.
    // view が成功するとストリークはリセットされ、次のストリークでまた警告する。
    view.mockImplementation(async (url: string) => okResult(url));
    await run();
    view.mockImplementation(async () => {
      throw new Error('gh: not found');
    });
    await run();
    await run();
    expect(warnings()).toHaveLength(2);
  });

  // 【補足】検証内容: 保存済みの observedAt（T2）より前に開始した view（T1）は書き込まれない（observed 0）が、
  // view 自体は成功しているので、警告済みストリークは削除されること。
  it('clears a warned streak when a successful view is not persisted', async () => {
    // The warning is about the view. A successful view that the slow-view
    // guard refuses to persist must not leave `warned` set for the life of
    // the timer.
    // 警告は view についてのもの。遅い view のガードが永続化を拒んだ成功 view が、タイマーの
    // 存続期間中ずっと `warned` を立てたままにしてはならない。
    const viewFailures = new Map<
      string,
      { count: number; warned: boolean; lastSeenAt?: number }
    >();
    const view = vi.fn(async (url: string) => okResult(url));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const key = prWatchFileKey(id);
    viewFailures.set(key, { count: 2, warned: true });
    // A stored observation from the future makes the guard return early.
    // 未来の時刻で保存された観測があると、ガードが早期 return する。
    writePrWatchStateSync(dir, id, {
      pr: id,
      observedAt: T2,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });

    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log: vi.fn(), viewFailures, now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(0);
    expect(viewFailures.has(key)).toBe(false);
  });

  // 【補足】検証内容: view 結果の owner/repo が異なっても（リポジトリの名前変更・移管）ホストと番号が一致すれば
  // 受理し、紐付け側の識別子のウォッチファイルに書き、'renamed' を含むログを出すこと。
  it('accepts a renamed repository and keeps the binding own watch file', async () => {
    const view = vi.fn(async () => okResult(prUrl(42, 'newowner/repo')));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect(readPrWatchStateSync(dir, id).kind).toBe('state');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('renamed'));
  });

  // 【補足】検証内容: 40 件の PR に対し 1 回の巡回は上限 PR_WATCH_VIEW_CAP（30）件で打ち切られるが、
  // 2 回目は sweepStart を前回の consumed だけ進めることで残りが観測され、2 回で全 40 件を網羅すること。
  it('rotates the capped window so two sweeps observe all 40 PRs', async () => {
    const bindings = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const view = vi.fn(async (url: string) => okResult(url));
    const seen = new Set<string>();
    const record = async (options: { sweepStart?: number }) => {
      const result = await observeWorkspacePrBindings(
        bindings,
        makeDeps(view),
        options,
      );
      for (let n = 1; n <= 40; n += 1) {
        const id = prWatchIdentityFromUrl(prUrl(n))!;
        if (readPrWatchStateSync(dir, id).kind === 'state') seen.add(prUrl(n));
      }
      return result;
    };
    const first = await record({ sweepStart: 0 });
    expect(first.consumed).toBe(PR_WATCH_VIEW_CAP);
    const second = await record({ sweepStart: first.consumed });
    expect(second.consumed).toBe(PR_WATCH_VIEW_CAP);
    expect(seen.size).toBe(40);
  });

  // 【補足】検証内容: 現在時刻（T2）が期限（T1）を過ぎていれば、view を 1 件も開始しないこと。
  it('starts no view past the deadline', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
      { deadline: Date.parse(T1) },
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: 同じティックで既に別ワークスペースが view した PR（viewedThisTick に含まれるキー）は
  // view せずスキップされ、上限も消費しないこと。
  it('skips a PR already viewed this tick (cross-workspace dedup)', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const viewedThisTick = new Set([`${id.host}/${id.repo}#${id.number}`]);
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: 書き込みに成功した PR は共有の viewedThisTick に追加され、続くワークスペースの巡回では
  // 同じ PR を view しないこと（view は合計 1 回）。
  it('records a viewed PR in the shared per-tick set so the next workspace skips it', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    // One Set per tick, shared across workspaces — the shape the tick uses.
    // ティックごとに 1 つの Set を全ワークスペースで共有する — ティックが実際に使う形。
    const viewedThisTick = new Set<string>();
    const first = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(first).toEqual({ consumed: 1, observed: 1, failed: 0 });
    // A second workspace bound to the same PR must find it already recorded
    // by the first workspace's write and spend no second view.
    // 同じ PR に紐付いた 2 つ目のワークスペースは、1 つ目のワークスペースの書き込みで既に記録済みで
    // あることを見つけ、2 回目の view を消費してはならない。
    const second = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(second).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: ウォッチファイルの位置にディレクトリがある（読み取りエラー）PR は、view を消費する前の
  // 事前チェックでスキップされ、view も書き込みもせず、エラーをパス付きで 1 回だけログに出すこと。
  it('fails closed when the watch path is not a regular file', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    mkdirSync(filePath);
    const view = vi.fn(async (url: string) => okResult(url));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    // The pre-check skips the PR before spending a view (master §2): no
    // view, no write, and the read error is logged once.
    // 事前チェックは view を消費する前にその PR をスキップする（master §2）: view も書き込みもせず、
    // 読み取りエラーは 1 回だけログに出る。
    expect(result).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('read error');
    expect(log.mock.calls[0][0]).toContain(filePath);
  });

  // 【補足】検証内容: 事前チェック時にはファイルが無く、view の最中にウォッチパスへディレクトリが作られた場合
  // （確認と使用の間の競合: TOCTOU）でも、ロック内の再読み込みでエラーを検知して書き込まず failed に数えること。
  it('still fails closed when the watch path turns unreadable after the pre-check', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    // The pre-check sees no file; the view's side effect plants a directory
    // at the watch path, so the in-lock read errors (the TOCTOU window the
    // in-lock error branch still covers).
    // 事前チェックではファイルが見えない。view の副作用でウォッチパスにディレクトリを置くので、ロック内の
    // 読み取りがエラーになる（ロック内のエラー分岐が依然として受け持つ TOCTOU の隙間）。
    const view = vi.fn(async (url: string) => {
      mkdirSync(filePath);
      return okResult(url);
    });
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    expect(result).toEqual({ consumed: 1, observed: 0, failed: 1 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('read error'));
  });

  // 【補足】検証内容: 壊れた JSON のウォッチファイルは、遷移を出さずに新しい観測で初期化し直されるが、
  // 「invalid watch file」とパスを 1 回ログに出すこと。
  it('logs an invalid watch file and re-initialises it silently', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    writeFileSync(filePath, '{');
    const view = vi.fn(async (url: string) => okResult(url));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    // Master §2: an invalid file initialises silently but logs, so a lost
    // baseline is distinguishable from a PR with no transitions. The view
    // is accepted, no transition fires, and the file becomes a valid state.
    // master §2: 不正なファイルは黙って初期化するがログには出すので、ベースラインの喪失を遷移の無い PR と
    // 区別できる。view は受理され、遷移は発火せず、ファイルは有効な状態になる。
    expect(result).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('invalid watch file');
    expect(log.mock.calls[0][0]).toContain(filePath);
    const stored = readPrWatchStateSync(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
      expect(stored.state.pending).toBeUndefined();
    }
  });

  // 【補足】検証内容: merged の紐付けは終端状態なので view しないこと。
  it('does not view a merged binding', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, 'merged')],
      makeDeps(view),
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: closed の PR は、簡易一覧（listedKeys）に含まれていなければ再オープン検知のために view し、
  // 一覧に含まれていれば一覧側が観測するので view しないこと。
  it('views a closed PR outside the listing but not one the listing returned', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, { state: 'closed' }),
    );
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const key = `${id.host}/${id.repo}#${id.number}`;
    const notListed = await observeWorkspacePrBindings(
      [binding(42, 'closed')],
      makeDeps(view),
      { listedKeys: new Set() },
    );
    expect(notListed.consumed).toBe(1);
    const listed = await observeWorkspacePrBindings(
      [binding(43, 'closed')],
      makeDeps(view),
      { listedKeys: new Set([key.replace('#42', '#43')]) },
    );
    expect(listed.consumed).toBe(0);
  });

  // 【補足】検証内容: 1 件の view が失敗（cli_unavailable: gh が使えない）しても、他の PR の観測は続行され、
  // consumed 2・observed 1・failed 1 になること。
  it('isolates a failing view from the other PRs', async () => {
    const view = vi.fn(async (url: string) =>
      url.endsWith('/42')
        ? ({ kind: 'cli_unavailable' } as FetchGitHubPullRequestViewResult)
        : okResult(url),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42), binding(43)],
      makeDeps(view),
    );
    expect(result.consumed).toBe(2);
    expect(result.observed).toBe(1);
    expect(result.failed).toBe(1);
  });

  // 【補足】検証内容: 保存済みの観測（T2）より前に開始した遅い view（T1）は、結果を書き込まず
  // ベースライン（head 'a'×40）を巻き戻さないこと。
  it('discards a view that started before the stored observedAt', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const view = vi.fn(async (url: string) => okResult(url));
    // First observation at T2 baselines the file at observedAt=T2.
    // T2 での最初の観測で、ファイルを observedAt=T2 でベースライン化する。
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    // A slower view that started at T1 (< T2) must not roll the baseline back.
    // T1（< T2）に開始したより遅い view は、ベースラインを巻き戻してはならない。
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T1) }),
    );
    expect(result.consumed).toBe(1);
    expect(result.observed).toBe(0);
    const stored = readPrWatchStateSync(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
    }
  });

  // 【補足】検証内容: 世代ガード（assertGenerationOpen）が例外を投げたら gh を実行せず、failed に数えるが
  // consumed は 0 のまま（ローテーションを進めない）であること。
  it('does not run gh when the generation guard throws', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        assertGenerationOpen: () => {
          throw new Error('generation retired');
        },
      }),
    );
    // The guard throws before the view starts, so the rotation is not
    // advanced (consumed 0): master §1 advances by views actually started.
    // ガードは view の開始前に例外を投げるので、ローテーションは進まない（consumed 0）:
    // master §1 では実際に開始した view の数だけ進める。
    expect(result.consumed).toBe(0);
    expect(result.observed).toBe(0);
    expect(result.failed).toBe(1);
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: pending が既に上限まで埋まっている状態で新たな遷移を検出すると、古いものを捨てる旨の
  // 「pending overflow」ログが出ること（観測自体は成功する）。
  it('logs when pending overflows the cap', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const pending = Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
      type: 'head_change' as const,
      key: `k${i}`,
      summary: 's',
      detectedAt: T0,
    }));
    writePrWatchStateSync(dir, id, {
      pr: id,
      observedAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending,
    });
    const view = vi.fn(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log, now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('pending overflow'),
    );
  });

  // 【補足】検証内容: 40 件中先頭 30 件が他ワークスペースで view 済みでも、スキップ分は上限を消費しないので、
  // 残り 10 件はすべて view・観測されること。
  it('does not let dedup-skipped PRs consume the view cap', async () => {
    const bindings = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const view = vi.fn(async (url: string) => okResult(url));
    // The first 30 PRs were already viewed by another workspace this tick.
    // 先頭 30 件の PR は、このティックで別のワークスペースが既に view している。
    const viewedThisTick = new Set<string>();
    for (let n = 1; n <= 30; n += 1) {
      const id = prWatchIdentityFromUrl(prUrl(n))!;
      viewedThisTick.add(`${id.host}/${id.repo}#${id.number}`);
    }
    const result = await observeWorkspacePrBindings(bindings, makeDeps(view), {
      viewedThisTick,
      sweepStart: 0,
    });
    // The 10 unique PRs past the skipped prefix are still observed; the
    // skipped views do not count against the cap (master §1).
    // スキップされた先頭部分より後ろの固有の PR 10 件は依然として観測される。スキップされた view は
    // 上限に数えない（master §1）。
    expect(result.consumed).toBe(10);
    expect(result.observed).toBe(10);
    expect(view).toHaveBeenCalledTimes(10);
  });
});

// 【補足】1 ティック全体（所有権取得 → 各ワークスペースの紐付けスキャン → 観測）を検証するグループ。
// 紐付けスキャン scanWorkspaceBindings はファイル冒頭の vi.mock でモック化されており、beforeEach で
// 既定として PR #42 の紐付け 1 件を返すようにしている。
describe('runPrWatchObservationTick', () => {
  let dir: string;
  let locks: PathMutexRegistry;
  const scanMock = vi.mocked(scanWorkspaceBindings);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-tick-'));
    locks = new PathMutexRegistry();
    scanMock.mockReset();
    scanMock.mockImplementation(async (_runtime, out) => {
      out.push(binding(42));
      return false;
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】テスト用のワークスペースランタイム（WorkspaceRuntime）の最小モック。信頼済みか（trusted）、
  // primary か、gh に渡す環境変数（effectiveEnv）、世代ガードだけを設定する。
  function runtime(
    cwd: string,
    overrides: {
      trusted?: boolean;
      primary?: boolean;
      effectiveEnv?: Record<string, string>;
      generationGuard?: WorkspaceRuntime['generationGuard'];
    } = {},
  ): WorkspaceRuntime {
    return {
      workspaceCwd: cwd,
      trusted: overrides.trusted ?? true,
      primary: overrides.primary ?? false,
      env: { effectiveEnv: overrides.effectiveEnv ?? {} },
      ...(overrides.generationGuard !== undefined
        ? { generationGuard: overrides.generationGuard }
        : {}),
    } as unknown as WorkspaceRuntime;
  }

  // 【補足】検証内容: 所有権を取得して（claimed: true）紐付き PR を 1 件観測し、そのワークスペースの
  // ローテーションオフセットが consumed 分（1）進み、ウォッチファイルが作られること。
  it('claims ownership, observes the bound PR and advances the offset', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const offsets = new Map<string, number>();
    const result = await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: offsets },
    );
    expect(result).toEqual({ claimed: true, observed: 1 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(offsets.get('/ws')).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect(readPrWatchStateSync(dir, id).kind).toBe('state');
  });

  // 【補足】検証内容: ティック終了時、最後の失敗から保持期間（24 時間）を超えたストリーク（25 時間前の #999）は
  // 削除され、最近のもの（#777）は残ること。
  it('prunes view-failure streaks whose PR left the watch set', async () => {
    // The map lives for the timer's lifetime; a PR that merged, unbound or
    // lost its workspace must age out, or a re-bound key resumes at `warned`.
    // この Map はタイマーの存続期間中ずっと生きる。マージされた・紐付けが外れた・ワークスペースを失った PR は
    // 期限切れで消さなければならず、さもないと再び紐付いたキーが `warned` の状態から再開する。
    const view = vi.fn(async (url: string) => okResult(url));
    const nowMs = Date.parse(T1);
    const viewFailures = new Map<
      string,
      { count: number; warned: boolean; lastSeenAt?: number }
    >();
    viewFailures.set('github.com/owner/repo#999', {
      count: 2,
      warned: true,
      lastSeenAt: nowMs - 25 * 60 * 60 * 1000,
    });
    viewFailures.set('github.com/owner/repo#777', {
      count: 1,
      warned: false,
      lastSeenAt: nowMs,
    });

    await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => nowMs,
      },
      {
        intervalMs: 300_000,
        sweepOffsets: new Map(),
        viewFailures,
      },
    );

    expect(viewFailures.has('github.com/owner/repo#999')).toBe(false);
    expect(viewFailures.has('github.com/owner/repo#777')).toBe(true);
  });

  // 【補足】検証内容: 別起動（'foreign-boot'）の検証できない所有者レコードがあると所有権を取得できず
  // （claimed: false）、紐付けスキャンも view も一切行わないこと（非所有者は何もしない）。
  it('observes nothing when an unverifiable record blocks the claim', async () => {
    writeFileSync(
      prWatchOwnerPath(dir),
      JSON.stringify({
        pid: process.pid,
        procStart: 'foreign-boot:0',
        startedAt: new Date().toISOString(),
      }),
    );
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: false, observed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(scanMock).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: 2 つのワークスペースがそれぞれ別の GH_TOKEN を持つとき、各 PR の view にはその
  // ワークスペース自身の環境変数が渡され、作業ディレクトリ（第 2 引数）は常にウォッチディレクトリであること。
  it('hands each workspace its own env and the private watch dir as the view cwd', async () => {
    const envA = { GH_TOKEN: 'token-a' };
    const envB = { GH_TOKEN: 'token-b' };
    scanMock.mockImplementation(async (runtime, out) => {
      out.push(binding(runtime.workspaceCwd === '/ws-a' ? 42 : 43));
      return false;
    });
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [
        runtime('/ws-a', { effectiveEnv: envA }),
        runtime('/ws-b', { effectiveEnv: envB }),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 2 });
    // The cwd is the daemon-private watch dir (never the workspace checkout,
    // where a planted gh could be resolved), and each workspace's own
    // effectiveEnv applies to its PRs (master §1).
    // cwd は daemon 専用のウォッチディレクトリ（仕込まれた gh が解決されうるワークスペースのチェックアウトでは
    // 決してない）で、各ワークスペース自身の effectiveEnv がその PR に適用される（master §1）。
    expect(view).toHaveBeenCalledWith(prUrl(42), dir, envA);
    expect(view).toHaveBeenCalledWith(prUrl(43), dir, envB);
  });

  // 【補足】検証内容: 信頼されていない primary ワークスペースの view には env として undefined が渡され、
  // チェックアウト内に仕込まれた GH_TOKEN が使われないこと（セキュリティ上の重要な確認）。
  it('runs the untrusted primary views with the daemon environment, not its checkout env', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [
        runtime('/ws-primary', {
          primary: true,
          trusted: false,
          effectiveEnv: { GH_TOKEN: 'planted-in-untrusted-checkout' },
        }),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 1 });
    // undefined env → ghEnv falls back to the daemon's process.env; the
    // untrusted checkout's credential must not reach the view (master §1).
    // env が undefined → ghEnv は daemon の process.env にフォールバックする。信頼されていない
    // チェックアウトの資格情報が view に届いてはならない（master §1）。
    expect(view).toHaveBeenCalledWith(prUrl(42), dir, undefined);
  });

  // 【補足】検証内容: 世代ガードが閉じられた（退役した）ワークスペースでは view を実行しないこと。
  // 所有権自体は取得できるので claimed は true、observed は 0。
  it('does not view a workspace whose generation guard is closed', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [runtime('/ws', { generationGuard: guard })],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 0 });
    expect(view).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: listedKeysByWorkspace はワークスペースの cwd ごとに区別され、同じワークスペースの一覧に
  // 含まれる closed PR はローテーションから外れ、別ワークスペースの一覧に含まれていても自分の分は view されること。
  it('drops a closed PR the listing covered and keeps one it did not', async () => {
    scanMock.mockImplementation(async (_runtime, out) => {
      out.push(binding(42, 'closed'));
      return false;
    });
    const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(42))!);
    const view = vi.fn(async (url: string) => okResult(url));
    const deps = {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(T1),
    };

    // Covered by this workspace's listing: the closed PR leaves the rotation.
    // このワークスペースの一覧が対象にしている: closed の PR はローテーションから外れる。
    const covered = await runPrWatchObservationTick([runtime('/ws')], deps, {
      intervalMs: 300_000,
      sweepOffsets: new Map(),
      listedKeysByWorkspace: new Map([['/ws', new Set([key])]]),
    });
    expect(covered).toEqual({ claimed: true, observed: 0 });
    expect(view).not.toHaveBeenCalled();

    // The same key under a different workspace does not cover this one, so the
    // PR stays in rotation to catch a reopen.
    // 別ワークスペースの下にある同じキーはこのワークスペースを対象にしないので、
    // PR は再オープンを捉えるためにローテーションに残る。
    const uncovered = await runPrWatchObservationTick([runtime('/ws')], deps, {
      intervalMs: 300_000,
      sweepOffsets: new Map(),
      listedKeysByWorkspace: new Map([['/other', new Set([key])]]),
    });
    expect(uncovered.observed).toBe(1);
    expect(view).toHaveBeenCalledTimes(1);
  });
});
