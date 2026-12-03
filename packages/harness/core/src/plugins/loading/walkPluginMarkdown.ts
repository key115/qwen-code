/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインのディレクトリを非同期に再帰走査し、見つけた .md ファイルごとに
// コールバック（onFile）を呼ぶ汎用ウォーカー。namespace にはルートからのサブディレクトリ名の配列が渡る。
// 主な呼び出し元: loading/pluginResourceCollector.ts の collectSkills()（stopAtSkillDir: true で使用）。

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { runLogger } from '../../utils/runLogger.js';

// 【補足】ファイル名が SKILL.md（大文字小文字無視）かを判定する正規表現。
const SKILL_MD_RE = /^skill\.md$/i;

// 【補足】引数:
//   - rootDir: 走査の起点ディレクトリ
//   - onFile: .md ファイルごとに呼ばれる非同期コールバック（fullPath, namespace）
//   - opts.stopAtSkillDir: true なら SKILL.md を含むディレクトリで再帰を止め、そのディレクトリの .md だけ渡す
//   - opts.logLabel: 警告ログに出すラベル
// 読めないディレクトリは警告を出してスキップする（例外は投げない）。
// 兄弟ディレクトリ・ファイルは Promise.all で並行に処理するため、onFile の呼び出し順は保証されない。
export async function walkPluginMarkdown(
  rootDir: string,
  onFile: (fullPath: string, namespace: string[]) => Promise<void>,
  opts: { stopAtSkillDir?: boolean; logLabel?: string } = {},
): Promise<void> {
  const label = opts.logLabel ?? 'plugin';

  async function scan(dirPath: string, namespace: string[]): Promise<void> {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      runLogger.warn(
        `[walkPluginMarkdown] Failed to scan ${label} directory ${dirPath}: ${error}`,
      );
      return;
    }

    if (
      opts.stopAtSkillDir &&
      entries.some((e) => e.isFile() && SKILL_MD_RE.test(e.name))
    ) {
      // Skill directory: collect .md files here, don't recurse.
      // 【訳】スキルディレクトリ: ここの .md ファイルを集め、これより下には再帰しない。
      await Promise.all(
        entries.map((entry) =>
          entry.isFile() && entry.name.toLowerCase().endsWith('.md')
            ? onFile(join(dirPath, entry.name), namespace)
            : undefined,
        ),
      );
      return;
    }

    await Promise.all(
      entries.map((entry) => {
        const fullPath = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          return scan(fullPath, [...namespace, entry.name]);
        }
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          return onFile(fullPath, namespace);
        }
        return undefined;
      }),
    );
  }

  await scan(rootDir, []);
}
