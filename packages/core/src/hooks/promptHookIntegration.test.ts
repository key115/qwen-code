/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HookRunner } from './hookRunner.js';
import { HookEventName, HookType, PermissionMode } from './types.js';
import type {
  HookDefinition,
  PromptHookConfig,
  PreToolUseInput,
} from './types.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: プロンプトフック（type: 'prompt'）を HookRunner（hookRunner.ts）経由で
// 実行する結合テスト。プロンプトフックは設定されたプロンプトの $ARGUMENTS にフック入力 JSON を埋め込んで
// LLM に送り、LLM が返す {"ok": boolean, "reason"?: string} で許可/ブロックを判定する仕組み
// （本体は promptHookRunner.ts の PromptHookRunner）。
// LLM 呼び出しは Config.getContentGenerator().generateContent をモックして置き換えており、実際の API 通信はしない。
// PromptHookRunner 単体のテストは promptHookRunner.test.ts にある。

/** An assistant reply from the LLM carrying `text` as its only part. （`text` を唯一のパートとして持つ LLM のアシスタント応答） */
// 【補足】Gemini 形式の GenerateContentResponse（candidates[].content.parts[].text）を模した最小オブジェクト。
const llmReply = (text: string) => ({
  candidates: [{ content: { parts: [{ text }], role: 'assistant' } }],
});

/**
 * Integration tests for Prompt Hook functionality
 * These tests verify the full hook execution pipeline with prompt hooks
 *
 * 日本語
 * プロンプトフック機能の結合テスト。
 * プロンプトフックを使ったフック実行パイプライン全体を検証する。
 */
describe('Prompt Hook Integration', () => {
  let hookRunner: HookRunner;
  let mockConfig: Config;
  let mockGenerateContent: ReturnType<typeof vi.fn>;

  // 【補足】Config はプロンプトフックが参照するメソッドだけを持つスタブ。
  // フックで model を指定した場合は getBaseLlmClient().resolveForModel() で別モデルのジェネレーターを
  // 解決するため、そちらも同じ mockGenerateContent を返すようにしている。
  // `new HookRunner(undefined, mockConfig)` の第 1 引数は HTTP フックの許可 URL（ここでは未使用）。
  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateContent = vi.fn();
    mockConfig = {
      getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'qwen-plus',
      }),
      getContentGenerator: vi.fn().mockReturnValue({
        generateContent: mockGenerateContent,
        generateContentStream: vi.fn(),
        embedContent: vi.fn(),
      }),
      getBaseLlmClient: vi.fn().mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          contentGenerator: {
            generateContent: mockGenerateContent,
          },
          contentGeneratorConfig: { model: 'qwen-max' },
          model: 'qwen-max',
        }),
      }),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getAllowedHttpHookUrls: vi.fn().mockReturnValue([]),
      getAllowPrivateNetworkHooks: vi.fn().mockReturnValue(false),
      getHooks: vi.fn().mockReturnValue({}),
    } as unknown as Config;

    hookRunner = new HookRunner(undefined, mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createPreToolUseInput = (
    toolName: string,
    toolInput: Record<string, unknown>,
  ): PreToolUseInput => ({
    session_id: 'test-session-123',
    transcript_path: '/test/transcript.json',
    cwd: '/test/project',
    hook_event_name: HookEventName.PreToolUse,
    timestamp: new Date().toISOString(),
    permission_mode: PermissionMode.Default,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'tool-use-123',
  });

  const createPromptHookConfig = (
    prompt: string,
    overrides: Partial<PromptHookConfig> = {},
  ): PromptHookConfig => ({
    type: HookType.Prompt,
    prompt,
    timeout: 30,
    ...overrides,
  });

  /** Runs `hookConfig` for a PreToolUse of `toolName` with `toolInput`. （`toolName` と `toolInput` の PreToolUse について `hookConfig` を実行する） */
  const runPreToolUse = (
    hookConfig: PromptHookConfig,
    toolName: string,
    toolInput: Record<string, unknown>,
    runner = hookRunner,
  ) =>
    runner.executeHook(
      hookConfig,
      HookEventName.PreToolUse,
      createPreToolUseInput(toolName, toolInput),
    );

  // 【補足】HookRunner.executeHook() がプロンプトフックを正しく PromptHookRunner に振り分け、
  // LLM の応答（ok / reason）を許可・ブロック・エラーへ変換することを検証する群。
  describe('HookRunner with Prompt Hook', () => {
    // 【補足】LLM が {"ok": true} を返すと decision: 'allow' の成功結果になることを検証。
    it('should execute prompt hook for PreToolUse event', async () => {
      mockGenerateContent.mockResolvedValue(llmReply('{"ok": true}'));

      const result = await runPreToolUse(
        createPromptHookConfig(
          'Evaluate this tool use: $ARGUMENTS. Allow if safe.',
        ),
        'Read',
        { file_path: '/test/file.txt' },
      );

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output?.decision).toBe('allow');
    });

    // 【補足】LLM が {"ok": false, "reason": ...} を返すとブロック（outcome: 'blocking'）となり、
    // reason がそのままフック出力に入ることを検証。
    it('should block dangerous Bash command via prompt hook', async () => {
      mockGenerateContent.mockResolvedValue(
        llmReply('{"ok": false, "reason": "rm -rf is a dangerous command"}'),
      );

      const result = await runPreToolUse(
        createPromptHookConfig(
          'Analyze this Bash command for safety risks: $ARGUMENTS. Block dangerous commands like rm -rf.',
          { name: 'bash-security-check' },
        ),
        'Bash',
        { command: 'rm -rf /important-data' },
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
      expect(result.output?.reason).toBe('rm -rf is a dangerous command');
    });

    // 【補足】フック設定で model を指定すると、そのモデル名で generateContent が呼ばれることを検証。
    it('should use custom model when specified', async () => {
      mockGenerateContent.mockResolvedValue(llmReply('{"ok": true}'));

      await runPreToolUse(
        createPromptHookConfig('Check: $ARGUMENTS', { model: 'qwen-max' }),
        'Write',
        { file_path: '/test/file.txt', content: 'test' },
      );

      const callArg = mockGenerateContent.mock.calls[0][0];
      expect(callArg.model).toBe('qwen-max');
    });

    it('should fail-open when LLM returns invalid response', async () => {
      mockGenerateContent.mockResolvedValue(llmReply('This is not valid JSON'));

      const result = await runPreToolUse(
        createPromptHookConfig('Check: $ARGUMENTS'),
        'Edit',
        { file_path: '/test/file.txt' },
      );

      // Fail-open: invalid response defaults to allow
      // フェイルオープン（fail-open）: 不正な応答は既定で許可扱いになる
      // 【補足】LLM が JSON 以外を返しても操作を止めない設計。誤動作でユーザーの作業を妨げないことを優先している。
      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
    });

    // 【補足】LLM API 呼び出しが例外（例: レート制限）で失敗しても、実行を止めない非ブロッキングエラーになることを検証。
    it('should handle LLM API errors gracefully', async () => {
      mockGenerateContent.mockRejectedValue(new Error('API rate limit'));

      const result = await runPreToolUse(
        createPromptHookConfig('Check: $ARGUMENTS'),
        'Bash',
        { command: 'ls' },
      );

      // Errors are non-blocking (fail-open)
      // エラーは非ブロッキング（フェイルオープン）
      // 【補足】success は false だが outcome は non_blocking_error で continue: true のため、操作自体は続行される。
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.continue).toBe(true);
    });
  });

  // 【補足】設定ファイルのフック定義（matcher + hooks 配列）に含まれるプロンプトフックが実行できることを検証。
  // describe 名は HookSystem だが、実際には HookSystem を介さず HookRunner で定義内のフックを直接実行している。
  describe('HookSystem with Prompt Hooks', () => {
    it('should process hook definitions with prompt hooks', async () => {
      mockGenerateContent.mockResolvedValue(
        llmReply('{"ok": true, "additionalContext": "Verified safe"}'),
      );
      const hookDefinition: HookDefinition = {
        matcher: 'Bash',
        hooks: [createPromptHookConfig('Security check: $ARGUMENTS')],
      };

      // The hook runner handles prompt hook definitions directly.
      // フックランナーがプロンプトフックの定義を直接処理する。
      const result = await runPreToolUse(
        hookDefinition.hooks[0] as PromptHookConfig,
        'Bash',
        { command: 'npm test' },
      );

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
    });
  });

  describe('Hook Configuration Validation', () => {
    // 【補足】Config 無しで生成した HookRunner ではプロンプトフック（LLM 呼び出しに Config が必要）を実行できず、
    // 例外を投げる代わりにエラー結果を返すことを検証。
    it('should return error result when Config not provided for prompt hooks', async () => {
      const result = await runPreToolUse(
        createPromptHookConfig('Check: $ARGUMENTS'),
        'Bash',
        { command: 'ls' },
        new HookRunner(),
      );

      // Should return error result instead of throwing
      // 例外を投げるのではなくエラー結果を返すべき
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Prompt hook requires Config');
    });
  });

  describe('$ARGUMENTS Placeholder', () => {
    // 【補足】プロンプト中の $ARGUMENTS がフック入力 JSON（tool_name / tool_input などを含む）に置換されて
    // LLM へ送られ、置換後のプロンプトに $ARGUMENTS が残っていないことを検証。
    it('should properly substitute tool input in prompt', async () => {
      mockGenerateContent.mockResolvedValue(llmReply('{"ok": true}'));

      await runPreToolUse(
        createPromptHookConfig(
          'Tool: $ARGUMENTS. Analyze the tool_name and tool_input fields.',
        ),
        'Bash',
        { command: 'git status', description: 'Check git status' },
      );

      const callArg = mockGenerateContent.mock.calls[0][0];
      const promptText = callArg.contents?.[0]?.parts?.[0]?.text as string;

      // Verify tool info was injected into prompt
      // ツール情報がプロンプトへ埋め込まれたことを確認する
      expect(promptText).toContain('Bash');
      expect(promptText).toContain('git status');
      expect(promptText).toContain('tool_name');
      expect(promptText).not.toContain('$ARGUMENTS');
    });
  });

  describe('Timeout Handling', () => {
    // 【補足】LLM 応答が遅い（5 秒）場合、フックのタイムアウト（0.1 秒）で打ち切られ outcome: 'timeout' になることを検証。
    // 実タイマーを使うため、テスト自体のタイムアウトは第 3 引数で 10 秒に延ばしている。
    it('should report a timeout when LLM is slow', async () => {
      mockGenerateContent.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  candidates: [
                    {
                      content: { parts: [{ text: '{"ok": true}' }] },
                    },
                  ],
                }),
              5000,
            );
          }),
      );

      const result = await runPreToolUse(
        createPromptHookConfig('Check: $ARGUMENTS', {
          timeout: 0.1, // 100ms timeout （100ms のタイムアウト）
        }),
        'Bash',
        { command: 'ls' },
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('timeout');
    }, 10000);
  });
});
