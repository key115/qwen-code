/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPeerBundle,
  assertPeerDeclarations,
} from '../../scripts/peer-build-assertions.js';

// 【補足】このファイルの役割: scripts/peer-build-assertions.js のテスト。この 2 関数は scripts/build.js が
// `@qwen-code/sdk/peer` のビルド直後に呼び、peer サブパスが「外部依存ゼロの独立実装」であることを保証する。
// - assertPeerDeclarations(dir): 型定義（.d.ts）すべてに内部パッケージ（@qwen-code/qwen-code-core 等）の
//   import が無く、入口の index.d.ts が存在することを検査する。
// - assertPeerBundle(file, maxBytes?): バンドル JS がサイズ上限（既定 40 KiB）以内で、zod などの依存を含まないことを検査する。
// 実際のビルド成果物ではなく、一時ディレクトリに小さな偽ファイルを書いて合否の境界を確かめる。

describe('peer build assertions', () => {
  let dir: string;

  // 【補足】テストごとに OS の一時ディレクトリ配下に空ディレクトリを作り（mkdtemp）、終了後に丸ごと削除する。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qpb-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, contents: string): string {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, contents);
    return filePath;
  }

  // 【補足】ドキュメントコメント中に自分自身のサブパス名 `@qwen-code/sdk/peer` が書かれているだけなら
  // 違反扱いしない（誤検出しない）ことを確認する。
  it('passes declarations that only name the subpath itself', () => {
    write(
      'index.d.ts',
      "/** `@qwen-code/sdk/peer` */\nexport * from './endpoint.js';\n",
    );
    write('endpoint.d.ts', 'export declare class PeerEndpoint {}\n');
    expect(() => assertPeerDeclarations(dir)).not.toThrow();
  });

  // 【補足】入口の index.d.ts がきれいでも、再 export 先の registry.d.ts に内部パッケージの import が
  // あれば検出し、エラーメッセージにそのファイル名を含めること。
  it('reads every declaration, not only the entry that re-exports them', () => {
    write('index.d.ts', "export * from './registry.js';\n");
    write(
      'registry.d.ts',
      "import type { SessionRegistryRecord } from '@qwen-code/qwen-code-core';\n",
    );
    expect(() => assertPeerDeclarations(dir)).toThrow(/registry\.d\.ts/);
  });

  it('insists the entry declaration exists', () => {
    write('endpoint.d.ts', 'export {};\n');
    expect(() => assertPeerDeclarations(dir)).toThrow(/index\.d\.ts/);
  });

  // 【補足】小さなバンドルは通る／上限を 4 バイトに絞ると「bytes」を含むエラーになる／
  // `import "zod"` を含むバンドルは依存名 zod を含むエラーになる、の 3 点を確認する。
  it('refuses a bundle over budget or carrying a dependency', () => {
    const clean = write('clean.js', 'export const a = 1;\n');
    expect(() => assertPeerBundle(clean)).not.toThrow();
    expect(() => assertPeerBundle(clean, 4)).toThrow(/bytes/);
    const leaky = write('leaky.js', 'import "zod";\n');
    expect(() => assertPeerBundle(leaky)).toThrow(/zod/);
  });
});
