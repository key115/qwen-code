/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Aone Code provider for the review-platform read interface. Every platform
// call is an `a1` invocation through aone-client.ts; git-local work (the
// diff) reuses lib/git.ts. This module owns the Aone API *shapes* so the
// subcommands and the skill prose never name an endpoint. See
// docs/design/2026-08-15-review-aone-provider.md.
// レビュープラットフォームの読み取りインターフェースを実装する Aone Code 用プロバイダー。
// プラットフォームへの呼び出しはすべて aone-client.ts 経由で `a1` を使い、差分などローカルの Git 操作には lib/git.ts を再利用する。
// Aone 固有の API の形式はここで扱うため、サブコマンドやスキルの説明にエンドポイントを書く必要はない。
// docs/design/2026-08-15-review-aone-provider.md 参照。
//
// 【補足】このファイルの役割: `qwen review` のプラットフォーム抽象（types.ts の ReviewPlatformReader）の
// Aone Code 実装。大きく 3 つの部分からなる。
//   1. aoneReader: 読み取りインターフェースの実装（MR 情報、差分、コメント、作業項目など）。
//      registry.ts の getPlatformReader() が Aone と判定したときに返す。
//   2. コメント・ステータス取得（listMrComments, getMrAuthorAndHead, getMrStatusChecks など）:
//      commands/review/presubmit.ts と comment-status.ts から直接呼ばれる。
//   3. 書き込み（submitAoneReview, AonePartialPostError）: commands/review/submit.ts から呼ばれる。
// 外部プロセス実行は aone-client.ts（a1 CLI）と ../git.ts（git）に委譲し、このファイルは応答形式の解釈と安全性検査を担う。
// GitHub 側の対応実装は github.ts。

import { git, gitRaw } from '../git.js';
import { isOwnerRepo } from '../gh.js';
import { PINNED_DIFF_CONFIG, PINNED_DIFF_FLAGS } from '../diff-flags.js';
import { isAoneHostFamily } from '../remote-match.js';
import {
  a1Json,
  a1JsonOnce,
  a1Once,
  ensureAoneAuthenticated,
  execErrorCause,
} from './aone-client.js';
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

// 【補足】`group/project` 形式であることを入口で検査する共通ガード。a1 の `--repo` 引数に不正な値を渡さないため。
function checkOwnerRepo(ownerRepo: string): void {
  if (!isOwnerRepo(ownerRepo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(ownerRepo)}`,
    );
  }
}

/** Shape of `a1 repo mr view <id>` (the fields we read). */
// `a1 repo mr view <id>` の応答のうち読み取るフィールド。
// 【補足】a1 の JSON 応答は形式が保証されないため、各フィールドを `?`（省略可能）として宣言し、読み取り側で既定値を補う。
// `author?: unknown` は「型が分からない値」を表す。any と違い、型を絞り込む（typeof 検査など）までは使えないので安全。
interface AoneMrView {
  mergeRequest?: {
    sourceBranch?: string;
    targetBranch?: string;
    detailUrl?: string;
    title?: string;
    description?: string;
    author?: unknown;
    state?: string;
  };
}

/** Shape of one `a1 repo mr workitem list` entry. */
// `a1 repo mr workitem list` が返す一件分の項目の形式。
interface AoneWorkitemRef {
  id: number;
  subject?: string;
  link?: string;
}

/**
 * Shape of one `a1 repo mr comment list` entry (the fields we read).
 * `path` present marks an inline (diff-anchored) comment; its absence marks
 * a thread-level comment on the MR itself — the channel the posted review
 * summaries ride on, and therefore where this pipeline's ledger markers
 * live.
 */
// `a1 repo mr comment list` の一件分のうち読み取るフィールド。
// `path` があれば差分に紐付くインラインコメント、なければ MR 自体のスレッドコメント。
// レビュー要約は後者として投稿されるため、この処理の台帳マーカーもそこにある。
interface AoneComment {
  id: number;
  note?: string;
  body?: string;
  author?: unknown;
  createdAt?: string;
  created_at?: string;
  path?: string;
  line?: number;
  parentNoteId?: number | null;
  /** Draft comments are unposted — neither discussion nor a prior round. */
  // 下書きコメントは未投稿なので、議論の一部にも、以前のラウンドにも数えない。
  isDraft?: boolean;
}

/** The author field tolerates the shapes a1 has shipped: a bare string or
 *  an object carrying the account under one of several keys. The first
 *  present non-empty one wins; `account` leads because that is the spelling
 *  `a1 auth whoami` answers in — the identity the own/foreign split
 *  compares against. */
// 投稿者はこれまでの a1 が返す複数の形式に対応する。
// 文字列そのものか、アカウントをいずれかのキーに持つオブジェクトで、最初に見つかった空でない値を使う。
// 自分のコメントと他の人のものを区別するときに照合する `a1 auth whoami` の表記に合わせて、`account` を優先する。
function aoneCommentAuthor(author: unknown): string {
  if (typeof author === 'string') return author;
  if (author !== null && typeof author === 'object') {
    const o = author as Record<string, unknown>;
    for (const key of ['account', 'username', 'login', 'name']) {
      const v = o[key];
      if (typeof v === 'string' && v !== '') return v;
    }
  }
  return '';
}

/** Shape of `a1 project workitem get <id>` (best-effort fields). */
// `a1 project workitem get <id>` の応答のうち、取得できたものを使うフィールド。
interface AoneWorkitem {
  id?: number;
  subject?: string;
  title?: string;
  description?: string;
  body?: string;
  comments?: Array<{
    author?: { name?: string; username?: string } | string;
    body?: string;
    content?: string;
    createdAt?: string;
    created_at?: string;
  }>;
}

/**
 * Parse the clone's origin URL into host + group/project. Handles the URL
 * form (`https://[user@]host/group[/subgroup]/project(.git)`), the scp-like
 * form (`[user@]host:group[/subgroup]/project` — user@ optional for
 * ssh-config/`insteadOf` setups), and nested groups (collapsed to the last
 * two segments, mirroring remote-match). The URL form is tried first so the
 * scheme is never swallowed by the scp branch.
 */
// クローンの origin URL をホストとグループ／プロジェクトに分ける。
// `https://[user@]host/group[/subgroup]/project(.git)` の URL 形式と `[user@]host:group[/subgroup]/project` の scp 形式に対応する。
// 後者の user@ は ssh-config や `insteadOf` を使う環境では省略できる。
// 入れ子グループでは remote-match と同じく末尾二要素を採用する。
// スキームが scp 形式のホストと誤解されないよう、先に URL 形式を試す。
export function parseRemoteUrl(url: string): RepoIdentity | null {
  const trimmed = url.trim();
  const schemeForm = /^[a-z+]+:\/\//i.test(trimmed);
  // Clean, per form:
  //  - URL form: the AUTHORITY is the span between `//` and the first `/`.
  //    Userinfo is consumed WHOLE within it — up to the authority's last
  //    `@` — so multi-`@` tokens (`user:S1@S2@host`) and `?`/`#` inside
  //    the secret (`https://user:pa?ss@host/…`) survive; a query strip run
  //    first would truncate the secret mid-credential. The query/fragment
  //    strip runs on the PATH portion only — an `@` inside a query or
  //    fragment value is the credential's own character, and letting it
  //    drive either strip fabricates coordinates from the query tail. A
  //    `/`-bearing secret puts the `@` in PATH territory (the authority
  //    ends at the first `/`): nothing is stripped, and the residue fails
  //    closed in `take` — it must never fold into a fabricated host.
  //  - scp form: parsed with GIT'S OWN grammar — hostinfo ends at the
  //    FIRST `:`, and userinfo is `user@` where the user carries neither
  //    `:` nor `/` (probed via GIT_TRACE: `git ls-remote
  //    'ci-user:/tok@host:g/p.git'` connects to host `ci-user`). A
  //    token-bearing origin (`oauth2:SECRET@host:…`) therefore has host
  //    `oauth2` in git too — the parser must agree, and the `@` residue
  //    fails closed in `take`. The earlier last-`@` consumption diverged
  //    from git and let the same-repo guard pass while git fetched from a
  //    DIFFERENT server than the parsed identity named. No userinfo
  //    cleaning here — the parse regex owns it.
  // The query string / fragment is then stripped on both forms: query-
  // string credentials (`?private_token=…`, a real CI pattern) would
  // otherwise become part of the repo coordinate; `[\s\S]*` eats newlines.
  // Finally trailing slashes before `.git`, so `…/p.git//` cannot defeat
  // the suffix strip. Git accepts all of these shapes.
  //
  // 日本語
  // 形式ごとに次のように整える。
  //  - URL 形式: `//` から最初の `/` までがオーソリティ（authority）。ユーザー情報はその中の最後の `@` までを
  //    まとめて取り除く。こうすると `user:S1@S2@host` のような複数 `@` や、秘密情報内の `?`/`#`
  //    （`https://user:pa?ss@host/…`）も正しく扱える。先にクエリを削ると認証情報の途中で切れてしまう。
  //    クエリ／フラグメントの除去はパス部分にだけ適用する。クエリやフラグメント内の `@` は認証情報そのものの文字であり、
  //    それを基準に除去するとクエリ末尾から偽のリポジトリ座標を作ってしまう。秘密情報に `/` が含まれると `@` はパス側に入る
  //    （オーソリティは最初の `/` で終わる）ので、何も除去されず、残った `@` は `take` で拒否される。偽のホストには決してしない。
  //  - scp 形式: Git 自身の文法で解析する。ホスト部分は最初の `:` で終わり、ユーザー情報は `:` も `/` も含まない `user@` のみ
  //    （GIT_TRACE で確認: `git ls-remote 'ci-user:/tok@host:g/p.git'` はホスト `ci-user` に接続する）。
  //    したがってトークン付きの origin（`oauth2:SECRET@host:…`）は Git でもホスト `oauth2` となり、パーサーもそれに合わせ、
  //    残った `@` は `take` で拒否する。以前の「最後の `@` まで取り除く」方式は Git と食い違い、同一リポジトリ検査を通過したのに
  //    Git は解析結果と別のサーバーから取得する、という状態を招いた。ここではユーザー情報を整えず、解析用の正規表現に任せる。
  // その後、両形式ともクエリ文字列とフラグメントを除去する。CI でよく使われる `?private_token=…` のような認証情報が
  // リポジトリ座標に混ざらないようにするため。`[\s\S]*` は改行も含めて一致させる。
  // 最後に `.git` の前の末尾スラッシュを除き、`…/p.git//` でも `.git` の除去が効くようにする。Git はこれらすべての形を受け付ける。
  let cleaned: string;
  if (schemeForm) {
    const parts = /^([a-z+]+:\/\/)([^/]*)([\s\S]*)$/i.exec(trimmed);
    const authority = parts?.[2] ?? '';
    const at = authority.lastIndexOf('@');
    cleaned =
      (parts?.[1] ?? '') +
      (at === -1 ? authority : authority.slice(at + 1)) +
      (parts?.[3] ?? '');
  } else {
    cleaned = trimmed;
  }
  cleaned = cleaned
    .replace(/[?#][\s\S]*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const take = (host: string, path: string): RepoIdentity | null => {
    // Defense in depth: if any `@` survived the userinfo consumption into
    // the host or a path segment, fail closed — a credential residue must
    // never become part of a parsed coordinate (it would echo through
    // meta's stdout and the HOSTNAME_RE refusal).
    // 多層防御として、ユーザー情報を取り除いた後もホストやパス要素に `@` が残る場合は拒否する。
    // 認証情報の残りをリポジトリの識別情報に混ぜ、meta の標準出力や HOSTNAME_RE の拒否理由に表示しないため。
    const parts = path.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    if (host.includes('@') || parts.some((p) => p.includes('@'))) {
      return null;
    }
    return {
      host: host.toLowerCase(),
      owner: parts[parts.length - 2],
      repo: parts[parts.length - 1],
      // The FULL path — the owner/repo collapse is non-injective on
      // nested-group platforms; the identity gates compare this when both
      // sides carry one.
      // グループを含む完全なパス。
      // 入れ子グループでは owner/repo だけにすると一意でなくなるため、比較する両方が完全なパスを持つ場合はこれを使って同一性を確認する。
      groupPath: parts.join('/').toLowerCase(),
    };
  };
  // URL form: scheme://[user@]host[:port]/group[/subgroup]/project. The
  // port is matched explicitly and discarded — without `(?::\d+)?` the
  // host capture stops at the port colon and the port number folds into
  // the path segments (`https://h:8443/solo` would parse as owner `8443`).
  // The path MUST start with `/`: a scheme input never falls through to
  // the scp grammar — `https://user:pa/ss` (no `@`, no port) is malformed
  // and fails closed instead of parsing host `user` from the userinfo
  // position.
  // URL 形式: scheme://[user@]host[:port]/group[/subgroup]/project。
  // ポートは明示的に一致させて捨てる。`(?::\d+)?` がないとホストの捕捉がポートのコロンで止まり、ポート番号がパス要素に
  // 入ってしまう（`https://h:8443/solo` が owner `8443` と解析される）。
  // パスは必ず `/` で始まる必要がある。スキーム付きの入力が scp 文法に落ちることはなく、`https://user:pa/ss`
  // （`@` もポートもない）は不正として拒否し、ユーザー情報の位置から `user` をホストとして読むことはない。
  if (schemeForm) {
    const m = /^[a-z+]+:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/i.exec(
      cleaned,
    );
    return m ? take(m[1], m[2]) : null;
  }
  // scp-like, GIT'S grammar: `[user@]host:path` — hostinfo ends at the
  // FIRST `:`, userinfo is `user@` with no `:` or `/` in the user part.
  // Token-bearing shapes (`oauth2:SECRET@host:…`, `ci-user:/tok@host:…`)
  // parse host = the span before that first colon, exactly as git connects
  // (GIT_TRACE-probed); their `@` residue lands in the path and fails
  // closed in `take` instead of fabricating coordinates.
  // scp 形式（Git の文法）: `[user@]host:path`。ホスト部分は最初の `:` で終わり、ユーザー情報は `:` と `/` を含まない `user@`。
  // トークン付きの形（`oauth2:SECRET@host:…`、`ci-user:/tok@host:…`）は Git の接続先と同じく最初のコロンより前をホストとして解析する
  // （GIT_TRACE で確認）。残った `@` はパスに入り、`take` で拒否されるので偽の座標を作らない。
  // 【補足】`(?!\/\/)` は否定先読み（negative lookahead）で、`host://` のようなスキーム風の入力を scp 形式として扱わないための条件。
  const m = /^(?:([^:@/]+)@)?([^:/]+):(?!\/\/)(.+)$/.exec(cleaned);
  return m ? take(m[2], m[3]) : null;
}

/** Redact a URL before putting it in a message — the raw secret must not
 *  reach stderr/logs/the transcript. Fail closed BY CONSTRUCTION: the split
 *  at the last `@` redacts everything before it — but ONLY when that `@`
 *  sits in the authority region. An `@` inside a query or fragment VALUE is
 *  the credential's own character (`?private_token=prefix@SECRET` is the
 *  shape this code's own cleaning comment calls "a real CI pattern"); there
 *  is no safe tail to keep after it, so the display fails closed with a
 *  constant instead of slicing around it. Six rounds of shape-by-shape
 *  slicing each missed the next shape — the class is closed, not patched.
 *  A userinfo-less origin carrying `@` only in the path is likewise a
 *  constant. */
// メッセージに含める前に URL を伏せ字にする。生の秘密情報を標準エラー、ログ、実行記録に出さないため。
// 構造上、安全側に倒れる（fail closed）ように作ってある。最後の `@` で分割してそれより前をすべて伏せるが、
// それはその `@` がオーソリティ部分にある場合に限る。クエリやフラグメントの値の中の `@` は認証情報自体の文字であり
// （`?private_token=prefix@SECRET` は上の整形処理のコメントが「実際の CI のパターン」と呼ぶ形）、その後に安全に残せる部分はないため、
// 前後を切り出さず固定文字列を表示する。形ごとに切り出し方を直す修正を 6 回重ねても毎回次の形を見落としたので、
// 個別対応ではなく問題の種類ごと閉じた。ユーザー情報がなくパスにだけ `@` を含む origin も固定文字列にする。
// 【補足】例: `https://u:tok@host/g/p` → `<redacted>@host/g/p`、`https://host/g/p?t=a@b` → `<redacted remote>`。
function redactUrl(url: string): string {
  const at = url.lastIndexOf('@');
  if (at === -1) return url.replace(/[?#][\s\S]*$/, '');
  const marker = url.search(/[?#]/);
  if (marker !== -1 && marker < at) return '<redacted remote>';
  const tail = url.slice(at + 1).replace(/[?#][\s\S]*$/, '');
  return `<redacted>@${tail}`;
}

// 【補足】`a1 repo mr view` を呼び、mergeRequest 部分だけを返す。存在しなければ例外。
// 戻り値型 `NonNullable<AoneMrView['mergeRequest']>` は、インデックスアクセス型でプロパティの型を取り出し、
// NonNullable で undefined/null を除いたもの（Java にはない型レベルの演算）。
function mrView(
  prNumber: number,
  ownerRepo: string,
): NonNullable<AoneMrView['mergeRequest']> {
  const view = a1Json<AoneMrView>(
    'repo',
    'mr',
    'view',
    String(prNumber),
    '--repo',
    ownerRepo,
  );
  if (!view.mergeRequest) {
    throw new Error(
      `a1 returned no mergeRequest for #${prNumber} of ${ownerRepo}`,
    );
  }
  return view.mergeRequest;
}

/** The MR-head refspec, stated ONCE for the provider: `fetchDiff` fetches
 *  it for the diff evidence and `fetchHeadRefSpec` hands it to fetch-pr for
 *  the worktree checkout — two copies would silently disagree if the Aone
 *  ref namespace ever changed. */
// MR の先端を取得する refspec はプロバイダー内で一か所に定義する。
// `fetchDiff` は差分用の先端を取得し、`fetchHeadRefSpec` は作業ツリーのチェックアウト用に fetch-pr に渡す。
// 別々に定義すると、Aone の参照の名前空間が変わったときに食い違いを見逃してしまう。
function mrHeadRefSpec(prNumber: number): string {
  return `refs/merge-requests/${prNumber}/head`;
}

/** The MR's live head SHA: under AGit-Flow `sourceBranch` IS the head.
 *  Stated ONCE for the provider — every read site (getMrAuthorAndHead,
 *  getPrMeta, getFetchMeta, getReviewContext, submit's pre-write drift
 *  gate, the head-moved-during-post re-read) routes through here.
 *  Hand-derived copies had already diverged on normalization (two of the
 *  five read untrimmed), and a padded server value then drifted against
 *  the trimmed reads — a phantom "PR head advanced during review" for an
 *  MR that never moved (#9629 review). */
// MR の現在の先端 SHA。
// AGit-Flow では `sourceBranch` 自体が先端なので、プロバイダー内の定義を一つにし、getMrAuthorAndHead、getPrMeta、getFetchMeta、getReviewContext、submit の投稿前検査、投稿中の先端移動の再確認の各経路がここを通る。
// 各所で求めていた頃は五か所のうち二か所で空白を除かず、サーバーが空白付きの値を返すと、動いていない MR に「PR head advanced during review」が出ていた（#9629 のレビュー）。
function aoneHeadSha(view: NonNullable<AoneMrView['mergeRequest']>): string {
  return (view.sourceBranch ?? '').trim();
}

/**
 * Allowlist shape for a server-controlled branch name reaching git's argv:
 * a plain branch name and nothing else — no option spellings, no refspec
 * shapes (`+`, `:`), no rev-parse metasyntax (`^`, `~`, `@{`), no ranges
 * (`..`), never the reserved word `HEAD` (fetch serves it silently and
 * merge-base resolves it through the stale clone-time symref), and never
 * the pseudo-ref set — `FETCH_HEAD` resolves to the just-fetched MR head
 * (an EMPTY diff beside full-range metadata), `ORIG_HEAD` to an arbitrary
 * ancestor. Both shape-legal, both silently wrong. The match is
 * CASE-INSENSITIVE: on case-insensitive filesystems (macOS/Windows
 * defaults) `.git/fetch_head` folds onto `.git/FETCH_HEAD` the
 * immediately-preceding fetch wrote, so lowercase spellings reach the same
 * pseudo-refs. Fail closed: an unusual-but-legal name is refused with a
 * clear metadata-stage error rather than guessed at inside a git
 * invocation. `refs/`-prefixed names ride the same rejection: they are
 * legal branch names (`git check-ref-format --branch` accepts
 * `refs/heads/x`), but as a fetch/merge-base argument they resolve
 * QUALIFIED refs the server controls (`refs/remotes/origin/HEAD` is the
 * clone's default-branch symref) — a wrong base disclosed only by a
 * misdescribing warning. fetch-pr's baseRefName guard carries the twin of
 * this check.
 */
// サーバーが制御するブランチ名を git の引数に渡すための許可リスト（allowlist）方式の形式検査。
// 単純なブランチ名だけを認め、それ以外は認めない。オプション表記、refspec の形（`+`, `:`）、rev-parse のメタ構文
// （`^`, `~`, `@{`）、範囲指定（`..`）は不可。予約語 `HEAD` も不可（fetch は黙って成功し、merge-base はクローン時の古いシンボリック参照で解決する）。
// 疑似参照も不可。`FETCH_HEAD` は直前に取得した MR の先端に解決され（範囲全体のメタデータと並んで空の差分になる）、
// `ORIG_HEAD` は任意の祖先に解決される。どちらも形式上は正当だが、黙って誤った結果になる。
// 照合は大文字小文字を区別しない。大文字小文字を区別しないファイルシステム（macOS/Windows の既定）では、
// `.git/fetch_head` が直前の fetch が書いた `.git/FETCH_HEAD` と同じファイルになり、小文字の表記でも同じ疑似参照に届くため。
// 安全側に倒し、珍しいが正当な名前は、git 実行の中で推測するのではなくメタデータ段階で明確なエラーとして拒否する。
// `refs/` で始まる名前も同様に拒否する。ブランチ名としては正当だが（`git check-ref-format --branch` は `refs/heads/x` を受け付ける）、
// fetch や merge-base の引数としてはサーバーが制御する完全修飾参照に解決される（`refs/remotes/origin/HEAD` はクローンの既定ブランチを指すシンボリック参照）。
// その結果、誤ったベースが、実態を誤って説明する警告だけを伴って使われてしまう。fetch-pr の baseRefName ガードにも同じ検査がある。
const GIT_PSEUDO_REFS =
  /^(FETCH|ORIG|MERGE|CHERRY_PICK|REVERT|REBASE|BISECT)_HEAD$/i;

// 【補足】上の説明どおりの許可リスト検査。条件をすべて満たすときだけ true（fetchDiff の対象ブランチ検査で使用）。
// 例: `master`, `release/1.2` は true、`-x`, `+main`, `a:b`, `HEAD`, `fetch_head`, `refs/heads/x`, `a..b` は false。
function isPlainBranchName(name: string): boolean {
  return (
    name.toUpperCase() !== 'HEAD' &&
    !GIT_PSEUDO_REFS.test(name) &&
    !name.includes('..') &&
    !/^refs\//i.test(name) &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)
  );
}

/** The full repository path named by the MR's own detail URL
 *  (`…/<group>[/subgroup…]/<project>/codereview/<id>`) — authoritative for
 *  which repo the MR lives in. Lowercased to compare against the parsed
 *  origin's groupPath. Undefined when absent or not the CR shape. */
// MR 自身の詳細 URL（`…/<group>[/subgroup…]/<project>/codereview/<id>`）が示す、MR が実際にあるリポジトリの完全なパス。
// 解析済みの origin の groupPath と比較するため小文字にする。
// URL がない場合やコードレビューの形式でない場合は undefined。
function mrRepoPath(detailUrl: string | undefined): string | undefined {
  if (!detailUrl) return undefined;
  const m = /^[a-z+]+:\/\/[^/]+\/(.+)\/codereview\/\d+(?:$|[/?#])/i.exec(
    detailUrl.trim(),
  );
  return m?.[1]?.toLowerCase();
}

/**
 * ONE `a1 repo mr comment list` query, shape-checked. a1 can answer this
 * exact command with a well-formed `a1.error/v1` error OBJECT at exit 0 (a
 * backend auth failure or a client timeout — measured by cleanup's
 * a1CommentList, same payload, same guard). `?? []` does not coalesce an
 * object, and `.filter`/`.find` on it would throw an UNTAGGED TypeError,
 * losing the envelope's actionable message — the difference between
 * "re-authenticate" and "schema drift" — at exactly the moment the read
 * fails for a recoverable reason. Surface the cause tagged instead.
 */
// 一回の `a1 repo mr comment list` の応答を取得し、形式を検査する。
// a1 はバックエンドでの認証失敗やクライアントのタイムアウトで、終了コード 0 のまま正規の `a1.error/v1` エラーオブジェクトを返すことがある。
// cleanup の a1CommentList で同じ応答を確認している。
// `?? []` ではオブジェクトを空配列にできず、そのまま .filter や .find を呼ぶと原因のない TypeError になる。
// 再認証が必要なのかスキーマが変わったのかを区別できるよう、エラーに処理名を添えて本来の原因を伝える。
function aoneCommentListing(
  prNumber: number,
  ownerRepo: string,
  ...extra: string[]
): AoneComment[] {
  const out = a1Json<unknown>(
    'repo',
    'mr',
    'comment',
    'list',
    '--mr',
    String(prNumber),
    '--repo',
    ownerRepo,
    '--sort',
    'asc',
    ...extra,
  );
  if (!Array.isArray(out)) {
    const cause = (out as { message?: unknown } | null)?.message;
    throw new Error(
      'a1 mr comment list returned an unexpected shape' +
        (typeof cause === 'string' && cause.trim() !== ''
          ? `: ${cause.trim()}`
          : ''),
    );
  }
  return out as AoneComment[];
}

/**
 * The MR's FULL comment surface: the default listing UNIONED with the
 * `--resolved` listing, deduped by id. The default listing EXCLUDES
 * resolved comments (measured by cleanup's auditAoneMrWrites: the MR's
 * `comments` minus `closedComments` is exactly what it returns), while
 * GitHub's REST fetches INCLUDE resolved-thread comments — so any consumer
 * that must see the same surface GitHub sees (the context bundle AND the
 * comment-body refetch a truncation note names) reads through this union.
 * A refetch that queried only the default list would throw "not found" for
 * a resolved id the context file had just rendered.
 *
 * DISCLOSED RESIDUAL: resolved REPLIES stay invisible — the `--resolved`
 * listing returns resolved ROOT inline comments only, and a1 exposes no
 * listing that includes their replies (same residual cleanup's audit
 * discloses, design doc #9617).
 */
// MR の全コメントを、既定の一覧と `--resolved` の一覧の和集合として取得し、ID で重複を除く。
// cleanup の auditAoneMrWrites で確認したとおり、既定の一覧は MR の `comments` から `closedComments` を引いたもので、解決済みコメントを含まない。
// GitHub の REST は解決済みスレッドを含むので、コンテキストの生成も省略表示に対する本文の再取得も同じ和集合を読む。
// 既定の一覧だけを再取得すると、コンテキストが表示した解決済み ID が見つからなくなる。
// 残る制約は解決済みスレッドの返信。
// `--resolved` は親のインラインコメントだけを返し、返信も含む一覧は a1 にない（cleanup の監査および設計書 #9617 と同じ制約）。
function aoneAllComments(prNumber: number, ownerRepo: string): AoneComment[] {
  const byId = new Map<number, AoneComment>();
  for (const c of [
    ...aoneCommentListing(prNumber, ownerRepo),
    ...aoneCommentListing(prNumber, ownerRepo, '--resolved'),
  ]) {
    if (typeof c.id === 'number' && !byId.has(c.id)) byId.set(c.id, c);
  }
  return [...byId.values()];
}

// 【補足】ReviewPlatformReader インターフェースを満たすオブジェクトリテラル。Java ならクラスで implements するところを、
// TypeScript では「型注釈付きの定数オブジェクト」で実装できる（構造的型付け: 必要なメソッドが揃っていれば適合）。
// registry.ts の getPlatformReader() 経由で fetch-pr.ts / fetch-diff.ts / meta.ts / pr-context.ts などから使われる。
export const aoneReader: ReviewPlatformReader = {
  kind: 'aone',

  ensureAuthenticated: ensureAoneAuthenticated,

  resolveRepo(): RepoIdentity {
    // Aone has no `repo view` default-repo resolution like gh — the identity
    // comes from the clone's own origin remote. There is no fork-parent hop:
    // the reviewer clones the repo the CR lives in.
    // Aone には gh の `repo view` のように既定リポジトリを決める機能がなく、クローン自身の origin リモートから特定する。
    // レビュー担当者は CR のあるリポジトリをクローンするため、フォーク元への移動はない。
    let url: string;
    try {
      url = git('remote', 'get-url', 'origin').trim();
    } catch (err) {
      const cause = execErrorCause(err);
      throw new Error(
        `cannot resolve the repository: no \`origin\` remote` +
          (cause ? ` (${cause})` : ''),
      );
    }
    const identity = parseRemoteUrl(url);
    if (!identity) {
      // Redact a `user:token@` prefix — token-bearing origins are common in
      // CI and the raw URL must not reach stderr/logs/the transcript.
      // CI ではトークンを含む origin がよく使われる。
      // `user:token@` の部分を伏せ、生の URL が標準エラー、ログ、実行記録に残らないようにする。
      throw new Error(
        `cannot parse the origin remote ${JSON.stringify(redactUrl(url))} into group/project`,
      );
    }
    // Detection can be steered onto this reader by an explicit `--host`
    // while the cwd clone sits on a DIFFERENT platform (the common
    // dual-remote Aone-migration setup: origin is a GitHub mirror). The
    // fetchDiff origin guard applies this same predicate for the same
    // reason; without it here the discovery branch emits a
    // self-contradictory identity ({platform:'aone', host:'github.com'})
    // and queries a1 with the mirror's coordinates.
    // cwd が別のプラットフォームのクローンでも、明示した `--host` でこのプロバイダーが選ばれることがある。
    // Aone への移行中に二つのリモートを使い、origin を GitHub ミラーにしている場合など。
    // fetchDiff が origin を確認するのと同じ判定をここでも使い、検出結果が {platform:'aone', host:'github.com'} と矛盾したり、ミラーの情報で a1 に問い合わせたりしないようにする。
    if (!isAoneHostFamily(identity.host)) {
      throw new Error(
        `cannot resolve an Aone repository: this clone's origin is on ` +
          `${JSON.stringify(identity.host)}, not the Aone host family — ` +
          `run from inside an Aone clone`,
      );
    }
    return identity;
  },

  getPrMeta(prNumber: number, ownerRepo: string): PrMeta {
    checkOwnerRepo(ownerRepo);
    const view = mrView(prNumber, ownerRepo);
    return {
      number: prNumber,
      headSha: aoneHeadSha(view),
      webUrl: view.detailUrl ?? '',
    };
  },

  getClosingIssues(prNumber: number, ownerRepo: string): ClosingIssueRef[] {
    checkOwnerRepo(ownerRepo);
    // Aone links Aone workitems, not repo issues. There is no cross-repo
    // notion, so every reference carries the PR's own repo coordinate.
    // Aone がリンクする対象はリポジトリの Issue ではなく Aone の作業項目。
    // リポジトリをまたぐという概念がないため、各参照には PR 自身のリポジトリ情報を入れる。
    const items = a1Json<AoneWorkitemRef[]>(
      'repo',
      'mr',
      'workitem',
      'list',
      '--mr',
      String(prNumber),
      '--repo',
      ownerRepo,
    );
    return (items ?? []).map((item) => ({
      number: item.id,
      ownerRepo,
    }));
  },

  getIssue(issueNumber: number, ownerRepo: string): LinkedIssue {
    checkOwnerRepo(ownerRepo);
    const item = a1Json<AoneWorkitem>(
      'project',
      'workitem',
      'get',
      String(issueNumber),
    );
    const comments: IssueComment[] = (item.comments ?? []).map((c) => ({
      author:
        (typeof c.author === 'string'
          ? c.author
          : (c.author?.name ?? c.author?.username)) ?? '',
      body: c.body ?? c.content ?? '',
      createdAt: c.createdAt ?? c.created_at ?? '',
    }));
    return {
      number: issueNumber,
      ownerRepo,
      title: item.subject ?? item.title ?? '',
      body: item.description ?? item.body ?? '',
      comments,
    };
  },

  fetchDiff(prNumber: number, ownerRepo: string): string {
    checkOwnerRepo(ownerRepo);
    // Aone has no `gh pr diff`; the diff is git-local and fetched from
    // `origin`. Verify origin IS the repo the seam was called with — the
    // GitHub path's `gh pr diff <n> --repo <o/r>` provided that scoping; a
    // lightweight run from a DIFFERENT Aone clone would otherwise fetch the
    // ref from the wrong repository (ref-not-found, or a wrong MR's diff
    // written as evidence if the global id happens to exist there).
    // Aone には `gh pr diff` に相当するコマンドがなく、origin から取得してローカルで Git 差分を作る。
    // GitHub 側の `gh pr diff <n> --repo <o/r>` と同様、指定したリポジトリと origin の一致を確認する。
    // 他の Aone クローンで軽量レビューを実行した場合、参照が見つからなかったり、同じグローバル ID が存在すれば別の MR の差分をレビュー根拠として保存したりするのを防ぐ。
    let originUrl: string | undefined;
    try {
      originUrl = git('remote', 'get-url', 'origin').trim();
    } catch {
      originUrl = undefined;
    }
    const originIdentity = originUrl ? parseRemoteUrl(originUrl) : null;
    // The MR view is consulted BEFORE the guard: its detailUrl names the
    // repo the MR actually lives in — authoritative identity, where the
    // seam's `ownerRepo` is only the collapsed last-two form. The collapse
    // is non-injective on nested-group platforms, so a different group's
    // same-tail clone would pass an owner/repo comparison and serve the
    // ref-fetch; comparing FULL paths (origin's parsed groupPath against
    // the detailUrl's path) closes it. Without a detailUrl the guard falls
    // back to the collapsed comparison (plus the host check).
    // 照合より先に MR を取得する。
    // MR の detailUrl が実際のリポジトリのパスを示し、インターフェースの `ownerRepo` は末尾二要素だけを示す。
    // 入れ子グループでは後者の名前が重なることがあるため、origin から解析した groupPath と detailUrl の完全なパスを比較する。
    // detailUrl がない場合はホストの確認と末尾二要素による照合に戻す。
    const view = mrView(prNumber, ownerRepo);
    const mrPath = mrRepoPath(view.detailUrl);
    // The comparison carries the origin's HOST too — owner/repo equality
    // alone lets a same-named repo on a DIFFERENT platform pass the guard
    // and serve the ref-fetch. The host arm keys on the CANONICAL Aone
    // family predicate (port/trailing-dot/case normalized) — detection
    // accepts a dotted-FQDN origin as Aone, so the diff gate must too; a
    // harder comparison here refused a genuine clone with a misdirecting
    // remedy.
    // 同じ owner/repo を別のプラットフォームで使えるので、照合には origin のホストも含める。
    // Aone 系ホストの共通の判定でポート、末尾のドット、大小文字を正規化する。
    // 検出側が末尾ドット付きの完全修飾名を Aone と認める以上、差分取得側も同じように認める。
    // 以前の厳しすぎる照合では正規のクローンを拒否し、不適切な対処方法を示していた。
    const sameRepo =
      originIdentity !== null &&
      isAoneHostFamily(originIdentity.host) &&
      (mrPath !== undefined
        ? originIdentity.groupPath === mrPath
        : `${originIdentity.owner}/${originIdentity.repo}` === ownerRepo);
    if (!sameRepo) {
      throw new Error(
        `the cwd clone is ${
          originIdentity
            ? `${originIdentity.host}/${originIdentity.owner}/${originIdentity.repo}`
            : 'not a readable git clone'
        }, not ${ownerRepo} — run from inside a clone of the target repo`,
      );
    }
    // Aone has no `gh pr diff`; the diff is git-local. Fetch the MR head into
    // a throwaway ref, merge-base it against the target branch, and diff.
    // Aone には `gh pr diff` がないため、Git をローカルで使う。
    // MR の先端を一時参照に取得し、対象ブランチとのマージベースを求めて差分を取る。
    // 【補足】fetchDiff 全体の手順:
    //   1. origin が対象リポジトリと同じか確認（上の sameRepo）。
    //   2. 対象ブランチ名を許可リストで検査。
    //   3. MR 先端を PID 付きの一時ブランチへ強制フェッチ。
    //   4. 対象ブランチをフェッチ（失敗は警告のみ）し、merge-base を求める（失敗時は先端の第一親で代用）。
    //   5. `base..head` の差分を latin1 文字列として返す。
    //   6. finally で一時ブランチを必ず削除する。
    const target = view.targetBranch ?? 'master';
    // The target branch is SERVER-controlled metadata reaching git's argv.
    // Validate ALLOWLIST-style — accept only a plain branch name — because
    // a denylist of hostile spellings cannot enumerate the channels, and
    // each admitted one has a distinct wrong outcome:
    //  - dash-leading parses as an option: `git fetch origin
    //    --upload-pack=<payload>` executes the attacker-named program on
    //    the remote host with the reviewer's credentials (creatable by
    //    full-refname push);
    //  - leading `+` parses as a FORCE refspec after `--` — `+master`
    //    silently fetches the wrong head (stale evidence, no WARNING);
    //  - a colon parses as `src:dst` refspec — force-moving the
    //    just-fetched throwaway ref or a reviewer-local branch;
    //  - `HEAD` makes `git fetch origin -- HEAD` exit 0 SILENTLY and
    //    merge-base resolves through the stale clone-time symref
    //    (wrong-base diff, zero disclosure);
    //  - rev-parse metasyntax (`master^`, `~1`, `@{…}`) rev-parses to a
    //    WRONG base under a WARNING that misdescribes the state;
    //  - the empty string degrades the run to a garbled diff-less
    //    fallback instead of this clean metadata-stage refusal.
    // The character class is git's branch-name shape (no `..`, no leading
    // dot); `HEAD` is reserved. The `--` below also ends option parsing
    // for whatever reaches the fetch.
    // 日本語
    // 対象ブランチ名はサーバーが制御するメタデータであり、それが git の引数に渡る。
    // 危険な表記を列挙する拒否リスト（denylist）ではすべての経路を網羅できず、しかも認めてしまった経路ごとに別の誤動作が起きるので、
    // 単純なブランチ名だけを受け付ける許可リスト方式で検証する。
    //  - `-` で始まる名前はオプションと解釈される: `git fetch origin --upload-pack=<payload>` はレビュー担当者の認証情報で
    //    リモートホスト上の攻撃者指定プログラムを実行する（完全な参照名でプッシュすれば作成できる）。
    //  - 先頭の `+` は `--` の後でも強制（force）refspec と解釈される: `+master` は黙って誤った先端を取得する（古い根拠、警告なし）。
    //  - コロンは `src:dst` の refspec と解釈される: 取得したばかりの一時参照やレビュー担当者のローカルブランチを強制移動させる。
    //  - `HEAD` は `git fetch origin -- HEAD` を黙って終了コード 0 で終わらせ、merge-base はクローン時の古いシンボリック参照で解決される
    //    （誤ったベースの差分で、何も知らされない）。
    //  - rev-parse のメタ構文（`master^`, `~1`, `@{…}`）は誤ったベースに解決され、状態を誤って説明する警告が出る。
    //  - 空文字列は、このメタデータ段階での明確な拒否ではなく、崩れた差分なしの代替処理に実行を劣化させる。
    // 文字クラスは git のブランチ名の形（`..` なし、先頭ドットなし）で、`HEAD` は予約語。
    // 下の `--` も、fetch に届く値のオプション解析をそこで終わらせる。
    if (!isPlainBranchName(target)) {
      throw new Error(
        `refusing target branch ${JSON.stringify(target)} from the MR ` +
          `metadata — not a plain branch name`,
      );
    }
    // The throwaway ref is suffixed with the pid: two concurrent fetchDiff
    // runs for the same MR in one clone (two /review sessions; a review
    // worktree shares refs/heads with the main clone) would otherwise
    // share the name — session A's finally-delete kills session B between
    // fetch and diff (`unknown revision` mid-review), and a pre-existing
    // local branch of the reserved name is force-moved by the `+` fetch,
    // then deleted, reflog and all (fsck dangling-commit recovery only).
    // 一時参照には PID を付ける。
    // 一つのクローンで同じ MR に対する fetchDiff を二つ同時に実行する場合、レビュー用作業ツリーはメインのクローンと refs/heads を共有するので、同じ名前では一方の finally による削除が他方のフェッチと差分取得の間に入り、レビュー中に「unknown revision」が出る。
    // 予約名と同名の既存のローカルブランチも強制フェッチで移動し、後始末で reflog とともに削除されるため、復旧には fsck による参照のないコミットの探索が必要になる。
    const ref = `__qwen-review-diff-${prNumber}-${process.pid}`;
    try {
      // Force-fetch (`+`): a stale throwaway ref left by an interrupted
      // earlier run would otherwise make this fetch fail whenever the MR head
      // was rewritten — the normal AGit-Flow iteration shape.
      // 強制フェッチ（`+`）を使う。
      // 先の実行が中断して古い一時参照が残った場合も、AGit-Flow の通常の更新で MR の履歴が書き換わるたびにフェッチに失敗しないようにする。
      git('fetch', 'origin', `+${mrHeadRefSpec(prNumber)}:${ref}`);
      // Fetch the target branch so the merge-base is current. If the fetch
      // fails (transient network, expired credential), DISCLOSE it: merge-base
      // then resolves against a possibly-stale local ref, and the diff may
      // carry every commit merged into the target since the clone. Mirrors
      // fetch-pr's `baseFetchFailed` → WARNING. The fetch is an EXPLICIT
      // BRANCH REFSPEC: a bare `git fetch origin -- <target>` dwims onto a
      // same-named TAG (exit 0, FETCH_HEAD-only, tracking ref untouched —
      // the stale-base state above with no WARNING, since the "fetch
      // succeeded").
      // マージベースを最新にするため、対象ブランチをフェッチする。
      // 一時的なネットワーク障害や認証期限切れで失敗した場合は明示する。
      // 古いローカル参照に対してマージベースを求めると、クローン後に対象ブランチへ入ったすべてのコミットが差分に混ざり得る。
      // fetch-pr の `baseFetchFailed` と同じ警告である。
      // 取得元と取得先をブランチの refspec で明示し、名前だけのフェッチで同名タグが選ばれ、成功扱いなのに追跡参照は未更新となるのを防ぐ。
      try {
        git(
          'fetch',
          'origin',
          `+refs/heads/${target}:refs/remotes/origin/${target}`,
        );
      } catch {
        process.stderr.write(
          `WARNING: could not fetch origin/${target} — the merge-base is ` +
            `resolved from a possibly stale local ref, so the diff may not be ` +
            `the one under review.\n`,
        );
      }
      let base: string;
      try {
        // QUALIFIED tracking ref: git resolves an unqualified
        // `origin/<target>` in refs/tags and refs/heads BEFORE refs/remotes,
        // so a tag or branch literally named `origin/<targetBranch>` — a
        // PUSHABLE refname any user with push access (e.g. the MR author)
        // can create, and a fresh clone auto-carries — would shadow the
        // just-fetched tracking ref and silently move the merge base.
        // 追跡参照は完全修飾名で指定する。git は修飾なしの `origin/<target>` を refs/remotes より先に
        // refs/tags と refs/heads で解決する。そのため `origin/<targetBranch>` という名前のタグやブランチ
        // （プッシュ権限を持つ誰でも、たとえば MR 作成者でも作れ、新しいクローンにも自動で含まれる）が
        // 取得したばかりの追跡参照を覆い隠し、マージベースを黙って動かしてしまう。
        base = git(
          'merge-base',
          `refs/remotes/origin/${target}`,
          // QUALIFIED head side: an unqualified throwaway-ref name resolves
          // in refs/tags before refs/heads — same shadow class as the base
          // arm, on the head.
          // 先端側も完全な参照名を使う。
          // 一時参照の名前だけでは refs/heads より先に refs/tags が解決されるため、ベース側と同様に指定を明確にする。
          `refs/heads/${ref}`,
        );
      } catch {
        // Target branch not present locally — fall back to diffing the head
        // against its first parent (single-commit AGit-Flow CRs). DISCLOSE:
        // a multi-commit MR then gets only its LAST commit served as the
        // complete diff, and the target-fetch WARNING above (if it fired)
        // reads as though a merge-base were still resolved — it was not.
        // fetch-pr's GitHub path is loud about this same class
        // (`baseFetchFailed` → WARNING); silence here would let the skill
        // review and post findings over a fragment of the change.
        // 対象のブランチがローカルにない場合は先端とその第一親を比較する。
        // 一件のコミットからなる AGit-Flow の CR には使えるが、複数コミットの MR では最後の一件分しか返せないため警告する。
        // 先のフェッチ失敗の警告だけではマージベースを取得できたと誤解される。
        // GitHub 側の fetch-pr が同様の問題を `baseFetchFailed` で知らせるのと同じく、部分的な差分だけでスキルがレビューして投稿するのを防ぐ。
        process.stderr.write(
          `WARNING: no merge-base with origin/${target} — diffing the head ` +
            `against its first parent; a multi-commit MR's diff may be ` +
            `incomplete.\n`,
        );
        base = `refs/heads/${ref}~1`;
      }
      // gitRaw, not git(): git() has no maxBuffer (1 MiB default → ENOBUFS on
      // a routine monorepo diff), rewrites \r\n→\n (altering every CRLF-file
      // hunk), and decodes utf8 while fetch-diff writes latin1 (dropping CJK
      // bytes). gitRaw is 512 MiB, no CRLF rewrite; latin1 matches the write.
      // Spread the pinned diff config/flags (as fetch-pr/local-diff do): an
      // un-pinned `color.diff=always` makes every `diff --git` line
      // unrecognisable and computeDiffStats returns zeros.
      // git() には maxBuffer の指定がなく、通常のモノレポの差分でも既定の 1 MiB を超えて ENOBUFS になり得る。
      // また CRLF を LF に変え、UTF-8 としてデコードするため、latin1 で書く fetch-diff では CJK 文字のバイトも失われる。
      // gitRaw なら上限は512 MiB、CRLF の変換がなく、書き込みと同じ latin1 を使える。
      // fetch-pr や local-diff と同じ固定の差分設定とフラグを展開する。
      // `color.diff=always` の影響を受けるとすべての `diff --git` 行を認識できず computeDiffStats がゼロを返してしまう。
      return gitRaw(
        ...PINNED_DIFF_CONFIG,
        'diff',
        ...PINNED_DIFF_FLAGS,
        // Head side qualified — same shadow class as the merge-base reads.
        // 先端側には完全な参照名を使う。
        // マージベースの読み取りと同じ名前の衝突を防ぐため。
        `${base}..refs/heads/${ref}`,
      ).toString('latin1');
    } finally {
      try {
        git('branch', '-D', ref);
      } catch {
        // The ref may not exist if the fetch failed; nothing to clean.
        // フェッチに失敗した場合は参照が存在せず、後始末も不要になる。
      }
    }
  },

  getCommentBody(
    kind: CommentKind,
    id: number,
    ownerRepo: string,
    prNumber?: number,
  ): string {
    checkOwnerRepo(ownerRepo);
    if (prNumber === undefined) {
      throw new TypeError(
        'aone comment bodies are addressed per-MR — pass `--pr <mr id>`',
      );
    }
    // Aone has one flat comment collection per MR; the text is in `note`.
    // Serve the SAME surface getReviewContext renders — the full union that
    // INCLUDES resolved comments — because the refetch note that lands here
    // is emitted for a comment the context file carried, which may be a
    // resolved one; a default-only query would throw "not found" for it.
    // The union helper also shape-checks the a1.error/v1 envelope.
    // Aone のコメントは MR ごとの一つの一覧に並び、本文は `note` に入る。
    // getReviewContext が表示するものと同じ、解決済みを含む和集合を返す。
    // ここで本文を再取得するのはコンテキストに省略表示されたコメントであり、解決済みの場合もある。
    // 既定の一覧だけでは見つからないため、`a1.error/v1` 応答の形式も検査する共通ヘルパーを使う。
    const comments = aoneAllComments(prNumber, ownerRepo);
    const found = comments.find((c) => c.id === id);
    // Throw on a miss — returning '' would be indistinguishable from a
    // genuinely-empty body, and the orchestrator would proceed on corrupted
    // evidence (the GitHub provider 404s on a bad id; keep the seam aligned).
    // 見つからない場合は例外。
    // 空文字列だけでは、本当に本文が空のコメントと見分けられず、オーケストレーターが誤った根拠で続行してしまう。
    // 不正な ID で 404 を返す GitHub 側と扱いをそろえる。
    if (!found) {
      throw new Error(
        `comment ${id} not found in MR ${prNumber} of ${ownerRepo}`,
      );
    }
    return found.note ?? found.body ?? '';
  },

  fetchHeadRefSpec(prNumber: number): string {
    return mrHeadRefSpec(prNumber);
  },

  getFetchMeta(prNumber: number, ownerRepo: string): FetchMeta {
    checkOwnerRepo(ownerRepo);
    const view = mrView(prNumber, ownerRepo);
    return {
      headRefOid: aoneHeadSha(view),
      baseRefName: view.targetBranch ?? 'master',
      // The reviewer clones the repo the CR lives in — never cross-repo.
      // レビュー担当者は CR があるリポジトリをクローンするため、複数リポジトリをまたぐことはない。
      isCrossRepository: false,
      body: view.description,
      // Aone does not report diff stats; fetch-pr computes them locally.
      // Aone が返さない差分の統計は fetch-pr がローカルで計算する。
    };
  },

  getReviewContext(prNumber: number, ownerRepo: string): ReviewContext {
    checkOwnerRepo(ownerRepo);
    const view = mrView(prNumber, ownerRepo);
    // One flat collection serves the three GitHub channels; `--sort asc`
    // gives chronological order (the GitHub endpoints' natural order).
    // The full resolved-INCLUSIVE surface (default + `--resolved`, deduped
    // by id, envelope-guarded) comes from the shared helper — the SAME one
    // getCommentBody reads, so a refetch note emitted for any rendered
    // comment (resolved included) always finds its body.
    // GitHub では三つに分かれるコメントを Aone では一つの一覧から取る。
    // `--sort asc` は GitHub の各エンドポイントと同じ時系列順。
    // 既定の一覧と `--resolved` を合わせ、ID で重複を除き、エラー応答も検査する getCommentBody と同じヘルパーを使う。
    // 表示したコメントは解決済みでも、省略表示の案内どおり再取得すれば必ず本文が見つかる。
    const allComments = aoneAllComments(prNumber, ownerRepo);
    // DISCLOSED RESIDUAL: resolved REPLIES stay invisible — the `--resolved`
    // listing returns resolved ROOT inline comments only, and a1 exposes no
    // listing that includes their replies (same residual cleanup's audit
    // discloses, design doc #9617). A resolved thread therefore renders its
    // root without its reply chain; the re-check walk is unaffected (a
    // reply alone never retires a blocker — the code decides).
    // 残る制約は解決済みスレッドの返信。
    // `--resolved` は解決済みの先頭のインラインコメントだけを返し、返信も含む一覧は a1 にない（cleanup の監査や設計書 #9617 でも同様）。
    // そのため解決済みスレッドでは先頭のみを表示する。
    // 再確認ではコードで解消を判断し、返信だけでブロッカーを外すことはないので影響しない。
    const comments: ReviewContextComment[] = allComments
      .filter((c) => !c.isDraft)
      .map((c) => ({
        id: c.id,
        author: aoneCommentAuthor(c.author),
        body: c.note ?? c.body ?? '',
        createdAt: c.createdAt ?? c.created_at ?? '',
        ...(c.path !== undefined ? { path: c.path } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.parentNoteId !== undefined && c.parentNoteId !== null
          ? { parentId: c.parentNoteId }
          : {}),
      }));
    // Aone has no review object: no verdicts. The ledger markers ride the
    // posted summaries, which are thread-level (path-less) comments — those
    // are the carriers, shaped as verdicts for the shared recovery walk.
    // Aone にレビューオブジェクトはなく、判定一覧もない。
    // 台帳マーカーは投稿済みの要約、つまりパスを持たないスレッドコメントに入る。
    // 共通の復元処理が読めるよう、これらを判定と同じ形式にする。
    const carriers: ReviewContextVerdict[] = comments
      .filter((c) => c.path === undefined)
      .map((c) => ({
        id: c.id,
        author: c.author,
        body: c.body,
        state: 'COMMENTED',
        submittedAt: c.createdAt,
      }));
    return {
      title: view.title ?? '',
      body: view.description ?? '',
      authorLogin: aoneCommentAuthor(view.author),
      state: view.state ?? '',
      baseRefName: view.targetBranch ?? 'master',
      // Under AGit-Flow the head is a bare SHA and sourceBranch carries it;
      // rendering `target ← <sha>` is truthful and informative. A
      // non-AGit-Flow MR's real branch name renders the same way. Both
      // fields route through the provider's ONE head normalization — a
      // padded server value must not diverge from the trimmed reads every
      // other subcommand reports (aoneHeadSha's docstring names the read
      // sites; this one joins them).
      // AGit-Flow ではブランチ名のない先端 SHA が sourceBranch に入るため、`target ← <sha>` と表示すれば内容を正しく伝えられる。
      // 通常の MR の実際のブランチ名も同じ形式で表示する。
      // 両方ともプロバイダー共通の先端正規化を通し、サーバーの空白付きの値と他のサブコマンドの結果とのずれを防ぐ。
      // aoneHeadSha の説明に列挙された利用箇所と同じ扱い。
      headRefName: aoneHeadSha(view),
      headRefOid: aoneHeadSha(view),
      // Aone reports no diff stats; the context header degrades.
      // Aone が差分の統計を返さないため、コンテキストのヘッダーではその表示を省略する。
      comments,
      verdicts: [],
      ledgerCarriers: carriers,
    };
  },

  // 【補足】呼び出し元は commands/review/pr-context.ts（台帳マーカーやコメントがあるときだけ呼び、
  // 結果を recoverLedger などの「自分の投稿か」の判定に使う）。types.ts のインターフェースは照会失敗時の例外を
  // 許しているが、この Aone 実装はすべての例外を捕捉して空文字列を返す。pr-context は空文字列も例外と同じく
  // 「アカウント不明」として扱うので、結果として同じ安全側の扱いになる。
  getCurrentUser(): string {
    // The seam contract: '' on the empty-output shapes, never an untagged
    // throw or a non-string leak. A literal `null` payload PARSES (the
    // cleanup audit's aoneWhoamiAccount guards the same shape); an exit-0
    // empty stdout throws inside a1Json before any guard runs, so the call
    // is wrapped; a non-string account reaching recoverLedger's
    // `.toLowerCase()` would throw into the conservative recovery strip
    // and silently lose the ledger anchor.
    // ここでは空出力に相当する応答には空文字列を返し、原因を示さない例外や文字列でない値を呼び出し元に渡さない。
    // JSON の `null` は正しく解析されるが（cleanup の aoneWhoamiAccount でも確認している）、終了コード 0 で標準出力が空だと検査前に a1Json が例外を投げるので、呼び出し自体を保護する。
    // 文字列以外のアカウントを recoverLedger の `.toLowerCase()` まで通すと、例外を受けた復元処理が保守的に扱い、台帳の基準が黙って失われる。
    try {
      const who = a1Json<{ account?: unknown } | null>('auth', 'whoami');
      return typeof who?.account === 'string' ? who.account : '';
    } catch {
      return '';
    }
  },

  composeUrl(prNumber: number, ownerRepo: string): string {
    checkOwnerRepo(ownerRepo);
    // Reader-backed by construction: an Aone MR link can NEVER be assembled
    // from owner/repo — the collapse to the last two segments names a
    // different (possibly nonexistent) repo for a nested-group project —
    // so the only source is the platform's own detailUrl. A fetch failure
    // degrades to '' — a missing link must not fail a consumer that owns
    // the post's fate — but NOT silently: every other fail-open in this
    // provider discloses on stderr, and a failing re-query (auth expiry,
    // a network blip past the retry budget) must stay distinguishable
    // from the designed coordinates-relay case.
    // Aone の MR リンクはプラットフォーム自身が返す detailUrl だけから取得する。
    // 入れ子グループのプロジェクトを owner/repo の末尾二要素から組み立てると、存在しない、または別のリポジトリを指してしまう。
    // 取得に失敗しても、投稿結果を処理する呼び出し元を失敗させないよう空文字列を返す。
    // ただし認証の期限切れや再試行後も続くネットワーク障害と、意図どおり識別情報だけを伝える場合は区別できるよう、他の続行可能な異常と同様に標準エラーに理由を出す。
    try {
      return mrView(prNumber, ownerRepo).detailUrl ?? '';
    } catch (err) {
      const cause = execErrorCause(err);
      process.stderr.write(
        `WARNING: the Aone MR-link lookup failed` +
          (cause ? ` (${JSON.stringify(cause.slice(0, 80))})` : '') +
          `; the Posted line degrades to the target's coordinates.\n`,
      );
      return '';
    }
  },
};

// ---------------------------------------------------------------------------
// Comment / status reads — the Aone backing for `comment-status` and
// `presubmit` (Phase 3's dedup/self-PR slice of
// docs/design/2026-08-13-review-platform-provider-abstraction.md). Aone's
// comment collection is flat (inline comments, replies, and global summary
// comments all in `mr comment list`), but the DEFAULT query excludes
// RESOLVED comments while a `--resolved` query returns the resolved root
// inline ones (measured — cleanup's bypass audit pins the same shape on
// this exact command), so listMrComments unions the two. Threading rides
// `parentNoteId`, thread state rides `closed`/`outdated`. Comments carry NO
// commit anchor — the commit_id half of GitHub's classification has no
// input here, and the consumers map around it (presubmit keys staleness on
// `outdated` instead).
// ---------------------------------------------------------------------------
// `comment-status` と `presubmit` のための Aone のコメント・ステータス取得（docs/design/2026-08-13-review-platform-provider-abstraction.md の第3段階、重複排除と自分の PR の判定）。
// Aone はインライン、返信、全体の要約がすべて `mr comment list` に並ぶ。
// 既定の一覧は解決済みを除外し、`--resolved` は解決済みスレッドの先頭のインラインコメントを返す。
// cleanup の監査で同じコマンドの応答を確認済みで、listMrComments はその和集合を取る。
// スレッドの紐付けは `parentNoteId`、状態は `closed` と `outdated` で表す。
// コメントにはコミット位置を示す情報がないため、GitHub の commit_id を用いた分類に相当する入力はない。
// presubmit は古さの判定に `outdated` を使う。

/** One entry of `a1 repo mr comment list --mr <id> -f json` (the fields the
 *  consumers read; the text is in `note`, `body` stays empty on known a1
 *  versions but is tolerated). */
// `a1 repo mr comment list --mr <id> -f json` の一件分のうち呼び出し元が読むフィールド。
// 本文は `note` にある。
// 既知の a1 バージョンでは `body` は空だが、こちらに本文が入る形式も受け付ける。
export interface AoneMrComment {
  id: number;
  note?: string;
  body?: string;
  path?: string;
  line?: number | null;
  /** 'right' (new side) or 'left' (old side). */
  // 'right' は新しい側、'left' は古い側。
  side?: string;
  /** The discussion was resolved — a1 stamps the numeric 1 (measured;
   *  cleanup's RawAoneComment pins the same payload); a boolean stays
   *  tolerated for shape drift. */
  // 議論が解決済みか。
  // a1 が数値の 1 を返すことを確認しており、cleanup の RawAoneComment でも同じ形式を確かめている。
  // 応答形式の変化に備えて真偽値も受け付ける。
  closed?: number | boolean;
  /** The anchor no longer maps to the live head's diff (a past amend moved
   *  the code). */
  // 過去のコミットの修正でコードが移り、位置が現在の先端の差分に対応しなくなった。
  outdated?: boolean;
  /** Set on replies; points at the thread root. */
  // 返信に設定され、スレッドの先頭を指す。
  parentNoteId?: number | null;
  isAiComment?: boolean;
  isDraft?: boolean;
  createdAt?: string;
  created_at?: string;
  author?: unknown;
}

/** The account name an a1 payload carries, tolerant across the shapes a1
 *  emits ({username} / {account} / {login} / {name} / a bare string). ''
 *  when none is readable — the consumers' identity gates decide what an
 *  unknown account means (never a silent self-match). */
// a1 の応答に入っているアカウント名。
// {username}、{account}、{login}、{name}、文字列のみの各形式を受け付ける。
// 読み取れなければ空文字列を返す。
// アカウント不明の場合の判断は呼び出し元で行い、暗黙に本人と見なさない。
export function aoneAccountName(author: unknown): string {
  if (typeof author === 'string') return author.trim();
  if (author !== null && typeof author === 'object') {
    const o = author as Record<string, unknown>;
    for (const key of ['username', 'account', 'login', 'name']) {
      const v = o[key];
      if (typeof v === 'string' && v.trim() !== '') return v.trim();
    }
  }
  return '';
}

/** The MR's author account and live head SHA (`sourceBranch` IS the head
 *  under AGit-Flow), from ONE `mr view` fetch. One call answers both
 *  halves presubmit and comment-status need (self-PR detection /
 *  authorReplied + drift). A missing author (deleted account) reports '',
 *  which fails the self-PR comparison soft, like the GitHub path's
 *  `author: null` (#9629 consolidated here). */
// 一回の `mr view` で取得する MR 作成者のアカウントと現在の先端 SHA（AGit-Flow の `sourceBranch` が先端）。
// presubmit や comment-status が必要とする、自分の PR か、作者が返信したか、先端が移動したかの情報を一回でそろえる。
// 作者が削除済みなどで不明なら空文字列を返し、自分の PR の比較では不一致とする。
// GitHub の `author: null` と同様（#9629 で統合）。
export function getMrAuthorAndHead(
  prNumber: number,
  ownerRepo: string,
): { author: string; headSha: string } {
  checkOwnerRepo(ownerRepo);
  const view = mrView(prNumber, ownerRepo);
  return {
    author: aoneAccountName(view.author),
    headSha: aoneHeadSha(view),
  };
}

/** One `a1 repo mr comment list` query, shape-checked: a1 can also answer
 *  a well-formed error OBJECT with exit 0 (cleanup's a1CommentList
 *  measures the same command) — a bare `null` stays the tolerated
 *  "no comments" shape, any other non-array must surface a1's `message` as
 *  a named error, not crash `.filter` with an untagged TypeError. */
// `a1 repo mr comment list` を一度実行し、応答の形式を検証する。
// a1 は終了コード 0 で正規のエラーオブジェクトを返すこともある（cleanup の a1CommentList で確認）。
// `null` だけは「コメントなし」とし、それ以外の配列でない値は、`.filter` の TypeError になる前に、a1 の `message` をコマンド名付きで報告する。
function mrCommentListQuery(...flags: string[]): AoneMrComment[] {
  const out = a1Json<AoneMrComment[] | null>(
    'repo',
    'mr',
    'comment',
    'list',
    ...flags,
  );
  if (out === null) return [];
  if (!Array.isArray(out)) {
    const cause = (out as { message?: unknown } | null)?.message;
    throw new Error(
      'a1 mr comment list returned an unexpected shape' +
        (typeof cause === 'string' && cause.trim() !== ''
          ? `: ${cause.trim()}`
          : ''),
    );
  }
  return out;
}

/** The MR's comment list (inline + replies + global): the DEFAULT query
 *  unioned with the `--resolved` query, deduped by id — the default
 *  excludes RESOLVED comments while `--resolved` returns the resolved ROOT
 *  INLINE ones (the shape cleanup's bypass audit measures and pins on this
 *  exact command); resolved replies stay invisible, a1 exposes no listing
 *  that includes them. Draft (unpublished) entries are dropped at the read
 *  site so BOTH consumers — the comment-status index and presubmit's dedup
 *  — never classify a comment nobody can see: a leftover draft in the
 *  finding shape would otherwise overlap-drop a genuinely new finding,
 *  silently withholding it. Only an explicit `true` reads as unpublished —
 *  an unreadable draft state stays in (fail toward the visible-comment
 *  reading). */
// MR のコメント一覧（インライン、返信、全体コメント）は、既定の一覧と `--resolved` の一覧を ID の重複を除いて合わせる。
// 前者は解決済みを除き、後者は解決済みの先頭のインラインコメントを返すことを cleanup の監査でも確認している。
// 解決済みの返信も含む一覧は a1 にない。
// 未投稿の下書きは読み取り時に除き、comment-status の索引にも presubmit の重複判定にも入れない。
// 残った下書きを投稿済みの指摘と誤認し、本当に新しい指摘を重複として黙って省くのを防ぐ。
// 未投稿と扱うのは明示的な true だけで、不明なものは表示済みの可能性を優先して残す。
export function listMrComments(
  prNumber: number,
  ownerRepo: string,
): AoneMrComment[] {
  checkOwnerRepo(ownerRepo);
  const listed = mrCommentListQuery(
    '--mr',
    String(prNumber),
    '--repo',
    ownerRepo,
  );
  const resolved = mrCommentListQuery(
    '--mr',
    String(prNumber),
    '--repo',
    ownerRepo,
    '--resolved',
  );
  const byId = new Map<number, AoneMrComment>();
  for (const c of [...listed, ...resolved]) {
    if (typeof c.id === 'number' && !byId.has(c.id)) byId.set(c.id, c);
  }
  return [...byId.values()].filter((c) => c.isDraft !== true);
}

/** The reviewing account, as `a1 auth whoami -f json` reports it. */
// `a1 auth whoami -f json` が返す、レビューを行うアカウント。
export function aoneWhoami(): string {
  const out = a1Json<unknown>('auth', 'whoami');
  return aoneAccountName(out);
}

/** Locate a `checks` array in an `a1 repo mr status` answer: the top level
 *  first, then one nesting level down (a1 wraps payloads differently across
 *  subcommands). Entries that are not objects are dropped — a classifier
 *  reading a string entry as a record would report every gate as pending on
 *  a key typo, and the drop keeps the shape contract honest. `null` means
 *  NO checks array was readable — none recognizable, or a found array whose
 *  entries ALL died on that filter — distinct from a found-but-empty array,
 *  which is a real "no gates exist" statement. */
// `a1 repo mr status` の応答から `checks` 配列を最上位、次に一段下の順に探す。
// サブコマンドによって応答の包み方が異なるため。
// オブジェクトでない項目は除外し、文字列をレコードとして読んだために各ゲートを保留中と誤判定しないようにする。
// 読み取れるチェック配列が見つからないか、見つけた配列の全項目がフィルターで除かれたら null。
// 一方、実際に空配列があった場合は「ゲートがない」ことを示すので区別する。
// 【補足】下の `(e): e is Record<string, unknown> => …` は型ガード（type predicate）。filter の結果の要素型を
// unknown から Record<string, unknown> に絞り込む。Java の instanceof 後のキャストに近いが、コンパイル時の型だけを変える。
function extractStatusChecks(
  out: unknown,
): Array<Record<string, unknown>> | null {
  const containers: unknown[] = [out];
  if (out !== null && typeof out === 'object' && !Array.isArray(out)) {
    for (const v of Object.values(out as Record<string, unknown>)) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        containers.push(v);
      }
    }
  }
  for (const container of containers) {
    // The seed IS the payload — a bare `null` answer (the shape
    // listMrComments tolerates) must read as "no recognizable checks
    // array", not crash the loop on a property read.
    // 探索の初期値は応答自体。
    // listMrComments でも許容する単独の `null` は「認識できるチェック配列なし」と扱い、プロパティ参照でループを失敗させない。
    if (container === null || typeof container !== 'object') {
      continue;
    }
    const checks = (container as Record<string, unknown>)['checks'];
    if (Array.isArray(checks)) {
      const objects = checks.filter(
        (e): e is Record<string, unknown> =>
          e !== null && typeof e === 'object' && !Array.isArray(e),
      );
      // A found array the filter empties entirely is the SAME unreadable
      // gate state as no array at all — returning [] here would hand the
      // caller the all-clear shape over a shape drift.
      // 見つかった配列の全項目がフィルターで除かれた場合も、配列不在と同じくゲート状態を読み取れない。
      // ここで [] を返すと、応答形式が変わっただけなのに呼び出し元がすべて正常と判定してしまう。
      if (objects.length === 0 && checks.length > 0) return null;
      return objects;
    }
  }
  return null;
}

/** The MR's merge-gate / CI checks (`a1 repo mr status <id> -f json`).
 *  A found-but-empty array stays `[]` — the GitHub contract's "no CI at
 *  all" shape, which the classifier reads as `no_checks` with zero totals
 *  and does NOT downgrade. `undefined` means a1 answered but no
 *  readable `checks` array was present — none recognizable, or one every
 *  entry of which was garbage — the caller maps that unreadable gate
 *  state to pending, never to the all-clear. */
// MR のマージ条件と CI チェック（`a1 repo mr status <id> -f json`）。
// 空配列が実際にあれば `[]` を保持する。
// GitHub と同じ「CI 自体がない」形式で、分類は件数ゼロの `no_checks` となり判定を引き下げない。
// 一方、応答があっても識別可能な `checks` 配列がない、または全項目の形式が不正なら `undefined` とする。
// 呼び出し元はこれを未確定として扱い、すべて正常と見なさない。
export function getMrStatusChecks(
  prNumber: number,
  ownerRepo: string,
): Array<Record<string, unknown>> | undefined {
  checkOwnerRepo(ownerRepo);
  const out = a1Json<unknown>(
    'repo',
    'mr',
    'status',
    String(prNumber),
    '--repo',
    ownerRepo,
  );
  const checks = extractStatusChecks(out);
  return checks ?? undefined;
}

// ---------------------------------------------------------------------------
// Write path — the Aone half of `qwen review submit` (Phase 3 of
// docs/design/2026-08-13-review-platform-provider-abstraction.md).
//
// Aone has no Create-Review batch API: a review is N+1 calls — one
// `a1 repo mr comment create` per inline finding, one for the summary,
// plus `a1 repo mr approve` on an APPROVE. The order is the design's Q5
// policy: inline first, summary LAST (the summary never references
// something not yet posted), so a mid-batch failure leaves a state the
// terminal report can describe exactly.
// ---------------------------------------------------------------------------
// `qwen review submit` の Aone 向け書き込み（docs/design/2026-08-13-review-platform-provider-abstraction.md の第3段階）。
// Aone にレビュー一括作成 API はないため、インラインの指摘一件につき一回の `a1 repo mr comment create` と要約一回、さらに APPROVE の場合は `a1 repo mr approve` を呼ぶ。
// 順序は設計の Q5 に従いインラインを先に、要約を最後に投稿する。
// 要約が未投稿の内容を参照することがなく、途中で失敗しても端末に正確な反映状況を表示できる。

/** One inline finding as it lands on the MR. */
// MR に投稿するインラインの指摘一件分。
export interface AoneInlineComment {
  path: string;
  /**
   * The new-side line — a multi-line range posts on its END line. The
   * old side CANNOT be anchored (a1 expresses `--line` as a new-side
   * position only — probed 2026-08-21, see
   * docs/design/2026-08-21-review-aone-removed-line-anchoring.md), and
   * the platform validates NOTHING (any integer posts; a wrong number
   * lands on the same-numbered new-side line silently). submit therefore
   * validates every anchor against the captured diff and relocates the
   * unanchorable BEFORE this batch is built — nothing reaching here is
   * unvouched.
   */
  // 差分の新しい側の行番号。
  // 複数行にわたる指摘はその末尾行に投稿する。
  // a1 の `--line` は新しい側の位置しか指定できず、古い側には紐付けられない（2026-08-21 の確認。
  // docs/design/2026-08-21-review-aone-removed-line-anchoring.md 参照）。
  // プラットフォームは整数ならどれでも受け付けるので、間違った行番号も新しい側の同番号の行に黙って付く。
  // submit はこのバッチを作る前に、取得済みの差分で全位置を照合し、紐付けられない指摘を移す。
  // ここに来るものはすべて確認済み。
  line: number;
  body: string;
}

export interface AoneSubmitRequest {
  prNumber: number;
  ownerRepo: string;
  /** The head SHA the review was composed against (GitHub's commit_id). */
  // レビューを作成するときに対象とした先端 SHA（GitHub の commit_id）。
  commitId: string;
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  /** The composed summary body. */
  // 作成済みのレビュー要約の本文。
  body: string;
  comments: AoneInlineComment[];
}

export interface AoneSubmitResult {
  /** Ids of the inline comments created (only the ones a1 reported). */
  // 作成したインラインコメントの ID。
  // a1 が返したものだけを含める。
  inlineCommentIds: number[];
  /** How many inline comments were created — ids are best-effort. */
  // 作成したインラインコメントの件数。
  // すべての ID が取得できるとは限らない。
  postedInline: number;
  summaryCommentId?: number;
  summaryPosted: boolean;
  /** False only when the event was APPROVE and the approve call failed. */
  // イベントが APPROVE で、承認の呼び出しに失敗した場合だけ false。
  approved: boolean;
  approveError?: string;
  /** True when the head moved DURING the posting batch — the pre-write
   *  drift gate is check-then-post, so an amend pushed mid-batch orphans
   *  every inline comment; the post stands but the pins may not. */
  // 投稿バッチの実行中に先端が移動した場合は true。
  // 投稿直前に検査してから書き込む方式なので、途中で amend をプッシュすると、すべてのインラインの指摘が古いコードを指し得る。
  // 投稿自体は有効でも、行との対応は保証できない。
  headMovedDuringPost?: boolean;
  webUrl: string;
}

/**
 * A write that FAILED MID-BATCH. The MR already carries part of the
 * review; the structured counts keep submit's report exact, and its
 * do-not-re-run advice keeps a retry from double-posting what landed.
 *
 * `ambiguous` says the FAILED write itself may have reached the server:
 * an exec error cannot tell "refused" from "accepted, then the transport
 * died" — a1 killed by the deadline AFTER the POST committed, a
 * connection reset mid-response, an HTTP 5xx after the server wrote. The
 * comment is then live on the MR while the count says it never landed,
 * and a retry posts it twice. So an ambiguous failure is counted as
 * LANDED for the do-not-re-run advisory — overcounting by one is a
 * cosmetic lie; undercounting is a duplicate post.
 *
 * `headMovedDuringPost` carries the mid-batch drift disclosure the
 * success path re-reads for: a batch runs minutes of sequential execs,
 * and an AGit-Flow amend pushed mid-batch orphans the landed pins at
 * code the author already replaced. Undefined when the re-read itself
 * failed — "could not verify" is not "verified stable", but it also
 * must not mask the post failure.
 */
// 一連の書き込みが途中で失敗し、レビューの一部はすでに MR にある状態。
// 反映済みの件数を構造化して submit が正確に報告し、最初から再実行して二重投稿しないよう案内する。
// `ambiguous` は、失敗とされた書き込み自体もサーバーに届いた可能性を表す。
// 書き込み終了後のタイムアウト、応答途中の接続リセット、書き込み後の HTTP 5xx など、実行エラーだけでは拒否と受理後の切断を区別できない。
// 未反映と数えて再試行すれば投稿が重複するため、再実行を避ける案内では曖昧な一件も反映済みと扱う。
// 一件多く数える影響は表示だけで済む。
// `headMovedDuringPost` は、成功時と同じ投稿後の先端の再確認結果。
// 数分かかる逐次実行の途中で AGit-Flow の amend がプッシュされると、投稿済みの位置が古いコードを指す。
// 再確認自体に失敗した場合は undefined とし、「確認不能」と「変化なし」を区別しつつ投稿失敗そのものを隠さない。
// 【補足】constructor の引数に `readonly` を付けると、同名の読み取り専用フィールドが自動で宣言・代入される
// （TypeScript のパラメータプロパティ。Java ならフィールド宣言と this.x = x を書く部分）。
// submit.ts は `instanceof AonePartialPostError` でこのエラーを判別し、部分投稿の報告と「再実行しないで」の案内を出す。
export class AonePartialPostError extends Error {
  constructor(
    message: string,
    readonly postedInline: number,
    readonly inlineCommentIds: number[],
    readonly summaryPosted: boolean,
    readonly ambiguous: boolean = false,
    readonly headMovedDuringPost?: boolean,
  ) {
    super(message);
    this.name = 'AonePartialPostError';
  }
}

/** The created comment's id, read back best-effort — shapes tolerated:
 *  `{id}`, or one level nested (`{comment|note|result|data: {id}}`). The
 *  id feeds the failure report and tomorrow's audit; a miss degrades to
 *  "posted, id unknown", never to a failed submit. */
// 作成したコメントの ID を、取得できる範囲で読む。
// `{id}` または一段入れ子の `{comment|note|result|data: {id}}` を受け付ける。
// 失敗時の報告や後日の監査に使うが、取得できなくても投稿失敗とはせず「投稿済み、ID 不明」とする。
function createdCommentId(out: unknown): number | undefined {
  if (out === null || typeof out !== 'object') return undefined;
  const o = out as Record<string, unknown>;
  if (typeof o['id'] === 'number') return o['id'];
  for (const key of ['comment', 'note', 'result', 'data']) {
    const nested = o[key];
    if (nested !== null && typeof nested === 'object') {
      const id = (nested as Record<string, unknown>)['id'];
      if (typeof id === 'number') return id;
    }
  }
  return undefined;
}

// 【補足】コメントを 1 件作成し、作成されたコメント ID（取れなければ undefined）を返す。
// inline を渡すとファイル・行に紐付くインラインコメント、省略すると MR 全体へのコメント（要約用）になる。
// `...(inline ? [...] : [])` はスプレッド構文で、条件付きで引数を追加する定石。
function createMrComment(
  prNumber: number,
  ownerRepo: string,
  message: string,
  inline?: { path: string; line: number },
): number | undefined {
  // No AI-comment marking here, BY PLATFORM CONSTRAINT: probed 2026-08-21
  // on a scratch CR (issue #9614) — `comment create` does NOT auto-set
  // `isAiComment` for the posting identity (both a general and an inline
  // probe read back false, re-checked minutes later against an async
  // classifier), and a1 v0.1.90 exposes no flag to request it. Created
  // comments therefore sit in the generic discussion gate, never the
  // dedicated ai_comment merge gate; submit's REQUEST_CHANGES note
  // discloses that. When a1 ships a marking flag, THIS call is where it
  // gets passed.
  // a1JsonOnce is the tolerant read-back: an exec FAILURE propagates (a real
  // post failure — the partial-post path counts what landed before it), but a
  // SUCCEEDED exec whose answer does not parse is "accepted, id unknown", not
  // a failure. Throwing on the parse miss would undercount the partial-post
  // report by exactly this comment and, if it was the first, suppress the
  // do-not-re-run advisory altogether (see aone-client.ts).
  // プラットフォームの制約により AI コメントの印は付けない。
  // 2026-08-21 に確認用 CR で調べたところ（#9614）、`comment create` はこの投稿アカウントの `isAiComment` を自動設定せず、全体コメントもインラインも数分後の非同期分類の再確認で false だった。
  // a1 v0.1.90 にそれを指定するフラグもない。
  // したがって投稿は通常の議論のマージ条件に入り、専用の ai_comment 条件には入らない。
  // submit の REQUEST_CHANGES の説明でこの点を伝える。
  // 将来フラグが追加されたらここで渡す。
  // a1JsonOnce は書き込みの実行失敗を伝播し、それまでに投稿できた件数を部分失敗の経路で数える。
  // 一方、実行が成功して解析だけ失敗した場合は「受理済み、ID 不明」。
  // そうしないと、この一件を過少計上し、最初の一件なら再実行しないようにとの案内まで消える（aone-client.ts 参照）。
  const out = a1JsonOnce<unknown>(
    'repo',
    'mr',
    'comment',
    'create',
    '--mr',
    String(prNumber),
    '--repo',
    ownerRepo,
    ...(inline ? ['--file', inline.path, '--line', String(inline.line)] : []),
    '--message',
    message,
  );
  return createdCommentId(out);
}

/** The cause of an a1 failure for a terminal report — the one line the
 *  user reads, capped so a kilobyte stack trace never lands there. */
// 端末の報告には a1 の失敗原因を一行で出す。
// 長大なスタックトレースが入らないよう上限を設ける。
function a1Cause(err: unknown): string {
  const e = err as Error & {
    stderr?: Buffer | string;
    status?: number;
    signal?: string;
  };
  const firstLine = (text: string): string | undefined =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .find(Boolean);
  // The message an execFileSync failure raises is NEVER a text source
  // here: its first line is the "Command failed: a1 …" preamble, and Node
  // embeds the FULL argv in that preamble — for a comment create, the
  // ENTIRE multi-line comment body. a1's real error rides the captured
  // `stderr` property. An empty-stderr failure (the 120 s deadline kill
  // — aone-client's own note: "usually no stderr" — SIGKILL/OOM, an a1
  // crash before writing) has no trustworthy text source at all, so the
  // fallback reports the EXIT FACTS, never the message: parsing it would
  // quote a line of the operator's own review text as the "cause".
  // execFileSync が投げるメッセージは、ここでは原因のテキストとして使わない。
  // 先頭の「Command failed: a1 …」に Node が引数全体を埋め込み、コメント作成時には複数行のレビュー本文まで入るため。
  // a1 の実際のエラーは捕捉した `stderr` にある。
  // 120秒の期限での終了（aone-client にあるとおり通常 stderr はない）、SIGKILL、メモリ不足、出力前の異常終了などで stderr が空なら、信頼できる原因テキストはない。
  // 終了状態だけを示し、利用者のレビュー本文の一行を「原因」として表示しない。
  const stderr = e.stderr === undefined ? undefined : String(e.stderr);
  const cause =
    (stderr === undefined ? undefined : firstLine(stderr)) ??
    `a1 failed without stderr` +
      (typeof e.status === 'number' ? ` (exit ${e.status})` : '') +
      (e.signal ? ` (signal ${e.signal})` : '');
  return cause.length > 300 ? `${cause.slice(0, 300)}…` : cause;
}

/** The post-batch head re-read, stated ONCE for both disclosure paths:
 *  did the MR head move away from the composed `commitId`? Undefined when
 *  the re-read itself failed OR came back without a head to compare —
 *  "could not verify" is not "verified stable", and either shape
 *  degrades to unknown; it never masks the outcome it reports on (the
 *  post failure on the partial path, the post itself on the success
 *  path). */
// 投稿後の二つの報告経路で使う先端の再確認を一か所にまとめる。
// 作成時の `commitId` から MR の先端が動いたかを返す。
// 再読に失敗した場合や比較用の先端が得られなかった場合は undefined とし、「確認不能」を「変化なし」とは扱わない。
// 部分失敗時は投稿失敗を、成功時は投稿成功を隠さない。
function headMovedSinceCompose(
  prNumber: number,
  ownerRepo: string,
  commitId: string,
): boolean | undefined {
  try {
    const afterHead = aoneHeadSha(mrView(prNumber, ownerRepo));
    if (afterHead === '') return undefined;
    return afterHead !== commitId;
  } catch {
    return undefined;
  }
}

/**
 * Post a composed review to an Aone MR. The verdict mapping is the
 * design's D6: APPROVE runs the native `mr approve` AFTER the summary
 * lands; COMMENT is the summary alone; REQUEST_CHANGES has NO native
 * equivalent — the summary carries an explicit blocking header, and the
 * unresolved inline Criticals carry the blocking semantics through the
 * discussion merge gate (NEVER the ai_comment gate: a1 cannot mark a
 * comment as AI — see createMrComment).
 *
 * Throws BEFORE writing when the head drifted (the commit_id check
 * GitHub's API performs server-side). Throws AonePartialPostError when
 * a write fails mid-batch; an approve failure alone does NOT throw —
 * the review is fully posted, only the native approval is missing, and
 * the result says so.
 */
// 作成済みレビューを Aone の MR に投稿する。
// 設計の D6 に従い、APPROVE は要約の投稿後に標準の `mr approve` を実行し、COMMENT は要約だけを投稿する。
// REQUEST_CHANGES には標準の操作がないため、要約に明示的なブロッキングの見出しを付け、未解決のインラインの Critical 指摘を通常の議論のマージ条件に反映する。
// a1 では AI コメントと指定できないため、ai_comment 条件には入らない（createMrComment 参照）。
// 先端が変わっていれば書き込み前に例外にする。
// GitHub API がサーバー側で確認する commit_id に対応する。
// バッチの途中で書き込みに失敗したら AonePartialPostError。
// 標準の承認操作だけが失敗した場合はレビュー自体はすべて投稿済みなので、例外にせず結果で伝える。
// 【補足】処理の流れ（commands/review/submit.ts から呼ばれる）:
//   1. 入力検査と a1 の認証確認。
//   2. MR を取得し、先端 SHA がレビュー作成時（req.commitId）と同じか確認（違えば書き込み前に拒否）。
//   3. 全メッセージのバイト数を検査（OS の引数長上限を超えるなら何も書かずに拒否）。
//   4. インラインコメントを順に投稿 → 要約を最後に投稿（途中失敗は AonePartialPostError）。
//   5. APPROVE なら `a1 repo mr approve`（失敗しても例外にせず approveError に記録）。
//   6. 先端を再確認し、投稿中に動いたかを結果に含めて返す。
// すべて同期処理（execFileSync）で、並列化はしていない。投稿順序を保証し、失敗時点を正確に数えるため【推測】。
export function submitAoneReview(req: AoneSubmitRequest): AoneSubmitResult {
  checkOwnerRepo(req.ownerRepo);
  ensureAoneAuthenticated();

  const view = mrView(req.prNumber, req.ownerRepo);
  // a1 comments carry no commit anchor — the drift gate GitHub's Create
  // Review API enforces server-side (422 on a moved commit_id) lives
  // here. Under AGit-Flow an update AMENDS the single commit: posting a
  // review composed against the orphaned head would pin every inline
  // comment at code the author already replaced. An empty sourceBranch
  // cannot gate — nothing to compare against — and posts unanchored.
  // a1 のコメントにはコミットへの紐付けがないので、GitHub の Create Review API がサーバー側で行う先端の確認（commit_id が変わったときの 422）をここで行う。
  // AGit-Flow の更新は単一コミットを amend するため、すでに置き換えられた先端向けのレビューを投稿するとすべてのインライン位置が古いコードに付く。
  // sourceBranch が空なら比較対象がなく、先端を確定できないまま投稿する。
  const liveHead = aoneHeadSha(view);
  if (liveHead !== '' && liveHead !== req.commitId) {
    throw new Error(
      `refusing to post: the MR head moved — the review was composed ` +
        `against ${req.commitId}, but the live head is ${liveHead}. ` +
        `Re-review the new head before posting.`,
    );
  }

  // a1 takes the whole comment body as ONE argv element, and Linux caps a
  // single element at MAX_ARG_STRLEN = 131072 BYTES (not characters).
  // compose-review's BODY_MAX_CHARS is 65536 *characters* — a limit written
  // for GitHub and counted in chars — a CJK character is 3 bytes in UTF-8,
  // and a bilingual body folds the full Chinese copy in again. A long
  // Chinese review therefore sits comfortably inside the composer's cap and
  // outside the OS argv limit: the summary create — deliberately LAST —
  // would die with E2BIG only after every inline comment already landed,
  // stranding the MR with blockers and no verdict. Guard every message up
  // front so the batch refuses WHOLE, before anything posts. (The GitHub
  // branch streams over stdin precisely to dodge this; a1 has no stdin or
  // file input for `--message`, so a size gate is the honest substitute.)
  // a1 はコメント本文全体を一つの引数として取り、Linux の一引数の上限 MAX_ARG_STRLEN は131072バイト。
  // compose-review の BODY_MAX_CHARS は GitHub 向けの65,536文字で、バイト数ではない。
  // CJK の文字は UTF-8 で3バイトのものがあり、二言語の本文には中国語の全文も重ねて入る。
  // 長い中国語レビューでは作成側の上限内でも OS の引数上限を超え、最後に送る要約が E2BIG で失敗し、MR にインラインのブロッカーだけが残る。
  // 何も投稿する前に全メッセージを検査し、上限超過ならバッチ全体を拒否する。
  // GitHub 側は標準入力を使うが、a1 の `--message` には標準入力やファイルから渡す方法がないためサイズを検査する。
  const A1_ARG_MAX_BYTES = 131072;
  const summaryMessage =
    req.event === 'REQUEST_CHANGES'
      ? `**Request changes**\n\n${req.body}`
      : req.body;
  const oversized = [
    ...req.comments.map((c, i) => ({
      what: `inline comment ${i + 1} (${c.path}:${c.line})`,
      text: c.body,
    })),
    { what: 'the summary comment', text: summaryMessage },
  ].find((m) => Buffer.byteLength(m.text, 'utf8') >= A1_ARG_MAX_BYTES);
  if (oversized) {
    throw new Error(
      `refusing to post: ${oversized.what} is ` +
        `${Buffer.byteLength(oversized.text, 'utf8')} bytes — over the ` +
        `${A1_ARG_MAX_BYTES}-byte single-argument limit a1 must pass it ` +
        `as. Nothing was written; the findings are in the terminal ` +
        `output and the saved report, and the USER can post them by ` +
        `hand — hand-posting is never an agent action.`,
    );
  }

  const postedIds: Array<number | undefined> = [];
  let summaryPosted = false;
  let summaryCommentId: number | undefined;
  try {
    for (const c of req.comments) {
      postedIds.push(
        createMrComment(req.prNumber, req.ownerRepo, c.body, {
          path: c.path,
          line: c.line,
        }),
      );
    }
    // An empty summary posts nothing: `-m ''` is refused by a1, and an
    // empty summary comment would be noise. Guard on the MESSAGE actually
    // posted (`summaryMessage`), not the raw body — on REQUEST_CHANGES the
    // blocking header is prepended, so a header-only summary still posts
    // even when the composed body is empty (which compose-review produces
    // today: C≥1 with inline-only Criticals → RC with body ''). The same
    // `summaryMessage` is what the size gate above measures — one view of
    // the decision, not two. (For COMMENT/APPROVE, summaryMessage ===
    // req.body, so an empty body still skips.)
    // 空の要約は投稿しない。
    // a1 は `-m ''` を拒否し、空コメントを置く意味もない。
    // 判定には元の本文でなく、実際の投稿内容 `summaryMessage` を使う。
    // REQUEST_CHANGES は冒頭にブロッキングの見出しを足すので、インラインのみの Critical 指摘で C≥1 となり本文が空の場合も、見出しは投稿する。
    // 上のサイズ検査も同じ `summaryMessage` を測る。
    // COMMENT と APPROVE では summaryMessage === req.body のため、空の本文は従来どおり投稿しない。
    if (summaryMessage.trim() !== '') {
      summaryCommentId = createMrComment(
        req.prNumber,
        req.ownerRepo,
        summaryMessage,
      );
      summaryPosted = true;
    }
  } catch (err) {
    // Every error that reaches here is a write's EXEC failure — parse
    // misses are tolerated one layer down and never throw. An exec
    // failure cannot distinguish "refused" from "accepted, then the
    // transport died", so the failing write may ALREADY be live on the
    // MR even though the count never saw it: mark the failure ambiguous
    // so submit's do-not-re-run advisory fires regardless of the count.
    // ここに届くエラーは書き込みコマンド自体の失敗だけで、解析失敗は一段下で許容する。
    // 実行失敗では拒否と受理後の切断が区別できず、件数に表れなくても失敗した投稿がすでに MR にある可能性がある。
    // 曖昧な失敗として、件数にかかわらず submit が再実行しないよう案内する。
    const ids = postedIds.filter((n): n is number => typeof n === 'number');
    // State the summary's fate explicitly when it was the write that died:
    // "N of N inline comment(s) landed" alone reads as a complete review,
    // but the verdict carrier (the blocking header on a Request changes)
    // is then absent from the MR — the one fact remainder-completion needs.
    // 要約の書き込みに失敗した場合はその結果を明記する。
    // 「N 件中 N 件のインラインコメントを投稿」だけではレビュー完了に見えるが、判定を担う要約（変更要求ならブロッキングの見出し）が MR にない。
    // 残りを完了するのに必要な情報である。
    const summaryFate =
      !summaryPosted && postedIds.length === req.comments.length
        ? `; the summary did NOT land`
        : '';
    // The same mid-batch drift disclosure the success path carries: an
    // amend pushed during the batch orphans the landed pins, and a write
    // failure must not silently drop the warning.
    // 成功時と同じく、バッチ実行中の先端移動を知らせる。
    // 途中で amend がプッシュされると、すでに付けたコメントの位置が古くなるため、書き込みに失敗した場合も警告を出す。
    throw new AonePartialPostError(
      `posting to MR ${req.prNumber} of ${req.ownerRepo} failed after ` +
        `${postedIds.length} of ${req.comments.length} inline comment(s)` +
        `${summaryPosted ? ' and the summary' : ''} landed` +
        `${summaryFate}: ` +
        a1Cause(err),
      postedIds.length,
      ids,
      summaryPosted,
      true,
      headMovedSinceCompose(req.prNumber, req.ownerRepo, req.commitId),
    );
  }

  let approved = false;
  let approveError: string | undefined;
  if (req.event === 'APPROVE') {
    try {
      a1Once(
        'repo',
        'mr',
        'approve',
        String(req.prNumber),
        '--repo',
        req.ownerRepo,
      );
      approved = true;
    } catch (err) {
      // Not a failed review — inline + summary are posted; only the
      // native approval is missing. Report it and let the user re-run
      // the one missing command.
      // インラインと要約は投稿済みで、標準の承認だけが不足している。
      // レビュー失敗とせず、その旨を伝えて、ユーザーが不足した一つのコマンドだけを再実行できるようにする。
      approveError = a1Cause(err);
    }
  }

  return {
    inlineCommentIds: postedIds.filter(
      (n): n is number => typeof n === 'number',
    ),
    postedInline: postedIds.length,
    summaryCommentId,
    summaryPosted,
    approved,
    approveError,
    // The drift gate above is check-then-post; the batch is N+1 sequential
    // execs (minutes for a long review), so a head that moves DURING it
    // slips the gate — re-read once and disclose; the success report must
    // not claim the pins held, and a read failure must not fail the post.
    // 上の先端確認を済ませてから、N+1 回のコマンドを順に実行する。
    // 長いレビューでは数分かかり、その間の先端移動は最初の確認では分からない。
    // 最後に一度読み直して結果を伝える。
    // 確認できなければ、成功報告で位置が変わらなかったと断言せず、同時に投稿自体を失敗扱いにもしない。
    headMovedDuringPost: headMovedSinceCompose(
      req.prNumber,
      req.ownerRepo,
      req.commitId,
    ),
    webUrl: view.detailUrl ?? '',
  };
}
