/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Settings } from '../packages/cli/src/config/settings.js';

// 【補足】このファイルの役割: E2E/統合テストで qwen CLI を起動するときに settings の memory 欄へ入れる
// 既定値を一元定義する。利用箇所: integration-tests/test-helper.ts、
// integration-tests/sdk-typescript/test-helper.ts、integration-tests/installed/*.test.ts、
// integration-tests/interactive/*.test.ts など。
// `import type` は型だけを読み込む ESM 構文で、実行時の JS には残らない（CLI 本体のモジュールを評価しない）。

// Since #12913 the managed-memory extractor fires a forked-agent model
// request on every tool-completing turn and the headless CLI awaits it before
// exit — dead latency and extra endpoint load for runs that never assert
// memory behavior. Suites that need it opt back in per key via
// options.settings. The `satisfies` tie to the settings schema turns a key
// rename into a typecheck:integration failure instead of silently
// re-enabling the extractor. Both harnesses share this single definition so
// their defaults cannot drift apart.
// #12913 以降、管理メモリー（managed memory）の抽出器は、ツール実行を伴うターンごとにフォーク
// したエージェントでモデルへのリクエストを送り、ヘッドレス CLI は終了前にその完了を待つ。メモリーの
// 挙動を検証しない実行にとっては無駄な待ち時間であり、エンドポイントへの余計な負荷でもある。
// それが必要なスイートは options.settings でキーごとに有効化し直す。`satisfies` で settings の
// スキーマに結び付けておくと、キー名が変わったときに抽出器が黙って再有効化されるのではなく、
// typecheck:integration の失敗になる。両方のハーネスがこの 1 つの定義を共有するので、既定値が
// ずれていくことはない。
// 【補足】`satisfies` は「値が型に適合するか検査するが、推論される型は値そのもの（リテラル型）のまま」
// にする TypeScript の演算子。`: Settings['memory']` と型注釈する場合と違い、型が広がらない。
// Java には直接対応する構文が無い。
export const E2E_MEMORY_SETTINGS_DEFAULTS = {
  enableManagedAutoMemory: false,
  enableManagedAutoDream: false,
} satisfies Settings['memory'];
