/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted のフォールト注入テストで、ワーカープロセスに `--import` で読み込ませる
// テスト専用のプリロードモジュール。fs.promises.readFile を包み、`<file>.read-gate` というゲートファイルが
// 存在する間は読み取りを止めておく（止まった時点で `<file>.read-entered` を書いて合図する）。
// これにより「ネイティブの Edit ツールがファイルを読んでいる最中」という状態を確実に作り出し、その間に
// キャンセルやプロセスクラッシュ、SSE の欠落を注入できる。
// 利用箇所: helpers/hosted-cancellation-driver.ts、hosted-process-crash-driver.ts、hosted-sse-gap-driver.ts
// （ゲートファイルの作成・削除）と、managed-agent-server の Java 検証コード（--import でこのファイルを指定）。
// 設計は docs/design/hosted-cancellation-fault-gates.md などを参照。
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const readFile = fs.promises.readFile;
// 【補足】元の readFile を退避してから差し替える（モンキーパッチ）。`this` を保つため通常の function を使い、
// 最後に readFile.call(this, ...) で元の実装を呼ぶ。
fs.promises.readFile = async function (file, ...options) {
  // Arm after backup preparation so only the native Edit read is held.
  // バックアップ準備の後にゲートを有効化するので、止められるのはネイティブ Edit の読み取りだけになる。
  // 【補足】ゲートファイルはドライバー側が適切なタイミングで作る。ゲートが消えるまで 10ms ごとに確認して待つ。
  if (typeof file === 'string' && fs.existsSync(`${file}.read-gate`)) {
    fs.writeFileSync(`${file}.read-entered`, '');
    while (fs.existsSync(`${file}.read-gate`)) await delay(10);
  }
  return readFile.call(this, file, ...options);
};
// 【補足】syncBuiltinESMExports() は、CommonJS 側の組み込みモジュール（fs）に加えた変更を、
// ESM の `import { promises } from 'node:fs'` などの名前付きエクスポートにも反映させる。
// これが無いと、ESM で import した側には差し替え前の関数が見えたままになる。
syncBuiltinESMExports();
