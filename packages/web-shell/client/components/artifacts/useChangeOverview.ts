// 【補足】このファイルの役割: セッションの「変更概要（change overview）」を git 情報から組み立てる React フック。
// ChangeOverviewPanel.tsx から呼ばれ、未コミット変更・紐付いた PR・PR に含まれないコミットを
// 納品単位（ChangeOverviewUnit、change-overview.ts）の配列として返す。データはすべて daemon の
// ワークスペース API（workspaceGitDiff / workspaceGitHubPullRequestFiles / workspaceGitLog /
// workspaceGitCommitDetail）経由で取得する読み取り専用処理。純粋ロジックは change-overview.ts に分離されている。
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DaemonGitCommitDetail,
  DaemonGitLogEntry,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  buildCommitFallbackUnits,
  commitFallbackRange,
  isSafeSingleRef,
  prRepoFromUrl,
  prUnavailableCauseFromError,
  type ChangeOverviewUnit,
  type PrUnavailableCause,
} from './change-overview';

// 【補足】コミットフォールバックで取得する git log の最大件数。超えた分は commitsTruncated で示す。
const COMMIT_FALLBACK_LIMIT = 20;

export interface ChangeOverviewState {
  /** False when the workspace is not a git repository. （ワークスペースが git リポジトリでない場合は false） */
  gitAvailable: boolean;
  /** True when a fetch failed transiently; retryable, not a workspace property. （取得が一時的に失敗した場合 true。再試行可能で、ワークスペースの性質ではない） */
  loadFailed: boolean;
  loading: boolean;
  units: ChangeOverviewUnit[];
  /** True when the commit-fallback window is capped and older commits exist. （コミットフォールバックの範囲が上限で打ち切られ、より古いコミットがある場合 true） */
  commitsTruncated: boolean;
}

/**
 * Assemble the session's delivery-unit change overview from git: the
 * uncommitted batch, one unit per bound PR (with its changed-file list and
 * scale), and a commit fallback for commits no bound PR covers. Read-only;
 * every fetch degrades gracefully so a missing `gh` or an old daemon never
 * blanks the panel.
 *
 * 日本語
 * セッションの納品単位ごとの変更概要を git から組み立てる: 未コミットの変更 1 つ、紐付いた PR ごとに 1 単位
 * （変更ファイル一覧と規模付き）、どの PR にも含まれないコミットのためのコミットフォールバック。読み取り専用。
 * どの取得も段階的に劣化する（graceful degradation）ので、`gh` が無い・daemon が古い場合でもパネルが
 * 空白になることはない。
 * 【補足】処理の流れ（useEffect 内の非同期関数）:
 * 1. sessionId があれば sessionStatus() で紐付き PR・ベースブランチ・開始コミット・ワークツリーのパスを得る。
 * 2. workspaceGitDiff() で未コミット変更を取得（失敗 → loadFailed、git 無し → gitAvailable=false）。
 * 3. PR ごとにファイル一覧を並列取得（Promise.all）。失敗した PR は 'unavailable' として残す。
 * 4. 条件を満たせば git log でセッション中のコミットを取り、PR head 等を除外して各コミットの詳細を並列取得。
 * 5. まとめて setState。`active` フラグで、アンマウントや依存値変化後の古い結果を捨てる。
 * refresh() は refreshKey を増やして useEffect を再実行させる。capabilities.features で daemon の対応機能を判定する。
 */
export function useChangeOverview(
  workspaceCwd: string,
  sessionId?: string,
): ChangeOverviewState & { refresh: () => void } {
  const { client, capabilities } = useWorkspace();
  const prFilesSupported =
    capabilities?.features?.includes('workspace_github_pr_files') === true;
  const excludeRefsSupported =
    capabilities?.features?.includes('workspace_git_log_exclude_refs') === true;
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey((key) => key + 1), []);
  const [state, setState] = useState<ChangeOverviewState>({
    gitAvailable: true,
    loadFailed: false,
    loading: true,
    units: [],
    commitsTruncated: false,
  });

  useEffect(() => {
    if (!workspaceCwd) return;
    let active = true;
    setState((current) => ({ ...current, loading: true }));

    void (async () => {
      const ws = client.workspaceByCwd(workspaceCwd);

      // Bound PRs + branch/worktree come from the session summary. Without a
      // session (or on failure) the overview still shows workspace git state.
      // 紐付いた PR とブランチ/ワークツリーの情報はセッション概要から得る。セッションが無くても
      // （または失敗しても）概要はワークスペースの git 状態を表示する。
      // 【補足】ただし下の catch のとおり、セッション概要の取得失敗は実際には再試行可能なエラーとして扱う。
      let boundPrs: DaemonSessionPrInfo[] = [];
      let baseBranch: string | undefined;
      let startCommit: string | undefined;
      let gitCwd = workspaceCwd;
      if (sessionId) {
        let summary: DaemonSessionSummary | undefined;
        try {
          summary = await client.sessionStatus(sessionId);
        } catch {
          // A rejected summary must not silently repoint a worktree session at
          // the primary checkout and present that as the session's own work;
          // surface a retryable failure instead.
          // 概要の取得が拒否されたときに、ワークツリーのセッションを黙って主チェックアウトに向け直し、
          // それをセッション自身の作業として見せてはならない。代わりに再試行可能な失敗として示す。
          if (active) {
            setState({
              gitAvailable: true,
              loadFailed: true,
              loading: false,
              units: [],
              commitsTruncated: false,
            });
          }
          return;
        }
        if (!active) return;
        // A `review`-provenance binding is a PR merely mentioned in a
        // review/verify command, not this session's delivery; exclude it so a
        // foreign PR's scale is not presented as the session's own work.
        // Legacy bindings without a source stay included. Summary bindings
        // are oldest-first; present the latest delivery unit first.
        // `review` 由来の紐付けは、レビュー/検証コマンドで言及されただけの PR であり、このセッションの
        // 納品物ではない。無関係な PR の規模をセッション自身の作業として見せないよう除外する。
        // source を持たない旧形式の紐付けは含めたままにする。概要の紐付けは古い順なので、
        // 最新の納品単位が先に来るよう逆順にする。
        boundPrs = (summary?.prs ?? [])
          .filter((pr) => pr.source !== 'review')
          .reverse();
        baseBranch =
          summary?.branch?.baseBranch ?? summary?.worktree?.baseBranch;
        // The immutable commit the session started from. The session's own
        // creation-time start (top-level baseCommit) wins over a derived
        // branch/worktree base tip: a plain session that hands off into a
        // worktree must keep its pre-handoff commits (the worktree's creation
        // tip T is later than the session start S, and T..HEAD would hide
        // S..T). Sessions created as a branch/worktree have no top-level start,
        // so they fall through to that meta's base. Absent on legacy sessions,
        // which fall back to the base branch or suppress.
        // セッションが開始した不変のコミット。セッション自身の作成時の開始点（トップレベルの baseCommit）を、
        // ブランチ/ワークツリーから導いた基点の先端より優先する。普通のセッションが途中でワークツリーに
        // 引き継いだ場合、引き継ぎ前のコミットを残す必要があるため（ワークツリー作成時の先端 T はセッション開始 S
        // より後なので、T..HEAD だと S..T が隠れてしまう）。ブランチ/ワークツリーとして作られたセッションには
        // トップレベルの開始点が無いので、そのメタ情報の基点にフォールバックする。旧形式のセッションには無く、
        // その場合はベースブランチにフォールバックするか、表示を抑止する。
        startCommit =
          summary?.baseCommit ??
          summary?.branch?.baseCommit ??
          summary?.worktree?.baseCommit;
        gitCwd = summary?.worktree?.path ?? workspaceCwd;
      }

      const diff = await ws
        .workspaceGitDiff(gitCwd, sessionId)
        .catch(() => undefined);
      if (!active) return;
      if (!diff) {
        // A thrown fetch (timeout, 5xx, dropped connection) is retryable; do
        // not mislabel it as a permanent property of the workspace.
        // 取得が例外になった場合（タイムアウト・5xx・接続断）は再試行可能。ワークスペースの恒久的な
        // 性質（git 無し）と誤って表示しない。
        setState({
          gitAvailable: true,
          loadFailed: true,
          loading: false,
          units: [],
          commitsTruncated: false,
        });
        return;
      }
      if (diff.available === false) {
        setState({
          gitAvailable: false,
          loadFailed: false,
          loading: false,
          units: [],
          commitsTruncated: false,
        });
        return;
      }

      const units: ChangeOverviewUnit[] = [
        {
          kind: 'uncommitted',
          id: 'uncommitted',
          files: diff.files.map((file) => ({
            path: file.path,
            additions: file.added ?? 0,
            deletions: file.removed ?? 0,
            isBinary: file.isBinary,
          })),
          additions: diff.linesAdded,
          deletions: diff.linesRemoved,
          filesCount: diff.filesCount,
          hiddenCount: diff.hiddenCount,
        },
      ];

      // PR units: fetch each bound PR's file list. A failure (gh missing, old
      // daemon without the route) leaves the unit visible but 'unavailable'.
      // PR 単位: 紐付いた各 PR のファイル一覧を取得する。失敗（gh が無い、ルートを持たない古い daemon）
      // しても単位は表示したまま 'unavailable' にする。
      // 【補足】headSha（PR の先頭コミット）は後段のコミットフォールバックで「PR に含まれるコミット」を除外するのに使う。
      let prResults: Array<{
        headSha: string | undefined;
        unit: ChangeOverviewUnit;
      }> = [];
      if (prFilesSupported && boundPrs.length > 0) {
        prResults = await Promise.all(
          boundPrs.map(async (pr) => {
            const base = {
              kind: 'pr' as const,
              id: `pr:${pr.number}`,
              number: pr.number,
              title: `#${pr.number}`,
              url: pr.url,
            };
            let cause: PrUnavailableCause = 'error';
            const result = await ws
              .workspaceGitHubPullRequestFiles(
                pr.number,
                gitCwd,
                sessionId,
                prRepoFromUrl(pr.url),
              )
              .catch((error: unknown) => {
                cause = prUnavailableCauseFromError(error);
                return undefined;
              });
            if (!result || result.available === false) {
              return {
                headSha: undefined as string | undefined,
                unit: {
                  ...base,
                  state: 'unavailable',
                  unavailableCause: result === undefined ? cause : 'error',
                  files: [],
                  additions: 0,
                  deletions: 0,
                  filesCount: 0,
                  hiddenCount: 0,
                } as ChangeOverviewUnit,
              };
            }
            return {
              headSha: result.headSha || undefined,
              unit: {
                ...base,
                state: 'ready',
                files: result.files.map((file) => ({
                  path: file.path,
                  additions: file.additions,
                  deletions: file.deletions,
                })),
                additions: result.additions,
                deletions: result.deletions,
                filesCount: result.files.length + result.hiddenCount,
                hiddenCount: result.hiddenCount,
              } as ChangeOverviewUnit,
            };
          }),
        );
        if (!active) return;
        units.push(...prResults.map((result) => result.unit));
      }

      // Commit fallback: the session's loose window — commits since the
      // session start commit (else its base branch), minus every commit
      // reachable from any bound PR head. Run only when every produced PR unit
      // resolved a head (a unit that failed to resolve its head cannot be
      // excluded, so its commits must not be re-listed as loose work) AND the
      // heads can actually be excluded: with bound PR units but no exclude
      // capability (a new client against an older daemon) an unfiltered window
      // would re-list those PRs' own commits as loose, so suppress instead.
      // コミットフォールバック: セッションの未整理範囲 — セッション開始コミット（無ければベースブランチ）以降の
      // コミットから、紐付いた PR head のいずれかから到達可能なコミットをすべて除いたもの。実行するのは、
      // 生成されたすべての PR 単位が head を解決できた場合（head を解決できなかった単位は除外できないので、
      // そのコミットを未整理作業として再列挙してはならない）、かつ head を実際に除外できる場合だけ。
      // PR 単位があるのに除外機能が無い（新しいクライアント × 古い daemon）と、絞り込まない範囲がそれらの PR 自身の
      // コミットを未整理として再列挙してしまうので、その場合は抑止する。
      const showFallback =
        prResults.every((result) => result.headSha !== undefined) &&
        (boundPrs.length === 0 || !prFilesSupported || excludeRefsSupported);
      // Reachability exclusion handles merged, parallel, and incomparable PR
      // heads uniformly — no single-head boundary heuristic. Only passed when
      // the daemon advertises the exclude capability; showFallback above
      // suppresses the window entirely when bound PR heads cannot be excluded.
      // The base branch's remote-tracking refs join the exclusion set so
      // integrating upstream (pull, rebase, merge of the base) does not re-list
      // pre-session commits as loose work. The recorded baseBranch is the LOCAL
      // name (e.g. main), which integration never advances — only the
      // remote-tracking ref does — so excluding the local name alone subtracts
      // nothing. Exclude the remote-tracking ref under BOTH documented remotes:
      // `origin/<baseBranch>` (a standard clone) and `upstream/<baseBranch>` (a
      // fork, where origin is the personal fork and integration comes from
      // upstream — CONTRIBUTING's layout). The session's own commits (children
      // of the base) survive; the recorded start commit still bounds the window.
      // A remote-tracking ref that does not exist locally (the other remote, or
      // a clone with no remote) is dropped by the log route's existence probe
      // rather than failing the whole walk, so the present exclusions — bound PR
      // heads above all — still apply. A remote named other than origin/upstream
      // is a known residual: its integrated commits may re-list as loose work.
      // Only the remote-tracking refs are excluded, never the local base name:
      // the local branch is what absorbs the session's own work (a local merge
      // of the session branch into it), so `--not <local>` would empty the
      // window and report no committed work. The remote-tracking ref reaches
      // the integrated upstream commits without covering the session's own
      // (still unpushed) commits; the recorded start commit bounds the window.
      // 到達可能性による除外は、マージ済み・並行・比較不能な PR head を一律に扱える（単一 head を境界にする
      // ヒューリスティックは使わない）。daemon が除外機能を公開している場合だけ渡す。PR head を除外できない場合は
      // 上の showFallback が範囲全体を抑止する。
      // ベースブランチのリモート追跡 ref も除外集合に加える。これにより上流の取り込み（pull・rebase・ベースの
      // マージ）でセッション開始前のコミットが未整理作業として再列挙されない。記録されている baseBranch は
      // ローカル名（例: main）で、取り込みでは進まない（進むのはリモート追跡 ref だけ）ため、ローカル名だけを
      // 除外しても何も差し引かれない。そこで文書化された 2 つのリモートの両方でリモート追跡 ref を除外する:
      // `origin/<baseBranch>`（通常のクローン）と `upstream/<baseBranch>`（フォーク。origin は個人のフォークで、
      // 取り込みは upstream から行う — CONTRIBUTING の構成）。セッション自身のコミット（ベースの子孫）は残り、
      // 記録された開始コミットが引き続き範囲を区切る。
      // ローカルに存在しないリモート追跡 ref（もう一方のリモートや、リモートの無いクローン）は、走査全体を
      // 失敗させるのではなく log ルートの存在確認で落とされるので、存在する除外（何より PR head）は引き続き効く。
      // origin/upstream 以外の名前のリモートは既知の残課題で、その取り込み済みコミットは未整理として再列挙され得る。
      // 除外するのはリモート追跡 ref だけで、ローカルのベース名は決して除外しない。ローカルブランチはセッション自身の
      // 作業を取り込む先（セッションブランチをローカルでマージする等）なので、`--not <local>` は範囲を空にし、
      // コミット済みの作業が無いと報告してしまう。リモート追跡 ref は取り込まれた上流のコミットには届くが、
      // セッション自身の（まだ push していない）コミットは含まない。範囲は記録された開始コミットが区切る。
      // 【補足】`[...new Set(...)]` は重複除去してから配列に戻すイディオム。最後に isSafeSingleRef で危険な ref を除く。
      const baseBranchExclusions =
        baseBranch && baseBranch !== 'HEAD' && isSafeSingleRef(baseBranch)
          ? [
              ...new Set(
                baseBranch.startsWith('origin/') ||
                baseBranch.startsWith('upstream/')
                  ? [baseBranch]
                  : [`origin/${baseBranch}`, `upstream/${baseBranch}`],
              ),
            ].filter(isSafeSingleRef)
          : [];
      const excludeRefs = excludeRefsSupported
        ? [
            ...prResults
              .map((result) => result.headSha)
              .filter((sha): sha is string => sha !== undefined),
            ...baseBranchExclusions,
          ]
        : [];
      let commitsTruncated = false;
      if (showFallback) {
        const range = commitFallbackRange(startCommit, baseBranch);
        // A real window is required: `null` (unsafe ref) and `undefined` (no
        // start commit and no base branch) both suppress the fallback. The
        // overview never issues a range-less walk, which would re-list the
        // repository's pre-session history as this session's loose work.
        // 実際の範囲が必須: `null`（安全でない ref）と `undefined`（開始コミットもベースブランチも無い）は
        // どちらもフォールバックを抑止する。概要は範囲なしの走査を決して行わない（リポジトリのセッション開始前の
        // 履歴を、このセッションの未整理作業として再列挙してしまうため）。
        if (range) {
          let log = await ws
            .workspaceGitLog(COMMIT_FALLBACK_LIMIT, 0, gitCwd, range, {
              sessionId,
              ...(excludeRefs.length > 0 ? { excludeRefs } : {}),
            })
            .catch(() => undefined);
          if (!active) return;
          // A bound PR head can be missing from the local object database — a
          // headRefOid refreshed after a remote update, a force-pushed/gc'd
          // head, a legacy cross-repo binding. `git log --not <missing>` then
          // fails permanently (bad object), so the excluded log is unavailable
          // on every retry. Degrade to the same boundary window WITHOUT
          // exclusion rather than blanking every unit: re-listing that PR's
          // commits in this degraded case is the accepted residual.
          // 紐付いた PR head がローカルのオブジェクトデータベースに無いことがある — リモート更新後に更新された
          // headRefOid、force-push や gc で消えた head、旧形式のリポジトリ横断の紐付けなど。その場合
          // `git log --not <存在しないもの>` は恒久的に失敗する（bad object）ので、除外付きの log は何度再試行しても
          // 得られない。すべての単位を空にするのではなく、同じ境界の範囲を除外なしで取り直す形に劣化させる。
          // この劣化時にその PR のコミットが再列挙されるのは、許容済みの残課題。
          if (log && log.available === false && excludeRefs.length > 0) {
            log = await ws
              .workspaceGitLog(COMMIT_FALLBACK_LIMIT, 0, gitCwd, range, {
                sessionId,
              })
              .catch(() => undefined);
          }
          if (!active) return;
          // A thrown fetch (timeout, 5xx, dropped connection) or a log still
          // unavailable after the no-exclusion retry (e.g. an unsafe excluded
          // ref, or the start commit itself not in the object database) is a
          // retryable failure, not "no loose commits"; surface it instead of an
          // empty session.
          // 取得の例外（タイムアウト・5xx・接続断）や、除外なしの再試行後もなお log が得られない場合
          // （例: 除外対象に安全でない ref がある、開始コミット自体がオブジェクトデータベースに無い）は、
          // 「未整理コミットなし」ではなく再試行可能な失敗。空のセッションとして見せずに失敗を示す。
          if (!log || log.available === false) {
            setState({
              gitAvailable: true,
              loadFailed: true,
              loading: false,
              units: [],
              commitsTruncated: false,
            });
            return;
          }
          // The log window is capped; surface that older commits exist rather
          // than silently truncating the delivery scale.
          // log の範囲には上限がある。納品規模を黙って切り詰めるのではなく、より古いコミットがあることを示す。
          commitsTruncated = log.hasMore === true;
          // Drop merge commits before the detail fan-out so they neither spend
          // detail round-trips nor displace real loose commits in the window.
          // 詳細取得の並列呼び出し（fan-out）の前にマージコミットを落とす。詳細取得の往復を無駄にせず、
          // 範囲内の本物の未整理コミットを押し出さないようにするため。
          const entries: DaemonGitLogEntry[] = log.entries.filter(
            (entry) => entry.parents.length <= 1,
          );
          if (entries.length > 0) {
            const details = new Map<string, DaemonGitCommitDetail>();
            let detailFailed = false;
            await Promise.all(
              entries.map(async (entry) => {
                const detail = await ws
                  .workspaceGitCommitDetail(entry.sha, gitCwd, sessionId)
                  .catch(() => undefined);
                if (detail && detail.available !== false) {
                  details.set(entry.sha, detail);
                } else {
                  detailFailed = true;
                }
              }),
            );
            if (!active) return;
            // A partial detail fan-out must not render as a complete list;
            // surface the retryable failure instead.
            // 詳細取得が一部だけ成功した状態を、完全な一覧として描画してはならない。再試行可能な失敗として示す。
            if (detailFailed) {
              setState({
                gitAvailable: true,
                loadFailed: true,
                loading: false,
                units: [],
                commitsTruncated: false,
              });
              return;
            }
            units.push(...buildCommitFallbackUnits(entries, details));
          }
        }
      }

      setState({
        gitAvailable: true,
        loadFailed: false,
        loading: false,
        units,
        commitsTruncated,
      });
    })().catch(() => {
      if (active) {
        setState({
          gitAvailable: true,
          loadFailed: true,
          loading: false,
          units: [],
          commitsTruncated: false,
        });
      }
    });

    return () => {
      active = false;
    };
  }, [
    client,
    workspaceCwd,
    sessionId,
    prFilesSupported,
    excludeRefsSupported,
    refreshKey,
  ]);

  return useMemo(() => ({ ...state, refresh }), [state, refresh]);
}
