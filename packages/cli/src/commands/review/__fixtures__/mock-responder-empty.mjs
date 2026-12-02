/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Exports neither `respond` nor a default — the module a caller gets wrong.
// respond も既定値もエクスポートしない、呼び出し元が誤って指定したモジュール。
export const nothing = 1;
