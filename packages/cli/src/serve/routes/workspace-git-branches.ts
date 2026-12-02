/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import * as path from 'node:path';
import {
  fetchGitBranches,
  gitCheckout,
  GitCheckoutFailure,
  gitCreateBranch,
  gitPush,
  gitPull,
  GitPullFailure,
  gitCommit,
  isValidCheckoutRef,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { isValidRefName } from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import * as fs from 'node:fs';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';

// 【補足】このファイルの役割: `qwen serve` デーモンのブランチ操作系 Git ルートを登録する。
// - 一覧: `GET .../git/branches`
// - 変更系（すべて mutate({ strict: true }) で認可を厳格化）: `POST .../git/checkout`,
//   `.../git/branch`（ブランチ作成）, `.../git/push`, `.../git/pull`, `.../git/commit`
// それぞれプライマリ用 `/workspace/...`（registerWorkspaceGitBranchRoutes）と
// ワークスペース指定版 `/workspaces/:workspace/...`（registerWorkspaceQualifiedGitBranchRoutes）がある。
// git 実行本体は packages/core/src/utils/git-branches.ts（gitCheckout / gitPush など）。
// もう一つの大きな責務は「git のエラー出力をクライアントに安全に返す」こと:
//   - redactGitPaths: エラーメッセージ中の絶対パス（ワークスペース・.git・ホームの設定ファイル等）を
//     `<workspace>` / `<home>` / `<config>` / `<path>` に置き換えて情報漏えいを防ぐ
//   - sendGitError: git の出力を分類して適切な HTTP ステータスとエラーコードに変換する
// これらは ./workspace-git-remotes.ts と ./workspace-git-worktrees.ts からも import されて共用される。
// 呼び出し元: packages/cli/src/serve/server.ts。

// 【補足】クライアントに返す git エラーメッセージの最大長（UTF-16 単位）。
const GIT_ERROR_MESSAGE_MAX = 512;

// Redact the workspace path and the git root (which may be an ancestor of
// cwd when the workspace is a sub-directory or a symlink), then cap the
// length once, on every response — including the unclassified 500
// fall-through. Raw git output embeds absolute paths (e.g. a wedged
// `.git/index.lock`) that must never reach the client.
//
// 日本語
// ワークスペースのパスと Git ルート（ワークスペースがサブディレクトリやシンボリックリンクの場合、
// cwd の祖先になりうる）を伏せ字にし、その後すべての応答で 1 回だけ長さを制限する
// （分類できなかった 500 のフォールスルーも含む）。git の生出力には絶対パス
// （例: 固まった `.git/index.lock`）が埋め込まれており、それがクライアントに届いてはならない。
// 【補足】置換の順序（概要）:
//   1. cwd・Git ルート・管理 worktree（`.qwen/worktrees/`）の親・外部 gitdir を `<workspace>` に
//   2. ホームのグローバル設定（~/.gitconfig, XDG）とシステム設定（*/etc/gitconfig）を `<home>` に
//   3. ` in file ...` や `unable to access '...'` 形式の設定ファイルパスを `<config>` に
//   4. 引用符で囲まれた絶対パスを `'<path>'` に
//   5. 最後に残った絶対パス風のトークンをすべて `<path>` に（フェイルクローズの一掃）
function redactGitPaths(detail: string, cwd: string): string {
  const gitRoot = findGitRoot(cwd);
  const roots = new Set([cwd, ...(gitRoot ? [gitRoot] : [])]);
  const managedWorktreeSegment = `${path.sep}.qwen${path.sep}worktrees${path.sep}`;
  const managedWorktreeOffset = path
    .resolve(cwd)
    .indexOf(managedWorktreeSegment);
  if (managedWorktreeOffset > 0) {
    roots.add(path.resolve(cwd).slice(0, managedWorktreeOffset));
  }
  // For custom worktree.root the default-marker heuristic above misses the
  // owning repository root. The externals probe already finds the shared
  // .git dir (via commondir); its parent IS the owning repo root regardless
  // of which worktree.root created the checkout.
  // カスタムの worktree.root の場合、上の既定マーカーによる推定では所有元リポジトリのルートを
  // 見逃す。外部ディレクトリの探索（externals probe）は共有 .git ディレクトリを（commondir 経由で）
  // 既に見つけており、その親こそが、どの worktree.root がチェックアウトを作ったかに関係なく
  // 所有元リポジトリのルートである。
  const externals = gitExternalDirs(gitRoot ?? cwd);
  for (const dir of externals.dirs) {
    if (path.basename(dir) === '.git') {
      roots.add(path.dirname(dir));
    }
  }
  let message = detail;
  // The gitdir git echoes for config writes can live OUTSIDE the cwd's
  // tree: a linked worktree shares the MAIN repository's .git dir (`could
  // not lock config file /srv/main/.git/config`), a submodule's gitdir
  // lives under the superproject's .git/modules. Probe from the git root
  // (it holds the .git file; cwd may be a sub-directory).
  // git が config 書き込み時に出力する gitdir は cwd のツリーの「外」にありうる: リンクされた
  // worktree はメインリポジトリの .git ディレクトリを共有し（`could not lock config file
  // /srv/main/.git/config`）、サブモジュールの gitdir はスーパープロジェクトの .git/modules 配下にある。
  // 探索は Git ルートから行う（.git ファイルはそこにあり、cwd はサブディレクトリかもしれない）。
  for (const key of externals.truncatedKeys) {
    // A target longer than the read head: git echoes it whole, so the
    // head is redacted as a PREFIX up to the end of its whitespace-
    // delimited token — an exact split would leave the tail of the
    // absolute path on the wire. Per-token discipline, matching the
    // /etc/gitconfig arm below.
    // 先頭読み取り（read head）より長い対象: git はそれを丸ごと出力するので、読み取った先頭部分を
    // 「接頭辞」として扱い、空白区切りトークンの終わりまでを伏せ字にする — 完全一致で分割すると
    // 絶対パスの末尾がそのまま送出されてしまう。下の /etc/gitconfig の処理と同じ
    // トークン単位の規律に従う。
    message = replaceTruncatedKey(message, key);
  }
  for (const root of [...roots, ...externals.dirs].sort(
    (a, b) => b.length - a.length,
  )) {
    // 【補足】長いパスから順に置換する（短いパスを先に置換すると、それを含む長いパスの一部だけが
    // 置換され、残りがはみ出すため）。split/join は replaceAll と同等の全置換。
    message = message.split(root).join('<workspace>');
  }
  // Inherited-scope config files git echoes by absolute path when one is
  // malformed or unreadable (`fatal: bad config line N in file <path>`,
  // `fatal: unable to access '<path>'`) — a config read sits on every
  // route's path. GIT_CONFIG_GLOBAL/SYSTEM are stripped from the child
  // env (gitEnv), so git always reads the default locations.
  // 継承スコープの設定ファイルは、壊れている・読めない場合に git が絶対パスで出力する
  // （`fatal: bad config line N in file <path>`、`fatal: unable to access '<path>'`）—
  // config の読み取りはすべてのルートの経路上にある。GIT_CONFIG_GLOBAL/SYSTEM は子プロセスの環境
  // （gitEnv）から除去されているので、git は常に既定の場所を読む。
  const home = process.env['HOME'];
  if (home) {
    message = message.split(path.join(home, '.gitconfig')).join('<home>');
    // git concatenates verbatim (`%s/.gitconfig` % $HOME): a
    // trailing-slash HOME echoes a double-slash spelling path.join
    // normalizes away.
    // git は文字列をそのまま連結する（`%s/.gitconfig` % $HOME）: HOME が末尾スラッシュ付きだと
    // 二重スラッシュの綴りが出力されるが、path.join はそれを正規化して消してしまう。
    message = message.split(`${home}/.gitconfig`).join('<home>');
  }
  // git's xdg_config_home: a set-but-EMPTY $XDG_CONFIG_HOME falls back
  // to ~/.config (not a relative 'git/config'), and $XDG_CONFIG_HOME is
  // honored with no $HOME at all — mirror both, or the key either
  // over-redacts every `.git/config` mention or never fires.
  // The fallback is built verbatim from $HOME too (git does
  // `%s/.config/git/config` % $HOME): path.join would normalize a
  // trailing-slash HOME away from the double-slash echo.
  // git の xdg_config_home: $XDG_CONFIG_HOME が設定済みだが「空」の場合は（相対の 'git/config' ではなく）
  // ~/.config にフォールバックし、$XDG_CONFIG_HOME は $HOME が全く無くても尊重される — その両方を
  // 再現しないと、キーがすべての `.git/config` への言及を過剰に伏せ字にするか、まったく発火しない。
  // フォールバックも $HOME からそのまま組み立てる（git は `%s/.config/git/config` % $HOME）:
  // path.join では末尾スラッシュ付き HOME の二重スラッシュ出力が正規化で消えてしまう。
  const xdg =
    process.env['XDG_CONFIG_HOME'] || (home ? `${home}/.config` : undefined);
  if (xdg) {
    message = message.split(path.join(xdg, 'git', 'config')).join('<home>');
    // Same verbatim concatenation for the XDG spelling.
    // XDG 側の綴りにも同じく、そのままの連結を適用する。
    message = message.split(`${xdg}/git/config`).join('<home>');
  }
  // The system gitconfig path is a build-time setting (ETC_GITCONFIG):
  // Homebrew git reads /opt/homebrew/etc/gitconfig, a source build may
  // read /usr/local/etc/gitconfig — so redact any path ENDING in
  // /etc/gitconfig, not just the literal. Decide per whitespace-
  // delimited TOKEN, not with an unbounded \S* prefix: one long
  // whitespace-free run in the payload (a rejected push's sideband data
  // bypasses git's vreportf cap) would otherwise cost O(L^2) of
  // synchronous CPU on the daemon's single event loop, before the
  // 512-char slice ever applies.
  // システムの gitconfig のパスはビルド時の設定（ETC_GITCONFIG）: Homebrew の git は
  // /opt/homebrew/etc/gitconfig を、ソースビルドは /usr/local/etc/gitconfig を読むことがある —
  // そのため文字列そのものだけでなく /etc/gitconfig で「終わる」任意のパスを伏せ字にする。
  // 判定は空白区切りの「トークン」単位で行い、上限の無い \S* 接頭辞は使わない: ペイロード中に
  // 空白の無い長い連続（拒否された push のサイドバンドデータは git の vreportf の上限を迂回する）が
  // あると、512 文字の切り詰めが適用される前に、デーモンの単一イベントループ上で O(L^2) の
  // 同期 CPU を消費してしまうため（ReDoS 的な性能劣化の回避）。
  message = message
    .split(/(\s+)/)
    .map((token) => (/\/etc\/gitconfig\b/.test(token) ? '<home>' : token))
    .join('');
  // include.path pulls config files from ARBITRARY absolute locations
  // (a team-shared file under the user's home, say), and git's
  // config-error family echoes the target after ` in file ` — an OPEN
  // set of shapes (`bad config line N in file %s`, `bad numeric/boolean/
  // date config value … in file %s: out of range`, per-version drift),
  // so the arm keys on the shared phrase, not one enumerated shape.
  // The `(?!<)` keeps the already-labeled `<home>` arms intact.
  // The path is the message tail in these shapes, unquoted — a
  // space-bearing path must redact to end of line, not to the first
  // space (the fail-closed sweep below redacts only the first
  // whitespace-delimited token, so it cannot own this class).
  // include.path は「任意の」絶対パスから設定ファイルを取り込む（例: ユーザーのホーム配下にある
  // チーム共有ファイル）。git の config エラー群は ` in file ` の後に対象パスを出力する — その形は
  // 開いた集合（`bad config line N in file %s`、`bad numeric/boolean/date config value … in file %s:
  // out of range`、バージョンごとの揺れ）なので、列挙した 1 つの形ではなく共通のフレーズをキーにする。
  // `(?!<)`（否定先読み）は、既にラベル付けされた `<home>` の置換結果を壊さないためのもの。
  // これらの形ではパスはメッセージ末尾にあり引用符が無い — 空白を含むパスは最初の空白までではなく
  // 行末まで伏せ字にしなければならない（下のフェイルクローズの一掃は最初の空白区切りトークンしか
  // 伏せ字にしないので、この種類は担当できない）。
  message = message.replace(/( in file )(?!<)[^\n]+/g, '$1<config>');
  // `unable to access '<url>'` is also git's TRANSPORT error on every
  // fetch/pull/push network failure — only an absolute filesystem path
  // is a config target; a URL payload stays as-is. Absolute means a
  // leading slash, a Windows drive letter, or a UNC share.
  // `unable to access '<url>'` は、fetch/pull/push のネットワーク失敗時の git の「通信（transport）」
  // エラーでもある — 設定ファイルの対象になるのは絶対ファイルシステムパスだけで、URL のペイロードは
  // そのまま残す。「絶対」とは先頭スラッシュ、Windows のドライブレター、UNC 共有のいずれかを指す。
  message = message.replace(
    /(unable to access ')(?!<)((?:\/|[A-Za-z]:[\\/]|\\\\)[^']*)(')/g,
    '$1<config>$3',
  );
  // An apostrophe INSIDE the quoted target stops the payload early:
  // drop the fragment between the label and the closing quote, or the
  // tail of a host path reaches the client.
  // 引用符で囲まれた対象の「内部」にアポストロフィがあると、ペイロードが途中で止まってしまう:
  // ラベルと閉じ引用符の間の断片を落とさないと、ホストのパスの末尾がクライアントに届いてしまう。
  message = message.replace(/(<config>')[^'\n]*(')/g, '$1$2');
  // Git's quoted-path convention (`die(_("'%s' …"))`, e.g. `fatal:
  // '<path>' does not appear to be a git repository`) carries the
  // payload INSIDE quotes and it may contain whitespace — the sweep's
  // token boundary would keep everything past the first space. Redact
  // the quoted payload up to an inner apostrophe (git prints the path
  // RAW, so an apostrophe-bearing path stops the payload early); the
  // fragment arm below drops a path-like rest (one carrying a slash —
  // a slash-free tail carries no path structure and stays, preserving
  // quote-bearing diagnostics). A quoted URL is untouched (its
  // payload starts with a scheme, not a slash), and already-labeled
  // `<config>'…'` payloads are outside the boundary class.
  // git の引用符付きパスの慣習（`die(_("'%s' …"))`、例: `fatal: '<path>' does not appear to be a
  // git repository`）は引用符の「内側」にペイロードを持ち、空白を含みうる — 一掃処理のトークン境界
  // では最初の空白より後ろがすべて残ってしまう。そこで内側のアポストロフィまでの引用ペイロードを
  // 伏せ字にする（git はパスを生のまま出力するので、アポストロフィを含むパスではペイロードが早く
  // 終わる）。続く断片用の置換は、パスらしい残り（スラッシュを含むもの）を落とす — スラッシュの無い
  // 末尾はパス構造を持たないので残し、引用符を含む診断メッセージを保つ。引用符付きの URL には
  // 触れない（ペイロードがスラッシュではなくスキームで始まるため）。既にラベル付け済みの
  // `<config>'…'` ペイロードは境界の文字クラスの外にある。
  message = message.replace(
    /(^|[\s(<])'((?:\/|[A-Za-z]:[\\/]|\\\\)[^'\n]*)'/g,
    "$1'<path>'",
  );
  message = message.replace(/('<path>')[^'\n]*\/[^'\n]*(')/g, '$1$2');

  // Fail-closed sweep: the ` in file ` family above owns its tail, but
  // OTHER sentences can carry an absolute path (today's or tomorrow's
  // wording) — remove ANY surviving absolute-path token, whatever
  // sentence wrapped it. A transport URL survives: its slashes follow
  // `:` or a word character, never whitespace, a quote, a paren or the
  // start. The sweep's token boundary is the documented limit — a
  // space-bearing path belongs to a shape arm, never to this one.
  // It runs before the 512-char slice so the loose keyword branches
  // classify on the bounded, swept text.
  // フェイルクローズの一掃: 上の ` in file ` 系は自分の末尾を担当するが、「他の」文（現在の文言でも
  // 将来の文言でも）にも絶対パスが含まれうる — どんな文に包まれていても、生き残った絶対パスの
  // トークンをすべて除去する。通信用の URL は残る: その中のスラッシュは `:` か単語文字の後に続き、
  // 空白・引用符・括弧・先頭の後には来ないため。一掃のトークン境界が文書化された限界であり、
  // 空白を含むパスは個別の形の置換が担当すべきで、これの担当ではない。
  // これは 512 文字の切り詰めより前に実行されるので、緩いキーワード分岐は上限付きで一掃済みの
  // テキストに対して分類を行う。
  message = message.replace(
    /(^|[\s'"(<])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\s'"<>]*/g,
    '$1<path>',
  );
  return message;
}

// Same semantics as the old `new RegExp(escapeRegExp(key) + '\\S*', 'g')`
// replace — redact the key and the rest of its whitespace-delimited
// token, wherever the key occurs (a quoted echo glues it mid-token) —
// with the same per-token discipline the /etc/gitconfig arm below uses:
// indexOf locates the literal key and only matched tokens are scanned,
// so the arm never walks the payload per position the way a prefix
// regex would.
//
// 日本語
// 以前の `new RegExp(escapeRegExp(key) + '\\S*', 'g')` による置換と同じ意味 — キーが現れる場所
// （引用付きの出力ではトークンの途中にくっつく）がどこでも、キーとその空白区切りトークンの残りを
// 伏せ字にする — ただし下の /etc/gitconfig の処理と同じトークン単位の規律で行う: indexOf でキーの
// 文字列そのものを見つけ、一致したトークンだけを走査するので、接頭辞の正規表現のように
// ペイロードを位置ごとに走査することがない。
// 【補足】`!`（非 null アサーション）は「exec の結果は null でない」とコンパイラに伝える TS 構文。
// `/^\S*/` は空文字にもマッチするので常に非 null。
function replaceTruncatedKey(message: string, key: string): string {
  let out = '';
  let cursor = 0;
  for (
    let at = message.indexOf(key);
    at !== -1;
    at = message.indexOf(key, cursor)
  ) {
    const runLength = /^\S*/.exec(message.slice(at + key.length))![0].length;
    const end = at + key.length + runLength;
    out += message.slice(cursor, at) + '<workspace>';
    cursor = end;
  }
  return out + message.slice(cursor);
}

// The absolute dirs outside a `.git`-FILE repo's own tree whose paths git
// can echo: the gitdir the file points at (resolved — a submodule's
// conventionally relative `gitdir:` value included) and, for the
// worktrees layout, the shared common dir two levels up. Empty for a
// plain repository, where findGitRoot's substitution already covers the
// path.
//
// 日本語
// `.git` が「ファイル」であるリポジトリ（worktree やサブモジュール）で、自身のツリーの外にあり、
// git がそのパスを出力しうる絶対ディレクトリ群: .git ファイルが指す gitdir（解決済み — サブモジュールの
// 慣例的に相対な `gitdir:` 値も含む）と、worktrees レイアウトの場合は 2 階層上の共有 common ディレクトリ。
// 通常のリポジトリでは空になる（その場合は findGitRoot による置換で既にパスをカバーしている）。
// 【補足】戻り値: dirs は完全なパスとして置換する候補、truncatedKeys は読み取り上限で途中までしか
// 読めなかったパス（接頭辞として replaceTruncatedKey で置換する）。
function gitExternalDirs(repoRoot: string): {
  dirs: string[];
  truncatedKeys: string[];
} {
  const out = { dirs: [] as string[], truncatedKeys: [] as string[] };
  try {
    const dotgit = path.join(repoRoot, '.git');
    if (!fs.statSync(dotgit).isFile()) return out;
    // HEAD-BOUNDED reads: the .git file is workspace-controlled content
    // on the daemon's shared error path (a symlinked multi-GB target
    // would otherwise be slurped whole on every git route failure). A
    // valid gitdir target is a path (PATH_MAX 4096), so 8 KiB is
    // lossless.
    // 先頭のみに制限した読み取り: .git ファイルはワークスペース側が制御できる内容で、デーモンの
    // 共有エラーパス上にある（シンボリックリンク先が数 GB のファイルだと、Git ルートが失敗するたびに
    // 丸ごと読み込まれてしまう）。正しい gitdir の対象はパス（PATH_MAX 4096）なので、8 KiB で
    // 情報を失わない。
    const head = readHead(dotgit, 8192);
    if (head === null) return out;
    // git accepts only a same-line target (probed 2.50.1: a newline
    // after the prefix is rejected); the parser deliberately
    // over-accepts — redaction must never under-accept a form git
    // might parse, and over-redaction cannot leak.
    // git は同じ行にある対象しか受け付けない（2.50.1 で確認: 接頭辞の後の改行は拒否される）。
    // このパーサーは意図的に広めに受け付ける — 伏せ字処理は git が解釈しうる形を取りこぼしては
    // ならず、過剰な伏せ字は漏えいにならないため。
    const m = /^gitdir:\s*(\S[^\n]*?)(?:\r?\n|$)/m.exec(head.text);
    if (!m) return out;
    // git reads the target with C-string semantics — a NUL truncates it;
    // Node's fs layer rejects NUL outright, so the redaction key must be
    // the truncated form git will actually echo.
    // git は対象を C 文字列の意味論で読む — NUL で切れる。Node の fs 層は NUL を即座に拒否するので、
    // 伏せ字のキーは git が実際に出力する、切り詰められた形でなければならない。
    const target = m[1].split('\0')[0] ?? '';
    if (head.truncated && !m[0].endsWith('\n')) {
      // The gitdir line is cut at the head boundary: git echoes the
      // WHOLE target, so an exact partial key would leave the tail on
      // the wire (a multibyte cut could even end it in U+FFFD) — the
      // prefix-token arm handles it. Key on the NUL-truncated target:
      // git's C-string read never echoes past a NUL, so a key built
      // from the raw capture would never match.
      // gitdir の行が先頭読み取りの境界で切れている: git は対象を「丸ごと」出力するので、部分的な
      // キーで完全一致させると末尾が送出されてしまう（マルチバイト文字の途中で切れると末尾が
      // U+FFFD になることすらある）— 接頭辞トークン用の処理がこれを扱う。キーには NUL で切り詰めた
      // 対象を使う: git の C 文字列読み取りは NUL より先を決して出力しないので、生の取得値から
      // 作ったキーは一致しないため。
      const key = target.replace(/\uFFFD+$/, '');
      if (key) out.truncatedKeys.push(key);
      return out;
    }
    const gitdir = path.resolve(path.dirname(dotgit), target);
    const dirs: string[] = [];
    // git echoes the REALPATHED form of these paths (macOS /tmp ->
    // /private/tmp and any user-created symlink component), so redact
    // both the literal and the canonical spelling of every candidate.
    // git はこれらのパスの realpath 済みの形を出力する（macOS の /tmp -> /private/tmp や、ユーザーが
    // 作ったシンボリックリンク要素）。そのため各候補について文字どおりの綴りと正規化済みの綴りの
    // 両方を伏せ字にする。
    const push = (dir: string): void => {
      dirs.push(dir);
      try {
        dirs.push(fs.realpathSync(dir));
      } catch {
        // A dangling target leaves only the literal spelling to redact.
        // リンク先が存在しない（dangling）場合、伏せ字にできるのは文字どおりの綴りだけ。
      }
    };
    push(gitdir);
    let canonical = gitdir;
    try {
      canonical = fs.realpathSync(gitdir);
    } catch {
      // Dangling gitdir: only the literal can be redacted anyway.
      // gitdir が存在しない: いずれにせよ文字どおりの形しか伏せ字にできない。
    }
    // git's authoritative pointer to the shared config dir: the
    // `commondir` file inside the gitdir (relative to it). The
    // worktrees-layout heuristic is the fallback for gitdirs without one
    // (a relocated admin dir has no worktrees-named parent).
    // 共有設定ディレクトリを指す git の正式なポインタ: gitdir 内の `commondir` ファイル（gitdir からの
    // 相対パス）。worktrees レイアウトによる推定は、それを持たない gitdir 用のフォールバック
    // （移設された管理ディレクトリには worktrees という名前の親が無い）。
    const common = readHead(path.join(canonical, 'commondir'), 4096);
    if (common !== null) {
      // Same C-string semantics as the gitdir target: git truncates the
      // pointer at a NUL, so the redaction key must be the truncated
      // form git will actually echo.
      // gitdir の対象と同じ C 文字列の意味論: git はポインタを NUL で切り詰めるので、
      // 伏せ字のキーは git が実際に出力する切り詰め後の形でなければならない。
      const commonText = common.text.split('\0')[0] ?? '';
      if (common.truncated && !commonText.includes('\n')) {
        const key = commonText.trim().replace(/\uFFFD+$/, '');
        if (key) out.truncatedKeys.push(key);
      } else {
        const first = commonText.split('\n', 1)[0].trim();
        // git resolves the pointer against the gitdir it read; the echo
        // can carry either spelling (the literal the user configured, or
        // the canonical form git realpaths at setup).
        // git はポインタを読み取った gitdir を基準に解決する。出力にはどちらの綴りも現れうる
        // （ユーザーが設定した文字どおりの形か、セットアップ時に git が realpath した正規形）。
        if (first) {
          push(path.resolve(gitdir, first));
          if (canonical !== gitdir) push(path.resolve(canonical, first));
        }
      }
    }
    for (const base of new Set([gitdir, canonical])) {
      if (path.basename(path.dirname(base)) === 'worktrees') {
        push(path.dirname(path.dirname(base)));
      }
    }
    out.dirs = dirs;
    return out;
  } catch {
    return out;
  }
}

// The first `cap` bytes of a file as utf8 plus whether the file continues
// past them, or null when unreadable. The daemon is long-lived and these
// files are workspace-controlled, so the read must never be sized by the
// file itself.
//
// 日本語
// ファイルの先頭 `cap` バイトを utf8 として返し、その先にも続きがあるか（truncated）を添える。
// 読めない場合は null。デーモンは長時間動作し、これらのファイルはワークスペース側が制御できるので、
// 読み取り量をファイル自体のサイズで決めてはならない。
// 【補足】cap + 1 バイト読むことで「ちょうど cap バイト」と「cap より長い」を区別している。
function readHead(
  file: string,
  cap: number,
): { text: string; truncated: boolean } | null {
  let fd: number | null = null;
  try {
    // A FIFO at a workspace-controlled path would block openSync until a
    // writer appears — wedging the daemon event loop on the shared error
    // path. Non-regular files answer null, like any unreadable target.
    // ワークスペース側が制御するパスに FIFO（名前付きパイプ）があると、openSync は書き込み側が
    // 現れるまでブロックする — 共有エラーパス上でデーモンのイベントループが固まってしまう。
    // 通常ファイル以外は、読めない対象と同様に null を返す。
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(cap + 1);
    const bytes = fs.readSync(fd, buf, 0, cap + 1, 0);
    return {
      text: buf.toString('utf8', 0, Math.min(bytes, cap)),
      truncated: bytes > cap,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // The head read already settled; a close failure carries nothing.
        // 先頭読み取りは既に完了している。close の失敗は何の情報も持たない。
      }
    }
  }
}

/**
 * The client-visible bound, applied to every string this module hands out.
 *
 * It counts UTF-16 units, so it can land between the halves of an astral
 * character and leave a lone surrogate that JSON carries and a browser draws
 * as a replacement glyph. Drop the orphan.
 *
 * 日本語
 * クライアントに見せる長さの上限。このモジュールが外に出すすべての文字列に適用する。
 *
 * 長さは UTF-16 単位で数えるので、アストラル文字（サロゲートペアで表される絵文字など）の
 * 前半と後半の間で切れてしまい、孤立したサロゲートが残ることがある。JSON はそれをそのまま運び、
 * ブラウザは置換文字（�）として描画する。その孤立した片割れを取り除く。
 * 【補足】0xD800〜0xDBFF は上位（high）サロゲートの範囲。末尾がそれなら 1 文字削る。
 */
function boundForClient(full: string): string {
  const bounded = full.slice(0, GIT_ERROR_MESSAGE_MAX);
  const last = bounded.charCodeAt(bounded.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? bounded.slice(0, -1) : bounded;
}

/**
 * Workspace paths out, and bounded to what a client may be shown. For text
 * that reaches a browser but did not come from a git *failure* — a lock
 * reason, say, which anyone who can run git in the repository writes.
 *
 * 日本語
 * ワークスペースのパスを除去し、クライアントに見せてよい長さに制限する。git の「失敗」由来ではないが
 * ブラウザに届くテキスト用 — 例えばロック理由（worktree lock の reason）は、そのリポジトリで git を
 * 実行できる人なら誰でも書き込める。
 * 【補足】./workspace-git-worktrees.ts の worktree 一覧（locked / prunable の理由）などから呼ばれる。
 */
export function redactGitMessage(detail: string, cwd: string): string {
  return boundForClient(redactGitPaths(detail, cwd));
}

/**
 * git's own words for a failure, with workspace paths redacted.
 *
 * `full` is what classification reads and `message` is what a client may
 * see: slicing before matching would cut a long lock line's second line off
 * before its `could not …` prefix (a deeply nested workspace path pushes the
 * two-line lock chain past the cap) and misread a config-write failure as an
 * unclassified 500. Only the client-visible half is bounded.
 *
 * 日本語
 * 失敗についての git 自身の言葉を、ワークスペースのパスを伏せ字にして返す。
 *
 * `full` は分類（sendGitError の正規表現判定）が読む方、`message` はクライアントが見てよい方。
 * 照合の前に切り詰めると、長いロック行の 2 行目が `could not …` 接頭辞の前で切れてしまい
 * （深くネストしたワークスペースのパスがあると、2 行のロックの連鎖が上限を超える）、config 書き込み
 * 失敗を分類不能の 500 と誤読してしまう。上限を課すのはクライアントに見せる方だけ。
 */
export function gitErrorText(
  err: unknown,
  cwd: string,
): { full: string; message: string } {
  // Read stdout + stderr rather than err.message, which embeds the full
  // command line and would false-positive on flags like --set-upstream
  // present in every push invocation. Redacting first also avoids false
  // positives when the workspace path itself contains a keyword ("dirty").
  // err.message ではなく stdout + stderr を読む。err.message はコマンドライン全体を含むので、
  // すべての push 呼び出しに含まれる --set-upstream のようなフラグで誤検知してしまう。
  // 先に伏せ字にしておくと、ワークスペースのパス自体がキーワード（"dirty" など）を含む場合の
  // 誤検知も避けられる。
  let detail: string;
  if (err && typeof err === 'object' && ('stdout' in err || 'stderr' in err)) {
    const e = err as { stdout?: string; stderr?: string };
    // Empty parts are dropped so a genuine single-line message always sits
    // at line 1: the anchored shapes in `sendGitError` match line 1 (or the
    // documented two-line lock chain) ONLY, because a config-chosen value (a
    // URL or a fetch refspec) can carry a real newline and inject a
    // line-initial prefix of the attacker's choice deeper in the text.
    // 空の部分は捨てる。そうすると本物の 1 行メッセージは常に 1 行目に位置する: `sendGitError` の
    // 行頭固定のパターンは 1 行目（または文書化された 2 行のロック連鎖）に「のみ」一致する。設定で
    // 選べる値（URL や fetch refspec）は本物の改行を含みうるので、攻撃者が選んだ行頭接頭辞を
    // テキストのより深い位置に注入できてしまうからである。
    detail = [e.stdout, e.stderr]
      .filter((part) => typeof part === 'string' && part.length > 0)
      .join('\n');
  } else {
    detail = err instanceof Error ? err.message : String(err);
  }
  const full = redactGitPaths(detail, cwd);
  return { full, message: boundForClient(full) };
}

// 【補足】git 操作の失敗をクライアント向け HTTP 応答に変換する（このモジュール・remotes・worktrees で共用）。
// 判定順序:
//   1. 行頭固定の正規表現で、リモート設定系の既知の失敗（config 書き込み失敗・重複・存在しない等）を判定
//   2. core 側が投げる独自メッセージ（plain Error）を完全一致で判定
//   3. 上限付きの message に対する緩いキーワード判定（dirty / already exists / no upstream など）
//   4. どれにも当てはまらなければ sendBridgeError に伏せ字済みメッセージで委譲（500 系）
// ステータスの使い分け: 409 Conflict（リポジトリ状態と衝突）、404（対象なし）、400（入力・前提不足）。
export function sendGitError(
  res: Response,
  err: unknown,
  route: string,
  sendBridgeError: SendBridgeError,
  cwd: string,
): void {
  const { full: fullMessage, message } = gitErrorText(err, cwd);

  // git's remote config-write failures echo the name as `remote.<name>`
  // (no space) and the URL verbatim. Every remote-shape branch below is
  // anchored to git's own message START (line 1 of the composed detail),
  // because a config-chosen name or URL can carry any keyword — `a remote
  // b already exists`, `no such remote`, even `could not remove config
  // section` — and a config-chosen VALUE can carry a real newline, so any
  // deeper line is attacker-controllable. A lock surfaces as git's own
  // two-line chain (`could not lock config file …` followed by the write
  // failure); everything else git reports in these shapes is single-line.
  // git のリモート設定書き込み失敗は、名前を `remote.<name>`（空白なし）の形で、URL をそのまま出力する。
  // 以下のリモート系の分岐はすべて git 自身のメッセージの「先頭」（組み立てた detail の 1 行目）に
  // 固定している。設定で選べる名前や URL にはどんなキーワードでも含められる — `a remote b already
  // exists`、`no such remote`、さらには `could not remove config section` も — し、設定で選べる「値」は
  // 本物の改行を含みうるので、それより深い行はすべて攻撃者が制御できるからである。ロックは git 自身の
  // 2 行の連鎖（`could not lock config file …` の後に書き込み失敗が続く）として現れ、それ以外で
  // git がこれらの形で報告するものはすべて 1 行である。
  if (
    /^(?:error|fatal): could not (?:remove config section |set 'remote\.|unset 'branch\.)/i.test(
      fullMessage,
    ) ||
    /^(?:error|fatal): could not lock config file [^\n]*\n(?:error|fatal): could not (?:remove config section |set 'remote\.|unset 'branch\.)/i.test(
      fullMessage,
    )
  ) {
    res.status(409).json({ error: 'git_config_write_failed', message });
    return;
  }
  if (/^(?:error|fatal): remote .+ already exists\.?\s*$/i.test(fullMessage)) {
    res.status(409).json({ error: 'remote_already_exists', message });
    return;
  }
  if (/^(?:error|fatal): No such remote: /i.test(fullMessage)) {
    res.status(404).json({ error: 'no_such_remote', message });
    return;
  }
  // Our own removal-verification throw (a plain Error, no git prefix):
  // a remote NAMED after this text must not be claimed by it. The
  // pushInsteadOf pre-flight reuses this message pre-destruction (the
  // row is still listed, so the panel's stale-list re-read is a
  // harmless no-op there).
  // 自前の削除検証で投げる例外（git の接頭辞が無い plain Error）: このテキストと「同名の」リモートに
  // 誤って一致してはならない（だから完全一致）。pushInsteadOf の事前チェックも破壊的操作の前に
  // このメッセージを再利用する（その時点では行がまだ一覧に残っているので、パネルが古い一覧を
  // 読み直しても無害な何もしない操作になる）。
  if (/^remote still configured after removal$/i.test(fullMessage)) {
    res.status(409).json({ error: 'remote_still_configured', message });
    return;
  }
  // Our own remove pre-flight refusal (a plain Error, no git prefix):
  // the section lives in an include.path'd file git's rm cannot write,
  // and spawning rm would destroy the tracking refs and upstream keys
  // before failing — so nothing was mutated.
  // 自前の削除事前チェックによる拒否（git の接頭辞が無い plain Error）: セクションが include.path で
  // 取り込まれたファイル内にあり git の rm では書き込めない。rm を起動すると失敗する前に追跡 ref と
  // upstream キーを破壊してしまう — なので何も変更していない段階で拒否している。
  if (/^remote section lives in an included config file$/i.test(fullMessage)) {
    res.status(409).json({ error: 'remote_section_in_included_file', message });
    return;
  }
  // git dies parsing a configured fetch refspec before mutating anything:
  // the row stays, nothing was destroyed, and the cause is nameable.
  // git は設定済みの fetch refspec の解析で、何かを変更する前に異常終了する:
  // 行は残り、何も破壊されておらず、原因を名指しできる。
  if (/^(?:error|fatal): invalid refspec/i.test(fullMessage)) {
    res.status(409).json({ error: 'remote_config_unparsable', message });
    return;
  }
  // Our own add AND remove pre-flight refusal (a plain Error, no git
  // prefix): the name exists in an inherited scope — add refuses because
  // git's duplicate check cannot see it; remove refuses because git rm
  // would destroy the local half first while the survivor keeps the name
  // resolving.
  // 自前の追加・削除の事前チェックによる拒否（git の接頭辞が無い plain Error）: その名前は継承スコープ
  // （グローバル/システム設定など）に存在する — 追加は git の重複チェックがそれを見られないので拒否し、
  // 削除は git rm がローカル側を先に壊す一方で、残った側によって名前が解決され続けるので拒否する。
  if (/^remote already configured in an inherited scope$/i.test(fullMessage)) {
    res.status(409).json({ error: 'remote_shadows_inherited', message });
    return;
  }
  // The loose keyword branches match the BOUNDED slice, not the full
  // detail: an unbounded keyword scan reclassifies a long push/pull
  // output by any path or URL past the cap (a `dirty-cache.git` URL at
  // char 600 is not a dirty tree).
  // 緩いキーワード分岐は完全な detail ではなく、上限付きの切り詰め済みテキストに対して照合する:
  // 上限の無いキーワード走査だと、長い push/pull 出力が上限より後ろにある任意のパスや URL によって
  // 再分類されてしまう（600 文字目にある `dirty-cache.git` という URL は dirty な作業ツリーではない）。
  if (
    /not a git repository/i.test(message) ||
    /invalid reference/i.test(message)
  ) {
    res.status(404).json({ error: 'not_a_git_repository', message });
    return;
  }
  if (
    /dirty|uncommitted|would be overwritten|would lose untracked/i.test(message)
  ) {
    res.status(409).json({ error: 'dirty_working_tree', message });
    return;
  }
  if (/already exists/i.test(message)) {
    res.status(409).json({ error: 'branch_already_exists', message });
    return;
  }
  if (/nothing to commit/i.test(message)) {
    res.status(400).json({ error: 'nothing_to_commit', message });
    return;
  }
  if (/detached HEAD/i.test(message)) {
    res.status(409).json({ error: 'detached_head', message });
    return;
  }
  if (/no upstream|no tracking information/i.test(message)) {
    res.status(400).json({ error: 'no_upstream', message });
    return;
  }
  // Unclassified failure: keep the operator log line but forward a redacted
  // message so the raw git output never reaches the client.
  // 分類できない失敗: 運用者向けのログ行は残しつつ、伏せ字にしたメッセージを転送して、
  // git の生の出力が決してクライアントに届かないようにする。
  sendBridgeError(res, new Error(message), { route });
}

// 【補足】ブランチ一覧（ローカル・リモート・タグ・最近使ったもの・HEAD・detached か）を返す。
async function handleBranches(
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  assertGenerationOpen?: () => void,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    assertGenerationOpen?.();
    const result = await fetchGitBranches(cwd, env);
    assertGenerationOpen?.();
    res.status(200).json({
      v: 1,
      workspaceCwd: cwd,
      available: true,
      local: result.local,
      remote: result.remote,
      tags: result.tags,
      recent: result.recent,
      head: result.head,
      detached: result.detached,
    });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】チェックアウト処理。ボディ: ref（必須）、stash / force（任意の boolean、同時指定不可）。
// stash=true なら未コミット変更を退避してから切り替え（core の stashCheckout）、force=true なら
// `git checkout -f` 相当で変更を破棄して切り替える（forceCheckout）。
async function handleCheckout(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const ref = body['ref'];
  if (typeof ref !== 'string' || !ref.trim()) {
    res.status(400).json({ error: 'missing_ref', message: 'ref is required' });
    return;
  }
  if (!isValidCheckoutRef(ref)) {
    res
      .status(400)
      .json({ error: 'invalid_ref', message: 'Invalid checkout ref' });
    return;
  }
  if (body['stash'] !== undefined && typeof body['stash'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_stash', message: 'stash must be a boolean' });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const stash = body['stash'] === true;
  const force = body['force'] === true;
  if (stash && force) {
    res.status(400).json({
      error: 'invalid_stash_force',
      message: 'stash and force are mutually exclusive',
    });
    return;
  }
  try {
    const result = await gitCheckout(cwd, ref.trim(), { stash, force }, env);
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof GitCheckoutFailure) {
      // A typed refusal or a failure the core already recovered from: the
      // repository is in a known state and the code tells the client what
      // it can offer next. A kept stash entry rides along as data so the
      // client can render its whereabouts as a standing warning.
      // 型付きの拒否、または core が既に回復処理を済ませた失敗: リポジトリは既知の状態にあり、
      // エラーコードがクライアントに次に提示できる選択肢を伝える。保持された stash エントリは
      // データとして添えて返し、クライアントがその所在を常設の警告として表示できるようにする。
      res.status(409).json({
        error: err.code,
        message: redactGitMessage(err.message, cwd),
        ...(err.stashSha ? { stashSha: err.stashSha } : {}),
      });
      return;
    }
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】ブランチ作成。name は git の ref 名規則（isValidRefName）に従い、かつ `-` で始まらないこと
// （git にオプションとして解釈されるのを防ぐ）。startPoint（起点）は任意で、空白のみなら未指定扱い。
async function handleCreateBranch(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const name = body['name'];
  if (
    typeof name !== 'string' ||
    !isValidRefName(name) ||
    name.startsWith('-')
  ) {
    res
      .status(400)
      .json({ error: 'invalid_branch_name', message: 'Invalid branch name' });
    return;
  }
  const rawStartPoint = body['startPoint'];
  if (rawStartPoint !== undefined && typeof rawStartPoint !== 'string') {
    res.status(400).json({
      error: 'invalid_start_point',
      message: 'startPoint must be a string',
    });
    return;
  }
  const startPoint =
    typeof rawStartPoint === 'string'
      ? rawStartPoint.trim() || undefined
      : undefined;
  if (startPoint !== undefined && !isValidCheckoutRef(startPoint)) {
    res
      .status(400)
      .json({ error: 'invalid_start_point', message: 'Invalid start point' });
    return;
  }
  try {
    const result = await gitCreateBranch(cwd, name, startPoint, env);
    res.status(200).json(result);
  } catch (err) {
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】push。setUpstream（upstream を設定）と force は任意の boolean。型が違えば 400。
async function handlePush(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  if (
    body['setUpstream'] !== undefined &&
    typeof body['setUpstream'] !== 'boolean'
  ) {
    res.status(400).json({
      error: 'invalid_set_upstream',
      message: 'setUpstream must be a boolean',
    });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const setUpstream = body['setUpstream'] === true;
  const force = body['force'] === true;
  try {
    const result = await gitPush(cwd, { setUpstream, force }, env);
    res.status(200).json(result);
  } catch (err) {
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】pull。rebase / fetchOnly / stash / force の 4 つの boolean を検証する。
// stash と force は排他、fetchOnly（fetch のみ）は作業ツリーを触らないので stash/force と組み合わせ不可。
async function handlePull(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  if (body['rebase'] !== undefined && typeof body['rebase'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_rebase', message: 'rebase must be a boolean' });
    return;
  }
  if (
    body['fetchOnly'] !== undefined &&
    typeof body['fetchOnly'] !== 'boolean'
  ) {
    res.status(400).json({
      error: 'invalid_fetch_only',
      message: 'fetchOnly must be a boolean',
    });
    return;
  }
  if (body['stash'] !== undefined && typeof body['stash'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_stash', message: 'stash must be a boolean' });
    return;
  }
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_force', message: 'force must be a boolean' });
    return;
  }
  const rebase = body['rebase'] === true;
  const fetchOnly = body['fetchOnly'] === true;
  const stash = body['stash'] === true;
  const force = body['force'] === true;
  if (stash && force) {
    res.status(400).json({
      error: 'invalid_stash_force',
      message: 'stash and force are mutually exclusive',
    });
    return;
  }
  if (fetchOnly && (stash || force)) {
    res.status(400).json({
      error: 'invalid_fetch_only_combination',
      message: 'fetchOnly cannot be combined with stash or force',
    });
    return;
  }
  try {
    const result = await gitPull(cwd, { rebase, fetchOnly, stash, force }, env);
    // A successful stash pull can still carry git's notice about a failed
    // restore, which embeds absolute paths like any other git output.
    // stash 付きの pull が成功しても、復元の失敗についての git の通知が含まれることがあり、
    // それは他の git 出力と同様に絶対パスを含む。
    res
      .status(200)
      .json({ ...result, output: redactGitPaths(result.output, cwd) });
  } catch (err) {
    if (err instanceof GitPullFailure) {
      // A typed refusal or a failure the core already recovered from: the
      // repository is in a known state and the code tells the client what
      // it can offer next.
      // 型付きの拒否、または core が既に回復処理を済ませた失敗: リポジトリは既知の状態にあり、
      // エラーコードがクライアントに次に提示できる選択肢を伝える。
      res
        .status(409)
        .json({ error: err.code, message: redactGitMessage(err.message, cwd) });
      return;
    }
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】コミット。message は必須（前後空白除去後に空なら 400）。all=true なら core 側で
// `git add -A`（未追跡含む全変更をステージ）してからコミットする（失敗時はステージ状態を復元）。
async function handleCommit(
  req: Request,
  res: Response,
  cwd: string,
  sendBridgeError: SendBridgeError,
  route: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const body = safeBody(req);
  const message = body['message'];
  if (typeof message !== 'string' || !message.trim()) {
    res
      .status(400)
      .json({ error: 'missing_message', message: 'message is required' });
    return;
  }
  if (body['all'] !== undefined && typeof body['all'] !== 'boolean') {
    res
      .status(400)
      .json({ error: 'invalid_all', message: 'all must be a boolean' });
    return;
  }
  const all = body['all'] === true;
  try {
    const result = await gitCommit(cwd, message.trim(), { all }, env);
    res.status(200).json(result);
  } catch (err) {
    sendGitError(res, err, route, sendBridgeError, cwd);
  }
}

// 【補足】プライマリワークスペース用（legacy-primary）のブランチ系ルート登録。
// 変更系の各ルートは次の順でガードする:
//   1. mutate({ strict: true }) ミドルウェア（認可）
//   2. isWorkspaceTrusted が false なら 403
//   3. `captureGenerationAssertion?.()?.()` — 世代確認関数を捕捉して即座に呼ぶ（2 段のオプショナル呼び出し）。
//      ランタイムが閉じていれば例外 → エラー応答
//   4. handle* を `void` で起動（Promise は待たない。エラーは handle* 内で処理）
// 【補足】ワークスペース指定版と違い、プライマリ用は env（実効環境変数）を渡さないので、
// core 側の既定の環境で git が実行される。
export function registerWorkspaceGitBranchRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    sendBridgeError: SendBridgeError;
    isWorkspaceTrusted?: () => boolean;
    captureGenerationAssertion?: () => (() => void) | undefined;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  app.get('/workspace/git/branches', (_req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    void handleBranches(
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'GET /workspace/git/branches',
      deps.captureGenerationAssertion?.(),
    );
  });
  app.post(
    '/workspace/git/checkout',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/checkout',
        });
        return;
      }
      void handleCheckout(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/checkout',
      );
    },
  );
  app.post(
    '/workspace/git/branch',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/branch',
        });
        return;
      }
      void handleCreateBranch(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/branch',
      );
    },
  );
  app.post('/workspace/git/push', deps.mutate({ strict: true }), (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'POST /workspace/git/push' });
      return;
    }
    void handlePush(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'POST /workspace/git/push',
    );
  });
  app.post('/workspace/git/pull', deps.mutate({ strict: true }), (req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'POST /workspace/git/pull' });
      return;
    }
    void handlePull(
      req,
      res,
      deps.boundWorkspace,
      deps.sendBridgeError,
      'POST /workspace/git/pull',
    );
  });
  app.post(
    '/workspace/git/commit',
    deps.mutate({ strict: true }),
    (req, res) => {
      if (deps.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      try {
        deps.captureGenerationAssertion?.()?.();
      } catch (err) {
        deps.sendBridgeError(res, err, {
          route: 'POST /workspace/git/commit',
        });
        return;
      }
      void handleCommit(
        req,
        res,
        deps.boundWorkspace,
        deps.sendBridgeError,
        'POST /workspace/git/commit',
      );
    },
  );
}

// 【補足】`/workspaces/:workspace/...` 版（selected-runtime スコープ）のブランチ系ルート登録。
// 信頼済みランタイムを解決 → 世代確認 → `?cwd=` をセッション管理下の worktree として検証
// （resolveSessionManagedGitCwdForRoute、不正なら 400 応答済みで undefined）→ ランタイムの実効環境
// （runtime.env.effectiveEnv）を渡して handle* を実行する。
export function registerWorkspaceQualifiedGitBranchRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  app.get('/workspaces/:workspace/git/branches', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/branches';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (!cwd) return;
    void handleBranches(
      res,
      cwd,
      deps.sendBridgeError,
      route,
      () => runtime.generationGuard?.assertOpen(),
      runtime.env.effectiveEnv,
    );
  });
  app.post(
    '/workspaces/:workspace/git/checkout',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/checkout';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCheckout(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/branch',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/branch';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCreateBranch(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/push',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/push';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handlePush(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/pull',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/pull';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handlePull(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
  app.post(
    '/workspaces/:workspace/git/commit',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/commit';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (!cwd) return;
      void handleCommit(
        req,
        res,
        cwd,
        deps.sendBridgeError,
        route,
        runtime.env.effectiveEnv,
      );
    },
  );
}
