/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 停止（アイドル）中のサブエージェントを新しいメッセージで「起こす（wake）」とき、
// 最初に解決されたモデル（B）と同じ会話記録（transcript）で再開されることを確かめる結合テスト。
// 偽物はモデルサーバーだけ（test-utils/provider-http-fixture.ts のローカル HTTP サーバー）で、
// エージェント定義の読み込み・実行・タスク記録/トランスクリプトの永続化は本番実装が動く。
// 2 つの起床経路を検証する:
//   - 'agent'   : バックグラウンドエージェントにメッセージを送って再開（teams/agent-message-delivery.ts）
//   - 'teammate': エージェントチームのメンバーにチームメッセージを送って起こす（teams/agent-team-wakeup.ts）
// 'E12' はテストシナリオの識別番号【推測】で、会話内容の目印（マーカー文字列）にも使われている。
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createProviderHttpFixture } from '../test-utils/provider-http-fixture.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ReadFileTool } from '../tools/read-file.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import type { AgentUnifiedTask } from '../tasks/unified-task.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { clearCommandQueue } from '../services/messageQueueManager.js';
import {
  getSubagentArtifactContext,
  readSubagentTranscript,
} from '../services/subagent-transcript.js';
import { readAgentTaskRecord } from './agent-task-runtime.js';
import { AgentRegistry } from './registry/agentRegistry.js';
import {
  parseAgentMarkdown,
  markdownToAgentDefinition,
} from './registry/agentLoader.js';
import { runLocalAgentInvocation } from './local-agent-runner.js';
import { resumeBackgroundAgentWithMessage } from './teams/agent-message-delivery.js';
import { wakeTeamMemberIfIdle } from './teams/agent-team-wakeup.js';
import {
  readAgentTeamConfig,
  upsertAgentTeamMember,
  sendTeamMessage,
} from './teams/agent-team-runtime.js';
import { AgentTerminateMode } from './types.js';
import { disposeSessionEventQueue } from './subagent-sdk-events.js';

it.each(['agent', 'teammate'] as const)(
  'E12: %s wakes with persisted B and the same transcript while the session uses A',
  async (kind) => {
    // 【補足】第 2 引数 true でセッション永続化を有効にする（タスク記録・トランスクリプトをディスクに書くため）。
    // メインモデルは model-a。manager.select をスパイしてモデル選択の上書き指定の有無を記録する。
    const fixture = await createProviderHttpFixture(undefined, true);
    const { config, manager, dir, requests } = fixture;
    const registry = new AgentRegistry(config);
    const tools = new ToolRegistry(config);
    tools.registerTool(new ReadFileTool(config));
    const tasks = new TaskRegistry();
    config.taskRegistry = tasks;
    const select = vi.spyOn(manager, 'select');
    vi.spyOn(config, 'getAgentRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(tools);
    const context = {
      config,
      toolRegistry: tools,
      taskRegistry: tasks,
      agentDepth: 0,
      promptId: 'wake-prompt',
    } as AgentLoopContext;
    try {
      // 【補足】手順 1: model: fixture/model-b を指定した Markdown 形式のエージェント定義を書き出し、
      // 解析してレジストリに登録する（ファイルベースのカスタムエージェントと同じ経路）。
      const file = join(dir, 'wake-probe.md');
      await writeFile(
        file,
        '---\nname: wake-probe\ndescription: Wake probe\nmodel: fixture/model-b\n---\nReply with the marker.\n',
      );
      const [parsed] = await parseAgentMarkdown(file);
      const registration = await registry.registerSdkAgents([
        markdownToAgentDefinition(parsed, { filePath: file }),
      ]);
      expect(registration.failed).toEqual([]);
      const definition = registry.getDefinition('wake-probe')!;
      expect(definition.kind).toBe('local');
      // 【補足】手順 2: 初回実行。定義どおり model-b でリクエストされ、上書き指定なしで選択されること、
      // 解決済みモデル（resolvedModel）がタスク記録に保存され、トランスクリプトに初回の問い合わせ
      // （E12_ORIGINAL_HISTORY）が残ることを確認する。completionBehavior: 'silent' は完了通知を親へ送らない指定。
      const first = await runLocalAgentInvocation({
        definition,
        context,
        agentArgs: { query: 'E12_ORIGINAL_HISTORY' },
        signal: new AbortController().signal,
        description: 'Wake probe',
        completionBehavior: 'silent',
        emitSdkSideEvents: false,
      });
      expect(first.terminateReason).toBe(AgentTerminateMode.GOAL);
      expect(requests.map((r) => r.model)).toEqual(['model-b']);
      expect(select.mock.calls[0][0].overrideSelection).toBeUndefined();
      const saved = await readAgentTaskRecord(
        getSubagentArtifactContext(config),
        config.getSessionId(),
        first.taskId,
      );
      expect(saved).toMatchObject({
        agentId: first.agentId,
        resolvedModel: 'fixture/model-b',
      });
      const before = await readSubagentTranscript(
        getSubagentArtifactContext(config),
        config.getSessionId(),
        first.agentId,
      );
      expect(JSON.stringify(before)).toContain('E12_ORIGINAL_HISTORY');

      // Change the current definition as well as the session anchor: B must
      // come from the saved task/member, not a second read of the same file.
      //
      // 日本語
      // 現在のエージェント定義とセッションの基準モデル（メインモデル）の両方を A に変える。
      // 再開時の B は、同じ定義ファイルを読み直した結果ではなく、保存済みのタスク/メンバー情報から取得されなければならない。
      // 【補足】手順 3: 定義を model-a に再登録し、メインモデルも model-a にした状態で起こす。
      // それでも model-b で再開されれば、「起動時に解決したモデルを保存して使い続ける」ことが証明できる。
      // （再開のたびにモデルが変わると、会話途中でモデルが切り替わり挙動が不安定になるため。）
      await registry.registerSdkAgents([
        { ...definition, modelConfig: { model: 'fixture/model-a' } },
      ]);
      manager.setMainModel((await manager.getModel('fixture/model-a'))!, false);
      if (kind === 'agent') {
        // 【補足】'agent' 経路: タスクレジストリの 'a-<agentId>' タスクにメッセージを送って再開する。
        // 同じ agentId のまま新しい taskId で実行され、完了まで待つ（vi.waitFor は条件が満たされるまで再試行する）。
        const recipient = tasks.get(`a-${first.agentId}`) as AgentUnifiedTask;
        expect(recipient.resolvedModel).toBe('fixture/model-b');
        const wake = await resumeBackgroundAgentWithMessage({
          context,
          recipient,
          message: 'E12_WAKE_MESSAGE',
          origin: { kind: 'human' },
        });
        expect(wake.agentId).toBe(first.agentId);
        expect(wake.taskId).not.toBe(first.taskId);
        await vi.waitFor(() =>
          expect(tasks.get(`a-${first.agentId}`)?.status).toBe('completed'),
        );
      } else {
        // 【補足】'teammate' 経路: チーム 'wake-team' にアイドル状態のメンバー 'worker'（保存済みモデル B 付き）を登録し、
        // リーダーからメッセージを送ってから wakeTeamMemberIfIdle で起こす。処理後にメンバーが再び idle に戻るまで待つ。
        await upsertAgentTeamMember({
          teamName: 'wake-team',
          leadSessionId: config.getSessionId(),
          member: {
            name: 'worker',
            agentId: first.agentId,
            taskId: first.taskId,
            agentType: definition.name,
            resolvedModel: saved!.resolvedModel,
            sessionId: config.getSessionId(),
            status: 'idle',
          },
        });
        await sendTeamMessage({
          teamName: 'wake-team',
          from: 'team-lead',
          to: 'worker',
          text: 'E12_WAKE_MESSAGE',
        });
        const wake = await wakeTeamMemberIfIdle({
          context,
          teamName: 'wake-team',
          memberName: 'worker',
          senderName: 'team-lead',
          message: 'E12_WAKE_MESSAGE',
        });
        expect(wake).toMatchObject({ woken: true, agentId: first.agentId });
        expect(wake.taskId).not.toBe(first.taskId);
        await vi.waitFor(async () => {
          expect(
            (await readAgentTeamConfig('wake-team'))?.members.find(
              (member) => member.name === 'worker',
            )?.status,
          ).toBe('idle');
        });
      }
      // 【補足】手順 4: 共通の検証。
      //   - 2 回のリクエストがどちらも model-b で、2 回目も上書き指定なしで選択されている
      //   - 2 回目のリクエストに、初回の問い合わせ・初回の応答（PROVIDER_HTTP_OK）・起床メッセージがすべて含まれる
      //     （＝同じ会話履歴の続きとして再開している）
      //   - トランスクリプトが同じファイルに追記されて長くなっている
      //   - タスクの resolvedModel は B のまま、メインモデルは A のまま（相互に影響しない）
      expect(requests.map((r) => r.model)).toEqual(['model-b', 'model-b']);
      expect(select.mock.calls).toHaveLength(2);
      expect(select.mock.calls[1][0].overrideSelection).toBeUndefined();
      expect(JSON.stringify(requests[1].messages)).toContain(
        'E12_ORIGINAL_HISTORY',
      );
      expect(JSON.stringify(requests[1].messages)).toContain(
        'PROVIDER_HTTP_OK',
      );
      expect(JSON.stringify(requests[1].messages)).toContain(
        'E12_WAKE_MESSAGE',
      );
      const after = await readSubagentTranscript(
        getSubagentArtifactContext(config),
        config.getSessionId(),
        first.agentId,
      );
      expect(after!.messages.length).toBeGreaterThan(before!.messages.length);
      expect(tasks.get(`a-${first.agentId}`)).toMatchObject({
        agentId: first.agentId,
        resolvedModel: 'fixture/model-b',
      });
      expect(manager.getMainModelKey()).toBe('fixture/model-a');
    } finally {
      // 【補足】コマンドキュー・イベントキュー・タスク・レジストリ・偽サーバーを必ず後始末する。
      clearCommandQueue();
      disposeSessionEventQueue(config.getSessionId());
      tasks.clear();
      registry.dispose();
      await fixture.dispose();
    }
  },
  30000,
);
