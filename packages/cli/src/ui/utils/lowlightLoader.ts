/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Standalone loader for the lowlight syntax-highlight engine.
 *
 * Kept in its own module — with zero imports beyond `lowlight` itself — so
 * that priming the cache from `test-setup.ts` does not transitively pull
 * `themeManager`, settings, or `@qwen-code/qwen-code-core` into every test
 * file's module graph. That cascade was observed to alter theme/config test
 * outcomes (e.g. theme-manager auto-detection and QWEN_HOME env tests).
 *
 * 日本語
 * lowlight（シンタックスハイライトのエンジン）の独立したローダー。
 *
 * 独自のモジュールに分け、`lowlight` 自体以外は何も import しないようにしている。これにより
 * `test-setup.ts` からキャッシュを事前に温めても、`themeManager`、設定、`@qwen-code/qwen-code-core` が
 * 推移的にすべてのテストファイルのモジュールグラフへ引き込まれない。その連鎖が、テーマ/設定のテスト結果
 * （例: テーママネージャーの自動判定や QWEN_HOME 環境変数のテスト）を変えてしまうことが観測されていた。
 * 【補足】起動を速くするため lowlight は遅延（動的 import）で読み込む。読み込み完了までは
 * getLowlightInstance() が null を返し、CodeColorizer.tsx はプレーンテキストで表示する。
 */

import type { Root } from 'hast';

// 【補足】このファイルが必要とする lowlight の API だけを定義した型（実ライブラリの型に依存しないため）。
// Root は hast（HTML 抽象構文木）のルートノード型。
export type Lowlight = {
  registered(language: string): boolean;
  highlight(language: string, value: string): Root;
  highlightAuto(value: string): Root;
};

let lowlightInstance: Lowlight | null = null;
// 【補足】lowlightInstance は読み込み済みのインスタンス、lowlightLoad は読み込み中の Promise
// （同時に複数回呼ばれても import を 1 回にまとめるため）。
let lowlightLoad: Promise<Lowlight> | null = null;
// Tracks recent failures so callers can short-circuit without re-attempting
// `import('lowlight')` on every render. Without this, every React render of
// a code block would re-call `loadLowlight()` — wasting CPU and spamming
// debug logs on every keystroke if the chunk file is permanently missing
// (corrupted install).
//
// We don't latch permanently though: transient errors (EMFILE, antivirus
// file lock, slow disk after wake-from-sleep) would otherwise leave syntax
// highlighting off for the entire session. Instead we use a short cooldown
// — subsequent calls within `LOWLIGHT_RETRY_COOLDOWN_MS` of the last failure
// return the cached rejection immediately; the next call after the cooldown
// retries the dynamic import. For a permanently broken install the chunk
// import will keep failing every `LOWLIGHT_RETRY_COOLDOWN_MS`, which is
// already orders of magnitude less work than the per-render hot loop the
// cooldown is designed to prevent.
//
// 日本語
// 最近の失敗を記録しておき、呼び出し側が描画のたびに `import('lowlight')` を再試行せずに即座に諦められる
// ようにする。これが無いと、コードブロックの React の描画ごとに `loadLowlight()` が呼ばれ直し、チャンク
// ファイルが恒久的に欠けている（インストール破損）場合には、キー入力のたびに CPU を浪費しデバッグログを
// 大量に出してしまう。
//
// ただし恒久的には固定しない: 一時的なエラー（EMFILE、アンチウイルスのファイルロック、スリープ復帰後の
// 遅いディスク）でセッション全体のシンタックスハイライトが無効のままになってしまうからだ。代わりに短い
// クールダウンを使う — 最後の失敗から `LOWLIGHT_RETRY_COOLDOWN_MS` 以内の呼び出しはキャッシュした拒否を
// すぐに返し、クールダウン後の次の呼び出しで動的 import を再試行する。恒久的に壊れたインストールでは
// `LOWLIGHT_RETRY_COOLDOWN_MS` ごとに import が失敗し続けるが、それでもクールダウンが防ごうとしている
// 描画ごとのホットループに比べれば桁違いに少ない処理量である。
const LOWLIGHT_RETRY_COOLDOWN_MS = 30_000;
let lowlightLastFailureAt = 0;
let lowlightError: Error | null = null;

// 【補足】読み込み済みなら同期的にインスタンスを返し、未読み込みなら null（描画中の同期的な参照用）。
export function getLowlightInstance(): Lowlight | null {
  return lowlightInstance;
}

/**
 * Returns true if a recent load attempt failed and we're still inside the
 * cooldown window. Callers in render-hot paths can use this to skip both the
 * `loadLowlight()` call and any duplicate failure-log it would emit.
 *
 * 日本語
 * 最近の読み込みが失敗していて、まだクールダウン期間内なら true を返す。描画が頻繁に走る経路の呼び出し側は、
 * これで `loadLowlight()` の呼び出しと、それが出す重複した失敗ログの両方を省略できる。
 */
export function isLowlightCoolingDown(): boolean {
  return (
    lowlightLastFailureAt > 0 &&
    Date.now() - lowlightLastFailureAt < LOWLIGHT_RETRY_COOLDOWN_MS
  );
}

/**
 * Kicks off (or returns the in-flight) load of the lowlight chunk. Exported
 * for two callers:
 *   1. `CodeColorizer.tsx` — fires the load on first colorize call so the
 *      next React commit picks up the highlighted output.
 *   2. `test-setup.ts` — awaits this once to keep snapshot tests
 *      deterministic without dragging more modules into the test graph.
 *
 * On import failure the rejection is cached for `LOWLIGHT_RETRY_COOLDOWN_MS`
 * (see `isLowlightCoolingDown`); subsequent calls inside the cooldown return
 * the cached rejection without retrying. After the cooldown, the next call
 * will retry the dynamic import — this recovers from transient errors
 * (EMFILE, antivirus locks) without losing the per-render short-circuit that
 * protects against permanently-broken installs.
 *
 * 日本語
 * lowlight チャンクの読み込みを開始する（または進行中の読み込みを返す）。export しているのは 2 つの呼び出し元のため:
 *   1. `CodeColorizer.tsx` — 最初の色付け呼び出しで読み込みを開始し、次の React のコミットで
 *      ハイライト済みの出力が使われるようにする。
 *   2. `test-setup.ts` — これを 1 回 await して、テストのモジュールグラフに余計なモジュールを
 *      引き込まずにスナップショットテストを決定的に保つ。
 *
 * import に失敗すると、その拒否を `LOWLIGHT_RETRY_COOLDOWN_MS` の間キャッシュする
 * （`isLowlightCoolingDown` 参照）。クールダウン中の後続呼び出しは再試行せずキャッシュした拒否を返す。
 * クールダウン後の次の呼び出しで動的 import を再試行する — これにより、恒久的に壊れたインストールから
 * 守る「描画ごとの即時打ち切り」を失わずに、一時的なエラー（EMFILE、アンチウイルスのロック）から回復できる。
 * 【補足】分岐の順: 読み込み済み → 即 resolve / クールダウン中 → 即 reject / 読み込み中 → 同じ Promise を返す /
 * それ以外 → 新たに動的 import を開始。
 */
export function loadLowlight(): Promise<Lowlight> {
  if (lowlightInstance) return Promise.resolve(lowlightInstance);
  if (isLowlightCoolingDown()) {
    return Promise.reject(
      lowlightError ?? new Error('lowlight import previously failed'),
    );
  }
  if (lowlightLoad) return lowlightLoad;
  lowlightLoad = import('./lowlight-common.js')
    .then((mod) => {
      const instance = mod.createLowlight(mod.common) as Partial<Lowlight>;
      // Validate the runtime shape before casting. Without this, an upstream
      // API rename would silently coerce the mismatched object: the resulting
      // TypeError in `highlightAndRenderLine` is swallowed by its catch and
      // every code block falls back to plain text with no log breadcrumb. A
      // throw here routes the failure through the cooldown latch above, so
      // the degraded state surfaces in the debug channel exactly once.
      //
      // 日本語
      // キャストする前に実行時の形を検証する。これが無いと、上流の API 名変更があった場合に不一致の
      // オブジェクトが黙って型変換されてしまう: その結果 `highlightAndRenderLine` で起きる TypeError は
      // その catch に飲み込まれ、すべてのコードブロックがログの手がかりも残さずプレーンテキストに戻る。
      // ここで throw すれば失敗は上のクールダウンの仕組みを通るので、劣化状態がデバッグチャネルに
      // ちょうど 1 回だけ現れる。
      if (
        typeof instance?.registered !== 'function' ||
        typeof instance?.highlight !== 'function' ||
        typeof instance?.highlightAuto !== 'function'
      ) {
        throw new Error(
          'lowlight instance does not match expected API (registered/highlight/highlightAuto)',
        );
      }
      lowlightInstance = instance as Lowlight;
      lowlightLastFailureAt = 0;
      lowlightError = null;
      return lowlightInstance;
    })
    .catch((err) => {
      // 【補足】失敗時刻とエラーを記録し、lowlightLoad を null に戻して（クールダウン後に再試行できるように）
      // エラーを再 throw する。
      lowlightLastFailureAt = Date.now();
      lowlightError = err instanceof Error ? err : new Error(String(err));
      lowlightLoad = null;
      throw err;
    });
  return lowlightLoad;
}
