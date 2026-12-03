/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable no-undef */
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build } from 'vite';

// 【補足】このファイルの役割: インサイト（利用状況レポート）画面の React アプリを Vite でビルドし、
// 出力された main.js と CSS を文字列として ../generated/insightTemplate.ts に書き出す。
// - 呼び出し元: packages/web-templates/build.mjs（子プロセスとして実行）。
// - 生成物の利用先: packages/cli/src/services/insight/generators/TemplateRenderer.ts が
//   INSIGHT_JS / INSIGHT_CSS を HTML に埋め込み、1 ファイルで完結するレポートを作る。
// build() は同じディレクトリの vite.config を読み込んで dist/ に出力する。

const assetsDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(assetsDir, 'dist');

const generatedDir = join(assetsDir, '..', 'generated');
await mkdir(generatedDir, { recursive: true });

const templateModulePath = join(generatedDir, 'insightTemplate.ts');

console.log('Building insight assets with Vite...');
await build();

console.log('Reading generated files...');
let jsContent = '';
let cssContent = '';

try {
  jsContent = await readFile(join(distDir, 'main.js'), 'utf-8');
} catch (e) {
  console.error('Failed to read main.js from dist');
  throw e;
}

try {
  // Try style.css first (standard Vite lib mode output)
  // まず style.css を試す（Vite のライブラリモードの標準出力名）
  cssContent = await readFile(join(distDir, 'style.css'), 'utf-8');
} catch (e) {
  try {
    // Try main.css (if configured via assetFileNames)
    // 次に main.css を試す（assetFileNames で名前を指定している場合）
    cssContent = await readFile(join(distDir, 'main.css'), 'utf-8');
  } catch (e2) {
    console.warn(
      'No CSS file found in dist (style.css or main.css). Using empty string.',
    );
  }
}

// 【補足】JSON.stringify で JS/CSS をエスケープ済みの文字列リテラルにし、TS モジュールのソースとして組み立てる。
// テンプレートリテラル内の「do not edit manually」は生成されるファイル向けの文言で、このスクリプト自体のことではない。
const templateModule = `/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * This file is code-generated; do not edit manually.
 */

export const INSIGHT_JS = ${JSON.stringify(jsContent.trim())};
export const INSIGHT_CSS = ${JSON.stringify(cssContent.trim())};
`;

await writeFile(templateModulePath, templateModule);
console.log(`Successfully generated ${templateModulePath}`);
