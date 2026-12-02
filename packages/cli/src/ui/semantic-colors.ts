/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from './themes/theme-manager.js';
import type { SemanticColors } from './themes/semantic-tokens.js';

// 【補足】このファイルの役割: UI 全体で使う「意味ベースの色」（text / background / border / ui / status）
// への単一の入口 `theme` を提供する。各コンポーネントは
// `import { theme } from '../semantic-colors.js'` のように参照し（ui 配下の 170 箇所以上）、
// 具体的な色コードを直接書かずに済む。実体は ./themes/theme-manager.ts の themeManager が持つ
// 現在アクティブなテーマ。
// 【補足】各プロパティを getter（`get text() {...}`）で定義しているのが要点。
// 値をオブジェクト生成時にコピーするのではなく、参照のたびに themeManager から最新値を取り出すので、
// `/theme` コマンド等でテーマが切り替わっても、`theme` を import 済みのモジュールが古い色を
// 掴み続けることがない（Java でいえばフィールドではなく毎回 getter を呼ぶのと同じ）。
export const theme: SemanticColors = {
  get text() {
    return themeManager.getSemanticColors().text;
  },
  get background() {
    return themeManager.getSemanticColors().background;
  },
  get border() {
    return themeManager.getSemanticColors().border;
  },
  get ui() {
    return themeManager.getSemanticColors().ui;
  },
  get status() {
    return themeManager.getSemanticColors().status;
  },
};
