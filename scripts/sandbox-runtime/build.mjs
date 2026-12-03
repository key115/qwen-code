/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 内部ランタイム・ツールサンドボックスの受け入れ検証に使う「候補（candidate）」
// インストール一式をビルドする。使い方: `node scripts/sandbox-runtime/build.mjs /absolute/empty/installation`
// （手順の全体像は scripts/sandbox-runtime/README.md）。
// 手順:
//   1. launcher.mjs を入口に、CLI と core の「実際の TypeScript ソース」を esbuild で 1 つの launcher.mjs にバンドルする。
//   2. サンドボックス内で使う bwrap relay / ファイル worker を別ファイルとしてバンドルする。
//   3. verify.mjs と source-manifest.mjs をコピーし、入力ソース・テストスクリプト・出力物のハッシュと
//      Git リビジョン/dirty 状態を manifest.json に記録する。
// verify.mjs は検証前にこの manifest と手元ソースを突き合わせ、別のソースからのビルドを検証してしまう事故を防ぐ。

import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { wasmLoader } from 'esbuild-plugin-wasm';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hashFile, readSourceIdentity } from './source-manifest.mjs';

const source = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(source, '../..');
const output = process.argv[2];
if (!output || !path.isAbsolute(output))
  throw new Error('Supply empty absolute artifact directory');
await fs.mkdir(output, { recursive: true });
if ((await fs.readdir(output)).length)
  throw new Error('Artifact directory must be empty');
// 【補足】ESM ファイルでは require が使えないため createRequire で作る（下の require.resolve 用）。
const require = createRequire(import.meta.url);
const coreExports = JSON.parse(
  await fs.readFile(path.join(root, 'packages/core/package.json'), 'utf8'),
).exports;
// 【補足】`@qwen-code/qwen-code-core`（およびサブパス）の import を、ビルド済み dist ではなく
// packages/core/src 配下の .ts ソースへ解決する関数。packages/core/package.json の exports
// （サブパスごとの公開先対応表）を読み、`./dist/src/xxx.js` → `./src/xxx.ts` に書き換える。
// 例: `@qwen-code/qwen-code-core/utils/debugLogger.js` → packages/core/src/utils/debugLogger.ts
// これにより、古い dist が残っていても「今のソース」を検証できる。
const coreSource = (specifier) => {
  const key =
    specifier === '@qwen-code/qwen-code-core'
      ? '.'
      : './' + specifier.slice('@qwen-code/qwen-code-core/'.length);
  const entry = coreExports[key];
  const file = typeof entry === 'string' ? entry : entry?.import;
  if (key === '.') return path.join(root, 'packages/core/src/index.ts');
  return path.join(
    root,
    'packages/core',
    (file ?? './src/' + key.slice(2))
      .replace('./dist/src/', './src/')
      .replace(/\.js$/, '.ts'),
  );
};
// 【補足】2 回の esbuild 呼び出しで共有する設定。本番の CLI バンドル設定（esbuild.config.js）に
// 近づけるため、ネイティブモジュールの external 指定、shim の注入、__dirname の置換、
// 依存パッケージの alias、WASM 読み込みなどを揃えている。
// - external: ネイティブ/任意依存はバンドルせず実行時に解決する。
// - define: ビルド時の文字列置換。CLI_VERSION は内部テスト用であることが分かる値に固定。
const common = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  metafile: true,
  external: [
    '@lydell/node-pty',
    'node-pty',
    '@qwen-code/audio-capture',
    '@teddyzhu/clipboard',
    'sharp',
  ],
  inject: [path.join(root, 'scripts/esbuild-shims.js')],
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.CLI_VERSION': '"0.23.4-internal-test"',
    global: 'globalThis',
    __dirname: '__qwen_dirname',
    __filename: '__qwen_filename',
  },
  loader: { '.node': 'file' },
  alias: {
    'is-in-ci': path.join(root, 'packages/cli/src/patches/is-in-ci.ts'),
    'jsonc-parser': require.resolve('jsonc-parser/lib/esm/main.js'),
    '@qwen-code/web-templates': path.join(
      root,
      'packages/web-templates/src/index.ts',
    ),
    punycode: require.resolve('punycode/'),
  },
  plugins: [
    // 【補足】esbuild プラグイン: core パッケージの import をすべて coreSource() でソースへ向ける。
    {
      name: 'actual-core-source',
      setup(b) {
        b.onResolve(
          { filter: /^@qwen-code\/qwen-code-core(?:\/|$)/ },
          (args) => ({ path: coreSource(args.path) }),
        );
      },
    },
    // 【補足】`xxx.wasm?binary` 形式の import を、ファイルのバイト列（Uint8Array）として埋め込むプラグイン。
    // 独自 namespace を使い、onLoad で binary ローダーを適用する。
    {
      name: 'wasm-binary',
      setup(b) {
        b.onResolve({ filter: /\.wasm\?binary$/ }, (args) => ({
          path: createRequire(path.join(args.resolveDir, '_dummy_.js')).resolve(
            args.path.replace(/\?binary$/, ''),
          ),
          namespace: 'wasm-binary',
        }));
        b.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, async (args) => ({
          contents: await fs.readFile(args.path),
          loader: 'binary',
        }));
      },
    },
    wasmLoader({ mode: 'embedded' }),
  ],
};
const result = await build({
  ...common,
  entryPoints: [path.join(source, 'launcher.mjs')],
  outfile: path.join(output, 'launcher.mjs'),
});
const workers = await build({
  ...common,
  entryPoints: {
    sandboxBwrapRelay: 'packages/core/src/sandbox/bwrap-relay.ts',
    sandboxFileWorker: 'packages/core/src/sandbox/file-worker.ts',
  },
  outdir: output,
});
await fs.writeFile(path.join(output, 'package.json'), '{"type":"module"}\n');
const inputs = {};
for (const file of Object.keys({
  ...result.metafile.inputs,
  ...workers.metafile.inputs,
})) {
  // 【補足】wasm-binary 名前空間の仮想パスは実ファイルパスではないためハッシュ対象から外す。
  if (file.startsWith('wasm-binary:')) continue;
  inputs[file] = await hashFile(path.resolve(root, file));
}
// 【補足】バンドルに含まれないが検証結果に影響するもの（このディレクトリのスクリプト・README、
// ルートの package.json / lockfile / tsconfig、scripts/tests の sandbox-runtime テスト）も入力として記録する。
for (const name of (await fs.readdir(source))
  .filter((name) => name.endsWith('.mjs') || name === 'README.md')
  .sort()) {
  const file = path.join(source, name);
  inputs[path.relative(root, file)] = await hashFile(file);
}
for (const name of [
  'package.json',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'packages/core/package.json',
  'packages/cli/package.json',
]) {
  inputs[name] = await hashFile(path.join(root, name));
}
const scriptsTests = path.join(root, 'scripts/tests');
for (const name of (await fs.readdir(scriptsTests))
  .filter((name) => /^sandbox-runtime-.*\.test\.js$/.test(name))
  .sort()) {
  const file = path.join(scriptsTests, name);
  inputs[path.relative(root, file)] = await hashFile(file);
}
await fs.copyFile(
  path.join(source, 'verify.mjs'),
  path.join(output, 'verify.mjs'),
);
await fs.copyFile(
  path.join(source, 'source-manifest.mjs'),
  path.join(output, 'source-manifest.mjs'),
);
// 【補足】出力物すべてのハッシュ。verify.mjs が実行前後に再計算して改ざん・変更がないか確認する。
const artifacts = {};
for (const file of await fs.readdir(output))
  artifacts[file] = await hashFile(path.join(output, file));
const sourceIdentity = readSourceIdentity(root);
const manifestPath = path.join(output, 'manifest.json');
await fs.writeFile(
  manifestPath,
  JSON.stringify(
    {
      created: new Date().toISOString(),
      ...sourceIdentity,
      inputs,
      artifacts,
    },
    null,
    2,
  ),
);
// 【補足】manifest 自体のハッシュも標準出力に出し、証跡（evidence）として保存できるようにする。
const manifestSha256 = await hashFile(manifestPath);
if (sourceIdentity.dirty)
  console.warn('WARNING: candidate built from a dirty worktree.');
console.log(
  JSON.stringify(
    { output, inputs: Object.keys(inputs).length, artifacts, manifestSha256 },
    null,
    2,
  ),
);
