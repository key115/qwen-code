/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What `autofix_pr` keeps per session, in memory only: the watches whose
 * `prepare` this session ran through the tool, the worktrees whose fix
 * agents `unattended` lets run their commands without asking, the tasks the
 * session's `schedule` printed, and the fix agents it runs in the
 * background. A file would sit in reach of the code those agents run, and
 * the state file does: none of this is read back from it. All of it ends
 * with the session — `/clear`, `/resume` and `/new` drop it
 * (`Config.startNewSession`) — and with the process.
 *
 * 日本語
 * `autofix_pr` がセッションごとに「メモリ上だけに」保持するもの: このセッションがツール経由で
 * `prepare` を実行した監視（watch）、`unattended` によって修復エージェントが確認なしでコマンドを
 * 実行できる worktree、セッションの `schedule` が出力したタスク、そしてバックグラウンドで動かしている
 * 修復エージェント。ファイルに置くと、それらのエージェントが実行するコードの手の届く場所に置くことになる
 * （状態ファイルがまさにそうである）。だからここにある情報はどれも状態ファイルから読み戻さない。
 * すべてセッションとともに終わり（`/clear`、`/resume`、`/new` で破棄される。`Config.startNewSession`）、
 * プロセスの終了とともにも消える。
 *
 * 【補足】このファイルの役割: /autofix-pr（PR を監視して CI 失敗やレビューコメントを自動修正する機能）の
 * 「権限付与（grant）」と「バックグラウンド修復の試行（attempt）」をプロセス内メモリで管理するモジュール。
 * 設計は docs/design/2026-10-21-autofix-pr-command.md の 6.13（unattended）・6.14（バックグラウンド修復）。
 * 主な利用者:
 *   - packages/core/src/tools/autofix-pr.ts（autofix_pr ツール。監視の記録・権限付与・取り消し）
 *   - packages/core/src/tools/agent/agent.ts（修復エージェントを YOLO モード・バックグラウンドで起動）
 *   - packages/core/src/tools/edit.ts / write-file.ts / notebook-edit.ts（修復中 worktree への書き込みを確認必須にする）
 *   - packages/core/src/agents/runtime/workflow-orchestrator.ts（worktree 上でのワークフロー起動を制限）
 *   - packages/core/src/config/config.ts（セッション切り替え時に forgetAutofixPrSession() で破棄）
 * 用語: watch = 1 つの PR の監視、grant = 確認なし実行の許可、attempt = バックグラウンド修復 1 回分の試行、
 * marker = 試行中であることを他プロセス/ゲートに知らせるファイル（autofix-pr-<n>-fix.json）。
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  futimesSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';

/** A watch as the `prepare` this session ran reported it. （このセッションが実行した `prepare` が報告した監視の情報） */
export interface ConfirmedWatch {
  pr: number;
  /** `<owner>/<repo>`, as `prepare` was given it. （`prepare` に渡されたとおりの `<owner>/<repo>`） */
  repo: string;
  /** The host `prepare` resolved, or null when it did not say. （`prepare` が解決したホスト。報告されなければ null） */
  host: string | null;
  /** The session's directory it was prepared from: one clone's watch. （準備したときのセッションのディレクトリ。つまりどのクローンの監視か） */
  targetDir: string;
  /** When `prepare` made the watch: a later one of the PR is another. （`prepare` が監視を作った時刻。同じ PR でも後から作られたものは別の監視） */
  preparedAt: string | null;
  /** The worktree's canonical path. （worktree の正規化パス） */
  worktree: string;
  /** `prepare --in-place`: `worktree` is the user's own checkout, so the
   * watch's files sit in its `.qwen/tmp`, not beside the worktree.
   * （`prepare --in-place` の場合: `worktree` はユーザー自身のチェックアウトなので、
   * 監視のファイルは worktree の隣ではなく、その `.qwen/tmp` に置かれる） */
  inPlace?: boolean;
  /** What GitHub said when `prepare` asked, just now. （直前の `prepare` の問い合わせに対し、GitHub が答えた「PR 作者のブランチへ push できるか」） */
  authorCanPush: boolean;
}

// 【補足】確認なし修復（unattended）の許可 1 件。check/open/close は autofix-pr.ts 側が用意する
// コールバックで、実体はヘルパーコマンド（qwen autofix-pr status / fix-start / fix-end）の実行。
export interface UnattendedFixGrant {
  pr: number;
  /** The worktree's canonical path. （worktree の正規化パス） */
  worktree: string;
  /** Whether the watch still allows it; asked at every launch. （監視がまだ許可しているか。起動のたびに問い合わせる） */
  check: (signal: AbortSignal) => Promise<boolean>;
  /** Opens a background fix's attempt (`fix-start`), printing the watch's
   * task; throws with the helper's refusal.
   * （バックグラウンド修復の試行を開始し（`fix-start`）、監視のタスクを出力する。
   * ヘルパーが拒否した場合はその理由で例外を投げる） */
  open: (attempt: string, signal: AbortSignal) => Promise<{ task: string }>;
  /** Ends an attempt no round will claim (`fix-end`), whatever it answers. （どのラウンドも引き取らない試行を終了する（`fix-end`）。応答内容は問わない） */
  close: (attempt: string) => Promise<void>;
}

/** A watch's task, as this session's own `schedule` printed it. （このセッション自身の `schedule` が出力した、監視のスケジュールタスク） */
export interface WatchTask {
  task: string;
  reply: boolean;
  /** False when started with `--no-resolve`; absent in legacy records (true). （`--no-resolve` で開始したなら false。古い記録では欠落しており true とみなす） */
  resolve?: boolean;
  instructions: string;
}

// 【補足】モジュールレベルの状態（プロセス内シングルトン）。いずれも セッション ID → (PR 番号 or worktree) → 値 の
// 2 段 Map。Java の static フィールドに相当し、ファイルには一切保存しない。
//   confirmed: 確認済みの監視、grants: worktree ごとの確認なし実行許可、tasks: 監視のスケジュールタスク
const confirmed = new Map<string, Map<number, ConfirmedWatch>>();
const grants = new Map<string, Map<string, UnattendedFixGrant>>();
const tasks = new Map<string, Map<number, WatchTask>>();

/** A worktree as grants are keyed: its real path, in the file system's case.
 * （grant のキーとして使う worktree の表現: 実パスで、大文字小文字もファイルシステム上の表記に合わせる）
 * 【補足】realpathSync.native は OS ネイティブの realpath（macOS/Windows で実際の大文字小文字を返す）。
 * 存在しないパスなどで失敗したら path.resolve() の結果で代用する。 */
export function canonicalWorktreePath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

// 【補足】prepare 成功時に autofix-pr.ts から呼ばれ、確認済みの監視を記録する（同じ PR は上書き）。
export function recordConfirmedWatch(
  sessionId: string,
  watch: ConfirmedWatch,
): void {
  let bySession = confirmed.get(sessionId);
  if (!bySession) {
    bySession = new Map();
    confirmed.set(sessionId, bySession);
  }
  bySession.set(watch.pr, watch);
}

export function confirmedWatch(
  sessionId: string,
  pr: number,
): ConfirmedWatch | undefined {
  return confirmed.get(sessionId)?.get(pr);
}

/** Forgets the PR's confirmed watch and ends its grant. （PR の確認済み監視を忘れ、その grant も終了する。タスク記録も消す） */
export function forgetConfirmedWatch(sessionId: string, pr: number): void {
  const bySession = confirmed.get(sessionId);
  bySession?.delete(pr);
  if (bySession?.size === 0) confirmed.delete(sessionId);
  const byTask = tasks.get(sessionId);
  byTask?.delete(pr);
  if (byTask?.size === 0) tasks.delete(sessionId);
  revokeUnattendedFixes(sessionId, pr);
}

// 【補足】schedule が出力したタスク（返信可否・resolve 可否・追加指示を含む）を記録する。
// バックグラウンド修復の完了通知で after-fix の引数を組み立てるのに使う（BackgroundFix.followUp()）。
export function recordWatchTask(
  sessionId: string,
  pr: number,
  task: WatchTask,
): void {
  let bySession = tasks.get(sessionId);
  if (!bySession) {
    bySession = new Map();
    tasks.set(sessionId, bySession);
  }
  bySession.set(pr, task);
}

export function watchTask(
  sessionId: string,
  pr: number,
): WatchTask | undefined {
  return tasks.get(sessionId)?.get(pr);
}

// 【補足】autofix_pr ツールの `unattended` コマンドでユーザーが確認ダイアログを承認したときに呼ばれ、
// worktree に確認なし実行の許可を与える。
export function grantUnattendedFixes(
  sessionId: string,
  grant: UnattendedFixGrant,
): void {
  let bySession = grants.get(sessionId);
  if (!bySession) {
    bySession = new Map();
    grants.set(sessionId, bySession);
  }
  // One grant per PR: a recreated worktree replaces the old one.
  // PR ごとに grant は 1 つ: 作り直された worktree は古いものを置き換える。
  for (const [worktree, existing] of bySession) {
    if (existing.pr === grant.pr) bySession.delete(worktree);
  }
  bySession.set(grant.worktree, grant);
}

/**
 * Ends the PR's grant. A fix agent it runs in the background is stopped —
 * its YOLO mode was fixed when it launched — and its attempt dropped: its
 * marker goes stale, and the next round redoes the fix in the foreground,
 * as the user now has it.
 *
 * 日本語
 * PR の grant を終了する。それがバックグラウンドで動かしている修復エージェントは停止される
 * （YOLO モードは起動時に固定されているため、途中で解除できない）。その試行も破棄される:
 * マーカーは古く（stale）なり、次のラウンドはユーザーの現在の選択どおり、フォアグラウンドで修復をやり直す。
 */
export function revokeUnattendedFixes(sessionId: string, pr: number): void {
  backgroundFixOf(sessionId, pr)?.drop();
  const bySession = grants.get(sessionId);
  if (!bySession) return;
  for (const [worktree, grant] of bySession) {
    if (grant.pr === pr) bySession.delete(worktree);
  }
  if (bySession.size === 0) grants.delete(sessionId);
}

/**
 * Whether an agent this session launches in `workingDir` runs its commands
 * without asking: a grant for that worktree whose watch, checked now, still
 * allows it. A failed check ends the grant.
 *
 * 日本語
 * このセッションが `workingDir` で起動するエージェントが、確認なしでコマンドを実行してよいかどうか:
 * その worktree への grant があり、かつ今チェックした監視がまだ許可していること。チェックに失敗したら
 * grant を終了する。
 *
 * 【補足】agent.ts のエージェント起動時に呼ばれる。check() が例外を投げた場合も不許可扱い（fail closed）。
 * ただし中断（signal.aborted）による失敗では grant を取り消さない。
 */
export async function hasUnattendedFixGrant(
  sessionId: string,
  workingDir: string,
  signal: AbortSignal,
): Promise<boolean> {
  const grant = grants.get(sessionId)?.get(canonicalWorktreePath(workingDir));
  if (!grant) return false;
  let allowed = false;
  try {
    allowed = await grant.check(signal);
  } catch {
    allowed = false;
  }
  if (!allowed && !signal.aborted) revokeUnattendedFixes(sessionId, grant.pr);
  return allowed;
}

/** Whether the session granted the worktree's fixes, unchecked. （セッションがその worktree の修復に grant を与えているか。監視の再チェックはしない） */
export function unattendedFixGranted(
  sessionId: string,
  worktree: string,
): boolean {
  return grants.get(sessionId)?.has(canonicalWorktreePath(worktree)) === true;
}

// The Configs of agents a grant runs in YOLO mode: an agent one of them
// starts takes the session's own mode, not theirs.
// grant により YOLO モードで動くエージェントの Config 群: それらが起動したエージェントは、
// 親の YOLO ではなくセッション自身のモードを使う。
// 【補足】WeakSet なので、Config が不要になればガベージコレクションで自動的に消える（メモリリークしない）。
const grantedConfigs = new WeakSet<object>();

export function markUnattendedFixConfig(config: object): void {
  grantedConfigs.add(config);
}

/** Also a Config derived from one of them, as a rebuilt registry binds to.
 * （それらから派生した Config も対象: 再構築されたレジストリが結び付く Config など）
 * 【補足】Object.create() で作られた派生 Config はプロトタイプチェーンで元の Config をたどれるため、
 * getPrototypeOf でチェーンを遡りながら登録済みかを調べる。 */
export function isUnattendedFixConfig(config: object): boolean {
  for (let c: object | null = config; c; c = Object.getPrototypeOf(c)) {
    if (grantedConfigs.has(c)) return true;
  }
  return false;
}

/** Drops everything a session confirmed and granted, and its fixes. （セッションが確認・許可したものすべてと、その修復を破棄する。config.ts のセッション切り替え時に呼ばれる） */
export function forgetAutofixPrSession(sessionId: string): void {
  for (const fix of [...fixes.values()]) {
    // No notification: it would reach the session's next conversation.
    // 通知はしない: 通知するとセッションの次の会話に届いてしまう。
    if (fix.sessionId === sessionId) fix.drop({ notify: false });
  }
  confirmed.delete(sessionId);
  grants.delete(sessionId);
  tasks.delete(sessionId);
}

/** Test-only: forgets every session. （テスト専用: すべてのセッションを忘れる） */
export function resetUnattendedFixGrantsForTests(): void {
  for (const fix of [...fixes.values()]) fix.drop();
  settling.clear();
  confirmed.clear();
  grants.clear();
  tasks.clear();
}

// ── Background fixes (Section 6.14 of the design) ─────────────────────
// ── バックグラウンド修復（設計書の 6.14 節） ──

/** How often the session refreshes an attempt's marker. （セッションが試行のマーカーを更新する間隔: 30 秒） */
export const FIX_HEARTBEAT_MS = 30_000;
/** A refresh later than this past its time: the process was suspended. （予定時刻からこれ以上遅れた更新は、プロセスが一時停止（スリープ等）していたとみなす: 60 秒） */
export const FIX_HEARTBEAT_LATE_MS = 60_000;
/** The attempt time limit: the agent is stopped then. （試行の制限時間（240 分）。超えるとエージェントを停止する） */
export const FIX_TIME_LIMIT_MS = 240 * 60_000;
/** How long an attempt waits for its round's claim, from when it opened:
 * a notification waits for the session to be idle.
 * （試行が開始時点からラウンドによる引き取り（claim）を待つ期限（250 分）。完了通知はセッションが
 * アイドルになるまで配送されないため、エージェント終了時ではなく開始時から数える） */
export const FIX_CLAIM_DEADLINE_MS = 250 * 60_000;
/** How long, after an attempt ended, whoever acts on its worktree next
 * waits for its stopped agent to settle.
 * （試行が終わった後、次にその worktree を操作する側が、停止されたエージェントが落ち着く
 * （本体の処理が完全に終わる）のを待つ時間: 15 秒） */
export const FIX_SETTLE_WAIT_MS = 15_000;
/** The largest marker the session reads: `fix-start` writes a few lines. （セッションが読むマーカーの最大サイズ。`fix-start` は数行しか書かないので 4 KiB で十分） */
const FIX_MARKER_MAX_BYTES = 4096;

/** How the agent of a background fix ended, as its registry entry says. （バックグラウンド修復のエージェントがどう終わったか。レジストリのエントリの記載どおり） */
export interface BackgroundFixEnd {
  status: string;
  /** Its final report, or the error it ended with. （最終レポート、または終了時のエラー） */
  report: string;
}

/**
 * A fix agent this session runs in the background, and its attempt. The
 * launch opens it; the round that goes on from the agent's completion
 * notification claims it; nothing else ends it but the session, which drops
 * it when no claim comes, when the marker is no longer the attempt's, and
 * when the session ends.
 *
 * 日本語
 * このセッションがバックグラウンドで動かしている修復エージェントと、その試行。起動が試行を開き、
 * エージェントの完了通知から続くラウンドがそれを引き取る（claim）。それ以外で試行を終わらせるのは
 * セッションだけで、引き取りが来ないとき、マーカーがもはやこの試行のものでないとき、セッションが
 * 終わるときに破棄（drop）する。
 *
 * 【補足】ライフサイクル:
 *   1. openBackgroundFix() で生成 → grant.open()（fix-start）でマーカー作成 → startHeartbeat()
 *   2. agent.ts がエージェントを起動して attach() で ID とキャンセル関数を結び付ける
 *   3. 実行中は 30 秒ごとに beat() でマーカーの mtime を更新（ゲートや他プロセスに「生存中」を知らせる）
 *   4. エージェント終了で end() → 完了通知に followUp() の文言を添える → 次のラウンドが claim() で引き取る
 *   5. 異常時（遅延・期限切れ・grant 取り消し・セッション終了）は drop()、起動失敗は abandon()
 * done が true になったら以後は何もしない（終端状態）。
 */
export class BackgroundFix {
  readonly attempt = randomBytes(6).toString('hex');
  agentId: string | null = null;
  ended: BackgroundFixEnd | null = null;
  /** Claimed by its round, or dropped: nothing more happens to it. （ラウンドに引き取られたか、破棄された。以後この試行には何も起きない） */
  done = false;
  /** Settles once the agent's body did, its tools with it — later than
   * `ended` when a stopped agent's grace ran out first.
   * （エージェント本体がツールも含めて完全に終わった時点で解決される Promise。停止されたエージェントの
   * 猶予期間が先に切れた場合は `ended` より後になる） */
  readonly settled: Promise<void>;
  // 【補足】`!`（definite assignment assertion）は「コンストラクタ内の Promise 生成時に必ず代入される」ことを
  // コンパイラに伝える。Promise の resolve 関数を外に取り出して後で呼ぶための定石（deferred パターン）。
  private settle!: () => void;
  private cancelAgent: ((notify: boolean) => void) | null = null;
  private descends: ((callerAgentId: string) => boolean) | null = null;
  /** A stop asked for before the agent launched: done as it launches. （エージェント起動前に要求された停止。起動した時点で実行する） */
  private stopRequested = false;
  /** Whether its stop tells the model: once any stop said not to (a reset,
   * a stop the user asked for), none does.
   * （停止をモデルに通知するか。一度でも「通知しない」停止（リセット、ユーザーが求めた停止）があれば、
   * 以後どの停止も通知しない） */
  private stopNotifies = true;
  private isSettled = false;
  /** Until when an ended attempt's agent is waited for. （終わった試行のエージェントをいつまで待つか（エポックミリ秒）） */
  settleBy = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private lastBeat = Date.now();

  constructor(
    readonly sessionId: string,
    readonly pr: number,
    /** `<owner>/<repo>`, as `prepare` was given it. （`prepare` に渡されたとおりの `<owner>/<repo>`） */
    readonly repo: string,
    readonly worktree: string,
    readonly task: WatchTask,
    private readonly grant: UnattendedFixGrant,
  ) {
    this.settled = new Promise((resolve) => (this.settle = resolve));
  }

  /** The marker `fix-start` writes beside the state file. （`fix-start` が状態ファイルの隣（worktree の親ディレクトリ）に書くマーカーのパス） */
  get marker(): string {
    return path.join(
      path.dirname(this.worktree),
      `autofix-pr-${this.pr}-fix.json`,
    );
  }

  /**
   * Whether the last refresh is too long ago: the process was suspended (a
   * laptop asleep stops the timer, not the clock), and the marker may have
   * gone stale meanwhile, the worktree another session's.
   *
   * 日本語
   * 最後の更新が古すぎるかどうか: プロセスが一時停止していた（ノート PC のスリープはタイマーを止めるが、
   * 時計は止めない）ことを意味し、その間にマーカーが古くなって worktree が別セッションのものに
   * なっている可能性がある。
   *
   * 【補足】判定: 現在時刻 - 最終更新 > 30 秒 + 60 秒（= 90 秒。ヘルパー側の「新鮮」判定と同じ幅）。
   */
  isLate(now = Date.now()): boolean {
    // Not before it refreshes at all: the helper opening it may wait its turn.
    // まだ一度も更新を始めていないなら遅延扱いしない: 試行を開くヘルパーは順番待ちをすることがある。
    if (!this.heartbeat) return false;
    return now - this.lastBeat > FIX_HEARTBEAT_MS + FIX_HEARTBEAT_LATE_MS;
  }

  /** Refreshes the marker while it names this attempt; stops otherwise. （マーカーがこの試行を指している間は更新し、そうでなければ停止する（drop）） */
  beat(now = Date.now()): void {
    if (this.done) return;
    const late = this.isLate(now);
    this.lastBeat = now;
    // Its agent must not go on in a worktree that may be another's.
    // 別セッションのものかもしれない worktree で、エージェントに作業を続けさせてはならない。
    if (late) return this.drop();
    let fd: number | undefined;
    try {
      // Never through a link, and never blocking on what is no file: the
      // agent can put anything at this path, and the session's own thread
      // reads it.
      // Read and write: Windows sets a file's times only through a handle
      // opened for writing.
      // リンクは決してたどらず、ファイルでないもの（FIFO 等）でブロックもしない: エージェントはこのパスに
      // 何でも置けるうえ、それを読むのはセッション自身のスレッドだからである。
      // 読み書きで開く: Windows では書き込み用に開いたハンドル経由でしかファイルの時刻を設定できない。
      // 【補足】O_NOFOLLOW / O_NONBLOCK はプラットフォームによって未定義なので `?? 0` で無効化している。
      // ここは同期 I/O（openSync 等）で、setInterval のコールバック内で短時間に完結させている。
      fd = openSync(
        this.marker,
        constants.O_RDWR |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > FIX_MARKER_MAX_BYTES) {
        return this.drop();
      }
      const marker = JSON.parse(readFileSync(fd, 'utf8')) as {
        attempt?: unknown;
        startedAt?: unknown;
      } | null;
      if (marker?.attempt !== this.attempt) return this.drop();
      // A clock set back past it: the helpers would take the marker as no
      // attempt's while the agent still works.
      // 時計がそれより前に戻された場合: エージェントがまだ作業中なのに、ヘルパーはマーカーを
      // どの試行のものでもないとみなしてしまう。
      // 【補足】startedAt が「現在 + 60 秒」より未来なら時計が戻されたと判断して drop する。
      // 問題なければ futimesSync で atime/mtime を現在時刻に更新する（これが「生存中」の合図）。
      if (
        typeof marker.startedAt !== 'string' ||
        !(Date.parse(marker.startedAt) <= now + FIX_HEARTBEAT_LATE_MS)
      ) {
        return this.drop();
      }
      futimesSync(fd, now / 1000, now / 1000);
    } catch {
      this.drop();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** The attempt opened: its marker is refreshed, and the attempt time
   * limit runs, from now.
   * （試行が開いた: 今からマーカーの更新と、試行の制限時間の計測を始める）
   * 【補足】3 つのタイマーを設定する: 240 分の制限時間で stop()、250 分の引き取り期限で drop()、
   * 30 秒ごとの beat()。unref() は「このタイマーだけのためにプロセスを生かし続けない」指定。 */
  startHeartbeat(): void {
    // From now: the helper that opened the attempt may have waited its turn.
    // 今から数える: 試行を開いたヘルパーは順番待ちをしていたかもしれない。
    this.lastBeat = Date.now();
    this.restartTimer(FIX_TIME_LIMIT_MS, () => this.stop());
    this.deadline = setTimeout(() => this.drop(), FIX_CLAIM_DEADLINE_MS);
    this.deadline.unref?.();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => this.beat(), FIX_HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  /** The agent launched. A stop or a drop asked for while it launched
   * stops it now.
   * （エージェントが起動した。起動中に要求された停止や破棄は、ここで実行する）
   * 【補足】descends は「呼び出し元エージェントがこの修復エージェントの子孫か」を判定する関数（agent.ts が提供）。 */
  attach(
    agentId: string,
    cancel: (notify: boolean) => void,
    descends?: (callerAgentId: string) => boolean,
  ): void {
    this.agentId = agentId;
    this.cancelAgent = cancel;
    this.descends = descends ?? null;
    if (this.done || this.stopRequested) cancel(this.stopNotifies);
  }

  /**
   * Whether a call is this fix's own: its agent's, or an agent's that one
   * started, at any depth, by the registry's parent links (a subagent
   * starts agents through the `agent` tool only: workflows and teammates
   * are the top-level session's). Never the session's, nor an agent the
   * session started.
   *
   * 日本語
   * ある呼び出しがこの修復自身のものかどうか: そのエージェント自身、またはそれが（任意の深さで）
   * 起動したエージェントのもの。判定はレジストリの親リンクで行う（サブエージェントは `agent` ツール
   * 経由でしかエージェントを起動できない。ワークフローやチームメイトはトップレベルのセッションのもの）。
   * セッション自身の呼び出しや、セッションが起動したエージェントの呼び出しは決して該当しない。
   *
   * 【補足】backgroundFixHolding() で「修復エージェント自身の書き込みは確認不要、それ以外は確認必須」を
   * 区別するのに使う。
   */
  ownsCaller(callerAgentId: string | null): boolean {
    if (callerAgentId === null || this.agentId === null) return false;
    return (
      callerAgentId === this.agentId || this.descends?.(callerAgentId) === true
    );
  }

  /** Stops the agent; its attempt stays the round's to claim. Its
   * notification is left out when the session's conversation is reset.
   * （エージェントを停止する。試行はラウンドが引き取れる状態のまま残る。セッションの会話が
   * リセットされた場合は通知を省く）
   * 【補足】`&&=` は論理 AND 代入。一度 false になったら以後 true に戻らない。
   * まだ attach() 前なら stopRequested を立てておき、attach() 時に停止する。 */
  stop({ notify = true }: { notify?: boolean } = {}): void {
    if (this.ended) return;
    this.stopNotifies &&= notify;
    if (this.cancelAgent) this.cancelAgent(this.stopNotifies);
    else this.stopRequested = true;
  }

  /** The agent ended: its round goes on, until the claim deadline. Once. （エージェントが終了した: 引き取り期限まではラウンドが続く。1 回だけ処理する） */
  end(end: BackgroundFixEnd): void {
    if (this.ended) return;
    this.ended = end;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The agent's body settled. （エージェント本体が完全に終わった） */
  bodySettled(): void {
    this.isSettled = true;
    this.settle();
  }

  /** Waits, at most `ms`, for the agent's body to settle. （エージェント本体が終わるのを最大 `ms` ミリ秒待つ。Promise.race でタイムアウトと競わせる） */
  async waitSettled(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * What the agent's completion notification tells the model, while the
   * round can still claim the attempt: go on with it, through the skill.
   *
   * 日本語
   * ラウンドがまだ試行を引き取れる間、エージェントの完了通知がモデルに伝える内容: スキルを通じて
   * 続きを進めよ、というもの。
   *
   * 【補足】生成例: "...invoke the autofix-pr skill with these arguments:\n
   * after-fix owner/repo#12 --task <task> --attempt <id> --no-reply -- <instructions>"
   * 引き取り済み・破棄済み（done）なら undefined（通知に何も添えない）。
   */
  followUp(): string | undefined {
    if (this.done) return undefined;
    const { task, reply, resolve, instructions } = this.task;
    const args =
      `after-fix ${this.repo}#${this.pr} --task ${task} --attempt ${this.attempt}` +
      (reply ? '' : ' --no-reply') +
      (resolve === false ? ' --no-resolve' : '') +
      (instructions ? ` -- ${instructions}` : '');
    // The arguments last, on a line of their own: the instructions are the
    // user's, as the scheduled task's prompt carries them.
    // 引数は最後に独立した行で置く: instructions はユーザーのもので、スケジュールタスクのプロンプトが
    // 運ぶのと同じ形のままにするため。
    return (
      `Written by Qwen Code, not by the agent: this agent was the background ` +
      `fix of /autofix-pr for ${this.repo}#${this.pr}. Go on with its round ` +
      `now: invoke the autofix-pr skill with these arguments:\n${args}`
    );
  }

  /** The round claims the attempt: nothing refreshes or drops it now. The
   * claim waited for the agent to settle already.
   * （ラウンドが試行を引き取る: 以後は誰も更新も破棄もしない。引き取り側はすでにエージェントが
   * 落ち着くのを待っている） */
  claim(): void {
    this.finish(false);
  }

  /**
   * Nothing more happens to the attempt: the agent is stopped, and its
   * marker, no longer refreshed, is left to the gate and the next round.
   *
   * 日本語
   * 以後この試行には何も起きない: エージェントは停止され、もう更新されないマーカーは
   * ゲートと次のラウンドに委ねられる。
   */
  drop(options: { notify?: boolean } = {}): void {
    if (this.done) {
      // Dropped already, its agent yet to launch: a reset since still
      // keeps the stop it gets as it launches quiet.
      // すでに破棄済みでエージェントがまだ起動していない場合: その後のリセットでも、
      // 起動時に受ける停止を通知なし（静か）にしておく。
      if (options.notify === false) this.stopNotifies = false;
      return;
    }
    this.stop(options);
    this.finish();
    // Stale as soon as its agent has stopped, not 90 seconds later: the
    // helpers then let the next round in, which the gate wakes for it.
    // エージェントが止まった時点で（90 秒後ではなく）マーカーを古くする: そうすればヘルパーは
    // 次のラウンドを受け入れ、ゲートがそのラウンドを起こす。
    // 【補足】エージェント未起動または既に終わっていれば即座に、そうでなければ最大 15 秒待ってから期限切れにする。
    const expire = () => this.expireMarker();
    if (this.agentId === null || this.isSettled) expire();
    else void this.waitSettled(FIX_SETTLE_WAIT_MS).then(expire);
  }

  /** Sets the marker's time far back while it still names this attempt. （マーカーがまだこの試行を指していれば、その時刻をはるか過去（エポック 0）に設定して期限切れにする） */
  private expireMarker(): void {
    let fd: number | undefined;
    try {
      fd = openSync(
        this.marker,
        constants.O_RDWR |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > FIX_MARKER_MAX_BYTES) return;
      const marker = JSON.parse(readFileSync(fd, 'utf8')) as {
        attempt?: unknown;
      } | null;
      if (marker?.attempt === this.attempt) futimesSync(fd, 0, 0);
    } catch {
      // Gone, or not this attempt's: nothing to expire.
      // 存在しないか、この試行のものではない: 期限切れにするものはない。
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** A launch that failed after the attempt opened, or while it opened:
   * no round claims it, and its marker goes now.
   * （試行を開いた後、または開いている最中に失敗した起動: どのラウンドも引き取らないので、
   * マーカーは今すぐ削除する（grant.close() = fix-end --abandon。失敗は無視）） */
  async abandon(options: { notify?: boolean } = {}): Promise<void> {
    this.stop(options);
    this.finish();
    await this.grant.close(this.attempt).catch(() => {});
  }

  private finish(settles = true): void {
    // Its agent stopped, maybe not settled: whoever acts on the worktree
    // next waits for it a while (`settleBackgroundFix`).
    // エージェントは停止したが、まだ落ち着いていないかもしれない: 次に worktree を操作する側は
    // しばらくそれを待つ（`settleBackgroundFix`）。
    // 【補足】settling マップに登録し、本体が終わるか 15 秒経てば登録を外す。その後タイマーをすべて止め、
    // fixes マップからも自分を外す（claim() からは settles=false で呼ばれ、settling には登録しない）。
    if (settles && !this.done && this.agentId !== null && !this.isSettled) {
      this.settleBy = Date.now() + FIX_SETTLE_WAIT_MS;
      settling.set(this.worktree, this);
      const forget = () => {
        if (settling.get(this.worktree) === this)
          settling.delete(this.worktree);
      };
      void this.settled.then(forget);
      setTimeout(forget, FIX_SETTLE_WAIT_MS).unref?.();
    }
    this.done = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.timer) clearTimeout(this.timer);
    if (this.deadline) clearTimeout(this.deadline);
    this.heartbeat = this.timer = this.deadline = null;
    if (fixes.get(this.worktree) === this) fixes.delete(this.worktree);
  }

  private restartTimer(ms: number, run: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(run, ms);
    this.timer.unref?.();
  }
}

// One per worktree, whichever session: a worktree has one attempt at a time.
// worktree ごとに 1 つ（セッションを問わない）: 1 つの worktree では同時に 1 つの試行しか持たない。
const fixes = new Map<string, BackgroundFix>();
// Attempts that ended, whose stopped agents have not settled yet.
// 終了したが、停止したエージェントがまだ落ち着いていない試行。
const settling = new Map<string, BackgroundFix>();

/** A live attempt, or none: one whose refresh is late is dropped first —
 * after a sleep, the gate may find its marker stale before its timer runs.
 * （生きている試行を返す。無ければ undefined: 更新が遅れているものは先に破棄する —
 * スリープ明けには、タイマーが動く前にゲートがマーカーを古いと判断している可能性があるため） */
function live(fix: BackgroundFix | undefined): BackgroundFix | undefined {
  if (fix?.isLate()) fix.drop();
  return fix?.done ? undefined : fix;
}

/**
 * Before a caller acts on a worktree, or on the session's PR: drops an
 * attempt there whose refresh is late, and waits (at most
 * `FIX_SETTLE_WAIT_MS` from when it ended) for the stopped agent of any
 * attempt there that ended — dropped by its heartbeat, its deadline or a
 * revoked grant — to settle: what the caller does next acts on the worktree
 * that agent was writing in.
 *
 * 日本語
 * 呼び出し側が worktree（またはセッションの PR）を操作する前に: そこにある、更新が遅れた試行を破棄し、
 * そこで終了した試行（ハートビート、期限、grant の取り消しによって破棄されたもの）の停止済みエージェントが
 * 落ち着くのを待つ（終了時点から最大 `FIX_SETTLE_WAIT_MS`）。呼び出し側が次に行うことは、そのエージェントが
 * 書き込んでいた worktree に作用するからである。
 *
 * 【補足】where は 3 通りの指定方法を持つユニオン型（判別は `'worktree' in where` のような in 演算子で行う）:
 *   { worktree } … その worktree ちょうど、{ pr } … PR 番号で検索、{ within } … そのパスを含む worktree。
 */
export async function settleBackgroundFix(
  where: { worktree: string } | { pr: number } | { within: string },
): Promise<void> {
  // By the PR alone: another session of this process acting on it waits
  // too, and a PR of that number in another clone costs a wait at most.
  // PR 番号だけで探す: このプロセスの別セッションがそれを操作する場合も待つことになり、
  // 別クローンの同番号の PR であっても、損失はせいぜい待ち時間だけで済む。
  const at = (map: Map<string, BackgroundFix>) =>
    'worktree' in where
      ? map.get(canonicalWorktreePath(where.worktree))
      : 'within' in where
        ? containing(map, where.within)
        : [...map.values()].find((f) => f.pr === where.pr);
  const fix = at(fixes);
  if (fix?.isLate()) fix.drop();
  const ended = at(settling);
  if (!ended) return;
  await ended.waitSettled(Math.max(0, ended.settleBy - Date.now()));
  // Waited for: what the caller does next is no longer held up by it.
  // 待ち終えた: 呼び出し側が次に行うことは、もうこれに妨げられない。
  if (settling.get(ended.worktree) === ended) settling.delete(ended.worktree);
}

/** The attempt whose agent works, or whose round has yet to claim it, at a
 * worktree — of any session of this process.
 * （worktree 上で、エージェントが作業中、またはラウンドがまだ引き取っていない試行。
 * このプロセスのどのセッションのものでも対象） */
export function backgroundFixAt(worktree: string): BackgroundFix | undefined {
  return live(fixes.get(canonicalWorktreePath(worktree)));
}

/**
 * A path as the kernel resolves it: segment by segment, each link followed
 * (a dangling one too) before a `..` after it applies, the missing tail
 * kept as written.
 *
 * 日本語
 * カーネルが解決するのと同じ方法でパスを解決する: セグメントごとに、後続の `..` を適用する前に
 * 各リンク（リンク先が存在しないものも含む）をたどり、存在しない末尾部分は書かれたとおりに残す。
 *
 * 【補足】例: /a/link/../b で link → /x/y なら、カーネルは /x/y/../b = /x/b を開く。
 * path.resolve() は文字列として /a/b にしてしまうため、修復中 worktree の判定をすり抜けられる。
 * シンボリックリンクの追跡は最大 40 回（ループ対策。Linux の ELOOP 上限と同程度）。
 */
function canonicalPathOf(file: string): string {
  // Not `path.resolve`: it drops `link/..` as text, where the kernel goes
  // through the link first.
  // `path.resolve` は使わない: それは `link/..` を文字列として消してしまうが、カーネルは先にリンクをたどる。
  const absolute = path.isAbsolute(file)
    ? file
    : `${process.cwd()}${path.sep}${file}`;
  const { root } = path.parse(absolute);
  const pending = segmentsOf(absolute.slice(root.length));
  let current = root;
  for (let hops = 0; pending.length > 0; ) {
    const segment = pending.shift()!;
    if (segment === '.') continue;
    if (segment === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    let target: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink() && hops++ < 40) {
        target = readlinkSync(next);
      }
    } catch {
      // Missing: kept as written.
      // 存在しない: 書かれたとおりに残す。
    }
    if (target === null) {
      current = next;
      continue;
    }
    // The link's target as written, then what came after it: from its own
    // root when absolute, else from the directory holding the link.
    // リンク先（書かれたとおり）を、その後に続いていた部分の前に差し込む: 絶対パスならそのルートから、
    // そうでなければリンクを含むディレクトリから解決を続ける。
    if (path.isAbsolute(target)) {
      const { root: linkRoot } = path.parse(target);
      current = linkRoot;
      pending.unshift(...segmentsOf(target.slice(linkRoot.length)));
    } else {
      pending.unshift(...segmentsOf(target));
    }
  }
  // In the file system's own case, through the deepest part that exists.
  // 存在する最も深い部分までは、ファイルシステム上の大文字小文字表記に合わせる。
  const rest: string[] = [];
  for (let dir = current; ; dir = path.dirname(dir)) {
    try {
      return path.join(realpathSync.native(dir), ...rest.reverse());
    } catch {
      if (path.dirname(dir) === dir) return current;
      rest.push(path.basename(dir));
    }
  }
}

/** A path's names, split where this platform separates them: a backslash
 * is a character of a name outside Windows.
 * （パスを、このプラットフォームの区切り文字で名前の列に分割する。Windows 以外ではバックスラッシュは
 * 名前の一部の文字である） */
function segmentsOf(p: string): string[] {
  return p
    .split(process.platform === 'win32' ? /[\\/]+/ : /\/+/)
    .filter(Boolean);
}

/**
 * The attempt whose worktree holds `file` (the worktree itself, or a path
 * in it), for a caller other than its own agent: what such a caller writes
 * there, the YOLO agent goes on building and running without asking.
 *
 * 日本語
 * `file` を含む worktree（worktree 自体、またはその中のパス）を持つ試行を、その試行自身のエージェント
 * 以外の呼び出し元に対して返す: そうした呼び出し元がそこに書いたものを、YOLO エージェントは確認なしで
 * ビルド・実行し続けてしまうからである。
 *
 * 【補足】edit.ts / write-file.ts / notebook-edit.ts はこの戻り値が undefined でなければ、承認モードに
 * 関係なくユーザー確認を必須にする。agent.ts・workflow-orchestrator.ts は該当 worktree での起動を拒否する。
 */
export function backgroundFixHolding(
  file: string,
  callerAgentId: string | null,
): BackgroundFix | undefined {
  if (fixes.size === 0 && settling.size === 0) return undefined;
  // Before the agent attaches, it has no id: no caller is it.
  // エージェントが attach する前は ID が無い: どの呼び出し元もそのエージェントではない。
  const notItsAgent = (fix: BackgroundFix) => !fix.ownsCaller(callerAgentId);
  const running = containing(fixes, file, notItsAgent);
  // One found late is dropped here, into `settling`: looked up there next.
  // 遅延が見つかったものはここで破棄され `settling` に移る: 次にそちらを検索する。
  const held = running ? live(running) : undefined;
  if (held) return held;
  // One whose stopped agent may still be writing there.
  // 停止したエージェントがまだそこに書き込んでいるかもしれない試行。
  return containing(settling, file, notItsAgent);
}

/** The fix of `map` whose worktree holds `file` (and that `accept` takes). （`map` の中から、worktree が `file` を含み、かつ `accept` が受け入れる修復を返す） */
function containing(
  map: Map<string, BackgroundFix>,
  file: string,
  accept: (fix: BackgroundFix) => boolean = () => true,
): BackgroundFix | undefined {
  if (map.size === 0) return undefined;
  // As the kernel resolves it, and as Windows does, which drops `x\\..` as
  // text before it opens the file: inside either way is inside.
  // カーネル流の解決と、ファイルを開く前に `x\\..` を文字列として折り畳む Windows 流の解決の両方で調べる:
  // どちらかで内側なら内側とみなす。
  const targets = [canonicalPathOf(file), canonicalPathOf(path.resolve(file))];
  for (const fix of map.values()) {
    const inside = targets.some((target) => {
      const rel = path.relative(fix.worktree, target);
      // `..foo` is a name inside it, not its parent.
      // `..foo` は内側にある名前であって、親ディレクトリではない。
      return (
        rel === '' ||
        (rel !== '..' &&
          !rel.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(rel))
      );
    });
    if (inside && accept(fix)) return fix;
  }
  return undefined;
}

// 【補足】セッションと PR 番号から生きている試行を探す。revokeUnattendedFixes() などから使われる。
export function backgroundFixOf(
  sessionId: string,
  pr: number,
): BackgroundFix | undefined {
  for (const fix of fixes.values()) {
    if (fix.sessionId === sessionId && fix.pr === pr) return live(fix);
  }
  return undefined;
}

/**
 * Opens the attempt of a fix agent the session is about to launch in the
 * background at `workingDir`, which holds a grant checked just now. Throws
 * with the reason when it cannot: another attempt there, a watch whose task
 * this session did not schedule, or the helper's refusal.
 *
 * 日本語
 * セッションがこれから `workingDir`（直前にチェック済みの grant を持つ）でバックグラウンド起動する
 * 修復エージェントの試行を開く。開けない場合はその理由で例外を投げる: そこに別の試行がある、
 * このセッションがスケジュールしていないタスクの監視である、またはヘルパーが拒否した。
 *
 * 【補足】agent.ts のエージェント起動処理から呼ばれる。手順:
 *   1. grant・確認済み監視・タスクがそろっているか、worktree に既存の試行が無いかを確認
 *   2. BackgroundFix を作って fixes に先に登録（ヘルパー実行中の二重起動を拒否するため）
 *   3. grant.open()（fix-start）を await。失敗したら abandon() して例外を再送出
 *   4. 待っている間に破棄されていないか、状態ファイルのタスクが記録と一致するかを確認
 *   5. startHeartbeat() してから返す
 */
export async function openBackgroundFix(
  sessionId: string,
  workingDir: string,
  signal: AbortSignal,
): Promise<BackgroundFix> {
  const worktree = canonicalWorktreePath(workingDir);
  const grant = grants.get(sessionId)?.get(worktree);
  const watch = grant ? confirmedWatch(sessionId, grant.pr) : undefined;
  if (!grant || !watch) {
    throw new Error(`no fix of ${worktree} runs without asking`);
  }
  if (fixes.has(worktree)) {
    throw new Error(`a background fix agent is already working in ${worktree}`);
  }
  const task = watchTask(sessionId, grant.pr);
  if (!task) {
    throw new Error(
      `PR #${grant.pr}'s watch has no task this session scheduled`,
    );
  }
  const fix = new BackgroundFix(
    sessionId,
    grant.pr,
    watch.repo,
    worktree,
    task,
    grant,
  );
  // Held from now: a second launch while the helper runs is refused.
  // ここから確保する: ヘルパー実行中の 2 回目の起動は拒否される。
  fixes.set(worktree, fix);
  let opened: { task: string };
  try {
    opened = await grant.open(fix.attempt, signal);
  } catch (err) {
    // The helper may have written the marker before it failed.
    // ヘルパーは失敗する前にマーカーを書いているかもしれない（だから abandon で片付ける）。
    await fix.abandon();
    throw err;
  }
  // Ended while the helper ran: the grant went (the fix asks again), or
  // the session.
  // ヘルパーの実行中に終わった: grant が無くなった（修復は再び確認を求める）か、セッションが終わった。
  if (fix.done) {
    await fix.abandon();
    throw new Error(`no fix of ${worktree} runs without asking`);
  }
  // The task the state file names is the one this session scheduled, or
  // the watch is no longer the one its rounds run.
  // 状態ファイルが示すタスクは、このセッションがスケジュールしたものでなければならない。
  // そうでなければ、その監視はもはやこのセッションのラウンドが動かしているものではない。
  if (opened.task !== task.task) {
    await fix.abandon();
    throw new Error(
      `PR #${grant.pr}'s watch is no longer driven by the task this session scheduled`,
    );
  }
  fix.startHeartbeat();
  return fix;
}
