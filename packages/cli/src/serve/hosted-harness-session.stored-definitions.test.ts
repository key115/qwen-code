/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  listeners,
  settleTimeoutMs,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// 【補足】このファイルの役割: Hosted Harness セッション（hosted-harness-session.ts の HTTP ルート）が、
// セッション作成時に指定された「保存済み定義（stored definitions）」を固定（pin）し、以後のロードでも
// 一貫して使うことを検証する。対象は次のとおり:
//   - agentDefinition: カスタムエージェント定義（agentId / revision / digest で識別し、指示文 instructionsRef や
//     スキル skillsRef を参照する）
//   - sessionSkillsRef: 組み込みエージェントに作成時だけ追加するスキル（Skills）
//   - hookCatalog: フック定義の版
// 「resident load」は同じサーバープロセス内にセッションが常駐している状態での再ロード、「cold load」は
// 別プロセス（ここでは新しい app() インスタンス = replacement）がディスク上のジャーナルから開き直すロードを指す。
// どちらでも作成時と異なる定義を渡すと 409（競合）で拒否されることが重要な不変条件。
// 共通準備は hosted-harness-session.test-helper.ts（app / headers / store / state など）。
describe('Hosted Harness stored definitions', () => {
  // 【補足】このファイルは useHostedTextSession を使わず、ブローカーのモックを入れない軽い準備を自前で行う。
  // 各テストで一時ディレクトリを作り、モデル（LLM の代わりのモック）は既定で 'hello back' を返す。
  beforeEach(async () => {
    state.root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-test-'));
    state.model.mockReset();
    state.model.mockImplementation(async () => ({
      text: 'hello back',
      model: 'test-model',
    }));
  });
  // 【補足】起動した全サーバーに DELETE を送ってセッションを閉じ（各最大 5 秒）、モックを戻し、一時ディレクトリを消す。
  afterEach(async () => {
    await Promise.all(
      [...listeners].map((listener) =>
        Promise.race([
          headers(supertest(listener).delete(`/session/${SESSION_ID}`)),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]),
      ),
    );
    vi.restoreAllMocks();
    await rm(state.root, {
      recursive: true,
      force: true,
      // A wake pump's final writes can still be in flight at teardown.
      // 後片付けの時点でも、ウェイクポンプの最後の書き込みがまだ進行中でありうる（だから削除を再試行する）。
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  // 【補足】公開サブエージェント対応（publicChildAgentsVersion=1）のカスタム Shell 定義でセッションを作り、
  // detach 後に別インスタンス（replacement）で cold load できることを確認する。
  // passiveManagedRuntimeRecovery は「ロード時に回復処理を能動的に走らせない」指定で、モデルは呼ばれない。
  // 最後に、作成時と異なる publicChildAgentsVersion=0 でのロードは 409 で拒否される（定義が固定されている）。
  it('creates and cold-loads a custom public Shell definition with base Hooks and no extension selection', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    const server = await app(true);
    const request = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      publicChildAgentsVersion: 1,
      lifecycleProtocolVersion: 2,
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
      },
      hookCatalog: {
        catalogId: 'deployment',
        catalogRevision: 1,
        definitionDigest: 'c'.repeat(64),
      },
    };
    const created = await headers(supertest(server).post('/session')).send({
      ...request,
      sessionId: SESSION_ID,
      sessionScope: 'thread',
    });
    expect(created.status).toBe(200);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ ...request, passiveManagedRuntimeRecovery: true })
      .expect(200);
    expect(state.model).not.toHaveBeenCalled();
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .expect(204);
    const refused = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    ).send({ ...request, publicChildAgentsVersion: 0 });
    expect(refused.status).toBe(409);
  });

  // 【補足】app() の第 3 引数 false で契約から 'session-extension-packages/1' 機能を外した旧来の契約にすると、
  // 公開カスタム Shell 定義でのセッション作成は 400 で拒否される（機能ゲートが閉じたまま）ことを確認する。
  it('keeps the public custom Shell gate closed on the legacy extension contract', async () => {
    const server = await app(true, undefined, false);
    await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        publicChildAgentsVersion: 1,
        agentDefinition: {
          agentId: `agent_${'a'.repeat(32)}`,
          revision: '1',
          digest: 'b'.repeat(64),
        },
      })
      .expect(400);
  });

  // 【補足】組み込みエージェントに作成時のスキル（sessionSkillsRef）を付けたセッションで、
  //   1. ロード時に sessionSkillsRef を省略 / ダイジェスト違いを渡す → 409（作成時の値と不一致）
  //   2. 同じ参照を渡す → resident load 成功（200）
  //   3. 新しいインスタンスでも省略は 409、同じ参照なら cold load 成功
  //   4. プロンプトを流すと、モデル入力の skills カタログから作成時のスキル本文が引ける
  // を順に確認する。スキル定義はリソースストアに JSON として publish し、その参照（ref = 種類 + ダイジェスト）を渡す。
  it('pins creation-time Skills for the built-in agent across resident and cold loads', async () => {
    const server = await app(true);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const sessionSkillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'added',
            description: 'Added at creation',
            body: 'SESSION_CREATION_BODY',
            base_directory: 'docs',
          },
        ]),
      ),
    );
    const request = {
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
      sessionSkillsRef,
    };
    await headers(supertest(server).post('/session')).send(request).expect(200);
    // 【補足】指定サーバーに load を送るローカル関数。`Awaited<ReturnType<typeof app>>` は
    // 「app() が返す Promise の中身の型」（= Server）を型推論で取り出す TypeScript の書き方。
    const load = (
      target: Awaited<ReturnType<typeof app>>,
      ref?: typeof sessionSkillsRef,
    ) =>
      headers(supertest(target).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        sessionSkillsRef: ref,
        driveRuntimeRecovery: true,
      });
    await load(server).expect(409);
    await load(server, { ...sessionSkillsRef, digest: 'f'.repeat(64) }).expect(
      409,
    );
    const resident = await load(server, sessionSkillsRef).expect(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', resident.body.clientId)
      .expect(204);
    const replacement = await app(true);
    await load(replacement).expect(409);
    const loaded = await load(replacement, sessionSkillsRef).expect(200);
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalled());
    const modelInput = state.model.mock.calls.at(-1)![0] as {
      agentDefinition?: unknown;
      skills?: import('./hosted-skill-catalog.js').HostedSkillCatalog;
    };
    // 【補足】組み込みエージェントなので agentDefinition は無く、スキルは 'skill' ツールとして宣言される。
    expect(modelInput.agentDefinition).toBeUndefined();
    expect(modelInput.skills?.response({ skill: 'added' })).toContain(
      'SESSION_CREATION_BODY',
    );
    expect(modelInput.skills?.declaration()?.name).toBe('skill');
  });

  // 【補足】カスタムエージェント定義（モデル指定と指示文 instructionsRef 付き）で作成したセッションについて、
  // ロード時に定義を省略・ダイジェスト違いで渡すと hosted_agent_definition_conflict で拒否され、同一 identity なら
  // 成功すること、そして DELETE 後の再ロードでもターン実行時にモデルへ定義と指示文本文
  // （'D8_PINNED_INSTRUCTIONS'）が渡ることを確認する。ロード側は identity（ID/版/ダイジェスト）だけを渡し、
  // 本体（モデル・指示文）は作成時に保存されたものが使われる点がポイント。
  it('pins stored definitions across resident and cold loads and delivers instructions to the Turn', async () => {
    const server = await app();
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const instructionsRef = await resources.publish(
      'managed-agent-instructions',
      Buffer.from('D8_PINNED_INSTRUCTIONS'),
    );
    const identity = {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
    };
    const definition = {
      ...identity,
      model: { id: 'configured' },
      instructionsRef,
    };
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      agentDefinition: definition,
    });
    expect(created.status).toBe(200);
    const load = (agentDefinition?: typeof identity) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        agentDefinition,
        driveRuntimeRecovery: true,
      });
    expect((await load()).body.error).toBe('hosted_agent_definition_conflict');
    expect(
      (await load({ ...identity, digest: 'c'.repeat(64) })).body.error,
    ).toBe('hosted_agent_definition_conflict');
    expect((await load(identity)).status).toBe(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
    const loaded = await load(identity);
    expect(loaded.status).toBe(200);
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalled());
    expect(state.model.mock.calls.at(-1)?.[0]).toMatchObject({
      agentDefinition: definition,
      agentInstructions: 'D8_PINNED_INSTRUCTIONS',
    });
    // 【補足】ターンが終わるまでは DELETE が 204 にならない可能性があるため、成功するまで再試行する。
    await vi.waitFor(
      async () => {
        const response = await headers(
          supertest(server).delete(`/session/${SESSION_ID}`),
        );
        expect(response.status).toBe(204);
      },
      { timeout: settleTimeoutMs() },
    );
  });

  // 【補足】スキル付きエージェント定義について:
  //   1. toolProfile を指定しない（スキルツールを束縛できない）作成は 400 で拒否される（unbound Skill definitions）
  //   2. files プロファイルで作成 → DELETE → 新インスタンスで identity のみ指定して cold load
  //   3. モデルが 'skill' ツールを宣言一覧から見つけて実行すると、保存済みスキル本文と base_directory が返る
  // を確認する。スキル本文は作成時に保存したリソースから読み出される。
  it('loads published Skills from the saved resource after detach and rejects unbound Skill definitions', async () => {
    const server = await app(true);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const skillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'published',
            description: 'Published instructions',
            body: 'ORIGINAL_SKILL_BODY',
            base_directory: 'docs',
          },
        ]),
      ),
    );
    const identity = {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
    };
    const definition = { ...identity, skillsRef };
    const request = {
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      agentDefinition: definition,
    };
    await headers(supertest(server).post('/session')).send(request).expect(400);
    const created = await headers(supertest(server).post('/session'))
      .send({ ...request, toolProfile: 'hosted-workspace-files/1' })
      .expect(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store(), agentDefinition: identity })
      .expect(200);
    state.model.mockImplementationOnce(async (input) => {
      const call = {
        name: 'skill',
        callId: 'call-skill',
        args: { skill: 'published' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      expect(await input.toolTurn!.declarations(input.signal)).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'skill' })]),
      );
      const result = await input.toolTurn!.execute(
        [call],
        [
          {
            functionCall: { name: call.name, id: call.callId, args: call.args },
          },
        ],
        'test-model',
        input.signal,
      );
      expect(JSON.stringify(result)).toContain('ORIGINAL_SKILL_BODY');
      expect(JSON.stringify(result)).toContain('docs');
      return { text: 'Skill loaded', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Use the published skill' }];
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );

    expect(state.model).toHaveBeenCalledOnce();
    await expect(state.model.mock.results[0].value).resolves.toMatchObject({
      text: 'Skill loaded',
    });
  });

  // #13753 I3: a snapshot child's read profile declares only read_file and
  // glob, so its Session takes no skill catalog: no instruction names a
  // skill tool that the profile would refuse, failing the Turn.
  //
  // 日本語
  // #13753 I3: スナップショット子エージェントの読み取りプロファイル（hosted-workspace-read/1）は
  // read_file と glob しか宣言しないので、そのセッションはスキルカタログを持たない。こうすることで、
  // プロファイルが拒否するはずのスキルツールを指示文が名指しして、ターンが失敗することを防ぐ。
  // 【補足】モデル入力の skills が undefined で、宣言ツールがちょうど ['read_file', 'glob'] であることを検証する。
  it('gives a read-profile Session no skill catalog from its agent definition', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    const server = await app(true);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const skillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'published',
            description: 'Published instructions',
            body: 'ORIGINAL_SKILL_BODY',
            base_directory: 'docs',
          },
        ]),
      ),
    );
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        agentDefinition: {
          agentId: `agent_${'a'.repeat(32)}`,
          revision: '1',
          digest: 'b'.repeat(64),
          skillsRef,
        },
        toolProfile: 'hosted-workspace-read/1',
        childWorkspaces: true,
        childSnapshots: true,
      })
      .expect(200);
    state.model.mockImplementationOnce(async (input) => {
      expect((input as { skills?: unknown }).skills).toBeUndefined();
      expect(
        (await input.toolTurn!.declarations(input.signal)).map(
          (tool) => tool.name,
        ),
      ).toEqual(['read_file', 'glob']);
      return { text: 'read only', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Review the change' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(state.model).toHaveBeenCalledOnce();
    await expect(state.model.mock.results[0].value).resolves.toMatchObject({
      text: 'read only',
    });
  });

  // #13905 (item 42): the drop is not create-only — a read-profile Session
  // loaded from its stored definition takes no skill catalog either, so a
  // regression that keeps the catalog on load is caught here.
  //
  // 日本語
  // #13905（項目 42）: カタログを外すのは作成時だけではない。保存済み定義からロードされた読み取りプロファイルの
  // セッションもスキルカタログを持たない。ロード時にカタログを残してしまう退行（regression）をここで検出する。
  it('keeps a loaded read-profile Session without a skill catalog from its agent definition', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    const server = await app(true);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const skillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'published',
            description: 'Published instructions',
            body: 'ORIGINAL_SKILL_BODY',
            base_directory: 'docs',
          },
        ]),
      ),
    );
    const identity = {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
    };
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        agentDefinition: { ...identity, skillsRef },
        toolProfile: 'hosted-workspace-read/1',
        childWorkspaces: true,
        childSnapshots: true,
      })
      .expect(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store(), agentDefinition: identity })
      .expect(200);
    state.model.mockImplementationOnce(async (input) => {
      expect((input as { skills?: unknown }).skills).toBeUndefined();
      expect(
        (await input.toolTurn!.declarations(input.signal)).map(
          (tool) => tool.name,
        ),
      ).toEqual(['read_file', 'glob']);
      return { text: 'read only', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Review the change' }];
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(state.model).toHaveBeenCalledOnce();
    await expect(state.model.mock.results[0].value).resolves.toMatchObject({
      text: 'read only',
    });
  });

  // 【補足】クラッシュ回復のテスト。手動（isClientInitiated=true、model_invocable=false）で呼ばれた
  // 400KB 超の巨大スキルについて、アシスタントのツール呼び出し記録はジャーナルに確定したが、ツール応答
  // （tool_result）の書き込みが失敗した状況を作る。手順:
  //   1. ManagedSessionRecordSink.write をスパイし、skill の tool_result 書き込みだけ例外にする
  //   2. プロンプトを流すとターンが回復待ち（recoveryBlocked=true）で止まる
  //   3. モックを戻して detach し、新インスタンスで driveRuntimeRecovery 付きでロードする
  //   4. 回復ターンの resumeFromToolResults に元のスキル本文が入り（「never ran」扱いではない）、
  //      かつ 'Tool output truncated.' で約 200KB 未満に切り詰められていることを確認する
  // 応答が失われてもスキルは副作用の無い読み取りなので再現でき、巨大な出力はコンテキストを圧迫しないよう切り詰められる。
  it('recovers a large manual Skill call whose assistant committed before its response', async () => {
    const server = await app(true);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const skillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'published',
            description: 'Instructions',
            body: 'RECOVERED_ORIGINAL_SKILL' + 'x'.repeat(400 * 1024),
            model_invocable: false,
          },
        ]),
      ),
    );
    const identity = {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
    };
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        agentDefinition: { ...identity, skillsRef },
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    // 【補足】元の write を退避し、対象以外のレコードは本物の処理に委ねる（`function` 構文で this を受け取る）。
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    const write = vi
      .spyOn(ManagedSessionRecordSink.prototype, 'write')
      .mockImplementation(async function (
        this: ManagedSessionRecordSink,
        record,
      ) {
        if (
          record.type === 'tool_result' &&
          record.message?.parts?.some(
            (part) => part.functionResponse?.name === 'skill',
          )
        )
          throw new Error('Simulated Skill response commit failure');
        return originalWrite.call(this, record);
      });
    state.model.mockImplementationOnce(async (input) => {
      const call = {
        name: 'skill',
        callId: 'call-recover-skill',
        args: { skill: 'published' },
        isClientInitiated: true,
        prompt_id: PROMPT_ID,
      };
      await input.toolTurn!.execute(
        [call],
        [
          {
            functionCall: { name: call.name, id: call.callId, args: call.args },
          },
        ],
        'test-model',
        input.signal,
      );
      return { text: 'unreached', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Load instructions' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    // The slow-host settle budget, not vitest's 1 s default: this poll flipped
    // in CI on a loaded ecs host (#15579, run 40182849995) before the
    // recovery-blocked state landed.
    // vitest 既定の 1 秒ではなく、遅いホスト向けの清算待ち予算（settleTimeoutMs）を使う: このポーリングは
    // 負荷の高い ECS ホスト上の CI で、回復ブロック状態に達する前にタイムアウトして不安定化したことがある
    // （#15579、run 40182849995）。
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    write.mockRestore();
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId,
    );
    let recovered: readonly unknown[] | undefined;
    state.model.mockImplementationOnce(async (input) => {
      recovered = input.resumeFromToolResults;
      return { text: 'continued', model: 'test-model' };
    });
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        agentDefinition: identity,
        driveRuntimeRecovery: true,
      })
      .expect(200);
    await vi.waitFor(
      () =>
        expect(JSON.stringify(recovered)).toContain('RECOVERED_ORIGINAL_SKILL'),
      { timeout: settleTimeoutMs() },
    );
    expect(JSON.stringify(recovered)).not.toContain('never ran');
    expect(JSON.stringify(recovered)).toContain('Tool output truncated.');
    expect(JSON.stringify(recovered).length).toBeLessThan(201000);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
  });
});
