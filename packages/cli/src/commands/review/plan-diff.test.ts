/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const settingsMock = vi.hoisted(() => vi.fn(() => ({ merged: {} })));
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return { ...actual, loadSettings: settingsMock };
});
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planDiffCommand } from './plan-diff.js';
import { chunksCoverDiff } from './lib/diff-plan.js';
import { makeDiff, seedParseArgs } from './lib/test-utils.js';
import {
  COMPOSE_FLOOR_ENV,
  DEADLINE_ENV,
  DEFAULT_DEADLINE_SECONDS,
  RESERVE_ENV,
} from './lib/deadline.js';

let dir: string;
let cwd: string;
const run = (diffPath: string, out: string, maxChunkLines = 400) =>
  (planDiffCommand.handler as (a: unknown) => void)({
    diff_path: diffPath,
    out,
    maxChunkLines,
  });

beforeEach(() => {
  // The settings mock is module-level, so a test that sets a ceiling leaves it
  // set for every test after it — including the whole trailing describe, which
  // would then run the real handler with an undeclared ceiling in play.
  // 設定のモックはモジュール単位で共有するため、あるテストが設定した上限は後続のテストにも残る。
  // 最後の describe 全体でも、意図していない上限のまま本物のハンドラーを動かすことになりうる。
  settingsMock.mockReturnValue({ merged: {} });
  dir = mkdtempSync(join(tmpdir(), 'plan-diff-'));
  cwd = process.cwd();
  process.chdir(dir);
  process.exitCode = undefined;
});
afterEach(() => {
  process.chdir(cwd);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('plan-diff — the scratch directory guard', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked .qwen/tmp before writing the plan',
    () => {
      // A standalone plan-diff is a round's first writer into `.qwen/tmp`;
      // the shared entry guard runs here too, so a workspace-planted link
      // refuses the command with nothing landed through it.
      // 単独実行の plan-diff はそのラウンドで初めて .qwen/tmp に書くコマンドになる。
      // 共通の入口検査をここでも行い、ワークスペース内のリンクを経由して書き込む前に拒否する。
      const victim = realpathSync(mkdtempSync(join(tmpdir(), 'victim-')));
      try {
        writeFileSync(join(dir, 'diff.txt'), makeDiff('src/a.ts', 3));
        mkdirSync(join(dir, '.qwen'), { recursive: true });
        symlinkSync(victim, join(dir, '.qwen', 'tmp'));
        // The handler reports refusals as a non-zero exit code, not a throw.
        // ハンドラーは拒否を例外ではなく、0 以外の終了コードで知らせる。
        run(join(dir, 'diff.txt'), join('.qwen', 'tmp', 'plan.json'));
        expect(process.exitCode).toBe(1);
        expect(readdirSync(victim)).toEqual([]);

        // …and an `--out` that stays outside the scratch directory is not
        // this command's business: it writes nothing there, so a redirect
        // it never touches must not refuse the round.
        // --out が作業用の一時ディレクトリ外を指し、そこへ何も書き込まない場合、その一時ディレクトリはこのコマンドの対象外である。
        // 触れないパスに転送があってもラウンドを拒否しない。
        process.exitCode = undefined;
        run(join(dir, 'diff.txt'), join(dir, 'elsewhere', 'plan.json'));
        expect(process.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'elsewhere', 'plan.json'))).toBe(true);
        expect(readdirSync(victim)).toEqual([]);
      } finally {
        rmSync(victim, { recursive: true, force: true });
      }
    },
  );
});

describe('plan-diff — the round cap the handler actually records', () => {
  // The capture handlers are where the two machine facts enter a plan, and
  // until now nothing exercised that wiring: the budget unit tests pass the
  // context directly, so a handler that forgot to read the environment would
  // have kept every one of them green. This drives the real handler with a
  // real env and reads the number out of the file it wrote.
  // マシン固有の 2 条件は取得ハンドラーから計画に入るが、その受け渡しは検証されていなかった。
  // 時間枠の単体テストは context を直接渡すので、ハンドラーで環境を読み忘れても成功する。
  // ここでは実際の環境変数で本物のハンドラーを実行し、書き出したファイルから数値を読む。
  const hugeDiff = () => makeDiff('src/huge.ts', 9000);

  it('records the huge tier only under an explicit clock — here the environment’s', () => {
    const diffPath = join(dir, 'huge.diff');
    writeFileSync(diffPath, hugeDiff());
    const before = process.env[DEADLINE_ENV];
    try {
      delete process.env[DEADLINE_ENV];
      const noClock = join(dir, 'no-clock.json');
      run(diffPath, noClock);
      const a = JSON.parse(readFileSync(noClock, 'utf8'));
      expect(a.srcDiffLines).toBeGreaterThanOrEqual(3000);
      expect(a.budget.reverseAuditRounds).toBe(5);
      // The default wall rides along, and is why the tier still reads 5: a
      // default is not an explicit clock.
      // 既定の制限時間も引き継ぐが、明示指定とは見なさないので、この段階の値は 5 のまま。
      expect(a.deadlineSeconds).toBe(DEFAULT_DEADLINE_SECONDS.huge);
      expect(a.deadlineSource).toBe('default');

      process.env[DEADLINE_ENV] = String(Math.floor(Date.now() / 1000) + 7200);
      const withClock = join(dir, 'with-clock.json');
      run(diffPath, withClock);
      expect(
        JSON.parse(readFileSync(withClock, 'utf8')).budget.reverseAuditRounds,
      ).toBe(3);
    } finally {
      if (before === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = before;
    }
  });

  const runWith = (out: string, deadline: string | undefined) =>
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: join(dir, 'huge.diff'),
      out,
      maxChunkLines: 400,
      deadline,
    });

  it('records an explicit --deadline as a flag wall, which flips the huge tier like an env clock', () => {
    writeFileSync(join(dir, 'huge.diff'), hugeDiff());
    // The shell-priced leg reads the reserve / compose-floor overrides from
    // the ambient environment — this repository's own review job exports a
    // reserve — so isolate them beside the epoch.
    // シェルの時間枠を算出する経路は、予約時間と投稿内容作成に残す最短時間の上書き値を実行環境から取る。
    // このリポジトリのレビュージョブも予約時間を設定するため、期限の絶対時刻とともにテストから切り離す。
    const before = process.env[DEADLINE_ENV];
    const beforeReserve = process.env[RESERVE_ENV];
    const beforeFloor = process.env[COMPOSE_FLOOR_ENV];
    try {
      delete process.env[DEADLINE_ENV];
      delete process.env[RESERVE_ENV];
      delete process.env[COMPOSE_FLOOR_ENV];
      const out = join(dir, 'flag.json');
      runWith(out, '120');
      const a = JSON.parse(readFileSync(out, 'utf8'));
      expect(a.deadlineSeconds).toBe(7200);
      expect(a.deadlineSource).toBe('flag');
      expect(a.budget.reverseAuditRounds).toBe(3);

      const none = join(dir, 'none.json');
      runWith(none, 'none');
      const b = JSON.parse(readFileSync(none, 'utf8'));
      expect(b).not.toHaveProperty('deadlineSeconds');
      expect(b).not.toHaveProperty('deadlineSource');
      expect(b.budget.reverseAuditRounds).toBe(5);
    } finally {
      if (before === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = before;
      if (beforeReserve === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = beforeReserve;
      if (beforeFloor === undefined) delete process.env[COMPOSE_FLOOR_ENV];
      else process.env[COMPOSE_FLOOR_ENV] = beforeFloor;
    }
  });

  it('a small diff records the small default', () => {
    const diffPath = join(dir, 'small.diff');
    writeFileSync(diffPath, makeDiff('src/small.ts', 40));
    const out = join(dir, 'small.json');
    run(diffPath, out);
    const a = JSON.parse(readFileSync(out, 'utf8'));
    expect(a.deadlineSeconds).toBe(DEFAULT_DEADLINE_SECONDS.small);
    expect(a.deadlineSource).toBe('default');
  });

  it('a malformed --deadline is a usage error: exit 2, nothing written, and it is ruled BEFORE the diff is read', () => {
    // No diff file at all: a handler that validated the flag only at the
    // plan write would die on the missing diff first (an ordinary error,
    // exit 1). The usage ruling must come first, so exit 2 pins the order.
    // 差分ファイル自体がない状態。
    // 計画を書き出すまでフラグを検証しない実装なら、先にファイル欠落に遭い、通常エラーの終了値 1 となる。
    // 引数の誤りを先に判定する順序を終了値 2 で確かめる。
    const out = join(dir, 'bad.json');
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: join(dir, 'missing.diff'),
      out,
      maxChunkLines: 400,
      deadline: 'soon',
    });
    expect(process.exitCode).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('records the operator ceiling the settings actually carry', () => {
    // The write half of `review.reverseAuditRounds`: capture command →
    // buildPlanReport → reviewBudget. Every budget unit test passes the
    // ceiling in directly, so a handler that never read the setting would
    // have kept them all green. This drives the handler with the setting
    // mocked at its source and reads the number out of the file it wrote.
    // review.reverseAuditRounds の書き込み側にあたる、取得コマンドから buildPlanReport を経由して reviewBudget に届く経路。
    // 時間枠の単体テストでは上限を直接渡すため、ハンドラーで設定を読み忘れても分からない。
    // 設定の取得元をモックし、実際のハンドラーが書いたファイル内の値を確認する。
    const diffPath = join(dir, 'small.diff');
    writeFileSync(diffPath, makeDiff('src/small.ts', 120));
    const out = join(dir, 'ceiling.json');
    settingsMock.mockReturnValue({ merged: { review: {} } });
    run(diffPath, out);
    expect(
      JSON.parse(readFileSync(out, 'utf8')).budget.reverseAuditRounds,
    ).toBe(10);
    settingsMock.mockReturnValue({
      merged: { review: { reverseAuditRounds: 4 } },
    });
    const capped = join(dir, 'ceiling-4.json');
    run(diffPath, capped);
    expect(
      JSON.parse(readFileSync(capped, 'utf8')).budget.reverseAuditRounds,
    ).toBe(4);
    // …and a ceiling above the tier still buys nothing, through the handler.
    // この段階の上限を超える値を指定しても、ハンドラーを経由した結果が増えないことも確かめる。
    settingsMock.mockReturnValue({
      merged: { review: { reverseAuditRounds: 20 } },
    });
    const raised = join(dir, 'ceiling-20.json');
    run(diffPath, raised);
    expect(
      JSON.parse(readFileSync(raised, 'utf8')).budget.reverseAuditRounds,
    ).toBe(10);
  });

  it('reads a malformed deadline as no deadline, exactly as the gates do', () => {
    // `hasReviewDeadline` shares the gates' parse on purpose: a value the gate
    // will not enforce must not make the budget behave as though it would.
    // hasReviewDeadline は期限を実際に適用する判定と同じ方法で値を解析する。
    // 適用されない値を根拠に予算側だけが期限ありとして動かないようにするためである。
    const diffPath = join(dir, 'huge2.diff');
    writeFileSync(diffPath, hugeDiff());
    const before = process.env[DEADLINE_ENV];
    try {
      for (const bad of ['', '   ', 'soon', '0', '-1']) {
        process.env[DEADLINE_ENV] = bad;
        const out = join(dir, `bad-${bad.trim() || 'empty'}.json`);
        run(diffPath, out);
        expect(
          JSON.parse(readFileSync(out, 'utf8')).budget.reverseAuditRounds,
        ).toBe(5);
      }
    } finally {
      if (before === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = before;
    }
  });
});

describe('plan-diff', () => {
  it('emits the same chunk plan a fetch report carries', () => {
    // This is what makes Step 3B reachable for a local-diff review: the
    // territory fan-out needs a `chunks[]` list, and only `fetch-pr` used to
    // produce one.
    // ローカル差分レビューでもステップ 3B を使えるようにするための処理。
    // 領域別の分担には chunks[] 一覧が必要で、以前は fetch-pr だけが生成していた。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 1200));
    run(diffPath, out);

    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.diffPathAbsolute).toBe(diffPath);
    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    expect(plan.srcDiffLines).toBe(plan.diffLines);
    expect(plan.files[0].path).toBe('src/a.ts');
    expect(plan.files[0].kind).toBe('source');
  });

  it('records the identity of the diff it planned over', () => {
    // The coverage reader re-hashes the file at `diffPathAbsolute` and
    // compares it to this, so it must digest the text this command read —
    // any other string at the call site type-checks and reads as drift on
    // every run.
    // 確認範囲の読み取り側は diffPathAbsolute のファイルを再ハッシュしてこの値と比較するため、コマンドが読んだテキストをハッシュする必要がある。
    // 呼び出し箇所で別の文字列を渡しても型検査は通るが、毎回ずれが報告される。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 1200));
    run(diffPath, out);

    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.selection.sourceArtifactSha256).toBe(
      createHash('sha256')
        .update(readFileSync(diffPath, 'utf8'), 'utf8')
        .digest('hex'),
    );
  });

  it('carries the PR identity when told to — the roster requires Agent 0 from it', () => {
    // A lightweight cross-repo review has a PR but no worktree. Without these
    // fields the plan classifies as diff-only, the roster omits issue fidelity,
    // and check-coverage blesses the omission — the skill's own lightweight path
    // says Agent 0 runs whenever pr-context succeeded. Presence of the pair IS
    // the context-availability signal: the skill passes the flags only then.
    // 別リポジトリの軽量レビューには PR があるが、ワークツリーはない。
    // この 2 フィールドがないと差分だけの計画として扱い、Issue と変更内容の対応を確認する担当者が外れ、check-coverage もその欠落を認めてしまう。
    // スキルでは pr-context が成功したら担当者 0 を実行する。
    // 成功時だけ両フラグを渡すので、この組み合わせがコンテキスト取得済みの印となる。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
      pr: 6998,
      repo: 'QwenLM/qwen-code',
      host: 'ghe.example.com',
    });

    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.prNumber).toBe('6998');
    expect(plan.ownerRepo).toBe('QwenLM/qwen-code');
    // The host rides along — Agent 0's welded issue-context command routes
    // at it (a lightweight run has no fetch-pr to carry it otherwise).
    // ホスト名も引き継ぎ、担当者 0 用に組み立てた issue-context コマンドの取得先に使う。
    // 軽量実行では fetch-pr がこの情報を渡す経路がない。
    expect(plan.host).toBe('ghe.example.com');
    // And no worktree appears — the identity does not fake a tree.
    // PR の識別情報が分かっても、実在しないワークツリーは追加しない。
    expect(plan.worktreePath).toBeUndefined();
  });

  it('omits host when none is passed, and rejects a non-hostname', () => {
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
      pr: 6998,
      repo: 'QwenLM/qwen-code',
    });
    expect(JSON.parse(readFileSync(out, 'utf8')).host).toBeUndefined();

    // The role-0 weld interpolates this value unquoted into a shell command
    // — a metacharacter payload must die here, not in an agent's shell. And
    // the error is the usage class: exit 2, not an uncaught crash.
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
      pr: 6998,
      repo: 'QwenLM/qwen-code',
      host: 'ghe.example.com; touch /tmp/pwned',
    });
    expect(process.exitCode).toBe(2);
    // The no-record half of "the payload must die here": validation runs
    // BEFORE the write, so the plan on disk never carries the metacharacter
    // host the role-0 weld would interpolate unquoted into a shell command.
    expect(JSON.parse(readFileSync(out, 'utf8')).host).not.toBe(
      'ghe.example.com; touch /tmp/pwned',
    );
  });

  it('records the effort the caller passed, so the roster reads it from the plan', () => {
    // The effort belongs IN the plan, not in a flag to `requiredAgents`: the
    // roster, check-coverage and compose-review then all read one value and
    // cannot disagree, and no caller can shrink the roster by omitting a flag.
    // effort は requiredAgents へ渡す個別のフラグでなく計画に保存する。
    // 担当者選定、check-coverage、compose-review が同じ値を参照し、フラグを省いて構成を縮小することもできない。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
      effort: 'medium',
    });
    expect(JSON.parse(readFileSync(out, 'utf8')).effort).toBe('medium');
  });

  it('recovers the effort from the parse-args report when --effort is not re-threaded', () => {
    seedParseArgs(dir, 'medium');
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    run(diffPath, out); // note: no effort passed（このケースでは effort を指定していない。）

    expect(JSON.parse(readFileSync(out, 'utf8')).effort).toBe('medium');
  });

  it('omits effort when none is passed — the roster then keeps the full set', () => {
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
    });
    expect(JSON.parse(readFileSync(out, 'utf8')).effort).toBeUndefined();
  });

  it('refuses half a PR identity — a roster cannot require an agent nobody can build', () => {
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 60));
    (planDiffCommand.handler as (a: unknown) => void)({
      diff_path: diffPath,
      out,
      maxChunkLines: 400,
      pr: 6998,
    });
    // A usage error, so exit 2 under the sibling-handler contract.
    // 引数の使い方の誤りなので、他のハンドラーと同じく終了コード 2。
    expect(process.exitCode).toBe(2);
  });

  it('cannot decide heaviness without a tree, and says so by omission', () => {
    // A bare diff file has no ref to resolve a post-image against, so no file
    // is heavy and no `addedRanges` are emitted. Chunk coverage still holds.
    // 差分ファイルだけでは変更後の状態を特定する ref がなく、heavy と判定するファイルも addedRanges の出力もない。
    // チャンクが差分を覆うことは依然として保証できる。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/big.ts', 2000));
    run(diffPath, out);

    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.files.every((f: { heavy: boolean }) => !f.heavy)).toBe(true);
    expect(plan.files[0].addedRanges).toBeUndefined();
    expect(plan.files[0].fileLines).toBe(0);
  });

  it('carries the topology numbers a local review needs', () => {
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(
      diffPath,
      makeDiff('src/a.ts', 10) +
        makeDiff('src/a.test.ts', 20) +
        makeDiff('docs/guide.md', 30) +
        makeDiff('package-lock.json', 40),
    );
    run(diffPath, out);

    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.srcDiffLines).toBe(14); // 4 header lines + 10 body（ヘッダー 4 行と本文 10 行。）
    expect(plan.testDiffLines).toBe(24);
    expect(plan.docsDiffLines).toBe(34);
    expect(plan.generatedDiffLines).toBe(44);
  });

  it('emits addedRanges only where they are consumed', () => {
    // The report is read with `read_file` and truncates at the same ~25 000
    // chars a chunk does. Only heavy files feed invariant agents, so only they
    // carry the ranges — and a bare diff has no heavy files at all.
    // レポートは read_file で読み、チャンクと同じ約 25,000 文字で切り詰められる。
    // 不変条件の担当者に渡すのは heavy ファイルだけなので、範囲を付けるのもそのファイルに限る。
    // 差分ファイルしかない場合は heavy のファイルはない。
    const diffPath = join(dir, 'local.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, makeDiff('src/a.ts', 50));
    run(diffPath, out);
    const raw = readFileSync(out, 'utf8');
    expect(raw).not.toContain('addedRanges');
    expect(raw).toContain('"hunks"'); // anchors still need these（コメントの行位置を決めるには、これらの範囲が引き続き必要。）
  });

  it('refuses a diff whose chunks would not tile it', () => {
    // `buildDiffPlan` asserts the tiling invariant. `plan-diff` has no worktree
    // to protect, so it fails loudly rather than degrading — exit 1, a real
    // content failure, not a usage error.
    // buildDiffPlan は範囲が差分全体を隙間なく覆うことを検査する。
    // plan-diff には保護すべきワークツリーがないため、機能を落として続けずに失敗を明示する。
    // 内容に関する実エラーなので、引数エラーとは区別して終了値は 1。
    const diffPath = join(dir, 'junk.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, 'this is not a diff\nnot at all\n');
    run(diffPath, out);
    expect(process.exitCode).toBe(1);
  });

  it('plans an empty diff without pretending it reviewed anything', () => {
    // A file-path review of an unchanged file lands here. The plan is empty and
    // valid; what must not happen is a clean verdict over nothing, so the
    // command says so and the skill has a no-diff branch.
    // 変更のないファイルをパスで指定したレビューがこの経路に入る。
    // 空の計画は有効だが、確認対象がないまま問題なしと結論しないよう、コマンドで知らせ、スキルの差分なしの分岐へ進める。
    const diffPath = join(dir, 'empty.diff');
    const out = join(dir, 'plan.json');
    writeFileSync(diffPath, '');
    run(diffPath, out);
    const plan = JSON.parse(readFileSync(out, 'utf8'));
    expect(plan.chunks).toEqual([]);
    expect(plan.files).toEqual([]);
    expect(plan.diffLines).toBe(0);
  });

  it('reports a missing diff file by name', () => {
    run(join(dir, 'absent.diff'), join(dir, 'p.json'));
    expect(process.exitCode).toBe(1);
  });
});
