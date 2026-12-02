/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review ab-drive`: run ONE script against TWO trees and hand back the
// paired observation — the A/B's runtime form, with the pairing done by code
// instead of by hand.
//
// `base-tree` made the other program buildable and `drive` made one run
// observable; what stayed by hand was the A/B itself: two drive invocations a
// verifier writes twice, and everything that can silently diverge between them
// is a confound reported as a finding. The maintainer harness this borrows
// from (the #9131-style verification: one real daemon, a PR arm and a base arm
// watching the same event stream) pairs the arms by hand every time, and the
// three facts that make its differences evidence are exactly the facts a hand
// pairing loses first:
//
//   - **Same bytes.** Two hand-written drive calls drift — a flag in one, a
//     path in the other — and a difference between arms then measures the
//     harness. Here one `--script` serves both arms verbatim (the report
//     carries its digest), with `AB_ARM`/`AB_ARM_ROOT` as the only variation.
//   - **Same upstream, owned.** A shared daemon or mock stood up by hand
//     outlives the run (the `pkill` guessing `drive`'s header measures), or
//     dies mid-arm and turns arm B's observation into a comparison against a
//     corpse. Here the shared process is started, readiness-polled, liveness-
//     checked at each arm's end, and killed unconditionally.
//   - **Confounds named.** A difference between arms is the verdict, so a
//     harness-made difference is the one failure that matters. The report's
//     `observed` gate is false unless BOTH arms completed AND the shared
//     process (when there is one) outlived each arm it served.
//
// The shared process defaults to ONE INSTANCE PER ARM — fresh state for each —
// because with a single instance and sequential arms, whatever arm A mutates
// is arm B's starting state, and the A/B then manufactures exactly the false
// difference it exists to rule out. `--shared-once` opts into a single
// instance across both arms, for the observer shape where sameness of the
// upstream IS the point and the arms only watch.
//
// What to run and what a difference means stay with the verifier — the same
// split `drive`, `base-tree` and `extract-step` already draw.
//
// 日本語
// `qwen review ab-drive`: 1 つのスクリプトを 2 つのツリーに対して実行し、対になった観測結果を返す。
// A/B 比較を実行時の形にしたもので、2 つの腕（arm）の対応付けを人手ではなくコードで行う。
//
// `base-tree` で比較対象のプログラムをビルド可能にし、`drive` で 1 回の実行を観測可能にした。
// 人手のまま残っていたのは A/B そのもの、つまり検証者が 2 回書く drive 呼び出しであり、
// その 2 回の間で気付かずにずれうるものはすべて、指摘（finding）として報告されてしまう交絡要因になる。
// このコマンドが参考にしたメンテナーのハーネス（#9131 型の検証: 実デーモン 1 つに PR 側の腕と
// base 側の腕が同じイベントストリームを監視する）は毎回手で腕を組み合わせており、
// その差分を証拠たらしめる 3 つの事実こそ、手作業の組み合わせで最初に失われるものである:
//
//   - **同じバイト列。** 手書きの drive 呼び出し 2 つはずれていく（片方にだけフラグ、もう片方にだけパス）。
//     そうなると腕の差はハーネスの差を測ることになる。ここでは 1 つの `--script` を両方の腕でそのまま使い
//     （レポートにそのダイジェストを載せる）、違いは `AB_ARM`/`AB_ARM_ROOT` だけにする。
//   - **同じ上流（upstream）を所有する。** 手で立てた共有デーモンやモックは実行後も残り続ける
//     （`drive` のヘッダーが述べる `pkill` 当て推量の問題）、あるいは腕の途中で死に、腕 B の観測を
//     死体との比較にしてしまう。ここでは共有プロセスを起動し、準備完了をポーリングし、各腕の終了時に
//     生存を確認し、最後に無条件で kill する。
//   - **交絡要因に名前を付ける。** 腕の差が判定（verdict）そのものなので、ハーネスが作った差こそが
//     唯一重要な失敗となる。レポートの `observed` ゲートは、両方の腕が完了し、かつ共有プロセス（ある場合）が
//     担当した各腕より長く生存した場合を除き false になる。
//
// 共有プロセスの既定は「腕ごとに 1 インスタンス」（それぞれ新しい状態）。インスタンスが 1 つで腕を順番に
// 実行すると、腕 A が変更した状態が腕 B の初期状態になり、A/B が排除すべき偽の差をまさに作り出してしまうため。
// `--shared-once` を指定すると両腕で単一インスタンスを使う。これは上流が同一であること自体が重要で、
// 腕は観察するだけ、という観測者型の用途向け。
//
// 何を実行し、差が何を意味するかは検証者に委ねる。`drive`、`base-tree`、`extract-step` と同じ役割分担である。
//
// 【補足】このファイルの役割: /review スキル（packages/core/src/skills/bundled/review/SKILL.md）の検証段階で、
// 「PR のツリー」と「ベースのツリー」で同じスクリプトを実行し、出力の対（witness）を得るための内部コマンド。
// - packages/cli/src/commands/review.ts で `qwen review ab-drive` として登録される。
// - tmux の専用サーバー（-L <server>）上でセッションとしてスクリプトを動かし、ログファイルと終了コード用の
//   センチネル（sentinel）ファイルをポーリングして完了を判定する。共通部品は ./drive.ts から import している。
// - 実行されるのは PR の（信頼できない）コードなので、シンボリックリンクの差し替えや偽センチネルの設置、
//   FIFO によるハングなどへの対策が随所にある（ただし同一 uid 上での完全な隔離はできない、と明記）。
// - 結果は JSON レポート（AbDriveReport）として標準出力と --out に書き、observed=false なら終了コード 1、
//   引数の誤り（修正可能な呼び出し）は終了コード 2 にする。

import type { CommandModule } from 'yargs';
import { createHash } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { bundleStalenessNotices } from './lib/stale-bundle.js';
import {
  LOG_MAX_BYTES,
  MAX_READ_BYTES,
  POLL_MS,
  SERVER_NAME_RE,
  logBytes,
  readCapped,
  sentinelExitCode,
  shellQuote,
  spawnExec,
  trimCapture,
  waitMs,
  wrapScript,
  type DriveOutcome,
  type ExecResult,
} from './drive.js';
import {
  ignoreBrokenPipe,
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { assertWritableOutPath } from './lib/paths.js';
import {
  describeExecutionBoundary,
  refuseHostExecutionPhase,
  type ReviewExecutionBoundary,
} from './lib/sandboxed-exec.js';

export interface AbArmReport {
  // 【補足】片方の腕（a = 通常は PR、b = 通常はベース）の実行結果。outcome は drive.ts の DriveOutcome
  // （completed / not-ready / timed-out / overflowed / unavailable）を再利用する。
  arm: 'a' | 'b';
  root: string;
  outcome: DriveOutcome;
  /** The arm script's own exit code; null unless its sentinel was reached. （腕スクリプト自身の終了コード。センチネルに到達しない限り null） */
  exitCode: number | null;
  readyAfterMs: number | null;
  droveForMs: number;
  /** The arm's log, trimmed. Partial unless the arm completed. （腕のログ（切り詰め済み）。腕が完了していなければ途中までの内容） */
  output: string;
  truncated: boolean;
  /**
   * The shared process was still running when this arm ended. Null without
   * `--shared`. False is the confound: whatever this arm observed after the
   * upstream died is an observation of a dead upstream, not of the tree.
   *
   * 日本語
   * この腕の終了時点で共有プロセスがまだ動いていたか。`--shared` なしなら null。
   * false は交絡要因を意味する: 上流が死んだ後にこの腕が観測したものは、ツリーではなく
   * 死んだ上流を観測したものだから。
   */
  sharedAliveAtEnd: boolean | null;
}

export interface AbDriveReport {
  /**
   * The A/B gate: both arms completed AND the shared process (when there is
   * one) outlived each arm it served. Anything less and a difference between
   * the arms may be the harness's, so nothing here licenses a verdict.
   *
   * 日本語
   * A/B のゲート: 両方の腕が完了し、かつ共有プロセス（ある場合）が担当した各腕より長く生存したこと。
   * それに満たない場合、腕の差はハーネスによるものかもしれず、ここから判定を下す根拠にはならない。
   */
  observed: boolean;
  /** Digest of the arm script — the same-bytes fact, quotable in a witness. （腕スクリプトのダイジェスト。同じバイト列で実行したという事実で、witness に引用できる） */
  scriptSha256: string;
  mode: 'no-shared' | 'per-arm' | 'once';
  killedStale: boolean;
  a: AbArmReport | null;
  b: AbArmReport | null;
  /**
   * The two captures compared equal. A convenience signal only — arm outputs
   * routinely differ in timing noise, and the verifier's semantic diff of the
   * two captures is the evidence, not this boolean. Null when either capture
   * was trimmed: equality of two tails whose heads are gone is not equality.
   *
   * 日本語
   * 2 つのキャプチャーが等しかったか。便宜上のシグナルにすぎない。腕の出力はタイミングの揺らぎで
   * 日常的に異なり、証拠になるのは検証者による 2 つのキャプチャーの意味的な差分であって、この真偽値ではない。
   * どちらかのキャプチャーが切り詰められていれば null（先頭が欠けた末尾どうしが等しくても等価とは言えない）。
   */
  identicalOutput: boolean | null;
  note: string;
  /** Structured execution boundary metadata for this host tmux A/B drive. （このホスト上 tmux による A/B 実行の実行境界（execution boundary）を表す構造化メタデータ） */
  executionBoundary?: ReviewExecutionBoundary;
}

export interface AbDriveArgs {
  // 【補足】runAbDrive() の入力。yargs の argv（'arm-a' などケバブケース）を handler で armA / armB に詰め替えて渡す。
  // readyTimeout / timeout / sharedReadyTimeout は秒単位。
  script: string;
  armA: string;
  armB: string;
  ready?: string;
  readyTimeout: number;
  timeout: number;
  shared?: string;
  sharedReady?: string;
  sharedReadyTimeout: number;
  sharedOnce: boolean;
  sharedCwd?: string;
  server: string;
  out?: string;
  /** Test seam — production shells out for real. （テスト用の差し替え口。本番では実際にプロセスを起動する） */
  exec?: (
    cmd: string,
    args: string[],
    input?: string,
    timeoutMs?: number,
    killSignal?: NodeJS.Signals,
  ) => ExecResult;
}

/** The arm's identity, as environment — the ONLY variation between the arms. （腕の識別情報を環境変数として渡す。腕どうしの違いはこれだけ） */
function envPrefix(arm: 'a' | 'b', root: string): string {
  // 【補足】例: `export AB_ARM=a; export AB_ARM_ROOT='/path/to/pr'; ` をスクリプト本体の前に付ける。
  // shellQuote でシェルのクォートを施し、パスに空白や記号があっても安全に渡す。
  return `export AB_ARM=${arm}; export AB_ARM_ROOT=${shellQuote(root)}; `;
}

// 【補足】A/B 実行の本体（同期関数）。全体の流れ:
//   1. 入力の純粋な検証（サーバー名、数値の予算、空文字のパス/スクリプト/任意フラグ、ディレクトリ性、
//      2 つの腕が同じ実体でないこと）。ここで失敗したら何も起動せずに fail レポートを返す
//   2. サンドボックス方針のゲート → tmux の有無の確認
//   3. 前回の同名 tmux サーバーを kill、実行用一時ディレクトリを mkdtemp、keeper セッションでサーバーを固定
//   4. runArm('a') → runArm('b') を順に実行（各腕で必要なら共有プロセス起動・準備完了待ち → 本体の実行と監視）
//   5. finally で tmux サーバーと一時ディレクトリを後片付け
//   6. observed / identicalOutput / note を算出してレポートを返す
// 例外はほぼすべて fail レポートに変換し、証拠となる JSON を必ず返す設計。
// 呼び出し元: 下の abDriveCommand.handler（テストでは exec を差し替えて直接呼ぶ）。
export function runAbDrive(args: AbDriveArgs): AbDriveReport {
  const exec = args.exec ?? spawnExec;
  // 【補足】AbDriveReport['mode'] はインデックスアクセス型（プロパティの型を取り出す）。
  // --shared なし → 'no-shared'、--shared-once → 'once'、それ以外 → 'per-arm'。
  const mode: AbDriveReport['mode'] = !args.shared
    ? 'no-shared'
    : args.sharedOnce
      ? 'once'
      : 'per-arm';
  const digest = createHash('sha256').update(args.script).digest('hex');
  // 【補足】fail は「観測できなかった」レポートを作るヘルパー。Partial<T> は T の全プロパティを省略可能にした型で、
  // killedStale や executionBoundary など、その時点で分かっている値だけを上書きできる。
  const fail = (
    note: string,
    partial?: Partial<AbDriveReport>,
  ): AbDriveReport => ({
    observed: false,
    scriptSha256: digest,
    mode,
    killedStale: false,
    a: null,
    b: null,
    identicalOutput: null,
    note,
    ...partial,
  });

  if (!SERVER_NAME_RE.test(args.server)) {
    return fail(
      `--server ${JSON.stringify(args.server)} is not a name this command will own: it becomes both a path under the temp dir and a word in the shell line tmux runs, so it is restricted to letters, digits, dot, dash and underscore (max 64). Nothing was started.`,
    );
  }
  // Non-finite or non-positive time budgets disable every deadline below —
  // `Date.now() >= NaN` is never true — so a hung script would hang this
  // command forever and the `finally` kill-server would never run. yargs
  // `type:'number'` happily produces NaN from `--timeout abc`, and the
  // SERVER_NAME_RE comment's trust model (programmatically built arguments)
  // applies to the numbers exactly as it does to the name.
  //
  // 日本語
  // 有限でない、または正でない時間予算は以下のすべての期限を無効にする（`Date.now() >= NaN` は決して真にならない）。
  // するとハングしたスクリプトでこのコマンドが永久に止まり、`finally` の kill-server も実行されない。
  // yargs の `type:'number'` は `--timeout abc` から平然と NaN を作るし、SERVER_NAME_RE のコメントにある
  // 信頼モデル（引数はプログラムで組み立てられる）は名前と同様に数値にも当てはまる。
  for (const [flag, v] of [
    ['--timeout', args.timeout],
    ['--ready-timeout', args.readyTimeout],
    ['--shared-ready-timeout', args.sharedReadyTimeout],
  ] as const) {
    // 【補足】`as const` で配列をタプル（読み取り専用の固定長・固定型）として扱い、分割代入 [flag, v] の型を保つ。
    if (!Number.isFinite(v) || v <= 0) {
      return fail(
        `${flag} must be a positive, finite number of seconds (got ${v}) — nothing was started.`,
      );
    }
  }
  // An EMPTY or whitespace-only path flag is not the cwd: `resolve('')` is
  // `process.cwd()`, so an unset `$BASE_TREE` would silently drive an arm in
  // the caller's working directory — in the review pipeline, the very
  // worktree concurrent agents are reading. demandOption accepts `''`, so
  // this is caught here.
  //
  // 日本語
  // 空文字や空白だけのパスフラグはカレントディレクトリではない。`resolve('')` は `process.cwd()` になるので、
  // `$BASE_TREE` が未設定だと、腕が呼び出し元の作業ディレクトリで黙って実行されてしまう。レビューの
  // パイプラインでは、まさに並行するエージェントが読んでいるワークツリーである。demandOption は `''` を
  // 受け付けるので、ここで捕まえる。
  for (const [flag, p] of [
    ['--arm-a', args.armA],
    ['--arm-b', args.armB],
    ...(args.sharedCwd !== undefined
      ? ([['--shared-cwd', args.sharedCwd]] as const)
      : []),
  ] as const) {
    if (p.trim() === '') {
      return fail(
        `${flag} is empty — an empty path resolves to the current working directory, which is never a tree to drive. Nothing was started.`,
      );
    }
  }
  // The one input the whole command exists to run: an empty --script wraps to
  // a body that immediately fires its EXIT trap (rc=0), so both arms "complete"
  // observing nothing — a vacuous observed:true verdict.
  //
  // 日本語
  // このコマンドの存在理由そのものである入力。空の --script はラップすると即座に EXIT トラップが発火する
  // （rc=0）本体になり、両方の腕が何も観測せずに「完了」する。中身のない observed:true の判定になってしまう。
  if (args.script.trim() === '') {
    return fail(
      '--script is empty — there is nothing to drive, and an empty script completes vacuously on both arms. Nothing was started.',
    );
  }
  // Present-but-EMPTY optional flags: yargs passes `--shared ''` (the exact
  // shape of an unset `$UPSTREAM` substitution) through as "given", but the
  // consumers below are plain falsy checks — so `''` reads as ABSENT. `--shared
  // ''` silently makes mode `no-shared` (no upstream starts, both arms complete
  // identically → observed:true over an A/B whose upstream never ran); `--ready
  // ''` drops the readiness gate; `--shared-ready ''` lets arm a drive a
  // mid-startup daemon while arm b drives it fully up. Reject them here so an
  // empty substitution fails loudly instead of licensing a vacuous verdict.
  //
  // 日本語
  // 指定はあるが空の任意フラグ。yargs は `--shared ''`（未設定の `$UPSTREAM` を展開したときの形そのもの）を
  // 「指定あり」として渡すが、以下の利用側は単純な falsy 判定なので `''` は「未指定」と読まれる。
  // `--shared ''` は黙ってモードを `no-shared` にし（上流が起動せず両腕が同じく完了 → 上流が一度も動いていない
  // A/B に observed:true）、`--ready ''` は準備完了ゲートを落とし、`--shared-ready ''` は腕 a に起動途中の
  // デーモンを、腕 b に完全起動したデーモンを相手にさせてしまう。空の展開が中身のない判定を生む代わりに
  // 大きく失敗するよう、ここで拒否する。
  for (const [flag, v] of [
    ['--shared', args.shared],
    ['--ready', args.ready],
    ['--shared-ready', args.sharedReady],
  ] as const) {
    if (v !== undefined && v.trim() === '') {
      return fail(
        `${flag} was given an empty value — an empty string is indistinguishable from absent and silently disables the upstream or readiness gate it names, licensing a vacuous observed:true. Omit the flag or give it a real value. Nothing was started.`,
      );
    }
  }
  // Directories, not merely existing paths: `tmux new-session -c <a file>`
  // succeeds with a silent cwd fallback to $HOME, and the arm then reports
  // `completed` for a script that never ran in its tree — an A/B verdict
  // about $HOME with nothing in the report contradicting it.
  //
  // 日本語
  // 単に存在するパスではなくディレクトリであること。`tmux new-session -c <ファイル>` は成功し、カレント
  // ディレクトリは黙って $HOME にフォールバックする。すると腕は自分のツリーで一度も実行されていない
  // スクリプトについて `completed` を報告し、レポートに矛盾が現れないまま $HOME についての A/B 判定になる。
  const isDir = (p: string) => {
    try {
      const abs = resolve(p);
      // Both bits: a directory `tmux new-session -c` can actually chdir into
      // needs its search (X) bit. A mode-000 directory is a directory yet
      // tmux silently falls back to another cwd, and the arm then reports
      // `completed` for a tree it never entered.
      //
      // 日本語
      // 両方のビットを見る: `tmux new-session -c` が実際に chdir できるディレクトリには検索（X）ビットが必要。
      // モード 000 のディレクトリはディレクトリではあるが、tmux は黙って別の cwd にフォールバックし、
      // 腕は入ってもいないツリーについて `completed` を報告してしまう。
      // 【補足】`(accessSync(...), true)` はカンマ演算子。accessSync は失敗時に例外を投げ（→ catch で false）、
      // 成功時は式全体の値が true になる。
      return (
        statSync(abs).isDirectory() && (accessSync(abs, constants.X_OK), true)
      );
    } catch {
      return false;
    }
  };
  for (const [flag, p] of [
    ['--arm-a', args.armA],
    ['--arm-b', args.armB],
    ...(args.sharedCwd !== undefined
      ? ([['--shared-cwd', args.sharedCwd]] as const)
      : []),
  ] as const) {
    if (!isDir(p)) {
      return fail(
        `${flag} ${JSON.stringify(p)} is not an existing directory — nothing was started. The PR worktree and the base-tree report's \`path\` are the usual arms.`,
      );
    }
  }
  // The identity of each tree is PINNED here, by realpath, and re-checked at
  // every use site below. Two reasons, one per check. Equality: a path passed
  // as both arms (a copy-pasted flag, two symlinks to one tree) runs a
  // self-comparison and returns `observed: true, identicalOutput: true` — a
  // "the PR changes nothing" verdict manufactured from nothing. Re-check: the
  // guard runs before arm a's whole drive window, and the driven code is the
  // PR's own — untrusted by this command's threat model — so a directory
  // swapped for a symlink between validation and use would send arm b to a
  // tree the report never names (check-then-use, with the attacker inside
  // the window).
  //
  // 日本語
  // 各ツリーの同一性はここで realpath によって固定し、以下の各使用箇所で再確認する。理由はチェックごとに 1 つ。
  // 同一性: 両方の腕に同じパス（コピペしたフラグ、同じツリーを指す 2 つのシンボリックリンク）を渡すと自己比較になり、
  // `observed: true, identicalOutput: true` を返す。何もないところから「この PR は何も変えない」という判定を作ってしまう。
  // 再確認: このガードは腕 a の実行期間全体より前に走り、実行されるのは PR 自身のコード（このコマンドの脅威モデルでは
  // 信頼できない）なので、検証から使用までの間にディレクトリがシンボリックリンクに差し替えられると、レポートに
  // 名前の出ないツリーへ腕 b を送り込める（チェックしてから使う（TOCTOU）の窓の内側に攻撃者がいる状態）。
  const realpathOf = (p: string): string | null => {
    try {
      return realpathSync(resolve(p));
    } catch {
      return null;
    }
  };
  const realA = realpathOf(args.armA);
  const realB = realpathOf(args.armB);
  const realShared =
    args.sharedCwd !== undefined ? realpathOf(args.sharedCwd) : null;
  if (realA !== null && realA === realB) {
    return fail(
      `--arm-a and --arm-b resolve to the same directory (${realA}) — an A/B needs two trees, and a self-comparison licenses "the PR changes nothing" from nothing.`,
    );
  }

  // Sandbox policy gate sits AFTER pure-input validation and BEFORE touching
  // tmux: under `required`, `tiered`, or `QWEN_REVIEW_FORCE_HARDWARE=1`, host
  // tmux execution cannot provide an isolated boundary, so fail closed.
  //
  // 日本語
  // サンドボックス方針のゲートは、入力の純粋な検証の後、tmux に触れる前に置く。`required`、`tiered`、または
  // `QWEN_REVIEW_FORCE_HARDWARE=1` の下では、ホスト上の tmux 実行は隔離された境界を提供できないので、
  // 安全側に倒して（fail closed）拒否する。
  // 【補足】refuseHostExecutionPhase は ./lib/sandboxed-exec.ts にあり、drive / ab-drive / capture-tui が共通で使う。
  const sandboxRefusal = refuseHostExecutionPhase();
  if (sandboxRefusal) {
    return fail(sandboxRefusal, {
      executionBoundary: describeExecutionBoundary({
        verdict: { kind: 'refused', reason: sandboxRefusal },
      }),
    });
  }

  // tmux availability is checked AFTER every pure-input guard above: a
  // repairable invocation (bad flag, empty script, non-directory arm) must
  // refuse with nothing started, whether or not tmux happens to be present.
  //
  // 日本語
  // tmux の有無は上の純粋な入力ガードをすべて通過した後に確認する。修正可能な呼び出し（不正なフラグ、
  // 空のスクリプト、ディレクトリでない腕）は、tmux がたまたまあるかどうかに関係なく、何も起動せずに拒否すべきだから。
  if (exec('tmux', ['-V']).status !== 0) {
    return fail(
      'tmux is not available, so nothing could be driven — an environment gap, not a finding about the diff',
    );
  }

  // 【補足】`-L <server>` で専用ソケットの tmux サーバーを使い、ユーザーの通常の tmux や並行実行と混ざらないようにする。
  // `...a` は可変長引数（Java の String... a に相当）。
  const tmux = (...a: string[]) => exec('tmux', ['-L', args.server, ...a]);
  // tmux resolves a bare `-t <name>` by PREFIX match, so a same-uid driven
  // script (it inherits $TMUX and so the socket) can forge the session-liveness
  // channel by creating a DECOY session whose name has ours as a prefix — not a
  // file, so reading the session rather than a sentinel does not close it.
  // `=<name>` forces exact match, the only form that names one session.
  //
  // 日本語
  // tmux は素の `-t <name>` を前方一致で解決する。そのため同一 uid で動く被実行スクリプト（$TMUX を継承するので
  // ソケットにも届く）は、我々のセッション名を接頭辞に持つ「おとり」セッションを作ることで、セッション生存確認の
  // チャネルを偽装できる。これはファイルではないので、センチネルの代わりにセッションを読んでも塞がらない。
  // `=<name>` は完全一致を強制し、1 つのセッションだけを指す唯一の書き方。
  const exact = (name: string) => `=${name}`;
  // 【補足】同名サーバーが前回の実行から残っていれば終了させる。成功（=残骸があった）かどうかをレポートに記録する。
  const killedStale = tmux('kill-server').status === 0;

  // mkdtemp at BOTH levels, not a server-keyed fixed path. The run dir: a
  // predictable name in the shared temp dir is the symlink-planting vector
  // revert-hunk documents, and a pre-planted .rc/.log pair would fabricate an
  // arm's outcome outright. The per-phase dirs (created inside `start`, right
  // before each session): the driven code is the PR's own, and with fixed
  // sibling names arm a's script could learn the layout and pre-write ARM
  // B'S sentinel — forging the other tree's outcome, exit code and
  // `observed: true`. A phase's directory does not exist until the moment
  // that phase starts, so there is nothing for earlier code to aim at.
  //
  // 日本語
  // サーバー名をキーにした固定パスではなく、両方の階層で mkdtemp を使う。実行用ディレクトリ: 共有の一時
  // ディレクトリにある予測可能な名前は、revert-hunk が説明するシンボリックリンク設置攻撃の経路であり、
  // 事前に置かれた .rc/.log の組は腕の結果をそのまま捏造できる。フェーズごとのディレクトリ（`start` 内で
  // 各セッションの直前に作成）: 実行されるのは PR 自身のコードで、兄弟ディレクトリ名が固定だと腕 a のスクリプトが
  // 配置を知り、腕 B のセンチネルを先に書き込めてしまう（もう一方のツリーの結果、終了コード、`observed: true` を
  // 偽造できる）。フェーズのディレクトリはそのフェーズが始まる瞬間まで存在しないので、それ以前のコードには狙う対象がない。
  let runDir: string;
  try {
    runDir = mkdtempSync(join(tmpdir(), 'qwen-review-ab-drive-'));
  } catch (e) {
    // An unusable TMPDIR (full, unwritable, gone) is an environment gap like a
    // failed keeper session — it must return a JSON fail report, not escape to
    // the handler catch where a non-TypeError throw maps to exit 1, the
    // refusal/coupling-fact class a calling verifier records against the diff.
    //
    // 日本語
    // 使えない TMPDIR（満杯、書き込み不可、消失）は、keeper セッションの失敗と同じく環境の欠落である。
    // JSON の fail レポートを返さなければならず、handler の catch に漏らしてはいけない。そこでは TypeError 以外の
    // 例外は終了コード 1 になり、呼び出し側の検証者が diff に対する拒否・結合事実（coupling fact）として記録してしまう。
    return fail(
      `could not create the run directory under ${tmpdir()}: ${(e as Error).message} — an environment gap (a full or unwritable TMPDIR), not a finding`,
      { killedStale },
    );
  }

  // A tmux server exits with its LAST session — and this command, unlike
  // `drive`, starts sessions sequentially, so a phase whose script exits
  // instantly (a shared process dying at birth is the test case that caught
  // it) closes the only session, the server begins shutting down, and the
  // NEXT phase's new-session races that shutdown. Measured on CI: arm a came
  // back `unavailable` because its session start landed on a dying server.
  // A keeper session pins the server for the whole run; the final
  // kill-server takes it down with everything else.
  //
  // 日本語
  // tmux サーバーは最後のセッションが終わると終了する。そしてこのコマンドは `drive` と違いセッションを順番に
  // 起動するので、スクリプトが即座に終了するフェーズ（起動直後に死ぬ共有プロセスがこの問題を見つけたテストケース）
  // が唯一のセッションを閉じると、サーバーが終了処理を始め、次のフェーズの new-session がその終了処理と競合する。
  // CI で実測: 腕 a のセッション起動が終了中のサーバーに当たり、`unavailable` で返ってきた。
  // keeper セッションが実行全体にわたってサーバーを維持し、最後の kill-server がすべてと一緒に終了させる。
  // 【補足】keeper は `tail -f /dev/null`（永久に何もしないコマンド）を動かすだけのセッション。
  const keeper = tmux(
    'new-session',
    '-d',
    '-s',
    'hold',
    'tail',
    '-f',
    '/dev/null',
  );
  if (keeper.status !== 0) {
    // Best-effort, like the finally: a degraded TMPDIR (EROFS/EIO/EACCES) can
    // make this unlink throw, and an unguarded throw here escapes into the
    // handler catch as exit 1 with no JSON — discarding the structured fail
    // report this branch exists to return.
    //
    // 日本語
    // finally と同じくベストエフォート。劣化した TMPDIR（EROFS/EIO/EACCES）ではこの削除が例外を投げうる。
    // ここで保護せずに例外を投げると handler の catch に漏れて JSON なしの終了コード 1 になり、この分岐が返すべき
    // 構造化された fail レポートが失われる。
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* best effort */
      // ベストエフォート（削除に失敗しても無視する）
    }
    return fail(
      `tmux could not start a session: ${keeper.stderr.trim() || 'no error text'} — an environment gap, not a finding`,
      { killedStale },
    );
  }

  /**
   * Start a wrapped script in its own tmux session, with its own directory
   * created HERE — see the runDir comment for why the layout must not exist
   * before the phase does. Sessions rather than windows: each phase is
   * killable by name, and one leaked phase cannot be captured as another.
   * The wrapper's sentinel file is half of the liveness probe — present
   * means exited (`sharedAlive` supplies the other half).
   *
   * 日本語
   * ラップしたスクリプトを専用の tmux セッションで起動する。専用ディレクトリはここで作る（フェーズより前に
   * 配置が存在してはならない理由は runDir のコメントを参照）。ウィンドウではなくセッションにするのは、
   * 各フェーズを名前で kill でき、漏れた 1 つのフェーズが別のフェーズとしてキャプチャーされないようにするため。
   * ラッパーのセンチネルファイルは生存確認の半分を担う: 存在すれば終了済み（残り半分は `sharedAlive` が担う）。
   *
   * 【補足】戻り値はログ・センチネルのパスと、起動失敗時の error。例外は投げず error に変換する。
   * 生成されるファイル: <runDir>/<name>-XXXX/{<name>.sh（ラッパー）, <name>.body.sh（本体）, <name>.log, <name>.rc}。
   * tmux 内では `bash -lc 'bash <wrapper> > <log> 2>&1'` を実行し、標準出力・エラーをログへ集める。
   */
  const start = (
    name: string,
    cwd: string,
    prefix: string,
    script: string,
  ): { logPath: string; rcPath: string; error?: string } => {
    // The fs work is guarded: a disk-full or fd-exhaustion throw while
    // standing arm b up must degrade to this phase's error — the handler's
    // generic catch would discard arm a's already-completed capture, the
    // evidence this command exists to preserve.
    //
    // 日本語
    // ファイルシステム操作は保護しておく。腕 b の準備中にディスク満杯や fd 枯渇で例外が出ても、このフェーズの
    // error に格下げしなければならない。handler の汎用 catch に任せると、すでに完了した腕 a のキャプチャー
    // （このコマンドが守るべき証拠）が捨てられてしまう。
    let phaseDir: string;
    let logPath = '';
    let rcPath = '';
    try {
      phaseDir = mkdtempSync(join(runDir, `${name}-`));
      logPath = join(phaseDir, `${name}.log`);
      rcPath = join(phaseDir, `${name}.rc`);
      const scriptPath = join(phaseDir, `${name}.sh`);
      const bodyPath = join(phaseDir, `${name}.body.sh`);
      // The user body (with its env prefix) in its own file so wrapScript runs
      // it with `bash <file>` — see wrapScript on why inlining it breaks.
      // ユーザーの本体（環境変数の接頭辞付き）は専用ファイルに置き、wrapScript が `bash <file>` で実行できるようにする。
      // インライン展開すると壊れる理由は wrapScript（./drive.ts）を参照。
      writeFileSync(bodyPath, `${prefix}${script}\n`, 'utf8');
      writeFileSync(scriptPath, wrapScript(bodyPath, rcPath), 'utf8');
      const create = tmux(
        'new-session',
        '-d',
        '-s',
        name,
        '-c',
        cwd,
        'bash',
        '-lc',
        `bash ${shellQuote(scriptPath)} > ${shellQuote(logPath)} 2>&1`,
      );
      if (create.status !== 0) {
        return {
          logPath,
          rcPath,
          error: create.stderr.trim() || 'no error text',
        };
      }
      return { logPath, rcPath };
    } catch (err) {
      return { logPath, rcPath, error: (err as Error).message };
    }
  };

  /**
   * Read a file the driven code may be racing us on; absent reads as ''.
   *
   * Opened O_NONBLOCK and required to be a regular file: the arm script knows
   * its own log/rc paths (its wrapper's cmdline carries them) and, untrusted
   * by this command's threat model, can rm one and mkfifo the same path. A
   * blocking `readFileSync` of that FIFO waits forever in open(2) inside the
   * single-threaded poll loop — `--timeout` defeated, kill-server never
   * reached, no report. O_NONBLOCK returns instead of blocking, and the
   * fstat guard reads nothing from a non-file.
   *
   * ACCEPTED RESIDUAL RISK, stated once for the whole capture channel: this
   * hardens against a HANG, not against a same-uid process corrupting its
   * OWN capture. The log is the arm's stdout, written by the arm's own
   * process tree; that tree can truncate it, rm-and-recreate it, or fill it
   * with anything, and because both arms run the same untrusted bytes such
   * corruption is symmetric (a shared destroyed capture reads as
   * identicalOutput:true). No file-based signal prevents this, because the
   * attacker IS the producer — the same boundary the whole review pipeline
   * lives with when it runs PR code same-uid (scratch-tree, base-tree, probe
   * all do). A verdict from `ab-drive` is trustworthy exactly to the degree
   * the driven `--script` is; it is a measurement tool for cooperative A/Bs,
   * not a sandbox. Isolating an adversarial PR's own output from itself needs
   * an OS boundary (a container, a separate uid), out of scope here.
   *
   * 日本語
   * 被実行コードと競合しうるファイルを読む。存在しなければ '' として読む。
   *
   * O_NONBLOCK で開き、通常ファイルであることを必須にする: 腕のスクリプトは自分の log/rc のパスを知っており
   * （ラッパーのコマンドラインに含まれる）、このコマンドの脅威モデル上は信頼できないので、片方を rm して同じパスに
   * mkfifo できる。その FIFO を `readFileSync` でブロッキング読みすると、シングルスレッドのポーリングループ内で
   * open(2) が永久に待ち、`--timeout` は無効化され、kill-server に到達せず、レポートも出ない。O_NONBLOCK なら
   * ブロックせずに戻り、fstat のガードで非ファイルからは何も読まない。
   *
   * キャプチャー経路全体について一度だけ述べる「受け入れた残存リスク」: これはハングへの対策であって、
   * 同一 uid のプロセスが自分自身のキャプチャーを破壊することへの対策ではない。ログは腕の標準出力で、腕自身の
   * プロセスツリーが書く。そのツリーはログを切り詰めたり、削除して作り直したり、何でも書き込んだりできる。
   * 両方の腕が同じ信頼できないバイト列を実行するので、その破壊は対称的になる（共に破壊されたキャプチャーは
   * identicalOutput:true と読まれる）。攻撃者が生成者そのものである以上、ファイルベースのシグナルでは防げない。
   * これはレビューのパイプライン全体が PR のコードを同一 uid で動かすときに受け入れている境界と同じ
   * （scratch-tree、base-tree、probe もすべてそう）。`ab-drive` の判定は、実行される `--script` が信頼できる程度に
   * しか信頼できない。協調的な A/B のための計測ツールであってサンドボックスではない。敵対的な PR の出力を
   * その PR 自身から隔離するには OS の境界（コンテナ、別の uid）が必要で、ここでは対象外。
   */
  const readIfThere = (p: string): string => {
    let fd: number | undefined;
    try {
      fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return '';
      return readFileSync(fd, 'utf8');
    } catch {
      return '';
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  /**
   * Poll `probe` (bash -lc) until it exits 0. `cdDir` is where the probe
   * runs; `envRoot` is the AB_ARM_ROOT it sees — split on purpose, because
   * with `--shared-cwd` the shared daemon runs somewhere other than the arm
   * root while its environment (and therefore any path it derived from
   * AB_ARM_ROOT) is still the arm's. A probe polled with the daemon's cwd
   * but a different AB_ARM_ROOT looks for the daemon's readiness file in a
   * directory the daemon never wrote — an endless poll with a note blaming
   * the shared script.
   *
   * 日本語
   * `probe`（bash -lc）を終了コード 0 になるまでポーリングする。`cdDir` はプローブを実行する場所、`envRoot` は
   * プローブから見える AB_ARM_ROOT。あえて分けている: `--shared-cwd` を使うと共有デーモンは腕のルート以外の場所で
   * 動くが、その環境（したがって AB_ARM_ROOT から導いたパス）は腕のもののままだから。デーモンの cwd で、しかし
   * 異なる AB_ARM_ROOT でプローブすると、デーモンが書いたことのないディレクトリで準備完了ファイルを探すことになり、
   * 共有スクリプトのせいにする note 付きで終わりのないポーリングになる。
   *
   * 【補足】probeOnce は 1 回だけ実行して成否を返し、pollReady は期限まで POLL_MS 間隔で繰り返して、
   * 準備完了までのミリ秒（期限切れなら null）を返す。
   */
  const probeOnce = (
    probe: string,
    arm: 'a' | 'b',
    cdDir: string,
    envRoot: string,
    budgetMs = 30_000,
  ): boolean => {
    const cmd = `${envPrefix(arm, envRoot)}cd ${shellQuote(cdDir)} && (${probe})`;
    // Bound one probe by the caller's remaining readiness budget: a hanging
    // probe must not consume the fixed 30s subprocess timeout when
    // --ready-timeout is shorter. SIGKILL, not the default SIGTERM: the probe
    // is disposable and PR-controlled (it may invoke untrusted code that traps
    // TERM), so the budget must be an unignorable kill or it defeats
    // --ready-timeout entirely.
    //
    // 日本語
    // 1 回のプローブを呼び出し元の残りの準備完了予算で制限する。ハングしたプローブが、--ready-timeout の方が短いときに
    // 固定の 30 秒のサブプロセスタイムアウトを使い切ってはならない。既定の SIGTERM ではなく SIGKILL を使う: プローブは
    // 使い捨てで PR に制御される（TERM をトラップする信頼できないコードを呼ぶかもしれない）ので、予算は無視できない
    // kill でなければ --ready-timeout を完全に無効化してしまう。
    return (
      exec('bash', ['-lc', cmd], undefined, Math.max(1, budgetMs), 'SIGKILL')
        .status === 0
    );
  };
  const pollReady = (
    probe: string,
    arm: 'a' | 'b',
    cdDir: string,
    envRoot: string,
    timeoutS: number,
  ): number | null => {
    const started = Date.now();
    const deadline = started + timeoutS * 1000;
    // 【補足】`for (;;)` は無限ループ（Java の while (true) と同じ）。waitMs は Atomics.wait による同期スリープで、
    // イベントループを止めたまま待つ（このコマンドは全体が同期処理として書かれている）。
    for (;;) {
      if (probeOnce(probe, arm, cdDir, envRoot, deadline - Date.now()))
        return Date.now() - started;
      if (Date.now() >= deadline) return null;
      waitMs(POLL_MS);
    }
  };

  const armReports: { a: AbArmReport | null; b: AbArmReport | null } = {
    a: null,
    b: null,
  };
  /** The CURRENT shared instance — its session name and sentinel path. （現在の共有インスタンス。セッション名とセンチネルのパス） */
  let shared: { name: string; rcPath: string } | null = null;
  /**
   * Liveness is the SESSION, and only the session. A completed script's
   * single-window session ends, a SIGKILLed or `exec`'d daemon's session
   * ends, and neither depends on a sentinel file the driven code could write
   * or withhold. An earlier version also read the sentinel, but that made a
   * PLANTED sentinel — the arm's own code writing a fake rc for the shared
   * daemon — report a live daemon as dead, a forged `observed: false`
   * confound. `has-session` is not reachable through that file channel.
   *
   * 日本語
   * 生存はセッションで、セッションだけで判定する。完了したスクリプトの単一ウィンドウのセッションは終了し、
   * SIGKILL された、あるいは `exec` したデーモンのセッションも終了する。どちらも被実行コードが書いたり書かなかったり
   * できるセンチネルファイルには依存しない。以前の版はセンチネルも読んでいたが、そうすると「設置された」センチネル
   * （腕自身のコードが共有デーモン用の偽の rc を書く）によって生きているデーモンが死んだと報告され、偽の
   * `observed: false` という交絡要因になった。`has-session` はそのファイル経路からは操作できない。
   */
  const sharedAlive = (): boolean =>
    shared !== null &&
    tmux('has-session', '-t', exact(shared.name)).status === 0;
  let note = '';

  // NOTE — deliberately NO signal handler (see drive.ts). Each arm's poll loop
  // is fully synchronous, so a `process.on('SIGTERM')` callback would never be
  // delivered mid-loop, and registering one only suppresses Node's default
  // terminate action — making SIGTERM/SIGINT/SIGHUP be silently ignored for the
  // whole run instead of ending it. The keeper a signalled process leaks is the
  // accepted same-uid teardown residual.
  //
  // 日本語
  // 注意 — 意図的にシグナルハンドラーを置かない（drive.ts 参照）。各腕のポーリングループは完全に同期なので、
  // `process.on('SIGTERM')` のコールバックはループ途中では決して配送されない。登録すると Node の既定の終了動作を
  // 抑止するだけになり、SIGTERM/SIGINT/SIGHUP が実行中ずっと黙って無視されてしまう。シグナルで終了したプロセスが
  // keeper を漏らすのは、同一 uid の後片付けで受け入れている残存リスクである。
  try {
    // 【補足】1 つの腕を実行してレポートを返す。戻り値の 'stop' は「実行全体を中止すべき」ことを表す
    // （once モードで唯一の共有インスタンスが起動・準備に失敗した場合など）。ユニオン型 AbArmReport | 'stop' は
    // Java なら例外や Optional で表すところを、文字列リテラル型で表現している。
    const runArm = (arm: 'a' | 'b'): AbArmReport | 'stop' => {
      const root = resolve(arm === 'a' ? args.armA : args.armB);
      // 【補足】bail は腕を途中で打ち切るときのレポート生成。per-arm モードの共有インスタンスもここで kill する。
      const bail = (
        outcome: DriveOutcome,
        readyAfterMs: number | null,
      ): AbArmReport => {
        // Liveness is read BEFORE the teardown below, same as the completed
        // path: "alive at end" means "outlived the arm", never "survived our
        // own kill".
        // 日本語
        // 生存は下の後片付けより前に読む（完了経路と同じ）。「終了時に生存」は「腕より長く生きた」の意味であり、
        // 「自分たちの kill を生き延びた」ではない。
        const sharedAliveAtEnd = shared === null ? null : sharedAlive();
        // "Killed unconditionally" has to include the bail exits: a per-arm
        // shared instance leaked past a not-ready bail holds its port through
        // arm b's whole window, kills shared-b at birth, and the note then
        // sends the verifier to fix the wrong component.
        // 日本語
        // 「無条件で kill する」には bail での終了も含めなければならない。準備未完了の bail で漏れた per-arm の共有
        // インスタンスは腕 b の期間中ずっとポートを握り、shared-b を起動直後に殺し、note が検証者に間違った部品を
        // 直させることになる。
        if (args.shared && mode === 'per-arm' && shared !== null) {
          tmux('kill-session', '-t', exact(shared.name));
          shared = null;
        }
        return {
          arm,
          root,
          outcome,
          exitCode: null,
          readyAfterMs,
          droveForMs: 0,
          output: '',
          truncated: false,
          sharedAliveAtEnd,
        };
      };

      // In `once` mode arm b inherits the one instance — so check it is
      // still running BEFORE spending readyTimeout + timeout driving against
      // a corpse. The end-of-arm liveness check keeps correctness either
      // way; this is the difference between failing in milliseconds with the
      // true cause and ~6 minutes of polling a dead upstream.
      // 日本語
      // `once` モードでは腕 b が唯一のインスタンスを引き継ぐので、死体を相手に readyTimeout + timeout を費やす前に
      // まだ動いているかを確認する。腕終了時の生存確認があるので正しさはどちらでも保たれるが、これは真の原因とともに
      // ミリ秒で失敗するか、死んだ上流を約 6 分ポーリングするかの違いである。
      if (
        args.shared &&
        mode === 'once' &&
        arm === 'b' &&
        shared !== null &&
        !sharedAlive()
      ) {
        note = `the shared process exited before arm b was driven — nothing was driven for arm b, and its run would have watched a dead upstream. Fix the shared script (or raise its TTL) and re-run.`;
        return bail('not-ready', null);
      }

      const expectedRoot = arm === 'a' ? realA : realB;
      // Re-check the pinned realpath right before EACH consumer, not once at
      // the top: the shared-upstream startup and its readiness poll below
      // are an up-to-two-minute window in which the arm's own (untrusted)
      // shared daemon could delete the root — tmux -c then silently falls
      // back to $HOME — or swap it for a symlink. `checkRoot` is called
      // again immediately before `start(arm-…)`.
      // 日本語
      // 固定した realpath は冒頭で一度だけでなく、各利用の直前に再確認する。以下の共有上流の起動とその準備完了ポーリングは
      // 最大 2 分程度の窓であり、その間に腕自身の（信頼できない）共有デーモンがルートを削除したり（tmux -c は黙って
      // $HOME にフォールバックする）、シンボリックリンクに差し替えたりできる。`checkRoot` は `start(arm-…)` の直前にも
      // 再度呼ばれる。
      const checkRoot = (): AbArmReport | null => {
        // Identity AND searchability: the validate→use window is where the
        // arm's own code could swap the root for a symlink (realpath moves)
        // or revoke its search bit (tmux -c then falls back silently), so
        // both are re-checked, not just existence.
        // 日本語
        // 同一性と検索可能性の両方を見る。検証から使用までの窓では、腕自身のコードがルートをシンボリックリンクに
        // 差し替えたり（realpath が変わる）、検索ビットを外したり（tmux -c が黙ってフォールバックする）できるので、
        // 存在だけでなく両方を再確認する。
        if (realpathOf(root) !== expectedRoot || !isDir(root)) {
          note = `arm ${arm}'s root ${JSON.stringify(root)} no longer resolves to the validated directory or is no longer searchable (${expectedRoot ?? 'gone'}) — it vanished, was replaced, or lost its search bit mid-run. Nothing was driven for this arm; a harness fact, not a finding.`;
          return bail('unavailable', null);
        }
        return null;
      };
      const rootGoneBeforeShared = checkRoot();
      if (rootGoneBeforeShared) return rootGoneBeforeShared;

      // Shared upstream: one fresh instance per arm unless --shared-once, in
      // which case only arm `a` starts it and arm `b` inherits it running.
      // 日本語
      // 共有上流: --shared-once でない限り腕ごとに新しいインスタンスを 1 つ。--shared-once の場合は腕 `a` だけが起動し、
      // 腕 `b` は動いている状態のものを引き継ぐ。
      // 【補足】共有プロセスの cwd は --shared-cwd があればそれ、なければ per-arm では腕のルート、once では腕 a のルート。
      if (args.shared && (mode === 'per-arm' || arm === 'a')) {
        const sharedCwd = resolve(
          args.sharedCwd ?? (mode === 'once' ? args.armA : root),
        );
        if (
          args.sharedCwd !== undefined &&
          (realpathOf(sharedCwd) !== realShared || !isDir(sharedCwd))
        ) {
          note = `--shared-cwd ${JSON.stringify(args.sharedCwd)} no longer resolves to the validated directory or is no longer searchable — it vanished, was replaced, or lost its search bit mid-run. Nothing was driven for this arm; a harness fact, not a finding.`;
          return mode === 'once' ? 'stop' : bail('unavailable', null);
        }
        // NOTE — a limitation, deliberately not "detected": per-arm mode
        // assumes the `--shared` script runs in the FOREGROUND, because tmux
        // `kill-session` reaps only the session's foreground process. A shared
        // script that daemonizes (setsid/nohup/&) escapes teardown, and its
        // survival cannot be told from a --shared-ready probe: a file- or
        // port-based probe passes on state the dead daemon left behind exactly
        // as it does on a live one (an earlier version inferred survival from
        // the probe and wrongly refused arm b whenever the readiness state
        // simply persisted). So per-arm mode does not attempt that inference;
        // a daemonizing shared script should use --shared-once, where one
        // instance serves both arms by design.
        // 日本語
        // 注意 — 制限事項であり、意図的に「検出」はしない。per-arm モードは `--shared` スクリプトがフォアグラウンドで
        // 動くことを前提とする。tmux の `kill-session` はセッションのフォアグラウンドプロセスしか回収しないからである。
        // デーモン化する共有スクリプト（setsid/nohup/&）は後片付けを逃れ、その生存は --shared-ready のプローブでは
        // 判別できない。ファイルやポートに基づくプローブは、死んだデーモンが残した状態でも生きているときと全く同じように
        // 通ってしまう（以前の版はプローブから生存を推測し、準備完了の状態が単に残っているだけで腕 b を誤って拒否していた）。
        // そのため per-arm モードはその推測を試みない。デーモン化する共有スクリプトは、1 つのインスタンスが設計上両腕を
        // 担当する --shared-once を使うべき。
        const s = start(
          `shared-${arm}`,
          sharedCwd,
          envPrefix(arm, root),
          args.shared,
        );
        if (s.error) {
          note = `tmux could not start the shared process for arm ${arm}: ${s.error} — an environment gap, not a finding`;
          // In `once` mode the one instance serves both arms, so its failure
          // is the RUN's, not the arm's — arm b would only re-time-out
          // against nothing.
          // 日本語
          // `once` モードでは 1 つのインスタンスが両方の腕を担当するので、その失敗は腕ではなく実行全体の失敗である。
          // 腕 b は何もない相手に再びタイムアウトするだけになる。
          return mode === 'once' ? 'stop' : bail('unavailable', null);
        }
        shared = { name: `shared-${arm}`, rcPath: s.rcPath };
        if (args.sharedReady) {
          const ms = pollReady(
            args.sharedReady,
            arm,
            sharedCwd,
            root,
            args.sharedReadyTimeout,
          );
          if (ms === null) {
            note = `the shared process never became ready${mode === 'per-arm' ? ` for arm ${arm}` : ''} within ${args.sharedReadyTimeout}s (\`${args.sharedReady}\`) — nothing was driven${mode === 'per-arm' ? ' for this arm' : ''}, so nothing here is evidence either way.`;
            return mode === 'once' ? 'stop' : bail('not-ready', null);
          }
        }
      }

      // 【補足】腕ごとの準備完了待ち（--ready）。cwd も AB_ARM_ROOT も腕のルート。
      let readyAfterMs: number | null = null;
      if (args.ready) {
        readyAfterMs = pollReady(
          args.ready,
          arm,
          root,
          root,
          args.readyTimeout,
        );
        if (readyAfterMs === null) {
          note = `arm ${arm}'s readiness probe never succeeded within ${args.readyTimeout}s (\`${args.ready}\`) — the arm was not driven.`;
          return bail('not-ready', null);
        }
      }

      const rootGoneBeforeArm = checkRoot();
      if (rootGoneBeforeArm) return rootGoneBeforeArm;
      const a = start(`arm-${arm}`, root, envPrefix(arm, root), args.script);
      if (a.error) {
        note = `tmux could not start arm ${arm}: ${a.error} — an environment gap, not a finding`;
        return bail('unavailable', readyAfterMs);
      }
      // 【補足】ここから本体スクリプトの監視ループ。POLL_MS ごとにログとセンチネルを読み、
      //   - ログが上限超過 → overflowed
      //   - センチネルあり かつ セッション終了 → completed（ログを読み直す）
      //   - 期限超過 → timed-out（outcome の初期値）
      // のいずれかでループを抜ける。
      const droveFrom = Date.now();
      const deadline = droveFrom + args.timeout * 1000;
      let outcome: DriveOutcome = 'timed-out';
      let exitCode: number | null = null;
      let output = '';
      for (;;) {
        // Bounded read. `readCapped` opens once, fstats, and reads at most that
        // many bytes, so an arm writing faster than one poll interval cannot
        // grow its log past the read into an ERR_STRING_TOO_LONG throw (which
        // `readIfThere` would swallow to '', reporting a COMPLETED arm's empty
        // capture — two provably different arms comparing equal). Over
        // MAX_READ_BYTES is overflowed WITHOUT reading (never completed); the
        // soft LOG_MAX_BYTES check below still trims an ordinary overflow.
        // 日本語
        // 上限付きの読み込み。`readCapped` は一度だけ開いて fstat し、そのバイト数までしか読まない。そのため
        // 1 回のポーリング間隔より速く書く腕が、読み込みの途中でログを伸ばして ERR_STRING_TOO_LONG の例外を起こす
        // ことはない（`readIfThere` ならそれを '' として握りつぶし、完了した腕のキャプチャーを空と報告して、明らかに
        // 異なる 2 つの腕を等しいと比較してしまう）。MAX_READ_BYTES を超えたら読まずに overflowed（完了扱いにしない）。
        // 通常のあふれは下の緩い LOG_MAX_BYTES チェックが切り詰めて扱う。
        const cap = readCapped(a.logPath, MAX_READ_BYTES);
        if (cap.overflow) {
          outcome = 'overflowed';
          break;
        }
        output = cap.text;
        const rcText = readIfThere(a.rcPath);
        exitCode = rcText === '' ? null : sentinelExitCode(rcText);
        // Completion needs BOTH the sentinel AND the session gone. The
        // sentinel alone is forgeable: the arm's own (untrusted) code, or a
        // process that escaped its teardown, can plant `arm-<x>.rc` while the
        // real script is still running — the same one-directional-signal trap
        // the shared-liveness check closes. When the wrapper truly exits, its
        // single-window session ends, so requiring `has-session` to fail
        // rejects a plant made mid-drive and costs at most one extra poll on
        // an honest finish. (It does not make the harness tamper-PROOF: a
        // same-uid attacker reaches the tmux socket and could end the session
        // too. Driving untrusted code cannot be fully isolated from that code
        // at one uid — the residual exposure the whole review shares.)
        // 日本語
        // 完了にはセンチネルとセッション終了の両方が必要。センチネルだけでは偽造できる: 腕自身の（信頼できない）コードや、
        // 後片付けを逃れたプロセスが、本物のスクリプトがまだ動いている間に `arm-<x>.rc` を設置できる。これは共有プロセスの
        // 生存確認が塞いだ「一方向のシグナル」の罠と同じ。ラッパーが本当に終了すれば単一ウィンドウのセッションも終わるので、
        // `has-session` の失敗を要求すれば実行途中の設置は拒否でき、正直な終了でもコストは最大 1 回の追加ポーリングで済む。
        // （これで改ざん不可能になるわけではない: 同一 uid の攻撃者は tmux ソケットに届き、セッションを終わらせることもできる。
        // 1 つの uid で信頼できないコードを実行する以上、そのコードから完全に隔離することはできず、これはレビュー全体が
        // 共有する残存リスクである。）
        if (
          exitCode !== null &&
          tmux('has-session', '-t', exact(`arm-${arm}`)).status !== 0
        ) {
          // Re-read the log now that the sentinel is there and the session
          // has ended: the read above
          // happened BEFORE it, and the wrapper writes the sentinel from an
          // EXIT trap strictly after the script's last log write, so a final
          // write landing between the two reads is in the file but not in
          // the snapshot (drive.ts measured the window at ~1 in 70 on
          // near-cap logs). Here the stake is doubled: one arm hitting the
          // race and the other not turns two identical runs into
          // `identicalOutput: false` — a harness-fabricated difference.
          // Re-read (bounded) now the sentinel is there: a final burst past
          // MAX_READ_BYTES between the top-of-iteration read and the sentinel
          // is still classified overflowed rather than swallowed to ''.
          // 日本語
          // センチネルがあり、セッションが終了した今、ログを読み直す。上の読み込みはそれより前に行われており、ラッパーは
          // スクリプトの最後のログ書き込みより厳密に後で EXIT トラップからセンチネルを書くので、2 回の読み込みの間に入った
          // 最後の書き込みはファイルにはあってもスナップショットにはない（drive.ts の実測では上限近くのログで約 70 回に 1 回）。
          // ここでは影響が倍になる: 片方の腕だけがこの競合に当たると、同一の 2 回の実行が `identicalOutput: false`、つまり
          // ハーネスが捏造した差になる。読み直し（上限付き）を行うので、ループ先頭の読み込みとセンチネルの間に
          // MAX_READ_BYTES を超える最後の書き込みがあっても、'' に握りつぶされず overflowed に分類される。
          const done = readCapped(a.logPath, MAX_READ_BYTES);
          if (done.overflow) {
            outcome = 'overflowed';
            break;
          }
          output = done.text;
          outcome = 'completed';
          break;
        }
        // Soft cap, after the read: an ordinary overflow keeps its trimmed tail
        // (unlike the unread hard-ceiling break above).
        // 日本語
        // 読み込み後の緩い上限。通常のあふれは切り詰めた末尾を保持する（上の、読まずに抜ける厳しい上限とは異なる）。
        if (logBytes(a.logPath) > LOG_MAX_BYTES) {
          outcome = 'overflowed';
          break;
        }
        if (Date.now() >= deadline) break;
        waitMs(POLL_MS);
      }
      const droveForMs = Date.now() - droveFrom;
      // A timed-out or overflowed script is still RUNNING — the poll loop
      // only stopped observing it. Left alive it contends with arm b for the
      // same ports and files (the same script, by construction) and an
      // overflowed writer keeps growing its log through arm b's whole
      // window. Killing a session that already exited on completion is a
      // no-op, so this is unconditional.
      // 日本語
      // タイムアウトやあふれで止まったスクリプトはまだ動いている。ポーリングループは観測をやめただけである。
      // 生かしておくと、腕 b と同じポートやファイルを奪い合い（構造上、同じスクリプトなので）、あふれた書き込み元は
      // 腕 b の期間中ずっとログを伸ばし続ける。完了で終了済みのセッションを kill しても何も起きないので、無条件に行う。
      tmux('kill-session', '-t', exact(`arm-${arm}`));
      // Liveness is read BEFORE the per-arm teardown, so "alive at end" means
      // "outlived the arm", not "survived our own kill".
      // 日本語
      // 生存は per-arm の後片付けより前に読むので、「終了時に生存」は「腕より長く生きた」の意味であり、
      // 「自分たちの kill を生き延びた」ではない。
      const sharedAliveAtEnd = shared === null ? null : sharedAlive();
      if (args.shared && mode === 'per-arm' && shared !== null) {
        tmux('kill-session', '-t', exact(shared.name));
        shared = null;
      }
      const { text, truncated } = trimCapture(output);
      return {
        arm,
        root,
        outcome,
        // Null unless the sentinel was reached (the documented invariant): a
        // timed-out or overflowed arm read the rc file every poll iteration
        // and could carry a late — or planted — value otherwise.
        // 日本語
        // センチネルに到達しない限り null（文書化された不変条件）。タイムアウトやあふれの腕はポーリングのたびに
        // rc ファイルを読んでおり、そうしないと遅れて書かれた、あるいは設置された値を持ちうる。
        exitCode: outcome === 'completed' ? exitCode : null,
        readyAfterMs,
        droveForMs,
        output: text,
        truncated,
        sharedAliveAtEnd,
      };
    };

    const a = runArm('a');
    if (a === 'stop') return fail(note, { killedStale });
    armReports.a = a;
    // Arm A failing to complete does not spare arm B: half an A/B is not
    // evidence, but the OTHER half's capture still tells the verifier where
    // the harness needs repair — and in `once` mode a dead shared process
    // makes arm B's run worthless, which `observed` already encodes.
    // 日本語
    // 腕 A が完了しなくても腕 B は実行する。半分の A/B は証拠にならないが、もう半分のキャプチャーは
    // ハーネスのどこを直すべきかを検証者に教えてくれる。また `once` モードで共有プロセスが死んでいれば腕 B の
    // 実行は無価値になるが、それは `observed` がすでに表現している。
    const b = runArm('b');
    if (b !== 'stop') armReports.b = b;
  } finally {
    // Neither teardown may throw out of the finally and discard the report:
    // an untrusted arm can leave runDir un-removable (a chmod, a mount), and
    // tmux can fail transiently — best-effort both, a leak is not worth a
    // lost verdict.
    // 日本語
    // どちらの後片付けも finally から例外を投げてレポートを捨ててはならない。信頼できない腕は runDir を削除不能に
    // できる（chmod やマウント）し、tmux は一時的に失敗しうる。両方ともベストエフォートで行う。リークは判定を
    // 失うほどの価値はない。
    try {
      tmux('kill-server');
    } catch {
      /* best effort */
      // ベストエフォート（失敗しても無視する）
    }
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* best effort */
      // ベストエフォート（失敗しても無視する）
    }
  }

  // 【補足】最終判定。observed = 両腕 completed かつ（--shared なし または 両腕で共有プロセスが生存）。
  // identicalOutput は両腕 completed かつどちらも切り詰めなしのときだけ比較し、それ以外は null。
  // `a?.outcome` はオプショナルチェーン（a が null なら undefined）、`a!` は非 null アサーション（observed が true なら
  // a と b は必ず存在するとコンパイラーに伝える）。
  const { a, b } = armReports;
  const bothCompleted =
    a?.outcome === 'completed' && b?.outcome === 'completed';
  const sharedHeld =
    !args.shared ||
    (a?.sharedAliveAtEnd !== false && b?.sharedAliveAtEnd !== false);
  const observed = Boolean(bothCompleted && sharedHeld);
  const identicalOutput =
    bothCompleted && a && b && !a.truncated && !b.truncated
      ? a.output === b.output
      : null;
  if (observed) {
    note = `both arms completed (a: exit ${a!.exitCode}, b: exit ${b!.exitCode})${args.shared ? `; the shared process outlived ${mode === 'once' ? 'both arms' : 'each arm'}` : ''}. The two captures are the evidence — quote the deciding lines of each as the witness.`;
  } else if (!note) {
    const arms = `a: ${a?.outcome ?? 'not started'}, b: ${b?.outcome ?? 'not started'}`;
    note = sharedHeld
      ? `not observed (${arms}) — a partial A/B licenses no comparison; the captures below say where the harness needs repair.`
      : `not observed (${arms}) — the shared process died before an arm finished, so that arm was watching a dead upstream. Fix the shared script (or raise its TTL) and re-run.`;
  }

  return {
    observed,
    scriptSha256: digest,
    mode,
    killedStale,
    a,
    b,
    identicalOutput,
    note,
    executionBoundary: describeExecutionBoundary({ backend: 'direct' }),
  };
}

// 【補足】yargs のコマンド定義。オプションの検証は yargs に任せず handler と runAbDrive で行い、
// 終了コードを「2 = 呼び出しの誤り（直せる）」「1 = 実行が観測に至らなかった」に分けている。
export const abDriveCommand: CommandModule = {
  command: 'ab-drive',
  describe:
    'Drive the SAME script against two trees (PR arm and base arm) and report the paired captures — same bytes both arms, shared upstream owned end to end, confounds named',
  builder: (yargs) =>
    yargs
      // Opt out of the root parser's `.strict()` (it propagates into
      // subcommands): an unknown flag would otherwise die in the CLI-wide
      // `.fail()` with exit 1 and no report JSON, the run-failed class. With
      // strict off the handler's own required-flag check catches the typo's
      // consequence (a missing flag) and exits 2.
      // 日本語
      // ルートのパーサーの `.strict()`（サブコマンドにも伝播する）から外れる。そうしないと未知のフラグは CLI 全体の
      // `.fail()` で終了コード 1、レポート JSON なしで終わり、run-failed の分類になってしまう。strict を外せば、
      // handler 自身の必須フラグチェックがタイプミスの結果（フラグの欠落）を捕まえて終了コード 2 にする。
      .strict(false)
      // No `demandOption` on the three required strings: a yargs requirement
      // fires the CLI-wide `.fail()` (exit 1) BEFORE the handler, landing a
      // usage error in the run-failed/coupling-fact class instead of the exit-2
      // repairable class the handler and the other five callers use. The
      // handler validates them (=== undefined) so a present-but-empty value
      // still reaches runAbDrive's fail-report path.
      // 日本語
      // 3 つの必須文字列に `demandOption` を付けない。yargs の必須指定は handler より前に CLI 全体の `.fail()`
      // （終了コード 1）を発火させ、使い方の誤りを、handler や他の 5 つの呼び出し元が使う「直せる」終了コード 2 の
      // 分類ではなく、run-failed/coupling-fact の分類に入れてしまう。handler が（=== undefined で）検証するので、
      // 指定はあるが空の値は runAbDrive の fail レポート経路にそのまま届く。
      .option('script', {
        type: 'string',
        describe:
          'Shell script both arms run verbatim (required); AB_ARM (a|b) and AB_ARM_ROOT are exported, and the cwd is the arm root',
      })
      .option('arm-a', {
        type: 'string',
        describe: 'Tree for arm a — conventionally the PR worktree (required)',
      })
      .option('arm-b', {
        type: 'string',
        describe:
          "Tree for arm b — conventionally the base-tree report's `path` (required)",
      })
      .option('ready', {
        type: 'string',
        describe:
          'Command polled (per arm, cwd = arm root, AB_* exported) until it exits 0 before that arm is driven',
      })
      .option('ready-timeout', {
        type: 'number',
        default: 60,
        describe: 'Seconds to wait for each arm’s readiness',
      })
      .option('timeout', {
        type: 'number',
        default: 300,
        describe: 'Seconds each arm gets to reach its sentinel',
      })
      .option('shared', {
        type: 'string',
        describe:
          'Script for a shared upstream (a daemon, a mock provider). Fresh instance per arm by default; see --shared-once',
      })
      .option('shared-ready', {
        type: 'string',
        describe: 'Command polled until it exits 0 after starting --shared',
      })
      .option('shared-ready-timeout', {
        type: 'number',
        default: 60,
        describe: 'Seconds to wait for the shared process',
      })
      .option('shared-once', {
        type: 'boolean',
        default: false,
        describe:
          'One shared instance across BOTH arms (for observer-shaped drives where the arms only watch). Default is fresh-per-arm, because with sequential arms whatever arm a mutates is arm b’s starting state',
      })
      .option('shared-cwd', {
        type: 'string',
        describe:
          'Working directory for --shared. Default: the arm root (per-arm mode) or arm a’s root (--shared-once)',
      })
      .option('server', {
        type: 'string',
        default: `qr-ab-${process.pid}`,
        describe:
          'tmux server name — namespaced so runs cannot capture each other',
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      }),
  handler: (argv) => {
    // stdout is this command's evidence; a reader that left (`| head`) must
    // not crash the process on the async EPIPE path the safe writer misses.
    // 日本語
    // 標準出力はこのコマンドの証拠である。読み手が去った場合（`| head`）でも、安全な書き込み関数が拾えない
    // 非同期の EPIPE 経路でプロセスをクラッシュさせてはならない。
    ignoreBrokenPipe();
    // Required flags, validated HERE (exit 2, repairable) rather than at the
    // yargs layer (exit 1, the coupling-fact class). `=== undefined` only, so a
    // present-but-empty value keeps its deliberate fail-report path inside
    // runAbDrive (the empty-substitution guards there).
    // 日本語
    // 必須フラグは yargs 層（終了コード 1、coupling-fact の分類）ではなく、ここで検証する（終了コード 2、直せる）。
    // `=== undefined` だけを見るので、指定はあるが空の値は runAbDrive 内の意図的な fail レポート経路
    // （空の展開に対するガード）を通る。
    const missing = (['script', 'arm-a', 'arm-b'] as const).filter(
      (k) => (argv as Record<string, unknown>)[k] === undefined,
    );
    if (missing.length > 0) {
      writeStderrLineSafe(
        `ab-drive: missing required ${missing.map((m) => `--${m}`).join(', ')} — pass --script, --arm-a and --arm-b.`,
      );
      process.exitCode = 2;
      return;
    }
    try {
      const bundleNotice = bundleStalenessNotices(process.argv[1], true);
      if (bundleNotice) writeStderrLineSafe(bundleNotice);
      // 【補足】`as unknown as X` は二段キャスト。argv の型は AbDriveArgs と互換でないため、一度 unknown を経由する。
      // `A & B` は交差型（両方のプロパティを持つ型）。
      const a = argv as unknown as AbDriveArgs & {
        'arm-a': string;
        'arm-b': string;
      };
      // Classify an unusable --out BEFORE the drives: both arms can take
      // minutes, and an EISDIR discovered after them throws the whole run's
      // evidence away.
      // 日本語
      // 使えない --out は実行の前に分類する。両方の腕には数分かかることがあり、その後で EISDIR が見つかると
      // 実行全体の証拠が捨てられてしまう。
      if (a.out !== undefined) assertWritableOutPath(a.out);
      const report = runAbDrive({
        ...a,
        armA: a['arm-a'],
        armB: a['arm-b'],
      });
      // stdout first: the report is the run's only evidence, and a failed
      // --out write (ENOSPC mid-write) must not take it down with it.
      // 日本語
      // まず標準出力へ。レポートは実行の唯一の証拠であり、--out の書き込み失敗（書き込み途中の ENOSPC）で
      // 一緒に失われてはならない。
      writeStdoutLine(JSON.stringify(report, null, 2));
      if (a.out) {
        try {
          mkdirSync(dirname(resolve(a.out)), { recursive: true });
          writeFileSync(resolve(a.out), JSON.stringify(report, null, 2));
        } catch (err) {
          writeStderrLine(
            `ab-drive: the report was printed above but --out failed: ${(err as Error).message}`,
          );
        }
      }
      writeStderrLine(`ab-drive: ${report.note}`);
      if (!report.observed) process.exitCode = 1;
    } catch (err) {
      writeStderrLine((err as Error).message);
      // TypeError is the repairable-invocation class — `assertWritableOutPath`
      // is the one path here that throws it (the numeric budgets are
      // validated inside `runAbDrive` and come back as a fail report, exit
      // 1). Exit 2 matches revert-hunk and the other five callers of the
      // helper, so a calling script can tell "fix the flags" from "a run
      // failed".
      // 日本語
      // TypeError は「直せる呼び出し」の分類。ここでそれを投げるのは `assertWritableOutPath` だけである（数値の予算は
      // `runAbDrive` 内で検証され、fail レポート・終了コード 1 として返る）。終了コード 2 は revert-hunk やこのヘルパーの
      // 他の 5 つの呼び出し元と同じで、呼び出し側のスクリプトが「フラグを直せ」と「実行が失敗した」を区別できる。
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
