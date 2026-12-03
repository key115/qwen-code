/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Build-time replacement for `mermaid` in the `/export html` document bundle.
 *
 * Unlike the Shiki and ECharts stubs next to this file, this one records a
 * product decision rather than the removal of dead code: before #11091 an
 * exported transcript *did* render Mermaid diagrams. It no longer does.
 * `CodeBlock` in `packages/web-shell/client/components/messages/Markdown.tsx`
 * now takes the `MermaidBlock` branch only outside document mode, so a
 * ```mermaid fence in an export renders as a plain `<pre>` holding its own
 * source — the same degradation that mode already applies to syntax
 * highlighting, and the source stays readable, selectable and searchable.
 *
 * Why the diagram was not worth its delivery cost: since #9812 the renderer is
 * no longer bytes already on disk next to the export, it is a download on the
 * first open of any exported file, on a path that must fail closed. Mermaid and
 * its graph dependencies were the largest remaining input at roughly 6 MB
 * pre-minify, which every reader of every export paid for whether or not that
 * transcript contained a diagram. `Markdown.tsx` loads it with `import()` and
 * Vite splits it correctly for the interactive app, but the export build is
 * esbuild `format: 'iife'` with a single outfile and IIFE output cannot
 * code-split, so the lazy import was flattened straight back in. Splitting is
 * also the wrong tool for this consumer: the document loads exactly one
 * external asset, pinned by SRI under `default-src 'none'`, and each extra
 * chunk would need its own version-pinned URL, its own hash and another
 * round trip.
 *
 * `packages/web-templates/src/export-html/build.mjs` resolves `mermaid` to this
 * module and then asserts, from the esbuild metafile, that no mermaid input
 * reached the bundle.
 *
 * Math is deliberately *not* stubbed the same way. `rehype-katex` is around a
 * tenth of Mermaid's size, so it is not what the budget is about, and math
 * degrades differently: a fence falls back to a code block that was already a
 * block, while inline `$…$` would fall back to raw delimiters inside running
 * prose. Chart blocks were already covered by document-echarts-stub.ts.
 *
 * Nothing calls this at runtime — document mode returns before reaching it. If
 * exported transcripts should render diagrams again, the fix is to pre-render
 * them to inline SVG at export time in the CLI (option 2 in #11091), not to
 * make this stub work, which would put those megabytes back into every reader's
 * first open.
 *
 * 日本語
 * `/export html` 用ドキュメントバンドルで `mermaid`（図を描くライブラリ）をビルド時に差し替えるスタブ。
 *
 * 同じ階層の Shiki / ECharts のスタブと違い、これは死んだコードの除去ではなく「製品上の判断」を
 * 記録したものである。#11091 以前はエクスポートしたトランスクリプトで Mermaid 図が*描画されていた*が、
 * 今は描画しない。`packages/web-shell/client/components/messages/Markdown.tsx` の `CodeBlock` は
 * ドキュメントモード以外でだけ `MermaidBlock` の分岐に入るので、エクスポート内の ```mermaid
 * フェンスはソースをそのまま入れた `<pre>` として表示される。これはシンタックスハイライトに対して
 * 同モードが既に行っている劣化と同じで、ソースは読めて、選択も検索もできる。
 *
 * 図がその配信コストに見合わなかった理由: #9812 以降、レンダラーはエクスポートの隣に既にある
 * ファイルではなく、エクスポートを初めて開いたときにダウンロードされるものになり、しかも失敗時は
 * 安全側に閉じる（fail closed）必要がある経路にある。Mermaid とグラフ関連の依存は圧縮前で約 6 MB と
 * 最大の入力で、図を含むかどうかに関係なく全エクスポートの全読者がその分を負担していた。
 * `Markdown.tsx` は `import()` で遅延読み込みし、対話アプリでは Vite が正しく分割するが、
 * エクスポート用ビルドは esbuild の `format: 'iife'`・出力 1 ファイルで IIFE はコード分割できないため、
 * 遅延 import がそのまま埋め戻されていた。そもそも分割はこの用途に合わない。ドキュメントは
 * `default-src 'none'` の下で SRI（Subresource Integrity: ハッシュでの改ざん検知）で固定した
 * 外部アセットをちょうど 1 つだけ読み込む設計で、チャンクを増やすとそれぞれにバージョン固定 URL、
 * ハッシュ、追加の往復通信が必要になる。
 *
 * `packages/web-templates/src/export-html/build.mjs` が `mermaid` をこのモジュールに解決させ、
 * esbuild の metafile から mermaid の入力がバンドルに入っていないことを検証する。
 *
 * 数式は*意図的に*同じ方法でスタブ化していない。`rehype-katex` は Mermaid の約 1/10 の大きさで
 * 予算の問題にならないうえ、劣化の仕方も違う。フェンスなら元々ブロックだったものがコードブロックに
 * なるだけだが、インラインの `$…$` は文章の途中に生の区切り記号が残ってしまう。
 * チャートブロックは document-echarts-stub.ts で既に対処済み。
 *
 * 実行時にこれを呼ぶものは無い（ドキュメントモードは到達前に return する）。再び図を描画したいなら、
 * このスタブを動かすのではなく、CLI でエクスポート時にインライン SVG へ事前描画すること
 * （#11091 の案 2）。スタブを動かすと全読者の初回表示に数 MB が戻ってしまう。
 */
export function initialize(): never {
  throw new Error(
    'mermaid is not bundled into /export html documents; diagram fences render as plain code blocks in document mode.',
  );
}

export function render(): never {
  return initialize();
}

export default { initialize, render };
