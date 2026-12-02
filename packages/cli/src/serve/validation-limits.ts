/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve の HTTP API が受け取る文字列入力の最大長を定義する。
// 巨大な入力でメモリやログを圧迫されないための上限値。
// - MAX_TRUST_REASON_LENGTH: ワークスペース信頼（trust）操作の `reason` の上限。
//   routes/workspace-trust.ts と acp-http/dispatch.ts で検証される。
// - MAX_VOICE_LANGUAGE_LENGTH / MAX_VOICE_MODEL_LENGTH: 音声入力設定の `language` /
//   `voiceModel` の上限。routes/workspace-voice.ts で検証される。

export const MAX_TRUST_REASON_LENGTH = 1024;
export const MAX_VOICE_LANGUAGE_LENGTH = 1024;
export const MAX_VOICE_MODEL_LENGTH = 256;
