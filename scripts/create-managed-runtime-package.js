/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { copyManagedLocalRuntime } from './managed-local-package.js';

// 【補足】このファイルの役割: `npm run package:managed-runtime`（package.json）で実行され、
// Managed Agent Server（Java/Spring Boot の JAR）を、Java 21 ランタイム（JRE）付きまたは無しで
// 配布用の tar.gz にまとめ、SHA-256 チェックサムファイルも生成する。
// 実際のファイル配置・検証は scripts/managed-local-package.js の copyManagedLocalRuntime() が行う。
// テスト: scripts/tests/managed-runtime-package.test.js
//
// 【補足】node:util の parseArgs で CLI 引数を解析する（Java の Apache Commons CLI に相当）。
const { values } = parseArgs({
  options: {
    target: { type: 'string' },
    'server-jar': { type: 'string' },
    'jre-home': { type: 'string' },
    'without-jre': { type: 'boolean' },
    'out-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(
    'Usage: npm run package:managed-runtime -- --target TARGET --server-jar PATH (--jre-home DIR | --without-jre) [--out-dir DIR]\n' +
      'Packages the server JAR and manifest, optionally with Java 21. Reuses an installed matching Qwen CLI.\n' +
      '--without-jre builds a lite archive requiring local Java 21.\n' +
      'Targets: darwin-arm64, darwin-x64, linux-arm64, linux-x64.\n' +
      'Default output: packages/managed-agent-server/server/target/managed-runtime.',
  );
} else {
  for (const option of ['target', 'server-jar']) {
    if (!values[option]) throw new Error(`--${option} is required.`);
  }
  // 【補足】--jre-home と --without-jre はどちらか一方だけ必須（両方指定・両方未指定はエラー）。
  if (Boolean(values['jre-home']) === Boolean(values['without-jre'])) {
    throw new Error('Provide exactly one of --jre-home DIR or --without-jre.');
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  );
  const target = values.target;
  const outDir = path.resolve(
    values['out-dir'] ??
      path.join(
        root,
        'packages',
        'managed-agent-server',
        'server',
        'target',
        'managed-runtime',
      ),
  );
  // 【補足】一時ディレクトリに managed-runtime/<version>/<target>/ の構造を組み立ててから
  // まとめて tar に固め、最後に finally で一時ディレクトリを必ず消す。
  const temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-managed-runtime-'),
  );
  try {
    copyManagedLocalRuntime({
      destination: path.join(temporary, 'managed-runtime', version, target),
      serverJar: path.resolve(values['server-jar']),
      jreHome: values['jre-home']
        ? path.resolve(values['jre-home'])
        : undefined,
      version,
      target,
      runtime: 'node',
    });
    fs.mkdirSync(outDir, { recursive: true });
    const name = `qwen-code-managed-runtime-${values['without-jre'] ? 'lite-' : ''}${target}.tar.gz`;
    const archive = path.join(outDir, name);
    // 【補足】COPYFILE_DISABLE=1 は macOS の tar が拡張属性用の "._" ファイルを
    // アーカイブに混ぜるのを防ぐ。
    execFileSync('tar', ['-czf', archive, '-C', temporary, 'managed-runtime'], {
      stdio: 'inherit',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    // 【補足】アーカイブ全体をストリームで読みながら SHA-256 を計算し、
    // `sha256sum` 互換の形式（"<hex>  <ファイル名>"）で .sha256 ファイルに書き出す。
    // ファイル直下の for await はトップレベル await（ESM で使える）。
    const digest = createHash('sha256');
    for await (const chunk of fs.createReadStream(archive))
      digest.update(chunk);
    fs.writeFileSync(`${archive}.sha256`, `${digest.digest('hex')}  ${name}\n`);
    console.log(`Created ${archive}\nCreated ${archive}.sha256`);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
