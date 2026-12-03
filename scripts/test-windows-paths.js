/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows と POSIX でパスの組み立て・正規化結果がどう見えるかを
// 目視確認するための手動実行用デバッグスクリプト（`node scripts/test-windows-paths.js`）。
// アサーションはなく、結果を console に出すだけ。ファイル内容を `--- File: <絶対パス> ---` 形式の
// マーカーで囲む処理（複数ファイル読み込みツールの出力形式【推測】）のテストで、パス表記の違いにより
// マーカー一致判定が失敗しないかを調べる目的と思われる【推測】。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Test how paths are normalized
// （パスがどう正規化されるかを確認する）
function testPathNormalization() {
  // Use platform-agnostic path construction instead of hardcoded paths
  // （ハードコードしたパスではなく、プラットフォーム非依存の方法でパスを組み立てる。
  // path.join は Windows では '\\'、POSIX では '/' で連結する）
  const testPath = path.join('test', 'project', 'src', 'file.md');
  const absoluteTestPath = path.resolve('test', 'project', 'src', 'file.md');

  console.log('Testing path normalization:');
  console.log('Relative path:', testPath);
  console.log('Absolute path:', absoluteTestPath);

  // Test path.join with different segments
  // （異なるセグメントで path.join を試す）
  const joinedPath = path.join('test', 'project', 'src', 'file.md');
  console.log('Joined path:', joinedPath);

  // Test path.normalize
  // （path.normalize を試す）
  console.log('Normalized relative path:', path.normalize(testPath));
  console.log('Normalized absolute path:', path.normalize(absoluteTestPath));

  // Test how the test would see these paths
  // （テストからこれらのパスがどう見えるかを確認する）
  const testContent = `--- File: ${absoluteTestPath} ---\nContent\n--- End of File: ${absoluteTestPath} ---`;
  console.log('\nTest content with platform-agnostic paths:');
  console.log(testContent);

  // Try to match with different patterns
  // （いくつかのパターンで一致判定を試す）
  const marker = `--- File: ${absoluteTestPath} ---`;
  console.log('\nTrying to match:', marker);
  console.log('Direct match:', testContent.includes(marker));

  // Test with normalized path in marker
  // （マーカー内のパスを正規化した場合で試す）
  const normalizedMarker = `--- File: ${path.normalize(absoluteTestPath)} ---`;
  console.log(
    'Normalized marker match:',
    testContent.includes(normalizedMarker),
  );

  // Test path resolution
  // （パス解決を試す。ESM には CommonJS の __filename がないので import.meta.url から作る）
  const __filename = fileURLToPath(import.meta.url);
  console.log('\nCurrent file path:', __filename);
  console.log('Directory name:', path.dirname(__filename));
}

testPathNormalization();
