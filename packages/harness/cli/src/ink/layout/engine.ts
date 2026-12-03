/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: レイアウトノード生成の入口。実装（現在は Yoga）を node.ts の
// LayoutNode インターフェースの裏に隠し、呼び出し側（dom.ts の createNode()）が Yoga に直接依存しないようにする。
// 将来レイアウトエンジンを差し替える場合はここだけを変えればよい、という設計意図と思われる【推測】。

import type { LayoutNode } from './node.js';
import { createYogaLayoutNode } from './yoga.js';

// 【補足】新しいレイアウトノードを 1 つ作って返す。dom.ts の createNode() から、
// レイアウト対象のノード（ink-box / ink-text など）を作るときに呼ばれる。
export function createLayoutNode(): LayoutNode {
  return createYogaLayoutNode();
}
