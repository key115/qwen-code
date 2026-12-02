/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen OAuth 等で使う既定モデル名を 1 つの定数として定義する。
// 循環 import を避けるため独立ファイルにしている【推測】。
// 主な利用箇所: packages/core/src/config/models.ts、packages/core/src/models/constants.ts、
// packages/core/src/agents/runtime/agent-core.ts。
export const DEFAULT_QWEN_MODEL = 'coder-model';
