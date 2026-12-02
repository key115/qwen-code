/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Command-level tests: the pure core (comment-status.test.ts) and the real
// git probe (comment-status.integration.test.ts) are covered elsewhere; this
// file pins the handler wiring — the two head samples, the drift field and
// its warning, and that the report is written — with gh/git/fs mocked. A
// regression that reversed the drift comparison or dropped the warning would
// otherwise leave every other test green while live anchors were silently
// paired with stale worktree facts.
// コマンド単位のテスト。
// 状態を扱う純粋な処理は comment-status.test.ts、実際の Git 照会は comment-status.integration.test.ts で確認する。
// ここでは gh・git・fs をモックし、ハンドラーが head を2回取得し、ずれを項目と警告に反映し、レポートを書き込むことを確かめる。
// 比較の向きを逆にしたり警告を落としたりしても他のテストは通り得るが、最新のアンカーと古い作業ツリーの事実が黙って組み合わされてしまう。

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  gh: vi.fn(),
  ghApiAll: vi.fn((_p: string): unknown[] => []),
  ensureAuthenticated: vi.fn(),
  setGhHost: vi.fn(),
  gitOpt: vi.fn((..._a: string[]): string | null => null),
  untrustedGitfile: vi.fn((_t: string): string | null => null),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeStdoutLine: vi.fn(),
}));

vi.mock('./lib/gh.js', () => ({
  gh: mocks.gh,
  ghApiAll: mocks.ghApiAll,
  ensureAuthenticated: mocks.ensureAuthenticated,
  setGhHost: mocks.setGhHost,
  currentUser: vi.fn(() => 'octocat'),
}));

vi.mock('./lib/git.js', () => ({
  gitOpt: mocks.gitOpt,
}));

// PARTIAL for the same reason as paths.js below: only `untrustedGitfile` is
// steered — the trust-gate divergence cases need it answering differently on
// two successive calls — and a total mock would silently delete the module's
// other exports from the handler's import graph.
// 下の paths.js と同じ理由で部分的なモックにする。
// 変更するのは untrustedGitfile だけで、信頼判定の不一致を確かめるには連続する2回の呼び出しが別の値を返す必要がある。
// 全体をモックすると、ハンドラーのインポート先から他のエクスポートまで黙って消える。
vi.mock('./lib/worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/worktree.js')>()),
  untrustedGitfile: mocks.untrustedGitfile,
}));

// PARTIAL, not a replacement: only `worktreePath` is being steered, and a
// total mock silently deletes every other export — which broke this suite the
// moment the handler's import graph reached `REVIEW_TMP_DIR` through the
// worktree gate. `importOriginal` keeps the module's real surface behind the
// one value the fixtures choose.
// 制御するのは worktreePath だけなので部分的にモックする。
// 全置換では他のエクスポートも消え、作業ツリーの検査経由でハンドラーが REVIEW_TMP_DIR に到達した際にテストが壊れた。
// importOriginal を使い、テストで選ぶ一つの値以外は実際のモジュールのままにする。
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

const { commentStatusCommand } = await import('./comment-status.js');

async function run(ownerRepo = 'o/r') {
  const handler = commentStatusCommand.handler;
  if (!handler) throw new Error('handler missing');
  await handler({
    _: [],
    $0: 'qwen',
    pr_number: '7632',
    owner_repo: ownerRepo,
    out: '/repo/.qwen/tmp/qwen-review-pr-7632-comment-status.json',
  } as unknown as Parameters<typeof handler>[0]);
}

function reportWritten() {
  const call = mocks.writeFileSync.mock.calls.find(([p]) =>
    String(p).endsWith('comment-status.json'),
  );
  if (!call) throw new Error('report not written');
  return JSON.parse(String(call[1]));
}

function warnings() {
  return mocks.writeStdoutLine.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith('warning:'));
}

// gh('pr','view',…) is called for author+head, then again for the second
// head sample. This drives both from one queue.
// gh の pr view は著者と head の取得時、次いで head の2回目の取得時に呼ぶ。
// 両方の結果を一つのキューから順に渡す。
function queueHeads(before: string, after: string, author = 'octocat') {
  let n = 0;
  mocks.gh.mockImplementation((..._args: string[]) => {
    n += 1;
    return n === 1
      ? JSON.stringify({ author: { login: author }, headRefOid: before })
      : JSON.stringify({ headRefOid: after });
  });
}

describe('comment-status handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ghApiAll.mockReturnValue([]);
    // Worktree HEAD matches the (stable) live head by default: no drift.
    // 既定では作業ツリーの HEAD が変化していない現在の head に一致し、ずれはない。
    mocks.gitOpt.mockImplementation((...args: string[]) =>
      args.includes('rev-parse') ? 'headA' : null,
    );
  });

  it('reports no drift and writes the report when heads all agree', async () => {
    queueHeads('headA', 'headA');
    await run();
    const report = reportWritten();
    expect(report.headDrift).toBe(false);
    expect(report.headMovedDuringFetch).toBe(false);
    expect(report.liveHeadSha).toBe('headA');
    expect(warnings()).toEqual([]);
  });

  it('flags drift, warns, and denormalizes staleWorktree onto each thread when the worktree lags', async () => {
    // A thread must be present so the denormalization loop is actually
    // exercised: with zero threads it iterates over nothing and would pass
    // even if the block were removed.
    // 非正規化のループを実際に通るよう、スレッドを置く。
    // 0件のままではループ本体を消しても何も反復せずテストが通る。
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    queueHeads('headB', 'headB'); // live head B, worktree still at headA（現在の head は B、作業ツリーは引き続き headA。）
    await run();
    const report = reportWritten();
    expect(report.headDrift).toBe(true);
    expect(report.headMovedDuringFetch).toBe(false);
    expect(report.threads[0].code.staleWorktree).toBe(true);
    expect(warnings().join('\n')).toContain('worktree HEAD');
  });

  it('threads --host to setGhHost so a GHE review targets the right host', async () => {
    queueHeads('headA', 'headA');
    const handler = commentStatusCommand.handler;
    if (!handler) throw new Error('handler missing');
    await handler({
      _: [],
      $0: 'qwen',
      pr_number: '7632',
      owner_repo: 'o/r',
      out: '/repo/.qwen/tmp/qwen-review-pr-7632-comment-status.json',
      host: 'github.example.com',
    } as unknown as Parameters<typeof handler>[0]);
    expect(mocks.setGhHost).toHaveBeenCalledWith('github.example.com');
  });

  it('flags a push that raced the comments fetch, recording both samples', async () => {
    // Worktree happens to match the post-fetch head, but the head MOVED
    // during the fetch — anchor facts may be mixed across commits.
    // 作業ツリーはたまたま取得後の head と一致したが、取得中に head は動いた。
    // アンカーについての事実が異なるコミットにまたがっている可能性がある。
    mocks.gitOpt.mockImplementation((...args: string[]) =>
      args.includes('rev-parse') ? 'headB' : null,
    );
    queueHeads('headA', 'headB');
    await run();
    const report = reportWritten();
    expect(report.headMovedDuringFetch).toBe(true);
    expect(report.headDrift).toBe(true);
    expect(report.liveHeadBefore).toBe('headA');
    expect(report.liveHeadSha).toBe('headB');
    expect(warnings().join('\n')).toContain('moved during the comments fetch');
  });

  it('does not mark threads staleWorktree when the head raced but the worktree matches the final head', async () => {
    // Worktree is at headB (the final live head); the head merely moved
    // mid-fetch. The checkout is NOT superseded, so staleWorktree must stay
    // false even though headDrift/headMovedDuringFetch are true.
    // 作業ツリーは最終的な headB にあり、取得中に head が動いただけなので古いチェックアウトではない。
    // headDrift と headMovedDuringFetch が真でも staleWorktree は偽のままとする。
    mocks.gitOpt.mockImplementation((...args: string[]) =>
      args.includes('rev-parse') ? 'headB' : null,
    );
    // One thread so we can inspect its code facts.
    // コードについて得た情報を確認するためスレッドを一つ用意する。
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    queueHeads('headA', 'headB');
    await run();
    const report = reportWritten();
    expect(report.headMovedDuringFetch).toBe(true);
    expect(report.threads[0].code.staleWorktree).toBe(false);
  });

  it('warns and flags worktreeMissing when the worktree is absent', async () => {
    // gitOpt returns null for everything (no worktree): every thread's code
    // facts are unknown, which must not pass silently.
    // 作業ツリーがなくすべての gitOpt が null を返す。
    // この場合、すべてのスレッドのコードについての事実が不明であることを黙って見過ごさない。
    mocks.gitOpt.mockReturnValue(null);
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    queueHeads('headA', 'headA');
    await run();
    const report = reportWritten();
    expect(report.worktreeMissing).toBe(true);
    expect(report.threads[0].code.changedSinceComment).toBe('unknown');
    expect(warnings().join('\n')).toContain('no worktree at');
  });

  it('rejects an owner_repo with no slash (a caller error, not runtime degradation)', async () => {
    await expect(run('ownerrepo')).rejects.toThrow(/owner\/repo/);
  });

  it('warns when the report exceeds the read_file truncation threshold', async () => {
    // A big PR pushes the JSON past ~25k chars; the size warning is the only
    // signal a consumer gets before a silent isTruncated on cut, unparseable
    // JSON. Generate enough threads to cross the threshold.
    // 大型PRでは JSON が約2万5千文字を超え得る。
    // 切り詰めで解析不能な JSON に isTruncated が付く前に、利用側へ伝わる唯一の合図はサイズの警告である。
    // そのしきい値を超えるだけのスレッドを作る。
    mocks.ghApiAll.mockReturnValue(
      Array.from({ length: 200 }, (_, i) => ({
        id: i + 1,
        user: { login: `reviewer-with-a-longish-name-${i}` },
        path: `packages/cli/src/commands/review/some/deep/path/file-${i}.ts`,
        line: i + 1,
        original_line: i + 1,
        original_commit_id: `commit-sha-placeholder-${i}`,
        subject_type: 'line',
        body: `A finding body number ${i} with enough text to add weight.`,
      })),
    );
    queueHeads('headA', 'headA');
    await run();
    expect(warnings().join('\n')).toMatch(/chars; read_file returns the first/);
  });

  it('degrades gracefully when gh auth fails: no throw, empty report, warning', async () => {
    // SKILL.md promises this command cannot kill the pipeline on an auth or
    // network failure. A throw must become a minimal empty report + warning,
    // not an unhandled rejection.
    // SKILL.md の約束どおり、認証やネットワークの不調でこのコマンドが全処理を止めないことを確かめる。
    // 例外を未処理の拒否にせず、空の最小レポートと警告に変える。
    mocks.ensureAuthenticated.mockImplementation(() => {
      throw new Error('gh CLI is not authenticated. Run `gh auth login`.');
    });

    await expect(run()).resolves.toBeUndefined();
    const report = reportWritten();
    expect(report.threads).toEqual([]);
    expect(report.error).toContain('not authenticated');
    expect(warnings().join('\n')).toContain('comment-status failed');
    // The degraded report carries the SAME shape as success so a consumer
    // reading headDrift/summary gets a neutral value, not a misleading
    // `undefined` (which reads as "no drift").
    // 取得に失敗した場合も成功時と同じ形式で報告し、headDrift や summary を読む利用側には、ずれがないと誤解しやすい undefined でなく中立の値を渡す。
    expect(report.headDrift).toBe(false);
    expect(report.summary).toMatchObject({ threads: 0, blockers: 0 });
    expect(report.inlineComments).toBe(0);
    // worktreeMissing must not contradict worktreeHeadSha: null.
    // worktreeMissing の値と worktreeHeadSha が null であることが矛盾しないようにする。
    expect(report.worktreeHeadSha).toBeNull();
    expect(report.worktreeMissing).toBe(true);
    // prAuthor is null (not '') when degraded: '' is reserved for a legitimately
    // absent author on the success path, so a structural null keeps a total
    // index failure distinguishable from a deleted PR-author account.
    // 取得失敗時の prAuthor は null にする。
    // 空文字列は正常な取得で著者が実際に存在しない場合に使うため、全体の索引の取得失敗と著者アカウントの削除を構造上区別できるようにする。
    expect(report.prAuthor).toBeNull();
  });

  it('keeps the already-fetched comments when the second head sample fails', async () => {
    // The comments were fetched successfully; a transient failure on the
    // race-detection head sample (the SECOND gh pr view) must fall back to
    // liveHeadBefore rather than discarding everything into a degraded report.
    // clearAllMocks does not reset implementations, so pin auth to a no-op in
    // case a prior test left a throwing one (this must NOT take the degraded
    // path).
    // コメントの取得は成功している。
    // 競合検知のための2回目の gh pr view だけが一時的に失敗したら、すべてを破棄した失敗レポートにせず liveHeadBefore を使う。
    // clearAllMocks は実装を戻さないため、先行テストで例外を出す認証処理が残っていても影響しないよう、認証を何もしない実装に固定する。
    mocks.ensureAuthenticated.mockImplementation(() => {});
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    let n = 0;
    mocks.gh.mockImplementation((..._args: string[]) => {
      n += 1;
      if (n === 1) {
        return JSON.stringify({
          author: { login: 'octocat' },
          headRefOid: 'headA',
        });
      }
      throw new Error('gh pr view: 502 Bad Gateway');
    });
    await run();
    const report = reportWritten();
    // Not degraded: no top-level error, comments survived.
    // 全体の失敗扱いではないので、トップレベルにはエラーがなく、コメントが残る。
    expect(report.error).toBeUndefined();
    expect(report.inlineComments).toBe(1);
    expect(report.threads).toHaveLength(1);
    // Fell back to the pre-fetch sample: liveHeadAfter === liveHeadBefore, so
    // headMovedDuringFetch reads false (the safe "head did not move" default).
    // 取得前の値に戻した結果 liveHeadAfter と liveHeadBefore が一致し、headMovedDuringFetch は安全側の既定である「head は動かなかった」を表す偽になる。
    expect(report.liveHeadBefore).toBe('headA');
    expect(report.liveHeadSha).toBe('headA');
    expect(report.headMovedDuringFetch).toBe(false);
  });

  // The probe a self-gated report would produce real facts through: the repo
  // answers inside-work-tree, ancestry yes, one touching commit.
  // レポートと別に検査すると実際の事実を返せる照会を用意する。
  // リポジトリ内の作業ツリーであると応答し、祖先関係は真、該当するコミットが一つ。
  function probeAnswering() {
    mocks.gitOpt.mockImplementation((...args: string[]) => {
      if (args.includes('--is-inside-work-tree')) return 'true';
      if (args.includes('merge-base')) return '';
      if (args.includes('log')) return 'deadbeef';
      if (args.includes('rev-parse')) return 'headA';
      return null;
    });
  }

  it('never pairs an untrusted verdict with measured thread facts — the gate is asked ONCE', async () => {
    // The trust gate was evaluated twice per run — report level and inside
    // the probe — and the two answers could diverge (a timeout on one side,
    // a pointer swapped between them). First call refusing, second clean,
    // the old pairing certified `worktreeUntrusted` beside REAL code facts:
    // the report's own `threads[]` contradicting its trust state.
    // 以前は信頼の検査をレポート全体と照会内で個別に行い、片側だけのタイムアウトや間に入るポインターの交換で結果が食い違い得た。
    // 1回目が拒否、2回目が許可だと、worktreeUntrusted と実測のコード情報を一緒に載せ、レポート自身の信頼状態と threads[] が矛盾した。
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    probeAnswering();
    let n = 0;
    mocks.untrustedGitfile.mockImplementation(() =>
      ++n === 1
        ? 'resolves to an admin entry inside the review temp dir'
        : null,
    );
    try {
      queueHeads('headA', 'headA');
      await run();
      const report = reportWritten();
      expect(mocks.untrustedGitfile).toHaveBeenCalledTimes(1);
      expect(report.worktreeUntrusted).toContain('review temp dir');
      expect(report.worktreeHeadSha).toBeNull();
      expect(report.threads[0].code.changedSinceComment).toBe('unknown');
    } finally {
      mocks.untrustedGitfile.mockImplementation(() => null);
    }
  });

  it('never pairs a clean verdict and a live HEAD with all-unknown facts — the same single answer', async () => {
    // The mirror divergence: first call clean, second refusing. The old
    // pairing wrote `worktreeUntrusted: null` and a populated HEAD beside
    // thread facts the probe had degraded to `unknown` — a report that
    // claims trust while its own payload measured nothing.
    // 逆に1回目が許可、2回目が拒否の場合。
    // 以前は worktreeUntrusted が null で HEAD も入る一方、各スレッドの照会結果は unknown に落ち、何も測定できていないのに信頼できると示すレポートになった。
    mocks.ghApiAll.mockReturnValue([
      {
        id: 1,
        user: { login: 'r' },
        path: 'a.ts',
        line: 1,
        original_commit_id: 's',
      },
    ]);
    probeAnswering();
    let n = 0;
    mocks.untrustedGitfile.mockImplementation(() =>
      ++n === 1
        ? null
        : 'resolves to an admin entry inside the review temp dir',
    );
    try {
      queueHeads('headA', 'headA');
      await run();
      const report = reportWritten();
      expect(mocks.untrustedGitfile).toHaveBeenCalledTimes(1);
      expect(report.worktreeUntrusted).toBeNull();
      expect(report.worktreeHeadSha).toBe('headA');
      expect(report.threads[0].code.changedSinceComment).toBe(true);
    } finally {
      mocks.untrustedGitfile.mockImplementation(() => null);
    }
  });
});
