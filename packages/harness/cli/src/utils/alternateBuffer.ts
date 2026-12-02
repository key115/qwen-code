/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { shouldEnterAlternateScreen, type Config } from '@qwen-code/core';

// The UI layout must follow the same decision that makes Ink enter the
// alternate screen (interactiveCli). In the alternate screen Ink clips every
// frame to the terminal rows and there is no native scrollback, so rendering
// the main-screen layout there pushes the composer below the last row once
// the conversation outgrows the viewport. The alternate-buffer layout keeps
// the composer pinned and scrolls the conversation in a ScrollableList.
// UI のレイアウトは Ink が代替画面を使うかどうかの
// 判定（interactiveCli）に合わせる。代替画面は描画のたびに端末の
// 行数で切り詰められ、端末のスクロールバックが使えない。
// ここで通常画面用のレイアウトを使うと、会話が表示領域を超えた時点で入力欄が
// 最終行よりも下に押し出される。代替バッファ用のレイアウトでは入力欄を固定し、
// 会話を ScrollableList でスクロールする。
export const isAlternateBufferEnabled = (config: Config): boolean =>
  shouldEnterAlternateScreen(
    config.getUseAlternateBuffer(),
    config.getScreenReader(),
  );
