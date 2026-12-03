/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'vitest';
import { copyManagedLocalRuntime } from '../managed-local-package.js';

// 【補足】このファイルの役割: scripts/managed-local-package.js の copyManagedLocalRuntime() の単体テスト。
// この関数は Managed Agent サーバー（Java/Spring Boot の server.jar）と、それを動かす
// Java 21 の JRE（Java Runtime Environment）を CLI の配布パッケージ内にコピーし、
// バージョン・ターゲット・JAR の SHA-256 を記録した manifest.json を書き出す。
// 主な呼び出し元は scripts/create-managed-runtime-package.js（単体ランタイムアーカイブ作成）と
// scripts/create-standalone-package.js（スタンドアロン CLI パッケージ作成）。
// 本物の JRE は使わず、一時ディレクトリに「JRE っぽいディレクトリ構成」の偽物を作って検証する。
// テストランナーは vitest だが、アサーションは Node 標準の node:assert/strict を使っている。

// 【補足】各テストで共有する状態。temporary は一時ディレクトリのパス、options は
// copyManagedLocalRuntime() に渡す引数オブジェクト。beforeEach で毎回作り直す。
let temporary;
let options;
// 【補足】各テストの前に偽の JRE と偽の server.jar を用意する。構成は本物の JRE に合わせ、
// copyManagedLocalRuntime() が存在を必須とする bin/java・lib/modules・legal/ と、
// Java バージョン・OS・CPU アーキテクチャを判定するための release ファイルを置く。
// release の内容は「Java 21 / macOS（Darwin）/ Apple Silicon（aarch64）」= darwin-arm64 向け。
beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-package-'));
  const jreHome = path.join(temporary, 'jre');
  fs.mkdirSync(path.join(jreHome, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(jreHome, 'lib'));
  fs.mkdirSync(path.join(jreHome, 'legal'));
  fs.writeFileSync(
    path.join(jreHome, 'release'),
    'JAVA_VERSION="21.0.12"\nOS_NAME="Darwin"\nOS_ARCH="aarch64"\n',
  );
  fs.writeFileSync(path.join(jreHome, 'bin/java'), 'test runtime', {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(jreHome, 'lib/modules'), 'modules');
  fs.writeFileSync(path.join(jreHome, 'legal/LICENSE'), 'license');
  // 【補足】本物の JRE の legal/ にはシンボリックリンクが含まれることがあるため、COPYING を
  // LICENSE へのシンボリックリンクとして作る。コピー時にリンクが実ファイルへ展開されるかを
  // 1 つ目のテストで確認する。Windows ではシンボリックリンク作成に権限が要るので通常コピーで代用。
  if (process.platform === 'win32') {
    fs.copyFileSync(
      path.join(jreHome, 'legal/LICENSE'),
      path.join(jreHome, 'legal/COPYING'),
    );
  } else {
    fs.symlinkSync('LICENSE', path.join(jreHome, 'legal/COPYING'));
  }
  // 【補足】504b0304 は ZIP（= JAR）ファイルの先頭マジックナンバー "PK\x03\x04"。
  // 実装は先頭 4 バイトでしか JAR かどうかを判定しないので、6 バイトの偽 JAR で足りる。
  const serverJar = path.join(temporary, 'server.jar');
  fs.writeFileSync(serverJar, Buffer.from('504b03040000', 'hex'));
  options = {
    destination: path.join(temporary, 'package', 'lib', 'managed-runtime'),
    jreHome,
    serverJar,
    version: '0.25.3',
    target: 'darwin-arm64',
    runtime: 'node',
  };
});
// 【補足】テストごとに一時ディレクトリを丸ごと削除し、テスト間で状態が漏れないようにする。
afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

// 【補足】正常系: 戻り値の manifest と書き出された manifest.json が一致すること、
// JRE のライセンスファイルが欠けずにコピーされること、シンボリックリンク（COPYING）が
// リンクのままではなく実ファイルとしてコピーされること（配布アーカイブ内でリンク切れに
// ならないため）、java 実行ファイルの実行権限 0o755 が保たれることを確認する。

test('packages the complete JRE and server with version, target and digest', () => {
  const manifest = copyManagedLocalRuntime(options);
  const output = options.destination;
  assert.equal(manifest.cliVersion, options.version);
  assert.equal(manifest.target, options.target);
  assert.match(manifest.serverSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'))),
    manifest,
  );
  assert.equal(
    fs.readFileSync(path.join(output, 'jre/legal/LICENSE'), 'utf8'),
    'license',
  );
  assert.equal(
    fs.lstatSync(path.join(output, 'jre/legal/COPYING')).isSymbolicLink(),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(output, 'jre/legal/COPYING'), 'utf8'),
    'license',
  );
  assert.equal(
    fs.statSync(path.join(output, 'jre/bin/java')).mode & 0o777,
    0o755,
  );
});

// 【補足】異常系: 不正な入力でパッケージを作らないことを確認する。
// 1. JRE の release が darwin-arm64 なのに target=linux-x64 → Java/プラットフォーム不一致で拒否
// 2. runtime が 'bun'（Node 以外の JS ランタイム）→ 未対応として拒否
// 3. target が win-x64（Windows）→ ネイティブ Linux/macOS 以外は未対応として拒否
// 4. legal/（ライセンス）ディレクトリを削除 → 再配布に必要なライセンス欠落として拒否
test('rejects incompatible target, Java, and missing runtime licenses', () => {
  assert.throws(
    () => copyManagedLocalRuntime({ ...options, target: 'linux-x64' }),
    /Java 21 for linux-x64/u,
  );
  assert.throws(
    () => copyManagedLocalRuntime({ ...options, runtime: 'bun' }),
    /Node runtime/u,
  );
  assert.throws(
    () => copyManagedLocalRuntime({ ...options, target: 'win-x64' }),
    /native Linux/u,
  );
  fs.rmSync(path.join(options.jreHome, 'legal'), { recursive: true });
  assert.throws(
    () => copyManagedLocalRuntime(options),
    /complete runtime and licenses/u,
  );
});
