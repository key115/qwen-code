#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: macOS 用のネイティブアドオン（modifiers.node）をビルドする開発者向けスクリプト。
// `npm run build:native-modifiers`（package.json）から実行する。通常の `npm run build` では実行されない。
// src/native-modifiers/modifiers.c は CoreGraphics API で Shift/Ctrl/Alt/Cmd キーが押されているかを
// OS から直接読む N-API（Node-API: Node.js の C 言語拡張 ABI）モジュール。
// ターミナルの入力ストリームだけでは修飾キー単体の押下を検出できないため、TUI のキー判定
// （src/ui/utils/nativeModifierDetector.ts）がこのプリビルドを読み込んで補助的に使う。
// 処理の流れ:
//   1. macOS 以外では何もせず終了（成功扱い）
//   2. node_api.h（Node の C ヘッダー）の場所を探す
//   3. xcrun で macOS SDK のパスを取得
//   4. arm64 / x86_64 の両アーキテクチャ向けに clang でコンパイルし、src/native-modifiers/prebuilds/ に出力
//   5. codesign でアドホック署名（`--sign -`）する（macOS は未署名のネイティブコードの読み込みを拒否する場合があるため）
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, '..');
const source = path.join(cliRoot, 'src/native-modifiers/modifiers.c');

if (process.platform !== 'darwin') {
  process.stdout.write('Native modifier prebuilds are only built on macOS.\n');
  process.exit(0);
}

// 【補足】node_api.h を含むディレクトリを探す。優先順位は
// 環境変数 NODE_HEADERS_DIR → 実行中の node バイナリに対応する include → Homebrew（Apple Silicon）→ Homebrew（Intel）。
// `.filter(Boolean)` で未設定（undefined）の候補を除外している。
function findNodeHeaders() {
  const configured = process.env['NODE_HEADERS_DIR'];
  const candidates = [
    configured,
    path.resolve(path.dirname(process.execPath), '../include/node'),
    '/opt/homebrew/include/node',
    '/usr/local/include/node',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'node_api.h'))) return candidate;
  }
  throw new Error(
    'Could not find node_api.h. Set NODE_HEADERS_DIR to the Node.js include directory.',
  );
}

// 【補足】子プロセスを同期実行し、出力はそのまま親の端末に流す（stdio: 'inherit'）。
// 終了コードが 0 以外なら例外にしてビルド全体を失敗させる。
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(
      `${command} exited with status ${result.status ?? 'unknown'}`,
    );
  }
}

const headers = findNodeHeaders();
const sdkResult = spawnSync('xcrun', ['--show-sdk-path'], {
  encoding: 'utf8',
});
if (sdkResult.status !== 0) {
  throw new Error('Could not locate the macOS SDK with xcrun.');
}
const sdk = sdkResult.stdout.trim();

for (const arch of ['arm64', 'x86_64']) {
  const platformArch = arch === 'x86_64' ? 'x64' : arch;
  const outputDir = path.join(
    cliRoot,
    'src/native-modifiers/prebuilds',
    `darwin-${platformArch}`,
  );
  const output = path.join(outputDir, 'modifiers.node');
  mkdirSync(outputDir, { recursive: true });

  // 【補足】主なコンパイルオプション:
  //   -bundle -undefined dynamic_lookup: Node が読み込む共有バンドルとして作り、N-API のシンボルは実行時に解決する
  //   -DNAPI_VERSION=8: 使用する N-API のバージョン（古い Node でも読めるように固定）
  //   -fvisibility=hidden: モジュール登録関数以外のシンボルを外部に公開しない
  //   -Werror: 警告もエラー扱いにして品質を保つ
  run('xcrun', [
    'clang',
    '-arch',
    arch,
    '-isysroot',
    sdk,
    '-mmacosx-version-min=11.0',
    '-DNAPI_VERSION=8',
    '-O2',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-fvisibility=hidden',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-I',
    headers,
    source,
    '-framework',
    'CoreGraphics',
    '-o',
    output,
  ]);
  run('codesign', ['--force', '--sign', '-', output]);
  process.stdout.write(`Built ${path.relative(cliRoot, output)}\n`);
}
