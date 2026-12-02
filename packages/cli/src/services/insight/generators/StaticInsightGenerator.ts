/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'fs/promises';
import path from 'path';
import { DataProcessor } from './DataProcessor.js';
import { TemplateRenderer } from './TemplateRenderer.js';
import { dayKey } from '../dates.js';
import type {
  InsightData,
  InsightProgressCallback,
} from '../types/StaticInsightTypes.js';

import { updateSymlink, Storage, type Config } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: /insight コマンドのエントリポイントとなるオーケストレーター。
// 1) 出力先 `<ランタイム基準ディレクトリ>/insights/` と facets キャッシュ用サブディレクトリを用意
// 2) DataProcessor でセッション履歴を集計（LLM による定性分析を含む）
// 3) TemplateRenderer で単体 HTML に変換
// 4) `insight-YYYY-MM-DD.html`（同日既存なら時刻付き）に書き出し、`insight.html` を最新版への
//    シンボリックリンクとして更新する。
// 呼び出し元: packages/cli/src/ui/commands/insightCommand.ts（interactive / non_interactive /
// ACP の各実行モード）。
// `type Config` は import 文の中で型だけを取り込む書き方（verbatimModuleSyntax 用。実行時には消える）。

export class StaticInsightGenerator {
  private dataProcessor: DataProcessor;
  private templateRenderer: TemplateRenderer;

  constructor(config: Config) {
    this.dataProcessor = new DataProcessor(config);
    this.templateRenderer = new TemplateRenderer();
  }

  // Ensure the output directory exists
  // 出力ディレクトリが存在することを保証する（recursive: true なので既存でもエラーにならない）
  private async ensureOutputDirectory(): Promise<string> {
    const outputDir = path.join(Storage.getRuntimeBaseDir(), 'insights');
    await fs.mkdir(outputDir, { recursive: true });
    return outputDir;
  }

  // Generate timestamped filename with collision detection
  // 衝突検出付きでタイムスタンプ入りのファイル名を生成する
  private async generateOutputPath(outputDir: string): Promise<string> {
    const now = new Date();
    const date = dayKey(now); // local YYYY-MM-DD, matching the report's date basis （ローカルの YYYY-MM-DD。レポートの日付基準と一致させる）
    const time = now.toTimeString().slice(0, 8).replace(/:/g, ''); // HHMMSS （時分秒の形式）

    let outputPath = path.join(outputDir, `insight-${date}.html`);

    // Check if date-only file exists, if so, add timestamp
    // 日付のみのファイルが既にあれば、時刻を付けた名前にする
    // 【補足】fs.access はファイルが無いと例外を投げるので、try/catch を存在確認として使っている。
    try {
      await fs.access(outputPath);
      // File exists, use timestamped version
      // ファイルが存在するので時刻付きの名前を使う
      outputPath = path.join(outputDir, `insight-${date}-${time}.html`);
    } catch {
      // File doesn't exist, use date-only name
      // ファイルが無いので日付のみの名前を使う
    }

    return outputPath;
  }

  // 【補足】`insight.html` を最新レポートへのシンボリックリンクに張り替える。
  // updateSymlink（packages/core/src/utils/symlink.ts）はベストエフォートで、symlink 非対応環境
  // （Windows 等）ではファイルコピーにフォールバックする。
  private async updateInsightSymlink(
    outputDir: string,
    targetPath: string,
  ): Promise<void> {
    const latestPath = path.join(outputDir, 'insight.html');
    await updateSymlink(latestPath, targetPath);
  }

  // Generate the static insight HTML file
  // 静的な insight HTML ファイルを生成する
  // 【補足】baseDir はセッション記録の置き場（insightCommand.ts では `<ランタイム基準>/projects`）。
  // onProgress は進捗表示用コールバック（stage, progress%, detail）。戻り値は書き出した HTML の絶対パス。
  async generateStaticInsight(
    baseDir: string,
    onProgress?: InsightProgressCallback,
  ): Promise<string> {
    // Ensure output directory exists
    // 出力ディレクトリの存在を保証する
    const outputDir = await this.ensureOutputDirectory();
    // 【補足】facets はセッションごとの LLM 分析結果のキャッシュ置き場（再実行時の LLM 呼び出しを省く）。
    const facetsDir = path.join(outputDir, 'facets');
    await fs.mkdir(facetsDir, { recursive: true });

    // Process data
    // データを集計・分析する
    const insights: InsightData = await this.dataProcessor.generateInsights(
      baseDir,
      facetsDir,
      onProgress,
    );

    // Render HTML
    // HTML を描画する
    const html = await this.templateRenderer.renderInsightHTML(insights);

    // Generate timestamped output path
    // タイムスタンプ入りの出力パスを決める
    const outputPath = await this.generateOutputPath(outputDir);

    // Write the HTML file
    // HTML ファイルを書き出す
    await fs.writeFile(outputPath, html, 'utf-8');

    await this.updateInsightSymlink(outputDir, outputPath);

    return outputPath;
  }
}
