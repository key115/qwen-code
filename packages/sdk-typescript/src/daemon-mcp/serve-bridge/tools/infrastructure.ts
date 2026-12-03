/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon の死活確認（health）と能力情報（capabilities）を返す
// 基盤系ツールを定義する。どちらも引数なし（スキーマ {}）で、DaemonClient の結果を JSON で返すだけ。
// tools/index.ts の allTools() から呼ばれる。
import { tool } from '../../tool.js';
import { formatJsonResult } from '../../formatters.js';
import type { BridgeState } from '../types.js';
import { handler } from '../helpers.js';

// 【補足】tool() の戻り値はツールごとにスキーマ型が異なるため any[] で返す（下の eslint 特殊コメントで警告を抑止）。
/* eslint-disable @typescript-eslint/no-explicit-any */
export function infrastructureTools(state: BridgeState): any[] {
  return [
    tool(
      'health',
      'Check if the qwen serve daemon is alive.',
      {},
      handler(async () => formatJsonResult(await state.client.health())),
    ),
    tool(
      'capabilities',
      'Get qwen serve daemon capabilities including protocol versions, mode, features, model services, and workspace CWD.',
      {},
      handler(async () => formatJsonResult(await state.client.capabilities())),
    ),
  ];
}
