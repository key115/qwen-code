/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderMainMandatoryPrefix } from '../mandatory-prefix.js';
import type { PromptSectionDescriptor } from '../types.js';

// 【補足】このファイルの役割: system prompt の先頭（stable ブロック、order=0）に必ず置かれる
// 「必須の前置き」節を定義する。本文は ../mandatory-prefix.ts の renderMainMandatoryPrefix() が生成。
// mandatory: true なので remoteGate（リモート設定による節の ON/OFF）で無効化できない
// （../system-prompt-assembler.ts の validatePromptSectionDescriptors がそれを強制する）。
// ./index.ts で他の節と一緒に一覧へ登録される。
export const MANDATORY_SECTIONS: readonly PromptSectionDescriptor[] = [
  {
    id: 'mandatory.core',
    version: 1,
    systemBlock: 'stable',
    order: 0,
    mandatory: true,
    render: () => renderMainMandatoryPrefix(),
  },
];
