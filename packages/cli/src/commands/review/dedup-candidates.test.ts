/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The pre-verify carried-ledger dedup is only worth having if it is safe to
// be wrong in exactly one direction: a candidate it KEEPS merely rides to
// verification and the posting layer's duplicate drop remains the backstop,
// while a candidate it DROPS is out of the round with nothing downstream to
// recover it. So these tests pin the conservative side of every rule — the
// severity guard, the anchor window, the similarity bars, the stand-in
// exclusion, the low-confidence exclusion — as hard as the drops themselves.
// 検証前に過去の台帳と照合して重複を除くのは、誤りの影響を一方向に限れる場合だけ意味がある。
// 候補を残しても検証へ進み、重複なら投稿直前にも除ける。
// 一方、ここで外した候補はラウンドから消え、後で取り戻す経路がない。
// そこで重大度、アンカーの距離、類似度、仮のパスや低確度の除外について、候補を外す側と同じく、残すべき側も厳密に確かめる。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ledgerDedupFacts,
  ledgerDedupReportName,
  runDedupCandidates,
  validateCandidates,
  type DedupCandidate,
} from './dedup-candidates.js';

let root: string;
let planDir: string;
let reviewsDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dedup-candidates-'));
  planDir = join(root, 'tmp');
  reviewsDir = join(root, 'reviews');
  mkdirSync(planDir, { recursive: true });
  mkdirSync(reviewsDir, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const PR = 8255;

function writeDiff(content = 'diff --git a/x b/x\n@@ -0,0 +1 @@\n+added\n'): {
  path: string;
  hash: string;
} {
  const p = join(planDir, 'pr.diff');
  writeFileSync(p, content);
  return {
    path: p,
    hash: createHash('sha256').update(readFileSync(p)).digest('hex'),
  };
}

function writePlan(over: Record<string, unknown> = {}): string {
  const p = join(planDir, 'plan.json');
  writeFileSync(
    p,
    JSON.stringify({
      prNumber: PR,
      diffPathAbsolute: writeDiff().path,
      ...over,
    }),
  );
  return p;
}

function writeLedger(
  findings: Array<Record<string, unknown>>,
  round = 3,
): void {
  writeFileSync(
    join(planDir, `qwen-review-pr-${PR}-prev-ledger.json`),
    JSON.stringify({ v: 1, round, findings }),
  );
}

function writeArtifact(
  findings: Array<Record<string, unknown>>,
  name = `2026-08-25-101010-pr-${PR}.json`,
  round?: number,
): void {
  // save-artifact persists the composed body verbatim, and compose-review
  // stamps the ledger marker into it — the marker is the only carrier of
  // the saving round the deferral fence keys on.
  // save-artifact は compose-review が台帳マーカーを埋め込んだ投稿本文をそのまま保存する。
  // 保留項目を採用できるかの基準である保存時のラウンドが分かるのは、このマーカーだけ。
  writeFileSync(
    join(reviewsDir, name),
    JSON.stringify({
      schemaVersion: 1,
      findings,
      ...(round !== undefined
        ? {
            verdict: {
              body:
                'review body\n\n' +
                `<!-- qwen-review-ledger {"v":1,"round":${round},"findings":[]} -->`,
            },
          }
        : {}),
    }),
  );
}

function writeCandidates(entries: unknown): string {
  const p = join(planDir, 'candidates.json');
  writeFileSync(p, JSON.stringify(entries));
  return p;
}

const TITLE = 'precheck-pr workflow does not pin the action version';
const entry = (over: Record<string, unknown> = {}) => ({
  id: 'R1-2',
  sev: 'S',
  file: 'src/a.ts',
  line: 40,
  title: TITLE,
  ...over,
});
const candidate = (over: Record<string, unknown> = {}): DedupCandidate => ({
  file: 'src/a.ts',
  line: 42,
  title: TITLE,
  severity: 'Suggestion',
  ...over,
});

function run(candidates: unknown, planOver: Record<string, unknown> = {}) {
  // Fresh-report semantics: the command deliberately accumulates onto a
  // same-diff report (pinned in its own describe below), so tests that call
  // this twice with opposing expectations start each call clean.
  // 毎回新規のレポートとして検査する。
  // コマンドは同じ差分のレポートには意図的に追記する（下で別途検査する）ため、異なる期待値で2度呼ぶテストでは、各回を空の状態から始める。
  rmSync(join(planDir, ledgerDedupReportName(PR)), { force: true });
  return runDedupCandidates({
    plan: writePlan(planOver),
    candidates: writeCandidates(candidates),
  });
}

describe('validateCandidates — the typed channel refuses shapeless entries', () => {
  it('refuses a non-array and names the shape', () => {
    expect(() => validateCandidates({})).toThrow(/JSON array/);
  });

  it('refuses a missing file, title, severity or a bad line, by index', () => {
    expect(() =>
      validateCandidates([{ title: 't', severity: 'Critical' }]),
    ).toThrow(/candidates\[0\] needs a non-empty string file/);
    expect(() =>
      validateCandidates([candidate(), { file: 'a', severity: 'Critical' }]),
    ).toThrow(/candidates\[1\] needs a non-empty string title/);
    expect(() =>
      validateCandidates([{ file: 'a', title: 't', severity: 'blocker' }]),
    ).toThrow(/candidates\[0\]\.severity/);
    expect(() => validateCandidates([candidate({ line: 1.5 })])).toThrow(
      /candidates\[0\]\.line/,
    );
    expect(() => validateCandidates([null])).toThrow(
      /candidates\[0\] must be an object/,
    );
  });

  it('passes extra fields through untouched — the kept list must stay shard-sufficient', () => {
    const cands = validateCandidates([
      candidate({ failureScenario: 'x → y', source: '[review]' }),
    ]);
    expect(cands[0]['failureScenario']).toBe('x → y');
  });
});

describe('runDedupCandidates — matching against the posted work list', () => {
  it('drops a candidate restating a ledger entry (same file, near line, same claim)', () => {
    writeLedger([entry()]);
    const r = run([candidate(), candidate({ file: 'src/other.ts' })]);
    expect(r.droppedCount).toBe(1);
    expect(r.dropped[0]).toMatchObject({
      matchedId: 'R1-2',
      via: 'posted',
      file: 'src/a.ts',
    });
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0].file).toBe('src/other.ts');
    expect(r.sources.ledger).toEqual({ round: 3, findings: 1 });
  });

  it('keeps a candidate whose anchor sits outside the line window', () => {
    writeLedger([entry({ line: 40 })]);
    const r = run([candidate({ line: 46 })]);
    expect(r.droppedCount).toBe(0);
  });

  it('keeps a candidate whose claim only loosely overlaps', () => {
    writeLedger([
      entry({ title: 'race between fetch and cache invalidation' }),
    ]);
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(0);
  });

  it('a one-token overlap is coincidence, never a match', () => {
    writeLedger([entry({ title: 'version bump' })]);
    const r = run([candidate({ title: 'version string parsed wrong' })]);
    expect(r.droppedCount).toBe(0);
  });

  it('the similarity bar tightens when either side has no line', () => {
    // Jaccard 6/10 = 0.6: enough beside a near anchor, not enough without one.
    // Jaccard 係数は 6/10 = 0.6。
    // 近いアンカーがあれば十分だが、なければ足りない。
    const A = 'alpha beta gamma delta epsilon zeta eta theta';
    const B = 'alpha beta gamma delta epsilon zeta iota kappa';
    writeLedger([entry({ title: A, line: 40 })]);
    expect(run([candidate({ title: B, line: 42 })]).droppedCount).toBe(1);
    // The symmetric cell: a lineless candidate against a lined entry takes
    // the lineless bar too — the anchored window cannot compare one side.
    // 逆の組み合わせも同様。
    // 行番号なしの候補と行番号ありの項目では片側だけで距離を比べられないので、行番号なしの厳しい基準を使う。
    expect(run([candidate({ title: B, line: undefined })]).droppedCount).toBe(
      0,
    );
    writeLedger([entry({ title: A, line: undefined })]);
    expect(run([candidate({ title: B, line: 42 })]).droppedCount).toBe(0);
  });

  it('never drops a Critical candidate against a non-Critical entry', () => {
    writeLedger([entry({ sev: 'S' })]);
    expect(run([candidate({ severity: 'Critical' })]).droppedCount).toBe(0);
    writeLedger([entry({ sev: 'C' })]);
    expect(run([candidate({ severity: 'Critical' })]).droppedCount).toBe(1);
  });

  it('a Suggestion candidate drops against a Critical entry', () => {
    writeLedger([entry({ sev: 'C' })]);
    expect(run([candidate()]).droppedCount).toBe(1);
  });

  it('a stand-in path names no file unless the k flag says it is one', () => {
    writeLedger([entry({ file: '(body)' })]);
    expect(run([candidate({ file: '(body)' })]).droppedCount).toBe(0);
    writeLedger([entry({ file: '(body)', k: 1 })]);
    expect(run([candidate({ file: '(body)' })]).droppedCount).toBe(1);
  });

  it('a padded stand-in is still a stand-in — the exclusion trims like the match', () => {
    // candidateMatches compares through normalizePath (trimmed), so an
    // exclusion comparing the raw string lets ' (body)' through, where it
    // equals a genuinely new pathless candidate's '(body)' and drops it —
    // the exact false-drop direction the exclusion exists to close.
    // candidateMatches は normalizePath で前後の空白を除いて比較する。
    // 仮パスを除く処理だけ元文字列を使うと、先頭に空白のある (body) が通り、後で正規化して本当に新しいパスなし候補の (body) と一致し、誤って落としてしまう。
    // それを防ぐための除外である。
    writeLedger([entry({ file: ' (body)' })]);
    expect(run([candidate({ file: '(body)' })]).droppedCount).toBe(0);
    writeLedger([entry({ file: '(unknown) ' })]);
    expect(run([candidate({ file: '(unknown)' })]).droppedCount).toBe(0);
  });

  it('both match bars are inclusive at their exact boundaries', () => {
    // Anchor distance exactly the tolerance still matches.
    // アンカー間の距離が許容値ちょうどなら一致する。
    writeLedger([entry({ line: 40 })]);
    expect(run([candidate({ line: 45 })]).droppedCount).toBe(1);
    // Lineless Jaccard exactly 0.75: 3 shared tokens over a 4-token union.
    // 行なしの Jaccard 係数がちょうど0.75。
    // 和集合の4語中3語が共通。
    writeLedger([entry({ title: 'alpha beta gamma delta', line: undefined })]);
    expect(
      run([candidate({ title: 'alpha beta gamma', line: undefined })])
        .droppedCount,
    ).toBe(1);
  });

  it('keeps everything on a plan without a PR, and says which sources were skipped', () => {
    writeLedger([entry()]);
    const r = run([candidate()], { prNumber: undefined });
    expect(r.droppedCount).toBe(0);
    expect(r.sources).toEqual({ ledger: null, artifact: null });
    expect(r.note).toContain('posted-finding dedup skipped');
  });

  it('keeps everything on round 1 — no side file, no artifact', () => {
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(0);
    expect(r.kept).toHaveLength(1);
  });

  it('a kept candidate keeps every extra field — the shards are built from kept', () => {
    // The orchestrator builds the Step 4 verify shard files from THIS list,
    // so the posted layer must hand the entry on as the finder wrote it:
    // narrowing it to the four matched fields would strip the shard's own
    // inputs (failure scenario, source tags) with nothing downstream to
    // recover them.
    // オーケストレーターが Step 4 の検証担当ごとのファイルを作る元はこの一覧なので、投稿済み項目との照合を通った候補は発見担当が書いた形で返す。
    // 比較する四つの項目だけに絞ると、失敗例や情報源タグといった検証用入力が消え、後から復元できない。
    writeLedger([entry()]);
    const extra = {
      failureScenario: 'action@main re-tagged → the runner changes silently',
      source: ['[review]'],
      shortSummary: 'precheck-pr: unpinned action',
      confidence: 'high',
    };
    const cand = candidate({ file: 'src/other.ts', ...extra });
    const r = run([cand]);
    expect(r.droppedCount).toBe(0);
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]).toEqual(cand);
  });
});

describe('runDedupCandidates — an unreadable side file fails open', () => {
  // The ABSENT side file is already pinned above ('round 1 — no side file').
  // These pin the read's own two failure arms instead: a truncated or
  // foreign-shaped file must neither throw out of the command nor take a
  // candidate down with it — the side file sits on another account's
  // writable surface, and the dedup is an optimization, not a gate.
  // 補助ファイルが存在しないケースは「第1ラウンド、補助ファイルなし」で検査済み。
  // ここでは、読み取り時にファイルが途中までしかない場合と、形が異なる場合を確かめる。
  // どちらもコマンドから例外を出さず、候補を巻き添えにしない。
  // 他のアカウントも変更し得る情報源であり、重複除去は最適化にすぎない。
  const sideFile = (): string =>
    join(planDir, `qwen-review-pr-${PR}-prev-ledger.json`);

  it('a truncated side file lands in the parse catch — no throw, no drop', () => {
    // Control first: with the same ledger intact the claim DOES drop, so
    // the fail-open assertions below cannot be satisfied by a fixture that
    // never reached the read.
    // 先に対照例を置き、同じ台帳が正常ならこの指摘が確かに除かれることを確認する。
    // 下の候補保持の検査が、そもそも読み取りに達しないテストデータで通るのを防ぐ。
    writeLedger([entry()], 3);
    expect(run([candidate()]).droppedCount).toBe(1);

    writeFileSync(sideFile(), '{"v":1,"round":3,"findings":[');
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(0);
    expect(r.kept).toHaveLength(1);
    expect(r.sources.ledger).toBeNull();
    expect(r.note).toContain('posted-finding dedup skipped');
  });

  it('a side file failing the shape guard is refused, not crashed on', () => {
    writeLedger([entry()], 3);
    expect(run([candidate()]).droppedCount).toBe(1);

    for (const malformed of [
      // `.filter` on a non-array throws without the guard.
      // 検査がないと、配列でない値に対する .filter は例外になる。
      { v: 1, round: 3, findings: 'nope' },
      // Round 0 is a work list this pipeline cannot have minted.
      // この処理が作る作業一覧に第0ラウンドは存在しない。
      { v: 1, round: 0, findings: [entry()] },
    ]) {
      writeFileSync(sideFile(), JSON.stringify(malformed));
      const r = run([candidate()]);
      expect(r.droppedCount).toBe(0);
      expect(r.kept).toHaveLength(1);
      expect(r.sources.ledger).toBeNull();
    }
  });
});

describe('runDedupCandidates — the deferral half reads the findings artifact', () => {
  beforeEach(() => {
    // The round fence (pinned in its own describe below) admits only an
    // artifact from the side file's own round: give every case here a
    // matching pair, so the entry-level guards stay what is under test.
    // ラウンドの一致は下で別途検査する。
    // 補助ファイルと同ラウンドの成果物だけを受理するため、ここではすべて一致する組にして、個々の項目の検査だけを試す。
    writeLedger([], 3);
  });

  const deferred = (over: Record<string, unknown> = {}) => ({
    id: 'D2-1',
    severity: 'Suggestion',
    confidence: 'high',
    summary: TITLE,
    shortSummary: 'precheck-pr: unpinned action',
    locations: [{ file: 'src/a.ts', line: 40 }],
    ...over,
  });

  it('drops a candidate restating a deferral, and cites the D id', () => {
    writeArtifact([deferred()], undefined, 3);
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(1);
    expect(r.dropped[0]).toMatchObject({ matchedId: 'D2-1', via: 'deferred' });
    expect(r.sources.artifact).toMatchObject({ deferred: 1 });
  });

  it('artifact R entries never participate — posted matching is the side file alone', () => {
    writeArtifact([deferred({ id: 'R2-1' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(0);
  });

  it('reads the NEWEST artifact for the PR', () => {
    writeArtifact([deferred()], `2026-08-20-090909-pr-${PR}.json`, 3);
    writeArtifact([], `2026-08-25-101010-pr-${PR}.json`, 3);
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(0);
    expect(r.sources.artifact).toMatchObject({
      name: `2026-08-25-101010-pr-${PR}.json`,
    });
  });

  it('ignores another PR’s artifacts and derived files with longer names', () => {
    writeArtifact([deferred()], `2026-08-25-101010-pr-999.json`);
    writeArtifact([deferred()], `2026-08-25-101010-pr-${PR}-cost-ledger.json`);
    expect(run([candidate()]).sources.artifact).toBeNull();
  });

  it('a malformed artifact contributes nothing', () => {
    writeFileSync(join(reviewsDir, `2026-08-25-101010-pr-${PR}.json`), '{oops');
    expect(run([candidate()]).sources.artifact).toBeNull();
  });

  it('a low-confidence deferral never absorbs a candidate', () => {
    // Terminal-only: it is on no ledger, on no standing deferral record,
    // and Step 6 never rules on it — a match would simply vanish, the
    // unrecoverable direction the module header names.
    // 端末だけに出る項目は、投稿済み台帳にも継続中の保留記録にもなく、Step 6 の判定も受けない。
    // ここで一致扱いにすると候補が消え、モジュール冒頭が避けるべきとする復元不能な結果になる。
    writeArtifact([deferred({ confidence: 'low' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(0);
    // The control: the identical entry at high confidence still drops.
    // 対照例。
    // 同じ項目でも確度が高ければ候補が除かれる。
    writeArtifact([deferred({ confidence: 'high' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(1);
  });

  it('a deferral the fix run closed never absorbs a re-derivation', () => {
    // `fixed` and `no_change_needed` both take the claim off the plate
    // (findings.ts: one applied, one retracted), so the entry is no longer
    // standing — matching it would lose a regression or a revival.
    // findings.ts の fixed は修正済み、no_change_needed は撤回済みで、どちらも対応対象から外れる。
    // こうした項目に一致したとして候補を除くと、不具合の再発や指摘の復活を見失う。
    writeArtifact([deferred({ outcome: 'fixed' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(0);
    writeArtifact([deferred({ outcome: 'no_change_needed' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(0);
  });

  it('a skipped or outcome-less deferral stays standing and still absorbs', () => {
    writeArtifact([deferred({ outcome: 'skipped' })], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(1);
    writeArtifact([deferred()], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(1);
  });

  it('a stand-in location names no file — a pathless deferral never absorbs', () => {
    // The artifact carries no `k` disambiguator, so the posted carrier's
    // `k !== 1` stand-in exclusion is unconditional here: path equality over
    // `(body)` is vacuous, and a standing pathless deferral would absorb
    // every genuinely new pathless candidate before any stage ruled on it.
    // 成果物には仮パスを区別する k がないので、投稿済み側で k !== 1 のときに効く除外条件を、ここでは常に適用する。
    // (body) 同士の一致では実ファイルを特定できず、既存のパスなし保留1件が新しいパスなし候補を検証前にすべて吸収してしまう。
    writeArtifact(
      [deferred({ locations: [{ file: '(body)' }] })],
      undefined,
      3,
    );
    expect(run([candidate({ file: '(body)' })]).droppedCount).toBe(0);
    writeArtifact(
      [deferred({ locations: [{ file: '(unknown)' }] })],
      undefined,
      3,
    );
    expect(run([candidate({ file: '(unknown)' })]).droppedCount).toBe(0);
    // Padded stand-ins too: matching trims, so the exclusion must.
    // 空白の付いた仮パスも同様。
    // 照合で空白を除くので、除外側でも除く。
    writeArtifact(
      [deferred({ locations: [{ file: ' (body)' }] })],
      undefined,
      3,
    );
    expect(run([candidate({ file: '(body)' })]).droppedCount).toBe(0);
    // Control: the same entry still absorbs through a real location.
    // 対照例。
    // 同じ項目でも実際の場所を指定すれば重複候補を吸収する。
    writeArtifact([deferred()], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(1);
  });

  it('keeps a candidate whose anchor sits outside the deferral line window', () => {
    writeArtifact([deferred()], undefined, 3);
    // Control: inside the window the same pair absorbs, so the keep below
    // is the window's doing and not a fixture that never matched.
    // 対照例。
    // 距離の許容範囲内なら同じ組が一致する。
    // 下で候補が残るのは、元から一致しないテストデータだからではなく距離の条件による。
    expect(run([candidate({ line: 44 })]).droppedCount).toBe(1);
    expect(run([candidate({ line: 46 })]).droppedCount).toBe(0);
  });

  it('keeps a candidate whose claim only loosely overlaps a deferral', () => {
    // Four shared tokens over a 13-token union: past the two-token
    // coincidence floor, far under the 0.6 bar — the similarity leg alone
    // decides, so a loosened bar is what this case catches.
    // 和集合13語中、共通は4語。
    // 偶然一致とする2語の下限を超えているが、係数は0.6を大きく下回る。
    // 類似度だけで決まるので、その基準を緩めた場合を検出できる。
    writeArtifact(
      [
        deferred({
          summary:
            'precheck workflow ordering differs for the action metadata cache',
          shortSummary: 'ordering differs',
        }),
      ],
      undefined,
      3,
    );
    expect(run([candidate()]).droppedCount).toBe(0);
    // Control: the carried wording still absorbs.
    // 対照例。
    // 引き継いだ文言が同じなら候補を吸収する。
    writeArtifact([deferred()], undefined, 3);
    expect(run([candidate()]).droppedCount).toBe(1);
  });

  it('never drops a Critical candidate against a non-Critical deferral', () => {
    writeArtifact([deferred()], undefined, 3); // severity Suggestion（重大度は Suggestion。）
    expect(run([candidate({ severity: 'Critical' })]).droppedCount).toBe(0);
    // Control: a Critical deferral still absorbs the escalation.
    // 対照例。
    // 保留項目も Critical なら、重大度を引き上げた候補を重複として扱える。
    writeArtifact([deferred({ severity: 'Critical' })], undefined, 3);
    expect(run([candidate({ severity: 'Critical' })]).droppedCount).toBe(1);
  });
});

describe('runDedupCandidates — the deferral half is fenced to the side file’s round', () => {
  // Rounds alternate machines by design — the side file exists precisely
  // for that shape — so the newest local artifact can be OLDER than the
  // recovered work list. A deferral another machine's round closed
  // (`fixed` / `no_change_needed`) still reads as standing in the stale
  // copy, and dropping a re-derived candidate against it would lose the
  // claim on every carrier at once. The artifact's outcomes are only as
  // fresh as the round that saved it, so the half runs only when the
  // artifact IS that round's; every other state skips it — the module's
  // declared conservative direction.
  // 設計上ラウンドは異なるマシンでも実行でき、そのための補助ファイルなので、最新のローカル成果物が復元した作業一覧より古いことがある。
  // 別のマシンで fixed や no_change_needed となった保留が古いコピーでは未解決と見える。
  // それとの重複で再検出した候補を落とすと、どの記録にも残らない。
  // 成果物の結果は保存時のラウンド時点のものなので、そのラウンドが一致する場合だけ使う。
  // 他は保留分との照合を飛ばすのが方針どおりの保守的な判断である。
  const deferredD31 = (over: Record<string, unknown> = {}) => ({
    id: 'D3-1',
    severity: 'Suggestion',
    confidence: 'high',
    outcome: 'skipped',
    summary: TITLE,
    shortSummary: 'precheck-pr: unpinned action',
    locations: [{ file: 'src/a.ts', line: 40 }],
    ...over,
  });
  const NAME = `2026-08-25-101010-pr-${PR}.json`;

  it('a stale artifact behind the side file’s round is fenced out', () => {
    writeLedger([], 5);
    writeArtifact([deferredD31()], NAME, 3);
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(0);
    expect(r.sources.artifact).toBeNull();
    expect(r.note).toContain('deferral dedup skipped');
  });

  it('a gap of exactly one round is fenced too', () => {
    // The interleaving the fence exists for: round N saves the artifact
    // here, round N+1 closes the deferral elsewhere, round N+2 is back
    // here — the gap is exactly 1, so a gap fence misses it.
    // ラウンド N でこのマシンに保存し、N+1 で別マシンから保留を解消し、N+2 でこちらに戻ってくる場合。
    // 差はちょうど1で、単に間隔に基づく検査では見逃す。
    writeLedger([], 4);
    writeArtifact([deferredD31()], NAME, 3);
    expect(run([candidate()]).droppedCount).toBe(0);
  });

  it('a same-round artifact still absorbs — the machine the side file came from', () => {
    writeLedger([], 5);
    writeArtifact([deferredD31()], NAME, 5);
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(1);
    expect(r.dropped[0]).toMatchObject({ matchedId: 'D3-1', via: 'deferred' });
  });

  it('an artifact whose round is unrecoverable is fenced out', () => {
    writeLedger([], 5);
    writeArtifact([deferredD31()], NAME); // no marker in the body（本文にマーカーがない。）
    expect(run([candidate()]).droppedCount).toBe(0);
    expect(run([candidate()]).sources.artifact).toBeNull();
  });

  it('no recovered side file, no round to fence against — skipped', () => {
    writeArtifact([deferredD31()], NAME, 5);
    expect(run([candidate()]).droppedCount).toBe(0);
    expect(run([candidate()]).sources.artifact).toBeNull();
  });
});

describe('runDedupCandidates — a claim both carriers hold cites the posted carrier', () => {
  it('drops once and cites the side file’s id, not the artifact mirror’s', () => {
    // The carried set is posted-then-deferred, so the drop reason names the
    // entry Step 6 will rule on. Both halves really are loaded here — a
    // fixture carrying only one of them would pass whatever the order.
    // 引き継ぎ対象を投稿済み、保留の順に並べ、除外理由に Step 6 が判定に使うIDを出す。
    // 本当に両方をロードして確かめる。
    // 片方だけを含むテストデータでは逆順でも通る。
    writeLedger([entry()], 3);
    writeArtifact(
      [
        {
          id: 'D2-1',
          severity: 'Suggestion',
          confidence: 'high',
          summary: TITLE,
          shortSummary: 'precheck-pr: unpinned action',
          locations: [{ file: 'src/a.ts', line: 40 }],
        },
      ],
      undefined,
      3,
    );
    const r = run([candidate()]);
    expect(r.droppedCount).toBe(1);
    expect(r.dropped[0]).toMatchObject({ matchedId: 'R1-2', via: 'posted' });
    expect(r.sources.ledger).toEqual({ round: 3, findings: 1 });
    expect(r.sources.artifact).toMatchObject({ deferred: 1 });
  });
});

describe('runDedupCandidates — the report on disk', () => {
  it('binds the report to the plan diff and writes it beside the plan', () => {
    writeLedger([entry()]);
    const plan = writePlan();
    const diffHash = createHash('sha256')
      .update(readFileSync(join(planDir, 'pr.diff')))
      .digest('hex');
    runDedupCandidates({ plan, candidates: writeCandidates([candidate()]) });
    const report = JSON.parse(
      readFileSync(join(planDir, ledgerDedupReportName(PR)), 'utf8'),
    );
    expect(report.v).toBe(1);
    expect(report.diffHash).toBe(diffHash);
    expect(report.droppedCount).toBe(1);
  });

  it('a repeat invocation on the same diff accumulates its drops', () => {
    writeLedger([entry(), entry({ id: 'R1-3', file: 'src/b.ts' })]);
    const plan = writePlan();
    runDedupCandidates({ plan, candidates: writeCandidates([candidate()]) });
    const r2 = runDedupCandidates({
      plan,
      candidates: writeCandidates([
        candidate({ file: 'src/b.ts' }),
        candidate({ file: 'src/new.ts' }),
      ]),
    });
    expect(r2.droppedCount).toBe(2);
    expect(r2.dropped.map((d) => d.matchedId)).toEqual(['R1-2', 'R1-3']);
    // kept is THIS invocation's — earlier batches are already sharded.
    // kept は今回の呼び出し分だけ。
    // それ以前のバッチはすでに検証担当へ分割している。
    expect(r2.kept).toHaveLength(1);
    expect(r2.kept[0].file).toBe('src/new.ts');
  });

  it('a merged leftover citing an entry no longer carried falls out', () => {
    // Run A dropped a candidate against D3-1, wrote the report, and died
    // before cleanup; Step 6 closed D3-1 (`no_change_needed`) into the
    // artifact; run B restarts on the unchanged diff with the closed
    // entry excluded from the carried set. The same-hash merge must
    // re-validate the leftover against the carriers THIS invocation
    // loaded, or the posted body discloses a set-aside against a
    // deferral the previous round closed.
    // 実行 A が D3-1 と一致した候補を除いてレポートを書き、片付け前に止まる。
    // Step 6 が D3-1 を no_change_needed として成果物上で閉じ、実行 B が同じ差分で再開し、引き継ぎ集合からその項目を外す。
    // 同一ハッシュのレポートを統合するとき、今回読み込んだ記録と残りを再照合しないと、前ラウンドで閉じた保留を理由に今回候補を外したと誤って投稿に出してしまう。
    writeLedger([entry()], 5);
    writeArtifact(
      [
        {
          id: 'D3-1',
          severity: 'Suggestion',
          confidence: 'high',
          outcome: 'no_change_needed',
          summary: TITLE,
          shortSummary: 'precheck-pr: unpinned action',
          locations: [{ file: 'src/a.ts', line: 40 }],
        },
      ],
      `2026-08-25-101010-pr-${PR}.json`,
      5,
    );
    const plan = writePlan();
    const diffHash = createHash('sha256')
      .update(readFileSync(join(planDir, 'pr.diff')))
      .digest('hex');
    writeFileSync(
      join(planDir, ledgerDedupReportName(PR)),
      JSON.stringify({
        v: 1,
        diffHash,
        dropped: [
          {
            file: 'src/z.ts',
            line: 7,
            title: 'leftover claim from the killed run',
            severity: 'Suggestion',
            matchedId: 'D3-1',
            matchedTitle: 'precheck-pr: unpinned action',
            via: 'deferred',
          },
        ],
      }),
    );
    const r = runDedupCandidates({
      plan,
      candidates: writeCandidates([candidate()]),
    });
    expect(r.dropped.map((d) => d.matchedId)).toEqual(['R1-2']);
  });

  it('a repeated invocation over overlapping candidates counts each drop once', () => {
    // The orchestrator retries a lost tool result with the same candidates
    // file, and a Step 5 reporting round re-runs before rewriting it: the
    // merge must identity-dedupe, or the posted disclosure double-counts.
    // ツール結果を失ったオーケストレーターが同じ候補ファイルで再試行したり、Step 5 の報告ラウンドがファイルを書き換える前に再実行されたりする。
    // 識別情報で重複を除いて統合しないと、除外した件数を二重に公表してしまう。
    writeLedger([entry()]);
    const plan = writePlan();
    runDedupCandidates({ plan, candidates: writeCandidates([candidate()]) });
    const r2 = runDedupCandidates({
      plan,
      candidates: writeCandidates([candidate()]),
    });
    expect(r2.droppedCount).toBe(1);
    expect(r2.dropped.map((d) => d.matchedId)).toEqual(['R1-2']);
  });

  it('two differently-worded drops of one anchor stay two in the report', () => {
    // The everyday shape: two finders re-derive the same carried defect at
    // the same anchor with different wording above the bar — the identity
    // filter keys on the title, so both drops survive.
    // よくある場合。
    // 二つの発見担当が同じ場所で既出の不具合を異なる表現で検出し、どちらも類似度の基準を超える。
    // 識別時にはタイトルも見るので、除外結果は両方残る。
    writeLedger([entry()]);
    const plan = writePlan();
    const r = runDedupCandidates({
      plan,
      candidates: writeCandidates([
        candidate(),
        candidate({
          title: 'precheck workflow does not pin action version sha',
        }),
      ]),
    });
    expect(r.droppedCount).toBe(2);
    expect(r.dropped.map((d) => d.title)).toEqual([
      TITLE,
      'precheck workflow does not pin action version sha',
    ]);
  });

  it('a report bound to another diff is replaced whole, never merged', () => {
    writeLedger([entry()]);
    const plan = writePlan();
    runDedupCandidates({ plan, candidates: writeCandidates([candidate()]) });
    writeDiff('diff --git a/y b/y\n@@ -0,0 +1 @@\n+other\n');
    // A DISTINCT identity (line 43, still within the anchor window): the
    // identity filter must not be able to collapse a cross-diff merge back
    // to this run's count.
    // アンカーの許容範囲内だが43行目の別の候補。
    // 差分をまたいだ誤統合を識別情報の重複除去で隠して今回の件数に戻してしまわないようにする。
    const r2 = runDedupCandidates({
      plan,
      candidates: writeCandidates([candidate({ line: 43 })]),
    });
    expect(r2.droppedCount).toBe(1);
  });

  it('a poisoned same-diff report fails open — replaced, never crash-propagated', () => {
    // The report sits beside the plan, another account's writable surface:
    // a same-hash file whose `dropped` holds a hole or a shapeless entry
    // must not brick the dedup for every same-diff retry of the round, nor
    // merge a phantom set-aside into the disclosure — the module's own
    // contract is optimization, not a gate.
    // レポートは計画の隣にあり別のアカウントも書き込める。
    // 同じハッシュでも dropped に欠落や不正な項目があれば、同じ差分の再試行ごとに重複除去が動かなくなったり、存在しない除外を報告へ混ぜたりしない。
    // このモジュールはあくまで最適化であり、進行の必須条件ではない。
    writeLedger([entry()]);
    const plan = writePlan();
    const diffHash = createHash('sha256')
      .update(readFileSync(join(planDir, 'pr.diff')))
      .digest('hex');
    for (const poisoned of [
      [null],
      [{}],
      [{ matchedId: 'R9-9' }],
      [{ file: 'src/a.ts', title: TITLE, matchedId: 'not-an-id' }],
    ]) {
      writeFileSync(
        join(planDir, ledgerDedupReportName(PR)),
        JSON.stringify({ v: 1, diffHash, dropped: poisoned }),
      );
      const r = runDedupCandidates({
        plan,
        candidates: writeCandidates([candidate()]),
      });
      expect(r.droppedCount).toBe(1);
      expect(r.dropped).toHaveLength(1);
      expect(r.dropped[0].matchedId).toBe('R1-2');
    }
  });

  it('keeps every candidate when the diff cannot be hashed — the drop could not be disclosed', () => {
    // `ledgerDedupFacts` reads only a report hash-bound to this round's
    // diff, so an unhashable diff would set candidates aside with no
    // disclosure ever rendering — the script-lint gate this module
    // imitates fails closed on the same absent hash; the dedup fails open.
    // ledgerDedupFacts は今回の差分とハッシュで結び付いたレポートだけを読む。
    // ハッシュを計算できないときに候補を除くと、その事実を一度も表示できない。
    // 参考にした script-lint の検査は同じハッシュ欠落で処理を止めるが、重複除去では候補を残して先へ進む。
    writeLedger([entry()]);
    const absent = run([candidate()], {
      diffPathAbsolute: join(planDir, 'absent.diff'),
    });
    expect(absent.droppedCount).toBe(0);
    expect(absent.kept).toHaveLength(1);
    expect(absent.note).toContain('could not be hashed');
    // fetch-pr's documented partition-failure fallback writes the field null.
    // fetch-pr は文書にある分割失敗時の代替処理で、この項目に null を書く。
    const nullDiff = run([candidate()], { diffPathAbsolute: null });
    expect(nullDiff.droppedCount).toBe(0);
    expect(nullDiff.kept).toHaveLength(1);
  });

  it('refuses an unreadable plan or candidates file with a clean message', () => {
    expect(() =>
      runDedupCandidates({
        plan: join(planDir, 'absent.json'),
        candidates: writeCandidates([]),
      }),
    ).toThrow(/cannot read the plan/);
    expect(() =>
      runDedupCandidates({
        plan: writePlan(),
        candidates: join(planDir, 'absent.json'),
      }),
    ).toThrow(/cannot read the candidates/);
  });
});

describe('ledgerDedupFacts — the disclosure’s read side', () => {
  function freshReport(): string {
    writeLedger([
      entry(),
      entry({ id: 'R1-3', file: 'src/b.ts' }),
      entry({ id: 'R1-4', file: 'src/c.ts' }),
    ]);
    const plan = writePlan();
    runDedupCandidates({
      plan,
      candidates: writeCandidates([
        candidate({ file: 'src/b.ts' }),
        candidate(),
        candidate({ line: 41 }),
      ]),
    });
    return plan;
  }

  it('returns the count and ids, aggregated in first-appearance order', () => {
    const plan = freshReport();
    expect(ledgerDedupFacts(plan)).toEqual({
      droppedCount: 3,
      ids: [
        { id: 'R1-3', n: 1 },
        { id: 'R1-2', n: 2 },
      ],
    });
  });

  it('skips a dropped entry whose matched id fails both shapes', () => {
    const plan = freshReport();
    const path = join(planDir, ledgerDedupReportName(PR));
    const report = JSON.parse(readFileSync(path, 'utf8'));
    report.dropped.push({ ...report.dropped[0], matchedId: 'not-an-id' });
    writeFileSync(path, JSON.stringify(report));
    const facts = ledgerDedupFacts(plan);
    expect(facts.droppedCount).toBe(4);
    expect(facts.ids.map((e) => e.id)).toEqual(['R1-3', 'R1-2']);
  });

  it('renders nothing off a stale report — the diff moved on', () => {
    const plan = freshReport();
    writeDiff('diff --git a/y b/y\n@@ -0,0 +1 @@\n+other\n');
    expect(ledgerDedupFacts(plan)).toEqual({ droppedCount: 0, ids: [] });
  });

  it('renders nothing when no report exists', () => {
    const plan = writePlan();
    expect(ledgerDedupFacts(plan)).toEqual({ droppedCount: 0, ids: [] });
  });
});
