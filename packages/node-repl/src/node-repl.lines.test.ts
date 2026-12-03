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

// Regression: reported stack line numbers must match the source the caller
// wrote, and must NOT drift as session bindings accumulate. The generated
// prelude is one physical line (compensated by lineOffset: -1) and the
// per-statement snapshot markers are newline-free.
//
// 日本語
// 回帰テスト（regression）: エラーのスタックトレースに出る行番号は、呼び出し側（LLM）が書いた
// ソースの行番号と一致しなければならず、セッション内の変数（バインディング）が増えてもずれてはいけない。
// 自動生成される前置コード（prelude）は物理的に 1 行にまとめられ（lineOffset: -1 で補正）、
// 文ごとのスナップショット用マーカーは改行を含まない。
//
// 【補足】このファイルの役割: 実際にカーネル子プロセスを起動する結合テスト。
// cell-transform.ts がユーザーのコードの前に prelude（過去セルの変数を復元するコード）を付け、
// runtime/module-loader.mjs が vm.SourceTextModule に lineOffset: -1 を指定して 1 行分を相殺している。
// prelude が複数行になったり、マーカーに改行が混ざると行番号がずれ、LLM がエラー箇所を誤解してしまう。

// 【補足】テスト中に作ったマネージャーを記録し、afterEach で dispose()（カーネル子プロセスの終了）する。
// これを忘れると子プロセスが残り、テストランナーが終了しなくなる。
const managers: NodeReplKernelManager[] = [];

function makeManager(): NodeReplKernelManager {
  const manager = new NodeReplKernelManager({
    cwd: process.cwd(),
    homeDir: os.homedir(),
    tmpRootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-line-')),
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: [process.cwd()],
  });
  managers.push(manager);
  return manager;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
});

/** First `<cellfile>:<line>:<col>` frame from the error stack. （エラースタックから最初の `<セルファイル>:<行>:<列>` を探し、行番号を返す） */
// 【補足】セルは `.qwen_node_repl_cell_<世代>_<execId>.mjs` という名前で評価されるので（runtime/kernel.mjs）、
// `_cell_` を含むフレームがユーザーのセルの位置を表す。
function reportedLine(stack: string | undefined): number | null {
  if (!stack) return null;
  const match = stack.match(/_cell_[^\s:]*:(\d+):\d+/);
  return match?.[1] ? Number(match[1]) : null;
}

describe('cell stack line fidelity', () => {
  it('reports the correct line with no prior bindings', async () => {
    const manager = makeManager();
    // throw is on source line 1
    // （throw はソースの 1 行目）
    const outcome = await manager.exec({
      code: 'throw new Error("boom");',
      timeoutMs: 30_000,
    });
    expect(outcome.status).toBe('error');
    expect(reportedLine(outcome.error?.stack)).toBe(1);
  });

  it('reports the correct line further down a cell', async () => {
    const manager = makeManager();
    const code = ['const a = 1;', 'const b = 2;', 'throw new Error("deep");'];
    const outcome = await manager.exec({
      code: code.join('\n'),
      timeoutMs: 30_000,
    });
    expect(outcome.status).toBe('error');
    // throw is on source line 3
    // （throw はソースの 3 行目）
    expect(reportedLine(outcome.error?.stack)).toBe(3);
  });

  it('does not drift as accumulated bindings grow', async () => {
    const manager = makeManager();
    // Build up many live bindings across several cells.
    // （複数のセルにまたがって多数の生きた変数を積み上げる。prelude がその分長くなる）
    for (let i = 0; i < 12; i++) {
      const ok = await manager.exec({
        code: `const v${i} = ${i};`,
        timeoutMs: 30_000,
      });
      expect(ok.status).toBe('ok');
    }
    // Same shape as the earlier test: throw on source line 3.
    // （前のテストと同じ形: throw は 3 行目）
    const outcome = await manager.exec({
      code: ['const x = 1;', 'const y = 2;', 'throw new Error("late");'].join(
        '\n',
      ),
      timeoutMs: 30_000,
    });
    expect(outcome.status).toBe('error');
    expect(reportedLine(outcome.error?.stack)).toBe(3);
  });

  // 【補足】セル用の lineOffset 補正が、セルから import した通常のモジュールにまで
  // 漏れて適用されていないかを確認する。
  it('keeps imported-module line numbers correct (no cell offset leakage)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-node-repl-lm-'));
    const modulePath = path.join(dir, 'thrower.mjs');
    // The throw sits on line 4 of the imported file.
    // （import されるファイルの 4 行目に throw がある）
    fs.writeFileSync(
      modulePath,
      [
        '// line 1',
        '// line 2',
        'export function boom() {',
        '  throw new Error("inner");',
        '}',
      ].join('\n'),
    );
    const manager = makeManager();
    try {
      const outcome = await manager.exec({
        code: [
          `const m = await import(${JSON.stringify(modulePath)});`,
          'm.boom();',
        ].join('\n'),
        timeoutMs: 30_000,
      });
      expect(outcome.status).toBe('error');
      const stack = outcome.error?.stack ?? '';
      // The imported module has no prelude and no lineOffset.
      // （import されたモジュールには prelude も lineOffset もないので、そのままの行番号になる）
      expect(stack).toMatch(/thrower\.mjs:4:/);
      // The cell call-site is on cell source line 2.
      // （セル側の呼び出し位置はセルの 2 行目）
      expect(reportedLine(stack)).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
