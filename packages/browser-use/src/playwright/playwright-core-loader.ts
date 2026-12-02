/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱（bundled）された playwright-core を、このモジュール自身の
// 場所を起点に読み込み、バージョンがビルド時に固定したものと一致するかを検証する。
// export するのは chromium（Playwright の Chromium ブラウザ型）だけで、
// playwright-session.ts が CDP 経由で Chrome に接続するために使う。
// モジュール読み込み時（import 時）に一度だけ loadPlaywrightCore() が実行される点に注意。
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as PlaywrightCore from 'playwright-core';

import { BrowserRuntimeError, operationErrorMessage } from '../core/errors.js';

// The pinned playwright-core version from package.json, injected by build.mjs
// and vitest.config.ts.
// package.json で固定した playwright-core のバージョン。build.mjs と vitest.config.ts が注入する。
// 【補足】`declare const` は「実体は外部（ビルド時の置換）にある」ことを型検査器に伝える宣言で、
// JS は出力されない。esbuild の define 機能で文字列リテラルに置き換えられる。
declare const __QWEN_PLAYWRIGHT_CORE_VERSION__: string;

// 【補足】ランタイムが不完全（playwright-core が欠けている・版が違う）ことを示すエラーを作る。
// ワークスペースにパッケージを追加するのではなく、Qwen Code の再インストールを促す。
function incompleteRuntime(detail: string): BrowserRuntimeError {
  const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
  return new BrowserRuntimeError(
    'OPERATION_FAILED',
    `The Browser Use runtime in ${runtimeDir} is incomplete: ${detail}. ` +
      'Reinstall Qwen Code instead of installing packages into the workspace.',
    { runtimeDir },
  );
}

// 【補足】step を実行し、例外が出たら incompleteRuntime エラーに包み直すジェネリック関数。
// <T> は Java のジェネリクスと同様に、step の戻り値型をそのまま返り値型にする。
function orIncomplete<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    const reason = operationErrorMessage(error).split('\n', 1)[0];
    throw incompleteRuntime(
      `its bundled playwright-core could not be loaded (${reason})`,
    );
  }
}

// The node_repl kernel resolves bare imports only from registered module roots
// and the session cwd, so the SDK resolves playwright-core itself, from its own
// location, where the runtime ships it (runtime/node_modules).
//
// 日本語
// node_repl カーネルは、裸の import（'playwright-core' のようなパッケージ名指定）を登録済みの
// モジュールルートとセッションの cwd からしか解決しない。そのため SDK は playwright-core を
// 自分自身の場所から、つまりランタイムが同梱している場所（runtime/node_modules）から解決する。
// 【補足】createRequire は ESM から CommonJS の require を作る Node.js の API。
function loadPlaywrightCore(): typeof PlaywrightCore {
  const manifestPath = orIncomplete(() =>
    createRequire(import.meta.url).resolve('playwright-core/package.json'),
  );
  // That lookup continues into every node_modules above the runtime, so a
  // missing bundled copy can fall through to another install. Only the
  // version is enforced: a copy of the pinned version elsewhere runs the same
  // code, and outside the staged runtime (dist, tests, smoke scripts) the
  // package's own node_modules is the legitimate source.
  //
  // 日本語
  // この検索はランタイムより上位のすべての node_modules へ続くため、同梱コピーが欠けていると
  // 別の場所のインストールに行き着くことがある。強制するのはバージョンだけである: 固定版と同じ
  // 版のコピーなら別の場所にあっても同じコードが動き、ステージ済みランタイムの外（dist、テスト、
  // スモークスクリプト）では、パッケージ自身の node_modules が正当な取得元だからである。
  const packageRequire = createRequire(manifestPath);
  const { version } = orIncomplete(
    () => packageRequire(manifestPath) as { version?: unknown },
  );
  if (version !== __QWEN_PLAYWRIGHT_CORE_VERSION__) {
    throw incompleteRuntime(
      `it resolved playwright-core ${String(version)} at ` +
        `${path.dirname(manifestPath)} instead of its bundled ` +
        __QWEN_PLAYWRIGHT_CORE_VERSION__,
    );
  }
  // Resolving the package's own name from its manifest loads that package's
  // entry, so the code that runs is the version checked above.
  // パッケージのマニフェストを起点にパッケージ自身の名前を解決すると、そのパッケージの
  // エントリが読み込まれる。よって実行されるコードは上で検査したバージョンのものになる。
  return orIncomplete(
    () => packageRequire('playwright-core') as typeof PlaywrightCore,
  );
}

// 【補足】分割代入で chromium だけを取り出して export する（読み込み失敗時は import 自体が例外になる）。
export const { chromium } = loadPlaywrightCore();
