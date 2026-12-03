/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Agent engine 的共享类型。
 *
 * 会话链的 slash command 契约与工具 schema registry 工厂。
 *
 * 日本語
 * エージェントエンジン（agent engine）で共有される型定義。
 * 会話チェーンで使うスラッシュコマンド（slash command）の契約と、
 * ツールスキーマのレジストリ（tool schema registry）を生成するファクトリーを定義する。
 */

// 【補足】このファイルの役割:
// エンジン層（core）と製品層（harness/cli）の間で受け渡す「型だけ」を置く。
// - QueryEngineSlashCommandHandler の実装は harness/cli の
//   thread-manager/thread-session/turn/sessionSlashCommands.ts の createSessionSlashHandler()。
// - ToolRegistryFactory は harness/cli の threadSession.ts で生成され、
//   query/sessionQueryRunner.ts に渡される。
// 実行コードは無く、`import type` だけなのでビルド後の JS には何も残らない
// （Java のインターフェース定義だけを集めたファイルに近い）。

import type { ToolRegistry } from '../tools/tool-registry.js';
import type { ProcessInputResult } from '../input/types.js';
import type { AttachmentMessage } from '../attachments/types.js';
import type { ModelInputContentBlock } from '../provider/modelStreamRequest.js';

// 【補足】スラッシュコマンド実行時に渡される文脈。
// promptId: このプロンプト（1 回のユーザー入力）の ID、signal: ユーザーの中断（Esc 等）を伝える
// 中断シグナル（AbortSignal）、userMessageUuid: トランスクリプト上のユーザーメッセージの UUID。
export interface QueryEngineSlashCommandContext {
  promptId: string;
  signal: AbortSignal;
  userMessageUuid: string;
}

// 【補足】スラッシュコマンドを処理する関数の型（TypeScript では関数シグネチャそのものを型にできる。
// Java の関数型インターフェースに相当）。
// 戻り値が `false` なら「スラッシュコマンドとして扱わなかった」ことを意味し、呼び出し側は
// 通常のユーザー入力としてモデルに送る。ProcessInputResult が返れば処理結果に従う。
// precedingInputBlocks / imageContentBlocks は入力に添えられたテキスト・画像ブロック、
// attachmentMessages は @ファイル参照などから生成された添付メッセージ。
export type QueryEngineSlashCommandHandler = (
  input: string,
  precedingInputBlocks: readonly ModelInputContentBlock[],
  imageContentBlocks: readonly ModelInputContentBlock[],
  attachmentMessages: AttachmentMessage[],
  context: QueryEngineSlashCommandContext,
) => Promise<ProcessInputResult | false>;

/**
 * Factory that resolves the agent's tool bridge.
 *
 * The bridge is per agent and owns execution state; prompt-scoped facts
 * travel through each ToolExecuteContext instead.
 *
 * 日本語
 * エージェントのツールブリッジ（tool bridge）を解決するファクトリー。
 * ブリッジはエージェントごとに 1 つで、実行状態を持つ。
 * プロンプト単位の情報（どのプロンプトから呼ばれたか等）はブリッジに持たせず、
 * 毎回の ToolExecuteContext 経由で渡す。
 */
export interface ToolRegistryFactory {
  create(): ToolRegistry;
}
