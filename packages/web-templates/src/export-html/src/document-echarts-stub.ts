/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Build-time replacement for `echarts` in the `/export html` document bundle.
 *
 * `@datafe-open/markdown-chart-echarts` ends `createEChartsRenderer` with
 *
 *     const loadECharts = options.loadECharts ?? (async () => await import('echarts'));
 *
 * so the chart runtime is only ever fetched through that default. Web Shell never
 * reaches it: `MarkdownChartRenderer.tsx` always passes a `loadECharts`, because
 * `adaptLegacyRuntimeLoader` returns a function that throws
 * `'Chart runtime is unavailable.'` when no `loadEcharts` prop was supplied — and
 * no call site in `packages/web-shell/client/` supplies one. The `??` fallback is
 * therefore dead in this repository, but a bundler cannot prove that, and the
 * export build is esbuild `format: 'iife'` with a single outfile, which cannot
 * code-split: the dynamic import is flattened straight into the renderer. It cost
 * 3,841,596 pre-minify bytes of `echarts` plus 624,992 of `zrender`, for a code
 * path that can only ever throw.
 *
 * `packages/web-templates/src/export-html/build.mjs` resolves `echarts` to this
 * module and then asserts, from the esbuild metafile, that no echarts or zrender
 * input reached the bundle.
 *
 * Nothing calls this at runtime. If exported transcripts should ever render charts,
 * the fix is to give the renderer a real runtime deliberately (see #11091) rather
 * than to make this stub work — and to re-measure the budget, because doing so puts
 * those megabytes back.
 *
 * 日本語
 * `/export html`（会話ログを単一 HTML として書き出すコマンド）用ドキュメントバンドルで、
 * `echarts` をビルド時に差し替えるためのスタブ（stub: 中身のない代用品）。
 *
 * `@datafe-open/markdown-chart-echarts` の `createEChartsRenderer` は末尾で
 * `options.loadECharts ?? (async () => await import('echarts'))` としており、
 * チャート実行環境（echarts）はこの既定値経由でしか読み込まれない。Web Shell はここに到達しない。
 * `MarkdownChartRenderer.tsx` は常に `loadECharts` を渡すからだ。`adaptLegacyRuntimeLoader` は
 * `loadEcharts` prop が無ければ `'Chart runtime is unavailable.'` を投げる関数を返し、
 * `packages/web-shell/client/` のどの呼び出し箇所もその prop を渡していない。
 * つまり `??` の既定値はこのリポジトリでは死んだコードだが、バンドラーはそれを証明できない。
 * さらにエクスポート用ビルドは esbuild の `format: 'iife'`・出力 1 ファイルなのでコード分割
 * （code-split）ができず、動的 import がレンダラーにそのまま平坦に埋め込まれてしまう。
 * その結果、必ず例外になるだけのコードパスのために、圧縮前で `echarts` 3,841,596 バイトと
 * `zrender` 624,992 バイトを抱えていた。
 *
 * `packages/web-templates/src/export-html/build.mjs` が `echarts` をこのモジュールに解決させ、
 * esbuild の metafile（入力ファイル一覧）から echarts / zrender がバンドルに入っていないことを検証する。
 *
 * 実行時にこれを呼ぶものは無い。将来エクスポートでチャートを描画したくなったら、
 * このスタブを動くようにするのではなく、レンダラーに本物の実行環境を意図的に渡すこと（#11091 参照）。
 * その際はサイズ予算も測り直すこと（数 MB が戻ってくるため）。
 */
export function init(): never {
  throw new Error(
    'echarts is not bundled into /export html documents; chart blocks do not render in document mode.',
  );
}

export default { init };
