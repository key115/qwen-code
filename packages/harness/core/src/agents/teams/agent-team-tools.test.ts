/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-tools.ts が提供する SendMessage ツール（エージェント同士・
// チームメンバー同士でメッセージを送るツール）のテスト。
// 宛先の種類によって配送経路が変わるため、それぞれを検証している:
//   - 実行中の通常バックグラウンドエージェント → コマンドキューに積んで次のツールラウンドで割り込ませる
//   - 永続化済み（停止済み）のバックグラウンドエージェント → 保存されたタスク記録を探して再開する
//   - チームメイト → 宛先の受信箱（mailbox ファイル）に書き込み、宛先を起こす
//   - メイン（main / team-lead） → メインエージェントのキューへ直接積む
// さらに、シャットダウン要求/承認といった構造化プロトコルメッセージの扱いと、権限チェックも検証する。
// 受信箱・名簿は一時ディレクトリ上の実ファイル、キューやタスクレジストリも実物を使い、
// ディスク上のタスク記録の読み込み（readAgentTaskRecord）だけをモックしている。
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { getSessionTranscriptPath } from '../../services/transcript-paths.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Config } from '../../config/config.js';
import {
  clearCommandQueue,
  getCommandQueueSnapshot,
} from '../../services/messageQueueManager.js';
import { TaskRegistry } from '../../tasks/task-registry.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import type { AnyDeclarativeTool } from '../../tools/tools.js';
import { _resetConfigHomeDirCache } from '../../utils/paths.js';
import { createAgentTeamTools } from './agent-team-tools.js';
import { registerTeammateController } from './agent-team-controller.js';
import { readAgentTaskRecord } from '../agent-task-runtime.js';
import { drainSubagentSdkEvents } from '../subagent-sdk-events.js';
import {
  readAgentTeamConfig,
  readTeamInbox,
  upsertAgentTeamMember,
} from './agent-team-runtime.js';

// 【補足】永続化されたエージェントのタスク記録を読む関数だけをモックに差し替える（他はそのまま）。
// 既定では null（記録なし）を返し、特定のテストで「停止済みのエージェントが見つかる」状況を作る。
// importOriginal で本物のモジュールを取り込み、スプレッド構文 `...actual` で残りの関数は本物を使う。
vi.mock('../agent-task-runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent-task-runtime.js')>();
  return {
    ...actual,
    readAgentTaskRecord: vi.fn(async () => null),
  };
});

// 【補足】タスクレジストリに登録するエージェントタスクを作るヘルパー。既定は「実行中の通常バックグラウンド
// エージェント（local_agent）」。overrides で一部のプロパティを差し替えて、チームメイト
// （type: 'in_process_teammate'）なども表現する。Partial<T> は T の全プロパティを省略可能にした型。
function makeAgentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: 'a-agent-reviewer',
    type: 'local_agent',
    status: 'running',
    description: 'Review the implementation',
    startTime: Date.now(),
    notified: false,
    executionId: 1001,
    completionBehavior: 'notify',
    agentId: 'agent-reviewer',
    agentName: 'Reviewer',
    agentType: 'Reviewer',
    prompt: 'Review the implementation',
    isBackgrounded: true,
    taskId: 'agent-reviewer',
    ...overrides,
  };
}

// 【補足】ツールを動かすのに必要な最小限の実行環境（Config のスタブ・タスクレジストリ・エージェントループ文脈）を作る。
// プロジェクトルートは worktree 配下（.qwen/worktrees/...）だが、セッション成果物のルートは元の '/tmp/project'。
// この差は「worktree 内で動いていても、タスク記録は元プロジェクト側から探す」ことを検証するために使う。
// getActiveSessionTranscriptPath は `this` を使うので、アロー関数ではなく通常のメソッド構文で書いている
// （アロー関数だと this がオブジェクトに束縛されない）。
function makeRuntime() {
  const taskRegistry = new TaskRegistry();
  const config = {
    getSessionId: () => 'session-root',
    getProjectRoot: () => '/tmp/project/.qwen/worktrees/session-root',
    getSessionArtifactProjectRoot: () => '/tmp/project',
    getActiveSessionTranscriptPath(this: Config): string {
      return getSessionTranscriptPath(
        this.getSessionArtifactProjectRoot(),
        this.getSessionId(),
      );
    },
    getAgentRegistry: () => ({
      getDefinition: () => undefined,
    }),
    taskRegistry,
  } as unknown as Config;
  const agentLoopContext = {
    config,
    taskRegistry,
  } as AgentLoopContext;
  return { config, taskRegistry, agentLoopContext };
}

// 【補足】SendMessage ツールを実際に 1 回実行するヘルパー。
// build() で入力を検証してツール呼び出し（invocation）を作り、executeWithContext() で実行する。
// message は「文字列（通常メッセージ）」か「シャットダウン要求/応答の構造化オブジェクト」のユニオン型。
// executeWithContext! の `!` は「undefined ではない」と TypeScript に伝える非 null アサーション。
async function executeSendMessage(params: {
  tool: AnyDeclarativeTool;
  agentLoopContext: AgentLoopContext;
  input: {
    to: string;
    message:
      | string
      | {
          type: 'shutdown_request';
          reason?: string;
        }
      | {
          type: 'shutdown_response';
          request_id: string;
          approve: boolean;
          reason?: string;
        };
    summary?: string;
  };
}) {
  const invocation = params.tool.build(params.input);
  return invocation.executeWithContext!({
    signal: new AbortController().signal,
    callId: 'toolu-send-message',
    agentLoopContext: params.agentLoopContext,
  } as ToolUseContext);
}

describe('SendMessage', () => {
  let tempDir: string;

  // 【補足】各テスト前の準備: 一時ディレクトリを設定ディレクトリにし、コマンドキューと
  // SDK 向けイベント（drainSubagentSdkEvents で全部取り出して捨てる）を空にし、タスク記録モックを初期化する。
  // これらはモジュールレベルの共有状態なので、前のテストの残りがあると検証結果が狂う。
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-send-message-'));
    vi.stubEnv(ENV_CONFIG_DIR, tempDir);
    _resetConfigHomeDirCache();
    clearCommandQueue();
    drainSubagentSdkEvents('session-root', () => true);
    vi.mocked(readAgentTaskRecord).mockReset();
    vi.mocked(readAgentTaskRecord).mockResolvedValue(null);
  });

  // 【補足】後始末も同様に、共有状態のクリア・環境変数の復元・一時ディレクトリの削除を行う。
  afterEach(async () => {
    clearCommandQueue();
    drainSubagentSdkEvents('session-root', () => true);
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】プランモードが未実装の間は、plan_approval_response（プラン承認応答）を
  // ツールのスキーマに含めないことを検証する。モデルに見せると、使えない機能を呼ぼうとしてしまうため。
  it('does not expose plan approval responses before plan mode is implemented', () => {
    const runtime = makeRuntime();
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];

    expect(JSON.stringify(tool.schema.parametersJsonSchema)).not.toContain(
      'plan_approval_response',
    );
  });

  // 【補足】ツール説明文とスキーマが元実装（source）と揃っていることを検証する。
  // 説明文には見出し・レガシーのプロトコル応答の節・宛先 "team-lead" の例が含まれ、
  // message の oneOf（取りうる形の候補）のうち、2 番目には説明が無く、3 番目の request_id に説明が付いている。
  // モデルはこの説明とスキーマを読んでツールの使い方を判断するので、文言の変化はモデルの振る舞いに直結する。
  it('exposes the source-aligned SendMessage prompt and schema', () => {
    const runtime = makeRuntime();
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];
    const description = tool.getSchema().description ?? '';
    const messageSchema = (
      tool.getSchema().parametersJsonSchema as {
        properties: {
          message: {
            oneOf: Array<{
              description?: string;
              properties?: Record<string, { description?: string }>;
            }>;
          };
        };
      }
    ).properties.message;

    expect(description).toContain('# SendMessage');
    expect(description).toContain('## Protocol responses (legacy)');
    expect(description).toContain('"to": "team-lead"');
    expect(messageSchema.oneOf[1]?.description).toBeUndefined();
    expect(
      messageSchema.oneOf[2]?.properties?.['request_id']?.description,
    ).toBe('must be the request id being responded to');
  });

  // 【補足】実行中のバックグラウンドエージェントへ agentId 指定で送ると、メッセージがコマンドキューに
  // targetAgentId 付き・isMeta 付きで積まれることを検証する。
  // 送り手はチームに属さないメイン側なので origin は coordinator になる。
  it('queues a message for a running background agent by agent ID', async () => {
    const runtime = makeRuntime();
    runtime.taskRegistry.register(makeAgentTask());
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];

    const result = await executeSendMessage({
      tool,
      agentLoopContext: runtime.agentLoopContext,
      input: {
        to: 'agent-reviewer',
        message: 'Check the new validation path.',
        summary: 'Review validation path',
      },
    });

    expect(result.toolUseResult).toMatchObject({
      success: true,
      routing: {
        target: 'agent-reviewer',
      },
    });
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        prompt: 'Check the new validation path.',
        commandMode: 'prompt',
        targetAgentId: 'agent-reviewer',
        isMeta: true,
        origin: { kind: 'coordinator' },
      }),
    ]);
  });

  // 【補足】タスクレジストリに無い（停止済みで永続化された）エージェントを探すとき、
  // worktree のルートではなく元プロジェクト（'/tmp/project'）側のトランスクリプトパスを基準に
  // タスク記録を読むことを検証する。worktree 内で動いているセッションでも、記録は元プロジェクトに保存されるため。
  it('looks up a persisted background agent from the source project in a worktree', async () => {
    const runtime = makeRuntime();
    vi.mocked(readAgentTaskRecord).mockResolvedValueOnce({
      taskId: 'task-reviewer',
      sessionId: 'session-root',
      agentId: 'agent-reviewer',
      agentType: 'Reviewer',
      description: 'Review the implementation',
      teamName: 'different-team',
      status: 'completed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];

    await executeSendMessage({
      tool,
      agentLoopContext: runtime.agentLoopContext,
      input: {
        to: 'agent-reviewer',
        message: 'Check the final result.',
        summary: 'Check final result',
      },
    });

    expect(readAgentTaskRecord).toHaveBeenCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/tmp/project',
          'session-root',
        ),
      },
      'session-root',
      'agent-reviewer',
    );
  });

  // 【補足】チームメイト（architect）からメイン（'main'）宛てに送ると、
  //   - メインエージェントのキューに <agent-message from="architect"> で包んで積まれる
  //   - origin は peer（チームメイト由来）で、送り手のタスク ID・本文が含まれる
  //   - 表示用の要約・色（名簿の red）が付く
  //   - リーダーの受信箱には未読として残らない（キュー経由で配送済みのため二重配送を防ぐ）
  //   - 戻り値に wake（相手を起こした結果）は含まれない
  // ことを検証する。'session-session-' はテスト用に明示指定しているチーム名。
  it('delivers a teammate message to main without leaving it unread', async () => {
    const runtime = makeRuntime();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
        color: 'red',
      },
    });
    const teammateContext = {
      ...runtime.agentLoopContext,
      agentId: 'agent-architect',
    } as AgentLoopContext;
    runtime.taskRegistry.register(
      makeAgentTask({
        id: 'a-agent-architect',
        type: 'in_process_teammate',
        agentId: 'agent-architect',
        agentName: 'architect',
        taskId: 'task-architect',
      }),
    );
    const tool = createAgentTeamTools({
      config: runtime.config,
      teamName: 'session-session-',
      senderName: 'architect',
      agentLoopContext: teammateContext,
    })[0];

    const result = await executeSendMessage({
      tool,
      agentLoopContext: teammateContext,
      input: {
        to: 'main',
        message: 'The review is complete.',
        summary: 'Review completed',
      },
    });

    expect(result.toolUseResult).toMatchObject({
      success: true,
      message: "Message queued for the main conversation's next turn.",
    });
    expect(result.llmContent).toBe(
      JSON.stringify({
        success: true,
        message: "Message queued for the main conversation's next turn.",
      }),
    );
    expect(result.toolUseResult).not.toHaveProperty('wake');
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'prompt',
        isMeta: true,
        origin: {
          kind: 'peer',
          from: 'architect',
          senderTaskId: 'task-architect',
          name: 'architect',
          body: 'The review is complete.',
        },
        displaySummary: 'Review completed',
        displayColor: 'red',
        prompt:
          '<agent-message from="architect">\nThe review is complete.\n</agent-message>',
      }),
    ]);
    await expect(
      readTeamInbox({
        teamName: 'session-session-',
        memberName: 'team-lead',
        unreadOnly: true,
      }),
    ).resolves.toEqual([]);
  });

  // 【補足】チームメイト同士（architect → reviewer）の送信で、
  //   - reviewer の受信箱に送り手の色・要約付きでメッセージが書き込まれる
  //   - 戻り値に受信箱のメッセージ ID（msg_id）と、送り手/宛先の色を含むルーティング情報が入る
  //   - モデルに返す llmContent は toolUseResult を JSON 化したものと一致する
  // ことを検証する。reviewer のコントローラーを登録しておき「実行中なので起こすだけ」の経路を通す。
  it('returns the mailbox message ID and sender color for teammate delivery', async () => {
    const runtime = makeRuntime();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
        color: 'red',
      },
    });
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'reviewer',
        agentId: 'agent-reviewer',
        taskId: 'task-reviewer',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
        color: 'blue',
      },
    });
    const unregisterController = registerTeammateController('agent-reviewer');
    const teammateContext = {
      ...runtime.agentLoopContext,
      agentId: 'agent-architect',
    } as AgentLoopContext;
    const tool = createAgentTeamTools({
      config: runtime.config,
      teamName: 'session-session-',
      senderName: 'architect',
      agentLoopContext: teammateContext,
    })[0];

    try {
      const result = await executeSendMessage({
        tool,
        agentLoopContext: teammateContext,
        input: {
          to: 'reviewer',
          message: 'Please inspect the API.',
          summary: 'Inspect API contract',
        },
      });
      const inbox = await readTeamInbox({
        teamName: 'session-session-',
        memberName: 'reviewer',
        unreadOnly: true,
      });

      expect(inbox).toEqual([
        expect.objectContaining({
          from: 'architect',
          color: 'red',
          summary: 'Inspect API contract',
        }),
      ]);
      expect(result.toolUseResult).toMatchObject({
        msg_id: inbox[0]?.id,
        routing: {
          sender: 'architect',
          senderColor: 'red',
          target: '@reviewer',
          targetColor: 'blue',
        },
      });
      expect(result.llmContent).toBe(JSON.stringify(result.toolUseResult));
    } finally {
      unregisterController();
    }
  });

  // 【補足】チームに属さない通常のバックグラウンドエージェントは、シャットダウン要求などの
  // 構造化プロトコルメッセージを送れないことを検証する（失敗が返り、キューにも何も積まれない）。
  // 任意のエージェントがチームメイトを停止できてしまうのを防ぐ権限チェック。
  it('rejects structured team protocol from an ordinary background agent', async () => {
    const runtime = makeRuntime();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
      },
    });
    const backgroundAgentContext = {
      ...runtime.agentLoopContext,
      agentId: 'agent-reviewer',
    } as AgentLoopContext;
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: backgroundAgentContext,
    })[0];

    const result = await executeSendMessage({
      tool,
      agentLoopContext: backgroundAgentContext,
      input: {
        to: 'architect',
        message: {
          type: 'shutdown_request',
          reason: 'Stop now',
        },
      },
    });

    expect(result.toolUseResult).toMatchObject({
      success: false,
      from: 'agent-reviewer',
      to: 'architect',
    });
    expect(result.llmContent).toContain(
      'Structured team protocol messages can only be sent by teammates.',
    );
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  // 【補足】シャットダウン要求を送ると、
  //   - 戻り値に `shutdown-<数字>@<宛先名>` 形式の request_id が入る
  //   - 宛先の受信箱に JSON 形式のプロトコルメッセージが書き込まれる
  //   - JSON 内のキーはモデルに見せる形式の camelCase の requestId で、snake_case の request_id ではない
  // ことを検証する。受け手のチームメイトはこの requestId を使って shutdown_response で応答する。
  it('delivers a shutdown request with the model-visible protocol fields', async () => {
    const runtime = makeRuntime();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
      },
    });
    runtime.taskRegistry.register(
      makeAgentTask({
        id: 'a-agent-architect',
        type: 'in_process_teammate',
        agentId: 'agent-architect',
        agentName: 'architect',
        taskId: 'task-architect',
      }),
    );
    const tool = createAgentTeamTools({
      config: runtime.config,
      teamName: 'session-session-',
      agentLoopContext: runtime.agentLoopContext,
    })[0];
    const unregisterController = registerTeammateController('agent-architect');

    try {
      const result = await executeSendMessage({
        tool,
        agentLoopContext: runtime.agentLoopContext,
        input: {
          to: 'architect',
          message: {
            type: 'shutdown_request',
            reason: 'The work is complete.',
          },
        },
      });

      expect(result.toolUseResult).toMatchObject({
        success: true,
        request_id: expect.stringMatching(/^shutdown-\d+@architect$/),
      });
      const inbox = await readTeamInbox({
        teamName: 'session-session-',
        memberName: 'architect',
        unreadOnly: true,
      });
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.text).toContain('"type":"shutdown_request"');
      expect(inbox[0]?.text).toContain(
        `"requestId":"${(result.toolUseResult as { request_id: string }).request_id}"`,
      );
      expect(inbox[0]?.text).not.toContain('"request_id"');
    } finally {
      unregisterController();
    }
  });

  // 【補足】名簿上 stopped（停止済み）のメンバーにはメッセージを配送せず、
  // "No agent named 'architect' is reachable" というエラーを返すことを検証する。
  // 【推測】このツールは teamName を指定していないため、セッション ID 'session-root' から導出される
  // 別のチーム名が使われ、名簿の検索自体でも architect は見つからない。
  it('does not route a message to a stopped roster member', async () => {
    const runtime = makeRuntime();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'stopped',
      },
    });
    const tool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];

    const result = await executeSendMessage({
      tool,
      agentLoopContext: runtime.agentLoopContext,
      input: {
        to: 'architect',
        message: 'Continue working.',
        summary: 'Continue previous work',
      },
    });

    expect(result.toolUseResult).toMatchObject({
      success: false,
      from: 'team-lead',
      to: 'architect',
    });
    expect(result.llmContent).toContain(
      "No agent named 'architect' is reachable",
    );
  });

  // 【補足】チームメイトがシャットダウン要求を承認（shutdown_response, approve: true）したときの一連の処理を検証する:
  //   1. 戻り値は「承認した・リーダーへ確認を送った・終了する」旨のメッセージと request_id
  //   2. メインエージェントのキューに shutdown_approved のプロトコルメッセージ
  //      （requestId・paneId・backendType: in-process を含む）が積まれる
  //   3. チームメイトの AbortController が理由 'shutdown-approved' で中断される（＝実行ループが止まる）
  //   4. タスクレジストリ上のタスクが killed・通知済みになる
  //   5. SDK 向けに「バックグラウンドタスク一覧の変化」「タスク更新」「タスク停止通知」のイベントが出る
  //   6. 名簿からチームメイトが削除され、リーダーだけが残る
  //   7. 以後そのチームメイトへ送ろうとしても失敗する
  it('removes a teammate from the roster after shutdown approval', async () => {
    const runtime = makeRuntime();
    const abortController = new AbortController();
    await upsertAgentTeamMember({
      teamName: 'session-session-',
      leadSessionId: 'session-root',
      member: {
        name: 'architect',
        agentId: 'agent-architect',
        taskId: 'task-architect',
        agentType: 'Reviewer',
        sessionId: 'session-root',
        status: 'running',
      },
    });
    const teammateContext = {
      ...runtime.agentLoopContext,
      agentId: 'agent-architect',
    } as AgentLoopContext;
    runtime.taskRegistry.register(
      makeAgentTask({
        id: 'a-agent-architect',
        type: 'in_process_teammate',
        agentId: 'agent-architect',
        agentName: 'architect',
        taskId: 'agent-architect',
        teamName: 'session-session-',
        abortController,
      }),
    );
    const teammateTool = createAgentTeamTools({
      config: runtime.config,
      teamName: 'session-session-',
      senderName: 'architect',
      agentLoopContext: teammateContext,
    })[0];

    const approval = await executeSendMessage({
      tool: teammateTool,
      agentLoopContext: teammateContext,
      input: {
        to: 'team-lead',
        message: {
          type: 'shutdown_response',
          request_id: 'shutdown-1',
          approve: true,
        },
        summary: 'Approving shutdown request',
      },
    });

    expect(approval.toolUseResult).toEqual({
      success: true,
      message:
        'Shutdown approved. Sent confirmation to team-lead. Agent architect is now exiting.',
      request_id: 'shutdown-1',
    });
    expect(approval.llmContent).toBe(JSON.stringify(approval.toolUseResult));
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'prompt',
        isMeta: true,
        origin: expect.objectContaining({
          kind: 'peer',
          from: 'architect',
        }),
        prompt: expect.stringContaining('"type":"shutdown_approved"'),
      }),
    ]);
    expect(getCommandQueueSnapshot()[0]?.prompt).toContain(
      '"requestId":"shutdown-1"',
    );
    expect(getCommandQueueSnapshot()[0]?.prompt).toContain(
      '"paneId":"in-process"',
    );
    expect(getCommandQueueSnapshot()[0]?.prompt).toContain(
      '"backendType":"in-process"',
    );
    expect(abortController.signal.aborted).toBe(true);
    expect(abortController.signal.reason).toBe('shutdown-approved');
    expect(runtime.taskRegistry.get('a-agent-architect')).toMatchObject({
      status: 'killed',
      notified: true,
    });
    expect(drainSubagentSdkEvents('session-root', () => true)).toEqual([
      expect.objectContaining({
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
      expect.objectContaining({
        subtype: 'task_updated',
        task_id: 'agent-architect',
        patch: expect.objectContaining({ status: 'killed' }),
      }),
      expect.objectContaining({
        subtype: 'task_notification',
        task_id: 'agent-architect',
        status: 'stopped',
        output_file: '',
        summary: 'Review the implementation',
      }),
    ]);
    expect(
      (await readAgentTeamConfig('session-session-'))?.members.map(
        (member) => member.name,
      ),
    ).toEqual(['team-lead']);

    // 【補足】ここからは手順 7 の確認。メイン側のツールから、退出済みの architect へ送ると失敗する。
    const mainTool = createAgentTeamTools({
      config: runtime.config,
      agentLoopContext: runtime.agentLoopContext,
    })[0];
    const followUp = await executeSendMessage({
      tool: mainTool,
      agentLoopContext: runtime.agentLoopContext,
      input: {
        to: 'architect',
        message: 'Continue working.',
        summary: 'Continue previous work',
      },
    });

    expect(followUp.toolUseResult).toMatchObject({
      success: false,
      from: 'team-lead',
      to: 'architect',
    });
  });
});
