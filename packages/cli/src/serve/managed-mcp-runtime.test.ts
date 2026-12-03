/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-mcp-runtime.ts の ManagedMcpRuntime（Managed Runtime ワーカー内で
// MCP（Model Context Protocol）サーバーへの接続・カタログ取得・ツール呼び出しを管理するランタイム）のテスト。
// MCP サーバーは外部の偽物ではなく、下の serverCode（JSON-RPC を stdin/stdout で話す小さな Node スクリプト）を
// 実際に子プロセスとして起動して使う。環境変数や引数の内容で「応答を遅らせる」「プロセスを落とす」
// 「通知を送る」「巨大な結果を返す」などの異常系を再現できるようにしてある。
// 呼び出された JSON-RPC メソッドは環境変数 COUNTER のファイルに 1 行ずつ追記されるので、
// テストはそのファイルを読んで「何回 initialize/tools/call が呼ばれたか」を確認する。
// 主な検証観点:
// - 操作（Operation）は operationId で冪等: 同じ要求の再送は同じ結果を返し、実処理は 1 回だけ
// - セッション（Session）間の分離: 他セッションの操作・接続・保持（hold）に影響しない
// - 権限付与（grant）の検証: 期限切れ・世代違い・他操作の grant の流用を拒否する
// - 接続数・同時呼び出し数の上限、タイムアウト、キャンセル、プロトコルエラーからの回復
// - ドレイン（安全な終了）時: 新規作業は拒否しつつ、既存の結果参照や release は許す
// - 結果が不明（unknown）な呼び出しは、証拠が得られるまで保持して勝手に完了扱いにしない
// - リモート（Streamable HTTP / SSE）接続の扱いと、待機中（parked）接続の死活確認

import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { OperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { MANAGED_MCP_TOOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  ManagedMcpCatalog,
  ManagedMcpConfigure,
  ManagedMcpControl,
  ManagedMcpInvoke,
  ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  ManagedMcpRuntime,
  type ManagedMcpDefinition,
  type ManagedMcpManifest,
} from './managed-mcp-runtime.js';
import {
  ManagedToolExecutor,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';

// 【補足】テスト共通の識別子。sessionKey はホスト側（Harness）から見たセッションの鍵、
// runtimeSessionId はワーカー内で操作の所有者を表す ID（'mcp:' 接頭辞付き）。
const sessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};
const runtimeSessionId = 'mcp:session-a';
const definitionDigest = 'a'.repeat(64);
// 【補足】テスト用の MCP サーバー本体（node -e で実行するソースコード文字列）。
// String.raw はバックスラッシュをエスケープとして解釈しない生のテンプレートリテラル。
// 主な振る舞い:
// - initialize: tools/resources/prompts の機能を宣言して応答
// - tools/list: echo / delayed / drop の 3 ツールを返す。EMPTY_PAGES なら空ページと新しいカーソルを無限に返す、
//   LARGE_CATALOG なら巨大な説明を持つツールを追加、INVALIDATE_DISCOVERY なら一覧変更通知を直後に送る
// - UNSUPPORTED_LISTS なら resources/list・prompts/list に Method not found（-32601）を返す
// - tools/call の引数で異常系を指定: drop=プロセス終了、invalid=不正な形の結果、stray/strayAfter=無関係な ID への応答、
//   duplicateId=他リクエスト ID への重複応答、notify/notifyMethod=通知送信、large=61 KiB の結果、
//   releaseFile=そのファイルができるまで応答を保留。delayed ツールは 1 秒遅れて応答する
// - 通常の応答には、引数・スコープ付き秘密（MCP_SECRET）が見えるか・周囲の秘密（MCP_AMBIENT_SECRET）が
//   漏れていないか・cwd などを JSON で含め、環境変数の受け渡しを検証できるようにしている
const serverCode = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
let pages = 0;
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 if (request.method==='notifications/cancelled') appendFileSync(process.env.COUNTER, 'cancel:'+request.params.requestId+'\n');
 if (request.id === undefined) return;
 appendFileSync(process.env.COUNTER, request.method+'\n');
 if (request.method==='initialize') send(request.id,{protocolVersion:'2024-11-05',capabilities:{tools:{},resources:{},prompts:{}},serverInfo:{name:'fixture',version:'1'}});
 else if (process.env.UNSUPPORTED_LISTS && ['resources/list','prompts/list'].includes(request.method)) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32601,message:'Not supported'}})+'\n');
 else if (request.method==='tools/list') {
   if (process.env.EMPTY_PAGES) {send(request.id,{tools:[],nextCursor:String(++pages)});return;}
   send(request.id,{tools:[...['echo','delayed','drop'].map(name=>({name,inputSchema:{type:'object'}})), ...(process.env.LARGE_CATALOG?[{name:'too-large',description:'x'.repeat(20*1024),inputSchema:{type:'object'}}]:[])]});
   if (process.env.INVALIDATE_DISCOVERY) process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\n');
 }
 else if (request.method==='resources/list') send(request.id,{resources:[{uri:'data://binary',name:'binary'}]});
 else if (request.method==='prompts/list') send(request.id,{prompts:[{name:'two-messages'}]});
 else if (request.method==='resources/read') send(request.id,{contents:[{uri:'data://binary',mimeType:'application/octet-stream',blob:'AQID'}]});
 else if (request.method==='prompts/get') send(request.id,{messages:[{role:'user',content:{type:'text',text:'first'}},{role:'assistant',content:{type:'text',text:'second'}}]});
 else if (request.method==='tools/call') {
   if(request.params.name==='drop') process.exit(0);
   if(request.params.arguments.invalid) {send(request.id,{content:'invalid'});return;}
   if(request.params.arguments.stray) send(999999,{});
   if(request.params.arguments.strayAfter) setTimeout(()=>send(999999,{}),100);
   if(request.params.arguments.duplicateId) send(request.params.arguments.duplicateId,{content:[{type:'text',text:'duplicate'}]});
   if(request.params.arguments.notify) process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\n');
   if(request.params.arguments.notifyMethod) process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:request.params.arguments.notifyMethod})+'\n');
   const respond=()=>send(request.id,{content:[{type:'text',text:request.params.arguments.large?'x'.repeat(61*1024):JSON.stringify({args:request.params.arguments,hasScopedSecret:process.env.MCP_SECRET==='runtime-only-secret',ambient:process.env.MCP_AMBIENT_SECRET??null,logname:process.env.LOGNAME??null,cwd:process.cwd(),systemRoot:process.env.SYSTEMROOT??null})}]});
   if (request.params.arguments.releaseFile) {
     const timer=setInterval(()=>{if(existsSync(request.params.arguments.releaseFile)){clearInterval(timer);respond();}},10);
   } else request.params.name==='delayed'?setTimeout(respond,1000):respond();
 }
});
`;

// 【補足】各テストで使う一時ディレクトリ（セッションの作業ディレクトリ兼 COUNTER ファイル置き場）と、
// 後片付け対象のランタイム・HTTP サーバーの一覧。afterEach で全ランタイムを close（MCP 子プロセスも終了）し、
// HTTP サーバーの接続を全部切ってから閉じ、vi.stubEnv した環境変数を戻し、ディレクトリを削除する。
let directory: string;
let runtimes: ManagedMcpRuntime[];
let servers: Server[];

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'qwen-managed-mcp-'));
  runtimes = [];
  servers = [];
});

afterEach(async () => {
  await Promise.all(runtimes.map((runtime) => runtime.close()));
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

// 【補足】操作に対する権限付与（OperationGrant）を作る。ホスト側が「この操作 ID に、この範囲（フェーズ）の
// 実行を、この期限まで許可する」と発行するもの。domain は mcp_configuration（接続設定とその上のツール呼び出し）
// または mcp_operation（リソース読み取りなど個別の操作）。既定で 5 分後に期限切れ。
function grant(
  operationId: string,
  domain: OperationGrant['domain'] = 'mcp_configuration',
): OperationGrant {
  return {
    sessionKey,
    operationId,
    domain,
    operationRevision: 1,
    ownerId: 'harness-a',
    workspaceGeneration: '1',
    resourceScope: {
      recordRef: {
        resourceId: `record:${operationId}`,
        kind: `managed-${domain}`,
        schemaVersion: 1,
        byteLength: 1,
        digest: 'b'.repeat(64),
      },
      phases: ['configure', 'discover', 'invoke', 'release'],
    },
    leaseDurationMs: 300_000,
    expiresAt: Date.now() + 300_000,
  };
}

// 【補足】stdio トランスポートの MCP サーバー定義。現在の node 実行ファイルで serverCode を実行する。
// env の COUNTER はリビジョンごとに別ファイル（calls-1, calls-2...）、MCP_SECRET はこの定義にだけ渡す秘密。
function stdioDefinition(serverRevision = 1): ManagedMcpDefinition {
  return {
    tenantId: sessionKey.tenantId,
    workspaceId: sessionKey.workspaceId,
    serverId: 'fixture',
    serverRevision,
    definitionDigest,
    transport: 'stdio',
    command: process.execPath,
    args: ['--input-type=module', '-e', serverCode],
    env: {
      COUNTER: path.join(directory, `calls-${serverRevision}`),
      MCP_SECRET: 'runtime-only-secret',
    },
  };
}

// 【補足】テスト用ランタイムを作る。第 2 引数は「ランタイムセッション ID → 作業ディレクトリ」を引く関数で、
// runtimeSessionId 以外は undefined（存在しないセッション）を返す。第 3 引数はワークスペース全体の
// MCP サーバー定義（マニフェスト）。作ったランタイムは afterEach で close される。
function runtime(
  definitions: readonly ManagedMcpDefinition[] = [stdioDefinition()],
): ManagedMcpRuntime {
  const instance = new ManagedMcpRuntime(
    { ...sessionKey, workspaceGeneration: '1' },
    async (id) => (id === runtimeSessionId ? directory : undefined),
    { version: 1, servers: definitions } satisfies ManagedMcpManifest,
  );
  runtimes.push(instance);
  return instance;
}

// 【補足】mcp-configure（サーバーに接続し、ツール等のカタログを取得する）操作の要求を作る。
function configure(serverRevision = 1): ManagedMcpConfigure {
  return {
    kind: 'mcp-configure',
    operationId: `configuration-${serverRevision}`,
    sessionKey,
    serverId: 'fixture',
    serverRevision,
    configRevision: serverRevision,
    definitionDigest,
    grant: grant(`configuration-${serverRevision}`),
  };
}

// 【補足】操作を送り、状態が running でなくなる（settled / unknown 等）まで mcp-status で問い合わせ続ける。
// 操作は非同期に進むため、control() の戻り値は途中経過のことがある。vi.waitFor は中の expect が
// 通るまで繰り返し実行する（最大 15 秒）。
async function settled(
  instance: ManagedMcpRuntime,
  control: ManagedMcpControl,
): Promise<ManagedMcpOperationView> {
  let view = await instance.control(runtimeSessionId, control);
  await vi.waitFor(
    async () => {
      view = await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'lookup',
        targetOperationId: control.operationId,
      });
      expect(view.state).not.toBe('running');
    },
    { timeout: 15_000 },
  );
  return view;
}

// 【補足】取得済みカタログに対する mcp-invoke 要求を作る。カタログの各リビジョン/接続世代を添えることで、
// 古いカタログに基づく呼び出しを検出できる。ツール呼び出し（tool_call）は接続設定の grant を使い、
// それ以外（リソース読み取り・プロンプト取得）は操作ごとの grant を使う。
function invoke(
  catalog: ManagedMcpCatalog,
  operationId: string,
  request: ManagedMcpInvoke['request'],
): ManagedMcpInvoke {
  return {
    kind: 'mcp-invoke',
    sessionKey,
    operationId,
    serverId: catalog.serverId,
    serverRevision: catalog.serverRevision,
    configRevision: catalog.configRevision,
    connectionGeneration: catalog.connectionGeneration,
    catalogRevision: catalog.catalogRevision,
    grant: grant(
      request.kind === 'tool_call'
        ? `configuration-${catalog.configRevision}`
        : operationId,
      request.kind === 'tool_call' ? 'mcp_configuration' : 'mcp_operation',
    ),
    request,
  };
}

describe('Managed MCP Runtime', () => {
  // 【補足】セッション単位で追加した MCP 定義（拡張パッケージ由来）について:
  // - ワークスペース共通の公開定義（publishedDefinitions）には現れない
  // - そのセッションで configure でき、保持（hold）が生まれる
  // - 無関係なセッションのドレインでは保持は消えない
  // - 保持がある間に定義を入れ替えようとすると 'busy' で拒否、自セッションをドレインした後なら入れ替えられる
  it('installs package definitions only for the selected Session and drains that Session', async () => {
    const instance = runtime([]);
    instance.installSessionDefinitions(sessionKey.sessionId, {
      version: 1,
      servers: [stdioDefinition()],
    });
    expect(
      instance.publishedDefinitions(
        sessionKey.tenantId,
        sessionKey.workspaceId,
      ),
    ).toEqual([]);
    const configured = await settled(instance, configure());
    expect(configured.state).toBe('settled');
    expect(configured.error).toBeUndefined();
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    await instance.drainSession('unrelated-session');
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    expect(() =>
      instance.installSessionDefinitions(sessionKey.sessionId, {
        version: 1,
        servers: [],
      }),
    ).toThrow('busy');
    await instance.drainSession(runtimeSessionId);
    expect(instance.hasHolds(runtimeSessionId)).toBe(false);
    instance.installSessionDefinitions(sessionKey.sessionId, {
      version: 1,
      servers: [],
    });
  });

  // 【補足】セッション A が独立した MCP（independent）と拡張由来の MCP（one:fixture）を使い、セッション B が
  // independent だけを使う状況で、A の拡張だけを外す（drainExtensionSession → 定義の再インストール）場合に:
  // - A・B とも independent の接続と保持が残る
  // - 既存カタログでのツール呼び出しが両セッションで成功し、MCP サーバーへの initialize が増えない（再接続しない）
  // - A で discover し直しても configRevision / connectionGeneration が変わらない
  // 無関係な部品の変更で、既存の接続を作り直してしまわないことの確認。
  // finish() は tool_call なら invokeTool、それ以外は control を呼び、完了まで待つ局所ヘルパー。
  it('preserves independent MCP connection identity across another component change and leaves sibling Sessions untouched', async () => {
    const independent = stdioDefinition();
    const extension = { ...stdioDefinition(), serverId: 'one:fixture' };
    const otherKey = { ...sessionKey, sessionId: 'session-b' };
    const otherOwner = 'mcp:session-b';
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => directory,
      { version: 1, servers: [independent] },
    );
    runtimes.push(instance);
    instance.installSessionDefinitions(sessionKey.sessionId, {
      version: 1,
      servers: [independent, extension],
    });
    instance.installSessionDefinitions(otherKey.sessionId, {
      version: 1,
      servers: [independent],
    });
    const finish = async (owner: string, control: ManagedMcpControl) => {
      let value =
        control.kind === 'mcp-invoke' && control.request.kind === 'tool_call'
          ? await instance.invokeTool(owner, control)
          : await instance.control(owner, control);
      await vi.waitFor(
        async () => {
          value = await instance.control(owner, {
            kind: 'mcp-status',
            sessionKey: control.sessionKey,
            operationId: 'lookup',
            targetOperationId: control.operationId,
          });
          expect(value.state).not.toBe('running');
        },
        { timeout: 15000 },
      );
      return value;
    };
    const original = (await finish(runtimeSessionId, configure())).catalog!;
    await finish(runtimeSessionId, {
      ...configure(),
      operationId: 'extension-configuration',
      serverId: extension.serverId,
      grant: grant('extension-configuration'),
    });
    const otherControl = {
      ...configure(),
      operationId: 'configuration-2',
      configRevision: 2,
      sessionKey: otherKey,
      grant: { ...grant('configuration-2'), sessionKey: otherKey },
    };
    const sibling = (await finish(otherOwner, otherControl)).catalog!;
    const before = (
      await readFile(path.join(directory, 'calls-1'), 'utf8')
    ).split('initialize').length;
    const next = { version: 1 as const, servers: [independent] };
    await instance.drainExtensionSession(sessionKey.sessionId, next);
    instance.installSessionDefinitions(sessionKey.sessionId, next);
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    expect(instance.hasHolds(otherOwner)).toBe(true);
    const invokeA = invoke(original, 'same-a', {
      kind: 'tool_call',
      name: 'echo',
      arguments: { preserved: 'a' },
    });
    const resultA = await finish(runtimeSessionId, invokeA);
    expect(resultA.state).toBe('settled');
    expect(resultA.error).toBeUndefined();
    const invokeB = invoke(sibling, 'same-b', {
      kind: 'tool_call',
      name: 'echo',
      arguments: { preserved: 'b' },
    });
    const resultB = await finish(otherOwner, {
      ...invokeB,
      sessionKey: otherKey,
      grant: { ...invokeB.grant, sessionKey: otherKey },
    });
    expect(resultB.state).toBe('settled');
    expect(resultB.error).toBeUndefined();
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8')).split(
        'initialize',
      ).length,
    ).toBe(before);
    expect(
      (
        await finish(runtimeSessionId, {
          kind: 'mcp-discover',
          sessionKey,
          operationId: 'unchanged-discovery',
          serverId: original.serverId,
          serverRevision: original.serverRevision,
          connectionGeneration: original.connectionGeneration,
          grant: grant('configuration-1'),
        })
      ).catalog,
    ).toMatchObject({
      configRevision: original.configRevision,
      connectionGeneration: original.connectionGeneration,
    });
  });

  // 【補足】セッション B の作業ディレクトリ検索がゲート（Promise）で止まっている間について:
  // - ワークスペース全体のドレイン検査では「開始待ち（pendingStarts）」1 件として数える
  // - しかし「保留中の作業がある」と判定されるのは B だけで、A は影響を受けない
  // - そのため A のファイル履歴（file history）のスナップショットは B を待たずに成功する
  // ゲート解除後、B のセッションは存在しない（undefined）ので session_unavailable で拒否され、カウントも 0 に戻る。
  // `let entered!: () => void` の `!` は「後で必ず代入される」と TS に伝える明確な代入アサーション。
  it('isolates pending Session lookups while preserving the Workspace drain total', async () => {
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const otherRuntime = 'mcp:session-b';
    const otherKey = { ...sessionKey, sessionId: 'session-b' };
    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async (id) => {
        if (id === otherRuntime) {
          entered();
          await gate;
          return undefined;
        }
        return directory;
      },
      { version: 1, servers: [stdioDefinition()] },
    );
    runtimes.push(instance);
    const executor = new ManagedToolExecutor(
      async () => ({
        sessionId: runtimeSessionId,
        directory,
        admitsDirectory: () => true,
        tools: new Map(),
      }),
      undefined,
      instance,
    );
    await executor.controlFileHistory(sessionKey.sessionId, runtimeSessionId, {
      kind: 'raw-file-history',
      action: 'bind',
      state: null,
    });
    const input = configure();
    const pending = instance
      .control(otherRuntime, {
        ...input,
        sessionKey: otherKey,
        grant: { ...input.grant, sessionKey: otherKey },
      })
      .catch((cause: unknown) => cause);
    await waiting;
    try {
      expect(instance.getDrainInspection().pendingStarts).toBe(1);
      expect(instance.hasPendingWork(otherRuntime)).toBe(true);
      expect(instance.hasPendingWork(runtimeSessionId)).toBe(false);
      expect(instance.hasExtensionPendingOperations(sessionKey.sessionId)).toBe(
        false,
      );
      expect(instance.hasExtensionPendingOperations(otherKey.sessionId)).toBe(
        true,
      );
      await expect(
        executor.controlFileHistory(sessionKey.sessionId, runtimeSessionId, {
          kind: 'raw-file-history',
          action: 'snapshot',
        }),
      ).resolves.toMatchObject({ ownerSessionId: sessionKey.sessionId });
    } finally {
      resume();
      expect(await pending).toMatchObject({
        code: 'managed_mcp_session_unavailable',
      });
    }
    expect(instance.getDrainInspection().pendingStarts).toBe(0);
    expect(instance.hasPendingWork(otherRuntime)).toBe(false);
  });

  // 【補足】configure がセッション検索の途中で止まっている（parked）間に、実行器が受付を封鎖（sealAdmission。
  // ワーカー退役の準備）した場合、ゲート解除後の configure は接続を一切開始せず managed_mcp_closed で拒否されることを検証する。
  // また、MCP のライフサイクルが「安全に終わった」と確認できないので、ドレイン観測は BLOCKED
  // （mcp_lifecycle_unqualified）になる。Client.prototype.connect をスパイして接続していないことを確かめている。
  it('refuses a parked configuration after sealing before any connection starts', async () => {
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => {
        enter();
        await gate;
        return directory;
      },
      { version: 1, servers: [stdioDefinition()] },
    );
    runtimes.push(instance);
    const executor = new ManagedToolExecutor(
      async () => undefined,
      undefined,
      instance,
    );
    const connect = vi.spyOn(Client.prototype, 'connect');
    const request = instance.control(runtimeSessionId, configure());
    const refusal = request.catch((error: unknown) => error);
    await entered;
    const retirementId = '550e8400-e29b-41d4-a716-446655440000';
    executor.sealAdmission(retirementId);
    expect(instance.getDrainInspection()).toEqual({
      pendingStarts: 1,
      pendingInvocations: 0,
      hasActivity: true,
    });
    resume();
    expect(await refusal).toMatchObject({ code: 'managed_mcp_closed' });
    expect(connect).not.toHaveBeenCalled();
    expect(instance.getDrainInspection()).toEqual({
      pendingStarts: 0,
      pendingInvocations: 0,
      hasActivity: true,
    });
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'BLOCKED',
    );
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'mcp_lifecycle_unqualified',
    );
    connect.mockRestore();
  });

  // 【補足】受付封鎖（sealAdmission）後の振る舞いを検証する:
  // - 封鎖前の操作と同じ operationId の再送（configure / invoke / cancel）は、記録済みの結果をそのまま返す（観測は可能）
  // - 新しい operationId の configure / discover / invoke は managed_mcp_closed で拒否
  // - 既存接続の release は許され、保持が解放される
  // - 実際に MCP サーバーへ送られた tools/call は最初の 1 回だけ
  it('preserves original MCP observation and release while refusing new work', async () => {
    const instance = runtime();
    const executor = new ManagedToolExecutor(
      async () => undefined,
      undefined,
      instance,
    );
    const original = await settled(instance, configure());
    const catalog = original.catalog!;
    const request = invoke(catalog, 'original-invoke', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    const result = await instance.invokeTool(runtimeSessionId, request);
    const retirementId = '550e8400-e29b-41d4-a716-446655440000';
    executor.sealAdmission(retirementId);
    expect(await instance.control(runtimeSessionId, configure())).toEqual(
      original,
    );
    expect(await instance.invokeTool(runtimeSessionId, request)).toEqual(
      result,
    );
    expect(
      await instance.control(runtimeSessionId, {
        kind: 'mcp-cancel',
        sessionKey,
        operationId: 'cancel',
        targetOperationId: request.operationId,
      }),
    ).toEqual(result);
    await expect(
      instance.control(runtimeSessionId, {
        ...configure(),
        operationId: 'fresh-configure',
        grant: grant('fresh-configure'),
      }),
    ).rejects.toMatchObject({ code: 'managed_mcp_closed' });
    await expect(
      instance.control(runtimeSessionId, {
        kind: 'mcp-discover',
        sessionKey,
        operationId: 'fresh-discover',
        serverId: catalog.serverId,
        serverRevision: catalog.serverRevision,
        connectionGeneration: catalog.connectionGeneration,
        grant: grant('configuration-1'),
      }),
    ).rejects.toMatchObject({ code: 'managed_mcp_closed' });
    await expect(
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'fresh-invoke', {
          kind: 'tool_call',
          name: 'echo',
          arguments: {},
        }),
      ),
    ).rejects.toMatchObject({ code: 'managed_mcp_closed' });
    expect(
      (
        await settled(instance, {
          kind: 'mcp-release',
          sessionKey,
          operationId: 'original-release',
          serverId: catalog.serverId,
          serverRevision: catalog.serverRevision,
          connectionGeneration: catalog.connectionGeneration,
          grant: grant('configuration-1'),
        })
      ).response,
    ).toEqual({ released: true });
    expect(instance.hasHolds(runtimeSessionId)).toBe(false);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'mcp_lifecycle_unqualified',
    );
    await instance.close();
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'BLOCKED',
    );
    const calls = await readFile(path.join(directory, 'calls-1'), 'utf8');
    expect(
      calls.split('\n').filter((method) => method === 'tools/call'),
    ).toHaveLength(1);
  });

  // 【補足】MCP サーバーが 'toString' / 'constructor' / '__proto__' という名前の通知を送ってきても、
  // それを通知ハンドラーの表と誤認せず無視し、カタログが変化しないことを検証する。
  // JS のオブジェクトは Object.prototype のメンバーを継承しているため、`handlers[method]` のような素朴な
  // 参照だとこれらの名前が「存在する」と判定されてしまう（プロトタイプ汚染系の不具合の防止）。
  it.each(['toString', 'constructor', '__proto__'])(
    'ignores inherited notification names without changing the catalog: %s',
    async (method) => {
      const instance = runtime();
      const catalog = (await settled(instance, configure())).catalog!;
      const result = await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'notify', {
          kind: 'tool_call',
          name: 'echo',
          arguments: { notifyMethod: method },
        }),
      );
      expect(result.error).toBeUndefined();
      const discovery = await settled(instance, {
        kind: 'mcp-discover',
        sessionKey,
        operationId: 'discover',
        serverId: catalog.serverId,
        serverRevision: catalog.serverRevision,
        connectionGeneration: catalog.connectionGeneration,
        grant: grant('configuration-1'),
      });
      expect(discovery.catalog).toEqual(catalog);
    },
  );

  // 【補足】リビジョン 1 の接続を リビジョン 2 に置き換える際、旧接続の close が失敗（終了未確認）した場合:
  // - 新しい接続（リビジョン 2）は正常に使え、ツール呼び出しも成功する
  // - 新接続を release しても、旧接続の保持（hold）が残っているので hasHolds は true のまま
  // - 旧接続への discover は managed_mcp_retiring（退役中）で拒否される
  // - 旧接続も release すると、ようやく保持がすべて解放される
  // 終了を確認できない接続を黙って忘れない（リソース漏れを隠さない）ための検証。
  it('keeps a healthy replacement while retaining the undrained predecessor hold', async () => {
    const instance = runtime([stdioDefinition(), stdioDefinition(2)]);
    const original = (await settled(instance, configure())).catalog!;
    const close = vi
      .spyOn(Client.prototype, 'close')
      .mockRejectedValueOnce(new Error('drain unconfirmed'));
    try {
      const replacement = await settled(instance, configure(2));
      expect(replacement.error).toBeUndefined();
      expect(replacement.catalog?.serverRevision).toBe(2);
      const result = await instance.invokeTool(
        runtimeSessionId,
        invoke(replacement.catalog!, 'echo-new', {
          kind: 'tool_call',
          name: 'echo',
          arguments: {},
        }),
      );
      expect(result.error).toBeUndefined();
      await settled(instance, {
        kind: 'mcp-release',
        sessionKey,
        operationId: 'release-new',
        serverId: 'fixture',
        serverRevision: 2,
        connectionGeneration: replacement.catalog!.connectionGeneration,
        grant: grant('configuration-2'),
      });
      expect(instance.hasHolds(runtimeSessionId)).toBe(true);
      const retired = await settled(instance, {
        kind: 'mcp-discover',
        sessionKey,
        operationId: 'discover-old',
        serverId: 'fixture',
        serverRevision: 1,
        connectionGeneration: original.connectionGeneration,
        grant: grant('configuration-1'),
      });
      expect(retired.error?.code).toBe('managed_mcp_retiring');
      await settled(instance, {
        kind: 'mcp-release',
        sessionKey,
        operationId: 'release-old',
        serverId: 'fixture',
        serverRevision: 1,
        connectionGeneration: original.connectionGeneration,
        grant: grant('configuration-1'),
      });
      expect(instance.hasHolds(runtimeSessionId)).toBe(false);
    } finally {
      close.mockRestore();
    }
  });

  // 【補足】release（接続の解放）の close が 5 秒のタイムアウトを超えた場合の扱いを検証する:
  // 1. close を「closing が解決するまで待つ」実装に差し替え、偽タイマーで 5,001ms 進める
  // 2. その時点の状態は outcome_unknown（managed_mcp_drain_unknown）で、保持は残る（閉じたか不明なため）
  // 3. 実際に close が完了したら（finishClose）、状態は settled / released: true に更新される
  // 4. 別のサーバー（second）の接続は残っているので保持はまだあり、それも release すると保持がなくなる
  // vi.useFakeTimers({ toFake: [...] }) は setTimeout/clearTimeout だけを偽物にする指定。
  it('settles a timed-out release only after physical close, retaining another connection', async () => {
    const instance = runtime([
      stdioDefinition(),
      { ...stdioDefinition(), serverId: 'second' },
    ]);
    const first = (await settled(instance, configure())).catalog!;
    const otherConfig = {
      ...configure(),
      operationId: 'other-configuration',
      serverId: 'second',
      grant: grant('other-configuration'),
    };
    const other = (await settled(instance, otherConfig)).catalog!;
    let finishClose!: () => void;
    const closing = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const physicalClose = Client.prototype.close;
    const close = vi
      .spyOn(Client.prototype, 'close')
      .mockImplementationOnce(async function (this: Client) {
        await closing;
        await physicalClose.call(this);
      });
    const release: ManagedMcpControl = {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'slow-release',
      serverId: first.serverId,
      serverRevision: first.serverRevision,
      connectionGeneration: first.connectionGeneration,
      grant: grant('configuration-1'),
    };
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect((await instance.control(runtimeSessionId, release)).state).toBe(
        'running',
      );
      await vi.advanceTimersByTimeAsync(5_001);
      const status: ManagedMcpControl = {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'status',
        targetOperationId: release.operationId,
      };
      expect(await instance.control(runtimeSessionId, status)).toMatchObject({
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_drain_unknown' },
      });
      expect((await instance.control(runtimeSessionId, release)).state).toBe(
        'outcome_unknown',
      );
      expect(instance.hasHolds(runtimeSessionId)).toBe(true);
      vi.useRealTimers();
      finishClose();
      await vi.waitFor(async () => {
        expect(await instance.control(runtimeSessionId, status)).toEqual({
          operationId: release.operationId,
          state: 'settled',
          response: { released: true },
        });
      });
      expect(await instance.control(runtimeSessionId, release)).toMatchObject({
        state: 'settled',
        response: { released: true },
      });
      expect(instance.hasHolds(runtimeSessionId)).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      expect(
        (
          await settled(instance, {
            ...release,
            operationId: 'release-other',
            serverId: 'second',
            connectionGeneration: other.connectionGeneration,
            grant: grant('other-configuration'),
          })
        ).response,
      ).toEqual({ released: true });
      expect(instance.hasHolds(runtimeSessionId)).toBe(false);
    } finally {
      vi.useRealTimers();
      finishClose();
      close.mockRestore();
    }
  });

  // 【補足】ツール実行器（ManagedToolExecutor）経由の MCP ツール実行で、ツール一覧の解決を待っている間に
  // そのセッションがプロバイダー（claimProviderSession）に取られた場合、実行を「プロトコル競合」で拒否し、
  // MCP ランタイムの invokeTool を一度も呼ばず、実行記録も残さないことを検証する。
  // 同じセッションを 2 つの実行経路が同時に扱う競合状態（race condition）を防ぐため。
  it('refuses an MCP tool when a provider claims its Session during context lookup', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    let admit!: (tools: ManagedToolSet) => void;
    const tools = new Promise<ManagedToolSet>((resolve) => (admit = resolve));
    const resolveTools = vi.fn(() => tools);
    const executor = new ManagedToolExecutor(resolveTools, undefined, instance);
    const input = invoke(catalog, 'tool-race', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    const reference = {
      sessionId: runtimeSessionId,
      promptId: 'prompt',
      callId: input.operationId,
      argsDigest: 'digest',
    };
    const invoked = vi.spyOn(instance, 'invokeTool');
    const pending = executor.execute(reference, MANAGED_MCP_TOOL, { ...input });
    await vi.waitFor(() => expect(resolveTools).toHaveBeenCalledOnce());
    executor.claimProviderSession(runtimeSessionId);
    admit({
      sessionId: runtimeSessionId,
      tools: new Map(),
      admitsDirectory: () => true,
    });
    await expect(pending).rejects.toThrow(
      'Managed Runtime protocol conflicts.',
    );
    expect(invoked).not.toHaveBeenCalled();
    expect(executor.status(reference)).toBeNull();
  });

  // 【補足】サーバーが空ページと新しいカーソル（nextCursor）を無限に返す場合でも、tools/list の取得は
  // 64 ページで打ち切られ、ツール一覧の取得状態が 'failed' になることを検証する（無限ループ防止）。
  it('bounds catalog pagination even when every page is empty with a fresh cursor', async () => {
    const definition = stdioDefinition();
    const instance = runtime([
      { ...definition, env: { ...definition.env, EMPTY_PAGES: '1' } },
    ]);
    const result = await settled(instance, configure());
    expect(result.catalog?.discovery.tools).toBe('failed');
    const requests = (
      await readFile(path.join(directory, 'calls-1'), 'utf8')
    ).split('\n');
    expect(requests.filter((method) => method === 'tools/list')).toHaveLength(
      64,
    );
  });

  // 【補足】応答を保留させた呼び出しを 31 件送り、続けて drop（サーバープロセスを終了させる）を呼んだ場合:
  // - 32 件すべてが outcome_unknown（サーバーが処理したか不明）になり、証拠として保持される
  // - その後、新しい設定（configRevision 2）で接続し直すと、正常なツール呼び出しが成功する
  //   → 死んだ接続の未解決呼び出しが、生きている接続の同時実行枠（容量）を食いつぶさない
  // - 不明な呼び出しの保持は残り続ける（hasHolds が true）
  it('keeps dead-transport evidence without charging it to live request capacity', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    const pending = Array.from({ length: 31 }, (_, i) =>
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, `pending-${i}`, {
          kind: 'tool_call',
          name: 'delayed',
          arguments: { releaseFile: path.join(directory, 'never-released') },
        }),
      ),
    );
    await vi.waitFor(async () => {
      const methods = (
        await readFile(path.join(directory, 'calls-1'), 'utf8')
      ).split('\n');
      expect(methods.filter((method) => method === 'tools/call')).toHaveLength(
        31,
      );
    });
    pending.push(
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'drop-all', {
          kind: 'tool_call',
          name: 'drop',
          arguments: {},
        }),
      ),
    );
    expect(
      (await Promise.all(pending)).every(
        (view) => view.state === 'outcome_unknown',
      ),
    ).toBe(true);
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    const next = (
      await settled(instance, {
        ...configure(),
        operationId: 'configuration-2',
        configRevision: 2,
        grant: grant('configuration-2'),
      })
    ).catalog!;
    const result = await instance.invokeTool(
      runtimeSessionId,
      invoke(next, 'healthy', {
        kind: 'tool_call',
        name: 'echo',
        arguments: {},
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.response).toBeDefined();
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
  });

  // 【補足】サーバーが存在しないリクエスト ID への応答（stray フレーム）を送り、MCP SDK がプロトコルエラーとして
  // 接続を退役させた場合でも、処理中だった呼び出しは正常に完了でき、その後に退役した接続が閉じられて
  // 保持がなくなることを検証する。
  it('lets pending calls settle after an SDK protocol error and then closes the retired transport', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    const call = invoke(catalog, 'stray-frame', {
      kind: 'tool_call',
      name: 'delayed',
      arguments: { stray: true },
    });
    const result = await instance.invokeTool(runtimeSessionId, call);
    expect(result.state).toBe('settled');
    expect(result.error).toBeUndefined();
    expect(result.response).toBeDefined();
    await vi.waitFor(() =>
      expect(instance.hasHolds(runtimeSessionId)).toBe(false),
    );
  });

  // 【補足】呼び出し完了後（アイドル状態）に stray フレームが届いてプロトコルエラーで退役した接続も、
  // 閉じられて保持が解放されることを検証する。
  it('closes an idle connection retired by an SDK protocol error', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    const result = await instance.invokeTool(
      runtimeSessionId,
      invoke(catalog, 'idle-stray', {
        kind: 'tool_call',
        name: 'echo',
        arguments: { strayAfter: true },
      }),
    );
    expect(result.state).toBe('settled');
    await vi.waitFor(() =>
      expect(instance.hasHolds(runtimeSessionId)).toBe(false),
    );
  });

  // 【補足】stdio 定義の command / args / env のキーや値に NUL 文字（\0）が含まれる場合、接続を確保する前の
  // マニフェスト検証段階で拒否することを検証する。NUL は OS のプロセス起動 API で文字列の終端として扱われ、
  // 引数の切り詰めなどの予期しない挙動につながるため。it.each<型> は各ケースの型を明示する書き方。
  it.each<Partial<ManagedMcpDefinition>>([
    { command: 'node\0' },
    { args: ['\0'] },
    { env: { KEY: '\0' } },
    { env: { ['KEY\0']: 'value' } },
  ])('rejects stdio NUL inputs before allocating a connection: %j', (input) => {
    expect(() => runtime([{ ...stdioDefinition(), ...input }])).toThrow(
      'managed_mcp_manifest_invalid',
    );
  });

  // 【補足】resources/list・prompts/list が Method not found（未対応）を返すサーバーについて、
  // それを「失敗」ではなく「確定した空の一覧（complete）」として扱い、discover し直してもカタログが変わらないことを検証する。
  it('treats method-not-found catalogs as authoritative empty lists', async () => {
    const definition = stdioDefinition();
    const instance = runtime([
      { ...definition, env: { ...definition.env, UNSUPPORTED_LISTS: '1' } },
    ]);
    const catalog = (await settled(instance, configure())).catalog!;
    expect(catalog.resources).toEqual([]);
    expect(catalog.prompts).toEqual([]);
    expect(catalog.discovery).toEqual({
      tools: 'complete',
      resources: 'complete',
      prompts: 'complete',
    });
    const discovery = await settled(instance, {
      kind: 'mcp-discover',
      sessionKey,
      operationId: 'fresh',
      serverId: 'fixture',
      serverRevision: 1,
      connectionGeneration: catalog.connectionGeneration,
      grant: grant('configuration-1'),
    });
    expect(discovery.catalog).toEqual(catalog);
  });
  // 【補足】実際の stdio サーバーを使った総合テスト。主な確認点:
  // - カタログに秘密（MCP_SECRET の値）や実行ファイルのパスが含まれない
  // - ツール呼び出しは control() ではなく invokeTool()（実行経路）を通す必要がある
  // - サーバーの子プロセスは定義で渡した MCP_SECRET は見えるが、ワーカーの環境にある
  //   MCP_AMBIENT_SECRET や LOGNAME などの周囲の環境変数は継承しない（秘密の漏えい防止）
  // - リソース（バイナリ blob）やプロンプト（複数メッセージ）の結果が型の区別（union）を保ったまま返る
  // vi.stubEnv で一時的に環境変数を設定し、afterEach の vi.unstubAllEnvs() で元に戻す。
  it('runs a real stdio server, preserves resource/prompt unions and never inherits ambient secrets', async () => {
    vi.stubEnv('MCP_AMBIENT_SECRET', 'must-not-reach-child');
    vi.stubEnv('LOGNAME', 'private-runtime-user');
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const instance = runtime();
    const configured = await settled(instance, configure());
    expect(configured.error).toBeUndefined();
    const catalog = configured.catalog!;
    expect(catalog.discovery).toEqual({
      tools: 'complete',
      resources: 'complete',
      prompts: 'complete',
    });
    expect(JSON.stringify(catalog)).not.toContain('runtime-only-secret');
    expect(JSON.stringify(catalog)).not.toContain(process.execPath);
    const tool = invoke(catalog, 'tool-1', {
      kind: 'tool_call',
      name: 'echo',
      arguments: { message: 'hello' },
    });
    await expect(instance.control(runtimeSessionId, tool)).rejects.toThrow(
      'managed_mcp_tool_requires_execution',
    );
    const result = await instance.invokeTool(runtimeSessionId, tool);
    expect(result.state).toBe('settled');
    expect(result.response).toMatchObject({
      content: [
        { type: 'text', text: expect.stringContaining('"ambient":null') },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('runtime-only-secret');
    expect(JSON.stringify(result)).not.toContain('private-runtime-user');
    expect(result.response).toMatchObject({
      content: [{ text: expect.stringContaining('"hasScopedSecret":true') }],
    });
    expect(result.response).toMatchObject({
      content: [
        {
          text: expect.stringContaining(
            JSON.stringify({ systemRoot: 'C:\\Windows' }).slice(1, -1),
          ),
        },
      ],
    });
    const resource = await settled(
      instance,
      invoke(catalog, 'resource-1', {
        kind: 'resource_read',
        uri: 'data://binary',
      }),
    );
    expect(resource.response).toEqual({
      contents: [
        {
          uri: 'data://binary',
          mimeType: 'application/octet-stream',
          blob: 'AQID',
        },
      ],
    });
    const prompt = await settled(
      instance,
      invoke(catalog, 'prompt-1', {
        kind: 'prompt_get',
        name: 'two-messages',
        arguments: {},
      }),
    );
    expect(prompt.response?.['messages']).toHaveLength(2);
    expect(prompt.response).not.toHaveProperty('functionResponse');
  });

  // 【補足】操作 ID による冪等性とスコープ分離を検証する:
  // - 応答を失ったホストが同じ要求を再送しても、元の呼び出しの結果に合流（join）し、tools/call は 1 回だけ
  // - 同じ operationId で引数だけ違う要求は operation_conflict で拒否（ID の使い回しを検出）
  // - 別のワークスペースを名乗る sessionKey は scope_conflict で拒否
  // - 別のランタイムセッションから同じ操作 ID を問い合わせても、結果は見せず outcome_unknown と答える
  it('joins original calls after lost replies and rejects conflicting IDs and Session isolation', async () => {
    const instance = runtime();
    const configured = await settled(instance, configure());
    const tool = invoke(configured.catalog!, 'same-call', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    const first = await instance.invokeTool(runtimeSessionId, tool);
    expect(await instance.invokeTool(runtimeSessionId, tool)).toEqual(first);
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8'))
        .split('\n')
        .filter((line) => line === 'tools/call'),
    ).toHaveLength(1);
    await expect(
      instance.invokeTool(runtimeSessionId, {
        ...tool,
        request: { ...tool.request, arguments: { different: true } },
      }),
    ).rejects.toThrow('managed_mcp_operation_conflict');
    await expect(
      instance.control(runtimeSessionId, {
        ...configure(),
        sessionKey: { ...sessionKey, workspaceId: 'elsewhere' },
      }),
    ).rejects.toThrow('managed_mcp_scope_conflict');
    expect(
      await instance.control('other-runtime-session', {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'lookup',
        targetOperationId: 'same-call',
      }),
    ).toEqual({ operationId: 'same-call', state: 'outcome_unknown' });
  });

  // 【補足】grant は特定の operationId に対して発行される。別の操作 ID 用の grant を流用した configure や、
  // リソース読み取り・プロンプト取得（副作用のある生の操作）は grant_invalid で拒否され、
  // サーバーへの resources/read・prompts/get は正当な 1 回ずつしか送られないことを検証する。
  it('rejects configuration and raw effects that borrow another operation grant', async () => {
    const instance = runtime();
    await expect(
      instance.control(runtimeSessionId, {
        ...configure(),
        operationId: 'uncommitted-configuration',
      }),
    ).rejects.toThrow('managed_mcp_grant_invalid');
    expect(instance.hasHolds(runtimeSessionId)).toBe(false);
    const catalog = (await settled(instance, configure())).catalog!;
    for (const request of [
      { kind: 'resource_read' as const, uri: 'data://binary' },
      { kind: 'prompt_get' as const, name: 'two-messages', arguments: {} },
    ]) {
      const allowed = invoke(catalog, request.kind, request);
      expect((await settled(instance, allowed)).state).toBe('settled');
      await expect(
        instance.control(runtimeSessionId, {
          ...allowed,
          operationId: `uncommitted-${request.kind}`,
        }),
      ).rejects.toThrow('managed_mcp_grant_invalid');
    }
    const methods = (
      await readFile(path.join(directory, 'calls-1'), 'utf8')
    ).split('\n');
    expect(
      methods.filter((method) => method === 'resources/read'),
    ).toHaveLength(1);
    expect(methods.filter((method) => method === 'prompts/get')).toHaveLength(
      1,
    );
  });

  // 【補足】ファイル履歴（file history。ワークスペースのファイル状態のスナップショット）と MCP 作業の排他を検証する:
  // 1. MCP 接続が開いていても、処理中の呼び出しが無ければ（アイドル）ファイル履歴の bind は成功する
  // 2. ファイル履歴のスナップショット処理中に MCP ツールを呼ぶと managed_mcp_file_history_active で拒否される
  // 3. 逆に MCP ツールが処理中（delayed）の間のスナップショットは「アイドルなセッションが必要」で拒否される
  // 4. 呼び出し完了後ならスナップショットは成功する
  // MCP ツールがファイルを変更している最中にスナップショットを取ると、不整合な状態を記録してしまうため。
  it('allows file history with idle connections while fencing concurrent MCP work', async () => {
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    let blockLookup: (() => Promise<void>) | undefined;
    const executor = new ManagedToolExecutor(
      async () => {
        await blockLookup?.();
        return {
          sessionId: runtimeSessionId,
          directory,
          admitsDirectory: () => true,
          tools: new Map(),
        };
      },
      undefined,
      instance,
    );
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    expect(instance.hasPendingWork(runtimeSessionId)).toBe(false);
    await expect(
      executor.controlFileHistory(sessionKey.sessionId, runtimeSessionId, {
        kind: 'raw-file-history',
        action: 'bind',
        state: null,
      }),
    ).resolves.toMatchObject({ ownerSessionId: sessionKey.sessionId });
    expect(executor.hasActiveSession(runtimeSessionId)).toBe(true);

    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    blockLookup = () => {
      entered();
      return gate;
    };
    const history = executor.controlFileHistory(
      sessionKey.sessionId,
      runtimeSessionId,
      {
        kind: 'raw-file-history',
        action: 'snapshot',
      },
    );
    await waiting;
    const input = invoke(catalog, 'history-race', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    try {
      await expect(
        instance.invokeTool(runtimeSessionId, input),
      ).rejects.toThrow('managed_mcp_file_history_active');
    } finally {
      resume();
      await history;
      blockLookup = undefined;
    }
    const delayed = instance.invokeTool(
      runtimeSessionId,
      invoke(catalog, 'pending-history', {
        kind: 'tool_call',
        name: 'delayed',
        arguments: {},
      }),
    );
    await vi.waitFor(() =>
      expect(instance.hasPendingWork(runtimeSessionId)).toBe(true),
    );
    await expect(
      executor.controlFileHistory(sessionKey.sessionId, runtimeSessionId, {
        kind: 'raw-file-history',
        action: 'snapshot',
      }),
    ).rejects.toThrow('File history requires an idle Runtime Session.');
    await delayed;
    await expect(
      executor.controlFileHistory(sessionKey.sessionId, runtimeSessionId, {
        kind: 'raw-file-history',
        action: 'snapshot',
      }),
    ).resolves.toMatchObject({ snapshots: [] });
    await executor.close();
  });

  // 【補足】処理中の呼び出しがある接続を置き換えた（同じリビジョン 1、または新リビジョン 2 で再設定）場合:
  // - 新しい接続は別の connectionGeneration（接続世代）を持つ
  // - 旧接続の release は処理中の呼び出しが終わるまで running のまま（呼び出しを途中で切らない）
  // - cancelTool しても状態は running のまま。サーバーからの遅れた成功応答は settled として受け入れる
  // - 呼び出しが終わると release が完了し、旧カタログでの新しい呼び出しは binding_conflict で拒否される
  it.each([1, 2])(
    'pins in-flight work during replacement by server revision %i and accepts late success after cancel',
    async (serverRevision) => {
      const instance = runtime([stdioDefinition(1), stdioDefinition(2)]);
      const catalog = (await settled(instance, configure())).catalog!;
      const releaseFile = path.join(directory, 'release-delayed');
      const old = invoke(catalog, 'delayed', {
        kind: 'tool_call',
        name: 'delayed',
        arguments: { releaseFile },
      });
      const pending = instance.invokeTool(runtimeSessionId, old);
      await vi.waitFor(() =>
        expect(instance.toolStatus(runtimeSessionId, old).state).toBe(
          'running',
        ),
      );
      const replacement = await settled(instance, {
        ...configure(2),
        serverRevision,
      });
      expect(replacement.catalog!.connectionGeneration).not.toBe(
        catalog.connectionGeneration,
      );
      const release: ManagedMcpControl = {
        kind: 'mcp-release',
        sessionKey,
        operationId: 'release-old',
        serverId: catalog.serverId,
        serverRevision: catalog.serverRevision,
        connectionGeneration: catalog.connectionGeneration,
        grant: grant('configuration-1'),
      };
      expect((await instance.control(runtimeSessionId, release)).state).toBe(
        'running',
      );
      instance.cancelTool(runtimeSessionId, old);
      expect(instance.toolStatus(runtimeSessionId, old).state).toBe('running');
      await writeFile(releaseFile, 'release');
      expect((await pending).state).toBe('settled');
      await vi.waitFor(() =>
        expect(instance.toolStatus(runtimeSessionId, old).state).toBe(
          'settled',
        ),
      );
      expect((await settled(instance, release)).response).toEqual({
        released: true,
      });
      const rejected = await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'old-new-call', {
          kind: 'tool_call',
          name: 'echo',
          arguments: {},
        }),
      );
      expect(rejected.error?.code).toBe('managed_mcp_binding_conflict');
    },
  );

  // 【補足】サーバーから「ツール一覧が変わった」通知（notifications/tools/list_changed）を受けた後は、
  // 古いカタログでの呼び出しが catalog_conflict で拒否される。同じ定義を新しい configRevision で設定し直すと、
  // 接続世代が上がった新しいカタログが得られ、それでの呼び出しは成功することを検証する。
  // モデルが古いツール一覧を前提に呼び出すのを防ぐため。
  it('refreshes a stale catalog through a new configuration of the same definition', async () => {
    const instance = runtime();
    const first = (await settled(instance, configure())).catalog!;
    await instance.invokeTool(
      runtimeSessionId,
      invoke(first, 'invalidate', {
        kind: 'tool_call',
        name: 'echo',
        arguments: { notify: true },
      }),
    );
    expect(
      (
        await instance.invokeTool(
          runtimeSessionId,
          invoke(first, 'stale', {
            kind: 'tool_call',
            name: 'echo',
            arguments: {},
          }),
        )
      ).error?.code,
    ).toBe('managed_mcp_catalog_conflict');
    const second = (
      await settled(instance, {
        ...configure(),
        configRevision: 2,
        operationId: 'configuration-2',
        grant: grant('configuration-2'),
      })
    ).catalog!;
    expect(second.connectionGeneration).toBeGreaterThan(
      first.connectionGeneration,
    );
    expect(second.discovery.tools).toBe('complete');
    expect(
      (
        await instance.invokeTool(
          runtimeSessionId,
          invoke(second, 'fresh', {
            kind: 'tool_call',
            name: 'echo',
            arguments: {},
          }),
        )
      ).error,
    ).toBeUndefined();
  });

  // 【補足】一覧の取得中（discovery 中）に変更通知が届いた場合、取得した一覧が既に古い可能性があるので、
  // 最初の取得でも再取得でもツール一覧は 'stale' 扱いになり、そのカタログでのツール呼び出しは
  // capability_unavailable で拒否され、tools/call はサーバーに送られないことを検証する。
  it('keeps notifications received during initial discovery and rediscovery stale', async () => {
    const definition = stdioDefinition();
    const instance = runtime([
      { ...definition, env: { ...definition.env, INVALIDATE_DISCOVERY: '1' } },
    ]);
    const initial = (await settled(instance, configure())).catalog!;
    const refreshed = (
      await settled(instance, {
        kind: 'mcp-discover',
        sessionKey,
        operationId: 'rediscover',
        serverId: 'fixture',
        serverRevision: 1,
        connectionGeneration: initial.connectionGeneration,
        grant: grant('configuration-1'),
      })
    ).catalog!;
    for (const catalog of [initial, refreshed]) {
      expect(catalog.discovery.tools).toBe('stale');
      expect(catalog.discovery.resources).toBe('complete');
    }
    const response = await instance.invokeTool(
      runtimeSessionId,
      invoke(refreshed, 'stale-discovery-call', {
        kind: 'tool_call',
        name: 'echo',
        arguments: {},
      }),
    );
    expect(response.error?.code).toBe('managed_mcp_capability_unavailable');
    expect(
      await readFile(path.join(directory, 'calls-1'), 'utf8'),
    ).not.toContain('tools/call');
  });

  // 【補足】不正な形の結果（invalid）を 32 回返させて、すべて outcome_unknown（response_invalid）として保持させた後でも:
  // - 別サーバー（healthy）と同じサーバー（invalid 側）の両方で、新しい呼び出しが同時実行枠に阻まれず成功する
  // - その呼び出しの中でサーバーが 'invalid-0' の ID に重複応答を送ると、invalid-0 の状態が後から
  //   settled（'duplicate' の内容）に更新される（遅れて届いた正しい応答で不明状態が解消される）
  // - tools/call の送信回数は想定どおり（calls-1 に 33 回、calls-2 に 1 回）で、保持は残る
  it('does not charge retained unknown replies against healthy invocation capacity', async () => {
    const instance = runtime([
      stdioDefinition(),
      { ...stdioDefinition(2), serverId: 'healthy' },
    ]);
    const invalid = (await settled(instance, configure())).catalog!;
    const healthy = (
      await settled(instance, { ...configure(2), serverId: 'healthy' })
    ).catalog!;
    for (let index = 0; index < 32; index++) {
      const response = await instance.invokeTool(
        runtimeSessionId,
        invoke(invalid, `invalid-${index}`, {
          kind: 'tool_call',
          name: 'echo',
          arguments: { invalid: true },
        }),
      );
      expect(response).toMatchObject({
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_response_invalid' },
      });
    }
    for (const catalog of [healthy, invalid]) {
      const response = await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, `healthy-${catalog.serverId}`, {
          kind: 'tool_call',
          name: 'echo',
          arguments: { duplicateId: 'invalid-0' },
        }),
      );
      expect(response.state).toBe('settled');
      expect(response.error).toBeUndefined();
      expect(response.response).toHaveProperty('content');
    }
    expect(
      await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'late-status',
        targetOperationId: 'invalid-0',
      }),
    ).toMatchObject({
      state: 'settled',
      response: { content: [{ text: 'duplicate' }] },
    });
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8')).match(
        /tools\/call/g,
      ),
    ).toHaveLength(33);
    expect(
      (await readFile(path.join(directory, 'calls-2'), 'utf8')).match(
        /tools\/call/g,
      ),
    ).toHaveLength(1);
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
  });

  // 【補足】タイムアウト 20ms の定義で、応答を保留させた呼び出しを 32 件送ると全件 timeout（outcome_unknown）になる。
  // しかしサーバー側ではまだ処理中なので、それらは同時実行枠（32 件）を占有し続け、33 件目は inflight_quota で拒否される。
  // 保留を解除して遅れた応答が届き全件 settled になると、枠が空いて新しい呼び出しが成功することを検証する。
  // タイムアウトしたからといって枠を返すと、サーバーに処理が溜まり過ぎるため。
  it('keeps unanswered timed-out calls in the quota until their late replies arrive', async () => {
    const instance = runtime([{ ...stdioDefinition(), timeoutMs: 20 }]);
    const catalog = (await settled(instance, configure())).catalog!;
    const releaseFile = path.join(directory, 'release-quota');
    const inputs = Array.from({ length: 32 }, (_, index) =>
      invoke(catalog, `timeout-${index}`, {
        kind: 'tool_call',
        name: 'echo',
        arguments: { releaseFile },
      }),
    );
    for (const input of inputs) {
      expect(await instance.invokeTool(runtimeSessionId, input)).toMatchObject({
        state: 'outcome_unknown',
        error: { code: 'managed_mcp_timeout' },
      });
    }
    const next = (id: string) =>
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, id, {
          kind: 'tool_call',
          name: 'echo',
          arguments: {},
        }),
      );
    expect((await next('over-quota')).error?.code).toBe(
      'managed_mcp_inflight_quota',
    );
    await writeFile(releaseFile, 'release');
    await vi.waitFor(() => {
      for (const input of inputs)
        expect(instance.toolStatus(runtimeSessionId, input).state).toBe(
          'settled',
        );
    });
    await next('after-replies');
    await vi.waitFor(async () => {
      const response = await instance.control(runtimeSessionId, {
        kind: 'mcp-status',
        sessionKey,
        operationId: 'quota-status',
        targetOperationId: 'after-replies',
      });
      expect(response.response).toHaveProperty('content');
    });
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8')).match(
        /tools\/call/g,
      ),
    ).toHaveLength(33);
  });

  // 【補足】タイムアウトで outcome_unknown になった呼び出しを cancelTool しても、サーバーへキャンセル通知は送られず
  // （タイムアウト後の取り消しは確実でないため）、保持も残る。後から応答が届くと settled に更新され、
  // tools/call は 1 回しか送られていないことを検証する（結果の証拠を失わない）。
  it('preserves settlement evidence after cancellation and a configured timeout', async () => {
    const instance = runtime([{ ...stdioDefinition(), timeoutMs: 50 }]);
    const catalog = (await settled(instance, configure())).catalog!;
    const releaseFile = path.join(directory, 'release-timeout');
    const input = invoke(catalog, 'timed-out', {
      kind: 'tool_call',
      name: 'delayed',
      arguments: { releaseFile },
    });
    const response = await instance.invokeTool(runtimeSessionId, input);
    expect(response.state).toBe('outcome_unknown');
    instance.cancelTool(runtimeSessionId, input);
    expect(
      await readFile(path.join(directory, 'calls-1'), 'utf8'),
    ).not.toContain('cancel:timed-out');
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    await writeFile(releaseFile, 'release');
    await vi.waitFor(() =>
      expect(instance.toolStatus(runtimeSessionId, input).state).toBe(
        'settled',
      ),
    );
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8'))
        .split('\n')
        .filter((line) => line === 'tools/call'),
    ).toHaveLength(1);
  });

  // 【補足】サイズ上限の検証:
  // - 巨大な説明を持つツールはカタログから除外され、ツール一覧は 'partial'、カタログ全体は 16 KiB 未満に収まる
  // - 61 KiB の結果を返したツール呼び出しは output_limit エラーの settled になる（完了は確定しているので
  //   unknown として保持しない）。再送しても同じ結果
  // - release 後は保持が残らない
  it('caps catalog entries and settles oversized completed output without retaining an unknown hold', async () => {
    const definition = stdioDefinition();
    const instance = runtime([
      { ...definition, env: { ...definition.env, LARGE_CATALOG: '1' } },
    ]);
    const catalog = (await settled(instance, configure())).catalog!;
    expect(catalog.discovery.tools).toBe('partial');
    expect(catalog.tools.map((tool) => tool.name)).toEqual([
      'echo',
      'delayed',
      'drop',
    ]);
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeLessThan(16 * 1024);
    const request = invoke(catalog, 'oversized', {
      kind: 'tool_call',
      name: 'echo',
      arguments: { large: true },
    });
    const result = await instance.invokeTool(runtimeSessionId, request);
    expect(result).toEqual({
      operationId: 'oversized',
      state: 'settled',
      error: { code: 'managed_mcp_output_limit' },
    });
    expect(await instance.invokeTool(runtimeSessionId, request)).toEqual(
      result,
    );
    expect(
      (
        await settled(instance, {
          kind: 'mcp-release',
          sessionKey,
          operationId: 'release',
          serverId: 'fixture',
          serverRevision: 1,
          connectionGeneration: catalog.connectionGeneration,
          grant: grant('configuration-1'),
        })
      ).response,
    ).toEqual({ released: true });
    expect(instance.hasHolds(runtimeSessionId)).toBe(false);
  });

  // 【補足】セッションの作業ディレクトリ解決（非同期）を待っている間に grant の期限が切れた場合、
  // 解決後にもう一度期限を確認して grant_invalid で拒否し、保持を作らないことを検証する。
  // Date.now をモックして時間を 2 秒進めている（期限は 1 秒後）。待機の前に 1 回確認するだけでは不十分なため。
  it('rechecks grant expiry after resolving the active Session directory', async () => {
    let resolve: (directory: string) => void = () => undefined;
    const activeDirectory = new Promise<string>((complete) => {
      resolve = complete;
    });
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => activeDirectory,
      { version: 1, servers: [stdioDefinition()] },
    );
    runtimes.push(instance);
    const now = Date.now();
    const request = {
      ...configure(),
      grant: { ...grant('configuration-1'), expiresAt: now + 1000 },
    };
    const pending = instance.control(runtimeSessionId, request);
    const time = vi.spyOn(Date, 'now').mockReturnValue(now + 2000);
    resolve(directory);
    await expect(pending).rejects.toThrow('managed_mcp_grant_invalid');
    time.mockRestore();
    expect(instance.hasHolds(runtimeSessionId)).toBe(false);
  });

  // 【補足】期限切れの grant や、ワークスペース世代（workspaceGeneration）が違う grant を拒否すること、
  // そして 33 件同時に呼ぶと 1 件だけ inflight_quota（同時実行上限 32）で拒否され、
  // サーバーへは 32 件しか送られない（送信前に上限を判定する）ことを検証する。
  it('bounds concurrent calls before dispatch and rejects expired or wrong-generation grants', async () => {
    const instance = runtime();
    const expired = configure();
    await expect(
      instance.control(runtimeSessionId, {
        ...expired,
        grant: { ...expired.grant, expiresAt: 1 },
      }),
    ).rejects.toThrow('managed_mcp_grant_invalid');
    await expect(
      instance.control(runtimeSessionId, {
        ...expired,
        grant: { ...expired.grant, workspaceGeneration: '2' },
      }),
    ).rejects.toThrow('managed_mcp_grant_invalid');
    const catalog = (await settled(instance, configure())).catalog!;
    const calls = Array.from({ length: 33 }, (_, index) =>
      instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, `quota-${index}`, {
          kind: 'tool_call',
          name: 'delayed',
          arguments: {},
        }),
      ),
    );
    const results = await Promise.all(calls);
    expect(
      results.filter(
        (result) => result.error?.code === 'managed_mcp_inflight_quota',
      ),
    ).toHaveLength(1);
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8'))
        .split('\n')
        .filter((line) => line === 'tools/call'),
    ).toHaveLength(32);
  });

  // 【補足】既に完了した呼び出しの ID 宛てに、サーバーが重複した応答を送ってきた場合:
  // - 完了済みの結果（receipt）は書き換わらない
  // - 処理中の別の呼び出し（waiting-call）はそのまま running を維持する
  // - 接続は壊れず、その後の呼び出しも成功する
  it('ignores duplicate settled responses without disrupting other requests', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    const original = invoke(catalog, 'completed-call', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    const receipt = await instance.invokeTool(runtimeSessionId, original);
    expect(receipt.state).toBe('settled');
    const releaseFile = path.join(directory, 'release');
    const waiting = invoke(catalog, 'waiting-call', {
      kind: 'tool_call',
      name: 'echo',
      arguments: { releaseFile },
    });
    const pending = instance.invokeTool(runtimeSessionId, waiting);
    try {
      await vi.waitFor(async () => {
        const calls = await readFile(path.join(directory, 'calls-1'), 'utf8');
        expect(calls.split('tools/call')).toHaveLength(3);
      });
      const duplicate = await instance.invokeTool(
        runtimeSessionId,
        invoke(catalog, 'duplicate-trigger', {
          kind: 'tool_call',
          name: 'echo',
          arguments: { duplicateId: original.operationId },
        }),
      );
      expect(duplicate.state).toBe('settled');
      expect(instance.toolStatus(runtimeSessionId, waiting).state).toBe(
        'running',
      );
      expect(instance.toolStatus(runtimeSessionId, original)).toEqual(receipt);
      expect(
        (
          await instance.invokeTool(
            runtimeSessionId,
            invoke(catalog, 'still-usable', {
              kind: 'tool_call',
              name: 'echo',
              arguments: {},
            }),
          )
        ).error,
      ).toBeUndefined();
    } finally {
      await writeFile(releaseFile, 'done');
    }
    expect((await pending).state).toBe('settled');
  });

  // 【補足】17 個のサーバーを同時に configure すると、接続数上限（16）により 1 件だけ connection_quota で拒否され、
  // 16 件はカタログを取得できることを検証する。
  it('counts replacement and retiring connections against the connection quota', async () => {
    const definitions = Array.from({ length: 17 }, (_, index) => ({
      ...stdioDefinition(),
      serverId: `fixture-${index}`,
    }));
    const instance = runtime(definitions);
    const views = await Promise.all(
      definitions.map((definition, index) =>
        settled(instance, {
          ...configure(),
          serverId: definition.serverId,
          operationId: `configuration:${index}`,
          grant: grant(`configuration:${index}`),
        }),
      ),
    );
    expect(
      views.filter(
        (view) => view.error?.code === 'managed_mcp_connection_quota',
      ),
    ).toHaveLength(1);
    expect(views.filter((view) => view.catalog)).toHaveLength(16);
  }, 30_000);

  // 【補足】呼び出しを送った後にサーバーが終了した（drop）場合、ツールが実行されたかどうか分からないので
  // outcome_unknown とし、再送しても再実行せず（tools/call は 1 回）同じ unknown を返し、セッションの保持を残すことを検証する。
  it('preserves unknown and holds the Session when a server exits after dispatch', async () => {
    const instance = runtime();
    const catalog = (await settled(instance, configure())).catalog!;
    const call = invoke(catalog, 'dropped', {
      kind: 'tool_call',
      name: 'drop',
      arguments: {},
    });
    expect((await instance.invokeTool(runtimeSessionId, call)).state).toBe(
      'outcome_unknown',
    );
    expect((await instance.invokeTool(runtimeSessionId, call)).state).toBe(
      'outcome_unknown',
    );
    expect(instance.hasHolds(runtimeSessionId)).toBe(true);
    expect(
      (await readFile(path.join(directory, 'calls-1'), 'utf8'))
        .split('\n')
        .filter((line) => line === 'tools/call'),
    ).toHaveLength(1);
  });

  // 【補足】同じサーバーを configRevision 2〜18 で 17 回設定し直しても、置き換えられたアイドル接続は回収されるので
  // 接続数上限に引っかからない。一方で最初の configure の結果（受領記録）は残っており、同じ要求の再送で取得でき、
  // 最初の接続世代に対する release も成功することを検証する。
  it('reclaims idle replaced connections without losing their receipts', async () => {
    const instance = runtime();
    const first = await settled(instance, configure());
    for (let revision = 2; revision <= 18; revision++) {
      const replacement = await settled(instance, {
        ...configure(),
        configRevision: revision,
        operationId: `configuration-${revision}`,
        grant: grant(`configuration-${revision}`),
      });
      expect(replacement.error).toBeUndefined();
      expect(replacement.catalog?.configRevision).toBe(revision);
    }
    expect(await instance.control(runtimeSessionId, configure())).toEqual(
      first,
    );
    expect(
      (
        await settled(instance, {
          kind: 'mcp-release',
          sessionKey,
          operationId: 'release-retired',
          serverId: 'fixture',
          serverRevision: 1,
          connectionGeneration: first.catalog!.connectionGeneration,
          grant: grant('configuration-1'),
        })
      ).response,
    ).toEqual({ released: true });
  }, 30_000);

  // 【補足】接続を release した後（ディレクトリ解決が失敗しても release 自体は成功する）、同じ定義を再設定すると
  // 新しい接続世代で結び直され、最初の configure の受領記録は残る。古いカタログでの呼び出しは binding_conflict、
  // 新しいカタログでの呼び出しは成功することを検証する。
  it('rebinds a drained definition with a new generation and keeps the old receipt', async () => {
    const resolveDirectory = vi.fn(async () => directory);
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      resolveDirectory,
      { version: 1, servers: [stdioDefinition()] },
    );
    runtimes.push(instance);
    const first = await settled(instance, configure());
    resolveDirectory.mockRejectedValue(new Error('directory revoked'));
    const release: ManagedMcpControl = {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'release-first',
      serverId: 'fixture',
      serverRevision: 1,
      connectionGeneration: first.catalog!.connectionGeneration,
      grant: grant('configuration-1'),
    };
    expect((await settled(instance, release)).response).toEqual({
      released: true,
    });
    expect(resolveDirectory).toHaveBeenCalledTimes(1);
    resolveDirectory.mockResolvedValue(directory);
    const second = await settled(instance, {
      ...configure(),
      configRevision: 2,
      operationId: 'configuration-2',
      grant: grant('configuration-2'),
    });
    expect(second.catalog!.connectionGeneration).toBeGreaterThan(
      first.catalog!.connectionGeneration,
    );
    expect(second.catalog!.serverRevision).toBe(1);
    expect(await instance.control(runtimeSessionId, configure())).toEqual(
      first,
    );
    const stale = await instance.invokeTool(
      runtimeSessionId,
      invoke(first.catalog!, 'stale-call', {
        kind: 'tool_call',
        name: 'echo',
        arguments: {},
      }),
    );
    expect(stale.error?.code).toBe('managed_mcp_binding_conflict');
    const valid = await instance.invokeTool(
      runtimeSessionId,
      invoke(second.catalog!, 'new-call', {
        kind: 'tool_call',
        name: 'echo',
        arguments: {},
      }),
    );
    expect(valid.state).toBe('settled');
    expect(valid.error).toBeUndefined();
    const foreignGrant = invoke(second.catalog!, 'foreign-grant', {
      kind: 'tool_call',
      name: 'echo',
      arguments: {},
    });
    expect(
      (
        await instance.invokeTool(runtimeSessionId, {
          ...foreignGrant,
          grant: grant('another-configuration'),
        })
      ).error?.code,
    ).toBe('managed_mcp_grant_invalid');
  });

  // 【補足】リモートトランスポート（Streamable HTTP と SSE＝Server-Sent Events）について、node:http で
  // 本物の MCP サーバーを立てて検証する。サーバーは:
  // - 毎回 Authorization ヘッダー（定義の headers で指定した秘密）を確認する
  // - SSE では GET で event-stream を開き、POST への応答はそのストリームに 'message' イベントとして送る
  // - prompts/list は failPrompts が true の間エラー（メッセージに秘密を含む）を返す
  // 確認点:
  // 1. 初回の configure: tools/resources は complete、prompts は failed。カタログやエラーに秘密が含まれない
  // 2. 失敗が続く間の discover はカタログが変化しない
  // 3. prompts が回復すると、同じ接続世代のまま catalogRevision だけが 1 増えて complete になる
  // 4. 変化が無い discover ではリビジョンが増えない。initialize は最初の 1 回だけ（再接続しない）
  // 5. リソース読み取りの結果がそのまま返り、release で保持が解放される
  it.each(['streamable-http', 'sse'] as const)(
    'runs real %s discovery and raw resource requests',
    async (transport) => {
      let events: ServerResponse | undefined;
      let failPrompts = true;
      const methods: string[] = [];
      const accepts: string[] = [];
      const server = createServer(async (request, response) => {
        expect(request.headers['authorization']).toBe(
          'Bearer scoped-test-secret',
        );
        if (request.method === 'DELETE') {
          response.writeHead(503).end();
          return;
        }
        if (request.method === 'GET' && transport === 'sse') {
          accepts.push(request.headers.accept ?? '');
          if (!request.headers.accept?.includes('text/event-stream')) {
            response.writeHead(406).end();
            return;
          }
          events = response;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('event: endpoint\ndata: /messages\n\n');
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          id?: string | number;
          method: string;
        };
        methods.push(body.method);
        const result =
          body.method === 'initialize'
            ? {
                protocolVersion: '2024-11-05',
                capabilities: { resources: {} },
                serverInfo: { name: 'http-fixture', version: '1' },
              }
            : body.method === 'tools/list'
              ? { tools: [] }
              : body.method === 'resources/list'
                ? { resources: [{ uri: 'data://binary', name: 'binary' }] }
                : body.method === 'prompts/list'
                  ? failPrompts
                    ? undefined
                    : { prompts: [{ name: 'recovered' }] }
                  : body.method === 'resources/read'
                    ? { contents: [{ uri: 'data://binary', blob: 'AQID' }] }
                    : {};
        const answer = {
          jsonrpc: '2.0',
          id: body.id,
          ...(result
            ? { result }
            : {
                error: {
                  code: -32000,
                  message: 'synthetic failure scoped-test-secret',
                },
              }),
        };
        if (transport === 'sse') {
          response.writeHead(202).end();
          if (body.id !== undefined)
            events!.write(
              `event: message\ndata: ${JSON.stringify(answer)}\n\n`,
            );
        } else if (body.id === undefined) response.writeHead(202).end();
        else
          response
            .writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': 'test-session',
            })
            .end(JSON.stringify(answer));
      });
      servers.push(server);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address() as { port: number };
      const instance = runtime([
        {
          tenantId: sessionKey.tenantId,
          workspaceId: sessionKey.workspaceId,
          serverId: 'fixture',
          serverRevision: 1,
          definitionDigest,
          transport,
          url: `http://127.0.0.1:${address.port}/mcp`,
          headers: { Authorization: 'Bearer scoped-test-secret' },
        },
      ]);
      const configured = await settled(instance, configure());
      if (transport === 'sse') expect(accepts).toEqual(['text/event-stream']);
      expect(configured.error).toBeUndefined();
      expect(configured.catalog!.discovery).toEqual({
        tools: 'complete',
        resources: 'complete',
        prompts: 'failed',
      });
      expect(configured.catalog!.tools).toEqual([]);
      expect(JSON.stringify(configured)).not.toContain('scoped-test-secret');
      const discover = (operationId: string) =>
        settled(instance, {
          kind: 'mcp-discover',
          sessionKey,
          operationId,
          serverId: 'fixture',
          serverRevision: 1,
          connectionGeneration: configured.catalog!.connectionGeneration,
          grant: grant('configuration-1'),
        });
      for (const operationId of ['refresh-first', 'refresh-second']) {
        expect((await discover(operationId)).catalog).toEqual(
          configured.catalog,
        );
      }
      failPrompts = false;
      const recovered = await discover('refresh-recovered');
      expect(recovered.catalog).toMatchObject({
        connectionGeneration: configured.catalog!.connectionGeneration,
        catalogRevision: configured.catalog!.catalogRevision + 1,
        prompts: [{ name: 'recovered' }],
        discovery: { prompts: 'complete' },
      });
      expect((await discover('refresh-unchanged')).catalog).toEqual(
        recovered.catalog,
      );
      expect(methods.filter((method) => method === 'initialize')).toHaveLength(
        1,
      );
      const result = await settled(
        instance,
        invoke(recovered.catalog!, 'read-http', {
          kind: 'resource_read',
          uri: 'data://binary',
        }),
      );
      expect(result.response?.['contents']).toEqual([
        { uri: 'data://binary', blob: 'AQID' },
      ]);
      expect(
        methods.filter((method) => method === 'resources/read'),
      ).toHaveLength(1);
      expect(
        (
          await settled(instance, {
            kind: 'mcp-release',
            sessionKey,
            operationId: 'release-http',
            serverId: 'fixture',
            serverRevision: 1,
            connectionGeneration: configured.catalog!.connectionGeneration,
            grant: grant('configuration-1'),
          })
        ).response,
      ).toEqual({ released: true });
      expect(instance.hasHolds(runtimeSessionId)).toBe(false);
      events?.end();
    },
  );
});

// 【補足】publishedDefinitions()（ホストに公開する MCP 定義の一覧）について:
// - 自分の boot 時のテナント/ワークスペースの定義だけを返し、他テナント・他ワークスペースの定義は含めない
// - 返すのは serverId / リビジョン / ダイジェスト / トランスポート種別だけで、起動コマンドや環境変数（秘密）は含めない
// - 一覧取得で接続を開始しない（ドレイン検査で活動なし）
// - 別テナントを指定すると scope_conflict、受付封鎖後は closed で拒否
// 「pins」は定義の固定版（リビジョンとダイジェストで特定されるもの）、「recipes」は起動方法の詳細を指す。
it('lists only published pins for its boot Workspace without connecting or exposing recipes', () => {
  const definition = stdioDefinition();
  const instance = runtime([
    definition,
    { ...definition, tenantId: 'other-tenant', serverId: 'private-tenant' },
    {
      ...definition,
      workspaceId: 'other-workspace',
      serverId: 'private-workspace',
    },
  ]);
  const published = instance.publishedDefinitions(
    sessionKey.tenantId,
    sessionKey.workspaceId,
  );
  expect(published).toEqual([
    {
      serverId: definition.serverId,
      serverRevision: definition.serverRevision,
      definitionDigest: definition.definitionDigest,
      transport: 'stdio',
    },
  ]);
  expect(JSON.stringify(published)).not.toContain('runtime-only-secret');
  expect(instance.getDrainInspection()).toEqual({
    pendingStarts: 0,
    pendingInvocations: 0,
    hasActivity: false,
  });
  expect(() =>
    instance.publishedDefinitions('other-tenant', sessionKey.workspaceId),
  ).toThrow('managed_mcp_scope_conflict');
  instance.sealAdmission();
  expect(() =>
    instance.publishedDefinitions(sessionKey.tenantId, sessionKey.workspaceId),
  ).toThrow('managed_mcp_closed');
});

// 【補足】待機中（parked）の接続の維持管理のテスト。parked とは、ホスト側のアクション（Action）が
// MCP 呼び出しを一時停止している間、接続を開いたまま待たせている状態【推測】。再開前に
// revalidate 付きの discover で接続がまだ有効かを ping で確かめ、接続数上限に達したときは
// 他セッションの古いアイドル接続を追い出す（evict）。
describe('parked connection upkeep', () => {
  // 【補足】ping への応答パターン: alive=正常応答、expired=HTTP 404（サーバー側のセッション失効）、
  // unsupported=Method not found（ping 非対応）。
  type PingReply = 'alive' | 'expired' | 'unsupported';

  // 【補足】Streamable HTTP の偽 MCP サーバーを起動し、その定義を返す。受け取ったメソッド名を methods に記録し、
  // ping への応答は ping() の戻り値で切り替える（テスト途中で変えられるよう関数で渡す）。
  async function remoteDefinition(
    serverId: string,
    ping: () => PingReply,
    methods: string[] = [],
  ): Promise<ManagedMcpDefinition> {
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        id?: string | number;
        method: string;
      };
      if (body.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      methods.push(body.method);
      if (body.method === 'ping' && ping() === 'expired') {
        response.writeHead(404).end();
        return;
      }
      const reply =
        body.method === 'ping' && ping() === 'unsupported'
          ? { error: { code: -32601, message: 'Not supported' } }
          : {
              result:
                body.method === 'initialize'
                  ? {
                      protocolVersion: '2024-11-05',
                      capabilities: { tools: {} },
                      serverInfo: { name: 'remote', version: '1' },
                    }
                  : body.method === 'tools/list'
                    ? { tools: [] }
                    : {},
            };
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...reply }));
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as { port: number };
    return {
      tenantId: sessionKey.tenantId,
      workspaceId: sessionKey.workspaceId,
      serverId,
      serverRevision: 1,
      definitionDigest,
      transport: 'streamable-http',
      url: `http://127.0.0.1:${port}/mcp`,
    };
  }

  // 【補足】カタログに対する discover 要求を作る。revalidate が true のときだけ revalidate: true を付ける
  // （条件付きスプレッド `...(cond ? {...} : {})` で、プロパティ自体を付けたり付けなかったりする書き方）。
  const discover = (
    catalog: ManagedMcpCatalog,
    operationId: string,
    revalidate = true,
  ): ManagedMcpControl => ({
    kind: 'mcp-discover',
    sessionKey,
    operationId,
    serverId: catalog.serverId,
    serverRevision: catalog.serverRevision,
    connectionGeneration: catalog.connectionGeneration,
    ...(revalidate ? { revalidate: true as const } : {}),
    grant: grant('configuration-1'),
  });

  // 【補足】ping が正常応答、または「ping 非対応」を返す場合は接続を生きているとみなし、revalidate の discover で
  // 接続世代もカタログも一切変わらないこと、ping はちょうど 1 回送られることを検証する。
  it.each(['alive', 'unsupported'] as const)(
    'keeps a remote connection whose ping answers %s',
    async (answer) => {
      const methods: string[] = [];
      const instance = runtime([
        await remoteDefinition('fixture', () => answer, methods),
      ]);
      const { catalog } = await settled(instance, configure());
      const view = await settled(instance, discover(catalog!, 'revalidate'));
      expect(view.catalog?.connectionGeneration).toBe(
        catalog!.connectionGeneration,
      );
      // An Action-parked MCP call resumes only if every input of its model
      // tool name, catalogRevision included, comes back unchanged (S6b).
      // アクションによって待機させられた（Action-parked）MCP 呼び出しは、そのモデル向けツール名を構成する
      // すべての要素（catalogRevision を含む）が変化せずに返ってきた場合にのみ再開される（S6b）。
      expect(view.catalog).toEqual(catalog);
      expect(methods.filter((method) => method === 'ping')).toHaveLength(1);
    },
  );

  // 【補足】ping が 404（サーバー側でセッション失効）になった接続は、revalidate で managed_mcp_retiring として退役し、
  // 以後の通常の discover は binding_conflict になる。それでも release はでき、保持を解放できることを検証する。
  it('retires a remote connection whose session expired, leaving it releasable', async () => {
    let answer: PingReply = 'alive';
    const instance = runtime([await remoteDefinition('fixture', () => answer)]);
    const { catalog } = await settled(instance, configure());
    answer = 'expired';

    const view = await settled(instance, discover(catalog!, 'revalidate'));
    expect(view.error?.code).toBe('managed_mcp_retiring');
    expect(
      (await settled(instance, discover(catalog!, 'after', false))).error?.code,
    ).toBe('managed_mcp_binding_conflict');
    const release = await settled(instance, {
      kind: 'mcp-release',
      sessionKey,
      operationId: 'release-expired',
      serverId: 'fixture',
      serverRevision: 1,
      connectionGeneration: catalog!.connectionGeneration,
      grant: grant('configuration-1'),
    });
    expect(release.response).toEqual({ released: true });
  });

  // 【補足】stdio サーバー（子プロセスなので生死は直接分かる）には revalidate でも ping を送らず、
  // revalidate なしの通常の discover でも ping を送らないことを検証する。
  it('does not ping a stdio server or an ordinary discover', async () => {
    const instance = runtime();
    const { catalog } = await settled(instance, configure());
    await settled(instance, discover(catalog!, 'revalidate'));
    await settled(instance, discover(catalog!, 'plain', false));
    const methods = await readFile(path.join(directory, 'calls-1'), 'utf8');
    expect(methods).not.toContain('ping');
  });

  // 【補足】revalidate は「true」か「プロパティなし」のどちらかだけを許し、false などそれ以外の値は
  // managed_mcp_invalid で拒否することを検証する（閉じた形の要求スキーマ）。
  it('rejects a revalidate flag on any other value', async () => {
    const instance = runtime();
    const { catalog } = await settled(instance, configure());
    await expect(
      instance.control(runtimeSessionId, {
        ...discover(catalog!, 'invalid'),
        revalidate: false,
      } as unknown as ManagedMcpControl),
    ).rejects.toThrow('managed_mcp_invalid');
  });

  // 【補足】接続数上限（16）に達したときの追い出し（eviction）規則を検証する:
  // 1. 'parked' セッションが 16 接続を張る
  // 2. 直後に 'new' セッションが 17 個目を張ろうとしても connection_quota（まだアイドル期間が短い）
  // 3. Date.now を 301 秒後にずらす（アイドル 5 分超）
  // 4. 'parked' 自身が 17 個目を張ろうとしても自分の接続は追い出さないので connection_quota
  // 5. 'new' セッションなら、他セッション（parked）のアイドル接続を 1 つ追い出して接続できる
  // 6. 追い出された接続（remote-0）への discover は binding_conflict になる
  it('evicts only another Session idle connection once the quota is reached', async () => {
    const definitions = await Promise.all(
      Array.from({ length: 17 }, (_, index) =>
        remoteDefinition(`remote-${index}`, () => 'alive'),
      ),
    );
    const instance = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async () => directory,
      { version: 1, servers: definitions },
    );
    runtimes.push(instance);
    const settle = async (id: string, control: ManagedMcpControl) => {
      await instance.control(id, control);
      let view!: ManagedMcpOperationView;
      await vi.waitFor(async () => {
        view = await instance.control(id, {
          kind: 'mcp-status',
          sessionKey,
          operationId: 'lookup',
          targetOperationId: control.operationId,
        });
        expect(view.state).not.toBe('running');
      });
      return view;
    };
    const install = (id: string, index: number, operationId: string) =>
      settle(id, {
        ...configure(),
        serverId: `remote-${index}`,
        operationId,
        grant: grant(operationId),
      });
    const first = await install('parked', 0, 'parked-0');
    for (let index = 1; index < 16; index++)
      await install('parked', index, `parked-${index}`);

    expect((await install('new', 16, 'too-early')).error?.code).toBe(
      'managed_mcp_connection_quota',
    );
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 301_000);
    try {
      expect((await install('parked', 16, 'own-session')).error?.code).toBe(
        'managed_mcp_connection_quota',
      );
      expect((await install('new', 16, 'evicting')).catalog).toBeDefined();
      const evicted = await settle('parked', {
        kind: 'mcp-discover',
        sessionKey,
        operationId: 'evicted',
        serverId: 'remote-0',
        serverRevision: 1,
        connectionGeneration: first.catalog!.connectionGeneration,
        grant: grant('parked-0'),
      });
      expect(evicted.error?.code).toBe('managed_mcp_binding_conflict');
    } finally {
      vi.restoreAllMocks();
    }
  }, 30_000);
});
