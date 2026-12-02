// 【補足】このファイルの役割: 「変更概要（change overview）」パネルの純粋ロジック（React 非依存）。
// セッションの成果を「納品単位（delivery unit）」= 未コミット変更 / 紐付いた PR / PR に含まれない
// ローカルコミット に分けて表示するための型定義と、URL 解析・エラー分類・git 範囲文字列の組み立て・
// コミット一覧から表示単位への変換を担う。主な呼び出し元は useChangeOverview.ts（React フック）で、
// その結果を ChangeOverviewPanel.tsx が描画する。テストしやすいよう副作用のない関数として切り出している。
import type { DaemonGitCommitDetail } from '@qwen-code/sdk/daemon';

/** One delivery unit in the change overview: a batch of changed files. （変更概要における 1 つの納品単位: 変更ファイルのまとまり） */
// 【注意: 実装との差異】このインターフェース自体は「1 ファイル分」の変更行数を表す。
// 「納品単位（変更ファイルのまとまり）」に当たるのは下の ChangeOverviewUnit で、その files 配列の要素がこの型。
export interface ChangeOverviewFile {
  path: string;
  additions: number;
  deletions: number;
  /** Binary rows carry zero counts by design; render a marker, not "+0 -0". （バイナリファイルの行は仕様上 追加/削除数が 0 になるので、"+0 -0" ではなく専用の印を表示する） */
  isBinary?: boolean;
}

/** Why a PR's file list could not be fetched, so the panel can say so honestly. （PR のファイル一覧を取得できなかった理由。パネルが原因を正直に表示できるようにする） */
// 【補足】'cli' = gh コマンドが使えない、'route' = daemon が古く API ルートが無い（404）、'error' = その他の再試行可能な失敗。
export type PrUnavailableCause = 'cli' | 'route' | 'error';

// 【補足】納品単位を表す判別可能なユニオン型（kind で種類を判別）。
// - 'uncommitted': 作業ツリーの未コミット変更（常に 1 つ、id も固定）
// - 'pr': セッションに紐付いた PR。state が 'unavailable' なら files は空で、unavailableCause に理由
// - 'commit': どの PR にも含まれないセッション中のコミット（コミットフォールバック）
// 共通の filesCount は総ファイル数、hiddenCount は上限により一覧に載らなかったファイル数。
export type ChangeOverviewUnit =
  | {
      kind: 'uncommitted';
      id: 'uncommitted';
      files: ChangeOverviewFile[];
      additions: number;
      deletions: number;
      filesCount: number;
      hiddenCount: number;
    }
  | {
      kind: 'pr';
      id: string;
      number: number;
      title: string;
      url: string;
      /** 'unavailable' when the file list could not be fetched. （ファイル一覧を取得できなかった場合は 'unavailable'） */
      state: 'ready' | 'unavailable';
      /** Present when state is 'unavailable'; names the actual failure cause. （state が 'unavailable' のときだけ存在し、実際の失敗原因を示す） */
      unavailableCause?: PrUnavailableCause;
      files: ChangeOverviewFile[];
      additions: number;
      deletions: number;
      filesCount: number;
      hiddenCount: number;
    }
  | {
      kind: 'commit';
      id: string;
      sha: string;
      shortSha: string;
      subject: string;
      files: ChangeOverviewFile[];
      additions: number;
      deletions: number;
      filesCount: number;
      hiddenCount: number;
    };

/**
 * The `[host/]owner/repo` a bound PR's URL points at, so its file list is
 * resolved in that repository rather than by number in the session's checkout
 * (a same number in another repo is a different PR). The host is carried
 * through to `gh --repo` in its documented [HOST/]OWNER/REPO form: dropping it
 * would resolve an Enterprise PR's slug on github.com and could render a
 * foreign same-numbered PR's files under this PR's heading. Returns undefined
 * for anything that is not a plain GitHub PR URL with a valid slug and a bare
 * hostname[:port] host.
 *
 * 日本語
 * 紐付いた PR の URL が指す `[host/]owner/repo` を返す。PR のファイル一覧を、セッションの
 * チェックアウト内で番号だけを頼りに解決するのではなく、その URL のリポジトリで解決するため
 * （別リポジトリの同じ番号は別の PR）。ホストは `gh --repo` が文書化している [HOST/]OWNER/REPO 形式で
 * そのまま渡す。ホストを落とすと GitHub Enterprise の PR のスラッグを github.com で解決してしまい、
 * 同じ番号の無関係な PR のファイルをこの PR の見出しの下に表示しかねない。
 * 素の GitHub PR URL で、スラッグが妥当で、ホストが素の hostname[:port] でない場合は undefined を返す。
 * 【補足】例: `https://github.com/foo/bar/pull/12` → `github.com/foo/bar`。
 * 結果は useChangeOverview.ts から ws.workspaceGitHubPullRequestFiles() の repo 引数に渡される。
 * 正規表現で文字種を厳しく絞るのは、gh コマンドの引数に不正な値（オプション注入等）を渡さないため。
 */
export function prRepoFromUrl(url: string): string | undefined {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url);
  if (!match) return undefined;
  const repo = `${match[2]}/${match[3]}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return undefined;
  const host = match[1]!;
  if (!/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host)) return undefined;
  return `${host}/${repo}`;
}

/**
 * Classify a failed PR-files fetch from the daemon error's wire shape, so the
 * panel names the real cause instead of always blaming a missing `gh` or an
 * old daemon. `github_cli_unavailable` → gh missing; a 404 → the daemon
 * predates the route; anything else (expired token, rate limit, transient
 * daemon error) → a generic retryable failure.
 *
 * 日本語
 * PR ファイル取得の失敗を、daemon エラーの通信上の形（wire shape）から分類する。これによりパネルは
 * 常に「gh が無い」「daemon が古い」と決めつけず、本当の原因を示せる。`github_cli_unavailable` → gh が無い、
 * 404 → daemon がそのルート登場以前のバージョン、それ以外（トークン期限切れ・レート制限・一時的な
 * daemon エラー）→ 汎用の再試行可能な失敗。
 * 【補足】error は unknown 型（何が投げられたか分からない）なので、`as { status?: unknown }` で
 * 部分的な形として読み、typeof で安全に確認している（Java の catch(Exception) と違い型が保証されない）。
 */
export function prUnavailableCauseFromError(
  error: unknown,
): PrUnavailableCause {
  if (typeof error !== 'object' || error === null) return 'error';
  const status = (error as { status?: unknown }).status;
  const body = (error as { body?: unknown }).body;
  const code =
    typeof body === 'object' && body !== null
      ? (body as { code?: unknown }).code
      : undefined;
  if (code === 'github_cli_unavailable') return 'cli';
  if (status === 404) return 'route';
  return 'error';
}

/**
 * Mirror of the daemon's `isSafeLogRange` predicate for a single ref. A base
 * branch git permits but the whitelist rejects (e.g. `feat@2026`) would make
 * the daemon silently drop the range and run an unscoped `git log`, re-listing
 * pre-session history; refuse to compose such a range instead.
 *
 * 日本語
 * daemon 側の `isSafeLogRange` 判定を 1 つの ref について再現したもの。git は許すがホワイトリストが
 * 拒否するベースブランチ名（例: `feat@2026`）を使うと、daemon は範囲指定を黙って捨てて範囲なしの
 * `git log` を実行し、セッション開始前の履歴まで列挙してしまう。そのような範囲は組み立てずに拒否する。
 * 【補足】先頭 `-`（オプション扱いされる）や先頭 `..` を弾き、英数字と `_./~^-` だけを許可する。
 */
function isSafeRangeRef(ref: string): boolean {
  return (
    !ref.startsWith('-') &&
    !ref.startsWith('..') &&
    /^[A-Za-z0-9_./~^-]+$/.test(ref)
  );
}

/**
 * Mirror of the daemon's `isSafeSingleRef` predicate (no range): a ref used as
 * an exclusion must not smuggle a flag, a second revision (`..`), or a leading
 * `^` (git's negation, which `--not` XORs into an inclusion). Used to gate the
 * base branch added to the exclusion set so an unsafe branch name narrows nothing
 * rather than refusing the whole fetch.
 *
 * 日本語
 * daemon 側の `isSafeSingleRef` 判定（範囲なし）の再現。除外対象として使う ref は、フラグ、
 * 2 つ目のリビジョン（`..`）、先頭の `^`（git の否定。`--not` と組み合わさると反転して「含める」意味に
 * なる）を紛れ込ませてはならない。除外集合に追加するベースブランチの検査に使い、危険なブランチ名なら
 * 取得全体を拒否するのではなく「何も絞り込まない」だけにする。
 * 【補足】useChangeOverview.ts の baseBranchExclusions（origin/<base> 等）の組み立てで使われる。
 */
export function isSafeSingleRef(ref: string): boolean {
  return (
    !ref.startsWith('-') &&
    !ref.startsWith('^') &&
    !ref.includes('..') &&
    /^[A-Za-z0-9_./~^-]+$/.test(ref)
  );
}

/**
 * The git log range that yields the commit-fallback window: the session's
 * commits since its start, before reachability exclusion drops the ones a
 * bound PR covers. The boundary is the session's immutable start commit
 * (branch base or worktree base tip); failing that, its base branch.
 *
 * Returns a range string, or one of two suppress sentinels: `null` when a ref
 * git permits but the daemon's whitelist rejects (e.g. `feat@2026`) — composing
 * it would be dropped server-side into an unscoped walk — and `undefined` when
 * no trustworthy boundary exists (no start commit and no base branch). Both
 * suppress the fetch; the overview never walks HEAD unscoped, which would
 * re-list pre-session history as this session's loose work. The literal
 * `'HEAD'` is the daemon's detached-HEAD sentinel (session.ts treats it the
 * same way), not a baseline: `HEAD..HEAD` would be always-empty, so it maps to
 * `undefined` rather than a range.
 *
 * 日本語
 * コミットフォールバックの対象範囲を得るための git log の範囲文字列を返す。対象は「セッション開始以降の
 * コミット」で、紐付いた PR が含むコミットは後段の到達可能性による除外（--not）で取り除かれる。
 * 境界はセッションの不変な開始コミット（ブランチの基点、またはワークツリー作成時の基点の先端）で、
 * 無ければベースブランチを使う。
 *
 * 戻り値は範囲文字列か、取得を抑止する 2 種類の番兵値。`null` は git は許すが daemon のホワイトリストが
 * 拒否する ref（例: `feat@2026`）の場合で、組み立てるとサーバー側で捨てられ範囲なしの走査になってしまう。
 * `undefined` は信頼できる境界が無い（開始コミットもベースブランチも無い）場合。どちらも取得を抑止し、
 * 概要は HEAD を範囲なしで走査しない（すると開始前の履歴をこのセッションの未整理作業として列挙してしまう）。
 * リテラル `'HEAD'` は daemon がデタッチド HEAD を表す番兵値（session.ts も同様に扱う）でありベースではない。
 * `HEAD..HEAD` は常に空になるため、範囲ではなく `undefined` に対応付ける。
 * 【補足】例: startCommit='abc123' → 'abc123..HEAD'、startCommit なし・baseBranch='main' → 'main..HEAD'。
 * 戻り値型 `string | null | undefined` で「安全でない」と「境界なし」を区別しているが、呼び出し側
 * （useChangeOverview.ts）はどちらも falsy として同じく抑止する。
 */
export function commitFallbackRange(
  startCommit: string | undefined,
  baseBranch: string | undefined,
): string | null | undefined {
  if (startCommit) {
    return isSafeRangeRef(startCommit) ? `${startCommit}..HEAD` : null;
  }
  if (baseBranch && baseBranch !== 'HEAD') {
    return isSafeRangeRef(baseBranch) ? `${baseBranch}..HEAD` : null;
  }
  return undefined;
}

/**
 * Map commit-fallback log entries to units. The caller already fetched the
 * loose window via {@link commitFallbackRange}, so covered commits are absent.
 * Merge commits are skipped — their diff-tree detail is the merge's own
 * introduction, not session work — as are commits whose detail is unavailable.
 *
 * 日本語
 * コミットフォールバックの log エントリを表示単位に変換する。呼び出し側は {@link commitFallbackRange}
 * で未整理範囲をすでに取得済みなので、PR に含まれるコミットはここには無い。マージコミットはスキップする
 * （その diff-tree 詳細はマージ自身が持ち込んだ差分で、セッションの作業ではないため）。詳細を取得
 * できなかったコミットも同様にスキップする。
 * 【補足】details は sha → コミット詳細の Map。`ReadonlyMap` / `readonly ...[]` は読み取り専用ビューを
 * 表す型で、この関数が引数を変更しないことを型で保証する。
 */
export function buildCommitFallbackUnits(
  entries: readonly {
    sha: string;
    shortSha: string;
    subject: string;
    parents: string[];
  }[],
  details: ReadonlyMap<string, DaemonGitCommitDetail>,
): ChangeOverviewUnit[] {
  const units: ChangeOverviewUnit[] = [];
  for (const entry of entries) {
    if (entry.parents.length > 1) continue;
    const detail = details.get(entry.sha);
    if (!detail || detail.available === false) continue;
    const files = (detail.files ?? []).map((file) => ({
      path: file.path,
      additions: file.added,
      deletions: file.removed,
      isBinary: file.isBinary,
    }));
    const filesCount = detail.filesCount ?? files.length;
    units.push({
      kind: 'commit',
      id: `commit:${entry.sha}`,
      sha: entry.sha,
      shortSha: entry.shortSha,
      subject: entry.subject,
      files,
      additions: detail.linesAdded ?? 0,
      deletions: detail.linesRemoved ?? 0,
      filesCount,
      // The commit-detail route caps its per-file rows, so a large commit lists
      // only part of its files; surface the remainder like the other units.
      // コミット詳細ルートはファイルごとの行数に上限があるため、大きなコミットはファイルの一部しか
      // 列挙されない。他の単位と同様に残り（非表示分）の数を示す。
      hiddenCount: Math.max(0, filesCount - files.length),
    });
  }
  return units;
}
