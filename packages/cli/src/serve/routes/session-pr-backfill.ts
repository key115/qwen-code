/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Application, RequestHandler } from 'express';
import {
  SESSION_PR_LIST_LIMIT,
  canonicalSessionPrUrl,
  fetchAttributionRepoKeys,
  fetchGitHubPullRequests,
  fetchRemoteWebUrl,
  isValidSessionPrUrl,
  readSessionPrs,
  readWorktreeSession,
  replaceSessionPrs,
  repoKeyFromWebUrl,
  sessionPrSourceAuthority,
  toSessionPrInfo,
  type SessionArchiveState,
  type SessionPr,
  type SessionPrRole,
  type SessionPrSource,
} from '@qwen-code/qwen-code-core';
import {
  hostsEquivalent,
  normalizeSegment,
} from '../../commands/review/lib/remote-match.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  defaultAoneMrBackend,
  isAoneDetailUrlForRepo,
  resolveAoneWorkspaceRepo,
  type AoneMrBackend,
} from '../server/aone-mrs.js';
import { DaemonDrainingError } from '../server/session-archive.js';
import { invalidateWorkspaceSessionListCache } from '../server/session-list.js';
import type { SessionPrArchiveLane } from '../server/session-pr-refresh.js';
import { isValidSessionId } from '../../config/session-id.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】このファイルの役割: セッションと PR（プルリクエスト / Aone の MR）の紐づけ
// （バインディング）を「後から埋める（backfill）」処理と、その HTTP ルート
// `POST /sessions/backfill-prs` を提供する。紐づけは各セッションの
// `<sessionId>.pr.json` サイドカーファイルに保存され、UI の PR バッジや
// チャネルの GitHub イベント配信先決定（./session-pr-bindings.ts）に使われる。
// 情報源（弱い順）: トランスクリプト中のユーザーが入力した `/review N`・`/verify-pr N`
// コマンド → ワークツリーの slug/ブランチ命名規約（`pr-<N>` / `worktree-pr-<N>`）。
// 番号→URL の解決は GitHub なら `gh pr list`、Aone なら `a1 repo mr view` を使う。
// 主な呼び出し元: ./session-prompt-admission.ts の admitSessionPrompt()
// （受け付け直後に bindSessionPrsFromPromptCommand() を呼ぶ）、../server.ts のルート登録。
// 設計の要点: 偽のバインディングを作らないこと（コマンド位置だけを読む、--repo 修飾の扱い）、
// ワークスペース世代ガード・アーカイブとの直列化によるデータ整合性。

// 【補足】バックフィル処理のオプション。すべて省略可能で、主にテストで差し替える。
export interface SessionPrBackfillOptions {
  /**
   * Serialises each session's sidecar commit with archive/delete of that
   * session (see {@link SessionPrArchiveLane}). The daemon always passes the
   * app-wide coordinator; only tests omit it.
   *
   * 日本語
   * 各セッションのサイドカー書き込みを、そのセッションのアーカイブ/削除と直列化する
   * （SessionPrArchiveLane を参照）。デーモンは常にアプリ全体のコーディネーターを渡し、
   * 省略するのはテストだけ。
   */
  archiveCoordinator?: SessionPrArchiveLane;
  /**
   * The a1 read backend for Aone workspaces. Tests substitute fakes; the
   * daemon uses {@link defaultAoneMrBackend}.
   *
   * 日本語
   * Aone ワークスペース用の a1 読み取りバックエンド。テストはフェイクに差し替え、
   * デーモンは defaultAoneMrBackend を使う。
   */
  aoneBackend?: AoneMrBackend;
  /**
   * A `/review` or `/verify-pr` command from a prompt the daemon has just
   * admitted. Its mentions are bound directly instead of being discovered by
   * the transcript scan: the live turn's user record may not be on disk yet,
   * and the badge must not wait for a later sweep. When set, no other session
   * is scanned.
   *
   * 日本語
   * デーモンが受け付けたばかりのプロンプト中の `/review` または `/verify-pr` コマンド。
   * その言及はトランスクリプトのスキャンで発見するのではなく直接バインドする:
   * 実行中ターンのユーザーレコードはまだディスクに無いかもしれず、バッジ表示を後の
   * 一括処理まで待たせてはならないため。指定された場合、他のセッションはスキャンしない。
   */
  liveCommand?: { sessionId: string; rawCommand: string };
}

// `--worktree=#<N>` launches persist slug `pr-<N>` with branch
// `worktree-pr-<N>` (see worktreeStartup / worktreeBranchForSlug); the
// sidecars survive restarts, so they are the zero-network backfill source.
// `[1-9]` mirrors parsePRReference's n > 0 invariant: `pr-0` is a legal
// user-chosen slug but PR 0 does not exist, and a persisted number 0 poisons
// the whole sidecar read; leading zeros stay out for unambiguous round-trips.
//
// 日本語
// `--worktree=#<N>` で起動すると、slug `pr-<N>` とブランチ `worktree-pr-<N>` が永続化される
// （worktreeStartup / worktreeBranchForSlug を参照）。このサイドカーは再起動後も残るので、
// ネットワーク不要のバックフィル情報源になる。`[1-9]` は parsePRReference の n > 0 という
// 不変条件に合わせたもの: `pr-0` はユーザーが選べる正当な slug だが PR 0 は存在せず、
// 番号 0 が永続化されるとサイドカー全体の読み取りを壊してしまう。先頭ゼロも除外し、
// 文字列⇔数値の往復が一意になるようにしている。
// 【補足】`[1-9]\d{0,8}` で PR 番号を 1〜9 桁に制限している（コマンド解析の `\d{1,9}` と同じ上限）。
const SLUG_PR_PATTERN = /^pr-([1-9]\d{0,8})$/;
const BRANCH_PR_PATTERN = /^worktree-pr-([1-9]\d{0,8})$/;

/**
 * Extracts the PR number a worktree sidecar's slug/branch convention names.
 * The slug wins: a custom-renamed branch under a `pr-<N>` slug still refers
 * to PR N, while a custom slug keeps a conventional branch matchable.
 *
 * 日本語
 * ワークツリーのサイドカーの slug/ブランチ命名規約が示す PR 番号を取り出す。
 * slug が優先: `pr-<N>` という slug の下でブランチ名を独自に変更しても PR N を指し、
 * 一方で独自の slug でも規約どおりのブランチ名ならマッチできる。
 */
export function parsePrNumberFromWorktree(
  slug?: string,
  branch?: string,
): number | undefined {
  const slugMatch = SLUG_PR_PATTERN.exec(slug ?? '');
  if (slugMatch) return Number(slugMatch[1]);
  const branchMatch = BRANCH_PR_PATTERN.exec(branch ?? '');
  if (branchMatch) return Number(branchMatch[1]);
  return undefined;
}

// 【補足】ワークスペース 1 つ分のバックフィル結果（HTTP 応答やログに使う集計値）。
export interface SessionPrBackfillWorkspaceResult {
  workspaceCwd: string;
  /** Persisted sessions scanned (active + archived). （スキャンした永続化済みセッション数。アクティブ＋アーカイブ） */
  scanned: number;
  /** New PR bindings written by this run (a session may bind several). （この実行で新たに書き込んだ PR バインディング数。1 セッションが複数持つこともある） */
  bound: number;
  /** Sidecar writes persisted, including eviction-only rewrites. （永続化したサイドカー書き込み数。追い出しのみの書き換えも含む） */
  written: number;
  /** Resolved bindings that already existed in the sidecar. （解決できたが、すでにサイドカーに存在していたバインディング数） */
  alreadyBound: number;
  /** Resolved numbers skipped because they exceed the sidecar cap. （サイドカーの上限を超えるためスキップした解決済み番号の数） */
  overLimit: number;
  /**
   * Planned numbers whose URL could not be resolved this run. On GitHub a
   * number with no gh page entry, no `/review <url>` form and no
   * resolvable remote; on Aone any planned number, since every URL comes
   * from a capped `mr view` and can fail or lose the view-budget race.
   *
   * 日本語
   * この実行で URL を解決できなかった計画上の番号の数。GitHub では、gh のページに
   * エントリが無く、`/review <url>` 形式も無く、解決できるリモートも無い番号。Aone では
   * 計画した任意の番号（すべての URL は上限付きの `mr view` から得るため、失敗したり
   * 呼び出し予算の取り合いに負けたりしうる）。
   */
  unresolved: number;
  /**
   * Numbers (or url forms) a `/verify-pr` claim named for ANOTHER
   * repository, so the binding was declined by the `--repo` gate rather
   * than failing to resolve. A zero `bound` count with this above zero is a
   * policy decline, not a degraded run — without it the two are
   * indistinguishable in the result.
   *
   * 日本語
   * `/verify-pr` が「別の」リポジトリ向けとして指定した番号（または URL 形式）の数。
   * 解決失敗ではなく `--repo` ゲートによってバインドが辞退されたもの。`bound` が 0 で
   * これが 0 より大きければポリシーによる辞退であって劣化した実行ではない——これが
   * 無いと結果から両者を区別できない。
   */
  repoDeclined?: number;
  /**
   * GitHub only: whether the workspace's `gh pr list` succeeded. False
   * means URL/state resolution degraded to the `/review <url>` forms and
   * the remote-web-URL fallback, so a zero `bound` count is a degraded
   * run, not an empty one.
   *
   * 日本語
   * GitHub のみ: ワークスペースでの `gh pr list` が成功したか。false の場合、URL/状態の
   * 解決は `/review <url>` 形式とリモート Web URL へのフォールバックに劣化したことを意味し、
   * `bound` が 0 でも「空」ではなく「劣化した」実行である。
   */
  ghAvailable?: boolean;
  /** The detected PR platform for this workspace's origin. （このワークスペースの origin から検出した PR プラットフォーム） */
  platform?: 'github' | 'aone';
  /** Sidecar writes that failed; the affected session keeps its bindings. （失敗したサイドカー書き込み数。該当セッションは既存のバインディングを保持する） */
  writeErrors?: number;
  error?: string;
}

// 【補足】バックフィル対象となるセッション 1 件分の候補情報（スキャン結果）。
interface BackfillCandidate {
  sessionId: string;
  archiveState: SessionArchiveState;
  /** Transcript path, used to never resurrect a removed session's sidecar. （トランスクリプトのパス。削除済みセッションのサイドカーを決して復活させないために使う） */
  transcriptPath: string;
  /** PR number named by the worktree slug/branch convention, if any. （ワークツリーの slug/ブランチ命名規約が示す PR 番号。無ければ undefined） */
  conventionNumber: number | undefined;
  /**
   * Numbers named by the session's `/review` and `/verify-pr` commands in
   * TRANSCRIPT ORDER (first mention wins, bare and url forms interleaved as
   * typed): the cap trim tie-breaks same-rank plan members by plan position
   * as an age proxy, so appending one form after the other would evict the
   * wrong (younger) review. `bare` is true when ANY mention was bare or
   * `#N` — those name one repo's PR N: this workspace's, unless the mention
   * carries `/verify-pr`'s `--repo` qualifier.
   *
   * 日本語
   * セッションの `/review` と `/verify-pr` コマンドが指定した番号を「トランスクリプト順」で
   * 並べたもの（最初の言及が優先。番号のみの形式と URL 形式は入力された順に混在する）:
   * 上限による切り詰めでは、同じ優先度の計画メンバーを計画内の位置で順位付けし、
   * それを古さの代用にするので、片方の形式をもう片方の後ろに追加すると誤った（より新しい）
   * レビューを追い出してしまう。`bare` はいずれかの言及が番号のみか `#N` 形式だった場合に
   * true——それらはあるリポジトリの PR N を指す。`/verify-pr` の `--repo` 修飾が無ければ
   * このワークスペースのリポジトリのもの。
   */
  mentions: readonly CommandMention[];
  /** URL forms, repo-gated once the page key is known. （URL 形式の言及。ページのキーが判明した時点でリポジトリによるゲートを通す） */
  urlForms: ReadonlyArray<{ number: number; url: string }>;
}

/** One PR number a prompt command names. （プロンプトのコマンドが指定する PR 番号 1 つ分） */
interface CommandMention {
  number: number;
  bare: boolean;
  /**
   * The command that named the number — the binding's role source:
   * `/review` mints `review`, `/verify-pr` mints `verify`. The FIRST mention
   * keeps its command (the same first-wins rule as position), so a session
   * that reviewed and later verified one PR keeps the role it earned first;
   * an explicit metadata-route role outranks both and is never overwritten
   * by a backfill re-offer.
   *
   * 日本語
   * その番号を指定したコマンド——バインディングの役割（role）の由来:
   * `/review` は `review`、`/verify-pr` は `verify` を生む。最初の言及がそのコマンドを保持する
   * （位置と同じく最初が勝つルール）ので、ある PR をレビューして後で検証したセッションは
   * 最初に得た役割を保持する。メタデータルートで明示された役割は両者より優先され、
   * バックフィルの再提案で上書きされることはない。
   */
  command: 'review' | 'verify-pr';
  /**
   * Every `[HOST/]OWNER/REPO` spelling a `/verify-pr` claim on this number
   * carried: the number names THAT repo's PR, not this workspace's. Absent
   * means this workspace's, the only reading `/review` has. Kept as a list —
   * not the first spelling alone — so a later claim on this workspace's own
   * repository binds after an earlier one named another.
   *
   * 日本語
   * この番号に対する `/verify-pr` の指定が持っていた `[HOST/]OWNER/REPO` 表記のすべて:
   * その番号はこのワークスペースではなく「その」リポジトリの PR を指す。存在しなければ
   * このワークスペースのもの（`/review` にはこの解釈しかない）。最初の表記だけでなく
   * リストで保持するのは、先に別リポジトリを指定した後で、このワークスペース自身の
   * リポジトリを指定した場合にもバインドできるようにするため。
   * 【補足】空配列 `[]` は「--repo 修飾はあるが値を読めなかった」を表し、undefined
   * （修飾なし）とは区別される。空配列なら安全側に倒してバインドを辞退する。
   */
  repoForms?: readonly string[];
}

// `/review 9584`, `/review #9584`, `/review https://…/pull/9584 …` and the
// same forms after `/verify-pr`, read only at COMMAND position — the very
// start of the prompt the user typed. User records lead with that prompt;
// @-imported file content is appended as later text parts, and shipped docs
// contain line-leading `/review N` examples, so nothing after the first part
// may seed a binding. `[ \t]+` (not `\s+`) keeps the number on the command's
// own line and isolates the command token — `/review-skill …` and
// `/verify-pr-watch …` are other commands and must not forge a binding. The
// bare-number alternative closes its token against filename characters
// (`(?!\w)`-class): `/review <file-path>` is another documented invocation
// form, so `/review 001_init.sql` must not forge PR 1. A glued `--flag` is
// the one exception: users type `/verify-pr 15979--publish` without the
// space and the skill still runs, so the badge must bind too. The exception
// admits only a FLAG-SHAPED tail — `--`, a letter-led name of word/dash
// characters, an optional `=value`, then whitespace or end — so a single
// `-` (date-style `2026-08-25-notes.md`) and double-dash file names
// (`42--diff.patch`, `2026--08-25-notes.md`), digit tails (`42--45`) and a
// lone `--` all stay rejected. parsePrCommand grants the tolerance to
// /verify-pr only: /review also accepts extension-less file paths
// (`42--notes`), which no tail grammar can tell from a flag — but the
// policy rejection still falls through to the URL arm, because a prompt
// like `/review 42--notes https://…/pull/7` names PR 7 by URL and bound it
// before the policy existed. The URL alternative keeps `(?!\d)`: it rejects
// 10+-digit numbers instead of truncating them to a 9-digit prefix.
// The bare-number alternative comes first: `/review 42 and fix #7` names 42.
// Bare session git branches are NOT a source: they bind the workspace's
// current branch PR onto every session — measured pure noise, removed with
// cleanup.
// The URL arm is shared with the policy fallback so the two cannot drift,
// and the fallback is anchored at command position: its gap cannot cross a
// newline or a quote, so a URL on a later line or inside quotes is not
// evidence — the alternation never read those either.
//
// 日本語
// `/review 9584`、`/review #9584`、`/review https://…/pull/9584 …` と、`/verify-pr` の後の
// 同じ形式を、コマンド位置——ユーザーが入力したプロンプトの先頭——でのみ読む。
// ユーザーレコードはそのプロンプトから始まる。@ でインポートされたファイル内容は後続の
// テキストパートとして追加され、同梱ドキュメントには行頭の `/review N` という例が含まれる
// ため、最初のパート以降はバインディングの種にしてはならない。`\s+` ではなく `[ \t]+` に
// することで番号をコマンドと同じ行に限定し、コマンドトークンを切り出す——
// `/review-skill …` や `/verify-pr-watch …` は別のコマンドであり、バインディングを
// 偽造してはならない。番号のみの選択肢は、ファイル名に使われる文字に対してトークンを
// 閉じる（`(?!\w)` 系）: `/review <file-path>` も文書化された呼び出し形式なので、
// `/review 001_init.sql` で PR 1 を偽造してはならない。くっついた `--flag` が唯一の例外:
// ユーザーはスペース無しで `/verify-pr 15979--publish` と入力し、スキルはそれでも動くので、
// バッジもバインドされなければならない。この例外が認めるのは「フラグの形をした」末尾
// だけ——`--`、英字で始まり単語文字/ダッシュからなる名前、省略可能な `=value`、その後に
// 空白か終端——なので、単一の `-`（日付形式の `2026-08-25-notes.md`）、ダブルダッシュを含む
// ファイル名（`42--diff.patch`、`2026--08-25-notes.md`）、数字の末尾（`42--45`）、
// 単独の `--` はすべて拒否されたままになる。parsePrCommand はこの許容を /verify-pr にだけ
// 与える: /review は拡張子なしのファイルパス（`42--notes`）も受け付け、それはどんな末尾の
// 文法でもフラグと区別できない——ただし、ポリシーによる拒否は URL の分岐へフォールスルー
// する。`/review 42--notes https://…/pull/7` のようなプロンプトは URL で PR 7 を指しており、
// このポリシーができる前からそれをバインドしていたため。URL の選択肢は `(?!\d)` を保持する:
// 10 桁以上の数字を 9 桁の接頭辞に切り詰めず、拒否するため。
// 番号のみの選択肢が先に来る: `/review 42 and fix #7` は 42 を指す。
// セッションの git ブランチ単体は情報源では「ない」: それはワークスペースの現在の
// ブランチの PR をすべてのセッションにバインドしてしまう——計測の結果ただのノイズであり、
// 整理の際に削除された。
// URL の分岐はポリシーのフォールバックと共有しているので両者がずれることはなく、
// フォールバックはコマンド位置に固定されている: その間隔は改行やクォートを越えられない
// ので、後の行やクォート内の URL は証拠にならない——選択肢（alternation）もそれらを
// 読んだことはない。
//
// 【補足】以下の正規表現群は Java の Pattern とほぼ同じ構文だが、`String.raw` タグ付き
// テンプレートリテラルを使ってバックスラッシュをエスケープせずに書いている。
// `PR_COMMAND_PATTERN` のキャプチャグループ: [1]=コマンド名（review|verify-pr）、
// [2]=番号のみ形式の番号、[3]=URL、[4]=URL 中の番号。
const PR_URL_FORM_PATTERN =
  /[ \t]+[^\n"\\]*?(https?:\/\/[A-Za-z0-9][^\s"'<>)]*\/pull\/(\d{1,9})(?!\d))/;
const PR_COMMAND_URL_PATTERN = new RegExp(
  String.raw`^\s*\/(?:review|verify-pr)` + PR_URL_FORM_PATTERN.source,
);
// One glued flag link — the single source of truth for the number tail and
// the qualifier chain, so the two can never disagree on what a link is.
// The name is word runs joined by SINGLE dashes; the optional =value may
// contain single dashes but never `--`. Neither part can swallow the `--`
// that opens the next link, so every quantifier partition stays unique and
// the scan stays linear — a `[\w-]*` name or a `[^\s]*` value inside a
// starred link backtracks catastrophically on long chains (measured).
//
// 日本語
// くっついたフラグ 1 つ分のリンク——番号の末尾と修飾子の連鎖の両方で唯一の定義元
// （single source of truth）とし、何をリンクとみなすかで両者が食い違わないようにする。
// 名前は単語の並びを「単一の」ダッシュでつないだもの。省略可能な =value は単一の
// ダッシュを含んでよいが `--` は含まない。どちらの部分も次のリンクを始める `--` を
// 飲み込めないので、量指定子による分割は常に一意になり、走査は線形に保たれる——
// `*` で繰り返すリンクの中に `[\w-]*` の名前や `[^\s]*` の値を置くと、長い連鎖で
// 壊滅的なバックトラック（catastrophic backtracking、ReDoS の原因）が起きる（計測済み）。
const PR_FLAG_LINK_BODY = String.raw`[A-Za-z]\w*(?:-\w+)*(?:=(?:[^\s-]|-(?!-))*)?`;
const PR_FLAG_LINK = String.raw`--` + PR_FLAG_LINK_BODY;
const PR_COMMAND_PATTERN = new RegExp(
  String.raw`^\s*\/(review|verify-pr)(?:[ \t]+#?(\d{1,9})(?![\w./]|-(?!-` +
    PR_FLAG_LINK_BODY +
    String.raw`(?:` +
    PR_FLAG_LINK +
    String.raw`)*(?=[ \t\r\n]|$)))|` +
    PR_URL_FORM_PATTERN.source +
    ')',
);

// `/verify-pr --repo <owner>/<repo>` scopes the number to another repository;
// a bare number beside it must never bind this workspace's same-numbered PR.
// The flag is recognised by its TOKEN, not by whether its value parses: the
// value capture below tolerates quotes, but a URL, an scp form, a
// `host:port`, gh's `-R`, or a value on the next line would otherwise parse
// as no qualifier at all — and an unread qualifier must decline, never fall
// through to this workspace's PR. `--assets-repo` is a different flag of the
// same command and must not count as one. `/review` takes no `--repo`, so a
// stray occurrence in its prompt reads as a qualifier too — the safer
// reading, and never a binding this workspace's number. The glued spelling
// must count as well — otherwise its missing or next-line value would read
// as no qualifier and bind this workspace's PR — but ONLY within the
// command's own glued flag CHAIN: the arm is anchored to the command
// position and walks `--flag` links (`77--repo`, `77--publish--repo`,
// `77--repo--publish`), because a prose digit (`docs/a1--repo`, a quoted
// `"77--repo"`, even line-final) is not a qualifier and must not decline a
// legitimate bare binding. The token boundary includes `-` so a `--repo`
// link followed by another link is still an unreadable qualifier. The walk
// uses the same PR_FLAG_LINK as the number tail, valued links included, so
// `77--publish=x--repo` declines exactly like `77--publish--repo`.
//
// 日本語
// `/verify-pr --repo <owner>/<repo>` は番号のスコープを別のリポジトリに限定する。その横にある
// 番号だけを、このワークスペースの同じ番号の PR にバインドしてはならない。フラグは値が
// 解析できるかどうかではなく「トークン」で認識する: 下の値キャプチャはクォートを許容するが、
// URL、scp 形式、`host:port`、gh の `-R`、次の行にある値などは、そうしなければ「修飾なし」と
// 解析されてしまう——読めなかった修飾は辞退すべきであって、このワークスペースの PR に
// フォールスルーしてはならない。`--assets-repo` は同じコマンドの別のフラグなので数えない。
// `/review` は `--repo` を取らないので、そのプロンプト中に紛れ込んだものも修飾として読む——
// 安全側の解釈であり、このワークスペースの番号をバインドすることは決してない。
// くっついた表記も数えなければならない——そうしないと値の欠落や次の行の値が「修飾なし」と
// 読まれ、このワークスペースの PR をバインドしてしまう——ただし、コマンド自身のくっついた
// フラグ「連鎖」の中だけ: この分岐はコマンド位置に固定され、`--flag` のリンク
// （`77--repo`、`77--publish--repo`、`77--repo--publish`）をたどる。本文中の数字
// （`docs/a1--repo`、クォートされた `"77--repo"`、行末であっても）は修飾ではなく、
// 正当な番号のみのバインディングを辞退させてはならないため。トークン境界には `-` を
// 含めるので、`--repo` リンクの後に別のリンクが続いても読めない修飾として扱われる。
// この走査は番号末尾と同じ PR_FLAG_LINK（値付きリンクを含む）を使うので、
// `77--publish=x--repo` は `77--publish--repo` とまったく同じく辞退される。
//
// 【補足】3 つの正規表現の役割:
// - REPO_FLAG_PATTERN: 修飾フラグ（--repo、くっついた --repo、-R）の「出現」を数える（g フラグ）。
// - REPO_VALUE_PATTERN: 値を読める `--repo <値>` の出現を数える。
// - REPO_FORM_PATTERN: 最初の `--repo` の値そのものをキャプチャする。
// 「フラグ数 > 値を読めた数」なら読めない修飾があるとみなして辞退する（parsePrCommand 参照）。
const REPO_FLAG_PATTERN = new RegExp(
  String.raw`(?:^|[^-\w])--repo(?![\w-])|^\s*\/(?:review|verify-pr)[ \t]+#?\d{1,9}(?:` +
    PR_FLAG_LINK +
    String.raw`)*--repo(?=[ \t\r\n=-]|$)|(?:^|[\s])-R[ \t\r\n]*=?[ \t\r\n]*["']?(?:[a-z][a-z0-9+.-]*:\/\/[^\s"']+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?(?![\w./-]))["']?`,
  'g',
);
const REPO_VALUE_PATTERN = /--repo(?:[ \t]*=[ \t]*|[ \t]+)["']?[^\s"']+/g;
const REPO_FORM_PATTERN = /--repo(?:[ \t]*=[ \t]*|[ \t]+)["']?([^\s"']+)/;

/**
 * Longest prompt the grammar scans. The lazy URL alternative in
 * `PR_COMMAND_PATTERN` backtracks quadratically past this size, and the live
 * hook runs the match on the synchronous prefix of every admitted prompt.
 * 16 KiB matches `MID_TURN_MESSAGE_MAX_LENGTH` and leaves room above the
 * 2048-char `SESSION_PR_URL_MAX_LENGTH` for flags.
 *
 * 日本語
 * 文法が走査するプロンプトの最大長。`PR_COMMAND_PATTERN` の遅延（lazy）な URL 選択肢は
 * このサイズを超えると二次関数的にバックトラックし、ライブフックは受け付けたすべての
 * プロンプトの同期処理部分でこのマッチを実行する。16 KiB は `MID_TURN_MESSAGE_MAX_LENGTH` と
 * 同じで、2048 文字の `SESSION_PR_URL_MAX_LENGTH` の上にフラグ用の余裕を残す。
 */
const PR_COMMAND_MAX_LENGTH = 16 * 1024;

// The URL form names the repo it reviewed; it is repo-gated once gh's page
// key is known (see backfillWorkspaceSessionPrs) rather than here.
//
// 日本語
// URL 形式はレビューしたリポジトリを示している。そのリポジトリによるゲートは、ここではなく
// gh のページキーが判明した時点で行う（backfillWorkspaceSessionPrs を参照）。
// 【補足】プロンプト 1 件を解析し、PR 番号の言及（mention）と URL 形式（urlForm）を返す。
// コマンドでなければ空オブジェクト `{}`。呼び出し元: liveCommandTargets()、
// collectCommandPrNumbers()。
function parsePrCommand(prompt: string): {
  mention?: CommandMention;
  urlForm?: { number: number; url: string };
} {
  if (prompt.length > PR_COMMAND_MAX_LENGTH) return {};
  const match = PR_COMMAND_PATTERN.exec(prompt);
  if (!match) return {};
  // The pattern's first capture is the closed command alternation.
  // パターンの最初のキャプチャは、閉じたコマンドの選択肢（review か verify-pr のどちらか）。
  const command = match[1] as 'review' | 'verify-pr';
  const bareNumber = match[2];
  if (bareNumber !== undefined) {
    // `\d{1,9}` admits 0; PR 0 does not exist and the sidecar write
    // declines it, so it must never count as a binding.
    // `\d{1,9}` は 0 も許してしまうが、PR 0 は存在せずサイドカー書き込みも拒否するので、
    // バインディングとして数えてはならない。
    if (Number(bareNumber) <= 0) return {};
    // `/review <file-path>` is a documented invocation form, and an
    // extension-less path (`42--notes`) is indistinguishable from a glued
    // flag — so the glued-tail tolerance is /verify-pr's alone, the
    // incident command, which takes no file path. The regex encodes the
    // tail SHAPE; this is the per-command POLICY. The rejection still
    // falls through to URL evidence: before the policy existed the bare
    // alternative failed on these prompts and the alternation bound the
    // URL's PR, and that binding must survive. The fallback is the
    // command-anchored URL arm, not a prompt-wide scan: a URL on a later
    // line or behind a quote was never evidence the alternation could read.
    //
    // 日本語
    // `/review <file-path>` は文書化された呼び出し形式で、拡張子なしのパス（`42--notes`）は
    // くっついたフラグと区別できない——なので、くっついた末尾の許容は、ファイルパスを
    // 取らない、問題の発端となったコマンドである /verify-pr だけのもの。正規表現は末尾の
    // 「形」を表し、これはコマンドごとの「ポリシー」である。拒否しても URL の証拠には
    // フォールスルーする: このポリシーができる前、番号のみの選択肢はこうしたプロンプトで
    // 失敗し、選択肢は URL の PR をバインドしていたので、そのバインディングは残さなければ
    // ならない。フォールバックはプロンプト全体の走査ではなく、コマンド位置に固定した URL の
    // 分岐: 後の行やクォートの後ろの URL は、選択肢が読める証拠であったことは一度もない。
    if (match[1] === 'review' && prompt.charAt(match[0].length) === '-') {
      const urlMatch = PR_COMMAND_URL_PATTERN.exec(prompt);
      if (urlMatch) {
        const urlNumber = Number(urlMatch[2]);
        if (urlNumber > 0) {
          return {
            mention: { number: urlNumber, bare: false, command },
            urlForm: { number: urlNumber, url: urlMatch[1] },
          };
        }
      }
      return {};
    }
    const repoForm = REPO_FORM_PATTERN.exec(prompt)?.[1];
    // The TOKEN decides, not the VALUE: a qualifier this grammar cannot read
    // is still a qualifier, so the number must decline. Comparing the counts
    // keeps the two independent — an unrelated readable `--repo` later in the
    // prompt must not excuse an unreadable one on the command itself — and the
    // empty list keeps the decline countable instead of looking like a prompt
    // that named no PR at all.
    //
    // 日本語
    // 決めるのは「値」ではなく「トークン」: この文法が読めない修飾も修飾には変わりないので、
    // 番号は辞退しなければならない。件数を比較することで両者を独立に保つ——プロンプトの
    // 後ろにある無関係な読める `--repo` が、コマンド自身にある読めないものを免除しては
    // ならない——そして空のリストにすることで、辞退を数えられる状態に保ち、PR を何も
    // 指定しなかったプロンプトのように見えないようにする。
    const flagCount = (prompt.match(REPO_FLAG_PATTERN) ?? []).length;
    const valueCount = (prompt.match(REPO_VALUE_PATTERN) ?? []).length;
    if (valueCount < flagCount) {
      return {
        mention: {
          number: Number(bareNumber),
          bare: true,
          command,
          repoForms: [],
        },
      };
    }
    return {
      mention: {
        number: Number(bareNumber),
        bare: true,
        command,
        ...(repoForm !== undefined ? { repoForms: [repoForm] } : {}),
      },
    };
  }
  const url = match[3];
  const urlNumber = match[4];
  if (url === undefined || urlNumber === undefined) return {};
  const number = Number(urlNumber);
  return number > 0
    ? { mention: { number, bare: false, command }, urlForm: { number, url } }
    : {};
}

/** The single-command shape of {@link collectCommandPrNumbers}. （collectCommandPrNumbers の単一コマンド版。受け付け直後のライブコマンドに使う） */
function liveCommandTargets(prompt: string): {
  mentions: readonly CommandMention[];
  urlForms: ReadonlyArray<{ number: number; url: string }>;
} {
  const parsed = parsePrCommand(prompt);
  return {
    mentions: parsed.mention ? [parsed.mention] : [],
    urlForms: parsed.urlForm ? [parsed.urlForm] : [],
  };
}

// Only the prompt the user typed counts: assistant prose, tool calls, and
// tool results (read_file echoes of fixtures/docs) quote `/review <N>`
// without requesting one, and the parts after the first carry @-imported
// file content whose line-leading examples would forge bindings. The TUI
// expands bundled skills BEFORE recording: the user record's first part is
// the skill body with the typed command appended at its END, so the typed
// `/review <N>` survives only in the `slash_command` system record's
// `rawCommand` — read that when present, falling back to the user record's
// first text part (the daemon-provided prompt path carries no payload).
//
// 日本語
// 数えるのはユーザーが入力したプロンプトだけ: アシスタントの文章、ツール呼び出し、
// ツール結果（フィクスチャやドキュメントを read_file でエコーしたもの）は、要求せずに
// `/review <N>` を引用することがあり、また最初のパート以降には @ でインポートされた
// ファイル内容が入っていて、その行頭の例がバインディングを偽造しかねない。TUI は同梱
// スキルを記録「前」に展開する: ユーザーレコードの最初のパートはスキル本文で、入力された
// コマンドはその「末尾」に付く。そのため入力された `/review <N>` は `slash_command`
// システムレコードの `rawCommand` にしか残らない——存在すればそれを読み、無ければ
// ユーザーレコードの最初のテキストパートにフォールバックする（デーモン経由のプロンプト
// 経路はペイロードを持たない）。
// 【補足】引数 `raw` はトランスクリプト（JSONL: 1 行 1 JSON レコード）の全文。
// 1 行ずつ JSON.parse し、該当レコードからプロンプト文字列を取り出して parsePrCommand() に渡す。
function collectCommandPrNumbers(raw: string): {
  mentions: readonly CommandMention[];
  urlForms: ReadonlyArray<{ number: number; url: string }>;
} {
  const mentions: CommandMention[] = [];
  const mentionByNumber = new Map<number, CommandMention>();
  // A number an unqualified claim (`/review N`) named is THIS workspace's for
  // good: a later `--repo` claim must not overwrite that meaning, or a session
  // that reviewed PR N and then asked about another repo's N would lose the
  // binding it already earned.
  //
  // 日本語
  // 修飾なしの指定（`/review N`）が示した番号は、以後ずっと「この」ワークスペースのもの:
  // 後の `--repo` 指定がその意味を上書きしてはならない。そうしないと、PR N をレビューした
  // 後に別リポジトリの N について尋ねたセッションが、すでに得たバインディングを失ってしまう。
  const ownClaimed = new Set<number>();
  const noteMention = (mention: CommandMention): void => {
    const known = mentionByNumber.get(mention.number);
    if (known) {
      // The position stays with the first mention: it is the cap trim's age
      // proxy. Qualifiers ACCUMULATE — a later `/verify-pr N` naming this
      // workspace's repo must bind after an earlier one named another —
      // unless an unqualified claim already settled the meaning.
      //
      // 日本語
      // 位置は最初の言及のまま: それが上限切り詰めでの古さの代用になる。修飾は「蓄積」する——
      // 先に別のリポジトリを指定した後で、このワークスペースのリポジトリを指定する
      // `/verify-pr N` があればバインドされなければならない——ただし、修飾なしの指定が
      // すでに意味を確定させている場合を除く。
      if (mention.bare) {
        known.bare = true;
        if (mention.repoForms === undefined) {
          ownClaimed.add(mention.number);
          delete known.repoForms;
        } else if (ownClaimed.has(mention.number)) {
          // Settled as this workspace's; the later qualifier changes nothing.
          // このワークスペースのものとして確定済み。後の修飾は何も変えない。
        } else if (mention.repoForms.length > 0) {
          known.repoForms = [
            ...new Set([...(known.repoForms ?? []), ...mention.repoForms]),
          ];
        } else {
          // A qualifier this grammar cannot read: the number is qualified but
          // its repository is unknown, which must stay distinct from "no
          // qualifier at all" so it declines rather than binding this
          // workspace's number.
          //
          // 日本語
          // この文法が読めない修飾: 番号は修飾されているがそのリポジトリは不明。これは
          // 「修飾なし」とは区別したままにしなければならず、このワークスペースの番号を
          // バインドするのではなく辞退する。
          // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。
          known.repoForms ??= [];
        }
      }
      return;
    }
    if (mention.bare && mention.repoForms === undefined) {
      ownClaimed.add(mention.number);
    }
    mentionByNumber.set(mention.number, mention);
    mentions.push(mention);
  };
  const urlForms: Array<{ number: number; url: string }> = [];
  for (const line of raw.split('\n')) {
    if (!line.includes('/review') && !line.includes('/verify-pr')) continue;
    let record: {
      type?: string;
      subtype?: string;
      systemPayload?: { phase?: string; rawCommand?: string };
      message?: {
        parts?: Array<{ text?: string; functionResponse?: unknown }>;
      };
    };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    let prompt: string | undefined;
    if (
      record.type === 'system' &&
      record.subtype === 'slash_command' &&
      record.systemPayload?.phase === 'invocation' &&
      typeof record.systemPayload.rawCommand === 'string'
    ) {
      prompt = record.systemPayload.rawCommand;
    } else if (record.type === 'user') {
      const firstPart = record.message?.parts?.[0];
      if (typeof firstPart?.text === 'string' && !firstPart.functionResponse) {
        prompt = firstPart.text;
      }
    }
    if (prompt === undefined) continue;
    const parsed = parsePrCommand(prompt);
    if (parsed.mention) noteMention(parsed.mention);
    if (parsed.urlForm) urlForms.push(parsed.urlForm);
  }
  return { mentions, urlForms };
}

/**
 * Backfills PR bindings onto a workspace's persisted sessions. Sources, in
 * ascending authority order: `/review` and `/verify-pr` commands the user
 * typed (the session merely looked at that PR), and the worktree slug/branch
 * convention last (the session exists FOR that PR, so it must never be
 * evicted by weaker numbers). Transcript `gh pr create` traces and bare
 * session git branches are deliberately NOT sources: text alone carries no
 * gh-side attribution (a forged binding vector), and the branch source
 * bound the workspace's current-branch PR onto every session (measured
 * pure noise) — on every platform. GitHub workspaces resolve numbers to
 * URLs via one batched `gh pr list --state all` per workspace (repo-gated),
 * else URL forms, else the workspace's git remote web URL.
 * Aone workspaces view each planned number through `a1 repo mr view`
 * (capped per run) — Aone links are never assembled from the remote — and
 * repair the fabricated `<origin>/pull/<N>` bindings the pre-Aone backfill
 * persisted.
 *
 * 日本語
 * ワークスペースの永続化済みセッションに PR バインディングを後から埋める。情報源は
 * 権威（authority）の低い順に: ユーザーが入力した `/review` と `/verify-pr` コマンド
 * （セッションはその PR を見ただけ）、そして最後にワークツリーの slug/ブランチ命名規約
 * （セッションはその PR の「ために」存在するので、より弱い番号によって追い出されては
 * ならない）。トランスクリプト中の `gh pr create` の痕跡やセッションの git ブランチ単体は
 * 意図的に情報源に「しない」: テキストだけでは gh 側の帰属情報が無く（バインディング偽造の
 * 経路になる）、ブランチ情報源はワークスペースの現在ブランチの PR をすべてのセッションに
 * バインドしてしまった（計測の結果ただのノイズ）——どのプラットフォームでも同様。
 * GitHub ワークスペースは、ワークスペースごとに 1 回まとめて実行する
 * `gh pr list --state all`（リポジトリでゲート）で番号を URL に解決し、それが無ければ URL
 * 形式、それも無ければワークスペースの git リモートの Web URL を使う。
 * Aone ワークスペースは計画した各番号を `a1 repo mr view`（実行ごとに上限あり）で参照し——
 * Aone のリンクはリモートから組み立てることはない——Aone 対応前のバックフィルが
 * 永続化してしまった偽の `<origin>/pull/<N>` バインディングを修復する。
 *
 * 【補足】大まかな処理の流れ:
 *  1. 世代ガード確認用の関数と結果オブジェクトを用意し、リモート URL と Aone 判定を取得。
 *  2. 候補セッションを集める（liveCommand 指定時はそのセッションだけ、それ以外は
 *     アクティブ/アーカイブの全セッションのワークツリーサイドカーとトランスクリプトを走査）。
 *  3. プラットフォームごとに番号→URL/状態を解決（GitHub: gh pr list、Aone: mr view）。
 *  4. セッションごとにアーカイブと直列化しつつサイドカーを書き換える。
 * `fetchPullRequests`/`fetchRepoKeys` 引数はテストで差し替えるための依存注入で、
 * デフォルト値として本物の実装を指定している（Java のオーバーロードの代わり）。
 */
export async function backfillWorkspaceSessionPrs(
  runtime: WorkspaceRuntime,
  fetchPullRequests: typeof fetchGitHubPullRequests = fetchGitHubPullRequests,
  fetchRepoKeys: typeof fetchAttributionRepoKeys = fetchAttributionRepoKeys,
  options: SessionPrBackfillOptions = {},
): Promise<SessionPrBackfillWorkspaceResult> {
  // The route snapshots this runtime from the registry and then awaits
  // scans, `gh`, and queued writes; a trust/env replacement or removal
  // closes the generation guard meanwhile, and a retired generation must
  // not run `gh` with its stale env or commit sidecars — the same guard
  // every REST/ACP binding writer asserts around `upsertSessionPr`.
  //
  // 日本語
  // ルートはこのランタイムをレジストリからスナップショットとして取得し、その後スキャン、
  // `gh`、キューに入った書き込みを await する。その間に信頼設定/環境の置き換えや削除が
  // 起きると世代ガード（generation guard）が閉じる。退役した世代が古い環境で `gh` を実行したり
  // サイドカーを書き込んだりしてはならない——REST/ACP のすべてのバインディング書き込み側が
  // `upsertSessionPr` の前後で確認しているのと同じガード。
  // 【補足】await の後で状態が変わりうるのは、Node.js の非同期処理では await のたびに
  // 他の処理が割り込めるため。重要な処理の前で assertGenerationOpen() を呼び直す。
  const assertGenerationOpen = (): void =>
    runtime.generationGuard?.assertOpen();
  const result: SessionPrBackfillWorkspaceResult = {
    workspaceCwd: runtime.workspaceCwd,
    scanned: 0,
    bound: 0,
    written: 0,
    alreadyBound: 0,
    overLimit: 0,
    unresolved: 0,
  };
  const sessionService = createWorkspaceRuntimeSessionService(runtime);
  // One remote lookup per run, before scanning so the /review URL form can
  // repo-gate against it; async so the daemon event loop is never blocked.
  // リモートの取得は実行ごとに 1 回。/review の URL 形式をそれでリポジトリゲートできるよう
  // スキャンの前に行う。デーモンのイベントループを決してブロックしないよう非同期で行う。
  const remote = await fetchRemoteWebUrl(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  const workspaceRepoKey = remote ? repoKeyFromWebUrl(remote) : undefined;
  // Origin-based platform detection, before the scan: on Aone a session
  // holding a sidecar is a candidate even without a source, so the legacy
  // repair below reaches bindings whose worktree sidecar is gone.
  // origin に基づくプラットフォーム判定をスキャンの前に行う: Aone では、サイドカーを持つ
  // セッションは情報源が無くても候補になるので、下のレガシー修復がワークツリーの
  // サイドカーが消えたバインディングにも届く。
  const aoneRepo = await resolveAoneWorkspaceRepo(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  const live = options.liveCommand;
  // The live turn may not have a transcript yet; resolve its archive state
  // best-effort and default to active, matching the shell post-hook.
  // 実行中のターンにはまだトランスクリプトが無いかもしれない。そのアーカイブ状態は
  // ベストエフォートで解決し、シェルのポストフックに合わせてデフォルトは active とする。
  let liveArchiveState: SessionArchiveState = 'active';
  if (live) {
    try {
      if (
        (await sessionService.getSessionLocation(live.sessionId)) === 'archived'
      ) {
        liveArchiveState = 'archived';
      }
    } catch {
      /* best-effort binding （ベストエフォートのバインド。失敗しても active のまま続行する） */
    }
  }
  // 【補足】ステップ 2: 候補セッションの収集。`as const` を付けた配列リテラルは
  // 要素型が 'active' | 'archived' のリテラル型になる（string に広がらない）。
  const candidates: BackfillCandidate[] = [];
  for (const archiveState of ['active', 'archived'] as const) {
    // Tie-safe exhaustive enumeration (see listAllProjectSessionIds): the
    // paged listSessions mtime cursor silently skips sessions tied with a
    // page's last entry, which an all-sessions sweep must never do. A live
    // bind names its own session, so the sweep has nothing else to scan.
    //
    // 日本語
    // 同値（tie）に強い網羅的な列挙（listAllProjectSessionIds を参照）: ページングされた
    // listSessions の mtime カーソルは、ページ最後のエントリと mtime が同じセッションを黙って
    // 飛ばしてしまい、全セッションを対象とする一括処理ではそれは許されない。ライブバインドは
    // 自分自身のセッションを指定するので、他にスキャンするものは無い。
    const sessionIds = live
      ? archiveState === liveArchiveState && isValidSessionId(live.sessionId)
        ? [live.sessionId]
        : []
      : await sessionService.listAllProjectSessionIds(archiveState);
    for (const sessionId of sessionIds) {
      // The id comes verbatim from the transcript's first record, and every
      // sidecar path below embeds it — a traversal id must be rejected
      // before path construction, the same way the sibling sidecar routes
      // gate.
      //
      // 日本語
      // この ID はトランスクリプトの最初のレコードからそのまま取られ、下のサイドカーの
      // パスはすべてそれを埋め込む——パストラバーサル（`../` 等）を含む ID は、兄弟の
      // サイドカールートのゲートと同様に、パスを組み立てる前に拒否しなければならない。
      if (!isValidSessionId(sessionId)) continue;
      result.scanned += 1;
      const dir = path.dirname(
        sessionService.getWorktreeSessionPathForArchiveState(
          sessionId,
          archiveState,
        ),
      );
      let worktree: Awaited<ReturnType<typeof readWorktreeSession>>;
      try {
        worktree = await readWorktreeSession(
          path.join(dir, `${sessionId}.worktree.json`),
        );
      } catch {
        worktree = null;
      }
      // 【補足】ライブコマンドの対象セッションならトランスクリプトを読まず、受け付けた
      // コマンド文字列だけを解析する。それ以外はトランスクリプト全体を読んで解析する。
      // 情報源（言及・規約番号・Aone の既存サイドカー）が何も無ければ候補にしない。
      const liveCandidate = live?.sessionId === sessionId;
      let transcriptRaw = '';
      if (!liveCandidate) {
        try {
          transcriptRaw = await fs.readFile(
            path.join(dir, `${sessionId}.jsonl`),
            'utf8',
          );
        } catch {
          transcriptRaw = '';
        }
      }
      const reviewed =
        liveCandidate && live
          ? liveCommandTargets(live.rawCommand)
          : collectCommandPrNumbers(transcriptRaw);
      const conventionNumber = worktree
        ? parsePrNumberFromWorktree(worktree.slug, worktree.worktreeBranch)
        : undefined;
      const hasSidecar =
        aoneRepo !== undefined &&
        existsSync(
          sessionService.getPrSessionPathForArchiveState(
            sessionId,
            archiveState,
          ),
        );
      if (
        conventionNumber === undefined &&
        reviewed.mentions.length === 0 &&
        !hasSidecar
      ) {
        continue;
      }
      candidates.push({
        sessionId,
        archiveState,
        transcriptPath: path.join(dir, `${sessionId}.jsonl`),
        conventionNumber,
        mentions: reviewed.mentions,
        urlForms: reviewed.urlForms,
      });
    }
  }
  if (candidates.length === 0) return result;

  assertGenerationOpen();
  // 【補足】ステップ 3: 番号→URL/状態の解決テーブルを作る。
  // gh's page is authoritative for everything it lists: `pageUrlByNumber`
  // records every entry BEFORE the repo gate so a fork layout — where gh
  // resolves the PARENT repo for list queries — still attributes a
  // convention number to the parent PR the session exists for. The gated
  // map holds only same-repo entries.
  //
  // 日本語
  // gh のページは、そこに載っているものすべてについて権威を持つ: `pageUrlByNumber` は
  // リポジトリゲートの「前」にすべてのエントリを記録するので、フォーク構成——gh が一覧
  // クエリで「親」リポジトリを解決する——でも、規約番号をセッションが存在する理由である
  // 親の PR に帰属させられる。ゲート済みのマップ（numberToUrl）は同じリポジトリの
  // エントリだけを持つ。
  const numberToUrl = new Map<number, string>();
  const pageUrlByNumber = new Map<number, string>();
  const pageStateByNumber = new Map<number, 'open' | 'merged' | 'closed'>();
  // gh lists one repo per page — the PARENT's in the fork layout. Record
  // its key once: PR URLs always point there in that layout, so
  // `/review <url>` forms naming it are legitimate even though the
  // workspace origin's key is the fork's.
  //
  // 日本語
  // gh はページごとに 1 つのリポジトリを一覧する——フォーク構成では親のもの。そのキーを
  // 1 回だけ記録する: その構成では PR の URL は常に親を指すので、ワークスペースの origin の
  // キーがフォークのものであっても、親を指す `/review <url>` 形式は正当である。
  let pageRepoKey: string | undefined;
  // gh's page may only feed bindings when it lists the workspace's OWN
  // repo or a CONFIRMED fork parent: gh's repo resolution is git-config
  // driven (`gh repo set-default`, remaining remotes), so it can diverge
  // from the workspace repo entirely, and bare numbers resolving through a
  // divergent page would bind a stranger's same-numbered PR. Fail CLOSED
  // when the workspace key is unknown (no resolvable origin): the remote
  // fallback is already disabled in that state.
  //
  // 日本語
  // gh のページがバインディングの材料になってよいのは、ワークスペース「自身」のリポジトリか、
  // 「確認済み」のフォーク親を一覧している場合だけ: gh のリポジトリ解決は git の設定
  // （`gh repo set-default`、残っているリモート）に依存するので、ワークスペースのリポジトリと
  // まったく異なりうる。食い違ったページを通して番号のみを解決すると、他人の同じ番号の PR を
  // バインドしてしまう。ワークスペースのキーが不明（解決できる origin が無い）ときは
  // フェイルクローズ（fail-closed、安全側で拒否）する: その状態ではリモートへの
  // フォールバックもすでに無効になっている。
  let pageMapTrusted = false;
  // Aone only: resolves a planned number's URL through one capped, cached
  // `mr view` — the sole sanctioned source of an Aone MR URL. The view is
  // this repo's own attested read, so its entries feed the trusted page
  // maps (URL, state) and the same-PR identity guard directly.
  //
  // 日本語
  // Aone のみ: 計画した番号の URL を、上限付きでキャッシュされた `mr view` 1 回で解決する——
  // Aone の MR URL の唯一の正式な情報源。この参照はこのリポジトリ自身の裏付けのある
  // 読み取りなので、そのエントリは信頼済みページマップ（URL、状態）と同一 PR 判定の
  // ガードに直接使われる。
  let resolveAoneUrl:
    | ((number: number) => Promise<string | undefined>)
    | undefined;
  // Aone only: recognises the fabricated `<origin>/pull/<N>` URLs the
  // pre-Aone backfill persisted, so the plan can repair them in place.
  // Aone のみ: Aone 対応前のバックフィルが永続化した偽の `<origin>/pull/<N>` URL を認識し、
  // 計画の中でその場で修復できるようにする。
  let isLegacyFabricated:
    | ((url: string, number: number) => boolean)
    | undefined;
  if (aoneRepo) {
    result.platform = 'aone';
    const aoneBackend = options.aoneBackend ?? defaultAoneMrBackend;
    const viewCache = new Map<number, string | undefined>();
    let viewCalls = 0;
    resolveAoneUrl = async (number) => {
      if (viewCache.has(number)) return viewCache.get(number);
      let url: string | undefined;
      if (viewCalls < AONE_MAX_MR_VIEW_CALLS_PER_RUN) {
        viewCalls += 1;
        try {
          const view = await aoneBackend.view(aoneRepo.repoPath, number);
          url = view.url;
          numberToUrl.set(number, url);
          pageUrlByNumber.set(number, url);
          pageStateByNumber.set(number, view.state);
        } catch {
          url = undefined;
        }
      }
      viewCache.set(number, url);
      return url;
    };
    pageMapTrusted = true;
    // Such an entry can never match a real detailUrl — its state would
    // stay frozen, and it would spend one view call per refresh sweep,
    // forever. Detect exactly that shape; any other URL keeps its
    // foreign-repo protection.
    //
    // 日本語
    // そうしたエントリは本物の detailUrl とは決して一致しない——その状態は凍結されたまま
    // になり、更新の一括処理のたびに参照呼び出しを 1 回ずつ永遠に消費してしまう。
    // まさにその形だけを検出し、それ以外の URL は他リポジトリ保護をそのまま維持する。
    isLegacyFabricated = (url, number) =>
      remote !== undefined &&
      canonicalSessionPrUrl(url) ===
        canonicalSessionPrUrl(`${remote}/pull/${number}`);
  } else {
    result.platform = 'github';
  }
  const prs = aoneRepo
    ? undefined
    : await fetchPullRequests(runtime.workspaceCwd, runtime.env.effectiveEnv, {
        state: 'all',
        limit: 500,
        slim: true,
      });
  if (prs) result.ghAvailable = prs.kind === 'ok';
  if (prs?.kind === 'ok') {
    for (const pr of prs.pullRequests) {
      // The sidecar snapshot has no 'draft' variant — a draft is still open.
      // サイドカーのスナップショットには 'draft' という値が無い——ドラフトも open として扱う。
      const state = pr.state === 'draft' ? 'open' : pr.state;
      pageUrlByNumber.set(pr.number, pr.url);
      pageStateByNumber.set(pr.number, state);
      pageRepoKey ??= repoKeyFromWebUrl(pr.url);
      if (
        workspaceRepoKey === undefined ||
        repoKeyFromWebUrl(pr.url) !== workspaceRepoKey
      ) {
        continue;
      }
      numberToUrl.set(pr.number, pr.url);
    }
    if (pageRepoKey !== undefined) {
      if (workspaceRepoKey !== undefined && pageRepoKey === workspaceRepoKey) {
        pageMapTrusted = true;
      } else {
        // Fork layout: gh lists the PARENT repo's PRs from a fork checkout.
        // Trust the page only when gh's OWN resolution names the workspace
        // repo AND the page is that repo's fork parent — a resolution
        // diverged elsewhere (`gh repo set-default`) would otherwise feed a
        // stranger's PRs into bindings; an unrelated page fails closed.
        //
        // 日本語
        // フォーク構成: gh はフォークのチェックアウトから「親」リポジトリの PR を一覧する。
        // gh「自身」の解決がワークスペースのリポジトリを指し、かつページがそのリポジトリの
        // フォーク親である場合にだけページを信頼する——別の場所に食い違った解決
        // （`gh repo set-default`）だと他人の PR をバインディングに流し込んでしまうため。
        // 無関係なページはフェイルクローズする。
        const { resolved, parent } = await fetchRepoKeys(
          runtime.workspaceCwd,
          runtime.env.effectiveEnv,
        );
        pageMapTrusted =
          workspaceRepoKey !== undefined &&
          resolved === workspaceRepoKey &&
          parent === pageRepoKey;
      }
    }
  }

  // `/review <url>` names the repo it reviewed: accept the workspace's own
  // key OR the repo gh's page actually resolved to (the fork layout's
  // parent); a third repo's PR must never bind into this workspace.
  //
  // 日本語
  // `/review <url>` はレビューしたリポジトリを示す: ワークスペース自身のキーか、gh のページが
  // 実際に解決したリポジトリ（フォーク構成の親）のキーを受け入れる。第三のリポジトリの PR を
  // このワークスペースにバインドしてはならない。
  const allowedRepoKeys = new Set<string>();
  if (workspaceRepoKey !== undefined) allowedRepoKeys.add(workspaceRepoKey);
  if (pageRepoKey !== undefined) allowedRepoKeys.add(pageRepoKey);
  // The keys under which a form names THE SAME PR as a bare `/review N` or
  // the `pr-<N>` convention — this repo's PR N: the workspace itself, and
  // the page only while it is trusted (the confirmed fork parent). A form
  // from a divergent page's repo passes the gate for its OWN binding (the
  // user reviewed that PR), but its URL must never be lent to a bare or
  // convention number: that would bind a stranger's same-numbered PR onto
  // the session that exists for this repo's PR N.
  //
  // 日本語
  // ある形式が、番号のみの `/review N` や `pr-<N>` 規約と「同じ PR」——このリポジトリの
  // PR N——を指すとみなせるキー: ワークスペース自身と、信頼されている間（確認済みの
  // フォーク親）だけのページ。食い違ったページのリポジトリからの形式は、それ「自身」の
  // バインディングについてはゲートを通る（ユーザーはその PR をレビューした）が、その URL を
  // 番号のみや規約の番号に貸してはならない: そうすると、このリポジトリの PR N のために
  // 存在するセッションに、他人の同じ番号の PR をバインドしてしまう。
  const sameRepoKeys = new Set<string>();
  if (workspaceRepoKey !== undefined) sameRepoKeys.add(workspaceRepoKey);
  if (pageMapTrusted && pageRepoKey !== undefined) {
    sameRepoKeys.add(pageRepoKey);
  }
  // `/verify-pr --repo <owner>/<repo>` is gh's `[HOST/]OWNER/REPO` form. The
  // comparison runs on the qualifier, against the workspace's FULL origin
  // path: `repoKeyFromWebUrl` keeps only two path segments, so a nested group
  // (`group/sub/cli`) collapses to `sub/cli` and the collapsed key cannot tell
  // the only correct spelling from a sibling project or from a bare group.
  // Segments and hosts normalize through the shared review helpers; the keys
  // stay exactly as their source built them.
  //
  // 日本語
  // `/verify-pr --repo <owner>/<repo>` は gh の `[HOST/]OWNER/REPO` 形式。比較は修飾の値に
  // 対して、ワークスペースの origin の「完全な」パスと行う: `repoKeyFromWebUrl` はパスの
  // 2 セグメントしか残さないので、ネストしたグループ（`group/sub/cli`）は `sub/cli` に
  // つぶれ、つぶれたキーでは唯一正しい表記と兄弟プロジェクトや単なるグループとを
  // 区別できない。セグメントとホストは共有のレビュー用ヘルパーで正規化し、キー自体は
  // 元の作り方のまま保つ。
  // 【補足】repoSegments(): `--repo` の値（URL、scp 形式、`owner/repo` 等）を
  // `{ host?, path[] }` に分解する。分解できなければ undefined。
  const repoSegments = (
    form: string,
  ): { host?: string; path: string[] } | undefined => {
    let v = form.trim().replace(/^["']|["']$/g, '');
    v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    v = v.replace(/^[^@/\s]+@/, '');
    // scp syntax `host:group/...`; a port keeps its colon.
    // scp 形式 `host:group/...` をスラッシュ区切りに直す。ポート番号のコロンはそのまま残す。
    v = v.replace(/^([^/:@\s]+):(?!\d+\/)/, '$1/');
    v = v.replace(/[.,;]+$/, '').replace(/\/+$/, '');
    const parts = v.split('/').filter(Boolean);
    if (parts.length < 2) return undefined;
    // A first segment carrying a dot or a colon is read as a HOST. That makes
    // a nested group whose first segment contains a dot (`a.b/c`) indistinguish-
    // able from `host/owner`: nothing in gh's `[HOST/]OWNER/REPO` shape tells
    // them apart. The host reading wins, which leaves one path segment, so such
    // a qualifier declines — the safe side, and the reason this is a decision
    // rather than a spelling to patch.
    //
    // 日本語
    // ドットかコロンを含む最初のセグメントは「ホスト」として読む。そのため、最初の
    // セグメントにドットを含むネストしたグループ（`a.b/c`）は `host/owner` と区別できない:
    // gh の `[HOST/]OWNER/REPO` の形にはそれらを見分ける手がかりが無い。ホストとしての解釈が
    // 勝ち、パスのセグメントは 1 つしか残らないので、そうした修飾は辞退される——安全側であり、
    // これが表記を修正すべき問題ではなく「設計判断」である理由である。
    if (/[.:]/.test(parts[0])) {
      const path = parts.slice(1).map(normalizeSegment);
      return path.length >= 2 ? { host: parts[0], path } : undefined;
    }
    return { path: parts.map(normalizeSegment) };
  };
  const ownedIdentities: Array<{ host?: string; path: string[] }> = [];
  if (remote !== undefined) {
    try {
      const url = new URL(remote);
      const path = url.pathname
        .split('/')
        .filter(Boolean)
        .map(normalizeSegment);
      if (path.length >= 2) ownedIdentities.push({ host: url.host, path });
    } catch {
      // An unparseable remote leaves the workspace identity unknown, which
      // fails closed: a qualifier can match nothing.
      // 解析できないリモートではワークスペースの識別情報が不明のままになり、フェイルクローズ
      // する: どの修飾も一致しない。
    }
  }
  if (pageMapTrusted && pageRepoKey !== undefined) {
    const [host, owner, repo] = pageRepoKey.split('/');
    if (owner !== undefined && repo !== undefined) {
      ownedIdentities.push({ host, path: [owner, repo] });
    }
  }
  // One comparison for the two questions this file asks of a repository name:
  // whether a `--repo` qualifier names this workspace, and whether a resolved
  // PR URL landed in the repository the qualifier named. Paths must be equal
  // segment for segment — a suffix comparison would admit `sub/cli` (or
  // `host/sub/cli`) for `host/group/sub/cli`, a different project. A spelled
  // host is compared through the shared host equivalence, which normalizes
  // case and a `:port`, and is `www.`-insensitive here.
  //
  // 日本語
  // このファイルがリポジトリ名について問う 2 つの問い——`--repo` 修飾がこのワークスペースを
  // 指すか、そして解決された PR URL が修飾の指すリポジトリに属するか——を 1 つの比較で扱う。
  // パスはセグメント単位で完全一致しなければならない——接尾辞の比較だと、
  // `host/group/sub/cli` に対して別プロジェクトの `sub/cli`（や `host/sub/cli`）を
  // 受け入れてしまう。明記されたホストは共有のホスト同値判定で比較し、それは大文字小文字と
  // `:port` を正規化し、ここでは `www.` の有無を区別しない。
  const hostKey = (host: string): string => host.replace(/^www\./i, '');
  const segmentsMatch = (
    form: { host?: string; path: string[] },
    identity: { host?: string; path: string[] },
  ): boolean => {
    if (form.host !== undefined) {
      if (identity.host === undefined) return false;
      if (!hostsEquivalent(hostKey(form.host), hostKey(identity.host))) {
        return false;
      }
    }
    if (form.path.length !== identity.path.length) return false;
    return form.path.every(
      (segment, index) => segment === identity.path[index],
    );
  };
  /** The repository a PR URL belongs to: host plus the path above its PR/MR id. （PR URL が属するリポジトリ: ホストと、PR/MR の ID より上のパス） */
  const identityFromUrl = (
    prUrl: string,
  ): { host: string; path: string[] } | undefined => {
    try {
      const parsed = new URL(prUrl);
      // Strip the PR/MR route from the END: a repository may legitimately be
      // named `pull` (`/o/pull/pull/77`), so the first matching segment is not
      // the marker.
      // PR/MR のルート部分は「末尾」から取り除く: リポジトリ名が正当に `pull` である
      // こともある（`/o/pull/pull/77`）ので、最初に一致したセグメントが目印とは限らない。
      const route = /\/(?:pull|merge_requests|codereview)\/[^/]+\/?$/.exec(
        parsed.pathname,
      );
      const repoPath = (
        route
          ? parsed.pathname.slice(0, route.index).replace(/\/-$/, '')
          : parsed.pathname
      )
        .split('/')
        .filter(Boolean)
        .map(normalizeSegment);
      return repoPath.length >= 2
        ? { host: parsed.host, path: repoPath }
        : undefined;
    } catch {
      return undefined;
    }
  };
  // 【補足】`--repo` の値がこのワークスペース（またはその信頼済みフォーク親）を指すか。
  const repoFormMatches = (repoForm: string): boolean => {
    const form = repoSegments(repoForm);
    if (form === undefined) return false;
    return ownedIdentities.some((identity) => segmentsMatch(form, identity));
  };

  // 【補足】ステップ 4: 候補セッションごとに「バインドすべき番号の計画（plan）」を立て、
  // URL を解決し、サイドカーに書き込む。
  for (const candidate of candidates) {
    // The live command names one session; the commit below uses this to
    // decide whether a missing transcript is a brand-new turn or a deleted
    // session, and to re-resolve its location under the lane.
    //
    // 日本語
    // ライブコマンドは 1 つのセッションを指す。下の書き込み処理はこれを使って、
    // トランスクリプトが無いのが新しいターンだからなのか削除されたセッションだからなのかを
    // 判断し、レーン（lane）内でその場所を再解決する。
    const liveCandidate = live?.sessionId === candidate.sessionId;
    // Insert in ASCENDING authority so the strongest bindings survive the
    // sidecar's tail cap: reviewed first (the session merely looked at that
    // PR), and the worktree convention last (the session exists FOR that
    // PR, so it must never be evicted by weaker numbers). Reviewed numbers
    // keep TRANSCRIPT order across bare and url forms: the trim tie-breaks
    // same-rank plan members by plan position as the age proxy, mirroring
    // the sidecar cap's list-order tie-break.
    // `/review <url>` forms name their PR's URL explicitly — bind the named
    // URL itself instead of re-resolving the bare number, which could land
    // another repo's same-numbered PR. Only forms that PASS the repo gate
    // AND the sidecar's url shape check may supply a number at all: the
    // transcript is user-controlled text, the capture is unbounded, and
    // the reader fails the WHOLE sidecar closed on one over-long or
    // control-character url — persisting it would wipe every binding and
    // re-poison on each run.
    // On Aone the capture (`/pull/<N>`) can only ever match the fabricated
    // `<origin>/pull/<N>` shape the pre-Aone backfill persisted (real MR
    // links are `…/codereview/<id>`), so a form is admitted only when it
    // is exactly this workspace's own fabricated shape — a FULL-path
    // comparison, because the two-segment repo key collapses nested groups
    // and would let a sibling project's form through — and it supplies
    // the NUMBER only: the URL always comes from `mr view`.
    //
    // 日本語
    // 権威の「低い順」に挿入するので、最も強いバインディングがサイドカーの末尾上限を
    // 生き残る: レビューしたものが先（セッションはその PR を見ただけ）、ワークツリー規約が最後
    // （セッションはその PR の「ために」存在するので、より弱い番号に追い出されてはならない）。
    // レビューした番号は番号のみと URL 形式をまたいで「トランスクリプト順」を保つ: 切り詰めは
    // 同順位の計画メンバーを計画内の位置（古さの代用）で決着させ、サイドカー上限の
    // リスト順による決着と一致させるため。
    // `/review <url>` 形式は PR の URL を明示している——番号のみを再解決すると別リポジトリの
    // 同じ番号の PR に行き着きかねないので、指定された URL そのものをバインドする。番号を
    // 供給してよいのは、リポジトリゲート「と」サイドカーの URL 形状チェックの両方を通過した
    // 形式だけ: トランスクリプトはユーザーが制御するテキストで、キャプチャには長さ制限が無く、
    // 読み取り側は長すぎる URL や制御文字を含む URL が 1 つあるだけでサイドカー「全体」を
    // フェイルクローズする——それを永続化すると全バインディングが消え、実行のたびに
    // 再び汚染されてしまう。
    // Aone ではキャプチャ（`/pull/<N>`）は Aone 対応前のバックフィルが永続化した偽の
    // `<origin>/pull/<N>` 形状にしか一致しえない（本物の MR リンクは `…/codereview/<id>`）。
    // そのため、形式はこのワークスペース自身の偽の形状と完全に一致する場合だけ受け入れ——
    // 2 セグメントのリポジトリキーはネストしたグループをつぶして兄弟プロジェクトの形式を
    // 通してしまうので「完全な」パスで比較する——供給するのは「番号」だけで、URL は常に
    // `mr view` から得る。
    const formUrlByNumber = new Map<number, string>();
    for (const form of candidate.urlForms) {
      if (!isValidSessionPrUrl(form.url)) continue;
      if (isLegacyFabricated) {
        if (isLegacyFabricated(form.url, form.number)) {
          formUrlByNumber.set(form.number, form.url);
        } else {
          // Aone-only: a form that is not this workspace's fabricated shape
          // names a different repository (real MR links are `…/codereview/
          // <id>`), so it is a decline for the same reason a GitHub form from
          // another repo is.
          // Aone のみ: このワークスペースの偽の形状ではない形式は別のリポジトリを指している
          // （本物の MR リンクは `…/codereview/<id>`）ので、GitHub で別リポジトリの形式を
          // 辞退するのと同じ理由で辞退として数える。
          result.repoDeclined = (result.repoDeclined ?? 0) + 1;
        }
        continue;
      }
      const repoKey = repoKeyFromWebUrl(form.url);
      if (repoKey !== undefined && allowedRepoKeys.has(repoKey)) {
        formUrlByNumber.set(form.number, form.url);
      } else {
        // A url form naming another repository: declined, not unresolved.
        // 別のリポジトリを指す URL 形式: 「未解決」ではなく「辞退」として数える。
        result.repoDeclined = (result.repoDeclined ?? 0) + 1;
      }
    }
    const numbers: number[] = [];
    // A bare number names this workspace's PR N unless EVERY `/verify-pr
    // --repo` claim on it names another repository: one claim on this
    // workspace's own repo (or the page's trusted fork parent) is enough, so
    // a later correct spelling is not lost to an earlier foreign one.
    //
    // 日本語
    // 番号のみの言及は、その番号に対する `/verify-pr --repo` 指定の「すべて」が別リポジトリを
    // 指す場合を除き、このワークスペースの PR N を指す: このワークスペース自身のリポジトリ
    // （またはページの信頼済みフォーク親）を指す指定が 1 つあれば十分なので、後から正しく
    // 書かれた指定が、先の他リポジトリの指定によって失われることはない。
    const ownsBareNumber = (mention: CommandMention): boolean =>
      mention.bare &&
      (mention.repoForms === undefined ||
        mention.repoForms.some((form) => repoFormMatches(form)));
    for (const mention of candidate.mentions) {
      // A number mentioned ONLY through url forms is planned only when a
      // form passed the gate; a bare mention names this repo's PR N and
      // plans regardless.
      // URL 形式を通じて「だけ」言及された番号は、形式がゲートを通過した場合にだけ計画に入る。
      // 番号のみの言及はこのリポジトリの PR N を指すので、無条件に計画に入る。
      const owned = ownsBareNumber(mention);
      const plannedByForm = formUrlByNumber.has(mention.number);
      if (!owned && mention.bare) {
        // Counted even when a form still supplies the number: the BARE claim
        // was declined, and a zero-`bound` run caused by that must be
        // distinguishable from a silent miss.
        // 形式がまだ番号を供給する場合でも数える: 「番号のみ」の指定は辞退されたのであり、
        // それが原因で `bound` が 0 になった実行は、黙って取りこぼした場合と区別できなければならない。
        result.repoDeclined = (result.repoDeclined ?? 0) + 1;
      }
      if (owned || plannedByForm) numbers.push(mention.number);
    }
    // Numbers named as THIS repo's PR N (bare or convention): a form may
    // lend such a number its URL only when it names the same PR.
    // 「この」リポジトリの PR N として指定された番号（番号のみ、または規約）: 形式がその番号に
    // URL を貸してよいのは、同じ PR を指す場合だけ。
    const namedAsOwn = new Set<number>(
      candidate.mentions
        .filter(ownsBareNumber)
        .map((mention) => mention.number),
    );
    if (candidate.conventionNumber !== undefined) {
      namedAsOwn.add(candidate.conventionNumber);
    }
    const lendableFormUrl = (number: number): string | undefined => {
      // Aone links are never assembled: a form never supplies a URL there.
      // Aone のリンクは決して組み立てない: そこでは形式が URL を供給することはない。
      if (resolveAoneUrl) return undefined;
      const url = formUrlByNumber.get(number);
      if (url === undefined || !namedAsOwn.has(number)) return url;
      const key = repoKeyFromWebUrl(url);
      return key !== undefined && sameRepoKeys.has(key) ? url : undefined;
    };
    // 【補足】規約番号は必ず計画の末尾（最も強い位置）に移動する。
    if (candidate.conventionNumber !== undefined) {
      const conventionNumber = candidate.conventionNumber;
      const rest = numbers.filter((n) => n !== conventionNumber);
      numbers.length = 0;
      numbers.push(...rest, conventionNumber);
    }
    // Numbers whose meaning is ONLY qualified — no unqualified claim, no
    // convention, no url form. The resolver's page and remote fallbacks can
    // point at the other side of a fork, which is a different PR with the same
    // number, so their resolved URL has to land in a repository the user
    // named.
    //
    // 日本語
    // 意味が修飾「だけ」で決まる番号——修飾なしの指定も、規約も、URL 形式も無い。リゾルバーの
    // ページやリモートへのフォールバックはフォークの反対側（同じ番号の別の PR）を指しうるので、
    // 解決された URL はユーザーが指定したリポジトリに属していなければならない。
    const qualifiedForms = new Map<number, string[]>();
    for (const mention of candidate.mentions) {
      if (mention.repoForms === undefined) continue;
      qualifiedForms.set(mention.number, [
        ...(qualifiedForms.get(mention.number) ?? []),
        ...mention.repoForms,
      ]);
    }
    const urlMatchesQualifier = (prUrl: string, forms: string[]): boolean => {
      const identity = identityFromUrl(prUrl);
      if (identity === undefined) return false;
      return forms.some((form) => {
        const parsed = repoSegments(form);
        return parsed !== undefined && segmentsMatch(parsed, identity);
      });
    };
    // The legacy-repair pass below must stay reachable for a session with
    // nothing planned this run, so only the GitHub path — which has no
    // repairs — skips on empty numbers before reading the sidecar.
    // 下のレガシー修復処理は、今回何も計画されていないセッションでも到達できなければならない。
    // そのため、修復の無い GitHub の経路だけが、サイドカーを読む前に番号が空ならスキップする。
    if (numbers.length === 0 && !isLegacyFabricated) continue;
    // Re-resolve the session's CURRENT archive state immediately before the
    // snapshot read and locked write: an archive/restore transition landing
    // during the scan and gh window above must not strand the new bindings
    // in the wrong state's chats dir. A location that cannot be determined
    // keeps the enumerated state.
    //
    // 日本語
    // スナップショットの読み取りとロック付き書き込みの直前に、セッションの「現在の」
    // アーカイブ状態を再解決する: 上のスキャンや gh 実行の間にアーカイブ/復元が起きても、
    // 新しいバインディングを誤った状態の chats ディレクトリに置き去りにしてはならない。
    // 場所が判断できない場合は列挙時の状態を使う。
    let archiveState = candidate.archiveState;
    try {
      const location = await sessionService.getSessionLocation(
        candidate.sessionId,
      );
      if (location === 'active' || location === 'archived') {
        archiveState = location;
      }
    } catch {
      // Best-effort backfill: keep the enumerated state.
      // ベストエフォートのバックフィル: 列挙時の状態を使う。
    }
    const prPath = sessionService.getPrSessionPathForArchiveState(
      candidate.sessionId,
      archiveState,
    );
    // The transcript moves with an archive transition; the write-time
    // existence guard must check the re-resolved location, not the
    // enumerated one.
    // トランスクリプトはアーカイブ遷移に伴って移動する。書き込み時の存在確認ガードは、
    // 列挙時ではなく再解決した場所を確認しなければならない。
    const transcriptPath = path.join(
      path.dirname(prPath),
      `${candidate.sessionId}.jsonl`,
    );
    // Captured before the snapshot read: an entry committed while this run
    // is in flight is newer than the plan and must not be trimmed by it.
    // スナップショット読み取りの前に記録する: この実行の途中で書き込まれたエントリは
    // 計画より新しいので、計画によって切り詰められてはならない。
    const snapshotAt = new Date().toISOString();
    let existing: Awaited<ReturnType<typeof readSessionPrs>>;
    try {
      existing = await readSessionPrs(prPath);
    } catch {
      existing = null;
    }
    // Repair legacy fabricated bindings (Aone only): re-resolve their
    // numbers through the same capped view path. Successfully viewed ones
    // are rewritten in the commit below (keeping their createdAt and
    // provenance); failed ones stay as they are and the next run retries.
    //
    // 日本語
    // レガシーの偽バインディングを修復する（Aone のみ）: その番号を同じ上限付きの参照経路で
    // 再解決する。参照に成功したものは下の書き込みで書き換え（createdAt と由来は保持）、
    // 失敗したものはそのまま残して次回の実行で再試行する。
    const repairs = new Map<
      number,
      { url: string; state: SessionPr['state'] | undefined }
    >();
    if (isLegacyFabricated && resolveAoneUrl && existing) {
      for (const entry of existing) {
        if (!isLegacyFabricated(entry.url, entry.number)) continue;
        const url = await resolveAoneUrl(entry.number);
        if (url === undefined) continue;
        repairs.set(entry.number, {
          url,
          state: pageStateByNumber.get(entry.number),
        });
      }
    }
    if (numbers.length === 0 && repairs.size === 0) continue;
    const existingNumbers = new Set((existing ?? []).map((pr) => pr.number));
    // A live bind names only the current command, so the sweep's
    // transcript-order plan does not carry the session's older review
    // bindings. Without them in the plan, every older review counts as a
    // foreign occupant and a full sidecar leaves zero slots for the new
    // review. Include them as evictable occupants — only `review`
    // provenance; create/worktree and pre-provenance entries keep their
    // slots — ordered oldest-first, so the cap trims the oldest review and
    // the new command survives.
    //
    // 日本語
    // ライブバインドは現在のコマンドしか指定しないので、一括処理のトランスクリプト順の計画には
    // セッションの古いレビューのバインディングが含まれない。それらが計画に無いと、古いレビューは
    // すべて「外部の占有者」として数えられ、満杯のサイドカーには新しいレビュー用の空きが
    // 1 つも残らない。そこで、それらを追い出し可能な占有者として含める——`review` 由来の
    // ものだけ。create/worktree 由来や由来情報が付く前のエントリは枠を保持する——古い順に
    // 並べるので、上限は最も古いレビューを切り詰め、新しいコマンドが生き残る。
    const liveEvictableNumbers =
      options.liveCommand === undefined
        ? []
        : (existing ?? [])
            .filter(
              (entry) =>
                entry.source === 'review' &&
                !numbers.includes(entry.number) &&
                entry.createdAt < snapshotAt,
            )
            .map((entry) => entry.number);
    const urls = new Map<number, string>();
    const states = new Map<number, SessionPr['state']>();
    // 【補足】URL 解決の優先順位: (1) リポジトリゲート済みの gh ページ → (2) 貸し出し可能な
    // URL 形式 → (3) 信頼済みページ（フォーク親）→ (4) Aone なら mr view、GitHub なら
    // リモート URL から `<remote>/pull/<N>` を組み立てる。
    for (const number of numbers) {
      if (existingNumbers.has(number)) continue;
      let url = numberToUrl.get(number);
      if (url === undefined) url = lendableFormUrl(number);
      if (url === undefined && pageMapTrusted) {
        url = pageUrlByNumber.get(number);
      }
      if (url === undefined) {
        if (resolveAoneUrl) {
          // Aone links are never assembled: a number the view budget or
          // the platform declines stays unresolved for the next run.
          // Aone のリンクは決して組み立てない: 参照予算やプラットフォームに断られた番号は
          // 未解決のまま次回の実行に回す。
          url = await resolveAoneUrl(number);
        } else if (remote !== undefined) {
          // Fork layout: the RELATED page (confirmed fork parent) is
          // preferred over a synthesized fork URL (forks host no PRs; the
          // link would 404). Only a number the page lacks entirely falls
          // back to the workspace remote (gh unavailable, divergent page,
          // or outside the list window) — a bare reviewed number names
          // this repo's PR N.
          //
          // 日本語
          // フォーク構成: 関連するページ（確認済みのフォーク親）を、合成したフォークの URL
          // より優先する（フォークには PR が無く、そのリンクは 404 になる）。ページにまったく
          // 無い番号（gh が使えない、ページが食い違っている、一覧の範囲外）だけが
          // ワークスペースのリモートにフォールバックする——レビューされた番号のみの言及は
          // このリポジトリの PR N を指すため。
          url = `${remote}/pull/${number}`;
        }
      }
      // Every url source is checked once here: a remote-derived url can
      // exceed the bound too (an absurd origin), and the sidecar writer
      // declines what the reader would reject.
      // URL のすべての情報源をここで 1 回だけ検査する: リモートから導出した URL も上限を
      // 超えうる（とんでもない origin の場合）し、サイドカーの書き込み側は読み取り側が
      // 拒否するものを辞退する。
      if (url === undefined || !isValidSessionPrUrl(url)) {
        result.unresolved += 1;
        continue;
      }
      // A number named only through `--repo` must bind in the repository the
      // user named. `me/fork` beside a trusted parent page resolves to the
      // parent's same-numbered PR, and `parent/repo` for a number the page
      // lacks falls back to the fork's — both are different PRs, so the URL is
      // declined rather than substituted. A url form names its own repository
      // explicitly and is not gated here.
      //
      // 日本語
      // `--repo` を通じてだけ指定された番号は、ユーザーが指定したリポジトリでバインドしなければ
      // ならない。信頼済みの親ページがあるときの `me/fork` は親の同じ番号の PR に解決され、
      // ページに無い番号に対する `parent/repo` はフォークのものにフォールバックする——どちらも
      // 別の PR なので、URL を差し替えるのではなく辞退する。URL 形式は自身のリポジトリを
      // 明示しているので、ここではゲートしない。
      const forms = qualifiedForms.get(number);
      if (
        number !== candidate.conventionNumber &&
        forms !== undefined &&
        forms.length > 0 &&
        !formUrlByNumber.has(number) &&
        !urlMatchesQualifier(url, forms)
      ) {
        result.repoDeclined = (result.repoDeclined ?? 0) + 1;
        continue;
      }
      urls.set(number, url);
      // The page's state belongs to the page's OWN url for the number: a
      // `/review <url>` form that resolved another repo's URL (the fork
      // layout) must not pair with the page repo's same-numbered PR — a
      // DIFFERENT PR whose terminal state would poison this binding.
      // ページの状態は、その番号に対するページ「自身」の URL のもの: 別リポジトリの URL に
      // 解決された `/review <url>` 形式（フォーク構成）を、ページのリポジトリの同じ番号の
      // PR と組み合わせてはならない——それは「別の」PR で、その終了状態（merged/closed）が
      // このバインディングを汚染してしまう。
      const state =
        pageMapTrusted && pageUrlByNumber.get(number) === url
          ? pageStateByNumber.get(number)
          : undefined;
      if (state !== undefined) states.set(number, state);
    }
    // The cap is shared with entries this run did not resolve and cannot
    // re-resolve (dialog-created bindings, PRs that fell out of the gh
    // window): they take their slots first, and the resolved numbers are
    // trimmed around them, counting the displaced in overLimit. The plan is
    // finalized inside the mutation queue, against the freshest list, so a
    // binding that lands between the snapshot read and this write is never
    // dropped and the slots are recomputed around it; sequential capped
    // upserts instead cascaded evictions through the list.
    //
    // 日本語
    // 上限枠は、この実行が解決しなかった・再解決できないエントリ（ダイアログで作成された
    // バインディング、gh の一覧範囲から外れた PR）と共有される: それらが先に枠を取り、
    // 解決済みの番号はその周りで切り詰められ、押し出されたものは overLimit に数える。計画は
    // 変更キュー（mutation queue）の中で最新のリストに対して確定するので、スナップショット
    // 読み取りからこの書き込みまでの間に追加されたバインディングが捨てられることはなく、
    // 枠はそれを考慮して再計算される。以前のように上限付きの upsert を順に行うと、追い出しが
    // リスト全体に連鎖してしまった。
    // 【補足】droppable = この計画が「入れ替えてよい」番号の集合（計画内の番号のうち、既存の
    // サイドカーにあるもの・今回 URL を解決できたもの、およびライブバインド時の古いレビュー）。
    const droppable = new Set(
      numbers.filter(
        (number) => existingNumbers.has(number) || urls.has(number),
      ),
    );
    for (const number of liveEvictableNumbers) droppable.add(number);
    const createdAt = new Date().toISOString();
    let added = 0;
    // A closed generation is a whole-run condition, not a per-session write
    // failure: surface it to the route (which reports the workspace as
    // failed) instead of miscounting it in writeErrors.
    // 世代が閉じたことは、セッション単位の書き込み失敗ではなく実行全体の状態: writeErrors に
    // 誤って数えるのではなく、ルートに伝える（ルートはそのワークスペースを失敗として報告する）。
    assertGenerationOpen();
    // 【補足】commit: サイドカーへの実際の書き込み処理。後でアーカイブコーディネーターの
    // レーン（lane）内で実行され、同じセッションのアーカイブ/削除と直列化される。
    const commit = async (): Promise<void> => {
      // The shared lane excludes transitions that are IN FLIGHT, but one may
      // have completed between the pre-lane location/snapshot and this
      // commit. A live bind re-resolves under the lane and writes where the
      // session is NOW: a deleted session must not resurrect its sidecar, and
      // an archived one must not have its binding stranded in the active
      // directory. The sweep keeps its pre-lane path on purpose: a session
      // that moved mid-scan is re-bound by a later sweep from its new
      // transcript, and writing here would leave a stray sidecar.
      //
      // 日本語
      // 共有レーンは「進行中の」遷移を排除するが、レーンに入る前の場所/スナップショット取得から
      // この書き込みまでの間に、遷移が完了している可能性はある。ライブバインドはレーン内で
      // 再解決し、セッションが「今」ある場所に書き込む: 削除されたセッションのサイドカーを
      // 復活させてはならず、アーカイブされたセッションのバインディングをアクティブ側の
      // ディレクトリに置き去りにしてもならない。一括処理は意図的にレーン前のパスを使う:
      // スキャン中に移動したセッションは後の一括処理で新しいトランスクリプトから再バインド
      // されるので、ここで書き込むと迷子のサイドカーが残ってしまう。
      let commitPrPath = prPath;
      if (liveCandidate) {
        let location: SessionArchiveState | 'conflict' | undefined = undefined;
        try {
          location = await sessionService.getSessionLocation(
            candidate.sessionId,
          );
        } catch {
          // An unknown location cannot be written safely: do not assume
          // active and resurrect metadata under the wrong state.
          // 場所が不明なら安全に書き込めない: active だと仮定して誤った状態の下に
          // メタデータを復活させてはならない。
          return;
        }
        if (location === 'active' || location === 'archived') {
          commitPrPath = sessionService.getPrSessionPathForArchiveState(
            candidate.sessionId,
            location,
          );
        } else {
          if (location === 'conflict') return;
          // No transcript in either state. A session the bridge still owns is
          // a brand-new turn whose transcript has not been written yet; one
          // the bridge no longer knows was deleted and must not be
          // resurrected. Any throw means liveness cannot be proven; skip.
          // どちらの状態にもトランスクリプトが無い。ブリッジがまだ所有しているセッションなら
          // トランスクリプトがまだ書かれていない新しいターン。ブリッジがもう知らないものは
          // 削除済みであり、復活させてはならない。例外が出たら生存を証明できないのでスキップする。
          try {
            runtime.bridge.getSessionSummary(candidate.sessionId);
          } catch {
            return;
          }
        }
      }
      // 【補足】replaceSessionPrs(path, updater): サイドカーを読み込み、updater に最新の
      // 内容（fresh）を渡して新しい配列を受け取り、書き戻す（read-modify-write）。
      // updater が null を返すと書き込みを行わない。戻り値 persisted は書き込んだリスト
      // （何も書き込まなければ null）。packages/core/src/services/session-pr-service.ts で定義。
      const persisted = await replaceSessionPrs(commitPrPath, (fresh) => {
        assertGenerationOpen();
        // Under the archive lane no archive/delete rename can interleave
        // with this write; the existence check still covers a transcript
        // removed by a path that takes no lane, so the plan never
        // resurrects a sidecar for a session gone from this archive state.
        // A live `/review` bind is exempt only after the re-check above
        // proved the session still exists (a bridge-owned new turn); a
        // deleted one returned already.
        //
        // 日本語
        // アーカイブレーン内では、アーカイブ/削除によるリネームがこの書き込みと交錯することは
        // ない。それでも存在確認は、レーンを取らない経路で削除されたトランスクリプトも
        // カバーするので、計画がこのアーカイブ状態から消えたセッションのサイドカーを復活させる
        // ことはない。ライブの `/review` バインドが免除されるのは、上の再確認でセッションが
        // まだ存在する（ブリッジが所有する新しいターン）と証明された場合だけで、削除済みの
        // ものはすでに return している。
        if (!liveCandidate && !existsSync(transcriptPath)) {
          return null;
        }
        // Repair legacy fabricated URLs first (Aone only), so the repaired
        // entries plan under their real identity and their state unblocks
        // the refresh sweep. The re-check keeps a concurrently landed
        // non-legacy rewrite of the same number untouched.
        //
        // 日本語
        // まずレガシーの偽 URL を修復する（Aone のみ）。そうすれば修復されたエントリは本当の
        // 識別情報で計画され、その状態によって更新の一括処理が進めるようになる。再確認により、
        // 並行して書き込まれた同じ番号のレガシーでない書き換えには手を付けない。
        const base =
          repairs.size === 0
            ? fresh
            : fresh.map((entry) => {
                const repair = repairs.get(entry.number);
                return repair && isLegacyFabricated?.(entry.url, entry.number)
                  ? {
                      ...entry,
                      url: repair.url,
                      ...(repair.state !== undefined
                        ? { state: repair.state }
                        : {}),
                    }
                  : entry;
              });
        const freshNumbers = new Set(base.map((entry) => entry.number));
        // Only entries seen in the snapshot are subject to this plan; newer
        // ones are bindings this run never planned for and must keep.
        // Snapshot-held numbers this run re-offers are occupants, not
        // additions (heldInFresh below) — a same-PR re-bind preserves
        // createdAt, so identity here is snapshot membership, not age.
        //
        // 日本語
        // この計画の対象になるのはスナップショットで見たエントリだけ。それより新しいものは、
        // この実行が計画しなかったバインディングであり、保持しなければならない。この実行が
        // 再提案するスナップショット内の番号は「追加」ではなく「占有者」（下の heldInFresh）——
        // 同じ PR の再バインドは createdAt を保持するので、ここでの同一性は古さではなく
        // スナップショットに含まれていたかどうかで判断する。
        // 【補足】plannedFor(entry) が true のエントリは「この計画が並べ替え/切り詰めしてよい」もの、
        // false のものは「外部（foreign）」として枠を確保したまま残す。
        const plannedFor = (entry: SessionPr): boolean => {
          // Same-PR identity is number + canonical url, as in
          // upsertSessionPr: a binding to another repository's
          // same-numbered PR is foreign to this plan and keeps its slot;
          // trimming it would let a later run flip it to this repo's PR.
          //
          // 日本語
          // 同じ PR かどうかは、upsertSessionPr と同じく「番号＋正規化 URL」で判断する: 別の
          // リポジトリの同じ番号の PR へのバインディングはこの計画にとって外部のものであり、
          // 枠を保持する。それを切り詰めると、後の実行でこのリポジトリの PR に入れ替わって
          // しまいかねない。
          const resolved =
            numberToUrl.get(entry.number) ?? urls.get(entry.number);
          // Aone fails CLOSED unless the entry is provably one of this
          // repo's own MRs — either view-attested this run, or matching
          // the exact detailUrl shape for this repoPath (the shape a
          // previous successful bind or repair persisted). The shape check
          // is what keeps a full sidecar's re-planned entries trimmable
          // WITHOUT spending the view budget re-attesting them every run;
          // anything else stays foreign and kept. GitHub keeps the
          // fail-open default: an unlisted convention binding stays
          // re-plannable.
          //
          // 日本語
          // Aone は、エントリがこのリポジトリ自身の MR だと証明できる場合——この実行で参照により
          // 裏付けられたか、この repoPath の detailUrl の形と完全に一致する（以前に成功した
          // バインドや修復が永続化した形）——を除き、フェイルクローズする。形のチェックがある
          // おかげで、満杯のサイドカーの再計画エントリを、毎回の実行で参照予算を使って
          // 再確認することなく切り詰め可能に保てる。それ以外は外部として保持する。GitHub は
          // フェイルオープンのデフォルトを維持する: 一覧に無い規約バインディングも再計画可能。
          const samePr = aoneRepo
            ? (resolved !== undefined &&
                canonicalSessionPrUrl(entry.url) ===
                  canonicalSessionPrUrl(resolved)) ||
              isAoneDetailUrlForRepo(aoneRepo.repoPath, entry.number, entry.url)
            : resolved === undefined ||
              canonicalSessionPrUrl(entry.url) ===
                canonicalSessionPrUrl(resolved);
          return (
            droppable.has(entry.number) &&
            existingNumbers.has(entry.number) &&
            entry.createdAt < snapshotAt &&
            samePr
          );
        };
        const foreignEntries = base.filter((entry) => !plannedFor(entry));
        // Fresh-foreign numbers already hold their slots; billing them
        // again as plan members trims a snapshot binding even though the
        // cap is never exceeded.
        // 最新側の外部の番号はすでに枠を持っている。それらを計画メンバーとして再度数えると、
        // 上限を超えていないのにスナップショットのバインディングを切り詰めてしまう。
        const foreignNumbers = new Set(
          foreignEntries.map((entry) => entry.number),
        );
        const foreignCount = foreignEntries.length;
        const slots = Math.max(0, SESSION_PR_LIST_LIMIT - foreignCount);
        let plan = [...liveEvictableNumbers, ...numbers].filter(
          (number) => droppable.has(number) && !foreignNumbers.has(number),
        );
        if (plan.length > slots) {
          // Trim by provenance authority — the sidecar's own cap rule —
          // oldest plan position within the same rank. Every plan member
          // ranks as what this run would stamp it (the convention number
          // as the session's own PR, everything else as a review), and a
          // re-offered occupant additionally keeps the rank its persisted
          // entry carries on the sidecar's ladder: a session's created PR
          // re-mentioned as `/review 100` must not be demoted to a review
          // and displaced by newer reviews — and an occupant persisted
          // WITHOUT provenance (every binding from before source was
          // recorded, GitDialog creates included) sits above reviews on
          // that ladder for the same reason, so a weak candidate never
          // displaces it either.
          //
          // 日本語
          // 由来（provenance）の権威——サイドカー自身の上限ルール——で切り詰め、同順位の中では
          // 計画内の位置が古いものから切り詰める。計画メンバーはすべて、この実行が付ける由来の
          // 順位を持つ（規約番号はセッション自身の PR、それ以外はレビュー）。さらに再提案された
          // 占有者は、永続化されたエントリがサイドカーの序列で持つ順位も保持する:
          // セッションが作成した PR を `/review 100` で再び言及しても、レビューに格下げされて
          // より新しいレビューに押し出されてはならない——また由来情報「なし」で永続化された
          // 占有者（由来が記録される前のすべてのバインディング。GitDialog での作成も含む）も
          // 同じ理由でその序列ではレビューより上に位置するので、弱い候補がそれを押し出す
          // こともない。
          // 【補足】rank(): 由来の権威（数値が大きいほど強い）。ソートは「順位の昇順→位置の昇順」で、
          // 先頭から (plan.length - slots) 件を追い出す。
          result.overLimit += plan.length - slots;
          const heldSource = new Map(
            base.map((entry) => [entry.number, entry.source] as const),
          );
          const rank = (number: number): number => {
            const stamp = sessionPrSourceAuthority(
              number === candidate.conventionNumber ? 'worktree' : 'review',
            );
            return heldSource.has(number)
              ? Math.max(
                  stamp,
                  sessionPrSourceAuthority(heldSource.get(number)),
                )
              : stamp;
          };
          const evicted = new Set(
            plan
              .map((_, index) => index)
              .sort((a, b) => rank(plan[a]) - rank(plan[b]) || a - b)
              .slice(0, plan.length - slots),
          );
          plan = plan.filter((_, index) => !evicted.has(index));
        }
        const planSet = new Set(plan);
        // Occupants are not requests: a live bind must not report nine
        // older reviews as "already bound". Only numbers this run planned
        // for count, matching the sweep (where every plan number is one).
        // 占有者はリクエストではない: ライブバインドが古いレビュー 9 件を「バインド済み」と
        // 報告してはならない。数えるのはこの実行が計画した番号だけで、一括処理（計画の番号が
        // すべてそれにあたる）と一致させる。
        const requestedNumbers = new Set(numbers);
        result.alreadyBound += plan.filter(
          (number) => requestedNumbers.has(number) && freshNumbers.has(number),
        ).length;
        // A re-offered occupant this run ranks higher than its persisted
        // provenance (a `/review`-bound number the session now exists for
        // via the `pr-<N>` convention) is promoted in place — url,
        // createdAt and position untouched, never downgraded — the way
        // upsertSessionPrs upgrades a same-URL re-offer. Otherwise the
        // trim above protects the entry only in this planner while every
        // other capped writer still sees the weaker persisted rank and
        // evicts the session's own PR first. A new object, so the no-op
        // check below commits the promotion.
        //
        // Plan membership is NOT enough for the stamp: plannedFor fails
        // open on GitHub when the number cannot be resolved this run, which
        // is fine for trimmability (reversible) but not for provenance
        // (permanent) — a foreign same-numbered occupant at the convention
        // number would become the session's highest-authority binding.
        // The stamp needs ATTESTED identity, the bar upsertSessionPrs sets
        // for its upgrade: the entry's canonical url is the one gh resolved
        // for the number, or this workspace's own `<remote>/pull/<N>` shape
        // (a url names its repository by path), or on Aone the exact
        // detailUrl shape for this repoPath. Anything else stays as it is
        // until a later run can attest it.
        //
        // 日本語
        // この実行での順位が、永続化された由来より高い再提案の占有者（`/review` でバインド
        // された番号で、今は `pr-<N>` 規約によってセッションがその PR のために存在するもの）は、
        // その場で昇格させる——URL・createdAt・位置はそのままで、格下げは決してしない——
        // upsertSessionPrs が同じ URL の再提案を格上げするのと同じやり方。そうしないと、
        // 上の切り詰めはこの計画処理の中でしかエントリを守れず、上限付きの他の書き込み側は
        // すべて弱い永続順位を見て、セッション自身の PR を先に追い出してしまう。新しい
        // オブジェクトにするので、下の no-op（変更なし）チェックが昇格を書き込み対象とみなす。
        //
        // 由来の付与には計画に含まれるだけでは「不十分」: plannedFor は GitHub で番号を
        // この実行で解決できないときにフェイルオープンする。それは切り詰め可能性（元に戻せる）
        // には問題ないが、由来（永続的）には問題がある——規約番号にいる外部の同じ番号の占有者が、
        // セッションの最高権威のバインディングになってしまう。付与には「裏付けのある」同一性が
        // 必要で、それは upsertSessionPrs が格上げに課す基準と同じ: エントリの正規化 URL が
        // gh がその番号に対して解決したもの、またはこのワークスペース自身の
        // `<remote>/pull/<N>` の形（URL はパスでリポジトリを示す）、Aone ではこの repoPath の
        // detailUrl の形と完全に一致すること。それ以外は、後の実行で裏付けられるまでそのまま残す。
        const attested = (entry: SessionPr): boolean => {
          if (aoneRepo) {
            return isAoneDetailUrlForRepo(
              aoneRepo.repoPath,
              entry.number,
              entry.url,
            );
          }
          const canonical = canonicalSessionPrUrl(entry.url);
          const resolved = numberToUrl.get(entry.number);
          // In the fork layout the workspace's own numbers live on the
          // CONFIRMED parent page: numberToUrl is gated to the fork's key
          // and the remote shape is the fork's url, so without this
          // disjunct a parent-bound convention occupant could never be
          // attested — and never promoted — in that layout. Gated on
          // pageMapTrusted: a divergent page must not attest anything.
          //
          // 日本語
          // フォーク構成では、ワークスペース自身の番号は「確認済み」の親ページ上にある:
          // numberToUrl はフォークのキーでゲートされ、リモートの形はフォークの URL なので、
          // この選言（OR 条件）が無いと、親にバインドされた規約の占有者はその構成では決して
          // 裏付けられず——昇格もされない。pageMapTrusted でゲートする: 食い違ったページが
          // 何かを裏付けてはならない。
          const pageUrl = pageUrlByNumber.get(entry.number);
          return (
            (resolved !== undefined &&
              canonical === canonicalSessionPrUrl(resolved)) ||
            (pageMapTrusted &&
              pageUrl !== undefined &&
              canonical === canonicalSessionPrUrl(pageUrl)) ||
            (remote !== undefined &&
              canonical ===
                canonicalSessionPrUrl(`${remote}/pull/${entry.number}`))
          );
        };
        const kept = base
          .filter((entry) => planSet.has(entry.number) || !plannedFor(entry))
          .map((entry) => {
            if (!planSet.has(entry.number) || !attested(entry)) return entry;
            const stamp: SessionPrSource =
              entry.number === candidate.conventionNumber
                ? 'worktree'
                : 'review';
            return sessionPrSourceAuthority(stamp) >
              sessionPrSourceAuthority(entry.source)
              ? { ...entry, source: stamp }
              : entry;
          });
        // Command-position roles: the first mention's command names the
        // job. The Map constructor is last-wins on a duplicate key, but no
        // duplicate reaches it: collectCommandPrNumbers.noteMention dedupes
        // by number upstream and never pushes a second mention, so each
        // number appears exactly once — with the FIRST command. The
        // convention number alone mints NO role — `fix` is an explicit
        // metadata-route binding, never inferred from a worktree.
        //
        // 日本語
        // コマンド位置による役割: 最初の言及のコマンドが仕事の種類を示す。Map のコンストラクタは
        // キーが重複すると後勝ちだが、重複はここに届かない: collectCommandPrNumbers.noteMention が
        // 上流で番号ごとに重複を除き、2 つ目の言及を追加しないので、各番号はちょうど 1 回——
        // 「最初の」コマンドとともに——現れる。規約番号だけでは役割を生まない——`fix` は
        // メタデータルートで明示されるバインディングであり、ワークツリーから推測されることはない。
        const roleByNumber = new Map<number, SessionPrRole>(
          candidate.mentions.map((mention) => [
            mention.number,
            mention.command === 'review' ? 'review' : 'verify',
          ]),
        );
        const additions: SessionPr[] = [];
        for (const number of plan) {
          if (freshNumbers.has(number)) continue;
          const url = urls.get(number);
          // Snapshot-held numbers were skipped by the URL loop, so one
          // evicted concurrently has no URL here; re-adding it url-less
          // would fail isValidSessionPr and void the whole sidecar. Skip
          // it and let the next run re-bind it.
          // スナップショットに含まれていた番号は URL ループでスキップされたので、並行して
          // 追い出されたものはここで URL を持たない。URL なしで再追加すると isValidSessionPr に
          // 失敗してサイドカー全体が無効になる。スキップして次回の実行で再バインドさせる。
          if (url === undefined) continue;
          const state = states.get(number);
          const role = roleByNumber.get(number);
          const source: SessionPrSource =
            number === candidate.conventionNumber ? 'worktree' : 'review';
          additions.push({
            number,
            url,
            createdAt,
            ...(state !== undefined ? { state } : {}),
            source,
            ...(role !== undefined ? { role } : {}),
          });
        }
        added = additions.length;
        const next = [...kept, ...additions];
        // Compare against the PERSISTED list, not the repaired one: when a
        // repair rewrote an entry in `base`, `next` matching `base` is the
        // change that must commit, not a no-op.
        // 修復後のリストではなく「永続化されている」リストと比較する: 修復が `base` 内の
        // エントリを書き換えた場合、`next` が `base` と一致することは no-op ではなく、
        // 書き込むべき変更である。
        // 【補足】要素の比較は `===`（参照の同一性）で行う。変更したエントリはスプレッドで
        // 新しいオブジェクトになっているので、変更があれば必ず不一致になる。
        return next.length === fresh.length &&
          next.every((entry, index) => entry === fresh[index])
          ? null
          : next;
      });
      if (persisted !== null) {
        result.bound += added;
        result.written += 1;
        // Every other binding writer keeps the hydrated bridge entry in
        // step with the sidecar; a capped plan can evict numbers, and the
        // stale entry would resurrect them in the summary merge until a
        // daemon restart. The sync runs inside the mutation queue against
        // the freshest list, so a bind queued between the rewrite's commit
        // and the sync keeps its slot instead of being clobbered by the
        // rewrite-time snapshot. No-op when the session is not live.
        //
        // 日本語
        // 他のバインディング書き込み側はすべて、ブリッジ上に読み込まれたエントリをサイドカーと
        // 同期させている。上限付きの計画は番号を追い出すことがあり、古いエントリが残ると
        // デーモン再起動まではサマリーのマージでそれらが復活してしまう。同期は変更キューの中で
        // 最新のリストに対して行うので、書き換えの確定から同期までの間にキューに入った
        // バインドは、書き換え時のスナップショットで上書きされずに枠を保持する。セッションが
        // 生存中でなければ何もしない。
        // 【補足】updater が null を返すのでファイルは書き換えず、キュー内で最新の内容を
        // 読むためだけに replaceSessionPrs を使っている。`setSessionPrs?.(...)` は
        // メソッドが存在するときだけ呼ぶオプショナル呼び出し。
        await replaceSessionPrs(commitPrPath, (fresh) => {
          // Never publish into a retired generation's bridge.
          // 退役した世代のブリッジには決して公開しない。
          assertGenerationOpen();
          runtime.bridge.setSessionPrs?.(
            candidate.sessionId,
            fresh.map(toSessionPrInfo),
          );
          return null;
        });
      }
    };
    try {
      // The shared lane spans the rewrite AND the live-entry sync: archive
      // and delete take the exclusive lane across their renames, so while
      // this holds the session neither can move the transcript or sidecar
      // out from under the atomic write, and the sync publishes a list the
      // archive move cannot have split.
      //
      // 日本語
      // 共有レーンは書き換え「と」生存エントリの同期の両方にまたがる: アーカイブと削除は
      // リネームの間ずっと排他レーンを取るので、これを保持している間はどちらもアトミックな
      // 書き込みの最中にトランスクリプトやサイドカーを移動できず、同期はアーカイブによる
      // 移動で分断されていないリストを公開する。
      // 【補足】読み取り/書き込みロック（Java の ReadWriteLock）に近い考え方: バックフィルは
      // 共有（shared）ロック、アーカイブ/削除は排他（exclusive）ロックを取る。
      await (options.archiveCoordinator
        ? options.archiveCoordinator.runSharedMany(
            [candidate.sessionId],
            commit,
          )
        : commit());
    } catch (error) {
      if (
        error instanceof WorkspaceGenerationClosedError ||
        error instanceof DaemonDrainingError
      ) {
        throw error;
      }
      // One unwritable (or concurrently archiving) sidecar must not abort
      // the whole workspace; the next run re-plans it.
      // 書き込めない（または並行してアーカイブ中の）サイドカーが 1 つあっても、ワークスペース
      // 全体を中断してはならない。次回の実行で再計画される。
      // 【補足】世代終了とドレインだけは実行全体の中断条件なので上で再 throw している。
      result.writeErrors = (result.writeErrors ?? 0) + 1;
    }
  }
  // A live bind bypasses the sweep route, which owns the catalog mark for
  // its own runs. Publish here so the badge does not wait for unrelated
  // catalog churn.
  // ライブバインドは一括処理のルート（自分の実行についてはカタログ更新の通知を受け持つ）を
  // 経由しない。ここで公開して、バッジ表示が無関係なカタログの変化を待たずに済むようにする。
  if (options.liveCommand && result.written > 0) {
    publishSessionPrWrites(runtime);
  }
  return result;
}

/**
 * Publishes sidecar writes to the sidebar: drops the list cache and advances
 * the catalog revision so live-state clients refetch (~2 s). Call it only
 * after a write that changed something.
 *
 * 日本語
 * サイドカーへの書き込みをサイドバーに公開する: 一覧キャッシュを破棄し、カタログの
 * リビジョンを進めて、ライブ状態のクライアントに再取得させる（約 2 秒）。何かを変更した
 * 書き込みの後にだけ呼ぶこと。
 */
function publishSessionPrWrites(runtime: WorkspaceRuntime): void {
  // A generation retired after its last commit must not notify its obsolete
  // bridge; the successor owns the catalog now.
  // 最後の書き込みの後に退役した世代は、古いブリッジに通知してはならない。カタログは
  // 今は後継の世代が所有している。
  runtime.generationGuard?.assertOpen();
  invalidateWorkspaceSessionListCache({
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    workspaceCwd: runtime.workspaceCwd,
    archiveStates: ['active', 'archived'],
  });
  runtime.bridge.markSessionCatalogChanged();
}

/**
 * Binds the PR named by a `/review` or `/verify-pr` prompt the daemon has
 * just admitted. The transcript sweep would find the same command later (or
 * never, for a brand-new session), so the live path injects it instead of
 * waiting. Best-effort: callers must not fail the prompt on a binding error.
 *
 * 日本語
 * デーモンが受け付けたばかりの `/review` または `/verify-pr` プロンプトが指定する PR を
 * バインドする。トランスクリプトの一括処理は同じコマンドを後で見つける（真新しい
 * セッションなら永遠に見つけない）ので、ライブ経路では待たずにそれを注入する。
 * ベストエフォート: 呼び出し側はバインドのエラーでプロンプトを失敗させてはならない。
 * 【補足】呼び出し元: ./session-prompt-admission.ts の admitSessionPrompt()（投げっぱなしで呼ぶ）。
 * 信頼されていないワークスペースや、PR コマンドでないプロンプトでは何もせず undefined を返す。
 * 第 2・第 3 引数に undefined を渡すと、デフォルト引数（本物の gh 呼び出し関数）が使われる。
 */
export async function bindSessionPrsFromPromptCommand(
  runtime: WorkspaceRuntime,
  sessionId: string,
  promptText: string,
  options: SessionPrBackfillOptions = {},
): Promise<SessionPrBackfillWorkspaceResult | undefined> {
  if (!runtime.trusted) return undefined;
  if (parsePrCommand(promptText).mention === undefined) return undefined;
  return backfillWorkspaceSessionPrs(runtime, undefined, undefined, {
    ...options,
    liveCommand: { sessionId, rawCommand: promptText },
  });
}

// 【補足】`POST /sessions/backfill-prs` を登録する。`deps.mutate()` は変更系リクエスト用の
// 認証ゲート（../auth.ts の createMutationGate() が作る Express ミドルウェア）。全ワークスペースを順に処理し、
// 信頼されていないものはエラー付きの空結果としてスキップ、1 つの失敗は他を止めない。
// 応答は `{ v: 1, workspaces, scanned, bound }`（v はレスポンス形式のバージョン）。
// 呼び出し元: ../server.ts のルート登録処理。
export function registerSessionPrBackfillRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    archiveCoordinator?: SessionPrArchiveLane;
  },
): void {
  app.post('/sessions/backfill-prs', deps.mutate(), async (_req, res) => {
    const route = 'POST /sessions/backfill-prs';
    try {
      const workspaces: SessionPrBackfillWorkspaceResult[] = [];
      for (const runtime of deps.workspaceRegistry.listAll()) {
        if (!runtime.trusted) {
          workspaces.push({
            workspaceCwd: runtime.workspaceCwd,
            scanned: 0,
            bound: 0,
            written: 0,
            alreadyBound: 0,
            overLimit: 0,
            unresolved: 0,
            error: 'untrusted workspace skipped',
          });
          continue;
        }
        try {
          const result = await backfillWorkspaceSessionPrs(
            runtime,
            undefined,
            undefined,
            {
              archiveCoordinator: deps.archiveCoordinator,
            },
          );
          // Same pairing as every other catalog mutation in this feature:
          // the sidebar refetch is catalog-version-gated, so a persisted
          // rewrite — new bindings or an eviction-only plan — stays
          // invisible until the cache scope is dropped and the revision
          // advances. Gate on writes, not additions: a capped plan can
          // evict an entry while adding none.
          //
          // 日本語
          // この機能の他のカタログ変更と同じ組み合わせ: サイドバーの再取得はカタログの
          // バージョンでゲートされているので、永続化された書き換え——新しいバインディングでも
          // 追い出しだけの計画でも——は、キャッシュの範囲が破棄されリビジョンが進むまで見えない。
          // 追加数ではなく書き込み数でゲートする: 上限付きの計画は何も追加せずにエントリを
          // 追い出すことがあるため。
          if (result.written > 0) publishSessionPrWrites(runtime);
          workspaces.push(result);
        } catch (error) {
          workspaces.push({
            workspaceCwd: runtime.workspaceCwd,
            scanned: 0,
            bound: 0,
            written: 0,
            alreadyBound: 0,
            overLimit: 0,
            unresolved: 0,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      res.status(200).json({
        v: 1,
        workspaces,
        scanned: workspaces.reduce((sum, w) => sum + w.scanned, 0),
        bound: workspaces.reduce((sum, w) => sum + w.bound, 0),
      });
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}
