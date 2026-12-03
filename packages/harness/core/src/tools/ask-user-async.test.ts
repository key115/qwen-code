/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AskUserQuestionAsync ツール（ask-user-async.ts）の単体テスト。
// AskUserQuestion（ask-user.ts）はユーザーの回答が返るまで待つ同期的な質問ツールだが、
// Async 版は質問を「公開（publish）」するだけで即座に戻り、ユーザーの返答は後で新しいユーザーメッセージとして届く。
// LLM が「回答を受け取った」と誤解して回答を捏造しないこと、スキーマは同期版と共通であること、
// メインセッション以外（サブエージェント・フォーク）では使えないこと、Plan モードでの説明文の扱いを検証する。
import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { runWithAgentContext } from '../utils/agentContext.js';
import { AskUserAsyncTool } from './ask-user-async.js';
import { AskUserTool } from './ask-user.js';
import type { Question } from './ask-user-types.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';

// 【補足】テスト用の質問（複数選択可、選択肢 A/B）。
const question: Question = {
  question: 'Which approach?',
  header: 'Approach',
  options: [
    { label: 'A', description: 'First', preview: 'diff A' },
    { label: 'B', description: 'Second' },
  ],
  multiSelect: true,
};
// 【補足】Config の最小フェイク。plan=true なら Plan モード中として振る舞う。非同期ユーザー対話は常に有効。
const config = (plan = false) => ({
  isPlanMode: () => plan,
  isAsyncUserInteractionEnabled: () => true,
}) as Config;

describe('AskUserQuestionAsync', () => {
  // 【補足】実行結果が「公開済み（published）」で、answers を含まず、LLM へは「まだ回答は届いていない」と伝えること、
  // 確認ダイアログが不要（読み取り専用・並列実行可）であることを確認する。
  it('publishes without confirmation or fabricated answers', async () => {
    const tool = new AskUserAsyncTool(config());
    const invocation = tool.build({ questions: [question] });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.data).toEqual({ status: 'published', questions: [question] });
    expect(result.toolUseResult).toEqual(result.data);
    expect(result.llmContent).toBe('Questions published. No user answer has been received. Replies will arrive as new user messages.');
    expect(result.returnDisplay).toBe('Questions published.');
    expect(result.data).not.toHaveProperty('answers');
    expect(tool.isReadOnly).toBe(true);
    expect(tool.isConcurrencySafe()).toBe(true);
  });

  // 【補足】同期版と同じ questions スキーマを使うこと、空の質問・重複した質問・answers の指定はすべて拒否されることを確認する。
  it('keeps the question schema and rejects duplicates', () => {
    const asyncSchema = CORE_TOOL_SET.AskUserQuestionAsync.parametersJsonSchema as { properties: { questions: unknown } };
    const syncSchema = CORE_TOOL_SET.AskUserQuestion.parametersJsonSchema as { properties: { questions: unknown } };
    expect(asyncSchema.properties.questions).toEqual(syncSchema.properties.questions);
    const tool = new AskUserAsyncTool(config());
    expect(() => tool.build({ questions: [] })).toThrow();
    expect(() => tool.build({ questions: [question, question] })).toThrow();
    expect(() => tool.build({ questions: [question], answers: {} } as never)).toThrow();
  });

  // 【補足】フォーク／サブエージェントのコンテキスト内（runWithAgentContext）で実行すると、メインセッション専用である旨のエラーになることを確認する。
  // サブエージェントはユーザーと直接対話できないため。
  it('rejects execution inside subagent and fork contexts', async () => {
    const invocation = new AskUserAsyncTool(config()).build({ questions: [question] });
    const result = await runWithAgentContext({ agentId: 'fork', agentType: 'fork' }, () =>
      invocation.execute(new AbortController().signal));
    expect(result.error?.message).toContain('only available in the main session');
    expect(result.data).toBeUndefined();
  });

  // 【補足】質問数・選択肢数の上限（ここでは 5 件で超過）を超えると拒否されることを確認する。
  it('rejects excess question and option counts', () => {
    const tool = new AskUserAsyncTool(config());
    expect(() => tool.build({ questions: Array.from({ length: 5 }, (_, index) => ({ ...question, question: `Question ${index}` })) })).toThrow();
    expect(() => tool.build({ questions: [{ ...question, options: Array.from({ length: 5 }, (_, index) => ({ label: `Option ${index}`, description: 'Choice' })) }] })).toThrow();
  });

  // 【補足】Plan モードかどうかでツールのスキーマ（説明文）が変わらず安定していること、共有の CORE_TOOL_SET を書き換えていないこと、
  // そして説明文に「Plan モードでは同期版の AskUserQuestion を優先せよ」「空の結果はユーザーの選択や承認ではない」などの
  // 案内が含まれることを確認する。スキーマが変わるとプロンプトキャッシュが効かなくなる【推測】ため、安定性が重要。
  it('keeps conditional Plan guidance stable without mutating shared schemas', () => {
    const before = CORE_TOOL_SET.AskUserQuestionAsync.description;
    expect(new AskUserAsyncTool(config()).getSchema()).toEqual(new AskUserAsyncTool(config(true)).getSchema());
    expect(new AskUserTool(config()).getSchema()).toEqual(new AskUserTool(config(true)).getSchema());
    expect(new AskUserAsyncTool(config(true)).getSchema().description).toContain('strongly prefer AskUserQuestion');
    expect(new AskUserTool(config()).getSchema().description).toContain('only available in Plan mode');
    expect(new AskUserTool(config()).getSchema().description).not.toContain('Outside Plan mode, use this tool');
    expect(new AskUserTool(config(true)).getSchema().description).toContain('An empty result is not a user choice or approval');
    expect(CORE_TOOL_SET.AskUserQuestionAsync.description).toBe(before);
  });
});
