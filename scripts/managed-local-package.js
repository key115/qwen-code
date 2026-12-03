/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 【補足】このファイルの役割: Managed Agent をローカル実行するためのランタイム一式
// （Spring Boot の server.jar、必要なら同梱の Java 21 JRE、manifest.json）を
// 配布用ディレクトリにコピー・検証する。scripts/create-managed-runtime-package.js から
// copyManagedLocalRuntime() として呼ばれる。

// 【補足】対応ターゲット（Node 流の `<platform>-<arch>`）と、JRE の release ファイルに
// 書かれる OS_NAME / OS_ARCH の期待値の対応表。Windows は非対応。
const TARGETS = new Map([
  ['darwin-arm64', ['Darwin', 'aarch64']],
  ['darwin-x64', ['Darwin', 'x86_64']],
  ['linux-arm64', ['Linux', 'aarch64']],
  ['linux-x64', ['Linux', 'x86_64']],
]);

// 【補足】処理の流れ:
// 1. target が対応プラットフォームで、runtime が 'node' であることを確認する。
// 2. jreHome が指定されていれば、その `release` ファイル（KEY="value" 形式）から
//    JAVA_VERSION / OS_NAME / OS_ARCH を読み、Java 21 かつターゲットと同じ OS・
//    アーキテクチャであること、bin/java・lib/modules・legal（ライセンス）が揃っていることを検証する。
//    （x86_64 の代わりに amd64 と書かれる JRE も許容する）
// 3. serverJar の先頭 4 バイトが ZIP のシグネチャ（PK\x03\x04 = 504b0304）かを確認する
//    （JAR は ZIP 形式なので、別のファイルを誤って渡した場合に気づける）。
// 4. server.jar と jre/ をコピーし、JAR の SHA-256 などを含む manifest.json を書き出す。
// jreHome がなければ「システムの Java を使う」（javaSource: 'system'）パッケージになる。
export function copyManagedLocalRuntime({
  destination,
  serverJar,
  jreHome,
  version,
  target,
  runtime,
}) {
  const expected = TARGETS.get(target);
  if (!expected || runtime !== 'node') {
    throw new Error(
      'Managed local packages require native Linux/macOS and the Node runtime.',
    );
  }
  let javaVersion;
  if (jreHome) {
    const release = fs.readFileSync(path.join(jreHome, 'release'), 'utf8');
    const field = (name) =>
      release.match(new RegExp(`^${name}="([^"]+)"$`, 'm'))?.[1];
    javaVersion = field('JAVA_VERSION');
    const architecture = field('OS_ARCH');
    if (
      !/^21(?:[.\-+]|$)/u.test(javaVersion ?? '') ||
      field('OS_NAME') !== expected[0] ||
      (architecture !== expected[1] &&
        !(expected[1] === 'x86_64' && architecture === 'amd64'))
    ) {
      throw new Error(`Managed JRE must be Java 21 for ${target}.`);
    }
    for (const required of ['bin/java', 'lib/modules', 'legal']) {
      if (!fs.existsSync(path.join(jreHome, required))) {
        throw new Error(
          `Managed JRE is missing ${required}; include the complete runtime and licenses.`,
        );
      }
    }
  }
  const jarBytes = fs.readFileSync(serverJar);
  if (jarBytes.subarray(0, 4).toString('hex') !== '504b0304') {
    throw new Error(
      'Managed server input must be the packaged Spring Boot JAR.',
    );
  }
  fs.mkdirSync(destination, { recursive: true });
  fs.copyFileSync(serverJar, path.join(destination, 'server.jar'));
  if (jreHome) {
    fs.cpSync(jreHome, path.join(destination, 'jre'), {
      recursive: true,
      dereference: true,
      // Node's native recursive copy can preserve links despite dereference.
      // A filter selects the JavaScript traversal that follows them.
      // Node のネイティブな再帰コピーは、dereference を指定してもリンクを保持してしまう
      // ことがある。filter を指定するとリンクを辿る JavaScript 実装の走査が選ばれる。
      // 【補足】そのため常に true を返すだけの filter をあえて渡している。
      filter: () => true,
    });
  }
  const manifest = {
    schemaVersion: 1,
    cliVersion: version,
    target,
    javaMajor: 21,
    javaSource: jreHome ? 'bundled' : 'system',
    javaVersion,
    serverSha256: crypto.createHash('sha256').update(jarBytes).digest('hex'),
  };
  fs.writeFileSync(
    path.join(destination, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}
