/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';

// 【補足】このファイルの役割: エージェント（メイン/サブエージェント）の実行インスタンスを識別する
// 不透明な ID を生成する。agents/subagent-tool.ts・agents/run-subagent.ts・
// agents/local-agent-runner.ts などから呼ばれ、トランスクリプトや実行時イベントの紐付けに使われる。

/** Generate an opaque instance ID for agent transcripts and runtime events. （エージェントのトランスクリプトと実行時イベント用に、中身に意味を持たない不透明なインスタンス ID を生成する） */
// 【補足】8 バイトの乱数を 16 進文字列（16 文字）にし、先頭に "a" を付ける（例: "a3f9c0..."）。
// 先頭を英字にすることで、数字始まりを嫌う識別子の用途でもそのまま使える【推測】。
export function createAgentId(): string {
  return `a${randomBytes(8).toString('hex')}`;
}
