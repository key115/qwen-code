/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { keepManifestLayout } from '../keep-manifest-layout.js';

// 【補足】このファイルの役割: scripts/keep-manifest-layout.js の keepManifestLayout() の単体テスト。
// リリース時に `pnpm version` がバージョンを書き換えると、package.json 全体を再シリアライズして
// 依存関係の並び替えや空ブロックの削除まで行ってしまう（その結果 NOTICES.txt が変わり main CI が落ちた: #12486）。
// keepManifestLayout(original, updated) は「元のテキストのトップレベル version だけを新しい値に差し替える」関数で、
// scripts/version.js から使われる。ここではその 3 つの性質を検証する。

describe('keepManifestLayout', () => {
  it('keeps dependency order and empty blocks, taking only the new version', () => {
    // Shapes from the v0.24.4 bump: pnpm sorted the companion's dependencies
    // and dropped web-templates' empty block.
    // v0.24.4 のバージョン上げで実際に起きた形: pnpm が companion の dependencies を並べ替え、
    // web-templates の空ブロックを削除した。
    // 【補足】期待値は「original の version だけを 0.24.4 に変えたもの」。並び順や空の
    // optionalDependencies が保たれることを確認している。
    const original = `{
  "name": "companion",
  "version": "0.24.3",
  "dependencies": {
    "@qwen-code/sdk": "*",
    "@modelcontextprotocol/sdk": "^1.30.0"
  },
  "optionalDependencies": {},
  "devDependencies": {
    "@types/node": "^22.0.0"
  }
}
`;
    const updated = `{
  "name": "companion",
  "version": "0.24.4",
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.30.0",
    "@qwen-code/sdk": "*"
  },
  "devDependencies": {
    "@types/node": "^22.0.0"
  }
}
`;

    expect(keepManifestLayout(original, updated)).toBe(
      original.replace('"0.24.3"', '"0.24.4"'),
    );
  });

  // 【補足】engines.version のような入れ子の "version" キーは書き換えず、インデント 2 のトップレベルだけを置換することを確認する。
  it('leaves nested version fields alone', () => {
    const original = `{
  "name": "pkg",
  "engines": {
    "version": "unrelated"
  },
  "version": "1.0.0"
}
`;
    const updated = `{
  "name": "pkg",
  "engines": {
    "version": "unrelated"
  },
  "version": "1.1.0-preview.0"
}
`;

    expect(keepManifestLayout(original, updated)).toBe(updated);
  });

  // 【補足】元のテキストにトップレベル version が見つからない場合は、置換できないので pnpm の出力をそのまま使う（安全側のフォールバック）。
  it('falls back to pnpm output when the original has no top-level version', () => {
    const original = '{\n  "name": "pkg"\n}\n';
    const updated = '{\n  "name": "pkg",\n  "version": "1.0.0"\n}\n';

    expect(keepManifestLayout(original, updated)).toBe(updated);
  });
});
