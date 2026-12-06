/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスセッション（hosted-harness-session.ts）の「MCP 管理」系 HTTP ルートを
// 検証するテスト。対象は主に次の 3 つ。
// 1. POST /session/:id/load に mcpManagementOnly: true を付けた「MCP 管理専用アタッチ」
//    （実装: hosted-harness-session/session-open.ts。常駐セッションへ副作用なしで再接続するだけの経路）
// 2. /session/:id/mcp/management（MCP サーバーの add / disable / remove 等の構成変更コマンド。
//    実装: hosted-harness-session/configuration-routes.ts と hosted-mcp-settings.ts の HostedMcpManager）
// 3. /session/:id/mcp/operations のゲート（書き込み停止時の拒否理由）
// 共通の土台（app / mcpApp / state / store 等）は hosted-harness-session.test-helper.ts、
// Broker のモック化は hosted-harness-session-approvals.test-helper.ts の useToolApprovals() が担う。
// 【補足】MCP（Model Context Protocol）は、外部ツール・リソースを LLM エージェントに接続するための標準プロトコル。
import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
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
import { readdir } from 'node:fs/promises';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HostedMcpManager } from './hosted-mcp-settings.js';
import { oweHostedTurnCleanup } from './hosted-turn-cleanup.js';
import { ManagedSessionAppendUnsettledError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

// 【補足】describe 名は「tool approvals」だが、実際の中身は MCP 管理の検証。useToolApprovals() を
// 共通セットアップとして流用しているためこの名前になっている【推測】。
describe('Hosted Harness tool approvals', () => {
  useToolApprovals();

  // 【補足】MCP 管理専用アタッチは「既存の常駐セッションに管理目的だけで再接続する」経路なので、
  // 後始末負債（cleanup debt）の清算・モデル呼び出し・モニター起床（wake）などの副作用を一切起こしてはならない。
  // 手順:
  // 1. 通常のプロンプトを 1 ターン実行し、turn.settled がジャーナルに記録されるまで待つ。
  // 2. oweHostedTurnCleanup() で「ランタイム解放（release）がまだ済んでいない」負債を意図的に積む。
  // 3. mcpManagementOnly: true で load → 200 だが、ジャーナルの committedSequence・release・
  //    Broker への要求・モデル呼び出し・wake の kick がすべて発生しないことを確認する。
  // 4. 比較対象として mcpManagementOnly なしで load すると 409（既にアタッチ済み）になる一方、
  //    その過程で負債が清算され release が 1 回呼ばれ、ジャーナルが進むことを確認する。
  it('reattaches for MCP management without paying resident cleanup debt or waking work', async () => {
    const { server, authorize, requests } = await mcpApp();
    const prompt = [{ type: 'text', text: 'finish a turn' }];
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt,
        promptId: PROMPT_ID,
        // 【補足】payloadDigest はプロンプト本文の SHA-256。サーバー側で再送時の同一性確認（冪等性）に使う。
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      const status = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body.hasActivePrompt).toBe(false);
    });
    // 【補足】wakeDeps.last はテスト補助が捕捉した直近の常駐セッション。ReturnType<typeof f> は「関数 f の戻り値型」、
    // Awaited<...> は「Promise を剥がした型」を表す TypeScript のユーティリティ型（Java のジェネリクスより表現力が高い）。
    const resident = (
      wakeDeps.last as {
        session: { managed: Awaited<ReturnType<typeof openManagedSession>> };
      }
    ).session;
    expect(
      resident.managed.authority
        .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
        .some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === PROMPT_ID,
        ),
    ).toBe(true);
    // 【補足】後始末負債を手動で作るための Broker。runtime を設定して「取得済みランタイムがある」状態にする。
    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      resident.managed.authority.sessionHeader.sessionKey,
      hostedRuntimeSessionId(PROMPT_ID),
    );
    broker.runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    await oweHostedTurnCleanup(resident.managed, PROMPT_ID, broker);
    const sequence = resident.managed.authority.committedSequence;
    // 【補足】ここから先の副作用だけを数えるため、モデル・Broker 要求・release の記録をリセットし、
    // モニター起床スケジューラーの kick（起床処理の即時実行）もスパイで無効化して監視する。
    state.model.mockClear();
    requests.length = 0;
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockClear();
    const kick = vi
      .spyOn(HostedMonitorWakeScheduler.prototype, 'kick')
      .mockImplementation(() => {});
    const loaded = await headers(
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
        mcpManagementOnly: true,
      })
      .expect(200);
    expect(loaded.body.sessionId).toBe(SESSION_ID);
    expect(resident.managed.authority.committedSequence).toBe(sequence);
    expect(HostedWorkspaceBroker.prototype.release).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(state.model).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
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
      .expect(409);
    expect(HostedWorkspaceBroker.prototype.release).toHaveBeenCalledOnce();
    expect(resident.managed.authority.committedSequence).toBeGreaterThan(
      sequence,
    );
  });

  // 【補足】常駐セッションが無い（コールド状態の）サーバーで MCP 管理専用アタッチを要求した場合、
  // 勝手にセッションを開いたりジャーナル（state.root 以下のファイル）を作ったりせず、
  // 409 hosted_mcp_session_load_required で「先に通常の Session load をして」と返すことを確認する。
  // readdir の前後比較で、ディスク上に何も作られていないことを検証している。
  it('requires an explicit Session load before cold MCP management without opening its journal', async () => {
    const server = await app(true);
    const before = await readdir(state.root, { recursive: true });
    const load = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        mcpManagementOnly: true,
      })
      .expect(409);
    expect(load.body.code).toBe('hosted_mcp_session_load_required');
    expect(await readdir(state.root, { recursive: true })).toEqual(before);
    expect(state.model).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストを複数の入力で回す Vitest の機能（JUnit の @ParameterizedTest に相当）。
  // 常駐セッションの定義とずれた MCP 管理アタッチ（テナント・ワークスペース・ストア URL・MCP サーバーの
  // リビジョン・ツールプロファイルのいずれかが異なる）は、すべて 409 で拒否されることを確認する。
  // 別テナントのセッションへ管理目的で入り込むのを防ぐ、権限境界のテスト。
  it.each([
    { managedSessionStore: { ...store(), tenantId: 'foreign' } },
    { managedSessionStore: { ...store(), workspaceId: 'foreign' } },
    { managedSessionStore: { ...store(), baseUrl: 'https://foreign.test' } },
    {
      mcpServers: [
        {
          serverId: 'demo',
          serverRevision: 2,
          definitionDigest: 'a'.repeat(64),
        },
      ],
    },
    { toolProfile: 'hosted-workspace-shell/1' },
  ])('rejects a mismatched MCP management attachment %j', async (drift) => {
    const { server } = await mcpApp();
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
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
        mcpManagementOnly: true,
        // 【補足】スプレッド構文 ...drift で、ケースごとの差分フィールドだけを上書きする。
        ...drift,
      })
      .expect(409);
    expect(HostedWorkspaceBroker.prototype.release).not.toHaveBeenCalled();
    expect(state.model).not.toHaveBeenCalled();
  });

  // 【補足】MCP 管理専用アタッチはリカバリー（受動/能動の引き継ぎ・キャンセル引き継ぎ・停止メッセージ）を
  // 伴ってはならない。これらのフラグが同時に指定されたら矛盾した要求として 400
  // invalid_mcp_management_attachment を返し、モデルも動かさないことを確認する。
  it.each([
    'passiveManagedRuntimeRecovery',
    'driveRuntimeRecovery',
    'cancellationTakeover',
    'stopMessages',
  ])(
    'refuses recovery flag %s on an MCP management attachment',
    async (flag) => {
      const { server } = await mcpApp();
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
          mcpManagementOnly: true,
          // 【補足】[flag]: true は計算されたプロパティ名（computed property name）。変数 flag の値をキー名にする。
          [flag]: true,
        })
        .expect(400);
      expect(load.body.code).toBe('invalid_mcp_management_attachment');
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  // 【補足】/mcp/management の一連の振る舞いを確認する総合テスト。
  // 1. GET でスナップショット（revision 0、supported: true）を取得。
  // 2. operationId 付きの disable コマンドを POST → 202、revision 1、サーバー状態が disabled、操作は settled。
  // 3. 同じコマンドを再送（replay）→ 冪等に 202 / revision 1 が返る（二重適用しない）。
  // 4. 同じ operationId で中身（action）だけ変えると 409 hosted_mcp_configuration_conflict。
  // 5. 新しい operationId でも expectedRevision が古ければ 409（楽観的排他制御: optimistic concurrency）。
  // 6. operations/:operationId で操作状態を照会できる。
  // 7. 別クライアント ID（X-Qwen-Client-Id）からは 404 で存在自体を隠す。
  it('manages Session MCP over its live owner with command identity and revision checks', async () => {
    const pin = {
      serverId: 'demo',
      serverRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    // 【補足】Broker が返す MCP サーバー定義をモック化し、pin（ID・リビジョン・定義 digest）と一致させる。
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'mcpDefinitions',
    ).mockResolvedValue([{ ...pin, transport: 'stdio' }]);
    const { server, authorize } = await mcpApp();
    const route = `/session/${SESSION_ID}/mcp/management`;
    const snapshot = await authorize(supertest(server).get(route));
    expect(snapshot.status).toBe(200);
    expect(snapshot.body).toMatchObject({
      sessionId: SESSION_ID,
      revision: 0,
      supported: true,
    });
    const command = {
      operationId: randomUUID(),
      actorKey: 'c'.repeat(64),
      action: 'disable',
      serverId: 'demo',
      expectedRevision: 0,
    };
    const disabled = await authorize(supertest(server).post(route)).send(
      command,
    );
    expect(disabled.status).toBe(202);
    expect(disabled.body).toMatchObject({
      revision: 1,
      servers: [{ ...pin, state: 'disabled' }],
      operation: { operationId: command.operationId, state: 'settled' },
    });
    const replay = await authorize(supertest(server).post(route)).send(command);
    expect(replay.status).toBe(202);
    expect(replay.body.revision).toBe(1);
    const conflict = await authorize(supertest(server).post(route)).send({
      ...command,
      action: 'remove',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('hosted_mcp_configuration_conflict');
    const stale = await authorize(supertest(server).post(route)).send({
      ...command,
      operationId: randomUUID(),
      action: 'enable',
    });
    expect(stale.status).toBe(409);
    const status = await authorize(
      supertest(server).get(`${route}/operations/${command.operationId}`),
    );
    expect(status.status).toBe(200);
    expect(status.body.operation.state).toBe('settled');
    const foreign = await headers(supertest(server).post(route))
      .set('X-Qwen-Client-Id', 'foreign')
      .send(command);
    expect(foreign.status).toBe(404);
  });

  // 【補足】ジャーナルへの追記（append）が「成功したか失敗したか分からない」状態
  // （ManagedSessionAppendUnsettledError: コミット応答が失われた等）になった場合、
  // 確定的な競合（409）として扱ってはいけない。503 hosted_mcp_recovery_required（再試行可能）を返し、
  // 同じ operationId で再送すれば settled まで進められることを確認する。
  // 409 にしてしまうとクライアントは操作を諦め、実際には適用されていたかもしれない変更が宙に浮く。
  it('preserves an unknown MCP settings append as retryable instead of a definite conflict', async () => {
    const pin = {
      serverId: 'demo',
      serverRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'mcpDefinitions',
    ).mockResolvedValue([{ ...pin, transport: 'stdio' }]);
    // 【補足】mockRejectedValueOnce は 1 回目の呼び出しだけ reject させ、2 回目以降は本物の実装に戻す。
    vi.spyOn(HostedMcpManager.prototype, 'submit').mockRejectedValueOnce(
      new ManagedSessionAppendUnsettledError(new Error('Commit response lost')),
    );
    const { server, authorize } = await mcpApp();
    const route = `/session/${SESSION_ID}/mcp/management`;
    const command = {
      operationId: randomUUID(),
      actorKey: 'c'.repeat(64),
      action: 'disable',
      serverId: 'demo',
      expectedRevision: 0,
    };
    const unknown = await authorize(supertest(server).post(route)).send(
      command,
    );
    expect(unknown.status).toBe(503);
    expect(unknown.body.code).toBe('hosted_mcp_recovery_required');
    const retry = await authorize(supertest(server).post(route)).send(command);
    expect(retry.status).toBe(202);
    expect(retry.body.operation).toMatchObject({
      operationId: command.operationId,
      state: 'settled',
    });
  });

  // 【補足】MCP 管理コマンドの処理中（mcpDefinitions の Promise が未解決の間）は、
  // 別の管理コマンドは 409 hosted_turn_active、private な /mcp/configurations ルートも 409 で締め出されることを確認する。
  // 同じセッション構成を同時に書き換えると revision の整合が崩れるため、直列化が必要。
  it('keeps concurrent MCP management and private reconfiguration out while a command is pending', async () => {
    const pin = {
      serverId: 'second',
      serverRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    // 【補足】complete に Promise の resolve 関数を保存し、テスト側の好きなタイミングで定義取得を完了させる
    // （処理を「保留中」の状態で止めておくための定番パターン）。
    let complete:
      | ((value: Array<typeof pin & { transport: 'stdio' }>) => void)
      | undefined;
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'mcpDefinitions',
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const { server, authorize } = await mcpApp();
    const route = `/session/${SESSION_ID}/mcp/management`;
    const command = {
      operationId: randomUUID(),
      actorKey: 'c'.repeat(64),
      action: 'add',
      serverId: 'second',
      expectedRevision: 0,
      server: pin,
    };
    const pending = authorize(supertest(server).post(route))
      .send(command)
      .then((response) => response);
    await vi.waitFor(() => expect(complete).toBeDefined());
    const competing = await authorize(supertest(server).post(route)).send({
      ...command,
      operationId: randomUUID(),
    });
    expect(competing.status).toBe(409);
    expect(competing.body.code).toBe('hosted_turn_active');
    const privateRoute = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/configurations`),
    ).send({
      operationId: randomUUID(),
      expectedRevision: 1,
      server: { ...pin, serverId: 'demo' },
    });
    expect(privateRoute.status).toBe(409);
    // 【補足】complete! の ! は非 null アサーション（TypeScript に「undefined ではない」と伝える）。
    complete!([{ ...pin, transport: 'stdio' }]);
    expect((await pending).status).toBe(202);
  });

  // 【補足】ジャーナルの書き手（writer）が停止している場合、/mcp/operations のゲートは保留中の操作があることより
  // 「書き込み停止（writes_stopped）」を優先して理由に返すことを確認する。
  // クライアントはこの reason で「再試行で済むか、復旧が必要か」を判断するため、より根本的な原因を返す必要がある。
  it('names writes_stopped on the MCP operations gate when the writer is stopped', async () => {
    const { server, authorize } = await mcpApp();
    // 【補足】spyOn(..., 'writesStopped', 'get') はゲッター（getter）プロパティをスパイする書き方。
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'writesStopped',
      'get',
    ).mockReturnValue(true);
    const pending = vi
      .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
      .mockReturnValue(true);
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    ).send({
      operationId: randomUUID(),
      serverId: 'demo',
      request: { kind: 'resource_read', uri: 'memory://note' },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    // The stopped writer outranks the pending operations the gate fired on.
    // 停止した書き手は、ゲートが発火した原因である保留中の操作よりも優先される。
    expect(refused.body.reason).toBe('writes_stopped');
    pending.mockRestore();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });
});
