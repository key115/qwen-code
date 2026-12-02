/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Persist a skill's invocation arguments to a file, so the skill can *read*
// them instead of asking the model to copy them out of the conversation.
//
// The arguments already reach the model: the slash-command loaders append the
// raw invocation to the skill body. But a skill that needs its arguments as
// *data* — to hand to a parser, to a subcommand, to anything deterministic — has
// until now had to ask the model to transcribe them into a file, and a
// transcription is a recall.
//
// It recalls wrong. Dogfooding `/review 6771`, the model wrote `--effort high`
// into the argument file: not the user's argument, but an **example** lifted out
// of the skill's own documentation. The parser did its job perfectly on the input
// it was given, resolved the target as a local review, found a clean working
// tree, and reported "no changes to review". A request to review a pull request
// became a no-op, and nothing anywhere raised an error — the one failure shape
// a review must never have.
//
// So the CLI writes the arguments down at launch, verbatim, before the model has
// any say in it. Nothing to copy, nothing to miscopy.
//
// 日本語
// スキルの呼び出し引数をファイルに保存し、スキルがモデルに会話から書き写させる代わりに
// ファイルを「読める」ようにする。
//
// 引数自体はすでにモデルに届いている: スラッシュコマンドのローダーが、生の呼び出し文字列を
// スキル本文の末尾に付け足すからだ。しかし引数を「データ」として必要とするスキル
// （パーサーやサブコマンドなど、決定的に動く何かに渡したいもの）は、これまでモデルに
// 引数をファイルへ書き写させるしかなく、書き写しとは「記憶からの再生」である。
//
// そしてそれは間違える。`/review 6771` をドッグフーディング（社内での実利用）したところ、モデルは
// 引数ファイルに `--effort high` と書いた。ユーザーの引数ではなく、スキル自身のドキュメントから
// 拾った「例」だった。パーサーは与えられた入力に対しては完璧に仕事をし、対象をローカルレビューと
// 解釈し、作業ツリーに変更が無いことを確認して「レビューする変更なし」と報告した。
// プルリクエストのレビュー依頼が何もしない処理になり、しかもどこにもエラーが出なかった。
// これはレビューが決して起こしてはならない種類の失敗である。
//
// だから CLI は、モデルが口を挟む前の起動時点で、引数をそのまま書き留める。
// 書き写すものが無ければ、書き写し間違いも起きない。
//
// 【補足】このファイルの役割: 上記のとおり、スキル（/review など）の引数をセッション専用の
// ファイル .qwen/tmp/s-<sessionId>/qwen-skill-args-<skill>.txt に原文のまま書き出す。
// 主な呼び出し元: packages/cli/src/services/SkillCommandLoader.ts、BundledSkillLoader.ts
// （スキル起動時に writeSkillArgs / clearSkillArgs / skillArgsNote を使う）。
// 読み取り側: packages/cli/src/commands/review/submit.ts、commands/review/lib/authorization.ts
// （レビュー投稿の「権限（authorisation）」を引数ファイルの内容で判定する）。
// そのため、このファイルはセキュリティ上の境界でもあり、シンボリックリンク攻撃・古いファイルの残存・
// 書き込み途中の切り詰めなどを丁寧に防いでいる。

import {
  mkdirSync,
  openSync,
  writeSync,
  closeSync,
  rmSync,
  lstatSync,
  existsSync,
  constants,
} from 'node:fs';
import { join } from 'node:path';
import { createDebugLogger, sessionIdContext } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('SKILL_ARGS_FILE');

/** Where a skill finds the arguments it was invoked with. （スキルが呼び出し時の引数を見つける場所。相対パス .qwen/tmp で、カレントディレクトリ基準。） */
export const SKILL_ARGS_DIR = join('.qwen', 'tmp');

/** A component safe to put in a filename. （ファイル名に入れても安全な文字列部品にする。英数字と . _ - 以外を _ に置換し、/ や .. によるパス操作を防ぐ。） */
function safe(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * The current session id.
 *
 * Prefers the async-local `sessionIdContext` over the process-global
 * `QWEN_CODE_SESSION_ID`, and in that order for a reason: in daemon mode a single
 * process serves many sessions, the env var holds whichever `Config` booted
 * first, and each turn binds its own session through `sessionIdContext.run(...)`.
 * Reading only the env would make a later session write under the first
 * session's name while `submit` — a subprocess whose shell env the daemon sets
 * from the async-local value (see `getShellContextEnvVars`) — reads a different
 * one. Both sides must agree, so both read the same context first.
 *
 * Empty string when neither is set (a bare `node dist/cli.js`), which just means
 * one un-scoped directory.
 *
 * 日本語
 * 現在のセッション ID。
 *
 * プロセス全体で共有される環境変数 `QWEN_CODE_SESSION_ID` よりも、非同期ローカル（async-local）な
 * `sessionIdContext` を優先する。この順序には理由がある: デーモンモードでは 1 プロセスが多数の
 * セッションを処理し、環境変数には最初に起動した `Config` の値が入ったままになる一方、各ターンは
 * `sessionIdContext.run(...)` で自分のセッションを結び付ける。環境変数だけを読むと、後のセッションが
 * 最初のセッション名の下に書き込んでしまい、`submit`（デーモンが async-local の値からシェル環境変数を
 * 設定するサブプロセス。`getShellContextEnvVars` 参照）は別のものを読むことになる。
 * 両者が一致しなければならないので、両方とも同じコンテキストを最初に読む。
 *
 * どちらも未設定（素の `node dist/cli.js`）なら空文字列で、その場合はセッションで分けない
 * 単一のディレクトリを使うだけの意味になる。
 * 【補足】sessionIdContext は Node.js の AsyncLocalStorage【推測】で、Java の ThreadLocal に近いが
 * スレッドではなく非同期処理の連鎖（async/await のつながり）ごとに値を持つ。
 * `a || b || ''` は前が空文字列/undefined なら次を使うフォールバック連鎖。
 */
export function currentSessionId(): string {
  return (
    sessionIdContext.getStore()?.trim() ||
    process.env['QWEN_CODE_SESSION_ID']?.trim() ||
    ''
  );
}

/**
 * Directory holding this session's skill-args files.
 *
 * The session scope lives in the **directory**, not the filename, so the file is
 * always `qwen-skill-args-<skill>.txt` — a stable name the skill prompt and the
 * cleanup step can reference without knowing the session id. A concurrent review
 * in another session writes into a different directory, so the two do not race,
 * and a stale file from an earlier session sits under that session's directory
 * where this run never looks.
 *
 * 日本語
 * このセッションのスキル引数ファイルを置くディレクトリ。
 *
 * セッションの区別はファイル名ではなく「ディレクトリ」で行う。そのためファイル名は常に
 * `qwen-skill-args-<skill>.txt` という固定名になり、スキルのプロンプトや後片付けの処理が
 * セッション ID を知らなくても参照できる。別セッションで同時に行われるレビューは別ディレクトリに
 * 書くので競合せず、以前のセッションが残した古いファイルはそのセッションのディレクトリにあり、
 * 今回の実行が見に行くことはない。
 * 【補足】`sessionId: string = currentSessionId()` はデフォルト引数。省略時に呼び出し時点で評価される。
 */
export function skillArgsDir(sessionId: string = currentSessionId()): string {
  return sessionId
    ? join(SKILL_ARGS_DIR, `s-${safe(sessionId)}`)
    : SKILL_ARGS_DIR;
}

/**
 * Path of the args file for `skillName` in this session.
 *
 * Session-scoped by its directory (see `skillArgsDir`). Per-skill within that,
 * so two skills in one session cannot read each other's arguments. Sanitised
 * because the skill name becomes a filename: `../../etc/passwd` must not choose
 * where the CLI writes.
 *
 * 日本語
 * このセッションにおける `skillName` 用の引数ファイルのパス。
 *
 * ディレクトリでセッション単位に分け（`skillArgsDir` 参照）、その中でスキルごとに分ける。
 * そのため同じセッション内の 2 つのスキルが互いの引数を読むことはない。スキル名がファイル名に
 * なるのでサニタイズ（無害化）する: `../../etc/passwd` のような名前で CLI の書き込み先を
 * 決められてはならない。
 */
export function skillArgsPath(
  skillName: string,
  sessionId: string = currentSessionId(),
): string {
  return join(
    skillArgsDir(sessionId),
    `qwen-skill-args-${safe(skillName)}.txt`,
  );
}

/**
 * Write a skill's raw arguments to its args file. Returns the path, or null if
 * the write failed.
 *
 * **Never throws.** A read-only checkout, a full disk, a sandbox with no write
 * access — none of those should stop a skill from running. The skill degrades to
 * what it did before this existed (the model reads the arguments from the
 * conversation), which is worse but not broken, so a failure here is logged and
 * swallowed rather than taking the invocation down with it.
 *
 * 日本語
 * スキルの生の引数を引数ファイルに書き込む。パスを返し、書き込みに失敗したら null を返す。
 *
 * **決して例外を投げない。** 読み取り専用のチェックアウト、ディスク満杯、書き込み権限の無い
 * サンドボックス — そのいずれでもスキルの実行を止めるべきではない。スキルはこの仕組みが無かった頃の
 * 動作（モデルが会話から引数を読む）に格下げされるだけで、悪くはなるが壊れはしない。
 * だからここでの失敗はログに残して握りつぶし、呼び出し全体を巻き添えにしない。
 * 【補足】処理手順: 1. ディレクトリ作成 → 2. ディレクトリがシンボリックリンクなら拒否 →
 * 3. ファイルがシンボリックリンクなら拒否 → 4. O_NOFOLLOW|O_TRUNC で 0600 として開く →
 * 5. 全バイトを書き切るまでループ → 6. close。
 */
export function writeSkillArgs(skillName: string, args: string): string | null {
  const path = skillArgsPath(skillName);
  try {
    const dir = skillArgsDir();
    mkdirSync(dir, { recursive: true });
    // `O_NOFOLLOW` protects the final filename, but not the parent: a symlinked
    // `s-<session>` directory — `s-attacker -> victim/` — redirects the write
    // into `victim/qwen-skill-args-review.txt`, truncating an arbitrary
    // user-writable file and leaving its 0644 mode to expose the raw arguments.
    // Refuse a session directory that is a symlink; `mkdirSync(recursive)` above
    // is a no-op on an existing one, so this is the only place to catch it.
    // `O_NOFOLLOW` は最終的なファイル名は守るが、親ディレクトリは守らない: シンボリックリンクになった
    // `s-<session>` ディレクトリ（`s-attacker -> victim/`）は書き込みを `victim/qwen-skill-args-review.txt`
    // へ向け直し、ユーザーが書き込める任意のファイルを切り詰めたうえ、その 0644 のパーミッションのせいで
    // 生の引数を他人に見せてしまう。シンボリックリンクのセッションディレクトリは拒否する。上の
    // `mkdirSync(recursive)` は既存ディレクトリに対しては何もしないので、ここが検出できる唯一の場所。
    // 【補足】lstat は stat と違いシンボリックリンク自体の情報を返す（リンク先を辿らない）。
    if (lstatSync(dir).isSymbolicLink()) {
      debugLogger.warn(
        `Skill args directory ${dir} is a symlink; refusing to write through it.`,
      );
      return null;
    }
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      debugLogger.warn(
        `Skill args file ${path} is a symlink; refusing to write through it.`,
      );
      return null;
    }
    // `O_NOFOLLOW` catches symlink swaps on POSIX. Windows lacks it, so the
    // lstat pre-check above is the best-effort guard there. `O_TRUNC` because a
    // bare invocation leaves no file, so a stale one from a previous run must
    // not survive to authorise this one. Mode 0600: arguments can carry a token,
    // and the default 0644 makes them world-read.
    //
    // Verbatim otherwise. No trailing newline, no trimming, no shell quoting:
    // the file is the argument string, byte for byte.
    //
    // 日本語
    // `O_NOFOLLOW` は POSIX 上でのシンボリックリンクのすり替えを検出する。Windows にはこれが無いので、
    // 上の lstat による事前チェックがそこでのベストエフォートの防御になる。`O_TRUNC` を付けるのは、
    // 引数なしの呼び出しではファイルが作られないため、以前の実行の古いファイルが残って今回の実行を
    // 「認可」してしまってはならないから。パーミッション 0600: 引数にはトークンが含まれうるし、
    // 既定の 0644 では誰でも読めてしまう。
    //
    // それ以外は原文のまま。末尾の改行なし、トリムなし、シェルのクォートなし:
    // ファイルの中身は引数文字列そのもの（1 バイトも違わない）。
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      // `writeSync` can write fewer bytes than it was given and return the count
      // — a short write leaves a truncated argument record that both loaders then
      // advertise as authoritative, so a parser could pick the wrong review
      // target or lose `--comment`. Loop until every byte is on disk.
      // `writeSync` は渡されたより少ないバイト数しか書かずにその数を返すことがある。部分書き込みは
      // 切り詰められた引数記録を残し、それを両ローダーが正式なものとして案内してしまうので、パーサーが
      // 誤ったレビュー対象を選んだり `--comment` を失ったりしかねない。全バイトがディスクに書かれるまでループする。
      // 【補足】try/finally で、書き込み中に例外が出てもファイルディスクリプタを必ず閉じる。
      const buf = Buffer.from(args, 'utf8');
      let off = 0;
      while (off < buf.length) {
        off += writeSync(fd, buf, off, buf.length - off);
      }
    } finally {
      closeSync(fd);
    }
    return path;
  } catch (err) {
    debugLogger.warn(
      `Could not write skill args to ${path}: ${(err as Error).message}`,
    );
    return null;
  }
}

/**
 * Remove this skill's args file for the session.
 *
 * A bare `/review` records no arguments, so it never calls `writeSkillArgs` — and
 * `O_TRUNC` only truncates a file that is being written. Without this, an
 * argument-bearing `/review 6771 --comment` followed by a bare `/review` in the
 * same session leaves the authorised record intact, and the later run reuses the
 * earlier one's posting authority. The bare path calls this to erase it.
 *
 * Returns true when the record is gone, false when it could not be removed —
 * the caller must treat false as "authority not revoked", not proceed as if it
 * were. Never throws.
 *
 * 日本語
 * このセッションにおける、このスキルの引数ファイルを削除する。
 *
 * 引数なしの `/review` は引数を記録しないので `writeSkillArgs` を呼ばない。そして `O_TRUNC` は
 * 書き込み対象として開いたファイルしか切り詰めない。これが無いと、同じセッションで引数付きの
 * `/review 6771 --comment` の後に引数なしの `/review` を実行した場合、認可済みの記録がそのまま残り、
 * 後の実行が前の実行の投稿権限を流用してしまう。引数なしの経路はこれを呼んで記録を消す。
 *
 * 記録が消えていれば true、削除できなかったら false を返す。呼び出し元は false を
 * 「権限が取り消されていない」と扱わねばならず、取り消し済みであるかのように進めてはならない。
 * 決して例外を投げない。
 */
export function clearSkillArgs(skillName: string): boolean {
  const path = skillArgsPath(skillName);
  try {
    rmSync(path, { force: true });
  } catch (err) {
    // This is a *revocation* — a bare invocation erasing a prior run's posting
    // authority. Swallowing a failure here leaves the authorised record on disk
    // for `submit` to trust, so the caller must know it did not happen: return
    // false, and the loader surfaces it rather than proceeding as if revoked.
    // これは「取り消し」である — 引数なしの呼び出しが前回の実行の投稿権限を消す処理。ここで失敗を
    // 握りつぶすと、認可済みの記録がディスクに残り `submit` がそれを信頼してしまう。だから呼び出し元は
    // 削除できなかったことを知る必要がある: false を返し、ローダーは取り消し済みであるかのように
    // 進めずにそれを表に出す。
    debugLogger.warn(
      `Could not clear skill args for ${skillName}: ${(err as Error).message}`,
    );
    return false;
  }
  // `rmSync(force)` does not report whether anything was there, and a stale file
  // that survives is the whole risk — confirm it is gone.
  // `rmSync(force)` は何かが存在したかどうかを報告しないし、古いファイルが生き残ることこそが
  // リスクのすべて — 本当に消えたことを確認する。
  if (existsSync(path)) {
    debugLogger.warn(`Skill args for ${skillName} survived removal at ${path}`);
    return false;
  }
  return true;
}

/**
 * What the skill is told when a bare invocation could not erase the previous
 * run's argument record.
 *
 * The stale record still authorises whatever it names, and `submit` will still
 * read it. The skill must not treat this run as unauthorised-by-default when the
 * evidence on disk says otherwise — it has to know the record it may be judged
 * against is not this invocation's.
 *
 * 日本語
 * 引数なしの呼び出しで、前回の実行の引数記録を消せなかったときにスキルへ伝える文言。
 *
 * 古い記録は依然としてそこに書かれた内容を認可しており、`submit` もそれを読む。ディスク上の証拠が
 * そうではないと言っているときに、スキルがこの実行を「既定では無認可」として扱ってはならない —
 * 自分が照合されうる記録が今回の呼び出しのものではないと知っておく必要がある。
 * 【補足】戻り値はスキル本文に付け足されるプロンプト文字列（XML 風タグで囲む）。
 */
export function staleArgsWarning(): string {
  return (
    `\n\n<skill-args-stale>A previous invocation's argument record could not ` +
    `be removed, so it is still on disk and still names whatever it named. This ` +
    `invocation supplied NO arguments. Do not treat that stale record as this ` +
    `run's authorisation: this run has none, and must not post.</skill-args-stale>\n`
  );
}

/**
 * The note appended to the skill body telling it where its arguments are.
 *
 * The arguments themselves are still appended to the prompt by the caller — a
 * skill that only needs to *read* them should not have to open a file. This adds
 * the path for the skills that need them as data.
 *
 * 日本語
 * 引数がどこにあるかをスキルに伝えるため、スキル本文の末尾に付け足す注記。
 *
 * 引数そのものは呼び出し元が引き続きプロンプトに付け足す — 引数を「読む」だけでよいスキルが
 * ファイルを開かなければならないのは避けたい。これは引数をデータとして必要とするスキル向けにパスを追加する。
 * 【補足】<skill-args-file> と <skill-args> のタグで、モデルがパスと引数を機械的に取り出せるようにしている。
 */
export function skillArgsNote(path: string, args: string): string {
  return (
    `\n\nYour invocation arguments have been written verbatim to a session-` +
    `private file. Its exact path is below — use it wherever these instructions ` +
    `say to read the args file (e.g. \`< '${path}'\`), and do not retype the ` +
    `arguments, which is how they get mistyped.\n` +
    `<skill-args-file>${path}</skill-args-file>\n` +
    `<skill-args>${args}</skill-args>\n`
  );
}
