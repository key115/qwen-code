/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedWorkspaceBroker,
  hostedRuntimeSessionId,
} from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  endHostedAction,
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import {
  findHostedApprovalContinuation,
  HostedPublicChildRecoveryProfileChanged,
  readHostedApprovalContinuation,
} from './hosted-approval-continuation.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { hostedPublicPlanActive } from './hosted-plan-mode.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import { slowHostBudgetMs } from '../test-utils/slow-test-host.js';
import type { HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { hostedDurableMcpOwnerId } from './hosted-mcp-session.js';

// 【補足】このファイルの役割: ./hosted-approval-continuation.ts（承認の継続計画）と、それを使って
// 保存済みバッチを再開する HostedWorkspaceToolTurn.resumeSavedNativeBatch()（./hosted-workspace-tool-turn.ts）のテスト。
// 継続計画（continuation plan）とは、ツール承認待ちで止まった Turn の「残りの実行手順」を耐久ストアに
// 保存したもの。プロセスが落ちても、別のワーカー（置き換え先のハーネス）が承認結果を受けて同じバッチを
// 再開できる。計画が少しでも元の Turn と食い違えば、二重実行や誤実行を避けるため回復を拒否する。
// テストの構成:
//   1. nativeContinuationFixture() を使った readHostedApprovalContinuation() の検証（受理/拒否の境界）。
//   2. 実セッションで承認待ちまで進め、ワーカーを置き換えて計画から復元する通し試験。
//   3. resumeSavedNativeBatch() の「所有者ゲート」（Hooks/MCP/コマンドステップとの組み合わせ）の検証。

// 【補足】各テスト後に vi.spyOn で差し替えたメソッドを元に戻す。
afterEach(() => vi.restoreAllMocks());

// The observed chain is a serial run of fsync-backed publishes and journal
// commits; a fixed 10s budget flaked on a loaded runner (#15176).
// 観測対象の連鎖は、fsync で永続化される公開とジャーナルのコミットを直列に行うもの。
// 固定 10 秒の待ち時間では負荷の高いランナーで不安定に失敗した（#15176）。
// 【補足】slowHostBudgetMs(速いホスト用, 遅いホスト用) で実行環境に応じた待ち時間を選ぶ。
const WAIT_TIMEOUT_MS = slowHostBudgetMs(10_000, 45_000);
const TEST_TIMEOUT_MS = slowHostBudgetMs(20_000, 75_000);

// 【補足】readHostedApprovalContinuation() を単体で検証するための偽セッションと継続計画を作るフィクスチャ。
//   - toolNames: バッチに含めるツール呼び出し名（既定は ask_user_question 1 件）。
//   - definition: セッション定義（ツールプロファイルなど）。計画との整合チェックに使われる。
// 返り値:
//   - plan / runtime: テスト側で書き換えて「壊れた計画」を作るための可変オブジェクト。
//   - read(): その時点の plan を公開（publish）して読み直し、検証結果を Promise で返す。
// 計画の各フィールド（digest、prepareKey など）は本物の計算式で整合した値にしてあり、
// テストは 1 か所だけを壊して「その違反が検出されるか」を確かめる。
function nativeContinuationFixture(
  toolNames = ['ask_user_question'],
  definition: Record<string, unknown> = {
    toolProfile: 'hosted-workspace-files/1',
  },
) {
  // 【補足】メモリ上の簡易リソースストア。publish すると SHA-256 付きの耐久参照（DurableRef）を返し、
  // 偽セッションの resources.read() はこの Map から内容を返す。
  const bytesById = new Map<string, Buffer>();
  const publish = (kind: string, value: unknown): ManagedSessionDurableRef => {
    const bytes = Buffer.from(JSON.stringify(value));
    const resourceId = `resource-${bytesById.size}`;
    bytesById.set(resourceId, bytes);
    return {
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: 'session',
  };
  const input = {
    questions: [
      {
        header: 'Next step',
        question: 'Which step should run next?',
        options: [
          { label: 'Read', description: 'Read the current files.' },
          { label: 'Edit', description: 'Edit the current files.' },
        ],
      },
    ],
  };
  const parts = toolNames.map((name, index) => ({
    functionCall: { id: `call-${index}`, name, args: input },
  }));
  const definitionRef = publish('managed-definition', definition);
  const rootSnapshotRef = publish('managed-root', {});
  const assistantRef = publish('managed-message', {
    daemonPromptId: 'prompt',
    message: { parts },
  });
  const runtime: Record<string, unknown> = {
    runtimeSessionId: 'prompt',
    bindingId: 'binding',
    generation: '1',
    workspaceGeneration: '1',
  };
  const plan: Record<string, unknown> = {
    v: 1,
    sessionKey,
    promptId: 'prompt',
    definitionRef,
    rootSnapshotRef,
    sourceActivation: { activationId: 'activation', epoch: 1 },
    runtime,
    batchId: 'batch',
    assistantRef,
    model: 'model',
    round: 0,
    stage: 'final',
    approvalOrdinal: 0,
    actionId: null,
    calls: toolNames.map((name, index) => {
      const callId = `call-${index}`;
      const payloadJson = JSON.stringify({ toolName: name, input });
      const requestDigest = `sha256:${createHash('sha256').update(payloadJson).digest('hex')}`;
      return {
        call: { callId, name, args: input, prompt_id: 'prompt' },
        runtimeCallId: callId,
        inputRef: publish('managed-tool-input', {
          harnessSessionId: 'session',
          runtimeSessionId: 'prompt',
          payloadJson,
        }),
        definitionRef: publish('managed-tool-definition', { name }),
        requestDigest,
        argsDigest: `sha256:${managedToolDigest(input)}`,
        prepareKey: `prompt:${callId}`,
        prepareReference: {
          sessionId: 'prompt',
          promptId: 'prompt',
          callId,
          argsDigest: requestDigest,
        },
        partIndex: index,
        refusal: 'Question ended without an answer.',
        actionId: null,
      };
    }),
  };
  // 【補足】偽セッション。ジャーナルには計画の batchId と同じ ID のアシスタントメッセージだけがコミット済み。
  // Awaited<ReturnType<typeof openManagedSession>> は「openManagedSession の戻り Promise を解決した型」。
  const session = {
    authority: {
      sessionHeader: { sessionKey, definitionRef, rootSnapshotRef },
      committedSequence: 1,
      eventsInSequenceRange: () => [
        {
          kind: 'message.committed',
          payload: {
            messageId: 'batch',
            role: 'assistant',
            contentRef: assistantRef,
          },
        },
      ],
    },
    resources: {
      read: async (ref: ManagedSessionDurableRef) =>
        bytesById.get(ref.resourceId)!,
    },
  } as unknown as Awaited<ReturnType<typeof openManagedSession>>;
  return {
    plan,
    runtime,
    read: () =>
      readHostedApprovalContinuation(
        session,
        publish('hosted-approval-continuation', plan),
        'prompt',
      ),
  };
}

// 【補足】受理されるケース: provisionerKind の無い（古い）runtime、単独の ask_user_question 待ちに限り
// 'local-process' のプロバイダーピン付き runtime、および通常のツール（read_file）のバッチ。
it('accepts legacy native owners and the local question provider pin', async () => {
  const fixture = nativeContinuationFixture();
  await expect(fixture.read()).resolves.toMatchObject({
    plan: { runtime: fixture.runtime },
  });
  fixture.runtime['provisionerKind'] = 'local-process';
  await expect(fixture.read()).resolves.toMatchObject({
    plan: { runtime: { provisionerKind: 'local-process' } },
  });
  await expect(
    nativeContinuationFixture(['read_file']).read(),
  ).resolves.toMatchObject({
    plan: { runtime: { runtimeSessionId: 'prompt' } },
  });
});

// 【補足】個人メモリ（context_*）ツールだけのバッチはワークスペースを使わないので、runtime: null でも受理する。
it('accepts runtime-free personal memory batches', async () => {
  const fixture = nativeContinuationFixture([
    'context_search',
    'context_remember',
    'context_get',
    'context_forget',
  ]);
  fixture.plan['runtime'] = null;
  await expect(fixture.read()).resolves.toMatchObject({
    plan: { runtime: null },
  });
});

// 【補足】ワークスペースを使うツール（read_file、ask_user_question）が 1 つでも含まれるのに
// runtime: null の計画は、元の Turn と矛盾するので拒否する。
it.each([
  { tools: ['read_file'] },
  { tools: ['ask_user_question'] },
  { tools: ['context_remember', 'read_file'] },
])('rejects a runtime-free $tools batch', async ({ tools }) => {
  const fixture = nativeContinuationFixture(tools);
  fixture.plan['runtime'] = null;
  await expect(fixture.read()).rejects.toThrow(
    'Hosted approval continuation conflicts with the original Turn.',
  );
});

// 【補足】runtime: null のメモリバッチに、ワークスペース実行を前提とするメタデータ（拡張コマンドステップや
// 公開子エージェントのモデル）が付いていたら拒否する。
it.each(['commandStep', 'publicChildModel'])(
  'rejects %s metadata on runtime-free personal memory batches',
  async (field) => {
    const fixture = nativeContinuationFixture(['context_remember']);
    fixture.plan['runtime'] = null;
    fixture.plan[field] = {};
    await expect(fixture.read()).rejects.toThrow(
      'Hosted approval continuation conflicts with the original Turn.',
    );
  },
);

// #17260: a continuation captured under the shell topology whose saved
// definition no longer runs a public-shell profile is a durable verdict —
// the typed error the load route maps to the terminal decline instead of
// the retriable refusal that looped the coordinator's recovery forever.
//
// 日本語
// #17260: shell 構成の下で捕捉された継続で、保存済みの定義がもう公開 shell プロファイルで動いていないものは、
// 恒久的な判定（durable verdict）である。ロードルートはこの型付きエラーを「終端的な辞退（terminal decline）」に
// 変換する。以前は再試行可能な拒否として扱っていたため、コーディネーターの回復が永久にループしていた。
// 【補足】instanceof で HostedPublicChildRecoveryProfileChanged を判別できることと、メッセージの両方を確認する。
it.each([
  'hosted-workspace-external-files/1',
  'hosted-workspace-files/1',
  'hosted-workspace-mcp/1',
])(
  'declares a stale public-child profile terminally unrecoverable (%s)',
  async (toolProfile) => {
    const fixture = nativeContinuationFixture(['run_shell_command'], {
      toolProfile,
      publicChildAgentsVersion: 1,
    });
    fixture.plan['publicChildModel'] = {
      modelId: 'model-pin',
      route: {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      },
    };
    await expect(fixture.read()).rejects.toBeInstanceOf(
      HostedPublicChildRecoveryProfileChanged,
    );
    await expect(fixture.read()).rejects.toThrow(
      'Public child recovery profile changed.',
    );
  },
);

// S8a: the pinned definition, not the public-children pin, admits a Shell
// call, and its captureBytes says which Shell lane the identity belongs to.
//
// 日本語
// S8a: Shell 呼び出しを認めるのは公開子エージェントのピンではなく、ピン留めされた定義である。
// 定義の captureBytes が、その呼び出しの識別子（identity）がどちらの Shell レーンに属するかを示す。
// 【補足】レーンは 2 種類:
//   - 'publication': 出力を公開（publication）経由で取り込むレーン。定義に captureBytes があり、
//     各呼び出しは publicationId（UUID）を持たなければならない。
//   - 'Shell': captureBytes の無い通常レーン。publicationId は null でなければならない。
// このヘルパーは指定レーン用の定義を持つフィクスチャを作る（publicChildren なら公開子モデルも付ける）。
function shellContinuationFixture(
  lane: 'publication' | 'Shell',
  publicChildren = false,
  toolProfile = 'hosted-workspace-shell/1',
  toolNames = ['run_shell_command'],
) {
  const fixture = nativeContinuationFixture(toolNames, {
    toolProfile,
    ...(publicChildren ? { publicChildAgentsVersion: 1 } : {}),
    ...(lane === 'publication' ? { captureBytes: 1024 * 1024 } : {}),
  });
  if (publicChildren)
    fixture.plan['publicChildModel'] = {
      modelId: 'model-pin',
      route: {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      },
    };
  return fixture;
}

// 【補足】計画の最初の呼び出しエントリを取り出す（publicationId を書き換えるため）。
function shellCall(fixture: ReturnType<typeof nativeContinuationFixture>) {
  return (fixture.plan['calls'] as Array<Record<string, unknown>>)[0];
}

it.each(
  (['publication', 'Shell'] as const).flatMap((lane) =>
    [false, true].map((publicChildren) => ({ lane, publicChildren })),
  ),
)(
  // 【補足】両レーン × 公開子の有無の 4 通りで、正しい publicationId（publication なら UUID、Shell なら null）の
  // Shell 継続が受理されること。
  'accepts a Shell continuation on the $lane lane (public children: $publicChildren)',
  async ({ lane, publicChildren }) => {
    const fixture = shellContinuationFixture(lane, publicChildren);
    shellCall(fixture)['publicationId'] =
      lane === 'publication' ? randomUUID() : null;
    await expect(fixture.read()).resolves.toMatchObject({
      plan: { calls: [{ call: { name: 'run_shell_command' } }] },
    });
  },
);

it.each([
  'hosted-workspace-files/1',
  'hosted-workspace-team-lead/1',
  'hosted-workspace-team-lead/2',
  'hosted-workspace-external-shell/1',
])(
  // 【補足】定義のツールプロファイルが Shell を実行できないもの（files、team-lead、external-shell）なら、
  // 計画に Shell 呼び出しがあっても拒否する（定義と計画の不一致）。
  'rejects a Shell continuation whose definition names %s',
  async (toolProfile) => {
    const fixture = shellContinuationFixture('Shell', false, toolProfile);
    shellCall(fixture)['publicationId'] = null;
    await expect(fixture.read()).rejects.toThrow(
      'Hosted approval continuation conflicts with the original Turn.',
    );
  },
);

it.each(
  [false, true].flatMap((publicChildren) =>
    (
      [
        { lane: 'publication', publicationId: null },
        { lane: 'publication', publicationId: undefined },
        { lane: 'publication', publicationId: 'publication' },
        {
          lane: 'Shell',
          publicationId: '00000000-0000-4000-8000-000000000000',
        },
        { lane: 'Shell', publicationId: undefined },
      ] as const
    ).map((identity) => ({ ...identity, publicChildren })),
  ),
)(
  // 【補足】レーンと publicationId の組み合わせが不正なケース（publication レーンで null/未設定/UUID でない、
  // Shell レーンで UUID あり/未設定）はバッチメンバー不正として拒否する。
  'rejects a $lane-lane Shell call whose identity is $publicationId (public children: $publicChildren)',
  async ({ lane, publicationId, publicChildren }) => {
    const fixture = shellContinuationFixture(lane, publicChildren);
    if (publicationId !== undefined)
      shellCall(fixture)['publicationId'] = publicationId;
    await expect(fixture.read()).rejects.toThrow(
      'Invalid Hosted native batch member.',
    );
  },
);

// 【補足】Shell 以外のツール（write_file）の呼び出しに Shell 用の識別子（publicationId）が付いていたら拒否する。
it('rejects a Shell identity on a call that is not Shell', async () => {
  const fixture = shellContinuationFixture(
    'Shell',
    false,
    'hosted-workspace-shell/1',
    ['write_file'],
  );
  shellCall(fixture)['publicationId'] = null;
  await expect(fixture.read()).rejects.toThrow(
    'Invalid Hosted native batch member.',
  );
});

it.each(['ssh-process', 'external-workspace', 'static', '', null, true])(
  // 【補足】provisionerKind は 'local-process' 以外（他のプロビジョナー名、空文字、null、真偽値）を許さない。
  'rejects an unsupported question provider pin (%s)',
  async (provider) => {
    const fixture = nativeContinuationFixture();
    fixture.runtime['provisionerKind'] = provider;
    await expect(fixture.read()).rejects.toThrow(
      'Hosted approval continuation conflicts with the original Turn.',
    );
  },
);

it.each([['read_file'], ['ask_user_question', 'read_file']])(
  // 【補足】'local-process' のピンが許されるのは ask_user_question 単独のバッチだけ。
  // 通常ツールや、質問 + 通常ツールの混在バッチでは拒否する。
  'rejects provider pins outside a single question (%j)',
  async (...toolNames) => {
    const fixture = nativeContinuationFixture(toolNames);
    fixture.runtime['provisionerKind'] = 'local-process';
    await expect(fixture.read()).rejects.toThrow(
      'Hosted approval continuation conflicts with the original Turn.',
    );
  },
);

// 【補足】プロバイダーピン付きの runtime に、コマンドステップが付いている場合や、未知のキーが混入している場合も拒否する。
it('rejects a question provider pin on command steps or open Runtime shapes', async () => {
  const command = nativeContinuationFixture();
  command.runtime['provisionerKind'] = 'local-process';
  command.plan['commandStep'] = {
    toolStageId: 'stage',
    toolName: 'shell',
    configRevision: 1,
  };
  await expect(command.read()).rejects.toThrow(
    'Hosted approval continuation conflicts with the original Turn.',
  );
  const extra = nativeContinuationFixture();
  extra.runtime['provisionerKind'] = 'local-process';
  extra.runtime['unexpected'] = true;
  await expect(extra.read()).rejects.toThrow(
    'Hosted approval continuation conflicts with the original Turn.',
  );
});

// 【補足】通し試験（最も重要なケース）: 実セッションで承認待ちまで進めた後、元のワーカーを閉じ、
// 別のワーカー（replacement）で同じセッションを開き直して、保存された継続計画から元のバッチと
// 承認 Action を復元できることを確認する。パラメータの組み合わせ:
//   - decision: 承認結果（allow / deny）または承認の終了（cancelled / expired）。
//   - promptId: 通常の UUID のほか、監視（mon_...）や自動化（arun_...）由来の形式も含む。
//   - round: モデルとの往復回数（0 と 16）。計画に正しく記録されるか。
//   - planMode: plan モード中の exit_plan_mode 承認か。
//   - profile / publicTool: ツールプロファイルと承認対象のツール（write_file、web_fetch、skill、agent、
//     run_shell_command）。
// 流れ:
//   1. 元ワーカーでセッションを作成し入力を投入、ブローカーをモックしてツール呼び出しを実行 → 承認待ち。
//   2. 元ワーカーを閉じて実行を中断する（クラッシュ相当）。
//   3. 置き換えワーカーで開き直し、承認結果を記録する。
//   4. findHostedApprovalContinuation() で計画を読み、元の呼び出し・入力・runtime などが一致するか確認。
//   5. ハーネスで待機を解決し、継続を採用（adopt）できるか確認。skill / Shell は実際に再開まで試す。
it.each(
  ['allow', 'deny', 'cancelled', 'expired']
    .flatMap((decision) =>
      [0, 16].flatMap((round) =>
        [randomUUID(), 'mon_1:notify:3', `arun_${'a'.repeat(32)}:input`].map(
          (promptId) => ({
            decision,
            promptId,
            round,
            planMode: false,
            publicTool: 'write_file',
            profile: 'hosted-workspace-files/1',
          }),
        ),
      ),
    )
    .concat(
      ['allow', 'deny', 'cancelled', 'expired'].map((decision) => ({
        decision,
        promptId: randomUUID(),
        round: 1,
        planMode: false,
        publicTool: 'web_fetch',
        profile: 'hosted-workspace-files/1',
      })),
    )
    .concat(
      ['allow', 'deny', 'cancelled', 'expired'].flatMap((decision) =>
        ['hosted-workspace-files/1', 'hosted-workspace-shell/1'].map(
          (profile) => ({
            decision,
            promptId: randomUUID(),
            round: 1,
            planMode: true,
            publicTool: 'write_file',
            profile,
          }),
        ),
      ),
    )
    .concat(
      ['allow', 'deny'].map((decision) => ({
        decision,
        promptId: randomUUID(),
        round: 1,
        planMode: false,
        profile: 'hosted-workspace-shell/1',
        publicTool: 'skill',
      })),
    )
    .concat(
      ['allow', 'deny', 'cancelled', 'expired'].flatMap((decision) =>
        ['write_file', 'web_fetch', 'agent', 'run_shell_command'].map(
          (publicTool) => ({
            decision,
            promptId: randomUUID(),
            round: 1,
            planMode: false,
            profile: 'hosted-workspace-shell/1',
            publicTool,
          }),
        ),
      ),
    ),
)(
  'restores the original native batch and final Action under a replacement owner ($decision, $promptId, round=$round)',
  async ({ decision, promptId, round, planMode, profile, publicTool }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'g3-step3-baseline-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const options = {
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'g3-step3-baseline',
      activationLeaseDurationMs: 60_000,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const first = await openManagedSession({
      ...options,
      workerId: 'baseline-original',
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              toolProfile: profile,
              ...(profile === 'hosted-workspace-shell/1' && !planMode
                ? { publicChildAgentsVersion: 1, captureBytes: 1024 * 1024 }
                : {}),
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'baseline-probe',
      },
    });
    // 【補足】closed は finally で二重 close しないためのフラグ。
    let closed = false;
    const controller = new AbortController();
    let running: Promise<unknown> | undefined;
    try {
      const harness = createManagedHarnessHandle(first);
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'write original.txt' }]),
      );
      // 【補足】入力を投入する。plan モードのときは source を 'hosted-harness' にし、受理情報（admission）に
      // plan モード付きの承認選択を保存する（Turn にピン留めされる選択として読まれる）。
      await first.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: planMode ? 'hosted-harness' : 'baseline-probe',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from(
              JSON.stringify(
                planMode
                  ? {
                      promptId,
                      approvalSelection: {
                        mode: 'yolo',
                        revision: 1,
                        planMode: true,
                      },
                    }
                  : {},
              ),
            ),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      await harness.ensureRunnable();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'original-binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: sessionKey.sessionId,
        snapshots: [],
        files: {},
      });
      // 【補足】prepare/execute はモックせず監視だけ。承認前に止めるので、最後まで呼ばれないことを確認する。
      const prepare = vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare');
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      // 【補足】公開 shell 構成（公開子エージェント + 出力の publication 取り込み）で動かすか。
      // skill の場合は拡張機能のコマンド（!{...} でシェルを実行する）を持つスキルカタログを用意する。
      const publicShell = profile === 'hosted-workspace-shell/1' && !planMode;
      const commandSkills =
        publicTool === 'skill'
          ? new HostedSkillCatalog(
              [],
              [
                {
                  name: 'sample:run',
                  description: 'Run once',
                  prompt: '!{printf %s {{args}}}',
                  extensionId: 'sample',
                  modelInvocable: true,
                },
              ],
            )
          : undefined;
      const extensionConfig = {
        revision: 1,
        packages: [
          {
            pin: {
              extensionId: 'sample',
              packageRevision: 1,
              packageDigest: 'a'.repeat(64),
            },
            assetRoot: 'extension://sample/',
          },
        ],
      };
      const publication = publicShell
        ? {
            owner: {
              owner: vi.fn(),
              request: vi.fn(),
              rememberAdmission: vi.fn(),
            } as unknown as HttpToolPublicationOwner,
            captureBytes: 1024 * 1024,
          }
        : undefined;
      // 【補足】元ワーカーのターン。公開 shell 構成ならバックグラウンド実行レーンと子エージェントの設定も渡す。
      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
        first,
        harness,
        promptId,
        async (type, parts, model, identity) => {
          const uuid = identity?.uuid ?? randomUUID();
          await first.sink.write({
            uuid,
            parentUuid: null,
            sessionId: sessionKey.sessionId,
            timestamp: identity?.timestamp ?? new Date().toISOString(),
            type,
            model,
            cwd: root,
            version: 'g3-step3-baseline',
            daemonPromptId: promptId,
            message: { role: type === 'assistant' ? 'model' : 'user', parts },
          });
          return uuid;
        },
        () => true,
        publication,
        undefined,
        {
          settings: { mode: planMode ? 'yolo' : 'default', timeoutMs: 60_000 },
          waiters: new HostedApprovalWaiters(),
        },
        {
          profile,
          ...(commandSkills ? { skills: commandSkills, extensionConfig } : {}),
          publicPlanMode: planMode,
          ...(profile === 'hosted-workspace-shell/1' && !planMode
            ? {
                backgroundLane: {
                  resources: first.resources,
                  assertWritable: async () => {},
                },
                childAgents: {
                  funnel: new HostedChildAgentSession(
                    { authority: first.authority, resources: first.resources },
                    sessionKey,
                  ),
                  depth: 0,
                  publicChildren: true,
                  queueConsumption: () => {},
                },
              }
            : {}),
        },
      );
      // 【補足】承認対象のツール呼び出し。ツールごとに妥当な引数を三項演算子の連鎖で選ぶ。
      const call = {
        name: planMode ? 'exit_plan_mode' : publicTool,
        callId: 'original-call',
        args: planMode
          ? { plan: '# Plan\nRead the files, then update original.txt.' }
          : publicTool === 'skill'
            ? { skill: 'sample:run', args: 'argument' }
            : publicTool === 'agent'
              ? {
                  description: 'audit',
                  prompt: 'review the file',
                  run_in_background: true,
                }
              : publicTool === 'run_shell_command'
                ? { command: 'printf once' }
                : publicTool === 'web_fetch'
                  ? { url: 'https://example.com/docs', prompt: 'Summarize' }
                  : {
                      file_path: 'original.txt',
                      content: 'one original batch',
                    },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      turn.setChildModelRoute('fixture-model', {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      });
      turn.setModelRound(round);
      running = turn
        .execute(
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
          'fixture-model',
          controller.signal,
        )
        .catch((cause) => cause);
      let requestId = '';
      await vi.waitFor(
        async () => {
          const authorization = await first.authority.harnessRunAuthorization();
          expect(authorization.status).toBe('runnable');
          if (authorization.status !== 'runnable')
            throw new Error('not runnable');
          expect(authorization.checkpoint.continuation.phase).toBe(
            'await_action',
          );
          requestId = authorization.checkpoint.approval!.requestId;
          expect(first.authority.action(requestId)?.state).toBe('requested');
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
      // 【補足】承認待ちに入ったら、承認オプション（descriptor）を読んでおき、元ワーカーを閉じて実行を中断する。
      // ここから先は「元のプロセスが消えた後」の状態として扱う。
      const action = first.authority.action(requestId)!;
      const descriptor = JSON.parse(
        (await first.resources.read(action.optionsRef!)).toString(),
      );
      await first.close();
      closed = true;
      controller.abort();
      await running;
      const replacement = await openManagedSession({
        ...options,
        workerId: 'baseline-replacement',
      });
      try {
        expect(replacement.authority.action(requestId)?.state).toBe(
          'requested',
        );
        // 【補足】置き換えワーカーで承認結果を記録する。allow/deny は承認 API と同じ処理、
        // cancelled/expired は Action を終了状態にする処理を使う。
        if (decision === 'allow' || decision === 'deny') {
          const answer = await resolveHostedAction(
            replacement,
            new HostedApprovalWaiters(),
            requestId,
            {
              optionId: decision,
              inputRevision: 1,
              policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
            },
          );
          expect(answer.status).toBe(200);
        } else {
          await endHostedAction(
            replacement,
            requestId,
            decision as 'cancelled' | 'expired',
          );
        }
        // 【補足】保存された計画の検証: promptId・round・バッチ ID（元のアシスタントメッセージ）・
        // stage 'approval'・Action ID・元の runtime（バインディング）が一致し、呼び出しと入力が元のまま復元できる。
        // plan モードの場合、許可されたときだけ plan モードが解除される。
        const saved = await findHostedApprovalContinuation(
          replacement,
          promptId,
        );
        expect(saved?.plan).toMatchObject({
          promptId,
          round,
          batchId: first.authority
            .eventsInSequenceRange(1, first.authority.committedSequence)
            .find(
              (event) =>
                event.kind === 'message.committed' &&
                event.payload['role'] === 'assistant',
            )?.payload['messageId'],
          stage: 'approval',
          actionId: requestId,
          runtime: {
            bindingId: 'original-binding',
            generation: '1',
            runtimeSessionId: hostedRuntimeSessionId(promptId),
          },
        });
        expect(saved!.plan.calls[0].call).toEqual(call);
        expect(saved!.plan.calls[0].prepareKey).toBe(
          `${hostedRuntimeSessionId(promptId)}:${saved!.plan.calls[0].runtimeCallId}`,
        );
        expect(saved!.plan.calls[0].prepareReference).toMatchObject({
          sessionId: hostedRuntimeSessionId(promptId),
          promptId,
        });
        expect(saved!.inputs[0].input).toEqual(call.args);
        if (planMode)
          expect(await hostedPublicPlanActive(replacement, promptId)).toBe(
            decision !== 'allow',
          );
        expect(descriptor.v).toBe(3);
        expect(prepare).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        // 【補足】置き換えワーカーのハーネスで永続待機を解決し、準備済みの継続を採用（adopt）する。
        // 採用後は置き換え側のアクティベーション ID で 'model_output_committed' フェーズから再開可能になる。
        const harness = createManagedHarnessHandle(replacement);
        await harness.resolveDurableWait();
        await harness.adoptPreparedContinuation(promptId);
        const adopted = await replacement.authority.harnessRunAuthorization();
        expect(adopted).toMatchObject({
          status: 'runnable',
          checkpoint: {
            identity: { activationId: replacement.activation.activationId },
            continuation: { phase: 'model_output_committed' },
          },
        });
        // 【補足】skill の場合: 計画にコマンドステップ（拡張コマンドを shell で実行する手順）が保存されている。
        // 許可されていれば、保存済みバッチを再開して拡張コマンドがちょうど 1 回実行されることを確認する。
        if (publicTool === 'skill') {
          expect(saved!.plan.commandStep).toMatchObject({
            toolName: 'shell',
            configRevision: 1,
          });
          if (decision === 'allow') {
            const commandExecute = vi
              .spyOn(HostedWorkspaceBroker.prototype, 'extensionCommand')
              .mockResolvedValue({
                state: 'settled',
                result: {
                  executionStatus: 'success',
                  responseParts: [{ text: 'ran once' }],
                },
              });
            const resumed = new HostedWorkspaceToolTurn(
              { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
              replacement,
              harness,
              promptId,
              vi.fn().mockResolvedValue('unused'),
              () => true,
              publication,
              undefined,
              {
                settings: { mode: 'default', timeoutMs: 60_000 },
                waiters: new HostedApprovalWaiters(),
              },
              { profile, skills: commandSkills, extensionConfig },
            );
            const result = await resumed.resumeSavedNativeBatch(
              saved!,
              1,
              new AbortController().signal,
            );
            expect(JSON.stringify(result)).toContain('ran once');
            expect(commandExecute).toHaveBeenCalledTimes(1);
          }
        }
        // 【補足】公開 shell の run_shell_command の場合: 計画に publicationId（UUID）が保存されている。
        // 許可されていれば再開を試み、prepareV3（実際の実行準備）が保存された識別子で呼ばれることを確認する。
        // prepareV3 は意図的に失敗させ、物理的な実行の手前で止める（結果は回復要求エラーになる）。
        if (publicShell && publicTool === 'run_shell_command') {
          expect(saved!.plan.calls[0].publicationId).toMatch(
            /^[a-f0-9-]{36}$/u,
          );
          if (decision === 'allow') {
            const prepareV3 = vi
              .spyOn(HostedWorkspaceBroker.prototype, 'prepareV3')
              .mockRejectedValue(new Error('stop before physical dispatch'));
            const resumed = new HostedWorkspaceToolTurn(
              { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
              replacement,
              harness,
              promptId,
              vi.fn().mockResolvedValue('unused'),
              () => true,
              publication,
              undefined,
              {
                settings: { mode: 'default', timeoutMs: 60_000 },
                waiters: new HostedApprovalWaiters(),
              },
              {
                profile,
                backgroundLane: {
                  resources: replacement.resources,
                  assertWritable: async () => {},
                },
                childAgents: {
                  funnel: new HostedChildAgentSession(
                    {
                      authority: replacement.authority,
                      resources: replacement.resources,
                    },
                    sessionKey,
                  ),
                  depth: 0,
                  publicChildren: true,
                  queueConsumption: () => {},
                },
              },
            );
            await expect(
              resumed.resumeSavedNativeBatch(
                saved!,
                1,
                new AbortController().signal,
              ),
            ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
            expect(prepareV3).toHaveBeenCalledWith(
              saved!.plan.calls[0].runtimeCallId,
              saved!.plan.calls[0].argsDigest,
              saved!.plan.calls[0].requestDigest,
              saved!.plan.calls[0].publicationId,
              promptId,
            );
          }
        }
      } finally {
        await replacement.close();
      }
    } finally {
      controller.abort();
      await running;
      if (!closed) await first.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  TEST_TIMEOUT_MS,
);

// A6 (G1): the saved-batch owner gate refuses a non-commandStep plan under
// a Hook/MCP owner and a commandStep plan whose configRevision no longer
// matches, while a matching-revision commandStep plan proceeds past the
// gate (the A3 commandStep follow-up keeps working). The gate reads
// ownership and revisions, not plan contents — a minimal identity-matching
// plan isolates the clause (the reader has its own suite).
// G2 scope: this pins the tool-turn backstop, including that an
// extensionConfig on the turn does not exempt the owner gate. The harness
// takeover entry's `session.extensions?.enabled` clause is a separate
// route-level surface, recorded as a follow-up in the design doc.
//
// 日本語
// A6 (G1): 保存済みバッチの所有者ゲート（owner gate）は、Hook/MCP 所有者の下でのコマンドステップ無し計画と、
// configRevision がもう一致しないコマンドステップ計画を拒否する。一方、revision が一致するコマンドステップ計画は
// ゲートを通過する（A3 のコマンドステップ後続処理は動き続ける）。ゲートが読むのは所有権と revision であって
// 計画の中身ではないので、識別子だけを一致させた最小限の計画でこの条件だけを切り出して検証する
// （計画の読み取りには別のテスト群がある）。
// G2 の範囲: これはツールターン側の最終防衛線（backstop）を固定するもので、ターンに extensionConfig が
// あっても所有者ゲートが免除されないことも含む。ハーネスの引き継ぎ（takeover）入口にある
// `session.extensions?.enabled` の条件は別のルートレベルの面であり、設計書に後続課題として記録されている。
// 【補足】各行のパラメータ: hooks/mcp = ターンに Hook/MCP セッションがあるか（mcp は 'durable' 永続所有者か
// 'activation' アクティベーション単位所有者か）、planOwner = 計画の runtimeSessionId が Turn 所有者か MCP 所有者か、
// commandStep = 計画のコマンドステップ（なし / revision 不一致 / 一致）、verdict = 期待結果（拒否 / 通過）。
it.each([
  {
    owner: 'hooks',
    hooks: true,
    mcp: false,
    planOwner: 'turn',
    commandStep: 'none',
    extensionConfig: false,
    verdict: 'refuse',
  },
  {
    owner: 'mcp with a plan saved on the Turn owner',
    hooks: false,
    mcp: 'durable',
    planOwner: 'turn',
    commandStep: 'none',
    extensionConfig: false,
    verdict: 'refuse',
  },
  {
    owner: 'mcp on an activation-scoped owner',
    hooks: false,
    mcp: 'activation',
    planOwner: 'mcp',
    commandStep: 'none',
    extensionConfig: false,
    verdict: 'refuse',
  },
  {
    owner: 'mcp with a plan saved on its durable owner',
    hooks: false,
    mcp: 'durable',
    planOwner: 'mcp',
    commandStep: 'none',
    extensionConfig: false,
    verdict: 'pass',
  },
  {
    owner: 'hooks with a stale commandStep revision',
    hooks: true,
    mcp: false,
    planOwner: 'turn',
    commandStep: 'stale',
    extensionConfig: true,
    verdict: 'refuse',
  },
  {
    owner: 'hooks with a matching commandStep revision',
    hooks: true,
    mcp: false,
    planOwner: 'turn',
    commandStep: 'matching',
    extensionConfig: true,
    verdict: 'pass',
  },
  {
    owner: 'hooks with extensions and no commandStep',
    hooks: true,
    mcp: false,
    planOwner: 'turn',
    commandStep: 'none',
    extensionConfig: true,
    verdict: 'refuse',
  },
])(
  'the saved-batch owner gate: $owner ($verdict)',
  async ({ hooks, mcp, planOwner, commandStep, extensionConfig, verdict }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'g3-a6-owner-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'g3-a6-owner',
      activationLeaseDurationMs: 60_000,
      workerId: 'a6-owner-probe',
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              toolProfile: 'hosted-workspace-files/1',
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'a6-owner-probe',
      },
    });
    try {
      const promptId = randomUUID();
      // S6b: an MCP Session resumes a plan saved on its own durable owner.
      // S6b: MCP セッションは、自身の永続所有者の下で保存された計画を再開する。
      const mcpOwner =
        mcp === 'activation'
          ? 'hooks-activation-a6'
          : hostedDurableMcpOwnerId(sessionKey, undefined);
      // 【補足】パラメータに応じて Hook / MCP / extensionConfig を持つターンを作る。Hook と MCP は
      // ゲートが参照するプロパティ（broker.runtimeSessionId など）だけを持つ偽物で十分。
      // `import('./x.js').Type` は import 文を書かずに型だけを参照する TypeScript の構文。
      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
        session,
        createManagedHarnessHandle(session),
        promptId,
        vi.fn().mockResolvedValue('unused'),
        () => true,
        undefined,
        undefined,
        {
          settings: { mode: 'default', timeoutMs: 60_000 },
          waiters: new HostedApprovalWaiters(),
        },
        {
          profile: 'hosted-workspace-files/1',
          ...(hooks
            ? {
                hooks:
                  {} as unknown as import('./hosted-hook-session.js').HostedHookSession,
              }
            : {}),
          ...(mcp
            ? {
                mcp: {
                  broker: new HostedWorkspaceBroker(
                    {
                      baseUrl: 'http://127.0.0.1:1',
                      token: 'fixture-no-traffic',
                    },
                    sessionKey,
                    mcpOwner,
                  ),
                  ensureReady: async () => undefined,
                } as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
              }
            : {}),
          ...(commandStep !== 'none' || extensionConfig
            ? { extensionConfig: { revision: 1, packages: [] } }
            : {}),
        },
      );
      // 【補足】ゲート判定に必要な識別子だけを持つ最小限の保存済み計画。
      const saved = {
        plan: {
          promptId,
          calls: [],
          ...(commandStep !== 'none'
            ? {
                commandStep: {
                  toolName: 'shell',
                  configRevision: commandStep === 'stale' ? 2 : 1,
                },
              }
            : {}),
          runtime: {
            bindingId: 'binding-1',
            generation: '1',
            workspaceGeneration: '1',
            runtimeSessionId:
              mcp && planOwner === 'mcp'
                ? mcpOwner
                : hostedRuntimeSessionId(promptId),
          },
        },
        parts: [],
        inputs: [],
      } as unknown as import('./hosted-approval-continuation.js').RestoredHostedApprovalContinuation;
      const error = await turn
        .resumeSavedNativeBatch(saved, 1, new AbortController().signal)
        .catch((cause: unknown) => cause);
      // 【補足】拒否の場合は、原因（cause）が文字列 'Unsupported saved batch owner.' の回復要求エラーになる。
      if (verdict === 'refuse') {
        expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
        expect((error as HostedToolRecoveryRequiredError).cause).toBe(
          'Unsupported saved batch owner.',
        );
      } else {
        // Past the gate: the turn warms against the fixture's unreachable
        // broker, and the resume body wraps that transport failure into the
        // family error with the TypeError as its cause — never the owner
        // refusal's string cause. Dropping `!plan.commandStep &&` from the
        // gate's first arm turns this row into the owner refusal and reds it.
        //
        // 日本語
        // ゲートを通過した場合: ターンはフィクスチャの到達不能なブローカーに対してウォームアップを試み、
        // 再開処理はその通信失敗を同系統のエラーで包む。cause は TypeError（fetch failed）であり、
        // 所有者拒否の文字列 cause には決してならない。ゲートの最初の条件から `!plan.commandStep &&` を
        // 取り除くと、この行は所有者拒否になりテストが失敗する（＝その条件を固定するテスト）。
        expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
        const cause = (error as HostedToolRecoveryRequiredError).cause;
        expect(cause).toBeInstanceOf(TypeError);
        expect((cause as Error).message).toContain('fetch failed');
      }
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  TEST_TIMEOUT_MS,
);
