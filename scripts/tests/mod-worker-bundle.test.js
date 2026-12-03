/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

// 【補足】このファイルの役割: esbuild.config.js がバンドルする Mod 用ワーカー
// （packages/core/src/mods/mod-worker.ts → dist/mod-worker.js）が、バンドル後に「別の場所へ
// 移動しても」単体で動くことを確かめる結合テスト。worker_threads はメインバンドルのチャンクを
// 共有できないため、ワーカーは自己完結した 1 ファイルでなければならない。依存が欠けていると
// 配布物（npm / スタンドアロン）でだけ Mod 機能が壊れる、という気付きにくい不具合になる。
// 流れ: 本物の esbuild.config.js を import → mod-worker だけを一時ディレクトリへビルド →
// ワーカーを起動 → TypeScript で書かれ相対 import を含む Mod を 'load' → コマンドを実行して結果を確認。

// 【補足】vi.hoisted() はモックファクトリ（vi.mock）より先に評価される値を作る仕組み。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、通常の const はまだ未初期化で参照できない。
// directory = ビルド出力先の一時ディレクトリ、build = esbuild の build() が返す Promise。

const state = vi.hoisted(() => ({ directory: '', build: undefined }));
// 【補足】esbuild をモックし、esbuild.config.js が呼ぶ多数の build() のうち mod-worker を
// 含む呼び出しだけを本物の esbuild で実行する（エントリを mod-worker 1 つに絞り、出力先を一時
// ディレクトリに差し替える）。それ以外のビルド（cli 本体など）は空の結果を返して即終了させ、
// テストを速く、かつ共有の dist/ を汚さないようにしている。
vi.mock('esbuild', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    default: {
      build(options) {
        if (!options.entryPoints['mod-worker'])
          return Promise.resolve({ metafile: {} });
        state.build = actual.build({
          ...options,
          entryPoints: { 'mod-worker': options.entryPoints['mod-worker'] },
          outdir: state.directory,
        });
        return state.build;
      },
    },
  };
});
// Import the real build configuration without cleaning the shared dist directory.
// 共有の dist ディレクトリを掃除させずに、本物のビルド設定を import する。
// 【補足】esbuild.config.js はビルド前に rmSync で dist を消すので、rmSync だけを空関数に差し替える。
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  rmSync: vi.fn(),
}));

let worker;
afterEach(async () => {
  await worker?.terminate();
  worker = undefined;
  if (state.directory)
    await rm(state.directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// 【補足】DEV=false で本番ビルド設定を選ばせ、vi.resetModules() でモジュールキャッシュを消してから
// esbuild.config.js を import する（import した瞬間にビルドが走るスクリプトなので、毎回評価し直す必要がある）。
// その後、Mod の helper.ts と package.json（"type":"module" で ESM として扱わせる）を出力先に置く。
it('runs a relocated bundled worker with TypeScript and relative imports', async () => {
  state.directory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-mod-worker-bundle-')),
  );
  vi.stubEnv('DEV', 'false');
  vi.resetModules();
  await import('../../esbuild.config.js');
  await state.build;
  await writeFile(
    path.join(state.directory, 'package.json'),
    '{"type":"module"}',
  );
  await writeFile(
    path.join(state.directory, 'helper.ts'),
    'export const greeting: string = "bundled";',
  );
  worker = new Worker(path.join(state.directory, 'mod-worker.js'), {
    workerData: new SharedArrayBuffer(4),
  });
  // 【補足】workerData の SharedArrayBuffer(4) は、ワーカー側が中断フラグ（Int32Array）として使う共有メモリ。
  // dispatch() はワーカーへ 1 リクエストを送り、対応する応答を Promise で待つ補助関数:
  //   1. 連番 root を振って postMessage（phase: 0 はホストと同期する段階番号）。
  //   2. 'message' を受けたら root が一致し 'log' 以外のものだけを採用。phase が違えば異常として失敗。
  //   3. type が 'error' なら reject、それ以外は reply.json を JSON として解析して resolve。
  //   4. どちらの場合もリスナーを外す（外さないと後続の dispatch で古いリスナーが反応してしまう）。
  let sequence = 0;
  const dispatch = (request) =>
    new Promise((resolve, reject) => {
      const root = ++sequence;
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const onMessage = (reply) => {
        if (reply.root !== root || reply.type === 'log') return;
        if (reply.phase !== 0)
          return onError(new Error('Unexpected Mod phase'));
        cleanup();
        if (reply.type === 'error') reject(new Error(reply.message));
        else resolve(JSON.parse(reply.json));
      };
      const cleanup = () => {
        worker.off('error', onError);
        worker.off('message', onMessage);
      };
      worker.on('error', onError);
      worker.on('message', onMessage);
      worker.postMessage({ ...request, root, phase: 0 });
    });
  // 【補足】'load' で Mod を 1 つ読み込む。source は TypeScript（型注釈付きの helper.ts を
  // './helper.js' として相対 import）で、register() 内で session.start 時にコマンド 'hello' を登録し、
  // command.run で greeting・オプション値・`typeof process` を連結して返す。
  const commands = await dispatch({
    type: 'load',
    cwd: state.directory,
    plugins: [
      {
        id: 'fixture',
        name: 'fixture',
        options: { value: 'option' },
        source: {
          root: state.directory,
          entry: path.join(state.directory, 'entry.ts'),
          source: `import { greeting } from './helper.js'; export function register(on, options) {
      on('session.start', async ($, e, next) => { await $.command.register({ name: 'hello', description: 'Bundled' }); return next(e); });
      on('command.run', {command:'hello'}, () => ({text: greeting + ':' + options.value + ':' + typeof process}));
    }`,
        },
      },
    ],
  });
  // 【補足】load の応答は「どのフックを持つか」の宣言。コマンド 'hello' だけが登録されていること。
  expect(commands).toEqual({
    tools: false,
    commands: [{ name: 'hello', description: 'Bundled', plugin: 'fixture' }],
    turnStart: false,
    promptSubmit: [],
    turnComplete: [],
    render: {},
  });
  // 【補足】'bundled' = TS ファイルの相対 import が解決できた、'option' = オプションが渡った、
  // 'undefined' = Mod は QuickJS サンドボックス内で動くので Node の process が見えない、ことを示す。
  expect(
    await dispatch({ type: 'command', command: 'hello', args: '' }),
  ).toEqual({ text: 'bundled:option:undefined' });
});
