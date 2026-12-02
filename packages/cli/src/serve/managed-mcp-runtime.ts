/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカー内で MCP（Model Context Protocol）
// サーバーへの接続を管理するランタイム ManagedMcpRuntime を実装する。
// - マニフェスト（QWEN_MANAGED_MCP_CONFIG のファイル）からサーバー定義を読み込み・厳格に検証する
// - ホストからの制御要求（mcp-configure / discover / invoke / release / status / cancel）を
//   「操作（Operation）」として受け付け、操作 ID で冪等化（同じ要求の再送は同じ結果を返す）する
// - 権限付与（grant）を ManagedOperationGrantGate で検証し、許可された操作だけを実行する
// - stdio / Streamable HTTP / SSE トランスポートで MCP サーバーへ接続し、ツール・リソース・
//   プロンプトの一覧（カタログ）を取得・キャッシュする
// - 接続数上限・同時実行上限・タイムアウト・ドレイン（安全な終了）を管理する
// 主な利用元: managed-context-worker.ts（生成し registerManagedMcpRoutes() で HTTP 公開）、
// managed-runtime-tool-executor.ts（invokeTool / toolStatus / cancelTool / ドレイン検査）、
// managed-extension-manifests.ts（resolvePinnedDefinitions）。

import { managedExtensionEnvironment } from './managed-extension-environment.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolResultSchema,
  ReadResourceResultSchema,
  GetPromptResultSchema,
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListPromptsResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ManagedOperationGrantGate } from '@qwen-code/qwen-code-core/managed-runtime/managed-operation-grant-gate.js';
import { parseOperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  MANAGED_MCP_MAX_CONNECTIONS,
  type ManagedMcpCatalog,
  type ManagedMcpConfigure,
  type ManagedMcpControl,
  type ManagedMcpInvoke,
  type ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { launchManagedStdio } from './managed-stdio-supervisor.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { ManagedExtensionStdioTransport } from './managed-extension-stdio.js';

// 【補足】マニフェストに記載された 1 つの MCP サーバー定義。
// (tenantId, workspaceId, serverId, serverRevision) で一意。definitionDigest は定義内容の
// sha256（16進64桁）で、ホストが「どの定義で接続するか」をピン留めするのに使う。
// transport が 'stdio' なら command/args/env、'streamable-http'/'sse' なら url/headers を使う。
export interface ManagedMcpDefinition {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly serverId: string;
  readonly serverRevision: number;
  readonly definitionDigest: string;
  readonly transport: 'stdio' | 'streamable-http' | 'sse';
  readonly command?: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
}

export interface ManagedMcpManifest {
  readonly version: 1;
  readonly servers: readonly ManagedMcpDefinition[];
}

// 【補足】1 本の MCP 接続の内部状態。
// - pending: 応答待ちの invoke 操作（JSON-RPC の id = operationId で引く）
// - drained: pending が空になったとき呼ぶコールバック群（mcp-release の待機用）
// - closeDone: client.onclose で解決される Promise（クローズ完了の確認）
// - generation: 接続ごとに単調増加する世代番号。古い接続への誤送信を防ぐ
// - catalogChanges: サーバーからの list_changed 通知の受信回数（カタログ鮮度判定用）
// - retiring: 引退予定（新規利用不可、pending が捌けたら閉じる）
// - catalogWork: カタログ取得を直列化するための Promise チェーン
interface Connection {
  readonly runtimeSessionId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly definition: ManagedMcpDefinition;
  readonly client: Client;
  readonly transport: Transport;
  readonly pending: Map<string, Operation>;
  readonly drained: Set<() => void>;
  readonly closeDone: Promise<void>;
  readonly configRevision: number;
  readonly configurationOperationId: string;
  readonly generation: number;
  readonly catalogChanges: Record<'tools' | 'resources' | 'prompts', number>;
  lastUsedAt: number;
  retiring: boolean;
  closed: boolean;
  catalog?: ManagedMcpCatalog;
  catalogWork?: Promise<void>;
  closing?: Promise<void>;
}

// 【補足】ホストから受け付けた 1 つの操作。fingerprint は grant を除いた要求内容の
// sha256 で、同じ operationId で異なる内容が来たら衝突として拒否するために使う。
// view はホストへ返す現在の状態（running / settled / outcome_unknown）。
// done/resolve は「決着（settle）したら解決される Promise」とその解決関数
// （Java の CompletableFuture と complete() の組に相当）。
interface Operation {
  readonly fingerprint: string;
  readonly runtimeSessionId: string;
  readonly control: ManagedMcpControl;
  view: ManagedMcpOperationView;
  connection?: Connection;
  awaitingReply?: boolean;
  done: Promise<void>;
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

// 【補足】機械可読なエラーコード（'managed_mcp_*'）を持つ例外。managed-mcp-routes.ts が
// code をそのまま JSON 応答に載せる。`constructor(readonly code: string)` は
// パラメータプロパティ構文で、フィールド宣言と代入を兼ねる。
export class ManagedMcpError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// 【補足】各種上限値:
// MAX_INFLIGHT=応答待ち invoke の全体上限、MAX_MANIFEST_BYTES=マニフェストファイル上限、
// MAX_RESULT_BYTES=1 回の結果サイズ上限、MAX_CATALOG_CATEGORY_BYTES/PAGES=カタログ 1 種類あたりの
// サイズ/ページ数上限、TIMEOUT_MS=接続・一覧取得・release 待ちの時間上限、
// REVALIDATE_TIMEOUT_MS=ping による生存確認の上限、REQUEST_TIMEOUT_MS=invoke の既定タイムアウト。
const MAX_INFLIGHT = 32;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 60 * 1024;
const MAX_CATALOG_CATEGORY_BYTES = 16 * 1024;
const MAX_CATALOG_PAGES = 64;
const TIMEOUT_MS = 25_000;
const REVALIDATE_TIMEOUT_MS = 5_000;
// One grant lease: a connection idle this long has no live writer relying on it.
// grant のリース 1 回分: これだけ使われていない接続には、それに依存する生きた書き手はいない。
// 【補足】接続数上限に達したとき、この時間以上アイドルな接続を追い出し（evict）対象にする（quotaVictim()）。
const EVICTION_IDLE_MS = 300_000;
const REQUEST_TIMEOUT_MS = 600_000;
// 【補足】テナント ID・サーバー ID・操作 ID などに許す文字種と長さ。
const identifier = /^[A-Za-z0-9._:-]{1,128}$/u;

// 【補足】以下の小さなヘルパー群は、外部入力（unknown）を検証するための部品。
// object(): プレーンオブジェクトであることを確認、closed(): 許可外のキーがあれば拒否、
// positive(): 正の安全な整数か、strings(): 値がすべて文字列の辞書か。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedMcpError('managed_mcp_invalid');
  return value as Record<string, unknown>;
}

function closed(
  value: Record<string, unknown>,
  fields: readonly string[],
): void {
  if (Object.keys(value).some((key) => !fields.includes(key)))
    throw new ManagedMcpError('managed_mcp_invalid');
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function strings(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === 'string')
  );
}

// 【補足】scope()/bindingKey() は複合キーを NUL 文字（\0）区切りの文字列にする。
// identifier の正規表現で \0 を含まないことが保証されるので、区切りが曖昧にならない。
function scope(key: ManagedSessionKey): string {
  return `${key.tenantId}\0${key.workspaceId}\0${key.sessionId}`;
}

function bindingKey(
  runtimeSessionId: string,
  serverId: string,
  revision: number,
  generation: number,
): string {
  return `${runtimeSessionId}\0${serverId}\0${revision}\0${generation}`;
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 【補足】ホストから届いた制御要求（unknown）を ManagedMcpControl 型に検証・変換する。
// kind ごとに許可されるキー集合が厳密に決まっており、1 つでも余分/不正なら
// managed_mcp_invalid を投げる。手順:
//   1. sessionKey（tenantId/workspaceId/sessionId）と operationId を検証
//   2. mcp-status / mcp-cancel は targetOperationId のみ追加で持つ（grant 不要）
//   3. それ以外は serverId/serverRevision/grant 必須。configure は configRevision と
//      definitionDigest、invoke は接続世代・カタログ版数・request、discover は revalidate 等
//   4. 最後に grant を parseOperationGrant() で検証（失敗は managed_mcp_grant_invalid）
// structuredClone で深いコピーを返し、呼び出し元の入力オブジェクトと切り離す。
export function parseManagedMcpControl(value: unknown): ManagedMcpControl {
  const control = object(value);
  const key = object(control['sessionKey']);
  closed(key, ['tenantId', 'workspaceId', 'sessionId']);
  if (
    ['tenantId', 'workspaceId', 'sessionId'].some(
      (name) =>
        typeof key[name] !== 'string' || !identifier.test(key[name] as string),
    ) ||
    typeof control['operationId'] !== 'string' ||
    !identifier.test(control['operationId'])
  )
    throw new ManagedMcpError('managed_mcp_invalid');
  const base = ['kind', 'sessionKey', 'operationId'];
  if (control['kind'] === 'mcp-status' || control['kind'] === 'mcp-cancel') {
    closed(control, [...base, 'targetOperationId']);
    if (
      typeof control['targetOperationId'] !== 'string' ||
      !identifier.test(control['targetOperationId'])
    )
      throw new ManagedMcpError('managed_mcp_invalid');
    return structuredClone(control) as unknown as ManagedMcpControl;
  }
  if (
    !['mcp-configure', 'mcp-discover', 'mcp-invoke', 'mcp-release'].includes(
      String(control['kind']),
    ) ||
    typeof control['serverId'] !== 'string' ||
    !identifier.test(control['serverId']) ||
    !positive(control['serverRevision'])
  )
    throw new ManagedMcpError('managed_mcp_invalid');
  const server = [...base, 'serverId', 'serverRevision', 'grant'];
  if (control['kind'] === 'mcp-configure') {
    closed(control, [...server, 'configRevision', 'definitionDigest']);
    if (
      !positive(control['configRevision']) ||
      typeof control['definitionDigest'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(control['definitionDigest'])
    )
      throw new ManagedMcpError('managed_mcp_invalid');
  } else {
    if (!positive(control['connectionGeneration']))
      throw new ManagedMcpError('managed_mcp_invalid');
    if (control['kind'] === 'mcp-invoke') {
      closed(control, [
        ...server,
        'configRevision',
        'connectionGeneration',
        'catalogRevision',
        'request',
      ]);
      if (
        !positive(control['configRevision']) ||
        !positive(control['catalogRevision'])
      )
        throw new ManagedMcpError('managed_mcp_invalid');
      const request = object(control['request']);
      if (request['kind'] === 'resource_read') {
        closed(request, ['kind', 'uri']);
        if (typeof request['uri'] !== 'string' || request['uri'].length === 0)
          throw new ManagedMcpError('managed_mcp_invalid');
      } else if (
        request['kind'] === 'tool_call' ||
        request['kind'] === 'prompt_get'
      ) {
        closed(request, ['kind', 'name', 'arguments']);
        if (typeof request['name'] !== 'string' || request['name'].length === 0)
          throw new ManagedMcpError('managed_mcp_invalid');
        object(request['arguments']);
        if (request['kind'] === 'prompt_get' && !strings(request['arguments']))
          throw new ManagedMcpError('managed_mcp_invalid');
      } else throw new ManagedMcpError('managed_mcp_invalid');
    } else if (control['kind'] === 'mcp-discover') {
      closed(control, [...server, 'connectionGeneration', 'revalidate']);
      if (control['revalidate'] !== undefined && control['revalidate'] !== true)
        throw new ManagedMcpError('managed_mcp_invalid');
    } else closed(control, [...server, 'connectionGeneration']);
  }
  try {
    parseOperationGrant(control['grant']);
  } catch {
    throw new ManagedMcpError('managed_mcp_grant_invalid');
  }
  return structuredClone(control) as unknown as ManagedMcpControl;
}

// 【補足】マニフェストファイルを同期的に読み込んで検証する。ファイル未指定なら空。
// 呼び出し元: managed-context-worker.ts（環境変数 QWEN_MANAGED_MCP_CONFIG のパス）。
// ManagedMcpError 以外の例外（ENOENT や JSON 構文エラー等）はすべて manifest_invalid にまとめる。
export function loadManagedMcpManifest(
  file: string | undefined,
): ManagedMcpManifest {
  if (!file) return { version: 1, servers: [] };
  try {
    const bytes = readFileSync(file);
    if (bytes.length > MAX_MANIFEST_BYTES)
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    return parseManifest(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    throw error instanceof ManagedMcpError
      ? error
      : new ManagedMcpError('managed_mcp_manifest_invalid');
  }
}

// 【補足】マニフェストの厳格な検証。主なチェック:
// - 定義の (tenant, workspace, server, revision) 重複は definition_conflict
// - timeoutMs は REQUEST_TIMEOUT_MS（10 分）以下
// - stdio: command 必須、url/headers 禁止、引数・環境変数に NUL 文字禁止（プロセス起動の安全性）
// - HTTP 系: url 必須、command/args/env 禁止、http(s) のみ、URL への資格情報埋め込み禁止
// - それ以外の transport は transport_unsupported
function parseManifest(value: unknown): ManagedMcpManifest {
  const manifest = object(value);
  closed(manifest, ['version', 'servers']);
  if (manifest['version'] !== 1 || !Array.isArray(manifest['servers']))
    throw new ManagedMcpError('managed_mcp_manifest_invalid');
  const keys = new Set<string>();
  for (const item of manifest['servers']) {
    const definition = object(item);
    closed(definition, [
      'tenantId',
      'workspaceId',
      'serverId',
      'serverRevision',
      'definitionDigest',
      'transport',
      'command',
      'args',
      'env',
      'url',
      'headers',
      'timeoutMs',
    ]);
    if (
      ['tenantId', 'workspaceId', 'serverId'].some(
        (key) =>
          typeof definition[key] !== 'string' ||
          !identifier.test(definition[key] as string),
      ) ||
      !positive(definition['serverRevision']) ||
      typeof definition['definitionDigest'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(definition['definitionDigest'])
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    if (
      definition['timeoutMs'] !== undefined &&
      (!positive(definition['timeoutMs']) ||
        Number(definition['timeoutMs']) > REQUEST_TIMEOUT_MS)
    )
      throw new ManagedMcpError('managed_mcp_manifest_invalid');
    const id = `${definition['tenantId']}\0${definition['workspaceId']}\0${definition['serverId']}\0${definition['serverRevision']}`;
    if (keys.has(id))
      throw new ManagedMcpError('managed_mcp_definition_conflict');
    keys.add(id);
    if (definition['transport'] === 'stdio') {
      if (
        typeof definition['command'] !== 'string' ||
        !definition['command'] ||
        definition['command'].includes('\0') ||
        definition['url'] !== undefined ||
        definition['headers'] !== undefined ||
        (definition['args'] !== undefined &&
          (!Array.isArray(definition['args']) ||
            !definition['args'].every(
              (arg) => typeof arg === 'string' && !arg.includes('\0'),
            ))) ||
        (definition['env'] !== undefined &&
          (!strings(definition['env']) ||
            Object.entries(definition['env']).some(
              ([key, value]) => key.includes('\0') || value.includes('\0'),
            )))
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
    } else if (
      definition['transport'] === 'streamable-http' ||
      definition['transport'] === 'sse'
    ) {
      if (
        typeof definition['url'] !== 'string' ||
        definition['command'] !== undefined ||
        definition['args'] !== undefined ||
        definition['env'] !== undefined ||
        (definition['headers'] !== undefined && !strings(definition['headers']))
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
      const url = new URL(definition['url']);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw new ManagedMcpError('managed_mcp_manifest_invalid');
    } else throw new ManagedMcpError('managed_mcp_transport_unsupported');
  }
  return structuredClone(manifest) as unknown as ManagedMcpManifest;
}

// 【補足】ワーカー 1 つ（＝ 1 ワークスペース）に 1 インスタンス作られる MCP ランタイム。
// 主な状態:
// - definitions: ワークスペース共通のマニフェスト定義
// - sessionDefinitions: セッション固有の定義（拡張機能が持ち込む MCP サーバー等）
// - connections: bindingKey(セッション, サーバー, 版, 世代) → 接続
// - operations: scope(sessionKey)\0operationId → 操作（冪等化と状態照会用）
// - gates: grant（操作許可）の検証器
// - fileHistorySessions: ファイル履歴操作中のセッション（その間は新規 MCP 操作を拒否）
// - admissionSealed: ドレイン開始後は release 以外を受け付けない
// - pendingStarts / extensionPendingStarts: ディレクトリ解決中（起動準備中）の操作数
export class ManagedMcpRuntime {
  private readonly definitions: ManagedMcpManifest;
  private readonly sessionDefinitions = new Map<string, ManagedMcpManifest>();
  private readonly connections = new Map<string, Connection>();
  private readonly operations = new Map<string, Operation>();
  private readonly gates = new ManagedOperationGrantGate();
  private readonly fileHistorySessions = new Set<string>();
  private generation = 0;
  private closing = false;
  private admissionSealed = false;
  private grantInstalled = false;
  private readonly pendingStarts = new Map<string, number>();
  private readonly extensionPendingStarts = new Map<string, number>();

  // 【補足】sessionDirectory は「このセッションが今 MCP を起動してよい作業ディレクトリ」を
  // 返すコールバック。undefined なら起動不可（未アクティベート・ドレイン中など）。
  // managed-context-worker.ts がマウント状態やアクティベーション状態を見て実装している。
  constructor(
    private readonly workspace: {
      tenantId: string;
      workspaceId: string;
      workspaceGeneration: string;
    },
    private readonly sessionDirectory: (
      runtimeSessionId: string,
    ) => Promise<string | undefined>,
    manifest: ManagedMcpManifest,
    private readonly extensionProcesses?: ManagedExtensionProcessOwners,
  ) {
    this.definitions = parseManifest(manifest);
  }

  // 【補足】(serverId, revision, digest) のピン指定から定義を引き当てる。1 つでも
  // 見つからなければ definition_unavailable。呼び出し元: managed-extension-manifests.ts。
  resolvePinnedDefinitions(
    pins: ReadonlyArray<{
      serverId: string;
      serverRevision: number;
      definitionDigest: string;
    }>,
  ): readonly ManagedMcpDefinition[] {
    const available = [
      ...this.definitions.servers,
      ...[...this.sessionDefinitions.values()].flatMap(
        (manifest) => manifest.servers,
      ),
    ];
    return pins.map((pin) => {
      const found = available.find(
        (entry) =>
          entry.serverId === pin.serverId &&
          entry.serverRevision === pin.serverRevision &&
          entry.definitionDigest === pin.definitionDigest,
      );
      if (!found)
        throw new ManagedMcpError('managed_mcp_definition_unavailable');
      return structuredClone(found);
    });
  }

  // 【補足】セッション固有の定義を差し替える。応答待ちのある接続や、新しい定義と一致しない
  // 開いた接続が残っている場合は session_busy（先にドレインが必要）。
  // 他テナント/ワークスペースの定義が混じっていれば scope_conflict。
  installSessionDefinitions(
    runtimeSessionId: string,
    manifest: ManagedMcpManifest,
  ): void {
    const parsed = parseManifest(manifest);
    if (
      [...this.connections.values()].some(
        (entry) =>
          entry.sessionKey.sessionId === runtimeSessionId &&
          (entry.pending.size > 0 ||
            (!entry.closed && !this.matchesDefinition(entry, parsed))),
      ) ||
      this.hasExtensionPendingOperations(runtimeSessionId)
    )
      throw new ManagedMcpError('managed_mcp_session_busy');
    if (
      parsed.servers.some(
        (entry) =>
          entry.tenantId !== this.workspace.tenantId ||
          entry.workspaceId !== this.workspace.workspaceId,
      )
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
    this.sessionDefinitions.set(runtimeSessionId, parsed);
  }

  hasExtensionPendingOperations(sessionId: string): boolean {
    return (
      this.extensionPendingStarts.has(sessionId) ||
      [...this.operations.values()].some(
        (entry) =>
          entry.control.sessionKey.sessionId === sessionId &&
          entry.view.state !== 'settled',
      )
    );
  }

  hasUnsettledExtensionOperations(): boolean {
    return (
      this.pendingStarts.size > 0 ||
      [...this.operations.values()].some(
        (entry) => entry.view.state !== 'settled',
      )
    );
  }

  matchingSessionDefinition(
    sessionId: string,
    serverId: string,
    digest: string,
  ): ManagedMcpDefinition | undefined {
    return this.sessionDefinitions
      .get(sessionId)
      ?.servers.find(
        (entry) =>
          entry.serverId === serverId && entry.definitionDigest === digest,
      );
  }

  private matchesDefinition(
    connection: Connection,
    manifest: ManagedMcpManifest,
  ): boolean {
    return (
      !connection.retiring &&
      manifest.servers.some(
        (entry) =>
          entry.serverId === connection.definition.serverId &&
          entry.serverRevision === connection.definition.serverRevision &&
          entry.definitionDigest === connection.definition.definitionDigest,
      )
    );
  }

  // 【補足】新しいマニフェストでも引き続き使える（定義が一致する）接続のうち、拡張機能の
  // プロセス所有者 ID を持つものを返す。拡張機能の更新時に、残すべきプロセスを判別する用途【推測】。
  retainedExtensionOwnerIds(
    sessionId: string,
    manifest: ManagedMcpManifest,
  ): ReadonlySet<string> {
    return new Set(
      [...this.connections.values()]
        .filter(
          (entry) =>
            entry.sessionKey.sessionId === sessionId &&
            !entry.closed &&
            this.matchesDefinition(entry, manifest),
        )
        .flatMap((entry) =>
          entry.transport instanceof ManagedExtensionStdioTransport &&
          entry.transport.processOwnerId
            ? [entry.transport.processOwnerId]
            : [],
        ),
    );
  }

  // 【補足】セッションの接続のうち、next（新定義）と一致しないもの（next 省略時は全部）を閉じる。
  // 未決着の操作があるか、閉じ切れなかった接続が残れば drain_unknown（結果不明）を投げる。
  async drainExtensionSession(
    sessionId: string,
    next?: ManagedMcpManifest,
  ): Promise<void> {
    if (this.hasExtensionPendingOperations(sessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
    await Promise.all(
      [...this.connections.values()]
        .filter(
          (entry) =>
            entry.sessionKey.sessionId === sessionId &&
            (!next || !this.matchesDefinition(entry, next)),
        )
        .map((entry) => this.closeConnection(entry)),
    );
    if (
      [...this.connections.values()].some(
        (entry) =>
          entry.sessionKey.sessionId === sessionId &&
          (!next || !this.matchesDefinition(entry, next)) &&
          (!entry.closed || entry.pending.size),
      )
    )
      throw new ManagedMcpError('managed_mcp_drain_unknown');
  }

  // 【補足】ランタイムセッションの全接続を閉じる。managed-mcp-routes.ts の reclaim ルート
  // （ブローカーがアイドルな所有者の接続を回収する）から呼ばれる。処理中の作業があれば拒否。
  async drainSession(runtimeSessionId: string): Promise<void> {
    if (this.hasPendingWork(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
    await Promise.all(
      [...this.connections.values()]
        .filter((entry) => entry.runtimeSessionId === runtimeSessionId)
        .map((entry) => this.closeConnection(entry)),
    );
    if (this.hasHolds(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_drain_unknown');
  }

  // 【補足】新規受付を封鎖する（以後は mcp-release のみ可）。ワーカーの引退（ドレイン）時に
  // managed-runtime-tool-executor.ts の sealAdmission() から呼ばれる。
  sealAdmission(): void {
    this.admissionSealed = true;
  }

  // 【補足】ワークスペース共通定義の公開用サマリー（接続情報や秘密を含む env/headers は除外）。
  // managed-mcp-routes.ts の definitions ルートが返す。
  publishedDefinitions(
    tenantId: string,
    workspaceId: string,
  ): ReadonlyArray<{
    serverId: string;
    serverRevision: number;
    definitionDigest: string;
    transport: ManagedMcpDefinition['transport'];
  }> {
    if (
      tenantId !== this.workspace.tenantId ||
      workspaceId !== this.workspace.workspaceId
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
    if (this.closing || this.admissionSealed)
      throw new ManagedMcpError('managed_mcp_closed');
    return this.definitions.servers
      .filter(
        (server) =>
          server.tenantId === this.workspace.tenantId &&
          server.workspaceId === this.workspace.workspaceId,
      )
      .map(({ serverId, serverRevision, definitionDigest, transport }) => ({
        serverId,
        serverRevision,
        definitionDigest,
        transport,
      }));
  }

  // 【補足】ドレイン可否の判断材料（起動準備中の数・実行中の呼び出し数・何らかの活動の有無）を返す。
  // managed-runtime-tool-executor.ts がワーカー引退の判定に使う。
  getDrainInspection(): {
    pendingStarts: number;
    pendingInvocations: number;
    hasActivity: boolean;
  } {
    return {
      pendingStarts: [...this.pendingStarts.values()].reduce(
        (total, count) => total + count,
        0,
      ),
      pendingInvocations: [...this.operations.values()].filter(
        (operation) =>
          operation.view.state === 'running' ||
          operation.connection?.pending.has(operation.control.operationId),
      ).length,
      hasActivity:
        this.grantInstalled ||
        this.operations.size > 0 ||
        this.connections.size > 0,
    };
  }

  private assertAdmission(control: ManagedMcpControl): void {
    if (this.admissionSealed && control.kind !== 'mcp-release')
      throw new ManagedMcpError('managed_mcp_closed');
  }

  // 【補足】制御要求の入口。HTTP ルート（managed-mcp-routes.ts）と invokeTool() から呼ばれる。
  // 処理の流れ:
  //   1. 要求を検証し、スコープ（テナント/ワークスペース）を確認
  //   2. tool_call はツール実行経路（allowTool=true の invokeTool）からのみ許可
  //   3. status/cancel は既存操作の view を返すだけ（キャンセルも状態観察のみ。下記コメント参照）
  //   4. 同じ operationId の既存操作があれば、内容（fingerprint）一致なら既存 view を返す（冪等）
  //   5. grant を検証・インストールし、ゲートが許可するか確認
  //   6. sessionDirectory() で作業ディレクトリを非同期に解決（この間 pendingStarts を加算）
  //   7. 解決中に同一要求が先に登録されていれば再帰呼び出しで既存操作として扱う
  //   8. 操作を登録し、invoke なら invoke()、それ以外は configureOrMaintain() を非同期実行
  // 戻り値は登録直後の view（多くは state: 'running'）。結果はホストが status で後から照会する。
  async control(
    runtimeSessionId: string,
    value: unknown,
    allowTool = false,
  ): Promise<ManagedMcpOperationView> {
    const control = parseManagedMcpControl(value);
    this.assertScope(control.sessionKey);
    if (
      control.kind === 'mcp-invoke' &&
      control.request.kind === 'tool_call' &&
      !allowTool
    )
      throw new ManagedMcpError('managed_mcp_tool_requires_execution');
    if (control.kind === 'mcp-status' || control.kind === 'mcp-cancel') {
      const existing = this.operations.get(
        `${scope(control.sessionKey)}\0${control.targetOperationId}`,
      );
      if (!existing || existing.runtimeSessionId !== runtimeSessionId)
        return {
          operationId: control.targetOperationId,
          state: 'outcome_unknown',
        };
      // SDK servers suppress replies after native cancellation. Keep observing
      // the original request so cancellation cannot destroy settlement evidence.
      // SDK 製のサーバーは、ネイティブのキャンセル後は応答を返さなくなる。キャンセルによって
      // 決着の証拠が失われないよう、元のリクエストの観察を続ける。
      // 【補足】つまり mcp-cancel は実際にはサーバーへキャンセル通知を送らず、現在の状態を返すだけ。
      return structuredClone(existing.view);
    }
    if (!('grant' in control)) throw new ManagedMcpError('managed_mcp_invalid');
    const key = `${scope(control.sessionKey)}\0${control.operationId}`;
    // 【補足】分割代入（destructuring）で grant を除いた残り（rest）を effect に取り出す。
    // grant は再送時に更新されうるので、内容同一性の判定（fingerprint）から外している【推測】。
    const { grant: _grant, ...effect } = control;
    const content = fingerprint(effect);
    const existing = this.operations.get(key);
    if (existing) {
      if (
        existing.runtimeSessionId !== runtimeSessionId ||
        existing.fingerprint !== content
      )
        throw new ManagedMcpError('managed_mcp_operation_conflict');
      return structuredClone(existing.view);
    }
    if (this.fileHistorySessions.has(runtimeSessionId))
      throw new ManagedMcpError('managed_mcp_file_history_active');
    if (this.closing) throw new ManagedMcpError('managed_mcp_closed');
    this.assertAdmission(control);
    // 【補足】'mcp-configure' → 'configure' のように接頭辞 'mcp-' を除いたフェーズ名。
    const phase = control.kind.slice(4);
    const grant = parseOperationGrant(control.grant);
    // 【補足】grant の妥当性: configure と非ツール invoke は grant が当該操作専用であること、
    // セッション・ワークスペース世代が一致すること、ドメインが操作種別
    // （非ツール invoke は mcp_operation、それ以外は mcp_configuration）と一致すること。
    if (
      ((control.kind === 'mcp-configure' ||
        (control.kind === 'mcp-invoke' &&
          control.request.kind !== 'tool_call')) &&
        grant.operationId !== control.operationId) ||
      scope(grant.sessionKey) !== scope(control.sessionKey) ||
      grant.workspaceGeneration !== this.workspace.workspaceGeneration ||
      grant.domain !==
        (control.kind === 'mcp-invoke' && control.request.kind !== 'tool_call'
          ? 'mcp_operation'
          : 'mcp_configuration')
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    try {
      this.gates.install(grant);
      this.grantInstalled = true;
    } catch {
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    }
    if (
      !this.gates.admits(
        control.sessionKey,
        grant.operationId,
        phase,
        Date.now(),
      )
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    let directory: string | undefined;
    if (control.kind !== 'mcp-release') {
      this.extensionPendingStarts.set(
        control.sessionKey.sessionId,
        (this.extensionPendingStarts.get(control.sessionKey.sessionId) ?? 0) +
          1,
      );
      this.pendingStarts.set(
        runtimeSessionId,
        (this.pendingStarts.get(runtimeSessionId) ?? 0) + 1,
      );
      try {
        directory = await this.sessionDirectory(runtimeSessionId);
      } finally {
        const scopeRemaining =
          this.extensionPendingStarts.get(control.sessionKey.sessionId)! - 1;
        if (scopeRemaining)
          this.extensionPendingStarts.set(
            control.sessionKey.sessionId,
            scopeRemaining,
          );
        else this.extensionPendingStarts.delete(control.sessionKey.sessionId);
        const remaining = this.pendingStarts.get(runtimeSessionId)! - 1;
        if (remaining) this.pendingStarts.set(runtimeSessionId, remaining);
        else this.pendingStarts.delete(runtimeSessionId);
      }
    }
    if (!directory && control.kind !== 'mcp-release')
      throw new ManagedMcpError('managed_mcp_session_unavailable');
    // Another identical request may have entered while its directory was checked.
    // ディレクトリを確認している間（await 中）に、同一の別リクエストが先に登録された可能性がある。
    if (this.operations.has(key))
      return this.control(runtimeSessionId, control, allowTool);
    this.assertAdmission(control);
    if (
      this.closing ||
      !this.gates.admits(
        control.sessionKey,
        grant.operationId,
        phase,
        Date.now(),
      )
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    // 【補足】外部から解決できる Promise（deferred パターン）を作る。settled()/unknown() で resolve される。
    let resolve: () => void = () => undefined;
    const done = new Promise<void>((complete) => {
      resolve = complete;
    });
    const operation: Operation = {
      fingerprint: content,
      runtimeSessionId,
      control,
      view: { operationId: control.operationId, state: 'running' },
      done,
      resolve,
    };
    this.operations.set(key, operation);
    if (control.kind === 'mcp-invoke') {
      this.invoke(operation, control);
    } else {
      void this.configureOrMaintain(operation, directory).catch(
        (error: unknown) => {
          this.settled(operation, {
            error: {
              code:
                error instanceof ManagedMcpError
                  ? error.code
                  : 'managed_mcp_connection_failed',
            },
          });
        },
      );
    }
    return structuredClone(operation.view);
  }

  // 【補足】MCP ツール呼び出し（tool_call）専用の入口。control() で登録した後、決着まで待って
  // 最終 view を返す（同期的なツール実行結果として扱うため）。
  // 呼び出し元: managed-runtime-tool-executor.ts（モデルのツール呼び出し実行時）。
  async invokeTool(
    runtimeSessionId: string,
    input: unknown,
  ): Promise<ManagedMcpOperationView> {
    const control = parseManagedMcpControl(input);
    if (control.kind !== 'mcp-invoke' || control.request.kind !== 'tool_call')
      throw new ManagedMcpError('managed_mcp_invalid');
    await this.control(runtimeSessionId, control, true);
    const operation = this.operations.get(
      `${scope(control.sessionKey)}\0${control.operationId}`,
    )!;
    await operation.done;
    return structuredClone(operation.view);
  }

  // 【補足】hasHolds: 開いた接続、または応答待ちを抱える接続があるか。
  // hasPendingWork: 起動準備中・未決着の操作・応答待ちのいずれかがあるか。
  hasHolds(runtimeSessionId: string): boolean {
    return [...this.connections.values()].some(
      (entry) =>
        entry.runtimeSessionId === runtimeSessionId &&
        (!entry.closed || entry.pending.size > 0),
    );
  }

  hasPendingWork(runtimeSessionId: string): boolean {
    return (
      this.pendingStarts.has(runtimeSessionId) ||
      [...this.operations.values()].some(
        (operation) =>
          operation.runtimeSessionId === runtimeSessionId &&
          operation.view.state !== 'settled',
      ) ||
      [...this.connections.values()].some(
        (connection) =>
          connection.runtimeSessionId === runtimeSessionId &&
          connection.pending.size > 0,
      )
    );
  }

  // 【補足】ファイル履歴（巻き戻し等）処理中フラグ。処理中は control() が新規操作を
  // file_history_active で拒否し、ファイル状態の競合を避ける。
  setFileHistoryActive(runtimeSessionId: string, active: boolean): void {
    if (active) this.fileHistorySessions.add(runtimeSessionId);
    else this.fileHistorySessions.delete(runtimeSessionId);
  }

  toolStatus(
    runtimeSessionId: string,
    input: unknown,
  ): ManagedMcpOperationView {
    const control = parseManagedMcpControl(input);
    const operation = this.operations.get(
      `${scope(control.sessionKey)}\0${control.operationId}`,
    );
    return operation?.runtimeSessionId === runtimeSessionId
      ? structuredClone(operation.view)
      : { operationId: control.operationId, state: 'outcome_unknown' };
  }

  // 【補足】ツール呼び出しのキャンセル要求。control() に mcp-cancel を投げるが、上記の通り
  // 実際の中断は行わず、結果は toolStatus() で観察する（戻り値の Promise は待たない: void）。
  cancelTool(runtimeSessionId: string, input: unknown): void {
    const control = parseManagedMcpControl(input);
    void this.control(runtimeSessionId, {
      kind: 'mcp-cancel',
      sessionKey: control.sessionKey,
      operationId: control.operationId,
      targetOperationId: control.operationId,
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(
      [...this.connections.values()].map((entry) =>
        this.closeConnection(entry),
      ),
    );
  }

  private assertScope(key: ManagedSessionKey): void {
    if (
      key.tenantId !== this.workspace.tenantId ||
      key.workspaceId !== this.workspace.workspaceId
    )
      throw new ManagedMcpError('managed_mcp_scope_conflict');
  }

  // 【補足】configure 以外の操作が対象とする既存接続を引き当てる。接続が無い・閉じている
  // （release 以外）・セッション不一致・世代不一致なら binding_conflict。
  // grant が接続を構成した configure の操作 ID と一致しなければ grant_invalid。
  // `Exclude<U, T>` はユニオン型 U から T を除いた型。
  private connection(
    operation: Operation,
    control: Exclude<ManagedMcpControl, ManagedMcpConfigure>,
  ): Connection {
    if (!('serverId' in control) || !('connectionGeneration' in control))
      throw new ManagedMcpError('managed_mcp_invalid');
    const connection = this.connections.get(
      bindingKey(
        operation.runtimeSessionId,
        control.serverId,
        control.serverRevision,
        control.connectionGeneration,
      ),
    );
    if (
      !connection ||
      (connection.closed && control.kind !== 'mcp-release') ||
      scope(connection.sessionKey) !== scope(control.sessionKey) ||
      !('connectionGeneration' in control) ||
      connection.generation !== control.connectionGeneration
    )
      throw new ManagedMcpError('managed_mcp_binding_conflict');
    if (
      'grant' in control &&
      (control.kind !== 'mcp-invoke' || control.request.kind === 'tool_call') &&
      control.grant.operationId !== connection.configurationOperationId
    )
      throw new ManagedMcpError('managed_mcp_grant_invalid');
    connection.lastUsedAt = Date.now();
    return connection;
  }

  // Synchronous so that a configure under quota registers its connection
  // before any concurrent configure can pass the same check.
  // 同期関数にしているのは、上限内の configure が接続を登録し終える前に、並行する別の
  // configure が同じチェックを通過してしまうのを防ぐため。
  // 【補足】JS はシングルスレッドなので、await を挟まない区間は他の処理に割り込まれない。
  // 上限到達時は「他セッションの・応答待ちが無い・EVICTION_IDLE_MS 以上アイドル」な接続のうち
  // 最も古いものを追い出し対象として返す。無ければ connection_quota を投げる。
  private quotaVictim(runtimeSessionId: string): Connection | undefined {
    const live = [...this.connections.values()].filter(
      (entry) => !entry.closed,
    );
    if (live.length < MANAGED_MCP_MAX_CONNECTIONS) return undefined;
    const idleBefore = Date.now() - EVICTION_IDLE_MS;
    const victim = live
      .filter(
        (entry) =>
          entry.runtimeSessionId !== runtimeSessionId &&
          entry.pending.size === 0 &&
          entry.lastUsedAt <= idleBefore,
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim) throw new ManagedMcpError('managed_mcp_connection_quota');
    return victim;
  }

  // Stdio needs no probe: a dead process has already closed its connection.
  // stdio は生存確認不要: プロセスが死んでいれば接続は既に閉じている。
  // 【補足】HTTP 系は ping で確認し、失敗したら接続を引退させて retiring を投げる。
  // ping 未実装（JSON-RPC の -32601 Method not found）は生存とみなす。
  private async revalidate(connection: Connection): Promise<void> {
    if (connection.definition.transport === 'stdio') return;
    try {
      await connection.client.ping({ timeout: REVALIDATE_TIMEOUT_MS });
    } catch (error) {
      if (objectOrUndefined(error)?.['code'] === -32601) return;
      connection.retiring = true;
      if (connection.pending.size === 0)
        await this.closeConnection(connection).catch(() => undefined);
      throw new ManagedMcpError('managed_mcp_retiring');
    }
  }

  // 【補足】invoke 以外の操作の本体（非同期で実行され、結果は settled()/unknown() で記録）。
  // - mcp-configure: 定義を解決 → 版数の後退がないか確認 → 上限なら古い接続を追い出し →
  //   トランスポート生成 → MCP Client で接続 → カタログ取得 → 旧世代の兄弟接続を引退
  // - mcp-discover: 既存接続のカタログを（必要なら再検証して）再取得
  // - mcp-release: 接続を引退させ、応答待ちが捌けるのを待ってから閉じる
  private async configureOrMaintain(
    operation: Operation,
    directory: string | undefined,
  ): Promise<void> {
    const control = operation.control;
    if (control.kind === 'mcp-configure') {
      const definition = (
        this.sessionDefinitions.get(control.sessionKey.sessionId) ??
        this.definitions
      ).servers.find(
        (item) =>
          item.tenantId === control.sessionKey.tenantId &&
          item.workspaceId === control.sessionKey.workspaceId &&
          item.serverId === control.serverId &&
          item.serverRevision === control.serverRevision,
      );
      if (
        !definition ||
        definition.definitionDigest !== control.definitionDigest
      )
        throw new ManagedMcpError('managed_mcp_definition_unavailable');
      const siblings = [...this.connections.values()].filter(
        (entry) =>
          entry.runtimeSessionId === operation.runtimeSessionId &&
          entry.definition.serverId === control.serverId,
      );
      if (
        siblings.some(
          (entry) =>
            entry.configRevision >= control.configRevision ||
            entry.definition.serverRevision > control.serverRevision,
        )
      )
        throw new ManagedMcpError('managed_mcp_revision_conflict');
      for (
        let victim = this.quotaVictim(operation.runtimeSessionId);
        victim;
        victim = this.quotaVictim(operation.runtimeSessionId)
      )
        await this.closeConnection(victim).catch(() => {
          throw new ManagedMcpError('managed_mcp_connection_quota');
        });
      // 【補足】トランスポートの選択:
      // - stdio + 拡張機能プロセス管理あり → ManagedExtensionStdioTransport（プロセス所有者で管理）
      // - stdio（Windows）→ SDK 標準の StdioClientTransport
      // - stdio（その他）→ launchManagedStdio() でコマンドを Node 製ランチャー経由（専用プロセス
      //   グループで実行）に書き換えたうえで StdioClientTransport
      // - streamable-http / sse → HTTP 系トランスポート（リダイレクトは 'error' で拒否）
      // stdio の環境変数は、SDK が既定で継承する変数を空文字で上書きし、HOME をセッションの
      // 作業ディレクトリにするなど、ホストの環境をサーバープロセスへ漏らさない構成にしている。
      const transport =
        definition.transport === 'stdio'
          ? this.extensionProcesses
            ? new ManagedExtensionStdioTransport(this.extensionProcesses, {
                sessionId: control.sessionKey.sessionId,
                configRevision: control.configRevision,
                executable: definition.command!,
                args: definition.args ?? [],
                env: managedExtensionEnvironment(
                  process.env,
                  directory!,
                  definition.env,
                ),
                cwd: directory!,
              })
            : (() => {
                const env = {
                  ...Object.fromEntries(
                    DEFAULT_INHERITED_ENV_VARS.map((key) => [key, '']),
                  ),
                  PATH: process.env['PATH'] ?? '',
                  HOME: directory!,
                  USERPROFILE: directory!,
                  ...(process.env['SystemRoot']
                    ? { SYSTEMROOT: process.env['SystemRoot'] }
                    : {}),
                  ...definition.env,
                };
                // Windows keeps the SDK transport: its cross-spawn launch still
                // resolves .cmd/.bat command shims, which the native launcher
                // does not. Containment on Windows is unchanged.
                // Windows では SDK のトランスポートを使い続ける: SDK の cross-spawn による起動は
                // .cmd/.bat のコマンドシム（npx.cmd 等）を解決できるが、ネイティブランチャーは
                // できないため。Windows での封じ込め（containment）は変わらない。
                if (process.platform === 'win32')
                  return new StdioClientTransport({
                    command: definition.command!,
                    args: definition.args,
                    cwd: directory!,
                    stderr: 'pipe',
                    env,
                  });
                const launch = launchManagedStdio(
                  definition.command!,
                  definition.args ?? [],
                  env,
                );
                return new StdioClientTransport({
                  command: launch.executable,
                  args: launch.args,
                  cwd: directory!,
                  stderr: 'pipe',
                  env: launch.env,
                });
              })()
          : definition.transport === 'streamable-http'
            ? new StreamableHTTPClientTransport(new URL(definition.url!), {
                requestInit: { headers: definition.headers, redirect: 'error' },
              })
            : new SSEClientTransport(new URL(definition.url!), {
                requestInit: { headers: definition.headers, redirect: 'error' },
                eventSourceInit: {
                  fetch: (url, init) =>
                    fetch(url, {
                      ...init,
                      redirect: 'error',
                    }),
                },
              });
      const client = new Client(
        { name: 'qwen-managed-mcp', version: '1' },
        { capabilities: {} },
      );
      // 【補足】stderr: 'pipe' のまま読まないとパイプが詰まり子プロセスが停止しうるので、読み捨てる。
      if (transport instanceof StdioClientTransport)
        transport.stderr?.on('data', () => undefined);
      let confirmClose: () => void = () => undefined;
      const closeDone = new Promise<void>((resolve) => {
        confirmClose = resolve;
      });
      const connection: Connection = {
        runtimeSessionId: operation.runtimeSessionId,
        sessionKey: control.sessionKey,
        definition,
        client,
        transport,
        pending: new Map(),
        drained: new Set(),
        closeDone,
        configRevision: control.configRevision,
        configurationOperationId: control.grant.operationId,
        generation: ++this.generation,
        catalogChanges: { tools: 0, resources: 0, prompts: 0 },
        lastUsedAt: Date.now(),
        retiring: false,
        closed: false,
      };
      operation.connection = connection;
      this.connections.set(
        bindingKey(
          operation.runtimeSessionId,
          control.serverId,
          control.serverRevision,
          connection.generation,
        ),
        connection,
      );
      // 【補足】接続が閉じたら、応答待ちの操作はすべて結果不明（outcome_unknown）にする。
      // エラー時は接続を引退扱いにし、応答待ちが無ければすぐ閉じる。
      client.onclose = () => {
        connection.closed = true;
        confirmClose();
        for (const pending of connection.pending.values())
          this.unknown(pending, 'managed_mcp_connection_lost');
      };
      client.onerror = () => {
        connection.retiring = true;
        if (connection.pending.size === 0)
          void this.closeConnection(connection).catch(() => undefined);
      };
      try {
        await client.connect(transport, { timeout: TIMEOUT_MS });
        // 【補足】SDK Client が設定した onmessage をラップして横取りする:
        //   - list_changed 通知を数え、カタログを 'stale'（要再取得）にして版数を上げる
        //   - id が文字列の応答で pending にあるもの（= invoke() が transport.send で直接送った
        //     要求への応答）は SDK に渡さず receive() で処理する
        //   - それ以外は元の onmessage（SDK）へ渡す
        const onmessage = transport.onmessage!;
        transport.onmessage = (
          message: import('@modelcontextprotocol/sdk/types.js').JSONRPCMessage,
        ) => {
          if ('method' in message) {
            const changed = {
              'notifications/tools/list_changed': 'tools',
              'notifications/resources/list_changed': 'resources',
              'notifications/prompts/list_changed': 'prompts',
            } as const;
            const kind = Object.hasOwn(changed, message.method)
              ? changed[message.method as keyof typeof changed]
              : undefined;
            if (kind) {
              connection.catalogChanges[kind]++;
              if (connection.catalog)
                connection.catalog = {
                  ...connection.catalog,
                  catalogRevision: connection.catalog.catalogRevision + 1,
                  discovery: {
                    ...connection.catalog.discovery,
                    [kind]: 'stale',
                  },
                };
            }
          }
          if (
            'id' in message &&
            typeof message.id === 'string' &&
            !('method' in message)
          ) {
            const pending = connection.pending.get(message.id);
            if (pending) this.receive(pending, message);
            return;
          }
          onmessage(message);
        };
        await this.discover(connection);
        for (const sibling of siblings) {
          sibling.retiring = true;
          if (sibling.pending.size === 0)
            await this.closeConnection(sibling).catch(() => undefined);
        }
        this.settled(operation, { catalog: connection.catalog! });
      } catch {
        // 【補足】接続・カタログ取得の失敗時は接続を閉じる。閉じることにも失敗したら、
        // プロセスが残っている可能性があるため結果不明（drain_unknown）として扱う。
        try {
          await this.closeConnection(connection);
        } catch {
          this.unknown(operation, 'managed_mcp_drain_unknown');
          return;
        }
        throw new ManagedMcpError('managed_mcp_connection_failed');
      }
    } else if (control.kind === 'mcp-discover') {
      const connection = this.connection(operation, control);
      if (connection.retiring)
        throw new ManagedMcpError('managed_mcp_retiring');
      if (control.revalidate) await this.revalidate(connection);
      if (
        !connection.catalog ||
        Object.values(connection.catalog.discovery).some(
          (state) => state === 'stale' || state === 'failed',
        )
      )
        await this.discover(connection);
      this.settled(operation, { catalog: connection.catalog! });
    } else if (control.kind === 'mcp-release') {
      const connection = this.connection(operation, control);
      connection.retiring = true;
      // 【補足】TIMEOUT_MS 以内に捌けなければ結果不明にするが、待機自体は続ける。
      // 閉じるのに失敗した場合も、closeDone（実際のクローズ）後に settled へ更新する。
      operation.timer = setTimeout(
        () => this.unknown(operation, 'managed_mcp_drain_unknown'),
        TIMEOUT_MS,
      );
      while (connection.pending.size > 0) {
        await new Promise<void>((resolve) => connection.drained.add(resolve));
      }
      try {
        await this.closeConnection(connection);
      } catch {
        this.unknown(operation, 'managed_mcp_drain_unknown');
        void connection.closeDone.then(() =>
          this.settled(operation, { response: { released: true } }),
        );
        return;
      }
      this.settled(operation, { response: { released: true } });
    }
  }

  // 【補足】カタログ取得を接続ごとに直列化する（前回の取得が終わってから次を実行する Promise チェーン）。
  private async discover(connection: Connection): Promise<void> {
    connection.catalogWork = (connection.catalogWork ?? Promise.resolve()).then(
      () => this.refreshCatalog(connection),
    );
    return connection.catalogWork;
  }

  // 【補足】tools/resources/prompts の一覧を並行取得してカタログを作り直す。
  // - 今回失敗した種類で、前回は失敗していなければ前回値を 'stale' として保持
  // - 取得中に list_changed 通知が来た種類は 'stale' にする（取得結果が古い可能性）
  // - 内容が変わったときだけ catalogRevision を +1（invoke はこの版数一致を要求する）
  private async refreshCatalog(connection: Connection): Promise<void> {
    const previous = connection.catalog;
    const changes = { ...connection.catalogChanges };
    const lists = await Promise.all([
      this.list(connection.client, 'tools', ListToolsResultSchema),
      this.list(connection.client, 'resources', ListResourcesResultSchema),
      this.list(connection.client, 'prompts', ListPromptsResultSchema),
    ]);
    const values = lists.map((result, index) =>
      result.state === 'failed' &&
      previous &&
      [
        previous.discovery.tools,
        previous.discovery.resources,
        previous.discovery.prompts,
      ][index] !== 'failed'
        ? {
            values: [previous.tools, previous.resources, previous.prompts][
              index
            ],
            state: 'stale' as const,
          }
        : result,
    );
    const catalog: ManagedMcpCatalog = {
      serverId: connection.definition.serverId,
      serverRevision: connection.definition.serverRevision,
      definitionDigest: connection.definition.definitionDigest,
      configRevision: connection.configRevision,
      connectionGeneration: connection.generation,
      catalogRevision: connection.catalog?.catalogRevision ?? 0,
      tools: values[0].values as ManagedMcpCatalog['tools'],
      resources: values[1].values as ManagedMcpCatalog['resources'],
      prompts: values[2].values as ManagedMcpCatalog['prompts'],
      discovery: {
        tools:
          changes.tools === connection.catalogChanges.tools
            ? values[0].state
            : 'stale',
        resources:
          changes.resources === connection.catalogChanges.resources
            ? values[1].state
            : 'stale',
        prompts:
          changes.prompts === connection.catalogChanges.prompts
            ? values[2].state
            : 'stale',
      },
    };
    if (fingerprint(catalog) !== fingerprint(connection.catalog ?? null))
      connection.catalog = {
        ...catalog,
        catalogRevision: catalog.catalogRevision + 1,
      };
  }

  // 【補足】ページング（cursor）しながら一覧を取得し、必要なフィールドだけ抜き出す。
  // ページ数上限・合計サイズ上限・カーソルのループ検出で打ち切る。
  // 状態: 全件取得=complete、途中まで=partial、何も取れず=failed。
  // メソッド未実装（-32601）で 0 件なら「その機能を持たないサーバー」として complete 扱い。
  private async list(
    client: Client,
    kind: 'tools' | 'resources' | 'prompts',
    schema:
      | typeof ListToolsResultSchema
      | typeof ListResourcesResultSchema
      | typeof ListPromptsResultSchema,
  ) {
    const values: Array<Record<string, unknown>> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        if (cursors.size >= MAX_CATALOG_PAGES) throw new Error('pages');
        const result = await client.request(
          { method: `${kind}/list`, params: cursor ? { cursor } : {} },
          schema,
          { timeout: TIMEOUT_MS },
        );
        const entries = (result as Record<string, unknown>)[kind] as Array<
          Record<string, unknown>
        >;
        for (const entry of entries) {
          const fields =
            kind === 'tools'
              ? ['name', 'description', 'inputSchema']
              : kind === 'resources'
                ? ['name', 'uri', 'description', 'mimeType']
                : ['name', 'description', 'arguments'];
          const value = Object.fromEntries(
            fields
              .filter((name) => entry[name] !== undefined)
              .map((name) => [name, entry[name]]),
          );
          if (
            Buffer.byteLength(JSON.stringify([...values, value])) >
            MAX_CATALOG_CATEGORY_BYTES
          )
            throw new Error('limit');
          values.push(value);
        }
        cursor = result.nextCursor as string | undefined;
        if (cursor && cursors.has(cursor)) throw new Error('cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return { values, state: 'complete' as const };
    } catch (error) {
      if (objectOrUndefined(error)?.['code'] === -32601 && values.length === 0)
        return { values, state: 'complete' as const };
      return {
        values,
        state: values.length > 0 ? ('partial' as const) : ('failed' as const),
      };
    }
  }

  // 【補足】tool_call / resource_read / prompt_get の実行。手順:
  //   1. 接続を引き当て、ホストが見ていたカタログ版数と現在の版数が一致するか確認
  //   2. 対象（ツール名・URI・プロンプト名）がカタログに存在するか確認
  //   3. 全接続の応答待ち数が MAX_INFLIGHT 未満か確認
  //   4. pending に登録しタイムアウトを設定、JSON-RPC 要求を transport.send で直接送信
  //      （id = operationId。応答は configure 時にラップした onmessage → receive() に届く）
  // 同期関数で、失敗は例外ではなく settled(error) として記録する。
  private invoke(operation: Operation, control: ManagedMcpInvoke): void {
    let connection: Connection;
    try {
      connection = this.connection(operation, control);
      const catalog = connection.catalog;
      if (
        connection.retiring ||
        !catalog ||
        catalog.configRevision !== control.configRevision ||
        catalog.catalogRevision !== control.catalogRevision
      )
        throw new ManagedMcpError('managed_mcp_catalog_conflict');
      const request = control.request;
      const permitted =
        request.kind === 'tool_call'
          ? ['complete', 'partial'].includes(catalog.discovery.tools) &&
            catalog.tools.some((tool) => tool.name === request.name)
          : request.kind === 'resource_read'
            ? ['complete', 'partial'].includes(catalog.discovery.resources) &&
              catalog.resources.some((resource) => resource.uri === request.uri)
            : ['complete', 'partial'].includes(catalog.discovery.prompts) &&
              catalog.prompts.some((prompt) => prompt.name === request.name);
      if (!permitted)
        throw new ManagedMcpError('managed_mcp_capability_unavailable');
      if (
        [...this.connections.values()].reduce(
          (count, entry) =>
            count +
            (entry.closed
              ? 0
              : [...entry.pending.values()].filter(
                  (pending) => pending.awaitingReply,
                ).length),
          0,
        ) >= MAX_INFLIGHT
      )
        throw new ManagedMcpError('managed_mcp_inflight_quota');
      operation.connection = connection;
      operation.awaitingReply = true;
      connection.pending.set(control.operationId, operation);
      operation.timer = setTimeout(
        () => this.unknown(operation, 'managed_mcp_timeout'),
        connection.definition.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      const method =
        request.kind === 'tool_call'
          ? 'tools/call'
          : request.kind === 'resource_read'
            ? 'resources/read'
            : 'prompts/get';
      const params =
        request.kind === 'resource_read'
          ? { uri: request.uri }
          : { name: request.name, arguments: request.arguments };
      void connection.transport
        .send({ jsonrpc: '2.0', id: control.operationId, method, params })
        .catch(() => this.unknown(operation, 'managed_mcp_send_unknown'));
    } catch (error) {
      this.settled(operation, {
        error: {
          code:
            error instanceof ManagedMcpError
              ? error.code
              : 'managed_mcp_invalid',
        },
      });
    }
  }

  // 【補足】invoke 応答の処理。リモートエラーは remote_error、結果は zod スキーマで検証し、
  // サイズ超過なら output_limit、スキーマ不一致なら結果不明（response_invalid）とする。
  private receive(
    operation: Operation,
    message: { result?: unknown; error?: unknown },
  ): void {
    operation.awaitingReply = false;
    const control = operation.control as ManagedMcpInvoke;
    if (message.error !== undefined) {
      this.settled(operation, { error: { code: 'managed_mcp_remote_error' } });
    } else {
      try {
        const schema =
          control.request.kind === 'tool_call'
            ? CallToolResultSchema
            : control.request.kind === 'resource_read'
              ? ReadResourceResultSchema
              : GetPromptResultSchema;
        const result = schema.parse(message.result);
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
          this.settled(operation, {
            error: { code: 'managed_mcp_output_limit' },
          });
          return;
        }
        this.settled(operation, {
          response: result as Record<string, unknown>,
        });
      } catch {
        this.unknown(operation, 'managed_mcp_response_invalid');
      }
    }
  }

  // 【補足】操作を「決着（settled）」にする。タイマー解除、pending から削除、
  // pending が空になれば release の待機者を起こし、引退予定の接続を閉じる。
  // 一方 unknown() は「結果不明」にするが、既に settled なら上書きしない。
  // なお unknown 後に settled で上書きされることはありうる（release の closeDone 後など）。
  private settled(
    operation: Operation,
    result: Pick<ManagedMcpOperationView, 'catalog' | 'response' | 'error'>,
  ): void {
    if (operation.timer) clearTimeout(operation.timer);
    operation.connection?.pending.delete(operation.control.operationId);
    if (operation.connection) operation.connection.lastUsedAt = Date.now();
    if (operation.connection?.pending.size === 0) {
      for (const resolve of operation.connection.drained) resolve();
      operation.connection.drained.clear();
      if (operation.connection.retiring && !operation.connection.closed)
        void this.closeConnection(operation.connection).catch(() => undefined);
    }
    operation.view = {
      operationId: operation.control.operationId,
      state: 'settled',
      ...result,
    };
    operation.resolve();
  }

  private unknown(operation: Operation, code: string): void {
    if (operation.view.state === 'settled') return;
    if (operation.timer) clearTimeout(operation.timer);
    operation.view = {
      operationId: operation.control.operationId,
      state: 'outcome_unknown',
      error: { code },
    };
    operation.resolve();
  }

  // 【補足】接続のクローズ。進行中のクローズがあればその Promise を共有する（`??=` は
  // 左辺が null/undefined のときだけ代入する演算子）。
  private closeConnection(connection: Connection): Promise<void> {
    if (connection.closed) return Promise.resolve();
    connection.closing ??= this.drainConnection(connection).finally(() => {
      connection.closing = undefined;
    });
    return connection.closing;
  }

  // 【補足】実際のクローズ処理。全体を 5 秒で打ち切り（超えたら drain_unknown）。
  // Streamable HTTP ならまずリモートセッションの削除を最大 1 秒試み、その後 client.close() と
  // onclose による確認（closeDone）を待つ。
  private async drainConnection(connection: Connection): Promise<void> {
    connection.retiring = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if (connection.transport instanceof StreamableHTTPClientTransport) {
            let terminationTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              // Remote session deletion is advisory once all requests settled.
              // 全リクエストが決着した後なので、リモートセッションの削除は努力目標（失敗しても可）。
              await Promise.race([
                connection.transport.terminateSession().catch(() => undefined),
                new Promise<void>((resolve) => {
                  terminationTimer = setTimeout(resolve, 1_000);
                }),
              ]);
            } finally {
              if (terminationTimer) clearTimeout(terminationTimer);
            }
          }
          await connection.client.close();
          await connection.closeDone;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ManagedMcpError('managed_mcp_drain_unknown')),
            5_000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function objectOrUndefined(
  value: unknown,
): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}
