/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// Store all instances of Ink (instance.js) to ensure that consecutive render() calls
// use the same instance of Ink and don't create a new one
//
// This map has to be stored in a separate file, because render.js creates instances,
// but instance.js should delete itself from the map on unmount
// 連続した render() が新たに Ink を作らず同じインスタンスを使うよう、すべてのインスタンスを記憶する。
// 作成は render.js、アンマウント時の自分自身の削除は instance.js が担うため、対応表は別のファイルに置く。

import type Ink from './ink.js';

const instances = new Map<NodeJS.WriteStream, Ink>();
export default instances;
