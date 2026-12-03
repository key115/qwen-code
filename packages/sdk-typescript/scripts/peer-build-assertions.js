/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What the `@qwen-code/sdk/peer` build must never ship.
 *
 * The subpath is a standalone implementation of the cross-session protocol:
 * a bundle carrying one of the SDK's runtime dependencies, or Qwen Code's
 * own sources, would no longer be one, and a declaration that imports an
 * internal package would not resolve for anyone who installs the SDK. Kept
 * in its own module so the build and a test share one definition.
 *
 * 日本語
 * `@qwen-code/sdk/peer` のビルド成果物に決して含めてはならないものを定義する。
 *
 * このサブパスはセッション間プロトコルの独立した実装である。SDK の実行時依存や Qwen Code 自身の
 * ソースを含んだバンドルはもはや「独立」とは言えないし、内部パッケージを import する型定義は、
 * SDK をインストールした利用者の環境では解決できない。ビルドとテストで 1 つの定義を共有するため、
 * 独立したモジュールにしている。
 *
 * 【補足】このファイルの役割:
 * scripts/build.js が peer バンドル生成直後に assertPeerBundle / assertPeerDeclarations を呼び、
 * test/unit/peer-build-assertions.test.ts でも同じ関数を検証している。違反があれば例外でビルドを失敗させる。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Measured with `npm run build && wc -c dist/peer/*`: about 24 KiB (esm)
// and 25 KiB (cjs) at introduction. The headroom is for growth, not for a
// dependency slipping in; the token check below catches that separately.
// `npm run build && wc -c dist/peer/*` で計測した値: 導入時点で約 24 KiB（esm）と 25 KiB（cjs）。
// 余裕分は成長のためのもので、依存が紛れ込むことを許すためではない。依存の混入は下のトークン検査で別に検出する。
export const MAX_PEER_BUNDLE_BYTES = 40 * 1024;

// 【補足】バンドル本体に現れてはならない文字列。MCP SDK、zod（スキーマ検証ライブラリ）、qwen-code-core、acp-bridge は
// いずれも SDK の他の部分が使う依存であり、peer に入り込むと「依存ゼロ」の前提が崩れる。
const FORBIDDEN_BUNDLE_TOKENS = [
  '@modelcontextprotocol',
  'zod',
  'qwen-code-core',
  'acp-bridge',
];

// Not a bare `@qwen-code/` prefix: the module's own doc comment names
// `@qwen-code/sdk/peer`, and the compiler keeps comments.
// 単なる `@qwen-code/` 接頭辞にはしない。モジュール自身のドキュメントコメントに `@qwen-code/sdk/peer` と
// 書かれており、コンパイラは型定義にコメントを残すため（誤検出になる）。
const FORBIDDEN_DECLARATION_TOKENS = [
  '@qwen-code/qwen-code-core',
  '@qwen-code/acp-bridge',
];

// 【補足】peer のバンドル 1 ファイルについて、サイズ上限と禁止トークンの有無を検査する。
// maxBytes はテストから小さい値を渡して失敗経路を確認できるよう引数にしている【推測】。
export function assertPeerBundle(filePath, maxBytes = MAX_PEER_BUNDLE_BYTES) {
  const size = statSync(filePath).size;
  if (size > maxBytes) {
    throw new Error(
      `Peer bundle ${filePath} is ${size} bytes; expected <= ${maxBytes}`,
    );
  }
  const contents = readFileSync(filePath, 'utf8');
  const found = FORBIDDEN_BUNDLE_TOKENS.find((token) =>
    contents.includes(token),
  );
  if (found) {
    throw new Error(`Peer bundle ${filePath} contains a dependency: ${found}`);
  }
}

/**
 * Every declaration the compiler emitted for the subpath, not just the
 * entry: the entry only re-exports, and a type import from an internal
 * package would land in whichever module used it.
 *
 * 日本語
 * エントリー（index.d.ts）だけでなく、このサブパス用にコンパイラが出力したすべての型定義を検査する。
 * エントリーは再 export するだけなので、内部パッケージからの型 import は、それを使ったモジュール側の
 * .d.ts に現れるからである。
 */
export function assertPeerDeclarations(dir) {
  const declarations = readdirSync(dir).filter((name) =>
    name.endsWith('.d.ts'),
  );
  if (!declarations.includes('index.d.ts')) {
    throw new Error(`Peer declarations in ${dir} have no index.d.ts`);
  }
  for (const name of declarations) {
    const contents = readFileSync(join(dir, name), 'utf8');
    const found = FORBIDDEN_DECLARATION_TOKENS.find((token) =>
      contents.includes(token),
    );
    if (found) {
      throw new Error(
        `Peer declaration ${name} references an internal package: ${found}`,
      );
    }
  }
}
