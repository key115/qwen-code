/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄付近の Git ブランチ表示（GitBranchIndicator のチップ）を押すと開く
// 「ブランチピッカー」ポップオーバー。主な機能は次のとおり:
// - ブランチ一覧（最近使った / ローカル / リモート / タグ）の検索と切り替え（checkout）
// - 新規ブランチ作成、任意の ref（コミット・タグ等）の checkout
// - Update（git pull）/ Commit / Push の実行と、その前に判断材料として出すヒント表示
// - 未コミット変更があるときの stash / 破棄（force）の選択パネル
// - リモート（origin 等）の一覧・追加・URL 変更・削除画面
// - managed worktree セッションでのブランチ化 / ローカルとの引き継ぎ（hand off）
// Git 操作そのものはブラウザでは行わず、デーモン（qwen serve）の HTTP API を
// useWorkspace()（daemon-react-sdk）経由で呼ぶ。
// 主な呼び出し元: client/components/GitBranchIndicator.tsx（チップを children として渡す）。
// 【補足】リモート名の表示まわりには Unicode のなりすまし文字（見た目が同じ別文字）対策が多く入っている。
// 悪意あるリポジトリ設定が「origin」に見える別リモートを仕込んでも見抜けるようにするため。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type {
  DaemonGitBranchesResult,
  DaemonGitBranchInfo,
  DaemonGitRemoteInfo,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  ArrowDownToLineIcon,
  ArrowLeftIcon,
  ArrowUpFromLineIcon,
  CheckIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GitCommitIcon,
  FolderGit2Icon,
  GlobeIcon,
  HistoryIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  StarIcon,
  TagIcon,
  Trash2Icon,
  FileDiffIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { validateBranchName } from './GitModePopover';
import { deriveStatus, hasComputedTreeSummary } from './GitBranchIndicator';
import { getShadowAwareActiveElement } from '../utils/dom';
import { CONFUSABLE_PROTOTYPES } from '../utils/unicodeConfusables';
import { remoteNameSkeleton } from '../utils/remote-name-skeleton';
import styles from './BranchPickerPopover.module.css';

// The daemon's stash/force pull flows chain git commands, each with its own
// 30s budget. The stash flow's worst case is 16 of them (guards, fetch,
// upstream check, listings, push, pull, abort, apply, list, drop, and the
// drop-shift compensation's log + store) = 480s; size the client fetch
// timeout above that so the request is not aborted while the daemon is
// still restoring the repository.
//
// 日本語
// デーモンの stash / force 付き pull は git コマンドを連続実行し、各コマンドに 30 秒の持ち時間がある。
// stash フローの最悪ケースは 16 コマンド（事前チェック、fetch、upstream 確認、一覧取得、push、pull、
// abort、apply、list、drop、drop のずれ補正用の log + store）= 480 秒。デーモンがまだリポジトリを
// 復元している最中にリクエストが中断されないよう、クライアント側の fetch タイムアウトをそれより長くとる。
const GIT_PULL_FETCH_TIMEOUT_MS = 600_000;

// The checkout stash/force flows chain git commands with the same 30s
// per-command budget (guards, stash push, listings, HEAD identity probes,
// checkout, and the failure path's apply/drop) — the stash failure path
// reaches ~18 of them (540s), sized to the same 600s UX ceiling as pull
// so a slow repository surfaces as a client timeout rather than a hang.
//
// 日本語
// checkout の stash / force フローも、同じくコマンドごと 30 秒の持ち時間で git を連続実行する
// （事前チェック、stash push、一覧取得、HEAD の同一性確認、checkout、失敗時の apply/drop）。
// stash の失敗経路では約 18 コマンド（540 秒）になるため、pull と同じ 600 秒を UX 上の上限とし、
// 遅いリポジトリでも「固まる」のではなくクライアント側のタイムアウトとして表に出るようにする。
const GIT_CHECKOUT_FETCH_TIMEOUT_MS = 600_000;

// A remote mutation chains git's add/rm plus the verification and
// upstream-cleanup spawns (each with its own 30s budget). The chain
// length grows with pointed branches and linked worktrees, so this is a
// UX CEILING mirroring the pull flow, not a strict bound on the chain:
// realistic chains (a handful of spawns) sit far below it, and a
// pathological one surfaces as a client timeout rather than a hang.
//
// 日本語
// リモートの変更（追加・削除・URL 変更）は、git の remote add/rm に加えて検証と upstream 後片付けの
// プロセス起動（各 30 秒）を連続実行する。連鎖の長さは、そのリモートを指すブランチ数やリンクされた
// worktree 数に応じて伸びるので、これは厳密な上限ではなく pull と同じ「UX 上の上限」である。
// 現実的な連鎖（数回の起動）はこれよりはるかに短く、異常に長いものはハングではなくタイムアウトとして表に出る。
export const GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS = 600_000;

// 【補足】デーモンの HTTP エラー（DaemonHttpError）から JSON ボディをオブジェクトとして取り出す。
// それ以外のエラーやボディがオブジェクトでない場合は undefined。`unknown` は Java の Object に近いが、
// 型を絞り込む（instanceof / typeof）まではプロパティに触れない、より安全な型。
function daemonErrorBody(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof DaemonHttpError)) return undefined;
  const body = err.body;
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)
    : undefined;
}

// 【補足】HTTP 409（Conflict）で返ってきた「拒否理由コード」（ボディの error フィールド）を取り出す。
// 例: 'dirty_working_tree'（未コミット変更あり）、'force_unsupported'（破棄できない）。
function pullRefusalCode(err: unknown): string | undefined {
  if (!(err instanceof DaemonHttpError) || err.status !== 409) return undefined;
  const code = daemonErrorBody(err)?.['error'];
  return typeof code === 'string' ? code : undefined;
}

// 【補足】未コミットの変更があるため pull / checkout が拒否されたか。true なら stash / 破棄の選択パネルを出す。
function isDirtyWorkingTreeError(err: unknown): boolean {
  return pullRefusalCode(err) === 'dirty_working_tree';
}

// The daemon refuses to discard from a workspace below the repository root,
// but the tree is still dirty and stashing is still viable: keep the panel
// up (with the daemon's explanation) instead of hiding the remaining option.
// 日本語: デーモンは、リポジトリのルートより下のディレクトリをワークスペースにしている場合は変更の破棄を
// 拒否する。ただし作業ツリーは依然として変更ありで、stash は可能なまま。そのため残った選択肢を隠さず、
// （デーモンの説明文を添えて）パネルを表示し続ける。
function isForceUnsupportedError(err: unknown): boolean {
  return pullRefusalCode(err) === 'force_unsupported';
}

// The daemon's `message` is the carrier of what went wrong — git's own
// notice, or the core's explanation of a refusal — while the SDK's error
// message only names the route and code. Prefer the former when present.
// 日本語: 何が起きたかを伝えるのはデーモンが返す `message`（git 自身の通知や、拒否理由についての
// core の説明）であり、SDK のエラーメッセージはルートとコードを示すだけ。前者があればそちらを優先する。
function pullErrorMessage(err: unknown): string {
  const message = daemonErrorBody(err)?.['message'];
  if (typeof message === 'string' && message.trim() !== '') return message;
  return err instanceof Error ? err.message : String(err);
}

// Display-side counterpart of the core write-gate's invisible-character
// policy, derived from Unicode properties (the set grows with Unicode, so a
// hand list always has an unlisted corner). \p{Cc} covers C0/C1 controls,
// \p{Cf} the format characters, plus the line/paragraph separators.
// Strip for RENDERING only; mutation requests must carry the raw name (git
// knows the remote by its exact configured name), and filteredRemotes must
// match these same stripped values so search finds what the row displays.
//
// 日本語
// core 側の書き込みゲートが持つ「不可視文字ポリシー」の表示側の対応物。手書きのリストでは必ず漏れが出る
// （Unicode の追加で集合が増える）ため、Unicode のプロパティから導出する。\p{Cc} は C0/C1 制御文字、
// \p{Cf} は書式制御文字、さらに行区切り・段落区切り（U+2028/2029）も対象。
// 除去するのは「表示（RENDERING）」のときだけ。変更リクエストには生の名前を送る必要がある（git は設定された
// 正確な名前でリモートを識別する）。また filteredRemotes の検索も同じ除去後の値で照合しないと、
// 行に表示されている文字列で検索してもヒットしなくなる。
// 【補足】正規表現の `u` フラグは Unicode モード（\p{...} を使うのに必要）、`g` は全置換。
const DISPLAY_INVISIBLE_CHARS =
  /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

// 【補足】リモート名・URL を画面表示用に整える（不可視文字を取り除く）。
function sanitizeRemoteDisplay(value: string): string {
  return value.replace(DISPLAY_INVISIBLE_CHARS, '');
}

// U+FFFC OBJECT REPLACEMENT CHARACTER and U+FFFD REPLACEMENT CHARACTER:
// VISIBLE Common-script placeholder glyphs, so neither the invisible
// class above (So, not Cc/Cf/ignorable) nor the script-mixing arm
// (Common mixes with nothing) fires on them — yet a name carrying one
// renders as a stand-in for whatever glyph a sibling name carries for
// real. The marking predicate treats them as unusual on their own.
// Escaped via RegExp because the raw chars are invisible in source.
//
// 日本語
// U+FFFC（OBJECT REPLACEMENT CHARACTER）と U+FFFD（REPLACEMENT CHARACTER）は、目に見える Common
// スクリプトの代替記号（プレースホルダー）なので、上の不可視文字クラス（これらは So であり Cc/Cf/ignorable
// ではない）にも、スクリプト混在の判定（Common は何とも混在扱いにならない）にも引っかからない。
// しかし、これを含む名前は、兄弟の名前が実際に持っている文字の「代わり」に見えてしまう。そのため
// 警告マークを付ける判定では、これら単独でも「要注意」として扱う。
// ソース上では生の文字が見えないので、RegExp 文字列のエスケープで書いている。
const PLACEHOLDER_CHAR = new RegExp('[\\uFFFC\\uFFFD]');

// Git's error text in the single-line footer: the invisible class strips
// — but a stripped \n FUSES two of git's sentences (a lock line runs
// straight into the write failure). Collapse whitespace to one space
// FIRST so the sentence boundary survives, then strip.
//
// 日本語
// 1 行のフッターに出す git のエラー文用。不可視文字クラスで除去すると、改行 \n まで消えて git の 2 つの文が
// くっついてしまう（ロックの行が書き込み失敗の行にそのままつながる）。そこで先に空白類を 1 個の空白に
// まとめて文の区切りを残し、その後で除去する。
function sanitizeStatusText(value: string): string {
  return sanitizeRemoteDisplay(value.replace(/\s+/g, ' ')).trim();
}

// The popover content may live in a shadow-portal root (Web Shell portal
// mode): document.activeElement retargets to the host and
// document.body.querySelector cannot cross the boundary, so every focus
// capture and lookup resolves from the content element's own root.
//
// 日本語
// ポップオーバーの中身は shadow DOM 内のポータルルート（Web Shell のポータルモード）にある場合がある。
// そのとき document.activeElement はホスト要素に付け替えられ（retarget）、document.body.querySelector も
// shadow の境界を越えられない。そのため、フォーカスの記録や要素検索はすべて中身の要素自身のルートから行う。
// 【補足】getRootNode() は要素が属する Document か ShadowRoot を返す標準 DOM API。
function rootScope(element: Element | null): Document | ShadowRoot {
  const root = element?.getRootNode();
  return root instanceof ShadowRoot ? root : document;
}

// Tooltip/aria escapes for remote names AND URLs: whitespace joins the
// stripped invisible class, because CSS collapses edge and repeated
// whitespace out of the inked text — `origin` and `origin ` render one
// row — so the tooltip (and the name's aria-label) spells those
// characters out too. With `nonAscii`, EVERY non-printable-ASCII
// character is spelled out — for rows marked on canonical-equivalence
// or script-mixing grounds, where the ambiguity IS an ink-identical
// glyph (a Cyrillic `о` reads as `o`).
//
// 日本語
// リモート名と URL のツールチップ / aria 用のエスケープ。除去対象の不可視文字クラスに「空白」も加える。
// CSS は先頭・末尾や連続する空白を表示上つぶすため、`origin` と `origin ` が同じ見た目の行になる。
// そこでツールチップ（と名前の aria-label）ではこれらの文字も \u{..} 形式で書き出す。
// `nonAscii` が true なら、印字可能 ASCII 以外の「すべて」の文字を書き出す。正規等価やスクリプト混在を
// 理由にマークされた行向けで、そこでは曖昧さそのものが「見た目が全く同じ文字」だから
// （キリル文字の `о` はラテン文字の `o` と区別できない）。
// 【補足】例: escapeNameChars('origin ') → 'origin\u{20}'。
function escapeNameChars(value: string, nonAscii = false): string {
  return value.replace(
    nonAscii
      ? /[^\x21-\x7E]/gu
      : /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu,
    (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
  );
}

// The escape for skeleton-collision rows: the ambiguity the fold caught
// can live in PRINTABLE ASCII (the table folds 1→l, m→rn), which the
// non-ASCII arm would leave unspelled — so every code point the fold
// rewrites is escaped alongside the non-ASCII class, and the tooltip
// always differs from the inked text (never the stutter a no-op tail
// would give a screen reader).
//
// 日本語
// スケルトン衝突（skeleton collision: 紛らわしい文字を代表文字に畳み込むと他の名前と一致する）行用の
// エスケープ。畳み込みが捉えた曖昧さは印字可能な ASCII 内にもありうる（変換表は 1→l、m→rn を畳み込む）
// ため、非 ASCII 用の分岐では書き出されない。そこで、畳み込みが書き換える全コードポイントを非 ASCII と
// 一緒にエスケープする。これによりツールチップは必ず表示文字列と異なる（何も変わらない文字列を
// スクリーンリーダーが二度読み上げるような事態を避ける）。
function escapeSkeletonNameChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    out +=
      cp < 0x21 || cp > 0x7e || CONFUSABLE_PROTOTYPES.has(ch)
        ? `\\u{${cp.toString(16)}}`
        : ch;
  }
  return out;
}

// 【補足】ポップオーバーを閉じて開き直しても入力途中の状態を復元するための保存データ。
// 呼び出し元が preservedStateRef（useRef）で保持する。scopeKey はワークスペース / セッションの識別子で、
// 別のワークスペースの状態を誤って復元しないために使う。
// view は 'branches'（ブランチ一覧画面）か 'remotes'（リモート管理画面）のどちらかを表すリテラル型のユニオン
// （Java の enum に近いが、ただの文字列として扱える）。
export interface BranchPickerPreservedState {
  scopeKey: string;
  search: string;
  newBranchMode: boolean;
  newBranchName: string;
  checkoutRefMode: boolean;
  checkoutRefValue: string;
  createBranchMode: boolean;
  createBranchValue: string;
  view: 'branches' | 'remotes';
  remoteName: string;
  remoteUrl: string;
}

// 【補足】コンポーネントの props。open / onOpenChange は「制御されたコンポーネント（controlled component）」
// のパターンで、開閉状態は親が持ち、このコンポーネントは変更要求をコールバックで通知するだけ。
// workspaceCwd はワークスペースのディレクトリ、gitCwd は git 操作の対象ディレクトリ（worktree セッションでは
// worktree のパス）、gitSessionId は worktree セッションを識別するための ID。
interface BranchPickerPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  onBranchChanged?: () => void;
  preservedStateRef?: React.MutableRefObject<BranchPickerPreservedState | null>;
  /**
   * Working-tree summary from the trigger chip. Seeds the hints beside the
   * Update / Commit / Push actions (dirty counts, in-progress operation) until
   * the popover's own on-open fetch lands; whichever of the two carries the
   * newer `computedAt` wins.
   *
   * 日本語
   * トリガー側のチップから渡される作業ツリーの要約。ポップオーバー自身が開いた時に行う取得結果が届くまで、
   * Update / Commit / Push 横のヒント（変更数、進行中の操作）の初期値として使う。両者のうち
   * `computedAt`（デーモンが計算した時刻）が新しい方が採用される。
   */
  status?: DaemonWorkspaceGitStatus;
  /**
   * Receives the status the popover fetches for itself on open, so a caller
   * that renders a chip from the same object can update it in step.
   *
   * 日本語
   * ポップオーバーが開いた時に自分で取得したステータスを受け取る。同じオブジェクトからチップを描画している
   * 呼び出し元が、チップ表示も同時に更新できるようにするため。
   */
  onStatusRefreshed?: (status: DaemonWorkspaceGitStatus) => void;
  onOpenDiff?: () => void;
  onOpenCommit?: () => void;
  /** Opens the worktree manager. （worktree 管理画面を開く） */
  onOpenWorktrees?: () => void;
  /** Opens the commit history graph. （コミット履歴グラフを開く） */
  onOpenLog?: () => void;
  /**
   * "Create branch here": turn the session's detached managed worktree
   * into a named branch. Offered only for detached worktree sessions.
   *
   * 日本語
   * 「ここにブランチを作成」: セッションの detached（ブランチに乗っていない）状態の managed worktree を
   * 名前付きブランチにする。detached な worktree セッションでのみ表示される。
   */
  onCreateWorktreeBranch?: (name: string) => Promise<void>;
  /**
   * "Hand off": move the session between its managed worktree and the
   * local checkout. Direction follows gitCwd (worktree path => 'local').
   *
   * 日本語
   * 「引き継ぎ（Hand off）」: セッションを managed worktree とローカルのチェックアウトの間で移動する。
   * 方向は gitCwd で決まる（gitCwd が worktree のパスなら 'local' へ移動）。
   */
  onHandoff?: (to: 'local' | 'worktree') => Promise<void>;
  children: React.ReactNode;
}

// 【補足】一覧のセクション種別（最近使った / ローカル / リモート / タグ）。折りたたみ状態のキーにも使う。
type SectionKey = 'recent' | 'local' | 'remote' | 'tags';

// 【補足】ヒント文の色合い。muted=控えめ（害のない状態）、info=情報、warning=注意。
type HintTone = 'muted' | 'info' | 'warning';

interface ActionHint {
  text: string;
  tone: HintTone;
}

// 【補足】Update（pull）/ Commit / Push の各行に出すヒントと、ボタンを無効化するかどうかのまとめ。
interface ActionHints {
  pull?: ActionHint;
  pullDisabled: boolean;
  commit?: ActionHint;
  push?: ActionHint;
  pushDisabled: boolean;
}

// 【補足】翻訳関数 t の型を useI18n の戻り値型から取り出している（ReturnType<...>['t'] は
// 「関数の戻り値型」の「t プロパティの型」という型レベルの演算）。
type TranslateFn = ReturnType<typeof useI18n>['t'];

/**
 * Derive the per-action hints shown beside Update / Commit / Push so the user
 * can judge before clicking.
 *
 * Disabling is reserved for what is provable from the local repository
 * alone: `git pull` during a merge/rebase/cherry-pick, with unmerged
 * entries, on a detached HEAD, or without a usable upstream; `git push` only
 * on a detached HEAD. Whether a remote will accept a push is *not* locally
 * decidable — the destination depends on config git itself sometimes
 * declines to resolve (`push.default=simple` in triangular shapes),
 * `remote.<name>.push` refspecs and forcing refspecs change the answer, and
 * every count is a snapshot of the last fetch — so a push the counts call
 * doomed is warned about on an enabled row, and the click surfaces git's own
 * authoritative message. Soft states (up to date, nothing to push, clean
 * tree) only dim the row since the action is still harmless.
 *
 * The branch listing (fetched on open) provides ahead/behind/upstream; the
 * status provides the tree counters and the in-progress operation. When the
 * listing has no head entry the status fills in. Exported for tests.
 *
 * 日本語
 * Update / Commit / Push の横に出すヒントを導出する。ユーザーがクリック前に判断できるようにするため。
 *
 * 無効化（disable）は、ローカルリポジトリだけで確実に言えることに限る: `git pull` は merge/rebase/cherry-pick
 * の途中、未マージのエントリがある、HEAD が detached、使える upstream が無い、のいずれかの場合。`git push` は
 * HEAD が detached の場合だけ。リモートが push を受け入れるかどうかはローカルでは決められない —
 * 送り先は git 自身が解決を断ることのある設定に依存し（三角ワークフローでの `push.default=simple`）、
 * `remote.<name>.push` の refspec や強制 refspec で答えが変わり、しかも各カウントは最後の fetch 時点の
 * スナップショットにすぎない。そのため、カウント上は失敗しそうな push も「有効な行に警告を出す」にとどめ、
 * クリック時に git 自身の確定的なメッセージを表示する。ソフトな状態（最新、push するものなし、変更なし）は
 * 操作しても無害なので、行を薄く表示するだけにする。
 *
 * ブランチ一覧（開いた時に取得）が ahead/behind/upstream を、ステータスが作業ツリーのカウンタと進行中の操作を
 * 提供する。一覧に HEAD のエントリが無い場合はステータスで補う。テスト用に export している。
 * 【補足】ahead = ローカルが upstream より進んでいるコミット数、behind = 遅れているコミット数。
 */
export function deriveActionHints(
  t: TranslateFn,
  data: DaemonGitBranchesResult | null,
  status: DaemonWorkspaceGitStatus | undefined,
): ActionHints {
  const head = data?.local.find((b) => b.isHead);
  const s = deriveStatus(status);
  const detached = data?.detached ?? s.detached;
  const ahead = head?.ahead ?? s.ahead;
  const behind = head?.behind ?? s.behind;
  const upstream = head?.upstream;
  const upstreamGone = head?.upstreamGone === true;
  const hasUpstream: boolean | undefined = head
    ? Boolean(head.upstream) && !upstreamGone
    : status?.hasUpstream;
  // Entry-granularity counters (a partially staged file counts twice, an
  // untracked directory once), so the copy says "changes", not "files".
  // 日本語: カウンタはエントリ単位（一部だけステージした 1 ファイルは 2 回、未追跡ディレクトリは 1 回数える）
  // なので、文言は「ファイル」ではなく「変更」と言う。
  const changed = s.staged + s.unstaged + s.untracked + s.conflicted;

  // 【補足】pull も push も止めるべき「阻害要因」。優先順に、進行中の操作（merge/rebase 等）→
  // コンフリクト → detached HEAD。どれにも当たらなければ undefined。
  const blocker: ActionHint | undefined = s.operation
    ? { text: t(`git.operation.${s.operation}`), tone: 'warning' }
    : s.conflicted > 0
      ? { text: t('git.conflicted', { count: s.conflicted }), tone: 'warning' }
      : detached
        ? { text: t('git.detached'), tone: 'warning' }
        : undefined;

  // 【補足】pull（Update）行のヒントの決め方:
  // 1. 阻害要因があれば、それを表示して無効化
  // 2. upstream が無い（または消えた）なら、その旨を表示して無効化
  // 3. 遅れ（behind）があれば、変更ありなら警告（pull で衝突しうる）、無ければ「↓N · origin/main」
  // 4. upstream があり遅れが無ければ「最新」
  let pull: ActionHint | undefined;
  let pullDisabled = false;
  if (blocker) {
    pull = blocker;
    pullDisabled = true;
  } else if (hasUpstream === false) {
    pull = {
      text: t(
        upstreamGone
          ? 'branchPicker.hint.upstreamGone'
          : 'branchPicker.hint.noUpstream',
      ),
      tone: 'muted',
    };
    pullDisabled = true;
  } else if (behind > 0) {
    pull =
      changed > 0
        ? {
            text: t('branchPicker.hint.behindDirty', { count: behind }),
            tone: 'warning',
          }
        : {
            text: upstream ? `↓${behind} · ${upstream}` : `↓${behind}`,
            tone: 'info',
          };
  } else if (hasUpstream) {
    pull = { text: t('branchPicker.hint.upToDate'), tone: 'muted' };
  }

  let push: ActionHint | undefined;
  // The push row's *information* comes from the push destination — git's own
  // `%(push)` answer, which may differ from the tracking upstream in
  // triangular workflows:
  //  - `pushTarget` resolved: its counts rule; `pushGone` means the
  //    destination's ref is missing, so a push would create it.
  //  - A live upstream but no `pushTarget`: git declined to name a
  //    destination (`push.default` the branch name does not satisfy, a
  //    `remote.<name>.push` refspec, `nothing`) and refuses some of those
  //    pushes outright, so the upstream counts are no stand-in — say nothing
  //    rather than dress a pull-side number as a push-side one.
  //  - No upstream: the push publishes the branch and sets one.
  // With no listing at all the status counters are all there is.
  //
  // 日本語
  // push 行の「情報」は push の送り先から得る — git 自身の `%(push)` の答えで、三角ワークフロー
  // （pull 元と push 先が違う運用）では追跡中の upstream と異なることがある:
  //  - `pushTarget` が解決できた: そのカウントを使う。`pushGone` は送り先の ref が無いことを意味し、
  //    push するとそれが作成される。
  //  - upstream は生きているが `pushTarget` が無い: git が送り先を名指しすることを断った（ブランチ名が
  //    `push.default` の条件を満たさない、`remote.<name>.push` の refspec がある、`nothing` 設定など）。
  //    git はそうした push の一部をそもそも拒否するので、upstream のカウントは代用にならない —
  //    pull 側の数字を push 側の数字のように見せるくらいなら何も言わない。
  //  - upstream が無い: push はブランチを公開し、upstream を設定する。
  // ブランチ一覧が全く無い場合は、ステータスのカウンタしか手掛かりが無い。
  const pushKnown = head?.pushTarget !== undefined && head.pushGone !== true;
  const pushSideUnknown =
    head !== undefined && head.pushTarget === undefined && hasUpstream === true;
  const pushAhead = pushKnown ? (head.pushAhead ?? 0) : ahead;
  const pushBehind = pushKnown ? (head.pushBehind ?? 0) : behind;
  // Only a detached HEAD disables: it is the one push failure provable from
  // local state alone (the daemon's `--set-upstream` path refuses it).
  // Everything the counts suggest — behind, diverged — is a last-fetch
  // snapshot about a remote whose acceptance also depends on refspecs and
  // reconciliation config, so those states warn on an enabled row and let
  // git give the authoritative answer on click.
  //
  // 日本語
  // 無効化するのは detached HEAD のときだけ。ローカルの状態だけで確実に失敗すると言える唯一の push
  // （デーモンの `--set-upstream` 経路がこれを拒否する）だから。カウントが示唆すること（遅れている、
  // 分岐している）は、すべて最後の fetch 時点のスナップショットであり、受け入れ可否は refspec や
  // 統合方法の設定にも左右される。そのためそれらは有効な行に警告を出し、クリック時に git に確定的な答えを任せる。
  const pushDisabled = detached;
  if (blocker) {
    push = blocker;
  } else if (head?.pushGone === true) {
    // The destination is known and its ref is missing: a push publishes the
    // branch. Named ahead of the count branches so this never reads as
    // "Nothing to push".
    // 日本語: 送り先は分かっていて、その ref が存在しない: push するとブランチが公開される。
    // カウントによる分岐より先に判定し、「push するものなし」と誤読されないようにする。
    push = {
      text: t('branchPicker.hint.createsPushBranch', {
        target: head.pushTarget ?? '',
      }),
      tone: 'info',
    };
  } else if (pushSideUnknown) {
    // Git declined to name the destination; any number here would be a
    // pull-side count wearing a push-side label.
    // 日本語: git が送り先の名指しを断った。ここで数字を出すと、pull 側のカウントに push 側のラベルを
    // 付けることになってしまう。
    push = undefined;
  } else if (hasUpstream === false && !pushKnown) {
    push = { text: t('branchPicker.hint.setsUpstream'), tone: 'info' };
  } else if (pushAhead > 0 && pushBehind > 0) {
    push = {
      text: t('branchPicker.hint.aheadBehind', {
        ahead: pushAhead,
        behind: pushBehind,
      }),
      tone: 'warning',
    };
  } else if (pushBehind > 0) {
    // Nothing to push and the destination is ahead: a push would be
    // rejected as it stands, so this is a warning rather than a dim row.
    // 日本語: push するものが無く、送り先の方が進んでいる: このままでは push は拒否されるので、
    // 薄い表示ではなく警告にする。
    push = { text: `↓${pushBehind}`, tone: 'warning' };
  } else if (pushAhead > 0) {
    push = { text: `↑${pushAhead}`, tone: 'info' };
  } else if (hasUpstream || pushKnown) {
    push = { text: t('branchPicker.hint.nothingToPush'), tone: 'muted' };
  }

  // 【補足】Commit 行のヒント: 作業ツリーの集計がある場合だけ、変更数（未追跡ファイル数）か「変更なし」を出す。
  let commit: ActionHint | undefined;
  if (hasComputedTreeSummary(status)) {
    commit =
      changed > 0
        ? {
            text:
              s.untracked > 0
                ? t('branchPicker.hint.changesUntracked', {
                    count: changed,
                    untracked: s.untracked,
                  })
                : t('branchPicker.hint.changes', { count: changed }),
            tone: 'info',
          }
        : { text: t('branchPicker.hint.noChanges'), tone: 'muted' };
  }

  return { pull, pullDisabled, commit, push, pushDisabled };
}

/** Of two statuses, the one the daemon computed later (a missing stamp loses). （2 つのステータスのうち、デーモンが後に計算した方を返す。computedAt が無い方は負け扱い。同時刻なら b を優先） */
function newerStatus(
  a: DaemonWorkspaceGitStatus | undefined,
  b: DaemonWorkspaceGitStatus | undefined,
): DaemonWorkspaceGitStatus | undefined {
  if (!a) return b;
  if (!b) return a;
  return (b.computedAt ?? -1) >= (a.computedAt ?? -1) ? b : a;
}

/**
 * True when a status disagrees with the branch listing on a field the hints
 * take from the listing — the signal that the listing is stale and should be
 * re-fetched. Exported for tests.
 *
 * 日本語
 * ステータスが、ヒントの元にしているブランチ一覧の項目と食い違っていれば true。一覧が古くなっていて
 * 再取得すべきだという合図になる。テスト用に export している。
 * 【補足】比較対象は detached かどうか、upstream の有無、ahead/behind の数。
 */
export function listingContradictsStatus(
  data: DaemonGitBranchesResult,
  status: DaemonWorkspaceGitStatus,
): boolean {
  if (status.detached !== undefined && status.detached !== data.detached) {
    return true;
  }
  const head = data.local.find((b) => b.isHead);
  if (!head) return false;
  // The status cannot express a gone upstream (it reports the configured
  // tracking as present), so the listing's `upstreamGone` is not a
  // disagreement — only a genuinely set/unset upstream is.
  // 日本語: ステータスは「消えた upstream」を表現できない（設定上の追跡先を存在するものとして報告する）
  // ので、一覧の `upstreamGone` は食い違いとは見なさない。本当に設定あり / なしが違う場合だけが食い違い。
  const upstreamComparable = !head.upstreamGone;
  return (
    (upstreamComparable &&
      status.hasUpstream !== undefined &&
      status.hasUpstream !== Boolean(head.upstream)) ||
    (status.ahead !== undefined && status.ahead !== head.ahead) ||
    (status.behind !== undefined && status.behind !== head.behind)
  );
}

// 【補足】ブランチピッカー本体のコンポーネント。状態（useState）と参照（useRef）が非常に多いので、
// 大まかな構成を書いておく:
// 1. 状態定義: 一覧データ、読み込み中/エラー、フッターのメッセージ、入力モード（新規ブランチ・ref 指定など）、
//    stash/破棄パネル、リモート管理画面、フォーカス復元用の ref 群
// 2. データ取得: fetchBranches（ブランチ一覧）、fetchStatus（作業ツリーの状態）、fetchRemotes
// 3. 副作用（useEffect）: 開いた時のリセットと取得、状態の保存、古い一覧の再取得、フォーカス復元
// 4. 操作ハンドラ: checkout / 新規作成 / pull / push / stash / 破棄 / リモートの追加・変更・削除
// 5. 描画: ブランチ一覧画面 or リモート管理画面
// 【補足】React の関数コンポーネントは描画のたびに関数全体が再実行される。値を描画間で保持するには
// useState（変わると再描画される）か useRef（変えても再描画されない入れ物）を使う。
export function BranchPickerPopover({
  open,
  onOpenChange,
  workspaceCwd,
  gitCwd,
  gitSessionId,
  side = 'bottom',
  onBranchChanged,
  status,
  onStatusRefreshed,
  onOpenDiff,
  onOpenCommit,
  onOpenWorktrees,
  onOpenLog,
  onCreateWorktreeBranch,
  onHandoff,
  preservedStateRef,
  children,
}: BranchPickerPopoverProps) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const ws = useMemo(
    () => client.workspaceByCwd(workspaceCwd),
    [client, workspaceCwd],
  );
  // 【補足】ws はこのワークスペース用のデーモン API クライアント。useMemo で client / workspaceCwd が
  // 変わったときだけ作り直す（毎回作ると依存する useCallback/useEffect が毎回やり直しになるため）。
  // scopeKey は「どのワークスペース / git ディレクトリ / セッションか」を表すキー。区切りに NUL 文字（\0）を
  // 使うのは、パスに含まれえない文字なので連結しても曖昧にならないため。
  // restoredOnMount は、マウント時点で開いていて、保存済み状態が同じスコープのものなら、それを復元に使う。
  const scopeKey = `${workspaceCwd}\0${gitCwd ?? ''}\0${gitSessionId ?? ''}`;
  const restoredOnMount =
    open && preservedStateRef?.current?.scopeKey === scopeKey
      ? preservedStateRef.current
      : null;
  const prevOpenScopeRef = useRef<string | null>(
    restoredOnMount !== null ? scopeKey : null,
  );
  // 【補足】ブランチ一覧（data）と、その読み込み・エラー状態。statusMsg / statusType はフッターに出す
  // 1 行メッセージ（「main に切り替えました」等）とその種類。
  const [data, setData] = useState<DaemonGitBranchesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusType, setStatusType] = useState<
    'info' | 'error' | 'success' | 'warning'
  >('info');
  // 【補足】以下の入力状態は restoredOnMount があればその値で初期化する（閉じて開き直しても入力が残る）。
  // newBranchMode: 新規ブランチ名の入力欄を出しているか / checkoutRefMode: 任意の ref を入力して checkout する欄 /
  // createBranchMode: detached worktree をブランチ化する名前の入力欄。
  const [search, setSearch] = useState(restoredOnMount?.search ?? '');
  const [newBranchMode, setNewBranchMode] = useState(
    restoredOnMount?.newBranchMode ?? false,
  );
  const [newBranchName, setNewBranchName] = useState(
    restoredOnMount?.newBranchName ?? '',
  );
  const [checkoutRefMode, setCheckoutRefMode] = useState(
    restoredOnMount?.checkoutRefMode ?? false,
  );
  const [checkoutRefValue, setCheckoutRefValue] = useState(
    restoredOnMount?.checkoutRefValue ?? '',
  );
  const [createBranchMode, setCreateBranchMode] = useState(
    restoredOnMount?.createBranchMode ?? false,
  );
  const [createBranchValue, setCreateBranchValue] = useState(
    restoredOnMount?.createBranchValue ?? '',
  );
  // 【補足】busyAction: 実行中の操作の識別子（'pull' 等）。null なら何も実行していない。二重実行防止と
  // スピナー表示に使う。pullBlocked: 未コミット変更で pull/checkout が拒否され、stash / 破棄パネルを出している状態。
  // confirmDiscard: 「変更を破棄」ボタンが 1 回押されて確認待ち（2 回押しで実行）の状態。
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pullBlocked, setPullBlocked] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Daemon explanation shown in the panel instead of the fixed blocked line
  // when the refusal carried one worth reading — a discard the daemon
  // refused (force_unsupported). While set, the Discard action is hidden:
  // the daemon has declared it impossible for this workspace, so offering
  // it again could only loop the same refusal.
  // 日本語: 拒否に読む価値のある説明が付いていた場合（デーモンが破棄を拒否した force_unsupported）に、
  // 固定の「ブロックされました」行の代わりにパネルへ表示するデーモンの説明。これが設定されている間は
  // 「破棄」操作を隠す。デーモンがこのワークスペースでは不可能だと宣言しているので、再提示しても
  // 同じ拒否を繰り返すだけだから。
  const [pullBlockedDetail, setPullBlockedDetail] = useState<string | null>(
    null,
  );
  // Which action the resolution panel belongs to: null is the pull panel;
  // a ref is the checkout that was refused, and the panel's buttons retry
  // that checkout with the chosen resolution.
  // 日本語: 解決パネル（stash / 破棄）がどの操作に属するか。null なら pull のパネル。ref が入っていれば
  // 拒否された checkout のもので、パネルのボタンは選んだ解決方法でその checkout を再試行する。
  const [blockedCheckoutRef, setBlockedCheckoutRef] = useState<string | null>(
    null,
  );
  // Whether the footer currently shows a stash-restore warning: the only
  // signal that the user's changes sit in a stash entry, so it must survive
  // the reopen reset below even when the pull settled while closed.
  // 日本語: フッターに stash 復元の警告を表示中かどうか。ユーザーの変更が stash エントリに入ったままだと
  // 知らせる唯一の手掛かりなので、ポップオーバーが閉じている間に pull が終わった場合でも、下にある
  // 開き直し時のリセットで消えてはならない。
  const stickyWarningRef = useRef(false);
  // The standing sticky warning while the remotes view is up: a remotes
  // mutation's own footer (add/remove status) would otherwise overwrite
  // the only in-product record of the stash entry AND disarm its flag.
  // 日本語: リモート管理画面を表示している間の、継続中の sticky 警告の退避先。リモート操作自身のフッター
  // （追加 / 削除の結果）が、stash エントリについての製品内唯一の記録を上書きし、さらにフラグも解除して
  // しまうのを防ぐ。
  const remotesStickySnapshotRef = useRef<string | null>(null);
  // 【補足】各セクションの折りたたみ状態。最近・ローカルは開いた状態、リモート・タグは件数が多くなりがちなので
  // 初期状態で折りたたむ。Record<K, V> は「キー K から値 V へのマップ」を表す型（Java の Map<K,V> に近い）。
  const [collapsed, setCollapsed] = useState<Record<SectionKey, boolean>>({
    recent: false,
    local: false,
    remote: true,
    tags: true,
  });
  const [view, setView] = useState<'branches' | 'remotes'>(
    restoredOnMount?.view ?? 'branches',
  );
  // 【補足】リモート管理画面用の状態: リモート一覧、読み込み中、エラー、追加フォームの名前と URL。
  const [remotes, setRemotes] = useState<DaemonGitRemoteInfo[] | null>(null);
  const [remotesLoading, setRemotesLoading] = useState(false);
  const [remotesError, setRemotesError] = useState<string | null>(null);
  const [remoteName, setRemoteName] = useState(
    restoredOnMount?.remoteName ?? '',
  );
  const [remoteUrl, setRemoteUrl] = useState(restoredOnMount?.remoteUrl ?? '');
  // The two-click remove confirm: holds the armed remote's name, or null.
  // （2 回押しの削除確認: 1 回目が押された（確認待ちの）リモート名。無ければ null）
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // The row whose removal is in flight: busyAction only says a removal is
  // running, not which row, and the row needs that to show its spinner.
  // 日本語: 削除処理中の行。busyAction は「削除が実行中」としか言わず、どの行かは分からないが、
  // 行にスピナーを出すにはそれが必要。
  const [removingName, setRemovingName] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Focus target when leaving the remotes view, so the view switch does not
  // drop keyboard focus to document.body.
  // 日本語: リモート管理画面から戻るときのフォーカス先。画面切り替えでキーボードフォーカスが
  // document.body に落ちないようにする（キーボード操作・スクリーンリーダー利用者のため）。
  const manageRemotesRef = useRef<HTMLButtonElement>(null);
  // Set by closeRemotes and consumed once the branches view commits (the
  // target row is unmounted while the remotes view is up).
  // 日本語: closeRemotes で立て、ブランチ一覧画面が描画（commit）された後に消費する
  // （リモート画面の表示中はフォーカス先の行がアンマウントされていて、すぐにはフォーカスできないため）。
  const pendingManageFocusRef = useRef(false);
  // The add-form input that held focus when a mutation started: disabling
  // the inputs blurs them in real browsers, so focus is restored once the
  // mutation settles (see the busyAction effect below).
  // 日本語: 変更操作の開始時にフォーカスを持っていた追加フォームの入力欄。実ブラウザでは入力欄を disabled に
  // するとフォーカスが外れるので、操作完了後にフォーカスを戻す（下の busyAction の effect を参照）。
  const addFocusRestoreRef = useRef<string | null>(null);
  // The row whose removal is in flight: disabling every remove button
  // blurs the armed one, and success unmounts its row, so focus is
  // restored once the mutation settles (back button if the row is gone).
  // 日本語: 削除処理中の行。全ての削除ボタンを disabled にすると確認待ちのボタンからフォーカスが外れ、
  // 成功すればその行自体が消えるので、完了後にフォーカスを戻す（行が無くなっていれば「戻る」ボタンへ）。
  const removeFocusRestoreRef = useRef<string | null>(null);
  // The in-content element (by testid) that held focus when the mutation
  // started: the settle effect skips its restore when the user re-lent
  // focus to a DIFFERENT in-content element mid-flight (the search box
  // stays enabled during a mutation), so a settle never yanks focus out
  // of a control the user moved to on purpose.
  // 日本語: 変更操作の開始時にフォーカスを持っていたポップオーバー内の要素（testid で記録）。処理中に
  // ユーザーが別のポップオーバー内要素へフォーカスを移していた場合（変更操作中も検索欄は有効）、
  // 完了時のフォーカス復元をスキップする。ユーザーが意図して移した操作部品からフォーカスを奪わないため。
  const mutationStartFocusRef = useRef<string | null>(null);
  // 【補足】requestIdRef は「最新のリクエスト番号」。非同期の取得が完了した時点で番号が変わっていれば、
  // より新しいリクエストが出ているので古い結果を捨てる（レース対策の定番パターン）。
  const requestIdRef = useRef(0);
  // Separate from requestIdRef: handleRemoteRemove calls fetchBranches,
  // which would otherwise invalidate the remotes request it is paired with.
  // 日本語: requestIdRef とは別に持つ。handleRemoteRemove は fetchBranches を呼ぶので、共有すると
  // 対になっているリモート一覧のリクエストまで無効にしてしまう。
  const remotesRequestIdRef = useRef(0);
  // Wall-clock time the current listing was received; lets a status the
  // daemon computed later trigger a listing re-fetch (see the effect below).
  // 日本語: 現在の一覧を受け取った実時刻。デーモンがそれより後に計算したステータスが来たら、一覧の再取得の
  // きっかけにする（下の effect を参照）。
  const [listingFetchedAt, setListingFetchedAt] = useState<number>();
  // The popover's own on-open status fetch, so every entry point (sidebar
  // chip, composer chip, environment panel) sees fresh counters instead of
  // whatever its caller last polled.
  // 日本語: ポップオーバー自身が開いた時に行うステータス取得の結果。どの入口（サイドバーのチップ、入力欄の
  // チップ、環境パネル）から開いても、呼び出し元が最後にポーリングした値ではなく新しいカウンタを見られるようにする。
  const [liveStatus, setLiveStatus] = useState<DaemonWorkspaceGitStatus>();
  const statusRequestIdRef = useRef(0);
  // 【補足】reconciledAtRef: 一覧の再取得を一度実施したステータスの computedAt。同じステータスで何度も
  // 再取得しないための記録（下の「古い一覧の再取得」effect で使う）。
  const reconciledAtRef = useRef<number | undefined>(undefined);
  // Held in a ref so an inline callback from the parent doesn't re-arm the
  // open effect on every render (callback → setState → render → refetch…).
  // 日本語: ref に保持するのは、親がインライン関数を渡した場合に、描画のたびに開いた時の effect が
  // 再実行されるのを防ぐため（コールバック → setState → 再描画 → 再取得… の無限ループになる）。
  // 【補足】「最新のコールバックを ref に入れておき、effect の依存配列には入れない」という React の定番手法。
  const onStatusRefreshedRef = useRef(onStatusRefreshed);
  onStatusRefreshedRef.current = onStatusRefreshed;
  // The busy state mirrored into a ref: the open effect reads it without
  // re-running the open reset on every mutation state flip.
  // 日本語: 実行中状態を ref にも写しておく。開いた時の effect がこれを読んでも、変更操作の状態が
  // 切り替わるたびに開いた時のリセットが再実行されないようにするため。
  const busyActionRef = useRef(busyAction);
  busyActionRef.current = busyAction;

  // `silent` is the post-action refresh: the listing on screen is stale but
  // usable, so the refresh must neither raise the placeholder the render gate
  // swaps those rows for nor replace them with its own error.
  // 日本語: `silent` は操作後の再取得。画面上の一覧は古いが使える状態なので、再取得中に
  // 一覧の行を「読み込み中」表示に差し替えたり、再取得自身のエラーで置き換えたりしてはならない。
  // 【補足】呼び出し元: 開いた時の effect（silent=false）、refreshAfterAction（silent=true）など。
  // useCallback は依存配列（ws, gitCwd, gitSessionId）が変わらない限り同じ関数オブジェクトを返す。
  const fetchBranches = useCallback(
    async (silent = false) => {
      const requestId = ++requestIdRef.current;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const result =
          gitSessionId === undefined
            ? await ws.workspaceGitBranches(gitCwd)
            : await ws.workspaceGitBranches(gitCwd, gitSessionId);
        if (requestId !== requestIdRef.current) return;
        setData(result);
        setListingFetchedAt(Date.now());
      } catch (err) {
        if (requestId !== requestIdRef.current || silent) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [ws, gitCwd, gitSessionId],
  );

  // 【補足】作業ツリーのステータス（変更数・ahead/behind 等）を取得し、liveStatus に入れて親にも通知する。
  const fetchStatus = useCallback(async () => {
    const requestId = ++statusRequestIdRef.current;
    try {
      // Mirrors the app-level poll: a worktree `?cwd=` read always computes
      // directly, so `wait` only matters for the workspace root.
      // 日本語: アプリ全体のポーリングと同じ呼び方。worktree を `?cwd=` で読む場合は常にその場で計算される
      // ので、`wait`（計算完了を待つ）が意味を持つのはワークスペースのルートの場合だけ。
      const fresh = await ws.workspaceGit(
        gitCwd ? { cwd: gitCwd, sessionId: gitSessionId } : { wait: true },
      );
      if (requestId !== statusRequestIdRef.current) return;
      setLiveStatus(fresh);
      onStatusRefreshedRef.current?.(fresh);
    } catch {
      // Keep whatever the caller passed; the hints degrade to the listing.
      // （呼び出し元から渡された値をそのまま使う。ヒントは一覧の情報だけで出す劣化動作になる）
    }
  }, [ws, gitCwd, gitSessionId]);

  // Re-read the listing and the status together so the hints never mix a
  // fresh listing with a pre-action tree snapshot.
  // 日本語: 一覧とステータスをまとめて読み直す。新しい一覧と、操作前の作業ツリーのスナップショットが
  // 混ざったヒントにならないようにするため。checkout / pull / push 等の操作成功後に呼ばれる。
  const refreshAfterAction = useCallback(async () => {
    await fetchBranches(true);
    void fetchStatus();
  }, [fetchBranches, fetchStatus]);

  // A status or remotes list fetched for a previous workspace must not
  // seed the next one; focus the user lent to that workspace's controls
  // must not be restored onto the next workspace's panel either.
  // 日本語: 前のワークスペース用に取得したステータスやリモート一覧を、次のワークスペースの初期値に使っては
  // ならない。前のワークスペースの操作部品に向けたフォーカスを、次のワークスペースのパネルに復元してもならない。
  // 【補足】そのため ws / gitCwd / gitSessionId が変わったら、リクエスト番号を進めて進行中の結果を無効化し、
  // 復元用の ref をクリアする。
  useEffect(() => {
    setLiveStatus(undefined);
    statusRequestIdRef.current++;
    remotesRequestIdRef.current++;
    addFocusRestoreRef.current = null;
    removeFocusRestoreRef.current = null;
    remotesStickySnapshotRef.current = null;
  }, [ws, gitCwd, gitSessionId]);

  // 【補足】ヒント計算に使うステータス。親から渡された status と自分で取得した liveStatus のうち新しい方。
  const effectiveStatus = useMemo(
    () => newerStatus(status, liveStatus),
    [status, liveStatus],
  );

  // 【補足】入力状態が変わるたびに preservedStateRef へ書き出す（閉じたら null に戻す）。
  // これにより、呼び出し元のコンポーネントが再マウントされても入力途中の状態を復元できる。
  useEffect(() => {
    if (!preservedStateRef) return;
    if (!open) {
      preservedStateRef.current = null;
      return;
    }
    preservedStateRef.current = {
      scopeKey,
      search,
      newBranchMode,
      newBranchName,
      checkoutRefMode,
      checkoutRefValue,
      createBranchMode,
      createBranchValue,
      view,
      remoteName,
      remoteUrl,
    };
  }, [
    preservedStateRef,
    open,
    scopeKey,
    search,
    newBranchMode,
    newBranchName,
    checkoutRefMode,
    checkoutRefValue,
    createBranchMode,
    createBranchValue,
    view,
    remoteName,
    remoteUrl,
  ]);

  // 【補足】開いた時の処理。手順:
  // 1. 閉じたら「前回開いたスコープ」をリセットして終了
  // 2. 開くたびにブランチ一覧とステータスを取得する
  // 3. 同じスコープで開き直した場合（状態を復元した場合など）は入力状態をリセットしない
  // 4. 別のスコープなら、検索・入力モード・リモート画面・パネル類をすべて初期化し、
  //    stash 警告だけは残す（下の既存コメント参照）。最後に検索欄へフォーカスする
  //    （setTimeout 50ms はポップオーバーの描画・アニメーション完了を待つため【推測】）
  useEffect(() => {
    if (!open) {
      prevOpenScopeRef.current = null;
      return;
    }
    const sameOpenScope = prevOpenScopeRef.current === scopeKey;
    prevOpenScopeRef.current = scopeKey;
    void fetchBranches();
    void fetchStatus();
    if (sameOpenScope) return;
    setSearch('');
    setNewBranchMode(false);
    setCheckoutRefMode(false);
    setCreateBranchMode(false);
    setNewBranchName('');
    setCheckoutRefValue('');
    setCreateBranchValue('');
    setView('branches');
    setRemotes(null);
    setRemotesError(null);
    setRemoteName('');
    setRemoteUrl('');
    setConfirmRemove(null);
    // A dismissal while the remotes view was up (outside click, trigger
    // toggle) never runs closeRemotes, so the snapshot can still be
    // held here: restore it — message AND flag — rather than dropping
    // the only record of the stash entry. Gated on no in-flight
    // mutation: a settling mutation lands its own footer after this
    // restore would run, overwriting it — the held snapshot is
    // restored on a later open once the mutation has settled.
    // 日本語: リモート管理画面の表示中に閉じられた場合（外側クリック、トリガーの再クリック）は closeRemotes が
    // 走らないので、退避した警告がここにまだ残っていることがある。それを — メッセージとフラグの両方 —
    // 復元し、stash エントリの唯一の記録を失わないようにする。ただし変更操作が実行中でない場合に限る:
    // 完了間際の操作は、この復元の後に自分のフッターを書き込んで上書きしてしまうため。その場合、
    // 退避した警告は操作が完了した後の次回オープン時に復元される。
    if (!busyActionRef.current) {
      const stickySnapshot = remotesStickySnapshotRef.current;
      remotesStickySnapshotRef.current = null;
      // A warning armed at open time is the same warning the
      // snapshot holds (a view-up dismissal never disarms it) or a
      // newer one — either way the standing warning wins and the
      // held snapshot is dropped.
      // 日本語: 開いた時点で有効な警告は、退避分と同じ警告（画面表示中に閉じても解除されない）か、
      // より新しい警告のどちらか。どちらにしても現在の警告を優先し、退避分は捨てる。
      if (stickySnapshot && !stickyWarningRef.current) {
        setStatusMsg(stickySnapshot);
        setStatusType('warning');
        stickyWarningRef.current = true;
      }
    }
    if (!stickyWarningRef.current) setStatusMsg(null);
    setPullBlocked(false);
    setConfirmDiscard(false);
    setPullBlockedDetail(null);
    setBlockedCheckoutRef(null);
    setTimeout(() => searchRef.current?.focus(), 50);
  }, [open, scopeKey, fetchBranches, fetchStatus]);

  // The listing is fetched once on open. If a status the daemon computed
  // after that disagrees with it (upstream unset, HEAD detached, new commits
  // from a terminal), re-fetch the listing so the rows follow the repo rather
  // than the snapshot — once per status, so a persistent disagreement can't
  // loop.
  //
  // 日本語
  // 一覧は開いた時に 1 回だけ取得する。その後にデーモンが計算したステータスが一覧と食い違っていたら
  // （upstream が外れた、HEAD が detached になった、ターミナルで新しいコミットが作られた等）、
  // 一覧の行がスナップショットではなく実際のリポジトリに追従するよう再取得する。ただし同じステータスに
  // つき 1 回だけ。食い違いが続いても無限ループにならないようにするため。
  useEffect(() => {
    if (!open || !data || !effectiveStatus || listingFetchedAt === undefined)
      return;
    const at = effectiveStatus.computedAt;
    if (at === undefined || at <= listingFetchedAt) return;
    if (reconciledAtRef.current === at) return;
    if (!listingContradictsStatus(data, effectiveStatus)) return;
    reconciledAtRef.current = at;
    void fetchBranches();
  }, [open, data, effectiveStatus, listingFetchedAt, fetchBranches]);

  // Radix's dismiss layer listens for Escape on the owner document in the
  // capture phase and checks only `event.key === 'Escape'` (no IME guard),
  // so a composition-cancelling Escape in the search/add inputs would both
  // tear down the view (or the popover) and — via the layer's
  // preventDefault — swallow the native composition cancel. Mask the key
  // from the capture-phase listener and restore it before the event
  // reaches the focused input, mirroring DialogShell.preserveImeEscape.
  //
  // 日本語
  // Radix（UI ライブラリ）の dismiss レイヤーは、所有ドキュメント上で Escape をキャプチャフェーズで監視し、
  // `event.key === 'Escape'` しか見ない（IME 変換中かどうかを確認しない）。そのため、検索欄や追加フォームで
  // 日本語入力などの変換を取り消すための Escape が、画面（またはポップオーバー）を閉じてしまい、さらに
  // レイヤーの preventDefault によって本来の変換キャンセルまで握りつぶされる。そこでキャプチャフェーズの
  // リスナーからはキーを隠し、イベントがフォーカス中の入力欄に届く前に元に戻す。
  // DialogShell.preserveImeEscape と同じ手法。
  // 【補足】手順:
  // 1. window のキャプチャフェーズ（最も早い段階）で keydown を受け取る
  // 2. IME 変換中（isComposing か keyCode 229）の Escape なら、event.key を 'Process' に見せかける
  //    → Radix の document リスナーは Escape だと気付かない
  // 3. document の 1 回限りのリスナーで、見せかけのプロパティを削除して元の 'Escape' に戻す
  // 日本語入力ユーザーにとっては重要で、これが無いと変換取り消しのたびにポップオーバーが閉じてしまう。
  useEffect(() => {
    if (!open) return;
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () => {
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
    };
  }, [open]);

  // 【補足】フッターにメッセージを出す共通関数。種類が 'warning' のときだけ sticky 扱い
  // （stash の記録など、ユーザーが見落としてはいけない警告）にする。
  const showStatus = useCallback(
    (msg: string, type: 'info' | 'error' | 'success' | 'warning' = 'info') => {
      setStatusMsg(msg);
      setStatusType(type);
      stickyWarningRef.current = type === 'warning';
    },
    [],
  );

  // 【補足】stash / 破棄の解決パネルを閉じ、関連状態と sticky 警告をリセットする。
  const clearPullPanel = useCallback(() => {
    setPullBlocked(false);
    setConfirmDiscard(false);
    setPullBlockedDetail(null);
    setBlockedCheckoutRef(null);
    // The panel hides the status line while it is up; drop that stale
    // blocked message too so a competing action starts from a clean footer.
    // 日本語: パネル表示中はステータス行が隠れている。その古い「ブロックされました」メッセージも消し、
    // 別の操作が空のフッターから始められるようにする。
    setStatusMsg(null);
    stickyWarningRef.current = false;
  }, []);

  // 【補足】ブランチ / ref の切り替え（checkout）。opts で stash（変更を退避してから切り替え）か
  // force（変更を破棄して切り替え）を指定できる。流れ:
  // 1. 実行中の操作があれば何もしない（二重実行防止）
  // 2. デーモンの checkout API を呼ぶ（長めのタイムアウト付き）
  // 3. 成功: stash エントリが残った場合は sticky 警告を出してポップオーバーを開いたままにする。
  //    通常は成功メッセージを出して閉じる
  // 4. 失敗: 未コミット変更による拒否なら解決パネルを出す。それ以外はデーモンのメッセージを表示する
  // 5. 失敗時も作業ツリーが動いた可能性があるので、一覧とステータスを再取得する
  const handleCheckout = useCallback(
    async (ref: string, opts?: { stash?: boolean; force?: boolean }) => {
      if (busyAction) return;
      // A plain checkout is a competing action and dismisses any standing
      // panel; a resolution keeps its own panel mounted (with the button
      // spinner) while the request is in flight, like the pull panel.
      // 日本語: 通常の checkout は競合する操作なので、表示中のパネルを閉じる。解決操作（stash/force）の場合は、
      // pull のパネルと同様、リクエスト中も自分のパネルを（ボタンのスピナー付きで）表示し続ける。
      if (!opts) clearPullPanel();
      const action = opts?.stash
        ? 'checkoutStash'
        : opts?.force
          ? 'checkoutDiscard'
          : 'checkout';
      setBusyAction(action);
      try {
        const result = await ws.workspaceGitCheckout(
          ref,
          gitCwd,
          gitSessionId,
          opts,
          GIT_CHECKOUT_FETCH_TIMEOUT_MS,
        );
        clearPullPanel();
        if (result.stashSha) {
          // The kept entry is the only record of where the changes went;
          // render it sticky like the pull stash warnings. Name the ref the
          // user clicked, not the resolved HEAD (a tag detaches to a SHA).
          // 日本語: 残した stash エントリは、変更がどこへ行ったかを示す唯一の記録なので、pull の stash 警告と
          // 同様に sticky で表示する。表示する名前は、解決後の HEAD ではなくユーザーがクリックした ref
          // （タグを checkout すると SHA の detached になるため）。
          showStatus(
            t('branchPicker.checkoutStashKept', {
              branch: ref,
              sha: result.stashSha,
            }),
            'warning',
          );
          onBranchChanged?.();
          // Keep the picker open so the warning is painted now: closing in
          // the same update would hide the only record of the changes
          // until the next reopen. The pull flow stays open for the same
          // reason; plain checkouts keep the close-on-success contract.
          // The open list AND the tree snapshot are stale after the switch
          // (the hints would keep reporting uncommitted changes for a clean
          // tree); re-read both silently, like the pull flow's refresh.
          //
          // 日本語
          // 警告がすぐ表示されるよう、ピッカーは開いたままにする。同じ更新で閉じてしまうと、変更の唯一の記録が
          // 次に開くまで見えなくなる。pull フローも同じ理由で開いたままにしており、通常の checkout だけが
          // 「成功したら閉じる」という約束を保つ。
          // 切り替え後は開いている一覧も作業ツリーのスナップショットも古い（綺麗な作業ツリーなのに、ヒントが
          // 未コミット変更ありと言い続けてしまう）ので、pull フローの再取得と同様に両方を静かに読み直す。
          void refreshAfterAction();
        } else {
          showStatus(t('branchPicker.checkedOut', { branch: ref }), 'success');
          onBranchChanged?.();
          onOpenChange(false);
        }
      } catch (err) {
        if (isDirtyWorkingTreeError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(ref);
          setConfirmDiscard(false);
          setPullBlockedDetail(null);
          showStatus(t('branchPicker.checkoutBlocked'), 'error');
        } else if (isForceUnsupportedError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(ref);
          setConfirmDiscard(false);
          setPullBlockedDetail(pullErrorMessage(err));
          showStatus(t('branchPicker.checkoutBlocked'), 'error');
        } else {
          clearPullPanel();
          // The daemon's message carries git's own notice or the core's
          // explanation; the SDK's error message only names the route.
          // A kept stash entry is the only record of the user's changes:
          // render it sticky like the pull stash warnings, not a
          // dismissible error.
          //
          // 日本語
          // デーモンのメッセージには git 自身の通知や core の説明が入っている。SDK のエラーメッセージは
          // ルートを示すだけ。stash エントリが残った場合、それがユーザーの変更の唯一の記録なので、
          // 閉じられるエラーではなく、pull の stash 警告と同様の sticky 警告として表示する。
          const keptSha = daemonErrorBody(err)?.['stashSha'];
          showStatus(
            pullErrorMessage(err),
            typeof keptSha === 'string' ? 'warning' : 'error',
          );
        }
        // A failed resolution may still have moved the tree (a kept-stash
        // restore, a partial clean); re-read like the pull flow does. Not
        // awaited: the panel this catch opened must not sit disabled for a
        // listing round-trip it never needed.
        // 日本語: 解決操作が失敗しても、作業ツリーは動いている可能性がある（stash の復元、一部だけの掃除）ので、
        // pull フローと同様に読み直す。await しないのは、この catch で開いたパネルが、不要な一覧の往復通信の
        // 間ずっと無効状態のままになってはいけないため。
        // 【補足】`void promise` は「Promise を意図的に待たない」ことを示す書き方（lint の警告を避ける）。
        void refreshAfterAction();
      } finally {
        setBusyAction(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      gitSessionId,
      onBranchChanged,
      onOpenChange,
      showStatus,
      clearPullPanel,
      refreshAfterAction,
      t,
    ],
  );

  // 【補足】入力された名前で新しいブランチを作成して切り替える。名前は GitModePopover の
  // validateBranchName（git のブランチ名規則のチェック）で事前検証する。
  const handleNewBranch = useCallback(async () => {
    if (busyAction) return;
    if (!validateBranchName(newBranchName)) {
      // An empty name just means "not typed yet"; only explain the rejection
      // once the user has actually entered something invalid.
      // 日本語: 空の名前は「まだ入力していない」だけなので、実際に不正な値が入力された場合にのみ理由を表示する。
      if (newBranchName) {
        showStatus(t('branchPicker.invalidBranchName'), 'error');
      }
      return;
    }
    // Only an actual branch creation competes with the pull panel; a
    // rejected name leaves the resolution offer in place.
    // 日本語: pull パネルと競合するのは実際のブランチ作成だけ。名前が却下された場合は解決パネルをそのまま残す。
    clearPullPanel();
    setBusyAction('newBranch');
    try {
      if (gitSessionId === undefined) {
        await ws.workspaceGitCreateBranch(newBranchName, undefined, gitCwd);
      } else {
        await ws.workspaceGitCreateBranch(
          newBranchName,
          undefined,
          gitCwd,
          gitSessionId,
        );
      }
      showStatus(
        t('branchPicker.createdBranch', { branch: newBranchName }),
        'success',
      );
      onBranchChanged?.();
      onOpenChange(false);
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    gitSessionId,
    newBranchName,
    onBranchChanged,
    onOpenChange,
    showStatus,
    clearPullPanel,
    t,
  ]);

  // 【補足】「ref を指定して checkout」欄の Enter / ボタンで呼ばれる。前後の空白を除いて handleCheckout に渡す。
  const handleCheckoutRef = useCallback(async () => {
    if (!checkoutRefValue.trim()) return;
    await handleCheckout(checkoutRefValue.trim());
  }, [checkoutRefValue, handleCheckout]);

  // 【補足】detached な managed worktree を名前付きブランチにする。実処理は親から渡された onCreateWorktreeBranch。
  const handleCreateWorktreeBranch = useCallback(async () => {
    if (busyAction) return;
    const name = createBranchValue.trim();
    if (!name) return;
    if (!validateBranchName(name)) {
      // An invalid-but-typed name must explain the rejection; a silent
      // return makes Enter look like a dead key.
      // 日本語: 入力されたが不正な名前なら理由を説明する。黙って return すると Enter キーが効かないように見えてしまう。
      showStatus(t('branchPicker.invalidBranchName'), 'error');
      return;
    }
    clearPullPanel();
    setBusyAction('createWorktreeBranch');
    try {
      await onCreateWorktreeBranch?.(name);
      setCreateBranchMode(false);
      setCreateBranchValue('');
      onOpenChange(false);
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    createBranchValue,
    busyAction,
    onCreateWorktreeBranch,
    onOpenChange,
    onBranchChanged,
    showStatus,
    clearPullPanel,
    t,
  ]);

  // 【補足】セッションを worktree ⇔ ローカルのチェックアウト間で引き継ぐ。gitCwd がある（＝今 worktree 上）
  // なら 'local' へ、無ければ 'worktree' へ移動する。
  const handleHandoff = useCallback(async () => {
    if (busyAction || !onHandoff) return;
    clearPullPanel();
    setBusyAction('handoff');
    try {
      await onHandoff(gitCwd ? 'local' : 'worktree');
      onOpenChange(false);
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    onHandoff,
    gitCwd,
    onOpenChange,
    onBranchChanged,
    showStatus,
    clearPullPanel,
  ]);

  // 【補足】git push を実行する。setUpstream: true なので、upstream 未設定のブランチなら公開して追跡設定も行う。
  const handlePush = useCallback(async () => {
    if (busyAction) return;
    clearPullPanel();
    setBusyAction('push');
    try {
      const result =
        gitSessionId === undefined
          ? await ws.workspaceGitPush({ setUpstream: true }, gitCwd)
          : await ws.workspaceGitPush(
              { setUpstream: true },
              gitCwd,
              gitSessionId,
            );
      showStatus(result.output || t('branchPicker.pushSuccess'), 'success');
      await fetchBranches();
      onBranchChanged?.();
    } catch (err) {
      showStatus(err instanceof Error ? err.message : String(err), 'error');
      // A rejected push moves no local ref, so this re-read only picks up a
      // fetch that landed elsewhere — git's message above is the authority on
      // why. Awaited so the row spinner stays up until the re-read lands.
      // 日本語: 拒否された push はローカルの ref を何も動かさないので、この読み直しで拾えるのは別の場所で行われた
      // fetch の結果だけ — 拒否理由については上の git のメッセージが正しい情報源。読み直しが終わるまで
      // 行のスピナーを表示し続けるため await している。
      await refreshAfterAction();
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    gitSessionId,
    refreshAfterAction,
    fetchBranches,
    onBranchChanged,
    showStatus,
    clearPullPanel,
    t,
  ]);

  // 【補足】git pull（Update）を実行する。opts の stash / force は handleCheckout と同じ意味。
  // 結果の分岐:
  // - stashRestoreConflict: 退避した変更を戻す際にコンフリクトした → stash の SHA 付きで sticky 警告
  // - stashKept: stash エントリが残った / ずれた → デーモンの出力を sticky 警告として表示
  // - それ以外: 成功メッセージ
  // 失敗時: 未コミット変更による拒否なら解決パネルを出し、それ以外はエラー（stash が残れば警告）を表示する。
  const handlePull = useCallback(
    async (opts?: { stash?: boolean; force?: boolean }) => {
      if (busyAction) return;
      // A plain pull is a competing action and dismisses any standing
      // panel (including a checkout's); a resolution keeps its own panel
      // mounted while the request is in flight.
      // 日本語: 通常の pull は競合する操作なので、表示中のパネル（checkout のものも含む）を閉じる。
      // 解決操作の場合は、リクエスト中も自分のパネルを表示し続ける。
      if (!opts) clearPullPanel();
      const action = opts?.stash
        ? 'pullStash'
        : opts?.force
          ? 'pullDiscard'
          : 'pull';
      setBusyAction(action);
      setStatusMsg(null);
      try {
        const result =
          gitSessionId === undefined
            ? await ws.workspaceGitPull(opts, gitCwd, GIT_PULL_FETCH_TIMEOUT_MS)
            : await ws.workspaceGitPull(
                opts,
                gitCwd,
                gitSessionId,
                GIT_PULL_FETCH_TIMEOUT_MS,
              );
        // The resolution panel stays mounted (with its button spinner) while
        // its own action is in flight; it only closes once the pull settles.
        // 日本語: 解決パネルは自分の操作の実行中は（ボタンのスピナー付きで）表示され続け、pull が終わって初めて閉じる。
        clearPullPanel();
        if (result.stashRestoreConflict) {
          showStatus(
            t('branchPicker.pullStashConflict', {
              sha: result.stashSha ?? '',
            }),
            'warning',
          );
        } else if (result.stashKept) {
          // A kept or displaced stash entry: the output is the only record
          // of where it went, so render it sticky like the conflict case.
          // 日本語: stash エントリが残った、または位置がずれた: 出力がその行き先の唯一の記録なので、
          // コンフリクトの場合と同様に sticky で表示する。
          showStatus(result.output, 'warning');
        } else {
          showStatus(result.output || t('branchPicker.pullSuccess'), 'success');
        }
        await fetchBranches();
        onBranchChanged?.();
      } catch (err) {
        if (isDirtyWorkingTreeError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(null);
          setConfirmDiscard(false);
          setPullBlockedDetail(null);
          showStatus(t('branchPicker.pullBlocked'), 'error');
        } else if (isForceUnsupportedError(err)) {
          setPullBlocked(true);
          setBlockedCheckoutRef(null);
          setConfirmDiscard(false);
          setPullBlockedDetail(pullErrorMessage(err));
          showStatus(t('branchPicker.pullBlocked'), 'error');
        } else {
          clearPullPanel();
          showStatus(pullErrorMessage(err), 'error');
        }
        // A failed pull has usually still fetched (the force-reset shape
        // self-heals here; a deleted upstream ref defeats the fetch itself
        // and needs a prune). Not awaited: the resolution panel this catch
        // just opened must not sit disabled for a listing round-trip it
        // never needed.
        // 日本語: 失敗した pull でも、たいてい fetch 自体は済んでいる（強制リセットされた upstream の形は
        // ここで自然に回復する。削除された upstream ref の場合は fetch 自体が失敗し prune が必要）。
        // await しないのは、この catch で開いた解決パネルが不要な一覧の往復通信の間ずっと無効状態に
        // ならないようにするため。
        void refreshAfterAction();
      } finally {
        setBusyAction(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      gitSessionId,
      fetchBranches,
      refreshAfterAction,
      onBranchChanged,
      showStatus,
      clearPullPanel,
      t,
    ],
  );

  // `silent` is the post-refusal re-read: the list on screen is stale but
  // usable, so the refresh must neither raise the placeholder the render
  // gate swaps those rows for nor replace them with its own error (same
  // contract fetchBranches states for its silent refresh).
  // 日本語: `silent` は拒否後の読み直し。画面上の一覧は古いが使える状態なので、読み込み中表示に差し替えたり、
  // 読み直し自身のエラーで置き換えたりしてはならない（fetchBranches の silent と同じ約束）。
  // 【補足】リモート一覧（名前・fetch/push URL）をデーモンから取得する。エラー文は表示用に不可視文字を除去する。
  const fetchRemotes = useCallback(
    async (silent = false) => {
      const requestId = ++remotesRequestIdRef.current;
      if (!silent) setRemotesLoading(true);
      setRemotesError(null);
      try {
        const result = await ws.workspaceGitRemotes(gitCwd);
        if (requestId !== remotesRequestIdRef.current) return;
        setRemotes(result.remotes);
      } catch (err) {
        if (requestId !== remotesRequestIdRef.current) return;
        if (silent) return;
        setRemotesError(sanitizeStatusText(pullErrorMessage(err)));
      } finally {
        if (requestId === remotesRequestIdRef.current && !silent) {
          setRemotesLoading(false);
        }
      }
    },
    [ws, gitCwd],
  );

  // Only these daemon answers mean the displayed list is stale; every other
  // refusal (400 validation, 503 draining, transport failure) leaves the
  // usable list on screen and speaks through the footer alone.
  // 日本語: 表示中の一覧が古いことを意味するのは、これらのデーモンの応答だけ（既に存在する / そのリモートは
  // 無い / まだ設定に残っている）。それ以外の拒否（400 の入力検証、503 の停止処理中、通信失敗）では、
  // 使える一覧を画面に残したまま、フッターだけでエラーを伝える。
  const mutationMeansStaleList = useCallback((err: unknown): boolean => {
    const code = daemonErrorBody(err)?.['error'];
    return (
      code === 'remote_already_exists' ||
      code === 'no_such_remote' ||
      code === 'remote_still_configured'
    );
  }, []);

  // 【補足】「リモートを管理…」行から呼ばれ、リモート管理画面へ切り替える。
  const openRemotes = useCallback(() => {
    // Only a standing pull-resolution panel competes with the remotes view;
    // an unrelated sticky warning (a kept stash entry) must survive the
    // round trip, per stickyWarningRef's contract — so snapshot it: a
    // remotes mutation's own footer would otherwise overwrite the message
    // and disarm the flag.
    // 日本語: リモート管理画面と競合するのは、表示中の pull 解決パネルだけ。無関係な sticky 警告（残った
    // stash エントリ）は stickyWarningRef の約束どおり画面の往復を生き延びなければならない。そこで退避する:
    // そうしないとリモート操作自身のフッターがメッセージを上書きし、フラグも解除してしまう。
    if (pullBlocked) clearPullPanel();
    // Snapshot the standing warning only when one actually stands: a
    // snapshot held through a busy view-exit (a mutation settled after
    // the exit, disarming the flag) must not be nulled here before any
    // restore point consumes it.
    // 日本語: 退避するのは警告が実際に表示中の場合だけ。処理中に画面を出た際に保持されたままの退避分
    // （画面を出た後に操作が完了してフラグが解除された）を、どこかで復元される前にここで null にしてはならない。
    if (stickyWarningRef.current) {
      remotesStickySnapshotRef.current = statusMsg;
    }
    setNewBranchMode(false);
    setCheckoutRefMode(false);
    setConfirmRemove(null);
    // The query that found the "Manage Remotes…" action row must not carry
    // over as the remotes filter (typing "remote" to find the action would
    // otherwise open a panel filtered to nothing).
    // 日本語: 「リモートを管理…」行を見つけるのに使った検索語を、リモート画面の絞り込みとして持ち越してはならない
    // （そうしないと、その行を探すため「remote」と入力した結果、何も表示されないパネルが開いてしまう）。
    setSearch('');
    setView('remotes');
    void fetchRemotes();
  }, [pullBlocked, clearPullPanel, fetchRemotes, statusMsg]);

  // 【補足】リモート画面が（状態の復元などで）未取得のまま表示されている場合に一覧を取得する。
  useEffect(() => {
    if (
      open &&
      view === 'remotes' &&
      remotes === null &&
      !remotesLoading &&
      !remotesError
    ) {
      void fetchRemotes();
    }
  }, [open, view, remotes, remotesLoading, remotesError, fetchRemotes]);

  // 【補足】リモート管理画面から「戻る」でブランチ一覧画面へ戻る。
  const closeRemotes = useCallback(() => {
    setView('branches');
    setConfirmRemove(null);
    setSearch('');
    // The row that opens the panel is unmounted while the remotes view is
    // up, so focus can only be restored after the branches view commits.
    // 日本語: パネルを開く行はリモート画面の表示中はアンマウントされているので、フォーカスを戻せるのは
    // ブランチ画面が描画された後になる（下の effect で処理）。
    pendingManageFocusRef.current = true;
    // Restore the sticky warning the view entry snapshotted — through
    // showStatus so the sticky flag is re-armed, not just the text. Not
    // while a mutation is in flight: its settle lands its own footer
    // after this restore would run, overwriting it — the held snapshot
    // is restored on the next open instead.
    // 日本語: 画面に入る時に退避した sticky 警告を復元する。テキストだけでなく sticky フラグも立て直すため
    // showStatus 経由で行う。変更操作の実行中は行わない: 完了時に自分のフッターを書き込み、この復元を
    // 上書きしてしまうため。その場合、退避分は次回オープン時に復元される。
    if (!busyAction) {
      const snapshot = remotesStickySnapshotRef.current;
      remotesStickySnapshotRef.current = null;
      if (snapshot) showStatus(snapshot, 'warning');
    }
  }, [busyAction, showStatus]);

  // 【補足】リモート画面から戻った後、「リモートを管理…」行へフォーカスを戻す effect。
  useEffect(() => {
    if (view !== 'branches' || !pendingManageFocusRef.current) return;
    pendingManageFocusRef.current = false;
    // The row renders only when the listing and the action filter allow it;
    // fall back to the search box rather than leaving focus on the body.
    // A disabled button swallows focus(), and the row is disabled while a
    // mutation is in flight, so test focusability rather than presence.
    // 日本語: この行は一覧と操作行の絞り込みが許すときだけ描画されるので、無ければ body にフォーカスを
    // 残すのではなく検索欄に戻す。disabled のボタンは focus() を無視し、変更操作の実行中はこの行が
    // disabled になるので、存在ではなくフォーカス可能かどうかで判定する。
    const target = manageRemotesRef.current;
    if (target && !target.disabled) target.focus();
    else searchRef.current?.focus();
  }, [view]);

  // 【補足】リモートの追加・削除が完了した（busyAction が null に戻った）時のフォーカス復元 effect。手順:
  // 1. リモート画面でなければ復元用 ref を全部捨てる
  // 2. 実行中なら何もしない（完了を待つ）
  // 3. ポップオーバーが閉じられていたら捨てる（別インスタンスにフォーカスを奪われないように）
  // 4. ユーザーが処理中に別の要素へフォーカスを移していたら復元しない
  // 5. 追加フォームの入力欄に戻す / 削除ボタン（行が消えていれば「戻る」ボタン）に戻す
  useEffect(() => {
    if (view !== 'remotes') {
      // A mutation left mid-view has no blurred control left to restore;
      // drop the refs so a later re-entry cannot consume them stale.
      // 日本語: 処理中に画面を出た場合、フォーカスを戻すべき部品はもう無い。後で画面に再入した際に古い値を
      // 使ってしまわないよう ref を捨てる。
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      mutationStartFocusRef.current = null;
      return;
    }
    if (busyAction !== null) return;
    // Dismissed mid-mutation: the content is unmounted, so a root-scoped
    // lookup would fall back to the whole document — and could steal
    // focus into ANOTHER popover instance's remotes view.
    // 日本語: 処理中に閉じられた: 中身がアンマウントされているので、ルート基準の検索はドキュメント全体に
    // フォールバックしてしまい、「別の」ポップオーバーインスタンスのリモート画面にフォーカスを奪いかねない。
    if (!contentRef.current) {
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      mutationStartFocusRef.current = null;
      return;
    }
    // The user may have re-lent focus mid-flight (the search box never
    // disables): restoring then would yank it out of the control they
    // moved to on purpose. Skip when settle-time focus is an in-content
    // element that is neither the mutation-start element nor the
    // content root/body (a real-browser blur on disable lands on body).
    // 日本語: ユーザーが処理中にフォーカスを別の場所へ移している可能性がある（検索欄は無効化されない）。
    // その場合に復元すると、意図して移した部品からフォーカスを奪ってしまう。完了時点のフォーカスが
    // ポップオーバー内の要素で、かつ操作開始時の要素でも中身のルート / body でもない場合はスキップする
    // （実ブラウザでは disabled 化で外れたフォーカスは body に落ちる）。
    const startTestId = mutationStartFocusRef.current;
    mutationStartFocusRef.current = null;
    const activeAtSettle = getShadowAwareActiveElement(contentRef.current);
    if (
      activeAtSettle instanceof HTMLElement &&
      activeAtSettle !== contentRef.current &&
      contentRef.current.contains(activeAtSettle) &&
      (activeAtSettle.dataset.testid ?? null) !== startTestId
    ) {
      addFocusRestoreRef.current = null;
      removeFocusRestoreRef.current = null;
      return;
    }
    // Disabling the add inputs while the mutation ran blurred them; put
    // focus back once they are enabled again.
    // 日本語: 処理中に追加フォームの入力欄を disabled にしたためフォーカスが外れた。再び有効になったら戻す。
    const testId = addFocusRestoreRef.current;
    if (testId) {
      addFocusRestoreRef.current = null;
      const el = rootScope(contentRef.current).querySelector<HTMLElement>(
        `[data-testid="${testId}"]`,
      );
      const disabled =
        el instanceof HTMLInputElement || el instanceof HTMLButtonElement
          ? el.disabled
          : false;
      if (el && !disabled) el.focus();
      return;
    }
    // A remove that blurred its row's button: refocus it, or the panel's
    // back button when the row itself is gone (a successful removal).
    // 日本語: 削除で行のボタンからフォーカスが外れた: そのボタンに戻す。行自体が消えていれば（削除成功）
    // パネルの「戻る」ボタンにフォーカスする。
    const removedName = removeFocusRestoreRef.current;
    if (!removedName) return;
    removeFocusRestoreRef.current = null;
    let target: HTMLElement | null = null;
    for (const button of rootScope(
      contentRef.current,
    ).querySelectorAll<HTMLButtonElement>('[data-testid^="remote-remove-"]')) {
      if (
        button.dataset.testid === `remote-remove-${removedName}` &&
        !button.disabled
      ) {
        target = button;
        break;
      }
    }
    (
      target ??
      rootScope(contentRef.current).querySelector<HTMLElement>(
        '[data-testid="remotes-back"]',
      )
    )?.focus();
  }, [busyAction, view]);

  // 【補足】リモートの追加。流れ:
  // 1. 名前・URL の簡易チェック（空や '-' 始まりはオプションと誤解されうるので拒否）
  // 2. 現在のリクエスト番号とフォーカス位置を記録してからデーモンの API を呼ぶ
  // 3. 成功: 返ってきた最新一覧で置き換え、フォームと検索をクリアし、成功メッセージ
  // 4. 失敗: 不可視文字を除去したエラーを表示し、一覧が古い可能性がある応答なら静かに再取得
  const handleRemoteAdd = useCallback(async () => {
    if (busyAction) return;
    const name = remoteName.trim();
    const url = remoteUrl.trim();
    // UX-only guard against the obvious cases; the daemon remains the
    // authority on full name/URL validation and answers 400 with its own
    // message, which lands in the status bar below.
    // 日本語: 明らかなケースだけを弾く UX 用のガード。名前 / URL の完全な検証はデーモンが正であり、
    // 400 と独自のメッセージで応答し、それが下のステータスバーに表示される。
    if (!name || !url || name.startsWith('-') || url.startsWith('-')) {
      showStatus(t('branchPicker.remotes.invalidInput'), 'error');
      return;
    }
    const requestId = remotesRequestIdRef.current;
    setConfirmRemove(null);
    const active = getShadowAwareActiveElement(contentRef.current);
    mutationStartFocusRef.current =
      active instanceof HTMLElement ? (active.dataset.testid ?? null) : null;
    addFocusRestoreRef.current =
      active instanceof HTMLElement &&
      (active.dataset.testid === 'remote-add-name' ||
        active.dataset.testid === 'remote-add-url' ||
        active.dataset.testid === 'remote-add-submit')
        ? active.dataset.testid
        : null;
    setBusyAction('remoteAdd');
    try {
      const result = await ws.workspaceGitRemoteAdd(
        name,
        url,
        gitCwd,
        GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
      );
      if (requestId !== remotesRequestIdRef.current) return;
      setRemotes(result.remotes);
      // A silent re-read issued before this mutation must not overwrite
      // the post-write list when it lands.
      // （この変更より前に出した静かな再取得が後から届いても、書き込み後の一覧を上書きしないよう番号を進める）
      remotesRequestIdRef.current++;
      setRemoteName('');
      setRemoteUrl('');
      // A standing filter could hide the row the success footer just
      // named.
      // 日本語: 絞り込みが残っていると、成功メッセージで名前を出した行が隠れてしまう可能性がある。
      setSearch('');
      addFocusRestoreRef.current = 'remote-add-name';
      showStatus(
        t('branchPicker.remotes.added', {
          name: sanitizeRemoteDisplay(name),
        }),
        'success',
      );
    } catch (err) {
      if (requestId !== remotesRequestIdRef.current) return;
      // git echoes config-sourced names in its errors; the footer renders
      // verbatim, so sanitize at this display boundary too.
      // 日本語: git はエラー文に設定由来の名前をそのまま含める。フッターはそのまま表示するので、
      // この表示境界でも不可視文字を除去する。
      showStatus(sanitizeStatusText(pullErrorMessage(err)), 'error');
      // A refused add can mean the list is stale (409 already-exists for a
      // remote the panel does not show); re-read silently so the panel
      // converges without tearing down the rows and the typed draft.
      // 日本語: 追加が拒否されたのは一覧が古いせいかもしれない（パネルに無いリモートについての 409 既存エラー）。
      // 行や入力途中の値を壊さずにパネルが実態に追いつくよう、静かに再取得する。
      if (mutationMeansStaleList(err)) void fetchRemotes(true);
    } finally {
      setBusyAction(null);
    }
  }, [
    ws,
    busyAction,
    gitCwd,
    remoteName,
    remoteUrl,
    fetchRemotes,
    mutationMeansStaleList,
    showStatus,
    t,
  ]);

  // 【補足】リモートの削除（2 回押し確認の 2 回目で呼ばれる）。削除はそのリモートを指すブランチの追跡設定や
  // refs/remotes/<name>/* も消すため、成功・一部失敗のどちらでもブランチ一覧とステータスの再取得が必要になる。
  const handleRemoteRemove = useCallback(
    async (name: string) => {
      if (busyAction) return;
      const requestId = remotesRequestIdRef.current;
      setConfirmRemove(null);
      // Restore only focus the user actually lent: on platforms whose
      // buttons do not take focus on click (Safari) or on programmatic
      // triggers, the row button never held focus, so there is nothing to
      // restore and the settle effect must not yank focus elsewhere.
      // 日本語: ユーザーが実際に置いていたフォーカスだけを復元する。クリックでボタンにフォーカスが移らない
      // プラットフォーム（Safari）やプログラムからの実行では、行のボタンは一度もフォーカスを持っていないので、
      // 復元するものが無く、完了時の effect がフォーカスを他所へ移してもいけない。
      const active = getShadowAwareActiveElement(contentRef.current);
      mutationStartFocusRef.current =
        active instanceof HTMLElement ? (active.dataset.testid ?? null) : null;
      removeFocusRestoreRef.current =
        active instanceof HTMLElement &&
        active.dataset.testid === `remote-remove-${name}`
          ? name
          : null;
      setBusyAction('remoteRemove');
      setRemovingName(name);
      try {
        const result = await ws.workspaceGitRemoteRemove(
          name,
          gitCwd,
          GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
        );
        if (requestId !== remotesRequestIdRef.current) return;
        setRemotes(result.remotes);
        // A silent re-read issued before this mutation must not overwrite
        // the post-write list when it lands.
        // （この変更より前に出した静かな再取得が後から届いても、書き込み後の一覧を上書きしないようにする）
        remotesRequestIdRef.current++;
        showStatus(
          t('branchPicker.remotes.removed', {
            name: sanitizeRemoteDisplay(name),
          }),
          'success',
        );
        // Removal deletes refs/remotes/<name>/* and the tracking config of
        // any branch that pointed at it, so both the branch listing and the
        // chip's upstream state are stale now — refreshed in the
        // background: holding busyAction for a whole listing round trip
        // the remotes view never renders would leave focus parked on
        // document.body the entire time.
        // 日本語: 削除は refs/remotes/<name>/* と、そのリモートを指していたブランチの追跡設定を消すので、
        // ブランチ一覧もチップの upstream 状態も古くなる — これらはバックグラウンドで再取得する。リモート画面が
        // 表示しない一覧の往復通信の間ずっと busyAction を保持すると、その間フォーカスが document.body に
        // 置き去りになるため。
        void fetchBranches(true);
        void fetchStatus();
        onBranchChanged?.();
      } catch (err) {
        if (requestId !== remotesRequestIdRef.current) return;
        showStatus(sanitizeStatusText(pullErrorMessage(err)), 'error');
        // git deletes refs/remotes/<name>/* and the pointing branches'
        // upstream config BEFORE the section write, so every refusal that
        // proves or leaves that destruction — no-such-remote (another
        // client already removed it, refs and all), a lock-failed write,
        // or a split section whose other half survives the verification —
        // leaves the branch list and the upstream chip stale as well.
        // Issued in the SAME synchronous block as the staleness guard:
        // after an await the caller may have switched workspace, and a
        // refresh issued later would still carry this closure's
        // ws/gitCwd — seeding the NEW workspace's panel with the old
        // workspace's branches and status.
        //
        // 日本語
        // git は設定セクションの書き込み「より前に」refs/remotes/<name>/* と、指していたブランチの upstream 設定を
        // 削除する。そのため、その破壊が起きたことを示す、または破壊が残る拒否 — no-such-remote（別のクライアントが
        // refs ごと既に削除済み）、ロック失敗による書き込み失敗、検証後も片方が残った分割セクション — はすべて、
        // ブランチ一覧と upstream チップも古くする。
        // 古さのガード（requestId の比較）と「同じ同期ブロック」内で再取得を発行する: await を挟むと呼び出し元が
        // ワークスペースを切り替えている可能性があり、後から出した再取得もこのクロージャの ws/gitCwd を持った
        // ままなので、「新しい」ワークスペースのパネルに古いワークスペースのブランチとステータスを入れてしまう。
        const code = daemonErrorBody(err)?.['error'];
        if (
          code === 'no_such_remote' ||
          code === 'git_config_write_failed' ||
          code === 'remote_still_configured'
        ) {
          void fetchBranches(true);
          void fetchStatus();
        }
        // A refused remove usually means the list is stale (git answered
        // "No such remote" for a row still on screen — a terminal removed
        // it first); re-read silently so the panel converges instead of
        // offering the same doomed click forever. Awaited LAST: the
        // converged list must commit before the settle effect restores
        // focus, or the restore lands on a row the re-read is about to
        // unmount.
        // 日本語: 削除が拒否されたのは、たいてい一覧が古いから（画面にまだある行に対して git が
        // 「No such remote」と答えた — ターミナルで先に削除された）。同じ失敗するクリックを永遠に提示しないよう、
        // 静かに再取得してパネルを実態に合わせる。最後に await するのは、完了時の effect がフォーカスを戻す前に
        // 実態に合った一覧を描画しておく必要があるため。そうしないと、再取得で消える予定の行にフォーカスが戻ってしまう。
        if (mutationMeansStaleList(err)) await fetchRemotes(true);
      } finally {
        setBusyAction(null);
        setRemovingName(null);
      }
    },
    [
      ws,
      busyAction,
      gitCwd,
      fetchBranches,
      fetchStatus,
      fetchRemotes,
      mutationMeansStaleList,
      onBranchChanged,
      showStatus,
      t,
    ],
  );

  // 【補足】検索語。q は小文字化・前後空白除去したもの（大文字小文字を区別しない部分一致に使う）。
  const q = search.toLowerCase().trim();
  // The raw case forms feed the case-sensitive table fold in the
  // remotes filter (see inkedNeedles there).
  // （入力そのままの大文字小文字は、リモート絞り込みの大文字小文字を区別する畳み込み表に渡す。inkedNeedles 参照）
  const qTyped = search.trim();

  // 【補足】以下はブランチ / タグ / 最近使ったブランチを検索語で絞り込んだ一覧。useMemo で data か q が
  // 変わったときだけ再計算する。
  const filterBranches = useCallback(
    (branches: DaemonGitBranchInfo[]) => {
      if (!q) return branches;
      return branches.filter((b) => b.name.toLowerCase().includes(q));
    },
    [q],
  );

  const filteredLocal = useMemo(
    () => (data ? filterBranches(data.local) : []),
    [data, filterBranches],
  );
  const filteredRemote = useMemo(
    () => (data ? filterBranches(data.remote) : []),
    [data, filterBranches],
  );
  const filteredTags = useMemo(() => {
    if (!data) return [];
    if (!q) return data.tags;
    return data.tags.filter((tg) => tg.name.toLowerCase().includes(q));
  }, [data, q]);
  const filteredRecent = useMemo(() => {
    if (!data) return [];
    if (!q) return data.recent;
    return data.recent.filter((r) => r.toLowerCase().includes(q));
  }, [data, q]);

  // 【補足】リモートブランチを「origin/main」の先頭部分（リモート名）ごとにグループ化する。
  // スラッシュが無い名前は 'other' に入れる。Map は挿入順を保つので、表示順も最初に現れた順になる。
  const remoteGroups = useMemo(() => {
    const groups = new Map<string, DaemonGitBranchInfo[]>();
    for (const b of filteredRemote) {
      const slash = b.name.indexOf('/');
      const remote = slash > 0 ? b.name.slice(0, slash) : 'other';
      let list = groups.get(remote);
      if (!list) {
        list = [];
        groups.set(remote, list);
      }
      list.push(b);
    }
    return groups;
  }, [filteredRemote]);

  // 【補足】リモート管理画面の検索結果。名前・fetch URL・push URL・補足情報のいずれかに一致すれば表示する。
  const filteredRemotes = useMemo(() => {
    if (!remotes) return [];
    if (!q) return remotes;
    // Match the values the row actually renders (sanitized), on both sides:
    // a needle copied from a raw config string carries the same invisible
    // characters the row strips, so sanitize it too — and collapse
    // whitespace the way CSS inks it, so a needle copied from the row's
    // displayed (collapsed) text finds the row. NFKC folds the inked
    // forms (a ligature inks as its letter pair), so a row is findable
    // by the text it inks as.
    // 日本語: 行が実際に表示する値（不可視文字除去後）と照合する — 両側ともに。生の設定文字列からコピーした
    // 検索語は、行が除去したのと同じ不可視文字を含むので、検索語も除去する。また CSS の表示と同じように
    // 空白をまとめ、行の表示テキスト（まとめられた後）からコピーした検索語でもヒットするようにする。
    // NFKC 正規化は表示上の形を畳み込む（合字は 2 文字に見える）ので、見えている文字で行を検索できる。
    const collapse = (v: string) =>
      v.replace(/\s+/g, ' ').normalize('NFKC').toLowerCase();
    // The marking fold as an extra name-side target: NFKC alone finds
    // compatibility twins (ligatures) but not table-only folds
    // (dotless-ı, long s), so a twin the marker flags as ink-identical
    // must be reachable by the text it inks as. The table is
    // case-SENSITIVE (`['I','l']` exists, `['i','l']` does not), so a
    // needle folded only in one case misses twins whose ink-identity
    // lives in the other case's keys (`Istanbul` vs `lstanbul`): fold
    // the needle as typed AND in both whole-string case forms, and
    // match if any variant lands in the row's ink.
    //
    // 日本語
    // 警告マーク用の畳み込み（skeleton）を、名前側の追加の照合対象にする。NFKC だけでは互換文字の双子
    // （合字）は見つかるが、変換表でしか畳み込まれないもの（点なし ı、長い s）は見つからない。マークが
    // 「見た目が同じ」と判定した双子は、見えている文字で検索して到達できなければならない。
    // 変換表は大文字小文字を区別する（`['I','l']` はあるが `['i','l']` は無い）ので、片方の大文字小文字でだけ
    // 畳み込んだ検索語は、もう片方の大文字小文字のキーで同一に見える双子を取りこぼす（`Istanbul` と `lstanbul`）。
    // そこで検索語を「入力のまま」「全部小文字」「全部大文字」の 3 通りで畳み込み、どれかが行の見た目に
    // 含まれればヒットとする。
    // 【補足】`[...new Set(...)]` は重複除去してから配列に戻す JavaScript の定番イディオム。
    const inked = (v: string) =>
      remoteNameSkeleton(sanitizeRemoteDisplay(v)).toLowerCase();
    const inkedNeedles = [
      ...new Set(
        [qTyped, qTyped.toLowerCase(), qTyped.toUpperCase()].map((v) =>
          inked(v),
        ),
      ),
    ];
    const needle = collapse(sanitizeRemoteDisplay(q));
    return remotes.filter((r) => {
      const rowInk = inked(r.name);
      return (
        collapse(sanitizeRemoteDisplay(r.name)).includes(needle) ||
        inkedNeedles.some((n) => rowInk.includes(n)) ||
        collapse(sanitizeRemoteDisplay(r.fetchUrl)).includes(needle) ||
        collapse(sanitizeRemoteDisplay(r.pushUrl)).includes(needle) ||
        collapse(sanitizeRemoteDisplay(remoteExtras(r, t))).includes(needle)
      );
    });
  }, [remotes, q, qTyped, t]);

  // TR39 fold, counted over the UNFILTERED list: a search that isolates
  // one twin must not strip the collision marker from the surviving row
  // (removing the unmarked twin would be the wrong-remote outcome the
  // marker exists to prevent).
  //
  // 日本語
  // TR39（Unicode の紛らわしい文字に関する技術標準）の畳み込みは、絞り込み「前」の一覧全体で数える。
  // 検索で双子の片方だけが表示されたときに、残った行から衝突マークが消えてはならない
  // （マークの無い方の双子を削除してしまう、という「違うリモートを消す」結果を防ぐのがマークの目的だから）。
  // 【補足】戻り値は「skeleton キー → グループ情報」の Map。各フィールド:
  //  - count: 同じ skeleton を持つリモート数（2 以上なら紛らわしい名前の衝突）
  //  - allAscii: 全メンバーが ASCII のみか / skeletonAscii: skeleton 自体が ASCII のみか
  //  - allCanonical: 正規等価（NFC/NFD）の違いだけか
  //  - caseTwins: 小文字化した名前ごとの出現数（大文字小文字だけ違うペアの検出用）
  // これらは RemotesView の警告マーク判定（「arm 1〜4」と呼ばれる各条件）で使われる。
  const remoteSkeletonGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        count: number;
        allAscii: boolean;
        skeletonAscii: boolean;
        allCanonical: boolean;
        caseTwins: Map<string, number>;
      }
    >();
    for (const r of remotes ?? []) {
      // The group key folds the SANITIZED name — the same value the
      // search memo's fold arm uses — so one invisible character cannot
      // split a genuine collision group into singletons (whitespace-only
      // variance: TAB/CR/LF are stripped by the sanitizer and merge,
      // while U+0020 survives it and stays split — the row's collapse
      // is display-only).
      // 日本語: グループのキーは「不可視文字除去後」の名前を畳み込んだもの — 検索の畳み込みと同じ値 — なので、
      // 不可視文字 1 つで本物の衝突グループがバラバラにならない（空白だけの違いについては、TAB/CR/LF は除去されて
      // 統合されるが、U+0020 は除去されずに別グループのまま — 行での空白まとめは表示専用だから）。
      // The fold itself stays case-SENSITIVE (`['I','l']` exists,
      // `['i','l']` does not); the key casefolds because a collision
      // group is a case-insensitive class — `0rigin` beside `origin`
      // must collide even though their skeletons differ by case.
      // 日本語: 畳み込み自体は大文字小文字を区別する（`['I','l']` はあるが `['i','l']` は無い）。キーを小文字化するのは、
      // 衝突グループが大文字小文字を区別しないクラスだから — `0rigin` と `origin` は、skeleton が大文字小文字で
      // 違っても衝突扱いにしなければならない。
      const member = sanitizeRemoteDisplay(r.name);
      const skeletonKey = remoteNameSkeleton(member).toLowerCase();
      const group = groups.get(skeletonKey) ?? {
        count: 0,
        allAscii: true,
        skeletonAscii: !/[^ -~]/.test(skeletonKey),
        allCanonical: true,
        caseTwins: new Map<string, number>(),
      };
      group.count += 1;
      // Member flags read the SANITIZED name, matching the group key:
      // an invisible character in one member must not disarm the
      // all-ASCII/canonical/case-twin evidence for its clean twins.
      // 日本語: メンバー単位のフラグもグループキーと同じく除去後の名前で判定する。あるメンバーに不可視文字が
      // 1 つあるだけで、綺麗な双子についての all-ASCII / 正規等価 / 大文字小文字の双子という証拠を
      // 無効にしてはならない。
      if (/[^ -~]/.test(member)) group.allAscii = false;
      // A member whose NFC form IS the group key (casefold space)
      // varies only canonically (NFD/NFC twins); a table fold leaves
      // the NFC form different from the key, so allCanonical stays true
      // only for pure canonical variance — which keeps arm 4 off
      // canonical twins (single-row polarity) while the
      // prototype-script twin (`öö` beside `ةة`) flips it and marks
      // both. Case-only prototype pairs (`ẞ`/`ß`) read canonical here;
      // arm 3 (caseTwins) owns them.
      // 日本語: NFC 形がそのままグループキー（小文字化した空間で）になるメンバーは、正規等価の違い（NFD/NFC の双子）
      // しか無い。変換表で畳み込まれた場合は NFC 形がキーと異なるので、allCanonical が true のまま残るのは純粋な
      // 正規等価の違いだけになる — これにより条件 4 は正規等価の双子には発動せず（片方の行だけマーク）、
      // プロトタイプ文字の別スクリプトの双子（`öö` と `ةة`）では false になって両方がマークされる。
      // 大文字小文字だけのプロトタイプのペア（`ẞ`/`ß`）はここでは正規等価と判定され、条件 3（caseTwins）が担当する。
      if (member.normalize('NFC').toLowerCase() !== skeletonKey)
        group.allCanonical = false;
      // caseTwins: sanitized names sharing one casefolded spelling
      // within the group (`café` beside `CAFÉ`, `ẞ` beside `ß`) are a
      // case-only pair: neither row carries visible evidence, the same
      // evidentiary failure as the all-ASCII arm, at any script (arm
      // 3 below). Per-PAIR, not per-group: an unrelated third member
      // (`οrigin` joining `origin`/`Origin`) must not disarm the pair.
      // 日本語: caseTwins: グループ内で小文字化した綴りが同じになる名前（`café` と `CAFÉ`、`ẞ` と `ß`）は
      // 大文字小文字だけのペア。どちらの行にも目に見える証拠が無い、という all-ASCII の条件と同じ問題で、
      // どのスクリプトでも起こる（下の条件 3）。グループ単位ではなく「ペア」単位で数える: 無関係な 3 つ目の
      // メンバー（`origin`/`Origin` に加わった `οrigin`）が、そのペアの判定を無効にしてはならない。
      const lowerMember = member.toLowerCase();
      group.caseTwins.set(
        lowerMember,
        (group.caseTwins.get(lowerMember) ?? 0) + 1,
      );
      groups.set(skeletonKey, group);
    }
    return groups;
  }, [remotes]);

  // An armed confirm whose row left the rendered list (a search filter
  // hiding it) must not stay pre-armed for the next single click.
  // 日本語: 確認待ちの削除ボタンの行が表示一覧から消えた（検索で隠れた）場合、確認待ち状態を残してはならない
  // （残っていると、次に表示されたとき 1 回のクリックで削除が実行されてしまう）。
  useEffect(() => {
    if (
      confirmRemove !== null &&
      !filteredRemotes.some((r) => r.name === confirmRemove)
    ) {
      setConfirmRemove(null);
    }
  }, [filteredRemotes, confirmRemove]);

  // 【補足】Update / Commit / Push 横のヒント。deriveActionHints（このファイル上部）で計算する。
  const hints = useMemo(
    () => deriveActionHints(t, data, effectiveStatus),
    [t, data, effectiveStatus],
  );

  // 【補足】上部の操作行（Update / Push / Commit / 新規ブランチ …）を表示するか。検索語が空か、
  // いずれかの操作名（表示言語の文字列）に検索語が含まれていれば表示する。検索で操作も探せるようにするため。
  const actionsVisible =
    !q ||
    t('branchPicker.action.pull').toLowerCase().includes(q) ||
    t('branchPicker.action.push').toLowerCase().includes(q) ||
    t('branchPicker.action.commit').toLowerCase().includes(q) ||
    t('branchPicker.action.newBranch').toLowerCase().includes(q) ||
    t('branchPicker.action.checkoutRef').toLowerCase().includes(q) ||
    t('branchPicker.action.viewChanges').toLowerCase().includes(q) ||
    t('branchPicker.action.manageRemotes').toLowerCase().includes(q) ||
    t('branchPicker.action.worktrees').toLowerCase().includes(q) ||
    t('branchPicker.action.createBranchHere').toLowerCase().includes(q) ||
    t('branchPicker.action.handoffToLocal').toLowerCase().includes(q) ||
    t('branchPicker.action.moveToWorktree').toLowerCase().includes(q) ||
    t('branchPicker.action.history').toLowerCase().includes(q);

  // 【補足】操作行が検索で隠れたら、その中の入力欄（新規ブランチ名など）も閉じる。
  useEffect(() => {
    if (!actionsVisible) {
      setNewBranchMode(false);
      setCheckoutRefMode(false);
      setCreateBranchMode(false);
    }
  }, [actionsVisible]);

  // 【補足】セクションの折りたたみを切り替える。`{ ...prev, [key]: !prev[key] }` はスプレッド構文で
  // 前の状態をコピーし、指定キーだけ反転した新しいオブジェクトを作る（React の状態は直接書き換えず、
  // 新しいオブジェクトに置き換えることで変更を検知させる）。
  const toggleSection = useCallback(
    (key: SectionKey) =>
      setCollapsed((prev) => ({ ...prev, [key]: !prev[key] })),
    [],
  );

  // The resolution panel is shared by pull and checkout: dispatch to
  // whichever action was blocked, with the matching busy key and wording.
  // 日本語: 解決パネルは pull と checkout で共用する。ブロックされた方の操作に、対応する busy キーと文言で振り分ける。
  const checkoutBlocked = blockedCheckoutRef !== null;
  const runStashResolution = () =>
    blockedCheckoutRef !== null
      ? handleCheckout(blockedCheckoutRef, { stash: true })
      : handlePull({ stash: true });
  const runDiscardResolution = () =>
    blockedCheckoutRef !== null
      ? handleCheckout(blockedCheckoutRef, { force: true })
      : handlePull({ force: true });
  const stashBusyKey = checkoutBlocked ? 'checkoutStash' : 'pullStash';
  const discardBusyKey = checkoutBlocked ? 'checkoutDiscard' : 'pullDiscard';

  // 【補足】描画の構成:
  // - PopoverTrigger: 呼び出し元から渡されたチップ（children）。asChild で children 自体をトリガーにする
  // - 検索欄（リモート画面では別のプレースホルダー）
  // - 一覧部分: view === 'remotes' なら RemotesView、それ以外は
  //   操作行（Update / Commit / Push / 変更を見る / 履歴 / 新規ブランチ / ref 指定 / worktree 関連 / リモート管理）
  //   と、セクション（最近 / ローカル / リモート / タグ）のブランチ一覧
  // - フッター: pullBlocked なら stash / 破棄の解決パネル（破棄は 2 回押し確認）、それ以外はステータスメッセージ
  // 【補足】下の PopoverContent の属性間にある既存コメントの訳:
  // - onClick の上: 中身は入力欄からポータルで外に出されて描画されるが、React の合成クリックイベントは React の
  //   ツリーをたどって入力欄の onClick までバブリングし、それが core.focus() を呼んでポップオーバーから
  //   フォーカスを奪う — すると Radix がフォーカス外れとして閉じてしまう。そこでバブリングを止め、中のクリックで
  //   フォーカスがポップオーバーに留まるようにする（GitModePopover / ToolbarPopover と同じパターン）。
  // - onEscapeKeyDown の上: Escape はまず入れ子のリモート画面から出るだけにし、（ブランチ画面での）2 回目の
  //   Escape で初めてポップオーバー全体を閉じる。「戻る」を意味するキーで、入力途中の追加フォームが消えない
  //   ようにするため。削除の確認待ちがあればさらにその前の段階として扱う: 共通の「取り消し」キーで、画面から
  //   追い出すのではなく破壊的操作の確認待ちを解除する。
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        className={styles.picker}
        side={side}
        align="start"
        sideOffset={4}
        // The content is portaled out of the composer, but React synthetic
        // clicks still bubble through the React tree to the composer
        // surface's onClick, which calls core.focus() and steals focus out
        // of the popover — Radix then dismisses it via focus-outside.
        // Stop the bubble so clicks inside keep focus in the popover
        // (mirrors the GitModePopover / ToolbarPopover pattern).
        onClick={(e) => e.stopPropagation()}
        onPointerDownOutside={(e) => {
          if (contentRef.current?.contains(e.target as Node)) {
            e.preventDefault();
          }
        }}
        // Escape leaves the nested remotes view first; only a second Escape
        // (from the branches view) dismisses the whole popover, so the typed
        // add draft is not destroyed by the key that means "go back". An
        // armed remove confirm gets its own tier first: the universal
        // cancel disarms the destructive confirm instead of throwing the
        // user out of the view.
        onEscapeKeyDown={(e) => {
          if (view === 'remotes') {
            e.preventDefault();
            if (confirmRemove !== null) setConfirmRemove(null);
            else closeRemotes();
          }
        }}
      >
        <div className={styles.searchWrap}>
          <SearchIcon size={14} className={styles.searchIcon} />
          <input
            ref={searchRef}
            className={styles.searchInput}
            placeholder={
              view === 'remotes'
                ? t('branchPicker.remotes.searchPlaceholder')
                : t('branchPicker.search')
            }
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-testid={view === 'remotes' ? 'remotes-search' : undefined}
          />
        </div>

        <div className={styles.list}>
          {view === 'remotes' ? (
            <RemotesView
              remotes={filteredRemotes}
              totalCount={remotes?.length ?? 0}
              skeletonGroups={remoteSkeletonGroups}
              loading={remotesLoading}
              error={remotesError}
              busyAction={busyAction}
              removingName={removingName}
              confirmRemove={confirmRemove}
              onConfirmRemove={setConfirmRemove}
              onRemove={(name) => void handleRemoteRemove(name)}
              name={remoteName}
              url={remoteUrl}
              onNameChange={setRemoteName}
              onUrlChange={setRemoteUrl}
              onAdd={() => void handleRemoteAdd()}
              onBack={closeRemotes}
            />
          ) : (
            <>
              {loading && (
                <div className={styles.loading}>
                  {t('branchPicker.loading')}
                </div>
              )}
              {error && <div className={styles.empty}>{error}</div>}

              {!loading && !error && data && (
                <>
                  {actionsVisible && (
                    <>
                      <button
                        type="button"
                        className={`${styles.actionItem} ${hints.pull?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                        disabled={!!busyAction || hints.pullDisabled}
                        onClick={() => void handlePull()}
                        data-testid="branch-picker-pull"
                      >
                        {busyAction === 'pull' ? (
                          <Loader2Icon
                            size={14}
                            className={`${styles.actionIcon} ${styles.spin}`}
                          />
                        ) : (
                          <ArrowDownToLineIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                        )}
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.pull')}
                        </span>
                        <ActionHintLabel hint={hints.pull} />
                      </button>
                      {onOpenCommit && (
                        <button
                          type="button"
                          className={`${styles.actionItem} ${hints.commit?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                          disabled={!!busyAction}
                          onClick={() => {
                            onOpenCommit();
                            onOpenChange(false);
                          }}
                          data-testid="branch-picker-commit"
                        >
                          <GitCommitIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                          <span className={styles.actionLabel}>
                            {t('branchPicker.action.commit')}
                          </span>
                          <ActionHintLabel hint={hints.commit} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${styles.actionItem} ${hints.push?.tone === 'muted' ? styles.actionItemMuted : ''}`}
                        disabled={!!busyAction || hints.pushDisabled}
                        onClick={() => void handlePush()}
                        data-testid="branch-picker-push"
                      >
                        {busyAction === 'push' ? (
                          <Loader2Icon
                            size={14}
                            className={`${styles.actionIcon} ${styles.spin}`}
                          />
                        ) : (
                          <ArrowUpFromLineIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                        )}
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.push')}
                        </span>
                        <ActionHintLabel hint={hints.push} />
                      </button>
                      {onOpenDiff && (
                        <button
                          type="button"
                          className={styles.actionItem}
                          onClick={() => {
                            onOpenDiff();
                            onOpenChange(false);
                          }}
                        >
                          <FileDiffIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                          <span className={styles.actionLabel}>
                            {t('branchPicker.action.viewChanges')}
                          </span>
                        </button>
                      )}
                      {onOpenLog && (
                        <button
                          type="button"
                          className={styles.actionItem}
                          onClick={() => {
                            onOpenLog();
                            onOpenChange(false);
                          }}
                          data-testid="branch-picker-history"
                        >
                          <HistoryIcon
                            size={14}
                            className={styles.actionIcon}
                          />
                          <span className={styles.actionLabel}>
                            {t('branchPicker.action.history')}
                          </span>
                        </button>
                      )}

                      <div className={styles.separator} />

                      <button
                        type="button"
                        className={styles.actionItem}
                        onClick={() => {
                          setNewBranchMode(!newBranchMode);
                          setCheckoutRefMode(false);
                        }}
                      >
                        <PlusIcon size={14} className={styles.actionIcon} />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.newBranch')}
                        </span>
                      </button>
                      {newBranchMode && (
                        <div className={styles.inlineInput}>
                          <input
                            className={`${styles.inlineInputField} ${
                              newBranchName &&
                              !validateBranchName(newBranchName)
                                ? styles.inlineInputFieldInvalid
                                : ''
                            }`}
                            placeholder={t('branchPicker.newBranchPlaceholder')}
                            value={newBranchName}
                            onChange={(e) => setNewBranchName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void handleNewBranch();
                              if (e.key === 'Escape') setNewBranchMode(false);
                            }}
                            autoFocus
                          />
                        </div>
                      )}

                      <button
                        type="button"
                        className={styles.actionItem}
                        onClick={() => {
                          setCheckoutRefMode(!checkoutRefMode);
                          setNewBranchMode(false);
                        }}
                      >
                        <TagIcon size={14} className={styles.actionIcon} />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.checkoutRef')}
                        </span>
                      </button>
                      {checkoutRefMode && (
                        <div className={styles.inlineInput}>
                          <input
                            className={styles.inlineInputField}
                            placeholder={t(
                              'branchPicker.checkoutRefPlaceholder',
                            )}
                            value={checkoutRefValue}
                            onChange={(e) =>
                              setCheckoutRefValue(e.target.value)
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void handleCheckoutRef();
                              if (e.key === 'Escape') setCheckoutRefMode(false);
                            }}
                            autoFocus
                          />
                        </div>
                      )}

                      <button
                        type="button"
                        ref={manageRemotesRef}
                        className={styles.actionItem}
                        disabled={!!busyAction}
                        onClick={openRemotes}
                        data-testid="branch-picker-manage-remotes"
                      >
                        <GlobeIcon size={14} className={styles.actionIcon} />
                        <span className={styles.actionLabel}>
                          {t('branchPicker.action.manageRemotes')}
                        </span>
                      </button>
                      {onCreateWorktreeBranch &&
                        gitSessionId !== undefined &&
                        data?.detached && (
                          <>
                            <button
                              type="button"
                              className={styles.actionItem}
                              disabled={!!busyAction}
                              onClick={() =>
                                setCreateBranchMode(!createBranchMode)
                              }
                              data-testid="branch-picker-create-branch"
                            >
                              <GitBranchIcon
                                size={14}
                                className={styles.actionIcon}
                              />
                              <span className={styles.actionLabel}>
                                {t('branchPicker.action.createBranchHere')}
                              </span>
                            </button>
                            {createBranchMode && (
                              <div className={styles.inlineInput}>
                                <input
                                  className={`${styles.inlineInputField} ${
                                    createBranchValue.trim() &&
                                    !validateBranchName(
                                      createBranchValue.trim(),
                                    )
                                      ? styles.inlineInputFieldInvalid
                                      : ''
                                  }`}
                                  placeholder={t(
                                    'branchPicker.createBranchPlaceholder',
                                  )}
                                  value={createBranchValue}
                                  onChange={(e) =>
                                    setCreateBranchValue(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter')
                                      void handleCreateWorktreeBranch();
                                    if (e.key === 'Escape')
                                      setCreateBranchMode(false);
                                  }}
                                  autoFocus
                                  data-testid="branch-picker-create-branch-input"
                                />
                              </div>
                            )}
                          </>
                        )}
                      {onHandoff && (
                        <>
                          <button
                            type="button"
                            className={styles.actionItem}
                            disabled={!!busyAction}
                            onClick={() => void handleHandoff()}
                            data-testid="branch-picker-handoff"
                          >
                            <ArrowLeftIcon
                              size={14}
                              className={styles.actionIcon}
                            />
                            <span className={styles.actionLabel}>
                              {gitCwd
                                ? t('branchPicker.action.handoffToLocal')
                                : t('branchPicker.action.moveToWorktree')}
                            </span>
                          </button>
                          {!gitCwd && (
                            <ActionHintLabel
                              block
                              hint={{
                                text: t('branchPicker.moveToWorktreeHint'),
                                tone: 'info',
                              }}
                            />
                          )}
                        </>
                      )}
                      {onOpenWorktrees && (
                        <button
                          type="button"
                          className={styles.actionItem}
                          disabled={!!busyAction}
                          onClick={() => {
                            onOpenWorktrees();
                            onOpenChange(false);
                          }}
                          data-testid="branch-picker-worktrees"
                        >
                          <FolderGit2Icon
                            size={14}
                            className={styles.actionIcon}
                          />
                          <span className={styles.actionLabel}>
                            {t('branchPicker.action.worktrees')}
                          </span>
                        </button>
                      )}

                      <div className={styles.separator} />
                    </>
                  )}

                  {filteredRecent.length > 0 && (
                    <BranchSection
                      label={t('branchPicker.section.recent')}
                      sectionKey="recent"
                      collapsed={collapsed.recent}
                      onToggle={toggleSection}
                    >
                      {filteredRecent.map((name) => (
                        <BranchItem
                          key={name}
                          name={name}
                          isHead={name === data.head && !data.detached}
                          onClick={() => void handleCheckout(name)}
                        />
                      ))}
                    </BranchSection>
                  )}

                  <BranchSection
                    label={t('branchPicker.section.local')}
                    sectionKey="local"
                    collapsed={collapsed.local}
                    onToggle={toggleSection}
                  >
                    {filteredLocal.length === 0 ? (
                      <div className={styles.empty}>
                        {t('branchPicker.noBranches')}
                      </div>
                    ) : (
                      filteredLocal.map((b) => (
                        <BranchItem
                          key={b.name}
                          name={b.name}
                          isHead={b.isHead}
                          ahead={b.ahead}
                          behind={b.behind}
                          upstream={b.upstream}
                          onClick={() => void handleCheckout(b.name)}
                        />
                      ))
                    )}
                  </BranchSection>

                  <BranchSection
                    label={t('branchPicker.section.remote')}
                    sectionKey="remote"
                    collapsed={collapsed.remote}
                    onToggle={toggleSection}
                  >
                    {filteredRemote.length === 0 ? (
                      <div className={styles.empty}>
                        {t('branchPicker.noBranches')}
                      </div>
                    ) : (
                      Array.from(remoteGroups.entries()).map(
                        ([remote, branches]) => (
                          <div key={remote}>
                            <div className={styles.remoteGroupLabel}>
                              {remote}
                            </div>
                            {branches.map((b) => {
                              const slash = b.name.indexOf('/');
                              const localName =
                                slash > 0 ? b.name.slice(slash + 1) : b.name;
                              return (
                                <BranchItem
                                  key={b.name}
                                  name={localName}
                                  isHead={false}
                                  onClick={() => void handleCheckout(b.name)}
                                />
                              );
                            })}
                          </div>
                        ),
                      )
                    )}
                  </BranchSection>

                  <BranchSection
                    label={t('branchPicker.section.tags')}
                    sectionKey="tags"
                    collapsed={collapsed.tags}
                    onToggle={toggleSection}
                  >
                    {filteredTags.length === 0 ? (
                      <div className={styles.empty}>
                        {t('branchPicker.noTags')}
                      </div>
                    ) : (
                      filteredTags.map((tg) => (
                        <button
                          key={tg.name}
                          type="button"
                          className={styles.item}
                          onClick={() =>
                            void handleCheckout(`refs/tags/${tg.name}`)
                          }
                        >
                          <TagIcon size={13} className={styles.itemIcon} />
                          <span className={styles.itemName}>{tg.name}</span>
                        </button>
                      ))
                    )}
                  </BranchSection>
                </>
              )}
            </>
          )}
        </div>

        {pullBlocked ? (
          <div className={styles.pullBlocked}>
            <div className={styles.pullBlockedMessage}>
              {pullBlockedDetail ??
                t(
                  checkoutBlocked
                    ? 'branchPicker.checkoutBlocked'
                    : 'branchPicker.pullBlocked',
                )}
            </div>
            {confirmDiscard ? (
              <>
                <div className={styles.pullBlockedHint}>
                  {t('branchPicker.pullDiscardConfirm')}
                </div>
                <div className={styles.pullBlockedActions}>
                  <button
                    type="button"
                    className={`${styles.pullBlockedButton} ${styles.pullBlockedButtonDanger}`}
                    disabled={!!busyAction}
                    onClick={() => void runDiscardResolution()}
                  >
                    {busyAction === discardBusyKey && (
                      <Loader2Icon size={13} className={styles.spin} />
                    )}
                    {t(
                      checkoutBlocked
                        ? 'branchPicker.checkoutDiscardGo'
                        : 'branchPicker.pullDiscardGo',
                    )}
                  </button>
                  <button
                    type="button"
                    className={styles.pullBlockedButton}
                    disabled={!!busyAction}
                    onClick={() => setConfirmDiscard(false)}
                  >
                    {t('branchPicker.cancel')}
                  </button>
                </div>
              </>
            ) : (
              <div className={styles.pullBlockedActions}>
                <button
                  type="button"
                  className={styles.pullBlockedButton}
                  disabled={!!busyAction}
                  onClick={() => void runStashResolution()}
                >
                  {busyAction === stashBusyKey ? (
                    <Loader2Icon size={13} className={styles.spin} />
                  ) : (
                    <ArrowDownToLineIcon size={13} />
                  )}
                  {t(
                    checkoutBlocked
                      ? 'branchPicker.checkoutStash'
                      : 'branchPicker.pullStash',
                  )}
                </button>
                {pullBlockedDetail === null && (
                  <button
                    type="button"
                    className={`${styles.pullBlockedButton} ${styles.pullBlockedButtonDanger}`}
                    disabled={!!busyAction}
                    onClick={() => setConfirmDiscard(true)}
                  >
                    {t(
                      checkoutBlocked
                        ? 'branchPicker.checkoutDiscard'
                        : 'branchPicker.pullDiscard',
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.pullBlockedButton}
                  disabled={!!busyAction}
                  onClick={() => clearPullPanel()}
                >
                  {t('branchPicker.cancel')}
                </button>
              </div>
            )}
          </div>
        ) : (
          statusMsg && (
            <div
              className={`${styles.statusBar} ${
                statusType === 'error'
                  ? styles.statusBarError
                  : statusType === 'success'
                    ? styles.statusBarSuccess
                    : statusType === 'warning'
                      ? styles.statusBarWarning
                      : ''
              }`}
            >
              {statusMsg}
            </div>
          )
        )}
      </PopoverContent>
    </Popover>
  );
}

// 【補足】操作行の右側に出すヒント文（小さなラベル）。hint が無ければ何も描画しない。
// data-tone 属性で CSS 側が色を切り替える。block=true なら行の下に回り込むブロック表示。
function ActionHintLabel({
  hint,
  block,
}: {
  hint?: ActionHint;
  block?: boolean;
}) {
  if (!hint) return null;
  return (
    <span
      className={block ? styles.actionHintBlock : styles.actionHint}
      data-tone={hint.tone}
      data-testid="branch-picker-action-hint"
    >
      {hint.text}
    </span>
  );
}

// 【補足】折りたたみ可能なセクション（見出しボタン + 中身）。aria-expanded で開閉状態を支援技術に伝える。
// 【補足】`sectionKey: _key` は分割代入時の別名付け（プロパティ sectionKey をローカル変数 _key として受け取る）。
function BranchSection({
  label,
  sectionKey: _key,
  collapsed,
  onToggle,
  children,
}: {
  label: string;
  sectionKey: SectionKey;
  collapsed: boolean;
  onToggle: (key: SectionKey) => void;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.section}>
      <button
        type="button"
        className={styles.sectionHeader}
        aria-expanded={!collapsed}
        onClick={() => onToggle(_key)}
      >
        <ChevronRightIcon
          size={12}
          className={`${styles.sectionChevron} ${
            collapsed ? styles.sectionChevronCollapsed : ''
          }`}
        />
        {label}
      </button>
      {!collapsed && children}
    </div>
  );
}

// 【補足】ブランチ 1 行分のボタン。現在の HEAD なら星アイコンとチェック、ahead/behind（↑N ↓N）と upstream 名を表示する。
function BranchItem({
  name,
  isHead,
  ahead,
  behind,
  upstream,
  onClick,
}: {
  name: string;
  isHead: boolean;
  ahead?: number;
  behind?: number;
  upstream?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`${styles.item} ${isHead ? styles.itemActive : ''}`}
      onClick={onClick}
    >
      {isHead ? (
        <StarIcon
          size={13}
          className={`${styles.itemIcon} ${styles.itemStar}`}
        />
      ) : (
        <GitBranchIcon size={13} className={styles.itemIcon} />
      )}
      <span className={styles.itemName}>{name}</span>
      <span className={styles.itemMeta}>
        {(ahead ?? 0) > 0 || (behind ?? 0) > 0 ? (
          <span className={styles.itemAheadBehind}>
            {(ahead ?? 0) > 0 && <span>↑{ahead}</span>}
            {(behind ?? 0) > 0 && <span>↓{behind}</span>}
          </span>
        ) : null}
        {upstream && <span className={styles.itemUpstream}>{upstream}</span>}
        {isHead && <CheckIcon size={12} />}
      </span>
    </button>
  );
}

// 【補足】リモート管理画面。リモートの一覧（名前・補足情報バッジ・URL・削除ボタン）と追加フォームを描画する。
// 状態は持たず、親（BranchPickerPopover）から渡された値とコールバックだけで動く「表示専用」コンポーネント。
// 一覧の各行では、紛らわしい名前（なりすまし）を見抜くための判定を行い、該当すれば
// 「(不可視文字あり)」「(紛らわしい名前)」などのマークと、エスケープした生の名前をツールチップ / aria-label に出す。
function RemotesView({
  remotes,
  totalCount,
  skeletonGroups,
  loading,
  error,
  busyAction,
  removingName,
  confirmRemove,
  onConfirmRemove,
  onRemove,
  name,
  url,
  onNameChange,
  onUrlChange,
  onAdd,
  onBack,
}: {
  remotes: DaemonGitRemoteInfo[];
  /** Pre-search count, so a filtered-to-empty list does not claim the
   * repository has no remotes at all.
   * （検索で絞り込む前の件数。絞り込みで 0 件になったとき「リモートが 1 つも無い」と誤表示しないため） */
  totalCount: number;
  /** TR39 skeleton → row count over the UNFILTERED list: a search that
   * isolates one twin must not strip the survivor's collision marker.
   * （絞り込み前の一覧での TR39 skeleton → グループ情報。検索で双子の片方だけが残っても、
   * 残った行の衝突マークが消えないようにするため） */
  skeletonGroups: ReadonlyMap<
    string,
    {
      count: number;
      allAscii: boolean;
      skeletonAscii: boolean;
      allCanonical: boolean;
      caseTwins: ReadonlyMap<string, number>;
    }
  >;
  loading: boolean;
  error: string | null;
  busyAction: string | null;
  removingName: string | null;
  confirmRemove: string | null;
  onConfirmRemove: (name: string) => void;
  onRemove: (name: string) => void;
  name: string;
  url: string;
  onNameChange: (value: string) => void;
  onUrlChange: (value: string) => void;
  onAdd: () => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const backRef = useRef<HTMLButtonElement>(null);
  // The view replaces the branch list, so focus must land inside it rather
  // than on the unmounted rows' former position (document.body).
  // 日本語: この画面はブランチ一覧を置き換えるので、フォーカスは（アンマウントされた行があった位置 =
  // document.body ではなく）この画面の中に置かなければならない。表示時に「戻る」ボタンへフォーカスする。
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  return (
    <>
      <div className={styles.remotesHeader}>
        <button
          type="button"
          ref={backRef}
          className={styles.backButton}
          onClick={onBack}
          aria-label={t('branchPicker.remotes.back')}
          data-testid="remotes-back"
        >
          <ArrowLeftIcon size={14} />
        </button>
        <span className={styles.remotesTitle}>
          {t('branchPicker.remotes.title')}
        </span>
      </div>
      {loading && (
        <div className={styles.loading}>
          {t('branchPicker.remotes.loading')}
        </div>
      )}
      {error && <div className={styles.empty}>{error}</div>}
      {!loading && !error && (
        <>
          {remotes.length === 0 ? (
            <div className={styles.empty}>
              {totalCount === 0
                ? t('branchPicker.remotes.empty')
                : t('branchPicker.remotes.noMatches')}
            </div>
          ) : (
            remotes.map((r) => {
              const displayName = sanitizeRemoteDisplay(r.name);
              // A config-held name can sanitize to the same text as a
              // sibling row (origin vs ori\u200bgin): flag every row whose
              // rendered text differs from its raw name, and carry the
              // escaped raw name into the tooltip and the aria-labels so
              // two lookalikes never present one identity. CSS also
              // collapses edge and repeated whitespace out of the inked
              // text, so a name differing only by whitespace (origin vs
              // "origin ") flags the same way. Four more structural
              // arms, because the class list alone has no last corner:
              // canonical-equivalence twins (an NFD name inks like its
              // NFC twin), a name mixing scripts (any Latin + non-Latin
              // mix — the Cyrillic-`о` homoglyph is the motivating
              // shape, but the arm is script-mixing generally, in the
              // conservative direction), a name carrying U+FFFC/U+FFFD
              // (VISIBLE Common-script stand-ins both per-property
              // arms miss), and the TR39
              // skeleton collision below (an ink-identical twin INSIDE
              // Latin/Common, like a ligature — the table closes what
              // per-property arms cannot enumerate). The first three
              // mark the UNUSUAL row; the collision marks per its four
              // disjuncts — a plain sibling row stays unmarked.
              // URLs are a bounded ASCII-only surface (RFC 3986: anything
              // else is percent-encoded/punycoded), so a non-ASCII byte in
              // one is a homoglyph or garbage — fail closed: the row
              // marks and the tooltip spells every such character out.
              //
              // 日本語
              // 設定由来の名前は、不可視文字を除去すると兄弟の行と同じ文字列になりうる（origin と ori\u200bgin）。
              // そこで、表示文字列が生の名前と異なる行はすべてマークし、エスケープした生の名前をツールチップと
              // aria-label に入れて、そっくりな 2 つが同じものとして提示されないようにする。CSS は先頭・末尾や
              // 連続する空白も表示上つぶすので、空白だけが違う名前（origin と "origin "）も同様にマークする。
              // 文字クラスのリストだけでは必ず抜けが残るので、さらに 4 つの構造的な条件（arm）を加える:
              //  1. 正規等価の双子（NFD の名前は NFC の双子と同じ見た目になる）
              //  2. スクリプト混在の名前（ラテン文字 + 非ラテン文字の任意の混在 — キリル文字の `о` の同形異字が
              //     きっかけだが、この条件は保守的な方向に、スクリプト混在全般を対象とする）
              //  3. U+FFFC/U+FFFD を含む名前（文字プロパティによる条件ではどちらも見逃す、目に見える Common の代替記号）
              //  4. 下の TR39 skeleton 衝突（ラテン / Common の「内部」にある、合字のような見た目が同じ双子 —
              //     プロパティ単位の条件では列挙できないものを変換表で塞ぐ）
              // 最初の 3 つは「変わった方」の行をマークする。衝突は 4 つの OR 条件に従ってマークし、普通の兄弟行は
              // マークしないまま残す。
              // URL は ASCII のみの限られた表現（RFC 3986: それ以外はパーセントエンコードか punycode にされる）
              // なので、URL に非 ASCII のバイトがあれば同形異字かゴミ — 安全側に倒す（fail closed）: 行をマークし、
              // ツールチップではそうした文字をすべて書き出す。
              const fetchNonAscii = /[^\x20-\x7E]/.test(r.fetchUrl);
              const pushNonAscii = /[^\x20-\x7E]/.test(r.pushUrl);
              const nfcName = r.name.normalize('NFC');
              const mixedScripts =
                /\p{Script=Latin}/u.test(r.name) &&
                /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(
                  r.name,
                );
              // U+FFFC OBJECT REPLACEMENT CHARACTER is the corner both
              // per-property arms miss: a VISIBLE Common-script symbol,
              // so neither the invisible class nor script-mixing fires,
              // yet it renders as a stand-in glyph a sibling name may
              // carry the real character for.
              // 日本語: U+FFFC（OBJECT REPLACEMENT CHARACTER）は、プロパティ単位の両方の条件が見逃す抜け穴。
              // 目に見える Common スクリプトの記号なので、不可視文字クラスにもスクリプト混在にも引っかからないが、
              // 兄弟の名前が本物の文字を持っている可能性のある「代替記号」として表示される。
              const placeholderChar = PLACEHOLDER_CHAR.test(r.name);
              // The table-driven fold's half: a sibling's skeleton
              // matches while the raw name differs (the ligature twin).
              // The row carrying the non-canonical spelling marks — raw
              // ≠ skeleton — keeping the house polarity: the canonical
              // sibling row stays plain.
              // 日本語: 変換表による畳み込みの側: 兄弟の skeleton が一致するのに、生の名前は異なる（合字の双子）。
              // 標準的でない綴りを持つ行（生の名前 ≠ skeleton）をマークする — このコードベースの方針どおり、
              // 標準的な綴りの兄弟行はマークしない。
              const skeleton = remoteNameSkeleton(r.name);
              // Lookup mirrors the group key (sanitized fold); `skeleton`
              // above stays RAW because the polarity arm compares it to
              // the raw name.
              // 日本語: 検索キーはグループのキー（除去後の名前の畳み込み）と同じ作り方にする。上の `skeleton` を
              // 生の名前のままにしているのは、どちらの行をマークするかの判定でそれを生の名前と比べるため。
              const group = skeletonGroups.get(
                remoteNameSkeleton(displayName).toLowerCase(),
              );
              // For an all-printable-ASCII group the "raw ≠ skeleton"
              // test carries no evidence about which spelling is the
              // impostor (the table's `m → rn` expansion makes the
              // LEGITIMATE `main` the deviant-looking side), so both
              // rows mark; a group carrying a non-ASCII member keeps
              // the odd-character polarity (the visible evidence) —
              // EXCEPT when the group's skeleton is itself non-ASCII
              // and the variance is a table fold, not canonical: there
              // the fixed-point row (a prototype-script twin like
              // Arabic ةة against Latin öö) carries no visible oddity
              // either, so the same evidentiary failure applies and
              // both rows mark. Pure canonical variance (NFD/NFC
              // twins) keeps the single-row polarity. Both halves read
              // in CASEFOLD space, matching the group key: a row whose
              // skeleton differs from its raw name only by case is the
              // canonical spelling of its class, not an impostor.
              //
              // 日本語
              // 全員が印字可能 ASCII のグループでは、「生の名前 ≠ skeleton」はどちらの綴りが偽物かについての
              // 証拠にならない（変換表の `m → rn` 展開により、「正当な」`main` の方が逸脱して見えてしまう）ので、
              // 両方の行をマークする。非 ASCII のメンバーを含むグループでは「変わった文字を持つ方」をマークする方針
              // （目に見える証拠）を保つ — ただし、グループの skeleton 自体が非 ASCII で、違いが正規等価ではなく
              // 変換表の畳み込みによる場合は例外: そこでは不動点の行（ラテン文字 öö に対するアラビア文字 ةة のような
              // プロトタイプスクリプトの双子）にも目に見える異常が無いので、同じ証拠不足が当てはまり両方をマークする。
              // 純粋な正規等価の違い（NFD/NFC の双子）は片方の行だけをマークする方針を保つ。
              // どちらの判定もグループのキーと同じく小文字化した空間で読む: skeleton と生の名前が大文字小文字だけ
              // 違う行は、そのクラスの標準的な綴りであって偽物ではない。
              // 【補足】下の式の 4 つの OR 条件 = (1) 生の名前が skeleton と違う、(2) グループ全員が ASCII、
              // (3) 大文字小文字だけ違う双子がいる、(4) skeleton が非 ASCII かつ正規等価だけの違いではない。
              // いずれも「同じ skeleton の行が 2 つ以上ある」ことが前提。
              const skeletonCollision =
                (group?.count ?? 0) > 1 &&
                (skeleton.toLowerCase() !== r.name.toLowerCase() ||
                  (group?.allAscii ?? false) ||
                  (group?.caseTwins?.get(displayName.toLowerCase()) ?? 0) > 1 ||
                  (!(group?.skeletonAscii ?? true) &&
                    !(group?.allCanonical ?? false)));
              // 【補足】nameUnusual: 名前について何らかの「要注意」条件に当たったか。hiddenChars: 名前か URL の
              // どちらかに要注意な点があり、行にマークを付けるべきか。
              const nameUnusual =
                displayName !== r.name ||
                r.name.replace(/\s+/g, ' ').trim() !== r.name ||
                nfcName !== r.name ||
                mixedScripts ||
                placeholderChar ||
                skeletonCollision;
              const hiddenChars = nameUnusual || fetchNonAscii || pushNonAscii;
              // The marker copy keys on the evidence: a row marked ONLY
              // by a skeleton collision inside printable ASCII (the
              // table folds 1→l, m→rn) has nothing hidden —
              // "(lookalike name)" names it, and the tooltip's escapes
              // spell the fold-covered code points.
              // 日本語: マークの文言は証拠の種類で決める: 印字可能 ASCII 内の skeleton 衝突「だけ」でマークされた行
              // （変換表は 1→l、m→rn を畳み込む）には隠れた文字は何も無い — 「(紛らわしい名前)」と表示し、
              // ツールチップのエスケープで畳み込み対象の文字を書き出す。
              const asciiSkeletonOnly =
                skeletonCollision &&
                displayName === r.name &&
                r.name.replace(/\s+/g, ' ').trim() === r.name &&
                nfcName === r.name &&
                !mixedScripts &&
                !fetchNonAscii &&
                !pushNonAscii &&
                !/[^\x20-\x7E]/.test(r.name);
              // A row marked ONLY by the placeholder arm carries a
              // VISIBLE stand-in glyph (U+FFFC/U+FFFD), not an invisible
              // character — "(lookalike name)" names that evidence, and
              // the tooltip's escapes spell the glyph out.
              // 日本語: 代替記号の条件「だけ」でマークされた行は、不可視文字ではなく目に見える代替記号
              // （U+FFFC/U+FFFD）を持つ — 「(紛らわしい名前)」がその証拠を示し、ツールチップのエスケープで記号を書き出す。
              const placeholderOnly =
                placeholderChar &&
                displayName === r.name &&
                r.name.replace(/\s+/g, ' ').trim() === r.name &&
                nfcName === r.name &&
                !mixedScripts &&
                !fetchNonAscii &&
                !pushNonAscii &&
                !skeletonCollision;
              // The marker's visible part shows the name as CSS inks it
              // (whitespace collapsed, edges trimmed) so the raw name's
              // padding does not double the separator before the marker;
              // the raw name itself is in the tooltip/aria escapes.
              // 日本語: マークの見える部分には CSS が表示するのと同じ形（空白をまとめ、前後を除去）の名前を出し、
              // 生の名前の余白でマーク前の区切りが二重にならないようにする。生の名前そのものはツールチップ / aria の
              // エスケープに入っている。
              // 【補足】除去すると空になる（全部不可視文字の）名前は「(不可視の名前)」とだけ表示する。
              const visibleName = displayName.replace(/\s+/g, ' ').trim();
              const rowName = hiddenChars
                ? visibleName
                  ? `${visibleName} ${t(
                      asciiSkeletonOnly || placeholderOnly
                        ? 'branchPicker.remotes.lookalikeName'
                        : 'branchPicker.remotes.hiddenChars',
                    )}`
                  : t('branchPicker.remotes.invisibleName')
                : displayName;
              // The escaped tail exists to disambiguate the NAME; a row
              // marked only for a URL homoglyph has a clean name, and
              // appending it would stutter in screen readers. A skeleton
              // row's ambiguity can live in printable ASCII, so its
              // escape spells the fold-covered code points too — always
              // differing from the raw name there.
              // 日本語: エスケープした末尾は「名前」の曖昧さを解消するためのもの。URL の同形異字でだけマークされた行は
              // 名前が綺麗なので、付けるとスクリーンリーダーで同じ名前を二度読み上げることになる。skeleton の行の曖昧さは
              // 印字可能 ASCII 内にもありうるので、そのエスケープは畳み込み対象の文字も書き出す — そのため常に
              // 生の名前とは異なる。
              const skeletonEscape = escapeSkeletonNameChars(r.name);
              const escapedName = nameUnusual
                ? skeletonCollision
                  ? skeletonEscape !== r.name
                    ? skeletonEscape
                    : undefined
                  : escapeNameChars(
                      r.name,
                      nfcName !== r.name || mixedScripts || placeholderChar,
                    )
                : undefined;
              const ariaName = escapedName
                ? `${rowName} ${escapedName}`
                : rowName;
              const fetchDisplay = sanitizeRemoteDisplay(r.fetchUrl);
              const pushDisplay = sanitizeRemoteDisplay(r.pushUrl);
              // Same lookalike treatment as the name: two URLs that differ
              // only by invisible characters OR whitespace must not
              // tooltip identically (CSS collapses the latter out of the
              // inked text, so the tooltip carries the escapes).
              // 日本語: 名前と同じ「そっくりさん」対策: 不可視文字か空白だけが違う 2 つの URL が、同じツールチップに
              // なってはならない（CSS は空白を表示上つぶすので、ツールチップにエスケープを載せる）。
              const fetchTitle = fetchNonAscii
                ? escapeNameChars(r.fetchUrl, true)
                : fetchDisplay === r.fetchUrl &&
                    r.fetchUrl.replace(/\s+/g, ' ').trim() === r.fetchUrl
                  ? fetchDisplay
                  : escapeNameChars(r.fetchUrl);
              const pushTitle = pushNonAscii
                ? escapeNameChars(r.pushUrl, true)
                : pushDisplay === r.pushUrl &&
                    r.pushUrl.replace(/\s+/g, ' ').trim() === r.pushUrl
                  ? pushDisplay
                  : escapeNameChars(r.pushUrl);
              // 【補足】行の描画: 地球アイコン、名前（ツールチップにエスケープ済みの生の名前）、補足情報バッジ、
              // fetch URL（push URL が異なればツールチップに両方）、削除ボタン。削除ボタンは 2 回押し:
              // 1 回目で確認待ち（onConfirmRemove）になり文言が「確認」に変わり、2 回目で onRemove が呼ばれる。
              const extras = remoteExtras(r, t);
              return (
                <div
                  key={r.name}
                  className={styles.remoteRow}
                  data-testid="remote-row"
                >
                  <GlobeIcon size={13} className={styles.itemIcon} />
                  <span
                    className={styles.remoteName}
                    title={escapedName ?? displayName}
                    data-testid="remote-name"
                  >
                    {rowName}
                  </span>
                  {extras && (
                    <span
                      className={styles.remoteBadge}
                      title={extras}
                      data-testid="remote-badge"
                    >
                      {extras}
                    </span>
                  )}
                  <span
                    className={styles.remoteUrl}
                    data-testid="remote-url"
                    title={
                      r.pushUrl !== r.fetchUrl
                        ? `${t('branchPicker.remotes.urlTooltipFetch', { url: fetchTitle })}\n${t('branchPicker.remotes.urlTooltipPush', { url: pushTitle })}`
                        : fetchTitle
                    }
                  >
                    {fetchDisplay}
                  </span>
                  <button
                    type="button"
                    className={`${styles.remoteRemove} ${
                      confirmRemove === r.name ? styles.remoteRemoveConfirm : ''
                    }`}
                    disabled={!!busyAction}
                    onClick={() =>
                      confirmRemove === r.name
                        ? onRemove(r.name)
                        : onConfirmRemove(r.name)
                    }
                    aria-label={
                      confirmRemove === r.name
                        ? t('branchPicker.remotes.removeConfirmFor', {
                            name: ariaName,
                            extras,
                          })
                        : t('branchPicker.remotes.remove', {
                            name: ariaName,
                          })
                    }
                    data-testid={`remote-remove-${r.name}`}
                  >
                    {busyAction === 'remoteRemove' &&
                    removingName === r.name ? (
                      <Loader2Icon size={13} className={styles.spin} />
                    ) : confirmRemove === r.name ? (
                      t('branchPicker.remotes.removeConfirm')
                    ) : (
                      <Trash2Icon size={13} />
                    )}
                  </button>
                </div>
              );
            })
          )}
          <div className={styles.addRemoteForm} data-testid="remote-add-form">
            <input
              className={styles.inlineInputField}
              placeholder={t('branchPicker.remotes.namePlaceholder')}
              value={name}
              disabled={!!busyAction}
              onChange={(e) => onNameChange(e.target.value)}
              onKeyDown={(e) => {
                // An IME-owned Enter commits the composition, not the
                // form (WebKit marks it keyCode 229 while isComposing is
                // still false — the house guard shape).
                // 日本語: IME が処理する Enter は変換の確定であってフォーム送信ではない（WebKit では isComposing が
                // まだ false なのに keyCode 229 が付く — このコードベース共通のガードの書き方）。
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  return;
                if (e.key === 'Enter' && name.trim() && url.trim()) onAdd();
              }}
              spellCheck={false}
              autoComplete="off"
              data-testid="remote-add-name"
            />
            <input
              className={styles.inlineInputField}
              placeholder={t('branchPicker.remotes.urlPlaceholder')}
              value={url}
              disabled={!!busyAction}
              onChange={(e) => onUrlChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  return;
                if (e.key === 'Enter' && name.trim() && url.trim()) onAdd();
              }}
              spellCheck={false}
              autoComplete="off"
              data-testid="remote-add-url"
            />
            <button
              type="button"
              className={styles.addRemoteButton}
              disabled={!!busyAction || !name.trim() || !url.trim()}
              onClick={onAdd}
              data-testid="remote-add-submit"
            >
              {busyAction === 'remoteAdd' ? (
                <Loader2Icon size={13} className={styles.spin} />
              ) : (
                <PlusIcon size={13} />
              )}
              {t('branchPicker.remotes.add')}
            </button>
          </div>
        </>
      )}
    </>
  );
}

/**
 * What removal would destroy beyond the URL the row shows: git deletes the
 * whole `remote.<name>` section, and re-adding restores only the URL and
 * git's default refspec. Surfaced on the row so the two-click confirm names
 * the consequence instead of certifying a lossless round trip.
 *
 * 日本語
 * 削除すると、行に表示している URL 以外に何が失われるか。git は `remote.<name>` セクション全体を削除し、
 * 再追加で戻るのは URL と git の既定の refspec だけ。2 回押しの確認でその結果を明示し、
 * 「消してもまた追加すれば元通り」と誤解させないよう、行に表示する。
 * 【補足】戻り値は「部分クローンのフィルター · 独自 refspec · 追加 URL N 件 · その他の設定 N 件」のような
 * ' · ' 区切りの文字列。何も無ければ空文字列（バッジ非表示）。
 */
function remoteExtras(
  r: DaemonGitRemoteInfo,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const parts: string[] = [];
  // The filter is destroyed by removal even when the promisor flag itself
  // is unset, so the badge gates on either half of the pair.
  // 日本語: promisor フラグ自体が未設定でも、フィルター設定は削除で失われるので、ペアのどちらか一方があればバッジを出す。
  if (r.promisor || r.partialCloneFilter) {
    parts.push(
      r.partialCloneFilter
        ? t('branchPicker.remotes.partialClone', {
            // Config-sourced string: sanitize at the render boundary like
            // every other value on the row.
            // （設定由来の文字列なので、行の他の値と同様に表示の境界で不可視文字を除去する）
            filter: sanitizeRemoteDisplay(r.partialCloneFilter),
          })
        : t('branchPicker.remotes.promisor'),
    );
  }
  if (r.customRefspec) parts.push(t('branchPicker.remotes.customRefspec'));
  if (r.extraFetchUrls > 0 || r.extraPushUrls > 0) {
    parts.push(
      t('branchPicker.remotes.extraUrls', {
        count: r.extraFetchUrls + r.extraPushUrls,
      }),
    );
  }
  if (r.otherSettings > 0) {
    parts.push(
      t('branchPicker.remotes.otherSettings', { count: r.otherSettings }),
    );
  }
  return parts.join(' · ');
}
