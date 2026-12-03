/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { BRAND_NAME, BRAND_CLI_NAME } from '@qwen-code/core';
import {
  applyBrandPlaceholders,
  getLocalizedInformativeTip,
} from './informativeTips.js';

// 【補足】このファイルの役割: informativeTips.ts（起動時などに表示する「ヒント」文言のカタログ）で、
// ブランド名用プレースホルダー {brand}（製品名 BRAND_NAME）と {cli}（コマンド名 BRAND_CLI_NAME）が
// それぞれ正しい定数で置き換えられることを検証する。製品名を差し替えたビルドでも文言が崩れないための確認。

// 【補足】文言に {cli} を含むヒントの ID（ウィンドウタイトルにステータスを表示する設定の案内）。
const WINDOW_TITLE_TIP_ID = 'settings.show-brand-cli-name-status-in-the';

describe('informativeTips brand placeholders', () => {
  it('resolves {brand} and {cli} from their own sources', () => {
    expect(applyBrandPlaceholders('{brand} / {cli}')).toBe(
      `${BRAND_NAME} / ${BRAND_CLI_NAME}`,
    );

    expect(getLocalizedInformativeTip('en', WINDOW_TITLE_TIP_ID)).toBe(
      `Show ${BRAND_CLI_NAME} status in the terminal window title (/settings)…`,
    );
    expect(getLocalizedInformativeTip('zh-CN', WINDOW_TITLE_TIP_ID)).toBe(
      `在 /settings 中于终端窗口标题显示 ${BRAND_CLI_NAME} 状态…`,
    );
  });
});
