#!/usr/bin/env node

/**
 * 开发模式：同步资源 + esbuild watch 到 dist/extension（可通过 EXTENSION_OUT_DIR 覆盖）。
 *
 * 日本語
 * 開発モード: リソースを同期し、esbuild の watch で dist/extension に出力する（EXTENSION_OUT_DIR で上書き可能）。
 */

// 【補足】このファイルの役割: `npm run dev`（package.json）から起動される開発用ランチャー。
// 1. sync-extension.js を 1 回実行して静的ファイル・スクリプトを出力先へコピー
// 2. 続いて sync-extension.js --watch と config/esbuild.background.config.js --watch を子プロセスとして並列起動
// 3. Ctrl+C（SIGINT）/SIGTERM で子プロセスへ SIGINT を送り、自身も終了する

import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const outDir = process.env.EXTENSION_OUT_DIR || 'dist/extension';

// 【補足】子プロセスを起動する共通関数。stdio: 'inherit' で子の出力をそのまま親の端末に流し、
// 環境変数 EXTENSION_OUT_DIR を子にも引き継ぐ。子が異常終了（SIGINT 以外で終了コード非 0）したら
// 開発サーバー全体を止める（片方の watch だけ死んだまま気付かない状態を防ぐ）。
function startProcess(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    env: { ...process.env, EXTENSION_OUT_DIR: outDir },
    ...options,
  });

  child.on('exit', (code, signal) => {
    if (signal === 'SIGINT') {
      return;
    }
    if (code !== 0) {
      console.error(`${command} ${args.join(' ')} exited with code ${code}`);
      process.exit(code || 1);
    }
  });

  return child;
}

async function main() {
  // 先做一次完整同步，保证 dist/extension 准备好静态资源和脚本
  // まず一度フル同期し、dist/extension に静的リソースとスクリプトが揃った状態にする
  // 【補足】new Promise で子プロセスの exit イベントを await 可能な形に包んでいる（コールバック → Promise 変換）。
  await new Promise((resolve, reject) => {
    const syncOnce = startProcess('node', [
      'scripts/sync-extension.js',
      `--target=${outDir}`,
    ]);
    syncOnce.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Initial sync failed'));
    });
  });

  // 并行开启 watch：静态/脚本同步 + 背景脚本 esbuild
  // watch を並列で開始する: 静的ファイル/スクリプトの同期 + バックグラウンドスクリプトの esbuild
  const watchers = [
    startProcess('node', [
      'scripts/sync-extension.js',
      '--watch',
      `--target=${outDir}`,
    ]),
    startProcess('node', ['config/esbuild.background.config.js', '--watch']),
  ];

  // 优雅退出
  // グレースフルシャットダウン（後始末をしてから終了する）
  const shutdown = () => {
    watchers.forEach((proc) => {
      if (!proc.killed) {
        proc.kill('SIGINT');
      }
    });
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
