/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loggingContentGenerator ディレクトリのバレル（再エクスポート）。
// 外部（例: packages/core/src/core/contentGenerator.ts）は './loggingContentGenerator/index.js'
// 経由で LoggingContentGenerator を参照できる。ESM では Java の package と違い、
// ディレクトリ単位の公開範囲はなく、こうした index ファイルで公開 API を明示する。
export { LoggingContentGenerator } from './loggingContentGenerator.js';
