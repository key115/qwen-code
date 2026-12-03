/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetEnvBootstrapForTesting } from '../utils/paths.js';
import { QwenSessionReader } from './qwenSessionReader.js';

// 【補足】このファイルの役割: QwenSessionReader（qwenSessionReader.ts）のユニットテスト。
// QwenSessionReader は CLI が `<runtimeDir>/tmp/<projectHash>/chats/<sessionId>.jsonl` に保存した
// 会話履歴（1 行 1 レコードの JSON Lines）を VS Code 拡張側から読み出し、
// セッション一覧（サマリー）や過去会話の復元（hydrate）に使う形へ変換するクラス。
// ここでは「ユーザー入力の表示用テキスト（systemPayload.displayText）を優先し、
// フック（UserPromptSubmit hook）が注入したコンテキストを UI に漏らさない」ことを検証する。
// 実ファイルシステム上の一時ディレクトリを使うため、モックは使っていない。

// 【補足】テスト前の環境変数 QWEN_RUNTIME_DIR を退避しておき、afterEach で元に戻す。
// 戻さないと、同じプロセスで実行される他のテストが一時ディレクトリを参照してしまう。
const originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
let runtimeDir: string;

// 【補足】各テストごとに空の一時ディレクトリを作り、QWEN_RUNTIME_DIR をそこへ向ける。
// resetEnvBootstrapForTesting()（utils/paths.ts）は、パス解決ロジックが環境変数を
// 一度読んでキャッシュしているのをリセットするためのテスト専用関数。これを呼ばないと
// 変更した QWEN_RUNTIME_DIR が反映されず、本物のホームディレクトリを読みに行ってしまう。
beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'qwen-session-reader-'));
  process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
  resetEnvBootstrapForTesting();
});

afterEach(() => {
  if (originalRuntimeDir !== undefined) {
    process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
  } else {
    delete process.env['QWEN_RUNTIME_DIR'];
  }
  resetEnvBootstrapForTesting();
  rmSync(runtimeDir, { recursive: true, force: true });
});

describe('QwenSessionReader', () => {
  // 【補足】ユーザーメッセージのレコードには次の 2 種類のテキストが入っている:
  //   - message.parts: モデルに実際に送った内容（@file 展開後のプロンプト + フック注入コンテキスト）
  //   - systemPayload.displayText: ユーザーが入力した生の文字列（UI 表示用）
  // セッション一覧の「最初のユーザー発言」と、復元したメッセージの両方で
  // displayText が使われ、フック専用のコンテキスト（hook-only context）が
  // 表示に混ざらないことを確認する。混ざると、ユーザーが打っていない文章が
  // チャット履歴に表示されてしまう。
  it('projects UserPromptSubmit provenance in summaries and hydrated messages', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const chatsDir = join(runtimeDir, 'tmp', 'project-hash', 'chats');
    mkdirSync(chatsDir, { recursive: true });
    const taggedContext =
      '<qwen:user-prompt-submit-context>\nhook-only context\n</qwen:user-prompt-submit-context>';
    writeFileSync(
      join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        sessionId,
        uuid: 'user-1',
        timestamp: '2026-03-22T16:48:35.000Z',
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: 'expanded model prompt' }, { text: taggedContext }],
        },
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      })}\n`,
    );

    // 【補足】getAllSessions(undefined, true) の第 2 引数 true（allProjects）は、作業ディレクトリによる
    // 絞り込みをせず tmp 配下の全プロジェクトのセッションを返す指定。getSession() は 1 セッションを
    // メッセージ配列まで復元（hydrate）して返す。
    const reader = new QwenSessionReader();
    const summaries = await reader.getAllSessions(undefined, true);
    const hydrated = await reader.getSession(sessionId);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.firstUserText).toBe('raw @file prompt');
    expect(hydrated?.messages).toMatchObject([
      { type: 'user', content: 'raw @file prompt' },
    ]);
    expect(hydrated?.messages[0]?.content).not.toContain('hook-only context');
  });
});
