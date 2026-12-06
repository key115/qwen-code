/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッション（hosted-harness-session.ts）の
// 「拡張機能（extension）・スキル（Skill）・フック（Hook）」まわりのルートと所有者（owner）管理のテスト。
// 主な検証対象:
//   1. /session/:id/extensions/skills/*（Runtime Skill の候補・スナップショット・アーカイブ取得）の拒否理由の伝播
//   2. 作成時の initialSelection（最初に有効化する拡張パッケージ指定）で Skill/Hook が初回 Turn から使えること
//   3. /extensions/management による拡張選択の変更（revision の更新）と、そのときの Hook セッション再構築
//   4. detach / delete / reload の際に、Broker 上の「ランタイムセッション所有者（runtimeSessionId）」を
//      解放（release）してよいか・残すべきか（再取得できなくなる tombstone を作らないか）
//   5. 「再読み込み後も安定な owner」を判定する reloadStableOwnerIds() の単体検証と、
//      拡張無効時に tool_stage ドメインの記録を含む Session の load を拒否すること
// 【補足】用語:
//   - Broker（HostedWorkspaceBroker）: ハーネスと、実際にコマンドやフックを実行するワークスペース
//     ランタイムの仲介役。テストでは prototype のメソッドを vi.spyOn で差し替えて模擬する。
//   - owner（runtimeSessionId）: Broker 上でワークスペースのマウントを保持する主体の ID。
//     拡張由来のものは 'extensions-components-<sha256(sessionKey, revision)>'、MCP 由来は 'mcp-<digest>' のように
//     決定的（deterministic）に計算されるため、再読み込み後も同じ ID を再取得（acquire）できる必要がある。
//   - release（終端的解放）は Broker 側に RELEASED の墓標（tombstone）を残し、同じ ID は二度と acquire できない。
//     releaseMount（マウント返却）は墓標を残さない。
// 共通フィクスチャ: hosted-harness-session.test-helper.ts と hosted-harness-session-approvals.test-helper.ts。
import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  mcpApp,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { create as createTar } from 'tar';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { prepareManagedPackageImport } from '@qwen-code/qwen-code-core/extension/managed-package-import.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { reloadStableOwnerIds } from './hosted-harness-session.js';
import {
  type HostedHookSession,
  hostedConfigScopedOwnerId,
} from './hosted-hook-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookCatalog } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';

// 【補足】describe 名は承認テストと同じだが、useToolApprovals() による Broker の成功モック
// （warm / acquire / release などを常に成功させる）を土台として共有するためにこの名前を使っている【推測】。
describe('Hosted Harness tool approvals', () => {
  useToolApprovals();

  // 【補足】Runtime Skill ルート 3 種（候補一覧・スナップショット作成・アーカイブ取得）について:
  //   1. Broker が既知の拒否コード（HostedWorkspaceBrokerRejection）を返したら、そのコードを 409 でそのまま返す
  //   2. 未知の例外（内部の通信詳細を含みうる）なら、詳細を漏らさず汎用コード（fallback）に置き換える
  //   3. どちらも再試行（replay）せず skillControl は 1 回ずつしか呼ばれない、warm やモデル呼び出しも起きない
  // it.each の配列は [route, Broker の拒否コード, 汎用フォールバックコード] の組。
  it.each([
    ['candidates', 'skill_source_busy', 'hosted_skill_source_unavailable'],
    ['snapshot', 'source_changed', 'hosted_skill_source_unavailable'],
    [
      'archive',
      'skill_snapshot_unavailable',
      'hosted_skill_snapshot_unavailable',
    ],
  ])(
    'preserves Runtime Skill refusals on the %s route without replay',
    async (route, code, fallback) => {
      const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'skillControl');
      const warm = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'warm')
        .mockResolvedValue();
      const { server, authorize } = await mcpApp();
      const warmCalls = warm.mock.calls.length;
      const operationId = randomUUID();
      const send = () => {
        const base = `/session/${SESSION_ID}/extensions/skills`;
        const request =
          route === 'snapshot'
            ? supertest(server)
                .post(`${base}/snapshot`)
                .send({
                  operationId,
                  owner: { bindingId: 'binding', generation: '1' },
                  path: '.qwen/skills/check',
                  digest: 'a'.repeat(64),
                })
            : supertest(server).get(
                route === 'candidates'
                  ? `${base}/candidates`
                  : `${base}/archives/${randomUUID()}?operationId=${operationId}&bindingId=binding&generation=1&offset=0`,
              );
        return authorize(request);
      };
      control.mockRejectedValueOnce(
        new HostedWorkspaceBrokerRejection(409, code),
      );
      expect((await send().expect(409)).body).toMatchObject({ code });
      expect(control).toHaveBeenCalledOnce();
      control.mockRejectedValueOnce(new Error('private transport detail'));
      expect((await send().expect(409)).body).toMatchObject({ code: fallback });
      expect(control).toHaveBeenCalledTimes(2);
      expect(warm).toHaveBeenCalledTimes(warmCalls);
      expect(state.model).not.toHaveBeenCalled();
      await authorize(
        supertest(server).delete(`/session/${SESSION_ID}`),
      ).expect(204);
    },
  );

  // 【補足】単体 Skill（SKILL.md 1 枚）をパッケージ化して initialSelection で固定（pin）し、
  // 最初の Turn から skill ツール経由で読み込めることを、本物のパッケージ処理系を使って確認する。
  // 手順:
  //   1. SKILL.md を tar.gz に固め、prepareManagedPackageImport でマネージドパッケージに変換
  //   2. 本物の ManagedExtensionRuntime を作り、パッケージキャッシュにアップロード
  //   3. Broker の extensionControl（status / prepare / activate）をこのランタイムへ転送するようモック
  //   4. initialSelection 付きで Session を作成（作成時に拡張が有効化される）
  //   5. モデルモック内で skill ツールを実際に実行し、SKILL.md の本文（PINNED_REVIEW_INSTRUCTIONS）が
  //      ツール結果に含まれることを確認
  // capabilityDigest を developer 用に差し替えるのは、開発者プロセスグループ実行モードを許可させるため。
  it('loads a pinned standalone Skill through the skill tool on the first Hosted turn', async () => {
    const archive = path.join(state.root, 'source.tar.gz');
    await writeFile(
      path.join(state.root, 'SKILL.md'),
      '---\nname: review\ndescription: Review changes\n---\nFollow PINNED_REVIEW_INSTRUCTIONS.',
    );
    await createTar({ cwd: state.root, file: archive, gzip: true }, [
      'SKILL.md',
    ]);
    const target = { platform: 'linux', arch: 'any' } as const;
    const prepared = await prepareManagedPackageImport(
      archive,
      {
        sourceKind: 'skill',
        sourceDigest: createHash('sha256')
          .update(await readFile(archive))
          .digest('hex'),
        target,
        compilerVersion: 1,
      },
      { destination: path.join(state.root, 'compiled') },
    );
    const runtime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: path.join(state.root, 'runtime'),
      admitted: async (sessionId) => sessionId === SESSION_ID,
      idle: () => true,
      compile: async (root) =>
        (await compileManagedExtensionPackage(root, { target })).contributions,
      drain: async () => undefined,
      install: async () => undefined,
    });
    await runtime.cache.upload(
      prepared.packageDigest,
      createReadStream(prepared.archivePath),
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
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
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        initialSelection: {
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
      })
      .expect(200);
    state.model.mockImplementationOnce(async ({ signal, toolTurn, skills }) => {
      expect(skills?.invocations('/review:review')).toEqual(['review:review']);
      expect(await toolTurn!.declarations(signal)).toContainEqual(
        expect.objectContaining({ name: 'skill' }),
      );
      const args = { skill: 'review:review' };
      const call = {
        name: 'skill',
        args,
        callId: 'call-review',
        prompt_id: PROMPT_ID,
        isClientInitiated: false,
      };
      const result = await toolTurn!.execute(
        [call],
        [{ functionCall: { name: call.name, id: call.callId, args } }],
        'test-model',
        signal,
      );
      expect(JSON.stringify(result)).toContain('PINNED_REVIEW_INSTRUCTIONS');
      return { text: 'Reviewed', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Review these changes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      expect(state.model).toHaveBeenCalledOnce();
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId)
        .expect(200);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    await expect(state.model.mock.results[0].value).resolves.toMatchObject({
      text: 'Reviewed',
    });
  });

  // 【補足】Skill と Hook の両方を含む拡張パッケージ（qwen-extension.json + skills/ + hooks/）の場合。
  // Hook（command 型の collect.sh）はこの環境では動かせないため、prepare の結果で degradedComponents に
  // 'hooks' が報告される（劣化扱い）一方、Skill は通常どおり初回 Turn から使えることを確認する。
  // つまり「一部の構成要素が使えなくてもパッケージ全体を拒否しない」ことの検証。
  it('loads a mixed skills+hook package on the first Hosted turn and reports hooks degraded', async () => {
    const archive = path.join(state.root, 'mixed.tar.gz');
    await writeFile(
      path.join(state.root, 'qwen-extension.json'),
      JSON.stringify({ name: 'review', version: '1.0.0' }),
    );
    await mkdir(path.join(state.root, 'skills', 'review'), {
      recursive: true,
    });
    await writeFile(
      path.join(state.root, 'skills', 'review', 'SKILL.md'),
      '---\nname: review\ndescription: Review changes\n---\nFollow PINNED_REVIEW_INSTRUCTIONS.',
    );
    await mkdir(path.join(state.root, 'hooks'), { recursive: true });
    await writeFile(
      path.join(state.root, 'hooks', 'hooks.json'),
      JSON.stringify({
        PostToolUse: [{ hooks: [{ type: 'command', command: 'collect.sh' }] }],
      }),
    );
    await createTar({ cwd: state.root, file: archive, gzip: true }, [
      'qwen-extension.json',
      'skills',
      'hooks',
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
      { destination: path.join(state.root, 'compiled-mixed') },
    );
    const runtime = new ManagedExtensionRuntime({
      executionMode: 'developer-process-group',
      directory: path.join(state.root, 'runtime-mixed'),
      admitted: async (sessionId) => sessionId === SESSION_ID,
      idle: () => true,
      compile: async (root) =>
        (await compileManagedExtensionPackage(root, { target })).contributions,
      drain: async () => undefined,
      install: async () => undefined,
    });
    await runtime.cache.upload(
      prepared.packageDigest,
      createReadStream(prepared.archivePath),
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    let degradedComponents: ReadonlyArray<'mcp' | 'hooks'> | undefined;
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
        case 'extension-prepare': {
          const result = await runtime.prepare(
            SESSION_ID,
            operation.command,
            operation,
          );
          degradedComponents = result.packages[0]?.degradedComponents;
          return { ...result };
        }
        case 'extension-activate':
          return {
            ...(await runtime.activate(SESSION_ID, operation.operationId)),
          };
        default:
          throw new Error(`Unexpected extension operation: ${operation.kind}`);
      }
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        initialSelection: {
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
      })
      .expect(200);
    expect(degradedComponents).toEqual(['hooks']);
    state.model.mockImplementationOnce(async ({ signal, toolTurn, skills }) => {
      expect(skills?.invocations('/review:review')).toEqual(['review:review']);
      const args = { skill: 'review:review' };
      const call = {
        name: 'skill',
        args,
        callId: 'call-review-mixed',
        prompt_id: PROMPT_ID,
        isClientInitiated: false,
      };
      const result = await toolTurn!.execute(
        [call],
        [{ functionCall: { name: call.name, id: call.callId, args } }],
        'test-model',
        signal,
      );
      expect(JSON.stringify(result)).toContain('PINNED_REVIEW_INSTRUCTIONS');
      return { text: 'Reviewed mixed', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'Review these changes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      expect(state.model).toHaveBeenCalledOnce();
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId)
        .expect(200);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    await expect(state.model.mock.results[0].value).resolves.toMatchObject({
      text: 'Reviewed mixed',
    });
  });

  // 【補足】initialSelection の prepare が失敗した Session の扱い。
  // 手順と期待:
  //   1. 元のハーネス（original）で作成も load も 503 になる（prepare が例外）
  //   2. 別プロセス相当の新ハーネス（replacement）で passiveManagedRuntimeRecovery 付き load をすると、
  //      拡張制御を再実行せずに（control の呼び出し回数 3 のまま）管理用に Session を読み込める
  //   3. その状態では最初の Prompt は 409 でブロックされる（拡張構成が未完了のため）
  //   4. /extensions/management で同じ選択をやり直すと revision 1 で active になる（修復）
  //   5. 同じ expectedRevision での再送は revision 競合（409）になり、Broker は呼ばれない
  //   6. 修復後は Prompt が受理され、モデルが 1 回だけ呼ばれる
  // runtimeStates は operationId ごとの拡張状態（prepared / active）を覚える簡易的な Runtime の模擬。
  it('loads a failed initial extension selection for management while keeping the first Prompt blocked', async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'original-binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    let failPrepare = true;
    const runtimeStates = new Map<string, string>();
    const control = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'extensionControl')
      .mockImplementation(async (operation) => {
        const common = {
          operationId: operation.operationId,
          executionMode: 'developer-process-group',
        };
        if (operation.kind === 'extension-prepare') {
          if (failPrepare) throw new Error('invalid initial package');
          runtimeStates.set(operation.operationId, 'prepared');
          return {
            ...common,
            state: 'prepared',
            expectedRevision: operation.expectedRevision,
            revision: operation.expectedRevision + 1,
            packages: operation.extensions.map((pin) => ({
              pin,
              assetRoot: `extension://${pin.extensionId}/`,
              contributions: {
                skills: [],
                commands: [],
                agents: [],
                context: [],
                mcpServers: {},
                hooks: {},
                settings: [],
              },
            })),
            mcpServers: [],
            hookCatalog: null,
          };
        }
        if (operation.kind === 'extension-activate')
          runtimeStates.set(operation.operationId, 'active');
        return {
          ...common,
          state: runtimeStates.get(operation.operationId),
          revision: 1,
        };
      });
    const initialSelection = {
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision: 0,
      extensions: [
        {
          extensionId: 'sample',
          packageRevision: 1,
          packageDigest: 'b'.repeat(64),
        },
      ],
    };
    const definition = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      publicChildAgentsVersion: 1,
      agentDefinition: {
        agentId: `agent_${'c'.repeat(32)}`,
        revision: '1',
        digest: 'd'.repeat(64),
      },
      initialSelection,
    };
    const original = await app(true);
    await headers(supertest(original).post('/session'))
      .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
      .expect(503);
    await headers(supertest(original).post(`/session/${SESSION_ID}/load`))
      .send(definition)
      .expect(503);
    expect(control.mock.calls.map(([operation]) => operation.kind)).toEqual([
      'extension-status',
      'extension-status',
      'extension-prepare',
    ]);
    const replacement = await app(true);
    const attachment = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ ...definition, passiveManagedRuntimeRecovery: true })
      .expect(200);
    expect(control).toHaveBeenCalledTimes(3);
    expect(HostedWorkspaceBroker.prototype.warm).toHaveBeenCalledOnce();
    expect(state.model).not.toHaveBeenCalled();
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', attachment.body.clientId);
    const prompt = [{ type: 'text', text: 'start after configuration' }];
    const promptBody = {
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    };
    await authorize(
      supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
    )
      .send(promptBody)
      .expect(409);
    failPrepare = false;
    const repair = await authorize(
      supertest(replacement).post(
        `/session/${SESSION_ID}/extensions/management`,
      ),
    )
      .send({ ...initialSelection, operationId: randomUUID() })
      .expect(202);
    expect(repair.body).toMatchObject({
      revision: 1,
      operation: { state: 'active' },
    });
    const callsBeforeConflict = control.mock.calls.length;
    const rejected = await authorize(
      supertest(replacement).post(
        `/session/${SESSION_ID}/extensions/management`,
      ),
    )
      .send({ ...initialSelection, operationId: randomUUID() })
      .expect(409);
    expect(rejected.body).toMatchObject({
      error: 'extension_config_revision_conflict',
    });
    expect(control).toHaveBeenCalledTimes(callsBeforeConflict);
    state.model.mockResolvedValue({ text: 'ready', model: 'test-model' });
    await authorize(
      supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
    )
      .send(promptBody)
      .expect(202);
    await waitFor(async () => {
      const status = await authorize(
        supertest(replacement).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    expect(state.model).toHaveBeenCalledOnce();
    await authorize(
      supertest(replacement).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】拡張の revision が上がっても Hook カタログが同じまま、かつ旧 owner がマウントを保持している場合に、
  // apply を recovery_required で止めず、新しい revision 用の owner で Hook セッションを作り直すことを確認する。
  // 観察方法: hookControl の 'hook-execute' が呼ばれたときの this.runtimeSessionId（= owner）を hookOwners に記録し、
  // 1 回目の Hook は revision 1 の owner、2 回目は revision 2 の owner で実行されたことを確かめる。
  it('rebuilds the Hook session on the new owner when a revision bump keeps the catalog while the mount is held', async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'original-binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    const catalog: ManagedHookCatalog = {
      ...hookPin,
      hooks: [
        {
          hookId: 'Notification',
          eventName: HookEventName.Notification,
          sequential: false,
          async: false,
          failClosed: true,
          onceKey: null,
          config: { type: 'command' },
        },
      ],
    };
    const hookOwners: string[] = [];
    // R14-1: track terminal releases as durable RELEASED tombstones. The
    // enable() owner swap closes the previous owner; a post-swap apply failure
    // leaves the durable active naming the previous revision, so a reload
    // recomputes that same id and must still re-acquire it.
    // R14-1: 終端的な解放（release）を、永続的な RELEASED 墓標（tombstone）として記録する。
    // enable() による owner の差し替えは以前の owner を閉じる。差し替え後に apply が失敗すると、
    // 永続化された active 記録は以前の revision を指したままになるので、再読み込みは同じ ID を
    // 計算し直し、それを再取得（re-acquire）できなければならない。
    // 【補足】下の acquire モックは、墓標のある ID の再取得を 409 で拒否する本物の Broker の振る舞いを再現する。
    const releasedOwners = new Set<string>();
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        releasedOwners.add(this.runtimeSessionId);
      },
    );
    vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        if (releasedOwners.has(this.runtimeSessionId))
          throw new HostedWorkspaceBrokerRejection(
            409,
            'runtime_session_not_acquirable',
          );
        this.runtime = {
          bindingId: 'original-binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog,
          };
        if (operation.kind === 'hook-execute')
          hookOwners.push(this.runtimeSessionId);
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            output: { hookSpecificOutput: { additionalContext: 'checked' } },
          },
        };
      },
    );
    const runtimeStates = new Map<string, string>();
    let currentRevision = 0;
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'extensionControl',
    ).mockImplementation(async (operation) => {
      const common = {
        operationId: operation.operationId,
        executionMode: 'developer-process-group',
      };
      if (operation.kind === 'extension-prepare') {
        runtimeStates.set(operation.operationId, 'prepared');
        currentRevision = operation.expectedRevision + 1;
        return {
          ...common,
          state: 'prepared',
          expectedRevision: operation.expectedRevision,
          revision: currentRevision,
          packages: operation.extensions.map((pin) => ({
            pin,
            assetRoot: `extension://${pin.extensionId}/`,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: {},
              settings: [],
            },
          })),
          mcpServers: [],
          hookCatalog: hookPin,
        };
      }
      if (operation.kind === 'extension-activate')
        runtimeStates.set(operation.operationId, 'active');
      return {
        ...common,
        state: runtimeStates.get(operation.operationId),
        revision: currentRevision,
      };
    });
    const selection = (expectedRevision: number) => ({
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision,
      extensions: [
        {
          extensionId: 'sample',
          packageRevision: 1,
          packageDigest: 'b'.repeat(64),
        },
      ],
    });
    const definition = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      publicChildAgentsVersion: 1,
      agentDefinition: {
        agentId: `agent_${'c'.repeat(32)}`,
        revision: '1',
        digest: 'd'.repeat(64),
      },
      initialSelection: selection(0),
    };
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
      .expect(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId);
    // The initial selection already booted the extension to revision 1 with
    // the Hook catalog bound. Fire a Hook so the session acquires and holds
    // its Workspace mount.
    // 初期選択によって拡張はすでに revision 1 で起動し、Hook カタログも結び付いている。
    // Hook を 1 回発火させ、Session にワークスペースのマウントを取得・保持させる。
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    )
      .send({
        operationId: randomUUID(),
        event: 'Notification',
        input: { message: 'ready', notification_type: 'test' },
      })
      .expect(200);
    // A revision bump that keeps the Hook catalog pin must close and rebuild
    // the Hook session on the new owner — not park the apply at
    // recovery_required because the mount is held.
    // Hook カタログの固定（pin）を保ったまま revision を上げる場合、Hook セッションを閉じて新しい owner 上で
    // 作り直さなければならない。マウントが保持されているからといって apply を recovery_required で
    // 止めてはいけない。
    const second = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/extensions/management`),
    )
      .send(selection(1))
      .expect(202);
    expect(second.body).toMatchObject({
      revision: 2,
      operation: { state: 'active' },
    });
    // Pin the rebuild itself, not just "not parked": fire a second Hook and
    // observe which owner its broker carries. A no-arg handover would keep the
    // old owner; closing without rebuilding would leave no usable Hook session.
    // 「止まらなかった」ことだけでなく、作り直しそのものを確かめる: 2 回目の Hook を発火させ、その Broker が
    // どの owner を持っているかを観察する。引数なしの引き継ぎ（handover）なら古い owner のまま、
    // 作り直さずに閉じるだけなら使える Hook セッションが残らない。
    // 【補足】ownerFor は本番と同じ式（sha256(JSON.stringify([sessionKey, revision]))）で
    // 期待される owner ID を計算する。
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const ownerFor = (revision: number) =>
      `extensions-components-${createHash('sha256')
        .update(JSON.stringify([sessionKey, revision]))
        .digest('hex')}`;
    expect(hookOwners[0]).toBe(ownerFor(1));
    // R14-1: the swap handed the old owner's mount back non-terminally. Its id
    // must stay re-acquirable — a post-swap apply failure leaves the durable
    // active naming revision 1, and the reload recomputes exactly this id.
    // R14-1: 差し替えでは、古い owner のマウントを非終端的に（墓標を残さずに）返却した。その ID は
    // 再取得可能なままでなければならない — 差し替え後に apply が失敗すると、永続化された active は
    // revision 1 を指したままになり、再読み込みはまさにこの ID を計算し直すからである。
    expect(releasedOwners.has(ownerFor(1))).toBe(false);
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    )
      .send({
        operationId: randomUUID(),
        event: 'Notification',
        input: { message: 'after bump', notification_type: 'test' },
      })
      .expect(200);
    expect(hookOwners).toHaveLength(2);
    expect(hookOwners[1]).toBe(ownerFor(2));
    expect(hookOwners[1]).not.toBe(hookOwners[0]);
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】detach（クライアントの切り離し。Session 自体は残る）では、決定的に計算される Hook の owner を
  // 終端解放してはいけないことの検証（R13-1）。detach 後に同じ revision で再読み込みすると同じ owner ID が
  // 計算されるため、ここで墓標を残すと以後の Hook がすべて acquire 拒否で動かなくなる。
  it('keeps the deterministic Hook owner re-acquirable across a detach and same-revision reload (R13-1)', async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
    // A Broker that refuses to re-acquire a terminally released owner, exactly
    // as acquireNewSession refuses any non-ACQUIRING row. The released set is
    // the durable RELEASED tombstone: it survives the reload.
    // 終端解放された owner の再取得を拒否する Broker を用意する。これは acquireNewSession が
    // ACQUIRING 以外の行を拒否するのとまったく同じ振る舞いである。releasedOwners は永続的な
    // RELEASED 墓標を表し、再読み込みをまたいで残る。
    const releasedOwners = new Set<string>();
    const runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = runtime;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        if (releasedOwners.has(this.runtimeSessionId))
          throw new HostedWorkspaceBrokerRejection(
            409,
            'runtime_session_not_acquirable',
          );
        this.runtime = runtime;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        releasedOwners.add(this.runtimeSessionId);
      },
    );
    // A mount handback frees the mount without tombstoning the owner.
    // マウントの返却（releaseMount）はマウントを解放するが、owner に墓標は残さない。
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();
    const catalog: ManagedHookCatalog = {
      ...hookPin,
      hooks: [
        {
          hookId: 'Notification',
          eventName: HookEventName.Notification,
          sequential: false,
          async: false,
          failClosed: true,
          onceKey: null,
          config: { type: 'command' },
        },
      ],
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog,
          };
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            output: { hookSpecificOutput: { additionalContext: 'checked' } },
          },
        };
      },
    );
    const runtimeStates = new Map<string, string>();
    let currentRevision = 0;
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'extensionControl',
    ).mockImplementation(async (operation) => {
      const common = {
        operationId: operation.operationId,
        executionMode: 'developer-process-group',
      };
      if (operation.kind === 'extension-prepare') {
        runtimeStates.set(operation.operationId, 'prepared');
        currentRevision = operation.expectedRevision + 1;
        return {
          ...common,
          state: 'prepared',
          expectedRevision: operation.expectedRevision,
          revision: currentRevision,
          packages: operation.extensions.map((pin) => ({
            pin,
            assetRoot: `extension://${pin.extensionId}/`,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: {},
              settings: [],
            },
          })),
          mcpServers: [],
          hookCatalog: hookPin,
        };
      }
      if (operation.kind === 'extension-activate')
        runtimeStates.set(operation.operationId, 'active');
      return {
        ...common,
        state: runtimeStates.get(operation.operationId),
        revision: currentRevision,
      };
    });
    const selection = (expectedRevision: number) => ({
      operationId: randomUUID(),
      actorKey: 'a'.repeat(64),
      expectedRevision,
      extensions: [
        {
          extensionId: 'sample',
          packageRevision: 1,
          packageDigest: 'b'.repeat(64),
        },
      ],
    });
    const definition = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      publicChildAgentsVersion: 1,
      agentDefinition: {
        agentId: `agent_${'c'.repeat(32)}`,
        revision: '1',
        digest: 'd'.repeat(64),
      },
      initialSelection: selection(0),
    };
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const ownerFor = (revision: number) =>
      `extensions-components-${createHash('sha256')
        .update(JSON.stringify([sessionKey, revision]))
        .digest('hex')}`;
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
      .expect(200);
    const clientId = created.body.clientId as string;
    const fireHook = (message: string) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/hooks/operations`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          operationId: randomUUID(),
          event: 'Notification',
          input: { message, notification_type: 'test' },
        });
    // Fire a Hook so the deterministic owner acquires and holds the mount.
    // Hook を発火させ、決定的な owner にマウントを取得・保持させる。
    await fireHook('ready').expect(200);
    expect(releasedOwners.has(ownerFor(1))).toBe(false);
    // Detach, then reload the SAME Session at the SAME configRevision in a
    // fresh harness process. The load recomputes the identical deterministic
    // owner id; a terminal release on detach would have tombstoned it and the
    // next Hook's acquire would be refused.
    // detach してから、同じ Session を同じ configRevision で新しいハーネスプロセスに再読み込みする。
    // 読み込み時には同一の決定的 owner ID が計算し直される。detach で終端解放していたら墓標が残り、
    // 次の Hook の acquire は拒否されてしまう。
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    // The detach must not terminally release the deterministic owner: the next
    // load recomputes the identical id from (sessionKey, configRevision) and
    // must re-acquire it. A terminal release here persists a RELEASED tombstone
    // that acquireNewSession refuses, killing every Hook after the reload. The
    // acquire mock above refuses any re-acquire of a released id, so this is
    // exactly the condition that would wedge the reload.
    // detach は決定的な owner を終端解放してはならない: 次の読み込みは (sessionKey, configRevision) から
    // 同一の ID を計算し直し、それを再取得しなければならない。ここで終端解放すると acquireNewSession が
    // 拒否する RELEASED 墓標が永続化され、再読み込み後の Hook がすべて動かなくなる。上の acquire モックは
    // 解放済み ID の再取得をすべて拒否するので、これはまさに再読み込みを行き詰まらせる条件である。
    expect(releasedOwners.has(ownerFor(1))).toBe(false);
  });

  it.each([
    { arm: 'detach', terminal: false },
    { arm: 'delete', terminal: true },
    { arm: 'detach, row already released', terminal: false, releasedRow: true },
    { arm: 'delete, no hold row', terminal: true, noHoldRow: true },
  ])(
    'exempts a durable MCP owner with no live object on $arm',
    async ({ terminal, releasedRow = false, noHoldRow = false }) => {
      // R8-2: the mcp-<digest> family needs the same durable source the
      // config-scoped family got in R5-1. A plain Session builds neither live
      // object, so nothing here is nulled by the test; the restore seeds the
      // owner from the Broker's hold rows and the durable configuration row
      // is what must keep it exempt.
      // R8-2: mcp-<digest> 系の owner にも、R5-1 で設定スコープ系の owner に与えたのと同じ永続的な根拠が要る。
      // 通常の Session はどちらの生きたオブジェクト（Hook セッション / MCP セッション）も作らないので、
      // ここではテストが何かを null にしているわけではない。復元処理は Broker の保持行（hold row）から
      // owner を拾い、永続化された設定行（configuration row）こそが、それを解放対象から除外し続ける根拠になる。
      // 【補足】it.each の各ケース:
      //   - detach: 終端ではないので MCP owner は解放されない
      //   - delete: Session を終わらせるので解放される
      //   - detach かつ設定行が既に released: 後継が再計算しない ID なので除外されず、detach でも解放される
      //   - delete かつ保持行なし: 保持行からは辿れないが、永続 MCP 系を列挙する掃除（sweep）で解放される（R9-1）
      // 期待値は「terminal || releasedRow のときだけ解放される」。
      const released: string[] = [];
      const runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = runtime;
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          released.push(this.runtimeSessionId);
        },
      );
      const durableMcpOwner = `mcp-${'e'.repeat(64)}`;
      const definition = {
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        publicChildAgentsVersion: 1,
      };
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
        .expect(200);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .expect(204);
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'activeHoldRuntimeSessionIds',
      ).mockResolvedValue(noHoldRow ? [] : [durableMcpOwner]);
      const reloaded = await app(true);
      const loaded = await headers(
        supertest(reloaded).post(`/session/${SESSION_ID}/load`),
      ).send(definition);
      expect(loaded.status).toBe(200);
      // 【補足】wakeDeps.last はテストヘルパーのモックが記録した「ウェイク処理に渡された依存」で、
      // そこから内部の Session オブジェクトを取り出して直接観察する（HTTP からは見えない内部状態のため）。
      // heldRuntimeTurns は Broker の保持行から復元された「保持中の owner」の集合。
      const resident = (
        wakeDeps.last as {
          session: {
            hooks?: unknown;
            mcp?: unknown;
            heldRuntimeTurns: Set<string>;
            managed: {
              authority: {
                extensionRecordsInDomain: (
                  domain: string,
                ) => ReadonlyArray<{ record: unknown }>;
              };
            };
          };
        }
      ).session;
      expect(resident.hooks).toBeUndefined();
      expect(resident.mcp).toBeUndefined();
      expect(resident.heldRuntimeTurns.has(durableMcpOwner)).toBe(!noHoldRow);
      const authority = resident.managed.authority;
      const recordsInDomain =
        authority.extensionRecordsInDomain.bind(authority);
      // A non-released configuration row naming that owner — the same row the
      // MCP constructor picks its owner from on the next load. The real parser
      // validates it, so a wrong shape fails here rather than passing vacuously.
      // その owner を指す、未解放の設定行 — 次の読み込みで MCP のコンストラクタが owner を選ぶのと同じ行である。
      // 本物のパーサーが検証するので、形が間違っていれば空振りで成功するのではなくここで失敗する。
      // 【補足】authority.extensionRecordsInDomain をスパイし、'mcp_configuration' ドメインの問い合わせにだけ
      // この偽の行を返す（他のドメインは本物の実装へ委譲）。
      const configurationRecord = {
        configurationId: '11111111-1111-4111-8111-111111111111',
        runtimeSessionId: durableMcpOwner,
        serverId: 'sample',
        serverRevision: 1,
        configRevision: 1,
        catalogRevision: null,
        connectionGeneration: null,
        catalogRef: null,
        releaseState: releasedRow ? 'released' : 'active',
        run: {
          state: releasedRow ? 'cancelled' : 'admitted',
          execution: releasedRow ? 'not_started_proven' : 'intent',
          effectId: '11111111-1111-4111-8111-111111111111',
          executionCallId: null,
          dispatchId: null,
          deliveryId: null,
          delivery: null,
          definition: {
            definitionId: 'sample',
            definitionRevision: 1,
            definitionDigest: 'b'.repeat(64),
          },
          reason: null,
          runtime: null,
        },
      };
      vi.spyOn(authority, 'extensionRecordsInDomain').mockImplementation(
        (domain: string) =>
          domain === 'mcp_configuration'
            ? [{ record: configurationRecord }]
            : recordsInDomain(domain),
      );
      released.length = 0;
      const settled = terminal
        ? await headers(
            supertest(reloaded).delete(`/session/${SESSION_ID}`),
          ).set('X-Qwen-Client-Id', loaded.body.clientId as string)
        : await headers(
            supertest(reloaded).post(`/session/${SESSION_ID}/detach`),
          ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
      expect(settled.status).toBe(204);
      // A detach must leave a live owner re-acquirable; only a delete may
      // tombstone it. A row already RELEASED is one no successor recomputes,
      // so it is not exempt and the detach drains it like any other hold.
      // With no hold row the drain cannot reach it either, so a delete only
      // discharges it if the sweep enumerates the durable MCP family (R9-1).
      // detach は生きている owner を再取得可能なまま残さなければならず、墓標を残してよいのは delete だけである。
      // 既に RELEASED の行は後継が再計算しない owner なので除外対象にならず、detach でも他の保持と同様に
      // 排出（drain）される。保持行がない場合は排出処理からも辿れないので、delete がそれを片付けられるのは
      // 掃除（sweep）が永続 MCP 系を列挙する場合だけである（R9-1）。
      expect(released.includes(durableMcpOwner)).toBe(terminal || releasedRow);
    },
  );

  it.each([
    { arm: 'v2 delete', terminal: true, protocol: 2 },
    { arm: 'v2 close', terminal: false, protocol: 2 },
    { arm: 'legacy delete', terminal: true, protocol: 1 },
    { arm: 'legacy detach', terminal: false, protocol: 1 },
    {
      arm: 'legacy delete, Hooks retained',
      terminal: true,
      protocol: 1,
      retained: true,
    },
    {
      arm: 'legacy delete, orphan release refused',
      terminal: true,
      protocol: 1,
      refused: true,
    },
    {
      arm: 'legacy delete, Broker restarted',
      terminal: true,
      protocol: 1,
      reconciling: true,
    },
    {
      arm: 'v2 delete, Broker restarted',
      terminal: true,
      protocol: 2,
      reconciling: true,
    },
    {
      arm: 'legacy delete, broker delegated to MCP',
      terminal: true,
      protocol: 1,
      retained: true,
      delegated: true,
    },
    {
      arm: 'legacy delete, owner acquired but no Hook ran',
      terminal: true,
      protocol: 1,
      retained: true,
      noHookRun: true,
    },
  ])(
    'releases the orphaned config-scoped owners a hook-free apply left behind ($arm)',
    async ({
      terminal,
      protocol,
      retained = false,
      refused = false,
      reconciling = false,
      delegated = false,
      noHookRun = false,
    }) => {
      // Both v2 operations end the Session (main #16728/#16882).
      // v2 の操作（delete / close）はどちらも Session を終わらせる（main #16728/#16882）。
      const endsSession = terminal || protocol === 2;
      // R7-1, driven end to end: no session field is assigned by this test.
      // Installing hooks, firing one, then applying a revision whose bundle
      // carries no Hook catalog is enough for the real drain to nil the Hook
      // session and the real enable to skip rebuilding it. The earlier-owner
      // sweep lives on that object, so a delete used to answer 204 having
      // released nothing while the durable chain still named the owner.
      // R7-1 を端から端まで実際に動かして検証する: このテストは Session のフィールドを一切直接代入しない。
      // Hook を導入し、1 回発火させ、その後 Hook カタログを含まない revision を apply するだけで、
      // 本物の排出（drain）処理が Hook セッションを nil にし、本物の enable が再構築を省略する。
      // 「以前の owner の掃除（sweep）」はその Hook セッションオブジェクトに載っていたため、以前は
      // delete が 204 を返しながら何も解放せず、永続化された記録の連鎖はまだその owner を指していた。
      // 【補足】つまり「Hook の無い revision に切り替えた結果、revision 1 の owner が孤児（orphan）になる」状況を作り、
      // 終了時にそれが正しく解放されるかを、各ケース（it.each の arm）で確認する:
      //   - protocol 2（v2 の /lifecycle）/ 1（旧来の DELETE・detach）、terminal（終了するか）
      //   - retained: Hook カタログを残す revision にする（Hook セッションが生き残る）
      //   - refused: 1 回目の解放を Broker が 409（まだ保持中）で拒否する
      //   - reconciling: Broker 再起動後で、解放が常に 503 を返す
      //   - delegated: Hook の Broker を MCP に委譲した形
      //   - noHookRun: owner は取得したが Hook を 1 度も実行していない
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
      const runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      const acquired: string[] = [];
      const released: string[] = [];
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = runtime;
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = runtime;
          acquired.push(this.runtimeSessionId);
        },
      );
      let orphanId = '';
      let refuseOrphan = refused;
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          // A restarted Broker answers this on every attempt — the state it
          // answers from never changes, so rethrowing wedges the delete.
          // 再起動した Broker は毎回これを返す — 応答の元になる状態は決して変わらないので、
          // 例外を投げ直すと delete が行き詰まる。
          // 【補足】refuseOrphan は 1 回目だけ 409 を返し、2 回目以降は成功させるためのフラグ。
          if (reconciling && this.runtimeSessionId === orphanId)
            throw new HostedWorkspaceBrokerRejection(
              503,
              'runtime_reconciliation_required',
            );
          if (refuseOrphan && this.runtimeSessionId === orphanId) {
            refuseOrphan = false;
            throw new HostedWorkspaceBrokerRejection(
              409,
              'runtime_session_held',
            );
          }
          released.push(this.runtimeSessionId);
        },
      );
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'releaseMount',
      ).mockResolvedValue();
      const catalog: ManagedHookCatalog = {
        ...hookPin,
        hooks: [
          {
            hookId: 'Notification',
            eventName: HookEventName.Notification,
            sequential: false,
            async: false,
            failClosed: true,
            onceKey: null,
            config: { type: 'command' },
          },
        ],
      };
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'hookControl',
      ).mockImplementation(async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog,
          };
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            output: { hookSpecificOutput: { additionalContext: 'checked' } },
          },
        };
      });
      // 【補足】hookFree が true の間は、prepare が Hook カタログ無し（hookCatalog: null）の bundle を返す。
      // 2 回目の apply の直前に !retained を代入して、Hook を外す revision を作る。
      const runtimeStates = new Map<string, string>();
      let currentRevision = 0;
      let hookFree = false;
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'extensionControl',
      ).mockImplementation(async (operation) => {
        const common = {
          operationId: operation.operationId,
          executionMode: 'developer-process-group',
        };
        if (operation.kind === 'extension-prepare') {
          runtimeStates.set(operation.operationId, 'prepared');
          currentRevision = operation.expectedRevision + 1;
          return {
            ...common,
            state: 'prepared',
            expectedRevision: operation.expectedRevision,
            revision: currentRevision,
            packages: operation.extensions.map((pin) => ({
              pin,
              assetRoot: `extension://${pin.extensionId}/`,
              contributions: {
                skills: [],
                commands: [],
                agents: [],
                context: [],
                mcpServers: {},
                hooks: {},
                settings: [],
              },
            })),
            mcpServers: [],
            hookCatalog: hookFree ? null : hookPin,
          };
        }
        if (operation.kind === 'extension-activate')
          runtimeStates.set(operation.operationId, 'active');
        return {
          ...common,
          state: runtimeStates.get(operation.operationId),
          revision: currentRevision,
        };
      });
      const selection = (expectedRevision: number) => ({
        operationId: randomUUID(),
        actorKey: 'a'.repeat(64),
        expectedRevision,
        extensions: [
          {
            extensionId: 'sample',
            packageRevision: 1,
            packageDigest: 'b'.repeat(64),
          },
        ],
      });
      const sessionKey = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      };
      const ownerFor = (revision: number) =>
        hostedConfigScopedOwnerId(sessionKey, revision);
      orphanId = ownerFor(1);
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-shell/1',
          publicChildAgentsVersion: 1,
          initialSelection: selection(0),
          sessionId: SESSION_ID,
          sessionScope: 'thread',
        })
        .expect(200);
      const authorize = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', created.body.clientId);
      // R8-1: `configure()` acquires the owner before any Hook fires, so an
      // owner with no Hook run has no `hook_execution` record for
      // `releaseEarlierOwners` to enumerate.
      // R8-1: `configure()` は Hook が発火する前に owner を取得するので、Hook を 1 度も実行していない
      // owner には、`releaseEarlierOwners` が列挙できる `hook_execution` 記録が存在しない。
      if (!noHookRun)
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
        )
          .send({
            operationId: randomUUID(),
            event: 'Notification',
            input: { message: 'ready', notification_type: 'test' },
          })
          .expect(200);
      const residentOf = () =>
        (
          wakeDeps.last as {
            session: {
              hooks?: unknown;
              mcp?: unknown;
              extensions?: { configRevisions: readonly number[] };
              toolProfile?: string;
              shell?: {
                monitorLoops?: Map<
                  string,
                  {
                    prepareLifecycle: () => void;
                    stop: (settle?: string) => Promise<void>;
                  }
                >;
              };
            };
          }
        ).session;
      // Ownership control: the owner really was acquired under revision 1's
      // deterministic id, so the assertions below cannot pass vacuously.
      // 所有権の対照確認: owner は本当に revision 1 の決定的 ID で取得されている。したがって以下の
      // アサーションが空振りで成功することはない。
      expect(acquired).toContain(ownerFor(1));
      expect(residentOf().hooks).toBeDefined();
      hookFree = !retained;
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/extensions/management`),
      )
        .send(selection(1))
        .expect(202);
      // The shape is produced by the apply itself, not by this test.
      // この状態はテストが作ったものではなく、apply 自身が作り出したものである。
      // 【補足】configRevisions が [1, 2] = revision 1 と 2 の両方の記録が残っている（1 の owner が孤児候補）。
      expect(residentOf().hooks === undefined).toBe(!retained);
      expect(residentOf().mcp).toBeUndefined();
      expect(residentOf().extensions?.configRevisions).toEqual([1, 2]);
      if (delegated) {
        // R9-2: build MCP on the Hooks broker and delegate, exactly as the
        // apply path does. `ownsBroker` now gates BOTH Hooks sweeps off, so
        // only the orphan sweep can still reach revision 1's owner.
        // R9-2: apply 経路と同じように、Hook の Broker の上に MCP を構築して委譲する。今や `ownsBroker` が
        // Hook 側の 2 つの掃除をどちらも止めるので、revision 1 の owner に届くのは孤児の掃除だけになる。
        const hooks = residentOf().hooks as HostedHookSession;
        residentOf().mcp = {
          broker: hooks.broker,
          recoveryBlocked: false,
          hasPendingOperations: () => false,
          close: async () => {},
          closeResources: async () => {},
          reconcileEffects: async () => {},
        };
        hooks.delegateBrokerToMcp();
        // The legacy close refuses an MCP-carrying Shell resident outright,
        // so this arm runs the profile the legacy close admits MCP on.
        // 旧来の close は MCP を持つ Shell の Session をそのまま拒否するので、このケースは旧来の close が
        // MCP を受け入れるプロファイルで実行する。
        residentOf().toolProfile = 'hosted-workspace-mcp/1';
      }
      // 【補足】偽の監視ループ（monitorLoops）を 1 つ仕込み、Session 終了時に stop がどの理由
      // （'stop_requested' か 'runtime_lost'）で呼ばれるかを観察する。
      // 下の settled は protocol 2 なら /lifecycle の settle_resources、1 なら DELETE か detach を送る。
      const stop = vi.fn(async () => {});
      const loopHost = residentOf();
      loopHost.shell ??= {};
      loopHost.shell.monitorLoops = new Map([
        ['watch', { prepareLifecycle: () => {}, stop }],
      ]);
      released.length = 0;
      const settled =
        protocol === 2
          ? await authorize(
              supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
            ).send({
              protocolVersion: 2,
              phase: 'settle_resources',
              kind: terminal ? 'delete' : 'close',
              toolProfile: 'hosted-workspace-shell/1',
              sessionKey,
              authority: {
                operationId: `orphan-${protocol}-${terminal ? 'delete' : 'close'}`,
                claimGeneration: 1,
              },
            })
          : terminal
            ? await authorize(
                supertest(server).delete(`/session/${SESSION_ID}`),
              )
            : await authorize(
                supertest(server).post(`/session/${SESSION_ID}/detach`),
              );
      if (refused) {
        // A refusal parks the delete instead of deregistering a Session whose
        // owner still holds work: the same discipline the held-Runtime drain
        // above it follows. The retry, once the hold clears, discharges it.
        // 拒否されたら、owner がまだ仕事を保持している Session の登録を外すのではなく、delete を保留（park）する:
        // その上にある「保持中のランタイムの排出」と同じ規律である。保持が解けた後の再試行で片付けられる。
        expect(settled.status).not.toBe(204);
        expect(released.includes(ownerFor(1))).toBe(false);
        const retry = await authorize(
          supertest(server).delete(`/session/${SESSION_ID}`),
        );
        expect(retry.status).toBe(204);
        expect(released.includes(ownerFor(1))).toBe(true);
        return;
      }
      // The 503 is absorbed exactly as both held-Runtime drains absorb it,
      // so the Session still retires instead of looping on an answer that
      // cannot change (R8-1).
      // 503 は、保持中のランタイムの 2 つの排出処理が吸収するのとまったく同じように吸収されるので、
      // Session は変わりようのない応答の上でループせず、ちゃんと退役する（R8-1）。
      expect(settled.status).toBe(protocol === 2 ? 200 : 204);
      // Absorbing the 503 is only half the sibling discipline: the stop it
      // could not prove must settle runtime_lost, not stop_requested.
      // 503 の吸収は兄弟処理の規律の半分にすぎない: 停止を証明できなかったものは stop_requested ではなく
      // runtime_lost（ランタイム喪失）として決着させなければならない。
      if (endsSession && !refused)
        expect(stop).toHaveBeenCalledWith(
          reconciling ? 'runtime_lost' : 'stop_requested',
        );
      if (reconciling) return;
      // A delete discharges the owner nobody else can reach; a detach must
      // leave it re-acquirable, or the next load's acquire is refused (R13-1).
      // Exactly once: with a live Hooks session its own close already swept
      // the superseded owner, and sweeping again here would rethrow the hold
      // fence that close absorbs into a retry (N4).
      // A broker-owning Hooks session sweeps the earlier owner itself AND the
      // orphan sweep no longer short-circuits (R8-1), so that shape releases it
      // twice; the redundant call is absorbed. Every other shape has exactly
      // one releaser.
      // delete は誰も届かなくなった owner を片付ける。detach はそれを再取得可能なまま残さなければならず、
      // さもないと次の読み込みでの acquire が拒否される（R13-1）。
      // 解放はちょうど 1 回: 生きた Hook セッションがあれば、その close が既に置き換え済みの owner を掃除しており、
      // ここでもう一度掃除すると、close が再試行として吸収する保持のフェンスを再び投げてしまう（N4）。
      // Broker を所有する Hook セッションは以前の owner を自分で掃除し、さらに孤児の掃除も途中で打ち切らなく
      // なった（R8-1）ので、その形では 2 回解放される。重複した呼び出しは吸収される。それ以外の形では
      // 解放者はちょうど 1 つである。
      // 【補足】期待回数のまとめ: Session を終わらせない（v1 detach）→ 0 回、
      // retained かつ委譲なし・Hook 実行あり → 2 回、それ以外 → 1 回。
      expect(released.filter((id) => id === ownerFor(1))).toHaveLength(
        endsSession ? (retained && !delegated && !noHookRun ? 2 : 1) : 0,
      );
    },
  );

  it.each(
    [
      { arm: 'v2 close', terminal: false, protocol: 2 },
      { arm: 'v2 delete', terminal: true, protocol: 2 },
      { arm: 'legacy detach', terminal: false, protocol: 1 },
      { arm: 'legacy delete', terminal: true, protocol: 1 },
    ].flatMap((route) =>
      (
        [
          'held turn',
          'mcp',
          'lease',
          'ordinary lease',
          'durable only',
          'durable lease',
        ] as const
      ).map((carrier) => ({
        ...route,
        carrier,
        arm: `${route.arm}, owner carried by ${carrier}`,
      })),
    ),
  )(
    'stops only what it may stop with a restored config-scoped owner ($arm)',
    async ({ terminal, protocol, carrier }) => {
      // Under main's lifecycle model (#16728/#16882) BOTH v2 operations end
      // the Session, so a v2 close discharges the owner exactly like a delete.
      // Only the v1 detach is a non-terminal exit a reload can follow.
      // main のライフサイクルモデル（#16728/#16882）では v2 の操作はどちらも Session を終わらせるので、
      // v2 の close も delete とまったく同じように owner を片付ける。再読み込みが後に続きうる
      // 非終端の終了は v1 の detach だけである。
      // 【補足】このテストは 4 種の終了経路 × 6 種の「owner がどこから復元されたか（carrier）」の組み合わせ
      // （flatMap で 24 ケースを生成）で、止めてよいもの・残すべきものの区別を検証する:
      //   - 'held turn': Hook セッションが owner の Broker を持ち、保持行（hold row）にも owner が載っている
      //   - 'mcp': Hook ではなく MCP セッションが owner の Broker を持つ
      //   - 'durable only': 生きたオブジェクトは無く、永続化された config_install の記録だけが owner を示す
      //   - 'lease': 回復ロード時に引き継いだリース（runtimeLeaseHeld）が owner を指す（保持行には無い）
      //   - 'durable lease': 'durable only' と 'lease' の組み合わせ
      //   - 'ordinary lease': owner ではない通常の ID のリース（必ず返却されるべきもの）
      const endsSession = terminal || protocol === 2;
      // R28-1 on a Session that really owns the id: the owner is derived from
      // (sessionKey, configRevision) by an active extension bundle, not typed
      // as a literal. Three ids ride the restore — the owner, an ordinary turn,
      // and a client-chosen id that merely shares the owner's prefix. Only the
      // first is exempt, and only on a non-terminal close (R1-2).
      // 本当にその ID を所有する Session での R28-1: owner は、有効な拡張 bundle によって
      // (sessionKey, configRevision) から導出されるもので、リテラルとして書き込んだものではない。
      // 復元時には 3 つの ID が乗ってくる — owner、通常の Turn、そして owner の接頭辞をたまたま共有するだけの
      // クライアントが選んだ ID。除外対象は最初の 1 つだけで、しかも非終端の close のときだけである（R1-2）。
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
      const releasedOwners = new Set<string>();
      const runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = runtime;
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = runtime;
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          releasedOwners.add(this.runtimeSessionId);
        },
      );
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'releaseMount',
      ).mockResolvedValue();
      const catalog: ManagedHookCatalog = {
        ...hookPin,
        hooks: [
          {
            hookId: 'Notification',
            eventName: HookEventName.Notification,
            sequential: false,
            async: false,
            failClosed: true,
            onceKey: null,
            config: { type: 'command' },
          },
        ],
      };
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'hookControl',
      ).mockImplementation(async (operation) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog,
          };
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            output: { hookSpecificOutput: { additionalContext: 'checked' } },
          },
        };
      });
      const runtimeStates = new Map<string, string>();
      let currentRevision = 0;
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'extensionControl',
      ).mockImplementation(async (operation) => {
        const common = {
          operationId: operation.operationId,
          executionMode: 'developer-process-group',
        };
        if (operation.kind === 'extension-prepare') {
          runtimeStates.set(operation.operationId, 'prepared');
          currentRevision = operation.expectedRevision + 1;
          return {
            ...common,
            state: 'prepared',
            expectedRevision: operation.expectedRevision,
            revision: currentRevision,
            packages: operation.extensions.map((pin) => ({
              pin,
              assetRoot: `extension://${pin.extensionId}/`,
              contributions: {
                skills: [],
                commands: [],
                agents: [],
                context: [],
                mcpServers: {},
                hooks: {},
                settings: [],
              },
            })),
            mcpServers: [],
            hookCatalog: hookPin,
          };
        }
        if (operation.kind === 'extension-activate')
          runtimeStates.set(operation.operationId, 'active');
        return {
          ...common,
          state: runtimeStates.get(operation.operationId),
          revision: currentRevision,
        };
      });
      const sessionKey = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      };
      const owner = hostedConfigScopedOwnerId(sessionKey, 1);
      const ordinary = 'turn-ordinary';
      // A channel inputId is only length-bounded, so a caller can choose this.
      // It is not an owner and its Runtime is still owed a drain.
      // チャネルの inputId は長さしか制限されていないので、呼び出し側がこの値を選ぶことができる。
      // これは owner ではなく、そのランタイムはまだ排出（drain）されるべきものである。
      // 【補足】接頭辞 'extensions-components-' だけで owner と判定すると、この偽物まで誤って保護してしまう。
      const lookalike = `extensions-components-${'f'.repeat(64)}`;
      expect(lookalike).not.toBe(owner);
      // A wake turn's mapped id: not reload-stable, and not in the hold rows,
      // so only the lease handback can release it.
      // ウェイク Turn に割り当てられた ID: 再読み込みをまたいで安定ではなく、保持行にも無いので、
      // それを解放できるのはリースの返却だけである。
      const ordinaryLease = `wake-${'d'.repeat(64)}`;
      const definition = {
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        publicChildAgentsVersion: 1,
        initialSelection: {
          operationId: randomUUID(),
          actorKey: 'a'.repeat(64),
          expectedRevision: 0,
          extensions: [
            {
              extensionId: 'sample',
              packageRevision: 1,
              packageDigest: 'b'.repeat(64),
            },
          ],
        },
      };
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
        .expect(200);
      const clientId = created.body.clientId as string;
      await headers(
        supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          operationId: randomUUID(),
          event: 'Notification',
          input: { message: 'ready', notification_type: 'test' },
        })
        .expect(200);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
      releasedOwners.clear();
      // The lease arms keep the owner out of the hold rows: there the only
      // thing that could release it is the lease handback (R3-1).
      // リース系のケースでは owner を保持行に含めない: そこで owner を解放しうるのはリースの返却だけである（R3-1）。
      const leaseCarried =
        carrier === 'lease' ||
        carrier === 'ordinary lease' ||
        carrier === 'durable lease';
      const activeHolds = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'activeHoldRuntimeSessionIds')
        .mockResolvedValue(
          leaseCarried ? [ordinary, lookalike] : [owner, ordinary, lookalike],
        );
      // A bare load carries no lifecycle authority, so the restore runs and
      // seeds the hold rows; the same Session can then settle under either
      // protocol (R28-1).
      // 素の load はライフサイクル権限を持たないので、復元処理が走って保持行を取り込む。その後、
      // 同じ Session をどちらのプロトコルでも決着させられる（R28-1）。
      const reloaded = await app(true);
      const loaded = await headers(
        supertest(reloaded).post(`/session/${SESSION_ID}/load`),
      ).send(definition);
      expect(loaded.status).toBe(200);
      expect(activeHolds).toHaveBeenCalled();
      const resident = (
        wakeDeps.last as {
          session: {
            heldRuntimeTurns: Set<string>;
            extensions?: { configRevisions: readonly number[] };
            hooks?: HostedHookSession;
            mcp?: {
              broker: { runtimeSessionId: string };
              recoveryBlocked: boolean;
              hasPendingOperations: () => boolean;
              close: (options: { terminal: boolean }) => Promise<void>;
              closeResources: (options: { terminal: boolean }) => Promise<void>;
              reconcileEffects: () => Promise<void>;
            };
            runtimeLeaseHeld?: { promptId: string; runtimeSessionId: string };
            toolProfile?: string;
            shell?: {
              monitorLoops?: Map<
                string,
                {
                  prepareLifecycle: () => void;
                  stop: (settle?: string) => Promise<void>;
                }
              >;
            };
          };
        }
      ).session;
      // Ownership control: without a real owner the exemption has nothing to
      // match, and every assertion below would pass for the wrong reason.
      // 所有権の対照確認: 本物の owner が無ければ除外判定は一致する相手を持たず、以下のアサーションは
      // すべて間違った理由で成功してしまう。
      // 【補足】以下の if/else で carrier ごとに内部 Session オブジェクトを書き換え、owner の「持ち方」を作り分ける。
      expect(resident.hooks?.broker.runtimeSessionId).toBe(owner);
      expect(resident.heldRuntimeTurns.has(owner)).toBe(!leaseCarried);
      if (carrier === 'mcp') {
        // Hooks no longer names the owner, so a drain reduced to
        // `reloadStableOwnerIds({ hooks })` loses the exemption here (R3-4).
        // Hook はもう owner を指していないので、`reloadStableOwnerIds({ hooks })` だけに縮めた排出処理は
        // ここで除外を失ってしまう（R3-4）。
        resident.hooks = undefined;
        resident.mcp = {
          broker: { runtimeSessionId: owner },
          recoveryBlocked: false,
          hasPendingOperations: () => false,
          close: async () => {},
          closeResources: async () => {},
          reconcileEffects: async () => {},
        };
        // The legacy close refuses an MCP-carrying Shell resident outright
        // (hosted_lifecycle_required), so the legacy arms run the shape whose
        // legacy close admits MCP. The v2 arms stay on the Shell profile,
        // the only one this contract admits to lifecycle v2.
        // 旧来の close は MCP を持つ Shell の Session をそのまま拒否する（hosted_lifecycle_required）ので、
        // 旧来プロトコルのケースは旧来の close が MCP を受け入れる形で実行する。v2 のケースは Shell
        // プロファイルのままにする。この契約でライフサイクル v2 を受け入れるのはそれだけだからである。
        if (protocol !== 2) resident.toolProfile = 'hosted-workspace-mcp/1';
      } else if (carrier === 'lease') {
        // A recovery load adopts the unsettled Turn's Runtime under the
        // owner id; the close hands that lease back (R3-1).
        // 回復ロードは未決着の Turn のランタイムを owner ID のもとで引き継ぎ、close がそのリースを返却する（R3-1）。
        resident.runtimeLeaseHeld = {
          promptId: ordinary,
          runtimeSessionId: owner,
        };
      } else if (carrier === 'durable only' || carrier === 'durable lease') {
        // The blocked-resident shape R5-1 describes: the passive load set
        // `blocked` and built neither live object, yet the durable
        // config_install chain still names revision 1. Only that chain can
        // supply the exemption here.
        // R5-1 が述べるブロック中の Session の形: 受動的なロードが `blocked` を立て、生きたオブジェクトは
        // どちらも作らなかったが、永続化された config_install の連鎖はまだ revision 1 を指している。
        // ここで除外の根拠を与えられるのはその連鎖だけである。
        resident.hooks = undefined;
        resident.mcp = undefined;
        expect(resident.extensions?.configRevisions).toContain(1);
        if (carrier === 'durable lease') {
          // R6-1: the same object-less resident, with the owner arriving on
          // the recovery lease instead of the hold rows. The carriers above
          // are mutually exclusive, so none of them reached this combination
          // — and it is the one where the deferral's premise fails: there is
          // no `hooks.close` to be the owner's terminal releaser, so a delete
          // that also declines the handback releases it nowhere.
          // R6-1: 同じくオブジェクトを持たない Session で、owner が保持行ではなく回復リースに乗って届く場合。
          // 上の各 carrier は互いに排他的なので、どれもこの組み合わせには到達しなかった — そしてこれこそ
          // 「解放を先送りする」前提が崩れるケースである: owner を終端解放する `hooks.close` が存在しないので、
          // リースの返却まで断る delete はどこでもそれを解放しないことになる。
          resident.runtimeLeaseHeld = {
            promptId: ordinary,
            runtimeSessionId: owner,
          };
        }
      } else if (carrier === 'ordinary lease') {
        // The other direction of the same decision: a lease that is NOT a
        // reload-stable owner must still be handed back, or the Workspace
        // stays pinned. Without this arm "always defer" survives (M06).
        // 同じ判断の逆方向: 再読み込みで安定な owner ではないリースは必ず返却しなければならず、さもないと
        // ワークスペースが固定されたままになる。このケースが無いと「常に先送りする」実装が生き残ってしまう（M06）。
        resident.runtimeLeaseHeld = {
          promptId: ordinary,
          runtimeSessionId: ordinaryLease,
        };
      }
      // 【補足】偽の監視ループの stop 理由を観察し、stderr への警告出力（解放を先送りした旨のログ）を
      // スパイで捕まえて内容を検証する（mockImplementation で実際の出力は抑止）。
      const stop = vi.fn(async () => {});
      resident.shell ??= {};
      resident.shell.monitorLoops = new Map([
        ['watch', { prepareLifecycle: () => {}, stop }],
      ]);
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const response =
        protocol === 2
          ? await headers(
              supertest(reloaded).post(`/session/${SESSION_ID}/lifecycle`),
            )
              .set('X-Qwen-Client-Id', loaded.body.clientId as string)
              .send({
                protocolVersion: 2,
                phase: 'settle_resources',
                kind: terminal ? 'delete' : 'close',
                toolProfile: 'hosted-workspace-shell/1',
                sessionKey,
                authority: {
                  operationId: `settle-${protocol}-${terminal ? 'delete' : 'close'}`,
                  claimGeneration: 1,
                },
              })
          : terminal
            ? await headers(
                supertest(reloaded).delete(`/session/${SESSION_ID}`),
              ).set('X-Qwen-Client-Id', loaded.body.clientId as string)
            : await headers(
                supertest(reloaded).post(`/session/${SESSION_ID}/detach`),
              ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
      expect(response.status).toBe(protocol === 2 ? 200 : 204);
      // The ordinary turn and the lookalike always drain: they prove the loop
      // ran, and the lookalike pins that the exemption is not the prefix.
      // 通常の Turn と偽物（lookalike）は常に排出される: 前者は排出ループが走ったことを証明し、後者は
      // 除外の判定が接頭辞によるものではないことを固定する。
      // 【補足】hostedRuntimeSessionId() は Turn の ID から Broker 上のランタイムセッション ID への変換。
      expect(releasedOwners.has(hostedRuntimeSessionId(ordinary))).toBe(true);
      expect(releasedOwners.has(lookalike)).toBe(true);
      expect(releasedOwners.has(owner)).toBe(endsSession);
      // Skipping is not discharging: the obligation stays owed. What finally
      // releases the owner is a terminal close on a successor resident after
      // a reload — this resident cannot offer one, because the v2 close pins
      // lifecycleKind and every later kind conflicts (R2-6/R3-5).
      // 飛ばすことは片付けることではない: 義務は残ったままである。最終的に owner を解放するのは、
      // 再読み込み後の後継 Session での終端 close である — この Session はそれを提供できない。v2 の close は
      // lifecycleKind を固定し、以後の種類はすべて競合するからである（R2-6/R3-5）。
      expect(resident.heldRuntimeTurns.has(owner)).toBe(
        leaseCarried ? false : !endsSession,
      );
      if (carrier === 'ordinary lease') {
        // M06: the deferral must not swallow an ordinary recovered lease.
        // M06: 先送りの処理が、回復された通常のリースまで飲み込んではならない。
        expect(releasedOwners.has(ordinaryLease)).toBe(true);
        expect(resident.runtimeLeaseHeld).toBeUndefined();
      }
      // Both drains word their deferral identically, and only a carrier that
      // put the owner in the hold rows reaches one. Asserting both directions
      // pins the line the lease assertion below cannot see: a delete releases
      // the owner instead of announcing a park it never made (M12).
      // 2 つの排出処理は先送りを同じ文言でログに出し、そこに到達するのは owner を保持行に入れた carrier だけである。
      // 両方向をアサートすることで、下のリースのアサーションでは見えない線を固定する: delete は、実際には
      // していない保留を告知するのではなく、owner を解放する（M12）。
      expect(
        stderr.mock.calls.some(([line]) =>
          String(line).includes(
            `detach keeps reload-stable owner ${owner} running: release deferred`,
          ),
        ),
      ).toBe(protocol !== 2 && !terminal && !leaseCarried);
      if (carrier === 'lease' || carrier === 'durable lease') {
        // R4-1: the lease path names the id it left running, like the drains
        // — but only when it really left it running. A terminal route releases
        // the owner (through its own close when one exists, through this
        // handback when none does), so the owed line there would report a leak
        // that does not exist (R4-1 follow-up, R6-1).
        // R4-1: リース経路も排出処理と同様に、動かしたままにした ID をログに出す — ただし本当に動かしたまま
        // にしたときだけ。終端の経路は owner を解放する（自前の close があればそれで、無ければこの返却で）ので、
        // そこで「残っている」旨のログを出すと、存在しないリークを報告することになる（R4-1 の追補、R6-1）。
        expect(
          stderr.mock.calls.some(([line]) =>
            String(line).includes(
              `keeps reload-stable owner ${owner} running: release deferred`,
            ),
          ),
        ).toBe(protocol !== 2 && !terminal);
      }
      // The settle argument is reached on every arm, so a wrong one fails
      // rather than passing silently. A skipped owner proved no stop (R1-1);
      // an ordinary lease that was really handed back did prove one, so that
      // carrier settles stop_requested even on a detach. The stderr spy is
      // restored by this describe's afterEach, which also runs on a throw.
      // stop の決着理由はすべてのケースで到達するので、間違った値なら黙って成功せずに失敗する。
      // 飛ばした owner は停止を証明していない（R1-1）。本当に返却された通常のリースは停止を証明したので、
      // その carrier は detach でも stop_requested で決着する。stderr のスパイはこの describe の
      // afterEach（vi.restoreAllMocks）で元に戻り、例外時にも実行される。
      expect(stop).toHaveBeenCalledWith(
        endsSession || carrier === 'ordinary lease'
          ? 'stop_requested'
          : 'runtime_lost',
      );
    },
  );

  // 【補足】reloadStableOwnerIds()（hosted-harness-session.ts から export）の単体テスト。
  // 「再読み込み後も同じ ID が再計算される owner（= detach 時に解放してはいけないもの）」の集合を返す関数で、
  // ケースごとに hooks / mcp の Broker が持つ ID と永続記録上の ID（durableIds）を与え、
  // 対象 ID が除外対象（exempt）に含まれるかを確かめる。
  // 規則のまとめ: 'extensions-components-…'（設定スコープ）と 'mcp-…'（永続 MCP）の ID は除外対象、
  // 'hooks-activation-…' のようなロードごとの ID は対象外。Broker を共有しているかどうかは結果に影響しない。
  it.each([
    {
      shape: 'Hooks alone holding the config-scoped owner',
      shared: false,
      hooksId: `extensions-components-${'a'.repeat(64)}`,
      mcpId: undefined,
      exempt: true,
    },
    {
      shape: 'Hooks alone holding a per-load activation owner',
      shared: false,
      hooksId: 'hooks-activation-1',
      mcpId: undefined,
      exempt: false,
    },
    {
      shape: 'MCP alone holding a durable mcp-<digest> owner',
      shared: false,
      hooksId: undefined,
      mcpId: 'mcp-abc123',
      exempt: true,
    },
    {
      shape: 'MCP alone holding the config-scoped owner',
      shared: false,
      hooksId: undefined,
      mcpId: `extensions-components-${'b'.repeat(64)}`,
      exempt: true,
    },
    {
      shape: 'a broker shared with Hooks carrying a per-load activation owner',
      shared: true,
      hooksId: 'hooks-activation-1',
      mcpId: 'hooks-activation-1',
      exempt: false,
    },
    {
      shape: 'a broker shared with Hooks carrying the config-scoped owner',
      shared: true,
      hooksId: `extensions-components-${'c'.repeat(64)}`,
      mcpId: `extensions-components-${'c'.repeat(64)}`,
      exempt: true,
    },
    {
      shape: 'a broker shared with Hooks carrying a durable mcp-<digest> owner',
      shared: true,
      hooksId: 'mcp-def456',
      mcpId: 'mcp-def456',
      exempt: true,
    },
    {
      shape: 'MCP alone holding a per-load activation owner',
      shared: false,
      hooksId: undefined,
      mcpId: 'hooks-activation-1',
      exempt: false,
    },
    {
      // The blocked-resident shape: bootstrap never completed, so neither
      // live object exists, yet the durable chain still names the revision
      // whose owner the restore seeded (R5-1).
      // ブロック中の Session の形: 起動処理（bootstrap）が完了しなかったので生きたオブジェクトはどちらも
      // 存在しないが、永続化された連鎖は、復元処理が取り込んだ owner の revision をまだ指している（R5-1）。
      shape: 'no live broker, but the durable chain names the owner',
      shared: false,
      hooksId: undefined,
      mcpId: undefined,
      durableIds: [`extensions-components-${'d'.repeat(64)}`],
      exempt: true,
    },
    {
      // The R1-2 constraint on the same arm: an empty durable chain must not
      // exempt a client-chosen id that merely shares the prefix.
      // 同じケースに対する R1-2 の制約: 永続化された連鎖が空なら、接頭辞をたまたま共有するだけの
      // クライアントが選んだ ID を除外してはならない。
      shape: 'no live broker and an empty durable chain',
      shared: false,
      hooksId: undefined,
      mcpId: undefined,
      durableIds: [],
      probeId: `extensions-components-${'f'.repeat(64)}`,
      exempt: false,
    },
  ])('exempts only reload-stable owners: $shape', (c) => {
    // The route fixtures cannot drive every owner shape — a Session carrying
    // MCP on a workspace profile must settle through v2 and does not release
    // its writer for a reload — so the decision itself is pinned here. The
    // shared-broker rows pin that sharing is irrelevant: the load hands MCP's
    // broker to Hooks, so deciding by object identity exempted the durable
    // id when MCP owned the broker and tombstoned the very same id when
    // Hooks merely shared it (R14-1/R2-5/R2-7).
    // ルート経由のフィクスチャではすべての owner の形を作れない — ワークスペースプロファイルで MCP を持つ
    // Session は v2 で決着しなければならず、再読み込みのために書き込み権（writer）を手放さない — ので、
    // 判定そのものをここで固定する。Broker 共有のケースは「共有かどうかは無関係」であることを固定する:
    // 読み込み時に MCP の Broker が Hook に渡されるため、オブジェクトの同一性で判定すると、MCP が Broker を
    // 所有するときは永続 ID を除外し、Hook が共有しているだけのときはまさに同じ ID に墓標を残していた
    // （R14-1/R2-5/R2-7）。
    // 【補足】shared=true のときは mcpBroker に hooksBroker と同一オブジェクトを使って共有を再現する。
    const hooksBroker = c.hooksId ? { runtimeSessionId: c.hooksId } : undefined;
    const mcpBroker = c.mcpId
      ? c.shared
        ? hooksBroker
        : { runtimeSessionId: c.mcpId }
      : undefined;
    const owners = reloadStableOwnerIds({
      hooks: hooksBroker ? { broker: hooksBroker } : undefined,
      mcp: mcpBroker ? { broker: mcpBroker } : undefined,
      configScopedOwnerIds: c.durableIds,
    });
    const id = c.probeId ?? c.mcpId ?? c.hooksId ?? c.durableIds?.[0];
    expect(owners.has(id!)).toBe(c.exempt);
    expect(owners.size).toBe(c.exempt ? 1 : 0);
  });

  // 【補足】拡張機能が無効なハーネスでは tool_stage ドメイン（拡張のコマンドステップ実行記録）を扱えない。
  // 手順:
  //   1. openManagedSession でジャーナルを直接開き、tool_stage の記録（admitted 状態の shell 実行意図）を書き込む
  //   2. close した後、通常のハーネスで同じ Session を load する
  //   3. 未対応ドメインを黙って受け入れず、409（reason: restore_verification_failed）で拒否することを確認
  // 黙って受け入れると、実行途中だったコマンドの回復責任が誰にも果たされなくなるため【推測】。
  it('refuses the tool_stage recovery domain when extensions are disabled', async () => {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const journalStore = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: state.root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore,
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const inputRef = await resources.publish(
      'managed-extension-command-input',
      Buffer.from(JSON.stringify({ command: 'printf x', timeout: 120000 })),
    );
    const toolStageId = `command-step-${'a'.repeat(64)}`;
    await managed.authority.commitExtensionRecord(
      {
        operation: 'commandStep.stage',
        commandId: randomUUID(),
        sessionKey: key,
        contentDigest: 'f'.repeat(64),
      },
      {
        domain: 'tool_stage',
        record: {
          kind: 'tool_stage',
          toolStageId,
          stepIndex: 0,
          toolName: 'shell',
          expansionId: `expansion-${'b'.repeat(32)}`,
          inputRef,
          permissionRef: null,
          resultRef: null,
          run: {
            state: 'admitted',
            reason: null,
            definition: {
              definitionId: 'shell',
              definitionRevision: 1,
              definitionDigest: 'c'.repeat(64),
            },
            executionCallId: toolStageId,
            effectId: null,
            dispatchId: null,
            deliveryId: null,
            execution: 'intent',
            runtime: null,
            delivery: null,
          },
        },
      },
      { class: 'trusted_entry' },
    );
    await managed.close();

    // Without extensions the tool_stage domain is unsupported and the load
    // must refuse restore verification rather than silently admit it.
    // 拡張が無ければ tool_stage ドメインは未対応なので、load は黙って受け入れず、復元の検証を拒否しなければならない。
    const plain = await app(true);
    const refused = await headers(
      supertest(plain).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('restore_verification_failed');
    await new Promise<void>((resolve) => plain.close(() => resolve()));
  });
});
