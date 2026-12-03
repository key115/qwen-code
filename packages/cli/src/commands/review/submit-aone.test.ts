/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Aone is a POSTING target now (Phase 3): `submit` routes an Aone-bound
// review at `submitAoneReview` (the a1 write path), never at gh. The
// routing arms the old read-only refusal tested still decide the platform
// — they now decide WHICH PLATFORM receives the write.
//
// 日本語
// Aone は今や「投稿先」である（Phase 3）: `submit` は Aone 向けのレビューを gh ではなく `submitAoneReview`
// （a1 CLI 経由の書き込み経路）へ振り分ける。かつて「読み取り専用なので拒否」をテストしていた振り分けの分岐は
// 今もプラットフォームを決めている — ただし今は「どのプラットフォームが書き込みを受け取るか」を決める。
//
// 【補足】このファイルの役割: submit.ts の runSubmit() が Aone（Alibaba 社内のコードレビュー基盤。GitLab 系の
// MR = マージリクエストを扱う）向けにレビューを投稿する経路のテスト。大きく 3 つの describe がある:
// 1. 「submit posts an authorised Aone target through a1」: 許可・振り分け・投稿結果 JSON・端末への注記・
//    部分投稿（AonePartialPostError）・ホスト判定など、Aone 投稿経路の全体。
// 2. 「the Aone anchor gate」: Aone はインラインコメントの行番号が diff 内かを検証しないため、submit 側で
//    取得済み diff と照合し、範囲外のコメントを本文へ移す（relocate）か捨てる（discard）ゲート。
// 3. 「the Aone submit receipt」: 投稿したコメント ID を受領記録（receipt）に残し、cleanup の迂回監査
//    （cleanup.ts）が「正当な投稿」と認識できるようにする部分。
// 外部との通信（gh / a1 / git）、許可判定、compose-review の判定はすべて vi.mock で差し替え、
// 実際の書き込みが絶対に起きないようにしている。

import {
  afterAll,
  afterEach,
  beforeEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】vi.hoisted() は、vi.mock() のファクトリ（import より前に巻き上げて実行される）から参照できるよう、
// モック関数をファイル先頭より前に作るための仕組み。ここで作ったモックを下の各 vi.mock で差し込み、
// テスト本体からは「何回・どんな引数で呼ばれたか」の検証や戻り値の差し替えに使う。
// - ghMock / ghWithInputMock / setGhHostMock: GitHub CLI（gh）呼び出し。Aone 経路では呼ばれてはならない。
// - getPlatformReaderMock: 環境から検出されるプラットフォーム（github / aone）。
// - gitOptMock: カレントディレクトリの origin URL 取得（cwd によるホスト判定用）。
// - authMock / floorMock: 書き込み許可の判定と、記録された重大度の下限。
// - submitAoneMock: Aone への実際の書き込み（a1 呼び出し）。
// - aoneComposeUrlMock: MR の URL を再取得する処理（呼ばれたかどうかを観測するだけ）。
// - composeMock: compose-review のイベント（APPROVE / REQUEST_CHANGES / COMMENT）と本文の決定。
// - stdoutMock / stderrMock: 標準出力（結果 JSON）と標準エラー（人向けの注記）。
const {
  ghMock,
  ghWithInputMock,
  setGhHostMock,
  getPlatformReaderMock,
  gitOptMock,
  authMock,
  floorMock,
  submitAoneMock,
  aoneComposeUrlMock,
  composeMock,
  stdoutMock,
  stderrMock,
} = vi.hoisted(() => ({
  ghMock: vi.fn(),
  ghWithInputMock: vi.fn(),
  setGhHostMock: vi.fn(),
  getPlatformReaderMock: vi.fn(),
  gitOptMock: vi.fn(),
  authMock: vi.fn(),
  floorMock: vi.fn(() => undefined),
  submitAoneMock: vi.fn(),
  // Records only (returns the reader's own degraded value, ''): the point
  // is to OBSERVE whether the link was re-queried, never to change what a
  // re-query would yield.
  // （訳）記録するだけ（読み手自身の縮退値 '' を返す）: 目的はリンクが再取得されたかを「観測」することで、
  // 再取得の結果を変えることではない。
  aoneComposeUrlMock: vi.fn(() => ''),
  composeMock: vi.fn(),
  stdoutMock: vi.fn(),
  stderrMock: vi.fn(),
}));

// 【補足】gh モジュールは本物を読み込み（importOriginal）、外部コマンドを叩く関数だけをモックに差し替える。
// currentUser は「レビュー対象 PR の作者ではない」ことにするため固定値を返す。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    gh: ghMock,
    ghWithInput: ghWithInputMock,
    setGhHost: setGhHostMock,
    currentUser: vi.fn(() => 'someone-else'),
  };
});

// Steer detection so the routing's environment arms fire regardless of cwd.
// （訳）プラットフォーム検出を操作し、cwd に関係なく振り分けの「環境による分岐」が発火するようにする。
vi.mock('./lib/platform/registry.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/registry.js')>();
  return {
    ...actual,
    getPlatformReader: getPlatformReaderMock,
  };
});

// The cwd arm of the write gate reads the origin URL through gitOpt —
// steer it so the cwd-probe cells fire regardless of the vitest cwd.
// （訳）書き込みゲートの cwd 分岐は gitOpt 経由で origin URL を読む — それを操作し、vitest の cwd に関係なく
// cwd 判定のケースが発火するようにする。
vi.mock('./lib/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/git.js')>();
  return {
    ...actual,
    gitOpt: gitOptMock,
  };
});

// The a1 write seam — mocked so no test reaches a real `a1` (a write to a
// platform is never a test fixture). importOriginal keeps the real
// AonePartialPostError class, so submit's `instanceof` check reads the
// same constructor the test throws.
// （訳）a1 による書き込みの継ぎ目（seam）— モックにして、どのテストも本物の `a1` に届かないようにする
// （プラットフォームへの書き込みは決してテストの準備物ではない）。importOriginal で本物の AonePartialPostError
// クラスを残すので、submit の `instanceof` 判定はテストが投げるのと同じコンストラクタを参照する。
vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/aone.js')>();
  return {
    ...actual,
    submitAoneReview: submitAoneMock,
    // The reader's composeUrl is NOT pure — it execs `a1 repo mr view` and
    // degrades to '' on any failure, so a re-query for the MR link would be
    // invisible to every assertion below (and, on the arm that DOES call it,
    // would reach the machine's real a1). Keep the rest of the reader real
    // and record only this one method: "was the link re-queried" becomes
    // observable without changing what a re-query would yield.
    //
    // 日本語
    // 読み手の composeUrl は純粋関数ではない — `a1 repo mr view` を実行し、失敗すると '' に縮退する。そのため
    // MR リンクの再取得は以下のどの検証からも見えず（しかも実際に呼ぶ分岐では、マシン上の本物の a1 に届いてしまう）。
    // 読み手の他の部分は本物のまま、このメソッドだけを記録用にする: 再取得の結果を変えずに
    // 「リンクが再取得されたか」を観測可能にする。
    aoneReader: {
      ...actual.aoneReader,
      composeUrl: aoneComposeUrlMock,
    },
  };
});

// Steer the authorisation gate (incl. the recordedHost it surfaces) — the
// real gate needs a session-scoped args file that does not exist under
// vitest. `recordedSeverityFloor` yields nothing by default (the state's
// floor stands); a named mock so the floor's callerHost wiring can be
// pinned (an anonymous vi.fn left it unobservable).
// （訳）許可ゲート（それが返す recordedHost も含む）を操作する — 本物のゲートはセッション単位の引数ファイルを必要とし、
// それは vitest 下には存在しない。`recordedSeverityFloor` は既定で何も返さない（状態側の下限がそのまま使われる）。
// 名前付きモックにしているのは、下限の callerHost の受け渡しを検証できるようにするため（無名の vi.fn では観測できなかった）。
vi.mock('./lib/authorization.js', () => ({
  reviewWriteAuthorization: authMock,
  recordedSeverityFloor: floorMock,
}));

// The verdict event is compose-review's business (its decision table is
// tested there, gated on harness transcripts this file does not fabricate).
// Mock it so these tests can drive submit's event-dependent branches — the
// Aone routing, the request-changes note, the approve handling — with a
// deterministic event.
// （訳）判定イベントは compose-review の担当（その判定表はそちらでテストされており、このファイルでは捏造しない
// ハーネスの記録に依存する）。モックにすることで、submit のイベント依存の分岐 — Aone への振り分け、
// request-changes の注記、approve の扱い — を決まったイベントで駆動できる。
vi.mock('./compose-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./compose-review.js')>();
  return {
    ...actual,
    composeReview: composeMock,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: stdoutMock,
  writeStderrLine: stderrMock,
  // The receipt catch writes through the SAFE helper — its contract is that
  // a review which DID post never fails there. A partial mock without it
  // turns that catch into a `TypeError` thrown out of a posted review, and
  // the suite would only notice by never reaching the branch.
  // （訳）受領記録の catch は「安全な」補助関数で書く — その約束は「投稿済みのレビューをそこで失敗させない」こと。
  // これを欠いた部分モックだと、その catch が投稿済みのレビューから `TypeError` を投げることになり、
  // テスト群はその分岐に到達しないことでしか気付けない。
  writeStderrLineSafe: stderrMock,
}));

import { runSubmit } from './submit.js';
import {
  AonePartialPostError,
  type AoneSubmitRequest,
} from './lib/platform/aone.js';

// 【補足】ESM の import は通常ファイル先頭だが、vi.mock は自動で巻き上げられるので、ここで import した
// runSubmit はすでにモック済みの依存を使う。
let tmp: string;
let savedGhHost: string | undefined;
let seq = 0;

/** A payload with one marked Critical — composes into REQUEST_CHANGES. （Critical 付きの指摘を 1 件含むペイロード。REQUEST_CHANGES になる。） */
const REVIEW = {
  commit_id: 'abc123',
  comments: [
    {
      path: 'src/foo.ts',
      line: 12,
      body: '**[Critical]** Off-by-one in the loop bound.',
    },
  ],
  state: { modelId: 'test-model' },
};

/** A zero-finding payload — composes into an APPROVE. （指摘ゼロのペイロード。APPROVE になる。） */
const CLEAN_REVIEW = {
  commit_id: 'abc123',
  comments: [],
  state: { suggestionsDiscarded: 1, modelId: 'test-model' },
};

// 【補足】writeReview: ペイロードを一時ディレクトリに連番の JSON ファイルとして書き、そのパスを返す。
// base: runSubmit に渡す引数の既定値（PR 1、Aone リポジトリ、許可済み、dry-run でない）。over で一部を上書きできる。
function writeReview(payload: unknown): string {
  const p = join(tmp, `review-${seq++}.json`);
  writeFileSync(p, JSON.stringify(payload), 'utf8');
  return p;
}

function base(over: Record<string, unknown> = {}) {
  return {
    pr: 1,
    repo: 'maxcompute/odps_src',
    review: writeReview(REVIEW),
    userAuthorized: true,
    dryRun: false,
    ...over,
  };
}

const AONE_RESULT = {
  // postedInline and inlineCommentIds DIVERGE on purpose: an
  // accepted-but-unreadable comment counts as posted but carries no id.
  // submit's success JSON must read `postedInline`, not the id list —
  // pinning the divergence pins the source.
  // （訳）postedInline と inlineCommentIds はわざと食い違わせている: 受理されたが読み返せなかったコメントは
  // 投稿済みとして数えるが ID は持たない。submit の成功 JSON は ID 配列ではなく `postedInline` を読まねばならない —
  // 食い違いを固定することで、値の出どころを固定する。
  // 【補足】AONE_RESULT は submitAoneReview（モック）が返す既定の成功結果。
  inlineCommentIds: [11],
  postedInline: 2,
  summaryCommentId: 12,
  summaryPosted: true,
  approved: false,
  // Verified stable — the ordinary success shape. The re-read-failure
  // (undefined) and moved (true) states have their own tests below.
  // （訳）安定を確認済み — 通常の成功時の形。再読込失敗（undefined）と移動した（true）状態は下に専用のテストがある。
  // 【補足】headMovedDuringPost は「投稿中に MR の head コミットが動いたか」の 3 値（true / false / undefined=不明）。
  headMovedDuringPost: false,
  webUrl: 'https://code.alibaba-inc.com/maxcompute/odps_src/codereview/1',
};

// 【補足】submit が標準出力に書く結果 JSON の形（テストで読むフィールドだけ）。postedJson() は stdoutMock に
// 渡された文字列を連結して JSON としてパースする。
interface PostedJson {
  posted?: boolean;
  reason?: string;
  wouldPost?: boolean;
  target?: string;
  event?: string;
  cappedBy?: string[];
  inlineComments?: number;
  postedCommentIds?: number[];
  summaryCommentId?: number;
  summaryPosted?: boolean;
  approved?: boolean;
  url?: string;
  anchorsRelocated?: number;
  anchorsDiscarded?: number;
}

function postedJson(): PostedJson {
  const call = stdoutMock.mock.calls.map((c) => String(c[0])).join('');
  return JSON.parse(call) as PostedJson;
}

/**
 * The refusal shape every gate in the command speaks (#9940 review): a
 * stderr line naming the offence, the `{"posted": false}` JSON on
 * stdout, exit 3.
 *
 * 日本語
 * コマンド内のすべてのゲートが使う拒否の形（#9940 のレビュー）: 違反を名指しする stderr の 1 行、
 * stdout の `{"posted": false}` JSON、終了コード 3。
 */
function expectRefusal(run: () => void, message: RegExp): void {
  run();
  expect(process.exitCode).toBe(3);
  const stderr = stderrMock.mock.calls.map((c) => String(c[0])).join('\n');
  expect(stderr).toMatch(message);
  expect(postedJson()).toEqual({
    posted: false,
    reason: 'payload-contradicts-itself',
  });
}

/**
 * The captured diff the Aone anchor gate validates against — submit reads
 * it at the fetch-pr convention path, cwd-relative, so the suite chdirs
 * into its temp dir. One hunk of `src/foo.ts` covering new-side lines
 * 9-15: the standing REVIEW payload's line 12 sits inside it; anything
 * outside is the gate's relocate/discard class.
 *
 * 日本語
 * Aone のアンカーゲートが照合に使う取得済み diff — submit はこれを fetch-pr の規約パス（cwd 相対）から読むので、
 * テスト群は一時ディレクトリへ chdir する。`src/foo.ts` の hunk 1 つで、新側の 9〜15 行目を覆う:
 * 標準の REVIEW ペイロードの 12 行目はその内側にあり、外側の行はゲートの「移動 / 破棄」対象になる。
 */
const CAPTURED_DIFF = [
  'diff --git a/src/foo.ts b/src/foo.ts',
  'index 1111111..2222222 100644',
  '--- a/src/foo.ts',
  '+++ b/src/foo.ts',
  '@@ -9,7 +9,7 @@',
  ' ctx',
  ' ctx',
  ' ctx',
  '-old',
  '+new',
  ' ctx',
  ' ctx',
  ' ctx',
  '',
].join('\n');

let savedCwd: string;
let diffPath: string;

// 【補足】ファイル全体で 1 回だけ一時ディレクトリを作り、`.qwen/tmp/qwen-review-pr-1-diff.txt` に diff を置いて
// そこへ chdir する（submit が cwd 相対で diff や受領記録を読み書きするため）。afterAll で元に戻して削除する。
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'submit-aone-'));
  mkdirSync(join(tmp, '.qwen', 'tmp'), { recursive: true });
  diffPath = join(tmp, '.qwen', 'tmp', 'qwen-review-pr-1-diff.txt');
  writeFileSync(diffPath, CAPTURED_DIFF, 'utf8');
  savedCwd = process.cwd();
  process.chdir(tmp);
});

afterAll(() => {
  process.chdir(savedCwd);
  rmSync(tmp, { recursive: true, force: true });
});

// 【補足】Aone 投稿経路の本体テスト群。runSubmit(引数, 呼び出し元, オプション) を実行し、
// (1) submitAoneMock（a1 書き込み）が正しいリクエストで呼ばれるか、(2) gh が呼ばれないか、
// (3) stdout の結果 JSON と stderr の注記が期待どおりか、(4) 拒否時の終了コード（3）と理由、を確認する。
describe('submit posts an authorised Aone target through a1', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    // Default: authorised via the fast path with a recording that names
    // the canonical Aone git host — the hostless fast path refuses (that
    // refusal has its own tests below), so the posting tests carry a
    // recorded host.
    // （訳）既定: 高速経路（fast path）で許可され、記録には正規の Aone git ホストが入っている — ホストの無い高速経路は
    // 拒否される（その拒否には下に専用テストがある）ので、投稿のテストは記録済みホストを持たせる。
    // 【補足】各テストの前に全モックをクリアし、GH_HOST 環境変数を退避・削除して、既定の戻り値を設定し直す。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'gitlab.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'aone' });
    // Default cwd probe: no origin — the cwd arm yields nothing, so the
    // routing keys off the recorded/explicit host alone.
    // （訳）既定の cwd 判定: origin なし — cwd 分岐は何も返さず、振り分けは記録済み/明示のホストだけで決まる。
    gitOptMock.mockReturnValue(null);
    submitAoneMock.mockReturnValue({ ...AONE_RESULT });
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
  });

  afterEach(() => {
    if (savedGhHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedGhHost;
    process.exitCode = undefined;
  });

  it('posts the findings via submitAoneReview, never gh', () => {
    // 【補足】基本の成功ケース。Critical 1 件のレビューが a1 経由で投稿され、リクエスト内容・結果 JSON・
    // 端末への注記（Aone にはネイティブの「変更要求」状態が無いこと、AI コメント扱いにならないこと）を確認する。
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    // The Aone path hands the state's contextUnavailable claim through
    // UNCHANGED — parity with GitHub, now that pr-context is Aone-backed
    // and a run's claim means what it says there. The REVIEW state carries
    // no claim, so nothing is forced either way. Reintroducing the old
    // force must fail this pin.
    // （訳）Aone 経路は状態の contextUnavailable（PR の文脈を読めなかった）という申告を「そのまま」渡す —
    // pr-context が Aone 対応になり、実行の申告がそこでも文字どおりの意味を持つようになったので GitHub と同等。
    // REVIEW の状態は申告を持たないので、どちらにも強制されない。以前の強制を戻すとこの検証が失敗する。
    expect(
      (composeMock.mock.calls[0][0] as Record<string, unknown>)[
        'contextUnavailable'
      ],
    ).toBeUndefined();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.prNumber).toBe(1);
    expect(req.ownerRepo).toBe('maxcompute/odps_src');
    expect(req.commitId).toBe('abc123');
    expect(req.event).toBe('REQUEST_CHANGES');
    expect(req.body).toBe('One confirmed blocker blocks the merge.');
    expect(req.comments).toEqual([
      {
        path: 'src/foo.ts',
        line: 12,
        body: expect.stringContaining('**[Critical]**'),
      },
    ]);
    expect(ghMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
    // The a1 path never touches the gh host state — deleting the
    // `if (!aoneWrite)` guard around setGhHost would leave the gh
    // routing host set to an Aone hostname for any gh call added later.
    // （訳）a1 経路は gh のホスト状態に一切触れない — setGhHost を囲む `if (!aoneWrite)` ガードを消すと、
    // 後から追加された gh 呼び出しのルーティング先が Aone のホスト名のままになってしまう。
    expect(setGhHostMock).not.toHaveBeenCalled();
    const out = postedJson();
    expect(out.posted).toBe(true);
    expect(out.event).toBe('REQUEST_CHANGES');
    // The success JSON reads `postedInline` (2), NOT the id list (1) —
    // the fixture diverges the two on purpose.
    // （訳）成功 JSON は ID 配列（1 件）ではなく `postedInline`（2）を読む — フィクスチャはわざと両者を食い違わせている。
    expect(out.inlineComments).toBe(2);
    // ...but the id list still RIDES the JSON — the audit reconciling
    // "what did this run post" against the MR needs it on the success
    // path exactly as the partial shape carries it.
    // （訳）…ただし ID 配列も JSON に載る — 「この実行が何を投稿したか」を MR と突き合わせる監査は、
    // 部分投稿の形と同じく成功経路でもそれを必要とする。
    expect(out.postedCommentIds).toEqual([11]);
    expect(out.summaryCommentId).toBe(12);
    expect(out.summaryPosted).toBe(true);
    expect(out.url).toBe(AONE_RESULT.webUrl);
    // The D6 semantic difference is named in the terminal — conditional
    // on what actually posted: this payload carries one inline Critical.
    // （訳）D6 の意味上の違い（Aone には変更要求状態が無い）を端末に明示する — 実際に投稿された内容次第で、
    // このペイロードはインラインの Critical を 1 件持つ。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('no native request-changes state'),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('1 inline Critical(s) block the merge'),
    );
    // The verified-stable success (headMovedDuringPost false) prints
    // NEITHER drift warning — a truthiness mutation of the tri-state
    // condition would print one of them for the ordinary success shape.
    // （訳）安定を確認済みの成功（headMovedDuringPost が false）では、どちらのずれ警告も出さない — 3 値の条件を
    // 真偽値判定に変えるミューテーションだと、通常の成功でもどちらかが出てしまう。
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('MOVED during posting'),
    );
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('could not re-verify the MR head'),
    );
    // The Q4 probe outcome (issue #9614) is disclosed in the same note:
    // a1 cannot mark a comment as AI, so the posted Criticals join the
    // discussion gate only — the repo's ai_comment gate never sees them.
    // One contiguous fragment from the blocking clause to the end of the
    // disclosure pins subject-to-predicate and clause-to-call — inverted
    // gate attribution, split calls, and a disclosure moved onto the
    // unconditional `Posted …` line each break it.
    //
    // 日本語
    // Q4 の調査結果（issue #9614）も同じ注記で開示する: a1 はコメントを AI コメントとして印付けできないので、
    // 投稿された Critical は汎用のディスカッションゲートにだけ参加し、リポジトリの ai_comment ゲートには見えない。
    // ブロック節から開示の末尾までを 1 つの連続した断片で検証することで、主語と述語、節と呼び出しの対応を固定する —
    // ゲートの帰属を逆にする、呼び出しを分割する、開示を無条件の `Posted …` 行に移す、のいずれでも壊れる。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining(
        "block the merge while their discussions stay unresolved. They are NOT marked as AI comments — `a1 repo mr comment create` cannot set the flag — so they join the generic discussion gate only; a repo's dedicated ai_comment merge gate does not track them",
      ),
    );
  });

  it('a fixed ruling on an Aone target is NAMED as GitHub-only — no thread read, no resolve', () => {
    // The thread lifecycle is GitHub-only: an Aone submit carrying Step 6
    // `fixed` rulings must not fire a GitHub GraphQL read at the wrong
    // platform, and must say the rulings were not applied.
    // （訳）スレッドのライフサイクル（解決済みにする等）は GitHub 専用: Step 6 の `fixed`（修正済み）判定を持つ Aone の
    // submit は、間違ったプラットフォームに GitHub GraphQL の読み取りを発射してはならず、判定が適用されなかったことを
    // 明示しなければならない。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [{ id: 'R1-2', by: 'the guard rewrite' }],
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
    const stderr = stderrMock.mock.calls.map((c) => String(c[0])).join('');
    expect(stderr).toContain('thread lifecycle is GitHub-only');
    expect(stderr).toContain('1 fixed ruling(s)');
  });

  it('a carried finding on an Aone target posts inline — no thread read on the wrong platform (#9940 review)', () => {
    // The thread-read trigger has TWO legs — carried comments as well as
    // fixed rulings. Both live inside the GitHub arm: an Aone submit
    // carrying a carried re-post must post it inline, never fire a
    // GitHub GraphQL read on a host where GitHub is not the platform.
    // （訳）スレッド読み取りの引き金は 2 本ある — 持ち越し（carried）コメントと fixed 判定。どちらも GitHub 分岐の中にある:
    // 持ち越しの再投稿を含む Aone の submit は、それをインラインで投稿し、GitHub がプラットフォームでないホストに
    // GitHub GraphQL の読み取りを発射してはならない。
    // 【補足】「R1-2: still stands at HEAD」は前回レビューの指摘 ID（R1-2）が今も残っていることを示す本文。
    const review = writeReview({
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Suggestion]** R1-2: still stands at HEAD',
        },
      ],
      state: { suggestionsDiscarded: 1, modelId: 'test-model' },
    });
    expect(() =>
      runSubmit(base({ review }), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([
      {
        path: 'src/foo.ts',
        line: 12,
        body: expect.stringContaining('R1-2: still stands at HEAD'),
      },
    ]);
    expect(ghMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an Aone submit never stamps ledger ids into the posted bodies', () => {
    // The stamp exists for the GitHub review-thread graph; the Aone
    // write path has none, so the `!aoneWrite` half of the stamp guard
    // must hold even when compose minted ids (#9940 review).
    // （訳）ID の刻印（stamp）は GitHub のレビュースレッドのグラフのために存在する。Aone の書き込み経路にはそれが無いので、
    // compose が ID を発行していても、刻印ガードの `!aoneWrite` 側は成り立たねばならない（#9940 のレビュー）。
    // 【補足】draftedIds（R1-1 等）は compose-review が採番した台帳（ledger）ID。GitHub では本文先頭に付けて
    // 次回レビューでの追跡に使うが、Aone では付けない。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
      draftedIds: ['R1-1'],
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    // The marker and claim stay adjacent — a stamp would splice its id
    // between them — and no id prefix rides the body anywhere.
    // （訳）マーカーと主張は隣り合ったまま（刻印があればその間に ID が挟まる）で、本文のどこにも ID の接頭辞は載らない。
    expect(req.comments).toEqual([
      {
        path: 'src/foo.ts',
        line: 12,
        body: expect.stringContaining(
          '**[Critical]** Off-by-one in the loop bound.',
        ),
      },
    ]);
    expect((req.comments as Array<{ body: string }>)[0].body).not.toMatch(
      /R\d+-\d+:/,
    );
    expect(ghMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('the contextUnavailable claim crosses the Aone seam unchanged, in BOTH directions', () => {
    // true stays true — a run that never read the MR keeps its cap.
    // （訳）true は true のまま — MR を読まなかった実行は上限（承認不可など）を保つ。
    // 【補足】1 回目の実行の後、vi.clearAllMocks() で記録を消し、モックの既定値を設定し直してから 2 回目を実行している。
    expect(() =>
      runSubmit(
        base({
          review: writeReview({
            ...REVIEW,
            state: { modelId: 'test-model', contextUnavailable: true },
          }),
        }),
        'unknown',
        { defaultComment: false },
      ),
    ).not.toThrow();
    expect(
      (composeMock.mock.calls[0][0] as Record<string, unknown>)[
        'contextUnavailable'
      ],
    ).toBe(true);
    vi.clearAllMocks();
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'gitlab.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'aone' });
    submitAoneMock.mockReturnValue({ ...AONE_RESULT });
    // false stays false — a run that READ the MR is no longer force-capped:
    // the wired approval is reachable on a clean verdict.
    // （訳）false は false のまま — MR を「読んだ」実行は強制的に上限をかけられない: クリーンな判定なら承認に到達できる。
    expect(() =>
      runSubmit(
        base({
          review: writeReview({
            ...REVIEW,
            state: { modelId: 'test-model', contextUnavailable: false },
          }),
        }),
        'unknown',
        { defaultComment: false },
      ),
    ).not.toThrow();
    expect(
      (composeMock.mock.calls[0][0] as Record<string, unknown>)[
        'contextUnavailable'
      ],
    ).toBe(false);
  });

  it('an UNAUTHORISED Aone run takes the normal auth-refusal path first', () => {
    // 【補足】許可が無い（`--comment` 指定なし）場合は、Aone 固有の処理より先に通常の許可拒否で止まり、
    // a1 も gh も呼ばれないことを確認する。書き込みの可否は常に最初に判定される。
    authMock.mockReturnValue({
      ok: false,
      cls: 'comment-not-requested',
      why: '`--comment` was not in the review arguments',
    });
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    const out = postedJson();
    expect(out.posted).toBe(false);
    expect(out.reason).not.toBe('aone-post-failed');
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a padded Aone --host still routes to a1 (the flag is trimmed)', () => {
    // 【補足】`--host` に前後の空白があっても trim されて Aone と判定されることを確認する
    // （検出結果はあえて github にして、明示のホストが優先されることも見ている）。
    getPlatformReaderMock.mockReturnValue({ kind: 'github' });
    expect(() =>
      runSubmit(base({ host: ' gitlab.alibaba-inc.com ' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('the AMBIENT GH_HOST never selects Aone for a write — even pointing at the canonical Aone git host', () => {
    // GH_HOST is a GitHub-ROUTING variable; the write gate never consults
    // it — the cwd probe (a github origin here) decides, not GH_HOST.
    // Slow-path shape (a same-session recording with `--comment`, no
    // host).
    // （訳）GH_HOST は GitHub のルーティング用の環境変数であり、書き込みゲートはこれを参照しない — 決めるのは
    // GH_HOST ではなく cwd 判定（ここでは github の origin）。低速経路（slow path）の形
    // （同一セッションで `--comment` 付きの記録があり、ホストは無い）。
    // 【補足】環境変数のような「周囲の状態」で取り消せない書き込み先が変わると危険なので、明示的な情報だけで決める。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue('git@github.com:acme/web.git');
    ghWithInputMock.mockReturnValue('');
    process.env['GH_HOST'] = 'gitlab.alibaba-inc.com';
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    // The gh write binds the cwd probe's host instead of restoring env
    // inheritance — otherwise it would route at the very ambient Aone
    // host the title promises can never interfere.
    // （訳）gh の書き込みは、環境変数の継承に戻すのではなく cwd 判定のホストに固定する — そうしないと、
    // テスト名が「決して干渉しない」と約束している周囲の Aone ホストへまさに振り分けてしまう。
    expect(setGhHostMock).toHaveBeenCalledWith('github.com');
  });

  it('a wildcard *.alibaba-inc.com GH_HOST (an org GHE, not Aone) never routes to a1', () => {
    // The family suffix also names GitHub Enterprise instances; an
    // irreversible write must not take the a1 path on a family
    // resemblance. Same slow-path shape as above.
    // （訳）`*.alibaba-inc.com` というファミリーの接尾辞は GitHub Enterprise のインスタンスも指す。取り消せない書き込みが、
    // ファミリーとして似ているだけで a1 経路を取ってはならない。形は上と同じ低速経路。
    // 【補足】Aone と判定するのは正規ホスト（code.alibaba-inc.com / gitlab.alibaba-inc.com）だけ。
    // 前半は GH_HOST、後半は明示の `--host` に ghe.alibaba-inc.com を与えて、どちらも gh 経路になることを確認する。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue('git@github.com:acme/web.git');
    ghWithInputMock.mockReturnValue('');
    process.env['GH_HOST'] = 'ghe.alibaba-inc.com';
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    expect(setGhHostMock).toHaveBeenCalledWith('github.com');
  });

  it('an explicit wildcard-family --host (a GHE host) routes to gh, not a1, and binds gh at that host', () => {
    // The family suffix also names GitHub Enterprise instances; an
    // explicit GHE flag is platform proof for the gh path, and the gh
    // write must then ROUTE at the flag's host, not the ambient env.
    // No recorded host: a recorded Aone host beside this flag is a
    // contradiction and refuses (the conflict test above).
    // （訳）ファミリーの接尾辞は GitHub Enterprise のインスタンスも指す。明示の GHE フラグは gh 経路のプラットフォームの証明であり、
    // gh の書き込みは周囲の環境変数ではなくフラグのホストへ「振り分け」ねばならない。記録ホストはなし: このフラグの横に
    // 記録された Aone ホストがあれば矛盾として拒否される（上の衝突テスト）。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
    });
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base({ host: 'ghe.alibaba-inc.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.alibaba-inc.com');
    // Ordering is the point of the bind: a late-binding refactor moving
    // setGhHost below the gh write leaves toHaveBeenCalledWith green
    // while gh runs with the module host unset and inherits the ambient
    // env — posting past the host this test names.
    // （訳）結び付けの肝は順序: setGhHost を gh の書き込みより後ろに移す遅延結合のリファクタリングでも
    // toHaveBeenCalledWith は通ってしまうが、そのとき gh はモジュールのホスト未設定のまま実行されて周囲の環境変数を
    // 継承し、このテストが名指しするホストを素通りして投稿する。
    // 【補足】mock.invocationCallOrder は全モック共通の呼び出し通し番号。小さいほうが先に呼ばれた。
    expect(setGhHostMock.mock.invocationCallOrder[0]).toBeLessThan(
      ghWithInputMock.mock.invocationCallOrder[0],
    );
  });

  it('a RECORDED family-but-non-canonical host binds the gh write at the recorded host', () => {
    // A recorded `--host ghe.alibaba-inc.com` is family-but-NOT-canonical,
    // so it routes at gh — and with no explicit flag the gh write must
    // bind at the RECORDED host, not wherever the ambient env points
    // (github.com's same-named repo otherwise).
    // （訳）記録された `--host ghe.alibaba-inc.com` はファミリーだが正規ではないので gh へ振り分けられる — そして
    // 明示フラグが無ければ、gh の書き込みは周囲の環境変数が指す先（さもなくば github.com の同名リポジトリ）ではなく、
    // 「記録された」ホストに結び付けられねばならない。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'ghe.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'github' });
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.alibaba-inc.com');
    expect(setGhHostMock.mock.invocationCallOrder[0]).toBeLessThan(
      ghWithInputMock.mock.invocationCallOrder[0],
    );
  });

  it('an explicit --host that CONTRADICTS the recorded host refuses — in BOTH directions', () => {
    // The explicit flag FILLS a gap in the recorded evidence (the
    // unbound refusal's remedy); it does not override the recording's
    // answer. A recorded Aone target submitted with an explicit
    // github.com would retarget the irreversible write at github.com's
    // same-named repo — the recorded host is the user's own keystrokes,
    // and the review was composed for the platform it names. Refuse,
    // exit-3, naming both hosts.
    //
    // 日本語
    // 明示フラグは記録された根拠の「穴を埋める」もの（ホスト不明による拒否への対処）であり、記録の答えを上書きするものでは
    // ない。記録上 Aone の対象を明示の github.com 付きで submit すると、取り消せない書き込みが github.com の同名リポジトリへ
    // 向け直されてしまう — 記録されたホストは利用者自身の入力であり、レビューはそのプラットフォーム向けに作られた。
    // 拒否し、終了コード 3 で両方のホストを名指しする。
    // 【補足】後半では逆向き（記録は github.com、明示は Aone）も同じく拒否されることを確認する。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'code.alibaba-inc.com',
    });
    expect(() =>
      runSubmit(base({ host: 'github.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-conflict',
    });
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('contradicts the host the recorded review'),
    );

    // The mirror direction: a recorded non-Aone host contradicts an
    // explicit canonical-Aone flag.
    // （訳）逆方向: 記録された非 Aone ホストが、明示の正規 Aone フラグと矛盾する。
    process.exitCode = undefined;
    stdoutMock.mockClear();
    stderrMock.mockClear();
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'github.com',
    });
    expect(() =>
      runSubmit(base({ host: 'gitlab.alibaba-inc.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-conflict',
    });
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an ALIASED explicit --host still passes — the Aone web/git pair is one platform', () => {
    // The conflict check compares through hostsEquivalent: the CR URL
    // records the WEB host while the skill's --host rule for Aone
    // targets carries the GIT host. That is one platform under two
    // names, not a contradiction — refusing it would kill the canonical
    // Aone post shape.
    // （訳）矛盾の判定は hostsEquivalent を通して比較する: CR の URL は Web ホスト（code.alibaba-inc.com）を記録し、
    // スキルの Aone 向け --host 規則は git ホスト（gitlab.alibaba-inc.com）を渡す。これは 2 つの名前を持つ 1 つの
    // プラットフォームであって矛盾ではない — 拒否すると正規の Aone 投稿の形が使えなくなる。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'code.alibaba-inc.com',
    });
    expect(() =>
      runSubmit(base({ host: 'gitlab.alibaba-inc.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a RECORDED Aone host routes to a1 even when the effective host is non-Aone', () => {
    // Fail-closed becomes route-correctly: a recorded codereview-URL target
    // names an Aone host; an ambient GH_HOST export (the Enterprise
    // pattern) must not steer the write past Aone to the wrong host's
    // same-named repo.
    // （訳）fail-closed（拒否）から「正しく振り分ける」へ: 記録された codereview の URL の対象は Aone ホストを名指しする。
    // 周囲の GH_HOST の export（Enterprise でよくある形）が、書き込みを Aone から別ホストの同名リポジトリへ
    // ずらしてはならない。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'code.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'github' });
    process.env['GH_HOST'] = 'ghe.example.com';
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a RECORDED non-Aone host is not vetoed by an Aone cwd probe', () => {
    // The recorded pr-url binding is the explicit signal the registry's
    // precedence documents — a github.com review run from inside an
    // Aone-origin clone must still post to GitHub. The probe is driven
    // through gitOpt (submit's real cwd seam — it no longer reads
    // getPlatformReader), so the conflict this test names is actually
    // exercised: a recorded-binding-outranks-probe regression routing
    // the github-recorded review at a1 reddens here.
    //
    // 日本語
    // 記録された pr-url の結び付きは、レジストリの優先順位が文書化している明示的なシグナル — Aone を origin とする
    // クローンの中から実行した github.com のレビューも GitHub に投稿されねばならない。判定は gitOpt
    // （submit の本当の cwd の継ぎ目。もう getPlatformReader は読まない）経由で駆動するので、このテストが名指しする
    // 衝突が実際に起きる: 「記録が判定より優先」が壊れて github 記録のレビューを a1 へ振り分ける退行はここで赤くなる。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'github.com',
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    expect(postedJson().posted).toBe(true);
    // No path forces the claim anymore — a GitHub write hands the
    // state's own context claim through RAW (the reads are backed there):
    // this fixture state carries no claim, so undefined reaches compose —
    // coercing it to false here would also coerce a malformed non-boolean
    // claim past compose-review's deliberate shape refusal.
    // （訳）もうどの経路も申告を強制しない — GitHub への書き込みは状態自身の文脈申告を「生のまま」渡す
    // （そちらでは読み取りが裏付けられている）: このフィクスチャの状態は申告を持たないので undefined が compose に届く。
    // ここで false に変換すると、不正な非真偽値の申告まで変換され、compose-review の意図的な形の拒否をすり抜けてしまう。
    expect(
      (composeMock.mock.calls[0][0] as Record<string, unknown>)[
        'contextUnavailable'
      ],
    ).toBeUndefined();
  });

  it('the FAST path with no recording at all refuses — the cwd probe must not guess the platform', () => {
    // No recording (recordedHost undefined, no recordedUnbound) is a
    // documented degraded state: writeSkillArgs never throws, recordings
    // are cwd-relative. With no `--host` the cwd probe alone would pick
    // the platform of an irreversible write — fail closed instead. The
    // probe is LIVE here (a canonical Aone origin): a null origin gives
    // the probe no opinion to override, and the override — refusal
    // preceding the probe — is exactly the property under test.
    //
    // 日本語
    // 記録が一切無い状態（recordedHost も recordedUnbound も無い）は文書化された縮退状態: writeSkillArgs は例外を投げず、
    // 記録は cwd 相対。`--host` が無ければ、取り消せない書き込みのプラットフォームを cwd 判定だけで選ぶことになる —
    // 代わりに fail-closed にする。ここでは判定が「生きている」（正規の Aone の origin）: origin が null だと判定には
    // 覆すべき意見が無く、「拒否が判定より先に来る」という性質こそがテスト対象である。
    // 【補足】高速経路（fast path）= runSubmit の userAuthorized が true（利用者が公開を明示した）場合の許可経路。
    // 低速経路（slow path）= 現在のセッションで記録されたレビュー引数に `--comment` があるかを読む経路。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-unbound',
    });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('no recorded review names this target'),
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('the SLOW path may still let the cwd probe decide (same-session recording)', () => {
    // The slow path reads the CURRENT session's own recording, so it is
    // same-session by construction — the cwd names the clone the review
    // ran in, sound evidence rather than a guess. A bare-number recording
    // with `--comment` and no host posts via the cwd-detected platform.
    // （訳）低速経路は「現在の」セッション自身の記録を読むので、構造上同一セッション — cwd はレビューを実行したクローンを
    // 指しており、推測ではなく確かな根拠になる。`--comment` 付きでホストの無い番号だけの記録は、cwd で検出した
    // プラットフォーム経由で投稿される。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an explicit --host OUTRANKS a live cwd probe pointing the other way', () => {
    // The probe must not veto the operator's platform proof: re-running
    // a publish with an explicit github.com from an Aone-origin clone
    // posts at GitHub — the documented precedence, and the remedy the
    // unbound refusal names. A mutant making the cwd arm additive
    // (probing beside the explicit flag instead of after it) routes the
    // irreversible write at a1 and leaves every prior test green.
    // （訳）判定が運用者のプラットフォームの証明を拒否権で覆してはならない: Aone を origin とするクローンから、明示の
    // github.com 付きで公開を再実行すると GitHub に投稿される — 文書化された優先順位であり、ホスト不明の拒否が示す対処でもある。
    // cwd 分岐を「追加的」（明示フラグの後ではなく横で判定）にするミュータントは、取り消せない書き込みを a1 へ振り分け、
    // しかもそれまでのテストはすべて通ってしまう。
    // 【補足】ホスト決定の優先順位: 明示の --host ＞ 記録されたホスト ＞ cwd の origin（低速経路のときだけ）。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(
        base({ userAuthorized: false, host: 'github.com' }),
        'unknown',
        {
          defaultComment: false,
        },
      ),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });

  it('the unbound refusal OUTRANKS a live canonical cwd probe', () => {
    // A recorded-but-hostless target refuses even when the probe could
    // name a platform: a mutant letting the probe lift the refusal
    // (`&& !isAoneCanonicalHost(cwdOriginHost)` on the guard) posts a
    // bare-MR target at whichever canonical-Aone clone submit happens
    // to run in — the probe names submit's cwd, not the review's.
    // （訳）記録はあるがホストの無い対象は、判定がプラットフォームを示せる場合でも拒否する: 判定で拒否を解除させる
    // ミュータント（ガードに `&& !isAoneCanonicalHost(cwdOriginHost)` を足す）は、MR 番号だけの対象を、submit が
    // たまたま実行された正規 Aone のクローンへ投稿してしまう — 判定が示すのは submit の cwd であってレビューのものではない。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedUnbound: true,
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-unbound',
    });
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a canonical-Aone ambient GH_HOST with NO other host evidence refuses — gh cannot post there', () => {
    // No origin (zip/bundle worktree, `git remote remove origin`), no
    // recorded host, no flag: the gh child would inherit the ambient
    // GH_HOST export. Pointing at a canonical Aone host that is a write
    // gh cannot perform — pre-PR this shape refused actionably, so
    // refuse actionably instead of failing opaquely after compose ran.
    // （訳）origin なし（zip/bundle のワークツリー、`git remote remove origin`）、記録ホストなし、フラグなし:
    // gh の子プロセスは周囲の GH_HOST の export を継承する。それが正規の Aone ホストを指していれば、gh には実行できない
    // 書き込みになる — この PR 以前はこの形を対処可能な形で拒否していたので、compose 実行後に分かりにくく失敗するのではなく、
    // 対処可能な形で拒否する。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue(null);
    process.env['GH_HOST'] = 'gitlab.alibaba-inc.com';
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'ambient-gh-host-aone',
    });
    expect(stderrMock).toHaveBeenCalledWith(expect.stringContaining('GH_HOST'));
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();

    // The family-wildcard twin is a GitHub Enterprise instance gh CAN
    // post to — no refusal there; the write proceeds.
    // （訳）ファミリーのワイルドカードに当たる側は gh が投稿「できる」GitHub Enterprise のインスタンス —
    // そこでは拒否せず、書き込みを進める。
    process.exitCode = undefined;
    stdoutMock.mockClear();
    ghWithInputMock.mockClear();
    process.env['GH_HOST'] = 'ghe.alibaba-inc.com';
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });

  it('a WELL-FORMED contextUnavailable: true passes through on the gh path', () => {
    // The gh path hands the state's claim through raw. A mutation
    // dropping the passthrough (forcing `aoneWrite` alone) ships green
    // against the sibling fixture that carries NO claim, and silently
    // loses the context-unavailable verdict cap on a GitHub submission
    // that legitimately earned it.
    // （訳）gh 経路は状態の申告を生のまま渡す。受け渡しを落とす（`aoneWrite` だけで強制する）ミューテーションは、申告を
    // 持たない兄弟フィクスチャでは通ってしまい、正当にそれを得た GitHub への投稿で「文脈不明による判定の上限」を
    // 黙って失う。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'github.com',
    });
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(
        base({
          review: writeReview({
            ...REVIEW,
            state: { modelId: 'test-model', contextUnavailable: true },
          }),
        }),
        'unknown',
        { defaultComment: false },
      ),
    ).not.toThrow();
    expect(
      (composeMock.mock.calls[0][0] as Record<string, unknown>)[
        'contextUnavailable'
      ],
    ).toBe(true);
  });

  it('the floor recovery binds the RECORDED Aone host, not the gh fallback', () => {
    // A flagless Aone post routed via the recorded binding must resolve
    // the operator's floor against the RECORDED host. Wiring callerHost
    // to resolveGhHost alone (github.com/ambient) would bind the floor
    // to github.com, hostsEquivalent would fail the Aone CR-URL record,
    // and the operator's recorded floor would be silently dropped — a
    // model-written lower floor composing the verdict instead.
    // （訳）記録された結び付きで振り分けられたフラグなしの Aone 投稿は、運用者の下限（floor）を「記録された」ホストに対して
    // 解決せねばならない。callerHost を resolveGhHost（github.com / 周囲の環境変数）だけに配線すると、下限は github.com に
    // 結び付けられ、hostsEquivalent が Aone の CR URL の記録と一致せず、運用者が記録した下限が黙って捨てられる —
    // 代わりにモデルが書いた低い下限で判定が作られてしまう。
    // 【補足】重大度の下限（severity floor）= 「この重大度以上の指摘だけを投稿する」といった利用者の指定。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'code.alibaba-inc.com',
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(floorMock).toHaveBeenCalledWith(
      expect.objectContaining({ callerHost: 'code.alibaba-inc.com' }),
    );
  });

  it('an EMPTY --host flag refuses distinctly — an empty flag is not an absent one', () => {
    // Agent-built commands interpolate the host (`--host "$REVIEW_HOST"`
    // with the variable unset/empty hands through ''); collapsing that
    // to "no flag" would fire the very refusal the flag was the remedy
    // for, byte-identically, and the re-runner loops. Refuse it with
    // its own shape.
    // （訳）エージェントが組み立てるコマンドはホストを変数展開する（変数が未設定・空の `--host "$REVIEW_HOST"` は '' を渡す）。
    // それを「フラグなし」に潰すと、フラグが対処だったはずの拒否がバイト単位で同じ文面で出て、再実行者がループする。
    // 独自の形で拒否する。
    // 【補足】空文字と空白 1 文字の両方をループで検証。各周回の前に終了コードと出力モックをリセットしている。
    for (const host of ['', ' ']) {
      process.exitCode = undefined;
      stdoutMock.mockClear();
      stderrMock.mockClear();
      expect(() =>
        runSubmit(base({ host }), 'unknown', { defaultComment: false }),
      ).not.toThrow();
      expect(process.exitCode).toBe(3);
      expect(postedJson()).toEqual({
        posted: false,
        reason: 'host-flag-empty',
      });
      expect(stderrMock).toHaveBeenCalledWith(expect.stringContaining('EMPTY'));
    }
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an INVALID recorded host refuses in the exit-3 shape, not a setGhHost TypeError', () => {
    // parse-args records --host VERBATIM; a recorded `https://ghe.corp`
    // used to throw setGhHost's TypeError straight out of runSubmit —
    // exit 1, stack text, no stdout JSON — instead of the refusal shape
    // Step 7 treats as a complete, correct outcome.
    // （訳）parse-args は --host を「そのまま」記録する。記録された `https://ghe.corp` は、かつて setGhHost の TypeError を
    // runSubmit からそのまま投げていた — 終了コード 1、スタックトレース、stdout の JSON なし — Step 7 が完全で正しい結果と
    // 扱う拒否の形ではなかった。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'https://ghe.corp',
    });
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({ posted: false, reason: 'invalid-host' });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('the recorded review'),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('re-record the review with a valid'),
    );
    // The recorded arm gets NO flag remedy: a valid flag contradicts
    // the invalid recorded host (hostsEquivalent cannot match a value
    // that fails HOSTNAME_RE) and an equivalent flag fails HOSTNAME_RE
    // itself — "re-run with --host" ping-pongs between the two
    // refusals, so the refusal must lead with the re-recording escape.
    // （訳）記録側の分岐にはフラグによる対処を示さない: 有効なフラグは無効な記録ホストと矛盾し（HOSTNAME_RE に通らない値とは
    // hostsEquivalent が一致できない）、同等のフラグは自分自身が HOSTNAME_RE に通らない — 「--host 付きで再実行」は
    // 2 つの拒否の間を行き来するだけなので、拒否文は「レビューを記録し直す」脱出路を先に示さねばならない。
    expect(
      stderrMock.mock.calls.map((c) => String(c[0])).join(''),
    ).not.toContain('Re-run with');
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();

    // The explicit-flag arm names the flag as the offender.
    // （訳）明示フラグ側の分岐は、フラグを違反元として名指しする。
    process.exitCode = undefined;
    stdoutMock.mockClear();
    stderrMock.mockClear();
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
    });
    expect(() =>
      runSubmit(base({ host: 'https://ghe.corp' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({ posted: false, reason: 'invalid-host' });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('`--host` flag'),
    );
    // The flag arm has NO recorded host — its remedy is the re-run with a
    // valid flag. Pin it positively: a mutant collapsing the remedy
    // ternary to the recorded arm's re-record text ships green against
    // the offender naming alone.
    // （訳）フラグ側の分岐には記録ホストが無い — 対処は有効なフラグでの再実行。肯定形で固定する: 対処の三項演算子を
    // 記録側の「記録し直す」文面に潰すミュータントは、違反元の名指しだけの検証なら通ってしまう。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('Re-run with a valid'),
    );
  });

  it('a whitespace-PADDED recorded host posts — the gate trims like setGhHost', () => {
    // parse-args records --host VERBATIM, but every read path trims —
    // padded hosts are a known-good input class (registry.ts) because
    // setGhHost trims internally before its own HOSTNAME_RE check. The
    // pre-validation must test the TRIMMED value, or a padded recorded
    // host that posted fine pre-PR refuses as invalid-host with the
    // re-record remedy — the costliest fix for stray whitespace.
    // （訳）parse-args は --host をそのまま記録するが、読み取り経路はすべて trim する — 前後に空白のあるホストは既知の正常な
    // 入力分類（registry.ts）。setGhHost は自身の HOSTNAME_RE 検査の前に内部で trim するからだ。事前検証は trim「後」の値を
    // 検査せねばならない。さもないと、この PR 以前は問題なく投稿できた空白付きの記録ホストが invalid-host として拒否され、
    // 「記録し直す」という、余計な空白に対して最も高くつく対処を求められる。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: ' ghe.alibaba-inc.com ',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'github' });
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    expect(setGhHostMock).toHaveBeenCalledTimes(1);
    expect(postedJson().posted).toBe(true);

    // All-whitespace is NOT a padded host: it trims to '' which fails
    // HOSTNAME_RE, so the structured refusal stands. Pin it so the trim
    // fix cannot go further and normalize this shape into an absent
    // host (which would restore setGhHost's raw TypeError exit-1, or
    // worse, post unbound).
    // （訳）空白だけは「空白付きのホスト」ではない: trim すると '' になって HOSTNAME_RE に通らないので、構造化された拒否が
    // 維持される。固定しておくことで、trim の修正が行き過ぎてこの形を「ホストなし」に正規化しないようにする
    // （そうなると setGhHost の生の TypeError による終了コード 1 が復活するか、もっと悪いとホスト未確定のまま投稿される）。
    process.exitCode = undefined;
    stdoutMock.mockClear();
    stderrMock.mockClear();
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: '   ',
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({ posted: false, reason: 'invalid-host' });
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });

  it('a padded RECORDED canonical Aone host still selects the a1 path', () => {
    // The platform selector reads the recorded host through the same
    // one-time trim as the gh arm: parse-args records verbatim, and a
    // padded canonical host the gh arm accepts as a known-good input
    // class must also be RECOGNISED as Aone — read untrimmed, the
    // selector misses it and routes the authorised Aone write down the
    // gh path at a host gh cannot post to.
    // （訳）プラットフォームの選択処理は、gh 分岐と同じ 1 回だけの trim を通して記録ホストを読む: parse-args はそのまま記録するので、
    // gh 分岐が既知の正常入力として受け入れる空白付きの正規ホストは、Aone としても「認識」されねばならない —
    // trim せずに読むと選択処理が見逃し、許可済みの Aone への書き込みを、gh が投稿できないホストへの gh 経路に流してしまう。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: ' code.alibaba-inc.com ',
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(setGhHostMock).not.toHaveBeenCalled();
  });

  it('a padded recorded host and its trim-equivalent --host post — one platform', () => {
    // The conflict gate compares the trimmed flag against the recorded
    // host through hostsEquivalent; the recorded side must reach that
    // comparison trimmed, or two spellings of ONE platform refuse as
    // target-platform-conflict while the same recording posts fine the
    // moment the flag is dropped.
    // （訳）衝突ゲートは trim 済みのフラグと記録ホストを hostsEquivalent で比較する。記録側も trim されてその比較に届かねばならない。
    // さもないと 1 つのプラットフォームの 2 通りの綴りが target-platform-conflict として拒否され、しかも同じ記録が
    // フラグを外した途端に問題なく投稿できてしまう。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: ' gitlab.alibaba-inc.com ',
    });
    expect(() =>
      runSubmit(base({ host: 'gitlab.alibaba-inc.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(postedJson().posted).toBe(true);
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an INVALID cwd-origin host refuses naming the origin arm', () => {
    // The third provenance arm: no flag, no recorded host — the bound
    // host is the origin of the clone the cwd probe ran on.
    // parseRemoteUrl does not validate the hostname (an underscore
    // host parses intact), so the refusal must happen here and name
    // THIS arm — a misattribution mutant passes every other cell.
    // （訳）3 つ目の出どころの分岐: フラグなし、記録ホストなし — 結び付けるホストは cwd 判定が実行されたクローンの origin。
    // parseRemoteUrl はホスト名を検証しない（アンダースコアを含むホストもそのままパースされる）ので、拒否はここで起き、
    // 「この」分岐を名指しせねばならない — 帰属を誤るミュータントは他のどのケースも通過してしまう。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
    });
    gitOptMock.mockReturnValue('git@ghe_corp.example.com:o/r.git');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({ posted: false, reason: 'invalid-host' });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining(`this clone's origin remote`),
    );
    // The same positive remedy pin as the flag arm: the origin arm has no
    // recorded host either — a ternary-collapse mutant would print the
    // re-record text here.
    // （訳）フラグ側と同じ肯定形の対処の固定: origin 側の分岐にも記録ホストは無い — 三項演算子を潰すミュータントだと
    // ここに「記録し直す」文面が出てしまう。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('Re-run with a valid'),
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a mid-batch failure discloses a head that moved during posting', () => {
    // The drift disclosure rides the partial shape too — adding a write
    // failure must not silently remove the warning the success path
    // prints for the identical drift.
    // （訳）ずれ（drift）の開示は部分投稿の形にも載る — 書き込み失敗が加わったからといって、成功経路なら同じずれに対して
    // 出す警告を黙って消してはならない。
    // 【補足】AonePartialPostError は「途中まで投稿して失敗した」ことを表す例外。コンストラクタ引数は順に
    // メッセージ、投稿済みインライン数、投稿済みコメント ID、要約投稿の有無、ambiguous（投稿できたか曖昧）、headMovedDuringPost
    // （lib/platform/aone.ts の定義順）。ここでは最後を true（投稿中に head が動いた）にしている。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError(
        'boom after 1 of 3 landed',
        1,
        [11],
        false,
        false,
        true,
      );
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('the MR head MOVED during posting'),
    );
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('could not re-verify the MR head'),
    );
  });

  it('a mid-batch failure whose head re-read VERIFIED STABLE prints neither drift warning', () => {
    // Absence pin for the false state: a truthiness mutation of the
    // disclosure condition (`!== undefined`, or `true`) prints MOVED —
    // or the re-read warning — for a partial post whose drift state is
    // verified stable, and only these absence assertions catch it.
    // （訳）false 状態に対する「出ないこと」の固定: 開示条件を真偽値判定に変えるミューテーション（`!== undefined` や `true`）は、
    // ずれ状態が安定と確認済みの部分投稿でも MOVED（あるいは再読込の警告）を出してしまい、それを捕まえられるのは
    // この「出ないこと」の検証だけ。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError(
        'boom after 1 of 3 landed',
        1,
        [11],
        false,
        false,
        false,
      );
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('MOVED during posting'),
    );
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('could not re-verify the MR head'),
    );
  });

  it('a successful post whose head re-read FAILED discloses the unknown state', () => {
    // "Could not verify" is not "verified stable": the tri-state field
    // stays undefined on a re-read failure and submit says so, instead
    // of the false all-clear a boolean fold would print.
    // （訳）「確認できなかった」は「安定を確認した」ではない: 再読込に失敗すると 3 値のフィールドは undefined のままで、
    // submit はその旨を述べる。真偽値に畳み込むと誤った「問題なし」を出してしまう。
    submitAoneMock.mockReturnValue({
      ...AONE_RESULT,
      headMovedDuringPost: undefined,
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('could not re-verify the MR head'),
    );
  });

  it('a HOSTLESS recording from the --skill-args override refuses — the submission cwd must not stand in for the record of another cwd', () => {
    // The slow path can authorise from a caller-supplied --skill-args
    // file when no session id is present — a recording that belongs to
    // ANOTHER cwd. The cwd probe names submit's clone, not the review's:
    // a bare-number recording from a github clone, published from an
    // Aone-origin cwd, must not flip the irreversible write to Aone on
    // the probe's say-so. Fail closed like the fast-path hostless shape;
    // the --host remedy lifts it.
    // （訳）低速経路は、セッション ID が無いとき呼び出し側が渡す --skill-args ファイルから許可できる — それは「別の」cwd に
    // 属する記録。cwd 判定が示すのは submit のクローンでありレビューのものではない: github のクローンで作られた番号だけの記録を
    // Aone を origin とする cwd から公開したとき、判定の言いなりで取り消せない書き込みを Aone に切り替えてはならない。
    // 高速経路のホストなしの形と同じく fail-closed にし、--host の対処で解除できる。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      viaSkillArgsOverride: true,
    });
    gitOptMock.mockReturnValue('git@gitlab.alibaba-inc.com:g/p.git');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-unbound',
    });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('--skill-args'),
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();

    // The --host remedy lifts the refusal — the explicit flag is
    // platform proof, posted via a1 here.
    // （訳）--host の対処で拒否が解除される — 明示フラグはプラットフォームの証明であり、ここでは a1 経由で投稿される。
    process.exitCode = undefined;
    stdoutMock.mockClear();
    expect(() =>
      runSubmit(
        base({ userAuthorized: false, host: 'gitlab.alibaba-inc.com' }),
        'unknown',
        { defaultComment: false },
      ),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a HOSTFUL override recording still routes at its recorded host', () => {
    // The override flag only fails closed the HOSTLESS form: a recording
    // from another cwd that names a host carries its own platform
    // evidence — the review ran where the recording says.
    // （訳）override フラグが fail-closed にするのは「ホストなし」の形だけ: 別の cwd の記録でもホストを名指ししていれば、
    // それ自体がプラットフォームの根拠を持つ — レビューは記録が示す場所で実行された。
    authMock.mockReturnValue({
      ok: true,
      why: '`--comment` was in the review arguments for #1',
      recordedHost: 'gitlab.alibaba-inc.com',
      viaSkillArgsOverride: true,
    });
    gitOptMock.mockReturnValue('git@github.com:acme/web.git');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a cwd origin on a FAMILY-WILDCARD host (an org GHE) never takes the a1 path', () => {
    // The cwd arm probes the origin through the CANONICAL predicate, not
    // the registry's family-wildcard detection: `ghe.alibaba-inc.com`
    // matches `*.alibaba-inc.com` but is a GitHub Enterprise instance,
    // and an irreversible write must not ride a family resemblance. It
    // falls through to the gh path.
    // （訳）cwd 分岐は、レジストリのファミリーワイルドカード検出ではなく「正規」の判定で origin を調べる:
    // `ghe.alibaba-inc.com` は `*.alibaba-inc.com` に一致するが GitHub Enterprise のインスタンスであり、取り消せない書き込みが
    // ファミリーの類似に乗ってはならない。gh 経路へ流れる。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
    });
    gitOptMock.mockReturnValue('git@ghe.alibaba-inc.com:ghe-org/ghe-repo.git');
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base({ userAuthorized: false }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
    // The gh write binds the SAME evidence that selected it — the cwd
    // origin. Without the bind, setGhHost(undefined) restored ambient
    // env inheritance and the write routed past the very clone that
    // chose the platform (github.com's same-named repo, or the ambient
    // GH_HOST).
    // （訳）gh の書き込みは、それを選んだのと「同じ」根拠 — cwd の origin — に結び付く。結び付けが無いと
    // setGhHost(undefined) が周囲の環境変数の継承を復活させ、プラットフォームを選んだクローンそのものを迂回して
    // 書き込んでいた（github.com の同名リポジトリ、または周囲の GH_HOST へ）。
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.alibaba-inc.com');
  });

  it('a recorded-but-hostless target still refuses — a write must not guess the platform', () => {
    // The canonical Aone invocation shape records a bare MR number; with
    // no `--host` the platform is unprovable. Both platforms are writable
    // now, which makes the guess WORSE, not better: it would land the
    // review on the wrong one's same-named repo.
    // （訳）正規の Aone の呼び出し形は MR 番号だけを記録する。`--host` が無ければプラットフォームは証明できない。今は両方の
    // プラットフォームに書き込めるので、推測は「より悪く」なる: レビューを間違った側の同名リポジトリに載せてしまう。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedUnbound: true,
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'target-platform-unbound',
    });
    expect(stderrMock).toHaveBeenCalledWith(expect.stringContaining('--host'));
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('the --host remedy the unbound refusal names actually WORKS — the re-run posts', () => {
    // The refusal tells the agent to re-run with `--host`; the re-run must
    // not meet the same refusal. An explicit flag is platform proof: an
    // Aone host routes at a1, a non-Aone host at gh.
    // （訳）拒否はエージェントに `--host` 付きで再実行せよと伝える。再実行が同じ拒否に当たってはならない。
    // 明示フラグはプラットフォームの証明: Aone ホストなら a1 へ、非 Aone ホストなら gh へ振り分ける。
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedUnbound: true,
    });
    expect(() =>
      runSubmit(base({ host: 'gitlab.alibaba-inc.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();

    submitAoneMock.mockClear();
    ghWithInputMock.mockClear();
    ghWithInputMock.mockReturnValue('');
    expect(() =>
      runSubmit(base({ host: 'github.com' }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });

  it('dry-run validates and composes but never calls a1', () => {
    // 【補足】dry-run（予行）では検証と判定の組み立てまでは行うが、a1 / gh には一切書き込まない。
    // 結果 JSON は posted=false・wouldPost=true と、本来実行するはずのコマンド（target）を示す。
    expect(() =>
      runSubmit(base({ dryRun: true }), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    expect(ghWithInputMock).not.toHaveBeenCalled();
    const out = postedJson();
    expect(out.posted).toBe(false);
    expect(out.wouldPost).toBe(true);
    expect(String(out.target)).toContain('a1 repo mr comment create');
    expect(out.event).toBe('REQUEST_CHANGES');
  });

  it('a mid-batch a1 failure exits 3, warns against a re-run, and carries the structured counts', () => {
    // A retry would double-post every comment that already landed; the
    // exit-3 shape is what Step 7 accepts as terminal. `posted: false`
    // alone would let a wrapper that retries on "not posted" double-post,
    // so the JSON carries `partial: true` (the do-not-retry signal) and
    // the landed ids (what "inspect the MR" reconciles against).
    //
    // 日本語
    // 再試行すると、すでに投稿済みのコメントがすべて二重投稿になる。終了コード 3 の形は Step 7 が終端として受け入れるもの。
    // `posted: false` だけだと「未投稿なら再試行する」ラッパーが二重投稿しかねないので、JSON には `partial: true`
    // （再試行するなという合図）と、投稿済みの ID（「MR を確認せよ」の突き合わせ対象）を載せる。
    // 【補足】Aone へのコメント投稿は 1 件ずつの API 呼び出しで、GitHub のレビュー API のような一括（全部か無しか）ではない。
    // そのため「途中まで成功」という状態が起こりうる。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError(
        'boom after 1 of 3 landed',
        1,
        [11],
        false,
      );
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'aone-post-failed',
      partial: true,
      postedInline: 1,
      postedCommentIds: [11],
      summaryPosted: false,
      ambiguous: false,
    });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('do NOT re-run submit'),
    );
    // The undefined drift state is the ordinary partial shape — the
    // re-read dies in the same outage that killed the batch — so
    // disclose the unknown anchoring instead of letting silence read
    // as "the landed pins were verified", and never print MOVED for a
    // merely unknown state.
    // （訳）ずれ状態が undefined なのは部分投稿の普通の形 — バッチを止めたのと同じ障害で再読込も失敗する —
    // なので、沈黙が「投稿済みのピン（行の固定）は確認済み」と読まれないよう、アンカーが不明であることを開示する。
    // 単に不明なだけの状態で MOVED を出してはならない。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('could not re-verify the MR head'),
    );
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('MOVED during posting'),
    );
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an AMBIGUOUS failure warns against a re-run even when the count is zero', () => {
    // The failed write may have reached the server before the transport
    // died, so the MR can carry a comment the count never saw. Counting
    // it as NOT landed would suppress the advisory and a re-run would
    // double-post it — ambiguous counts as landed.
    // （訳）失敗した書き込みは、通信が切れる前にサーバーに届いていた可能性があるので、MR には件数に現れないコメントが
    // あり得る。それを「投稿されていない」と数えると注意書きが抑止され、再実行で二重投稿される — 曖昧（ambiguous）は
    // 投稿済みとして扱う。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError(
        'first create died mid-flight',
        0,
        [],
        false,
        true,
      );
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'aone-post-failed',
      partial: true,
      postedInline: 0,
      postedCommentIds: [],
      summaryPosted: false,
      // The flag rides the stdout JSON, not only stderr: all-zero counts
      // with a silent ambiguous flag read as a clean total failure, and
      // the user hand-posting the "remainder" double-posts the comment
      // the count never saw.
      // （訳）このフラグは stderr だけでなく stdout の JSON にも載る: 件数がすべて 0 で曖昧フラグが黙っていると、きれいな
      // 全面失敗と読まれ、利用者が「残り」を手で投稿して、件数に現れなかったコメントを二重投稿してしまう。
      ambiguous: true,
    });
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('do NOT re-run submit'),
    );
  });

  it('a deliberate pre-write refusal (head drift) exits 3 as a refusal, distinct from a failure', () => {
    // 【補足】submitAoneReview が書き込み前に意図的に拒否した場合（例: MR の head がレビュー対象コミットから動いた）は、
    // 失敗（aone-post-failed）ではなく拒否（aone-post-refused）として終了コード 3 で報告する。
    // 何も投稿されていないので「再実行するな」の警告は出さない。
    submitAoneMock.mockImplementation(() => {
      throw new Error('refusing to post: the MR head moved …');
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(postedJson()).toEqual({
      posted: false,
      reason: 'aone-post-refused',
    });
    const stderr = stderrMock.mock.calls.map((c) => String(c[0])).join('');
    expect(stderr).toContain('the MR head moved');
    // The refusal speaks the same prefix as the other refusal paths — the
    // earlier "REFUSED to post the review to" broke the uniform shape.
    // （訳）この拒否も他の拒否経路と同じ接頭辞を使う — 以前の「REFUSED to post the review to」は統一された形を崩していた。
    expect(stderr).toContain('REFUSED to post to ');
    expect(stderr).not.toContain('do NOT re-run submit');
  });

  it('an UNEXPECTED pre-write error rethrows — gh parity, retryable, nothing landed', () => {
    // Auth expiry, a DNS blip in the mr view read, the 120 s deadline:
    // provably nothing landed, so folding these into the exit-3 refusal
    // shape would lose an authorised review to a recoverable blip. The
    // gh path surfaces the same shape as an ordinary command failure.
    // （訳）認証切れ、mr view の読み取り時の DNS の一時障害、120 秒の期限切れ: 何も投稿されていないことが確実なので、
    // これらを終了コード 3 の拒否の形に畳み込むと、回復可能な一時障害のせいで許可済みのレビューを失うことになる。
    // gh 経路も同じ形を通常のコマンド失敗（例外）として表に出す。
    // 【補足】`toThrow(/token expired/)` は例外メッセージが正規表現に一致することを検証する。
    submitAoneMock.mockImplementation(() => {
      throw new Error('a1 auth check failed — token expired');
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).toThrow(/token expired/);
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('an APPROVE runs the native approval and reports it', () => {
    // 【補足】判定が APPROVE のとき、Aone ネイティブの承認（`a1 repo mr approve`）が実行され、結果 JSON に
    // approved=true が載ることを確認する。指摘ゼロの CLEAN_REVIEW を使う。
    composeMock.mockReturnValue({
      event: 'APPROVE',
      body: 'No issues found. LGTM!',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
    submitAoneMock.mockReturnValue({
      ...AONE_RESULT,
      inlineCommentIds: [],
      postedInline: 0,
      approved: true,
    });
    expect(() =>
      runSubmit(base({ review: writeReview(CLEAN_REVIEW) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.event).toBe('APPROVE');
    const out = postedJson();
    expect(out.posted).toBe(true);
    expect(out.approved).toBe(true);
    // A fully-successful native approval must NOT print the
    // approve-failure WARNING (that would tell the operator to re-run an
    // approval that already succeeded).
    // （訳）完全に成功したネイティブ承認では、承認失敗の警告を出してはならない（出すと、すでに成功した承認の再実行を
    // 運用者に促してしまう）。
    const stderr = stderrMock.mock.calls.map((c) => String(c[0])).join('');
    expect(stderr).not.toContain('a1 repo mr approve');
  });

  it('an approve failure keeps the post but names the missing command', () => {
    // 【補足】コメント投稿は成功したが承認だけ失敗した場合（権限不足など）、投稿は成功扱いのまま（終了コードなし）で、
    // 利用者が手で実行すべき承認コマンドを stderr に示すことを確認する。
    composeMock.mockReturnValue({
      event: 'APPROVE',
      body: 'No issues found. LGTM!',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
    submitAoneMock.mockReturnValue({
      ...AONE_RESULT,
      inlineCommentIds: [],
      postedInline: 0,
      approved: false,
      approveError: 'permission denied',
    });
    expect(() =>
      runSubmit(base({ review: writeReview(CLEAN_REVIEW) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBeUndefined();
    expect(postedJson().posted).toBe(true);
    expect(postedJson().approved).toBe(false);
    // Pin the FULL hand-run remedy — the pr/repo interpolations included.
    // A transposed or --repo-less command fails by hand and the MR stays
    // silently unapproved. And the USER is named as the actor: Step 7
    // forbids the agent every `a1` write, and "run it by hand" without an
    // actor would hand the agent the exact call the rule exists to
    // prevent.
    // （訳）手で実行する対処の「全文」を固定する — PR 番号・リポジトリの埋め込みも含めて。順序が入れ替わったり --repo が
    // 欠けたりしたコマンドは手で実行しても失敗し、MR は黙って未承認のまま残る。また実行者として「利用者」を名指しする:
    // Step 7 はエージェントにあらゆる `a1` の書き込みを禁じており、実行者を書かずに「手で実行せよ」と言うと、
    // この規則が防ぐために存在するまさにその呼び出しをエージェントに渡すことになる。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining(
        'a1 repo mr approve 1 --repo maxcompute/odps_src',
      ),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('ask the USER to run that command'),
    );
  });

  it('a head that moved DURING posting discloses the orphaned pins', () => {
    // The drift gate is check-then-post; an amend pushed mid-batch slips
    // it. The post stands, but the success report must not claim the pins
    // held.
    // （訳）ずれのゲートは「確認してから投稿」なので、バッチの途中で push された amend はすり抜ける。投稿はそのまま有効だが、
    // 成功レポートは「ピン（行の対応）が保たれた」と主張してはならない。
    submitAoneMock.mockReturnValue({
      ...AONE_RESULT,
      headMovedDuringPost: true,
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(postedJson().posted).toBe(true);
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('MR head MOVED during posting'),
    );
  });

  it('an attribution-OFF Aone post strips the severity prefix and appends the invisible marker', () => {
    // The Aone request consumes finalComments — the attribution-off
    // rewrite. Without this case, passing raw payload.comments stays
    // green and an attribution-off operator posts visible prefixes and
    // loses the marker presubmit/pr-context key on.
    // （訳）Aone のリクエストは finalComments — 帰属表示オフ（attribution-off）の書き換え後 — を使う。このケースが無いと、
    // 生の payload.comments を渡しても通ってしまい、帰属表示オフの運用者は目に見える接頭辞を投稿し、presubmit / pr-context が
    // 目印にするマーカーを失う。
    // 【補足】attribution: false のときは `**[Critical]**` のような見える重大度表示を消し、代わりに HTML コメント
    // `<!-- qwen-review critical -->`（画面には表示されない）を付けて、後続処理が重大度を判別できるようにする。
    expect(() =>
      runSubmit(base(), 'unknown', {
        defaultComment: false,
        attribution: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toHaveLength(1);
    expect(req.comments[0].body).not.toContain('**[Critical]**');
    expect(req.comments[0].body).toContain('<!-- qwen-review critical -->');
    // The note counts off the MARKED pre-post payload, not the stripped
    // bodies pinned above (severityOf is a leading-marker classifier and
    // reads null on them): attribution-OFF still names the posted
    // Critical and the gate disclosure.
    // （訳）注記の件数は、上で固定した接頭辞除去後の本文ではなく、マーカー付きの投稿前ペイロードから数える
    // （severityOf は先頭マーカーで分類するので、除去後の本文では null になる）: 帰属表示オフでも、投稿された Critical と
    // ゲートの開示は示される。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('1 inline Critical(s) block the merge'),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('ai_comment merge gate does not track them'),
    );
  });

  it('the Aone success JSON carries NO url key when the pre-write read served no detailUrl — and pays no re-query', () => {
    // The receipt's webUrl IS the pre-write drift-gate read's detailUrl, a
    // stable MR attribute — a re-fetch through the reader could not return
    // a link that read lacked, so submit takes the receipt as-is (it would
    // only pay a blocking a1 call on the flaky state that lost the field).
    // The url-ABSENCE arm is what SKILL.md Step 7's coordinates-relay keys
    // on — emitting `"url": ""` would not satisfy "has no url".
    // （訳）受領結果の webUrl は、書き込み前のずれゲートの読み取りで得た detailUrl そのもの（MR の安定した属性）—
    // 読み手を通して取り直しても、その読み取りに無かったリンクは返ってこないので、submit は受領結果をそのまま使う
    // （取り直しは、フィールドを失った不安定な状態のときにブロッキングな a1 呼び出しのコストを払うだけ）。
    // url が「無い」分岐こそ SKILL.md Step 7 の座標中継が見るもの — `"url": ""` を出しても「url が無い」を満たさない。
    submitAoneMock.mockReturnValue({ ...AONE_RESULT, webUrl: '' });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(postedJson().posted).toBe(true);
    expect('url' in postedJson()).toBe(false);
    // The pre-write read happened inside submitAoneReview (mocked here);
    // submit itself made no further platform call for the link.
    // （訳）書き込み前の読み取りは submitAoneReview（ここではモック）の中で行われた。submit 自身はリンクのために
    // それ以上プラットフォームを呼んでいない。
    expect(submitAoneMock).toHaveBeenCalledTimes(1);
    // The "pays no re-query" half of this pin's title. The url-ABSENCE arm
    // above cannot see a re-query on its own: the reader's composeUrl
    // degrades to '' on failure, so a fallback that ran `a1 repo mr view`
    // and got nothing back leaves the receipt byte-identical while still
    // costing a blocking platform call. Scoped to the AONE reader — the
    // GitHub post path composes its own link through githubReader, which is
    // a different call site and not what this pin rules on.
    // （訳）テスト名の「再取得のコストを払わない」の半分。上の url が無い分岐だけでは再取得を見抜けない: 読み手の composeUrl は
    // 失敗すると '' に縮退するので、`a1 repo mr view` を実行して何も得られなかったフォールバックは、受領結果をバイト単位で
    // 同じに保ちつつブロッキングなプラットフォーム呼び出しのコストだけを払う。対象は AONE の読み手に限る — GitHub の
    // 投稿経路は githubReader で自前のリンクを作り、それは別の呼び出し箇所でこの検証の対象外。
    expect(aoneComposeUrlMock).not.toHaveBeenCalled();
  });

  it('relays the receipt webUrl in the stdout JSON and the Posted line', () => {
    // 【補足】受領結果の MR の URL が、stdout の JSON（url）と stderr の「Posted …」行の両方に載ることを確認する。
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(postedJson().url).toBe(AONE_RESULT.webUrl);
    const postedLine = stderrMock.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.startsWith('Posted '));
    expect(postedLine).toContain(AONE_RESULT.webUrl);
  });

  it('a REQUEST_CHANGES with zero inline Criticals says nothing mechanically blocks', () => {
    // All Criticals can be body-level (build/test gates, unmappable
    // whole-PR blockers): the RC posts with no Critical discussion
    // threads, so the Note must not claim the merge is blocked.
    // （訳）Critical はすべて本文側（ビルド/テストのゲート、行に対応付けられない PR 全体のブロッカー）ということもある:
    // その場合の REQUEST_CHANGES は Critical のディスカッションスレッドを伴わずに投稿されるので、注記はマージが
    // ブロックされていると主張してはならない。
    const suggestionOnly = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Suggestion]** Prefer a named constant here.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(suggestionOnly) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('NO inline Critical discussions'),
    );
    // The gate disclosure fires only when inline Criticals actually
    // posted — the zero-Critical shape discloses no gate at all.
    // （訳）ゲートの開示はインラインの Critical が実際に投稿されたときだけ出る — Critical ゼロの形ではゲートを一切開示しない。
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('does not track them'),
    );
  });
});

describe('the Aone anchor gate — the validation the platform does not perform', () => {
  // Aone Code posts ANY `--line` without checking it against the diff
  // (probed on a scratch CR): an old-side number silently becomes the
  // same-numbered new-side line. The gate performs the check GitHub's
  // server does — against the captured diff — and degrades the failures
  // exactly like the GitHub 422 recovery: Critical into the body,
  // Suggestion discarded, each disclosed. See
  // docs/design/2026-08-21-review-aone-removed-line-anchoring.md.
  //
  // 日本語
  // Aone Code はどんな `--line` でも diff と照合せずに投稿してしまう（使い捨ての CR で調査済み）: 旧側（削除側）の行番号は
  // 黙って同じ番号の新側の行になる。このゲートは GitHub のサーバーが行うのと同じ検査を（取得済み diff に対して）行い、
  // 失敗したものを GitHub の 422 からの回復とまったく同じように縮退させる: Critical は本文へ、Suggestion は破棄、
  // それぞれ開示する。docs/design/2026-08-21-review-aone-removed-line-anchoring.md を参照。
  //
  // 【補足】アンカー（anchor）= インラインコメントを付ける「ファイル・行」の位置。具体例（CAPTURED_DIFF は
  // src/foo.ts の新側 9〜15 行目を覆う）:
  // - 12 行目 → hunk 内なのでそのままインライン投稿。
  // - 4 行目や 9999 行目 → hunk 外。Critical なら要約本文の bodyCriticals へ移し、Suggestion なら捨てる。
  // - side: 'LEFT'（旧側）を宣言したもの → Aone は旧側を表せないので常にアンカー不可。
  // 移動・破棄した件数は compose-review の入力（bodyCriticals / suggestionsDiscarded 等）に反映され、
  // 判定（イベントと本文）は「修正後の集合」に対して作られる。

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'gitlab.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'aone' });
    gitOptMock.mockReturnValue(null);
    submitAoneMock.mockReturnValue({ ...AONE_RESULT });
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
  });

  afterEach(() => {
    if (savedGhHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedGhHost;
    process.exitCode = undefined;
  });

  it('relocates an unanchorable Critical into the body and discards an unanchorable Suggestion, with disclosure', () => {
    // The captured-diff hunk covers src/foo.ts new-side lines 9-15: line
    // 12 anchors, line 4 and line 9999 are the silent-misanchor class.
    // （訳）取得済み diff の hunk は src/foo.ts の新側 9〜15 行目を覆う: 12 行目はアンカーでき、4 行目と 9999 行目は
    // 「黙って誤った位置に付く」分類。
    const mixed = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Suggestion]** Anchors fine — stays inline.',
        },
        {
          path: 'src/foo.ts',
          line: 4,
          body: '**[Critical]** Old-side number — would misanchor.',
        },
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Beyond EOF — would misanchor.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(mixed) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    // Only the valid anchor reaches the write batch.
    // （訳）有効なアンカーだけが書き込みバッチに届く。
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([
      {
        path: 'src/foo.ts',
        line: 12,
        body: expect.stringContaining('Anchors fine'),
      },
    ]);
    // The verdict is composed over the CORRECTED set: the relocated
    // Critical rides the body channel (counted toward C there), the
    // discard counts toward S, and the inline counts reflect only what
    // posts.
    // （訳）判定は「修正後の」集合に対して作られる: 移された Critical は本文の経路に乗り（そこで C の件数に数えられる）、
    // 破棄は S（Suggestion の破棄数）に数えられ、インラインの件数は実際に投稿されるものだけを反映する。
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'Old-side number — would misanchor. — src/foo.ts:4',
    ]);
    expect(input['suggestionsDiscarded']).toBe(1);
    expect(input['criticalsInline']).toBe(0);
    expect(input['suggestionsInline']).toBe(1);
    // Every degrade is named in the terminal.
    // （訳）すべての縮退（移動・破棄）を端末に明示する。
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining(
        'Aone anchor check: 2 inline comment(s) cannot be anchored',
      ),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('relocated into the summary body: src/foo.ts:4'),
    );
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('discarded: src/foo.ts:9999'),
    );
    const out = postedJson();
    expect(out.posted).toBe(true);
    expect(out['anchorsRelocated']).toBe(1);
    expect(out['anchorsDiscarded']).toBe(1);
  });

  it('relocates a declared LEFT-side anchor even when the number sits inside a hunk', () => {
    // The platform cannot express the old side; a number that HAPPENS to
    // exist on the new side would post there silently. Declared LEFT is
    // unanchorable by construction.
    // （訳）プラットフォームは旧側を表現できない。たまたま新側にも存在する番号なら、黙ってそこに投稿されてしまう。
    // LEFT と宣言されたものは構造上アンカー不可。
    const leftSide = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          side: 'LEFT',
          body: '**[Critical]** About the deleted old-side line.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(leftSide) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([]);
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'About the deleted old-side line. — src/foo.ts:12',
    ]);
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('relocated into the summary body: src/foo.ts:12'),
    );
  });

  it('relocates a multi-line range that spills past the hunk', () => {
    // 【補足】複数行コメント（start_line〜line）は、範囲の一部でも hunk の外にはみ出したらアンカー不可として移す。
    const spilled = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 40,
          start_line: 12,
          side: 'RIGHT',
          start_side: 'RIGHT',
          body: '**[Critical]** Range crosses out of the hunk.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(spilled) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([]);
    // The entry cites the CLAIMED line (`line`, the range's end), not the
    // start — an operator chasing the blocker must land on line 40
    // (outside the hunk, visibly wrong), not on line 12, which sits
    // inside the hunk and looks fine.
    // （訳）項目は開始行ではなく「主張している」行（`line`、範囲の終端）を引用する — ブロッカーを追う運用者は 40 行目
    // （hunk の外で、明らかにおかしい）にたどり着くべきで、hunk の内側にあって問題なく見える 12 行目ではない。
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'Range crosses out of the hunk. — src/foo.ts:40',
    ]);
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('relocated into the summary body: src/foo.ts:40'),
    );
  });

  it('relocates a stacked-marker draft without leaking the second marker into the entry', () => {
    // A looping model drafts stacked markers, and every other strip
    // iterates to a fixpoint. Compose quotes the relocated entry as-is
    // behind the template marker — a carried second marker would post
    // inside the blocker line, visibly Suggestion-marked in the record.
    // （訳）ループに陥ったモデルはマーカーを重ねて書くことがあり、他の除去処理はすべて不動点（それ以上変化しない状態）まで
    // 繰り返す。compose は移動した項目をテンプレートのマーカーの後ろにそのまま引用する — 2 つ目のマーカーが残っていると、
    // ブロッカーの行の中に投稿され、記録上は目に見える形で Suggestion の印が付いてしまう。
    const stacked = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 4,
          body: '**[Critical]** **[Suggestion]** Off-by-one in the loop bound.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(stacked) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'Off-by-one in the loop bound. — src/foo.ts:4',
    ]);
  });

  it('relocates a marker-alone body leading into a fence as the placeholder — no raw delimiter in the entry', () => {
    // The claim line is the FIRST marker-stripped line — for a body whose
    // substance opens with a fence, that is the fence delimiter. Compose's
    // fence refusal is line-anchored and the entry always carries its
    // `path:line — ` prefix, so the delimiter would sail through and post
    // as junk; the placeholder replaces it.
    // （訳）主張の行は、マーカーを除去した後の「最初の」行 — 中身がコードフェンス（```）で始まる本文では、それはフェンスの区切り。
    // compose のフェンス拒否は行頭基準で、項目は常に `path:line — ` の接頭辞を持つため、区切りはすり抜けてゴミとして
    // 投稿されてしまう。そこでプレースホルダー（'finding'）に置き換える。
    const fenced = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]**\n```ts\nconst offByOne = 1;\n```\nThe claim hides behind the fence.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(fenced) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual(['finding — src/foo.ts:9999']);
  });

  it('a separator-only draft is marker-only — the renders-as-nothing refusal owns it, attribution off (#9940 review)', () => {
    // A marker whose ONLY follower is separator grammar (newline+colon)
    // carries no finding text: the post-time strip consumes the same
    // separator the readback always consumed, so the renders-as-nothing
    // projection sees nothing and the consistency gate refuses — the
    // marker-only policy the bare-marker arm below pins. The old `[ \t]`
    // colon stopped at the newline and let the separator survive as
    // false substance, relocating a claimless placeholder blocker
    // instead of the refusal the operator is owed (#9940 review).
    //
    // 日本語
    // 後に続くのが区切りの文法（改行＋コロン）「だけ」のマーカーは、指摘の文章を持たない: 投稿時の除去は読み戻しが
    // 常に消費していたのと同じ区切りを消費するので、「何も表示されない」判定は何も見ず、整合性ゲートが拒否する —
    // 下のマーカーだけの分岐が固定している「マーカーのみ」方針。以前の `[ \t]` のコロンは改行で止まり、区切りを
    // 偽の中身として残していたため、運用者が受けるべき拒否の代わりに、主張の無いプレースホルダーのブロッカーを
    // 移動していた（#9940 のレビュー）。
    const separatorOnly = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]**\n:\n',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(separatorOnly) }), 'unknown', {
          defaultComment: false,
          attribution: false,
        }),
      /renders as nothing/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('an indented marker under a marker is marker-only too — the kept code block is not substance (#9940 review, round 30)', () => {
    // The indent makes the second marker a kept code block, so the strip
    // returned it as substance and the gate passed a comment whose whole
    // posted body is a bare machine marker rendered as code.
    // （訳）インデントによって 2 つ目のマーカーは残すべきコードブロック（Markdown では行頭のタブ/4 空白がコードブロック）になり、
    // 除去処理はそれを中身として返していた。その結果ゲートは、投稿される本文全体がコードとして表示される裸の機械用マーカー
    // だけのコメントを通していた。
    const indentedMarkerOnly = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]**\n\n\t**[Suggestion]**',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(
          base({ review: writeReview(indentedMarkerOnly) }),
          'unknown',
          {
            defaultComment: false,
            attribution: false,
          },
        ),
      /renders as nothing/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('merges gate discards into an existing suggestionsDiscarded count', () => {
    // 【補足】ペイロードの状態にすでに suggestionsDiscarded: 2 がある場合、ゲートが捨てた 1 件が加算されて 3 になる
    // （上書きではなく合算）ことを確認する。
    const withPrior = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: 2 },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(withPrior) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe(3);
  });

  it('leaves an UNMARKED unanchorable comment to the consistency gate, unchanged', () => {
    // The gate disposes MARKED findings; an unmarked one is not a finding
    // it can dispose, and the downstream refusal stays the owner of that
    // shape — the gate must not swallow it into a silent discard.
    // （訳）ゲートが処理するのは「マーカー付き」の指摘。マーカーの無いものはゲートが処理できる指摘ではなく、その形の
    // 拒否は後段が担当し続ける — ゲートがそれを黙って破棄に飲み込んではならない。
    const unmarked = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: 'No severity marker at all.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(unmarked) }), 'unknown', {
          defaultComment: false,
        }),
      /neither \*\*\[Critical\]\*\* nor \*\*\[Suggestion\]\*\*/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('leaves a MALFORMED marked comment to the consistency gate, unchanged', () => {
    // A marked finding with no usable line cannot be anchored, but it is
    // also not a well-formed anchor the gate may dispose: the consistency
    // gate owns that refusal. Relocating it instead would swallow a
    // payload defect the operator was owed a loud refusal for.
    // （訳）使える行番号の無いマーカー付きの指摘はアンカーできないが、ゲートが処理してよい「整った形の」アンカーでもない:
    // その拒否は整合性ゲートが担当する。代わりに移動してしまうと、運用者がはっきりした拒否を受けるべきペイロードの欠陥を
    // 飲み込んでしまう。
    const malformed = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          body: '**[Critical]** Marked, but the line is missing.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(malformed) }), 'unknown', {
          defaultComment: false,
        }),
      /has no usable `line`/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('cites the MODEL-AUTHORED comment index in the refusal after the gate renumbers the array', () => {
    // The gate relocates comments[0] (well-formed, unanchorable), leaving
    // the malformed comments[1] at post-gate position 0. The refusal must
    // name index 1 — the re-compose loop fixes the comment the index names
    // in the model's JSON, and the renumbered index would point it at the
    // already-relocated Critical.
    // （訳）ゲートは comments[0]（整った形だがアンカー不可）を移動するので、不正な comments[1] はゲート通過後の位置 0 に来る。
    // 拒否は添字 1 を名指しせねばならない — 再作成のループはモデルの JSON 上でその添字が指すコメントを直すので、
    // 振り直した添字だと、すでに移動済みの Critical を直させてしまう。
    const renumbered = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** Well-formed but unanchorable.',
        },
        {
          path: 'src/foo.ts',
          line: null,
          body: '**[Critical]** The malformed one.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(renumbered) }), 'unknown', {
          defaultComment: false,
        }),
      /comments\[1\] has no usable `line`/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('leaves a REVERSED multi-line range to the consistency gate — a shape error, not an anchor one', () => {
    // Both numbers sit inside the hunk, but the range ends before it
    // begins: the operator is owed the shape refusal, not a silent
    // relocation of a malformed draft.
    // （訳）両方の番号は hunk 内にあるが、範囲が始まる前に終わっている（start_line 15 ＞ line 12）: 運用者が受けるべきは
    // 形の拒否であり、不正な下書きを黙って移動することではない。
    const reversed = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          start_line: 15,
          side: 'RIGHT',
          start_side: 'RIGHT',
          body: '**[Critical]** Range runs backwards.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(reversed) }), 'unknown', {
          defaultComment: false,
        }),
      /cannot end before it begins/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('stands the WHOLE gate down when bodyCriticals is garbage and a relocation needs it', () => {
    // A model-written `bodyCriticals` that is not an array is compose's
    // to refuse with a field-naming error (pinned in compose-review's own
    // suite). Spreading it for the relocation would shatter a string into
    // per-character junk entries — each counted toward C — or throw a bare
    // TypeError over a number. The stand-down leaves the payload untouched
    // so compose dies the pinned death; nothing posts either way.
    //
    // 日本語
    // モデルが書いた `bodyCriticals` が配列でないなら、それはフィールド名を挙げたエラーで compose が拒否すべきもの
    // （compose-review 自身のテストで固定済み）。移動のためにそれを展開（spread）すると、文字列は 1 文字ずつのゴミ項目に
    // 砕け（それぞれが C に数えられる）、数値なら素の TypeError を投げる。ゲート全体を停止（stand down）してペイロードを
    // 手付かずのままにし、compose に固定済みの形で失敗させる。どちらにしても何も投稿されない。
    // 【補足】ここでは compose がモックなので失敗はせず、「ゲートが何も変更していないこと」だけを検証している。
    const garbageState = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** Real blocker on a bad anchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: 'blocker' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(garbageState) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    // Untouched: the garbage field and the unanchorable comment both
    // reach compose exactly as written — no shattered merge.
    // （訳）手付かず: ゴミのフィールドもアンカー不可のコメントも、書かれたとおりに compose に届く — 砕けたマージは起きない。
    expect(input['bodyCriticals']).toBe('blocker');
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    const out = postedJson();
    expect(out['anchorsRelocated']).toBe(0);
    expect(out['anchorsDiscarded']).toBe(0);
  });

  it('stands the WHOLE gate down when bodyCriticals is an array carrying a NON-STRING', () => {
    // Array.isArray alone is not compose's acceptance: ingestEntryList
    // refuses an array carrying a non-string, and a relocation merged into
    // it would pollute compose's pinned refusal with the gate's own entry.
    // The stand-down leaves the payload untouched instead.
    // （訳）Array.isArray だけでは compose の受理条件にならない: ingestEntryList は文字列以外を含む配列を拒否し、そこへ移動項目を
    // マージすると、compose の固定済みの拒否にゲート自身の項目が混ざってしまう。代わりにゲートを停止してペイロードを手付かずに保つ。
    const garbageArray = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** Real blocker on a bad anchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: [42] },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(garbageArray) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    // Untouched: the garbage array reaches compose exactly as written —
    // no gate entry merged into it.
    // （訳）手付かず: ゴミの配列は書かれたとおりに compose に届き、ゲートの項目はマージされない。
    expect(input['bodyCriticals']).toEqual([42]);
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    const out = postedJson();
    expect(out['anchorsRelocated']).toBe(0);
    expect(out['anchorsDiscarded']).toBe(0);
  });

  it('stands the WHOLE gate down over garbage bodyCriticals even when ONLY a discard needs it', () => {
    // The stand-down keys on ANY degrade that touches the payload, not
    // only relocation: a discard-only gate would remove the comment and
    // announce the discard before compose throws over the garbage field —
    // a degrade that the refusal then unpublishes.
    // （訳）停止の条件は、移動だけでなくペイロードに触れる「あらゆる」縮退: 破棄だけのゲートでも、compose がゴミのフィールドで
    // 例外を投げる前にコメントを取り除いて破棄を告知してしまう — 後の拒否で取り消される縮退を告知することになる。
    const garbageBcDiscard = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: 'blocker' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(garbageBcDiscard) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toBe('blocker');
    // Untouched: the unanchorable Suggestion was NOT discarded.
    // （訳）手付かず: アンカー不可の Suggestion は破棄されていない。
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    expect(postedJson()['anchorsDiscarded']).toBe(0);
  });

  it('merges gate discards into an integer-but-not-SAFE suggestionsDiscarded — compose accepts it, so the gate must', () => {
    // The gate's merge and compose's counter read ONE acceptance table
    // (tryToCount): an integer past MAX_SAFE_INTEGER is not safe but IS an
    // integer compose's toCount accepts, so the gate merges into it —
    // leaving it untouched would drop the gate's discards from the posted
    // total while compose happily counts the raw number.
    // （訳）ゲートのマージと compose のカウンターは「1 つの」受理表（tryToCount）を読む: MAX_SAFE_INTEGER を超える整数は
    // 安全（safe）ではないが、compose の toCount が受け付ける整数ではあるので、ゲートはそれにマージする — 手付かずにすると、
    // compose が生の数値を問題なく数える一方で、ゲートの破棄分が投稿される合計から落ちてしまう。
    // 【補足】JavaScript の number は倍精度浮動小数点なので、2^53 を超えると整数を正確に表せない（「安全でない」）。
    const unsafeCount = Number.MAX_SAFE_INTEGER + 1;
    const unsafeState = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9998,
          body: '**[Suggestion]** Would misanchor.',
        },
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor too.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: unsafeCount },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(unsafeState) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe(unsafeCount + 2);
  });

  it('merges gate discards from zero when suggestionsDiscarded is null', () => {
    // compose's counter reads null as absent/0, so the gate merges its
    // discards from zero — leaving the null alone would silently drop
    // the count and the posted review would read as zero-finding.
    // （訳）compose のカウンターは null を「無い / 0」と読むので、ゲートは破棄分を 0 からマージする — null のままにすると
    // 件数が黙って落ち、投稿されたレビューは指摘ゼロと読まれてしまう。
    const nullCount = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: null },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(nullCount) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe(1);
    expect(postedJson()['anchorsDiscarded']).toBe(1);
  });

  it('leaves a MARKER-ONLY unanchorable Critical to the renders-as-nothing refusal', () => {
    // The draft carries no finding text at all — the consistency gate's
    // renders-as-nothing refusal owns it (its projection includes the
    // appended footer). Relocating it would post a claimless placeholder
    // blocker instead of the refusal the operator is owed.
    // （訳）下書きは指摘の文章をまったく持たない — それは整合性ゲートの「何も表示されない」拒否が担当する（その判定は
    // 付加されるフッターも含めて見る）。移動すると、運用者が受けるべき拒否の代わりに主張の無いプレースホルダーの
    // ブロッカーを投稿してしまう。
    const markerOnly = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]**',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(markerOnly) }), 'unknown', {
          defaultComment: false,
        }),
      /renders as nothing/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('a contradiction refusal cites the AUTHORED comment index past the anchor degrade (#9940 review)', () => {
    // The degrade discards comments[1] and renumbers the posting set; the
    // fixed-vs-re-post gate reads the payload as authored, so the refusal
    // names comments[2] — the entry the re-compose loop can find in the
    // model's own JSON — never the reduced position 1.
    // （訳）縮退は comments[1] を破棄して投稿集合の番号を振り直す。fixed（修正済み）対再投稿のゲートは書かれたとおりの
    // ペイロードを読むので、拒否は comments[2] — 再作成ループがモデル自身の JSON で見つけられる項目 — を名指しし、
    // 縮んだ位置 1 は決して使わない。
    // 【補足】compose が「R1-2 は修正済み」と判定したのに、同じ実行で R1-2 を「まだ残っている」と再投稿するのは
    // 自己矛盾なので拒否される。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [{ id: 'R1-2', by: 'the fix' }],
    });
    const review = writeReview({
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Critical]** Anchors fine — stays inline.',
        },
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Beyond EOF — discarded.',
        },
        {
          path: 'src/foo.ts',
          line: 13,
          body: '**[Suggestion]** R1-2: still stands at HEAD',
        },
      ],
      state: { modelId: 'test-model' },
    });
    runSubmit(base({ review }), 'unknown', { defaultComment: false });
    expect(process.exitCode).toBe(3);
    const message = stderrMock.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toMatch(/comments\[2\] re-posts R1-2/);
    expect(message).not.toMatch(/comments\[1\]/);
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('a relocated Critical re-posting a fixed id is refused at its comment index, never as a fabricated body entry (#9940 review)', () => {
    // The degrade relocates an unanchorable Critical into `bodyCriticals`
    // — an entry the authored state never had. The gate reads the
    // authored payload, so the refusal cites comments[0], the culprit the
    // model wrote, not a `state.bodyCriticals[0]` that exists only in the
    // degraded copy.
    // （訳）縮退はアンカー不可の Critical を `bodyCriticals` へ移す — 書かれた状態には無かった項目。ゲートは書かれたとおりの
    // ペイロードを読むので、拒否はモデルが書いた原因である comments[0] を引用し、縮退後のコピーにしか存在しない
    // `state.bodyCriticals[0]` は引用しない。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [{ id: 'R1-2', by: 'the fix' }],
    });
    const review = writeReview({
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 4,
          body: '**[Critical]** R1-2: still stands — old-side number.',
        },
      ],
      state: { modelId: 'test-model' },
    });
    runSubmit(base({ review }), 'unknown', { defaultComment: false });
    expect(process.exitCode).toBe(3);
    const message = stderrMock.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toMatch(/comments\[0\] re-posts R1-2/);
    expect(message).not.toContain('bodyCriticals');
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('a stacked-marker carried re-post is refused — the gate reads the whole marker run the relocate leg strips (#9940 review)', () => {
    // The relocate leg strips markers to a fixpoint, so the relocated
    // entry leads with R1-2 and the ledger carries it standing; the gate
    // stopped at ONE marker and saw no id, posting a body that re-asserts
    // R1-2 as a blocker while the same pass resolves R1-2's thread fixed.
    // （訳）移動側はマーカーを不動点まで除去するので、移動した項目は R1-2 で始まり、台帳はそれを「残存」として持つ。
    // ところがゲートはマーカーを 1 つで止めて ID を見つけられず、同じ処理で R1-2 のスレッドを修正済みとして解決しながら、
    // R1-2 をブロッカーとして再主張する本文を投稿していた。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [{ id: 'R1-2', by: 'the fix' }],
    });
    const review = writeReview({
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 4,
          body: '**[Critical]** **[Suggestion]** R1-2: still stands',
        },
      ],
      state: { modelId: 'test-model' },
    });
    runSubmit(base({ review }), 'unknown', { defaultComment: false });
    expect(process.exitCode).toBe(3);
    const message = stderrMock.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toMatch(/comments\[0\] re-posts R1-2/);
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('discloses the anomalous shape when the captured diff parses to no files', () => {
    // A corrupt capture validates nothing: every anchor fails as "file is
    // not in the diff" and the degrade names the zero-file anomaly — safe,
    // and visibly wrong, without a second refusal shape.
    // （訳）壊れた取得結果では何も検証できない: すべてのアンカーが「ファイルが diff に無い」で失敗し、縮退はファイル 0 件という
    // 異常を名指しする — 安全で、しかも目に見えておかしい。別の拒否の形を増やさずに済む。
    // 【補足】共有の diff ファイルを空にして実行し、finally で必ず元の内容に戻す（後続テストへの影響を防ぐ）。
    writeFileSync(diffPath, '', 'utf8');
    try {
      const mixed = {
        commit_id: 'abc123',
        comments: [
          {
            path: 'src/foo.ts',
            line: 12,
            body: '**[Critical]** Anchored against a diff that is gone.',
          },
        ],
        state: { modelId: 'test-model' },
      };
      expect(() =>
        runSubmit(base({ review: writeReview(mixed) }), 'unknown', {
          defaultComment: false,
        }),
      ).not.toThrow();
      const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
      expect(req.comments).toEqual([]);
      const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
      expect(input['bodyCriticals']).toEqual([
        expect.stringContaining('— src/foo.ts:12'),
      ]);
      expect(stderrMock).toHaveBeenCalledWith(
        expect.stringContaining('file is not in the diff (0 file(s) changed)'),
      );
    } finally {
      writeFileSync(diffPath, CAPTURED_DIFF, 'utf8');
    }
  });

  it('refuses the WHOLE post when the captured diff is missing — no validation, no write', () => {
    // 【補足】取得済み diff が無いとアンカーを検証できないので、投稿全体を拒否する（aone-post-refused）。
    // diff ファイルを一時的に別名へ退避（renameSync）して実行し、finally で必ず戻す。
    const aside = `${diffPath}.aside`;
    renameSync(diffPath, aside);
    try {
      expect(() =>
        runSubmit(base(), 'unknown', { defaultComment: false }),
      ).not.toThrow();
      expect(process.exitCode).toBe(3);
      expect(submitAoneMock).not.toHaveBeenCalled();
      expect(postedJson().reason).toBe('aone-post-refused');
      expect(stderrMock).toHaveBeenCalledWith(
        expect.stringContaining('validates every one against the'),
      );
      expect(stderrMock).toHaveBeenCalledWith(
        expect.stringContaining('captured diff'),
      );
    } finally {
      renameSync(aside, diffPath);
    }
  });

  it('a dry run with a MISSING capture skips the gate, discloses, and reports it would NOT post', () => {
    // The missing-capture refusal exists to vouch for an irreversible
    // write; a dry run writes nothing, so it skips the gate instead of
    // refusing — and reports honestly that the real post would refuse.
    // （訳）取得結果が無い場合の拒否は、取り消せない書き込みを保証するために存在する。dry run は何も書き込まないので、
    // 拒否する代わりにゲートを飛ばす — そして本番の投稿なら拒否されることを正直に報告する（wouldPost: false）。
    const aside = `${diffPath}.aside`;
    renameSync(diffPath, aside);
    try {
      expect(() =>
        runSubmit(base({ dryRun: true }), 'unknown', {
          defaultComment: false,
        }),
      ).not.toThrow();
      expect(submitAoneMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      const out = postedJson();
      expect(out.wouldPost).toBe(false);
      expect(out.reason).toBe('aone-diff-missing');
      // The gate never ran: no counts...
      // （訳）ゲートは実行されていない: 件数は無い…
      expect(out['anchorsRelocated']).toBeUndefined();
      expect(out['anchorsDiscarded']).toBeUndefined();
      // ...and the preview still composes the authored payload.
      // （訳）…そしてプレビューは書かれたとおりのペイロードで判定を組み立てる。
      expect(composeMock).toHaveBeenCalledTimes(1);
      expect(stderrMock).toHaveBeenCalledWith(
        expect.stringContaining('Aone anchor check: SKIPPED'),
      );
    } finally {
      renameSync(aside, diffPath);
    }
  });

  it('is silent and posts unchanged when every anchor validates', () => {
    // 【補足】すべてのアンカーが有効なら、ゲートは何も言わず（注記なし）、移動・破棄の件数は 0 で投稿される。
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    const out = postedJson();
    expect(out.posted).toBe(true);
    expect(out['anchorsRelocated']).toBe(0);
    expect(out['anchorsDiscarded']).toBe(0);
  });

  it('a dry run runs the gate too and reports its counts', () => {
    // 【補足】diff がある場合、dry run でもゲートは実行され、本番と同じ件数・同じ判定入力になることを確認する。
    const mixed = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Suggestion]** Valid anchor.',
        },
        {
          path: 'src/foo.ts',
          line: 4,
          body: '**[Critical]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(mixed), dryRun: true }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    expect(submitAoneMock).not.toHaveBeenCalled();
    const out = postedJson();
    expect(out.wouldPost).toBe(true);
    expect(out['anchorsRelocated']).toBe(1);
    expect(out['anchorsDiscarded']).toBe(0);
    // The preview must compose from the gate-CORRECTED payload, exactly
    // what the real post composes — skipping the payload rewrite under
    // dry-run keeps the counters intact (assigned before the rewrite)
    // while diverging the preview verdict from the real post: the one
    // thing --dry-run exists to prevent.
    // （訳）プレビューは、本番の投稿とまったく同じく、ゲートで「修正後」のペイロードから組み立てねばならない — dry-run で
    // ペイロードの書き換えを飛ばすと、件数は（書き換えの前に代入されるので）正しいままでも、プレビューの判定が本番の投稿と
    // 食い違う: それこそ --dry-run が防ぐために存在するもの。
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual(['Would misanchor. — src/foo.ts:4']);
    expect(input['criticalsInline']).toBe(0);
    expect(input['suggestionsInline']).toBe(1);
  });

  it('refuses a truthy NON-STRING path loudly at the consistency gate — never the write seam', () => {
    // A number (or object) `path` is not postable. The gate leaves it to the
    // consistency gate as a shape problem, and that gate must refuse it by
    // TYPE: `!c.path` alone lets a truthy 42 through to a platform that
    // validates nothing, where execFileSync would stringify it into --file.
    // （訳）数値（やオブジェクト）の `path` は投稿できない。ゲートはそれを形の問題として整合性ゲートに任せ、そのゲートは
    // 「型」で拒否せねばならない: `!c.path` だけだと真値の 42 が通り、何も検証しないプラットフォームに届いて、
    // execFileSync がそれを文字列化して --file に渡してしまう。
    const garbagePath = {
      commit_id: 'abc123',
      comments: [{ path: 42, line: 12, body: '**[Critical]** Garbage path.' }],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(garbagePath) }), 'unknown', {
          defaultComment: false,
        }),
      /has no `path`/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('leaves an open-fence body to the fence refusal even when unanchorable (attribution off)', () => {
    // The gate must not silently dispose a shape the consistency gate loudly
    // refuses. An attribution-off body that leaves a code fence open used to
    // be relocated/discarded when its anchor was out-of-hunk, while the same
    // body with a valid anchor got the loud fence refusal — one shape defect,
    // two outcomes keyed on anchor position. Both now refuse loudly.
    // （訳）整合性ゲートがはっきり拒否する形を、このゲートが黙って処理してはならない。コードフェンスを開いたままにする
    // 帰属表示オフの本文は、かつてアンカーが hunk 外だと移動/破棄され、同じ本文でもアンカーが有効なら明確なフェンス拒否を
    // 受けていた — 1 つの形の欠陥に、アンカーの位置次第で 2 つの結果。今はどちらも明確に拒否する。
    const fence = {
      commit_id: 'abc123',
      comments: [
        { path: 'src/foo.ts', line: 9999, body: '**[Critical]** ``` leaked' },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(fence) }), 'unknown', {
          defaultComment: false,
          attribution: false,
        }),
      /leaves a code fence open/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('leaves a start_line-without-side comment to the whole-post refusal even when unanchorable', () => {
    // A multi-line comment missing side/start_side is a GitHub-422 shape the
    // consistency gate refuses; the gate must not instead dispose it just
    // because its anchor is out-of-hunk. Same shape, same loud refusal,
    // regardless of anchor position.
    // （訳）side/start_side を欠いた複数行コメントは、整合性ゲートが拒否する GitHub の 422 の形。アンカーが hunk 外だからと
    // いって、このゲートが代わりに処理してはならない。アンカーの位置に関係なく、同じ形には同じ明確な拒否。
    const noSide = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          start_line: 9998,
          body: '**[Critical]** Multi-line but no side fields.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(noSide) }), 'unknown', {
          defaultComment: false,
        }),
      /sets `start_line` without/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('merges gate discards into an ARRAY suggestionsDiscarded (the list form older revisions write)', () => {
    // compose-review counts an array suggestionsDiscarded by length; the gate
    // must add its discards to that length, not replace or drop it. Mutating
    // `sd.length + anchorsDiscarded` to `sd.length` would silently lose the
    // gate's discards from the posted total.
    // （訳）compose-review は配列の suggestionsDiscarded を長さで数える。ゲートは破棄分をその長さに足さねばならず、置き換えたり
    // 落としたりしてはならない。`sd.length + anchorsDiscarded` を `sd.length` に変えるミューテーションは、投稿される合計から
    // ゲートの破棄分を黙って失わせる。
    const arrayList = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: ['x', 'y'] },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(arrayList) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe(3);
  });

  it('stands the WHOLE gate down over a GARBAGE suggestionsDiscarded — compose owns the refusal', () => {
    // A shape compose's counter refuses is not a count the gate may merge
    // into — and stripping the comment ahead of compose's refusal would
    // announce a degrade that the refusal then unpublishes, over a payload
    // compose never saw unchanged. The stand-down leaves the WHOLE payload
    // untouched: the comment, the garbage field, and no disclosure.
    // （訳）compose のカウンターが拒否する形は、ゲートがマージしてよい件数ではない — そして compose の拒否より先にコメントを
    // 取り除くと、後の拒否で取り消される縮退を告知することになり、しかも compose は変更前のペイロードを見ないことになる。
    // 停止によってペイロード「全体」を手付かずに保つ: コメントも、ゴミのフィールドもそのままで、開示もしない。
    const garbageCount = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: 'two' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(garbageCount) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe('two');
    // Untouched: the unanchorable Suggestion was NOT discarded.
    // （訳）手付かず: アンカー不可の Suggestion は破棄されていない。
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    expect(postedJson()['anchorsDiscarded']).toBe(0);
  });

  it('merges a relocated Critical into an EXISTING bodyCriticals array, keeping order', () => {
    // The realistic double-degrade path: resolve-anchors already moved an
    // unanchorable Critical into bodyCriticals upstream, then the gate
    // relocates another. Both entries must survive — dropping the prior one
    // would silently lose an already-relocated blocker from the summary body.
    // （訳）現実的な二重縮退の経路: 上流の resolve-anchors がすでにアンカー不可の Critical を bodyCriticals へ移し、その後
    // ゲートがもう 1 つ移す。両方の項目が残らねばならない — 先のものを落とすと、移動済みのブロッカーが要約本文から黙って消える。
    const withExisting = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: ['prior blocker'] },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(withExisting) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'prior blocker',
      'Would misanchor. — src/foo.ts:9999',
    ]);
  });

  it('a separator-only draft is marker-only under attribution ON too — refused, never a footer-placeholder relocation (#9940 review)', () => {
    // The attribution-on arm of the separator-only refusal: the draft's
    // only follower past the marker is the newline+colon separator, and
    // a body the renders-as-nothing projection reduces to nothing is
    // the consistency gate's refusal — landing BEFORE the anchor gate's
    // relocation could fall back to the placeholder and post the
    // appended footer's first line as the claim (#9940 review).
    // （訳）区切りだけの拒否の「帰属表示オン」側: 下書きでマーカーの後に続くのは改行＋コロンの区切りだけで、「何も表示されない」
    // 判定で無に帰する本文は整合性ゲートが拒否する — それがアンカーゲートの移動より「前に」来なければならない。さもないと
    // 移動がプレースホルダーに縮退し、付加されたフッターの 1 行目を主張として投稿しかねない（#9940 のレビュー）。
    const separatorOnly = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]**\n:\n',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(separatorOnly) }), 'unknown', {
          defaultComment: false,
        }),
      /renders as nothing/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('relocates a range whose START sits outside every hunk and END inside', () => {
    // The spill shape only `startLine` can catch: dropping the mapping of
    // `start_line` into the anchor check posts this inline with no
    // degrade or disclosure — the end line alone validates.
    // （訳）`startLine` でしか捕まえられないはみ出しの形: アンカー検査への `start_line` の受け渡しを落とすと、これは縮退も開示も
    // なくインラインで投稿される — 終端の行だけで検証が通ってしまうから。
    const startOut = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          start_line: 4,
          side: 'RIGHT',
          start_side: 'RIGHT',
          body: '**[Critical]** Start outside, end inside.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(startOut) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([]);
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'Start outside, end inside. — src/foo.ts:12',
    ]);
  });

  it('merges gate discards from zero when suggestionsDiscarded is 0 — the >= 0 boundary', () => {
    // Mutating `>= 0` to `> 0` falls through into the stand-down arm:
    // the posted body then names zero discarded suggestions while the
    // terminal and the JSON both say one — the permanent record
    // contradicts the disclosure.
    // （訳）`>= 0` を `> 0` に変えるミューテーションは停止の分岐に落ちる: すると投稿される本文は破棄した Suggestion を 0 件と
    // 示し、端末と JSON はどちらも 1 件と言う — 永続的な記録が開示と矛盾する。（境界値テスト）
    const zeroCount = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', suggestionsDiscarded: 0 },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(zeroCount) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['suggestionsDiscarded']).toBe(1);
  });

  it('refuses an EMPTY path loudly at the consistency gate — never a gate disposal', () => {
    // Guards the `|| c.path === ''` arm of the shape check: without it,
    // an empty path is not a shape problem, so the gate rules it
    // unanchorable (file '' is not in the diff) and relocates the
    // Critical as a pathless body entry — replacing the loud refusal the
    // pre-PR `!c.path` check already performed.
    // （訳）形の検査の `|| c.path === ''` 分岐を守る: これが無いと空のパスは形の問題にならず、ゲートはアンカー不可
    // （ファイル '' は diff に無い）と判定して、Critical をパスの無い本文項目として移してしまう — この PR 以前の
    // `!c.path` の検査がすでに行っていた明確な拒否を置き換えてしまう。
    const emptyPath = {
      commit_id: 'abc123',
      comments: [
        { path: '', line: 12, body: '**[Critical]** Pathless finding.' },
      ],
      state: { modelId: 'test-model' },
    };
    expectRefusal(
      () =>
        runSubmit(base({ review: writeReview(emptyPath) }), 'unknown', {
          defaultComment: false,
        }),
      /has no `path`/,
    );
    expect(submitAoneMock).not.toHaveBeenCalled();
  });

  it('relocates a declared LEFT start_side even without a start_line', () => {
    // Guards the mapping of `start_side` into the anchor check: dropped,
    // a comment with no start_line passes the shape checks and validates
    // on its line alone — the gate KEEPS an old-side finding and the
    // platform posts it at a new-side line, the silent-wrong-line class
    // this PR exists to prevent.
    // （訳）アンカー検査への `start_side` の受け渡しを守る: 落とすと、start_line の無いコメントは形の検査を通り、その行だけで
    // 検証される — ゲートは旧側の指摘を「残し」、プラットフォームはそれを新側の行に投稿する。この PR が防ぐために存在する
    // 「黙って違う行に付く」分類。
    const leftStartSide = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          start_side: 'LEFT',
          body: '**[Critical]** About the old side.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(leftStartSide) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toEqual([]);
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'About the old side. — src/foo.ts:12',
    ]);
  });
  it('relocates a newline or fence-bearing path through the PATH PLACEHOLDER — the entry stays one postable line', () => {
    // The shape gate admits ANY non-empty string path, and the one-line
    // body channel cannot carry either hostile shape: a newline collapses
    // into a garbled attribution, a line-leading fence delimiter trips
    // compose's fence refusal AFTER the relocation is disclosed — and the
    // entry regenerates from the same path on every retry, so the
    // re-compose loop cannot escape. Both fall to the placeholder, the
    // same fallback the claim half uses.
    //
    // 日本語
    // 形のゲートは空でない任意の文字列のパスを受け入れるが、1 行の本文経路はどちらの悪意ある形も運べない: 改行は崩れた
    // 帰属表示になり、行頭のフェンス区切りは移動が開示された「後で」compose のフェンス拒否を引き起こす — しかも項目は
    // 再試行のたびに同じパスから再生成されるので、再作成ループから抜け出せない。どちらもプレースホルダー（`(no path)`）に
    // 落とす。主張の側が使うのと同じフォールバック。
    const hostilePaths = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/a.ts\n```',
          line: 9999,
          body: '**[Critical]** Newline path cannot ride the one-line channel.',
        },
        {
          path: '```ts',
          line: 9998,
          body: '**[Critical]** Fence-leading path cannot ride the one-line channel.',
        },
        {
          // The `\r` half of the guard: compose's ingestion normalizes a
          // bare `\r` to a line break, so a CR-bearing path splits the
          // entry into two lines — the same hostile shape as `\n`, and a
          // guard narrowed to `\n` alone ships green without this witness.
          // （訳）ガードの `\r` 側: compose の取り込みは単独の `\r` を改行に正規化するので、CR を含むパスは項目を 2 行に
          // 分けてしまう — `\n` と同じ悪意ある形で、この証拠が無いと `\n` だけに絞ったガードでもテストが通ってしまう。
          path: 'src/a.ts\r```',
          line: 9997,
          body: '**[Critical]** CR path cannot ride the one-line channel.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(hostilePaths) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      'Newline path cannot ride the one-line channel. — (no path):9999',
      'Fence-leading path cannot ride the one-line channel. — (no path):9998',
      'CR path cannot ride the one-line channel. — (no path):9997',
    ]);
  });

  it('a lone CR ends the claim line — the fence on the next rendered line never enters the one-line channel', () => {
    // A bare `\r` is a line break to every reader now (the line model,
    // both readback legs, compose's ingestion), so the claim is the first
    // RENDERED line and the fence that follows the CR is body, not claim:
    // the built entry is the clean claim, and nothing is degraded. (The
    // `\n`-only claim split used to carry `\r\`\`\`ts` into the entry, where
    // compose's fence refusal fired and the gate fell back to the inert
    // constant — the fallback stays as the authority of last resort for a
    // shape this builder never anticipated, but no enumerated shape
    // reaches it now: the claim is one rendered line, and a fence-leading
    // claim or path is caught above; #9940 review, audit.)
    //
    // 日本語
    // 単独の `\r` は今やすべての読み手（行モデル、両方の読み戻し経路、compose の取り込み）にとって改行なので、主張は最初の
    // 「表示上の」行であり、CR の後に続くフェンスは主張ではなく本文: 組み立てられる項目はきれいな主張になり、何も縮退しない。
    // （かつての `\n` だけでの主張の分割は `\r\`\`\`ts` を項目に持ち込み、compose のフェンス拒否が発火してゲートは無害な定数に
    // 縮退していた — そのフォールバックは、この組み立て処理が想定しなかった形に対する最後の砦として残るが、列挙済みの形は
    // もうそこに届かない: 主張は表示上の 1 行で、フェンスで始まる主張やパスは上で捕まえる。#9940 のレビュー、監査。）
    const crFenceClaim = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** leaked text\r```ts',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(crFenceClaim) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual(['leaked text — src/foo.ts:9999']);
  });

  it('keeps a carried ledger id at position 0 of the relocated entry', () => {
    // buildLedger's body-Criticals leg reads a carried id off the entry
    // through the ^-anchored LEDGER_ID_READBACK — a carried finding
    // relocated on Aone must keep its id at position 0, or the ledger
    // silently renumbers it as a new finding and cross-round dedup
    // breaks. The claim leads the entry for exactly this reason.
    // （訳）buildLedger の本文 Critical 側は、^ で行頭に固定した LEDGER_ID_READBACK で項目から持ち越し ID を読む — Aone で
    // 移動された持ち越しの指摘は ID を位置 0 に保たねばならない。さもないと台帳はそれを新しい指摘として黙って採番し直し、
    // ラウンドをまたいだ重複排除が壊れる。項目が主張から始まる（`主張 — path:line` の順）のはまさにこの理由。
    // 【補足】submit.ts の relocatedAoneCriticalEntry() の JSDoc は `path:line — <claim>` と書いているが、実装と
    // このテストは主張が先。
    const carried = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** R2-3: the same claim, still standing',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(carried) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    const entry = (input['bodyCriticals'] as string[])[0];
    expect(entry).toBe(
      'R2-3: the same claim, still standing — src/foo.ts:9999',
    );
    expect(entry).toMatch(/^(R\d+-\d+)[:.)\]]?(?=\s|$)/);
  });

  it('floor enforcement drops the right comment AFTER the gate renumbers the array', () => {
    // The gate removes authored index 0 (relocate), renumbering the
    // posting array; compose then returns floorEnforced keyed on the
    // POST-GATE array. The remap through authoredIndices must drop the
    // comment floor enforcement names — authored index 1 ("B", post-gate
    // index 0) — and keep authored index 2 ("C"). A remap keyed on the
    // authored array (or no remap at all) drops the wrong comment; the
    // non-identity authoredIndices branch is exactly what this exercises.
    //
    // 日本語
    // ゲートは書かれた添字 0 を取り除き（移動）、投稿用配列の番号を振り直す。その後 compose はゲート「通過後」の配列を
    // 基準にした floorEnforced を返す。authoredIndices を通した対応付けは、下限の適用が名指しするコメント — 書かれた添字 1
    // （"B"、ゲート通過後の添字 0）— を落とし、書かれた添字 2（"C"）を残さねばならない。書かれた配列を基準にした対応付け
    // （あるいは対応付けなし）は間違ったコメントを落とす。恒等でない authoredIndices の分岐こそ、これが動かすもの。
    // 【補足】具体例: 書かれた配列 [A(移動), B, C] → 通過後 [B, C]。floorEnforced: [0] は B を指すので、B を落として C を投稿する。
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [0],
      floorEnforcedEntries: [
        {
          file: 'src/foo.ts',
          line: 12,
          source: 'review',
          severity: 'Suggestion',
          title: 'B — floor enforcement drops me.',
        },
      ],
      fixedFindings: [],
    });
    const renumbered = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** A — unanchorable, the gate relocates me.',
        },
        {
          path: 'src/foo.ts',
          line: 12,
          body: '**[Suggestion]** B — floor enforcement drops me.',
        },
        {
          path: 'src/foo.ts',
          line: 13,
          body: '**[Suggestion]** C — I post.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(renumbered) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    expect(req.comments).toHaveLength(1);
    expect(req.comments[0].body).toContain('C — I post.');
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual([
      expect.stringContaining('— src/foo.ts:9999'),
    ]);
    expect(stderrMock).toHaveBeenCalledWith(
      expect.stringContaining('Floor enforcement: 1 Suggestion comment(s)'),
    );
  });

  it('posts a single-line comment with an explicit null side inline — null is absent, not old-side', () => {
    // A JSON `null` side is the model's idiom for an ABSENT optional
    // field, not a declared old side: it defaults to RIGHT and validates
    // on its (in-hunk) line, instead of relocating as unanchorable.
    // （訳）JSON の `null` の side は、モデルにとって「省略された」任意フィールドの書き方であり、旧側の宣言ではない:
    // 既定の RIGHT（新側）として扱い、その（hunk 内の）行で検証する。アンカー不可として移動はしない。
    const nullSide = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 12,
          side: null,
          body: '**[Critical]** Null side means absent.',
        },
      ],
      state: { modelId: 'test-model' },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(nullSide) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const req = submitAoneMock.mock.calls[0][0] as AoneSubmitRequest;
    // NOT relocated — the comment posts inline.
    // （訳）移動されない — コメントはインラインで投稿される。
    expect(req.comments).toHaveLength(1);
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toBeUndefined();
  });

  it('stands the WHOLE gate down over a renders-as-nothing bodyCriticals entry compose will refuse', () => {
    // A string array passes the SHAPE mirror, but compose refuses the
    // marker-only entry's CONTENT. Degrading over a field compose is
    // about to refuse announces a relocation the refusal then voids —
    // the outcome the stand-down exists to prevent.
    // （訳）文字列の配列は「形」の照合は通るが、compose はマーカーだけの項目の「内容」を拒否する。compose がまさに拒否しようと
    // しているフィールドの上で縮退すると、拒否によって無効になる移動を告知することになる — 停止はこの結果を防ぐために存在する。
    const rendersNothingBc = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Critical]** Real blocker on a bad anchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: ['**[Critical]**'] },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(rendersNothingBc) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    // Untouched: the marker-only entry reaches compose exactly as
    // written, and the unanchorable comment was NOT relocated.
    // （訳）手付かず: マーカーだけの項目は書かれたとおりに compose に届き、アンカー不可のコメントは移動されていない。
    expect(input['bodyCriticals']).toEqual(['**[Critical]**']);
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    const out = postedJson();
    expect(out['anchorsRelocated']).toBe(0);
    expect(out['anchorsDiscarded']).toBe(0);
  });

  it('stands the WHOLE gate down over a fence-bearing bodyCriticals entry even when ONLY a discard needs it', () => {
    // The fence gate is compose's other content refusal: an entry with a
    // fence-delimiter line throws in ingestion. The stand-down reads the
    // TOTAL acceptance, so the discard arm stays home too.
    // （訳）フェンスのゲートは compose のもう 1 つの内容の拒否: フェンス区切りの行を含む項目は取り込み時に例外を投げる。
    // 停止は受理条件の「全体」を読むので、破棄の分岐も動かない。
    const fenceBc = {
      commit_id: 'abc123',
      comments: [
        {
          path: 'src/foo.ts',
          line: 9999,
          body: '**[Suggestion]** Would misanchor.',
        },
      ],
      state: { modelId: 'test-model', bodyCriticals: ['```\nfoo\n```'] },
    };
    expect(() =>
      runSubmit(base({ review: writeReview(fenceBc) }), 'unknown', {
        defaultComment: false,
      }),
    ).not.toThrow();
    const input = composeMock.mock.calls[0][0] as Record<string, unknown>;
    expect(input['bodyCriticals']).toEqual(['```\nfoo\n```']);
    // Untouched: the unanchorable Suggestion was NOT discarded.
    // （訳）手付かず: アンカー不可の Suggestion は破棄されていない。
    expect((input['draftedComments'] as unknown[]).length).toBe(1);
    expect(stderrMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Aone anchor check'),
    );
    expect(postedJson()['anchorsDiscarded']).toBe(0);
  });
});

// The Aone receipt is the WRITE half of cleanup's Aone bypass-audit
// contract, the sibling of the gh receipt suite in submit.test.ts: on Aone
// submit posts COMMENTS (Aone has no review object), so the audit's
// sanctioned-vs-bypass ruling keys on the ids recorded here.
//
// 日本語
// Aone の受領記録は、cleanup の Aone 迂回監査（bypass audit）の約束のうち「書き込み側」の半分で、submit.test.ts にある
// gh 受領記録のテスト群の兄弟にあたる: Aone では submit はコメントを投稿する（Aone にはレビューオブジェクトが無い）ので、
// 監査が「正当か迂回か」を判定する根拠はここに記録された ID になる。
// 【補足】迂回（bypass）= submit を通さずにエージェントが直接 a1 等で投稿したコメント。cleanup.ts は MR 上のコメントのうち
// 受領記録に無い ID を迂回として警告する。受領記録は `.qwen/tmp/qwen-review-pr-<番号>-submit-receipt.json` に書かれ、
// commentIds（Aone 用）と reviewIds（GitHub 用）の 2 つの軸を持つ。
describe('the Aone submit receipt (producer half of the audit contract)', () => {
  const receiptPath = () =>
    join(tmp, '.qwen', 'tmp', 'qwen-review-pr-1-submit-receipt.json');

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    // EVERY successful Aone post writes the receipt — the posting tests
    // above all leave one behind in the shared per-file tmp dir. Start
    // each receipt test from no receipt, or the accumulation assertions
    // read a prior test's ids. Remove ONLY the receipt: the anchor gate
    // refuses a post whose captured diff is missing, and wiping the whole
    // `.qwen` tree deletes the diff the beforeAll seeded — the post then
    // dies at the gate and no receipt is ever written.
    // （訳）成功した Aone の投稿は「すべて」受領記録を書く — 上の投稿テストはどれも、ファイル共有の一時ディレクトリに記録を
    // 残している。各受領記録テストは記録なしの状態から始めないと、累積の検証が前のテストの ID を読んでしまう。削除するのは
    // 受領記録「だけ」: アンカーゲートは取得済み diff が無い投稿を拒否するので、`.qwen` ツリーごと消すと beforeAll が置いた
    // diff まで消え、投稿はゲートで止まって受領記録は一度も書かれない。
    rmSync(receiptPath(), { force: true });
    authMock.mockReturnValue({
      ok: true,
      why: 'the user asked for this review to be published',
      recordedHost: 'gitlab.alibaba-inc.com',
    });
    getPlatformReaderMock.mockReturnValue({ kind: 'aone' });
    gitOptMock.mockReturnValue(null);
    submitAoneMock.mockReturnValue({ ...AONE_RESULT });
    composeMock.mockReturnValue({
      event: 'REQUEST_CHANGES',
      body: 'One confirmed blocker blocks the merge.',
      cappedBy: [],
      floorEnforced: [],
      fixedFindings: [],
    });
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it.skipIf(process.platform === 'win32')(
    'does not write the receipt through a symlinked `.qwen/tmp`, and says so',
    () => {
      // The receipt is a standalone submit's first write into `.qwen/tmp`,
      // so the shared entry guard runs here too. Best-effort by contract:
      // the refusal stays inside the receipt's catch, the review is posted,
      // nothing lands where the link points — and the operator is told,
      // because cleanup's bypass audit reads this receipt and a missing one
      // earns them a bypass warning for their own sanctioned review.
      // The scratch directory MOVES behind the link rather than being
      // emptied: the anchor gate reads the captured diff this suite seeded
      // there, so a link to an empty directory would refuse the post and
      // the round would never reach the receipt at all.
      //
      // 日本語
      // 受領記録は単独の submit にとって `.qwen/tmp` への最初の書き込みなので、共有の入口ガードがここでも走る。約束上ベスト
      // エフォート: 拒否は受領記録の catch の中にとどまり、レビューは投稿され、リンク先には何も書かれない — そして運用者に
      // 知らせる。cleanup の迂回監査はこの受領記録を読み、記録が無いと運用者自身の正当なレビューに迂回警告が出るから。
      // 一時ディレクトリは空にするのではなくリンクの裏へ「移動」する: アンカーゲートはこのテスト群がそこに置いた取得済み diff を
      // 読むので、空ディレクトリへのリンクだと投稿が拒否され、受領記録まで到達しない。
      // 【補足】シンボリックリンクされた `.qwen/tmp` に書くと、リンク先（攻撃者が用意した任意の場所）にファイルを作らされる
      // 恐れがあるため、書き込みを拒否する。Windows ではシンボリックリンクの扱いが異なるのでスキップ。
      const scratch = join(tmp, '.qwen', 'tmp');
      const victim = join(tmp, '.qwen', 'tmp-victim');
      renameSync(scratch, victim);
      symlinkSync(victim, scratch);
      try {
        expect(() =>
          runSubmit(base(), 'unknown', { defaultComment: false }),
        ).not.toThrow();
        expect(
          readdirSync(victim).filter((f) => f.includes('submit-receipt')),
        ).toEqual([]);
        expect(stderrMock.mock.calls.flat().join('\n')).toContain(
          'could not record the receipt',
        );
      } finally {
        rmSync(scratch, { force: true });
        renameSync(victim, scratch);
      }
    },
  );

  it('vouches for every posted comment id, including the summary', () => {
    // 【補足】投稿成功後の受領記録に、インラインコメントの ID と要約コメントの ID、イベント種別、投稿時刻が入ることを確認する。
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    const receipt = JSON.parse(readFileSync(receiptPath(), 'utf8'));
    // AONE_RESULT carries inlineCommentIds [11] with postedInline 2 — the
    // second inline comment posted without a readable id has nothing to
    // vouch for it (fail-safe toward over-flagging), and the summary id
    // rides the receipt too.
    // （訳）AONE_RESULT は postedInline 2 で inlineCommentIds [11] を持つ — 読み取れる ID なしで投稿された 2 つ目の
    // インラインコメントには保証の根拠が無く（過剰に警告する側に倒す安全策）、要約の ID も受領記録に載る。
    expect(receipt.commentIds).toEqual([11, 12]);
    expect(receipt.event).toBe('REQUEST_CHANGES');
    expect(typeof receipt.postedAt).toBe('string');
  });

  it('accumulates ids across two submits in the same window (drift restart)', () => {
    // 【補足】同じ時間枠で submit が 2 回走った場合（head のずれによる再起動など）、受領記録は上書きではなく
    // 以前の ID に新しい ID を追加（重複除去して累積）することを確認する。
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    submitAoneMock.mockReturnValue({
      ...AONE_RESULT,
      inlineCommentIds: [21],
      summaryCommentId: 22,
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    const receipt = JSON.parse(readFileSync(receiptPath(), 'utf8'));
    expect(receipt.commentIds).toEqual([11, 12, 21, 22]);
  });

  it('vouches for the LANDED ids on a mid-batch failure — cleanup audits that window too', () => {
    // 【補足】途中で失敗した場合も、投稿できたコメントの ID（31）は受領記録に残す。cleanup はその時間枠も監査するので、
    // 残さないと submit 自身の正当な投稿が迂回として警告されてしまう。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError('died mid-batch', 1, [31], false, true);
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    const receipt = JSON.parse(readFileSync(receiptPath(), 'utf8'));
    expect(receipt.commentIds).toEqual([31]);
  });

  it('writes no receipt when nothing has an id to vouch for', () => {
    // A first-write failure: zero landed ids, ambiguous or not. An empty
    // receipt vouches for nothing anyway — writing one would only claim a
    // submit happened where none is provable.
    // （訳）最初の書き込みでの失敗: 投稿できた ID は 0 件（曖昧かどうかに関係なく）。空の受領記録はどのみち何も保証しない —
    // 書けば、証明できない submit が行われたと主張するだけになる。
    submitAoneMock.mockImplementation(() => {
      throw new AonePartialPostError(
        'died on the first write',
        0,
        [],
        false,
        true,
      );
    });
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    expect(process.exitCode).toBe(3);
    expect(existsSync(receiptPath())).toBe(false);
  });

  it('preserves the review-id axis a gh submit vouched for the same PR number', () => {
    // The receipt file is keyed by PR number alone but carries an axis per
    // platform; an Aone rewrite that kept only its own axis would un-vouch
    // a same-numbered gh submit's own reviews — the audit would then flag
    // submit's sanctioned writes as bypasses.
    // （訳）受領記録ファイルは PR 番号だけをキーにしているが、プラットフォームごとの軸を持つ。自分の軸だけを残す Aone の
    // 書き直しは、同じ番号の gh の submit 自身のレビューの保証を消してしまう — すると監査は submit の正当な書き込みを
    // 迂回として警告する。
    mkdirSync(join(tmp, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(
      receiptPath(),
      JSON.stringify({ reviewIds: [500], event: 'COMMENT', postedAt: 'x' }),
    );
    expect(() =>
      runSubmit(base(), 'unknown', { defaultComment: false }),
    ).not.toThrow();
    const receipt = JSON.parse(readFileSync(receiptPath(), 'utf8'));
    expect(receipt.commentIds).toEqual([11, 12]);
    expect(receipt.reviewIds).toEqual([500]);
  });
});
