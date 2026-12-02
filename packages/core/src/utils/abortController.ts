/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { setMaxListeners } from 'node:events';

// 【補足】このファイルの役割: 中断シグナル（AbortSignal）/ AbortController の生成と合成を一元化するユーティリティ。
// AbortController は「キャンセル要求」を伝える Web 標準 API（Java の Future.cancel / 割り込みフラグに近い）。
// controller.abort() を呼ぶと controller.signal に 'abort' イベントが発火し、fetch や SDK 呼び出しが中断される。
// 主な機能:
// - createAbortController: リスナー上限を引き上げた AbortController を作る（MaxListenersExceededWarning 対策）。
// - createChildAbortController: 親が中断されたら子も中断される子コントローラーを作る（逆方向は伝播しない）。
// - combineAbortSignals: 複数のシグナル＋タイムアウトを 1 本のシグナルへ合成する。
// 主な呼び出し元: packages/core/src/agents/runtime/agent-core.ts、agent-headless.ts、agent-interactive.ts、
// packages/core/src/qwen/qwenOAuth2.ts など。

/**
 * Default per-signal listener cap. Sized generously so OpenAI SDK retries +
 * internal stream/fetch wrappers + per-tool listeners can coexist on a single
 * short-lived per-request signal without warning.
 *
 * 日本語
 * シグナル 1 つあたりのリスナー数上限の既定値。OpenAI SDK のリトライ、内部のストリーム／fetch ラッパー、
 * ツールごとのリスナーが、リクエスト単位の短命なシグナル 1 本に同時に登録されても警告が出ないよう、
 * 余裕をもった値にしている。
 * 【補足】Node.js の EventTarget は既定で 10 個を超えるリスナー登録時に
 * MaxListenersExceededWarning（メモリリークの疑い）を出すため、その閾値を上げている。
 */
const DEFAULT_MAX_LISTENERS = 50;

/**
 * Create an AbortController with its signal pre-configured to allow a sane
 * number of listeners. Use this in place of `new AbortController()` everywhere
 * in production code.
 *
 * 日本語
 * 妥当な数のリスナーを登録できるよう、シグナルを事前設定した AbortController を作成する。
 * 本番コードでは `new AbortController()` の代わりに常にこちらを使うこと。
 */
export function createAbortController(
  maxListeners: number = DEFAULT_MAX_LISTENERS,
): AbortController {
  const controller = new AbortController();
  setMaxListeners(maxListeners, controller.signal);
  return controller;
}

// 【補足】AbortController / AbortSignal / undefined のいずれかを受け取り、AbortSignal（または undefined）に正規化する。
// instanceof による型ガード（type guard）で、分岐内では TypeScript が型を絞り込んでくれる。
function asSignal(
  parent: AbortController | AbortSignal | undefined,
): AbortSignal | undefined {
  if (!parent) return undefined;
  return parent instanceof AbortController ? parent.signal : parent;
}

/**
 * Create a child AbortController that aborts when its parent aborts.
 * Aborting the child does NOT abort the parent.
 *
 * Three invariants keep listener accumulation bounded on long-lived parents
 * even when many short-lived children come and go:
 *  - The parent's abort listener is registered with `{once: true}` so it
 *    removes itself when the parent fires.
 *  - When the child aborts (from any source — parent propagation, manual
 *    abort, etc.), the listener it registered on the parent is actively
 *    removed. This is the key to preventing dead-listener accumulation on
 *    long-lived parents.
 *  - The parent is held via `WeakRef` from the child's reverse-cleanup
 *    closure, so a child being kept alive does not pin its parent.
 *
 * Lifetime contract: the child controller is held strongly by the parent's
 * listener closure until either the parent fires (closure released by
 * `{once: true}` self-removal) or the child aborts (closure released by
 * reverse-cleanup). This means callers can safely pass `child.signal` into
 * async APIs and drop the controller object — the controller will stay
 * alive long enough for parent abort to propagate to the signal.
 *
 * Accepts an `AbortController`, an `AbortSignal`, or `undefined`. Undefined
 * returns a fresh controller with no parent propagation.
 *
 * 日本語
 * 親が中断（abort）されたときに一緒に中断される子 AbortController を作成する。
 * 子を中断しても親は中断されない。
 *
 * 長寿命の親に短命な子が次々と作られては消えても、リスナーの蓄積が有限に保たれるよう、
 * 次の 3 つの不変条件を守っている:
 *  - 親への abort リスナーは `{once: true}` で登録するので、親が発火すると自動的に外れる。
 *  - 子が（親からの伝播・手動 abort など、どんな理由でも）中断されたとき、子が親に登録した
 *    リスナーを能動的に取り外す。長寿命の親に死んだリスナーが溜まるのを防ぐ要点はここ。
 *  - 子側の逆方向クリーンアップ用クロージャからは親を `WeakRef` で参照するので、
 *    子が生き続けても親がメモリに固定（pin）されない。
 *
 * 生存期間の契約: 子コントローラーは、親が発火する（`{once: true}` の自己削除でクロージャが解放される）か、
 * 子が中断される（逆方向クリーンアップでクロージャが解放される）まで、親のリスナークロージャから強参照される。
 * そのため呼び出し側は `child.signal` を非同期 API に渡してコントローラーオブジェクト自体を捨ててもよく、
 * 親の中断がシグナルへ伝播するまでコントローラーは生き残る。
 *
 * `AbortController`・`AbortSignal`・`undefined` のいずれも受け付ける。undefined の場合は
 * 親からの伝播がない新しいコントローラーを返す。
 *
 * 【補足】典型例: セッション全体の中断シグナル（親）から、1 リクエスト／1 ツール実行ごとの子を作る。
 * ユーザーが Ctrl+C でセッションを中断すれば全子が止まり、個々のツールのタイムアウトで子を止めても
 * セッション本体は止まらない。
 */
export function createChildAbortController(
  parent: AbortController | AbortSignal | undefined,
  maxListeners?: number,
): AbortController {
  const child = createAbortController(maxListeners);
  const parentSignal = asSignal(parent);

  if (!parentSignal) return child;

  // Fast path: parent already aborted, no listener setup needed.
  // 高速パス: 親がすでに中断済みなら、リスナーを設定せずに子も即座に中断する（理由 reason も引き継ぐ）。
  if (parentSignal.aborted) {
    child.abort(parentSignal.reason);
    return child;
  }

  // WeakRef on the parent only — the handler closure strongly retains the
  // child so that propagation works even if the caller passes child.signal
  // to an async API and drops the controller object. See the contract
  // docstring above.
  //
  // 日本語
  // WeakRef にするのは親だけ。ハンドラーのクロージャは子を強参照するので、呼び出し側が child.signal を
  // 非同期 API に渡してコントローラーオブジェクトを捨てても伝播は機能する。上の JSDoc の契約を参照。
  // 【補足】WeakRef は GC（ガベージコレクション）を妨げない弱参照で、Java の WeakReference に相当する。
  // deref() は対象が回収済みなら undefined を返す。
  const weakParent = new WeakRef(parentSignal);
  const handler = (): void => {
    child.abort(weakParent.deref()?.reason);
  };

  parentSignal.addEventListener('abort', handler, { once: true });

  child.signal.addEventListener(
    'abort',
    () => {
      // `{once: true}` on the parent listener already self-removes when
      // parent fires; this branch covers the child-aborts-first case so
      // we don't leave a dead listener on a long-lived parent.
      //
      // 日本語
      // 親が発火した場合は親側リスナーの `{once: true}` で自動削除される。この分岐は
      // 「子が先に中断された」場合を扱い、長寿命の親に死んだリスナーを残さないようにする。
      weakParent.deref()?.removeEventListener('abort', handler);
    },
    { once: true },
  );

  return child;
}

/**
 * Combine N input signals (any undefined entries are ignored) plus an optional
 * timeout into a single child AbortSignal. The returned `cleanup` releases all
 * listeners and clears the timeout — call it on the success path so listeners
 * don't linger on long-lived input signals. Cleanup is idempotent and is also
 * invoked automatically when the returned signal aborts.
 *
 * 日本語
 * N 個の入力シグナル（undefined の要素は無視）と任意のタイムアウトを、1 つの子 AbortSignal にまとめる。
 * 返される `cleanup` はすべてのリスナーを解放しタイムアウトも解除する。長寿命の入力シグナルに
 * リスナーが残らないよう、成功パスでも呼ぶこと。cleanup は冪等（何度呼んでも同じ結果）で、
 * 返されたシグナルが中断されたときにも自動で呼ばれる。
 *
 * 【補足】処理の流れ:
 * 1. 入力のいずれかが既に中断済みなら、即座に中断済みシグナルと空の cleanup を返す。
 * 2. 各入力シグナルに abort リスナーを登録し、解除処理を cleanups に溜める。
 * 3. timeoutMs > 0 なら setTimeout で TimeoutError（DOMException）による中断を予約する。
 * 4. 合成シグナルが中断されたら cleanup が自動実行されるよう登録する。
 * 標準の AbortSignal.any() / AbortSignal.timeout() と似ているが、リスナー解除を明示的に制御できる点が異なる。
 */
export function combineAbortSignals(
  signals: ReadonlyArray<AbortSignal | undefined>,
  options?: { timeoutMs?: number; maxListeners?: number },
): { signal: AbortSignal; cleanup: () => void } {
  const controller = createAbortController(options?.maxListeners);

  const alreadyAborted = signals.find((s) => s?.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  const cleanups: Array<() => void> = [];

  for (const sourceSignal of signals) {
    if (!sourceSignal) continue;
    // Re-check aborted state per iteration. Single-threaded JS can't actually
    // interleave aborts between the initial scan above and this point, but
    // making the check obvious here keeps the function correct even if a
    // future caller passes signals whose `aborted` getter has side effects.
    //
    // 日本語
    // 反復ごとに中断状態を再確認する。シングルスレッドの JS では、上の最初の走査からこの地点までの間に
    // 中断が割り込むことは実際にはないが、ここで明示的にチェックしておけば、将来 `aborted` ゲッターに
    // 副作用があるシグナルが渡されても関数が正しく動き続ける。
    if (sourceSignal.aborted) {
      controller.abort(sourceSignal.reason);
      break;
    }
    const handler = () => controller.abort(sourceSignal.reason);
    sourceSignal.addEventListener('abort', handler, { once: true });
    cleanups.push(() => sourceSignal.removeEventListener('abort', handler));
  }

  // Skip timeout if the loop already aborted the controller — its cleanup
  // wouldn't fire via the post-loop auto-cleanup path below.
  //
  // 日本語
  // ループ内で既にコントローラーが中断済みならタイムアウトは設定しない。そのタイマーの解除処理は
  // 下にあるループ後の自動クリーンアップ経路では発火しないため（タイマーが残ってしまう）。
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    const timeoutId = setTimeout(() => {
      controller.abort(new DOMException('Operation timed out', 'TimeoutError'));
    }, timeoutMs);
    cleanups.push(() => clearTimeout(timeoutId));
  }

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    for (const fn of cleanups) fn();
  };

  // Node does not fire 'abort' listeners added to an already-aborted signal,
  // so if the per-iteration check aborted controller mid-loop we'd orphan
  // every input listener that was registered before the break. Run cleanup
  // synchronously instead.
  //
  // 日本語
  // Node は既に中断済みのシグナルに後から追加された 'abort' リスナーを発火しない。そのため、ループ内の
  // 再チェックで途中中断した場合、break 前に登録した入力側リスナーがすべて孤児になってしまう。
  // その場合は代わりに cleanup を同期的に実行する。
  if (controller.signal.aborted) {
    cleanup();
  } else {
    controller.signal.addEventListener('abort', cleanup, { once: true });
  }

  return { signal: controller.signal, cleanup };
}
