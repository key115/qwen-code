/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook Controller
 *
 * Handles hook-related control requests:
 * - hook_callback: Process hook callbacks (placeholder for future)
 *
 * 日本語
 * Hook Controller（フックコントローラー）
 *
 * フック関連の制御リクエストを処理する:
 * - hook_callback: フックのコールバックを処理する（将来のための仮実装）
 */

// 【補足】このファイルの役割: SDK 側で登録されたフックのコールバックを処理する予定のコントローラー。
// 現状のコードでは ControlDispatcher で生成されておらず、getControllerForRequest() にも
// hook_callback の case が無いため、実際には呼ばれない雛形（placeholder）である。
// systemController.ts の制御能力（capabilities）でも can_handle_hook_callback: false と宣言されている。

import { BaseController } from './baseController.js';
import type {
  ControlRequestPayload,
  CLIHookCallbackRequest,
} from '../../types.js';

export class HookController extends BaseController {
  /**
   * Handle hook control requests
   * （フック関連の制御リクエストを処理する。subtype で分岐し、未対応なら例外を投げる）
   */
  protected async handleRequestPayload(
    payload: ControlRequestPayload,
    _signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    switch (payload.subtype) {
      case 'hook_callback':
        return this.handleHookCallback(payload as CLIHookCallbackRequest);

      default:
        throw new Error(`Unsupported request subtype in HookController`);
    }
  }

  /**
   * Handle hook_callback request
   *
   * Processes hook callbacks (placeholder implementation)
   *
   * 日本語
   * hook_callback リクエストを処理する。
   * フックのコールバックを処理する（仮実装）。
   */
  private async handleHookCallback(
    payload: CLIHookCallbackRequest,
  ): Promise<Record<string, unknown>> {
    this.debugLogger.debug(
      `[HookController] Hook callback: ${payload.callback_id}`,
    );

    // Hook callback processing not yet implemented
    // フックコールバックの処理は未実装（受け取った ID をそのまま返すだけ）
    return {
      result: 'Hook callback processing not yet implemented',
      callback_id: payload.callback_id,
      tool_use_id: payload.tool_use_id,
    };
  }
}
