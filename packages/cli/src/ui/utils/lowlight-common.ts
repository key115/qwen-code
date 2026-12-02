/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Named re-exports let the bundler drop lowlight's `all` grammar set, which a
// dynamic import of the package root would evaluate on every launch.
//
// 日本語
// 名前付きの再エクスポートにすることで、バンドラーが lowlight の `all`（全言語の文法セット）を
// 除去できる。パッケージのルートを動的 import すると、起動のたびにそれが評価されてしまう。
// 【補足】lowlight はシンタックスハイライトのエンジン（highlight.js の文法を使い hast 形式の木を返す）。
// `common` はよく使われる言語だけの文法セット。このファイルは lowlightLoader.ts から動的 import される。
export { common, createLowlight } from 'lowlight';
