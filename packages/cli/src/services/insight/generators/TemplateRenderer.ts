/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { INSIGHT_JS, INSIGHT_CSS } from '@qwen-code/web-templates';
import { escapeJsonTagCharacters } from '@qwen-code/qwen-code-core';
import type { InsightData } from '../types/StaticInsightTypes.js';

// 【補足】このファイルの役割: DataProcessor が集計した InsightData を、単体で開ける
// 1 枚の HTML レポートに埋め込む。
// - CSS と描画用 JS（INSIGHT_CSS / INSIGHT_JS）は packages/web-templates のビルド成果物を
//   文字列としてインライン展開する。
// - React / Chart.js / html2canvas は CDN から読み込む（ブラウザで開いた時にネット接続が必要）。
// - データは `window.INSIGHT_DATA` に JSON として埋め込み、web-templates 側の JS が読み取る。
// 呼び出し元: StaticInsightGenerator.generateStaticInsight()（同ディレクトリ）。

export class TemplateRenderer {
  // Render the complete HTML file
  // HTML ファイル全体を描画（文字列として生成）する
  async renderInsightHTML(insights: InsightData): Promise<string> {
    // Escape tag-boundary characters so report data — chat summaries,
    // file/tool names, LLM output — cannot terminate the inline <script> that
    // carries it. Also escape U+2028/U+2029, which JSON.stringify emits raw but
    // which are line terminators to pre-ES2019 engines (embedded WebViews,
    // older Electron) and would throw SyntaxError. These are all valid JSON
    // escapes and parse back to the original characters, so the data reaching
    // the page is unchanged.
    //
    // 日本語
    // タグ境界となる文字をエスケープし、レポートデータ（チャット要約、ファイル名/ツール名、
    // LLM の出力など）がデータを運ぶインライン <script> を途中で閉じてしまわないようにする
    // （例: データ中の "</script>" による HTML 注入/XSS の防止）。
    // さらに U+2028/U+2029 もエスケープする。JSON.stringify はこれらをそのまま出力するが、
    // ES2019 より前のエンジン（組み込み WebView や古い Electron）では行終端文字として扱われ
    // SyntaxError になるため。いずれも正当な JSON エスケープで、元の文字に戻して解釈されるので、
    // ページに届くデータ自体は変わらない。
    const insightJson = escapeJsonTagCharacters(JSON.stringify(insights))
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Qwen Code Insights</title>
    <style>
      ${INSIGHT_CSS}
    </style>
  </head>
  <body>
    <div class="min-h-screen" id="container">
      <div class="mx-auto max-w-6xl px-6 py-10 md:py-12">
        <div id="react-root"></div>
      </div>
    </div>

    <!-- React CDN -->
    <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
    <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>

    <!-- CDN Libraries -->
    <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js"></script>

    <!-- Application Data -->
    <script>
      window.INSIGHT_DATA = ${insightJson};
    </script>

    <!-- App Script -->
    <script>
      ${INSIGHT_JS}
    </script>
  </body>
</html>`;

    return html;
  }
}
