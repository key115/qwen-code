/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows の疑似コンソール（ConPTY）を使う PTY が終了した後に、
// node-pty（@lydell/node-pty）が解放し損ねるリソース（conout 読み取り用の Worker スレッド、
// 場合によっては疑似コンソール HPCON）を後始末するユーティリティ。
// - shellExecutionService.ts（シェルツールの実行・キャンセル・終了処理）と
//   web-terminal-registry.ts（Web ターミナルのセッション解放）から呼ばれる。
// - pty-input-queue.ts も WindowsPtyAgentInternals 型を参照する。
// - node-pty の非公開内部フィールドに依存するため、すべてオプショナル扱いで「形が変わったら何もしない」
//   方向に倒している（誤って別プロセスを kill するより、リークの方がまし、という設計）。
// - Windows 以外（win32 以外）では全関数が何もしない。
import os from 'node:os';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('CONPTY_HOST');

/**
 * The `WindowsPtyAgent` internals used for host cleanup and input queues, at
 * `@lydell/node-pty` 1.2.0-beta.10 (the exact pin in `packages/core/package.json`).
 *
 * The cleanup JS field names below were re-checked on 1.2.0-beta.15 and are
 * unchanged. Input queue verification is documented in pty-input-queue.ts.
 * The NATIVE teardown semantics were **not** verified there and do differ:
 * from 1.2.0-beta.14 upstream erases the pty baton with an unconditional
 * `std::erase_if` rather than under `assert`. A bump therefore has to be
 * re-checked against `src/win/conpty.cc`, not only against the JS shape.
 *
 * Every cleanup field is optional and release degrades to a no-op if its shape
 * changes, so a bump can only bring the leak back — never a kill we did not
 * intend.
 *
 * 日本語
 * ホストの後始末と入力キューに使う `WindowsPtyAgent` の内部フィールド。
 * `@lydell/node-pty` 1.2.0-beta.10（`packages/core/package.json` で厳密に固定しているバージョン）時点のもの。
 *
 * 下記の後始末用 JS フィールド名は 1.2.0-beta.15 でも再確認済みで変化していない。
 * 入力キュー側の確認内容は pty-input-queue.ts に記載している。
 * ただしネイティブ側の破棄（teardown）の挙動はそこでは**確認しておらず**、実際に違いがある:
 * 1.2.0-beta.14 以降、上流は pty バトン（baton）を `assert` 下ではなく無条件の
 * `std::erase_if` で消去する。したがってバージョンを上げるときは JS の形だけでなく
 * `src/win/conpty.cc` に照らして再確認が必要。
 *
 * 後始末用フィールドはすべてオプショナルで、形が変われば解放処理は何もしない（no-op）に
 * 退化する。そのためバージョンアップで起こり得るのはリークの再発だけで、意図しない kill は起きない。
 * 【補足】`?:` は「存在しないかもしれない」プロパティ（Java でいう nullable フィールドに近い）。
 * 先頭が `_` のものは node-pty の非公開フィールドで、型定義に無いのでこのインターフェースで形を宣言している。
 */
export interface WindowsPtyAgentInternals {
  inSocket?: { writableLength?: number };
  _pty?: number;
  _useConptyDll?: boolean;
  _ptyNative?: { kill?: (pty: number, useConptyDll: boolean) => void };
  _conoutSocketWorker?: { dispose?: () => void };
}

/**
 * PTYs whose pseudo-console has already been closed by a `ptyProcess.kill()`
 * reported through `noteConPtyHostReleased`.
 *
 * This guards every path where a `kill()` runs while the shell is still
 * alive — the cancel path (`performCancelKill`) and the web-terminal
 * ready-case live release. There, `PtyKill` finds the baton and closes the
 * pseudo-console. `kill()` runs first and records the note; the later
 * `releaseConPtyHost` (the finalizer, or the web-terminal `releaseHost`) then
 * skips the redundant native close. Bundled ConPTY still needs the worker
 * fallback because node-pty defers its own worker dispose until more output.
 *
 * It does nothing for the natural-exit path: there the native exit watcher has
 * already erased the baton (see `releaseConPtyHost`), so `PtyKill` no-ops and
 * there is no close to double.
 *
 * A WeakSet so a finished PTY is still collectable.
 *
 * 日本語
 * `noteConPtyHostReleased` を通じて報告された `ptyProcess.kill()` により、疑似コンソールが
 * すでに閉じられている PTY の集合。
 *
 * シェルがまだ生きている間に `kill()` が走るすべての経路を保護する — キャンセル経路
 * （`performCancelKill`）と、Web ターミナルの準備完了状態でのライブ解放（live release）。
 * これらの経路では `PtyKill` がバトンを見つけて疑似コンソールを閉じる。`kill()` が先に走って
 * 記録を残し、後から呼ばれる `releaseConPtyHost`（ファイナライザー、または Web ターミナルの
 * `releaseHost`）は重複するネイティブ側のクローズをスキップする。ただし同梱版（bundled）ConPTY では
 * node-pty が自前の Worker 破棄をさらなる出力が来るまで遅延させるため、Worker 破棄のフォールバックは依然必要。
 *
 * 自然終了の経路には効果がない: その場合ネイティブの終了監視スレッドがすでにバトンを消去しているため
 * （`releaseConPtyHost` 参照）、`PtyKill` は何もせず、二重クローズになる心配もない。
 *
 * 終了した PTY がガベージコレクション（GC）で回収可能なままになるよう WeakSet を使う。
 * 【補足】WeakSet は Java の WeakHashMap のキー集合に近く、要素への弱参照しか持たない。
 */
const releasedHosts = new WeakSet<object>();

const asPtyObject = (ptyProcess: unknown): object | undefined =>
  typeof ptyProcess === 'object' && ptyProcess !== null
    ? ptyProcess
    : undefined;

/**
 * Record that a `ptyProcess.kill()` on the cancel or process-exit path has
 * already closed this PTY's pseudo-console, so a later `releaseConPtyHost`
 * does not close it a second time. The later release may still dispose the
 * bundled backend's conout worker — see `releasedHosts`.
 *
 * 日本語
 * キャンセル経路またはプロセス終了経路の `ptyProcess.kill()` が、この PTY の疑似コンソールを
 * すでに閉じたことを記録する。これにより後の `releaseConPtyHost` が二度目のクローズをしない。
 * 後の解放処理が同梱版バックエンドの conout Worker を破棄することはまだあり得る — `releasedHosts` 参照。
 * 【補足】shellExecutionService.ts のキャンセル／kill 処理と、web-terminal-registry.ts のライブ解放処理から呼ばれる。
 */
export const noteConPtyHostReleased = (ptyProcess: unknown): void => {
  const key = asPtyObject(ptyProcess);
  if (key) {
    releasedHosts.add(key);
  }
};

/**
 * Dispose only node-pty's conout worker thread for a finished PTY, without
 * closing the pseudo-console.
 *
 * Used by the web-terminal live-release path when the shell has not yet emitted
 * its first output byte: node-pty's `WindowsTerminal.kill()` defers its whole
 * teardown (the native `ClosePseudoConsole` and this worker dispose) into
 * `_deferreds` until `_isReady` flips, so a release at that moment must dispose
 * the worker now — the one resource a never-run deferred teardown would strand
 * — while leaving the native close to the queued `kill()`. Closing it here too
 * would double-close the same HPCON (see `releaseConPtyHost`). On the inbox
 * backend the worker dispose is idempotent. On the bundled backend each call
 * resets the one-second drain timer, so a later data-driven dispose remains
 * safe. No-op off Windows.
 *
 * Like `releaseConPtyHost`, this never calls `ptyProcess.kill()`; see that
 * function for the #6067 recycled-pid argument and the win32-only rationale.
 *
 * 日本語
 * 終了した PTY について、疑似コンソールは閉じずに node-pty の conout Worker スレッドだけを破棄する。
 *
 * シェルがまだ最初の出力バイトを出していない時点での、Web ターミナルのライブ解放経路で使う:
 * node-pty の `WindowsTerminal.kill()` は `_isReady` が true になるまで破棄処理全体
 * （ネイティブの `ClosePseudoConsole` とこの Worker 破棄）を `_deferreds` に遅延させる。
 * そのためこのタイミングの解放では、実行されないかもしれない遅延破棄が取り残す唯一のリソースである
 * Worker を今すぐ破棄し、ネイティブ側のクローズはキューに積まれた `kill()` に任せる必要がある。
 * ここでも閉じると同じ HPCON を二重クローズしてしまう（`releaseConPtyHost` 参照）。
 * inbox（Windows 標準搭載版）バックエンドでは Worker 破棄は冪等。同梱版バックエンドでは呼ぶたびに
 * 1 秒のドレインタイマーがリセットされるため、後でデータ駆動の破棄が起きても安全。Windows 以外では何もしない。
 *
 * `releaseConPtyHost` と同様、`ptyProcess.kill()` は決して呼ばない。#6067 の再利用 pid
 * （recycled pid）問題と win32 限定の理由はそちらの関数を参照。
 */
export const disposeConoutWorker = (ptyProcess: unknown): void => {
  if (os.platform() !== 'win32') {
    return;
  }
  const agent = (ptyProcess as { _agent?: WindowsPtyAgentInternals } | null)
    ?._agent;
  if (!agent) {
    return;
  }
  try {
    agent._conoutSocketWorker?.dispose?.();
  } catch (e) {
    debugLogger.warn(
      `disposeConoutWorker: conout worker dispose threw: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};

/**
 * Releases what node-pty leaves behind when a Windows PTY finishes.
 *
 * **What this function itself reliably frees is the conout worker thread.**
 * Shell, web-terminal, and agent-view PTYs now use node-pty's bundled ConPTY
 * backend, which releases its host reference immediately after spawn so the
 * host exits with its last client. The web terminal keeps the Windows inbox
 * backend only as a spawn-failure retry (#11352); that fallback's
 * natural-exit host leak is not fixed here.
 *
 * With the inbox backend, a finished PTY strands both the ConPTY host and the
 * `worker_threads` Worker node-pty runs to read the conout pipe. With bundled
 * ConPTY, the host lifecycle is handled by `ConptyReleasePseudoConsole`, but
 * node-pty's `_$onProcessExit` deliberately skips cleanup and still strands the
 * worker. #11303 measured one leaked worker per completed PTY.
 *
 * - `_conoutSocketWorker.dispose()` is pure JS — a 1 s drain, then
 *   `worker.terminate()` — and genuinely frees the worker here.
 * - `_ptyNative.kill()` here only reaches a live pseudo-console from ONE call
 *   site: `firePostSettle`'s `'error'` entry point, where it does close it
 *   (matching the `windowsKillPid` reap beside it). Everywhere else it is a
 *   silent no-op. In `src/win/conpty.cc` the native exit-watcher thread erases
 *   the pty baton *before* it delivers the JS `onExit`, and `PtyKill` skips
 *   `ClosePseudoConsole` when `get_pty_baton` returns null — with no throw, so
 *   not even the warn below fires; `struct pty_baton` has no destructor, so the
 *   erase leaks the HPCON rather than closing it. The call sites that run
 *   strictly after `onExit` land in that no-op group: the shell-tool finalizer
 *   when no note was recorded (a natural exit, or a cancel that landed before
 *   the shell's first output byte), `firePostSettle`'s `'exit'` entry, and the
 *   web-terminal release of an already-exited session (`release()`'s `else`
 *   arm) — the primary web-terminal path for #11303. Bundled ConPTY has already
 *   released its host reference after spawn. The remaining sites are
 *   the ones where a `kill()` already closed the HPCON while the shell was
 *   alive and recorded the note (the cancel path and the interactive-shell kill
 *   when `_isReady !== false`, plus the web-terminal live release whose wrapper
 *   `kill()` really ran), so this function's `releasedHosts` early return skips
 *   the close. Finally, a web-terminal release whose shell has not emitted its
 *   first output byte routes to `disposeConoutWorker` instead of this function
 *   — from the live arm AND from the exited arm alike, because `releaseHost`
 *   branches only on `_isReady` and never on `session.exited` — so its queued
 *   `kill()` stays the single closer. The inbox conhost half of #11303 is
 *   therefore not fixed by this function on the natural-exit path.
 *
 * The web-terminal PTY (`web-terminal-registry.ts`) and the agent-view PTY
 * host spawn with the bundled backend too (#11352); only the web terminal's
 * inbox spawn-failure retry can still strand an inbox host per exited
 * terminal. Do not add a test that treats a stubbed `_ptyNative.kill` call as
 * evidence that the inbox host was released.
 *
 * **Why not just call `ptyProcess.kill()`.** On the inbox backend it forks a
 * helper that can fall back after a natural exit to terminating a recycled
 * shell pid (#6067). On the bundled backend it defers worker disposal until
 * more output arrives, which may never happen after exit. Direct teardown
 * avoids both failure modes; taskkill (`windowsKillPid`) covers live children.
 *
 * win32-only: there is no ConPTY host or conout worker elsewhere, and node-pty's
 * `UnixTerminal.kill()` would signal an already-exited, possibly recycled pid.
 *
 * 日本語
 * Windows の PTY が終了したときに node-pty が残していくものを解放する。
 *
 * **この関数自身が確実に解放するのは conout Worker スレッドである。**
 * シェル、Web ターミナル、エージェントビューの PTY は現在 node-pty の同梱版 ConPTY バックエンドを使っており、
 * これは spawn 直後にホストへの参照を手放すので、ホストは最後のクライアントと共に終了する。
 * Web ターミナルは spawn 失敗時の再試行用にのみ Windows inbox バックエンドを残している（#11352）。
 * そのフォールバックでの自然終了時のホストリークはここでは修正されない。
 *
 * inbox バックエンドでは、終了した PTY が ConPTY ホストと、node-pty が conout パイプを読むために
 * 動かす `worker_threads` の Worker の両方を取り残す。同梱版 ConPTY ではホストのライフサイクルは
 * `ConptyReleasePseudoConsole` が扱うが、node-pty の `_$onProcessExit` は意図的に後始末をスキップするため
 * Worker は依然取り残される。#11303 では完了した PTY 1 つにつき 1 つの Worker リークが計測された。
 *
 * - `_conoutSocketWorker.dispose()` は純粋な JS 処理（1 秒のドレイン後に `worker.terminate()`）で、
 *   ここで確実に Worker を解放する。
 * - ここでの `_ptyNative.kill()` が生きている疑似コンソールに届くのは 1 か所の呼び出し元だけ:
 *   `firePostSettle` の `'error'` エントリーポイントで、そこでは実際に閉じる（横にある `windowsKillPid`
 *   による回収と対になる）。それ以外ではすべて黙って何もしない。`src/win/conpty.cc` では、ネイティブの
 *   終了監視スレッドが JS の `onExit` を届ける*前に* pty バトンを消去し、`get_pty_baton` が null を返すと
 *   `PtyKill` は `ClosePseudoConsole` をスキップする — 例外も投げないので下の warn も出ない。
 *   `struct pty_baton` にはデストラクタが無いため、消去によって HPCON は閉じられずにリークする。
 *   厳密に `onExit` より後に走る呼び出し元はこの no-op 群に入る: 記録（note）が無いときのシェルツールの
 *   ファイナライザー（自然終了、またはシェルの最初の出力前に着地したキャンセル）、`firePostSettle` の
 *   `'exit'` エントリー、すでに終了したセッションの Web ターミナル解放（`release()` の `else` 分岐）—
 *   これが #11303 における Web ターミナルの主経路。同梱版 ConPTY は spawn 後にすでにホスト参照を手放している。
 *   残りの呼び出し元は、シェルが生きている間に `kill()` がすでに HPCON を閉じて記録を残したケース
 *   （キャンセル経路、`_isReady !== false` のときの対話シェル kill、ラッパーの `kill()` が実際に走った
 *   Web ターミナルのライブ解放）で、この関数の `releasedHosts` による早期 return がクローズをスキップする。
 *   最後に、シェルが最初の出力バイトを出していない Web ターミナル解放は、この関数ではなく
 *   `disposeConoutWorker` へ回される — ライブ分岐でも終了済み分岐でも同様。`releaseHost` は `_isReady`
 *   だけで分岐し `session.exited` では分岐しないため。こうしてキューに積まれた `kill()` が唯一のクローズ役になる。
 *   したがって #11303 の inbox conhost 側の問題は、自然終了経路ではこの関数では修正されていない。
 *
 * Web ターミナルの PTY（`web-terminal-registry.ts`）とエージェントビューの PTY ホストも同梱版バックエンドで
 * spawn する（#11352）。Web ターミナルの inbox による spawn 失敗再試行だけが、終了したターミナルごとに
 * inbox ホストを取り残し得る。スタブ化した `_ptyNative.kill` の呼び出しを「inbox ホストが解放された証拠」と
 * みなすテストを追加しないこと。
 *
 * **なぜ単に `ptyProcess.kill()` を呼ばないのか。** inbox バックエンドでは補助プロセスを fork し、
 * 自然終了後には再利用された（別プロセスに割り当て直された）シェル pid を終了させる動作に
 * フォールバックし得る（#6067）。同梱版バックエンドでは、さらなる出力が来るまで Worker 破棄を遅延させるが、
 * 終了後に出力は来ないかもしれない。直接破棄すれば両方の失敗を避けられる。生きている子プロセスは
 * taskkill（`windowsKillPid`）が対処する。
 *
 * win32 限定: 他の OS には ConPTY ホストも conout Worker も無く、node-pty の
 * `UnixTerminal.kill()` は終了済みで再利用されている可能性のある pid にシグナルを送ってしまう。
 *
 * 【補足】処理の流れ:
 *   1. win32 以外、または ptyProcess がオブジェクトでなければ何もしない。
 *   2. すでに releasedHosts に記録済み（kill() が HPCON を閉じた）なら、同梱版（_useConptyDll）の
 *      場合だけ Worker を破棄して終了。
 *   3. 未記録なら記録してから、ネイティブ kill（形が想定どおりなら）→ Worker 破棄の順に実行。
 *   いずれの失敗も例外を外へ出さず debugLogger.warn に記録するだけ（後始末処理なので呼び出し元を壊さない）。
 */

export const releaseConPtyHost = (ptyProcess: unknown): void => {
  if (os.platform() !== 'win32') {
    return;
  }
  const key = asPtyObject(ptyProcess);
  if (!key) {
    return;
  }
  const agent = (ptyProcess as { _agent?: WindowsPtyAgentInternals } | null)
    ?._agent;
  if (releasedHosts.has(key)) {
    if (agent?._useConptyDll) {
      disposeConoutWorker(ptyProcess);
    }
    return;
  }
  releasedHosts.add(key);
  const ptyId = agent?._pty;
  const nativeKill = agent?._ptyNative?.kill;
  if (!agent) {
    debugLogger.warn(
      'releaseConPtyHost: no node-pty agent; nothing released (see #11303)',
    );
    return;
  }
  if (typeof nativeKill === 'function' && typeof ptyId === 'number') {
    try {
      nativeKill.call(agent._ptyNative, ptyId, agent._useConptyDll ?? false);
    } catch (e) {
      debugLogger.warn(
        `releaseConPtyHost: the native pty kill threw: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  } else {
    // Degrade to the pre-#11303 behavior rather than to `kill()`: leaking is
    // recoverable by restarting the CLI, killing a recycled pid is not.
    // `kill()` ではなく #11303 以前の挙動（クローズしない）に退化させる: リークは CLI の再起動で
    // 回復できるが、再利用された pid を kill してしまうのは取り返しがつかない。
    debugLogger.warn(
      'releaseConPtyHost: native pty shape changed; skipping the pseudo-console close (see #11303)',
    );
  }
  try {
    agent._conoutSocketWorker?.dispose?.();
  } catch (e) {
    debugLogger.warn(
      `releaseConPtyHost: conout worker dispose threw: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};
