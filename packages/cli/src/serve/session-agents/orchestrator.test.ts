/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./orchestrator.ts の SessionAgentOrchestrator（チャットセッションに参加する
// エージェントの run を管理する中枢）の統合寄りの単体テスト。主な検証範囲:
// - @メンション → run のキューイング → アダプター実行 → 返信レコード（agent_message）の記録
// - 同時実行・合流（coalesce）・エージェント間連鎖の上限・トークン予算
// - 停止・再試行・デーモン再起動後の run の引き継ぎ、権限リクエストの中継
// - リモート Host（managed-host）へのリース（lease）による受け渡し、オフライン検出
// - session_send（エージェントからの投稿）のトークン認証と各種上限、スクワッド（リーダー＋メンバー）の進行
// 外部依存は差し替える: ACP 子プロセスは FakeBridge、各プログラムのアダプターは harness() 内の偽 runTurn、
// 永続化は一時ディレクトリ（Storage.setRuntimeBaseDir）上の本物のバインディングストアを使う。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkspaceAgent } from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import type {
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentPermissionPrompt,
  SessionAgentProgram,
  SessionAgentRunFrame,
  SessionSquad,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { ConversationRecordLike } from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';
import {
  readSessionAgents,
  updateSessionAgents,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import type { AgentAdapterContext } from './adapters/index.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH,
  MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH,
  MAX_EXTERNAL_RECORD_STEPS,
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
} from '../../acp-integration/session-external-record-params.js';
import { SessionAgentEventHub } from './events.js';
import {
  RECORD_RECOVERY_WATCH_MAX_MS,
  RECORD_WATCH_MAX_MS,
  SESSION_AGENT_HOST_REMOVED_ERROR,
  SESSION_AGENT_OFFLINE_ERROR,
  SESSION_AGENT_REPLY_NOT_RECORDED_ERROR,
  SESSION_AGENT_RESTARTED_ERROR,
  SESSION_AGENT_STOPPED_ERRORS,
  SessionAgentError,
  SessionAgentOrchestrator,
  UNREPORTED_TURN_TOKENS,
  resolveTurnPersona,
  type SessionAgentBridge,
  type SessionAgentOrchestratorOptions,
  type SessionAgentRecordWriter,
} from './orchestrator.js';

// 【補足】appendExternalRecord の第 2 引数の型を取り出す。`Parameters<F>` は関数型 F の引数のタプル型、
// `[1]` はその 2 番目。型を重複定義せず実装側の型に追従させるための TypeScript の書き方。
type RecordRequest = Parameters<
  SessionAgentRecordWriter['appendExternalRecord']
>[1];

// 【補足】テスト用のチャットセッション ID（UUID 形式である必要がある）と、別セッション（同時実行数の検証用）。
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

// 【補足】テスト用のエージェント定義（ロスター）。alice / bob はローカルで claude を実行する。
// carol は reviewer という定義（agentType）にリンクされ、リモート Host h1 上で実行される（managed-host）。
const alice: WorkspaceAgent = {
  id: 'ag_alice',
  name: 'alice',
  createdAt: 1,
  execution: { mode: 'local', provider: 'claude' },
};
const bob: WorkspaceAgent = {
  id: 'ag_bob',
  name: 'bob',
  createdAt: 1,
  execution: { mode: 'local', provider: 'claude' },
};
const carol: WorkspaceAgent = {
  id: 'ag_carol',
  name: 'carol',
  createdAt: 1,
  agentType: 'reviewer',
  instructions: 'Be terse.',
  execution: { mode: 'managed-host', hostIds: ['h1'], provider: 'claude' },
};

/**
 * The ACP child's side of `appendExternalRecord`: idempotent on recordKey,
 * and deferring writes while a main-model turn runs (`busy`).
 *
 * 日本語
 * `appendExternalRecord` の ACP 子プロセス側の偽物: recordKey について冪等であり、
 * メインモデルのターンが実行中（`busy`）の間は書き込みを保留（deferred）する。
 *
 * 【補足】本物の ACP 子プロセスはメインモデルの応答中にトランスクリプトへ割り込み書き込みできないため、
 * 書き込みを保留して後で書く。オーケストレーターはその「保留 → 後で記録」を扱えなければならない。
 * - records: トランスクリプトに書かれたレコード（loadRecords がこれを返す）。uuid は rec-1, rec-2, ... と採番。
 * - 同じ recordKey の 2 回目以降は既存の recordId を返す（created: false）＝再送しても二重記録されない。
 * - busy 中は held に積み、deferred: true を返す。land() で busy を解除して保留分を書き出す。
 */
class FakeBridge {
  records: ConversationRecordLike[] = [];
  busy = false;
  private next = 0;
  private readonly keys = new Map<string, string>();
  private held: RecordRequest[] = [];

  appendExternalRecord = vi.fn(
    async (sessionId: string, request: RecordRequest) => {
      const existing = this.keys.get(request.recordKey);
      if (existing) return { sessionId, recordId: existing, created: false };
      if (this.busy) {
        const first = !this.held.some(
          (held) => held.recordKey === request.recordKey,
        );
        if (first) this.held.push(request);
        return { sessionId, recordId: '', created: true, deferred: true };
      }
      return { sessionId, recordId: this.write(request), created: true };
    },
  );

  resumeSession = vi.fn(async () => ({}));

  /** The main-model turn settles: deferred records are written. （メインモデルのターンが決着する: 保留されていたレコードが書き込まれる） */
  land(): void {
    this.busy = false;
    for (const request of this.held.splice(0)) this.write(request);
  }

  private write(request: RecordRequest): string {
    const uuid = `rec-${++this.next}`;
    this.records.push({
      uuid,
      type: 'user',
      subtype: request.kind,
      systemPayload: request.payload,
    });
    this.keys.set(request.recordKey, uuid);
    return uuid;
  }
}

// 【補足】偽アダプターが受け付けた 1 ターン分の記録。テストは input（プロンプトや権限確認関数）を調べ、
// finish() で任意の結果を返してターンを完了させる。どのプログラム・コンテキストで呼ばれたかも残す。
interface Turn {
  program: SessionAgentProgram;
  context: AgentAdapterContext;
  input: AgentAdapterTurnInput;
  finish(result?: Partial<AgentAdapterTurnResult>): void;
}

let runtimeDir: string;
let projectRoot: string;
const created: SessionAgentOrchestrator[] = [];

// 【補足】各テストで一時ディレクトリを作り、バインディングファイルの保存先（ランタイムベースディレクトリ）に設定する。
// テスト間でファイルが混ざらないようにし、afterEach で全オーケストレーターを破棄してから削除する。
beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-orch-'));
  projectRoot = path.join(runtimeDir, 'project');
  Storage.setRuntimeBaseDir(runtimeDir);
  // The `session_send` server's command line names the CLI entry.
  // `session_send` サーバーのコマンドラインには CLI のエントリーポイントが入る。
  vi.stubEnv('QWEN_CLI_ENTRY', '/opt/qwen/cli.js');
});

afterEach(async () => {
  for (const orchestrator of created.splice(0)) await orchestrator.dispose();
  // Let cancelled turns finish their (now pointless) writes.
  // キャンセルされたターンに（もはや無意味な）書き込みを終えさせる。
  await new Promise((resolve) => setTimeout(resolve, 50));
  Storage.setRuntimeBaseDir(null);
  vi.unstubAllEnvs();
  await fs.rm(runtimeDir, {
    recursive: true,
    force: true,
    // A cancelled turn can land its last write while the tree is being
    // removed; retry instead of failing the test with ENOTEMPTY.
    // ディレクトリツリーの削除中に、キャンセルされたターンの最後の書き込みが届くことがある。
    // ENOTEMPTY でテストを失敗させず、再試行する。
    maxRetries: 3,
    retryDelay: 50,
  });
});

// 【補足】テスト用にオーケストレーターを組み立てるヘルパー。
// - bridge: FakeBridge（記録先）。hub: イベントハブ。'run' フレーム（run の進捗・状態の通知）を frames に集める。
// - getAdapter: どのプログラムでも偽アダプターを返す。runTurn は Promise を作って turns に積むだけで、
//   テストが finish() を呼ぶまで完了しない。abort されたら cancelled で解決する。
// - chainLimit: エージェント間連鎖の上限（既定 0 = 無効）。startTimers: false で定期 sweep を自動起動しない
//   （テストが明示的に sweep() を呼ぶ）。recordWatchMs: 記録の監視間隔を 5ms に短縮。
// - extra で任意のオプションを上書きできる。戻り値の lastFrame(runId) はその run の最新フレームを返す。
function harness(
  options: {
    roster?: WorkspaceAgent[];
    chainLimit?: number;
    extra?: Partial<SessionAgentOrchestratorOptions>;
  } = {},
) {
  const bridge = new FakeBridge();
  const hub = new SessionAgentEventHub(0);
  const frames: SessionAgentRunFrame[] = [];
  hub.subscribe((frame) => {
    if (frame.type === 'run') frames.push(frame);
  });
  const turns: Turn[] = [];
  const roster = options.roster ?? [alice, bob];
  const orchestrator = new SessionAgentOrchestrator({
    workspaceCwd: projectRoot,
    bridge: bridge as unknown as SessionAgentBridge,
    hub,
    chainLimit: () => options.chainLimit ?? 0,
    readAgents: async () => roster,
    loadRecords: async () => bridge.records,
    getAdapter: (program, context) => ({
      program,
      runTurn: (input) =>
        new Promise<AgentAdapterTurnResult>((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => resolve({ status: 'cancelled', outputText: '' }),
            { once: true },
          );
          turns.push({
            program,
            context,
            input,
            finish: (result = {}) =>
              resolve({ status: 'completed', outputText: '', ...result }),
          });
        }),
    }),
    startTimers: false,
    recordWatchMs: 5,
    ...options.extra,
  });
  created.push(orchestrator);
  /** The newest frame published for `runId`. （`runId` について発行された最新のフレーム） */
  const lastFrame = (runId: string) =>
    frames.filter((frame) => frame.runId === runId).at(-1);
  return { bridge, frames, lastFrame, turns, orchestrator };
}

// 【補足】ディスク上のバインディングファイル（run 一覧やエージェントごとの既読位置などの永続状態）を読む。
async function fileFor(sessionId = SESSION) {
  return readSessionAgents(projectRoot, sessionId);
}

// 【補足】resolveTurnPersona（claude / codex 等、子プロセスが自分でペルソナを解決しないターン向けの指示文を作る）の検証。
// 定義（agentType）がツール制限を持っていても claude / codex 側ではそれを強制できないため、
// 黙って制限なしで実行するのではなく、安全側に倒して（fail closed）拒否する。
describe('native role tool restrictions', () => {
  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest 相当）。%s にプログラム名が入る。
  // 許可ツールの限定（tools: ['read_file']）も、禁止ツールの指定（disallowedTools）も拒否されることを確認する。
  it.each(['claude', 'codex'] as const)(
    'refuses restrictive definitions for %s',
    async (program) => {
      for (const policy of [
        { tools: ['read_file'] },
        { tools: [], disallowedTools: ['write_file', 'mcp__private'] },
      ]) {
        await expect(
          resolveTurnPersona(carol, program, async () => ({
            systemPrompt: 'Review only.',
            ...policy,
          })),
        ).rejects.toThrow(
          `restricts tools, which the ${program} runtime cannot enforce`,
        );
      }
    },
  );

  // 【補足】制限なし（tools 未指定・空配列・'*'）なら claude / codex でも通り、指示文は「定義のプロンプト + 空行 +
  // エージェント自身の指示」になる。qwen は ACP 子プロセス側でツール制限を強制できるので、制限付きでも通る。
  it('preserves unrestricted native personas and Qwen role policies', async () => {
    for (const tools of [undefined, [], ['*']]) {
      await expect(
        resolveTurnPersona(carol, 'codex', async () => ({
          systemPrompt: 'Review only.',
          tools,
        })),
      ).resolves.toEqual({ instructions: 'Review only.\n\nBe terse.' });
    }
    await expect(
      resolveTurnPersona(carol, 'qwen', async () => ({
        systemPrompt: 'Review only.',
        tools: ['read_file'],
        disallowedTools: ['write_file'],
      })),
    ).resolves.toEqual({ instructions: 'Review only.\n\nBe terse.' });
  });
});

// 【補足】オーケストレーターの基本動作（メンション、合流、連鎖、停止、権限、リモート Host、再起動、session_send 等）。
describe('SessionAgentOrchestrator', () => {
  // 【補足】上記のツール制限拒否がメンション経由でも働くことの確認。アダプターは一度も呼ばれず（turns が空）、
  // run は failed かつ記録済み（recorded: true）で、エラー文に 'restricts tools' が含まれる。
  it.each(['claude', 'codex'] as const)(
    'records a restricted %s role refusal without invoking its adapter',
    async (provider) => {
      const { orchestrator, turns, lastFrame } = harness({
        roster: [
          {
            ...alice,
            agentType: 'reviewer',
            execution: { mode: 'local', provider },
          },
        ],
        extra: { loadDefinition: async () => ({ tools: ['read_file'] }) },
      });
      const { runs } = await orchestrator.mention(SESSION, {
        text: '@alice please review',
        clientMessageId: 'restricted-role',
      });
      await vi.waitFor(() =>
        expect(lastFrame(runs[0]!.runId)).toMatchObject({
          status: 'failed',
          recorded: true,
          error: expect.stringContaining('restricts tools'),
        }),
      );
      expect(turns).toHaveLength(0);
    },
  );

  // 【補足】最も基本的な流れの検証:
  // 1. mention() で人の投稿（agent_mention レコード rec-1）が記録され、alice の run が queued で返る。
  // 2. 偽アダプターに claude のターンが届き、プロンプトに投稿本文が含まれる。
  // 3. finish() で返信すると、agent_message レコード rec-2 が作者情報・トークン数付きで記録され、
  //    最新フレームが completed / recorded: true になる。
  // 4. ディスク上の run が completed になり、alice の既読位置（readThroughRecordId）が rec-1 まで進む。
  // 5. 実行中の run が無くなったのでスナップショットは空。
  // vi.waitFor は非同期処理が追いつくまでアサーションを繰り返し試す（ポーリング）。
  it('runs a mentioned agent and records its reply', async () => {
    const { orchestrator, bridge, turns, lastFrame } = harness();
    const result = await orchestrator.mention(SESSION, {
      text: '@alice please look',
      clientMessageId: 'm1',
    });
    expect(result.recordId).toBe('rec-1');
    expect(result.runs).toEqual([
      { runId: expect.any(String), agentId: 'ag_alice', status: 'queued' },
    ]);
    const runId = result.runs[0]!.runId;

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]!.program).toBe('claude');
    expect(turns[0]!.input.prompt).toContain('please look');
    turns[0]!.finish({ outputText: 'Looked. All good.', totalTokens: 12 });

    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'completed',
        recorded: true,
        recordId: 'rec-2',
      }),
    );
    expect(bridge.records[1]).toMatchObject({
      subtype: 'agent_message',
      systemPayload: {
        displayText: 'Looked. All good.',
        runId,
        status: 'completed',
        totalTokens: 12,
        author: { agentId: 'ag_alice', name: 'alice', runtimeId: 'local' },
      },
    });
    await vi.waitFor(async () => {
      const file = await fileFor();
      expect(file.runs).toMatchObject([{ id: runId, status: 'completed' }]);
      expect(file.bindings['ag_alice']?.readThroughRecordId).toBe('rec-1');
    });
    expect(await orchestrator.snapshot(SESSION)).toEqual([]);
  });

  // 【補足】合流（coalesce）の検証。alice の 1 件目が実行中に 2 件目・3 件目のメンションが来ると、
  // 2 件目で新しい queued run が作られ、3 件目はそれに合流する（同じ runId、待ち順位 1）。
  // 1 件目が終わると、合流した run のプロンプトには 'two' と 'three' の両方が含まれ、既に処理済みの 'one' は含まれない。
  // ディスク上の run の triggerRecordIds は ['rec-2', 'rec-3']。
  it('coalesces mentions that arrive while the agent is busy', async () => {
    const { orchestrator, turns } = harness();
    const first = await orchestrator.mention(SESSION, {
      text: '@alice one',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const second = await orchestrator.mention(SESSION, {
      text: '@alice two',
      clientMessageId: 'm2',
    });
    const third = await orchestrator.mention(SESSION, {
      text: '@alice three',
      clientMessageId: 'm3',
    });
    const queuedId = second.runs[0]!.runId;
    expect(queuedId).not.toBe(first.runs[0]!.runId);
    expect(third.runs[0]!.runId).toBe(queuedId);
    expect(
      (await orchestrator.snapshot(SESSION)).find(
        (frame) => frame.runId === queuedId,
      ),
    ).toMatchObject({ status: 'queued', queuePosition: 1 });

    turns[0]!.finish({ outputText: 'did one' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.input.prompt).toContain('two');
    expect(turns[1]!.input.prompt).toContain('three');
    expect(turns[1]!.input.prompt).not.toContain('@alice one');
    const file = await fileFor();
    expect(file.runs.find((run) => run.id === queuedId)).toMatchObject({
      triggerRecordIds: ['rec-2', 'rec-3'],
      status: 'running',
    });
  });

  // 【補足】エージェント間連鎖の上限（chainLimit: 1）の検証。人 → alice → （alice の返信の @bob）bob までは走るが、
  // bob の返信の @alice は上限に達するので新しい run を起こさない。bob の返信レコードには上限到達のエラー文が付き、
  // 20ms 待ってもターン数は 2 のまま。エージェント同士が延々と呼び合う無限ループを防ぐ仕組み。
  it('stops an agent-to-agent chain at the limit', async () => {
    const { orchestrator, bridge, turns } = harness({ chainLimit: 1 });
    await orchestrator.mention(SESSION, {
      text: '@alice start',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0]!.finish({ outputText: '@bob take over' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.context.agentId).toBe('ag_bob');
    turns[1]!.finish({ outputText: '@alice back to you' });

    await vi.waitFor(() =>
      expect(
        bridge.records.find(
          (record) =>
            (record.systemPayload as { author?: { agentId?: string } })?.author
              ?.agentId === 'ag_bob',
        )?.systemPayload,
      ).toMatchObject({
        status: 'completed',
        error: expect.stringContaining('Agent chain limit (1) reached'),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toHaveLength(2);
  });

  // 【補足】停止の検証。alice と bob が実行中、alice にもう 1 件 queued がある状態で:
  // - queued の run を cancel → cancelled。一度も始まっていないので recorded プロパティ自体が無い（記録は来ない）。
  // - 実行中の alice を cancel → cancelled かつ記録済み（中断した旨の返信レコードが残る）。
  // - stopAll → 残っている bob だけが止められ、その runId が返る。未知の runId の cancel は false。
  it('cancels one run, and stops all of a session', async () => {
    const { orchestrator, turns, lastFrame } = harness();
    const both = await orchestrator.mention(SESSION, {
      text: '@alice @bob go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    const queued = await orchestrator.mention(SESSION, {
      text: '@alice more',
      clientMessageId: 'm2',
    });
    const queuedId = queued.runs[0]!.runId;
    const aliceId = both.runs.find((run) => run.agentId === 'ag_alice')!.runId;
    const bobId = both.runs.find((run) => run.agentId === 'ag_bob')!.runId;

    expect(await orchestrator.cancel(SESSION, queuedId)).toBe(true);
    const queuedFrame = lastFrame(queuedId)!;
    expect(queuedFrame.status).toBe('cancelled');
    // Never started: no record will come.
    // 一度も開始されていない: 記録は来ない。
    expect(queuedFrame).not.toHaveProperty('recorded');

    expect(await orchestrator.cancel(SESSION, aliceId)).toBe(true);
    await vi.waitFor(() =>
      expect(lastFrame(aliceId)).toMatchObject({
        status: 'cancelled',
        recorded: true,
      }),
    );

    expect(await orchestrator.stopAll(SESSION)).toEqual([bobId]);
    await vi.waitFor(() =>
      expect(lastFrame(bobId)).toMatchObject({ status: 'cancelled' }),
    );
    expect(await orchestrator.cancel(SESSION, 'sr_unknown')).toBe(false);
    expect(turns).toHaveLength(2);
  });

  // 【補足】権限リクエストの中継の検証。アダプターが permission_request を通知し awaitPermission で待つと、
  // フレームは awaiting_approval になり、permission にリクエスト内容が載る。
  // - 存在しない選択肢 ID（'maybe'）は Unknown optionId で拒否。
  // - 'yes' で答えると awaitPermission が 'yes' で解決し、投票の文脈（fromLoopback: ローカルからの回答か）が
  //   permissionVoteContext で参照できる。
  // - permission_resolved 後は running に戻り、同じリクエストへの再回答は No pending permission で拒否。
  it('relays a permission request and the person’s answer', async () => {
    const { orchestrator, turns } = harness();
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@alice ls',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const turn = turns[0]!;
    const prompt: SessionAgentPermissionPrompt = {
      requestId: 'p1',
      title: 'Run ls',
      toolName: 'execute',
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    };
    turn.input.onEvent({ type: 'permission_request', prompt });
    const answer = turn.input.awaitPermission(prompt);
    expect((await orchestrator.snapshot(SESSION))[0]).toMatchObject({
      status: 'awaiting_approval',
      permission: { requestId: 'p1' },
    });

    expect(() =>
      orchestrator.resolvePermission(SESSION, runId, 'p1', 'maybe'),
    ).toThrow(/Unknown optionId/);
    orchestrator.resolvePermission(SESSION, runId, 'p1', 'yes', {
      fromLoopback: true,
    });
    await expect(answer).resolves.toBe('yes');
    expect(turn.context.permissionVoteContext?.('p1')).toEqual({
      fromLoopback: true,
    });

    turn.input.onEvent({ type: 'permission_resolved', requestId: 'p1' });
    expect((await orchestrator.snapshot(SESSION))[0]).toMatchObject({
      status: 'running',
    });
    expect(() =>
      orchestrator.resolvePermission(SESSION, runId, 'p1', 'yes'),
    ).toThrow(/No pending permission/);
  });

  // 【補足】停止後の後始末の検証。ネイティブのターンは停止シグナル後もすぐには終わらず、しばらく報告を続ける。
  // - 停止直後: シグナルが abort され、未回答の p1 は 'cancelled' で reject。カードから権限表示が即座に消える
  //   （status はターンが終わるまで running のまま）。
  // - 終息中に来た p2 は即 reject され、text_delta も出力に反映されない。p2 への回答も受け付けない。
  // - ターンが cancelled で終わると記録され、停止以降のフレームが awaiting_approval や permission を復活させていない。
  it('ignores what a stopped run still reports and refuses its late permission request', async () => {
    const held: {
      turn?: AgentAdapterTurnInput;
      finish?: (result: AgentAdapterTurnResult) => void;
    } = {};
    const { orchestrator, frames, lastFrame } = harness({
      extra: {
        getAdapter: (program) => ({
          program,
          // Winds down only when told to, like a native turn after a stop.
          // 停止後のネイティブのターンと同じく、指示されたときにだけ終息する。
          runTurn: (input) =>
            new Promise<AgentAdapterTurnResult>((resolve) => {
              held.turn = input;
              held.finish = resolve;
            }),
        }),
      },
    });
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@alice think about it',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(held.turn).toBeDefined());
    const turn = held.turn!;
    const prompt = (requestId: string): SessionAgentPermissionPrompt => ({
      requestId,
      title: 'Run marker',
      toolName: 'execute',
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    turn.onEvent({ type: 'permission_request', prompt: prompt('p1') });
    const first = turn.awaitPermission(prompt('p1'));
    expect((await orchestrator.snapshot(SESSION))[0]).toMatchObject({
      status: 'awaiting_approval',
    });

    expect(await orchestrator.cancel(SESSION, runId)).toBe(true);
    const stoppedAt = frames.length;
    expect(turn.signal.aborted).toBe(true);
    await expect(first).rejects.toThrow('cancelled');
    // The card stops asking at once.
    // カードは直ちに問い合わせをやめる。
    let [frame] = await orchestrator.snapshot(SESSION);
    expect(frame).toMatchObject({ runId, status: 'running' });
    expect(frame).not.toHaveProperty('permission');

    // The native turn, still winding down, asks again and keeps talking.
    // まだ終息中のネイティブのターンが、再び尋ね、話し続ける。
    turn.onEvent({ type: 'permission_request', prompt: prompt('p2') });
    await expect(turn.awaitPermission(prompt('p2'))).rejects.toThrow(
      'cancelled',
    );
    turn.onEvent({ type: 'text_delta', text: 'still here' });
    [frame] = await orchestrator.snapshot(SESSION);
    expect(frame).toMatchObject({ runId, status: 'running' });
    expect(frame).not.toHaveProperty('permission');
    expect(frame).not.toHaveProperty('outputText');
    expect(() =>
      orchestrator.resolvePermission(SESSION, runId, 'p2', 'yes'),
    ).toThrow(/No pending permission/);

    held.finish!({ status: 'cancelled', outputText: '' });
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'cancelled',
        recorded: true,
      }),
    );
    // Nothing after the stop put a permission back or flipped the status.
    // 停止後に、権限リクエストを復活させたり状態を戻したりしたものは何もない。
    expect(
      frames
        .slice(stoppedAt)
        .some(
          (published) =>
            published.runId === runId &&
            (published.status === 'awaiting_approval' ||
              published.permission !== undefined),
        ),
    ).toBe(false);
    expect(await orchestrator.snapshot(SESSION)).toEqual([]);
  });

  // 【補足】リモート Host へのリース（lease: 一定時間の実行権）による受け渡しの検証。carol は Host h1 専用。
  // 1. 割り当て対象外の h2 の pickupForHost は何も返さない。h1 は run を受け取り、ペルソナ（定義 + 指示）とプロンプトを得る。
  //    ローカルのアダプターは呼ばれない。
  // 2. acceptHostEvents: 古い leaseId は lease_mismatch で拒否（フェンシング: 古い実行者の報告を弾く）。
  //    正しい lease の sequence 1 は受理し、同じ sequence の再送は duplicate として扱う（冪等）。
  // 3. sweep() で受理済みの sequence がディスクへ永続化される。
  // 4. ローカルで cancel すると、以降の renewLease / acceptHostEvents に cancelled: true が返り、Host に停止が伝わる。
  it('fences remote turns by lease and tells the Host about a cancel', async () => {
    const { orchestrator, turns, lastFrame } = harness({
      roster: [carol],
      extra: {
        loadDefinition: async (_cwd, name) =>
          name === 'reviewer' ? { systemPrompt: 'You review code.' } : null,
      },
    });
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@carol check this',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    expect((await orchestrator.snapshot(SESSION))[0]).toMatchObject({
      status: 'queued',
      queuePosition: 1,
    });
    expect(await orchestrator.pickupForHost('h2', ['claude'])).toBeUndefined();

    const assignment = await orchestrator.pickupForHost('h1', ['claude']);
    expect(assignment).toMatchObject({
      sessionId: SESSION,
      runId,
      attempt: 1,
      program: 'claude',
      agent: {
        agentId: 'ag_carol',
        runtimeId: 'h1',
        instructions: 'You review code.\n\nBe terse.',
      },
    });
    expect(assignment!.prompt).toContain('check this');
    // Nothing to resume on this Host yet.
    // この Host にはまだ再開するものがない。
    expect(assignment!.freshPrompt).toBeUndefined();
    expect(turns).toHaveLength(0);
    const lease = {
      sessionId: SESSION,
      runId,
      attempt: 1,
      leaseId: assignment!.leaseId,
    };

    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        leaseId: 'stale',
        sequence: 1,
        events: [],
      }),
    ).toEqual({ ok: false, reason: 'lease_mismatch' });
    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        sequence: 1,
        events: [{ type: 'text_delta', text: 'half' }],
      }),
    ).toMatchObject({ ok: true });
    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        sequence: 1,
        events: [],
      }),
    ).toEqual({ ok: true, duplicate: true });
    expect(
      orchestrator.renewLease('h1', runId, 1, assignment!.leaseId),
    ).toMatchObject({ ok: true });
    // The accepted sequence is persisted by the sweep.
    // 受理されたシーケンス番号は sweep によって永続化される。
    orchestrator.sweep();
    await vi.waitFor(async () =>
      expect((await fileFor()).runs[0]?.lease?.lastSequence).toBe(1),
    );

    expect(await orchestrator.cancel(SESSION, runId)).toBe(true);
    const cancelled = { ok: false, reason: 'cancelled', cancelled: true };
    expect(
      orchestrator.renewLease('h1', runId, 1, assignment!.leaseId),
    ).toEqual(cancelled);
    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        sequence: 2,
        events: [],
      }),
    ).toEqual(cancelled);
    expect(
      await orchestrator.completeHostTurn('h1', {
        ...lease,
        result: { status: 'completed', outputText: 'late' },
      }),
    ).toEqual(cancelled);
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'cancelled',
        outputText: 'half',
        recorded: true,
      }),
    );
    // Kept so a restarted daemon still answers `cancelled`.
    // 再起動したデーモンでも `cancelled` と答えられるよう、（リース情報付きで）保持しておく。
    await vi.waitFor(async () =>
      expect((await fileFor()).runs[0]).toMatchObject({
        status: 'cancelled',
        lease: { leaseId: assignment!.leaseId },
      }),
    );
  });

  // 【補足】リモート run の権限回答と受け取り解除の検証。
  // - Host から届いた権限リクエストに 'yes' → 'no' と答え直すと、Host へ渡す決定（decisionsForHost）は最新の 'no' 1 件に置き換わる。
  // - releaseHostAssignment（Host が受け取った run を手放す。受け取り応答を失った場合など）: 誤った leaseId は拒否、
  //   正しいなら run は queued に戻り、次の pickup では attempt が 2 に増えて再び割り当てられる。
  it('replaces a re-answered remote permission and releases a lost pickup', async () => {
    const { orchestrator, frames } = harness({
      roster: [{ ...carol, agentType: undefined }],
    });
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@carol hi',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    const first = await orchestrator.pickupForHost('h1', ['claude']);
    const lease = {
      sessionId: SESSION,
      runId,
      attempt: 1,
      leaseId: first!.leaseId,
    };
    const prompt: SessionAgentPermissionPrompt = {
      requestId: 'p1',
      title: 'Edit',
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    };
    orchestrator.acceptHostEvents('h1', {
      ...lease,
      sequence: 1,
      events: [{ type: 'permission_request', prompt }],
    });
    const before = frames.length;
    orchestrator.resolvePermission(SESSION, runId, 'p1', 'yes');
    orchestrator.resolvePermission(SESSION, runId, 'p1', 'no');
    expect(frames.length).toBeGreaterThan(before);
    const decisions = orchestrator.decisionsForHost('h1');
    expect(decisions).toEqual([
      {
        runId,
        attempt: 1,
        requestId: 'p1',
        optionId: 'no',
        decisionId: expect.any(String),
      },
    ]);

    expect(
      orchestrator.releaseHostAssignment('h1', { ...lease, leaseId: 'x' }),
    ).toEqual({ ok: false, reason: 'lease_mismatch' });
    expect(orchestrator.releaseHostAssignment('h1', lease)).toEqual({
      ok: true,
    });
    expect((await orchestrator.snapshot(SESSION))[0]).toMatchObject({
      status: 'queued',
    });
    const second = await orchestrator.pickupForHost('h1', ['claude']);
    expect(second).toMatchObject({ runId, attempt: 2 });
  });

  // 【補足】Host が削除されたときの後始末（endRunsForRemovedHost）の検証。
  // - h1 が実行中の carol の run と、h1 しか開始できない carol の queued run の 2 件が offline（再試行可能）で終わる。
  // - h2 でも実行できる dave の queued run はそのまま残る。
  // - トークン予算: 実際にターンを始めていた run だけが、トークン未報告時の見なし値 UNREPORTED_TURN_TOKENS を課金される。
  it('ends the runs a removed Host held or alone could start', async () => {
    // h1 serves dave too, but h2 still does: dropping h1 does not make dave
    // local, so dave's queued run must survive.
    // h1 は dave も担当しているが h2 も担当している: h1 が外れても dave がローカル実行になるわけではないので、
    // dave の待機中 run は生き残らなければならない。
    const dave: WorkspaceAgent = {
      id: 'ag_dave',
      name: 'dave',
      createdAt: 1,
      execution: {
        mode: 'managed-host',
        hostIds: ['h1', 'h2'],
        provider: 'claude',
      },
    };
    const { orchestrator, lastFrame } = harness({
      roster: [{ ...carol, agentType: undefined }, dave],
    });
    const first = await orchestrator.mention(SESSION, {
      text: '@carol one',
      clientMessageId: 'm1',
    });
    await orchestrator.pickupForHost('h1', ['claude']);
    const second = await orchestrator.mention(SESSION, {
      text: '@carol two',
      clientMessageId: 'm2',
    });
    const third = await orchestrator.mention(SESSION, {
      text: '@dave three',
      clientMessageId: 'm3',
    });
    const runIds = [first.runs[0]!.runId, second.runs[0]!.runId];
    expect(new Set(runIds).size).toBe(2);
    const daveRunId = third.runs[0]!.runId;
    expect(
      (await orchestrator.snapshot(SESSION)).find(
        (frame) => frame.runId === daveRunId,
      ),
    ).toMatchObject({ status: 'queued' });

    await expect(
      orchestrator.endRunsForRemovedHost('h1', ['ag_carol']),
    ).resolves.toBe(2);
    for (const runId of runIds) {
      expect(lastFrame(runId)).toMatchObject({
        status: 'offline',
        error: SESSION_AGENT_HOST_REMOVED_ERROR,
        retryable: true,
      });
    }
    expect(await orchestrator.snapshot(SESSION)).toMatchObject([
      { runId: daveRunId, status: 'queued' },
      { status: 'offline', retryable: true },
      { status: 'offline', retryable: true },
    ]);
    // Only the Host-held run pays the unreported-turn fallback; a queued run
    // that never started a turn is charged 0.
    // 未報告ターンの見なし課金を払うのは Host が保持していた run だけ。ターンを一度も始めていない
    // 待機中 run の課金は 0。
    expect((await fileFor()).chainTokens).toBe(UNREPORTED_TURN_TOKENS);
  });

  // 【補足】リース切れの検証。時刻を注入（now）し、リース期間 100ms を過ぎてから sweep() すると、
  // run は offline（記録なし・再試行可能）になる。返信レコードは書かず、カード（Retry / Dismiss ボタン付き）で示す。
  // 遅れて戻ってきた Host の報告は unknown_run で拒否される。retry() すると新しい run が queued で作られ、
  // 元のフレームには retriedAsRunId が付き、retryable は消え、新しい run が Host に再び割り当てられる。
  it('marks a remote run offline when its lease lapses, and offers it for retry', async () => {
    let now = 1_000;
    const { orchestrator, bridge, lastFrame } = harness({
      roster: [{ ...carol, agentType: undefined }],
      extra: { now: () => now, leaseMs: 100 },
    });
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@carol hi',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    const assignment = await orchestrator.pickupForHost('h1', ['claude']);
    now += 101;
    orchestrator.sweep();
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'offline',
        error: SESSION_AGENT_OFFLINE_ERROR,
        recorded: false,
        retryable: true,
      }),
    );
    // No record: the card, with Retry and Dismiss, is where it is shown.
    // 記録はしない: Retry と Dismiss を備えたカードがそれを示す場所になる。
    expect(
      bridge.records.some((record) => record.subtype === 'agent_message'),
    ).toBe(false);
    expect(await orchestrator.snapshot(SESSION)).toMatchObject([
      { runId, status: 'offline', retryable: true, recorded: false },
    ]);
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find((run) => run.id === runId),
      ).toMatchObject({ status: 'offline', recorded: false }),
    );
    // The Host coming back late changes nothing.
    // Host が遅れて戻ってきても何も変わらない。
    expect(
      orchestrator.acceptHostEvents('h1', {
        sessionId: SESSION,
        runId,
        attempt: assignment!.attempt,
        leaseId: assignment!.leaseId,
        sequence: 1,
        events: [{ type: 'text_delta', text: 'late' }],
      }),
    ).toEqual({ ok: false, reason: 'unknown_run' });

    const retried = await orchestrator.retry(SESSION, runId);
    expect(retried).toMatchObject({ agentId: 'ag_carol', status: 'queued' });
    expect(lastFrame(runId)).toMatchObject({ retriedAsRunId: retried.runId });
    expect(lastFrame(runId)).not.toHaveProperty('retryable');
    expect(
      (await orchestrator.snapshot(SESSION)).map((frame) => frame.runId),
    ).toEqual([retried.runId]);
    await expect(
      orchestrator.pickupForHost('h1', ['claude']),
    ).resolves.toMatchObject({ runId: retried.runId });
  });

  // 【補足】エージェントの同時実行数上限（maxConcurrentRuns、既定 1）がチャットセッションをまたいで効くことの検証。
  // SESSION で alice が実行中の間、OTHER セッションの alice の run は queued のまま（待ち順位 1）。
  // 1 件目が終わると OTHER の run が開始される。
  it('enforces maxConcurrentRuns across chat sessions', async () => {
    const { orchestrator, turns } = harness();
    await orchestrator.mention(SESSION, {
      text: '@alice a',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const other = await orchestrator.mention(OTHER, {
      text: '@alice b',
      clientMessageId: 'm2',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toHaveLength(1);
    expect((await orchestrator.snapshot(OTHER))[0]).toMatchObject({
      runId: other.runs[0]!.runId,
      status: 'queued',
      queuePosition: 1,
    });

    turns[0]!.finish({ outputText: 'done' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.input.prompt).toContain('b');
    expect((await orchestrator.snapshot(OTHER))[0]).toMatchObject({
      status: 'running',
    });
  });

  // 【補足】書き込み保留（deferred）の検証。ブリッジが busy の間に返信すると、フレームは completed だが
  // recorded: false で、スナップショットにも残る（記録待ちであることを UI に示す）。
  // land() で保留分が書かれると、記録の監視により recorded: true / recordId: rec-2 になり、スナップショットから消える。
  it('reports a deferred record as recorded once it lands', async () => {
    const { orchestrator, bridge, turns, lastFrame } = harness();
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@alice hi',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    bridge.busy = true;
    turns[0]!.finish({ outputText: 'hello' });

    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'completed',
        recorded: false,
      }),
    );
    expect(await orchestrator.snapshot(SESSION)).toMatchObject([
      { runId, status: 'completed', recorded: false },
    ]);

    bridge.land();
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'completed',
        recorded: true,
        recordId: 'rec-2',
      }),
    );
    expect(await orchestrator.snapshot(SESSION)).toEqual([]);
  });

  // 【補足】記録の書き込み失敗からの再試行の検証。appendExternalRecord を 1 回だけ失敗させる（mockRejectedValueOnce）。
  // 途中で「Could not record the reply」付きの recorded: false フレームが一度出て、再試行で記録されると
  // 最新フレームからは error が消え、トランスクリプトに返信が残る。
  it('retries a failed record write until it lands', async () => {
    const { orchestrator, bridge, turns, lastFrame, frames } = harness();
    const { runs } = await orchestrator.mention(SESSION, {
      text: '@alice hi',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    bridge.appendExternalRecord.mockRejectedValueOnce(new Error('boom'));
    turns[0]!.finish({ outputText: 'hello' });

    // The retry can land before a poll sees the failed frame, so look at
    // every frame the run published, not only the latest.
    // ポーリングが失敗フレームを見る前に再試行が成功することがあるので、最新だけでなく
    // その run が発行したすべてのフレームを調べる。
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({ recorded: true }),
    );
    expect(
      frames.some(
        (frame) =>
          frame.runId === runId &&
          frame.recorded === false &&
          (frame.error ?? '').includes('Could not record the reply'),
      ),
    ).toBe(true);
    expect(lastFrame(runId)).not.toHaveProperty('error');
    expect(bridge.records[1]).toMatchObject({
      subtype: 'agent_message',
      systemPayload: { runId, displayText: 'hello' },
    });
  });

  // 【補足】チャットセッションが ACP 子プロセス上で生きていない（SessionNotFoundError）場合、
  // ブリッジの resumeSession を直接呼ぶのではなく、注入された restoreSession で復元してから記録し直すことを確認する。
  it('restores a chat session that is not live through restoreSession', async () => {
    const restoreSession = vi.fn(async (_sessionId: string) => {});
    const { orchestrator, bridge } = harness({ extra: { restoreSession } });
    bridge.appendExternalRecord.mockRejectedValueOnce(
      new SessionNotFoundError(SESSION),
    );
    await orchestrator.mention(SESSION, {
      text: '@alice hi',
      clientMessageId: 'm1',
    });
    expect(restoreSession).toHaveBeenCalledWith(SESSION);
    expect(bridge.resumeSession).not.toHaveBeenCalled();
    expect(bridge.records[0]).toMatchObject({ subtype: 'agent_mention' });
  });

  // 【補足】デーモン再起動後の run の引き継ぎの検証。事前にディスクへ 3 件の run を書いておく:
  // - sr_old（ローカルで running だった alice）→ failed（daemon restarted）、再試行可能、未記録。
  // - sr_gone（queued の bob）→ cancel（Dismiss）でカードが消える。
  // - sr_remote（Host h1 がリース中の carol）→ 引き続き生きている。永続化された lastSequence 4 によりフェンスされ、
  //   sequence 4 は重複、5 は受理される。
  // retry で新しい run（retryOf: sr_old、同じトリガー rec-x）が作られ実行される。
  // 同じ run の 2 度目の retry は 409 run_already_retried、存在しない run は 404 run_not_found。
  it('adopts runs after a restart and retries an interrupted one', async () => {
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs.push(
        {
          id: 'sr_old',
          agentId: 'ag_alice',
          status: 'running',
          triggerRecordIds: ['rec-x'],
          chainDepth: 0,
          createdAt: 1,
          startedAt: 2,
          attempts: 1,
        },
        {
          id: 'sr_gone',
          agentId: 'ag_bob',
          status: 'queued',
          triggerRecordIds: ['rec-y'],
          chainDepth: 0,
          createdAt: 1,
          attempts: 0,
        },
        {
          id: 'sr_remote',
          agentId: 'ag_carol',
          status: 'running',
          triggerRecordIds: ['rec-z'],
          chainDepth: 0,
          createdAt: 1,
          attempts: 1,
          lease: {
            hostId: 'h1',
            leaseId: 'L1',
            attempt: 1,
            expiresAt: 0,
            lastSequence: 4,
          },
        },
      );
    });
    const { orchestrator, turns, lastFrame } = harness({
      roster: [alice, bob, carol],
    });

    // The leased remote run carries on, fenced by its persisted sequence.
    // リース中のリモート run は、永続化されたシーケンス番号でフェンスされつつ継続する。
    expect(await orchestrator.liveRuns()).toEqual([
      {
        sessionId: SESSION,
        runId: 'sr_remote',
        agentId: 'ag_carol',
        status: 'running',
        hostId: 'h1',
      },
    ]);
    const lease = { sessionId: SESSION, runId: 'sr_remote', attempt: 1 };
    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        leaseId: 'L1',
        sequence: 4,
        events: [],
      }),
    ).toEqual({ ok: true, duplicate: true });
    expect(
      orchestrator.acceptHostEvents('h1', {
        ...lease,
        leaseId: 'L1',
        sequence: 5,
        events: [],
      }),
    ).toMatchObject({ ok: true });

    // The local ones are failed and offered for retry.
    // ローカルの run は失敗扱いとなり、再試行が提示される。
    const snapshot = await orchestrator.snapshot(SESSION);
    expect(snapshot.find((frame) => frame.runId === 'sr_old')).toMatchObject({
      status: 'failed',
      error: SESSION_AGENT_RESTARTED_ERROR,
      retryable: true,
      recorded: false,
      author: { agentId: 'ag_alice', name: 'alice' },
    });
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find((run) => run.id === 'sr_old'),
      ).toMatchObject({
        status: 'failed',
        error: SESSION_AGENT_RESTARTED_ERROR,
      }),
    );

    // Dismissing one drops its card.
    // 1 件を却下（Dismiss）すると、そのカードは消える。
    expect(await orchestrator.cancel(SESSION, 'sr_gone')).toBe(true);
    expect(lastFrame('sr_gone')).not.toHaveProperty('recorded');
    expect(lastFrame('sr_gone')).not.toHaveProperty('retryable');

    const retried = await orchestrator.retry(SESSION, 'sr_old');
    expect(retried.runId).not.toBe('sr_old');
    expect(retried.agentId).toBe('ag_alice');
    expect(lastFrame('sr_old')).toMatchObject({
      retriedAsRunId: retried.runId,
    });
    expect(lastFrame('sr_old')).not.toHaveProperty('recorded');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find((run) => run.id === retried.runId),
      ).toMatchObject({ retryOf: 'sr_old', triggerRecordIds: ['rec-x'] }),
    );
    expect(
      (await orchestrator.snapshot(SESSION)).some(
        (frame) => frame.runId === 'sr_old',
      ),
    ).toBe(false);

    await expect(orchestrator.retry(SESSION, 'sr_old')).rejects.toMatchObject({
      status: 409,
      code: 'run_already_retried',
    });
    await expect(orchestrator.retry(SESSION, 'sr_nope')).rejects.toMatchObject({
      status: 404,
      code: 'run_not_found',
    });
  });

  // 【補足】シャットダウンで返信の記録が失われた run の再起動後の扱い。ディスク上の 4 件:
  // - sr_unrecorded: ブリッジ終了中で記録できず failed → 再試行可能として提示。
  // - sr_lost: completed だが記録が無い → REPLY_NOT_RECORDED エラー付きで再試行可能として提示。
  // - sr_landed: 状態保存前に記録自体は書けていた → 記録の監視がトランスクリプトで見つけて recorded: true にする。
  // - sr_stopped: 停止された run → 提示しない（手放す）。
  // 再試行すると新しい run が作られ、元の run からは recorded が消える（次の再起動で再び提示しない）。
  it('offers runs whose record a shutdown lost for retry after a restart', async () => {
    const base = {
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      attempts: 1,
      recorded: false,
    };
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs.push(
        {
          ...base,
          // What 6.1 left: the run ended while the bridge was closing.
          // 6.1 が残したもの: ブリッジが閉じている最中に run が終わった。
          // 【補足】【推測】「6.1」は設計書またはリリースの節番号/バージョンを指す。
          id: 'sr_unrecorded',
          agentId: 'ag_alice',
          status: 'failed',
          triggerRecordIds: ['rec-x'],
          error:
            'Could not record the reply: AcpSessionBridge is shutting down',
        },
        {
          ...base,
          id: 'sr_lost',
          agentId: 'ag_bob',
          status: 'completed',
          triggerRecordIds: ['rec-y'],
        },
        {
          ...base,
          id: 'sr_landed',
          agentId: 'ag_bob',
          status: 'completed',
          triggerRecordIds: ['rec-z'],
        },
        {
          ...base,
          id: 'sr_stopped',
          agentId: 'ag_alice',
          status: 'cancelled',
          triggerRecordIds: ['rec-w'],
        },
      );
    });
    const { orchestrator, bridge, turns, lastFrame } = harness();
    // This one's record landed before its state was saved.
    // この run の記録は、状態が保存される前にトランスクリプトへ書かれていた。
    bridge.records.push({
      uuid: 'rec-landed',
      type: 'user',
      subtype: 'agent_message',
      systemPayload: { runId: 'sr_landed' },
    });

    const snapshot = await orchestrator.snapshot(SESSION);
    expect(
      snapshot.find((frame) => frame.runId === 'sr_unrecorded'),
    ).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('shutting down'),
      recorded: false,
      retryable: true,
      author: { agentId: 'ag_alice', name: 'alice' },
    });
    expect(snapshot.find((frame) => frame.runId === 'sr_lost')).toMatchObject({
      status: 'completed',
      error: SESSION_AGENT_REPLY_NOT_RECORDED_ERROR,
      recorded: false,
      retryable: true,
    });
    // A stopped run is let go.
    // 停止された run は手放される。
    expect(snapshot.some((frame) => frame.runId === 'sr_stopped')).toBe(false);
    // The record watcher found the landed one in the transcript.
    // 記録の監視が、書き込まれていた記録をトランスクリプト内で見つけた。
    await vi.waitFor(() =>
      expect(lastFrame('sr_landed')).toMatchObject({
        recorded: true,
        recordId: 'rec-landed',
      }),
    );
    expect(lastFrame('sr_landed')).not.toHaveProperty('retryable');
    await vi.waitFor(async () => {
      const runs = (await fileFor()).runs;
      expect(runs.find((run) => run.id === 'sr_landed')).toMatchObject({
        recorded: true,
      });
      expect(runs.find((run) => run.id === 'sr_stopped')).not.toHaveProperty(
        'recorded',
      );
    });

    // Retry starts a new run for the same trigger.
    // 再試行は同じトリガーに対して新しい run を開始する。
    const retried = await orchestrator.retry(SESSION, 'sr_unrecorded');
    expect(retried).toMatchObject({ agentId: 'ag_alice' });
    expect(lastFrame('sr_unrecorded')).toMatchObject({
      retriedAsRunId: retried.runId,
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]!.context.agentId).toBe('ag_alice');
    // A completed run whose reply was lost can be retried too.
    // 返信が失われた完了済み run も再試行できる。
    const again = await orchestrator.retry(SESSION, 'sr_lost');
    expect(again).toMatchObject({ agentId: 'ag_bob' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    await vi.waitFor(async () => {
      const runs = (await fileFor()).runs;
      expect(runs.find((run) => run.id === retried.runId)).toMatchObject({
        retryOf: 'sr_unrecorded',
        triggerRecordIds: ['rec-x'],
      });
      // Retried: a later restart does not offer it again.
      // 再試行済み: 以後の再起動でそれを再び提示することはない。
      expect(runs.find((run) => run.id === 'sr_unrecorded')).not.toHaveProperty(
        'recorded',
      );
    });
  });

  // 【補足】デーモン停止（dispose）時の run の扱い。権限確認待ちの run は、待機中の awaitPermission が reject され、
  // ディスク上で failed（daemon restarted、未記録）になる。ブリッジもデーモンと一緒に消えるので返信レコードは書かない。
  // 新しいオーケストレーター（次のデーモン）を作ると、その run が再試行可能として提示され、retry で再実行できる。
  it('fails a run the daemon stops with retryably, for the next daemon to offer', async () => {
    const first = harness();
    const { runs } = await first.orchestrator.mention(SESSION, {
      text: '@alice write it',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(first.turns).toHaveLength(1));
    const prompt: SessionAgentPermissionPrompt = {
      requestId: 'p1',
      title: 'Write a.txt',
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    };
    // Waiting on a person when the daemon stops.
    // デーモンが止まるとき、人の回答を待っている状態にしておく。
    first.turns[0]!.input.onEvent({ type: 'permission_request', prompt });
    const answer = first.turns[0]!.input.awaitPermission(prompt);
    await first.orchestrator.dispose();
    await expect(answer).rejects.toThrow();
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find((run) => run.id === runId),
      ).toMatchObject({
        status: 'failed',
        error: SESSION_AGENT_RESTARTED_ERROR,
        recorded: false,
      }),
    );
    // No record: the bridge goes away with the daemon.
    // 記録はしない: ブリッジはデーモンと一緒に消える。
    expect(
      first.bridge.records.some((record) => record.subtype === 'agent_message'),
    ).toBe(false);

    const second = harness();
    expect(await second.orchestrator.snapshot(SESSION)).toMatchObject([
      {
        runId,
        status: 'failed',
        error: SESSION_AGENT_RESTARTED_ERROR,
        recorded: false,
        retryable: true,
      },
    ]);
    const retried = await second.orchestrator.retry(SESSION, runId);
    await vi.waitFor(() => expect(second.turns).toHaveLength(1));
    expect(second.lastFrame(runId)).toMatchObject({
      retriedAsRunId: retried.runId,
    });
  });

  // 【補足】エージェント協調機能がオフにされた（dispose('collaboration_disabled')）ことによる停止の検証。
  // run は「stopped: agent collaboration was turned off」という理由付きで failed・未記録・再試行可能になる。
  // 再びオンにした（新しいオーケストレーター）ときも同じ理由で提示され、何も書かれていないことが分かっているので
  // トランスクリプトから記録を探しに行かない（loadRecords が呼ばれない）。
  it('fails a run stopped because collaboration was turned off with that reason', async () => {
    const first = harness();
    const { runs } = await first.orchestrator.mention(SESSION, {
      text: '@alice write it',
      clientMessageId: 'm1',
    });
    const runId = runs[0]!.runId;
    await vi.waitFor(() => expect(first.turns).toHaveLength(1));
    await first.orchestrator.dispose('collaboration_disabled');
    const stopped = SESSION_AGENT_STOPPED_ERRORS.collaboration_disabled;
    expect(stopped).toBe('stopped: agent collaboration was turned off');
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find((run) => run.id === runId),
      ).toMatchObject({ status: 'failed', error: stopped, recorded: false }),
    );
    expect(first.lastFrame(runId)).toMatchObject({
      status: 'failed',
      error: stopped,
      retryable: true,
    });

    // Turned back on: offered for retry with the same reason, and not
    // looked for in the transcript (nothing was written).
    // 再びオンにされた: 同じ理由で再試行が提示され、トランスクリプト内を探すこともない（何も書かれていないため）。
    const loadRecords = vi.fn(async () => []);
    const second = harness({ extra: { loadRecords } });
    expect(await second.orchestrator.snapshot(SESSION)).toMatchObject([
      { runId, status: 'failed', error: stopped, retryable: true },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(loadRecords).not.toHaveBeenCalled();
  });

  // 【補足】既読カーソル（readThroughRecordId: エージェントのネイティブセッションがどのレコードまで読んだか）と
  // 再開拒否の関係の検証。
  // 1. 初回: 再開するセッションが無いので freshPrompt は無し（prompt が既に会話全体）。完了後 nativeSessionId=n1、カーソル=rec-1。
  // 2. 2 回目: n1 を再開するので prompt は差分のみ（first topic を含まない）。拒否に備え freshPrompt には
  //    会話全体（自分の過去の返信も "You (earlier)" として）が入る。
  // 3. 2 回目で resumeRejected: true（新セッション n2）になっても、freshPrompt で会話全体を渡し済みなのでカーソルは進む。
  // 4. 3 回目: n2 を再開し、再び差分だけが prompt になる。
  it('resets the read cursor when a resume was rejected', async () => {
    const { orchestrator, turns } = harness();
    await orchestrator.mention(SESSION, {
      text: '@alice first topic',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    // Nothing to resume: the prompt already is the whole conversation.
    // 再開するものがない: プロンプトが既に会話全体になっている。
    expect(turns[0]!.input.freshPrompt).toBeUndefined();
    turns[0]!.finish({ outputText: 'ok', nativeSessionId: 'n1' });
    await vi.waitFor(async () =>
      expect((await fileFor()).bindings['ag_alice']).toMatchObject({
        nativeSessionId: 'n1',
        readThroughRecordId: 'rec-1',
      }),
    );

    await orchestrator.mention(SESSION, {
      text: '@alice second topic',
      clientMessageId: 'm2',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.input.nativeSessionId).toBe('n1');
    expect(turns[1]!.input.prompt).not.toContain('first topic');
    // Resuming: in case the program refuses, the adapter also gets the
    // conversation from the start, the agent's own earlier reply included.
    // 再開する場合: プログラムが拒否したときに備え、アダプターはエージェント自身の以前の返信も含めて、
    // 会話を最初から受け取る。
    expect(turns[1]!.input.freshPrompt).toContain('first topic');
    expect(turns[1]!.input.freshPrompt).toContain('second topic');
    expect(turns[1]!.input.freshPrompt).toContain(
      '<message from="You (earlier)">\nok',
    );
    turns[1]!.finish({
      outputText: 'ok again',
      nativeSessionId: 'n2',
      resumeRejected: true,
    });
    await vi.waitFor(async () => {
      const binding = (await fileFor()).bindings['ag_alice'];
      expect(binding?.nativeSessionId).toBe('n2');
      // The refused resume was answered from the fresh prompt, so the new
      // session already holds the conversation: the cursor advances.
      // 拒否された再開は新規用のプロンプトで応答されたので、新しいセッションは既に会話を保持している:
      // よってカーソルは進む。
      expect(binding?.readThroughRecordId).toBeDefined();
    });

    await orchestrator.mention(SESSION, {
      text: '@alice third topic',
      clientMessageId: 'm3',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    // A delta again, resuming the new session.
    // 新しいセッションを再開するので、再び差分になる。
    expect(turns[2]!.input.prompt).not.toContain('first topic');
    expect(turns[2]!.input.nativeSessionId).toBe('n2');
    expect(turns[2]!.input.freshPrompt).toContain('first topic');
  });

  // 【補足】session_send（エージェントが MCP ツール経由でチャットに投稿する）のトークン認証の検証。
  // - ターン入力の sessionSendServer に送信 URL と 64 桁 16 進のトークン（QWEN_SESSION_SEND_TOKEN）が入る。
  // - 誤ったトークンや別エージェント（bob）名義での投稿は 401。
  // - 正しいトークンでの投稿は agent_mention として記録され、@bob が bob の run を起こす。
  // - alice の run が終わった後の投稿は 409 run_not_running（トークンは実行中の run にだけ有効）。
  it('accepts session_send with the binding token for the live run only', async () => {
    const url = (sessionId: string, agentId: string) =>
      `http://127.0.0.1:9/workspaces/w/agent/sessions/${sessionId}/agents/${agentId}/send`;
    const { orchestrator, bridge, turns } = harness({
      extra: { sessionSendUrl: url },
    });
    await orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const server = turns[0]!.input.sessionSendServer!;
    expect(server.args).toContain(url(SESSION, 'ag_alice'));
    const token = server.env!['QWEN_SESSION_SEND_TOKEN']!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    await expect(
      orchestrator.postFromAgent(SESSION, 'ag_alice', 'f'.repeat(64), 'hi'),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      orchestrator.postFromAgent(SESSION, 'ag_bob', token, 'hi'),
    ).rejects.toMatchObject({ status: 401 });

    await orchestrator.postFromAgent(SESSION, 'ag_alice', token, '@bob help');
    expect(bridge.records[1]).toMatchObject({
      subtype: 'agent_mention',
      systemPayload: {
        displayText: '@bob help',
        mentionedAgentIds: ['ag_bob'],
        author: { agentId: 'ag_alice' },
      },
    });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.context.agentId).toBe('ag_bob');

    turns[0]!.finish({ outputText: 'done' });
    await vi.waitFor(async () =>
      expect(
        (await orchestrator.liveRuns()).some(
          (run) => run.agentId === 'ag_alice',
        ),
      ).toBe(false),
    );
    await expect(
      orchestrator.postFromAgent(SESSION, 'ag_alice', token, 'late'),
    ).rejects.toMatchObject({ status: 409, code: 'run_not_running' });
  });

  // 【補足】qwen エージェントのトークン管理の検証。qwen の隠しセッションは run より長生きし、MCP サーバー設定が
  // セッション作成時に固定されるため、トークンは run ではなく（チャットセッション, エージェント）の紐付けに属する。
  // - ターン入力の sessionSendServer は無く、代わりに context.sessionSend（isCurrent / rotate）が渡される。
  // - rotate() で新しいトークンが発行され isCurrent() が true になる。再度 rotate すると古いトークンは 401 で無効。
  it('rotates a qwen binding token only when its session is (re)created', async () => {
    const qwenAgent: WorkspaceAgent = {
      id: 'ag_q',
      name: 'quinn',
      createdAt: 1,
    };
    const { orchestrator, turns } = harness({
      roster: [qwenAgent],
      extra: {
        sessionSendUrl: () => 'http://127.0.0.1:9/send',
      },
    });
    await orchestrator.mention(SESSION, {
      text: '@quinn go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const { context, input } = turns[0]!;
    expect(turns[0]!.program).toBe('qwen');
    // The hidden session's server comes from the binding, not the turn.
    // 隠しセッションのサーバーは、ターンではなく紐付け（binding）に由来する。
    expect(input.sessionSendServer).toBeUndefined();
    const binding = context.sessionSend!;
    expect(binding.isCurrent()).toBe(false);
    const first = binding.rotate()!.env!['QWEN_SESSION_SEND_TOKEN']!;
    expect(binding.isCurrent()).toBe(true);
    await orchestrator.postFromAgent(SESSION, 'ag_q', first, 'note');
    const second = binding.rotate()!.env!['QWEN_SESSION_SEND_TOKEN']!;
    expect(second).not.toBe(first);
    await expect(
      orchestrator.postFromAgent(SESSION, 'ag_q', first, 'stale'),
    ).rejects.toMatchObject({ status: 401 });
  });
});

// 【補足】記録サイズの上限（ACP 子プロセスが受け付ける文字数・ステップ数）とトークン予算に関するテスト群。
// 上限を超えた記録は子プロセスに拒否されるので、オーケストレーター側で事前に切り詰めたり拒否したりする必要がある。
describe('SessionAgentOrchestrator record bounds and token budget', () => {
  // 【補足】上限超過の session_send 投稿は記録前に拒否され、run のフレームに「was not posted」のエラーが出る。
  // agent_mention の記録は人の最初のメンションの 1 件だけのまま。上限内の投稿は通常どおり記録され bob が起動される。
  // 送られたすべての記録の displayText が上限以内であることも確認する。
  it('refuses an over-long session_send post before recording it', async () => {
    const { orchestrator, bridge, turns, frames } = harness();
    const result = await orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    const runId = result.runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    // What a Host relays for a remote agent arrives as this event.
    // リモートエージェントについて Host が中継してくるものは、このイベントとして届く。
    turns[0]!.input.onEvent({
      type: 'session_send',
      text: `@bob ${'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH)}`,
    });
    await vi.waitFor(() =>
      expect(
        frames.some(
          (frame) =>
            frame.runId === runId &&
            frame.error?.includes('was not posted') === true,
        ),
      ).toBe(true),
    );
    expect(
      bridge.appendExternalRecord.mock.calls.filter(
        ([, request]) => request.kind === 'agent_mention',
      ),
    ).toHaveLength(1); // The person's mention only. （人のメンションのみ）
    // A post within the limit still goes through.
    // 上限内の投稿は引き続き通る。
    turns[0]!.input.onEvent({ type: 'session_send', text: '@bob help' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.context.agentId).toBe('ag_bob');
    expect(
      bridge.appendExternalRecord.mock.calls.every(
        ([, request]) =>
          request.payload.displayText.length <= MAX_EXTERNAL_RECORD_TEXT_LENGTH,
      ),
    ).toBe(true);
  });

  // 【補足】返信レコードの切り詰めの検証:
  // - ステップ: 上限 + 6 個のステップを流し、最初のステップ st_0 を遅れて更新すると最新扱いで末尾に来る。
  //   フレームには最新 8 件まで、記録には MAX_EXTERNAL_RECORD_STEPS 件までを古い順に残す。長すぎるタイトルは上限文字数に切る。
  // - テキスト: 上限ぎりぎりで絵文字（サロゲートペア＝UTF-16 で 2 文字分）が切れ目をまたぐようにし、
  //   半分だけの絵文字（孤立サロゲート＝不正な文字列）を残さず捨てて '[Reply truncated.]' を付けることを確認する。
  // - 子プロセスが受け付けたので記録は 1 回だけ。
  it('records a reply within the ACP child limits on text and steps', async () => {
    const { orchestrator, bridge, turns, lastFrame, frames } = harness();
    const result = await orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    const runId = result.runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const stepCount = MAX_EXTERNAL_RECORD_STEPS + 6;
    for (let index = 0; index < stepCount; index += 1) {
      turns[0]!.input.onEvent({
        type: 'step',
        step: {
          id: `st_${index}`,
          title: index === stepCount - 1 ? 't'.repeat(5_000) : `step ${index}`,
          status: 'completed',
        },
      });
    }
    // The run keeps only its latest steps: the first one is long gone, so
    // a late update to it comes back as the newest.
    // run は最新のステップだけを保持する: 最初のステップはとうに消えているので、
    // それへの遅れた更新は最新のステップとして戻ってくる。
    turns[0]!.input.onEvent({
      type: 'step',
      step: { id: 'st_0', title: 'step 0', status: 'failed' },
    });
    await vi.waitFor(() =>
      expect(lastFrame(runId)?.steps?.at(-1)?.id).toBe('st_0'),
    );
    // Every frame shows at most the latest 8, newest last, in order.
    // どのフレームも最新の最大 8 件を、最新が最後になる順で示す。
    const stepFrames = frames.filter(
      (frame) => frame.runId === runId && frame.steps !== undefined,
    );
    expect(stepFrames.length).toBeGreaterThan(0);
    for (const frame of stepFrames) {
      expect(frame.steps!.length).toBeLessThanOrEqual(8);
    }
    expect(lastFrame(runId)!.steps!.map((step) => step.id)).toEqual([
      ...Array.from({ length: 7 }, (_, index) => `st_${stepCount - 7 + index}`),
      'st_0',
    ]);
    turns[0]!.finish({
      // A surrogate pair straddles the cut.
      // サロゲートペアが切断位置をまたぐ。
      outputText:
        'y'.repeat(
          MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH -
            '\n\n[Reply truncated.]'.length -
            1,
        ) + '\u{1F600}'.repeat(20),
    });
    await vi.waitFor(() =>
      expect(lastFrame(runId)).toMatchObject({
        status: 'completed',
        recorded: true,
      }),
    );
    const request = bridge.appendExternalRecord.mock.calls
      .map(([, call]) => call)
      .find((call) => call.kind === 'agent_message')!;
    expect(request.kind).toBe('agent_message');
    if (request.kind !== 'agent_message') return;
    const { displayText, steps } = request.payload;
    expect(displayText.length).toBeLessThanOrEqual(
      MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH,
    );
    // The half emoji is dropped, not kept as a lone surrogate.
    // 半分になった絵文字は、孤立サロゲートとして残すのではなく捨てられる。
    expect(displayText.endsWith('y\n\n[Reply truncated.]')).toBe(true);
    expect(steps).toHaveLength(MAX_EXTERNAL_RECORD_STEPS);
    // The latest steps are kept, the re-added one last.
    // 最新のステップが保持され、再追加されたものが最後に来る。
    expect(steps![0]!.id).toBe('st_7');
    expect(steps!.at(-1)).toMatchObject({ id: 'st_0', status: 'failed' });
    expect(
      steps!.find((step) => step.id === `st_${stepCount - 1}`)!.title,
    ).toHaveLength(MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH);
    // Written once: the child accepted it.
    // 1 回だけ書かれた: 子プロセスがそれを受け付けた。
    expect(
      bridge.records.filter((record) => record.subtype === 'agent_message'),
    ).toHaveLength(1);
  });

  // 【補足】エージェントの投稿が誰にも届かなかった理由の記録の検証。誰も名指ししない状況報告にはエラーを付けない。
  // 一時停止中（enabled: false）の dave への @メンションは誰も起動しないので、投稿レコードとフレームに
  // 「This post reached no agent: @dave cannot run (paused or retired).」を残し、新しいターンは始まらない。
  it('records why an agent post reached no one', async () => {
    const dave: WorkspaceAgent = {
      id: 'ag_dave',
      name: 'dave',
      createdAt: 1,
      enabled: false,
      execution: { mode: 'local', provider: 'claude' },
    };
    const { orchestrator, bridge, turns, frames } = harness({
      roster: [alice, bob, dave],
    });
    const result = await orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    const runId = result.runs[0]!.runId;
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const posts = () =>
      bridge.records.filter(
        (record) =>
          record.subtype === 'agent_mention' &&
          (record.systemPayload as { author?: { agentId?: string } })?.author
            ?.agentId === 'ag_alice',
      );

    // A plain status post names no one: nothing to report.
    // 単なる状況報告の投稿は誰も名指ししない: 報告すべきことはない。
    turns[0]!.input.onEvent({ type: 'session_send', text: 'Status: halfway.' });
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.systemPayload).not.toHaveProperty('error');

    turns[0]!.input.onEvent({
      type: 'session_send',
      text: '@dave please take this over',
    });
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]!.systemPayload).toMatchObject({
      mentionedAgentIds: [],
      error:
        'This post reached no agent: @dave cannot run (paused or retired).',
    });
    expect(
      frames.some(
        (frame) =>
          frame.runId === runId &&
          frame.error ===
            'This post reached no agent: @dave cannot run (paused or retired).',
      ),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toHaveLength(1);
  });

  // 【補足】トークン予算の検証。トークン数を報告しないターン（統計取得の失敗、応答しない Host 等）も
  // 見なし値 UNREPORTED_TURN_TOKENS で課金するので、alice ⇄ bob のメンションループが予算（2.5 ターン分）で止まる。
  // 3 ターン目の返信には「Agent token budget」のエラーが付き、4 ターン目は起動されない。
  // 累計（chainTokens）は 3 ターン分で、各 run 自体には（報告されていないので）totalTokens が付かない。
  it('charges turns that report no tokens, so a mention loop ends at the budget', async () => {
    const { orchestrator, bridge, turns } = harness({
      // The chain limit is off (its default); only the budget stops a loop.
      // 連鎖上限はオフ（既定値）: ループを止めるのは予算だけ。
      extra: { tokenBudget: () => 2.5 * UNREPORTED_TURN_TOKENS },
    });
    await orchestrator.mention(SESSION, {
      text: '@alice start',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    // No turn reports a token count (a failed stats read, a silent Host).
    // どのターンもトークン数を報告しない（統計読み取りの失敗、何も言わない Host）。
    turns[0]!.finish({ outputText: '@bob your turn' });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    turns[1]!.finish({ outputText: '@alice your turn' });
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    turns[2]!.finish({ outputText: '@bob again' });

    const messages = () =>
      bridge.records.filter((record) => record.subtype === 'agent_message');
    await vi.waitFor(() => expect(messages()).toHaveLength(3));
    expect(messages()[2]!.systemPayload).toMatchObject({
      status: 'completed',
      error: expect.stringContaining('Agent token budget'),
    });
    expect(messages()[2]!.systemPayload).not.toHaveProperty('totalTokens');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toHaveLength(3);
    await vi.waitFor(async () => {
      const file = await fileFor();
      expect(file.chainTokens).toBe(3 * UNREPORTED_TURN_TOKENS);
      expect(file.runs.every((run) => run.totalTokens === undefined)).toBe(
        true,
      );
    });
  });
});

// 【補足】スクワッド（squad: リーダー 1 名 + メンバー複数のエージェントチーム）のテスト群。
// 用語: @crew のようにスクワッド名でメンションすると「エンゲージメント（engagement: 1 回の依頼に対するチームの取り組み）」
// が始まり、リーダーが起動される。リーダーはメンバーに @メンションで委任し、メンバーの返信ごとにリーダーが再び起こされる
// （wake）。リーダーの返信が空（no_action）になるとエンゲージメントが終わる。状態はバインディングファイルの squads に永続化される。
describe('SessionAgentOrchestrator squads', () => {
  // 【補足】リーダー lead と、alice（役割: writes code）・bob をメンバーに持つスクワッド crew。
  const lead: WorkspaceAgent = {
    id: 'ag_lead',
    name: 'lead',
    createdAt: 1,
    execution: { mode: 'local', provider: 'claude' },
  };
  const squad: SessionSquad = {
    id: 'sq_1',
    name: 'crew',
    instructions: 'Keep it short.',
    leaderAgentId: 'ag_lead',
    members: [
      { agentId: 'ag_alice', role: 'writes code' },
      { agentId: 'ag_bob' },
    ],
    createdAt: 1,
    updatedAt: 1,
  };

  // 【補足】スクワッド用のハーネス。readSquads でスクワッド定義を注入し、次のヘルパーを追加で返す:
  // - turnOf(agentId, nth): そのエージェントの nth 番目（0 始まり）のターン。
  // - messageOf(agentId, nth): そのエージェントの nth 番目の返信レコード（agent_message）。
  // - engagement(): ディスク上の sq_1 のエンゲージメント状態（active、未返信の委任先 outstandingRunIds など）。
  function squadHarness(
    options: {
      squads?: SessionSquad[];
      roster?: WorkspaceAgent[];
      extra?: Partial<SessionAgentOrchestratorOptions>;
    } = {},
  ) {
    const squads = options.squads ?? [squad];
    const h = harness({
      roster: options.roster ?? [lead, alice, bob],
      extra: { readSquads: async () => squads, ...options.extra },
    });
    /** The `nth` turn (0-based) run for `agentId`. （`agentId` について実行された `nth` 番目（0 始まり）のターン） */
    const turnOf = (agentId: string, nth = 0) =>
      h.turns.filter((turn) => turn.context.agentId === agentId)[nth];
    const messageOf = (agentId: string, nth = 0) =>
      h.bridge.records.filter(
        (record) =>
          record.subtype === 'agent_message' &&
          (record.systemPayload as { author?: { agentId?: string } })?.author
            ?.agentId === agentId,
      )[nth];
    const engagement = async () => (await fileFor()).squads?.['sq_1'];
    return { ...h, turnOf, messageOf, engagement };
  }

  // 【補足】スクワッドの一連の流れの検証:
  // 1. @crew でリーダーの run だけが作られ、メンションレコードには mentionedSquadIds が記録される。
  // 2. リーダーのプロンプトには <squad_briefing>（メンバー一覧・役割・プログラム・実行場所、スクワッドの指示）が入る。
  //    フレームと作者情報にスクワッド名が付き、エンゲージメントが active になる。
  // 3. リーダーが @alice に委任 → alice の run がエンゲージメントに属し outstandingRunIds に載る。頼まれていない bob は動かない。
  // 4. alice の返信でリーダーが再度起こされ、プロンプトに返信内容が入る。alice の作者情報には memberSquadName が付く
  //    （リーダーの印 squadName は付かない）。リーダーの新しい run のトリガーは alice の返信レコード、連鎖深さは 2。
  // 5. リーダーが空白だけを返す → no_action として記録され、エンゲージメントは終了（active: false）。
  // 6. 終了後に alice へ直接頼んだ返信では、もうリーダーは起こされない。
  it('runs the leader, wakes it per member reply, and ends on no_action', async () => {
    const h = squadHarness();
    const result = await h.orchestrator.mention(SESSION, {
      text: '@crew fix the login bug',
      clientMessageId: 'm1',
    });
    expect(result.runs).toEqual([
      { runId: expect.any(String), agentId: 'ag_lead', status: 'queued' },
    ]);
    expect(h.bridge.records[0]!.systemPayload).toMatchObject({
      mentionedAgentIds: [],
      mentionedSquadIds: ['sq_1'],
    });
    const leaderRunId = result.runs[0]!.runId;

    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    const briefing = h.turnOf('ag_lead')!.input.prompt;
    expect(briefing).toContain('<squad_briefing squad="crew">');
    expect(briefing).toContain(
      '- @alice (role: writes code; program: Claude Code; runs on: this computer)',
    );
    expect(briefing).toContain('Keep it short.');
    expect(h.lastFrame(leaderRunId)).toMatchObject({
      squadId: 'sq_1',
      squadName: 'crew',
      author: { agentId: 'ag_lead', squadName: 'crew' },
    });
    expect(await h.engagement()).toMatchObject({
      leaderAgentId: 'ag_lead',
      active: true,
    });

    h.turnOf('ag_lead')!.finish({ outputText: '@alice please fix it' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    // A delegated member's run belongs to the engagement; bob was not asked.
    // 委任されたメンバーの run はエンゲージメントに属する。bob は頼まれていない。
    const aliceRunId = h.frames.find(
      (frame) => frame.author.agentId === 'ag_alice',
    )!.runId;
    await vi.waitFor(async () =>
      expect((await h.engagement())?.outstandingRunIds).toEqual([aliceRunId]),
    );
    expect(h.lastFrame(aliceRunId)).toMatchObject({
      squadId: 'sq_1',
      squadName: 'crew',
    });
    expect(h.lastFrame(aliceRunId)!.author.squadName).toBeUndefined();
    expect(h.messageOf('ag_lead')!.systemPayload).toMatchObject({
      displayText: '@alice please fix it',
      author: { squadName: 'crew' },
    });
    expect(h.turnOf('ag_bob')).toBeUndefined();

    h.turnOf('ag_alice')!.finish({ outputText: 'Fixed in auth.ts.' });
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    const wake = h.turnOf('ag_lead', 1)!.input.prompt;
    expect(wake).toContain('<squad_briefing squad="crew">');
    expect(wake).toContain('Fixed in auth.ts.');
    const aliceRecord = h.messageOf('ag_alice')!;
    // The member's reply names the squad it answered for, without the
    // leader's mark; its last frame still belongs to the engagement.
    // メンバーの返信は、どのスクワッドのために答えたかを示すが、リーダーの印は持たない。
    // その最後のフレームは引き続きエンゲージメントに属する。
    const aliceAuthor = (
      aliceRecord.systemPayload as {
        author: { memberSquadName?: string; squadName?: string };
      }
    ).author;
    expect(aliceAuthor.memberSquadName).toBe('crew');
    expect(aliceAuthor.squadName).toBeUndefined();
    expect(h.lastFrame(aliceRunId)).toMatchObject({
      status: 'completed',
      squadId: 'sq_1',
      squadName: 'crew',
    });
    expect(
      (await fileFor()).runs.find(
        (run) => run.agentId === 'ag_lead' && run.id !== leaderRunId,
      ),
    ).toMatchObject({
      squadId: 'sq_1',
      triggerRecordIds: [aliceRecord.uuid],
      chainDepth: 2,
    });

    // Nothing left to do: an empty reply is recorded as no_action.
    // もうやることがない: 空の返信は no_action として記録される。
    h.turnOf('ag_lead', 1)!.finish({ outputText: '   ' });
    await vi.waitFor(() =>
      expect(h.messageOf('ag_lead', 1)?.systemPayload).toMatchObject({
        displayText: '',
        status: 'completed',
        squadOutcome: 'no_action',
        author: { agentId: 'ag_lead', squadName: 'crew' },
      }),
    );
    await vi.waitFor(async () =>
      expect(await h.engagement()).toMatchObject({
        active: false,
        outstandingRunIds: [],
      }),
    );

    // After the engagement, a member's reply no longer wakes the leader.
    // エンゲージメントの終了後は、メンバーの返信がリーダーを起こすことはもうない。
    await h.orchestrator.mention(SESSION, {
      text: '@alice one more thing',
      clientMessageId: 'm2',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_alice', 1)).toBeDefined());
    h.turnOf('ag_alice', 1)!.finish({ outputText: 'Done.' });
    await vi.waitFor(() => expect(h.messageOf('ag_alice', 1)).toBeDefined());
    expect(
      (
        h.messageOf('ag_alice', 1)!.systemPayload as {
          author: { memberSquadName?: string };
        }
      ).author.memberSquadName,
    ).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead', 2)).toBeUndefined();
  });

  // 【補足】ゼロ幅スペース（U+200B）だけの返信も空とみなして no_action にすることの検証。
  // JavaScript の trim() は U+200B を空白として除去しないため、実装側で特別に扱う必要がある。
  it('records a leader reply of only invisible characters as no_action', async () => {
    const h = squadHarness();
    const { runs } = await h.orchestrator.mention(SESSION, {
      text: '@crew anything to do?',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    // What real leaders answered with; `trim()` keeps U+200B.
    // 実際のリーダーが返してきたもの。`trim()` は U+200B を残す。
    h.turnOf('ag_lead')!.finish({ outputText: '\u200B' });
    await vi.waitFor(() =>
      expect(h.messageOf('ag_lead')?.systemPayload).toMatchObject({
        displayText: '',
        status: 'completed',
        squadOutcome: 'no_action',
      }),
    );
    expect(h.lastFrame(runs[0]!.runId)).toMatchObject({
      status: 'completed',
      recorded: true,
    });
    await vi.waitFor(async () =>
      expect(await h.engagement()).toMatchObject({ active: false }),
    );
  });

  // 【補足】リーダーがターン途中で session_send により alice と bob の両方に委任し、そのまま実行を続ける。
  // その間に 2 人の返信が届くと、リーダーの queued run 1 件に合流（トリガー 2 件）し、
  // リーダーの次のターンで両方の返信をまとめて受け取る（2 回起こされない）。
  it('coalesces member replies that land while the leader is busy into one wake', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew split this',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    // The leader delegates mid-turn (session_send) and keeps running.
    // リーダーはターンの途中で（session_send で）委任し、実行を続ける。
    h.turnOf('ag_lead')!.input.onEvent({
      type: 'session_send',
      text: '@alice front end, @bob back end',
    });
    await vi.waitFor(() => {
      expect(h.turnOf('ag_alice')).toBeDefined();
      expect(h.turnOf('ag_bob')).toBeDefined();
    });
    await vi.waitFor(async () =>
      expect((await h.engagement())?.outstandingRunIds).toHaveLength(2),
    );
    h.turnOf('ag_alice')!.finish({ outputText: 'front done' });
    h.turnOf('ag_bob')!.finish({ outputText: 'back done' });
    await vi.waitFor(async () =>
      expect(
        (await fileFor()).runs.find(
          (run) => run.agentId === 'ag_lead' && run.status === 'queued',
        )?.triggerRecordIds,
      ).toHaveLength(2),
    );

    h.turnOf('ag_lead')!.finish({ outputText: 'Delegated.' });
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    const wake = h.turnOf('ag_lead', 1)!.input.prompt;
    expect(wake).toContain('front done');
    expect(wake).toContain('back done');
    h.turnOf('ag_lead', 1)!.finish({ outputText: 'Both halves are done.' });
    await vi.waitFor(async () =>
      expect((await h.engagement())?.active).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead', 2)).toBeUndefined();
  });

  // 【補足】エンゲージメントが進行中にリーダーを（スクワッド名でなく）@lead で直接呼んだ場合も、
  // スクワッドモード（briefing 付き、squadId 付きフレーム）で実行されることの確認。
  it('runs a directly mentioned leader in squad mode while its engagement is active', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@bob take it' });
    await vi.waitFor(() => expect(h.turnOf('ag_bob')).toBeDefined());
    const direct = await h.orchestrator.mention(SESSION, {
      text: '@lead how is it going?',
      clientMessageId: 'm2',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    expect(h.turnOf('ag_lead', 1)!.input.prompt).toContain('<squad_briefing');
    expect(h.lastFrame(direct.runs[0]!.runId)).toMatchObject({
      squadId: 'sq_1',
    });
  });

  // 【補足】リーダーが一時停止中のスクワッドへのメンションの検証。
  // - @crew だけなら 400 squad_unavailable で拒否し、何も記録しない（.then の第 2 引数でエラーを値として受け取っている）。
  // - @crew と @bob が混在する場合は bob だけ起動し、squadError と記録の error に理由（leader is paused）を残す。
  //   エンゲージメントは作られない。
  it('refuses a squad whose leader is unavailable, and records why beside other targets', async () => {
    const paused: WorkspaceAgent = { ...lead, enabled: false };
    const h = squadHarness({ roster: [paused, alice, bob] });
    const refused = await h.orchestrator
      .mention(SESSION, { text: '@crew do it', clientMessageId: 'm1' })
      .then(
        () => undefined,
        (error: unknown) => error as SessionAgentError,
      );
    expect(refused).toBeInstanceOf(SessionAgentError);
    expect(refused).toMatchObject({ status: 400, code: 'squad_unavailable' });
    expect(refused!.message).toContain('@crew');
    expect(h.bridge.records).toHaveLength(0);

    const mixed = await h.orchestrator.mention(SESSION, {
      text: '@crew and @bob do it',
      clientMessageId: 'm2',
    });
    expect(mixed.squadError).toContain('@crew');
    expect(mixed.runs.map((run) => run.agentId)).toEqual(['ag_bob']);
    expect(h.bridge.records[0]!.systemPayload).toMatchObject({
      mentionedAgentIds: ['ag_bob'],
      error: expect.stringContaining('leader is paused'),
    });
    expect((await fileFor()).squads).toBeUndefined();
  });

  // 【補足】スクワッド内のループもトークン予算（100）で止まり、エンゲージメントが終了することの検証。
  it('stops a squad loop at the token budget and ends the engagement', async () => {
    const h = squadHarness({ extra: { tokenBudget: () => 100 } });
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({
      outputText: '@alice do it',
      totalTokens: 10,
    });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.turnOf('ag_alice')!.finish({ outputText: 'done', totalTokens: 200 });
    await vi.waitFor(() =>
      expect(h.messageOf('ag_alice')?.systemPayload).toMatchObject({
        status: 'completed',
        error: expect.stringContaining('Agent token budget'),
      }),
    );
    await vi.waitFor(async () =>
      expect((await h.engagement())?.active).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead', 1)).toBeUndefined();
  });

  // 【補足】stopAll でセッションの全 run を止めると、エンゲージメントも終了し（未返信の委任先も空に）、
  // 止められたメンバーの結果でリーダーが起こされることもない。
  it('ends the engagement when everything is stopped', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@alice go' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    await h.orchestrator.stopAll(SESSION);
    await vi.waitFor(async () =>
      expect(await h.engagement()).toMatchObject({
        active: false,
        outstandingRunIds: [],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A stopped member does not wake its leader.
    // 停止されたメンバーはリーダーを起こさない。
    expect(h.turnOf('ag_lead', 1)).toBeUndefined();
  });

  // 【補足】エージェント（bob）の返信中の @crew はリーダーに届き、bob の返信レコードを起点（startedByRecordId）に
  // エンゲージメントが始まる（連鎖深さ 1）。一方、リーダー自身の返信に含まれる @crew で自分を起こすことはない
  // （自己ループ防止）。リーダーの返信で他に何も残っていなければエンゲージメントは終了する。
  it("routes an agent's @squad to its leader, but not the leader's own", async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@bob look at this',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_bob')).toBeDefined());
    h.turnOf('ag_bob')!.finish({ outputText: '@crew can you take this?' });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    expect(h.turnOf('ag_lead')!.input.prompt).toContain(
      '<squad_briefing squad="crew">',
    );
    const bobRecord = h.messageOf('ag_bob')!;
    expect(
      (await fileFor()).runs.find((run) => run.agentId === 'ag_lead'),
    ).toMatchObject({
      squadId: 'sq_1',
      triggerRecordIds: [bobRecord.uuid],
      chainDepth: 1,
    });
    expect(await h.engagement()).toMatchObject({
      active: true,
      startedByRecordId: bobRecord.uuid,
    });

    // The leader naming its own squad does not wake itself.
    // リーダーが自分のスクワッドの名前を出しても、自分自身を起こすことはない。
    h.turnOf('ag_lead')!.finish({ outputText: 'Noted, @crew is on it.' });
    await vi.waitFor(async () =>
      expect((await h.engagement())?.active).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead', 1)).toBeUndefined();
  });

  // 【補足】ターン途中の session_send による @crew でもエンゲージメントが始まり、
  // 投稿は mentionedSquadIds 付きの agent_mention として記録され、リーダーの run がスクワッドに属することの確認。
  it('starts an engagement from a session_send @squad and records it', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.turnOf('ag_alice')!.input.onEvent({
      type: 'session_send',
      text: '@crew please help',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    expect(h.bridge.records[1]).toMatchObject({
      subtype: 'agent_mention',
      systemPayload: {
        mentionedAgentIds: [],
        mentionedSquadIds: ['sq_1'],
        author: { agentId: 'ag_alice' },
      },
    });
    expect(
      h.frames.find((frame) => frame.author.agentId === 'ag_lead'),
    ).toMatchObject({ squadId: 'sq_1' });
  });

  // 【補足】エンゲージメント中でも、リーダーが委任していない（待っていない）メンバー alice の返信中の @crew では
  // リーダーを起こさないし、新しいエンゲージメントも始めない（人が alice に直接頼んだ会話のため）。
  it("does not wake the leader for a member's @squad it is not waiting on", async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@bob take it' });
    await vi.waitFor(() => expect(h.turnOf('ag_bob')).toBeDefined());
    // A person asks a member directly; its "@crew" is not a new engagement.
    // 人がメンバーに直接頼んでいる。その（返信内の）"@crew" は新しいエンゲージメントではない。
    await h.orchestrator.mention(SESSION, {
      text: '@alice what do you think?',
      clientMessageId: 'm2',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.turnOf('ag_alice')!.finish({ outputText: '@crew looks fine to me' });
    await vi.waitFor(() => expect(h.messageOf('ag_alice')).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead', 1)).toBeUndefined();
    expect(await h.engagement()).toMatchObject({ active: true });
  });

  // 【補足】トークン予算を超えた後のエージェントの @crew は拒否され、返信にエラー（予算と @crew を含む）が残り、
  // リーダーは起動されず、エンゲージメントも作られない。
  it("refuses an agent's @squad past the token budget", async () => {
    const h = squadHarness({ extra: { tokenBudget: () => 100 } });
    await h.orchestrator.mention(SESSION, {
      text: '@alice go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.turnOf('ag_alice')!.finish({
      outputText: '@crew take over',
      totalTokens: 200,
    });
    await vi.waitFor(() =>
      expect(h.messageOf('ag_alice')?.systemPayload).toMatchObject({
        error: expect.stringMatching(/Agent token budget.*@crew/),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.turnOf('ag_lead')).toBeUndefined();
    expect((await fileFor()).squads).toBeUndefined();
  });

  // 【補足】メンバーの返信の記録が 1 回失敗しても、再試行で記録された時点でリーダーが起こされることの確認。
  // リーダーの新しい run のトリガーは、最終的に記録された alice の返信レコード。
  it('wakes the leader once a member reply whose write failed is recorded', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@alice fix it' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.bridge.appendExternalRecord.mockRejectedValueOnce(new Error('boom'));
    h.turnOf('ag_alice')!.finish({ outputText: 'Fixed in auth.ts.' });

    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    expect(h.turnOf('ag_lead', 1)!.input.prompt).toContain('Fixed in auth.ts.');
    const aliceRecord = h.messageOf('ag_alice')!;
    expect(
      (await fileFor()).runs.filter((run) => run.agentId === 'ag_lead')[1],
    ).toMatchObject({
      squadId: 'sq_1',
      triggerRecordIds: [aliceRecord.uuid],
    });
  });

  // 【補足】メンバーの返信がいつまでも記録できない（disk full が続く）場合の検証。
  // - 記録待ちの間はエンゲージメントは開いたまま。
  // - 時刻を記録監視の上限 RECORD_WATCH_MAX_MS だけ進めると諦め、返信本文とエラーをプロンプトに入れてリーダーを起こす。
  //   トリガーは実在しないレコードの代わりに `pending:unrecorded:<runId>` という疑似 ID になる。
  // getMockImplementation で元の偽実装を取り出し、alice の返信だけ失敗させるようラップしている。
  it('wakes the leader with the error when a member reply is never recorded', async () => {
    let clock = 1_000;
    const h = squadHarness({ extra: { now: () => clock } });
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@alice fix it' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    const write = h.bridge.appendExternalRecord.getMockImplementation()!;
    h.bridge.appendExternalRecord.mockImplementation(
      async (sessionId, request) => {
        if (
          request.kind === 'agent_message' &&
          request.payload.author.agentId === 'ag_alice'
        ) {
          throw new Error('disk full');
        }
        return write(sessionId, request);
      },
    );
    h.turnOf('ag_alice')!.finish({ outputText: 'Fixed in auth.ts.' });
    const aliceRunId = h.frames.find(
      (frame) => frame.author.agentId === 'ag_alice',
    )!.runId;
    await vi.waitFor(() =>
      expect(h.lastFrame(aliceRunId)).toMatchObject({ recorded: false }),
    );
    // Still waiting on the record: the engagement stays open.
    // まだ記録を待っている: エンゲージメントは開いたまま。
    expect((await h.engagement())?.active).toBe(true);

    clock += RECORD_WATCH_MAX_MS;
    // The watcher backs off; its next check may be a while.
    // 監視は間隔を延ばしていく（バックオフ）ので、次の確認まで少し時間がかかることがある。
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined(), {
      timeout: 3_000,
    });
    const wake = h.turnOf('ag_lead', 1)!.input.prompt;
    expect(wake).toContain('Fixed in auth.ts.');
    expect(wake).toContain('disk full');
    expect(
      (await fileFor()).runs.filter((run) => run.agentId === 'ag_lead')[1],
    ).toMatchObject({
      squadId: 'sq_1',
      triggerRecordIds: [`pending:unrecorded:${aliceRunId}`],
    });
    expect(h.messageOf('ag_alice')).toBeUndefined();
  });

  /**
   * A member reply whose record write keeps failing, so its leader's wake is
   * pending when the daemon stops. Returns the first daemon (disposed), the
   * member's run id and the reply's record request.
   *
   * 日本語
   * メンバーの返信の記録書き込みが失敗し続け、そのためリーダーを起こす処理（wake）が保留のまま
   * デーモンが停止した状況を作る。最初のデーモン（破棄済み）、メンバーの run ID、返信の記録リクエストを返す。
   *
   * 【補足】保留中の wake はエンゲージメントの pendingWakeRunIds に永続化される。後続の再起動テストは、
   * 2 つ目のオーケストレーター（＝次のデーモン）がこれをどう引き継ぐかを検証する。
   */
  async function stopWithMemberReplyPending() {
    const first = squadHarness();
    await first.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(first.turnOf('ag_lead')).toBeDefined());
    first.turnOf('ag_lead')!.finish({ outputText: '@alice fix it' });
    await vi.waitFor(() => expect(first.turnOf('ag_alice')).toBeDefined());
    const write = first.bridge.appendExternalRecord.getMockImplementation()!;
    first.bridge.appendExternalRecord.mockImplementation(
      async (sessionId, request) => {
        if (
          request.kind === 'agent_message' &&
          request.payload.author.agentId === 'ag_alice'
        ) {
          throw new Error('disk full');
        }
        return write(sessionId, request);
      },
    );
    first.turnOf('ag_alice')!.finish({ outputText: 'Fixed in auth.ts.' });
    const aliceRunId = first.frames.find(
      (frame) => frame.author.agentId === 'ag_alice',
    )!.runId;
    await vi.waitFor(async () =>
      expect(await first.engagement()).toMatchObject({
        active: true,
        pendingWakeRunIds: [aliceRunId],
      }),
    );
    await first.orchestrator.dispose();
    const reply = first.bridge.appendExternalRecord.mock.calls
      .map(([, request]) => request)
      .find(
        (request) =>
          request.kind === 'agent_message' &&
          request.payload.author.agentId === 'ag_alice',
      )!;
    return { first, aliceRunId, reply };
  }

  // 【補足】再起動後、保留されていたメンバーの返信がトランスクリプト内で見つかった場合（実は書けていた）、
  // その記録（rec-alice）をトリガーにリーダーを 1 回だけ起こし、pendingWakeRunIds を消すことの確認。
  it('wakes the leader after a restart once a pending member record is found', async () => {
    const { first, aliceRunId, reply } = await stopWithMemberReplyPending();
    const second = squadHarness();
    // The record turned up in the transcript after all.
    // 結局、記録はトランスクリプトに現れた。
    second.bridge.records.push(...first.bridge.records, {
      uuid: 'rec-alice',
      type: 'user',
      subtype: 'agent_message',
      systemPayload: reply.payload,
    });

    await vi.waitFor(() => expect(second.turnOf('ag_lead')).toBeDefined());
    expect(second.turnOf('ag_lead')!.input.prompt).toContain(
      'Fixed in auth.ts.',
    );
    await vi.waitFor(() =>
      expect(second.lastFrame(aliceRunId)).toMatchObject({
        recorded: true,
        recordId: 'rec-alice',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Woken once.
    // 起こされたのは 1 回だけ。
    expect(
      second.turns.filter((turn) => turn.context.agentId === 'ag_lead'),
    ).toHaveLength(1);
    const file = await fileFor();
    const leaderRuns = file.runs.filter((run) => run.agentId === 'ag_lead');
    expect(leaderRuns).toHaveLength(2);
    expect(leaderRuns[1]).toMatchObject({
      squadId: 'sq_1',
      triggerRecordIds: ['rec-alice'],
    });
    expect(file.squads?.['sq_1']).not.toHaveProperty('pendingWakeRunIds');
  });

  // 【補足】再起動後も記録が見つからない場合: 復旧時の監視上限 RECORD_RECOVERY_WATCH_MAX_MS までは
  // エンゲージメントを開いたまま待ち、上限を過ぎたら「記録に無い（not in the conversation record）」旨と
  // エラー（disk full）をプロンプトに入れてリーダーを 1 回だけ起こす。トリガーは pending:unrecorded:<runId>。
  it('wakes the leader after a restart with the unrecorded reply when its record never turns up', async () => {
    const { first, aliceRunId } = await stopWithMemberReplyPending();
    let clock = Date.now();
    const second = squadHarness({ extra: { now: () => clock } });
    second.bridge.records.push(...first.bridge.records);
    expect(await second.orchestrator.snapshot(SESSION)).toContainEqual(
      expect.objectContaining({ runId: aliceRunId, retryable: true }),
    );
    // Still looking for the record: the engagement stays open.
    // まだ記録を探している: エンゲージメントは開いたまま。
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.turnOf('ag_lead')).toBeUndefined();
    expect((await second.engagement())?.active).toBe(true);

    clock += RECORD_RECOVERY_WATCH_MAX_MS;
    // The watcher backs off; its next check may be a while.
    // 監視は間隔を延ばしていく（バックオフ）ので、次の確認まで少し時間がかかることがある。
    await vi.waitFor(() => expect(second.turnOf('ag_lead')).toBeDefined(), {
      timeout: 3_000,
    });
    const wake = second.turnOf('ag_lead')!.input.prompt;
    expect(wake).toContain('not in the conversation record');
    expect(wake).toContain('disk full');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      second.turns.filter((turn) => turn.context.agentId === 'ag_lead'),
    ).toHaveLength(1);
    const file = await fileFor();
    expect(
      file.runs.filter((run) =>
        run.triggerRecordIds.includes(`pending:unrecorded:${aliceRunId}`),
      ),
    ).toMatchObject([{ agentId: 'ag_lead', squadId: 'sq_1' }]);
    expect(file.squads?.['sq_1']).not.toHaveProperty('pendingWakeRunIds');
  });

  // 【補足】再起動で中断されたリーダーの run の再試行の検証。再起動直後はスクワッドで何も動いていないので
  // エンゲージメントは終了扱いになるが、retry すると新しい run はスクワッドのリーダーとして（briefing 付き、
  // squadId・連鎖深さを引き継いで）実行され、エンゲージメントも再び active になる。その後の委任と wake も通常どおり働く。
  it('retries a leader a restart cut short as its squad leader', async () => {
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs.push({
        id: 'sr_lead',
        agentId: 'ag_lead',
        status: 'running',
        triggerRecordIds: ['rec-x'],
        chainDepth: 1,
        createdAt: 1,
        startedAt: 2,
        attempts: 1,
        squadId: 'sq_1',
      });
      file.squads = {
        sq_1: {
          leaderAgentId: 'ag_lead',
          startedByRecordId: 'rec-x',
          outstandingRunIds: [],
          active: true,
        },
      };
    });
    const h = squadHarness();
    expect(await h.orchestrator.snapshot(SESSION)).toContainEqual(
      expect.objectContaining({ runId: 'sr_lead', retryable: true }),
    );
    // Nothing runs for the squad any more: the restart ended it.
    // スクワッドのために動いているものはもう無い: 再起動がそれを終わらせた。
    await vi.waitFor(async () =>
      expect((await h.engagement())?.active).toBe(false),
    );

    const retried = await h.orchestrator.retry(SESSION, 'sr_lead');
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    expect(h.turnOf('ag_lead')!.input.prompt).toContain(
      '<squad_briefing squad="crew">',
    );
    const retriedFrames = h.frames.filter(
      (frame) => frame.runId === retried.runId,
    );
    expect(retriedFrames.length).toBeGreaterThan(0);
    for (const frame of retriedFrames) {
      expect(frame).toMatchObject({
        squadId: 'sq_1',
        squadName: 'crew',
        author: { agentId: 'ag_lead', squadName: 'crew' },
      });
    }
    await vi.waitFor(async () => {
      const file = await fileFor();
      expect(file.runs.find((run) => run.id === retried.runId)).toMatchObject({
        squadId: 'sq_1',
        retryOf: 'sr_lead',
        chainDepth: 1,
      });
      expect(file.squads?.['sq_1']).toMatchObject({
        leaderAgentId: 'ag_lead',
        active: true,
      });
    });

    // It leads again: its delegation is tracked and the reply wakes it.
    // 再びリーダーとして振る舞う: その委任は追跡され、返信がリーダーを起こす。
    h.turnOf('ag_lead')!.finish({ outputText: '@alice fix it' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    h.turnOf('ag_alice')!.finish({ outputText: 'Fixed in auth.ts.' });
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    expect(h.turnOf('ag_lead', 1)!.input.prompt).toContain('Fixed in auth.ts.');
  });

  // 【補足】失敗し、さらに記録もできなかったメンバーの run について、保留中の wake（pendingWakeRunIds）は
  // その run を retry した時点で新しい run（outstandingRunIds）に引き継がれる。新しい run の返信でリーダーが
  // 1 回だけ起こされ、失敗した run の分の wake が重ねて発火することはない。
  it('moves the wake a failed member reply owed to its retry', async () => {
    const h = squadHarness();
    await h.orchestrator.mention(SESSION, {
      text: '@crew go',
      clientMessageId: 'm1',
    });
    await vi.waitFor(() => expect(h.turnOf('ag_lead')).toBeDefined());
    h.turnOf('ag_lead')!.finish({ outputText: '@alice fix it' });
    await vi.waitFor(() => expect(h.turnOf('ag_alice')).toBeDefined());
    const aliceRunId = h.frames.find(
      (frame) => frame.author.agentId === 'ag_alice',
    )!.runId;
    // The failed run's own record never lands.
    // 失敗した run 自身の記録は決して書き込まれない。
    const write = h.bridge.appendExternalRecord.getMockImplementation()!;
    h.bridge.appendExternalRecord.mockImplementation(
      async (sessionId, request) => {
        if (
          request.kind === 'agent_message' &&
          request.payload.runId === aliceRunId
        ) {
          throw new Error('disk full');
        }
        return write(sessionId, request);
      },
    );
    h.turnOf('ag_alice')!.finish({
      status: 'failed',
      outputText: 'half done',
      error: 'tool crashed',
    });
    await vi.waitFor(async () =>
      expect(await h.engagement()).toMatchObject({
        active: true,
        pendingWakeRunIds: [aliceRunId],
      }),
    );
    expect(h.turnOf('ag_lead', 1)).toBeUndefined();

    const retried = await h.orchestrator.retry(SESSION, aliceRunId);
    expect(h.lastFrame(aliceRunId)).toMatchObject({
      retriedAsRunId: retried.runId,
    });
    await vi.waitFor(async () => {
      const engagement = await h.engagement();
      expect(engagement).toMatchObject({
        active: true,
        outstandingRunIds: [retried.runId],
      });
      expect(engagement).not.toHaveProperty('pendingWakeRunIds');
    });
    // The new run belongs to the engagement from the moment it is tracked.
    // 新しい run は、追跡された瞬間からエンゲージメントに属する。
    expect(
      h.frames.some(
        (frame) => frame.runId === retried.runId && frame.squadId === 'sq_1',
      ),
    ).toBe(true);

    await vi.waitFor(() => expect(h.turnOf('ag_alice', 1)).toBeDefined());
    h.turnOf('ag_alice', 1)!.finish({ outputText: 'Fixed in auth.ts.' });
    await vi.waitFor(() => expect(h.turnOf('ag_lead', 1)).toBeDefined());
    expect(h.turnOf('ag_lead', 1)!.input.prompt).toContain('Fixed in auth.ts.');
    const leaderWake = (await fileFor()).runs.filter(
      (run) => run.agentId === 'ag_lead',
    )[1];
    expect(leaderWake).toMatchObject({ squadId: 'sq_1', chainDepth: 2 });
    // Woken once: the failed run's dropped wake does not fire as well.
    // 起こされたのは 1 回だけ: 失敗した run の破棄された wake が一緒に発火することはない。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      h.turns.filter((turn) => turn.context.agentId === 'ag_lead'),
    ).toHaveLength(2);
  });

  // 【補足】上と同じ引き継ぎが再起動をまたいでも働くことの確認。再起動後に再試行可能として提示された
  // メンバーの run を retry すると、保留中の wake が新しい run に移り、その返信でリーダーが 1 回だけ起こされる。
  it('moves the wake a member reply owed across a restart to its retry', async () => {
    const { first, aliceRunId } = await stopWithMemberReplyPending();
    const second = squadHarness();
    second.bridge.records.push(...first.bridge.records);
    expect(await second.orchestrator.snapshot(SESSION)).toContainEqual(
      expect.objectContaining({ runId: aliceRunId, retryable: true }),
    );

    const retried = await second.orchestrator.retry(SESSION, aliceRunId);
    await vi.waitFor(async () => {
      const engagement = await second.engagement();
      expect(engagement).toMatchObject({
        active: true,
        outstandingRunIds: [retried.runId],
      });
      expect(engagement).not.toHaveProperty('pendingWakeRunIds');
    });
    await vi.waitFor(() => expect(second.turnOf('ag_alice')).toBeDefined());
    second.turnOf('ag_alice')!.finish({ outputText: 'Fixed again.' });
    await vi.waitFor(() => expect(second.turnOf('ag_lead')).toBeDefined());
    expect(second.turnOf('ag_lead')!.input.prompt).toContain('Fixed again.');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      second.turns.filter((turn) => turn.context.agentId === 'ag_lead'),
    ).toHaveLength(1);
  });
});
