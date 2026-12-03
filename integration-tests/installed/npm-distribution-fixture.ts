/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { observe, sameProcess } from './process-observer.js';
import * as fs from 'node:fs';
import path from 'node:path';
import type { InteractiveSession } from '../interactive/interactive-session.js';

// 【補足】このファイルの役割: 「インストール済み npm パッケージ」の受け入れテスト群が共有する補助関数集。
// - 主な利用元: npm-distribution.test.ts / npm-opentui.test.ts（vitest.distribution.config.ts /
//   vitest.installed.config.ts から実行）と、CI スクリプト bind-distribution-artifact.ts。
// - sha / inventory: ファイル・ディレクトリの SHA-256 とモードを列挙し、「インストールや実行の前後で
//   ファイル群が変わっていないか」を deepEqual で比較するための目録（inventory）を作る。
// - cells: 端末エミュレーター上の画面セルを読み、コードのシンタックスハイライトが効いているかを判定する。
// - checkout: git HEAD と未コミット差分のハッシュで「どのソースから作ったか」を識別する。
// - ownedCommand: 外部コマンド（npm install など）を専用プロセスグループで起動し、子孫プロセスも含めて
//   確実に後始末（cleanup）したうえで、stdout/stderr/結果 JSON を証跡として保存する。

// 【補足】ファイル内容の SHA-256 を 16 進文字列で返す。
export const sha = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const save = (file: string, value: unknown) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// 【補足】check() が true を返すまで 100ms 間隔でポーリングし、budget ミリ秒以内に成立すれば true、
// 期限切れなら false を返す（例外は投げない）。check は同期・非同期どちらでもよい
// （戻り値の型 `boolean | Promise<boolean>` はユニオン型で、await はどちらにも使える）。
export async function until(
  check: () => boolean | Promise<boolean>,
  budget = 15_000,
) {
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}
// 【補足】目録の 1 エントリ。シンボリックリンクならリンク先文字列のみ、通常ファイルならハッシュ・
// バイト数・パーミッション（8 進表記の文字列）を持つ。`symlink: string | false` で両者を区別する。
export type Entry = {
  symlink: string | false;
  sha256?: string;
  bytes?: number;
  mode?: string;
};
// 【補足】directory 配下を再帰的に走査し、相対パス → Entry の目録を作る。
// readdirSync の結果を sort() して順序を安定させ、lstat でシンボリックリンクを辿らずに判定する
// （リンク先の外部ファイルを目録に混ぜないため）。
export function inventory(directory: string): Record<string, Entry> {
  const result: Record<string, Entry> = {};
  const walk = (folder: string) => {
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name);
      const stat = fs.lstatSync(file);
      const relative = path.relative(directory, file);
      if (stat.isSymbolicLink())
        result[relative] = { symlink: fs.readlinkSync(file) };
      else if (stat.isDirectory()) walk(file);
      else {
        assert.ok(stat.isFile());
        result[relative] = {
          symlink: false,
          sha256: sha(file),
          bytes: stat.size,
          mode: `0o${(stat.mode & 0o777).toString(8)}`,
        };
      }
    }
  };
  walk(directory);
  return result;
}
// 【補足】単一ファイル版の inventory。
export function inventoryEntry(file: string): Entry {
  const stat = fs.lstatSync(file);
  return stat.isSymbolicLink()
    ? { symlink: fs.readlinkSync(file) }
    : {
        symlink: false,
        sha256: sha(file),
        bytes: stat.size,
        mode: `0o${(stat.mode & 0o777).toString(8)}`,
      };
}
// 【補足】テストが表示させたコード行 `const R3_HIGHLIGHT_VALUE = 42;` を画面から探し、
// キーワード `const` と数値 `42` の前景色（fg）が両方とも既定色以外（>= 0）で、かつ互いに異なるなら
// 「シンタックスハイライトされている」と判定する。該当行が見つからなければ undefined。
// 呼び出し元は until() と組み合わせ、ハイライトが描画されるまで待つ。
export async function cells(session: InteractiveSession) {
  const rows = await session.viewportCells();
  const row = rows.find((entry) =>
    entry.text.includes('const R3_HIGHLIGHT_VALUE = 42;'),
  );
  if (!row) return undefined;
  const keyword = row.cells[row.text.indexOf('const')];
  const number = row.cells[row.text.indexOf('42;')];
  return {
    text: row.text,
    attrs: row.cells,
    highlighted: Boolean(
      keyword &&
        number &&
        keyword.fg >= 0 &&
        number.fg >= 0 &&
        keyword.fg !== number.fg,
    ),
  };
}

// 【補足】ソースの同一性を表す値。HEAD のコミット ID と、`git diff HEAD --binary`
// （未コミット変更）の SHA-256 の組。bind-distribution-artifact.ts がアーティファクトの出所確認に使う。
export function checkout(root: string) {
  return {
    head: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
    }).trim(),
    diff: createHash('sha256')
      .update(
        execFileSync('git', ['diff', 'HEAD', '--binary'], {
          cwd: root,
          timeout: 10_000,
        }),
      )
      .digest('hex'),
  };
}

// 【補足】外部コマンドを「所有」して実行するヘルパー。手順:
// 1. 出力ディレクトリ out を新規作成（既存なら失敗＝過去の試行を上書きしない）。
// 2. detached: true で新しいプロセスグループとして spawn し、PID をファイルに書いて
//    process-observer.ts の observe() に子孫プロセスを追跡させる。
// 3. seconds 秒でタイムアウトしたらグループ全体（負の PID 指定）に SIGTERM、さらに 5 秒後 SIGKILL。
// 4. 正常終了（code 0・シグナルなし）と、子孫プロセスがすべて消えたことを確認。
// 5. finally で観測結果・残存プロセス・後始末エラーを facts にまとめ、stdout.log / stderr.log /
//    result.json を保存する。いずれかの失敗があれば最後に throw し、成功時は stdout を返す。
export async function ownedCommand(
  out: string,
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  seconds = 600,
) {
  assert.equal(fs.existsSync(out), false, 'never overwrite a command attempt');
  fs.mkdirSync(out, { recursive: true });
  const pidFile = path.join(out, 'pid');
  const observer = observe(pidFile);
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killer: ReturnType<typeof setTimeout> | undefined;
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let failure: unknown;
  const facts: Record<string, unknown> = { outcome: 'RUNNING', bin, args, cwd };
  try {
    child = spawn(bin, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr!.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const done = new Promise<void>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('close', (code, signal) => {
        facts.code = code;
        facts.signal = signal;
        resolve();
      });
    });
    // 【補足】done を await する前に失敗した場合の「未処理の Promise 拒否（unhandled rejection）」警告を防ぐ。
    void done.catch(() => {});
    assert.ok(child.pid);
    fs.writeFileSync(pidFile, String(child.pid));
    observer.poll();
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child!.pid!, signal);
      } catch {
        /* already exited （既に終了済み） */
      }
    };
    timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
    }, seconds * 1000);
    killer = setTimeout(() => kill('SIGKILL'), seconds * 1000 + 5000);
    await done;
    assert.equal(timedOut, false);
    assert.equal(facts.code, 0, stderr);
    assert.equal(facts.signal, null);
    assert.ok(
      await until(
        () => observer.snapshot().every((row) => !sameProcess(row)),
        3000,
      ),
    );
  } catch (error) {
    failure = error;
  } finally {
    if (timer) clearTimeout(timer);
    if (killer) clearTimeout(killer);
    const errors: string[] = [];
    try {
      facts.observerError = observer.stop();
      facts.captured = observer.snapshot();
      if (!observer.snapshot().some((row) => row.pid === child?.pid))
        errors.push('owned command root was not observed');
      facts.liveBeforeCleanup = observer.snapshot().filter(sameProcess);
      if (facts.observerError) errors.push(String(facts.observerError));
      if ((facts.liveBeforeCleanup as unknown[]).length)
        errors.push('owned command survived before cleanup');
    } catch (error) {
      errors.push(String(error));
    }
    try {
      await observer.cleanup();
    } catch (error) {
      errors.push(String(error));
    }
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already exited （既に終了済み） */
      }
      if (
        !(await until(
          () => child!.exitCode !== null || child!.signalCode !== null,
          5000,
        ))
      ) {
        errors.push('owned command did not exit after cleanup');
      }
    }
    facts.timedOut = timedOut;
    facts.cleanupErrors = errors;
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」。本体の失敗を後始末エラーで上書きしない。
    if (errors.length) failure ??= new Error(errors.join('\n'));
    facts.outcome = failure ? 'FAIL' : 'PASS';
    facts.error = failure ? String(failure) : undefined;
    fs.writeFileSync(path.join(out, 'stdout.log'), stdout);
    fs.writeFileSync(path.join(out, 'stderr.log'), stderr);
    save(path.join(out, 'result.json'), facts);
  }
  if (failure) throw failure;
  return stdout;
}
