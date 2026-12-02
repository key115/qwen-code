/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `.qwen/loop.md` 駆動の `/loop` で、スケジューラーが発火させた
// センチネル（`<<loop.md>>` / `<<loop.md-dynamic>>`）を、モデルに送る実際のテキストへ展開する。
// - 初回や loop.md が変わったときはタスク一覧の全文（FULL）、変わっていなければ一行の短い
//   リマインダー（SHORT）を返し、プロンプトキャッシュ（会話の先頭部分の再利用）を効かせて安く保つ。
// - loop.md が無い場合は自律ループ（autonomous-loop.ts）のプリアンブルに収束する。
// - 主な呼び出し元: packages/cli/src/acp-integration/session/Session.ts（#getLoopTickResolver）、
//   packages/cli/src/serve/hosted-loop-session.ts。packages/core/src/index.ts から再エクスポートされている。
// - ファイル読み込み自体は loop-task-file.ts の readLoopTaskFile() が担当。

import * as path from 'node:path';
import { tildeifyPath } from '../../../utils/paths.js';
import {
  LOOP_TASK_FILE_MAX_BYTES,
  readLoopTaskFile,
  type LoopTaskFileSource,
} from './loop-task-file.js';
import {
  AUTONOMOUS_PREAMBLE,
  AUTONOMOUS_PREAMBLE_MARKER,
  CRON_REARM,
  autonomousTickText,
  keepAliveRearm,
  type LoopMode,
} from './autonomous-loop.js';

// 【補足】autonomous-loop.ts の公開シンボルを再エクスポートし、このモジュールだけ import すれば
// loop.md 系と自律系の両方を扱えるようにしている。
export {
  AUTONOMOUS_SENTINEL_CRON,
  AUTONOMOUS_SENTINEL_DYNAMIC,
  AutonomousLoopTickResolver,
  detectAutonomousSentinel,
} from './autonomous-loop.js';
export type { LoopMode } from './autonomous-loop.js';

/**
 * Fire-time resolver for `.qwen/loop.md`-driven loops.
 *
 * A `/loop` whose scheduled prompt is one of these sentinels re-reads loop.md
 * on every fire and gets either the FULL task block (first delivery, or whenever
 * the file changed) or a one-line SHORT reminder (unchanged) — so the task list
 * is paid for once into the cached message-prefix and later ticks stay cheap.
 *
 * Divergence from the upstream design this mirrors: the `lastContent` cache is
 * held per Session instance (not a module singleton) so it scopes to one
 * conversation and resets cleanly with that conversation's context (compaction).
 * Change-detection is full content equality, not mtime/hash, so edit and
 * delete→recreate both re-expand for free.
 *
 * 日本語
 * `.qwen/loop.md` 駆動ループのための、発火時リゾルバー。
 *
 * スケジュールされたプロンプトがこれらのセンチネルである `/loop` は、発火のたびに loop.md を
 * 読み直し、タスクブロック全文（FULL: 初回配信時、またはファイルが変わったとき）か、一行の
 * 短いリマインダー（SHORT: 変化なし）のどちらかを受け取る。これによりタスク一覧のコストは
 * キャッシュされるメッセージ先頭部分に一度だけ払えばよく、以降のティックは安く済む。
 *
 * 手本にした上流設計との相違点: `lastContent` キャッシュはモジュールのシングルトンではなく
 * Session インスタンスごとに持つ。そのため 1 つの会話にスコープされ、その会話のコンテキスト
 * （コンパクション）と一緒にきれいにリセットされる。変更検出は mtime やハッシュではなく内容全体の
 * 等価比較なので、編集も削除→再作成も追加コストなしで再展開される。
 */

// 【補足】loop.md 駆動ループのセンチネル。cron 版と dynamic（LoopWakeup で自己ペース）版。
export const LOOP_SENTINEL_CRON = '<<loop.md>>';
export const LOOP_SENTINEL_DYNAMIC = '<<loop.md-dynamic>>';

// 【補足】LoopTickResolver のコンストラクタ引数（依存の注入）。
export interface LoopTickResolverDeps {
  /** Pass `config.getWorkingDir()` — loop.md is resolved against the cwd. （`config.getWorkingDir()` を渡す。loop.md は作業ディレクトリ基準で探す） */
  projectRoot: string;
  /** Home-candidate confinement root: `$QWEN_HOME` when set, else `$HOME`. （ホーム候補の閉じ込めルート。`$QWEN_HOME` があればそれ、なければ `$HOME`） */
  homeDir: string;
  /**
   * QWEN_HOME-aware global dir holding the home `loop.md` (`Storage.getGlobalQwenDir()`).
   * Omitted → defaults to `<homeDir>/.qwen` inside readLoopTaskFile.
   *
   * 日本語
   * ホームの `loop.md` を置く、QWEN_HOME 対応のグローバルディレクトリ（`Storage.getGlobalQwenDir()`）。
   * 省略時は readLoopTaskFile 内で `<homeDir>/.qwen` になる。
   */
  homeQwenDir?: string;
  /**
   * Pass `() => config.isTrustedFolder()`. Re-evaluated on every `resolve()`,
   * never captured once: `isTrustedFolder()` is not process-stable in IDE
   * sessions (a workspace-trust update can flip it), and a trusted→untrusted
   * flip must immediately stop reading the repo-controlled project
   * `.qwen/loop.md` (the user-owned `~/.qwen/loop.md` still is read).
   *
   * 日本語
   * `() => config.isTrustedFolder()` を渡す。値を一度だけ取り込まず、`resolve()` のたびに評価し直す:
   * IDE セッションでは `isTrustedFolder()` はプロセス中ずっと一定とは限らず（ワークスペース信頼の
   * 更新で切り替わり得る）、信頼→非信頼に変わったら、リポジトリ制御のプロジェクト `.qwen/loop.md`
   * の読み込みを直ちにやめなければならない（ユーザー所有の `~/.qwen/loop.md` は引き続き読む）。
   */
  allowProjectFile: () => boolean;
}

// 【補足】1 ティック分の解決結果。呼び出し側は modelText をモデルへ送り、届いたら markDelivered() を呼ぶ。
export interface LoopTickResult {
  /** Text to deliver to the model in place of the sentinel prompt. （センチネルのプロンプトの代わりにモデルへ届けるテキスト） */
  modelText: string;
  /** True when the full task block was delivered (vs a short reminder). （タスクブロック全文を届けた場合は true（短いリマインダーなら false）） */
  full: boolean;
  /** Non-absolute label for the matched candidate (e.g. "project loop.md"),
   * when present — safe for logs/UI that must not leak the absolute path, and
   * doubles as the "a loop.md was found" flag for callers.
   * （一致した候補の、絶対パスではないラベル（例: "project loop.md"）。絶対パスを漏らしてはならない
   * ログや UI でも安全に使え、呼び出し側にとっては「loop.md が見つかった」フラグも兼ねる。） */
  sourceLabel?: string;
  /** True ONLY for buildTransientErrorTick: a loop.md exists but could not be
   * read THIS tick (a transient EACCES/EIO or editor/AV lock), as distinct from
   * the genuinely-absent no-op (where this stays false). Lets the caller's echo
   * say "temporarily unavailable" instead of "not present". Carries no errno or
   * path — those stay in the modelText note and LOCAL debug logs only.
   * （buildTransientErrorTick のときだけ true: loop.md は存在するが、このティックでは読めなかった
   * （一時的な EACCES/EIO、エディタやウイルス対策ソフトのロック）。本当に存在しない場合の no-op
   * （こちらは false のまま）と区別する。呼び出し側の表示で「存在しない」ではなく「一時的に利用不可」と
   * 言えるようにするため。errno やパスは持たない — それらは modelText の注記とローカルのデバッグログにだけ残る。） */
  transientError?: boolean;
  /** True when this tick is an autonomous-mode tick (a `<<autonomous-loop*>>`
   * fire, or a loop.md sentinel whose file is gone and has converged on the
   * autonomous preamble). Lets the caller's echo label it distinctly.
   * （このティックが自律モードのティックなら true（`<<autonomous-loop*>>` の発火、または
   * loop.md が消えて自律プリアンブルに収束した loop.md センチネル）。呼び出し側の表示で区別できるようにする。） */
  autonomous?: boolean;
}

// 【補足】loop.md が上限を超えて切り詰められたときに本文末尾へ付ける警告（モデル向け）。
const TRUNCATION_WARNING = `> WARNING: loop.md was truncated to ${LOOP_TASK_FILE_MAX_BYTES} bytes. Keep the task list concise.`;

// 【補足】全文配信時にタスクブロックの直前に置く導入文。
const INTRO =
  'The user configured a loop-tasks file. Work through the tasks defined below; these are the instructions for this tick and every subsequent tick (the reminder on later fires refers back to this message).';

// Mode-specific pacing guidance. Appended to BOTH the full block and the short
// reminder — the no-op/re-arm instruction applies on every tick.
// 日本語
// モード別のペーシング指示。全文ブロックと短いリマインダーの「両方」に付ける —
// no-op / 再予約の指示はすべてのティックに当てはまるため。
const PACING_SUFFIX: Record<LoopMode, string> = {
  cron: CRON_REARM,
  dynamic: `You scheduled this tick via LoopWakeup (not a recurring cron). To keep the loop alive, call LoopWakeup again at the end of this turn with prompt set to the literal sentinel \`${LOOP_SENTINEL_DYNAMIC}\` — otherwise the loop ends after this tick.`,
};

// Preamble for the UNCHANGED-tick reminder, which points back to the full block
// delivered on an earlier fire. NOT used on the first/changed full delivery,
// where the block is present in THIS message — there is no "earlier" to refer
// back to, so claiming the contents were established earlier would contradict
// the INTRO that sits right above them.
// 日本語
// 変化なしティックのリマインダー用の前置き。以前の発火で配信した全文ブロックを指し示す。
// 初回・変更時の全文配信では使わない。そのときはブロックが「このメッセージ内」にあり、
// 指し示す「以前」が存在しないので、内容が以前に示されたと書くと、すぐ上の INTRO と矛盾してしまう。
const SHORT_REMINDER_PREAMBLE =
  'Work the tasks from the loop.md contents established earlier in this conversation. If you cannot find them, treat this as a no-op tick.';

/**
 * The single H1 for every tick variant (full block, short reminder, absent), so
 * they share one heading style and the dynamic-pacing suffix lives in one place.
 * `sourceLabel` (set only on a full-block delivery) is a relative label like
 * "project loop.md", never the absolute path — so the resolved file location
 * isn't leaked to the model/API provider.
 *
 * 日本語
 * すべてのティック種別（全文ブロック、短いリマインダー、ファイル無し）で共通の唯一の H1 見出し。
 * 見出しのスタイルをそろえ、dynamic ペーシングの接尾辞を一か所にまとめる。
 * `sourceLabel`（全文配信時のみ設定）は "project loop.md" のような相対ラベルで、絶対パスではない —
 * 解決したファイルの場所がモデルや API プロバイダーに漏れないようにするため。
 */
function tickHeading(
  mode: LoopMode,
  opts: { sourceLabel?: string; absent?: boolean; unavailable?: boolean } = {},
): string {
  // `unavailable` (transient read failure) is distinct from `absent`: the file
  // exists but couldn't be read THIS tick, so the heading must not claim it's gone.
  // 日本語
  // `unavailable`（一時的な読み取り失敗）は `absent`（存在しない）とは別物: ファイルは存在するが
  // このティックでは読めなかったので、見出しで「無くなった」と主張してはならない。
  const subject = opts.unavailable
    ? 'loop.md unavailable'
    : opts.absent
      ? 'loop.md absent'
      : opts.sourceLabel
        ? `loop.md tasks from ${opts.sourceLabel}`
        : 'loop.md tasks';
  const base = `# /loop tick — ${subject}`;
  return mode === 'dynamic' ? `${base} (dynamic pacing)` : base;
}

/** Model-safe relative label per source — exhaustive, so a new loop.md
 * candidate added to readLoopTaskFile won't compile until it gets a label
 * (rather than silently mislabelling it).
 * （source ごとのモデル向けに安全な相対ラベル。網羅的なので、readLoopTaskFile に loop.md の候補が
 * 追加されると、ラベルが付くまでコンパイルが通らない（黙って誤ったラベルを付けることはない）。） */
const SOURCE_LABELS: Record<LoopTaskFileSource, string> = {
  project: 'project loop.md',
  home: 'home loop.md',
};

// Per-mode tail for a TRANSIENT-failure no-op tick (buildTransientErrorTick):
// "treat this as a no-op" + the mode's re-arm. A genuinely-absent loop.md does
// NOT use this — it converges on absentAutonomousTickText (run the autonomous
// check, not a no-op).
// 日本語
// 一時的失敗による no-op ティック（buildTransientErrorTick）用のモード別末尾文:
// 「no-op ティックとして扱え」+ そのモードの再予約指示。本当に loop.md が存在しない場合は
// これを使わない — absentAutonomousTickText に収束する（no-op ではなく自律チェックを実行させる）。
// 【補足】名前は ABSENT_TAIL だが、現在は一時的失敗の経路でのみ使われる（歴史的経緯による命名と思われる【推測】）。
const ABSENT_TAIL: Record<LoopMode, string> = {
  cron: 'Treat this as a no-op tick; the recurring cron fires the next tick automatically.',
  dynamic: `Treat this as a no-op tick. To pick it up if it is recreated, call LoopWakeup again with prompt set to the literal sentinel \`${LOOP_SENTINEL_DYNAMIC}\` — otherwise the loop ends after this tick.`,
};

/** Detect whether a scheduled prompt is a loop.md sentinel, and which mode. （スケジュールされたプロンプトが loop.md センチネルか、どのモードかを判定する。該当しなければ null） */
export function detectLoopSentinel(prompt: string): LoopMode | null {
  const trimmed = prompt.trim();
  if (trimmed === LOOP_SENTINEL_DYNAMIC) {
    return 'dynamic';
  }
  if (trimmed === LOOP_SENTINEL_CRON) {
    return 'cron';
  }
  return null;
}

// Shared self-paced re-arm instruction; the loop.md and autonomous dynamic ticks
// differ only in the sentinel the model re-arms with, so build both from one
// template to keep them in lockstep.
// `keepAliveRearm` itself lives in autonomous-loop.ts so the interactive TUI
// path can expand autonomous sentinels without importing loop.md file readers.
//
// 日本語
// 共通の自己ペース再予約指示。loop.md 版と自律版の dynamic ティックは、モデルが再予約に使う
// センチネルだけが違うので、1 つのテンプレートから両方を作って足並みをそろえる。
// `keepAliveRearm` 自体は autonomous-loop.ts にあり、対話 TUI の経路が loop.md の読み込み処理を
// import せずに自律センチネルを展開できるようにしている。

// Re-arm guidance for an absent-loop.md tick that has converged on autonomous
// mode: re-arm the LOOP.MD sentinel (not the autonomous one) so a recreated file
// is picked up on the next fire.
// 日本語
// loop.md が無く自律モードに収束したティック用の再予約指示: 自律用ではなく「loop.md の」センチネルで
// 再予約させ、ファイルが再作成されたら次の発火で拾えるようにする。
const ABSENT_AUTONOMOUS_REARM: Record<LoopMode, string> = {
  cron: PACING_SUFFIX.cron,
  dynamic: keepAliveRearm(
    LOOP_SENTINEL_DYNAMIC,
    'To pick up loop.md if it is recreated',
  ),
};

/** The tick text for an absent loop.md that converges on autonomous mode — like
 * a pure autonomous tick but headed "loop.md absent" and re-arming the loop.md
 * sentinel so a recreated file is picked up. It says "run the autonomous check",
 * NOT an unconditional no-op: the no-op wording would contradict the preamble
 * prepended on the first fire (and the dedup tick that follows it).
 * （loop.md が無く自律モードに収束したときのティック文。純粋な自律ティックに似ているが、見出しは
 * "loop.md absent" で、loop.md センチネルで再予約させるので、ファイルが再作成されれば拾われる。
 * 文言は「自律チェックを実行せよ」であり、無条件の no-op ではない: no-op の文言だと、初回発火で
 * 前置されるプリアンブル（とその後の重複排除されたティック）と矛盾してしまうため。） */
function absentAutonomousTickText(mode: LoopMode, locations: string): string {
  return `${tickHeading(mode, { absent: true })}\nloop.md is not currently present at ${locations}. Run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick and stop immediately. ${ABSENT_AUTONOMOUS_REARM[mode]}`;
}

/** Trim a truncated body back to its last full line before the warning tail. （切り詰められた本文を、警告を付ける前に最後の完全な行まで戻す） */
function cutToLastNewline(content: string): string {
  const cut = content.lastIndexOf('\n');
  // `> 0`, not `>= 0`: when the only newline is at index 0 (or there is none),
  // there is no complete line to keep, so cutting would empty the body and leave
  // the INTRO promising tasks that aren't there. Keep the (truncated) content
  // instead — only a genuine trailing partial line (newline at index > 0) is
  // dropped so the warning never glues onto a half-line.
  // 日本語
  // `>= 0` ではなく `> 0`: 唯一の改行が位置 0 にある（または改行が無い）場合、残すべき完全な行が
  // 無いので、切ると本文が空になり、INTRO が存在しないタスクを約束することになる。その場合は
  // （切り詰め済みの）内容をそのまま残す。本当に末尾が途中の行である場合（改行の位置 > 0）だけ
  // それを落とし、警告が中途半端な行にくっつかないようにする。
  return cut > 0 ? content.slice(0, cut) : content;
}

// 【補足】loop.md 駆動ループの発火時リゾルバー本体。セッション（会話）ごとに 1 インスタンス作られる。
// 典型的な 1 ティックの流れ:
// 1. スケジューラー発火 → 呼び出し側が detectLoopSentinel() / detectAutonomousSentinel() で判定
// 2. resolve(mode) または resolveAutonomous(mode) で modelText を得る（#pendingContent に候補を記録）
// 3. modelText をモデルへ送り、届いたら markDelivered() で #lastContent に確定
// 4. 会話がコンパクションされたら resetCache() で全文を再配信させる
export class LoopTickResolver {
  // What the model has actually received. Drives full-vs-reminder detection.
  // モデルが実際に受け取った内容。全文かリマインダーかの判定に使う。
  // 【補足】型は「loop.md の内容文字列」「自律プリアンブル配信済みマーカー（Symbol）」「null（未配信）」のユニオン。
  #lastContent: string | typeof AUTONOMOUS_PREAMBLE_MARKER | null = null;
  // The most recent resolve()'s content, committed to #lastContent only once
  // the caller confirms it reached the model (markDelivered) — so a tick that
  // is aborted between resolve() and delivery can't poison the cache into
  // sending a dangling short reminder next time.
  // 日本語
  // 直近の resolve() で用意した内容。呼び出し側がモデルへ届いたことを確認したとき（markDelivered）に初めて
  // #lastContent に確定する — resolve() と配信の間で中断されたティックが、次回に宙ぶらりんの短い
  // リマインダー（全文を見ていないのに「前に示した内容」を指すもの）を送るようキャッシュを汚さないため。
  #pendingContent: string | typeof AUTONOMOUS_PREAMBLE_MARKER | null = null;
  // Instance-scoped fs.realpath cache for the confinement boundaries, handed to
  // readLoopTaskFile. Tying it to the resolver (a fresh Map per /cd rebuild,
  // cleared by resetCache) keeps the per-tick perf win while staying
  // invalidatable — a module-global cache would pin a stale boundary in a
  // long-lived process after a /cd or symlink re-point.
  // 日本語
  // 閉じ込め境界の fs.realpath をインスタンス単位でキャッシュし、readLoopTaskFile に渡す。
  // リゾルバーに結びつける（/cd での再構築ごとに新しい Map、resetCache でクリア）ことで、ティックごとの
  // 性能向上を保ちつつ無効化できる状態にしている — モジュールグローバルなキャッシュだと、長寿命の
  // プロセスで /cd やシンボリックリンクの付け替え後も古い境界を握り続けてしまう。
  readonly #realDirCache = new Map<string, Promise<string>>();

  // 【補足】`private readonly deps` はパラメータプロパティ（引数宣言と同時にフィールドを定義・代入する
  // TypeScript の省略記法。Java でいうコンストラクタ内の this.deps = deps を自動で行う）。
  constructor(private readonly deps: LoopTickResolverDeps) {}

  /** Forget the delivered content so the next fire re-delivers the full block
   * — called when the conversation is compacted (fresh context).
   * （配信済み内容を忘れ、次の発火で全文ブロックを再配信させる — 会話がコンパクションされたとき
   * （新しいコンテキスト）に呼ばれる。） */
  resetCache(): void {
    this.#lastContent = null;
    this.#pendingContent = null;
    // A reset may follow a /cd or symlink change, so drop the cached boundary
    // realpaths too and re-resolve them on the next tick.
    // リセットは /cd やシンボリックリンクの変更の後に来ることがあるので、キャッシュした境界の
    // realpath も捨て、次のティックで解決し直す。
    this.#realDirCache.clear();
  }

  /** Commit the last resolve()'s content once it has reached the model. （直近の resolve() の内容がモデルに届いたら、それを確定する） */
  markDelivered(): void {
    if (this.#pendingContent !== null) {
      this.#lastContent = this.#pendingContent;
    }
  }

  /** Expand an autonomous tick: the full preamble + tick text on the first
   * delivery, then only the short tick text once the preamble was committed
   * (markDelivered sets #lastContent to the shared marker). Shared by a pure
   * autonomous fire and the absent-loop.md convergence in resolve(), so the
   * preamble is delivered once across both.
   * （自律ティックを展開する: 初回配信ではプリアンブル全文 + ティック文、プリアンブルが確定した後
   * （markDelivered が #lastContent を共有マーカーにする）は短いティック文だけ。純粋な自律発火と、
   * resolve() 内の loop.md 不在時の収束の両方で共有されるので、両者を通してプリアンブルは一度だけ配信される。） */
  #autonomousTick(tickText: string): LoopTickResult {
    // Set the marker in BOTH branches (like resolve() sets #pendingContent above
    // its short/full split): the short branch must also refresh it, or a stale
    // value left by a previously-aborted full tick would be committed by the next
    // markDelivered() and poison a later fire into a dangling short reminder.
    // 日本語
    // マーカーは「両方の」分岐で設定する（resolve() が短い/全文の分岐の前で #pendingContent を設定するのと同様）。
    // 短い分岐でも更新しないと、以前に中断された全文ティックが残した古い値が次の markDelivered() で
    // 確定され、後の発火が宙ぶらりんの短いリマインダーになってしまう。
    this.#pendingContent = AUTONOMOUS_PREAMBLE_MARKER;
    if (this.#lastContent === AUTONOMOUS_PREAMBLE_MARKER) {
      return { modelText: tickText, full: false, autonomous: true };
    }
    return {
      modelText: `${AUTONOMOUS_PREAMBLE}\n${tickText}`,
      full: true,
      autonomous: true,
    };
  }

  /** Resolve an autonomous-loop sentinel fire (a bare `/loop`, no loop.md).
   * Synchronous — the preamble is static; only the dedup state is consulted.
   * （自律ループのセンチネル発火（loop.md なしの素の `/loop`）を解決する。
   * 同期処理 — プリアンブルは静的で、参照するのは重複排除の状態だけ。） */
  resolveAutonomous(mode: LoopMode): LoopTickResult {
    return this.#autonomousTick(autonomousTickText(mode));
  }

  /** MODEL-FACING label for the home loop.md location. Mirrors
   * readLoopTaskFile's home candidate (`<homeQwenDir>/loop.md`) so the absent
   * reminder — and the caller's sanitized resolve-error — names the location
   * actually checked (QWEN_HOME-aware), but must NEVER surface a raw absolute
   * path: it flows into model/API text, leaking the host's filesystem layout.
   *   - under $HOME             → tilde-abbreviated `~/.qwen/loop.md`;
   *   - relocated via $QWEN_HOME → the literal `$QWEN_HOME/loop.md`, not the
   *     resolved dir (`tildeifyPath` only abbreviates $HOME, so it's a no-op for
   *     a $QWEN_HOME outside $HOME and would otherwise pass the path through);
   *   - any other out-of-$HOME dir → a generic placeholder, never the path.
   * The real absolute path stays in LOCAL debug logs only.
   *
   * 日本語
   * ホームの loop.md の場所を示す「モデル向け」ラベル。readLoopTaskFile のホーム候補
   * （`<homeQwenDir>/loop.md`）と対応させ、不在時のリマインダー（と呼び出し側でサニタイズした解決エラー）が
   * 実際に確認した場所（QWEN_HOME 考慮）を示すようにする。ただし生の絶対パスは「決して」出さない:
   * それはモデル/API 向けテキストに流れ、ホストのファイルシステム構成を漏らすからである。
   *   - $HOME 配下 → チルダ省略形 `~/.qwen/loop.md`
   *   - $QWEN_HOME で移動されている → 解決後のディレクトリではなく文字どおり `$QWEN_HOME/loop.md`
   *     （`tildeifyPath` は $HOME しか省略しないので、$HOME 外の $QWEN_HOME には効かず、
   *     そのままだとパスがそのまま通ってしまう）
   *   - それ以外の $HOME 外ディレクトリ → 汎用のプレースホルダー。パスは出さない。
   * 実際の絶対パスはローカルのデバッグログにだけ残る。
   */
  homeLoopLabel(): string {
    const homeQwenDir =
      this.deps.homeQwenDir ?? path.join(this.deps.homeDir, '.qwen');
    const homeLoopPath = path.join(homeQwenDir, 'loop.md');

    const tildeified = tildeifyPath(homeLoopPath);
    if (tildeified !== homeLoopPath) {
      return tildeified.replace(/\\/g, '/');
    }
    // Outside $HOME: tildeifyPath was a no-op. When $QWEN_HOME relocated the
    // global dir (homeQwenDir is its resolved value), report the literal env-var
    // name — never the absolute path. The home candidate is always
    // `<homeQwenDir>/loop.md`, so swap the whole resolved dir for `$QWEN_HOME` and
    // re-attach the user-facing POSIX slash + basename directly. Deriving the tail from the
    // resolved path's length instead mishandles edge dirs: a trailing slash
    // (`$QWEN_HOME=/x/.qwen/`) over-counts the separator, and a filesystem-root
    // homeQwenDir (`$QWEN_HOME=/` → homeLoopPath `/loop.md`, dirname `/`) drops the
    // leading separator — both garbling the tail into `$QWEN_HOMEloop.md`.
    // 日本語
    // $HOME 外: tildeifyPath は何もしなかった。$QWEN_HOME がグローバルディレクトリを移している場合
    // （homeQwenDir はその解決値）、絶対パスではなく環境変数名をそのまま示す。ホーム候補は常に
    // `<homeQwenDir>/loop.md` なので、解決済みディレクトリ全体を `$QWEN_HOME` に置き換え、ユーザー向けの
    // POSIX 区切り + ファイル名を直接付け直す。解決済みパスの長さから末尾を切り出す方法だと端のケースで
    // 誤る: 末尾スラッシュ（`$QWEN_HOME=/x/.qwen/`）では区切りを数えすぎ、ファイルシステムのルート
    // （`$QWEN_HOME=/` → homeLoopPath が `/loop.md`、dirname が `/`）では先頭の区切りを落とし、
    // どちらも末尾が `$QWEN_HOMEloop.md` のように崩れる。
    if (process.env['QWEN_HOME']) {
      return '$QWEN_HOME/loop.md';
    }
    return 'the configured global loop.md';
  }

  /** The checked-candidate "where" string shared by the absent reminder and the
   * caller's sanitized resolve-error. Names the project candidate ONLY when it
   * was actually read (`projectChecked` — a trusted folder), so neither path can
   * claim `.qwen/loop.md (project)` for an untrusted folder where the project
   * file is skipped. The home label is the QWEN_HOME-aware, never-absolute
   * homeLoopLabel(). Single source of truth so the two messages can't drift.
   * （不在時のリマインダーと、呼び出し側でサニタイズした解決エラーとで共有する「確認した候補の場所」文字列。
   * プロジェクト候補は実際に読んだとき（`projectChecked` — 信頼されたフォルダー）だけ挙げるので、
   * プロジェクトファイルをスキップした非信頼フォルダーで `.qwen/loop.md (project)` と主張することはない。
   * ホームのラベルは QWEN_HOME 対応で絶対パスを含まない homeLoopLabel()。2 つのメッセージがずれないよう
   * 唯一の情報源にしている。） */
  absentLocations(projectChecked: boolean): string {
    const homeLabel = this.homeLoopLabel();
    return projectChecked
      ? `.qwen/loop.md (project) or ${homeLabel} (home)`
      : `${homeLabel} (home)`;
  }

  /** A model-facing no-op tick for a loop.md that is unreadable THIS tick (a
   * transient read failure — see buildTransientErrorTick). Clears the
   * change-detection caches so a later successful tick re-delivers the FULL block
   * instead of a dangling short reminder. A genuinely-absent loop.md no longer
   * routes here — it converges on the autonomous preamble in resolve().
   * （このティックで読めない loop.md 用の、モデル向け no-op ティック（一時的な読み取り失敗 —
   * buildTransientErrorTick 参照）。変更検出キャッシュをクリアし、後で読めたティックが宙ぶらりんの
   * 短いリマインダーではなく全文ブロックを再配信するようにする。本当に存在しない loop.md はもう
   * ここへは来ない — resolve() 内で自律プリアンブルに収束する。）
   * 【補足】#lastContent が自律マーカーのときは消さない: プリアンブルは既に届いているので再送不要なため。 */
  #noOpTick(modelText: string, transientError = false): LoopTickResult {
    this.#pendingContent = null;
    if (this.#lastContent !== AUTONOMOUS_PREAMBLE_MARKER) {
      this.#lastContent = null;
    }
    return { modelText, full: false, transientError };
  }

  /**
   * No-op tick for a transient, non-whitelisted read error (EACCES/EIO, or a
   * Windows editor/AV briefly locking loop.md). Mirrors the absent tick — same
   * heading + the mode's re-arm tail (ABSENT_TAIL) — so a `dynamic` loop still
   * re-arms LoopWakeup and survives the hiccup instead of dying silently: its
   * firing wakeup was already consumed by the scheduler, and only the
   * end-of-turn re-arm keeps it alive, so a thrown turn ends the loop forever.
   * `cron` callers don't use this (they re-fire on their own next interval).
   * `projectChecked` is the trust captured for THIS tick (so the named candidate
   * set matches what was probed); `code` is the errno only — never an absolute
   * path — for a brief model-facing note.
   *
   * 日本語
   * ホワイトリスト外の一時的な読み取りエラー（EACCES/EIO や、Windows のエディタ/ウイルス対策ソフトが
   * 一瞬 loop.md をロックした場合）用の no-op ティック。不在時のティックと同じ形（同じ見出し + モードの
   * 再予約末尾 ABSENT_TAIL）にすることで、`dynamic` ループも LoopWakeup を再予約して不調を乗り切れる。
   * 黙って止まることはない: 発火した wakeup はスケジューラーが既に消費しており、ループを生かすのは
   * ターン終了時の再予約だけなので、ターンが例外で終わるとループは永久に終わってしまう。
   * `cron` の呼び出し側はこれを使わない（次の間隔で自分で再発火する）。
   * `projectChecked` はこのティックで取得した信頼状態（挙げる候補が実際に調べたものと一致するように）、
   * `code` は errno だけ — 絶対パスは決して含めない — で、短いモデル向け注記に使う。
   */
  buildTransientErrorTick(
    mode: LoopMode,
    projectChecked: boolean,
    code: string,
  ): LoopTickResult {
    return this.#noOpTick(
      // `unavailable`, not `absent`: the file exists but was unreadable this tick,
      // so the heading mirrors the body instead of contradicting it.
      // `absent` ではなく `unavailable`: ファイルは存在するがこのティックでは読めなかったので、
      // 見出しを本文と一致させ、矛盾しないようにする。
      `${tickHeading(mode, { unavailable: true })}\nloop.md at ${this.absentLocations(
        projectChecked,
      )} could not be read this tick (${code}). ${ABSENT_TAIL[mode]}`,
      // Flag the tick as a transient read failure (file exists, unreadable this
      // tick) so the caller's echo distinguishes it from a genuinely-absent file.
      // ティックを一時的な読み取り失敗（ファイルは存在するがこのティックでは読めない）として印を付け、
      // 呼び出し側の表示で本当に存在しない場合と区別できるようにする。
      true,
    );
  }

  /**
   * No-op tick for a fire-time classifier outage (D7). The loop.md read itself
   * SUCCEEDED — it is the re-review that is unavailable — so this must not reuse
   * buildTransientErrorTick's "could not be read" claim. Withhold the unreviewed
   * guidance, say the classifier is down, and give the mode's standard re-arm so
   * the loop survives to retry on the next fire.
   *
   * 日本語
   * 発火時分類器（classifier）の障害（D7）用の no-op ティック。loop.md の読み込み自体は「成功」しており、
   * 使えないのは再審査の方なので、buildTransientErrorTick の「読めなかった」という主張を流用してはならない。
   * 審査されていないガイダンスは渡さず、分類器が停止中であると伝え、モードの標準の再予約指示を付けて、
   * ループが次の発火で再試行できるよう生き残らせる。
   * 【補足】呼び出し元は packages/cli/src/serve/hosted-loop-session.ts（loop.md の内容を発火時に安全性審査する経路）。
   */
  buildClassifierOutageTick(mode: LoopMode): LoopTickResult {
    return this.#noOpTick(
      `${tickHeading(mode)}\nThe fire-time classifier is temporarily unavailable, so the loop.md guidance was not delivered this tick. Treat this as a no-op tick. ${PACING_SUFFIX[mode]}`,
    );
  }

  /**
   * @param allowProjectFileOverride Trust captured once by the caller for this
   * tick (see LoopTickResolverDeps.allowProjectFile). Threaded in — rather than
   * re-reading the getter here — so the caller's error path can name the SAME
   * candidate set that was probed even if `isTrustedFolder()` flips mid-tick.
   * Omitted by direct callers, who fall back to the per-tick getter.
   *
   * 日本語
   * （allowProjectFileOverride）このティックのために呼び出し側が一度だけ取得した信頼状態
   * （LoopTickResolverDeps.allowProjectFile 参照）。ここで getter を読み直すのではなく引数で受け取ることで、
   * ティックの途中で `isTrustedFolder()` が切り替わっても、呼び出し側のエラー経路が実際に調べたのと
   * 「同じ」候補集合を示せる。直接の呼び出しでは省略され、ティックごとの getter にフォールバックする。
   *
   * 【補足】loop.md センチネル発火を解決する本体（async: ファイル I/O を await するため Promise を返す）。
   * 手順: 1) 信頼状態を確定 2) readLoopTaskFile() で読む 3) missing なら自律モードへ収束
   * 4) 切り詰め時は最終行まで戻して警告を付加 5) 前回配信内容と同一なら短いリマインダー、違えば全文。
   * readLoopTaskFile() が投げた例外（EACCES 等）はそのまま呼び出し側へ伝播する。
   */
  async resolve(
    mode: LoopMode,
    allowProjectFileOverride?: boolean,
  ): Promise<LoopTickResult> {
    // Re-read trust per tick (see LoopTickResolverDeps.allowProjectFile): a
    // resolver built while trusted must skip the project file once trust flips.
    // Captured so the absent reminder reflects what was ACTUALLY checked.
    // 日本語
    // ティックごとに信頼状態を読み直す（LoopTickResolverDeps.allowProjectFile 参照）: 信頼中に作られた
    // リゾルバーも、信頼が切り替わったらプロジェクトファイルをスキップしなければならない。
    // 値を取り込んでおき、不在時のリマインダーが「実際に」調べた内容を反映するようにする。
    const allowProjectFile =
      allowProjectFileOverride ?? this.deps.allowProjectFile();
    const result = await readLoopTaskFile({
      projectRoot: this.deps.projectRoot,
      homeDir: this.deps.homeDir,
      homeQwenDir: this.deps.homeQwenDir,
      allowProjectFile,
      realDirCache: this.#realDirCache,
    });

    if (result.status === 'missing') {
      // Absent loop.md converges on autonomous mode: prepend the autonomous
      // preamble (once, deduped via the shared marker) so a file-less loop keeps
      // working autonomously instead of no-op'ing forever. The tick text says
      // "run the autonomous check" (NOT an unconditional no-op, which would
      // contradict the prepended preamble) and keeps the loop.md-absent heading +
      // a loop.md-sentinel re-arm so a recreated file is still picked up (its
      // content can never equal the marker, so it re-delivers full).
      // 日本語
      // loop.md が無ければ自律モードに収束する: 自律プリアンブルを（共有マーカーで重複排除して一度だけ）
      // 前置し、ファイルの無いループが永遠に no-op を繰り返すのではなく自律的に動き続けるようにする。
      // ティック文は「自律チェックを実行せよ」（前置したプリアンブルと矛盾する無条件の no-op ではない）で、
      // loop.md 不在の見出しと loop.md センチネルでの再予約を保つので、ファイルが再作成されれば拾われる
      // （その内容はマーカーと等しくなり得ないので、全文が再配信される）。
      return this.#autonomousTick(
        absentAutonomousTickText(mode, this.absentLocations(allowProjectFile)),
      );
    }

    const content = result.truncated
      ? `${cutToLastNewline(result.content)}\n${TRUNCATION_WARNING}`
      : result.content;
    this.#pendingContent = content;

    // Label by which candidate matched, never result.path (the absolute path),
    // which would leak the OS username / dir layout to the API provider and to
    // debug logs. The label alone is enough for the caller's UI and presence
    // check, so the absolute path is not surfaced on the result at all.
    // 日本語
    // どの候補に一致したかでラベルを付け、result.path（絶対パス）は使わない。絶対パスは OS のユーザー名や
    // ディレクトリ構成を API プロバイダーやデバッグログに漏らすためである。呼び出し側の UI と存在確認には
    // ラベルだけで足りるので、絶対パスは結果にまったく載せない。
    const sourceLabel = SOURCE_LABELS[result.source];

    // 【補足】前回モデルに届いた内容と完全一致 → 短いリマインダー（全文は会話の前方に既にある）。
    if (this.#lastContent === content) {
      return {
        modelText: `${tickHeading(mode)}\n${SHORT_REMINDER_PREAMBLE} ${PACING_SUFFIX[mode]}`,
        full: false,
        sourceLabel,
      };
    }

    // First/changed full delivery: INTRO + the block itself, then only the
    // pacing suffix — no "established earlier" preamble, which would contradict
    // the block sitting right here in this same message.
    // 日本語
    // 初回・変更時の全文配信: INTRO + ブロック本体、その後はペーシング接尾辞だけ。「以前に示した」
    // という前置きは付けない — まさにこのメッセージ内にあるブロックと矛盾するため。
    return {
      modelText: `${tickHeading(mode, { sourceLabel })}\n${INTRO}\n${content}\n${PACING_SUFFIX[mode]}`,
      full: true,
      sourceLabel,
    };
  }
}
