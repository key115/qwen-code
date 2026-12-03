/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リモートプロンプト用サイドチャネル（sidechannel）の公開 API を
// ../utils/remote-prompt-sidechannel.ts から再エクスポートするだけのファイル。
// daemon/ 配下からの import 経路を揃えるために置かれている【推測】。
export {
  publishSidechannelRemotePrompt,
  subscribeSidechannelRemotePrompt,
  type RemotePromptSidechannelEvent,
} from '../utils/remote-prompt-sidechannel.js';
