/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プランモード（Plan mode: 実行前に計画だけを立てる承認モード）の設定が、
// 本物の Config（モックしない core の Config）から ACP の 3 つの経路へ一貫して伝わることを検証する統合テスト。
//  1. 制御 ext メソッド（SERVE_CONTROL_EXT_METHODS.sessionApprovalMode）: モード変更要求と応答
//  2. 状態 ext メソッド（SERVE_STATUS_EXT_METHODS.sessionContext）: セッション文脈の modes 表示
//  3. 通知（qwen/notify/session/mode-update）: Session.setMode() 後にクライアントへ送るモード更新
// 「プランモード中」は承認モードが PLAN になり、プラン承認後に使う実行時の承認モード
// （planExecutionMode: YOLO / AUTO_EDIT 等）が別途保持される。この 2 つの値の受け渡しが核心。
// 処理本体: packages/cli/src/acp-integration/acpAgent.ts の extMethod（sessionApprovalMode 分岐）と
// session/Session.ts の setMode()。ACP 接続とストリームだけをモックし、それ以外は本物を使う。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import { ApprovalMode, Config } from '@qwen-code/qwen-code-core';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import { LoadedSettings } from '../config/settings.js';
import { runAcpAgent } from './acpAgent.js';
import { Session } from './session/Session.js';

// 【補足】偽の ACP トランスポート。closed は close() で解決できる Promise（runAcpAgent を終わらせる用）、
// agent には AgentSideConnection のコンストラクタで生成されたエージェント実体が入る。
// extNotification は送られた通知を記録するモックで、最後の呼び出しを検査する。
const transport = vi.hoisted(() => {
  let close = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  return {
    agent: undefined as Agent | undefined,
    close,
    closed,
    sessionUpdate: vi.fn().mockResolvedValue(undefined),
    extNotification: vi.fn().mockResolvedValue(undefined),
  };
});

// 【補足】AgentSideConnection を、factory を即座に呼んでエージェント実体を transport.agent に
// 保存するだけの偽クラスに置き換える。これでテストから agent.extMethod() を直接呼べる。
vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: class {
    closed = transport.closed;
    sessionUpdate = transport.sessionUpdate;
    extNotification = transport.extNotification;

    constructor(factory: (connection: AgentSideConnection) => Agent) {
      transport.agent = factory(this as unknown as AgentSideConnection);
    }
  },
}));

// 【補足】標準入出力を使う ACP 出力ストリームと NDJSON 変換はダミーにする。
vi.mock('./acp-output.js', () => ({
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/acp-bridge/ndJsonStream')>();
  return {
    ...actual,
    ndJsonStream: vi.fn(),
  };
});

it('carries real Config Plan policy through ACP control, context and mode notifications', async () => {
  // 【補足】手順:
  // 1. 一時ディレクトリを QWEN_HOME / QWEN_RUNTIME_DIR にし、MCP プールを無効化して隔離する。
  // 2. 本物の Config と LoadedSettings を作り、runAcpAgent() を起動（接続が閉じるまで終わらない）。
  // 3. 本物の Session を作ってエージェントの sessions マップに登録する。
  // 4. (planMode, policy) の 3 通りについて、制御 → 文脈 → 通知の各経路で
  //    「planMode なら承認モード PLAN + planExecutionMode=policy、そうでなければ policy そのもの」
  //    になっていることを確認する。
  // 5. finally で接続を閉じ、Config を shutdown し、console・モック・環境変数・一時ディレクトリを元に戻す。
  const directory = await mkdtemp(join(tmpdir(), 'acp-plan-config-'));
  vi.stubEnv('QWEN_HOME', directory);
  vi.stubEnv('QWEN_RUNTIME_DIR', directory);
  vi.stubEnv('QWEN_SERVE_NO_MCP_POOL', '1');
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  const config = new Config({
    sessionId: 'dac-plan-config',
    cwd: directory,
    targetDir: directory,
    debugMode: false,
    model: 'test-model',
    trustedFolder: true,
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    usageStatisticsEnabled: false,
    telemetry: { enabled: false },
    overrideExtensions: [],
  });
  const settingsFile = {
    path: join(directory, 'settings.json'),
    settings: {},
    originalSettings: {},
  };
  const settings = new LoadedSettings(
    settingsFile,
    settingsFile,
    settingsFile,
    settingsFile,
    true,
    new Set(),
  );
  // No model or MCP initialization is needed for the ACP control surface.
  // ACP の制御面を試すだけなので、モデルや MCP の初期化は不要（initialize をスタブ化）。
  vi.spyOn(config, 'initialize').mockResolvedValue(undefined);
  const running = runAcpAgent(config, settings, {} as CliArgs);
  let session: Session | undefined;
  try {
    await vi.waitFor(() => expect(transport.agent).toBeDefined());
    const agent = transport.agent!;
    session = new Session(
      config.getSessionId(),
      config,
      transport as unknown as AgentSideConnection,
      settings,
    );
    // Install the fixture at the same registry consumed by the real ext routes.
    // 本物の ext ルートが参照するのと同じレジストリ（エージェントの sessions マップ）にフィクスチャを登録する。
    // 【補足】sessions は非公開メンバーなので、型を `unknown` 経由でキャストして無理やり触っている。
    (agent as unknown as { sessions: Map<string, Session> }).sessions.set(
      config.getSessionId(),
      session,
    );
    for (const [planMode, policy] of [
      [true, ApprovalMode.YOLO],
      [true, ApprovalMode.AUTO_EDIT],
      [false, ApprovalMode.AUTO_EDIT],
    ] as const) {
      const result = await agent.extMethod!(
        SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
        { sessionId: config.getSessionId(), mode: policy, planMode },
      );
      const mode = planMode ? ApprovalMode.PLAN : policy;
      expect(config.getApprovalMode()).toBe(mode);
      expect(config.getPlanExecutionMode()).toBe(planMode ? policy : undefined);
      expect(result).toMatchObject({ current: mode });
      expect(result['planExecutionMode']).toBe(planMode ? policy : undefined);
      const context = await agent.extMethod!(
        SERVE_STATUS_EXT_METHODS.sessionContext,
        { sessionId: config.getSessionId() },
      );
      expect(context).toMatchObject({
        state: {
          modes: {
            currentModeId: mode,
            ...(planMode ? { _meta: { planExecutionMode: policy } } : {}),
          },
        },
      });
      if (!planMode) {
        expect(context).not.toHaveProperty(
          'state.modes._meta.planExecutionMode',
        );
      }
      await session.setMode({ sessionId: config.getSessionId(), modeId: mode });
      const notification = transport.extNotification.mock.lastCall;
      expect(notification?.[0]).toBe('qwen/notify/session/mode-update');
      expect(notification?.[1]).toMatchObject({ currentModeId: mode });
      expect(notification?.[1]['planExecutionMode']).toBe(
        planMode ? policy : undefined,
      );
    }
  } finally {
    transport.close();
    await running;
    await config.shutdown({ shutdownTelemetry: false });
    Object.assign(console, originalConsole);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
