/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  measureAgentsMdSize,
  evaluateAgentsMdSize,
  formatAgentsMdSizeWarning,
} from './agentsMdSize.js';
import { parseAgentsMdSizePolicy } from '../config-service/features/agentsMdSizePolicy.js';

// 【補足】このファイルの役割: agentsMdSize.ts（プロジェクト指示ファイル AGENTS.md の合計サイズ計測と警告）の単体テスト。
// AGENTS.md はプロンプトに毎回読み込まれるため、大きすぎるとコンテキストウィンドウとトークンを圧迫する。
// measureAgentsMdSize() はプロジェクトルート → cwd の各ディレクトリで「1 ディレクトリ 1 ファイル」
// （AGENTS.override.md > AGENTS.md > フォールバック名 の優先順）を選んでバイト数を合計し、
// evaluateAgentsMdSize() がしきい値（既定 32KiB）以上かを判定する。
// 計測は内容を切り詰めない（警告のみ）。呼び出し元: packages/harness/core/src/context/memoryContextManager.ts。

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// `fixtures.splice(0)` は配列の中身を全部取り出して空にする（削除中に配列が残らないように）。

const fixtures: string[] = [];
afterEach(async () => {
  for (const directory of fixtures.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});
// 【補足】<tmp>/agents-size-test-xxx/（.git があるのでプロジェクトルート）と、その下の nested/（cwd）を作る。
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agents-size-test-'));
  fixtures.push(root);
  await fs.mkdir(path.join(root, '.git'));
  const cwd = path.join(root, 'nested');
  await fs.mkdir(cwd);
  return { root, cwd };
}
// 【補足】テスト既定の計測オプション（ルート判定は .git、フォールバック名は CUSTOM.md、読み込み許可あり）。
// overrides で一部だけ差し替えられる（スプレッド構文 `...` で後勝ち）。
function measure(cwd: string, overrides = {}) {
  return measureAgentsMdSize({
    cwd,
    boundaryMarkers: ['.git'],
    fallbackFilenames: ['CUSTOM.md'],
    allowed: true,
    ...overrides,
  });
}

describe('project instruction chain size', () => {
  // 【補足】次の 4 点をまとめて検証する:
  //   1. サイズは文字数ではなく生の UTF-8 バイト数（中国語・絵文字・HTML コメントもそのまま数える）
  //   2. cwd では AGENTS.override.md が選ばれ、同じ階層の AGENTS.md / CUSTOM.md は数えない
  //   3. AGENTS.local.md・@import された extra.md・.qwen/rules/ は対象外（別のスコープ扱い）
  //   4. 結果はルート（depth=0）→ cwd（depth=1）の順で、totalBytes は各ファイルの合計
  it('sums raw UTF-8 bytes root -> cwd, preferring override and excluding other scopes', async () => {
    const { root, cwd } = await fixture();
    await fs.writeFile(path.join(root, 'AGENTS.md'), '<!--原始-->\n@extra.md');
    await fs.writeFile(path.join(cwd, 'AGENTS.override.md'), '中文😀');
    for (const name of [
      'AGENTS.md',
      'AGENTS.local.md',
      'CUSTOM.md',
      'extra.md',
    ])
      await fs.writeFile(path.join(cwd, name), 'x'.repeat(50_000));
    await fs.mkdir(path.join(cwd, '.qwen', 'rules'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.qwen', 'rules', 'large.md'),
      'x'.repeat(50_000),
    );
    const result = await measure(cwd);
    expect(
      result.files.map((file) => [file.path, file.bytes, file.depth]),
    ).toEqual([
      [
        path.join(root, 'AGENTS.md'),
        Buffer.byteLength('<!--原始-->\n@extra.md'),
        0,
      ],
      [path.join(cwd, 'AGENTS.override.md'), Buffer.byteLength('中文😀'), 1],
    ]);
    expect(result.totalBytes).toBe(
      result.files.reduce((sum, file) => sum + file.bytes, 0),
    );
    expect(result.loadStatus).toBe('complete');
  });

  // 【補足】ルートマーカーが見つからない（空リスト / 存在しないマーカー）ときは親を遡らず、
  // cwd だけを計測すること（root の AGENTS.md 'root' は数えず 'cwd' の 3 バイトのみ）。
  it('uses only cwd without a root marker and honors an empty marker list', async () => {
    const { root, cwd } = await fixture();
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'root');
    await fs.writeFile(path.join(cwd, 'CUSTOM.md'), 'cwd');
    expect((await measure(cwd, { boundaryMarkers: [] })).totalBytes).toBe(3);
    expect(
      (await measure(cwd, { boundaryMarkers: ['.missing-marker'] })).files.map(
        (file) => file.path,
      ),
    ).toEqual([path.join(cwd, 'CUSTOM.md')]);
  });

  // 【補足】空白だけの AGENTS.override.md が選ばれた場合、その階層の AGENTS.md へフォールバックしない。
  // 実際の指示ローダーと同じ選択規則にしておかないと、計測値と実際の読み込み量がずれるため。
  it('does not fall back from a selected whitespace-only override', async () => {
    const { cwd } = await fixture();
    await fs.writeFile(path.join(cwd, 'AGENTS.override.md'), ' \n');
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'ignored');
    expect((await measure(cwd)).loadStatus).toBe('absent');
    expect((await measure(cwd)).totalBytes).toBe(0);
  });

  // 【補足】信頼されていないなどで読み込みが許可されない（allowed: false）場合は 'blocked'、
  // 単にファイルが無い場合は 'absent' と区別すること。
  it('distinguishes blocked from absent and does not scan blocked projects', async () => {
    const { cwd } = await fixture();
    const blocked = await measure(cwd, { allowed: false });
    expect(blocked.loadStatus).toBe('blocked');
    expect((await measure(cwd)).loadStatus).toBe('absent');
  });

  // 【補足】権限 0 にして読めないファイルを作り、読み込み失敗を「0 バイトで完了」と誤記録せず
  // 'partial'（一部のみ計測）とすること。finally で権限を戻し、afterEach の削除が失敗しないようにする。
  // 【推測】root ユーザーで実行すると chmod 0 でも読めてしまい、このテストは環境依存になる。
  it('marks read failures partial instead of treating them as a complete zero sample', async () => {
    const { root, cwd } = await fixture();
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'root');
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'unreadable');
    await fs.chmod(path.join(cwd, 'AGENTS.md'), 0);
    try {
      const result = await measure(cwd);
      expect(result.loadStatus).toBe('partial');
      expect(result.readErrorCount).toBe(1);
      expect(result.totalBytes).toBe(4);
    } finally {
      await fs.chmod(path.join(cwd, 'AGENTS.md'), 0o600);
    }
  });

  // 【補足】しきい値ちょうど（32,768 バイト）で警告になる（>= 判定）こと、startup でも refresh でも
  // 毎回判定されること、しきい値を 1 バイト上げると警告されないこと、
  // 警告文にファイルパスが含まれること、そして計測がファイルを切り詰めないことを確認する。
  it('warns at equality on every evaluation and keeps full sizes', async () => {
    const { cwd } = await fixture();
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'x'.repeat(32_768));
    const raw = await measure(cwd);
    const policy = parseAgentsMdSizePolicy(undefined);
    const first = evaluateAgentsMdSize(raw, policy, 'startup');
    const next = evaluateAgentsMdSize(raw, policy, 'refresh');
    expect(first.thresholdReached).toBe(true);
    expect(next.thresholdReached).toBe(true);
    expect(
      evaluateAgentsMdSize(
        raw,
        { projectDocMaxBytes: 32_769, source: 'qcs' },
        'qcs_update',
      ).thresholdReached,
    ).toBe(false);
    expect(formatAgentsMdSizeWarning(first)).toContain(
      path.join(cwd, 'AGENTS.md'),
    );
    expect((await fs.stat(path.join(cwd, 'AGENTS.md'))).size).toBe(32_768);
  });
});
