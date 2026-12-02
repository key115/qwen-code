/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A long-lived spell checker driven over the ispell `-a` pipe protocol.
 *
 * Every failure here is silent. Spell checking is a decoration on the prompt
 * input, so a missing dictionary, a checker that stopped answering, or a stream
 * that turned out not to speak the protocol all end the same way: the underlines
 * stop appearing and a line lands in the debug log. Nothing reaches the UI.
 */
// ispell の `-a` パイププロトコルで操作する常駐スペルチェッカー。
// ここでの失敗は UI に表示しない。スペルチェックは
// プロンプト入力に下線を付ける補助機能なので、辞書がない場合も、
// 応答が途絶えた場合も、プロトコルと異なる出力を受けた場合も、
// 下線の表示を止めてデバッグログに１行記録する。

import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { resolveExecutable, runLogger } from '@qwen-code/core';
import type { SpellcheckCheckerSetting } from '../config/settingsSchema.js';
import {
  BATCH_WORD_LIMITS,
  CHECKERS,
  buildCheckerArgs,
  encodeCheckLine,
  isCheckerName,
  isSendableWord,
  MAX_REQUEST_LINE_BYTES,
  MAX_RESPONSE_LINE_BYTES,
  parseBanner,
  parseResponseLine,
  TERSE_MODE_COMMAND,
  type CheckerName,
} from './protocol.js';

/** How long the greeting may take before the checker counts as broken. */
// チェッカーが異常とみなされるまでバナーを待つ時間。
const BANNER_TIMEOUT_MS = 3_000;

/** How long one batch may go unanswered before the checker counts as too slow. */
// チェッカーの応答が遅いとみなすまで、１バッチへの応答を待つ時間。
const RESPONSE_TIMEOUT_MS = 15_000;

/** Automatic restarts allowed per session, for fault-class failures. */
// 異常による自動再起動を１セッションで許す回数。
const RESTART_BUDGET = 1;

const RESTART_DELAY_MS = 1_000;

/** Unanswered batches tolerated before spell checking gives up for the session. */
// セッション中のスペルチェックを打ち切るまでに許す、未応答のバッチ数。
const MAX_TIMEOUT_STRIKES = 3;

/** Answered batches that clear both failure counters. */
// 両方の失敗カウンターを消去するために必要な、応答済みバッチ数。
const HEALTHY_BATCH_STREAK = 20;

/** Verdicts held at once. Prompt input never approaches this. */
// 同時に保持する判定数。プロンプト入力でこの上限に近づくことはない。
const MAX_CACHED_VERDICTS = 10_000;

/**
 * The child's environment, built up rather than filtered down.
 *
 * A checker needs to find its dictionaries and nothing else, so it is given the
 * handful of variables that decide where those live. Starting from `{}` means a
 * secret added to this process's environment later cannot leak into it.
 */
// 子プロセスの環境は必要な項目だけを積み上げて作る。
// チェッカーに必要なのは辞書の場所だけなので、その場所を決める少数の
// 変数だけを渡す。`{}` から組み立てれば、後で親プロセスの
// 環境に秘密情報が追加されてもチェッカーに漏れない。
const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  // Windows equivalents.
  // Windows で対応する変数。
  'Path',
  'PATHEXT',
  'SystemRoot',
  'USERPROFILE',
  'TEMP',
  'TMP',
] as const;

/** A child's pipes are sockets at runtime, but not in the stream typings. */
// 子プロセスのパイプは実行時にはソケットだが、ストリームの型定義には反映されていない。
function unrefStream(stream: unknown): void {
  (stream as { unref?: () => void } | null)?.unref?.();
}

function buildCheckerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * `restarting` is idle with a respawn already scheduled. It is distinct from
 * `idle` so that a keystroke arriving inside the restart delay queues its words
 * instead of starting a second checker that the pending timer would then
 * orphan.
 */
// `restarting` は再起動が予約された待機状態。
// `idle` と区別し、待機中のキー入力はキューに積む。ここで２つ目のチェッカーを
// 起動すると、タイマーが作動したときにそのプロセスを管理でき
// なくなる。
type State =
  | 'idle'
  | 'resolving'
  | 'starting'
  | 'ready'
  | 'restarting'
  | 'unavailable';

/**
 * Reads a verdict: true for misspelled, false for known good, undefined for
 * not checked yet.
 *
 * A fresh function is published whenever verdicts change, so its identity is
 * the signal a `useSyncExternalStore` subscriber re-renders on.
 */
// 判定を読む。true は綴りの誤り、false は正しい綴り、
// undefined は未検査。
// 判定が変わるたびに新しい関数を公開し、その参照の変化で
// `useSyncExternalStore` の購読側に再描画を促す。
export type VerdictLookup = (word: string) => boolean | undefined;

export interface SpellCheckerProcessOptions {
  checker: SpellcheckCheckerSetting;
  language?: string;
  /** Test seam. */
  // テストで差し替える箇所。
  spawnFn?: typeof spawn;
  /** Test seam. */
  // テストで差し替える箇所。
  resolveExecutableFn?: (exe: string) => Promise<string | undefined>;
}

export class SpellCheckerProcess {
  constructor(options: SpellCheckerProcessOptions) {
    this.#checker = options.checker;
    this.#language = options.language;
    this.#spawnFn = options.spawnFn ?? spawn;
    this.#resolveExecutableFn = options.resolveExecutableFn ?? resolveExecutable;
  }

  readonly #checker: SpellcheckCheckerSetting;
  readonly #language: string | undefined;
  readonly #spawnFn: typeof spawn;
  readonly #resolveExecutableFn: (exe: string) => Promise<string | undefined>;

  #state: State = 'idle';
  #child: ChildProcess | null = null;
  /** Which engine answered, which sets the batch size. */
  // 応答したエンジン。これに応じてバッチサイズが決まる。
  #engine: CheckerName = 'ispell';
  #resolved: { command: string; args: string[] } | null = null;

  #stdoutBuffer = '';
  #bannerSeen = false;

  readonly #verdicts = new Map<string, boolean>();
  #lookup: VerdictLookup = () => undefined;
  readonly #listeners = new Set<() => void>();

  /** Words waiting for a batch slot. Insertion order is checking order. */
  // 次のバッチに入るのを待つ単語。追加した順に検査する。
  #queued = new Set<string>();
  #inFlight: string[] | null = null;
  #inFlightMisspelled = new Set<string>();

  #bannerTimer: NodeJS.Timeout | null = null;
  #responseTimer: NodeJS.Timeout | null = null;
  #restartTimer: NodeJS.Timeout | null = null;

  #restartsUsed = 0;
  #timeoutStrikes = 0;
  #healthyBatches = 0;
  #disposed = false;

  // Stable identities: `useSyncExternalStore` compares these across renders.
  // 参照を一定に保つ。`useSyncExternalStore` は描画をまたいでこれらを比較する。
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * The current verdict reader.
   *
   * Stable between batches and replaced whenever verdicts land.
   */
  // 現在の判定を読む関数。
  // バッチ間では同じ参照を保ち、判定結果が届くたびに差し替える。
  readonly getVerdicts = (): VerdictLookup => this.#lookup;

  /**
   * Queue words for checking, starting the checker if this is the first ask.
   *
   * Words with a verdict already are dropped, so repeated calls with a growing
   * prompt only ever cost the new words.
   */
  // 単語を検査キューに追加し、初回の要求であればチェッカーを起動する。
  // 既に判定済みの単語は除くため、入力が増えるたびに呼び出しても新しく加
  // わった単語だけが検査対象になる。
  request(words: readonly string[]): void {
    if (this.#isStopped()) return;

    for (const word of words) {
      if (!isSendableWord(word)) continue;
      if (this.#verdicts.has(word)) continue;
      this.#queued.add(word);
    }

    if (this.#queued.size === 0) return;

    if (this.#state === 'idle') {
      void this.#start();
      return;
    }
    // While `restarting`, the pending timer owns the next spawn; the words wait
    // in the queue and go out when it reports ready.
    // `restarting` 中は予約済みのタイマーが次回の起動を担う。
    // 単語はキュー内で待ち、準備完了の通知後に送信される。
    if (this.#state === 'restarting') return;
    this.#flush();
  }

  dispose(): void {
    this.#disposed = true;
    this.#teardown();
    this.#queued.clear();
    this.#listeners.clear();
  }

  // --- startup ------------------------------------------------------------
  // --- 起動 ----------------------------------------------------------------

  async #start(): Promise<void> {
    this.#state = 'resolving';

    if (!this.#resolved) {
      const resolved = await this.#resolveChecker();
      if (this.#disposed) return;
      if (!resolved) {
        // Nothing installed is not a failure to recover from — there is no
        // checker to restart. Stay quiet for the rest of the session.
        // チェッカーが未インストールなら再起動する対象がない。
        // このセッションでは以後何も表示しない。
        this.#state = 'unavailable';
        this.#queued.clear();
        return;
      }
      this.#resolved = resolved;
    }

    this.#spawnChecker();
  }

  async #resolveChecker(): Promise<{ command: string; args: string[] } | null> {
    const candidates =
      this.#checker !== 'auto' && isCheckerName(this.#checker)
        ? [this.#checker]
        : [...CHECKERS];

    for (const name of candidates) {
      let command: string | undefined;
      try {
        command = await this.#resolveExecutableFn(name);
      } catch (error) {
        runLogger.debug(`[spellcheck] failed to look for ${name} on PATH:`, error);
        continue;
      }
      if (command) {
        return { command, args: buildCheckerArgs(name, this.#language) };
      }
    }

    runLogger.debug(
      `[spellcheck] no checker found on PATH (looked for ${candidates.join(
        ', ',
      )}); spell checking stays off`,
    );
    return null;
  }

  #spawnChecker(): void {
    const resolved = this.#resolved;
    if (!resolved || this.#disposed) return;

    // Whatever came before is finished with. Killing here as well as on the
    // failure paths means no caller can leave a checker running untracked,
    // which would outlive the CLI and keep writing into the protocol state.
    // 先に動いていたプロセスの役目は終わっている。
    // 異常時に加えてここでも終了し、追跡できないチェッカーが CLI
    // 終了後も残ってプロトコルの状態を書き換えることを防ぐ。
    this.#killChild();
    this.#clearTimer('restart');
    this.#resetChildState();

    this.#state = 'starting';
    this.#bannerSeen = false;
    this.#stdoutBuffer = '';

    let child: ChildProcess;
    try {
      child = this.#spawnFn(resolved.command, resolved.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildCheckerEnv(),
        // Not the project directory: a checker has no business reading the
        // files the user happens to be working on.
        // チェッカーがユーザーの作業ファイルを読む必要はないので、
        // プロジェクトディレクトリを使わない。
        cwd: os.homedir(),
        windowsHide: true,
      });
    } catch (error) {
      runLogger.debug('[spellcheck] failed to spawn checker:', error);
      this.#handleFault();
      return;
    }

    this.#child = child;
    // The checker must never be what keeps the CLI alive at exit. The pipes
    // hold their own handles, so they are released too.
    // 終了時にチェッカーが CLI を生かし続けないようにする。
    // パイプも独自のハンドルを持っているため、併せて解放する。
    child.unref?.();
    unrefStream(child.stdin);
    unrefStream(child.stdout);
    unrefStream(child.stderr);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      // Same identity check as the error and exit handlers: output from a
      // checker this instance has moved on from must not reach the parser.
      // エラーや終了時のハンドラーと同じ参照チェック。
      // 既に別のチェッカーに切り替わっていれば、古い出力をパーサーに渡さない。
      if (this.#child !== child) return;
      this.#onStdout(chunk);
    });
    // Drained and dropped: a checker's warnings are not this feature's business,
    // but an unread pipe would eventually block it.
    // 出力を読み捨てる。この機能はチェッカーの警告を使わないが、
    // パイプを読まずにいるといずれ書き込みが止まる。
    child.stderr?.resume();

    child.on('error', (error) => {
      if (this.#child !== child) return;
      runLogger.debug('[spellcheck] checker process error:', error);
      this.#handleFault();
    });
    child.stdin?.on('error', (error) => {
      if (this.#child !== child) return;
      runLogger.debug('[spellcheck] checker stdin error:', error);
      this.#handleFault();
    });
    child.on('exit', () => {
      if (this.#child !== child) return;
      if (this.#state === 'starting') {
        runLogger.debug(
          '[spellcheck] checker exited before it was ready; a missing ' +
            'dictionary usually means spellcheck.language needs setting',
        );
      } else {
        runLogger.debug('[spellcheck] checker exited unexpectedly');
      }
      this.#handleFault();
    });

    this.#bannerTimer = this.#setTimer(() => {
      runLogger.debug('[spellcheck] checker did not greet in time');
      this.#handleFault();
    }, BANNER_TIMEOUT_MS);
  }

  // --- protocol -----------------------------------------------------------
  // --- プロトコル -----------------------------------------------------------

  #onStdout(chunk: string): void {
    if (this.#isStopped()) return;

    this.#stdoutBuffer += chunk;

    let newlineIndex = this.#stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.#stdoutBuffer.slice(0, newlineIndex);
      this.#stdoutBuffer = this.#stdoutBuffer.slice(newlineIndex + 1);
      // A checker answering with CRLF would otherwise turn the batch's
      // terminating blank line into "\r" and read as a protocol error.
      // 応答が CRLF の場合、バッチ終端の空行を
      // "\r" と読んでプロトコルエラーにしないようにする。
      if (line.endsWith('\r')) line = line.slice(0, -1);

      this.#onLine(line);
      if (this.#isStopped()) return;

      newlineIndex = this.#stdoutBuffer.indexOf('\n');
    }

    if (this.#stdoutBuffer.length > MAX_RESPONSE_LINE_BYTES) {
      runLogger.debug('[spellcheck] checker sent an oversized line');
      this.#handleFault();
    }
  }

  #onLine(line: string): void {
    if (!this.#bannerSeen) {
      this.#bannerSeen = true;
      const engine = parseBanner(line);
      if (!engine) {
        runLogger.debug('[spellcheck] checker did not send an ispell banner');
        this.#handleFault();
        return;
      }
      this.#engine = engine;
      this.#clearTimer('banner');
      this.#state = 'ready';
      this.#child?.stdin?.write(TERSE_MODE_COMMAND);
      runLogger.debug(`[spellcheck] ready (${engine})`);
      this.#flush();
      return;
    }

    const parsed = parseResponseLine(line);
    switch (parsed.type) {
      case 'misspelled':
        this.#inFlightMisspelled.add(parsed.word);
        return;
      case 'correct':
        return;
      case 'end':
        this.#completeBatch();
        return;
      case 'unrecognized':
        runLogger.debug('[spellcheck] unrecognized response line');
        this.#handleFault();
        return;
      default: {
        const exhaustive: never = parsed;
        throw new Error(`Unhandled response: ${String(exhaustive)}`);
      }
    }
  }

  /** Record the batch's verdicts and let the next one go. */
  // バッチの判定結果を記録し、次のバッチを進める。
  #completeBatch(): void {
    const inFlight = this.#inFlight;
    if (!inFlight) {
      // A blank line with nothing outstanding is not the protocol.
      // 処理待ちのバッチがないときの空行はプロトコルに合わない。
      runLogger.debug('[spellcheck] unexpected end of batch');
      this.#handleFault();
      return;
    }

    if (this.#stdoutBuffer.length > 0) {
      runLogger.debug('[spellcheck] trailing bytes at end of batch');
      this.#handleFault();
      return;
    }

    this.#commitInFlight(inFlight);

    this.#healthyBatches += 1;
    if (this.#healthyBatches >= HEALTHY_BATCH_STREAK) {
      // A long session should not accumulate its way to disabled on the
      // strength of failures it has long since recovered from.
      // 長いセッションで、既に復旧した昔の失敗の
      // 累積だけを理由に機能を無効にしない。
      this.#healthyBatches = 0;
      this.#restartsUsed = 0;
      this.#timeoutStrikes = 0;
    }

    this.#flush();
  }

  #commitInFlight(inFlight: readonly string[]): void {
    this.#clearTimer('response');
    for (const word of inFlight) {
      this.#verdicts.set(word, this.#inFlightMisspelled.has(word));
    }
    this.#inFlight = null;
    this.#inFlightMisspelled.clear();
    this.#evictIfFull();

    // A new reader over the same map: the contents are already current, the
    // fresh identity is what tells subscribers to look again.
    // 同じマップを読む関数を新たに作る。内容は既に最新だが、
    // 参照が変わることで購読者が再度値を調べられる。
    const verdicts = this.#verdicts;
    this.#lookup = (word) => verdicts.get(word);
    this.#notify();
  }

  #evictIfFull(): void {
    if (this.#verdicts.size <= MAX_CACHED_VERDICTS) return;
    // Drop the older half wholesale. A word whose verdict is discarded is
    // simply checked again the next time it is typed.
    // 古い側の半分をまとめて破棄する。判定を破棄した単語は、
    // 次に入力されたときに再検査する。
    const drop = Math.floor(this.#verdicts.size / 2);
    let dropped = 0;
    for (const word of this.#verdicts.keys()) {
      this.#verdicts.delete(word);
      if (++dropped >= drop) break;
    }
  }

  #flush(): void {
    if (this.#state !== 'ready' || this.#inFlight || this.#disposed) return;
    if (this.#queued.size === 0) return;

    const limit = BATCH_WORD_LIMITS[this.#engine];
    const batch: string[] = [];
    let bytes = 1; // the leading `^` （先頭の `^`）

    for (const word of this.#queued) {
      if (batch.length >= limit) break;
      const cost = Buffer.byteLength(word, 'utf8') + 1;
      if (batch.length > 0 && bytes + cost > MAX_REQUEST_LINE_BYTES) break;
      batch.push(word);
      bytes += cost;
    }
    if (batch.length === 0) return;

    for (const word of batch) this.#queued.delete(word);

    this.#inFlight = batch;
    this.#inFlightMisspelled.clear();
    this.#responseTimer = this.#setTimer(
      () => this.#handleResponseTimeout(),
      RESPONSE_TIMEOUT_MS,
    );
    this.#child?.stdin?.write(encodeCheckLine(batch));
  }

  // --- failure handling ---------------------------------------------------
  // --- 障害処理 -------------------------------------------------------------

  /**
   * A checker that stopped answering.
   *
   * Kept apart from {@link #handleFault} and its restart budget: a slow checker
   * is not a broken one, and charging both counters for the same event would
   * spend the budget before the strikes could ever run out.
   */
  // 応答が途絶えたチェッカー。
  // #handleFault とその再起動上限から分ける。
  // 遅延と故障を区別し、１つの事象で両方を加算して、未応答の
  // 許容回数より先に再起動の上限に達することを防ぐ。
  #handleResponseTimeout(): void {
    const inFlight = this.#inFlight;
    if (!inFlight) return;

    // Take what arrived and call the rest correct. That trades dictionary
    // accuracy for an input that never stalls, and the words are re-checked
    // once eviction drops them.
    // 届いた結果を採用し、残りは正しいとみなす。辞書による判定の
    // 精度よりも入力を止めないことを優先し、キャッシュから除かれた単語は
    // 次回に再検査する。
    this.#commitInFlight(inFlight);

    this.#timeoutStrikes += 1;
    this.#healthyBatches = 0;
    runLogger.debug(
      `[spellcheck] checker did not answer within ${RESPONSE_TIMEOUT_MS}ms ` +
        `(${this.#timeoutStrikes}/${MAX_TIMEOUT_STRIKES})`,
    );

    if (this.#timeoutStrikes >= MAX_TIMEOUT_STRIKES) {
      this.#disable('checker too slow');
      return;
    }

    // Straight back up: a slow checker gets a fresh process without spending
    // the restart budget. `#spawnChecker` clears the old child's state.
    // 遅いチェッカーは再起動の許容回数を消費せず、すぐに新しいプロセスへ切り替える。
    // `#spawnChecker` が旧プロセスの状態をクリアする。
    this.#spawnChecker();
  }

  /** A checker that failed, crashed, or turned out not to speak the protocol. */
  // 異常終了、クラッシュ、またはプロトコル非互換が判明したチェッカー。
  #handleFault(): void {
    if (this.#isStopped()) return;

    this.#killChild();
    this.#resetChildState();
    this.#healthyBatches = 0;

    if (this.#restartsUsed >= RESTART_BUDGET) {
      this.#disable('checker failed');
      return;
    }
    this.#restartsUsed += 1;
    this.#state = 'restarting';
    this.#restartTimer = this.#setTimer(() => {
      this.#restartTimer = null;
      if (this.#isStopped()) return;
      this.#spawnChecker();
    }, RESTART_DELAY_MS);
  }

  /**
   * Forget everything that belonged to the checker that just went away.
   *
   * Its timers must not outlive it: a banner timeout left armed would fire
   * against the replacement and spend the last restart on a checker that was
   * working, and a response timeout left armed would block the replacement's
   * first batch and then record a batch nobody answered as correctly spelled.
   * The unanswered words go back to the queue for the replacement to check.
   */
  // 直前に終了したチェッカーの状態をすべて破棄する。
  // タイマーを子プロセスの終了後に残さない。バナー用タイマーが
  // 残ると正常な後継を終了して最後の再起動枠を使うおそれがある。
  // 応答用タイマーが残ると、後継の最初のバッチを止め、
  // 誰も応答していないバッチを正しい綴りとして記録してしまう。
  // 応答のなかった単語はキューに戻し、後継のチェッカーに検査させる。
  #resetChildState(): void {
    this.#clearTimer('banner');
    this.#clearTimer('response');
    if (this.#inFlight) {
      for (const word of this.#inFlight) this.#queued.add(word);
      this.#inFlight = null;
    }
    this.#inFlightMisspelled.clear();
  }

  #disable(reason: string): void {
    runLogger.debug(`[spellcheck] ${reason}; spell checking is off for this session`);
    this.#teardown();
    this.#state = 'unavailable';
    this.#queued.clear();
  }

  // Both callers clear the queue immediately afterwards, so the words
  // `#resetChildState` hands back go nowhere.
  // どちらの呼び出し元も直後にキューを消去するため、
  // `#resetChildState` が戻した単語は送信されない。
  #teardown(): void {
    this.#clearTimer('restart');
    this.#killChild();
    this.#resetChildState();
  }

  #killChild(): void {
    const child = this.#child;
    if (!child) return;
    this.#child = null;
    this.#stdoutBuffer = '';
    this.#bannerSeen = false;
    child.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stdin?.removeAllListeners();
    try {
      // Ask first: a checker given a closed stdin exits on its own terms.
      // まず標準入力を閉じて終了を促す。チェッカーは自らの手順で終了できる。
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    } catch {
      // A process that is already gone needs nothing.
      // 既に終了したプロセスは処理不要。
    }
  }

  // --- plumbing -----------------------------------------------------------
  // --- 共通処理 -------------------------------------------------------------

  /** Nothing more will be checked, either for now or ever. */
  // 一時停止か終了かを問わず、これ以降の検査を止める。
  #isStopped(): boolean {
    return this.#disposed || this.#state === 'unavailable';
  }

  #setTimer(fn: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }

  #clearTimer(which: 'banner' | 'response' | 'restart'): void {
    if (which === 'banner' && this.#bannerTimer) {
      clearTimeout(this.#bannerTimer);
      this.#bannerTimer = null;
    } else if (which === 'response' && this.#responseTimer) {
      clearTimeout(this.#responseTimer);
      this.#responseTimer = null;
    } else if (which === 'restart' && this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        runLogger.debug('[spellcheck] listener threw:', error);
      }
    }
  }
}
