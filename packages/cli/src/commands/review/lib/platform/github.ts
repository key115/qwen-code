/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// GitHub provider for the review-platform read interface. Every call is a
// `gh` invocation through lib/gh.ts (retry, pagination, GH_HOST routing) —
// this module owns the GitHub API *shapes* so the subcommands and the skill
// prose never name an endpoint.
// レビュープラットフォームの読み取りインターフェースを実装する GitHub 用プロバイダー。
// すべての問い合わせは lib/gh.ts を介した `gh` 呼び出しで、再試行、ページ取得、GH_HOST によるルーティングを共用する。
// GitHub API 固有のデータ形式はこのモジュールで扱うので、サブコマンドやスキルの説明がエンドポイントを指定する必要はない。
//
// 【補足】このファイルの役割: types.ts の ReviewPlatformReader インターフェースの GitHub 実装（githubReader）。
// - registry.ts の getPlatformReader() が Aone 以外（既定）と判定したときに返され、fetch-pr.ts / fetch-diff.ts /
//   meta.ts / pr-context.ts / issue-context.ts / comment-body.ts などのサブコマンドから使われる。
// - submit.ts も composeUrl() のために githubReader を直接 import している。
// - 実際の `gh` CLI 実行（再試行・ページング・ホスト切替）は ../gh.ts が担い、ここは応答 JSON を共通型へ変換する層。
// - Aone 側の対応実装は aone.ts。

import {
  currentUser,
  ensureAuthenticated,
  getGhHost,
  gh,
  ghApi,
  ghApiAll,
  ghRaw,
  isOwnerRepo,
  normalizeGhHostForUrl,
  resolveGhHost,
} from '../gh.js';
import type {
  ClosingIssueRef,
  CommentKind,
  FetchMeta,
  IssueComment,
  LinkedIssue,
  PrMeta,
  RepoIdentity,
  ReviewContext,
  ReviewContextComment,
  ReviewContextVerdict,
  ReviewPlatformReader,
} from './types.js';

function checkOwnerRepo(ownerRepo: string): void {
  if (!isOwnerRepo(ownerRepo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(ownerRepo)}`,
    );
  }
}

// 【補足】`gh` を実行して標準出力を JSON として解析する小さなヘルパー。`<T>` はジェネリクスで、
// 呼び出し側が期待する型を指定する（`as T` は実行時検査のない型アサーションなので、形式は保証されない点に注意）。
function ghJson<T>(...args: string[]): T {
  return JSON.parse(gh(...args)) as T;
}

/** Shape of `gh repo view --json owner,name,url,parent` (fields we read). */
// `gh repo view --json owner,name,url,parent` の応答のうち読み取るフィールド。
interface GhRepoView {
  owner: { login: string };
  name: string;
  url: string;
  /** Present only when the resolved repo is a fork; carries id/name/owner —
   *  NO `url` (gh does not emit one there), so never read `parent.url`. */
  // 解決したリポジトリがフォークの場合だけ存在する。
  // id、name、owner はあるが、gh はここで URL を返さないため、`parent.url` を読まない。
  parent?: {
    owner: { login: string };
    name: string;
  };
}

/** Shape of `gh pr view --json headRefOid,url`. */
// `gh pr view --json headRefOid,url` の応答の形式。
interface GhPrMetaView {
  headRefOid: string;
  url: string;
}

/** Shape of one `closingIssuesReferences` entry. */
// `closingIssuesReferences` に含まれる一件分の参照の形式。
interface GhClosingIssueRef {
  number: number;
  repository?: {
    name: string;
    owner?: { login: string };
  };
}

/** Shape of `gh issue view --json title,body,comments` (fields we read). */
// `gh issue view --json title,body,comments` の応答のうち読み取るフィールド。
interface GhIssueView {
  title?: string;
  body?: string;
  comments?: Array<{
    author?: { login?: string };
    body?: string;
    createdAt?: string;
  }>;
}

/** One entry of `pulls/<n>/comments` or `issues/<n>/comments` (REST). */
// REST の `pulls/<n>/comments` または `issues/<n>/comments` の一件分。
interface GhComment {
  id: number;
  user?: { login?: string };
  body?: string;
  created_at?: string;
  /** Inline-only fields (issue comments never carry them). */
  // インラインコメント専用のフィールド。
  // Issue コメントには存在しない。
  path?: string;
  line?: number;
  in_reply_to_id?: number | null;
}

/** One entry of `pulls/<n>/reviews` (REST). */
// REST の `pulls/<n>/reviews` の一件分。
interface GhReview {
  id: number;
  user?: { login?: string };
  body?: string;
  state?: string;
  submitted_at?: string;
  commit_id?: string;
}

/**
 * The host a `gh repo view` URL points at: scheme stripped, authority kept
 * (an explicit port survives — it is part of the host the matcher compares).
 */
// `gh repo view` が返した URL のホスト。
// スキームは取り除き、authority は保持する。
// 明示ポートはホスト照合の一部なので残す。
function hostOfRepoUrl(url: string): string {
  return url
    .replace(/^[a-z]+:\/\//i, '')
    .split('/')[0]
    .toLowerCase();
}

// 【補足】ReviewPlatformReader を満たすオブジェクトリテラル（Java のクラス実装に相当）。
// `ensureAuthenticated,` はプロパティ名と変数名が同じ場合の省略記法（`ensureAuthenticated: ensureAuthenticated`）。
export const githubReader: ReviewPlatformReader = {
  kind: 'github',

  ensureAuthenticated,

  resolveRepo(): RepoIdentity {
    // `gh repo view` resolves through gh's default-repo. That preference is a
    // remote literally NAMED `upstream` when one exists — it is NOT an API
    // fork check: an origin-only fork clone (no `upstream` remote) resolves
    // to the FORK, where the PR does not live, and a same-numbered PR there
    // would hand the review the wrong head SHA. Fetch `parent` and prefer it
    // when the resolved repo is a fork, so a bare PR number always targets
    // the repo that actually hosts PRs (the measured "guessed fork repo"
    // incident the deleted prose recorded).
    // `gh repo view` は gh の既定リポジトリに従う。
    // `upstream` という名前のリモートがあればそれを優先するが、API でフォーク元を確認するわけではない。
    // origin しかないフォークのクローンではフォーク先に解決され、対象の PR がそこになくても、同じ番号の別の PR の先端 SHA をレビューに渡しかねない。
    // `parent` を取得してフォークなら親を優先し、番号だけの PR でも実際にその PR があるリポジトリを選ぶ。
    // 以前の説明に記録されていた、フォーク先を誤って推定した事例への対処である。
    const view = ghJson<GhRepoView>(
      'repo',
      'view',
      '--json',
      'owner,name,url,parent',
    );
    // 【補足】`??` により、parent（フォーク元）があればそちらを、なければ解決したリポジトリ自身を対象にする。
    const target = view.parent ?? view;
    return {
      // A fork and its parent share one host, and `parent` carries no `url` —
      // so the host comes from the resolved repo's own url, always.
      // フォークとその親は同じホストにあり、`parent` には `url` がないため、ホストは常に解決済みリポジトリ自身の URL から取る。
      host: hostOfRepoUrl(view.url),
      owner: target.owner.login,
      repo: target.name,
      // GitHub repos are always exactly two segments.
      // GitHub のリポジトリパスは常にちょうど二つの要素からなる。
      groupPath: `${target.owner.login}/${target.name}`.toLowerCase(),
    };
  },

  getPrMeta(prNumber: number, ownerRepo: string): PrMeta {
    checkOwnerRepo(ownerRepo);
    const view = ghJson<GhPrMetaView>(
      'pr',
      'view',
      String(prNumber),
      '--repo',
      ownerRepo,
      '--json',
      'headRefOid,url',
    );
    return { number: prNumber, headSha: view.headRefOid, webUrl: view.url };
  },

  getClosingIssues(prNumber: number, ownerRepo: string): ClosingIssueRef[] {
    checkOwnerRepo(ownerRepo);
    let view: { closingIssuesReferences?: GhClosingIssueRef[] };
    try {
      view = ghJson<{
        closingIssuesReferences?: GhClosingIssueRef[];
      }>(
        'pr',
        'view',
        String(prNumber),
        '--repo',
        ownerRepo,
        '--json',
        'closingIssuesReferences',
      );
    } catch (err) {
      // `closingIssuesReferences` is a --json field only since gh v2.72.0
      // (cli/cli#10544); older gh answers "Unknown JSON field" with no hint
      // that the remedy is an upgrade.
      // `closingIssuesReferences` を --json で取得できるのは gh v2.72.0 以降（cli/cli#10544）。
      // 古い gh は「Unknown JSON field」とだけ応答し、アップグレードで解消することを案内しない。
      if (/Unknown JSON field/.test((err as Error).message)) {
        throw new Error(
          'gh >= 2.72.0 is required for closing-issue references ' +
            '(Unknown JSON field: "closingIssuesReferences") — upgrade gh.',
        );
      }
      throw err;
    }
    return (view.closingIssuesReferences ?? []).map((ref) => ({
      number: ref.number,
      // A PR can close an issue in a DIFFERENT repo — take the repository
      // each reference carries; only a malformed payload falls back to the
      // PR's own repo.
      // PR は別のリポジトリの Issue もクローズできるため、各参照に含まれるリポジトリを使う。
      // 応答形式が不正な場合だけ PR 自身のリポジトリに戻す。
      ownerRepo: ref.repository?.owner?.login
        ? `${ref.repository.owner.login}/${ref.repository.name}`
        : ownerRepo,
    }));
  },

  getIssue(issueNumber: number, ownerRepo: string): LinkedIssue {
    checkOwnerRepo(ownerRepo);
    const view = ghJson<GhIssueView>(
      'issue',
      'view',
      String(issueNumber),
      '--repo',
      ownerRepo,
      '--json',
      'title,body,comments',
    );
    const comments: IssueComment[] = (view.comments ?? []).map((c) => ({
      author: c.author?.login ?? '',
      body: c.body ?? '',
      createdAt: c.createdAt ?? '',
    }));
    return {
      number: issueNumber,
      ownerRepo,
      title: view.title ?? '',
      body: view.body ?? '',
      comments,
    };
  },

  fetchDiff(prNumber: number, ownerRepo: string): string {
    checkOwnerRepo(ownerRepo);
    // ghRaw: a diff's edges are content — a trailing whitespace-only context
    // line is part of the last hunk, and trimming it silently alters what the
    // chunk agents review.
    // ghRaw を使う。
    // 差分の先頭と末尾も内容の一部で、末尾に空白しかないコンテキスト行があっても最後のハンクに属する。
    // 取り除くと、分割単位を担当するエージェントに渡すレビュー対象が黙って変わってしまう。
    return ghRaw('pr', 'diff', String(prNumber), '--repo', ownerRepo);
  },

  getCommentBody(
    kind: CommentKind,
    id: number,
    ownerRepo: string,
    prNumber?: number,
  ): string {
    checkOwnerRepo(ownerRepo);
    // 【補足】コメントの種類（CommentKind）ごとに REST API のパスが異なる。
    // review = PR レビュー本体、inline = 差分行へのコメント、それ以外（issue）= PR の会話欄のコメント。
    let path: string;
    if (kind === 'review') {
      if (prNumber === undefined) {
        throw new TypeError('review comment bodies are addressed per-PR');
      }
      path = `repos/${ownerRepo}/pulls/${prNumber}/reviews/${id}`;
    } else if (kind === 'inline') {
      path = `repos/${ownerRepo}/pulls/comments/${id}`;
    } else {
      path = `repos/${ownerRepo}/issues/comments/${id}`;
    }
    // Fetch the JSON object and read `.body` — do NOT `--jq '.body // ""'`,
    // which prints the body plus a trailing newline: a body not ending in one
    // gains a byte, and an empty body becomes "\n" (witnessed). gh's JSON
    // output parses exactly (string content is escape-encoded, so the
    // transport's trim/CRLF-normalise never touches the body bytes).
    // JSON オブジェクトを取得して `.body` を読む。
    // `--jq '.body // ""'` は本文に改行を付けて出力するため、改行で終わらない本文には一バイトが追加され、空本文は改行一つになったことを確認している。
    // gh の JSON では文字列の内容をエスケープして転送するので、転送層の前後空白除去や CRLF 正規化で本文のバイトは変わらず、正確に復元できる。
    const obj = ghApi(path) as { body?: unknown } | null;
    return typeof obj?.body === 'string' ? obj.body : '';
  },

  fetchHeadRefSpec(prNumber: number): string {
    return `pull/${prNumber}/head`;
  },

  getFetchMeta(prNumber: number, ownerRepo: string): FetchMeta {
    checkOwnerRepo(ownerRepo);
    const view = ghJson<{
      headRefName: string;
      headRefOid: string;
      baseRefName: string;
      additions: number;
      deletions: number;
      changedFiles: number;
      isCrossRepository: boolean;
      authorAssociation?: string;
      body?: string;
    }>(
      'pr',
      'view',
      String(prNumber),
      '--repo',
      ownerRepo,
      '--json',
      'headRefName,headRefOid,baseRefName,additions,deletions,changedFiles,isCrossRepository,authorAssociation,body',
    );
    return {
      headRefOid: view.headRefOid,
      headRefName: view.headRefName,
      baseRefName: view.baseRefName,
      isCrossRepository: view.isCrossRepository,
      ...(typeof view.authorAssociation === 'string' &&
      view.authorAssociation.trim().length > 0
        ? { authorAssociation: view.authorAssociation.trim() }
        : {}),
      body: view.body,
      additions: view.additions,
      deletions: view.deletions,
      changedFiles: view.changedFiles,
    };
  },

  getReviewContext(prNumber: number, ownerRepo: string): ReviewContext {
    checkOwnerRepo(ownerRepo);
    const [owner, repo] = ownerRepo.split('/');
    const view = ghJson<{
      title: string;
      body: string | null;
      author: { login: string } | null;
      baseRefName: string;
      headRefName: string;
      headRefOid: string;
      additions: number;
      deletions: number;
      changedFiles: number;
      state: string;
    }>(
      'pr',
      'view',
      String(prNumber),
      '--repo',
      ownerRepo,
      '--json',
      'title,body,author,baseRefName,headRefName,headRefOid,additions,deletions,changedFiles,state',
    );
    // Paginate — busy PRs routinely cross the default 30-per-page limit on
    // each of these endpoints, and the latest entries (which carry the most
    // recent reviewer summaries / replies) end up on later pages we'd
    // otherwise miss.
    // ページごとに取得する。
    // 活発な PR はいずれのエンドポイントでも一ページ30件の既定上限をよく超える。
    // 後ろのページにある直近のレビュー要約や返信を取りこぼさないため。
    const inline = ghApiAll(
      `repos/${owner}/${repo}/pulls/${prNumber}/comments`,
    ) as GhComment[];
    const issue = ghApiAll(
      `repos/${owner}/${repo}/issues/${prNumber}/comments`,
    ) as GhComment[];
    const reviews = ghApiAll(
      `repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
    ) as GhReview[];
    // 【補足】インラインと会話欄のコメントを一つの配列にまとめ、共通形式に変換する。
    // `...(cond ? { path } : {})` は条件付きでプロパティを追加する定石（値がないときはキー自体を作らない）。
    const comments: ReviewContextComment[] = [...inline, ...issue].map((c) => ({
      id: c.id,
      author: c.user?.login ?? '',
      body: c.body ?? '',
      createdAt: c.created_at ?? '',
      ...(c.path !== undefined ? { path: c.path } : {}),
      ...(c.line !== undefined ? { line: c.line } : {}),
      ...(c.in_reply_to_id !== undefined && c.in_reply_to_id !== null
        ? { parentId: c.in_reply_to_id }
        : {}),
    }));
    const verdicts: ReviewContextVerdict[] = reviews.map((r) => ({
      id: r.id,
      author: r.user?.login ?? '',
      body: r.body ?? '',
      state: r.state ?? '',
      submittedAt: r.submitted_at ?? '',
      ...(typeof r.commit_id === 'string' ? { commitId: r.commit_id } : {}),
    }));
    return {
      title: view.title,
      body: view.body ?? '',
      authorLogin: view.author?.login ?? '',
      state: view.state,
      baseRefName: view.baseRefName,
      headRefName: view.headRefName,
      headRefOid: view.headRefOid,
      additions: view.additions,
      deletions: view.deletions,
      changedFiles: view.changedFiles,
      comments,
      verdicts,
      // GitHub's ledger markers ride in the review bodies.
      // GitHub では台帳のマーカーをレビューの本文に含める。
      ledgerCarriers: verdicts,
    };
  },

  getCurrentUser(): string {
    return currentUser();
  },

  composeUrl(prNumber: number, ownerRepo: string): string {
    checkOwnerRepo(ownerRepo);
    // The PR-page grammar is deterministic — no API call. The host is the
    // one gh calls are currently routed at (a subcommand's setGhHost), else
    // the operator-exported GH_HOST a gh child would inherit — the routing
    // this codebase applies, so the composed link lands where the review
    // ran. When NEITHER names a host, fail CLOSED with '': gh's own third
    // fallback is hosts.yml's authenticated default (a single recorded host
    // wins — go-gh's defaultHost), which this process cannot see, so
    // composing github.com there affirms a host the write may not have
    // taken — the link can resolve to a real, unrelated PR of a
    // same-named github.com repo while the review sits on a GHE host. ''
    // leaves the receipt linkless — submit's truthy checks drop the url,
    // and the skill relays the target's coordinates instead. The spelling
    // rides the shared PR-page helper — the SAME normalization
    // compose-review's comment anchors apply, so one run cannot print two
    // textual spellings of the same page (`--host GHE.Corp:443` lands on
    // `https://ghe.corp/…` in both).
    // PR ページの URL は決まった形式で、API を呼ばずに組み立てる。
    // ホストは現在の gh 呼び出しのルーティング先（サブコマンドの setGhHost）、次に gh の子プロセスが継承する運用者設定の GH_HOST の順で選ぶ。
    // これでレビューの実行先とリンク先が一致する。
    // 両方なければ空文字列を返す。
    // gh 自身が最後に使うのは hosts.yml の認証済みの既定ホスト（一件だけならそのホスト。
    // go-gh の defaultHost）で、このプロセスからは見えない。
    // ここで github.com を仮定すると、実際には GHE に投稿したレビューのリンクが github.com 上の同名リポジトリの別の PR を指す恐れがある。
    // 空文字列なら submit は受領記録の URL を省き、スキルが代わりに対象を特定する情報を伝える。
    // URL 表記は compose-review のコメントリンクと同じ PR ページ用ヘルパーで正規化するため、`--host GHE.Corp:443` なら両方が `https://ghe.corp/…` になる。
    const routed = getGhHost() ?? resolveGhHost(undefined);
    if (!routed) return '';
    const host = normalizeGhHostForUrl(routed);
    return `https://${host}/${ownerRepo}/pull/${prNumber}`;
  },
};
