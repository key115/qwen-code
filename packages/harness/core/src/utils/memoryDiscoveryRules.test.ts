/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getEnvironmentMemoryPaths } from './memoryDiscovery.js';
import { CONFIG_DIR, normalizePath } from './paths.js';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: memoryDiscovery.ts の getEnvironmentMemoryPaths() が、
// ルールディレクトリ（<プロジェクト>/<CONFIG_DIR>/rules/、例: .qwen/rules）へのアクセスに失敗したときの
// 「縮退（degradation）」動作をテストする。getEnvironmentMemoryPaths はプロジェクトの AGENTS.md と
// rules/*.md を集めてプロンプトに読み込むメモリファイルの一覧を返す。
// 期待する動作:
//   - 権限エラー（EPERM/EACCES）: ルールは諦めるが AGENTS.md の発見は続け、警告ログを残す
//   - 存在しない（ENOENT/ENOTDIR）: 普通の状況なので黙ってスキップ（警告なし）
//   - その他の I/O エラー（EIO）: 権限問題に偽装せず、元の例外をそのまま投げる
// テスト名（describe/it の文字列）は中国語なので、各テストの直前に日本語で意味を書いた。

// 【補足】fs/promises を「中身は本物のまま spy 可能なオブジェクト」に置き換える（ESM の制約回避）。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

// 【補足】失敗させる対象の fs 操作の一覧。`as const` で ['realpath', 'readdir', 'readFile'] を
// リテラル型のタプルにし、`(typeof operations)[number]` でその要素のユニオン型
// 'realpath' | 'readdir' | 'readFile' を作っている（Java の enum に近い使い方）。
const operations = ['realpath', 'readdir', 'readFile'] as const;
type RuleReadOperation = (typeof operations)[number];

// 【補足】指定した fs 操作のうち、第 1 引数が targetPath のときだけ error で失敗させ、
// それ以外のパスは本物の関数（Reflect.apply で元の this と引数のまま呼ぶ）に委ねる。
// パスは normalizePath で正規化してから比較する（Windows の区切り文字・大文字小文字の差を吸収）。
function rejectRuleAccess(
  operation: RuleReadOperation,
  targetPath: string,
  error: NodeJS.ErrnoException,
): void {
  const original = fs[operation];
  vi.spyOn(fs, operation).mockImplementation((...args: unknown[]) => {
    if (normalizePath(String(args[0])) === normalizePath(targetPath)) {
      return Promise.reject(error);
    }
    return Reflect.apply(original, fs, args);
  });
}

// 【補足】「ルールへのアクセス失敗時の発見処理の縮退」。
describe('规则访问失败时的发现降级', () => {
  let projectDir: string;
  let contextFile: string;
  let rulesDir: string;
  let ruleFile: string;

  // 【補足】一時ディレクトリに「.git（プロジェクトルートの目印）、AGENTS.md、rules/style.md」を作る。
  // ファイル内容の中国語は「プロジェクト説明」「ルール本文は診断ログに入れてはならない」の意味で、
  // 警告ログにファイル内容が漏れないこと（パスと操作名・エラーコードのみ）を暗に示している。
  // runLogger.warn は spy にして出力を抑えつつ呼び出しを検証する。
  beforeEach(async () => {
    projectDir = normalizePath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'rule-access-test-')),
    );
    rulesDir = path.join(projectDir, CONFIG_DIR, 'rules');
    contextFile = normalizePath(path.join(projectDir, 'AGENTS.md'));
    ruleFile = normalizePath(path.join(rulesDir, 'style.md'));
    await fs.mkdir(path.join(projectDir, '.git'));
    await fs.mkdir(rulesDir, { recursive: true });
    await fs.writeFile(contextFile, '# 项目说明');
    await fs.writeFile(ruleFile, '# 规则正文不应进入诊断日志');
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  // 【補足】3 つの fs 操作それぞれについて同じ検証を繰り返す。readFile はルールファイル、
  // realpath/readdir はルールディレクトリを失敗対象にする。
  describe.each(operations)('%s', (operation) => {
    // 【補足】「<エラーコード> はプロジェクト説明の発見を妨げず、権限による縮退の診断を記録する」。
    // 結果に AGENTS.md だけが含まれ、warn に { operation, code, path } が渡されること。
    it.each(['EPERM', 'EACCES'])(
      '%s 不阻断项目说明发现，并记录权限降级诊断',
      async (code) => {
        const targetPath = operation === 'readFile' ? ruleFile : rulesDir;
        rejectRuleAccess(
          operation,
          targetPath,
          Object.assign(new Error(), { code }),
        );

        await expect(
          getEnvironmentMemoryPaths([projectDir], ['AGENTS.md']),
        ).resolves.toEqual({ project: [contextFile], local: [] });
        expect(runLogger.warn).toHaveBeenCalledWith(expect.any(String), {
          operation,
          code,
          path: targetPath,
        });
      },
    );

    // 【補足】「その他の I/O エラーは元の例外を保持し、権限による縮退に偽装しない」。
    // ディスク障害などを黙って無視すると、ルールが欠けた状態に気づけなくなるため。
    it('其他 I/O 错误保留原异常，不伪装成权限降级', async () => {
      const targetPath = operation === 'readFile' ? ruleFile : rulesDir;
      const error = Object.assign(new Error('I/O failure'), { code: 'EIO' });
      rejectRuleAccess(operation, targetPath, error);

      await expect(
        getEnvironmentMemoryPaths([projectDir], ['AGENTS.md']),
      ).rejects.toBe(error);
      expect(runLogger.warn).not.toHaveBeenCalled();
    });
  });

  // 【補足】「<エラーコード> は従来どおり黙ってスキップし、権限の警告を出さない」。
  // rules ディレクトリが無いのはごく普通の状態なので、警告で利用者を煩わせない。
  it.each(['ENOENT', 'ENOTDIR'])(
    '%s 仍静默跳过，不产生权限告警',
    async (code) => {
      rejectRuleAccess(
        'realpath',
        rulesDir,
        Object.assign(new Error(), { code }),
      );

      await expect(
        getEnvironmentMemoryPaths([projectDir], ['AGENTS.md']),
      ).resolves.toEqual({ project: [contextFile], local: [] });
      expect(runLogger.warn).not.toHaveBeenCalled();
    },
  );

  // 【補足】「読めないルールのサブディレクトリがあっても、同じ階層の読めるルールには影響しない」。
  // rules/blocked/ の readdir だけを EPERM にし、rules/style.md は結果に含まれること
  // （1 か所の失敗で全体を諦めない）。中国語のファイル内容は「読めないルール」の意味。
  it('不可读的规则子目录不影响同级可读规则', async () => {
    const blockedDir = normalizePath(path.join(rulesDir, 'blocked'));
    await fs.mkdir(blockedDir);
    await fs.writeFile(path.join(blockedDir, 'hidden.md'), '# 不可读规则');
    rejectRuleAccess(
      'readdir',
      blockedDir,
      Object.assign(new Error(), { code: 'EPERM' }),
    );

    const result = await getEnvironmentMemoryPaths([projectDir], ['AGENTS.md']);

    expect(result).toEqual({
      project: [contextFile, ruleFile].sort(),
      local: [],
    });
    expect(runLogger.warn).toHaveBeenCalledWith(expect.any(String), {
      operation: 'readdir',
      code: 'EPERM',
      path: blockedDir,
    });
  });
});
