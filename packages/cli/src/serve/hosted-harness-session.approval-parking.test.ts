/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  mcpApp,
  setupHostedTextSession,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  mockApprovalTurn,
  mockPublicShellApproval,
  sleep,
  statsOf,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import type { Part } from '@google/genai';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { create as createTar } from 'tar';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { prepareManagedPackageImport } from '@qwen-code/qwen-code-core/extension/managed-package-import.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { type Server } from 'node:http';
import path from 'node:path';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import * as approvalContinuation from './hosted-approval-continuation.js';
import { isHostedDurableMcpOwner } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import {
  HostedToolRecoveryRequiredError,
  hostedRuntimeSessionId,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
} from './hosted-tool-approval.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { isHostedConfigScopedOwner } from './hosted-hook-session.js';

// 【補足】このファイルの役割: Hosted ハーネス（hosted-harness-session.ts の registerHostedHarnessSessionRoutes）の
// 「承認待ちパーキング（approval parking / Action parking）」を HTTP 経由で検証するテスト。
// パーキングとは、ツール承認（Action）を待っているターンがアイドルになったとき、そのセッションを
// ハーネスのメモリから降ろし（suspension）、Workspace の配置（placement）や Runtime リースも手放して、
// 承認の決定・取消・期限切れが届いたら別の /load で「コールドリカバリ（cold recovery）」して元のターンを
// 続きから再開する仕組み。設計は docs/design/2026-11-21-managed-action-parking.zh-CN.md、
// docs/design/2026-11-08-hosted-idle-parking.zh-CN.md を参照。
// 主な観点:
//   1. パークできる承認待ちは park され、wake 戳（state.wakeStamps）がストアに記録される
//   2. パークできない承認待ち（Hooks / MCP / チームリード / 未対応ツール等）は常駐（resident）のまま、
//      その理由が suspensionStats().parkRefusals に数えられる
//   3. 再開時に元の呼び出しを二重実行しない・承認を二重に尋ねない・元の画像などの履歴を失わない
// 共通の土台（app()・state・store() 等）は hosted-harness-session.test-helper.ts、
// 承認ターンのモック（mockApprovalTurn 等）は hosted-harness-session-suspension.test-helper.ts にある。

describe('idle suspension', () => {
  // 【補足】各テストの前にストア状態・モック・一時ディレクトリを初期化する（test-helper.ts の setupHostedTextSession）。
  beforeEach(setupHostedTextSession);

  // 【補足】セッションを作成（POST /session）し、プロンプトを送信（POST /session/:id/prompt）して
  // ツール承認待ちになるターンを開始する共通ヘルパー。戻り値はセッション作成時に払い出された clientId
  // （以後のリクエストの X-Qwen-Client-Id に使う）。
  //   - approvalMode: 'default' … ツール実行前に毎回ユーザー承認を求めるモード
  //   - approvalTimeoutMs: 60 秒 … 承認待ちの期限。パーク時の wakeAt（再起床時刻）計算に使われる
  //   - payloadDigest … プロンプト本文の SHA-256。同じ promptId の再送を冪等に扱うための指紋
  //   - deadlineMs … 指定時だけターン全体の期限を付ける（スプレッド構文で条件付きにプロパティを足している）
  async function promptApproval(
    server: Server,
    prompt: unknown[] = [{ type: 'text', text: 'write notes' }],
    deadlineMs?: number,
    toolProfile = 'hosted-workspace-files/1',
    definition: Record<string, unknown> = {},
    promptFields: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
        ...definition,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        ...(deadlineMs === undefined ? {} : { deadlineMs }),
        ...promptFields,
      })
      .expect(202);
    return clientId;
  }

  // Idles several periods inside the approval wait, so a park that must not
  // happen has had every chance to.
  //
  // 日本語
  // 承認待ちの中でアイドル期間を何周か過ごさせる。「起きてはいけないパーク」が起きる機会を十分に与えるため。
  // 【補足】HostedApprovalWaiters.wait（承認待ちの進入点）が呼ばれるのを待ってから 500ms 待つ。
  // idleSuspendMs を短く設定したテストで使い、その間にパークされなかったこと＝常駐維持を確かめる。
  // spy は finally で必ず戻す（mockRestore）ので、元の wait の振る舞いは変わらない。
  async function promptAndIdleInApproval(
    server: Server,
    prompt?: unknown[],
    toolProfile?: string,
  ): Promise<string> {
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    waiting.mockClear();
    try {
      const clientId = await promptApproval(
        server,
        prompt,
        undefined,
        toolProfile,
      );
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), {
        timeout: 5000,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return clientId;
    } finally {
      waiting.mockRestore();
    }
  }

  // A resident wait must not outlive its test: its live poll and its later
  // suspension would read and stamp the next test's shared state.
  //
  // 日本語
  // 常駐中の承認待ちをテストの後まで残してはいけない。残ると、そのライブポーリング（live poll）や
  // 後の一時停止が、次のテストの共有状態（state）を読み書きしてしまう。
  // 【補足】POST /session/:id/cancel でターンを取り消し、status が 404（セッションがハーネスから消えた）
  // になるまで待つ。テスト間の干渉（フレーキーな失敗）を防ぐための後始末。
  async function endResidentApproval(server: Server, clientId: string) {
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  }

  // An extension command whose one step runs a Shell command, which asks in
  // the default approval mode. Returns the Broker's command executions, the
  // Hook catalog reads, and the initial extension selection that installs the
  // command. With `hooks`, the extension brings a Hook catalog, as production
  // staging derives one from a package's hooks.
  //
  // 日本語
  // 拡張機能（extension）のコマンドで、1 ステップだけ Shell コマンドを実行するもの。default 承認モードでは
  // その実行前に承認が求められる。戻り値は Broker が実行したコマンドの記録、Hook カタログの読み取り記録、
  // そのコマンドをインストールする初期の拡張選択（initial selection）。`hooks` が true なら、本番の
  // ステージング処理がパッケージの hooks からカタログを導出するのと同様に、拡張が Hook カタログを持ち込む。
  // 【補足】処理の流れ:
  //   1. 一時ディレクトリに qwen-extension.json と commands/run.md（`!{printf parked}` を実行するコマンド）を作り tar.gz 化
  //   2. prepareManagedPackageImport でパッケージを取り込み、ManagedExtensionRuntime のキャッシュへアップロード
  //   3. Broker の hookControl / extensionControl / extensionCommand をスパイで差し替え、実 Runtime に委譲または記録
  //   4. モデルモックは初回に skill ツール（sample:run）を呼んで承認待ちに入り、再開時は 'resumed' を返す
  // 実ネットワークや実プロセスを使わずに「拡張コマンドの承認待ち → パーク → 再開」を再現するのが目的。
  async function mockCommandStepTurn(hooks = false): Promise<{
    commands: unknown[];
    catalogReads: unknown[];
    selection: Record<string, unknown>;
  }> {
    const source = path.join(state.root, 'command-extension');
    await mkdir(path.join(source, 'commands'), { recursive: true });
    await writeFile(
      path.join(source, 'qwen-extension.json'),
      JSON.stringify({ name: 'sample', version: '1.0.0' }),
    );
    await writeFile(
      path.join(source, 'commands', 'run.md'),
      '---\ndescription: Run one step\n---\n!{printf parked}',
    );
    const archive = path.join(state.root, 'command-extension.tar.gz');
    await createTar({ cwd: source, file: archive, gzip: true }, [
      'qwen-extension.json',
      'commands',
    ]);
    const target = { platform: 'linux', arch: 'any' } as const;
    const prepared = await prepareManagedPackageImport(
      archive,
      {
        sourceKind: 'extension',
        sourceDigest: createHash('sha256')
          .update(await readFile(archive))
          .digest('hex'),
        target,
        compilerVersion: 1,
      },
      { destination: path.join(state.root, 'command-compiled') },
    );
    const runtime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: path.join(state.root, 'command-runtime'),
      admitted: async (sessionId) => sessionId === SESSION_ID,
      idle: () => true,
      compile: async (root) =>
        (await compileManagedExtensionPackage(root, { target })).contributions,
      drain: async () => undefined,
      install: async () => undefined,
      ...(hooks
        ? { stage: async () => ({ mcpServers: [], hookCatalog: hookPin }) }
        : {}),
    });
    const catalogReads: unknown[] = [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        if (operation.kind !== 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            result: { success: true, outcome: 'success', duration: 0 },
          };
        catalogReads.push(operation.pin);
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog: {
            ...operation.pin,
            hooks: [
              {
                hookId: HookEventName.Notification,
                eventName: HookEventName.Notification,
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                config: { type: 'command' as const },
              },
            ],
          },
        };
      },
    );
    await runtime.cache.upload(
      prepared.packageDigest,
      createReadStream(prepared.archivePath),
    );
    mockApprovalTurn();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'extensionControl',
    ).mockImplementation(async (operation) => {
      switch (operation.kind) {
        case 'extension-status':
          return {
            ...(await runtime.operationStatus(
              SESSION_ID,
              operation.operationId,
            )),
          };
        case 'extension-prepare':
          return {
            ...(await runtime.prepare(
              SESSION_ID,
              operation.command,
              operation,
            )),
          };
        case 'extension-activate':
          return {
            ...(await runtime.activate(SESSION_ID, operation.operationId)),
          };
        default:
          throw new Error(`Unexpected extension operation: ${operation.kind}`);
      }
    });
    const commands: unknown[] = [];
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'extensionCommand',
    ).mockImplementation(async (operation) => {
      commands.push((operation.input as Record<string, unknown>)['command']);
      return {
        state: 'settled',
        result: {
          executionStatus: 'success',
          responseParts: [{ text: 'parked' }],
        },
      };
    });
    state.model.mockImplementation(
      async ({ toolTurn, resumeFromToolResults, signal }) => {
        if (resumeFromToolResults)
          return { text: 'resumed', model: 'test-model' };
        const call = {
          name: 'skill',
          callId: 'command-step-call',
          args: { skill: 'sample:run' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'test-model',
          signal,
        );
        throw new Error('The waiting command step unexpectedly continued.');
      },
    );
    return {
      commands,
      catalogReads,
      selection: {
        operationId: randomUUID(),
        actorKey: 'a'.repeat(64),
        expectedRevision: 0,
        extensions: [
          {
            extensionId: 'sample',
            packageRevision: 1,
            packageDigest: prepared.packageDigest,
          },
        ],
      },
    };
  }

  // A bare load must never answer the parked command step: answering writes
  // the plan's own skill call a result and destroys the continuation (R9-1).
  // Nor may it attach a Hooks Session, which no later load could then resume.
  // The extension configuration the plan pins cannot change meanwhile either.
  //
  // 日本語
  // 素の（bare）load は、パーク中のコマンドステップに決して応答してはならない。応答すると、計画（plan）に
  // 含まれる skill 呼び出し自体に結果が書き込まれ、継続情報（continuation）が壊れる（R9-1）。
  // また Hooks セッションを attach してもいけない（attach すると後のどの load でも再開できなくなる）。
  // 計画が固定（pin）している拡張設定も、その間に変更できてはならない。
  // 【補足】検証の流れ（hooks=false/true の 2 通り）:
  //   1. アイドル 150ms でパークさせ、wake 戳が 1 件記録・parkRefusals が空・status が 404 になることを確認
  //   2. passiveManagedRuntimeRecovery なしの素の /load は 409 hosted_turn_recovery_required を返し、
  //      ジャーナルに message/action/turn の新イベントを一切書かないことを確認
  //   3. passiveManagedRuntimeRecovery: true の /load（決定配送用の load）で再開し、
  //      その間の拡張設定変更は 409 hosted_turn_active で拒否されることを確認
  //   4. 承認（allow）を送ると、コマンドがちょうど 1 回（'printf parked'）実行され、モデルが
  //      resumeFromToolResults 付きで呼ばれて完了することを確認
  it.each([false, true])(
    'parks a command-step approval that a bare load leaves unanswered and the decision-delivery load resumes (hooks=%s)',
    async (hooks) => {
      state.wakeDispatch = true;
      state.actionParking = true;
      state.wakeStamps.length = 0;
      state.approvalSelections.set(SESSION_ID, {
        mode: 'default',
        revision: 0,
      });
      const fixture = await mockCommandStepTurn(hooks);
      const definition = {
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        initialSelection: fixture.selection,
      };
      try {
        const server = await app(true, undefined, true, { idleSuspendMs: 150 });
        const created = await headers(supertest(server).post('/session'))
          .send({
            ...definition,
            sessionId: SESSION_ID,
            sessionScope: 'thread',
            approvalMode: 'default',
            approvalTimeoutMs: 60_000,
          })
          .expect(200);
        const clientId = created.body.clientId as string;
        const prompt = [{ type: 'text', text: 'run the step' }];
        await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send({
            prompt,
            promptId: PROMPT_ID,
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(202);
        await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
          timeout: 5000,
        });
        expect(statsOf(server).parkRefusals).toEqual({});
        expect(fixture.catalogReads.length > 0).toBe(hooks);
        await vi.waitFor(
          async () => {
            expect((await statusOf(server, clientId)).status).toBe(404);
          },
          { timeout: 5000 },
        );
        const read = () =>
          LocalJsonlManagedSessionJournalStore.read({
            transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
            runtimeBaseDir: state.root,
            sessionKey: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              sessionId: SESSION_ID,
            },
          });
        const parked = await read();
        const bare = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        )
          .send(definition)
          .expect(409);
        expect(bare.body).toMatchObject({
          code: 'hosted_turn_recovery_required',
          reason: 'turn_unsettled',
        });
        const afterBare = await read();
        expect(
          afterBare.events
            .slice(parked.events.length)
            .filter((event) =>
              ['message.committed', 'action.changed', 'turn.settled'].includes(
                event.kind,
              ),
            ),
        ).toEqual([]);
        const requestId = afterBare.events.findLast(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'requested',
        )!.payload['requestId'] as string;
        expect(requestId).toMatch(/^command_approval_/);
        expect(fixture.commands).toEqual([]);
        const loaded = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        )
          .send({ ...definition, passiveManagedRuntimeRecovery: true })
          .expect(200);
        const resumedClient = loaded.body.clientId as string;
        const apply = await headers(
          supertest(server).post(
            `/session/${SESSION_ID}/extensions/management`,
          ),
        )
          .set('X-Qwen-Client-Id', resumedClient)
          .send({
            command: {
              ...fixture.selection,
              operationId: randomUUID(),
              expectedRevision: 1,
              extensions: [],
            },
          })
          .expect(409);
        expect(apply.body.code).toBe('hosted_turn_active');
        await headers(
          supertest(server).post(
            `/session/${SESSION_ID}/actions/${requestId}/resolve`,
          ),
        )
          .set('X-Qwen-Client-Id', resumedClient)
          .send({
            optionId: 'allow',
            inputRevision: 1,
            policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          })
          .expect(200);
        await vi.waitFor(
          async () => {
            expect((await statusOf(server, resumedClient)).body).toMatchObject({
              hasActivePrompt: false,
              recoveryBlocked: false,
            });
          },
          { timeout: 5000 },
        );
        expect(fixture.commands).toEqual(['printf parked']);
        expect(state.model).toHaveBeenLastCalledWith(
          expect.objectContaining({ resumeFromToolResults: expect.any(Array) }),
        );
        await vi.waitFor(
          async () => {
            expect((await statusOf(server, resumedClient)).status).toBe(404);
          },
          { timeout: 5000 },
        );
      } finally {
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // Stage 4 S5 pre-check (#18149): a native Hooks batch runs on the Hook
  // owner, so S5 depends on what the park's owner close leaves behind. A
  // command-step park on an extensions Session is the Hooks park that exists
  // before S5, and it rides the same config-scoped owner.
  //
  // 日本語
  // Stage 4 S5 の事前確認（#18149）: ネイティブ Hooks のバッチは Hook オーナー（owner）上で実行されるので、
  // S5 はパーク時のオーナー close が何を残すかに依存する。拡張セッションでのコマンドステップのパークは
  // S5 より前から存在する Hooks 付きパークであり、同じ config スコープのオーナーに乗っている。
  // 【補足】ここでの「オーナー」は Hook を実行する Runtime セッション（Broker の runtimeSessionId）。
  // 検証ポイント:
  //   - パーク前に PreToolUse が skill と run_shell_command の 2 回、同一オーナー上で実行される
  //   - そのオーナーは config スコープ（isHostedConfigScopedOwner）で、パーク時に release（破棄）ではなく
  //     releaseMount（マウントの返却＝handback）だけされる → 再開時に同じオーナーを再利用できる
  //   - 再開後は PreToolUse を再実行せず（記録済み結果を読み戻す）、PostToolUse だけが 1 回走る
  //   - 再開時のモデル履歴に元のユーザープロンプト（'run the step'）が残っている
  it('hands back a config-scoped Hook owner mount at park and resumes its Hooks on the same owner', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const fixture = await mockCommandStepTurn(true);
    const executions: Array<{ event: unknown; tool: unknown; owner: string }> =
      [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [HookEventName.PreToolUse, HookEventName.PostToolUse].map(
                (eventName) => ({
                  hookId: eventName,
                  eventName,
                  sequential: false,
                  async: false,
                  failClosed: true,
                  onceKey: null,
                  config: { type: 'command' as const },
                }),
              ),
            },
          };
        if (operation.kind === 'hook-execute')
          executions.push({
            event: operation.input['hook_event_name'],
            tool: Reflect.get(operation.input, 'tool_name'),
            owner: this.runtimeSessionId,
          });
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
    // 【補足】mountClaim を固定値にし、releaseMount（パーク時のマウント返却）がどの Runtime オーナーで呼ばれたかを handbacks に記録する。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'hook-owner-claim',
    );
    const handbacks: string[] = [];
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockImplementation(async function (this: HostedWorkspaceBroker) {
      handbacks.push(this.runtimeSessionId);
    });
    // 【補足】mockCommandStepTurn が設定したモデル実装（live）を包み、再開呼び出し時に渡された履歴（history）だけ記録する。
    const live = state.model.getMockImplementation()!;
    const resumedHistories: Array<readonly ChatRecord[]> = [];
    state.model.mockImplementation(async (input) => {
      if (input.resumeFromToolResults)
        resumedHistories.push(
          (input as { history?: readonly ChatRecord[] }).history ?? [],
        );
      return live(input);
    });
    const ownerOf = (contexts: unknown[]) =>
      contexts.map(
        (context) => (context as HostedWorkspaceBroker).runtimeSessionId,
      );
    const definition = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      initialSelection: fixture.selection,
    };
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const created = await headers(supertest(server).post('/session'))
        .send({
          ...definition,
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          approvalMode: 'default',
          approvalTimeoutMs: 60_000,
        })
        .expect(200);
      const clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'run the step' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      const owner = executions[0]?.owner;
      expect(executions).toEqual([
        { event: HookEventName.PreToolUse, tool: 'skill', owner },
        { event: HookEventName.PreToolUse, tool: 'run_shell_command', owner },
      ]);
      expect(isHostedConfigScopedOwner(owner)).toBe(true);
      expect(handbacks).toEqual([owner]);
      expect(
        ownerOf(
          vi.mocked(HostedWorkspaceBroker.prototype.release).mock.contexts,
        ),
      ).not.toContain(owner);

      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
      acquire.mockClear();
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ ...definition, passiveManagedRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        },
        { timeout: 5000 },
      );
      expect(fixture.commands).toEqual(['printf parked']);
      // The resumed batch reacquires the plan's Runtime on the same owner. The
      // completed PreToolUse occurrences are read back, not rerun, and the
      // approved step's PostToolUse runs once on that owner.
      //
      // 日本語
      // 再開されたバッチは、計画の Runtime を同じオーナー上で再取得（acquire）する。完了済みの PreToolUse は
      // 再実行せず読み戻し、承認されたステップの PostToolUse だけがそのオーナー上で 1 回実行される。
      expect(
        acquire.mock.calls.filter(
          (_, index) => ownerOf([acquire.mock.contexts[index]])[0] === owner,
        ),
      ).toContainEqual([{ runtimeBindingId: 'binding', generation: '1' }]);
      expect(executions).toEqual([
        { event: HookEventName.PreToolUse, tool: 'skill', owner },
        { event: HookEventName.PreToolUse, tool: 'run_shell_command', owner },
        { event: HookEventName.PostToolUse, tool: 'run_shell_command', owner },
      ]);
      expect(resumedHistories).toHaveLength(1);
      expect(
        resumedHistories[0].find(
          (record) =>
            record.type === 'user' && record.daemonPromptId === PROMPT_ID,
        )?.message?.parts,
      ).toEqual([{ text: 'run the step' }]);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).status).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // S5 (#18149 Stage 4): a two-call native batch on an extension's
  // config-scoped Hook owner. PreToolUse rewrites the first call's input, and
  // PermissionRequest allows the second with a rewrite of its own, so only the
  // first asks. Returns each Hook execution and the Session definition.
  //
  // 日本語
  // S5（#18149 Stage 4）: 拡張の config スコープ Hook オーナー上で、2 つの呼び出しを含むネイティブバッチを実行する。
  // PreToolUse は 1 つ目の呼び出しの入力を書き換え、PermissionRequest は 2 つ目を自身の書き換え付きで許可する。
  // そのため承認を求めるのは 1 つ目だけになる。戻り値は各 Hook の実行記録とセッション定義。
  // 【補足】具体例:
  //   - 呼び出し1 write_file(notes.txt, 'hello') → PreToolUse が content を 'hooked' に書き換え → ユーザー承認待ち
  //   - 呼び出し2 write_file(other.txt, 'hello') → PermissionRequest Hook が 'permitted' に書き換えて自動許可
  // 「Hook の判断結果を記録した上でパークし、再開時にその判断を読み戻して再実行しない」ことを確かめる土台。
  async function mockHooksNativeTurn(): Promise<{
    executions: Array<{ event: unknown; input: unknown; owner: string }>;
    handbacks: string[];
    definition: Record<string, unknown>;
  }> {
    const fixture = await mockCommandStepTurn(true);
    const executions: Array<{ event: unknown; input: unknown; owner: string }> =
      [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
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
          };
        const settled = {
          operationId: operation.operationId,
          state: 'settled' as const,
          result: { success: true, outcome: 'success' as const, duration: 0 },
        };
        if (operation.kind !== 'hook-execute') return settled;
        const event = operation.input['hook_event_name'];
        const input = Reflect.get(operation.input, 'tool_input') as
          | Record<string, unknown>
          | undefined;
        executions.push({ event, input, owner: this.runtimeSessionId });
        const output =
          event === HookEventName.PreToolUse &&
          input?.['file_path'] === 'notes.txt'
            ? {
                hookSpecificOutput: {
                  hookEventName: HookEventName.PreToolUse,
                  updatedInput: { file_path: 'notes.txt', content: 'hooked' },
                },
              }
            : event === HookEventName.PermissionRequest &&
                input?.['file_path'] === 'other.txt'
              ? {
                  hookSpecificOutput: {
                    hookEventName: HookEventName.PermissionRequest,
                    decision: {
                      behavior: 'allow',
                      updatedInput: {
                        file_path: 'other.txt',
                        content: 'permitted',
                      },
                    },
                  },
                }
              : undefined;
        if (!output) return settled;
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { ...settled.result, output },
        };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'hook-owner-claim',
    );
    const handbacks: string[] = [];
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockImplementation(async function (this: HostedWorkspaceBroker) {
      handbacks.push(this.runtimeSessionId);
    });
    // As the model driver does, a resumed round first completes the batch's
    // tool Hooks.
    //
    // 日本語
    // 本物のモデルドライバーと同様に、再開されたラウンドではまずバッチのツール Hook（PostToolUse など）を完了させる。
    state.model.mockImplementation(
      async ({ toolTurn, resumeFromToolResults, signal }) => {
        if (resumeFromToolResults) {
          await toolTurn!.resumeHookResults(
            resumeFromToolResults as Part[],
            'test-model',
            signal,
          );
          return { text: 'resumed', model: 'test-model' };
        }
        const calls = ['notes.txt', 'other.txt'].map((file) => ({
          name: 'write_file',
          callId: `call-${file}`,
          args: { file_path: file, content: 'hello' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        }));
        await toolTurn!.execute(
          calls,
          calls.map((call) => ({
            functionCall: { id: call.callId, name: call.name, args: call.args },
          })),
          'test-model',
          signal,
        );
        throw new Error('The waiting Turn unexpectedly continued.');
      },
    );
    return {
      executions,
      handbacks,
      definition: {
        managedSessionStore: store(),
        // Extensions run only on the Shell and MCP profiles, and a Shell
        // profile's native batch never captures (S8a).
        // （日本語）拡張は Shell と MCP のプロファイルでしか動かず、Shell プロファイルのネイティブバッチは
        // 計画をキャプチャしない（S8a）。そのため MCP プロファイルを使う。
        toolProfile: 'hosted-workspace-mcp/1',
        // The active extension set replaces these with its own, none here.
        // （日本語）有効な拡張セットがこれを自身の MCP サーバー一覧で置き換える（ここでは空）。
        mcpServers: [
          {
            serverId: 'demo',
            serverRevision: 1,
            definitionDigest: 'a'.repeat(64),
          },
        ],
        initialSelection: fixture.selection,
      },
    };
  }

  // 【補足】mockHooksNativeTurn の定義でセッションを作り、'write both' プロンプトを送って 2 呼び出しのバッチを開始する。戻り値は clientId。
  async function createHooksNativeSession(
    server: Server,
    definition: Record<string, unknown>,
  ): Promise<string> {
    const created = await headers(supertest(server).post('/session'))
      .send({
        ...definition,
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write both' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    return clientId;
  }

  // 【補足】ローカル JSONL ジャーナル（セッションの永続イベントログ）を読み出す。action.changed（承認要求の状態変化）や
  // turn.settled（ターン確定）などのイベントを検査し、承認要求の requestId を取り出すのに使う。
  const readJournal = () =>
    LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });

  // 【補足】ジャーナルから最新の「requested」状態の承認要求 ID を取り出し、POST /actions/:requestId/resolve で
  // 'allow' を送る。その後ターンが終わる（hasActivePrompt: false）まで待つ。
  //   - inputRevision / policyRevision … 承認ダイアログを出した時点の入力・ポリシー版。古い画面からの決定を弾くための楽観的チェック
  async function allowHooksNativeWait(
    server: Server,
    clientId: string,
  ): Promise<void> {
    const requestId = (await readJournal()).events.findLast(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    )!.payload['requestId'] as string;
    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/${requestId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      },
      { timeout: 5000 },
    );
  }

  // The resumed batch reads every PreToolUse and PermissionRequest decision
  // back, runs each call once with the input its Hooks left, and fires each
  // call's PostToolUse once on the same owner.
  //
  // 日本語
  // 再開されたバッチは PreToolUse と PermissionRequest の判断をすべて読み戻し、各呼び出しを Hook が残した入力で
  // 1 回ずつ実行し、各呼び出しの PostToolUse を同じオーナー上で 1 回ずつ発火する。
  // 【補足】executions の並びで「Hook が二重実行されていない」こと、Broker.execute に渡った入力が
  // 書き換え後（hooked / permitted）であることを確かめる。
  function expectHooksNativeResumed(
    executions: Array<{ event: unknown; input: unknown; owner: string }>,
  ): void {
    const owner = executions[0]?.owner;
    expect(isHostedConfigScopedOwner(owner)).toBe(true);
    const notes = { file_path: 'notes.txt', content: 'hello' };
    const hooked = { file_path: 'notes.txt', content: 'hooked' };
    const other = { file_path: 'other.txt', content: 'hello' };
    const permitted = { file_path: 'other.txt', content: 'permitted' };
    expect(executions).toEqual([
      { event: HookEventName.PreToolUse, input: notes, owner },
      { event: HookEventName.PreToolUse, input: other, owner },
      { event: HookEventName.PermissionRequest, input: hooked, owner },
      { event: HookEventName.PermissionRequest, input: other, owner },
      { event: HookEventName.PostToolUse, input: hooked, owner },
      { event: HookEventName.PostToolUse, input: permitted, owner },
    ]);
    expect(
      vi
        .mocked(HostedWorkspaceBroker.prototype.execute)
        .mock.calls.map(
          ([, payloadJson]) =>
            (JSON.parse(payloadJson) as { input: unknown }).input,
        ),
    ).toEqual([hooked, permitted]);
  }

  // 【補足】Hooks 付きネイティブ承認がパークでき（parkRefusals が空）、パーク時は config スコープのオーナーの
  // マウントだけを返却し、素の load は 409 で拒否、passive recovery の load で再開して Hook を再実行せずに完了することを検証する。
  it('parks a Hooks native approval on a config-scoped owner and resumes it without rerunning its Hooks', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const fixture = await mockHooksNativeTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await createHooksNativeSession(
        server,
        fixture.definition,
      );
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      expect(statsOf(server).parkRefusals).toEqual({});
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      const owner = fixture.executions[0]?.owner;
      expect(fixture.executions).toHaveLength(4);
      expect(fixture.handbacks).toEqual([owner]);
      expect(
        vi
          .mocked(HostedWorkspaceBroker.prototype.release)
          .mock.contexts.map(
            (context) => (context as HostedWorkspaceBroker).runtimeSessionId,
          ),
      ).not.toContain(owner);
      // A bare load must not answer the parked batch, which would destroy its
      // continuation (R9-1).
      // （日本語）素の load はパーク中のバッチに応答してはならない。応答すると継続情報が壊れる（R9-1）。
      const parked = await readJournal();
      const bare = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send(fixture.definition)
        .expect(409);
      expect(bare.body).toMatchObject({
        code: 'hosted_turn_recovery_required',
        reason: 'turn_unsettled',
      });
      expect(
        (await readJournal()).events
          .slice(parked.events.length)
          .filter((event) =>
            ['message.committed', 'action.changed', 'turn.settled'].includes(
              event.kind,
            ),
          ),
      ).toEqual([]);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ ...fixture.definition, passiveManagedRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      await allowHooksNativeWait(server, resumedClient);
      expectHooksNativeResumed(fixture.executions);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).status).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // A park is a crash at the wait point to the journal, so the same wait must
  // also survive its Harness dying in it.
  //
  // 日本語
  // ジャーナルから見ればパークは「待機点でのクラッシュ」と同じなので、同じ待機はハーネスがその最中に死んでも生き残らなければならない。
  // 【補足】HostedApprovalWaiters.wait を一度だけ HostedToolRecoveryRequiredError で失敗させてハーネスの死を模擬し、
  // recoveryBlocked: true になったのを確認後、マネージドセッションを close。別ハーネス（replacement = 新しい app()）で
  // driveRuntimeRecovery: true の load を行い、承認して同じ結果（expectHooksNativeResumed）になることを確かめる。
  it('takes a Hooks native approval over after its Harness dies in the wait', async () => {
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const fixture = await mockHooksNativeTurn();
    const wait = vi
      .spyOn(HostedApprovalWaiters.prototype, 'wait')
      .mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError('approval writer interrupted'),
      );
    try {
      const original = await app(true);
      const clientId = await createHooksNativeSession(
        original,
        fixture.definition,
      );
      await vi.waitFor(
        async () => {
          expect((await statusOf(original, clientId)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: 5000 },
      );
      await (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed.close();
      wait.mockRestore();
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({ ...fixture.definition, driveRuntimeRecovery: true })
        .expect(200);
      await allowHooksNativeWait(replacement, loaded.body.clientId as string);
      expectHooksNativeResumed(fixture.executions);
    } finally {
      wait.mockRestore();
      state.approvalSelections.clear();
    }
  });

  // Park teardown releases a Session-definition catalog's activation-scoped
  // owner, so its wait stays resident and is counted.
  //
  // 日本語
  // パークの後片付けは、セッション定義由来の Hook カタログが持つ activation スコープのオーナーを解放してしまう。
  // そのためその待機は常駐のままとなり、拒否理由として数えられる。
  // 【補足】hookCatalog をセッション定義で直接渡すと Hook オーナーは 'hooks-activation-…'（activation スコープ）になる。
  // これはパークで消えるため再開時に同じオーナーで Hook を続けられない → パークせず hooks_activation_owner として計上。
  it('counts a Session-definition Hook catalog as hooks_activation_owner and keeps the wait resident', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const fixture = await mockHooksNativeTurn();
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await createHooksNativeSession(server, {
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        hookCatalog: hookPin,
      });
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), {
        timeout: 5000,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fixture.executions[0]?.owner).toMatch(/^hooks-activation-/);
      expect(state.wakeStamps).not.toContainEqual(
        expect.objectContaining({ parkedTurn: expect.anything() }),
      );
      expect(statsOf(server).parkRefusals).toEqual({
        hooks_activation_owner: 1,
      });
      await endResidentApproval(server, clientId);
    } finally {
      waiting.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】パーキングの基本経路（ハッピーパス）を端から端まで検証するテスト。
  //   1. suspensionPlacementRelease を有効にし、プール所属インスタンス 'pod-a'（placementEpoch 1）でセッションを開始
  //   2. 承認待ちでアイドルになると HostedApprovalWaiters.park が 1 回呼ばれ、wake 戳が 1 件記録される
  //   3. 所有権の解放（ownershipReleases）が placement 情報付きで 1 回行われる → 他のハーネスが引き継げる状態になる
  //   4. wake 戳の parkedTurn.wakeAt は、承認期限（60 秒）より早いターン期限（30 秒、input.accepted.deadline）になる
  //   5. placementEpoch 2 で driveRuntimeRecovery の load → allow を送ると、承認要求は 1 件のまま（再度尋ねない）、
  //      Broker.execute もちょうど 1 回（二重実行しない）
  it('parks a recoverable approval, releases placement, and resumes through cold recovery', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.suspensionPlacementRelease = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const park = vi.spyOn(HostedApprovalWaiters.prototype, 'park');
    mockApprovalTurn();
    try {
      const server = await app(true, 'pod-a', true, { idleSuspendMs: 150 });
      // The Turn deadline lands before the 60s approval expiry.
      // （日本語）ターン期限（30 秒）は 60 秒の承認期限より先に来る。
      const clientId = await promptApproval(
        server,
        undefined,
        30_000,
        'hosted-workspace-files/1',
        {
          managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
          harnessPlacement: {
            instanceId: 'pod-a',
            bootId: BOOT_ID,
            placementEpoch: 1,
          },
        },
      );
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      expect(state.model).toHaveBeenCalled();
      expect(park).toHaveBeenCalledOnce();
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      expect(state.ownershipReleases).toHaveLength(1);
      expect(state.ownershipReleases[0]).toMatchObject({
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        placementEpoch: 1,
      });

      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const deadline = journal.events.find(
        (event) =>
          event.kind === 'input.accepted' &&
          event.payload['turnId'] === PROMPT_ID,
      )!.payload['deadline'];
      expect(deadline).toEqual(expect.any(Number));
      expect(state.wakeStamps[0]).toEqual({
        pending: false,
        dueAt: 0,
        parkedTurn: {
          promptId: PROMPT_ID,
          wakeAt: deadline,
          approvalRevision: 0,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
          harnessPlacement: {
            instanceId: 'pod-a',
            bootId: BOOT_ID,
            placementEpoch: 2,
          },
          driveRuntimeRecovery: true,
        })
        .expect(200);
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      const after = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requested = after.events.filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requested).toHaveLength(1);
      expect(requested[0].payload['requestId']).toBe(requestId);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      // The reloaded resident suspends on its own; let it go before the next
      // test reads the shared wake stamps.
      // （日本語）再ロードされた常駐セッションは自力で再び一時停止する。次のテストが共有の wake 戳を読む前に、ここで手放させる。
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.suspensionPlacementRelease = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】「パークされるまで待つ → 承認要求 ID をジャーナルから取得 → loadFlags 付きで /load（コールドリカバリ）→
  // allow で決定 → ターン完了 → 再びアイドル停止して 404」までを一括で行うヘルパー。
  // loadFlags には driveRuntimeRecovery（能動的な回復）か passiveManagedRuntimeRecovery（決定配送時の受動的な回復）を渡す。
  async function allowParkedApproval(
    server: Server,
    clientId: string,
    loadFlags: Record<string, unknown>,
  ): Promise<void> {
    await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
      timeout: 5000,
    });
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const requestId = journal.events.findLast(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    )!.payload['requestId'] as string;
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store(), ...loadFlags })
      .expect(200);
    const resumedClient = loaded.body.clientId as string;
    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/${requestId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', resumedClient)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, resumedClient)).body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      },
      { timeout: 5000 },
    );
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, resumedClient)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  }

  // Stage 1 pre-check (#18149): image-only Prompts may park only if a
  // cold-recovered Turn still hands the model its original image.
  //
  // 日本語
  // Stage 1 の事前確認（#18149）: 画像だけのプロンプトをパークしてよいのは、コールドリカバリしたターンが
  // 元の画像をモデルに渡せる場合に限る。
  // 【注意: 実装との差異】このコメントは画像プロンプトの話だが、直下のテストは ingest 配送モードのパークマーカー順序を
  // 検証している。画像の検証は次の 'resumes a parked approval with the original image still in its history' が担う。
  // 【補足】直下のテストの内容: イベント配送モードが ingest（イベントをストアへ取り込ませる方式）のターンでは、
  // 所有権遷移が quiesce（静止）→ seal（封印）→ ingest:parked（パークマーカー送信）→ release（解放）の順になることを確認する。
  // 解放後ではマーカーを送る権限がなく、封印前ではまだ状態が確定していないため、この順序が重要。
  it('posts the park marker of an ingested Turn between the seal and the placement release', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.suspensionPlacementRelease = true;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, 'pod-a', true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(
        server,
        undefined,
        30_000,
        'hosted-workspace-files/1',
        {
          managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
          harnessPlacement: {
            instanceId: 'pod-a',
            bootId: BOOT_ID,
            placementEpoch: 1,
          },
        },
        { eventDelivery: { mode: 'ingest', turnId: 'turn_ingest' } },
      );
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );

      expect(state.ownershipTransitions).toEqual([
        'quiesce',
        'seal',
        'ingest:parked',
        'release',
      ]);
      expect(state.ingestRequests[0]).toMatchObject({
        turnId: 'turn_ingest',
        promptId: PROMPT_ID,
      });
      expect(state.ingestRequests.at(-1)).toMatchObject({ end: 'parked' });
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.suspensionPlacementRelease = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】テキスト＋PNG 画像のプロンプトをパーク→コールドリカバリで再開し、再開時のモデル履歴に元の画像
  // （inlineData として base64）が残っていることを確認する。画像を失うとモデルが文脈を誤るため。
  it('resumes a parked approval with the original image still in its history', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const live = state.model.getMockImplementation()!;
    const resumedHistories: Array<readonly ChatRecord[]> = [];
    state.model.mockImplementation(async (input) => {
      if (input.resumeFromToolResults)
        resumedHistories.push(
          (input as { history?: readonly ChatRecord[] }).history ?? [],
        );
      return live(input);
    });
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString(
      'base64',
    );
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, [
        { type: 'text', text: 'write notes' },
        { type: 'image', mimeType: 'image/png', data: image },
      ]);
      await allowParkedApproval(server, clientId, {
        driveRuntimeRecovery: true,
      });
      expect(resumedHistories).toHaveLength(1);
      const user = resumedHistories[0].find(
        (record) =>
          record.type === 'user' && record.daemonPromptId === PROMPT_ID,
      );
      expect(user?.message?.parts).toEqual([
        { text: 'write notes' },
        { inlineData: { data: image, mimeType: 'image/png' } },
      ]);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // Stage 1 pre-check (#18149): decision delivery cold-loads a Workspace
  // Session with only the passive recovery flag, and that load must take the
  // parked Turn over.
  //
  // 日本語
  // Stage 1 の事前確認（#18149）: 決定の配送（decision delivery）は、受動的回復フラグ（passiveManagedRuntimeRecovery）だけを
  // 付けて Workspace セッションをコールドロードする。その load がパーク中のターンを引き継がなければならない。
  it('resumes a parked approval through the passive load decision delivery sends', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server);
      await allowParkedApproval(server, clientId, {
        passiveManagedRuntimeRecovery: true,
      });
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      expect(state.model).toHaveBeenLastCalledWith(
        expect.objectContaining({ resumeFromToolResults: expect.any(Array) }),
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】パーク→コールドリカバリ後に 'deny'（拒否）を送った場合、封印済みのツール呼び出しが一度も実行されない
  // （Broker.execute が呼ばれない）ことを検証する。拒否の決定が再開経路でも正しく尊重されることの確認。
  it('denies a parked approval after cold recovery without executing the sealed call', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, undefined, 30_000);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          optionId: 'deny',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      // Deny executes the sealed call zero times.
      // （日本語）拒否された場合、封印済みの呼び出しは 0 回実行される（＝実行されない）。
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      const after = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requested = after.events.filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requested).toHaveLength(1);
      expect(requested[0].payload['requestId']).toBe(requestId);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
      // No later stamp carries a parkedTurn for the denied prompt.
      // （日本語）拒否されたプロンプトの parkedTurn を持つ wake 戳が後から追加されていない（最初のパーク時の 1 件だけ）。
      expect(
        state.wakeStamps.filter(
          (stamp) =>
            (stamp as { parkedTurn?: { promptId: string } }).parkedTurn
              ?.promptId === PROMPT_ID,
        ),
      ).toHaveLength(1);
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】パーク中に承認モードが default → auto-edit（ファイル編集は自動許可）に変わった場合、
  // 手動の resolve なしでも、再開したドライバーが新しいモードを読み直してユーザーの代わりに許可し、
  // ツールが 1 回だけ実行されることを検証する。state.approvalSelections はコントロールプレーンの承認モード設定の模擬。
  it('resumes a parked approval through a mode change that allows on behalf', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, undefined, 30_000);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      // The mode change unparks at the control plane; the recovered driver
      // must re-read the new selection and allow on the user's behalf.
      // （日本語）モード変更はコントロールプレーン側でパークを解除する。回復したドライバーは新しい選択を読み直し、
      // ユーザーの代わりに許可しなければならない。
      state.approvalSelections.set(SESSION_ID, {
        mode: 'auto-edit',
        revision: 1,
      });
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      // No manual resolve: the live poll allowed on behalf under the new mode.
      // （日本語）手動の resolve はしていない。ライブポーリング（承認モードの定期確認）が新しいモードで代理許可した。
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】承認期限 1.5 秒でパークさせ、2 秒待って期限を過ぎてから load すると、再開したドライバーが
  // Action を expired（期限切れ）で終わらせ、ツールは実行されないことを検証する。パーク中は Harness にタイマーが
  // 無いので、期限切れの判定は再開時に行われる必要がある。
  it('ends a parked approval expired once the wake time passes', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const prompt = [{ type: 'text', text: 'write notes' }];
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          approvalMode: 'default',
          approvalTimeoutMs: 1_500,
        })
        .expect(200);
      const clientId = created.body.clientId as string;
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          deadlineMs: 30_000,
        })
        .expect(202);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      // Outlive the approval expiry: the sweep dispatches as usual once
      // retry_after passes, and the resumed driver ends the Action expired.
      // （日本語）承認期限より長く待つ。retry_after を過ぎるとスイープ（定期掃除）が通常どおり配送し、
      // 再開されたドライバーが Action を expired で終わらせる。
      await sleep(2_000);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        journal.events.some(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'expired',
        ),
      ).toBe(true);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】コールドリカバリした承認待ちを決定しないまま放置すると、次のアイドルで再びパークされること（2 回目のパーク）、
  // 2 回目の wake 戳が 1 回目と同一であること、その後 1 回の allow でツールがちょうど 1 回実行されることを検証する。
  // 何度パーク/再開を繰り返しても、承認要求や実行が増殖しないことの確認。
  it('parks a cold-recovered approval wait again on the next idle', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const park = vi.spyOn(HostedApprovalWaiters.prototype, 'park');
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, undefined, 30_000);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      expect(park).toHaveBeenCalledOnce();
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );

      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;

      // Cold-load without resolving: the rebuilt wait keeps the original
      // registration, so the next idle parks it a second time.
      // （日本語）決定せずにコールドロードする。再構築された待機は元の登録（期限など）を保持するので、次のアイドルで 2 度目のパークになる。
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(2), {
        timeout: 5000,
      });
      expect(park).toHaveBeenCalledTimes(2);
      expect(state.wakeStamps[1]).toEqual(state.wakeStamps[0]);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
      expect(statsOf(server).cleanSuspensions).toBe(2);

      // One Allow after the second park still executes the tool exactly once.
      // （日本語）2 度目のパーク後に 1 回 Allow しても、ツールはちょうど 1 回だけ実行される。
      const reloaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', reloaded.body.clientId as string)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, reloaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      const after = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requested = after.events.filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requested).toHaveLength(1);
      expect(requested[0].payload['requestId']).toBe(requestId);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, reloaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      park.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】wakeAt（パーク後にコントロールプレーンが起こしに来る時刻）は「承認期限とターン期限の早い方」に丸められる（clamp）。
  // ここではターン期限 120 秒 > 承認期限 60 秒なので、wakeAt が約 60 秒後（55〜60 秒の範囲）になることを確認する。
  it('parks with the approval expiry when it precedes the Turn deadline', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      // The deadline lies past the 60s approval expiry: the clamp must wake
      // at the expiry, not at the deadline.
      // （日本語）期限は 60 秒の承認期限より後にある。clamp により、期限ではなく承認期限の時刻に起床しなければならない。
      const clientId = await promptApproval(server, undefined, 120_000);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      const wakeAt = (state.wakeStamps[0] as { parkedTurn: { wakeAt: number } })
        .parkedTurn.wakeAt;
      expect(wakeAt).toBeGreaterThan(Date.now() + 55_000);
      expect(wakeAt).toBeLessThanOrEqual(Date.now() + 60_000);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】SSE のイベントストリーム（GET /session/:id/events）を読んでいるクライアントがいても、承認待ちはパークされることを検証する。
  // 通常のアイドル停止では接続中のストリームが停止を妨げるが、パークでは例外扱いとし、後片付け（teardown）で
  // ストリームを終了させる。fetch + ReadableStream のリーダーで done（ストリーム終端）を受け取ったことを ended で確認する。
  it('parks an approval while an event stream reader is attached', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const server = await app(true, undefined, true, { idleSuspendMs: 500 });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const stream = new AbortController();
    try {
      const clientId = await promptApproval(server, undefined, 30_000);
      const opened = await fetch(
        `http://127.0.0.1:${address.port}/session/${SESSION_ID}/events`,
        {
          headers: {
            'X-Qwen-Harness-Protocol-Version': '1',
            'X-Qwen-Harness-Boot-Id': BOOT_ID,
            'X-Qwen-Client-Id': clientId,
          },
          signal: stream.signal,
        },
      );
      expect(opened.status).toBe(200);
      let ended = false;
      void (async () => {
        const reader = opened.body!.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) {
            ended = true;
            break;
          }
        }
      })();
      // The park exemption ends the attached stream in teardown instead of
      // refusing the park across every idle period.
      // （日本語）パークの例外規定により、アイドル期間のたびにパークを拒否するのではなく、接続中のストリームを後片付けで終了させる。
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(() => expect(ended).toBe(true), { timeout: 5000 });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      expect(statsOf(server).cleanSuspensions).toBe(1);
    } finally {
      stream.abort();
      server.closeAllConnections();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】ターン期限 1.5 秒でパークし 2 秒待つ。パーク時にターン期限タイマーを解除していないと、メモリから降ろした
  // はずの常駐ターンのタイマーが後から発火して turn.settled（終端確定）を書いてしまい、再開できなくなる。
  // ジャーナルに turn.settled が 0 件であることでタイマー解除を確認する。
  it('clears the Turn deadline timer at the park so no late abort settles the sealed Turn', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, undefined, 1_500);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      // Outlive the original deadline: the cleared timer must not fire a
      // terminal settlement from the dropped resident.
      // （日本語）元の期限より長く待つ。解除済みのタイマーが、手放した常駐ターンから終端確定を発火してはならない。
      await sleep(2_000);
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        journal.events.filter((event) => event.kind === 'turn.settled'),
      ).toHaveLength(0);
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】Workspace プロファイルのパークは Runtime リース（実行環境の借用権）を保持したままにする。
  // パーク時に Broker.release（リース返却）が呼ばれず、再開したターンがその保持された Runtime 上で
  // ツールを 1 回実行することを検証する。リースを返すと再開時に別環境になり、ファイル状態などが失われうる。
  it('parks while retaining the runtime lease the resumed Turn executes against', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, undefined, 30_000);
      // The lease shape a workspace-profile park holds in production.
      // （日本語）本番で Workspace プロファイルのパークが保持するリースの形。テストでは wakeDeps.last 経由でセッションに直接設定する。
      (
        wakeDeps.last as {
          session: {
            runtimeLeaseHeld?: { promptId: string; runtimeSessionId: string };
          };
        }
      ).session.runtimeLeaseHeld = {
        promptId: PROMPT_ID,
        runtimeSessionId: hostedRuntimeSessionId(PROMPT_ID),
      };
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      // The retain clause skips the handback for the parked prompt.
      // （日本語）保持（retain）条件により、パーク中のプロンプトについては返却（handback）がスキップされる。
      expect(release).not.toHaveBeenCalled();

      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      const after = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requested = after.events.filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requested).toHaveLength(1);
      expect(requested[0].payload['requestId']).toBe(requestId);
      // The resumed Turn still executes against the retained runtime.
      // （日本語）再開されたターンは保持された Runtime に対して実行される。
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(server, loaded.body.clientId as string)).status,
          ).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      release.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  it('keeps an approval resident when Action parking is not advertised', async () => {
    // Wake dispatch stays on so only the Action parking grant gates the park.
    // （日本語）wake 配送は有効のままにして、Action パーキングの許可（ストアが supportsActionParking を広告しているか）
    // だけがパークの可否を決めるようにする。
    // 【補足】広告されていなければ常駐のまま、parkRefusals.capability_not_advertised に計上されることを検証する。
    state.wakeDispatch = true;
    state.actionParking = false;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 1 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptAndIdleInApproval(server);
      expect(state.wakeStamps).toEqual([]);
      expect(statsOf(server).cleanSuspensions).toBe(0);
      expect(
        statsOf(server).parkRefusals.capability_not_advertised,
      ).toBeGreaterThan(0);
      await endResidentApproval(server, clientId);
    } finally {
      state.wakeDispatch = false;
      state.approvalSelections.clear();
    }
  });

  // S2 (#18149): a certified background hold seals beside the park
  // certificate only when the control plane advertises the pair.
  //
  // 日本語
  // S2（#18149）: 証明済みのバックグラウンド保持（background hold、バックグラウンドで動くシェル等）は、
  // コントロールプレーンがその組み合わせ（backgroundActionParking）を広告している場合に限り、パーク証明と並べて封印される。
  // 【補足】advertised=false: 証明は取得されるがパークせず、eligibilityFailures（資格判定失敗）が増える。
  //        advertised=true: パークされ、wake 戳に backgroundHeld: true が付き、再開後に 1 回だけ実行される。
  // backgroundSuspensionCertificate はモックで常に true（保持中のバックグラウンド処理は安全に停止可能）を返す。
  it.each([true, false])(
    'parks an approval beside a certified background hold only when the pair is advertised (%s)',
    async (advertised) => {
      state.wakeDispatch = true;
      state.actionParking = true;
      state.runtimeObservation = true;
      state.backgroundActionParking = advertised;
      state.wakeStamps.length = 0;
      state.approvalSelections.set(SESSION_ID, {
        mode: 'default',
        revision: 0,
      });
      const cleanup = await import('./hosted-turn-cleanup.js');
      const certificate = vi
        .spyOn(cleanup, 'backgroundSuspensionCertificate')
        .mockResolvedValue(true);
      mockApprovalTurn();
      try {
        const server = await app(true, undefined, true, {
          idleSuspendMs: 150,
        });
        if (!advertised) {
          const clientId = await promptAndIdleInApproval(server);
          expect(certificate).toHaveBeenCalled();
          expect(state.wakeStamps).toEqual([]);
          expect(statsOf(server).cleanSuspensions).toBe(0);
          expect(statsOf(server).eligibilityFailures).toBeGreaterThan(0);
          await endResidentApproval(server, clientId);
          return;
        }
        const clientId = await promptApproval(server);
        await allowParkedApproval(server, clientId, {
          driveRuntimeRecovery: true,
        });
        expect(state.wakeStamps[0]).toEqual({
          pending: false,
          dueAt: 0,
          backgroundHeld: true,
          parkedTurn: expect.objectContaining({ promptId: PROMPT_ID }),
        });
        expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
          1,
        );
      } finally {
        certificate.mockRestore();
        state.wakeDispatch = false;
        state.actionParking = false;
        state.runtimeObservation = false;
        state.backgroundActionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // P0 (#18149): decision delivery sends a Session with no Workspace a plain
  // load, which refuses an unsettled Turn. Such a Session never parks because
  // it has no approval policy: its tool calls never ask, so no Action waits.
  //
  // 日本語
  // P0（#18149）: 決定の配送は、Workspace を持たないセッションには素の load を送る。素の load は未確定ターンを拒否する。
  // そのようなセッションは承認ポリシーを持たないので決してパークしない: ツール呼び出しが承認を求めず、待機する Action が無いため。
  // 【補足】メモリ書き込み（context_remember）でも Action が開かれないことを確認する。
  it('opens no Action on a Session with no Workspace, even for a memory write', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    state.memory.mockImplementation(async (query: { operation: string }) =>
      query.operation === 'binding'
        ? { enabled: true, memoryStoreId: 'memstore_personal' }
        : { status: 'stored', memoryId: 'entry' },
    );
    state.model.mockImplementation(async (input) => {
      await input.toolTurn!.declarations(input.signal);
      const call = {
        name: 'context_remember',
        callId: 'call-remember',
        args: { content: 'remember this' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await input.toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        input.signal,
      );
      return { text: 'remembered', model: 'test-model' };
    });
    // 【補足】toolProfile を渡さない（Workspace なし）セッションで context_remember を実行し、ターンが completed で終わり、
    // action.changed が 1 件も無い・承認待ち（wait）に入らない・parkedTurn 付きの wake 戳も無いことを確認する。
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          memoryStoreId: 'memstore_personal',
          approvalMode: 'default',
          approvalTimeoutMs: 60_000,
        })
        .expect(200);
      const prompt = [{ type: 'text', text: 'remember my preference' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(1), {
        timeout: 5000,
      });
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        journal.events.find((event) => event.kind === 'turn.settled')?.payload[
          'outcome'
        ],
      ).toBe('completed');
      expect(
        journal.events.filter((event) => event.kind === 'action.changed'),
      ).toEqual([]);
      expect(waiting).not.toHaveBeenCalled();
      expect(state.wakeStamps).not.toContainEqual(
        expect.objectContaining({ parkedTurn: expect.anything() }),
      );
    } finally {
      waiting.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】チームリード用プロファイル（hosted-workspace-team-lead/1、子エージェントを束ねる役）の承認待ちはパークできず、
  // 拒否理由 team_lead_profile が「何度アイドル停止を試みても 1 回だけ」数えられることを検証する（統計の水増し防止）。
  it('counts why a team-lead approval cannot park', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptAndIdleInApproval(
        server,
        undefined,
        'hosted-workspace-team-lead/1',
      );
      expect(state.wakeStamps).toEqual([]);
      const stats = statsOf(server);
      expect(stats.cleanSuspensions).toBe(0);
      // The wait idled through several suspension attempts but counts once.
      // （日本語）待機は何度も一時停止の試行をまたいでアイドルしたが、数えるのは 1 回だけ。
      expect(stats.parkRefusals).toEqual({ team_lead_profile: 1 });
      await endResidentApproval(server, clientId);
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // Decision 8 (#18149): public-children Shell waits already park, so their
  // continuation is pinned for every outcome, both after a park and after the
  // Harness dies in the wait. S8a brings version-0 public Shell Sessions to
  // the same continuation.
  //
  // 日本語
  // Decision 8（#18149）: public-children（公開子エージェント）の Shell 待機はすでにパークできるので、その継続情報は
  // パーク後とハーネスが待機中に死んだ後の両方で、あらゆる結末について固定されている。S8a は version-0 の公開 Shell
  // セッションにも同じ継続情報を適用する。
  // 【補足】publicShellSession は captureBytes（ツール出力の公開／キャプチャ上限）を持つ「publication レーン」の定義。
  const publicShellSession = {
    toolProfile: 'hosted-workspace-shell/1',
    captureBytes: 1024 * 1024,
    publicChildAgentsVersion: 1,
  };
  // Without tool publication the definition pins no captureBytes, so the
  // Session runs the older Shell lane: a deferred prepare, and output admitted
  // through the Session's own publisher.
  //
  // 日本語
  // ツール出力の公開（publication）が無いと定義は captureBytes を固定しないので、セッションは旧来の Shell レーンで動く:
  // prepare が遅延され、出力はセッション自身の publisher（HostedShellPublisher）経由で受け入れられる。
  const publicShellLaneSession = {
    toolProfile: 'hosted-workspace-shell/1',
    publicChildAgentsVersion: 1,
  };
  // 【補足】バージョン（public-children / version-0）× レーン（publication / Shell）の 4 通りのセッション定義表。
  // 後述の it.each がこれを総当たりで使う。`as const` でリテラル型として固定し、キーを型安全に引けるようにしている。
  const shellSessions = {
    'public-children': {
      publication: publicShellSession,
      Shell: publicShellLaneSession,
    },
    'version-0': {
      publication: {
        toolProfile: 'hosted-workspace-shell/1',
        captureBytes: 1024 * 1024,
      },
      Shell: { toolProfile: 'hosted-workspace-shell/1' },
    },
  } as const;

  // 【補足】指定のセッション定義（既定は publication レーン）で Shell 承認待ちのターンを開始する。戻り値は clientId。
  async function promptPublicShellApproval(
    server: Server,
    approvalTimeoutMs = 60_000,
    definition: Record<string, unknown> = {},
    session: Record<string, unknown> = publicShellSession,
  ): Promise<string> {
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...session,
        ...definition,
        approvalMode: 'default',
        approvalTimeoutMs,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'run the Shell' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    return clientId;
  }

  // 【補足】承認待ちに入る前に保存された継続情報（findHostedApprovalContinuation の戻り値を saved スパイで捕捉）から、
  // 計画の 1 番目の呼び出し（run_shell_command）とその入力を取り出す。
  async function savedShellCall(
    saved: Awaited<ReturnType<typeof mockPublicShellApproval>>['saved'],
    shellLane = false,
  ) {
    const continuation = (await saved.mock.results[0]!.value) as Awaited<
      ReturnType<typeof approvalContinuation.findHostedApprovalContinuation>
    >;
    const call = continuation!.plan.calls[0]!;
    expect(call.call.name).toBe('run_shell_command');
    // The Shell lane has no publication, and its plan says so explicitly.
    // （日本語）Shell レーンには publication が無く、計画にも明示的に null と書かれている。
    expect(call.publicationId).toEqual(shellLane ? null : expect.any(String));
    return { call, input: continuation!.inputs[0]!.input };
  }

  const readSessionJournal = () =>
    LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });

  // Prompts an approval on `session` and takes its wait away from this
  // Harness: by a park, or by a Harness death that leaves the Turn to cold
  // recovery. Returns the Harness that serves the load.
  //
  // 日本語
  // `session` 上で承認を求め、その待機をこのハーネスから取り上げる。方法はパーク、またはターンをコールドリカバリに
  // 委ねるハーネスの死。load を処理するハーネスを返す。
  // 【補足】'park' の場合: wake 配送とパーキングを有効化してアイドル 150ms でパークさせ、同じサーバーを返す。
  // 'Harness death' の場合: wait を HostedToolRecoveryRequiredError で失敗させ、マネージドセッションを close した上で
  // 新しいハーネス（app(true)）を返す。どちらの経路でも以後の決定処理が同じ結果になることを比較するための共通化。
  async function interruptApproval(
    interruption: 'park' | 'Harness death',
    session: Record<string, unknown>,
    approvalTimeoutMs = 60_000,
  ): Promise<Server> {
    const parks = interruption === 'park';
    state.wakeDispatch = parks;
    state.actionParking = parks;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const wait = parks
      ? undefined
      : vi
          .spyOn(HostedApprovalWaiters.prototype, 'wait')
          .mockRejectedValueOnce(
            new HostedToolRecoveryRequiredError('approval writer interrupted'),
          );
    try {
      const original = await app(
        true,
        undefined,
        true,
        parks ? { idleSuspendMs: 150 } : undefined,
      );
      const clientId = await promptPublicShellApproval(
        original,
        approvalTimeoutMs,
        {},
        session,
      );
      if (parks) {
        await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
          timeout: 5000,
        });
        await vi.waitFor(
          async () => {
            expect((await statusOf(original, clientId)).status).toBe(404);
          },
          { timeout: 5000 },
        );
        expect(state.wakeStamps[0]).toMatchObject({
          parkedTurn: { promptId: PROMPT_ID },
        });
        expect(statsOf(original).parkRefusals).toEqual({});
        return original;
      }
      await vi.waitFor(
        async () => {
          expect((await statusOf(original, clientId)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: 5000 },
      );
      await (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed.close();
      return await app(true);
    } finally {
      wait?.mockRestore();
    }
  }

  // Cold-loads the interrupted Turn and answers its wait; resolves once the
  // resumed Turn has settled.
  //
  // 日本語
  // 中断されたターンをコールドロードし、その待機に応答する。再開されたターンが確定したら解決する。
  // 【補足】outcome ごとの動き:
  //   - 'allow' / 'deny': /actions/:requestId/resolve で決定を送る
  //   - 'expiry': load 前に 2 秒待ち、承認期限（呼び出し側で 1.5 秒に設定）を過ぎさせる
  //   - 'mode change': 承認モードを yolo（すべて自動許可）に変え、ライブポーリングに代理許可させる
  async function decideAfterLoad(
    server: Server,
    session: Record<string, unknown>,
    outcome: 'allow' | 'deny' | 'expiry' | 'mode change' = 'allow',
  ): Promise<{ resumedClient: string; requestId: string }> {
    if (outcome === 'expiry') await sleep(2_000);
    if (outcome === 'mode change')
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 1 });
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        ...session,
        driveRuntimeRecovery: true,
      })
      .expect(200);
    const resumedClient = loaded.body.clientId as string;
    const requestId = (await readSessionJournal()).events.findLast(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    )!.payload['requestId'] as string;
    if (outcome === 'allow' || outcome === 'deny')
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: outcome,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, resumedClient)).body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      },
      { timeout: 5000 },
    );
    return { resumedClient, requestId };
  }

  // The decision prepared the saved reservation once, on the Session's lane,
  // and started it once.
  //
  // 日本語
  // 決定により、保存済みの予約（reservation）がセッションのレーン上で 1 回だけ prepare され、1 回だけ開始された。
  // 【補足】Shell レーンなら旧 API（prepare / execute）、publication レーンなら v3 API（prepareV3 / executeV3）が
  // 使われ、保存済み計画の ID・ダイジェスト（requestDigest 等）がそのまま渡されること＝計画を作り直していないことを確認する。
  async function expectSavedShellPrepare(
    mocks: Awaited<ReturnType<typeof mockPublicShellApproval>>,
    shellLane: boolean,
  ): Promise<Record<string, unknown>> {
    const { call, input } = await savedShellCall(mocks.saved, shellLane);
    if (shellLane) {
      expect(mocks.prepareV3).not.toHaveBeenCalled();
      expect(mocks.prepare).toHaveBeenCalledOnce();
      expect(mocks.prepare).toHaveBeenCalledWith(
        call.runtimeCallId,
        call.requestDigest,
        managedToolDigest(input),
        PROMPT_ID,
      );
      expect(mocks.execute).toHaveBeenCalledOnce();
    } else {
      expect(mocks.prepareV3).toHaveBeenCalledOnce();
      expect(mocks.prepareV3).toHaveBeenCalledWith(
        call.runtimeCallId,
        call.argsDigest,
        call.requestDigest,
        call.publicationId,
        PROMPT_ID,
      );
      expect(mocks.executeV3).toHaveBeenCalledOnce();
    }
    return input;
  }

  // The reloaded resident suspends on its own; let it go before the next
  // test reads the shared wake stamps.
  //
  // 日本語
  // 再ロードされた常駐セッションは自力で一時停止する。次のテストが共有の wake 戳を読む前に手放させる。
  async function awaitResumedSuspension(server: Server, client: string) {
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, client)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  }

  // 【補足】組み合わせテスト: バージョン 2 × 結末 4（allow/deny/expiry/mode change）× 中断方法 2（park/Harness death）
  // × レーン 2 ＝ 32 ケース。flatMap で全組み合わせのタプル配列を作り、it.each で展開している。
  // どの組み合わせでも、許可系なら保存済み計画どおり 1 回だけ実行、拒否・期限切れなら一切実行しないこと、
  // 承認要求が 1 件のままであることを検証する。
  it.each(
    (['public-children', 'version-0'] as const).flatMap((version) =>
      (['publication', 'Shell'] as const).flatMap((lane) =>
        (['park', 'Harness death'] as const).flatMap((interruption) =>
          (['allow', 'deny', 'expiry', 'mode change'] as const).map(
            (outcome) => [version, outcome, interruption, lane] as const,
          ),
        ),
      ),
    ),
  )(
    'settles a %s Shell approval through %s after a %s on the %s lane',
    async (version, outcome, interruption, lane) => {
      const shellLane = lane === 'Shell';
      const session = shellSessions[version][lane];
      const mocks = await mockPublicShellApproval(false, shellLane);
      try {
        const server = await interruptApproval(
          interruption,
          session,
          outcome === 'expiry' ? 1_500 : 60_000,
        );
        const { resumedClient, requestId } = await decideAfterLoad(
          server,
          session,
          outcome,
        );
        if (interruption === 'Harness death')
          expect(state.wakeStamps).toEqual([]);
        if (outcome === 'allow' || outcome === 'mode change')
          await expectSavedShellPrepare(mocks, shellLane);
        else {
          expect(mocks.prepareV3).not.toHaveBeenCalled();
          expect(mocks.executeV3).not.toHaveBeenCalled();
          expect(mocks.prepare).not.toHaveBeenCalled();
          expect(mocks.execute).not.toHaveBeenCalled();
        }
        const journal = await readSessionJournal();
        const requested = journal.events.filter(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'requested',
        );
        expect(requested).toHaveLength(1);
        expect(requested[0].payload['requestId']).toBe(requestId);
        if (outcome === 'expiry')
          expect(
            journal.events.some(
              (event) =>
                event.kind === 'action.changed' &&
                event.payload['requestId'] === requestId &&
                event.payload['state'] === 'expired',
            ),
          ).toBe(true);
        // G3 §4.2: a decision continues the saved batch; expiry ends the
        // Turn cancelled without another model request.
        // （日本語）G3 §4.2: 決定は保存済みバッチを続行する。期限切れはモデルへの追加リクエストなしに
        // ターンを cancelled で終わらせる。
        const settled = journal.events.filter(
          (event) => event.kind === 'turn.settled',
        );
        expect(settled).toHaveLength(1);
        expect(settled[0].payload['outcome']).toBe(
          outcome === 'expiry' ? 'cancelled' : 'completed',
        );
        if (interruption === 'park')
          await awaitResumedSuspension(server, resumedClient);
      } finally {
        mocks.saved.mockRestore();
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // 【補足】同じバッチに Shell と monitor（tail -f のような継続監視ツール）が並ぶ承認待ちは、monitor の継続状態を
  // パークで持ち越せないため常駐のままとなり、拒否理由 unsupported_tool が 1 回計上されることを検証する。
  it('keeps a Shell approval beside a Monitor call resident as unsupported_tool', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const { saved } = await mockPublicShellApproval();
    // A Monitor registers its output publisher before it asks.
    // （日本語）Monitor は承認を求める前に出力用 publisher を登録する（Broker.registerPublisher をモック）。
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const calls = [
        { name: 'run_shell_command', args: { command: 'touch notes.txt' } },
        { name: 'monitor', args: { command: 'tail -f notes.txt' } },
      ].map((call, index) => ({
        ...call,
        callId: `mixed-call-${index}`,
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      }));
      await toolTurn!.execute(
        calls,
        calls.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'test-model',
        signal,
      );
      throw new Error('The waiting Turn unexpectedly continued.');
    });
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptPublicShellApproval(
        server,
        60_000,
        {},
        shellSessions['version-0'].publication,
      );
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), {
        timeout: 5000,
      });
      await sleep(500);
      expect(state.wakeStamps).toEqual([]);
      expect(statsOf(server).parkRefusals).toEqual({ unsupported_tool: 1 });
      await endResidentApproval(server, clientId);
    } finally {
      waiting.mockRestore();
      saved.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // S8a lifts the refusal by profile, so a file approval on a Shell profile
  // parks too.
  //
  // 日本語
  // S8a はプロファイル単位の拒否を解除したので、Shell プロファイル上のファイル承認（write_file）もパークできる。
  // 【補足】パーク／ハーネス死亡のどちらの後でも、Broker.execute が元の入力（notes.txt, 'hello'）で 1 回だけ呼ばれ、
  // ターンが completed で確定することを検証する。
  it.each(['park', 'Harness death'] as const)(
    'resumes a file approval on a version-0 Shell Session after a %s',
    async (interruption) => {
      mockApprovalTurn();
      const session = shellSessions['version-0'].Shell;
      try {
        const server = await interruptApproval(interruption, session);
        const { resumedClient } = await decideAfterLoad(server, session);
        const execute = vi.mocked(HostedWorkspaceBroker.prototype.execute);
        expect(execute).toHaveBeenCalledOnce();
        expect(
          (
            JSON.parse(execute.mock.calls[0]![1]) as {
              input: Record<string, unknown>;
            }
          ).input,
        ).toEqual({ file_path: 'notes.txt', content: 'hello' });
        const settled = (await readSessionJournal()).events.filter(
          (event) => event.kind === 'turn.settled',
        );
        expect(settled).toHaveLength(1);
        expect(settled[0].payload['outcome']).toBe('completed');
        if (interruption === 'park')
          await awaitResumedSuspension(server, resumedClient);
      } finally {
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // Background Shell runs only on the publication lane: the Shell lane refuses
  // `is_background` before it asks.
  //
  // 日本語
  // バックグラウンド Shell は publication レーンでしか動かない。Shell レーンは承認を求める前に `is_background` を拒否する。
  // 【補足】再開後に起動されるバックグラウンドプロセスがちょうど 1 つ（child_run レコードがすべて同じ
  // 'shell-execution' 予約に属する）であること、プロセスが Runtime を握っているため後片付け（release）が
  // 409 runtime_session_held で拒否され、cleanup 負債（hosted.cleanup の 'owed'）が残ることを検証する。
  it.each(
    (['public-children', 'version-0'] as const).flatMap((version) =>
      (['park', 'Harness death'] as const).map(
        (interruption) => [version, interruption] as const,
      ),
    ),
  )(
    'starts the one process of a %s background Shell approval after a %s',
    async (version, interruption) => {
      const session = shellSessions[version].publication;
      const mocks = await mockPublicShellApproval(true);
      try {
        const server = await interruptApproval(interruption, session);
        // No reservation exists while the approval waits.
        // （日本語）承認待ちの間は予約（prepare）が存在しない。
        expect(mocks.prepareV3).not.toHaveBeenCalled();
        // The started process still holds the Runtime when the resumed Turn
        // ends, so its cleanup is refused as held.
        // （日本語）再開したターンが終わる時点でも起動済みプロセスが Runtime を保持しているので、後片付けは held として拒否される。
        const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
        release.mockRejectedValueOnce(
          new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
        );
        await decideAfterLoad(server, session);
        expect(release).toHaveBeenCalledOnce();
        const input = await expectSavedShellPrepare(mocks, false);
        expect(input['is_background']).toBe(true);
        const journal = await readSessionJournal();
        // Every child_run record belongs to the one reserved execution: the
        // resume admitted no second process.
        // （日本語）child_run レコードはすべて 1 つの予約済み実行に属する。再開で 2 つ目のプロセスは受け入れられていない。
        const childRunOperations = journal.events
          .filter(
            (event) =>
              event.kind === 'domain.committed' &&
              event.payload['domain'] === 'child_run',
          )
          .map((event) => event.payload['operationId'] as string);
        expect(childRunOperations).toContain('shell-execution');
        expect(
          new Set(childRunOperations.map((id) => id.split(':')[0])),
        ).toEqual(new Set(['shell-execution']));
        const settled = journal.events.filter(
          (event) => event.kind === 'turn.settled',
        );
        expect(settled).toHaveLength(1);
        expect(settled[0].payload['outcome']).toBe('completed');
        // The resumed Turn's cleanup debt stays owed while the process runs.
        // （日本語）プロセスが動いている間、再開したターンの後片付け負債は owed（未払い）のまま残る。
        expect(
          journal.events
            .filter((event) => event.kind === 'hosted.cleanup')
            .map((event) => event.payload['state']),
        ).toEqual(['owed']);
        // The started background Shell keeps the Session resident, so close
        // it before the next test reads the shared wake stamps.
        // （日本語）起動したバックグラウンド Shell がセッションを常駐させ続けるので、次のテストが共有 wake 戳を読む前に DELETE で閉じる。
        await headers(supertest(server).delete(`/session/${SESSION_ID}`));
      } finally {
        mocks.saved.mockRestore();
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // S5 widens decision 8: a public Shell Session whose extensions bring Hooks
  // parks its Shell approval on the config-scoped Hook owner.
  //
  // 日本語
  // S5 は Decision 8 を拡張する: 拡張機能が Hooks を持ち込む公開 Shell セッションも、Shell 承認を config スコープの
  // Hook オーナー上でパークする。
  // 【補足】PreToolUse がコマンドを 'touch notes.txt' → 'touch hooked.txt' に書き換えるので、再開時に Hook を
  // 再判定せず保存済みの実効入力（書き換え後）で実行することを確かめる。パーク時の load は passive、
  // ハーネス死亡時は driveRuntimeRecovery を使う（本番の呼び分けに合わせている）。
  it.each(
    (['public-children', 'version-0'] as const).flatMap((version) =>
      (['park', 'Harness death'] as const).map(
        (interruption) => [version, interruption] as const,
      ),
    ),
  )(
    'resumes a %s Shell approval with extension Hooks after a %s',
    async (version, interruption) => {
      const session = shellSessions[version].publication;
      const parks = interruption === 'park';
      state.wakeDispatch = parks;
      state.actionParking = parks;
      state.wakeStamps.length = 0;
      state.approvalSelections.set(SESSION_ID, {
        mode: 'default',
        revision: 0,
      });
      const extensions = await mockCommandStepTurn(true);
      const { prepareV3, executeV3, saved } = await mockPublicShellApproval();
      const executions: Array<{
        event: unknown;
        command: unknown;
        owner: string;
      }> = [];
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'hookControl',
      ).mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation,
      ) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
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
          };
        const settled = {
          operationId: operation.operationId,
          state: 'settled' as const,
          result: { success: true, outcome: 'success' as const, duration: 0 },
        };
        if (operation.kind !== 'hook-execute') return settled;
        const event = operation.input['hook_event_name'];
        const input = Reflect.get(operation.input, 'tool_input') as
          | Record<string, unknown>
          | undefined;
        executions.push({
          event,
          command: input?.['command'],
          owner: this.runtimeSessionId,
        });
        // PreToolUse rewrites the command, so the resume must run the saved
        // effective input rather than decide the Hooks again.
        // （日本語）PreToolUse がコマンドを書き換えるので、再開では Hook を再判定せず、保存済みの実効入力を実行しなければならない。
        if (event !== HookEventName.PreToolUse) return settled;
        return {
          ...settled,
          result: {
            ...settled.result,
            output: {
              hookSpecificOutput: {
                hookEventName: HookEventName.PreToolUse,
                updatedInput: { command: 'touch hooked.txt' },
              },
            },
          },
        };
      });
      vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
        'hook-owner-claim',
      );
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'releaseMount',
      ).mockResolvedValue();
      state.model.mockImplementation(
        async ({ toolTurn, resumeFromToolResults, signal }) => {
          // As the model driver does, a resumed round first completes the
          // batch's tool Hooks.
          // （日本語）本物のモデルドライバーと同様に、再開ラウンドではまずバッチのツール Hook を完了させる。
          if (resumeFromToolResults) {
            await toolTurn!.resumeHookResults(
              resumeFromToolResults as Part[],
              'test-model',
              signal,
            );
            return { text: 'resumed', model: 'test-model' };
          }
          const call = {
            name: 'run_shell_command',
            callId: 'park-shell-call',
            args: { command: 'touch notes.txt' },
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          };
          toolTurn!.setChildModelRoute!('test-model', {
            authType: 'openai',
            endpointDigest: 'a'.repeat(64),
            providerPin: 'b'.repeat(64),
          });
          await toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'test-model',
            signal,
          );
          throw new Error('The waiting Turn unexpectedly continued.');
        },
      );
      const definition = { initialSelection: extensions.selection };
      const wait = parks
        ? undefined
        : vi
            .spyOn(HostedApprovalWaiters.prototype, 'wait')
            .mockRejectedValueOnce(
              new HostedToolRecoveryRequiredError(
                'approval writer interrupted',
              ),
            );
      try {
        const original = await app(
          true,
          undefined,
          true,
          parks ? { idleSuspendMs: 150 } : undefined,
        );
        const clientId = await promptPublicShellApproval(
          original,
          60_000,
          definition,
          session,
        );
        let server = original;
        if (parks) {
          await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
            timeout: 5000,
          });
          await vi.waitFor(
            async () => {
              expect((await statusOf(original, clientId)).status).toBe(404);
            },
            { timeout: 5000 },
          );
          expect(state.wakeStamps[0]).toMatchObject({
            parkedTurn: { promptId: PROMPT_ID },
          });
          expect(statsOf(original).parkRefusals).toEqual({});
        } else {
          await vi.waitFor(
            async () => {
              expect((await statusOf(original, clientId)).body).toMatchObject({
                hasActivePrompt: false,
                recoveryBlocked: true,
              });
            },
            { timeout: 5000 },
          );
          await (
            wakeDeps.last as { session: { managed: ManagedSession } }
          ).session.managed.close();
          wait!.mockRestore();
          server = await app(true);
        }
        const loaded = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        )
          .send({
            managedSessionStore: store(),
            ...session,
            ...definition,
            ...(parks
              ? { passiveManagedRuntimeRecovery: true }
              : { driveRuntimeRecovery: true }),
          })
          .expect(200);
        const resumedClient = loaded.body.clientId as string;
        const requestId = (await readSessionJournal()).events.findLast(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'requested',
        )!.payload['requestId'] as string;
        await headers(
          supertest(server).post(
            `/session/${SESSION_ID}/actions/${requestId}/resolve`,
          ),
        )
          .set('X-Qwen-Client-Id', resumedClient)
          .send({
            optionId: 'allow',
            inputRevision: 1,
            policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          })
          .expect(200);
        await vi.waitFor(
          async () => {
            expect((await statusOf(server, resumedClient)).body).toMatchObject({
              hasActivePrompt: false,
              recoveryBlocked: false,
            });
          },
          { timeout: 5000 },
        );

        if (!parks) expect(state.wakeStamps).toEqual([]);
        // The Hooks that ran before the wait are read back, never rerun, and
        // the Allow fires one PostToolUse, all on the config-scoped owner.
        // （日本語）待機前に実行された Hook は読み戻され、再実行されない。Allow によって PostToolUse が 1 回発火する。
        // いずれも config スコープのオーナー上で行われる。
        const owner = executions[0]?.owner;
        expect(isHostedConfigScopedOwner(owner)).toBe(true);
        expect(executions).toEqual([
          {
            event: HookEventName.PreToolUse,
            command: 'touch notes.txt',
            owner,
          },
          {
            event: HookEventName.PermissionRequest,
            command: 'touch hooked.txt',
            owner,
          },
          {
            event: HookEventName.PostToolUse,
            command: 'touch hooked.txt',
            owner,
          },
        ]);
        const { call, input } = await savedShellCall(saved);
        expect(input['command']).toBe('touch hooked.txt');
        expect(prepareV3).toHaveBeenCalledOnce();
        expect(prepareV3).toHaveBeenCalledWith(
          call.runtimeCallId,
          call.argsDigest,
          call.requestDigest,
          call.publicationId,
          PROMPT_ID,
        );
        expect(executeV3).toHaveBeenCalledOnce();
        expect(
          (
            JSON.parse(executeV3.mock.calls[0]![1]) as {
              input: Record<string, unknown>;
            }
          ).input['command'],
        ).toBe('touch hooked.txt');
        const journal = await readSessionJournal();
        expect(
          journal.events.filter(
            (event) =>
              event.kind === 'action.changed' &&
              event.payload['state'] === 'requested',
          ),
        ).toHaveLength(1);
        const settled = journal.events.filter(
          (event) => event.kind === 'turn.settled',
        );
        expect(settled).toHaveLength(1);
        expect(settled[0].payload['outcome']).toBe('completed');
        if (parks)
          await vi.waitFor(
            async () => {
              expect((await statusOf(server, resumedClient)).status).toBe(404);
            },
            { timeout: 5000 },
          );
      } finally {
        wait?.mockRestore();
        saved.mockRestore();
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // S6b pre-start check (#18149 Stage 4): a parked Turn's MCP tool
  // definitions must deep-equal the ones it saw before the park. An MCP
  // tool's model name digests its connection generation, so this holds only
  // if a cold load after a parked suspension keeps the same durable owner and
  // connection instead of configuring a new one.
  //
  // 日本語
  // S6b の着手前確認（#18149 Stage 4）: パークされたターンの MCP ツール定義は、パーク前に見たものと深い等価（deep-equal）
  // でなければならない。MCP ツールのモデル向け名前には接続世代（connection generation）のダイジェストが含まれるため、
  // これが成り立つのは、パーク後のコールドロードが新しい接続を構成せず、同じ永続オーナーと接続を使い続ける場合だけ。
  // 【補足】ツール名が変わると、再開時にモデルが以前呼んだツールを見つけられず失敗する。
  // 検証: 1 回目の一時停止で mcp-release が送られない、2 回目のプロンプトで見えるツール定義・オーナーが 1 回目と同一、
  // 再ロード時に mcp-configure は送られず、mcp-discover が revalidate: true（再検証のみ）で送られる。
  it('keeps the MCP owner and tool declarations across a parked suspension', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    const { server, authorize, requests } = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      {},
      { idleSuspendMs: 500 },
    );
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const acquired = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      await acquired.call(this);
      this.mcpParkable = true;
    });
    const control = vi.mocked(HostedWorkspaceBroker.prototype.control);
    const controlled = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      const reply = await controlled.call(this, operation);
      // The reply map keeps this object, so later discovers see the tool too.
      // （日本語）応答マップがこのオブジェクトを保持し続けるので、後の discover でもこのツールが見える。
      if (operation.kind === 'mcp-configure' && reply.catalog)
        Object.assign(reply.catalog, {
          tools: [
            {
              name: 'echo',
              description: 'Echo a message',
              inputSchema: { type: 'object' },
            },
          ],
        });
      return reply;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'idle-claim',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();
    const seen: Array<{ owner: string; tools: unknown[] }> = [];
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const tools = (await toolTurn!.declarations(signal)).filter((tool) =>
        tool.name?.startsWith('mcp_'),
      );
      const configure = control.mock.calls.findLastIndex(
        ([operation]) =>
          operation.kind === 'mcp-configure' ||
          operation.kind === 'mcp-discover',
      );
      seen.push({
        owner: (control.mock.contexts[configure] as HostedWorkspaceBroker)
          .runtimeSessionId,
        tools,
      });
      return { text: 'listed', model: 'test-model' };
    });
    const prompt = (request: supertest.Test, promptId: string) => {
      const parts = [{ type: 'text', text: 'list the tools' }];
      return request
        .send({
          prompt: parts,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`,
        })
        .expect(202);
    };
    await prompt(
      authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`)),
      PROMPT_ID,
    );
    await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(1), {
      timeout: 10_000,
    });
    expect(requests.filter((r) => r.kind === 'mcp-release')).toEqual([]);

    requests.length = 0;
    const load = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-mcp/1',
        mcpServers: [
          {
            serverId: 'demo',
            serverRevision: 1,
            definitionDigest: 'a'.repeat(64),
          },
        ],
      })
      .expect(200);
    await prompt(
      headers(supertest(server).post(`/session/${SESSION_ID}/prompt`)).set(
        'X-Qwen-Client-Id',
        load.body.clientId as string,
      ),
      randomUUID(),
    );
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 10_000 });

    expect(seen[0]!.tools).toHaveLength(1);
    expect(isHostedDurableMcpOwner(seen[0]!.owner)).toBe(true);
    expect(seen[1]).toEqual(seen[0]);
    // The reload reused the parked connection: it revalidated discovery and
    // configured nothing new.
    // （日本語）再ロードはパーク済みの接続を再利用した。discover を再検証しただけで、新たな構成は何もしていない。
    expect(requests.some((r) => r.kind === 'mcp-configure')).toBe(false);
    expect(requests.find((r) => r.kind === 'mcp-discover')).toMatchObject({
      revalidate: true,
    });
    // Do not leak this second idle teardown into the next test's mock scope.
    // （日本語）2 回目のアイドル後片付けが次のテストのモック範囲に漏れ出さないよう、ここで完了を待つ。
    await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(2), {
      timeout: 10_000,
    });
  });

  // S6b (#18149 Stage 4): an approval wait on an MCP Session parks when the
  // Broker parks MCP owners, and resumes on the same durable owner.
  //
  // 日本語
  // S6b（#18149 Stage 4）: MCP セッション上の承認待ちは、Broker が MCP オーナーをパークできる場合にパークされ、
  // 同じ永続オーナー上で再開する。
  // 【補足】引数:
  //   - tool: 'write_file'（組み込みツール）か 'mcp'（MCP サーバー demo の echo ツール）のどちらで承認待ちになるか
  //   - parkable: Broker の mcpParkable フラグ。false なら MCP オーナーを保てないのでパークせず常駐となる
  //   - suspensionOptions: app() に渡すアイドル停止設定
  //   - hooks: true ならセッション定義に Hook カタログを付け、その Hook 実行を executions に記録する
  async function mockMcpApprovalTurn(
    tool: 'write_file' | 'mcp',
    parkable = true,
    suspensionOptions: Parameters<typeof app>[3] = { idleSuspendMs: 150 },
    hooks = false,
  ) {
    mockApprovalTurn();
    // A Session-definition Hook catalog beside an MCP server borrows the MCP
    // broker, so its Hooks run on the durable MCP owner.
    // （日本語）MCP サーバーと並んでセッション定義に Hook カタログがある場合、MCP の Broker を借りるので、
    // その Hook は永続 MCP オーナー上で実行される（activation スコープにはならない）。
    const executions: Array<{ event: unknown; owner: string }> = [];
    if (hooks) {
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'authorizeLifecycle',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'hookControl',
      ).mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation,
      ) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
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
          };
        if (operation.kind === 'hook-execute')
          executions.push({
            event: operation.input['hook_event_name'],
            owner: this.runtimeSessionId,
          });
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      });
    }
    const fixture = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      {
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
        ...(hooks ? { hookCatalog: hookPin } : {}),
      },
      suspensionOptions,
    );
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const acquired = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      await acquired.call(this);
      this.mcpParkable = parkable;
    });
    const control = vi.mocked(HostedWorkspaceBroker.prototype.control);
    const controlled = control.getMockImplementation()!;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      const reply = await controlled.call(this, operation);
      // The reply map keeps this object, so later discovers see the tool too.
      // （日本語）応答マップがこのオブジェクトを保持し続けるので、後の discover でもこのツールが見える。
      if (operation.kind === 'mcp-configure' && reply.catalog)
        Object.assign(reply.catalog, {
          tools: [
            {
              name: 'echo',
              description: 'Echo a message',
              inputSchema: { type: 'object' },
            },
          ],
        });
      return reply;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'mcp-claim',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();
    state.model.mockImplementation(
      async ({ toolTurn, resumeFromToolResults, signal }) => {
        // As the model driver does, a resumed round first completes the
        // batch's tool Hooks.
        // （日本語）本物のモデルドライバーと同様に、再開ラウンドではまずバッチのツール Hook を完了させる。
        if (resumeFromToolResults) {
          if (hooks)
            await toolTurn!.resumeHookResults(
              resumeFromToolResults as Part[],
              'test-model',
              signal,
            );
          return { text: 'resumed', model: 'test-model' };
        }
        const declarations = await toolTurn!.declarations(signal);
        const call =
          tool === 'mcp'
            ? {
                name: declarations.find((item) =>
                  item.name?.startsWith('mcp_'),
                )!.name!,
                callId: 'park-mcp-call',
                args: { message: 'hello' },
                isClientInitiated: false,
                prompt_id: PROMPT_ID,
              }
            : {
                name: 'write_file',
                callId: 'park-mcp-call',
                args: { file_path: 'notes.txt', content: 'hello' },
                isClientInitiated: false,
                prompt_id: PROMPT_ID,
              };
        await toolTurn!.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'test-model',
          signal,
        );
        throw new Error('The waiting Turn unexpectedly continued.');
      },
    );
    return { ...fixture, executions };
  }

  // 【補足】MCP セッションの定義（再ロード時にも同じ値を送る）。definitionDigest は MCP サーバー定義の指紋。
  const mcpDefinition = {
    managedSessionStore: store(),
    toolProfile: 'hosted-workspace-mcp/1',
    mcpServers: [
      { serverId: 'demo', serverRevision: 1, definitionDigest: 'a'.repeat(64) },
    ],
  };

  // 【補足】mcpApp が返す authorize（認可ヘッダー付与関数）を使い、MCP セッションへ承認待ちになるプロンプトを送る。
  async function promptMcpApproval(
    authorize: (request: supertest.Test) => supertest.Test,
    server: Server,
  ): Promise<void> {
    const prompt = [{ type: 'text', text: 'use the tool' }];
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
  }

  // 【補足】ツール種別 3（write_file / mcp / Hook 付き mcp）× 中断方法 2（park / Harness death）＝ 6 ケース。
  // MCP セッションでも、パーク後・ハーネス死亡後のいずれでも承認後に同じ永続 MCP オーナーで再開し、
  // ツールが 1 回だけ実行されることを検証する。
  it.each(
    (['write_file', 'mcp', 'mcp with Hooks'] as const).flatMap((tool) =>
      (['park', 'Harness death'] as const).map(
        (interruption) => [tool, interruption] as const,
      ),
    ),
  )(
    'resumes a %s approval on an MCP Session after a %s',
    async (variant, interruption) => {
      const hooks = variant === 'mcp with Hooks';
      const tool = hooks ? 'mcp' : variant;
      const parks = interruption === 'park';
      state.wakeDispatch = parks;
      state.actionParking = parks;
      state.wakeStamps.length = 0;
      state.approvalSelections.set(SESSION_ID, {
        mode: 'default',
        revision: 0,
      });
      const wait = parks
        ? undefined
        : vi
            .spyOn(HostedApprovalWaiters.prototype, 'wait')
            .mockRejectedValueOnce(
              new HostedToolRecoveryRequiredError(
                'approval writer interrupted',
              ),
            );
      // 【補足】findHostedApprovalContinuation をスパイし、保存済み継続情報（パーク前の計画と入力）を後で参照できるようにする。
      const saved = vi.spyOn(
        approvalContinuation,
        'findHostedApprovalContinuation',
      );
      try {
        const {
          server: original,
          authorize,
          requests,
          executions,
        } = await mockMcpApprovalTurn(
          tool,
          true,
          parks ? { idleSuspendMs: 150 } : undefined,
          hooks,
        );
        await promptMcpApproval(authorize, original);
        let server = original;
        if (parks) {
          await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
            timeout: 5000,
          });
          await vi.waitFor(
            () => expect(statsOf(original).cleanSuspensions).toBe(1),
            { timeout: 5000 },
          );
          expect(state.wakeStamps[0]).toMatchObject({
            parkedTurn: { promptId: PROMPT_ID },
          });
          expect(statsOf(original).parkRefusals).toEqual({});
          expect(requests.filter((r) => r.kind === 'mcp-release')).toEqual([]);
          // A bare load must not answer the parked batch (R9-1).
          // （日本語）素の load はパーク中のバッチに応答してはならない（R9-1）。
          const parked = await readSessionJournal();
          await headers(supertest(original).post(`/session/${SESSION_ID}/load`))
            .send(mcpDefinition)
            .expect(409);
          expect(
            (await readSessionJournal()).events
              .slice(parked.events.length)
              .filter((event) =>
                [
                  'message.committed',
                  'action.changed',
                  'turn.settled',
                ].includes(event.kind),
              ),
          ).toEqual([]);
        } else {
          await vi.waitFor(
            async () => {
              expect(
                (
                  await authorize(
                    supertest(original).get(`/session/${SESSION_ID}/status`),
                  )
                ).body,
              ).toMatchObject({
                hasActivePrompt: false,
                recoveryBlocked: true,
              });
            },
            { timeout: 5000 },
          );
          await (
            wakeDeps.last as { session: { managed: ManagedSession } }
          ).session.managed.close();
          wait!.mockRestore();
          server = await app(true);
        }
        requests.length = 0;
        const loaded = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        )
          .send({
            ...mcpDefinition,
            ...(parks
              ? { passiveManagedRuntimeRecovery: true }
              : { driveRuntimeRecovery: true }),
          })
          .expect(200);
        const resumedClient = loaded.body.clientId as string;
        const requestId = (await readSessionJournal()).events.findLast(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'requested',
        )!.payload['requestId'] as string;
        await headers(
          supertest(server).post(
            `/session/${SESSION_ID}/actions/${requestId}/resolve`,
          ),
        )
          .set('X-Qwen-Client-Id', resumedClient)
          .send({
            optionId: 'allow',
            inputRevision: 1,
            policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          })
          .expect(200);
        await vi.waitFor(
          async () => {
            expect((await statusOf(server, resumedClient)).body).toMatchObject({
              hasActivePrompt: false,
              recoveryBlocked: false,
            });
          },
          { timeout: 5000 },
        );
        const execute = vi.mocked(HostedWorkspaceBroker.prototype.execute);
        expect(execute).toHaveBeenCalledOnce();
        const payload = JSON.parse(execute.mock.calls[0]![1]) as {
          toolName: string;
          input: Record<string, unknown>;
        };
        if (tool === 'mcp') {
          // The saved call ran under its own runtime call ID, with a grant
          // issued after the resume.
          // （日本語）保存済みの呼び出しは自身の runtime call ID（prepare が返した ID）で実行され、
          // 付与（grant、MCP 呼び出しの実行許可）は再開後に新たに発行されたもの（保存時より expiresAt が後）である。
          const prepared = vi.mocked(HostedWorkspaceBroker.prototype.prepare)
            .mock.calls[0]![0];
          expect(payload.toolName).toBe('managed_mcp_call');
          expect(payload.input['operationId']).toBe(prepared);
          expect(payload.input['request']).toEqual({
            kind: 'tool_call',
            name: 'echo',
            arguments: { message: 'hello' },
          });
          const continuation = (await saved.mock.results[0]!.value) as Awaited<
            ReturnType<
              typeof approvalContinuation.findHostedApprovalContinuation
            >
          >;
          const savedGrant = continuation!.inputs[0]!.input['grant'] as {
            expiresAt: number;
          };
          expect(
            (payload.input['grant'] as { expiresAt: number }).expiresAt,
          ).toBeGreaterThan(savedGrant.expiresAt);
        } else {
          expect(payload.input).toEqual({
            file_path: 'notes.txt',
            content: 'hello',
          });
        }
        if (parks)
          expect(requests.some((r) => r.kind === 'mcp-configure')).toBe(false);
        // The Hooks that ran before the wait are read back, never rerun, and
        // the Allow fires one PostToolUse, all on the durable MCP owner.
        // （日本語）待機前に実行された Hook は読み戻され再実行されない。Allow で PostToolUse が 1 回発火する。
        // いずれも永続 MCP オーナー上で行われる。
        if (hooks) {
          const owner = executions[0]?.owner;
          expect(isHostedDurableMcpOwner(owner ?? '')).toBe(true);
          expect(executions).toEqual([
            { event: HookEventName.PreToolUse, owner },
            { event: HookEventName.PermissionRequest, owner },
            { event: HookEventName.PostToolUse, owner },
          ]);
        } else expect(executions).toEqual([]);
        const journal = await readSessionJournal();
        expect(
          journal.events.filter(
            (event) =>
              event.kind === 'action.changed' &&
              event.payload['state'] === 'requested',
          ),
        ).toHaveLength(1);
        const settled = journal.events.filter(
          (event) => event.kind === 'turn.settled',
        );
        expect(settled).toHaveLength(1);
        expect(settled[0].payload['outcome']).toBe('completed');
        if (parks)
          await vi.waitFor(
            () => expect(statsOf(server).cleanSuspensions).toBe(2),
            { timeout: 5000 },
          );
      } finally {
        wait?.mockRestore();
        saved.mockRestore();
        state.wakeDispatch = false;
        state.actionParking = false;
        state.approvalSelections.clear();
      }
    },
  );

  // 【補足】Broker の mcpParkable が false（パークすると MCP オーナーが drain＝停止されてしまう）場合、承認待ちは常駐のまま
  // となり、拒否理由 mcp_not_parkable が 1 回計上されることを検証する。
  it('keeps an MCP Session approval resident when the Broker would drain its owner', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    try {
      const { server, authorize } = await mockMcpApprovalTurn('mcp', false);
      await promptMcpApproval(authorize, server);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), {
        timeout: 5000,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(state.wakeStamps).toEqual([]);
      expect(statsOf(server).cleanSuspensions).toBe(0);
      expect(statsOf(server).parkRefusals).toEqual({ mcp_not_parkable: 1 });
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/cancel`),
      ).expect(204);
    } finally {
      waiting.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // The pin's limit (§4.6): a server that changed its tools during the park
  // comes back under a new catalog revision, so its model tool names differ
  // and recovery declines rather than run a call it can no longer prove.
  //
  // 日本語
  // 固定（pin）の限界（§4.6）: パーク中にツールを変更したサーバーは新しいカタログリビジョンで戻ってくるので、
  // モデル向けのツール名が変わる。回復処理は、もはや正しさを証明できない呼び出しを実行するより、辞退する方を選ぶ。
  // 【補足】catalogRevision を +1 してから再開・allow すると、recoveryBlocked: true になり prepare / execute が
  // 一切呼ばれないことを確認する（安全側に倒す設計）。
  it('declines a parked MCP approval whose catalog changed during the park', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    try {
      const { server, authorize, replies } = await mockMcpApprovalTurn('mcp');
      await promptMcpApproval(authorize, server);
      await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(1), {
        timeout: 5000,
      });
      for (const reply of replies.values())
        if (reply.catalog)
          Object.assign(reply.catalog, {
            catalogRevision: reply.catalog.catalogRevision + 1,
          });
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ ...mcpDefinition, passiveManagedRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      const requestId = (await readSessionJournal()).events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: 5000 },
      );
      expect(HostedWorkspaceBroker.prototype.prepare).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      await authorize(supertest(server).post(`/session/${SESSION_ID}/cancel`));
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // 【補足】PNG のシグネチャ 8 バイトだけの最小画像データ（base64）。画像のみのプロンプトの検証に使う。
  const pngImage = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString(
    'base64',
  );

  const imageOnlyPrompt = [
    { type: 'image', mimeType: 'image/png', data: pngImage },
  ];

  // 【補足】再開時にモデルへ渡された入力のうち、検証に使う部分（prompt テキストと履歴）だけを表す型。
  type ResumedModelInput = {
    prompt?: string;
    history?: readonly ChatRecord[];
  };

  // 【補足】現在のモデル実装を包み、再開呼び出し（resumeFromToolResults あり）の入力を配列に記録して返す。
  function captureResumedModelInput(): ResumedModelInput[] {
    const live = state.model.getMockImplementation()!;
    const resumed: ResumedModelInput[] = [];
    state.model.mockImplementation(async (input) => {
      if (input.resumeFromToolResults) resumed.push(input as ResumedModelInput);
      return live(input);
    });
    return resumed;
  }

  // 【補足】再開時の履歴にある元のユーザーメッセージが、元の画像（inlineData）1 つだけであることを確認する。
  function expectOriginalImageOnly(resumed: ResumedModelInput) {
    expect(
      resumed.history?.find(
        (record) =>
          record.type === 'user' && record.daemonPromptId === PROMPT_ID,
      )?.message?.parts,
    ).toEqual([{ inlineData: { data: pngImage, mimeType: 'image/png' } }]);
  }

  // 【補足】テキストを含まない画像だけのプロンプトでもパークでき（parkRefusals が空）、再開時のモデル入力の
  // prompt は空文字で、履歴に元の画像だけが残っていることを検証する。
  it('parks an image-only approval and resumes it with its image through cold recovery', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const resumed = captureResumedModelInput();
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      const clientId = await promptApproval(server, imageOnlyPrompt);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      expect(statsOf(server).parkRefusals).toEqual({});
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        },
        { timeout: 5000 },
      );
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      expect(resumed).toHaveLength(1);
      expect(resumed[0].prompt).toBe('');
      expectOriginalImageOnly(resumed[0]);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, resumedClient)).status).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });

  // A park is a crash at the wait point to the journal, so the same image-only
  // wait must also survive its Harness dying in it.
  //
  // 日本語
  // ジャーナルから見ればパークは待機点でのクラッシュと同じなので、同じ画像のみの待機は、ハーネスがその最中に死んでも生き残らなければならない。
  it('takes an image-only approval over after its Harness dies in the wait', async () => {
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const resumed = captureResumedModelInput();
    const wait = vi
      .spyOn(HostedApprovalWaiters.prototype, 'wait')
      .mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError('approval writer interrupted'),
      );
    try {
      const original = await app(true);
      const clientId = await promptApproval(original, imageOnlyPrompt);
      await vi.waitFor(
        async () => {
          expect((await statusOf(original, clientId)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: 5000 },
      );
      await (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed.close();
      wait.mockRestore();
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      await headers(
        supertest(replacement).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(replacement, resumedClient)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      expect(resumed).toHaveLength(1);
      expect(resumed[0].prompt).toBe('');
      expectOriginalImageOnly(resumed[0]);
    } finally {
      wait.mockRestore();
      state.approvalSelections.clear();
    }
  });

  // #18149 Stage 3: a child Session's Turn is a coordinator-dispatched row
  // like a root's. It runs without the live poll, so its certificate
  // carries no approval revision.
  //
  // 日本語
  // #18149 Stage 3: 子セッションのターンは、ルートと同様にコーディネーターから配送される行（row）である。
  // ライブポーリングなしで動くので、その証明（wake 戳の parkedTurn）は承認リビジョン（approvalRevision）を持たない。
  // 【補足】lineage は親子関係（親セッション ID・ルート ID・親の子実行 ID・深さ）を表す。
  const CHILD_DEFINITION = {
    lineage: {
      parentSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
      rootSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
      parentChildRunId: 'run-1',
      depth: 1,
    },
  };

  // A public child runs a public Shell profile and repeats it on every load.
  // （日本語）公開子エージェントは公開 Shell プロファイルで動き、load のたびにその定義を繰り返し送る。
  // 【補足】lineage のみの子 / 公開子の 2 通りで、パーク→コールドリカバリ→allow によりツールが 1 回実行され、
  // wake 戳の parkedTurn に approvalRevision が含まれないことを検証する。
  it.each([
    ['a lineage', 'hosted-workspace-files/1', {}],
    [
      'a public',
      'hosted-workspace-shell/1',
      {
        toolProfile: 'hosted-workspace-shell/1',
        publicChildAgentsVersion: 1,
      },
    ],
  ])(
    'parks %s child Session approval and resumes it through cold recovery',
    async (_kind, toolProfile, publicChild) => {
      state.wakeDispatch = true;
      state.actionParking = true;
      state.wakeStamps.length = 0;
      mockApprovalTurn();
      try {
        const server = await app(true, undefined, true, { idleSuspendMs: 150 });
        const clientId = await promptApproval(
          server,
          undefined,
          undefined,
          toolProfile,
          { ...CHILD_DEFINITION, ...publicChild },
        );
        await allowParkedApproval(server, clientId, {
          driveRuntimeRecovery: true,
          ...publicChild,
        });
        expect(state.wakeStamps[0]).toEqual({
          pending: false,
          dueAt: 0,
          parkedTurn: { promptId: PROMPT_ID, wakeAt: expect.any(Number) },
        });
        expect(
          (state.wakeStamps[0] as { parkedTurn: object }).parkedTurn,
        ).not.toHaveProperty('approvalRevision');
        expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
          1,
        );
        expect(statsOf(server).parkRefusals).toEqual({});
      } finally {
        state.wakeDispatch = false;
        state.actionParking = false;
      }
    },
  );

  // 【補足】子セッションの承認待ち中にハーネスが死んだ場合も、別ハーネス（replacement）の driveRuntimeRecovery load で
  // 引き継ぎ、allow 後にツールが 1 回だけ実行されることを検証する。
  it('takes a child Session approval over after its Harness dies in the wait', async () => {
    mockApprovalTurn();
    const wait = vi
      .spyOn(HostedApprovalWaiters.prototype, 'wait')
      .mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError('approval writer interrupted'),
      );
    try {
      const original = await app(true);
      const clientId = await promptApproval(
        original,
        undefined,
        undefined,
        undefined,
        CHILD_DEFINITION,
      );
      await vi.waitFor(
        async () => {
          expect((await statusOf(original, clientId)).body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: 5000 },
      );
      await (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed.close();
      wait.mockRestore();
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      const resumedClient = loaded.body.clientId as string;
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requestId = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!.payload['requestId'] as string;
      await headers(
        supertest(replacement).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', resumedClient)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () => {
          expect(
            (await statusOf(replacement, resumedClient)).body,
          ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: false });
        },
        { timeout: 5000 },
      );
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
    } finally {
      wait.mockRestore();
    }
  });

  // 【補足】パーク試行時に承認モード（approvalSelections）の読み取りが一度失敗しても、パークを諦めず再試行（rearm）し、
  // 最終的にパークされることを検証する。さらに封印される wake 戳の approvalRevision が「最後のゲート直前の再読み取り」
  // で見えた値（2）になっていること＝古い値で封印していないことも確かめる。
  // 手順: wait 開始後の最初の get で revision を 1 にして例外 → 再試行の事前パスは 1 を読む → その直後に 2 へ上げる →
  // 閉じるゲートの再読み取りで 2 を観測して封印。
  it('rearms a park attempt whose approval read failed', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    // The idle attempt makes the first read once the wait starts: the live
    // poll ticks only after a second.
    // （日本語）アイドル試行は、待機開始後に最初の読み取りを行う。ライブポーリングが動くのは 1 秒後からなので、
    // 待機開始直後の最初の get はパーク試行によるものとみなせる。
    const waiting = vi.spyOn(HostedApprovalWaiters.prototype, 'wait');
    const get = state.approvalSelections.get.bind(state.approvalSelections);
    let failed = false;
    let bumped = false;
    const read = vi
      .spyOn(state.approvalSelections, 'get')
      .mockImplementation((key) => {
        if (failed || waiting.mock.calls.length === 0) {
          const value = get(key);
          if (failed && !bumped) {
            bumped = true;
            // The retry's pre-gate pass still reads revision 1; only the
            // closing gate re-read may observe revision 2, so the sealed
            // stamp witnesses the re-read itself, not the pre-gate pass.
            // （日本語）再試行の事前パスはまだ revision 1 を読む。revision 2 を観測できるのは閉じるゲートの再読み取りだけなので、
            // 封印された戳は事前パスではなく、その再読み取り自体を証明することになる。
            state.approvalSelections.set(SESSION_ID, {
              mode: 'default',
              revision: 2,
            });
          }
          return value;
        }
        failed = true;
        state.approvalSelections.set(SESSION_ID, {
          mode: 'default',
          revision: 1,
        });
        throw new Error('Approval selection is unavailable.');
      });
    try {
      const server = await app(true, undefined, true, { idleSuspendMs: 150 });
      await promptApproval(server);
      await vi.waitFor(() => expect(state.wakeStamps).toHaveLength(1), {
        timeout: 5000,
      });
      expect(failed).toBe(true);
      expect(state.wakeStamps[0]).toMatchObject({
        parkedTurn: { promptId: PROMPT_ID, approvalRevision: 2 },
      });
      // This cell's Turn has no deadline: wakeAt is the approval expiry
      // itself, the other arm of the clamp.
      // （日本語）このケースのターンには期限が無い。wakeAt は承認期限そのもの（clamp のもう一方の枝）になる。
      const wakeAt = (state.wakeStamps[0] as { parkedTurn: { wakeAt: number } })
        .parkedTurn.wakeAt;
      expect(wakeAt).toBeGreaterThan(Date.now() + 55_000);
      expect(wakeAt).toBeLessThanOrEqual(Date.now() + 60_000);
    } finally {
      read.mockRestore();
      waiting.mockRestore();
      state.wakeDispatch = false;
      state.actionParking = false;
      state.approvalSelections.clear();
    }
  });
});
