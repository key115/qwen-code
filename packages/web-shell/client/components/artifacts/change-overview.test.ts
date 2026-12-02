import { describe, expect, it } from 'vitest';
import type { DaemonGitCommitDetail } from '@qwen-code/sdk/daemon';
import {
  buildCommitFallbackUnits,
  commitFallbackRange,
  isSafeSingleRef,
  prRepoFromUrl,
  prUnavailableCauseFromError,
} from './change-overview';

// 【補足】このファイルの役割: change-overview.ts（「変更概要」パネルの純粋ロジック。useChangeOverview.ts が使い、
// ChangeOverviewPanel.tsx が描画する）のテスト。主な検証対象:
// - commitFallbackRange: PR に紐付かないローカルコミットを列挙する git 範囲文字列（'X..HEAD'）の組み立て
// - buildCommitFallbackUnits: コミット一覧と詳細から表示単位（納品単位）への変換
// - prRepoFromUrl / prUnavailableCauseFromError: PR URL の解析と、PR 情報取得失敗の原因分類
// - isSafeSingleRef: daemon に渡す git ref の安全性チェック（コマンドのオプション注入を防ぐ）

// 【補足】DaemonGitCommitDetail（コミット 1 件の詳細）のテスト用ファクトリ。既定は 1 ファイル +3/-1 で、
// overrides（Partial<T> = 全プロパティを省略可能にした型）で一部だけ上書きできる。

function detail(
  overrides: Partial<DaemonGitCommitDetail> = {},
): DaemonGitCommitDetail {
  return {
    v: 1,
    workspaceCwd: '/work',
    available: true,
    files: [{ path: 'a.ts', added: 3, removed: 1, isBinary: false }],
    filesCount: 1,
    linesAdded: 3,
    linesRemoved: 1,
    ...overrides,
  };
}

// 【補足】範囲の起点は「セッション開始時のコミット」を優先し、無ければベースブランチを使う。
// どちらも信頼できないときは undefined（範囲を作らない）、危険な ref のときは null（拒否）を返す、という
// 2 種類の「作らない」結果を区別していることを検証する。
describe('commitFallbackRange', () => {
  it('scopes to commits after the session start commit', () => {
    expect(commitFallbackRange('abc1234', 'origin/main')).toBe('abc1234..HEAD');
  });

  it('prefers the start commit over the base branch', () => {
    expect(commitFallbackRange('abc1234', 'origin/main')).toBe('abc1234..HEAD');
    expect(commitFallbackRange('abc1234', undefined)).toBe('abc1234..HEAD');
  });

  it('falls back to the base branch when no start commit is recorded', () => {
    expect(commitFallbackRange(undefined, 'origin/main')).toBe(
      'origin/main..HEAD',
    );
  });

  it('suppresses when neither a start commit nor a base branch is known', () => {
    // No trustworthy boundary: the overview must not walk HEAD unscoped and
    // re-list pre-session history as this session's loose work.
    // 信頼できる境界が無い: 概要表示が範囲を限定せずに HEAD から辿り、セッション開始前の履歴を
    // このセッションの未整理の作業として再列挙してはならない。
    expect(commitFallbackRange(undefined, undefined)).toBeUndefined();
  });

  it('treats the detached-HEAD sentinel as no baseline, not HEAD..HEAD', () => {
    // The daemon records baseBranch verbatim from the branch probe, whose
    // detached-HEAD value is the literal 'HEAD' (session.ts treats it as a
    // sentinel too). HEAD..HEAD is always empty and would silently render a
    // committing session as having no loose commits; suppress instead.
    // daemon はブランチ調査の結果を baseBranch にそのまま記録し、detached HEAD（ブランチに属さない状態）の
    // ときの値はリテラルの 'HEAD' になる（session.ts もこれを番兵値として扱う）。HEAD..HEAD は常に空なので、
    // コミットしているセッションを「未整理のコミットなし」と黙って表示してしまう。代わりに抑止する。
    expect(commitFallbackRange(undefined, 'HEAD')).toBeUndefined();
  });

  it('refuses a ref the daemon range whitelist would drop', () => {
    // git permits these refs, but isSafeLogRange rejects them; composing the
    // range would make the daemon run an unscoped git log instead. Return the
    // null "refuse" sentinel for both the start commit and the base branch.
    // git はこれらの ref を許すが、isSafeLogRange は拒否する。そのまま範囲を組み立てると daemon は
    // 範囲指定なしの git log を実行してしまう。開始コミットとベースブランチのどちらについても、
    // 「拒否」を表す番兵値 null を返す。
    expect(commitFallbackRange(undefined, 'feat@2026')).toBeNull();
    expect(commitFallbackRange(undefined, 'user#42')).toBeNull();
    expect(commitFallbackRange(undefined, '-leading')).toBeNull();
    expect(commitFallbackRange(undefined, '分支')).toBeNull();
    expect(commitFallbackRange('feat@2026', undefined)).toBeNull();
    // The valid start-commit and base forms must keep working.
    // 正当な開始コミットとベースブランチの形式は引き続き動かなければならない。
    expect(commitFallbackRange('abc1234', undefined)).toBe('abc1234..HEAD');
    expect(commitFallbackRange(undefined, 'origin/main')).toBe(
      'origin/main..HEAD',
    );
  });
});

// 【補足】git log の結果（新しい順の entries）と sha → 詳細 の Map から表示単位を作る処理の検証。
// マージコミット（親が 2 つ以上）や詳細が取れないコミットは除外されること、行数・ファイル数の集計が
// 正しいこと、ファイル行が上限で切られたときに hiddenCount（隠れた件数）を出すことを確認する。
describe('buildCommitFallbackUnits', () => {
  const entries = [
    { sha: 'c3', shortSha: 'c3', subject: 'third', parents: ['c2'] },
    { sha: 'c2', shortSha: 'c2', subject: 'second', parents: ['c1'] },
    { sha: 'c1', shortSha: 'c1', subject: 'first', parents: [] },
  ];

  it('maps entries with detail into commit units', () => {
    const details = new Map([
      ['c3', detail()],
      ['c2', detail({ linesAdded: 5, linesRemoved: 0 })],
    ]);
    const units = buildCommitFallbackUnits(entries, details);
    expect(units).toHaveLength(2);
    expect(units[0]).toMatchObject({
      kind: 'commit',
      id: 'commit:c3',
      sha: 'c3',
      subject: 'third',
      additions: 3,
      deletions: 1,
      files: [{ path: 'a.ts', additions: 3, deletions: 1 }],
    });
    expect(units[1]).toMatchObject({ id: 'commit:c2', additions: 5 });
  });

  it('skips merge commits', () => {
    const mergeEntries = [
      { sha: 'm1', shortSha: 'm1', subject: 'merge', parents: ['a', 'b'] },
      ...entries,
    ];
    const details = new Map([
      ['m1', detail()],
      ['c3', detail()],
    ]);
    const units = buildCommitFallbackUnits(mergeEntries, details);
    expect(units.map((unit) => unit.id)).toEqual(['commit:c3']);
  });

  it('skips commits whose detail is missing or unavailable', () => {
    const details = new Map([
      ['c3', detail({ available: false })],
      ['c2', detail()],
    ]);
    const units = buildCommitFallbackUnits(entries, details);
    expect(units.map((unit) => unit.id)).toEqual(['commit:c2']);
  });

  it('returns an empty list when there are no entries', () => {
    expect(buildCommitFallbackUnits([], new Map())).toEqual([]);
  });

  it('surfaces hiddenCount when the commit detail caps its file rows', () => {
    // A 60-file commit whose detail lists only 50 rows (the route's cap) must
    // report the 10 missing files, not silently truncate.
    // 60 ファイルのコミットで、詳細がルートの上限により 50 行しか列挙しない場合、
    // 黙って切り捨てるのではなく、欠けた 10 ファイル分を報告しなければならない。
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `src/f${i}.ts`,
      added: 1,
      removed: 0,
      isBinary: false,
    }));
    const details = new Map([
      ['c3', detail({ files, filesCount: 60, linesAdded: 60 })],
    ]);
    const units = buildCommitFallbackUnits([entries[0]!], details);
    expect(units[0]).toMatchObject({
      id: 'commit:c3',
      filesCount: 60,
      hiddenCount: 10,
    });
    expect(units[0]!.files).toHaveLength(50);
  });
});

// 【補足】PR の URL から 'ホスト/オーナー/リポジトリ' を取り出し、gh コマンドの --repo に渡す形にする処理の検証。
// GitHub Enterprise のホスト・ポートを保持すること、PR 以外や不正な URL は undefined にすることを確認する。
describe('prRepoFromUrl', () => {
  it('extracts host/owner/repo from a GitHub PR URL', () => {
    // The host rides through to gh --repo: dropping it would resolve the slug
    // on github.com (or GH_HOST) instead of the PR's own host.
    // ホストは gh --repo までそのまま引き継がれる: ホストを落とすと、PR 自身のホストではなく
    // github.com（または環境変数 GH_HOST）上でリポジトリ名が解決されてしまう。
    expect(
      prRepoFromUrl('https://github.com/QwenLM/qwen-code/pull/17378'),
    ).toBe('github.com/QwenLM/qwen-code');
  });

  it('keeps an Enterprise host (and port) instead of dropping it', () => {
    expect(prRepoFromUrl('https://ghe.corp/o/r/pull/7')).toBe('ghe.corp/o/r');
    expect(prRepoFromUrl('https://ghe.corp:8443/o/r/pull/7')).toBe(
      'ghe.corp:8443/o/r',
    );
  });

  it('accepts dotted and dashed slugs', () => {
    expect(prRepoFromUrl('https://github.com/my.org/my-repo/pull/1')).toBe(
      'github.com/my.org/my-repo',
    );
  });

  it('returns undefined for non-PR or malformed URLs', () => {
    expect(prRepoFromUrl('https://github.com/o/r')).toBeUndefined();
    expect(prRepoFromUrl('https://github.com/o/r/issues/1')).toBeUndefined();
    expect(prRepoFromUrl('not a url')).toBeUndefined();
    expect(prRepoFromUrl('')).toBeUndefined();
    // A host carrying userinfo or a scheme is not a bare hostname[:port].
    // ユーザー情報（user@）やスキームを含むホストは、素の hostname[:port] ではないので拒否する。
    expect(prRepoFromUrl('https://user@ghe.corp/o/r/pull/7')).toBeUndefined();
  });
});

// 【補足】PR ファイル一覧取得の失敗を、'cli'（gh コマンドが使えない）/ 'route'（daemon が古く 404）/
// 'error'（その他・再試行可能）に分類できることを確認する。パネルが原因に応じた案内を出すために必要。
describe('prUnavailableCauseFromError', () => {
  it('classifies gh-missing, old-daemon 404, and other failures distinctly', () => {
    expect(
      prUnavailableCauseFromError({
        status: 502,
        body: { code: 'github_cli_unavailable' },
      }),
    ).toBe('cli');
    expect(prUnavailableCauseFromError({ status: 404, body: {} })).toBe(
      'route',
    );
    expect(
      prUnavailableCauseFromError({
        status: 502,
        body: { code: 'github_pr_files_failed' },
      }),
    ).toBe('error');
    expect(prUnavailableCauseFromError(new Error('network'))).toBe('error');
    expect(prUnavailableCauseFromError(undefined)).toBe('error');
  });
});

// 【補足】バイナリファイルの行に isBinary フラグが引き継がれることを確認する（パネルが "+0 -0" ではなく
// バイナリである印を表示できるようにするため）。
describe('buildCommitFallbackUnits binary rows', () => {
  it('carries isBinary so the panel can render a marker, not +0 -0', () => {
    const entries = [
      { sha: 'c1', shortSha: 'c1', subject: 'asset', parents: [] },
    ];
    const details = new Map([
      [
        'c1',
        detail({
          files: [{ path: 'logo.png', added: 0, removed: 0, isBinary: true }],
          filesCount: 1,
        }),
      ],
    ]);
    const units = buildCommitFallbackUnits(entries, details);
    expect(units[0]!.files[0]).toMatchObject({
      path: 'logo.png',
      isBinary: true,
    });
  });
});

// Parity with the daemon's authoritative single-ref whitelist
// (core/utils/gitDiff.ts isSafeSingleRef, pinned by gitDiff.test.ts on these
// same samples). web-shell cannot import core across the package boundary, so
// both predicates are bound to this canonical table: a divergence in either
// the client mirror or the daemon guard breaks its own suite. The client uses
// this to gate the base-branch exclusion — a ref the daemon would reject must
// not be composed into `--not`, and a safe ref must not be silently dropped.
//
// 日本語
// daemon 側の正となる単一 ref 許可リスト（core/utils/gitDiff.ts の isSafeSingleRef。gitDiff.test.ts が
// これと同じサンプルで固定している）との一致を保証する。web-shell はパッケージ境界を越えて core を
// import できないため、両方の判定関数をこの正準の表に縛り付けている: クライアント側の写しと daemon 側の
// ガードのどちらかがずれれば、それぞれのテストスイートが失敗する。クライアントはこれを使ってベースブランチの
// 除外を制御する — daemon が拒否するであろう ref を `--not` に組み込んではならず、安全な ref を黙って
// 捨ててもならない。
describe('isSafeSingleRef mirrors the daemon single-ref whitelist', () => {
  it.each([
    'main',
    'origin/main',
    'upstream/main',
    'feat/x',
    'feat-branch',
    'feat_branch',
    'v1.2.3',
    'HEAD',
    'HEAD~1',
    'HEAD^',
    'abc1234',
    'a'.repeat(40),
  ])('accepts the safe ref %s', (ref) => {
    expect(isSafeSingleRef(ref)).toBe(true);
  });

  it.each([
    '-n1', // leading '-' clause: git's short --max-count option （先頭 '-' 規則: git の短い --max-count オプション）
    '--max-count=1', // leading '-' clause: a long option git would accept （先頭 '-' 規則: git が受け付ける長いオプション）
    '--upload-pack=evil', // leading '-' clause （先頭が '-' の規則）
    '-leading', // leading '-' clause （先頭が '-' の規則）
    'HEAD..HEAD~1', // '..' clause: a valid revision range （'..' 規則: 有効なリビジョン範囲）
    'a..b', // '..' clause （'..' を含む規則）
    'feat@2026', // charset clause: '@' is legal in a git branch name （文字種規則: '@' は git のブランチ名としては合法）
    'HEAD;rm', // charset clause: shell metacharacter （文字種規則: シェルのメタ文字）
    '^HEAD', // leading '^' clause: --not XORs negation into inclusion （先頭 '^' 規則: --not と否定が打ち消し合い「含める」指定に反転する）
  ])('rejects the unsafe ref %s', (ref) => {
    expect(isSafeSingleRef(ref)).toBe(false);
  });
});
