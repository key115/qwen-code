/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scheduler wiring tests for the omni media-policy protocol:
 * modelAccess gate at schedule time, fixed-policy permission bypass,
 * and raw policy-artifact capture on the success response.
 *
 * 日本語
 * omni メディアポリシー（media-policy）プロトコルに関するスケジューラーの結線テスト:
 * スケジュール時の modelAccess 判定、固定ポリシー（fixed_policy）による権限確認の省略、
 * そして成功応答での生のポリシー成果物（policy artifact）の取り込み。
 *
 * 【補足】このファイルの役割: 画像圧縮などの「メディアポリシーツール」（omni/policy/tools/ 配下）を
 * ./coreToolScheduler.ts がどう扱うかを検証する。呼び出しの発行元（executionOrigin）が
 *   - 'model'（LLM が呼んだ。省略時もこれとみなす＝フェイルクローズ）: 設定の modelAccess.enabled が必須、
 *     defaultArguments/lockedArguments を統合し、lockedArguments のキーをモデルが指定したら拒否する。
 *   - 'fixed_policy'（omni/policy/orchestrator.ts が前処理として自動実行）: 対話的な承認を省略するが、
 *     PermissionManager による有効/無効は守る。メディアポリシーツール以外にこの発行元を付けたら拒否する。
 * のどちらかで挙動が変わる。成功時は成果物を policyArtifacts として応答に載せ、オーケストレーターが直接読む。
 * テストは主に ./nonInteractiveToolExecutor.ts の executeToolCall()（内部で CoreToolScheduler を使う
 * 非対話実行）経由で 1 回の呼び出しを走らせ、結果の ToolCallResponseInfo を検証する。
 */

import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import { executeToolCall } from './nonInteractiveToolExecutor.js';
import type {
  Config,
  MediaPolicyToolDescriptor,
  OmniPolicyToolsSettings,
  ToolCallRequestInfo,
  ToolRegistry,
  ToolResult,
} from '../index.js';
import {
  ApprovalMode,
  CoreToolScheduler,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  ToolErrorType,
} from '../index.js';
import type { ToolCall } from './coreToolScheduler.js';
import { MockTool } from '../test-utils/mock-tool.js';

// 【補足】メディアポリシーツールの記述子（descriptor）: 画像を入力に取り、メディアを必ず出力する、という宣言。
const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  inputMediaTypes: ['image'],
  outputs: [{ kind: 'media', required: true }],
};

/** MockTool that reports itself as a media-policy tool (code-registration
 * fact — the descriptor getter, never configuration).
 *
 * 日本語
 * 自身をメディアポリシーツールとして報告する MockTool（これはコード登録時に決まる事実であり、
 * 記述子の getter で表し、設定からは決して決めない）。
 * 【補足】`override get` はゲッター（プロパティ風に読めるメソッド）の上書き。Java の @Override に相当する。
 */
class MockMediaPolicyTool extends MockTool {
  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }
}

// 【補足】固定ポリシーからの呼び出しを表す発行元情報。`as const` でリテラル型（'fixed_policy' 等）に固定し、
// 文字列型に広がらないようにして ExecutionOrigin のユニオン型に代入できるようにしている。
const FIXED_ORIGIN = {
  kind: 'fixed_policy',
  policyId: 'image-compress-v1',
  stage: 'preprocessing',
} as const;

// 【補足】CoreToolScheduler が参照する Config メソッドだけを持つ偽の Config を作る。
// ツールレジストリには引数の tool 1 つだけを登録する。フックはデフォルトで無効（getDisableAllHooks: true）。
// isToolEnabled を渡したときだけ getPermissionManager を生やし、権限マネージャーの判定を差し込めるようにする
// （スプレッド構文による条件付きプロパティ追加）。
function makeConfig(options: {
  tool: MockTool;
  omniPolicyTools?: OmniPolicyToolsSettings;
  approvalMode?: ApprovalMode;
  interactive?: boolean;
  isToolEnabled?: (name: string) => Promise<boolean>;
}): Config {
  const find = (name: string) =>
    name === options.tool.name ? options.tool : undefined;
  const mockToolRegistry = {
    getTool: find,
    ensureTool: async (name: string) => find(name),
    getToolByName: find,
    getAllToolNames: () => [options.tool.name],
    getFunctionDeclarations: () => [],
    getAllTools: () => [options.tool],
  } as unknown as ToolRegistry;

  return {
    getToolRegistry: () => mockToolRegistry,
    getApprovalMode: () => options.approvalMode ?? ApprovalMode.DEFAULT,
    getAllowedTools: () => [],
    getPermissionsAllow: () => [],
    getPermissionsDeny: () => undefined,
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getEffectiveInputModalities: () => ({ image: true }),
    getShellExecutionConfig: () => ({
      terminalWidth: 90,
      terminalHeight: 30,
    }),
    storage: {
      getProjectTempDir: () => '/tmp',
    },
    getTruncateToolOutputThreshold: () =>
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
    getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
    getUseModelRouter: () => false,
    getGeminiClient: () => null,
    getChatRecordingService: () => undefined,
    getMessageBus: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(true),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    isInteractive: vi.fn().mockReturnValue(options.interactive ?? false),
    getExperimentalZedIntegration: () => false,
    getAutoModeDenialState: () => ({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    }),
    setAutoModeDenialState: vi.fn(),
    getAutoModeSettings: () => ({}),
    getOmniPolicyToolsSettings: () => options.omniPolicyTools,
    ...(options.isToolEnabled
      ? {
          getPermissionManager: () => ({
            isToolEnabled: options.isToolEnabled,
            findMatchingDenyRule: () => undefined,
          }),
        }
      : {}),
  } as unknown as Config;
}

// 【補足】ツール呼び出し要求（ToolCallRequestInfo）を既定値＋上書きで作るヘルパー。
// executionOrigin を指定しなければ未設定（＝モデル発行扱い）になる。
const request = (
  overrides: Partial<ToolCallRequestInfo> & { name: string },
): ToolCallRequestInfo => ({
  callId: 'call-1',
  args: {},
  isClientInitiated: false,
  prompt_id: 'prompt-1',
  ...overrides,
});

/** An omni_compress_image media-policy tool running `execute`. （`execute` を実行する omni_compress_image メディアポリシーツール） */
const mediaTool = (
  execute: Mock,
  extra: Partial<ConstructorParameters<typeof MockTool>[0]> = {},
) =>
  new MockMediaPolicyTool({ name: 'omni_compress_image', execute, ...extra });

/**
 * A mock `execute` resolving to a text result, with optional artifacts.
 *
 * 日本語
 * テキスト結果と任意の成果物で解決するモックの `execute`。
 * 【補足】`satisfies ToolResult` は「型を ToolResult に変えずに、ToolResult の条件を満たすか検査する」構文。
 */
const resolving = (text: string, artifacts?: ToolResult['artifacts']) =>
  vi.fn().mockResolvedValue({
    llmContent: text,
    returnDisplay: text,
    ...(artifacts ? { artifacts } : {}),
  } satisfies ToolResult);

// 【補足】omni_compress_image 用の modelAccess 設定を持つ OmniPolicyToolsSettings を作る。
// NonNullable<...>['modelAccess'] は「設定値の型から undefined を除き、modelAccess プロパティの型を取り出す」型演算。
const modelAccessFor = (
  modelAccess: NonNullable<OmniPolicyToolsSettings[string]>['modelAccess'],
): OmniPolicyToolsSettings => ({ omni_compress_image: { modelAccess } });

/** Runs one call of `tool` through the non-interactive executor. （`tool` の呼び出しを 1 回、非対話の実行器で走らせる） */
const run = (
  tool: MockTool,
  call: Partial<ToolCallRequestInfo> = {},
  options: Omit<Parameters<typeof makeConfig>[0], 'tool'> = {},
) =>
  executeToolCall(
    makeConfig({ tool, ...options }),
    request({ name: tool.name, ...call }),
    new AbortController().signal,
  );

// 【補足】モデル発行の呼び出しに対する modelAccess ゲート（許可・引数統合・拒否）の検証。
describe('CoreToolScheduler media-policy modelAccess gate', () => {
  // 【補足】発行元なし（＝モデル扱い）で modelAccess 未設定なら EXECUTION_DENIED となり、
  // エラーメッセージが有効化に必要な設定キーを案内し、ツールは実行されないことを確認。
  it('rejects a call with a missing executionOrigin (fails closed as model) when modelAccess is absent', async () => {
    const executeFn = vi.fn();
    const response = await run(mediaTool(executeFn));

    expect(response.errorType).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(response.error?.message).toContain(
      '"omni.processing.policyTools.omni_compress_image.modelAccess.enabled": true',
    );
    expect(executeFn).not.toHaveBeenCalled();
  });

  // 【補足】引数統合の優先順位: defaultArguments < モデル指定の引数 < lockedArguments。
  // quality はモデル指定の 55 がデフォルト 80 を上書きし、format はデフォルト、output_dir は固定値が入る。
  it('executes an enabled tool with defaults + model args + lockedArguments merged', async () => {
    const executeFn = resolving('ok');
    const response = await run(
      mediaTool(executeFn),
      { args: { quality: 55, source: 'a.png' } },
      {
        omniPolicyTools: modelAccessFor({
          enabled: true,
          defaultArguments: { quality: 80, format: 'jpeg' },
          lockedArguments: { output_dir: '/objects' },
        }),
      },
    );

    expect(response.error).toBeUndefined();
    expect(executeFn).toHaveBeenCalledWith({
      quality: 55,
      format: 'jpeg',
      source: 'a.png',
      output_dir: '/objects',
    });
  });

  // 【補足】モデルが固定引数のキー（output_dir）を明示的に指定したら、黙って上書きせず
  // INVALID_TOOL_PARAMS で拒否する（出力先の差し替えなどを防ぐ）。
  it('rejects explicit lockedArguments keys as INVALID_TOOL_PARAMS', async () => {
    const executeFn = vi.fn();
    const response = await run(
      mediaTool(executeFn),
      { args: { output_dir: '/evil' } },
      {
        omniPolicyTools: modelAccessFor({
          enabled: true,
          lockedArguments: { output_dir: '/objects' },
        }),
      },
    );

    expect(response.errorType).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(response.error?.message).toContain('"output_dir"');
    expect(executeFn).not.toHaveBeenCalled();
  });

  // 【補足】PreToolUse フックが引数を差し替えた（updatedInput）場合も同じ規則が適用されることを検証。
  // 各行は [テスト名, フックが返す引数, 期待する errorType]。
  // - 差し替え引数に lockedArguments を統合して実行する
  // - 差し替え引数が固定キーを含めば INVALID_TOOL_PARAMS で拒否する
  // Object.assign で config のメソッドを上書きし、フックを有効化してメッセージバス経由の応答を模擬している。
  // YOLO モードにしているのは、承認待ちで止まらずに実行まで進めるため。
  it.each([
    [
      'merges lockedArguments into a hook replacement',
      { quality: 10 },
      undefined,
    ],
    [
      'rejects a hook replacement that names a lockedArguments key',
      { output_dir: '/evil' },
      ToolErrorType.INVALID_TOOL_PARAMS,
    ],
  ])('%s', async (_label, updatedInput, errorType) => {
    const executeFn = resolving('ok');
    const tool = mediaTool(executeFn);
    const config = makeConfig({
      tool,
      approvalMode: ApprovalMode.YOLO,
      omniPolicyTools: modelAccessFor({
        enabled: true,
        lockedArguments: { output_dir: '/objects' },
      }),
    });
    Object.assign(config, {
      getDisableAllHooks: () => false,
      getMessageBus: () => ({
        request: vi.fn(async (hookRequest: { eventName: string }) => ({
          success: true,
          output:
            hookRequest.eventName === 'PreToolUse'
              ? { hookSpecificOutput: { updatedInput } }
              : {},
        })),
      }),
    });

    const response = await executeToolCall(
      config,
      request({
        name: tool.name,
        args: { quality: 55 },
        executionOrigin: { kind: 'model' },
      }),
      new AbortController().signal,
    );

    expect(response.errorType).toBe(errorType);
    if (errorType) {
      expect(executeFn).not.toHaveBeenCalled();
    } else {
      expect(executeFn).toHaveBeenCalledWith({
        quality: 10,
        output_dir: '/objects',
      });
    }
  });

  // 【補足】多層防御: シェル実行のような通常ツールに fixed_policy の発行元が付いていても
  // （偽装された発行元）、承認省略の抜け穴にせず EXECUTION_DENIED で拒否することを確認。
  it('rejects a forged fixed_policy origin on a non-media-policy tool', async () => {
    const executeFn = vi.fn();
    const response = await run(
      new MockTool({ name: 'run_shell_command', execute: executeFn }),
      { args: { command: 'rm -rf /' }, executionOrigin: FIXED_ORIGIN },
    );

    expect(response.errorType).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(response.error?.message).toContain('not a media policy tool');
    expect(executeFn).not.toHaveBeenCalled();
  });
});

// 【補足】固定ポリシー（オーケストレーターによる自動前処理）発行の呼び出しの実行経路を検証する。
describe('CoreToolScheduler fixed_policy execution', () => {
  it('executes a fixed_policy call without confirmation even when modelAccess is disabled', async () => {
    const executeFn = resolving('compressed');
    const getDefaultPermission = vi.fn(async () => 'ask' as const);
    // No omniPolicyTools at all: modelAccess disabled by default, but the
    // fixed-policy orchestrator path must still work.
    // omniPolicyTools 設定が一切ない: modelAccess は既定で無効だが、
    // 固定ポリシーのオーケストレーター経路はそれでも動作しなければならない。
    const response = await run(mediaTool(executeFn, { getDefaultPermission }), {
      args: { source: 'a.png' },
      executionOrigin: FIXED_ORIGIN,
    });

    expect(response.error).toBeUndefined();
    expect(executeFn).toHaveBeenCalledWith({ source: 'a.png' });
    // The interactive permission flow is skipped entirely.
    // 対話的な権限確認の流れは丸ごと省略される。
    expect(getDefaultPermission).not.toHaveBeenCalled();
  });

  // 【補足】同じツールでもモデル発行の呼び出しでは承認確認が残る（省略は発行元で決まる）ことを確認。
  // 対話モードの CoreToolScheduler を直接使い、onToolCallsUpdate に流れた状態遷移の中に
  // 'awaiting_approval'（ユーザーの承認待ち）が現れ、ツールが実行されていないことを確かめる。
  it('keeps confirmation for model-origin calls of the same enabled tool (bypass is origin-keyed)', async () => {
    const executeFn = vi.fn();
    const tool = mediaTool(executeFn, {
      getDefaultPermission: async () => 'ask' as const,
      getConfirmationDetails: async () => ({
        type: 'info' as const,
        title: 'Confirm compression',
        prompt: 'Compress?',
        onConfirm: async () => {},
      }),
    });
    const config = makeConfig({
      tool,
      interactive: true,
      omniPolicyTools: modelAccessFor({ enabled: true }),
    });

    const onToolCallsUpdate = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: vi.fn(),
      onToolCallsUpdate,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
    });

    await scheduler.schedule(
      [request({ name: tool.name, args: { source: 'a.png' } })],
      new AbortController().signal,
    );

    await vi.waitFor(() => {
      const statuses = onToolCallsUpdate.mock.calls
        .flatMap((call) => call[0] as ToolCall[])
        .map((toolCall) => toolCall.status);
      expect(statuses).toContain('awaiting_approval');
    });
    expect(executeFn).not.toHaveBeenCalled();
  });

  // 【補足】固定ポリシー発行でも、PermissionManager がツールを無効としていれば実行しない
  // （承認の省略はあっても、ユーザーによるツールの無効化設定は回避できない）。
  it('still enforces PermissionManager.isToolEnabled for fixed_policy calls', async () => {
    const executeFn = vi.fn();
    const response = await run(
      mediaTool(executeFn),
      { executionOrigin: FIXED_ORIGIN },
      { isToolEnabled: async () => false },
    );

    expect(response.error).toBeDefined();
    expect(executeFn).not.toHaveBeenCalled();
  });
});

// 【補足】成功したメディアポリシー呼び出しの成果物を、応答の policyArtifacts に取り込む処理の検証。
// policyArtifacts はオーケストレーター（omni/policy/orchestrator.ts）が生成物を受け取るための専用チャネル。
describe('CoreToolScheduler policyArtifacts capture', () => {
  const ARTIFACTS = [
    {
      title: 'compressed.webp',
      workspacePath: 'objects/compressed.webp',
      mimeType: 'image/webp',
    },
  ];

  // 【補足】ツール名・呼び出し ID（callId）・発行元・成果物の一覧がそのまま記録されることを確認。
  it('captures raw artifacts of a successful media-policy call into policyArtifacts', async () => {
    const response = await run(mediaTool(resolving('ok', ARTIFACTS)), {
      callId: 'staging-invocation-7',
      executionOrigin: FIXED_ORIGIN,
    });

    expect(response.error).toBeUndefined();
    expect(response.policyArtifacts).toEqual({
      toolName: 'omni_compress_image',
      invocationId: 'staging-invocation-7',
      executionOrigin: FIXED_ORIGIN,
      artifacts: ARTIFACTS,
    });
  });

  // 【補足】モデル発行の呼び出しでは、発行元が { kind: 'model' } として記録される。
  it('reports a model origin in policyArtifacts for enabled model-origin calls', async () => {
    const response = await run(
      mediaTool(resolving('ok', ARTIFACTS)),
      {},
      { omniPolicyTools: modelAccessFor({ enabled: true }) },
    );

    expect(response.policyArtifacts?.executionOrigin).toEqual({
      kind: 'model',
    });
  });

  // 【補足】メディアポリシーでない通常ツールは、成果物があっても policyArtifacts を出さない。
  it('does not emit policyArtifacts for ordinary tools with artifacts', async () => {
    const response = await run(
      new MockTool({
        name: 'ordinary_tool',
        execute: resolving('ok', ARTIFACTS),
      }),
    );

    expect(response.error).toBeUndefined();
    expect(response.policyArtifacts).toBeUndefined();
    // The regular artifacts channel is unaffected.
    // 通常の artifacts チャネルは影響を受けない。
    expect(response.artifacts).toEqual(ARTIFACTS);
  });

  // 【補足】成果物が無ければ policyArtifacts を出さない（空のバッチを作らない）。
  it('does not emit policyArtifacts when a media-policy call produced no artifacts', async () => {
    const response = await run(mediaTool(resolving('nothing to do')), {
      executionOrigin: FIXED_ORIGIN,
    });

    expect(response.error).toBeUndefined();
    expect(response.policyArtifacts).toBeUndefined();
  });
});
