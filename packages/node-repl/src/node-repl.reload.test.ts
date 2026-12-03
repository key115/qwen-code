/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeReplKernelManager } from './kernel-manager.js';
import { NodeReplSecurityPolicy } from './security-policy.js';

// Locks down the documented asymmetry that has no other coverage:
//   - local .js/.mjs files RELOAD on every execution
//   - bare packages keep Node singleton semantics for the kernel's lifetime
//
// 日本語
// ドキュメントに書かれているが他にテストがない「非対称な挙動」を固定するテスト:
//   - ローカルの .js/.mjs ファイルは実行（セル）のたびに再読み込み（RELOAD）される
//   - bare パッケージ（`import('lodash')` のような名前指定）はカーネルが生きている間、
//     Node 標準のシングルトン（1 度読み込んだら同じインスタンスを使い回す）の挙動を保つ
//
// 【補足】このファイルの役割: 実際にカーネルを起動し、ローカルモジュールの再読み込みを確認する結合テスト。
// LLM がファイルを編集した後に再 import すれば最新内容が反映される、という README 記載の仕様を守るため。
// 再読み込みの実装は src/runtime/module-loader.mjs 側にある。

const managers: NodeReplKernelManager[] = [];
const tmpDirs: string[] = [];

function makeManager(cwd: string): NodeReplKernelManager {
  const manager = new NodeReplKernelManager({
    cwd,
    homeDir: os.homedir(),
    tmpRootDir: fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-node-repl-reload-'),
    ),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [cwd],
  });
  managers.push(manager);
  return manager;
}

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-src-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】実行結果のイベント列からテキスト出力（nodeRepl.write() の内容）だけを連結して取り出す。
function textOf(events: Array<{ type: string; text?: string }>): string {
  return events
    .filter((e) => e.type === 'text')
    .map((e) => e.text ?? '')
    .join('');
}

describe('local module reload semantics', () => {
  // 【補足】ディスク上のファイルを書き換えた後、次のセルで import すると新しい内容が見えること。
  // Node 標準の import キャッシュのままだと古い "first" が返ってしまう。
  it('reloads a local .mjs file after it changes on disk', async () => {
    const dir = makeTmpDir();
    const modulePath = path.join(dir, 'mod.mjs');
    fs.writeFileSync(modulePath, 'export const value = "first";');
    const manager = makeManager(dir);

    const first = await manager.exec({
      code: `const m1 = await import(${JSON.stringify(modulePath)}); nodeRepl.write(m1.value);`,
      timeoutMs: 30_000,
    });
    expect(first.status).toBe('ok');
    expect(textOf(first.events).trim()).toBe('first');

    fs.writeFileSync(modulePath, 'export const value = "second";');

    const second = await manager.exec({
      code: `const m2 = await import(${JSON.stringify(modulePath)}); nodeRepl.write(m2.value);`,
      timeoutMs: 30_000,
    });
    expect(second.status).toBe('ok');
    expect(textOf(second.events).trim()).toBe('second');
  });

  // 【補足】ファイルが変わっていなくても、セルごとにモジュールが新しくインスタンス化されるので、
  // モジュール内の変数 n は毎回 0 から始まる（2 回目も 1 が返る）。
  it('gives each execution a fresh instance of local module state', async () => {
    const dir = makeTmpDir();
    const modulePath = path.join(dir, 'counter.mjs');
    fs.writeFileSync(
      modulePath,
      'let n = 0; export function bump() { return ++n; }',
    );
    const manager = makeManager(dir);

    const spec = JSON.stringify(modulePath);
    const first = await manager.exec({
      code: `const a = await import(${spec}); nodeRepl.write(String(a.bump()));`,
      timeoutMs: 30_000,
    });
    const second = await manager.exec({
      code: `const b = await import(${spec}); nodeRepl.write(String(b.bump()));`,
      timeoutMs: 30_000,
    });

    // Module-level state resets because the local file is re-instantiated.
    // （ローカルファイルが再インスタンス化されるため、モジュールレベルの状態はリセットされる）
    expect(textOf(first.events).trim()).toBe('1');
    expect(textOf(second.events).trim()).toBe('1');
  });
});
