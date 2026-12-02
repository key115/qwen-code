/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Thin wrapper around `git` for the `qwen review` subcommands. Same
// `execFileSync` pattern as `lib/gh.ts` so quoting / escaping is consistent
// across platforms.
// qwen review のサブコマンドが使う git の薄いラッパー。
// lib/gh.ts と同じく execFileSync を使うので、引用符やエスケープの扱いがプラットフォーム間で揃う。

// 【補足】このファイルの役割: git コマンドの同期実行ヘルパー群と、レビュー用ワークツリーの解放処理。
// - 主な呼び出し元: packages/cli/src/commands/review/capture-local.ts、fetch-pr.ts、submit.ts、cleanup.ts、
//   run.ts、fix-delta.ts、repo-context.ts、lib/file-verdicts.ts（gitRaw）など多数。
// - 安全対策の柱:
//   1. 環境変数のサニタイズ（sanitizedGitEnv: GIT_DIR / GIT_CONFIG_* などの注入を防ぐ）と GIT_TERMINAL_PROMPT=0、120 秒のタイムアウト
//   2. 起動ディレクトリの検査（launchDirRefusal）: レビュー用一時ディレクトリ内の改ざんされた `.git` ポインタ経由で
//      別リポジトリを操作させない
//   3. 出力の扱い分け: テキスト用（git: CRLF→LF・trim）とバイト用（gitRaw / gitWithInputRaw: 無加工）
// - releaseWorktree は「決して例外を投げない」契約で、結果オブジェクトで成否と理由を返す。

import { execFileSync, spawnSync } from 'node:child_process';
import {
  insideReviewTmpLexically,
  redirectedAncestor,
  sanitizedGitEnv,
  untrustedRepositoryFrom,
} from './worktree.js';
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** Deadline for a single `git` invocation. Generous; a hang must still end. */
// 1 回の git 呼び出しの期限。余裕を持たせているが、ハングした場合も必ず終わらせる。
export const GIT_TIMEOUT_MS = 120_000;

/**
 * Options every wrapper shares, **read fresh on every call**.
 *
 * `git fetch` is a network operation, and on a headless machine a missing
 * credential turns into a terminal prompt that never gets an answer. Without a
 * deadline and `GIT_TERMINAL_PROMPT=0` the process waits forever with no output
 * — indistinguishable from a deadlock.
 *
 * A module-level constant would snapshot `process.env` at **import** time, and
 * an importer cannot set an environment variable before that: the import is
 * hoisted above every statement in the file. That made the integration fixtures'
 * `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_NOSYSTEM` isolation a no-op — the suite that
 * exists to prove a hostile developer config cannot reach the capture was
 * running with the developer's config the whole time, and the "fix" for it was
 * a comment. Read the environment when git is actually run.
 */
// すべてのラッパーが共有するオプション。呼び出しのたびに新しく読み直す。
// git fetch はネットワーク操作であり、ヘッドレス環境では認証情報がないと、誰も答えない端末プロンプトになる。
// 期限と GIT_TERMINAL_PROMPT=0 がなければ、プロセスは何も出力せず永遠に待ち、デッドロックと区別できない。
// モジュールレベルの定数にすると process.env を import 時点で固定してしまう。
// import は ESM ではファイル内のすべての文より先に巻き上げられるため、取り込む側がそれより前に環境変数を設定することはできない。
// そのせいで統合テストのフィクスチャによる GIT_CONFIG_GLOBAL / GIT_CONFIG_NOSYSTEM の隔離が効いていなかった。
// 悪意ある開発者設定が取得処理に届かないことを証明するためのテストが、ずっと開発者の設定で動いており、その「修正」はコメントだけだった。
// そこで git を実際に実行する時点で環境を読む。
function gitOpts() {
  return {
    timeout: GIT_TIMEOUT_MS,
    // `sanitizedGitEnv`, not `process.env`: an exported `GIT_DIR` redirects
    // discovery for every command here at once — `releaseWorktree`'s
    // `worktree remove --force` included, which is a delete — and the
    // `GIT_CONFIG_*` family injects config the same way. The disposable-tree
    // commands were given this treatment first; these run against the user's
    // own repository, so they need it more, not less.
    // process.env ではなく sanitizedGitEnv を使う。
    // GIT_DIR が設定されていると、ここでのすべてのコマンドのリポジトリ探索が一度に別の場所へ向く。
    // 削除操作である releaseWorktree の `worktree remove --force` も例外ではなく、GIT_CONFIG_* 系も同じように設定を注入できる。
    // 使い捨てツリー向けのコマンドが先にこの対策を受けたが、こちらは利用者自身のリポジトリに対して動くので、なおさら必要である。
    env: { ...sanitizedGitEnv(), GIT_TERMINAL_PROMPT: '0' },
  };
}

/**
 * The launch directory, judged once per directory this process runs git from.
 *
 * Every wrapper below runs git with NO `cwd`, so each one discovers its
 * repository from `process.cwd()` — and in the nested geometry `mountRootFor`
 * documents, that directory is a review worktree inside the OUTER review's
 * read-write mount, where the reviewed code can rewrite the `.git` pointer git
 * follows. What the individual commands then do through it is not a short list:
 * `fetch` loads the plant's transport config, `diff` refreshes the index and
 * honours `diff.<driver>.command`, `show <base>:<path>` hands back the plant's
 * content as this review's own rules, `remote get-url` names where a submission
 * goes. Gating those command by command is how this class kept re-opening, so
 * the question is asked HERE, at the four functions every one of them goes
 * through.
 *
 * A `-C <tree>` argument does not change the answer's relevance: that scopes
 * the command to another tree, and THAT tree's pointer is the subject of
 * `untrustedGitfile`, which its callers ask separately. This one is only ever
 * about where the process stands.
 *
 * Only the NEGATIVE is memoized, and only where repeating it costs nothing:
 * outside a review temp dir `untrustedRepositoryFrom` returns on its first line
 * — a string scan, no spawn — so caching that keeps `gitProbe`, called per
 * thread by `comment-status`, off a per-call syscall and an ordinary checkout
 * never pays for this gate at all.
 *
 * The memo's key is the LEXICAL marker scan, never `mountRootFor`'s answer.
 * That null is overloaded (see `insideReviewTmpLexically`), and the rename
 * attack turns on the difference: `mv .qwen .qwen-real` from inside the outer
 * mount leaves the live cwd's stale spelling matching the marker while the
 * mount stops answering, so a memo keyed on "no mount root" recorded TRUSTED
 * for a spelling inside the review temp dir — and served it to whatever tree
 * the same spelling was later stood back up over, filter-carrying gitfile
 * included. A spelling that carries the marker is therefore NEVER memoized:
 * inside a review temp dir the question is RE-ASKED on every call.
 *
 * The rename attack's premise is worth naming precisely: after an ancestor
 * rename, `process.cwd()` serves the PRE-rename spelling not because of any
 * kernel property — Linux `getcwd(2)` follows renames — but because Node
 * caches the cwd (`cachedCwd`) until an in-process `chdir` invalidates it.
 * So the one thing that re-opens the window on every platform is a future
 * `process.chdir` in this process while the outer phase holds the mount:
 * today no production review code chdirs after startup (grep it before
 * adding one), and the canary pins the premise by asserting the stale
 * spelling right after the rename. That is not the TOCTOU residual this
 * design documents and does not close, which is about a pointer rewritten
 * between a check and its own use: here the OUTER review's containerized
 * build/test phase holds the directory read-write for the length of a whole
 * command, so it rewrites the pointer BETWEEN calls, and a verdict memoized
 * for the process served the first clean answer to every later wrapper —
 * `status` refreshing the plant's index and running its clean filter, `show
 * <base>:<path>` handing the plant's content back as this review's own
 * rules. `fetch-pr` asks twice for the same reason; this asks every time,
 * and the spawn it costs exists only in the one geometry where the gate
 * speaks.
 */
// 起動ディレクトリの判定を、このプロセスが git を実行するディレクトリごとに 1 回だけ行うための記録。
// 下のラッパーはどれも cwd を指定せずに git を実行するので、各コマンドは process.cwd() からリポジトリを探す。
// mountRootFor が説明する入れ子の構成では、そのディレクトリは外側のレビューの読み書き可能なマウント内にあるレビュー用ワークツリーであり、
// レビュー対象のコードが git のたどる `.git` ポインタを書き換えられる。
// その経由で各コマンドが行うことは多岐にわたる。
// fetch は仕込まれた転送設定を読み込み、diff はインデックスを更新して `diff.<driver>.command` に従い、
// `show <base>:<path>` は仕込まれた内容をこのレビュー自身のルールとして返し、`remote get-url` は投稿先を決める。
// コマンドごとに防ぐやり方ではこの種の問題が繰り返し再発したので、全コマンドが通る 4 つの関数の入口で判定する。
//
// `-C <tree>` 引数があっても判定の意味は変わらない。
// それはコマンドの対象を別のツリーにするもので、そのツリーのポインタは呼び出し元が別途 untrustedGitfile で確認する。
// ここで扱うのはプロセスがどこに立っているかだけである。
//
// 記録（メモ化）するのは「問題なし」の結果だけで、しかも繰り返しても費用がかからない場合に限る。
// レビュー用一時ディレクトリの外では untrustedRepositoryFrom が最初の行で文字列走査だけして戻るので、
// その結果を記録すれば、comment-status がスレッドごとに呼ぶ gitProbe もシステムコールを繰り返さず、通常のチェックアウトではこの判定の費用はかからない。
//
// 記録のキーは文字列上の目印の走査結果であり、mountRootFor の答えではない。
// その null は複数の意味を持ち（insideReviewTmpLexically を参照）、名前変更攻撃はその違いを突く。
// 外側のマウント内から `mv .qwen .qwen-real` を実行すると、現在の cwd の古い表記は目印に一致したままマウントだけが応答しなくなる。
// 「マウントルートなし」をキーにした記録は、レビュー用一時ディレクトリ内の表記を信頼済みと記録し、
// 後で同じ表記の場所に別のツリー（フィルター付きの gitfile を含む）が立てられたときにもその結果を使ってしまった。
// そのため目印を含む表記は決して記録せず、一時ディレクトリ内では毎回判定し直す。
//
// 名前変更攻撃の前提を正確に述べておく。
// 祖先ディレクトリの名前変更後に process.cwd() が変更前の表記を返すのは、カーネルの性質ではなく（Linux の getcwd(2) は名前変更に追従する）、
// Node が cwd をキャッシュ（cachedCwd）し、プロセス内で chdir されるまで無効化しないためである。
// したがって、どのプラットフォームでもこの隙を再び開くのは、外側の処理がマウントを保持している間に将来このプロセスで process.chdir を呼ぶことだけである。
// 現在の本番レビューコードは起動後に chdir しない（追加する前に grep で確認すること）。カナリアテストは名前変更直後に古い表記が返ることを確認して、この前提を固定している。
// これは、この設計が説明しつつ塞いでいない TOCTOU（確認と使用の間の書き換え）の残存リスクとは別物である。
// ここでは外側のレビューのコンテナ化されたビルド/テスト段階がコマンド全体の間ディレクトリを読み書き可能で保持し、呼び出しと呼び出しの間にポインタを書き換える。
// プロセス単位で記録した判定は、最初の問題なしの答えを後のすべてのラッパーに使い回していた。
// その結果 `status` が仕込まれたインデックスを更新してクリーンフィルターを実行し、`show <base>:<path>` が仕込まれた内容をこのレビュー自身のルールとして返した。
// fetch-pr が同じ理由で 2 回確認するのに対し、ここでは毎回確認する。その起動コストは判定が意味を持つ唯一の構成でだけ発生する。
let trustedLaunchDir: string | null = null;

/**
 * Where the KERNEL reports this process standing, as opposed to the spelling
 * Node's `process.cwd()` serves from its cache.
 *
 * The two diverge exactly once an ancestor is renamed: the kernel's answer
 * follows the inode to the renamed path, while Node's cache holds the
 * pre-rename spelling until an in-process `chdir`. The gate's subject is the
 * KERNEL's answer — every wrapper below spawns with no `cwd`, so the child
 * inherits it — because the rename attack works by splitting the two: judged
 * on the cached spelling (re-stood-up as an honest symlink target), executed
 * in the renamed directory (the plant). POSIX only: Windows has no
 * `/bin/pwd`, and there containment cannot exist so the gate is silent.
 */
// Node の process.cwd() がキャッシュから返す表記ではなく、カーネルが報告するこのプロセスの実際の位置。
// 祖先ディレクトリの名前が変更されると両者が食い違う。カーネルの答えは inode を追って新しいパスを示し、Node のキャッシュは chdir まで古い表記を保つ。
// 下のラッパーはどれも cwd を指定せずに起動し、子プロセスはカーネル上の位置を継承するので、判定の対象はカーネルの答えである。
// 名前変更攻撃は、キャッシュされた表記（正直なシンボリックリンク先として立て直されたもの）で判定させ、名前変更後のディレクトリ（仕込み）で実行させることで両者を分断する。
// POSIX 専用。Windows には /bin/pwd がなく、そこではこの封じ込め構成自体が存在しないため判定は何もしない。
// 【補足】`/bin/pwd -P` はシンボリックリンクを解決した物理パスを出力する。失敗時は null（呼び出し側で拒否理由になる）。
function kernelCwd(): string | null {
  try {
    const r = spawnSync('/bin/pwd', ['-P'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: sanitizedGitEnv(),
    });
    if (r.error || r.status !== 0 || !r.stdout) return null;
    return r.stdout.replace(/\n$/, '');
  } catch {
    return null;
  }
}

/** Why this process must not run git from where it stands, or null. */
// このプロセスが現在地から git を実行してはいけない理由。問題なければ null。
// 【補足】判定の流れ:
//   1. cwd が記録済みの信頼ディレクトリなら null
//   2. cwd がレビュー用一時ディレクトリ（`.qwen/tmp` 等）の表記を含まなければ信頼として記録し null
//   3. （POSIX）カーネル上の cwd を取得 → 取れない / 一時ディレクトリ外 / realpath と不一致 なら拒否理由を返す
//   4. 最後に untrustedRepositoryFrom で `.git` ポインタの信頼性を判定（lib/worktree.ts）
function launchDirRefusal(): string | null {
  const cwd = process.cwd();
  if (trustedLaunchDir === cwd) return null;
  if (!insideReviewTmpLexically(cwd)) {
    // The pure no-marker string scan, memoized: an ordinary checkout never
    // pays for this gate, and no filesystem answer was consulted to spoil.
    // 目印を含まないことを文字列走査だけで確認した結果を記録する。
    // 通常のチェックアウトはこの判定の費用を払わず、ファイルシステムの答えに頼っていないので改ざんされる余地もない。
    trustedLaunchDir = cwd;
    return null;
  }
  // Inside the spelling, judge where the KERNEL stands — that is where every
  // wrapper's spawn lands — never the cached spelling. When they diverge, an
  // ancestor was renamed mid-run; judge the kernel's answer, which the rename
  // cannot dress up. Windows keeps the cached-spelling judgement: no
  // `/bin/pwd` there, and no containment to protect either.
  // 表記が一時ディレクトリ内なら、キャッシュされた表記ではなく、各ラッパーの起動先となるカーネル上の位置で判定する。
  // 両者が異なるのは実行中に祖先の名前が変更されたときであり、名前変更でごまかせないカーネルの答えで判断する。
  // Windows ではキャッシュされた表記で判定する。/bin/pwd がなく、守るべき封じ込めも存在しないためである。
  if (process.platform !== 'win32') {
    const kernel = kernelCwd();
    if (kernel === null) {
      return (
        `the kernel-resolved working directory could not be determined ` +
        `(cwd ${cwd}), so where a command run from here would land is ` +
        `unmeasured`
      );
    }
    if (!insideReviewTmpLexically(kernel)) {
      // The kernel stands OUTSIDE the review temp dir while the spelling the
      // process answered to is inside it: a rename moved this process's
      // directory, and the spawn lands wherever the kernel says.
      // プロセスが返す表記は一時ディレクトリ内なのに、カーネル上の位置は外にある。
      // 名前変更でこのプロセスのディレクトリが移動しており、起動先はカーネルが示す場所になる。
      return (
        `the process's working directory was renamed mid-run: the spelling ` +
        `${cwd} is inside the review temp dir but the kernel reports ` +
        `${kernel} — where every command would actually run`
      );
    }
    // Divergence within the mount is the plant's exact shape; agreement is
    // the ordinary case. Judge the kernel's spelling either way.
    // マウント内での食い違いはまさに仕込みの形であり、一致するのが通常の場合である。
    // どちらの場合もカーネルの表記で判定する。
    let cachedReal: string | null;
    try {
      cachedReal = realpathSync(cwd);
    } catch {
      cachedReal = null;
    }
    if (cachedReal !== kernel) {
      return (
        `the process's working directory spelling ${cwd} resolves to ` +
        `${cachedReal ?? 'a path that no longer exists'} while the kernel ` +
        `reports ${kernel}: a rename mid-run split them, and every command ` +
        `runs at the kernel's answer`
      );
    }
    return untrustedRepositoryFrom(kernel);
  }
  return untrustedRepositoryFrom(cwd);
}

// 【補足】launchDirRefusal() が理由を返したら例外を投げるガード。git / gitWithEnv / gitWithInputRaw / gitRaw の
// 先頭で呼ばれる（gitProbe は例外ではなく戻り値の refusal で知らせる）。
function assertTrustedLaunchDir(): void {
  const refusal = launchDirRefusal();
  if (refusal !== null) {
    throw new Error(
      `refusing to run git from this directory: ${refusal}. ` +
        `The command would resolve through that pointer and act on whatever ` +
        `repository it names. Run the review from a checkout outside the ` +
        `review temp dir.`,
    );
  }
}

/** Run `git` with args. Returns stdout, trimmed and CRLF-normalised. */
// 引数を指定して git を実行し、前後の空白を除き CRLF を LF に揃えた標準出力を返す。
export function git(...args: string[]): string {
  assertTrustedLaunchDir();
  return execFileSync('git', args, { ...gitOpts(), encoding: 'utf8' })
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * Run `git` with extra environment on top of the sanitised one. Returns
 * stdout, trimmed.
 *
 * Exists for the one variable the sanitiser strips on purpose and a command
 * still legitimately needs: `GIT_INDEX_FILE`. `fix-delta` snapshots the
 * working tree through a throwaway index so the user's own index is never
 * touched, and the redirect is exactly what `sanitizedGitEnv` deletes — so it
 * is re-added here, after the sanitising, never by pointing at `process.env`.
 */
// サニタイズ済みの環境に追加の環境変数を重ねて git を実行し、前後の空白を除いた標準出力を返す。
// サニタイズで意図的に除去されるが、正当に必要なコマンドもある変数 GIT_INDEX_FILE のために存在する。
// fix-delta は使い捨てのインデックスを通じて作業ツリーのスナップショットを取り、利用者自身のインデックスには触れない。
// その切り替えこそ sanitizedGitEnv が削除するものなので、process.env を参照せず、サニタイズ後にここで加え直す。
export function gitWithEnv(
  extraEnv: Record<string, string>,
  args: string[],
): string {
  assertTrustedLaunchDir();
  const opts = gitOpts();
  return execFileSync('git', args, {
    ...opts,
    env: { ...opts.env, ...extraEnv },
    // `gitRaw`'s ceiling, not Node's 1 MiB default: a capture's `add` over a
    // large tree can print a warning per file, and past the default the
    // child is killed mid-capture (ENOBUFS).
    // Node の既定 1 MiB ではなく gitRaw と同じ上限を使う。
    // 大きなツリーに対する取得処理の `add` はファイルごとに警告を出すことがあり、既定値を超えると取得途中で子プロセスが強制終了される（ENOBUFS）。
    maxBuffer: 512 * 1024 * 1024,
    encoding: 'utf8',
  })
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * Run `git` with `input` on its stdin. Returns stdout, trimmed.
 *
 * Exists so a command can be fed an empty stdin without naming a null device:
 * `/dev/null` and `NUL` are special-cased only on git's *diff* code path, so
 * every other subcommand would try to open the name as an ordinary file.
 */
// 標準入力に input を渡して git を実行し、前後の空白を除いた標準出力を返す。
// ヌルデバイスの名前を指定せずに空の標準入力を与えるために存在する。
// `/dev/null` や `NUL` を特別扱いするのは git の diff 処理だけで、他のサブコマンドはその名前を通常のファイルとして開こうとする。
export function gitWithInput(input: Buffer, args: string[]): string {
  return gitWithInputRaw(input, args).replace(/\r\n/g, '\n').trim();
}

/**
 * `gitWithInput` with the output UNTOUCHED — no CRLF rewrite, no trim.
 *
 * For a NUL-delimited protocol the convenience form is a corruption. `git
 * check-attr --stdin -z` echoes each path back as a record key, and a path
 * may legally begin with whitespace or contain `\r\n`: the trim eats the
 * leading byte of the first record so its key no longer matches the path that
 * was asked about, and the CRLF rewrite can collide one record's key with a
 * sibling's. The caller then reads a MALFORMED identity rather than an honest
 * `UNHASHABLE` — and in one concrete direction it fails OPEN, because the
 * eaten record is the `diff` attribute, so a `diff=<driver>` path never folds
 * its driver's `binary` setting in and the config-side binary↔text flip the
 * identity exists to track goes invisible.
 */
// 出力を加工しない gitWithInput。CRLF の書き換えも前後の空白の除去もしない。
// NUL 区切りのプロトコルでは、便利版の加工はデータ破損になる。
// `git check-attr --stdin -z` は各パスをレコードのキーとして返すが、パスは空白で始まることも CRLF を含むことも正当にあり得る。
// trim は最初のレコードの先頭バイトを削り、問い合わせたパスとキーが一致しなくなる。CRLF の書き換えは別のレコードのキーと衝突させ得る。
// すると呼び出し元は正直な UNHASHABLE ではなく壊れた識別情報を読み、ある具体的な方向では安全側に倒れない（fail open）。
// 削られるレコードが diff 属性なので、`diff=<driver>` のパスでドライバーの binary 設定が取り込まれず、
// 識別情報が追跡するはずの設定側のバイナリ↔テキストの切り替えが見えなくなる。
export function gitWithInputRaw(input: Buffer, args: string[]): string {
  assertTrustedLaunchDir();
  return execFileSync('git', args, {
    ...gitOpts(),
    encoding: 'utf8',
    input,
    // The same raised ceiling `gitRaw` takes, for the same reason. The one
    // caller is `check-attr --stdin -z`, which emits roughly three records
    // per path: this repository's ~6,270 hashable source files produce about
    // 1.16 MB, over `execFileSync`'s 1 MB default. Past it the call throws
    // ENOBUFS, `renderingAttributes`' blanket catch answers an empty map, and
    // every identity becomes UNHASHABLE — which never equals itself, so every
    // path reads as changed on every round while the stateId stays stable and
    // no refusal ever prints. The whole target is silently re-reviewed for
    // ever and the unchanged-since stop becomes unreachable.
    // gitRaw と同じ理由で、同じ引き上げた上限を使う。
    // 唯一の呼び出し元は `check-attr --stdin -z` で、パスごとにおよそ 3 レコードを出力する。
    // このリポジトリの約 6,270 個のハッシュ可能なソースファイルでは約 1.16 MB になり、execFileSync の既定 1 MB を超える。
    // 超えると ENOBUFS で例外になり、renderingAttributes の包括的な catch が空のマップを返し、すべての識別情報が UNHASHABLE になる。
    // UNHASHABLE は自分自身とも一致しないので、stateId が安定したまま毎ラウンドすべてのパスが変更扱いになり、拒否メッセージも出ない。
    // 対象全体が黙って永遠に再レビューされ、「前回から変更なし」による停止に到達できなくなる。
    maxBuffer: 512 * 1024 * 1024,
  });
}

/**
 * Run `git`, return null on non-zero exit (e.g. ref / file does not exist).
 *
 * Unlike `git`, this swallows the child's stderr too — callers use it to
 * probe for things that may be absent (a tag, a file in `git show`,
 * a branch name) and don't want git's "fatal: ..." chatter on the user's
 * terminal.
 */
// git を実行し、終了コードが 0 以外なら null を返す（ref やファイルが存在しない場合など）。
// git と異なり、子プロセスの標準エラーも飲み込む。
// 呼び出し元はタグ、git show のファイル、ブランチ名など、存在しないかもしれないものの確認に使い、
// git の "fatal: ..." という出力を利用者の端末に表示したくない。
export function gitOpt(...args: string[]): string | null {
  return gitProbe(...args).out;
}

/**
 * `gitOpt` with the exit status kept, because for a PREDICATE command the
 * difference matters: `merge-base --is-ancestor` and `cat-file -e` answer
 * "no" with exit 1 and "I could not tell you" with anything above it (128)
 * or with no status at all (a timeout kill, a spawn failure). Collapsing both to `null` made a transient I/O failure
 * indistinguishable from a definitive refusal, and the incremental anchor
 * ruling then reported a rebase that never happened — a reason its recovery
 * flow treats as deterministic, so the anchor was never retried.
 *
 * `status` is null when the command could not be run at all (spawn failure)
 * or was killed by a signal — which is what the 120s timeout in `gitOpts()`
 * produces: Node sends SIGTERM and `execFileSync` throws with
 * `{status: null, signal: 'SIGTERM'}`. A timeout is therefore a null status,
 * not a high one; both route to the same "surface unavailable" handling, but
 * the distinction matters to anyone reading this to predict a value.
 *
 * A launch directory this process must not resolve through lands in the same
 * `status: null` — the command genuinely could not be run — but it is the one
 * case with a reason a caller can hand to a user, so it also comes back in
 * `refusal`. Callers that REPORT rather than retry need the split: reading a
 * null `out` as git's answer made `releaseWorktree` certify a release whose
 * registration and branch both survived, and `load-rules` write an empty rules
 * file into every agent brief while printing "no review rules found".
 */
// 終了ステータスを保持する gitOpt。述語コマンドではその違いが重要になる。
// `merge-base --is-ancestor` や `cat-file -e` は「いいえ」を終了コード 1 で、「判定できない」をそれより大きい値（128）か、
// ステータスなし（タイムアウトによる強制終了、起動失敗）で答える。
// 両方を null にまとめると、一時的な I/O 障害が確定的な拒否と区別できなくなり、増分レビューの起点判定が起きていないリベースを報告した。
// その理由は復旧処理で確定的なものとして扱われるため、起点は二度と再試行されなかった。
//
// status が null になるのは、コマンドをまったく実行できなかった（起動失敗）か、シグナルで強制終了された場合である。
// gitOpts() の 120 秒タイムアウトがまさにそれで、Node が SIGTERM を送り execFileSync は `{status: null, signal: 'SIGTERM'}` で例外を投げる。
// したがってタイムアウトは大きな値ではなく null のステータスになる。どちらも「利用不可」の扱いに進むが、値を予測するときには違いが重要である。
//
// このプロセスが経由してはいけない起動ディレクトリの場合も、コマンドを実際に実行できないので同じ `status: null` になる。
// ただしこれは利用者に伝えられる理由がある唯一の場合なので、refusal にもその理由を入れて返す。
// 再試行ではなく報告をする呼び出し元にはこの区別が必要である。
// null の out を git の答えとして読んだ結果、releaseWorktree は登録もブランチも残っている解放を成功と認定し、
// load-rules は「レビュールールが見つからない」と表示しながら各エージェントへの指示に空のルールファイルを書いた。
export function gitProbe(...args: string[]): {
  out: string | null;
  status: number | null;
  refusal: string | null;
} {
  try {
    // INSIDE the try, which is where the spawn's own failures land. The
    // pre-check reads `process.cwd()`, and a cwd deleted out from under this
    // process makes that throw ENOENT — the same "git could not be run" the
    // catch already answers, and one this probe must answer rather than throw:
    // `releaseWorktree`'s never-throws contract and every degradation route
    // built on a null `out` go through here.
    // try の内側に置く。起動自体の失敗が届くのもここである。
    // 事前確認は process.cwd() を読むが、実行中に cwd が削除されているとそこで ENOENT が投げられる。
    // これは catch がすでに扱う「git を実行できない」と同じであり、この確認関数は例外を投げずに答えなければならない。
    // releaseWorktree の「例外を投げない」契約と、null の out に基づくすべての代替経路がここを通るためである。
    const refusal = launchDirRefusal();
    if (refusal !== null) return { out: null, status: null, refusal };
    return {
      out: execFileSync('git', args, {
        ...gitOpts(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .replace(/\r\n/g, '\n')
        .trim(),
      status: 0,
      refusal: null,
    };
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    return {
      out: null,
      status: typeof status === 'number' ? status : null,
      refusal: null,
    };
  }
}

/**
 * Absolute path of the repository's main worktree, whichever worktree the
 * command runs in. The watch probes keep their cursors under it, and the
 * autofix helpers root their state here too outside the daemon — under the
 * daemon they use the session's own worktree (see `watchRoot`); the clone-wide
 * watch listing reads every worktree's files.
 */
// どのワークツリーで実行しても、リポジトリのメインワークツリーの絶対パスを返す。
// 監視用の確認処理はカーソルをその下に置き、自動修正の補助処理もデーモン外ではここに状態を置く。
// デーモン下ではセッション自身のワークツリーを使う（watchRoot を参照）。クローン全体の監視一覧は全ワークツリーのファイルを読む。
// 【補足】`git worktree list --porcelain` の最初の行は常に `worktree <メインワークツリーのパス>` になる。
export function repoRoot(): string {
  const first = git('worktree', 'list', '--porcelain').split('\n')[0] ?? '';
  if (!first.startsWith('worktree ')) {
    throw new Error(`cannot find the main worktree in: ${first}`);
  }
  return first.slice('worktree '.length);
}

/** True iff a ref (branch / tag / commit) exists locally. */
// ref（ブランチ / タグ / コミット）がローカルに存在する場合に限り true。
export function refExists(ref: string): boolean {
  return gitOpt('rev-parse', '--verify', '--quiet', ref) !== null;
}

/** What `releaseWorktree` found at the path, and what it managed to do about it. */
// releaseWorktree がそのパスで見つけたものと、それに対して行えたこと。
export interface WorktreeRelease {
  /** Something was at the path when we started. */
  // 開始時点でそのパスに何かが存在した。
  existed: boolean;
  /** The path is free now — a `git worktree add` over it will succeed. */
  // 現在そのパスは空いており、そこへの `git worktree add` は成功する。
  freed: boolean;
  /**
   * Why the path is not free, set only when `existed && !freed`. A boolean
   * cannot say both "there is still something there" and "here is why", and a
   * caller that has to hand the problem to a human needs the second half:
   * without it, cleanup either lies ("Removed …") or goes silent, and both were
   * shipped and caught in review.
   */
  // パスが空いていない理由。`existed && !freed` のときだけ設定する。
  // 真偽値では「まだ何かある」と「その理由」を同時に表せず、人に問題を伝える呼び出し元には後者が必要である。
  // それがないと cleanup は事実と異なる表示（"Removed …"）をするか何も言わなくなり、どちらも実際に出荷されてレビューで見つかった。
  reason?: string;
}

/**
 * Rule on a release attempt: what was there, what is there now, what went wrong.
 *
 * Pure, and extracted for that reason. The interesting outcome — `existed` but
 * not `freed` — needs `rmSync` to hit EPERM or EBUSY, and nothing portable
 * forces those: as root the permission lever is bypassed outright, and under
 * CI's unprivileged user it behaves differently, so a `chmod`-based test would
 * assert one thing locally and another in CI. Mocking `node:fs` does not reach
 * this module under the suite's config either. The composition is where the
 * logic lives, so it is testable here on its own.
 *
 * `reason` is never left unset when the path survived: a caller that has to tell
 * a human "this is still on disk" is useless without "and here is why", so when
 * there is no exception to quote it names the situation instead.
 */
// 解放の試みについて、何があったか、今何があるか、何が失敗したかを判定する。
// 純粋関数であり、そのために切り出している。
// 重要な結果（存在したが解放できなかった）を起こすには rmSync が EPERM や EBUSY になる必要があるが、移植性のある方法では強制できない。
// root では権限の制御が素通りし、CI の非特権ユーザーでは挙動が異なるので、chmod を使うテストはローカルと CI で別のことを確かめてしまう。
// このテストスイートの設定では node:fs のモックもこのモジュールに届かない。
// ロジックは組み合わせ部分にあるので、ここで単独でテストできるようにする。
// パスが残った場合に reason を未設定にすることはない。
// 「まだディスクにある」と人に伝える呼び出し元には「その理由」が欠かせないため、引用できる例外がなければ状況を説明する文言を入れる。
export function worktreeReleaseResult(
  existed: boolean,
  stillThere: boolean,
  removeError?: unknown,
): WorktreeRelease {
  const freed = existed && !stillThere;
  if (!existed || freed) {
    return { existed, freed, reason: undefined };
  }
  return {
    existed,
    freed,
    reason: removeError
      ? removeError instanceof Error
        ? removeError.message
        : String(removeError)
      : 'the path is still there after `git worktree remove --force` and `rm -rf`',
  };
}

/**
 * Free a review worktree's path **and** its branch.
 *
 * Never throws — see the `rmSync` below. Reports what happened through the
 * result: `existed` (something was there), `freed` (it is gone now), and
 * `reason` when it is still there.
 *
 * `git worktree remove` needs the directory. A user reclaiming disk with
 * `rm -rf .qwen/tmp` leaves the worktree *registered but missing*, and from then
 * on git refuses both of the things the next review needs:
 *
 *     $ git worktree add .qwen/tmp/review-pr-6457 qwen-review/pr-6457
 *     fatal: '...' is a missing but already registered worktree;
 *     use 'add -f' to override, or 'prune' or 'remove' to clear
 *
 * and `git branch -D qwen-review/pr-6457`, because the branch is still checked
 * out in that phantom. So `/review <same PR>` never runs again until someone
 * prunes by hand. `git worktree prune` is the only thing that clears the
 * registration and a no-op when nothing is stale — run it unconditionally, and
 * **before** the branch delete that depends on it.
 */
// レビュー用ワークツリーのパスとそのブランチの両方を解放する。
// 例外は投げない（下の rmSync を参照）。結果で何が起きたかを報告する: existed（何かがあった）、freed（今はない）、残っている場合の reason。
// `git worktree remove` にはディレクトリが必要である。
// 利用者がディスクを空けるため `rm -rf .qwen/tmp` を実行すると、ワークツリーは「登録済みだが存在しない」状態になり、
// それ以降 git は次のレビューに必要な 2 つの操作をどちらも拒否する（上の `git worktree add` の fatal 例を参照）。
// もう 1 つは `git branch -D qwen-review/pr-6457` で、ブランチがその幻のワークツリーでチェックアウトされたままのため失敗する。
// つまり誰かが手で prune するまで、同じ PR への `/review` は二度と動かない。
// 登録を消せるのは `git worktree prune` だけで、古いものがなければ何もしないので、無条件に、かつそれに依存するブランチ削除より前に実行する。
// 【補足】処理の流れ:
//   1. 親ディレクトリの祖先にシンボリックリンクがあれば拒否（削除がリンク先に及ぶのを防ぐ）
//   2. パス自体がシンボリックリンクならリンクだけ削除して prune
//   3. 通常は `worktree remove --force` → rmSync で残骸削除 → `worktree prune`
//   4. 各 git 呼び出しの status / refusal から「本当に解放されたか」を判定して WorktreeRelease を返す
export function releaseWorktree(worktreePath: string): WorktreeRelease {
  // An ANCESTOR symlink first, because the leaf guard below cannot see one:
  // `lstatSync` dereferences every component except the last, so a link at
  // `.qwen/tmp` makes every path under it lstat as an ordinary directory while
  // `git worktree remove --force` and the `rmSync` fallback both land in
  // whatever checkout it points at. `runCleanup` refuses its whole sweep for
  // this reason; `cleanStale` releases with no guard of its own, so the
  // refusal belongs at this choke point where every caller inherits it.
  // `dirname`, because the LEAF is the branch below: a link AT the path is
  // unlinked rather than refused, which is what clears it out of the next
  // `worktree add`'s way.
  //
  // In its own try, because the never-throws contract starts HERE, before any
  // `gitProbe` call: `resolve` reads the cwd for the RELATIVE path production
  // callers pass (`worktreePath()` returns `.qwen/tmp/review-pr-<n>`), and so
  // does `redirectedAncestor`'s default `stopAt = process.cwd()` — evaluated
  // at the call, outside that function's own try. A cwd deleted out from
  // under the process (an operator `rm -rf` mid-run, the nested geometry's
  // outer sweep) throws `uv_cwd` ENOENT on both reads, and this function
  // degrades through the result the way the probe does: `existed`, not freed,
  // and the errno as the reason.
  // まず祖先のシンボリックリンクを確認する。下の末端用のガードでは見えないためである。
  // lstatSync は最後以外のすべての要素を解決するので、`.qwen/tmp` にリンクがあると配下のパスはすべて通常のディレクトリとして見え、
  // `git worktree remove --force` も rmSync の代替処理も、リンク先のチェックアウトに対して実行されてしまう。
  // runCleanup はこの理由で一括処理全体を拒否するが、cleanStale は自前のガードなしで解放するので、
  // すべての呼び出し元が引き継げるよう、この集約点で拒否する。
  // dirname を使うのは、末端は下の分岐で扱うからである。パスそのもののリンクは拒否ではなく削除し、次の `worktree add` の邪魔にならないようにする。
  //
  // 独自の try で囲むのは、例外を投げない契約が gitProbe 呼び出しより前のここから始まるためである。
  // 本番の呼び出し元が渡す相対パス（worktreePath() は `.qwen/tmp/review-pr-<n>` を返す）に対して resolve は cwd を読み、
  // redirectedAncestor の既定の `stopAt = process.cwd()` も同様で、こちらはその関数自身の try の外で呼び出し時に評価される。
  // 実行中に cwd が削除されると（運用者の `rm -rf`、入れ子構成の外側の一括削除）、どちらの読み取りでも `uv_cwd` ENOENT が投げられる。
  // その場合この関数は確認関数と同じく結果を通じて縮退し、existed で未解放、errno を理由として返す。
  let redirected: string | null;
  try {
    redirected = redirectedAncestor(dirname(resolve(worktreePath)));
  } catch (err) {
    return worktreeReleaseResult(true, true, err);
  }
  if (redirected !== null) {
    // `existed`/`stillThere` both true: the contract's `reason` is only carried
    // when something is still there, and a refusal is exactly that — the
    // caller must log it and must not report the path as swept.
    // existed と stillThere をどちらも true にする。契約上 reason はまだ何か残っているときだけ付き、拒否はまさにその状態である。
    // 呼び出し元はそれを記録し、パスを掃除済みと報告してはならない。
    return worktreeReleaseResult(
      true,
      true,
      new Error(
        `refusing to release through a symlink: ${redirected} is a symlink, ` +
          `so the removal would land wherever it points`,
      ),
    );
  }
  // A symlink at the path must never reach the removal below: `existsSync`
  // follows a LIVE link and `git worktree remove --force` resolves it —
  // together they delete whichever registered worktree the link points at
  // (the user's own, another review's live tree) while reporting this path
  // as swept. `lstatSync` sees the link itself, and `rmSync` unlinks it
  // rather than following it. A DANGLING link `existsSync` cannot see at
  // all still wedges the next `worktree add`, and the same unlink clears
  // it. The guard cleanup's family sweep applies to every path it releases
  // lives here at the choke point, so no release path can lose it.
  // パスにあるシンボリックリンクを下の削除処理に渡してはならない。
  // existsSync は有効なリンクをたどり、`git worktree remove --force` もそれを解決するので、
  // 両者が組み合わさるとリンク先の登録済みワークツリー（利用者自身のもの、別のレビューで使用中のもの）を削除しつつ、このパスを掃除済みと報告してしまう。
  // lstatSync はリンク自体を見て、rmSync はリンクをたどらず削除する。
  // existsSync からはまったく見えない切れたリンクも次の `worktree add` を妨げるが、同じ削除で片付く。
  // cleanup の一括処理が解放する全パスに適用するガードをこの集約点に置き、どの解放経路でも失われないようにする。
  try {
    if (lstatSync(worktreePath).isSymbolicLink()) {
      let removeError: unknown;
      try {
        rmSync(worktreePath, { force: true });
      } catch (e) {
        removeError = e;
      }
      // prune still runs: a registration whose tree once stood at this
      // path must not wedge the next `worktree add` or hold the branch
      // checked out. `{status: null, refusal: null}` — spawn failure,
      // timeout kill — is git never ASKED, so the registration may survive:
      // that is not freed, keyed the same way the main path below keys it.
      // それでも prune は実行する。このパスにツリーがあった登録が、次の `worktree add` を妨げたりブランチをチェックアウト中のまま保持したりしてはならない。
      // `{status: null, refusal: null}`（起動失敗、タイムアウトによる強制終了）は git に一度も問い合わせていない状態なので、登録が残っている可能性がある。
      // それは未解放であり、下のメインの経路と同じ基準で判定する。
      const pruned = gitProbe('worktree', 'prune');
      let stillThere = false;
      try {
        lstatSync(worktreePath);
        stillThere = true;
      } catch {
        // The link is gone — freed.
        // リンクは消えている。解放済み。
      }
      return worktreeReleaseResult(
        true,
        stillThere || pruned.refusal !== null || pruned.status === null,
        removeError ??
          refusalError(pruned.refusal) ??
          (pruned.status === null ? couldNotRunError() : undefined),
      );
    }
  } catch {
    // Nothing at the path: the `existsSync` below answers that case.
    // パスには何もない。その場合は下の existsSync が答える。
  }
  const existed = existsSync(worktreePath);
  let removeError: unknown;
  // `status === null` is "the command could not be run at all"; git answers a
  // path it does not know with 128. So a null is never "nothing to remove" —
  // and reading it that way let the `rmSync` below delete the DIRECTORY while
  // the registration under `<repo>/.git/worktrees/` and the branch both
  // survived, reporting `freed: true` over a path the next `worktree add`
  // still refuses with "missing but already registered": the exact wedge this
  // function's docstring exists to prevent, reported as fixed.
  // `status === null` は「コマンドをまったく実行できなかった」ことを意味し、git は知らないパスには 128 を返す。
  // したがって null が「削除するものがない」を意味することはない。
  // そう読んでいたために、下の rmSync がディレクトリを削除する一方で `<repo>/.git/worktrees/` の登録とブランチがどちらも残り、
  // 次の `worktree add` が "missing but already registered" で拒否するパスに対して `freed: true` を報告していた。
  // この関数の説明が防ぐためにある詰まりそのものを、解決済みと報告していたことになる。
  const removed = existed
    ? gitProbe('worktree', 'remove', worktreePath, '--force')
    : null;
  if (existed) {
    // `worktree remove` only clears a tree git still tracks. A directory left at
    // the path after metadata loss or a partial cleanup is reported "not a
    // working tree" and left in place — and a non-empty one then blocks the next
    // `worktree add` with `already exists`. So remove whatever remains. `rmSync`
    // unlinks a symlink rather than following it, so a tampered leftover cannot
    // redirect the delete.
    //
    // Not allowed to throw, like every other failure here: `force` suppresses
    // ENOENT but not EPERM or EBUSY, and this runs on the cleanup path, where an
    // exception masks the error that got us there. But the reason must not be
    // lost either — a caller that has to tell a human "this path is still there"
    // is useless without "and here is why". So: caught, and carried out in the
    // result.
    // `worktree remove` が消せるのは git がまだ追跡しているツリーだけである。
    // メタデータの喪失や中途半端な掃除の後にパスに残ったディレクトリは "not a working tree" と報告されて残り、
    // 中身があれば次の `worktree add` を `already exists` で妨げる。そこで残っているものを削除する。
    // rmSync はシンボリックリンクをたどらず削除するので、改ざんされた残骸が削除先を逸らすことはできない。
    //
    // ここでも他の失敗と同様に例外を投げてはならない。force は ENOENT を抑止するが EPERM や EBUSY は抑止せず、
    // これは掃除の経路で動くので、例外が発生すると、ここに至った元のエラーが隠れてしまう。
    // かといって理由を失ってもならない。「このパスはまだある」と人に伝える呼び出し元には「その理由」が必要である。
    // そこで例外を捕捉し、結果に含めて返す。
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch (e) {
      removeError = e;
    }
  }
  const pruned = gitProbe('worktree', 'prune');
  const refusal = removed?.refusal ?? pruned.refusal;
  // `{status: null, refusal: null}` is the third shape a probe answers: git
  // could not be run AT ALL (spawn ENOENT, the timeout kill, a cwd deleted
  // underneath). The registration survives only when NEITHER arm cleared it:
  // a `remove` that answered 0 cleared it itself, and a `prune` that answered
  // at all ran over the already-rmSync'd path and cleared whatever stale
  // registration remained. So the alarm keys on the prune alone, gated on the
  // remove NOT having succeeded — keying it on the remove's null published
  // `freed: false` over a release the follow-up prune had actually completed
  // (measured: registration gone, branch deletable, the next `worktree add`
  // succeeding), with a reason text asserting the opposite of the ground
  // truth; keying it on the prune's null alone negated a release the remove
  // had already completed. `status === 128` stays on the rmSync-fallback path
  // above (git answered, the answer was "not a working tree", and the
  // fallback owns it); a null prune means nobody answered.
  //
  // A refusal is one of those nulls, not a fourth shape: `gitProbe` answers a
  // refused launch directory with `{status: null, refusal}`, so it is already
  // inside `couldNotRun` for the arm it landed on. What it must NOT do is
  // speak for the OTHER arm. Each probe re-asks `launchDirRefusal()` from
  // scratch, so the two can disagree — `kernelCwd()`'s `/bin/pwd` spawn
  // hitting EAGAIN or its own timeout on one call and not the other is
  // enough — and an ungated `refusal !== null` disjunct then published
  // `freed: false` over a release the other arm had completed: a `remove`
  // that answered 0 with a refused prune, or a refused `remove` whose
  // follow-up prune cleared the stale registration over the rmSync'd path.
  // That is the same miskeying the paragraph above records as measured and
  // fixed for the null-status arm, on the refusal arm. So the refusal only
  // ever supplies the REASON for a `couldNotRun` verdict; it never makes one.
  // `{status: null, refusal: null}` は確認関数が返す 3 つ目の形で、git をまったく実行できなかったことを表す（起動時の ENOENT、タイムアウトによる強制終了、実行中の cwd の削除）。
  // 登録が残るのは、どちらの処理も登録を消せなかった場合だけである。
  // 0 を返した remove は自分で登録を消しており、何らかの応答をした prune は rmSync 済みのパスに対して残った古い登録を消している。
  // そこで警告は prune だけをキーとし、remove が成功していないことを条件にする。
  // remove の null をキーにすると、後続の prune が実際には解放を完了していたのに `freed: false` を報告し（実測: 登録は消え、ブランチは削除可能で、次の `worktree add` も成功）、
  // 理由の文言も事実と逆のことを主張した。prune の null だけをキーにすると、remove がすでに完了した解放を否定した。
  // `status === 128` は上の rmSync による代替経路が扱う（git は応答し、その答えが "not a working tree" で、代替処理が引き受ける）。
  // null の prune は誰も応答しなかったことを意味する。
  //
  // 拒否（refusal）は 4 つ目の形ではなく、それらの null の一種である。
  // gitProbe は拒否された起動ディレクトリに `{status: null, refusal}` で答えるので、拒否が起きた側ではすでに couldNotRun に含まれている。
  // ただし、もう一方の側の結果を代弁してはならない。
  // 各確認は launchDirRefusal() を一から問い直すので、2 回の判定が食い違うことがある（kernelCwd() の /bin/pwd 起動が片方だけ EAGAIN やタイムアウトになるだけで起こる）。
  // 条件を付けずに `refusal !== null` を加えると、もう一方の処理が完了していた解放に `freed: false` を報告してしまった。
  // 0 を返した remove と拒否された prune、または拒否された remove と、rmSync 済みのパスに対して古い登録を消した後続の prune がその例である。
  // これは上の段落で null ステータス側について実測・修正したのと同じ誤りが、拒否側で起きたものである。
  // そのため拒否は couldNotRun 判定の「理由」を提供するだけで、判定そのものは決めない。
  const couldNotRun = removed?.status !== 0 && pruned.status === null;
  const stillThere = existsSync(worktreePath);
  // A path that IS gone but a release that did not happen: git never ran, so
  // the registration and the branch survive. `stillThere` is how the result
  // says "not freed", and the reason must be set or cleanup prints `Failed to
  // remove worktree <path>: undefined`.
  // パスは消えているが解放は行われていない場合。git が実行されていないので、登録とブランチは残っている。
  // 「未解放」を表すのが stillThere であり、reason を設定しないと cleanup は `Failed to remove worktree <path>: undefined` と表示してしまう。
  return worktreeReleaseResult(
    existed,
    stillThere || (existed && couldNotRun),
    removeError ??
      (couldNotRun ? (refusalError(refusal) ?? couldNotRunError()) : undefined),
  );
}

/**
 * The `reason` for a release whose prune git was never even asked to make: a
 * spawn failure or the timeout kill, so the registration and the branch
 * survive — however the directory itself fared. Keys on the PRUNE because
 * that is the arm whose absence leaves no proof the registration is gone: a
 * `worktree remove` that answered 0 cleared it without the prune, and a
 * `remove` that never ran is cleared by the prune over the rmSync'd path.
 */
// 登録とブランチを解放する prune を、git に一度も実行させられなかった解放の reason。
// 起動失敗またはタイムアウトによる強制終了であり、ディレクトリ自体がどうなったかにかかわらず、登録とブランチは残る。
// prune をキーにするのは、それがないと登録が消えた証拠が残らない処理だからである。
// 0 を返した `worktree remove` は prune なしで登録を消しており、実行されなかった remove の分は rmSync 済みのパスに対する prune が消す。
function couldNotRunError(): Error {
  return new Error(
    'the `git worktree prune` that frees the registration and the branch ' +
      'could not be run at all (a spawn failure or the timeout kill), so ' +
      'both survive — the next `git worktree add` over the path will still ' +
      'fail with "missing but already registered". Re-run `qwen review ' +
      'cleanup`.',
  );
}

/** The `reason` for a release git was refused, or undefined when it was not. */
// git の実行が拒否された解放の reason。拒否されていなければ undefined。
function refusalError(refusal: string | null): Error | undefined {
  if (refusal === null) return undefined;
  return new Error(
    `git could not run from this directory — ${refusal}. The directory is ` +
      `cleared but this worktree's registration and branch were not, so the ` +
      `next \`git worktree add\` over it will still fail. Run \`qwen review ` +
      `cleanup\` from a checkout outside the review temp dir.`,
  );
}

/**
 * Run `git` and return stdout as raw bytes.
 *
 * `git` above is wrong for diffs on two counts: it CRLF-normalises (which
 * rewrites the content of every hunk touching a CRLF file) and it `.trim()`s
 * (which eats the trailing newline a patch needs). It also inherits
 * `execFileSync`'s 1 MB `maxBuffer` default, so any diff past ~1 MB dies with
 * ENOBUFS rather than returning a short read. Diff capture uses this instead.
 */
// git を実行し、標準出力を生のバイト列で返す。
// 上の git は差分には 2 つの点で不適切である。CRLF を正規化する（CRLF ファイルに触れる全ハンクの内容を書き換える）ことと、
// trim する（パッチに必要な末尾の改行を削る）ことである。
// また execFileSync の既定の maxBuffer 1 MB を引き継ぐので、約 1 MB を超える差分は途中までの結果を返す代わりに ENOBUFS で失敗する。
// 差分の取得にはこちらを使う。
export function gitRaw(...args: string[]): Buffer {
  assertTrustedLaunchDir();
  return execFileSync('git', args, {
    ...gitOpts(),
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Like `gitRaw`, but treats "the inputs differ" — exit 1 **with output** — as
 * success and returns the diff the child produced anyway.
 *
 * `git diff --no-index` is the only way to diff a file git does not track
 * without first writing to the index, and it reports "the two inputs differ" by
 * **exiting 1**. Against the null device that is the only outcome a real file
 * has, so plain `gitRaw` would throw on every single capture and the whole point
 * (seeing brand-new files) would be lost.
 *
 * The `length > 0` half is not belt-and-braces; it is the difference between a
 * diff and a lie. `git diff --no-index -- <null> <dir>` — which is what an
 * embedded git repo or a symlink to a directory looks like coming out of
 * `ls-files --others` — also exits 1, with **empty stdout** and an error on
 * stderr. An empty `Buffer` is a truthy object, so a bare `&& e.stdout` accepted
 * that as a successful diff of nothing, and the caller went on to report the
 * path as reviewed. Exit 1 with no output is a failure, not an empty diff; a
 * genuinely differing pair always produces output. Exit codes above 1 were
 * always, and remain, real errors.
 */
// gitRaw と同様だが、「入力が異なる」こと（出力ありの終了コード 1）を成功として扱い、子プロセスが生成した差分を返す。
// `git diff --no-index` は、git が追跡していないファイルをインデックスに書き込まずに比較する唯一の方法であり、
// 「2 つの入力が異なる」ことを終了コード 1 で報告する。
// ヌルデバイスとの比較では実在のファイルは必ずこの結果になるので、素の gitRaw では毎回の取得で例外になり、
// 新規ファイルを見るという目的そのものが失われる。
//
// `length > 0` の条件は念のための保険ではなく、差分と偽りを分けるものである。
// `git diff --no-index -- <null> <dir>`（`ls-files --others` から出てくる埋め込み git リポジトリやディレクトリへのシンボリックリンクがこの形になる）も
// 終了コード 1 で終わるが、標準出力は空で、標準エラーにエラーが出る。
// 空の Buffer もオブジェクトなので真と評価され、単に `&& e.stdout` とすると何もない差分の成功として受け入れ、呼び出し元はそのパスをレビュー済みと報告していた。
// 出力なしの終了コード 1 は空の差分ではなく失敗であり、本当に異なる組なら必ず出力がある。終了コード 1 より大きい値は以前も今も本物のエラーである。
export function gitRawTolerateDiff(...args: string[]): Buffer {
  try {
    return gitRaw(...args);
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer };
    if (e.status === 1 && e.stdout && e.stdout.length > 0) return e.stdout;
    throw err;
  }
}
