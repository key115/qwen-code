/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-speak-to-user.ts の SpeakToUserTool の単体テスト。
// Live 音声会話中、バックエンドのエージェントの通常テキストは読み上げられない（無音の文脈）ため、
// ユーザーに「声で」伝えたい重要な進捗や最終結果は speak_to_user ツールで音声モデルに渡す。
// Session.ts が Live セッションでこのツールを登録し、Session 側で「信頼済みの Live ツール」として
// 権限確認を省略する経路に乗せている。
import { describe, expect, it, vi } from 'vitest';
import {
  SPEAK_TO_USER_TOOL_NAME,
  SpeakToUserTool,
} from './live-speak-to-user.js';

describe('SpeakToUserTool', () => {
  it('uses the trusted Live permission path and forwards exact speech', async () => {
    // 【補足】ツール名・説明文、既定権限が 'allow' であること、メッセージが一字一句そのまま
    // （ここでは中国語の文）speak 関数に渡されることを確認する。
    const speak = vi.fn(async () => undefined);
    const tool = new SpeakToUserTool(speak);
    const invocation = tool.build({ message: '原样说出这句话。' });

    expect(tool.name).toBe(SPEAK_TO_USER_TOOL_NAME);
    expect(tool.description).toContain(
      'Automatic backend Qwen Code text is silent context',
    );
    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({ returnDisplay: 'Spoke to user' });
    expect(speak).toHaveBeenCalledWith('原样说出这句话。');
  });

  it('tells the agent to continue in text after voice disconnects', async () => {
    // 【補足】speak が false（音声接続が切れていて読み上げられなかった）を返した場合、
    // LLM には「最終テキスト応答にこの内容を含めて続行せよ」と伝え、表示用には未読み上げの旨を出す。
    const tool = new SpeakToUserTool(vi.fn(async () => false));
    const result = await tool
      .build({ message: '任务完成了。' })
      .execute(new AbortController().signal);
    expect(result).toMatchObject({
      llmContent: expect.stringContaining(
        'include this update in the final text',
      ),
      returnDisplay: 'Voice disconnected; update not spoken: 任务完成了。',
    });
  });
});
