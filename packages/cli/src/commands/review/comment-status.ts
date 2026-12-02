/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review comment-status`: one deterministic pass over a PR's existing
// inline comments, emitting a per-thread status index — anchor validity at the
// live head, whether the anchored file changed in the reviewed worktree since
// the comment was filed (and which commits touched it), reply participation,
// and the blocker signal.
//
// This exists because the questions it answers used to be re-derived by the
// orchestrating model one `gh api` call at a time. Measured on a real
// heavily-discussed PR (#7632, 72 inline comments), a single review run made
// 20+ individual `gh api repos/…/pulls/comments/<id>` fetches — each a whole
// model turn — asking only "is this comment outdated?", "did the code move
// since?", "did anyone answer it?". Those are facts, not judgments; a
// subcommand answers all of them in one call. Bodies are NOT here: they stay
// in the pr-context file, which renders them under its untrusted-data
// preamble with per-comment fetch refs for anything it truncated.
// qwen review comment-status は PR の既存の行内コメントを一度の処理で調べ、スレッドごとに状態をまとめる。
// 現在の先端でも行位置が有効か、投稿時からレビューワークツリーの対象ファイルが変わったか、どのコミットが変更したか、誰が返信したか、作業を妨げる問題が指摘されているかを記録する。
// 以前は取りまとめ役のモデルが gh api を何度も呼んで調べていた。
// 行内コメントが 72 件あった PR #7632 では、コメントの期限切れ、コードの変更、返信の有無を確かめるだけで、個別のコメント取得を 20 回以上、毎回モデルの 1 ターンを使って行った。
// これらは判断を要しない事実なので、サブコマンドの 1 回の呼び出しで取得する。
// 本文はこの索引には含めず、信頼できないデータであることを明記した pr-context ファイルに置く。
// そこで省略した部分には、コメント単位の取得先も載せる。

// 【補足】このファイルの役割: `/review` スキル（packages/core/src/skills/bundled/review/SKILL.md）が
// 再レビュー時に既存の行内コメントの状態を一括で調べるサブコマンド `qwen review comment-status` の実装。
// packages/cli/src/commands/review.ts で yargs サブコマンドとして登録される。
// 全体の流れ: handler → (GitHub なら runCommentStatus / Aone なら runCommentStatusAone)
//   → プラットフォームからコメント一覧と PR 先端 SHA を取得 → writeCommentStatusReport()
//   → buildThreadStatuses()（純粋関数）でスレッド単位に分類 → JSON を `--out` に書き出す。
// 失敗時は writeDegradedCommentStatusReport() で同じ形の空レポートを書き、終了コード 0 で続行する。
// ブロッカー判定やスレッドのルート探索は pr-context.ts の関数を共用し、両者の判定を一致させている。
// 設計の背景は packages/core/src/skills/bundled/review/DESIGN.md の
// 「Why comment-status is a subcommand」節にある。

import type { CommandModule } from 'yargs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD } from '@qwen-code/qwen-code-core';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  currentUser,
  ensureAuthenticated,
  gh,
  ghApiAll,
  setGhHost,
} from './lib/gh.js';
import { gitOpt } from './lib/git.js';
import { worktreePath } from './lib/paths.js';
import { untrustedGitfile } from './lib/worktree.js';
import {
  anyCommentCarriesCriticalMarker,
  isBlockerBody,
  findRootId,
} from './pr-context.js';
import { detectPlatformKind } from './lib/platform/registry.js';
import { ensureAoneAuthenticated } from './lib/platform/aone-client.js';
import {
  aoneAccountName,
  aoneWhoami,
  getMrAuthorAndHead,
  listMrComments,
  type AoneMrComment,
} from './lib/platform/aone.js';

/** Inline review comment, as listed by `GET /pulls/{n}/comments`. */
// GET /pulls/{n}/comments が返す行内レビューコメント。
export interface RawStatusComment {
  id: number;
  user?: { login: string } | null;
  body?: string;
  path?: string;
  /** Line in the PR's LATEST diff; null when GitHub cannot map the comment
   * to it (the anchor is outdated). File-level comments are always null. */
  // PR の最新差分における行番号。
  // GitHub が現在の差分に対応付けられない場合（以前の位置が無効になった場合）は null。
  // ファイル全体へのコメントでは常に null。
  line?: number | null;
  original_line?: number | null;
  /** SHA GitHub currently anchors the comment to. */
  // GitHub が現在このコメントの基準にしているコミットの SHA。
  commit_id?: string;
  /** SHA the comment was filed against. */
  // コメント投稿時点の基準コミットの SHA。
  original_commit_id?: string;
  in_reply_to_id?: number | null;
  created_at?: string;
  /** 'line' for ordinary comments, 'file' for file-level ones. */
  // 通常の行コメントは line、ファイル全体へのコメントは file。
  subject_type?: string;
}

/**
 * Answers "did `path` change between `sinceSha` and the worktree HEAD, and
 * which commits touched it?" — injected so the classification core stays
 * pure. `'unknown'` when the question cannot be answered (no worktree, the
 * comment's commit absent from the object store, path outside the repo).
 *
 * Force-push caveat: the worktree shares the main clone's object database,
 * so a force-pushed-away commit is often still PRESENT — the range then
 * spans the whole re-pushed branch rather than the intended window. That
 * errs fail-safe (it can over-report `changed: true`, never hide a change),
 * so it is accepted rather than special-cased.
 */
// sinceSha からワークツリーの HEAD までに path が変わったか、どのコミットが触れたかを返す。
// 分類の本体を純粋関数に保つため外部から渡す。
// ワークツリーがない、コミットがオブジェクトストアにない、パスがリポジトリ外など、答えられない場合は unknown。
// 強制プッシュの前のコミットがメインクローンと共有するオブジェクトデータベースに残っている場合、想定期間でなくプッシュし直したブランチ全体が対象になることがある。
// 変更の見落としはなく、changed: true を余分に出す方向なので、個別の例外扱いをしない方針である。
export type CodeChangeProbe = (
  path: string,
  sinceSha: string | undefined,
) => {
  changed: boolean | 'unknown';
  touchedBy: string[];
  touchedByTotal: number;
};

export interface ThreadStatus {
  rootId: number;
  path: string;
  author: string;
  createdAt: string;
  /** The root body asserts a blocking defect (same semantic test pr-context
   * uses to build its "Blockers to re-check" section). */
  // ルートコメントの本文が作業を妨げる不具合を指摘しているか。
  // pr-context が「Blockers to re-check」節を作るときと同じ意味判定を使う。
  isBlocker: boolean;
  anchor: {
    /** Current-diff line at the LIVE head; null = not mappable. */
    // 現在の PR 先端の差分における行番号。
    // null は位置を対応付けられないことを示す。
    line: number | null;
    originalLine: number | null;
    /** line === null on a line-scoped comment: the anchor no longer maps to
     * the latest diff. File-level comments are never outdated. */
    // 行単位コメントで line が null なら、位置を最新差分に対応付けられなくなったことを示す。
    // ファイル全体へのコメントは期限切れにしない。
    outdated: boolean;
    isFileLevel: boolean;
    /** SHA the comment was filed against (falls back to the current anchor
     * SHA when the API omits original_commit_id). */
    // コメントの投稿時点の SHA。
    // API が original_commit_id を返さなければ、現在の位置の SHA に戻る。
    commitId: string;
  };
  code: {
    /** Did the anchored file change between the comment's commit and the
     * WORKTREE head (the code this review is ruling on)? */
    // コメントのコミットと、このレビューが判断対象とするワークツリーの先端の間に、対象ファイルが変更されたか。
    changedSinceComment: boolean | 'unknown';
    /** Short SHAs of commits in that range touching the file, newest first,
     * capped — the candidate "fixed by" commits for the re-check. */
    // その範囲でファイルに触れたコミットの短い SHA を新しい順に件数上限まで載せる。
    // 指摘の再確認時に「どのコミットで直ったか」を調べる候補となる。
    touchedBy: string[];
    /** Real count before the cap — when it exceeds `touchedBy.length`, the
     * list was cut and a fix commit may be among the ones not shown. */
    // 上限を適用する前の実件数。
    // touchedBy.length を超えていれば一覧は省略されており、表示されないコミットの中に修正がある可能性がある。
    touchedByTotal: number;
    /** True when the worktree HEAD no longer matches the live PR head: the
     * code facts above describe a superseded checkout. Denormalized onto
     * every thread so a `jq` filter over `threads[]` cannot skip the
     * top-level drift flag by construction. */
    // ワークツリーの HEAD が現在の PR 先端と一致しなくなり、上のコード情報が古いチェックアウトのものなら true。
    // threads[] を jq で抽出した場合でも最上位のずれフラグを見落とさないよう、各スレッドにも持たせる。
    staleWorktree: boolean;
  };
  replies: Array<{ id: number; author: string; createdAt: string }>;
  /** The PR author replied somewhere in this thread — the strongest cheap
   * signal that the concern has been seen (NOT that it is fixed). */
  // PR の著者がこのスレッドのどこかで返信したか。
  // 低コストで得られる中では指摘が認識されたことを示す最も強い手掛かりだが、修正済みという意味ではない。
  authorReplied: boolean;
  participants: string[];
}

const TOUCHED_BY_CAP = 10;

/**
 * Pure classification core: group the flat comment list into threads and
 * compute each thread's status. Replies whose root was deleted (the id no
 * longer appears in the list) are dropped, matching pr-context's rendering
 * of the same data.
 */
// 純粋な分類処理。
// 平坦なコメント一覧をスレッドにまとめ、各スレッドの状態を求める。
// ルートが削除され、その ID が一覧にない返信は、同じデータを描画する pr-context と同じく除外する。
// 【補足】処理手順:
//   1) id → コメントの Map を作り、返信（in_reply_to_id を持つもの）を findRootId() でルートごとに束ねる
//      （返信の返信もルートまで辿る。ルートが削除済みなら一覧にない ID に束ねられ、その ID はステップ 2 で
//      ルートとして列挙されないので結果から落ちる。`rootId === c.id` は循環参照の防御）。
//   2) ルートコメント（in_reply_to_id がないもの）ごとに ThreadStatus を組み立てる。
//      コード変更の有無は注入された probe（本番は makeGitProbe）に問い合わせる。
//   3) path → 元の行番号 → rootId の順で並べ替え、出力を決定的（毎回同じ順序）にする。
// 引数 me はレビュー実行アカウント名で、空文字列なら「不明」として扱う（デフォルト引数 `= ''`）。
export function buildThreadStatuses(
  comments: RawStatusComment[],
  prAuthor: string,
  probe: CodeChangeProbe,
  me: string = '',
): ThreadStatus[] {
  const byId = new Map<number, RawStatusComment>();
  for (const c of comments) byId.set(c.id, c);

  const repliesByRoot = new Map<number, RawStatusComment[]>();
  for (const c of comments) {
    if (c.in_reply_to_id === undefined || c.in_reply_to_id === null) continue;
    const rootId = findRootId(c.in_reply_to_id, byId);
    if (rootId === c.id) continue;
    if (!repliesByRoot.has(rootId)) repliesByRoot.set(rootId, []);
    repliesByRoot.get(rootId)!.push(c);
  }
  for (const replies of repliesByRoot.values()) {
    replies.sort((a, b) => a.id - b.id);
  }

  const authorLc = prAuthor.toLowerCase();
  const meLc = me.toLowerCase();
  const threads: ThreadStatus[] = [];
  for (const root of comments) {
    if (root.in_reply_to_id !== undefined && root.in_reply_to_id !== null) {
      continue;
    }
    const replies = repliesByRoot.get(root.id) ?? [];
    const isFileLevel = root.subject_type === 'file';
    const anchorSha = root.original_commit_id || root.commit_id || '';
    const probed = probe(root.path ?? '', anchorSha || undefined);
    const participants = [
      ...new Set([root, ...replies].map((c) => c.user?.login ?? 'unknown')),
    ];
    // The pipeline's own review summary posts as a pathless global comment:
    // Aone's flat comment list carries it into this index, while a GitHub
    // review body is not an inline comment, so only the Aone path can hand
    // one in. Compose renders its body-listed Criticals with the literal
    // **[Critical]** prefix, which carriesBlockerSignal's ungated channel
    // promotes — but a pathless thread never goes outdated and gives Step 6
    // no location to re-read, so the re-check can never rule it fixed: a
    // permanent, self-made blocker every round. Drop pathless own-account
    // roots from blocker promotion. Path-bearing own findings stay
    // re-checkable and keep theirs, and another account's pathless blocker
    // keeps its promotion through the ungated channel.
    // 処理自身が投稿したレビュー要約は、Aone の平坦なコメント一覧にはパスのない全体コメントとして入る。
    // GitHub のレビュー本文は行内コメントではないので、このケースが現れるのは Aone だけ。
    // compose は本文に列挙する Critical に文字どおりの **[Critical]** 接頭辞を付け、carriesBlockerSignal の
    // ゲートなしの経路がそれをブロッカーに昇格させる。しかしパスのないスレッドは期限切れにならず、ステップ 6 が
    // 読み直す位置もないので、再確認で「修正済み」と判定されることがない。つまり毎ラウンド残る自作の永続的な
    // ブロッカーになる。そこで、レビュー実行アカウント自身が書いたパスなしのルートコメントは昇格の対象外とする。
    // 同じアカウントでもパス付きの指摘は再確認できるので残し、他のアカウントのパスなしのブロッカーも通常どおり扱う。
    const ownPathlessRoot =
      meLc !== '' &&
      (root.path ?? '') === '' &&
      (root.user?.login ?? '').toLowerCase() === meLc;
    threads.push({
      rootId: root.id,
      path: root.path ?? '',
      author: root.user?.login ?? 'unknown',
      createdAt: root.created_at ?? '',
      isBlocker: ownPathlessRoot
        ? false
        : isBlockerBody(root.body, root.user?.login, me),
      anchor: {
        line: root.line ?? null,
        originalLine: root.original_line ?? null,
        outdated:
          !isFileLevel && (root.line === null || root.line === undefined),
        isFileLevel,
        commitId: anchorSha,
      },
      code: {
        changedSinceComment: probed.changed,
        touchedBy: probed.touchedBy,
        touchedByTotal: probed.touchedByTotal,
        staleWorktree: false,
      },
      replies: replies.map((r) => ({
        id: r.id,
        author: r.user?.login ?? 'unknown',
        createdAt: r.created_at ?? '',
      })),
      // Guard the empty-author case: a deleted PR-author account and a
      // deleted reply account would otherwise match as '' === ''.
      // 著者が空の場合を除外する。
      // 削除された PR 著者と削除された返信者が、空文字列どうしで一致するのを防ぐ。
      authorReplied:
        authorLc !== '' &&
        replies.some((r) => (r.user?.login ?? '').toLowerCase() === authorLc),
      participants,
    });
  }

  threads.sort((a, b) => {
    const p = a.path.localeCompare(b.path);
    if (p !== 0) return p;
    const l = (a.anchor.originalLine ?? 0) - (b.anchor.originalLine ?? 0);
    if (l !== 0) return l;
    return a.rootId - b.rootId;
  });
  return threads;
}

// 【補足】レポートの summary 欄。各フィールドは該当するスレッド数（件数のみ）で、
// 完了時に標準出力へ出す 1 行要約にも使われる。
export interface ThreadSummary {
  threads: number;
  outdated: number;
  blockers: number;
  changedSinceComment: number;
  changeUnknown: number;
  withReplies: number;
  authorReplied: number;
}

export function summarizeThreads(threads: ThreadStatus[]): ThreadSummary {
  return {
    threads: threads.length,
    outdated: threads.filter((t) => t.anchor.outdated).length,
    blockers: threads.filter((t) => t.isBlocker).length,
    changedSinceComment: threads.filter(
      (t) => t.code.changedSinceComment === true,
    ).length,
    changeUnknown: threads.filter(
      (t) => t.code.changedSinceComment === 'unknown',
    ).length,
    withReplies: threads.filter((t) => t.replies.length > 0).length,
    authorReplied: threads.filter((t) => t.authorReplied).length,
  };
}

/**
 * Git-backed probe. Every call is scoped to `worktree` with `git -C`, NOT to
 * the process CWD: the command runs from the trusted main checkout (so its
 * `--out` cannot be redirected through a symlink an untrusted PR planted in
 * its own tree), while the code facts must come from the PR's checked-out
 * worktree. Memoized per (path, sinceSha): several threads routinely anchor
 * to the same file at the same commit.
 */
// Git で調べる実装。
// コマンド自体は出力先を信頼できるメインのチェックアウトから使う一方、コードの事実はレビュー対象のワークツリーから取得する。
// そのためどの呼び出しでもプロセスの現在地に頼らず git -C で worktree を指定する。
// 複数のスレッドが同一コミットの同じファイルを指すことが多いため、(path, sinceSha) ごとに結果をキャッシュする。
export function makeGitProbe(
  worktree: string,
  // The trust verdict, asked ONCE by the report and handed down so the probe
  // and the report can never disagree: evaluated separately, the two calls
  // straddle a rewrite (or merely a timeout on one side) and the report
  // certifies a trust state its own `threads[]` payload contradicts — a
  // `worktreeUntrusted` string beside measured code facts, or a clean verdict
  // beside all-`unknown` ones. Defaulted rather than required so standalone
  // callers (the integration suite, the canary) keep self-gating.
  // レポートで一度だけ確かめた信頼判定を受け取り、調査側とレポート側の見解を一致させる。
  // 別々に判定すると間に状態が変わったり片方だけ時間切れになったりして、worktreeUntrusted があるのに各スレッドのコード情報が測定済み、あるいは正常判定なのに全件 unknown といった矛盾が生じる。
  // 統合テストやカナリア（canary）などで単独使用するときは自分で検査できるよう、必須引数にはしない。
  untrusted: string | null = untrustedGitfile(worktree),
): CodeChangeProbe {
  // The pointer this probe reads THROUGH is inside the directory the review
  // sandbox hands the reviewed code read-write, so `-C <review worktree>` is
  // not by itself a scoping guarantee: a `.git` rewritten to a planted admin
  // entry makes every answer below the plant's own. That is not a hypothetical
  // degradation — `changedSinceComment: false` from a planted repository is
  // this command certifying that the code behind a blocker thread did not
  // move, which is exactly the fact a reviewer acts on. Gated at the one place
  // that owns all three spawns rather than at each of them.
  //
  // The existing `!inRepo` degradation carries it: every thread's code facts
  // become `unknown`, which the report already distinguishes from "unchanged".
  //
  // 日本語
  // この調査が経由して読む参照（ワークツリーの `.git` ファイル）は、レビュー用サンドボックスが
  // レビュー対象コードに読み書き可能として渡すディレクトリの中にある。したがって
  // `-C <レビューワークツリー>` だけではスコープの保証にならない。`.git` が仕込まれた管理エントリを
  // 指すよう書き換えられると、以下の答えはすべて仕込まれた側のリポジトリのものになる。
  // これは仮定上の品質低下ではない。仕込まれたリポジトリから `changedSinceComment: false` が返れば、
  // ブロッカースレッドの対象コードが動いていないとこのコマンドが保証することになり、それはまさに
  // レビュアーが判断の根拠にする事実である。そこで 3 つの git 起動すべてを持つこの 1 か所で検査する。
  //
  // 既存の `!inRepo` による機能低下でこれを扱う。全スレッドのコード情報は `unknown` になり、
  // レポートはそれを「変更なし」と区別して扱える。
  const inRepo =
    untrusted === null &&
    gitOpt('-C', worktree, 'rev-parse', '--is-inside-work-tree') === 'true';
  const memo = new Map<string, ReturnType<CodeChangeProbe>>();
  // Ancestry depends on the SHA alone (HEAD is fixed for the run); memoizing
  // it apart from the (path, sha) results roughly halves the git spawns on a
  // thread-heavy PR where many threads share one anchor commit.
  // HEAD は今回の実行中固定なので、祖先関係は SHA だけで決まる。
  // (path, sha) の結果とは別にキャッシュすると、同じ起点のコミットを持つスレッドが多い PR では Git プロセスの起動をおよそ半分にできる。
  const isAncestor = new Map<string, boolean>();
  // 【補足】ここで返すのはクロージャ（関数オブジェクト）。inRepo・memo・isAncestor を捕捉しており、
  // Java でいえば状態を持つ匿名クラスのインスタンスに相当する。
  // 戻り値の型 ReturnType<CodeChangeProbe> は「CodeChangeProbe 型の関数が返す型」を取り出すユーティリティ型。
  return (path, sinceSha) => {
    if (!inRepo || !sinceSha || !path) {
      return { changed: 'unknown', touchedBy: [], touchedByTotal: 0 };
    }
    const key = `${sinceSha}\0${path}`;
    const hit = memo.get(key);
    if (hit) return hit;
    let result: ReturnType<CodeChangeProbe>;
    // `sinceSha..HEAD` is only meaningful when sinceSha is an ANCESTOR of the
    // worktree HEAD. After a force-push the comment's commit can survive in
    // the shared object database without being on the current history: the
    // range is then empty even though the trees differ, which would report a
    // changed file as `changed: false` — the one direction this index must
    // never fail in. `merge-base --is-ancestor` is exit 0 for an ancestor,
    // non-zero for a non-ancestor OR a missing commit (both → `null` here),
    // so this one call replaces the old existence check and closes that hole.
    // sinceSha..HEAD が意図した意味を持つのは、sinceSha がワークツリー HEAD の祖先にあたる場合だけ。
    // 強制プッシュ後もコメントのコミットが共有オブジェクトデータベースに残ることがある。
    // 履歴がつながらなければツリーが異なっても範囲が空になり、変更ファイルを変更なしと誤判定してしまう。
    // merge-base --is-ancestor は祖先なら終了値 0、祖先でない場合とコミットが見つからない場合は非 0（ここではいずれも null）なので、従来の存在検査をこの 1 回の呼び出しに置き換える。
    let ancestor = isAncestor.get(sinceSha);
    if (ancestor === undefined) {
      ancestor =
        gitOpt(
          '-C',
          worktree,
          'merge-base',
          '--is-ancestor',
          sinceSha,
          'HEAD',
        ) !== null;
      isAncestor.set(sinceSha, ancestor);
    }
    if (!ancestor) {
      result = { changed: 'unknown', touchedBy: [], touchedByTotal: 0 };
    } else {
      // `:(top,literal)` anchors the pathspec at the repo root (so a subdir
      // CWD cannot silently mis-scope it) AND takes `path` literally — a
      // GitHub-supplied path is untrusted, and a value like `:(exclude)a.ts`
      // or `:(glob)**` would otherwise be read as pathspec magic and inspect
      // unrelated files.
      // `:(top,literal)` はパス指定（pathspec）をリポジトリのルート基準に固定し（サブディレクトリの
      // 作業位置で範囲が黙ってずれないように）、さらに `path` を文字どおりに扱う。GitHub から来るパスは
      // 信頼できず、`:(exclude)a.ts` や `:(glob)**` のような値が pathspec の特殊構文として解釈されると
      // 無関係なファイルを調べてしまうため。
      const log = gitOpt(
        '-C',
        worktree,
        'log',
        '--format=%h',
        `${sinceSha}..HEAD`,
        '--',
        `:(top,literal)${path}`,
      );
      if (log === null) {
        result = { changed: 'unknown', touchedBy: [], touchedByTotal: 0 };
      } else {
        const shas = log.split('\n').filter(Boolean);
        result = {
          changed: shas.length > 0,
          touchedBy: shas.slice(0, TOUCHED_BY_CAP),
          touchedByTotal: shas.length,
        };
      }
    }
    memo.set(key, result);
    return result;
  };
}

interface CommentStatusArgs {
  pr_number: string;
  owner_repo: string;
  out: string;
  // Read by the handler via setGhHost before runCommentStatus. Declared here so
  // the full contract is visible at the type level: if a future cleanup moves
  // the setGhHost call inside runCommentStatus, dropping host becomes a type
  // error rather than a silent runtime regression.
  // ハンドラーが runCommentStatus を呼ぶ前に setGhHost に渡して読む。
  // ここに宣言することで全体の契約を型に示す。
  // 将来 setGhHost の呼び出しを runCommentStatus 内に移しても、host の渡し忘れを型エラーで検出できる。
  host?: string;
}

/** The platform facts both runners collect before the shared report tail.
 *  `resolveMe` is the identity lookup the blocker-marker gate calls (and
 *  only calls) when a comment exists — a throw and an empty answer both
 *  count as unknown there. */
// 両プラットフォームが共通のレポート仕上げ処理の前に集める情報。
// resolveMe はコメントが存在する場合にだけ、ブロッカーの印を確認する処理が呼ぶ本人確認関数である。
// 照会が例外になる場合も、空の応答も、識別情報不明として扱う。
interface StatusRunFacts {
  prAuthor: string;
  liveHeadBefore: string;
  liveHeadAfter: string;
  comments: RawStatusComment[];
  resolveMe: () => string;
}

/**
 * One `a1 repo mr comment list` entry mapped into the GitHub-shaped input
 * the pure classification core reads. The two shape differences that matter:
 * a1 comments carry NO commit anchor (code facts degrade to `unknown` — the
 * probe is never handed a SHA), and a1's explicit `outdated` flag IS
 * GitHub's `line: null` (the anchor no longer maps to the live head's
 * diff). A pathless comment is an MR-level one (summaries ride the same
 * flat list) — file-level in the report's vocabulary, so it never reads as
 * outdated. A path-bearing comment with no line that the platform does NOT
 * call outdated is file-scoped the same way: the core derives `outdated`
 * from a null line on non-file-level threads, so letting it ride `line`
 * would fabricate a rewrite the platform never reported.
 */
// a1 repo mr comment list の 1 件を、共通の分類処理が受け付ける GitHub 形式に対応付ける。
// 主な違いは、a1 のコメントにはコミット位置がなく、SHA を調査に渡さずコード情報は unknown になることと、a1 の明示的な outdated が GitHub で最新差分に位置を対応付けられない line: null に相当すること。
// パスなしは MR 全体へのコメントで、要約も同じ平坦な一覧に載る。
// レポートではファイル全体向けとして扱い、期限切れにはしない。
// パスはあっても行がなく、プラットフォームが outdated としていないものも同様。
// これを行単位とすると共通処理が null の行から期限切れを導き、報告されていない変更を作り出してしまう。
export function aoneCommentToStatusComment(c: AoneMrComment): RawStatusComment {
  const line = typeof c.line === 'number' ? c.line : null;
  return {
    id: c.id,
    user: { login: aoneAccountName(c.author) },
    body: c.note ?? c.body ?? '',
    path: c.path,
    line: c.outdated === true ? null : line,
    original_line: line,
    commit_id: undefined,
    original_commit_id: undefined,
    in_reply_to_id: c.parentNoteId ?? undefined,
    created_at:
      typeof c.createdAt === 'string'
        ? c.createdAt
        : typeof c.created_at === 'string'
          ? c.created_at
          : '',
    subject_type:
      c.path && (line !== null || c.outdated === true) ? 'line' : 'file',
  };
}

/** Shared report tail: worktree/drift facts, the identity gate, thread
 *  classification, and the write + warnings. Both platform runners feed it
 *  the same shape, so the report contract has one implementation. */
// 共通のレポート仕上げ処理。
// ワークツリーと先端のずれ、識別情報の確認、スレッドの分類、書き込みと警告を扱う。
// 両プラットフォームが同じ形式を渡し、1 つの実装で契約を保つ。
// 【補足】手順: 1) ワークツリーの信頼性と HEAD SHA を一度だけ取得 2) 先端のずれ（drift）を判定
// 3) コメントがあれば本人アカウントを解決（重大マーカーがあるのに不明なら例外 → 呼び出し元で縮退レポート）
// 4) スレッド分類と要約 5) JSON 書き出しと各種警告の標準出力。
// 標準出力の warning 行は /review を実行中のモデルが読む案内文で、文言の変更は利用側の解釈に影響しうる【推測】。
function writeCommentStatusReport(
  args: { pr_number: string; owner_repo: string; out: string },
  facts: StatusRunFacts,
): void {
  const { pr_number: prNumber, owner_repo: ownerRepo, out } = args;
  const { prAuthor, liveHeadBefore, liveHeadAfter, comments } = facts;

  const worktree = worktreePath(prNumber);
  // The gate the probe reads through, asked ONCE for the whole report and
  // handed down to it: a HEAD sha read through a rewritten pointer is the
  // planted repository's, and it feeds `worktreeStale` — the flag that
  // decides whether this report's code facts are announced as describing a
  // superseded checkout. Asked twice, the two answers can diverge between
  // calls, and the report would certify a trust state its `threads[]`
  // contradicts.
  // レポート全体で一度だけ判定して調査処理に渡す。
  // 正しいワークツリーへの参照か確かめられなければ、そこから読む HEAD およびそれを使う worktreeStale の判定も信頼できない。
  // このフラグはコード情報が過去のチェックアウトによるものかを伝える。
  // 二度別々に調べると結果が変わり、レポートと threads[] の情報が矛盾しうる。
  const worktreeUntrusted = untrustedGitfile(worktree);
  const worktreeHeadSha =
    worktreeUntrusted === null
      ? gitOpt('-C', worktree, 'rev-parse', 'HEAD')
      : null;
  // A null HEAD means the worktree is absent (comment-status run before
  // fetch-pr, or after cleanup) or unusable — every thread's code facts then
  // degrade to 'unknown', which must not pass silently as if the files were
  // unchanged.
  // HEAD が null なら、fetch-pr より前または片付けた後でワークツリーがないか、使用できない。
  // 全スレッドのコード情報を unknown として、ファイルが変わっていないと誤解されないよう知らせる。
  const worktreeMissing = worktreeHeadSha === null;
  // Anchor facts (`line`, outdated) describe the LIVE head — the platform
  // maps comments against the latest diff it serves. Code facts
  // (`touchedBy`, changedSinceComment) describe the WORKTREE head — the
  // code this review rules on. Two distinct conditions:
  //  - worktreeStale: the checked-out code lags the live head, so the code
  //    facts describe a SUPERSEDED checkout (this is what staleWorktree means
  //    per-thread — NOT the union below).
  //  - headMovedDuringFetch: the head moved between the two samples, so the
  //    anchor facts may be mixed across commits even if the worktree happens
  //    to match the final head; that is a separate warning, not staleness.
  // アンカー情報（line、outdated）はプラットフォームが提供する最新差分、すなわち現在の PR 先端に対するもの。
  // コード情報（touchedBy、changedSinceComment）はレビュー対象のワークツリー先端に対するもの。
  // worktreeStale はチェックアウトしたコードが PR 先端より古いことを示し、スレッドの staleWorktree もこの条件だけを指す。
  // headMovedDuringFetch は 2 回の照会の間に先端が動き、行位置の情報が異なるコミットのものを含みうることを示す。
  // ワークツリーが最後の先端と一致する場合にも起こるので、古さとは別の警告にする。
  const headMovedDuringFetch =
    liveHeadBefore !== '' &&
    liveHeadAfter !== '' &&
    liveHeadBefore !== liveHeadAfter;
  const worktreeStale =
    !worktreeMissing &&
    liveHeadAfter !== '' &&
    worktreeHeadSha !== liveHeadAfter;
  const headDrift = headMovedDuringFetch || worktreeStale;

  // The reviewing account gates the comment marker's blocker promotion —
  // the same gate pr-context applies, so this report and the context file
  // agree on what is a blocker. Both unknown shapes fail closed
  // identically — a thrown lookup AND an empty login (a stubbed or
  // proxied transport exiting 0 with no output) — when a posted root comment
  // carries a critical marker: an index that silently undercounts
  // blockers reads as complete, while the report's degradation contract
  // is an `error` a consumer sees.
  // コメントの印からブロッカーに昇格させるときは、pr-context と同じくレビュー実行アカウントを確認し、レポートとコンテキストファイルの判定をそろえる。
  // 投稿済みのルートに重大な指摘の印があり、識別照会が例外または空のログイン名（スタブやプロキシが終了値 0、出力なし）を返した場合は、ともに利用側に分かる error とする。
  // ブロッカーが実際より少ない索引を完全な結果として返さないためである。
  let me = '';
  if (comments.length) {
    let lookupError: unknown = null;
    try {
      me = facts.resolveMe();
    } catch (err) {
      lookupError = err;
    }
    if (me === '' && anyCommentCarriesCriticalMarker(comments)) {
      throw new Error(
        `cannot determine the reviewing account (${
          lookupError === null
            ? 'empty login'
            : lookupError instanceof Error
              ? lookupError.message
              : String(lookupError)
        }) while a posted root comment carries a Qwen critical marker — ` +
          'the blocker signal depends on it; re-run',
      );
    }
  }

  const threads = buildThreadStatuses(
    comments,
    prAuthor,
    // The SAME verdict the report level just read: asking the gate a second
    // time here would let the two answers diverge (a timeout on one side, a
    // pointer swapped between them), and the report would certify a trust
    // state its own thread facts contradict.
    // レポート全体で直前に得た判断を再利用する。
    // 片方だけのタイムアウトや照会の間の参照先の変化で見解が分かれ、レポートと各スレッドの情報が矛盾するのを防ぐ。
    makeGitProbe(worktree, worktreeUntrusted),
    me,
  );
  if (worktreeStale) {
    // Denormalize onto every thread: the code facts describe a superseded
    // checkout, and a jq consumer of threads[] must not need to remember a
    // top-level flag to see that. Keyed on worktreeStale specifically — a
    // head that merely moved mid-fetch while the worktree matches the final
    // head is NOT a superseded checkout.
    // ワークツリーが古いという事実は、threads[] を jq で処理する利用側が最上位のフラグを覚えていなくても見えるよう、各スレッドにも記録する。
    // 条件は worktreeStale のみ。
    // 取得中に先端が動いても、ワークツリーが最後の先端と一致すれば古いチェックアウトではない。
    for (const t of threads) t.code.staleWorktree = true;
  }
  const summary = summarizeThreads(threads);

  const report = {
    prNumber,
    ownerRepo,
    prAuthor,
    liveHeadSha: liveHeadAfter,
    liveHeadBefore,
    worktreeHeadSha,
    worktreeMissing,
    headDrift,
    headMovedDuringFetch,
    inlineComments: comments.length,
    worktreeUntrusted,
    summary,
    threads,
  };

  mkdirSync(dirname(out), { recursive: true });
  const json = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(out, json, 'utf8');
  writeStdoutLine(
    `Wrote comment-status report to ${out} (${comments.length} inline comments in ${summary.threads} threads: ` +
      `${summary.outdated} outdated, ${summary.blockers} blocker(s), ` +
      `${summary.changedSinceComment} on files changed since their comment, ` +
      `${summary.withReplies} with replies, ${summary.authorReplied} answered by the PR author)`,
  );
  if (worktreeUntrusted !== null) {
    // Distinct from the missing-worktree warning below: the tree IS there, and
    // saying "run fetch-pr first" would send a reader to re-create a worktree
    // when what happened is that its pointer stopped being trustworthy.
    // 下にあるワークツリー欠落の警告とは区別する。
    // ここではツリー自体があり、信頼できなくなったのは参照先であるため、「先に fetch-pr を実行」と知らせてワークツリーの再作成に誘導しない。
    writeStdoutLine(
      `warning: the worktree at ${worktree} was not read — ${worktreeUntrusted}. ` +
        `Every thread's code facts (changedSinceComment, touchedBy) are \`unknown\`; ` +
        `only the anchor and reply facts are usable. Sweep the tree ` +
        `(\`qwen review cleanup\`) and re-fetch before trusting code facts for this PR.`,
    );
  } else if (worktreeMissing) {
    writeStdoutLine(
      `warning: no worktree at ${worktree} — run \`qwen review fetch-pr\` first. ` +
        `Every thread's code facts (changedSinceComment, touchedBy) are \`unknown\`; ` +
        `only the anchor and reply facts are usable.`,
    );
  }
  if (headMovedDuringFetch) {
    writeStdoutLine(
      `warning: PR head moved during the comments fetch (${liveHeadBefore.slice(0, 8)} → ${liveHeadAfter.slice(0, 8)}) — ` +
        `anchor facts may be mixed across commits. Re-run after the push settles.`,
    );
  } else if (worktreeStale) {
    writeStdoutLine(
      `warning: worktree HEAD ${(worktreeHeadSha ?? '').slice(0, 8)} != live PR head ${liveHeadAfter.slice(0, 8)} — ` +
        `the PR advanced since fetch-pr. Anchor facts describe the live head; ` +
        `code facts describe the worktree.`,
    );
  }
  // Same silent-tail hazard pr-context already warns about, with sharper
  // teeth here: `threads` is sorted by path, so a truncated read drops the
  // alphabetically-later files WHOLESALE (measured on a 71-thread PR: one
  // read showed 35 threads and lost 24 blocker-flagged ones), and cut JSON
  // is not merely incomplete but unparseable.
  // 末尾の読み落としは pr-context も警告するが、ここではさらに影響が大きい。
  // threads はパス順なので、途中で切れるとアルファベット順で後のファイルが丸ごと欠ける。
  // 実測では 71 スレッドの PR が 1 回の読み取りで 35 件しか見えず、ブロッカーの印がある 24 件を失った。
  // しかも途中で切れた JSON は解析もできない。
  if (json.length > DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD) {
    writeStdoutLine(
      `warning: ${out} is ${json.length} chars; read_file returns the first ` +
        `${DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD} and sets isTruncated — cut JSON does not parse. ` +
        `Query it with jq (it is machine-shaped), or page with offset/limit until isTruncated is false.`,
    );
  }
}

/** The degraded report both runners fall back to. */
// 両プラットフォームが処理に失敗したときに使うレポート。
function writeDegradedCommentStatusReport(
  args: { pr_number: string; owner_repo: string; out: string },
  msg: string,
): void {
  const { pr_number: prNumber, owner_repo: ownerRepo, out } = args;
  writeStdoutLine(
    `warning: comment-status failed: ${msg}. It is an index, not the ` +
      `evidence — re-derive thread statuses per-comment if needed.`,
  );
  mkdirSync(dirname(out), { recursive: true });
  // Emit the SAME shape as the success report (with an added `error`), not a
  // stripped one: a consumer reading `report.headDrift` on a stripped report
  // gets `undefined` (falsy = "no drift"), silently mistaking a total index
  // failure for a clean "nothing moved". Safe defaults + `error` let a
  // consumer that checks `error` see the failure and one that reads a fact
  // get a neutral value, never a misleading one.
  // 成功時と同じフィールドに error を加えて返す。
  // 簡略化して headDrift を省くと undefined が偽として読まれ、索引全体の失敗が「何も動いていない」という正常な結果に見えてしまう。
  // 安全な既定値と error により、エラー確認側には失敗を、個別の事実を読む側には誤解を招かない中立値を返す。
  writeFileSync(
    out,
    JSON.stringify(
      {
        prNumber,
        ownerRepo,
        error: msg,
        // null, not '': the success path emits '' only for a legitimately
        // absent author (deleted account). A degraded run knows nothing about
        // the author, so a structural null (matching worktreeHeadSha below)
        // keeps a consumer that displays the author name from rendering a
        // blank as if it were a real empty value.
        // 空文字列ではなく null。
        // 成功時の空文字列はアカウント削除などにより著者が実際に存在しない状態を表す。
        // 取得失敗では著者について何も分からないので、下の worktreeHeadSha と同様に null として、表示側が本当の空の名前のように扱わないようにする。
        prAuthor: null,
        liveHeadSha: '',
        liveHeadBefore: '',
        worktreeHeadSha: null,
        // Consistent with `worktreeHeadSha: null` (the success path derives
        // worktreeMissing from exactly that) and fail-safe: a degraded run
        // has no usable worktree, so `true` reads code facts as unavailable
        // rather than falsely asserting the worktree is present.
        // 成功時も worktreeHeadSha が null なら worktreeMissing となるので、それに合わせる。
        // 取得失敗時は使用可能なワークツリーがないため、true として、ワークツリーが存在すると誤って示す代わりにコード情報を利用不能と扱う。
        worktreeMissing: true,
        headDrift: false,
        headMovedDuringFetch: false,
        inlineComments: 0,
        // Same shape as the success report: `null` is "the gate did not
        // refuse", which is honest here — a degraded run never got as far as
        // asking. The absent-worktree flag above already carries the
        // unavailability.
        // 成功レポートと同じ形式。
        // null は検査で拒否された事実がないことを示し、ここでは判定に到達していないので正しい。
        // 利用不能であることは上のワークツリー欠落フラグがすでに示す。
        worktreeUntrusted: null,
        summary: summarizeThreads([]),
        threads: [],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

async function runCommentStatus(args: CommentStatusArgs): Promise<void> {
  const { pr_number: prNumber, owner_repo: ownerRepo } = args;
  if (ownerRepo.indexOf('/') < 0) {
    throw new Error('owner_repo must look like "owner/repo"');
  }
  const [owner, repo] = ownerRepo.split('/');

  // Graceful degradation per SKILL.md: this command is an index, not the
  // evidence — a runtime failure (auth, network, gh) must not kill the
  // review. On any throw, write a minimal empty report so downstream jq
  // still parses, warn, and exit 0; Step 6 then re-derives statuses per
  // comment.
  // SKILL.md に従った縮退処理: このコマンドは索引であって証拠そのものではないので、実行時の失敗
  // （認証、ネットワーク、gh）でレビューを止めてはならない。
  // 例外が出たら、後続の jq が読める最低限の空レポートを書き、警告して終了値 0 を返す。
  // その後ステップ 6 が各コメントの状態をコメントごとに導き直す。
  try {
    ensureAuthenticated();

    // Sample the live head BEFORE the comments fetch and AGAIN after: GitHub
    // maps comment lines against whatever head is current when the list is
    // served, so a push landing mid-fetch would pair anchor facts from a newer
    // head with a stale drift comparison. If the two samples disagree the PR is
    // moving right now — treat it as drift.
    // コメント取得前後に PR の現在の先端を照会する。
    // GitHub は一覧を返す時点の差分にコメント行を対応付けるため、途中でプッシュされると、新しい先端のアンカー情報と古い先端によるずれの判定が組み合わさる。
    // 2 つの結果が違うなら PR が動いていると判定する。
    const meta = JSON.parse(
      gh(
        'pr',
        'view',
        prNumber,
        '--repo',
        ownerRepo,
        '--json',
        'author,headRefOid',
      ),
    ) as { author?: { login?: string } | null; headRefOid?: string };
    const prAuthor = meta.author?.login ?? '';
    const liveHeadBefore = meta.headRefOid ?? '';

    const comments = ghApiAll(
      `repos/${owner}/${repo}/pulls/${prNumber}/comments`,
    ) as RawStatusComment[];

    // Second head sample for race detection (headMovedDuringFetch). This is an
    // enhancement, not a core fact: if it fails transiently AFTER the comments
    // were already fetched, fall back to liveHeadBefore instead of discarding
    // the whole report (comments + anchor facts are already in hand). With the
    // fallback, headMovedDuringFetch reads false — the safe default (assume the
    // head did not move) — and worktreeStale still compares the worktree against
    // liveHeadBefore, so a usable drift signal survives.
    // 取得中の先端移動（headMovedDuringFetch）を検出するための 2 回目の照会。
    // 補助情報なので、コメント取得後に一時的に失敗しても、すでにあるコメントとアンカー情報を捨てず liveHeadBefore に戻す。
    // その場合 headMovedDuringFetch は false とし、worktreeStale は引き続き最初の先端とワークツリーを比較するので、使えるずれの情報が残る。
    let liveHeadAfter = liveHeadBefore;
    try {
      liveHeadAfter =
        (
          JSON.parse(
            gh(
              'pr',
              'view',
              prNumber,
              '--repo',
              ownerRepo,
              '--json',
              'headRefOid',
            ),
          ) as { headRefOid?: string }
        ).headRefOid ?? liveHeadBefore;
    } catch {
      // Race-detection sample unavailable; liveHeadBefore is a usable fallback.
      // 照会間の変化を確認する値が取れない場合は、取得前の liveHeadBefore を使える。
    }

    writeCommentStatusReport(args, {
      prAuthor,
      liveHeadBefore,
      liveHeadAfter,
      comments,
      resolveMe: currentUser,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeDegradedCommentStatusReport(args, msg);
  }
}

/** The Aone runner. Same report contract and degradation harness as the
 *  GitHub path; the platform differences are the data source (a1), the
 *  comment mapping (no commit anchors, explicit `outdated`), and the
 *  identity lookup (`a1 auth whoami`). */
// Aone 側の実行処理。
// レポート形式と失敗時の扱いは GitHub と同じで、データを a1 から取得すること、コメントにコミット位置がなく明示的な outdated を使うこと、本人確認に a1 auth whoami を使うことが異なる。
async function runCommentStatusAone(args: CommentStatusArgs): Promise<void> {
  const { pr_number: prNumber, owner_repo: ownerRepo } = args;
  if (ownerRepo.indexOf('/') < 0) {
    throw new Error('owner_repo must look like "owner/repo"');
  }
  // Validate the raw token BEFORE coercing, with the same grammar fetch-pr
  // uses: Number() alone accepts '012'/'1e3'/' 12'/'12.0' and would query a
  // different MR than the caller's label (and the worktree path) carries.
  // The skill path rides parse-args' digit grammar; this is the direct-CLI
  // surface.
  // 数値化の前に、fetch-pr と同じ構文で元の文字列を検証する。
  // Number() だけでは先頭ゼロ、指数表記、先頭空白、小数点を含む表記も通り、問い合わせる MR と呼び出し側の表記やワークツリーのパスが異なるものを指しうる。
  // スキル経由では parse-args が数字の構文を検証するが、ここでは CLI を直接呼ぶ場合も扱う。
  if (!/^[1-9]\d*$/.test(prNumber)) {
    throw new Error(
      'pr_number must be a positive integer (the Aone global MR id)',
    );
  }
  const mrId = Number(prNumber);

  try {
    // The gate doubles as the account read (presubmit's twin consumes it
    // the same way): a SECOND whoami wired into the identity gate would
    // re-run the lookup after the MR fetch, where a transient a1 outage
    // throws and discards a fully fetched index over a query already
    // answered. The truthy form keeps the gate's legitimate empty-string
    // answer falling back to a fresh whoami.
    // 入口の検査で得たアカウントを本人確認にも使う。
    // presubmit の同じ処理もこの方法を取る。
    // MR を取得した後に whoami をもう一度呼ぶと、一時障害のために、すでに答えが分かった問い合わせを理由として取得済みの索引全体を失う。
    // 最初の答えが正当に空文字列なら、真偽で判定することで改めて whoami を呼ぶ。
    const gateAccount = ensureAoneAuthenticated();

    // The same two-sample race detection as the GitHub path: `sourceBranch`
    // IS the head under AGit-Flow, and an amend landing between the sample
    // and the comment list pairs anchor facts with a stale drift comparison.
    // GitHub と同じく 2 回の照会で途中の変化を検出する。
    // AGit-Flow では sourceBranch が先端なので、照会後、コメント一覧の取得までに amend されると、アンカー情報と古い先端による比較が食い違う。
    const before = getMrAuthorAndHead(mrId, ownerRepo);
    const prAuthor = before.author;
    const liveHeadBefore = before.headSha;

    const comments = listMrComments(mrId, ownerRepo).map(
      aoneCommentToStatusComment,
    );

    let liveHeadAfter = liveHeadBefore;
    try {
      liveHeadAfter =
        getMrAuthorAndHead(mrId, ownerRepo).headSha || liveHeadBefore;
    } catch {
      // Race-detection sample unavailable; liveHeadBefore is a usable fallback.
      // 照会間の変化を確認する値が取れない場合は、取得前の liveHeadBefore を使える。
    }

    writeCommentStatusReport(args, {
      prAuthor,
      liveHeadBefore,
      liveHeadAfter,
      comments,
      resolveMe: gateAccount ? () => gateAccount : aoneWhoami,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeDegradedCommentStatusReport(args, msg);
  }
}

export const commentStatusCommand: CommandModule = {
  command: 'comment-status <pr_number> <owner_repo>',
  describe:
    "Emit a per-thread status index for a PR's existing inline comments (anchor validity, code drift since each comment, replies, blocker signal)",
  builder: (yargs) =>
    yargs
      .positional('pr_number', {
        type: 'string',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('owner_repo', {
        type: 'string',
        demandOption: true,
        describe: 'GitHub "owner/repo"',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on. An Aone host (*.alibaba-inc.com) selects the a1 backend; omitted: detected from the clone's origin, else GitHub (GH_HOST, then github.com).",
      }),
  // 【補足】`--host`（未指定ならクローンの origin）からプラットフォームを判定し、Aone なら a1 経由、
  // それ以外は gh のホストを設定してから GitHub 経由で実行する。
  // `argv as unknown as CommentStatusArgs` は TypeScript の二段階キャスト。yargs の argv 型と
  // 互換性がないため一度 unknown を経由している（実行時の検査は行わない点が Java のキャストと異なる）。
  handler: async (argv) => {
    const host = (argv as { host?: string }).host;
    if (detectPlatformKind({ host }) === 'aone') {
      await runCommentStatusAone(argv as unknown as CommentStatusArgs);
      return;
    }
    setGhHost(host);
    await runCommentStatus(argv as unknown as CommentStatusArgs);
  },
};
