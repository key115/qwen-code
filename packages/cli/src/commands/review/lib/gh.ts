/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Thin wrapper around the GitHub CLI (`gh`) for the `qwen review`
// subcommands. All callers go through `execFileSync` (no shell) so quoting
// and escaping is consistent across macOS, Linux, and Windows.
// qwen review のサブコマンドが使う GitHub CLI（gh）の薄いラッパー。
// 全呼び出しがシェルを使わず execFileSync を通るため、macOS、Linux、Windows で引用符やエスケープの扱いが揃う。

// 【補足】このファイルの役割: `gh` コマンドを子プロセスとして同期実行し、GitHub API の読み書きを行う共通ラッパー。
// - 主な呼び出し元: packages/cli/src/commands/review/submit.ts（レビュー投稿）、fetch-diff.ts（PR 差分取得）、
//   presubmit.ts、match-remote.ts、cleanup.ts、watch-repo.ts、meta.ts、agent-prompt.ts など。
// - 提供機能: 一時エラーの再試行（gh / ghRaw / ghWithInputRetried）、非冪等な書き込み（ghWithInput）、
//   JSON / ページング / NDJSON の解析（ghApi / ghApiAll / ghApiAllNested / parseNdjson）、
//   GitHub Enterprise 向けのホスト切り替え（setGhHost / resolveGhHost / ghEnv）、認証確認（ensureAuthenticated）。
// 【補足】execFileSync は Node.js の同期 API で、終了するまでイベントループをブロックする（Java の
// ProcessBuilder#start + waitFor に近い）。シェルを経由しないので引数のインジェクションが起きにくい。

import { execFileSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// Transient-error retry
// ---------------------------------------------------------------------------
// 一時エラー時の再試行。

// 【補足】再試行は最大 2 回、待ち時間は 3 秒 → 6 秒の線形増加（attempt + 1 倍）。
// `3_000` の `_` は数値リテラルの区切り（Java の 3_000 と同じ）。
const MAX_RETRIES = 2;
const BASE_DELAY_MS = 3_000;

/** Block the current thread without burning CPU (no busy-wait). */
// ビジーループで CPU を消費せずに現在のスレッドを待機させる。
// 【補足】Atomics.wait は本来ワーカー間同期用の API だが、誰も通知しない共有メモリで待つことで
// 「指定ミリ秒だけ同期的に眠る」用途に流用している（Node.js には Thread.sleep 相当の同期 API がないため）。
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const TRANSIENT_RE =
  /HTTP 5\d{2}|server is currently unavailable|service unavailable|bad gateway|internal server error/i;

// 【補足】一時エラー（5xx 系・サービス利用不可）の判定。execFileSync が投げる例外には子プロセスの
// stderr が付くので、その文字列とエラーメッセージの両方を TRANSIENT_RE で調べる。
// `err: unknown` は Java の Object に近く、使う前に型ガード（typeof / instanceof）で絞り込む必要がある。
export function isTransientGhError(err: unknown): boolean {
  const stderr =
    typeof (err as { stderr?: unknown }).stderr === 'string'
      ? ((err as { stderr: string }).stderr as string)
      : '';
  const msg = err instanceof Error ? err.message : '';
  return TRANSIENT_RE.test(stderr) || TRANSIENT_RE.test(msg);
}

/**
 * `execFileSync('gh', …)` with automatic retry on transient GitHub errors
 * (HTTP 5xx / "server is currently unavailable"). Non-transient failures
 * throw immediately.
 */
// execFileSync で gh を呼び、一時的な GitHub エラー（HTTP 5xx やサーバー利用不可）だけを自動で再試行する。
// その他の失敗はすぐに例外にする。
function execGhWithRetry(
  args: string[],
  options: { input?: string; mode?: 'default' | 'bytes' },
): string {
  const mode = options.mode ?? 'default';
  const execOptions: Parameters<typeof execFileSync>[2] = {
    // 'buffer' for the bytes mode: decoding as utf8 would replace any
    // invalid sequence with U+FFFD before we ever see it.
    // バイトモードでは buffer を使う。
    // utf8 で復号すると、不正なバイト列を呼び出し側が受け取る前に U+FFFD に置換してしまう。
    encoding: mode === 'bytes' ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: ghEnv(),
    ...(options.input !== undefined ? { input: options.input } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const out = execFileSync('gh', args, execOptions);
      if (mode === 'bytes') {
        // Byte fidelity end to end: latin1 maps each byte 1:1 onto a char
        // code, so a diff of a Latin-1/Shift-JIS file survives intact (and
        // fetch-diff writes it back with the same encoding). In a diff of a
        // CRLF file the `\r` before git's line-terminating `\n` is blob
        // CONTENT, and a trailing whitespace-only context line is part of
        // the last hunk — nothing may be trimmed or rewritten.
        // 最後まで元のバイトを保つ。
        // latin1 は1バイトを1文字コードに対応させるので、Latin-1 や Shift-JIS の差分も同じ符号化方式で fetch-diff が書き戻せる。
        // CRLF のファイルでは Git の行末 LF の前の CR も blob の内容であり、最後のハンクの空白だけの文脈行も含め、末尾の除去や書き換えを行ってはいけない。
        return (out as unknown as Buffer).toString('latin1');
      }
      return (out as string).replace(/\r\n/g, '\n').trim();
    } catch (err) {
      if (attempt < MAX_RETRIES && isTransientGhError(err)) {
        const delay = BASE_DELAY_MS * (attempt + 1);
        process.stderr.write(
          `gh transient error (attempt ${attempt + 1}/${MAX_RETRIES}), retrying in ${delay}ms…\n`,
        );
        sleepSync(delay);
        continue;
      }
      throw err;
    }
  }
}

let ghHost: string | undefined;

// First char must be alphanumeric: without it the class admits flag-shaped
// values like `--help`/`-x`, which are interpolated into CLI invocations
// downstream and misparsed as options (measured: a tampered plan carrying
// host "--help" turned the welded issue-context call into a help print).
// 先頭文字は英数字に限る。
// そうしないと `--help` や `-x` のようなフラグ形の値まで許してしまい、後段の CLI 呼び出しに埋め込まれたときにオプションとして誤解釈される。
// 実測では、改ざんされた計画にホスト "--help" が入っていたため、組み込まれた issue-context の呼び出しがヘルプ表示に変わった。
export const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/;

// A leading dash makes the value flag-shaped on the command line
// (`--repo -evil/repo` misparses as flags). Only the OWNER half bans it:
// GitHub owners cannot start with a hyphen, but REPO names can (real repo
// `yezhaodan/-Git` has existed since 2018) — banning it on the repo half
// would make real repositories unreviewable for zero protection.
// 先頭ハイフンはコマンドラインでフラグと解釈され得る。
// 禁止するのは所有者の部分だけ。
// GitHub の所有者名はハイフンで始められないが、リポジトリ名には2018年から存在する実例があり、そちらまで禁止しても安全性は変わらず実在のリポジトリをレビューできなくなる。
const OWNER_SEGMENT = /^(?!-)[A-Za-z0-9._-]+$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * `owner/repo` — the owner half may not start with a dash and neither half
 * may be a dot segment.
 *
 * The character class alone admits `../repo`, `owner/..` and `./repo`: `.`
 * and `..` are made of legal characters and mean something else entirely
 * once they reach a URL path. One home for the rule — submit's --repo
 * check and compose-review's plan identity both build API/anchor URLs
 * from it, and a hardening that lands in only one of them leaves the
 * other URL-building site on the stale rule.
 */
// owner/repo の所有者部分はハイフンで始められず、どちらの部分もドットセグメントにできない。
// ピリオド自体は使用できても、単独・2個のパス要素は URL で異なる意味を持つ。
// この規則を一元化し、ともに API やアンカー URL を作る submit の --repo 検査と compose-review の計画識別が別々の規則を使うのを防ぐ。
export function isOwnerRepo(repo: string): boolean {
  const [owner, repoName] = repo.split('/');
  return (
    repo.split('/').length === 2 &&
    OWNER_SEGMENT.test(owner) &&
    REPO_SEGMENT.test(repoName) &&
    owner !== '.' &&
    owner !== '..' &&
    repoName !== '.' &&
    repoName !== '..'
  );
}

/**
 * Route every subsequent `gh` invocation in this process at a GitHub host
 * other than github.com (GitHub Enterprise). The subcommands thread their
 * `--host` option here before making any call, so host targeting is code,
 * not a prose instruction the orchestrating model must remember per call —
 * a dropped host silently reads from and posts to github.com's same-named
 * `owner/repo`.
 *
 * `undefined` (or `''`) restores the default: no `GH_HOST` key is added, so an
 * operator-exported GH_HOST still reaches the child. {@link ghEnv} neutralises
 * forced colour/TTY on every spawn regardless of the host.
 */
// GitHub Enterprise を使うため、以降のプロセス内の gh 呼び出し先を指定する。
// 各サブコマンドが呼び出し前に --host を渡すので、モデルが毎回指定を覚える必要がない。
// 省略すると github.com の同名リポジトリから読んだり、そこに投稿したりしかねない。
// undefined または空文字列で既定に戻すと GH_HOST は追加されず、運用者が設定済みの値は子に届く。
// ghEnv はホストにかかわらず色と TTY の強制を無効にする。
export function setGhHost(host: string | undefined): void {
  // Trim once here so every caller is consistent — `resolveGhHost` trims
  // too, and a raw `'ghe.corp '` must not fail validation where the
  // resolved form would pass. Only genuinely-absent input resets: a
  // non-empty all-whitespace value is a validation error, not a silent
  // "restore default" (a scripted `--host "$EMPTY_VAR"` must not silently
  // retarget every call at github.com).
  // ここで一度余白を取り除き、同様に処理する resolveGhHost とすべての呼び出し元で表記の扱いを揃える。
  // 末尾に空白のある有効なホストを拒否しない。
  // 既定に戻すのは指定がない場合だけで、空白文字だけの値は検証エラーにする。
  // スクリプトで渡した値の問題により全呼び出しが黙って github.com に向かわないようにする。
  if (host === undefined || host === '') {
    ghHost = undefined;
    return;
  }
  const trimmed = host.trim();
  if (!HOSTNAME_RE.test(trimmed)) {
    throw new TypeError(
      `--host must be a hostname (optionally :port), got ${JSON.stringify(host)}`,
    );
  }
  ghHost = trimmed;
}

/**
 * The host `gh` calls are currently routed at, or `undefined` for the
 * default (github.com / an operator-exported GH_HOST). Lets a caller that
 * overrides the host for a scoped block save and restore the prior value
 * instead of leaking the override into module state.
 */
// 現在の gh の接続先ホストを返す。
// 既定では undefined で、github.com または運用者が設定した GH_HOST を使う。
// 一定範囲だけ変更する呼び出し元が以前の値を保存・復元し、モジュールの状態に変更を残さずに済む。
export function getGhHost(): string | undefined {
  return ghHost;
}

/**
 * The effective GitHub host for a command invocation: an explicit `--host`
 * flag wins, else an operator-exported GH_HOST, else `undefined` — the
 * caller applies its own default (`gh`'s github.com, or the matcher's
 * comparison host). Every call site that needs the effective host as a
 * value — the matcher and the two write-side authorisation gates —
 * resolves through this one helper so they cannot disagree; routing
 * sites go through `setGhHost` and inherit an operator-exported GH_HOST
 * via the child env.
 *
 * `|| undefined`, not `??`: an exported-but-empty GH_HOST ("" survives
 * `??`, being non-nullish) must read as "no host", not as a host named ""
 * that fails every comparison. The flag branch normalises the same way:
 * yargs delivers `''` for a bare `--host`, and `setGhHost('')` documents
 * empty as "restore default", so an empty flag falls through to the env.
 * A NON-EMPTY all-whitespace flag is different: it is returned as `''`
 * (it does NOT fall through to the env), so callers that validate the raw
 * flag via setGhHost see a real value and the documented TypeError fires,
 * instead of the flag silently retargeting a write at the env/default host.
 */
// 実効ホストは明示の --host、運用者が設定した GH_HOST、undefined の順に解決し、未指定なら呼び出し元が gh の github.com や照合用ホストなどの既定値を使う。
// 照合と書き込み側の2つの認可チェックが食い違わないよう同じヘルパーを使う。
// 接続先設定は setGhHost を経て、環境の GH_HOST は子に継承される。
// 空の環境値も未指定と扱うため、null と undefined だけを調べる演算子は使わない。
// 値なしの --host で yargs が返す空文字列も既定に戻す指定なので環境値に進む。
// 一方、空白文字を含む空でないフラグは空文字列として返し、環境値に切り替えない。
// 生の値を検証する setGhHost が仕様どおり TypeError を出し、意図しないホストに書き込むのを防ぐ。
export function resolveGhHost(
  flagHost: string | undefined,
): string | undefined {
  return (
    (flagHost === undefined || flagHost === '' ? undefined : flagHost.trim()) ??
    (process.env['GH_HOST']?.trim() || undefined)
  );
}

/**
 * The canonical spelling of a GitHub host for URL BUILDING: lowercase, the
 * implicit `:443` dropped (leading zeros included), one trailing dot (FQDN
 * form) dropped, and `www.github.com` folded onto `github.com`. A
 * NON-default port SURVIVES — a GHE instance on :8443 serves its pages
 * there, and stripping it would 404 the link. One home for every PR-page
 * builder (compose-review's comment anchors and the reader's composeUrl),
 * so a host-spelling change lands in one file and one review run can never
 * print two textual spellings of the same PR page.
 */
// URL 構築時の GitHub ホストは小文字に揃え、先行ゼロの有無にかかわらず既定ポート443を除き、完全修飾名の末尾のピリオドを1つ落とし、www.github.com を github.com に揃える。
// 8443 などの非既定ポートの GHE ではそのポートが必要で、除けばリンクが404になる。
// PR ページの URL を作る全箇所で共有し、同じレビュー内で同じページの表記が割れないようにする。
export function normalizeGhHostForUrl(host: string): string {
  return host
    .toLowerCase()
    .replace(/:0*443$/, '')
    .replace(/\.$/, '')
    .replace(/^www\.github\.com$/, 'github.com');
}

/**
 * Environment for `gh` child processes: the inherited env with forced colour
 * and TTY emulation turned off, plus GH_HOST when a host is set.
 *
 * Every `gh` read in this module is machine-read — `JSON.parse` in
 * {@link ghApi}/{@link ghApiAll}, line-split NDJSON in {@link parseNdjson},
 * byte-exact diff text in {@link ghRaw} — so an operator who exports
 * `CLICOLOR_FORCE=1` or `GH_FORCE_TTY=1` corrupts the payload instead of
 * decorating it. Measured on gh 2.97.0 with a piped stdout: forced colour
 * interleaves SGR escapes BETWEEN tokens and switches `--jq '.[]'` from one
 * JSON value per line to pretty-printed multi-line, so the per-line decode
 * meets a bare `{` and either throws (strict) or drops the record, and
 * `gh pr diff` carries the escapes into the bytes platform/github.ts stores.
 * One rule at the spawn covers every read; stripping escapes afterwards could
 * not, because the line framing is already gone.
 *
 * `NO_COLOR=1` is not sufficient — gh lets `CLICOLOR_FORCE=1` win over it —
 * and `GH_FORCE_TTY=0` is not sufficient either, because gh reads ANY
 * non-empty value as "pretend a TTY" (`GH_FORCE_TTY=0` still colourised). So
 * the first is pinned to '0' and the second is deleted.
 */
// gh の子には継承環境を渡し、色の強制と TTY エミュレーションを無効にし、指定されたときだけ GH_HOST を加える。
// JSON、1行ずつの NDJSON、バイト単位の差分など、ここの出力はすべて機械が読む。
// gh 2.97.0 でパイプに色を強制すると、トークン間に SGR が入るうえ、jq の1行1値が複数行の整形出力に変わる。
// 行ごとの復号は例外を投げるかレコードを落とし、差分は制御コードを含むまま保存される。
// 後からエスケープを外しても行構造は戻らないため、起動時に一律に対処する。
// CLICOLOR_FORCE=1 は NO_COLOR に優先するので前者を0に固定し、GH_FORCE_TTY は0でも有効とみなされるので削除する。
// 【補足】`{ ...process.env, CLICOLOR_FORCE: '0' }` はスプレッド構文による浅いコピー＋上書き。
// 親プロセスの環境変数（process.env）自体は変更せず、子プロセス用の新しいオブジェクトを作る。
export function ghEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CLICOLOR_FORCE: '0' };
  delete env['GH_FORCE_TTY'];
  if (ghHost) env['GH_HOST'] = ghHost;
  return env;
}

/**
 * Run `gh` with args. Returns stdout, trimmed and CRLF-normalised.
 * Retries automatically on transient GitHub errors (HTTP 5xx).
 *
 * `maxBuffer` is raised well past Node's 1 MiB default: paginated fetches
 * on comment-heavy PRs routinely exceed it, and the resulting ENOBUFS kills
 * the subcommand mid-review (observed twice on a 43-file PR whose comments
 * crossed the megabyte). 64 MiB is far above any real PR payload while
 * still bounding a runaway response.
 */
// 引数を指定して gh を実行し、標準出力の前後の余白と改行形式を整えて返す。
// GitHub の一時的な5xxでは自動再試行する。
// コメントの多い PR の複数ページ取得は Node の既定1 MiB を超えることがあり、43ファイルの実例で ENOBUFS により2度レビューが中断した。
// maxBuffer を64 MiB に広げ、実用上十分な容量と異常応答の上限を両立する。
export function gh(...args: string[]): string {
  return execGhWithRetry(args, {});
}

/**
 * Same transport with the bytes UNTOUCHED — runs with encoding 'buffer' and
 * decodes latin1 (1:1 byte→char), so no invalid-UTF-8 byte is lost to U+FFFD
 * and nothing is trimmed or CRLF-rewritten. For payloads whose bytes are
 * content: a PR diff (source files may be Latin-1/Shift-JIS, and in a CRLF
 * file the `\r` is blob content). The caller writes it back with latin1.
 */
// 同じ呼び出しで出力バイトを保持する。
// buffer として受け取り latin1 で1バイトずつ文字に対応させ、UTF-8 として不正なバイトの置換、余白の削除、CRLF の変換を防ぐ。
// Latin-1 や Shift-JIS のソース、CR が実データである CRLF の差分などに使い、呼び出し元も latin1 で書き戻す。
export function ghRaw(...args: string[]): string {
  return execGhWithRetry(args, { mode: 'bytes' });
}

/**
 * Run `gh` with `input` on its stdin, WITH the same transient-error retry as
 * `gh()` — for callers whose input-carrying writes are idempotent
 * (publish-assets: content-hashed PUTs, a ref create whose duplicate is
 * caught). Non-idempotent writes use `ghWithInput` below.
 */
// 標準入力に input を渡して gh を実行し、gh() と同じく一時エラーで再試行する。
// 内容ハッシュ付きの PUT や重複時の処理がある参照作成など、同じ書き込みを繰り返せる場合に使う。
// 冪等でない書き込みは後述の ghWithInput を使う。
export function ghWithInputRetried(input: string, ...args: string[]): string {
  return execGhWithRetry(args, { input });
}

/**
 * Run `gh` with `input` on its stdin. Returns stdout, trimmed.
 *
 * Unlike `gh()`, this does NOT retry on transient errors: `submit.ts` POSTs
 * a review, which is not idempotent — a retry after a proxy-level 502/503
 * could duplicate the review if GitHub already processed the original
 * request. A caller whose input-carrying write IS idempotent (publish-assets:
 * content-hashed PUTs, a ref create whose duplicate is caught) uses
 * `ghWithInputRetried` above, which shares `gh()`'s transient-error retry.
 *
 * Exists so a caller can send bytes it already holds in memory instead of a
 * pathname `gh` would re-open. Passing `--input <file>` re-reads the file at
 * call time, so a swap or truncation between validating that file and posting it
 * sends GitHub something other than what passed validation — a review the author
 * did not write, or a 422. Sending the validated bytes over stdin (`--input -`)
 * closes that window: the bytes checked are the bytes posted.
 */
// 標準入力に input を渡して gh を実行し、前後の余白を除いた標準出力を返す。
// submit.ts のレビュー投稿は冪等でなく、元の要求を処理済みでもプロキシが502・503を返し得るので、自動再試行すると二重投稿になる。
// 冪等な書き込みには上の ghWithInputRetried を使う。
// パスを渡して gh に再読込させず、呼び出し元が検証したメモリ上のバイトをそのまま送れるようにする。
// ファイルを検証してから送るまでに差し替えや切り詰めがあれば、意図しないレビューや422の原因になる。
// 標準入力から送れば検証済みの内容と投稿内容が一致する。
export function ghWithInput(input: string, ...args: string[]): string {
  return (
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: ghEnv(),
      input,
    }) as string
  )
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * Run `gh api <path>` (optionally with `--jq <expr>`) and JSON-parse the
 * result. Returns null when the response is empty (e.g. 204 / no content).
 */
// gh api を指定パスで実行し、必要に応じて jq 式を渡して、結果を JSON として解析する。
// 204 などで本文がなければ null を返す。
export function ghApi(path: string, jq?: string): unknown {
  const args = ['api', path];
  if (jq) args.push('--jq', jq);
  const out = gh(...args);
  return out ? JSON.parse(out) : null;
}

/**
 * Run `gh api --paginate <path>` and JSON-parse the merged result.
 *
 * Use this for endpoints that return arrays and may have more than 30
 * (the default `per_page`) entries — PR `/comments`, `/issues/{n}/comments`,
 * `/reviews`, etc.
 *
 * **Why a single `JSON.parse` is correct on multi-page output (a recurring
 * review question):** for a TOP-LEVEL JSON array `gh --paginate` MERGES the
 * pages into one array — it does NOT emit one array per page. So the output
 * is a single well-formed array and `JSON.parse` recovers the full set. The
 * per-page-concatenation failure mode (`}{` / `][` between pages that would
 * throw) only happens for endpoints whose array is NESTED under a key (e.g.
 * `check-runs`), and those go through {@link ghApiAllNested} with
 * `--jq '.<key>[]'` + NDJSON parsing precisely because `--paginate` can't
 * merge them. Verified empirically on a 4-page (`per_page=30`, 97-comment)
 * `pulls/{n}/comments` response: zero `][` markers, one array, clean parse.
 *
 * Returns `[]` for empty responses or non-array payloads (defensive — the
 * endpoint may legitimately return an object on a 4xx-style 200, e.g. an
 * error envelope).
 */
// 配列を返し既定の1ページ30件を超え得る、PR や issue のコメント、レビューなどのエンドポイントを複数ページにわたって読む。
// 最上位が配列なら gh --paginate 自体が全ページを1つの整形式の配列にまとめるので JSON.parse は1回でよい。
// ページ境界でオブジェクトが連結されるのは、check-runs などキーの下に配列がある場合で、そちらは ghApiAllNested と jq による要素展開、NDJSON 解析を使う。
// 97コメントを30件ずつ4ページで取得して配列が1つであることを実測した。
// 空の応答や、200でもエラー内容のオブジェクトなど配列以外の応答なら空配列を返す。
export function ghApiAll(path: string): unknown[] {
  const out = gh('api', '--paginate', path);
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * Paginate an endpoint whose array is nested under a key, e.g.
 * `check-runs` → `{ total_count, check_runs: [...] }`.
 *
 * A plain `ghApiAll` cannot be used here: `--paginate` alone concatenates the
 * raw per-page objects, so `JSON.parse` sees `}{ ` between pages and throws. On
 * a commit with more than 30 check runs (a busy CI matrix — one real head had
 * 508) the un-paginated call silently saw only the first page, which could hide
 * a failing or skipped run behind the cut and let a review approve past it.
 *
 * `--paginate --jq '.<key>[]'` applies the jq to every page and streams each
 * element as a newline-delimited JSON value (NDJSON), so the result is parsed
 * line by line rather than as one array. (`gh api` has no `--slurp`.)
 *
 * `strict` parsing here: a check-runs snapshot feeds CI classification, and
 * dropping a malformed line could hide a *failing* run — the same fail-open the
 * pagination fix closed, reintroduced by lenient parsing. A parse failure
 * throws.
 */
// check-runs のようにキー配下の配列を複数ページから取り出す。
// 通常の ghApiAll では各ページのオブジェクトが続いて JSON.parse できない。
// 最初のページだけでは、30件を超える CI でその先の失敗・スキップを見逃し、誤って承認できてしまう。
// 実例では508件あった。
// 全ページに jq を適用して各要素を NDJSON の1行として受け取り、行単位で解析する。
// gh api に --slurp はない。
// 不正な行を落として失敗した実行を隠さないよう、CI の判定に使うこの解析は厳密にし、解析失敗は例外にする。
export function ghApiAllNested(path: string, key: string): unknown[] {
  return parseNdjson(gh('api', '--paginate', path, '--jq', `.${key}[]`), {
    strict: true,
  });
}

/**
 * Parse the newline-delimited JSON that `gh --paginate --jq '.x[]'` streams:
 * one JSON value per non-blank line. Split out and exported so the parse is
 * unit-testable without spawning `gh` (the spawn is covered by the commands'
 * own runs, per this module's testing note above).
 *
 * `strict` (default) throws on any non-JSON line — correct when a dropped
 * record would change a safety-relevant answer (e.g. hiding a failing check
 * run). Non-strict skips a stray line, for the rare caller that genuinely
 * expects interleaved human-readable notices and can tolerate a lost record.
 */
// gh のページごとの jq 出力を解析し、空行を除いて1行を1つの JSON 値として読む。
// gh を起動せず解析を単体テストできるよう切り出して公開する。
// 起動自体は各コマンドの実行で確認する。
// 既定の厳密モードは非 JSON の行で例外を投げ、失敗チェックを落とすなど判定に影響する欠落を防ぐ。
// 人向けの通知が混在すると分かり、レコード欠落も許容できる限られた呼び出し元だけが、緩い解析でその行を読み飛ばす。
export function parseNdjson(
  out: string,
  opts: { strict?: boolean } = {},
): unknown[] {
  // 【補足】`??` は null/undefined のときだけ右辺を使う演算子。strict を省略すると true（厳密）になる。
  const strict = opts.strict ?? true;
  if (!out) return [];
  const values: unknown[] = [];
  for (const line of out.split('\n')) {
    if (line.trim().length === 0) continue;
    if (strict) {
      values.push(JSON.parse(line));
      continue;
    }
    try {
      values.push(JSON.parse(line));
    } catch {
      // not a JSON record; ignore
      // JSON レコードではない行を読み飛ばす。
    }
  }
  return values;
}

/** Login of the currently authenticated GitHub user. */
// 現在 GitHub で認証されているユーザーのログイン名。
export function currentUser(): string {
  return gh('api', 'user', '--jq', '.login');
}

/**
 * Verify `gh` is installed and authenticated. Throws a clear error if not —
 * subcommands call this first so missing-auth failures don't show up as
 * cryptic 401s mid-run.
 *
 * Retries once after a short delay: the OS keyring can transiently fail to
 * unlock (observed on macOS when the keyring prompt races with process
 * startup), and a single retry avoids a spurious "not authenticated" abort
 * that forces the orchestrating model to debug and re-run the subcommand.
 */
// gh が導入済みで認証されていることを確認し、不足時は明確なエラーを出す。
// サブコマンドの先頭で呼び、途中で分かりにくい401にならないようにする。
// macOS のプロセス起動とキーチェーンのプロンプトが競合するなど、OS のキーリングの解錠は一時的に失敗することがある。
// 短く待って1回再試行し、未認証と誤判定して調査やサブコマンドの再実行が必要になるのを防ぐ。
export function ensureAuthenticated(): void {
  for (let attempt = 0; ; attempt++) {
    try {
      execFileSync('gh', ['auth', 'status'], { stdio: 'pipe', env: ghEnv() });
      return;
    } catch (err) {
      // 【補足】ENOENT は gh コマンド自体が見つからない（未インストール）場合なので再試行しない。
      if (attempt === 0 && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
        sleepSync(2_000);
        continue;
      }
      throw new Error(
        'gh CLI is not authenticated. Run `gh auth login` and retry.',
      );
    }
  }
}
