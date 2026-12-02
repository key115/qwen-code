/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stream-safety guards shared by every streaming wire (OpenAI pipeline and
 * Anthropic generator). Both wires face the same hazards once a streaming
 * response has returned 200 — a stream that goes silent, and a drip-fed
 * stream that never completes (issue #8597) — so the watchdog mechanics and
 * their tuning knobs live here once instead of drifting per wire (issue
 * #9005 finding 4). The SDK `timeout` only bounds connect + first response,
 * which is why these guards exist at all.
 *
 * 日本語
 * すべてのストリーミング経路（OpenAI パイプラインと Anthropic 生成器）で共有されるストリーム安全ガード。
 * ストリーミング応答が 200 を返した後、どちらの経路も同じ危険にさらされる — 無音になるストリームと、
 * 少しずつ垂れ流されていつまでも完了しないストリーム（issue #8597）— ので、監視（watchdog）の仕組みと
 * 調整パラメーターを経路ごとにばらばらに持たず、ここに一本化している（issue #9005 指摘 4）。
 * SDK の `timeout` は接続と最初の応答までしか制限しないため、これらのガードが必要になる。
 */

// 【補足】このファイルの役割（上の説明の補足）:
// - StreamInactivityTimeoutError: 一定時間チャンクが来ない（無音）ときの例外
// - StreamLifetimeExceededError : 上流待ち時間の累計が上限を超えたときの例外
// - resolveStreamIdleTimeoutMs / resolveStreamMaxLifetimeMs: 設定 > 環境変数 > 既定値の順でタイムアウト値を決める
// - withStreamGuards(): 非同期イテレーター（ストリーム）を包み、上記 2 つのガードを適用する
// 主な利用箇所: anthropicContentGenerator/anthropicContentGenerator.ts、openaiContentGenerator/pipeline.ts、
// llm-content-generator/llm-content-generator.ts。例外クラスは llm-chat.ts や
// packages/cli/src/utils/classify-api-error.ts でエラー分類・表示に使われる。
// 既定値: 無音タイムアウト 240 秒、上流待ち上限 900 秒（openaiContentGenerator/constants.ts）。

import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_MAX_LIFETIME_MS,
  MAX_STREAM_GUARD_TIMEOUT_MS,
  QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
  QWEN_STREAM_MAX_LIFETIME_MS_ENV,
} from './openaiContentGenerator/constants.js';

/**
 * Thrown when a streaming response goes silent past the inactivity timeout.
 * `code: 'ETIMEDOUT'` makes `classifyRetryError` treat it as a retryable
 * transport error, identical to a real socket read timeout.
 *
 * `openToolCallName` is undefined for a generic timeout and null when the
 * stream stalled inside tool arguments but the tool name is unsafe to display.
 *
 * 日本語
 * ストリーミング応答が無活動タイムアウトを超えて無音になったときに投げられる。
 * `code: 'ETIMEDOUT'` により、`classifyRetryError` は実際のソケット読み取りタイムアウトと同じく
 * 再試行可能な通信エラーとして扱う。
 *
 * `openToolCallName` は一般的なタイムアウトでは undefined、ツール引数の途中でストリームが止まったが
 * ツール名を表示するのが安全でない場合は null になる。
 *
 * 【補足】コンストラクター引数に `readonly` を付けると、同名の読み取り専用プロパティが自動で宣言・代入される
 * （TypeScript のパラメータープロパティ。Java ならフィールド宣言＋代入を省略できる構文）。
 */
export class StreamInactivityTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;
  readonly openToolCallName: string | null | undefined;

  constructor(
    readonly idleMs: number,
    readonly chunksReceived: number,
    readonly streamLifetimeMs: number,
    openToolCallName?: string,
  ) {
    // 【補足】ツール名はモデル出力由来なので、英数字・_・- の 64 文字以内でなければ表示しない（null にする）。
    // エラーメッセージへの不正な文字列の混入を防ぐため。
    const safeToolCallName =
      openToolCallName === undefined ||
      /^[A-Za-z0-9_-]{1,64}$/.test(openToolCallName)
        ? openToolCallName
        : null;
    const toolCallLabel = safeToolCallName
      ? `tool call "${safeToolCallName}"`
      : 'a tool call';
    super(
      `No stream activity for ${idleMs}ms after ${chunksReceived} chunks ` +
        `(stream lifetime: ${streamLifetimeMs}ms). ` +
        (safeToolCallName !== undefined
          ? `The stream went silent while the arguments of ${toolCallLabel} ` +
            `were still open. Some providers withhold ` +
            `tool-call arguments until they are complete, so the model was ` +
            `most likely still generating them; retrying the same request ` +
            `usually stalls the same way, and a longer idle timeout helps only ` +
            `if the arguments are legitimately that large. `
          : '') +
        `For provider-backed models, ` +
        `increase modelProviders[providerId][].generationConfig.streamIdleTimeoutMs; ` +
        `provider configuration takes precedence, so model.generationConfig is ` +
        `ignored for those models. For runtime models, increase ` +
        `model.generationConfig.streamIdleTimeoutMs. Built-in Qwen OAuth models ` +
        `cannot be overridden via settings. Use ${QWEN_STREAM_IDLE_TIMEOUT_MS_ENV} ` +
        `for them or whenever no explicit value is active. ` +
        `Set the active value to 0 to disable it.`,
    );
    this.name = 'StreamInactivityTimeoutError';
    this.openToolCallName = safeToolCallName;
  }
}

/**
 * Thrown when a streaming response exceeds its upstream-wait budget without
 * completing. The cap charges accumulated time blocked in `await it.next()`
 * (upstream latency), never the consumer's processing, so a buffered,
 * already-complete stream never trips it — the shape it catches is a
 * never-completing stream the inactivity watchdog cannot see: a drip-fed
 * gateway or a model crawling through an oversized response resets that
 * watchdog forever (issue #8597). Same retryable `ETIMEDOUT` code, so a
 * text-only generation resumes via the transport-continuation recovery; a
 * turn that already streamed a functionCall surfaces as a visible,
 * classified error instead.
 *
 * 日本語
 * ストリーミング応答が完了しないまま上流待ちの予算を超えたときに投げられる。この上限は
 * `await it.next()` でブロックされた累積時間（上流の遅延）だけを計上し、消費側の処理時間は決して含めない。
 * そのため、バッファ済みですでに完了しているストリームがこれに引っかかることはない。これが捕まえるのは、
 * 無活動監視からは見えない「決して完了しないストリーム」である: 少しずつ垂れ流すゲートウェイや、
 * 巨大な応答をのろのろ生成するモデルは無活動監視を永遠にリセットし続けてしまう（issue #8597）。
 * 同じく再試行可能な `ETIMEDOUT` コードを持つので、テキストのみの生成は通信継続（transport-continuation）の
 * 復旧で再開される。すでに functionCall をストリームし終えたターンは、代わりに分類済みの
 * 目に見えるエラーとして表面化する。
 */
export class StreamLifetimeExceededError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(
    readonly maxLifetimeMs: number,
    readonly chunksReceived: number,
    readonly streamLifetimeMs: number,
  ) {
    super(
      `Stream exceeded its ${maxLifetimeMs}ms upstream-wait cap after ` +
        `${chunksReceived} chunks without completing (wall clock: ` +
        `${streamLifetimeMs}ms). Set ` +
        `${QWEN_STREAM_MAX_LIFETIME_MS_ENV} to increase this cap ` +
        `(or 0 to disable it).`,
    );
    this.name = 'StreamLifetimeExceededError';
  }
}

/**
 * Resolve a stream-guard timeout (ms). Precedence, for both guards: explicit
 * `ContentGeneratorConfig` field (programmatic, wins — including `0` to
 * disable) > the env deployment knob > the built-in default. A malformed env
 * value is ignored (with a `console.warn`) rather than failing the request.
 *
 * 日本語
 * ストリームガードのタイムアウト値（ミリ秒）を解決する。両ガード共通の優先順位は、
 * `ContentGeneratorConfig` の明示フィールド（プログラムからの指定が最優先。無効化の `0` も含む）
 * > 環境変数による運用上の調整 > 組み込みの既定値。環境変数の値が不正な場合は、リクエストを
 * 失敗させずに（`console.warn` を出して）無視する。
 */
function resolveStreamGuardMs(
  fromConfig: number | undefined,
  configLabel: string,
  envName: string,
  defaultMs: number,
): number {
  // 1. Explicit config field (programmatic) wins:
  //    - `<= 0` disables the watchdog (downstream `> 0` guards skip it).
  //    - Values above the JS timer ceiling are rejected: setTimeout silently
  //      compresses them to 1ms, which would fire near-immediately.
  //    - NaN/Infinity/non-integer are invalid.
  // 1. 明示的な設定フィールド（プログラムからの指定）が優先される:
  //    - `<= 0` は監視を無効にする（後段の `> 0` 判定でスキップされる）。
  //    - JS タイマーの上限を超える値は拒否する: setTimeout はそれを黙って 1ms に縮めてしまい、
  //      ほぼ即座に発火してしまうため。
  //    - NaN / Infinity / 非整数は不正。
  if (typeof fromConfig === 'number') {
    if (
      Number.isInteger(fromConfig) &&
      fromConfig <= MAX_STREAM_GUARD_TIMEOUT_MS
    ) {
      return fromConfig;
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring out-of-range ${configLabel}=${fromConfig} ` +
        `(expected an integer in (-∞, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `falling back to ${envName}/default.`,
    );
  }
  // 2. Env deployment knob. Strict decimal integer only — reject hex/scientific
  //    notation/floats/signs so a typo can't silently become a surprising
  //    timeout. `0` disables; values above the timer ceiling are rejected.
  // 2. 環境変数による運用上の調整。厳密な 10 進整数のみ受け付ける — 16 進・指数表記・小数・符号は
  //    拒否し、打ち間違いが思わぬタイムアウト値に化けないようにする。`0` は無効化、
  //    タイマー上限を超える値は拒否する。
  // 3. どちらも有効でなければ既定値を使う（関数末尾の return defaultMs）。
  const raw = process.env[envName];
  const trimmed = raw?.trim();
  if (trimmed) {
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed <= MAX_STREAM_GUARD_TIMEOUT_MS) {
        return parsed;
      }
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring invalid ${envName}="${raw}" ` +
        `(expected an integer of milliseconds in [0, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `using default ${defaultMs}ms.`,
    );
  }
  return defaultMs;
}

// 【補足】無活動タイムアウト（ms）の解決。設定 streamIdleTimeoutMs > 環境変数 QWEN_STREAM_IDLE_TIMEOUT_MS > 既定値。
// 呼び出し元: anthropicContentGenerator.ts のコンストラクター、openaiContentGenerator/pipeline.ts など。
export function resolveStreamIdleTimeoutMs(
  config: ContentGeneratorConfig,
): number {
  return resolveStreamGuardMs(
    config.streamIdleTimeoutMs,
    'streamIdleTimeoutMs',
    QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
}

// 【補足】上流待ち累計の上限（ms）の解決。設定 streamMaxLifetimeMs > 環境変数 QWEN_STREAM_MAX_LIFETIME_MS > 既定値。
export function resolveStreamMaxLifetimeMs(
  config: ContentGeneratorConfig,
): number {
  return resolveStreamGuardMs(
    config.streamMaxLifetimeMs,
    'streamMaxLifetimeMs',
    QWEN_STREAM_MAX_LIFETIME_MS_ENV,
    DEFAULT_STREAM_MAX_LIFETIME_MS,
  );
}

/**
 * Wraps a streaming chunk source with two guards. The inactivity watchdog: if
 * no chunk arrives for `idleMs`, `abortRequest()` is invoked (to abort the
 * underlying request and free the socket) and the iterator throws — a user
 * `AbortError` when the parent signal was cancelled, otherwise a retryable
 * ETIMEDOUT. The idle timer resets on every chunk (including
 * thinking/reasoning deltas), so an actively streaming model is never
 * interrupted by it. The lifetime cap does NOT reset: once the stream has
 * accumulated `maxLifetimeMs` of upstream-wait time (the time spent blocked
 * on the source, never the consumer's time after a yield) without
 * completing, the iterator throws the same way — the bound a drip-fed
 * stream cannot reset (issue #8597). `<= 0` disables each guard
 * independently.
 *
 * 日本語
 * ストリーミングのチャンク供給元を 2 つのガードで包む。1 つ目は無活動監視: `idleMs` の間チャンクが
 * 届かなければ `abortRequest()` を呼び（下層のリクエストを中断してソケットを解放する）、イテレーターは
 * 例外を投げる — 親シグナルがキャンセルされていればユーザーによる `AbortError`、そうでなければ
 * 再試行可能な ETIMEDOUT。無活動タイマーはチャンクごと（思考／推論の差分も含む）にリセットされるので、
 * 活発にストリーミングしているモデルが中断されることはない。2 つ目の生存期間上限はリセットされない:
 * ストリームが完了しないまま上流待ち時間（供給元でブロックされていた時間。yield 後の消費側の時間は
 * 含まない）を `maxLifetimeMs` 分蓄積すると、イテレーターは同様に例外を投げる — 垂れ流しのストリームが
 * リセットできない上限である（issue #8597）。`<= 0` を指定するとそれぞれのガードを個別に無効化できる。
 *
 * 【補足】`async function*` は非同期ジェネレーター。`for await (const chunk of withStreamGuards(...))` のように
 * 消費され、`yield` するたびに呼び出し側へチャンクを 1 つ渡す（Java の Iterator を非同期・遅延評価にしたもの）。
 * 処理の流れ（1 チャンクごと）:
 *   1. 残りの上流待ち予算を計算し、使い切っていれば即座に例外
 *   2. it.next()（次のチャンク）とタイマー Promise を Promise.race で競争させる
 *   3. タイマーが勝てば: 親がキャンセル済みなら AbortError、上限が先に来たなら StreamLifetimeExceededError、
 *      そうでなければ StreamInactivityTimeoutError
 *   4. チャンクが勝てば、待った時間を upstreamMs に加算して yield
 * 終了時（正常・例外・消費側の中断のいずれでも）は finally で abortRequest() と it.return() を呼び後始末する。
 */
export async function* withStreamGuards<T>(
  source: AsyncIterable<T>,
  idleMs: number,
  maxLifetimeMs: number,
  abortRequest: () => void,
  parentSignal: AbortSignal | undefined,
): AsyncGenerator<T> {
  // Both guards off: pass the source through untouched. The caller's
  // `idleMs > 0 || maxLifetimeMs > 0` already prevents this, but the invariant
  // must live here too — with both `<= 0`, `wait` computes to `Infinity` and
  // Node clamps `setTimeout(Infinity)` to ~1ms, so every stream would die
  // instantly with a bogus lifetime error.
  // 両ガードとも無効: 供給元をそのまま素通しする。呼び出し側の `idleMs > 0 || maxLifetimeMs > 0` 判定で
  // すでに防がれているが、この不変条件はここにも必要 — 両方 `<= 0` だと `wait` が `Infinity` になり、
  // Node は `setTimeout(Infinity)` を約 1ms に縮めるため、すべてのストリームが偽の上限エラーで即死してしまう。
  // 【補足】`yield* source` は別の（非同期）イテラブルの要素をすべて順に yield する委譲構文。
  if (idleMs <= 0 && maxLifetimeMs <= 0) {
    yield* source;
    return;
  }
  const it = source[Symbol.asyncIterator]();
  // Monotonic, never `Date.now()`: an NTP step must not kill a healthy
  // generation on the next iteration (a forward jump) nor silently disable
  // the cap until the clock catches up (a backward jump) — the hang this
  // guard exists to bound. The setTimeout this races is a monotonic clock
  // too, so the two agree.
  // 単調増加する時計（monotonic clock）を使い、`Date.now()` は決して使わない: NTP による時刻の補正で、
  // 健全な生成が次の反復で殺されたり（時刻が前に飛んだ場合）、時計が追いつくまで上限が黙って無効に
  // なったり（後ろに戻った場合）してはならない — それこそがこのガードで抑えたいハングである。
  // 競争相手の setTimeout も単調時計に基づくので、両者の計時が一致する。
  const streamStartedAt = performance.now();
  // The lifetime cap is on ACCUMULATED UPSTREAM-WAIT — the wall-clock time
  // this loop spends blocked in `await it.next()`. It is deliberately NOT
  // end-to-end delivery time: an upstream that finished and buffered its
  // chunks owes nothing, however slowly the consumer drains (a paused IDE
  // client, a big TUI render), and a stream whose terminal `done` resolves
  // at the boundary completes rather than becoming a retry. The cap only
  // bites while the consumer is actually waiting on the model — which is
  // exactly where #8597's drip-fed, never-completing stream spends its time.
  // 生存期間上限の対象は「蓄積された上流待ち時間」— このループが `await it.next()` でブロックされて
  // 過ごした実時間 — である。意図的にエンドツーエンドの配信時間ではない: 上流がすでに完了して
  // チャンクをバッファしているなら、消費側がどれだけゆっくり読み出しても（一時停止中の IDE クライアント、
  // 大きな TUI 描画など）上流には何の責任もない。また、終端の `done` が境界ちょうどで解決された
  // ストリームは再試行にならず完了扱いになる。上限が効くのは消費側が実際にモデルを待っている間だけで、
  // それはまさに #8597 の垂れ流しで完了しないストリームが時間を費やす場所である。
  let upstreamMs = 0;
  let chunksReceived = 0;
  try {
    while (true) {
      const remainingMs =
        maxLifetimeMs > 0
          ? maxLifetimeMs - upstreamMs
          : Number.POSITIVE_INFINITY;
      // The upstream-wait budget is already spent; a further wait can only
      // lose, so fail it here (the lifetime timer below normally wins first).
      // 上流待ちの予算はすでに使い切っている。これ以上待っても負けるだけなので、ここで失敗させる
      // （通常は下の生存期間タイマーが先に発火する）。
      if (remainingMs <= 0) {
        // Same precedence as the timer below: a user cancellation wins over
        // the cap's retryable ETIMEDOUT.
        // 下のタイマーと同じ優先順位: ユーザーによるキャンセルが、上限による再試行可能な ETIMEDOUT より優先される。
        if (parentSignal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        abortRequest();
        throw new StreamLifetimeExceededError(
          maxLifetimeMs,
          chunksReceived,
          performance.now() - streamStartedAt,
        );
      }
      const nextPromise = it.next();
      const awaitedAt = performance.now();
      // 【補足】`ReturnType<typeof setTimeout>` は「setTimeout の戻り値の型」。Node（Timeout オブジェクト）と
      // ブラウザ（number）で型が異なるため、こう書いて環境差を吸収している。
      let timer: ReturnType<typeof setTimeout> | undefined;
      // 【補足】決して resolve されず、タイムアウト時に reject だけする Promise（型 Promise<never>）。
      const timeout = new Promise<never>((_resolve, reject) => {
        // The caller wraps only when at least one guard is positive, so at
        // least one of these is finite.
        // 呼び出し側は少なくとも一方のガードが正のときだけ包むので、どちらか一方は有限値になる。
        const idleIn = idleMs > 0 ? idleMs : Number.POSITIVE_INFINITY;
        // 【補足】無活動期限と上限の残り時間のうち、先に来る方までタイマーを設定する。
        const wait = Math.min(idleIn, remainingMs);
        timer = setTimeout(
          () => {
            if (parentSignal?.aborted) {
              // Plain Error (not DOMException) so error redaction's prototype
              // clone cannot corrupt it; name 'AbortError' satisfies isAbortError.
              // DOMException ではなく素の Error を使い、エラー秘匿処理（redaction）のプロトタイプ複製で
              // 壊れないようにする。name を 'AbortError' にすれば isAbortError の判定を満たす。
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            } else if (remainingMs <= idleIn) {
              abortRequest();
              reject(
                new StreamLifetimeExceededError(
                  maxLifetimeMs,
                  chunksReceived,
                  performance.now() - streamStartedAt,
                ),
              );
            } else {
              abortRequest();
              reject(
                new StreamInactivityTimeoutError(
                  idleMs,
                  chunksReceived,
                  performance.now() - streamStartedAt,
                ),
              );
            }
          },
          Math.max(wait, 0),
        );
        // 【補足】unref() により、このタイマーだけが残っていても Node プロセスの終了を妨げない。
        timer.unref?.();
      });
      let result: IteratorResult<T>;
      // 【補足】Promise.race は先に決着した方の結果を採用する。チャンク到着が先なら result に入り、
      // タイマーが先なら reject されて catch に入る。どちらの場合も finally でタイマーを解除する。
      try {
        result = await Promise.race([nextPromise, timeout]);
      } catch (err) {
        // Once abortRequest() aborts the request, the orphaned next() rejects
        // with an AbortError; swallow it so it is not an unhandled rejection.
        // abortRequest() がリクエストを中断すると、取り残された next() が AbortError で reject される。
        // 未処理の rejection（unhandled rejection）にならないよう、ここで握りつぶす。
        void Promise.resolve(nextPromise).catch(() => {});
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (result.done) return;
      // Charge only the time this chunk took to arrive — the upstream
      // latency — never the time the consumer spent after the previous yield.
      // このチャンクの到着にかかった時間（上流の遅延）だけを計上し、前回の yield 後に
      // 消費側が費やした時間は決して計上しない。
      upstreamMs += performance.now() - awaitedAt;
      chunksReceived += 1;
      yield result.value;
    }
  } finally {
    // 【補足】正常終了・例外・消費側による早期終了（for await の break 等）のいずれでもここを通り、
    // 下層リクエストを中断して供給元イテレーターを閉じる（リソースリーク防止）。
    abortRequest();
    try {
      await it.return?.();
    } catch {
      // The abort above is the cleanup that matters; ignore return failures.
      // 重要な後始末は上の中断なので、return の失敗は無視する。
    }
  }
}
