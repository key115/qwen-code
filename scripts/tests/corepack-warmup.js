/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: scripts/tests/vitest.config.ts の globalSetup に登録されている
// 「事前ウォームアップ」スクリプト。テスト開始前に一度だけ `corepack pnpm --version` を実行し、
// package.json の packageManager で固定（pin）された pnpm をキャッシュに用意しておく。
// corepack は Node.js 同梱のツールで、プロジェクト指定のパッケージマネージャー版を自動ダウンロードする。
// テスト: scripts/tests/corepack-warmup.test.js

// 【補足】リポジトリルート（このファイルから 2 階層上）の絶対パス。
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Vitest globalSetup: runs once, before any worker forks. Several suites
// spawn the real `corepack pnpm`, and CI routes HOME to a fresh per-run
// directory, so without this every worker downloads the pinned pnpm into a
// cold cache at the same time. A losing concurrent install can leave the
// version folder unusable, and every later `corepack pnpm` on that home then
// crashes with MODULE_NOT_FOUND (#12436). Keeping the download serial avoids
// the race entirely.
//
// 日本語
// Vitest の globalSetup: どのワーカープロセスも fork される前に 1 回だけ実行される。
// 複数のテストスイートが本物の `corepack pnpm` を起動し、さらに CI は実行ごとに HOME を新しい
// ディレクトリに向けるため、これが無いと全ワーカーが空のキャッシュへ固定版 pnpm を同時に
// ダウンロードしてしまう。競合に負けたインストールはバージョンフォルダを壊れた状態で残すことがあり、
// 以後その HOME での `corepack pnpm` は MODULE_NOT_FOUND で落ち続ける（#12436）。
// ダウンロードを直列（1 回）にすることで競合そのものを無くす。
// 【補足】export default の関数が vitest から globalSetup として呼ばれる（Java の main に近い入口）。
export default function setup() {
  ensurePinnedPnpm();
}

function spawnPinnedPnpm() {
  return spawnSync('corepack', ['pnpm', '--version'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
}

// 【補足】固定版 pnpm が動くことを保証する。手順:
//   1. `corepack pnpm --version` を実行し、成功（status 0）なら終了
//   2. 失敗したら、キャッシュ上のインストール先フォルダが存在する場合のみ削除して 1 回だけ再試行
//   3. それでも失敗（または消すべきフォルダが無い）なら、corepack の出力を含めて例外を投げる
// 引数 spawn / env はテストで差し替えるための依存性注入（DI）用。デフォルト引数で本番値を使う。
export function ensurePinnedPnpm(spawn = spawnPinnedPnpm, env = process.env) {
  let result = spawn();
  if (result.status === 0) {
    return;
  }
  // An interrupted or raced earlier install can leave the pinned version
  // folder present but broken, and corepack keeps reusing it. Purge it once
  // so the retry reinstalls from scratch instead of reusing the wreckage.
  // 中断された、あるいは競合した過去のインストールが、固定版のフォルダを「存在するが壊れた」
  // 状態で残すことがあり、corepack はそれを使い回し続ける。一度だけ削除して、
  // 再試行時に残骸を使わずゼロから再インストールさせる。
  const installDir = pinnedPnpmInstallDir(env);
  if (installDir && existsSync(installDir)) {
    rmSync(installDir, { recursive: true, force: true });
    result = spawn();
    if (result.status === 0) {
      return;
    }
  }
  throw new Error(
    `corepack could not provide the pinned pnpm (status ${result.status}): ` +
      (result.stderr || result.stdout || result.error),
  );
}

// Mirrors corepack's own cache layout: COREPACK_HOME ?? <cache root>/node/corepack,
// then v1/<name>/<version>.
// corepack 自身のキャッシュ配置を再現している: COREPACK_HOME があればそれ、無ければ
// <キャッシュルート>/node/corepack を使い、その下の v1/<名前>/<バージョン> がインストール先。
// 【補足】`?.` はオプショナルチェーン（null/undefined なら以降を評価せず undefined）、
// `??` は null/undefined のときだけ右辺を使う演算子。packageManager は例: "pnpm@10.x.y+sha512..."。
// キャッシュルートは XDG_CACHE_HOME → LOCALAPPDATA → HOME 配下（Windows は AppData/Local、他は .cache）の順で決まる。
function pinnedPnpmInstallDir(env) {
  const { packageManager } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  const version = packageManager?.match(/^pnpm@([^+]+)/)?.[1];
  if (!version) {
    return null;
  }
  const home =
    env['COREPACK_HOME'] ??
    join(
      env['XDG_CACHE_HOME'] ??
        env['LOCALAPPDATA'] ??
        join(
          env['HOME'] ?? homedir(),
          process.platform === 'win32' ? join('AppData', 'Local') : '.cache',
        ),
      'node',
      'corepack',
    );
  return join(home, 'v1', 'pnpm', version);
}
