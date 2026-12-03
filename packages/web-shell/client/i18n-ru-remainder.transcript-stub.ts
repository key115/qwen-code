/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stands in for `./i18n-ru-remainder` in the transcript build
 * (`--mode transcript`). Activity, channel-events, managed-extension, and
 * GitHub bound-action Russian copy stay in the interactive shell only.
 *
 * 日本語
 * transcript ビルド（`--mode transcript`）で `./i18n-ru-remainder` の代わりに使われる差し替えモジュール。
 * アクティビティ、チャネルイベント、マネージド拡張、GitHub バウンドアクションのロシア語文言は
 * 対話型シェル（interactive shell）でのみ使い、エクスポート HTML には含めない。
 *
 * 【補足】このファイルの役割: vite.lib.config.ts の差し替え表（モジュール → スタブ）に登録されており、
 * transcript ビルド時だけ i18n-ru-remainder.ts の代わりに読み込まれる。i18n-ru.ts は同じ名前
 * RU_REMAINDER を import するので、中身を空オブジェクトにしても型・import は壊れず、
 * 該当文言は辞書から消える（未定義キーは i18n.tsx の t() が messages[key] ?? EN[key] ?? key で英語にフォールバックする）。
 */
export const RU_REMAINDER = {};
