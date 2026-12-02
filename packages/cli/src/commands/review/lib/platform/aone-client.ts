/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Aone Code transport — the sibling of lib/gh.ts. It wraps the `a1` CLI the
// same way gh.ts wraps `gh`: no shell, transient retry on idempotent reads,
// an actionable auth check. Where gh.ts routes a global host (GH_HOST), Aone
// passes the repository coordinate per call (`--repo <group>/<project>`), so
// there is no host-routing state here. See
// docs/design/2026-08-15-review-aone-provider.md.
// Aone Code の通信処理。
// lib/gh.ts が `gh` を扱うのと同じく、シェルを介さず `a1` CLI を実行し、べき等な読み取りの一時的な失敗を再試行し、認証の問題には対処方法を示す。
// gh.ts は GH_HOST でホストを一括して選ぶが、Aone は毎回 `--repo <group>/<project>` を渡すため、ここではホストの状態を持たない。
// docs/design/2026-08-15-review-aone-provider.md 参照。
//
// 【補足】このファイルの役割: Aone Code（Alibaba 社内のコードホスティング）の `a1` CLI を
// 子プロセスとして同期実行する最下層のトランスポート層。
// - 読み取り用 a1()/a1Json()（一時エラー時のみ再試行）と、書き込み用 a1Once()/a1JsonOnce()（再試行なし）を分けて提供する。
// - 主な呼び出し元: 同じディレクトリの aone.ts（Aone 用プラットフォーム実装）、
//   commands/review/cleanup.ts（a1Json, aoneWhoamiAccount）、
//   commands/review/presubmit.ts と comment-status.ts（ensureAoneAuthenticated）。
// - GitHub 側の対になるファイルは commands/review/lib/gh.ts。

import { execFileSync } from 'node:child_process';

// 【補足】定数の意味: A1_BINARY は PATH 上で探す実行ファイル名、MAX_RETRIES は初回を除く再試行回数（最大計3回実行）、
// BASE_DELAY_MS は再試行待機の基準値（1回目 3秒、2回目 6秒と線形に増える）、A1_TIMEOUT_MS は1回の実行期限（120秒）。
// `120_000` の `_` は数値区切り（Java の 120_000 と同じ）。
const A1_BINARY = 'a1';
const MAX_RETRIES = 2;
const BASE_DELAY_MS = 3000;
const A1_TIMEOUT_MS = 120_000;

// Anchor to `HTTP 5\d\d` (not bare `502|503|504`): Node embeds the full
// command line in the error, so a deterministic `a1 repo mr view 1503 …`
// would match a bare "503" and pay two pointless retries. ETIMEDOUT is
// deliberately absent — with the deadline below, a stall must surface once,
// not three times.
// 一時エラーの判定は単独の `502|503|504` ではなく `HTTP 5\d\d` に限定する。
// Node のエラーにはコマンドライン全体が含まれるため、数字だけに一致させると `a1 repo mr view 1503 …` のような決定的な失敗も 503 とみなして無意味に二回再試行する。
// 下の実行期限があるので ETIMEDOUT は意図的に除外し、応答停止を三回繰り返さず最初に報告する。
const TRANSIENT_RE =
  /(HTTP\s?5\d\d|temporarily unavailable|connection (reset|timed? ?out)|ECONNRESET|network is unreachable)/i;

// 【補足】同期的なスリープ。Atomics.wait は共有メモリの値が変わるまで（ここでは誰も変えないので ms 経過まで）
// 現在のスレッドをブロックする。Node.js には Java の Thread.sleep に相当する同期 API がないための定石。
// execFileSync ベースの同期処理の中で待つ必要があるため、Promise ベースの setTimeout ではなくこれを使う。
function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// 【補足】`a1` 実行の共通部。retry=true のときだけ一時エラー（TRANSIENT_RE に一致）で再試行する。
// 手順:
//   1. execFileSync でシェルを介さず a1 を実行（引数がシェル解釈されないのでインジェクション対策にもなる）。
//   2. 成功したら CRLF を LF に正規化して trim した標準出力を返す。
//   3. 失敗したら message/stdout/stderr を連結した Error を作り、一時エラー判定に使う。
//   4. 再試行しない場合は「元の」err をそのまま投げる（code や signal を呼び出し側で判定できるように）。
// `for (let attempt = 0; ; attempt++)` は終了条件なしのループで、return か throw でのみ抜ける。
function execA1(args: string[], retry: boolean): string {
  for (let attempt = 0; ; attempt++) {
    try {
      return execFileSync(A1_BINARY, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        timeout: A1_TIMEOUT_MS,
      })
        .toString()
        .replace(/\r\n/g, '\n')
        .trim();
    } catch (err) {
      const e = err as {
        message?: string;
        stdout?: Buffer | string;
        stderr?: Buffer | string;
      };
      const rebuilt = new Error(
        [
          e.message ?? '',
          e.stdout?.toString() ?? '',
          e.stderr?.toString() ?? '',
        ].join('\n'),
      );
      if (
        retry &&
        attempt < MAX_RETRIES &&
        TRANSIENT_RE.test(rebuilt.message)
      ) {
        const delay = BASE_DELAY_MS * (attempt + 1);
        // The sibling gh.ts prints one trace line per retry; a silent 3–9 s
        // blocking sleep reads as a hang in CI logs.
        // gh.ts と同様に再試行するたびに一行記録する。
        // 3～9秒の待機中に何も出ないと CI ログでは停止したように見える。
        process.stderr.write(
          `a1 transient error (attempt ${attempt + 1}/${MAX_RETRIES}), retrying in ${delay}ms…\n`,
        );
        sleepSync(delay);
        continue;
      }
      throw err;
    }
  }
}

/** Run `a1` with args and return trimmed stdout. Idempotent reads ride a
 *  transient retry. */
// 引数を渡して `a1` を実行し、前後の空白を除いた標準出力を返す。
// べき等な読み取りは一時的な失敗時に再試行する。
export function a1(...args: string[]): string {
  return execA1(args, true);
}

/** Run `a1` for a WRITE — exactly once, never retried. A transient retry
 *  after the server ACCEPTED the call would duplicate the write (a
 *  double-posted comment), so a write surfaces its first error and the
 *  caller reports what already landed. */
// 書き込み用に `a1` を一回だけ実行する。
// サーバーの受理後に再試行すると、コメントの二重投稿など同じ書き込みを繰り返す恐れがある。
// 最初のエラーを伝え、すでに反映された内容は呼び出し元が報告する。
export function a1Once(...args: string[]): string {
  return execA1(args, false);
}

/** Run `a1 … --format json` and parse the result. The long `--format` flag is
 *  the one every a1 subcommand accepts (`workitem get` has no `-f` shorthand). */
// `a1 … --format json` を実行し、結果を解析する。
// `workitem get` には短縮形の `-f` がないため、全サブコマンドで使える `--format` を使う。
export function a1Json<T>(...args: string[]): T {
  return JSON.parse(a1(...args, '--format', 'json')) as T;
}

/** The JSON shape of `a1Once` — the WRITE that reads its result back (the
 *  created comment's id). TOLERANT on purpose, and only here: an exec
 *  failure propagates (the write genuinely failed), but once the exec
 *  SUCCEEDED the write is ACCEPTED — an answer that then fails to parse is
 *  a platform anomaly, not a failed post, and must degrade to `undefined`
 *  ("landed, result unreadable"). A throw instead would let the caller
 *  count an accepted comment as unposted and re-run it into a duplicate. */
// 作成したコメント ID など書き込み結果を読み取るための `a1Once` の JSON 版。
// この関数に限り解析失敗には寛容にする。
// 実行自体の失敗は書き込み失敗として伝播するが、実行に成功した後の解析失敗は投稿受理後のプラットフォームの異常なので、undefined（「反映済みだが結果を読めない」）を返す。
// ここで例外を投げると、呼び出し元が未投稿と数えて二重投稿しかねない。
export function a1JsonOnce<T>(...args: string[]): T | undefined {
  // 【補足】a1Once は例外を投げうる（実行失敗＝書き込み失敗）。JSON.parse だけを try で囲む点が要点。
  const raw = a1Once(...args, '--format', 'json');
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * The oldest `a1` this provider runs against. The provider's platform facts
 * — the `mr comment create --file/--line/--message` flags, the native
 * `mr approve`, and stable `--format json` output across every subcommand
 * it calls — were probed against a1 0.1.90 (the facts table in
 * docs/design/2026-08-13-review-platform-provider-abstraction.md; open
 * question Q1 resolved to the probed version, since nothing older was
 * verified). An older install is missing flags the provider passes and
 * fails obscurely deep in a review; the floor turns that into a
 * first-run error whose message names the remedy.
 */
// このプロバイダーがサポートする最も古い `a1` のバージョン。
// `mr comment create --file/--line/--message`、標準の `mr approve`、使用する全サブコマンドで安定した `--format json` 出力を a1 0.1.90 で確認した。
// docs/design/2026-08-13-review-platform-provider-abstraction.md の確認表と問い Q1 を参照。
// それ以前は未検証なので、確認できた版を下限とした。
// 古い版では必要なフラグが欠けてレビューの途中で失敗するため、初回の検査で対処方法とともに案内する。
export const A1_MIN_VERSION = '0.1.90';

/** The `major.minor.patch` triple of an `a1 --version` line such as
 *  `a1 version 0.2.51 (2026-08-20)`. Anchored at the `version` token
 *  first — a banner that prints a dotted build date BEFORE the version
 *  must not supply the triple the floor compares; the bare-triple parse
 *  is the fallback for a variant that dropped the token. */
// `a1 version 0.2.51 (2026-08-20)` などの `a1 --version` の出力から `major.minor.patch` の三要素を読む。
// ドット区切りのビルド日付が先に出ても誤って採用しないよう、まず `version` の直後を探す。
// その語がない形式に限り、三つの数字を直接探す。
// 【補足】戻り値型 `[number, number, number] | undefined` はタプル型とのユニオン型。
// `??` は左辺が null/undefined のときだけ右辺を評価する（RegExp.exec は不一致で null を返す）。
export function parseA1Version(
  out: string,
): [number, number, number] | undefined {
  const m =
    /version[^\d]*(\d+)\.(\d+)\.(\d+)/i.exec(out) ??
    /(\d+)\.(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Numeric component-wise compare — a lexicographic one reads 0.10.0 < 0.9.0. */
// 各要素を数値で比較する。
// 辞書順では 0.10.0 が 0.9.0 より小さくなってしまう。
export function a1VersionAtLeast(
  version: [number, number, number],
  floor: [number, number, number],
): boolean {
  // 【補足】上位の要素から順に比べ、最初に異なる要素で大小が決まる。全要素が等しければ下限ちょうどなので true。
  for (let i = 0; i < 3; i++) {
    if (version[i] !== floor[i]) return version[i] > floor[i];
  }
  return true;
}

/** The cause inside a failure message, extracted ONCE for the transport —
 *  shape-aware, because two shapes arrive. An execFileSync failure BEGINS
 *  with the fixed "Command failed: <argv>" / "spawnSync a1 <errno>"
 *  preamble, so line zero is NEVER the cause there: the cause is the first
 *  NON-empty line after it, and a failure with no cause line (a killed
 *  child with no stderr) returns '' — falling back to the preamble would
 *  disclose a fixed constant AS the cause. A message WITHOUT the preamble
 *  IS the cause: the provider's own throws (mrView's no-mergeRequest
 *  refusal, a1Json's JSON.parse SyntaxError) are single-line diagnostics,
 *  and a preamble-blind slice(1) discarded exactly the line these warnings
 *  exist to surface. Both a1 and git invocations share the exec shape. */
// 通信処理のエラーから原因を取り出す規則を一つにまとめ、到着する二つの形式を区別する。
// execFileSync の失敗は「Command failed: <argv>」または「spawnSync a1 <errno>」の定型行で始まるため、原因はその後の最初の空でない行。
// 強制終了で stderr がないなど原因行がなければ空文字列を返し、定型文を原因にしない。
// 定型行のないメッセージは自身が原因である。
// mrView の mergeRequest 不在や a1Json の JSON.parse による SyntaxError など、プロバイダー自身の例外は一行なので、一律に slice(1) すると警告で伝えるべき診断行を失う。
// a1 と git のどちらの実行エラーも同じ形式を使う。
// 【補足】例: "Command failed: a1 repo mr view 12\n\nError: not found" → "Error: not found"。
// "Unexpected token < in JSON" のように定型行がなければ先頭行がそのまま原因になる。
export function execErrorCause(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const lines = message.split('\n').map((l) => l.trim());
  const candidates = /^(Command failed:|spawnSync |spawn )/.test(message)
    ? lines.slice(1)
    : lines;
  return candidates.find(Boolean) ?? '';
}

/**
 * The authenticated Aone account — the `account` field of `a1 auth whoami`.
 * cleanup's bypass audit filters the MR's comment list by it (the author
 * arm, design D8). A missing or unreadable account THROWS: matching nothing
 * would read exactly like a clean window, and a tripwire whose off state is
 * indistinguishable from its all-clear state is off.
 */
// `a1 auth whoami` の `account` で示される認証済み Aone アカウント。
// cleanup はチェックを経由しない投稿の監査でこのアカウントを使い、MR のコメント一覧を投稿者で絞る（設計 D8）。
// アカウントがないか読めない場合は例外にする。
// 一致する項目がゼロだと、監査が動いていないのに問題なしの期間と区別できなくなるため。
export function aoneWhoamiAccount(): string {
  let out: { account?: unknown } | null;
  try {
    out = a1Json<{ account?: unknown } | null>('auth', 'whoami');
  } catch (err) {
    // A parse failure names the command, mirroring a1CommentList — the
    // skip note must say WHAT failed; an exec failure rethrows untouched.
    // 解析失敗にコマンド名を添える。
    // a1CommentList と同様に、スキップ理由で何が失敗したか示すため。
    // 実行そのものの失敗は変更せず投げ直す。
    if (err instanceof SyntaxError) {
      throw new Error('a1 auth whoami returned an unexpected shape');
    }
    throw err;
  }
  // A literal `null` answer PARSES, so it clears the SyntaxError arm;
  // without its own check the property access below throws an untagged
  // TypeError and the skip note names no command.
  // `null` は JSON として解析でき、SyntaxError にはならない。
  // 個別に検査しなければ、後続のプロパティ参照でコマンド名のない TypeError が出て、スキップ理由から失敗したコマンドが分からなくなる。
  if (
    out === null ||
    typeof out.account !== 'string' ||
    out.account.trim() === ''
  ) {
    throw new Error('a1 auth whoami returned no account');
  }
  return out.account;
}

/**
 * Fail fast with an actionable message when `a1` cannot run, and return the
 * authenticated account. Three failure states, three distinct remedies: a
 * missing or not-runnable binary (ENOENT/EACCES/ENOEXEC — the dominant
 * first-run state for this dependency) → install; a version below
 * A1_MIN_VERSION → upgrade; an unauthenticated login → `a1 auth login`.
 * The checks run in that order — presence, then version, then auth — so
 * a stale install is named BEFORE a login that upgrading would invalidate
 * anyway. The whoami runs ONCE, `--format json`: the JSON spelling fully
 * subsumes a plain auth gate, so presubmit reads its self-MR comparison
 * account off this call instead of spawning a second whoami (which retried
 * its own delays a second time under the same transient outage, and could
 * throw uncaught after the report's graceful path had already been
 * decided). An EXEC-successful answer that does not parse or names no
 * account returns '': the exec's success already proves the auth state,
 * and an unreadable account fails presubmit's self-MR comparison soft,
 * like the GitHub path's empty login.
 */
// `a1` を実行できなければ対処方法を示して早期終了し、実行できれば認証済みのアカウントを返す。
// 失敗は実行可能性、バージョン、認証の順に調べる。
// バイナリが見つからないか実行できない（初回に多い ENOENT/EACCES/ENOEXEC）場合はインストール、A1_MIN_VERSION 未満なら更新、未ログインなら `a1 auth login` を案内する。
// 更新でログインが無効になる場合もあるため、古い版を先に知らせる。
// whoami は `--format json` で一度だけ実行し、通常形式の認証確認も兼ねる。
// presubmit が自分の MR かどうかを調べるアカウントもここから取る。
// 以前の二度目の whoami は同じ一時障害で再び待機し、報告のための穏当な処理を選んだ後で未捕捉の例外になることがあった。
// コマンドが成功すれば認証は確認できているので、解析できないかアカウント名がなければ空文字列を返す。
// GitHub の空ログインと同様、presubmit は自分の MR の比較だけを緩めて続行する。
// 【補足】呼び出し元: commands/review/presubmit.ts と comment-status.ts（Aone プラットフォームの場合）。
// 処理の流れ: (1) `a1 --version` で存在とバージョン下限を確認 → (2) `a1 auth whoami --format json` で認証確認
// → (3) 返ってきた JSON から account を取り出して返す。
// 例外を投げるのは「対処方法が明確な失敗」だけで、判定不能な状況は警告（stderr）を出して続行する（fail-open）。
export function ensureAoneAuthenticated(): string {
  // `a1 --version` is a local op — no auth, no network — so it can precede
  // the login check.
  // `a1 --version` は認証もネットワークも使わないローカル操作なので、ログイン確認より先に行える。
  let versionOut: string | undefined;
  try {
    versionOut = a1('--version');
  } catch (err) {
    // EACCES/ENOEXEC join ENOENT: a present-but-not-runnable a1 (chmod a-x,
    // a half-finished update) has the same remedy as a missing one — and a
    // fall-through here lands in whoami, which blames the login: the one
    // remedy a permissions problem cannot be fixed by.
    // EACCES と ENOEXEC は ENOENT と同じ扱い。
    // 実行権限がない、更新が中断したなど、a1 が存在しても実行できなければ、解決手段はバイナリがない場合と同じ。
    // ここで whoami を実行するとログインの問題と誤診し、権限の不備に効かない方法を案内してしまう。
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC') {
      throw new Error(
        'a1 CLI not found on PATH or not executable — install the `a1` CLI first.',
      );
    }
    // The binary runs but the version probe failed — no floor ruling is
    // possible. Absent evidence, not evidence of absence: fall through to
    // the auth check rather than refusing an a1 whose `--version` this
    // check merely cannot read — disclosed, like the unparseable-output
    // arm below.
    // バイナリは起動するがバージョンの照会に失敗したため、下限は判定できない。
    // 読み取れなかっただけの `--version` を古い版の証拠とはせず、下の解析不能時と同様、状況を明示して認証確認に進む。
    if ((err as { signal?: string }).signal) {
      // The 120 s deadline kills the child — signal set, usually no
      // stderr, so a single-line message no cause extraction can read.
      // The whoami catch classifies the identical anomaly the same way.
      // 120秒の期限に達して子プロセスを終了した場合、シグナルは設定されるが、通常は stderr がなく、原因を抽出できない一行のメッセージしかない。
      // whoami の catch でも同じように分類する。
      process.stderr.write(
        `WARNING: the a1 version probe timed out or was killed (check ` +
          `the network / a1 install) — the review provider requires ` +
          `a1 >= ${A1_MIN_VERSION}; continuing without a floor ruling.\n`,
      );
    } else {
      const why = execErrorCause(err);
      process.stderr.write(
        `WARNING: the a1 version probe failed` +
          (why ? ` (${JSON.stringify(why.slice(0, 80))})` : '') +
          ` — the review provider requires a1 >= ${A1_MIN_VERSION}; ` +
          `continuing without a floor ruling.\n`,
      );
    }
  }
  if (versionOut !== undefined) {
    // The constant parses — the `!` is a compile-time formality.
    // 定数は正しく解析できるため、`!` はコンパイル時の型のために付ける。
    const floor = parseA1Version(A1_MIN_VERSION)!;
    const version = parseA1Version(versionOut);
    if (version === undefined) {
      // Disclosed fail-open: an unreadable version gets the benefit of the
      // doubt (a variant output format is not a stale install), and a
      // genuine staleness still fails later on its missing flags — but at
      // least this run was warned what the provider expects.
      // 表示形式が違うだけでは古い版と決まらないため、バージョンを読めないことを明示して続行する。
      // 実際に古ければ後で未対応のフラグで失敗するが、少なくとも今回の実行では必要なバージョンを事前に知らせている。
      process.stderr.write(
        `WARNING: could not read the a1 version from ` +
          `${JSON.stringify(versionOut.slice(0, 80))} — the review ` +
          `provider requires a1 >= ${A1_MIN_VERSION}; continuing.\n`,
      );
    } else if (!a1VersionAtLeast(version, floor)) {
      throw new Error(
        `a1 ${version.join('.')} is older than the ${A1_MIN_VERSION} this ` +
          `review provider requires — it depends on the comment-create ` +
          `flags and stable \`--format json\` output introduced there. ` +
          `Upgrade the a1 CLI (https://code.alibaba-inc.com/aone/a1) ` +
          `and retry.`,
      );
    }
  }
  let raw: string;
  try {
    raw = a1('auth', 'whoami', '--format', 'json');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('a1 CLI not found on PATH — install the `a1` CLI first.');
    }
    const e = err as Error & { signal?: string };
    // The 120 s deadline kills the child (signal set, usually no stderr); a
    // persistent network failure is also not an auth state. Neither is
    // remedied by `a1 auth login`.
    // 120秒の期限に達したときは子プロセスが終了し、シグナルが設定され、通常 stderr はない。
    // 継続的なネットワーク障害も認証状態とは無関係で、どちらも `a1 auth login` では解決しない。
    if (e.signal) {
      throw new Error(
        'a1 auth check timed out or was killed — check the network / a1 install.',
      );
    }
    const cause = execErrorCause(err);
    // Neutral on purpose: this fall-through covers MORE than a missing login
    // — a persistent network failure whose message TRANSIENT_RE does not
    // match (ENOTFOUND, a proxy 403) lands here too, and `a1 auth login`
    // cannot fix that class. Lead with the cause, offer the login only as a
    // conditional remedy.
    // ここに来るのは未ログインだけではないので、原因を決めつけない。
    // TRANSIENT_RE に一致しない継続的なネットワーク障害（ENOTFOUND、プロキシの 403 など）も該当し、`a1 auth login` では直らない。
    // 先に原因を示し、ログインは該当する場合の対処法として案内する。
    throw new Error(
      `a1 auth check failed` +
        (cause ? ` — ${cause}` : '') +
        ` (if you have not logged in, run \`a1 auth login\`)`,
    );
  }
  try {
    const out = JSON.parse(raw) as { account?: unknown };
    return typeof out.account === 'string' ? out.account.trim() : '';
  } catch {
    return '';
  }
}
