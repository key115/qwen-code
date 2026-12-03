/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

// 【補足】このファイルの役割: テスト専用ヘルパー。ディレクトリツリーの「指紋」を文字列配列で取る。
// 処理の前後で describeTree() の結果を比べ、読み取り専用のはずの処理（設定ファイルの読み込みなど）が
// ファイルを書き換えたり、タイムスタンプを更新したり、作り直したりしていないことを証明するために使う。
// 主な利用元: packages/cli/src/config/settings-snapshot.test.ts、
// packages/cli/src/config/managed-compatibility.test.ts。

/**
 * Every entry under `root` with its bytes and identity (inode, modification
 * and change times), to prove a read leaves the tree exactly as it found it.
 *
 * 日本語
 * `root` 配下のすべてのエントリを、その中身（バイト列）と同一性（inode 番号、更新時刻 mtime、
 * 状態変更時刻 ctime）付きで列挙する。読み取り処理がツリーを元のまま残したことを証明するために使う。
 * 【補足】出力例: `settings.json 1234:1700000000000000000:1700000000000000000 {"a":1}`。
 * ディレクトリは末尾に `/` を付けて再帰し、シンボリックリンクは lstat で辿らずに 'link' と表記する。
 * ナノ秒精度の時刻を得るため `{ bigint: true }` で stat を取る（number では精度が足りない）。
 * readdir の結果を sort() して順序を固定し、比較が安定するようにしている。
 */
export function describeTree(root: string): string[] {
  const lines: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory).sort()) {
      const entryPath = path.join(directory, entry);
      const stats = fs.lstatSync(entryPath, { bigint: true });
      const identity = `${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
      if (stats.isDirectory()) {
        lines.push(`${path.relative(root, entryPath)}/ ${identity}`);
        walk(entryPath);
      } else {
        lines.push(
          `${path.relative(root, entryPath)} ${identity} ${
            stats.isFile() ? fs.readFileSync(entryPath, 'utf8') : 'link'
          }`,
        );
      }
    }
  };
  walk(root);
  return lines;
}
