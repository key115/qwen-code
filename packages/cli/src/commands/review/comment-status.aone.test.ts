/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The Aone backing of `comment-status`: the handler routes an Aone target
// (an Aone `--host`, or an Aone-origin cwd) at the a1 reads instead of gh,
// maps the flat a1 comment list (parentNoteId threading, explicit
// `outdated`, NO commit anchors) into the same report contract the GitHub
// path writes, and keeps the degradation harness (an index failure is a
// warning + empty report, never a dead review).
// comment-status の Aone 対応。
// Aone の --host または Aone の origin を持つ作業ディレクトリの場合、ハンドラーは gh の代わりに a1 から読み取る。
// a1 の平坦なコメント一覧（parentNoteId でスレッド化し、outdated は明示、コミットのアンカーはない）を GitHub と同じレポート形式に変換する。
// 索引の取得失敗時も警告と空のレポートを返し、レビュー自体は続ける。

// 【補足】このファイルの役割: comment-status.ts の Aone（Alibaba 社内のコードレビュー基盤、a1 CLI 経由）経路の単体テスト。
// handler に Aone のホスト（gitlab.alibaba-inc.com）を渡して runCommentStatusAone() を通し、
//   1) a1 のコメント一覧が GitHub 経路と同じ形のレポートに変換されること（スレッド化・outdated・ファイル単位判定）
//   2) ワークツリーと MR 先端のずれ（drift）の検出
//   3) 本人確認（whoami）失敗時の fail-closed と、認証ゲートで得たアカウントの再利用
//   4) 実行時エラーでも空レポートに縮退して終了すること、引数の誤りは例外で拒否すること
// を検証する。後半の describe は変換関数 aoneCommentToStatusComment() 単体の境界条件を確かめる。
// a1 呼び出し・git・ファイル書き込み・標準出力はすべてモック。GitHub 経路は comment-status.test.ts を参照。

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】vi.mock() のファクトリから参照するモックを 1 つのオブジェクトにまとめて vi.hoisted() で用意する。
// listMrComments は既定で空配列、aoneWhoami は既定で 'reviewer'、gitOpt は既定で null（ワークツリーなし）を返す。
const mocks = vi.hoisted(() => ({
  ensureAoneAuthenticated: vi.fn(),
  getMrAuthorAndHead: vi.fn(),
  listMrComments: vi.fn((): unknown[] => []),
  aoneWhoami: vi.fn(() => 'reviewer'),
  gitOpt: vi.fn((..._a: string[]): string | null => null),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeStdoutLine: vi.fn(),
}));

// 【補足】ensureAoneAuthenticated() は a1 の認証確認で、成功時は確認できたアカウント名（または空文字列）を返す。
vi.mock('./lib/platform/aone-client.js', () => ({
  ensureAoneAuthenticated: mocks.ensureAoneAuthenticated,
}));

// 【補足】a1 CLI を呼ぶ 3 関数（MR の著者・先端 SHA、コメント一覧、whoami）だけを差し替え、aoneAccountName など
// 純粋な変換関数は本物を使う部分モック。`importOriginal<typeof import(...)>()` で元モジュールの型を付けている。
vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/aone.js')>();
  return {
    ...actual,
    getMrAuthorAndHead: mocks.getMrAuthorAndHead,
    listMrComments: mocks.listMrComments,
    aoneWhoami: mocks.aoneWhoami,
  };
});

vi.mock('./lib/git.js', () => ({
  gitOpt: mocks.gitOpt,
}));

// PARTIAL, not a replacement: only `worktreePath` is being steered, and a
// total mock silently deletes every other export — which broke this suite the
// moment the handler's import graph reached `REVIEW_TMP_DIR` through the
// worktree gate. `importOriginal` keeps the module's real surface behind the
// one value the fixtures choose.
// 差し替えるのは worktreePath だけなので部分モックを使う。
// 全体を置き換えると他のエクスポートが消え、ワークツリーの検査を通じてハンドラーが REVIEW_TMP_DIR を参照した時点でスイートが壊れた。
// importOriginal で、フィクスチャが指定する 1 値以外の実際の API を残す。
vi.mock('./lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/paths.js')>()),
  worktreePath: (n: string | number) => `/repo/.qwen/tmp/review-pr-${n}`,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      writeFileSync: mocks.writeFileSync,
      mkdirSync: mocks.mkdirSync,
    },
    writeFileSync: mocks.writeFileSync,
    mkdirSync: mocks.mkdirSync,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.writeStdoutLine,
}));

// 【補足】トップレベル await による動的 import（ESM の機能）。vi.mock() 登録後に読み込むことを明示している
// （静的 import でも vitest が巻き上げで対応するが、こちらは順序が読み手にも分かりやすい）【推測】。
const { commentStatusCommand, aoneCommentToStatusComment } = await import(
  './comment-status.js'
);

// 【補足】handler を Aone ホスト指定・既定の MR（29295886）で呼ぶ補助関数。args で一部の引数を上書きできる。
// 引数の誤りは handler から例外（Promise の reject）として伝わり、実行時エラーは縮退レポートになる点に注意。
async function run(args?: Record<string, unknown>) {
  const handler = commentStatusCommand.handler;
  if (!handler) throw new Error('handler missing');
  await handler({
    _: [],
    $0: 'qwen',
    pr_number: '29295886',
    owner_repo: 'maxcompute/odps_src',
    out: '/repo/.qwen/tmp/qwen-review-pr-29295886-comment-status.json',
    host: 'gitlab.alibaba-inc.com',
    ...args,
  } as unknown as Parameters<typeof handler>[0]);
}

// 【補足】writeFileSync モックの呼び出しから、レポート JSON（ファイル名が comment-status.json で終わるもの）を探して解析する。
function reportWritten() {
  const call = mocks.writeFileSync.mock.calls.find(([p]) =>
    String(p).endsWith('comment-status.json'),
  );
  if (!call) throw new Error('report not written');
  return JSON.parse(String(call[1]));
}

// 【補足】標準出力に書かれた行のうち 'warning:' で始まるもの（モデル向けの警告文）だけを取り出す。
function warnings() {
  return mocks.writeStdoutLine.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith('warning:'));
}

describe('comment-status handler (Aone backing)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks clears call history only — without this, the throwing
    // auth stub installed by the degradation test below leaks into every
    // later test that exercises the authenticated path.
    // clearAllMocks が消すのは呼び出し履歴だけ。
    // ここで戻さないと、下の機能制限テストが設定する認証エラーのスタブが、その後に認証済み経路を使うすべてのテストに残る。
    mocks.ensureAoneAuthenticated.mockReset();
    mocks.listMrComments.mockReturnValue([]);
    mocks.getMrAuthorAndHead.mockReturnValue({
      author: 'mr-author',
      headSha: 'headA',
    });
    mocks.aoneWhoami.mockReturnValue('reviewer');
    // Worktree present, HEAD matching the (stable) live head: no drift.
    // ワークツリーが存在し、HEAD が変化していない実際の先端と一致するため、ずれはない。
    mocks.gitOpt.mockImplementation((...args: string[]) => {
      if (args.includes('--is-inside-work-tree')) return 'true';
      if (args.includes('rev-parse')) return 'headA';
      return null;
    });
  });

  // 【補足】基本経路: Aone ホストなら gh ではなく a1 の関数が呼ばれ、MR 番号が数値化されて渡ること、
  // ワークツリー HEAD と MR 先端が一致するので headDrift が false になることを確認する。
  it('routes an Aone --host at the a1 reads and writes the report', async () => {
    await run();
    const report = reportWritten();
    expect(report.prNumber).toBe('29295886');
    expect(report.prAuthor).toBe('mr-author');
    expect(report.liveHeadSha).toBe('headA');
    expect(report.headDrift).toBe(false);
    expect(mocks.listMrComments).toHaveBeenCalledWith(
      29295886,
      'maxcompute/odps_src',
    );
  });

  // 【補足】a1 は返信関係を parentNoteId で表す。これが GitHub の in_reply_to_id に変換され、
  // 共通の buildThreadStatuses() で 1 スレッドに束ねられ、MR 著者の返信も検出されることを確認する。
  it('groups a1 replies under their parentNoteId root', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 10,
        note: '**[Critical]** null deref',
        path: 'a.ts',
        line: 4,
        author: { username: 'reviewer' },
      },
      {
        id: 11,
        note: 'fixed in the amend',
        parentNoteId: 10,
        author: { username: 'mr-author' },
      },
    ]);
    await run();
    const report = reportWritten();
    expect(report.inlineComments).toBe(2);
    expect(report.summary.threads).toBe(1);
    const thread = report.threads[0];
    expect(thread.rootId).toBe(10);
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0].author).toBe('mr-author');
    expect(thread.authorReplied).toBe(true);
  });

  // 【補足】a1 は期限切れを outdated フラグで明示する。変換時に line を null にすることで、GitHub と同じ
  // 「line が null なら期限切れ」という共通規則に乗せている。
  it('maps a1 `outdated` onto the report outdated flag (line semantics)', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 20,
        note: 'stale anchor',
        path: 'a.ts',
        line: 4,
        outdated: true,
        author: { username: 'someone' },
      },
      {
        id: 21,
        note: 'live anchor',
        path: 'b.ts',
        line: 7,
        outdated: false,
        author: { username: 'someone' },
      },
    ]);
    await run();
    const report = reportWritten();
    const thread = (id: number) =>
      report.threads.find((t: { rootId: number }) => t.rootId === id);
    expect(thread(20).anchor.outdated).toBe(true);
    expect(thread(20).anchor.line).toBeNull();
    expect(thread(21).anchor.outdated).toBe(false);
    expect(thread(21).anchor.line).toBe(7);
    // The live shape (path + line, not outdated) is line-scoped — every
    // posted line-anchored Aone finding rides this branch.
    // 実際に使われる、パスと行があり outdated でない形式は行単位。
    // 行に紐付けて投稿した Aone の指摘はすべてここを通る。
    expect(thread(21).anchor.isFileLevel).toBe(false);
    expect(report.summary.outdated).toBe(1);
  });

  // 【補足】パスのないコメント（MR 全体へのコメントや要約）は、outdated フラグが付いていてもファイル単位扱いで期限切れにしない。
  it('treats pathless a1 comments (global/summary) as file-level, never outdated', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 30,
        note: 'an MR-level summary comment',
        author: { username: 'someone' },
      },
      {
        // The platform flag on a pathless comment must not fabricate a
        // rewrite — there is no path to be outdated against.
        // パスのないコメントにプラットフォームのフラグが付いていても、比較して古くなったといえるパスがないため、コードが書き換わったと見なさない。
        id: 31,
        note: 'an MR-level summary the platform calls outdated',
        outdated: true,
        author: { username: 'someone' },
      },
    ]);
    await run();
    const report = reportWritten();
    const thread = (id: number) =>
      report.threads.find((t: { rootId: number }) => t.rootId === id);
    expect(thread(30).anchor.isFileLevel).toBe(true);
    expect(thread(30).anchor.outdated).toBe(false);
    expect(thread(31).anchor.isFileLevel).toBe(true);
    expect(thread(31).anchor.outdated).toBe(false);
  });

  // 【補足】a1 のコメントには投稿時のコミット SHA が無いので、コード変更の調査（git log）は行われず、
  // changedSinceComment は 'unknown'（「変更なし」とは区別される）になることを確認する。
  it('degrades code facts to unknown — a1 comments carry no commit anchor', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 40,
        note: 'a finding',
        path: 'a.ts',
        line: 4,
        author: { username: 'someone' },
      },
    ]);
    await run();
    const report = reportWritten();
    expect(report.threads[0].code.changedSinceComment).toBe('unknown');
    expect(report.threads[0].code.touchedBy).toEqual([]);
    // The git probe was never handed a SHA to test ancestry against.
    // Git の調査には、祖先関係を照合する SHA が一度も渡されていない。
    const logCalls = mocks.gitOpt.mock.calls.filter((c) => c.includes('log'));
    expect(logCalls).toEqual([]);
  });

  // 【補足】ワークツリーの HEAD（headA）が MR の現在の先端（headB）より古い場合、headDrift と各スレッドの
  // staleWorktree が true になり、警告が出ることを確認する（コード情報が古いチェックアウトのものだと利用側に伝えるため）。
  it('flags a worktree that lags the live head', async () => {
    mocks.listMrComments.mockReturnValue([
      {
        id: 50,
        note: 'a finding',
        path: 'a.ts',
        line: 4,
        author: { username: 'someone' },
      },
    ]);
    mocks.getMrAuthorAndHead.mockReturnValue({
      author: 'mr-author',
      headSha: 'headB',
    });
    await run();
    const report = reportWritten();
    expect(report.headDrift).toBe(true);
    expect(report.threads[0].code.staleWorktree).toBe(true);
    expect(warnings().join('\n')).toContain('worktree HEAD');
  });

  // 【補足】コメント取得の前後で先端を 2 回照会し、値が変わった（headA → headB）なら headMovedDuringFetch を立てる。
  // mockReturnValueOnce を連ねると、1 回目・2 回目の呼び出しで別の値を返せる。
  it('flags a head that moved during the comments fetch', async () => {
    mocks.gitOpt.mockImplementation((...args: string[]) =>
      args.includes('rev-parse') ? 'headB' : null,
    );
    mocks.getMrAuthorAndHead
      .mockReturnValueOnce({ author: 'mr-author', headSha: 'headA' })
      .mockReturnValueOnce({ author: 'mr-author', headSha: 'headB' });
    await run();
    const report = reportWritten();
    expect(report.headMovedDuringFetch).toBe(true);
    expect(report.liveHeadBefore).toBe('headA');
    expect(report.liveHeadSha).toBe('headB');
  });

  // 【補足】2 回目の先端照会は補助情報なので、失敗しても取得済みのコメントを捨てず、1 回目の値で続行することを確認する。
  it('keeps the comments when the second head sample fails', async () => {
    mocks.listMrComments.mockReturnValue([
      { id: 60, note: 'a finding', path: 'a.ts', line: 4 },
    ]);
    mocks.getMrAuthorAndHead
      .mockReturnValueOnce({ author: 'mr-author', headSha: 'headA' })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: a1 repo mr view — network gone');
      });
    await run();
    const report = reportWritten();
    expect(report.error).toBeUndefined();
    expect(report.inlineComments).toBe(1);
    expect(report.liveHeadSha).toBe('headA');
    expect(report.headMovedDuringFetch).toBe(false);
  });

  // 【補足】認証ゲートのモックは beforeEach の mockReset により undefined（偽値）を返すので whoami が呼ばれ、それも失敗した場合、
  // critical の印付きコメントがあると本人を特定できないので、error 付きの縮退レポートになることを確認する。
  it('fails closed when whoami is unavailable and a root carries a critical marker', async () => {
    mocks.aoneWhoami.mockImplementation(() => {
      throw new Error('Command failed: a1 auth whoami');
    });
    // A marker-carrying root needs a real marker string; build one via the
    // same constant the writer uses.
    // 印を持つルートコメントに使う値は、投稿側と同じ定数から構築して本物の印にする。
    const { commentMarker } = await import('./lib/review-footer.js');
    mocks.listMrComments.mockReturnValue([
      {
        id: 70,
        note: `a finding\n\n${commentMarker('critical')}`,
        path: 'a.ts',
        line: 4,
        author: { username: 'reviewer' },
      },
    ]);
    await run();
    const report = reportWritten();
    expect(report.error).toContain('cannot determine the reviewing account');
    expect(warnings().join('\n')).toContain('comment-status failed');
  });

  // 【補足】認証ゲートがアカウント名を返していれば whoami は呼ばれず、その名前で印の持ち主を照合してブロッカーと判定する。
  it('reuses the gate account when whoami fails after the auth gate', async () => {
    // The gate already answered whoami; a transient a1 outage AFTER it must
    // not re-run the lookup inside the identity gate and discard a fully
    // fetched index over a query whose answer was already in hand.
    // 利用者の照会 whoami は前段ですでに完了している。
    // その後に a1 が一時的に止まっても、識別情報の検査で同じ照会を繰り返して取得済みの索引を捨てない。
    mocks.ensureAoneAuthenticated.mockReturnValue('reviewer');
    mocks.aoneWhoami.mockImplementation(() => {
      throw new Error('Command failed: a1 auth whoami — connection reset');
    });
    const { commentMarker } = await import('./lib/review-footer.js');
    mocks.listMrComments.mockReturnValue([
      {
        id: 70,
        note: `a finding\n\n${commentMarker('critical')}`,
        path: 'a.ts',
        line: 4,
        author: { username: 'reviewer' },
      },
    ]);
    await run();
    const report = reportWritten();
    expect(report.error).toBeUndefined();
    expect(report.inlineComments).toBe(1);
    expect(report.threads[0].isBlocker).toBe(true);
    expect(mocks.aoneWhoami).not.toHaveBeenCalled();
  });

  // 【補足】a1 が無い・認証できないなどの実行時エラーでも handler は reject せず（resolves.toBeUndefined）、
  // 成功時と同じ形の空レポート（prAuthor: null、threads: []）と警告を出すことを確認する。レビュー全体を止めないための縮退処理。
  it('degrades to an empty report when a1 auth fails', async () => {
    mocks.ensureAoneAuthenticated.mockImplementation(() => {
      throw new Error('a1 CLI not found on PATH — install the `a1` CLI first.');
    });
    await expect(run()).resolves.toBeUndefined();
    const report = reportWritten();
    expect(report.error).toContain('a1 CLI not found');
    expect(report.threads).toEqual([]);
    expect(report.prAuthor).toBeNull();
    expect(report.headDrift).toBe(false);
    expect(warnings().join('\n')).toContain('comment-status failed');
  });

  // 【補足】ここから下は呼び出し側の誤り（引数の不正）の検証。縮退レポートではなく例外で拒否する。
  it('rejects a non-integer MR id (caller error, not runtime degradation)', async () => {
    await expect(run({ pr_number: 'not-a-number' })).rejects.toThrow(
      /positive integer/,
    );
  });

  it('rejects pr_number tokens that coerce to a DIFFERENT MR id', async () => {
    // Number() alone accepts these, so the runner would query one MR while
    // the worktree path and the report carry the caller's label — the
    // exact label/content divergence fetch-pr's /^[1-9]\d*$/ grammar
    // refuses (its validation comment names the '1e3' case).
    // Number() だけではこれらの値も通し、実際に照会する MR と、呼び出し側の表記を引き継ぐワークツリーパスやレポートが食い違う。
    // fetch-pr の整数表記の検証も同じ理由で 1e3 などを拒否する。
    for (const token of ['012', '1e3', '0x1f', ' 12', '12.0']) {
      await expect(run({ pr_number: token })).rejects.toThrow(
        /positive integer/,
      );
    }
  });

  it('rejects an owner_repo with no slash', async () => {
    await expect(run({ owner_repo: 'ownerrepo' })).rejects.toThrow(
      /owner\/repo/,
    );
  });
});

// 【補足】a1 のコメント 1 件を GitHub 形式（RawStatusComment）に変換する純粋関数の境界条件の検証。
describe('aoneCommentToStatusComment (a1 → GitHub-shaped input)', () => {
  // 【補足】a1 の出力形式の揺れ（本文キーが note ではなく body の場合）にも耐えることを確認する。
  it('falls back to `body` when `note` is absent (shape-drift tolerance)', () => {
    const mapped = aoneCommentToStatusComment({
      id: 1,
      body: 'the comment text',
      path: 'a.ts',
      line: 4,
      author: { username: 'someone' },
    });
    expect(mapped.body).toBe('the comment text');
  });

  it('prefers `note` over `body` when BOTH keys are present', () => {
    // Twin of the presubmit mapper pin: an inverted `c.body ?? c.note`
    // reads '' when a1 serializes the tolerated empty body as `body: ''`
    // (`??` does not coalesce empty strings), blanking the recognition
    // signals the thread classification keys on.
    // presubmit 側のマッピングと対になる検証。
    // a1 で空の body が許容されるとき、c.body ?? c.note の順で読むと、?? は空文字列を読み飛ばさないため結果も空になり、スレッド分類が見る識別情報が消えてしまう。
    const mapped = aoneCommentToStatusComment({
      id: 5,
      note: '**[Critical]** both keys',
      body: '',
      path: 'a.ts',
      line: 42,
      author: { username: 'someone' },
    });
    expect(mapped.body).toBe('**[Critical]** both keys');
  });

  it('a path-bearing, line-less, NON-outdated comment is file-level, not outdated', () => {
    // The core derives `outdated` from a null line on non-file-level
    // threads; riding `line` here would fabricate a rewrite the platform
    // never reported.
    // 共通処理はファイル全体向けでないスレッドにおいて、行が null なら outdated と導出する。
    // ここで line を引き継ぐと、プラットフォームが報告していない書き換えを作り出してしまう。
    const mapped = aoneCommentToStatusComment({
      id: 2,
      note: 'a file-scoped discussion',
      path: 'a.ts',
      author: { username: 'someone' },
    });
    expect(mapped.subject_type).toBe('file');
  });

  // 【補足】outdated のコメントは subject_type: 'line' のまま line を null にし、元の行番号は original_line に残す。
  // これにより共通処理が期限切れと判定しつつ、元の位置も参照できる。
  it('an OUTDATED comment stays line-scoped so the core computes outdated', () => {
    const mapped = aoneCommentToStatusComment({
      id: 3,
      note: 'an anchored finding',
      path: 'a.ts',
      line: 4,
      outdated: true,
      author: { username: 'someone' },
    });
    expect(mapped.subject_type).toBe('line');
    expect(mapped.line).toBeNull();
    expect(mapped.original_line).toBe(4);
  });
});
