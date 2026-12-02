#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: 公開前に @qwen-code/browser-use の npm パッケージを検証する CI 用スクリプト。
// .github/workflows/cd-cua-driver.yml から `--output-dir <dir>` 付きで呼ばれる。手順:
//   1. `npm pack --json` で tarball を作り、名前とバージョンが package.json と一致するか確認
//   2. 必須ファイル（dist/index.js、native-host.js、LICENSE など）が含まれるか確認
//   3. `npm publish --dry-run` で公開手順が通るか確認（実際には公開しない）
//   4. tarball のパスと integrity（ハッシュ）を JSON で標準出力に書き、後続ステップに渡す

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const index = process.argv.indexOf('--output-dir');
if (index < 0 || !process.argv[index + 1])
  throw new Error('missing --output-dir');
const output = resolve(process.argv[index + 1]);
mkdirSync(output, { recursive: true });
// 【補足】npm を同期実行する小さなヘルパー。capture=true なら標準出力を文字列で返し、
// false なら出力を端末にそのまま流す。終了コード非 0 は例外にする。
function run(args, capture = false) {
  const result = spawnSync('npm', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(result.stderr || `npm exited ${result.status}`);
  return result.stdout;
}
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const [packed] = JSON.parse(
  run(['pack', '.', '--pack-destination', output, '--json'], true),
);
if (
  packed.name !== '@qwen-code/browser-use' ||
  packed.version !== manifest.version
)
  throw new Error('browser package identity mismatch');
const files = new Set(packed.files.map((file) => file.path));
for (const name of [
  'LICENSE',
  'NOTICE',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/core/primitives.d.ts',
  'dist/sdk/types.d.ts',
  'dist/native-host.js',
  'dist/scripts/native-host-setup.js',
]) {
  if (!files.has(name)) throw new Error(`browser package missing ${name}`);
}
run([
  'publish',
  join(output, packed.filename),
  '--dry-run',
  '--access',
  'public',
  '--registry=https://registry.npmjs.org',
]);
process.stdout.write(
  JSON.stringify({
    name: packed.name,
    version: packed.version,
    tarball: join(output, packed.filename),
    integrity: packed.integrity,
  }) + '\n',
);
