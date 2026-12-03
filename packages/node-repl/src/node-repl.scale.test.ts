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

// #9333 acceptance criterion 10: >=100 consecutive mixed cells on one kernel,
// and >=10 concurrent isolated kernels with no cross-talk and no residual
// processes / temp dirs.
//
// 日本語
// Issue #9333 の受け入れ条件 10: 1 つのカーネルで種類の混ざったセルを 100 回以上連続実行できること、
// および 10 個以上のカーネルを同時に動かしても互いに干渉（cross-talk）せず、終了後にプロセスや
// 一時ディレクトリが残らないこと。
//
// 【補足】このファイルの役割: 実際のカーネル子プロセスを使った負荷・分離の結合テスト。
// MCP サーバーは長時間同じカーネルを使い続け、複数セッションが並行することもあるので、
// 状態の蓄積や並行実行でおかしくならないこと、リソースが確実に後片付けされることを確認する。

const managers: NodeReplKernelManager[] = [];

function makeManager(): NodeReplKernelManager {
  const manager = new NodeReplKernelManager({
    cwd: process.cwd(),
    homeDir: os.homedir(),
    tmpRootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-scale-')),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [process.cwd()],
  });
  managers.push(manager);
  return manager;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
});

function firstText(events: Array<{ type: string; text?: string }>): string {
  return events
    .filter((e) => e.type === 'text')
    .map((e) => e.text ?? '')
    .join('');
}

describe('node_repl scale & isolation', () => {
  // 【補足】通常出力・例外・画像出力を混ぜた 100 セルを同じカーネルで連続実行し、状態が正しく積み上がるか確認する。
  it('runs 100 consecutive mixed cells on a single kernel', async () => {
    const manager = makeManager();
    // 【補足】1×1 ピクセルの PNG 画像を base64 で表したもの。画像出力経路（emitImage）を通すために使う。
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // Seed an accumulator binding.
    // （以降のセルで加算していく集計用の変数を作っておく）
    await manager.exec({ code: 'let total = 0;', timeoutMs: 30_000 });

    for (let i = 1; i <= 100; i++) {
      if (i % 25 === 0) {
        // Every 25th cell: emit an image.
        // （25 回に 1 回は画像を出力する。atob で base64 をバイナリ文字列に戻し、Uint8Array に変換している）
        const outcome = await manager.exec({
          code: `await nodeRepl.emitImage({ bytes: Uint8Array.from(atob(${JSON.stringify(
            png,
          )}), c => c.charCodeAt(0)), mimeType: 'image/png' });`,
          timeoutMs: 30_000,
        });
        expect(outcome.status).toBe('ok');
      } else if (i % 10 === 0) {
        // Every 10th cell: throw, then confirm state survived (partial commit
        // of the accumulator happened before the throw).
        // （10 回に 1 回は例外を投げ、その後も状態が残っていることを確認する。
        //   例外の前に行われた加算は「部分コミット（partial commit）」で保存される）
        const outcome = await manager.exec({
          code: `total += 1; throw new Error("boom ${i}");`,
          timeoutMs: 30_000,
        });
        expect(outcome.status).toBe('error');
      } else {
        const outcome = await manager.exec({
          code: `total += 1; nodeRepl.write(String(total));`,
          timeoutMs: 30_000,
        });
        expect(outcome.status).toBe('ok');
      }
    }

    // Of 100 cells: 4 image cells (i%25==0) do not increment; the other 96
    // each do `total += 1`. The 8 throwing cells (i%10==0, not %25) increment
    // BEFORE throwing, and that mutation must survive via partial-commit-on-
    // throw — so total = 96 (not 88). This asserts partial commit works.
    //
    // 日本語
    // 100 セル中: 画像セル 4 つ（i%25==0）は加算しない。残り 96 セルはそれぞれ `total += 1` を行う。
    // 例外を投げる 8 セル（i%10==0 かつ %25 でない）は throw の「前に」加算しており、その変更は
    // 例外時の部分コミットで保持されなければならない。よって total = 96（88 ではない）。
    // これにより部分コミットが機能していることを確認する。
    // 【補足】README の「ランタイムエラー時は完了した文までのチェックポイントを保持する」仕様の検証。
    // タイムアウト・キャンセル時はこれと異なり、セル開始時の値に戻される。
    const final = await manager.exec({
      code: 'nodeRepl.write(String(total));',
      timeoutMs: 30_000,
    });
    expect(final.status).toBe('ok');
    expect(firstText(final.events).trim()).toBe('96');
  });

  // 【補足】10 個のマネージャー（＝ 10 個のカーネル子プロセス）を同時に動かし、変数・PID・出力が混ざらず、後片付けされることを確認する。
  it('isolates 10 concurrent kernels (no binding/pid/output cross-talk)', async () => {
    const count = 10;
    const kernels = Array.from({ length: count }, () => makeManager());

    // Each kernel binds a distinct value concurrently.
    // （各カーネルで異なる値の変数を同時に定義する。Promise.all で 10 個の exec を並行に待つ）
    await Promise.all(
      kernels.map((m, i) =>
        m.exec({ code: `const tag = ${i * 100};`, timeoutMs: 30_000 }),
      ),
    );

    // Read each back concurrently; values must not leak across kernels.
    // （それぞれ同時に読み戻す。値が他のカーネルに漏れてはいけない）
    const outcomes = await Promise.all(
      kernels.map((m) =>
        m.exec({ code: 'nodeRepl.write(String(tag));', timeoutMs: 30_000 }),
      ),
    );

    outcomes.forEach((outcome, i) => {
      expect(outcome.status).toBe('ok');
      expect(firstText(outcome.events).trim()).toBe(String(i * 100));
    });

    // Distinct PIDs => genuinely separate processes.
    // （PID がすべて異なる ＝ 本当に別々のプロセスである）
    const pids = new Set(kernels.map((m) => m.getKernelPid()));
    expect(pids.size).toBe(count);
    expect([...pids].every((pid) => typeof pid === 'number' && pid > 0)).toBe(
      true,
    );

    // Dispose and confirm every process tree is gone and temp dirs removed.
    // （破棄（dispose）した後、すべてのプロセスが終了し一時ディレクトリが削除されたことを確認する）
    // 【補足】process.kill(pid, 0) はシグナルを送らずにプロセスの存在だけを調べる POSIX の慣用句。
    // プロセスがなければ例外になるので、例外が出れば「生きていない」と判定する。
    const tmpDirs = kernels.map((m) => m.getSessionTmpDir());
    const livePids = kernels.map((m) => m.getKernelPid());
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));

    for (const pid of livePids) {
      if (typeof pid !== 'number') continue;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
    for (const dir of tmpDirs) {
      if (dir) expect(fs.existsSync(dir)).toBe(false);
    }
  });
});
