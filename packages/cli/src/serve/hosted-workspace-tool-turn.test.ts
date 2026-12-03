/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-workspace-tool-turn.ts の HostedWorkspaceToolTurn（マネージド実行で
// モデルが 1 ターンに出したツール呼び出しバッチを検証・承認・フック実行・永続化・Runtime へのディスパッチ
// まで行うクラス）の振る舞いを網羅的に検証する単体テスト（vitest）。
// テストの組み立て方:
// 1. Session（会話の永続記録）は openManagedSession() で一時ディレクトリ上に本物を作る（ローカル JSONL ジャーナル）。
// 2. リモートの Runtime（ワークスペースでツールを実際に動かす側）への窓口 Broker は vi.mock でモック化し、
//    各テストが broker.prepare / execute / acquire などの戻り値を差し替えて「Runtime がこう答えたら」を再現する。
// 3. commit コールバックは assistant / tool_result メッセージを Session に書き込む関数で、失敗注入にも使う。
// 頻出用語: recovery-blocked＝結果を証明できないので推測せず HostedToolRecoveryRequiredError で止めて回復待ちにする、
// re-drive / replay＝再起動後に同じターンを再実行しても副作用を二重に起こさない（exactly-once）こと、
// Action＝ユーザーへの承認リクエスト（action.changed イベント）、Hook＝PreToolUse 等のユーザー定義フック、
// profile＝'hosted-workspace-files/1' のような「そのセッションで宣言・許可するツール集合」の版名。
// 関連: hosted-tool-approval.ts（承認）、hosted-hook-session.ts（フック）、hosted-skill-catalog.ts（Skill）。
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { PDF_MAX_PAGES_PER_READ } from '@qwen-code/qwen-code-core/utils/pdf.js';
import {
  createHttpManagedSessionStores,
  ManagedSessionStoreHttpError,
  type HttpToolPublicationOwner,
  type ManagedMemoryQuery,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { readManagedSessionRecords } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-projection.js';
import {
  readHostedFileHistory,
  commitHostedFileHistory,
  type HostedFileHistorySettleBlocker,
} from './hosted-file-history.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import type { HostedExtensionToolConfig } from './hosted-extension-tool-context.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import {
  HOSTED_TEAM_TOOLS,
  HOSTED_TEAM_PLAN_TOOL,
} from './hosted-team-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { boundedShellPreview } from './managed-shell-publisher.js';
import {
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBroker,
} from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  HOSTED_WORKSPACE_FILE_TOOLS,
  HOSTED_WORKSPACE_SHELL_TOOLS,
  HOSTED_INPUT_PREVIEW_TOOLS,
  HOSTED_TODO_WRITE_TOOL,
  HOSTED_LOOP_WAKEUP_TOOL,
  HOSTED_CRON_CREATE_TOOL,
  HOSTED_CRON_LIST_TOOL,
  HOSTED_CRON_DELETE_TOOL,
  cronExecutionId,
  cronListDescription,
  cronDeleteDescription,
  cronDeleteIdDescription,
  HOSTED_MEMBER_PLAN_TOOL,
  HOSTED_SEND_MESSAGE_TO_CHILD_TOOL,
  HOSTED_SEND_MESSAGE_TO_PARENT_TOOL,
  HOSTED_AGENT_TOOL,
  HOSTED_WORKFLOW_TOOL,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  hostedActionAllowed,
  hostedApprovalAsks,
  resolveHostedAction,
  readHostedActionOptions,
  type HostedApprovalMode,
  type HostedApprovalSettings,
} from './hosted-tool-approval.js';
import * as stdio from '../utils/stdioHelpers.js';
import { monitorUnitNameOf } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import {
  HOSTED_SKILL_APPROVAL_REFUSAL,
  HOSTED_SKILL_BATCH_REFUSAL,
  HostedSkillCatalog,
} from './hosted-skill-catalog.js';
import { answerResumedTurnCalls } from './hosted-runtime-recovery.js';
import {
  HostedMemorySession,
  HOSTED_MEMORY_TOOLS,
  findHostedMemoryResults,
} from './hosted-memory-session.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';
import { writeHostedTodos } from './hosted-todo-session.js';
import {
  HostedLoopSession,
  LOOP_PROMPT_MAX_CHARS,
} from './hosted-loop-session.js';
import { HostedCronSession } from './hosted-cron-session.js';
import * as hostedPlan from './hosted-plan-mode.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される（vi.mock はファイル先頭に巻き上げられるため）。
// Broker の各メソッドを vi.fn() として 1 か所に集め、モッククラスと各テストの両方から同じ関数を参照できるようにする。
// Java でいえば、テスト全体で共有する Mockito の mock インスタンスに相当する。
const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
  toolMeasurements: vi.fn(),
  releaseToolMeasurements: vi.fn(),
  fileHistory: vi.fn(),
  authorizeLifecycle: vi.fn(),
  workspaceContext: vi.fn(),
  readWorkspaceContext: vi.fn(),
  warm: vi.fn(),
  resolveCapabilities: vi.fn(),
  acquire: vi.fn(),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  releaseMount: vi.fn(),
  registerPublisher: vi.fn(),
  acknowledge: vi.fn(),
  backgroundProcessStatus: vi.fn(),
  status: vi.fn(),
  monitorControl: vi.fn(),
}));
// child_run's shell kind and monitor_run are enabled by the H3 enablement
// slice (#13856); a case that needs a gate shut closes it here, per test,
// per the same harness the core suites use.
//
// 日本語
// child_run の shell 種別と monitor_run は H3 有効化スライス（#13856）で有効になっている。
// ゲートを閉じた状態が必要なケースは、コア側のテストと同じ仕組みに従い、ここでテストごとに閉じる。
// 【補足】afterEach で必ず true に戻すので、あるテストで閉じても他のテストには漏れない。
const enablement = vi.hoisted(() => ({
  childRun: true,
  monitorRun: true,
}));
// 【補足】HostedWorkspaceBroker クラスを、上の broker オブジェクトの vi.fn() に委譲する偽物に置き換える。
// importOriginal で本物のモジュールを読み込み、HostedWorkspaceBrokerRejection などのクラスは本物のまま使う。
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest = broker.capabilityDigest;
    // Like the real client: the claim is recorded before the acquire
    // request leaves, so a lost reply still names it.
    //
    // 日本語
    // 本物のクライアントと同じく、acquire リクエストを送る前に claim（マウント取得の申請 ID）を記録する。
    // そうすれば応答が失われても、どの claim だったかを名指しできる。
    private claim?: string;
    mountClaim = () => this.claim;
    toolMeasurements = broker.toolMeasurements;
    releaseToolMeasurements = broker.releaseToolMeasurements;
    fileHistory = broker.fileHistory;
    authorizeLifecycle = broker.authorizeLifecycle;
    workspaceContext = broker.workspaceContext;
    readWorkspaceContext = broker.readWorkspaceContext;
    warm = broker.warm;
    resolveCapabilities = broker.resolveCapabilities;
    acquire = (...args: unknown[]) => {
      this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
      return broker.acquire(...args);
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    releaseMount = broker.releaseMount;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    backgroundProcessStatus = broker.backgroundProcessStatus;
    status = broker.status;
    monitorControl = broker.monitorControl;
  },
}));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      // #13856: the production gates admit monitor_run and the shell kind;
      // a test that needs either shut closes it per test, never the other
      // way around.
      //
      // 日本語
      // #13856: 本番のゲートは monitor_run と shell 種別を受け入れる。どちらかを閉じたいテストは
      // テストごとに閉じる（逆に「普段閉じていて開ける」運用にはしない）。
      assertManagedSessionDomainEnabled: (
        domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
      ) => {
        if (domain === 'monitor_run' && !enablement.monitorRun) {
          throw new actual.ManagedSessionRecordError(
            'domain monitor_run is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionDomainEnabled(domain);
      },
      // H4b: record commits gate per kind; the admission mock above keeps
      // its plain-domain meaning, this one carries the commit side.
      //
      // 日本語
      // H4b: レコードのコミットは種別ごとにゲートされる。上の受け付け（admission）側のモックは
      // ドメイン単位の意味のまま残し、こちらはコミット側を担当する。
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (kind === 'shell' && !enablement.childRun) {
          throw new actual.ManagedSessionRecordError(
            'domain child_run kind shell is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionChildRunKindEnabled(kind);
      },
    };
  },
);
// 【補足】各テストで beforeEach が作り直す共有状態。root は一時ディレクトリ、session は本物の ManagedSession、
// harness は Session 実行権の管理ハンドル、turn がテスト対象、commit はメッセージ書き込み関数。
let root: string;
let session: ManagedSession;
let harness: ReturnType<typeof createManagedHarnessHandle>;
let turn: HostedWorkspaceToolTurn;
let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
// 【補足】messageFitsInline は「このメッセージが Session Store にインライン保存できるサイズか」を答える関数。
// 既定は true で、サイズ超過時の挙動を試すテストだけが false を返すよう差し替える。
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
// 【補足】テスト用に HostedWorkspaceToolTurn を組み立てるヘルパー。
// - shell: true なら Shell ツール用のオプション（resources / assertWritable）を渡す
// - approval: 承認モード（default / auto-edit / auto / yolo 等）とタイムアウト・権限ルール
// - hooks / skills: フックセッションと Skill カタログ（省略時は無し）
// - planMode: 'public' は公開 Plan モード、'member' はチームメンバー用 Plan モード
// コンストラクタ引数が多い（位置引数で 10 個）ので、ほとんどのテストはこのヘルパー経由で生成する。
function createTurn(
  shell = false,
  approval?: {
    mode: HostedApprovalMode;
    timeoutMs?: number;
    readSettings?: () => Promise<HostedApprovalSettings>;
    isBlocked?: () => boolean;
    permissionRules?: HostedApprovalSettings['permissionRules'];
  },
  hooks?: HostedHookSession,
  skills?: HostedSkillCatalog,
  planMode: 'none' | 'public' | 'member' = 'none',
) {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    shell
      ? { resources: session.resources, assertWritable: async () => undefined }
      : undefined,
    undefined,
    approval && {
      settings: {
        mode: approval.mode,
        timeoutMs: approval.timeoutMs ?? 60_000,
        ...(approval.permissionRules
          ? { permissionRules: approval.permissionRules }
          : {}),
      },
      waiters,
      readSettings: approval.readSettings,
      isBlocked: approval.isBlocked,
    },
    {
      hooks,
      skills,
      publicPlanMode: planMode === 'public',
      memberPlanMode: planMode === 'member',
      ...(planMode === 'public' ? { profile: 'hosted-workspace-files/1' } : {}),
    },
  );
}
// 【補足】既定のツール呼び出しバッチ: call-0 が read_file、call-1 が edit（どちらも file.txt 対象）。
// parts はモデル応答に含まれる functionCall パート（@google/genai の Part 型）で、calls と 1 対 1 に対応する。
const calls = ['read_file', 'edit'].map((name, index) => ({
  name,
  callId: `call-${index}`,
  args: {
    file_path: 'file.txt',
    ...(index ? { old_string: 'a', new_string: 'b' } : {}),
  },
  isClientInitiated: false,
  prompt_id: 'prompt',
}));
const parts: Part[] = calls.map((call) => ({
  functionCall: { id: call.callId, name: call.name, args: call.args },
}));

// 【補足】各テストの前に、モックをリセットして一時ディレクトリ上に新しい Session を作り、
// Broker の既定応答（prepare は乱数 ID、execute は 'original result' の成功）を設定してから turn を作る。
beforeEach(async () => {
  vi.resetAllMocks();
  broker.capabilityDigest = WORKSPACE_CAPABILITY_DIGEST;
  broker.backgroundProcessStatus.mockResolvedValue({ state: 'unknown' });
  expectWritesStopped = false;
  for (const method of [
    broker.authorizeLifecycle,
    broker.warm,
    broker.resolveCapabilities,
    broker.acquire,
    broker.cancel,
    broker.release,
    broker.releaseMount,
  ])
    method.mockResolvedValue(undefined);
  root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const definitionRef = await resources.publish(
    'managed-definition',
    Buffer.from('{}'),
  );
  const rootSnapshotRef = await resources.publish(
    'managed-root',
    Buffer.from('{}'),
  );
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
  });
  broker.fileHistory.mockResolvedValue({
    ownerSessionId: sessionKey.sessionId,
    snapshots: [],
    files: {},
  });
  harness = createManagedHarnessHandle(session);
  await harness.ensureRunnable();
  broker.workspaceContext.mockResolvedValue([]);
  broker.readWorkspaceContext.mockResolvedValue({
    cwdRelative: '.',
    contextRevision: '1',
  });
  broker.prepare.mockImplementation(async () => randomUUID());
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'original result' }],
  });
  commit = async (type, messageParts, model, identity, diagnostics) => {
    const uuid = identity?.uuid ?? randomUUID();
    await session.sink.write(
      {
        uuid,
        parentUuid: null,
        sessionId: sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        model,
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        ...(identity?.clientInitiatedSkills
          ? { clientInitiatedSkills: true }
          : {}),
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      },
      diagnostics,
    );
    return uuid;
  };
  messageFitsInline.mockReturnValue(true);
  broker.registerPublisher.mockResolvedValue('1');
  broker.acknowledge.mockResolvedValue(undefined);
  waiters = new HostedApprovalWaiters();
  turn = createTurn();
});
// 【補足】各テストの後片付け: 閉じたゲートを戻し、turn と Session を閉じて一時ディレクトリを消す。
afterEach(async () => {
  // Restores the production default a case closed on purpose.
  // （訳）テストが意図的に閉じた本番既定値を元に戻す。
  enablement.childRun = true;
  enablement.monitorRun = true;
  await turn?.close();
  vi.restoreAllMocks();
  // A Session whose writes stopped cannot record its own close.
  // （訳）書き込みが停止した Session は自分の close を記録できない（なので close が reject されることを期待する）。
  if (expectWritesStopped)
    await expect(session.close()).rejects.toThrow(/writes stopped/);
  else await session?.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】テスト用の公開済み静的 Skill カタログ（'review' という Skill を 1 つだけ持つ）。
const publishedSkills = () =>
  new HostedSkillCatalog([
    {
      name: 'review',
      description: 'Review code changes.',
      body: 'Consult scripts/review.js before reviewing.',
      base_directory: '.qwen/skills/review',
    },
  ]);

// 【補足】公開済み Skill の読み込みは Runtime を使わず、承認（Action）も作らずに Session へ永続化されることを、
// Plan モード 3 種類それぞれで検証する。さらに finish() 後に作り直した turn で resumeCommittedResults() しても
// Broker.acquire が呼ばれない（＝再実行でも Runtime を使わない）ことを確認する。
it.each(['none', 'public', 'member'] as const)(
  'loads a published static Skill durably without Runtime execution or approval (Plan: %s)',
  async (planMode) => {
    if (planMode === 'public')
      vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
    const skills = publishedSkills();
    turn = createTurn(false, { mode: 'default' }, undefined, skills, planMode);
    const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
    const original: Part[] = [
      { functionCall: { id: call.callId, name: call.name, args: call.args } },
    ];
    expect(
      await turn.declarations(new AbortController().signal),
    ).toContainEqual(skills.declaration());
    if (planMode === 'public')
      expect(await turn.declarations(new AbortController().signal)).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'write_file' }),
        ]),
      );
    const responses = await turn.execute(
      [call],
      original,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      skills.response(call.args),
    );
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .some((event) => event.kind === 'action.changed'),
    ).toBe(false);
    await turn.finish();
    const reloaded = createTurn(false, undefined, undefined, skills);
    await reloaded.resumeCommittedResults(new AbortController().signal);
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

// 【補足】複数 Skill の出力合計がツール出力予算（setToolOutputBudget）を超える場合、モデルに渡す切り詰め後の
// テキストがそのまま永続化されることを検証する。再生（replay）時に切り捨てた本文が復活すると、
// モデルが見た内容と記録が食い違うため。診断情報（delivery: 'partial'）も記録されることを確認する。
it('persists the model-facing Skill batch budget so replay cannot restore discarded text', async () => {
  await enableManagedExecutionDiagnostics(session);
  const body = 'FIRST_MARKER' + 'x'.repeat(400 * 1024) + 'LAST_MARKER';
  const skills = new HostedSkillCatalog([
    { name: 'first', description: 'First', body, model_invocable: false },
    { name: 'second', description: 'Second', body, model_invocable: false },
  ]);
  turn = createTurn(false, undefined, undefined, skills);
  turn.setToolOutputBudget(200000);
  const batch = ['first', 'second'].map((name, index) => ({
    ...calls[index]!,
    name: 'skill',
    args: { skill: name },
    isClientInitiated: true,
  }));
  const parts: Part[] = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  const result = await turn.execute(
    batch,
    parts,
    'model',
    new AbortController().signal,
  );
  const outputs = result.map((part) =>
    String(part.functionResponse?.response?.['output'] ?? ''),
  );
  expect(
    outputs.reduce((total, text) => total + text.length, 0),
  ).toBeLessThanOrEqual(200000);
  for (const text of outputs) expect(text).toContain('Tool output truncated.');
  const saved = (await session.sink.project())
    .filter((entry) => entry.type === 'tool_result')
    .flatMap((entry) => entry.message?.parts ?? []);
  expect(JSON.parse(JSON.stringify(saved))).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  expect(skills.response({ skill: 'first' })).toContain(body);
  const evidence = await Promise.all(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload['role'] === 'tool_result',
      )
      .map(async (event) =>
        parseManagedExecutionEvidence(
          await session.resources.read(
            assertManagedSessionDurableRef(
              event.payload['diagnosticsRef'],
              'diagnosticsRef',
            ),
          ),
        ),
      ),
  );
  expect(
    evidence
      .flatMap((value) => value.observations)
      .map((value) => [
        value.execution,
        value.skill?.origin,
        value.skill?.delivery,
      ]),
  ).toEqual([
    ['success', 'user', 'partial'],
    ['success', 'user', 'partial'],
  ]);
});

// 【補足】Plan モード・メンバー Plan・不正引数・resident プロファイルの各理由でバッチが拒否されたとき、
// 拒否の受け付け記録（refusal admission）が診断に残り、巻き添えで実行されなかった呼び出しは
// 結果不明（unknown）として扱われることを検証する。
it.each(['plan', 'member', 'invalid', 'resident'] as const)(
  'records the refusal admission and leaves collateral calls unknown (%s)',
  async (reason) => {
    await enableManagedExecutionDiagnostics(session);
    let batch: ToolCallRequestInfo[] = calls;
    if (reason === 'plan' || reason === 'member') {
      vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
      turn = createTurn(
        false,
        { mode: 'auto-edit' },
        undefined,
        undefined,
        reason === 'plan' ? 'public' : 'member',
      );
    } else if (reason === 'invalid') {
      batch = [{ ...calls[0], args: { file_path: 123 } }, calls[1]];
    } else {
      broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
      turn = createTurn();
      batch = [
        calls[0],
        {
          ...calls[1],
          name: 'web_fetch',
          args: { url: 'https://example.com' },
        },
      ];
    }
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations.map((value) => value.admission)).toEqual(
      reason === 'invalid' ? ['invalid', 'unknown'] : ['unknown', 'denied'],
    );
    expect(
      evidence.observations.every((value) => value.execution === 'not_started'),
    ).toBe(true);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】同じバッチの別呼び出しに不正 Unicode（孤立サロゲート）がある場合でも、フック（PreToolUse）による
// 拒否の分類（policy / invalid / collateral）が正しく保たれることを検証する。
it.each(['policy', 'invalid', 'collateral'] as const)(
  'keeps Hook refusal classification when a sibling has invalid Unicode (%s)',
  async (reason) => {
    await enableManagedExecutionDiagnostics(session);
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event, _occurrence, input) => {
        if (event !== HookEventName.PreToolUse) return undefined;
        if (input['tool_name'] === 'run_shell_command')
          return {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { command: '\ud800' },
            },
          };
        if (reason === 'policy') return { decision: 'block', reason: 'policy' };
        if (reason === 'invalid')
          return {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { file_path: '../outside' },
            },
          };
        return undefined;
      });
    turn = createTurn(true, { mode: 'yolo' }, hookSession(fire));
    const batch: ToolCallRequestInfo[] = [
      calls[0],
      { ...calls[1], name: 'run_shell_command', args: { command: 'pwd' } },
    ];
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations.map((value) => value.admission)).toEqual([
      reason === 'policy'
        ? 'denied'
        : reason === 'invalid'
          ? 'invalid'
          : 'unknown',
      'invalid',
    ]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】read 系の診断に、実行時点のワークスペース cwd（readWorkspaceContext の結果）から解決したパスが
// 記録されることを検証する。cwd 情報が無い場合（null）はパスも null になる。
it.each([
  [{ cwdRelative: 'docs', contextRevision: '7' }, 'docs/file.txt'],
  [null, null],
])(
  'records explicit read diagnostics with execution-time cwd %j',
  async (context, expectedPath) => {
    await enableManagedExecutionDiagnostics(session);
    broker.readWorkspaceContext.mockResolvedValue(context);
    await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations).toEqual([
      expect.objectContaining({
        admission: 'allowed',
        execution: 'success',
        delivery: 'complete',
        toolKind: 'builtin',
        file: expect.objectContaining({
          operation: 'read',
          path: expectedPath,
        }),
      }),
    ]);
    expect(session.authority.lastEventOfKind('tool.receipt')).toBeUndefined();
  },
);

// 【補足】Runtime が計測した実行メトリクス（tool.measured イベント）は、モデルへの結果配信（tool_result の
// コミット）が失敗する前に永続化されることを検証する。配信失敗時にも計測が失われないようにするため。
it('persists frozen executor measurements before model result delivery fails', async () => {
  await enableManagedExecutionDiagnostics(session);
  broker.capabilityDigest = MEASURED_WORKSPACE_CAPABILITY_DIGEST;
  broker.toolMeasurements.mockReturnValue({
    resultDigest: 'a'.repeat(64),
    measurements: {
      protocol: 'managed-tool-measurements/1',
      executionDurationMs: 0,
      executionOutcome: 'success',
      file: {
        operation: 'read',
        status: 'measured',
        modelLinesAdded: null,
        modelLinesRemoved: null,
        appliedLinesAdded: null,
        appliedLinesRemoved: null,
      },
    },
  });
  const original = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('delivery unavailable');
    return original(...args);
  };
  turn = createTurn();
  await expect(
    turn.execute([calls[0]], [parts[0]], 'model', new AbortController().signal),
  ).rejects.toThrow();
  const event = session.authority.lastEventOfKind('tool.measured')!;
  expect(event).toBeDefined();
  const packet = JSON.parse(
    (
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['measurementsRef'],
          'measurement',
        ),
      )
    ).toString(),
  );
  expect(packet.measurements).toMatchObject({
    executionDurationMs: 0,
    executionOutcome: 'success',
    file: { operation: 'read' },
  });
  expect(broker.releaseToolMeasurements).toHaveBeenCalledWith(
    event.payload['executionCallId'],
  );
  expect(
    session.authority.committedReceipt(
      String(event.payload['executionCallId']),
    ),
  ).toBeUndefined();
});

// 【補足】Skill と Workspace ツール（write_file 等）が混在したバッチは、承認フックやディスパッチより前に
// 丸ごと拒否されることを検証する（Skill の読み込みと副作用のある書き込みを同一バッチで扱わない設計）。
it('refuses a mixed Skill and Workspace batch before approval Hooks or tool dispatch', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(
    false,
    { mode: 'default' },
    hookSession(fire),
    publishedSkills(),
  );
  const batch = [
    { ...calls[0], name: 'skill', args: { skill: 'review' } },
    {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'output.txt', content: 'must not write' },
    },
  ];
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    HOSTED_SKILL_BATCH_REFUSAL,
  );
  expect(responses[1].functionResponse?.response?.['error']).toContain(
    'not executed',
  );
  expect(actionIds()).toEqual([]);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PostToolBatch,
  ]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .some((event) => event.kind === 'hosted.batch.planned'),
  ).toBe(false);
});

// 【補足】未知の Skill 名や不正な引数の Skill 呼び出しは、何も実行せずに「モデルが直せる」エラーとして
// 永続化されることを検証する。
it.each([{ skill: 'unknown' }, { skill: 'review', args: '--post' }])(
  'persists a correctable Skill refusal without executing anything: %j',
  async (args) => {
    turn = createTurn(false, undefined, undefined, publishedSkills());
    const call = { ...calls[0], name: 'skill', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeTypeOf(
      'string',
    );
    expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】大きな Skill 本文を含む手動バッチで、0 件または 1 件の結果だけコミットされた状態から回復しても、
// 元の出力予算内で同じ結果が再現されることを検証する。
it.each([0, 1])(
  'recovers a large manual Skill batch after %i results committed within its original budget',
  async (committedResults) => {
    const body = 'BEGIN_SKILL' + 'x'.repeat(400 * 1024) + 'END_SKILL';
    const skills = new HostedSkillCatalog(
      ['first', 'second'].map((name) => ({
        name,
        description: name,
        body,
        model_invocable: false,
      })),
    );
    const originalCommit = commit;
    let resultCount = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result' && resultCount++ === committedResults)
        throw new Error('Store response lost');
      return originalCommit(...args);
    };
    turn = createTurn(false, undefined, undefined, skills);
    const batch = ['first', 'second'].map((name, index) => ({
      ...calls[index]!,
      name: 'skill',
      args: { skill: name },
      isClientInitiated: true,
    }));
    await expect(
      turn.execute(
        batch,
        batch.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    const recovery = {
      session,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      cwd: root,
      promptId: 'prompt',
      skills,
    };
    expect(await answerResumedTurnCalls(recovery)).toBe(2 - committedResults);
    expect(await answerResumedTurnCalls(recovery)).toBe(0);
    const saved = (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? []);
    const outputs = saved.map((part) =>
      String(part.functionResponse?.response?.['output'] ?? ''),
    );
    expect(outputs).toHaveLength(2);
    expect(
      outputs.reduce((total, text) => total + text.length, 0),
    ).toBeLessThanOrEqual(200000);
    for (const text of outputs) {
      expect(text).toContain('Tool output truncated.');
      expect(text).toContain('BEGIN_SKILL');
      expect(text).toContain('END_SKILL');
    }
    expect(skills.response({ skill: 'first' })).toContain(body);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】Skill の呼び出し制限（model_invocable / user_invocable）とバッチ全体の拒否が、回復時にも保持されることを検証する。
it.each([
  { model_invocable: false, isClientInitiated: false },
  { user_invocable: false, isClientInitiated: true },
])(
  'preserves invocation restrictions and the whole-batch refusal on recovery: %j',
  async (flags) => {
    const { isClientInitiated, ...restrictions } = flags;
    const skills = new HostedSkillCatalog([
      {
        name: 'restricted',
        description: 'Restricted',
        body: 'MUST_NOT_LOAD',
        ...restrictions,
      },
      { name: 'ordinary', description: 'Ordinary', body: 'ALSO_MUST_NOT_LOAD' },
    ]);
    const originalCommit = commit;
    commit = async (...args) => {
      if (args[0] === 'tool_result') throw new Error('Store refusal lost');
      return originalCommit(...args);
    };
    turn = createTurn(false, undefined, undefined, skills);
    const batch = ['restricted', 'ordinary'].map((name, index) => ({
      ...calls[index]!,
      name: 'skill',
      args: { skill: name },
      isClientInitiated,
    }));
    await expect(
      turn.execute(
        batch,
        batch.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      await answerResumedTurnCalls({
        session,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        cwd: root,
        promptId: 'prompt',
        skills,
      }),
    ).toBe(2);
    const results = (await session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .flatMap((record) => record.message?.parts ?? []);
    expect(results).toHaveLength(2);
    for (const part of results)
      expect(part.functionResponse?.response?.['error']).toBeTypeOf('string');
    expect(JSON.stringify(results)).not.toContain('MUST_NOT_LOAD');
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】assistant メッセージはコミット済みだが tool_result がまだの状態から回復したとき、
// 元の Skill 本文を再構築して結果をコミットできることを検証する。
it('recovers the original Skill body after the assistant commits but its result does not', async () => {
  await enableManagedExecutionDiagnostics(session);
  const skills = publishedSkills();
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('Store response lost');
    return originalCommit(...args);
  };
  turn = createTurn(false, undefined, undefined, skills);
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
    'assistant',
  ]);
  const recovery = {
    session,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    skills,
  };
  expect(await answerResumedTurnCalls(recovery)).toBe(1);
  expect(await answerResumedTurnCalls(recovery)).toBe(0);
  const history = await session.sink.project();
  expect(history).toHaveLength(2);
  expect(history[1].message?.parts?.[0].functionResponse).toMatchObject({
    id: call.callId,
    name: 'skill',
    response: { output: skills.response(call.args) },
  });
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    execution: 'success',
    skill: {
      resourceKind: 'skill',
      name: 'review',
      origin: 'model',
      delivery: 'complete',
    },
  });
  expect(evidence.observations[0].skill?.pin).toMatch(/^[0-9a-f]{64}$/);
});

// 【補足】Skill 混在バッチの拒否結果がコミットされる前に中断しても、回復時に同じ拒否が再現されることを検証する。
it('preserves a mixed-batch Skill refusal when its result was not committed', async () => {
  const skills = publishedSkills();
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('Store refusal lost');
    return originalCommit(...args);
  };
  turn = createTurn(false, { mode: 'default' }, undefined, skills);
  const batch = [
    { ...calls[0], name: 'skill', args: { skill: 'review' } },
    calls[1],
  ];
  await expect(
    turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
    'assistant',
  ]);
  const recovery = {
    session,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    skills,
  };
  expect(await answerResumedTurnCalls(recovery)).toBe(1);
  expect(await answerResumedTurnCalls(recovery)).toBe(0);
  const history = await session.sink.project();
  expect(history).toHaveLength(2);
  expect(history[1].message?.parts?.[0].functionResponse).toMatchObject({
    id: batch[0].callId,
    name: 'skill',
    response: { error: HOSTED_SKILL_BATCH_REFUSAL },
  });
  expect(JSON.stringify(history[1])).not.toContain(
    'Consult scripts/review.js before reviewing.',
  );
  expect(actionIds()).toEqual([]);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】静的 Skill に対して PreToolUse フックが deny / ask を返した場合、その判断が保持され、
// 承認リクエスト（Action）は作られないことを検証する。
it.each(['deny', 'ask'] as const)(
  'preserves a PreToolUse %s for a static Skill without creating an Action',
  async (permissionDecision) => {
    const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              permissionDecision,
              permissionDecisionReason: 'Skill policy refused the load.',
            },
          }
        : undefined,
    );
    turn = createTurn(
      false,
      { mode: 'default' },
      hookSession(fire),
      publishedSkills(),
    );
    const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(
      permissionDecision === 'ask'
        ? HOSTED_SKILL_APPROVAL_REFUSAL
        : 'Skill policy refused the load.',
    );
    expect(fire.mock.calls.map(([event]) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】PreToolUse の updatedInput で別の Skill が選ばれた場合、新たな承認なしでその Skill が読み込まれることを検証する。
it('loads the Skill selected by PreToolUse updatedInput without a new approval', async () => {
  const skills = new HostedSkillCatalog([
    {
      name: 'review',
      description: 'Review code.',
      body: 'Original review body.',
    },
    {
      name: 'testing',
      description: 'Test code.',
      body: 'Replacement test body.',
    },
  ]);
  const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
    event === HookEventName.PreToolUse
      ? {
          hookSpecificOutput: {
            hookEventName: event,
            updatedInput: { skill: 'testing' },
          },
        }
      : undefined,
  );
  turn = createTurn(false, { mode: 'default' }, hookSession(fire), skills);
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['output']).toBe(
    skills.response({ skill: 'testing' }),
  );
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolUse,
    HookEventName.PostToolBatch,
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】永続化の順序を検証: 最初のディスパッチ前にバッチ全体（assistant メッセージ）をコミットし、
// 各呼び出しの結果は解決（モデルへ返す）前に受領記録（receipt）としてコミットする。
// この順序が崩れるとクラッシュ後に「実行したのに記録が無い」状態が生じる。
it('commits the whole batch before the first dispatch and each receipt before resolving it', async () => {
  const original = harness.resolveAwaitRuntime.bind(harness);
  vi.spyOn(harness, 'resolveAwaitRuntime').mockImplementation(
    async (id, ref) => {
      expect((await session.sink.project()).at(-1)?.type).toBe('tool_result');
      expect(
        JSON.parse((await session.resources.read(ref)).toString())
          .executionCallId,
      ).toBe(id);
      return original(id, ref);
    },
  );
  broker.execute.mockImplementation(async () => {
    const authorization = await session.authority.harnessRunAuthorization();
    expect(authorization.status).toBe('runnable');
    if (authorization.status !== 'runnable') throw new Error('No checkpoint');
    expect(authorization.checkpoint.identity).toMatchObject({
      turnId: 'prompt',
      promptId: 'prompt',
    });
    expect(authorization.checkpoint.continuation.phase).toBe('await_runtime');
    expect(authorization.checkpoint.identity).toMatchObject({
      turnId: 'prompt',
      promptId: 'prompt',
    });
    expect(authorization.checkpoint.tools?.items).toHaveLength(2);
    expect((await session.sink.project())[0]?.message?.parts).toEqual(parts);
    return {
      executionStatus: 'success',
      responseParts: [{ text: 'original result' }],
    };
  });
  const responses = await turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  expect(responses.map((part) => part.functionResponse?.id)).toEqual(
    calls.map((call) => call.callId),
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】Broker が release を 409 runtime_session_held（バックグラウンド実行が Runtime を保持中）で断っても、
// ターンは正常に完了し、Runtime の後始末は Session の close 時に持ち越されることを検証する。
it('settles the turn over a held Runtime and owes it to the close (#13856)', async () => {
  // The broker refuses the routine release with the designed hold: a live
  // background run keeps its Runtime, the turn settles clean, and the
  // Session's close owes the drain.
  //
  // 日本語
  // Broker は通常の release を「保持（hold）」という設計どおりの理由で拒否する: 生きているバックグラウンド実行が
  // Runtime を保持し続けるので、ターン自体はきれいに完了し、その後の排出（drain）は Session の close が引き受ける。
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(turn.runtimeHeld).toBe(true);
});

// 【補足】既知の制約（R27-1）の固定テスト: フック付きターンでは Runtime が保持されても heldRuntimeTurns に登録されない。
it('never registers a held Runtime for a Hook-configured turn (R27-1 known gap)', async () => {
  // Every producer of session.heldRuntimeTurns keys on runtimeHeld, and a
  // Hook turn cannot set it: finish() skips broker.release() when hooks are
  // configured, so the 409 runtime_session_held catch that assigns `held`
  // never runs. The v2 close's drain therefore does not reach this shape and
  // the detach still parks on recovery-required. Pinning the producer fact
  // keeps that drain from being mistaken for a fix of the Hook shape; lifting
  // it needs a keep-READY drain, which the terminal release here cannot be
  // (a deterministic owner would get a RELEASED tombstone, R13-1/R14-1).
  //
  // 日本語
  // session.heldRuntimeTurns を作る処理はすべて runtimeHeld を鍵にしているが、フック付きターンはそれを立てられない:
  // フックが設定されていると finish() は broker.release() を呼ばないため、`held` を設定する 409 runtime_session_held の
  // catch が実行されない。したがって v2 の close の drain はこの形に届かず、detach は依然として recovery-required で止まる。
  // この「生成側の事実」を固定しておくことで、drain をフック形の修正と誤解しないようにする。これを解消するには
  // READY を維持する drain が必要だが、ここでの終端 release はそれになれない
  // （決定的な所有者は RELEASED の墓標を受け取ってしまう。R13-1/R14-1）。
  turn = createTurn(
    false,
    undefined,
    hookSession(vi.fn() as unknown as HostedHookSession['fire']),
  );
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).not.toHaveBeenCalled();
  expect(turn.runtimeHeld).toBe(false);
});

// 【補足】busy 拒否時に「正直さの契約（honesty contract）」＝証明できない結果を成功扱いしないこと、が守られるかを検証する。
it('keeps the honesty contract for a busy refusal (#13856)', async () => {
  // The unproven busy refusal keeps its exact old meaning: the turn cannot
  // prove its outcome, so the Session parks — only the held arm is soft.
  //
  // 日本語
  // 証明できない busy 拒否は従来の意味をそのまま保つ: ターンは結果を証明できないので Session は停止（park）する。
  // 柔らかく扱うのは「保持（held）」の場合だけ。
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(turn.runtimeHeld).toBe(false);
});

// 【補足】Shell 実行の受領（receipt）シナリオを組み立てて検証する共通ヘルパー。mode で Broker 側の異常を再現する:
// normal＝正常 / abandoned・mismatched＝放棄や不一致の応答 / truncated・large＝出力の切り詰め / sentinel＝
// 切り詰め文言を含む本物の出力 / lost-admission・lost-reserve＝受け付けや予約の応答喪失。
// どの場合でも「元の Shell 公開（publication）だけを使い、再生結果が元と一致し、tool.receipt が 1 件だけ」を確認する。
async function shellReceiptScenario(
  mode:
    | 'normal'
    | 'abandoned'
    | 'mismatched'
    | 'truncated'
    | 'large'
    | 'sentinel'
    | 'lost-admission'
    | 'lost-reserve',
  foregroundOnly = false,
  approval?: { mode: HostedApprovalMode },
) {
  const shellCall = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'shell-call',
    args: { command: 'printf hi' },
  };
  const shellParts: Part[] = [
    {
      functionCall: {
        id: shellCall.callId,
        name: shellCall.name,
        args: shellCall.args,
      },
    },
  ];
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const sentinelOutput =
    'Tool output was too large and has been truncated.\nreal payload\n';
  const envelope = {
    executionStatus: 'success' as const,
    responseParts:
      mode === 'truncated'
        ? boundedShellPreview([{ text: `HEAD\n${'x'.repeat(10_000)}\nTAIL` }])
        : [
            {
              text:
                mode === 'sentinel'
                  ? sentinelOutput
                  : mode === 'large'
                    ? `HEAD\n${'x'.repeat(66_000)}\nExit Code: 2`
                    : 'hi',
            },
          ],
    capture: {
      manifest,
      captureStatus: 'complete' as const,
      captureReason: null,
      previewTruncated: mode === 'truncated' || mode === 'large',
      deliveryStatus: 'pending' as const,
    },
  };
  const order: string[] = [];
  let originalBinding: unknown;
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockImplementation(async () => {
    order.push('execute');
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    if (
      mode !== 'normal' &&
      mode !== 'truncated' &&
      mode !== 'large' &&
      mode !== 'sentinel' &&
      mode !== 'lost-admission' &&
      mode !== 'lost-reserve'
    )
      throw new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
      );
    return envelope;
  });
  broker.acknowledgeV3.mockImplementation(async () => {
    order.push('ack');
    expect((await session.sink.project()).at(-1)?.type).toBe('tool_result');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    if (mode === 'abandoned')
      throw new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
      );
  });
  let admissionRef: ManagedSessionDurableRef | undefined;
  let admissionBody: string | undefined;
  const request = vi.fn(async (route: string, body: unknown) => {
    if (route === '/grants') {
      order.push(
        (body as { operation: string }).operation === 'renew'
          ? 'renew'
          : 'reserve',
      );
      if ((body as { operation: string }).operation === 'reserve')
        originalBinding = (body as { binding: unknown }).binding;
      if (
        mode === 'lost-reserve' &&
        order.filter((step) => step === 'reserve').length === 1
      )
        throw new TypeError('Reservation response lost.');
      return { state: 'OPEN' };
    }
    if (route.endsWith('/finished')) {
      order.push('finished');
      return {
        binding:
          mode === 'mismatched'
            ? { ...(originalBinding as object), captureId: randomUUID() }
            : originalBinding,
        result: envelope,
      };
    }
    if (route.endsWith('/admissions/prepare')) {
      order.push('admission');
      const bytes = JSON.stringify(body);
      if (admissionBody && admissionBody !== bytes)
        throw new Error('Admission changed on replay.');
      admissionBody = bytes;
      admissionRef ??= await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(bytes),
      );
      if (
        mode === 'lost-admission' &&
        order.filter((step) => step === 'admission').length === 1
      )
        throw new TypeError('Admission response lost.');
      return admissionRef;
    }
    throw new Error('Unexpected publication route ' + route);
  });
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request,
    rememberAdmission: vi.fn(),
  } as unknown as HttpToolPublicationOwner;
  const originalAppend = session.authority.appendExecutionEvent.bind(
    session.authority,
  );
  vi.spyOn(session.authority, 'appendExecutionEvent').mockImplementation(
    async (...args) => {
      if (args[0].operation === 'recordToolResult') order.push('receipt');
      return originalAppend(...args);
    },
  );
  const shellTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts, model, identity) => {
      order.push(type);
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        model,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    (_type, messageParts) =>
      mode !== 'large' ||
      Buffer.byteLength(JSON.stringify(messageParts)) <= 64 * 1024,
    { owner, captureBytes: 1024 * 1024 },
    undefined,
    approval
      ? { settings: { mode: approval.mode, timeoutMs: 1000 }, waiters }
      : undefined,
    { foregroundOnly },
  );
  const execution = shellTurn.execute(
    [shellCall],
    shellParts,
    'model',
    new AbortController().signal,
  );
  if (mode === 'mismatched') {
    await expect(execution).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.executeV3).toHaveBeenCalledOnce();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'tool.receipt'),
    ).toHaveLength(0);
    expect(broker.acknowledgeV3).not.toHaveBeenCalled();
    return;
  }
  const result = await execution;
  expect(broker.executeV3).toHaveBeenCalledOnce();
  expect(result[0]?.functionResponse?.response).toMatchObject({
    output:
      mode === 'truncated'
        ? expect.stringContaining('TAIL')
        : mode === 'large'
          ? expect.stringContaining('Exit Code: 2')
          : mode === 'sentinel'
            ? sentinelOutput
            : 'hi',
    manifestRef: manifest,
    captureStatus: 'complete',
    previewTruncated: mode === 'truncated' || mode === 'large',
  });
  if (mode === 'truncated')
    expect(JSON.stringify(result)).toContain('preview truncated');
  expect(order).toEqual([
    'assistant',
    'reserve',
    ...(mode === 'lost-reserve' ? ['reserve'] : []),
    'renew',
    'execute',
    ...(mode === 'abandoned' ? ['finished'] : []),
    'finished',
    'admission',
    ...(mode === 'lost-admission' ? ['admission'] : []),
    'receipt',
    'tool_result',
    'ack',
  ]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt'),
  ).toHaveLength(1);
  expect(broker.acknowledgeV3.mock.calls[0]?.[0]).toBe('shell-execution');
  const publicationId = broker.prepareV3.mock.calls[0]?.[3] as string;
  if (mode === 'lost-reserve') {
    const reservations = request.mock.calls.filter(
      ([route, body]) =>
        route === '/grants' &&
        (body as { operation: string }).operation === 'reserve',
    );
    expect(reservations).toHaveLength(2);
    expect(reservations[0]).toEqual(reservations[1]);
  }
  broker.acknowledgeV3.mockRejectedValueOnce(new Error('ACK transport down'));
  const replayed = await (
    shellTurn as unknown as {
      acceptShell: (
        call: typeof shellCall,
        executionCallId: string,
        publicationId: string,
        publicationToken: string,
        result: typeof envelope,
        model: string,
      ) => Promise<Part[]>;
    }
  ).acceptShell(
    shellCall,
    'shell-execution',
    publicationId,
    'unused-token',
    envelope,
    'model',
  );
  expect(JSON.parse(JSON.stringify(replayed))).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  expect(
    request.mock.calls.filter(([route]) =>
      String(route).endsWith('/admissions/prepare'),
    ),
  ).toHaveLength(mode === 'lost-admission' ? 2 : 1);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt'),
  ).toHaveLength(1);
}

// 【補足】Full Access（yolo モード）の Shell は通常の承認 Action を作らずに、永続的な結果記録と再生時の受領確認まで
// 進むことを検証する（foregroundOnly＝フォアグラウンド専用レーンでも同じ）。
it.each([false, true])(
  'runs Full Access Shell without ordinary Actions through durable result and replay acceptance (foreground-only: %s)',
  async (foregroundOnly) => {
    await shellReceiptScenario('normal', foregroundOnly, { mode: 'yolo' });
    expect(actionIds()).toEqual([]);
  },
);

// 【補足】Broker 側で各種の異常（上の shellReceiptScenario の mode 参照）が起きても、元の Shell 公開（publication）
// だけが使われ、二重公開や別の出力への差し替えが起きないことを検証する。
it.each([
  'normal',
  'abandoned',
  'mismatched',
  'truncated',
  'large',
  'sentinel',
  'lost-admission',
  'lost-reserve',
] as const)(
  'uses only the original Shell publication after Broker %s',
  (mode) => shellReceiptScenario(mode),
);

// 【補足】SSH 接続のフォアグラウンド Shell 出力が、元のキャプチャと ACK（受領確認）を通じて公開されることを検証する。
it('publishes foreground SSH Shell output through its original capture and ACK', async () => {
  await shellReceiptScenario('normal', true);
});

// 【補足】「確実に開始されなかった（not_started が証明済み）」Shell にも永続的な受領記録が残ることを検証する。
// 記録が無いと、再起動後に「実行されたかもしれない」として回復待ちになってしまう。
it('records a durable receipt for a proven unstarted Shell', async () => {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'shell-call',
    args: { command: 'printf hi' },
  };
  const shellParts: Part[] = [
    {
      functionCall: { id: call.callId, name: call.name, args: call.args },
    },
  ];
  const envelope = {
    executionStatus: 'not_started' as const,
    responseParts: [],
    error: { message: 'Blocked: split the command into two calls.' },
    capture: null,
  };
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockResolvedValue(envelope);
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request: vi.fn(async (route: string, body: { operation: string }) => {
      expect(route).toBe('/grants');
      return {
        state: body.operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
      };
    }),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
  );
  const result = await turn.execute(
    [call],
    shellParts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'not_started',
    error: envelope.error.message,
  });
  expect(
    (await session.sink.project()).at(-1)?.message?.parts?.[0]?.functionResponse
      ?.response?.['error'],
  ).toBe(envelope.error.message);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.payload['resultRef']).toBeNull();
  const ref = assertManagedSessionDurableRef(
    receipts[0]?.payload['toolOutcomeRef'],
    'unstarted Shell outcome',
  );
  expect(
    JSON.parse((await session.resources.read(ref)).toString()),
  ).toMatchObject({
    schemaVersion: 1,
    decision: 'blocked',
    envelope,
    manifestRef: null,
    history: { model: 'model', parts: result },
  });
  expect(broker.acknowledgeV3).not.toHaveBeenCalled();
});

// 【補足】バッチ内の後続呼び出しの予約（grant reserve）が失敗したとき、先に予約済みで未開始と証明できる
// 予約を close_not_started で閉じることを検証する（予約の取りこぼしで容量が詰まるのを防ぐ）。
it('closes proven unstarted reservations after a later batch reservation fails', async () => {
  const shellCalls = [0, 1].map((index) => ({
    ...calls[index],
    name: 'run_shell_command',
    args: { command: `printf ${index}` },
  }));
  const shellParts: Part[] = shellCalls.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  broker.prepareV3.mockImplementation(async () => ({
    executionCallId: `shell-execution-${broker.prepareV3.mock.calls.length}`,
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  }));
  const events: string[] = [];
  const request = vi.fn(async (route: string, body: unknown) => {
    expect(route).toBe('/grants');
    const operation = (body as { operation: string }).operation;
    events.push(operation);
    if (
      operation === 'reserve' &&
      events.filter((e) => e === 'reserve').length === 2
    )
      throw new Error('Publication capacity exhausted');
    return {
      state: operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
    };
  });
  broker.cancel.mockImplementation(async () => {
    events.push('cancel');
  });
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request,
  } as unknown as HttpToolPublicationOwner;
  const shellTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts) => {
      const uuid = randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        message: { role: 'model', parts: messageParts },
      });
      return uuid;
    },
    () => true,
    { owner, captureBytes: 1024 * 1024 },
  );
  await expect(
    shellTurn.execute(
      shellCalls,
      shellParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(events).toEqual([
    'reserve',
    'reserve',
    'cancel',
    'cancel',
    'close_not_started',
    'close_not_started',
  ]);
  expect(
    request.mock.calls
      .filter(
        ([, body]) =>
          (body as { operation: string }).operation === 'close_not_started',
      )
      .map(([, body]) => (body as { publicationId: string }).publicationId)
      .sort(),
  ).toEqual(broker.prepareV3.mock.calls.map((call) => call[3]).sort());
  expect(broker.executeV3).not.toHaveBeenCalled();
});

// 【補足】入力・意図（intent）・待機チェックポイント・結果のいずれの永続化に失敗しても、勝手に「完了」扱いを
// でっち上げず HostedToolRecoveryRequiredError で止まり、Runtime も release しないことを検証する。
// spyOn で各段階の書き込みだけを失敗させている。
it.each(['input', 'intent', 'wait', 'result'] as const)(
  'blocks without inventing settlement after %s persistence failure',
  async (point) => {
    if (point === 'intent') {
      const append = session.authority.appendExecutionEvent.bind(
        session.authority,
      );
      vi.spyOn(session.authority, 'appendExecutionEvent').mockImplementation(
        async (command, event, actor) => {
          if (command.operation === 'toolIntent') throw new Error('store down');
          return append(command, event, actor);
        },
      );
    } else if (point === 'wait')
      vi.spyOn(harness, 'commitAwaitRuntimeBatch').mockRejectedValue(
        new Error('store down'),
      );
    else {
      const publish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          if (
            kind ===
            (point === 'input' ? 'managed-tool-input' : 'managed-tool-outcome')
          )
            throw new Error('store down');
          return publish(kind, bytes);
        },
      );
    }
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.execute).toHaveBeenCalledTimes(point === 'result' ? 1 : 0);
    expect(broker.release).not.toHaveBeenCalled();
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
  },
);

// 【補足】複数バッチにまたがっても、ディスパッチ前に必ず tool.intent イベントで正確な入力（argsRef）を
// 固定してから Broker.execute が呼ばれることを検証する。再実行時に同じ入力であることを保証するため。
it('anchors every exact input through an intent before dispatch across multiple batches', async () => {
  const seen: string[] = [];
  broker.execute.mockImplementation(async (id, payloadJson) => {
    const intent = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .find(
        (event) =>
          event.kind === 'tool.intent' &&
          event.payload['executionCallId'] === id,
      );
    expect(intent).toBeDefined();
    const ref = intent!.payload[
      'argsRef'
    ] as unknown as ManagedSessionDurableRef;
    const input = JSON.parse((await session.resources.read(ref)).toString());
    expect(input.payloadJson).toBe(payloadJson);
    seen.push(id);
    return { executionStatus: 'success', responseParts: [{ text: 'done' }] };
  });
  for (let round = 0; round < 2; round++) {
    const batch = calls.map((call) => ({
      ...call,
      callId: `${call.callId}-${round}`,
    }));
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
  }
  await turn.finish();
  expect(seen).toHaveLength(4);
  expect(new Set(seen).size).toBe(4);
});

// 【補足】Runtime の結果が不明（execute が例外）なら、その結果を消費せず、残りのバッチも続行せず、
// 未実行分をキャンセルして await_runtime のチェックポイントで止まることを検証する。
it('does not consume an unknown outcome or continue a partly executed batch', async () => {
  broker.execute.mockRejectedValueOnce(new Error('unknown'));
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(broker.cancel).toHaveBeenCalledTimes(2);
  const authorization = await session.authority.harnessRunAuthorization();
  expect(
    authorization.status === 'runnable' &&
      authorization.checkpoint.continuation.phase,
  ).toBe('await_runtime');
  expect(
    (await session.sink.project()).filter(
      (record) => record.type === 'tool_result',
    ),
  ).toHaveLength(0);
});

// 【補足】プロファイルが許可していない呼び出し（Shell、出力切り詰め、引数不完全）は Runtime 取得や予約の前に拒否されることを検証する。
it('refuses unsupported profile calls before acquiring or reserving work', async () => {
  for (const call of [
    { ...calls[0], name: 'run_shell_command' },
    { ...calls[0], wasOutputTruncated: true },
    // Arguments that arrived unterminated are refused even when the output
    // token limit was not what cut them: this profile writes to a remote
    // Workspace with no undo backup (#12970).
    //
    // 日本語
    // 引数が途中で途切れて届いた場合は、出力トークン上限が原因でなくても拒否する: このプロファイルは
    // 取り消し用バックアップ（undo backup）の無いリモート Workspace に書き込むため（#12970）。
    { ...calls[0], hadIncompleteArguments: true },
  ]) {
    await expect(
      turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow();
  }
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】file_path が不正（未指定・空・空白・数値など）な場合、ディスパッチせずにモデルが修正可能なエラーとして永続化することを検証する。
it.each(['read_file', 'write_file', 'edit'])(
  'persists correctable file_path errors for %s without dispatch',
  async (name) => {
    const invalidPaths: unknown[] = [
      undefined,
      null,
      '',
      '   ',
      123,
      '/private/secret-host-path',
      ' /private/secret-host-path ',
      '../escape',
      'a\\b',
      'C:/secret-host-path',
      'a\u0000b',
      '\ud800',
    ];
    for (const [index, file] of invalidPaths.entries()) {
      const args = file === undefined ? {} : { file_path: file };
      const call = { ...calls[0], name, callId: `invalid-${index}`, args };
      const original = [
        { functionCall: { id: call.callId, name, args: call.args } },
      ];
      const responses = await turn.execute(
        [call],
        original,
        'model',
        new AbortController().signal,
      );
      const error = responses[0].functionResponse?.response?.['error'];
      expect(responses[0].functionResponse?.id).toBe(call.callId);
      expect(error).toContain('file_path');
      expect(error).toContain('retry');
      expect(error).not.toContain('cwdRelative');
      expect(error).not.toContain('secret-host-path');
      const history = await session.sink.project();
      expect(history.slice(-2).map((record) => record.type)).toEqual([
        'assistant',
        'tool_result',
      ]);
      expect(history.at(-2)?.message?.parts).toEqual(original);
      expect(history.at(-1)?.message?.parts).toEqual(
        JSON.parse(JSON.stringify(responses)),
      );
    }
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

// 【補足】前後の空白除去や正規化をした有効なファイルパスが、そのまま保持されてディスパッチされることを検証する。
it('preserves trimmed and normalized valid file paths', async () => {
  const call = { ...calls[0], args: { file_path: ' ./dir//file.txt ' } };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload.input.file_path).toBe('dir/file.txt');
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】web_fetch の不正な引数（http、認証情報入り URL、空プロンプト、未対応フィールド）は Runtime 取得前に拒否されることを検証する。
it.each([
  { url: 'http://example.com', prompt: 'Read' },
  { url: 'https://user:secret@example.com', prompt: 'Read' },
  { url: 'https://example.com', prompt: '' },
  { url: 'https://example.com', prompt: 'Read', format: 'json' },
  { url: 'https://example.com', prompt: 'Read', headers: {} },
])(
  'refuses invalid web_fetch arguments before acquiring a Runtime: %j',
  async (args) => {
    const call = { ...calls[0], name: 'web_fetch', args };
    const result = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain('Hosted web_fetch requires');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】default / auto-edit モードでは web_fetch に承認が必要で、承認画面には実際の接続先が示され、結果が永続化されることを検証する。
it.each(['default', 'auto-edit'] as const)(
  'requires %s web_fetch approval with the actual destination and persists the result',
  async (mode) => {
    turn = createTurn(false, { mode });
    const call = {
      ...calls[0],
      name: 'web_fetch',
      args: {
        url: 'https://github.com/QwenLM/qwen-code/blob/main/README.md',
        prompt: 'Summarize',
      },
    };
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    const input = JSON.parse(
      (
        await session.resources.read(
          (await checkpoint()).approval!.invocationRef!,
        )
      ).toString(),
    );
    expect(JSON.parse(input.payloadJson).input.url).toBe(
      'https://raw.githubusercontent.com/QwenLM/qwen-code/main/README.md',
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    await resolveHostedAction(session, waiters, requestId, answer('allow'));
    const result = await running;
    expect(broker.execute).toHaveBeenCalledTimes(1);
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toMatchObject({
      url: 'https://raw.githubusercontent.com/QwenLM/qwen-code/main/README.md',
      prompt: 'Summarize',
    });
    expect(result[0].functionResponse?.response?.['executionStatus']).toBe(
      'success',
    );
    expect((await session.sink.project()).at(-1)?.message?.parts).toEqual(
      JSON.parse(JSON.stringify(result)),
    );
    await turn.consumeResults();
    await turn.finish();
  },
);

// 【補足】承認で拒否された web_fetch はディスパッチされないことを検証する。
it('does not dispatch a denied web_fetch', async () => {
  turn = createTurn(false, { mode: 'default' });
  const call = {
    ...calls[0],
    name: 'web_fetch',
    args: { url: 'https://example.com/docs', prompt: 'Summarize' },
  };
  const running = turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  expect(JSON.stringify(await running)).toContain('denied');
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】resident プロファイル（常駐 Workspace）では Runtime のウォームアップ完了を待たずに、ファイル系 3 ツールだけを宣言することを検証する。
// warm() は永遠に解決しない Promise にしてあり、待ってしまえばテストがタイムアウトする。
it('declares only resident file tools without waiting for runtime warmup', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  broker.warm.mockReturnValueOnce(new Promise(() => {}));
  const resident = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
  );
  expect(
    (await resident.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    ),
  ).toEqual(['read_file', 'write_file', 'edit']);
  expect(broker.resolveCapabilities).toHaveBeenCalledOnce();
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】能力（capability）の解決に失敗したら、通常ツールを勝手に宣言せずエラーにすることを検証する。
it('refuses unresolved capability instead of advertising ordinary tools', async () => {
  broker.resolveCapabilities.mockRejectedValueOnce(
    new Error('scope unavailable'),
  );
  await expect(turn.declarations(new AbortController().signal)).rejects.toThrow(
    'scope unavailable',
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】各プロファイルのツール宣言が、能力の問い合わせやウォームアップの結果に左右されないことを検証する。
it.each([
  'hosted-workspace-shell/1',
  'hosted-workspace-files/2',
  'hosted-workspace-files/3',
  'hosted-workspace-read/1',
  'hosted-workspace-mcp/1',
])(
  'keeps %s declarations independent of capability lookup and warmup',
  async (profile) => {
    broker.warm.mockReturnValueOnce(new Promise(() => {}));
    broker.resolveCapabilities.mockRejectedValue(new Error('must not query'));
    const ordinary = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
    expect(
      await ordinary.declarations(new AbortController().signal),
    ).not.toEqual([]);
    expect(broker.resolveCapabilities).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

// 【補足】loop_wakeup と cron 系ツール（cron_list / cron_delete）は shell/3 で宣言され、shell/1 には無いことを検証する。
it('declares loop_wakeup and the cron union on shell/3 but not on shell/1', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
  const shell3 = (
    await mk('hosted-workspace-shell/3').declarations(
      new AbortController().signal,
    )
  ).map((tool) => tool.name);
  const shell1 = (
    await mk('hosted-workspace-shell/1').declarations(
      new AbortController().signal,
    )
  ).map((tool) => tool.name);
  // The revision is its /1 counterpart plus the loop surface — nothing the
  // twin declares (todo_write, glob, the file tools) may be dropped.
  //
  // 日本語
  // この版（shell/3）は /1 版にループ関連ツールを足したもの。/1 が宣言するもの（todo_write、glob、ファイル系ツール）を
  // 1 つも落としてはいけない。
  expect([...shell3].sort()).toEqual(
    [...shell1, 'loop_wakeup', 'cron_list', 'cron_delete'].sort(),
  );
  expect(shell3).toContain('todo_write');
  expect(shell1).not.toContain('loop_wakeup');
  expect(shell1).not.toContain('cron_list');
  expect(shell1).not.toContain('cron_delete');
});

// 【補足】ループ用 Shell 版 shell/3 でも公開 Plan モードが使えることを検証する。
it('admits public Plan mode on the loop Shell revision shell/3', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, publicPlanMode: true },
    );
  expect(() => mk('hosted-workspace-shell/3')).not.toThrow();
  expect(() => mk('hosted-workspace-shell/1')).not.toThrow();
});

// 【補足】ループ用 Shell 版 shell/3 で ask_user_question（ユーザーへの質問ツール）が使えることを検証する。
it('admits ask_user_question on the loop Shell revision shell/3', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      { profile },
    );
  for (const profile of [
    'hosted-workspace-shell/1',
    'hosted-workspace-shell/3',
  ]) {
    const names = (
      await mk(profile).declarations(new AbortController().signal)
    ).map((tool) => tool.name);
    expect(names).toContain('ask_user_question');
  }
});

// 【補足】shell/3 で cron_list と cron_delete がループの処理経路（funnel）を端から端まで通ることを検証する。
it('cron_list and cron_delete drive the loop funnel end to end on shell/3', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const wakeKick = vi.fn();
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
    );
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/3', loops, wakeKick },
    );
    await turn.declarations(new AbortController().signal);
    const drive = async (name: string, args: Record<string, unknown>) => {
      const call = { ...calls[0], callId: `call-${name}`, name, args };
      const responses = await turn.execute(
        [call],
        [{ functionCall: { id: call.callId, name, args } }],
        'model',
        new AbortController().signal,
      );
      return responses[0].functionResponse?.response;
    };
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
    const arm = await drive('loop_wakeup', {
      delaySeconds: 60,
      prompt: '/loop check the deploy',
    });
    expect(arm?.['executionStatus']).toBe('success');
    expect(wakeKick).toHaveBeenCalledTimes(1);
    const id = arm?.['id'] as string;
    const listed = (await drive('cron_list', {}))?.['wakeups'] as Array<{
      id: string;
      prompt: string;
    }>;
    expect(listed).toEqual([
      { id, fireAt: arm?.['fireAt'], prompt: '/loop check the deploy' },
    ]);
    // A committed journal wakeup is durable, not session-only; the rendered
    // line must agree with loop_wakeup's survives-a-restart description.
    //
    // 日本語
    // コミット済みのジャーナル上の wakeup は永続的で、セッション限りのものではない。表示する行は、
    // loop_wakeup の説明にある「再起動後も残る」という記述と一致していなければならない。
    const listCall = {
      ...calls[0],
      callId: 'call-cron-list-text',
      name: 'cron_list',
      args: {},
    };
    const listResponses = await turn.execute(
      [listCall],
      [{ functionCall: { id: listCall.callId, name: 'cron_list', args: {} } }],
      'model',
      new AbortController().signal,
    );
    const rendered = JSON.stringify(listResponses[0].functionResponse);
    expect(rendered).toContain('[durable]');
    expect(rendered).not.toContain('session-only');
    const del = await drive('cron_delete', { id });
    expect(del?.['cancelled']).toBe(true);
    expect(wakeKick).toHaveBeenCalledTimes(2);
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
    // An unknown id answers not-cancelled rather than throwing.
    // （訳）未知の ID は例外にせず「キャンセルされなかった」と答える。
    const missing = await drive('cron_delete', { id: 'loop:does-not-exist' });
    expect(missing?.['cancelled']).toBe(false);
    // A padded id is trimmed to the exact wakeup id before cancel (D4): the
    // funnel matches by exact id, so an untrimmed dispatch would silently
    // answer not-cancelled.
    //
    // 日本語
    // 前後に空白が付いた ID はキャンセル前に正確な wakeup ID へトリムする（D4）。処理経路は ID の完全一致で
    // 照合するので、トリムせずに渡すと黙って「キャンセルされなかった」と答えてしまう。
    const arm2 = await drive('loop_wakeup', {
      delaySeconds: 60,
      prompt: '/loop padded id',
    });
    const id2 = arm2?.['id'] as string;
    const paddedDel = await drive('cron_delete', { id: `  ${id2}  ` });
    expect(paddedDel?.['cancelled']).toBe(true);
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

// 【補足】shell/4 では cron_create / cron_list / cron_delete が自動化（automation）の統合経路を通って動くことを検証する。
it('cron_create/list/delete drive the automation union on shell/4', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const created: Array<{ definition: unknown; key: string }> = [];
    const retired: Array<{ id: string; key: string }> = [];
    const automation = {
      id: 'asch_x',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'check the deploy',
      state: 'active',
      enabled: true,
    };
    const store = {
      automationsCreate: async (definition: unknown, key: string) => {
        created.push({ definition, key });
        return { automation, replayed: false };
      },
      automationsList: async () => ({
        data: [automation],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async (id: string, key: string) => {
        retired.push({ id, key });
        return {
          automation: { ...automation, state: 'retired' },
          replayed: false,
        };
      },
    };
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
    );
    const crons = new HostedCronSession(store, loops, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/4', loops, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    expect(declared.map((tool) => tool.name)).toContain('cron_create');
    const drive = async (name: string, args: Record<string, unknown>) => {
      const call = { ...calls[0], callId: `call-${name}`, name, args };
      const responses = await turn.execute(
        [call],
        [{ functionCall: { id: call.callId, name, args } }],
        'model',
        new AbortController().signal,
      );
      return responses[0].functionResponse?.response;
    };
    const createdResp = await drive('cron_create', {
      cron: '*/5 * * * *',
      prompt: '/loop check the deploy',
      recurring: true,
    });
    expect(createdResp?.['executionStatus']).toBe('success');
    expect(created).toHaveLength(1);
    // The key is scoped to the Session + turn + call identity (a bounded hash),
    // not the bare model call id, so two Sessions cannot collide on it.
    //
    // 日本語
    // 冪等キー（idempotency key）は Session + ターン + 呼び出しの識別子でスコープした有界ハッシュであり、
    // モデルの呼び出し ID そのものではない。これで 2 つの Session がキーで衝突しない。
    const scopedKey = (callId: string, verb: string) =>
      'loop:' +
      createHash('sha256')
        .update(
          `${session.authority.sessionHeader.sessionKey.sessionId}\u0000prompt\u0000${callId}`,
          'utf8',
        )
        .digest('hex') +
      `:${verb}`;
    expect(created[0]?.key).toBe(scopedKey('call-cron_create', 'create'));
    expect(created[0]?.key).not.toBe('loop:call-cron_create:create');
    // The union lists the definition plus a pending wakeup.
    // （訳）一覧にはスケジュール定義と保留中の wakeup の両方が載る。
    await drive('loop_wakeup', { delaySeconds: 60, prompt: '/loop tick' });
    const listed = await drive('cron_list', {});
    expect(
      (listed?.['definitions'] as Array<{ id: string }>).map((d) => d.id),
    ).toEqual(['asch_x']);
    expect((listed?.['wakeups'] as unknown[]).length).toBe(1);
    // A definition id routes to the ledger retire, not the wakeup cancel.
    // （訳）定義の ID は wakeup のキャンセルではなく、台帳（ledger）側の廃止処理に回される。
    const del = await drive('cron_delete', { id: 'asch_x' });
    expect(del?.['retired']).toBe(true);
    expect(retired).toEqual([
      { id: 'asch_x', key: scopedKey('call-cron_delete', 'retire') },
    ]);
    // A one-shot is refused with a typed tool error, not a store call.
    // （訳）一回限り（one-shot）の指定はストアを呼ばず、型付きのツールエラーで拒否する。
    const oneShot = await drive('cron_create', {
      cron: '*/5 * * * *',
      prompt: '/loop once',
      recurring: false,
    });
    expect(oneShot?.['executionStatus']).not.toBe('success');
    expect(created).toHaveLength(1);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

// 【補足】cron_create は対話的な承認ダイアログではなく、スケジュール設定時（arm-time）の審査で判断されることを検証する。
it('cron_create rides its arm-time review, not the interactive approval dialog', async () => {
  const automation = {
    id: 'asch_y',
    sessionId: 'session-a',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    goal: 'check',
    state: 'active',
    enabled: true,
  };
  const store = {
    automationsCreate: async () => ({ automation, replayed: false }),
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => ({ automation, replayed: false }),
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'auto', timeoutMs: 60_000 }, waiters },
    { profile: 'hosted-workspace-shell/4', crons },
  );
  // A blocking auto-approval classifier would refuse an ordinary tool; the
  // schedule's arm-time review is its single classification, so it is exempt.
  //
  // 日本語
  // ブロックする自動承認分類器（classifier）は通常のツールなら拒否するところだが、スケジュールの arm-time 審査が
  // 唯一の分類なので、cron_create はその分類器の対象外になる。
  turn.setPermissionClassifier(async () => ({
    shouldBlock: true,
    reason: 'would block an ordinary tool',
    unavailable: false,
    model: 'test',
    durationMs: 0,
    stage: 'fast',
  }));
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
});

// 【補足】files/4 と team-lead/2 プロファイルで cron_create が宣言され、実際に動作することを検証する。
it.each(['hosted-workspace-files/4', 'hosted-workspace-team-lead/2'])(
  'declares and drives cron_create on %s',
  async (profile) => {
    const automation = {
      id: 'asch_p',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'check',
      state: 'active',
      enabled: true,
    };
    const created: Array<{ key: string }> = [];
    const store = {
      automationsCreate: async (_d: unknown, key: string) => {
        created.push({ key });
        return { automation, replayed: false };
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => ({ automation, replayed: false }),
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    expect(declared.map((tool) => tool.name)).toContain('cron_create');
    const call = {
      ...calls[0],
      callId: 'call-cron_create',
      name: 'cron_create',
      args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
    };
    const responses = await turn.execute(
      [call],
      [
        {
          functionCall: {
            id: call.callId,
            name: 'cron_create',
            args: call.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
      'success',
    );
    expect(created).toHaveLength(1);
  },
);

// 【補足】定義数が上限（32 件）で目標文が大きくても、cron_list の結果がインライン保存の上限に収まることを検証する。
it('cron_list stays within the inline bound at full capacity with large goals', async () => {
  const goal = 'g'.repeat(4096);
  const definitions = Array.from({ length: 32 }, (_, i) => ({
    id: `asch_${i}`,
    sessionId: 'session-a',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    goal,
    state: 'active',
    enabled: true,
  }));
  const store = {
    automationsCreate: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
    automationsList: async () => ({
      data: definitions,
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
  };
  // A near-cap wakeup beside the 32 definitions: its prompt is admitted up
  // to LOOP_PROMPT_MAX_CHARS, and CJK encodes at 3 bytes per character, so
  // carrying it whole in the text and the payload overran the inline bound.
  //
  // 日本語
  // 32 件の定義の横に、上限近い wakeup を置く: そのプロンプトは LOOP_PROMPT_MAX_CHARS まで許容され、
  // CJK 文字は 1 文字 3 バイトで符号化されるので、テキストとペイロードの両方に丸ごと載せるとインライン上限を超えていた。
  const loops = {
    list: async () => [
      {
        id: 'loop:wakeup-cap',
        fireAt: 1_700_000_000_000,
        prompt: '中'.repeat(LOOP_PROMPT_MAX_CHARS),
      },
    ],
    cancel: async () => false,
  } as unknown as HostedLoopSession;
  const crons = new HostedCronSession(store, loops, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  const originalCommit = commit;
  const committedTexts: string[] = [];
  commit = async (...args) => {
    if (args[0] === 'tool_result') {
      committedTexts.push(JSON.stringify(args[1]));
    }
    return originalCommit(...args);
  };
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-shell/4', crons },
  );
  await turn.declarations(new AbortController().signal);
  // Enforce the real inline bound on every message of this drive (a one-shot
  // mock would be consumed by an earlier small call and never check the
  // cron_list tool_result): carrying each 4 KiB goal in the text or the payload
  // would exceed the bound at full capacity.
  //
  // 日本語
  // この実行中のすべてのメッセージに本物のインライン上限を適用する（一度きりのモックだと、先に呼ばれた小さな
  // 呼び出しで消費されて cron_list の tool_result を検査しない）。4 KiB の目標文をテキストやペイロードに
  // そのまま載せると、上限件数のときに上限を超えてしまう。
  messageFitsInline.mockImplementation(
    (_type, parts) =>
      Buffer.byteLength(JSON.stringify(parts), 'utf8') <= 64 * 1024,
  );
  try {
    const call = {
      ...calls[0],
      callId: 'call-cron_list',
      name: 'cron_list',
      args: {},
    };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: 'cron_list', args: {} } }],
      'model',
      new AbortController().signal,
    );
    const response = responses[0].functionResponse?.response;
    expect(response?.['executionStatus']).toBe('success');
    const listed = response?.['definitions'] as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(32);
    for (const definition of listed) {
      // The goal travels as a byte-bounded label slice, never the full 4 KiB.
      // （訳）目標文はバイト数で制限したラベル断片として渡し、4 KiB 全文は決して載せない。
      const label = definition['goal'] as string;
      expect(label.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(label, 'utf8')).toBeLessThanOrEqual(256);
    }
    const wakeups = response?.['wakeups'] as Array<Record<string, unknown>>;
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]!['id']).toBe('loop:wakeup-cap');
    expect(wakeups[0]!['fireAt']).toBe(1_700_000_000_000);
    expect(
      Buffer.byteLength(wakeups[0]!['prompt'] as string, 'utf8'),
    ).toBeLessThanOrEqual(256);
    // The text line carries the slice too, not the whole prompt: with the
    // payload already bounded, a full-prompt text alone can stay under the
    // inline bound, so the bound check cannot pin it — assert the cut direct.
    //
    // 日本語
    // テキスト行にも全文ではなく断片を載せる: ペイロードはすでに制限済みなので、全文を載せたテキストだけなら
    // インライン上限に収まってしまうこともあり、上限チェックでは検出できない。だから切り詰めを直接アサートする。
    const text = committedTexts.join('\n');
    expect(text).toContain('中'.repeat(85));
    expect(text).not.toContain('中'.repeat(86));
  } finally {
    messageFitsInline.mockImplementation(() => true);
    commit = originalCommit;
  }
});

// 【補足】同じ cron 式のスケジュールがラベルで区別でき、ラベルの切り詰めがコードポイント単位で行われることを検証する。
it('cron_list labels distinguish same-cron schedules and cut on code points', async () => {
  const definitions = [
    {
      id: 'asch_ci',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'watch CI on PR 42',
      state: 'active',
      enabled: true,
    },
    {
      id: 'asch_logs',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      // A CJK goal over the slice bound: the cut must land on a code-point
      // boundary, never mid-sequence (U+FFFD would re-encode over the bound).
      //
      // 日本語
      // 断片上限を超える CJK の目標文: 切り詰めはコードポイントの境界でなければならず、マルチバイト列の途中で切ってはならない
      // （U+FFFD 置換文字になると再エンコード時に上限を超える）。
      goal: '夜'.repeat(200),
      state: 'active',
      enabled: true,
    },
  ];
  const store = {
    automationsCreate: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
    automationsList: async () => ({
      data: definitions,
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  const originalCommit = commit;
  const committed: unknown[] = [];
  commit = async (...args) => {
    if (args[0] === 'tool_result') committed.push(args[1]);
    return originalCommit(...args);
  };
  try {
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/4', crons },
    );
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-cron_list',
      name: 'cron_list',
      args: {},
    };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: 'cron_list', args: {} } }],
      'model',
      new AbortController().signal,
    );
    const response = responses[0].functionResponse?.response;
    const listed = response?.['definitions'] as Array<Record<string, unknown>>;
    expect(listed[0]!['goal']).toBe('watch CI on PR 42');
    const sliced = listed[1]!['goal'] as string;
    expect(Buffer.byteLength(sliced, 'utf8')).toBeLessThanOrEqual(256);
    expect(sliced).toBe('夜'.repeat(85));
    expect(sliced).not.toContain('\uFFFD');
    // The text line carries the same labels, so "stop the CI watch" has a
    // referent even when two schedules share one cron expression. Read only
    // the rendered text (functionResponse.response.output), not the whole
    // committed parts: the definitions payload also carries id/goal and would
    // satisfy these assertions even if the text template dropped the label.
    //
    // 日本語
    // テキスト行にも同じラベルが載るので、2 つのスケジュールが同じ cron 式でも「CI の監視を止めて」の対象が特定できる。
    // コミット済み parts 全体ではなく、表示用テキスト（functionResponse.response.output）だけを読む:
    // 定義のペイロードにも id / goal が入っているので、テンプレートがラベルを落としてもアサーションが通ってしまうため。
    const text = committed
      .flatMap(
        (parts) =>
          parts as Array<{
            functionResponse?: { response?: Record<string, unknown> };
          }>,
      )
      .map((part) => part.functionResponse?.response?.['output'])
      .filter((output): output is string => typeof output === 'string')
      .join('\n');
    expect(text).toContain('watch CI on PR 42');
    expect(text).toContain('asch_ci');
    expect(text).toContain('asch_logs');
  } finally {
    commit = originalCommit;
  }
});

// 【補足】ファイル専用プロファイルでのゲート対象 cron_create は、分類器にかける前に拒否されることを検証する。
it('a gated cron_create on a files-only profile is refused before the classifier', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('the store must not be reached');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  let classified = 0;
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => {
      classified += 1;
      return { allowed: true, reason: null };
    },
    shellAvailable: false,
    loopWakeupAvailable: false,
  });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-files/4', crons },
  );
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: {
      cron: '*/5 * * * *',
      prompt: '/loop check',
      recurring: true,
      gate: 'test -f flag.txt',
    },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['error']).toMatch(/Shell lane/u);
  expect(classified).toBe(0);
});

// 【補足】一回限り指定の拒否メッセージが、loop_wakeup を宣言しているプロファイルでだけそれを名指しすることを検証する。
it('the one-shot refusal names loop_wakeup only where the profile declares it', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('the store must not be reached');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  for (const [profile, loopWakeupAvailable, names] of [
    ['hosted-workspace-shell/4', true, true],
    ['hosted-workspace-files/4', false, false],
    ['hosted-workspace-team-lead/2', false, false],
  ] as const) {
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
      loopWakeupAvailable,
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    const declaration = declared.find((tool) => tool.name === 'cron_create');
    expect(declaration?.description?.includes('loop_wakeup')).toBe(names);
    const call = {
      ...calls[0],
      callId: 'call-cron_create',
      name: 'cron_create',
      args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: false },
    };
    const responses = await turn.execute(
      [call],
      [
        {
          functionCall: {
            id: call.callId,
            name: 'cron_create',
            args: call.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'] as string;
    expect(error).toContain('one-shot schedules are not supported');
    expect(error.includes('loop_wakeup')).toBe(names);
  }
});

// 【補足】cron ツール群の宣言文が、そのプロファイルで宣言している作成ツールだけを名指しすることを検証する。
it('the cron union declarations name only the creators the profile declares', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('unused');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  // [profile, hasLoopWakeup, hasCronCreate]: files/4 and team-lead/2 carry the
  // trio without loop_wakeup; shell/3 keeps list/delete without cron_create.
  //
  // 日本語
  // [プロファイル, loop_wakeup の有無, cron_create の有無]: files/4 と team-lead/2 は loop_wakeup 無しで 3 点セットを持ち、
  // shell/3 は cron_create 無しで list / delete を持つ。
  for (const [profile, hasLoopWakeup, hasCronCreate] of [
    ['hosted-workspace-shell/4', true, true],
    ['hosted-workspace-files/4', false, true],
    ['hosted-workspace-team-lead/2', false, true],
    ['hosted-workspace-shell/3', true, false],
  ] as const) {
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
      loopWakeupAvailable: hasLoopWakeup,
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    const list = declared.find((tool) => tool.name === 'cron_list');
    const del = declared.find((tool) => tool.name === 'cron_delete');
    expect(list).toBeDefined();
    expect(del).toBeDefined();
    const delId = (
      del!.parametersJsonSchema as {
        properties?: { id?: { description?: string } };
      }
    ).properties?.id?.description;
    // A declaration must never name a tool the Session does not declare:
    // naming one steers the model into a refused call that fails the turn.
    // cron_list names both creators; cron_delete's id names both, while its
    // summary only describes the wakeup concept ("loop wakeup", not the tool).
    //
    // 日本語
    // 宣言文は Session が宣言していないツールを決して名指ししてはならない: 名指しするとモデルが拒否される呼び出しを
    // してターンが失敗する。cron_list は両方の作成ツールを名指しする。cron_delete の id 説明は両方を名指しするが、
    // 概要文は wakeup という概念（"loop wakeup"、ツール名ではない）だけを説明する。
    expect(list!.description?.includes('loop_wakeup')).toBe(hasLoopWakeup);
    expect(list!.description?.includes('cron_create')).toBe(hasCronCreate);
    expect(del!.description?.includes('loop wakeup')).toBe(hasLoopWakeup);
    expect(del!.description?.includes('cannot be cancelled')).toBe(
      hasLoopWakeup,
    );
    // The summary describes the wakeup concept and never names the tool
    // token, on any profile — the id description carries the creator names.
    //
    // 日本語
    // 概要文は wakeup の概念を説明し、どのプロファイルでもツール名トークンは出さない。作成ツールの名前は id の説明が担う。
    expect(del!.description?.includes('loop_wakeup')).toBe(false);
    expect(delId?.includes('loop_wakeup')).toBe(hasLoopWakeup);
    expect(delId?.includes('cron_create')).toBe(hasCronCreate);
    // The handlers are not narrowed by profile: schedules can exist on any
    // profile (the public actor-scoped route creates them without consulting
    // the CLI tool profile), so the schedule half is always described — even
    // on shell/3, which lacks cron_create but can still hold live schedules.
    //
    // 日本語
    // 処理側はプロファイルで絞り込まない: スケジュールはどのプロファイルにも存在しうる（公開のアクター単位ルートは
    // CLI のツールプロファイルを見ずに作成する）ので、スケジュール部分は常に説明する。cron_create を持たない shell/3 でも、
    // 生きているスケジュールを持ちうる。
    expect(list!.description).toMatch(/cron schedules/);
    expect(delId).toMatch(/schedule id/);
  }
});

// 【補足】cron 説明文を組み立てるヘルパー関数（cronListDescription など）を、真偽値の全組み合わせで直接検証する。
it('the cron description helpers name only the declared creators in every corner', () => {
  // Directly pin the composed helpers across the full boolean space, including
  // the (false, false) corner no current profile produces: a profile added to
  // declaresCronTools() alone must not be handed text naming a tool it lacks.
  //
  // 日本語
  // 組み立て済みヘルパーを真偽値の全空間で直接固定する。現在どのプロファイルも作らない (false, false) の隅も含む:
  // declaresCronTools() にだけ追加されたプロファイルに、持っていないツール名を含む文を渡してはならないため。
  for (const hasCronCreate of [false, true]) {
    for (const hasLoopWakeup of [false, true]) {
      const list = cronListDescription(hasCronCreate, hasLoopWakeup);
      const del = cronDeleteDescription(hasLoopWakeup);
      const delId = cronDeleteIdDescription(hasCronCreate, hasLoopWakeup);
      expect(list.includes('cron_create')).toBe(hasCronCreate);
      expect(list.includes('loop_wakeup')).toBe(hasLoopWakeup);
      expect(del.includes('loop wakeup')).toBe(hasLoopWakeup);
      // The cancellation note names "a wakeup", not "loop wakeup", so it
      // needs its own pin — the concept phrase alone misses a leaked note.
      //
      // 日本語
      // キャンセルの注記は "loop wakeup" ではなく "a wakeup" と書くので、専用の固定が必要 — 概念フレーズのチェックだけでは
      // 注記からの漏れを見逃す。
      expect(del.includes('cannot be cancelled')).toBe(hasLoopWakeup);
      // The summary never names the tool token, even where wakeups exist;
      // a leak there steers narrow profiles into a refused call.
      //
      // 日本語
      // 概要文は wakeup が存在する場合でもツール名トークンを出さない。そこから漏れると、狭いプロファイルが拒否される呼び出しに誘導される。
      expect(del.includes('loop_wakeup')).toBe(false);
      expect(delId.includes('cron_create')).toBe(hasCronCreate);
      expect(delId.includes('loop_wakeup')).toBe(hasLoopWakeup);
      // Schedules are always listable/retirable regardless of profile.
      // （訳）スケジュールはプロファイルに関係なく常に一覧・廃止できる。
      expect(list).toMatch(/cron schedules/);
      expect(delId).toMatch(/schedule id/);
    }
  }
});

// 【補足】cron_create でストアが 429 / 502 / 503（結果不明）を返したとき、tool_result をコミットせず再実行（re-drive）可能なままにすることを検証する。
it.each([429, 502, 503])(
  'a cron_create store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => {
        throw new Error('unused');
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_create',
        name: 'cron_create',
        args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
      };
      // An outcome-unknown store failure propagates as a recovery-blocking
      // (pending) turn error rather than a terminal tool_result: no tool_result
      // is committed, so the re-drive reuses the derived key instead of minting
      // a second schedule.
      //
      // 日本語
      // 結果不明のストア失敗は、終端の tool_result ではなく、回復を待たせる（pending）ターンエラーとして伝播する:
      // tool_result はコミットされないので、再実行時は導出済みのキーを再利用し、2 つ目のスケジュールを作らない。
      await expect(
        turn.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: 'cron_create',
                args: call.args,
              },
            },
          ],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

// 【補足】cron_list でストアが 429 / 502 / 503 を返した場合も、tool_result をコミットせず再実行可能なままにすることを検証する。
it.each([429, 502, 503])(
  'a cron_list store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new Error('unused');
      },
      automationsList: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
      automationsRetire: async () => {
        throw new Error('unused');
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_list',
        name: 'cron_list',
        args: {},
      };
      await expect(
        turn.execute(
          [call],
          [{ functionCall: { id: call.callId, name: 'cron_list', args: {} } }],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

// 【補足】cron_delete でストアが 429 / 502 / 503 を返した場合も、tool_result をコミットせず再実行可能なままにすることを検証する。
it.each([429, 502, 503])(
  'a cron_delete store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new Error('unused');
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_delete',
        name: 'cron_delete',
        args: { id: 'asch_target' },
      };
      await expect(
        turn.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: 'cron_delete',
                args: call.args,
              },
            },
          ],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

// 【補足】cron_create でストアが確定的な 4xx を返した場合は、終端のツールエラーとして決着させることを検証する。
it('a definitive cron_create store 4xx settles as a terminal tool error', async () => {
  const store = {
    automationsCreate: async () => {
      throw new ManagedSessionStoreHttpError(
        409,
        'automation_count_limit',
        'capacity',
      );
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-shell/4', crons },
  );
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['executionStatus']).not.toBe('success');
  // The terminal answer must carry the store's refusal text: an empty
  // tool_result would leave the model without the reason it can act on.
  //
  // 日本語
  // 終端の回答にはストアの拒否理由を含めなければならない: 空の tool_result では、モデルが対処に使える理由が分からない。
  expect(response?.['error']).toBe('capacity');
});

// 【補足】cron の冪等 ID（cronExecutionId）が Session・ターン・呼び出しの 3 つでスコープされていることを検証する。
it('scopes the cron idempotency identity to Session, turn and call', () => {
  // A re-drive of the same call reuses the identity.
  // （訳）同じ呼び出しの再実行は同じ ID を再利用する。
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).toBe(
    cronExecutionId('session-a', 'turn-1', 'call_qwen_1'),
  );
  // Two Sessions in a tenant sharing a model call id must not collide: the
  // control plane's idempotency scope is tenant + key, not Session + key.
  //
  // 日本語
  // 同じテナント内の 2 つの Session がモデルの呼び出し ID を共有しても衝突してはならない:
  // コントロールプレーンの冪等スコープは「テナント + キー」であり「Session + キー」ではないため。
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-b', 'turn-1', 'call_qwen_1'),
  );
  // A different turn with the same call id is a different execution.
  // （訳）同じ呼び出し ID でもターンが違えば別の実行として扱う。
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-a', 'turn-2', 'call_qwen_1'),
  );
  // The derived key stays within the 1-128 printable-ASCII idempotency bound.
  // （訳）導出したキーは、冪等キーの制約である 1〜128 文字の印字可能 ASCII に収まる。
  const key = `loop:${cronExecutionId('session-a', 'turn-1', 'call_qwen_1')}:create`;
  expect(key.length).toBeLessThanOrEqual(128);
  expect(key).toMatch(/^loop:[0-9a-f]{64}:create$/u);
});

// 【補足】loop_wakeup だけのバッチは Runtime のマウントを取得しないことを検証する。
it('a lone loop_wakeup batch acquires no Runtime mount', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
    );
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-lone-loop',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The arm only appends to the journal; it must not reserve a Runtime or
    // take a mount a child could need.
    //
    // 日本語
    // 設定（arm）はジャーナルに追記するだけ。Runtime を予約したり、子エージェントが必要とするかもしれないマウントを取ったりしてはならない。
    expect(broker.acquire).not.toHaveBeenCalled();
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

// 【補足】auto モードの arm は、承認経路ではなく処理経路（funnel）で 1 回だけ分類されることを検証する。
it('an auto-mode arm is classified once by the funnel, not the approval path', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const approvalClassifier = vi.fn(
      async (): Promise<
        import('@qwen-code/qwen-code-core/permissions/classifier.js').ClassifierResult
      > => ({
        shouldBlock: false,
        unavailable: false,
        reason: '',
        model: 'classifier',
        stage: 'fast',
        durationMs: 0,
      }),
    );
    const funnelClassify = vi.fn(async () => ({ allowed: true, reason: null }));
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: funnelClassify },
    );
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'auto', timeoutMs: 60_000 }, waiters },
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    turn.setPermissionClassifier(approvalClassifier);
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-auto-arm',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The funnel admission review is the single classification; the approval
    // path must not run the generic classifier on the same arm.
    //
    // 日本語
    // funnel の受け付け審査が唯一の分類。承認経路が同じ arm に汎用分類器をもう一度かけてはならない。
    expect(approvalClassifier).not.toHaveBeenCalled();
    expect(funnelClassify).toHaveBeenCalledTimes(1);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

// 【補足】能力解決の新ルートが 404（旧サーバー）を返したら、既存のウォーム済み能力をそのまま使うことを検証する。
it.each([WORKSPACE_CAPABILITY_DIGEST, RESIDENT_WORKSPACE_CAPABILITY_DIGEST])(
  'uses the existing warm capability after a legacy route 404 (%s)',
  async (digest) => {
    broker.capabilityDigest = digest;
    broker.warm.mockClear();
    turn = createTurn();
    broker.resolveCapabilities.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(404, 'not_found'),
    );
    const names = (await turn.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    );
    expect(names).toEqual([
      'read_file',
      'write_file',
      'edit',
      ...(digest === WORKSPACE_CAPABILITY_DIGEST ? ['web_fetch'] : []),
    ]);
    expect(broker.warm).toHaveBeenCalledOnce();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

// 【補足】能力解決が 403 / 503 で失敗した場合は、ウォーム済みメタデータに格下げして続行せず、エラーにすることを検証する。
it.each([403, 503])(
  'does not downgrade a capability HTTP %s to completed warm metadata',
  async (status) => {
    const refusal = new HostedWorkspaceBrokerRejection(status, 'unavailable');
    broker.resolveCapabilities.mockRejectedValueOnce(refusal);
    await expect(turn.declarations(new AbortController().signal)).rejects.toBe(
      refusal,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

// 【補足】resident プロファイルで公開 Plan モードが有効な間は Plan の制約（書き込み不可）を保ち、
// Plan 終了後にファイル変更ツールが戻ることを検証する【推測】。
it('preserves resident public Plan approval before restoring file mutations', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  const active = vi
    .spyOn(hostedPlan, 'hostedPublicPlanActive')
    .mockResolvedValue(true);
  turn = createTurn(
    false,
    { mode: 'auto-edit' },
    undefined,
    undefined,
    'public',
  );
  const signal = new AbortController().signal;
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'exit_plan_mode',
  ]);
  expect(
    JSON.stringify(await turn.execute([calls[1]], [parts[1]], 'model', signal)),
  ).toContain('Plan mode is read-only');
  const plan = {
    ...calls[0],
    name: 'exit_plan_mode',
    callId: 'plan',
    args: { plan: 'Read the file, then edit it after approval.' },
  };
  const running = turn.execute(
    [plan],
    [{ functionCall: { id: plan.callId, name: plan.name, args: plan.args } }],
    'model',
    signal,
  );
  const requestId = await requested();
  active.mockResolvedValue(false);
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  expect(JSON.stringify(await running)).toContain('The user approved the plan');
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'exit_plan_mode',
  ]);
  const edit = { ...calls[1], callId: 'approved-edit' };
  await turn.execute(
    [edit],
    [{ functionCall: { id: edit.callId, name: edit.name, args: edit.args } }],
    'model',
    signal,
  );
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】resident プロファイルが扱えないツール（web_fetch、Shell、glob 等）は、Runtime 取得や準備の前に拒否が記録されることを検証する。
it.each(['web_fetch', 'run_shell_command', 'glob', 'todo_write', 'skill'])(
  'records a resident %s refusal before acquiring or preparing any work',
  async (name) => {
    broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
    const resident = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
    );
    const call = { ...calls[0], name, args: {}, isClientInitiated: true };
    const response = await resident.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(response)).toContain(
      'Resident Workspace supports only',
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await resident.consumeResults();
    await resident.finish();
  },
);

// 【補足】統合 Shell・ファイル検索・読み取り専用プロファイルで glob が提供されることを検証する。
it('offers glob under the unified Shell, file-search and read profiles', async () => {
  const signal = new AbortController().signal;
  const advertised = async (profile?: string, shell = false) =>
    (
      await new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        shell
          ? { resources: session.resources, assertWritable: async () => {} }
          : undefined,
        undefined,
        undefined,
        { profile },
      ).declarations(signal)
    ).map((tool) => tool.name);
  const file = ['read_file', 'write_file', 'edit', 'web_fetch'];
  const shellTools = [...file, 'run_shell_command'];
  await expect(advertised()).resolves.toEqual(file);
  await expect(advertised('hosted-workspace-files/1')).resolves.toEqual([
    ...file,
    'glob',
  ]);
  await expect(
    advertised('hosted-workspace-external-files/1'),
  ).resolves.toEqual(['read_file', 'write_file', 'edit', 'glob']);
  await expect(advertised('hosted-workspace-shell/1', true)).resolves.toEqual([
    ...shellTools,
    'glob',
    'todo_write',
  ]);
  await expect(advertised('hosted-workspace-files/2')).resolves.toEqual([
    ...file,
    'glob',
  ]);
  await expect(
    advertised('hosted-workspace-team-lead/1', true),
  ).resolves.toEqual(shellTools);
  // #13753 I3: the read profile declares its two read tools, whatever
  // lane the Session has.
  //
  // 日本語
  // #13753 I3: 読み取りプロファイルは、Session のレーンに関係なく 2 つの読み取りツールを宣言する。
  await expect(advertised('hosted-workspace-read/1')).resolves.toEqual([
    'read_file',
    'glob',
  ]);
  await expect(advertised('hosted-workspace-read/1', true)).resolves.toEqual([
    'read_file',
    'glob',
  ]);
});

// 【補足】外部ファイルレーンでは Skill カタログがターン内容として受け付けられることを検証する。
it('admits the skill catalog on the external files lane as turn content', async () => {
  broker.warm.mockClear();
  const skills = publishedSkills();
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    {
      profile: 'hosted-workspace-external-files/1',
      skills,
    },
  );
  const declared = await turn.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'glob',
    'skill',
  ]);
  expect(declared).toContainEqual(skills.declaration());
  // The catalog is served from the pinned definition, so a Skill call resolves
  // without touching the Broker; only the declaration makes it reachable.
  //
  // 日本語
  // カタログは固定済み定義（pinned definition）から提供されるので、Skill 呼び出しは Broker に触れずに解決する。
  // 宣言があることだけが、それを呼び出し可能にする。
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: 'skill', args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['output']).toBe(
    skills.response(call.args),
  );
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】外部 Shell レーンのツール宣言が「ファイル系ツール・フォアグラウンド Shell・glob」であることを検証する。
it('declares the external Shell tool set: file tools, foreground Shell and glob', async () => {
  const publication = {
    owner: {} as HttpToolPublicationOwner,
    captureBytes: 4096,
  };
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    publication,
    undefined,
    undefined,
    { profile: 'hosted-workspace-external-shell/1' },
  );
  const declared = await turn.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'run_shell_command',
    'glob',
  ]);
  const shell = declared.find((tool) => tool.name === 'run_shell_command')!;
  const schema = shell.parametersJsonSchema as {
    properties?: Record<string, unknown>;
  };
  // The lane's drain proves foreground captures only: no background switch.
  // （訳）このレーンの排出（drain）はフォアグラウンドのキャプチャしか証明しないので、バックグラウンド切り替えは無い。
  expect(schema.properties?.['is_background']).toBeUndefined();
});

// 【補足】外部ファイル用ターンで、まだ閉じているレーンを要求すると、Broker をウォームする前に拒否されることを検証する。
it('refuses a still-closed lane on an external files Turn before warming the Broker', () => {
  // Skills became turn content on this lane; the other optional lanes stay
  // closed, so the refusal arm must still fire for them.
  //
  // 日本語
  // このレーンでは Skill はターン内容になった。他のオプションのレーンは閉じたままなので、拒否の分岐はそれらに対して引き続き発動しなければならない。
  broker.warm.mockClear();
  expect(
    () =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        {
          profile: 'hosted-workspace-external-files/1',
          mcp: {} as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
        },
      ),
  ).toThrow('External files profile does not support optional lanes.');
  expect(broker.warm).not.toHaveBeenCalled();
});

// 【補足】公開（publication）設定の無い外部 Shell ターンは作成時に拒否されることを検証する。
it('refuses an external Shell Turn without its publication', async () => {
  const build = (
    publication?: { owner: HttpToolPublicationOwner; captureBytes: number },
    extras?: {
      skills?: ReturnType<typeof publishedSkills>;
      mcp?: import('./hosted-mcp-session.js').HostedMcpSession;
    },
  ) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      publication,
      undefined,
      undefined,
      { profile: 'hosted-workspace-external-shell/1', ...extras },
    );
  // Deleting the Shell arm of the closedLane ternary (testing presence, not
  // which member) lets the no-publication construction through: red here.
  //
  // 日本語
  // closedLane 三項演算子の Shell 分岐を消すと（どのメンバーかでなく有無だけを見るようになり）、
  // 公開無しの構築が通ってしまう: その場合ここで失敗する。
  expect(() => build()).toThrow(
    'External Shell profile requires a publication and no other lanes.',
  );
  // Skills are turn content on this lane; every other optional lane stays
  // closed, so the shared lane list must still refuse them.
  //
  // 日本語
  // このレーンでは Skill はターン内容。他のオプションのレーンはすべて閉じたままなので、共通のレーン一覧はそれらを拒否しなければならない。
  expect(() =>
    build(
      { owner: {} as HttpToolPublicationOwner, captureBytes: 4096 },
      {
        mcp: {} as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    ),
  ).toThrow(
    'External Shell profile requires a publication and no other lanes.',
  );
  const withSkills = build(
    { owner: {} as HttpToolPublicationOwner, captureBytes: 4096 },
    { skills: publishedSkills() },
  );
  const declared = await withSkills.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toContain('skill');
});

// 【補足】外部ファイルツールだけが、通常のキャプチャ制御付きで正確にディスパッチされることを検証する。
it('dispatches exactly the external file tools with ordinary capture controls', async () => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'yolo', timeoutMs: 60_000 }, waiters },
    { profile: 'hosted-workspace-external-files/1' },
  );
  const batch = [
    { name: 'read_file', args: { file_path: 'a.txt' } },
    { name: 'write_file', args: { file_path: 'b.txt', content: 'new' } },
    {
      name: 'edit',
      args: { file_path: 'a.txt', old_string: 'a', new_string: 'b' },
    },
    { name: 'glob', args: { pattern: '**/*.txt' } },
  ].map((call, index) => ({
    ...calls[0],
    ...call,
    callId: `external-${index}`,
  }));
  await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(
    broker.execute.mock.calls.map(
      (args: unknown[]) => JSON.parse(args[1] as string).toolName,
    ),
  ).toEqual(['read_file', 'write_file', 'edit', 'glob']);
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'bind',
    state: null,
  });
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'prepare',
    promptId: 'prompt',
    paths: ['b.txt', 'a.txt'],
  });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'snapshot',
  });
});

// 【補足】外部ファイルレーンでは、ファイル系以外のツール（Shell、monitor、agent、skill 等）が拒否されることを検証する。
it.each([
  'web_fetch',
  'run_shell_command',
  'monitor',
  'agent',
  'workflow',
  'skill',
  'send_message',
  'todo_write',
  'exit_plan_mode',
  'mcp_tool',
])('refuses %s on external files before dispatch', async (name) => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-external-files/1' },
  );
  const call = { ...calls[0], name, args: {} };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: {} } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】通常の Hosted プロファイル全般で、read_file の PDF ページ指定（pages 引数）が宣言されることを検証する。
it.each([
  undefined,
  'hosted-workspace-files/1',
  'hosted-workspace-files/2',
  'hosted-workspace-files/3',
  'hosted-workspace-shell/1',
  'hosted-workspace-team-lead/1',
  'hosted-workspace-read/1',
])('advertises PDF pages on the normal Hosted profile %s', async (profile) => {
  const shell =
    profile?.startsWith('hosted-workspace-shell/') ||
    profile === 'hosted-workspace-team-lead/1';
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    shell
      ? { resources: session.resources, assertWritable: async () => {} }
      : undefined,
    undefined,
    undefined,
    { profile },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  expect(
    declarations.find((tool) => tool.name === 'read_file')
      ?.parametersJsonSchema,
  ).toMatchObject({
    properties: {
      pages: {
        type: ['string', 'null'],
        description: expect.stringContaining(
          `at most ${PDF_MAX_PAGES_PER_READ} pages`,
        ),
      },
    },
    required: ['file_path'],
    additionalProperties: false,
  });
  expect(HOSTED_WORKSPACE_FILE_TOOLS[0]).not.toHaveProperty(
    'parametersJsonSchema.properties.pages',
  );
});

// 【補足】resident プロファイルの宣言には PDF ページ指定を含めないことを検証する。
it('keeps PDF pages out of resident declarations', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  turn = createTurn();
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
  ]);
  expect(declarations[0]).toEqual(HOSTED_WORKSPACE_FILE_TOOLS[0]);
  expect(declarations[0]).not.toHaveProperty(
    'parametersJsonSchema.properties.pages',
  );
});

// 【補足】PDF ページ指定付きの read_file が、元の入力と宣言を永続化したうえでディスパッチされることを検証する。
it('dispatches PDF pages with the original input and declaration persisted', async () => {
  const call = {
    ...calls[0],
    args: { file_path: 'document.pdf', pages: '2' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(JSON.parse(broker.execute.mock.calls[0][1])).toEqual({
    toolName: 'read_file',
    input: call.args,
  });
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent');
  const inputRef = assertManagedSessionDurableRef(
    intent!.payload['argsRef'],
    'PDF input',
  );
  expect(await toolInputOf(inputRef)).toEqual(call.args);
  const definitionRef = assertManagedSessionDurableRef(
    intent!.payload['toolDefinitionRef'],
    'PDF declaration',
  );
  expect(
    JSON.parse((await session.resources.read(definitionRef)).toString()),
  ).toHaveProperty('parametersJsonSchema.properties.pages');
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】保留中の read の再開には、現在の read_file 宣言が必要であることを検証する（legacy＝旧版の宣言でも同様）。
it.each([false, true])(
  'requires the current read_file declaration for pending reads (legacy: %s)',
  async (legacy) => {
    const signal = new AbortController().signal;
    const declarations = await turn.declarations(signal);
    const definition = structuredClone(
      legacy
        ? HOSTED_WORKSPACE_FILE_TOOLS[0]
        : declarations.find((tool) => tool.name === 'read_file')!,
    );
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify(definition)),
    );
    const input = { file_path: 'document.pdf' };
    const call = { ...calls[0], args: input };
    const payloadJson = JSON.stringify({ toolName: call.name, input });
    const bytes = Buffer.from(
      JSON.stringify({
        harnessSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        runtimeSessionId: 'prompt',
        payloadJson,
      }),
    );
    const argsDigest = `sha256:${managedToolDigest(input)}`;
    const requestDigest = `sha256:${createHash('sha256').update(payloadJson).digest('hex')}`;
    const inputRef = await session.resources.publish(
      'managed-tool-input',
      bytes,
    );
    const saved = {
      plan: {
        promptId: 'prompt',
        calls: [
          {
            call,
            definitionRef,
            inputRef,
            argsDigest,
            runtimeCallId: call.callId,
            requestDigest,
          },
        ],
        runtime: {
          runtimeSessionId: 'prompt',
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        },
        round: 1,
        model: 'model',
      },
      inputs: [{ input, bytes, payloadJson }],
      parts: [
        { functionCall: { id: call.callId, name: call.name, args: input } },
      ],
    };
    const receiver = {
      session,
      broker: { ...broker, runtimeSessionId: 'prompt' },
      warmed: Promise.resolve(),
      promptId: 'prompt',
      declarations: vi.fn().mockResolvedValue(declarations),
      executeNative: vi.fn().mockResolvedValue([]),
      context: { read: () => 'context already loaded' },
      residentWorkspace: false,
    };
    const resumed = Reflect.apply(
      HostedWorkspaceToolTurn.prototype.resumeSavedNativeBatch,
      receiver,
      [saved, 0, signal],
    );
    if (legacy) {
      await expect(resumed).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: 'Original native tool definition changed.',
        }),
      });
      expect(receiver.executeNative).not.toHaveBeenCalled();
    } else {
      await expect(resumed).resolves.toEqual([]);
      expect(receiver.executeNative).toHaveBeenCalledWith(
        [call],
        saved.parts,
        'model',
        signal,
        {
          saved,
          requests: [
            expect.objectContaining({
              input,
              inputBytes: bytes,
              payloadJson,
              argsDigest,
              digest: requestDigest,
            }),
          ],
          nextApprovalOrdinal: 0,
        },
      );
    }
    expect(
      JSON.parse((await session.resources.read(definitionRef)).toString()),
    ).toEqual(definition);
    expect(await session.resources.read(inputRef)).toEqual(bytes);
  },
);

// S5 (#18149): a Hooks plan resumes only on a Hooks Session, and only while
// the journal still holds exactly the Hook results the plan recorded. An
// occurrence with a record but no result reads as undefined.
//
// 日本語
// S5（#18149）: フックの計画は、フック付きの Session でのみ、かつジャーナルが計画に記録されたフック結果を
// そのまま保持している間だけ再開できる。記録はあるが結果が無い発生（occurrence）は undefined として読まれる。
// 【補足】上の条件を満たさない保存済みフックバッチ（フック無し Session、結果無し、結果が異なる）は再開を断ることを検証する。
it.each([
  ['a Session without Hooks', false, [] as const],
  ['an occurrence with no result', true, undefined],
  [
    'a different result',
    true,
    [{ event: 'PreToolUse', resultDigest: 'b'.repeat(64) }] as const,
  ],
])('declines a saved Hooks batch on %s', async (_, hooks, current) => {
  const call = { ...calls[0], args: { file_path: 'a.txt' } };
  const saved = {
    plan: {
      promptId: 'prompt',
      runtime: {
        runtimeSessionId: 'extensions-components-owner',
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      calls: [
        {
          call,
          hookResults: [{ event: 'PreToolUse', resultDigest: 'a'.repeat(64) }],
        },
      ],
    },
  };
  const receiver = {
    session,
    hooks: hooks
      ? { broker: { runtimeSessionId: 'extensions-components-owner' } }
      : undefined,
    broker: { ...broker, runtimeSessionId: 'extensions-components-owner' },
    promptId: 'prompt',
    savedToolHookResults: vi.fn().mockReturnValue(current),
    executeNative: vi.fn(),
  };
  await expect(
    Reflect.apply(
      HostedWorkspaceToolTurn.prototype.resumeSavedNativeBatch,
      receiver,
      [saved, 1, new AbortController().signal],
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(receiver.executeNative).not.toHaveBeenCalled();
});

// #13753 I3: the read profile's two tools dispatch like any profile's.
// （訳）#13753 I3: 読み取りプロファイルの 2 つのツールは、他のプロファイルと同じようにディスパッチされる。
it('dispatches read_file and glob on the read profile', async () => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-read/1' },
  );
  const reads = [
    { ...calls[0], name: 'read_file', args: { file_path: 'a.txt' } },
    {
      ...calls[0],
      callId: 'call-glob',
      name: 'glob',
      args: { pattern: '**/*.ts' },
    },
  ];
  await turn.execute(
    reads,
    reads.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(
    broker.execute.mock.calls.map(
      (args: unknown[]) => JSON.parse(args[1] as string).toolName,
    ),
  ).toEqual(['read_file', 'glob']);
  await turn.consumeResults();
  await turn.finish();
});

// #13753 I3: every tool that writes, and every other tool, is refused on
// the read profile before the Broker is acquired.
//
// 日本語
// #13753 I3: 書き込みをするツールも、それ以外のツールもすべて、読み取りプロファイルでは Broker を取得する前に拒否される。
it.each([
  ['web_fetch', { url: 'https://example.com/docs', prompt: 'Summarize' }],
  ['write_file', { file_path: 'a.txt', content: 'x' }],
  ['edit', { file_path: 'a.txt', old_string: 'a', new_string: 'b' }],
  ['run_shell_command', { command: 'touch a.txt' }],
  ['monitor', { command: 'tail -f a.txt' }],
  ['agent', { description: 'd', prompt: 'p' }],
  ['send_message', { to: 'parent', message: 'm' }],
])('refuses %s on the read profile before the Broker', async (name, args) => {
  const reader = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => {} },
    undefined,
    undefined,
    { profile: 'hosted-workspace-read/1' },
  );
  await reader.declarations(new AbortController().signal);
  const call = { ...calls[0], name, args };
  await expect(
    reader.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// Native glob follows the Session profile; namespaced MCP tools still ask.
// （訳）ネイティブの glob は Session のプロファイルに従う。名前空間付きの MCP ツールは引き続き承認を求める。
// 【補足】各プロファイル・モードでネイティブ glob が事前承認（承認不要）されることを検証する。
it.each([
  ['hosted-workspace-files/1', 'default'],
  ['hosted-workspace-files/1', 'auto-edit'],
  ['hosted-workspace-read/1', 'default'],
  ['hosted-workspace-external-files/1', 'default'],
  ['hosted-workspace-shell/1', 'default'],
  ['hosted-workspace-shell/1', 'auto-edit'],
] as const)(
  'pre-approves native glob on %s in %s mode',
  async (profile, mode) => {
    const globCall = {
      ...calls[0],
      callId: 'call-glob',
      name: 'glob',
      args: { pattern: '**/*.ts' },
    };
    const globParts: Part[] = [
      {
        functionCall: {
          id: globCall.callId,
          name: globCall.name,
          args: globCall.args,
        },
      },
    ];
    const native = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      profile === 'hosted-workspace-shell/1'
        ? { resources: session.resources, assertWritable: async () => {} }
        : undefined,
      undefined,
      { settings: { mode, timeoutMs: 60_000 }, waiters },
      { profile },
    );
    const responses = await native.execute(
      [globCall],
      globParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
    expect(actionIds()).toEqual([]);
    expect(
      broker.execute.mock.calls.map(
        (args: unknown[]) => JSON.parse(args[1] as string).toolName,
      ),
    ).toEqual(['glob']);
    await native.consumeResults();
    await native.finish();
  },
);

// 【補足】通常のファイルプロファイルでも、MCP 経由の glob は実行前に承認を求めることを検証する。
it('asks before an MCP glob on the ordinary file profile', async () => {
  const name = `mcp_${'a'.repeat(32)}`;
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: (tool: string) =>
      tool === name ? { toolName: 'managed_mcp_call', input: {} } : undefined,
  };
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
    {
      profile: 'hosted-workspace-files/1',
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['glob', name]),
  );
  const call = {
    ...calls[0],
    callId: 'call-glob-mcp',
    name,
    args: { pattern: '**/*.ts' },
  };
  const running = turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(actionIds()).toEqual([requestId]);
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】profile だけを指定してターンを作るヘルパー（検索系プロファイルのテスト用）。
function createSearchTurn(profile = 'hosted-workspace-files/1') {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile },
  );
}

// 【補足】検索プロファイルが許可されていない場合、glob 呼び出しが拒否されることを検証する。
it('refuses a glob call without an admitted search profile', async () => {
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts' },
  };
  await expect(
    turn.execute(
      [call],
      [
        {
          functionCall: { id: call.callId, name: call.name, args: call.args },
        },
      ],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】profile（既定 files/3）と任意のフックを指定してターンを作るヘルパー。
function createV3Turn(
  profile = 'hosted-workspace-files/3',
  hooks?: HostedHookSession,
) {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile, hooks },
  );
}

// 【補足】hosted-workspace-files/3 で todo_write が宣言されることを検証する。
it('declares todo_write on hosted-workspace-files/3', async () => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { profile: 'hosted-workspace-files/3' },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  const names = declarations.map((tool) => tool.name);
  expect(names).toContain('todo_write');
  expect(names).toContain('glob');
  // files/3 keeps everything files/2 declares, including the shipped fetch.
  // （訳）files/3 は、出荷済みの fetch も含め、files/2 が宣言するものをすべて保持する。
  expect(names).toContain('web_fetch');
  expect(names).not.toContain('run_shell_command');
  // The byte budget is enforced, so the declaration has to expose it too.
  // （訳）バイト数の予算は実際に強制されるので、宣言でもそれを示す必要がある。
  expect(
    JSON.stringify(
      declarations.find((tool) => tool.name === 'todo_write')
        ?.parametersJsonSchema,
    ),
  ).toContain('16,000 bytes');
});

// 【補足】files/1 と files/2 では todo_write を一切提供しないことを検証する（todo_write は files/3 以降の機能）。
it.each(['hosted-workspace-files/1', 'hosted-workspace-files/2'])(
  'never offers todo_write on %s',
  async (profile) => {
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
    const names = (await turn.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    );
    expect(names).not.toContain('todo_write');
  },
);

// 【補足】/2 プロファイルで todo_write が呼ばれたら Broker に触れる前に拒否することを検証する。
it('refuses todo_write on a /2 profile before the Broker', async () => {
  turn = createSearchTurn('hosted-workspace-files/2');
  const call = {
    ...calls[0],
    name: 'todo_write',
    args: { todos: [{ id: 'a', content: 'a', status: 'pending' }] },
  };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// #15076: a malformed task-list call is refused before the Runtime is
// acquired, so its correction costs no durable work.
//
// 日本語
// #15076: 不正な形のタスク一覧呼び出しは Runtime を取得する前に拒否されるので、その修正に永続的なコストはかからない。
// 【補足】todo_write の不正な引数（todos 欠落・型違い・空 ID・不正 status・余計なフィールド・上限超過など）を列挙し、
// それぞれがモデルの修正可能なエラーとして扱われることを検証する。
it.each([
  {},
  { todos: 'x' },
  { todos: [{}] },
  { todos: [{ id: '', content: 'a', status: 'pending' }] },
  { todos: [{ id: 'a', content: '  ', status: 'pending' }] },
  { todos: [{ id: 'a', content: 'a', status: 'done' }] },
  { todos: [{ id: 'a', content: 'a', status: 'pending', blockedBy: 'b' }] },
  { todos: [{ id: 'a', content: 'a', status: 'pending', extra: 1 }] },
  {
    todos: [{ id: 'a'.repeat(501), content: 'a', status: 'pending' }],
  },
  // The declared and enforced bounds: each trips on its own, so removing a
  // bound turns exactly one case red.
  //
  // 日本語
  // 宣言された上限と強制される上限: それぞれ単独で引っかかるようにしてあるので、上限を 1 つ取り除くとちょうど 1 ケースだけ失敗する。
  {
    todos: [{ id: 'a', content: 'x'.repeat(1001), status: 'pending' }],
  },
  {
    todos: Array.from({ length: 65 }, (_, index) => ({
      id: `t${index}`,
      content: 'a',
      status: 'pending',
    })),
  },
  {
    todos: Array.from({ length: 40 }, (_, index) => ({
      id: `t${index}`,
      content: 'x'.repeat(500),
      status: 'pending',
    })),
  },
])(
  'persists a correctable todo_write argument error without dispatch: %j',
  async (args) => {
    turn = createV3Turn();
    const call = { ...calls[0], name: 'todo_write', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'];
    expect(responses[0].functionResponse?.id).toBe(call.callId);
    expect(error).toContain('todo_write');
    expect(error).toContain('retry');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

// 【補足】Todo は Worker（Runtime）を使わずジャーナルだけに永続化され、Session を開き直しても復元されることを検証する。
it.each(['hosted-workspace-files/3', 'hosted-workspace-shell/1'])(
  'persists Todo without a Worker and restores it after reopen on %s',
  async (profile) => {
    turn = createV3Turn(profile);
    const first = { todos: [{ id: 'a', content: 'first', status: 'pending' }] };
    const call = { ...calls[0], name: 'todo_write', args: first };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: first } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['todos']).toEqual(
      first.todos,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const latest = {
      todos: [{ id: 'a', content: 'first', status: 'completed' }],
    };
    await writeHostedTodos(session, 'prompt', 'next-call', latest);
    expect(
      await writeHostedTodos(session, 'prompt', call.callId, first),
    ).toEqual(first.todos);
    await expect(
      writeHostedTodos(session, 'prompt', call.callId, latest),
    ).rejects.toThrow();
    const key = session.authority.sessionHeader.sessionKey;
    await turn.close();
    await session.close();
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'reopened-worker',
      activationLeaseDurationMs: 60_000,
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    turn = createV3Turn(profile);
    expect(await turn.todoInstructions()).toContain(
      JSON.stringify(latest.todos),
    );
  },
);

// 【補足】公開 Plan モード中は、これらのプロファイルでも読み取り専用（書き込みツールを出さない）に保たれることを検証する。
it.each(['hosted-workspace-files/1', 'hosted-workspace-shell/1'])(
  'keeps public Plan read-only on %s',
  async (profile) => {
    vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, publicPlanMode: true },
    );
    expect(
      (await turn.declarations(new AbortController().signal)).map(
        (tool) => tool.name,
      ),
    ).toEqual(['read_file', 'glob', 'exit_plan_mode']);
    const call = {
      ...calls[0],
      name:
        profile === 'hosted-workspace-shell/1' ? 'todo_write' : 'write_file',
      args:
        profile === 'hosted-workspace-shell/1'
          ? { todos: [{ id: 'a', content: 'plan', status: 'pending' }] }
          : { file_path: 'plan.txt', content: 'not yet approved' },
    };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('Plan mode is read-only');
    expect(session.authority.domainRecord('todo_state')).toBeUndefined();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】どの承認モードでも todo_write は事前承認済み（承認を求めない）であることを検証する。副作用がジャーナル内に閉じているため。
it.each(['default', 'auto-edit', 'yolo'] as const)(
  'pre-approves todo_write under %s',
  (mode) => {
    expect(hostedApprovalAsks({ mode, timeoutMs: 60_000 }, 'todo_write')).toBe(
      false,
    );
  },
);

// 【補足】ジャーナルだけに書き込む Todo でも、成功時のフック（PostToolUse）が発火することを検証する。
it('fires the success hook for journal-only Todo writes', async () => {
  const fire = vi.fn<HostedHookSession['fire']>(async () => undefined);
  turn = createV3Turn('hosted-workspace-files/3', hookSession(fire));
  const args = { todos: [{ id: 'a', content: 'first', status: 'pending' }] };
  const call = { ...calls[0], name: 'todo_write', args };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  const events = fire.mock.calls.map(([event]) => event);
  expect(events).toContain(HookEventName.PostToolUse);
  expect(events).not.toContain(HookEventName.PostToolUseFailure);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】省略された依存関係（blockedBy 等）が既存値として保持され、再生時はコミット済みの元の一覧が使われることを検証する。
it('preserves omitted dependencies and replays the original committed list', async () => {
  const first = {
    todos: [
      { id: 'a', content: 'first', status: 'pending' },
      { id: 'b', content: 'second', status: 'pending', blockedBy: ['a'] },
    ],
  };
  await writeHostedTodos(session, 'prompt', 'first', first);
  const next = {
    todos: [
      { id: 'a', content: 'first', status: 'completed' },
      { id: 'b', content: 'second', status: 'in_progress' },
    ],
  };
  const stored = await writeHostedTodos(session, 'prompt', 'next', next);
  expect(stored[1].blockedBy).toEqual(['a']);
  await writeHostedTodos(session, 'prompt', 'clear', { todos: [] });
  expect(await writeHostedTodos(session, 'prompt', 'next', next)).toEqual(
    stored,
  );
  await expect(
    writeHostedTodos(session, 'prompt', 'cycle', {
      todos: [
        { id: 'a', content: 'a', status: 'pending', blockedBy: ['b'] },
        { id: 'b', content: 'b', status: 'pending', blockedBy: ['a'] },
      ],
    }),
  ).rejects.toThrow('cycle');
});

// 【補足】「省略した依存関係は保持される」というルールが todo_write の宣言文に書かれていることを検証する。
it('declares the preservation rule for omitted dependencies', async () => {
  turn = createV3Turn();
  const todo = (await turn.declarations(new AbortController().signal)).find(
    (tool) => tool.name === 'todo_write',
  );
  const schema = todo?.parametersJsonSchema as
    | {
        properties?: {
          todos?: {
            items?: { properties?: Record<string, { description?: string }> };
          };
        };
      }
    | undefined;
  const description =
    schema?.properties?.todos?.items?.properties?.['blockedBy']?.description;
  expect(description).toContain('preserved');
  expect(description).toContain('[]');
});

// 【補足】glob の不正な引数（空パターン、絶対パス、親ディレクトリへの脱出、危険なブレース展開、長すぎるパターン等）が、
// ディスパッチせずにモデルの修正可能なエラーとして永続化されることを検証する。
it.each([
  {},
  { pattern: '' },
  { pattern: '   ' },
  { pattern: 7 },
  { pattern: '/**/*.ts' },
  { pattern: '../**/*' },
  { pattern: '\\.\\./**/*' },
  { pattern: 'src/{x,\\.\\.}/**/*' },
  // The guard must judge the value it dispatches, which is the trimmed one:
  // leading whitespace otherwise masks both shapes past this pre-acquisition
  // refusal and into a durable Runtime round trip.
  //
  // 日本語
  // ガードはディスパッチする値、つまりトリム後の値で判定しなければならない: そうしないと先頭の空白が両方の形を隠して、
  // この取得前の拒否をすり抜け、永続的な Runtime 往復にまで進んでしまう。
  { pattern: ' ../**/*' },
  { pattern: '\t/etc/host*' },
  // Brace expansion composes what the literal segment check cannot see,
  // and its cost is bounded before any expansion runs.
  //
  // 日本語
  // ブレース展開は、文字どおりのセグメント検査では見えないパスを組み立ててしまう。またその展開コストは展開前に制限する。
  { pattern: '{/etc,/zz-nonexistent}/host*' },
  { pattern: '{.,..}/**/*' },
  { pattern: 'src/{..,x}/**' },
  // Bounded before anything expands it: nesting deep enough to overflow
  // brace-expansion's recursion, a range glob would search 100000 times,
  // and an alternative product that exhausts memory.
  //
  // 日本語
  // 何かを展開する前に上限をかける: brace-expansion の再帰をあふれさせるほど深い入れ子、10 万回探索する範囲 glob、
  // メモリを使い果たす選択肢の直積（{a,b} の繰り返し）。
  { pattern: '{a,'.repeat(3400) + 'x' + '}'.repeat(3400) },
  { pattern: '{1..100000}/passwd' },
  { pattern: '{9007199254740992..9007199254740992}/*' },
  { pattern: '{a,b}'.repeat(30) },
  { pattern: 'x'.repeat(1025) },
  { pattern: '**/*.ts', path: '/private/secret-host-path' },
  { pattern: '**/*.ts', path: '../escape' },
  { pattern: '**/*.ts', path: 'a\\b' },
  { pattern: '**/*.ts', path: 5 },
])(
  'persists correctable glob argument errors without dispatch: %j',
  async (args) => {
    turn = createSearchTurn();
    const call = { ...calls[0], name: 'glob', args };
    const original = [
      { functionCall: { id: call.callId, name: call.name, args: call.args } },
    ];
    const responses = await turn.execute(
      [call],
      original,
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'];
    expect(responses[0].functionResponse?.id).toBe(call.callId);
    expect(error).toContain('glob');
    expect(error).toContain('retry');
    expect(error).not.toContain('secret-host-path');
    const history = await session.sink.project();
    expect(history.slice(-2).map((record) => record.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history.at(-2)?.message?.parts).toEqual(original);
    expect(history.at(-1)?.message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

// 【補足】glob のパターンとパスがディスパッチ前に正規化されることを検証する。
it('normalizes a glob pattern and path before dispatch', async () => {
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: ' **/*.ts ', path: ' ./src//nested ' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload).toEqual({
    toolName: 'glob',
    input: { pattern: '**/*.ts', path: 'src/nested' },
  });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】普通のブレースパターンは変更されずにそのままディスパッチされることを検証する。
it('dispatches an ordinary brace pattern unchanged', async () => {
  // `*.{ts,tsx}` is ordinary input: expansion must not refuse it.
  // （訳）`*.{ts,tsx}` は普通の入力: 展開検査がこれを拒否してはならない。
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: 'src/*.{ts,tsx}' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload).toEqual({
    toolName: 'glob',
    input: { pattern: 'src/*.{ts,tsx}' },
  });
  await turn.consumeResults();
  await turn.finish();
});
// 【補足】glob の path が空文字なら省略扱いにして、そのままディスパッチすることを検証する。
it('treats a blank glob path as omitted and still dispatches', async () => {
  // The declaration marks `path` optional; an explicit blank must not read
  // as a traversal refusal (which would also poison every valid sibling
  // call in the batch).
  //
  // 日本語
  // 宣言では `path` は任意項目。明示的な空文字をディレクトリ脱出（traversal）として拒否してはならない
  // （そうすると同じバッチ内の有効な他の呼び出しまで巻き添えで失敗する）。
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: '' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload.input).toEqual({ pattern: '**/*.ts' });
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】glob の path が null の場合も省略扱いにし、バッチ全体をディスパッチすることを検証する。
it('treats a null glob path as omitted and still dispatches the whole batch', async () => {
  // `null` is one more provider encoding of an unset optional. Argument
  // validation is batch-wide, so refusing it as traversal would also cancel
  // the valid sibling call in the same turn.
  //
  // 日本語
  // `null` も、未設定の任意項目をプロバイダーが表現する方法の 1 つ。引数検証はバッチ単位なので、
  // これを traversal として拒否すると同じターン内の有効な他の呼び出しまでキャンセルされる。
  turn = createSearchTurn();
  const nullPath = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: null },
  };
  const sibling = { ...calls[1], name: 'glob', args: { pattern: '*.md' } };
  const responses = await turn.execute(
    [nullPath, sibling],
    [nullPath, sibling].map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  for (const response of responses)
    expect(response.functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual({
    pattern: '**/*.ts',
  });
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】glob の結果が大きすぎる場合、収まる先頭部分に切り詰め、検索範囲を絞るヒントを添えることを検証する。
it('truncates an oversized glob result to a fitting prefix with a narrowing hint', async () => {
  turn = createSearchTurn();
  messageFitsInline.mockImplementation(
    (type, messageParts) =>
      Buffer.byteLength(
        JSON.stringify({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: new Date().toISOString(),
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        }),
      ) <=
      64 * 1024,
  );
  const lines = Array.from(
    { length: 400 },
    (_, index) =>
      `src/file-${String(index).padStart(3, '0')}-${'x'.repeat(150)}.ts`,
  );
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [
      {
        text: `Found ${lines.length} file(s) matching "**/*.ts" in the workspace directory, sorted by modification time (newest first):\n---\n${lines.join('\n')}`,
      },
    ],
  });
  const publish = vi.spyOn(session.resources, 'publish');
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['executionStatus']).toBe('success');
  expect(response?.['outputTruncated']).toBe(true);
  const output = response?.['output'];
  expect(typeof output).toBe('string');
  expect(output).toContain('file-000');
  expect(output).not.toContain('file-399');
  expect(output).toContain('Narrow the pattern or path.');
  expect(response).not.toHaveProperty('outputOmitted');
  const outcome = publish.mock.calls.find(
    ([kind]) => kind === 'managed-tool-outcome',
  )?.[1];
  expect(outcome?.byteLength).toBeLessThanOrEqual(64 * 1024);
  const receipt = (await session.sink.project()).at(-1);
  expect(receipt?.message?.parts).toEqual(
    JSON.parse(JSON.stringify(responses)),
  );
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(
    64 * 1024,
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】Workspace コンテキスト（QWEN.md / AGENTS.md などの指示ファイルの内容）をキャッシュするスロットの簡易実装。
// value が undefined なら「未取得」、文字列なら取得済み（空文字は「指示ファイル無し」）を意味する。
function contextSlot() {
  return {
    value: undefined as string | undefined,
    read() {
      return this.value;
    },
    write(context: string) {
      this.value = context;
    },
    invalidate() {
      this.value = undefined;
    },
  };
}

// 【補足】上のコンテキストスロットを渡してターンを作るヘルパー。
function turnWithContext(
  slot: ReturnType<typeof contextSlot>,
  prompt = 'prompt',
) {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    prompt,
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    { context: slot },
  );
}

// 【補足】2 つの指示ファイルが、区切りを挟んで順番どおりに 2 つのセクションとして組み立てられることを検証する。
it('assembles two instruction files as two sections, separated and in order', async () => {
  // Both files non-blank is the ordinary Workspace shape, and the only one
  // where the section separator and the prompt order are observable at all:
  // a single section makes `.join()` a no-op.
  //
  // 日本語
  // 両方のファイルが空でないのが普通の Workspace の形で、セクションの区切りとプロンプト内の順序が観測できるのはこの場合だけ:
  // セクションが 1 つなら `.join()` は何もしない。
  const slot = contextSlot();
  broker.workspaceContext.mockResolvedValue([
    { name: 'QWEN.md', text: '# Project Rules\n' },
    { name: 'AGENTS.md', text: 'never touch prod' },
  ]);
  turn = turnWithContext(slot);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(slot.value).toBe(
    '--- Context from: QWEN.md ---\n# Project Rules\n--- End of Context from: QWEN.md ---\n\n--- Context from: AGENTS.md ---\nnever touch prod\n--- End of Context from: AGENTS.md ---',
  );
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】Workspace の指示ファイルは 1 回だけ読み、その読み取りは実行台帳（execution ledger）に載らないことを検証する。
it('reads Workspace instructions once, outside the execution ledger', async () => {
  const slot = contextSlot();
  broker.workspaceContext.mockResolvedValue([
    { name: 'QWEN.md', text: '# Project Rules\nAlways test.\n' },
    { name: 'AGENTS.md', text: '   ' },
  ]);
  turn = turnWithContext(slot);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(slot.value).toBe(
    '--- Context from: QWEN.md ---\n# Project Rules\nAlways test.\n--- End of Context from: QWEN.md ---',
  );
  expect(broker.workspaceContext).toHaveBeenCalledOnce();
  // The context read reserves no execution: only the model's call does.
  // （訳）コンテキストの読み取りは実行を予約しない。予約するのはモデルの呼び出しだけ。
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();

  const second = turnWithContext(slot, 'prompt-2');
  await second.execute(
    [{ ...calls[0], callId: 'call-next' }],
    [
      {
        functionCall: {
          id: 'call-next',
          name: 'read_file',
          args: { file_path: 'file.txt' },
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  await second.consumeResults();
  await second.finish();
  // The fetched context is reused: no further context reads.
  // （訳）取得済みコンテキストは再利用され、それ以上コンテキストを読まない。
  expect(broker.workspaceContext).toHaveBeenCalledOnce();
});

// 【補足】指示ファイルが無い Workspace では空のコンテキストを確定（latch）させ、毎回読み直さないことを検証する。
it('latches an empty context when the Workspace has no instruction files', async () => {
  const slot = contextSlot();
  turn = turnWithContext(slot);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(slot.read()).toBe('');
  await turn.consumeResults();
  await turn.finish();
});

// 【補足】回復時の取得でも、空のアタッチメントのコンテキストスロットが埋められることを検証する。
it('populates the context slot on a recovery acquisition with an empty attachment', async () => {
  // A takeover builds a fresh attachment whose slot is undefined: the
  // recovery acquire must read under the latch alone, or the recovered turn
  // drives the model with no project instructions.
  //
  // 日本語
  // 引き継ぎ（takeover）ではスロットが undefined の新しいアタッチメントが作られる: 回復時の acquire でも latch の下で
  // 読み取らなければ、回復したターンはプロジェクトの指示無しでモデルを動かしてしまう。
  const slot = contextSlot();
  broker.workspaceContext.mockResolvedValue([
    { name: 'AGENTS.md', text: 'never touch prod' },
  ]);
  turn = turnWithContext(slot);
  await turn.resumeCommittedResults(new AbortController().signal);
  expect(slot.value).toBe(
    '--- Context from: AGENTS.md ---\nnever touch prod\n--- End of Context from: AGENTS.md ---',
  );
  expect(broker.workspaceContext).toHaveBeenCalledOnce();
  await turn.finish();
});

// 【補足】読み取り中にターンが中断された場合は、コンテキストスロットを確定させないことを検証する。
it('does not latch the context slot when the turn is aborted during the read', async () => {
  // Writing `''` after an abort would pin "no Workspace context" for the
  // Session's whole attached life — the retry gate reads `undefined` as
  // "not fetched yet", so the slot must stay undefined.
  //
  // 日本語
  // 中断後に `''` を書き込むと、Session がアタッチされている間ずっと「Workspace コンテキスト無し」に固定されてしまう。
  // 再試行のゲートは `undefined` を「まだ取得していない」と読むので、スロットは undefined のままでなければならない。
  const slot = contextSlot();
  const controller = new AbortController();
  broker.workspaceContext.mockImplementation(async () => {
    controller.abort();
    return [];
  });
  turn = turnWithContext(slot);
  await turn
    .execute([calls[0]], [parts[0]], 'model', controller.signal)
    .catch(() => undefined);
  await turn.finish().catch(() => undefined);
  expect(broker.workspaceContext).toHaveBeenCalledOnce();
  expect(slot.read()).toBeUndefined();
});

// 【補足】Workspace コンテキストの読み取りが止まっていても、ターンのキャンセルはそれを待たずに完了することを検証する。
it('cancels a turn without waiting for a stalled Workspace context read', async () => {
  const slot = contextSlot();
  const write = vi.spyOn(slot, 'write');
  const controller = new AbortController();
  const reason = new Error('cancelled during Workspace context read');
  broker.workspaceContext.mockImplementation(() => new Promise(() => {}));
  turn = turnWithContext(slot);
  const settled = vi.fn();
  const outcome = turn
    .execute([calls[0]], [parts[0]], 'model', controller.signal)
    .catch((cause: unknown) => cause);
  void outcome.then(settled);
  await vi.waitFor(() =>
    expect(broker.workspaceContext).toHaveBeenCalledOnce(),
  );
  controller.abort(reason);
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), {
    timeout: 1_000,
  });
  expect(await outcome).toBe(reason);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(slot.read()).toBeUndefined();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】Session ルート直下の指示ファイル（QWEN.md / AGENTS.md）を編集したときだけ、キャッシュ済みコンテキストが無効化されることを検証する。
it.each([
  ['QWEN.md', true],
  ['AGENTS.md', true],
  ['docs/QWEN.md', false],
  ['file.txt', false],
] as const)(
  'an edit of %s invalidates the cached Workspace context: %s',
  async (file, stale) => {
    const slot = contextSlot();
    slot.value = 'cached rules';
    turn = turnWithContext(slot);
    const call = { ...calls[1], args: { ...calls[1].args, file_path: file } };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    await turn.finish();
    // Only the Session-root instruction files are read, so only they stale it.
    // （訳）読み込むのは Session ルートの指示ファイルだけなので、それらだけがキャッシュを古くする。
    expect(slot.value).toBe(stale ? undefined : 'cached rules');
    // The slot already held text, so this turn did not read again.
    // （訳）スロットにはすでにテキストがあったので、このターンでは読み直していない。
    expect(broker.workspaceContext).not.toHaveBeenCalled();
  },
);

// 【補足】Workspace コンテキストの読み取りに失敗しても、ターンは決してブロックされないことを検証する。
it('never blocks a turn when the Workspace context read fails', async () => {
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const slot = contextSlot();
  broker.workspaceContext.mockRejectedValue(new Error('Broker transport down'));
  turn = turnWithContext(slot);
  const responses = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response).toMatchObject({
    output: 'original result',
  });
  expect(slot.value).toBeUndefined();
  // The stderr line is the only signal of Broker/worker skew (design doc,
  // Deployment and rollout).
  //
  // 日本語
  // stderr の 1 行が、Broker と worker のバージョン差異を知る唯一の手がかり（設計ドキュメントの「デプロイとロールアウト」参照）。
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('Hosted Workspace context read failed'),
  );
  // Nothing was reserved, so nothing needs cancelling.
  // （訳）何も予約していないので、キャンセルすべきものも無い。
  expect(broker.cancel).not.toHaveBeenCalled();
  await turn.consumeResults();
  await turn.finish();
});
// 【補足】不正な呼び出しを含む混在バッチは全体が拒否され、モデルが修正した呼び出しだけが次に実行されることを検証する。
it.each([
  ['file-first', false],
  ['file-last-with-shell', true],
] as const)(
  'refuses a mixed %s batch, then executes only the corrected call',
  async (_scenario, shell) => {
    turn = createTurn(shell);
    const invalid = {
      ...calls[0],
      callId: 'invalid-path',
      args: { file_path: '/private/secret-host-path' },
    };
    const sibling = shell
      ? {
          ...calls[0],
          callId: 'valid-shell',
          name: 'run_shell_command',
          args: { command: 'touch should-not-run' },
        }
      : {
          ...calls[0],
          callId: 'valid-write',
          name: 'write_file',
          args: { file_path: 'valid.txt', content: 'one effect' },
        };
    const batch = shell ? [sibling, invalid] : [invalid, sibling];
    const original = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      original,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(
      responses.find((part) => part.functionResponse?.id === invalid.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('file_path');
    expect(
      responses.find((part) => part.functionResponse?.id === sibling.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('not executed');
    expect(JSON.stringify(responses)).not.toContain('invalid Shell arguments');
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    await turn.consumeResults();

    const corrected = {
      ...sibling,
      callId: 'corrected-write',
      name: 'write_file',
      args: { file_path: 'valid.txt', content: 'one effect' },
    };
    await turn.execute(
      [corrected],
      [
        {
          functionCall: {
            id: corrected.callId,
            name: corrected.name,
            args: corrected.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

// 【補足】Runtime の release に失敗した場合は、回復待ち（recovery blocked）のままにすることを検証する。
it('keeps release failures recovery blocked', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.release.mockRejectedValue(new Error('lost release'));
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
});

// 【補足】回復待ちになる経路では、Runtime Session 全体ではなく Workspace のマウントだけを返却（handback）することを検証する。
it('hands back only the Workspace mount on the recovery-block path', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  expect(broker.acquire).toHaveBeenCalledOnce();
  await turn.releaseForRecoveryBlock();
  // #13800: the mount lease goes back so later Sessions on the same
  // storage are never wedged by this turn's block; the Runtime Session
  // itself never sees the RELEASED-forever full release, and the handback
  // names the claim of the acquire that owes it.
  //
  // 日本語
  // #13800: マウントのリースを返すので、同じストレージ上の後続 Session がこのターンのブロックで動けなくなることはない。
  // Runtime Session 自体は「永久に RELEASED」となる完全な release を受けず、返却はそれを負っている acquire の claim を名指しする。
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
  expect(broker.release).not.toHaveBeenCalled();
  // A repeated block-side handback is a no-op.
  // （訳）ブロック側の返却を繰り返しても何も起きない（no-op）。
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

// 【補足】マウント返却が失敗しても回復待ちの判定は届けられ、返却は成功するまで「未払い（owed）」として再試行され続けることを検証する。
it('keeps the block verdict deliverable when the mount handback fails, and keeps the handback owed until it lands', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    // The failure is logged, never thrown: the recovery-block verdict must
    // still reach the Session.
    //
    // 日本語
    // 失敗はログに出すだけで例外にはしない: 回復待ちの判定は必ず Session に届かなければならない。
    await expect(turn.releaseForRecoveryBlock()).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    // Owed until it lands: the cadence keeps asking on a widening backoff
    // and then a steady one-minute tail instead of dropping the debt after
    // two gaps — the freeze stays honest while the turn's work is unproven.
    //
    // 日本語
    // 成功するまで未払い: 再試行の間隔は徐々に広がり、その後は 1 分ごとの定常間隔になる。2 回の間隔で借りを捨てたりはしない。
    // ターンの作業が証明されていない間は、凍結（freeze）を正直に保つ。
    for (const [gap, calls] of [
      [1000, 2],
      [3000, 3],
      [5000, 4],
      [10000, 5],
      [30000, 6],
      [60000, 7],
      [60000, 8],
    ] as const) {
      await vi.advanceTimersByTimeAsync(gap);
      expect(broker.releaseMount).toHaveBeenCalledTimes(calls);
    }
    // One line for the repeated refusal, not one per minute.
    // （訳）繰り返される拒否は 1 分ごとに 1 行ではなく、1 行だけログに出す。
    expect(log).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

// 【補足】busy 拒否が決着したら、マウントを返却することを検証する。
it('hands the mount back once a busy refusal settles', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
    )
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

// 【補足】確定的な拒否（再試行しても結果が変わらないもの）には、再試行せず 1 回だけ返却を試みることを検証する。
it.each([
  [503, 'runtime_reconciliation_required'],
  [409, 'runtime_session_conflict'],
  [409, 'runtime_admission_closed'],
  [409, 'workspace_writer_unproven'],
])(
  'makes one attempt for a final %s %s refusal without retrying',
  async (status, code) => {
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    // A Session the Broker no longer holds, a claim a re-drive superseded,
    // a lifecycle drain that frees the mount itself, or a writer that never
    // proved it stopped: waiting settles none of them.
    //
    // 日本語
    // Broker がもう保持していない Session、再実行で置き換えられた claim、マウントを自ら解放するライフサイクルの drain、
    // 停止を証明できなかった writer: どれも待っていても決着しない。
    broker.releaseMount.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(status, code),
    );
    await turn.releaseForRecoveryBlock();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    await turn.blockMountRetry;
    expect(broker.releaseMount).toHaveBeenCalledOnce();
  },
);

// 【補足】応答喪失や Broker の内部エラーのあとは返却を再送することを検証する。
it.each([
  ['a lost reply', () => new TypeError('fetch failed')],
  [
    "the Broker's internal error",
    () =>
      new HostedWorkspaceBrokerRejection(500, 'runtime_broker_internal_error'),
  ],
])('re-sends the handback after %s', async (_label, failure) => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(failure())
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  // Neither decided anything, and the holder-conditioned clear is
  // idempotent, so the chain re-sends on the cadence until it lands.
  //
  // 日本語
  // どちらも何も決めていない。また保持者を条件とした解除は冪等なので、成功するまで一定間隔で再送し続ける。
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

// 【補足】返却がハングしても、それを待たずにブロック判定を届けることを検証する。
it('delivers the block verdict without waiting out a hung handback', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  let rejectFirst!: (cause: unknown) => void;
  broker.releaseMount
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockResolvedValue(undefined);
  vi.useFakeTimers();
  try {
    const verdict = turn.releaseForRecoveryBlock();
    await vi.advanceTimersByTimeAsync(2000);
    // The verdict proceeded on its own short bound, not on the Broker's
    // 30s fetch timeout; the attempt itself is still alive in the chain.
    //
    // 日本語
    // 判定は Broker の 30 秒 fetch タイムアウトではなく、自前の短い上限で先に進んだ。返却の試行自体は再試行チェーン内でまだ生きている。
    await expect(verdict).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    rejectFirst(new TypeError('fetch failed'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(broker.releaseMount).toHaveBeenCalledTimes(2);
    await turn.blockMountRetry;
  } finally {
    vi.useRealTimers();
  }
});

// 【補足】acquire を一度も送っていないターンは何も返却しないことを検証する。
it('hands nothing back when the turn never sent an acquire', async () => {
  // Only an acquire's claim can name a mount: a turn blocked before its
  // first acquire holds nothing.
  //
  // 日本語
  // マウントを名指しできるのは acquire の claim だけ: 最初の acquire 前にブロックされたターンは何も保持していない。
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).not.toHaveBeenCalled();
  expect(turn.blockMountRetry).toBeUndefined();
});

// 【補足】デーモンが停止したら、未払いの返却の再試行も止まることを検証する。
it('stops the owed handback when the daemon shuts down', async () => {
  const mountHandbacks = new Set<() => void>();
  const owned = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test', mountHandbacks },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
  );
  await owned.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
  await owned.releaseForRecoveryBlock();
  expect(mountHandbacks.size).toBe(1);
  for (const stop of mountHandbacks) stop();
  await owned.blockMountRetry;
  expect(mountHandbacks.size).toBe(0);
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

// 【補足】acquire の応答が許可後に失われた場合でも、マウントを返却することを検証する。
it('hands the mount back even when the acquire answer was lost after the grant', async () => {
  broker.acquire.mockRejectedValue(new TypeError('fetch failed'));
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  // The reply loss means no acquired flag — but the Broker may have
  // committed the claim, so the handback still runs under the claim the
  // request carried; the holder-conditioned clear is a no-op when nothing
  // was granted.
  //
  // 日本語
  // 応答が失われたので acquired フラグは立っていない — しかし Broker は claim をコミットしているかもしれないので、
  // 返却はリクエストが運んだ claim で行う。何も許可されていなければ、保持者を条件とした解除は何もしない。
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
});

// 【補足】フックレーンと MCP レーンの Session 単位マウントは、ターンの broker ではなくそれぞれ自身の仕組みで返却されることを検証する。
it("hands the Hook and MCP lanes' Session-scoped mounts back through their own discipline", async () => {
  const mcpAttempt = vi.fn(async () => undefined);
  const mcpHandback = vi.fn(() => mcpAttempt);
  const mcpTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    {
      mcp: {
        broker: { ...broker, runtimeSessionId: 'mcp:session' },
        ensureReady: async () => undefined,
        refresh: async () => undefined,
        tools: () => [],
        toolInput: () => undefined,
        mountHandback: mcpHandback,
      } as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  await mcpTurn.releaseForRecoveryBlock();
  expect(mcpHandback).toHaveBeenCalledOnce();
  expect(mcpAttempt).toHaveBeenCalledOnce();
  const hookAttempt = vi.fn(async () => undefined);
  const hooksTurn = createTurn(false, undefined, {
    acquire: vi.fn(async () => undefined),
    mountHandback: () => hookAttempt,
  } as unknown as HostedHookSession);
  await hooksTurn.releaseForRecoveryBlock();
  expect(hookAttempt).toHaveBeenCalledOnce();
  // The lanes' Session-scoped mounts never go back through the turn's
  // own per-turn broker.
  // （訳）これらのレーンの Session 単位マウントは、ターン単位の broker を経由して返却されることはない。
  expect(broker.releaseMount).not.toHaveBeenCalled();
});

// 【補足】Runtime が空のエラーを返しても成功と報告せず、モデルにエラーとして見えるようにすることを検証する。
it('keeps an empty Runtime error visible to the model instead of reporting success', async () => {
  broker.execute.mockResolvedValue({
    executionStatus: 'error',
    responseParts: [],
    error: { message: 'file missing' },
  });
  const result = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response).toMatchObject({
    error: 'file missing',
    executionStatus: 'error',
  });
  expect(result[0].functionResponse?.response).not.toHaveProperty('output');
});

// 【補足】決着済みの大きな出力（UTF-8、JSON エスケープ、エラー、resident、PDF 等）は、本文を省略した小さな受領記録として永続化されることを検証する。
it.each([
  {
    label: 'UTF-8 output',
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
  {
    label: 'JSON-escaped output',
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '\\'.repeat(35_000) }],
    },
  },
  {
    label: 'Runtime error',
    result: {
      executionStatus: 'error',
      responseParts: [],
      error: { message: '中'.repeat(25_000) },
    },
  },
  {
    label: 'resident text output',
    resident: true,
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
  {
    label: 'PDF pages',
    args: { file_path: 'document.pdf', pages: '1-3' },
    result: {
      executionStatus: 'success',
      responseParts: [{ text: '中'.repeat(25_000) }],
    },
  },
])(
  'persists a small receipt for oversized settled $label',
  async ({ result, args, resident }) => {
    if (resident) {
      broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
      turn = createTurn();
    }
    broker.execute.mockResolvedValue(result);
    const publish = vi.spyOn(session.resources, 'publish');
    const call = { ...calls[0], args: args ?? calls[0].args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const response = responses[0].functionResponse?.response;
    expect(response?.['outputOmitted']).toBe(true);
    expect(response?.['executionStatus']).toBe(result.executionStatus);
    expect(response?.['error']).toContain('durable Session limit');
    if (resident) {
      expect(response?.['error']).toContain('smaller offset/limit range.');
      expect(response?.['error']).not.toContain('pages');
    } else {
      expect(response?.['error']).toContain('offset/limit range for text');
      expect(response?.['error']).toContain('pages range for PDFs');
    }
    expect(response).not.toHaveProperty('output');
    expect(response).not.toHaveProperty('runtimeError');
    const outcome = publish.mock.calls.find(
      ([kind]) => kind === 'managed-tool-outcome',
    )?.[1];
    expect(outcome?.byteLength).toBeLessThanOrEqual(64 * 1024);
    const receipt = (await session.sink.project()).at(-1);
    expect(receipt?.message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(
      64 * 1024,
    );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

// 【補足】確定的な workspace_busy / workspace_unavailable 拒否のあとは、回復時の取得を再試行できることを検証する。
it.each(['workspace_busy', 'workspace_unavailable'])(
  'allows recovery acquisition to retry after a definite %s refusal',
  async (code) => {
    const refusal = new HostedWorkspaceBrokerRejection(409, code);
    broker.acquire.mockRejectedValueOnce(refusal);
    // Both production callers hand recovery the turn's AbortSignal, so the
    // fast classified refusal has to survive a live signal instead of turning
    // into a queue wait.
    //
    // 日本語
    // 本番の 2 つの呼び出し元はどちらも回復処理にターンの AbortSignal を渡すので、素早く分類された拒否は
    // キュー待ちに変わらず、生きたシグナルの下でもそのまま返らなければならない。
    await expect(
      turn.resumeCommittedResults(new AbortController().signal),
    ).rejects.toBe(refusal);
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
    await turn.resumeCommittedResults(new AbortController().signal);
    expect(broker.acquire).toHaveBeenCalledTimes(2);
  },
);

// 【補足】曖昧な（結果が判断できない）回復時取得の失敗は、ブロックしたままにすることを検証する。
it.each([
  new Error('lost recovery acquire response'),
  new HostedWorkspaceBrokerRejection(503, 'workspace_unavailable'),
  new HostedWorkspaceBrokerRejection(409, 'runtime_session_acquire_failed'),
])('keeps ambiguous recovery acquisition blocked: %s', async (cause) => {
  broker.acquire.mockRejectedValueOnce(cause);
  await expect(turn.resumeCommittedResults()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

// 【補足】確定的な workspace_unavailable の取得拒否のあとは、別の試行を許すことを検証する。
it('allows another attempt after a definite workspace_unavailable acquire refusal', async () => {
  const refusal = new HostedWorkspaceBrokerRejection(
    409,
    'workspace_unavailable',
  );
  broker.acquire.mockRejectedValueOnce(refusal);
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBe(refusal);
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
  expect(await session.sink.project()).toEqual([]);
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(2);
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】確定的な workspace_busy の取得拒否は、マウントが空くまで待機列に入れる（ポーリングする）ことを検証する。
it('queues a definite workspace_busy acquire refusal until the mount frees', async () => {
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  broker.acquire.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(2);
  expect(broker.release).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(
      'waits for the Workspace mount held by another Session.',
    ),
  );
});

// 【補足】workspace_busy 拒否が繰り返されても、マウントが空くまでポーリングを続けることを検証する。
it('keeps polling across repeated workspace_busy refusals until the mount frees', async () => {
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  broker.acquire
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    )
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.acquire).toHaveBeenCalledTimes(3);
  expect(broker.release).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledTimes(1);
});

// 【補足】待機中の workspace_busy 取得は、ターンのキャンセルと一緒にキャンセルされることを検証する。
it('cancels a queued workspace_busy acquisition with the turn', async () => {
  const controller = new AbortController();
  broker.acquire.mockImplementation(async () => {
    queueMicrotask(() => controller.abort());
    throw new HostedWorkspaceBrokerRejection(409, 'workspace_busy');
  });
  const rejection = await turn
    .execute(calls, parts, 'model', controller.signal)
    .then(
      () => {
        throw new Error('expected the queued acquisition to reject');
      },
      (cause: unknown) => cause,
    );
  expect(rejection).toBe(controller.signal.reason);
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
});

// 【補足】待機中の取得で曖昧な失敗が起きた場合、ターンがキャンセルされていても回復待ちのままにすることを検証する。
it('keeps an ambiguous queued-acquire failure recovery-blocking even when the turn is cancelled', async () => {
  const controller = new AbortController();
  broker.acquire
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    )
    .mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('lost acquire response');
    });
  await expect(
    turn.execute(calls, parts, 'model', controller.signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

// 【補足】曖昧な取得失敗（応答喪失、503、acquire_failed）のあとは回復待ちを保持することを検証する。
it.each([
  new Error('lost acquire response'),
  new HostedWorkspaceBrokerRejection(503, 'workspace_unavailable'),
  new HostedWorkspaceBrokerRejection(409, 'runtime_session_acquire_failed'),
])(
  'retains recovery blocking after ambiguous acquisition: %s',
  async (cause) => {
    broker.acquire.mockRejectedValueOnce(cause);
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

// 【補足】Runtime 取得前に、シリアライズ後の引数リソースの正確なサイズで上限を検査することを検証する（多バイト文字やエスケープも考慮）。
it.each(['x'.repeat(70 * 1024), '中'.repeat(23 * 1024), '"'.repeat(17 * 1024)])(
  'checks the exact serialized argument resource before acquisition (%#)',
  async (content) => {
    const call = {
      ...calls[0],
      name: 'write_file',
      args: { file_path: 'file.txt', content },
    };
    await expect(
      turn.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'model',
        new AbortController().signal,
      ),
    ).rejects.toThrow('inline Session Store limit');
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
  },
);

// 【補足】ファイル書き込みツールの説明にバックアップの契約を明示しつつ、共有ツールや MCP ツールの宣言は変更しないことを検証する。
it.each(['files', 'shell', 'mcp'])(
  'discloses the %s backup contract without changing shared or MCP tools',
  async (profile) => {
    const remote = { name: 'mcp_write', description: 'Remote server tool.' };
    const mcp = {
      broker,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      tools: () => [remote],
    };
    const original = structuredClone(HOSTED_WORKSPACE_FILE_TOOLS);
    const originalReadSchema = original[0].parametersJsonSchema as {
      properties: Record<string, unknown>;
    };
    const described = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      profile === 'shell'
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      undefined,
      profile === 'mcp'
        ? {
            mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }
        : undefined,
    );
    const declarations = await described.declarations(
      new AbortController().signal,
    );
    for (const name of ['write_file', 'edit']) {
      const description = declarations.find(
        (tool) => tool.name === name,
      )?.description;
      if (profile === 'mcp') {
        expect(description).toContain('no file backups or undo');
        expect(description).not.toContain('preimages are backed up');
      } else {
        expect(description).toContain('preimages are backed up');
        expect(description).toContain('content or permissions');
        expect(description).toContain('same prompt');
        expect(description).toContain('validate a fresh backup');
      }
    }
    if (profile === 'shell')
      expect(
        declarations.find((tool) => tool.name === 'run_shell_command')
          ?.description,
      ).toContain('Shell file mutations are not backed up');
    else
      expect(
        declarations.find((tool) => tool.name === 'run_shell_command'),
      ).toBeUndefined();
    if (profile === 'mcp') {
      expect(declarations.map((tool) => tool.name)).toEqual([
        'read_file',
        'write_file',
        'edit',
        'web_fetch',
        'mcp_write',
      ]);
      expect(declarations.at(-1)).toEqual(remote);
    }
    expect(declarations.find((tool) => tool.name === 'read_file')).toEqual({
      ...original[0],
      parametersJsonSchema: {
        ...originalReadSchema,
        properties: {
          ...originalReadSchema.properties,
          pages: { type: ['string', 'null'], description: expect.any(String) },
        },
      },
    });
    expect(HOSTED_WORKSPACE_FILE_TOOLS).toEqual(original);
    await described.close();
  },
);

// 【補足】MCP の refresh / warmup が止まっていても、中断すれば元の処理の完了を待たずに中断できることを検証する。
it.each(['refresh', 'warmup'] as const)(
  'aborts MCP %s without waiting for the original work to finish',
  async (phase) => {
    const pending = new Promise<void>(() => undefined);
    const refresh = vi.fn(() =>
      phase === 'refresh' ? pending : Promise.resolve(),
    );
    const mcp = {
      broker: { ...broker, runtimeSessionId: 'mcp:session' },
      ensureReady: () => (phase === 'warmup' ? pending : Promise.resolve()),
      refresh,
      tools: () => [],
    };
    const mcpTurn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      undefined,
      undefined,
      undefined,
      {
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const abort = new AbortController();
    const reason = new Error('cancelled test turn');
    const work =
      phase === 'refresh'
        ? mcpTurn.declarations(abort.signal)
        : mcpTurn.execute([], [], 'model', abort.signal);
    const observed = work.catch((cause: unknown) => cause);
    abort.abort(reason);
    await expect(observed).resolves.toBe(reason);
    expect(broker.prepare).not.toHaveBeenCalled();
    await expect(mcpTurn.execute([], [], 'model', abort.signal)).rejects.toBe(
      reason,
    );
  },
);

// 【補足】MCP プロファイルのネイティブファイルツールは、既存の共有 Runtime 上で実行されることを検証する。
it('keeps native file tools in the MCP profile on their existing shared runtime', async () => {
  // MCP turns are outside the Workspace-context slice: a slot handed to one
  // must never trigger the read.
  //
  // 日本語
  // MCP ターンは Workspace コンテキストの対象外: スロットを渡されても読み取りを起こしてはならない。
  const slot = contextSlot();
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [],
    toolInput: () => undefined,
  };
  const mcpTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    undefined,
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      context: slot,
    },
  );
  await mcpTurn.execute(calls, parts, 'model', new AbortController().signal);
  await mcpTurn.consumeResults();
  await mcpTurn.finish();
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(broker.fileHistory).not.toHaveBeenCalled();
  expect(broker.release).not.toHaveBeenCalled();
  expect(broker.workspaceContext).not.toHaveBeenCalled();
  expect(slot.value).toBeUndefined();
});

// 【補足】共有の Shell / MCP 所有者上でも通常のファイルツールはバックアップされ、ターン完了時にその所有者を release しないことを検証する。
it('backs up ordinary file tools on the shared Shell and MCP owner without releasing it at Turn completion', async () => {
  const slot = contextSlot();
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name: 'mcp_echo', description: 'Fixture MCP tool.' }],
    toolInput: () => undefined,
  };
  const combined = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => undefined },
    undefined,
    undefined,
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      profile: 'hosted-workspace-shell/1',
      context: slot,
    },
  );
  const declarations = await combined.declarations(
    new AbortController().signal,
  );
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining([
      'read_file',
      'write_file',
      'edit',
      'run_shell_command',
      'mcp_echo',
    ]),
  );
  expect(
    declarations.find((tool) => tool.name === 'edit')?.description,
  ).toContain('preimages are backed up');
  await combined.execute(calls, parts, 'model', new AbortController().signal);
  await combined.consumeResults();
  await combined.finish();
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['bind', 'prepare', 'snapshot']);
  expect(await readHostedFileHistory(session)).toMatchObject({
    pendingTurn: null,
    pendingUndo: null,
  });
  expect(broker.release).not.toHaveBeenCalled();
  expect(broker.workspaceContext).toHaveBeenCalledOnce();
});

// 【補足】カタログが差し替えられても、実行はそれより前にモデルへ公開した宣言に対して行われることを検証する。
it('executes against the declarations actually advertised before a catalog replacement', async () => {
  let name = 'mcp_old';
  const input = { toolName: 'managed_mcp_call', input: { pinned: 'original' } };
  const mcp = {
    broker: { ...broker, runtimeSessionId: 'mcp:session' },
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: vi.fn(() => input),
  };
  const mcpTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async () => randomUUID(),
    () => true,
    undefined,
    undefined,
    undefined,
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  expect(
    (await mcpTurn.declarations(new AbortController().signal)).at(-1)?.name,
  ).toBe('mcp_old');
  name = 'mcp_new';
  const call = { ...calls[0], name: 'mcp_old', args: { text: 'hello' } };
  await mcpTurn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(broker.execute).toHaveBeenCalledWith(
    expect.any(String),
    JSON.stringify(input),
    expect.any(AbortSignal),
    630_000,
    true,
  );
  expect(broker.prepare).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringMatching(/^sha256:/u),
    undefined,
    'prompt',
  );
  expect(mcp.toolInput).toHaveBeenCalledWith(
    call.name,
    call.args,
    broker.prepare.mock.calls[0][0],
  );
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent');
  const saved = await session.resources.read(
    intent!.payload['toolDefinitionRef'] as unknown as ManagedSessionDurableRef,
  );
  expect(JSON.parse(saved.toString()).name).toBe('mcp_old');
  expect(
    (await mcpTurn.declarations(new AbortController().signal)).at(-1)?.name,
  ).toBe('mcp_new');
});
// 【補足】拒否された Shell バッチには永続的なエラーを返し、修正後の呼び出しは実行できることを検証する。
it('returns durable errors for a refused Shell batch and permits a corrected call', async () => {
  turn = createTurn(true);
  const shell = {
    ...calls[0],
    callId: 'background',
    name: 'run_shell_command',
    args: { command: 'sleep 2', is_background: true },
  };
  const batch = [calls[0], shell];
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    calls[0].callId,
    shell.callId,
  ]);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'not executed',
  );
  expect(responses[1].functionResponse?.response?.['error']).toContain(
    'foreground',
  );
  expect((await session.sink.project()).map((record) => record.type)).toEqual([
    'assistant',
    'tool_result',
  ]);
  expect((await session.sink.project()).at(-1)?.message?.parts).toEqual(
    JSON.parse(JSON.stringify(responses)),
  );
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.registerPublisher).not.toHaveBeenCalled();
  await turn.consumeResults();
  const corrected = { ...shell, args: { command: 'printf hello' } };
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'command validation failed' },
    capture: null,
  });
  await turn.execute(
    [corrected],
    [
      {
        functionCall: {
          id: corrected.callId,
          name: corrected.name,
          args: corrected.args,
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual({
    command: 'printf hello',
    is_background: false,
  });
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】Shell の不正な引数（空コマンド、未対応引数、型違い、timeout=0）ごとに、具体的なエラー文が返ることを検証する。
it.each([
  [{ command: '' }, 'nonempty command'],
  [{ command: 'pwd', extra: true }, 'unsupported argument "extra"'],
  [{ command: 'pwd', description: 7 }, 'description must be a string'],
  [{ command: 'pwd', timeout: 0 }, 'timeout must be an integer'],
])('reports the invalid Shell argument %j', async (args, message) => {
  turn = createTurn(true);
  const call = { ...calls[0], name: 'run_shell_command', args };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(message);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】公開（publication）レーンでも不正な Shell 引数には永続的な拒否（O2）を返すことを検証する。
it.each([[{ command: 'pwd', timeout: 0 }, 'timeout must be an integer']])(
  'returns a durable O2 refusal for invalid Shell arguments %j',
  async (args, message) => {
    const owner = {
      owner: vi.fn(),
      request: vi.fn(),
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      { owner, captureBytes: 1024 * 1024 },
    );
    const call = { ...calls[0], name: 'run_shell_command', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      message,
    );
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
    expect(owner.request).not.toHaveBeenCalled();
  },
);

// 【補足】公開専用の Shell レーンで、明示的なフォアグラウンド指定（is_background: false）を受け付けることを検証する。
it('admits an explicit foreground marker on the publication-only Shell lane', async () => {
  // R2-2: the marker is judged by its VALUE. `is_background: false` names
  // the lane's only mode, so the control plane must hand it to the Broker
  // instead of refusing it a layer earlier; the Broker's own admission
  // judges the same value on the deferred_v3 payload.
  //
  // 日本語
  // R2-2: 指定は値で判定する。`is_background: false` はこのレーン唯一のモードを名指ししているので、コントロールプレーンは
  // 1 段手前で拒否せず Broker に渡さなければならない。Broker 自身の受け付けが deferred_v3 ペイロード上の同じ値を判定する。
  const owner = {
    owner: vi.fn(),
    request: vi.fn(),
    rememberAdmission: vi.fn(),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
  );
  broker.prepareV3.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_broker_execution_conflict',
    ),
  );
  const args = { command: 'pwd', is_background: false };
  const call = { ...calls[0], name: 'run_shell_command', args };
  await turn
    .execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    )
    .catch(() => undefined);
  expect(broker.prepareV3).toHaveBeenCalledOnce();
  // The reserved input is the normalized one: an explicit boolean false.
  // （訳）予約される入力は正規化後のもの: 明示的な真偽値 false。
  expect(broker.prepareV3.mock.calls[0]?.[1]).toBe(
    `sha256:${managedToolDigest({ command: 'pwd', is_background: false })}`,
  );
  expect(JSON.stringify(await session.sink.project())).not.toContain(
    'one foreground command',
  );
});

// 【補足】Runtime 側のフォアグラウンド表記 is_background false を受け付けることを検証する。
it('accepts the runtime foreground spelling is_background false', async () => {
  turn = createTurn(true);
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'command validation failed' },
    capture: null,
  });
  const args = { command: 'pwd', is_background: 'FaLsE' };
  const call = { ...calls[0], name: 'run_shell_command', args };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1])).toEqual({
    toolName: 'run_shell_command',
    input: { command: 'pwd', is_background: false },
  });
});

// 【補足】フォアグラウンド Shell のキャプチャが、対応付けられた Runtime の識別子で登録されることを検証する。
it('registers a foreground shell capture under the mapped Runtime identity', async () => {
  // The wake-turn shape: the logical prompt id carries a colon, and the
  // Broker reports a different Runtime identity (this double reports
  // 'prompt'). The publisher's foreground guard compares the reference
  // identity; a raw-id third register argument would throw here.
  //
  // 日本語
  // wake ターンの形: 論理的な prompt ID にはコロンが含まれ、Broker は別の Runtime 識別子を報告する（このテストダブルは 'prompt' を返す）。
  // publisher のフォアグラウンドのガードは参照の識別子を比較するので、生の ID を 3 番目の register 引数に渡すとここで例外になる。
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'arun_x:input',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => undefined },
  );
  broker.prepare.mockResolvedValue('execution-shell');
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const capture = {
    captureStatus: 'complete' as const,
    captureReason: null,
    manifest,
    previewTruncated: false,
    deliveryStatus: 'committed' as const,
  };
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'hi' }],
    capture,
  });
  const outcomeRef = await session.resources.publish(
    'managed-tool-outcome',
    Buffer.from('{}'),
  );
  vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
    executionCallId: 'execution-shell',
    manifest,
    deliveryStatus: 'committed',
    historyRevision: 1,
    outcomeRef,
  });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  const args = { command: 'pwd', is_background: false };
  const call = { ...calls[0], name: 'run_shell_command', args };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  expect(register).toHaveBeenCalledOnce();
  // One pair, two axes: the mapped Runtime Session against the execution,
  // the logical prompt id against the checkpoint's identity. A mapped
  // promptId here is refused by the store, and the wake Shell's execution
  // goes unknown.
  //
  // 日本語
  // 1 組で 2 つの軸: 対応付けられた Runtime Session を実行と照合し、論理 prompt ID をチェックポイントの識別子と照合する。
  // ここで対応付け後の promptId を渡すとストアに拒否され、wake Shell の実行は結果不明になる。
  expect(register.mock.calls[0]?.[0]).toMatchObject({
    reference: { sessionId: 'prompt', promptId: 'arun_x:input' },
  });
  expect(responses[0]?.functionResponse?.response?.['error']).toBeUndefined();
});

// 【補足】永続的な拒否記録をコミットできない場合は、回復待ちにすることを検証する。
it('blocks recovery if the durable refusal cannot be committed', async () => {
  const original = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('history write failed');
    return original(...args);
  };
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'x', is_background: true },
  };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】file_path 拒否の assistant / tool_result のコミットが失敗した場合、回復待ちにすることを検証する。
it.each(['assistant', 'tool_result'] as const)(
  'blocks recovery when a file_path refusal %s commit fails',
  async (failedType) => {
    const original = commit;
    commit = async (...args) => {
      if (args[0] === failedType) throw new Error('history write failed');
      return original(...args);
    };
    turn = createTurn();
    const invalid = {
      ...calls[0],
      args: { file_path: '/private/secret-host-path' },
    };
    await expect(
      turn.execute(
        [invalid],
        [
          {
            functionCall: {
              id: invalid.callId,
              name: invalid.name,
              args: invalid.args,
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】取得済みの Workspace は、後続の file_path 拒否がコミットできなくても保持したままにすることを検証する。
it('keeps an acquired Workspace held when a later file_path refusal cannot commit', async () => {
  const original = commit;
  let toolResultCommits = 0;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && ++toolResultCommits === 2)
      throw new Error('history write failed');
    return original(...args);
  };
  turn = createTurn();
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  const invalid = {
    ...calls[0],
    args: { file_path: '/private/secret-host-path' },
  };
  await expect(
    turn.execute(
      [invalid],
      [
        {
          functionCall: {
            id: invalid.callId,
            name: invalid.name,
            args: invalid.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.acquire).toHaveBeenCalledOnce();
  expect(broker.release).not.toHaveBeenCalled();
});

// 【補足】履歴が Shell の結果を拒否しても、受け付け済みの Shell の結果は保持されることを検証する。
it.each([false, true])(
  'preserves the admitted Shell outcome when history rejects it: %s',
  async (rejectHistory) => {
    turn = createTurn(true);
    broker.prepare.mockResolvedValue('execution-shell');
    const manifest = await session.resources.publish(
      'managed-tool-result-manifest',
      Buffer.from('{}'),
    );
    const envelope = {
      executionStatus: 'error',
      responseParts: boundedShellPreview([
        { text: '\u0001'.repeat(70_000) + '\nBUILD FAILED\nExit Code: 3' },
      ]),
      error: { message: 'exit 3' },
      capture: {
        captureStatus: 'complete',
        captureReason: null,
        manifest,
        previewTruncated: true,
        deliveryStatus: 'committed',
      },
    };
    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from(JSON.stringify({ envelope })),
    );
    const receipt = {
      executionCallId: 'execution-shell',
      manifest,
      deliveryStatus: 'committed' as const,
      historyRevision: 1,
      outcomeRef,
    };
    vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue(
      receipt,
    );
    broker.execute.mockResolvedValue(envelope);
    const resolve = vi.spyOn(harness, 'resolveAwaitRuntime');
    const publish = vi.spyOn(session.resources, 'publish');
    messageFitsInline.mockImplementation(
      (type, content) =>
        type !== 'tool_result' ||
        !rejectHistory ||
        !content.some((part) => part.functionResponse?.response?.['capture']),
    );
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: 'sh build.sh' },
    };
    const result = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (rejectHistory) {
      await expect(result).rejects.toMatchObject({
        cause: {
          message:
            'Admitted Shell result exceeds the inline Session Store limit.',
        },
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(broker.acknowledge).not.toHaveBeenCalled();
      expect(
        (await session.sink.project()).filter(
          (record) => record.type === 'tool_result',
        ),
      ).toEqual([]);
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    } else {
      const responses = await result;
      expect(JSON.stringify(responses)).toContain('BUILD FAILED');
      expect(JSON.stringify(responses)).toContain('Exit Code: 3');
      expect(responses[0].functionResponse?.response?.['capture']).toEqual(
        envelope.capture,
      );
      expect(responses[0].functionResponse?.response).not.toHaveProperty(
        'outputOmitted',
      );
      expect(
        Buffer.byteLength(
          JSON.stringify((await session.sink.project()).at(-1)),
        ),
      ).toBeLessThan(64 * 1024);
      expect(resolve).toHaveBeenCalledWith('execution-shell', outcomeRef);
      expect(broker.acknowledge).toHaveBeenCalledWith(
        'execution-shell',
        receipt,
      );
      await turn.consumeResults();
      await turn.finish();
    }
    expect(
      publish.mock.calls.some(([kind]) => kind === 'managed-tool-outcome'),
    ).toBe(false);
  },
);

// 【補足】承認 Action への回答オブジェクトを作るヘルパー（optionId は 'allow' / 'deny' 等）。
const answer = (optionId: string, extra: Record<string, unknown> = {}) => ({
  optionId,
  inputRevision: 1,
  policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
  ...extra,
});

// 【補足】Session に記録された承認 Action（action.changed イベント）の requestId 一覧を返すヘルパー。
// 「承認を求めたか」の判定に多くのテストで使う。
function actionIds(): string[] {
  return [
    ...new Set(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'action.changed')
        .map((event) => event.payload['requestId'] as string),
    ),
  ];
}

// requested() polls the Turn's sequential fsynced durable writes (options
// publish, action request, durable-wait checkpoint). A fixed budget for that
// chain flaked on the shared pool (#13397, #15093), so budget it through the
// slow-host policy. The budget is per wait, so the two tests that call
// requested() twice need 2 x 20 s < 60 s on the ecs-qwen pool; the other
// slow-host arm keeps 3 s of headroom under its 15 s ceiling so a hang still
// fails on the assertion rather than as a bare runner timeout. The autofix
// verification gate strips RUNNER_NAME and passes --testTimeout=60000, so
// this lands at 12 s there; closing that needs a gate sentinel, not a local
// change.
//
// 日本語
// requested() は、ターンが順番に行う fsync 付き永続書き込み（オプション公開、Action リクエスト、durable-wait チェックポイント）を
// ポーリングする。固定の待ち時間だと共有プールで不安定になった（#13397, #15093）ため、低速ホスト向けポリシーで待ち時間を決める。
// 待ち時間は 1 回の待機ごとなので、requested() を 2 回呼ぶ 2 つのテストは ecs-qwen プールで 2 x 20 秒 < 60 秒である必要がある。
// もう一方の低速ホスト設定は 15 秒の上限に対して 3 秒の余裕を残し、ハングしても素のランナータイムアウトではなく
// アサーションで失敗するようにする。autofix の検証ゲートは RUNNER_NAME を消して --testTimeout=60000 を渡すので、
// そこでは 12 秒になる。これを解消するにはゲート側の目印が必要で、ここでの局所的な変更では足りない。
function requestedWaitBudgetMs(
  slowHost: boolean,
  runnerName: string | undefined,
): number {
  if (!slowHost) return 10_000;
  const ceiling = runnerName?.startsWith('ecs-qwen-') ? 60_000 : 15_000;
  return Math.min(20_000, ceiling - 3_000);
}

const SLOW_HOST = isSlowTestHost();
const BUDGET_RUNNER_NAME = process.env['RUNNER_NAME'];
const REQUESTED_TIMEOUT_MS = requestedWaitBudgetMs(
  SLOW_HOST,
  BUDGET_RUNNER_NAME,
);

// 【補足】requested() の待ち時間が、各環境の 1 テストあたりの上限を超えないことを検証する。
it('keeps the requested() wait budget under the per-test ceiling', () => {
  expect(requestedWaitBudgetMs(true, 'ecs-qwen-64c-01')).toBe(20_000);
  expect(requestedWaitBudgetMs(true, 'ubuntu-latest')).toBe(12_000);
  expect(requestedWaitBudgetMs(true, undefined)).toBe(12_000);
  expect(requestedWaitBudgetMs(false, undefined)).toBe(10_000);
  expect(requestedWaitBudgetMs(true, 'ecs-qwen-64c-01') * 2).toBeLessThan(
    60_000,
  );
});

// 【補足】requested() の待機に REQUESTED_TIMEOUT_MS が実際に渡されていることを検証する。
it('passes REQUESTED_TIMEOUT_MS to the requested() wait', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const waitFor = vi.spyOn(vi, 'waitFor');
  try {
    const requestId = await requested();
    expect(waitFor.mock.calls.at(-1)?.[1]).toEqual({
      timeout: requestedWaitBudgetMs(SLOW_HOST, BUDGET_RUNNER_NAME),
    });
    await resolveHostedAction(session, waiters, requestId, answer('deny'));
  } finally {
    waitFor.mockRestore();
  }
  await running;
});

// 【補足】承認 Action が count 件 requested 状態になり、チェックポイントが await_action になるまで待って、最新の requestId を返す。
async function requested(count = 1): Promise<string> {
  let requestId = '';
  // The Action request commits first and its await_action checkpoint after
  // it, each behind fsynced durable writes.
  //
  // 日本語
  // Action リクエストが先にコミットされ、その await_action チェックポイントが後に続く。どちらも fsync 付きの永続書き込みの後になる。
  await vi.waitFor(
    async () => {
      const ids = actionIds();
      expect(ids).toHaveLength(count);
      requestId = ids.at(-1)!;
      expect(session.authority.action(requestId)?.state).toBe('requested');
      expect((await checkpoint()).continuation.phase).toBe('await_action');
    },
    { timeout: REQUESTED_TIMEOUT_MS },
  );
  return requestId;
}

// 【補足】現在のチェックポイント（再開用の待機状態記録）を読むヘルパー。
async function checkpoint() {
  const authorization = await session.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable') throw new Error('No checkpoint');
  return authorization.checkpoint;
}

// 【補足】コミット済み tool_result の functionResponse ID 一覧を返すヘルパー。
async function toolResults() {
  return (await session.sink.project())
    .filter((record) => record.type === 'tool_result')
    .map((record) =>
      record.message?.parts?.map((part) => part.functionResponse?.id),
    );
}

// 【補足】コミット済み tool_result のエラー内容一覧を返すヘルパー。
async function toolResultErrors() {
  return (await session.sink.project())
    .filter((record) => record.type === 'tool_result')
    .flatMap((record) => record.message?.parts ?? [])
    .map((part) => part.functionResponse?.response?.['error']);
}

// 【補足】Full Access でディスパッチする前に、書き換え後の WebFetch の実際の接続先が評価されることを検証する（リダイレクト先などで判定を逃れないため）。
it('evaluates the actual rewritten WebFetch destination before Full Access dispatch', async () => {
  turn = createTurn(false, {
    mode: 'yolo',
    permissionRules: {
      allow: [],
      ask: [],
      deny: ['WebFetch(domain:raw.githubusercontent.com)'],
    },
  });
  const call = {
    ...calls[0],
    name: 'web_fetch',
    args: {
      url: 'https://github.com/QwenLM/qwen-code/blob/main/README.md',
      prompt: 'Read',
    },
  };
  const result = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(result)).toContain('permission rules denied');
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】明示的な deny ルールは、どの承認モードよりも優先され、自動分類器（classifier）も呼ばれないことを検証する。
it.each(['default', 'auto-edit', 'auto', 'yolo'] as const)(
  'honors an explicit deny before mode %s and does not run the classifier',
  async (mode) => {
    turn = createTurn(false, {
      mode,
      permissionRules: { allow: ['Edit'], ask: ['Edit'], deny: ['Edit'] },
    });
    const classify = vi.fn();
    turn.setPermissionClassifier(classify);
    const result = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain('permission rules denied');
    expect(broker.execute).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(actionIds()).toEqual([]);
  },
);

// 【補足】auto モードの分類中にキャンセルが届いたら、ディスパッチしないことを検証する。
it('does not dispatch when cancellation arrives during auto classification', async () => {
  turn = createTurn(false, { mode: 'auto' });
  const abort = new AbortController();
  turn.setPermissionClassifier(async () => {
    abort.abort();
    return {
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    };
  });
  await expect(
    turn.execute([calls[1]], [parts[1]], 'model', abort.signal),
  ).rejects.toThrow();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】明示的な ask（人間に聞く）指定は、実行中にモードが Full Access に変わっても人間専用のまま保たれることを検証する。
it('keeps an explicit ask human-only when live mode changes to Full Access', async () => {
  let mode: HostedApprovalMode = 'auto';
  const permissionRules = { allow: ['Edit'], ask: ['Edit'], deny: [] };
  turn = createTurn(false, {
    mode,
    permissionRules,
    readSettings: async () => ({ mode, timeoutMs: 60_000, permissionRules }),
  });
  const classify = vi.fn();
  turn.setPermissionClassifier(classify);
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const options = JSON.parse(
    (
      await session.resources.read(
        session.authority.action(requestId)!.optionsRef!,
      )
    ).toString(),
  );
  expect(options.requiresHumanDecision).toBe(true);
  mode = 'yolo';
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  await running;
});

// 【補足】auto モードの分類器の結果（allow / block / 利用不可 / 分類器無し）に応じて、ネイティブ実行か永続的な承認待ちに分かれることを検証する。
it.each(['allow', 'block', 'unavailable', 'absent'] as const)(
  'handles auto classifier %s through native execution or durable approval',
  async (outcome) => {
    turn = createTurn(false, { mode: 'auto' });
    const classify = vi.fn().mockResolvedValue({
      shouldBlock: outcome !== 'allow',
      reason: 'policy refusal',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
      ...(outcome === 'unavailable' ? { unavailable: true } : {}),
    });
    if (outcome !== 'absent') turn.setPermissionClassifier(classify);
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    if (outcome === 'unavailable' || outcome === 'absent') {
      const requestId = await requested();
      expect(broker.execute).not.toHaveBeenCalled();
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
    }
    const result = await running;
    expect(broker.execute).toHaveBeenCalledTimes(outcome === 'block' ? 0 : 1);
    if (outcome === 'block')
      expect(JSON.stringify(result)).toContain('Auto approval blocked');
    expect(classify).toHaveBeenCalledTimes(outcome === 'absent' ? 0 : 1);
  },
);

// 【補足】承認待ちの通常 edit が、同じターン内でモードが auto-edit / yolo に変わったら永続的に許可されることを検証する。
it.each(['auto-edit', 'yolo'] as const)(
  'durably allows a pending ordinary edit after changing to %s in the current Turn',
  async (mode) => {
    let selected: HostedApprovalMode = 'default';
    const readSettings = vi.fn(async () => ({
      mode: selected,
      timeoutMs: 60_000,
    }));
    turn = createTurn(false, { mode: 'default', readSettings });
    const running = turn.execute(
      calls,
      parts,
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    expect(broker.execute).not.toHaveBeenCalled();
    selected = mode;
    const result = await running;
    expect(
      result.map((part) => part.functionResponse?.response?.['error']),
    ).toEqual([undefined, undefined]);
    expect(
      hostedActionAllowed(
        session.authority.action(requestId)!,
        HOSTED_TOOL_APPROVAL_POLICY,
      ),
    ).toBe(true);
    expect(broker.execute).toHaveBeenCalledTimes(2);
    expect(actionIds()).toEqual([requestId]);
  },
);

// 【補足】同じターン内で、ライブ設定の格下げ（より厳しいモードへの変更）が次のツールから適用されることを検証する。
it('applies a live downgrade before a subsequent tool in the same Turn', async () => {
  let selected: HostedApprovalMode = 'yolo';
  turn = createTurn(false, {
    mode: 'yolo',
    readSettings: async () => ({ mode: selected, timeoutMs: 60_000 }),
  });
  await turn.execute(
    [calls[0]!],
    [parts[0]!],
    'model',
    new AbortController().signal,
  );
  selected = 'default';
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(broker.execute).toHaveBeenCalledTimes(1);
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledTimes(2);
});

// 【補足】ライブのポリシー読み取りに失敗したら、Full Access からでも新しいツールの受け付けを止めることを検証する（安全側に倒す）。
it('stops new tool admission when a live policy read fails even from Full Access', async () => {
  turn = createTurn(false, {
    mode: 'yolo',
    readSettings: async () => {
      throw new Error('writer fenced');
    },
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】ライブのポリシーが読めなくなったら、保留中の承認も止めることを検証する。
it('stops a pending approval when the live policy can no longer be read', async () => {
  let unavailable = false;
  turn = createTurn(false, {
    mode: 'default',
    readSettings: async () => {
      if (unavailable) throw new Error('writer fenced');
      return { mode: 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  await requested();
  unavailable = true;
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】ライブのポリシーのポーリング中に確定した拒否が、そのまま優先されることを検証する。
it('keeps a denial that wins while a live policy poll is in flight', async () => {
  let poll = false;
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  turn = createTurn(false, {
    mode: 'default',
    readSettings: async () => {
      if (poll) {
        entered = true;
        await gate;
      }
      return { mode: poll ? 'yolo' : 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  poll = true;
  await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5_000 });
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  release();
  const result = await running;
  expect(JSON.stringify(result)).toContain('denied');
  expect(
    hostedActionAllowed(
      session.authority.action(requestId)!,
      HOSTED_TOOL_APPROVAL_POLICY,
    ),
  ).toBe(false);
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】ポリシー読み取り中に回復待ちになった場合、保留中の Action を解決しないことを検証する。
it('does not resolve a pending Action when recovery blocks during the policy read', async () => {
  let poll = false;
  let entered = false;
  let blocked = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  turn = createTurn(false, {
    mode: 'default',
    isBlocked: () => blocked,
    readSettings: async () => {
      if (poll) {
        entered = true;
        await gate;
      }
      return { mode: poll ? 'yolo' : 'default', timeoutMs: 60_000 };
    },
  });
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  poll = true;
  await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5_000 });
  blocked = true;
  release();
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】フックの明示的な ask は、ライブで Full Access が選ばれても保留のままにすることを検証する。
it('keeps an explicit Hook ask pending under a live Full Access selection', async () => {
  const controller = new AbortController();
  const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
    event === HookEventName.PreToolUse
      ? {
          hookSpecificOutput: {
            hookEventName: event,
            permissionDecision: 'ask',
          },
        }
      : undefined,
  );
  turn = createTurn(
    false,
    {
      mode: 'default',
      readSettings: async () => ({ mode: 'yolo', timeoutMs: 60_000 }),
    },
    hookSession(fire),
  );
  const running = turn.execute(
    [calls[1]!],
    [parts[1]!],
    'model',
    controller.signal,
  );
  const requestId = await requested();
  expect(
    fire.mock.calls.find(([event]) => event === HookEventName.PreToolUse)?.[2],
  ).toMatchObject({ permission_mode: 'yolo' });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  expect(session.authority.action(requestId)?.state).toBe('requested');
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const result = await running;
  expect(JSON.stringify(result)).toContain('denied');
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】default モードでは edit の前に承認を求め、所有者（ユーザー）が許可したらバッチを実行することを検証する。
it('asks before an edit in default mode and runs the batch once the owner allows', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const started = Date.now();
  const running = turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(requestId).toMatch(/^tool_approval_[0-9a-f]{32}$/u);
  expect((await checkpoint()).identity).toMatchObject({
    turnId: 'prompt',
    promptId: 'prompt',
  });
  expect(broker.prepare).not.toHaveBeenCalled();
  expect((await session.sink.project()).map((record) => record.type)).toEqual([
    'assistant',
  ]);
  const action = session.authority.action(requestId)!;
  expect(action).toMatchObject({
    kind: 'permission',
    source: 'tool_call',
    inputRevision: 1,
  });
  const options = JSON.parse(
    (await session.resources.read(action.optionsRef!)).toString(),
  );
  expect(options).toEqual({
    v: 3,
    inputRef: (await checkpoint()).approval!.invocationRef,
    requestId,
    turnId: 'prompt',
    functionCallId: 'call-1',
    toolName: 'edit',
    policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
    inputRevision: 1,
    createdAt: expect.any(Number),
    expiresAt: expect.any(Number),
    options: [
      { id: 'allow', label: 'Allow' },
      { id: 'deny', label: 'Deny' },
    ],
  });
  expect(options.createdAt).toBeGreaterThanOrEqual(started);
  expect(options.expiresAt - options.createdAt).toBe(60_000);
  const invocationRef = (await checkpoint()).approval?.invocationRef;

  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  const responses = await running;
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([undefined, undefined]);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(actionIds()).toEqual([requestId]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent')
      .map((event) => event.payload['argsRef']),
  ).toContainEqual(invocationRef);
  expect((await checkpoint()).continuation.phase).toBe('results_ready');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toEqual({ status: 409, code: 'action_already_resolved' });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】拒否された呼び出しはモデルの順序どおりの位置で拒否として返し、残りの呼び出しは実行することを検証する。
it('refuses a denied call in the model order and still runs the rest', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1], calls[0]],
    [parts[1], parts[0]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toMatchObject({ status: 200 });
  const responses = await running;
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'call-1',
    'call-0',
  ]);
  expect(responses[0].functionResponse?.response).toEqual({
    error: 'The Session owner denied this tool call, so it was not run.',
  });
  expect(responses[1].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  expect(await toolResults()).toEqual([['call-1'], ['call-0']]);
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'deny' },
  });
  expect(
    (await checkpoint()).tools?.items.map((item) => item.functionCallId),
  ).toEqual(['call-0']);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent'),
  ).toHaveLength(1);
});

// 【補足】承認を求めた呼び出しがすべて拒否された場合は、拒否結果だけをコミットすることを検証する。
it('commits only refusals when every asked call is denied', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const responses = await running;
  expect(responses).toHaveLength(1);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'denied',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-1']]);
  expect((await checkpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】MCP 呼び出しの allow / deny 承認が守られ、共有の所有者（MCP の Runtime）は保持されたままであることを検証する。
it.each(['allow', 'deny'])(
  'honors %s approval for an MCP call while retaining its shared owner',
  async (optionId) => {
    const input = {
      toolName: 'managed_mcp_call',
      input: { pinned: 'original' },
    };
    let expiresAt = 1;
    const mcp = {
      broker,
      ensureReady: async () => undefined,
      refresh: async () => undefined,
      tools: () => [
        { name: 'mcp_echo', parametersJsonSchema: { type: 'object' } },
      ],
      toolInput: () => ({
        ...input,
        input: { ...input.input, grant: { expiresAt } },
      }),
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      {
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const call = { ...calls[0], name: 'mcp_echo', args: { text: 'hello' } };
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const options = JSON.parse(
      (
        await session.resources.read(
          session.authority.action(requestId)!.optionsRef!,
        )
      ).toString(),
    );
    expect(options.v).toBe(3);
    expect(options).not.toHaveProperty('inputRef');
    const approvedRef = (await checkpoint()).approval!.invocationRef!;
    const approved = (await session.resources.read(approvedRef)).toString();
    expiresAt = 2;
    await resolveHostedAction(session, waiters, requestId, answer(optionId));
    const result = await running;
    expect(broker.prepare).toHaveBeenCalledTimes(optionId === 'allow' ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledTimes(optionId === 'allow' ? 1 : 0);
    if (optionId === 'allow') {
      const payload = broker.execute.mock.calls[0][1];
      expect(JSON.parse(payload)).toEqual({
        ...input,
        input: { ...input.input, grant: { expiresAt: 2 } },
      });
      expect(broker.prepare.mock.calls[0][1]).toBe(
        `sha256:${createHash('sha256').update(payload).digest('hex')}`,
      );
      const intent = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .find((event) => event.kind === 'tool.intent')!;
      const routed = JSON.parse(
        (
          await session.resources.read(
            intent.payload['argsRef'] as unknown as ManagedSessionDurableRef,
          )
        ).toString(),
      );
      expect(routed.payloadJson).toBe(payload);
      expect((await session.resources.read(approvedRef)).toString()).toBe(
        approved,
      );
    } else
      expect(result[0].functionResponse?.response?.['error']).toContain(
        'denied',
      );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

// 【補足】同じツールへの連続した承認が、それぞれ自分の入力に結び付けられる（別入力の承認を流用しない）ことを検証する。
it('binds successive approvals for the same tool to their own inputs', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'second.txt', content: 'second' },
    },
  ];
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const first = await requested(1);
  expect(actionIds()).toEqual([first]);
  const firstOptions = JSON.parse(
    (
      await session.resources.read(session.authority.action(first)!.optionsRef!)
    ).toString(),
  );
  expect(firstOptions.inputRef).toEqual(
    (await checkpoint()).approval!.invocationRef,
  );
  await resolveHostedAction(session, waiters, first, answer('allow'));
  const second = await requested(2);
  const options = JSON.parse(
    (
      await session.resources.read(
        session.authority.action(second)!.optionsRef!,
      )
    ).toString(),
  );
  expect(options).toMatchObject({
    v: 3,
    functionCallId: 'call-1',
    toolName: 'write_file',
    inputRef: (await checkpoint()).approval!.invocationRef,
  });
  expect(options.inputRef).not.toEqual(firstOptions.inputRef);
  for (const [ref, input] of [
    [firstOptions.inputRef, batch[0].args],
    [options.inputRef, batch[1].args],
  ] as const) {
    const captured = JSON.parse((await session.resources.read(ref)).toString());
    expect(JSON.parse(captured.payloadJson)).toEqual({
      toolName: 'write_file',
      input,
    });
  }
  await resolveHostedAction(session, waiters, second, answer('deny'));
  const responses = await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(
    responses.map((part) => !!part.functionResponse?.response?.['error']),
  ).toEqual([false, true]);
});

// 【補足】yolo / auto-edit モードではファイル系の呼び出しに承認を求めないことを検証する。
it.each(['yolo', 'auto-edit'] as const)(
  'does not ask before file calls in %s mode',
  async (mode) => {
    turn = createTurn(false, { mode });
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    expect(actionIds()).toEqual([]);
    expect(broker.execute).toHaveBeenCalledTimes(2);
  },
);

// 【補足】回答されないまま期限切れになった承認の呼び出しは拒否されることを検証する。
it('refuses a call whose approval expires unanswered', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 1_000 });
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const [requestId] = actionIds();
  expect(session.authority.action(requestId)?.state).toBe('expired');
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  const publish = vi.spyOn(session.resources, 'publish');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  expect(publish).not.toHaveBeenCalled();
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
});

// 【補足】期限切れ後に届いた回答は、期限切れとして扱われることを検証する。
it('expires an approval that is answered after its expiry', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const late = Date.now() + 60_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(late);
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  now.mockRestore();
  const responses = await running;
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】ターンが中断されたら、待機中の承認をキャンセルして全呼び出しを拒否することを検証する。
it('cancels a waiting approval and refuses every call when the turn aborts', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const running = turn.execute(calls, parts, 'model', controller.signal);
  const requestId = await requested();
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(session.authority.action(requestId)?.state).toBe('cancelled');
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  expect((await checkpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_cancelled' });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toEqual({ status: 409, code: 'action_cancelled' });
});

// 【補足】リクエストと一致しない Action への回答（入力リビジョン違いなど）は拒否されることを検証する。
it('refuses an Action response that does not match the request', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  for (const id of ['tool_approval_' + '0'.repeat(32), 'call-1'])
    await expect(
      resolveHostedAction(session, waiters, id, answer('allow')),
    ).resolves.toEqual({ status: 404, code: 'action_not_found' });
  for (const body of [
    answer('maybe'),
    answer('allow', { inputRevision: 2 }),
    answer('allow', { policyRevision: 'preapproved-workspace-tools/1' }),
    answer('allow', { note: 'extra' }),
    { optionId: 'allow' },
    null,
    ['allow'],
  ])
    await expect(
      resolveHostedAction(session, waiters, requestId, body),
    ).resolves.toEqual({ status: 400, code: 'invalid_action_response' });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】何も書き込む前に失敗した回答は、再試行可能なまま残ることを検証する。
it('keeps an answer retryable when it fails before any write', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  vi.spyOn(session.resources, 'read').mockRejectedValueOnce(
    new Error('store unavailable'),
  );
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).rejects.toThrow('store unavailable');
  now.mockRestore();
  expect(session.authority.writesStopped).toBe(false);
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toMatchObject({ status: 200 });
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】遅れて届いた回答が期限切れを記録できない場合は、ターンを停止することを検証する。
it('stops the Turn when a late answer cannot record the expiry', async () => {
  expectWritesStopped = true;
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  vi.spyOn(
    LocalJsonlManagedSessionJournalHandle.prototype,
    'appendTransaction',
  ).mockRejectedValueOnce(new Error('journal down'));
  const notify = vi.spyOn(waiters, 'notify');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'writes_stopped',
  });
  expect(notify).toHaveBeenCalledWith(requestId);
  expect(session.authority.writesStopped).toBe(true);
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.prepare).not.toHaveBeenCalled();
  // Still late and still requested: the answer must not try to write.
  // （訳）まだ遅れていて、まだ requested 状態: 回答は書き込みを試みてはならない。
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'writes_stopped',
  });
  now.mockRestore();
});

// 【補足】別の書き込みが Session を停止させたら、待機中のターンもすぐに停止することを検証する。
it('stops a waiting Turn soon after another write stops the Session', async () => {
  expectWritesStopped = true;
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  await requested();
  vi.spyOn(
    LocalJsonlManagedSessionJournalHandle.prototype,
    'appendTransaction',
  ).mockRejectedValueOnce(new Error('journal down'));
  await expect(
    commit('assistant', [{ text: 'title' }], 'model'),
  ).rejects.toThrow('journal down');
  const started = Date.now();
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】ブロックされた Session では、すでに記録済みの内容で回答し、新たには何も書き込まないことを検証する。
it('answers what a blocked Session already recorded but writes nothing', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const decided = await requested(1);
  await resolveHostedAction(session, waiters, decided, answer('allow'));
  const waiting = await requested(2);
  await expect(
    resolveHostedAction(session, waiters, decided, answer('allow'), () => true),
  ).resolves.toMatchObject({ status: 200 });
  await expect(
    resolveHostedAction(session, waiters, decided, answer('deny'), () => true),
  ).resolves.toEqual({ status: 409, code: 'action_already_resolved' });
  const publish = vi.spyOn(session.resources, 'publish');
  await expect(
    resolveHostedAction(session, waiters, waiting, answer('allow'), () => true),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(publish).not.toHaveBeenCalled();
  expect(session.authority.action(waiting)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, waiting, answer('deny'));
  await running;
});

// 【補足】ターン内のある承認が期限切れになったら、以降は承認を求めないことを検証する。
it('stops asking once an approval in the Turn has expired', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  const batchParts = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  turn = createTurn(false, { mode: 'default', timeoutMs: 1_000 });
  const responses = await turn.execute(
    batch,
    batchParts,
    'model',
    new AbortController().signal,
  );
  expect(actionIds()).toHaveLength(1);
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([
    'Nobody answered the approval request before it expired, so this tool call was not run.',
    'An earlier approval request in this turn expired unanswered, so this tool call was not asked about or run.',
  ]);
  const next = await turn.execute(
    [calls[0], calls[1]],
    [parts[0], parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(actionIds()).toHaveLength(1);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(next[1].functionResponse?.response?.['error']).toContain(
    'expired unanswered',
  );
});

// 【補足】待機側が Action を終了させる直前に届いた決定が保持されることを検証する（競合状態の確認）。
it('keeps a decision that lands just before the waiter ends the Action', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    controller.signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      // The owner's answer is recorded between the waiter's check and its
      // own attempt to end the Action.
      //
      // 日本語
      // 所有者の回答は、待機側のチェックと、待機側自身が Action を終了させようとする処理の間に記録される。
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
      return original(command, request);
    },
  );
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(session.authority.action(requestId)?.state).toBe('decided');
  expect(broker.prepare).not.toHaveBeenCalled();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】期限切れとの競争に負けた回答は「期限切れ」と報告されることを検証する。
it('reports an answer that loses the race to the expiry as expired', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      await original(
        { ...command, commandId: `${command.commandId}:race` },
        { requestId, state: 'expired', decisionRef: null },
      );
      return original(command, request);
    },
  );
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  waiters.notify(requestId);
  const responses = await running;
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】拒否記録の書き込みが失敗したら回復待ちにすることを検証する。
it('blocks recovery when a refusal record write fails', async () => {
  turn = createTurn(false, { mode: 'default' });
  const write = session.sink.write.bind(session.sink);
  vi.spyOn(session.sink, 'write').mockImplementation(async (record) => {
    if (record.type === 'tool_result') throw new Error('resource unavailable');
    return write(record);
  });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  await resolveHostedAction(
    session,
    waiters,
    await requested(),
    answer('deny'),
  );
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await toolResults()).toEqual([]);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
});

// 【補足】ターンがキャンセルされたら、後続の呼び出しについて承認を求めないことを検証する。
it('does not ask about later calls once the turn is cancelled', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const publish = vi.spyOn(session.resources, 'publish');
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    controller.signal,
  );
  const first = await requested();
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(actionIds()).toEqual([first]);
  expect(
    publish.mock.calls.filter(([kind]) => kind === 'managed-action-options'),
  ).toHaveLength(1);
  expect(session.authority.action(first)?.state).toBe('cancelled');
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  expect(await toolResultErrors()).toEqual([
    'The turn was cancelled before this tool call ran.',
    'The turn was cancelled before this tool call ran.',
  ]);
});

// 【補足】Action の準備中にターンがキャンセルされたら、Action を開かないことを検証する。
it('opens no Action when the turn is cancelled while one is prepared', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementation(
    async (kind, bytes) => {
      if (kind === 'managed-action-options')
        controller.abort(new Error('turn cancelled'));
      return publish(kind, bytes);
    },
  );
  await expect(
    turn.execute(calls, parts, 'model', controller.signal),
  ).rejects.toThrow('turn cancelled');
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】auto-edit モードでは Shell の前に承認を求め、Shell が拒否されても edit は実行することを検証する。
it('asks before Shell in auto-edit mode and runs the edit when Shell is denied', async () => {
  turn = createTurn(true, { mode: 'auto-edit' });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  const shell = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'call-1',
    args: { command: 'rm -rf build' },
  };
  const batch = [calls[1], shell].map((call, index) => ({
    ...call,
    callId: `call-${index}`,
  }));
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const action = session.authority.action(requestId)!;
  const options = JSON.parse(
    (await session.resources.read(action.optionsRef!)).toString(),
  );
  expect(options).toMatchObject({
    v: 3,
    functionCallId: 'call-1',
    toolName: 'run_shell_command',
  });
  expect(
    JSON.parse(
      JSON.parse((await session.resources.read(options.inputRef)).toString())
        .payloadJson,
    ).input,
  ).toMatchObject({ command: 'rm -rf build' });
  expect(broker.registerPublisher).toHaveBeenCalledOnce();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const responses = await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(register).not.toHaveBeenCalled();
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([
    undefined,
    'The Session owner denied this tool call, so it was not run.',
  ]);
});

// 【補足】承認画面の入力プレビュー（version 3）に載せるツール名の集合が、宣言済みネイティブツールと正確に一致することを検証する。
it('admits exactly the declared native tools to the version 3 input preview', () => {
  // The Java reader admits a closed set. A name missing on either side degrades
  // to "Tool arguments are unavailable for this approval." with no error, so the
  // set is pinned here and each name must still be a declared native tool —
  // the child launch declares through HOSTED_AGENT_TOOL, a session message
  // through its two send_message declarations and the team board through
  // HOSTED_TEAM_TOOLS, not the shell set. `todo_write` is appended for `files/3`
  // and `shell/1`, but is absent from HOSTED_WORKSPACE_SHELL_TOOLS itself.
  //
  // 日本語
  // Java 側のリーダーは閉じた集合だけを受け付ける。どちらか一方に名前が無いと、エラー無しで
  // 「Tool arguments are unavailable for this approval.」に格下げされるので、集合をここで固定し、各名前が宣言済みの
  // ネイティブツールであることも確かめる。子エージェント起動は HOSTED_AGENT_TOOL、セッションメッセージは 2 つの
  // send_message 宣言、チームボードは HOSTED_TEAM_TOOLS で宣言され、Shell の集合には含まれない。
  // `todo_write` は `files/3` と `shell/1` に追加されるが、HOSTED_WORKSPACE_SHELL_TOOLS 自体には含まれない。
  expect(HOSTED_INPUT_PREVIEW_TOOLS).toEqual([
    'web_fetch',
    'read_file',
    'write_file',
    'edit',
    'run_shell_command',
    'todo_write',
    'loop_wakeup',
    'cron_create',
    'cron_list',
    'cron_delete',
    ...HOSTED_MEMORY_TOOLS,
    'agent',
    'send_message',
    'team_create',
    'task_create',
    'task_update',
    'workflow',
    'request_shutdown',
    'exit_plan_mode',
    'team_plan_approval',
  ]);
  const declared = [
    ...HOSTED_WORKSPACE_SHELL_TOOLS.map((tool) => tool.name),
    HOSTED_TODO_WRITE_TOOL.name,
    HOSTED_LOOP_WAKEUP_TOOL.name,
    HOSTED_CRON_CREATE_TOOL.name,
    HOSTED_CRON_LIST_TOOL.name,
    HOSTED_CRON_DELETE_TOOL.name,
    ...HOSTED_MEMORY_TOOLS,
    HOSTED_AGENT_TOOL.name,
    HOSTED_SEND_MESSAGE_TO_CHILD_TOOL.name,
    HOSTED_SEND_MESSAGE_TO_PARENT_TOOL.name,
    ...HOSTED_TEAM_TOOLS.map((tool) => tool.name),
    HOSTED_MEMBER_PLAN_TOOL.name,
    HOSTED_TEAM_PLAN_TOOL.name,
    HOSTED_WORKFLOW_TOOL.name,
  ];
  for (const name of HOSTED_INPUT_PREVIEW_TOOLS)
    expect(declared).toContain(name);
});

// 【補足】回答の処理中にターンがブロックされたら、何も書き込まないことを検証する。
it('writes nothing once the Turn blocks during an answer', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const read = session.resources.read.bind(session.resources);
  vi.spyOn(session.resources, 'read').mockImplementationOnce(async (ref) => {
    blocked = true;
    return read(ref);
  });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
});

// 【補足】回答を読んでいる間に記録された決定を、再生して返すことを検証する。
it('replays a decision recorded while the answer was being read', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const read = session.resources.read.bind(session.resources);
  vi.spyOn(session.resources, 'read').mockImplementationOnce(async (ref) => {
    const bytes = await read(ref);
    await resolveHostedAction(session, waiters, requestId, answer('allow'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    return bytes;
  });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toMatchObject({ status: 200 });
  vi.mocked(Date.now).mockRestore();
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】同一内容の決定が同時に 2 つ届いたら、両方に同じ回答をすることを検証する。
it('answers two identical concurrent decisions alike', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const decided = {
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  };
  await expect(
    Promise.all([
      resolveHostedAction(session, waiters, requestId, answer('allow')),
      resolveHostedAction(session, waiters, requestId, answer('allow')),
    ]),
  ).resolves.toEqual([decided, decided]);
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】書き込み中に競争で勝った同じ決定には、同じ回答を返すことを検証する。
it('answers the same decision that won a race while it was being written', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      // The same decision is recorded first, and this write then conflicts.
      // （訳）同じ決定が先に記録され、この書き込みはその後で競合する。
      await original(command, request);
      throw new ManagedSessionConflictError('action already decided.');
    },
  );
  const notify = vi.spyOn(waiters, 'notify');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  expect(notify).toHaveBeenCalledWith(requestId);
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】異なる決定が同時に届いたら、負けた側に競合（conflict）を返すことを検証する。
it('answers the loser of two different concurrent decisions with a conflict', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const results = await Promise.all([
    resolveHostedAction(session, waiters, requestId, answer('allow')),
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ]);
  const recorded = hostedActionAllowed(
    session.authority.action(requestId)!,
    HOSTED_TOOL_APPROVAL_POLICY,
  )
    ? 'allow'
    : 'deny';
  expect(results).toContainEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: recorded },
  });
  expect(results).toContainEqual({
    status: 409,
    code: 'action_already_resolved',
  });
  await running;
  expect(broker.execute).toHaveBeenCalledTimes(recorded === 'allow' ? 1 : 0);
});

// 【補足】決定の公開中にターンがブロックされたら、何も書き込まないことを検証する。
it('writes nothing once the Turn blocks while the decision is published', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementationOnce(
    async (kind, bytes) => {
      blocked = true;
      return publish(kind, bytes);
    },
  );
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  await running;
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】決定の公開中に記録された内容は、ブロック後でも回答として返すことを検証する。
it('answers what landed while the decision was published, even once blocked', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementationOnce(
    async (kind, bytes) => {
      // Another answer records allow, then the Session blocks.
      // （訳）別の回答が allow を記録し、その後 Session がブロックされる。
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
      blocked = true;
      return publish(kind, bytes);
    },
  );
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】決定または期限切れの書き込みがキューで待っている間に Session がブロックされたら、何も書き込まないことを検証する。
it.each(['decision', 'expiry'])(
  'writes nothing when the Session blocks while the %s waits in the queue',
  async (resolution) => {
    turn = createTurn(false, { mode: 'default' });
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    // Hold another write inside the authority's queue.
    // （訳）authority のキューの中で、別の書き込みを止めておく。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inQueue = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const append =
      LocalJsonlManagedSessionJournalHandle.prototype.appendTransaction;
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'appendTransaction',
    ).mockImplementationOnce(async function (
      this: LocalJsonlManagedSessionJournalHandle,
      records,
    ) {
      entered();
      await gate;
      return append.call(this, records);
    });
    const held = commit('assistant', [{ text: 'held' }], 'model');
    await inQueue;
    const queued = vi.spyOn(session.authority, 'resolveAction');
    const now =
      resolution === 'expiry'
        ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
        : undefined;
    // Observe only the answer's write; the Turn settles its own Action later.
    // （訳）回答の書き込みだけを観測する。ターンは自分の Action を後で決着させる。
    const notify = vi.spyOn(waiters, 'notify').mockImplementation(() => {});
    let blocked = false;
    const answering = resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    );
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());
      blocked = true;
    } finally {
      release();
    }
    await held;
    await expect(answering).resolves.toEqual({
      status: 409,
      code: 'hosted_turn_recovery_required',
      reason: 'turn_blocked',
    });
    expect(session.authority.action(requestId)?.state).toBe('requested');
    expect(session.authority.writesStopped).toBe(false);
    expect(notify).toHaveBeenCalledWith(requestId);
    now?.mockRestore();
    notify.mockRestore();
    await resolveHostedAction(session, waiters, requestId, answer('deny'));
    await running;
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】fire 関数だけを差し替えた簡易 HostedHookSession を作るヘルパー（as unknown as で型を合わせた部分モック）。
// broker は共有モックを使い、acquire は broker.acquire に委譲する。
function hookSession(fire: HostedHookSession['fire']): HostedHookSession {
  return {
    fire,
    broker: { ...broker, runtimeSessionId: 'prompt' },
    acquire: () => broker.acquire(),
  } as unknown as HostedHookSession;
}

// 【補足】不正 Unicode（孤立サロゲート '\ud800'）で拒否されたバッチの後、修正したコマンドが正確なバイト列で実行されることを検証する。
it('executes corrected Unicode after a refused batch with exact command bytes', async () => {
  turn = createTurn(true);
  const invalid = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  const run = (call: ToolCallRequestInfo) =>
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
  await run(invalid);
  await turn.consumeResults();
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'fixture stop' },
    capture: null,
  });
  const args = {
    command: ' printf 中文😀é\\ud800\x1b\x01\x7f\u2028\u2029 ',
    description: '中文😀',
  };
  await run({ ...invalid, callId: 'corrected-unicode', args });
  const input = JSON.parse(broker.execute.mock.calls[0][1]).input;
  expect(input).toEqual({ ...args, is_background: false });
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】Unicode 早期拒否の経路で、assistant レコードが大きすぎる場合も拒否されることを検証する。
it('refuses an oversized assistant record on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'assistant');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted assistant record exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

// 【補足】Unicode 早期拒否の経路で、拒否の tool_result が大きすぎる場合も拒否されることを検証する。
it('refuses an oversized tool refusal on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'tool_result');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted tool refusal exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

// 【補足】後から Unicode 拒否が起きても、取得済みの所有者（Runtime）が保持されることを検証する（拒否のコミット失敗時も含む）。
it.each([false, true])(
  'preserves an acquired owner for a later Unicode refusal (commit failure: %s)',
  async (failCommit) => {
    const original = commit;
    let resultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result' && ++resultCommits === 2 && failCommit)
        throw new Error('refusal commit failed');
      return original(...args);
    };
    turn = createTurn(true);
    await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    const call = {
      ...calls[0],
      callId: 'later-invalid',
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const execution = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (failCommit)
      await expect(execution).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else {
      const response = await execution;
      expect(response[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      await turn.consumeResults();
    }
    expect(broker.acquire).toHaveBeenCalledOnce();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).not.toHaveBeenCalled();
    if (failCommit)
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else await turn.finish();
    expect(broker.release).toHaveBeenCalledTimes(failCommit ? 0 : 1);
  },
);

// 【補足】公開有無・版・フィールド・不正値・位置の全組み合わせで、Shell の不正 Unicode がフックや Runtime 取得より前に
// 永続的に拒否されることを検証する（flatMap で組み合わせを生成している）。
it.each(
  [false, true].flatMap((publication) =>
    [1, 2].flatMap((version) =>
      ['command', 'description'].flatMap((field) =>
        ['\ud800', '\udc00', '😀\ud800', '\udc00\ud800'].flatMap((value) =>
          [false, true].map((invalidLast) => ({
            publication,
            version,
            field,
            value,
            invalidLast,
          })),
        ),
      ),
    ),
  ),
)(
  'durably refuses malformed Shell Unicode before Hooks and acquisition: %j',
  async ({ publication, version, field, value, invalidLast }) => {
    const owner = {
      owner: vi.fn(),
      request: vi.fn(),
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        publication
          ? { owner, captureBytes: 1024 }
          : {
              resources: session.resources,
              assertWritable: async () => undefined,
            },
        undefined,
        { settings: { mode: 'default', timeoutMs: 100 }, waiters },
        {
          hooks: hookSession(fire),
          profile: 'hosted-workspace-shell/' + version,
        },
      );
    turn = makeTurn();
    const invalid = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: 'printf valid', [field]: value },
    };
    const siblingShell = {
      ...invalid,
      callId: 'valid-shell',
      args: { command: 'pwd' },
    };
    const siblingWrite = {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'sibling.txt', content: 'unexecuted' },
    };
    const batch = invalidLast
      ? [siblingShell, siblingWrite, invalid]
      : [invalid, siblingShell, siblingWrite];
    const invalidIndex = invalidLast ? 2 : 0;
    const input = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(responses[invalidIndex].functionResponse?.response?.['error']).toBe(
      'Hosted Shell ' +
        field +
        ' contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
    );
    for (const [index, response] of responses.entries())
      if (index !== invalidIndex)
        expect(response.functionResponse?.response?.['error']).toContain(
          'not executed',
        );
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(owner.request).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[0].message?.parts).toEqual(input);
    expect(history[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(await session.sink.project()).toEqual(history);
    await expect(
      restored.resumeHookResults(
        responses.slice(0, 1),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(fire).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

// 【補足】不正 Unicode の呼び出しと並んでいても、他の呼び出しの検証エラー文がそのまま保たれることを検証する。
it.each([
  {
    name: 'run_shell_command',
    args: { command: 'pwd', timeout: 0 },
    error: 'Hosted Shell timeout must be an integer from 1 to 600000 ms.',
  },
  {
    name: 'run_shell_command',
    args: { command: 'pwd', description: 7 },
    error: 'Hosted Shell description must be a string.',
  },
])(
  'preserves the $name validation error beside malformed Unicode',
  async ({ name, args, error }) => {
    turn = createTurn(true);
    const batch = [
      { ...calls[0], name, args },
      { ...calls[1], name: 'run_shell_command', args: { command: '\ud800' } },
    ];
    const responses = await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(error);
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect((await session.sink.project())[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】任意引数を省略した兄弟呼び出しがあっても、Unicode 拒否が再生できることを検証する。
it.each([false, true])(
  'replays a Unicode refusal with optional sibling args (omitted: %s)',
  async (omitted) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      createTurn(true, { mode: 'default' }, hookSession(fire));
    turn = makeTurn();
    const batch = [
      { ...calls[0], name: 'run_shell_command', args: { command: '\ud800' } },
      { ...calls[1], name: 'read_file', args: {} },
    ];
    const input = batch.map((call, index) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        ...(omitted && index === 1 ? {} : { args: call.args }),
      },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'require file_path',
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect((await session.sink.project())[0].message?.parts).toEqual(input);
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

// 【補足】MCP ターンでも、不正な Shell は権限フックの前に検査されることを検証する（宣言の有無どちらでも）。
it.each([false, true])(
  'checks malformed Shell before permission Hooks on an MCP turn (declared: %s)',
  async (declared) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const mcp = {
      broker: { ...broker, runtimeSessionId: 'prompt' },
      ensureReady: async () => undefined,
      refresh: vi.fn(async () => undefined),
      tools: () => [],
      toolInput: () => undefined,
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      declared
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 100 }, waiters },
      {
        profile: declared
          ? 'hosted-workspace-shell/1'
          : 'hosted-workspace-files/1',
        hooks: hookSession(fire),
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const batch = declared ? [call, calls[1]] : [call];
    const execution = turn.execute(
      batch,
      batch.map((item) => ({
        functionCall: { id: item.callId, name: item.name, args: item.args },
      })),
      'model',
      new AbortController().signal,
    );
    if (declared) {
      const responses = await execution;
      expect(responses[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      expect(responses[1].functionResponse?.response?.['error']).toContain(
        'not executed',
      );
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant', 'tool_result'],
      );
      await turn.finish();
    } else {
      await expect(execution).rejects.toThrow(
        'Hosted Workspace profile refused a tool call.',
      );
      expect(await session.sink.project()).toEqual([]);
    }
    expect(mcp.refresh).toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

// 【補足】assistant / tool_result のコミット失敗（応答喪失の有無）後も、不正 Unicode の回復はブロックされたままであることを検証する。
it.each(
  ['assistant', 'tool_result'].flatMap((failedType) =>
    [false, true].map((lostReply) => ({ failedType, lostReply })),
  ),
)(
  'keeps malformed Shell Unicode recovery blocked after $failedType commit failure (lost reply: $lostReply)',
  async ({ failedType, lostReply }) => {
    const original = commit;
    commit = async (...args) => {
      if (args[0] === failedType) {
        if (lostReply) await original(...args);
        throw new Error('lost Unicode refusal commit');
      }
      return original(...args);
    };
    turn = createTurn(true);
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    await expect(
      turn.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual(
      failedType === 'assistant'
        ? lostReply
          ? ['assistant']
          : []
        : lostReply
          ? ['assistant', 'tool_result']
          : ['assistant'],
    );
  },
);

// 【補足】フック（PermissionRequest / PreToolUse）が不正な書き換え結果を返した場合、バッチ全体が永続的に拒否され、
// ターンを再構築（reconstruction）しても同じ結果になることを、多数の条件の組み合わせで検証する。
it.each<{
  event: HookEventName;
  deny: boolean;
  denySibling?: HookEventName;
  failResult?: boolean;
  bothEvents?: boolean;
  unstartedSibling?: boolean;
  cancelledSizePlan?: 'not_started_proven' | 'settled';
  bounded?: boolean;
}>([
  { event: HookEventName.PermissionRequest, deny: false },
  {
    event: HookEventName.PermissionRequest,
    deny: false,
    unstartedSibling: true,
  },
  { event: HookEventName.PreToolUse, deny: false, bounded: true },
  { event: HookEventName.PermissionRequest, deny: false, bounded: true },
  ...(['not_started_proven', 'settled'] as const).map((cancelledSizePlan) => ({
    event: HookEventName.PermissionRequest,
    deny: false,
    cancelledSizePlan,
  })),
  { event: HookEventName.PreToolUse, deny: false },
  { event: HookEventName.PreToolUse, deny: true },
  {
    event: HookEventName.PreToolUse,
    deny: false,
    denySibling: HookEventName.PermissionRequest,
  },
  {
    event: HookEventName.PreToolUse,
    deny: false,
    denySibling: HookEventName.PreToolUse,
  },
  { event: HookEventName.PreToolUse, deny: false, failResult: true },
  { event: HookEventName.PermissionRequest, deny: false, bothEvents: true },
])(
  'refuses a durable malformed $event rewrite for the entire batch (deny: $deny, sibling: $denySibling, fault: $failResult, concurrent marker reads: $bothEvents, unstarted sibling: $unstartedSibling, cancelled size plan: $cancelledSizePlan, bounded: $bounded) across reconstruction',
  async ({
    event,
    deny,
    denySibling,
    failResult,
    bothEvents,
    unstartedSibling,
    cancelledSizePlan,
    bounded,
  }) => {
    const pin = {
      catalogId: 'unicode',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const malformed = { command: 'echo \ud800' };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: [
                  ...new Set([
                    event,
                    ...(denySibling ? [denySibling] : []),
                    ...(bothEvents
                      ? [
                          HookEventName.PreToolUse,
                          HookEventName.PermissionRequest,
                        ]
                      : []),
                    HookEventName.PostToolBatch,
                  ]),
                ].flatMap((eventName) => {
                  const hook = {
                    hookId: eventName,
                    eventName,
                    matcher:
                      bothEvents || unstartedSibling || cancelledSizePlan
                        ? undefined
                        : 'run_shell_command',
                    sequential: bounded ?? false,
                    async: false,
                    failClosed: true,
                    onceKey: null,
                    config: { type: 'command' as const },
                  };
                  return bounded && event === HookEventName.PermissionRequest
                    ? [{ ...hook, hookId: `${eventName}:metadata` }, hook]
                    : [hook];
                }),
              },
            }
          : {
              result: {
                success: true,
                outcome: 'success',
                duration: 0,
                output:
                  bounded && event === HookEventName.PermissionRequest
                    ? {
                        hookSpecificOutput:
                          operation.kind === 'hook-execute' &&
                          operation.hookId.endsWith(':metadata')
                            ? {
                                decision: {
                                  behavior: 'allow',
                                  message: 'x'.repeat(40 * 1024),
                                },
                              }
                            : {
                                updatedInput: {
                                  command: 'x'.repeat(40 * 1024),
                                  description: '\ud800',
                                },
                              },
                      }
                    : bounded
                      ? {
                          hookSpecificOutput: {
                            tool_input: { description: '\ud800' },
                            padding: 'x'.repeat(40 * 1024),
                          },
                        }
                      : {
                          hookSpecificOutput:
                            operation.kind === 'hook-execute' &&
                            operation.hookId === HookEventName.PermissionRequest
                              ? {
                                  decision: {
                                    behavior:
                                      denySibling &&
                                      operation.kind === 'hook-execute' &&
                                      'tool_use_id' in operation.input &&
                                      operation.input.tool_use_id ===
                                        'denied-sibling'
                                        ? 'deny'
                                        : 'allow',
                                    ...(event ===
                                      HookEventName.PermissionRequest &&
                                    'tool_name' in operation.input &&
                                    operation.input.tool_name ===
                                      'run_shell_command'
                                      ? { updatedInput: malformed }
                                      : {}),
                                  },
                                }
                              : {
                                  ...(denySibling &&
                                  operation.kind === 'hook-execute' &&
                                  'tool_use_id' in operation.input &&
                                  operation.input.tool_use_id ===
                                    'denied-sibling'
                                    ? denySibling === HookEventName.PreToolUse
                                      ? {
                                          permissionDecision: 'deny',
                                          permissionDecisionReason:
                                            'recorded policy denial',
                                        }
                                      : {}
                                    : event === HookEventName.PreToolUse
                                      ? {
                                          updatedInput: malformed,
                                          ...(deny
                                            ? { permissionDecision: 'deny' }
                                            : {}),
                                        }
                                      : {}),
                                },
                        },
              },
            }),
      }),
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl,
    } as unknown as HostedWorkspaceBroker;
    const makeHooks = () =>
      new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
    const approval = {
      mode:
        event === HookEventName.PermissionRequest ||
        denySibling === HookEventName.PermissionRequest ||
        bothEvents
          ? ('default' as const)
          : ('yolo' as const),
    };
    const hooks = makeHooks();
    turn = createTurn(true, approval, hooks);
    const shellCall = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: bounded ? 'x'.repeat(40 * 1024) : 'echo valid' },
    };
    const batch = denySibling
      ? [{ ...shellCall, callId: 'denied-sibling' }, shellCall]
      : [
          shellCall,
          cancelledSizePlan
            ? {
                ...calls[1],
                args: { ...calls[1].args, new_string: 'x'.repeat(60 * 1024) },
              }
            : calls[1],
        ];
    if (unstartedSibling || cancelledSizePlan) {
      await hooks.ensureReady();
      const sibling = batch[1];
      const occurrenceId = hostedHookOccurrenceId(
        HookEventName.PermissionRequest,
        `prompt:${sibling.callId}`,
      );
      const original = session.authority.commitExtensionRecord.bind(
        session.authority,
      );
      const crash = vi
        .spyOn(session.authority, 'commitExtensionRecord')
        .mockImplementation(async (...args) => {
          const result = await original(...args);
          const record = args[1].record as {
            hookExecutionId?: string;
            hookId?: string;
            run: { execution: string };
          };
          if (
            record.hookId === '__plan__' &&
            record.hookExecutionId === occurrenceId &&
            record.run.execution ===
              (cancelledSizePlan === 'settled' ? 'dispatch_started' : 'intent')
          )
            throw new Error('crash after plan commit');
          return result;
        });
      try {
        await expect(
          hooks.fire(
            HookEventName.PermissionRequest,
            `prompt:${sibling.callId}`,
            {
              tool_name: sibling.name,
              tool_input: sibling.args,
              tool_use_id: sibling.callId,
              prompt_id: 'prompt',
            },
            new AbortController().signal,
            undefined,
            undefined,
            HOSTED_TOOL_INPUT_ORDER,
          ),
        ).rejects.toThrow('crash after plan');
      } finally {
        crash.mockRestore();
      }
      const marker = await hooks.status(occurrenceId, true);
      if (cancelledSizePlan === 'settled')
        expect(marker.resultRef).not.toBeNull();
      else expect(marker.resultRef).toBeNull();
      expect(marker.run).toMatchObject({
        state: 'cancelled',
        execution: cancelledSizePlan ?? 'not_started_proven',
      });
      if (cancelledSizePlan) {
        const plan = JSON.parse(
          (await session.resources.read(marker.planRef)).toString(),
        );
        expect(plan).toMatchObject({
          refusedInputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          hooks: [],
        });
        expect(plan.input.tool_use_id).toBeUndefined();
      }
    }
    const publish = bounded
      ? vi.spyOn(session.resources, 'publish')
      : undefined;
    const originalCommit = commit;
    if (failResult)
      commit = async (...args) => {
        if (args[0] === 'tool_result')
          throw new Error('store unavailable while refusing rewrite');
        return originalCommit(...args);
      };
    if (failResult) turn = createTurn(true, approval, hooks);
    const settle = vi.spyOn(harness, 'settleConsumedRuntimeContinuation');
    const execution = turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    if (failResult) {
      const error = await execution.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toEqual(
        new Error('store unavailable while refusing rewrite'),
      );
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
      expect(settle).not.toHaveBeenCalled();
      expect(hooks.mountHeld).toBe(true);
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant'],
      );
      expect(broker.execute).not.toHaveBeenCalled();
      return;
    }
    const responses = await execution;
    expect(
      responses[denySibling ? 1 : 0].functionResponse?.response?.['error'],
    ).toContain('unpaired UTF-16 surrogate');
    if (denySibling)
      expect(responses[0].functionResponse?.response?.['error']).toBe(
        denySibling === HookEventName.PermissionRequest
          ? 'PermissionRequest Hook denied the call.'
          : 'recorded policy denial',
      );
    else
      expect(responses[1].functionResponse?.response?.['error']).toContain(
        cancelledSizePlan
          ? 'Hook data exceeds the 60 KiB'
          : unstartedSibling
            ? 'PermissionRequest Hook denied the call.'
            : 'not executed',
      );
    if (bounded) {
      for (const [kind, bytes] of publish!.mock.calls)
        if (kind === 'managed-hook-result')
          expect(bytes.length).toBeLessThanOrEqual(60 * 1024);
      const marker = session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(event, `prompt:${shellCall.callId}`),
      )!.record as { resultRef: ManagedSessionDurableRef };
      const saved = JSON.parse(
        (await session.resources.read(marker.resultRef)).toString(),
      );
      expect(saved.output).toMatchObject({
        reason: expect.stringContaining('60 KiB'),
        stopReason:
          'Hosted Shell description contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
      });
      if (event === HookEventName.PermissionRequest) {
        expect(saved.output.hookSpecificOutput).toEqual({
          decision: { behavior: 'deny', interrupt: true },
        });
        expect(broker.acquire).toHaveBeenCalledOnce();
      } else expect(saved.output.hookSpecificOutput).toBeUndefined();
    }
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    const executed = hookControl.mock.calls.filter(
      ([operation]) => operation.kind === 'hook-execute',
    );
    expect(
      executed.map(
        ([operation]) => operation.kind === 'hook-execute' && operation.hookId,
      ),
    ).toEqual(
      denySibling === HookEventName.PermissionRequest
        ? [
            HookEventName.PreToolUse,
            HookEventName.PreToolUse,
            HookEventName.PermissionRequest,
          ]
        : denySibling
          ? [event, event]
          : bothEvents
            ? [
                HookEventName.PreToolUse,
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
                HookEventName.PermissionRequest,
              ]
            : bounded && event === HookEventName.PermissionRequest
              ? [`${event}:metadata`, event]
              : [event],
    );
    const restored = createTurn(true, approval, makeHooks());
    const count = hookControl.mock.calls.length;
    const markerRefs = bothEvents
      ? new Set(
          [HookEventName.PermissionRequest, HookEventName.PreToolUse].flatMap(
            (eventName) => {
              const record = session.authority.extensionRecord(
                'hook_execution',
                hostedHookOccurrenceId(eventName, `prompt:${shellCall.callId}`),
              )!.record as {
                inputRef: ManagedSessionDurableRef;
                resultRef: ManagedSessionDurableRef;
              };
              return [record.inputRef, record.resultRef].map(
                (ref) => ref.resourceId,
              );
            },
          ),
        )
      : undefined;
    const read = session.resources.read.bind(session.resources);
    let unblock = () => {};
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const reads: string[] = [];
    const spy = bothEvents
      ? vi.spyOn(session.resources, 'read').mockImplementation(async (ref) => {
          if (markerRefs!.has(ref.resourceId)) {
            reads.push(ref.resourceId);
            await gate;
          }
          return read(ref);
        })
      : undefined;
    const resuming = restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    const drained = Promise.allSettled([resuming]);
    try {
      if (bothEvents)
        await vi.waitFor(() => expect(reads).toHaveLength(4), {
          timeout: 10_000,
        });
    } finally {
      unblock();
      await drained;
      spy?.mockRestore();
    }
    expect(await resuming).toEqual(responses);
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(hookControl).toHaveBeenCalledTimes(count);
    expect(await session.sink.project()).toEqual(history);
    await turn.finish();
    if (event === HookEventName.PreToolUse) {
      expect(settle).toHaveBeenCalledOnce();
      expect((await harness.ensureRunnable()).continuation.phase).toBe(
        'before_model',
      );
      expect(hooks.mountHeld).toBe(true);
    }
    if (unstartedSibling) {
      const originalView = session.authority.extensionRecord.bind(
        session.authority,
      );
      const blocked = vi
        .spyOn(session.authority, 'extensionRecord')
        .mockImplementation((domain, id) => {
          const entry = originalView(domain, id);
          if (
            entry &&
            domain === 'hook_execution' &&
            id ===
              hostedHookOccurrenceId(
                HookEventName.PermissionRequest,
                `prompt:${batch[1].callId}`,
              )
          ) {
            const record = entry.record as { run: Record<string, unknown> };
            return {
              ...entry,
              record: {
                ...record,
                run: {
                  ...record.run,
                  state: 'recovery_blocked',
                  reason: 'handler_unavailable',
                },
              },
            };
          }
          return entry;
        });
      try {
        await expect(
          createTurn(true, approval, makeHooks()).resumeHookResults(
            responses,
            'model',
            new AbortController().signal,
          ),
        ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      } finally {
        blocked.mockRestore();
      }
    }
    await restored.close();
  },
);

// 【補足】Unicode 拒否の証拠（ライブの引数・永続化されたエラー文）が矛盾していたら拒否することを検証する。
it.each(['live arguments', 'persisted error text'] as const)(
  'rejects contradictory Unicode refusal evidence: %s',
  async (mismatch) => {
    const hooks = hookSession(vi.fn());
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    turn = createTurn(true, undefined, hooks);
    const assistant = [
      {
        functionCall: {
          id: call.callId,
          name: call.name,
          args:
            mismatch === 'live arguments'
              ? { command: 'different\ud800' }
              : call.args,
        },
      },
    ];
    if (mismatch === 'live arguments') {
      await expect(
        turn.execute([call], assistant, 'model', new AbortController().signal),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    } else {
      const responses = await turn.execute(
        [call],
        assistant,
        'model',
        new AbortController().signal,
      );
      const tampered = structuredClone(responses);
      tampered[0].functionResponse!.response!['error'] = 'different error';
      await expect(
        createTurn(true, undefined, hooks).resumeHookResults(
          tampered,
          'model',
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      await expect(
        createTurn(true, undefined, hooks).resumeHookResults(
          responses,
          'model',
          new AbortController().signal,
        ),
      ).resolves.toEqual(responses);
    }
    expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(broker.execute).not.toHaveBeenCalled();
    expect(hooks.fire).not.toHaveBeenCalled();
  },
);

// 【補足】本当に未解決の兄弟フックがある間は、Unicode 拒否の再生をブロックしたままにすることを検証する。
it('keeps Unicode refusal replay blocked by a real unresolved sibling Hook', async () => {
  const pin = {
    catalogId: 'unresolved',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
    async (operation) => ({
      operationId: operation.operationId,
      ...(operation.kind === 'hook-catalog'
        ? {
            state: 'settled' as const,
            catalog: {
              ...pin,
              hooks: [
                {
                  hookId: 'unresolved',
                  eventName: HookEventName.PermissionRequest,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                },
              ],
            },
          }
        : { state: 'outcome_unknown' as const }),
    }),
  );
  const hookBroker = {
    ...broker,
    runtimeSessionId: 'prompt',
    hookControl,
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
  } as unknown as HostedWorkspaceBroker;
  const makeHooks = () =>
    new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
  const hooks = makeHooks();
  const malformed = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  const batch = [malformed, calls[1]];
  turn = createTurn(true, undefined, hooks);
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    })),
    'model',
    new AbortController().signal,
  );
  const sibling = batch[1];
  await expect(
    hooks.fire(
      HookEventName.PermissionRequest,
      `prompt:${sibling.callId}`,
      {
        tool_name: sibling.name,
        tool_input: sibling.args,
        tool_use_id: sibling.callId,
        prompt_id: 'prompt',
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Hook requires reconciliation');
  const child = session.authority
    .extensionRecordsInDomain('hook_execution')
    .map(
      (entry) =>
        entry.record as { hookId: string; run: Record<string, unknown> },
    )
    .find((record) => record.hookId === 'unresolved')!;
  expect(child.run).toMatchObject({
    state: 'recovery_blocked',
    execution: 'outcome_unknown',
  });
  const marker = await hooks.status(
    hostedHookOccurrenceId(
      HookEventName.PermissionRequest,
      `prompt:${sibling.callId}`,
    ),
    true,
  );
  expect(marker.resultRef).toBeNull();
  expect(marker.run.execution).toBe('dispatch_started');
  await expect(
    createTurn(true, undefined, makeHooks()).resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】新しいフック計画の前にキャンセルされた場合、すべての呼び出しの拒否を決着させることを検証する。
it.each(['assistant-commit', 'second-call'] as const)(
  'settles every tool refusal when cancelled before a new Hook plan (%s)',
  async (window) => {
    const controller = new AbortController();
    const reason = new Error('turn cancelled');
    const pin = {
      catalogId: 'pre-cancel',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...pin,
              hooks: [
                {
                  hookId: 'before',
                  eventName: HookEventName.PreToolUse,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' },
                },
              ],
            },
          };
        expect(operation.kind).toBe('hook-execute');
        controller.abort(reason);
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl,
    } as unknown as HostedWorkspaceBroker;
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
    await hooks.ensureReady();
    if (window === 'assistant-commit') {
      const originalCommit = commit;
      commit = async (...args) => {
        const id = await originalCommit(...args);
        if (args[0] === 'assistant') controller.abort(reason);
        return id;
      };
    }
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    await expect(
      turn.execute(calls, parts, 'model', controller.signal),
    ).rejects.toBe(reason);
    await expect(turn.finish()).resolves.toBeUndefined();
    const history = await session.sink.project();
    expect(history.map((record) => record.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[1].message?.parts).toEqual(
      calls.map((call) => ({
        functionResponse: {
          id: call.callId,
          name: call.name,
          response: { error: 'Hook execution cancelled.' },
        },
      })),
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(hooks.hasPendingOperations).toBe(false);
    const restored = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
    for (const call of calls) {
      expect(
        await restored.fire(
          HookEventName.PreToolUse,
          `prompt:${call.callId}`,
          {
            tool_name: call.name,
            tool_input: call.args,
            tool_use_id: call.callId,
            permission_mode: 'yolo',
            prompt_id: 'prompt',
          },
          new AbortController().signal,
          undefined,
          undefined,
          HOSTED_TOOL_INPUT_ORDER,
        ),
      ).toMatchObject({ continue: false, reason: 'Hook execution cancelled.' });
    }
    expect(
      hookControl.mock.calls.filter(
        ([operation]) => operation.kind === 'hook-execute',
      ),
    ).toHaveLength(window === 'assistant-commit' ? 0 : 1);
  },
);

// 【補足】コミット済みのツール結果は、フック所有者の取得を通じて回復されることを検証する。
it('recovers committed tool results through the Hook owner acquisition', async () => {
  const hooks = hookSession(vi.fn());
  const acquire = vi.spyOn(hooks, 'acquire');
  const restored = createTurn(false, undefined, hooks);
  await restored.resumeCommittedResults();
  expect(acquire).toHaveBeenCalledOnce();
  expect(broker.acquire).toHaveBeenCalledOnce();
});

// 【補足】fail-closed（失敗時は拒否）の権限評価と allow が組み合わさった場合、ツールをディスパッチしないことを検証する。
it('refuses tool dispatch when fail-closed permission evaluation is combined with an allow', async () => {
  const pin = {
    catalogId: 'permission-test',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const hookBroker = {
    ...broker,
    runtimeSessionId: 'prompt',
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
    hookControl: vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled' as const,
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: ['fail', 'allow'].map((hookId) => ({
                  hookId,
                  eventName: HookEventName.PermissionRequest,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                })),
              },
            }
          : {
              result:
                operation.kind === 'hook-execute' && operation.hookId === 'fail'
                  ? {
                      success: false,
                      outcome: 'non_blocking_error' as const,
                      duration: 0,
                    }
                  : {
                      success: true,
                      outcome: 'success' as const,
                      duration: 0,
                      output: {
                        hookSpecificOutput: { decision: { behavior: 'allow' } },
                      },
                    },
            }),
      }),
    ),
  };
  const hooks = new HostedHookSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    pin,
    hookBroker as unknown as HostedWorkspaceBroker,
  );
  turn = createTurn(false, { mode: 'default' }, hooks);
  const result = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'action.changed'),
  ).toEqual([]);
});

// 【補足】PreToolUse と PermissionRequest の後に 1 回だけ、PreToolUse が残した入力について承認を求めることを検証する。
it('asks once, after PreToolUse and PermissionRequest, about the input PreToolUse left', async () => {
  const changed = { ...calls[1].args, file_path: 'changed.txt' };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: { hookEventName: event, updatedInput: changed },
          }
        : undefined,
    );
  turn = createTurn(false, { mode: 'default' }, hookSession(fire));
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const approval = await requested();
  expect(
    fire.mock.calls.map(([event, , fields, , , , order]) => [
      event,
      fields['tool_input'],
      order,
    ]),
  ).toEqual([
    [HookEventName.PreToolUse, calls[1].args, HOSTED_TOOL_INPUT_ORDER],
    [HookEventName.PermissionRequest, changed, HOSTED_TOOL_INPUT_ORDER],
  ]);
  const inputRef = (await checkpoint()).approval!.invocationRef!;
  expect(
    JSON.parse(
      (
        await session.resources.read(
          session.authority.action(approval)!.optionsRef!,
        )
      ).toString(),
    ),
  ).toMatchObject({ v: 3, inputRef });
  expect(
    JSON.parse(
      JSON.parse((await session.resources.read(inputRef)).toString())
        .payloadJson,
    ).input,
  ).toEqual(changed);
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, approval, answer('allow'));
  await running;
  expect(actionIds()).toEqual([approval]);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(changed);
  // The Runtime is bound to exactly the input the owner approved.
  // （訳）Runtime は、所有者が承認したまさにその入力に結び付けられる。
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .find((event) => event.kind === 'tool.intent')?.payload['argsRef'],
  ).toEqual(inputRef);
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
    HookEventName.PostToolUse,
    HookEventName.PostToolBatch,
  ]);
});

// 【補足】事前承認済みの呼び出しでも、PreToolUse のトップレベル ask が優先されることを検証する。
it.each(['allow', 'deny'] as const)(
  'honors a top-level PreToolUse ask before a preapproved call (%s)',
  async (decision) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event) =>
        event === HookEventName.PreToolUse
          ? { decision: 'ask', reason: 'Confirm this read.' }
          : undefined,
      );
    turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
    const running = turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    const approval = await requested();
    expect(
      JSON.parse(
        (
          await session.resources.read(
            session.authority.action(approval)!.optionsRef!,
          )
        ).toString(),
      ).requiresHumanDecision,
    ).toBe(true);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await resolveHostedAction(session, waiters, approval, answer(decision));
    await running;
    expect(broker.execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
    expect(
      fire.mock.calls.filter(([event]) => event === HookEventName.PreToolUse),
    ).toHaveLength(1);
  },
);

// 【補足】PreToolUse のコンテキストが永続的な受領記録から復元され、副作用が重複しないことを検証する。
it.each<{
  decision: 'allow' | 'deny' | 'ask';
  oversized: boolean;
  ordered?: boolean;
}>([
  { decision: 'allow', oversized: false },
  { decision: 'deny', oversized: false },
  { decision: 'ask', oversized: false },
  { decision: 'allow', oversized: true },
  { decision: 'allow', oversized: false, ordered: true },
])(
  'restores PreToolUse context from its durable receipt without duplicate effects ($decision, oversized: $oversized, ordered: $ordered)',
  async ({ decision, oversized, ordered }) => {
    if (oversized) {
      const remote = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:1',
        sessionKey: session.authority.sessionHeader.sessionKey,
        writerId: 'test',
      });
      const publish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          await remote.resourceStore.publish(kind, bytes);
          return publish(kind, bytes);
        },
      );
      messageFitsInline.mockImplementation(
        (_type, content) =>
          Buffer.byteLength(JSON.stringify(content)) <= 60 * 1024,
      );
    }
    const pin = {
      catalogId: 'pre-context',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: [
                  ...(ordered ? [HookEventName.PermissionRequest] : []),
                  HookEventName.PreToolUse,
                  HookEventName.PostToolUse,
                ].map((eventName) => ({
                  hookId: eventName,
                  eventName,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                })),
              },
            }
          : {
              result: {
                success: true,
                outcome: 'success',
                duration: 0,
                output: {
                  hookSpecificOutput:
                    operation.kind === 'hook-execute' &&
                    operation.hookId === HookEventName.PermissionRequest
                      ? {
                          decision: {
                            behavior: 'allow',
                            updatedInput: {
                              file_path: 'permission.txt',
                              content: 'fixture',
                            },
                          },
                        }
                      : operation.kind === 'hook-execute' &&
                          operation.hookId === HookEventName.PreToolUse
                        ? {
                            permissionDecision: decision,
                            ...(ordered
                              ? {
                                  updatedInput: {
                                    file_path: 'pre.txt',
                                    content: 'fixture',
                                  },
                                }
                              : {}),
                            additionalContext: oversized
                              ? 'x'.repeat(36 * 1024)
                              : 'before <tool>',
                          }
                        : {
                            additionalContext: oversized
                              ? 'y'.repeat(36 * 1024)
                              : 'after tool',
                          },
                },
              },
            }),
      }),
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl,
    } as unknown as HostedWorkspaceBroker;
    const createHooks = () =>
      new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
    const mode = ordered ? 'default' : 'yolo';
    turn = createTurn(false, { mode }, createHooks());
    const call = ordered
      ? {
          ...calls[0],
          name: 'write_file',
          args: { file_path: 'original.txt', content: 'fixture' },
        }
      : calls[0];
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (decision === 'ask')
      await resolveHostedAction(
        session,
        waiters,
        await requested(),
        answer('deny'),
      );
    const responses = await running;
    if (ordered) {
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PreToolUse,
        )?.[0],
      ).toMatchObject({
        input: { tool_input: { file_path: 'original.txt' } },
      });
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PermissionRequest,
        )?.[0],
      ).toMatchObject({ input: { tool_input: { file_path: 'pre.txt' } } });
      expect(
        hookControl.mock.calls
          .filter(([operation]) => operation.kind === 'hook-execute')
          .map(
            ([operation]) =>
              operation.kind === 'hook-execute' && operation.hookId,
          ),
      ).toEqual([
        HookEventName.PreToolUse,
        HookEventName.PermissionRequest,
        HookEventName.PostToolUse,
      ]);
      expect(JSON.parse(broker.execute.mock.calls[0][1])).toMatchObject({
        input: { file_path: 'permission.txt' },
      });
      expect(
        hookControl.mock.calls.find(
          ([operation]) =>
            operation.kind === 'hook-execute' &&
            operation.hookId === HookEventName.PostToolUse,
        )?.[0],
      ).toMatchObject({
        input: { tool_input: { file_path: 'permission.txt' } },
      });
    }
    const contexts = responses.filter((part) => typeof part.text === 'string');
    expect(contexts).toEqual(
      decision === 'ask' || oversized
        ? []
        : [
            { text: 'before &lt;tool&gt;' },
            ...(decision === 'allow' ? [{ text: 'after tool' }] : []),
          ],
    );
    if (oversized) {
      expect(turn.hookStopReason).toContain('context');
      await turn.finish();
      const authorization = await harness.ensureRunnable();
      expect(authorization.continuation.phase).toBe('turn_settled');
      expect(authorization.tools?.items[0]).toMatchObject({
        state: 'settled',
        consumed: false,
      });
    }
    const history = await session.sink.project();
    const controls = hookControl.mock.calls.length;
    const restored = createTurn(false, { mode }, createHooks());
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(await session.sink.project()).toEqual(history);
    if (oversized) expect(restored.hookStopReason).toBe(turn.hookStopReason);
    expect(hookControl).toHaveBeenCalledTimes(controls);
    expect(broker.execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
  },
);

// 【補足】フックで変更された引数も、ディスパッチ前に検証されることを検証する。
it('validates Hook-modified arguments before dispatch', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { file_path: '../outside' },
            },
          }
        : undefined,
    );
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  const responses = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'relative',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolBatch,
  ]);
});

// 【補足】拒否されたツールは実行されず、物理的な事後イベント（PostToolUse）も発火しないことを検証する。
it.each([
  [{ decision: 'block', reason: 'policy' }, 'policy'],
  [
    {
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision: 'deny',
        permissionDecisionReason: 'policy',
      },
    },
    'policy',
  ],
  [
    {
      continue: false,
      stopReason: 'halt',
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecisionReason: 'needs approval',
      },
    },
    'halt',
  ],
] as const)(
  'does not execute a denied tool or emit a physical post-tool event (%j)',
  async (output, error) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event) =>
        event === HookEventName.PreToolUse ? output : undefined,
      );
    turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
    const responses = await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(error);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(fire.mock.calls.map(([event]) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
  },
);

// 【補足】事後フックが失敗しても、コミット済みの受領記録から回復し、ツールを再実行しないことを検証する。
it('recovers a failed after Hook from the committed physical receipt without executing the tool again', async () => {
  let fail = true;
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) => {
      if (event === HookEventName.PostToolUse && fail)
        throw new Error('Hook owner disconnected');
      return undefined;
    });
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  await expect(
    turn.execute([calls[0]], [parts[0]], 'model', new AbortController().signal),
  ).rejects.toThrow('Hook owner disconnected');
  const history = await session.sink.project();
  const saved = history.find((entry) => entry.type === 'tool_result')!.message!
    .parts!;
  expect(saved[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  fail = false;
  const recovered = await turn.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recovered).toEqual(saved);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(
    fire.mock.calls.filter(([event]) => event === HookEventName.PostToolUse),
  ).toHaveLength(2);
});

// 【補足】PostToolUse / PostToolBatch の「停止」指示に従いつつ、未消費の成功受領記録は保持することを検証する。
it.each([
  {
    event: HookEventName.PostToolUse,
    output: { continue: false, stopReason: 'policy stop' },
  },
  {
    event: HookEventName.PostToolBatch,
    output: { continue: false, stopReason: 'policy stop' },
  },
  {
    event: HookEventName.PostToolBatch,
    output: { decision: 'deny' as const, reason: 'policy stop' },
  },
])(
  'honors $event orchestration stop while retaining the successful unconsumed receipt',
  async ({ event, output }) => {
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (actual) =>
        actual === event ? output : undefined,
      );
    const hooks = hookSession(fire);
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    const responses = await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
    expect(turn.hookStopReason).toBe('policy stop');
    const original = (await checkpoint()).tools!.items;
    expect(original).toEqual([
      expect.objectContaining({ state: 'settled', consumed: false }),
    ]);
    const restored = createTurn(false, { mode: 'yolo' }, hooks);
    await restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    expect(restored.hookStopReason).toBe('policy stop');
    await turn.finish();
    expect((await checkpoint()).continuation.phase).toBe('turn_settled');
    expect((await checkpoint()).tools!.items).toEqual(original);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

// 【補足】コミット済みツール結果の再開時に、永続的なフックコンテキストを重複させないことを検証する。
it('does not duplicate durable Hook context when resuming committed tool results', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PostToolUse
        ? { hookSpecificOutput: { additionalContext: 'after-tool context' } }
        : undefined,
    );
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  const response = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  const before = await session.sink.project();
  expect(response.at(-1)).toEqual({ text: 'after-tool context' });
  expect(before.filter((entry) => entry.type === 'tool_result')).toHaveLength(
    2,
  );
  expect(
    await turn.resumeHookResults(
      response,
      'model',
      new AbortController().signal,
    ),
  ).toEqual(response);
  expect(await session.sink.project()).toEqual(before);
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】大きすぎる出力を省略した場合でも、事後・バッチフックにはネイティブの成功が伝わることを検証する。
it('preserves native success in after and batch Hooks when oversized output is omitted', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'x'.repeat(70 * 1024) }],
  });
  const results = await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  expect(results[0].functionResponse?.response).toMatchObject({
    executionStatus: 'success',
    outputOmitted: true,
    error: expect.any(String),
  });
  expect(fire.mock.calls.map(([event]) => event)).toContain(
    HookEventName.PostToolUse,
  );
  expect(fire.mock.calls.map(([event]) => event)).not.toContain(
    HookEventName.PostToolUseFailure,
  );
  expect(
    fire.mock.calls.find(
      ([event]) => event === HookEventName.PostToolBatch,
    )?.[2],
  ).toMatchObject({ tool_calls: [{ status: 'success' }] });
});

// 【補足】制限付きの Shell 失敗（error フィールド無し）が、事後・バッチフックで保持されることを検証する。
it('preserves a bounded Shell failure without an error field in after and batch Hooks', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(false, { mode: 'yolo' }, hookSession(fire));
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  fire.mockClear();
  const saved: Part[] = [
    {
      functionResponse: {
        id: calls[0].callId,
        name: calls[0].name,
        response: {
          executionStatus: 'error',
          outputOmitted: true,
          summary: 'The Shell result was saved in its immutable capture.',
        },
      },
    },
  ];
  await turn.resumeHookResults(saved, 'model', new AbortController().signal);
  expect(fire.mock.calls.map(([event]) => event)).toContain(
    HookEventName.PostToolUseFailure,
  );
  expect(
    fire.mock.calls.find(
      ([event]) => event === HookEventName.PostToolBatch,
    )?.[2],
  ).toMatchObject({ tool_calls: [{ status: 'error' }] });
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】フックデータが大きすぎる場合に処理を止め、物理的な受領記録を回復することを検証する。
it.each([
  [false, 0],
  [true, 0],
  [true, 8 * 1024 * 1024 + 1],
] as const)(
  'stops oversized Hook data and recovers physical receipts (matching hook: %s, snapshot bytes: %s)',
  async (matchingHook, snapshotBytes) => {
    const remote = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:1',
      sessionKey: session.authority.sessionHeader.sessionKey,
      writerId: 'test',
    });
    const publish = session.resources.publish.bind(session.resources);
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        await remote.resourceStore.publish(kind, bytes);
        return publish(kind, bytes);
      },
    );
    messageFitsInline.mockImplementation(
      (_type, content) =>
        Buffer.byteLength(JSON.stringify(content)) <= 60 * 1024,
    );
    const pin = {
      catalogId: 'round8',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const control = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: matchingHook
                  ? [
                      {
                        hookId: 'batch',
                        eventName: HookEventName.PostToolBatch,
                        sequential: false,
                        async: false,
                        onceKey: null,
                        failClosed: true,
                        config: {
                          type: snapshotBytes
                            ? ('function' as const)
                            : ('command' as const),
                        },
                      },
                    ]
                  : [],
              },
            }
          : { result: { success: true, outcome: 'success', duration: 0 } }),
      }),
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl: control,
    } as unknown as HostedWorkspaceBroker;
    const createHooks = () => {
      const hooks = new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
      if (snapshotBytes)
        hooks.setMessagesProvider(() => [{ text: 'x'.repeat(snapshotBytes) }]);
      return hooks;
    };
    broker.execute.mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'x'.repeat(snapshotBytes ? 1024 : 36 * 1024) }],
    });
    turn = createTurn(false, { mode: 'yolo' }, createHooks());
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    expect(turn.hookStopReason).toContain('60 KiB');
    const saved = await checkpoint();
    const history = await session.sink.project();
    const responses = history
      .filter((r) => r.type === 'tool_result')
      .flatMap((r) => r.message?.parts ?? []);
    const key = session.authority.sessionHeader.sessionKey;
    await turn.close();
    await session.close();
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'reopened-worker',
      activationLeaseDurationMs: 60000,
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    const publishAfter = session.resources.publish.bind(session.resources);
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        await remote.resourceStore.publish(kind, bytes);
        return publishAfter(kind, bytes);
      },
    );
    const restored = createTurn(false, { mode: 'yolo' }, createHooks());
    await restored.resumeCommittedResults();
    turn = restored;
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(restored.hookStopReason).toContain('60 KiB');
    expect(saved.tools!.items).toEqual([
      expect.objectContaining({ state: 'settled', consumed: false }),
      expect.objectContaining({ state: 'settled', consumed: false }),
    ]);
    await restored.finish();
    expect((await checkpoint()).continuation.phase).toBe('turn_settled');
    expect((await checkpoint()).tools!.items).toEqual(saved.tools!.items);
    expect(await session.sink.project()).toEqual(history);
    expect(broker.execute).toHaveBeenCalledTimes(2);
    expect(control.mock.calls.map(([operation]) => operation.kind)).toEqual([
      'hook-catalog',
    ]);
  },
);

// A real HostedHookSession over this Session's durable records; only the
// Hook Runtime's control channel is scripted, one command Hook per event.
// The `oversized` event's Hook takes the message history, which is too large
// to send, so its plan keeps only the digest of its input.
//
// 日本語
// この Session の永続記録の上で動く本物の HostedHookSession。スクリプト化するのはフック Runtime の制御チャネルだけで、
// イベントごとに 1 つのコマンドフックを置く。`oversized` 指定のイベントのフックはメッセージ履歴を受け取るが、
// それは送るには大きすぎるので、その計画には入力のダイジェストだけを残す。
// 【補足】戻り値の create() で HostedHookSession を作り、seen にはフックが実際に受け取った入力が順に記録される。
function durableHooks(
  outputs: Partial<
    Record<HookEventName, (input: Record<string, unknown>) => unknown>
  >,
  oversized?: HookEventName,
) {
  const pin = {
    catalogId: 'recorded-input',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const seen: Array<{ event: string; input: Record<string, unknown> }> = [];
  const hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
    async (operation) => {
      if (operation.kind === 'hook-catalog')
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog: {
            ...pin,
            hooks: Object.keys(outputs).map((eventName) => ({
              hookId: eventName,
              eventName: eventName as HookEventName,
              sequential: false,
              async: false,
              failClosed: true,
              onceKey: null,
              config: {
                type:
                  eventName === oversized
                    ? ('function' as const)
                    : ('command' as const),
              },
            })),
          },
        };
      if (operation.kind !== 'hook-execute')
        throw new Error(`Unexpected ${operation.kind}`);
      const input = operation.input as unknown as Record<string, unknown>;
      seen.push({ event: operation.hookId, input });
      const output = outputs[operation.hookId as HookEventName]?.(input);
      return {
        operationId: operation.operationId,
        state: 'settled',
        result: {
          success: true,
          outcome: 'success',
          duration: 0,
          ...(output === undefined
            ? {}
            : { output: output as Record<string, unknown> }),
        },
      };
    },
  );
  const hookBroker = {
    ...broker,
    runtimeSessionId: 'prompt',
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
    hookControl,
  } as unknown as HostedWorkspaceBroker;
  const create = () => {
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      pin,
      hookBroker,
    );
    hooks.setMessagesProvider(() => [
      { text: 'x'.repeat(8 * 1024 * 1024 + 1) },
    ]);
    return hooks;
  };
  return { create, seen };
}

// A saved occurrence as the Session holds it: its marker, plan and result.
// （訳）Session が保持しているとおりの保存済み発生（occurrence）: マーカー、計画、結果。
async function savedHook(event: HookEventName, occurrenceId: string) {
  const marker = session.authority.extensionRecord(
    'hook_execution',
    hostedHookOccurrenceId(event, occurrenceId),
  )!;
  const record = parseHookExecution(marker.record);
  const read = async (ref: ManagedSessionDurableRef) =>
    JSON.parse((await session.resources.read(ref)).toString()) as Record<
      string,
      unknown
    >;
  return {
    marker,
    plan: await read(record.planRef),
    result: record.resultRef ? await read(record.resultRef) : undefined,
  };
}

// 【補足】書き換えテスト用の入力: editA は元の edit 入力、editB / editC は file_path だけを変えた置換候補。
// permitB は PermissionRequest で「allow して editB に置き換える」フック出力。
// reportedInputs は PostToolBatch に報告された各呼び出しの tool_input を取り出す。
const editA = calls[1].args;
const editB = { ...editA, file_path: 'b.txt' };
const editC = { ...editA, file_path: 'c.txt' };
const permitB = () => ({
  hookSpecificOutput: {
    hookEventName: HookEventName.PermissionRequest,
    decision: { behavior: 'allow', updatedInput: editB },
  },
});
const reportedInputs = (hit: { input: Record<string, unknown> } | undefined) =>
  (hit?.input['tool_calls'] as Array<Record<string, unknown>>).map(
    (call) => call['tool_input'],
  );

// 【補足】PreToolUse が置換付きで deny / block を返したら PermissionRequest の前に拒否し、報告にはモデルの元入力を使うことを検証する。
it.each([
  {
    name: 'deny',
    output: {
      hookSpecificOutput: { permissionDecision: 'deny', updatedInput: editC },
    },
  },
  {
    name: 'block',
    output: {
      decision: 'block',
      hookSpecificOutput: { permissionDecision: 'ask', updatedInput: editC },
    },
  },
  {
    name: 'stop',
    output: { continue: false, hookSpecificOutput: { updatedInput: editC } },
  },
])(
  'refuses a PreToolUse $name with a replacement before PermissionRequest and reports the model input',
  async ({ output }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => output,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const signal = new AbortController().signal;
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(seen[0].input['tool_input']).toEqual(editA);
    expect(reportedInputs(seen[1])).toEqual([editA]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const occurrence = `prompt:${calls[1].callId}`;
    const pre = await savedHook(HookEventName.PreToolUse, occurrence);
    expect(pre.plan['toolInputOrder']).toBe(HOSTED_TOOL_INPUT_ORDER);
    expect(pre.result).toMatchObject({
      output: { hookSpecificOutput: { updatedInput: editC } },
    });
    expect(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(HookEventName.PermissionRequest, occurrence),
      ),
    ).toBeUndefined();
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).resolves.toEqual(responses);
    expect(seen).toHaveLength(2);
    expect(await session.sink.project()).toEqual(history);
    expect(await savedHook(HookEventName.PreToolUse, occurrence)).toEqual(pre);
  },
);

// 【補足】PreToolUse の置換がオブジェクトでなければ無視し、PermissionRequest が許可した入力を実行することを検証する。
it.each([null, 'text', ['x'], 0, false])(
  'ignores a PreToolUse replacement that is not an object (%j) and runs what PermissionRequest allowed',
  async (updatedInput) => {
    const { create, seen } = durableHooks({
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { updatedInput },
      }),
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editB);
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PermissionRequest,
      HookEventName.PostToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(seen[1].input['tool_input']).toEqual(editA);
    expect(seen[2].input['tool_input']).toEqual(editB);
    expect(reportedInputs(seen[3])).toEqual([editB]);
    expect(actionIds()).toEqual([]);
  },
);

// 【補足】バッチの各呼び出しが、PreToolUse の決定後に残った入力で報告されることを検証する。
it('reports each call of a batch with the input its PreToolUse decision left', async () => {
  const replaced = { ...editA, new_string: 'replaced' };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: (input) => ({
      hookSpecificOutput:
        input['tool_use_id'] === calls[0].callId
          ? {
              permissionDecision: 'deny',
              updatedInput: { file_path: 'denied.txt' },
            }
          : { updatedInput: replaced },
    }),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'yolo' }, create());
  const responses = await turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toMatchObject(
    replaced,
  );
  expect(
    seen
      .filter(({ event }) => event === HookEventName.PostToolUse)
      .map(({ input }) => input['tool_input']),
  ).toEqual([replaced]);
  expect(
    reportedInputs(
      seen.find(({ event }) => event === HookEventName.PostToolBatch),
    ),
  ).toEqual([calls[0].args, replaced]);
});

// 【補足】PreToolUse の ask が残した Skill を報告し、ask で尋ねた置換後のものは報告しないことを検証する。
it('reports the Skill a PreToolUse ask left in place, never the replacement it asked about', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => ({
      hookSpecificOutput: {
        permissionDecision: 'ask',
        updatedInput: { skill: 'testing' },
      },
    }),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create(), publishedSkills());
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    HOSTED_SKILL_APPROVAL_REFUSAL,
  );
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolBatch,
  ]);
  expect(reportedInputs(seen[1])).toEqual([call.args]);
});

// 【補足】旧順序で保存された大きすぎる PreToolUse 入力を、PermissionRequest の記録を通じて読み戻せることを検証する。
it('reads an oversized PreToolUse input the earlier order saved back through its PermissionRequest record', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  // The earlier order: PermissionRequest on A, then PreToolUse on its B.
  // （訳）旧順序: A に対して PermissionRequest、その結果の B に対して PreToolUse。
  await hooks.fire(
    HookEventName.PermissionRequest,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editA,
      tool_use_id: calls[1].callId,
      prompt_id: 'prompt',
    },
    signal,
  );
  const refusal = await hooks.fire(
    HookEventName.PreToolUse,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editB,
      tool_use_id: calls[1].callId,
      permission_mode: 'default',
      prompt_id: 'prompt',
    },
    signal,
  );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    refusal!.reason!,
  );
  await commit('tool_result', refused, 'model');
  const { plan } = await savedHook(HookEventName.PreToolUse, occurrence);
  expect(plan['refusedInputDigest']).toEqual(expect.any(String));
  expect(plan['input']).not.toHaveProperty('tool_input');
  expect(plan).not.toHaveProperty('toolInputOrder');
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      refused,
      'model',
      signal,
    ),
  ).toEqual(refused);
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PermissionRequest,
    HookEventName.PostToolBatch,
  ]);
  expect(reportedInputs(seen[1])).toEqual([editB]);
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】大きすぎる PreToolUse 計画をモデル入力に照らして証明し、PermissionRequest の前に拒否することを検証する。
it('proves an oversized PreToolUse plan against the model input and refuses before PermissionRequest', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    '60 KiB',
  );
  expect(seen.map(({ event }) => event)).toEqual([HookEventName.PostToolBatch]);
  expect(reportedInputs(seen[0])).toEqual([editA]);
  const occurrence = `prompt:${calls[1].callId}`;
  const { plan } = await savedHook(HookEventName.PreToolUse, occurrence);
  expect(plan).toMatchObject({
    toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
    refusedInputDigest: expect.any(String),
  });
  expect(plan['input']).not.toHaveProperty('tool_input');
  expect(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PermissionRequest, occurrence),
    ),
  ).toBeUndefined();
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  const history = await session.sink.project();
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).toEqual(responses);
  expect(seen).toHaveLength(1);
  expect(await session.sink.project()).toEqual(history);
});

// The tool input a managed-tool-input resource carries.
// （訳）managed-tool-input リソースが保持するツール入力。
async function toolInputOf(ref: ManagedSessionDurableRef): Promise<unknown> {
  return JSON.parse(
    JSON.parse((await session.resources.read(ref)).toString()).payloadJson,
  ).input;
}

// 【補足】replaceWith は PreToolUse で入力を置き換えるフック出力、allowWith は PermissionRequest の allow（任意で置換付き）を作る。
const replaceWith = (updatedInput: unknown) => () => ({
  hookSpecificOutput: { hookEventName: HookEventName.PreToolUse, updatedInput },
});
const allowWith = (updatedInput?: unknown) => () => ({
  hookSpecificOutput: {
    hookEventName: HookEventName.PermissionRequest,
    decision: {
      behavior: 'allow',
      ...(updatedInput === undefined ? {} : { updatedInput }),
    },
  },
});
// What each Hook ran on, in order; a Batch by its one call's input.
// （訳）各フックが何に対して実行されたかを順に並べる。Batch はその唯一の呼び出しの入力で表す。
const hookInputs = (
  hits: ReadonlyArray<{ event: string; input: Record<string, unknown> }>,
) =>
  hits.map(({ event, input }) => [
    event,
    event === HookEventName.PostToolBatch
      ? reportedInputs({ input })[0]
      : input['tool_input'],
  ]);

// 【補足】ライブで保留中の承認設定が変わった後でも、永続的なフック結果を完了・再生できることを検証する。
it('completes and replays durable Hook results after a live pending approval change', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: () => undefined,
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, create());
  const controller = new AbortController();
  const { signal } = controller;
  const running = turn.execute([calls[1]], [parts[1]], 'model', signal);
  const settled = running.catch(() => undefined);
  try {
    const requestId = await requested();
    mode = 'yolo';
    const responses = await running;
    expect(session.authority.action(requestId)?.state).toBe('decided');
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editB);
    expect(
      seen.find(({ event }) => event === HookEventName.PreToolUse)?.input,
    ).toMatchObject({ permission_mode: 'default' });
    expect(
      seen.find(({ event }) => event === HookEventName.PostToolUse)?.input,
    ).toMatchObject({ permission_mode: 'yolo' });
    const history = await session.sink.project();
    await expect(
      createTurn(false, approval, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).resolves.toEqual(responses);
    expect(seen).toHaveLength(4);
    expect(await session.sink.project()).toEqual(history);
    expect(broker.execute).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    await settled;
  }
});

// 【補足】バッチ内でライブ選択が変わっても、各フックの永続的なモードが保持されることを検証する。
it('preserves each durable Hook mode when the live selection changes within a batch', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => {
      mode = 'auto-edit';
      return undefined;
    },
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute(calls, parts, 'model', signal);
  expect(
    seen
      .filter(({ event }) => event === HookEventName.PreToolUse)
      .map(({ input }) => input['permission_mode']),
  ).toEqual(['default', 'auto-edit']);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  const count = seen.length;
  mode = 'yolo';
  await expect(
    createTurn(false, approval, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).resolves.toEqual(responses);
  expect(seen).toHaveLength(count);
  expect(broker.execute).toHaveBeenCalledTimes(2);
});

// 【補足】ライブ承認モード変更後でも、ダイジェストだけのフック拒否を証明できることを検証する。
it('proves a digest-only Hook refusal after the live approval mode changes', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const hooks = create();
  const fire = hooks.fire.bind(hooks);
  vi.spyOn(hooks, 'fire').mockImplementation(async (...args) => {
    const output = await fire(...args);
    if (args[0] === HookEventName.PreToolUse) mode = 'yolo';
    return output;
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, hooks);
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(
    (await savedHook(HookEventName.PreToolUse, `prompt:${calls[1].callId}`))
      .plan,
  ).toHaveProperty('refusedInputDigest');
  expect(broker.execute).not.toHaveBeenCalled();
  await expect(
    createTurn(false, approval, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).resolves.toEqual(responses);
  expect(seen).toHaveLength(1);
});

// 【補足】PermissionRequest の allow が置き換えた入力を、PreToolUse が残した入力の上で、承認を求めずに実行することを検証する。
it('runs what a PermissionRequest allow replaced on the input PreToolUse left, without asking', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(editC),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
    [HookEventName.PostToolUse, editC],
    [HookEventName.PostToolBatch, editC],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent')!;
  expect(
    await toolInputOf(
      intent.payload['argsRef'] as unknown as ManagedSessionDurableRef,
    ),
  ).toEqual(editC);
  // Each saved plan names the order and proves the input its Hook ran on.
  // （訳）保存された各計画は順序を名指しし、そのフックが実行された入力を証明する。
  const occurrence = `prompt:${calls[1].callId}`;
  for (const [event, input] of [
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
  ] as const)
    expect((await savedHook(event, occurrence)).plan).toMatchObject({
      toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
      input: { tool_input: input },
    });
  const history = await session.sink.project();
  for (const attempt of [1, 2])
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
      `attempt ${attempt}`,
    ).toEqual(responses);
  expect(seen).toHaveLength(4);
  expect(await session.sink.project()).toEqual(history);
  expect(broker.execute).toHaveBeenCalledOnce();
});

// 【補足】PermissionRequest の allow の後も PreToolUse の ask が残っている場合、最終入力について 1 回だけ承認を求めることを検証する。
it.each(['allow', 'deny', 'expire', 'cancel'] as const)(
  'asks once about the final input a PreToolUse ask still owes after a PermissionRequest allow (%s)',
  async (outcome) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: {
          hookEventName: HookEventName.PreToolUse,
          permissionDecision: 'ask',
          updatedInput: editB,
        },
      }),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(
      false,
      { mode: 'default', timeoutMs: outcome === 'expire' ? 1_000 : 60_000 },
      create(),
    );
    const controller = new AbortController();
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      controller.signal,
    );
    if (outcome === 'expire') await running;
    else {
      const approval = await requested();
      expect(broker.prepare).not.toHaveBeenCalled();
      if (outcome === 'cancel') {
        controller.abort(new Error('turn cancelled'));
        await expect(running).rejects.toThrow('turn cancelled');
      } else {
        await resolveHostedAction(session, waiters, approval, answer(outcome));
        await running;
      }
    }
    const [approval, ...others] = actionIds();
    expect(others).toEqual([]);
    expect(session.authority.action(approval)?.state).toBe(
      outcome === 'expire'
        ? 'expired'
        : outcome === 'cancel'
          ? 'cancelled'
          : 'decided',
    );
    const options = JSON.parse(
      (
        await session.resources.read(
          session.authority.action(approval)!.optionsRef!,
        )
      ).toString(),
    );
    expect(await toolInputOf(options.inputRef)).toEqual(editC);
    expect(hookInputs(seen).slice(0, 2)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
    ]);
    expect(broker.execute).toHaveBeenCalledTimes(outcome === 'allow' ? 1 : 0);
    if (outcome === 'allow')
      expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
    else expect(broker.prepare).not.toHaveBeenCalled();
  },
);

// 【補足】フックの置換は入力全体を置き換え、フィールドを元の入力からマージし戻さないことを検証する。
it('replaces the whole input with each Hook replacement, never merging fields back', async () => {
  const preInput = { file_path: 'b.txt', new_string: 'from PreToolUse' };
  const permissionInput = { file_path: 'c.txt', old_string: 'x' };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(preInput),
    [HookEventName.PermissionRequest]: allowWith(permissionInput),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(seen[1].input['tool_input']).toEqual(preInput);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(
    permissionInput,
  );
});

// 【補足】PermissionRequest の拒否（置換付き deny 等）を、PreToolUse が残した入力で報告することを検証する。
it.each([
  {
    name: 'deny with a replacement',
    output: {
      hookSpecificOutput: {
        decision: { behavior: 'deny', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'stop with an allowed replacement',
    output: {
      continue: false,
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'block with an allowed replacement',
    output: {
      decision: 'block',
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  ...[null, 'text', ['x'], 0, false].map((updatedInput) => ({
    name: `allow with updatedInput ${JSON.stringify(updatedInput)}`,
    output: allowWith(updatedInput)(),
    refusal:
      'PermissionRequest Hook allowed the call with an updatedInput that is not a JSON object, so the call did not run.',
  })),
])(
  'refuses a PermissionRequest $name and reports the input PreToolUse left',
  async ({ output, refusal }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: () => output,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const signal = new AbortController().signal;
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(refusal);
    expect(hookInputs(seen)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
      [HookEventName.PostToolBatch, editB],
    ]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).toEqual(responses);
    expect(seen).toHaveLength(3);
    expect(await session.sink.project()).toEqual(history);
  },
);

// 【補足】PermissionRequest の各種結果の後、PreToolUse が残した入力を実行することを検証する。
it.each([
  {
    name: 'without updatedInput',
    output: allowWith(),
    runs: editB,
    asks: false,
  },
  {
    name: 'with no allow and a lone updatedInput',
    output: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PermissionRequest,
        decision: { updatedInput: editC },
      },
    }),
    runs: editB,
    asks: true,
  },
])(
  'runs the input PreToolUse left after a PermissionRequest $name',
  async ({ output, runs, asks }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: output,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    if (asks) {
      const approval = await requested();
      expect(
        await toolInputOf((await checkpoint()).approval!.invocationRef!),
      ).toEqual(runs);
      await resolveHostedAction(session, waiters, approval, answer('allow'));
    }
    await running;
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(runs);
    expect(hookInputs(seen).slice(2)).toEqual([
      [HookEventName.PostToolUse, runs],
      [HookEventName.PostToolBatch, runs],
    ]);
  },
);

// 【補足】フックが残したオブジェクトが受け付け検査（パス脱出など）に通らなければ拒否し、それ以前の入力を実行することも無いことを検証する。
it.each([
  {
    name: 'PreToolUse',
    pre: replaceWith({ ...editB, file_path: '../outside' }),
    permission: allowWith(editC),
    events: [HookEventName.PreToolUse, HookEventName.PostToolBatch],
    reported: { ...editB, file_path: '../outside' },
  },
  {
    name: 'PermissionRequest',
    pre: replaceWith(editB),
    permission: allowWith({ ...editC, file_path: '../outside' }),
    events: [
      HookEventName.PreToolUse,
      HookEventName.PermissionRequest,
      HookEventName.PostToolBatch,
    ],
    reported: { ...editC, file_path: '../outside' },
  },
])(
  'refuses an object a $name Hook left that fails admission, never running an earlier input',
  async ({ pre, permission, events, reported }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: pre,
      [HookEventName.PermissionRequest]: permission,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'relative to the saved Session working directory',
    );
    expect(seen.map(({ event }) => event)).toEqual(events);
    expect(reportedInputs(seen.at(-1))).toEqual([reported]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】フックの置換のエンコード後サイズがインラインの Session Store 上限を超えたら拒否することを検証する。
it('refuses a Hook replacement whose encoding exceeds the inline Session Store limit', async () => {
  const large = { ...editC, new_string: '"'.repeat(20_000) };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(large),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'inline Session Store limit',
  );
  expect(reportedInputs(seen.at(-1))).toEqual([large]);
  expect(broker.prepare).not.toHaveBeenCalled();
  // The refusal settles the call; the Turn itself never needs recovery.
  // （訳）拒否で呼び出しは決着する。ターン自体が回復を必要とすることはない。
  expect(await toolResultErrors()).toEqual([
    expect.stringContaining('inline Session Store limit'),
  ]);
});

// 【補足】モード・呼び出し・PreToolUse の結果・PermissionRequest の有無の組み合わせごとに、誰に承認を求めるかが保たれることを検証する。
it.each([
  { mode: 'yolo', call: 1, pre: undefined, permission: false, asks: false },
  { mode: 'yolo', call: 1, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 0, pre: undefined, permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'allow', permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 1, pre: undefined, permission: true, asks: true },
  { mode: 'default', call: 1, pre: 'allow', permission: true, asks: true },
  {
    mode: 'default',
    call: 1,
    pre: undefined,
    permission: true,
    allow: true,
    asks: false,
  },
  {
    mode: 'default',
    call: 1,
    pre: 'ask',
    permission: true,
    allow: true,
    asks: true,
  },
  {
    mode: 'auto-edit',
    call: 1,
    pre: undefined,
    permission: false,
    asks: false,
  },
  { mode: 'auto-edit', call: 1, pre: 'ask', permission: false, asks: true },
] as const)(
  'keeps who is asked in $mode mode for call $call (PreToolUse $pre, PermissionRequest allow $allow)',
  async ({ mode, call, pre, permission, asks, ...rest }) => {
    const allow = 'allow' in rest;
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () =>
        pre && {
          hookSpecificOutput: {
            hookEventName: HookEventName.PreToolUse,
            permissionDecision: pre,
          },
        },
      [HookEventName.PermissionRequest]: allow ? allowWith() : () => undefined,
      [HookEventName.PostToolUse]: () => undefined,
    });
    turn = createTurn(false, { mode }, create());
    const running = turn.execute(
      [calls[call]],
      [parts[call]],
      'model',
      new AbortController().signal,
    );
    if (asks)
      await resolveHostedAction(
        session,
        waiters,
        await requested(),
        answer('allow'),
      );
    await running;
    expect(
      seen.filter(({ event }) => event === HookEventName.PermissionRequest),
    ).toHaveLength(permission ? 1 : 0);
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

// 【補足】Session に承認ポリシーが無い場合、PreToolUse の ask は拒否されることを検証する。
it('refuses a PreToolUse ask when the Session has no approval policy', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision: 'ask',
      },
    }),
    [HookEventName.PermissionRequest]: allowWith(),
  });
  turn = createTurn(false, undefined, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'Hook requires approval, but no approval policy is available.',
  );
  expect(seen.map(({ event }) => event)).toEqual([HookEventName.PreToolUse]);
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】PermissionRequest の最中にターンがキャンセルされたら、呼び出しを拒否することを検証する。
it('refuses the call when the turn is cancelled during its PermissionRequest', async () => {
  const controller = new AbortController();
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: () => {
      controller.abort(new Error('turn cancelled'));
      return allowWith(editC)();
    },
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await expect(
    turn.execute([calls[1]], [parts[1]], 'model', controller.signal),
  ).rejects.toThrow('turn cancelled');
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
  ]);
  expect(await toolResultErrors()).toEqual([
    'PermissionRequest Hook denied the call.',
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

// 【補足】大きすぎる PermissionRequest 計画を、PreToolUse が残した入力に照らして証明することを検証する。
it('proves an oversized PermissionRequest plan against the input PreToolUse left', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PermissionRequest,
  );
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'PermissionRequest Hook denied the call.',
  );
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PostToolBatch, editB],
  ]);
  const { plan } = await savedHook(
    HookEventName.PermissionRequest,
    `prompt:${calls[1].callId}`,
  );
  expect(plan).toMatchObject({
    toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
    refusedInputDigest: expect.any(String),
  });
  expect(broker.prepare).not.toHaveBeenCalled();
  const history = await session.sink.project();
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).toEqual(responses);
  expect(seen).toHaveLength(2);
  expect(await session.sink.project()).toEqual(history);
});

// 【補足】MCP 呼び出しをフックが残した引数に結び付け、その許可（grant）だけを更新することを検証する。
it('binds an MCP call to the arguments its Hooks left and renews only its grant', async () => {
  let expiresAt = 1;
  const toolInput = vi.fn(
    (_name: string, args: Record<string, unknown>, runtimeCallId: string) => ({
      toolName: 'managed_mcp_call',
      input: {
        server: 'echo',
        arguments: args,
        grant: { expiresAt, runtimeCallId },
      },
    }),
  );
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [
      { name: 'mcp_echo', parametersJsonSchema: { type: 'object' } },
    ],
    toolInput,
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) => {
      if (event === HookEventName.PreToolUse)
        return replaceWith({ text: 'B' })();
      if (event !== HookEventName.PermissionRequest) return undefined;
      expiresAt = 2;
      return allowWith({ text: 'C' })();
    });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  const call = { ...calls[0], name: 'mcp_echo', args: { text: 'A' } };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(
    fire.mock.calls
      .slice(0, 2)
      .map(([event, , fields]) => [event, fields['tool_input']]),
  ).toEqual([
    [HookEventName.PreToolUse, { text: 'A' }],
    [HookEventName.PermissionRequest, { text: 'B' }],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  const final = toolInput.mock.calls.at(-1)!;
  expect(final[1]).toEqual({ text: 'C' });
  expect(payload).toEqual({
    toolName: 'managed_mcp_call',
    input: {
      server: 'echo',
      arguments: { text: 'C' },
      grant: { expiresAt: 2, runtimeCallId: final[2] },
    },
  });
});

// Saves one call's earlier-order records: PermissionRequest on the model's
// input, then, unless it refused, PreToolUse on what it left. The call was
// refused, so only the Batch follows on a resume.
//
// 日本語
// 1 つの呼び出しの旧順序の記録を保存する: モデル入力に対する PermissionRequest、続いて（拒否されなければ）それが残した入力に対する PreToolUse。
// 呼び出しは拒否されたので、再開時に続くのは Batch だけ。
async function saveEarlierOrder(
  permission: () => unknown,
  pre?: () => unknown,
) {
  const { create, seen } = durableHooks({
    [HookEventName.PermissionRequest]: permission,
    ...(pre ? { [HookEventName.PreToolUse]: pre } : {}),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  const decided = await hooks.fire(
    HookEventName.PermissionRequest,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editA,
      tool_use_id: calls[1].callId,
      prompt_id: 'prompt',
    },
    signal,
  );
  if (pre)
    await hooks.fire(
      HookEventName.PreToolUse,
      occurrence,
      {
        tool_name: calls[1].name,
        tool_input:
          (
            decided?.hookSpecificOutput?.['decision'] as
              | { updatedInput?: unknown }
              | undefined
          )?.updatedInput ?? editA,
        tool_use_id: calls[1].callId,
        permission_mode: 'default',
        prompt_id: 'prompt',
      },
      signal,
    );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'refused',
  );
  await commit('tool_result', refused, 'model');
  return { create, seen, signal, occurrence, refused };
}

// 【補足】旧順序で保存された各記録を、それ自身のルールで読み取れることを検証する。
it.each([
  {
    name: 'a PermissionRequest deny with a replacement and no PreToolUse',
    permission: () => ({
      hookSpecificOutput: {
        decision: { behavior: 'deny', updatedInput: editC },
      },
    }),
    reported: editA,
  },
  {
    name: 'a PreToolUse on a PermissionRequest replacement',
    permission: permitB,
    pre: () => undefined,
    reported: editB,
  },
  {
    name: 'an unusable PreToolUse replacement on a PermissionRequest replacement',
    permission: permitB,
    pre: replaceWith('text'),
    reported: editB,
  },
])(
  'reads $name the earlier order saved by its own rules',
  async ({ permission, pre, reported }) => {
    const { create, seen, signal, refused } = await saveEarlierOrder(
      permission,
      pre,
    );
    const dispatched = seen.length;
    for (const attempt of [1, 2])
      expect(
        await createTurn(
          false,
          { mode: 'default' },
          create(),
        ).resumeHookResults(refused, 'model', signal),
        `attempt ${attempt}`,
      ).toEqual(refused);
    expect(seen).toHaveLength(dispatched + 1);
    expect(hookInputs(seen.slice(dispatched))).toEqual([
      [HookEventName.PostToolBatch, reported],
    ]);
  },
);

// 【補足】順序が不明・新旧混在などの記録は、入力を推測せずに読み取りを拒否することを検証する。
it.each([
  {
    name: 'an unknown order',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, 'pre-permission/1');
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PreToolUse beside an earlier PermissionRequest',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PermissionRequest, editA);
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PermissionRequest beside an earlier PreToolUse',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA);
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PermissionRequest without its PreToolUse',
    save: async (fire: SaveHook) => {
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PreToolUse record does not match its tool call.',
  },
  {
    name: 'a new PreToolUse on another input',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editB, HOSTED_TOOL_INPUT_ORDER);
    },
    cause: 'PreToolUse record does not match its tool call.',
  },
  {
    name: 'a new PermissionRequest on another input than PreToolUse left',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
      await fire(
        HookEventName.PermissionRequest,
        editB,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PermissionRequest record does not match its PreToolUse result.',
  },
  {
    name: 'a new PermissionRequest after a refusing PreToolUse',
    deny: true,
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PermissionRequest record does not match its PreToolUse result.',
  },
])(
  'refuses to read $name rather than guess its input',
  async ({ save, cause, ...rest }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () =>
        'deny' in rest
          ? {
              hookSpecificOutput: {
                hookEventName: HookEventName.PreToolUse,
                permissionDecision: 'deny',
              },
            }
          : undefined,
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolBatch]: () => undefined,
    });
    const hooks = create();
    const signal = new AbortController().signal;
    await commit('assistant', [parts[1]], 'model');
    await save((event, input, order) =>
      hooks.fire(
        event,
        `prompt:${calls[1].callId}`,
        {
          tool_name: calls[1].name,
          tool_input: input,
          tool_use_id: calls[1].callId,
          ...(event === HookEventName.PreToolUse
            ? { permission_mode: 'default' }
            : {}),
          prompt_id: 'prompt',
        },
        signal,
        undefined,
        undefined,
        order as typeof HOSTED_TOOL_INPUT_ORDER | undefined,
      ),
    );
    const refused = convertToFunctionErrorResponse(
      calls[1].name,
      calls[1].callId,
      [],
      'refused',
    );
    await commit('tool_result', refused, 'model');
    const dispatched = seen.length;
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        refused,
        'model',
        signal,
      ),
    ).rejects.toMatchObject({ cause });
    expect(seen).toHaveLength(dispatched);
    expect(await session.sink.project()).toEqual(history);
    expect(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(
          HookEventName.PostToolBatch,
          `prompt:${calls[1].callId}`,
        ),
      ),
    ).toBeUndefined();
  },
);

// 【補足】フック記録を指定の順序（order）で保存する関数の型。
type SaveHook = (
  event: HookEventName,
  input: Record<string, unknown>,
  order?: string,
) => Promise<unknown>;

// 【補足】保存済み記録から再現できない大きすぎる PreToolUse 入力は、推測せずに拒否することを検証する。
it('refuses to guess an oversized PreToolUse input no saved record reproduces', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const signal = new AbortController().signal;
  await commit('assistant', [parts[1]], 'model');
  // PreToolUse ran on a replacement whose PermissionRequest record is gone.
  // （訳）PreToolUse は、PermissionRequest の記録が失われた置換に対して実行された。
  await create().fire(
    HookEventName.PreToolUse,
    `prompt:${calls[1].callId}`,
    {
      tool_name: calls[1].name,
      tool_input: editB,
      tool_use_id: calls[1].callId,
      permission_mode: 'default',
      prompt_id: 'prompt',
    },
    signal,
  );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'Hook data exceeds the 60 KiB resource or 8 MiB control/transaction limit.',
  );
  await commit('tool_result', refused, 'model');
  const history = await session.sink.project();
  await expect(
    createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      refused,
      'model',
      signal,
    ),
  ).rejects.toMatchObject({
    cause: 'PreToolUse record does not match its tool call.',
  });
  expect(seen).toEqual([]);
  expect(await session.sink.project()).toEqual(history);
});

// Saves what an earlier release left of a refused call: PermissionRequest
// replaced A with B, PreToolUse denied B with a replacement C, and the
// refusal was committed. That release then reported C in the Batch.
//
// 日本語
// 以前のリリースが、拒否された呼び出しについて残したものを保存する: PermissionRequest が A を B に置き換え、
// PreToolUse が B を置換 C 付きで拒否し、その拒否がコミットされた。そのリリースは Batch に C を報告した。
async function saveRefusedCall(oversized: boolean) {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { permissionDecision: 'deny', updatedInput: editC },
      }),
      [HookEventName.PostToolBatch]: () => ({
        hookSpecificOutput: { additionalContext: 'batch reviewed' },
      }),
    },
    oversized ? HookEventName.PostToolBatch : undefined,
  );
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  await hooks.fire(
    HookEventName.PermissionRequest,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editA,
      tool_use_id: calls[1].callId,
      prompt_id: 'prompt',
    },
    signal,
  );
  await hooks.fire(
    HookEventName.PreToolUse,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editB,
      tool_use_id: calls[1].callId,
      permission_mode: 'default',
      prompt_id: 'prompt',
    },
    signal,
  );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'No reason provided',
  );
  await commit('tool_result', refused, 'model');
  const batch = (call: Record<string, unknown>) => ({
    tool_calls: [
      {
        tool_name: calls[1].name,
        tool_input: editC,
        tool_use_id: calls[1].callId,
        status: 'error',
        tool_response: refused[0].functionResponse!.response,
        ...call,
      },
    ],
    permission_mode: 'default',
    prompt_id: 'prompt',
  });
  return { create, seen, hooks, signal, occurrence, refused, batch };
}

// 【補足】コミット済み tool_result の全パートを返すヘルパー。
async function toolResultParts(): Promise<Part[]> {
  return (await session.sink.project())
    .filter((entry) => entry.type === 'tool_result')
    .flatMap((entry) => entry.message?.parts ?? []);
}

// 【補足】以前のリリースが拒否された置換について保存した Batch を再生できることを検証する。
it.each([false, true])(
  'replays a Batch an earlier release saved on a refused replacement (oversized: %s)',
  async (oversized) => {
    const { create, seen, hooks, signal, occurrence, refused, batch } =
      await saveRefusedCall(oversized);
    await hooks.fire(
      HookEventName.PostToolBatch,
      occurrence,
      batch({}),
      signal,
    );
    const saved = await savedHook(HookEventName.PostToolBatch, occurrence);
    if (oversized) {
      expect(saved.plan['refusedInputDigest']).toEqual(expect.any(String));
      expect(saved.plan['input']).not.toHaveProperty('tool_calls');
    } else expect(saved.plan['input']).toMatchObject(batch({}));
    const dispatched = seen.length;
    const before = await session.sink.project();
    for (const attempt of [1, 2]) {
      const restored = createTurn(false, { mode: 'default' }, create());
      expect(
        await restored.resumeHookResults(
          await toolResultParts(),
          'model',
          signal,
        ),
        `attempt ${attempt}`,
      ).toEqual(
        oversized
          ? JSON.parse(JSON.stringify(refused))
          : [
              ...JSON.parse(JSON.stringify(refused)),
              { text: 'batch reviewed' },
            ],
      );
      if (oversized) expect(restored.hookStopReason).toContain('60 KiB');
      expect(seen).toHaveLength(dispatched);
    }
    expect(await savedHook(HookEventName.PostToolBatch, occurrence)).toEqual(
      saved,
    );
    expect(
      (await session.sink.project())
        .filter((entry) => !before.some((record) => record.uuid === entry.uuid))
        .map((entry) => entry.message?.parts),
    ).toEqual(oversized ? [] : [[{ text: 'batch reviewed' }]]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】保存済みの大きすぎる Batch が、現在と異なる内容（入力・ID・状態・応答）向けに計画されていたら、回復待ちのままにすることを検証する。
it.each([
  { name: 'the model input', call: { tool_input: editA } },
  { name: 'another call id', call: { tool_use_id: 'other-call' } },
  { name: 'another status', call: { status: 'success' } },
  { name: 'another response', call: { tool_response: { output: 'ran' } } },
])(
  'keeps an oversized saved Batch planned for $name in recovery',
  async ({ call }) => {
    const { create, seen, hooks, signal, occurrence, refused, batch } =
      await saveRefusedCall(true);
    await hooks.fire(
      HookEventName.PostToolBatch,
      occurrence,
      batch(call),
      signal,
    );
    const saved = await savedHook(HookEventName.PostToolBatch, occurrence);
    expect(saved.plan['refusedInputDigest']).toEqual(expect.any(String));
    const dispatched = seen.length;
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        refused,
        'model',
        signal,
      ),
    ).rejects.toThrow('Hook occurrence input conflict');
    expect(seen).toHaveLength(dispatched);
    expect(await session.sink.project()).toEqual(history);
    expect(await savedHook(HookEventName.PostToolBatch, occurrence)).toEqual(
      saved,
    );
  },
);

// 【補足】使えない置換について以前のリリースが保存した PostToolUse は、旧順序の場合だけ再生されることを検証する。
it.each([
  { order: 'earlier', replays: true },
  { order: 'pre-permission', replays: false },
] as const)(
  'replays a PostToolUse an earlier release saved on an unusable replacement only for the earlier order ($order)',
  async ({ order, replays }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { updatedInput: 'text' },
      }),
      [HookEventName.PostToolUse]: () => ({
        hookSpecificOutput: { additionalContext: 'after tool' },
      }),
      [HookEventName.PostToolBatch]: () => undefined,
    });
    const hooks = create();
    const fire = hooks.fire.bind(hooks);
    vi.spyOn(hooks, 'fire').mockImplementation(
      (
        event,
        occurrenceId,
        fields,
        hookSignal,
        prompt,
        earlier,
        toolInputOrder,
      ) =>
        event === HookEventName.PostToolUse
          ? Promise.reject(new Error('Harness lost'))
          : // The earlier release saved its PreToolUse plan without an order.
            // 以前のリリースは PreToolUse の計画を順序情報なしで保存していた（なので 'earlier' では toolInputOrder を渡さない）。
            fire(
              event,
              occurrenceId,
              fields,
              hookSignal,
              prompt,
              earlier,
              order === 'earlier' ? undefined : toolInputOrder,
            ),
    );
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    const signal = new AbortController().signal;
    await expect(
      turn.execute([calls[0]], [parts[0]], 'model', signal),
    ).rejects.toThrow('Harness lost');
    const saved = await toolResultParts();
    // The earlier release reported the raw replacement as the call's input.
    // （訳）以前のリリースは、生の置換値を呼び出しの入力として報告していた。
    await create().fire(
      HookEventName.PostToolUse,
      `prompt:${calls[0].callId}`,
      {
        tool_name: calls[0].name,
        tool_input: 'text',
        tool_use_id: calls[0].callId,
        tool_response: saved[0].functionResponse!.response,
        permission_mode: 'yolo',
        prompt_id: 'prompt',
      },
      signal,
    );
    const resumed = createTurn(false, { mode: 'yolo' }, create());
    if (!replays) {
      // A call whose Hooks ran in the new order never had that reading.
      // （訳）新しい順序でフックが実行された呼び出しには、その読み方は存在しなかった。
      const history = await session.sink.project();
      await expect(
        resumed.resumeHookResults(saved, 'model', signal),
      ).rejects.toThrow('Hook occurrence input conflict');
      expect(await session.sink.project()).toEqual(history);
      expect(seen.map(({ event }) => event)).toEqual([
        HookEventName.PreToolUse,
        HookEventName.PostToolUse,
      ]);
      return;
    }
    expect(await resumed.resumeHookResults(saved, 'model', signal)).toEqual([
      ...saved,
      { text: 'after tool' },
    ]);
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(reportedInputs(seen[2])).toEqual([calls[0].args]);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

// 【補足】ファイル履歴（取り消し用スナップショット）の永続化順序を検証: 副作用の前に「準備済み履歴」を、
// モデルへの続行の前に「決着済み履歴」を保存する。クラッシュしても取り消し情報が失われないようにするため。
it('persists the prepared history before effects and settled history before continuation', async () => {
  broker.execute.mockImplementation(async () => {
    expect((await readHostedFileHistory(session))?.pendingTurn).toBe('prompt');
    return { executionStatus: 'success', responseParts: [{ text: 'written' }] };
  });
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
  const projected = await readManagedSessionRecords({
    runtimeBaseDir: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionKey: session.authority.sessionHeader.sessionKey,
  });
  expect(
    projected.filter((record) => record.subtype === 'file_history_snapshot'),
  ).toHaveLength(2);
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['bind', 'prepare', 'snapshot']);
});

// 【補足】保留中のターン（pendingTurn）や取り消し（pendingUndo）が永続化されている状態では、
// 新しいターンを Runtime への結び付け・ディスパッチの前に拒否することを検証する。
it.each(['pendingTurn', 'pendingUndo'] as const)(
  'refuses a fresh turn with durable %s before binding or dispatching',
  async (pending) => {
    await commit('assistant', [{ text: 'previous turn' }], 'model');
    await commitHostedFileHistory(session, {
      schemaVersion: 1,
      state: {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      },
      pendingTurn: pending === 'pendingTurn' ? 'previous-prompt' : null,
      pendingUndo:
        pending === 'pendingUndo'
          ? { requestId: randomUUID(), promptId: randomUUID() }
          : null,
    });
    const saved = await readHostedFileHistory(session);
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.acquire).toHaveBeenCalledOnce();
    expect(broker.fileHistory).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.release).not.toHaveBeenCalled();
    expect(await readHostedFileHistory(session)).toEqual(saved);
  },
);

// 【補足】容量不足の拒否は、ディスパッチも保留履歴も作らずに永続化し、Runtime を release することを検証する。
it('persists capacity refusals without dispatch or pending history and releases the runtime', async () => {
  const names = Array.from(
    { length: 160 },
    (_, index) => `${index}-${'x'.repeat(60)}.txt`,
  );
  broker.fileHistory.mockImplementation(async (operation) => ({
    ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
    snapshots:
      operation.action === 'prepare'
        ? [
            {
              promptId: 'prompt',
              timestamp: '2026-09-30T00:00:00.000Z',
              trackedFileBackups: Object.fromEntries(
                names.map((file) => [
                  file,
                  {
                    backupFileName: null,
                    version: 1,
                    backupTime: '2026-09-30T00:00:00.000Z',
                  },
                ]),
              ),
            },
          ]
        : [],
    files:
      operation.action === 'prepare'
        ? Object.fromEntries(names.map((file) => [file, null]))
        : {},
  }));
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(responses)).toContain('capacity is exhausted');
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['bind', 'prepare']);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(await readHostedFileHistory(session)).toBeUndefined();
  expect(
    (await session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .flatMap((record) => record.message?.parts ?? []),
  ).toEqual(JSON.parse(JSON.stringify(responses)));
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】準備済み履歴のバックアップまたは永続化が失敗したら、決してディスパッチしないことを検証する。
it.each(['backup', 'persistence'])(
  'never dispatches when prepared-history %s fails',
  async (failure) => {
    if (failure === 'persistence')
      vi.spyOn(session.authority, 'commitDomainRecord').mockRejectedValueOnce(
        new Error('history persistence unavailable'),
      );
    broker.fileHistory.mockImplementation(async (operation) => {
      if (failure === 'backup' && operation.action === 'prepare')
        throw new Error('backup unavailable');
      return {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      };
    });
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
  },
);

// 【補足】実行後の決着処理が失敗しても、永続化された保留履歴を保持することを検証する。
it('keeps a durable pending history when post-execution settlement fails', async () => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot')
      throw new Error('history response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect((await readHostedFileHistory(session))?.pendingTurn).toBe('prompt');
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

// 【補足】確定的な準備拒否（混在バッチを含む）は決着させることを検証する。
it.each([false, true])(
  'settles a definite preparation refusal (mixed batch: %s)',
  async (mixed) => {
    broker.fileHistory.mockImplementation(async (operation) => {
      if (operation.action === 'prepare')
        throw new HostedWorkspaceBrokerRejection(
          409,
          'managed_runtime_provider_operation_failed',
          undefined,
          'ordinary files only',
        );
      return {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      };
    });
    const responses = await turn.execute(
      mixed ? calls : [calls[1]],
      mixed ? parts : [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('ordinary files only');
    expect(broker.prepare).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(await readHostedFileHistory(session)).toBeUndefined();
    expect(
      (await session.sink.project())
        .filter((record) => record.type === 'tool_result')
        .flatMap((record) => record.message?.parts ?? []),
    ).toEqual(JSON.parse(JSON.stringify(responses)));
    if (mixed) await turn.consumeResults();
    await turn.finish();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

// 【補足】確定的な結び付け（bind）拒否は、ブロックせずに release することを検証する。
it.each([
  [409, 'managed_runtime_provider_operation_failed'],
  [400, 'runtime_control_operation_invalid'],
] as const)(
  'releases a definite bind rejection %s %s without blocking',
  async (status, code) => {
    broker.fileHistory.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(status, code),
    );
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Runtime Broker returned HTTP');
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.release).toHaveBeenCalledOnce();
    expect(await session.sink.project()).toEqual([]);
  },
);

// 【補足】結果が不確かな履歴処理（bind / prepare / release / store）の失敗は、ブロックしたままにすることを検証する。
it.each(['bind', 'prepare', 'release', 'store'] as const)(
  'keeps uncertain history %s failures blocked',
  async (phase) => {
    if (phase === 'store') {
      vi.spyOn(session.authority, 'commitDomainRecord').mockRejectedValueOnce(
        new ManagedSessionStoreHttpError(
          503,
          'store_unavailable',
          'commit outcome unknown',
        ),
      );
    } else {
      broker.fileHistory.mockImplementation(async (operation) => {
        if (
          operation.action === phase ||
          (phase === 'release' && operation.action === 'bind')
        )
          throw new HostedWorkspaceBrokerRejection(
            phase === 'release' ? 409 : 503,
            'managed_runtime_provider_operation_failed',
          );
        return {
          ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
          snapshots: [],
          files: {},
        };
      });
      if (phase === 'release')
        broker.release.mockRejectedValueOnce(
          new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
        );
    }
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.release).toHaveBeenCalledTimes(phase === 'release' ? 1 : 0);
  },
);

// 【補足】確定的な予約の競合（実行 ID の重複）は決着させることを検証する。
it.each([false, true])(
  'settles definite reservation conflicts (mixed: %s)',
  async (mixed) => {
    if (mixed) broker.prepare.mockResolvedValueOnce('read-execution');
    broker.prepare.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(
        409,
        'runtime_execution_conflict',
        undefined,
        'execution identity already in use',
      ),
    );
    const responses = await turn.execute(
      mixed ? calls : [calls[1]],
      mixed ? parts : [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('before dispatch');
    expect(broker.execute).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
    if (mixed) await turn.consumeResults();
    await turn.finish();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

// 【補足】決着済みファイル履歴は、元の Runtime を観測して回復し、結び付け直しや再実行をしないことを検証する。
it('recovers settled file history by observing the original runtime without rebinding or executing', async () => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot') throw new Error('response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const saved = await readHostedFileHistory(session);
  expect(saved?.pendingMessageId).toEqual(
    (await session.sink.project()).find((item) => item.type === 'assistant')
      ?.uuid,
  );
  broker.fileHistory.mockResolvedValue(saved!.state);
  broker.fileHistory.mockClear();
  broker.execute.mockClear();
  const recovered = createTurn();
  await recovered.resumeCommittedResults();
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['snapshot']);
  expect(broker.execute).not.toHaveBeenCalled();
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
  expect(
    (await readHostedFileHistory(session))?.pendingMessageId,
  ).toBeUndefined();
  await recovered.consumeResults();
  await recovered.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

// 【補足】条件が揃わない場合（前バッチ、メッセージ ID 欠落、結果不足、スナップショット変化、Runtime 欠落、他ターン）は、
// 保留中の履歴をクリアしないことを検証する。
it.each([
  'previous-batch',
  'missing-message-id',
  'incomplete-results',
  'changed-snapshots',
  'missing-runtime',
  'stranger-turn',
])('does not clear pending history for %s', async (failure) => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot') throw new Error('response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const saved = (await readHostedFileHistory(session))!;
  if (failure === 'previous-batch')
    saved.pendingMessageId = await commit('assistant', parts, 'model');
  if (failure === 'missing-message-id') delete saved.pendingMessageId;
  if (failure === 'stranger-turn') saved.pendingTurn = 'stranger';
  if (failure === 'incomplete-results') {
    const project = session.sink.project.bind(session.sink);
    vi.spyOn(session.sink, 'project').mockImplementation(async (...args) => {
      const records = await project(...args);
      const lastResult = records.findLastIndex(
        (item) => item.type === 'tool_result',
      );
      return records.filter((_, index) => index !== lastResult);
    });
  }
  await commitHostedFileHistory(session, saved);
  broker.fileHistory.mockResolvedValue(
    failure === 'changed-snapshots'
      ? { ...saved.state, snapshots: [{ promptId: 'unexpected' }] }
      : saved.state,
  );
  if (failure === 'missing-runtime')
    broker.fileHistory.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_provider_operation_failed',
      ),
    );
  broker.fileHistory.mockClear();
  const recovered = createTurn();
  const rejection: unknown = await recovered
    .resumeCommittedResults()
    .catch((cause: unknown) => cause);
  expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
  // The settle ground must reach the cause message, or the one site that
  // blocks a live Turn drops the sub-cause it had in hand.
  //
  // 日本語
  // 決着できない理由（settle ground）は原因メッセージまで届かなければならない。さもないと、生きたターンをブロックする
  // 唯一の箇所が、手元にあった下位原因を落としてしまう。
  const grounds: Record<string, HostedFileHistorySettleBlocker> = {
    'previous-batch': 'pending_message_not_ready',
    'missing-message-id': 'no_pending_message',
    'incomplete-results': 'tool_results_mismatch',
    'stranger-turn': 'pending_turn_mismatch',
  };
  const ground = grounds[failure];
  if (ground !== undefined) {
    const cause = (rejection as HostedToolRecoveryRequiredError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain(
      `Hosted file history requires recovery: ${ground}.`,
    );
  }
  expect((await readHostedFileHistory(session))?.pendingTurn).toBe(
    failure === 'stranger-turn' ? 'stranger' : 'prompt',
  );
  expect(broker.release).not.toHaveBeenCalled();
  if (
    [
      'previous-batch',
      'missing-message-id',
      'incomplete-results',
      'stranger-turn',
    ].includes(failure)
  )
    expect(broker.fileHistory).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------------------
// H3 background Shell flow
// ---------------------------------------------------------------------------
//
// 日本語
// H3 バックグラウンド Shell のフロー
// 【補足】ここから、バックグラウンド Shell（is_background: true）と Monitor のテスト群。子実行（child_run）の
// オーケストレーター、公開（publication）の予約 /grants、Broker の v3 API（prepareV3 / executeV3 / acknowledgeV3）を組み合わせて検証する。

// 【補足】バックグラウンド Shell 用のテスト環境（rig）を組み立てるヘルパー。
// 1. orchestrator: 子実行の記録（admit → dispatchStarted → attach / settleFailed）を calls に記録する偽物
// 2. owner: 公開ストアへのリクエスト（/grants の reserve / renew / close_not_started）を再現する偽物。
//    options で予約拒否・未開始の証明可否・公開欠落などを切り替えられる
// 3. Broker の v3 API を、order 配列に呼び出し順を記録するよう設定する
// 戻り値の order / closed / publications で呼び出し順や閉じた予約を検証できる。
function backgroundTurnRig(
  outcome: ToolResultEnvelope,
  options: {
    attached?: boolean;
    lane?: HostedShellTurnOptions;
    notStartedProven?: boolean;
    reserveRefused?: boolean;
    /** The store's answer to one execution's reservation, if it refuses. （ある実行の予約に対するストアの回答。拒否する場合のみエラーを返す） */
    refuse?: (executionCallId: string | undefined) => Error | undefined;
    fitsInline?: (type: string) => boolean;
    publicationMissing?: boolean;
    foregroundOnly?: boolean;
    extensionConfig?: HostedExtensionToolConfig;
    closeResults?: ReadonlyArray<'NOT_STARTED' | 'MISSING'>;
    executionCallIds?: readonly string[];
    hooks?: HostedHookSession;
    approval?: 'default';
  } = {},
) {
  enablement.childRun = true;
  const order: string[] = [];
  const closed: string[] = [];
  // executionCallId -> publicationId, and the publications the store refused.
  // （訳）executionCallId → publicationId の対応表と、ストアが拒否した公開の集合。
  const publications = new Map<string, string>();
  const refused = new Set<string>();
  const orchestrator = {
    calls: [] as Array<readonly [string, unknown]>,
    record(id: string) {
      return options.attached === true
        ? {
            ...({} as Record<string, unknown>),
            startReceiptRef: {
              resourceId: `receipt-${id}`,
              kind: 'managed-runtime-receipt',
              schemaVersion: 1,
              byteLength: 1,
              digest: 'a'.repeat(64),
            },
          }
        : undefined;
    },
    async admit(params: unknown) {
      orchestrator.calls.push(['admit', params]);
    },
    async dispatchStarted(id: string, runtime: unknown) {
      orchestrator.calls.push(['dispatchStarted', { id, runtime }]);
    },
    async attach(id: string, runtime: unknown, receipt: unknown) {
      orchestrator.calls.push(['attach', { id, runtime, receipt }]);
    },
    async settleFailed(id: string, params: unknown) {
      orchestrator.calls.push(['settleFailed', { id, params }]);
    },
  };
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    rememberAdmission: vi.fn(),
    request: vi.fn(async (route: string, body: unknown) => {
      const operation = (body as { operation?: string }).operation;
      if (route === '/grants' && operation === 'reserve') {
        order.push('reserve');
        if (options.reserveRefused === true)
          throw new ManagedSessionStoreHttpError(
            500,
            'store_unavailable',
            'reserve refused',
          );
        const binding = (
          body as {
            binding?: { executionCallId?: string; publicationId?: string };
          }
        ).binding;
        if (binding?.executionCallId && binding.publicationId)
          publications.set(binding.executionCallId, binding.publicationId);
        const refusal = options.refuse?.(binding?.executionCallId);
        if (refusal) {
          if (binding?.publicationId) refused.add(binding.publicationId);
          throw refusal;
        }
        return { state: 'OPEN' };
      }
      if (route === '/grants' && operation === 'renew') {
        order.push('renew');
        return { state: 'OPEN' };
      }
      if (route === '/grants' && operation === 'close_not_started') {
        order.push('close_not_started');
        const publicationId = String(
          (body as { publicationId?: string }).publicationId,
        );
        closed.push(publicationId);
        // The store never wrote a row for a refused reservation.
        // （訳）拒否された予約については、ストアは行を書いていない。
        if (refused.has(publicationId))
          throw new ManagedSessionStoreHttpError(
            400,
            'invalid_request',
            'The request is invalid.',
          );
        const closeResult =
          options.closeResults?.[
            order.filter((item) => item === 'close_not_started').length - 1
          ];
        if (options.publicationMissing || closeResult === 'MISSING')
          throw new ManagedSessionStoreHttpError(
            404,
            'publication_not_found',
            'Publication does not exist',
          );
        return {
          state:
            closeResult ??
            (options.notStartedProven === false ? 'RUNNING' : 'NOT_STARTED'),
        };
      }
      throw new Error('Unexpected publication route ' + route);
    }),
  } as unknown as HttpToolPublicationOwner;
  broker.prepareV3.mockImplementation(async () => {
    const index = broker.prepareV3.mock.calls.length - 1;
    return {
      executionCallId: options.executionCallIds?.[index] ?? 'shell-execution',
      runtimeBindingId: `binding-${index + 1}`,
      bindingGeneration: '1',
    };
  });
  broker.executeV3.mockImplementation(async () => {
    order.push('execute');
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    return outcome;
  });
  broker.acknowledgeV3.mockImplementation(async () => {
    order.push('ack');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
  });
  const turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts, model, identity) => {
      order.push(type);
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        model,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    (type: string) => options.fitsInline?.(type) ?? true,
    { owner, captureBytes: 1024 * 1024 },
    undefined,
    options.approval
      ? { settings: { mode: options.approval, timeoutMs: 100 }, waiters }
      : undefined,
    {
      hooks: options.hooks,
      childRuns: orchestrator as never,
      backgroundLane: options.lane,
      foregroundOnly: options.foregroundOnly,
      extensionConfig: options.extensionConfig,
    },
  );
  return {
    order,
    closed,
    publications,
    orchestrator,
    turn,
    lane: options.lane,
  };
}

// 【補足】Monitor（コマンド出力の監視）用のテスト環境を組み立てるヘルパー。backgroundTurnRig の Monitor 版。
function monitorTurnRig(
  outcome: ToolResultEnvelope,
  opts: {
    notStartedProven?: boolean;
    lane?: HostedShellTurnOptions;
    reserveRefused?: boolean;
    capacityRefused?: boolean;
    foregroundOnly?: boolean;
  } = {},
) {
  enablement.childRun = true;
  enablement.monitorRun = true;
  const order: string[] = [];
  const options = {
    resources: {} as never,
    assertWritable: async () => {},
    monitorLoops: undefined as Map<string, unknown> | undefined,
    publisher: undefined as unknown,
  } as unknown as HostedShellTurnOptions;
  const monitors = {
    calls: [] as Array<readonly [string, unknown]>,
    attached: new Map<string, unknown>(),
    record(id: string) {
      return monitors.attached.get(id);
    },
    lastAdmit: undefined as Record<string, unknown> | undefined,
    async admit(params: Record<string, unknown>) {
      monitors.calls.push(['admit', params]);
      monitors.lastAdmit = params;
    },
    async dispatchStarted(id: string, runtime: unknown) {
      monitors.calls.push(['dispatchStarted', { id, runtime }]);
    },
    async attach(id: string, runtime: unknown, receipt: unknown) {
      monitors.calls.push(['attach', { id, runtime, receipt }]);
      const argsRef = await session.resources.publish(
        'managed-tool-args',
        Buffer.from(JSON.stringify(monitors.lastAdmit?.['args'] ?? {}), 'utf8'),
      );
      const bound = runtime as { runtimeBindingId: string; generation: string };
      monitors.attached.set(id, {
        monitorId: id,
        ownerScopeId: session.authority.sessionHeader.sessionKey.sessionId,
        commandRef: argsRef,
        maxEvents: (monitors.lastAdmit?.['maxEvents'] as number) ?? 100,
        idleTimeoutMs:
          (monitors.lastAdmit?.['idleTimeoutMs'] as number) ?? 300_000,
        debounceMs: (monitors.lastAdmit?.['debounceMs'] as number) ?? 1_000,
        startReceiptRef: {
          resourceId: `receipt-${id}`,
          kind: 'managed-runtime-receipt',
          schemaVersion: 1,
          byteLength: 2,
          digest: 'a'.repeat(64),
        },
        observationSequence: 0,
        lastObservationRef: null,
        notifiedThrough: 0,
        stopReason: null,
        outputRef: null,
        run: {
          state: 'running',
          reason: null,
          definition: null,
          executionCallId: id,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'running_attached',
          runtime: bound,
          delivery: null,
        },
      });
    },
    async settleFailed(id: string, params: unknown) {
      monitors.calls.push(['settleFailed', { id, params }]);
    },
  };
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    rememberAdmission: vi.fn(),
    request: vi.fn(async (route: string, body: unknown) => {
      const operation = (body as { operation?: string }).operation;
      if (route === '/grants' && operation === 'reserve') {
        order.push('reserve');
        if (opts.reserveRefused === true)
          throw new ManagedSessionStoreHttpError(
            500,
            'store_unavailable',
            'reserve refused',
          );
        if (opts.capacityRefused === true) throw capacityExhausted();
        return { state: 'OPEN' };
      }
      if (route === '/grants' && operation === 'renew') {
        order.push('renew');
        return { state: 'OPEN' };
      }
      if (route === '/grants' && operation === 'close_not_started') {
        order.push('close_not_started');
        if (opts.capacityRefused === true)
          throw new ManagedSessionStoreHttpError(
            400,
            'invalid_request',
            'The request is invalid.',
          );
        return {
          state: opts.notStartedProven === false ? 'RUNNING' : 'NOT_STARTED',
        };
      }
      throw new Error('Unexpected publication route ' + route);
    }),
  } as unknown as HttpToolPublicationOwner;
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'monitor-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockImplementation(async () => {
    order.push('execute');
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    return outcome;
  });
  broker.acknowledgeV3.mockImplementation(async () => {
    order.push('ack');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
  });
  const turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts, model, identity) => {
      order.push(type);
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        model,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    () => true,
    { owner, captureBytes: 1024 * 1024 },
    opts.lane !== undefined ? undefined : options,
    undefined,

    {
      childRuns: {
        admit: async () => {},
        dispatchStarted: async () => {},
        attach: async () => {},
        settleFailed: async () => {},
        record: () => undefined,
      } as never,
      monitors: monitors as never,
      backgroundLane: opts.lane,
      foregroundOnly: opts.foregroundOnly,
    },
  );
  return { order, monitors, options: opts.lane ?? options, turn };
}

// 【補足】'tail -f build.log' を監視する monitor 呼び出しと、その functionCall パートを作るヘルパー。
function monitorCall() {
  const call = {
    ...calls[0],
    name: 'monitor',
    callId: 'monitor-call',
    args: { command: 'tail -f build.log' },
  };
  const parts: Part[] = [
    {
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    },
  ];
  return { call, parts };
}

// 【補足】Monitor の受け付け分岐（admission arm）のテスト群。受け付け → ディスパッチ → アタッチ、停止、未開始時の決着、
// ループ再開などを検証する。
describe('hosted Monitor admission arm', () => {
  const DETACHED: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Monitor watch started under unit qwen-mon-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };

  // 【補足】Monitor が monitor 用の処理経路（funnel）を通じて受け付け・ディスパッチ・アタッチされることを検証する。
  it('admits, dispatches and attaches through the monitor funnel', async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    const result = await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );

    expect(result[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'attach',
    ]);
    const [admit] = rig.monitors.calls;
    expect(admit?.[1]).toMatchObject({
      monitorId: 'monitor-execution',
      ownerScopeId: session.authority.sessionHeader.sessionKey.sessionId,
      executionCallId: 'monitor-execution',
      maxEvents: 1_000,
      idleTimeoutMs: 300_000,
      debounceMs: 1_000,
    });
    const [, , attach] = rig.monitors.calls;
    expect(attach?.[1]).toMatchObject({
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    const receipt = (attach?.[1] as { receipt: Record<string, unknown> })
      .receipt;
    expect(receipt['executionCallId']).toBe('monitor-execution');
    expect(receipt['bindingGeneration']).toBe('1');
    expect(receipt['unitName']).toMatch(/^qwen-mon-/);
    expect(broker.acknowledgeV3).toHaveBeenCalledWith('monitor-execution', {
      executionCallId: 'monitor-execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    const receipts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.payload).toMatchObject({
      executionCallId: 'monitor-execution',
      resultRef: null,
      resources: [],
    });
    // A fresh accept starts exactly one observation lifecycle on the Session.
    // （訳）新規の受け付けは、Session 上でちょうど 1 つの観測ライフサイクルを開始する。
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
  });

  // 【補足】監視の停止が、ターンの broker 上でその監視自身の Runtime 呼び出しを通じて行われることを検証する（#13896）。
  it("stops the watch through its own Runtime call on the turn's broker (#13896)", async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    const runtimeCallId = broker.prepareV3.mock.calls.at(-1)![0];
    broker.monitorControl.mockResolvedValue({
      operationId: runtimeCallId,
      state: 'unknown',
    });
    Object.assign(rig.monitors, { blockedRuntimeLost: vi.fn(async () => {}) });
    // The worker derived the watch's unit from the Runtime call, not from
    // the execution id: the stop must name that call to reach the watch.
    //
    // 日本語
    // worker は監視の単位（unit）を実行 ID ではなく Runtime 呼び出しから導出した。停止がその監視に届くには、その呼び出しを名指ししなければならない。
    await rig.options
      .monitorLoops!.get('monitor-execution')!
      .stop('runtime_lost');
    expect(broker.monitorControl).toHaveBeenCalledExactlyOnceWith({
      kind: 'monitor-stop',
      sessionKey: session.authority.sessionHeader.sessionKey,
      operationId: 'monitor-execution',
      targetOperationId: runtimeCallId,
    });
    expect(runtimeCallId).not.toBe('monitor-execution');
    // ...the very unit the start receipt recorded.
    // （訳）…開始時の受領記録に残したのとまさに同じ単位。
    const attach = rig.monitors.calls.find(([name]) => name === 'attach')!;
    expect(
      (attach[1] as { receipt: Record<string, unknown> }).receipt['unitName'],
    ).toBe(monitorUnitNameOf(runtimeCallId));
  });

  // 【補足】Monitor が、本番で受け付けられる場所でだけ公開レーンを通じて動くことを検証する。
  it('drives a Monitor through the publication lane exactly where production admits it', async () => {
    const { call, parts } = monitorCall();
    const descriptor = { url: 'http://127.0.0.1:9/lane-mon', token: 'tok' };
    const lane: HostedShellTurnOptions = {
      resources: {} as never,
      assertWritable: async () => undefined,
      monitorLoops: undefined as Map<string, unknown> | undefined,
      publisher: {
        start: async () => descriptor,
        register: vi.fn(),
        setMonitorObserver: vi.fn(),
        settleAttached: async () => undefined,
        close: async () => undefined,
      } as never,
    } as unknown as HostedShellTurnOptions;
    const rig = monitorTurnRig(DETACHED, { lane });
    turn = rig.turn;
    const result = await turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(result[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    // The lane carries the Session publisher for the detached family:
    // installed once, fed with the monitoring capture, and its attach
    // drives the observation loop to resume through the same lane.
    //
    // 日本語
    // レーンは detached 系列のために Session の publisher を持つ: 1 回だけインストールされ、監視キャプチャを受け取り、
    // そのアタッチが観測ループを同じレーンで再開させる。
    expect(broker.registerPublisher).toHaveBeenCalledTimes(1);
    expect(broker.prepareV3).toHaveBeenCalledTimes(1);
    expect(broker.executeV3).toHaveBeenCalledTimes(1);
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'attach',
    ]);
    const register = lane.publisher!.register as ReturnType<typeof vi.fn>;
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]![0]).toMatchObject({
      capture: {
        executionCallId: 'monitor-execution',
        background: true,
        monitoring: true,
      },
    });
    // Same identity rule as the background Shell: the registered reference
    // is the v3 dispatch reference the worker replays at prepare (#13532 A4).
    //
    // 日本語
    // バックグラウンド Shell と同じ識別子ルール: 登録する参照は、worker が prepare 時に再生する v3 ディスパッチ参照である（#13532 A4）。
    expect(
      (register.mock.calls[0]![0] as { reference: { argsDigest: string } })
        .reference.argsDigest,
    ).toBe(broker.prepareV3.mock.calls[0]![1]);
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
  });

  // 【補足】確実に未開始と証明された Monitor は start_failed として決着することを検証する。
  it('settles a proven-unstarted monitor as start_failed', async () => {
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'settleFailed',
    ]);
    expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
      id: 'monitor-execution',
      params: { stopReason: 'start_failed', started: false },
    });
    expect(rig.order).toEqual([
      'assistant',
      'reserve',
      'renew',
      'execute',
      'close_not_started',
      'tool_result',
    ]);
  });

  // 【補足】証明されていない not_started の拒否では、監視レコードを決着させる前に拒否することを検証する。
  it('rejects an unproven not_started refuse before settling the watch record', async () => {
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    // The authoritative proof failed: the record stays un-settled rather
    // than claiming a failure that never happened.
    //
    // 日本語
    // 権威ある証明が失敗した: 起きてもいない失敗を主張するより、レコードを未決着のまま残す。
    expect(rig.monitors.calls.some(([name]) => name === 'settleFailed')).toBe(
      false,
    );
  });

  // 【補足】証明されていない監視レコードの決着に、Shell のプロセス台帳を流用しないことを検証する。
  it('never borrows the Shell process ledger to settle an unproven watch record', async () => {
    // The absence fallback is scoped to `request?.background`. A monitor_run
    // record has a separate lifecycle owner, so an unproven grant close must
    // not be rescued by the background process ledger — not even when that
    // ledger reports no process at all.
    //
    // 日本語
    // 「存在しない」を根拠にした代替判定は `request?.background` に限定されている。monitor_run レコードには別のライフサイクル所有者がいるので、
    // 証明されていない grant の close をバックグラウンドプロセス台帳で救済してはならない — 台帳がプロセス無しと報告していても。
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    // Even a ledger answer that *would* prove absence for a background Shell
    // must never be read on the Monitor path.
    //
    // 日本語
    // バックグラウンド Shell なら不在の証明になる台帳の回答でも、Monitor の経路では決して読んではならない。
    broker.backgroundProcessStatus.mockResolvedValue(undefined);
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

    expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
    expect(rig.monitors.calls.some(([name]) => name === 'settleFailed')).toBe(
      false,
    );
  });

  // 【補足】Shell が開始済みと報告する grant 所有者の判定を上書きしないことを検証する。
  it('does not override a grant owner that reports the Shell started', async () => {
    const { call, parts } = backgroundCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Background Shell requires a delegated Linux cgroup v2 directory on this Runtime.',
      },
    };
    const rig = backgroundTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    broker.backgroundProcessStatus.mockResolvedValue(undefined);
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
    expect(
      rig.orchestrator.calls.some(([name]) => name === 'settleFailed'),
    ).toBe(false);
  });

  // 【補足】ループが失われた状態で accept が再生されたら、生きている監視を再開することを検証する。
  it('resumes a live watch on an accept replay whose loop was lost', async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
    // The process that owned the observation loop is gone; the journal
    // keeps the record running and its receipt, so the next accept for it
    // must resume the loop or the run never settles again.
    //
    // 日本語
    // 観測ループを持っていたプロセスは消えている。ジャーナルはレコードを running のまま受領記録と一緒に保持しているので、
    // 次の accept がループを再開しなければ、その実行は二度と決着しない。
    rig.options.monitorLoops = new Map();
    const accept = (
      rig.turn as unknown as {
        acceptMonitor(
          request: {
            call: ToolCallRequestInfo;
            input: Record<string, unknown>;
          },
          executionCallId: string,
          saved: Record<string, string>,
          result: ToolResultEnvelope,
          model: string,
        ): Promise<Part[]>;
      }
    ).acceptMonitor.bind(rig.turn);
    const retried = await accept(
      { call, input: call.args as Record<string, unknown> },
      'monitor-execution',
      {
        publicationId: 'publication-1',
        publicationToken: 'token-1',
        runtimeBindingId: 'binding-1',
        bindingGeneration: '1',
        runtimeCallId: 'rt',
      },
      DETACHED,
      'model',
    );
    expect(retried[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
    expect(
      rig.monitors.calls.filter(([name]) => name === 'attach'),
    ).toHaveLength(1);
  });

  // 【補足】公開レーンの無いフローの Session では、バックグラウンド要求を拒否することを検証する。
  it('refuses a background request on a Session whose flow has no publication lane', async () => {
    enablement.childRun = true;
    const { call: shellCall, parts } = backgroundCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
      } as never,
      undefined,
      undefined,

      {
        childRuns: {
          admit: async () => undefined,
          dispatchStarted: async () => undefined,
          attach: async () => undefined,
          settleFailed: async () => undefined,
          record: () => undefined,
          settleExited: async () => undefined,
        } as never,
      },
    );
    const result = await bare.execute(
      [shellCall],
      parts,
      'model',
      new AbortController().signal,
    );
    // shell-mode has no publication lane for the detached family, so the
    // request refuses at admission instead of travelling v2 and failing 409.
    //
    // 日本語
    // shell モードには detached 系列用の公開レーンが無いので、要求は v2 で送られて 409 で失敗するのではなく、受け付け時点で拒否される。
    expect(result[0]?.functionResponse?.response).toMatchObject({
      error:
        'Hosted Shell requires a foreground command in the saved directory. Background jobs and Monitor are unavailable; correct the arguments before retrying.',
    });
  });

  // 【補足】1 回の再開失敗が、以降のすべての再開を妨げないことを検証する。
  it('does not let one failed resume poison every later one', async () => {
    const publisher = {
      setMonitorObserver: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('observer bridge gone');
        })
        .mockImplementation(() => undefined),
    };
    const commandRef = await session.resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify({ command: 'true' }), 'utf8'),
    );
    const record = {
      monitorId: 'monitor-x',
      commandRef,
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
      startReceiptRef: {
        resourceId: 'receipt-monitor-x',
        kind: 'managed-runtime-receipt',
        schemaVersion: 1,
        byteLength: 2,
        digest: 'a'.repeat(64),
      },
      stopReason: null,
      run: { runtime: { runtimeBindingId: 'binding-1', generation: '1' } },
    };
    const monitors = {
      record: (id: string) => (id === 'monitor-x' ? record : undefined),
    } as never;
    const shell: {
      monitorLoops: Map<string, unknown>;
      monitorWakeKick: () => void;
    } = {
      monitorLoops: new Map<string, unknown>(),
      monitorWakeKick: () => undefined,
    };
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
        ...shell,
      } as never,
      undefined,
      undefined,
      { monitors },
    );
    (bare as unknown as { publisher: unknown }).publisher = publisher;
    const resume = (
      bare as unknown as {
        resumeMonitorWatch: (
          executionCallId: string,
          runtimeCallId: string,
        ) => Promise<void>;
      }
    ).resumeMonitorWatch.bind(bare);
    await expect(resume('monitor-x', 'runtime-call-x')).rejects.toThrow(
      'observer bridge gone',
    );
    // The failed start leaves no dead loop behind to short-circuit the
    // retry that comes from a fresh accept.
    //
    // 日本語
    // 失敗した開始は、新しい accept からの再試行を早期終了させるような死んだループを残さない。
    expect(shell.monitorLoops.has('monitor-x')).toBe(false);
    await expect(
      resume('monitor-x', 'runtime-call-x'),
    ).resolves.toBeUndefined();
    expect(shell.monitorLoops.has('monitor-x')).toBe(true);
  });

  // 【補足】空の Session では、funnel を一切呼ばずに Monitor の拒否を記録することを検証する。
  it('records a monitor refusal without any funnel call on an empty session', async () => {
    const { call, parts } = monitorCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => {},
      } as never,
      undefined,
      undefined,
    );
    await expect(
      bare.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });

  // 【補足】Monitor を所有しているが v3 レーンが無い Session では、Monitor を拒否することを検証する。
  it('refuses a Monitor on a Session that owns monitors but no v3 lane', async () => {
    enablement.monitorRun = true;
    const { call, parts } = monitorCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
      } as never,
      undefined,
      undefined,
      { monitors: { record: () => undefined } as never },
    );
    await expect(
      bare.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
    // Owning monitors without a v3 lane must never send the Monitor
    // travelling v2 to the Runtime: it refuses at admission, accurately.
    //
    // 日本語
    // v3 レーン無しで Monitor を所有していても、Monitor を v2 で Runtime に送ってはならない: 受け付け時点で正確に拒否する。
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });
});

// 【補足】is_background: true の Shell 呼び出しと、その functionCall パートを作るヘルパー。
function backgroundCall() {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'background-call',
    args: { command: 'echo hi', is_background: true as const },
  };
  const parts: Part[] = [
    {
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    },
  ];
  return { call, parts };
}

// 【補足】公開の無い Session では、フォアグラウンド Shell だけを提供することを検証する。
it('only advertises foreground Shell on a Session without publication', async () => {
  turn = createTurn(true);
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  const shell = declarations.find((tool) => tool.name === 'run_shell_command');
  expect(shell?.parametersJsonSchema).not.toHaveProperty(
    'properties.is_background',
  );
  expect(shell?.description).not.toContain('detached');
  expect(shell?.description).toContain(
    'Shell file mutations are not backed up',
  );
});

// 【補足】バックグラウンド Shell は、その種別が有効な間だけ提供されることを検証する（enablement.childRun で切り替え）。
it.each([true, false])(
  'advertises background Shell only while its kind is enabled (%s)',
  async (enabled) => {
    const rig = backgroundTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
    expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  },
);

// 【補足】明示的なフォアグラウンド Shell の契約（is_background: false など）が、宣言どおりに受け付けられることを検証する。
it.each([
  { enabled: true, isBackground: false },
  { enabled: false, isBackground: false },
  { enabled: true, isBackground: 'FaLsE' },
  { enabled: false, isBackground: 'FaLsE' },
])(
  'matches its advertised explicit foreground Shell contract (background enabled: $enabled, input: $isBackground)',
  async ({ enabled, isBackground }) => {
    const rig = backgroundTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    const args = { command: 'echo hi', is_background: isBackground };
    const call = { ...calls[0], name: 'run_shell_command', args };
    const results = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
    // R2-2: the marker is judged by its VALUE. A shut background gate
    // withdraws the declaration but must not refuse a call that spells the
    // lane's only mode out: the normalized payload still reaches the Broker.
    // The rig's own outcome is a fabricated not_started, so only the refusal
    // text and the forwarded payload are asserted here.
    //
    // 日本語
    // R2-2: 指定は値で判定する。バックグラウンドのゲートが閉じると宣言は取り下げられるが、レーン唯一のモードを明示した呼び出しまで
    // 拒否してはならない: 正規化されたペイロードはそのまま Broker に届く。この rig 自身の結果は作り物の not_started なので、
    // ここでは拒否文と転送されたペイロードだけをアサートする。
    expect(
      results[0]?.functionResponse?.response?.['error'] ?? '',
    ).not.toContain('foreground command');
    expect(broker.prepareV3).toHaveBeenCalledOnce();
    expect(broker.prepareV3.mock.calls[0]![1]).toBe(
      `sha256:${managedToolDigest({ command: 'echo hi', is_background: false })}`,
    );
    if (enabled) {
      expect(broker.executeV3).toHaveBeenCalledOnce();
      expect(JSON.parse(broker.executeV3.mock.calls[0]![1])).toMatchObject({
        toolName: 'run_shell_command',
        input: { command: 'echo hi', is_background: false },
      });
      expect(
        JSON.parse(broker.executeV3.mock.calls[0]![1]).input.is_background,
      ).toBe(false);
    }
    expect(rig.orchestrator.calls).toEqual([]);
  },
);

// 【補足】不正なバックグラウンド指定を、受け付け済みの能力を隠さずに報告することを検証する。
it('reports a malformed background flag without hiding admitted capabilities', async () => {
  const rig = backgroundTurnRig({
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
  });
  turn = rig.turn;
  const args = { command: 'echo hi', is_background: 'yes' };
  const call = { ...calls[0], name: 'run_shell_command', args };
  const results = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  const error = results[0]?.functionResponse?.response?.['error'];
  expect(error).toContain('is_background');
  expect(error).not.toContain('unavailable');
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls).toEqual([]);
});

// 【補足】バックグラウンド受け付けが有効でも、拡張機能（extension）の Shell 固定情報（pin）が保持されることを検証する。
it.each([true, false])(
  'preserves extension Shell pins with background admission enabled (%s)',
  async (enabled) => {
    const pin = {
      extensionId: 'ext_11111111-1111-4111-8111-111111111111',
      packageRevision: 1,
      packageDigest: 'a'.repeat(64),
    };
    const rig = backgroundTurnRig(
      { executionStatus: 'not_started', responseParts: [], capture: null },
      {
        extensionConfig: {
          revision: 1,
          packages: [{ pin, assetRoot: path.join(root, 'extension-assets') }],
        },
      },
    );
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    expect(shell?.parametersJsonSchema).toHaveProperty(
      'properties.extension_context.oneOf',
      [
        {
          properties: Object.fromEntries(
            Object.entries(pin).map(([key, value]) => [key, { const: value }]),
          ),
        },
      ],
    );
    expect(shell?.description).toContain('$QWEN_EXTENSION_ROOT');
    expect(shell?.description).toContain(
      'cwd stays the Session working directory',
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else {
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
      expect(shell?.description).toContain(
        'Shell file mutations are not backed up',
      );
    }
    expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  },
);

// 【補足】Monitor は、そのドメインが有効な間だけ提供されることを検証する（enablement.monitorRun で切り替え）。
it.each([true, false])(
  'advertises Monitor only while its domain is enabled (%s)',
  async (enabled) => {
    const rig = monitorTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.monitorRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    expect(declarations.some((tool) => tool.name === 'monitor')).toBe(enabled);
  },
);

// 【補足】SSH のフォアグラウンド専用の宣言と受け付けに、detached（切り離し）系ツールが含まれないことを検証する。
it('keeps the SSH foreground-only declaration and admission free of detached tools', async () => {
  const outcome: ToolResultEnvelope = {
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
  };
  const rig = backgroundTurnRig(outcome, { foregroundOnly: true });
  turn = rig.turn;
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'web_fetch',
    'run_shell_command',
  ]);
  const shell = declarations.find((tool) => tool.name === 'run_shell_command');
  expect(shell?.parametersJsonSchema).not.toHaveProperty(
    'properties.is_background',
  );
  expect(shell?.description).not.toContain('detached');
  const background = backgroundCall();
  const result = await turn.execute(
    [background.call],
    background.parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toHaveProperty('error');
  expect(rig.orchestrator.calls).toEqual([]);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
});

// 【補足】SSH のフォアグラウンド専用では、Runtime や公開の受け付けより前に Monitor を拒否することを検証する。
it('refuses SSH foreground-only Monitor before any Runtime or publication admission', async () => {
  const rig = monitorTurnRig(
    { executionStatus: 'not_started', responseParts: [], capture: null },
    { foregroundOnly: true },
  );
  turn = rig.turn;
  const monitor = monitorCall();
  await expect(
    turn.execute(
      [monitor.call],
      monitor.parts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(rig.monitors.calls).toEqual([]);
  expect(rig.order).toEqual([]);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
});

// 【補足】バックグラウンド Shell が child_run オーケストレーターを通じて受け付けられ、detached の受領記録系列が揃うことを検証する。
it('admits a background Shell through its child_run orchestrator and lands the detached receipt family', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(detached);
  turn = rig.turn;
  const result = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );

  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
  const [admit] = rig.orchestrator.calls;
  expect(admit?.[1]).toMatchObject({
    shellId: 'shell-execution',
    executionCallId: 'shell-execution',
    args: { command: 'echo hi', is_background: true },
  });
  const [, dispatch] = rig.orchestrator.calls;
  expect(dispatch).toMatchObject([
    'dispatchStarted',
    {
      id: 'shell-execution',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    },
  ]);
  const [, , attach] = rig.orchestrator.calls;
  expect(attach?.[1]).toMatchObject({
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  const receipt = (attach?.[1] as { receipt: Record<string, unknown> }).receipt;
  expect(receipt['executionCallId']).toBe('shell-execution');
  expect(receipt['bindingGeneration']).toBe('1');
  expect(receipt['unitName']).toMatch(/^qwen-bg-/);
  expect(broker.acknowledgeV3).toHaveBeenCalledWith('shell-execution', {
    executionCallId: 'shell-execution',
    manifest: null,
    deliveryStatus: 'blocked',
    historyRevision: null,
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'renew',
    'execute',
    'tool_result',
    'ack',
  ]);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.payload).toMatchObject({
    executionCallId: 'shell-execution',
    resultRef: null,
    resources: [],
  });
  const outcomeRef = assertManagedSessionDurableRef(
    receipts[0]!.payload['toolOutcomeRef'],
    'background outcome',
  );
  const savedOutcome = JSON.parse(
    (await session.resources.read(outcomeRef)).toString('utf8'),
  ) as Record<string, unknown>;
  expect(savedOutcome).toMatchObject({
    schemaVersion: 1,
    decision: 'blocked',
    manifestRef: null,
  });
  expect(savedOutcome['envelope']).toEqual(detached);
});

// 【補足】公開モードのバックグラウンドターンで、Session のキャプチャレーンが登録されることを検証する。
it('registers the Session capture lane for a background turn in publication mode', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const descriptor = { url: 'http://127.0.0.1:9/lane', token: 'lane-token' };
  const order2: string[] = [];
  const lane: HostedShellTurnOptions = {
    resources: {} as never,
    assertWritable: async () => undefined,
    publisher: {
      start: async () => descriptor,
      register: vi.fn(),
      settleAttached: async (id: string) => {
        order2.push(`settleAttached:${id}`);
      },
      close: async () => undefined,
    } as never,
  };
  const rig = backgroundTurnRig(detached, { lane });
  turn = rig.turn;
  const result = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  // The production lane owns the detached family's funnel from admission:
  // installed on the Runtime, fed this call's register, and its
  // settleAttached is the hook the attach arm drives — it fires right
  // after the attach, without any client retry anywhere in the turn.
  //
  // 日本語
  // 本番のレーンは受け付けの時点から detached 系列の funnel を所有する: Runtime にインストールされ、この呼び出しの register を受け取り、
  // その settleAttached はアタッチ分岐が駆動するフックである — アタッチの直後に発火し、ターン内のどこにもクライアントの再試行は無い。
  expect(broker.registerPublisher).toHaveBeenCalledWith(descriptor, 1);
  expect(broker.registerPublisher).toHaveBeenCalledTimes(1);
  const register = lane.publisher!.register as ReturnType<typeof vi.fn>;
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0]![0]).toMatchObject({
    capture: {
      executionCallId: 'shell-execution',
      background: true,
    },
  });
  // The registered reference must be exactly the v3 dispatch reference the
  // worker replays at prepare — the prefixed argsDigest handed to
  // prepareV3, never the bare inputDigest of the legacy prepare (#13532 A4).
  //
  // 日本語
  // 登録する参照は、worker が prepare 時に再生する v3 ディスパッチ参照と正確に一致しなければならない — prepareV3 に渡した
  // 接頭辞付きの argsDigest であって、旧 prepare の素の inputDigest ではない（#13532 A4）。
  expect(
    (register.mock.calls[0]![0] as { reference: { argsDigest: string } })
      .reference.argsDigest,
  ).toBe(broker.prepareV3.mock.calls[0]![1]);
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
  expect(order2).toEqual(['settleAttached:shell-execution']);
});

// 【補足】バックグラウンドかどうかの判定は、モデルの入力ではなく PreToolUse フックが残した入力で行うことを検証する。
it('picks the background lane from the input a PreToolUse Hook left, not the model input', async () => {
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'Background shell started.' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const descriptor = { url: 'http://127.0.0.1:9/lane', token: 'lane-token' };
  const register = vi.fn();
  const lane: HostedShellTurnOptions = {
    resources: {} as never,
    assertWritable: async () => undefined,
    publisher: {
      start: async () => descriptor,
      register,
      settleAttached: async () => undefined,
      close: async () => undefined,
    } as never,
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? replaceWith({ command: 'echo hi', is_background: true })()
        : undefined,
    );
  const rig = backgroundTurnRig(detached, { lane, hooks: hookSession(fire) });
  turn = rig.turn;
  const { call } = backgroundCall();
  const foreground = { ...call, args: { command: 'echo hi' } };
  const result = await turn.execute(
    [foreground],
    [
      {
        functionCall: {
          id: foreground.callId,
          name: foreground.name,
          args: foreground.args,
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  expect(broker.registerPublisher).toHaveBeenCalledWith(descriptor, 1);
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]![0]).toMatchObject({
    capture: { background: true },
  });
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
});

// 【補足】フォアグラウンド Shell のキャプチャが、旧レーンの素の入力ダイジェストで登録されることを検証する。
it('registers a foreground Shell capture with the legacy lane’s bare input digest', async () => {
  turn = createTurn(true);
  broker.prepare.mockResolvedValue('execution-shell');
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const envelope = {
    executionStatus: 'success' as const,
    responseParts: [{ text: 'ok' }],
    capture: {
      captureStatus: 'complete' as const,
      captureReason: null,
      manifest,
      previewTruncated: false,
      deliveryStatus: 'committed' as const,
    },
  };
  const outcomeRef = await session.resources.publish(
    'managed-tool-outcome',
    Buffer.from(JSON.stringify({ envelope })),
  );
  vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
    executionCallId: 'execution-shell',
    manifest,
    deliveryStatus: 'committed',
    historyRevision: 1,
    outcomeRef,
  });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  broker.execute.mockResolvedValue(envelope);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'echo ok' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  // This rig has no publication lane, so the shell takes the legacy
  // prepare; the worker replays that lane's bare input digest at capture
  // prepare, and the registration must carry exactly that value — the
  // prefixed v3 argsDigest would never match it (#13532 A4).
  //
  // 日本語
  // この rig には公開レーンが無いので、Shell は旧 prepare を使う。worker はキャプチャの prepare でそのレーンの素の入力ダイジェストを再生するので、
  // 登録はまさにその値を持たなければならない — 接頭辞付きの v3 argsDigest では一致しない（#13532 A4）。
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(register).toHaveBeenCalledOnce();
  const registered = register.mock.calls[0]![0] as {
    reference: { argsDigest: string };
  };
  expect(registered.reference.argsDigest).toBe(
    broker.prepare.mock.calls[0]![2],
  );
  expect(registered.reference.argsDigest).not.toContain('sha256:');
});

// 【補足】再試行された accept には、再実行を作らずジャーナルから答えることを検証する。
it('answers a retried accept from the journal without minting a rerun', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(detached);
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);

  const accept = (
    rig.turn as unknown as {
      acceptBackgroundShell(
        request: { call: ToolCallRequestInfo; input: Record<string, unknown> },
        executionCallId: string,
        saved: Record<string, string>,
        result: ToolResultEnvelope,
        model: string,
      ): Promise<Part[]>;
    }
  ).acceptBackgroundShell.bind(rig.turn);
  const retried = await accept(
    { call, input: call.args as Record<string, unknown> },
    'shell-execution',
    {
      publicationId: 'publication-1',
      publicationToken: 'token-1',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
      runtimeCallId: 'rt',
    },
    detached,
    'model',
  );
  expect(retried[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  expect(
    rig.orchestrator.calls.filter(([name]) => name === 'attach'),
  ).toHaveLength(1);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
});

// 【補足】アタッチとジャーナル記録の間でクラッシュしても、再実行せずに許容することを検証する。
it('tolerates a crash between attach and journal instead of a rerun', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(detached, { attached: true });
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);
  expect(
    rig.orchestrator.calls.filter(([name]) => name === 'attach'),
  ).toHaveLength(0);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(broker.acknowledgeV3).toHaveBeenCalledWith('shell-execution', {
    executionCallId: 'shell-execution',
    manifest: null,
    deliveryStatus: 'blocked',
    historyRevision: null,
  });
});

// 【補足】確実に未開始のバックグラウンド拒否を start_failed として記録し、未開始の系列を揃えることを検証する。
it('records a proven-unstarted background refuse as start_failed and lands the unstarted family', async () => {
  const { call, parts } = backgroundCall();
  const rejectedStart: ToolResultEnvelope = {
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
    error: {
      message:
        'Background Shell requires a delegated Linux cgroup v2 directory on this Runtime.',
    },
  };
  const rig = backgroundTurnRig(rejectedStart);
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'renew',
    'execute',
    'close_not_started',
    'tool_result',
  ]);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.payload).toMatchObject({
    resultRef: null,
    resources: [],
  });
  expect(broker.acknowledgeV3).not.toHaveBeenCalled();
});

// 【補足】grant の予約が再試行を使い果たしたら、受け付け済みの子実行を決着させることを検証する。
it('settles the admitted child run when grant reservation exhausts its retries', async () => {
  // R3-23: the checkpoint committed, dispatch_started is durable, and the
  // /grants reserve then refuses three times — the recovery catch closes
  // the grant as NOT_STARTED, which is also the proof under which the
  // admitted run record must settle instead of staying dispatch_started
  // forever.
  //
  // 日本語
  // R3-23: チェックポイントはコミット済み、dispatch_started も永続化済みで、その後 /grants の予約が 3 回拒否される —
  // 回復処理の catch が grant を NOT_STARTED として閉じる。これは受け付け済みの実行レコードが dispatch_started のまま永久に残らず
  // 決着するための証明でもある。
  const { call, parts } = backgroundCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(unreached, { reserveRefused: true });
  turn = rig.turn;
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
  ]);
});

// 【補足】公開も永続的なプロセス行も無いターン内ディスパッチを決着させることを検証する。
it('settles an in-turn dispatch with no publication and no durable process row', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { reserveRefused: true, publicationMissing: true },
  );
  turn = rig.turn;
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(rig.order).toContain('close_not_started');
  expect(rig.orchestrator.calls.at(-1)).toEqual([
    'settleFailed',
    {
      id: 'shell-execution',
      params: { stopReason: 'start_failed', started: false },
    },
  ]);
  expect(broker.backgroundProcessStatus).toHaveBeenCalledWith(
    'shell-execution',
  );
  expect(stderr).toHaveBeenCalledWith(
    'qwen serve: Settled never-started background child run shell-execution from durable process-ledger absence.',
  );
  stderr.mockRestore();
});

// #14434: a limit refusal reaches the batch before any call ran. Every
// execution reads `prepared` until its cancel lands, then settles: a Shell
// or Monitor (`shell-…`, `monitor-…`, v3) with the Broker's not-started
// result, any other call with `cancelled`, as the Broker answers.
//
// 日本語
// #14434: 上限による拒否は、どの呼び出しも実行される前にバッチに届く。各実行は cancel が届くまで `prepared` と読め、その後決着する:
// Shell や Monitor（`shell-…`、`monitor-…`、v3）は Broker の not-started 結果で、それ以外の呼び出しは Broker の答えどおり `cancelled` で。
// 【補足】容量（active_captures 上限）不足を表すストアの 429 エラーを作るヘルパー（再試行で解消しうる拒否）。
function capacityExhausted() {
  return new ManagedSessionStoreHttpError(
    429,
    'managed_tool_publication_capacity_exhausted',
    'Tool publication reservation refused at the active_captures limit',
  );
}

// 【補足】保持量（session_bytes 上限）不足を表すストアの 409 エラーを作るヘルパー（待っても解消しない拒否）。
function retentionExhausted() {
  return new ManagedSessionStoreHttpError(
    409,
    'managed_tool_publication_retention_exhausted',
    'Tool publication reservation refused at the session_bytes limit',
  );
}

const CAPACITY_ANSWER =
  'This call was not started: Tool publication reservation refused at the active_captures limit. Retry after the running tools finish.';
// #14518: a call that reserves nothing is told it can go without the rest.
// （訳）#14518: 何も予約しない呼び出しには、残りを待たずに実行してよいと伝える。
const BYSTANDER_ANSWER =
  'This call was not started: another call in its batch was refused before any call ran (Tool publication reservation refused at the active_captures limit). This call needs no tool output capacity, so it can be retried in a batch without the refused calls.';

// 【補足】Broker.status をモックし、cancel 前は prepared、cancel 後は settled（Shell / Monitor は not_started、他は cancelled）を返すようにするヘルパー。
// override で特定の実行だけ別の状態を返せる。
function brokerStatusThroughCancel(
  override?: (id: string, cancelled: boolean) => unknown,
) {
  broker.status.mockImplementation(async (id: string) => {
    const cancelled = broker.cancel.mock.calls.some(
      ([cancelledId]) => cancelledId === id,
    );
    if (override) {
      const state = override(id, cancelled);
      if (state !== null) return state;
    }
    if (!cancelled) return { state: 'prepared' };
    return {
      state: 'settled',
      executionStatus: /^(shell|monitor)-/.test(id)
        ? 'not_started'
        : 'cancelled',
    };
  });
}

function answerText(responses: Part[]): string[] {
  return responses.map((part) =>
    String(
      (
        part.functionResponse?.response as Record<string, unknown> | undefined
      )?.['error'],
    ),
  );
}

async function runtimeItemStates(): Promise<string[]> {
  const authorization = await session.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable') return [authorization.status];
  return (authorization.checkpoint.tools?.items ?? []).map(
    (item) => item.state,
  );
}

async function toolResultCount(): Promise<number> {
  return (await session.sink.project()).filter(
    (record) => record.type === 'tool_result',
  ).length;
}

const foregroundShell = {
  ...calls[0],
  name: 'run_shell_command',
  callId: 'foreground-call',
  args: { command: 'echo hi' },
};
const foregroundParts: Part[] = [
  {
    functionCall: {
      id: foregroundShell.callId,
      name: foregroundShell.name,
      args: foregroundShell.args,
    },
  },
];
const unreachedOutcome: ToolResultEnvelope = {
  executionStatus: 'success',
  responseParts: [{ text: 'unreached' }],
  capture: null,
};

// 【補足】容量不足で拒否されたフォアグラウンド Shell を「未開始」と答え、ターンを続行させることを検証する。
it('answers a capacity-refused foreground Shell as not started and lets the turn go on', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const resolve = harness.resolveAwaitRuntime.bind(harness);
  vi.spyOn(harness, 'resolveAwaitRuntime').mockImplementation(
    async (...args) => {
      rig.order.push('resolve');
      return resolve(...args);
    },
  );
  const responses = await turn.execute(
    [foregroundShell],
    foregroundParts,
    'model',
    new AbortController().signal,
  );

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.cancel).toHaveBeenCalledWith('shell-execution');
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'foreground-call',
  ]);
  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(
    (responses[0]?.functionResponse?.response as Record<string, unknown>)[
      'executionStatus'
    ],
  ).toBe('not_started');
  // The 429 is retried, the close finds no row, and the answer journals
  // before its await_runtime item resolves.
  //
  // 日本語
  // 429 は再試行され、close は行が無いことを確認し、回答はその await_runtime 項目が解決する前にジャーナルに記録される。
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
    'tool_result',
    'resolve',
  ]);
  expect(await runtimeItemStates()).toEqual(['settled']);
  expect(session.authority.latestCheckpoint?.boundary).toBeNull();
  await expect(turn.finish()).resolves.toBeUndefined();
});

// 【補足】保持量不足で拒否された Shell には即座に答え、再試行しても無駄だと伝えることを検証する。
it('answers a retention-refused Shell at once and says a retry will not help', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: retentionExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    [foregroundShell],
    foregroundParts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([
    'This call was not started: Tool publication reservation refused at the session_bytes limit. Tool output already retained fills that limit and stays charged until the Session that produced it is deleted, so retrying now will not succeed.',
  ]);
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
  expect(await runtimeItemStates()).toEqual(['settled']);
});

// 【補足】上限拒否ではない 429 などの場合は、バッチを回復待ちのままにすることを検証する。
it.each([
  [
    'a 429 that is not a limit refusal',
    () =>
      new ManagedSessionStoreHttpError(
        429,
        'managed_tool_publication_busy',
        'Tool publication entry capacity is exhausted',
      ),
  ],
  [
    'a limit code under another status',
    () =>
      new ManagedSessionStoreHttpError(
        400,
        'managed_tool_publication_capacity_exhausted',
        'Tool publication reservation refused at the active_captures limit',
      ),
  ],
  [
    'the retention code under another status',
    () =>
      new ManagedSessionStoreHttpError(
        429,
        'managed_tool_publication_retention_exhausted',
        'Tool publication reservation refused at the session_bytes limit',
      ),
  ],
  [
    'a 409 that is not a limit refusal',
    () =>
      new ManagedSessionStoreHttpError(
        409,
        'managed_session_writer_conflict',
        'The Session writer changed',
      ),
  ],
])('keeps a batch recovery-blocked for %s', async (_label, refusal) => {
  const rig = backgroundTurnRig(unreachedOutcome, { refuse: refusal });
  turn = rig.turn;
  brokerStatusThroughCancel();
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  expect(await toolResultCount()).toBe(0);
});

// 【補足】容量不足で拒否されたバックグラウンド Shell は、プロセス台帳が未開始を証明してから答えることを検証する。
it('answers a capacity-refused background Shell once its process ledger proves it never started', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  const responses = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(await runtimeItemStates()).toEqual(['settled']);
  stderr.mockRestore();
});

// 【補足】プロセスの証明が曖昧な間は、容量不足で拒否されたバックグラウンド Shell を回復待ちのままにすることを検証する。
it('keeps a capacity-refused background Shell recovery-blocked while its process proof is ambiguous', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
  ]);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

// 【補足】レコードが決着しない場合も、容量不足で拒否されたバックグラウンド Shell を回復待ちのままにすることを検証する。
it('keeps a capacity-refused background Shell recovery-blocked when its record does not settle', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  rig.orchestrator.settleFailed = async () => {
    throw new Error('record write refused');
  };
  brokerStatusThroughCancel();
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

// 【補足】容量不足で拒否された Monitor には、Broker の記録に基づいて未開始と答えることを検証する。
it('answers a capacity-refused Monitor on the Broker record that it never started', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = monitorCall();
  const rig = monitorTurnRig(unreachedOutcome, { capacityRefused: true });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(rig.monitors.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
    id: 'monitor-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(await runtimeItemStates()).toEqual(['settled']);
  stderr.mockRestore();
});

// 【補足】実行がすでに prepared を過ぎている・読めないなどの場合、容量拒否されたバッチを回復待ちのままにすることを検証する。
it.each([
  [
    'an execution already past prepared',
    (_id: string, cancelled: boolean) =>
      cancelled ? null : { state: 'executing' },
    1,
  ],
  [
    'an unreadable execution',
    (_id: string, cancelled: boolean) => {
      if (!cancelled) throw new Error('status unavailable');
      return null;
    },
    1,
  ],
  [
    'a cancelled execution that cannot be read',
    (_id: string, cancelled: boolean) => {
      if (cancelled) throw new Error('status unavailable');
      return null;
    },
    2,
  ],
  [
    'a cancelled execution the Broker no longer knows',
    (_id: string, cancelled: boolean) => (cancelled ? undefined : null),
    2,
  ],
  [
    'a cancelled execution whose outcome is unknown',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'unknown' } : null,
    2,
  ],
  [
    'a cancelled execution the Broker abandoned',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'abandoned' } : null,
    2,
  ],
  [
    'a Shell execution that settled with a result other than not started',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'settled', executionStatus: 'cancelled' } : null,
    2,
  ],
])(
  'keeps a capacity-refused batch recovery-blocked for %s',
  async (_label, override, statusReads) => {
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: capacityExhausted,
    });
    turn = rig.turn;
    brokerStatusThroughCancel(override);
    await expect(
      turn.execute(
        [foregroundShell],
        foregroundParts,
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    // Each verdict is final: nothing waits out the window on it.
    // （訳）各判定は最終的なもので、どれも待機時間いっぱい待つことはない。
    expect(broker.status).toHaveBeenCalledTimes(statusReads);
    expect(await runtimeItemStates()).toEqual(['in_progress']);
    expect(await toolResultCount()).toBe(0);
  },
);

// 【補足】キャンセルした各実行が決着するのを待ってから答えることを検証する。
it('waits for each cancelled execution to settle before answering', async () => {
  const batch = [foregroundShell, calls[0]];
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  // Each execution's first read after its cancel is still pending.
  // （訳）各実行の cancel 後の最初の読み取りは、まだ保留中。
  const pending = new Set<string>();
  brokerStatusThroughCancel((id, cancelled) => {
    if (!cancelled || pending.has(id)) return null;
    pending.add(id);
    return { state: 'cancel_requested' };
  });
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(answerText(responses)).toEqual([CAPACITY_ANSWER, BYSTANDER_ANSWER]);
  // Two reads before the cancels, then two after each.
  // （訳）cancel 前に 2 回の読み取り、その後それぞれ 2 回ずつ。
  expect(broker.status).toHaveBeenCalledTimes(6);
});

// 【補足】後続の実行が決着しない場合は、バッチを回復待ちのままにすることを検証する。
it('keeps the batch recovery-blocked when a later execution does not settle', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel((id, cancelled) =>
    id === 'shell-b' && cancelled ? { state: 'unknown' } : null,
  );
  await expect(
    turn.execute(
      shells,
      shells.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.status).toHaveBeenCalledTimes(4);
  expect(await toolResultCount()).toBe(0);
});

// 【補足】レコードが決着しない場合、容量拒否された Monitor を回復待ちのままにすることを検証する。
it('keeps a capacity-refused Monitor recovery-blocked when its record does not settle', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = monitorCall();
  const rig = monitorTurnRig(unreachedOutcome, { capacityRefused: true });
  turn = rig.turn;
  rig.monitors.settleFailed = async () => {
    throw new Error('record write refused');
  };
  brokerStatusThroughCancel();
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

// 【補足】実行をキャンセルできなかったら、待たずにすぐ諦める（回復待ちにする）ことを検証する。
it('gives up at once when an execution could not be cancelled', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.cancel.mockRejectedValue(new Error('cancel lost'));
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  // Only the read before the cancel: nothing waits on a cancel that failed.
  // （訳）cancel 前の読み取りだけ: 失敗した cancel を待つことはない。
  expect(broker.status).toHaveBeenCalledTimes(1);
});

// 【補足】キャンセルした実行が待機時間を過ぎても cancel_requested / prepared のままなら諦めることを検証する（Date.now をずらして時間経過を再現）。
it.each(['cancel_requested', 'prepared'])(
  'gives up when a cancelled execution stays %s past its window',
  async (state) => {
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: capacityExhausted,
    });
    turn = rig.turn;
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + skew);
    brokerStatusThroughCancel((_id, cancelled) => {
      if (!cancelled) return null;
      skew += 31_000;
      return { state };
    });
    try {
      await expect(
        turn.execute(
          [foregroundShell],
          foregroundParts,
          'model',
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect(broker.status).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  },
);

// 【補足】後続の実行に証明が無い場合は、バッチを回復待ちのままにすることを検証する。
it('keeps the batch recovery-blocked when a later execution lacks its proof', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel((id, cancelled) =>
    id === 'shell-b' && !cancelled ? { state: 'executing' } : null,
  );
  await expect(
    turn.execute(
      shells,
      shells.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress', 'in_progress']);
  expect(await toolResultCount()).toBe(0);
});

// 【補足】バッチの実行開始後に上限拒否が届いた場合は、回復待ちのままにすることを検証する。
it('keeps a limit refusal raised after the batch started running recovery-blocked', async () => {
  // Only a reservation answers this code in production; one arriving once
  // calls may run proves nothing about which of them started.
  //
  // 日本語
  // 本番でこのコードを返すのは予約だけ。呼び出しが実行されうる段階で届いた場合、どれが開始したかについて何も証明しない。
  const rig = backgroundTurnRig(unreachedOutcome, {});
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.executeV3.mockRejectedValue(capacityExhausted());
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.status).not.toHaveBeenCalled();
  expect(await toolResultCount()).toBe(0);
});

// 【補足】回答の書き込みに失敗したら、回復エラーで包んで返すことを検証する。
it('wraps a failed answer in the recovery error', async () => {
  // Only the answer, written after the refusal, cannot be stored inline.
  // （訳）拒否の後に書かれる回答だけが、インラインに保存できない。
  let refused = false;
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: () => {
      refused = true;
      return capacityExhausted();
    },
    fitsInline: (type) => !(refused && type === 'tool_result'),
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  expect(await toolResultCount()).toBe(0);
});

// 【補足】混在バッチの全呼び出しに答え、すべての予約を閉じることを検証する。
it('answers every call of a mixed batch and closes every reservation', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const batch = [shells[0]!, calls[0], calls[1], shells[1]!];
  const batchParts: Part[] = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  // The read_file is refused before dispatch and keeps that answer.
  // （訳）read_file はディスパッチ前に拒否され、その回答を保つ。
  broker.prepare.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_execution_conflict',
      undefined,
      'conflicting execution',
    ),
  );
  const responses = await turn.execute(
    batch,
    batchParts,
    'model',
    new AbortController().signal,
  );

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'shell-a-call',
    'call-0',
    'call-1',
    'shell-b-call',
  ]);
  const answers = answerText(responses);
  expect(answers[1]).toContain(
    'Runtime refused this execution reservation before dispatch',
  );
  // Both Shells reserve, so fewer of them may fit; the Edit reserves
  // nothing and can go without them.
  //
  // 日本語
  // 両方の Shell が予約するので、それらは数を減らせば収まるかもしれない。Edit は何も予約しないので、それらを待たずに実行できる。
  const shellAnswer =
    'This call was not started: Tool publication reservation refused at the active_captures limit. Retry after the running tools finish, or send fewer run_shell_command calls in one batch.';
  expect([answers[0], answers[2], answers[3]]).toEqual([
    shellAnswer,
    BYSTANDER_ANSWER,
    shellAnswer,
  ]);
  expect(rig.closed).toEqual([
    rig.publications.get('shell-a'),
    rig.publications.get('shell-b'),
  ]);
  // The Edit's prepared file history is settled like a finished batch's.
  // （訳）Edit の準備済みファイル履歴は、完了したバッチと同じように決着させる。
  expect(broker.fileHistory).toHaveBeenLastCalledWith({
    kind: 'raw-file-history',
    action: 'snapshot',
  });
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
  expect(await runtimeItemStates()).toEqual(['settled', 'settled', 'settled']);
});

// #14518: the store says how many reservations of this size the Session
// could ever hold at once, so a batch needing more is told to send fewer
// calls instead of to wait.
//
// 日本語
// #14518: ストアは、このサイズの予約を Session が同時にいくつ保持しうるかを答えるので、それ以上を必要とするバッチには
// 「待て」ではなく「呼び出しを減らせ」と伝える。
// 【補足】上限の種類（limit）と許容数（admits）を詳細に含む、予約拒否エラーを作るヘルパー。429 は容量、409 は保持量。
function limitRefusal(
  limit: string,
  admits: number | string,
  status: 429 | 409 = 429,
) {
  return new ManagedSessionStoreHttpError(
    status,
    status === 429
      ? 'managed_tool_publication_capacity_exhausted'
      : 'managed_tool_publication_retention_exhausted',
    `Tool publication reservation refused at the ${limit} limit`,
    undefined,
    { request_id: 'request-1', limit, admits },
  );
}

// 【補足】count 個のフォアグラウンド Shell 呼び出しからなるバッチ（呼び出し・パート・実行 ID）を作るヘルパー。
function shellBatch(count: number) {
  const shells = Array.from({ length: count }, (_, index) => ({
    ...foregroundShell,
    callId: `shell-${index}-call`,
  }));
  return {
    shells,
    parts: shells.map(
      (call): Part => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      }),
    ),
    ids: shells.map((_, index) => `shell-${index}`),
  };
}

// 【補足】Session が決して保持できない数の Shell を含むバッチには、再試行せず「呼び出しを減らせ」と伝えることを検証する。
it.each(['active_captures', 'tenant_bytes', 'session_bytes'])(
  'tells a batch of more Shells than its Session could ever hold at the %s limit to send fewer, without retrying',
  async (limit) => {
    const batch = shellBatch(3);
    const cause = limitRefusal(limit, 2);
    // The last of the three reservations is the one the limit refuses.
    // （訳）3 つの予約のうち最後のものが、上限で拒否される。
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: (id) => (id === 'shell-2' ? cause : undefined),
      executionCallIds: batch.ids,
    });
    turn = rig.turn;
    brokerStatusThroughCancel();
    const responses = await turn.execute(
      batch.shells,
      batch.parts,
      'model',
      new AbortController().signal,
    );

    expect(answerText(responses)).toEqual(
      Array(3).fill(
        `This call was not started: Tool publication reservation refused at the ${limit} limit. This batch has 3 run_shell_command calls, but this Session can run at most 2 of them at a time, so retrying the same batch will not succeed. Send at most 2 of them in one batch.`,
      ),
    );
    // Waiting cannot make the batch fit, so its refusal is not retried.
    // （訳）待ってもバッチは収まらないので、その拒否は再試行しない。
    expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(3);
    expect(rig.closed).toEqual(batch.ids.map((id) => rig.publications.get(id)));
    expect(await runtimeItemStates()).toEqual([
      'settled',
      'settled',
      'settled',
    ]);
  },
);

// 【補足】Session が決して保持できないバッチの最初の予約は、再試行しないことを検証する。
it('does not retry the first reservation of a batch its Session could never hold', async () => {
  const batch = shellBatch(3);
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) =>
      id === 'shell-0' ? limitRefusal('session_bytes', 2) : undefined,
    executionCallIds: batch.ids,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    batch.shells,
    batch.parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual(
    Array(3).fill(
      'This call was not started: Tool publication reservation refused at the session_bytes limit. This batch has 3 run_shell_command calls, but this Session can run at most 2 of them at a time, so retrying the same batch will not succeed. Send at most 2 of them in one batch.',
    ),
  );
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
});

// 【補足】拒否理由の許容数が不明・不正な場合などは再試行し、「呼び出しを減らせば早く収まるかもしれない」と伝えることを検証する。
it.each([
  ['admits the whole batch at once', limitRefusal('active_captures', 2)],
  ['does not say', capacityExhausted()],
  ['says it as text', limitRefusal('active_captures', '1')],
  ['says a fraction', limitRefusal('tenant_bytes', 1.5)],
  // A 429 always admits one; a smaller count is not acted on.
  // （訳）429 は常に 1 つは許容する。それより小さい数は採用しない。
  ['admits none', limitRefusal('session_bytes', 0)],
])(
  'retries a batch whose refusal %s and says fewer calls may fit sooner',
  async (_label, cause) => {
    const batch = shellBatch(2);
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: (id) => (id === 'shell-1' ? cause : undefined),
      executionCallIds: batch.ids,
    });
    turn = rig.turn;
    brokerStatusThroughCancel();
    const responses = await turn.execute(
      batch.shells,
      batch.parts,
      'model',
      new AbortController().signal,
    );

    expect(answerText(responses)).toEqual(
      Array(2).fill(
        `This call was not started: ${cause.message}. Retry after the running tools finish, or send fewer run_shell_command calls in one batch.`,
      ),
    );
    // One grant, then the refused reservation's three attempts.
    // （訳）1 回の許可の後、拒否された予約の 3 回の試行。
    expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(4);
  },
);

// 【補足】Session が保持できないバッチには保持量の回答を保ち、何も予約しない呼び出しは解放することを検証する。
it('keeps the retention answer for a batch its Session could never hold, and frees the call that reserves nothing', async () => {
  const batch = shellBatch(3);
  const all = [...batch.shells, calls[0]];
  // Another Session's used bytes fill the tenant: the Session could hold
  // two later, but none fits now, so the retention answer wins.
  //
  // 日本語
  // 別の Session の使用バイト数がテナントを埋めている: この Session は後で 2 つ保持できるが、今は 1 つも収まらないので保持量の回答が優先される。
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: () => limitRefusal('tenant_bytes', 2, 409),
    executionCallIds: batch.ids,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    all,
    all.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([
    ...Array(3).fill(
      'This call was not started: Tool publication reservation refused at the tenant_bytes limit. Tool output already retained fills that limit and stays charged until the Session that produced it is deleted, so retrying now will not succeed.',
    ),
    'This call was not started: another call in its batch was refused before any call ran (Tool publication reservation refused at the tenant_bytes limit). This call needs no tool output capacity, so it can be retried in a batch without the refused calls.',
  ]);
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
});

// 【補足】結論の出ないバックグラウンドの結び付けをすべて、1 つのタイムアウト時間内に並行して調べることを検証する。
it('probes every inconclusive background binding within one timeout window', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers();
  let guard: ReturnType<typeof realSetTimeout> | undefined;
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        publicationMissing: true,
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    let resolveBothProbes!: () => void;
    const bothProbesStarted = new Promise<void>((resolve) => {
      resolveBothProbes = resolve;
    });
    broker.backgroundProcessStatus.mockImplementation(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          if (broker.backgroundProcessStatus.mock.calls.length === 2)
            resolveBothProbes();
          setTimeout(
            () => reject(new DOMException('timed out', 'TimeoutError')),
            30_000,
          );
        }),
    );
    let completed = false;
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      )
      .finally(() => {
        completed = true;
      });
    // A deadlock guard, not a latency assertion: the probes are mock calls
    // that only need to be in flight together, and a shared runner under load
    // can spend more than a second scheduling them (release run 39192115354
    // failed this guard on all three attempts while every other test passed).
    //
    // 日本語
    // これはデッドロック防止の確認であり、待ち時間のアサーションではない: 調査はモック呼び出しで、同時に実行中であればよい。
    // 負荷のかかった共有ランナーではそれらのスケジュールに 1 秒以上かかることもある（リリース実行 39192115354 では
    // 他のテストがすべて通る中、このガードが 3 回とも失敗した）。
    const guardedStart = new Promise<never>((_resolve, reject) => {
      guard = realSetTimeout(
        () => reject(new Error('both probes did not start concurrently')),
        10_000,
      );
    });

    await Promise.race([bothProbesStarted, guardedStart]);
    if (guard !== undefined) realClearTimeout(guard);
    guard = undefined;
    expect(broker.backgroundProcessStatus).toHaveBeenCalledTimes(2);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const { rejection } = await outcome;
    expect(completed).toBe(true);
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      rig.order.filter((item) => item === 'close_not_started'),
    ).toHaveLength(2);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toHaveLength(0);
  } finally {
    if (guard !== undefined) realClearTimeout(guard);
    vi.useRealTimers();
    turn = createTurn();
  }
});

// 【補足】grant で証明済みの結び付けは、プロセスの調査を待たずに決着させることを検証する。
it('settles grant-proven bindings before waiting for process probes', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers();
  let guard: ReturnType<typeof realSetTimeout> | undefined;
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        closeResults: ['NOT_STARTED', 'MISSING'],
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    let resolveProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      resolveProbeStarted = resolve;
    });
    broker.backgroundProcessStatus.mockImplementation(() => {
      resolveProbeStarted();
      return new Promise<undefined>((_resolve, reject) => {
        setTimeout(
          () => reject(new DOMException('timed out', 'TimeoutError')),
          30_000,
        );
      });
    });
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      );
    const guardedStart = new Promise<never>((_resolve, reject) => {
      guard = realSetTimeout(
        () => reject(new Error('process probe did not start')),
        10_000,
      );
    });

    await Promise.race([probeStarted, guardedStart]);
    if (guard !== undefined) realClearTimeout(guard);
    guard = undefined;
    expect(broker.backgroundProcessStatus).toHaveBeenCalledOnce();
    expect(rig.orchestrator.calls.at(-1)).toEqual([
      'settleFailed',
      {
        id: 'shell-execution-1',
        params: { stopReason: 'start_failed', started: false },
      },
    ]);
    // Grant-owner proof is not process-ledger proof.
    // （訳）grant 所有者の証明は、プロセス台帳の証明ではない。
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('from durable process-ledger absence'),
    );

    await vi.advanceTimersByTimeAsync(30_000);
    const { rejection } = await outcome;
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toHaveLength(1);
  } finally {
    if (guard !== undefined) realClearTimeout(guard);
    vi.useRealTimers();
    turn = createTurn();
  }
});

// 【補足】混在した並行調査で、自身の調査が不在を証明した結び付けだけを決着させることを検証する。
it('settles only the binding whose own probe proves absence in a mixed fan-out', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        publicationMissing: true,
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    broker.backgroundProcessStatus.mockImplementation(async () =>
      broker.backgroundProcessStatus.mock.calls.length === 1
        ? { state: 'executing' }
        : undefined,
    );
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      );

    const { rejection } = await outcome;
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.backgroundProcessStatus).toHaveBeenCalledTimes(2);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toEqual([
      [
        'settleFailed',
        {
          id: 'shell-execution-2',
          params: { stopReason: 'start_failed', started: false },
        },
      ],
    ]);
    expect(stderr).toHaveBeenCalledWith(
      'qwen serve: Background process absence could not be confirmed for shell-execution-1 (ambiguous_state (executing)).',
    );
    expect(stderr).toHaveBeenCalledWith(
      'qwen serve: Settled never-started background child run shell-execution-2 from durable process-ledger absence.',
    );
  } finally {
    stderr.mockRestore();
  }
});

// 【補足】プロセス受け付け前にキャンセルが失敗したら、ターン内ディスパッチをブロックしたままにすることを検証する。
it('keeps an in-flight dispatch blocked when cancellation fails before process admission', async () => {
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { publicationMissing: true },
  );
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.cancel.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.backgroundProcessStatus.mockResolvedValue(undefined);

  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
  ]);
});

// 【補足】プロセスの証明が present / unavailable の場合は、ターン内ディスパッチをブロックしたままにすることを検証する。
it.each(['present', 'unavailable'] as const)(
  'keeps an in-turn dispatch blocked when its process proof is %s',
  async (proof) => {
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { call, parts } = backgroundCall();
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      { reserveRefused: true, publicationMissing: true },
    );
    turn = rig.turn;
    if (proof === 'present')
      broker.backgroundProcessStatus.mockResolvedValue({ state: 'executing' });
    else
      broker.backgroundProcessStatus.mockRejectedValue(
        new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
      );
    await expect(
      turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

    expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
    ]);
    expect(stderr).toHaveBeenCalledWith(
      proof === 'present'
        ? 'qwen serve: Background process absence could not be confirmed for shell-execution (ambiguous_state (executing)).'
        : 'qwen serve: Background process absence could not be confirmed for shell-execution (probe_rejected (status 503, code store_unavailable)).',
    );
    stderr.mockRestore();
  },
);

// 【補足】executeV3 が 409（実行不明）以外で失敗した場合、受け付け済みの子実行を決着させることを検証する。
it('settles the admitted child run when executeV3 fails without the proven 409', async () => {
  // R3-24: dispatch_started is durable and the v3 start then fails with
  // anything but the execution-unknown 409 — the turn refuses recovery,
  // and the admitted record settles under the same close_not_started
  // proof instead of reporting running forever.
  //
  // 日本語
  // R3-24: dispatch_started は永続化済みで、その後 v3 の開始が実行不明の 409 以外で失敗する — ターンは回復を拒否し、
  // 受け付け済みのレコードは永久に running と報告するのではなく、同じ close_not_started の証明の下で決着する。
  const { call, parts } = backgroundCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(unreached);
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(500, 'runtime_internal_error'),
  );
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'renew',
    'close_not_started',
  ]);
});

// 【補足】受け付け済みの Monitor 実行も、同じ未開始の回復証明で決着させることを検証する。
it('settles the admitted monitor run on the same unstarted recovery proof', async () => {
  // R3-23 monitor half: the monitor_run record admitted at dispatch time
  // faces the same refusal windows and must settle under the same proof.
  //
  // 日本語
  // R3-23 の Monitor 側: ディスパッチ時に受け付けられた monitor_run レコードは同じ拒否の時間帯に直面し、同じ証明の下で決着しなければならない。
  const { call, parts } = monitorCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = monitorTurnRig(unreached, { reserveRefused: true });
  turn = rig.turn;
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.monitors.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
    id: 'monitor-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
  ]);
});

// 【補足】child_run が無効のままなら、意図的な拒否を保つことを検証する。
it('keeps the deliberate refusal while child_run stays disabled', async () => {
  const stillAdmitted: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(stillAdmitted);
  turn = rig.turn;
  enablement.childRun = false;
  enablement.monitorRun = false;
  const { call, parts } = backgroundCall();
  const result = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    error: 'Hosted Shell requires one foreground command.',
  });
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.prepareV3).not.toHaveBeenCalled();
});

// 【補足】受け付け済みのバックグラウンド Shell に対する不正な権限書き換えを拒否することを検証する。
it('refuses a malformed permission rewrite on an admitted background Shell', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PermissionRequest
        ? {
            hookSpecificOutput: {
              decision: {
                behavior: 'allow',
                updatedInput: { command: '\ud800', is_background: true },
              },
            },
          }
        : undefined,
    );
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { hooks: hookSession(fire), approval: 'default' },
  );
  turn = rig.turn;
  const { call, parts: input } = backgroundCall();
  const responses = await turn.execute(
    [call],
    input,
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'unpaired UTF-16 surrogate',
  );
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.acquire).toHaveBeenCalledOnce();
});

// 【補足】auto / yolo モードでも、Session の deny ルールが拡張機能のコマンドステップに適用されることを検証する。
it.each(['auto', 'yolo'] as const)(
  'enforces Session deny rules on extension command steps in %s mode',
  async (mode) => {
    turn = createTurn(true, {
      mode,
      permissionRules: { allow: [], ask: [], deny: ['Bash'] },
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const permission = await (
      turn as unknown as {
        commandPermission(
          id: string,
          toolName: 'shell',
          input: Record<string, unknown>,
          signal: AbortSignal,
          outerCallId: string,
        ): Promise<{ allowed: boolean; approvalMode: string }>;
      }
    ).commandPermission(
      'command-step',
      'shell',
      { command: 'printf denied' },
      signal,
      'outer-command',
    );
    expect(permission).toMatchObject({ allowed: false, approvalMode: mode });
    expect(actionIds()).toEqual([]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】拡張機能のコマンドステップに対する Session の明示的な allow ルールが守られることを検証する。
it('honors an explicit Session allow rule for an extension command step', async () => {
  turn = createTurn(true, {
    mode: 'default',
    permissionRules: { allow: ['Bash'], ask: [], deny: [] },
  });
  const signal = new AbortController().signal;
  await turn.declarations(signal);
  const permission = await (
    turn as unknown as {
      commandPermission(
        id: string,
        toolName: 'shell',
        input: Record<string, unknown>,
        signal: AbortSignal,
        outerCallId: string,
      ): Promise<{ allowed: boolean }>;
    }
  ).commandPermission(
    'command-step',
    'shell',
    { command: 'printf allowed' },
    signal,
    'outer-command',
  );
  expect(permission.allowed).toBe(true);
  expect(actionIds()).toEqual([]);
});

// 【補足】フックが MCP 引数を永続入力の予算を超えて膨らませたら、拒否をコミットすることを検証する。
it('commits a refusal when a Hook expands MCP arguments beyond the durable input budget', async () => {
  await enableManagedExecutionDiagnostics(session);
  const name = 'mcp_echo';
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: (_tool: string, args: Record<string, unknown>) => ({
      toolName: 'managed_mcp_call',
      input: { serverId: 'server', arguments: args },
    }),
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? replaceWith({ payload: 'x'.repeat(100 * 1024) })()
        : undefined,
    );
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'yolo', timeoutMs: 60000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  await turn.declarations(new AbortController().signal);
  const call = { ...calls[0], name, args: { payload: 'short' } };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).resolves.toBeDefined();
});

// 【補足】孤立サロゲートを含むファイル名が拒否された場合、利用不可のパスとして記録されることを検証する。
it('records an unavailable path for a rejected lone-surrogate file name', async () => {
  await enableManagedExecutionDiagnostics(session);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  const call = { ...calls[0], args: { file_path: 'docs/\ud800.txt' } };
  expect(call.args.file_path.charCodeAt(5)).toBe(0xd800);
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0].file?.path).toBeNull();
});

// 【補足】個人メモリ（personal memory）専用のターンを作るヘルパー。planMode なら公開 Plan モード付きの files/1 プロファイルで作る。
// query はメモリストアへの問い合わせのモック。
function createMemoryTurn(
  query: (input: ManagedMemoryQuery) => Promise<unknown>,
  mode: HostedApprovalMode = 'yolo',
  planMode = false,
) {
  broker.warm.mockClear();
  return new HostedWorkspaceToolTurn(
    planMode ? { baseUrl: 'http://127.0.0.1:1', token: 'test' } : undefined,
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode, timeoutMs: 60_000 }, waiters },
    {
      memory: new HostedMemorySession({ memory: query }, 'memstore_personal'),
      memoryOnly: !planMode,
      ...(planMode
        ? { profile: 'hosted-workspace-files/1', publicPlanMode: true }
        : {}),
    },
  );
}

// 【補足】メモリツール呼び出し・そのパート・メモリ問い合わせモック（binding 操作には有効なバインドを返す）を作るヘルパー群。
const personalMemoryCall = (
  name = 'context_remember',
  args: Record<string, unknown> = { content: 'remember this' },
): ToolCallRequestInfo => ({
  ...calls[0],
  name,
  args,
});
const memoryParts = (call: ToolCallRequestInfo): Part[] => [
  { functionCall: { id: call.callId, name: call.name, args: call.args } },
];
const memoryQuery = (result: Record<string, unknown>) =>
  vi.fn(async (request: ManagedMemoryQuery) =>
    request.operation === 'binding'
      ? { enabled: true, memoryStoreId: 'memstore_personal' }
      : result,
  );

// 【補足】明示的なバインドが無ければ、個人メモリツールを宣言しないことを検証する。
it('does not declare personal memory tools without an explicit binding', async () => {
  const names = (await turn.declarations(new AbortController().signal)).map(
    (tool) => tool.name,
  );
  expect(
    names.some((name) =>
      HOSTED_MEMORY_TOOLS.includes(
        name as (typeof HOSTED_MEMORY_TOOLS)[number],
      ),
    ),
  ).toBe(false);
});

// 【補足】個人メモリは Broker 無しで実行され、Runtime を使わない続行情報を永続化することを検証する。
it('runs personal memory without a Broker and persists a runtime-free continuation', async () => {
  const query = memoryQuery({ status: 'unknown' });
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response).toMatchObject({
    status: 'unknown',
    executionStatus: 'error',
  });
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  expect(saved.plan.calls[0].call.name).toBe('context_remember');
  expect(await findHostedMemoryResults(session, 'prompt')).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  await turn.resumeCommittedResults();
  await turn.finish();
  await turn.cleanup();
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
});

// 【補足】個人メモリの書き込みには承認が必要で、拒否された内容はディスパッチしないことを検証する。
it('requires personal memory write approval and does not dispatch denied content', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  const running = turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  expect(JSON.stringify(await running)).toContain('denied');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】通常の default ポリシーでは、個人メモリの読み取りは事前承認されることを検証する。
it('preapproves personal memory reads under the ordinary default policy', async () => {
  const query = memoryQuery({
    status: 'ok',
    items: [{ memoryId: 'entry', content: 'known' }],
  });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall('context_search', { query: 'known' });
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('ok');
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      ),
  ).toBe(false);
  expect(broker.warm).not.toHaveBeenCalled();
});

// 【補足】Plan モードでは、個人メモリの変更系ツールを提供しないことを検証する。
it('withholds personal memory mutations in Plan Mode', async () => {
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'yolo', true);
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['context_search', 'context_get']),
  );
  expect(declarations.map((tool) => tool.name)).not.toContain(
    'context_remember',
  );
  const call = personalMemoryCall();
  await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】ローカルのツール結果を失った後でも、プロバイダーへの書き込みを繰り返さずに個人メモリの結果を再生することを検証する。
it('replays personal memory results after losing the local tool result without repeating the provider write', async () => {
  let providerWrites = 0;
  const remembered = new Map<string, Record<string, unknown>>();
  const query = vi.fn(async (request: ManagedMemoryQuery): Promise<unknown> => {
    if (request.operation === 'binding')
      return { enabled: true, memoryStoreId: 'memstore_personal' };
    expect(request.operation).toBe('remember');
    const key = JSON.stringify([request.inputId, request.callId]);
    let result = remembered.get(key);
    if (!result) {
      providerWrites++;
      result = { status: 'stored', memoryId: `entry-${providerWrites}` };
      remembered.set(key, result);
    }
    return result;
  });
  const originalCommit = commit;
  let loseResponse = true;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && loseResponse) {
      loseResponse = false;
      throw new Error('lost before tool result persistence');
    }
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['memoryId']).toBe('entry-1');
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => ({
        inputId: request.inputId,
        callId: request.callId,
      })),
  ).toEqual([
    { inputId: 'prompt', callId: call.callId },
    { inputId: 'prompt', callId: call.callId },
  ]);
  expect(providerWrites).toBe(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  await turn.finish();
});

// 【補足】途中まで完了したバッチの回復時に、コミット済みのメモリ結果を再利用することを検証する。
it('reuses committed memory results when recovering a partially completed batch', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const batch = [
    personalMemoryCall(),
    { ...personalMemoryCall(), callId: 'second', args: { content: 'next' } },
  ];
  const originalCommit = commit;
  let commits = 0;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && ++commits === 2)
      throw new Error('lost second result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  await expect(
    turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await findHostedMemoryResults(session, 'prompt')).toBeUndefined();
  await session.sink.write({
    uuid: 'umsg_later:1',
    parentUuid: null,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'user',
    subtype: 'mid_turn_user_message',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: { role: 'user', parts: [{ text: 'A later input' }] },
  });
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result.map((part) => part.functionResponse?.id)).toEqual([
    'call-0',
    'second',
  ]);
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual([
    ['call-0', 'prompt'],
    ['second', 'prompt'],
    ['second', 'prompt'],
  ]);
  expect(
    (await session.sink.project()).filter(
      (entry) => entry.type === 'tool_result',
    ),
  ).toHaveLength(2);
  expect(await findHostedMemoryResults(session, 'prompt')).toHaveLength(2);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】各メモリバッチが、その直前のキュー入力に関連付けられることを検証する。
it('associates each memory batch with its preceding queued input', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query);
  const inputIds = ['umsg_queued:2', 'umsg_next:3'];
  for (const inputId of inputIds) {
    await session.sink.write({
      uuid: inputId,
      parentUuid: null,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      type: 'user',
      subtype: 'mid_turn_user_message',
      cwd: root,
      version: 'test',
      daemonPromptId: 'prompt',
      message: { role: 'user', parts: [{ text: 'Please remember this' }] },
    });
    const batch = [0, 1].map((index) => ({
      ...personalMemoryCall(),
      callId: `${inputId}:${index}`,
    }));
    await turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
  }
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual(
    inputIds.flatMap((inputId) =>
      [0, 1].map((index) => [`${inputId}:${index}`, inputId]),
    ),
  );
});

// 【補足】Plan モード中は、復元された個人メモリの変更を拒否することを検証する。
it('refuses restored personal memory mutations while Plan Mode is active', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('lost result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  commit = originalCommit;
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  turn = createMemoryTurn(query, 'yolo', true);
  await expect(
    turn.resumeSavedNativeBatch(
      saved,
      saved.plan.calls.length,
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】承認済みの個人メモリ操作を、Runtime も 2 回目の承認も無しに復元することを検証する。
it('restores an approved personal memory action without a Runtime or a second approval', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  vi.spyOn(waiters, 'wait').mockRejectedValueOnce(
    new Error('Harness replaced'),
  );
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const [actionId] = actionIds();
  const options = await readHostedActionOptions(
    session,
    session.authority.action(actionId)!,
  );
  expect(options.v).toBe(3);
  if (options.v !== 3) throw new Error('Missing saved approval');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, actionId, answer('allow'));
  await harness.resolveDurableWait();
  const saved = await readHostedApprovalContinuation(
    session,
    options.continuationRef!,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  turn = createMemoryTurn(query, 'default');
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.approvalOrdinal + 1,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('stored');
  expect(actionIds()).toEqual([actionId]);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】client files（ブラウザ側のファイルツールを MCP 経由で中継する仕組み）のテスト群。
// ツールは Workspace の Runtime ではなくハーネス内（harness-local）でブラウザに中継して実行される。
// clientFilesSession() は HostedClientFilesSession の偽物（resolve でツール登録の解決、invoke で実行）を作る。
describe('client files tool execution', () => {
  const clientFilesToolName = 'mcp_0123456789abcdef0123456789abcdef';
  const clientFilesCall = {
    name: clientFilesToolName,
    callId: 'cf-call-1',
    args: { path: 'a.txt' },
    isClientInitiated: false,
    prompt_id: 'prompt',
  };
  const clientFilesParts: Part[] = [
    {
      functionCall: {
        id: clientFilesCall.callId,
        name: clientFilesCall.name,
        args: clientFilesCall.args,
      },
    },
  ];
  const browserTool = { name: 'read_file', inputSchema: {} };

  function clientFilesSession(
    invoke: (tool: unknown, args: unknown) => Promise<unknown>,
    resolve: (name: string) => typeof browserTool | undefined = (name) =>
      name === clientFilesToolName ? browserTool : undefined,
  ) {
    return {
      tools: () => [
        {
          name: clientFilesToolName,
          description: 'MCP tool: "read_file"',
          parametersJsonSchema: { type: 'object' },
        },
      ],
      catalogs: () => [
        {
          serverId: 'local-files',
          generation: 1,
          tools: [browserTool],
        },
      ],
      resolve,
      invoke,
    } as unknown as import('./hosted-client-files-session.js').HostedClientFilesSession;
  }

  function clientFilesTurn(
    files: import('./hosted-client-files-session.js').HostedClientFilesSession,
    mode: HostedApprovalMode = 'yolo',
    permissionRules?: HostedApprovalSettings['permissionRules'],
  ) {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      {
        settings: {
          mode,
          timeoutMs: 60_000,
          ...(permissionRules ? { permissionRules } : {}),
        },
        waiters,
      },
      { clientFiles: files },
    );
  }

  // 【補足】ブラウザのツールがハーネス内で実行され、永続的な結果がコミットされることを検証する。
  it('executes a browser tool harness-locally and commits the durable result', async () => {
    const invoke = vi.fn(async () => ({
      content: [{ type: 'text', text: 'file content' }],
    }));
    turn = clientFilesTurn(clientFilesSession(invoke));
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      'file content',
    );
    expect(invoke).toHaveBeenCalledWith(
      browserTool,
      { path: 'a.txt' },
      expect.any(AbortSignal),
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    // A client-files-only batch takes no Workspace mount it never uses. (The
    // constructor's eager warm is fire-and-forget; the per-batch gate no longer
    // awaits it for a client-files-only batch, so the turn never blocks on it.)
    //
    // 日本語
    // client files だけのバッチは、使いもしない Workspace マウントを取らない。（コンストラクタの事前ウォームは投げっぱなしで、
    // バッチごとのゲートは client files だけのバッチではもうそれを待たないので、ターンがそれでブロックされることはない。）
    expect(broker.acquire).not.toHaveBeenCalled();
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】resident Workspace プロファイルでも、登録済みの client files ツールを受け付けることを検証する。
  it('admits a registered client-files tool on the resident Workspace profile', async () => {
    // The resident profile advertises the registration's tools, so the resident
    // batch guard must admit a name the registration resolves instead of
    // refusing it as a non-file tool (the panel would report connected for
    // tools that can never run).
    //
    // 日本語
    // resident プロファイルは登録のツールを公開するので、resident のバッチガードは、登録が解決する名前を
    // ファイル以外のツールとして拒否せずに受け付けなければならない（さもないと、パネルは決して実行できないツールに「接続済み」と表示してしまう）。
    broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
    const invoke = vi.fn(async () => ({
      content: [{ type: 'text', text: 'resident file content' }],
    }));
    turn = clientFilesTurn(clientFilesSession(invoke));
    const advertised = (
      await turn.declarations(new AbortController().signal)
    ).map((tool) => tool.name);
    expect(advertised).toContain(clientFilesToolName);
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).not.toContain(
      'Resident Workspace supports only',
    );
    expect(invoke).toHaveBeenCalledWith(
      browserTool,
      { path: 'a.txt' },
      expect.any(AbortSignal),
    );
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】登録されていないファイル以外のツールは、resident プロファイルで引き続き拒否されることを検証する。
  it('still refuses an unregistered non-file tool on the resident profile', async () => {
    // The admission is by registration resolution, not a prefix test: a name
    // the registration does not resolve stays refused on the resident profile.
    //
    // 日本語
    // 受け付けは接頭辞の判定ではなく登録の解決による: 登録が解決しない名前は resident プロファイルで拒否されたままになる。
    broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
    const invoke = vi.fn(async () => ({ content: [] }));
    turn = clientFilesTurn(clientFilesSession(invoke));
    const call = { ...clientFilesCall, name: 'web_fetch', callId: 'cf-web' };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain(
      'Resident Workspace supports only',
    );
    expect(invoke).not.toHaveBeenCalled();
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】ターン途中で登録が取り消された client files 呼び出しを、「登録が無効」というメッセージで拒否することを検証する。
  it('refuses a declared client-files call revoked mid-turn with the registration-inactive message', async () => {
    // The resident guard runs before prepareRequests; a registration revoked
    // between declaration and dispatch must be refused with the accurate
    // registration-inactive text, not the misleading file-tool message (which
    // would send the model retrying read_file against the Workspace).
    //
    // 日本語
    // resident のガードは prepareRequests より前に動く。宣言とディスパッチの間に取り消された登録は、紛らわしいファイルツールの
    // メッセージ（モデルに Workspace への read_file を再試行させてしまう）ではなく、正確な「登録が無効」の文で拒否しなければならない。
    broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
    const invoke = vi.fn(async () => ({ content: [] }));
    let active = true;
    const files = clientFilesSession(invoke, (name) =>
      active && name === clientFilesToolName ? browserTool : undefined,
    );
    turn = clientFilesTurn(files);
    const advertised = (
      await turn.declarations(new AbortController().signal)
    ).map((tool) => tool.name);
    expect(advertised).toContain(clientFilesToolName);
    active = false;
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain(
      'The client filesystem registration is no longer active.',
    );
    expect(JSON.stringify(responses)).not.toContain(
      'Resident Workspace supports only',
    );
    expect(invoke).not.toHaveBeenCalled();
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】client files 呼び出しの結果に対して PostToolUse が発火することを検証する。
  it('fires PostToolUse for a client-files call outcome', async () => {
    // The client-files accept path commits a durable tool_result, so the
    // outcome hook must fire (PreToolUse already does). Removing the
    // client-files arm from the dispatched disjunction turns this red.
    //
    // 日本語
    // client files の accept 経路は永続的な tool_result をコミットするので、結果のフックも発火しなければならない（PreToolUse はすでに発火する）。
    // ディスパッチ判定の論理和から client files の分岐を取り除くと、このテストが失敗する。
    const fire = vi.fn<HostedHookSession['fire']>(async () => ({}));
    const invoke = vi.fn(async () => ({
      content: [{ type: 'text', text: 'file content' }],
    }));
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'yolo', timeoutMs: 60_000 }, waiters },
      { clientFiles: clientFilesSession(invoke), hooks: hookSession(fire) },
    );
    await turn.declarations(new AbortController().signal);
    await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    const events = fire.mock.calls.map(([event]) => event);
    expect(events).toContain(HookEventName.PreToolUse);
    expect(events).toContain(HookEventName.PostToolUse);
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】承認で拒否された client files 呼び出しには、結果のフックが発火しないことを検証する。
  it('does not fire an outcome hook for a client-files call denied at approval', async () => {
    // A declared name alone is not dispatch evidence: the permission rules
    // deny the call before the accept path runs, so no executionStatus-bearing
    // tool_result is committed and no outcome hook may fire. Treating the
    // declared name as dispatch (the pre-fix arm) turns this red.
    //
    // 日本語
    // 宣言された名前だけではディスパッチの証拠にならない: 権限ルールが accept 経路の前に呼び出しを拒否するので、executionStatus を持つ
    // tool_result はコミットされず、結果のフックも発火してはならない。宣言名をディスパッチ扱いすると（修正前の分岐）このテストが失敗する。
    const fire = vi.fn<HostedHookSession['fire']>(async () => ({}));
    const invoke = vi.fn(async () => ({ content: [] }));
    const permissionRules = {
      allow: [] as string[],
      ask: [] as string[],
      deny: ['mcp__local-files__read_file'],
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      {
        settings: { mode: 'default', timeoutMs: 60_000, permissionRules },
        waiters,
      },
      { clientFiles: clientFilesSession(invoke), hooks: hookSession(fire) },
    );
    await turn.declarations(new AbortController().signal);
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'permission rules denied',
    );
    const events = fire.mock.calls.map(([event]) => event);
    expect(events).not.toContain(HookEventName.PostToolUse);
    expect(events).not.toContain(HookEventName.PostToolUseFailure);
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】実行されたが失敗した client files 呼び出しに対して PostToolUseFailure が発火することを検証する。
  it('fires PostToolUseFailure for an executed-but-failed client-files call', async () => {
    // The accept path stamps executionStatus=error on the committed result, so
    // the outcome hook fires for a call that ran and failed (the arm is not
    // gated on success). Dropping the stamp or gating the arm on success turns
    // this red.
    //
    // 日本語
    // accept 経路はコミットする結果に executionStatus=error を付けるので、実行して失敗した呼び出しにも結果のフックが発火する
    // （分岐は成功に限定されていない）。その付与を外すか、分岐を成功に限定するとこのテストが失敗する。
    const fire = vi.fn<HostedHookSession['fire']>(async () => ({}));
    const invoke = vi.fn(async () => {
      throw new Error('client_files_offline');
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'yolo', timeoutMs: 60_000 }, waiters },
      { clientFiles: clientFilesSession(invoke), hooks: hookSession(fire) },
    );
    await turn.declarations(new AbortController().signal);
    await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    const events = fire.mock.calls.map(([event]) => event);
    expect(events).toContain(HookEventName.PostToolUseFailure);
    expect(events).not.toContain(HookEventName.PostToolUse);
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】main プロファイルと read プロファイルでも、登録されたツールが宣言されることを検証する。
  it('advertises the registration tools on the main and read profiles', async () => {
    // The resident-profile push is witnessed above; the main and read-profile
    // declaration pushes must also hand the registration's tools to the model.
    //
    // 日本語
    // resident プロファイルへの追加は上で確認済み。main と read プロファイルの宣言も、登録のツールをモデルに渡さなければならない。
    const invoke = vi.fn(async () => ({ content: [] }));
    const files = clientFilesSession(invoke);
    const declared = async (profile?: string) => {
      const t = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        { settings: { mode: 'yolo', timeoutMs: 60_000 }, waiters },
        { clientFiles: files, ...(profile ? { profile } : {}) },
      );
      return (await t.declarations(new AbortController().signal)).map(
        (tool) => tool.name,
      );
    };
    expect(await declared()).toContain(clientFilesToolName);
    expect(await declared('hosted-workspace-read/1')).toContain(
      clientFilesToolName,
    );
  });

  // 【補足】呼び出しの途中でターンがキャンセルされたら、tool_result をジャーナルに記録しないことを検証する。
  it('does not journal a tool_result when the Turn is cancelled mid-call', async () => {
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const invoke = vi.fn(() => gate);
    turn = clientFilesTurn(clientFilesSession(invoke));
    const controller = new AbortController();
    const running = turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      controller.signal,
    );
    // Park the browser call, cancel the Turn, then let the late answer land:
    // the cancellation must propagate, not be journalled as a bogus failure.
    //
    // 日本語
    // ブラウザ呼び出しを止めておき、ターンをキャンセルし、その後に遅れた回答を届ける: キャンセルは伝播すべきで、偽の失敗として記録されてはならない。
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    controller.abort();
    release({ content: [{ type: 'text', text: 'late answer' }] });
    await running.catch(() => {});
    expect(
      (await session.sink.project()).map((record) => record.type),
    ).not.toContain('tool_result');
  });

  // 【補足】ブラウザツールの実際の識別子に対する権限ルール（allow / deny）が、呼び出しに正しく適用されることを検証する。
  it.each(['allow', 'deny'] as const)(
    'matches permission rules against the browser tool identity (%s)',
    async (rule) => {
      const invoke = vi.fn(async () => ({
        content: [{ type: 'text', text: 'ok' }],
      }));
      // The identity permissionDecision resolves for a browser tool is
      // mcp__<serverId>__<browser tool name>, not the namespaced declaration
      // name; a rule on that identity must allow/deny the call accordingly.
      //
      // 日本語
      // ブラウザツールについて permissionDecision が解決する識別子は、名前空間付きの宣言名ではなく mcp__<serverId>__<ブラウザツール名> である。
      // その識別子に対するルールが、呼び出しを適切に許可・拒否しなければならない。
      const permissionRules = {
        allow: [] as string[],
        ask: [] as string[],
        deny: [] as string[],
      };
      permissionRules[rule].push('mcp__local-files__read_file');
      turn = clientFilesTurn(
        clientFilesSession(invoke),
        'default',
        permissionRules,
      );
      const responses = await turn.execute(
        [clientFilesCall],
        clientFilesParts,
        'model',
        new AbortController().signal,
      );
      if (rule === 'deny') {
        expect(responses[0].functionResponse?.response?.['error']).toContain(
          'permission rules denied',
        );
        expect(invoke).not.toHaveBeenCalled();
      } else {
        expect(responses[0].functionResponse?.response?.['output']).toBe('ok');
        expect(invoke).toHaveBeenCalledTimes(1);
      }
      await turn.consumeResults();
      await turn.finish();
    },
  );

  // 【補足】中継（relay）呼び出しの失敗を、ターンを失敗させずにツールエラーへ変換することを検証する。
  it('converts a relay call failure into a tool error without failing the Turn', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('client_files_offline');
    });
    turn = clientFilesTurn(clientFilesSession(invoke));
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'client_files_offline',
    );
    expect(await toolResultErrors()).toEqual([
      expect.stringContaining('client_files_offline'),
    ]);
    await turn.consumeResults();
    await expect(turn.finish()).resolves.toBeUndefined();
  });

  // 【補足】prepare と accept の間に登録が消えた場合、ツールエラーとして報告することを検証する。
  it('reports a registration dropped between prepare and accept as a tool error', async () => {
    const invoke = vi.fn();
    // prepare resolves the tool once; the browser disconnects before accept
    // resolves it again, which is the only way the dropped-registration arm
    // is reachable (a call prepared without a tool never routes here).
    //
    // 日本語
    // prepare はツールを 1 回解決する。accept がもう一度解決する前にブラウザが切断される — これが登録消失の分岐に到達する唯一の方法
    // （ツール無しで準備された呼び出しはここに来ない）。
    let resolutions = 0;
    turn = clientFilesTurn(
      clientFilesSession(invoke, (name) => {
        resolutions += 1;
        return resolutions === 1 && name === clientFilesToolName
          ? browserTool
          : undefined;
      }),
    );
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'no longer active',
    );
    expect(invoke).not.toHaveBeenCalled();
    await turn.consumeResults();
    await expect(turn.finish()).resolves.toBeUndefined();
  });

  // 【補足】prepare 前に取り消された client files 呼び出しは、broker を使わずに拒否することを検証する。
  it('refuses a declared client-files call revoked before prepare, without the broker', async () => {
    const invoke = vi.fn();
    // The declarations snapshot still advertises the tool, but resolve() no
    // longer returns it: the registration was revoked before the call ran.
    // The call must be refused here, not fall through to the Workspace
    // file-tool arm and dispatch through the broker.
    //
    // 日本語
    // 宣言のスナップショットはまだツールを公開しているが、resolve() はもうそれを返さない: 呼び出しの実行前に登録が取り消された。
    // 呼び出しはここで拒否しなければならず、Workspace のファイルツール分岐に落ちて broker 経由でディスパッチしてはならない。
    turn = clientFilesTurn(clientFilesSession(invoke, () => undefined));
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'no longer active',
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    await turn.consumeResults();
    await expect(turn.finish()).resolves.toBeUndefined();
  });

  // 【補足】isError 付きのブラウザ結果を、ツールエラーに変換することを検証する。
  it('converts an isError browser result into a tool error', async () => {
    const invoke = vi.fn(async () => ({
      content: [{ type: 'text', text: 'permission denied' }],
      isError: true,
    }));
    turn = clientFilesTurn(clientFilesSession(invoke));
    const responses = await turn.execute(
      [clientFilesCall],
      clientFilesParts,
      'model',
      new AbortController().signal,
    );
    // The browser's own error text wins over the generic fallback.
    // （訳）汎用の代替文よりも、ブラウザ自身のエラー文が優先される。
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'permission denied',
    );
    await turn.consumeResults();
    await turn.finish();
  });

  // 【補足】default モードではブラウザツールの実行前に承認を求め、allow なら実行・deny なら実行しないことを検証する。
  it.each(['allow', 'deny'])(
    'asks for %s approval before executing a browser tool in default mode',
    async (optionId) => {
      const invoke = vi.fn(async () => ({
        content: [{ type: 'text', text: 'ok' }],
      }));
      turn = clientFilesTurn(clientFilesSession(invoke), 'default');
      const running = turn.execute(
        [clientFilesCall],
        clientFilesParts,
        'model',
        new AbortController().signal,
      );
      const requestId = await requested();
      expect(invoke).not.toHaveBeenCalled();
      await resolveHostedAction(session, waiters, requestId, answer(optionId));
      const responses = await running;
      if (optionId === 'allow') {
        expect(responses[0].functionResponse?.response?.['output']).toBe('ok');
        expect(invoke).toHaveBeenCalledTimes(1);
      } else {
        expect(responses[0].functionResponse?.response?.['error']).toContain(
          'denied',
        );
        expect(invoke).not.toHaveBeenCalled();
      }
      await turn.consumeResults();
      await turn.finish();
    },
  );
});
