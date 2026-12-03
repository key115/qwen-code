/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply, userText } from './helpers/fake-model.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 新しい CLI で作ったセッションを -c/--continue（直前のセッションを継続）や
// -r/--resume <id>（指定 ID のセッションを再開）で引き継げるかを確認する E2E テスト。
// 同じサンドボックス（同じ一時 HOME・プロジェクト）で runQwen() を 2 回呼び、2 回目のモデルへの
// リクエストに 1 回目の会話（プロンプトと応答）が含まれていることで履歴の引き継ぎを確認する。
describe('sessions created by this version', () => {
  it.each([['-c'], ['--continue']])(
    '[H-SES-continue][H-ARG-continue] %s continues the last session',
    async (flag) => {
      const sandbox = await newSandbox();
      const first = await runQwen({
        sandbox,
        args: ['-p', 'FIRST-PROMPT'],
        model: [reply('FIRST-REPLY')],
      });
      expect(first.exitCode).toBe(0);

      const second = await runQwen({
        sandbox,
        args: [flag, '-p', 'SECOND-PROMPT'],
        model: [reply('ok')],
      });
      expect(second.exitCode).toBe(0);
      const request = second.model.requests[0]!;
      expect(userText(request)).toContain('FIRST-PROMPT');
      expect(JSON.stringify(request.messages)).toContain('FIRST-REPLY');
    },
  );

  // 【補足】1 回目を json 出力で実行し、出力中の "session_id" を正規表現で取り出して 2 回目の --resume に渡す。
  it.each([['-r'], ['--resume']])(
    '[H-SES-resume][H-ARG-resume] %s <id> resumes that session',
    async (flag) => {
      const sandbox = await newSandbox();
      const first = await runQwen({
        sandbox,
        args: ['-p', 'FIRST-PROMPT', '--output-format', 'json'],
        model: [reply('FIRST-REPLY')],
      });
      expect(first.exitCode).toBe(0);
      const sessionId = /"session_id":"([^"]+)"/.exec(first.stdout)?.[1];
      expect(sessionId).toBeDefined();

      const second = await runQwen({
        sandbox,
        args: [flag, sessionId!, '-p', 'SECOND-PROMPT'],
        model: [reply('ok')],
      });
      expect(second.exitCode).toBe(0);
      expect(userText(second.model.requests[0]!)).toContain('FIRST-PROMPT');
    },
  );
});
