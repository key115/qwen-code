/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The resume ruling, check by check. Each test breaks exactly one link in
// the chain and expects the ruling to name THAT link — the reason is what an
// operator acts on, so a later check must not shadow an earlier one.
//
// Resume is a LOCAL convenience: the on-disk state was written by the trusted
// CLI and the developer, so the ruling asks only whether that state is
// genuinely UNCHANGED and resumable, never whether a field was forged.
// 再開の可否を条件ごとに確認する。
// 各テストでは 1 条件だけを満たさないようにし、その条件が理由として返ることを期待する。
// 利用者は理由に基づいて対処するため、後の判定で早い段階の理由を隠さない。
// 再開はローカルの便宜機能で、ディスク上の状態は信頼する CLI と開発者が作ったもの。
// 判定対象は状態が本当に変更されておらず、再開できるかどうかである。

// 【補足】このファイルの役割: resume.ts の assessResume()（`--resume` で前回の中断したレビューを再開できるかの判定）の単体テスト。
// 本番では commands/review/fetch-pr.ts が --resume 指定時に呼び、ok: false なら reason を表示して新規実行に切り替える。
// 第 1 引数は前回のレポート（ディスク上の JSON、型は不確か）、第 2 引数 ResumeProbes は現在の状態を調べた結果
// （ワークツリーの HEAD、未コミット変更の有無、差分ファイルのハッシュ、リモートの最新 HEAD、再開回数、要求された effort、実行中のモデル ID）。

import { describe, it, expect } from 'vitest';
import { DOCS_NAV_PROFILE } from './docs-nav-profile.js';
import { assessResume, type ResumeProbes } from './resume.js';
import { RESUME_MAX } from './run-ledger.js';

const SHA = 'f00df00df00df00d';
const DIFF_SHA = 'a'.repeat(64);

// 【補足】前回レポートの基準値を返すファクトリ関数。毎回新しいオブジェクトを返すので、テスト間で状態が共有されない。
// `undefined as unknown` は、各テストで任意の型の値に差し替えられるよう型を unknown に広げるための記述。
const prev = () => ({
  prNumber: '42',
  fetchedSha: SHA,
  diffSha256: DIFF_SHA,
  effort: undefined as unknown,
  reviewModelId: 'model-a@1a2b3c4d' as unknown,
});

// 【補足】「すべて一致する」現在状態の基準値を作り、引数 over で一部だけ上書きするヘルパー。
// `Partial<T>` は T の全プロパティを省略可能にした型（Java にはない、型から型を作るユーティリティ型）。
const probes = (over: Partial<ResumeProbes> = {}): ResumeProbes => ({
  prNumber: '42',
  worktreeHeadSha: SHA,
  worktreeClean: true,
  diffSha256OnDisk: DIFF_SHA,
  liveHeadSha: SHA,
  resumeCount: 0,
  requestedEffort: null,
  runningModelId: 'model-a@1a2b3c4d',
  ...over,
});

// 【補足】フィールドが空文字列のケースを集めたグループ。空文字列は typeof では文字列として通るため、専用の判定が必要になる。
describe('assessResume — the empty-string shapes, named by the FIRST break', () => {
  // A hand-edited or externally rewritten report is diagnosed by the artifact
  // that is actually broken. The suites otherwise pass `undefined`/`null`,
  // which take the `typeof` branches and leave these clauses free to be
  // deleted.
  // 手作業や外部の処理でレポートが書き換わった場合は、実際に壊れている成果物を指摘する。
  // 他のテストの undefined や null は typeof の分岐で処理されるため、それらだけではここでの判定を削除しても検出できない。
  it('an empty fetchedSha is a broken REPORT, not a moved worktree', () => {
    expect(assessResume({ ...prev(), fetchedSha: '' }, probes())).toEqual({
      ok: false,
      reason: 'no-report',
    });
  });

  it('an empty diffSha256 is a missing hash, not a mismatched one', () => {
    expect(assessResume({ ...prev(), diffSha256: '' }, probes())).toEqual({
      ok: false,
      reason: 'no-diff-hash',
    });
  });

  it('an empty recorded effort reads as the default, not as a mismatch', () => {
    // Nothing recorded means nothing to disagree with, so an explicit `high`
    // matches the default a resumed run inherits.
    // 記録がなければ値の不一致もなく、明示的な high は再開時に継承される既定値と一致する。
    expect(
      assessResume(
        { ...prev(), effort: '' },
        probes({ requestedEffort: 'high' }),
      ),
    ).toEqual({ ok: true });
  });
});

// 【補足】各条件を 1 つずつ崩し、対応する reason が返ることを確認するグループ。
// reason の種類: no-report / pr-mismatch / effort-mismatch / model-mismatch / no-diff-hash / worktree-gone /
// worktree-sha-mismatch / worktree-dirty / diff-unreadable / diff-hash-mismatch / head-moved / resume-cap / profile-not-resumable。
describe('assessResume', () => {
  // 【補足】文書ナビゲーション用など対象を絞ったプロファイル（DOCS_NAV_PROFILE）のレポートは再開しないことを確認。
  it('starts fresh rather than resuming a focused automatic review as high', () => {
    expect(
      assessResume({ ...prev(), reviewProfile: DOCS_NAV_PROFILE }, probes()),
    ).toEqual({
      ok: false,
      reason: 'profile-not-resumable',
    });
  });

  it('reports a moved head as head-moved even on a focused-profile report', () => {
    // A focused run starts fresh by design, but a head that MOVED is the
    // restart case the run-ledger charges — masking it as
    // profile-not-resumable would bypass the restart accounting.
    // 対象を絞った実行は仕様上、最初から始める。
    // ただし先端が移動した場合は run-ledger が再開始として計上するので、profile-not-resumable として隠すと計上から漏れる。
    expect(
      assessResume(
        { ...prev(), reviewProfile: DOCS_NAV_PROFILE },
        probes({ liveHeadSha: 'e'.repeat(64) }),
      ),
    ).toEqual({ ok: false, reason: 'head-moved' });
  });
  // 【補足】すべて一致すれば再開できる（ok: true）基本ケース。
  it('resumes when every probe matches the previous report', () => {
    expect(assessResume(prev(), probes())).toEqual({ ok: true });
  });

  // 【補足】前回レポートがなければ no-report。
  it('refuses with no-report when there is nothing to resume', () => {
    expect(assessResume(null, probes())).toEqual({
      ok: false,
      reason: 'no-report',
    });
  });

  // 【補足】取得時の SHA（fetchedSha）がないレポートも no-report として扱う。
  it('refuses with no-report when the report has no fetchedSha', () => {
    expect(assessResume({ prNumber: '42' }, probes())).toEqual({
      ok: false,
      reason: 'no-report',
    });
  });

  // 【補足】同じパスに別 PR のレポートが残っていた場合は pr-mismatch。
  it("refuses with pr-mismatch on another PR's report at the same path", () => {
    expect(assessResume({ ...prev(), prNumber: '999' }, probes())).toEqual({
      ok: false,
      reason: 'pr-mismatch',
    });
  });

  it('refuses with effort-mismatch when an explicit effort differs', () => {
    // A different effort is a request for different work; the fresh
    // fall-through honors it instead of silently pinning the old level.
    // 異なる effort の指定は異なる作業を求めている。
    // 新規実行として進め、以前のレベルに黙って固定しない。
    expect(
      assessResume(
        { ...prev(), effort: 'medium' },
        probes({ requestedEffort: 'high' }),
      ),
    ).toEqual({ ok: false, reason: 'effort-mismatch' });
  });

  it('refuses with model-mismatch when another identity would inherit the round (R26-1)', () => {
    // The continuation republishes the interrupted attempt's report and cache
    // candidate verbatim, stamped with THAT attempt's identity; resumed under
    // another one, Step 8 promotes an anchor naming a model that never
    // finished the review. A provider change alone changes the digest.
    // 再開時は中断した試行の識別情報を持つレポートとキャッシュ候補をそのまま再公開する。
    // 別の識別情報で再開すると、ステップ 8 が、実際にはレビューを完了していないモデル名の起点を昇格させる。
    // プロバイダーだけを変えた場合もダイジェストは変わる。
    expect(
      assessResume(prev(), probes({ runningModelId: 'model-b@1a2b3c4d' })),
    ).toEqual({ ok: false, reason: 'model-mismatch' });
    expect(
      assessResume(prev(), probes({ runningModelId: 'model-a@9f8e7d6c' })),
    ).toEqual({ ok: false, reason: 'model-mismatch' });
    // An identity on one side only is a mismatch too.
    // 片側にしか識別情報がない場合も不一致である。
    for (const recorded of [undefined, '', 7]) {
      expect(
        assessResume({ ...prev(), reviewModelId: recorded }, probes()),
      ).toEqual({ ok: false, reason: 'model-mismatch' });
    }
    expect(assessResume(prev(), probes({ runningModelId: '' }))).toEqual({
      ok: false,
      reason: 'model-mismatch',
    });
    expect(assessResume(prev(), probes())).toEqual({ ok: true });
  });

  it('resumes when NEITHER side has an identity — nothing was certified to inherit', () => {
    // `fetch-pr` records no `reviewModelId` and withholds the candidate under
    // an empty identity, so the continuation republishes no certificate;
    // refusing would only disable `--resume` on such a runtime.
    // 識別情報が空なら fetch-pr は reviewModelId を記録せず、候補も用意しないので、継続時に証明は再公開されない。
    // ここで拒否すると、その実行環境で --resume が使えなくなるだけである。
    expect(
      assessResume(
        { ...prev(), reviewModelId: undefined },
        probes({ runningModelId: '' }),
      ),
    ).toEqual({ ok: true });
  });

  it('charges a moved head as head-moved even when the model changed too', () => {
    // `fetch-pr` records a restart only for `head-moved`; a model-mismatch
    // ruled first would lose that accounting.
    // fetch-pr は head-moved のときだけ再開始を記録する。
    // モデルの不一致を先に判定すると、この計上が失われる。
    expect(
      assessResume(
        prev(),
        probes({ runningModelId: 'model-b@1a2b3c4d', liveHeadSha: 'moved' }),
      ),
    ).toEqual({ ok: false, reason: 'head-moved' });
  });

  // 【補足】明示指定した effort が記録と一致すれば再開できることを確認。
  it('resumes when the explicit effort matches the recorded one', () => {
    expect(
      assessResume(
        { ...prev(), effort: 'medium' },
        probes({ requestedEffort: 'medium' }),
      ),
    ).toEqual({ ok: true });
  });

  // 【補足】effort の記録がなければ既定値 high とみなし、high 指定とは一致、medium 指定とは不一致になることを確認。
  it('reads a plan with no recorded effort as the default high', () => {
    expect(assessResume(prev(), probes({ requestedEffort: 'high' }))).toEqual({
      ok: true,
    });
    expect(assessResume(prev(), probes({ requestedEffort: 'medium' }))).toEqual(
      { ok: false, reason: 'effort-mismatch' },
    );
  });

  it('reads an invalid recorded effort as the default high', () => {
    // Locally there is no forger to distinguish a corrupt level from an
    // absent one — both simply select the default roster.
    // ローカルでは偽造者を想定しておらず、不正なレベルと未指定を区別する必要はない。
    // どちらも既定の担当者一覧を選ぶ。
    expect(
      assessResume(
        { ...prev(), effort: 'turbo' },
        probes({ requestedEffort: 'high' }),
      ),
    ).toEqual({ ok: true });
    expect(
      assessResume(
        { ...prev(), effort: 'turbo' },
        probes({ requestedEffort: 'medium' }),
      ),
    ).toEqual({ ok: false, reason: 'effort-mismatch' });
  });

  // 【補足】今回 effort を指定しなければ、記録値に関係なく effort では拒否しないことを確認。
  it('never refuses on effort when none was passed', () => {
    expect(assessResume({ ...prev(), effort: 'medium' }, probes())).toEqual({
      ok: true,
    });
  });

  // 【補足】diffSha256 フィールドが導入される前の古いレポートは no-diff-hash。
  it('refuses with no-diff-hash on a pre-diffSha256 report', () => {
    expect(
      assessResume({ ...prev(), diffSha256: undefined }, probes()),
    ).toEqual({ ok: false, reason: 'no-diff-hash' });
  });

  // 【補足】差分を取得していない（null）実行のレポートも no-diff-hash。
  it('refuses with no-diff-hash when the run captured no diff', () => {
    expect(assessResume({ ...prev(), diffSha256: null }, probes())).toEqual({
      ok: false,
      reason: 'no-diff-hash',
    });
  });

  // 【補足】ワークツリーが消えて git rev-parse が答えられない（null）場合は worktree-gone。
  it('refuses with worktree-gone when the worktree cannot answer rev-parse', () => {
    expect(assessResume(prev(), probes({ worktreeHeadSha: null }))).toEqual({
      ok: false,
      reason: 'worktree-gone',
    });
  });

  // 【補足】ワークツリーの HEAD が記録と違えば worktree-sha-mismatch。
  it('refuses with worktree-sha-mismatch when the worktree moved', () => {
    expect(assessResume(prev(), probes({ worktreeHeadSha: 'other' }))).toEqual({
      ok: false,
      reason: 'worktree-sha-mismatch',
    });
  });

  it('refuses with worktree-dirty on uncommitted changes at the right SHA', () => {
    // This pipeline's own probe and build/test agents mutate worktrees; a
    // death between an apply and its revert leaves exactly this state, and
    // the HEAD SHA plus the diff hash both still match.
    // この処理自身の検査担当やビルド・テスト担当もワークツリーを変更する。
    // 変更を適用して元に戻す前に停止するとこの状態が残り、HEAD の SHA と差分ハッシュの両方は依然として一致する。
    expect(assessResume(prev(), probes({ worktreeClean: false }))).toEqual({
      ok: false,
      reason: 'worktree-dirty',
    });
  });

  // 【補足】未コミット変更の検査自体が実行できない（null）場合も、安全側に倒して worktree-dirty とすることを確認。
  it('treats an unrunnable cleanliness probe as dirty', () => {
    expect(assessResume(prev(), probes({ worktreeClean: null }))).toEqual({
      ok: false,
      reason: 'worktree-dirty',
    });
  });

  it('names a missing diff capture apart from a changed one', () => {
    // Local state loss and upstream input change are different facts.
    // ローカル状態の消失と上流の入力変更は別々の事象である。
    expect(assessResume(prev(), probes({ diffSha256OnDisk: null }))).toEqual({
      ok: false,
      reason: 'diff-unreadable',
    });
  });

  it('refuses with diff-hash-mismatch when the diff bytes changed', () => {
    // The content key: input that changed re-runs, by construction.
    // 内容に基づくキーを使うため、入力が変われば必ず再実行する。
    expect(
      assessResume(prev(), probes({ diffSha256OnDisk: 'b'.repeat(64) })),
    ).toEqual({ ok: false, reason: 'diff-hash-mismatch' });
  });

  // 【補足】リモート（GitHub 等）の PR の最新 HEAD が進んでいれば head-moved。
  it('refuses with head-moved when the live head advanced', () => {
    expect(assessResume(prev(), probes({ liveHeadSha: 'newhead' }))).toEqual({
      ok: false,
      reason: 'head-moved',
    });
  });

  // 【補足】リモートに接続できず最新 HEAD が分からない（null）場合でも、ローカルの内容検査で十分なので拒否しないことを確認。
  it('does NOT refuse on an unreachable forge — the content checks pin it', () => {
    expect(assessResume(prev(), probes({ liveHeadSha: null }))).toEqual({
      ok: true,
    });
  });

  // 【補足】再開回数が上限（run-ledger.ts の RESUME_MAX）に達したら resume-cap。無限に再開を繰り返すことを防ぐ。
  it('refuses with resume-cap at the marker limit', () => {
    expect(assessResume(prev(), probes({ resumeCount: RESUME_MAX }))).toEqual({
      ok: false,
      reason: 'resume-cap',
    });
  });

  // 【補足】上限の 1 つ手前ならまだ再開できる境界値の確認。
  it('still resumes one short of the cap', () => {
    expect(
      assessResume(prev(), probes({ resumeCount: RESUME_MAX - 1 })),
    ).toEqual({ ok: true });
  });

  // 【補足】複数の条件を同時に崩し、検査順（worktree-sha → dirty → diff → head → cap）の最初の理由が返ることを、
  // 1 つずつ条件を減らしながら確認する。
  it('reports the FIRST broken link when several are broken at once', () => {
    // The reason is what an operator acts on, so a later check must not
    // shadow an earlier one — a test that breaks exactly one link is by
    // construction insensitive to that ordering.
    // 利用者が対処に使う理由なので、後の検査が先の検査結果を隠してはならない。
    // 1 条件だけを破るテストでは、原理的に検査順の違いを検出できない。
    expect(
      assessResume(
        prev(),
        probes({
          worktreeHeadSha: 'other',
          worktreeClean: false,
          diffSha256OnDisk: null,
          liveHeadSha: 'moved',
          resumeCount: 99,
        }),
      ),
    ).toEqual({ ok: false, reason: 'worktree-sha-mismatch' });
    expect(
      assessResume(
        prev(),
        probes({
          worktreeClean: false,
          diffSha256OnDisk: null,
          liveHeadSha: 'moved',
          resumeCount: 99,
        }),
      ),
    ).toEqual({ ok: false, reason: 'worktree-dirty' });
    expect(
      assessResume(
        prev(),
        probes({
          diffSha256OnDisk: null,
          liveHeadSha: 'moved',
          resumeCount: 99,
        }),
      ),
    ).toEqual({ ok: false, reason: 'diff-unreadable' });
    expect(
      assessResume(prev(), probes({ liveHeadSha: 'moved', resumeCount: 99 })),
    ).toEqual({ ok: false, reason: 'head-moved' });
  });
});
