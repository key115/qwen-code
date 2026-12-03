#!/usr/bin/env node

/**
 * 将静态资源同步到目标扩展目录（默认 dist/extension 或通过 EXTENSION_OUT_DIR/--target 指定）。
 * - 复制 public 下的静态资源（manifest、icons）
 * - 背景脚本由 esbuild 输出到目标目录，此脚本不再复制 src/ 下的 JS/TS。
 * 支持 --watch 监听变更（不清空输出，便于与 esbuild --watch 共存）。
 *
 * 日本語
 * 静的リソースを対象の拡張ディレクトリへ同期する（既定は dist/extension。EXTENSION_OUT_DIR または --target で指定可能）。
 * - public 配下の静的リソース（manifest、icons）をコピーする
 * - バックグラウンドスクリプトは esbuild が対象ディレクトリへ出力するので、このスクリプトはもう src/ 配下の JS/TS をコピーしない。
 * --watch による変更監視に対応する（出力を消去しないので、esbuild --watch と共存しやすい）。
 */

// 【補足】このファイルの役割: package.json の build 系スクリプトと scripts/dev-watch.js から実行される。
// コピー後、manifest.json の version を manifest-version.js で Chrome 形式（例 1.2.3.65535）に変換し、
// 元の npm バージョン文字列は version_name（Chrome の拡張管理画面に表示される）に入れる。

import path from 'path';
import { fileURLToPath } from 'url';
import { realpathSync } from 'fs';
import fs from 'fs/promises';
import { watch } from 'fs';
import {
  resolveNightlyBuildNumber,
  toChromeManifestVersion,
} from './manifest-version.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const isWatch = args.includes('--watch');
const targetArg = args.find((arg) => arg.startsWith('--target='));
const targetDir = path.resolve(
  projectRoot,
  targetArg
    ? targetArg.split('=')[1]
    : process.env.EXTENSION_OUT_DIR || 'dist/extension',
);

const staticSrcDir = path.join(projectRoot, 'public');
// 【補足】出力先の manifest.json の version / version_name を package.json のバージョンから書き換える。
// public/manifest.json（コピー元）は変更しない。
export async function syncManifestVersion(sourceDir = projectRoot) {
  const packageJson = JSON.parse(
    await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8'),
  );
  const manifestPath = path.join(targetDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.version = toChromeManifestVersion(
    packageJson.version,
    resolveNightlyBuildNumber(packageJson.version),
  );
  manifest.version_name = packageJson.version;
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

// 【補足】clean=true なら出力先を丸ごと消してから public/ をコピーする（通常ビルド時）。
// watch 時は esbuild の出力を消さないよう clean=false で上書きコピーのみ行う。
async function copyStatic(clean = false) {
  if (clean) {
    await fs.rm(targetDir, { recursive: true, force: true });
  }
  await fs.mkdir(targetDir, { recursive: true });

  await fs.cp(staticSrcDir, targetDir, { recursive: true });
  await syncManifestVersion();
  console.log(
    `Static assets synced -> ${path.relative(projectRoot, targetDir)}`,
  );
}

async function syncAll({ clean } = { clean: false }) {
  await copyStatic(clean);
}

// 【補足】public/ を fs.watch で監視し、変更があれば再同期する。同期中に別の変更が来たら pending を立てて
// 終了後にもう 1 回だけ同期する（多重実行を防ぎつつ、最後の変更を取りこぼさない）。
function startWatchers() {
  const watchTargets = [path.join(projectRoot, 'public')];

  let syncing = false;
  let pending = false;

  const triggerSync = (reason = 'change') => {
    if (syncing) {
      pending = true;
      return;
    }
    syncing = true;
    syncAll({ clean: false })
      .then(() => console.log(`[watch] synced after ${reason}`))
      .catch((err) => console.error('Sync error:', err))
      .finally(() => {
        syncing = false;
        if (pending) {
          pending = false;
          triggerSync('pending change');
        }
      });
  };

  watchTargets.forEach((dir) => {
    watch(dir, { recursive: true }, (_, filename) => {
      triggerSync(`${path.relative(projectRoot, dir)}/${filename || ''}`);
    });
  });

  console.log(
    `Watching extension sources -> ${path.relative(projectRoot, targetDir)}`,
  );
}

async function main() {
  await syncAll({ clean: !isWatch });
  if (isWatch) {
    startWatchers();
  }
}

// Node realpaths the ESM main entry but not process.argv[1], so comparing the
// raw paths silently skips main() under a symlinked checkout.
// Node は ESM のメインエントリーを realpath 化するが process.argv[1] はしないため、生のパス同士を比べると
// シンボリックリンク経由のチェックアウトで main() が黙ってスキップされてしまう。
// 【補足】テストから syncManifestVersion を import したときに main() が走らないようにするための判定でもある。
const isMainEntry = () =>
  Boolean(process.argv[1]) && __filename === realpathSync(process.argv[1]);

if (isMainEntry()) {
  main().catch((err) => {
    console.error('Failed to sync extension assets:', err);
    process.exit(1);
  });
}
