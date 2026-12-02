/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Review-platform abstraction: the operations the /review skill needs from a
// code-review host, with the host's API shape kept behind the boundary.
//
// Introduced with a single provider (GitHub) together with its first real
// consumers — the meta / issue-context / fetch-diff / comment-body
// subcommands, which absorb the `gh` commands that used to live in the
// skill's prompt prose. The boundary exists so a second provider (Aone Code)
// lands without the skill prose or these subcommands changing; see
// docs/design/2026-08-13-review-platform-provider-abstraction.md.
// コードレビューホストから /review スキルが必要とする操作を定義し、ホスト固有の API 形式を実装側に収める。
// 最初は GitHub 用プロバイダーと実際に使う meta、issue-context、fetch-diff、comment-body の各サブコマンドを同時に導入した。
// 以前スキルのプロンプトに文章で書いていた `gh` コマンドはこれらが引き受ける。
// 二つ目のプロバイダーである Aone Code を追加するときも、スキルの説明やサブコマンドを変えずに済む。
// docs/design/2026-08-13-review-platform-provider-abstraction.md 参照。
//
// 【補足】このファイルの役割: レビュー対象プラットフォーム（GitHub / Aone）を抽象化する型定義だけを集めたファイル。
// 実行時のコードは COMMENT_KINDS 定数のみで、他は TypeScript のコンパイル時にだけ存在する型（JS 出力からは消える）。
// - 実装: github.ts（githubReader）と aone.ts（aoneReader）。選択は registry.ts の getPlatformReader()。
// - 利用側: fetch-pr.ts / pr-context.ts / issue-context.ts / comment-body.ts など commands/review/ 配下のサブコマンド。
// 利用側は `import type` で型だけを読み込むことが多い（実行時の依存を作らない ESM/TS の書き方）。

/** A code-review platform. */
// コードレビュー用プラットフォーム。
// 【補足】文字列リテラル型のユニオン。Java の enum に近いが、実体はただの文字列で、この 2 値以外は代入できない。
export type PlatformKind = 'github' | 'aone';

/** Repository coordinates on a host. `host` is lowercased, port allowed. */
// ホスト上のリポジトリを特定する情報。
// `host` は小文字に統一し、ポートも指定できる。
export interface RepoIdentity {
  host: string;
  owner: string;
  repo: string;
  /**
   * The FULL path (`group/subgroup/project`) — the owner/repo collapse to
   * the last two segments is non-injective on nested-group platforms, so
   * identity gates compare full paths when both sides carry one.
   */
  // `group/subgroup/project` のような完全なパス。
  // 入れ子グループのあるプラットフォームでは末尾二要素の owner/repo だけでは複数のリポジトリを区別できない。
  // 両方が完全なパスを持つときは、同一性の確認でパス全体を比較する。
  groupPath: string;
}

/** A pull request's live identity facts. */
// 現時点でのプルリクエストの識別情報。
export interface PrMeta {
  number: number;
  headSha: string;
  webUrl: string;
}

/** A closing-issue reference: discovery metadata, not the issue itself. */
// クローズ対象 Issue の参照。
// Issue を探すためのメタデータで、Issue 本体ではない。
export interface ClosingIssueRef {
  number: number;
  /** The issue's own repo — a PR can close an issue in another repository. */
  // Issue 自身が属するリポジトリ。
  // PR が別のリポジトリの Issue をクローズすることがある。
  ownerRepo: string;
}

// 【補足】Issue に付いたコメント 1 件。LinkedIssue.comments の要素で、github.ts / aone.ts の getIssue() が
// プラットフォーム固有の形式（GitHub の author.login、Aone の author.name など）からこの形に変換する。
export interface IssueComment {
  author: string;
  body: string;
  createdAt: string;
}

/** A fetched issue: the evidence Agent 0 judges the fix against. */
// 取得済みの Issue。
// Agent 0 が修正の妥当性を判断する際の根拠。
export interface LinkedIssue {
  number: number;
  ownerRepo: string;
  title: string;
  body: string;
  comments: IssueComment[];
}

/** Which comment collection an id belongs to (shapes differ per platform). */
// コメント ID が属するコレクション。
// 返される形式はプラットフォームによって異なる。
// 【補足】`as const` で配列を読み取り専用のタプル型 readonly ['review','inline','issue'] にし、
// `(typeof COMMENT_KINDS)[number]` で要素型のユニオン 'review' | 'inline' | 'issue' を取り出す。
// 実行時の値（CLI 引数の検証などに使う配列）と型を 1 か所で定義できる定石。comment-body.ts が両方を import している。
export const COMMENT_KINDS = ['review', 'inline', 'issue'] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number];

/**
 * One comment on a review target, normalized across platforms. `path`
 * present marks an inline (diff-anchored) comment; its absence marks a
 * thread-level comment on the target itself (GitHub issue comment / Aone
 * global note). `parentId` links replies into threads (GitHub
 * `in_reply_to_id` / Aone `parentNoteId`).
 */
// レビュー対象に付いた一件のコメントをプラットフォーム間で統一した形式。
// `path` があれば差分に紐付くインラインコメント、なければ対象自体のスレッドコメント（GitHub の Issue コメントまたは Aone の global note）。
// `parentId` は返信をスレッドに紐付ける（GitHub は `in_reply_to_id`、Aone は `parentNoteId`）。
export interface ReviewContextComment {
  id: number;
  /** The author's login/account; '' when the platform gives none. */
  // 投稿者のログイン名またはアカウント。
  // プラットフォームが返さなければ空文字列。
  author: string;
  body: string;
  /** ISO timestamp; '' when the platform gives none. */
  // ISO 形式のタイムスタンプ。
  // プラットフォームが返さなければ空文字列。
  createdAt: string;
  path?: string;
  line?: number;
  parentId?: number;
}

/**
 * One review-level verdict (GitHub's review object). Platforms without the
 * concept (Aone) report none — approvals there surface only through the
 * merge-status checks.
 */
// レビュー単位の判定（GitHub の review オブジェクト）。
// Aone のように対応する概念がない場合、この一覧は空となり、承認の有無はマージ状態のチェックにのみ現れる。
export interface ReviewContextVerdict {
  id: number;
  author: string;
  body: string;
  /** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING | … */
  // 判定の状態（承認、変更要求、コメントのみ、却下、保留中 など）。
  // 【補足】Aone では verdicts は常に空で、台帳マーカーを運ぶスレッドコメント（ledgerCarriers）を
  // この形に変換するときに state を 'COMMENTED' に固定する（aone.ts の getReviewContext()）。
  state: string;
  submittedAt: string;
  /** The head commit the verdict was submitted against, when the platform
   *  records one (GitHub `commit_id`). */
  // プラットフォームが記録していれば、判定の対象となった先端コミット（GitHub の `commit_id`）。
  commitId?: string;
}

/**
 * Everything `pr-context` reads about a review target, normalized: metadata,
 * the comment channels, the platform's verdicts, and the bodies that carry
 * this pipeline's machine-ledger markers (GitHub: the verdict bodies; Aone:
 * the thread-level comments, where the posted summaries land).
 */
// `pr-context` がレビュー対象について読む情報を正規化したもの。
// メタデータ、各種コメント、プラットフォームの判定、この処理の機械可読な台帳マーカーを含む本文を扱う。
// マーカーは GitHub では判定の本文、Aone では要約が投稿されるスレッドレベルのコメントに入る。
export interface ReviewContext {
  title: string;
  body: string;
  authorLogin: string;
  state: string;
  baseRefName: string;
  /** Branch name on GitHub. Aone: `sourceBranch` — a bare SHA under
   *  AGit-Flow, rendered as `base ← <sha>`. */
  // GitHub ではブランチ名。
  // Aone では `sourceBranch` で、AGit-Flow ではブランチ名を伴わない SHA を `base ← <sha>` と表示する。
  headRefName: string;
  headRefOid: string;
  /** Absent where the platform reports no diff stats (Aone). */
  // 差分の統計を返さないプラットフォーム（Aone）では省略される。
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  comments: ReviewContextComment[];
  verdicts: ReviewContextVerdict[];
  ledgerCarriers: ReviewContextVerdict[];
}

/**
 * The metadata fetch-pr records when it pulls a PR's head into the review
 * worktree. GitHub reports diff stats; Aone does not, so those are optional
 * and computed locally from the fetched diff when absent.
 */
// fetch-pr が PR の先端をレビュー用作業ツリーに取り込んだときに記録するメタデータ。
// GitHub は差分の統計を返し、Aone は返さないので、これらを任意項目とし、なければ取得済みの差分からローカルで計算する。
export interface FetchMeta {
  /** The head SHA. */
  // 先端コミットの SHA。
  headRefOid: string;
  /**
   * The head's branch name, when the platform has one (GitHub). AGit-Flow
   * platforms have none (the head is a bare SHA), so this is optional.
   */
  // 先端ブランチの名前（GitHub など、プラットフォームにその概念がある場合）。
  // AGit-Flow の先端はブランチ名のない SHA なので任意項目。
  headRefName?: string;
  /** The base branch/ref to merge-base against (baseRefName / targetBranch). */
  // マージベースを求める比較先のベースブランチまたは参照（baseRefName / targetBranch）。
  baseRefName: string;
  /** True when the head lives in a different repository than the base. */
  // 先端のリポジトリがベースのリポジトリと異なる場合は true。
  isCrossRepository: boolean;
  /** Author association with the base repository (GitHub: OWNER, MEMBER, COLLABORATOR, NONE, ...). */
  // 作成者とベースリポジトリの関係（GitHub では OWNER、MEMBER、COLLABORATOR、NONE など）。
  authorAssociation?: string;
  /** The description, fetched to detect the author's language. */
  // 作成者の言語を判定するために取得する説明文。
  body?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

/**
 * The read side of a review platform. Write operations (submit, audit) join
 * with the first provider that has them — keeping this interface to what is
 * consumed today is what keeps it honest.
 */
// レビュープラットフォームの読み取り側。
// 投稿や監査などの書き込み操作は、初めて必要になるプロバイダーと一緒に追加する。
// インターフェースには現在実際に使う操作だけを含める。
// 【補足】Java のインターフェースと同様の役割だが、TypeScript は構造的型付けなので、implements を書かなくても
// 同じ形のオブジェクト（githubReader / aoneReader のオブジェクトリテラル）がそのまま適合する。
// 戻り値 void の ensureAuthenticated() に、文字列を返す aone-client.ts の ensureAoneAuthenticated を割り当てられるのも
// TypeScript の互換規則（void を返す関数型には任意の戻り値の関数を代入できる）による。
export interface ReviewPlatformReader {
  readonly kind: PlatformKind;

  /** Fail fast with an actionable message when the transport has no auth. */
  // 通信経路が未認証の場合、対処方法が分かるメッセージを返して早期に終了する。
  ensureAuthenticated(): void;

  /**
   * The repository the current directory resolves to — the derivation that
   * used to be a prose `gh repo view` in the skill (a fork clone resolves to
   * its upstream, where the PR lives).
   */
  // 現在のディレクトリに対応するリポジトリ。
  // 以前はスキルの説明で `gh repo view` を使って導出していた。
  // フォークのクローンの場合は、PR があるフォーク元に解決する。
  resolveRepo(): RepoIdentity;

  /** Live PR facts: head SHA (drift checks) and the canonical web URL. */
  // 現在の PR の情報。
  // 先端の移動確認に使う SHA と正規の Web URL。
  getPrMeta(prNumber: number, ownerRepo: string): PrMeta;

  /**
   * Strong closing-issue metadata for a PR. A discovery hint, not proof the
   * author linked the right issue — relevance judgment stays in Agent 0.
   */
  // PR が閉じる Issue を特定するための明示的な参照情報。
  // 作者が正しい Issue を紐付けた証明ではなく、発見の手掛かりであり、関連性は引き続き Agent 0 が判断する。
  getClosingIssues(prNumber: number, ownerRepo: string): ClosingIssueRef[];

  /** One issue with its body and full comment thread. */
  // 本文とスレッド内の全コメントを含む一件の Issue。
  getIssue(issueNumber: number, ownerRepo: string): LinkedIssue;

  /** The PR's full unified diff. */
  // PR の完全な unified diff。
  fetchDiff(prNumber: number, ownerRepo: string): string;

  /**
   * One comment's body — the fetch a pr-context truncation note names.
   * `review` bodies are addressed per-PR and need `prNumber`.
   */
  // 一件のコメントの本文。
  // pr-context の省略表示が案内する取得先。
  // `review` の本文は PR ごとに特定するので `prNumber` が必要。
  getCommentBody(
    kind: CommentKind,
    id: number,
    ownerRepo: string,
    prNumber?: number,
  ): string;

  /**
   * The git refspec SOURCE whose head is the PR head (fetch-pr fetches it
   * into the review branch). GitHub: `pull/<n>/head`; Aone:
   * `refs/merge-requests/<global-id>/head`.
   */
  // 先端が PR の先端となる Git refspec の取得元。
  // fetch-pr はこれをレビュー用ブランチに取り込む。
  // GitHub では `pull/<n>/head`、Aone では `refs/merge-requests/<global-id>/head`。
  fetchHeadRefSpec(prNumber: number): string;

  /** The metadata fetch-pr records when it pulls the PR head. */
  // fetch-pr が PR の先端を取り込む際に記録するメタデータ。
  getFetchMeta(prNumber: number, ownerRepo: string): FetchMeta;

  /**
   * The normalized context `pr-context` renders: metadata, comments,
   * verdicts, and the ledger carriers. The identity fail-closed policy
   * stays in pr-context; this is a pure read.
   */
  // `pr-context` が表示する正規化済みの情報。
  // メタデータ、コメント、判定、および台帳マーカーを持つ本文。
  // 同一性を確認できなければ拒否する判断は pr-context 側で行い、ここでは読み取りだけを行う。
  getReviewContext(prNumber: number, ownerRepo: string): ReviewContext;

  /**
   * The authenticated account ('' on the empty-output shape; throws on a
   * lookup failure). pr-context calls it only when comments exist, and
   * applies its own fail-closed semantics to the answer.
   */
  // 認証済みのアカウント。
  // 出力が空の場合は空文字列、照会に失敗した場合は例外。
  // pr-context はコメントがある場合だけ呼び出し、結果を確認できなければ自分の規則で処理を拒否する。
  getCurrentUser(): string;

  /**
   * The canonical web URL of the PR/MR. GitHub COMPOSES it — the URL
   * grammar is deterministic, no API call; `submit` fills a receipt that
   * carries no `html_url` through it. Aone is reader-backed — the
   * platform's own `detailUrl`, never ASSEMBLED: the owner/repo collapse
   * to the last two segments is non-injective on nested-group platforms
   * and an assembled link could name a different repo. Aone's `submit`
   * does not re-query through it: the pre-write drift-gate read already
   * carries the same stable field, so a second fetch cannot add a link —
   * when that receipt comes up empty, the skill relays the target's
   * coordinates. `''` when the platform cannot serve one — and for
   * GitHub when the routing host is not knowable, since a composed link
   * there could name a host the write did not take.
   */
  // PR または MR の正規の Web URL。
  // GitHub は URL 形式が決まっているため API を呼ばずに組み立てる。
  // `submit` は受領記録に `html_url` がなければこの方法で補う。
  // Aone はプラットフォームが返す `detailUrl` を使い、組み立てない。
  // 入れ子のグループでは末尾二要素の owner/repo だけでリポジトリが一意に決まらず、別のリポジトリを指す恐れがある。
  // Aone の `submit` は書き込み前の先端確認ですでに同じ安定したフィールドを読んでいるため、再照会しない。
  // そこに URL がなければスキルが対象を特定する情報を伝える。
  // プラットフォームが URL を返せない場合や、GitHub で実際のルーティング先ホストが分からない場合は、投稿先と異なるリンクを示さないよう空文字列を返す。
  composeUrl(prNumber: number, ownerRepo: string): string;
}
