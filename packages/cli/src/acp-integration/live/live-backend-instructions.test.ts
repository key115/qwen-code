/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-backend-instructions.ts の LIVE_BACKEND_START_INSTRUCTIONS
// （Live 音声会話の開始時にシステムプロンプトへ追記する指示文）の内容を固定するテスト。
// Session.ts が Live 開始時に config.setLiveAppendSystemPrompt() でこの文字列を設定する。
// プロンプト文言の重要な一文が編集で失われると、エージェントの振る舞いが黙って変わるため、
// 要となるフレーズが含まれていることを部分一致で確認している。
import { describe, expect, it } from 'vitest';
import { LIVE_BACKEND_START_INSTRUCTIONS } from './live-backend-instructions.js';

describe('Live backend instructions', () => {
  it('keeps explicit task creation out of the current Live session', () => {
    // 【補足】「別タスクを作って」という明示的な依頼は、現在の Live セッション内で処理せず
    // create_thread ツールを 1 回呼ぶ、という指示が残っていること。
    expect(LIVE_BACKEND_START_INSTRUCTIONS).toContain(
      'call create_thread once for the requested work',
    );
    expect(LIVE_BACKEND_START_INSTRUCTIONS).toContain(
      'never satisfy a request to create, open, or start a separate task',
    );
  });

  it('treats a task observation timeout as a normal snapshot', () => {
    // 【補足】wait_threads のタイムアウトは「観測時間切れ」であり、タスク失敗ではないと伝える一文。
    expect(LIVE_BACKEND_START_INSTRUCTIONS).toContain(
      'does not mean that the task failed',
    );
  });
});
