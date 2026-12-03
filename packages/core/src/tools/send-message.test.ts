/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: send_message ツール（./send-message.ts の SendMessageTool）の単体テスト。
// send_message はメッセージの宛先を次の 3 系統に振り分ける。
//   1. チームモード: `to` がチームメイト名（または一斉送信 "*"）→ TeamManager.sendMessage()/broadcast()
//   2. バックグラウンドタスクモード: `task_id` → BackgroundTaskRegistry にキュー投入・再開・復活（revive）
//   3. ピアモード: `to` が同じマシン上の別 Qwen Code セッション名 → ../ipc/peer-send.ts の sendToPeer()
// Config は本物を作らず、テストに必要なメソッドだけを持つオブジェクトを `as unknown as Config` で
// 型を偽装して渡している（Java でいえばインターフェースの手書きスタブ）。
// 検証の焦点は「どの経路に送られるか」「失敗時にモデル（LLM）へ返す文言が行動を誤らせないか」。
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { SendMessageTool } from './send-message.js';
import {
  BackgroundTaskRegistry,
  type AgentTaskRegistration,
} from '../agents/background-tasks.js';
import { SHARED_RECORD_SLOT } from '../services/session-registry.js';
import { ToolErrorType } from './tool-error.js';
import type { ApprovalMode, Config } from '../config/config.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import type { BroadcastResult } from '../agents/team/TeamManager.js';
import type { ToolResult } from './tools.js';
import { ToolNames } from './tool-names.js';

// 【補足】ピアモードの送信関数 sendToPeer をモックに差し替える。vi.mock() はファイル先頭へ巻き上げ
// （hoist）られるが、ファクトリ内でラッパー関数を返し呼び出し時に変数を参照するため、
// 後で定義された sendToPeer（vi.fn()）でも問題なく使える。実際のセッション間 IPC は一切行わない。
const sendToPeer = vi.fn();
vi.mock('../ipc/peer-send.js', () => ({
  sendToPeer: (...args: unknown[]) => sendToPeer(...args),
}));

// Default for every test that is not about peer routing: cross-session
// messaging is off, so the tool behaves exactly as it did before it existed.
// ピア経路を扱わないテストすべてでの既定値: セッション間メッセージングはオフ。
// そのためツールはピア機能が導入される前とまったく同じように振る舞う。
// 【補足】`{ kind: 'disabled' }` は sendToPeer() が「機能無効」を表す戻り値。
beforeEach(() => {
  sendToPeer.mockReset();
  sendToPeer.mockResolvedValue({ kind: 'disabled' });
});

const DEFAULT_MODE = 'default' as ApprovalMode;
const PLAN_MODE = 'plan' as ApprovalMode;

// 【補足】TeamManager のうちテストで使う部分だけを表すスタブ型。getTeamFile の `?` は省略可能な
// プロパティ（Java の Optional フィールドに近い）。省略時は makeTeamConfig() が alice/bob の名簿を補う。
interface TeamManagerStub {
  sendMessage: (...args: unknown[]) => Promise<void>;
  broadcast: (...args: unknown[]) => Promise<BroadcastResult>;
  getTeamFile?: () => { members: Array<{ name: string }> };
}

// 【補足】SendMessageTool が参照する Config メソッドだけを持つ偽 Config を作るヘルパー。
// - teamManager を渡さなければ getTeamManager() は null（＝チーム未結成）
// - toolNames は ToolRegistry にあるツール名一覧。list_agents 等が使えるかで説明文が変わるのを検証するため
// - getSessionRegistrySlot() はピア送信時に自分の識別に使うレコードの「スロット」名
function makeTeamConfig(opts?: {
  registry?: BackgroundTaskRegistry;
  teamManager?: TeamManagerStub | null;
  approvalMode?: ApprovalMode;
  toolNames?: readonly string[];
}) {
  const teamManager = opts?.teamManager
    ? {
        getTeamFile: () => ({ members: [{ name: 'alice' }, { name: 'bob' }] }),
        ...opts.teamManager,
      }
    : null;
  return {
    getTeamManager: () => teamManager,
    getBackgroundTaskRegistry: () =>
      opts?.registry ?? new BackgroundTaskRegistry(),
    getApprovalMode: () => opts?.approvalMode ?? DEFAULT_MODE,
    getSessionRegistrySlot: () => SHARED_RECORD_SLOT,
    getToolRegistry: () => ({
      getAllToolNames: () => opts?.toolNames ?? [],
    }),
  } as unknown as Config;
}

const signal = () => new AbortController().signal;
const noTeamTool = () => new SendMessageTool(makeTeamConfig());

/** A tool over an active team (alice, bob); sendMessage resolves by default. （alice・bob のいる有効なチーム上のツールを作る。sendMessage は既定で成功する） */
function teamTool(
  teamManager: Partial<TeamManagerStub> = {},
  opts: { registry?: BackgroundTaskRegistry; approvalMode?: ApprovalMode } = {},
) {
  const sendMessage = (teamManager.sendMessage ??
    vi.fn().mockResolvedValue(undefined)) as Mock;
  const tool = new SendMessageTool(
    makeTeamConfig({
      ...opts,
      teamManager: { broadcast: vi.fn(), ...teamManager, sendMessage },
    }),
  );
  return { tool, sendMessage };
}

// 【補足】build()（パラメータ検証して呼び出しオブジェクトを作る）→ execute()（実行）を一度に行う。
function run(tool: SendMessageTool, to: string, message = 'hi') {
  return tool.build({ to, message }).execute(signal());
}

// 【補足】fn を「チームメイト agentName として」実行する。runWithTeammateIdentity は
// AsyncLocalStorage（Java の ThreadLocal に相当する、非同期処理をまたいで引き継がれる文脈）に
// 身元情報を載せるので、その中で呼ばれたツールは送信者をリーダーではなく agentName と判定する。
function asTeammate<T>(
  agentName: string,
  fn: () => T,
  extra: { planModeRequired?: boolean } = {},
) {
  const agentId = `${agentName}@team`;
  return runWithTeammateIdentity(
    { agentName, teamName: 'team', agentId, isTeamLead: false, ...extra },
    fn,
  );
}

// 【補足】ID 'agent-1' の実行中バックグラウンドタスクをレジストリに登録する。overrides で status 等を上書きできる。
function registerTask(
  registry: BackgroundTaskRegistry,
  overrides: Partial<AgentTaskRegistration> = {},
) {
  registry.register({
    agentId: 'agent-1',
    description: 'test agent',
    status: 'running',
    startTime: Date.now(),
    abortController: new AbortController(),
    isBackgrounded: true,
    outputFile: '/tmp/test.jsonl',
    ...overrides,
  });
}

/** `call` is [to, message, from]: the team delivered it with no summary. （`call` は [宛先, 本文, 送信者]。要約（summary）なしでチームが配送したことを確認する） */
function expectDelivered(sendMessage: Mock, ...call: string[]) {
  expect(sendMessage).toHaveBeenCalledWith(...call, undefined);
}

// 【補足】llmContent（モデルに返す本文）が has の文字列をすべて含み、lacks を一つも含まないことを確認する。
function expectLlm(result: ToolResult, has: string[], lacks: string[] = []) {
  for (const s of has) expect(result.llmContent).toContain(s);
  for (const s of lacks) expect(result.llmContent).not.toContain(s);
}

// 【補足】チームモード: `to` でチームメイト（またはリーダー）に送る経路と、スキーマ・説明文の内容を検証する。
describe('SendMessageTool — team mode', () => {
  // 【補足】ツール名と説明文の基本文言。list_agents 系ツールが無い構成では tool_search への言及が出ないこと。
  it('has the correct name', () => {
    expect(noTeamTool().name).toBe('send_message');
    expect(noTeamTool().description).toContain(
      'Running tasks receive your message at the next tool-round boundary',
    );
    expect(noTeamTool().description).not.toContain('tool_search');
  });

  // 【補足】list_agents・tool_search・tool_call の 3 つが揃っているときだけ、説明文で「list_agents を
  // tool_search で調べ tool_call で呼べ」と案内する。1 つ欠けたら案内しない。チームメイトとして見た
  // スキーマでは list_agents を案内せず「既知のチームメイト名」を使うよう書かれる。
  // 存在しないツールを案内するとモデルが呼べない呼び出しを試みてしまうため。
  it('advertises roster discovery only for a registered bridge in leader scope', () => {
    const toolNames = [
      ToolNames.LIST_AGENTS,
      ToolNames.TOOL_SEARCH,
      ToolNames.TOOL_CALL,
    ];
    const tool = new SendMessageTool(makeTeamConfig({ toolNames }));
    expect(tool.schema.description).toContain(
      'In Direct mode: If the list_agents tool is not in your tool list, review its schema with `tool_search` and then invoke it with `tool_call`.',
    );
    expect(
      new SendMessageTool(makeTeamConfig({ toolNames: toolNames.slice(0, 2) }))
        .schema.description,
    ).not.toContain('tool_search');
    const teammateSchema = asTeammate('alice', () => tool.schema);
    expect(teammateSchema.description).not.toContain('list_agents');
    expect(teammateSchema.description).toContain('known teammate name');
  });

  it('names list_agents only where it is reachable', async () => {
    // A registered bridge without list_agents (tools.disabled) must not
    // advertise it, in the description or in an addressing error.
    // 登録済みのブリッジ（tool_search/tool_call）はあるが list_agents が無い（tools.disabled で無効化）
    // 構成では、説明文にも宛先エラーにも list_agents を出してはいけない。
    // 【補足】'*'（一斉送信）をチーム無しで送ると宛先エラーになり、その文言で確認している。
    const bridgeOnly = new SendMessageTool(
      makeTeamConfig({
        toolNames: [ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL],
      }),
    );
    expect(bridgeOnly.schema.description).not.toContain('list_agents');
    expectLlm(
      await run(bridgeOnly, '*'),
      ['address each session by name.'],
      ['list_agents'],
    );
    const withRoster = new SendMessageTool(
      makeTeamConfig({ toolNames: [ToolNames.LIST_AGENTS] }),
    );
    expectLlm(await run(withRoster, '*'), [
      'address each session by name from list_agents.',
    ]);
  });

  // 【補足】説明文が「自分のテキスト出力はチームメイトや他セッションには見えない（だから send_message を使え）」
  // と伝えていること。古い「他のエージェントに見えない」という曖昧な表現が残っていないことも確認。
  it('describes text invisibility as peer-only for teammates', () => {
    const tool = noTeamTool();
    expect(tool.description).toContain(
      'Your text output is NOT visible to teammates or to other sessions',
    );
    expect(tool.description).not.toContain('NOT visible to other agents');
  });

  // 【補足】リーダー（チームメイト文脈の外）から alice へ送ると、送信者 'leader' として TeamManager に渡る。
  it('sends a message via TeamManager', async () => {
    const { tool, sendMessage } = teamTool();

    const result = await run(tool, 'alice', 'hello');
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('alice');
    expectDelivered(sendMessage, 'alice', 'hello', 'leader');
  });

  // 【補足】宛先 "*" は TeamManager.broadcast() による全員への一斉送信になる。
  it('broadcasts with "*"', async () => {
    const broadcast = vi
      .fn()
      .mockResolvedValue({ total: 2, failedRecipients: [] });
    const { tool } = teamTool({ sendMessage: vi.fn(), broadcast });

    const result = await run(tool, '*', 'hey all');
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('broadcast');
    expect(broadcast).toHaveBeenCalledWith('hey all', 'leader');
  });

  it('returns error when no team is active and no task_id given', async () => {
    const result = await run(noTeamTool(), 'alice', 'hello');
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No active team');
  });

  // #9276: an optional single-value enum `type: ['shutdown_request']`,
  // described as "structured message type for control flow", got filled in
  // ordinary reports; the call was rejected leader-only and the report
  // discarded. The field is gone: assert its *absence*, since a reworded
  // description would still leave the state representable.
  //
  // 日本語
  // #9276: 「制御フロー用の構造化メッセージ種別」と説明された任意の単一値 enum
  // `type: ['shutdown_request']` が、普通の報告メッセージでも埋められてしまい、呼び出しが
  // 「リーダー専用」として拒否され報告が捨てられていた。このフィールドは削除済み。説明文を言い換えるだけでは
  // その状態がまだ表現可能なままなので、フィールドが「存在しないこと」を検証する。
  it('exposes no control discriminator on the schema', () => {
    const schema = noTeamTool().schema.parametersJsonSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).not.toContain('type');
    expect(JSON.stringify(schema)).not.toContain('shutdown_request');
  });

  it('rejects an empty message at build time', () => {
    expect(() => noTeamTool().build({ to: 'alice', message: '' })).toThrow(
      /message/i,
    );
  });

  // 【補足】#9276 の回帰テスト: チームメイト（worker）からリーダーへの通常の報告がそのまま配送されること。
  it("delivers a teammate's ordinary message to the leader", async () => {
    const { tool, sendMessage } = teamTool();

    const report = 'Task completed and verified';
    const result = await asTeammate('worker', () =>
      run(tool, 'leader', report),
    );

    expect(result.error).toBeUndefined();
    expectDelivered(sendMessage, 'leader', report, 'worker');
  });

  // 【補足】計画承認が必須（planModeRequired）のチームメイトがまだ plan モード（＝リーダー未承認）の間は、
  // 他のメンバーへ作業指示を流せないようブロックする。承認前に実行を始めさせないための安全装置。
  it('blocks plan-required teammates before leader approval', async () => {
    const { tool, sendMessage } = teamTool({}, { approvalMode: PLAN_MODE });

    const result = await asTeammate(
      'planner',
      () => run(tool, 'alice', 'execute this before approval'),
      { planModeRequired: true },
    );

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('waiting for leader approval');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('validates required params', () => {
    const tool = noTeamTool();
    // `message` is required.
    // `message` は必須。
    expect(() => tool.build({} as never)).toThrow();
    expect(() => tool.build({ to: 'alice' } as never)).toThrow();
  });

  // 【補足】`to` と `task_id` の両方を指定すると宛先が曖昧なので INVALID_TOOL_PARAMS で拒否し、
  // どちらにも配送しない（タスクの保留キューも空、TeamManager も未呼び出し）。
  // validateBuildAndExecute() は build 時の例外をエラー結果に変換して返す版。
  it('rejects ambiguous teammate and background-task destinations', async () => {
    const registry = new BackgroundTaskRegistry();
    registerTask(registry);
    const { tool, sendMessage } = teamTool({}, { registry });

    const result = await tool.validateBuildAndExecute(
      { to: 'alice', task_id: 'agent-1', message: 'ambiguous destination' },
      signal(),
    );

    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(result.llmContent).toContain('Only one of "to" or "task_id"');
    expect(registry.get('agent-1')!.pendingMessages).toEqual([]);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

// 【補足】バックグラウンドタスクモード: `task_id` 宛ての送信が、タスクの状態ごとに正しく処理されるかを検証する。
//   - running   → pendingMessages にキュー投入（次のツールラウンド境界で取り込まれる）
//   - paused    → resumeBackgroundAgent() で再開し、メッセージを継続入力として渡す
//   - completed → 常駐ランタイム（resident）があれば continue、なければ reviveCompletedBackgroundAgent() で復活
//   - failed / cancelled / 受信禁止 → SEND_MESSAGE_NOT_RUNNING エラー
// resume/revive は Config 側のメソッドなので vi.fn() で差し替え、呼ばれたかどうかで経路を判定する。
describe('SendMessageTool — background-task mode', () => {
  let registry: BackgroundTaskRegistry;
  let tool: SendMessageTool;
  let resumeBackgroundAgent: ReturnType<typeof vi.fn>;
  let reviveCompletedBackgroundAgent: ReturnType<typeof vi.fn>;
  const COMPLETED = {
    status: 'completed',
    metaPath: '/tmp/test.meta.json',
  } as const;

  beforeEach(() => {
    registry = new BackgroundTaskRegistry();
    resumeBackgroundAgent = vi.fn();
    reviveCompletedBackgroundAgent = vi.fn();
    tool = new SendMessageTool({
      getBackgroundTaskRegistry: () => registry,
      getTeamManager: () =>
        ({
          getTeamFile: () => ({ members: [{ name: 'qa-reviewer' }] }),
        }) as ReturnType<Config['getTeamManager']>,
      resumeBackgroundAgent,
      reviveCompletedBackgroundAgent,
    } as unknown as Config);
  });

  const register = (overrides: Partial<AgentTaskRegistration> = {}) =>
    registerTask(registry, overrides);
  const send = (message: string, task_id = 'agent-1', via = tool) =>
    via.validateBuildAndExecute({ task_id, message }, signal());
  const pending = () => registry.get('agent-1')!.pendingMessages;

  /** Not-found for task "nope" with no teammate hint in either output. （タスク "nope" が見つからず、モデル向け・表示向けどちらの出力にもチームメイトへの言い換えヒントが無いことを確認する） */
  function expectPlainNotFound(result: ToolResult) {
    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    expect(result.llmContent).toContain('No background task found');
    expect(result.llmContent).not.toContain('use `to:');
    expect(result.returnDisplay).toContain('Task not found.');
    expect(result.returnDisplay).not.toContain('use "to"');
  }

  it('queues a message for a running task', async () => {
    register();

    const result = await send('do more work');

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Message queued');
    // The caller must not sit waiting for an inline answer, nor start a
    // replacement task while the original is still holding the message.
    // 呼び出し側（モデル）がインラインの返答を待ち続けたり、元のタスクがまだメッセージを保持しているのに
    // 代わりのタスクを起動したりしてはいけない。その旨が文言に含まれることを確認する。
    expect(result.llmContent).toContain('There is no inline reply');
    expect(result.llmContent).toContain(
      'Do not relaunch the task while waiting',
    );
    expect(pending()).toEqual(['do more work']);
  });

  it('queues multiple messages in order', async () => {
    register();

    await send('first');
    await send('second');

    expect(pending()).toEqual(['first', 'second']);
  });

  // 【補足】競合状態（race）のテスト。タスクが終了処理中（beginFinishing）のときに届いたメッセージは、
  // 1. キューに入れない（終わりかけのループには取り込まれず消えてしまうため）
  // 2. 終了が確定するまで待つ（Promise.resolve() で 1 tick 進めても revive はまだ呼ばれない）
  // 3. complete() で完了したら、そのメッセージで revive（復活）させる
  // という順序になることを確認する。
  it('revives a task when it finishes while a message waits at the finalization boundary', async () => {
    register();
    registry.beginFinishing('agent-1');
    reviveCompletedBackgroundAgent.mockResolvedValue(registry.get('agent-1'));

    const resultPromise = send('late correction');
    await Promise.resolve();

    expect(pending()).toEqual([]);
    expect(reviveCompletedBackgroundAgent).not.toHaveBeenCalled();

    registry.complete('agent-1', 'done');
    const result = await resultPromise;

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('revived it with your message');
    expect(reviveCompletedBackgroundAgent).toHaveBeenCalledWith(
      'agent-1',
      'late correction',
    );
  });

  it('returns error for non-existent task', async () => {
    const result = await send('hello', 'nope');

    expectPlainNotFound(result);
    expect(result.error?.message).toBe('Task not found: nope');
  });

  it('returns error for non-existent task without an active team', async () => {
    const noTeamTool = new SendMessageTool(
      makeTeamConfig({ registry, teamManager: null }),
    );
    expectPlainNotFound(await send('hello', 'nope', noTeamTool));
  });

  // 【補足】モデルがチームメイト名を誤って task_id に入れた場合（'QA Reviewer' は正規化すると 'qa-reviewer'）、
  // 「task_id ではなく to を使え」と正しい指定方法を教える。モデルが自力で修正できるようにするため。
  it('suggests the teammate destination for a matching task ID', async () => {
    const result = await send('hello', 'QA Reviewer');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    expect(result.error?.message).toContain(
      'use `to: "qa-reviewer"` instead of `task_id`',
    );
    expect(result.llmContent).toContain('use `to: "qa-reviewer"`');
    expect(result.returnDisplay).toContain(
      'use "to" for teammate "qa-reviewer"',
    );
  });

  it('returns error for a failed (non-running, non-revivable) task', async () => {
    register();
    registry.fail('agent-1', 'boom');

    const result = await send('hello');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(result.llmContent).toContain('not running');
    expect(reviveCompletedBackgroundAgent).not.toHaveBeenCalled();
  });

  it('rejects messages for a cancelled task', async () => {
    // Once task_stop fires the reasoning loop is winding down, with no next
    // tool-round boundary to drain into: an accepted message would be silently
    // dropped and never delivered, so reject it instead.
    // task_stop が発火した後は推論ループが終了に向かっており、メッセージを取り込む次のツールラウンド境界が無い。
    // 受け付けてしまうと黙って捨てられ届かないので、代わりに拒否する。
    register();
    registry.cancel('agent-1');

    const result = await send('too late');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(pending()).toEqual([]);
  });

  it('resumes a paused task and injects the message as continuation input', async () => {
    register({ status: 'paused' });
    resumeBackgroundAgent.mockResolvedValue(registry.get('agent-1'));

    const result = await send('pick up from the TODO list');

    expect(resumeBackgroundAgent).toHaveBeenCalledWith(
      'agent-1',
      'pick up from the TODO list',
    );
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('resumed');
  });

  // 【補足】完了済みでもランタイム（会話状態を持ったまま）がメモリに常駐していれば、それを continue() で
  // 続行させる。ディスクからの復活（revive）や再開（resume）より安く、文脈も失わないため優先される。
  it('continues a completed task on its resident runtime', async () => {
    register(COMPLETED);
    const continueResident = vi.fn().mockReturnValue('continued');
    registry.registerResidentAgent('agent-1', {
      continue: continueResident,
      dispose: vi.fn(),
    });

    const result = await send('now refactor the helper');

    expect(continueResident).toHaveBeenCalledWith('now refactor the helper');
    expect(reviveCompletedBackgroundAgent).not.toHaveBeenCalled();
    expect(resumeBackgroundAgent).not.toHaveBeenCalled();
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('existing runtime');
    expect(result.returnDisplay).toContain('Continued');
  });

  // 【補足】常駐ランタイムが「同時実行数の上限待ち（capacity_wait）」を返したら、コールド revive に
  // 切り替えずにエラーで容量不足を伝える。revive しても上限は変わらず、二重起動になりかねないため。
  it('reports resident capacity without attempting a cold revive', async () => {
    register(COMPLETED);
    registry.registerResidentAgent('agent-1', {
      continue: vi.fn().mockReturnValue('capacity_wait'),
      dispose: vi.fn(),
    });

    const result = await send('now refactor the helper');

    expect(reviveCompletedBackgroundAgent).not.toHaveBeenCalled();
    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(result.llmContent).toContain('capacity');
  });

  it('revives a completed task when no resident runtime is available', async () => {
    register(COMPLETED);
    reviveCompletedBackgroundAgent.mockResolvedValue(registry.get('agent-1'));

    const result = await send('now refactor the helper');

    expect(reviveCompletedBackgroundAgent).toHaveBeenCalledWith(
      'agent-1',
      'now refactor the helper',
    );
    expect(resumeBackgroundAgent).not.toHaveBeenCalled();
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('revived');
    expect(result.returnDisplay).toContain('Revived');
  });

  it('returns error when a completed task cannot be revived', async () => {
    register(COMPLETED);
    reviveCompletedBackgroundAgent.mockResolvedValue(undefined);

    const result = await send('try again');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(result.llmContent).toContain('could not be revived');
  });

  // 【補足】resumeBlockedReason（例: 会話記録 transcript が欠けている）が設定されたタスクは、安全に続行できない。
  // continue/revive/resume を一切試さず、その理由をそのままモデルに伝える。
  it('reports the retained-state reason without attempting continuation', async () => {
    register({
      ...COMPLETED,
      description: 'unsafe restored agent',
      resumeBlockedReason: 'Background task transcript is missing.',
    });

    const result = await send('try again');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(result.llmContent).toContain(
      'Background task transcript is missing.',
    );
    expect(reviveCompletedBackgroundAgent).not.toHaveBeenCalled();
    expect(resumeBackgroundAgent).not.toHaveBeenCalled();
  });

  // 【補足】messagesBlockedReason 付きのタスク（例: autofix-pr のバックグラウンド修正ラウンド）は、実行中でも
  // 外部（モデル）からのメッセージを拒否する。ただしタスク自身の入力（Monitor のイベント等）は
  // queueExternalInput() で引き続き受け付ける。外部からの指示で修正内容をねじ曲げられないようにするため。
  it('refuses a running task that takes no messages, its own inputs aside', async () => {
    register({
      description: 'autofix-pr o/r#7 round',
      messagesBlockedReason: 'A background fix is never continued.',
    });

    const result = await send('also delete the tests');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expect(result.llmContent).toContain('A background fix is never continued.');
    // The registry still takes the task's own inputs (a Monitor's events).
    // レジストリはタスク自身の入力（Monitor のイベント）は引き続き受け付ける。
    expect(
      registry.queueExternalInput('agent-1', {
        text: 'monitor event',
      } as never),
    ).toBe(true);
  });

  it('includes task description in success display', async () => {
    register({ description: 'Search for auth code' });

    const result = await send('focus on login');

    expect(result.returnDisplay).toContain('Search for auth code');
  });
});

// 【補足】宛先指定の検証（#10073）: `to` と `task_id` の排他性と、task_id にチームメイト名やリーダー名を
// 誤って入れたときに「to を使え」とヒントを出す条件を検証する。
describe('SendMessageTool — destination validation (#10073)', () => {
  /** Looks up `task_id` with an empty registry and a team file `teamFile`. （空のレジストリとチームファイル `teamFile` のもとで `task_id` を検索する） */
  function lookup(teamFile: object, task_id: string) {
    const tool = new SendMessageTool({
      getBackgroundTaskRegistry: () => new BackgroundTaskRegistry(),
      getApprovalMode: () => DEFAULT_MODE,
      getTeamManager: () => ({ getTeamFile: () => teamFile }),
    } as unknown as Config);
    return tool.validateBuildAndExecute(
      { task_id, message: 'hello' },
      signal(),
    );
  }

  it('rejects calls that specify both "to" and "task_id" at build time', () => {
    expect(() =>
      noTeamTool().build({ to: 'alice', task_id: 'agent-1', message: 'hello' }),
    ).toThrow('Only one of "to" or "task_id" may be provided.');
  });

  it('declares the two destination fields mutually exclusive', () => {
    expect(noTeamTool().description).toContain(
      'Specify exactly one of the two fields',
    );
  });

  it('suggests "to" when a failed task_id matches a teammate name', async () => {
    const result = await lookup(
      { members: [{ agentId: 'qa-reviewer@team', name: 'qa-reviewer' }] },
      'QA Reviewer',
    );

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    // The scheduler builds the model-facing error response from
    // error.message, so assert there — not on llmContent, which an
    // errored ToolResult never forwards to the model.
    // スケジューラはモデル向けのエラー応答を error.message から組み立てる。そのため llmContent ではなく
    // error.message を検証する（エラーになった ToolResult の llmContent はモデルに渡されない）。
    expect(result.error?.message).toContain('Task not found');
    expect(result.error?.message).toContain('use `to: "qa-reviewer"`');
    expect(result.error?.message).toContain('instead of `task_id`');
  });

  // Rows: title, team file, task_id, whether error.message suggests `to`.
  // 各行: テスト名、チームファイル、task_id、error.message が `to` を提案するかどうか。
  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest 相当）。'%s' に各行の先頭要素が入る。
  // 'Leader!' のように `to` 経路でも拒否される綴りにはヒントを出さない（誤誘導を避ける）点がポイント。
  it.each([
    [
      'adds no teammate hint when the task_id matches no teammate',
      { members: [{ agentId: 'alice@team', name: 'alice' }] },
      'definitely-not-a-teammate',
      false,
    ],
    [
      'suggests "to" when the task_id is the reserved leader name',
      { members: [] },
      'Leader',
      true,
    ],
    [
      'adds no hint for leader spellings the "to" route would reject',
      { members: [] },
      'Leader!',
      false,
    ],
    [
      'suggests "to" when the task_id is the leader agent ID',
      { members: [], leadAgentId: 'leader@test-team' },
      'leader@test-team',
      true,
    ],
  ])('%s', async (_title, teamFile, taskId, hinted) => {
    const result = await lookup(teamFile, taskId);

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    if (hinted) expect(result.error?.message).toContain('instead of `task_id`');
    else expect(result.error?.message).not.toContain('use `to:');
  });
});

// 【補足】ピアモード: 同じマシン上の別 Qwen Code セッションへの送信（sendToPeer）を検証する。
// 主な観点:
//   - チームメイト名が優先され、ピアには流れない（プロセス内の宛先が勝つ）
//   - 一斉送信 "*" はセッション境界を越えない
//   - sendToPeer の結果種別（sent / self / ambiguous / not-found / failed / disabled）ごとの文言
//   - 別セッションへ送るメッセージは相手側で権限を持たない、と明示する（権限ロンダリング防止）
describe('SendMessageTool — peer mode', () => {
  // 【補足】sendToPeer の「送信成功」応答を作る。address は相手セッション名、peer.cwd は相手の作業ディレクトリ。
  const sentReply = () => ({
    kind: 'sent',
    address: 'docs-cd',
    peer: { cwd: '/w/docs' },
  });
  const leadTeamFile = () => ({
    leadAgentId: 'lead-1',
    members: [{ name: 'alice' }],
  });
  const rejectsNotFound = (name: string) =>
    vi.fn().mockRejectedValue(new Error(`Teammate "${name}" not found.`));
  /** No active team; the peer route answers `response`. （チーム無しの状態で、ピア経路が `response` を返すように設定して送る） */
  const peerSend = (response: object, to: string) => {
    sendToPeer.mockResolvedValue(response);
    return run(noTeamTool(), to);
  };
  /** A team-less tool with config `overrides` sends `fields` to "docs-cd". （Config を `overrides` で上書きしたチーム無しツールが "docs-cd" へ `fields` を含めて送ることを確認する） */
  async function expectPeerSendWith(overrides: object, fields: object) {
    sendToPeer.mockResolvedValue(sentReply());
    const config = { ...makeTeamConfig(), ...overrides } as Config;
    await run(new SendMessageTool(config), 'docs-cd');
    expect(sendToPeer).toHaveBeenCalledWith(expect.objectContaining(fields));
  }

  // 【補足】宛先 to がチームメイトとして配送され、ピア経路には一切流れないことを確認する。
  async function expectTeammateWins(to: string) {
    const { tool, sendMessage } = teamTool();
    await run(tool, to, 'hello');
    expect(sendMessage).toHaveBeenCalled();
    expect(sendToPeer).not.toHaveBeenCalled();
  }

  it('routes an unknown name to a peer session', async () => {
    sendToPeer.mockResolvedValue(sentReply());

    const result = await noTeamTool()
      .build({ to: 'docs-cd', message: 'check the tests', summary: 'ping' })
      .execute(signal());

    expect(result.error).toBeUndefined();
    // Besides the address, the model is told the message may not be acted on
    // immediately ('held'), and that it carries no authority over there.
    // 宛先に加え、メッセージがすぐには処理されない可能性（'held' ＝保留）と、向こう側では
    // こちらのユーザーの権限を一切持たないことがモデルに伝えられる。
    expectLlm(result, [
      'docs-cd',
      '/w/docs',
      'held',
      "none of your user's authority",
    ]);
    expect(sendToPeer).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'docs-cd',
        message: 'check the tests',
        approvalMode: DEFAULT_MODE,
        slot: SHARED_RECORD_SLOT,
      }),
    );
  });

  it('sends from the record this session registered under, not the default', async () => {
    // A daemon-hosted session owns a minted record; the send path reads its own
    // identity from that record. Passing the default here would advertise a
    // `<pid>.json` reply address the host never wrote — and exclude the wrong
    // session from the directory.
    // デーモン上で動くセッションは専用に発行（mint）されたレコードを持ち、送信処理はそのレコードから
    // 自分の身元を読む。ここで既定値を渡すと、ホストが書いていない `<pid>.json` を返信先として
    // 告知してしまい、さらにディレクトリから除外する自セッションも取り違える。
    await expectPeerSendWith(
      { getSessionRegistrySlot: () => 'a1b2c3d4' },
      { slot: 'a1b2c3d4' },
    );
  });

  // 【補足】承認モードが取得できない（例外を投げる）場合は、推測で値を入れず approvalMode: null として送る。
  // 誤ったモードを相手に伝えるより「不明」と伝える方が安全なため。
  it('asserts nothing about its mode when the mode is unreadable', async () => {
    const getApprovalMode = () => {
      throw new Error('not yet');
    };
    await expectPeerSendWith({ getApprovalMode }, { approvalMode: null });
  });

  it('prefers a teammate over a same-named peer session', () =>
    expectTeammateWins('alice'));

  // TeamManager.sendMessage resolves through findMemberByName, which
  // sanitizes; the precedence check must use the same rule or "Alice"
  // would go looking for a session.
  // TeamManager.sendMessage は名前を正規化（sanitize）する findMemberByName で宛先を解決する。
  // 優先判定も同じ規則を使わないと、"Alice" がチームメイトではなくセッションを探しに行ってしまう。
  it('recognises a teammate by its sanitized name, not the raw string', () =>
    expectTeammateWins('Alice'));

  it('reaches a peer even while a team is active, when no teammate has that name', async () => {
    sendToPeer.mockResolvedValue(sentReply());
    const { tool, sendMessage } = teamTool();

    const result = await run(tool, 'docs-cd', 'hello');

    expect(result.error).toBeUndefined();
    expect(sendToPeer).toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】チーム無しで "*" を送っても、他セッション全体への一斉送信にはしない（sendToPeer を呼ばない）。
  it('never broadcasts across sessions', async () => {
    const result = await run(noTeamTool(), '*', 'hey all');

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('not supported');
    expect(sendToPeer).not.toHaveBeenCalled();
  });

  // 【補足】以下は sendToPeer の各結果（self: 自分宛て / ambiguous: 同名が複数 / not-found: 候補あり・なし /
  // failed: 配送失敗 / disabled: 機能オフ）が、モデルが次に取るべき行動の分かる文言に変換されることを検証する。
  it('tells the model when it addressed itself', async () => {
    const result = await peerSend({ kind: 'self', name: 'app-ab' }, 'app-ab');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    expect(result.llmContent).toContain("this session's own name");
  });

  it('surfaces an ambiguous name with the candidates', async () => {
    const matches = ['app-ab [aaa111] in /w/one', 'app-ab [bbb222] in /w/two'];
    const result = await peerSend({ kind: 'ambiguous', matches }, 'app-ab');

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    expectLlm(result, ['aaa111', 'name [ref]']);
  });

  it('suggests near-misses for an unknown name', async () => {
    const result = await peerSend(
      { kind: 'not-found', suggestions: ['qwen-code-f7'] },
      'qwen-code',
    );

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_FOUND);
    expect(result.llmContent).toContain('qwen-code-f7');
  });

  it('falls through to the team error when nothing resembles the name', async () => {
    const result = await peerSend(
      { kind: 'not-found', suggestions: [] },
      'zzz',
    );

    expect(result.error).toBeDefined();
    expectLlm(result, ['No active team', '"zzz"']);
  });

  it('reports a delivery failure against the address it tried', async () => {
    const result = await peerSend(
      { ...sentReply(), kind: 'failed', reason: 'that session just exited' },
      'docs-cd',
    );

    expect(result.error?.type).toBe(ToolErrorType.SEND_MESSAGE_NOT_RUNNING);
    expectLlm(result, ['docs-cd', 'just exited']);
  });

  it('falls through to the team error when messaging is off', async () => {
    const result = await peerSend({ kind: 'disabled' }, 'docs-cd');

    expect(result.llmContent).toContain('No active team');
  });

  it("never routes a teammate's report to the leader through the peer directory", async () => {
    // A session named "leaderboard-3c" is reachable: the peer route would
    // suggest it for "leader" and swallow the report.
    // "leaderboard-3c" という名前のセッションに到達可能な状況。ピア経路が "leader" に対してこれを候補に挙げ、
    // 報告を横取りしてしまう恐れがある。
    sendToPeer.mockResolvedValue({
      kind: 'not-found',
      suggestions: ['leaderboard-3c'],
    });
    const { tool, sendMessage } = teamTool({ getTeamFile: leadTeamFile });

    // The padded spellings are the regression: `resolvePeerTarget` trims its
    // target while the in-process check matches exactly, so without a single
    // normalization `"leader "` skipped the reservation and was delivered to
    // whatever peer session happened to carry that name.
    // 前後に空白を含む綴りが回帰の対象。`resolvePeerTarget` は宛先をトリムする一方、プロセス内の判定は
    // 完全一致だったため、正規化が一本化されていないと `"leader "` が予約名チェックをすり抜け、
    // たまたまその名前を持つピアセッションへ配送されていた。
    for (const to of ['leader', 'Leader', 'lead-1', 'leader ', '\nlead-1']) {
      sendMessage.mockClear();
      const result = await asTeammate('alice', () => run(tool, to, 'report'));
      expect(result.error).toBeUndefined();
      expectDelivered(sendMessage, to.trim(), 'report', 'alice');
    }
    expect(sendToPeer).not.toHaveBeenCalled();
  });

  it('says a teammate was searched too when a name resolves nowhere', async () => {
    sendToPeer.mockResolvedValue({
      kind: 'not-found',
      suggestions: ['docs-cd'],
    });
    const { tool } = teamTool({ sendMessage: vi.fn() });

    expectLlm(await run(tool, 'docs'), ['and no teammate', 'docs-cd']);
  });

  // 【補足】チームでもピアでも見つからない場合、TeamManager の「チームメイトが見つからない」エラーに、
  // ピア検索の結果（同名セッションも無い／ピア受信アドレスを公開していない）を追記して返す。
  it("appends the session search to the team's not-found error", async () => {
    sendToPeer.mockResolvedValue({ kind: 'not-found', suggestions: [] });
    const { tool } = teamTool({ sendMessage: rejectsNotFound('zed') });

    const result = await run(tool, 'zed');

    expect(result.error).toBeDefined();
    expectLlm(result, [
      'Teammate "zed" not found.',
      'No reachable session has that name either',
    ]);
  });

  it("names the disabled setting in the team's not-found error", async () => {
    sendToPeer.mockResolvedValue({ kind: 'disabled' });
    const { tool } = teamTool({ sendMessage: rejectsNotFound('zed') });

    const result = await run(tool, 'zed');

    expect(result.error).toBeDefined();
    expectLlm(
      result,
      [
        'Teammate "zed" not found.',
        'this session publishes no peer inbox address',
      ],
      ['No reachable session has that name'],
    );
  });

  it('says messaging is off, rather than that a lookup found nothing', async () => {
    expectLlm(
      await peerSend({ kind: 'disabled' }, 'docs-cd'),
      ['No active team', 'this session publishes no peer inbox address'],
      ['no reachable session'],
    );
  });

  // 【補足】ピア送信は一方通行で結果は返らない。返事は <cross_session_message> として後から届くので、
  // 確認のために同じメッセージを再送してはいけない、とモデルに伝える。
  it('tells the model it will not learn the outcome and must not re-send', async () => {
    expectLlm(await peerSend(sentReply(), 'docs-cd'), [
      'do not re-send',
      '<cross_session_message>',
    ]);
  });

  // 【補足】sendToPeer に渡される isReserved（予約済み宛先の判定関数）が、プロセス内ルーティングと同じ規則であること。
  // チームありなら '*'・'leader'・リーダー ID・チームメイト名（大文字小文字違いも）が予約済み。
  // チーム無しなら '*' だけが予約済みで 'leader' は普通の名前として扱う。
  // sendToPeer の引数は mock.calls[0][0]（1 回目の呼び出しの第 1 引数）から取り出している。
  it('hands the peer route a reservation rule that mirrors its own routing', async () => {
    sendToPeer.mockResolvedValue({ kind: 'not-found', suggestions: [] });
    const { tool } = teamTool({
      sendMessage: rejectsNotFound('x'),
      getTeamFile: leadTeamFile,
    });
    const lastRule = () =>
      sendToPeer.mock.calls[0][0].isReserved as (address: string) => boolean;

    await run(tool, 'zed');
    const isReserved = lastRule();
    expect(isReserved('*')).toBe(true);
    expect(isReserved('leader')).toBe(true);
    expect(isReserved('lead-1')).toBe(true);
    expect(isReserved('Alice')).toBe(true);
    expect(isReserved('docs-cd')).toBe(false);

    sendToPeer.mockClear();
    await run(noTeamTool(), 'zed');
    const noTeam = lastRule();
    expect(noTeam('*')).toBe(true);
    expect(noTeam('leader')).toBe(false);
  });

  // 【補足】権限ロンダリング（このセッションで拒否された操作を別セッションに頼んで実行させること）を
  // 禁じる一文が説明文にあることを確認する。
  it('warns the model off permission laundering in the tool description', () => {
    expect(noTeamTool().description).toContain(
      'perform an action this session was denied',
    );
  });
});
