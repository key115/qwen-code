/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review drive`: start something, wait until it is actually up, drive it,
// and capture what it did — as facts, not as a guess about how long to sleep.
//
// The maintainer verification this borrows from is the highest-yield review
// technique in this repo's history: build the PR, run the real product, watch
// what it does. Measured across 260 of those sessions, the mechanical half is
// the same every time and it is done by hand every time — and two of its three
// steps are done by GUESSING:
//
//   - **81% waited with `sleep N`**, and only 36% polled for a readiness
//     signal. A `sleep 2` that lands before the daemon binds its port makes
//     `capture-pane` return an empty screen, and an empty screen reads as "the
//     feature does not work". That is a false negative produced by the harness,
//     and it is silent — which is the one failure mode this pipeline treats as
//     worse than a missed finding.
//   - **74% captured one screenful** with no way to know whether the command
//     had finished. A capture taken mid-write is a truncated observation
//     presented as a complete one.
//   - **87% cleaned up by hand**, with `pkill -f <a name they made up>` plus a
//     `kill-server`. What the previous round leaked, the next round inherits.
//
// So this command owns exactly those three: **ready or not** (polled, with the
// wait reported), **finished or not** (a sentinel the driven script must reach,
// with its exit code), and **cleaned up regardless** (a named server this
// command owns end to end). What to drive and what the output means stay with
// the caller — the same split `build-test` and `test-delta` already draw.
//
// Nothing here interprets the captured text. A run that never became ready, or
// never reached its sentinel, reports what it observed AND that the observation
// is partial; it does not hand back a screenful and let the reader assume it is
// the whole story.
//
// 日本語
// `qwen review drive`: 何かを起動し、本当に立ち上がるまで待ち、操作（drive）し、その結果を記録する。
// 「何秒 sleep すればよいか」という推測ではなく、事実として記録する。
//
// これが取り入れているメンテナーの検証手順は、このリポジトリの歴史で最も成果の高いレビュー手法である:
// PR をビルドし、実際の製品を動かし、何が起きるかを見る。260 回分のセッションを測ると、
// 機械的な部分は毎回同じで毎回手作業であり、しかも 3 手順のうち 2 つは「推測」で行われていた:
//
//   - **81% が `sleep N` で待ち**、準備完了の合図をポーリングしたのは 36% だけ。デーモンがポートを
//     bind する前に `sleep 2` が終わると `capture-pane` は空画面を返し、空画面は「機能が動かない」と読まれる。
//     これはハーネス（harness）が作り出した偽陰性（false negative）で、しかも気付かれない。
//     このパイプラインでは、指摘の見落としよりも悪いとみなす唯一の失敗パターンである。
//   - **74% が 1 画面分だけを取得**し、コマンドが終わったかどうかを知る手段がなかった。
//     書き込み途中の取得は、切り詰められた観測を完全なものとして提示することになる。
//   - **87% が手作業で後片付け**し、`pkill -f <自分で考えた名前>` と `kill-server` を使っていた。
//     前のラウンドが漏らしたものは次のラウンドが引き継ぐ。
//
// そこでこのコマンドはその 3 つだけを担う: **準備できたか否か**（ポーリングし、待ち時間も報告）、
// **終わったか否か**（操作対象スクリプトが到達すべき番兵（sentinel）と、その終了コード）、
// **必ず後片付け**（このコマンドが最初から最後まで所有する名前付き tmux サーバー）。
// 何を操作するか、出力が何を意味するかは呼び出し側に残す。`build-test` や `test-delta` と同じ分担である。
//
// ここでは取得したテキストを一切解釈しない。準備完了にならなかった、または番兵に到達しなかった実行は、
// 観測した内容と「その観測は部分的である」ことを報告する。1 画面分を返して、読み手にそれが
// 全体だと思い込ませることはしない。

// 【補足】このファイルの役割: `/review` の検証（verify）段階で、検証担当エージェントが PR を実際に動かして
// 確かめるためのサブコマンド。tmux の専用サーバー上でスクリプトを実行し、結果を JSON（DriveReport）で返す。
// - 呼び出し方は lib/agent-briefs.ts の検証担当向け指示書に書かれ、エージェントがシェルから実行する。
// - 登録元: packages/cli/src/commands/review.ts（driveCommand）。
// - ab-drive.ts（同じ操作を 2 系統で比較する A/B 版）が、ここの安全規則やヘルパー（wrapScript,
//   readCapped, spawnExec など）を import して共有する。
// 処理の流れ: 引数検証 → サンドボックス確認 → 古い tmux サーバー削除 → 準備完了をポーリング →
// ラッパースクリプト生成 → tmux で実行 → ログと番兵ファイルをポーリング → 後片付け → 報告作成。
// 待機はすべて同期処理（spawnSync と Atomics.wait）で、イベントループを回さない点が特徴。

import type { CommandModule } from 'yargs';
import { bundleStalenessNotices } from './lib/stale-bundle.js';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  statSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  constants,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  describeExecutionBoundary,
  refuseHostExecutionPhase,
  type ReviewExecutionBoundary,
} from './lib/sandboxed-exec.js';

/** Why a drive stopped. Every value is a fact about the run, not a verdict. （drive が停止した理由。どの値も実行についての事実であり、合否判定ではない。） */
// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、値は JSON にそのまま出る文字列。
export type DriveOutcome =
  /** The sentinel was reached; `exitCode` is the driven script's own. （番兵に到達した。`exitCode` は操作対象スクリプト自身の終了コード。） */
  | 'completed'
  /** Readiness never arrived within the budget — nothing was driven. （制限時間内に準備完了にならず、何も操作していない。） */
  | 'not-ready'
  /** Driven, but the sentinel never appeared before the deadline. （操作はしたが、期限までに番兵が現れなかった。） */
  | 'timed-out'
  /** Stopped because its output crossed the log cap — no verdict, by design. （出力がログ上限を超えたため停止した。設計上、判定は出さない。） */
  | 'overflowed'
  /** The harness itself could not run (no tmux, server would not start). （ハーネス自体が動かせなかった（tmux がない、サーバーが起動しないなど）。） */
  | 'unavailable';

// 【補足】このコマンドの出力（標準出力と --out ファイルに JSON で書く）。読み手は observed で分岐すること。
export interface DriveReport {
  outcome: DriveOutcome;
  /**
   * True only for `completed`. The gate every reader should branch on, for the
   * reason `base-tree` has one: an observation from a run that never finished
   * is not a weaker observation of the same thing, it is a different thing.
   *
   * 日本語
   * `completed` のときだけ true。読み手は必ずこれで分岐すべきで、理由は `base-tree` に同様のものがあるのと同じ:
   * 終わらなかった実行からの観測は「同じものの弱い観測」ではなく、別物である。
   */
  observed: boolean;
  /** The driven script's exit code; null unless `outcome` is `completed`. （操作対象スクリプトの終了コード。`outcome` が `completed` 以外なら null。） */
  exitCode: number | null;
  /** Milliseconds spent waiting for readiness — reported even when it arrived. （準備完了を待った時間（ミリ秒）。準備完了になった場合も報告する。） */
  readyAfterMs: number | null;
  /** Milliseconds from drive start to sentinel (or to the deadline). （操作開始から番兵（または期限）までの時間（ミリ秒）。） */
  droveForMs: number;
  /** Everything the pane held, trimmed. Partial unless `observed`. （ペインが保持していた内容全体を切り詰めたもの。`observed` でなければ部分的。） */
  output: string;
  /** True when `output` was cut by the capture cap rather than by the sentinel. （`output` が番兵ではなく取得上限で切られた場合に true。） */
  truncated: boolean;
  /** A stale server from an earlier run that this one had to kill first. （以前の実行で残った古いサーバーを、今回最初に停止する必要があったかどうか。） */
  killedStale: boolean;
  /**
   * Facts read back out of THIS run's own output, one per `--capture`.
   *
   * A RECORD of the run, never an input to it. Extraction happens after the
   * drive loop has ended, so nothing here can reach a request the script has
   * already made — and treating it as though it could is worse than not
   * capturing at all: a script that addressed 8931 while the service logged
   * 8932 completes with `observed: true` beside `captured.baseUrl` of 8932,
   * and nothing in the report contradicts it, so a witness quoting that
   * address attributes 8931's readings to the daemon on 8932. The script has
   * to derive the address from the service's own output before its first
   * request; what this field then adds is evidence that the address it used
   * is the one the service printed. The verify brief carries the recipe.
   *
   * The address a service actually bound is the motivating one, and it is not
   * the address it was asked for: `qwen serve` handed a taken port prints
   * `port 8931 is in use, trying 8932...` and listens on the next one. A caller
   * that goes on addressing its requested port then reads a DIFFERENT, stale
   * process for the rest of the run — and every number it reports is about that
   * process, while the drive completes and looks exactly like a clean one.
   * Measured: a full verification cycle spent on a daemon that was not the one
   * under test.
   *
   * `null` when nothing was captured — the pattern never matched, or it
   * declares a group the match left unfilled. That is a different fact from a
   * captured empty string, and only the second is a measurement.
   *
   * `''` is narrower than it looks, and the narrowing is the pattern's rather
   * than the service's: it means the pattern matched and its group captured
   * zero characters, which a `*`-quantified group does wherever it is anchored
   * — `pid=(\d*)` returns `''` against `pid=abc`. A pattern meant to tell
   * "printed nothing" from "printed something" needs `+`, not `*`.
   *
   * Absent entirely when nothing was captured, so a report from a drive that
   * asked for nothing does not claim an empty result set.
   *
   * 日本語
   * この実行自身の出力から読み戻した事実で、`--capture` 1 個につき 1 項目。
   *
   * これは実行の「記録」であり、実行への「入力」ではない。抽出は drive のループ終了後に行うため、
   * スクリプトがすでに送ったリクエストには一切届かない。届くかのように扱うのは取得しないより悪い:
   * スクリプトが 8931 番に送っている一方でサービスが 8932 番と出力した場合、`observed: true` と
   * `captured.baseUrl` = 8932 が並んで完了し、レポート中に矛盾が何もない。するとそのアドレスを引用した
   * 証言（witness）は、8931 で得た値を 8932 のデーモンのものだと誤認する。スクリプトは最初のリクエストの前に
   * サービス自身の出力からアドレスを導く必要があり、このフィールドは「使ったアドレスがサービスの出力した
   * アドレスと同じである」という証拠を足すにすぎない。手順は検証担当の指示書に書いてある。
   *
   * 動機となった例は、サービスが実際に bind したアドレスが、要求したアドレスと異なるケース:
   * `qwen serve` は使用中のポートを渡されると `port 8931 is in use, trying 8932...` と出力して次のポートで待ち受ける。
   * 要求したポートに送り続ける呼び出し側は、残りの実行中ずっと「別の古いプロセス」を読むことになり、
   * 報告する数値はすべてそのプロセスについてのものになる。一方で drive は正常に完了し、きれいな実行と
   * 見分けがつかない。実測: 検証 1 サイクル丸ごとが、テスト対象でないデーモンに費やされた。
   *
   * 何も取得できなかった場合（パターンが一致しない、または宣言したグループが埋まらなかった）は `null`。
   * これは空文字列を取得したこととは別の事実で、後者だけが測定値である。
   *
   * `''` は見た目より意味が狭く、その狭さはサービスではなくパターンに由来する: パターンが一致し、
   * グループが 0 文字を取得したという意味で、`*` で量化したグループはどこに固定しても起こり得る
   * （`pid=(\d*)` は `pid=abc` に対して `''` を返す）。「何も出力しなかった」と「何か出力した」を区別したい
   * パターンは `*` ではなく `+` を使う必要がある。
   *
   * 何も取得しなかった場合はフィールド自体を省く。何も要求しなかった drive のレポートが
   * 「結果が空だった」と主張しないようにするため。
   * 【補足】Record<string, string | null> は「キーが文字列、値が文字列か null」の辞書型（Java の Map<String, String> に近い）。
   */
  captured?: Record<string, string | null>;
  note: string;
  /** Structured execution boundary metadata for this host tmux drive. （このホスト上の tmux drive に関する、構造化された実行境界（サンドボックス）のメタデータ。） */
  executionBoundary?: ReviewExecutionBoundary;
}

// 【補足】runDrive() の引数。yargs の解析結果（ハイフン付きオプションはキャメルケースにも変換される）をそのまま渡す。
export interface DriveArgs {
  /** The script to drive. Runs inside the tmux window; its exit code is captured. （操作するスクリプト。tmux ウィンドウ内で実行し、終了コードを取得する。） */
  script: string;
  /** Working directory for both the readiness probe and the script. （準備確認コマンドとスクリプトの両方の作業ディレクトリ。） */
  cwd: string;
  /**
   * Shell command polled until it exits 0 — the readiness signal. Omit it and
   * the drive starts immediately, which is honest for a script that has nothing
   * to wait for and dishonest for anything that binds a port.
   *
   * 日本語
   * 終了コード 0 になるまでポーリングするシェルコマンド（準備完了の合図）。省略すると drive はすぐ始まる。
   * 待つものがないスクリプトなら正しいが、ポートを bind するものに対しては不誠実な結果になる。
   */
  ready?: string;
  /** Seconds to wait for readiness before giving up. （準備完了を待つ秒数。超えたら諦める。） */
  readyTimeout: number;
  /** Seconds to wait for the sentinel after the drive starts. （drive 開始後に番兵を待つ秒数。） */
  timeout: number;
  out?: string;
  /**
   * tmux server name. Namespaced per run so a leaked server from another PR
   * cannot be captured from, or killed, by this one.
   *
   * 日本語
   * tmux のサーバー名。実行ごとに名前空間を分け、別の PR が漏らしたサーバーを今回の実行が
   * 取得したり停止したりしないようにする。
   */
  server: string;
  /**
   * `name=<regex>` pairs read back out of the drive's own output. Repeatable.
   * Capture group 1 when the pattern has one, the whole match otherwise.
   *
   * 日本語
   * drive 自身の出力から読み戻す `name=<正規表現>` の組。繰り返し指定できる。
   * パターンにキャプチャグループがあればグループ 1、なければ一致全体を取る。
   */
  capture?: string[];
  /** Test seam — production shells out for real. （テスト用の差し替え口。本番では実際にプロセスを起動する。） */
  exec?: (
    cmd: string,
    args: string[],
    input?: string,
    timeoutMs?: number,
    killSignal?: NodeJS.Signals,
  ) => ExecResult;
  /** Test seam — production derives it from `server`. （テスト用の差し替え口。本番では `server` から導く。） */
  logPath?: string;
}

// 【補足】外部コマンド実行の結果。status が null なのはタイムアウトやシグナルで終了した場合。
export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * A tmux server name this command is willing to own.
 *
 * It is used twice — as a path segment under the temp dir, and inside the shell
 * line tmux runs — and it was safe in neither. Measured: `--server
 * '../../PWNED'` put `drive.sh` and its log at the FILESYSTEM ROOT, because
 * `join(tmpdir(), 'qwen-review-drive-' + server)` normalises the `..` away; and
 * a name holding `;` splits the `bash <script> > <log>` line into further
 * commands. The value is operator-supplied today, but this command exists to be
 * called from a review that builds its arguments programmatically — a name
 * derived from a branch or a PR title is one small step away, and neither of
 * those is ours to trust. The paths below are quoted as well: a charset this
 * narrow makes quoting redundant, and redundant is the point — the next person
 * to widen the charset should not also have to notice the shell line.
 *
 * 日本語
 * このコマンドが所有してよい tmux サーバー名。
 *
 * この名前は 2 か所で使われる。一時ディレクトリ下のパス要素と、tmux が実行するシェル行の中である。
 * そして以前はどちらでも安全ではなかった。実測: `--server '../../PWNED'` で drive.sh とそのログが
 * ファイルシステムのルートに置かれた。`join(tmpdir(), 'qwen-review-drive-' + server)` が `..` を正規化して消すためである。
 * また `;` を含む名前は `bash <script> > <log>` の行を別のコマンドに分割する。現在の値は操作者が渡すものだが、
 * このコマンドはプログラム的に引数を組み立てるレビューから呼ばれるために存在する。ブランチ名や PR タイトルから
 * 導いた名前まではあと一歩で、どちらも信頼できるものではない。下のパスはクォートもしている。
 * これほど狭い文字種ならクォートは冗長だが、冗長であることが目的で、次に文字種を広げる人が
 * シェル行にまで気付かなくても済むようにしている。
 */
// Exported (with the log cap and the two poll helpers below) for `ab-drive`,
// which owns the same tmux/sentinel mechanics across two arms and must not
// re-derive them — a second copy of a safety rule is where the two drift.
// ログ上限や下の 2 つのポーリング用ヘルパーと一緒に `ab-drive` のために export している。ab-drive は
// 2 系統にわたって同じ tmux／番兵の仕組みを持つので、再実装してはならない。安全規則の 2 つ目のコピーは
// 両者がずれていく原因になる。
// 【補足】先頭は英数字、以降は英数字・ドット・ハイフン・アンダースコアで最大 64 文字。`/` や `;` や空白を含められない。
export const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Single-quote a path for `bash -lc`, closing over any embedded quote. （`bash -lc` 用にパスをシングルクォートで囲み、中に含まれるクォートも閉じて扱う。） */
// 【補足】例: it's → 'it'\''s'。いったんクォートを閉じ、エスケープした ' を挟んで再度開く、シェルの定番の書き方。
export function shellQuote(v: string): string {
  return `'${v.split("'").join(`'\\''`)}'`;
}

/** Cap the captured pane the way build-test caps command output. （build-test がコマンド出力を制限するのと同じ方法で、取得したペインに上限を設ける。） */
const CAPTURE_MAX = 200_000;

/**
 * Bounds on `--capture`. Small on purpose: this exists to lift a handful of
 * run-derived facts out of a log — an address, a pid, a chosen path — not to
 * become a reporting language. A caller who wants more than this wants `jq`
 * over the log, which they already have.
 *
 * 日本語
 * `--capture` の上限。意図的に小さくしている。これはログから実行由来の事実をいくつか
 * （アドレス、pid、選ばれたパスなど）抜き出すためのもので、報告用の言語になるためのものではない。
 * それ以上が欲しい呼び出し側は、すでに手元にあるログに `jq` を使えばよい。
 */
const MAX_CAPTURES = 8;
/**
 * Bounds the pattern's LENGTH, not its running time: a nested quantifier like
 * `(a+)+$` — nine characters, well under this cap — backtracks exponentially
 * on a near-matching run, and extraction happens after the poll loop exits,
 * where `--timeout` no longer reaches. Measured growth is ~×3.5 per +2
 * characters, so a ~40-char near-miss is hours at 100% CPU with no report
 * ever written. Keep patterns linear; the verify brief says so where it tells
 * agents to author their own.
 *
 * 日本語
 * パターンの「長さ」を制限するもので、実行時間を制限するものではない。`(a+)+$` のような入れ子の量指定子は
 * 9 文字でこの上限を大きく下回るが、ほぼ一致する文字列に対して指数的にバックトラックする。しかも抽出は
 * ポーリングループ終了後に行うため `--timeout` が及ばない。実測では 2 文字増えるごとに約 3.5 倍に伸び、
 * 40 文字ほどのほぼ一致では CPU 100% で数時間かかり、レポートは書かれない。パターンは線形に保つこと。
 * 検証担当の指示書でも、エージェントが自分でパターンを書く箇所でそう伝えている。
 */
const MAX_CAPTURE_PATTERN = 200;
/** Capture names travel into a JSON key and a report a human reads. （取得名は JSON のキーや人が読むレポートに使われる。） */
const CAPTURE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/**
 * A captured value is the one output channel here with no cap anywhere else:
 * it comes out of the UNTRIMMED log before `trimCapture`, so one group could
 * otherwise carry megabytes into the report — which the handler writes to
 * BOTH stdout and the `--out` file — and the verify brief tells agents to
 * quote captured values in the witness. Symmetric with `trimCapture`: cut at
 * a bound, and say that it cut.
 *
 * 日本語
 * 取得した値は、ここ以外のどこにも上限がない唯一の出力経路である。`trimCapture` より前の、切り詰めていない
 * ログから取り出すため、1 つのグループが数 MB をレポートに持ち込み得る。そのレポートはハンドラーが
 * 標準出力と `--out` ファイルの両方に書き、検証担当の指示書は取得値を証言に引用するよう指示している。
 * `trimCapture` と対称に、上限で切り、切ったことを明示する。
 */
const CAPTURE_VALUE_MAX = 4096;

// 【補足】--capture 1 件を解析した結果。parseCaptureSpecs() が作り、extractCaptures() が使う。
export interface CaptureSpec {
  name: string;
  re: RegExp;
  /**
   * Whether the pattern declares a capturing group, decided when it is parsed
   * rather than from whether group 1 happened to participate in a match.
   *
   * Those are different questions and conflating them loses a value silently.
   * `(?:a(x))?b` against `b` matches with group 1 absent; a runtime
   * `m[1] ?? m[0]` then reports the WHOLE MATCH under a name whose pattern
   * asked for the group — the caller receives `"b"` where it asked for what
   * `x` matched, and nothing says a substitution happened. A pattern that
   * declares a group and did not fill it captured nothing, which is `null`.
   *
   * 日本語
   * パターンがキャプチャグループを宣言しているかどうか。一致時にグループ 1 が参加したかどうかではなく、
   * 解析時に決める。
   *
   * この 2 つは別の問いで、混同すると値が黙って失われる。`(?:a(x))?b` を `b` に適用するとグループ 1 なしで
   * 一致する。実行時に `m[1] ?? m[0]` とすると、グループを求めた名前の下に一致「全体」を報告してしまう。
   * 呼び出し側は `x` の一致を求めたのに `"b"` を受け取り、置き換えが起きたことは何も示されない。
   * グループを宣言して埋まらなかったパターンは何も取得しておらず、それは `null` である。
   */
  hasGroup: boolean;
}

/**
 * Does this pattern declare a capturing group?
 *
 * Counted by matching `<source>|` against the empty string — the alternation
 * always matches, and the result's length is 1 + the group count, which is the
 * standard way to ask this without parsing regex syntax. Guarded because it
 * builds a second pattern from the first: any source that survived
 * `new RegExp` should survive this too, and a source that somehow does not
 * falls back to "no group", which is the pre-existing whole-match behaviour
 * rather than a throw from a helper that only counts.
 *
 * 日本語
 * このパターンはキャプチャグループを宣言しているか？
 *
 * `<source>|` を空文字列に適用して数える。選択（alternation）の右側が空なので必ず一致し、結果配列の長さは
 * 「1 + グループ数」になる。正規表現の構文を解析せずにこれを調べる定番の方法である。最初のパターンから
 * 2 つ目のパターンを組み立てるので例外に備えている。`new RegExp` を通過したソースならこれも通るはずだが、
 * 万一通らなければ「グループなし」とみなす。数えるだけのヘルパーが例外を投げるより、従来の
 * 一致全体を返す動作に戻る方がよい。
 */
function declaresGroup(re: RegExp): boolean {
  try {
    return (new RegExp(`${re.source}|`).exec('')?.length ?? 1) > 1;
  } catch {
    return false;
  }
}

/**
 * Parse `--capture name=<regex>` pairs, or say why they cannot be used.
 *
 * Rejects rather than skips, and rejects the whole set rather than the bad
 * entry: a drive that quietly dropped one capture would report the others
 * beside a missing key, which reads as "the service never printed it" — the
 * one meaning `null` is reserved for. A malformed request is the caller's bug
 * and must not be able to disguise itself as a measurement.
 *
 * Split on the FIRST `=` only, because a regex may hold as many as it likes
 * (`--capture port=listening on \S+=(\d+)` is a legitimate pattern).
 *
 * 日本語
 * `--capture name=<正規表現>` の組を解析する。使えない場合はその理由を返す。
 *
 * 不正な項目は飛ばさず拒否し、しかも不正な 1 件だけでなく全体を拒否する。1 件を黙って落とした drive は、
 * 欠けたキーの横に残りの値を報告し、それは「サービスがその値を出力しなかった」と読まれる。これは `null` に
 * 予約された唯一の意味である。不正な要求は呼び出し側のバグであり、測定結果に見せかけられてはならない。
 *
 * 正規表現は `=` をいくつ含んでもよいので、最初の `=` だけで分割する
 * （`--capture port=listening on \S+=(\d+)` は正当なパターン）。
 * 【補足】戻り値は `{ specs }` か `{ error }` のどちらかのユニオン型。呼び出し側は `'error' in parsed` で判別する
 * （Java なら Result 型や例外で表すところを、例外を使わず値で返している）。
 */
export function parseCaptureSpecs(
  raw: readonly string[] | undefined,
): { specs: CaptureSpec[] } | { error: string } {
  if (!raw) return { specs: [] };
  if (raw.length === 0) {
    return {
      error:
        '--capture was given but holds no `name=<regex>` pair — an empty ask would run the whole drive and report identically to never having asked, and a malformed request must not be able to disguise itself.',
    };
  }
  if (raw.length > MAX_CAPTURES) {
    return {
      error: `--capture was given ${raw.length} patterns; the cap is ${MAX_CAPTURES}. This lifts a few run-derived facts out of the log, not a report format.`,
    };
  }
  const specs: CaptureSpec[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      return {
        error: `--capture ${JSON.stringify(entry)} is not \`name=<regex>\` — the name comes first, then one \`=\`, then the pattern (later \`=\` characters belong to the pattern).`,
      };
    }
    const name = entry.slice(0, eq);
    const pattern = entry.slice(eq + 1);
    if (!CAPTURE_NAME_RE.test(name)) {
      return {
        error: `--capture name ${JSON.stringify(name)} is not usable as a report key: letters, digits, underscore and dash, starting with a letter, max 32.`,
      };
    }
    if (seen.has(name)) {
      return {
        error: `--capture name ${JSON.stringify(name)} was given twice; one of the two would silently win.`,
      };
    }
    if (pattern.length === 0 || pattern.length > MAX_CAPTURE_PATTERN) {
      return {
        error: `--capture ${JSON.stringify(name)} needs a pattern of 1 to ${MAX_CAPTURE_PATTERN} characters.`,
      };
    }
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (err) {
      return {
        error: `--capture ${JSON.stringify(name)} is not a valid regular expression: ${(err as Error).message}`,
      };
    }
    seen.add(name);
    specs.push({ name, re, hasGroup: declaresGroup(re) });
  }
  return { specs };
}

/**
 * Read each pattern out of the drive's output.
 *
 * Against the UNTRIMMED log, not the report's `output`: `trimCapture` keeps the
 * tail, and the line a service prints when it binds is near the head — the one
 * value this feature exists for is exactly the one a trimmed capture loses.
 *
 * Group 1 when the pattern declares one, the whole match otherwise, so both
 * `listening on \S+` and `listening on (\S+)` do what they look like — and a
 * declared group the match left unfilled is `null`, not a quiet substitution
 * of the whole match under the same name.
 *
 * FIRST match, unlike `sentinelExitCode`'s last. The two are answering
 * different questions: the sentinel's decoys come from the driven script's own
 * text and the real one is written last by construction, whereas the value this
 * exists for is printed once, at startup, before anything else could have
 * echoed it. A caller who wants the most recent of several occurrences says so
 * in the pattern rather than having the rule chosen for them.
 *
 * A value longer than the cap is cut at it, keeping the head and naming the
 * full length — a service that prints one huge line under a pattern spanning
 * it must not put megabytes into the report.
 *
 * 日本語
 * 各パターンを drive の出力から読み取る。
 *
 * レポートの `output` ではなく、切り詰めていないログに対して行う。`trimCapture` は末尾を残すが、サービスが
 * bind 時に出力する行は先頭付近にある。この機能が存在する目的の値こそ、切り詰めた取得では失われる値である。
 *
 * パターンがグループを宣言していればグループ 1、そうでなければ一致全体を取る。これで `listening on \S+` も
 * `listening on (\S+)` も見た目どおりに動く。宣言したグループが埋まらなかった場合は `null` であり、
 * 同じ名前で一致全体を黙って代わりに返すことはしない。
 *
 * `sentinelExitCode` が「最後」の一致を使うのに対し、こちらは「最初」の一致を使う。両者は別の問いに答えている:
 * 番兵のおとり（decoy）は操作対象スクリプト自身のテキストから来るもので、本物は構造上最後に書かれる。一方、
 * ここで取りたい値は起動時に 1 回、他の何かがそれを echo し得るより前に出力される。複数回の出現のうち
 * 最新のものが欲しい呼び出し側は、規則を押し付けられるのではなくパターンでそう指定する。
 *
 * 上限より長い値は上限で切り、先頭を残して全体の長さを明記する。パターンにまたがる巨大な 1 行を出力する
 * サービスが、レポートに数 MB を持ち込まないようにするため。
 */
export function extractCaptures(
  output: string,
  specs: readonly CaptureSpec[],
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const { name, re, hasGroup } of specs) {
    const m = re.exec(output);
    // A pattern that declares a group is asking for the group. When it matched
    // but the group did not participate, nothing was captured — `null` — and
    // NOT the whole match, which would answer a question the caller did not
    // ask under the name it did.
    // グループを宣言したパターンはグループを求めている。一致したがグループが参加しなかった場合は
    // 何も取得していない（`null`）。一致全体ではない。一致全体を返すと、呼び出し側が尋ねた名前の下で、
    // 尋ねていない問いに答えることになる。
    const v = m ? (hasGroup ? (m[1] ?? null) : m[0]) : null;
    out[name] =
      v !== null && v.length > CAPTURE_VALUE_MAX
        ? `${v.slice(0, CAPTURE_VALUE_MAX)}... [truncated, ${v.length} characters total]`
        : v;
  }
  return out;
}

/**
 * Cap on the log FILE, not just on what gets reported from it.
 *
 * `trimCapture` bounds the string this command hands back; nothing bounded what
 * the driven script wrote. Measured: a loop printing 200k lines left a 9.9 MB
 * log on disk while the report stayed at 200 KB — and a drive script is
 * whatever the reviewer wrote, so there is no upper bound at all. This repo has
 * already paid for that once: `build-test`'s disk floors exist because an
 * `npm ci` filled the disk 33 seconds in and then failed every agent scheduled
 * after it.
 *
 * Enforced by WATCHING, not by piping through `head -c`. That was the first
 * attempt and it is worse than the problem: `head` exits at the cap, the writer
 * takes SIGPIPE mid-loop, and the EXIT trap then fires with `$?` from the last
 * successful echo. Measured — a script whose last statement was `exit 5` came
 * back `rc=0`. Not a lost verdict: a FABRICATED one, a failing run reported as
 * a clean pass. A run this command had to stop is not a run that finished, so
 * it gets its own outcome and no exit code at all.
 *
 * 日本語
 * 報告する内容だけでなく、ログ「ファイル」そのものの上限。
 *
 * `trimCapture` はこのコマンドが返す文字列を制限するが、操作対象スクリプトが書く量は何も制限していなかった。
 * 実測: 20 万行を出力するループで、レポートは 200 KB のままディスク上に 9.9 MB のログが残った。drive の
 * スクリプトはレビュー担当が書いたものなので上限がまったくない。このリポジトリは一度その代償を払っている:
 * `build-test` のディスク残量下限は、`npm ci` が 33 秒でディスクを埋め、その後に予定された全エージェントを
 * 失敗させたために存在する。
 *
 * `head -c` を通すのではなく「監視」によって強制する。最初はそうしたが、問題より悪かった: `head` が上限で
 * 終了すると書き込み側がループ途中で SIGPIPE を受け、EXIT トラップは最後に成功した echo の `$?` で発火する。
 * 実測: 最後の文が `exit 5` のスクリプトが `rc=0` で返ってきた。判定が失われたのではなく「捏造」された。
 * 失敗した実行が正常終了として報告されたのである。このコマンドが止めた実行は終わった実行ではないので、
 * 専用の結果（overflowed）を持ち、終了コードは一切持たない。
 */
export const LOG_MAX_BYTES = 8 * 1024 * 1024;
/**
 * A hard ceiling on how large a log file may be before the poll loop reads it
 * at all. `LOG_MAX_BYTES` is the SOFT cap: a log over it is classified
 * `overflowed`, but only AFTER the read, so the trimmed tail is still reported.
 * A log can grow past V8's ~512 MiB string limit between polls, though, and
 * then the read throws `ERR_STRING_TOO_LONG` — swallowed to '' by the ab-drive
 * capture (a completed arm reporting an empty capture, two different arms
 * comparing equal) or thrown out of the loop in drive. Set well under that
 * limit, this bounds the allocation: past it the log is unreadable evidence
 * anyway, so the loop classifies `overflowed` WITHOUT reading.
 *
 * 日本語
 * ポーリングループがログファイルを読む前に確認する、ファイルサイズの硬い上限。`LOG_MAX_BYTES` は柔らかい上限で、
 * それを超えたログは `overflowed` に分類されるが、分類は読んだ「後」なので切り詰めた末尾は報告される。
 * しかしポーリングの間にログが V8 の文字列上限（約 512 MiB）を超えると、読み込みが `ERR_STRING_TOO_LONG` を
 * 投げる。ab-drive の取得ではそれが '' に握りつぶされ（完了した系統が空の取得を報告し、異なる 2 系統が
 * 等しいと比較される）、drive ではループから例外が飛び出す。その上限より十分低く設定することで確保量を
 * 抑える。これを超えたログはどのみち読めない証拠なので、ループは読まずに `overflowed` と分類する。
 */
export const MAX_READ_BYTES = 256 * 1024 * 1024;
/** How often readiness is polled. Fast enough to measure, slow enough to be cheap. （準備完了をポーリングする間隔。測定に十分な速さで、負荷が小さい程度に遅い。） */
export const POLL_MS = 250;

/**
 * Wait, without asking the platform for a fractional `sleep`.
 *
 * The first version shelled out to `sleep 0.25`. Fractional operands are a
 * GNU/BSD extension — POSIX specifies an integer — so on a system without it
 * `sleep` fails, returns instantly, and the poll below becomes a tight loop.
 * Measured through the exec seam: **8.2 MILLION readiness probes in one
 * second**. That does not merely spin a CPU; it hammers the very daemon the
 * probe is waiting for, at millions of requests a second, and then reports that
 * it never became ready — a false negative manufactured by the harness, which
 * is the exact failure this command was written to remove.
 *
 * `Atomics.wait` blocks the thread for a real duration with no subprocess and
 * no platform surface at all.
 *
 * 日本語
 * プラットフォームに小数の `sleep` を頼まずに待つ。
 *
 * 最初の版は `sleep 0.25` を外部実行していた。小数の引数は GNU/BSD の拡張で、POSIX は整数しか定めていない。
 * 拡張のないシステムでは `sleep` が失敗して即座に戻り、下のポーリングは busy loop になる。exec の差し替え口で
 * 実測すると、**1 秒間に 820 万回の準備確認**が走った。CPU を空回りさせるだけでなく、待っている当のデーモンに
 * 毎秒数百万リクエストを浴びせ、その上で「準備完了にならなかった」と報告する。ハーネスが作り出した偽陰性で、
 * まさにこのコマンドが取り除くために書かれた失敗である。
 *
 * `Atomics.wait` はサブプロセスもプラットフォーム依存も一切なしに、実際の時間だけスレッドを止める。
 * 【注意: 実装との差異】このコメントは位置的には直後の logBytes() の上にあるが、内容は下の waitMs() の説明である。
 */
/** Size of the log so far; 0 when it is not there yet. （現時点のログのサイズ。まだ存在しなければ 0。） */
export function logBytes(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

// 【補足】Atomics.wait は SharedArrayBuffer 上の値が変わるか timeout まで現在のスレッドを同期的にブロックする。
// 値は誰も書き換えないので、必ず ms ミリ秒待って戻る。Node のメインスレッドでも使える同期 sleep の定番の手法。
// その間イベントループは止まる（このファイルの設計では意図どおり）。
export function waitMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read a file bounded by its size AT open time, never following a concurrent
 * writer. A `statSync`-then-`readFileSync` guard is check-then-use: readFileSync
 * keeps reading a file that grows past the size it stat'd, so a log a
 * backgrounded writer bursts mid-read can still exceed V8's ~512 MiB string
 * limit and throw `ERR_STRING_TOO_LONG` — the exact throw the ceiling exists to
 * prevent. Opening once, `fstat`-ing, and reading at most that many bytes caps
 * the allocation at a size already accepted. `{ overflow: true }` when the file
 * is already over `maxBytes` (the caller treats it as overflowed); an absent
 * file reads as an empty snapshot, as before.
 *
 * 日本語
 * ファイルを「開いた時点のサイズ」までに限って読み、並行して書き込む側には追従しない。`statSync` してから
 * `readFileSync` する防御は check-then-use（確認と使用の間に競合がある）になる: readFileSync は stat 時の
 * サイズを超えて伸びたファイルも読み続けるので、バックグラウンドの書き込みが読み込み中に急増すると V8 の
 * 約 512 MiB の文字列上限を超えて `ERR_STRING_TOO_LONG` を投げ得る。これはまさに硬い上限が防ぐための例外である。
 * 1 回だけ開いて `fstat` し、そのバイト数までしか読まないことで、確保量をすでに受け入れたサイズに抑える。
 * ファイルがすでに `maxBytes` を超えていれば `{ overflow: true }`（呼び出し側は overflowed として扱う）。
 * ファイルがなければ従来どおり空のスナップショットとして読む。
 */
export function readCapped(
  path: string,
  maxBytes: number,
): { overflow: boolean; text: string } {
  let fd: number;
  try {
    // O_NONBLOCK, mirroring readIfThere: an untrusted arm can swap its log for
    // a writer-less FIFO (`rm log; mkfifo log` — it learns the path from its
    // wrapper's command line), and a blocking open would then hang the poll
    // loop FOREVER, past --timeout, with the finally kill-server never reached.
    // readIfThere と同様に O_NONBLOCK で開く。信頼できない系統（arm）は、ログを書き手のいない FIFO に
    // すり替えられる（`rm log; mkfifo log`。パスはラッパーのコマンドラインから分かる）。ブロッキングで開くと
    // ポーリングループが --timeout を過ぎても永遠に止まり、finally の kill-server にも到達しない。
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return { overflow: false, text: '' }; // absent/unopenable → empty snapshot （存在しない・開けない場合は空のスナップショット）
  }
  try {
    const st = fstatSync(fd);
    // Only a regular file is a log. A DIRECTORY (`rm log; mkdir log`) would let
    // openSync succeed and then throw EISDIR out of readSync into the poll
    // loop; a FIFO/device is not a capture. Treat any non-regular file as an
    // empty snapshot — the same guard readIfThere applies.
    // ログとして扱うのは通常ファイルだけ。ディレクトリ（`rm log; mkdir log`）だと openSync は成功し、
    // その後 readSync が EISDIR を投げてポーリングループに飛び出す。FIFO やデバイスは取得対象ではない。
    // 通常ファイル以外はすべて空のスナップショットとして扱う。readIfThere と同じ防御。
    if (!st.isFile()) return { overflow: false, text: '' };
    const size = st.size;
    if (size > maxBytes) return { overflow: true, text: '' };
    const buf = Buffer.allocUnsafe(size);
    let off = 0;
    // Read at most `size` bytes (from absolute positions), so a writer that
    // grows the file after the fstat cannot enlarge this read.
    // 最大 `size` バイトだけを（絶対位置を指定して）読む。fstat の後にファイルを伸ばす書き込みがあっても、
    // この読み込みは大きくならない。
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n <= 0) break; // shrank or hit EOF early — keep what we have （縮んだか早く EOF に達した。読めた分だけ残す）
      off += n;
    }
    return { overflow: false, text: buf.toString('utf8', 0, off) };
  } catch {
    // fstat/read on a hostile special file must not escape into the handler
    // catch-all (exit 1, the whole run's report — including the other arm's
    // completed capture — discarded). Treat as an empty snapshot.
    // 悪意ある特殊ファイルに対する fstat/read の失敗を、ハンドラーの包括的な catch（終了コード 1、もう一方の
    // 系統の完了した取得も含めて実行全体のレポートが捨てられる）まで漏らしてはならない。空のスナップショットとして扱う。
    return { overflow: false, text: '' };
  } finally {
    closeSync(fd);
  }
}

/**
 * The production exec: 30s hang guard, 64MB buffer, null-status-means-failure.
 * Exported for `ab-drive`, which owns the same tmux mechanics across two arms
 * — a second copy of these limits is where the two commands drift apart under
 * the same failure.
 *
 * 日本語
 * 本番用の exec: 30 秒のハング防止、64 MB のバッファ、status が null なら失敗扱い。
 * `ab-drive` のために export している。ab-drive は 2 系統にわたって同じ tmux の仕組みを持つので、
 * これらの上限を 2 つ目にコピーすると、同じ失敗に対して両コマンドの挙動がずれていく。
 * 【補足】spawnSync は子プロセスの終了まで同期的に待つ（Java の ProcessBuilder.start().waitFor() に近い）。
 */
export function spawnExec(
  cmd: string,
  args: string[],
  input?: string,
  timeoutMs = 30_000,
  killSignal?: NodeJS.Signals,
): ExecResult {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    input,
    timeout: timeoutMs,
    // spawnSync's timeout kill defaults to SIGTERM, which untrusted code can
    // trap — a probe that ignores it would block past its budget forever.
    // Callers running disposable, untrusted work (readiness probes) pass
    // SIGKILL so the budget is hard.
    // spawnSync のタイムアウト時の停止シグナルは既定で SIGTERM で、信頼できないコードはこれをトラップできる。
    // 無視する確認コマンドは制限時間を超えて永遠にブロックし得る。使い捨ての信頼できない処理（準備確認）を
    // 実行する呼び出し側は SIGKILL を渡し、制限時間を厳格にする。
    ...(killSignal ? { killSignal } : {}),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    status: r.status ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}

// 【補足】番兵（sentinel）文字列。ラッパーが終了時に「<番兵> rc=<終了コード>」の 1 行を番兵ファイルに書く。
export const DRIVE_SENTINEL = '__QWEN_REVIEW_DRIVE_DONE__';

/**
 * The wrapper the driven script runs inside.
 *
 * The sentinel carries the exit code with it on ONE line, because the two facts
 * are read from the same capture and a capture that caught the marker but not
 * the code would report `completed` with an unknown result.
 *
 * Emitted from a `trap … EXIT`, not from a trailing `echo`. A drive script
 * reports its result by calling `exit N` — that is what `exit` is for — and
 * `exit` terminates the shell immediately, so a trailing echo is never reached
 * and `set +e` does nothing about it. Measured: `echo failing; exit 17` came
 * back as `timed-out` with a null exit code, i.e. a run that finished in
 * milliseconds and told us its answer was reported as one that never finished.
 * The trap fires on every way out — falling off the end, an explicit `exit`,
 * or an abort under `set -e`.
 *
 * And it writes to its OWN file, not into the captured stream. The log is
 * size-capped at the write end, and a cap on the stream is a cap on the
 * sentinel too: measured, a script printing 200k lines then `exit 5` had its
 * sentinel swallowed by the closed pipe and came back `timed-out` with a null
 * code — the same wrong answer, reintroduced by the fix for a different
 * problem. Two facts, two channels: the log may be trimmed, the verdict may
 * not.
 *
 * 日本語
 * 操作対象スクリプトを包むラッパー。
 *
 * 番兵は終了コードと一緒に「1 行」で書く。2 つの事実は同じ取得から読むので、印は取れたがコードが取れなかった
 * 取得は、結果不明のまま `completed` と報告してしまう。
 *
 * 末尾の `echo` ではなく `trap … EXIT` から出力する。drive スクリプトは `exit N` で結果を報告する（それが
 * `exit` の役目である）。`exit` はシェルを即座に終了させるので末尾の echo には到達せず、`set +e` も効かない。
 * 実測: `echo failing; exit 17` は終了コード null の `timed-out` として返ってきた。数ミリ秒で終わって答えを
 * 伝えた実行が、終わらなかった実行として報告されたのである。トラップは、最後まで実行した場合、明示的な
 * `exit`、`set -e` による中断の、どの終わり方でも発火する。
 *
 * そして書き込み先は取得するストリームではなく「専用のファイル」である。ログは書き込み側でサイズ制限され、
 * ストリームの制限は番兵の制限にもなる。実測: 20 万行を出力してから `exit 5` するスクリプトは、閉じたパイプに
 * 番兵を飲み込まれ、null コードの `timed-out` で返ってきた。別の問題の修正が、同じ誤答を再び持ち込んだ。
 * 2 つの事実には 2 つの経路を: ログは切り詰めてよいが、判定は切り詰めてはならない。
 * 【補足】生成されるスクリプトの例:
 *   trap '__qwen_rc=$?; echo "__QWEN_REVIEW_DRIVE_DONE__ rc=${__qwen_rc}" > '/tmp/.../drive.rc'' EXIT
 *   set +e
 *   bash '/tmp/.../drive.body.sh'
 */
export function wrapScript(
  userScriptPath: string,
  sentinelPath: string,
  sentinel = DRIVE_SENTINEL,
): string {
  // Run the user body from its OWN file (`bash <file>`), not inlined. Two
  // properties fall out. `exec` in the body (`exec node server.js`) replaces
  // only THAT child bash, so the trap-owning wrapper survives to write the
  // sentinel — without this the arm would time out despite finishing. And a
  // construct that swallows trailing text — an unterminated heredoc — is
  // delimited by the END of the user file, so it cannot reach past it. An
  // earlier inlined subshell `( … )` could not offer the second: a dangling
  // heredoc consumed the closing paren, the compound never parsed, and the body
  // silently did not run while the trap stamped the syntax-error rc.
  // ユーザーの本体はインライン展開せず、専用ファイルから実行する（`bash <file>`）。これで 2 つの性質が得られる。
  // 本体内の `exec`（`exec node server.js` など）は「その子の bash」だけを置き換えるので、トラップを持つ
  // ラッパーは生き残って番兵を書ける。これがないと、終わっているのに系統がタイムアウトする。また、後続の
  // テキストを飲み込む構文（閉じていないヒアドキュメント）も、ユーザーファイルの終端で区切られるので、
  // その先には及ばない。以前のインラインのサブシェル `( … )` では 2 つ目を実現できなかった: 閉じていない
  // ヒアドキュメントが閉じ括弧を飲み込み、複合コマンドが構文解析されず、トラップが構文エラーの rc を記録する
  // 一方で本体は黙って実行されなかった。
  return `trap '__qwen_rc=$?; echo "${sentinel} rc=\${__qwen_rc}" > ${shellQuote(sentinelPath)}' EXIT\nset +e\nbash ${shellQuote(userScriptPath)}\n`;
}

/** Parse the sentinel line back out of a capture. Null when it is not there. （取得内容から番兵の行を解析して終了コードを返す。見つからなければ null。） */
export function sentinelExitCode(
  capture: string,
  sentinel = DRIVE_SENTINEL,
): number | null {
  // LAST occurrence. The trap's sentinel is, by construction, the final line
  // the wrapper writes — so anything sentinel-shaped ahead of it came from the
  // driven script itself, and a drive script that cats a log or replays a
  // capture can easily emit one. Taking the first match would let the script's
  // own text decide the exit code this command reports.
  // 「最後」の出現を使う。トラップの番兵は構造上ラッパーが最後に書く行なので、それより前にある番兵らしき行は
  // 操作対象スクリプト自身から来たものである。ログを cat したり取得を再生したりするスクリプトは簡単にそれを
  // 出力し得る。最初の一致を使うと、スクリプト自身のテキストがこのコマンドの報告する終了コードを決めてしまう。
  // 【補足】'g' フラグ付き正規表現の exec() は lastIndex を進めながら次の一致を返すので、ループで全一致を走査できる。
  const re = new RegExp(`${sentinel} rc=(\\d+)`, 'g');
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(capture); m; m = re.exec(capture)) last = m;
  return last ? Number(last[1]) : null;
}

/** Trim a capture to the cap, keeping the TAIL — the end is where the result is. （取得内容を上限まで切り詰め、末尾を残す。結果は末尾にあるため。） */
export function trimCapture(s: string): { text: string; truncated: boolean } {
  if (s.length <= CAPTURE_MAX) return { text: s, truncated: false };
  return {
    text: `... [${s.length - CAPTURE_MAX} characters omitted from the head] ...\n${s.slice(-CAPTURE_MAX)}`,
    truncated: true,
  };
}

/**
 * The report for a run that never started anything: every observation field is
 * its zero, because nothing was driven and nothing was measured.
 *
 * ONE factory rather than a literal per exit. These paths differed only in
 * `note`, and hand-copied copies are how a field added later lands in some of
 * them. `note` stays required so each exit still says WHY it stopped.
 *
 * Exits that DID start something — the readiness timeout and a failed
 * `new-session` — carry live `readyAfterMs` / `killedStale`, so they build
 * their own report and are deliberately not this shape.
 *
 * 日本語
 * 何も起動しなかった実行のレポート。何も操作も測定もしていないので、観測フィールドはすべてゼロ値。
 *
 * 終了箇所ごとにリテラルを書くのではなく 1 つのファクトリにしている。これらの経路は `note` しか違わず、
 * 手でコピーしたものは、後で追加したフィールドが一部にしか入らない原因になる。各終了箇所が停止「理由」を
 * 必ず言うよう、`note` は必須のままにしている。
 *
 * 実際に何かを起動した終了（準備確認のタイムアウトや `new-session` の失敗）は、実際の `readyAfterMs` /
 * `killedStale` を持つので独自のレポートを作り、意図的にこの形にはしていない。
 */
export function notStartedReport(note: string): DriveReport {
  return {
    outcome: 'unavailable',
    observed: false,
    exitCode: null,
    readyAfterMs: null,
    droveForMs: 0,
    output: '',
    truncated: false,
    killedStale: false,
    note,
  };
}

// 【補足】drive の本体。例外を投げず、すべての終わり方を DriveReport として返す（引数エラーも notStartedReport）。
// 主な段階:
// 1. 検証: サーバー名、時間制限、--capture、サンドボックス方針（refuseHostExecutionPhase）、tmux の有無。
// 2. 同名の古い tmux サーバーを停止（killedStale）。
// 3. --ready があれば、成功するか期限まで POLL_MS 間隔で準備確認コマンドを実行。
// 4. 一時ディレクトリに本体（drive.body.sh）とラッパー（drive.sh）を書き、tmux の新規セッションで実行。
// 5. ログと番兵ファイルをポーリングし、completed / overflowed / timed-out を決める。
// 6. finally で必ず tmux サーバーと一時ディレクトリを片付ける。
// 7. 取得（--capture）を抽出し、出力を切り詰め、note を組み立てて返す。
export function runDrive(args: DriveArgs): DriveReport {
  const exec = args.exec ?? spawnExec;
  const server = args.server;
  if (!SERVER_NAME_RE.test(server)) {
    return notStartedReport(
      `--server ${JSON.stringify(server)} is not a name this command will own: it becomes both a path under the temp dir and a word in the shell line tmux runs, so it is restricted to letters, digits, dot, dash and underscore (max 64). Nothing was started.`,
    );
  }
  // Non-finite or non-positive time budgets disable every deadline below
  // (`Date.now() >= NaN` is never true) — and, since the readiness probe's
  // budget is handed to spawnSync's `timeout` (validated as an unsigned
  // integer), NaN / Infinity / a fraction would THROW ERR_OUT_OF_RANGE out of
  // the ready loop into the handler catch-all: exit 1, no report. yargs
  // `type:'number'` produces NaN from `--timeout abc`. Refuse up front, the
  // same guard ab-drive applies.
  // 有限でない、または正でない時間制限は下のすべての期限を無効にする（`Date.now() >= NaN` は決して真にならない）。
  // さらに準備確認の制限時間は spawnSync の `timeout`（符号なし整数として検証される）に渡されるので、
  // NaN / Infinity / 小数は準備ループから ERR_OUT_OF_RANGE を投げ、ハンドラーの包括的 catch に落ちる:
  // 終了コード 1 でレポートなし。yargs の `type:'number'` は `--timeout abc` から NaN を作る。
  // ab-drive と同じ防御で、最初に拒否する。
  for (const [flag, v] of [
    ['--timeout', args.timeout],
    ['--ready-timeout', args.readyTimeout],
  ] as const) {
    // 【補足】`as const` で配列を読み取り専用のタプル型にし、分割代入の flag を文字列リテラル型として扱えるようにしている。
    // Zero is a legitimate budget here ("one poll, then stop" — the suite
    // drives timed-out shapes that way), so only NEGATIVE or non-finite is
    // refused; the probe's budget is clamped to an integer below.
    // ここでは 0 も正当な制限時間である（「1 回ポーリングして止める」。テストスイートは timed-out の形を
    // そうやって作る）。拒否するのは負の値と有限でない値だけで、準備確認の制限時間は下で整数に丸める。
    if (!Number.isFinite(v) || v < 0) {
      return notStartedReport(
        `${flag} must be a non-negative, finite number of seconds (got ${v}) — nothing was started.`,
      );
    }
  }
  // Before anything is started, like the server-name check above: a caller who
  // asked for a capture wants it in the witness, and discovering the pattern
  // was malformed after a 300-second drive costs the drive.
  // 上のサーバー名の検査と同様、何かを起動する前に行う。取得を求めた呼び出し側はそれを証言に使いたいのであり、
  // 300 秒の drive の後でパターンの誤りに気付くと、その drive が無駄になる。
  const parsed = parseCaptureSpecs(args.capture);
  if ('error' in parsed) {
    return notStartedReport(`${parsed.error} Nothing was started.`);
  }
  const captureSpecs = parsed.specs;
  // 【補足】lib/sandboxed-exec.ts の方針確認。drive はレビュー対象のコードをホスト上で直接（コンテナ隔離なしで）
  // 実行するため、サンドボックス方針が required / tiered、または QWEN_REVIEW_FORCE_HARDWARE=1 なら拒否理由が返る。
  // その場合は何も起動せず、executionBoundary 付きの unavailable レポートを返す（off / auto なら null で続行）。
  const sandboxRefusal = refuseHostExecutionPhase();
  if (sandboxRefusal) {
    return {
      ...notStartedReport(sandboxRefusal),
      executionBoundary: describeExecutionBoundary({
        verdict: { kind: 'refused', reason: sandboxRefusal },
      }),
    };
  }
  // 【補足】`tmux -L <server>` は専用のソケット名でサーバーを分ける。利用者の普段の tmux とも、他の実行とも混ざらない。
  // `...a` は残余引数（Java の可変長引数 String... に相当）。
  const tmux = (...a: string[]) => exec('tmux', ['-L', server, ...a]);

  if (exec('tmux', ['-V']).status !== 0) {
    return notStartedReport(
      'tmux is not available, so nothing could be driven — an environment gap, not a finding about the diff',
    );
  }

  // A server under this name from an earlier run is killed before anything
  // else. Inheriting it would mean capturing another run's pane, which is the
  // one way this command could report an observation of the wrong program.
  // 以前の実行で残った同名のサーバーは、何よりも先に停止する。引き継ぐと別の実行のペインを取得することになり、
  // それはこのコマンドが「別のプログラムの観測」を報告してしまう唯一の経路である。
  const killedStale = tmux('kill-server').status === 0;

  const started = Date.now();
  let readyAfterMs: number | null = null;
  if (args.ready) {
    const deadline = started + args.readyTimeout * 1000;
    for (;;) {
      // Bound ONE probe by the remaining --ready-timeout budget, and kill it
      // with SIGKILL — the same contract ab-drive's probeOnce applies. Without
      // the budget a hanging probe spends the fixed 30s default per call, so
      // any --ready-timeout under 30s is overrun by a single probe; without
      // SIGKILL a probe that traps TERM (untrusted code the brief itself
      // warns about) is waited on by spawnSync forever, hanging the CLI with
      // no report and a leaked tmux server.
      // Integer, and under spawnSync's int32 ceiling: its `timeout` is
      // validated as an unsigned integer, so a fractional or huge budget would
      // throw ERR_OUT_OF_RANGE out of this loop.
      // 1 回の確認を --ready-timeout の残り時間で制限し、SIGKILL で停止する。ab-drive の probeOnce と同じ契約。
      // 制限がないと、ハングした確認は 1 回ごとに既定の 30 秒を使うので、30 秒未満の --ready-timeout は
      // 1 回の確認で超過する。SIGKILL でないと、TERM をトラップする確認（指示書自体が警告している信頼できない
      // コード）を spawnSync が永遠に待ち、レポートなしで CLI がハングし、tmux サーバーも漏れる。
      // 整数で、かつ spawnSync の int32 上限未満にする。`timeout` は符号なし整数として検証されるので、
      // 小数や巨大な値はこのループから ERR_OUT_OF_RANGE を投げる。
      const budgetMs = Math.min(
        Math.max(1, Math.trunc(deadline - Date.now())),
        2 ** 31 - 1,
      );
      if (
        exec('bash', ['-lc', args.ready], undefined, budgetMs, 'SIGKILL')
          .status === 0
      ) {
        readyAfterMs = Date.now() - started;
        break;
      }
      if (Date.now() >= deadline) {
        tmux('kill-server');
        return {
          outcome: 'not-ready',
          observed: false,
          exitCode: null,
          readyAfterMs: null,
          droveForMs: 0,
          output: '',
          truncated: false,
          killedStale,
          note: `readiness probe never succeeded within ${args.readyTimeout}s (\`${args.ready}\`) — nothing was driven, so nothing here is evidence about the diff. A slower machine needs a larger --ready-timeout; a probe that can never pass needs a different probe.`,
        };
      }
      waitMs(POLL_MS);
    }
  }

  // 【補足】作業ディレクトリは OS の一時ディレクトリ配下の `qwen-review-drive-<server>`。
  // drive.sh（ラッパー）、drive.body.sh（ユーザー本体）、drive.log（出力）、drive.rc（番兵）を置く。
  const dir = join(tmpdir(), `qwen-review-drive-${server}`);
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'drive.sh');
  const bodyPath = join(dir, 'drive.body.sh');
  const logPath = args.logPath ?? join(dir, 'drive.log');
  const sentinelPath = join(dir, 'drive.rc');
  rmSync(sentinelPath, { force: true });
  // The user body in its own file so wrapScript runs it with `bash <file>`.
  // wrapScript が `bash <file>` で実行できるよう、ユーザーの本体を専用ファイルに書く。
  writeFileSync(bodyPath, `${args.script}\n`, 'utf8');
  writeFileSync(scriptPath, wrapScript(bodyPath, sentinelPath), 'utf8');

  const droveFrom = Date.now();
  let output = '';
  let exitCode: number | null = null;
  let outcome: DriveOutcome = 'timed-out';
  // NOTE — deliberately NO signal handler here. The poll loop is fully
  // synchronous (spawnSync + Atomics.wait + sync fs), so the event loop never
  // turns during a drive, and a `process.on('SIGTERM')` callback is only ever
  // delivered on an event-loop turn. Registering one would not run the
  // teardown mid-loop AND would suppress Node's default terminate action — so
  // SIGTERM/SIGINT/SIGHUP would be silently IGNORED for the whole --timeout
  // (measured: the drive ran to completion and exited 0), strictly worse than
  // the default. The keeper that a signalled process leaks (it setsids out of
  // reach of a group kill) is the accepted same-uid teardown-reachability
  // residual; closing it needs an async loop or an out-of-process watchdog.
  // 注意 — ここには意図的にシグナルハンドラーを置いていない。ポーリングループは完全に同期処理（spawnSync +
  // Atomics.wait + 同期 fs）なので、drive 中にイベントループは一切回らない。`process.on('SIGTERM')` の
  // コールバックはイベントループの回転時にしか配送されない。登録しても後片付けはループ途中で実行されず、
  // しかも Node 既定の終了動作を抑止してしまう。結果として SIGTERM/SIGINT/SIGHUP が --timeout の間ずっと
  // 黙って無視される（実測: drive は最後まで実行され終了コード 0 で終わった）。既定より明らかに悪い。
  // シグナルを受けたプロセスが漏らすキーパー（setsid でグループ kill の届かない所へ逃げる）は、同一 uid の
  // 後片付け到達性の残存リスクとして受け入れている。解消するには非同期ループかプロセス外のウォッチドッグが必要。
  try {
    // The SCRIPT writes the log, not the pane. `pipe-pane` attaches after
    // `new-session` has already started the script, so a fast drive finishes —
    // and takes its session with it — before the pipe exists: measured here,
    // a one-second delay makes `pipe-pane` itself exit 1 and the log stay
    // empty, which this command would then have reported as `timed-out`. A
    // pane is a window that closes; the redirect is the record.
    // ログを書くのはペインではなくスクリプト自身である。`pipe-pane` は `new-session` がすでにスクリプトを
    // 開始した後に接続されるので、速い drive はパイプができる前に終わり、セッションも一緒に消える。実測では
    // 1 秒の遅れで `pipe-pane` 自体が終了コード 1 になり、ログは空のまま、このコマンドは `timed-out` と報告していた。
    // ペインは閉じる窓であり、リダイレクトこそが記録である。
    const create = tmux(
      'new-session',
      '-d',
      '-c',
      args.cwd,
      'bash',
      '-lc',
      `bash ${shellQuote(scriptPath)} > ${shellQuote(logPath)} 2>&1`,
    );
    if (create.status !== 0) {
      return {
        outcome: 'unavailable',
        observed: false,
        exitCode: null,
        readyAfterMs,
        droveForMs: 0,
        output: '',
        truncated: false,
        killedStale,
        note: `tmux could not start a session: ${create.stderr.trim() || 'no error text'} — an environment gap, not a finding`,
      };
    }
    const deadline = droveFrom + args.timeout * 1000;
    for (;;) {
      // Bounded read: `readCapped` opens once, fstats, and reads at most that
      // many bytes, so a writer bursting the log past MAX_READ_BYTES mid-read
      // cannot enlarge the allocation into an ERR_STRING_TOO_LONG throw. Over
      // the ceiling is `overflowed`; the soft LOG_MAX_BYTES check below still
      // trims an ordinary overflow.
      // 上限付きの読み込み: `readCapped` は 1 回開いて fstat し、そのバイト数までしか読まないので、読み込み中に
      // ログが MAX_READ_BYTES を超えて急増しても確保量は増えず ERR_STRING_TOO_LONG も起きない。硬い上限を
      // 超えれば `overflowed`。通常の超過は下の柔らかい LOG_MAX_BYTES 検査で切り詰めて扱う。
      const cap = readCapped(logPath, MAX_READ_BYTES);
      if (cap.overflow) {
        outcome = 'overflowed';
        break;
      }
      output = cap.text;
      // The sentinel is the one other arm-controlled path in this loop (the
      // arm learns it from the wrapper it runs under): read it through the
      // same bounded, non-blocking, regular-file-only helper as the log, so a
      // `rm drive.rc; mkfifo drive.rc` cannot block the poll past --timeout, a
      // >512 MiB sparse plant cannot throw ERR_STRING_TOO_LONG out of the
      // loop, and a directory swap cannot throw EISDIR. Absent / non-file /
      // over-cap all read as "no sentinel yet".
      // 番兵ファイルは、このループで系統が制御できるもう 1 つのパスである（系統は自分を包むラッパーからそれを知る）。
      // ログと同じ上限付き・非ブロッキング・通常ファイル限定のヘルパーで読む。これで `rm drive.rc; mkfifo drive.rc`
      // でポーリングが --timeout を超えて止まることも、512 MiB 超のスパースファイルで ERR_STRING_TOO_LONG が
      // 飛び出すことも、ディレクトリへのすり替えで EISDIR が飛び出すこともない。存在しない・ファイルでない・
      // 上限超過はどれも「まだ番兵なし」として読む。
      const sc = readCapped(sentinelPath, MAX_READ_BYTES);
      exitCode =
        sc.overflow || sc.text === '' ? null : sentinelExitCode(sc.text);
      if (exitCode !== null) {
        // Re-read the log now that the sentinel is there, because the read
        // above happened BEFORE it. The wrapper writes the sentinel from an
        // EXIT trap, strictly after the script's last write to the log, so a
        // final write landing between these two back-to-back reads is in the
        // file and not in the snapshot — a window one `readFileSync` of a
        // near-cap log wide, measured at ~1 in 70 such drives. It used to cost
        // a truncated tail in `output`, which reads as a display artefact;
        // with `captured` extracted from that same snapshot it costs a `null`
        // for a value the run demonstrably produced, under a note asserting
        // the pattern never matched. Every log write happens-before the
        // sentinel write, so a read taken after it is complete. Kept to this
        // branch: the other exits stopped the run rather than observing it
        // finish, and have no such guarantee to lean on.
        // Re-read (bounded) now the sentinel is there: a final burst past
        // MAX_READ_BYTES between the top-of-iteration read and the sentinel is
        // still classified overflowed rather than throwing.
        // 番兵が現れたのでログを読み直す。上の読み込みは番兵より「前」に行ったからである。ラッパーは EXIT トラップから
        // 番兵を書くので、それはスクリプトの最後のログ書き込みより厳密に後になる。したがって連続する 2 回の読み込みの間に
        // 入った最後の書き込みは、ファイルにはあるがスナップショットにはない。上限近いログの readFileSync 1 回分の
        // 幅の窓で、実測で約 70 回に 1 回起きた。以前は `output` の末尾欠けで済み表示上の問題に見えたが、同じ
        // スナップショットから `captured` を抽出する現在は、実行が明らかに出力した値が `null` になり、「パターンが
        // 一致しなかった」とする note が付く。すべてのログ書き込みは番兵の書き込みより先に起きる（happens-before）
        // ので、その後の読み込みは完全である。この分岐に限るのは、他の終了は実行の終了を観測したのではなく
        // 止めたのであり、頼れる保証がないため。
        // 番兵が現れたので（上限付きで）読み直す。ループ冒頭の読み込みと番兵の間に MAX_READ_BYTES を超える
        // 最後の急増があっても、例外ではなく overflowed に分類される。
        const done = readCapped(logPath, MAX_READ_BYTES);
        if (done.overflow) {
          outcome = 'overflowed';
          break;
        }
        output = done.text;
        outcome = 'completed';
        break;
      }
      // Soft cap, after the read: an ordinary overflow keeps its trimmed tail
      // (unlike the unread hard-ceiling break at the top of the loop).
      // 読み込みの後に行う柔らかい上限の検査: 通常の超過は切り詰めた末尾を保持する
      // （ループ冒頭の、読まずに抜ける硬い上限とは異なる）。
      if (logBytes(logPath) > LOG_MAX_BYTES) {
        outcome = 'overflowed';
        break;
      }
      if (Date.now() >= deadline) break;
      waitMs(POLL_MS);
    }
  } finally {
    // Unconditional. The 87% that clean up by hand are the 87% that remembered;
    // a leaked server is the next run's wrong observation.
    // 無条件に行う。手作業で片付ける 87% は覚えていた 87% であり、漏れたサーバーは次の実行の誤った観測になる。
    tmux('kill-server');
    // ...and the working directory goes with it, once its contents have been
    // read into the report. The default server name carries the pid, so every
    // invocation would otherwise leave its own directory behind: measured, six
    // runs left five. `output` is already in memory by here, so nothing the
    // caller needs is in this tree. A caller who passed `--log-path` owns that
    // file and keeps it. Best-effort: an `ENOTEMPTY`/`EIO` from a degraded
    // tmpdir must not throw the finished report away out of the finally.
    // …そして作業ディレクトリも、内容をレポートに読み込んだ後に一緒に消す。既定のサーバー名には pid が入るので、
    // 消さなければ実行ごとにディレクトリが残る（実測: 6 回の実行で 5 個残った）。`output` はこの時点ですでに
    // メモリ上にあるので、呼び出し側が必要とするものはこのツリーにはない。`--log-path` を渡した呼び出し側は
    // そのファイルを所有し、残す。ベストエフォート: 劣化した tmpdir からの `ENOTEMPTY`/`EIO` で、finally から
    // 完成したレポートを捨ててはならない。
    if (!args.logPath) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort （可能な範囲で行う） */
      }
    }
  }

  // From the untrimmed log, and on every outcome rather than only `completed`:
  // a drive that timed out still bound its port, and the address it bound is
  // often the fact that explains why the rest of it went nowhere.
  // 切り詰めていないログから、`completed` だけでなくすべての結果で抽出する。タイムアウトした drive でも
  // ポートは bind しており、その bind したアドレスこそ残りがうまくいかなかった理由を説明する事実であることが多い。
  const captured =
    captureSpecs.length > 0 ? extractCaptures(output, captureSpecs) : undefined;
  const { text, truncated } = trimCapture(output);
  const droveForMs = Date.now() - droveFrom;
  const missed = captured
    ? Object.entries(captured)
        .filter(([, v]) => v === null)
        .map(([k]) => k)
    : [];
  // 【補足】三項演算子の入れ子で、結果ごとの説明文を選ぶ（overflowed → completed → それ以外＝timed-out）。
  const note =
    outcome === 'overflowed'
      ? `the drive wrote more than ${Math.round(LOG_MAX_BYTES / 1024 / 1024)} MiB and was stopped — no exit code is reported because it never gave one, and a run this command had to stop is not evidence about the diff either way. Quieten the script, or have it manage its own output file.`
      : outcome === 'completed'
        ? `drove for ${Math.round(droveForMs / 1000)}s and reached its sentinel with exit ${exitCode}${readyAfterMs === null ? '' : ` (ready after ${Math.round(readyAfterMs / 1000)}s)`}${truncated ? '; the capture was trimmed at the head, so early output is missing' : ''}`
        : `the drive did not finish within ${args.timeout}s — the capture below is PARTIAL, and a partial capture is not evidence that the run produced nothing. Raise --timeout, or give the script a smaller job.`;

  // Named, not merely counted. A `null` capture is the case where a witness is
  // about to quote a value the run never produced, and the reader needs to know
  // WHICH one before deciding whether the rest still stands.
  // 件数だけでなく名前を挙げる。`null` の取得は、実行が出力しなかった値を証言が引用しようとしている状況であり、
  // 読み手は残りが成り立つか判断する前に「どれが」欠けたかを知る必要がある。
  const captureNote =
    missed.length > 0
      ? ` — --capture produced no value for ${missed.map((n) => JSON.stringify(n)).join(', ')} (the pattern never matched, or its group did not participate), so ${missed.length === 1 ? 'that value is' : 'those values are'} null rather than measured; anything addressed by ${missed.length === 1 ? 'it' : 'them'} was addressed by assumption`
      : '';

  // Reconciles the head-trim clause with the capture block beside it. `output`
  // is trimmed at the head and `captured` is read BEFORE that trim, so without
  // this the report says "early output is missing" immediately beside values
  // that came out of the missing head — and, for a miss, beside a `null` the
  // reader would reasonably blame the trim for. Both misreadings run the same
  // way: they invite doubt about a measurement that is sound.
  //
  // Completed only: "the head-trim above" appears only in the completed note,
  // and only a run that reached its sentinel had a whole run to miss against —
  // a timed-out or overflowed drive was stopped early, so a value printed
  // after the stop never reached the extraction.
  // 先頭切り詰めの文言と、隣の取得ブロックとの整合を取る。`output` は先頭が切り詰められ、`captured` はその
  // 切り詰めの「前」に読まれる。これがないと、レポートは「先頭の出力が欠けている」と言うすぐ横に、その欠けた先頭から
  // 来た値を並べてしまう。一致しなかった場合は、読み手が切り詰めのせいだと考えがちな `null` の横に並ぶ。
  // どちらの誤読も同じ方向、つまり健全な測定に疑いを招く。
  //
  // completed の場合に限る。「上の先頭切り詰め」という文言は completed の note にしか現れず、番兵に到達した
  // 実行だけが「実行全体」に対して一致しなかったと言える。タイムアウトや overflowed の drive は途中で止めたので、
  // 停止後に出力された値は抽出に届いていない。
  const trimScopeNote =
    captured && truncated && outcome === 'completed'
      ? ' — --capture reads the untrimmed log, so the head-trim above does not reach it and a null capture is a miss against the whole run rather than against what survived the trim'
      : '';

  return {
    outcome,
    observed: outcome === 'completed',
    // Null unless the run completed (the documented invariant): the poll loop
    // reads the sentinel every iteration, and the sentinel branch's
    // hard-ceiling break stops a run whose sentinel DID appear — the very
    // iteration the log crossed MAX_READ_BYTES. Returning that value beside
    // the overflowed note contradicts the note, and a caller branching on
    // `exitCode !== null` as the completion signal would treat a stopped,
    // unread run as completed. ab-drive's twin masks this the same way.
    // completed でなければ null（文書化された不変条件）。ポーリングループは毎回番兵を読み、番兵分岐の硬い上限による
    // 中断は、番兵が「現れた」実行（ログが MAX_READ_BYTES を超えたまさにその回）を止める。その値を overflowed の
    // note の横に返すと note と矛盾し、`exitCode !== null` を完了の合図として分岐する呼び出し側は、止められて
    // 読まれていない実行を完了扱いにしてしまう。ab-drive の対応箇所も同じ方法で隠している。
    exitCode: outcome === 'completed' ? exitCode : null,
    readyAfterMs,
    droveForMs,
    output: text,
    truncated,
    killedStale,
    // 【補足】条件付きスプレッド。captured がある時だけプロパティを追加し、ない時はキー自体を出さない。
    ...(captured ? { captured } : {}),
    note: `${note}${trimScopeNote}${captureNote}`,
    executionBoundary: describeExecutionBoundary({ backend: 'direct' }),
  };
}

// 【補足】yargs のコマンド定義。observed でない（completed 以外の）結果では終了コード 1 にする。
// レポートは標準出力に JSON で出し、--out があればファイルにも書き、note は標準エラー出力に出す。
export const driveCommand: CommandModule = {
  command: 'drive',
  describe:
    'Start something, wait until it is really up, drive it, and capture what it did — readiness polled rather than slept on, completion proven by a sentinel, cleanup guaranteed',
  builder: (yargs) =>
    yargs
      .option('script', {
        type: 'string',
        demandOption: true,
        describe: 'Shell script to drive (its exit code is captured)',
      })
      .option('cwd', {
        type: 'string',
        demandOption: true,
        describe: 'Working directory — usually the PR or base worktree',
      })
      .option('ready', {
        type: 'string',
        describe:
          'Command polled until it exits 0 before driving (omit only when nothing needs to come up first)',
      })
      .option('ready-timeout', {
        type: 'number',
        default: 60,
        describe: 'Seconds to wait for readiness',
      })
      .option('timeout', {
        type: 'number',
        default: 300,
        describe: 'Seconds to wait for the script to reach its sentinel',
      })
      .option('server', {
        type: 'string',
        default: `qr-${process.pid}`,
        describe:
          'tmux server name — namespaced so runs cannot capture each other',
      })
      .option('capture', {
        type: 'array',
        string: true,
        describe:
          "name=<regex> read back out of this run's own output, e.g. baseUrl=listening on (https?://\\S+). Repeatable. Group 1 when the pattern declares one, the whole match otherwise; null when nothing was captured — the pattern never matched, or its declared group did not participate. Keep patterns linear — no nested quantifiers like (a+)+: extraction runs after the drive ends, where no --timeout reaches, and a backtracking pattern hangs the run with no report. Use it for anything the service CHOSE rather than was told — above all the address it actually bound.",
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      }),
  handler: (argv) => {
    // Caught like `base-tree` and `test-plan`: the messages this handler
    // writes are for the caller, and a stack trace re-frames every one of
    // them as a crash.
    // `base-tree` や `test-plan` と同様に例外を捕捉する。このハンドラーが書くメッセージは呼び出し側向けであり、
    // スタックトレースが付くとどれもクラッシュに見えてしまう。
    try {
      // The verifier brief sends agents straight here, so this can run without
      // `parse-args` ever running first — and it is where the long work
      // starts, which makes a stale bundle costliest here. The one-line form:
      // a fresh review already heard the full paragraph at `parse-args`, and
      // a repeated paragraph becomes wallpaper.
      // 検証担当の指示書はエージェントを直接ここへ送るので、`parse-args` を一度も実行せずにここが動き得る。
      // しかも長い作業が始まる場所なので、古いバンドルの損失が最も大きい。1 行版にする: 新規のレビューは
      // `parse-args` で全文の段落をすでに受け取っており、繰り返した段落は誰も読まない壁紙になる。
      // 【補足】lib/stale-bundle.ts の bundleStalenessNotices() は、実行中の CLI バンドルが古い可能性を
      // ファイルシステムから判定し、知らせるべき行を返す（なければ undefined）。第 2 引数 true が 1 行形式の指定。
      const bundleNotice = bundleStalenessNotices(process.argv[1], true);
      if (bundleNotice) writeStderrLineSafe(bundleNotice);
      const args = argv as unknown as DriveArgs & { readyTimeout: number };
      const report = runDrive(args);
      if (args.out) {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(resolve(args.out), JSON.stringify(report, null, 2));
      }
      writeStdoutLine(JSON.stringify(report, null, 2));
      writeStderrLine(`drive: ${report.note}`);
      if (!report.observed) process.exitCode = 1;
    } catch (err) {
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
