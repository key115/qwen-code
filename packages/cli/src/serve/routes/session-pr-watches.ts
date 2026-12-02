/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  fetchRemoteWebUrl,
  repoKeyFromWebUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { listAutofixPrWatches } from './autofix-pr-watches.js';

// 【補足】このファイルの役割: 1 つのワークスペースで「どのセッションがどの PR を
// 監視（watch）しているか」を、既存の成果物（/autofix-pr の状態ファイルと
// /verify-pr --watch が登録した定期スケジュールタスク）から都度導出する。
// 監視状態を独自に永続化しないのが設計上のポイント。
// 主な呼び出し元: ./session-pr-bindings.ts（PR バインディング一覧ルート）が
// collectActivePrWatches() と prWatchKey() を使い、各 PR に `watching` フラグを付ける。
// 読めない情報があれば undefined（不明）を返す「フェイルオープン（fail-open）」方針で、
// 誤って `watching: false` を付けて通知配信を止めてしまうことを避ける。

/**
 * Active PR watches of one workspace, keyed sessionId → set of
 * `host/owner/repo#number` keys. Derived at scan time from the artifacts the
 * watch flows already write — no persisted watch state of its own:
 *
 * - `/autofix-pr` watches: the state files `listAutofixPrWatches` reads
 *   (owning session, not stopped or ended). Covers in-place watches and
 *   takeovers, whose state file is the authority.
 * - `/verify-pr <n> --watch`: the durable recurring scheduled task bound to
 *   the session, whose gate runs `verify-pr-watch-gate.mjs <n> --repo
 *   <owner>/<repo>`. The gate claim file records no session id, so the task
 *   is the only session-attributed artifact.
 *
 * Fail-open: when a source cannot be read the answer is `undefined`
 * (unknown), never a partial map — the caller leaves `watching` absent so
 * the channel keeps delivering as it did before the gate existed. That
 * includes the listing's NON-throwing failure shapes: `available: false`
 * (the clone's worktrees could not be enumerated) and a non-empty
 * `unreadable` (individual state files failed to read), any gate whose
 * shell words cannot be determined (see `parseVerifyPrWatchGate`), and a
 * workspace remote that cannot be resolved when a verify-pr watch needs
 * keying (the gate takes no host; the remote supplies it).
 *
 * 日本語
 * 1 つのワークスペースで有効な PR 監視の一覧。キーは sessionId、値は
 * `host/owner/repo#number` 形式のキーの集合。監視フローがすでに書き出している
 * 成果物からスキャン時に導出し、独自の永続的な監視状態は持たない:
 *
 * - `/autofix-pr` の監視: `listAutofixPrWatches` が読む状態ファイル
 *   （所有セッションがあり、停止も終了もしていないもの）。その場での監視と
 *   引き継ぎ（takeover）の両方を含み、状態ファイルが正とされる。
 * - `/verify-pr <n> --watch`: セッションに紐づいた永続的な定期スケジュールタスクで、
 *   そのゲートが `verify-pr-watch-gate.mjs <n> --repo <owner>/<repo>` を実行するもの。
 *   ゲートのクレームファイルにはセッション ID が記録されないため、
 *   セッションと結びつけられる成果物はこのタスクだけである。
 *
 * フェイルオープン（fail-open）: いずれかの情報源を読めない場合、答えは部分的な
 * マップではなく `undefined`（不明）になる。呼び出し側は `watching` を付けずにおき、
 * チャネルはこのゲートが存在する前と同じように配信を続ける。これには、一覧取得が
 * 例外を投げない失敗形も含まれる: `available: false`（クローンのワークツリーを
 * 列挙できなかった）、空でない `unreadable`（個々の状態ファイルの読み取りに失敗）、
 * シェルの単語分割を確定できないゲート（`parseVerifyPrWatchGate` 参照）、そして
 * verify-pr の監視をキー化するのに必要なワークスペースのリモートが解決できない場合
 * （ゲートはホストを受け取らないので、リモートからホストを補う）。
 *
 * 【補足】`Map<string, Set<string>>` は Java の `Map<String, Set<String>>` と同じ発想。
 * `type` による型エイリアスなので新しいクラスは作られない。
 */
export type ActivePrWatches = Map<string, Set<string>>;

/**
 * The watch-set key of a PR: `repoKeyFromWebUrl(url)#number`. The bindings
 * route derives its lookup key with the SAME function on the binding URL,
 * so host spellings (port, leading www, case) normalize identically on both
 * sides — a watch key built by hand from a raw host would never match a
 * binding URL on a non-default-port enterprise host.
 *
 * 日本語
 * PR の監視セット用キー: `repoKeyFromWebUrl(url)#number`。バインディング側のルートも
 * バインディング URL に対して「同じ関数」でルックアップキーを作るため、ホストの表記ゆれ
 * （ポート番号、先頭の www、大文字小文字）が両側で同一に正規化される。生のホスト名から
 * 手作業でキーを組み立てると、デフォルト以外のポートを使う Enterprise ホストの
 * バインディング URL とは決して一致しない。
 * 【補足】URL を解釈できない場合は undefined を返し、呼び出し側はそのキーを無視する。
 */
export function prWatchKey(url: string, pr: number): string | undefined {
  const repoKey = repoKeyFromWebUrl(url);
  return repoKey === undefined ? undefined : `${repoKey}#${pr}`;
}

/**
 * Split a simple shell command into the words the shell would pass as
 * argv, splitting only on the shell's default IFS (space and tab; newline
 * is an operator), honoring single quotes (literal), double quotes
 * (backslash escapes only `$`, backtick, `"`, `\`, and newline), backslash
 * escapes and backslash-newline continuations outside quotes (both
 * characters vanish without starting a word), and a word-start `#` comment,
 * which ends the command. Returns undefined when the argv CANNOT be
 * determined:
 * unterminated quotes, variable/command expansion (`$`, backticks),
 * glob/brace expansion characters (`*?[]{}`), or shell
 * operators/redirections/newlines outside quotes — a whitespace split
 * would silently disagree with the real argv there (e.g.
 * `--state-root '/tmp/pr 16772' 42` is ONE argument followed by the PR
 * number, not a PR named 16772).
 *
 * 日本語
 * 単純なシェルコマンドを、シェルが argv として渡すのと同じ単語列に分割する。
 * 分割はシェルのデフォルト IFS（スペースとタブ。改行は演算子扱い）でのみ行い、
 * 次を正しく扱う: シングルクォート（中身はそのまま）、ダブルクォート（バックスラッシュは
 * `$`・バッククォート・`"`・`\`・改行の前でのみエスケープとして働く）、クォート外の
 * バックスラッシュエスケープとバックスラッシュ＋改行の行継続（2 文字とも消え、新しい
 * 単語は始まらない）、単語の先頭にある `#` コメント（そこでコマンドが終わる）。
 * argv を「確定できない」場合は undefined を返す: 閉じていないクォート、
 * 変数/コマンド展開（`$`、バッククォート）、グロブ/ブレース展開文字（`*?[]{}`）、
 * クォート外のシェル演算子・リダイレクト・改行。こうしたケースで空白分割をすると
 * 実際の argv と黙って食い違ってしまう（例: `--state-root '/tmp/pr 16772' 42` は
 * 1 つの引数の後に PR 番号が続くのであって、16772 という PR ではない）。
 *
 * 【補足】1 文字ずつ走査する小さな状態機械（state machine）。`current` は組み立て中の
 * 単語、`started` は「空文字列でも単語が始まっているか」（例: `''` は空の引数として
 * 数える必要がある）を表す。不確定な入力は推測せず undefined にするのが安全側の設計。
 */
export function shellWords(input: string): string[] | undefined {
  const words: string[] = [];
  let current = '';
  let started = false;
  let i = 0;
  const push = (): void => {
    if (started) words.push(current);
    current = '';
    started = false;
  };
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "'") {
      started = true;
      i += 1;
      while (i < input.length && input[i] !== "'") {
        current += input[i];
        i += 1;
      }
      if (i >= input.length) return undefined; // unterminated single quote （閉じていないシングルクォート）
      i += 1;
      continue;
    }
    if (ch === '"') {
      started = true;
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const c = input[i]!;
        if (c === '\\') {
          const next = input[i + 1];
          if (next === undefined) return undefined;
          if (next === '\n') {
            i += 2; // line continuation inside double quotes （ダブルクォート内の行継続）
            continue;
          }
          if ('$`"\\'.includes(next)) {
            current += next;
            i += 2;
            continue;
          }
          current += c; // backslash is literal before other characters （それ以外の文字の前ではバックスラッシュはただの文字）
          i += 1;
          continue;
        }
        if (c === '$' || c === '`') return undefined; // expansion （展開を含むので確定できない）
        current += c;
        i += 1;
      }
      if (i >= input.length) return undefined; // unterminated double quote （閉じていないダブルクォート）
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) return undefined; // trailing backslash （末尾のバックスラッシュ）
      if (next === '\n') {
        // Line continuation: both characters vanish and the word state is
        // unchanged — starting a word here would push an empty argv element
        // when the continued line begins with indentation.
        //
        // 日本語
        // 行継続: 2 文字とも消え、単語の状態は変わらない。ここで単語を開始すると、
        // 継続行がインデントで始まる場合に空の argv 要素が追加されてしまう。
        i += 2;
        continue;
      }
      started = true;
      current += next;
      i += 2;
      continue;
    }
    if (ch === '$' || ch === '`') return undefined; // expansion （展開を含むので確定できない）
    if ('*?[]{}'.includes(ch)) return undefined; // glob/brace expansion （グロブ/ブレース展開）
    if (';|&><()'.includes(ch) || ch === '\n') return undefined; // operator （演算子を含むので確定できない）
    if (ch === '#' && !started) return words; // comment: the rest is not argv （コメント: 以降は argv ではない）
    // The shell's default IFS is space, tab, newline (newline is an operator
    // above). Other Unicode whitespace (NBSP, CR, BOM, …) is a literal word
    // character, not a separator — splitting on it would invent argv the
    // real gate never sees.
    //
    // 日本語
    // シェルのデフォルト IFS はスペース・タブ・改行（改行は上で演算子として扱い済み）。
    // その他の Unicode 空白（NBSP、CR、BOM など）は区切りではなく単語の一部の文字であり、
    // それで分割すると実際のゲートが受け取らない argv をでっち上げてしまう。
    if (ch === ' ' || ch === '\t') {
      push();
      i += 1;
      continue;
    }
    started = true;
    current += ch;
    i += 1;
  }
  push();
  return words;
}

/**
 * What a scheduled task's gate says about a standing verify-pr watch:
 * - `watch`: the gate runs the probe for this (repo, PR);
 * - `none`: confirmed NOT a standing watch (the executed command is not the
 *   probe script — including a gate that only names it in a comment — a
 *   one-shot `--check`/`--claim`/`--release` invocation, or arguments the
 *   script itself would reject — such a gate never fires);
 * - `unknown`: the gate names the probe script but its shell words cannot
 *   be determined, or the name sits in a word whose execution we cannot
 *   model. The collector must fail open on `unknown` — turning it into
 *   `none` would stamp `watching: false` on a PR that may be watched.
 *
 * 日本語
 * スケジュールタスクのゲートが、常設の verify-pr 監視について何を示しているか:
 * - `watch`: ゲートがこの（リポジトリ, PR）に対してプローブを実行する。
 * - `none`: 常設の監視では「ない」と確定（実行されるコマンドがプローブスクリプトではない
 *   ——コメント内で名前を挙げているだけのゲートも含む——、1 回限りの
 *   `--check`/`--claim`/`--release` 呼び出し、またはスクリプト自身が拒否する引数。
 *   そうしたゲートは決して発火しない）。
 * - `unknown`: ゲートがプローブスクリプト名を含むが、シェルの単語分割を確定できない、
 *   あるいはその名前が、実行のされ方をモデル化できない単語の中にある。
 *   収集側は `unknown` ではフェイルオープンしなければならない。これを `none` に
 *   してしまうと、監視中かもしれない PR に `watching: false` を付けてしまう。
 *
 * 【補足】`kind` で区別する判別共用体（discriminated union）。`kind === 'watch'` の
 * 分岐内でのみ `repo`/`pr` にアクセスできる（TypeScript が型を絞り込む）。
 */
export type VerifyPrWatchGateParse =
  | { kind: 'watch'; repo: string; pr: number }
  | { kind: 'none' }
  | { kind: 'unknown' };

/**
 * Parse a `/verify-pr --watch` gate with the shell's own word semantics
 * (`shellWords`), then mirror the gate script's `parseArgs`
 * (scripts/verify-pr-watch-gate.mjs): `--repo`/`--cli`/`--state-root`
 * consume the following word, the first non-flag positional is the PR
 * number, and `--check`/`--claim`/`--release` are one-shot probe
 * invocations (setup/teardown), never a standing watch.
 *
 * 日本語
 * `/verify-pr --watch` のゲート文字列を、シェル自身の単語分割規則（`shellWords`）で
 * 解析し、その後ゲートスクリプトの `parseArgs`（scripts/verify-pr-watch-gate.mjs）と
 * 同じ解釈を再現する: `--repo`/`--cli`/`--state-root` は次の単語を値として消費し、
 * フラグでない最初の位置引数が PR 番号、`--check`/`--claim`/`--release` は 1 回限りの
 * プローブ呼び出し（準備/後始末）であり、常設の監視ではない。
 *
 * 【補足】処理の流れ:
 *  1. shellWords() で argv を復元（不可能ならスクリプト名を含むかで unknown/none）。
 *  2. 先頭の環境変数代入（`FOO=bar`）を飛ばし、実行されるコマンド語を特定。
 *     それ自体がスクリプトか、`node <スクリプト>` の形かを判定。
 *  3. 引数を走査して PR 番号と --repo を取り出す。
 *  4. PR 番号と `owner/repo` 形式の repo が揃えば watch。
 */
export function parseVerifyPrWatchGate(
  gate: string | undefined,
): VerifyPrWatchGateParse {
  const SCRIPT = 'verify-pr-watch-gate.mjs';
  if (!gate) return { kind: 'none' };
  // Parse FIRST: the probe name can be assembled by a continuation or sit
  // across a quote boundary, so a raw-text substring check would misread a
  // live watch as a confirmed none. The raw text is only the fallback for an
  // argv we cannot determine at all.
  //
  // 日本語
  // まず「解析」する: プローブ名は行継続で組み立てられたり、クォート境界をまたいで
  // 書かれたりし得るため、生テキストの部分文字列チェックでは生きている監視を
  // 「確定 none」と誤読してしまう。生テキストは、argv をまったく確定できないときの
  // フォールバックとしてのみ使う。
  const tokens = shellWords(gate);
  if (tokens === undefined) {
    return gate.includes(SCRIPT) ? { kind: 'unknown' } : { kind: 'none' };
  }
  // The EXECUTED script word: the command itself, or the word right after
  // the node interpreter, skipping leading environment assignments. A name
  // embedded in another word (a lookalike script, another command's quoted
  // argument) is not the executed command and must not read as a watch.
  //
  // 日本語
  // 「実行される」スクリプトの単語: 先頭の環境変数代入を飛ばした後の、コマンドそのもの、
  // または node インタープリタの直後の単語。別の単語に埋め込まれた名前（似た名前の
  // スクリプトや、別コマンドのクォートされた引数）は実行されるコマンドではないので、
  // 監視として扱ってはならない。
  const isScriptWord = (token: string): boolean =>
    token === SCRIPT || token.endsWith(`/${SCRIPT}`);
  let commandIndex = 0;
  while (
    commandIndex < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[commandIndex]!)
  ) {
    commandIndex += 1;
  }
  const command = tokens[commandIndex];
  let scriptIndex = -1;
  if (command !== undefined && isScriptWord(command)) {
    scriptIndex = commandIndex;
  } else if (
    command !== undefined &&
    (command === 'node' ||
      command === 'node.exe' ||
      command.endsWith('/node')) &&
    tokens[commandIndex + 1] !== undefined &&
    isScriptWord(tokens[commandIndex + 1]!)
  ) {
    scriptIndex = commandIndex + 1;
  }
  if (scriptIndex === -1) {
    // The shell's argv never executes the probe. When no word even CONTAINS
    // the name, the gate cannot fire it — a comment-only gate runs nothing,
    // which is a confirmed none, not an undeterminable argv. A word that
    // merely contains the name (a lookalike script, a quoted `bash -c`
    // payload) could still execute it through a wrapper we do not model:
    // undeterminable, fail open.
    //
    // 日本語
    // シェルの argv はプローブを実行しない。どの単語も名前を「含んで」すらいなければ、
    // ゲートがそれを起動することはあり得ない——コメントだけのゲートは何も実行しない
    // ので、確定できない argv ではなく「確定 none」である。名前を含むだけの単語
    // （似た名前のスクリプトや、クォートされた `bash -c` のペイロード）は、
    // こちらがモデル化していないラッパー経由で実行される可能性があるため、
    // 確定不能としてフェイルオープンする。
    return tokens.some((token) => token.includes(SCRIPT))
      ? { kind: 'unknown' }
      : { kind: 'none' };
  }
  let pr: number | undefined;
  let repo: string | undefined;
  for (let i = scriptIndex + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--check' || token === '--claim' || token === '--release') {
      return { kind: 'none' };
    }
    if (token === '--repo' || token === '--cli' || token === '--state-root') {
      const value = tokens[++i];
      if (token === '--repo') repo = value;
      continue;
    }
    if (!token.startsWith('-') && pr === undefined) {
      // The script takes the FIRST non-flag positional unconditionally and
      // throws unless it is a positive integer — a gate it cannot run is no
      // watch, so a non-numeric first positional must not fall through to a
      // later number.
      //
      // 日本語
      // スクリプトはフラグでない最初の位置引数を無条件に採用し、正の整数でなければ
      // 例外を投げる。スクリプトが実行できないゲートは監視ではないので、数値でない
      // 最初の位置引数のときに、後ろにある数値へフォールスルーしてはならない。
      const value = Number(token);
      if (!Number.isInteger(value) || value <= 0) return { kind: 'none' };
      pr = value;
    }
  }
  if (pr === undefined) return { kind: 'none' };
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { kind: 'none' };
  }
  // The gate script takes no --host; the collector keys the watch with the
  // workspace remote's host (see collectActivePrWatches).
  // ゲートスクリプトは --host を受け取らない。収集側がワークスペースのリモートの
  // ホストで監視キーを作る（collectActivePrWatches を参照）。
  return { kind: 'watch', repo, pr };
}

// 【補足】ワークスペース内の有効な PR 監視を集める（非同期。ファイル読み取りと
// git リモート取得を await する）。2 段階:
//  1. /autofix-pr の状態ファイル一覧から、所有セッションがあり停止/終了していない
//     監視を追加する。一覧が不完全（available=false や unreadable あり）なら undefined。
//  2. 定期スケジュールタスク（cron タスクファイル）のうち、有効・定期・セッション紐づき
//     のものについてゲートを解析し、watch なら追加する。unknown が 1 つでもあれば undefined。
// どこかで例外が起きても catch して undefined（フェイルオープン）にする。
// 呼び出し元: ./session-pr-bindings.ts の PR バインディング応答の組み立て処理。
export async function collectActivePrWatches(
  workspaceCwd: string,
): Promise<ActivePrWatches | undefined> {
  const watches: ActivePrWatches = new Map();
  const add = (sessionId: string, key: string): void => {
    let set = watches.get(sessionId);
    if (!set) {
      set = new Set();
      watches.set(sessionId, set);
    }
    set.add(key);
  };
  try {
    const listing = await listAutofixPrWatches(workspaceCwd);
    if (
      !listing.available ||
      (listing.unreadable !== undefined && listing.unreadable.length > 0)
    ) {
      return undefined;
    }
    for (const watch of listing.watches) {
      if (watch.session && watch.stopped === null && watch.ended === null) {
        const key = prWatchKey(watch.url, watch.pr);
        if (key !== undefined) add(watch.session, key);
      }
    }
  } catch {
    return undefined;
  }
  try {
    const tasks = await readCronTasks(workspaceCwd);
    // The gate script takes no --host: its probe resolves the host from
    // GH_HOST, the PR's recorded gate cursor, else github.com. The workspace
    // remote is the best available signal for that host — a hardcoded
    // github.com key would never match a GitHub Enterprise binding and would
    // stamp watching:false on a live watch (a delivery ban, the inverse of
    // fail-open). Resolve it lazily, once, and only when a verify-pr watch
    // actually needs keying; an unresolvable remote fails the workspace open.
    //
    // 日本語
    // ゲートスクリプトは --host を受け取らない: そのプローブはホストを GH_HOST、
    // PR に記録されたゲートのカーソル、それもなければ github.com の順で決める。
    // ワークスペースのリモートがそのホストを推定する最良の手がかりである——
    // github.com を決め打ちしたキーは GitHub Enterprise のバインディングと決して一致せず、
    // 生きている監視に watching:false を付けてしまう（配信停止になり、フェイルオープンの
    // 逆になる）。リモートは遅延評価で、1 回だけ、verify-pr の監視が実際にキー化を
    // 必要とするときにのみ解決する。リモートを解決できなければワークスペース全体を
    // フェイルオープン（undefined）にする。
    let remoteHost: string | undefined;
    let remoteResolved = false;
    for (const task of tasks) {
      if (task.enabled === false || !task.recurring || !task.sessionId) {
        continue;
      }
      const parsed = parseVerifyPrWatchGate(task.gate);
      if (parsed.kind === 'unknown') return undefined;
      if (parsed.kind === 'watch') {
        if (!remoteResolved) {
          const remoteUrl = await fetchRemoteWebUrl(workspaceCwd);
          remoteHost =
            remoteUrl === undefined
              ? undefined
              : repoKeyFromWebUrl(remoteUrl)?.split('/')[0];
          remoteResolved = true;
        }
        if (remoteHost === undefined) return undefined;
        const key = prWatchKey(
          `https://${remoteHost}/${parsed.repo}/pull/${parsed.pr}`,
          parsed.pr,
        );
        if (key !== undefined) add(task.sessionId, key);
      }
    }
  } catch {
    return undefined;
  }
  return watches;
}
