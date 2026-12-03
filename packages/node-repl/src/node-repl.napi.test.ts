/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeReplKernelManager } from './kernel-manager.js';
import { NodeReplSecurityPolicy } from './security-policy.js';

// #9333 acceptance criterion 6: a neutral fixture must cover N-API (.node)
// package loading. We compile a trivial N-API addon on demand with node-gyp and
// load it through a REPL cell via createRequire(import.meta.url) — the same
// native path the roadmap's Computer Use SDK (cua-driver, N-API) will use.
//
// If a C toolchain / node-gyp is unavailable, compilation fails and the addon
// test is skipped with a logged reason (the fixture is real, not synthesized).
//
// 日本語
// Issue #9333 の受け入れ条件 6: 特定製品に依存しない中立的なフィクスチャで、N-API（ネイティブアドオン
// `.node` ファイル）のパッケージ読み込みをカバーすること。node-gyp で最小限の N-API アドオンを
// その場でコンパイルし、REPL のセルから createRequire(import.meta.url) 経由で読み込む。これは
// ロードマップ上の Computer Use SDK（cua-driver、N-API 製）が使うのと同じネイティブ読み込み経路である。
//
// C コンパイラ等のツールチェーンや node-gyp が使えない環境ではコンパイルが失敗し、理由をログに出して
// アドオンのテストをスキップする（フィクスチャは本物のアドオンであり、偽物で代用はしない）。
//
// 【補足】このファイルの役割: ESM（import）しか使えない REPL セルからでも、CommonJS の require を
// 作ればネイティブアドオンを読み込めることを保証する結合テスト。フィクスチャのソースは src/fixtures/napi/。

const fixtureDir = fileURLToPath(new URL('./fixtures/napi', import.meta.url));
// 【補足】Windows でビルドのプロセスツリーごと強制終了するための taskkill.exe の絶対パス。
const windowsTaskkill = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
let builtAddonPath: string | null = null;
let buildError: string | null = null;
let manager: NodeReplKernelManager | null = null;

// 【補足】タイムアウトしたビルドを子孫プロセスごと強制終了する。node-gyp は make/コンパイラ等の
// 孫プロセスを起動するので、親だけ kill すると孫が残る。
// - Windows: taskkill /t（ツリー全体）/f（強制）。失敗したら直接 SIGKILL。
// - POSIX: detached で起動して独立したプロセスグループにしてあるので、負の PID（-pid）で
//   グループ全体に SIGKILL を送る。
function terminateBuild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (!child.pid) {
    child.kill('SIGKILL');
    return;
  }
  if (process.platform === 'win32') {
    execFile(
      windowsTaskkill,
      ['/f', '/t', '/pid', String(child.pid)],
      { timeout: 5_000 },
      (error) => {
        if (error) child.kill('SIGKILL');
      },
    );
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

// 【補足】`node-gyp rebuild` を実行し、成功で resolve、失敗（非 0 終了・シグナル・起動失敗）で reject する
// Promise を返す。コールバック型の子プロセス API を async/await で扱えるよう Promise で包んでいる。
// stderr は失敗理由の表示用に末尾 16KiB だけ保持し、110 秒で強制終了する（beforeAll の 120 秒より短くして、
// テストランナー側のタイムアウトより先に理由付きで失敗させるため）。
function rebuildAddon(nodeGyp: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeGyp, ['rebuild'], {
      cwd: fixtureDir,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-16_384);
    });
    const timeout = setTimeout(() => terminateBuild(child), 110_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve();
        return;
      }
      const reason = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
      const detail = stderr.trim();
      reject(
        new Error(
          `node-gyp rebuild failed (${reason})${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  });
}

// 【補足】全テストの前に 1 度だけアドオンをビルドする。失敗しても例外を投げず buildError に記録し、
// テスト側でスキップ判断する（ツールチェーンがない CI でもスイート全体を失敗させないため）。
beforeAll(async () => {
  try {
    const nodeGyp = fileURLToPath(
      new URL('../../../node_modules/.bin/node-gyp', import.meta.url),
    );
    await rebuildAddon(nodeGyp);
    const candidate = path.join(
      fixtureDir,
      'build',
      'Release',
      'napi_fixture.node',
    );
    if (fs.existsSync(candidate)) {
      builtAddonPath = candidate;
    } else {
      buildError = `addon not found at ${candidate} after build`;
    }
  } catch (error) {
    buildError = error instanceof Error ? error.message : String(error);
  }
}, 120_000);

afterAll(async () => {
  await manager?.dispose();
  // Clean the build output so it isn't left dirtying the tree.
  // （ビルド成果物を削除し、作業ツリーを汚したままにしない）
  fs.rmSync(path.join(fixtureDir, 'build'), { recursive: true, force: true });
});

// 【補足】readableRoots にフィクスチャのディレクトリを含め、カーネルがビルド済みアドオンを読めるようにする。
function makeManager(): NodeReplKernelManager {
  manager = new NodeReplKernelManager({
    cwd: process.cwd(),
    homeDir: os.homedir(),
    tmpRootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-napi-')),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [process.cwd(), fixtureDir],
  });
  return manager;
}

describe('node_repl N-API loading', () => {
  it('loads a native .node addon via createRequire and calls it', async () => {
    if (!builtAddonPath) {
      console.warn(
        `[node-repl] skipping N-API test — addon build unavailable: ${buildError}`,
      );
      return;
    }
    const m = makeManager();
    // 【補足】セル内で node:module の createRequire を使って require 関数を作り、.node ファイルを読み込む。
    // アドオンの add(19, 23) の結果 42 を nodeRepl.write() で出力し、テキストイベントとして受け取る。
    const code = [
      "const { createRequire } = await import('node:module');",
      'const require = createRequire(import.meta.url);',
      `const addon = require(${JSON.stringify(builtAddonPath)});`,
      'nodeRepl.write(String(addon.add(19, 23)));',
    ].join('\n');
    const outcome = await m.exec({ code, timeoutMs: 60_000 });
    expect(outcome.status).toBe('ok');
    const text = outcome.events
      .filter((e) => e.type === 'text')
      .map((e) => (e.type === 'text' ? e.text : ''))
      .join('');
    expect(text.trim()).toBe('42');
  });
});
