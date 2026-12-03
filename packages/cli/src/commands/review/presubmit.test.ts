/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: presubmit.ts（`qwen review presubmit`、/review スキルの Step 7 = レビュー提出直前の
// チェック）の単体テスト。presubmit は GitHub API（gh コマンド）を問い合わせて、
//   - CI の状態（classifyCi: all_pass / any_failure / all_pending / no_checks）
//   - レビュー中に PR の head が進んだか（classifyHeadDrift）
//   - 自分の PR か、既存の Qwen Code コメントと重複していないか
// を判定し、「Approve を Comment に格下げすべきか（downgradeApprove）」などを JSON レポートに書く。
// そのレポートは compose-review.ts とスキル本文が読み、最終的なレビューイベントを決める。
// 前半は純粋関数（classifyCi / classifyHeadDrift / parseFindingsFile）を直接テストし、後半は gh・fs・
// stdout をモックして presubmitCommand.handler をコマンドとして実行するテスト。
// Aone（社内コードホスティング）経路のテストは presubmit.aone.test.ts にある。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  presubmitCommand,
  classifyCi,
  classifyHeadDrift,
  parseFindingsFile,
  type CompareSummary,
} from './presubmit.js';
import { resolveAnchors } from './lib/anchors.js';
import { DOWNGRADE_REASON_MAX_CHARS } from './compose-review.js';

// A `skipped` check run arrives as `status: completed` with `conclusion:
// "skipped"`. It used to fall through both branches of the classifier and land
// the run in `all_pass`: a job that never ran, scored as a job that passed.
//
// `/review` treats green CI as its licence to approve, and the design
// explicitly delegates runtime truth to CI ("the LLM pipeline reads code
// statically… CI does not"). On PR #6486 the delegation returned nothing and
// returned it looking like a pass — `Integration Tests (CLI, No Sandbox)` was
// skipped, along with the macOS and Windows `Test` legs.
//
//
// 日本語
// `skipped`（スキップ）のチェック実行は `status: completed` かつ `conclusion: "skipped"` で届く。
// 以前はこれが分類器のどちらの分岐にも当たらず、実行全体が `all_pass` になっていた: 一度も走っていないジョブが、
// 成功したジョブとして採点されていた。
//
// `/review` は緑の CI を Approve してよい根拠として扱い、設計上も実行時の真偽は CI に明示的に委ねている
// （「LLM パイプラインはコードを静的に読む… CI はそうではない」）。PR #6486 ではその委任が何も返さず、しかも
// 成功のように見える形で返した — `Integration Tests (CLI, No Sandbox)` が macOS と Windows の `Test` 系とともに
// スキップされていた。
//
// 以下の形は 6486 の head コミット `240c08545` における実際のチェック実行である。
// The shapes below are the real check runs on 6486's head commit `240c08545`.
describe('classifyCi — a skipped check is not a passing check', () => {
  // 【補足】run() は GitHub の check run（name/status/conclusion）を作る小さなファクトリ。status の既定は 'completed'。
  const run = (name: string, conclusion: string, status = 'completed') => ({
    name,
    status,
    conclusion,
  });

  it('names the checks that never executed at this commit', () => {
    const got = classifyCi(
      [
        run('Test (ubuntu-latest, Node 22.x)', 'success'),
        run('Test (macos-latest, Node 22.x)', 'skipped'),
        run('Test (windows-latest, Node 22.x)', 'skipped'),
        run('Integration Tests (CLI, No Sandbox)', 'skipped'),
      ],
      [],
    );
    expect(got.skippedCheckNames).toEqual([
      'Integration Tests (CLI, No Sandbox)',
      'Test (macos-latest, Node 22.x)',
      'Test (windows-latest, Node 22.x)',
    ]);
    // Something real did pass, so the class is still all_pass — the skipped
    // names are a DISCLOSURE, not a downgrade. Whether a skipped check would
    // have exercised this particular diff is a question about the diff, which
    // presubmit cannot see; Step 7 rules on it.
    //
    // 日本語
    // 本当に成功したものもあるので分類は all_pass のまま — スキップされた名前は「開示（disclosure）」であって
    // 格下げではない。スキップされたチェックがこの差分を実際に検査したかどうかは差分についての問いであり、
    // presubmit からは見えない。それは Step 7 が判断する。
    expect(got.class).toBe('all_pass');
  });

  it('does not report a name that also ran under another check run', () => {
    // This repo's routing workflows emit both a skipped and a successful run
    // of the same name (`authorize`, `review-pr`, `precheck-pr`). Reporting
    // those as unrun would bury the one skipped check that matters under a
    // dozen that do not.
    //
    // 日本語
    // このリポジトリのルーティング用ワークフローは、同じ名前で skipped と成功の両方の実行を出す
    // （`authorize`、`review-pr`、`precheck-pr`）。それらを未実行と報告すると、本当に重要な 1 つのスキップが、
    // 重要でない十数個の中に埋もれてしまう。
    const got = classifyCi(
      [
        run('authorize', 'skipped'),
        run('authorize', 'success'),
        run('review-pr', 'skipped'),
        run('review-pr', 'success'),
        run('Integration Tests (CLI, No Sandbox)', 'skipped'),
      ],
      [],
    );
    expect(got.skippedCheckNames).toEqual([
      'Integration Tests (CLI, No Sandbox)',
    ]);
  });

  it('calls it no_checks when checks exist and NOT ONE of them ran', () => {
    // The unambiguous case: there is no green here to approve on.
    // 日本語: 曖昧さの無いケース: Approve の根拠となる緑がここには一つも無い。
    const got = classifyCi(
      [run('Test (ubuntu-latest)', 'skipped'), run('Lint', 'skipped')],
      [],
    );
    expect(got.class).toBe('no_checks');
    expect(got.totalChecks).toBe(2);
  });

  it('still fails on a real failure and waits on a real pending', () => {
    expect(
      classifyCi([run('Test', 'failure'), run('Lint', 'skipped')], []).class,
    ).toBe('any_failure');
    expect(
      classifyCi([run('Test', '', 'in_progress'), run('Lint', 'skipped')], [])
        .class,
    ).toBe('all_pending');
  });

  it('treats `neutral` and `stale` as not-run, like `skipped`', () => {
    // GitHub's other "completed but nothing happened" conclusions. They arrive
    // on the same code path and mean the same thing for a review: no evidence.
    // `stale` in particular is a check GitHub superseded — it produced no
    // verdict about this commit, and scoring it as executed is the same mistake
    // as scoring `skipped` as a pass.
    //
    // 日本語
    // GitHub の他の「完了したが何も起きなかった」結論。同じコード経路で届き、レビューにとっては同じ意味 — 証拠なし。
    // 特に `stale` は GitHub が置き換えた（superseded）チェックで、このコミットについて何の判定も出していない。
    // それを実行済みと採点するのは、`skipped` を成功と採点するのと同じ誤りである。
    const got = classifyCi(
      [
        run('Test', 'success'),
        run('Coverage Gate', 'neutral'),
        run('Lint', 'stale'),
      ],
      [],
    );
    expect(got.skippedCheckNames).toEqual(['Coverage Gate', 'Lint']);
    expect(got.class).toBe('all_pass');
  });

  it('names a completed check that produced NO conclusion, instead of "skipped ()"', () => {
    // A completed run with a null conclusion was invisible to both tallies, so
    // the class fell through to `no_checks` while `skippedCheckNames` stayed
    // empty — the downgrade then read "every check was skipped ()", naming
    // nothing. A run that produced no verdict did not run.
    //
    // 日本語
    // conclusion が null の完了済み実行はどちらの集計にも現れず、分類は `no_checks` に落ちる一方で
    // `skippedCheckNames` は空のままだった — 格下げ理由は「すべてのチェックがスキップされた ()」と何も名指ししない
    // 文になっていた。判定を出さなかった実行は「走っていない」とみなす。
    const got = classifyCi([run('Ghost Check', '' as unknown as string)], []);
    expect(got.skippedCheckNames).toEqual(['Ghost Check']);
    expect(got.class).toBe('no_checks');
  });

  it('treats startup_failure as a failure, not a silent pass', () => {
    // A workflow that could not start is `completed` with `startup_failure`. It
    // used to count as an execution that added no failed name — an all_pass on
    // a commit whose CI never ran.
    //
    // 日本語
    // 起動できなかったワークフローは `completed` かつ `startup_failure` になる。以前はこれが「失敗名を追加しない
    // 実行」として数えられ、CI が一度も走っていないコミットが all_pass になっていた。
    const got = classifyCi(
      [run('Test', 'success'), run('E2E', 'startup_failure')],
      [],
    );
    expect(got.class).toBe('any_failure');
    expect(got.failedCheckNames).toContain('E2E');
  });

  it('treats waiting and requested as pending, not skipped', () => {
    // Real active check-run statuses. Omitting them mislabeled a commit whose
    // only check is waiting as no_checks with a spurious "skipped" reason.
    //
    // 日本語
    // 実在する進行中の check run ステータス。これらを漏らすと、唯一のチェックが待機中のコミットが、
    // 偽の「skipped」理由付きで no_checks と誤分類されていた。
    expect(
      classifyCi([run('E2E', null as unknown as string, 'waiting')], []).class,
    ).toBe('all_pending');
    expect(
      classifyCi([run('Lint', null as unknown as string, 'requested')], [])
        .class,
    ).toBe('all_pending');
  });

  it('dedupes a matrix job that fails on several platforms', () => {
    // Three legs of one failing matrix job pushed the name three times, so the
    // downgrade message read "Test, Test, Test".
    //
    // 日本語
    // 失敗しているマトリックスジョブの 3 つの系統が名前を 3 回追加し、格下げメッセージが「Test, Test, Test」になっていた。
    const got = classifyCi(
      [run('Test', 'failure'), run('Test', 'failure'), run('Test', 'failure')],
      [],
    );
    expect(got.failedCheckNames).toEqual(['Test']);
    expect(got.class).toBe('any_failure');
  });

  it('a repo with no CI at all is still no_checks, with nothing to disclose', () => {
    // 【補足】CI が一切無いリポジトリでは no_checks で、開示すべきスキップ名も無い。
    const got = classifyCi([], []);
    expect(got.class).toBe('no_checks');
    expect(got.totalChecks).toBe(0);
    expect(got.skippedCheckNames).toEqual([]);
  });
});

// A name's runs supersede each other: the routing workflows re-dispatch a name
// several times per commit and cancel the displaced runs, and a flaky job
// re-run to green leaves its failed attempt behind. Failure used to be judged
// per RUN, so any one leftover pushed its name into `failedCheckNames` — two
// real reviews were downgraded from Approve over exactly that (`route` at
// #7150; route, review-pr, review-config and four more at #7171), each on a
// commit whose every live check was green on the PR page.
//
// 日本語
// 同じ名前の実行は互いを上書きする: ルーティング用ワークフローは 1 コミットにつき同じ名前を何度も再発行し、
// 押し出された実行をキャンセルする。また、不安定（flaky）なジョブを再実行して緑にすると、失敗した試行が残る。
// 以前は失敗を「実行ごと」に判定していたので、残骸が 1 つでもあればその名前が `failedCheckNames` に入った —
// 実際に 2 件のレビューがまさにそれで Approve から格下げされた（#7150 の `route`、#7171 の route・review-pr・
// review-config ほか 4 件）。どちらも PR ページ上では現行のチェックがすべて緑のコミットだった。
// 【補足】つまり判定は「名前ごとに最新（completed_at が最も新しい）の実行の結論」で行う、という仕様の検証群。
describe('classifyCi — a superseded run does not outvote the latest verdict', () => {
  // 【補足】at() は完了時刻（completed_at）付きの check run を作るファクトリ。
  const at = (
    name: string,
    conclusion: string | null,
    completed_at: string | null,
    status = 'completed',
  ) => ({ name, status, conclusion, completed_at });

  it('a cancelled run displaced by a later success is not a failure — the #7150/#7171 false alarm', () => {
    const got = classifyCi(
      [
        at('route', 'success', '2026-07-18T15:30:00Z'),
        at('route', 'cancelled', '2026-07-18T15:10:00Z'),
        at('route', 'success', '2026-07-18T15:20:00Z'),
      ],
      [],
    );
    expect(got.failedCheckNames).toEqual([]);
    expect(got.class).toBe('all_pass');
  });

  it('a flaky job re-run to green is green — the failed attempt is history', () => {
    const got = classifyCi(
      [
        at(
          'Test (ubuntu-latest, Node 22.x)',
          'failure',
          '2026-07-18T10:00:00Z',
        ),
        at(
          'Test (ubuntu-latest, Node 22.x)',
          'success',
          '2026-07-18T11:00:00Z',
        ),
      ],
      [],
    );
    expect(got.class).toBe('all_pass');
  });

  it('a re-run that FAILS after a success is a failure — latest wins both ways', () => {
    const got = classifyCi(
      [
        at('Test', 'success', '2026-07-18T10:00:00Z'),
        at('Test', 'failure', '2026-07-18T11:00:00Z'),
      ],
      [],
    );
    expect(got.class).toBe('any_failure');
    expect(got.failedCheckNames).toEqual(['Test']);
  });

  it('a name whose ONLY run was cancelled still fails — nothing superseded it', () => {
    const got = classifyCi(
      [at('E2E', 'cancelled', '2026-07-18T10:00:00Z')],
      [],
    );
    expect(got.class).toBe('any_failure');
    expect(got.failedCheckNames).toEqual(['E2E']);
  });

  it('a later skipped re-dispatch does not erase a real failure — skips are not verdicts', () => {
    const got = classifyCi(
      [
        at('Test', 'failure', '2026-07-18T10:00:00Z'),
        at('Test', 'skipped', '2026-07-18T11:00:00Z'),
      ],
      [],
    );
    expect(got.class).toBe('any_failure');
    expect(got.failedCheckNames).toEqual(['Test']);
  });

  it('with no timestamps at all, the first-listed run keeps the name — the API lists newest first', () => {
    const got = classifyCi(
      [at('route', 'success', null), at('route', 'cancelled', null)],
      [],
    );
    expect(got.class).toBe('all_pass');
  });

  it('falls back to started_at when completed_at is absent', () => {
    // The winning run is listed SECOND on purpose: with the fallback dropped
    //
    // 日本語
    // 勝つべき実行をわざと「2 番目」に並べている: フォールバック（`completed_at ?? ''`）を外すと両方の時刻が ''
    // に潰れて先に見た方が名前を保持する — だから成功を先に並べたフィクスチャはフォールバックの有無に関係なく通り、
    // 何も固定（pin）しない。2 番目に並べれば、成功は `started_at` によってしか勝てない。
    // (`completed_at ?? ''`) both stamps collapse to '' and first-seen keeps
    // the name — so a fixture that lists the success first passes with or
    // without the fallback and pins nothing. Listed second, the success can
    // win only through its `started_at`.
    const got = classifyCi(
      [
        {
          name: 'route',
          status: 'completed',
          conclusion: 'cancelled',
          completed_at: null,
          started_at: '2026-07-18T15:10:00Z',
        },
        {
          name: 'route',
          status: 'completed',
          conclusion: 'success',
          completed_at: null,
          started_at: '2026-07-18T15:30:00Z',
        },
      ],
      [],
    );
    expect(got.class).toBe('all_pass');
    expect(got.failedCheckNames).toEqual([]);
  });
});

// 【補足】ここから下はコマンド（presubmitCommand.handler）全体を動かすテストのためのモック群。
// vi.hoisted() で作ることで、ファイル先頭に巻き上げられる vi.mock() のファクトリから参照できる。
// gh 系 = GitHub API 呼び出し、readFileSync/writeFileSync = ファイル入出力、writeStdoutLine = 標準出力、
// detectPlatformKind / getMrAuthorAndHead / ensureAoneAuth = Aone 経路の判定と API。
const {
  ghMock,
  ghApiMock,
  ghApiAllMock,
  ghApiAllNestedMock,
  currentUserMock,
  ensureAuthenticatedMock,
  setGhHostMock,
  readFileSyncMock,
  writeFileSyncMock,
  writeStdoutLineMock,
  detectPlatformKindMock,
  getMrAuthorAndHeadMock,
  ensureAoneAuthMock,
} = vi.hoisted(() => ({
  ghMock: vi.fn(),
  ghApiMock: vi.fn(),
  ghApiAllMock: vi.fn(),
  ghApiAllNestedMock: vi.fn(),
  currentUserMock: vi.fn(),
  ensureAuthenticatedMock: vi.fn(),
  setGhHostMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  writeStdoutLineMock: vi.fn(),
  detectPlatformKindMock: vi.fn(),
  getMrAuthorAndHeadMock: vi.fn(),
  ensureAoneAuthMock: vi.fn(),
}));

vi.mock('./lib/gh.js', async (importOriginal) => {
  // Keep the REAL pure validators (isOwnerRepo — the Aone branch's usage
  // check); mock only the transport seams.
  // 日本語
  // 本物の純粋な検証関数（isOwnerRepo — Aone 分岐の使い方チェック）は残し、通信の継ぎ目（transport seam）だけをモックする。
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    gh: ghMock,
    ghApi: ghApiMock,
    ghApiAll: ghApiAllMock,
    ghApiAllNested: ghApiAllNestedMock,
    currentUser: currentUserMock,
    ensureAuthenticated: ensureAuthenticatedMock,
    setGhHost: setGhHostMock,
  };
});

// Platform routing + the Aone seam. Detection's own logic (host hint →
// kind) is pinned in registry.test.ts; here the kind is dictated so the
// Aone branch is tested without a git probe.
//
// 日本語
// プラットフォームの振り分け + Aone の継ぎ目。検出そのもののロジック（ホストのヒント → 種別）は
// registry.test.ts で固定済み。ここでは種別を指定してしまうので、git を調べずに Aone 分岐をテストできる。
vi.mock('./lib/platform/registry.js', () => ({
  detectPlatformKind: detectPlatformKindMock,
}));
vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getMrAuthorAndHead: getMrAuthorAndHeadMock,
    // An EMPTY MR is this suite's baseline for the backed slices: a
    // found-but-empty gate list reads no_checks with zero totals (never a
    // downgrade), and zero comments leave every dedup bucket empty.
    //
    // 日本語
    // 空の MR がこのスイートでの基準値: 見つかったが空のゲート一覧は合計 0 の no_checks として読まれ
    // （決して格下げにならない）、コメント 0 件なら重複排除のどのバケットも空になる。
    listMrComments: vi.fn((): unknown[] => []),
    getMrStatusChecks: vi.fn(() => []),
  };
});
vi.mock('./lib/platform/aone-client.js', () => ({
  ensureAoneAuthenticated: ensureAoneAuthMock,
}));

// 【補足】node:fs の readFileSync / writeFileSync だけをモックに差し替える。presubmit が読む findings ファイルの
// 中身を自由に与え、書き出した JSON レポートを writeFileSyncMock.mock.calls から取り出して検査するため。
// `default: mock` は `import fs from 'node:fs'`（デフォルト import）経由の利用にも同じモックを効かせるため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mock = {
    ...actual,
    readFileSync: readFileSyncMock,
    writeFileSync: writeFileSyncMock,
  };
  return { ...mock, default: mock };
});

// 【補足】標準出力への書き込みを捕捉する（コマンドの最終出力行を検査するテストがある）。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: writeStdoutLineMock,
}));

describe('presubmitCommand', () => {
  // 【補足】コマンド全体（handler）を実行する GitHub 経路のテスト群。baseArgs は
  // `qwen review presubmit 6387 abc123 QwenLM/qwen-code /tmp/presubmit.json` 相当の yargs 引数。
  const baseArgs = {
    _: [],
    $0: 'qwen',
    pr_number: '6387',
    commit_sha: 'abc123',
    owner_repo: 'QwenLM/qwen-code',
    out_path: '/tmp/presubmit.json',
  };

  // 【補足】GITHUB_RUN_ID（GitHub Actions の実行 ID）は自分自身の CI 実行を判定から除くために使われる【推測】。
  // テストで値を固定し、afterEach で元に戻す。
  const originalGithubRunId = process.env['GITHUB_RUN_ID'];

  beforeEach(() => {
    vi.clearAllMocks();
    // Every existing test is a GitHub-path test; the Aone suite below
    // overrides this per test.
    // 日本語
    // 既存のテストはすべて GitHub 経路のテスト。下の Aone スイートはテストごとにこれを上書きする。
    detectPlatformKindMock.mockReturnValue('github');
    ensureAuthenticatedMock.mockReturnValue(undefined);
    currentUserMock.mockReturnValue('qwen-code-ci-bot');
    // The pulls fetch returns author + live head in one jq projection; a live
    // head equal to baseArgs' commit_sha means "no drift" for tests that are
    // not about drift.
    // 日本語
    // PR の取得は author と現在の head を 1 回の jq 射影で返す。現在の head が baseArgs の commit_sha と同じなら
    // 「ずれなし（no drift）」を意味する — ずれを主題にしないテストのための既定値。
    ghMock.mockReturnValue('{"author":"contributor","headSha":"abc123"}');
    ghApiAllMock.mockReturnValue([]);
    ghApiAllNestedMock.mockReturnValue([]);
    readFileSyncMock.mockReturnValue('[]');
    process.env['GITHUB_RUN_ID'] = '28788268483';
  });

  afterEach(() => {
    if (originalGithubRunId === undefined) {
      delete process.env['GITHUB_RUN_ID'];
    } else {
      process.env['GITHUB_RUN_ID'] = originalGithubRunId;
    }
  });

  // Shared by both existing-comment classification describes; the wider
  // `id?` entry type covers the carried-id (#9208) tests unchanged.
  // 日本語
  // 既存コメント分類を扱う 2 つの describe で共有する。`id?` 付きの広いエントリ型は、引き継がれた id（#9208）の
  // テストもそのまま扱える。
  // 【補足】comments = PR 上の既存レビューコメント（ghApiAll の戻り値）、newFindings = 今回投稿予定の指摘
  // （--new-findings ファイルの中身）。両者を与えてコマンドを走らせ、書き出されたレポート JSON を返す。
  async function presubmitWithComments(
    comments: Array<Record<string, unknown>>,
    newFindings: Array<{
      path: string;
      line: number;
      start_line?: number;
      id?: string;
    }>,
  ) {
    return presubmitWithRawFindings(JSON.stringify(newFindings), comments);
  }

  // 【補足】findings ファイルの「生の文字列」を与えるヘルパー。不正な JSON などを試すテストで使う。
  async function presubmitWithRawFindings(
    raw: string,
    comments: Array<Record<string, unknown>> = [],
  ) {
    ghApiAllMock.mockReturnValue(comments);
    ghApiMock.mockReturnValue(null);
    readFileSyncMock.mockReturnValue(raw);
    // Per CALL, not only per test: a cell that runs several shapes reads
    // the report of ITS run, not the first report written in the test —
    // with the spy left uncleared, every later shape in a loop returned
    // the first shape's report and passed vacuously (#9940 review, audit).
    //
    // 日本語
    // テスト単位ではなく「呼び出し単位」で: 複数の形を走らせるケースは、そのテストで最初に書かれたレポートではなく
    // 「その実行の」レポートを読む — スパイをクリアしないままだと、ループ内の後続の形がすべて最初の形のレポートを返し、
    // 空虚に通っていた（#9940 のレビュー、監査）。
    writeFileSyncMock.mockClear();
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler({
      ...baseArgs,
      'new-findings': '/tmp/findings.json',
    } as unknown as Parameters<typeof handler>[0]);
    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    return JSON.parse(String(content));
  }

  it('sets downgradeApprove — not just a reason — when every check was skipped', async () => {
    // The bug this guards was found by dogfooding /review on this very change:
    // `downgradeReasons` gained a "CI did not run" entry while `downgradeApprove`
    // — the boolean compose-review actually acts on — did not. The disclosure was
    // written and the downgrade never fired. A reason nobody reads is not a gate,
    // so the assertion is on the boolean, through the real command.
    //
    // 日本語
    // ここで守るバグは、まさにこの変更に対して /review をドッグフーディングして見つかった: `downgradeReasons` には
    // 「CI did not run」が追加されたのに、compose-review が実際に参照する真偽値 `downgradeApprove` は変わらなかった。
    // 開示は書かれたが格下げは発動しなかった。誰も読まない理由はゲートではないので、本物のコマンドを通して
    // 真偽値の方をアサートする。
    ghApiAllNestedMock.mockImplementation((path: string) =>
      path.endsWith('/check-runs')
        ? [
            { name: 'Test', status: 'completed', conclusion: 'skipped' },
            { name: 'Lint', status: 'completed', conclusion: 'skipped' },
          ]
        : [],
    );
    ghApiMock.mockReturnValue(null);

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.ciStatus.class).toBe('no_checks');
    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeReasons.join(' ')).toContain('CI did not run');
  });

  it('downgrades the Approve and reports headDrift when the PR advanced mid-review', async () => {
    // Two gh('api', …) calls now: the pulls fetch (author + live head) and,
    // once drift is seen, the compare fetch for detail.
    // 日本語
    // gh('api', …) の呼び出しは 2 回になった: PR の取得（author + 現在の head）と、ずれを検出した場合の詳細用の
    // compare 取得。
    // 【補足】レビュー対象コミット abc123 に対し、PR の head が def456 に進んでいる状況を作る。
    ghMock.mockImplementation((...args: string[]) => {
      const path = args[1] ?? '';
      if (path.includes('/compare/')) {
        return '{"status":"ahead","aheadBy":2,"files":["src/x.ts"]}';
      }
      return '{"author":"contributor","headSha":"def456"}';
    });
    ghApiMock.mockReturnValue(null);

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.headDrift).toEqual({
      reviewedSha: 'abc123',
      liveHeadSha: 'def456',
      drifted: true,
      compare: {
        status: 'ahead',
        aheadBy: 2,
        filesTouched: ['src/x.ts'],
        filesTotal: 1,
      },
      // No --new-findings in baseArgs: the anchor set is unknown, so risk
      // fails safe.
      // 日本語: baseArgs に --new-findings が無い: アンカー集合が不明なので、リスクは安全側（true）に倒す。
      anchorsAtRisk: true,
    });
    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeReasons.join(' ')).toContain(
      'PR head advanced during review',
    );
  });

  it('makes exactly one gh() call on the no-drift happy path', async () => {
    // The PR's efficiency claim: live head rides the author fetch, and no
    // compare call happens when nothing moved.
    // 日本語
    // この PR の効率に関する主張: 現在の head は author の取得に相乗りし、何も動いていなければ compare は呼ばない。
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    expect(ghMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the drift verdict when the compare call itself throws', async () => {
    // 【補足】compare API 自体が失敗（共通祖先なし等）しても、head がずれたという判定は保ち、compare は null、
    // アンカーのリスクは安全側（true）、Approve は格下げする。
    ghMock.mockImplementation((...args: string[]) => {
      const path = args[1] ?? '';
      if (path.includes('/compare/')) {
        throw new Error('HTTP 404: no common ancestor');
      }
      return '{"author":"contributor","headSha":"def456"}';
    });

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.headDrift.drifted).toBe(true);
    expect(result.headDrift.compare).toBeNull();
    expect(result.headDrift.anchorsAtRisk).toBe(true);
    expect(result.downgradeApprove).toBe(true);
  });

  it('survives a deleted PR author (author: null) instead of dying pre-submission', async () => {
    // 【補足】PR 作者のアカウントが削除されていると author が null になる。それで提出前チェックが落ちてはいけない。
    ghMock.mockReturnValue('{"author":null,"headSha":"abc123"}');

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.isSelfPr).toBe(false);
    expect(result.headDrift.drifted).toBe(false);
  });

  it('fails closed and caps the Approve when PR metadata cannot be read', async () => {
    // A thrown pulls fetch (transport/auth/404 on this endpoint) is different
    // from author:null — the head is unknown, so drift and self-PR cannot be
    // checked and the run must not proceed as if they passed.
    //
    // 日本語
    // PR 取得が例外を投げる（通信/認証/このエンドポイントの 404）のは author:null とは別物 — head が不明なので、
    // ずれも自分の PR かどうかも確認できず、確認に通ったかのように進んではならない。
    // 【補足】「fail closed」= 判定できないときは安全側（Approve させない）に倒す、という方針。
    ghMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'api' && String(args[1]).includes('/pulls/')) {
        throw new Error('HTTP 502: Bad Gateway');
      }
      return 'contributor';
    });
    ghApiMock.mockReturnValue(null);

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeReasons.join(' ')).toContain(
      'PR metadata unavailable',
    );
  });

  it('counts a renamed file by BOTH its new and previous path in the drift file set', async () => {
    // An unreviewed commit that renamed a finding's anchor file (old path)
    // must still intersect — the projection keeps previous_filename.
    //
    // 日本語
    // 指摘のアンカーファイル（旧パス）をリネームした未レビューのコミットも、交差判定に引っかからなければならない —
    // 射影は previous_filename を保持する。
    ghMock.mockImplementation((...args: string[]) => {
      const path = String(args[1] ?? '');
      if (path.includes('/compare/')) {
        return JSON.stringify({
          status: 'ahead',
          aheadBy: 1,
          files: ['src/new-name.ts', 'src/old-name.ts'],
        });
      }
      return '{"author":"contributor","headSha":"def456"}';
    });
    ghApiMock.mockReturnValue(null);
    readFileSyncMock.mockImplementation((path: string) =>
      String(path).includes('findings')
        ? JSON.stringify([{ path: 'src/old-name.ts', line: 5 }])
        : '[]',
    );

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler({
      ...baseArgs,
      'new-findings': '/tmp/findings.json',
    } as unknown as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.headDrift.compare.filesTouched).toContain('src/old-name.ts');
    expect(result.headDrift.anchorsAtRisk).toBe(true);
  });

  it('fails safe (anchorsAtRisk) when the findings file is malformed, even on disjoint files', async () => {
    // The drift touches a file the (garbage) findings do not name. A trusted
    // empty/valid list would rule disjoint → submit; a malformed one must not
    // prove that all-clear.
    //
    // 日本語
    // ずれは（壊れた）指摘が名指ししないファイルに触れている。信頼できる空/正しい一覧なら「交差なし → 提出」と
    // 判断するところだが、壊れた一覧でその「問題なし」を証明してはならない。
    ghMock.mockImplementation((...args: string[]) => {
      const path = String(args[1] ?? '');
      if (path.includes('/compare/')) {
        return JSON.stringify({
          status: 'ahead',
          aheadBy: 1,
          files: ['src/unrelated.ts'],
        });
      }
      return '{"author":"contributor","headSha":"def456"}';
    });
    ghApiMock.mockReturnValue(null);
    readFileSyncMock.mockImplementation((path: string) =>
      String(path).includes('findings')
        ? '[{"line":5}]' // entry without a string path → whole file rejected （文字列の path を持たないエントリ → ファイル全体を不正として拒否）
        : '[]',
    );

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler({
      ...baseArgs,
      'new-findings': '/tmp/findings.json',
    } as unknown as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.headDrift.anchorsAtRisk).toBe(true);
  });

  it('surfaces a malformed findings file (flag + downgrade) even with no drift', async () => {
    // No drift this time (heads match), so anchorsAtRisk is not the signal;
    // the malformed file still silently emptied the overlap set, which must
    // not pass unreported.
    //
    // 日本語
    // 今回はずれなし（head が一致）なので anchorsAtRisk はシグナルにならない。それでも壊れたファイルは重複判定の
    // 集合を黙って空にしてしまうので、報告されずに通ってはならない。
    ghMock.mockReturnValue('{"author":"contributor","headSha":"abc123"}');
    ghApiMock.mockReturnValue(null);
    readFileSyncMock.mockImplementation((path: string) =>
      String(path).includes('findings') ? 'not json at all {' : '[]',
    );

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler({
      ...baseArgs,
      'new-findings': '/tmp/findings.json',
    } as unknown as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.findingsFileInvalid).toBe(true);
    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeReasons.join(' ')).toContain(
      'the --new-findings file was malformed',
    );
    // The reason names the shape and rules out both sibling files by name: the
    // orchestrator has to produce a usable file, and the dogfood run that
    // filed #9218 handed over the artifact Step 6 had just told it to write.
    //
    // 日本語
    // 理由文は期待する形を示し、兄弟ファイル 2 つを名前で除外する: オーケストレーターは使えるファイルを作る必要があり、
    // #9218 を起票したドッグフーディング実行は、Step 6 で書けと言われたばかりの成果物ファイルを渡してしまっていた。
    expect(result.downgradeReasons.join(' ')).toContain(
      '{path, line, start_line?, id?}',
    );
    expect(result.downgradeReasons.join(' ')).toContain(
      'Not the artifact or raw anchor files',
    );
  });

  it('refuses the canonical findings artifact instead of deduping on claimed lines (#9218)', async () => {
    // The issue's first remedy — accept the artifact's `locations[]` directly —
    // was implemented and reverted, and this pins WHY so it is not "fixed" back
    // in: a location's `line` is the agent's claim (the posted line is the one
    // `resolve-anchors` computes elsewhere) and `id` is required on every
    // finding, while presubmit reads the id as the carried-re-post signal.
    // Both feed the overlap leg, so accepting the file would replace this loud
    // refusal with a silent all-clear.
    //
    // The fixture is the shape a REAL artifact has: locations live in
    // `locations[]`, never as a finding-level `file`/`line` (`validateFindings`
    // canonicalizes the flat agent input before anything is written). A flat
    // fixture would let a re-implementation that unwraps `locations[]` pass
    // this guard while refusing it for the wrong reason (#9218 review, R1-3).
    //
    // 日本語
    // issue の最初の対処案 — 成果物の `locations[]` をそのまま受け入れる — は実装された後に取り消された。ここでは
    // その「理由」を固定し、うっかり元に戻されないようにする: location の `line` はエージェントの「主張」であり
    // （実際に投稿される行は別の場所で `resolve-anchors` が計算する）、`id` はすべての指摘に必須だが、presubmit は id を
    // 「引き継いだ再投稿」のシグナルとして読む。どちらも重複（overlap）判定に流れ込むので、このファイルを受け入れると
    // この目立つ拒否が、黙った「問題なし」に置き換わってしまう。
    //
    // フィクスチャは「本物の」成果物の形: location は `locations[]` に入り、指摘レベルの `file`/`line` には決してならない
    // （`validateFindings` は何かを書く前に、平坦なエージェント入力を正規化する）。平坦なフィクスチャだと、
    // `locations[]` を展開する再実装が、間違った理由で拒否しつつこのガードを通ってしまう（#9218 レビュー、R1-3）。
    const result = await presubmitWithRawFindings(
      JSON.stringify({
        findings: [
          {
            id: 'R3-1',
            severity: 'Critical',
            confidence: 'high',
            source: 'review',
            summary: 'a defect',
            shortSummary: 'a defect',
            failureScenario: 'it fires once',
            locations: [{ file: 'src/a.ts', line: 42, anchor: 'const a = 1;' }],
          },
        ],
        counts: { total: 1 },
        outcomesRecorded: false,
      }),
    );

    expect(result.findingsFileInvalid).toBe(true);
    expect(result.downgradeApprove).toBe(true);
  });

  it('refuses the resolver INPUT file — an array the minimal shape accepts in every other respect (#9218 review, R1-1)', async () => {
    // `…-anchors.json` sits one suffix from the resolved file in the same
    // directory and is a bare array of `{id, path, anchor, line}`: it passes
    // `Array.isArray`, the string `path`, the ledger-shaped id and the numeric
    // line, so without the `anchor` discriminator the gate reports
    // `findingsFileInvalid: false` and dedups on the agent's claimed lines with
    // an id on every finding — the silent all-clear this file's contract exists
    // to prevent.
    //
    // 日本語
    // `…-anchors.json` は同じディレクトリで解決済みファイルと接尾辞 1 つ違いで置かれ、`{id, path, anchor, line}` の
    // 素の配列である: `Array.isArray`、文字列の `path`、台帳形式の id、数値の line をすべて通るので、`anchor` という
    // 判別キーが無いとゲートは `findingsFileInvalid: false` を報告し、エージェントの主張した行で、しかも全指摘に id が付いた
    // 状態で重複排除してしまう — このファイルの契約が防ぐために存在する「黙った問題なし」そのもの。
    const result = await presubmitWithRawFindings(
      '[{"id":"R3-2","path":"src/retry.ts","anchor":"charge(amt);","line":42}]',
    );

    expect(result.findingsFileInvalid).toBe(true);
    expect(result.downgradeApprove).toBe(true);
  });

  it('rejects raw resolved metadata and accepts its minimal projection without losing overlap', async () => {
    // 【補足】resolveAnchors（アンカー解決器）の出力をそのまま渡すと余計なキー（anchor 等）で拒否され、
    // {path, line, start_line, id} だけに射影した最小形なら受理され、既存コメントとの重複（overlap）も正しく検出される。
    // 手順: 1) 7 行の追加差分を作り anchor を解決（行 42〜48）、2) 生の解決結果 → 拒否、
    // 3) 最小射影 + anchor → 拒否、4) 最小射影 → 受理され、行 45 の既存コメントと overlap になる。
    const added = [
      'charge(amount);',
      'const receipt = createReceipt();',
      'receipt.setAmount(amount);',
      'receipt.setCurrency(currency);',
      'receipt.save();',
      'notify(receipt);',
      'return receipt;',
    ];
    const [resolved] = resolveAnchors(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -0,0 +42,7 @@',
        ...added.map((line) => `+${line}`),
      ].join('\n'),
      [
        {
          id: 'R3-2',
          path: 'src/a.ts',
          anchor: added.join('\n'),
          line: 999,
        },
      ],
    );
    expect(resolved).toMatchObject({
      status: 'resolved',
      startLine: 42,
      line: 48,
      claimedLine: 999,
    });

    const raw = await presubmitWithRawFindings(
      JSON.stringify([{ ...resolved, start_line: resolved.startLine }]),
    );
    expect(raw.findingsFileInvalid).toBe(true);
    expect(raw.downgradeApprove).toBe(true);
    expect(raw.downgradeReasons.join(' ')).toContain('unexpected key "anchor"');

    const projected = {
      path: resolved.path,
      line: resolved.line ?? 0,
      start_line: resolved.startLine ?? 0,
      id: resolved.id,
    };
    const withAnchor = await presubmitWithRawFindings(
      JSON.stringify([{ ...projected, anchor: resolved.anchor }]),
    );
    expect(withAnchor.findingsFileInvalid).toBe(true);

    const minimal = await presubmitWithComments(
      [
        {
          id: 9,
          body: '**[Critical]** existing finding via Qwen Code /review (v0.25.3)',
          path: resolved.path,
          line: 45,
          commit_id: 'abc123',
          user: { login: 'another-reviewer' },
        },
      ],
      [projected],
    );
    expect(minimal.findingsFileInvalid).toBe(false);
    expect(minimal.existingComments.byBucket.overlap).toBe(1);
    expect(minimal.existingComments.byBucket.noConflict).toBe(0);
  });

  // 【補足】it.each は同じテスト本体を複数の入力で繰り返す（%j は値を JSON で表示するプレースホルダー）。
  // 最小形以外のキーは黙って捨てず、どのキーが想定外かを理由に含めることを確認する。
  it.each(['startLine', 'claimedLine', 'status', 'futureMetadata', ''])(
    'names the unexpected key %j instead of silently discarding it',
    async (key) => {
      const result = await presubmitWithRawFindings(
        JSON.stringify([{ path: 'src/a.ts', line: 48, [key]: 42 }]),
      );
      expect(result.findingsFileInvalid).toBe(true);
      expect(result.downgradeApprove).toBe(true);
      expect(result.downgradeReasons.join(' ')).toContain(
        `unexpected key ${JSON.stringify(key)}`,
      );
    },
  );

  // 【補足】非常に長い・絵文字・制御文字・孤立サロゲート（\ud800）を含むキー名でも、理由文が
  // 1) 省略記号 … 付きの完結した引用断片を含み、2) 正しい UTF-8 のままで、3) 修復手順の説明を失わず、
  // 4) DOWNGRADE_REASON_MAX_CHARS 以内に収まることを確認する。
  it.each([
    '😀'.repeat(30),
    'a'.repeat(38) + '😀',
    '\n"😀'.repeat(200),
    '\u0000'.repeat(200),
    '\ud800'.repeat(200),
  ])(
    'keeps the invalid-input remedy and a complete quoted fragment for long key %j',
    async (key) => {
      const result = await presubmitWithRawFindings(
        JSON.stringify([{ path: 'src/a.ts', line: 48, [key]: true }]),
      );
      const reason: string = result.downgradeReasons.find((r: string) =>
        r.startsWith('the --new-findings file was malformed'),
      );
      const quotedKey = reason.match(/\(unexpected key (.*)\) —/)?.[1];
      expect(JSON.parse(quotedKey ?? '')).toMatch(/…$/u);
      expect(reason).toBe(Buffer.from(reason, 'utf8').toString('utf8'));
      expect(reason).toContain('{path, line, start_line?, id?}');
      expect(reason).toContain('id only on carried findings');
      expect(reason).toContain('id-less placeholder per body-only Critical');
      expect(reason).toContain('regenerate and re-run');
      expect([...reason].length).toBeLessThanOrEqual(
        DOWNGRADE_REASON_MAX_CHARS,
      );
    },
  );

  // 【補足】不正な findings ファイルの典型パターンごとに、理由文に具体的な原因が括弧書きで入ることを確認する。
  it.each([
    ['not json {', 'could not read a JSON file'],
    ['{}', 'expected an array'],
    ['[{"line":48}]', 'each entry needs a string path'],
    ['[{"path":"src/a.ts","line":"48"}]', 'line must be a nonnegative integer'],
    [
      '[{"path":"src/a.ts","line":48,"start_line":"42"}]',
      'start_line needs a positive integer and a positive line',
    ],
    ['[{"path":"src/a.ts","id":42}]', 'id must be R<round>-<n>'],
  ])('explains why the findings file %s is invalid', async (raw, detail) => {
    const result = await presubmitWithRawFindings(raw);
    const reason: string = result.downgradeReasons.find((r: string) =>
      r.startsWith('the --new-findings file was malformed'),
    );
    expect(result.findingsFileInvalid).toBe(true);
    expect(result.downgradeApprove).toBe(true);
    expect(reason).toContain(`(${detail})`);
    expect(reason).toContain('regenerate and re-run');
    expect([...reason].length).toBeLessThanOrEqual(DOWNGRADE_REASON_MAX_CHARS);
  });

  // 【補足】不正な行番号などを含むファイルは、重複判定を歪める（実在するコメントと誤って overlap とする等）前に
  // 拒否されること、そして overlap が 0 で既存コメントによるブロックも起きないことを確認する。
  it.each([
    ['[{"path":"src/a.ts","line":48,"start_line":"42"}]', 45],
    ['[{"path":"src/a.ts","line":"48"}]', 48],
    ['[{"path":"src/a.ts","line":48,"start_line":0}]', 30],
    ['[{"path":"src/a.ts","start_line":42}]', 30],
  ])(
    'refuses %s before it can distort overlap at line %i',
    async (raw, line) => {
      const result = await presubmitWithRawFindings(raw, [
        {
          id: 9,
          body: '**[Critical]** existing finding via Qwen Code /review',
          path: 'src/a.ts',
          line,
          commit_id: 'abc123',
          user: { login: 'qwen-code-ci-bot' },
        },
      ]);
      expect(result.findingsFileInvalid).toBe(true);
      expect(result.downgradeApprove).toBe(true);
      expect(result.existingComments.byBucket.overlap).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    },
  );

  it('refuses an aggregate’s <id>-k join key — the resolved file is not this list either (#9218 review, R1-5)', async () => {
    // A mechanical projection of `resolved[]` copies the resolver's join key
    // (`R3-2-1` for an aggregate's first location), which is not a ledger id.
    // Admitting it would make the whole file vanish silently — the #9218
    // downgrade this PR exists to prevent — and the alternative (stripping the
    // suffix while keeping fresh findings' ids) defeats the single-id fallback.
    // The rejection is the loud half of that pair.
    //
    // 日本語
    // `resolved[]` を機械的に射影すると、解決器の結合キー（集約指摘の最初の location なら `R3-2-1`）がコピーされるが、
    // これは台帳の id ではない。これを受け入れるとファイル全体が黙って消える — この PR が防ぐために存在する #9218 の
    // 格下げ — し、代替案（新規指摘の id は残しつつ接尾辞を取り除く）は単一 id のフォールバックを無効にする。
    // 拒否はその組の「目立つ」側である。
    const result = await presubmitWithRawFindings(
      '[{"path":"src/a.ts","line":1,"id":"R3-2-1"}]',
    );

    expect(result.findingsFileInvalid).toBe(true);
    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeReasons.join(' ')).toContain(
      'id must be R<round>-<n>: "R3-2-1"',
    );
  });

  it('bounds a malformed id without losing the remedy', async () => {
    // 【補足】不正な id（制御文字・絵文字の長い繰り返し）も、引用を切り詰めつつ修復手順を残すことを確認する。
    const result = await presubmitWithRawFindings(
      JSON.stringify([{ path: 'src/a.ts', id: '\u0000😀'.repeat(200) }]),
    );
    const reason: string = result.downgradeReasons.find((r: string) =>
      r.startsWith('the --new-findings file was malformed'),
    );
    const quotedId = reason.match(/id must be R<round>-<n>: (.*)\) —/)?.[1];
    expect(JSON.parse(quotedId ?? '')).toMatch(/…$/u);
    expect(reason).toContain('regenerate and re-run');
    expect([...reason].length).toBeLessThanOrEqual(DOWNGRADE_REASON_MAX_CHARS);
  });

  it('does not flag findingsFileInvalid when the file is valid or absent', async () => {
    // 【補足】findings ファイルが正しい、または指定されていない場合は findingsFileInvalid を立てない（誤検知しない）。
    ghMock.mockReturnValue('{"author":"contributor","headSha":"abc123"}');
    ghApiMock.mockReturnValue(null);
    readFileSyncMock.mockReturnValue('[]');

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    // Absent findings file.
    // 日本語: findings ファイルなし。
    await handler(baseArgs as Parameters<typeof handler>[0]);
    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    expect(JSON.parse(String(content)).findingsFileInvalid).toBe(false);
  });

  it('ignores the running Qwen PR review check when deciding whether CI is still pending', async () => {
    // 【補足】このレビュー自身を実行している CI ジョブ（review-pr、GITHUB_RUN_ID が一致）は実行中でも
    // 「CI がまだ走っている」とはみなさない。自分自身を待って永遠に格下げしてしまうのを防ぐため。
    ghApiAllNestedMock.mockImplementation((path: string) =>
      path.endsWith('/check-runs')
        ? [
            {
              name: 'Test (ubuntu-latest, Node 22.x)',
              status: 'completed',
              conclusion: 'success',
            },
            {
              name: 'review-pr',
              status: 'in_progress',
              conclusion: null,
              details_url:
                'https://github.com/QwenLM/qwen-code/actions/runs/28788268483/job/85362025778',
            },
          ]
        : [],
    );
    ghApiMock.mockReturnValue(null);

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');

    await handler(baseArgs as Parameters<typeof handler>[0]);

    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit.json',
    ) ?? [null, null];
    const result = JSON.parse(String(content));

    expect(result.ciStatus.class).toBe('all_pass');
    expect(result.downgradeApprove).toBe(false);
    expect(result.downgradeReasons).not.toContain('CI still running');
  });

  it('threads --host to the gh layer before any call (GitHub Enterprise routing is code, not prose)', async () => {
    // 【補足】--host（GitHub Enterprise）がどの API 呼び出しよりも前に gh 層へ渡ること、そして --host なしの
    // 実行では setGhHost(undefined) でリセットし、前回のホストが漏れないことを確認する。
    ghApiMock.mockReturnValue(null);
    ghApiAllMock.mockReturnValue([]);
    ghApiAllNestedMock.mockReturnValue([]);
    currentUserMock.mockReturnValue('someone');
    ghMock.mockReturnValue('{"author":"someone","headSha":"abc123"}');

    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    try {
      await handler({
        ...baseArgs,
        host: 'github.example.com',
      } as unknown as Parameters<typeof handler>[0]);
    } catch {
      // gh is mocked; a downstream failure is irrelevant to this wiring test （gh はモック済み。下流の失敗はこの配線テストには無関係）
    }

    expect(setGhHostMock).toHaveBeenCalledWith('github.example.com');
    // And the default path resets rather than leaking a prior host.
    // 日本語: そして既定の経路は、以前のホストを漏らさずリセットする。
    setGhHostMock.mockClear();
    try {
      await handler(baseArgs as unknown as Parameters<typeof handler>[0]);
    } catch {
      // same （同上）
    }
    expect(setGhHostMock).toHaveBeenCalledWith(undefined);
  });

  describe('existing-comment classification — self-comment detection', () => {
    // The dedup set used to key on the attribution footer ALONE: with
    // `review.attribution` off, every earlier post is footer-less, and the
    // overlap/stale classification (and the blockOnExistingComments gate)
    // went blind to them — a probe watched an identical finding re-post as a
    // visual duplicate while a live comment sat on the same (path, line).
    // Authorship of the reviewing account's own top-level comments is the
    // footer-independent fallback.
    //
    // 日本語
    // 重複排除の集合は以前、帰属表示のフッター「だけ」をキーにしていた: `review.attribution` がオフだと過去の投稿は
    // すべてフッター無しになり、overlap/stale の分類（と blockOnExistingComments ゲート）はそれらが見えなくなっていた —
    // 検証では、同じ (path, line) に生きたコメントがあるのに、同一の指摘が見た目上の重複として再投稿された。
    // レビューしているアカウント自身のトップレベルコメントであることを、フッターに依存しない代替手段とする。

    // 【補足】既存コメントは 1 件ずつ「バケット」に分類される: overlap（今回の指摘と同じ位置で重なる）、
    // noConflict（重ならない）、stale（古いコミットに付いたもの）、resolved（返信済み）、repost（引き継ぎ再投稿）など。
    // overlap があると blockOnExistingComments が true になり、重複する新規指摘の投稿が抑止される。
    // FINDINGS は今回投稿予定の指摘（a.ts の 12 行目）。
    const FINDINGS = [{ path: 'a.ts', line: 12 }];

    it('admits a footer-bearing comment regardless of account — the footer is qwen provenance', async () => {
      // The footer is generated only by qwen's submit, so any comment
      // carrying it is a qwen post to dedup against, even one posted from a
      // different bot account (an earlier CI run) — gating it on the account
      // would miss those and duplicate-post. #9212 pins this ungated footer
      // match; the plantability tradeoff is accepted there. The SHORT marker
      // and bare finding shape stay authorship-gated (covered below).
      //
      // 日本語
      // フッターは qwen の submit だけが生成するので、それを持つコメントはすべて重複排除の対象となる qwen の投稿である。
      // 別の bot アカウント（以前の CI 実行）から投稿されたものも含む — アカウントで絞るとそれらを見逃して重複投稿する。
      // #9212 がこのアカウント無条件のフッター一致を固定しており、仕込み（plant）可能性とのトレードオフはそこで受け入れ済み。
      // 「短い」マーカーと素の指摘形式は、引き続き作者で絞る（下でテスト）。
      const result = await presubmitWithComments(
        [
          {
            id: 1,
            body: '**[Critical]** x _— model via Qwen Code /review (v0.21.2)_',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'someone-else' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(1);
    });

    it('classifies a footer-bearing prose comment by the reviewing account', async () => {
      // Prose, not finding-shaped: only the footer disjunct recognizes this
      // attributed post for dedup — deleting it reddens here.
      //
      // 日本語
      // 指摘形式ではない普通の文章: この帰属付き投稿を重複排除の対象として認識するのはフッターの条件だけ —
      // それを削除するとここが赤くなる。
      const result = await presubmitWithComments(
        [
          {
            id: 1,
            body: 'looks good overall _— model via Qwen Code /review (v0.21.2)_',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(1);
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.blockOnExistingComments).toBe(true);
    });

    it('classifies a footer-less comment by the reviewing account (attribution-off dedup)', async () => {
      // Case-insensitive login match, as with self-PR detection. The
      // severityOf branch remains for posts made before the comment marker
      // existed.
      //
      // 日本語
      // 自分の PR の検出と同様、ログイン名は大文字小文字を区別せずに一致させる。severityOf の分岐は、
      // コメントマーカーが存在する前の投稿のために残っている。
      const result = await presubmitWithComments(
        [
          {
            id: 2,
            body: '**[Critical]** x',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'QWEN-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(1);
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.blockOnExistingComments).toBe(true);
    });

    it('classifies a comment inside a new finding range as overlap', async () => {
      // 【補足】既存コメント（15 行目）が今回の指摘の範囲（12〜18 行目）の内側にあれば overlap。
      const result = await presubmitWithComments(
        [
          {
            id: 3,
            body: '**[Critical]** existing finding',
            path: 'a.ts',
            line: 15,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        [{ path: 'a.ts', start_line: 12, line: 18 }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.noConflict).toBe(0);
    });

    it('classifies intersecting existing and new finding ranges as overlap', async () => {
      // 【補足】既存コメントの範囲（8〜14）と今回の範囲（12〜18）が一部でも交差すれば overlap。
      const result = await presubmitWithComments(
        [
          {
            id: 4,
            body: '**[Critical]** existing finding',
            path: 'a.ts',
            start_line: 8,
            line: 14,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        [{ path: 'a.ts', start_line: 12, line: 18 }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.noConflict).toBe(0);
    });

    it('keeps disjoint ranges in noConflict', async () => {
      // 【補足】範囲（4〜8 と 12〜18）が交わらなければ noConflict。
      const result = await presubmitWithComments(
        [
          {
            id: 5,
            body: '**[Critical]** existing finding',
            path: 'a.ts',
            start_line: 4,
            line: 8,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        [{ path: 'a.ts', start_line: 12, line: 18 }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(0);
      expect(result.existingComments.byBucket.noConflict).toBe(1);
    });

    it('classifies the shape attribution-off actually posts — markerless body, trailing marker, reviewing account', async () => {
      // `submit` strips the severity prefix and appends the comment marker;
      // GitHub stores exactly this. The marker only counts together with
      // authorship — the string is public and renders invisibly.
      //
      // 日本語
      // `submit` は重大度の接頭辞を取り除き、コメントマーカーを末尾に付ける。GitHub はまさにこの形で保存する。
      // マーカーは作者の一致と組み合わせたときだけ有効 — この文字列は公開されていて、表示上は見えない。
      // 【補足】`<!-- qwen-review critical -->` は HTML コメントなので GitHub 上では描画されない隠しマーカー。
      const result = await presubmitWithComments(
        [
          {
            id: 2,
            body: 'x\n\n<!-- qwen-review critical -->',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(1);
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.blockOnExistingComments).toBe(true);
    });

    it('does not admit a marker-carrying comment from another account — the marker is plantable', async () => {
      // The adversarial shape: a PR author who read the setting description
      // plants the invisible marker on the line they expect a blocker on.
      // Authorship is the gate that keeps this out of the dedup set.
      //
      // 日本語
      // 敵対的な形: 設定の説明を読んだ PR 作者が、ブロッカーが付くと予想する行に見えないマーカーを仕込む。
      // 作者の一致がこれを重複排除の集合から締め出すゲートになる。
      // 【補足】仕込まれたコメントが overlap 扱いされると、正当な新規指摘が「重複」として投稿されなくなってしまう。
      const result = await presubmitWithComments(
        [
          {
            id: 2,
            body: 'x\n\n<!-- qwen-review critical -->',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'someone-else' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('does not admit a marker-carrying reply either — quote-reply copies the marker', async () => {
      // GitHub's quote-reply copies raw markdown, so a reply to an
      // attribution-off finding carries the marker and inherits the
      // finding's path:line anchor. The reply guard keeps it out.
      //
      // 日本語
      // GitHub の引用返信（quote-reply）は生の Markdown をコピーするので、帰属オフの指摘への返信はマーカーを持ち、
      // 指摘の path:line アンカーも引き継ぐ。返信ガードがそれを締め出す。
      const result = await presubmitWithComments(
        [
          {
            id: 4,
            body: 'x\n\n<!-- qwen-review critical -->',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            in_reply_to_id: 1,
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('does not admit a FOOTER-carrying reply — the fixed-ruling reply is a reply, not a finding (#9940 review, round 16)', async () => {
      // The thread lifecycle's own fixed-ruling reply carries the visible
      // footer and inherits its thread's commit_id, so on a same-SHA
      // re-run it is not stale. Ungated, the footer disjunct bucketed it
      // into overlap and the deterministic drop discarded a genuinely
      // NEW finding at the location, citing the fixed note. Replies stay
      // excluded on the footer disjunct too.
      //
      // 日本語
      // スレッドのライフサイクル自身が付ける「修正済み判定」の返信は、見えるフッターを持ち、スレッドの commit_id を
      // 引き継ぐので、同じ SHA での再実行では stale にならない。絞り込みが無いと、フッター条件がそれを overlap に入れ、
      // 決定的な除外処理が、その位置の本当に「新しい」指摘を、修正済みメモを根拠に捨てていた。
      // フッター条件でも返信は除外したままにする。
      const result = await presubmitWithComments(
        [
          {
            id: 5,
            body: 'R3-2 fixed by the guard rewrite\n\n_— qwen3-max via Qwen Code /review (v0.21.3)_',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            in_reply_to_id: 1,
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('ignores a footer-less, marker-less comment from another account', async () => {
      // No footer, no comment marker, and not the reviewing account's:
      // nothing presubmit can attribute — it stays outside the dedup set.
      //
      // 日本語
      // フッターもコメントマーカーも無く、レビューしているアカウントのものでもない: presubmit が出所を特定できる
      // ものが何も無い — 重複排除の集合の外に置かれる。
      const result = await presubmitWithComments(
        [
          {
            id: 3,
            body: '**[Critical]** x',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'someone-else' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('does not author-match replies — even a finding-shaped reply is not a posted finding', async () => {
      // Finding-shaped on purpose: the body PASSES the severityOf shape
      // gate, so deleting the !c.in_reply_to_id reply guard makes this test
      // red (mutation-verified) — only that term keeps the reply out of the
      // dedup set.
      //
      // 日本語
      // わざと指摘形式にしている: 本文は severityOf の形式ゲートを「通る」ので、!c.in_reply_to_id の返信ガードを
      // 削除するとこのテストは赤くなる（ミューテーションで検証済み）— 返信を重複排除の集合から締め出しているのはその条件だけ。
      const result = await presubmitWithComments(
        [
          {
            id: 4,
            body: '**[Critical]** confirmed, thanks',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            in_reply_to_id: 1,
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('does not author-match hand-written top-level comments — only finding-shaped bodies', async () => {
      // Every posted finding opens with a severity prefix (submit refuses
      // unmarked comments), so the authorship fallback gates on it. Without
      // the gate, a hand comment at the same path:line lands in overlap and
      // the blockOnExistingComments rule silently withholds a genuinely new
      // finding — probe-verified before the gate existed.
      //
      // 日本語
      // 投稿される指摘はすべて重大度の接頭辞で始まる（submit は印の無いコメントを拒否する）ので、作者による代替判定は
      // それで絞る。この絞り込みが無いと、同じ path:line にある手書きのコメントが overlap に入り、
      // blockOnExistingComments ルールが本当に新しい指摘を黙って差し止めてしまう — ゲート導入前に検証で確認済み。
      const result = await presubmitWithComments(
        [
          {
            id: 5,
            body: 'nit: hand-written note on the same line',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(0);
      expect(result.blockOnExistingComments).toBe(false);
    });

    it('classifies a footer-less finding whose body opens with whitespace', async () => {
      // submit posts through the trimming severityOf, so a drafted body with
      // a leading newline goes out verbatim; the authorship fallback must
      // classify through the same predicate and see that post back, or the
      // dedup gate re-posts an identical finding as a visual duplicate.
      //
      // 日本語
      // submit は前後の空白を除く severityOf を通して投稿するので、先頭に改行がある下書き本文はそのまま送られる。
      // 作者による代替判定も同じ述語で分類してその投稿を認識しなければならない。さもないと重複排除ゲートが同一の
      // 指摘を見た目上の重複として再投稿してしまう。
      const result = await presubmitWithComments(
        [
          {
            id: 6,
            body: '\n**[Critical]** x',
            path: 'a.ts',
            line: 12,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        FINDINGS,
      );
      expect(result.existingComments.total).toBe(1);
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.blockOnExistingComments).toBe(true);
    });

    it('widens the finding range with `start_line` — the span the shape now prints (#9218 review, R1-4)', async () => {
      // The parser maps `start_line` onto `startLine`, and the overlap test
      // widens the finding's range with it. A producer that follows the printed
      // shape but drops the field — or copies the resolved entry's camelCase
      // `startLine`, which this parser never reads — collapses a 42-48 span to
      // a point at 48, so a prior comment at 45 reads as disjoint and the
      // duplicate re-posts beside the thread that already carries it.
      //
      // 日本語
      // パーサーは `start_line` を `startLine` に対応付け、overlap 判定はそれで指摘の範囲を広げる。出力された形に従いながら
      // このフィールドを落とす、あるいは解決済みエントリのキャメルケース `startLine`（このパーサーは読まない）を写す
      // 生成側は、42〜48 の範囲を 48 の一点に潰してしまう。すると 45 行目の既存コメントが交わらないと判定され、
      // 既にそれを含むスレッドの横に重複が再投稿される。
      const result = await presubmitWithComments(
        [
          {
            id: 9,
            body: '**[Critical]** existing finding via Qwen Code /review (v0.25.3)',
            path: 'src/a.ts',
            line: 45,
            commit_id: 'abc123',
            user: { login: 'qwen-code-ci-bot' },
          },
        ],
        [{ path: 'src/a.ts', line: 48, start_line: 42 }],
      );

      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.noConflict).toBe(0);
    });
  });

  describe('existing-comment classification — carried-id re-posts (#9208)', () => {
    // The overlap gate used to be purely location-based: a Step 6 ledger
    // re-post lands on the original thread's line by construction, collided
    // with the very comment it re-posts, and was dropped — so the carried id
    // never rode the round's ledger marker. A re-post is recognized by its
    // `R<round>-<n>` id appearing in the existing comment at the same
    // location; those comments are additionally bucketed as `repost` with the
    // matched ids so the drop rule can exempt them.
    //
    // 日本語
    // overlap ゲートは以前、純粋に位置だけで判定していた: Step 6 の台帳（ledger）による再投稿は、構造上元のスレッドと
    // 同じ行に着地し、まさに自分が再投稿しようとしているコメントと衝突して除外されていた — そのため引き継いだ id が
    // そのラウンドの台帳マーカーに乗ることがなかった。再投稿は、同じ位置の既存コメントに `R<round>-<n>` 形式の id が
    // 現れることで認識される。そうしたコメントは一致した id 付きで `repost` バケットにも入れられ、除外ルールの
    // 対象外にできる。
    // 【補足】R3-2 は「ラウンド 3 の 2 番目の指摘」を表す台帳 id。CARRIED_COMMENT はその id を本文に持つ既存コメント。

    const CARRIED_COMMENT = {
      id: 7,
      body: '**[Critical]** R3-2: eq-form rescue asymmetry _— model via Qwen Code /review (v0.21.3)_',
      path: 'src/parse-args.ts',
      line: 44,
      commit_id: 'abc123',
      user: { login: 'qwen-code-ci-bot' },
    };

    it('reads the carried id past axis tags placed before it (#10291)', async () => {
      // The claim head slot admits the tags in any order; a re-post whose
      // line leads with them must still land in the repost bucket, or it is
      // dedup-dropped as a plain overlap every round.
      //
      // 日本語
      // 主張の先頭スロットはタグを任意の順序で受け入れる。行頭にタグがある再投稿も repost バケットに入らなければならず、
      // さもないと毎ラウンド普通の overlap として重複排除で捨てられる。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** [fails-closed] [new-surface] R3-2: eq-form rescue asymmetry _— model via Qwen Code /review (v0.21.3)_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('reads the carried id past a SOURCE tag placed before it — the head-slot read, like every other end (#9940 review, round 21)', async () => {
      // `[probe] R3-2: …` is a head-slot shape #10291 admits and the
      // ledger builder, the contradiction gate and the thread matcher all
      // read; the anchored read over `.stripped` kept the source tag at
      // position 0 and saw no id, so the standing re-post landed in the
      // overlap bucket and was dedup-dropped every round — the re-post
      // loop meanwhile counting it re-posted. Both posted shapes.
      //
      // 日本語
      // `[probe] R3-2: …` は #10291 が認める先頭スロットの形で、台帳ビルダー・矛盾ゲート・スレッド照合器のすべてが読む。
      // `.stripped` に対するアンカー付きの読み取りはソースタグを位置 0 に残したまま id を見つけられず、存続中の再投稿が
      // overlap バケットに入って毎ラウンド重複排除で捨てられていた — その間、再投稿ループはそれを再投稿済みと数えていた。
      // 投稿される 2 つの形（フッター付き・マーカー付き）の両方で確かめる。
      for (const body of [
        '**[Critical]** [probe] R3-2: eq-form rescue asymmetry _— model via Qwen Code /review (v0.21.3)_',
        '[probe] R3-2: eq-form rescue asymmetry\n\n<!-- qwen-review critical -->',
      ]) {
        const result = await presubmitWithComments(
          [{ ...CARRIED_COMMENT, body }],
          [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
        );
        expect(result.existingComments.byBucket.repost).toBe(1);
        expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
      }
    });

    it('reads the carried id through a forged footer span between the marker and the id — the ledger projection (#9940 review, round 21)', async () => {
      // Under attribution on `normalizeInlineComments` strips only the
      // TRAILING footer, so a re-report drafted with a forged span ahead
      // of its id posts with the span intact; `buildLedger`, the gate and
      // the matcher read the id through `ledgerClaimLine` (spans
      // stripped) and kept carrying R3-2 while this end read none, and
      // the standing re-post was dedup-dropped every round.
      //
      // 日本語
      // 帰属オンの場合、`normalizeInlineComments` は「末尾の」フッターしか取り除かないので、id の前に偽造したスパンを
      // 置いて下書きされた再報告は、そのスパンを残したまま投稿される。`buildLedger`・ゲート・照合器は
      // `ledgerClaimLine`（スパン除去済み）を通して id を読み R3-2 を引き継ぎ続けた一方、こちら側は id を読めず、
      // 存続中の再投稿が毎ラウンド重複排除で捨てられていた。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** _— model via Qwen Code /review (v0.21.3)_ R3-2: eq-form rescue asymmetry',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('an own carry-reply carries the re-post exemption once its root is replied-to (#9940 review, round 24)', async () => {
      // Three-round steady state: the lifecycle replied R1-2's carry INTO
      // its root C_A (so C_A is replied-to → `resolved`, never a target),
      // and a sibling root C_B carrying R1-3 overlaps the same location.
      // The reply is the only comment still carrying R1-2 here; excluded
      // outright, R1-2 had no carrier and the drop rule discarded its
      // still-standing re-post as C_B's duplicate. Both posted shapes.
      //
      // 日本語
      // 3 ラウンド後の定常状態: ライフサイクルは R1-2 の引き継ぎをルート C_A への「返信」として付けた（よって C_A は
      // 返信済み → `resolved` で、決して対象にならない）。そして R1-3 を持つ兄弟ルート C_B が同じ位置で重なっている。
      // ここで R1-2 を持っているのはその返信だけ。返信を丸ごと除外すると R1-2 には持ち手が無くなり、除外ルールが
      // まだ有効な再投稿を C_B の重複として捨てていた。投稿される 2 つの形の両方で確かめる。
      for (const replyBody of [
        '**[Critical]** R1-2: still stands at HEAD _— model via Qwen Code /review (v0.21.3)_',
        'R1-2: still stands at HEAD\n\n<!-- qwen-review critical -->',
      ]) {
        const result = await presubmitWithComments(
          [
            {
              ...CARRIED_COMMENT,
              id: 1,
              body: '**[Critical]** R1-2: the guard drops a valid case _— model via Qwen Code /review (v0.21.3)_',
            },
            { ...CARRIED_COMMENT, id: 2, body: replyBody, in_reply_to_id: 1 },
            {
              ...CARRIED_COMMENT,
              id: 3,
              body: '**[Critical]** R1-3: the parser trusts unbounded input _— model via Qwen Code /review (v0.21.3)_',
            },
          ],
          [
            { path: 'src/parse-args.ts', line: 44, id: 'R1-2' },
            { path: 'src/parse-args.ts', line: 44, id: 'R1-3' },
          ],
        );
        expect(result.existingComments.byBucket).toMatchObject({
          resolved: 1,
          overlap: 1,
          repost: 2,
        });
        const matched = (
          result.existingComments.repost as Array<{ matchedIds: string[] }>
        ).flatMap((r) => r.matchedIds);
        expect(matched.sort()).toEqual(['R1-2', 'R1-3']);
        // The reply is a carrier, not an overlap: the top-level count and
        // the overlap list are untouched by it.
        // 日本語
        // 返信は持ち手（carrier）であって overlap ではない: トップレベルの件数と overlap 一覧は返信の影響を受けない。
        expect(result.existingComments.total).toBe(2);
        expect(
          (result.existingComments.overlap as Array<{ id: number }>).map(
            (o) => o.id,
          ),
        ).toEqual([3]);
        expect(result.blockOnExistingComments).toBe(true);
      }
    });

    it('an own carry-reply whose anchor a later commit unmapped (line: null) still carries — the join is the id (#9940 review, round 28)', async () => {
      // 【補足】後のコミットで行がずれてアンカーが失われた（line: null、original_line のみ）返信でも、
      // 結合のキーは位置ではなく id なので、引き継ぎの持ち手として扱われることを確認する。
      const unmapped = { line: undefined, original_line: 44 } as const;
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            ...unmapped,
            id: 1,
            commit_id: 'old-sha',
            body: '**[Critical]** R1-2: the guard drops a valid case _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            ...unmapped,
            id: 2,
            commit_id: 'old-sha',
            in_reply_to_id: 1,
            body: '**[Critical]** R1-2: still stands at HEAD _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            id: 3,
            body: '**[Critical]** R1-3: the parser trusts unbounded input _— model via Qwen Code /review (v0.21.3)_',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R1-2' },
          { path: 'src/parse-args.ts', line: 44, id: 'R1-3' },
        ],
      );
      const matched = (
        result.existingComments.repost as Array<{ matchedIds: string[] }>
      )
        .flatMap((r) => r.matchedIds)
        .sort();
      expect(matched).toEqual(['R1-2', 'R1-3']);
    });

    it("an own carry-reply's entry reports the reply's own location — the exemption joins on the id, the finding sits on another line (#9940 review, round 29)", async () => {
      // R1-2 moved from line 44 to 51 while its thread's anchor was
      // unmapped; a sibling own root at 51 overlaps the moved finding, so
      // the only thing keeping R1-2 out of the dedup drop is the carry
      // reply's id match — reported at the REPLY's location, not the
      // finding's. The orchestrator's rule reads `matchedIds` of ANY repost
      // entry (posting.md); a location-qualified reading denied it.
      //
      // 日本語
      // R1-2 は、スレッドのアンカーが失われている間に 44 行目から 51 行目へ移動した。51 行目の自分の兄弟ルートが
      // 移動した指摘と重なるので、R1-2 を重複除外から守っているのは引き継ぎ返信の id 一致だけ — それは指摘の位置ではなく
      // 「返信の」位置で報告される。オーケストレーターのルールはどの repost エントリの `matchedIds` も読む（posting.md）。
      // 位置で限定する読み方はそれを拒んでいた。
      const unmapped = { line: undefined, original_line: 44 } as const;
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            ...unmapped,
            id: 1,
            commit_id: 'old-sha',
            body: '**[Critical]** R1-2: the guard drops a valid case _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            ...unmapped,
            id: 2,
            commit_id: 'old-sha',
            in_reply_to_id: 1,
            body: '**[Critical]** R1-2: still stands at HEAD _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            id: 3,
            line: 51,
            body: '**[Critical]** R1-3: the parser trusts unbounded input _— model via Qwen Code /review (v0.21.3)_',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 51, id: 'R1-2' },
          { path: 'src/parse-args.ts', line: 51, id: 'R1-3' },
        ],
      );
      expect(
        (result.existingComments.overlap as Array<{ id: number }>).map(
          (o) => o.id,
        ),
      ).toEqual([3]);
      expect(result.blockOnExistingComments).toBe(true);
      const repost = result.existingComments.repost as Array<{
        id: number;
        line: number;
        matchedIds: string[];
      }>;
      expect(repost.map((r) => [r.id, r.line, r.matchedIds])).toEqual([
        [3, 51, ['R1-3']],
        [2, 44, ['R1-2']],
      ]);
    });

    it('an own carry-reply keeps carrying after new commits — the root is stale, the reply is not SHA-gated (#9940 review, round 25)', async () => {
      // A reply inherits its ROOT's commit id. Gated on the current SHA,
      // the carry-reply stopped carrying the moment any commit landed
      // while its root bucketed `stale`; a sibling own root posted at the
      // current SHA then made the still-standing R1-2 re-post a duplicate
      // of the sibling — the finding left the ledger, its thread stayed
      // open forever.
      //
      // 日本語
      // 返信はその「ルートの」commit id を引き継ぐ。現在の SHA で絞ると、ルートが `stale` に分類された時点で
      // （何かコミットが入った瞬間に）引き継ぎ返信は持ち手でなくなっていた。そして現在の SHA で投稿された自分の兄弟ルートが、
      // まだ有効な R1-2 の再投稿をその兄弟の重複にしてしまった — 指摘は台帳から消え、そのスレッドは永遠に開いたままになった。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            id: 1,
            commit_id: 'old-sha',
            body: '**[Critical]** R1-2: the guard drops a valid case _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            id: 2,
            commit_id: 'old-sha',
            in_reply_to_id: 1,
            body: '**[Critical]** R1-2: still stands at HEAD _— model via Qwen Code /review (v0.21.3)_',
          },
          {
            ...CARRIED_COMMENT,
            id: 3,
            body: '**[Critical]** R1-3: the parser trusts unbounded input _— model via Qwen Code /review (v0.21.3)_',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R1-2' },
          { path: 'src/parse-args.ts', line: 44, id: 'R1-3' },
        ],
      );
      expect(result.existingComments.byBucket).toMatchObject({
        stale: 1,
        resolved: 0,
        overlap: 1,
        repost: 2,
      });
      const matched = (
        result.existingComments.repost as Array<{ matchedIds: string[] }>
      ).flatMap((r) => r.matchedIds);
      expect(matched.sort()).toEqual(['R1-2', 'R1-3']);
      expect(
        (result.existingComments.overlap as Array<{ id: number }>).map(
          (o) => o.id,
        ),
      ).toEqual([3]);
    });

    it('a reply carries nothing from another account, or without a wanted id (#9940 review, round 24)', async () => {
      // 【補足】返信が引き継ぎの持ち手になれない 3 パターン（別アカウント・修正済み判定・誰も求めていない id）を
      // ループで確認する。どの場合も R1-2 は一致せず、一致するのは兄弟ルートの R1-3 だけ。
      const root = {
        ...CARRIED_COMMENT,
        id: 1,
        body: '**[Critical]** R1-2: the guard drops a valid case _— model via Qwen Code /review (v0.21.3)_',
      };
      const sibling = {
        ...CARRIED_COMMENT,
        id: 3,
        body: '**[Critical]** R1-3: the parser trusts unbounded input _— model via Qwen Code /review (v0.21.3)_',
      };
      const findings = [
        { path: 'src/parse-args.ts', line: 44, id: 'R1-2' },
        { path: 'src/parse-args.ts', line: 44, id: 'R1-3' },
      ];
      const carry =
        '**[Critical]** R1-2: still stands at HEAD _— model via Qwen Code /review (v0.21.3)_';
      for (const reply of [
        // Another account's reply: ledger ids are per-account. （別アカウントの返信: 台帳 id はアカウントごと）
        {
          ...CARRIED_COMMENT,
          id: 2,
          body: carry,
          in_reply_to_id: 1,
          user: { login: 'someone-else' },
        },
        // A fixed-ruling reply: no marker, retired id — inert. （修正済み判定の返信: マーカーなし、引退した id — 効果なし）
        {
          ...CARRIED_COMMENT,
          id: 2,
          body: 'R1-2 fixed by the guard rewrite\n\n_— model via Qwen Code /review (v0.21.3)_',
          in_reply_to_id: 1,
        },
        // A reply carrying an id no finding wants. （どの指摘も求めていない id を持つ返信）
        {
          ...CARRIED_COMMENT,
          id: 2,
          body: '**[Critical]** R1-9: unrelated _— model via Qwen Code /review (v0.21.3)_',
          in_reply_to_id: 1,
        },
      ]) {
        const result = await presubmitWithComments(
          [root, reply, sibling],
          findings,
        );
        const matched = (
          result.existingComments.repost as Array<{ matchedIds: string[] }>
        ).flatMap((r) => r.matchedIds);
        expect(matched).toEqual(['R1-3']);
        expect(result.existingComments.total).toBe(2);
      }
    });

    it('matches a non-canonical id spelling to the canonical wanted id, and reads no id off a code block (#9940 review, audit)', async () => {
      // `R03-2:` in a posted comment names R3-2 — one spelling for every
      // join, or the re-post is a plain overlap and dedup-dropped.
      //
      // 日本語
      // 投稿済みコメント中の `R03-2:` は R3-2 を指す — どの結合でも綴りを 1 つに揃える。さもないと再投稿は普通の
      // overlap となり重複排除で捨てられる。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** R03-2: eq-form rescue asymmetry _— model via Qwen Code /review (v0.21.3)_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
      // An attribution-off post whose first line is an indented code block
      // carries no claim — not a re-post target (the code merely starts
      // with an id token).
      //
      // 日本語
      // 最初の行がインデントされたコードブロックである帰属オフの投稿は、主張を持たない — 再投稿の対象ではない
      // （コードがたまたま id のトークンで始まっているだけ）。
      const code = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '\n\n    R3-2: eq-form rescue asymmetry\n\n<!-- qwen-review critical -->',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(code.existingComments.byBucket.repost).toBe(0);
      expect(code.existingComments.byBucket.overlap).toBe(1);
    });

    it('reports a match under the spelling the findings file wrote — the orchestrator exempts by that id (#9940 review, audit 2)', async () => {
      // 【補足】findings ファイルが非正規の綴り（R03-2）で書いた場合、一致はその綴りでも報告される。
      // オーケストレーターはファイルに書いた id で除外対象を照合するため。
      const result = await presubmitWithComments(
        [CARRIED_COMMENT],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R03-2' }],
      );
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(
        expect.arrayContaining(['R03-2', 'R3-2']),
      );
    });

    it('marks an id-matched overlap comment as a re-post target', async () => {
      // 【補足】同じ位置で id も一致する既存コメントは overlap であると同時に repost（再投稿対象）としても報告される。
      const result = await presubmitWithComments(
        [CARRIED_COMMENT],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].id).toBe(7);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
      // Still an overlap as far as the block gate goes: other findings at
      // the same location without the carried id are still dropped.
      // 日本語
      // ブロックゲートにとっては依然 overlap: 引き継いだ id を持たない同じ位置の他の指摘は、引き続き除外される。
      expect(result.blockOnExistingComments).toBe(true);
    });

    it('reports only the matched ids when several findings share the location', async () => {
      // 【補足】同じ位置に複数の指摘があっても、matchedIds には既存コメントの本文に実際に現れた id だけが入る。
      const result = await presubmitWithComments(
        [CARRIED_COMMENT],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R3-2' },
          { path: 'src/parse-args.ts', line: 44, id: 'R4-1' },
        ],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it("does not treat a different account's colliding id as a re-post", async () => {
      // Ledger ids are per-account: another reviewer's `R3-2` at the same
      // line is a plain location overlap, not a re-post target — exempting
      // it would post the duplicate the gate exists to prevent.
      //
      // 日本語
      // 台帳 id はアカウントごと: 別のレビュアーの同じ行の `R3-2` は単なる位置の重なりで、再投稿の対象ではない —
      // それを除外対象外にすると、ゲートが防ぐために存在する重複を投稿してしまう。
      const result = await presubmitWithComments(
        [{ ...CARRIED_COMMENT, user: { login: 'maintainer-dev' } }],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
      // The report names the author: an authorship-refused exemption must be
      // self-explanatory next to a drop line whose visible id matches.
      // 日本語
      // レポートは作者を示す: 作者が違うために除外対象外を拒否した理由が、見える id が一致する除外行の横で自明になるように。
      expect(result.existingComments.overlap[0].user).toBe('maintainer-dev');
    });

    it('extracts the carried id from a carried body longer than the 80-char report excerpt', async () => {
      // The report's `CommentSummary.body` is an 80-char excerpt, but
      // extraction reads the FULL body. A carried id leads the claim line
      // right after the severity marker by construction, so it extracts
      // however long the claim runs after it.
      //
      // 日本語
      // レポートの `CommentSummary.body` は 80 文字の抜粋だが、抽出は「本文全体」を読む。引き継いだ id は構造上、
      // 重大度マーカーの直後で主張行の先頭に来るので、その後ろの主張がどれだけ長くても抽出できる。
      const longClaim = 'x'.repeat(90);
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: `**[Critical]** R3-2: ${longClaim} _— model via Qwen Code /review_`,
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('keeps the id-less fallback off when the only id token sits past the 80-char summary slice (#9212)', async () => {
      // The no-token check reads the FULL body, not the 80-char
      // `CommentSummary.body` excerpt: a long id-less claim whose one
      // id-shaped cross-reference lands past char 80 is still not a truly
      // id-less original, and the fallback must stay off.
      //
      // 日本語
      // トークンの有無のチェックは 80 文字の `CommentSummary.body` 抜粋ではなく「本文全体」を読む: id 形式の相互参照が
      // 80 文字目より後ろにあるだけの長い id なし主張も、本当に id の無い原本ではないので、フォールバックはオフのまま。
      // 【補足】「id なしフォールバック」= 同じ位置の指摘が 1 つだけで既存コメントに id が無いとき、その指摘の再投稿とみなす仕組み【推測】。
      const longClaim = 'x'.repeat(90);
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: `**[Critical]** ${longClaim} (see R3-2 for context) _— model via Qwen Code /review_`,
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('extracts the carried id from a Suggestion-severity re-post (#9212)', async () => {
      // Both severity markers must strip: every other carried body in the
      // suite leads with **[Critical]**, which left the Suggestion half of
      // the marker strip invisible.
      //
      // 日本語
      // 両方の重大度マーカーが取り除かれなければならない: スイートの他の引き継ぎ本文はすべて **[Critical]** で始まるため、
      // マーカー除去の Suggestion 側が見えていなかった。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Suggestion]** R3-2: eq-form rescue asymmetry _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('extracts the carried id when a colon follows the marker directly (#9212)', async () => {
      // The strip tolerates a colon right after the severity marker — the
      // shape the compose side's own fixtures use ('**[Critical]**: ...').
      // The strip is now one shared statement (carriedClaimLine), and this
      // pins its colon branch on the presubmit side, which no fixture here
      // exercised before (#9212 review).
      //
      // 日本語
      // 除去処理は重大度マーカーの直後のコロンを許容する — compose 側の自前フィクスチャが使う形（'**[Critical]**: ...'）。
      // 除去は今や 1 つの共有処理（carriedClaimLine）であり、これは presubmit 側でそのコロン分岐を固定する。
      // ここではそれまでどのフィクスチャも通っていなかった（#9212 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]**: R3-2: eq-form rescue asymmetry _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('extracts the carried id from the attribution-off posted shape', async () => {
      // An attribution-off re-post carries NO severity prefix — submit
      // strips it before posting — and its severity rides the trailing
      // invisible marker. The carried id still leads the first line;
      // without reading it back off the marker-less body, the re-post
      // lands as a plain overlap and is dedup-dropped from round 3
      // onward, while the surviving id token bars the id-less fallback —
      // a still-standing carried Critical the verdict then flips past.
      //
      // 日本語
      // 帰属オフの再投稿は重大度の接頭辞を持たない — submit が投稿前に取り除く — ので、重大度は末尾の見えないマーカーに
      // 乗る。引き継いだ id は依然として最初の行の先頭にある。マーカー無しの本文からそれを読み戻さないと、再投稿は
      // 普通の overlap となってラウンド 3 以降重複排除で捨てられ、一方で残った id トークンが id なしフォールバックを妨げる —
      // まだ有効な引き継ぎ Critical を、判定が素通りして（Approve 側へ）反転させてしまう。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: 'R3-2: eq-form rescue asymmetry\n\n<!-- qwen-review critical -->',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('extracts the carried id past a MULTI-line leading comment on the attribution-off shape', async () => {
      // An attribution-off post of a draft whose residue sat between the
      // marker and the id leads with that residue; the marker-less
      // readback strips it BEFORE the line split, so a multi-line
      // comment cannot cut the id off the first line (#9940 review).
      //
      // 日本語
      // マーカーと id の間に残骸があった下書きの帰属オフ投稿は、その残骸で始まる。マーカー無しの読み戻しは行分割の
      // 「前に」それを取り除くので、複数行の HTML コメントが id を最初の行から切り離すことはない（#9940 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '<!--\nrender-note\n-->R3-2: eq-form rescue asymmetry\n\n<!-- qwen-review critical -->',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('keeps a marker-carrying id-less comment out of the repost bucket when the location is ambiguous', async () => {
      // The attribution-off shape without a carried id: the id-less
      // fallback stays off while two ids share the location, so the
      // comment is a plain overlap — exactly the strictness the marked
      // bodies get.
      //
      // 日本語
      // 引き継いだ id の無い帰属オフの形: 同じ位置を 2 つの id が共有している間は id なしフォールバックはオフなので、
      // このコメントは普通の overlap — 印付きの本文が受けるのとまったく同じ厳しさ。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: 'eq-form rescue asymmetry\n\n<!-- qwen-review critical -->',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R3-2' },
          { path: 'src/parse-args.ts', line: 44, id: 'R3-3' },
        ],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('reads no carried id out of an unmarked body (#9212)', async () => {
      // A re-post always leads with its severity marker — `submit` refuses
      // to post an unmarked finding — so an unmarked body is not a re-post
      // even when its first line opens with an id-shaped token: exempting
      // it would vouch a comment that was never the finding's thread.
      // buildLedger skips unmarked bodies when WRITING the ledger; the
      // shared strip refuses them when READING it back, so the two ends can
      // no longer disagree about what "marked" means (#9212 review).
      //
      // 日本語
      // 再投稿は必ず重大度マーカーで始まる — `submit` は印の無い指摘の投稿を拒否する — ので、最初の行が id 形式の
      // トークンで始まっていても、印の無い本文は再投稿ではない: それを除外対象外にすると、その指摘のスレッドでは
      // なかったコメントを保証してしまう。buildLedger は台帳を「書く」ときに印の無い本文を飛ばし、共有の除去処理は
      // 台帳を「読み戻す」ときにそれを拒否するので、「印付き」の意味について両端が食い違うことはもう無い（#9212 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: 'R3-2: discussed offline, keeping this thread _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('does not exempt a lone comment that only cross-references the id mid-body (#9212)', async () => {
      // "see R3-2 for context" mentions the id without being its thread. The
      // strict prefix match must not fire on it, and the id-less fallback
      // must not swallow it either: the body still carries an id-shaped
      // token, so the comment is not a truly id-less original. Single
      // comment on purpose — at the unambiguous count the fallback WOULD
      // fire if it keyed on the prefix extractor's [] alone.
      //
      // 日本語
      // 「see R3-2 for context」はそのスレッドでなくても id に言及する。厳密な接頭辞一致はこれに反応してはならず、
      // id なしフォールバックもこれを飲み込んではならない: 本文には依然 id 形式のトークンがあるので、本当に id の無い
      // 原本ではない。わざとコメントを 1 件にしている — 曖昧さの無い件数なので、フォールバックが接頭辞抽出器の [] だけを
      // キーにしていたら発動してしまう。
      const referenced = {
        ...CARRIED_COMMENT,
        body: '**[Critical]** unrelated claim (see R3-2 for context) _— model via Qwen Code /review_',
      };
      const result = await presubmitWithComments(
        [referenced],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('does not match an id embedded in a longer hyphen run (#9212)', async () => {
      // `R3-2-1` leads the claim line, but it is not the ledger id `R3-2`:
      // the prefix readback requires the id to end the token, and the
      // hyphen-run token keeps the id-less fallback off too.
      //
      // 日本語
      // `R3-2-1` は主張行の先頭にあるが、台帳 id `R3-2` ではない: 接頭辞の読み戻しは id がトークンの終わりであることを
      // 要求し、ハイフンの連なったトークンは id なしフォールバックもオフに保つ。
      const extended = {
        ...CARRIED_COMMENT,
        body: '**[Critical]** R3-2-1: extended claim _— model via Qwen Code /review_',
      };
      const result = await presubmitWithComments(
        [extended],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('sees an id wrapped in Markdown emphasis as an id token (#9212)', async () => {
      // `_R3-2_` defeats `\b` anchors (`_` is a word character), but the
      // id-less fallback's no-token check is unbounded on purpose: the
      // mention still marks the comment as belonging to a specific finding.
      //
      // 日本語
      // `_R3-2_` は `\b` アンカーを無効にする（`_` は単語文字）が、id なしフォールバックのトークン有無チェックは意図的に
      // 境界無しで探す: その言及は依然として、コメントが特定の指摘に属することを示している。
      const emphasised = {
        ...CARRIED_COMMENT,
        body: '**[Critical]** unrelated claim (see _R3-2_ for context) _— model via Qwen Code /review_',
      };
      const result = await presubmitWithComments(
        [emphasised],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('exempts an id-less first-round original when the target is unambiguous (#9208)', async () => {
      // First-round originals carry no id token in the body (buildLedger
      // assigns first-round ids positionally). With exactly one own-account
      // comment at the location and one carried finding, the re-post must
      // still be exempted instead of dropped.
      //
      // 日本語
      // 第 1 ラウンドの原本は本文に id トークンを持たない（buildLedger は第 1 ラウンドの id を位置で割り当てる）。
      // その位置に自分のアカウントのコメントがちょうど 1 件、引き継いだ指摘が 1 件なら、再投稿は除外されずに
      // 対象外（exempt）にされなければならない。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** some claim without an id',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('keeps the strict match when the id-less target is ambiguous (#9208)', async () => {
      // Two id-less own-account comments at the same location: the re-post
      // target is ambiguous, so no exemption — the drop stays visible in the
      // drop log rather than silently picking one thread.
      //
      // 日本語
      // 同じ位置に id の無い自分のアカウントのコメントが 2 件: 再投稿先が曖昧なので除外対象外にしない — 黙って
      // スレッドを 1 つ選ぶのではなく、除外ログに除外が見える形で残す。
      const first = {
        ...CARRIED_COMMENT,
        id: 10,
        body: '**[Critical]** claim A without an id',
      };
      const second = {
        ...CARRIED_COMMENT,
        id: 11,
        body: '**[Critical]** claim B without an id',
      };
      const result = await presubmitWithComments(
        [first, second],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(2);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('keeps the id-less exemption off when several findings share the location (#9212)', async () => {
      // Two CARRIED findings at one id-less location: `wantedIds.size === 1`
      // is the unambiguity precondition, and exempting here would re-post
      // BOTH findings under one thread that belongs to only one of them.
      //
      // 日本語
      // id の無い 1 つの位置に引き継いだ指摘が 2 件: `wantedIds.size === 1` が曖昧さの無いことの前提条件で、ここで対象外に
      // すると、どちらか一方にしか属さない 1 つのスレッドの下に両方の指摘を再投稿してしまう。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** some claim without an id',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R3-2' },
          { path: 'src/parse-args.ts', line: 44, id: 'R4-1' },
        ],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('keeps the id-less exemption off when the current user login is unknown (#9212)', async () => {
      // With no authenticated login the authorship gate cannot vouch for ANY
      // comment, so the exemption must stay off even at an unambiguous
      // location — the drop still applies and stays visible. The bodies keep
      // their footer so the comments ARE recognized; only the gate can
      // block. The second comment covers the author-less shape (`user`
      // absent, e.g. a deleted account): with the login unknown it must not
      // be counted as own-account and ride the fallback either.
      //
      // 日本語
      // 認証済みのログイン名が無いと、作者ゲートはどのコメントも保証できないので、曖昧さの無い位置でも対象外判定は
      // オフのまま — 除外は適用され、見える形で残る。本文にはフッターを残しているのでコメント自体は認識される。
      // 止められるのはゲートだけ。2 件目のコメントは作者の無い形（`user` が無い。削除されたアカウントなど）を扱う:
      // ログイン名が不明なら、それを自分のアカウントとして数えてフォールバックに乗せてもならない。
      currentUserMock.mockReturnValue('');
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** some claim without an id _— model via Qwen Code /review_',
          },
          {
            ...CARRIED_COMMENT,
            id: 8,
            user: undefined,
            body: '**[Critical]** author-less claim without an id _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(2);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('keeps an author-less carried id out of the repost gate when the login is unknown (#9212)', async () => {
      // The unknown-login test above covers id-LESS bodies; this one pins
      // the gate itself: with no authenticated login, a comment whose
      // author is absent (`user` undefined, e.g. a deleted account) must
      // not ride its carried id into the repost bucket. If the
      // `currentUserLogin !== ''` guard were forced true, the author-less
      // comparison degenerates to `'' === ''` and WOULD match — nothing
      // may be vouched as own-account while the login is unknown, id
      // match or not (R2-7, #9212 review).
      //
      // 日本語
      // 上のログイン不明テストは id の「無い」本文を扱う。こちらはゲートそのものを固定する: 認証済みログインが無いとき、
      // 作者の無いコメント（`user` が undefined。削除されたアカウントなど）が、引き継いだ id によって repost バケットに
      // 入ってはならない。`currentUserLogin !== ''` のガードを強制的に true にすると、作者無しの比較は `'' === ''` に
      // 退化して一致して「しまう」— ログイン名が不明な間は、id が一致してもしなくても、何も自分のアカウントとして
      // 保証してはならない（R2-7、#9212 レビュー）。
      currentUserMock.mockReturnValue('');
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            user: undefined,
            body: '**[Critical]** R3-2: eq-form rescue asymmetry _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('counts no comment as own while the login is unknown (#9212)', async () => {
      // The ambiguity pre-count is wrapped in the same unknown-login guard
      // as the gate: with no authenticated login, nothing may be vouched
      // own-account. An author-less comment must not ride the degenerate
      // `'' === ''` comparison into the count and fire the id-less fallback
      // on a comment nobody proved belongs to this account (#9212 review).
      //
      // 日本語
      // 曖昧さの事前カウントは、ゲートと同じログイン不明ガードで囲まれている: 認証済みログインが無い間は、何も自分の
      // アカウントとして保証してはならない。作者の無いコメントが退化した `'' === ''` 比較でカウントに入り、
      // このアカウントのものだと誰も証明していないコメントに対して id なしフォールバックを発動させてはならない（#9212 レビュー）。
      currentUserMock.mockReturnValue('');
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            user: undefined,
            body: '**[Critical]** author-less claim without an id _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('counts only current-SHA own comments for the id-less fallback (#9212)', async () => {
      // The ambiguity count must ignore this account's comments at OTHER
      // SHAs: a stale same-location comment of the same account inflates
      // the count to 2 and disables the fallback if the commit filter in
      // the counting loop is dropped (#9212 review).
      //
      // 日本語
      // 曖昧さのカウントは、このアカウントの「別の SHA」のコメントを無視しなければならない: カウントのループからコミットの
      // フィルタを外すと、同じアカウントの同じ位置にある古い（stale）コメントがカウントを 2 に増やし、フォールバックを
      // 無効にしてしまう（#9212 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            id: 10,
            body: '**[Critical]** current claim without an id',
          },
          {
            ...CARRIED_COMMENT,
            id: 11,
            commit_id: 'stale-sha',
            body: '**[Critical]** stale claim without an id',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].id).toBe(10);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('counts only own-account comments for the id-less fallback (#9212)', async () => {
      // Another Qwen account's comment at the same location must not
      // inflate the ambiguity count: dropping the login filter in the
      // counting loop reaches 2 and disables the fallback for a genuinely
      // unambiguous own-account original (#9212 review).
      //
      // 日本語
      // 同じ位置にある別の Qwen アカウントのコメントが曖昧さのカウントを増やしてはならない: カウントのループから
      // ログインのフィルタを外すと 2 に達し、本当に曖昧さの無い自分のアカウントの原本に対するフォールバックが無効になる
      // （#9212 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            id: 10,
            body: '**[Critical]** own claim without an id',
          },
          {
            ...CARRIED_COMMENT,
            id: 11,
            user: { login: 'qwen-other-bot' },
            body: '**[Critical]** other-account claim without an id _— model via Qwen Code /review_',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(2);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].id).toBe(10);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('matches authorship case-insensitively through gate and count (#9212)', async () => {
      // The login comparison lowercases both sides at BOTH sites — the
      // repost gate and the ambiguity-count loop. This fixture rides the
      // id-less FALLBACK, which passes through both comparisons, so
      // dropping `.toLowerCase()` at either site breaks it: the case
      // variant of the same account must still count as own-account
      // (#9212 review).
      //
      // 日本語
      // ログインの比較は「両方の」箇所 — repost ゲートと曖昧さカウントのループ — で両辺を小文字化する。
      // このフィクスチャは両方の比較を通る id なし「フォールバック」に乗るので、どちらかの箇所で `.toLowerCase()` を
      // 外すと壊れる: 同じアカウントの大文字小文字違いも、自分のアカウントとして数えられなければならない（#9212 レビュー）。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            user: { login: 'Qwen-Code-CI-Bot' },
            body: '**[Critical]** case-variant claim without an id',
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('extracts the carried id when the claim line starts past the 80-char summary slice (#9212)', async () => {
      // Extraction reads the FULL body, not the 80-char `CommentSummary.body`
      // excerpt: padding after the marker can push the id-led claim line
      // past char 80, where reading the excerpt would find no id, drop the
      // strict match, and — the body still carries an id token — the id-less
      // fallback cannot rescue it either (#9212 review).
      //
      // 日本語
      // 抽出は 80 文字の `CommentSummary.body` 抜粋ではなく「本文全体」を読む: マーカーの後の詰め物で id から始まる
      // 主張行が 80 文字目より後ろへ押し出されることがある。抜粋を読むと id が見つからず厳密一致を逃し、しかも本文には
      // まだ id トークンがあるので id なしフォールバックでも救えない（#9212 レビュー）。
      const padding = ' '.repeat(70);
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: `**[Critical]**${padding}R3-2: eq-form rescue asymmetry _— model via Qwen Code /review_`,
          },
        ],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R3-2']);
    });

    it('exempts the carried finding when a fresh id-less finding shares the location (#9212)', async () => {
      // The findings file carries ids on carried-forward findings only; the
      // fresh finding of this round omits it. The exemption must still fire
      // on the single CARRIED id, not be crowded out by the fresh entry.
      //
      // 日本語
      // findings ファイルは引き継いだ指摘にだけ id を付け、このラウンドの新規指摘は id を省く。新規エントリに
      // 押し出されることなく、単一の「引き継いだ」id に対して対象外判定が発動しなければならない。
      const result = await presubmitWithComments(
        [
          {
            ...CARRIED_COMMENT,
            body: '**[Critical]** some claim without an id',
          },
        ],
        [
          { path: 'src/parse-args.ts', line: 44, id: 'R1-2' },
          { path: 'src/parse-args.ts', line: 44 },
        ],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R1-2']);
    });

    it('matches a prior re-post as the target when it carries the id (#9212)', async () => {
      // A same-SHA re-run sees the original AND the re-post already made for
      // it; only the comment leading with the id is a strict match. The
      // duplication this can produce on further re-runs is disclosed in the
      // Known-limitation paragraph — detecting "already re-posted" needs a
      // carry-forward channel and is a follow-up.
      //
      // 日本語
      // 同じ SHA での再実行では、原本と、それに対して既に行われた再投稿の両方が見える。id で始まるコメントだけが
      // 厳密一致になる。さらに再実行を重ねた場合に起こり得る重複は「既知の制限」段落で開示されている —
      // 「既に再投稿済み」の検出には引き継ぎ用のチャネルが必要で、後続の課題である。
      const original = {
        ...CARRIED_COMMENT,
        id: 10,
        body: '**[Critical]** some claim without an id',
      };
      const priorRepost = {
        ...CARRIED_COMMENT,
        id: 11,
        body: '**[Critical]** R1-2: the same claim, re-reported _— model via Qwen Code /review_',
      };
      const result = await presubmitWithComments(
        [original, priorRepost],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R1-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(2);
      expect(result.existingComments.byBucket.repost).toBe(1);
      expect(result.existingComments.repost[0].id).toBe(11);
      expect(result.existingComments.repost[0].matchedIds).toEqual(['R1-2']);
    });

    it('counts a replied-to original toward the id-less ambiguity decision (#9212)', async () => {
      // A replied-to original is bucketed `resolved`, but it is still an
      // original at the location: leaving it out of the count handed the
      // exemption to a sibling comment belonging to a DIFFERENT finding.
      //
      // 日本語
      // 返信の付いた原本は `resolved` に分類されるが、その位置の原本であることに変わりはない: カウントから外すと、
      // 「別の」指摘に属する兄弟コメントに対象外判定を渡してしまっていた。
      const repliedOriginal = {
        ...CARRIED_COMMENT,
        id: 10,
        body: '**[Critical]** claim A without an id',
      };
      const maintainerReply = {
        id: 12,
        body: 'fixing this, thanks',
        path: 'src/parse-args.ts',
        line: 44,
        commit_id: 'abc123',
        in_reply_to_id: 10,
        user: { login: 'maintainer-dev' },
      };
      const siblingOriginal = {
        ...CARRIED_COMMENT,
        id: 11,
        body: '**[Critical]** claim B without an id',
      };
      const result = await presubmitWithComments(
        [repliedOriginal, maintainerReply, siblingOriginal],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R2-1' }],
      );
      expect(result.existingComments.byBucket.resolved).toBe(1);
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('does not match a different carried id', async () => {
      // 【補足】id が違えば（R3-2 vs R3-9）、同じ位置でも repost にはならず単なる overlap。
      const result = await presubmitWithComments(
        [CARRIED_COMMENT],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-9' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(1);
      expect(result.existingComments.byBucket.repost).toBe(0);
    });

    it('does not match an id carried at a different location', async () => {
      // 【補足】id が同じでも位置が違えば（45 行 vs 44 行）repost にも overlap にもならず noConflict。
      const result = await presubmitWithComments(
        [{ ...CARRIED_COMMENT, line: 45 }],
        [{ path: 'src/parse-args.ts', line: 44, id: 'R3-2' }],
      );
      expect(result.existingComments.byBucket.overlap).toBe(0);
      expect(result.existingComments.byBucket.repost).toBe(0);
      expect(result.existingComments.byBucket.noConflict).toBe(1);
    });
  });
});

// The PR advancing mid-review means commits exist that no agent read. An
// Approve issued past them certifies unreviewed code — dogfooded on a live PR
// whose head moved four times in one day, where the only run that noticed did
// so by accident. Drift is a fact about two SHAs; the classifier is pure.
//
// 日本語
// レビュー途中で PR が進んだということは、どのエージェントも読んでいないコミットが存在するということ。それを越えて
// Approve すると、レビューされていないコードを保証することになる — 1 日に head が 4 回動いた実際の PR でドッグフーディング
// した際、それに気付いた唯一の実行も偶然気付いただけだった。ずれ（drift）は 2 つの SHA についての事実であり、分類器は純粋関数。
// 【補足】classifyHeadDrift(レビューした SHA, 現在の head SHA, compare 結果, 指摘のアンカーファイル一覧) を直接テストする。
describe('classifyHeadDrift', () => {
  const ahead: CompareSummary = {
    status: 'ahead',
    aheadBy: 3,
    filesTouched: ['src/a.ts', 'src/b.ts'],
    filesTotal: 2,
  };

  it('reports no drift when the head has not moved', () => {
    // 【補足】head が動いていなければずれなし、アンカーのリスクなし、格下げ理由なし。
    const got = classifyHeadDrift('sha-aaa', 'sha-aaa', null, []);
    expect(got.headDrift.drifted).toBe(false);
    expect(got.headDrift.anchorsAtRisk).toBe(false);
    expect(got.downgradeReason).toBeUndefined();
  });

  it('does not claim drift when the live head could not be read', () => {
    // 【補足】現在の head が読めなかった（空文字）場合、ずれがあるとは主張しない（PR メタデータ取得失敗は別経路で扱う）。
    const got = classifyHeadDrift('sha-aaa', '', null, []);
    expect(got.headDrift.drifted).toBe(false);
  });

  it('trusts an identical/zero-ahead compare over a SHA-string mismatch', () => {
    // An abbreviated commit_sha differs as a string from the full head, but
    // the compare's own evidence says nothing is unreviewed.
    // 日本語
    // 短縮形の commit_sha は文字列としては完全な head と異なるが、compare 自身の証拠は未レビューのものが無いと言っている。
    const identical: CompareSummary = {
      status: 'identical',
      aheadBy: 0,
      filesTouched: [],
      filesTotal: 0,
    };
    const got = classifyHeadDrift('abc123', 'abc123def456', identical, []);
    expect(got.headDrift.drifted).toBe(false);
    expect(got.downgradeReason).toBeUndefined();
  });

  it('names both SHAs even when the compare detail is unavailable, and fails anchors safe', () => {
    // 【補足】compare の詳細が取れなくても、格下げ理由には両方の SHA（先頭 8 文字）を示し、アンカーは安全側（リスクあり）に倒す。
    const got = classifyHeadDrift(
      '57a9273ade45a43b9f16ae1f84cc3ba448a87429',
      '08ede5645612adca7d4193c1503d9c9e0f4387fb',
      null,
      [],
    );
    expect(got.headDrift.drifted).toBe(true);
    expect(got.headDrift.compare).toBeNull();
    expect(got.headDrift.anchorsAtRisk).toBe(true);
    expect(got.downgradeReason).toBe(
      'PR head advanced during review: reviewed 57a9273a, PR is now at 08ede564',
    );
  });

  it('carries the unreviewed-commit count and the PRE-cap file count', () => {
    // 【補足】理由文には未レビューのコミット数（aheadBy）と、上限で切る「前」の変更ファイル数（filesTotal）を入れる。
    const got = classifyHeadDrift('sha-old', 'sha-new', ahead, []);
    expect(got.downgradeReason).toContain('+3 unreviewed commit(s)');
    expect(got.downgradeReason).toContain('2 file(s)');
    expect(got.headDrift.compare).toEqual(ahead);
  });

  it('calls out a force-push as rewritten history and puts anchors at risk', () => {
    // 【補足】status が diverged（分岐）なら force-push で履歴が書き換えられたとみなし、アンカーをリスクありとする。
    const got = classifyHeadDrift(
      'sha-old',
      'sha-new',
      {
        status: 'diverged',
        aheadBy: 1,
        filesTouched: [],
        filesTotal: 0,
      },
      [],
    );
    expect(got.downgradeReason).toContain('history rewritten');
    expect(got.headDrift.anchorsAtRisk).toBe(true);
  });

  it('treats a `behind` force-push-to-earlier as drift with anchors at risk, not "+0 unreviewed"', () => {
    // The head moved BACK to an earlier commit: aheadBy 0, but the reviewed
    // SHA is off the PR's line now. Must not read as proved-same or emit the
    // self-contradictory "+0 unreviewed commit(s)".
    // 日本語
    // head が「前の」コミットに戻った: aheadBy は 0 だが、レビューした SHA はもう PR の系列上に無い。
    // 「同一と証明された」と読んだり、自己矛盾した「+0 unreviewed commit(s)」を出したりしてはならない。
    const got = classifyHeadDrift(
      'sha-ahead',
      'sha-earlier',
      { status: 'behind', aheadBy: 0, filesTouched: [], filesTotal: 0 },
      ['src/z.ts'],
    );
    expect(got.headDrift.drifted).toBe(true);
    expect(got.headDrift.anchorsAtRisk).toBe(true);
    expect(got.downgradeReason).toContain('earlier commit');
    expect(got.downgradeReason).not.toContain('unreviewed commit(s)');
  });

  it('renders an API-capped file total as a lower bound in the public reason', () => {
    // 【補足】compare API はファイル一覧を 300 件で打ち切るので、ちょうど 300 件なら「300+」と下限として表示する。
    const got = classifyHeadDrift(
      'sha-old',
      'sha-new',
      {
        status: 'ahead',
        aheadBy: 5,
        filesTouched: Array.from({ length: 300 }, (_, i) => `f${i}.ts`),
        filesTotal: 300,
      },
      null,
    );
    expect(got.downgradeReason).toContain('300+ file(s)');
  });

  it('rules anchors safe only when a complete file list provably misses every finding', () => {
    // 【補足】完全なファイル一覧が、どの指摘のファイルとも交わらないことを証明できるときだけ、アンカーは安全と判断する。
    const got = classifyHeadDrift('sha-old', 'sha-new', ahead, ['src/z.ts']);
    expect(got.headDrift.anchorsAtRisk).toBe(false);
  });

  it('rules anchors at risk when a finding path intersects the touched files', () => {
    // 【補足】指摘のファイル（src/b.ts）が変更ファイルに含まれていればアンカーはリスクあり（指摘行がずれている可能性）。
    const got = classifyHeadDrift('sha-old', 'sha-new', ahead, ['src/b.ts']);
    expect(got.headDrift.anchorsAtRisk).toBe(true);
  });

  it('fails safe when the touched-file list was truncated — a dropped path cannot intersect', () => {
    // 【補足】変更ファイル一覧が切り詰められている（1 件しか無いが総数 283）場合、落ちたパスとの交差を確認できないので安全側。
    const truncated: CompareSummary = {
      status: 'ahead',
      aheadBy: 41,
      filesTouched: ['docs/a.md'],
      filesTotal: 283,
    };
    const got = classifyHeadDrift('sha-old', 'sha-new', truncated, [
      'src/z.ts',
    ]);
    expect(got.headDrift.anchorsAtRisk).toBe(true);
    // The reason reports the REAL count, not the cap.
    // 日本語: 理由文は上限値ではなく「実際の」件数を報告する。
    expect(got.downgradeReason).toContain('283 file(s)');
  });

  it("fails safe at the compare API's own 300-file cap even when nothing was cut locally", () => {
    // 【補足】ローカルでは何も切っていなくても、compare API 自身の 300 件上限に達していれば安全側に倒す。
    const apiCapped: CompareSummary = {
      status: 'ahead',
      aheadBy: 5,
      filesTouched: Array.from({ length: 300 }, (_, i) => `f${i}.ts`),
      filesTotal: 300,
    };
    const got = classifyHeadDrift('sha-old', 'sha-new', apiCapped, ['zz.ts']);
    expect(got.headDrift.anchorsAtRisk).toBe(true);
  });

  it('fails safe when no findings list was supplied to intersect against', () => {
    // 【補足】交差判定の対象となる指摘一覧（--new-findings）が与えられていなければ安全側に倒す。
    const got = classifyHeadDrift('sha-old', 'sha-new', ahead, null);
    expect(got.headDrift.anchorsAtRisk).toBe(true);
  });
});

// The --new-findings list is a SAFETY PROOF (a disjoint intersection lets a
// review submit past head drift), so a malformed file must fail safe to
// `null` (unknown → at-risk), never to a silently-shorter set.
//
// 日本語
// --new-findings の一覧は「安全性の証明」である（交差しないことが分かればレビューは head のずれを越えて提出できる）。
// だから壊れたファイルは、黙って短くなった集合ではなく、安全側の `null`（不明 → リスクあり）にならなければならない。
// 【補足】parseFindingsFile は {path, line, start_line?, id?} 形式だけを受け付け、少しでも形が違えばファイル全体を null にする。
describe('parseFindingsFile (via mocked fs)', () => {
  // A tiny fs shim scoped to this block; the handler tests above mock the
  // module already, so reuse it by importing the mocked readFileSync.
  // 日本語
  // このブロック専用の小さな fs の代用品。上のハンドラーテストが既にモジュールをモックしているので、
  // モックされた readFileSync を import して再利用する。
  // 【補足】各ケースは [ファイルの生の中身, 期待する戻り値（null = ファイル全体を拒否）] の組。
  const cases: Array<[string, unknown]> = [
    ['not json {', null],
    ['{"path":"a.ts"}', null], // object, not array （配列ではなくオブジェクト）
    ['[{"line":5}]', null], // entry without a string path → reject WHOLE file （文字列の path が無いエントリ → ファイル全体を拒否）
    ['[{"path":"a.ts","line":5}]', [{ path: 'a.ts', line: 5 }]],
    ['[{"path":"a.ts","line":5,"startLine":3}]', null],
    ['[{"path":"a.ts","line":5,"anchor":"a"}]', null],
    ['[{"path":"a.ts","line":5,"status":"resolved"}]', null],
    ['[{"path":"a.ts","line":5,"futureMetadata":false}]', null],
    ['[{"path":"a.ts","line":5,"futureMetadata":0}]', null],
    ['[{"path":"a.ts","line":5,"futureMetadata":""}]', null],
    ['[{"path":"a.ts","line":5},{"path":"b.ts","startLine":3}]', null],
    [
      '[{"path":"a.ts","line":5,"start_line":3,"id":null,"anchor":null,"startLine":null,"status":null}]',
      [{ path: 'a.ts', line: 5, startLine: 3 }],
    ],
    [
      '[{"path":"a.ts","start_line":3,"line":5}]',
      [{ path: 'a.ts', startLine: 3, line: 5 }],
    ],
    ['[{"path":"a.ts"}]', [{ path: 'a.ts', line: 0 }]], // missing line → 0 （line が無い → 0）
    ['[{"path":"a.ts","line":null}]', [{ path: 'a.ts', line: 0 }]],
    [
      '[{"path":"a.ts","line":0,"start_line":null}]',
      [{ path: 'a.ts', line: 0 }],
    ],
    ['[{"path":"a.ts","line":"5"}]', null],
    ['[{"path":"a.ts","line":true}]', null],
    ['[{"path":"a.ts","line":-1}]', null],
    ['[{"path":"a.ts","line":1.5}]', null],
    ['[{"path":"a.ts","line":1e999}]', null],
    ['[{"path":"a.ts","line":5,"start_line":"3"}]', null],
    ['[{"path":"a.ts","line":5,"start_line":true}]', null],
    ['[{"path":"a.ts","line":5,"start_line":0}]', null],
    ['[{"path":"a.ts","line":5,"start_line":-1}]', null],
    ['[{"path":"a.ts","line":5,"start_line":1.5}]', null],
    ['[{"path":"a.ts","line":5,"start_line":1e999}]', null],
    ['[{"path":"a.ts","start_line":3}]', null],
    ['[{"path":"a.ts","line":null,"start_line":3}]', null],
    ['[{"path":"a.ts","line":0,"start_line":3}]', null],
    // Carried ledger id for the re-post exemption (#9208); a present-but-
    // non-string id rejects the WHOLE file, same fail-safe as `path`.
    // 日本語
    // 再投稿の対象外判定（#9208）のための引き継ぎ台帳 id。存在するが文字列でない id は、`path` と同じ安全側の
    // 方針でファイル全体を拒否する。
    [
      '[{"path":"a.ts","line":5,"id":"R3-2"}]',
      [{ path: 'a.ts', line: 5, id: 'R3-2' }],
    ],
    ['[{"path":"a.ts","line":5,"id":42}]', null],
    // `null` means "no id" (JSON has no undefined) — a missing optional
    // field, not a malformed file; the entry survives without an id.
    // 日本語
    // `null` は「id なし」を意味する（JSON には undefined が無い）— 省略可能なフィールドが無いだけで、壊れたファイルでは
    // ない。エントリは id 無しで残る。
    ['[{"path":"a.ts","line":5,"id":null}]', [{ path: 'a.ts', line: 5 }]],
    // Present-but-misshapen ids are rejected too: a typo'd id can never
    // match the extractor, and accepting it would silently disable the
    // re-post exemption (#9212 review).
    // 日本語
    // 存在するが形の崩れた id も拒否する: 打ち間違えた id は抽出器と決して一致せず、受け入れると再投稿の対象外判定が
    // 黙って無効になる（#9212 レビュー）。
    ['[{"path":"a.ts","line":5,"id":"r3-2"}]', null],
    ['[{"path":"a.ts","line":5,"id":"R3-2 "}]', null],
    ['[{"path":"a.ts","line":5,"id":""}]', null],
    // The SHAPE check is fully anchored: a padded or prefixed id contains a
    // valid `R\d+-\d+` substring, so dropping either anchor would accept it
    // — and an accepted `' R3-2'` can never round-trip against the
    // extractor's `'R3-2'`, silently disabling the exemption (#9212 review).
    // 日本語
    // 形のチェックは両端とも完全に固定（アンカー）されている: 前に空白や文字が付いた id も有効な `R\d+-\d+` 部分文字列を
    // 含むので、どちらかのアンカーを外すと受け入れてしまう — そして受け入れた `' R3-2'` は抽出器の `'R3-2'` と決して
    // 往復一致せず、対象外判定を黙って無効にする（#9212 レビュー）。
    ['[{"path":"a.ts","line":5,"id":" R3-2"}]', null],
    ['[{"path":"a.ts","line":5,"id":"XR3-2"}]', null],
    ['[]', []],
  ];
  it.each(cases)('rejects/normalizes %s', (raw, expected) => {
    readFileSyncMock.mockReturnValue(raw as string);
    expect(parseFindingsFile('/tmp/findings.json')).toEqual(expected);
  });

  it('returns null when the file cannot be read at all', () => {
    // 【補足】ファイル自体が読めない（ENOENT 等）場合も null（不明 → 安全側）を返す。
    readFileSyncMock.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(parseFindingsFile('/tmp/missing.json')).toBeNull();
  });
});

// The Aone branch (#9616 self-PR, then the full backing): the SAME report
// shape, computed by the SAME shared writer as the GitHub path — self-PR
// detection (the gate's whoami account vs the MR author), head drift
// (`sourceBranch` is the live head), merge-gate classification, and the
// existing-comment dedup. The empty-input cells of those slices are pinned
// here; their classification semantics ride presubmit.aone.test.ts.
//
// 日本語
// Aone 分岐（#9616 で自分の MR 判定、その後に全面対応）: GitHub 経路と「同じ」共有ライターで計算される「同じ」形の
// レポート — 自分の MR の検出（ゲートの whoami アカウントと MR 作者の比較）、head のずれ（`sourceBranch` が現在の head）、
// マージゲートの分類、既存コメントの重複排除。それらの入力が空のケースはここで固定し、分類の意味論は
// presubmit.aone.test.ts が担う。
// 【補足】Aone は Alibaba 社内の GitLab 系コードホスティング。gh の代わりに `a1` CLI を使う。
describe('presubmitCommand — Aone targets', () => {
  const aoneArgs = {
    _: [],
    $0: 'qwen',
    pr_number: '29295886',
    commit_sha: 'abc123',
    owner_repo: 'maxcompute/odps_src',
    out_path: '/tmp/presubmit-aone.json',
    host: 'gitlab.alibaba-inc.com',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    detectPlatformKindMock.mockReturnValue('aone');
    // The gate doubles as the account read (#9629 review).
    // 日本語: このゲートがアカウントの読み取りも兼ねる（#9629 レビュー）。
    ensureAoneAuthMock.mockReturnValue('wenshao');
    // The mr-view fetch returns author + live head in one call; a live head
    // equal to aoneArgs' commit_sha means "no drift" unless a test says so.
    // 日本語
    // mr-view の取得は author と現在の head を 1 回の呼び出しで返す。現在の head が aoneArgs の commit_sha と同じなら、
    // テストが別途指定しない限り「ずれなし」を意味する。
    getMrAuthorAndHeadMock.mockReturnValue({
      author: 'someone-else',
      headSha: 'abc123',
    });
  });

  // 【補足】Aone 用の引数でハンドラーを実行し、書き出されたレポート JSON を読み戻すヘルパー。
  async function runAonePresubmit() {
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await handler(aoneArgs as unknown as Parameters<typeof handler>[0]);
    const [, content] = writeFileSyncMock.mock.calls.find(
      ([path]) => path === '/tmp/presubmit-aone.json',
    ) ?? [null, null];
    // Untyped JSON read-back — the same house shape the GitHub-path tests
    // above use for their report assertions.
    // 日本語
    // 型無しの JSON 読み戻し — 上の GitHub 経路のテストがレポートのアサーションに使うのと同じ流儀。
    return JSON.parse(String(content));
  }

  it('routes at a1, not gh — no gh call, no GH_HOST routing', async () => {
    await runAonePresubmit();
    // Pin the WIRING, not just the outcome: a mutant that drops the host
    // hint (`detectPlatformKind({})`) survives a constant mock and, from a
    // non-Aone cwd, falls through to the origin probe — routing the MR at
    // gh. Step 7's canonical invocation always passes `--host`.
    //
    // 日本語
    // 結果だけでなく「配線」を固定する: ホストのヒントを落とすミュータント（`detectPlatformKind({})`）は定数を返すモックの
    // 下では生き残り、Aone 以外の cwd からは origin の調査にフォールスルーして MR を gh に回してしまう。
    // Step 7 の正規の呼び出しは常に `--host` を渡す。
    expect(detectPlatformKindMock).toHaveBeenCalledWith({
      host: 'gitlab.alibaba-inc.com',
    });
    expect(ensureAoneAuthMock).toHaveBeenCalled();
    expect(ghMock).not.toHaveBeenCalled();
    expect(ghApiAllMock).not.toHaveBeenCalled();
    expect(ghApiAllNestedMock).not.toHaveBeenCalled();
    expect(setGhHostMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('flags a self-MR (case-insensitively) and downgrades BOTH events', async () => {
    // The downgrade the issue names: reviewing your own MR must carry the
    // same verdict semantics as on GitHub — and on Aone the load-bearing
    // half is downgradeRequestChanges, which keeps a self-review from
    // posting the blocking REQUEST_CHANGES header.
    //
    // 日本語
    // issue が名指しする格下げ: 自分の MR をレビューする場合は GitHub と同じ判定の意味論を持たなければならない — そして
    // Aone で要となるのは downgradeRequestChanges の方で、セルフレビューがブロッキングの REQUEST_CHANGES ヘッダーを
    // 投稿しないようにする。
    getMrAuthorAndHeadMock.mockReturnValue({
      author: 'WenShao',
      headSha: 'abc123',
    });
    const result = await runAonePresubmit();
    expect(result.isSelfPr).toBe(true);
    expect(result.downgradeApprove).toBe(true);
    expect(result.downgradeRequestChanges).toBe(true);
    expect(result.downgradeReasons).toEqual(['self-PR']);
  });

  it('an empty MR reads all-clear through the full backing — no phantom downgrades', async () => {
    // Both slices are BACKED now (CI classification and comment dedup); an
    // MR with a found-but-empty gate list and zero comments must still be
    // the all-clear shape — the backing itself manufactures nothing.
    //
    // 日本語
    // 両方のスライス（CI 分類とコメント重複排除）が今は「実装済み」: ゲート一覧が見つかったが空でコメントも 0 件の MR は、
    // それでも「問題なし」の形でなければならない — 実装自体が何かを捏造してはならない。
    getMrAuthorAndHeadMock.mockReturnValue({
      author: 'someone-else',
      headSha: 'abc123',
    });
    const result = await runAonePresubmit();
    expect(result.isSelfPr).toBe(false);
    expect(result.ciStatus).toEqual({
      class: 'no_checks',
      failedCheckNames: [],
      skippedCheckNames: [],
      totalChecks: 0,
    });
    expect(result.existingComments).toEqual({
      total: 0,
      byBucket: { stale: 0, resolved: 0, overlap: 0, repost: 0, noConflict: 0 },
      overlap: [],
      repost: [],
      stale: [],
      resolved: [],
      noConflict: [],
    });
    expect(result.blockOnExistingComments).toBe(false);
    expect(result.findingsFileInvalid).toBe(false);
    // Nothing to downgrade: no reasons, neither flag.
    // 日本語: 格下げするものは無い: 理由も無く、どちらのフラグも立たない。
    expect(result.downgradeApprove).toBe(false);
    expect(result.downgradeRequestChanges).toBe(false);
    expect(result.downgradeReasons).toEqual([]);
  });

  it('fails soft when the MR author is absent (deleted account)', async () => {
    // Parity with the GitHub `author: null` test: isSelfPr false, the run
    // completes, and no metadata-unavailable reason fires.
    //
    // 日本語
    // GitHub の `author: null` テストと同等: isSelfPr は false、実行は完了し、メタデータ取得不可の理由も出ない。
    getMrAuthorAndHeadMock.mockReturnValue({ author: '', headSha: 'abc123' });
    const result = await runAonePresubmit();
    expect(result.isSelfPr).toBe(false);
    expect(result.headDrift).toMatchObject({ drifted: false });
    expect(result.downgradeReasons).toEqual([]);
  });

  it('keeps an empty whoami from matching an empty author ("" === "")', async () => {
    // The degenerate self-PR: an account-less whoami AND a deleted author
    // are BOTH reachable (each is pinned fail-soft in its own suite). Without
    // the `author !== ''` guard the comparison computes '' === '' → true and
    // downgrades someone else's MR as a self-review. House-pinned for the
    // GitHub path's identical guard (#9212's currentUserLogin tests).
    //
    // 日本語
    // 退化した自分の MR 判定: アカウントの無い whoami と、削除された作者の「両方」が起こり得る（それぞれ自分のスイートで
    // 安全側の失敗として固定済み）。`author !== ''` のガードが無いと比較は '' === '' → true となり、他人の MR を
    // セルフレビューとして格下げしてしまう。GitHub 経路の同一ガード（#9212 の currentUserLogin テスト）と揃えて固定する。
    ensureAoneAuthMock.mockReturnValue('');
    getMrAuthorAndHeadMock.mockReturnValue({ author: '', headSha: 'abc123' });
    const result = await runAonePresubmit();
    expect(result.isSelfPr).toBe(false);
    expect(result.downgradeApprove).toBe(false);
    expect(result.downgradeRequestChanges).toBe(false);
    expect(result.downgradeReasons).toEqual([]);
  });

  it('fails CLOSED when mr view throws — caps the Approve and names it', async () => {
    // A thrown fetch means neither self-PR nor drift could be checked; the
    // run must not proceed as if they passed (GitHub metaUnavailable parity).
    //
    // 日本語
    // 取得が例外を投げたということは、自分の MR かどうかもずれも確認できなかったということ。確認に通ったかのように
    // 進んではならない（GitHub の metaUnavailable と同等）。
    getMrAuthorAndHeadMock.mockImplementation(() => {
      throw new Error('HTTP 502: Bad Gateway');
    });
    const result = await runAonePresubmit();
    expect(result.isSelfPr).toBe(false);
    expect(result.downgradeApprove).toBe(true);
    expect((result.downgradeReasons as string[]).join(' ')).toContain(
      'metadata unavailable',
    );
    // The gate is the ONLY whoami: the fail-closed path pays no account
    // fetch after the thrown mr view — the pre-merge second spawn delayed
    // exactly this report by its own retry budget (#9629 review).
    //
    // 日本語
    // ゲートが「唯一の」whoami: 安全側に倒す経路は、mr view が例外を投げた後にアカウント取得を行わない — マージ前の
    // 2 回目の起動は、まさにこのレポートを自身の再試行予算の分だけ遅らせていた（#9629 レビュー）。
    expect(ensureAoneAuthMock).toHaveBeenCalledTimes(1);
  });

  it("fails with the gate's actionable error when whoami throws — no report", async () => {
    // The gate runs BEFORE the fetch try/catch on purpose: an a1 install or
    // login failure must fail the run with the gate's actionable error, not
    // degrade into a plausible "MR metadata unavailable" report that sends
    // the user to investigate MR access. Moving the gate inside the try/catch
    // keeps every other Aone test green, so this ordering needs its own pin.
    //
    // 日本語
    // ゲートはわざと取得処理の try/catch より「前」で実行する: a1 のインストールやログインの失敗は、ゲートの対処可能な
    // エラーで実行を失敗させるべきで、利用者を MR のアクセス権調査に向かわせるもっともらしい「MR metadata unavailable」
    // レポートに劣化させてはならない。ゲートを try/catch の内側に移しても他の Aone テストはすべて緑のままなので、
    // この順序には専用の固定が必要。
    ensureAoneAuthMock.mockImplementation(() => {
      throw new Error('a1 CLI not found on PATH — install the `a1` CLI first.');
    });
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    await expect(
      handler(aoneArgs as unknown as Parameters<typeof handler>[0]),
    ).rejects.toThrow(/a1 CLI not found/);
    expect(writeFileSyncMock).not.toHaveBeenCalled();
    expect(getMrAuthorAndHeadMock).not.toHaveBeenCalled();
  });

  it('reports head drift with null compare and fail-safe anchor risk', async () => {
    // Under AGit-Flow sourceBranch IS the head; Aone has no compare API, so
    // a drifted head is always anchors-at-risk (findingPaths cannot prove
    // otherwise without a touched-file list).
    //
    // 日本語
    // AGit-Flow では sourceBranch が head そのもの。Aone には compare API が無いので、ずれた head は常にアンカーのリスクあり
    // （変更ファイル一覧が無いと findingPaths で否定を証明できない）。
    getMrAuthorAndHeadMock.mockReturnValue({
      author: 'someone-else',
      headSha: 'def456',
    });
    const result = await runAonePresubmit();
    expect(result.headDrift).toEqual({
      reviewedSha: 'abc123',
      liveHeadSha: 'def456',
      drifted: true,
      compare: null,
      anchorsAtRisk: true,
    });
    expect(result.downgradeApprove).toBe(true);
    expect((result.downgradeReasons as string[]).join(' ')).toContain(
      'PR head advanced during review',
    );
  });

  it('refuses a malformed owner_repo as a usage error, not a metadata blip', async () => {
    // A deterministic invocation problem must fail the call — catching it
    // in the platform-fetch try/catch would emit a "metadata unavailable"
    // downgrade report for an owner/repo that was never well-formed.
    //
    // 日本語
    // 決定的な呼び出しの問題は呼び出しを失敗させなければならない — プラットフォーム取得の try/catch で捕まえると、
    // 一度も正しい形でなかった owner/repo に対して「metadata unavailable」の格下げレポートを出してしまう。
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    for (const bad of ['bogus', 'a/b/c', '../repo']) {
      await expect(
        handler({
          ...aoneArgs,
          owner_repo: bad,
        } as unknown as Parameters<typeof handler>[0]),
      ).rejects.toThrow(/expected owner\/repo/);
    }
    expect(writeFileSyncMock).not.toHaveBeenCalled();
    expect(getMrAuthorAndHeadMock).not.toHaveBeenCalled();
  });

  it('refuses a non-positive-integer pr_number before any auth or a1 call', async () => {
    // The id reaches `a1 repo mr view` as a positional — `-1` would parse
    // as a flag — and a NaN id would otherwise ride the fetch try/catch
    // into a "metadata unavailable" report for a deterministic invocation
    // problem. Sibling subcommands validate the same way (usage error).
    //
    // 日本語
    // id は `a1 repo mr view` に位置引数として渡る — `-1` はフラグとして解析されてしまう — し、NaN の id は取得の
    // try/catch に乗って、決定的な呼び出しの問題に対して「metadata unavailable」レポートを生んでしまう。
    // 兄弟サブコマンドも同じ方法（使い方エラー）で検証している。
    const handler = presubmitCommand.handler;
    if (!handler) throw new Error('presubmit handler missing');
    for (const bad of ['-1', '0', '1.5', 'abc', '1e3', '']) {
      await expect(
        handler({
          ...aoneArgs,
          pr_number: bad,
        } as unknown as Parameters<typeof handler>[0]),
      ).rejects.toThrow(/pr_number must be a positive integer/);
    }
    expect(ensureAoneAuthMock).not.toHaveBeenCalled();
    expect(getMrAuthorAndHeadMock).not.toHaveBeenCalled();
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });
});
