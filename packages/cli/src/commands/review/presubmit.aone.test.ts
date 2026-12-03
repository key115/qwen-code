/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The Aone backing of `presubmit`: the handler routes an Aone target at the
// a1 reads (mr view / mr status / mr comment list / auth whoami), reusing
// the SAME pure classification core the GitHub path pins — so the dedup
// buckets, the downgrade flags, and the report schema stay one contract.
// The Aone-specific semantics pinned here: threads ride parentNoteId, a
// resolved (`closed`) thread is engaged-not-blocking, an `outdated` thread
// takes the stale bucket (its line was rewritten — a new finding there
// posts), comments carry no commit anchor (nothing is stale by commit),
// and drift has no compare API (anchorsAtRisk fails safe).
//
// 日本語
// `presubmit` の Aone 版バックエンドのテスト。ハンドラーは Aone の対象を a1 CLI の読み取り系コマンド
// （mr view / mr status / mr comment list / auth whoami）に振り向けるが、分類ロジックは GitHub 版が
// 検証しているのと「同じ」純粋関数のコアを使い回す。だから重複排除のバケット、格下げ（downgrade）
// フラグ、レポートの JSON スキーマは 1 つの契約のまま保たれる。
// ここで固定する Aone 固有の意味づけ:
// - スレッドは parentNoteId でつながる（GitHub の in_reply_to_id に相当）
// - 解決済み（`closed`）スレッドは「対応済み（engaged）」扱いで、新しい指摘をブロックしない
// - `outdated` スレッドは stale バケットに入る（その行は書き換えられたので、同じ場所への新指摘は投稿される）
// - コメントにコミットのアンカーがない（コミット単位で stale と判定されるものはない）
// - head のずれ（drift）を調べる compare API がない（anchorsAtRisk は安全側＝true に倒す）

// 【補足】このファイルの役割:
// - presubmit.ts の Aone 経路（runPresubmitAone()）と、そこで使う純粋関数
//   classifyAoneChecks() / aoneCommentToPresubmitComment() を単体テストする。
// - 外部 CLI（a1 / gh）やファイル I/O はすべてモックし、ハンドラーが書き出す
//   presubmit.json の中身（reportWritten() で取り出す）を検証する。
// - GitHub 経路のテストは presubmit.test.ts にある。レポートは /review スキルの Step 7 と
//   compose-review.ts が読み、Approve を格下げするか・既存コメントと重複する指摘を落とすかを決める。
//   ここが壊れると「同じ指摘を何度も投稿する」「通すべきでない Approve を出す」などの事故になる。

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される（vi.mock はファイル先頭へ
// 巻き上げられるため、普通の const は参照できない）。ここで作ったモック関数を各 vi.mock から
// 参照し、テスト中に mockReturnValue などで振る舞いを差し替える。
// - ensureAoneAuthenticated: a1 の認証確認と whoami（自アカウント名）を兼ねる。既定は 'reviewer'
// - readFileSync: 既定では「findings ファイルなし」として例外を投げる（--new-findings 未指定相当）
// - writeFileSync: レポートの書き出しを捕まえて reportWritten() で検証する
const mocks = vi.hoisted(() => ({
  ensureAoneAuthenticated: vi.fn((): string => 'reviewer'),
  getMrAuthorAndHead: vi.fn(),
  listMrComments: vi.fn((): unknown[] => []),
  getMrStatusChecks: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn((..._a: unknown[]): string => {
    throw new Error('no findings file');
  }),
  writeStdoutLine: vi.fn(),
}));

// 【補足】a1 CLI 呼び出しのモック。aone.js は importOriginal で本物を読み込み、MR 取得系の
// 3 関数だけを差し替える（他の純粋関数や型はそのまま使う）。
vi.mock('./lib/platform/aone-client.js', () => ({
  ensureAoneAuthenticated: mocks.ensureAoneAuthenticated,
}));

vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/aone.js')>();
  return {
    ...actual,
    getMrAuthorAndHead: mocks.getMrAuthorAndHead,
    listMrComments: mocks.listMrComments,
    getMrStatusChecks: mocks.getMrStatusChecks,
  };
});

// 【補足】gh（GitHub CLI）も念のためモックする。Aone 経路で誤って GitHub API を叩いても
// 実ネットワークに出ないようにするため。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    gh: vi.fn(),
    ghApiAll: vi.fn(() => []),
    ghApiAllNested: vi.fn(() => []),
    currentUser: vi.fn(() => 'reviewer'),
    ensureAuthenticated: vi.fn(),
    setGhHost: vi.fn(),
  };
});

// 【補足】presubmit.ts は `import { writeFileSync, readFileSync } from 'node:fs'` の名前付き import を
// 使うが、default import 経由の利用にも備えて default 側と名前付き側の両方を差し替えている。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      writeFileSync: mocks.writeFileSync,
      readFileSync: mocks.readFileSync,
    },
    writeFileSync: mocks.writeFileSync,
    readFileSync: mocks.readFileSync,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.writeStdoutLine,
}));

// 【補足】モック登録後に動的 import（トップレベル await）でテスト対象を読み込む。
const { presubmitCommand, classifyAoneChecks, aoneCommentToPresubmitComment } =
  await import('./presubmit.js');

// 【補足】submit が投稿するコメント末尾の帰属フッター（attribution footer）。presubmit はこの
// 文字列で「Qwen Code が以前に投稿した指摘」を見分ける。
const FOOTER = '_— qwen-max via Qwen Code /review (v0.1.0)_';

// 【補足】yargs を通さずに presubmitCommand.handler を直接呼ぶヘルパー。--host に Aone の
// ホスト（gitlab.alibaba-inc.com）を渡すので Aone 経路に分岐する。args で個別の引数を上書きできる。
async function run(args?: Record<string, unknown>) {
  const handler = presubmitCommand.handler;
  if (!handler) throw new Error('handler missing');
  await handler({
    _: [],
    $0: 'qwen',
    pr_number: '29295886',
    commit_sha: 'sha-reviewed',
    owner_repo: 'maxcompute/odps_src',
    out_path: '/repo/.qwen/tmp/qwen-review-pr-29295886-presubmit.json',
    host: 'gitlab.alibaba-inc.com',
    ...args,
  } as unknown as Parameters<typeof handler>[0]);
}

// 【補足】writeFileSync のモック呼び出し履歴から presubmit.json への書き込みを探し、JSON として返す。
// 書かれていなければテスト失敗（レポートが必ず出ることもあわせて検証している）。
function reportWritten() {
  const call = mocks.writeFileSync.mock.calls.find(([p]) =>
    String(p).endsWith('presubmit.json'),
  );
  if (!call) throw new Error('report not written');
  return JSON.parse(String(call[1]));
}

// 【補足】classifyAoneChecks: a1 のマージゲート（CI ジョブや「議論解決済み」などの条件）一覧を
// all_pass / any_failure / all_pending / no_checks に分類する純粋関数。
// all_pass 以外（no_checks を除く）は Approve の格下げ理由になる。
describe('classifyAoneChecks (a1 merge-gate states)', () => {
  // 【補足】success / satisfied はどちらも「合格」語として扱われることを確認。
  it('classifies satisfied gates as all_pass', () => {
    expect(
      classifyAoneChecks([
        { name: 'test', state: 'success' },
        { name: 'discussion', state: 'satisfied' },
      ]),
    ).toMatchObject({
      class: 'all_pass',
      failedCheckNames: [],
      totalChecks: 2,
    });
  });

  it('a failing gate is any_failure and names it', () => {
    expect(
      classifyAoneChecks([
        { name: 'test', state: 'failed' },
        { name: 'discussion', state: 'satisfied' },
      ]),
    ).toMatchObject({
      class: 'any_failure',
      failedCheckNames: ['test'],
    });
  });

  // 【補足】実行中・未知の状態語・状態なしは、いずれも pending（未確定）扱い。未知の値を
  // 合格と誤読すると CI 未完了のまま Approve してしまうので、安全側（fail-closed）に倒す。
  it('a pending gate (or an unrecognized state) is never a pass', () => {
    expect(
      classifyAoneChecks([{ name: 'test', state: 'running' }]),
    ).toMatchObject({ class: 'all_pending' });
    expect(
      classifyAoneChecks([{ name: 'test', state: 'some-future-state' }]),
    ).toMatchObject({ class: 'all_pending' });
    expect(classifyAoneChecks([{ name: 'test' }])).toMatchObject({
      class: 'all_pending',
    });
  });

  // 【補足】スキップされたゲートだけなら「CI なし」と同じ扱い。ただしどれがスキップされたかは
  // skippedCheckNames でレポートに残す。
  it('only-skipped gates are no_checks (with the names disclosed)', () => {
    expect(
      classifyAoneChecks([{ name: 'test', state: 'skipped' }]),
    ).toMatchObject({
      class: 'no_checks',
      skippedCheckNames: ['test'],
      totalChecks: 1,
    });
  });

  it('an empty gate list is no_checks with zero totals', () => {
    expect(classifyAoneChecks([])).toMatchObject({
      class: 'no_checks',
      totalChecks: 0,
    });
  });

  // 【補足】a1 の出力形式は揺れる（キー名が name/context/check/title、状態が state/status、
  // 大文字小文字も不定）ので、どの綴りでも読めること（寛容な読み取り）を固定する。
  it('reads tolerant key spellings for name and state', () => {
    expect(
      classifyAoneChecks([{ context: 'test', status: 'SUCCESS' }]),
    ).toMatchObject({ class: 'all_pass', totalChecks: 1 });
    // The passing gate above never collects a NAME, so pin the `context`
    // read on a FAILED one too — a regression that stops reading `context`
    // otherwise degrades the operator log to check-N placeholders.
    // 日本語
    // 上の合格ゲートでは名前が収集されない（failedCheckNames に入らない）ので、失敗ゲートでも
    // `context` が読まれることを固定する。`context` を読まなくなる退行が起きると、運用ログの
    // ゲート名が check-N というプレースホルダーに劣化してしまう。
    expect(
      classifyAoneChecks([{ context: 'lint', state: 'failed' }]),
    ).toMatchObject({
      class: 'any_failure',
      failedCheckNames: ['lint'],
    });
    // The same placeholder degradation waits on the remaining tolerant
    // name keys — pin each, or deleting them from the loop ships green.
    // 日本語
    // 残りの寛容な名前キー（check, title）にも同じ劣化の危険がある。個別に固定しておかないと、
    // ループからそのキーを消してもテストが緑のまま出荷されてしまう。
    expect(
      classifyAoneChecks([{ check: 'typecheck', state: 'failed' }]),
    ).toMatchObject({
      class: 'any_failure',
      failedCheckNames: ['typecheck'],
    });
    expect(
      classifyAoneChecks([{ title: 'e2e', state: 'failed' }]),
    ).toMatchObject({ class: 'any_failure', failedCheckNames: ['e2e'] });
    // A nameless entry still classifies — under a placeholder, never lost.
    // 名前のないエントリも分類対象に残る（check-1 のようなプレースホルダー名で。捨てられない）。
    expect(classifyAoneChecks([{ state: 'failed' }])).toMatchObject({
      class: 'any_failure',
      failedCheckNames: ['check-1'],
    });
  });

  it('a recognized verdict beats an unrecognized lifecycle word in another key', () => {
    // The canonical check-run shape carries both a lifecycle word and a
    // verdict word; `completed` is in no word set, so it must not shadow
    // the verdict — otherwise every finished gate reads as still running.
    // 日本語
    // 標準的な check-run の形は「ライフサイクル語」（status: completed など）と「判定語」
    // （conclusion: success など）の両方を持つ。`completed` はどの語集合にも入っていないので、
    // これが判定語を覆い隠してはならない。さもないと完了済みのゲートがすべて「実行中」と読まれる。
    expect(
      classifyAoneChecks([
        { name: 'test', status: 'completed', conclusion: 'success' },
      ]),
    ).toMatchObject({ class: 'all_pass', totalChecks: 1 });
    expect(
      classifyAoneChecks([
        { name: 'test', status: 'completed', conclusion: 'failed' },
      ]),
    ).toMatchObject({ class: 'any_failure', failedCheckNames: ['test'] });
    // Nothing recognized anywhere still reads as pending (fail-closed).
    // どのキーにも認識できる語がなければ、やはり pending と読む（安全側に倒す fail-closed）。
    expect(
      classifyAoneChecks([{ name: 'test', status: 'completed' }]),
    ).toMatchObject({ class: 'all_pending' });
  });

  it('keeps scanning past an unrecognized value in an EARLIER key', () => {
    // The scan order is conclusion, result, state, status: an unrecognized
    // word in an EARLIER key must not shadow a recognized verdict in a
    // LATER one — a first-PRESENT-key reading would silently degrade a
    // gate whose only readable verdict sits in a later key to pending.
    // 日本語
    // 走査順は conclusion → result → state → status。前のキーにある未知の語が、後ろのキーにある
    // 認識可能な判定を覆い隠してはならない。「最初に存在するキーだけを読む」実装だと、読める判定が
    // 後ろのキーにしかないゲートが黙って pending に劣化してしまう。
    expect(
      classifyAoneChecks([
        { name: 'test', result: 'inconclusive', status: 'passed' },
      ]),
    ).toMatchObject({ class: 'all_pass' });
    // Recognized values in `result` itself too — the case above resolves
    // via `status`, so deleting `result` from the scan otherwise ships
    // green, and a gate reporting its verdict ONLY under `result` would
    // read as pending and cap an otherwise all-green Approve.
    // 日本語
    // `result` キー自体に認識可能な値がある場合も確認する。上のケースは `status` で決着するので、
    // 走査対象から `result` を消してもテストが緑のまま通ってしまう。そうなると判定を `result` に
    // しか書かないゲートが pending と読まれ、本来はすべて緑の Approve が格下げされる。
    expect(
      classifyAoneChecks([{ name: 'test', result: 'passed' }]),
    ).toMatchObject({ class: 'all_pass' });
    expect(
      classifyAoneChecks([{ name: 'test', result: 'failed' }]),
    ).toMatchObject({ class: 'any_failure', failedCheckNames: ['test'] });
  });
});

// 【補足】aoneCommentToPresubmitComment: a1 のコメント 1 件を、GitHub 版と共通の分類関数
// classifyExistingComments が読む GitHub 形式（body / commit_id / in_reply_to_id / user.login）に変換する。
// この変換が正しくないと、共通ロジック側の重複排除が Aone で正しく働かない。
describe('aoneCommentToPresubmitComment (a1 → GitHub-shaped input)', () => {
  // 【補足】a1 の本文は通常 `note` キーだが、形式の揺れに備えて `body` にもフォールバックする。
  it('falls back to `body` when `note` is absent (shape-drift tolerance)', () => {
    const mapped = aoneCommentToPresubmitComment(
      {
        id: 1,
        body: `**[Critical]** null deref\n\n${FOOTER}`,
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
      'sha-reviewed',
    );
    expect(mapped.body).toContain('**[Critical]** null deref');
    expect(mapped.body).toContain('via Qwen Code /review');
  });

  // 【補足】outdated なスレッドは commit_id を空文字にすることで、共通ロジックに「古いコミットの
  // コメント」と判定させ stale バケットへ入れる。outdated でなければレビュー対象 SHA を入れる。
  it('an OUTDATED thread rides an empty commit_id (the stale bucket)', () => {
    const mapped = aoneCommentToPresubmitComment(
      { id: 2, note: 'old', path: 'a.ts', line: 42, outdated: true },
      'sha-reviewed',
    );
    expect(mapped.commit_id).toBe('');
    const live = aoneCommentToPresubmitComment(
      { id: 3, note: 'live', path: 'a.ts', line: 42 },
      'sha-reviewed',
    );
    expect(live.commit_id).toBe('sha-reviewed');
  });

  it('prefers `note` over `body` when BOTH keys are present', () => {
    // If a1 ever serializes the tolerated empty `body` as `body: ''`, an
    // inverted `c.body ?? c.note` reads '' for every comment (`??` does
    // not coalesce empty strings) — blanking the recognition signals and
    // re-posting every finding already on the MR.
    // 日本語
    // a1 がいつか、許容している空の `body` を `body: ''` として出力するようになった場合、
    // 優先順を逆にした `c.body ?? c.note` は全コメントで '' を読んでしまう（`??` は null/undefined
    // しか置き換えず、空文字は置き換えない）。すると認識用の手がかりが消え、MR 上にすでにある
    // 指摘がすべて再投稿されてしまう。
    // 【補足】Java の三項演算子 `a != null ? a : b` に近いのが `??`。`||` と違い '' や 0 はそのまま通す。
    const mapped = aoneCommentToPresubmitComment(
      {
        id: 5,
        note: `**[Critical]** both keys\n\n${FOOTER}`,
        body: '',
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
      'sha-reviewed',
    );
    expect(mapped.body).toContain('**[Critical]** both keys');
  });

  it('maps parentNoteId onto in_reply_to_id (absent stays unset)', () => {
    // The mapping that keeps a finding-shaped own REPLY out of the dedup:
    // without it the reply is misread as a posted finding at the location
    // and a genuinely new finding there is silently withheld.
    // 日本語
    // 指摘の形をした自分の「返信」を重複排除の対象から外すための対応付け。これがないと、返信が
    // その位置に投稿済みの指摘だと誤読され、そこに出すべき本当に新しい指摘が黙って保留される。
    expect(
      aoneCommentToPresubmitComment(
        {
          id: 4,
          note: '**[Critical]** confirmed',
          path: 'a.ts',
          line: 42,
          parentNoteId: 1,
          author: { username: 'reviewer' },
        },
        'sha-reviewed',
      ).in_reply_to_id,
    ).toBe(1);
    expect(
      aoneCommentToPresubmitComment(
        { id: 6, note: 'top-level', path: 'a.ts', line: 42 },
        'sha-reviewed',
      ).in_reply_to_id,
    ).toBeUndefined();
  });
});

// 【補足】ハンドラー全体（runPresubmitAone）の結合的なテスト。a1 の応答をモックで組み立て、
// 書き出されたレポートの各フィールド（isSelfPr / headDrift / ciStatus / existingComments /
// downgradeApprove / downgradeReasons など）を検証する。
describe('presubmit handler (Aone backing)', () => {
  // 【補足】各テストの前に既定の「何も問題のない MR」状態へ戻す: 作者は別人、head はレビュー対象と
  // 同じ SHA、既存コメントなし、CI は合格、findings ファイルなし。各テストは必要な部分だけ上書きする。
  beforeEach(() => {
    vi.clearAllMocks();
    // The auth gate doubles as the account read (#9629) — ONE whoami per
    // run, before the MR fetch.
    // 認証チェックがアカウント名の取得も兼ねる（#9629）。whoami は 1 回の実行で 1 度だけ、MR 取得の前に呼ぶ。
    mocks.ensureAoneAuthenticated.mockReturnValue('reviewer');
    mocks.getMrAuthorAndHead.mockReturnValue({
      author: 'mr-author',
      headSha: 'sha-reviewed',
    });
    mocks.listMrComments.mockReturnValue([]);
    mocks.getMrStatusChecks.mockReturnValue([
      { name: 'test', state: 'success' },
    ]);
    mocks.readFileSync.mockImplementation(() => {
      throw new Error('no findings file');
    });
  });

  it('routes an Aone --host at the a1 reads and writes the report', async () => {
    await run();
    const report = reportWritten();
    expect(report.prNumber).toBe('29295886');
    expect(report.commitSha).toBe('sha-reviewed');
    expect(report.isSelfPr).toBe(false);
    expect(report.downgradeApprove).toBe(false);
    expect(mocks.listMrComments).toHaveBeenCalledWith(
      29295886,
      'maxcompute/odps_src',
    );
    // ONE whoami per run (the auth gate doubles as the account read): a
    // second success-path lookup throws outside any try/catch on a
    // transient a1 blip and orphans the whole run without a report.
    // 日本語
    // whoami は 1 実行につき 1 回（認証ゲートがアカウント取得を兼ねる）。成功経路で 2 回目の
    // 問い合わせをすると、a1 の一時的な不調でそれが try/catch の外で例外を投げ、レポートを
    // 書かないまま実行全体が宙に浮いてしまう。
    expect(mocks.ensureAoneAuthenticated).toHaveBeenCalledTimes(1);
  });

  it('drops a still-valid finding already on the MR at the same location', async () => {
    // The dedup this backing exists for: a prior-round finding whose line
    // still maps is an overlap, and blockOnExistingComments fires.
    // 日本語
    // このバックエンドの存在理由である重複排除: 前ラウンドの指摘で、行がまだ対応しているものは
    // overlap（重なり）となり、blockOnExistingComments が立つ（同じ位置の新指摘は投稿しない）。
    mocks.listMrComments.mockReturnValue([
      {
        id: 100,
        note: `**[Critical]** null deref\n\n${FOOTER}`,
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.blockOnExistingComments).toBe(true);
    expect(report.existingComments.byBucket.overlap).toBe(1);
    expect(report.existingComments.overlap[0]).toMatchObject({
      id: 100,
      path: 'a.ts',
      line: 42,
      user: 'reviewer',
    });
  });

  // 【補足】「Qwen Code の指摘」と認識する条件の検証。帰属フッター付きなら投稿者が誰でも認識するが、
  // `**[Critical]**` のような重大度マーカーだけのコメントは自アカウントのものに限る（他人でも
  // 書けてしまう＝植え付け可能なので、他人のものを信用すると新指摘を不当に抑止されうる）。
  it('matches the footer regardless of author; markers only for the own account', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        // Another reviewer's attributed post — the long footer is qwen's
        // provenance string, recognized regardless of account.
        // 別のレビュアーによる帰属付き投稿。長いフッターは qwen の出所を示す文字列なので、
        // アカウントに関係なく認識する。
        id: 110,
        note: `**[Suggestion]** something\n\n${FOOTER}`,
        path: 'b.ts',
        line: 7,
        author: { username: 'another-bot' },
      },
      {
        // Another account's marker-shaped comment — plantable, so NOT
        // recognized as a qwen finding.
        // 別アカウントによるマーカー形のコメント。誰でも植え付けられるので qwen の指摘とは認識しない。
        id: 111,
        note: '**[Critical]** planted',
        path: 'c.ts',
        line: 8,
        author: { username: 'someone-else' },
      },
    ]);
    await run();
    const report = reportWritten();
    expect(report.existingComments.total).toBe(1);
    expect(report.existingComments.noConflict[0].id).toBe(110);
  });

  it('recognizes a version-less footer variant from another CLI version', async () => {
    // The recognition regex is deliberately lenient on the footer shape —
    // a prior-round finding posted by any other CLI version must still
    // dedup, or the next round re-posts every finding already on the MR
    // (the duplicate storm this backing exists to prevent).
    // 日本語
    // 認識用の正規表現はフッターの形にあえて寛容にしてある。別バージョンの CLI が投稿した前ラウンドの
    // 指摘（バージョン表記なしのフッター）も重複排除できなければ、次のラウンドで MR 上の指摘を
    // すべて再投稿してしまう（このバックエンドが防ぐべき「重複の嵐」）。
    mocks.listMrComments.mockReturnValue([
      {
        id: 205,
        note: '**[Critical]** prior\n\n_— qwen-max via Qwen Code /review_',
        path: 'a.ts',
        line: 42,
        author: { username: 'another-bot' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.overlap).toBe(1);
    expect(report.blockOnExistingComments).toBe(true);
  });

  it('recognizes the own account case-insensitively in the dedup filter', async () => {
    // a1 usernames diverge in case from `a1 auth whoami` in the wild; the
    // filter lowercases BOTH sides — a strict comparison leaves the
    // location undeduped and re-posts the finding on the live thread.
    // 日本語
    // 実運用では a1 のユーザー名と `a1 auth whoami` の結果で大文字小文字が食い違うことがある。
    // フィルターは両辺を小文字化して比較する。厳密比較だとその位置が重複排除されず、
    // 生きているスレッドに同じ指摘を再投稿してしまう。
    mocks.listMrComments.mockReturnValue([
      {
        id: 151,
        note: '**[Critical]** prior claim',
        path: 'a.ts',
        line: 42,
        author: { username: 'REVIEWER' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.overlap).toBe(1);
    expect(report.blockOnExistingComments).toBe(true);
  });

  it('recognizes an attribution-off post by its marker alone', async () => {
    // `submit` posts attribution-off findings as the stripped body plus
    // `<!-- qwen-review <sev> -->` — no severity prefix, no footer — so
    // ONLY the marker disjunct recognizes them; dropping it leaves every
    // attribution-off post on the MR unrecognized and re-posted.
    // 日本語
    // 帰属表示オフのとき、`submit` は指摘を「整形済み本文 + `<!-- qwen-review <重大度> -->`」として
    // 投稿する（重大度の接頭辞もフッターもない）。そのため認識できる手がかりは HTML コメントの
    // マーカーだけで、この条件を消すと帰属オフの投稿がすべて認識されず再投稿される。
    mocks.listMrComments.mockReturnValue([
      {
        id: 152,
        note: 'null deref\n\n<!-- qwen-review critical -->',
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.overlap).toBe(1);
    expect(report.blockOnExistingComments).toBe(true);
  });

  it('an unreadable account never recognizes an author-less marker comment as own', async () => {
    // The `me !== ''` guard: a deleted-account or author-less payload maps
    // to '' on BOTH sides, and without it the own-account comparison
    // degenerates to '' === '' — a plantable marker comment is recognized
    // as qwen's own posted finding, and a genuinely new one at its
    // location is silently withheld.
    // 日本語
    // `me !== ''` ガードの検証。削除済みアカウントや作者情報のないペイロードは両辺とも '' に
    // 変換されるので、このガードがないと自アカウント判定が '' === '' に退化する。すると誰でも
    // 植え付けられるマーカーコメントが qwen 自身の投稿済み指摘と認識され、その位置の本当に新しい
    // 指摘が黙って保留される。
    mocks.ensureAoneAuthenticated.mockReturnValue('');
    mocks.listMrComments.mockReturnValue([
      {
        id: 200,
        note: '**[Critical]** confirmed',
        path: 'a.ts',
        line: 42,
        author: {},
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.total).toBe(0);
    expect(report.existingComments.byBucket.overlap).toBe(0);
    expect(report.blockOnExistingComments).toBe(false);
  });

  // 【補足】outdated スレッドは stale に入り overlap にならないので、新指摘はブロックされない。
  it('an OUTDATED thread is stale — a new finding at its rewritten line posts', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 120,
        note: `**[Critical]** old code\n\n${FOOTER}`,
        path: 'a.ts',
        line: 42,
        outdated: true,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.stale).toBe(1);
    expect(report.existingComments.byBucket.overlap).toBe(0);
    expect(report.blockOnExistingComments).toBe(false);
  });

  // 【補足】解決済み（closed）スレッドは resolved バケット。すでに人が対応済みなので重複ブロックにはしない。
  it('a CLOSED (resolved) thread is engaged, not a dedup block', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 130,
        note: `**[Critical]** resolved concern\n\n${FOOTER}`,
        path: 'a.ts',
        line: 42,
        // The MEASURED payload shape: a1 stamps the numeric 1 (cleanup's
        // RawAoneComment pins the same field on the same command); the
        // boolean arm below stays tolerated for shape drift.
        // 実測したペイロードの形: a1 は数値の 1 を入れる（cleanup の RawAoneComment も同じコマンドの
        // 同じフィールドをこう固定している）。下の boolean 形も形式の揺れとして許容する。
        closed: 1,
        author: { username: 'reviewer' },
      },
      {
        id: 131,
        note: `**[Suggestion]** boolean shape\n\n${FOOTER}`,
        path: 'b.ts',
        line: 7,
        closed: true,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.resolved).toBe(2);
    expect(report.existingComments.byBucket.overlap).toBe(0);
    expect(report.blockOnExistingComments).toBe(false);
  });

  it('replies are threaded off parentNoteId and do not block by themselves', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 140,
        note: `**[Critical]** a concern\n\n${FOOTER}`,
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
      {
        id: 141,
        note: 'we fixed it',
        parentNoteId: 140,
        author: { username: 'mr-author' },
      },
    ]);
    await run();
    const report = reportWritten();
    // The reply is not a qwen finding; the root is replied-to, so it
    // lands in resolved — the engaged-thread bucket, same as GitHub.
    // 返信は qwen の指摘ではない。返信が付いた親（root）は resolved（対応済みスレッドのバケット）に
    // 入る。GitHub 版と同じ扱い。
    expect(report.existingComments.total).toBe(1);
    expect(report.existingComments.byBucket.resolved).toBe(1);
    expect(report.blockOnExistingComments).toBe(false);
  });

  it('a finding-shaped own REPLY never enters the dedup set (recognition side)', async () => {
    // The `!c.in_reply_to_id` guard in the recognition filter: without it
    // a finding-shaped own reply reads as a posted finding, lands in
    // `overlap` at a carried location, and blockOnExistingComments
    // silently withholds a genuinely new finding.
    // 日本語
    // 認識フィルターの `!c.in_reply_to_id` ガードの検証。これがないと指摘の形をした自分の返信が
    // 投稿済み指摘と読まれ、引き継いだ位置で `overlap` に入り、blockOnExistingComments が本当に
    // 新しい指摘を黙って保留してしまう。
    mocks.listMrComments.mockReturnValue([
      {
        id: 140,
        note: `**[Critical]** a concern\n\n${FOOTER}`,
        path: 'b.ts',
        line: 7,
        author: { username: 'reviewer' },
      },
      {
        id: 142,
        note: '**[Critical]** follow-up',
        path: 'a.ts',
        line: 42,
        parentNoteId: 140,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.total).toBe(1);
    expect(report.existingComments.byBucket.overlap).toBe(0);
    expect(report.blockOnExistingComments).toBe(false);
  });

  // 【補足】自分の MR（self-PR）では Approve も Request Changes もできない（プラットフォームの制約）ので、
  // 両方の格下げフラグが立つことを確認する。
  it('detects a self-MR from the MR author and the a1 identity', async () => {
    mocks.getMrAuthorAndHead.mockReturnValue({
      author: 'Reviewer', // case-insensitive match against whoami （whoami とは大文字小文字を無視して照合）
      headSha: 'sha-reviewed',
    });
    await run();
    const report = reportWritten();
    expect(report.isSelfPr).toBe(true);
    expect(report.downgradeApprove).toBe(true);
    expect(report.downgradeRequestChanges).toBe(true);
    expect(report.downgradeReasons).toContain('self-PR');
  });

  it('flags head drift with compare null and anchorsAtRisk fail-safe', async () => {
    // The MR was amended mid-review: no compare API on Aone, so the drift
    // rides compare null and the anchor-risk ruling must fail safe.
    // 日本語
    // レビュー中に MR が amend された。Aone には compare API がないので drift は compare: null で
    // 表し、「指摘の行アンカーがずれている恐れ（anchorsAtRisk）」の判定は安全側（true）に倒す。
    mocks.getMrAuthorAndHead.mockReturnValue({
      author: 'mr-author',
      headSha: 'sha-amended',
    });
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42 }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.headDrift).toMatchObject({
      reviewedSha: 'sha-reviewed',
      liveHeadSha: 'sha-amended',
      drifted: true,
      compare: null,
      anchorsAtRisk: true,
    });
    expect(report.downgradeApprove).toBe(true);
    expect(
      report.downgradeReasons.some((r: string) =>
        r.includes('head advanced during review'),
      ),
    ).toBe(true);
  });

  // 【補足】MR 情報が取れない（a1 が失敗）場合も例外で落とさずレポートを書き、Approve を格下げする。
  // 自分の MR かどうか・drift の有無が分からないまま Approve するのを防ぐため。
  it('an unreadable mr view caps the verdict (metaUnavailable)', async () => {
    mocks.getMrAuthorAndHead.mockImplementation(() => {
      throw new Error('Command failed: a1 repo mr view — HTTP 500');
    });
    await run();
    const report = reportWritten();
    expect(report.downgradeApprove).toBe(true);
    expect(report.isSelfPr).toBe(false);
    expect(report.headDrift.drifted).toBe(false);
    expect(
      report.downgradeReasons.some((r: string) =>
        r.includes('metadata unavailable'),
      ),
    ).toBe(true);
  });

  it('classifies gate failures and downgrades with the gate names', async () => {
    mocks.getMrStatusChecks.mockReturnValue([
      { name: 'test', state: 'failed' },
      { name: 'discussion', state: 'satisfied' },
    ]);
    await run();
    const report = reportWritten();
    expect(report.ciStatus).toMatchObject({
      class: 'any_failure',
      failedCheckNames: ['test'],
    });
    expect(report.downgradeApprove).toBe(true);
    expect(report.downgradeReasons).toContain('CI failing: test');
  });

  // 【補足】ゲート情報が読めない（undefined）ときは「CI 実行中」として格下げする（全通過とは見なさない）。
  it('an unrecognized gate payload reads as pending, never as an all-clear', async () => {
    mocks.getMrStatusChecks.mockReturnValue(undefined);
    await run();
    const report = reportWritten();
    expect(report.ciStatus.class).toBe('all_pending');
    expect(report.downgradeApprove).toBe(true);
    expect(report.downgradeReasons).toContain('CI still running');
  });

  it('a gateless MR (found-but-empty checks) is no_checks and NOT downgraded', async () => {
    // The GitHub contract the shared tail honors: no CI at all is not a
    // downgrade. Only an UNREADABLE gate payload reads as pending.
    // 共通の後半処理が守る GitHub 側の契約: CI がまったくないことは格下げ理由にならない。
    // pending と読むのは、ゲート情報が「読めない」ときだけ（空配列と undefined を区別する）。
    mocks.getMrStatusChecks.mockReturnValue([]);
    await run();
    const report = reportWritten();
    expect(report.ciStatus).toMatchObject({
      class: 'no_checks',
      totalChecks: 0,
    });
    expect(report.downgradeApprove).toBe(false);
    expect(report.downgradeReasons).toEqual([]);
  });

  it('a carried-id re-post at the same location lands in the repost bucket', async () => {
    // The Step 6 re-post machinery rides the same id matching as GitHub:
    // an own-account original carrying the claim id exempts the re-post.
    // 日本語
    // Step 6 の再投稿の仕組みは GitHub と同じ ID 照合を使う: 主張 ID（例 R2-1。台帳 ID）を本文に
    // 持つ自アカウントの元コメントがあれば、その指摘の再投稿は重複排除から除外される。
    mocks.listMrComments.mockReturnValue([
      {
        id: 150,
        note: '**[Critical]** R2-1 null deref',
        path: 'a.ts',
        line: 42,
        author: { username: 'reviewer' },
      },
    ]);
    mocks.readFileSync.mockReturnValue(
      JSON.stringify([{ path: 'a.ts', line: 42, id: 'R2-1' }]),
    );
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.existingComments.byBucket.repost).toBe(1);
    expect(report.existingComments.repost[0].matchedIds).toEqual(['R2-1']);
    // A re-post target is ALSO an overlap — the double count is deliberate.
    // 再投稿先は overlap にも数えられる。この二重計上は意図的。
    expect(report.existingComments.byBucket.overlap).toBe(1);
  });

  // 【補足】--new-findings（今回投稿予定の指摘の位置一覧 JSON）が壊れていると重複判定ができないので、
  // findingsFileInvalid を立てて Approve を格下げする。
  it('flags a malformed --new-findings file', async () => {
    mocks.readFileSync.mockReturnValue('not json');
    await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
    const report = reportWritten();
    expect(report.findingsFileInvalid).toBe(true);
    expect(report.downgradeApprove).toBe(true);
    expect(
      report.downgradeReasons.some((r: string) =>
        r.includes('--new-findings file was malformed'),
      ),
    ).toBe(true);
  });

  // 【補足】it.each で 'anchor' と 'startLine' の 2 ケースを回す。想定外のキーを含む findings は
  // 不正扱いとし、格下げ理由にそのキー名を明記することを確認する（原因を運用者が特定できるように）。
  it.each(['anchor', 'startLine'])(
    'names an unexpected %s key in the Aone downgrade reason',
    async (key) => {
      mocks.readFileSync.mockReturnValue(
        JSON.stringify([{ path: 'a.ts', line: 48, [key]: 42 }]),
      );
      await run({ 'new-findings': '/repo/.qwen/tmp/new-findings.json' });
      const report = reportWritten();
      expect(report.findingsFileInvalid).toBe(true);
      expect(report.downgradeApprove).toBe(true);
      expect(report.downgradeReasons.join(' ')).toContain(
        `unexpected key "${key}"`,
      );
    },
  );

  it('rejects a non-integer MR id (caller error)', async () => {
    await expect(run({ pr_number: 'abc' })).rejects.toThrow(/positive integer/);
  });

  it('rejects pr_number tokens that coerce to a DIFFERENT MR id', async () => {
    // Number() alone accepts these, so presubmit would compute its dedup
    // state from one MR while the report carries the caller's label — the
    // divergence fetch-pr's /^[1-9]\d*$/ grammar refuses.
    // 日本語
    // Number() 単体だとこれらのトークン（'012' → 12、'1e3' → 1000、'0x1f' → 31 など）を受け入れて
    // しまう。すると presubmit は別の MR の情報で重複状態を計算しつつ、レポートには呼び出し側の
    // ラベルが載るという食い違いが起きる。fetch-pr の /^[1-9]\d*$/ 文法はこれを拒否している。
    for (const token of ['012', '1e3', '0x1f', ' 12', '12.0']) {
      await expect(run({ pr_number: token })).rejects.toThrow(
        /positive integer/,
      );
    }
  });
});
