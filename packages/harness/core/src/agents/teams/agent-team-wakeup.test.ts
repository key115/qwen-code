/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-wakeup.ts の wakeTeamMemberIfIdle()（停止中のチームメイトに
// メッセージが届いたとき、そのチームメイトをトランスクリプトから再開させて起こす処理）のテスト。
// 検証の観点:
//   - アイドル（idle）のメンバーは 1 回だけ再開され、終了後に idle に戻り、リーダーへアイドル通知が届く
//   - 受信箱に別業務のメッセージが複数あれば、業務ごとに別々の実行として再開する
//   - running / stopped のメンバーは起こさない（allowStaleRunning のときは「放置された running」を起こす）
//   - worktree 内で動いていても、トランスクリプトは元プロジェクト側から読む
// 名簿・受信箱は一時ディレクトリ上の実ファイルを使い、エージェント実行（LLM 呼び出し）と
// トランスクリプト読み込みだけをモックしている。
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { sendTeamMessage } from './agent-team-runtime.js';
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
import { _resetConfigHomeDirCache } from '../../utils/paths.js';
import { IN_PROCESS_TEAMMATE_TASK_TYPE } from './agent-teams-feature.js';
import {
  readAgentTeamConfig,
  upsertAgentTeamMember,
} from './agent-team-runtime.js';
import { wakeTeamMemberIfIdle } from './agent-team-wakeup.js';
import { runLocalAgentInvocation } from '../local-agent-runner.js';
import { AgentTerminateMode } from '../types.js';
import { readSubagentTranscript } from '../../services/subagent-transcript.js';

// 【補足】エージェント実行をモックする。呼ばれると即座に onTaskRegistered（タスク登録完了）を通知し、
// 正常完了（terminateReason: GOAL）の結果を返す。
// teammateIdleSummary は「このチームメイトが最後に誰に何を送ったか」の要約で、
// リーダーへのアイドル通知に含まれることを後のテストで確認する。
vi.mock('../local-agent-runner.js', () => ({
  runLocalAgentInvocation: vi.fn(async (params: {
    onTaskRegistered?: (task: {
      taskId: string;
      agentId: string;
      outputPath: string;
      transcriptPath: string;
    }) => void;
  }) => {
    params.onTaskRegistered?.({
      taskId: 'task-frontend',
      agentId: 'agent-frontend',
      outputPath: '/tmp/output',
      transcriptPath: '/tmp/transcript.jsonl',
    });
    return {
      taskId: 'task-frontend',
      agentId: 'agent-frontend',
      finalResult: 'Continued work.',
      terminateReason: AgentTerminateMode.GOAL,
      outputPath: '/tmp/output',
      totalTokens: 10,
      toolCalls: 1,
      durationMs: 20,
      teammateIdleSummary: '[to main] Continued work',
      toolResult: {
        llmContent: 'Continued work.',
        returnDisplay: 'Continued work.',
      },
    };
  }),
}));

// 【補足】サブエージェントのトランスクリプト読み込みをモックし、既定では null（記録なし）を返す。
// 呼び出し時の引数（どのパスから読むか）を検証するためにスパイとして使う。
vi.mock('../../services/subagent-transcript.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/subagent-transcript.js')>()),
  readSubagentTranscript: vi.fn(async () => null),
}));

// 【補足】エージェントレジストリが返すエージェント定義（ローカル定義）のスタブ。
const localDefinition = {
  kind: 'local',
  name: 'Reviewer',
  description: 'Review code',
  prompt: 'Review code',
  color: 'blue',
};

// 【補足】wakeTeamMemberIfIdle に渡すエージェントループ文脈を作る。
// プロジェクトルートは worktree 配下だが、セッション成果物のルートは '/workspace/apps'（元プロジェクト）。
// 現在のモデル（getActiveModel）は 'ultimate' で、メンバーの resolvedModel 'auto' と異なる値にしてあり、
// 再開時に親の現在モデルではなくメンバー自身のモデルが使われることを確かめられる。
function makeContext(definition: unknown = localDefinition): AgentLoopContext {
  return {
    config: {
      getSessionId: () => 'leader-session',
      getProjectRoot: () => '/workspace/.qwen/worktrees/leader/apps',
      getSessionArtifactProjectRoot: () => '/workspace/apps',
      getActiveSessionTranscriptPath(this: Config): string {
        return getSessionTranscriptPath(this.getSessionArtifactProjectRoot(), this.getSessionId());
      },
      getActiveModel: () => 'ultimate',
      getModel: () => 'ultimate',
      getAgentRegistry: () => ({
        getDefinition: () => definition,
      }),
    } as unknown as Config,
  } as AgentLoopContext;
}

describe('agent-team-wakeup', () => {
  let tempDir: string;

  // 【補足】一時ディレクトリを設定ディレクトリにし、モックの呼び出し履歴とコマンドキューをクリアする。
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'test-agent-team-wakeup-'));
    vi.stubEnv(ENV_CONFIG_DIR, tempDir);
    _resetConfigHomeDirCache();
    vi.mocked(runLocalAgentInvocation).mockClear();
    vi.mocked(readSubagentTranscript).mockClear();
    clearCommandQueue();
  });

  // 【補足】コマンドキュー・環境変数・パスキャッシュを元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    clearCommandQueue();
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】受信箱に異なる業務（businessInfo）のメッセージが 2 件あるとき、
  // 1 回の起床で両方をまとめて処理するのではなく、業務ごとに別々の実行（2 回の runLocalAgentInvocation）に
  // 分けて再開することを検証する。
  //   1. 1 回目の実行は 1 件目の業務・カスタムコンテキストで起動する
  //   2. 実行終了後、まだ未読が残っているので自分自身を再度起こし、2 件目の業務で起動する
  // 呼び出し元から渡した customContext（tenant: 'caller'）ではなく、各メッセージ自身のものが優先される。
  // 業務やテナントが混ざると、別の依頼の情報が 1 つのプロンプトに入ってしまうため。
  // 最後に、すべて終わったらメンバーの状態が idle に戻ることを vi.waitFor（条件が満たされるまで再試行）で待つ。
  it('resumes separate inbox businesses in separate executions', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        resolvedModel: 'auto',
        sessionId: 'leader-session',
        status: 'idle',
      },
    });
    const businesses = [
      { version: '1', id: 'first-turn', model_key: 'auto' },
      { version: '1', id: 'second-turn', model_key: 'ultimate' },
    ];
    const contexts = [{ tenant: 'first' }, { tenant: 'second' }];
    for (const [index, businessInfo] of businesses.entries()) {
      await sendTeamMessage({
        teamName: 'session-abcdef12',
        from: 'team-lead',
        to: 'frontend',
        text: businessInfo.id,
        businessInfo,
        customContext: contexts[index],
      });
    }
    await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'continue',
      customContext: { tenant: 'caller' },
    });
    await vi.waitFor(() =>
      expect(runLocalAgentInvocation).toHaveBeenCalledTimes(2),
    );
    expect(
      vi
        .mocked(runLocalAgentInvocation)
        .mock.calls.map(([params]) => params.parentBusinessInfo),
    ).toEqual(businesses);
    expect(
      vi
        .mocked(runLocalAgentInvocation)
        .mock.calls.map(([params]) => params.customContext),
    ).toEqual(contexts);
    await vi.waitFor(async () =>
      expect(
        (await readAgentTeamConfig('session-abcdef12'))?.members.find(
          (member) => member.name === 'frontend',
        )?.status,
      ).toBe('idle'),
    );
  });

  // 【補足】アイドルのメンバーを起こす基本ケース。確認ポイント:
  //   - 戻り値: woken: true と、再開したエージェント・タスク・出力パス
  //   - 実行引数: 元の作業ディレクトリ（cwd）・メンバー自身のモデル（auto）・トランスクリプトからの再開・
  //     チームメイト用のタスク種別・SDK へのタスク完了通知はしない・アイドル時にタスクを残す など
  //   - 実行終了後、名簿上のメンバー状態が idle に戻る
  //   - リーダー（メイン）のキューに、peer 由来のアイドル通知（要約 "[to main] Continued work" 入り）が積まれる
  it('starts one local teammate run after claiming an idle member', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        resolvedModel: 'auto',
        sessionId: 'leader-session',
        status: 'idle',
        cwd: '/tmp/team-work',
      },
    });

    const result = await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'Please continue.',
      parentToolUseId: 'toolu-send-message',
      customContext: { tenant: 'wakeup' },
    });

    expect(result).toEqual({
      woken: true,
      agentId: 'agent-frontend',
      taskId: 'task-frontend',
      outputPath: '/tmp/output',
    });
    expect(runLocalAgentInvocation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        definition: localDefinition,
        agentArgs: {
          query: expect.stringContaining('Please continue.'),
        },
        invocationName: 'frontend',
        teamName: 'session-abcdef12',
        cwdOverride: '/tmp/team-work',
        modelOverride: 'auto',
        parentToolUseId: 'toolu-send-message',
        customContext: { tenant: 'wakeup' },
        agentId: 'agent-frontend',
        resumeFromTranscript: true,
        taskType: IN_PROCESS_TEAMMATE_TASK_TYPE,
        emitSdkTaskNotification: false,
        preserveTaskOnTeammateIdle: true,
        onTaskRegistered: expect.any(Function),
      }));
    await vi.waitFor(async () => {
      expect(await readAgentTeamConfig('session-abcdef12')).toMatchObject({
        members: expect.arrayContaining([
          expect.objectContaining({
            name: 'frontend',
            status: 'idle',
          }),
        ]),
      });
    });
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'prompt',
        origin: expect.objectContaining({
          kind: 'peer',
          from: 'frontend',
        }),
        prompt: expect.stringContaining(
          '"summary":"[to main] Continued work"',
        ),
      }),
    ]);
  });

  // 【補足】名簿上 running のメンバーは（allowStaleRunning なしでは）起こさず、
  // already_running を返すことを検証する。実行中のループが自分で受信箱を読むので、二重起動は不要かつ有害。
  it('does not wake a teammate that is already running', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        resolvedModel: 'auto',
        sessionId: 'leader-session',
        status: 'running',
      },
    });

    const result = await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'Please continue.',
    });

    expect(result).toEqual({
      woken: false,
      reason: 'already_running',
    });
    expect(runLocalAgentInvocation).not.toHaveBeenCalled();
  });

  // 【補足】stopped（シャットダウン済みなど）のメンバーは、allowStaleRunning: true でも起こさず、
  // member_not_found を返して名簿の状態も stopped のまま変えないことを検証する。
  // 明示的に止めたチームメイトがメッセージ 1 通で勝手に復活しないようにするため。
  it('does not wake a stopped teammate', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        sessionId: 'leader-session',
        status: 'stopped',
      },
    });

    const result = await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'Please continue.',
      allowStaleRunning: true,
    });

    expect(result).toEqual({
      woken: false,
      reason: 'member_not_found',
    });
    expect(runLocalAgentInvocation).not.toHaveBeenCalled();
    expect(await readAgentTeamConfig('session-abcdef12')).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({
          name: 'frontend',
          status: 'stopped',
        }),
      ]),
    });
  });

  // 【補足】セッション再開（resume）後などで、名簿上は running のままだが実際にはプロセス内に
  // コントローラー（実行ループ）が無い「古い running」のメンバーを、allowStaleRunning: true で再開できることを検証する。
  // これが無いと、前回のセッションで実行中だったチームメイトに二度とメッセージを届けられなくなる。
  it('resumes a persisted running teammate when no local controller exists', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        resolvedModel: 'auto',
        sessionId: 'leader-session',
        status: 'running',
      },
    });

    const result = await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'Continue after session resume.',
      allowStaleRunning: true,
    });

    expect(result.woken).toBe(true);
    expect(runLocalAgentInvocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentId: 'agent-frontend',
        modelOverride: 'auto',
        resumeFromTranscript: true,
        preserveTaskOnTeammateIdle: true,
      }),
    );
    await vi.waitFor(async () => {
      expect(await readAgentTeamConfig('session-abcdef12')).toMatchObject({
        members: expect.arrayContaining([
          expect.objectContaining({
            name: 'frontend',
            status: 'idle',
          }),
        ]),
      });
    });
  });

  // 【補足】アイドル通知の要約を作るためのトランスクリプト読み込みが、worktree のルートではなく
  // 元プロジェクト（'/workspace/apps'）のセッション・トランスクリプトパスを基準に行われることを検証する。
  // トランスクリプトは元プロジェクト側に保存されるため、worktree 側を見ると見つからない。
  // 読み込みは実行終了後に非同期で行われるので vi.waitFor で呼び出しを待つ。
  it('reads an idle teammate transcript from the source project in a worktree', async () => {
    await upsertAgentTeamMember({
      teamName: 'session-abcdef12',
      leadSessionId: 'leader-session',
      member: {
        name: 'frontend',
        agentId: 'agent-frontend',
        taskId: 'task-frontend',
        agentType: 'Reviewer',
        sessionId: 'leader-session',
        status: 'idle',
      },
    });

    await wakeTeamMemberIfIdle({
      context: makeContext(),
      teamName: 'session-abcdef12',
      memberName: 'frontend',
      senderName: 'team-lead',
      message: 'Please summarize the completed work.',
    });

    await vi.waitFor(() => {
      expect(readSubagentTranscript).toHaveBeenCalledWith(
        { sessionTranscriptPath: getSessionTranscriptPath('/workspace/apps', 'leader-session') },
        'leader-session',
        'agent-frontend',
      );
    });
  });
});
