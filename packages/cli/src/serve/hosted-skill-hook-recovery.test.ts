/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  HookEventName,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookRecoveryRequiredError,
  HostedHookSession,
  type HostedToolInputOrder,
} from './hosted-hook-session.js';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { answerResumedTurnCalls } from './hosted-runtime-recovery.js';
import {
  HOSTED_SKILL_APPROVAL_REFUSAL,
  HostedSkillCatalog,
} from './hosted-skill-catalog.js';

// 【補足】このファイルの役割: モデルが skill ツールを呼んだ直後にハーネス（実行プロセス）が
// 落ち、別のワーカー（replacement）がセッションを引き継いだ場面の回復処理をテストする。
// 対象は hosted-runtime-recovery.ts の answerResumedTurnCalls()（未回答の functionCall に
// functionResponse を補う処理）と、hosted-hook-session.ts の PreToolUse フック（ツール実行前に
// 許可/拒否/入力書き換えを判断する利用者定義の処理）の記録の再利用。
// 検証の要点:
// 1. 元のワーカーが永続化したフック判定（deny/ask/updatedInput）を、回復時にフックを再実行せず
//    そのまま再生する（hookControl の呼び出し回数が増えないことで確認）
// 2. 拒否された Skill の本文（'Original secret body.'）を履歴に漏らさない
// 3. 判定の記録が不完全・不一致なら推測で進めず HostedHookRecoveryRequiredError で止める

// 【補足】各テストで共有する状態。output はフック実行の結果（テストごとに差し替え）、
// hookCommand はフック定義のコマンド文字列（巨大にしてサイズ上限超過を再現する用途）、
// pin はフックカタログの固定識別子（カタログ ID・リビジョン・定義ダイジェスト）。
// skills の 'review' は元の呼び出し対象、'testing' はフックの updatedInput で差し替える先。
let root: string;
let session: ManagedSession;
let output: HookOutput;
let hookCommand: string;
let hookControl: ReturnType<typeof vi.fn<HostedWorkspaceBroker['hookControl']>>;
let broker: HostedWorkspaceBroker;
const pin = {
  catalogId: 'skill-policy',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const options = { baseUrl: 'http://127.0.0.1:1', token: 'test' };
const skills = new HostedSkillCatalog([
  {
    name: 'review',
    description: 'Review code.',
    body: 'Original secret body.',
  },
  {
    name: 'testing',
    description: 'Test code.',
    body: 'Replacement test body.',
  },
]);

// 【補足】毎回の準備:
// 1. 一時ディレクトリにマネージドセッション（承認モード default）を作成する
// 2. hookControl のモックを用意する。hook-catalog には PreToolUse フック 1 件（failClosed:
//    失敗時は拒否側に倒す）を返し、hook-execute には output を返す。それ以外の操作
//    （ランタイム制御）が呼ばれたら例外にして、回復処理が余計な副作用を起こさないことを保証する
// 3. ワークスペースブローカー（HostedWorkspaceBroker）を最小限のスタブで作る
// 4. モデルの応答として「skill ツールで review を呼ぶ functionCall」を履歴に書いておく
//    （= ツール結果がまだ無い、未回答の呼び出しがある状態）
beforeEach(async () => {
  hookCommand = '';
  root = await mkdtemp(path.join(tmpdir(), 'hosted-skill-hook-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'original',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            approvalMode: 'default',
            approvalTimeoutMs: 60_000,
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  hookControl = vi.fn<HostedWorkspaceBroker['hookControl']>(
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
                config: { type: 'command', command: hookCommand },
              },
            ],
          },
        };
      if (operation.kind === 'hook-execute')
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 1, output },
        };
      throw new Error('Recovery must not call Runtime controls.');
    },
  );
  broker = {
    runtimeSessionId: 'prompt',
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
    warm: async () => undefined,
    acquire: async () => undefined,
    authorizeLifecycle: async () => undefined,
    hookControl,
  } as unknown as HostedWorkspaceBroker;
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    model: 'model',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call',
            name: 'skill',
            args: { skill: 'review' },
          },
        },
      ],
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await session.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】元のワーカーとして PreToolUse フックを発火させるヘルパー。fields で
// フック入力の一部を上書きし、toolInputOrder で計画に付ける順序タグを指定できる。
// フックの判定は永続ストアに記録され、後の recover() で再利用される。
async function firePreTool(
  fields: Record<string, unknown> = {},
  toolInputOrder?: string,
): Promise<void> {
  const hooks = new HostedHookSession(options, session, pin, broker);
  await hooks.fire(
    HookEventName.PreToolUse,
    'prompt:call',
    {
      tool_name: 'skill',
      tool_input: { skill: 'review' },
      tool_use_id: 'call',
      permission_mode: 'default',
      prompt_id: 'prompt',
      ...fields,
    },
    new AbortController().signal,
    undefined,
    undefined,
    toolInputOrder as HostedToolInputOrder | undefined,
  );
}

// 【補足】ハーネスの交代を再現するヘルパー。現在のセッションを閉じ、workerId 'replacement'
// として開き直してから answerResumedTurnCalls() を呼ぶ。戻り値は今回補った応答の数。
async function recover(): Promise<number> {
  const sessionKey = session.authority.sessionHeader.sessionKey;
  await session.close();
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'replacement',
    activationLeaseDurationMs: 60_000,
  });
  return answerResumedTurnCalls({
    session,
    sessionId: sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    skills,
    hooks: new HostedHookSession(options, session, pin, broker),
  });
}

// 【補足】フックの判定が deny/ask だった場合、回復後もその判定どおりエラー応答を書く。
// ask（ユーザー確認）は Hosted では対話できないため、承認不可を示す定型の拒否文になる。
// いずれも Skill 本文は応答に含めない。
it.each(['deny', 'ask'] as const)(
  'preserves a saved Hook %s after replacement without exposing the Skill body',
  async (permissionDecision) => {
    output = {
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision,
        permissionDecisionReason: 'Policy denied the load.',
      },
    };
    await firePreTool();
    const controls = hookControl.mock.calls.length;
    expect(await recover()).toBe(1);
    const history = await session.sink.project();
    expect(
      history.at(-1)?.message?.parts?.[0].functionResponse?.response,
    ).toEqual({
      error:
        permissionDecision === 'ask'
          ? HOSTED_SKILL_APPROVAL_REFUSAL
          : 'Policy denied the load.',
    });
    expect(JSON.stringify(history.at(-1))).not.toContain(
      'Original secret body.',
    );
    expect(hookControl).toHaveBeenCalledTimes(controls);
  },
);

// 【補足】フックが入力を書き換えた（updatedInput で skill を 'testing' に変更）場合、回復時は
// モデルが指定した元の 'review' ではなく、記録済みの書き換え後の入力で Skill を読み込むこと。
it('uses the saved Hook updatedInput after replacement instead of the original Skill name', async () => {
  output = {
    hookSpecificOutput: {
      hookEventName: HookEventName.PreToolUse,
      updatedInput: { skill: 'testing' },
    },
  };
  await firePreTool();
  const controls = hookControl.mock.calls.length;
  expect(await recover()).toBe(1);
  const history = await session.sink.project();
  expect(
    history.at(-1)?.message?.parts?.[0].functionResponse?.response?.['output'],
  ).toBe(skills.response({ skill: 'testing' }));
  expect(JSON.stringify(history.at(-1))).not.toContain('Original secret body.');
  expect(hookControl).toHaveBeenCalledTimes(controls);
});

// 【補足】計画に付いた順序タグが既知の HOSTED_TOOL_INPUT_ORDER（'pre-permission/2'）なら回復できる。
// 未知のタグ（'pre-permission/1'）だと記録の意味を確定できないため回復を拒否し、
// 履歴には何も追記しない（assistant のみのまま）。
it.each([
  { order: HOSTED_TOOL_INPUT_ORDER, recovers: true },
  { order: 'pre-permission/1', recovers: false },
])(
  'reads a Skill PreToolUse saved under order $order only when that order is known',
  async ({ order, recovers }) => {
    output = {
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        updatedInput: { skill: 'testing' },
      },
    };
    await firePreTool({}, order);
    const controls = hookControl.mock.calls.length;
    if (recovers) {
      expect(await recover()).toBe(1);
      expect(
        (await session.sink.project()).at(-1)?.message?.parts?.[0]
          .functionResponse?.response?.['output'],
      ).toBe(skills.response({ skill: 'testing' }));
    } else {
      await expect(recover()).rejects.toBeInstanceOf(
        HostedHookRecoveryRequiredError,
      );
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant'],
      );
    }
    expect(hookControl).toHaveBeenCalledTimes(controls);
  },
);

// 【補足】フック計画のマーカー（hookId '__plan__'）の書き込み自体が失敗した = フックが一度も
// 走っていないと確定できるケース。Skill は実行されなかった旨のエラー応答を永続的に書き、
// 2 回目の recover() は何も追加しない（0 件・履歴不変 = 冪等）ことを確認する。
it('durably refuses an interrupted Skill call before its PreToolUse marker committed', async () => {
  const original = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  vi.spyOn(session.authority, 'commitExtensionRecord').mockImplementation(
    async (...args) => {
      if ((args[1].record as { hookId?: string }).hookId === '__plan__')
        throw new Error('Original marker write failed.');
      return original(...args);
    },
  );
  await expect(firePreTool()).rejects.toThrow('Original marker write failed.');
  const controls = hookControl.mock.calls.length;
  expect(await recover()).toBe(1);
  const history = await session.sink.project();
  expect(history.map((entry) => entry.type)).toEqual([
    'assistant',
    'tool_result',
  ]);
  expect(
    history.at(-1)?.message?.parts?.[0].functionResponse?.response,
  ).toEqual({
    error:
      'This Skill call did not run: no PreToolUse Hook decision was recorded before the Harness was interrupted.',
  });
  expect(JSON.stringify(history.at(-1))).not.toContain('Original secret body.');
  expect(await recover()).toBe(0);
  expect(await session.sink.project()).toEqual(history);
  expect(hookControl).toHaveBeenCalledTimes(controls);
});

// 【補足】フック定義（70KiB のコマンド）がリソースサイズ上限を超え、フックは実行されず
// （hook-execute が呼ばれない）サイズ超過の拒否が記録されたケース。容量節約のためフック入力は
// 保存されない（stripped）が、記録済みの権限モードと照合して同じ拒否を再生できること。
// 承認モードが default / auto-edit / yolo のいずれでも同じ結果になる。
it.each(['default', 'auto-edit', 'yolo'])(
  'replays the committed byte-limit refusal with its recorded %s mode after the Hook input was stripped',
  async (permissionMode) => {
    hookCommand = 'x'.repeat(70 * 1024);
    await firePreTool({ permission_mode: permissionMode });
    expect(
      hookControl.mock.calls.some(
        ([operation]) => operation.kind === 'hook-execute',
      ),
    ).toBe(false);
    const controls = hookControl.mock.calls.length;
    expect(await recover()).toBe(1);
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(
      history.at(-1)?.message?.parts?.[0].functionResponse?.response,
    ).toEqual({
      error:
        'Hook data exceeds the 60 KiB resource or 8 MiB control/transaction limit.',
    });
    expect(JSON.stringify(history.at(-1))).not.toContain(
      'Original secret body.',
    );
    expect(await recover()).toBe(0);
    expect(await session.sink.project()).toEqual(history);
    expect(hookControl).toHaveBeenCalledTimes(controls);
  },
);

// 【補足】入力が保存されていない記録は、ツール入力・呼び出し ID・プロンプト ID・ツール名・
// 権限モードとの紐付けで本人確認する。どれか 1 つでも現在の呼び出しと違えば、
// 別の呼び出しの記録を流用しないよう回復を拒否する。
it.each([
  { tool_input: { skill: 'testing' } },
  { tool_use_id: 'another-call' },
  { prompt_id: 'another-prompt' },
  { tool_name: 'read_file' },
  { permission_mode: 'unknown' },
])(
  'rejects a stripped Hook input bound to different fields: %j',
  async (fields) => {
    hookCommand = 'x'.repeat(70 * 1024);
    await firePreTool(fields);
    const controls = hookControl.mock.calls.length;
    await expect(recover()).rejects.toBeInstanceOf(
      HostedHookRecoveryRequiredError,
    );
    expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
      'assistant',
    ]);
    expect(hookControl).toHaveBeenCalledTimes(controls);
  },
);

// 【補足】計画マーカーは書けたが、フックの集約結果（resultRef）の書き込みに失敗したケース。
// フックが実行されたかもしれないが結果が分からないため、自動回復はせずエラーで止める。
it('blocks recovery while the original PreToolUse result is uncommitted', async () => {
  output = { decision: 'allow' };
  const original = session.authority.commitExtensionRecord.bind(
    session.authority,
  );
  vi.spyOn(session.authority, 'commitExtensionRecord').mockImplementation(
    async (...args) => {
      const record = args[1].record as { hookId?: string; resultRef?: unknown };
      if (record.hookId === '__plan__' && record.resultRef)
        throw new Error('Original aggregate write failed.');
      return original(...args);
    },
  );
  await expect(firePreTool()).rejects.toThrow(
    'Original aggregate write failed.',
  );
  const controls = hookControl.mock.calls.length;
  await expect(recover()).rejects.toBeInstanceOf(
    HostedHookRecoveryRequiredError,
  );
  expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
    'assistant',
  ]);
  expect(hookControl).toHaveBeenCalledTimes(controls);
});
