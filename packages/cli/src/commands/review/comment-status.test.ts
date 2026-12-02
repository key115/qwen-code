/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: comment-status.ts（`qwen review comment-status` サブコマンド）の単体テスト。
// 前半は純粋関数 buildThreadStatuses() / summarizeThreads() を直接呼び、PR の行内コメントを
// スレッド単位に束ねる規則（返信の束ね方・並び順・行位置の期限切れ判定・ブロッカー判定・PR 著者の返信検出）を検証する。
// 後半は commentStatusCommand.handler を GitHub 経路で動かし、レビュー実行アカウント（me）を特定できないときに
// レポートが error 付きの縮退レポートになる（fail-closed）ことを確認する。
// gh / git / ファイル書き込み / 標準出力はすべてモックで、実際の PR やワークツリーには触れない。
// Aone 経路は comment-status.aone.test.ts、本物の git を使う検証は comment-status.integration.test.ts にある。

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】vi.mock() のファクトリから参照するモック関数は、巻き上げ（hoist）に間に合うよう vi.hoisted() で作る。
// 接頭辞 cs は comment-status の略【推測】で、他のテストファイルのモック名との混同を避けるためのもの。
const {
  csGhMock,
  csGhApiAllMock,
  csCurrentUserMock,
  csEnsureAuthenticatedMock,
  csSetGhHostMock,
  csGitOptMock,
  csWorktreePathMock,
  csWriteFileSyncMock,
  csMkdirSyncMock,
  csStdoutMock,
} = vi.hoisted(() => ({
  csGhMock: vi.fn(),
  csGhApiAllMock: vi.fn(),
  csCurrentUserMock: vi.fn(),
  csEnsureAuthenticatedMock: vi.fn(),
  csSetGhHostMock: vi.fn(),
  csGitOptMock: vi.fn(),
  csWorktreePathMock: vi.fn(),
  csWriteFileSyncMock: vi.fn(),
  csMkdirSyncMock: vi.fn(),
  csStdoutMock: vi.fn(),
}));

// 【補足】以下はいずれも importOriginal() で本物を読み込み、外部プロセス・ファイル I/O を伴う関数だけを
// 差し替える部分モック。gh（PR メタ情報）・ghApiAll（コメント一覧）・currentUser（自アカウント名）・
// gitOpt（ワークツリーの git 照会）・worktreePath（ワークツリーの場所）・writeFileSync（レポート出力）を制御する。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    gh: csGhMock,
    ghApiAll: csGhApiAllMock,
    currentUser: csCurrentUserMock,
    ensureAuthenticated: csEnsureAuthenticatedMock,
    setGhHost: csSetGhHostMock,
  };
});
vi.mock('./lib/git.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, gitOpt: csGitOptMock };
});
vi.mock('./lib/paths.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, worktreePath: csWorktreePathMock };
});
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: csStdoutMock,
  writeStderrLine: csStdoutMock,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mock = {
    ...actual,
    mkdirSync: csMkdirSyncMock,
    writeFileSync: csWriteFileSyncMock,
  };
  return { ...mock, default: mock };
});

import {
  buildThreadStatuses,
  summarizeThreads,
  commentStatusCommand,
  type CodeChangeProbe,
  type RawStatusComment,
} from './comment-status.js';

// 【補足】CodeChangeProbe は「コメント投稿時から対象ファイルが変わったか」を答える関数型。本番では
// makeGitProbe() が git を呼ぶが、テストでは常に「変更なし」を返すスタブを注入して分類ロジックだけを検証する
// （依存性注入により buildThreadStatuses を純粋関数に保っている）。
const noChange: CodeChangeProbe = () => ({
  changed: false,
  touchedBy: [],
  touchedByTotal: 0,
});

// 【補足】テスト用コメントのファクトリ。GitHub API の行内コメントに近い既定値を持ち、over で一部だけ上書きする。
// `Partial<RawStatusComment> & { id: number }` は「全プロパティ省略可、ただし id だけ必須」という交差型（intersection type）。
// 末尾の `as RawStatusComment` は型アサーションで、Java のキャストと違い実行時の検査はない。
const comment = (over: Partial<RawStatusComment> & { id: number }) =>
  ({
    user: { login: 'reviewer' },
    body: 'looks odd',
    path: 'src/a.ts',
    line: 10,
    original_line: 10,
    commit_id: 'headsha',
    original_commit_id: 'oldsha',
    created_at: '2026-07-24T10:00:00Z',
    subject_type: 'line',
    ...over,
  }) as RawStatusComment;

// 【補足】返信（in_reply_to_id を持つコメント）をルートコメントの下に束ねる規則の検証。
describe('buildThreadStatuses — thread grouping', () => {
  // 【補足】返信の返信（3 → 2 → 1）もルート 1 まで辿って 1 つのスレッドにまとまり、返信は id 順、
  // participants は登場順で重複なしになることを確認する。
  it('groups nested reply chains under the root and sorts replies by id', () => {
    const threads = buildThreadStatuses(
      [
        comment({ id: 1 }),
        comment({ id: 3, in_reply_to_id: 2, user: { login: 'author' } }),
        comment({ id: 2, in_reply_to_id: 1 }),
      ],
      'author',
      noChange,
    );
    expect(threads).toHaveLength(1);
    expect(threads[0].rootId).toBe(1);
    expect(threads[0].replies.map((r) => r.id)).toEqual([2, 3]);
    expect(threads[0].participants).toEqual(['reviewer', 'author']);
  });

  // 【補足】ルートが削除済み（一覧に存在しない id 999 を指す）の返信は表示しないことを検証する。
  // pr-context.ts のコンテキストファイルと同じ扱いにしないと、両者でスレッド数が食い違う。
  it('drops replies whose root was deleted, same as pr-context renders', () => {
    const threads = buildThreadStatuses(
      [comment({ id: 5, in_reply_to_id: 999 })],
      'author',
      noChange,
    );
    expect(threads).toHaveLength(0);
  });

  // 【補足】`<!-- qwen-review critical -->` は Qwen のレビューが投稿時に埋め込む非表示の印。
  // 第 4 引数 me（レビュー実行アカウント）と同じ著者の印だけをブロッカーとして数え、
  // 他人が同じ文字列を書き込んだ（planted）場合は無視する。第三者による偽装を防ぐためのセキュリティ上の要件。
  it('marks the attribution-off posted shape as a blocker, same as pr-context', () => {
    // Parity with the context file's re-check section: a Critical posted
    // without attribution carries its severity only in the invisible
    // marker, and only the reviewing account's markers count.
    // コンテキストファイルの再確認セクションと同じ規則。
    // 帰属表示を付けずに投稿した Critical の重大度は非表示の印だけに含まれ、レビュー実行アカウント自身の印だけを数える。
    const [own] = buildThreadStatuses(
      [
        comment({
          id: 1,
          user: { login: 'qwen-code-ci-bot' },
          body: 'the guard checks the wrong variable\n\n<!-- qwen-review critical -->',
        }),
      ],
      'author',
      noChange,
      'qwen-code-ci-bot',
    );
    expect(own.isBlocker).toBe(true);

    const [planted] = buildThreadStatuses(
      [
        comment({
          id: 1,
          user: { login: 'someone-else' },
          body: '<!-- qwen-review critical -->',
        }),
      ],
      'author',
      noChange,
      'qwen-code-ci-bot',
    );
    expect(planted.isBlocker).toBe(false);
  });

  // 【補足】fail-closed（不明なら安全側に倒す）の検証: me が空文字列のときは、著者名が印の持ち主と一致しても昇格させない。
  it('fails closed on an unresolved identity — a matching author is not enough', () => {
    // The marker disjunct must never fire with an empty `me` — exactly
    // the state a failed identity lookup used to swallow silently, where a
    // planted marker from a ghost or deleted author would otherwise
    // promote to a blocker.
    // me が空のときは、印に基づく分岐を決して成立させない。
    // 識別情報の照会失敗が以前は黙って無視され、この状態で存在しない著者や削除された著者の印がブロッカーに昇格しえた。
    const [t] = buildThreadStatuses(
      [
        comment({
          id: 1,
          user: { login: 'qwen-code-ci-bot' },
          body: 'the guard checks the wrong variable\n\n<!-- qwen-review critical -->',
        }),
      ],
      'author',
      noChange,
      '',
    );
    expect(t.isBlocker).toBe(false);
  });

  // 【補足】返信どうしが互いを指す循環データでも、findRootId() のルート探索が無限ループせず終了することを確認する。
  it('survives a reply cycle without hanging', () => {
    const threads = buildThreadStatuses(
      [
        comment({ id: 1, in_reply_to_id: 2 }),
        comment({ id: 2, in_reply_to_id: 1 }),
      ],
      'author',
      noChange,
    );
    // Both point at each other; neither is a root. Nothing to report, but
    // the walk must terminate.
    // 両方がお互いを指しており、ルートがない。
    // 報告は空でよいが、探索は終了しなければならない。
    expect(threads).toHaveLength(0);
  });

  // 【補足】出力順は path → 元の行番号 → rootId で決定的（入力順に依存しない）になることを確認する。
  // 同じ PR に対する再実行で差分が出ないようにするため。
  it('sorts threads by path, then original line, then id', () => {
    const threads = buildThreadStatuses(
      [
        comment({ id: 3, path: 'src/b.ts', original_line: 1 }),
        comment({ id: 2, path: 'src/a.ts', original_line: 20 }),
        comment({ id: 1, path: 'src/a.ts', original_line: 5 }),
      ],
      'author',
      noChange,
    );
    expect(threads.map((t) => t.rootId)).toEqual([1, 2, 3]);
  });
});

// 【補足】アンカー（コメントが指す行位置）の状態の検証。GitHub は現在の差分で行が見つからないコメントの
// line を null にするので、それを outdated（期限切れ）とみなす。
describe('buildThreadStatuses — anchor status', () => {
  it('marks a line comment with null line as outdated', () => {
    const [t] = buildThreadStatuses(
      [comment({ id: 1, line: null })],
      'author',
      noChange,
    );
    expect(t.anchor.outdated).toBe(true);
    expect(t.anchor.originalLine).toBe(10);
  });

  // 【補足】ファイル単位のコメント（subject_type: 'file'）はもともと行を持たないので、line が null でも期限切れにしない。
  it('never marks a file-level comment as outdated', () => {
    const [t] = buildThreadStatuses(
      [
        comment({
          id: 1,
          line: null,
          original_line: null,
          subject_type: 'file',
        }),
      ],
      'author',
      noChange,
    );
    expect(t.anchor.outdated).toBe(false);
    expect(t.anchor.isFileLevel).toBe(true);
  });

  it('anchors code drift to original_commit_id, falling back to commit_id', () => {
    // 【補足】probe に渡される起点コミット（since）を記録するスパイ。コード変更の比較起点は
    // original_commit_id（投稿時のコミット）を優先し、無ければ commit_id、どちらも無ければ undefined になることを確認する。
    const seen: Array<string | undefined> = [];
    const probe: CodeChangeProbe = (_path, since) => {
      seen.push(since);
      return { changed: 'unknown', touchedBy: [], touchedByTotal: 0 };
    };
    buildThreadStatuses(
      [
        comment({ id: 1 }),
        comment({ id: 2, original_commit_id: undefined }),
        comment({ id: 3, original_commit_id: undefined, commit_id: undefined }),
      ],
      'author',
      probe,
    );
    expect(seen).toEqual(['oldsha', 'headsha', undefined]);
  });
});

// 【補足】スレッドに付ける判定信号（ブロッカーか、PR 著者が返信したか）と、probe の結果の受け渡しの検証。
describe('buildThreadStatuses — signals', () => {
  it('flags a blocker body and threads the probe result through', () => {
    // 【補足】本文中の「(blocker)」でブロッカーと判定され、probe が返した変更情報が code 欄にそのまま入ること、
    // staleWorktree は buildThreadStatuses の時点では常に false（ワークツリーの古さはレポート側で後から設定）であることを確認する。
    const probe: CodeChangeProbe = () => ({
      changed: true,
      touchedBy: ['abc1234', 'def5678'],
      touchedByTotal: 12,
    });
    const [t] = buildThreadStatuses(
      [comment({ id: 1, body: '🔴 Finding 1 — poll loop wedges (blocker)' })],
      'author',
      probe,
    );
    expect(t.isBlocker).toBe(true);
    expect(t.code).toEqual({
      changedSinceComment: true,
      touchedBy: ['abc1234', 'def5678'],
      touchedByTotal: 12,
      staleWorktree: false,
    });
  });

  // 【補足】「No blocking issues」のような否定表現をブロッカーと誤判定しないことの検証（対照実験付き）。
  it('does not flag a negated blocker mention', () => {
    // The body must contain a phrase carriesBlockerSignal actually MATCHES so
    // the negation branch is exercised: "blocking" hits /\bblocking\b/, and
    // the leading "No " must suppress it. (The bare plural "blockers" matches
    // no pattern at all, which would test nothing.)
    // 否定の分岐を実際に通るよう、carriesBlockerSignal に一致する語句を本文に含める。
    // blocking は単語として一致し、先頭の「No 」でその判定が解除される。
    // 複数形の blockers だけでは、そもそもどのパターンにも一致せず検証にならない。
    const [negated] = buildThreadStatuses(
      [comment({ id: 1, body: 'No blocking issues here, just a nit.' })],
      'author',
      noChange,
    );
    expect(negated.isBlocker).toBe(false);
    // Control: the same signal un-negated IS flagged, proving the false above
    // is the negation logic and not a pattern that never fired.
    // 対照として、同じ表現から否定を外せば対象になる。
    // 上の false はマッチしないパターンでなく、否定の判定に由来する。
    const [asserted] = buildThreadStatuses(
      [comment({ id: 2, body: 'This is a blocking defect.' })],
      'author',
      noChange,
    );
    expect(asserted.isBlocker).toBe(true);
  });

  // 【補足】user: null は削除済みアカウント（GitHub では ghost と表示）を表す。
  it('never reports authorReplied for a ghost author matching a ghost replier', () => {
    // A deleted PR-author account and a deleted reply account both fall back
    // to '' — without the guard they match each other.
    // 削除された PR 著者と、削除された返信者はどちらも空文字列に置き換わる。
    // 検査がなければ両者が同じアカウントに見える。
    const [t] = buildThreadStatuses(
      [comment({ id: 1 }), comment({ id: 2, in_reply_to_id: 1, user: null })],
      '',
      noChange,
    );
    expect(t.authorReplied).toBe(false);
  });

  // 【補足】GitHub のログイン名は大文字小文字を区別しないので、PR 著者の返信判定も小文字化して比較する。
  // 返信のないスレッド（id 3）は false のままであることも対照として確認している。
  it('detects a PR-author reply case-insensitively', () => {
    const threads = buildThreadStatuses(
      [
        comment({ id: 1 }),
        comment({ id: 2, in_reply_to_id: 1, user: { login: 'OrbitZore' } }),
        comment({ id: 3 }),
      ],
      'orbitzore',
      noChange,
    );
    const byRoot = new Map(threads.map((t) => [t.rootId, t]));
    expect(byRoot.get(1)!.authorReplied).toBe(true);
    expect(byRoot.get(3)!.authorReplied).toBe(false);
  });
});

// 【補足】パス（ファイル位置）を持たない全体コメントのブロッカー判定の例外規則の検証。
// Aone ではパイプライン自身のレビュー要約がこの形で一覧に入るため、自アカウントのものだけ昇格対象から外す。
describe('buildThreadStatuses — own pathless summary', () => {
  it('does not promote a pathless own-account summary to a blocker', () => {
    // Aone posts the review body as a pathless global comment, and compose
    // renders body-listed Criticals with the literal **[Critical]** prefix.
    // carriesBlockerSignal's ungated channel would promote it — but a
    // pathless thread never goes outdated and gives Step 6 no location to
    // re-read, so the re-check can never rule it fixed: the pipeline would
    // manufacture a permanent blocker every round. Pathless roots authored
    // by the reviewing account must stay out of blocker promotion.
    // Aone はレビュー本文をパスのない全体コメントとして投稿し、本文に列挙した Critical には **[Critical]** が付く。
    // carriesBlockerSignal だけなら昇格するが、この種のスレッドは outdated にならず、ステップ 6 で読み直せる位置もない。
    // 修正済みと確認する手段がないため、ラウンドごとに永続するブロッカーを作ってしまう。
    // そこでレビュー実行アカウントが書いた、パスのないルートコメントは昇格させない。
    const [summary] = buildThreadStatuses(
      [
        comment({
          id: 500,
          user: { login: 'qwen-code-ci-bot' },
          body: '**[Critical]** R1-1: the guard dereferences null',
          path: undefined,
          line: null,
          subject_type: 'file',
        }),
      ],
      'author',
      noChange,
      'qwen-code-ci-bot',
    );
    expect(summary.isBlocker).toBe(false);
    expect(summary.path).toBe('');
  });

  it('still promotes a pathless blocker from a different account', () => {
    // The exclusion targets the pipeline's own summary only; a human's
    // pathless blocker is a genuine concern and keeps its promotion.
    // 除くのは処理自身の要約だけ。
    // 人が記したパスのないブロッカーは実際の懸念なので、引き続き昇格対象とする。
    const [human] = buildThreadStatuses(
      [
        comment({
          id: 1,
          user: { login: 'a-human' },
          body: 'This is a blocking defect.',
          path: undefined,
          line: null,
          subject_type: 'file',
        }),
      ],
      'author',
      noChange,
      'qwen-code-ci-bot',
    );
    expect(human.isBlocker).toBe(true);
  });
});

// 【補足】summarizeThreads() がレポートの summary 欄（各状態に該当するスレッド数）を正しく数えるかの検証。
// 期待値の内訳: スレッド 2 件（1 と 3）、outdated 1（3 は line: null）、blockers 1（1 の本文）、
// changedSinceComment 1（src/changed.ts）、changeUnknown 1（src/other.ts）、返信あり 1、PR 著者の返信 1。
describe('summarizeThreads', () => {
  it('counts each status dimension once per thread', () => {
    const probe: CodeChangeProbe = (path) =>
      path === 'src/changed.ts'
        ? { changed: true, touchedBy: ['abc1234'], touchedByTotal: 1 }
        : { changed: 'unknown', touchedBy: [], touchedByTotal: 0 };
    const threads = buildThreadStatuses(
      [
        comment({ id: 1, path: 'src/changed.ts', body: 'this is a blocker' }),
        comment({ id: 2, in_reply_to_id: 1, user: { login: 'author' } }),
        comment({ id: 3, path: 'src/other.ts', line: null }),
      ],
      'author',
      probe,
    );
    expect(summarizeThreads(threads)).toEqual({
      threads: 2,
      outdated: 1,
      blockers: 1,
      changedSinceComment: 1,
      changeUnknown: 1,
      withReplies: 1,
      authorReplied: 1,
    });
  });
});

describe('commentStatusCommand handler — identity fail-closed', () => {
  // The same gate pr-context applies, probed at the handler level: both
  // unknown-identity shapes — a thrown lookup AND an empty login — must
  // degrade the report to an \`error\` a consumer sees, never a
  // complete-looking index that silently undercounts blockers.
  // pr-context と同じ条件をハンドラー単位で検証する。
  // 照会が例外になる場合も空のログイン名が返る場合も、レポートには利用側が識別できる error を含める。
  // 件数の少ないブロッカー索引を完全な結果として見せない。
  // 【補足】レビューボット自身が投稿した、critical の印付きルートコメント。識別照会の結果によって
  // ブロッカーとして数えるか、レポート全体を拒否するかが変わる。
  const MARKER_COMMENT = {
    id: 1,
    user: { login: 'review-bot' },
    path: 'a.ts',
    line: 3,
    body: 'the guard checks the wrong variable\n\n<!-- qwen-review critical -->',
    commit_id: 'headsha',
    original_commit_id: 'headsha',
  };

  // 【補足】handler を GitHub 経路（--host なし）で呼ぶ補助関数。handler の戻り値は同期/非同期の両方がありうるため、
  // Promise.resolve() で包んで常に await できるようにしている。`as never` は argv の型合わせのための逃げ道。
  const runHandler = (): Promise<void> =>
    Promise.resolve(
      commentStatusCommand.handler({
        pr_number: '42',
        owner_repo: 'o/r',
        out: '/tmp/comment-status/report.json',
      } as never) as void,
    );

  // 【補足】writeFileSync モックの 1 回目の呼び出しの第 2 引数（書き出した JSON 文字列）を解析して返す。
  // `?.` はオプショナルチェーンで、呼び出しが無ければ undefined になる（Java の null チェックを短く書く構文）。
  const writtenReport = () =>
    JSON.parse(csWriteFileSyncMock.mock.calls[0]?.[1] as string) as {
      error?: string;
      summary?: { blockers: number };
    };

  // 【補足】既定のシナリオ: PR 著者は 'author'、PR 先端は 'headsha'、コメントは MARKER_COMMENT 1 件、
  // 自アカウントは 'review-bot'（印の持ち主と一致）。gitOpt は null を返すのでワークツリーは「存在しない」扱いになり、
  // コード情報は unknown に縮退する（このテスト群の関心は識別判定だけなので問題ない）。
  beforeEach(() => {
    csGhMock.mockClear();
    csGhMock.mockReturnValue(
      JSON.stringify({ author: { login: 'author' }, headRefOid: 'headsha' }),
    );
    csGhApiAllMock.mockClear();
    csGhApiAllMock.mockReturnValue([MARKER_COMMENT]);
    csCurrentUserMock.mockClear();
    csCurrentUserMock.mockReturnValue('review-bot');
    csGitOptMock.mockClear();
    csGitOptMock.mockReturnValue(null);
    csWorktreePathMock.mockClear();
    csWorktreePathMock.mockReturnValue('/tmp/no-such-worktree');
    csWriteFileSyncMock.mockClear();
    csStdoutMock.mockClear();
  });

  // 【補足】ログイン名が空で印付きコメントがある場合、レポートの error 欄に理由が入る（handler 自体は例外を投げない）。
  it('refuses the report when the login is EMPTY while a critical marker is posted', async () => {
    // Exit-0-with-empty-output is a stubbed or proxied gh, not a
    // confirmed identity: with `me = ''` the marker disjunct never fires
    // and the blocker index undercounts while reading as complete.
    // gh が終了値 0 で空の出力を返す場合は、スタブやプロキシが応答しただけで識別情報を確認できていない。
    // me が空なら印の分岐が成立せず、完全そうに見える索引からブロッカーが抜ける。
    csCurrentUserMock.mockReturnValue('');
    await runHandler();
    expect(writtenReport().error).toMatch(
      /cannot determine the reviewing account/,
    );
  });

  // 【補足】照会が例外を投げる場合も、空のログイン名と同じく error 付きレポートになることを確認する。
  it('refuses the report when the lookup throws while a critical marker is posted', async () => {
    csCurrentUserMock.mockImplementation(() => {
      throw new Error('network down');
    });
    await runHandler();
    expect(writtenReport().error).toMatch(
      /cannot determine the reviewing account/,
    );
  });

  // 【補足】対照: 印を持つコメントが無ければ me が不明でも判定に影響しないため、通常どおりレポートを書く。
  it('proceeds best-effort when the login is empty and no marker is posted', async () => {
    csGhApiAllMock.mockReturnValue([
      { ...MARKER_COMMENT, body: 'plain prose' },
    ]);
    csCurrentUserMock.mockReturnValue('');
    await runHandler();
    expect(writtenReport().error).toBeUndefined();
  });

  // 【補足】正常系: 自アカウントが解決できれば、自分の印付きコメントがブロッカー 1 件として数えられる。
  it('counts the marker as a blocker when identity resolves', async () => {
    await runHandler();
    const report = writtenReport();
    expect(report.error).toBeUndefined();
    expect(report.summary?.blockers).toBe(1);
  });
});
