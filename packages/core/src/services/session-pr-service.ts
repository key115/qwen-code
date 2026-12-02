/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { isNodeError } from '../utils/errors.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { SESSION_PR_ISSUE_LIST_LIMIT } from '../utils/github-pr-issues.js';

// 【補足】このファイルの役割: セッションと GitHub プルリクエスト（PR）の紐付け（binding）を
// `<chatsDir>/<sessionId>.pr.json` サイドカーに永続化し、読み書き・マージ・移動する。
// 主な利用箇所:
// - packages/core/src/tools/shell.ts: シェルツールが `gh pr create` を実行したかを
//   commandRunsGhPrCreate() で判定し、作成された PR を upsertSessionPrs() で紐付ける。
// - packages/cli/src/serve/routes/session.ts、acp-http/dispatch.ts: HTTP API 経由で upsertSessionPr()。
// - packages/cli/src/serve/server/session-pr-refresh.ts: 定期更新で PR/Issue の状態を
//   updateSessionPrStates() で書き換える。
// - packages/cli/src/serve/routes/session-pr-backfill.ts: replaceSessionPrs() で一括置換。
// - packages/core/src/services/sessionService.ts: アーカイブ状態の移動で moveSessionPrSidecar()。
// 並行制御が二段構え: プロセス内キュー（mutationQueue）+ プロセス間ファイルロック（proper-lockfile）。
// セッション子プロセスとデーモンの両方が同じファイルを書くため。
// 一覧の上限（10 件）を超えたときは「由来（source）の権威（authority）」が低いものから追い出す。

/**
 * Persisted GitHub pull request binding for a session. Written by the daemon
 * when a PR is created from the session (e.g. the Web Shell Git dialog), and
 * read on session listing so the binding survives daemon restarts. A session
 * may produce several PRs (stacked or unrelated), so the sidecar keeps a
 * bounded list ordered by binding time — the last entry is the latest.
 *
 * Stored as a sidecar JSON file alongside the session's JSONL transcript at
 * `<chatsDir>/<sessionId>.pr.json`.
 *
 * 日本語
 * セッションに永続化された GitHub プルリクエストの紐付け。セッションから PR が作成されたとき
 * （例: Web Shell の Git ダイアログ）にデーモンが書き込み、セッション一覧の取得時に読み込む
 * ことで、デーモンが再起動しても紐付けが残る。1 つのセッションが複数の PR（スタック型や無関係なもの）
 * を作ることがあるため、サイドカーは紐付け時刻順の上限付きリストを保持する — 最後の要素が最新。
 *
 * セッションの JSONL トランスクリプトの隣に、`<chatsDir>/<sessionId>.pr.json` という
 * サイドカー JSON ファイルとして保存される。
 */
export interface SessionPr {
  number: number;
  url: string;
  createdAt: string;
  /** Snapshot at last write/refresh; refreshed by the daemon timer. （最後の書き込み/更新時点のスナップショット。デーモンのタイマーで更新される。） */
  state?: SessionPrState;
  /**
   * Binding provenance, ranked by the tail cap's eviction: the session's
   * convention and created PRs outrank PRs it merely reviewed. Absent on
   * entries persisted before provenance was recorded.
   *
   * 日本語
   * 紐付けの由来（provenance）。上限超過時の追い出し順位に使われる: セッションの命名規約
   * （worktree）や作成した PR は、単にレビューしただけの PR より優先される。由来が記録される
   * 以前に保存されたエントリでは存在しない。
   */
  source?: SessionPrSource;
  /**
   * The job this session does for the PR (role-aware bound delivery).
   * Assigned by the command-position backfill (`/review`, `/verify-pr`) or
   * explicitly through the metadata route; absent means untyped.
   *
   * 日本語
   * このセッションがその PR に対して担う役割（役割を考慮した紐付け先への配信に使う）。
   * コマンド位置からのバックフィル（`/review`、`/verify-pr`）で付与されるか、メタデータ用
   * ルートで明示的に設定される。無い場合は役割未指定。
   */
  role?: SessionPrRole;
  /**
   * Issues the PR closes (GitHub's closing references), snapshotted by the
   * daemon timer — never bound by clients. Absent until the first refresh
   * after binding; an empty array means "fetched, none".
   *
   * 日本語
   * この PR がクローズする Issue（GitHub の closing references）。デーモンのタイマーが
   * スナップショットを取る — クライアントが紐付けることはない。紐付け後の最初の更新までは
   * 存在せず、空配列は「取得済みで該当なし」を意味する。
   */
  issues?: SessionPrIssue[];
}

// 【補足】PR の状態（オープン/マージ済み/クローズ）。
export type SessionPrState = 'open' | 'merged' | 'closed';

/**
 * Why a binding exists. The worktree slug/branch convention names the PR the
 * session EXISTS FOR; a gh-verified create names the PR the session CREATED;
 * a `/review` or `/verify-pr` command names a PR it merely looked at.
 *
 * 日本語
 * 紐付けが存在する理由。ワークツリーのスラッグ/ブランチの命名規約（'worktree'）は、
 * そのセッションが「そのために存在する」PR を指す。gh で検証された作成（'create'）は、
 * セッションが「作成した」PR を指す。`/review` や `/verify-pr` コマンド（'review'）は、
 * 単に見ただけの PR を指す。
 */
export type SessionPrSource = 'create' | 'worktree' | 'review';

/**
 * The job a bound session does for a PR — the routing axis of the GitHub
 * channel's role-aware bound delivery (one winner per role, fan-out across
 * roles). A closed vocabulary: the command-position backfill assigns
 * `review` / `verify` from `/review` / `/verify-pr`, `fix` is bound
 * explicitly through the session metadata route. Absent means untyped:
 * every binding persisted before roles existed stays valid.
 *
 * 日本語
 * 紐付けられたセッションが PR に対して担う役割 — GitHub チャネルの「役割を考慮した紐付け先配信」
 * におけるルーティングの軸（役割ごとに 1 セッションが勝ち、役割をまたいでは複数に配信）。
 * 閉じた語彙: コマンド位置からのバックフィルが `/review` / `/verify-pr` から `review` / `verify`
 * を付与し、`fix` はセッションのメタデータ用ルートで明示的に紐付けられる。無い場合は役割未指定:
 * 役割という概念が導入される前に保存された紐付けもすべて有効なままとなる。
 */
export const PR_BINDING_ROLES = ['review', 'verify', 'fix'] as const;

// 【補足】`as const` 配列から 'review' | 'verify' | 'fix' のユニオン型を導出する。
export type SessionPrRole = (typeof PR_BINDING_ROLES)[number];

// 【補足】未知の値が有効な役割かを判定する型ガード。
export function isSessionPrRole(value: unknown): value is SessionPrRole {
  return (
    typeof value === 'string' &&
    (PR_BINDING_ROLES as readonly string[]).includes(value)
  );
}

// 【補足】PR がクローズする Issue 1 件分の情報。
export interface SessionPrIssue {
  number: number;
  url: string;
  /** Snapshot at last refresh; `not_planned` covers GitHub's "duplicate" too. （最後の更新時点のスナップショット。`not_planned` は GitHub の「duplicate（重複）」も含む。） */
  state?: SessionPrIssueState;
}

export type SessionPrIssueState = 'open' | 'completed' | 'not_planned';

// 【補足】【注意: 実装との差異】下の JSDoc は「最古の紐付けから捨てる」とあるが、実際の
// capSessionPrListByAuthority() は由来の権威（review < 由来なし < create < worktree）が低いものを
// 先に捨て、同じ権威の中で古いものから捨てる。
/** Bound on the persisted PR list; oldest bindings are dropped beyond it. （永続化する PR リストの上限。超えた分は最も古い紐付けから捨てられる。） */
export const SESSION_PR_LIST_LIMIT = 10;

/** Upper bound for a bound PR URL; generous for enterprise hosts + long paths. （紐付ける PR URL の長さ上限。エンタープライズのホスト名や長いパスにも十分な余裕を持たせている。） */
export const SESSION_PR_URL_MAX_LENGTH = 2048;

// 【補足】サイドカーファイルのルート形（{ prs: [...] }）。
interface SessionPrList {
  prs: SessionPr[];
}

// Mirrors the bridge's hasControlCharacter (ESLint forbids control-char
// regexes).
// ブリッジ側の hasControlCharacter と同じ処理（ESLint が制御文字を含む正規表現を禁止しているため、
// 文字コードで判定する）。
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/**
 * Shape check for a binding url: rendered as a link target (http(s) only),
 * bounded, and free of control characters (the bridge interpolates it into
 * a stderr audit line, where a control character would forge log lines).
 * Every writer that persists a caller-supplied url must apply it: the
 * reader fails the WHOLE list closed on one invalid entry. PR and issue
 * urls share the rule.
 *
 * 日本語
 * 紐付け URL の形チェック: リンク先として描画される（http(s) のみ許可）、長さに上限がある、
 * 制御文字を含まない（ブリッジはこの URL を stderr の監査ログ行に埋め込むため、制御文字が
 * あるとログ行を偽造できてしまう）。呼び出し側から渡された URL を永続化するすべての書き手は
 * このチェックを適用しなければならない: 読み手は不正なエントリが 1 件でもあるとリスト「全体」を
 * 無効扱い（fail closed）にするため。PR と Issue の URL で同じルールを共有する。
 */
export function isValidSessionPrUrl(url: string): boolean {
  return (
    url.length <= SESSION_PR_URL_MAX_LENGTH &&
    /^https?:\/\//i.test(url) &&
    !hasControlCharacter(url)
  );
}

function isValidBindingUrl(value: unknown): value is string {
  return typeof value === 'string' && isValidSessionPrUrl(value);
}

function isValidSessionPrIssue(value: unknown): value is SessionPrIssue {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isValidBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'completed' ||
      v['state'] === 'not_planned')
  );
}

/** Runtime shape check for one entry. （エントリ 1 件の実行時形チェック。） */
function isValidSessionPr(value: unknown): value is SessionPr {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isValidBindingUrl(v['url']) &&
    typeof v['createdAt'] === 'string' &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'merged' ||
      v['state'] === 'closed') &&
    (v['source'] === undefined ||
      v['source'] === 'create' ||
      v['source'] === 'worktree' ||
      v['source'] === 'review') &&
    (v['role'] === undefined || isSessionPrRole(v['role'])) &&
    (v['issues'] === undefined ||
      (Array.isArray(v['issues']) &&
        v['issues'].length <= SESSION_PR_ISSUE_LIST_LIMIT &&
        v['issues'].every(isValidSessionPrIssue)))
  );
}

/**
 * Runtime shape check for a parsed sidecar object. Guards against partial
 * writes and manual edits (same rationale as the worktree sidecar check).
 * An EMPTY list is a valid shape: replaceSessionPrs's explicit empty plan
 * clears the bindings by writing {prs: []}, and that clear must read back
 * as an authoritative "no bindings", not as corruption.
 *
 * 日本語
 * パース済みサイドカーオブジェクトの実行時形チェック。書きかけのファイルや手動編集から守る
 * （ワークツリーのサイドカーチェックと同じ理由）。「空」リストは正しい形である:
 * replaceSessionPrs の明示的な空プランは {prs: []} を書くことで紐付けをクリアするので、
 * その結果は破損ではなく、確定的な「紐付けなし」として読み返されなければならない。
 */
function isValidSessionPrList(value: unknown): value is SessionPrList {
  if (value === null || typeof value !== 'object') return false;
  const prs = (value as Record<string, unknown>)['prs'];
  return Array.isArray(prs) && prs.every(isValidSessionPr);
}

// 【補足】詳細な読み込み結果。判別可能ユニオンで「ok（リストあり）」「absent（ファイル無し）」
// 「invalid（壊れている）」を区別する。
export type SessionPrsReadResult =
  | { status: 'ok'; prs: SessionPr[] }
  | { status: 'absent' }
  | { status: 'invalid' };

/**
 * Read the sidecar, distinguishing an ABSENT file (the session was never
 * bound, or its last binding was removed — an authoritative "no bindings")
 * from an INVALID one (bad JSON or failed shape check — the bindings are
 * unknown, not empty). A well-formed EMPTY list is a valid clear, not
 * corruption: it reads back as ok with no entries, the same authoritative
 * "no bindings" as an absent file. Callers that project bindings into
 * authoritative snapshots need the distinction; a corrupt sidecar must not
 * read as an unbind. Throws only on unexpected I/O errors.
 *
 * 日本語
 * サイドカーを読む。ファイルが「存在しない」場合（一度も紐付けられていない、または最後の
 * 紐付けが削除された — 確定的な「紐付けなし」）と、「不正」な場合（JSON が壊れている、
 * 形チェックに失敗 — 紐付けは空ではなく不明）を区別する。正しい形の「空」リストは破損ではなく
 * 正当なクリア: ok・要素なしとして読み返され、ファイルが無い場合と同じ確定的な「紐付けなし」になる。
 * 紐付けを確定的なスナップショットに射影する呼び出し側はこの区別を必要とする:
 * 壊れたサイドカーが「紐付け解除」として読まれてはならない。想定外の I/O エラーのときだけ throw する。
 */
export async function readSessionPrsDetailed(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionPrsReadResult> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fs.readFile(filePath, {
          encoding: 'utf-8',
          signal: options.signal,
        })
      : await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { status: 'absent' };
    }
    throw error;
  }
  options.signal?.throwIfAborted();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid' };
  }
  options.signal?.throwIfAborted();
  if (!isValidSessionPrList(parsed)) return { status: 'invalid' };
  return { status: 'ok', prs: parsed.prs };
}

/**
 * Read the sidecar. Returns null when the file does not exist, is invalid
 * JSON, or fails the shape check. Throws only on unexpected I/O errors.
 *
 * 日本語
 * サイドカーを読む。ファイルが無い、JSON が不正、形チェックに失敗のいずれでも null を返す
 * （absent と invalid を区別しない簡易版）。想定外の I/O エラーのときだけ throw する。
 * 【補足】下の upsert 系は `?? []` で null を空リストとして扱うため、壊れたサイドカーは
 * 次の書き込みで上書きされる点に注意。
 */
export async function readSessionPrs(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionPr[] | null> {
  const result = await readSessionPrsDetailed(filePath, options);
  return result.status === 'ok' ? result.prs : null;
}

/** Writes the PR sidecar via `atomicWriteJSON`. （`atomicWriteJSON` で PR サイドカーを書き込む。【補足】ロックは取らないため、このファイル内では常に enqueuePrMutation の中から呼ばれる。） */
export async function writeSessionPrs(
  filePath: string,
  prs: SessionPr[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteJSON(filePath, { prs } satisfies SessionPrList, options);
}

// The execution gate's grammar — a CLOSED set, on purpose. A segment runs
// `gh pr create` when it reads, in order:
//
//   1. leading single-word assignments (`GH_TOKEN=x`, `FOO=bar`);
//   2. any chain of wrappers from {sudo, env, nohup, command}, each with up
//      to three flags (with one optional value) or assignments;
//   3. the gh binary — bare `gh`, `gh.exe`/`.cmd`/`.bat`, or any
//      path-qualified spelling (`/usr/bin/gh`, `~/bin/gh.cmd`, `./gh`,
//      `bin/gh`, `C:\tools\gh.exe`, `\\srv\share\gh.exe`);
//   4. `pr create` or the `pr new` alias.
//
// `gh pr create` must START the segment: `grep -rn 'gh pr create'` mentions
// the phrase as an argument and must not count, while `cd /w && gh pr
// create` or `FOO=bar gh pr create | tee log` do. Shapes outside the
// grammar — a value containing whitespace (`GH_TOKEN="a b"`), a command
// substitution, `bash -c "…"`, `timeout 60 gh …`, a subshell, a
// line-continuation inside the invocation — deliberately do NOT match:
// the gate fails closed, the create still runs, and only the binding is
// skipped (recoverable through `/review <N>` or the worktree convention).
// Quote-awareness stays approximate because the shell-aware tokenizer lives
// in tools/shell.ts and cannot be imported here without pulling it into
// the serve bundle closure. This is only the execution gate — it cannot
// attribute a printed URL to gh's own run, so callers must verify the
// binding with gh itself before persisting it.
//
// 日本語
// 実行ゲートの文法 — 意図的に「閉じた」集合。コマンドの区切り（セグメント）が次の順で
// 読める場合に、そのセグメントは `gh pr create` を実行するとみなす:
//
//   1. 先頭の単語 1 つからなる変数代入（`GH_TOKEN=x`、`FOO=bar`）が 0 個以上;
//   2. {sudo, env, nohup, command} からなるラッパーの連鎖。各ラッパーは最大 3 つまでの
//      フラグ（値を 1 つ伴ってもよい）または代入を持てる;
//   3. gh のバイナリ — 素の `gh`、`gh.exe`/`.cmd`/`.bat`、またはパス付きの任意の表記
//      （`/usr/bin/gh`、`~/bin/gh.cmd`、`./gh`、`bin/gh`、`C:\tools\gh.exe`、`\\srv\share\gh.exe`）;
//   4. `pr create` またはその別名 `pr new`。
//
// `gh pr create` はセグメントの「先頭」になければならない: `grep -rn 'gh pr create'` は
// この語句を引数として言及しているだけなので数えないが、`cd /w && gh pr create` や
// `FOO=bar gh pr create | tee log` は数える。文法の外にある形 — 空白を含む値
// （`GH_TOKEN="a b"`）、コマンド置換、`bash -c "…"`、`timeout 60 gh …`、サブシェル、
// 呼び出し途中の行継続 — は意図的にマッチさせない: ゲートは安全側に倒れ（fail closed）、
// PR 作成自体は実行されるが紐付けだけがスキップされる（`/review <N>` やワークツリー命名規約で
// 後から回復可能）。クォートの扱いは近似のままにしている。シェルを理解するトークナイザは
// tools/shell.ts にあり、ここで import すると serve バンドルの依存閉包に取り込まれてしまうため。
// これはあくまで実行ゲートであり、出力された URL が gh 自身の実行によるものかまでは判断
// できないので、呼び出し側は永続化する前に gh 自体で紐付けを検証しなければならない。
// 【補足】正規表現の構成: `^\s*` 先頭空白 → `(?:NAME=\S+\s+)*` 代入 →
// `(?:(?:sudo|env|nohup|command)\s+(...){0,3})*` ラッパーとそのフラグ/代入 →
// `(?:\S*[/\\])?gh(?:\.exe|\.cmd|\.bat)?` パス付き gh → `\s+pr\s+(?:create|new)\b`。
const GH_PR_CREATE_SEGMENT_PATTERN =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:sudo|env|nohup|command)\s+(?:-\S+(?:\s+\S+)?\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+){0,3})*(?:\S*[/\\])?gh(?:\.exe|\.cmd|\.bat)?\s+pr\s+(?:create|new)\b/;

// 【補足】シェルコマンド文字列が `gh pr create` を実行するかを判定する
// （packages/core/src/tools/shell.ts から呼ばれ、true なら実行後に PR 紐付けを試みる）。
// `&&`、`||`、`;`、`|`、改行でセグメントに分割し、どれか 1 つでも文法にマッチすれば true。
export function commandRunsGhPrCreate(command: string): boolean {
  return (
    command
      // \n is a standard shell separator: model-authored commands routinely
      // span lines, and the gate must see a `gh pr create` on a later line.
      // \n は標準的なシェルの区切り: モデルが書くコマンドは複数行にまたがることがよくあり、
      // ゲートは後続行にある `gh pr create` も検出しなければならない。
      .split(/&&|\|\||[;|\n]/)
      .some((segment) => GH_PR_CREATE_SEGMENT_PATTERN.test(segment))
  );
}

// 【補足】ghPrCreateInlineEnv() 用の補助パターン:
// - GH_INLINE_ENV_ASSIGNMENT_PATTERN: `GH_xxx=値` / `GITHUB_xxx=値` の代入トークン（名前と値をキャプチャ）
// - GH_ENV_NAME_PATTERN: GH_ / GITHUB_ で始まる環境変数名
// - GH_CREATE_WRAPPER_NAMES: 文法で許すラッパーコマンド名
// - GH_BINARY_PATTERN: gh バイナリのトークン（パス付き・拡張子付きを含む）
const GH_INLINE_ENV_ASSIGNMENT_PATTERN =
  /^(GH_[A-Za-z0-9_]*|GITHUB_[A-Za-z0-9_]*)=(\S+)$/;
const GH_ENV_NAME_PATTERN = /^(?:GH_|GITHUB_)[A-Za-z0-9_]*$/;
const GH_CREATE_WRAPPER_NAMES = new Set(['sudo', 'env', 'nohup', 'command']);
const GH_BINARY_PATTERN = /(?:^|[/\\])gh(?:\.exe|\.cmd|\.bat)?$/;

/**
 * Approximates the shell's own expansion so the verification legs
 * authenticate the way the create itself did: surrounding quotes are
 * syntax, and `$VAR`/`${VAR}` names the process environment the child
 * shell expands from (an absent variable expands to the empty string,
 * matching the shell). Single quotes suppress expansion in the shell too.
 * Command substitutions (`$(…)`) and parameter-expansion operators
 * (`${VAR:-default}`, `${VAR#pat}`, …) stay literal — they cannot be
 * evaluated here, and a wrong guess must not authenticate the legs.
 *
 * 日本語
 * シェル自身の展開を近似し、検証用の gh 呼び出し（legs）が PR 作成時と同じ方法で認証される
 * ようにする: 前後のクォートは構文として除去し、`$VAR`/`${VAR}` は子シェルが展開に使う
 * プロセス環境変数を指す（未定義の変数は空文字列に展開 — シェルと同じ）。シングルクォートは
 * シェルと同様に展開を抑止する。コマンド置換（`$(…)`）やパラメータ展開演算子
 * （`${VAR:-default}`、`${VAR#pat}` など）はリテラルのまま残す — ここでは評価できず、
 * 推測を誤った値で検証呼び出しを認証させてはならないため。
 */
function expandInlineEnvValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1)
      : raw;
  // A `${` that is not the plain `${NAME}` form carries an operator.
  // 単純な `${NAME}` 形式でない `${` は演算子を含んでいる（→ 展開せずそのまま返す）。
  if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(unquoted)) return unquoted;
  return unquoted.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_match, braced: string | undefined, bare: string | undefined) =>
      process.env[braced ?? bare ?? ''] ?? '',
  );
}

/**
 * The inline `GH_*`/`GITHUB_*` credential changes a `gh pr create` run
 * carries (e.g. `GH_TOKEN=… gh pr create --fill`). The gh legs that verify
 * a create must authenticate the way the create itself did: with an inline
 * token and no ambient gh auth, a bare verification run errors and the
 * binding silently misses; with an ambient token the create explicitly
 * shed (`unset GH_TOKEN`, `env -u GH_TOKEN`, `env -i`), the legs must shed
 * it too. The record is an OVERLAY onto the process environment: a string
 * value sets the variable, `undefined` removes it.
 *
 * Collection follows the command in order and mirrors the execution gate's
 * closed grammar. `export`/`unset` segments accumulate into the exported
 * state that is visible to every LATER segment — an export after the
 * create cannot have authenticated it. For each gate-matching segment the
 * record is that exported state plus the segment's own prefix: assignments
 * (non-GH ones are skipped, not terminators), wrapper names, their flags
 * and values (`env -u NAME` removes, `env -i` drops every ambient GH
 * credential), stopping at the gh binary — assignments after it are gh
 * arguments, not environment. The LAST gate-matching segment wins, so a
 * non-creating gate-matching segment cannot shadow a later create's token.
 * Values are single shell words: a quoted value with whitespace or a
 * command substitution is outside the gate's grammar and stays literal.
 *
 * 日本語
 * `gh pr create` の実行が伴うインラインの `GH_*`/`GITHUB_*` 認証情報の変更
 * （例: `GH_TOKEN=… gh pr create --fill`）。作成を検証する gh 呼び出しは、作成自体と同じ方法で
 * 認証されなければならない: インラインのトークンがあり環境側の gh 認証が無い場合、素の検証実行は
 * エラーになり紐付けが黙って失われる。逆に、作成時に環境のトークンを明示的に捨てていた
 * （`unset GH_TOKEN`、`env -u GH_TOKEN`、`env -i`）なら、検証呼び出しも捨てなければならない。
 * 戻り値のレコードはプロセス環境への「上書き（overlay）」: 文字列値は変数を設定し、
 * `undefined` は変数を削除する。
 *
 * 収集はコマンドを順に追い、実行ゲートの閉じた文法に従う。`export`/`unset` のセグメントは、
 * それ「以降」のすべてのセグメントから見える export 済み状態として蓄積される — 作成の後に
 * ある export が作成の認証に使われたはずはない。ゲートにマッチする各セグメントについて、
 * レコードは「その時点の export 済み状態 + そのセグメント自身の前置部分」になる: 代入
 * （GH 以外の代入は読み飛ばし、終端とはみなさない）、ラッパー名、そのフラグと値
 * （`env -u NAME` は削除、`env -i` は環境の GH 認証情報をすべて落とす）を処理し、gh バイナリで
 * 止まる — その後ろの代入は gh の引数であって環境ではない。ゲートにマッチする「最後の」
 * セグメントが勝つので、作成しない（が文法にはマッチする）セグメントが後の作成のトークンを
 * 隠すことはない。値は単一のシェル単語: 空白を含むクォート値やコマンド置換はゲートの文法外で、
 * リテラルのまま残る。
 * 【補足】呼び出し元は packages/core/src/tools/shell.ts。変更が無ければ undefined を返す。
 */
export function ghPrCreateInlineEnv(
  command: string,
): Readonly<Record<string, string | undefined>> | undefined {
  const exported: Record<string, string | undefined> = {};
  let record: Record<string, string | undefined> | undefined;
  const dropAmbient = (env: Record<string, string | undefined>): void => {
    for (const name of Object.keys(process.env)) {
      if (GH_ENV_NAME_PATTERN.test(name)) env[name] = undefined;
    }
  };
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/);
    // `export GH_TOKEN=…` / `unset GH_TOKEN` in ANY segment binds or
    // removes the variable for every later segment of the command.
    // どのセグメントにある `export GH_TOKEN=…` / `unset GH_TOKEN` でも、コマンド内の
    // それ以降のすべてのセグメントに対して変数を設定/削除する。
    if (tokens[0] === 'export') {
      for (let i = 1; i < tokens.length; i++) {
        const assignment = GH_INLINE_ENV_ASSIGNMENT_PATTERN.exec(tokens[i]);
        if (assignment !== null) {
          exported[assignment[1]] = expandInlineEnvValue(assignment[2]);
          continue;
        }
        // A non-GH assignment (`export FOO=bar GH_TOKEN=x`) exports both —
        // skip it; only a bare name (`export PATH`) cannot be evaluated.
        // GH 以外の代入（`export FOO=bar GH_TOKEN=x`）は両方とも export される — それは
        // 読み飛ばす。評価できないのは値の無い素の名前（`export PATH`）だけ（→ そこで打ち切る）。
        if (!tokens[i].includes('=')) break;
      }
      continue;
    }
    if (tokens[0] === 'unset') {
      for (const token of tokens.slice(1)) {
        if (GH_ENV_NAME_PATTERN.test(token)) exported[token] = undefined;
      }
      continue;
    }
    if (!GH_PR_CREATE_SEGMENT_PATTERN.test(segment)) continue;
    const env: Record<string, string | undefined> = { ...exported };
    let pendingFlag: string | undefined;
    for (const token of tokens) {
      const assignment = GH_INLINE_ENV_ASSIGNMENT_PATTERN.exec(token);
      if (assignment !== null) {
        env[assignment[1]] = expandInlineEnvValue(assignment[2]);
        pendingFlag = undefined;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=\S+$/.test(token)) {
        // A non-GH assignment (`FOO=bar GH_TOKEN=x gh pr create`) — the
        // gate grammar admits it, so it must not end the scan.
        // GH 以外の代入（`FOO=bar GH_TOKEN=x gh pr create`）— ゲートの文法が許しているので、
        // 走査をここで終えてはならない。
        pendingFlag = undefined;
        continue;
      }
      if (GH_BINARY_PATTERN.test(token)) break;
      if (pendingFlag !== undefined) {
        // A flag's value (`sudo -u runner`, `env -u GH_TOKEN`), not the
        // binary.
        // フラグの値（`sudo -u runner`、`env -u GH_TOKEN`）であって、バイナリではない。
        if (pendingFlag === '-u' && GH_ENV_NAME_PATTERN.test(token)) {
          env[token] = undefined;
        }
        pendingFlag = undefined;
        continue;
      }
      if (token === '-i') {
        dropAmbient(env);
        continue;
      }
      if (GH_CREATE_WRAPPER_NAMES.has(token) || token.startsWith('-')) {
        pendingFlag = token.startsWith('-') ? token : undefined;
        continue;
      }
      break;
    }
    record = env;
  }
  if (record === undefined) return undefined;
  return Object.keys(record).length > 0 ? record : undefined;
}

/**
 * Wire projection of a binding: drops the sidecar-only `createdAt` and omits
 * absent optionals, so responses, events, and live bridge entries all carry
 * the same shape.
 *
 * 日本語
 * 紐付けの通信用（wire）射影: サイドカー専用の `createdAt` を落とし、存在しないオプショナル項目は
 * 省略する。これにより API レスポンス、イベント、ライブなブリッジのエントリがすべて同じ形になる。
 * 【補足】引数で分割代入（destructuring）を使い、createdAt 以外のフィールドを直接受け取っている。
 */
export function toSessionPrInfo({
  number,
  url,
  state,
  source,
  role,
  issues,
}: Omit<SessionPr, 'createdAt'>): Omit<SessionPr, 'createdAt'> {
  return {
    number,
    url,
    ...(state ? { state } : {}),
    ...(source ? { source } : {}),
    ...(role ? { role } : {}),
    ...(issues ? { issues } : {}),
  };
}

/**
 * Union two binding lists, deduping by PR number and keeping each number's
 * freshest entry (by createdAt), ordered by binding time and capped. Used
 * when an archive-state move finds both halves of a split pair: the sidecar
 * is the append-only binding history, so the halves are merged instead of
 * one being stranded.
 *
 * 日本語
 * 2 つの紐付けリストを和集合にする。PR 番号で重複を除き、各番号について最も新しい（createdAt 基準）
 * エントリを残し、紐付け時刻順に並べて上限を適用する。アーカイブ状態の移動で、分断されたペアの
 * 両方の片割れが見つかったときに使う: サイドカーは追記専用の紐付け履歴なので、片方を取り残す
 * のではなく両者をマージする。
 */
export function mergeSessionPrLists(
  base: SessionPr[],
  incoming: SessionPr[],
): SessionPr[] {
  const byNumber = new Map<number, SessionPr>();
  for (const entry of [...base, ...incoming]) {
    const known = byNumber.get(entry.number);
    if (!known) {
      byNumber.set(entry.number, entry);
      continue;
    }
    // The freshest entry survives (the badge renders binding recency), but
    // a same-PR dedup must not DOWNGRADE provenance: the live shell binder
    // stamps `create` on one half of a split pair, and a later `/review`
    // backfill of the other half re-binds the number as `review` — keeping
    // the newer entry wholesale would hand the authority cap a rank-0
    // create binding to evict. Same rule as upsertSessionPr; a different
    // canonical url is another PR and carries nothing across.
    // 最も新しいエントリが残る（バッジは紐付けの新しさを表示する）が、同じ PR の重複除去で
    // 由来を「格下げ」してはならない: ライブなシェルの紐付け処理は分断ペアの片方に `create` を
    // 付け、もう片方への後の `/review` バックフィルが同じ番号を `review` として再紐付けする —
    // 新しい方をまるごと残すと、権威による上限処理に、追い出し対象であるランク 0 の create
    // 紐付けを渡してしまう。upsertSessionPr と同じルール。正規化 URL が異なるものは別の PR であり、
    // 何も引き継がない。
    const [newer, older] =
      entry.createdAt >= known.createdAt ? [entry, known] : [known, entry];
    const samePr =
      canonicalSessionPrUrl(newer.url) === canonicalSessionPrUrl(older.url);
    const source =
      samePr &&
      sessionPrSourceAuthority(older.source) >
        sessionPrSourceAuthority(newer.source)
        ? older.source
        : newer.source;
    // Role: the NEWER half wins outright, absence included. A missing role
    // on the newer half can be an explicit `role: null` clear (the metadata
    // route writes a newer role-less sidecar), and resurrecting the older
    // half's role here would re-enable instructions the operator removed.
    // Unlike provenance, role has no authority ladder to preserve.
    // 役割（role）: 「新しい」片割れが無条件に勝つ。役割が無いことも含めて。新しい方に役割が
    // 無いのは明示的な `role: null` によるクリアかもしれない（メタデータ用ルートは役割の無い
    // 新しいサイドカーを書く）ので、ここで古い方の役割を復活させると、運用者が取り除いた指示を
    // 再び有効にしてしまう。由来と違って、役割には守るべき権威の序列は無い。
    byNumber.set(entry.number, {
      ...newer,
      ...(source !== undefined ? { source } : {}),
    });
  }
  return capSessionPrListByAuthority(
    [...byNumber.values()].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt),
    ),
  );
}

// Provenance rank for the tail cap and for source merges. Entries persisted
// before provenance was recorded sit between reviews and creates: they may
// be a session's created or convention binding, so a weak candidate must
// never displace one — but a verified create still outranks them.
//
// 日本語
// 上限処理と由来のマージに使う、由来の順位。由来が記録される前に保存されたエントリは review と
// create の間に位置する: それらはセッションが作成した、または命名規約による紐付けかもしれないので、
// 弱い候補がそれを追い出してはならない — ただし検証済みの create はそれより上位。
// 【補足】順位: worktree(3) > create(2) > 由来なし(1) > review(0)。
export function sessionPrSourceAuthority(
  source: SessionPrSource | undefined,
): number {
  switch (source) {
    case 'worktree':
      return 3;
    case 'create':
      return 2;
    case 'review':
      return 0;
    default:
      return 1;
  }
}

/**
 * Caps a binding list at {@link SESSION_PR_LIST_LIMIT}, dropping the weakest
 * entries first — lowest provenance authority, oldest position within the
 * same authority. The created and convention bindings a session exists for
 * survive an accumulation of reviewed numbers; offered-or-not plays no role,
 * because the strongest bindings are never re-offered by most writers.
 *
 * 日本語
 * 紐付けリストを {@link SESSION_PR_LIST_LIMIT} 件に制限し、最も弱いエントリから捨てる —
 * 由来の権威が最も低いもの、同じ権威の中では位置が最も古いもの。セッションが作成した紐付けや
 * 命名規約による紐付けは、レビューした番号が溜まっても生き残る。今回提示されたかどうかは関係ない:
 * 最も強い紐付けは、ほとんどの書き手から再提示されることがないため。
 * 【補足】手順: インデックス配列を (権威の昇順, 位置の昇順) でソートし、先頭から超過数ぶんを
 * 追い出し対象とする。`||` は比較結果が 0（同権威）のときに位置比較へフォールバックする書き方。
 * 残ったものは元の順序を保つ。
 */
function capSessionPrListByAuthority(list: SessionPr[]): SessionPr[] {
  const overflow = list.length - SESSION_PR_LIST_LIMIT;
  if (overflow <= 0) return list;
  const evictPositions = new Set(
    list
      .map((_, index) => index)
      .sort(
        (a, b) =>
          sessionPrSourceAuthority(list[a].source) -
            sessionPrSourceAuthority(list[b].source) || a - b,
      )
      .slice(0, overflow),
  );
  return list.filter((_, index) => !evictPositions.has(index));
}

// Cross-process file lock around every sidecar mutation. The live shell
// binder runs in the session child process while GitDialog, backfill, and
// the refresh sweep write from the daemon; the in-process queue below only
// serializes one of those processes, and `atomicWriteJSON`'s temp+rename
// carries no cross-process exclusion — an interleaved sweep rename would
// replace the file with a list computed before a concurrent create landed,
// silently dropping the new binding. Mirrors the mailbox two-tier pattern
// (in-process serialization inside, `proper-lockfile` outside).
//
// 日本語
// サイドカーのあらゆる変更を囲むプロセス間ファイルロック。ライブなシェルの紐付け処理は
// セッションの子プロセスで動き、GitDialog・バックフィル・更新スイープはデーモンから書き込む。
// 下のプロセス内キューはそのうち 1 プロセスしか直列化できず、`atomicWriteJSON` の一時ファイル +
// rename はプロセス間の排他を持たない — 割り込んだスイープの rename が、並行する作成が反映される
// 前に計算されたリストでファイルを置き換え、新しい紐付けを黙って消してしまう恐れがある。
// メールボックスの二層パターン（内側はプロセス内の直列化、外側は `proper-lockfile`）と同じ構成。
// 【補足】リトライは最大 10 回、待ち時間 5ms〜100ms の指数バックオフ（factor 2、ランダム化あり）。
// stale: 5000 は 5 秒更新されないロックを「放置された（stale）」とみなして奪取する設定。
const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: () => {
    // A stale-lock takeover is expected after a crashed holder; the
    // mutation still proceeds, so there is nothing to surface.
    // クラッシュした保持者の後に stale ロックが奪取されるのは想定内。変更処理はそのまま
    // 進むので、表に出すべきことは何もない。
  },
};

// 【補足】filePath に対するプロセス間ロックを取ってから run を実行し、終了後に（失敗しても）解放する。
async function withSidecarLock<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  // proper-lockfile locks by creating a sibling `<path>.lock` directory —
  // the atomic rename swap never disturbs it. Its default `realpath`
  // resolution requires the guarded path to EXIST, which a sidecar of a
  // session that never bound a PR does not — and materializing an empty
  // file before locking races a concurrent holder whose no-op mutation
  // unlinks the empty file it materialized, so the acquisition here would
  // fail ENOENT and the mutation would be lost. Canonicalize the parent
  // directory ourselves instead (the same lock path a realpath-resolving
  // holder computes, symlinked temp dirs included) and lock by path, so
  // the file need not exist and nothing is ever materialized.
  // proper-lockfile は兄弟の `<path>.lock` ディレクトリを作ることでロックする — アトミックな
  // rename による差し替えはこれを乱さない。既定の `realpath` 解決は保護対象のパスが「存在する」
  // ことを要求するが、PR を一度も紐付けていないセッションのサイドカーは存在しない — かといって
  // ロック前に空ファイルを作ると、何もしない変更で自分が作った空ファイルを unlink する並行保持者と
  // 競合し、ここでの取得が ENOENT で失敗して変更が失われる。そこで親ディレクトリだけを自前で
  // 正規化し（realpath で解決する保持者が計算するのと同じロックパスになる。シンボリックリンクされた
  // 一時ディレクトリも含む）、パスでロックする。こうすればファイルが存在する必要はなく、
  // 何も実体化されない。
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const lockPath = path.join(await fs.realpath(dir), path.basename(filePath));
  const release = await lockfile.lock(lockPath, {
    ...LOCK_OPTIONS,
    realpath: false,
  });
  try {
    return await run();
  } finally {
    try {
      await release();
    } catch {
      // Already released or compromised — never fail the mutation for the
      // lock teardown.
      // すでに解放済み、または奪取済み — ロックの後始末を理由に変更処理を失敗させることはしない。
    }
  }
}

// Serializes read-modify-write cycles per sidecar path WITHIN this process:
// concurrent mutations for the same session must not interleave (read [] →
// read [] → write [A] → write [B] would silently drop A), and the queue
// keeps same-process writers from stampeding the file lock. A failed
// predecessor must not block later mutations.
//
// 日本語
// このプロセス内で、サイドカーのパスごとに「読み込み→変更→書き込み」サイクルを直列化する:
// 同じセッションへの並行変更が交互に実行されてはならない（read [] → read [] → write [A] →
// write [B] では A が黙って消える）。またキューにより、同一プロセス内の書き手がファイルロックに
// 殺到するのも防ぐ。先行する操作が失敗しても、後続の操作をブロックしてはならない。
const mutationQueue = new Map<string, Promise<unknown>>();

// 【補足】プロセス内キューに積み、順番が来たらファイルロック（withSidecarLock）の中で run を実行する。
// 二層構造: 内側＝同一プロセス内の順序保証、外側＝他プロセス（セッション子プロセス/デーモン）との排他。
function enqueuePrMutation<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = mutationQueue.get(filePath) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => withSidecarLock(filePath, run));
  mutationQueue.set(filePath, next);
  // The cleanup chain must absorb `next`'s rejection too — a derived
  // finally/catch promise would otherwise reject unhandled whenever the
  // queued write fails, even though every caller awaits `next` itself.
  // 後片付けのチェーンも `next` の reject を吸収しなければならない — finally/catch から派生した
  // Promise を使うと、キューに積んだ書き込みが失敗するたびに、呼び出し側が全員 `next` 自体を
  // await しているにもかかわらず、未処理の reject（unhandled rejection）が発生してしまう。
  const cleanup = (): void => {
    if (mutationQueue.get(filePath) === next) mutationQueue.delete(filePath);
  };
  void next.then(cleanup, cleanup);
  return next;
}

/**
 * Canonical form of a binding url for same-target comparison: host/path
 * case, trailing slashes, query, and fragment never change which PR a url
 * names (GitHub hosts and repo paths are case-insensitive; query variants
 * are cache-busters), while the repository path does — a same-numbered PR
 * of a different repository is a different PR.
 *
 * 日本語
 * 同じ対象かを比較するための紐付け URL の正規形: ホスト/パスの大文字小文字、末尾のスラッシュ、
 * クエリ、フラグメントは、URL がどの PR を指すかを変えない（GitHub のホストとリポジトリパスは
 * 大文字小文字を区別せず、クエリの違いはキャッシュ回避用にすぎない）。一方リポジトリのパスは
 * 変える — 別リポジトリの同じ番号の PR は別の PR である。
 * 【補足】例: `https://GitHub.com/Org/Repo/pull/12/?x=1#y` → `https://github.com/org/repo/pull/12`。
 * URL として解析できなければ、文字列を小文字化して末尾スラッシュを除くだけにフォールバックする。
 */
export function canonicalSessionPrUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`
      .toLowerCase()
      .replace(/\/+$/, '');
  } catch {
    return url.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Insert or refresh a binding (matched by PR number) and persist the list,
 * capped at {@link SESSION_PR_LIST_LIMIT} by provenance authority (see
 * {@link upsertSessionPrs} — every writer caps the same way, so the
 * created and convention bindings a session exists for survive an
 * accumulation of reviewed numbers regardless of which writer overflowed
 * the list). A re-bind moves the number to the end (latest) with a fresh
 * createdAt — the badge renders binding recency, and the backfill cap
 * planner relies on the fresh createdAt to tell a concurrent re-bind from
 * an untouched snapshot entry. An omitted `state` preserves the known one
 * only for the same PR (same canonical url) — a different repository's
 * same-numbered PR is a different PR and must not inherit a terminal
 * state. An explicit `source` wins only against a weaker-or-equal persisted
 * one of the SAME PR (a re-bind never downgrades provenance); a different
 * PR's entry lends nothing.
 *
 * Entries the read-side shape check would reject are declined here: the
 * reader fails the WHOLE list closed, so persisting one poisoned entry would
 * erase every earlier binding until the next successful write. The issue
 * snapshot is kept on the same-PR condition: only the refresh sweep
 * writes it.
 *
 * 日本語
 * 紐付けを挿入または更新し（PR 番号で照合）、リストを永続化する。上限
 * {@link SESSION_PR_LIST_LIMIT} は由来の権威で適用する（{@link upsertSessionPrs} 参照 — すべての
 * 書き手が同じ方法で上限を適用するので、どの書き手がリストをあふれさせても、セッションが作成した
 * 紐付けや命名規約による紐付けは、レビューした番号が溜まっても生き残る）。再紐付けは、その番号を
 * 新しい createdAt と共に末尾（最新）へ移動する — バッジは紐付けの新しさを表示し、バックフィルの
 * 上限プランナーは新しい createdAt によって、並行した再紐付けと手つかずのスナップショットの
 * エントリを見分ける。`state` を省略した場合に既知の状態を引き継ぐのは同じ PR（同じ正規化 URL）
 * の場合だけ — 別リポジトリの同じ番号の PR は別の PR であり、終了状態を引き継いではならない。
 * 明示的な `source` が勝つのは、同じ PR の永続化済みの由来が同等以下の場合だけ（再紐付けで由来が
 * 格下げされることはない）。別の PR のエントリからは何も引き継がない。
 *
 * 読み取り側の形チェックで拒否されるエントリはここで受け付けない: 読み手はリスト「全体」を
 * 無効扱いにするので、汚染されたエントリを 1 件でも永続化すると、次に書き込みが成功するまで
 * それ以前のすべての紐付けが消えてしまう。Issue のスナップショットは同じ PR の場合だけ保持する:
 * それを書くのは更新スイープだけ。
 * 【補足】主な呼び出し元: packages/cli/src/serve/routes/session.ts（Web Shell の Git ダイアログ等）、
 * packages/cli/src/serve/acp-http/dispatch.ts。戻り値は書き込み後のリスト。
 */
export function upsertSessionPr(
  filePath: string,
  pr: {
    number: number;
    url: string;
    state?: SessionPrState;
    source?: SessionPrSource;
    /** Omitted preserves the known role; null clears it; a value sets it. （省略すると既知の役割を保持、null でクリア、値を指定するとその役割を設定。） */
    role?: SessionPrRole | null;
  },
): Promise<SessionPr[]> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const known = existing.find(
      (entry) =>
        entry.number === pr.number &&
        canonicalSessionPrUrl(entry.url) === canonicalSessionPrUrl(pr.url),
    );
    // An explicit source upgrades the entry (review → create) but never
    // DOWNGRADES it: the worktree convention binding names the PR the
    // session exists for, and a client-driven re-bind stamping 'create'
    // must not drop it into the rank the tail cap evicts first.
    // No known entry (a new number, or the number re-bound to ANOTHER PR)
    // takes the candidate's own source; a known one keeps the stronger.
    // 明示的な source はエントリを格上げする（review → create）が、決して「格下げ」はしない:
    // ワークツリー命名規約の紐付けはセッションがそのために存在する PR を指しており、クライアント
    // 起点の再紐付けが 'create' を付けて、上限処理で最初に追い出される順位に落としてはならない。
    // 既知のエントリが無い場合（新しい番号、またはその番号が「別の」PR に再紐付けされた場合）は
    // 候補自身の source を採用し、既知のエントリがあれば強い方を残す。
    const source =
      known === undefined
        ? pr.source
        : pr.source !== undefined &&
            sessionPrSourceAuthority(pr.source) >=
              sessionPrSourceAuthority(known.source)
          ? pr.source
          : known.source;
    const state = pr.state ?? known?.state;
    const role = pr.role === undefined ? known?.role : (pr.role ?? undefined);
    const entry: SessionPr = {
      number: pr.number,
      url: pr.url,
      createdAt: new Date().toISOString(),
      ...(state ? { state } : {}),
      ...(source ? { source } : {}),
      ...(role ? { role } : {}),
      ...(known?.issues ? { issues: known.issues } : {}),
    };
    if (!isValidSessionPr(entry)) return existing;
    const next = capSessionPrListByAuthority([
      ...existing.filter((e) => e.number !== pr.number),
      entry,
    ]);
    await writeSessionPrs(filePath, next);
    return next;
  });
}

/** One locked read-modify-write for several candidate bindings at once. （複数の候補紐付けを、ロック内の 1 回の読み込み→変更→書き込みで処理した結果。） */
export interface SessionPrUpsertManyResult {
  /** The persisted list after the mutation. （変更後に永続化されたリスト。） */
  prs: SessionPr[];
  /** Candidate numbers newly bound and present in `prs`. （新たに紐付けられ、`prs` に残っている候補番号［上限で即追い出されたものは含まない］。） */
  added: readonly number[];
  /** Candidate numbers already bound at the same URL. （すでに同じ URL で紐付け済みだった候補番号。） */
  alreadyBound: readonly number[];
  /** Candidate numbers with no url that were not already bound. （URL が無く、未紐付けだった候補番号。） */
  unresolved: readonly number[];
}

/**
 * Applies a run's candidate bindings in ONE locked read-modify-write.
 * Candidates are given in ascending authority order (later entries outrank
 * earlier ones under the tail cap). A number already bound at the SAME url
 * keeps its position and createdAt — moving it would falsify the
 * binding-time order the badge and tooltip render by — but a stronger
 * explicit source upgrades the entry in place, and an explicit state
 * repairs a stateless or stale snapshot without moving it. A number bound at a
 * DIFFERENT url is another PR (the same number in another repository is
 * another PR): the candidate re-binds it the way {@link upsertSessionPr}
 * does — replace the entry, fresh createdAt, the candidate's own source,
 * no state or provenance carry-over across the URL change. A candidate
 * without a url is
 * reported `unresolved` (unless already bound). New candidates append
 * with a fresh createdAt; the capped list is written once, so the write
 * cannot cascade and a failure cannot strand a partial result. The read
 * inside the lock sees bindings concurrent writers land before this
 * mutation.
 *
 * When the merged list overflows the cap, eviction is ranked by binding
 * provenance — reviewed PRs first, then pre-provenance entries, then
 * created, then the worktree convention; oldest position within the same
 * rank. Offered-or-not plays no role: a session's created and convention
 * bindings are never re-offered by most writers, and a weak run must not
 * displace them.
 *
 * 日本語
 * 1 回の実行で得られた候補紐付けを、ロック内の「1 回の」読み込み→変更→書き込みで適用する。
 * 候補は権威の昇順で渡される（上限処理では後の要素が前の要素より優先される）。すでに「同じ」URL
 * で紐付けられている番号は、位置と createdAt を保持する — 移動させるとバッジやツールチップが
 * 描画に使う紐付け時刻の順序を偽ることになる — ただし、より強い明示的な source はエントリをその場で
 * 格上げし、明示的な state は状態の無い/古いスナップショットを移動させずに修復する。「異なる」URL で
 * 紐付けられている番号は別の PR（別リポジトリの同じ番号は別の PR）: 候補は {@link upsertSessionPr}
 * と同じようにそれを再紐付けする — エントリを置き換え、createdAt を新しくし、候補自身の source を
 * 使い、URL の変更をまたいで状態や由来を引き継がない。URL の無い候補は（すでに紐付け済みでなければ）
 * `unresolved` として報告される。新しい候補は新しい createdAt で末尾に追加される。上限適用後の
 * リストは 1 回だけ書き込まれるので、書き込みが連鎖することはなく、失敗しても中途半端な結果が
 * 残ることはない。ロック内での読み込みは、この変更より前に並行する書き手が反映した紐付けを見る。
 *
 * マージ後のリストが上限をあふれた場合、追い出しは紐付けの由来で順位付けされる — レビューした PR、
 * 次に由来なしのエントリ、次に create、最後にワークツリー命名規約。同じ順位の中では位置が古いもの
 * から。今回提示されたかどうかは関係ない: セッションの create や命名規約の紐付けは、ほとんどの
 * 書き手から再提示されることがなく、弱い実行がそれらを追い出してはならない。
 * 【補足】主な呼び出し元: packages/core/src/tools/shell.ts（`gh pr create` 実行後の紐付け）、
 * packages/cli/src/ui/commands/pr-command.ts。
 */
export function upsertSessionPrs(
  filePath: string,
  candidates: ReadonlyArray<{
    number: number;
    url?: string;
    state?: SessionPrState;
    source?: SessionPrSource;
    role?: SessionPrRole;
  }>,
): Promise<SessionPrUpsertManyResult> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const next = [...existing];
    const appended = new Set<number>();
    const alreadyBound: number[] = [];
    const unresolved: number[] = [];
    let changed = false;
    for (const candidate of candidates) {
      const knownIndex = next.findIndex(
        (entry) => entry.number === candidate.number,
      );
      const known = knownIndex >= 0 ? next[knownIndex] : undefined;
      if (candidate.url === undefined) {
        (known ? alreadyBound : unresolved).push(candidate.number);
        continue;
      }
      if (
        known &&
        canonicalSessionPrUrl(known.url) ===
          canonicalSessionPrUrl(candidate.url)
      ) {
        let upgraded = known;
        if (
          candidate.source !== undefined &&
          sessionPrSourceAuthority(candidate.source) >
            sessionPrSourceAuthority(known.source)
        ) {
          upgraded = { ...upgraded, source: candidate.source };
        }
        // An explicit state (a fresh gh resolution on a manual re-bind)
        // repairs a stateless or stale snapshot in place — the same rule
        // upsertSessionPr applies — without moving the entry.
        // 明示的な state（手動の再紐付けでの新しい gh の解決結果）は、状態の無い/古いスナップショットを
        // その場で修復する — upsertSessionPr と同じルール — エントリは移動させない。
        if (
          candidate.state !== undefined &&
          upgraded.state !== candidate.state
        ) {
          upgraded = { ...upgraded, state: candidate.state };
        }
        // A re-offer stamps a role only where none exists: an explicit
        // metadata-route role outranks every later command-position
        // backfill of the same PR.
        // 再提示では、役割が無い場合にだけ役割を付与する: メタデータ用ルートで明示的に設定された
        // 役割は、同じ PR に対する後のコマンド位置バックフィルのどれよりも優先される。
        if (candidate.role !== undefined && upgraded.role === undefined) {
          upgraded = { ...upgraded, role: candidate.role };
        }
        if (upgraded !== known) {
          next[knownIndex] = upgraded;
          changed = true;
        }
        alreadyBound.push(candidate.number);
        continue;
      }
      // A new entry — or a re-bind of the number to ANOTHER PR — carries
      // the candidate's own source: the replaced entry's provenance
      // belongs to the PR it named, and must not cross onto this one any
      // more than its state does.
      // 新しいエントリ — またはその番号の「別の」PR への再紐付け — は候補自身の source を持つ:
      // 置き換えられるエントリの由来はそれが指していた PR のものであり、状態と同様に
      // この PR へ引き継いではならない。
      const entry: SessionPr = {
        number: candidate.number,
        url: candidate.url,
        createdAt: new Date().toISOString(),
        ...(candidate.state ? { state: candidate.state } : {}),
        ...(candidate.source ? { source: candidate.source } : {}),
        ...(candidate.role ? { role: candidate.role } : {}),
      };
      if (!isValidSessionPr(entry)) {
        unresolved.push(candidate.number);
        continue;
      }
      if (knownIndex >= 0) next.splice(knownIndex, 1);
      next.push(entry);
      appended.add(candidate.number);
    }
    if (appended.size === 0 && !changed) {
      return { prs: existing, added: [], alreadyBound, unresolved };
    }
    const prs = capSessionPrListByAuthority(next);
    const persistedNumbers = new Set(prs.map((entry) => entry.number));
    const added = [...appended].filter((number) =>
      persistedNumbers.has(number),
    );
    await writeSessionPrs(filePath, prs);
    return { prs, added, alreadyBound, unresolved };
  });
}

// 【補足】2 つの Issue 配列が（順序込みで）同じ内容か比較する。両方 undefined なら等しい。
function sameIssues(
  left: readonly SessionPrIssue[] | undefined,
  right: readonly SessionPrIssue[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.length === right.length &&
    left.every(
      (issue, index) =>
        issue.number === right[index]!.number &&
        issue.url === right[index]!.url &&
        issue.state === right[index]!.state,
    )
  );
}

/**
 * Rewrites bound PR snapshots (`state`, `issues`) in place — order and
 * createdAt are preserved, so a refresh sweep never reshuffles the badge's
 * "latest" entry. A fetched snapshot applies only when its url matches the
 * entry's: the map is keyed by number, but a binding may point at any
 * repository, and a same-numbered PR of a different repo is a different PR.
 * An omitted `state` or `issues` leaves that field alone (the two come from
 * different queries, and either may miss a PR). Returns the number of
 * entries rewritten; 0 when the sidecar is absent/invalid or nothing changed
 * (no write then). `assertCanCommit` runs inside the mutation queue right
 * before the irreversible write commit; a throw aborts the write.
 *
 * 日本語
 * 紐付け済み PR のスナップショット（`state`、`issues`）をその場で書き換える — 順序と createdAt は
 * 保持されるので、更新スイープがバッジの「最新」エントリを入れ替えることはない。取得した
 * スナップショットはエントリと URL が一致する場合だけ適用される: マップのキーは番号だが、紐付けは
 * 任意のリポジトリを指し得て、別リポジトリの同じ番号の PR は別の PR だから。`state` や `issues` を
 * 省略するとその項目は変更しない（両者は別々のクエリから得られ、どちらも PR を取りこぼすことがある）。
 * 書き換えたエントリ数を返す。サイドカーが無い/不正、または何も変わらなければ 0（その場合は書き込み
 * もしない）。`assertCanCommit` は変更キューの中で、取り消せない書き込みの確定直前に実行され、
 * 例外を投げると書き込みは中止される。
 * 【補足】呼び出し元: packages/cli/src/serve/server/session-pr-refresh.ts（デーモンの定期更新）。
 */
export function updateSessionPrStates(
  filePath: string,
  states: ReadonlyMap<
    number,
    { state?: SessionPrState; url: string; issues?: SessionPrIssue[] }
  >,
  options: { assertCanCommit?: () => void } = {},
): Promise<number> {
  return enqueuePrMutation(filePath, async () => {
    const existing = await readSessionPrs(filePath);
    if (!existing) return 0;
    let changed = 0;
    const next = existing.map((entry) => {
      const fetched = states.get(entry.number);
      if (
        fetched === undefined ||
        canonicalSessionPrUrl(fetched.url) !== canonicalSessionPrUrl(entry.url)
      ) {
        return entry;
      }
      const state = fetched.state ?? entry.state;
      const issues = fetched.issues ?? entry.issues;
      if (state === entry.state && sameIssues(issues, entry.issues)) {
        return entry;
      }
      changed += 1;
      return {
        ...entry,
        ...(state ? { state } : {}),
        ...(issues ? { issues } : {}),
      };
    });
    if (changed === 0) return 0;
    await writeSessionPrs(filePath, next, options);
    return changed;
  });
}

/**
 * Moves a sidecar across archive states under the cross-process lock
 * covering BOTH endpoints, and serialized on both in-process queues. The
 * live shell binder runs in the session child process and may hold a
 * pending mutation on either path; a move whose read/write/unlink
 * interleaved with it would clobber the write and drop the binding.
 *
 * Same policy as the transition's ledger move: the sidecar is the
 * append-only binding history, so when both halves of a split pair exist
 * (a crash between the transcript rename and the sidecar move, or an
 * orphaned write) they are merged by PR number instead of wedging the pair
 * forever — no transition would ever reunite them otherwise.
 *
 * 日本語
 * 両端点（移動元と移動先）をカバーするプロセス間ロックの下で、かつ両方のプロセス内キューで
 * 直列化して、アーカイブ状態をまたいでサイドカーを移動する。ライブなシェルの紐付け処理は
 * セッションの子プロセスで動いており、どちらのパスにも保留中の変更を持ち得る。読み込み/書き込み/
 * unlink がそれと交互に実行される移動は、その書き込みを上書きして紐付けを失わせてしまう。
 *
 * 状態遷移でのレジャー移動と同じ方針: サイドカーは追記専用の紐付け履歴なので、分断されたペアの
 * 両方の片割れが存在する場合（トランスクリプトの rename とサイドカー移動の間のクラッシュ、または
 * 取り残された書き込み）は、ペアを永久に詰まらせるのではなく PR 番号でマージする — そうしなければ
 * どの遷移も両者を再び一つにすることはない。
 * 【補足】呼び出し元: packages/core/src/services/sessionService.ts（アーカイブ/復元）。
 * assertCanMutate は呼び出し側の処理がまだ有効か確認するコールバックで、無効なら例外で中止する。
 */
export function moveSessionPrSidecar(
  sourcePath: string,
  destinationPath: string,
  assertCanMutate?: () => void,
): Promise<void> {
  // An absent source has nothing to move: skip both locks — archive/restore
  // runs a move for EVERY session, and most never bound a PR.
  // 移動元が無ければ移動するものは無い: 両方のロックを省略する — アーカイブ/復元は「すべての」
  // セッションについて移動を実行し、ほとんどのセッションは PR を紐付けていないため。
  if (!existsSync(sourcePath)) return Promise.resolve();
  // Lock order is path-sorted so an opposite-direction move of the same
  // pair can never deadlock the file locks. The queue entry serializes with
  // same-process mutations of the first endpoint and runs under its lock
  // (enqueuePrMutation wraps the mutation in it); the second endpoint's
  // lock is acquired inside, which is also where same-process mutations of
  // THAT path serialize — on the file lock itself. The source is
  // re-checked under the locks: only a still-present file moves.
  // ロックの取得順はパスでソートする。こうすれば同じペアの逆方向の移動がファイルロックで
  // デッドロックすることはない。キューのエントリは 1 つ目の端点に対する同一プロセス内の変更と
  // 直列化され、そのロックの下で実行される（enqueuePrMutation が変更をロックで包む）。2 つ目の
  // 端点のロックは内側で取得され、そのパスに対する同一プロセス内の変更もそこで — ファイルロック
  // 自体で — 直列化される。移動元はロック下で再確認する: まだ存在するファイルだけを移動する。
  // 【補足】移動先が無ければ単純に rename、あれば両方を mergeSessionPrLists() でマージして
  // 移動先に書き、移動元を削除する。
  const [first, second] =
    sourcePath <= destinationPath
      ? [sourcePath, destinationPath]
      : [destinationPath, sourcePath];
  return enqueuePrMutation(first, () =>
    withSidecarLock(second, async () => {
      if (!existsSync(sourcePath)) return;
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      if (!existsSync(destinationPath)) {
        assertCanMutate?.();
        await fs.rename(sourcePath, destinationPath);
        return;
      }
      const merged = mergeSessionPrLists(
        (await readSessionPrs(destinationPath)) ?? [],
        (await readSessionPrs(sourcePath)) ?? [],
      );
      if (merged.length > 0) {
        if (assertCanMutate) {
          await writeSessionPrs(destinationPath, merged, {
            assertCanCommit: assertCanMutate,
          });
        } else {
          await writeSessionPrs(destinationPath, merged);
        }
      }
      assertCanMutate?.();
      await fs.unlink(sourcePath);
    }),
  );
}

/**
 * Replace the sidecar with a precomputed list atomically with respect to
 * concurrent mutations: the planner runs inside the mutation queue against
 * the freshest list, so a plan-then-write cycle cannot clobber a binding
 * that lands between the caller's read and write. The planner returns the
 * replacement list, or null to leave the file untouched. Entries the
 * read-side shape check would reject are declined (dropped from the
 * write) the way the upserts decline them: the reader fails the WHOLE
 * list closed, so persisting one poisoned entry would erase every other
 * binding. Resolves with the persisted list, or null when nothing changed.
 *
 * 日本語
 * 事前に計算したリストでサイドカーを置き換える。並行する変更に対してアトミックに行う: プランナーは
 * 変更キューの中で最新のリストに対して実行されるので、「計画してから書く」サイクルが、呼び出し側の
 * 読み込みと書き込みの間に反映された紐付けを上書きすることはない。プランナーは置き換え後のリストを
 * 返すか、ファイルに触れない場合は null を返す。読み取り側の形チェックで拒否されるエントリは、
 * upsert 系と同様に受け付けない（書き込みから除外する）: 読み手はリスト「全体」を無効扱いにする
 * ので、汚染されたエントリを 1 件でも永続化すると他のすべての紐付けが消えてしまう。永続化した
 * リストで解決するか、何も変わらなければ null で解決する。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/session-pr-backfill.ts。
 */
export function replaceSessionPrs(
  filePath: string,
  plan: (existing: SessionPr[]) => SessionPr[] | null,
): Promise<SessionPr[] | null> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const planned = plan(existing);
    if (planned === null) return null;
    const next = planned.filter(isValidSessionPr);
    // A plan made only of declined entries is not a removal: leave the
    // persisted bindings alone (an explicit empty plan still clears).
    // 受け付けられないエントリだけでできたプランは削除ではない: 永続化された紐付けには触れない
    // （明示的な空のプランなら、従来どおりクリアする）。
    if (next.length === 0 && planned.length > 0) return null;
    await writeSessionPrs(filePath, next);
    return next;
  });
}
