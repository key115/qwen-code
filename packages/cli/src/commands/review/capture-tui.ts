/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review capture-tui`: run a command in a throwaway terminal and hand
// back what it actually rendered — the evidence producer for rendering claims.
//
// A verifier ruling on "the panel clips at 80 columns" without this command
// reads the layout code and imagines a terminal; measured on this repo, the
// imagining is where rendering verdicts go wrong. This command makes the
// terminal real and the evidence a file:
//
//   tmux (PRIVATE server, -L)  →  .ans (pane text with escapes, always)
//                              →  .png (freeze-rendered, when available)
//
// The safety property is isolation, and it is structural: every tmux call is
// scoped to a per-run private server socket, so the capture cannot see —
// let alone resize or kill — the user's own tmux sessions. The measured
// failure mode of desktop-automation verification was exactly "drives the
// user's own windows"; a private server makes that impossible rather than
// discouraged. `kill-server` at the end reaps the server, the session, the
// holder and everything still attached to the pane — which is everything a
// normal command leaves behind. It is NOT a process-tree reaper: a command
// that DAEMONIZES (setsid, `spawn(..., {detached: true}).unref()`, a TUI
// that forks a browser or updater helper) puts its descendant in a new
// session, and no portable kill reaches it — measured, with a control arm:
// the detached grandchild outlived the reap, the attached one did not.
// Nothing links that process back to the capture afterwards either (its
// parent is already init), so guessing at it would kill the wrong pid.
// Capture such commands only when you are prepared to reap their daemons
// yourself.
//
// WHAT THIS COMMAND GUARANTEES ABOUT FILES, and what it does not.
//
// It guarantees, against ordinary conditions — a re-used --out, a stale
// artifact from a previous run, an unrelated file that happens to hold one
// of the names, a concurrent capture on a different --out, a host that runs
// out of descriptors or disk mid-run:
//
//   · it never writes over, or deletes, a file it cannot show a previous
//     run of THIS command wrote (manifest signature: the evidence rung, the
//     absolute ansPath it recorded, and a settledBy from the closed set);
//   · it never credits bytes it did not produce as this run's evidence;
//   · it refuses rather than hangs, crashes, or half-writes — every refusal
//     is exit 3, a reason on stderr, and machine-readable JSON on stdout;
//   · it leaves no tmux server, session, or holder behind, for everything
//     that stays in the capture's own session (see the reap comment for the
//     one documented exception: commands that daemonize a descendant).
//
// It does NOT guarantee any of that against an ACTIVE adversary sharing the
// uid — a process deliberately racing this one to swap files, symlinks, or
// directories between a check and the syscall that follows it. Node exposes
// no *at() syscalls (openat/unlinkat against a directory descriptor), so
// every path here resolves BY NAME, and a name can be redirected in the
// interval no userspace check can close. Hardening against that model is
// real work with its own guarantees and its own tests; it is deliberately
// NOT this file's claim, and a finding of that shape is a feature request
// against a stated non-goal rather than a defect against this contract.
//
// The practical boundary: an actor able to win those races already shares
// the uid, and can read the .ans, edit the source tree under review, or
// replace the reviewing binary outright. This command is not the weak link
// in that scenario, and pretending otherwise would buy a false guarantee.
//
// Degradation is explicit, not silent: the manifest names which evidence rung
// was reached (`png` or `ans-only`) and why, because a verifier must say
// which rung its verdict stands on — a PNG is publishable rendering evidence,
// an .ans proves bytes but not pixels, and prose is neither. A REFUSED
// capture writes no manifest at all — the bottom rung (`none`) is reported by
// the refusal JSON on stdout instead, so a missing manifest reads as a
// refusal, not corruption.
//
// 日本語
// `qwen review capture-tui`: 使い捨ての端末でコマンドを実行し、実際に描画されたものを返す —
// 「描画に関する主張」の証拠を作るツール。
//
// このコマンド無しで「パネルが 80 桁で切れる」について判定する検証者は、レイアウトのコードを読んで
// 端末を想像するしかない。このリポジトリで計測したところ、描画の判定が誤るのはまさにその「想像」の
// 部分だった。このコマンドは端末を本物にし、証拠をファイルにする:
//
//   tmux（専用サーバー、-L）→ .ans（エスケープ付きのペインテキスト。常に出力）
//                         → .png（freeze で描画。利用可能な場合）
//
// 安全性の要は「隔離（isolation）」であり、それは構造的に保証される: すべての tmux 呼び出しは
// 実行ごとの専用サーバーソケットにスコープされるので、取得処理はユーザー自身の tmux セッションを
// 見ることすらできない — ましてリサイズや kill はできない。デスクトップ自動操作による検証で計測された
// 失敗モードはまさに「ユーザー自身のウィンドウを操作してしまう」ことだった。専用サーバーは、それを
// 「推奨しない」のではなく「不可能」にする。最後の `kill-server` はサーバー、セッション、ホルダー
// （holder）、そしてまだペインに接続しているものすべてを回収する — 通常のコマンドが残すものは
// それで全部である。ただしプロセスツリーの回収器ではない: デーモン化する（setsid、
// `spawn(..., {detached: true}).unref()`、ブラウザやアップデーター補助プロセスを fork する TUI）
// コマンドは子孫を新しいセッションに置き、移植性のある kill はそこに届かない — 対照群付きで計測済み:
// 切り離された孫プロセスは回収後も生き残り、接続されたままの方は生き残らなかった。その後そのプロセスを
// 取得処理に結び付けるものも何も無い（親はすでに init）ので、推測で kill すると別の pid を殺してしまう。
// そうしたコマンドは、自分でデーモンを回収する用意があるときだけ取得すること。
//
// このコマンドがファイルについて保証すること、保証しないこと。
//
// 通常の状況 — 再利用された --out、以前の実行の古い成果物、たまたま同じ名前を持つ無関係なファイル、
// 別の --out での並行取得、実行途中でファイルディスクリプタやディスクが尽きるホスト — に対しては
// 次を保証する:
//
//   · 「このコマンドの以前の実行が書いた」と示せないファイルは、決して上書きも削除もしない
//     （マニフェストの署名: 証拠の段（rung）、記録された絶対パスの ansPath、閉じた集合に属する settledBy）;
//   · 自分が生成していないバイト列を、今回の実行の証拠として扱わない;
//   · ハング・クラッシュ・書きかけにせず「拒否」する — 拒否は必ず終了コード 3、標準エラーに理由、
//     標準出力に機械可読な JSON;
//   · 取得自身のセッションに留まるものについては、tmux サーバー・セッション・ホルダーを何も残さない
//     （唯一の文書化された例外は回収コメントを参照: 子孫をデーモン化するコマンド）。
//
// 同じ uid を共有する「能動的な攻撃者」— 検査とその直後のシステムコールの間でファイル・シンボリック
// リンク・ディレクトリを差し替えようと意図的に競合するプロセス — に対しては、上記のどれも保証しない。
// Node は *at() 系のシステムコール（ディレクトリディスクリプタに対する openat/unlinkat）を公開して
// いないので、ここのパスはすべて「名前で」解決され、その間隔でのリダイレクトはユーザー空間のどんな
// 検査でも塞げない。そのモデルへの堅牢化は、独自の保証とテストを伴う本格的な作業であり、意図的に
// このファイルの主張には含めていない。その形の指摘は、この契約に対する欠陥ではなく、明示した
// 非目標（non-goal）に対する機能要望である。
//
// 実際上の境界: それらの競合に勝てる主体はすでに uid を共有しており、.ans を読むことも、レビュー対象の
// ソースツリーを編集することも、レビューしているバイナリそのものを置き換えることもできる。
// そのシナリオでこのコマンドは弱点ではなく、そうでないふりをすれば偽りの保証を買うことになる。
//
// 品質の低下は黙ってではなく明示的に伝える: マニフェストは、どの証拠の段に到達したか（`png` か
// `ans-only`）とその理由を記す。検証者は自分の判定がどの段に立っているかを言わなければならないからだ —
// PNG は公開可能な描画の証拠、.ans はバイト列は証明するがピクセルは証明しない、文章はどちらでもない。
// 「拒否された」取得はマニフェストを一切書かない — 最下段（`none`）は代わりに標準出力の拒否 JSON で
// 報告されるので、マニフェストが無いことは破損ではなく拒否と読める。
//
// 【補足】このファイルの役割:
// - `qwen review capture-tui --command <cmd> --out <basename> ...` サブコマンドの実装
//   （<basename>.ans / .png / .json が書き出される）
//   （packages/cli/src/commands/review.ts で登録）。レビューエージェント（検証者）が TUI の描画に
//   関する指摘を検証するときに呼ぶ。
// - 処理の流れ: (1) tmux / freeze の可用性プローブ → (2) 専用ソケット（-L）で tmux サーバーと
//   「ホルダー」ペインを起動 → (3) 対象コマンドを実行し、--ready / --keys / --until / settle 時間で
//   描画が落ち着くのを待つ → (4) capture-pane で .ans を取得 → (5) freeze があれば .png に描画 →
//   (6) マニフェスト JSON を書き、tmux サーバーを kill して回収。
// - 純粋なロジック（tmux 引数組み立て、ソケット名、ジオメトリ検証など）は ./lib/tui-capture.ts にある。
// - 多くのコメントは「ハングしない（belt = タイムアウトの安全帯）」「ユーザーの tmux に触れない」
//   「他人のファイルを上書き・削除しない」「拒否は必ず exit 3 + JSON」という契約を守るための理由説明。

import type { CommandModule } from 'yargs';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  lstatSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createContext, runInContext, type Context } from 'node:vm';
import {
  writeStdoutLine,
  writeStdoutLineSafe,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { refuseHostExecutionPhase } from './lib/sandboxed-exec.js';
import {
  resolveOnPath,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  captureServerName,
  freezePlan,
  tmuxPlan,
  tmuxSupportsCaptureN,
  tmuxSupportsCaptureT,
  tmuxPadsWithCaptureN,
  isNothingToKill,
  isSocketDirNeverCreated,
  isSocketDirUnusable,
  verdictExaminedBase,
  validGeometry,
  type CaptureManifest,
} from './lib/tui-capture.js';

// 【補足】yargs がパースした CLI 引数。`string | undefined` はオプション未指定を表す。
// settleMs = 取得前の固定待ち時間（--until 指定時や --ready のタイムアウト時は無視）、
// until = ペインのテキストがこの正規表現に一致したら即取得、ready = この正規表現に一致してから
// --keys を送る、keys = tmux send-keys に渡すトークン列、out = 出力ファイルのベース名、
// timeoutMs = --ready 待ちと --until ポーリングで共有する期限（全体の実時間上限ではない）。
interface CaptureTuiArgs {
  command: string;
  cwd: string | undefined;
  cols: number;
  rows: number;
  settleMs: number;
  until: string | undefined;
  ready: string | undefined;
  keys: string[] | undefined;
  out: string;
  timeoutMs: number;
}

/** The availability-probe deadline, a seam like its two belt siblings: a
 * hanging `tmux -V`/`freeze --help` would otherwise block runCaptureTui
 * before the refusal contract or any signal handler exists — and without
 * the seam the belt itself is untestable.
 *
 * 日本語
 * 可用性プローブの期限。2 つの兄弟の「安全帯（belt、タイムアウト）」と同じくテスト用の継ぎ目（seam）
 * として公開する: ハングした `tmux -V`/`freeze --help` は、拒否の契約やシグナルハンドラが存在する前に
 * runCaptureTui をブロックしてしまう — そして継ぎ目が無いと安全帯そのものをテストできない。
 * 【補足】`10_000` の `_` は数値リテラルの桁区切り（Java の `10_000` と同じ）。
 * テストはこのオブジェクトのプロパティを書き換えて短いタイムアウトにする。
 */
export const probeBudget = { timeoutMs: 10_000 };

/** The holder-init sentinel deadline, a seam like the other belts — a pane
 * that dies at startup must refuse within it, and without the seam neither
 * the floor nor the ceiling is provable.
 *
 * 日本語
 * ホルダー初期化の番兵（sentinel）を待つ期限。他の安全帯と同じく継ぎ目として公開 — 起動時に死ぬ
 * ペインはこの時間内に拒否しなければならず、継ぎ目が無いと下限も上限も証明できない。
 */
export const holderInit = { timeoutMs: 10_000 };

// 【補足】プローブ結果の判別共用体（discriminated union）。`status` の値で型が絞り込まれる
// （Java の sealed interface + record に近い）。ok = 応答あり、absent = 未インストール、
// hung = 存在するが正常に応答しない（タイムアウト、起動失敗、異常終了、シグナル死）。
type ProbeResult =
  | { status: 'ok'; out: string }
  | { status: 'absent' }
  // Belt-killed: present but not answering. Reported distinctly — an
  // operator told "not installed" for a wedged binary goes to fix an
  // installation that exists (the freeze render path names its belt kill
  // for the same reason).
  // `code` is set when the probe answered neither cleanly nor with
  // absence. `spawned` distinguishes the two ways that happens: false when
  // the spawn itself failed (EMFILE/ENFILE/EACCES — the binary may be
  // perfectly installed and this host could not start it), true when the
  // binary RAN and failed (a non-zero exit, a signal). The messages say
  // which, because "could not spawn it" is a false claim about the second.
  //
  // 日本語
  // 安全帯で kill された: 存在するが応答しない。区別して報告する — 固まったバイナリについて
  // 「インストールされていない」と伝えられたオペレーターは、存在するインストールを直しに行ってしまう
  // （freeze の描画経路が安全帯による kill を名指しするのも同じ理由）。
  // `code` は、プローブが正常応答でも不在でもなかった場合に設定される。`spawned` はその 2 通りを
  // 区別する: 起動自体が失敗した（EMFILE/ENFILE/EACCES — バイナリは正しくインストールされているかも
  // しれないが、このホストが起動できなかった）なら false、バイナリが「実行されて」失敗した（非ゼロ
  // 終了、シグナル）なら true。「起動できなかった」は後者については誤った主張になるので、メッセージは
  // どちらかを明示する。
  | { status: 'hung'; code?: string; spawned?: boolean };

/** Whether a hung-probe code is "the child died by signal" — spawnSync
 * reports a signal kill as `{status: null, signal}` with no errno, and
 * probeOutput maps it to `signal <SIG>`. A signal death establishes HOW
 * the child died and NOTHING about its usability: the spawn-sync child
 * sits in this process's own group (no `detached`), so a group-directed
 * signal — coreutils `timeout`, a terminal Ctrl-C, a harness kill —
 * reaches the probe while this process's own handler stays queued until
 * the drain. Asserting "ran and failed" there persisted "installed but
 * not usable here" into the manifest for a host that never answered,
 * and refusing the whole run sent the operator to fix a healthy binary.
 *
 * 日本語
 * hung プローブのコードが「子プロセスがシグナルで死んだ」を表すかどうか — spawnSync はシグナルによる
 * kill を errno 無しの `{status: null, signal}` として報告し、probeOutput はそれを `signal <SIG>` に
 * 変換する。シグナル死は子が「どう」死んだかを示すだけで、使えるかどうかについては「何も」示さない:
 * spawnSync の子はこのプロセス自身のプロセスグループにいる（`detached` 無し）ので、グループ宛ての
 * シグナル — coreutils の `timeout`、端末の Ctrl-C、ハーネスによる kill — はプローブに届く一方で、
 * このプロセス自身のハンドラは同期処理が終わるまでキューに積まれたままになる。そこで「実行されて
 * 失敗した」と断定すると、一度も応答しなかったホストについて「インストール済みだがここでは使えない」と
 * マニフェストに残り、実行全体を拒否してオペレーターに健全なバイナリを直しに行かせていた。
 * 【補足】`code?.startsWith(...) ?? false` — code が undefined なら `?.` で undefined になり、`??` で false。
 */
function isSignalDeathCode(code: string | undefined): boolean {
  return code?.startsWith('signal ') ?? false;
}

/** Probe the binary itself (`tmux -V` / `freeze --help`), not `which`: a
 * host without `which` would otherwise misdiagnose an installed binary as
 * missing, and the binary answering is the only fact that matters. Answers
 * with a ProbeResult — `ok` carries the trimmed stdout, and a belt-killed
 * binary is `hung`, NEVER `absent`: an operator told "not installed" for a
 * wedged binary goes to fix an installation that exists.
 *
 * 日本語
 * `which` ではなくバイナリ自体（`tmux -V` / `freeze --help`）をプローブする: `which` の無いホストでは
 * インストール済みのバイナリを不在と誤診してしまうし、重要な事実は「バイナリが応答するか」だけだからだ。
 * ProbeResult で答える — `ok` はトリムした標準出力を持ち、安全帯で kill されたバイナリは `hung` であって
 * 決して `absent` ではない: 固まったバイナリについて「未インストール」と伝えられたオペレーターは、
 * 存在するインストールを直しに行ってしまう。
 */
function probeOutput(bin: string, flag: string): ProbeResult {
  // Resolved, never bare: execvp honours the empty-PATH-element → cwd rule
  // that `resolveOnPath` refuses, and the cwd here is the reviewed worktree.
  // A `tmux` planted there would answer this probe AND every control call
  // that follows it — the attacker would BE the tmux, and every `-L` scoping
  // defence in this file is downstream of a binary it no longer chose.
  // Unresolvable reads as absent, which is the same answer execve's ENOENT
  // produces below and the same refusal wording: the binary is not reachable
  // at an absolute PATH element, which is the only place this command looks.
  //
  // 日本語
  // 素の名前ではなく、必ず解決済みのパスで起動する: execvp は「PATH の空要素 → カレントディレクトリ」
  // の規則に従うが `resolveOnPath` はそれを拒否する。そしてここのカレントディレクトリはレビュー対象の
  // ワークツリーである。そこに仕込まれた `tmux` は、このプローブにも、その後のすべての制御呼び出しにも
  // 応答してしまう — 攻撃者が tmux そのものになり、このファイルの `-L` によるスコープ防御はすべて、
  // もはや自分で選んでいないバイナリの下流に置かれることになる。解決できない場合は「不在」と読む。
  // それは下の execve の ENOENT と同じ答えで、拒否の文言も同じ: バイナリは絶対パスの PATH 要素から
  // 到達できない。このコマンドが探すのはそこだけである。
  const resolved = resolveOnPath(bin);
  if (resolved === undefined) return { status: 'absent' };
  const r = spawnSync(resolved, [flag], {
    encoding: 'utf8',
    timeout: probeBudget.timeoutMs,
    // SIGKILL, not the default SIGTERM: a TERM-immune child (trap '' TERM)
    // blocks the sync spawn past any belt — measured unkillable except by
    // external SIGKILL.
    // 日本語: 既定の SIGTERM ではなく SIGKILL: TERM を無視する子（trap '' TERM）は、どんな安全帯を
    // 過ぎても同期 spawn をブロックする — 外部からの SIGKILL 以外では殺せないことを計測済み。
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status === 0) return { status: 'ok', out: (r.stdout ?? '').trim() };
  // 【補足】`r.error && ...code` — エラーがあればその errno コード（'ETIMEDOUT' 等）、無ければ undefined。
  const code = r.error && (r.error as NodeJS.ErrnoException).code;
  if (code === 'ETIMEDOUT') return { status: 'hung' };
  // ENOBUFS is spawnSync's maxBuffer overrun — the binary RAN and spewed
  // past the capture limit, so it answers like a non-zero exit, not like a
  // spawn failure; the render degradation branch already discriminates it.
  // 日本語: ENOBUFS は spawnSync の maxBuffer 超過 — バイナリは「実行されて」取得上限を超えて出力した
  // ので、起動失敗ではなく非ゼロ終了と同じ扱いにする。描画の品質低下分岐はすでにこれを区別している。
  if (code === 'ENOBUFS') return { status: 'hung', code, spawned: true };
  // A spawn that could not even be attempted is NOT an absent binary: under
  // fd exhaustion (the transient condition this file names three times)
  // both probes reported 'not installed', and that false environment claim
  // then persisted into the manifest's degradedBecause. ENOENT is the only
  // answer that CAN mean absent — with a caveat the refusal wording has to
  // carry: execve also answers ENOENT when the file exists and is
  // executable but its interpreter does not (a broken shebang, a dangling
  // `#!/usr/bin/env` chain — measured: a mode-0755 tmux with
  // `#!/nonexistent/interp` is indistinguishable here from no tmux at all).
  // Nothing in the spawn result separates them, so the refusal says both
  // rather than asserting the one it cannot know.
  //
  // 日本語
  // 起動を試みることすらできなかった spawn は、バイナリ不在ではない: ファイルディスクリプタ枯渇
  // （このファイルが 3 回言及している一時的な状況）の下では、両方のプローブが「未インストール」と報告し、
  // その誤った環境の主張がマニフェストの degradedBecause に残っていた。不在を「意味しうる」のは
  // ENOENT だけ — ただし拒否の文言が伝えるべき但し書き付きで: execve は、ファイルが存在し実行可能でも
  // そのインタプリタが存在しない場合（壊れた shebang、ぶら下がった `#!/usr/bin/env` の連鎖 — 計測済み:
  // `#!/nonexistent/interp` を持つモード 0755 の tmux は、ここでは tmux がまったく無い場合と区別
  // できない）にも ENOENT を返す。spawn の結果にはそれらを分けるものが何も無いので、拒否の文言は、
  // 分からない方を断定せず両方を述べる。
  if (code && code !== 'ENOENT') {
    return { status: 'hung', code, spawned: false };
  }
  // Nor is a binary that RAN and failed: an installed freeze whose --help
  // exits non-zero, or dies on a signal, spawned fine — reporting it as not
  // installed sends an operator to install something already present.
  // 日本語: 「実行されて」失敗したバイナリも不在ではない: --help が非ゼロで終了する、またはシグナルで
  // 死ぬインストール済みの freeze は、正常に起動している — 未インストールと報告すると、オペレーターに
  // すでにあるものをインストールさせに行かせてしまう。
  if (r.status !== null && r.status !== 0) {
    return { status: 'hung', code: `exit ${String(r.status)}`, spawned: true };
  }
  if (r.signal) {
    return { status: 'hung', code: `signal ${r.signal}`, spawned: true };
  }
  return { status: 'absent' };
}

/** How much stdout+stderr the freeze render spawn will hold. Explicit, not
 * Node's silent 1 MiB default: an overrun does not truncate, it KILLS the
 * child (SIGKILL + ENOBUFS), so the value is part of the render contract
 * and the degradation wording names it.
 *
 * 日本語
 * freeze 描画の spawn が保持する標準出力＋標準エラーの量。Node の暗黙の既定値 1 MiB に頼らず明示する:
 * 超過は切り詰めではなく子プロセスの「kill」（SIGKILL + ENOBUFS）になるので、この値は描画の契約の
 * 一部であり、品質低下の文言にも名前が出る。
 */
const FREEZE_MAX_BUFFER = 8 * 1024 * 1024;

/** The freeze render invocation, exported as a seam: the 30s belt against a
 * wedged freeze (measured hangs on this repo's own workflows) is otherwise
 * untestable — a test cannot wait out the real value to prove the belt
 * exists — and `bin` lets a test point the render at a fake binary by
 * absolute path (a PATH shim is skipped by execvp when non-executable).
 * Tests override and restore; production never does.
 *
 * 日本語
 * freeze 描画の呼び出し設定。継ぎ目として公開する: 固まった freeze（このリポジトリ自身のワークフローで
 * ハングを計測済み）に対する 30 秒の安全帯は、これが無いとテストできない — テストが本物の値を待ち切って
 * 安全帯の存在を証明することはできない — し、`bin` によってテストは絶対パスで偽のバイナリを指せる
 * （実行不可の PATH シムは execvp に飛ばされる）。テストは上書きして元に戻す。本番では決して変えない。
 * 【補足】freeze は charmbracelet 製の、ANSI テキストを画像（PNG）に描画する CLI ツール。
 */
export const freezeRender = { bin: 'freeze', timeoutMs: 30_000 };

/** The availability probes, exported as a seam: the no-tmux refusal fires
 * exactly where `describe.skipIf(!hasTmux)` skips the real-tmux tests, so
 * without this seam that path is untestable in the one environment where it
 * matters. Tests override a probe and restore it; production never does.
 *
 * 日本語
 * 可用性プローブ。継ぎ目として公開する: tmux 無しの拒否は、まさに `describe.skipIf(!hasTmux)` が
 * 本物の tmux を使うテストを飛ばす環境で発火するので、この継ぎ目が無いと、その経路は重要になる唯一の
 * 環境でテストできない。テストはプローブを上書きして元に戻す。本番では決して変えない。
 */
export const probes = {
  // The VERSION LINE, not a boolean: capture-pane -N needs tmux 3.1, and a
  // host with an older tmux must be told so up front — the real cause named,
  // no server started — instead of dying mid-capture on the unknown flag.
  // 日本語: 真偽値ではなく「バージョン行」を返す: capture-pane -N には tmux 3.1 が必要で、古い tmux の
  // ホストには最初にそう伝えなければならない — 本当の原因を名指しし、サーバーは起動しない — 取得の途中で
  // 未知のフラグにより死ぬのではなく。
  tmux: (): ProbeResult => probeOutput('tmux', '-V'),
  // `--help`, not `--version`: freeze ≤0.1.6 (the whole 2024 release line)
  // has no --version flag and would be misdiagnosed as absent; --help exits
  // 0 on both release lines (measured on v0.1.6 and v0.2.2).
  // 日本語: `--version` ではなく `--help`: freeze ≤0.1.6（2024 年のリリース系列すべて）には
  // --version フラグが無く、不在と誤診される。--help はどちらの系列でも 0 で終了する（v0.1.6 と
  // v0.2.2 で計測済み）。
  freeze: (): ProbeResult => probeOutput('freeze', '--help'),
  // The holder's own `sleep`. A probe like the two above so a test can
  // answer "PATH has no sleep" without editing the process's PATH, which is
  // how the degraded-PATH refusal below gets covered at all.
  // 日本語: ホルダー自身が使う `sleep`。上の 2 つと同じくプローブにしておくことで、テストはプロセスの
  // PATH を編集せずに「PATH に sleep が無い」と答えられる。下の「劣化した PATH」の拒否はそれによって
  // 初めてカバーされる。
  sleepBin: (): string | undefined => resolveOnPath('sleep'),
};

/** Whether tmux would actually USE this socket base.
 *
 * The two tests the start gate applies, shared so the reap cannot drift from
 * it. `-L` PINS a base in the client's environment but does not bind tmux to
 * it: an unusable base sends the client to /tmp, which is exactly why the
 * reap's failure path checks `verdictExaminedBase` before believing a
 * wording. The success path needs the same question asked a different way —
 * an exit-0 kill proves something died where the client LOOKED, not where it
 * was aimed.
 *
 * 日本語
 * tmux がこのソケットのベースディレクトリを実際に「使う」かどうか。
 *
 * 起動ゲートが適用する 2 つの検査で、回収処理がそれとずれないよう共有している。`-L` はクライアントの
 * 環境でベースを「固定」するが、tmux をそこに縛り付けはしない: 使えないベースだとクライアントは /tmp に
 * 行く。だからこそ回収の失敗経路は、文言を信じる前に `verdictExaminedBase` を確認する。成功経路にも
 * 別の形で同じ問いが必要だ — 終了コード 0 の kill が証明するのは、クライアントが「見た」場所で何かが
 * 死んだことであって、狙った場所ではない。
 */
function baseIsUsable(base: string): boolean {
  try {
    // Directoryness FIRST, like the --cwd gate: a regular file (or a symlink
    // to one) passes W_OK|X_OK on some hosts.
    // 日本語: --cwd ゲートと同様、ディレクトリかどうかを「先に」確認する: 通常ファイル（またはそれへの
    // シンボリックリンク）は一部のホストで W_OK|X_OK を通ってしまう。
    if (!statSync(base).isDirectory()) return false;
    accessSync(base, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** What a capture's own socket looked like at start, by identity. （取得自身のソケットが開始時にどうだったかを、識別情報で記録したもの） */
export interface SocketStamp {
  ino: number;
  mode: number;
  mtimeMs: number;
}

/** Whether an lstat reading is still the FILE a stamp named.
 *
 * Exported so the comparison can be pinned directly: it cannot be reached
 * behaviourally on a filesystem that hands out a fresh inode per create,
 * which is every filesystem a test can rely on. An inode is not a durable
 * name for a file — ext-family allocators return the freed number on an
 * immediate same-directory recreate (measured 5/5 on a review host) — so an
 * inode-only comparison read `rm` + recreate at the socket path as "still
 * ours" and credited a verdict about the replacement. Mode and mtime are
 * the same two the rest of this PR already compares: the sweep's post-kill
 * re-check takes mode, `changed()` takes size and mtime, and this was the
 * narrowest of the three.
 *
 * 日本語
 * lstat の読み取り結果が、まだスタンプが指した「その」ファイルかどうか。
 *
 * 比較を直接固定（テスト）できるよう export している: 作成ごとに新しい inode を払い出すファイル
 * システム — テストが頼れるのはそういうファイルシステムだけ — では、振る舞いからはここに到達できない。
 * inode はファイルの永続的な名前ではない — ext 系のアロケータは同じディレクトリで直後に再作成すると
 * 解放された番号を返す（レビューホストで 5/5 回計測） — ので、inode だけの比較では、ソケットパスでの
 * `rm` + 再作成を「まだ自分のもの」と読み、置き換え後のものについての判定を自分の手柄にしていた。
 * モードと mtime は、この PR の他の箇所がすでに比較しているのと同じ 2 つである: スイープの kill 後の
 * 再確認はモードを、`changed()` はサイズと mtime を使い、これが 3 つの中で最も狭かった。
 */
export function isSameSocket(stamp: SocketStamp, st: SocketStamp): boolean {
  return (
    st.ino === stamp.ino &&
    st.mode === stamp.mode &&
    st.mtimeMs === stamp.mtimeMs
  );
}

/** The flags every artifact write opens with.
 *
 * Named and exported because the one that matters most cannot be reached by
 * a behavioural test: `O_NONBLOCK` only changes the outcome when a FIFO
 * lands in the microseconds between `changed()`'s lstat and this open. A
 * FIFO present at any other moment is caught by `changed()` as the occupant
 * it is, so a test can only win that race by spraying — and a race a test
 * loses proves nothing. Without the flag, `open(O_WRONLY)` on a FIFO waits
 * for a reader that never comes, on the MAIN THREAD, inside a synchronous
 * syscall: the refusal contract breaks outright (no reason on stdout, no
 * exit 3) and only an external SIGKILL ends it. The manifest READ open
 * carries the same flag against the same class, and that side IS covered.
 *
 * `O_NOFOLLOW` so a symlink at the path is never written THROUGH; the
 * atomic create-or-fail form, and the identity guarantees that go with it,
 * are the hardening PR's business. A regular file is unaffected by either.
 *
 * 日本語
 * すべての成果物の書き込みで使う open フラグ。
 *
 * 名前を付けて export しているのは、最も重要なフラグが振る舞いテストでは到達できないからだ:
 * `O_NONBLOCK` が結果を変えるのは、`changed()` の lstat とこの open の間の数マイクロ秒に FIFO
 * （名前付きパイプ）が置かれた場合だけ。それ以外の時点にある FIFO は `changed()` が占有物として
 * 捕まえるので、テストがその競合に勝つには乱射するしかない — そしてテストが負ける競合は何も証明しない。
 * このフラグが無いと、FIFO に対する `open(O_WRONLY)` は来ない読み手を待ち続ける。しかもメインスレッドの
 * 同期システムコールの中で: 拒否の契約は完全に壊れ（標準出力に理由なし、exit 3 なし）、外部からの
 * SIGKILL でしか終わらない。マニフェストを「読む」open も同じクラスに対して同じフラグを持ち、そちらは
 * テストでカバーされている。
 *
 * `O_NOFOLLOW` は、パスにあるシンボリックリンクを決して「通り抜けて」書かないため。原子的な
 * 「作成するか失敗する」形とそれに伴う識別の保証は、堅牢化 PR の担当である。通常ファイルはどちらの
 * フラグの影響も受けない。
 * 【補足】`?? 0` は、プラットフォーム（Windows 等）でその定数が未定義なら 0（フラグ無し）にする。
 */
export const ARTIFACT_OPEN_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_TRUNC |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

/** A capture manifest is a few hundred bytes; anything past this is not
 * one, and reading it would cost more than refusing does.
 *
 * 日本語
 * 取得マニフェストは数百バイトである。これを超えるものはマニフェストではなく、読むコストの方が
 * 拒否するコストより高い。
 */
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** The signals Node lets JavaScript observe whose default action would
 * otherwise terminate the process past the finally-based reap. NOT every
 * such signal exists here — SIGUSR2, SIGALRM, SIGXCPU and friends still
 * kill the process with the server standing, and SIGKILL cannot be caught
 * at all; the holder's own watchdog is what bounds those: a closed terminal window HUPs the foreground process
 * group (measured: exit 129 with server, socket and holder all surviving),
 * and the capture window legally runs up to an hour. Exported so the signal
 * tests iterate the REAL list.
 *
 * 日本語
 * Node が JavaScript から観測させてくれるシグナルのうち、既定の動作だと finally ベースの回収を
 * 飛び越えてプロセスを終了させてしまうもの。そうしたシグナルが「すべて」ここにあるわけではない —
 * SIGUSR2、SIGALRM、SIGXCPU などは依然としてサーバーを残したままプロセスを殺し、SIGKILL はそもそも
 * 捕捉できない。それらを抑えるのはホルダー自身のウォッチドッグである: 閉じられた端末ウィンドウは
 * フォアグラウンドのプロセスグループに HUP を送り（計測済み: 終了コード 129 で、サーバー・ソケット・
 * ホルダーはすべて生き残った）、取得の窓は正当に最大 1 時間続きうる。シグナルのテストが「本物の」
 * リストを反復できるよう export している。
 * 【補足】`as const` を付けると配列が読み取り専用のタプル型（要素がリテラル型）になる。
 * Java の enum に近い使い方ができる。
 */
export const REAP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

/** The tmux control-call deadline, exported as a seam like its freezeRender
 * sibling: belt-less, a wedged server blocks the first execFileSync forever
 * — and in reap() the process could not even die on the re-raised signal.
 * Tests shorten it; production never does.
 *
 * 日本語
 * tmux 制御呼び出しの期限。兄弟の freezeRender と同じく継ぎ目として公開する: 安全帯が無いと、固まった
 * サーバーは最初の execFileSync を永遠にブロックする — そして reap() の中では、再送出したシグナルで
 * プロセスが死ぬことすらできなかった。テストは短縮する。本番では決して変えない。
 */
export const tmuxControl = { timeoutMs: 15_000 };

// 【補足】すべての tmux 制御呼び出し（サーバー起動・capture-pane・send-keys・kill-server）を通す
// 唯一の関数。解決済みの絶対パスで同期実行し、標準出力を文字列で返す。失敗時は例外を投げる。
// env を渡すと、その環境（ソケットのベースディレクトリを決める TMUX_TMPDIR 等）で実行する。
function tmux(argv: string[], env?: NodeJS.ProcessEnv): string {
  // Same reason as the probe above, and this is the site that matters most:
  // every control call — start, capture, send-keys, kill — flows through
  // here, so a cwd-planted `tmux` would author the `.ans` bytes and the
  // manifest that the verdict machinery consumes as rendering evidence.
  // Resolved per call rather than cached: PATH is a test seam here, and a
  // cache would make the first capture in a process decide the rest.
  // Unresolvable throws rather than falling back to the bare name — the
  // fallback IS the hole — and it is nearly unreachable in practice, since
  // the availability probe refuses the run before any control call when
  // tmux cannot be resolved.
  //
  // 日本語
  // 上のプローブと同じ理由で、しかもここが最も重要な箇所である: 起動・取得・send-keys・kill の
  // すべての制御呼び出しがここを通るので、カレントディレクトリに仕込まれた `tmux` は、判定の仕組みが
  // 描画の証拠として消費する `.ans` のバイト列とマニフェストを書けてしまう。キャッシュせず呼び出し
  // ごとに解決する: ここでは PATH がテストの継ぎ目であり、キャッシュするとプロセス内の最初の取得が
  // 残りすべてを決めてしまう。解決できなければ素の名前にフォールバックせず例外を投げる — その
  // フォールバックこそが穴だからだ — が、実際にはほぼ到達しない。tmux を解決できなければ、可用性
  // プローブがどの制御呼び出しよりも前に実行を拒否するからだ。
  const bin = resolveOnPath('tmux');
  if (bin === undefined) {
    throw new Error(
      'tmux is not reachable at any absolute PATH element — refusing to ' +
        'resolve it through the current directory',
    );
  }
  return execFileSync(bin, argv, {
    // The reap pins each kill to a candidate socket base (see there): tmux
    // resolves the base from the CLIENT's environment, and the server lives
    // where the first USABLE base was at start time — not necessarily where
    // this process's env points now.
    // 日本語: 回収処理は各 kill を候補のソケットベースに固定する（そちらを参照）: tmux はベースを
    // 「クライアントの」環境から解決し、サーバーは起動時点で最初に「使えた」ベースに存在する — 今この
    // プロセスの環境が指している場所とは限らない。
    ...(env !== undefined ? { env } : {}),
    encoding: 'utf8',
    // A pane of text is small; a runaway TUI writing a scrollback is not our
    // problem — capture-pane returns the visible pane only.
    // 日本語: ペインのテキストは小さい。スクロールバックを書きまくる暴走 TUI はこちらの問題ではない —
    // capture-pane は見えているペインだけを返す。
    maxBuffer: 8 * 1024 * 1024,
    // Every tmux command here is a quick control call; a server wedged hard
    // enough to sit on one this long should turn into a refusal, not hang
    // the whole review agent behind it.
    // 日本語: ここでの tmux コマンドはすべて短い制御呼び出し。1 つにこれほど長く居座るほど固まった
    // サーバーは、背後のレビューエージェント全体をハングさせるのではなく、拒否に変えるべきである。
    timeout: tmuxControl.timeoutMs,
    killSignal: 'SIGKILL',
    // EXPLICIT, like every sibling spawn here: with no stdio option Node's
    // execFileSync sets `inheritStderr = !options.stdio` and tees the
    // child's captured stderr into process.stderr with a raw, UNGUARDED
    // write — outside the broken-pipe guard that keeps the exit
    // disposition honest, and interleaved with the contract output a
    // machine reads. Errors reach the caller through the thrown error's
    // own stderr, which is where this command already reads them.
    //
    // 日本語
    // ここの兄弟の spawn すべてと同様に「明示」する: stdio オプションが無いと、Node の execFileSync は
    // `inheritStderr = !options.stdio` を設定し、子の取得済み標準エラーを生の「ガードなし」の書き込みで
    // process.stderr に流し込む — 終了状態を正直に保つ broken-pipe ガードの外で、しかも機械が読む契約
    // 出力と混ざって。エラーは投げられた例外自身の stderr を通じて呼び出し側に届き、このコマンドは
    // すでにそこから読んでいる。
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as string;
}

/** Async on purpose: the waits dominate the capture's wall time, and an
 * idle event loop is what lets the SIGINT/SIGTERM reap below actually run —
 * a fully synchronous capture would queue the signal until after the work
 * it was meant to interrupt.
 *
 * 日本語
 * 意図的に非同期にしている: 取得の実時間の大半は待ち時間であり、アイドル状態のイベントループこそが、
 * 下の SIGINT/SIGTERM による回収を実際に動かせる — 完全に同期的な取得だと、シグナルは中断するはずの
 * 処理が終わるまでキューに積まれたままになる。
 * 【補足】`new Promise((r) => setTimeout(r, ms))` は Java の Thread.sleep に相当する待機を、
 * スレッドをブロックせずに `await sleep(ms)` で書けるようにする定番の形。
 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** One marker match's time budget: a backtracking-prone --until/--ready
 * pattern can spin a single test() call past any deadline (the deadline is
 * only checked BETWEEN calls). vm interrupts the match; an overrun is
 * reported as such — it is "the match was cut off", NOT "no match".
 * Exported so the declaration test can pin the VALUE — the wall-clock test
 * alone tolerates anything up to ~7s, silently inflating every poll
 * iteration past the shared deadline.
 *
 * 日本語
 * マーカー照合 1 回あたりの時間予算: バックトラックしやすい --until/--ready のパターンは、1 回の test()
 * 呼び出しだけでどんな期限も超えて回り続けうる（期限は呼び出しの「間」でしか確認されない）。vm が照合を
 * 中断し、超過はそのまま報告する — 「一致しなかった」ではなく「照合が打ち切られた」として。宣言のテストが
 * 「値」を固定できるよう export している — 実時間のテストだけでは約 7 秒まで何でも許容してしまい、
 * 各ポーリングの反復を共有の期限を超えて黙って膨らませてしまう。
 * 【補足】ReDoS（正規表現によるサービス拒否）対策。JS の正規表現は同期実行で途中で止められないため、
 * node:vm の timeout で実行時間を強制的に打ち切る。
 */
export const MATCH_BUDGET_MS = 500;

// ONE context for every match of the run: the interrupt property lives in
// the timeout option, which runInContext keeps — runInNewContext built a
// fresh V8 context per poll (~14k of them across a 1h capture).
// createContext wires the sandbox object in place, so writing re/text before
// each match feeds the context without re-creating it.
//
// 日本語
// 実行中のすべての照合で「1 つの」コンテキストを使う: 中断の性質は timeout オプションにあり、
// runInContext もそれを保つ — runInNewContext はポーリングのたびに新しい V8 コンテキストを作っていた
// （1 時間の取得で約 1 万 4 千個）。createContext はサンドボックスオブジェクトをその場で結び付けるので、
// 照合の前に re/text を書き込めば、コンテキストを作り直さずに値を渡せる。
// 【補足】`/(?!)/` は「決して一致しない」正規表現（初期値のプレースホルダー）。
const matchSandbox: { re: RegExp; text: string } = { re: /(?!)/, text: '' };

const matchContext: Context = createContext(matchSandbox);

// 【補足】正規表現 re を text に対して時間予算付きで評価する。戻り値は文字列リテラルのユニオン型で、
// 'match'（一致）/ 'miss'（不一致）/ 'overrun'（予算超過で中断。vm が例外を投げる）の 3 値。
function testWithBudget(
  re: RegExp,
  text: string,
): 'match' | 'miss' | 'overrun' {
  matchSandbox.re = re;
  matchSandbox.text = text;
  try {
    return runInContext('re.test(text)', matchContext, {
      timeout: MATCH_BUDGET_MS,
    })
      ? 'match'
      : 'miss';
  } catch {
    return 'overrun';
  }
}

// 【補足】EPIPE ガードを二重登録しないためのプロセス全体のフラグ（モジュールスコープの変数）。
let brokenPipeGuarded = false;
/** Set once this run's artifacts are on disk AND described by a manifest.
 * From that moment a stdio failure cannot change what happened: the
 * evidence exists, so an exit 1 with a stack trace would report a
 * successful capture as a failed command.
 *
 * 日本語
 * 今回の実行の成果物がディスク上にあり、かつマニフェストで記述された時点で設定される。そこから先は、
 * 標準入出力の失敗は起きたことを変えられない: 証拠は存在するので、スタックトレース付きの終了コード 1 は、
 * 成功した取得を失敗したコマンドとして報告することになる。
 */
let artifactsComplete = false;

/** The host conditions that must not be reported as a bad `--out`. This
 * block wraps the mkdir, the write probe and the clear-phase removals, and
 * its refusal reason is machine-read: attributing a full disk or an
 * exhausted fd table to the caller's argument sends an agent to fix
 * something that is fine. Exported so each arm is pinned directly — every
 * one of them but EMFILE needs a fault injector to reach through the real
 * syscalls, which left those six asserted nowhere.
 *
 * 日本語
 * 「`--out` が悪い」と報告してはならないホストの状態。このブロックは mkdir、書き込みプローブ、
 * クリア段階の削除を包んでおり、その拒否理由は機械が読む: ディスク満杯や fd テーブル枯渇を呼び出し側の
 * 引数のせいにすると、エージェントに問題のないものを直しに行かせてしまう。各分岐を直接固定できるよう
 * export している — EMFILE 以外はどれも、本物のシステムコール越しに到達するには障害注入が必要で、
 * その 6 つはどこでも検証されていなかった。
 * 【補足】errno コードを人間向けの説明に変換し、該当しなければ null（＝呼び出し側の誤りとして扱う）。
 */
export function hostStateFor(code: string | undefined): string | null {
  switch (code) {
    case 'EMFILE':
      return 'this process is out of file descriptors';
    case 'ENFILE':
      return 'the system file table is full';
    case 'ENOSPC':
      return 'the filesystem is full';
    case 'EDQUOT':
      return "this user's disk quota is exhausted";
    case 'EROFS':
      return 'the filesystem is read-only';
    case 'EIO':
      return 'the underlying storage is reporting I/O errors';
    case 'ESTALE':
      return 'the network filesystem handle is stale';
    default:
      return null;
  }
}

/** Thrown when an artifact path was claimed by something else DURING the
 * capture window. Distinct from a write failure because the cleanup must
 * behave differently: the occupant is not ours to remove.
 *
 * 日本語
 * 取得の窓の「間に」成果物のパスが別の何かに奪われたときに投げる。書き込み失敗とは区別する。後片付けの
 * 振る舞いが異なる必要があるからだ: その占有物は自分が消してよいものではない。
 */
class ArtifactCollision extends Error {}

/** Thrown when the pane never signalled ready. Distinct from a tmux
 * failure: the start succeeded and every tmux call returned — what did not
 * happen is the holder writing its sentinel, and the refusal reason is
 * machine-read, so it must not name a component that did its job.
 *
 * 日本語
 * ペインが準備完了の合図を一度も出さなかったときに投げる。tmux の失敗とは区別する: 起動は成功し、
 * tmux の呼び出しはすべて戻ってきた — 起きなかったのはホルダーによる番兵ファイルの書き込みであり、
 * 拒否理由は機械が読むので、自分の仕事をしたコンポーネントの名前を出してはならない。
 */
class PaneInitFailed extends Error {}

/** The contract writes (refusal/success JSON, stderr summary, the reap
 * WARNING) must never flip the exit disposition: a gone reader raises an
 * ASYNC EPIPE 'error' event that crashes the process at exit 1 with a stack
 * trace where the machine-read contract promised exit 3 (or 0). Swallow
 * EPIPE only; anything else stays loud.
 *
 * 日本語
 * 契約上の書き込み（拒否/成功の JSON、標準エラーの要約、回収の WARNING）が終了状態を決して反転させない
 * ようにする: 読み手がいなくなると「非同期の」EPIPE 'error' イベントが発生し、機械が読む契約では
 * exit 3（または 0）を約束していたのに、スタックトレース付きの exit 1 でプロセスがクラッシュする。
 * 握りつぶすのは EPIPE だけ。それ以外は目立つまま（再送出）にする。
 * 【補足】Node.js のストリームは書き込み失敗を 'error' イベントで通知し、リスナーが無いと未処理例外として
 * プロセスを落とす。ここでリスナーを登録して制御している。
 */
function guardBrokenPipes(): void {
  if (brokenPipeGuarded) return;
  brokenPipeGuarded = true;
  const swallow = (err: NodeJS.ErrnoException): void => {
    // EPIPE always: a reader that left (`qwen … | head`) is not this
    // command's failure. Anything else only once the evidence is complete —
    // measured with an ENOSPC shim and stdout redirected to a file, the
    // async 'error' event arrived AFTER a fully successful capture and
    // rethrowing it exited 1 with the .ans and manifest both on disk. Before
    // that point a stdio fault still propagates: it can mean the refusal
    // itself never reached anyone.
    // 日本語: EPIPE は常に握りつぶす: 去っていった読み手（`qwen … | head`）はこのコマンドの失敗ではない。
    // それ以外は証拠が完成した後に限る — ENOSPC のシムで標準出力をファイルにリダイレクトして計測した
    // ところ、非同期の 'error' イベントは完全に成功した取得の「後」に届き、それを再送出すると .ans と
    // マニフェストが両方ディスク上にあるのに exit 1 になっていた。その時点より前なら、標準入出力の障害は
    // 引き続き伝播させる: 拒否そのものが誰にも届かなかったことを意味しうるからだ。
    if (err.code !== 'EPIPE' && !artifactsComplete) throw err;
  };
  process.stdout.on('error', swallow);
  process.stderr.on('error', swallow);
}

// 【補足】capture-tui の本体（handler から呼ばれ、テストからも直接呼ばれるため export）。
// async 関数なので Promise<void> を返し、内部で await sleep() により待機中もイベントループを空ける。
// 主な段階: 引数・--out の検証 → 古い成果物のクリア → 各種ゲート（ジオメトリ、cwd、プローブ）→
// tmux 専用サーバー起動 → 待機・キー送信・取得 → .ans/.png/マニフェスト書き込み → 回収（reap）。
// 失敗はすべて refuse()（exit 3 + 理由 + JSON）に集約する。
export async function runCaptureTui(args: CaptureTuiArgs): Promise<void> {
  // Per RUN, not per process: the guard is installed once, but a second
  // capture in the same process must not inherit the first one's completion
  // — nor its DISPOSITION. `runCaptureTui` is exported and the tests drive
  // it repeatedly, so a refusal left exitCode 3 standing and the next
  // SUCCESSFUL run reported failure with its artifacts on disk
  // (probe-observed: refuse → 3, then a clean capture → still 3).
  //
  // 日本語
  // プロセス単位ではなく「実行」単位でリセットする: ガードは 1 回だけ登録するが、同じプロセスでの
  // 2 回目の取得が、1 回目の完了状態 — および終了状態 — を引き継いではならない。`runCaptureTui` は
  // export されておりテストが繰り返し呼ぶので、拒否が exitCode 3 を残したままにすると、次の「成功した」
  // 実行が成果物をディスクに置いたまま失敗を報告していた（観測: 拒否 → 3、その後クリーンな取得 → 3 のまま）。
  artifactsComplete = false;
  process.exitCode = undefined;
  guardBrokenPipes();
  // 【補足】拒否処理の共通関数（クロージャ）。exit 3 を設定し、標準エラーに人間向けの理由、
  // 標準出力に機械可読な JSON（captured:false, evidence:'none', reason）を書く。
  const refuse = (reason: string): void => {
    // Exit code FIRST: it is the disposition a harness reads, and the
    // writes below can throw synchronously on a closed fd.
    // 日本語: 終了コードを「先に」設定する: ハーネスが読む終了状態はこれであり、下の書き込みは閉じた fd で
    // 同期的に例外を投げうる。
    process.exitCode = 3;
    // TWO try blocks, not one: a synchronous throw from the stderr write —
    // a file-backed stderr under ENOSPC throws sync in Node — used to skip
    // the stdout JSON entirely, so a HEALTHY stdout got nothing (measured:
    // exit 3 with empty stdout). The consumer is an agent that must tell an
    // environment refusal from a caller mistake without scraping stderr, so
    // the machine-readable half must not depend on the human-readable one.
    //
    // 日本語
    // try ブロックは 1 つではなく「2 つ」: 標準エラーへの書き込みが同期的に例外を投げると — ENOSPC 下の
    // ファイルを背後に持つ標準エラーは Node では同期的に投げる — 以前は標準出力の JSON が丸ごと飛ばされ、
    // 「健全な」標準出力に何も届かなかった（計測: exit 3 で標準出力が空）。利用者は、標準エラーを
    // 解析せずに環境による拒否と呼び出し側の誤りを見分けなければならないエージェントなので、機械可読な
    // 半分が人間向けの半分に依存してはならない。
    try {
      writeStderrLine(`capture-tui: refused — ${reason}`);
    } catch {
      // A gone reader cannot un-refuse: the exit code already carries it.
      // 日本語: 読み手がいなくなっても拒否は取り消せない: 終了コードがすでにそれを伝えている。
    }
    try {
      // `evidence: 'none'` names the ladder's bottom rung.
      // 日本語: `evidence: 'none'` は証拠の段（ladder）の最下段を表す。
      writeStdoutLine(
        JSON.stringify({ captured: false, evidence: 'none', reason }),
      );
    } catch {
      // Same.
      // 日本語: 同上。
    }
  };

  // --out's shape FIRST, then the stale-artifact clear, then every other
  // gate: any refusal that fires with a valid --out and stale artifacts
  // still in place hands a consumer the PREVIOUS run's manifest next to
  // this run's refusal JSON (measured: a duplicated --command flag against
  // a reused --out left all three prior artifacts, manifest still claiming
  // "evidence":"png"). Only an --out we cannot even name is allowed to
  // refuse without clearing — there is nowhere to clear.
  //
  // 日本語
  // --out の形を「最初に」、次に古い成果物のクリア、それから他のすべてのゲート: 有効な --out と古い
  // 成果物が残ったまま発火する拒否は、利用者に「前回」の実行のマニフェストを今回の拒否 JSON の隣で
  // 渡してしまう（計測: 再利用した --out に対して --command フラグを重複させると、以前の成果物 3 つが
  // すべて残り、マニフェストはまだ "evidence":"png" と主張していた）。クリアせずに拒否してよいのは、
  // 名前すら付けられない --out だけ — クリアする場所が無いからだ。
  // 【補足】`typeof args.out !== 'string'` は、yargs でオプションを複数回指定すると配列になるケースを弾く。
  if (typeof args.out !== 'string') {
    refuse('--out must be given exactly once, as a string.');
    return;
  }
  if (args.out.trim() === '') {
    // resolve('') is the cwd: artifacts would land as <cwd>.ans/.png/.json
    // NEXT TO the working directory, silently clobbering whatever holds
    // those names (the brief's template with an empty variable hits this).
    // 日本語: resolve('') はカレントディレクトリになる: 成果物は作業ディレクトリの「隣」に
    // <cwd>.ans/.png/.json として置かれ、その名前を持つものを黙って上書きしてしまう（変数が空の
    // ブリーフのテンプレートがこれに当たる）。
    refuse('--out must not be empty.');
    return;
  }
  const outBase = resolve(args.out);
  const ansPath = `${outBase}.ans`;
  const pngPath = `${outBase}.png`;
  const manifestPath = `${outBase}.json`;
  // NOT beside --out: the sentinel is this tool's plumbing, and putting it
  // in the user's chosen namespace meant unlinking a path we cannot verify
  // is ours — a `report.holder-ready` holding user data was removed before
  // a refusal that run was already headed for (probe-reproduced). A
  // per-run name under the system temp dir cannot collide with anything of
  // the user's, and cannot be stale either: the pid+nonce is this run's
  // alone, which is what the unconditional clear used to be for.
  // resolve(), because os.tmpdir() hands back a RELATIVE TMPDIR verbatim
  // (measured on Node 22): unresolved, this path resolves against the
  // LAUNCHER's cwd for our probe and our polling, but against the PANE's
  // cwd (--cwd) inside the holder script — so the holder wrote its sentinel
  // somewhere we never looked, and the precise early refusal this probe
  // exists for silently became a dead ready-gate wait.
  //
  // 日本語
  // --out の隣には「置かない」: 番兵ファイルはこのツールの配管であり、ユーザーが選んだ名前空間に置くと、
  // 自分のものと検証できないパスを削除することになっていた — ユーザーデータを持つ `report.holder-ready`
  // が、その実行がどのみち向かっていた拒否の前に削除された（プローブで再現）。システムの一時
  // ディレクトリ配下の実行ごとの名前なら、ユーザーの何とも衝突せず、古くなることもない: pid+ノンスは
  // この実行だけのもので、無条件のクリアが以前担っていたのはまさにそれだった。
  // resolve() を通すのは、os.tmpdir() が「相対パス」の TMPDIR をそのまま返すからだ（Node 22 で計測）:
  // 解決しないと、このパスはこちらのプローブとポーリングでは「起動側の」カレントディレクトリで、
  // ホルダースクリプト内では「ペインの」カレントディレクトリ（--cwd）で解決される — ホルダーは
  // こちらが見ない場所に番兵を書き、このプローブが目的とする早期の正確な拒否が、黙って「ready ゲートの
  // 無駄な待ち」に変わっていた。
  const holderReadyPath = join(
    resolve(tmpdir()),
    `qwen-capture-ready-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  // What sat at each artifact path after the clear phase, by identity.
  // `changed` answers the one question the evidence rung and every cleanup
  // both ask: did THIS run put it there?
  // 日本語: クリア段階の後に各成果物パスにあったものを、識別情報で記録する。`changed` は、証拠の段の
  // 判定とすべての後片付けが共通して問う唯一の質問「それを置いたのは「今回の」実行か？」に答える。
  // 【補足】関数内で interface を宣言できるのは TypeScript の特徴（型は実行時には消える）。
  interface Stamp {
    existed: boolean;
    size: number;
    mtimeMs: number;
    ino: number;
  }
  // lstat, never stat: a SYMLINK is an occupant in its own right. Following
  // it made a dangling link read as "nothing here" — the collision gate
  // never fired and the .ans and manifest writes then followed the link
  // OUT of the --out base (probe-verified end to end: a run reported
  // success with the manifest naming <out>.json while the bytes landed at
  // the link's target). A live-target link was refused correctly; only the
  // dangling shape slipped through.
  // 日本語: stat ではなく必ず lstat: シンボリックリンクはそれ自体が占有物である。リンクを辿っていた頃は、
  // ぶら下がったリンクが「何も無い」と読まれ — 衝突ゲートは発火せず、.ans とマニフェストの書き込みは
  // リンクを辿って --out のベースの「外」に出ていた（プローブで端から端まで検証: 実行は成功を報告し、
  // マニフェストは <out>.json を指していたのに、バイト列はリンク先に置かれた）。リンク先が存在する
  // リンクは正しく拒否されており、すり抜けたのはぶら下がった形だけだった。
  const stampOf = (path: string): Stamp => {
    try {
      const st = lstatSync(path);
      return { existed: true, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
    } catch {
      return { existed: false, size: 0, mtimeMs: 0, ino: 0 };
    }
  };
  // 【補足】スタンプ取得後にパスの中身が別物に変わったかを判定する。スタンプ時に無かったなら
  // 「今何かあるか」、あったなら inode・サイズ・mtime のいずれかが違うか。
  // 注: UNSTAMPED は下の方で const 宣言されているが、changed() が呼ばれるのは宣言後なので問題ない
  // （const の TDZ（一時的デッドゾーン）は「実行時に参照した時点」で判定される）。
  const changed = (path: string, stamp: Stamp): boolean => {
    // Never taken: nothing here is ours to credit or remove.
    // 日本語: スタンプが一度も取られていない: ここにあるものはどれも、手柄にしたり削除したりしてよいものではない。
    if (stamp.size === UNSTAMPED && stamp.ino === UNSTAMPED) return false;
    if (!stamp.existed) return occupied(path);
    try {
      const st = lstatSync(path);
      return (
        st.ino !== stamp.ino ||
        st.size !== stamp.size ||
        st.mtimeMs !== stamp.mtimeMs
      );
    } catch {
      // Gone, or unstattable: nothing of ours to credit or remove.
      // 日本語: 消えた、または stat できない: 手柄にしたり削除したりできる自分のものは無い。
      return false;
    }
  };
  // The collision gate before the capture window is not enough on its own:
  // the captured command runs for up to --timeout-ms (70 minutes at the
  // cap) and can claim these paths while it runs. Two shapes, both
  // probe-reproduced: a command doing `printf … > cap.json` had its file
  // silently replaced and the run reported success; and a SYMLINK planted
  // at <out>.ans redirected this run's bytes clean out of the --out base —
  // the escape the lstat-based gate closes at check time, re-opened through
  // the window. So occupancy is decided AGAIN at write time, and the open
  // itself refuses to follow a link (O_NOFOLLOW closes the residual race
  // between that check and the write).
  //
  // 日本語
  // 取得の窓の前の衝突ゲートだけでは足りない: 取得対象のコマンドは最大 --timeout-ms（上限で 70 分）
  // 実行され、その間にこれらのパスを奪いうる。2 つの形をどちらもプローブで再現した: `printf … > cap.json`
  // するコマンドは自分のファイルを黙って置き換えられ、実行は成功を報告した。そして <out>.ans に仕込まれた
  // シンボリックリンクは、今回の実行のバイト列を --out のベースの外へまるごとリダイレクトした — lstat
  // ベースのゲートが検査時に塞いだ抜け道が、窓を通じて再び開いたのである。そこで占有状態を書き込み時に
  // 「もう一度」判定し、open 自体もリンクを辿らない（O_NOFOLLOW がその検査と書き込みの間に残る競合を塞ぐ）。
  const writeArtifact = (path: string, stamp: Stamp, data: string): void => {
    if (changed(path, stamp)) {
      throw new ArtifactCollision(
        `${path} was claimed during the capture window by something this ` +
          `capture did not write — refusing to replace it`,
      );
    }
    let fd: number;
    try {
      fd = openSync(path, ARTIFACT_OPEN_FLAGS, 0o666);
    } catch (e) {
      // EEXIST never fires without O_EXCL (the atomic create-or-fail form
      // is the hardening PR's business): the raced shape this guard was
      // written for — a symlink planted between changed() and the open —
      // fails the O_NOFOLLOW open with ELOOP, and rethrowing that as a
      // generic write failure let the write-failure catch delete the very
      // occupant the collision path one syscall earlier explicitly spared
      // (probe-verified: same occupant, one microsecond apart, one outcome
      // deleted it). Both errnos are the collision.
      //
      // 日本語
      // O_EXCL 無しでは EEXIST は決して発生しない（原子的な「作成するか失敗する」形は堅牢化 PR の担当）:
      // このガードが想定した競合の形 — changed() と open の間に仕込まれたシンボリックリンク — は、
      // O_NOFOLLOW 付きの open を ELOOP で失敗させる。それを一般的な書き込み失敗として再送出すると、
      // 書き込み失敗の catch が、1 システムコール前の衝突経路が明示的に残した占有物そのものを削除して
      // いた（プローブで検証: 同じ占有物で 1 マイクロ秒違いなのに、片方の結果は削除だった）。どちらの
      // errno も衝突として扱う。
      const code = (e as NodeJS.ErrnoException).code;
      // ENXIO joins them: a FIFO that failed the non-blocking open is a
      // claimant this run did not write, which is exactly what the other
      // two mean.
      // 日本語: ENXIO も加える: 非ブロッキング open に失敗した FIFO は、今回の実行が書いていない占有者で
      // あり、他の 2 つが意味するのとまったく同じである。
      if (code === 'EEXIST' || code === 'ELOOP' || code === 'ENXIO') {
        throw new ArtifactCollision(
          `${path} was claimed during the capture window by something this ` +
            `capture did not write — refusing to replace it`,
        );
      }
      throw e;
    }
    try {
      writeFileSync(fd, data, 'utf8');
    } finally {
      closeSync(fd);
    }
  };
  // Fail-safe by CONSTRUCTION, not by comment: `changed()` compares
  // identity when `existed` is true, and an impossible ino made every real
  // file look changed — the exact opposite of the promise, and it would
  // have authorized deletes and credited an evidence rung. A sentinel that
  // is byte-equal to nothing must instead answer "unchanged" for anything,
  // which is what a NaN-free impossible SIZE plus a matching guard does:
  // `changed()` returns false whenever the stamp is this sentinel.
  //
  // 日本語
  // コメントによってではなく「構造的に」安全側にする: `changed()` は `existed` が true のとき識別情報を
  // 比較するので、あり得ない ino にすると、実在するすべてのファイルが変更されたように見えていた —
  // 約束とは正反対で、削除を許可し証拠の段を手柄にしてしまうところだった。何ともバイト単位で一致しない
  // 番兵は、代わりにどんなものにも「変更なし」と答えなければならない。それを実現するのが、NaN を使わない
  // あり得ないサイズと、それに対応するガードである: スタンプがこの番兵なら `changed()` は常に false を返す。
  const UNSTAMPED = -1;
  const untouched: Stamp = {
    existed: true,
    size: UNSTAMPED,
    mtimeMs: UNSTAMPED,
    ino: UNSTAMPED,
  };
  // Occupancy is a LINK-level question everywhere it is asked: existsSync
  // follows symlinks, so a dangling one answered false at every gate below.
  // 日本語: 占有の問いは、どこで問われても「リンクの」レベルの問いである: existsSync はシンボリック
  // リンクを辿るので、ぶら下がったリンクには下のどのゲートでも false と答えていた。
  const occupied = (path: string): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  // What this run's own `.ans` write left on disk, by identity — the render
  // stage pins its staged input against it.
  // 日本語: 今回の実行自身の `.ans` 書き込みがディスクに残したものを識別情報で記録する — 描画段階は、
  // ステージした入力をこれと突き合わせて固定する。
  let ansWritten: Stamp = untouched;
  let ansStamp: Stamp = untouched;
  let pngStamp: Stamp = untouched;
  let manifestStamp: Stamp = untouched;
  try {
    // Clears FIRST — before even mkdir and before the directory-shaped
    // --out refusal below: under fd exhaustion (EMFILE, measured on macOS)
    // mkdirSync itself can throw, and EVERY nameable refusal must leave no
    // stale capture evidence ("only an --out we cannot even name refuses
    // without clearing"). But clear ONLY what looks like a previous
    // capture: the artifact names are not reserved, and a colliding --out
    // must not force-delete an unrelated file on a run that later refuses
    // (measured: --out package deleted package.json at the --cols 0
    // refusal — the brief's template puts --out inside the plan dir). A
    // manifest that parses with an evidence rung is the capture's own
    // signature; .ans/.png/.json clear alongside it. The sentinel clears
    // unconditionally: this tool alone writes it, and a stale one from a
    // SIGKILL'd run would pass the ready gate before the new holder
    // installs its trap.
    //
    // 日本語
    // クリアを「最初に」— mkdir よりも、下のディレクトリ形の --out の拒否よりも前に: fd 枯渇（EMFILE、
    // macOS で計測）の下では mkdirSync 自体が例外を投げうるし、名前を付けられる拒否はすべて古い取得の
    // 証拠を残してはならない（「名前すら付けられない --out だけがクリアせずに拒否する」）。ただし
    // クリアするのは以前の取得に見えるものだけ: 成果物の名前は予約されておらず、衝突する --out が、
    // 後で拒否する実行で無関係なファイルを強制削除してはならない（計測: --out package が --cols 0 の拒否で
    // package.json を削除した — ブリーフのテンプレートは --out をプランディレクトリ内に置く）。証拠の段付きで
    // パースできるマニフェストが取得自身の署名であり、.ans/.png/.json はそれと一緒にクリアする。番兵は
    // 無条件にクリアする: 書くのはこのツールだけであり、SIGKILL された実行の古い番兵は、新しいホルダーが
    // trap を設定する前に ready ゲートを通過させてしまうからだ。
    // 【補足】番兵の無条件クリアは、このブロックの後半の `rmSync(holderReadyPath, ...)` で行われる。
    // ただし番兵は現在、実行ごとの一時ディレクトリ名に移っているため、ここで述べられた「SIGKILL された
    // 実行の古い番兵」という理由はもう成り立たない（後半のコメント「Belt only, and no longer
    // load-bearing」が説明している）。
    const clearArtifact = (path: string): void => {
      // Plain unlink only — no descriptor needed, so it survives EMFILE —
      // and a throw is SWALLOWED rather than escalated to a recursive rm.
      // A capture writes files; a DIRECTORY at an artifact path was made by
      // someone else, and the recursive fallback destroyed it and its
      // contents on every re-run against the documented same-`--out` usage
      // (a stale shaped manifest is the normal state from the second run
      // on — no fd exhaustion needed). Skipping it keeps the clear going
      // for the other paths; a directory still standing where this run must
      // write turns into the write-failure refusal downstream, which is the
      // fail-closed outcome.
      //
      // 日本語
      // 素の unlink だけ — ディスクリプタが不要なので EMFILE でも生き残る — で、例外は再帰的な rm に
      // 格上げせず「握りつぶす」。取得が書くのはファイルであり、成果物のパスにあるディレクトリは誰か他の
      // 人が作ったものだ。再帰的なフォールバックは、文書化された「同じ `--out` での再実行」のたびに
      // ディレクトリとその中身を破壊していた（2 回目以降は、形の整った古いマニフェストがあるのが通常の
      // 状態 — fd 枯渇は不要）。スキップすれば他のパスのクリアは続けられ、今回の実行が書くべき場所に
      // 残ったディレクトリは、下流で書き込み失敗の拒否になる。それが fail closed の結果である。
      try {
        rmSync(path, { force: true });
      } catch {
        // Not ours to delete (EISDIR), or unlinkable for a reason the
        // write probe below will name.
        // 日本語: 自分が消してよいものではない（EISDIR）か、下の書き込みプローブが名指しする理由で削除できない。
      }
    };
    let shaped = false;
    let manifestHadPng = false;
    let manifestFd: number | undefined;
    try {
      // A FIFO here would block readFileSync FOREVER — a hang, not a throw,
      // so no refusal is printed, no reap handler is installed yet, and NO
      // timeout inside the process can interrupt it: the read is
      // synchronous on the main thread (measured — a vitest run wedged past
      // its own 10s test timeout until the runner killed it). Only a
      // regular file can be a capture manifest anyway; anything else is
      // unverifiable, which the catch below already treats as "not ours".
      // ONE descriptor for both the checks and the read: lstat verified a
      // path, readFileSync then re-resolved it, and a racer swapping
      // <out>.json between the two re-opened both failure classes these
      // checks close — a FIFO that blocks the synchronous read forever, and
      // an arbitrarily large file that dies on the heap limit. O_NOFOLLOW
      // keeps the lstat semantics (a symlink is not a manifest of ours),
      // and fstat asks about the file this fd is already holding open.
      //
      // 日本語
      // ここに FIFO があると readFileSync は「永遠に」ブロックする — 例外ではなくハングなので、拒否は
      // 出力されず、回収ハンドラもまだ登録されておらず、プロセス内のどのタイムアウトもそれを中断できない:
      // 読み取りはメインスレッドで同期的に行われる（計測: vitest の実行が自身の 10 秒のテストタイムアウトを
      // 超えて固まり、ランナーに kill されるまで続いた）。いずれにせよ取得マニフェストになり得るのは通常
      // ファイルだけで、それ以外は検証できず、下の catch はすでに「自分のものではない」と扱う。
      // 検査と読み取りの両方に「1 つの」ディスクリプタを使う: lstat はパスを検証し、readFileSync はそれを
      // 再解決していたので、その間に <out>.json を差し替える競合者は、これらの検査が塞ぐ 2 種類の失敗を
      // 両方とも再び開いていた — 同期読み取りを永遠にブロックする FIFO と、ヒープ上限で死ぬ任意に大きな
      // ファイル。O_NOFOLLOW は lstat の意味論を保ち（シンボリックリンクは自分のマニフェストではない）、
      // fstat はこの fd がすでに開いているファイルについて問う。
      manifestFd = openSync(
        manifestPath,
        fsConstants.O_RDONLY |
          (fsConstants.O_NOFOLLOW ?? 0) |
          // Never BLOCK on the open either: a FIFO opened read-only waits
          // for a writer, which is the same hang one step earlier.
          // 日本語: open でも決してブロックしない: 読み取り専用で開いた FIFO は書き手を待つ。それは
          // 1 段階手前で起きる同じハングである。
          (fsConstants.O_NONBLOCK ?? 0),
      );
      const st = fstatSync(manifestFd);
      if (!st.isFile()) throw new Error('not a file');
      // A capture manifest is a few hundred bytes. Reading an arbitrarily
      // large regular file here killed the process before any refusal could
      // print — measured, a 479MB dense JSON at <out>.json hit
      // `FATAL ERROR: Reached heap limit` — and lstat already has the size,
      // so the cap costs nothing. Too big to be ours: treat as unverified.
      // 日本語: 取得マニフェストは数百バイト。ここで任意に大きな通常ファイルを読むと、拒否を出力する前に
      // プロセスが死んでいた — 計測: <out>.json に置いた 479MB の密な JSON で
      // `FATAL ERROR: Reached heap limit` — そして lstat がすでにサイズを持っているので、上限の検査は
      // タダである。自分のものにしては大きすぎる: 未検証として扱う。
      if (st.size > MAX_MANIFEST_BYTES) throw new Error('too large');
      // Read a BOUNDED number of bytes, not "to EOF": fstat measured the
      // file once, and readFileSync then reads to the LIVE end of the
      // pinned inode — an appender writing through its own descriptor
      // defeats the cap and reproduces the heap-limit death the cap was
      // measured against. The cap+1 read also makes "it grew past the cap
      // between the fstat and here" observable rather than silent.
      // 日本語: 「EOF まで」ではなく「上限のある」バイト数だけ読む: fstat はファイルを 1 回測っただけで、
      // readFileSync は固定された inode の「現在の」末尾まで読む — 自分のディスクリプタ経由で追記する
      // 書き手は上限を無効化し、上限が防ぐために計測されたヒープ上限での死を再現する。上限+1 バイトを
      // 読むことで、「fstat とここの間に上限を超えて伸びた」ことも黙らず観測できるようになる。
      // 【補足】Buffer.allocUnsafe は初期化しない高速なバッファ確保。readSync が書いた read バイト分だけ使う。
      const buf = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
      const read = readSync(manifestFd, buf, 0, buf.length, 0);
      if (read > MAX_MANIFEST_BYTES) throw new Error('too large');
      const m = JSON.parse(buf.subarray(0, read).toString('utf8')) as {
        evidence?: unknown;
        pngPath?: unknown;
        ansPath?: unknown;
        settledBy?: unknown;
      };
      // Ownership is the manifest naming THESE artifacts, not a field value
      // that happens to read like ours. An evidence rung alone is a weak
      // signature: a user's own `report.json` carrying `evidence: "png"`
      // authorized deleting `report.ans` and `report.png` beside it
      // (probe-reproduced — all three gone before the refusal that run was
      // headed for). Every manifest this tool writes records the absolute
      // `ansPath` it wrote and how the capture settled; requiring both, and
      // requiring the path to be the one we are about to write, is what
      // makes "a previous capture's own artifacts" mean that and nothing
      // else.
      //
      // 日本語
      // 所有の根拠は、マニフェストが「これらの」成果物を名指ししていることであって、たまたま自分のものに
      // 見えるフィールド値ではない。証拠の段だけでは弱い署名である: `evidence: "png"` を持つユーザー自身の
      // `report.json` が、隣の `report.ans` と `report.png` の削除を許可してしまった（プローブで再現 —
      // その実行がどのみち向かっていた拒否の前に 3 つとも消えた）。このツールが書くマニフェストはすべて、
      // 書き込んだ `ansPath` の絶対パスと取得がどう落ち着いたか（settledBy）を記録する。その両方を要求し、
      // さらにパスがこれから書こうとしているものと一致することを要求して初めて、「以前の取得自身の成果物」が
      // それ以外の何物も意味しなくなる。
      shaped =
        m !== null &&
        typeof m === 'object' &&
        (m.evidence === 'png' || m.evidence === 'ans-only') &&
        typeof m.ansPath === 'string' &&
        // The STRING, not what it resolves to: every manifest this tool
        // writes records `resolve(--out) + '.ans'` already, so a RELATIVE
        // ansPath is a shape it never produces. Resolving first accepted
        // one — `{"ansPath":"cap.ans"}` in a foreign JSON, run with the cwd
        // at that directory, passed the signature and deleted all three of
        // the user's files (probe-reproduced). Strict comparison keeps
        // every manifest this tool actually wrote and no other.
        // 日本語: 解決後のパスではなく「文字列」を比較する: このツールが書くマニフェストはすべて
        // `resolve(--out) + '.ans'` を記録済みなので、相対パスの ansPath は決して生成しない形である。
        // 先に解決していた頃はそれを受け入れてしまった — 他所の JSON にある `{"ansPath":"cap.ans"}` が、
        // そのディレクトリを cwd にして実行されると署名を通過し、ユーザーのファイル 3 つをすべて削除した
        // （プローブで再現）。厳密比較なら、このツールが実際に書いたマニフェストだけを受け入れる。
        m.ansPath === ansPath &&
        (m.settledBy === 'until-match' ||
          m.settledBy === 'timeout' ||
          m.settledBy === 'fixed-delay');
      // The png clear needs the manifest to have CLAIMED a png: the
      // evidence rung AND a recorded pngPath naming THIS <out>.png. An
      // ans-only manifest says this tool never wrote one, so whatever sits
      // at <out>.png belongs to someone else — and clearing it on the next
      // run against the same --out (the documented reuse shape) destroyed
      // a foreign file the previous run had deliberately spared.
      // The evidence rung ALONE is one signature rung short: every png-rung
      // manifest this writer produces records that exact path, so a
      // signature-passing manifest whose pngPath names ANOTHER file is
      // internally inconsistent, and it deleted a foreign <out>.png its
      // pngPath never named (probe-reproduced) — the same harm the
      // ans-only half of this guard closes.
      //
      // 日本語
      // png をクリアするには、マニフェストが png を「主張」している必要がある: 証拠の段と、「この」
      // <out>.png を指す記録済みの pngPath の両方。ans-only のマニフェストは、このツールが png を一度も
      // 書かなかったことを示すので、<out>.png にあるものは誰か他人のもの — 同じ --out での次の実行
      // （文書化された再利用の形）でそれをクリアすると、前回の実行が意図的に残した他人のファイルを
      // 破壊していた。証拠の段「だけ」では署名として 1 段足りない: この書き手が生成する png 段の
      // マニフェストはすべてまさにそのパスを記録するので、署名を通過したのに pngPath が「別の」ファイルを
      // 指すマニフェストは内部的に矛盾しており、pngPath が一度も名指ししていない他人の <out>.png を
      // 削除していた（プローブで再現）— このガードの ans-only 側が塞ぐのと同じ害である。
      manifestHadPng = shaped && m.evidence === 'png' && m.pngPath === pngPath;
    } catch {
      // ANY read failure means the capture signature could not be verified —
      // including fd exhaustion (EMFILE/ENFILE), which is transient under
      // the concurrent captures the briefs encourage. Unverified is NOT
      // permission to delete: clearing here deleted unrelated user files at
      // the artifact names on a run that then refused (measured), against
      // this block's own invariant. Stale evidence left beside a refusal is
      // the lesser harm — the refusal names itself, a deleted file does not.
      // 日本語: どんな読み取り失敗も、取得の署名を検証できなかったことを意味する — fd 枯渇
      // （EMFILE/ENFILE）も含む。ブリーフが推奨する並行取得の下ではそれは一時的に起きる。未検証は削除の
      // 許可ではない: ここでクリアしていた頃は、その後拒否した実行で、成果物の名前にある無関係な
      // ユーザーファイルを削除していた（計測済み）— このブロック自身の不変条件に反して。拒否の隣に古い証拠が
      // 残る方が害は小さい — 拒否は自分で名乗るが、削除されたファイルは何も語らない。
      shaped = false;
    } finally {
      if (manifestFd !== undefined) {
        try {
          closeSync(manifestFd);
        } catch {
          // Nothing downstream depends on this close succeeding.
          // 日本語: この close の成否に依存する後続処理は無い。
        }
      }
    }
    if (shaped) {
      clearArtifact(ansPath);
      if (manifestHadPng) clearArtifact(pngPath);
      clearArtifact(manifestPath);
    }
    // Belt only, and no longer load-bearing: the sentinel is minted per run
    // under the system temp dir with 48 random bits, so nothing of a
    // previous run — nor anything of the USER'S — can be sitting at this
    // path. It used to be derived from --out, where all three hazards were
    // live: a stale sentinel from a SIGKILL'd run passed the ready gate
    // before the new holder installed its trap; a user's DIRECTORY at the
    // name threw EISDIR (which `force` does not suppress) and refused the
    // run; and recursive removal destroyed that directory on every run,
    // successful ones included (all measured). Ordering still holds — after
    // the clears, never before — so a removal that throws cannot strand the
    // previous run's evidence:"png" manifest beside a refusal. The throw
    // itself belongs to the dedicated TMPDIR gate below: `force` suppresses
    // ENOENT only, so an existing-but-unusable TMPDIR threw HERE and reached
    // the --out-attributing catch, shadowing the gate's naming refusal
    // (probe-reproduced: a mode-0600 directory answered EACCES and a regular
    // file ENOTDIR, both read as '--out is not writable', which no --out
    // value can fix).
    //
    // 日本語
    // 安全帯にすぎず、もはや必須ではない: 番兵は実行ごとにシステムの一時ディレクトリ配下に 48 ビットの
    // 乱数で作られるので、以前の実行のもの — ユーザーのものも — がこのパスにあることはあり得ない。
    // 以前は --out から導出されており、3 つの危険がすべて現実だった: SIGKILL された実行の古い番兵が、
    // 新しいホルダーが trap を設定する前に ready ゲートを通過した。その名前にあるユーザーの「ディレクトリ」は
    // EISDIR を投げ（`force` はそれを抑制しない）実行を拒否させた。そして再帰的削除が、成功した実行も
    // 含めて毎回そのディレクトリを破壊した（すべて計測済み）。順序は今も守る — クリアの後で、決して前では
    // ない — ので、例外を投げる削除が、前回の実行の evidence:"png" マニフェストを拒否の隣に置き去りに
    // することはない。例外自体は下の専用の TMPDIR ゲートの担当である: `force` が抑制するのは ENOENT
    // だけなので、存在するが使えない TMPDIR はここで例外を投げ、--out のせいにする catch に到達し、
    // ゲートの名指しの拒否を覆い隠していた（プローブで再現: モード 0600 のディレクトリは EACCES、通常
    // ファイルは ENOTDIR を返し、どちらも「--out is not writable」と読まれた。どんな --out の値でも
    // 直せないのに）。
    try {
      rmSync(holderReadyPath, { force: true });
    } catch {
      // Belt only — the TMPDIR gate below owns the refusal wording.
      // 日本語: 安全帯にすぎない — 拒否の文言は下の TMPDIR ゲートが担当する。
    }
    // Anything still sitting at an artifact path is something this run did
    // not write and did not clear (an unverifiable manifest, an unrelated
    // file the signature check spared). Stamp all three BY IDENTITY: the
    // write probe proves only that a path was writable BEFORE the capture
    // window, and a write can still fail at open() — under the fd
    // exhaustion this file names three times as measured — having
    // truncated nothing, leaving the previous file whole. Deleting then
    // destroys a file this run never touched; crediting one as this run's
    // rendering evidence is worse still.
    // 日本語: まだ成果物パスにあるものは、今回の実行が書いておらずクリアもしなかったもの（検証できない
    // マニフェスト、署名検査が残した無関係なファイル）である。3 つすべてを識別情報でスタンプする:
    // 書き込みプローブが証明するのは、取得の窓の「前に」パスが書き込み可能だったことだけで、書き込みは
    // それでも open() で失敗しうる — このファイルが 3 回言及し計測した fd 枯渇の下で — 何も切り詰めず、
    // 以前のファイルを丸ごと残したまま。そこで削除すると、今回の実行が触れていないファイルを破壊する。
    // それを今回の描画の証拠として手柄にするのはさらに悪い。
    ansStamp = stampOf(ansPath);
    pngStamp = stampOf(pngPath);
    manifestStamp = stampOf(manifestPath);
    mkdirSync(dirname(outBase), { recursive: true });
    // Probe the actual write target BEFORE any process starts: mkdirSync
    // with `recursive` does no permission check on a directory that already
    // exists, so an unwritable --out would otherwise run the full capture —
    // up to the 1h ceiling — and lose the pane text at the very last write.
    // The probe uses a UNIQUE sibling, never the .ans itself: truncating the
    // real one would delete the previous run's text while its manifest/png
    // survive to misdescribe it.
    // 日本語: どのプロセスも起動する「前に」実際の書き込み先をプローブする: `recursive` 付きの mkdirSync は
    // 既存ディレクトリの権限を確認しないので、書き込めない --out だと取得をまるごと — 最大 1 時間の上限
    // まで — 実行し、最後の書き込みでペインのテキストを失ってしまう。プローブには .ans 自体ではなく
    // 一意な兄弟ファイルを使う: 本物を切り詰めると前回の実行のテキストが消え、そのマニフェストと png だけが
    // 生き残って誤った説明をしてしまう。
    const probePath = `${outBase}.write-probe-${randomBytes(4).toString('hex')}`;
    const fd = openSync(probePath, 'w');
    closeSync(fd);
    rmSync(probePath, { force: true });
    // A file the clear phase SPARED still occupies a path this run must
    // write. Refuse before anything starts rather than truncate it: the
    // clear verified it is not a capture manifest's artifact, so it belongs
    // to someone else, and a successful run silently replaced it (measured
    // with the collision the clear's own comment names — `--out package` in
    // a Node project rewrote package.json as a capture manifest at exit 0,
    // no degradation recorded). A previous capture's OWN artifacts never
    // reach here: the clear removed them.
    // Only the MANDATORY writes refuse: the .ans and the manifest are
    // written on every successful run, so a survivor there can only be
    // replaced. The png is a RUNG, not a requirement — an occupied png path
    // degrades the ladder instead (see the render below), which keeps a
    // capture that can still produce text evidence from failing outright.
    //
    // 日本語
    // クリア段階が「残した」ファイルは、今回の実行が書くべきパスをまだ占有している。切り詰めるのではなく、
    // 何かを起動する前に拒否する: クリア段階はそれが取得マニフェストの成果物ではないと確認したので、
    // それは誰か他人のものであり、成功した実行はそれを黙って置き換えていた（クリア自身のコメントが挙げる
    // 衝突で計測 — Node プロジェクトでの `--out package` が、品質低下の記録なしに終了コード 0 で
    // package.json を取得マニフェストとして書き換えた）。以前の取得「自身の」成果物はここには来ない:
    // クリアが削除したからだ。
    // 拒否するのは「必須」の書き込みだけ: .ans とマニフェストは成功した実行で必ず書かれるので、そこに残った
    // ものは置き換えるしかない。png は「段」であって必須ではない — 占有された png パスは、代わりに証拠の
    // 段を下げる（下の描画を参照）。そうすれば、まだテキストの証拠を作れる取得が丸ごと失敗せずに済む。
    for (const path of [ansPath, manifestPath]) {
      if (!occupied(path)) continue;
      refuse(
        `--out collides with a file this capture did not write: ${path}. ` +
          "A previous capture's own artifacts are cleared automatically; " +
          'this one is not ours to replace. Pick another --out.',
      );
      return;
    }
    // No per-path writability probe beyond this: the collision gate above
    // refuses on ANY survivor at the two mandatory paths, so a directory, a
    // read-only file, an append-only one (chattr +a, which an append-mode
    // probe would have passed and the truncating final write would then
    // have failed) — every shape that could fail the last write — is
    // already refused before the capture window opens.
    // 日本語: これ以上のパスごとの書き込み可否プローブは行わない: 上の衝突ゲートは 2 つの必須パスに残った
    // 「どんな」ものにも拒否するので、ディレクトリ、読み取り専用ファイル、追記専用ファイル（chattr +a。
    // 追記モードのプローブなら通ってしまい、切り詰める最後の書き込みで失敗していたもの）— 最後の書き込みを
    // 失敗させうるあらゆる形 — は、取得の窓が開く前にすでに拒否されている。
  } catch (e) {
    // WHOSE fault it is, not just what failed: this block wraps the mkdir,
    // the write probe and the clear-phase removals, and it attributed fd
    // exhaustion and a full disk to `--out` — telling an agent consumer to
    // fix an argument that is fine while the host is the thing that is not.
    // The refusal reason is machine-read, so the misattribution propagates.
    // 日本語: 何が失敗したかだけでなく、「誰の」せいかを伝える: このブロックは mkdir、書き込みプローブ、
    // クリア段階の削除を包んでおり、以前は fd 枯渇やディスク満杯を `--out` のせいにしていた — 問題が
    // あるのはホストの方なのに、エージェントの利用者に問題のない引数を直すよう伝えていた。拒否理由は
    // 機械が読むので、誤った帰属はそのまま伝播する。
    const hostState = hostStateFor((e as NodeJS.ErrnoException).code);
    refuse(
      hostState
        ? `--out could not be prepared — ${hostState}, not a problem with ` +
            `the argument: ${e instanceof Error ? e.message : String(e)}`
        : `--out is not writable: ${e instanceof Error ? e.message : String(e)}`,
    );
    return;
  }
  // resolve('.') and resolve('./') are the cwd itself — the same shape the
  // empty guard above refuses — and any existing directory sails through:
  // artifacts would land as <dir>.ans/.png/.json NEXT TO the directory,
  // silently clobbering whatever holds those names. AFTER the clears, like
  // every other nameable refusal.
  // 日本語: resolve('.') や resolve('./') はカレントディレクトリそのもの — 上の空文字ガードが拒否するのと
  // 同じ形 — で、既存のディレクトリはどれも素通りしてしまう: 成果物はディレクトリの「隣」に
  // <dir>.ans/.png/.json として置かれ、その名前を持つものを黙って上書きする。他の名前付け可能な拒否と
  // 同様、クリアの「後」に判定する。
  let outIsDirectory = false;
  try {
    outIsDirectory = statSync(outBase).isDirectory();
  } catch {
    // A nonexistent out base is the normal shape.
    // 日本語: out のベースが存在しないのが通常の形。
  }
  if (outIsDirectory) {
    refuse(`--out must not name an existing directory: ${outBase}`);
    return;
  }
  // Remaining shape guards: yargs parses a DUPLICATED string option into an
  // array (`--command A --command B` → ['A','B']) and its default --no-X
  // negation into a boolean (`--no-command` → false) — both sail through
  // the `as` casts and either throw uncaught TypeErrors past the refusal
  // contract or silently corrupt the capture (`--until A --until B`
  // compiles /A,B/; `--no-keys` types the literal word "false" into the
  // pane). --command also refuses undefined: demandOption covers the CLI
  // path, but runCaptureTui is exported.
  //
  // 日本語
  // 残りの形のガード: yargs は「重複した」文字列オプションを配列に（`--command A --command B` →
  // ['A','B']）、既定の --no-X 否定を真偽値に（`--no-command` → false）パースする — どちらも `as` による
  // キャストを素通りし、拒否の契約を越えて捕捉されない TypeError を投げるか、取得を黙って壊す
  // （`--until A --until B` は /A,B/ にコンパイルされ、`--no-keys` は文字どおり "false" という単語を
  // ペインに打ち込む）。--command は undefined も拒否する: CLI 経路は demandOption がカバーするが、
  // runCaptureTui は export されているからだ。
  // 【補足】TypeScript の型（`as` キャスト）は実行時には何も検査しないため、実行時の typeof 検査が必要。
  if (typeof args.command !== 'string') {
    refuse('--command must be given exactly once, as a string.');
    return;
  }
  for (const [name, v] of [
    ['--cwd', args.cwd],
    ['--until', args.until],
    ['--ready', args.ready],
  ] as const) {
    // The EMPTY form too, and --cwd is why: `resolve('')` is the launcher's
    // own cwd, which always passes the enterability gate — so an empty
    // --cwd (a brief template expanding a missing variable, the same shape
    // the --keys gates refuse) silently captured somewhere the caller never
    // named, and the manifest recorded that directory as if it had been
    // asked for. The marker flags get it for free: an empty --until is a
    // pattern that matches everything, settling on the first frame.
    // 日本語: 「空」の形も拒否する。理由は --cwd にある: `resolve('')` は起動側自身のカレントディレクトリで、
    // 常に入場可能ゲートを通過する — そのため空の --cwd（欠けた変数を展開したブリーフのテンプレート。
    // --keys のゲートが拒否するのと同じ形）は、呼び出し側が指定していない場所を黙って取得し、マニフェストは
    // そのディレクトリを指定されたかのように記録していた。マーカー系フラグもついでに守られる: 空の --until は
    // 何にでも一致するパターンで、最初のフレームで落ち着いてしまう。
    if (typeof v === 'string' && v.trim() === '') {
      refuse(`${name} must not be empty.`);
      return;
    }
    if (v !== undefined && typeof v !== 'string') {
      refuse(`${name} must be given exactly once, as a string.`);
      return;
    }
  }
  if (args.keys !== undefined) {
    if (!Array.isArray(args.keys)) {
      refuse('--keys must be given exactly once, as strings.');
      return;
    }
    if (args.keys.some((k) => typeof k !== 'string')) {
      // yargs's default --no-X negation parses an array option to [false]
      // (probed on this repo's yargs): the caller supplied no key tokens
      // at all, so the refusal says THAT — the sibling flags' negation
      // message — not "must be strings", which sends an agent consumer
      // inspecting tokens it never passed.
      // 日本語: yargs の既定の --no-X 否定は、配列オプションを [false] にパースする（このリポジトリの yargs で
      // プローブ済み）: 呼び出し側はキーのトークンを 1 つも渡していないので、拒否はそのこと — 兄弟フラグの
      // 否定時のメッセージ — を伝える。「must be strings」と言うと、エージェントの利用者に、渡してもいない
      // トークンを調べに行かせてしまう。
      refuse(
        args.keys.every((k) => typeof k === 'boolean')
          ? '--keys must be given exactly once, as strings.'
          : '--keys must be strings.',
      );
      return;
    }
    // An EXACTLY empty token types nothing (`send-keys ''` is a no-op), and
    // the run then reports success with the token recorded in the manifest
    // and keysSent true — a keypress a verdict can cite that never happened,
    // the same evidence-corruption class as an unescaped trailing `;`. A
    // brief template expanding an empty variable produces exactly this. A
    // token of one SPACE is real input and stays legal (measured: it types).
    // 日本語: 「完全に」空のトークンは何も入力しない（`send-keys ''` は何もしない）のに、実行は成功を報告し、
    // マニフェストにはトークンが記録され keysSent は true になる — 判定が引用できるのに実際には起きなかった
    // キー入力であり、エスケープされていない末尾の `;` と同じ「証拠の汚染」の類である。空の変数を展開した
    // ブリーフのテンプレートがまさにこれを生む。空白 1 つのトークンは本物の入力であり、正当なまま
    // （計測: それは入力される）。
    if (args.keys.some((k) => k === '')) {
      refuse('--keys must not contain an empty token.');
      return;
    }
    // A BARE `--keys` (or `--keys=`, or an unquoted `--keys $EMPTY`) parses
    // to [] under yargs `array: true` and used to be accepted silently: the
    // run typed nothing and reported success, while the quoted form of the
    // very same template failure ([''])  refused. Both are a brief that
    // meant to drive the TUI and did not — the manifest must not carry a
    // keys field the run never acted on.
    // 日本語: 「素の」`--keys`（または `--keys=`、引用符なしの `--keys $EMPTY`）は yargs の `array: true` の
    // 下で [] にパースされ、以前は黙って受け入れられていた: 実行は何も入力せずに成功を報告し、一方で同じ
    // テンプレートの失敗の引用符付きの形（['']）は拒否されていた。どちらも TUI を操作するつもりで
    // できなかったブリーフである — マニフェストは、実行が一度も実行していない keys フィールドを持っては
    // ならない。
    if (args.keys.length === 0) {
      refuse('--keys was given with no tokens.');
      return;
    }
  }
  // 【補足】tmux の可用性プローブ。hung（シグナル死 / 実行して失敗 / 起動不能 / タイムアウト）と
  // absent（未インストール）を区別して、オペレーターが正しい対処をできる文言で拒否する。
  const tmuxProbe = probes.tmux();
  if (tmuxProbe.status === 'hung') {
    refuse(
      tmuxProbe.code
        ? isSignalDeathCode(tmuxProbe.code)
          ? `tmux could not be probed (${tmuxProbe.code}) — killed by a ` +
            "signal, possibly this run's own termination, so nothing " +
            'about its usability was established. Retry once the host ' +
            'settles; rendering claims stay argued from the code until ' +
            'it answers.'
          : `tmux could not be probed (${tmuxProbe.code}) — ` +
            (tmuxProbe.spawned
              ? 'the binary ran and failed, so it is installed but not ' +
                'usable here. Fix the installation; rendering claims stay ' +
                'argued from the code until it answers.'
              : 'the binary may be installed; this host could not spawn ' +
                'it. Retry once the condition clears; rendering claims ' +
                'stay argued from the code until it answers.')
        : `tmux did not answer -V within ${probeBudget.timeoutMs}ms — present ` +
            'but wedged, not absent. Fix or restart the tmux binary; rendering ' +
            'claims stay argued from the code until it answers.',
    );
    return;
  }
  if (tmuxProbe.status === 'absent') {
    refuse(
      'tmux is not installed, or is installed but cannot be executed (a ' +
        'broken interpreter line answers the same ENOENT). Rendering claims ' +
        'stay argued from the code on this host; say so in the finding ' +
        'rather than describing an imagined terminal as evidence.',
    );
    return;
  }
  // The reader caps a manifest at MAX_MANIFEST_BYTES, and the WRITER had
  // no bound at all: --command, every --keys token, --ready and --until go
  // in verbatim, and a few large tokens sum past 1 MiB while still fitting
  // in ARG_MAX. Such a run wrote a manifest its own next run cannot verify
  // — the artifacts stop being clearable and every re-run refuses on the
  // collision instead. Measured from the arguments, before the window
  // opens, with room left for the fields this run adds later.
  // In BYTES, not code units: the bound and the reader enforcing it count
  // UTF-8 bytes, and `.length` counts UTF-16 code units — multibyte
  // arguments between half the cap in characters and the cap in bytes
  // passed this gate and were rejected by the reader on the next run
  // (probe-reproduced with CJK --keys tokens).
  // In the WRITER'S shape — JSON.stringify(manifest, null, 2) — not the
  // dense one: pretty-printing an array of many small elements expands
  // ~2.25x, and the dense measure passed manifests the reader cap then
  // rejected on the next run (probe-reproduced with many one-char --keys
  // tokens: the dense bytes passed the gate while the pretty bytes the
  // writer emitted overflowed the cap and wedged the same--out reuse).
  //
  // 日本語
  // 読み手はマニフェストを MAX_MANIFEST_BYTES で制限しているが、「書き手」にはまったく上限が無かった:
  // --command、すべての --keys トークン、--ready、--until はそのまま入り、大きなトークンがいくつかあれば
  // ARG_MAX には収まったまま 1 MiB を超える。そうした実行は、自分の次の実行が検証できないマニフェストを
  // 書き — 成果物はクリアできなくなり、以降の再実行はすべて衝突で拒否される。窓が開く前に引数から測定し、
  // この実行が後で追加するフィールドの分の余裕を残す。
  // コード単位ではなく「バイト」で測る: 上限とそれを強制する読み手は UTF-8 のバイトを数え、`.length` は
  // UTF-16 のコード単位を数える — 文字数で上限の半分からバイトで上限までの間にあるマルチバイトの引数は、
  // このゲートを通過し、次の実行で読み手に拒否されていた（CJK の --keys トークンでプローブ再現）。
  // 密な形ではなく「書き手の形」— JSON.stringify(manifest, null, 2) — で測る: 小さな要素が多数ある配列を
  // 整形すると約 2.25 倍に膨らみ、密な測定では、読み手の上限が次の実行で拒否するマニフェストを通して
  // いた（1 文字の --keys トークンを多数使ってプローブ再現: 密なバイト数はゲートを通過し、書き手が出力した
  // 整形済みのバイト数が上限を超え、同じ --out の再利用を詰まらせた）。
  const embedded = Buffer.byteLength(
    JSON.stringify(
      {
        command: args.command,
        keys: args.keys,
        ready: args.ready,
        until: args.until,
        cwd: args.cwd,
        ansPath,
        pngPath,
      },
      null,
      2,
    ),
    'utf8',
  );
  if (embedded > MAX_MANIFEST_BYTES / 2) {
    refuse(
      `the arguments would not fit a readable manifest: they serialize to ` +
        `${embedded} bytes, and a capture manifest this command can verify ` +
        `on a later run is capped at ${MAX_MANIFEST_BYTES}. Shorten ` +
        `--command/--keys, or point them at a script.`,
    );
    return;
  }

  // The base the server will ACTUALLY start under, by tmux's own rule:
  // the first USABLE one. An unusable TMUX_TMPDIR (nonexistent,
  // unwritable) is not where the socket lands — measuring the socket path
  // against it anyway refused runs that were about to succeed under /tmp,
  // which is how the length gate below was caught being wrong the first
  // time. Remembered for the reap: whether a base COULD hold the server
  // decides what a failed kill there establishes, and the reap cannot
  // re-derive start-time state after a window in which the base itself
  // can be destroyed.
  //
  // 日本語
  // サーバーが「実際に」起動するベースを、tmux 自身の規則で求める: 最初に「使える」もの。使えない
  // TMUX_TMPDIR（存在しない、書き込めない）はソケットが置かれる場所ではない — それでもそれに対して
  // ソケットパスを測っていた頃は、/tmp で成功するはずだった実行を拒否しており、下の長さゲートが最初に
  // 誤りとして見つかったのはそれが原因だった。回収のために記憶しておく: あるベースがサーバーを保持「できた」
  // かどうかが、そこでの kill の失敗が何を立証するかを決め、回収処理は、ベース自体が破壊されうる窓の後で
  // 起動時の状態を再導出できないからだ。
  // 【補足】`{ ... }` の裸のブロックは、envBase のスコープをこの中に閉じ込めるためのもの。
  let startBase = '/tmp';
  {
    const envBase = process.env['TMUX_TMPDIR'];
    if (envBase) {
      // Unusable means tmux falls back to /tmp, and so does this
      // measurement. RESOLVED: a relative TMUX_TMPDIR measured verbatim
      // under-counts the real socket path by the whole cwd — the same
      // split-resolution hazard this file already met one gate earlier with
      // TMPDIR, where the probe and the holder disagreed about what the
      // path meant.
      // 日本語: 使えなければ tmux は /tmp にフォールバックし、この測定も同じにする。「解決済み」で使う:
      // 相対パスの TMUX_TMPDIR をそのまま測ると、本当のソケットパスを cwd の分だけ過小に数える — この
      // ファイルが 1 つ前のゲートで TMPDIR についてすでに出会った「解決の分裂」の危険と同じで、プローブと
      // ホルダーがパスの意味について食い違っていた。
      if (baseIsUsable(envBase)) startBase = resolve(envBase);
    }
  }

  // A unix socket path is bounded by sockaddr_un — 104 bytes on macOS, 108
  // on Linux — and tmux builds this run's from the socket base, the uid
  // directory and the private server name. Over the limit, the start
  // SUCCEEDS and the first control call fails with `error connecting to …
  // (File name too long)`: a mid-capture refusal, after paying for a
  // server start, blaming tmux for a path this command chose. Measured
  // with a TMUX_TMPDIR under a mkdtemp base — not an exotic shape at all,
  // since that is where a CI job's scratch directory lives.
  //
  // 日本語
  // UNIX ソケットのパスは sockaddr_un で制限される — macOS で 104 バイト、Linux で 108 — そして tmux は
  // 今回の実行のパスを、ソケットベース、uid ディレクトリ、専用サーバー名から組み立てる。上限を超えると、
  // 起動は「成功」し、最初の制御呼び出しが `error connecting to … (File name too long)` で失敗する:
  // サーバー起動のコストを払った後の、取得途中での拒否であり、このコマンドが選んだパスについて tmux を
  // 責めることになる。mkdtemp ベース配下の TMUX_TMPDIR で計測した — CI ジョブの作業ディレクトリが
  // 置かれる場所なので、まったく珍しくない形である。
  // 【補足】process.getuid は POSIX 環境にしか無い（Windows では undefined）ので存在確認してから使う。
  if (process.getuid) {
    // Measure the CANONICAL base: tmux resolves a symlinked base before it
    // binds, and the sockaddr_un bound applies to the canonical path — a
    // lexical measure admitted runs whose real path was over the bound
    // (then refused mid-capture, blaming tmux for a path this command
    // chose) and refused runs whose real path fit. macOS meets this by
    // default (/tmp -> /private/tmp). Lexical fallback when the base does
    // not resolve — the same shape cleanup.ts's base dedup uses.
    // 日本語: 「正規化された」ベースを測る: tmux はバインド前にシンボリックリンクのベースを解決し、
    // sockaddr_un の上限は正規パスに適用される — 字面での測定は、実パスが上限を超える実行を通し（取得途中で
    // 拒否され、このコマンドが選んだパスについて tmux を責める）、実パスが収まる実行を拒否していた。
    // macOS は既定でこれに当たる（/tmp -> /private/tmp）。ベースが解決できなければ字面の測定に
    // フォールバックする — cleanup.ts のベース重複除去と同じ形。
    let measuredBase = startBase;
    try {
      measuredBase = realpathSync(startBase);
    } catch {
      // Unresolvable: the lexical measure is all there is.
      // 日本語: 解決できない: 字面での測定しか手段が無い。
    }
    const socketPath = join(
      measuredBase,
      `tmux-${process.getuid()}`,
      // The nonce is 8 hex chars for every run — its VALUE cannot change
      // the length, so measuring a representative one measures them all.
      // 日本語: ノンスはどの実行でも 16 進 8 文字 — その「値」で長さは変わらないので、代表値を 1 つ測れば
      // すべてを測ったことになる。
      captureServerName(process.pid, 'deadbeef'),
    );
    // The conservative bound of the two, less a byte for the NUL.
    // 日本語: 2 つ（macOS 104 / Linux 108）のうち保守的な方から、終端 NUL の 1 バイトを引いた値。
    if (Buffer.byteLength(socketPath) > 103) {
      refuse(
        `the tmux socket path this capture would use is too long for a ` +
          `unix socket (${Buffer.byteLength(socketPath)} bytes): ` +
          `${socketPath}. Point TMUX_TMPDIR at a shorter directory.`,
      );
      return;
    }
  }

  // The sentinel's HOME is the one path this run writes that no gate looks
  // at. It moved into the system temp dir precisely so nothing a user can
  // name collides with it — which also took it out from behind --out's
  // write probe. An unusable TMPDIR (nonexistent, or not writable) showed
  // up as the holder simply never becoming ready: the whole --timeout-ms
  // burned, then a refusal blaming the capture for an environment problem
  // named nowhere (probe-verified driving the real command). Probed here,
  // before any server starts, so it refuses in milliseconds and says why.
  //
  // 日本語
  // 番兵の置き場所は、この実行が書くパスの中で、どのゲートも見ていない唯一のものだった。ユーザーが
  // 名前を付けられるものと衝突しないよう、まさにシステムの一時ディレクトリへ移したのだが — それによって
  // --out の書き込みプローブの保護からも外れた。使えない TMPDIR（存在しない、書き込めない）は、単に
  // ホルダーが準備完了にならないという形で現れていた: --timeout-ms をまるごと使い果たし、その後、どこにも
  // 名指しされていない環境の問題について取得を責める拒否になった（本物のコマンドを動かしてプローブで検証）。
  // ここで、どのサーバーも起動する前にプローブするので、ミリ秒単位で拒否し理由も述べる。
  try {
    // Directoryness FIRST, mirroring the TMUX_TMPDIR gate above: a regular
    // file (or a symlink to one) passes W_OK|X_OK on some hosts, and a
    // file-shaped TMPDIR then sailed through the very gate added to catch
    // it — burning the full holder-init window before refusing with a
    // wording that blamed the pane and named TMPDIR nowhere (probe-
    // reproduced on a 0777 regular file).
    // 日本語: 上の TMUX_TMPDIR ゲートと同様、ディレクトリかどうかを「先に」確認する: 通常ファイル（または
    // それへのシンボリックリンク）は一部のホストで W_OK|X_OK を通過し、ファイル形の TMPDIR は、それを
    // 捕まえるために追加したゲートそのものを素通りしていた — ホルダー初期化の窓をまるごと使い果たした後、
    // ペインを責め TMPDIR をどこにも名指ししない文言で拒否していた（モード 0777 の通常ファイルで再現）。
    const sentinelDir = dirname(holderReadyPath);
    if (!statSync(sentinelDir).isDirectory()) {
      throw new Error('not a directory');
    }
    accessSync(sentinelDir, fsConstants.W_OK | fsConstants.X_OK);
  } catch (e) {
    refuse(
      `the temporary directory is not usable for this capture's ready ` +
        `sentinel: ${dirname(holderReadyPath)} (${
          e instanceof Error ? e.message : String(e)
        }). Point TMPDIR at a writable directory.`,
    );
    return;
  }
  // 【補足】ここまで来れば tmuxProbe.status は 'ok' に絞り込まれている（hung/absent は return 済み）ので、
  // TypeScript は `.out` へのアクセスを許可する（判別共用体の制御フロー解析による型の絞り込み）。
  const tmuxVersion = tmuxProbe.out;
  if (tmuxSupportsCaptureN(tmuxVersion) === false) {
    refuse(
      `${tmuxVersion} is too old: capture-pane -N needs tmux 3.1 or newer.`,
    );
    return;
  }
  const geometry = validGeometry(args.cols, args.rows);
  if (!geometry.ok) {
    refuse(geometry.reason);
    return;
  }
  if (args.command.trim() === '') {
    refuse('--command must not be empty.');
    return;
  }
  // No trailing-backslash gate: the two-shell holder single-quotes the
  // command at every layer (esc balances every quote), so no shell ever
  // parses the command text adjacent to the hold line — probe-verified with
  // four odd-run shapes on the production plan, all executed correctly with
  // the holder alive. The old gate protected the earlier single-shell
  // holder and over-refused valid commands.
  // 日本語: 末尾バックスラッシュのゲートは設けない: 2 段シェルのホルダーは、すべての層でコマンドを
  // シングルクォートで囲む（esc がすべての引用符の釣り合いを取る）ので、どのシェルもホールド行に隣接する
  // コマンドテキストをパースしない — 本番のプランで奇数個続く 4 つの形をプローブ検証し、すべてホルダーが
  // 生きたまま正しく実行された。以前のゲートは、もっと前の 1 段シェルのホルダーを守るもので、正当な
  // コマンドまで過剰に拒否していた。
  if (args.cwd !== undefined) {
    // tmux new-session -c with an unusable directory exits 0 and silently
    // runs the pane in the launching process's cwd — evidence from the
    // wrong directory with nothing recording the swap. stat alone is not
    // enough: a directory without +x stats fine but cannot be entered
    // (measured: mode-644 --cwd passed the gate and the manifest lied).
    // 日本語: 使えないディレクトリを渡した tmux new-session -c は終了コード 0 で、黙って起動側プロセスの
    // cwd でペインを実行する — 誤ったディレクトリからの証拠になり、その差し替えを記録するものは何も無い。
    // stat だけでは足りない: +x の無いディレクトリは stat は通るが中に入れない（計測: モード 644 の --cwd が
    // ゲートを通過し、マニフェストが嘘をついた）。
    let usable = false;
    try {
      const abs = resolve(args.cwd);
      usable = statSync(abs).isDirectory();
      if (usable) accessSync(abs, fsConstants.X_OK);
    } catch {
      usable = false;
    }
    if (!usable) {
      refuse(`--cwd is not an enterable directory: ${args.cwd}`);
      return;
    }
  }
  // yargs coerces a non-numeric `--settle-ms abc` to NaN, and a NaN
  // deadline makes the --until poll loop unexpirable (`now >= NaN` is
  // always false). Refuse, don't hang — and refuse the out-of-bounds
  // values too, so a day-long timeout cannot be requested by typo.
  // 日本語: yargs は数値でない `--settle-ms abc` を NaN に変換し、NaN の期限は --until のポーリングループを
  // 決して期限切れにしない（`now >= NaN` は常に false）。ハングせずに拒否する — 範囲外の値も拒否するので、
  // タイプミスで 1 日がかりのタイムアウトを要求することはできない。
  // 【補足】`[name, v, max]` は配列の分割代入。`as const` でタプル型として扱わせている。
  for (const [name, v, max] of [
    ['--settle-ms', args.settleMs, 600_000],
    ['--timeout-ms', args.timeoutMs, 3_600_000],
  ] as const) {
    if (!Number.isFinite(v) || v < 0 || v > max) {
      refuse(`${name} must be a number in [0, ${max}], got ${String(v)}`);
      return;
    }
  }
  // Validate the regex BEFORE any process starts: an invalid pattern is a
  // caller mistake and gets the refusal contract, not a stack trace thrown
  // from inside a running capture.
  // --ready: measured on this repo's own onboarding TUI, keys fired at start
  // straddle the UI's mount — a Down was consumed and the Enter behind it
  // lost — so key-driven captures of anything that takes a moment to render
  // are unreliable without a gate. The gate is a marker, like --until.
  // A marker that matches a BLANK pane settles before the TUI rendered
  // anything — a false settle claim (or keys fired into a still-mounting UI,
  // the exact failure --ready exists to prevent). Empty/whitespace patterns
  // are the obvious case; `.?`, `x*`, `^`, `\s` and `\n` are the sneaky
  // ones: the blank pane's logical capture is rows of newlines, not the
  // empty string, so both oracles are probed (through the match budget — a
  // backtracking pattern must not hang the gate itself).
  //
  // 日本語
  // どのプロセスも起動する「前に」正規表現を検証する: 無効なパターンは呼び出し側の誤りであり、実行中の
  // 取得の内部から投げられるスタックトレースではなく、拒否の契約で扱う。
  // --ready について: このリポジトリ自身のオンボーディング TUI で計測したところ、開始時に送ったキーは
  // UI のマウントをまたいでしまう — Down が消費され、その後ろの Enter が失われた — ので、描画に少し時間が
  // かかるものをキーで操作する取得は、ゲート無しでは信頼できない。ゲートは --until と同じくマーカーである。
  // 「空白のペイン」に一致するマーカーは、TUI が何かを描画する前に落ち着いてしまう — 誤った「落ち着いた」
  // 主張（あるいは、まだマウント中の UI にキーを送ること。--ready が防ぐために存在する失敗そのもの）。
  // 空/空白だけのパターンは明白なケースで、`.?`、`x*`、`^`、`\s`、`\n` はこっそりしたケースである:
  // 空白ペインの論理的な取得結果は空文字列ではなく改行の行の並びなので、両方の判定器でプローブする
  // （時間予算付きで — バックトラックするパターンでゲート自体がハングしてはならない）。
  // 【補足】戻り値 `RegExp | { error: string }` は、成功なら RegExp、失敗ならエラー文言のオブジェクト。
  // 呼び出し側は `'error' in r` で判別する（Java なら Either/Result 型に相当）。
  const compileMarker = (
    name: '--ready' | '--until',
    pattern: string,
  ): RegExp | { error: string } => {
    if (pattern.trim() === '') return { error: `${name} must not be empty.` };
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      return {
        error: `${name} is not a valid regex: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const blankPane = '\n'.repeat(args.rows);
    if (
      testWithBudget(re, '') === 'match' ||
      testWithBudget(re, blankPane) === 'match'
    ) {
      return {
        error:
          `${name} ${JSON.stringify(pattern)} matches a blank pane — it ` +
          `would settle before the UI rendered anything; pick a marker the ` +
          `claim actually draws`,
      };
    }
    return re;
  };
  let readyRe: RegExp | undefined;
  if (args.ready !== undefined) {
    const r = compileMarker('--ready', args.ready);
    if ('error' in r) {
      refuse(r.error);
      return;
    }
    readyRe = r;
  }
  let untilRe: RegExp | undefined;
  if (args.until !== undefined) {
    const r = compileMarker('--until', args.until);
    if ('error' in r) {
      refuse(r.error);
      return;
    }
    untilRe = r;
  }

  // 【補足】サンドボックス方針の確認（./lib/sandboxed-exec.ts）。ホスト上でのコマンド実行が許されない
  // フェーズなら、その理由で拒否する。ここまでの検証はすべてプロセスを起動しない静的なもの。
  const sandboxRefusal = refuseHostExecutionPhase();
  if (sandboxRefusal) {
    refuse(sandboxRefusal);
    return;
  }

  const server = captureServerName(process.pid, randomBytes(4).toString('hex'));
  const session = 'cap';
  const resolvedCwd = args.cwd ? resolve(args.cwd) : process.cwd();
  // Measured on 3.2a (what Ubuntu 22.04 ships): `capture-pane -p -N` padded
  // a three-character line out to the grid's allocated width with 17
  // phantom spaces, and its tmux has no -T. Trailing spaces are dropped
  // there rather than fabricated, and the manifest says so.
  // 日本語: 3.2a（Ubuntu 22.04 が同梱するもの）で計測: `capture-pane -p -N` は 3 文字の行を、グリッドが
  // 確保した幅まで 17 個の幻の空白で埋め、その tmux には -T が無い。そこでは末尾の空白を捏造するのではなく
  // 落とし、マニフェストにその旨を書く。
  // 【補足】server はこの実行専用の tmux サーバー名（pid + 乱数ノンス）。-L でこれを指定することで
  // ユーザーの既定サーバーと完全に分離する。
  const capturePads = tmuxPadsWithCaptureN(tmuxVersion) === true;
  const captureTrims = tmuxSupportsCaptureT(tmuxVersion) === true;
  // An unparseable version ("tmux next", or an empty exit-0 probe) answers
  // BOTH predicates undefined, and defaulting then kept `-N` with no `-T` —
  // which pads a three-character line out to the grid allocation even on
  // 3.4 (measured under exactly that shim: 21 bytes for "BBB"), the
  // fabrication the 3.1–3.2.x path drops `-N` to prevent, with NO
  // degradation recorded for either case. An unnameable version is not
  // refused (the gate above refuses only a NAMED old one), but it takes
  // the same fails-closed treatment as a padding host: no `-N`, and the
  // manifest names the uncertainty.
  // 日本語: パースできないバージョン（"tmux next" や、終了コード 0 で空のプローブ）では両方の述語が
  // undefined を返し、以前は既定値のせいで `-N` を残し `-T` を付けなかった — それは 3.4 でさえ 3 文字の
  // 行をグリッドの確保幅まで埋める（まさにそのシムの下で計測: "BBB" が 21 バイト）。3.1〜3.2.x の経路が
  // `-N` を落として防いでいる捏造であり、しかもどちらのケースでも品質低下が記録されていなかった。
  // 名前を特定できないバージョンは拒否しない（上のゲートが拒否するのは「名前の分かる」古いものだけ）が、
  // 埋めてしまうホストと同じ fail closed の扱いをする: `-N` を付けず、マニフェストに不確かさを書く。
  const versionKnown = tmuxPadsWithCaptureN(tmuxVersion) !== undefined;
  // BEFORE the start, not after a collapsed capture: the holder cannot hold
  // a pane open without `sleep`, and a bare name in the held script would
  // resolve through the pane's PATH — the watchdog then exits 127 and runs
  // `kill -9 -$$` on the pane group, which reads downstream as "the command
  // rendered nothing". Refusing here names the real cause and starts no
  // server.
  // 日本語: 取得が崩れた後ではなく、起動の「前に」確認する: ホルダーは `sleep` 無しではペインを開いたままに
  // できず、ホールドするスクリプト内の素の名前はペインの PATH で解決される — するとウォッチドッグが
  // 127 で終了してペインのグループに `kill -9 -$$` を実行し、下流では「コマンドが何も描画しなかった」と
  // 読まれる。ここで拒否すれば本当の原因を名指しでき、サーバーも起動しない。
  const sleepBin = probes.sleepBin();
  if (sleepBin === undefined) {
    refuse(
      'sleep is not on PATH — the pane holder runs it to keep the capture ' +
        'window open, and it is resolved here rather than inside the pane. ' +
        'Nothing was started.',
    );
    return;
  }

  // 【補足】tmuxPlan（./lib/tui-capture.ts）は、起動・取得・送信・kill に使う tmux の引数配列一式と、
  // ペインで動かすホルダースクリプトを組み立てる純粋関数。
  const plan = tmuxPlan({
    server,
    session,
    cols: args.cols,
    rows: args.rows,
    command: args.command,
    cwd: resolvedCwd,
    // Only 3.4+ has the flag; older versions have nothing to trim.
    // 日本語: このフラグ（-T）は 3.4 以降にしか無い。それより古いバージョンには切り詰めるものが無い。
    captureTrim: captureTrims,
    // ...and 3.1-3.2.x invent trailing spaces with -N and cannot undo it;
    // an unparseable version carries the same risk on a host this command
    // cannot name, so it drops -N too.
    // 日本語: …そして 3.1〜3.2.x は -N で末尾の空白を捏造し、それを元に戻せない。パースできない
    // バージョンも、このコマンドが名前を特定できないホストで同じリスクを持つので、-N を落とす。
    captureTrailing: !capturePads && versionKnown,
    readyFile: holderReadyPath,
    sleepBin,
  });

  // The no-orphan guarantee cannot rest on `finally` alone: a SIGINT/SIGTERM
  // (an operator's Ctrl+C on an un-settling capture, a harness reaping a
  // stuck one) skips finally and would leave the server, its socket, and the
  // captured TUI alive. The handler reaps first and then re-raises so the
  // exit code stays the conventional one for the signal — removing only
  // itself before the re-raise, so any OTHER handler the host process
  // installed sees the signal a second time; accepted for a leaf
  // subcommand, which this is.
  //
  // 日本語
  // 「孤児を残さない」保証は `finally` だけでは成り立たない: SIGINT/SIGTERM（落ち着かない取得に対する
  // オペレーターの Ctrl+C、固まった取得を回収するハーネス）は finally を飛ばし、サーバー、そのソケット、
  // 取得中の TUI を生かしたままにしてしまう。ハンドラはまず回収し、それからシグナルを再送出して、終了
  // コードがそのシグナルの慣例どおりになるようにする — 再送出の前に自分自身だけを外すので、ホスト
  // プロセスが登録した「他の」ハンドラは 2 回目のシグナルを受け取る。末端のサブコマンド（これがそう）
  // としては許容している。
  let serverStarted = false;
  // The inode of the socket start bound under the start base, when start
  // produced one: the reap trusts goal-state kill verdicts about that base
  // only while this identity survives (see the reap below).
  // What start's socket looked like, by identity — see isSameSocket for why
  // the comparison is wider than an inode.
  // 日本語: 起動が開始ベース配下にバインドしたソケットの inode（起動がソケットを作った場合）: 回収処理は、
  // この識別情報が生き残っている間だけ、そのベースについての「目標状態」の kill 判定を信用する（下の回収
  // 参照）。起動時のソケットがどうだったかを識別情報で記録する — 比較が inode より広い理由は
  // isSameSocket を参照。
  let socketStamp: SocketStamp | undefined;
  const isStampedSocket = (st: SocketStamp): boolean =>
    socketStamp !== undefined && isSameSocket(socketStamp, st);
  // Whether the start call itself threw: the reap admits the
  // socket-directory-never-created wording on the start base only under
  // this flag (see the reap below) — the stamp cannot carry the
  // distinction, since it is also absent when stamping fails after a
  // successful start.
  // 日本語: 起動呼び出し自体が例外を投げたかどうか: 回収処理は、このフラグの下でのみ、開始ベースについて
  // 「ソケットディレクトリが一度も作られなかった」という文言を受け入れる（下の回収参照）— スタンプでは
  // この区別を運べない。起動が成功した後にスタンプ取得が失敗した場合もスタンプは無いからだ。
  let startThrew = false;
  // ...and whether that throw was the control belt cutting the client
  // (ETIMEDOUT) rather than tmux answering: a belt-cut start can leave the
  // server forked and its socket bound, so it is NOT evidence the socket
  // directory never existed, and the never-created wording is not credited
  // under it.
  // 日本語: …そしてその例外が、tmux の応答ではなく制御の安全帯がクライアントを打ち切ったもの（ETIMEDOUT）
  // かどうか: 安全帯で打ち切られた起動は、サーバーを fork 済みでソケットもバインド済みのまま残しうるので、
  // ソケットディレクトリが存在しなかった証拠に「ならず」、その場合は「一度も作られなかった」の文言を
  // 信用しない。
  let startBeltCut = false;
  let reaped = false;
  // 【補足】reap（回収）: この実行の専用 tmux サーバーを kill し、サーバーが死んだと確認できたベースでだけ
  // ソケットを削除する。finally とシグナルハンドラの両方から呼ばれ、reaped フラグで 1 回だけ実行される。
  const reap = (): void => {
    // serverStarted is set BEFORE the start call: the call forks the
    // server before it returns, so a start that threw or was belt-cut can
    // still have a live server behind it — skipping the reap on that path
    // orphaned server, session and holder (measured on loaded runners).
    // kill-server against a server that never came up answers "no server
    // running" — the goal state below — so the attempt stays warning-free.
    // 日本語: serverStarted は起動呼び出しの「前に」設定する: 呼び出しは戻る前にサーバーを fork するので、
    // 例外を投げた、または安全帯で打ち切られた起動でも、背後でサーバーが生きていることがある — その経路で
    // 回収を飛ばすと、サーバー・セッション・ホルダーが孤児になっていた（負荷の高いランナーで計測）。
    // 起動しなかったサーバーへの kill-server は「no server running」— 下の目標状態 — と答えるので、
    // 試行しても警告は出ない。
    if (reaped || !serverStarted) return;
    reaped = true;
    // Unlink the socket ONLY when the server is known dead — and kill
    // WHERE THE SERVER ACTUALLY LIVES: tmux resolves the socket base from
    // the CLIENT's environment at kill time, while the server started under
    // whichever base was USABLE at start, and the two can diverge inside
    // one window (a stale TMUX_TMPDIR pointing at an unusable path puts the
    // socket under /tmp; the env base becoming usable before the reap puts
    // the CLIENT elsewhere — captures legally run up to an hour). A bare
    // kill then answers tmux's "nothing to kill" wordings ABOUT THE WRONG
    // BASE — the goal state, with the server alive under the other base —
    // and the unlink that trusted the verdict orphaned it: socket gone, no
    // WARNING, the holder alive up to three hours, invisible to the orphan
    // sweep that discovers orphans by readdir of the very socket dirs the
    // unlink just emptied (probe-reproduced on 3.4). Kill can ALSO throw
    // with the server alive (the tmux CLIENT failing to spawn — EMFILE, a
    // wedged server outlasting the 15s timeout), and unlinking then makes
    // the live server unreachable forever — nothing addressable by -L can
    // ever kill it again, while it holds the pane holder (the bounded hold
    // loop runs up to three hours). So: kill each candidate base with that
    // base pinned in the environment — the shape cleanup.ts's sweep uses,
    // "kill it where it was FOUND" — and unlink a base only when THAT
    // base's own kill answered the goal state.
    // One retry per base before giving up: a transient client-spawn failure
    // is the named shape, and a second attempt reaps it (measured).
    //
    // 日本語
    // ソケットを削除するのは、サーバーが死んだと分かっている場合「だけ」— そして kill は「サーバーが
    // 実際にいる場所で」行う: tmux は kill 時に「クライアントの」環境からソケットベースを解決するが、
    // サーバーは起動時に「使えた」ベースで起動しており、1 つの窓の中で両者は食い違いうる（使えないパスを
    // 指す古い TMUX_TMPDIR はソケットを /tmp に置き、回収前にその環境ベースが使えるようになるとクライアントは
    // 別の場所を見る — 取得は正当に最大 1 時間続く）。すると素の kill は、tmux の「殺すものが無い」文言を
    // 「誤ったベースについて」返す — 目標状態だが、サーバーはもう一方のベースで生きている — そしてその判定を
    // 信じた削除がサーバーを孤児にしていた: ソケットは消え、WARNING は出ず、ホルダーは最大 3 時間生き続け、
    // 孤児の掃除（sweep）からも見えない。掃除は、削除がたった今空にしたソケットディレクトリを readdir して
    // 孤児を見つけるからだ（3.4 でプローブ再現）。kill はサーバーが生きたまま例外を投げることも「ある」
    // （tmux クライアントの起動失敗 — EMFILE、15 秒のタイムアウトを超える固まったサーバー）。そこで削除すると、
    // 生きているサーバーには二度と到達できなくなる — -L で指定できるものは二度とそれを kill できず、それは
    // ペインのホルダーを抱え続ける（上限付きのホールドループは最大 3 時間回る）。したがって: 候補の各ベースを、
    // そのベースを環境に固定して kill し — cleanup.ts の掃除が使う形、「見つけた場所で殺す」— そのベース
    // 自身の kill が目標状態を答えた場合にだけ、そのベースのソケットを削除する。
    // 諦める前にベースごとに 1 回だけ再試行する: 一時的なクライアント起動失敗が想定される形であり、2 回目の
    // 試行で回収できる（計測済み）。
    // 【補足】以下のフラグは回収結果の分類用: unconfirmed = 死亡を確認できなかった、confirmedDead = 確認できた、
    // killSpawnFailed = kill クライアント自体を起動できなかった、killDirUnusable / killBaseUnusable =
    // ソケットディレクトリ/ベースが使えない、plantedEntry = ソケットパスに仕込まれたリンクを検出した。
    let unconfirmed = false;
    let confirmedDead = false;
    let killSpawnFailed = false;
    let killDirUnusable = false;
    let plantedEntry = false;
    let killBaseUnusable = false;
    const uid = process.getuid?.();
    /** Whether the socket start bound is still the one at its path — read
     * WHERE THE VERDICT IS, never once up front. A goal-state verdict about
     * the start base is about THIS run's server only while the stamped
     * socket survives unchanged, and the loop below spans both bases'
     * attempts, a retry and a 15s belt: a snapshot taken before all of that
     * is stale by the time anything is credited, so a survivor that renamed
     * the live socket away mid-reap and left a creditable occupant in its
     * place passed the check and had its replacement's verdict credited —
     * and then unlinked. The old justification for hoisting it ("a kill
     * this loop credits unlinks the socket, and that removal is this reap's
     * own") does not need the hoist: each base's verdict is evaluated
     * BEFORE that base's unlink, so a read here can never misread this
     * reap's own removal. What stays open is the rename between this read
     * and the unlink that follows it — the same interval the entry guard
     * documents, and the same reason: Node exposes no `*at()` syscalls.
     *
     * 日本語
     * 起動がバインドしたソケットが、まだそのパスにあるものと同じかどうか — 最初に 1 回読むのではなく、
     * 「判定を下す場所で」読む。開始ベースについての目標状態の判定が「今回の」サーバーについてのもので
     * あるのは、スタンプしたソケットが変わらず生き残っている間だけであり、下のループは両方のベースの試行、
     * 再試行、15 秒の安全帯にまたがる: そのすべての前に取ったスナップショットは、何かを信用する時点では
     * 古くなっている。そのため、回収の途中で生きたソケットを別名に移し、代わりに信用されうる占有物を
     * 置いた生存者が検査を通過し、置き換え物の判定が信用され — そして削除されていた。以前の「巻き上げ
     * （hoist）」の正当化（「このループが信用した kill はソケットを削除し、その削除はこの回収自身のもの」）は
     * 巻き上げを必要としない: 各ベースの判定はそのベースの削除の「前に」評価されるので、ここでの読み取りが
     * この回収自身の削除を読み違えることはあり得ない。残る穴は、この読み取りとその後の削除の間の rename で
     * ある — 入口ガードが文書化しているのと同じ間隔で、理由も同じ: Node は `*at()` システムコールを公開しない。
     */
    const stampedSocketAlive = (): boolean => {
      if (socketStamp === undefined || uid === undefined) return false;
      try {
        return isStampedSocket(
          lstatSync(join(startBase, `tmux-${uid}`, server)),
        );
      } catch {
        return false;
      }
    };
    // Untrimmed, matching tmux (a padded value is used verbatim). Same
    // candidate set as before: tmux takes the first USABLE base.
    // 日本語: トリムしない。tmux と合わせる（空白付きの値もそのまま使われる）。候補の集合は以前と同じ:
    // tmux は最初に「使える」ベースを取る。
    const envBase = process.env['TMUX_TMPDIR'];
    // De-duplicated by the directory a kill would actually REACH, not by the
    // raw string — the rule cleanup.ts's sweep already states for its own
    // scan. `/tmp/`, `/tmp/.` and a TMUX_TMPDIR symlinked to /tmp are
    // different strings naming one base, and visiting it twice matters now
    // that identity is read at verdict time: the first visit credits and
    // unlinks, and the second would read the socket it just removed as a
    // swap and warn about an orphan it had itself reaped.
    // 日本語: 生の文字列ではなく、kill が実際に「到達する」ディレクトリで重複除去する — cleanup.ts の掃除が
    // 自身の走査についてすでに定めている規則。`/tmp/`、`/tmp/.`、/tmp へのシンボリックリンクである
    // TMUX_TMPDIR は、1 つのベースを指す別々の文字列であり、識別情報を判定時に読むようになった今は 2 回
    // 訪れることが問題になる: 1 回目は信用して削除し、2 回目はたった今自分が削除したソケットを差し替えと
    // 読んで、自分で回収した孤児について警告してしまう。
    const candidateBases: string[] = [];
    const seenBases = new Set<string>();
    for (const base of [envBase || '/tmp', '/tmp']) {
      let key = base;
      try {
        key = realpathSync(base);
      } catch {
        // Unresolvable: the raw path is a fine key, and a base that cannot
        // be resolved is not one another candidate silently aliases.
        // 日本語: 解決できない: 生のパスで十分なキーになり、解決できないベースが別の候補の別名に黙ってなることはない。
      }
      if (seenBases.has(key)) continue;
      seenBases.add(key);
      candidateBases.push(base);
    }
    for (const base of candidateBases) {
      // The kill below addresses the socket by NAME, and tmux connects to
      // whatever that name resolves to at connect() time. The captured
      // command is untrusted code running under this uid — that is what a
      // review captures — and it knows this path from `$TMUX`; a symlink or
      // a HARD LINK planted there points the pinned kill at another server,
      // and `kill-server` destroys THAT one with exit 0 while
      // `confirmedDead` credits the success globally and nothing warns.
      // Measured on 3.4: a two-link socket entry killed the server on the
      // other end of the link. That is the PR's headline premise — a capture
      // cannot kill the user's own sessions — failing, so the entry is
      // inspected before anything connects to it, the same three shapes the
      // sibling sweep in cleanup.ts rejects. The residual rename race
      // between this lstat and tmux's connect() has no portable close (Node
      // exposes no `*at()` syscalls); what closes here is the case of no
      // check at all.
      //
      // 日本語
      // 下の kill はソケットを「名前で」指定し、tmux は connect() の時点でその名前が解決されるものに接続する。
      // 取得対象のコマンドはこの uid の下で動く信頼できないコード — レビューが取得するのはそういうもの —
      // であり、`$TMUX` からこのパスを知っている。そこに仕込まれたシンボリックリンクや「ハードリンク」は、
      // 固定した kill を別のサーバーに向け、`kill-server` はそちらを終了コード 0 で破壊し、`confirmedDead` は
      // その成功を全体として信用し、何も警告しない。3.4 で計測: リンク数 2 のソケットエントリが、リンクの
      // 向こう側のサーバーを殺した。それはこの PR の看板となる前提 — 取得はユーザー自身のセッションを殺せない —
      // の破綻なので、何かが接続する前にエントリを検査する。cleanup.ts の兄弟の掃除が拒否するのと同じ 3 つの
      // 形である。この lstat と tmux の connect() の間に残る rename の競合には移植性のある塞ぎ方が無い（Node は
      // `*at()` システムコールを公開しない）。ここで塞ぐのは「まったく検査しない」ケースである。
      let planted = false;
      if (uid !== undefined) {
        try {
          const entry = lstatSync(join(base, `tmux-${uid}`, server));
          planted =
            // The two shapes that REDIRECT a connect: tmux follows a
            // symlink to its target, and connect(2) is inode-addressed, so
            // a hard link reaches the foreign server race-free. A
            // non-socket entry is not among them — connect fails ENOTSOCK
            // and kills nothing — which is why this rule is narrower than
            // the sweep's: that one also UNLINKS entries it did not
            // create, and has to know a tmux socket from a stranger's
            // file. Here the path carries this run's own unique name.
            // 日本語: connect を「リダイレクト」する 2 つの形: tmux はシンボリックリンクをリンク先へ辿り、
            // connect(2) は inode 指定なので、ハードリンクは競合なしに他所のサーバーに届く。ソケットでない
            // エントリはここに含まれない — connect は ENOTSOCK で失敗し何も殺さない — ので、この規則は
            // 掃除のものより狭い: あちらは自分が作っていないエントリを「削除」もするので、tmux のソケットと
            // 他人のファイルを見分ける必要がある。ここのパスはこの実行固有の名前を持っている。
            entry.isSymbolicLink() ||
            // A tmux-created socket has exactly one link, so more is never
            // this run's own.
            // 日本語: tmux が作るソケットのリンク数はちょうど 1 なので、それより多ければ決してこの実行のものではない。
            entry.nlink > 1 ||
            // With NO stamp this run has nothing to compare on ANY base —
            // an entry at its unique name cannot be shown to be its own,
            // so it is not connected to. Reachable without a race (the
            // stamp capture documents both states: a start that bound
            // under the other base, or a stamp lstat that failed after a
            // successful start); gating the fails-closed on the start base
            // left the untried cell in the 2x2 (no stamp × another base),
            // and a plain foreign socket bound at this run's name under
            // /tmp took the pinned kill and destroyed the user's own
            // server — exit 0, no WARNING (measured). Keyed on the STANDING
            // entry only: an unstamped run with nothing at the path throws
            // at the lstat above and proceeds in silence, which is the
            // shape the unstamped-success pins cover.
            // 日本語: スタンプが「無い」なら、この実行には「どの」ベースでも比較対象が無い — 固有の名前にある
            // エントリが自分のものだと示せないので、接続しない。競合なしでも到達しうる（スタンプ取得側が両方の
            // 状態を文書化している: もう一方のベースにバインドした起動、または起動成功後のスタンプ用 lstat の
            // 失敗）。fail closed を開始ベースに限定していた頃は、2x2 の表の未検討のマス（スタンプなし ×
            // 別のベース）が残り、/tmp 配下でこの実行の名前にバインドされた素の他所のソケットが、固定した kill を
            // 受けてユーザー自身のサーバーを破壊した — 終了コード 0、WARNING なし（計測済み）。「存在している」
            // エントリにのみ適用する: スタンプなしの実行でパスに何も無ければ、上の lstat が例外を投げて黙って
            // 進む。それはスタンプなし成功のテストがカバーする形である。
            socketStamp === undefined ||
            // Identity only on the base the stamp was taken under: the
            // server binds ONE socket, and only there does a differing
            // inode mean the entry was swapped rather than that this base
            // never held it.
            // 日本語: 識別情報の比較は、スタンプを取ったベースでのみ行う: サーバーがバインドするソケットは
            // 1 つだけであり、そこでだけ、inode の違いが「このベースは一度も保持していなかった」ではなく
            // 「エントリが差し替えられた」を意味する。
            (resolve(base) === startBase && !isStampedSocket(entry)) ||
            // A stamp PROVES the bind happened on the start base — the same
            // fact `confirmedDead` already leans on. So on any OTHER base a
            // socket at this run's unique name cannot be ours, and the kill
            // must not connect to it: without this the identity arm above
            // was gated on the start base and a plain foreign socket
            // renamed onto the name under /tmp passed the symlink/nlink
            // tests and took the pinned kill (measured: the user's own
            // server destroyed, exit 0, no WARNING). Uses only the run's own
            // stamp, no forgeable identity signal.
            // 日本語: スタンプは、バインドが開始ベースで起きたことを「証明する」— `confirmedDead` がすでに
            // 頼っているのと同じ事実。したがって「それ以外の」ベースでは、この実行の固有名にあるソケットは
            // 自分のものではあり得ず、kill はそれに接続してはならない: これが無いと、上の識別情報の条件は
            // 開始ベースに限定されていたので、/tmp 配下でその名前に rename された素の他所のソケットが
            // symlink/nlink の検査を通過して固定した kill を受けた（計測: ユーザー自身のサーバーが破壊され、
            // 終了コード 0、WARNING なし）。使うのはこの実行自身のスタンプだけで、偽造できる識別信号は使わない。
            resolve(base) !== startBase;
        } catch {
          // Absent or unstattable: there is nothing planted to connect
          // through, and the kill's own goal-state wordings already answer
          // for this base.
          // 日本語: 存在しない、または stat できない: 経由して接続されうる仕込みは無く、このベースについては
          // kill 自身の目標状態の文言がすでに答えている。
        }
      }
      if (planted) {
        // Never killed, and never unlinked either — the entry may BE the
        // user's own socket, reached through a link. Doubt stays visible:
        // this run's server may still be standing behind the real path.
        // 日本語: kill もせず、削除もしない — そのエントリはリンク経由で到達したユーザー自身のソケット
        // そのものかもしれない。疑いは見える形で残す: この実行のサーバーは本当のパスの向こうでまだ
        // 立っているかもしれない。
        plantedEntry = true;
        unconfirmed = true;
        continue;
      }
      let baseDead = false;
      for (let attempt = 0; attempt < 2 && !baseDead; attempt++) {
        // Back-to-back, the second attempt was a copy of the first: under fd
        // exhaustion — the condition the comment above names, and the one
        // that makes the CLIENT fail rather than the server — both threw
        // EMFILE in the same microsecond and the retry bought nothing
        // (probe-verified). A pause cannot conjure a descriptor on its own,
        // but it is the only thing that lets one this process is releasing
        // elsewhere land before the last attempt. Synchronous by necessity:
        // reap() runs from `finally` and from a signal handler, neither of
        // which can await.
        //
        // 日本語
        // 連続して実行すると、2 回目の試行は 1 回目のコピーにすぎなかった: fd 枯渇 — 上のコメントが挙げる
        // 状況で、サーバーではなく「クライアント」を失敗させるもの — の下では、両方が同じマイクロ秒に
        // EMFILE を投げ、再試行は何も得られなかった（プローブで検証）。間を置いてもディスクリプタが勝手に
        // 湧くわけではないが、このプロセスが他所で解放しつつあるものを最後の試行の前に間に合わせられる
        // 唯一の手段である。必然的に同期: reap() は `finally` とシグナルハンドラから実行され、どちらも
        // await できない。
        // 【補足】Atomics.wait は SharedArrayBuffer 上で指定ミリ秒ブロックする、JS で同期的に sleep する
        // 数少ない手段（イベントループを止める点に注意）。
        if (attempt > 0) {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          } catch {
            // Blocking waits are disallowed on some hosts; the retry still
            // happens, just without the pause.
            // 日本語: 一部のホストではブロッキング待機が禁止されている。その場合も間を置かずに再試行は行う。
          }
        }
        // A kill pinned at an UNUSABLE base can only reach the fallback
        // (/tmp): sample the stamped identity BEFORE the kill, or the
        // /gone→/tmp shape kills this run's own server on the first visit
        // and WARNs about the orphan it just reaped — the second visit's
        // goal-state read of the start base finds the stamped socket gone
        // because tmux unlinked it when that first kill's exit-0 killed
        // the server ("tmux does not always unlink"; when it does, only
        // the moment before the connect still names whose answer this
        // was). false covers the rest conservatively: no stamp means
        // nothing to weigh, a usable base means no fallback happened, and
        // a stamp already gone is the swap the WARNING exists for.
        //
        // 日本語
        // 「使えない」ベースに固定した kill は、フォールバック先（/tmp）にしか届かない: kill の「前に」
        // スタンプした識別情報をサンプルしておかないと、/gone→/tmp の形では最初の訪問でこの実行自身の
        // サーバーを殺し、たった今回収した孤児について WARN してしまう — 2 回目の訪問で開始ベースの目標状態を
        // 読むと、スタンプしたソケットが消えている。最初の kill の終了コード 0 がサーバーを殺したときに tmux が
        // それを削除したからだ（「tmux は常に削除するとは限らない」が、削除した場合、それが誰の答えだったかを
        // まだ示せるのは connect の直前の瞬間だけ）。それ以外は保守的に false とする: スタンプが無ければ
        // 比べるものが無く、使えるベースならフォールバックは起きておらず、すでに消えたスタンプは WARNING が
        // 対象とする差し替えである。
        const stampedAliveAtFallbackKill =
          socketStamp !== undefined && !baseIsUsable(base)
            ? stampedSocketAlive()
            : false;
        try {
          tmux(plan.kill, { ...process.env, TMUX_TMPDIR: base });
          // WHERE THE CLIENT LOOKED, not where it was aimed. `-L` pins the
          // base in the environment; it does not bind tmux to it, and an
          // unusable base sends the client to /tmp — the same divergence
          // the catch branch below defends against with
          // verdictExaminedBase, which this success path had no equivalent
          // of. A base destroyed mid-window therefore sends this kill to
          // /tmp, where a sacrificial server bound at this run's unique
          // name answers exit 0; crediting that silenced the WARNING over
          // this run's own still-live server. An exit 0 from a base the
          // client could not have examined establishes nothing HERE, so it
          // does not end this base's attempts either — it leaves the doubt
          // that the WARNING is for. Only with a stamp: without one the
          // bind site is unknown, a fallback kill that succeeded killed
          // whatever was actually there, and there is nothing better to
          // weigh it against.
          //
          // 日本語
          // クライアントが「狙った」場所ではなく「見た」場所で考える。`-L` は環境でベースを固定するが、tmux を
          // そこに縛り付けはせず、使えないベースだとクライアントは /tmp に行く — 下の catch 分岐が
          // verdictExaminedBase で防いでいるのと同じ食い違いで、この成功経路にはそれに相当するものが
          // 無かった。したがって窓の途中で破壊されたベースは、この kill を /tmp に送り、そこでこの実行の固有名に
          // バインドされた身代わりのサーバーが終了コード 0 で答える。それを信用すると、この実行自身のまだ
          // 生きているサーバーについての WARNING が黙らされていた。クライアントが調べられたはずのないベースから
          // の終了コード 0 は、「ここ」については何も立証しないので、このベースの試行も終わらせない — WARNING が
          // 扱うべき疑いを残す。スタンプがある場合だけ: スタンプが無ければバインド場所は不明で、成功した
          // フォールバックの kill は実際にそこにあったものを殺したのであり、比べるべきより良いものは無い。
          if (
            socketStamp !== undefined &&
            resolve(base) === startBase &&
            !baseIsUsable(base)
          ) {
            killBaseUnusable = true;
            break;
          }
          baseDead = true;
          // Death established GLOBALLY only where this kill CAN have reached
          // this run's server. The name is unique to this run, but uniqueness
          // is not exclusivity under this file's threat model: the captured
          // command reads the name from `$TMUX` and can bind a sacrificial
          // server at that name under the OTHER candidate base, whose exit-0
          // kill then vouched for a server it never touched and silenced the
          // orphan WARNING for the real one. A present stamp PROVES the bind
          // happened on the start base, so a success anywhere else cannot be
          // ours; with no stamp the bind site is unknown and any base's
          // success is the best evidence there is — which is the fallback
          // shape this inference was written for. The third arm is the
          // fallback kill that the stamp sample sized up: the client had
          // nowhere but /tmp to look, and the sampled stamp proves the
          // answering server at this run's unique name was this run's own
          // — the sacrificial shape the stamp exists for cannot pass it,
          // because its arrival IS the stamped socket going away.
          //
          // 日本語
          // 死亡を「全体として」確定するのは、この kill がこの実行のサーバーに到達し「得た」場合だけ。名前は
          // この実行に固有だが、このファイルの脅威モデルの下では固有性は排他性ではない: 取得対象のコマンドは
          // `$TMUX` から名前を読み、「もう一方の」候補ベースでその名前に身代わりのサーバーをバインドでき、
          // その終了コード 0 の kill は、触れてもいないサーバーを保証して、本物についての孤児 WARNING を
          // 黙らせていた。スタンプがあればバインドが開始ベースで起きたことの証明になるので、他の場所での
          // 成功は自分のものではあり得ない。スタンプが無ければバインド場所は不明で、どのベースの成功も
          // 手元にある最良の証拠である — この推論が想定していたフォールバックの形。3 つ目の条件は、スタンプの
          // サンプルで見極めたフォールバックの kill: クライアントには /tmp 以外に見る場所が無く、サンプルした
          // スタンプは、この実行の固有名で応答したサーバーがこの実行自身のものだったことを証明する —
          // スタンプが対象とする身代わりの形はこれを通過できない。それが来ること自体が、スタンプした
          // ソケットが消えることだからだ。
          if (
            resolve(base) === startBase ||
            socketStamp === undefined ||
            stampedAliveAtFallbackKill
          ) {
            confirmedDead = true;
          }
        } catch (e) {
          // A spawn that never ran says nothing about the server: the
          // WARNING has to separate "tmux told us it failed" from "we could
          // not run tmux at all", or an operator reads a wedged server where
          // the real problem is this process's fd table.
          // 日本語: 一度も実行されなかった spawn は、サーバーについて何も語らない: WARNING は「tmux が失敗を
          // 伝えた」と「tmux をまったく実行できなかった」を分けなければならない。さもないとオペレーターは、
          // 本当の問題がこのプロセスの fd テーブルなのに、固まったサーバーを読み取ってしまう。
          const code = (e as NodeJS.ErrnoException).code;
          if (code === 'EMFILE' || code === 'ENFILE' || code === 'EAGAIN') {
            killSpawnFailed = true;
          }
          // A kill failing because there was nothing to kill is the goal
          // state — in every wording tmux uses for it, including the
          // socket-directory-never-created one a start that failed before the
          // socket existed produces (measured with a mode-0555 TMUX_TMPDIR:
          // both attempts answered `couldn't create directory …` and the
          // one-wording test printed a false orphan WARNING).
          // 日本語: 殺すものが無かったために失敗した kill は目標状態である — tmux がそれに使うあらゆる文言で。
          // ソケットが存在する前に失敗した起動が生む「ソケットディレクトリが一度も作られなかった」文言も含む
          // （モード 0555 の TMUX_TMPDIR で計測: 両方の試行が `couldn't create directory …` と答え、文言を
          // 1 つしか見ない判定は偽の孤児 WARNING を出していた）。
          const stderrText = String((e as { stderr?: unknown }).stderr ?? '');
          // ...but a goal-state wording establishes death only about the
          // base the client EXAMINED. Two shapes examine nothing here: a
          // base destroyed mid-window sends the client to /tmp, whose path
          // the wording then names while the kill was pinned elsewhere
          // (probe-verified on 3.4 — the live server under the destroyed
          // base read as reaped: no WARNING, and invisible to the sweep
          // once the socket dir went with the base); and a base that HELD
          // the server at start answers `couldn't create directory` once
          // destroyed mid-window — the client never looked, and the
          // server may still be alive. The same wording stays honest
          // where the server started under the OTHER base: that base
          // never held it — nor did one whose start THREW before binding
          // a socket: there the directory never existed, so the wording
          // is admitted on the start base under that flag (without it a
          // false orphan WARNING printed for a server that never existed).
          // A BELT-CUT start is the exception to the exception: it throws
          // too, but with the server possibly forked and its socket bound
          // (the shape documented at the start call), so the directory may
          // well have existed and the wording reads as "destroyed
          // mid-window" again — not credited, the same conflation the
          // ENOENT class below is excluded for.
          //
          // The ENOENT class establishes death only where start never bound
          // a socket: once stamped, it means the stamped socket was removed
          // mid-window — possibly with a live server behind it (probed: rm
          // the file under a running server and kill answers exactly this),
          // so it is never credited once stamped, on any base. And on the
          // START base, every goal-state wording is only as trustworthy as
          // the stamped socket's identity: a base destroyed and recreated
          // mid-window can answer about a socket this run never owned, and
          // the live server behind the destroyed one would read as dead.
          //
          // 日本語
          // …ただし目標状態の文言が死亡を立証するのは、クライアントが「調べた」ベースについてだけ。ここで何も
          // 調べない形が 2 つある: 窓の途中で破壊されたベースはクライアントを /tmp に送り、kill は別の場所に
          // 固定されていたのに文言はそのパスを名指しする（3.4 でプローブ検証 — 破壊されたベース配下の生きた
          // サーバーが回収済みと読まれた: WARNING なし、そしてソケットディレクトリがベースと共に消えた後は
          // 掃除からも見えない）。そして起動時にサーバーを「保持していた」ベースは、窓の途中で破壊されると
          // `couldn't create directory` と答える — クライアントは一度も見ておらず、サーバーはまだ生きているかも
          // しれない。サーバーが「もう一方の」ベースで起動した場合は、同じ文言は正直なままである: そのベースは
          // 一度もサーバーを保持していない — ソケットをバインドする前に起動が「例外を投げた」ベースも同様: そこでは
          // ディレクトリは一度も存在しなかったので、そのフラグの下では開始ベースでも文言を受け入れる（それが無いと、
          // 存在しなかったサーバーについて偽の孤児 WARNING が出ていた）。「安全帯で打ち切られた」起動は例外の
          // 例外: それも例外を投げるが、サーバーは fork 済みでソケットもバインド済みかもしれない（起動呼び出しで
          // 文書化している形）ので、ディレクトリは十分存在し得て、文言は再び「窓の途中で破壊された」と読まれる —
          // 信用しない。下の ENOENT 類が除外されるのと同じ混同である。
          //
          // ENOENT 類が死亡を立証するのは、起動がソケットを一度もバインドしなかった場合だけ: スタンプ済みなら、
          // それはスタンプしたソケットが窓の途中で削除されたことを意味する — 背後で生きたサーバーがいる可能性も
          // ある（プローブ済み: 実行中のサーバーの下でファイルを rm すると、kill はまさにこれを答える）ので、
          // スタンプ済みなら、どのベースでも決して信用しない。そして「開始」ベースでは、どの目標状態の文言も
          // スタンプしたソケットの識別情報と同程度にしか信用できない: 窓の途中で破壊・再作成されたベースは、
          // この実行が所有したことのないソケットについて答えうるし、破壊された方の背後の生きたサーバーは
          // 死んだと読まれてしまう。
          const onStartBase = resolve(base) === startBase;
          // The ENOENT class is NOT credited, on any base, under any flag.
          // It says the socket path was gone at look time and nothing more,
          // and every proxy for "so the server never existed" has turned out
          // to be a different question: an absent stamp is also absent when
          // the stamp failed after a successful start, and `startThrew` is
          // also set for a belt-cut start that threw with the server already
          // forked and its socket bound (the shape this file documents at
          // the start call). Both were tried here and both conflated. On a
          // real tmux, `rm` of a live server's socket answers this exact
          // wording while `kill -0` shows the server alive — and the
          // captured command, untrusted same-uid code, is the thing that
          // removes it. So the wording buys doubt, not death; the run says
          // so out loud rather than exiting 0 over an orphan that neither
          // `-L` nor the readdir sweep can reach any more.
          //
          // 日本語
          // ENOENT 類は、どのベースでも、どのフラグの下でも信用「しない」。それが言うのは「見た時点でソケット
          // パスが無かった」ことだけで、「だからサーバーは存在しなかった」の代理指標はどれも、結局は別の問いだと
          // 判明した: スタンプが無いのは起動成功後にスタンプ取得が失敗した場合も同じであり、`startThrew` は
          // サーバーがすでに fork されソケットもバインド済みのまま例外を投げた、安全帯で打ち切られた起動でも
          // 設定される（このファイルが起動呼び出しで文書化している形）。両方ともここで試され、両方とも混同した。
          // 本物の tmux では、生きたサーバーのソケットを `rm` すると、`kill -0` がサーバーの生存を示すのに、
          // まさにこの文言が返る — そしてそれを削除するのは、信頼できない同一 uid のコードである取得対象の
          // コマンドである。したがってこの文言が買うのは死亡ではなく疑いであり、`-L` でも readdir の掃除でも
          // もう到達できない孤児の上で終了コード 0 にするのではなく、実行はそれを口に出して伝える。
          // 【補足】まとめると baseDead が true になる条件は: (1) 「殺すものが無い」系の文言である、
          // (2) クライアントが実際にこのベースを調べた、(3) 開始ベースでの「ディレクトリ未作成」文言を
          // 信用できない状況ではない、(4) 開始ベースでスタンプしたソケットが差し替わっていない。
          baseDead =
            isNothingToKill(stderrText) &&
            verdictExaminedBase(stderrText, base) &&
            !(
              isSocketDirNeverCreated(stderrText) &&
              onStartBase &&
              (!startThrew || startBeltCut)
            ) &&
            !(
              onStartBase &&
              socketStamp !== undefined &&
              !stampedSocketAlive()
            );
          // ...and NOT for a refusal the client made before it looked. Those
          // two wordings were briefly folded into isNothingToKill, which made
          // a LIVE server read as reaped: no WARNING, exit 0, and its socket
          // unlinked under both bases — unreachable forever (probe-verified
          // by making the socket dir non-0700 after the start).
          // 日本語: …そしてクライアントが「見る前に」行った拒否については別扱い。その 2 つの文言は一時期
          // isNothingToKill に畳み込まれており、そのせいで「生きている」サーバーが回収済みと読まれた:
          // WARNING なし、終了コード 0、両方のベースでソケットが削除され — 二度と到達できない（起動後に
          // ソケットディレクトリを 0700 以外にしてプローブ検証）。
          if (isSocketDirUnusable(stderrText)) killDirUnusable = true;
        }
      }
      if (!baseDead) {
        // A kill that threw establishes nothing about this base — the server
        // may be alive under it — so nothing of its is unlinked.
        // 日本語: 例外を投げた kill はこのベースについて何も立証しない — その下でサーバーが生きているかも
        // しれない — ので、このベースのものは何も削除しない。
        unconfirmed = true;
        continue;
      }
      if (uid !== undefined) {
        try {
          // tmux does not always unlink the socket of a killed server; a
          // review that captures often would litter the socket dir with dead
          // ones. tmux resolves that dir from TMUX_TMPDIR, falling back to
          // /tmp — it does NOT consult TMPDIR, so neither do we. ONLY the
          // base this kill answered about: the goal-state verdict that
          // authorizes the removal is base-scoped, and removing a socket
          // under a base the kill never established death on is exactly what
          // orphaned a live server under the other one.
          // 日本語: tmux は kill されたサーバーのソケットを常に削除するとは限らない。頻繁に取得するレビューは
          // ソケットディレクトリを死んだソケットで散らかしてしまう。tmux はそのディレクトリを TMUX_TMPDIR から
          // 解決し、/tmp にフォールバックする — TMPDIR は参照「しない」ので、こちらも参照しない。削除するのは
          // この kill が答えたベース「だけ」: 削除を許可する目標状態の判定はベース単位であり、kill が死亡を
          // 立証していないベースのソケットを削除することこそが、もう一方のベース配下の生きたサーバーを
          // 孤児にしていた原因だった。
          rmSync(join(base, `tmux-${uid}`, server), { force: true });
        } catch {
          // Litter is cosmetic; never let cleanup mask the capture's result.
          // 日本語: 散らかりは見た目だけの問題。後片付けで取得の結果を覆い隠してはならない。
        }
      }
    }
    if (unconfirmed && !confirmedDead) {
      // A presumed-alive private server is never a silent outcome: the
      // holder keeps it up for up to three hours, and the briefs encourage many
      // captures per review — orphans would accumulate invisibly. Doubt
      // stays quiet only when a kill SUCCEEDED: the server name is unique
      // to this run, so that death is global and outranks a verdict that
      // could not be placed.
      // SAFE, like refuse()'s writes: process.stderr.write throws
      // synchronously on a closed fd, and reap() runs BOTH from the finally
      // (where a throw turns the exit-3 refusal into an exit-1 stack trace
      // and skips the sentinel cleanup below it) and from onSignal (where it
      // becomes an uncaughtException — exit 1 instead of 128+sig, the
      // re-raise never reached, and this very warning lost).
      //
      // 日本語
      // 生きていると推定される専用サーバーは、決して黙った結果にしない: ホルダーはそれを最大 3 時間
      // 維持し、ブリーフは 1 回のレビューで多数の取得を推奨する — 孤児は見えないまま積み上がってしまう。
      // 疑いを黙らせてよいのは、ある kill が「成功した」場合だけ: サーバー名はこの実行に固有なので、
      // その死亡は全体に及び、位置付けられなかった判定より優先する。
      // refuse() の書き込みと同じく SAFE 版を使う: process.stderr.write は閉じた fd で同期的に例外を投げ、
      // reap() は finally（そこでの例外は exit 3 の拒否を exit 1 のスタックトレースに変え、その下の番兵の
      // 後片付けを飛ばす）と onSignal（そこでは uncaughtException になる — 128+sig ではなく exit 1、
      // 再送出に到達せず、この警告自体も失われる）の「両方」から実行される。
      writeStderrLineSafe(
        // The lead clause has to match what happened: a refused connect is
        // not a kill that failed, and an operator told "failed twice" would
        // go looking for a wedged server instead of a planted entry.
        // 日本語: 冒頭の句は実際に起きたことと一致しなければならない: 拒否した接続は失敗した kill ではなく、
        // 「2 回失敗した」と伝えられたオペレーターは、仕込まれたエントリではなく固まったサーバーを探しに行く。
        `capture-tui: WARNING — ${
          killBaseUnusable
            ? 'the reap could not reach the base this run started under'
            : plantedEntry
              ? 'the reap refused to connect'
              : 'kill-server failed twice'
        }${
          killBaseUnusable
            ? ' (the socket base this run started under is no longer usable, ' +
              'so the pinned kill fell back to /tmp and can say nothing ' +
              'about the base this run bound under)'
            : plantedEntry
              ? " (the socket entry was not this capture's own plain socket " +
                '— a symlink, a hard link or a non-socket stood at its path, ' +
                'so the kill was NOT attempted: connecting would have reached ' +
                'whatever that entry resolves to)'
              : killSpawnFailed
                ? ' (this process could not spawn tmux at all — fd ' +
                  'exhaustion, not a wedged server)'
                : killDirUnusable
                  ? ' (tmux refused before reaching the socket directory — ' +
                    'its permissions or type, not the server)'
                  : ''
        }; the private tmux server ${server} may still be running ` +
          // WITH the base override, mirroring cleanup's manual-reap note:
          // a bare `-L` re-resolves the socket directory from the invoking
          // environment, so on the very hosts this WARNING can appear — a
          // non-/tmp, possibly since-unusable base — the unadorned command
          // answers 'no server running' and reads as "already gone" while
          // the orphan runs out its window. Single-quoted, never
          // JSON.stringify: a base carrying $ or a backtick expands at
          // paste time and resolves the wrong base.
          // 日本語: cleanup の手動回収の注記にならい、ベースの上書き「付き」で示す: 素の `-L` は呼び出し側の
          // 環境からソケットディレクトリを再解決するので、まさにこの WARNING が出うるホスト — /tmp 以外の、
          // 場合によってはその後使えなくなったベース — では、飾りのないコマンドは「no server running」と答え、
          // 孤児が窓を使い切る間「もう消えている」と読まれてしまう。JSON.stringify ではなく必ずシングル
          // クォートで囲む: $ やバッククォートを含むベースは、貼り付け時に展開されて誤ったベースに解決される。
          // 【補足】`replaceAll("'", "'\\''")` はシェルのシングルクォート内で ' をエスケープする定番の書き方。
          `(TMUX_TMPDIR='${startBase.replaceAll("'", "'\\''")}' tmux -L ` +
          `'${server.replaceAll("'", "'\\''")}' kill-server to reap it ` +
          'by hand).',
      );
    }
  };
  // (REAP_SIGNALS is module-level and exported so the signal tests iterate
  // the REAL list — a dropped entry must fail a test, not ship silently.)
  // 日本語: （REAP_SIGNALS はモジュールレベルで export されており、シグナルのテストは「本物の」リストを
  // 反復する — 要素が抜け落ちたらテストが失敗すべきであり、黙って出荷されてはならない。）
  const releaseSignals = (): void => {
    for (const s of REAP_SIGNALS) process.removeListener(s, onSignal);
  };
  // The success tail after the reap is synchronous (freeze render up to its
  // belt, two writes): a signal landing there is QUEUED in libuv's self-pipe,
  // and removing the listeners before that pipe is read swallows it — the
  // process then exits 0 as if nothing happened (measured on the bundled
  // runtime: SIGTERM during a fake render → exit 0, handler never ran).
  // The drain must span one FULL event-loop iteration from ANY phase this
  // tail can resume in: a signal the kernel accepted while spawnSync
  // blocked the loop is dispatched from a LATER poll phase, and each
  // primitive alone can miss it — a 0ms timer resolves in the timers
  // phase, which precedes poll when the tail resumed inside timers; a
  // setImmediate resolves in check, which precedes the NEXT poll when the
  // tail resumed inside poll. Chaining timer → immediate → immediate
  // guarantees at least one poll phase (the one that dispatches the
  // queued handler, which reaps and re-raises) runs before release on
  // every resume point. Measured on CI: the previous two-setImmediate
  // drain still occasionally released before the delivery poll on a
  // loaded runner and the teardown swallowed a SIGTERM the kernel had
  // accepted — the run exited 0 with a success JSON.
  //
  // 日本語
  // 回収後の成功時の後半処理は同期的（安全帯までの freeze 描画、2 回の書き込み）である: そこに着いた
  // シグナルは libuv の self-pipe にキューされ、そのパイプが読まれる前にリスナーを外すとシグナルは
  // 握りつぶされる — プロセスは何も起きなかったかのように終了コード 0 で終わる（同梱ランタイムで計測:
  // 偽の描画中の SIGTERM → exit 0、ハンドラは一度も実行されなかった）。
  // ドレイン（排出）は、この後半処理が再開しうる「どの」フェーズからでも、イベントループの完全な 1 周に
  // わたらなければならない: spawnSync がループをブロックしている間にカーネルが受け付けたシグナルは「後の」
  // poll フェーズからディスパッチされ、各プリミティブ単独ではそれを取りこぼしうる — 0ms のタイマーは timers
  // フェーズで解決し、後半処理が timers 内で再開した場合はそれが poll より先に来る。setImmediate は check
  // フェーズで解決し、後半処理が poll 内で再開した場合は「次の」poll より先に来る。タイマー → immediate →
  // immediate と連鎖させれば、どの再開地点からでも、解放の前に少なくとも 1 回の poll フェーズ（キューされた
  // ハンドラをディスパッチし、回収と再送出を行うもの）が実行されることが保証される。CI で計測: 以前の
  // setImmediate 2 回のドレインは、負荷の高いランナーで時々配信の poll より前に解放し、後片付けがカーネルの
  // 受け付けた SIGTERM を握りつぶした — 実行は成功 JSON 付きで終了コード 0 になった。
  // 【補足】Node.js のイベントループは timers → pending → poll → check → close の各フェーズを順に回る。
  // シグナルハンドラは poll フェーズで実行されるため、その 1 周を確実に通過させてからリスナーを外している。
  const drainSignalsThenRelease = async (): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseSignals();
  };
  // 【補足】シグナルハンドラ。回収 → 番兵削除 → 自分のリスナーを外してシグナルを再送出し、
  // 慣例どおりの終了コード（128+シグナル番号）でプロセスを終了させる。function 宣言なので巻き上げ
  // （hoisting）され、上の releaseSignals から参照できる。
  function onSignal(sig: NodeJS.Signals): void {
    reap();
    // The re-raise below terminates the process WITHOUT unwinding, so the
    // finally holding the only other sentinel cleanup never runs — every
    // signal death left a qwen-capture-ready-* file behind in the system
    // temp dir, and a harness reaping stuck captures produces one per run.
    // Cheap, and the last chance to do it.
    // 日本語: 下の再送出はスタックを巻き戻さずにプロセスを終了させるので、もう 1 つの番兵の後片付けを持つ
    // finally は実行されない — シグナルで死ぬたびにシステムの一時ディレクトリに qwen-capture-ready-* ファイルが
    // 残り、固まった取得を回収するハーネスは実行ごとに 1 つずつ生み出していた。安価で、これが最後の機会である。
    try {
      rmSync(holderReadyPath, { force: true });
    } catch {
      // Litter is cosmetic; the reap above is what matters here.
      // 日本語: 散らかりは見た目だけの問題。ここで重要なのは上の回収である。
    }
    releaseSignals();
    process.kill(process.pid, sig);
  }
  // Capture's cleanup and re-raise must precede hooks like signal-exit.
  // 日本語: 取得の後片付けと再送出は、signal-exit のようなフックより先に実行されなければならない。
  // 【補足】prependListener は既存リスナーより前に登録する（addListener/on は末尾に追加）。
  for (const s of REAP_SIGNALS) process.prependListener(s, onSignal);

  // 【補足】取得結果の状態変数。settledBy は「どう落ち着いたと判断したか」
  // （'until-match' = --until に一致 / 'timeout' = 期限切れ / 'fixed-delay' = settle 時間経過）。
  // `CaptureManifest['settledBy']` はインデックスアクセス型で、マニフェスト型の該当プロパティの型を取り出す。
  let ansText = '';
  let settledBy: CaptureManifest['settledBy'] = 'fixed-delay';
  let readyFailed = false;
  let keysSent: boolean | undefined;
  let matchOverruns = 0;
  // How long the --until poll actually had — see where it is set.
  // 日本語: --until のポーリングに実際に使えた時間 — 設定箇所を参照。
  let untilPolledMs = 0;
  let captureFailed = false;
  try {
    // BEFORE the call: plan.start forks the server in the same client
    // invocation that creates the session, so a start cut by the control
    // belt throws with the server ALREADY UP — exactly the window an
    // after-the-call flag left unreaped (measured orphan shape on loaded
    // runners). kill-server against a server that never came up answers
    // the goal state, so the early flag adds no false warnings.
    // 日本語: 呼び出しの「前に」設定する: plan.start は、セッションを作るのと同じクライアント呼び出しの中で
    // サーバーを fork するので、制御の安全帯で打ち切られた起動は、サーバーが「すでに起動した状態で」
    // 例外を投げる — 呼び出し後に立てるフラグでは、まさにその窓が回収されずに残っていた（負荷の高い
    // ランナーで孤児の形を計測）。起動しなかったサーバーへの kill-server は目標状態を答えるので、早めに
    // 立てても偽の警告は増えない。
    serverStarted = true;
    try {
      tmux(plan.start);
    } catch (e) {
      startThrew = true;
      // A belt kill carries ETIMEDOUT (the freeze path names the same
      // shape); every other throw is tmux, or the spawn, answering.
      // 日本語: 安全帯による kill は ETIMEDOUT を伴う（freeze の経路も同じ形を名指しする）。それ以外の例外は
      // すべて tmux（または spawn）が応答したものである。
      startBeltCut = (e as NodeJS.ErrnoException).code === 'ETIMEDOUT';
      throw e;
    }
    {
      const uidAtStart = process.getuid?.();
      if (uidAtStart !== undefined) {
        try {
          const st = lstatSync(join(startBase, `tmux-${uidAtStart}`, server));
          socketStamp = { ino: st.ino, mode: st.mode, mtimeMs: st.mtimeMs };
        } catch {
          // Start can bind under the OTHER base when the env base turns
          // unusable between the gate and the start; the reap's per-base
          // kills cover that shape, and its doubt is the fail-closed answer.
          // 日本語: ゲートと起動の間に環境ベースが使えなくなると、起動は「もう一方の」ベースでバインドしうる。
          // 回収のベースごとの kill がその形をカバーし、その疑い（WARNING）が fail closed の答えになる。
        }
      }
    }
    // Before ANY key can be sent, wait for the holder's ready sentinel: the
    // pty's INTR fires the instant tmux writes 0x03 — a C-c racing the
    // holder's own `trap : INT` line killed pane, session and server
    // (measured; no in-script ordering can win, so the wait sits out here).
    // Monotonic, never wall: a deadline composed from Date.now() is a
    // hostage to the host clock stepping (NTP sync, VM time drift — the
    // same skew the suite's monotonic discipline names), and a backward
    // step burns the belt in real time while a forward one fires a
    // deadline that never ran. Every deadline and poll comparison in
    // this capture is a difference of two reads, so performance.now()
    // is a drop-in. No epoch escapes: the manifest carries differences,
    // never stamps.
    //
    // 日本語
    // どのキーを送るよりも「前に」、ホルダーの準備完了の番兵を待つ: pty の INTR は tmux が 0x03 を書いた
    // 瞬間に発火する — ホルダー自身の `trap : INT` 行と競合した C-c が、ペイン・セッション・サーバーを
    // 殺した（計測済み。スクリプト内の順序付けではどうやっても勝てないので、待機はここ外側に置く）。
    // 実時間（wall clock）ではなく単調時計（monotonic）を使う: Date.now() から作った期限はホストの時計の
    // ジャンプ（NTP 同期、VM の時刻ずれ — テストスイートの単調時計の規律が挙げるのと同じずれ）の人質になり、
    // 後ろ向きのジャンプは実時間で安全帯を消費し、前向きのジャンプは実際には経過していない期限を発火させる。
    // この取得の期限とポーリングの比較はすべて 2 回の読み取りの差なので、performance.now() でそのまま
    // 置き換えられる。エポック時刻は外に漏れない: マニフェストが持つのは差分だけで、時刻印は持たない。
    // 【補足】番兵ファイルの出現を 25ms 間隔でポーリングし、holderInit.timeoutMs を過ぎたら
    // PaneInitFailed を投げる（下の catch で「capture never started」として拒否される）。
    {
      const holderDeadline = performance.now() + holderInit.timeoutMs;
      while (!existsSync(holderReadyPath)) {
        if (performance.now() >= holderDeadline) {
          throw new PaneInitFailed(
            'the pane never initialized — its holder wrote no ready marker',
          );
        }
        await sleep(25);
      }
    }
    // One deadline covers the ready gate AND the until poll: two separate
    // clocks would let a capture run to 2× --timeout-ms.
    // 日本語: 1 つの期限で ready ゲートと until のポーリングの両方をカバーする: 時計を 2 つにすると、取得が
    // --timeout-ms の 2 倍まで実行されうる。
    // 【補足】--ready: 論理ビュー（折り返し結合・エスケープ除去）を 250ms 間隔でポーリングし、マーカーが
    // 現れるまで待つ。`for (;;)` は無限ループ（Java の `while (true)` と同じ）。
    const deadline = performance.now() + args.timeoutMs;
    if (readyRe) {
      readyFailed = true;
      for (;;) {
        const logical = tmux(plan.captureText);
        const m = testWithBudget(readyRe, logical);
        if (m === 'match') {
          readyFailed = false;
          break;
        }
        if (m === 'overrun') matchOverruns++;
        if (performance.now() >= deadline) break;
        await sleep(250);
      }
    }
    if (args.keys !== undefined && args.keys.length > 0) {
      if (readyFailed) {
        // The UI never reached the state the keys were meant for: typing
        // them anyway would drive an unknown screen. Withhold, and say so.
        // 日本語: UI はキーが想定する状態に一度も達しなかった: それでも入力すると未知の画面を操作することに
        // なる。送信を控え、そのことを伝える。
        keysSent = false;
      } else {
        for (const key of args.keys) {
          tmux(plan.sendKeys(key));
        }
        keysSent = true;
      }
    }
    // 【補足】ここから落ち着き判定と取得。3 通り: ready 失敗（期限切れのまま取得）/ --until あり
    // （マーカー一致まで、または期限まで 250ms 間隔でポーリング）/ どちらでもない（settle-ms 待って取得）。
    if (readyFailed) {
      // The deadline is spent; a late frame is all there is. This is a
      // timeout settle even without --until — the run waited out
      // --timeout-ms, and calling it 'fixed-delay' would misdescribe it.
      // 日本語: 期限は使い切った。あるのは遅れたフレームだけ。--until が無くてもこれはタイムアウトによる
      // 落ち着きである — 実行は --timeout-ms を待ち切っており、'fixed-delay' と呼ぶと誤った説明になる。
      settledBy = 'timeout';
      ansText = tmux(plan.capture);
    } else if (untilRe) {
      // What the marker search ACTUALLY got, for the degradation to report:
      // the ready gate above shares this one deadline, so with --ready given
      // the poll starts with only the remainder.
      // 日本語: マーカー探索が「実際に」使えた時間を、品質低下の報告用に記録する: 上の ready ゲートはこの
      // 1 つの期限を共有しているので、--ready があるとポーリングは残り時間だけで始まる。
      untilPolledMs = Math.max(0, deadline - performance.now());
      // Poll for the settle marker on the LOGICAL view (wraps joined,
      // escapes absent): on the physical frame, a marker spanning a wrap
      // boundary or an SGR attribute change can never match (measured:
      // both miss forever). On timeout, capture anyway and SAY SO — a late
      // frame is degraded evidence, not no evidence. The physical frame is
      // captured in the same poll iteration as its matching logical view,
      // so the `.ans` is the frame the match ruled on, give or take the
      // milliseconds between two capture-pane calls.
      // 日本語: 落ち着きマーカーは「論理」ビュー（折り返しを結合し、エスケープを除いたもの）でポーリングする:
      // 物理フレームでは、折り返し境界や SGR 属性の変化をまたぐマーカーは決して一致しない（計測: どちらも
      // 永遠に不一致）。タイムアウト時もとにかく取得し、そのことを「伝える」— 遅れたフレームは劣化した
      // 証拠であって、証拠なしではない。物理フレームは、それに一致した論理ビューと同じポーリング反復で
      // 取得するので、`.ans` は照合が判定を下したフレームである（2 回の capture-pane 呼び出しの間の数ミリ秒の
      // 差はある）。
      settledBy = 'timeout';
      for (;;) {
        const logical = tmux(plan.captureText);
        const m = testWithBudget(untilRe, logical);
        if (m === 'match') {
          settledBy = 'until-match';
          ansText = tmux(plan.capture);
          break;
        }
        if (m === 'overrun') matchOverruns++;
        if (performance.now() >= deadline) {
          ansText = tmux(plan.capture);
          break;
        }
        await sleep(250);
      }
    } else {
      await sleep(args.settleMs);
      ansText = tmux(plan.capture);
    }
  } catch (e) {
    // tmux failing mid-run (ancient tmux without a flag we use, a command
    // tmux itself refuses, a server that died under us) is an environment
    // that could not produce evidence — the refusal contract, not a stack
    // trace. The finally below still reaps whatever did start.
    // 日本語: 実行途中での tmux の失敗（使っているフラグを持たない古い tmux、tmux 自体が拒否するコマンド、
    // 途中で死んだサーバー）は、証拠を作れなかった環境である — スタックトレースではなく拒否の契約で扱う。
    // 下の finally は、起動したものを引き続き回収する。
    // 【補足】`Error & { stderr?: string }` は交差型。execFileSync の例外は stderr プロパティを持つ。
    // detail には stderr の最終行（無ければ message の 1 行目）を使う。
    const err = e as Error & { stderr?: string };
    const detail =
      (err.stderr ?? '').trim().split('\n').slice(-1)[0] ||
      (err.message ?? String(e)).split('\n')[0];
    captureFailed = true;
    // Same host attribution as the out-prep catch: a spawn-level EMFILE
    // here is the caller's fd table, not tmux, and the reason is
    // machine-read — 'tmux failed mid-capture: spawnSync tmux EMFILE'
    // sent the operator to fix a binary that was never reached. The
    // class cannot be fixture'd without a real fd-exhaustion injector,
    // so the mapping rides on hostStateFor's directly-pinned arms.
    // 日本語: --out 準備の catch と同じホスト帰属: ここでの spawn レベルの EMFILE は呼び出し側の fd テーブルの
    // 問題であって tmux ではなく、理由は機械が読む — 'tmux failed mid-capture: spawnSync tmux EMFILE' は、
    // 一度も到達していないバイナリを直しにオペレーターを向かわせていた。このクラスは本物の fd 枯渇の注入器
    // 無しではテストの仕掛けを作れないので、対応付けは hostStateFor の直接固定された分岐に乗せている。
    const host = hostStateFor((e as NodeJS.ErrnoException).code);
    // WHO failed: the ready gate is a pure existsSync poll after a tmux
    // start that SUCCEEDED, so routing it through this catch blamed tmux
    // for something no tmux invocation did — in a reason a machine reads.
    // 日本語: 「誰が」失敗したか: ready ゲートは、「成功した」tmux 起動の後の純粋な existsSync のポーリングなので、
    // それをこの catch に流すと、どの tmux 呼び出しもしていないことについて tmux を責めていた — 機械が読む理由の中で。
    refuse(
      e instanceof PaneInitFailed
        ? `capture never started: ${detail}`
        : `tmux failed mid-capture: ${host ?? detail}`,
    );
    return;
  } finally {
    // Always, even when the capture threw mid-run: the private server holds
    // every process this capture launched that stayed in its session, and an
    // orphaned TUI outliving the review is the mess this command exists to
    // make impossible. The boundary is the session, not the process tree —
    // see the header on daemonizing commands. A start
    // that threw has no server to reap, and reap() stays silent about it.
    // The reap runs FIRST — releasing the listeners before it left a
    // measured 25ms-to-death window with no listener. Honest limit, also
    // measured: Node cannot dispatch a JS handler while reap()'s synchronous
    // execFileSync blocks (up to 2×15s against a wedged server), so a signal
    // landing in that window only dispatches once the block ends — a kill
    // there reads normal completion, and the no-orphan guarantee is the
    // reap's, not the handler's. The listeners cover the await windows,
    // where dispatch works. On the success path they stay installed through
    // the freeze render below, which can block up to its belt.
    //
    // 日本語
    // 取得が途中で例外を投げた場合も含め、常に実行する: 専用サーバーは、この取得が起動しセッション内に
    // 留まったすべてのプロセスを抱えており、レビューより長生きする孤児の TUI こそ、このコマンドが不可能に
    // するために存在する厄介事である。境界はプロセスツリーではなくセッション — デーモン化するコマンドに
    // ついてはヘッダーを参照。例外を投げた起動には回収すべきサーバーが無く、reap() はそれについて黙っている。
    // 回収は「最初に」行う — 回収前にリスナーを外していた頃は、リスナーの無い 25ms の死の窓が計測されていた。
    // 正直な限界（これも計測済み）: reap() の同期的な execFileSync がブロックしている間（固まったサーバーに
    // 対して最大 2×15 秒）、Node は JS のハンドラをディスパッチできないので、その窓に着いたシグナルは
    // ブロックが終わってから初めてディスパッチされる — そこでの kill は正常完了と読まれ、「孤児を残さない」
    // 保証はハンドラではなく回収が担う。リスナーがカバーするのはディスパッチが機能する await の窓である。
    // 成功経路では、安全帯まで最大ブロックしうる下の freeze 描画の間もリスナーは登録されたままになる。
    reap();
    // The sentinel is plumbing, not evidence — removed on EVERY exit path
    // (a mid-capture refusal after the holder wrote it used to leave it
    // stranded next to where evidence should be, measured).
    // 日本語: 番兵は配管であって証拠ではない — すべての終了経路で削除する（ホルダーがそれを書いた後の
    // 取得途中の拒否では、以前は証拠があるべき場所の隣に置き去りにされていた。計測済み）。
    try {
      rmSync(holderReadyPath, { force: true });
    } catch {
      // Litter is cosmetic.
      // 日本語: 散らかりは見た目だけの問題。
    }
    // Same drain as the success tail: a signal queued while reap() blocked
    // in execFileSync must dispatch to the handler (re-raise) before the
    // listeners go away — bare release read as "it refused on its own"
    // where the harness's kill actually landed.
    // 日本語: 成功時の後半処理と同じドレイン: reap() が execFileSync でブロックしている間にキューされた
    // シグナルは、リスナーが外れる前にハンドラ（再送出）へディスパッチされなければならない — 素の解放だと、
    // 実際にはハーネスの kill が着弾していたのに「自分で拒否した」と読まれていた。
    if (captureFailed) await drainSignalsThenRelease();
  }

  // 【補足】ここから成果物の書き込み段階: .ans → （可能なら）.png → マニフェスト .json の順。
  try {
    writeArtifact(ansPath, ansStamp, ansText);
    // Identity of the bytes THIS run just wrote, for the render stage to
    // pin against. Taken here rather than derived at stage time: by then
    // ansPath may already be the swap.
    // 日本語: 「今回の」実行がたった今書いたバイト列の識別情報。描画段階がこれと突き合わせて固定する。
    // ステージ時に導出するのではなくここで取る: その時点では ansPath はすでに差し替え後かもしれない。
    ansWritten = stampOf(ansPath);
  } catch (e) {
    // The disk can fill (or the target turn hostile) during a long capture
    // window; the same principle as the mkdir guard — refusal contract, not
    // a stack trace. "THIS run's artifacts or nothing": a partial or 0-byte
    // .ans from an interrupted write (measured with a real ENOSPC) must not
    // persist undescribed.
    // 日本語: 長い取得の窓の間にディスクが満杯になる（または対象が敵対的になる）ことはある。mkdir ガードと
    // 同じ原則 — スタックトレースではなく拒否の契約。「今回の実行の成果物か、何も無いか」: 中断された書き込みに
    // よる部分的な、または 0 バイトの .ans（本物の ENOSPC で計測）を、説明なしに残してはならない。
    try {
      // Plain, never recursive: this run wrote a FILE (or nothing); a
      // directory at the path is not ours to delete. And only if the file
      // actually CHANGED: a write that failed at open() truncated nothing,
      // and the previous file — which the clear phase may have deliberately
      // spared as unrelated — must survive the refusal. A partial write
      // does change it, and that truncated .ans left undescribed is the
      // harm this catch exists for.
      // ...and NEVER on a collision: the thing at the path is precisely
      // what this run refused to replace, so removing it would be the
      // data loss the refusal exists to prevent.
      // 日本語: 素の削除のみ、再帰はしない: この実行が書いたのはファイル（または何も無い）であり、パスにある
      // ディレクトリは自分が消してよいものではない。そしてファイルが実際に「変わった」場合だけ: open() で
      // 失敗した書き込みは何も切り詰めておらず、以前のファイル — クリア段階が無関係として意図的に残した
      // かもしれないもの — は拒否後も生き残らなければならない。部分的な書き込みはそれを変えており、その
      // 切り詰められた .ans を説明なしに残すことが、この catch が防ぐ害である。
      // …そして衝突の場合は「決して」削除しない: パスにあるものは、まさにこの実行が置き換えを拒否したもの
      // であり、削除すれば、拒否が防ぐために存在するデータ損失そのものになる。
      if (!(e instanceof ArtifactCollision) && changed(ansPath, ansStamp))
        rmSync(ansPath, { force: true });
    } catch {
      // The refusal reason below is the primary signal either way.
      // 日本語: いずれにせよ、下の拒否理由が主たる信号である。
    }
    await drainSignalsThenRelease();
    refuse(
      `cannot write capture output: ${e instanceof Error ? e.message : String(e)}`,
    );
    return;
  }

  // .ans FIRST, then render: freeze has hung mid-render on this repo's own
  // workflows, and the text evidence must already be on disk when it does.
  // 日本語: .ans を「先に」、それから描画: このリポジトリ自身のワークフローで freeze が描画途中に
  // ハングしたことがあり、そうなったときにはテキストの証拠がすでにディスク上になければならない。
  let png: string | null = null;
  // Identity of the png THIS run landed, for the manifest-failure cleanup to
  // pin against — the same role ansWritten plays for the .ans.
  // 日本語: 「今回の」実行が置いた png の識別情報。マニフェスト失敗時の後片付けがこれと突き合わせる —
  // ansWritten が .ans に対して果たすのと同じ役割。
  let pngWritten: Stamp = untouched;
  // Set when staging finds <out>.ans is no longer the bytes this run wrote —
  // swapped or gone during the render window. The on-disk .ans is then not
  // ours, so it must not be credited as this run's evidence (nor mint the
  // clear-phase signature that would authorize a later run to delete it).
  // 日本語: ステージ時に <out>.ans がもはやこの実行の書いたバイト列ではない — 描画の窓の間に差し替えられた、
  // または消えた — と分かったときに設定する。その場合ディスク上の .ans は自分のものではないので、今回の
  // 証拠として扱ってはならない（後の実行にその削除を許可するクリア段階の署名を作ってもならない）。
  let ansLost = false;
  // Collect every way this capture fell short of "settled png" — the field's
  // contract is that a manifest reader learns WHY the ladder stopped where it
  // did, and a late frame and a failed render can both be true at once.
  // 日本語: この取得が「落ち着いた png」に届かなかった理由をすべて集める — このフィールドの契約は、
  // マニフェストの読み手が「なぜ」証拠の段がそこで止まったかを知ることであり、遅れたフレームと描画失敗が
  // 同時に成り立つこともある。
  const degradations: string[] = [];
  // Probed ONCE and reused: each probe is a fresh 10s-belted spawn, and a
  // wedged freeze paid the belt twice — worse, a stateful binary could
  // answer differently between condition and message.
  // 日本語: 1 回だけプローブして再利用する: 各プローブは 10 秒の安全帯付きの新しい spawn であり、固まった
  // freeze は安全帯を 2 回払っていた — さらに悪いことに、状態を持つバイナリは条件判定とメッセージ作成の間で
  // 異なる答えを返しうる。
  let freezeProbe: ReturnType<typeof probes.freeze>;
  if (readyFailed) {
    degradations.push(
      `--ready never matched within ${args.timeoutMs}ms — ${
        keysSent === false ? 'keys were NOT sent, ' : ''
      }late frame captured`,
    );
    // ...and --until never ran at all. The manifest records `until` and
    // `settledBy: 'timeout'`, which reads as "searched and not found" —
    // measured with the marker present in the pane for the whole run. A
    // reader deciding the marker never appears would be deciding from a
    // search that never happened.
    // 日本語: …そして --until は一度も実行されていない。マニフェストは `until` と `settledBy: 'timeout'` を
    // 記録し、それは「探したが見つからなかった」と読まれる — マーカーが実行中ずっとペインにあった状態で計測。
    // マーカーは現れないと判断する読み手は、行われていない探索に基づいて判断していることになる。
    if (args.until !== undefined) {
      degradations.push(
        `--until was never searched for: the ready gate consumed the budget first`,
      );
    }
  } else if (settledBy === 'timeout') {
    // The window ACTUALLY spent on the marker, not the whole budget: ONE
    // deadline covers the ready gate and the until poll, so with --ready
    // also given the gate consumes part of it and the poll runs for the
    // remainder — reporting the full --timeout-ms overstated the search by
    // up to the entire budget, and a reader deciding "the marker never
    // appears" from that number is deciding from a window that never ran.
    // 日本語: 予算全体ではなく、マーカーに「実際に」費やした窓を報告する: 1 つの期限が ready ゲートと until の
    // ポーリングをカバーしているので、--ready もあるとゲートがその一部を使い、ポーリングは残りの時間だけ
    // 実行される — --timeout-ms 全体を報告すると探索を最大で予算全体分も誇張し、その数字から「マーカーは
    // 現れない」と判断する読み手は、実際には実行されなかった窓に基づいて判断することになる。
    degradations.push(
      `--until never matched within ${untilPolledMs}ms of the ` +
        `${args.timeoutMs}ms budget — late frame captured`,
    );
  }
  if (capturePads) {
    degradations.push(
      // No `tmux ` prefix: tmuxVersion IS the `tmux -V` line ("tmux 3.2a"),
      // so prefixing produced "tmux tmux 3.2a" in the manifest of every
      // capture on a padding host — 3.1-3.2.x, which is what Ubuntu 22.04
      // ships.
      // 日本語: `tmux ` の接頭辞は付けない: tmuxVersion は `tmux -V` の行そのもの（"tmux 3.2a"）なので、
      // 付けると、埋めてしまうホスト — 3.1〜3.2.x、つまり Ubuntu 22.04 が同梱するもの — でのすべての取得の
      // マニフェストに "tmux tmux 3.2a" と出ていた。
      `${tmuxVersion} pads capture-pane -N to the grid allocation and ` +
        `has no -T — trailing spaces were TRIMMED rather than fabricated; ` +
        `a trailing-space or right-edge claim needs tmux 3.3+`,
    );
  }
  if (!versionKnown) {
    degradations.push(
      // tmuxVersion is the raw `tmux -V` stdout and can be EMPTY (an
      // exit-0 probe that printed nothing); leading with it produced a
      // manifest sentence opening on a space.
      // 日本語: tmuxVersion は `tmux -V` の生の標準出力であり、「空」でありうる（何も出力せず終了コード 0 の
      // プローブ）。それを先頭に置くと、空白で始まるマニフェストの文になっていた。
      `${tmuxVersion || 'tmux -V output'} could not be parsed — captured ` +
        `WITHOUT -N, so trailing spaces were TRIMMED rather than risk ` +
        `fabricating grid padding from an unknown tmux; trailing-space, ` +
        `right-edge and column claims carry that caveat`,
    );
  }
  if (captureTrims) {
    degradations.push(
      // The -T remedy is incomplete the way the pad case is: it trims only
      // positions that NEVER held a character — cells written and later
      // erased (CR + EL, the canonical TUI redraw) still capture as
      // trailing spaces on the very versions that take the flag, and the
      // joined marker-matching view carries them mid-line with and without
      // -T (measured on 3.4). No capture-pane flag separates the two, so
      // the caveat is the honest fix.
      // 日本語: -T による対処は、埋め込みのケースと同様に不完全である: 切り詰めるのは一度も文字が置かれなかった
      // 位置だけ — 書かれて後で消されたセル（CR + EL、TUI の典型的な再描画）は、このフラグを持つバージョン
      // でも末尾の空白として取得され、結合したマーカー照合ビューは -T の有無にかかわらず行の途中でそれを
      // 持つ（3.4 で計測）。両者を分ける capture-pane のフラグは無いので、但し書きを付けるのが正直な対処である。
      `${tmuxVersion} trims only never-written trailing positions under ` +
        `-T — cells written and later erased still capture as trailing ` +
        `spaces, and the joined marker view carries them mid-line; ` +
        `trailing-space, right-edge and marker claims carry that caveat`,
    );
  }
  if (matchOverruns > 0) {
    // A budget cutoff is not the same as an absent marker: the match may
    // have been interrupted mid-backtrack, and the field's contract is that
    // a reader learns WHY the settle landed where it did.
    // 日本語: 予算による打ち切りは、マーカーが無いのと同じではない: 照合はバックトラックの途中で中断されたかも
    // しれず、このフィールドの契約は、落ち着きがなぜそこになったかを読み手が知ることである。
    degradations.push(
      `marker matching exceeded its ${MATCH_BUDGET_MS}ms budget ${matchOverruns} time(s) — the marker may be present, its match cut off`,
    );
  }
  if (ansText.trim() === '') {
    // A blank capture — zero bytes or nothing but whitespace — has no pixels
    // worth rendering: freeze fails empty input with a misleading bounds
    // error, and a blank image would be evidence-shaped noise anyway.
    // 日本語: 空の取得 — 0 バイト、または空白だけ — には描画する価値のあるピクセルが無い: freeze は空の入力を
    // 誤解を招く境界エラーで失敗させるし、空白の画像はどのみち証拠の形をしたノイズにすぎない。
    // 【補足】以下の if/else if 連鎖が png の段に進めるかを判定する: 空 → png パスが他人のファイルで占有 →
    // freeze のプローブ失敗 → （すべて通れば）実際の描画。
    degradations.push(
      'pane captured empty — nothing to render, no image produced',
    );
  } else if (pngStamp.existed || occupied(pngPath)) {
    // Something this run did not write occupies the png path — sitting
    // there since the pre-window stamp, or claimed DURING the window, the
    // same mid-window escape writeArtifact's changed() closes for the .ans
    // and the manifest. Rendering would replace it — the same silent
    // destruction the .ans/.json collision refuses over — so the ladder
    // stops at the text rung and says why.
    // 日本語: この実行が書いていない何かが png パスを占有している — 窓の前のスタンプ時からそこにあったか、
    // 窓の「間に」奪われたか。後者は writeArtifact の changed() が .ans とマニフェストについて塞いでいる
    // 窓の途中の抜け道と同じである。描画するとそれを置き換えてしまう — .ans/.json の衝突が拒否するのと同じ
    // 黙った破壊 — ので、証拠の段はテキストの段で止まり、その理由を述べる。
    degradations.push(
      `${pngPath} holds a file this capture did not write — no image ` +
        'rendered; clear it or pick another --out for a png rung',
    );
  } else if ((freezeProbe = probes.freeze()).status !== 'ok') {
    degradations.push(
      freezeProbe.status === 'hung'
        ? freezeProbe.code
          ? isSignalDeathCode(freezeProbe.code)
            ? // A signal death is not "ran and failed": nothing about the
              // binary's usability was answered, and persisting
              // "installed but not usable here" is the environment claim
              // this ladder exists to avoid — see isSignalDeathCode.
              // 日本語: シグナル死は「実行されて失敗した」ではない: バイナリが使えるかについては何も答えられて
              // おらず、「インストール済みだがここでは使えない」と残すのは、この段の仕組みが避けるために存在する
              // 環境についての主張である — isSignalDeathCode 参照。
              `freeze could not be probed (${freezeProbe.code}) — killed ` +
              "by a signal, possibly this run's own termination; nothing " +
              'about its usability was established. .ans text captured, ' +
              'no image rendered'
            : // The SPAWN failed, which says nothing about installation: a
              // false 'not installed' would persist in the manifest as an
              // environment claim this run never established.
              // 日本語: 「起動」が失敗したのであって、インストールについては何も言えない: 誤った「未インストール」は、
              // この実行が一度も立証していない環境の主張としてマニフェストに残ってしまう。
              `freeze could not be probed (${freezeProbe.code}) — ${
                freezeProbe.spawned
                  ? 'it ran and failed, so it is installed but not usable here'
                  : 'it may be installed; this host could not spawn it'
              }. .ans text captured, no image rendered`
          : `freeze did not answer --help within ${probeBudget.timeoutMs}ms — present but wedged; .ans text captured, no image rendered`
        : // Same caveat the tmux refusal carries: execve answers ENOENT for
          // a present-but-unexecable binary too, and nothing in the spawn
          // result separates them. Asserting the one it cannot know is what
          // the tmux side was corrected for.
          // 日本語: tmux の拒否と同じ但し書き: execve は、存在するが実行できないバイナリにも ENOENT を返し、spawn の
          // 結果にはそれらを分けるものが無い。分からない方を断定することこそ、tmux 側で修正された点である。
          'freeze is not installed, or is installed but cannot be executed ' +
            '— .ans text captured, no image rendered',
    );
  } else {
    // stdin MUST be /dev/null: freeze treats a pipe stdin — Node's spawnSync
    // default — as "the input is stdin" and ignores the positional file. A
    // pipe that EOFs promptly produces `ERROR No input` (exit 1); a pipe that
    // stays open hangs freeze indefinitely. Both modes were measured on this
    // machine in one evening — the historical "freeze hangs" incidents on
    // this repo's workflows are this exact shape. The timeout stays as the
    // second belt.
    // BOTH render paths ride per-run nonces: freeze opens whatever names it
    // is given and follows symlinks on INPUT and OUTPUT alike (measured on
    // freeze v0.2.2), and the captured command — the survivor class the
    // kill-plan comment documents — runs while these names are decided.
    // link() stages the INPUT under a name only this run knows, and the
    // isFile() check on the stage pins the bytes this run wrote: link()
    // clones a symlinked ansPath instead of refusing it with ELOOP
    // (measured on Linux), so a symlink swapped in during the probe window
    // would otherwise be staged intact and feed the victim's bytes to the
    // render. rename() lands the OUTPUT: it replaces a symlink planted at
    // pngPath instead of following it out of the --out base.
    // Resolved on the same rule as the probe and the control calls: freeze
    // follows the names it is given and AUTHORS the image this run publishes
    // as evidence, so a cwd-planted `freeze` would author it. An absolute
    // `bin` — the test seam above, and any operator override — is taken as
    // given; only the bare default is looked up. Unresolvable at this point
    // means it went missing between the availability probe and here, which
    // degrades the ladder like any other failed render rather than refusing
    // a capture whose text rung already succeeded.
    //
    // 日本語
    // 標準入力は /dev/null でなければ「ならない」: freeze はパイプの標準入力 — Node の spawnSync の既定 — を
    // 「入力は標準入力」と扱い、位置引数のファイルを無視する。すぐに EOF になるパイプは `ERROR No input`
    // （終了コード 1）を生み、開いたままのパイプは freeze を無期限にハングさせる。どちらのモードもこの
    // マシンで一晩で計測した — このリポジトリのワークフローでの過去の「freeze がハングする」事例はまさにこの形
    // である。タイムアウトは 2 本目の安全帯として残す。
    // 描画の経路は「両方」とも実行ごとのノンスを使う: freeze は与えられた名前を何でも開き、入力でも出力でも
    // シンボリックリンクを辿る（freeze v0.2.2 で計測）。そして取得対象のコマンド — kill 計画のコメントが
    // 文書化する「生存者」クラス — は、これらの名前が決まる間も実行されている。link() は「入力」を、この実行
    // だけが知る名前でステージし、ステージに対する isFile() の検査が、この実行が書いたバイト列に固定する:
    // link() はシンボリックリンクの ansPath を ELOOP で拒否せずに複製する（Linux で計測）ので、そうしないと
    // プローブの窓の間に差し替えられたシンボリックリンクがそのままステージされ、被害者のバイト列を描画に
    // 渡してしまう。rename() は「出力」を置く: pngPath に仕込まれたシンボリックリンクを辿って --out のベースの
    // 外に出るのではなく、それを置き換える。
    // プローブや制御呼び出しと同じ規則で解決する: freeze は与えられた名前を辿り、この実行が証拠として公開する
    // 画像を「作成する」ので、cwd に仕込まれた `freeze` がそれを作成しうる。絶対パスの `bin` — 上のテストの継ぎ目、
    // およびオペレーターによる上書き — はそのまま使い、素の既定値だけを探索する。この時点で解決できないのは、
    // 可用性プローブからここまでの間に消えたということであり、テキストの段がすでに成功した取得を拒否するの
    // ではなく、他の描画失敗と同様に証拠の段を下げる。
    const freezeBin = isAbsolute(freezeRender.bin)
      ? freezeRender.bin
      : resolveOnPath(freezeRender.bin);
    // The OUTPUT stage still ends in `.png`, nonce-bearing and all:
    // freeze v0.2.2 picks its output format FROM the --output
    // extension (`.svg`, `.png`, `.webp` — anything else is SVG), and
    // for one evening every capture on a freeze host landed an SVG at
    // <out>.png, certified `evidence: "png"`, and was refused by the
    // repo's own content-allowlist at publish time. The nonce's job —
    // a name no other run knows — still holds; the suffix is the same
    // string with its format hint restored.
    // 日本語: 出力のステージ名も、ノンス付きのまま `.png` で終わらせる: freeze v0.2.2 は出力形式を --output の
    // 拡張子から選ぶ（`.svg`、`.png`、`.webp` — それ以外は SVG）。ある晩、freeze のあるホストでのすべての取得が
    // <out>.png に SVG を置き、`evidence: "png"` として認証され、公開時にリポジトリ自身の内容許可リストに
    // 拒否された。ノンスの役目 — 他のどの実行も知らない名前 — は保たれたまま、接尾辞は形式のヒントを取り戻した
    // 同じ文字列になっている。
    const renderNonce = randomBytes(6).toString('hex');
    const ansStage = `${ansPath}.render-${renderNonce}`;
    const pngStage = `${pngPath}.render-${renderNonce}.png`;
    let renderInputStaged = false;
    try {
      linkSync(ansPath, ansStage);
      // lstat never follows: a cloned symlink is not a regular file. But
      // "regular file" is the whole guard only where link() clones —
      // darwin FOLLOWS a symlinked source (measured: the staged entry is a
      // hard link to the victim's inode, isFile() true), so the type test
      // alone let the same swap through on macOS and freeze rendered the
      // victim's bytes as this capture's png. Identity is the portable
      // question: the stage must be another name for the very inode this
      // run's own .ans write produced.
      // ino+size+mtime, the comparison `changed()` and isSameSocket both
      // make and for the same reason: an inode is not a durable name for a
      // FILE, and the stamp→link window here spans the whole freeze
      // availability probe — a 10s-belted spawn plus a PATH walk. An actor
      // that rm's and recreates <out>.ans inside it gets the freed inode
      // back from an ext-family allocator, and an inode-only check then fed
      // foreign bytes to the render and credited them at the png rung.
      //
      // 日本語
      // lstat は決して辿らない: 複製されたシンボリックリンクは通常ファイルではない。だが「通常ファイル」で
      // あることがガードのすべてになるのは、link() が複製する環境だけ — darwin はシンボリックリンクのリンク元を
      // 「辿る」（計測: ステージされたエントリは被害者の inode へのハードリンクで、isFile() は true）ので、
      // 種別の検査だけでは macOS で同じ差し替えを通し、freeze は被害者のバイト列をこの取得の png として描画した。
      // 移植性のある問いは識別情報である: ステージは、この実行自身の .ans 書き込みが生んだまさにその inode の
      // 別名でなければならない。
      // ino+size+mtime を比べる — `changed()` と isSameSocket が行うのと同じ比較で、理由も同じ: inode は
      // ファイルの永続的な名前ではなく、ここのスタンプ→link の窓は freeze の可用性プローブ全体 — 10 秒の
      // 安全帯付き spawn と PATH 探索 — にまたがる。その間に <out>.ans を rm して再作成する主体は、ext 系の
      // アロケータから解放された inode を取り戻し、inode だけの検査は他所のバイト列を描画に渡し、png の段として
      // 認めてしまっていた。
      const staged = lstatSync(ansStage);
      if (
        !staged.isFile() ||
        staged.ino !== ansWritten.ino ||
        staged.size !== ansWritten.size ||
        staged.mtimeMs !== ansWritten.mtimeMs
      ) {
        throw new Error('staged render input is not the .ans this run wrote');
      }
      renderInputStaged = true;
    } catch (stageErr) {
      // TWO causes reach here and must NOT be conflated:
      //  · linkSync SUCCEEDED but the staged inode is not the .ans this run
      //    wrote — a real swap. The on-disk .ans is foreign, so it is
      //    neither rendered nor credited: `ansLost` drops the ans rung and
      //    the run refuses below, which also keeps the clear-phase signature
      //    off a foreign file.
      //  · linkSync itself THREW — a host that cannot hard-link the stage
      //    (exFAT/FAT/WSL DrvFs have no link(); ENOSPC/EDQUOT/EACCES can hit
      //    the directory-entry create mid-window). This run's own .ans is
      //    untouched and still identity-checkable, so ONLY the png rung is
      //    lost. Setting `ansLost` there refused with a factually false
      //    "replaced during the render window", stranded this run's intact
      //    .ans with no manifest, and wedged EVERY later capture at that
      //    --out (the collision gate then refuses the unsignatured file
      //    forever) — a link-less mount broke the ladder exactly where it
      //    should degrade png → ans-only.
      // <out>.ans's identity decides which: still ours ⇒ a stage failure to
      // degrade past; changed or gone ⇒ a swap to refuse over.
      //
      // 日本語
      // ここには 2 つの原因が到達し、それらを混同しては「ならない」:
      //  · linkSync は「成功した」が、ステージした inode がこの実行の書いた .ans ではない — 本物の差し替え。
      //    ディスク上の .ans は他所のものなので、描画も手柄化もしない: `ansLost` が ans の段を落とし、下で
      //    実行は拒否する。それは他所のファイルにクリア段階の署名を付けないことにもなる。
      //  · linkSync 自体が「例外を投げた」— ステージのハードリンクを作れないホスト（exFAT/FAT/WSL DrvFs には
      //    link() が無い。ENOSPC/EDQUOT/EACCES が窓の途中でディレクトリエントリの作成に当たることもある）。
      //    この実行自身の .ans は無傷で識別情報も確認できるので、失うのは png の段「だけ」。そこで `ansLost` を
      //    設定すると、事実に反する「描画の窓の間に置き換えられた」で拒否し、この実行の無傷の .ans をマニフェスト
      //    なしで置き去りにし、その --out での以降のすべての取得を詰まらせていた（衝突ゲートが署名なしの
      //    ファイルを永遠に拒否する）— link の無いマウントが、png → ans-only と劣化すべきまさにその場所で
      //    証拠の段の仕組みを壊していた。
      // どちらかを決めるのは <out>.ans の識別情報: まだ自分のもの ⇒ 劣化して進むべきステージ失敗。
      // 変わった・消えた ⇒ 拒否すべき差し替え。
      let swapped = true;
      try {
        const cur = lstatSync(ansPath);
        swapped =
          cur.ino !== ansWritten.ino ||
          cur.size !== ansWritten.size ||
          cur.mtimeMs !== ansWritten.mtimeMs;
      } catch {
        // Gone — this run's .ans is not on disk to credit; treat as lost.
        // 日本語: 消えた — 手柄にできるこの実行の .ans はディスク上に無い。失われたものとして扱う。
      }
      if (swapped) {
        ansLost = true;
        degradations.push(
          `${ansPath} was replaced while the render was being prepared — ` +
            'this run can no longer show the .ans it wrote, so no evidence ' +
            'rung is claimed',
        );
      } else {
        // The .ans stands and is still ours; only the render could not be
        // staged. Name the errno and fall through to an ans-only manifest.
        // 日本語: .ans は残っており、まだ自分のもの。描画のステージだけができなかった。errno を名指しし、
        // ans-only のマニフェストへ進む。
        degradations.push(
          `could not stage ${ansPath} for rendering (${
            (stageErr as NodeJS.ErrnoException).code ?? String(stageErr)
          }) — .ans text captured, no image rendered`,
        );
      }
      try {
        rmSync(ansStage, { force: true });
      } catch {
        // Litter is cosmetic; never let cleanup mask the capture's result.
        // 日本語: 散らかりは見た目だけの問題。後片付けで取得の結果を覆い隠してはならない。
      }
    }
    if (renderInputStaged && freezeBin === undefined) {
      degradations.push(
        `${freezeRender.bin} is not reachable at any absolute PATH element ` +
          '— .ans text captured, no image rendered',
      );
      try {
        rmSync(ansStage, { force: true });
      } catch {
        // Litter is cosmetic; never let cleanup mask the capture's result.
        // 日本語: 散らかりは見た目だけの問題。後片付けで取得の結果を覆い隠してはならない。
      }
    }
    // 【補足】freeze で .ans のステージ（ノンス付きのハードリンク）を png のステージに描画し、成功したら
    // rename で <out>.png に置く。失敗時は理由（終了コード・シグナル・安全帯・バッファ超過）を degradations に積む。
    if (renderInputStaged && freezeBin !== undefined) {
      try {
        const r = spawnSync(freezeBin, freezePlan(ansStage, pngStage), {
          encoding: 'utf8',
          timeout: freezeRender.timeoutMs,
          killSignal: 'SIGKILL',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: FREEZE_MAX_BUFFER,
        });
        // Read the stage DEFENSIVELY: a concurrent actor on the same --out
        // is the very shape the clear phase and collision gate exist to
        // handle, and an uncaught ENOENT here meant exit 1, no contract
        // JSON on stdout, a stack trace on stderr, and both artifacts
        // orphaned with no manifest (fault-injected). lstat, and isFile:
        // anything but a regular file at the stage is not a rung.
        // 日本語: ステージは「防御的に」読む: 同じ --out 上の並行する主体は、まさにクリア段階と衝突ゲートが扱うために
        // 存在する形であり、ここで捕捉されない ENOENT は、終了コード 1、標準出力に契約 JSON なし、標準エラーに
        // スタックトレース、そして両方の成果物がマニフェストなしで孤児になることを意味していた（障害注入で確認）。
        // lstat と isFile を使う: ステージにあるものが通常ファイル以外なら段とはみなさない。
        let pngSize = 0;
        try {
          const stageStat = lstatSync(pngStage);
          if (stageStat.isFile()) pngSize = stageStat.size;
        } catch {
          // Gone or unstattable mid-check — the degradation branch below
          // says so.
          // 日本語: 確認中に消えた、または stat できない — 下の品質低下の分岐がそれを伝える。
        }
        if (r.status === 0 && pngSize > 0) {
          // Exit code alone is not evidence: a freeze that exits 0 without
          // writing the file — or leaving a 0-byte/truncated one (ENOSPC
          // mid-write, the shape the .ans write guard's comment names) —
          // would otherwise manifest a png rung with no pixels, and a
          // verifier would publish it.
          // 日本語: 終了コードだけでは証拠にならない: ファイルを書かずに — あるいは 0 バイト/切り詰められたもの
          // （書き込み途中の ENOSPC。.ans 書き込みガードのコメントが挙げる形）を残して — 終了コード 0 で終わる
          // freeze は、ピクセルの無い png の段をマニフェストに記録させ、検証者はそれを公開してしまう。
          if (occupied(pngPath)) {
            // Claimed between the ladder's check and the landing: the same
            // mid-window escape, degrade instead of replacing the claimant.
            // 日本語: 段の確認から配置までの間に奪われた: 同じ窓の途中の抜け道。占有者を置き換えずに劣化させる。
            degradations.push(
              `${pngPath} holds a file this capture did not write — the ` +
                'rendered image was not landed; clear it or pick another ' +
                '--out for a png rung',
            );
          } else {
            try {
              renameSync(pngStage, pngPath);
              // lstat identity, never stat: a swap that lands a symlink at
              // pngPath after the rename is not a rung either.
              // 日本語: stat ではなく必ず lstat で識別する: rename の後に pngPath にシンボリックリンクを置く
              // 差し替えも段とはみなさない。
              const landed = lstatSync(pngPath);
              if (landed.isFile() && changed(pngPath, pngStamp)) {
                png = pngPath;
                pngWritten = stampOf(pngPath);
              } else {
                degradations.push(
                  `${pngPath} changed while the rendered image was being ` +
                    'landed — .ans text captured, no image rendered',
                );
              }
            } catch {
              degradations.push(
                `the rendered image could not be landed at ${pngPath} — ` +
                  '.ans text captured, no image rendered',
              );
            }
          }
        } else {
          // The stderr tail rides along: a bare exit code is undiagnosable from
          // a manifest, and the whole point of recording degradation is that a
          // reader can tell WHY the ladder stopped. A spawn that never ran
          // (EMFILE, a binary vanishing between probe and render) has neither
          // status nor signal — its reason lives in r.error.
          // Bounded like everything else that rides into the manifest: a
          // newline-free wall of freeze stderr (up to FREEZE_MAX_BUFFER of it)
          // otherwise flowed into degradedBecause verbatim and pushed the
          // manifest past the reader cap a successful run must stay under —
          // probe-reproduced: the next run then refused to verify it.
          // 日本語: 標準エラーの末尾も一緒に載せる: 素の終了コードだけではマニフェストから診断できず、品質低下を
          // 記録する目的そのものが、読み手が「なぜ」段が止まったかを分かることにある。一度も実行されなかった
          // spawn（EMFILE、プローブと描画の間に消えたバイナリ）は status も signal も持たない — その理由は
          // r.error にある。マニフェストに載る他のすべてと同様に長さを制限する: 改行の無い freeze の標準エラーの
          // 壁（最大 FREEZE_MAX_BUFFER）は、以前はそのまま degradedBecause に流れ込み、成功した実行が収まるべき
          // 読み手の上限をマニフェストに超えさせていた — プローブで再現: 次の実行がその検証を拒否した。
          const errTail = `${r.stderr ?? ''} ${r.stdout ?? ''}`
            .trim()
            .split('\n')
            .slice(-2)
            .join(' ')
            .slice(0, 2048);
          const why =
            r.status === 0
              ? 'exited 0 but wrote no image'
              : r.signal
                ? // A belt kill carries BOTH signal and error (ETIMEDOUT); name
                  // the belt, or it reads as an unexplained external kill. The
                  // error CODE decides, not its mere presence: a maxBuffer
                  // overrun kills with the same SIGKILL and also sets an error
                  // (ENOBUFS — probe-measured for this exact spawn), and
                  // blaming the render belt for it is a false causal claim
                  // that sends a reader hunting a hang that never happened.
                  // 日本語: 安全帯による kill はシグナルとエラー（ETIMEDOUT）の「両方」を伴う。安全帯を名指し
                  // しないと、説明のつかない外部からの kill に見える。決めるのはエラーの有無ではなく「コード」:
                  // maxBuffer 超過も同じ SIGKILL で殺しエラーを設定する（ENOBUFS — まさにこの spawn でプローブ
                  // 計測）ので、それを描画の安全帯のせいにするのは誤った因果の主張であり、読み手に起きてもいない
                  // ハングを探しに行かせてしまう。
                  `signal ${r.signal}${
                    (r.error as NodeJS.ErrnoException | undefined)?.code ===
                    'ETIMEDOUT'
                      ? ` after the ${freezeRender.timeoutMs}ms render belt`
                      : (r.error as NodeJS.ErrnoException | undefined)?.code ===
                          'ENOBUFS'
                        ? ` — freeze wrote more than the ${FREEZE_MAX_BUFFER} bytes this spawn captures`
                        : ''
                  }`
                : r.status !== null
                  ? `exit ${String(r.status)}`
                  : `spawn failed: ${r.error ? r.error.message : 'unknown error'}`;
          degradations.push(
            `freeze failed (${why}${errTail ? `: ${errTail}` : ''}) — .ans text captured, no image rendered`,
          );
          // A failed render's torn bytes sit at the STAGE and are this
          // run's unambiguously (the nonce name): land them when the path
          // is still free — a leftover is loud, not lost: this manifest
          // denies the png rung, and the next run's ladder degrades on the
          // occupant. An occupant that claimed the path meanwhile is
          // spared, and the torn bytes go with the stage.
          // 日本語: 失敗した描画の破れたバイト列はステージにあり、（ノンス名なので）紛れもなくこの実行のもの:
          // パスがまだ空いていればそれを置く — 残骸は失われるのではなく「目立つ」: このマニフェストは png の段を
          // 否定し、次の実行の段の仕組みはその占有物で劣化する。その間にパスを奪った占有者は残し、破れたバイト列は
          // ステージと一緒に消える。
          if (occupied(pngPath)) {
            degradations.push(
              `${pngPath} holds a file that appeared while the render ` +
                "failed — left in place: this run's torn output was not " +
                'landed beside it',
            );
          } else {
            // Land the stage even at 0 bytes (the ENOSPC-truncated shape):
            // the nonce makes it this run's unambiguously, and leaving it
            // named keeps the next run's ladder loud about the occupant.
            // 日本語: 0 バイト（ENOSPC で切り詰められた形）でもステージを置く: ノンスにより紛れもなくこの実行の
            // ものであり、名前付きで残しておけば、次の実行の段の仕組みがその占有物について目立って伝える。
            let stageIsFile = false;
            try {
              stageIsFile = lstatSync(pngStage).isFile();
            } catch {
              // Gone — nothing to land.
              // 日本語: 消えた — 置くものは無い。
            }
            if (stageIsFile) {
              try {
                renameSync(pngStage, pngPath);
                degradations.push(
                  `${pngPath} holds this run's torn render output — left in ` +
                    'place: the manifest denies the png rung',
                );
              } catch {
                // Unlandable — the stage cleanup below removes it.
                // 日本語: 置けない — 下のステージの後片付けが削除する。
              }
            }
          }
        }
      } finally {
        try {
          rmSync(ansStage, { force: true });
        } catch {
          // Litter is cosmetic; never let cleanup mask the capture's result.
          // 日本語: 散らかりは見た目だけの問題。後片付けで取得の結果を覆い隠してはならない。
        }
        // Gone already when the rename landed it.
        // 日本語: rename で置いた場合はすでに消えている。
        try {
          rmSync(pngStage, { force: true });
        } catch {
          // Same.
          // 日本語: 同上。
        }
      }
    }
  }

  if (ansLost) {
    // The .ans this run wrote was replaced or removed during the render
    // window (staging detected it by identity). There is no honest evidence
    // rung left — the bytes on disk are not ours — so this refuses like the
    // write-failure paths rather than write a manifest crediting them, which
    // would both misattribute the foreign bytes and mint the clear-phase
    // signature that authorizes a later run to delete them. The foreign file
    // is left untouched; only this run's own stage was removed above. The
    // server was already reaped before the .ans write, so nothing leaks.
    // 日本語: この実行が書いた .ans は描画の窓の間に置き換えられたか削除された（ステージ時に識別情報で検出）。
    // 正直に主張できる証拠の段はもう残っていない — ディスク上のバイト列は自分のものではない — ので、それを
    // 認めるマニフェストを書くのではなく、書き込み失敗の経路と同様に拒否する。そうしたマニフェストは、他所の
    // バイト列を誤って帰属させるうえ、後の実行にその削除を許可するクリア段階の署名まで作ってしまう。他所の
    // ファイルには触れず、上で削除したのはこの実行自身のステージだけ。サーバーは .ans 書き込みの前にすでに
    // 回収済みなので、何も漏れない。
    await drainSignalsThenRelease();
    refuse(
      `${ansPath} was replaced during the render window; this run can no ` +
        'longer show the .ans it wrote and will not credit or remove the ' +
        'file now at that path',
    );
    return;
  }

  // 【補足】マニフェスト（<out>.json）の組み立て。検証者はこれを読んで、どの証拠の段（png / ans-only）に
  // 立って判定するか、なぜ劣化したか（degradedBecause）、どう落ち着いたか（settledBy）を知る。
  // 条件付きスプレッド `...(cond ? { k: v } : {})` で、値がある項目だけをオブジェクトに含めている。
  const degradedBecause = degradations.length
    ? degradations.join('; ')
    : undefined;
  const manifest: CaptureManifest = {
    command: args.command,
    cwd: resolvedCwd,
    cols: args.cols,
    rows: args.rows,
    ...(args.keys !== undefined ? { keys: args.keys } : {}),
    ...(keysSent !== undefined ? { keysSent } : {}),
    ...(args.ready !== undefined ? { ready: args.ready } : {}),
    ...(args.until !== undefined ? { until: args.until } : {}),
    // The ACTIVE durations: settleMs governed the run only when a fixed
    // delay actually happened; timeoutMs governed it when either marker
    // (--until OR --ready) was in play — a --ready-only run spends the
    // timeout budget too, and recording settleMs alone would misdescribe it.
    // 日本語: 「有効だった」時間だけを記録する: settleMs が実行を支配したのは、固定の待機が実際に行われた
    // 場合だけ。timeoutMs が支配したのは、いずれかのマーカー（--until または --ready）が使われた場合 —
    // --ready だけの実行もタイムアウト予算を使うので、settleMs だけを記録すると誤った説明になる。
    ...(args.until === undefined && !readyFailed
      ? { settleMs: args.settleMs }
      : {}),
    ...(args.until !== undefined || args.ready !== undefined
      ? { timeoutMs: args.timeoutMs }
      : {}),
    ansPath,
    pngPath: png,
    evidence: png ? 'png' : 'ans-only',
    ...(degradedBecause ? { degradedBecause } : {}),
    settledBy,
  };
  try {
    writeArtifact(
      manifestPath,
      manifestStamp,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  } catch (e) {
    // "THIS run's artifacts or nothing": a refusal must not leave an .ans
    // (and possibly a png) with no manifest to describe them — best-effort
    // remove what this run already wrote before refusing.
    // 日本語: 「今回の実行の成果物か、何も無いか」: 拒否は、説明するマニフェストの無い .ans（と場合によって png）を
    // 残してはならない — 拒否の前に、この実行がすでに書いたものをベストエフォートで削除する。
    try {
      // Plain, never recursive — same rationale as the .ans catch above —
      // and each path only if this run put it there.
      // Each path only if THIS run changed it: the .ans write succeeded so
      // it is ours, the png is ours only when the render actually produced
      // one, and a manifest write that failed at open() left the previous
      // file whole. A PARTIAL manifest is worse than none — it parses or
      // half-parses as an evidence description — and it, having changed,
      // is removed.
      // PER PATH, like the clear phase's own clearArtifact: one try around
      // all three let a throw on the .ans or .png removal skip the manifest
      // one — leaving exactly the partial manifest this block calls worse
      // than none (probe-reproduced with a directory at the .png path).
      // BY IDENTITY, against what this run actually put there — not against
      // the pre-window stamp. For the .ans and the .png that stamp had
      // `existed: false`, so `changed()` collapses to `occupied()` ("is
      // something there"), and a file SWAPPED into <out>.ans during the
      // render window then answered it and was destroyed on an ordinary
      // manifest-write failure (collision/ENOSPC/EMFILE). `ansWritten` and
      // `pngWritten` record the exact bytes this run wrote and landed, so a
      // path is removed only while it is still that file; a swap that
      // replaced it is foreign and left alone.
      //
      // 日本語
      // 素の削除のみ、再帰はしない — 上の .ans の catch と同じ理由 — そして各パスは、この実行が置いた場合だけ。
      // 各パスは「この」実行が変えた場合だけ: .ans の書き込みは成功したので自分のもの、png は描画が実際に
      // 生成した場合だけ自分のもの、open() で失敗したマニフェスト書き込みは以前のファイルを丸ごと残している。
      // 「部分的な」マニフェストは無いより悪い — 証拠の説明としてパースされたり半分パースされたりする —
      // ので、変わっていれば削除する。
      // クリア段階自身の clearArtifact と同様に「パスごと」に処理する: 3 つ全体を 1 つの try で囲むと、.ans や
      // .png の削除での例外がマニフェストの削除を飛ばし — このブロックが「無いより悪い」と呼ぶ部分的な
      // マニフェストをまさに残していた（.png のパスにディレクトリを置いてプローブ再現）。
      // 窓の前のスタンプではなく、この実行が実際に置いたものと「識別情報で」比較する。.ans と .png について
      // そのスタンプは `existed: false` だったので、`changed()` は `occupied()`（「何かあるか」）に縮退し、描画の
      // 窓の間に <out>.ans に「差し替えられた」ファイルがそれに該当して、通常のマニフェスト書き込み失敗
      // （衝突/ENOSPC/EMFILE）で破壊されていた。`ansWritten` と `pngWritten` はこの実行が書いて置いた正確な
      // バイト列を記録しているので、パスはまだそのファイルである間だけ削除され、それを置き換えた差し替えは
      // 他所のものとして手を付けない。
      const removeIfStillOurs = (path: string, written: Stamp) => {
        if (written.size === UNSTAMPED && written.ino === UNSTAMPED) return;
        try {
          const st = lstatSync(path);
          if (
            st.ino === written.ino &&
            st.size === written.size &&
            st.mtimeMs === written.mtimeMs
          ) {
            rmSync(path, { force: true });
          }
        } catch {
          // Gone, or unstattable: nothing of ours to remove.
          // 日本語: 消えた、または stat できない: 削除すべき自分のものは無い。
        }
      };
      // The .ans write succeeded, so ansWritten is set; remove it only while
      // it is still those bytes.
      // 日本語: .ans の書き込みは成功したので ansWritten は設定済み。まだそのバイト列である間だけ削除する。
      removeIfStillOurs(ansPath, ansWritten);
      // The png is ours only when the render actually landed one (pngWritten
      // stays UNSTAMPED otherwise, so removeIfStillOurs is a no-op).
      // 日本語: png が自分のものなのは、描画が実際に置いた場合だけ（そうでなければ pngWritten は UNSTAMPED の
      // ままなので、removeIfStillOurs は何もしない）。
      removeIfStillOurs(pngPath, pngWritten);
      // The manifest is the file this write just failed on: a partial one is
      // worse than none and is ours (O_TRUNC truncated it), so it goes — but
      // NOT a collision occupant this run refused to replace.
      // 日本語: マニフェストはこの書き込みがたった今失敗したファイル: 部分的なものは無いより悪く、しかも自分の
      // もの（O_TRUNC が切り詰めた）なので削除する — ただし、この実行が置き換えを拒否した衝突の占有者は除く。
      if (!(e instanceof ArtifactCollision)) {
        try {
          if (changed(manifestPath, manifestStamp))
            rmSync(manifestPath, { force: true });
        } catch {
          // The refusal reason below is the primary signal either way.
          // 日本語: いずれにせよ、下の拒否理由が主たる信号である。
        }
      }
    } catch {
      // Unreachable in practice; the per-path catches above own the risk.
      // 日本語: 実際には到達しない。リスクは上のパスごとの catch が引き受けている。
    }
    await drainSignalsThenRelease();
    refuse(
      `cannot write capture manifest: ${e instanceof Error ? e.message : String(e)}`,
    );
    return;
  }
  // BEFORE the drain, not after: the drain is the first event-loop turn
  // following a long synchronous stretch, so an async stdio 'error' queued
  // during that stretch dispatches INSIDE it — with the flag still false,
  // the guard rethrew and a completed capture exited 1 with its .ans and
  // manifest both written. The evidence is on disk and described by the
  // time we get here; nothing stdio does after that changes what happened.
  // 日本語: ドレインの「前に」設定する、後ではない: ドレインは長い同期区間の後の最初のイベントループの周回で
  // あり、その区間にキューされた非同期の標準入出力の 'error' はドレインの「中で」ディスパッチされる —
  // フラグがまだ false だと、ガードが再送出し、完了した取得が .ans とマニフェストを両方書いたまま終了コード 1
  // になっていた。ここに到達した時点で証拠はディスク上にあり説明も付いている。その後に標準入出力が何を
  // しても、起きたことは変わらない。
  artifactsComplete = true;
  await drainSignalsThenRelease();
  writeStderrLineSafe(
    `capture-tui: ${manifest.evidence} at ${args.cols}x${args.rows} ` +
      `(settled by ${settledBy})${degradedBecause ? ` — ${degradedBecause}` : ''}`,
  );
  writeStdoutLineSafe(
    JSON.stringify({
      captured: true,
      evidence: manifest.evidence,
      manifest: manifestPath,
    }),
  );
}

// 【補足】yargs のサブコマンド定義。packages/cli/src/commands/review.ts から `.command(captureTuiCommand)` で
// 登録される。handler は async 関数 runCaptureTui を呼ぶ（yargs は返された Promise を待つ）。
export const captureTuiCommand: CommandModule = {
  command: 'capture-tui',
  describe:
    'Run a command in a throwaway PRIVATE tmux server and capture what it rendered — .ans always, .png when freeze is available — as evidence for rendering claims',
  builder: (yargs) =>
    yargs
      .option('command', {
        type: 'string',
        demandOption: true,
        describe: 'The command to run inside the capture terminal',
      })
      .option('cwd', {
        type: 'string',
        describe: 'Working directory for the command (default: current)',
      })
      .option('cols', {
        type: 'number',
        default: DEFAULT_COLS,
        describe: 'Terminal width — layout claims are claims about a width',
      })
      .option('rows', {
        type: 'number',
        default: DEFAULT_ROWS,
        describe: 'Terminal height',
      })
      .option('settle-ms', {
        type: 'number',
        default: 3000,
        describe:
          'Fixed delay before capturing (ignored when --until is set, and when a --ready gate times out)',
      })
      .option('until', {
        type: 'string',
        describe:
          'Capture as soon as the pane text matches this regex; on timeout, capture anyway and record that the marker never appeared',
      })
      .option('ready', {
        type: 'string',
        describe:
          'Send --keys only after the pane matches this regex — keys fired at start straddle a slow-mounting UI and get partially eaten (measured); on timeout the keys are withheld and the manifest says so',
      })
      .option('keys', {
        type: 'string',
        array: true,
        describe:
          'tmux send-keys tokens sent after start (or after --ready matches), one per token (e.g. --keys "/review" Enter); a token starting with "-" must use the --keys=<token> form or yargs parses it as an unknown flag',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe:
          'Output basename: <out>.ans, <out>.png (when rendered) and <out>.json (the manifest) are written',
      })
      .option('timeout-ms', {
        type: 'number',
        default: 60_000,
        describe:
          'One shared deadline for the --ready gate and --until polling. NOT wall time: --settle-ms runs after it, and the freeze probe/render and the reap each carry their own belts (up to ~55s more on a wedged host)',
      }),
  handler: (argv) =>
    runCaptureTui({
      command: argv['command'] as string,
      cwd: argv['cwd'] as string | undefined,
      cols: argv['cols'] as number,
      rows: argv['rows'] as number,
      settleMs: argv['settle-ms'] as number,
      until: argv['until'] as string | undefined,
      ready: argv['ready'] as string | undefined,
      keys: argv['keys'] as string[] | undefined,
      out: argv['out'] as string,
      timeoutMs: argv['timeout-ms'] as number,
    }),
};
