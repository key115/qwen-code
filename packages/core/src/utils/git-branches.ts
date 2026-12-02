/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { isValidGitSha, isValidRefName } from './gitDirect.js';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: git コマンド（子プロセス）を安全に実行するための共通ヘルパーと、
// ブランチ一覧・チェックアウト・ブランチ作成・push・pull・commit といったブランチ操作を提供する。
// - 環境変数の無害化: gitEnv() / gitRemoteEnv()（GIT_* 等を除去し、リポジトリ側設定による任意コード実行や
//   挙動の差し替えを防ぐ）。runGit() / runGitCapture() / streamGitRecords() はすべてこれを通す。
// - 高レベル操作: fetchGitBranches(), gitCheckout(), gitCreateBranch(), gitPush(), gitPull(), gitCommit()。
//   pull / checkout は「自動 stash して実行し、戻す」「変更を破棄して強制実行」の 2 つの解決策を持ち、
//   失敗時にはリポジトリを既知の状態に戻すことを重視している。
// 主な呼び出し元: packages/cli/src/serve/routes/workspace-git-branches.ts（デーモン／Web Shell の Git 操作 HTTP ルート）。
// runGit / gitEnv は packages/core/src/utils/git-remotes.ts, git-worktrees.ts, github-prs.ts, gitDiff.ts,
// packages/core/src/services/gitWorktreeService.ts などからも広く使われる。

const debugLogger = createDebugLogger('GIT_BRANCHES');

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する（async/await で使えるようにする）。
const execFileAsync = promisify(execFile);

// 【補足】git コマンド 1 回あたりのタイムアウト（30 秒）、「最近使ったブランチ」の最大件数、
// それを抽出するために読む reflog の最大件数。
const GIT_TIMEOUT_MS = 30_000;
const MAX_RECENT_BRANCHES = 20;
const MAX_REFLOG_ENTRIES = 200;

// 【補足】1 つのブランチ（ローカルまたはリモート追跡ブランチ）の情報。fetchGitBranches() が返し、
// Web Shell のブランチ一覧 UI に表示される。`?` 付きのプロパティは省略可能（undefined になり得る）。
// - upstream / ahead / behind: 追跡先（upstream）と、それに対して何コミット進んでいる／遅れているか
// - isHead: 現在チェックアウト中のブランチか
export interface GitBranchInfo {
  name: string;
  isHead: boolean;
  upstream?: string;
  /**
   * `true` when the configured upstream ref no longer exists (git's
   * `[gone]` tracking state, e.g. after the remote branch was deleted and
   * pruned). `upstream` still names the configured ref in that case.
   *
   * 日本語
   * 設定された upstream の ref がもう存在しない場合（git の `[gone]` 追跡状態。例: リモートブランチが
   * 削除され prune された後）に `true`。その場合も `upstream` には設定上の ref 名が入る。
   */
  upstreamGone?: boolean;
  ahead: number;
  behind: number;
  /**
   * Where `git push` would push, by git's own resolution
   * (`branch.<name>.pushRemote` / `remote.pushDefault` / the upstream via
   * `push.default`). Absent when git cannot resolve a push destination.
   * Differs from `upstream` in triangular (fork) workflows.
   *
   * 日本語
   * `git push` がどこへ push するかを、git 自身の解決規則（`branch.<name>.pushRemote` /
   * `remote.pushDefault` / `push.default` 経由の upstream）で求めたもの。git が push 先を解決できない場合は無い。
   * 三角ワークフロー（フォークから push し、本家から pull する構成）では `upstream` と異なる。
   */
  pushTarget?: string;
  /** Commits ahead of the push target; absent when `pushTarget` is. （push 先より進んでいるコミット数。`pushTarget` が無ければ無い） */
  pushAhead?: number;
  /** Commits behind the push target; absent when `pushTarget` is. （push 先より遅れているコミット数。`pushTarget` が無ければ無い） */
  pushBehind?: number;
  /**
   * Push destination resolves but its ref does not exist yet (`git push`
   * would create the remote branch). `pushAhead`/`pushBehind` are absent.
   *
   * 日本語
   * push 先は解決できるが、その ref がまだ存在しない（`git push` するとリモートブランチが新規作成される）。
   * この場合 `pushAhead`/`pushBehind` は無い。
   */
  pushGone?: boolean;
  /** Unix epoch seconds of the branch tip commit. （ブランチ先端コミットの Unix エポック秒） */
  commitDate: number;
  commitSubject: string;
}

// 【補足】タグ 1 件の情報（名前・日時・件名）。
export interface GitTagInfo {
  name: string;
  /** Unix epoch seconds of the tag (annotated) or tagged commit (lightweight). （注釈付きタグならタグ自体、軽量タグならタグ付けされたコミットの Unix エポック秒） */
  date: number;
  subject: string;
}

// 【補足】fetchGitBranches() の戻り値。recent は reflog から抽出した最近チェックアウトしたブランチ名、
// head は現在のブランチ名（detached HEAD の場合は短縮 SHA）、detached は HEAD がブランチを指していないか。
export interface GitBranchesResult {
  local: GitBranchInfo[];
  remote: GitBranchInfo[];
  tags: GitTagInfo[];
  recent: string[];
  head: string;
  detached: boolean;
}

// 【補足】git 実行時に親プロセスから引き継がずに削除する環境変数（GIT_* 以外のもの）。
// エディタ・ページャ（対話的プログラムの起動を防ぐ）、XDG_CONFIG_HOME（git のユーザー設定の参照先を変えさせない）、
// SSH_ASKPASS（認証プロンプト用プログラム。リモート操作時だけ gitRemoteEnv() で戻す）など。
const GIT_ENV_VARS_TO_CLEAR = [
  'GH_REPO',
  'SSH_ASKPASS',
  'XDG_CONFIG_HOME',
  'PREFIX',
  'EDITOR',
  'VISUAL',
  'PAGER',
];

const NORMALIZED_GIT_ENV_VARS_TO_CLEAR = new Set(
  GIT_ENV_VARS_TO_CLEAR.map((key) => key.toLowerCase()),
);
// The ambient transport credentials `gitRemoteEnv()` restores, and the ones
// the simple-git loader allowlists: v4's guard deletes every other ambient
// guarded key, so an operator's SSH identity would otherwise vanish for the
// clients that never set `.env()`.
//
// 日本語
// `gitRemoteEnv()` が戻す通信路（トランスポート）用の資格情報系の環境変数であり、simple-git ローダーが
// 許可リストに入れているもの。simple-git v4 のガードは、それ以外の保護対象キーを親環境からすべて削除するため、
// これが無いと `.env()` を設定しないクライアントでは運用者の SSH 認証情報が消えてしまう。
// 【補足】`as const` を付けると配列が読み取り専用のタプル（要素がリテラル型）になる。Java の不変リスト定数に近い。
// 利用側: packages/core/src/utils/load-simple-git.ts。
export const REMOTE_GIT_TRANSPORT_KEYS = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
] as const;
const NORMALIZED_REMOTE_GIT_TRANSPORT_KEYS = new Set(
  REMOTE_GIT_TRANSPORT_KEYS.map((key) => key.toLowerCase()),
);
// The operator-set variables gitEnv() restores after the scrub. Exported so
// the simple-git loader's allowlist derives from the same list instead of
// hand-copying it: a key added here must reach the v4 environment guard too,
// or every `.env(gitEnv())` spawn throws for operators who export it.
//
// 日本語
// gitEnv() が除去（scrub）の後に戻す、運用者が設定する変数。simple-git ローダーの許可リストを手でコピーせず
// 同じリストから導出できるようエクスポートしている: ここに追加したキーは v4 の環境ガードにも届かなければならず、
// そうしないとそのキーをエクスポートしている運用者の環境では `.env(gitEnv())` による起動がすべて例外になる。
// 【補足】コミットの作者／コミッター情報と TLS の CA 証明書の場所。これらは GIT_ で始まるが、意図的な設定として残す。
export const GIT_METADATA_RESTORE_KEYS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
] as const;
const GIT_METADATA_KEYS = new Set(
  GIT_METADATA_RESTORE_KEYS.map((key) => key.toLowerCase()),
);

// Transport names git ships helpers for: `ext` is deny-by-default but
// re-enableable from config files, `fd` is allowed by default and needs no
// installed binary. The open `git-remote-<name>` space is closed at the
// write gate (EXECUTING_HELPER_URL in git-remotes.ts), not here — an
// operator-listed helper name is a deliberate allow and is preserved.
//
// 日本語
// git がヘルパーを同梱しているトランスポート名: `ext` は既定で拒否だが設定ファイルから再度有効化でき、
// `fd` は既定で許可され、インストール済みバイナリも不要である。任意の `git-remote-<name>` という開いた名前空間は
// ここではなく書き込みゲート（git-remotes.ts の EXECUTING_HELPER_URL）で塞いでいる——運用者が列挙した
// ヘルパー名は意図的な許可なので維持する。
// 【補足】`ext::<コマンド>` 形式のリモート URL は任意コマンドを実行できるため、危険なプロトコルとして扱う。
const HELPER_PROTOCOLS = new Set(['ext', 'fd']);

// 【補足】git 子プロセス用の環境変数を作る（既定は process.env から）。処理:
// 1. GIT_ で始まる変数（大文字小文字無視）と GIT_ENV_VARS_TO_CLEAR を削除する（GIT_ALLOW_PROTOCOL だけは後段のため残す）。
//    GIT_DIR / GIT_CONFIG_* などで別リポジトリ・別設定に差し替えられるのを防ぐ。
// 2. GIT_METADATA_RESTORE_KEYS（作者情報・CA 証明書）だけは元の値を戻す。
// 3. GIT_ALLOW_PROTOCOL があれば、ext / fd を取り除いた形で残す（下記英語コメント参照）。
// 4. LC_ALL / LANG を C にして、git の出力メッセージを英語・固定書式にする（出力をパースするため）。
// 元のオブジェクトは変更せず、スプレッド構文 `{ ...source }` で作ったコピーを返す。
export function gitEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = { ...source };
  for (const key of Object.keys(env)) {
    const normalizedKey = key.toLowerCase();
    if (
      // Survives the scrub so the normalization below can see it.
      // 下の正規化処理が参照できるよう、除去の対象外にする。
      normalizedKey !== 'git_allow_protocol' &&
      (NORMALIZED_GIT_ENV_VARS_TO_CLEAR.has(normalizedKey) ||
        normalizedKey.startsWith('git_'))
    ) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (GIT_METADATA_KEYS.has(key.toLowerCase())) env[key] = value;
  }
  // GIT_ALLOW_PROTOCOL is git's only protocol control that OVERRIDES
  // config-file policy, so deleting it outright would hand a
  // workspace-controlled `protocol.<name>.allow` the final say: a repo the
  // user did not author can pair `url = ext::…` with
  // `protocol.ext.allow = always`, and an operator's restrictive inherited
  // list is the deny that stops it. Keep an inherited list but strip the
  // helper-executing entries; a list that filters to empty stays set
  // (deny-all) rather than becoming undefined (config decides).
  //
  // 日本語
  // GIT_ALLOW_PROTOCOL は、設定ファイルのポリシーを「上書きする」git 唯一のプロトコル制御である。そのため
  // これを丸ごと削除すると、ワークスペース側が制御できる `protocol.<name>.allow` に最終決定権を渡してしまう:
  // ユーザーが作成していないリポジトリが `url = ext::…` と `protocol.ext.allow = always` を組み合わせ得るが、
  // 運用者が引き継がせた制限的なリストこそがそれを止める拒否設定である。引き継いだリストは残しつつ、
  // ヘルパーを実行するエントリだけを取り除く。フィルタの結果が空になったリストも（undefined＝設定任せ にせず）
  // 空のまま設定し続ける（＝すべて拒否）。
  const inheritedAllow = env['GIT_ALLOW_PROTOCOL'];
  if (inheritedAllow !== undefined) {
    env['GIT_ALLOW_PROTOCOL'] = inheritedAllow
      .split(':')
      .filter((p) => !HELPER_PROTOCOLS.has(p.trim().toLowerCase()))
      .join(':');
  }
  env['LC_ALL'] = 'C';
  env['LANG'] = 'C';
  return env;
}

// 【補足】リモートと通信する操作（push / pull / fetch など）用の環境変数。gitEnv() の結果に、
// SSH コマンドや askpass などの認証用変数（REMOTE_GIT_TRANSPORT_KEYS）だけを親環境から戻す。
// ローカル操作では認証系を渡さないことで、不要なプログラム起動の経路を減らしている。
export function gitRemoteEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = gitEnv(source);
  for (const [key, value] of Object.entries(source)) {
    if (NORMALIZED_REMOTE_GIT_TRANSPORT_KEYS.has(key.toLowerCase()))
      env[key] = value;
  }
  return env;
}

/**
 * Run git and hand each NUL-separated record to `onRecord` as it arrives.
 *
 * For output whose size follows the repository rather than the question —
 * the index is the one that matters here. `execFile` buffers the whole of it
 * and fails past `maxBuffer`, which on a safety check reads as "nothing
 * found"; this holds only the record being read, and stops the moment
 * `onRecord` says it has seen enough.
 *
 * Records are bytes. git writes a path as the bytes it is, and `-z` output
 * does not quote it, so decoding the stream before splitting it replaces a
 * byte that is not UTF-8 and hands the reader a path that names some other
 * file. A reader decodes what it needs, and can tell when that failed.
 *
 * Settles exactly once: `true` when the reader stopped early, `false` when
 * git finished without it, a rejection when git failed, timed out, or the
 * reader threw — including on the last record, which has no separator after
 * it and so is only seen once git has closed.
 *
 * 日本語
 * git を実行し、NUL 区切りのレコードを届いた順に 1 件ずつ `onRecord` に渡す。
 *
 * 出力サイズが「問い」ではなく「リポジトリの大きさ」に比例するもの向け——ここで問題になるのはインデックスである。
 * `execFile` は出力全体をバッファし、`maxBuffer` を超えると失敗するが、安全チェックではその失敗が
 * 「何も見つからなかった」と読まれてしまう。この関数は読み取り中のレコードだけを保持し、`onRecord` が
 * 「もう十分」と言った瞬間に停止する。
 *
 * レコードはバイト列である。git はパスをそのままのバイトで書き出し、`-z` 出力ではクォートもしないため、
 * 分割前にストリームをデコードすると UTF-8 でないバイトが置換文字に変わり、別のファイルを指すパスを
 * 読み手に渡してしまう。読み手は必要な部分を自分でデコードし、その失敗を検知できる。
 *
 * 結果は必ずちょうど 1 回だけ確定する: 読み手が途中で止めたら `true`、読み手が止めずに git が終了したら `false`、
 * git が失敗した・タイムアウトした・読み手が例外を投げた場合は reject——最後のレコードは後ろに区切り文字が無いため
 * git が閉じた後にしか見えないが、そこで投げた場合も含む。
 * 【補足】onRecord が true を返すと「十分」とみなして子プロセスを SIGKILL で止める。settle() 関数と settled フラグで
 * resolve/reject の多重呼び出しを防ぐ（Promise は最初の確定以外を無視するが、タイマー解除や kill を一度だけ行うため）。
 */
export function streamGitRecords(
  cwd: string,
  args: string[],
  onRecord: (record: Buffer) => boolean,
  env?: Readonly<Record<string, string | undefined>>,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: gitEnv(env),
      windowsHide: true,
    });
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      outcome();
    };
    // The subcommand, for messages: the arguments begin with `-c` pairs.
    // エラーメッセージ用のサブコマンド名: 引数は `-c` の組から始まるため、その値ではない最初の非オプション引数を探す。
    const subcommand =
      args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c') ??
      'git';
    const timer = setTimeout(
      () => settle(() => reject(new Error(`git ${subcommand} timed out`))),
      options.timeoutMs ?? GIT_TIMEOUT_MS,
    );
    // Whether the reader has seen enough — or, when it threw, the throw.
    // 読み手が十分に見たかどうか——あるいは読み手が例外を投げた場合はその例外——を処理する。
    // 【補足】戻り値 true は「確定済みなのでこれ以上配送しない」の意味。
    const deliver = (record: Buffer): boolean => {
      try {
        if (!onRecord(record)) return false;
        settle(() => resolve(true));
      } catch (err) {
        settle(() => reject(err));
      }
      return true;
    };
    // 【補足】stdout の 'data' イベントはチャンク単位（レコード境界とは無関係）で届くため、未完のレコードを
    // pending に溜め、NUL（0x00）を見つけるたびに 1 レコードとして切り出す。subarray はコピーせずに部分ビューを作る。
    let pending: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = pending.indexOf(0);
      while (at !== -1) {
        const record = pending.subarray(0, at);
        pending = pending.subarray(at + 1);
        if (deliver(record)) return;
        at = pending.indexOf(0);
      }
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // Bounded: a failure's first words are what a caller reports.
      // 上限付き: 呼び出し側が報告するのは失敗メッセージの冒頭部分だけである。
      if (stderr.length < 8192) stderr += chunk;
    });
    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        settle(() =>
          reject(
            new Error(
              stderr.trim() ||
                `git ${subcommand} exited with ${code ?? signal}`,
            ),
          ),
        );
        return;
      }
      // A final record with no separator after it still counts.
      // 後ろに区切り文字の無い最後のレコードも 1 件として数える。
      if (pending.length > 0 && deliver(pending)) return;
      settle(() => resolve(false));
    });
  });
}

/**
 * Both streams, for the handful of subcommands that report on stderr.
 *
 * `git worktree prune -v` is one: everything it says it would remove goes to
 * stderr, so a caller reading only stdout is told nothing at all.
 *
 * 日本語
 * 両方のストリーム（stdout と stderr）を返す。stderr に結果を報告する一部のサブコマンド向け。
 *
 * `git worktree prune -v` がその一例である: 削除予定として報告する内容はすべて stderr に出るので、
 * stdout だけを読む呼び出し側には何も伝わらない。
 * 【補足】args の先頭要素（サブコマンド）が push / pull / fetch のときだけ gitRemoteEnv()（認証用変数あり）を使い、それ以外は gitEnv()。
 * タイムアウトは 30 秒固定、maxBuffer の既定は 10MB。git が非 0 で終了すると execFile の Promise は reject される
 * （エラーオブジェクトに stdout / stderr / code が付く）。
 */
export function runGitCapture(
  cwd: string,
  args: string[],
  env?: Readonly<Record<string, string | undefined>>,
  maxBuffer: number = 10 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: ['push', 'pull', 'fetch'].includes(args[0] ?? '')
      ? gitRemoteEnv(env)
      : gitEnv(env),
  }).then(({ stdout, stderr }) => ({ stdout, stderr }));
}

// 【補足】runGitCapture() の stdout だけを返す簡易版。このファイル内外で最もよく使われる git 実行関数。
export function runGit(
  cwd: string,
  args: string[],
  env?: Readonly<Record<string, string | undefined>>,
  maxBuffer?: number,
): Promise<string> {
  return runGitCapture(cwd, args, env, maxBuffer).then(({ stdout }) => stdout);
}

// 【補足】for-each-ref の --format で `%00` と指定したフィールド区切り（NUL 文字）。
const SEPARATOR = '\x00';

/**
 * List all local branches, remote branches, tags, and recent branches for
 * the repository at `cwd`. Uses `git for-each-ref` for structured output and
 * `git reflog` for recency.
 *
 * 日本語
 * `cwd` のリポジトリについて、ローカルブランチ・リモートブランチ・タグ・最近使ったブランチをすべて列挙する。
 * 構造化出力には `git for-each-ref` を、最近使った順の判定には `git reflog` を使う。
 * 【補足】最初の `rev-parse --git-dir` だけは失敗をそのまま投げ、それ以降の 5 つのクエリは Promise.all で並列実行する。
 * 個々のクエリの失敗は `.catch(() => '')` で空文字に落とし、その部分を空として扱う（部分的な失敗で全体を失敗させない）。
 * 呼び出し元: packages/cli/src/serve/routes/workspace-git-branches.ts のブランチ一覧ルート。
 */
export async function fetchGitBranches(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitBranchesResult> {
  // Defining probe: fail fast with a clear error when `cwd` is not inside a
  // git repository, instead of letting every individual query swallow its
  // error and returning an empty-but-"available" result.
  // 判定のための調査: `cwd` が git リポジトリ内でない場合は、各クエリがエラーを握りつぶして
  // 「空だが利用可能」な結果を返すのではなく、明確なエラーで即座に失敗させる。
  await runGit(cwd, ['rev-parse', '--git-dir'], env);

  const [localRaw, remoteRaw, tagsRaw, headRaw, reflogRaw] = await Promise.all([
    runGit(
      cwd,
      [
        'for-each-ref',
        '--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(subject)%00%(symref)%00%(push:short)%00%(push:track,nobracket)',
        'refs/heads/',
      ],
      env,
    ).catch(() => ''),
    runGit(
      cwd,
      [
        'for-each-ref',
        '--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(subject)%00%(symref)%00%(push:short)%00%(push:track,nobracket)',
        'refs/remotes/',
      ],
      env,
    ).catch(() => ''),
    runGit(
      cwd,
      [
        'for-each-ref',
        '--format=%(refname:short)%00%(creatordate:unix)%00%(subject)',
        '--sort=-creatordate',
        'refs/tags/',
      ],
      env,
    ).catch(() => ''),
    runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env).catch(() => ''),
    runGit(
      cwd,
      ['reflog', 'show', '--format=%gs', `-${MAX_REFLOG_ENTRIES}`],
      env,
    ).catch(() => ''),
  ]);

  const local = parseBranchLines(localRaw);
  const remote = parseBranchLines(remoteRaw);
  const tags = parseTagLines(tagsRaw);
  const recent = parseRecentBranches(reflogRaw, headRaw.trim());

  const headTrimmed = headRaw.trim();
  const detached = !headTrimmed;

  return {
    local,
    remote,
    tags,
    recent,
    head: headTrimmed || (await getDetachedHead(cwd, env)),
    detached,
  };
}

// 【補足】for-each-ref の出力（1 行 1 ブランチ、フィールドは NUL 区切り）を GitBranchInfo[] に変換する。
// フィールド順: [0]短縮名 [1]HEAD なら '*' [2]upstream [3]upstream の追跡状態（"ahead 1, behind 2" / "gone"）
// [4]コミット日時 [5]件名 [6]symref の参照先 [7]push 先 [8]push 先の追跡状態。
// 【補足】件名（subject）は 1 行で出力される前提で '\n' 分割している（%(subject) は件名部分のみを返すため【推測】）。
function parseBranchLines(raw: string): GitBranchInfo[] {
  if (!raw.trim()) return [];
  return (
    raw
      .trim()
      .split('\n')
      .filter(Boolean)
      // Filter symbolic refs (e.g. origin/HEAD → origin/main) by their symref
      // target rather than by a /HEAD name suffix, which would also remove
      // legitimate user branches like feature/HEAD.
      // シンボリック ref（例: origin/HEAD → origin/main）は、名前の末尾が /HEAD かどうかではなく
      // symref の参照先の有無で除外する。名前で判定すると feature/HEAD のような正当なユーザーブランチまで消えてしまう。
      .filter((line) => {
        const parts = line.split(SEPARATOR);
        return !(parts[6] ?? '');
      })
      .map((line) => {
        const parts = line.split(SEPARATOR);
        const name = parts[0] ?? '';
        const isHead = parts[1] === '*';
        const upstream = parts[2] || undefined;
        const track = parts[3] ?? '';
        const commitDate = parseInt(parts[4] ?? '0', 10) || 0;
        const commitSubject = parts[5] ?? '';

        let ahead = 0;
        let behind = 0;
        const aheadMatch = /ahead (\d+)/.exec(track);
        const behindMatch = /behind (\d+)/.exec(track);
        if (aheadMatch) ahead = parseInt(aheadMatch[1], 10);
        if (behindMatch) behind = parseInt(behindMatch[1], 10);
        // `%(upstream:track,nobracket)` prints `gone` when the upstream is
        // configured but its ref is missing; ahead/behind are meaningless then.
        // `%(upstream:track,nobracket)` は upstream が設定済みなのに ref が存在しない場合 `gone` を出力する。
        // そのとき ahead/behind には意味が無い。
        const upstreamGone = upstream !== undefined && /\bgone\b/.test(track);

        // Push-side counterpart: `%(push)` is git's own answer to "where
        // would `git push` go", honoring pushRemote/pushDefault — the same
        // resolution a plain `git push` uses, so no precedence is re-derived
        // here. Empty when unresolvable (e.g. `push.default` cannot pick).
        // push 側の対応物: `%(push)` は「`git push` がどこへ行くか」に対する git 自身の答えで、
        // pushRemote/pushDefault を考慮する——素の `git push` と同じ解決規則なので、ここで優先順位を再実装しない。
        // 解決できない場合（例: `push.default` が決められない）は空になる。
        const pushTarget = parts[7] || undefined;
        const pushTrack = parts[8] ?? '';
        const pushGone = pushTarget !== undefined && /\bgone\b/.test(pushTrack);
        let pushAhead: number | undefined;
        let pushBehind: number | undefined;
        if (pushTarget !== undefined && !pushGone) {
          const pa = /ahead (\d+)/.exec(pushTrack);
          const pb = /behind (\d+)/.exec(pushTrack);
          pushAhead = pa ? parseInt(pa[1], 10) : 0;
          pushBehind = pb ? parseInt(pb[1], 10) : 0;
        }

        // 【補足】`...(cond ? { key } : {})` は条件付きでプロパティを含める書き方。偽のときはプロパティ自体が存在しない
        // （undefined 値のプロパティを作らない）ため、JSON 化したときにキーが出力されない。
        return {
          name,
          isHead,
          upstream,
          ...(upstreamGone ? { upstreamGone } : {}),
          ahead,
          behind,
          ...(pushTarget !== undefined ? { pushTarget } : {}),
          ...(pushAhead !== undefined ? { pushAhead } : {}),
          ...(pushBehind !== undefined ? { pushBehind } : {}),
          ...(pushGone ? { pushGone } : {}),
          commitDate,
          commitSubject,
        };
      })
  );
}

// 【補足】タグ用の for-each-ref 出力（名前・作成日時・件名の NUL 区切り）を GitTagInfo[] に変換する。
// 並び順は git 側の --sort=-creatordate（新しい順）のまま。
function parseTagLines(raw: string): GitTagInfo[] {
  if (!raw.trim()) return [];
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(SEPARATOR);
      return {
        name: parts[0] ?? '',
        date: parseInt(parts[1] ?? '0', 10) || 0,
        subject: parts[2] ?? '',
      };
    });
}

// 【補足】reflog のメッセージから「最近チェックアウトした移動先ブランチ」を新しい順・重複なしで抽出する。
// 現在のブランチと、SHA（detached HEAD での移動）らしき文字列は除外し、最大 MAX_RECENT_BRANCHES 件まで。
function parseRecentBranches(reflogRaw: string, currentHead: string): string[] {
  if (!reflogRaw.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const line of reflogRaw.trim().split('\n')) {
    // reflog messages for checkouts look like:
    //   "checkout: moving from X to Y"
    // チェックアウトの reflog メッセージは次のような形式:
    //   "checkout: moving from X to Y"
    if (!line.startsWith('checkout: moving from ')) continue;
    const idx = line.indexOf(' to ');
    if (idx === -1) continue;
    const branch = line.slice(idx + 4);
    if (
      branch &&
      !seen.has(branch) &&
      branch !== currentHead &&
      !/^[0-9a-f]{7,40}$/.test(branch)
    ) {
      seen.add(branch);
      result.push(branch);
      if (result.length >= MAX_RECENT_BRANCHES) break;
    }
  }
  return result;
}

// 【補足】detached HEAD のとき、表示用に HEAD の短縮 SHA を返す。取得できなければ空文字。
async function getDetachedHead(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  try {
    const sha = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env);
    return sha.trim();
  } catch {
    return '';
  }
}

/**
 * Whether `value` is safe to pass to git as a checkout target or branch start
 * point: a plausible ref name (branch, tag, or short/full SHA) that cannot be
 * mistaken for a git option (`-f`, `--patch`, `--output=…`) or a pathspec (`.`)
 * that `git checkout` would act on destructively.
 *
 * 日本語
 * `value` を、チェックアウト対象やブランチの起点として git に渡しても安全かどうか。
 * つまり、もっともらしい ref 名（ブランチ、タグ、短縮/完全 SHA）であって、git のオプション
 * （`-f`, `--patch`, `--output=…`）や、`git checkout` が破壊的に作用する pathspec（`.`）と取り違えられないもの。
 * 【補足】HTTP 経由で受け取った値をコマンド引数に渡す前の入力検証（引数インジェクション対策）。
 * isValidRefName / isValidGitSha は packages/core/src/utils/gitDirect.ts で定義されている。
 */
export function isValidCheckoutRef(value: string): boolean {
  const ref = value.trim();
  if (!ref || ref.startsWith('-')) return false;
  // 'HEAD' is a valid checkout target/start point even though
  // isValidRefName rejects it as a branch name.
  // 'HEAD' はブランチ名としては isValidRefName に拒否されるが、チェックアウト対象・起点としては有効である。
  if (ref === 'HEAD') return true;
  return isValidRefName(ref) || isValidGitSha(ref);
}

// 【補足】チェックアウト（およびブランチ作成）の結果。branch は切り替え後のブランチ名（detached なら短縮 SHA）。
export interface GitCheckoutResult {
  branch: string;
  detached: boolean;
  /**
   * SHA of the auto-stash entry kept by a successful `stash` checkout.
   * The entry holds the user's pre-switch changes; it is never restored
   * automatically, because switching branches is deliberate. A failure
   * whose entry survives with a known SHA (a failed restore, or a
   * parked-operation refusal after the push) carries the same field on
   * GitCheckoutFailure, not on this result.
   *
   * 日本語
   * `stash` 付きチェックアウトが成功したときに保持される自動 stash エントリの SHA。
   * エントリには切り替え前のユーザーの変更が入っている。ブランチの切り替えは意図的な操作なので、自動では決して復元しない。
   * 既知の SHA でエントリが残った失敗（復元の失敗、または push 後の「中断中の操作」による拒否）の場合は、
   * この結果ではなく GitCheckoutFailure の同名フィールドで運ばれる。
   */
  stashSha?: string;
}

export interface GitCheckoutOptions {
  /**
   * Stash local changes (including untracked files) before checking out.
   * The entry is kept after a successful switch and reported by SHA; a
   * failed checkout restores it when HEAD did not move, and keeps it
   * (reporting the completed switch) when a post-checkout hook refused
   * after the move. A parked-operation refusal after the push succeeded
   * also keeps the entry and reports its SHA. Mutually exclusive with
   * `force`.
   *
   * 日本語
   * チェックアウトの前にローカルの変更（未追跡ファイルを含む）を stash する。
   * 切り替えが成功したらエントリは保持され、SHA で報告される。チェックアウトが失敗した場合、HEAD が動いていなければ
   * 復元し、移動後に post-checkout フックが拒否した場合は保持する（そして切り替え自体は完了したと報告する）。
   * push 成功後に「中断中の操作」による拒否が起きた場合もエントリを保持し、その SHA を報告する。`force` とは同時指定不可。
   */
  stash?: boolean;
  /**
   * Discard all local changes (tracked modifications and untracked files)
   * and check out. Destructive, so git validates the ref and discards in
   * one atomic step: a switch git refuses discards nothing. Ignored files
   * are kept under the TARGET branch's ignore rules — a file ignored only
   * on the source branch is untracked residue on the target and is
   * removed. Mutually exclusive with `stash`.
   *
   * 日本語
   * ローカルの変更（追跡ファイルの変更と未追跡ファイル）をすべて破棄してチェックアウトする。
   * 破壊的なので、git が ref の検証と破棄を 1 つのアトミックな手順で行う: git が拒否した切り替えでは何も破棄されない。
   * 無視（ignore）されたファイルは「切り替え先」ブランチの ignore ルールに従って保持される——切り替え元でだけ
   * 無視されていたファイルは、切り替え先では未追跡の残留物となり削除される。`stash` とは同時指定不可。
   */
  force?: boolean;
}

// 【補足】チェックアウト失敗の分類コード（文字列リテラルのユニオン型。クライアントが分岐に使う安定した値）。
// - operation_in_progress: merge / rebase 等の途中状態のため拒否
// - force_unsupported: ワークスペースがリポジトリのサブディレクトリなので強制（破棄）できない
// - checkout_failed: その他のチェックアウト失敗
export type GitCheckoutFailureCode =
  | 'operation_in_progress'
  | 'force_unsupported'
  | 'checkout_failed';

/**
 * A stash or force checkout that was refused, or failed after the
 * repository was put back into a known state. `code` is stable for
 * clients; `message` carries git's own detail and, when the auto-stash
 * could not be restored, the entry that still holds the user's changes.
 * `stashSha` names that kept entry as data, so clients can render its
 * whereabouts as a standing warning rather than a dismissible error.
 *
 * 日本語
 * 拒否された、またはリポジトリを既知の状態に戻した後で失敗した stash / force チェックアウト。
 * `code` はクライアント向けの安定した値で、`message` には git 自身の詳細と、自動 stash を復元できなかった場合には
 * ユーザーの変更を保持しているエントリの情報が入る。`stashSha` はその保持されたエントリをデータとして示すので、
 * クライアントはその所在を、閉じられるエラーではなく常設の警告として表示できる。
 * 【補足】Error を継承した独自例外クラス。呼び出し側（workspace-git-branches.ts）は instanceof で判別し、
 * code に応じた HTTP 応答を返す。
 */
export class GitCheckoutFailure extends Error {
  readonly code: GitCheckoutFailureCode;
  readonly stashSha?: string;

  constructor(
    code: GitCheckoutFailureCode,
    message: string,
    stashSha?: string,
  ) {
    super(message);
    this.name = 'GitCheckoutFailure';
    this.code = code;
    this.stashSha = stashSha;
  }
}

/**
 * Checkout a branch, tag, or revision. Returns the resulting HEAD state.
 * Throws on dirty tree or invalid ref. With `stash` or `force`, resolves
 * a dirty working tree the way a user would in a terminal — stash around
 * the switch, or discard and switch — mirroring the pull resolutions.
 *
 * 日本語
 * ブランチ・タグ・リビジョンをチェックアウトし、結果の HEAD 状態を返す。
 * 作業ツリーが汚れている（未コミットの変更がある）場合や ref が無効な場合は例外を投げる。`stash` または `force` を
 * 指定すると、ユーザーがターミナルで行うのと同じ方法で汚れた作業ツリーを解決する——切り替えの前後で stash するか、
 * 破棄してから切り替える——これは pull の解決方法と対になっている。
 * 【補足】分岐: force → forceCheckout()、stash → stashCheckout()、どちらも無し → runCheckout()。
 */
export async function gitCheckout(
  cwd: string,
  ref: string,
  opts?: GitCheckoutOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  if (!isValidCheckoutRef(ref)) {
    throw new Error(`invalid checkout ref: ${ref}`);
  }
  if (opts?.stash && opts?.force) {
    throw new Error('stash and force are mutually exclusive');
  }
  if (opts?.force) return forceCheckout(cwd, ref, env);
  if (opts?.stash) return stashCheckout(cwd, ref, env);
  return runCheckout(cwd, ref, env);
}

// 【補足】実際の `git checkout` を行う中核関数（force=true なら -f 付き）。
// ref がリモート追跡ブランチ（例: origin/feature）なら、対応するローカルブランチへ切り替える／作成する特別処理を行う。
async function runCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
  force = false,
): Promise<GitCheckoutResult> {
  // `-f` lets git itself validate the ref and discard tracked changes in
  // one atomic step: a checkout it refuses (unresolvable ref, a branch
  // occupied by another worktree, a skip-worktree conflict) leaves the
  // tree untouched, and untracked files in the way are overwritten.
  //
  // 日本語
  // `-f` を付けると、ref の検証と追跡ファイルの変更の破棄を git 自身が 1 つのアトミックな手順で行う:
  // git が拒否したチェックアウト（解決できない ref、別のワークツリーが使用中のブランチ、skip-worktree の衝突）
  // では作業ツリーは変更されず、邪魔になる未追跡ファイルは上書きされる。
  const forceFlag = force ? ['-f'] : [];
  // A remote-tracking ref (remote/branch) needs more than a bare
  // `git checkout <branch>`: with two remotes carrying the same branch name
  // the bare name is ambiguous ("matched multiple remote tracking branches"),
  // and checking out the remote ref directly detaches HEAD. When no local
  // branch of that name exists yet, create one tracking the exact remote ref
  // so a fork layout (origin + upstream) lands on the clicked commit.
  //
  // 日本語
  // リモート追跡 ref（remote/branch）は素の `git checkout <branch>` だけでは足りない: 2 つのリモートが同名の
  // ブランチを持つと素の名前は曖昧になり（"matched multiple remote tracking branches"）、リモート ref を直接
  // チェックアウトすると HEAD が detached になる。その名前のローカルブランチがまだ無い場合は、正確なリモート ref を
  // 追跡するローカルブランチを作成し、フォーク構成（origin + upstream）でもクリックしたコミットに着地するようにする。
  // 【補足】`show-ref --verify --quiet` は ref が存在すれば終了コード 0。then/catch で真偽値に変換している。
  const isRemoteTracking = await runGit(
    cwd,
    ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`],
    env,
  )
    .then(() => true)
    .catch(() => false);
  if (isRemoteTracking) {
    const localName = ref.slice(ref.indexOf('/') + 1);
    if (!isValidCheckoutRef(localName)) {
      throw new Error(
        `invalid local branch name derived from remote ref: ${localName}`,
      );
    }
    const hasLocal = await runGit(
      cwd,
      ['show-ref', '--verify', '--quiet', `refs/heads/${localName}`],
      env,
    )
      .then(() => true)
      .catch(() => false);
    if (hasLocal) {
      await runGit(cwd, ['checkout', ...forceFlag, localName, '--'], env);
    } else if (force) {
      // Bind the tracking branch BEFORE discarding: `checkout -f --track`
      // rewrites the index and worktree to the target tree first and only
      // then fails a tracking bind git cannot set up (a stale
      // remote-tracking ref whose remote was removed or whose fetch
      // refspec was narrowed), leaving a half-switched tree on the old
      // branch. `branch --track` fails harmlessly before any checkout;
      // the forced checkout of the new local branch then validates and
      // discards atomically like every other forced switch. A bind that
      // succeeds but whose checkout then refuses leaves the new branch
      // pointing at the clicked commit — non-destructive, and the retry
      // target.
      //
      // 日本語
      // 破棄する「前に」追跡ブランチを紐付ける: `checkout -f --track` は、まずインデックスと作業ツリーを
      // 切り替え先のツリーに書き換え、その後で git が設定できない追跡の紐付け（リモートが削除された、
      // あるいは fetch の refspec が狭められた古いリモート追跡 ref）に失敗するため、古いブランチのまま
      // 半分だけ切り替わったツリーが残ってしまう。`branch --track` ならチェックアウト前に無害に失敗する。
      // その後の新しいローカルブランチへの強制チェックアウトは、他の強制切り替えと同様に検証と破棄をアトミックに行う。
      // 紐付けは成功したがチェックアウトが拒否された場合は、新しいブランチがクリックしたコミットを指したまま残る——
      // これは非破壊的であり、再試行の対象になる。
      await runGit(cwd, ['branch', '--track', localName, ref], env);
      await runGit(cwd, ['checkout', '-f', localName, '--'], env);
    } else {
      // `--track` forces commit-ish interpretation of the verified
      // remote-tracking ref, so no pathspec terminator is needed.
      // `--track` は検証済みのリモート追跡 ref をコミット指定として解釈させるので、pathspec 終端（`--`）は不要。
      await runGit(cwd, ['checkout', '--track', ref], env);
    }
    const head = (
      await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env)
    ).trim();
    return { branch: head, detached: false };
  }
  // `--` terminates options/pathspecs so a validated ref can never be
  // reinterpreted as a path (e.g. `.` wiping the working tree).
  // `--` でオプション/pathspec を終端し、検証済みの ref が決してパスとして再解釈されないようにする
  // （例: `.` と解釈されて作業ツリーが消されること）。
  await runGit(cwd, ['checkout', ...forceFlag, ref, '--'], env);
  const headRaw = await runGit(
    cwd,
    ['symbolic-ref', '--short', 'HEAD'],
    env,
  ).catch(() => '');
  const trimmed = headRaw.trim();
  if (trimmed) {
    return { branch: trimmed, detached: false };
  }
  const sha = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env);
  return { branch: sha.trim(), detached: true };
}

/**
 * Create a new branch and check it out. Throws if the branch already exists
 * or the working tree is dirty.
 *
 * 日本語
 * 新しいブランチを作成してチェックアウトする。ブランチが既に存在する場合や作業ツリーが汚れている場合は例外を投げる。
 * 【補足】【注意: 実装との差異】`git checkout -b` は未コミット変更を新ブランチに持ち越せるため、
 * 汚れた作業ツリーでも通常は失敗しない（この関数自体にも汚れのチェックは無い）。
 * post-checkout フックが失敗した場合は、元のブランチ（または元のコミット）へ戻し、作りかけのブランチを削除する
 * ロールバックを行う（ただしフックが新ブランチ上にコミットを作っていたら、それを失わないようブランチは残す）。
 */
export async function gitCreateBranch(
  cwd: string,
  name: string,
  startPoint?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  if (!isValidRefName(name) || name.startsWith('-')) {
    throw new Error(`invalid branch name: ${name}`);
  }
  const args = ['checkout', '-b', name];
  if (startPoint) {
    if (!isValidCheckoutRef(startPoint)) {
      throw new Error(`invalid start point: ${startPoint}`);
    }
    args.push(startPoint);
  }
  args.push('--');
  // `git checkout -b` creates the ref and switches HEAD before running the
  // post-checkout hook. If that hook fails the call throws even though the
  // workspace is already on the new branch; capture the previous HEAD so we
  // can roll the half-created branch back instead of leaving it in place.
  //
  // 日本語
  // `git checkout -b` は ref を作成して HEAD を切り替えた「後で」post-checkout フックを実行する。そのフックが
  // 失敗すると、ワークスペースはすでに新しいブランチ上にあるのに呼び出しは例外を投げる。そこで直前の HEAD を
  // 記録しておき、作りかけのブランチを放置せずにロールバックできるようにする。
  // 【補足】originalRef はブランチ名（detached なら空）、その場合は originalCommit に完全 SHA を記録する。
  const originalRef = (
    await runGit(
      cwd,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      env,
    ).catch(() => '')
  ).trim();
  const originalCommit = originalRef
    ? ''
    : (await runGit(cwd, ['rev-parse', 'HEAD'], env).catch(() => '')).trim();
  // The commit the new branch starts from: the resolved startPoint when given,
  // otherwise the current HEAD. Used on rollback to detect commits a failing
  // post-checkout hook may have created on the new branch.
  // 新しいブランチの起点となるコミット: startPoint が指定されていればそれを解決したもの、無ければ現在の HEAD。
  // ロールバック時に、失敗した post-checkout フックが新ブランチ上に作ったかもしれないコミットを検出するために使う。
  // 【補足】`^{commit}` はタグ等をコミットまで剥がして解決する git のリビジョン構文。
  const startCommit = (
    await runGit(
      cwd,
      ['rev-parse', '--verify', `${startPoint || 'HEAD'}^{commit}`],
      env,
    ).catch(() => '')
  ).trim();
  try {
    await runGit(cwd, args, env);
  } catch (err) {
    const nowOn = (
      await runGit(
        cwd,
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        env,
      ).catch(() => '')
    ).trim();
    if (nowOn === name) {
      if (originalRef) {
        await runGit(cwd, ['checkout', originalRef, '--'], env).catch(() => {});
      } else if (originalCommit) {
        await runGit(
          cwd,
          ['checkout', '--detach', originalCommit, '--'],
          env,
        ).catch(() => {});
      }
      // A failing post-checkout hook may have created commits on the new
      // branch (the ref points at them). Deleting the branch would discard
      // those commits, so keep the branch when its HEAD has moved past the
      // start commit instead of force-deleting it.
      // 失敗した post-checkout フックが新しいブランチ上にコミットを作っているかもしれない（ref がそれを指している）。
      // ブランチを削除するとそのコミットが失われるので、ブランチの先端が起点コミットから進んでいる場合は
      // 強制削除せずに残す。
      const newHead = (
        await runGit(cwd, ['rev-parse', `refs/heads/${name}`], env).catch(
          () => '',
        )
      ).trim();
      if (newHead && newHead !== startCommit) {
        debugLogger.warn(
          `gitCreateBranch: keeping branch "${name}" because it contains commits created after checkout (likely by a failing post-checkout hook)`,
        );
      } else {
        await runGit(cwd, ['branch', '-D', name], env).catch(() => {});
      }
    }
    throw err;
  }
  return { branch: name, detached: false };
}

// 【補足】push の結果。失敗時は例外になるため、実際には success は常に true で返る。
export interface GitPushResult {
  success: boolean;
  output: string;
}

/**
 * Push the current branch. When `setUpstream` is requested and the branch
 * already has an upstream, a plain `git push` is used so the configured
 * remote is preserved. Only when no upstream exists does it fall back to
 * `--set-upstream <remote> <branch>`, resolving the push remote with Git's
 * precedence (branch.<name>.pushRemote, remote.pushDefault,
 * branch.<name>.remote, sole remote, then origin).
 *
 * 日本語
 * 現在のブランチを push する。`setUpstream` が要求され、ブランチに既に upstream がある場合は、設定済みのリモートを
 * 保つために素の `git push` を使う。upstream が無い場合に限り `--set-upstream <remote> <branch>` にフォールバックし、
 * push 先リモートを Git の優先順位（branch.<name>.pushRemote、remote.pushDefault、branch.<name>.remote、
 * 唯一のリモート、最後に origin）で解決する。
 * 【補足】force 指定時は `--force` ではなく `--force-with-lease` を使い、リモートが想定外に更新されていたら
 * 上書きしない安全な強制 push にしている。runGit に渡す args の先頭が 'push' なので gitRemoteEnv()（認証用変数あり）で実行される。
 */
export async function gitPush(
  cwd: string,
  opts?: { setUpstream?: boolean; force?: boolean },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPushResult> {
  const args = ['push'];
  if (opts?.force) args.push('--force-with-lease');
  if (opts?.setUpstream) {
    let branch: string;
    try {
      branch = (
        await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], env)
      ).trim();
    } catch {
      throw new Error(
        'cannot push with --set-upstream in detached HEAD state; check out a branch first',
      );
    }
    // If the branch already tracks an upstream, push without rewriting it.
    // ブランチが既に upstream を追跡しているなら、それを書き換えずに push する。
    const hasUpstream = await runGit(
      cwd,
      ['rev-parse', '--abbrev-ref', `${branch}@{u}`],
      env,
    ).catch(() => '');
    if (hasUpstream.trim()) {
      const output = await runGit(cwd, args, env);
      return { success: true, output: output.trim() };
    }
    // No upstream — resolve the push remote using Git's precedence:
    // branch.<name>.pushRemote, then remote.pushDefault, then the branch's
    // pull remote, then the sole configured remote, then `origin`. Pushing
    // with the pull remote when a push remote is configured would publish to
    // the wrong repository (e.g. the shared upstream instead of a fork).
    //
    // 日本語
    // upstream が無い——Git の優先順位で push 先リモートを解決する: branch.<name>.pushRemote、次に remote.pushDefault、
    // 次にブランチの pull 元リモート、次に唯一設定されたリモート、最後に `origin`。push 用リモートが設定されているのに
    // pull 元リモートへ push すると、誤ったリポジトリ（例: フォークではなく共有の本家）に公開してしまう。
    let remote = (
      await runGit(cwd, ['config', `branch.${branch}.pushRemote`], env).catch(
        () => '',
      )
    ).trim();
    if (!remote) {
      remote = (
        await runGit(cwd, ['config', 'remote.pushDefault'], env).catch(() => '')
      ).trim();
    }
    if (!remote) {
      remote = (
        await runGit(cwd, ['config', `branch.${branch}.remote`], env).catch(
          () => '',
        )
      ).trim();
    }
    if (!remote) {
      const remotes = (
        await runGit(cwd, ['remote'], env).catch(() => '')
      ).trim();
      const remoteList = remotes ? remotes.split('\n') : [];
      remote = remoteList.length === 1 ? (remoteList[0] ?? 'origin') : 'origin';
    }
    args.push('--set-upstream', remote, branch);
  }
  const output = await runGit(cwd, args, env);
  return { success: true, output: output.trim() };
}

// 【補足】pull の結果。output は git の出力（と stash 復元に関する通知）。
export interface GitPullResult {
  success: boolean;
  output: string;
  /**
   * Present and true when the pull succeeded but restoring the auto-stashed
   * changes failed (a conflict, or an incoming file at an untracked path).
   * Git keeps the stash entry, so nothing is lost; `output` carries git's
   * notice and the entry's SHA.
   *
   * 日本語
   * pull は成功したが、自動 stash した変更の復元に失敗した（衝突、または未追跡パスに取り込まれたファイルがある）
   * 場合に存在し true になる。git は stash エントリを保持するので何も失われない。`output` には git の通知と
   * エントリの SHA が入る。
   */
  stashRestoreConflict?: boolean;
  /**
   * Present and true when the pull and restore succeeded but a stash entry
   * was kept on the stack (a failed drop, or a displaced entry that needs
   * recovering); `output` carries the notice and `stashSha` the entry.
   *
   * 日本語
   * pull と復元は成功したが、stash エントリがスタックに残された（drop の失敗、または復旧が必要な押し出された
   * エントリ）場合に存在し true になる。`output` に通知、`stashSha` にそのエントリが入る。
   */
  stashKept?: boolean;
  /**
   * SHA of the kept auto-stash entry when `stashRestoreConflict` or
   * `stashKept` is set.
   *
   * 日本語
   * `stashRestoreConflict` または `stashKept` が設定されているときの、保持された自動 stash エントリの SHA。
   */
  stashSha?: string;
}

// 【補足】pull のオプション。rebase: `git pull --rebase` にする。fetchOnly: fetch だけ行い作業ツリーは更新しない
// （gitPull() 参照）。
export interface GitPullOptions {
  rebase?: boolean;
  fetchOnly?: boolean;
  /**
   * Stash local changes (including untracked files) before pulling and
   * restore them afterwards, so a dirty working tree does not block the
   * update. Mutually exclusive with `force`.
   *
   * 日本語
   * pull の前にローカルの変更（未追跡ファイルを含む）を stash し、後で復元する。これにより汚れた作業ツリーが
   * 更新の妨げにならない。`force` とは同時指定不可。
   */
  stash?: boolean;
  /**
   * Discard all local changes (tracked modifications and untracked files;
   * ignored files are kept) before pulling. Destructive, so the update is
   * validated first: it is refused unless it is a fast-forward, and nothing
   * is discarded for an update that could not be applied. Mutually
   * exclusive with `stash`.
   *
   * 日本語
   * pull の前にローカルの変更（追跡ファイルの変更と未追跡ファイル。無視ファイルは保持）をすべて破棄する。
   * 破壊的なので、先に更新を検証する: fast-forward でなければ拒否し、適用できなかった更新のために何かを
   * 破棄することはない。`stash` とは同時指定不可。
   */
  force?: boolean;
}

// 【補足】pull 失敗の分類コード。diverged はローカルとリモートが分岐していて fast-forward できない（force 時）ことを表す。
export type GitPullFailureCode =
  | 'operation_in_progress'
  | 'force_unsupported'
  | 'diverged'
  | 'pull_failed';

/**
 * A stash or force pull that was refused, or failed after the repository
 * was put back into a known state. `code` is stable for clients; `message`
 * carries git's own detail and, when the auto-stash could not be restored,
 * the entry that still holds the user's changes.
 *
 * 日本語
 * 拒否された、またはリポジトリを既知の状態に戻した後で失敗した stash / force pull。`code` はクライアント向けの
 * 安定した値で、`message` には git 自身の詳細と、自動 stash を復元できなかった場合にはユーザーの変更を
 * 保持しているエントリの情報が入る。
 */
export class GitPullFailure extends Error {
  readonly code: GitPullFailureCode;

  constructor(code: GitPullFailureCode, message: string) {
    super(message);
    this.name = 'GitPullFailure';
    this.code = code;
  }
}

// 【補足】pull 前の自動 stash エントリに付けるメッセージの接頭辞。`git stash list` でユーザーが見分けられる。
const AUTO_STASH_MESSAGE = 'qwen-code: auto-stash before pull';

// Sequencer states a stash or discard would silently destroy: `git stash
// push` and `git reset --hard` both clear MERGE_HEAD / CHERRY_PICK_HEAD /
// REVERT_HEAD (a resolved-but-uncommitted merge, pick or revert lives only
// there), and a stopped rebase or am parks in the rebase directories. The
// plain pull is not guarded — git itself refuses to merge in these states.
//
// 日本語
// stash や破棄によって黙って失われてしまう、シーケンサー（複数ステップ操作）の状態: `git stash push` と
// `git reset --hard` はどちらも MERGE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD を消す（解決済みだが未コミットの
// merge・cherry-pick・revert はそこにしか存在しない）。また停止中の rebase や am は rebase 用ディレクトリに状態を置く。
// 素の pull はガードしない——git 自身がこれらの状態での merge を拒否するからである。
// 【補足】各要素は [.git 内のパス名, 操作名（メッセージ用）] のタプル。ReadonlyArray / readonly で変更不可にしている。
const OPERATION_STATE_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase or am'],
];

// 【補足】execFile が投げたエラーから、ユーザーに見せる詳細（git の stdout + stderr）を取り出す。
// `'stdout' in err` はプロパティの有無を調べる型ガードで、execFile 由来のエラーかを判別している。
function gitDetail(err: unknown): string {
  if (err && typeof err === 'object' && ('stdout' in err || 'stderr' in err)) {
    const e = err as { stdout?: string; stderr?: string };
    const detail = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim();
    if (detail) return detail;
    // Some git commands exit silently against a stale lock; say so rather
    // than surfacing only the command line.
    // 一部の git コマンドは古いロックファイルがあると何も出力せずに終了する。コマンドラインだけを示すのではなく、
    // その旨を伝える。
    return 'git exited without diagnostic output; a stale lock file (e.g. .git/index.lock) or another git process is the usual cause';
  }
  return err instanceof Error ? err.message : String(err);
}

// 【補足】execFile のエラーから数値の終了コードを取り出す（kill された場合などは undefined）。
function exitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * Exit code of a failed pull for recovery purposes. A pull killed without
 * a numeric code — our own 30s timeout (`killed`), an external or OOM kill
 * (`signal`) — may already have written MERGE_HEAD or the rebase dir, so
 * it counts as 1 (state possibly created); the tip-identity check still
 * decides whether that state is actually the pull's own.
 *
 * 日本語
 * 復旧処理のための、失敗した pull の終了コード。数値コード無しで kill された pull——自前の 30 秒タイムアウト
 * （`killed`）や外部・OOM による kill（`signal`）——は既に MERGE_HEAD や rebase ディレクトリを書いている
 * 可能性があるので 1（状態が作られたかもしれない）とみなす。その状態が本当にこの pull 自身のものかは、
 * 先端コミットの一致チェックが引き続き判断する。
 */
function pullExitCode(err: unknown): number | undefined {
  const code = exitCode(err);
  if (code !== undefined) return code;
  const e = err as { killed?: boolean; signal?: unknown } | null;
  if (e && (e.killed === true || typeof e.signal === 'string')) return 1;
  return undefined;
}

// 【補足】`git rev-parse --git-path X` は、リンクされたワークツリーでも正しい .git 内の実パスを返す
// （.git がファイルで別ディレクトリを指す場合も考慮される）。
/** Absolute paths of the given `--git-path` names, in order. （指定した `--git-path` 名の絶対パスを、指定順に返す） */
async function gitPaths(
  cwd: string,
  names: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const args = ['rev-parse'];
  for (const name of names) args.push('--git-path', name);
  return (await runGit(cwd, args, env))
    .trim()
    .split('\n')
    .map((line) => path.resolve(cwd, line));
}

/**
 * Name of the git operation currently parked in this worktree, if any.
 * Resolved through `--git-path` so linked worktrees and a branch that
 * happens to be named `MERGE_HEAD` cannot mislead it.
 *
 * 日本語
 * このワークツリーで現在中断中（parked）の git 操作があれば、その名前を返す。
 * `--git-path` 経由で解決するので、リンクされたワークツリーや、たまたま `MERGE_HEAD` という名前のブランチに
 * 惑わされることはない。
 */
async function operationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const paths = await gitPaths(
    cwd,
    OPERATION_STATE_PATHS.map(([statePath]) => statePath),
    env,
  );
  for (let i = 0; i < OPERATION_STATE_PATHS.length; i++) {
    if (fs.existsSync(paths[i]!)) return OPERATION_STATE_PATHS[i]![1];
  }
  return undefined;
}

/**
 * Refuse while an operation is parked. Called immediately before every
 * command that would absorb or destroy that state (`stash push`, `reset
 * --hard`), so the window in which a terminal can park one unseen is the
 * command itself. `action` names the blocked operation in the message;
 * the checkout flows convert the typed failure to their own class.
 *
 * 日本語
 * 操作が中断中なら拒否する。その状態を取り込んだり破壊したりするコマンド（`stash push`、`reset --hard`）の
 * 直前に毎回呼ばれるので、ターミナル側で気付かれずに操作が中断状態にされ得る時間窓は、そのコマンド自体の
 * 実行時間だけになる。`action` はメッセージ中で阻止された操作を示す。チェックアウト系のフローは、この型付きの
 * 失敗を自分のクラス（GitCheckoutFailure）に変換する。
 */
async function refuseOperationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  action = 'update',
): Promise<void> {
  const operation = await operationInProgress(cwd, env);
  if (operation) {
    throw new GitPullFailure(
      'operation_in_progress',
      `cannot ${action}: a ${operation} is in progress; finish or abort it from a terminal first`,
    );
  }
}

/**
 * SHA of the upstream tip of `ref` (the checked-out branch by default), or
 * '' when it does not resolve.
 *
 * 日本語
 * `ref`（既定はチェックアウト中のブランチ）の upstream 先端の SHA。解決できなければ ''。
 * 【補足】`<ref>@{upstream}` は git のリビジョン構文で、ref が空なら現在のブランチの upstream を指す。
 */
async function upstreamSha(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  ref = '',
): Promise<string> {
  try {
    return (
      await runGit(
        cwd,
        ['rev-parse', '--verify', '--quiet', `${ref}@{upstream}`],
        env,
      )
    ).trim();
  } catch {
    return '';
  }
}

// 【補足】ファイルを読んで前後の空白を除いた文字列を返す。読めなければ ''（.git 内の状態ファイル読み取り用）。
function readTrimmed(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Abort the merge or rebase a failed `git pull` left behind — and only that
 * one. Provenance comes from git itself: when a merge or rebase already
 * exists, `git pull` exits 128 before touching the tree, so a state that
 * is present after an exit of 1 (git attempted the integration and stopped
 * on conflicts) was created by the pull. The state must also point at the
 * upstream tip the pull integrated. Anything else — a merge a terminal
 * parked meanwhile, whatever its tip — is left alone; the caller then
 * reports the stash entry as kept. Best-effort: a probe failure aborts
 * nothing, so the caller still reaches its typed failure.
 *
 * 日本語
 * 失敗した `git pull` が残した merge または rebase を中止する——ただしそれだけを。出所（provenance）は git 自身から
 * 判断する: merge や rebase が既に存在するとき、`git pull` はツリーに触れる前に終了コード 128 で終わる。したがって
 * 終了コード 1（git が統合を試みて衝突で停止した）の後に存在する状態は、その pull が作ったものである。さらにその状態は
 * pull が統合した upstream の先端を指していなければならない。それ以外——その間にターミナルで中断された merge
 * など、先端が何であれ——には手を付けない。その場合、呼び出し側は stash エントリを「保持した」と報告する。
 * ベストエフォート: 調査に失敗したら何も中止しないので、呼び出し側は引き続き型付きの失敗に到達する。
 */
async function abortOwnPullState(
  cwd: string,
  pullExitCode: number | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  if (pullExitCode !== 1) return;
  try {
    const [mergeHead, rebaseMergeDir, rebaseApplyDir] = await gitPaths(
      cwd,
      ['MERGE_HEAD', 'rebase-merge', 'rebase-apply'],
      env,
    );
    if (fs.existsSync(mergeHead!)) {
      // A merge keeps HEAD on the branch, so its upstream resolves directly.
      // merge 中も HEAD はブランチ上にあるので、upstream は直接解決できる。
      const upstream = await upstreamSha(cwd, env);
      if (upstream && readTrimmed(mergeHead!) === upstream) {
        await runGit(cwd, ['merge', '--abort'], env);
      }
      return;
    }
    for (const dir of [rebaseMergeDir!, rebaseApplyDir!]) {
      if (!fs.existsSync(dir)) continue;
      // A rebase detaches HEAD; the branch being replayed is recorded in
      // head-name, and its upstream is what the pull rebased onto.
      // rebase は HEAD を detached にする。再適用中のブランチは head-name に記録されており、
      // その upstream が pull の rebase 先（onto）である。
      const headName = readTrimmed(path.join(dir, 'head-name')).replace(
        /^refs\/heads\//,
        '',
      );
      const upstream = headName ? await upstreamSha(cwd, env, headName) : '';
      if (upstream && readTrimmed(path.join(dir, 'onto')) === upstream) {
        await runGit(cwd, ['rebase', '--abort'], env);
      }
      return;
    }
  } catch {
    // Leave whatever is there; the restore step reports the entry as kept.
    // 何があってもそのままにする。復元ステップがエントリを「保持した」と報告する。
  }
}

// 【補足】`git stash list` の 1 エントリ（コミット SHA と件名）。
interface StashEntry {
  sha: string;
  subject: string;
}

// 【補足】stash スタックを上（stash@{0}）から順に列挙する。配列のインデックスがそのまま stash@{n} の n になる。
async function stashEntries(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<StashEntry[]> {
  const raw = await runGit(cwd, ['stash', 'list', '--format=%H%x00%s'], env);
  return raw
    .split('\n')
    .filter((line) => line.includes('\0'))
    .map((line) => {
      const [sha, subject] = line.split('\0');
      return { sha: sha!, subject: subject ?? '' };
    });
}

/**
 * SHA git reports for a dropped entry (`Dropped refs/stash@{1} (<sha>)`,
 * stable under the `LC_ALL=C` the git env pins). Exported for tests.
 *
 * 日本語
 * 削除（drop）されたエントリについて git が報告する SHA（`Dropped refs/stash@{1} (<sha>)`。git 用環境で固定している
 * `LC_ALL=C` の下では書式が安定している）。テストのためにエクスポートしている。
 * 【補足】40 桁（SHA-1）〜64 桁（SHA-256 リポジトリ）の 16 進数に対応する。
 */
export function parseDroppedStashSha(output: string): string | undefined {
  const match = /\(([0-9a-f]{40,64})\)\s*$/m.exec(output.trim());
  return match?.[1];
}

// 【補足】restoreStash() の結果。restored: 変更を作業ツリーに戻せたか、output: ユーザー向けの通知。
interface StashRestore {
  restored: boolean;
  output: string;
}

/**
 * Restore and drop the auto-stash by identity. Never `stash pop`: it takes
 * whatever sits on top of `refs/stash`, which the user's terminal may have
 * pushed to since. A failed apply leaves the entry in place. Git has no
 * identity-addressed drop, so the drop names the slot resolved right before
 * it and then checks the SHA git reports as dropped: if a concurrent push
 * shifted the slots and a different entry went, that entry is stored back
 * and ours is reported as kept. Every step after the apply is best-effort
 * and reports what it could not do, naming the entry by SHA — the changes
 * are in the tree by then, so nothing here may turn into a failure.
 *
 * 日本語
 * 自動 stash を「識別子（SHA）で」復元して削除する。`stash pop` は決して使わない: pop は `refs/stash` の一番上に
 * あるものを取るが、そこにはその間にユーザーのターミナルが push したエントリがあるかもしれないからである。
 * apply に失敗したらエントリはそのまま残る。git には識別子指定の drop が無いので、drop の直前に解決したスロット
 * （stash@{n}）を指定して drop し、git が削除したと報告した SHA を確認する: 並行した push でスロットがずれて
 * 別のエントリが消えた場合は、そのエントリを書き戻し、自分のエントリは「保持した」と報告する。
 * apply 以降の各ステップはベストエフォートで、できなかったことをエントリの SHA を示して報告する——その時点で
 * 変更は作業ツリーに戻っているので、ここでの何かが失敗扱いになってはならない。
 * 【補足】手順: (1) `stash apply <sha>` (2) `stash list` で自分の SHA の位置を探す (3) `stash drop stash@{n}`
 * (4) 削除された SHA が自分のものでなければ `stash store` で書き戻す。
 */
async function restoreStash(
  cwd: string,
  sha: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<StashRestore> {
  // A clean apply only prints a `git status` dump, which is noise next to
  // the pull's own output; keep the restore silent unless something is off.
  // 問題の無い apply は `git status` の内容を出力するだけで、pull 自体の出力の横ではノイズになる。
  // 何か問題が無い限り、復元は無言で行う。
  let output = '';
  try {
    await runGit(cwd, ['stash', 'apply', sha], env);
  } catch (err) {
    return { restored: false, output: gitDetail(err) };
  }
  let entries: StashEntry[];
  try {
    entries = await stashEntries(cwd, env);
  } catch (err) {
    return {
      restored: true,
      output: `restored, but stash entry ${sha} was kept because the stash could not be listed:\n${gitDetail(err)}`,
    };
  }
  const index = entries.findIndex((entry) => entry.sha === sha);
  if (index === -1) return { restored: true, output };
  const slot = `stash@{${index}}`;
  let dropped: string | undefined;
  try {
    dropped = parseDroppedStashSha(
      await runGit(cwd, ['stash', 'drop', slot], env),
    );
  } catch (err) {
    return {
      restored: true,
      output: `restored, but stash entry ${slot} (${sha}) could not be dropped:\n${gitDetail(err)}`,
    };
  }
  if (dropped !== undefined && dropped !== sha) {
    // The slot moved under us; put the other entry back where git can see
    // it and leave ours in place.
    // 足元でスロットが動いた。もう一方のエントリを git から見える場所に書き戻し、自分のエントリはそのまま残す。
    const subject = (
      await runGit(cwd, ['log', '-1', '--format=%s', dropped], env).catch(
        () => '',
      )
    ).trim();
    const storeArgs = ['stash', 'store', '--quiet'];
    if (subject) storeArgs.push('-m', subject);
    storeArgs.push(dropped);
    const stored = await runGit(cwd, storeArgs, env)
      .then(() => true)
      .catch(() => false);
    output = stored
      ? `restored; stash entry ${sha} was kept because the stash changed while dropping it`
      : `restored; stash entry ${sha} was kept because the stash changed while dropping it, and the displaced entry ${dropped} could not be stored back — recover it with: git stash store ${dropped}`;
  }
  return { restored: true, output };
}

// 【補足】`git pull`（rebase 指定時は `git pull --rebase`）の引数を組み立てる。
function pullArgs(opts?: GitPullOptions): string[] {
  const args = ['pull'];
  if (opts?.rebase) args.push('--rebase');
  return args;
}

/**
 * SHA of the upstream tip, resolved after the flow's own fetch (so a
 * tracking ref pruned earlier is back if the remote branch exists again).
 * A detached HEAD and a configured upstream whose remote branch is gone
 * are typed refusals — nothing has been touched at this point; a branch
 * with no upstream configured fails with git's own message, as a plain
 * pull always has.
 *
 * 日本語
 * フロー自身が行った fetch の後で解決した upstream 先端の SHA（以前に prune された追跡 ref も、リモートブランチが
 * 再び存在すれば戻っている）。detached HEAD と、設定済みだがリモートブランチが消えた upstream は型付きの拒否になる
 * ——この時点ではまだ何も変更していない。upstream が設定されていないブランチは、素の pull が常にそうであったように
 * git 自身のメッセージで失敗する。
 */
async function validatedUpstream(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const sha = await upstreamSha(cwd, env);
  if (sha) return sha;
  let branch: string;
  try {
    branch = (
      await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)
    ).trim();
  } catch {
    throw new GitPullFailure(
      'pull_failed',
      'cannot update: HEAD is detached; check out a branch from a terminal first',
    );
  }
  const configured = (
    await runGit(
      cwd,
      ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
      env,
    ).catch(() => '')
  ).trim();
  if (configured) {
    throw new GitPullFailure(
      'pull_failed',
      'cannot update: the upstream branch no longer exists on the remote; nothing was changed',
    );
  }
  // No upstream is configured: surface git's own message so the route
  // classifies it as it always has.
  // upstream が設定されていない: git 自身のメッセージを表に出し、ルート側がこれまでどおりに分類できるようにする。
  // 【補足】このコマンドは upstream が無ければ例外を投げるので、通常は次の行に到達しない。
  await runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}'], env);
  // Reachable only when the upstream appeared between the probes; refuse
  // conservatively instead of proceeding on a tip that was never validated.
  // 2 つの調査の間に upstream が出現した場合にのみ到達する。検証されていない先端で処理を進めず、保守的に拒否する。
  throw new GitPullFailure(
    'pull_failed',
    'cannot update: the upstream branch could not be resolved; nothing was changed',
  );
}

/**
 * Push the auto-stash and identify the entry it created by provenance: an
 * entry absent from the pre-push listing whose subject carries this
 * request's label. The label ends in a per-request nonce, so a concurrent
 * request's entry — or a terminal push — can never be adopted even when
 * this request's own push was a no-op ("No local changes to save") because
 * another request stashed the tree first. Returns undefined when there was
 * nothing to stash. `action` and `label` adapt the wording and the entry
 * subject prefix to the calling flow (pull or checkout); the prefix stays
 * user-visible so `git stash list` recovery by message keeps working.
 *
 * 日本語
 * 自動 stash を push し、それが作ったエントリを出所によって特定する: push 前の一覧に無く、件名にこのリクエストの
 * ラベルを含むエントリである。ラベルの末尾はリクエストごとのノンス（使い捨ての乱数値）なので、別のリクエストが
 * 先にツリーを stash したためにこのリクエスト自身の push が何もしなかった（"No local changes to save"）場合でも、
 * 並行リクエストのエントリやターミナルからの push を誤って自分のものとして採用することはない。stash するものが
 * 無かった場合は undefined を返す。`action` と `label` は、呼び出し元のフロー（pull または checkout）に合わせて
 * 文言とエントリ件名の接頭辞を変える。接頭辞はユーザーに見えるままにしてあるので、`git stash list` のメッセージで
 * 探して復旧する方法は引き続き使える。
 */
async function pushAutoStash(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  opts?: { action?: string; label?: string },
): Promise<string | undefined> {
  const action = opts?.action ?? 'update';
  const label = opts?.label ?? AUTO_STASH_MESSAGE;
  // 【補足】件名 = ラベル + UUID 先頭 8 文字のノンス。push 前のエントリ SHA 集合 before と比較して新規エントリを特定する。
  const subject = `${label} ${randomUUID().slice(0, 8)}`;
  const before = new Set((await stashEntries(cwd, env)).map((e) => e.sha));
  await refuseOperationInProgress(cwd, env, action);
  try {
    await runGit(
      cwd,
      ['stash', 'push', '--include-untracked', '-m', subject],
      env,
    );
  } catch (err) {
    // Nothing was stashed or pulled (git refuses atomically, e.g. on an
    // intent-to-add entry); report why the update was not attempted.
    // 何も stash も pull もされていない（git はアトミックに拒否する。例: intent-to-add のエントリがある場合）。
    // 更新を試みなかった理由を報告する。
    throw new GitPullFailure(
      'pull_failed',
      `cannot stash the local changes, so the ${action} was not attempted:\n${gitDetail(err)}`,
    );
  }
  let after: StashEntry[];
  try {
    after = await stashEntries(cwd, env);
  } catch (err) {
    // The changes are in the stash but the entry's SHA was never learned:
    // point at it by its message and stop before pulling.
    // 変更は stash に入ったが、エントリの SHA を知ることができなかった: メッセージでエントリを示し、pull の前に止める。
    throw new GitPullFailure(
      'pull_failed',
      `cannot identify the auto-stash entry, so the ${action} was not attempted; your changes are in the entry labelled "${subject}" in git stash list:\n${gitDetail(err)}`,
    );
  }
  const created = after.filter(
    (e) => !before.has(e.sha) && e.subject.endsWith(subject),
  );
  if (created.length > 1) {
    // A nonce collision is not a recovery this flow can reason about;
    // refuse rather than pick someone else's entry.
    // ノンスの衝突は、このフローが推論できる復旧ではない。他人のエントリを選ぶよりも拒否する。
    throw new GitPullFailure(
      'pull_failed',
      `cannot identify the auto-stash entry uniquely, so the ${action} was not attempted; your changes are in an entry labelled "${subject}" in git stash list`,
    );
  }
  return created.length === 1 ? created[0]!.sha : undefined;
}

// 【補足】stash 付き pull の手順:
// 1. 中断中の操作が無いことを確認 → `fetch --prune` → upstream を検証（ここまでは何も変更しない）
// 2. pushAutoStash() で変更を stash（変更が無ければ stashed は undefined）
// 3. `git pull` を実行
//    - 失敗: この pull が作った merge/rebase 状態だけを中止し、stash を復元してから GitPullFailure を投げる
//    - 成功: stash を復元し、結果に応じて stashKept / stashRestoreConflict を付けて返す
async function stashPull(
  cwd: string,
  opts: GitPullOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  await refuseOperationInProgress(cwd, env);
  await runGit(cwd, ['fetch', '--prune'], env);
  await validatedUpstream(cwd, env);
  const stashed = await pushAutoStash(cwd, env);

  let output: string;
  try {
    output = (await runGit(cwd, pullArgs(opts), env)).trim();
  } catch (err) {
    const detail = gitDetail(err);
    await abortOwnPullState(cwd, pullExitCode(err), env);
    if (stashed === undefined) {
      // Nothing to restore, but the update still failed under the stash
      // flow — report it as such so the client shows git's reason instead
      // of re-offering the same resolution.
      // 復元するものは無いが、stash フローの下で更新が失敗したことに変わりはない——そのように報告し、
      // クライアントが同じ解決策を再提示するのではなく git の理由を表示するようにする。
      throw new GitPullFailure('pull_failed', `update failed:\n${detail}`);
    }
    const restore = await restoreStash(cwd, stashed, env);
    // The kept-entry notice, when there is one, leads: it is what the user
    // needs first, and the route caps the message length.
    // 保持したエントリについての通知がある場合は、それを先頭に置く: ユーザーが最初に必要とする情報であり、
    // ルート側はメッセージの長さに上限を設けている（後ろが切られても重要な部分が残るように）。
    throw new GitPullFailure(
      'pull_failed',
      restore.restored
        ? `update failed; your local changes were restored${restore.output ? ` (${restore.output})` : ''}:\n${detail}`
        : `update failed and your local changes could not be restored automatically; they are kept in stash entry ${stashed}:\n${restore.output}\n${detail}`,
    );
  }
  if (stashed === undefined) return { success: true, output };
  const restore = await restoreStash(cwd, stashed, env);
  if (restore.restored) {
    if (restore.output === '') return { success: true, output };
    // The restore left a notice — the entry could not be dropped, or a
    // displaced entry needs recovering. Mark the result so the client can
    // keep that notice visible; it is the only record of where the
    // entries went.
    // 復元処理が通知を残した——エントリを drop できなかった、または押し出されたエントリの復旧が必要。
    // クライアントがその通知を表示し続けられるよう結果に印を付ける。それがエントリの行き先の唯一の記録だからである。
    return {
      success: true,
      stashKept: true,
      stashSha: stashed,
      output: `${output}\n${restore.output}`.trim(),
    };
  }
  return {
    success: true,
    stashRestoreConflict: true,
    stashSha: stashed,
    output:
      `${output}\nrestoring your local changes failed; they are kept in stash entry ${stashed}:\n${restore.output}`.trim(),
  };
}

// 【補足】変更を破棄してから pull する（強制 pull）。手順:
// 1. 中断中の操作が無いこと、cwd がリポジトリのルートであること（サブディレクトリなら force_unsupported）を確認
// 2. `fetch --prune` → upstream を検証 → `merge-base --is-ancestor HEAD <upstream>` で fast-forward 可能か確認
//    （不可なら diverged で拒否。ここまで何も破棄していない）
// 3. `reset --hard` と `clean -fd` で変更を破棄（無視ファイルは clean に -x が無いので残る）
// 4. 検証済みの SHA へ `merge --ff-only`
// realpath で比較するのはシンボリックリンク経由のパスでも同一ディレクトリを正しく判定するため。
async function forcePull(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  await refuseOperationInProgress(cwd, env);
  const toplevel = (
    await runGit(cwd, ['rev-parse', '--show-toplevel'], env)
  ).trim();
  if (
    (await fs.promises.realpath(cwd)) !== (await fs.promises.realpath(toplevel))
  ) {
    // `git reset --hard` acts on the whole repository, so a discard issued
    // from a workspace below the root would also erase changes outside it.
    // `git reset --hard` はリポジトリ全体に作用するので、ルートより下のワークスペースから破棄を行うと
    // ワークスペース外の変更まで消してしまう。
    throw new GitPullFailure(
      'force_unsupported',
      'cannot discard changes: the workspace is a subdirectory of its repository, so discarding would also reset changes outside the workspace; resolve them from a terminal',
    );
  }
  // Validate before destroying anything: fetch (pruning, so a branch deleted
  // on the remote does not pass the check on its stale tracking ref), then
  // refuse unless the update is a fast-forward. A diverged branch would need
  // a merge that could stop on conflicts after the local changes were gone.
  // 何かを破壊する前に検証する: fetch し（prune 付きなので、リモートで削除されたブランチが古い追跡 ref のせいで
  // チェックを通過することはない）、更新が fast-forward でなければ拒否する。分岐したブランチは merge が必要になり、
  // ローカルの変更が消えた後で衝突によって停止しかねない。
  await runGit(cwd, ['fetch', '--prune'], env);
  const validated = await validatedUpstream(cwd, env);
  try {
    await runGit(cwd, ['merge-base', '--is-ancestor', 'HEAD', validated], env);
  } catch (err) {
    if (exitCode(err) === 1) {
      throw new GitPullFailure(
        'diverged',
        'cannot discard and update: the branch has diverged from its upstream; merge or rebase the local commits from a terminal first',
      );
    }
    throw err;
  }
  await refuseOperationInProgress(cwd, env);
  await runGit(cwd, ['reset', '--hard'], env);
  await runGit(cwd, ['clean', '-fd'], env);
  // Integrate exactly the commit that was validated, by SHA: `git pull`
  // would fetch again, and even the symbolic `@{upstream}` can move under a
  // concurrent fetch — either could turn the validated fast-forward into a
  // refusal after the local changes are already gone. A fast-forward is
  // the same commit whether merged or rebased, so the `rebase` option has
  // nothing to add here.
  //
  // 日本語
  // 検証したまさにそのコミットを SHA で統合する: `git pull` だと再度 fetch してしまうし、シンボリックな
  // `@{upstream}` でさえ並行した fetch で動き得る——どちらも、ローカルの変更が既に消えた後で、検証済みの
  // fast-forward を拒否に変えてしまう可能性がある。fast-forward は merge でも rebase でも同じコミットになるので、
  // ここでは `rebase` オプションは何も加えない。
  let output: string;
  try {
    output = await runGit(cwd, ['merge', '--ff-only', validated], env);
  } catch (err) {
    // A validated fast-forward can still be refused — e.g. a tracked file
    // carrying the skip-worktree bit survives reset+clean and blocks the
    // checkout. Type it: the raw text would send the route's classifier
    // back to dirty_working_tree and the panel would loop on a discard
    // that can never succeed.
    // 検証済みの fast-forward でも拒否されることはある——例: skip-worktree ビットを持つ追跡ファイルは reset+clean
    // の後も残り、チェックアウトを妨げる。これを型付きの失敗にする: 生のテキストのままだと、ルート側の分類器が
    // dirty_working_tree に戻してしまい、パネルは決して成功しない破棄を延々と提案し続けることになる。
    throw new GitPullFailure(
      'pull_failed',
      `discard applied, but the update failed:\n${gitDetail(err)}`,
    );
  }
  return { success: true, output: output.trim() };
}

/**
 * Pull (fetch + merge) or fetch-only from the remote.
 *
 * Without `stash` or `force` this is a plain `git pull`, exactly as before:
 * ambient git configuration applies and a dirty working tree is refused by
 * git. The two options are the resolutions the branch picker offers for
 * that refusal and mirror what a user would do in a terminal — stash around
 * the pull, or discard and pull — with the repository returned to a known
 * state whenever the update itself fails.
 *
 * 日本語
 * リモートから pull（fetch + merge）、または fetch のみを行う。
 *
 * `stash` も `force` も無ければ、これまでどおりの素の `git pull` である: 環境の git 設定が適用され、
 * 汚れた作業ツリーは git によって拒否される。2 つのオプションは、その拒否に対してブランチピッカー（UI）が提示する
 * 解決策であり、ユーザーがターミナルで行うこと——pull の前後で stash する、または破棄してから pull する——を
 * 再現する。更新自体が失敗した場合は常にリポジトリを既知の状態に戻す。
 * 【補足】fetchOnly は `git fetch --all --prune`。呼び出し元: packages/cli/src/serve/routes/workspace-git-branches.ts。
 */
export async function gitPull(
  cwd: string,
  opts?: GitPullOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitPullResult> {
  if (opts?.stash && opts?.force) {
    throw new Error('stash and force are mutually exclusive');
  }
  if (opts?.fetchOnly && (opts?.stash || opts?.force)) {
    // A fetch-only request has nothing to stash around or discard for;
    // refuse rather than silently dropping the resolution the caller
    // asked for.
    // fetch のみのリクエストでは、前後で stash したり破棄したりする対象が無い。呼び出し側が求めた解決策を
    // 黙って捨てるのではなく拒否する。
    throw new Error('fetchOnly cannot be combined with stash or force');
  }
  if (opts?.fetchOnly) {
    const output = await runGit(cwd, ['fetch', '--all', '--prune'], env);
    return { success: true, output: output.trim() };
  }
  if (opts?.force) return forcePull(cwd, env);
  if (opts?.stash) return stashPull(cwd, opts, env);
  const output = await runGit(cwd, pullArgs(opts), env);
  return { success: true, output: output.trim() };
}

// 【補足】checkout 前の自動 stash エントリに付けるメッセージの接頭辞。
const CHECKOUT_AUTO_STASH_MESSAGE = 'qwen-code: auto-stash before checkout';

/**
 * The shared stash helpers type their refusals as GitPullFailure; the
 * checkout flows surface the same codes under their own class so the
 * route's contract stays checkout-specific.
 *
 * 日本語
 * 共有の stash ヘルパーは拒否を GitPullFailure として型付けする。チェックアウト系のフローは同じコードを
 * 自分のクラス（GitCheckoutFailure）で表に出し、ルート側の契約をチェックアウト固有のものに保つ。
 * 【補足】GitPullFailure 以外のエラーは変換せずにそのまま投げ直す（戻り値型は GitCheckoutFailure だが、throw もあり得る）。
 */
function asCheckoutFailure(err: unknown): GitCheckoutFailure {
  if (err instanceof GitPullFailure) {
    // The shared helpers only emit operation_in_progress and pull_failed;
    // map the pull-specific code onto the checkout contract instead of
    // widening it with codes a checkout can never produce.
    // 共有ヘルパーが出すのは operation_in_progress と pull_failed だけである。チェックアウトでは決して起きない
    // コードで契約を広げるのではなく、pull 固有のコードをチェックアウトの契約に対応付ける。
    const code: GitCheckoutFailureCode =
      err.code === 'operation_in_progress'
        ? 'operation_in_progress'
        : 'checkout_failed';
    return new GitCheckoutFailure(code, err.message);
  }
  throw err;
}

// 【補足】refuseOperationInProgress() のチェックアウト版（失敗を GitCheckoutFailure に変換する）。
async function refuseCheckoutOperationInProgress(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    await refuseOperationInProgress(cwd, env, 'checkout');
  } catch (err) {
    throw asCheckoutFailure(err);
  }
}

/**
 * Branch name and commit of HEAD. A switch can move the branch pointer
 * without moving the commit (a ref at the current commit), so the commit
 * alone cannot tell a completed switch from a pre-touch refusal. An empty
 * sha means the probe failed (or HEAD is unborn): identity comparisons
 * must not trust it.
 *
 * 日本語
 * HEAD のブランチ名とコミット。切り替えはコミットを動かさずにブランチのポインタだけを動かすことがある
 * （現在のコミットを指す ref への切り替え）ので、コミットだけでは「切り替え完了」と「何も触る前の拒否」を
 * 区別できない。sha が空なら調査に失敗した（または HEAD がまだコミットを持たない unborn 状態）ことを意味し、
 * 同一性の比較でそれを信用してはならない。
 */
async function headState(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<{ branch: string; sha: string }> {
  const branch = (
    await runGit(
      cwd,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      env,
    ).catch(() => '')
  ).trim();
  const sha = (
    await runGit(cwd, ['rev-parse', 'HEAD'], env).catch(() => '')
  ).trim();
  return { branch, sha };
}

/**
 * Whether HEAD now sits where `runCheckout(ref)` would have landed: the
 * stripped local name for a remote-tracking ref (both its arms create or
 * reuse that branch), the branch itself for a local or DWIM-created name,
 * or the ref's commit for a detached target (tag, SHA, full ref — git
 * detaches HEAD for those). `checkout HEAD`
 * discards in place, so HEAD must not have moved at all. Post-hoc
 * attribution only — git's own checkout remains the authority that
 * performs the switch; a resolution diverging from git's can under-report
 * a completed switch but never discards for a refused one.
 *
 * 日本語
 * HEAD が今、`runCheckout(ref)` が着地したはずの場所にあるかどうか: リモート追跡 ref なら接頭辞を除いたローカル名
 * （runCheckout のどちらの分岐もそのブランチを作成または再利用する）、ローカル名や DWIM（推測による自動作成）の名前なら
 * そのブランチ自身、detached になる対象（タグ、SHA、完全な ref——git はこれらで HEAD を detached にする）なら ref の
 * コミット。`checkout HEAD` はその場で破棄するので、HEAD がまったく動いていないことが条件になる。
 * あくまで事後的な判定にすぎない——切り替えを実行する権威は git 自身のチェックアウトである。git と異なる解決をしても、
 * 完了した切り替えを過少報告することはあっても、拒否された切り替えのために破棄することは決してない。
 */
async function headAtCheckoutTarget(
  cwd: string,
  ref: string,
  before: { branch: string; sha: string },
  after: { branch: string; sha: string },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (ref === 'HEAD') {
    return (
      after.sha !== '' &&
      after.branch === before.branch &&
      after.sha === before.sha
    );
  }
  const isRemoteTracking = await runGit(
    cwd,
    ['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`],
    env,
  )
    .then(() => true)
    .catch(() => false);
  if (isRemoteTracking) {
    const localName = ref.slice(ref.indexOf('/') + 1);
    return after.branch !== '' && after.branch === localName;
  }
  if (after.branch !== '' && after.branch === ref) return true;
  if (after.branch === '' && after.sha !== '') {
    const target = (
      await runGit(
        cwd,
        ['rev-parse', '--verify', `${ref}^{commit}`],
        env,
      ).catch(() => '')
    ).trim();
    return target !== '' && target === after.sha;
  }
  return false;
}

/**
 * SHA-256 of the tracked tree's patch against HEAD, blob ids included: a
 * hook rewriting a file changes it even when the status codes stay the
 * same. Streamed and hashed incrementally — the patch follows the size of
 * the workspace's edits, and buffering it would fail past maxBuffer on a
 * multi-MB tracked change, silently disabling the completion witness
 * exactly where it is needed. null means the probe failed (or timed out);
 * a completion witness must not trust it.
 *
 * 日本語
 * HEAD に対する追跡ツリーのパッチ（blob ID を含む）の SHA-256。フックがファイルを書き換えると、ステータスコードが
 * 同じままでもこの値は変わる。ストリームで受けながら逐次ハッシュする——パッチの大きさはワークスペースの編集量に
 * 比例し、バッファすると数 MB の追跡変更で maxBuffer を超えて失敗し、まさに必要な場面で完了の証拠（witness）が
 * 黙って無効になってしまうからである。null は調査が失敗（またはタイムアウト）したことを意味し、完了の証拠として
 * 信用してはならない。
 * 【補足】`--no-ext-diff --no-textconv` で、リポジトリ設定の外部 diff ドライバ（任意コマンド実行になり得る）を使わせない。
 * forceCheckout() / stashCheckout() で、チェックアウト失敗時に作業ツリーが変化したか（切り替えが完了したか）の判定に使う。
 */
function trackedDiff(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  return new Promise((resolve) => {
    // Detached so a timed-out probe can kill the whole process group:
    // the git wrapper may have children of its own (a shim's sleep, a
    // diff driver), and killing only the wrapper would orphan them.
    // detached にして、タイムアウトした調査がプロセスグループ全体を kill できるようにする:
    // git のラッパーは自分の子プロセス（shim の sleep や diff ドライバ）を持つことがあり、ラッパーだけを kill すると
    // それらが孤児プロセスとして残ってしまう。
    // 【補足】process.kill(-pid) の負の PID はプロセスグループ全体へのシグナル送信（POSIX の仕様）。
    const child = spawn(
      'git',
      ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-color'],
      { cwd, env: gitEnv(env), windowsHide: true, detached: true },
    );
    const hash = createHash('sha256');
    let settled = false;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      if (!settled) hash.update(chunk);
    });
    child.stderr.resume();
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (settled) return;
      settle(code === 0 ? hash.digest('hex') : null);
    });
  });
}

// 【補足】切り替え自体は完了したが git checkout が失敗を報告した（post-checkout フックの拒否など）ときのメッセージ。
const SWITCH_COMPLETED_FAILURE =
  'switched, but the checkout reported a failure (a post-checkout hook may have refused)';

// 【補足】変更を破棄してチェックアウトする（gitCheckout の force 指定時）。
// cwd がリポジトリのルートでなければ force_unsupported で拒否し、`checkout -f` と `clean` で破棄・切り替えを行う。
async function forceCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  const toplevel = (
    await runGit(cwd, ['rev-parse', '--show-toplevel'], env)
  ).trim();
  if (
    (await fs.promises.realpath(cwd)) !== (await fs.promises.realpath(toplevel))
  ) {
    // A forced checkout acts on the whole repository, so a discard issued
    // from a workspace below the root would also erase changes outside it.
    // 強制チェックアウトはリポジトリ全体に作用するので、ルートより下のワークスペースから破棄を行うと
    // ワークスペース外の変更まで消してしまう。
    throw new GitCheckoutFailure(
      'force_unsupported',
      'cannot discard changes: the workspace is a subdirectory of its repository, so discarding would also reset changes outside the workspace; resolve them from a terminal',
    );
  }
  // git validates the ref and discards tracked changes in one atomic step
  // (`checkout -f`): a switch it refuses — an unresolvable ref, a branch
  // occupied by another worktree, a skip-worktree conflict, DWIM disabled
  // by checkout.guess — leaves the tree untouched, so nothing is ever
  // discarded for a doomed switch. No hand-written ref preflight: git's
  // own resolution (remote config, refspecs, DWIM) is the authority.
  // The completion probes are read-only; the parked-operation guard stays
  // the LAST statement before the destructive command, so a merge parked
  // while the probes run is still refused.
  //
  // 日本語
  // git は ref の検証と追跡ファイルの変更の破棄を 1 つのアトミックな手順（`checkout -f`）で行う: git が拒否する切り替え
  // ——解決できない ref、別のワークツリーが使用中のブランチ、skip-worktree の衝突、checkout.guess で無効化された DWIM——
  // は作業ツリーに触れないので、失敗が確定している切り替えのために何かが破棄されることはない。手書きの ref 事前チェックは
  // 行わない: git 自身の解決（リモート設定、refspec、DWIM）が権威である。完了判定のための調査は読み取り専用で、
  // 中断中操作のガードは破壊的コマンドの直前の「最後の」文に置いたままにする。こうすれば調査中に中断された merge も
  // 拒否される。
  // 【補足】headBefore / wasDirty / trackedBefore は、チェックアウトが例外を投げたときに「実は切り替えが完了していたか」を
  // 判定するための事前スナップショット。
  const headBefore = await headState(cwd, env);
  const wasDirty =
    (
      await runGit(
        cwd,
        ['status', '--porcelain', '--untracked-files=no'],
        env,
      ).catch(() => '')
    ).trim() !== '';
  const trackedBefore = await trackedDiff(cwd, env);
  await refuseCheckoutOperationInProgress(cwd, env);
  let result: GitCheckoutResult;
  try {
    result = await runCheckout(cwd, ref, env, true);
  } catch (err) {
    // A post-checkout hook can refuse AFTER git discarded the changes and
    // moved HEAD. Attribute the completion to the requested target: HEAD
    // must now sit where this checkout would have landed, so a concurrent
    // actor moving HEAD elsewhere — or a failed identity probe — cannot
    // certify a switch git refused, and the residue clean cannot run for
    // it. The identity change witnesses the move; a target HEAD already
    // sits on (same branch, same commit, HEAD itself) discards without
    // changing the identity, so the tracked tree must witness the reset:
    // either it went dirty->clean, or its diff against HEAD changed (a
    // refusing hook that re-dirties a tracked file turns the clean-tree
    // read off, but the user's edit is still gone from the diff). A
    // pre-touch refusal leaves the diff byte-identical, so it never
    // qualifies; only a hook restoring the user's exact edit bytes stays
    // indistinguishable. Identity evidence is trusted only when both
    // probes resolved a commit.
    //
    // 日本語
    // post-checkout フックは、git が変更を破棄して HEAD を動かした「後で」拒否することがある。完了は要求された対象に
    // 帰属させる: HEAD は今、このチェックアウトが着地したはずの場所になければならない。そうすれば、並行する別の主体が
    // HEAD を別の場所へ動かした場合や、同一性の調査が失敗した場合に、git が拒否した切り替えを「完了」と認定してしまう
    // ことも、そのために残留物の clean が走ることもない。同一性（ブランチ/コミット）の変化が移動の証拠になる。
    // HEAD が既に乗っている対象（同じブランチ、同じコミット、HEAD そのもの）は同一性を変えずに破棄するので、
    // 追跡ツリーがリセットの証拠にならなければならない: 汚れ→きれいになったか、HEAD に対する diff が変化したか
    // （拒否したフックが追跡ファイルを再び汚すと「きれいなツリー」の読み取りは使えなくなるが、ユーザーの編集は diff から
    // 消えている）。何も触る前の拒否なら diff はバイト単位で同一のままなので、決して条件を満たさない。区別できないのは、
    // フックがユーザーの編集とまったく同じバイト列を復元した場合だけである。同一性の証拠は、両方の調査がコミットを
    // 解決できた場合にのみ信用する。
    const headAfter = await headState(cwd, env);
    const nowClean =
      (
        await runGit(
          cwd,
          ['status', '--porcelain', '--untracked-files=no'],
          env,
        ).catch(() => '?')
      ).trim() === '';
    const trackedAfter = await trackedDiff(cwd, env);
    const trackedDirtChanged =
      trackedBefore !== null &&
      trackedAfter !== null &&
      trackedBefore !== trackedAfter;
    const atTarget = await headAtCheckoutTarget(
      cwd,
      ref,
      headBefore,
      headAfter,
      env,
    );
    const identityChanged =
      headBefore.branch !== headAfter.branch ||
      headBefore.sha !== headAfter.sha;
    const identityTrusted = headBefore.sha !== '' && headAfter.sha !== '';
    if (
      atTarget &&
      ((identityTrusted && identityChanged) ||
        (wasDirty && (nowClean || trackedDirtChanged)))
    ) {
      await runGit(cwd, ['clean', '-fd'], env).catch(() => undefined);
      throw new GitCheckoutFailure(
        'checkout_failed',
        `${SWITCH_COMPLETED_FAILURE}:\n${gitDetail(err)}`,
      );
    }
    throw new GitCheckoutFailure(
      'checkout_failed',
      `cannot discard and switch:\n${gitDetail(err)}`,
    );
  }
  // The forced checkout overwrites untracked files in its way but leaves
  // other untracked residue behind; remove it (ignored files are kept).
  // 強制チェックアウトは邪魔になる未追跡ファイルは上書きするが、それ以外の未追跡の残留物は残す。それを削除する
  // （無視ファイルは保持される）。
  try {
    await runGit(cwd, ['clean', '-fd'], env);
  } catch (err) {
    throw new GitCheckoutFailure(
      'checkout_failed',
      `switched, but removing untracked files failed:\n${gitDetail(err)}`,
    );
  }
  return result;
}

// 【補足】変更を stash してからチェックアウトする（gitCheckout の stash 指定時）。手順:
// 1. 中断中の操作が無いことを確認 → pushAutoStash() で変更を stash（ラベルは checkout 用）
// 2. HEAD の状態を記録し、もう一度中断中操作を確認してから runCheckout()
// 3. 失敗時: HEAD が動いていれば（フックによる拒否など）stash は保持して報告、動いていなければ stash を復元して報告
// 4. 成功時: stash は自動では戻さず、結果に stashSha を付けて返す（新ブランチに旧ブランチの変更を適用するかはユーザーが判断）
async function stashCheckout(
  cwd: string,
  ref: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCheckoutResult> {
  await refuseCheckoutOperationInProgress(cwd, env);
  let stashed: string | undefined;
  try {
    stashed = await pushAutoStash(cwd, env, {
      action: 'checkout',
      label: CHECKOUT_AUTO_STASH_MESSAGE,
    });
  } catch (err) {
    throw asCheckoutFailure(err);
  }
  const headBefore = await headState(cwd, env);
  // The guard stays the last statement before the checkout: a merge parked
  // while the identity probe runs must still be refused. The push already
  // succeeded and the tree is clean, so the refusal must name the kept
  // entry — it is the only record of the user's changes.
  // ガードはチェックアウト直前の最後の文に置いたままにする: 同一性の調査中に中断された merge も拒否しなければならない。
  // push は既に成功しツリーはきれいなので、拒否のメッセージは保持したエントリを示す必要がある——それがユーザーの
  // 変更の唯一の記録だからである。
  try {
    await refuseCheckoutOperationInProgress(cwd, env);
  } catch (err) {
    if (stashed !== undefined) {
      // Name the entry ahead of the detail: the route bounds the
      // client-visible message. A raw probe failure is typed here too —
      // the entry exists and is the only record of the user's changes,
      // so it must reach the client even when the guard itself failed
      // untyped.
      // 詳細より先にエントリを示す: ルート側はクライアントに見せるメッセージの長さを制限している。生の調査失敗も
      // ここで型付けする——エントリは存在し、ユーザーの変更の唯一の記録なので、ガード自体が型無しで失敗した場合でも
      // クライアントに届かなければならない。
      const code =
        err instanceof GitCheckoutFailure ? err.code : 'checkout_failed';
      const detail = err instanceof Error ? err.message : String(err);
      throw new GitCheckoutFailure(
        code,
        `your local changes are kept in stash entry ${stashed}; ${detail}`,
        stashed,
      );
    }
    throw err;
  }
  let result: GitCheckoutResult;
  try {
    result = await runCheckout(cwd, ref, env);
  } catch (err) {
    const detail = gitDetail(err);
    // A post-checkout hook can refuse AFTER git moved HEAD. Restoring the
    // entry then would apply the old branch's changes onto the branch the
    // user just switched to (and a clean apply would drop the only record
    // of them), so keep the entry and report the completed switch instead.
    // Any HEAD move keeps the entry — unlike force, no destructive step
    // hangs on attributing the move to this call, and restoring onto a
    // moved HEAD is the hazard.
    //
    // 日本語
    // post-checkout フックは git が HEAD を動かした「後で」拒否することがある。そこでエントリを復元すると、旧ブランチの
    // 変更をユーザーが今切り替えたばかりのブランチに適用してしまう（しかも問題無く apply できると唯一の記録である
    // エントリが drop されてしまう）。そのためエントリは保持し、代わりに切り替えが完了したことを報告する。
    // HEAD がどう動いてもエントリは保持する——force の場合と違い、移動をこの呼び出しに帰属させることに依存する
    // 破壊的なステップは無く、動いた HEAD の上に復元することこそが危険だからである。
    const headAfter = await headState(cwd, env);
    if (
      headBefore.branch !== headAfter.branch ||
      headBefore.sha !== headAfter.sha
    ) {
      // Name the kept entry ahead of the git detail: the route bounds the
      // client-visible message, and the entry is the user's only record.
      // git の詳細より先に保持したエントリを示す: ルート側はクライアントに見せるメッセージを制限しており、
      // エントリはユーザーの唯一の記録だからである。
      throw new GitCheckoutFailure(
        'checkout_failed',
        stashed === undefined
          ? `${SWITCH_COMPLETED_FAILURE}:\n${detail}`
          : `${SWITCH_COMPLETED_FAILURE}; your local changes are kept in stash entry ${stashed}:\n${detail}`,
        stashed,
      );
    }
    if (stashed === undefined) {
      // Nothing to restore, but the checkout still failed under the stash
      // flow — report git's reason instead of re-offering the resolution.
      // 復元するものは無いが、stash フローの下でチェックアウトが失敗したことに変わりはない——解決策を再提示するのではなく
      // git の理由を報告する。
      throw new GitCheckoutFailure(
        'checkout_failed',
        `checkout failed:\n${detail}`,
      );
    }
    const restore = await restoreStash(cwd, stashed, env);
    // A non-empty notice on a successful restore means the entry survived
    // (the listing or drop failed, or a displaced entry was stored back):
    // report its SHA whenever it is still on the stack, not only when the
    // apply itself failed.
    // 復元に成功しても通知が空でなければ、エントリは残っている（一覧取得や drop に失敗した、または押し出された
    // エントリを書き戻した）。apply 自体が失敗した場合に限らず、スタックにまだ残っているなら常にその SHA を報告する。
    const entryKept = !restore.restored || restore.output !== '';
    throw new GitCheckoutFailure(
      'checkout_failed',
      restore.restored
        ? `checkout failed; your local changes were restored${restore.output ? ` (${restore.output})` : ''}:\n${detail}`
        : `checkout failed and your local changes could not be restored automatically; they are kept in stash entry ${stashed}:\n${restore.output}\n${detail}`,
      entryKept ? stashed : undefined,
    );
  }
  // The entry is kept: restoring the old branch's changes onto the new one
  // is the user's call, not a side effect of switching.
  // エントリは保持する: 旧ブランチの変更を新ブランチに復元するかはユーザーが決めることであり、切り替えの副作用ではない。
  return stashed === undefined ? result : { ...result, stashSha: stashed };
}

// 【補足】コミット結果（作成したコミットの短縮 SHA と件名）。
export interface GitCommitResult {
  sha: string;
  subject: string;
}

/**
 * Commit changes. With `all: true`, stages every change in the working tree
 * (including untracked files) via `git add -A` before committing, so the
 * commit matches what the UI displays.
 *
 * 日本語
 * 変更をコミットする。`all: true` の場合は、コミット前に `git add -A` で作業ツリーのすべての変更
 * （未追跡ファイルを含む）をステージし、コミット内容が UI の表示と一致するようにする。
 * 【補足】all 指定時は `git write-tree` で現在のインデックスをツリーオブジェクトとして保存しておき、コミットが失敗したら
 * （pre-commit フックの拒否など）`git read-tree` でステージング状態を元に戻す。
 * 呼び出し元: packages/cli/src/serve/routes/workspace-git-branches.ts のコミットルート。
 */
export async function gitCommit(
  cwd: string,
  message: string,
  opts?: { all?: boolean },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitCommitResult> {
  // Snapshot the index before `git add -A` so a failed commit (e.g. a
  // rejecting pre-commit hook) can restore the user's original staging
  // instead of leaving the whole working tree staged.
  // `git add -A` の前にインデックスのスナップショットを取り、コミットが失敗した場合（例: pre-commit フックによる拒否）に
  // 作業ツリー全体がステージされたまま残るのではなく、ユーザーの元のステージング状態を復元できるようにする。
  let savedIndex: string | null = null;
  if (opts?.all) {
    const tree = (
      await runGit(cwd, ['write-tree'], env).catch(() => '')
    ).trim();
    if (tree) {
      savedIndex = tree;
    } else {
      // write-tree fails on an unmerged index; add -A would destroy the
      // conflict state with no way to roll back.
      // write-tree は未マージ（衝突中）のインデックスでは失敗する。そこで add -A すると、ロールバックの手段が無いまま
      // 衝突状態を壊してしまう。
      const unmerged = (
        await runGit(cwd, ['ls-files', '--unmerged'], env)
      ).trim();
      if (unmerged) {
        throw new Error(
          'cannot stage all changes: unresolved merge conflicts in the index',
        );
      }
      throw new Error(
        'cannot stage all changes: failed to snapshot index (write-tree failed)',
      );
    }
  }
  try {
    if (opts?.all) {
      await runGit(cwd, ['add', '-A'], env);
    }
    await runGit(cwd, ['commit', '-m', message], env);
  } catch (err) {
    if (savedIndex) {
      await runGit(cwd, ['read-tree', savedIndex], env).catch((rollbackErr) => {
        // A failed rollback leaves the whole `add -A` result staged; surface
        // it so the stale index can be diagnosed instead of failing silently.
        // ロールバックに失敗すると `add -A` の結果全体がステージされたまま残る。黙って失敗するのではなく、
        // 古いインデックスを診断できるように表に出す。
        // eslint-disable-next-line no-console
        console.error('git index rollback failed:', rollbackErr);
      });
    }
    throw err;
  }
  const sha = (await runGit(cwd, ['rev-parse', '--short', 'HEAD'], env)).trim();
  const subject = (await runGit(cwd, ['log', '-1', '--format=%s'], env)).trim();
  return { sha, subject };
}
