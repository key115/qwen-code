#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// 【補足】このファイルの役割: リリース前に、npm へ公開する @qwen-code/node-repl-mcp パッケージを検証する。
// .github/workflows/cd-cua-driver.yml の「Pack, publish-dry-run, and clean-install Node REPL tarball」
// ステップから --sdk-tarball / --browser-tarball / --output-dir 付きで実行される。手順:
// 1. npm run build → npm pack で tarball を 1 つ作り、名前・バージョン・必須ファイルの同梱と
//    開発用ファイル（src/、*.test.*）の非同梱を確認する。
// 2. 同じバージョンが npm レジストリに既にあれば integrity（ハッシュ）が一致することを確認し、
//    無ければ npm publish --dry-run で公開可能か確かめる（実際には公開しない）。
// 3. 一時ディレクトリに空の利用者プロジェクトを作って tarball をクリーンインストールし、
//    MCP クライアントで起動して instructions・ツール一覧・変数の永続化・リセットを確認する。
// 4. 結果（名前・バージョン・tarball パス・integrity・ファイル数）を JSON で stdout に出力する。

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDirectory, '..');
const npmRegistry = 'https://registry.npmjs.org';

// 【補足】コマンドライン引数で flag の次に来る値を返す。無ければエラー。
function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error(`missing ${flag}`);
  }
  return process.argv[index + 1];
}

// 【補足】子プロセスを同期実行し、終了コードが 0 以外なら例外にする。capture=true なら stdout を文字列で返す。
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? packageRoot,
    encoding: options.capture ? 'utf8' : undefined,
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(`${command} exited with status ${result.status}${detail}`);
  }
  return result.stdout;
}

const outputDirectory = path.resolve(valueAfter('--output-dir'));
// 【補足】未公開の同時リリース依存（cua-sdk / browser-use）のローカル tarball。npm install に一緒に渡し、
// レジストリにまだ無いバージョンでもクリーンインストールできるようにする。
const localDependencies = ['--sdk-tarball', '--browser-tarball'].flatMap(
  (flag) => {
    const index = process.argv.indexOf(flag);
    return index < 0 ? [] : [path.resolve(valueAfter(flag))];
  },
);
const manifest = JSON.parse(
  readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
);
if (manifest.name !== '@qwen-code/node-repl-mcp') {
  throw new Error(`unexpected package name ${manifest.name}`);
}

mkdirSync(outputDirectory, { recursive: true });
run('npm', ['run', 'build']);
const packOutput = JSON.parse(
  run('npm', ['pack', '.', '--pack-destination', outputDirectory, '--json'], {
    capture: true,
  }),
);
if (!Array.isArray(packOutput) || packOutput.length !== 1) {
  throw new Error('npm pack did not produce exactly one package');
}

const packed = packOutput[0];
if (packed.name !== manifest.name || packed.version !== manifest.version) {
  throw new Error(
    `packed identity ${packed.name}@${packed.version} does not match source`,
  );
}
const packedPaths = packed.files.map((entry) => entry.path);
for (const required of [
  'LICENSE',
  'README.md',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/kernel-manager.js',
  'dist/mcp-server.js',
  'dist/runtime/kernel.mjs',
  'dist/runtime/module-loader.mjs',
  'dist/runtime/tree-sitter-javascript.wasm',
]) {
  if (!packedPaths.includes(required)) {
    throw new Error(`packed Node REPL is missing ${required}`);
  }
}
const forbidden = packedPaths.find(
  (entry) => entry.startsWith('src/') || entry.includes('.test.'),
);
if (forbidden) {
  throw new Error(`packed Node REPL contains development source: ${forbidden}`);
}

const tarball = path.join(outputDirectory, packed.filename);
const tarballs = readdirSync(outputDirectory).filter((entry) =>
  entry.endsWith('.tgz'),
);
if (tarballs.length !== 1 || tarballs[0] !== packed.filename) {
  throw new Error(
    `expected exactly one Node REPL tarball, found ${tarballs.join(', ')}`,
  );
}
// 【補足】npm view が失敗（未公開バージョン）しても例外にしないよう、ここでは run() ではなく spawnSync を直接使う。
// 公開済みバージョンを別内容で上書きしようとしていないかの確認になる。
const remoteIntegrityResult = spawnSync(
  'npm',
  [
    'view',
    `${packed.name}@${packed.version}`,
    'dist.integrity',
    `--registry=${npmRegistry}`,
  ],
  { cwd: packageRoot, encoding: 'utf8', stdio: 'pipe' },
);
if (remoteIntegrityResult.error) throw remoteIntegrityResult.error;
const remoteIntegrity =
  remoteIntegrityResult.status === 0 ? remoteIntegrityResult.stdout.trim() : '';
if (remoteIntegrity) {
  if (remoteIntegrity !== packed.integrity) {
    throw new Error(
      `${packed.name}@${packed.version} already exists with different integrity`,
    );
  }
} else {
  run('npm', [
    'publish',
    tarball,
    '--dry-run',
    '--access',
    'public',
    '--json',
    `--registry=${npmRegistry}`,
  ]);
}

const consumer = mkdtempSync(path.join(tmpdir(), 'qwen-node-repl-consumer-'));
const textOf = (result) =>
  (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

try {
  writeFileSync(
    path.join(consumer, 'package.json'),
    `${JSON.stringify(
      { name: 'node-repl-release-smoke', private: true, type: 'module' },
      null,
      2,
    )}\n`,
  );
  run(
    'npm',
    [
      'install',
      tarball,
      ...localDependencies,
      '--no-audit',
      '--no-fund',
      `--registry=${npmRegistry}`,
    ],
    { cwd: consumer },
  );

  const installedRoot = path.join(
    consumer,
    'node_modules',
    '@qwen-code',
    'node-repl-mcp',
  );
  const installedManifest = JSON.parse(
    readFileSync(path.join(installedRoot, 'package.json'), 'utf8'),
  );
  if (
    installedManifest.name !== manifest.name ||
    installedManifest.version !== manifest.version
  ) {
    throw new Error('clean install resolved the wrong Node REPL package');
  }
  const serverEntry = path.join(installedRoot, 'dist', 'index.js');
  if (!existsSync(serverEntry)) {
    throw new Error('clean install is missing the Node REPL entry point');
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: consumer,
  });
  const client = new Client({
    name: 'node-repl-package-smoke',
    version: '0.0.0',
  });
  try {
    await client.connect(transport);
    // 【補足】MCP の initialize 応答に含まれる instructions が、短い（256 文字未満）最小限の内容で、
    // Computer Use の詳細を含まないことを確認する（詳細は初回の js 実行時にランタイム文書として渡す設計）。
    const instructions = client.getInstructions() ?? '';
    if (
      instructions.length === 0 ||
      instructions.length >= 256 ||
      !instructions.includes('runtime documentation') ||
      instructions.includes('Computer Use')
    ) {
      throw new Error(
        'MCP initialize instructions are not the minimal Node REPL contract',
      );
    }
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    if (names.join(',') !== 'js,js_reset') {
      throw new Error(`unexpected MCP tools: ${names.join(',')}`);
    }

    // 【補足】最初の js 呼び出しの結果に、プリロードされたランタイム文書（cua.desktop の説明）が含まれることを確認する。
    const initial = await client.callTool({
      name: 'js',
      arguments: { code: 'const releaseValue = 40;' },
    });
    if (initial.isError || !textOf(initial).includes('cua.desktop'))
      throw new Error(
        'clean package did not preload matching runtime documentation',
      );
    const persisted = await client.callTool({
      name: 'js',
      arguments: { code: 'nodeRepl.write(String(releaseValue + 2));' },
    });
    if (!textOf(persisted).includes('42')) {
      throw new Error('packed MCP server did not preserve cell bindings');
    }

    await client.callTool({ name: 'js_reset', arguments: {} });
    const reset = await client.callTool({
      name: 'js',
      arguments: { code: 'nodeRepl.write(typeof releaseValue);' },
    });
    if (!textOf(reset).includes('undefined')) {
      throw new Error('packed MCP server did not clear bindings on reset');
    }
  } finally {
    await client.close();
  }
} finally {
  // 【補足】成否に関わらず一時的な利用者プロジェクトを削除する。
  rmSync(consumer, { recursive: true, force: true });
}

process.stdout.write(
  `${JSON.stringify({
    name: packed.name,
    version: packed.version,
    tarball,
    integrity: packed.integrity,
    fileCount: packed.files.length,
  })}\n`,
);
