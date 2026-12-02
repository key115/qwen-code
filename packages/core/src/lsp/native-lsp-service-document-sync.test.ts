/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS,
  DEFAULT_LSP_WARMUP_DELAY_MS,
  DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS,
} from './constants.js';
import { sortJsonValue } from './sort-json-value.js';
import { LspJsonRpcError } from './LspConnectionFactory.js';
import { NativeLspService } from './native-lsp-service.js';
import { NativeLspClient } from './NativeLspClient.js';
import { LspTool, type LspToolParams } from '../tools/lsp.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { LspServerManager } from './lsp-server-manager.js';
import type { Config } from '../config/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { IdeContextStore } from '../ide/ideContext.js';
import type {
  LspCallHierarchyItem,
  LspServerHandle,
  JsonRpcMessage,
  LspTextDocumentSync,
} from './types.js';

const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({ createDebugLogger: () => logger }));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
}));

const range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 3 },
};

function createConnection() {
  let text = '';
  const events: string[] = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  return {
    events,
    requests,
    listen: vi.fn(),
    onNotification: vi.fn(),
    onRequest: vi.fn(),
    initialize: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    end: vi.fn(),
    send: vi.fn((message: JsonRpcMessage) => {
      events.push(message.method!);
      const params = message.params as {
        textDocument: { text?: string };
        contentChanges?: Array<{ text: string }>;
      };
      if (message.method === 'textDocument/didOpen') {
        text = params.textDocument.text!;
      } else if (message.method === 'textDocument/didChange') {
        text = params.contentChanges![0]!.text;
      }
    }),
    request: vi.fn(
      async (method: string, params: unknown): Promise<unknown> => {
        events.push(method);
        requests.push({ method, params });
        if (method === 'textDocument/prepareCallHierarchy') {
          return [
            {
              name: 'fn',
              kind: 12,
              uri: (params as { textDocument: { uri: string } }).textDocument
                .uri,
              range,
              selectionRange: range,
            },
          ];
        }
        // Diagnostics pulls answer a well-formed empty report by default: a
        // bare `[]` is an unusable report shape the service must reject, not
        // the clean answer most tests in this file want as their baseline.
        //
        // 日本語
        // 診断のプル要求には、既定で正しい形式の空レポートを返します。
        // 裸の `[]` はサービスが拒否すべき無効な形式です。
        // このファイルの多くのテストは、エラーのない空レポートを前提にしています。
        if (method === 'textDocument/diagnostic') {
          return { kind: 'full', items: [] };
        }
        if (method === 'workspace/diagnostic') {
          return { items: [] };
        }
        return method === 'textDocument/hover' ? { contents: text } : [];
      },
    ),
  };
}

describe('NativeLspService disk document synchronization', () => {
  let directory: string;
  let file: string;
  let uri: string;
  let service: NativeLspService;
  let connection: ReturnType<typeof createConnection>;
  let handle: LspServerHandle;
  let manager: LspServerManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-document-sync-'));
    file = path.join(directory, 'main.ts');
    uri = pathToFileURL(file).toString();
    fs.writeFileSync(file, 'old');
    service = new NativeLspService(
      {
        getProjectRoot: () => directory,
        isTrustedFolder: () => true,
        isExplicitlyTrustedFolder: () => true,
      } as unknown as Config,
      { getDirectories: () => [directory] } as unknown as WorkspaceContext,
      new EventEmitter(),
      { shouldIgnoreFile: () => false } as unknown as FileDiscoveryService,
      {} as IdeContextStore,
    );
    manager = (service as unknown as { serverManager: LspServerManager })
      .serverManager;
    connection = createConnection();
    handle = {
      config: {
        name: 'test',
        languages: ['typescript'],
        transport: 'stdio',
        rootUri: pathToFileURL(directory).toString(),
      },
      status: 'READY',
      connection,
      textDocumentSync: 1,
    };
    (service as unknown as { serverManager: unknown }).serverManager = {
      getHandles: () => new Map([['test', handle]]),
      warmupTypescriptServer: vi.fn(),
      isTypescriptServer: () => false,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function run<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    const result = await settled;
    if ('error' in result) throw result.error;
    return result.value;
  }

  const AGAIN = 'prepare call hierarchy again';
  const againError = () => ({ message: expect.stringContaining(AGAIN) });
  const hover = (target = uri, server?: string) =>
    run(service.hover({ uri: target, range }, server));
  const prepare = (target = uri) =>
    run(service.prepareCallHierarchy({ uri: target, range }));
  const workspaceDiagnostics = () => run(service.workspaceDiagnostics());
  const caught = (promise: Promise<unknown>) =>
    promise.catch((error: unknown) => error);
  const openParams = (
    text: string,
    version = 1,
    target = uri,
    languageId = 'typescript',
  ) => ({ textDocument: { uri: target, languageId, version, text } });
  const changeParams = (text: string, version = 2, target = uri) => ({
    textDocument: { uri: target, version },
    contentChanges: [{ text }],
  });
  const withParams = (params: object) => expect.objectContaining({ params });
  const didOpen = (...args: Parameters<typeof openParams>) =>
    expect.objectContaining({
      method: 'textDocument/didOpen',
      params: openParams(...args),
    });
  const didChange = (...args: Parameters<typeof changeParams>) =>
    expect.objectContaining({
      method: 'textDocument/didChange',
      params: changeParams(...args),
    });
  const docUri = (message: JsonRpcMessage) =>
    (message.params as { textDocument: { uri: string } }).textDocument.uri;
  const openedUris = (target: ReturnType<typeof createConnection>) =>
    target.send.mock.calls
      .filter(([message]) => message.method === 'textDocument/didOpen')
      .map(([message]) => docUri(message));
  const openedDocuments = () =>
    (
      service as unknown as {
        openedDocuments: Map<string, Map<string, unknown>>;
      }
    ).openedDocuments;

  /** Writes `name` into the workspace and returns its path and URI. （ワークスペースに `name` のファイルを書き込み、パスと URI を返します。） */
  function addFile(name: string, text: string) {
    const target = path.join(directory, name);
    fs.writeFileSync(target, text);
    return [target, pathToFileURL(target).toString()] as const;
  }

  function useRealManager() {
    // SAFETY: Replace the fixture manager with the real manager created by the service.
    //
    // 日本語
    // SAFETY はフィクスチャのマネージャーを、サービスが作成した実際のマネージャーに差し替える箇所です。
    (service as unknown as { serverManager: LspServerManager }).serverManager =
      manager;
  }

  /** Serves `entries` from the real manager's handle discovery. （実際のマネージャーがハンドルを探索すると、`entries` を返します。） */
  function useHandles(entries: Array<[string, LspServerHandle]>) {
    useRealManager();
    vi.spyOn(manager, 'getHandles').mockReturnValue(new Map(entries));
  }

  /** Stubs process startup: each server starts READY, full sync, on `pick(name)`. （プロセス起動をスタブにします。`pick(name)` で各サーバーは READY の完全同期モードとして起動します。） */
  const stubReadyServers = (
    pick: (name: string) => ReturnType<typeof createConnection>,
  ) =>
    vi
      .spyOn(
        manager as unknown as {
          startServer(name: string, target: LspServerHandle): Promise<void>;
        },
        'startServer',
      )
      .mockImplementation(async (name, target) => {
        target.status = 'READY';
        target.textDocumentSync = 1;
        target.connection = pick(name);
      });
  const writeLspConfig = (servers: object) =>
    fs.writeFileSync(
      path.join(directory, '.lsp.json'),
      JSON.stringify(servers),
    );

  const spyDiscovery = () =>
    vi.spyOn(
      service as unknown as {
        findWorkspaceFileForServer(handle: LspServerHandle): string | undefined;
      },
      'findWorkspaceFileForServer',
    );

  const expectLastSent = (matcher: unknown, target = connection) =>
    expect(target.send).toHaveBeenLastCalledWith(matcher);
  const failNextSend = (message = 'send failed', target = connection) =>
    target.send.mockImplementationOnce(() => {
      throw new Error(message);
    });

  /** Swaps a fresh connection into the handle, as a server restart would. （サーバーの再起動と同じように、ハンドルの接続を新しいものへ差し替えます。） */
  function replaceConnection() {
    const replacement = createConnection();
    handle.connection = replacement;
    return replacement;
  }

  /** Tracks main.ts, then a new other.ts; returns other.ts's path and URI. （main.ts に続いて新しい other.ts を追跡し、other.ts のパスと URI を返します。） */
  async function trackOther() {
    const created = addFile('other.ts', 'other');
    await hover();
    await hover(created[1]);
    return created;
  }

  function lspTool() {
    // SAFETY: The real LSP tool only needs these Config methods on these paths.
    //
    // 日本語
    // SAFETY はこの経路で実際の LSP ツールが使う Config メソッドだけを用意する箇所です。
    return new LspTool({
      getProjectRoot: () => directory,
      isLspEnabled: () => true,
      getLspClient: () => new NativeLspClient(service),
    } as unknown as Config);
  }
  const execute = (tool: LspTool, params: LspToolParams) =>
    run(tool.build(params).execute(new AbortController().signal));

  /** Parks the next request; the returned function settles it (rejects if `fail`). （次のリクエストを保留し、返した関数で結果を確定します。`fail` が指定されていれば拒否します。） */
  function deferNextRequest(fail = false) {
    let respond!: (value: unknown) => void;
    connection.request.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          respond = fail ? () => reject(new Error('server rejected')) : resolve;
        }),
    );
    return (value: unknown) => respond(value);
  }

  /** Resolves on `target`'s next send, keeping its recording implementation. （`target` の次の送信で解決します。送信内容を記録する既存の実装は維持します。） */
  function nextSend(target: ReturnType<typeof createConnection>) {
    const send = target.send.getMockImplementation()!;
    return new Promise<void>((resolve) => {
      target.send.mockImplementation((message) => {
        send(message);
        resolve();
      });
    });
  }

  const queryMethods = [
    'definitions',
    'references',
    'hover',
    'implementations',
    'prepareCallHierarchy',
    'documentSymbols',
    'diagnostics',
    'codeActions',
    'incomingCalls',
    'outgoingCalls',
  ] as const;
  async function query(
    method: (typeof queryMethods)[number],
  ): Promise<unknown> {
    if (method === 'documentSymbols' || method === 'diagnostics')
      return service[method](uri);
    if (method === 'codeActions')
      return service.codeActions(uri, range, { diagnostics: [] });
    if (method === 'incomingCalls' || method === 'outgoingCalls') {
      const items = await service.prepareCallHierarchy({ uri, range });
      if (!items[0])
        throw new Error(`prepareCallHierarchy returned no item for ${method}`);
      return service[method](items[0]);
    }
    return service[method]({ uri, range });
  }

  it.each(queryMethods)(
    'synchronizes before %s and skips unchanged text',
    async (method) => {
      await run(query(method));
      fs.writeFileSync(file, 'new');
      await run(query(method));
      await run(query(method));
      expect(connection.send.mock.calls.map(([message]) => message)).toEqual([
        {
          jsonrpc: '2.0',
          method: 'textDocument/didOpen',
          params: openParams('old'),
        },
        {
          jsonrpc: '2.0',
          method: 'textDocument/didChange',
          params: changeParams('new'),
        },
      ]);
      const changeIndex = connection.events.indexOf('textDocument/didChange');
      expect(connection.events[changeIndex + 1]).not.toMatch(/did/);
      fs.writeFileSync(file, 'third');
      await run(query(method));
      expectLastSent(withParams(changeParams('third', 3)));
    },
  );

  it.each(
    (['incomingCalls', 'outgoingCalls'] as const).flatMap((method) =>
      [false, true].map((sibling) => ({ method, sibling })),
    ),
  )(
    'rejects a line-shifted prepared item before $method, sibling sync $sibling',
    async ({ method, sibling }) => {
      fs.writeFileSync(file, 'old');
      const [item] = await prepare();
      await run<unknown>(service[method](item!));
      fs.writeFileSync(file, 'inserted\nold');
      if (sibling) await hover();
      connection.request.mockClear();
      connection.send.mockClear();
      await expect(service[method](item!)).rejects.toThrow(AGAIN);
      expect(connection.request).not.toHaveBeenCalled();
      expect(connection.send).not.toHaveBeenCalled();
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'roundtrips hierarchy JSON through the tool and reports stale %s as a failure',
    async (operation) => {
      const tool = lspTool();
      expect(tool.schema.parametersJsonSchema).toMatchObject({
        definitions: {
          LspCallHierarchyItem: {
            properties: { documentRevision: { type: 'string' } },
          },
        },
      });
      const data = {
        steps: [{ uri, name: 'fn' }, 'leaf'],
        detail: { label: 'fn', kind: 12 },
      };
      connection.request.mockResolvedValueOnce([
        { name: 'fn', kind: 12, uri, range, selectionRange: range, data },
      ]);
      const prepared = await execute(tool, {
        operation: 'prepareCallHierarchy',
        filePath: file,
        line: 1,
        character: 1,
      });
      const items = JSON.parse(
        String(prepared.llmContent).split('Call hierarchy items (JSON):\n')[1]!,
      ) as LspCallHierarchyItem[];
      const item = items[0]!;
      expect(item.documentRevision).toEqual(expect.any(String));
      const reordered: LspCallHierarchyItem = {
        ...item,
        range: {
          end: { character: range.end.character, line: range.end.line },
          start: { character: range.start.character, line: range.start.line },
        },
        selectionRange: { end: range.end, start: range.start },
        data: {
          detail: { kind: 12, label: 'fn' },
          steps: [{ name: 'fn', uri }, 'leaf'],
        },
      };
      expect(reordered).toEqual(item);
      expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(item));
      connection.request.mockResolvedValueOnce([
        {
          [operation === 'incomingCalls' ? 'from' : 'to']: {
            ...item,
            kind: 12,
          },
          fromRanges: [range],
        },
      ]);
      const result = await execute(tool, {
        operation,
        callHierarchyItem: reordered,
      });
      expect(result.llmContent).toContain('calls (JSON):');
      const calls = JSON.parse(
        String(result.llmContent).split('calls (JSON):\n')[1]!,
      ) as Array<{ from?: LspCallHierarchyItem; to?: LspCallHierarchyItem }>;
      const nested = (calls[0]!.from ?? calls[0]!.to)!;
      expect(nested.documentRevision).toEqual(expect.any(String));
      await run<unknown>(service[operation](nested));
      const wire = connection.request.mock.calls.find(
        ([method]) => method === `callHierarchy/${operation}`,
      )![1] as { item: Record<string, unknown> };
      expect(wire.item).not.toHaveProperty('documentRevision');
      const requestCount = connection.request.mock.calls.length;
      for (const altered of [
        { ...item, range: { ...range, start: { line: 0, character: 1 } } },
        { ...item, data: { ...data, detail: { ...data.detail, kind: 13 } } },
        { ...item, data: { ...data, steps: [...data.steps].reverse() } },
        { ...item, data: { ...data, ...JSON.parse('{"__proto__":{"x":1}}') } },
      ]) {
        const rejected = await execute(tool, {
          operation,
          callHierarchyItem: altered,
        });
        expect(rejected.llmContent).toContain(AGAIN);
      }
      expect(connection.request).toHaveBeenCalledTimes(requestCount);
      fs.writeFileSync(file, 'inserted\nold');
      const stale = await execute(tool, { operation, callHierarchyItem: item });
      expect(stale.llmContent).toContain('calls failed:');
      expect(stale.llmContent).toContain(AGAIN);
      expect(stale.llmContent).not.toContain('No incoming calls');
      expect(stale.llmContent).not.toContain('No outgoing calls');
    },
  );

  it.each(
    (['incomingCalls', 'outgoingCalls'] as const).flatMap((method) =>
      ['edit', 'delete', 'disconnect', 'request failure'].map((change) => ({
        method,
        change,
      })),
    ),
  )(
    'rejects in-flight $method responses after $change',
    async ({ method, change }) => {
      fs.writeFileSync(file, 'old');
      handle.connection = connection;
      const [item] = await prepare();
      const respond = deferNextRequest(change === 'request failure');
      const pending = caught(service[method](item!));
      await vi.runAllTimersAsync();
      if (change === 'edit' || change === 'request failure') {
        fs.writeFileSync(file, 'inserted\nold');
        await hover();
      } else if (change === 'delete') {
        fs.unlinkSync(file);
      } else {
        handle.connection = undefined;
      }
      respond([]);
      await expect(pending).resolves.toMatchObject(againError());
    },
  );

  it('rejects missing, altered and replacement-connection hierarchy provenance', async () => {
    const [item] = await prepare();
    await expect(
      service.incomingCalls({ ...item!, documentRevision: undefined }),
    ).rejects.toThrow(AGAIN);
    await expect(
      service.incomingCalls({ ...item!, name: 'another' }),
    ).rejects.toThrow(AGAIN);
    handle.connection = createConnection();
    await expect(service.incomingCalls(item!)).rejects.toThrow(AGAIN);
    expect(handle.connection.request).not.toHaveBeenCalled();
  });

  it('validates disk-reading hierarchy items without recording an opened buffer', async () => {
    handle.textDocumentSync = undefined;
    const [item] = await prepare();
    await run(service.incomingCalls(item!));
    fs.writeFileSync(file, 'inserted\nold');
    await expect(service.outgoingCalls(item!)).rejects.toThrow(AGAIN);
    expect(connection.send).not.toHaveBeenCalled();
  });

  it('leaves unobserved nested hierarchy items without reusable provenance', async () => {
    const [item] = await prepare();
    const secondUri = pathToFileURL(
      path.join(directory, 'other.ts'),
    ).toString();
    connection.request.mockResolvedValueOnce([
      { from: { ...item!, uri: secondUri, kind: 12 }, fromRanges: [range] },
    ]);
    const [call] = await run(service.incomingCalls(item!));
    expect(call!.from.documentRevision).toBeUndefined();
    await expect(service.incomingCalls(call!.from)).rejects.toThrow(AGAIN);
  });

  it.each(['edit', 'replacement'])(
    'does not certify a prepare response after concurrent %s',
    async (change) => {
      await hover();
      const respond = deferNextRequest();
      const pending = caught(service.prepareCallHierarchy({ uri, range }));
      await vi.runAllTimersAsync();
      if (change === 'edit') {
        fs.writeFileSync(file, 'inserted\nold');
        await hover();
      } else {
        handle.connection = createConnection();
      }
      respond([{ name: 'fn', uri, kind: 12, range, selectionRange: range }]);
      await expect(pending).resolves.toMatchObject(againError());
    },
  );

  it('does not certify a prepare response when the target drifts during the warmup await', async () => {
    useTypescriptManager();
    const pending = caught(service.prepareCallHierarchy({ uri, range }));
    await vi.advanceTimersByTimeAsync(0);
    fs.writeFileSync(file, 'inserted\nold');
    connection.request.mockClear();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject(againError());
    expect(connection.request).not.toHaveBeenCalled();
  });

  it.each(['empty result', 'request failure'])(
    'does not certify a prepare %s after a concurrent edit',
    async (change) => {
      // Sync the target first so an empty response is not retried: a preceding
      // hover makes shouldRetryAfterOpen false and reaches the post-response
      // checkpoint rather than the empty-result retry path.
      //
      // 日本語
      // 空の応答で再試行されないよう、最初に対象を同期します。
      // 先に hover を実行すると shouldRetryAfterOpen が false になります。
      // これで空応答の再試行経路に入らず、応答後の確認点に到達します。
      await hover();
      const respond = deferNextRequest(change === 'request failure');
      const pending = caught(service.prepareCallHierarchy({ uri, range }));
      await vi.runAllTimersAsync();
      fs.writeFileSync(file, 'inserted\nold');
      await hover();
      respond([]);
      await expect(pending).resolves.toMatchObject(againError());
    },
  );

  it('rejects a restored-but-closed root traversed directly with the original token', async () => {
    const [item] = await prepare();
    expect(item?.documentRevision).toEqual(expect.any(String));
    // Close main.ts via a read failure, then restore it byte-identical: the
    // lifecycle retains version 1 but the document is no longer open.
    //
    // 日本語
    // 読み取りを失敗させて main.ts を閉じ、その後で内容を1バイトも変えずに復元します。
    // ライフサイクルのバージョンは1のままですが、ドキュメントは開いていません。
    fs.unlinkSync(file);
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    fs.writeFileSync(file, 'old');
    connection.request.mockClear();
    // Traversing directly with the original token (no hover, no re-prepare) must
    // reject: the "must still be open" clause is the sole discriminator that the
    // buffer the token was signed against no longer exists on this connection.
    //
    // 日本語
    // hover や再準備をせずに元のトークンで直接たどる操作は拒否される必要があります。
    // この接続では「対象が現在も開いていること」という条件だけで、
    // トークンの署名時に参照したバッファーがもう存在しないことを判別できます。
    await expect(service.incomingCalls(item!)).rejects.toThrow(AGAIN);
    expect(connection.request).not.toHaveBeenCalled();
  });

  const hoverResyncEvents = [
    'textDocument/didOpen',
    'textDocument/hover',
    'textDocument/didChange',
    'textDocument/hover',
  ];

  it('refreshes hover after a same-size edit with identical restored mtime', async () => {
    const timestamp = new Date('2025-01-01T00:00:00Z');
    fs.utimesSync(file, timestamp, timestamp);
    const before = fs.statSync(file);
    expect(await hover()).toMatchObject({ contents: 'old' });
    fs.writeFileSync(file, 'new');
    fs.utimesSync(file, before.atime, before.mtime);
    const after = fs.statSync(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await hover()).toMatchObject({ contents: 'new' });
    expect(connection.events).toEqual(hoverResyncEvents);
  });

  it('refreshes hover after another process saves the target file', async () => {
    expect(await hover()).toMatchObject({ contents: 'old' });
    execFileSync(process.execPath, [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], 'process edit')",
      file,
    ]);
    expect(fs.readFileSync(file, 'utf-8')).toBe('process edit');
    expect(await hover()).toMatchObject({ contents: 'process edit' });
    expect(connection.events).toEqual(hoverResyncEvents);
  });

  it.each([1, { openClose: true, change: 1 }])(
    'supports full sync %j without splitting the previous text',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      await hover();
      fs.writeFileSync(file, '');
      const split = vi.spyOn(String.prototype, 'split');
      let splitCalls: unknown[][];
      try {
        await hover();
        splitCalls = [...split.mock.calls];
      } finally {
        split.mockRestore();
      }
      expect(
        splitCalls.some(
          ([separator]) => String(separator) === '/\\r\\n|\\r|\\n/',
        ),
      ).toBe(false);
      expectLastSent(withParams(changeParams('')));
    },
  );

  it.each([2, { openClose: true, change: 2 }])(
    'uses UTF-16 whole-document ranges for incremental sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      fs.writeFileSync(file, 'first\r\n😀x\rsecond\n😀');
      await hover();
      fs.writeFileSync(file, 'replacement\r\n');
      await hover();
      expectLastSent(
        withParams({
          textDocument: { uri, version: 2 },
          contentChanges: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 3, character: 2 },
              },
              text: 'replacement\r\n',
            },
          ],
        }),
      );
      fs.writeFileSync(file, '');
      await hover();
      expectLastSent(
        withParams({
          textDocument: { uri, version: 3 },
          contentChanges: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 1, character: 0 },
              },
              text: '',
            },
          ],
        }),
      );
    },
  );

  it.each([{ openClose: true, change: 0 }])(
    'does not query changed text with unsupported sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      await hover();
      const sends = connection.send.mock.calls.length;
      expect(sends).toBe(typeof sync === 'object' && sync?.openClose ? 1 : 0);
      connection.request.mockClear();
      await hover();
      expect(connection.request).toHaveBeenCalledOnce();
      connection.request.mockClear();
      fs.writeFileSync(file, 'new');
      expect(await hover()).toBeNull();
      expect(connection.request).not.toHaveBeenCalled();
      expect(connection.send).toHaveBeenCalledTimes(sends + 1);
      expect(logger.warn).toHaveBeenLastCalledWith(
        'LSP textDocument/hover failed for test:',
        expect.objectContaining({
          message: `LSP server test cannot synchronize changed document ${uri}: textDocumentSync.change is None or absent`,
        }),
      );
    },
  );

  it.each([{ change: 1 }, { openClose: false, change: 2 }])(
    'honors disabled openClose %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      await hover();
      expect(connection.send).not.toHaveBeenCalled();
      fs.writeFileSync(file, 'new');
      await hover();
      expect(connection.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    0,
    undefined,
    {},
    { openClose: false, change: 0 },
    { change: 1 },
    { openClose: false, change: 2 },
  ])(
    'queries disk-reading servers after repeated edits with sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      connection.request.mockImplementation(async () => ({
        contents: fs.readFileSync(file, 'utf-8'),
      }));
      for (const text of ['old', 'new', 'new', 'third']) {
        fs.writeFileSync(file, text);
        expect(await hover()).toMatchObject({
          contents: text,
        });
      }
      expect(connection.request).toHaveBeenCalledTimes(4);
      expect(connection.send).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 0, { change: 1 }])(
    'consistently delays and retries workspace symbols without openClose %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        connection.request.mockClear();
        const before = Date.now();
        await run(service.workspaceSymbols('fn'));
        expect(connection.request).toHaveBeenCalledTimes(2);
        expect(Date.now() - before).toBe(
          2 * DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS,
        );
      }
      expect(connection.send).not.toHaveBeenCalled();
    },
  );

  it('does not delay or retry an empty query after didChange', async () => {
    connection.request.mockResolvedValue([]);
    await run(service.definitions({ uri, range }));
    connection.request.mockClear();
    fs.writeFileSync(file, 'new');
    const before = Date.now();
    await run(service.definitions({ uri, range }));
    expect(connection.request).toHaveBeenCalledOnce();
    expect(Date.now() - before).toBe(0);
    expectLastSent(withParams(changeParams('new')));
  });

  it('sends the requested hover URI and start position', async () => {
    await hover();
    expect(connection.requests).toEqual([
      {
        method: 'textDocument/hover',
        params: { textDocument: { uri }, position: range.start },
      },
    ]);
  });

  it('retries a failed second-document didOpen at version 1', async () => {
    await hover();
    const [, secondUri] = addFile('other.ts', 'second');
    failNextSend();
    connection.request.mockClear();
    expect(await hover(secondUri)).toBeNull();
    expect(connection.request).not.toHaveBeenCalled();
    connection.send.mockClear();
    expect(await hover(secondUri)).toMatchObject({ contents: 'second' });
    expect(connection.send).toHaveBeenCalledExactlyOnceWith(
      didOpen('second', 1, secondUri),
    );
  });

  it('keeps text and versions independent for two documents on one connection', async () => {
    const [secondFile, secondUri] = addFile('other.ts', 'B');
    await hover();
    await hover(secondUri);
    fs.writeFileSync(secondFile, 'B-two');
    await hover(secondUri);
    await hover();
    expect(connection.send).toHaveBeenCalledTimes(3);
    fs.writeFileSync(file, 'A-two');
    await hover();
    expect(
      connection.send.mock.calls.map(([message]) => [
        message.method,
        message.params,
      ]),
    ).toEqual([
      ['textDocument/didOpen', openParams('old')],
      ['textDocument/didOpen', openParams('B', 1, secondUri)],
      ['textDocument/didChange', changeParams('B-two', 2, secondUri)],
      ['textDocument/didChange', changeParams('A-two')],
    ]);
  });

  it('synchronizes tracked documents before workspace diagnostics', async () => {
    await hover();
    fs.writeFileSync(file, 'new');
    await workspaceDiagnostics();
    expect(connection.events).toEqual([
      'textDocument/didOpen',
      'textDocument/hover',
      'textDocument/didChange',
      'workspace/diagnostic',
    ]);
  });

  it('does not synchronize servers skipped by the workspace diagnostic result limit', async () => {
    const secondConnection = createConnection();
    const secondHandle = { ...handle, connection: secondConnection };
    // SAFETY: Replace only handle discovery with two READY fixtures.
    //
    // 日本語
    // SAFETY はハンドルの探索だけを READY 状態の2つのフィクスチャに差し替える箇所です。
    useHandles([
      ['test', handle],
      ['second', secondHandle],
    ]);
    await hover(uri, 'test');
    await hover(uri, 'second');
    fs.writeFileSync(file, 'changed');
    secondConnection.send.mockClear();
    secondConnection.request.mockClear();
    connection.request.mockResolvedValue({
      items: [
        {
          uri,
          kind: 'full',
          items: [{ range, message: 'error', severity: 1 }],
        },
      ],
    });
    expect(await run(service.workspaceDiagnostics(undefined, 1))).toHaveLength(
      1,
    );
    expect(secondConnection.send).not.toHaveBeenCalled();
    expect(secondConnection.request).not.toHaveBeenCalled();
  });

  function useTypescriptManager() {
    useRealManager();
    handle.config.name = 'typescript';
    vi.spyOn(manager, 'getHandles').mockImplementation(
      () => new Map([['test', handle]]),
    );
  }

  it('forces unchanged TypeScript warmup with a monotonic didChange before retry', async () => {
    useTypescriptManager();
    await run(service.workspaceSymbols('fn'));
    connection.request.mockImplementationOnce(async (method) => {
      connection.events.push(method);
      return { message: 'No Project' };
    });
    await run(service.workspaceSymbols('fn'));
    expect(connection.events).toEqual([
      'textDocument/didOpen',
      'workspace/symbol',
      'workspace/symbol',
      'textDocument/didChange',
      'workspace/symbol',
    ]);
    expectLastSent(withParams(changeParams('old')));
    expect(handle.warmedUp).toBe(true);
  });

  it('warns and latches a TypeScript warmup attempt without notification support', async () => {
    useTypescriptManager();
    handle.textDocumentSync = undefined;
    await run(service.workspaceSymbols('fn'));
    await run(service.workspaceSymbols('fn'));
    expect(handle.warmedUp).toBe(true);
    expect(connection.send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        'typescript warm-up delivered no notification (textDocumentSync=undefined)',
      ),
    );
  });

  it('preserves the extension-derived language ID in a TSX-only warmup', async () => {
    fs.unlinkSync(file);
    const [, tsxUri] = addFile('component.tsx', 'component');
    useTypescriptManager();
    await run(service.workspaceSymbols('fn'));
    expect(connection.send).toHaveBeenCalledExactlyOnceWith(
      didOpen('component', 1, tsxUri, 'typescriptreact'),
    );
  });

  it('reopens current content with a fresh version after connection replacement', async () => {
    await hover();
    fs.writeFileSync(file, 'new');
    await hover();
    const replacement = replaceConnection();
    fs.writeFileSync(file, 'restarted');
    await hover();
    expect(replacement.send).toHaveBeenCalledExactlyOnceWith(
      didOpen('restarted'),
    );
  });

  it('shares warmup state with queries, forced warmup and replacement connections', async () => {
    useTypescriptManager();
    await run(service.workspaceSymbols('fn'));
    await hover();
    expect(connection.send).toHaveBeenCalledOnce();
    fs.writeFileSync(file, 'warmup changed');
    connection.request.mockResolvedValueOnce({ message: 'No Project' });
    await run(service.workspaceSymbols('fn'));
    expect(connection.send).toHaveBeenCalledTimes(2);
    expect(connection.events.slice(-2)).toEqual([
      'textDocument/didChange',
      'workspace/symbol',
    ]);
    await hover();
    expect(connection.send).toHaveBeenCalledTimes(2);
    expectLastSent(didChange('warmup changed'));
    handle.connection = createConnection();
    handle.warmedUp = false;
    fs.writeFileSync(file, 'restarted warmup');
    await run(service.workspaceSymbols('fn'));
    await hover();
    expect(handle.connection.send).toHaveBeenCalledExactlyOnceWith(
      didOpen('restarted warmup'),
    );
  });

  it('retains the unchanged server snapshot when only its sibling reloads', async () => {
    // SAFETY: Use real discovery/reconciliation, stubbing only process startup.
    //
    // 日本語
    // SAFETY は実際の探索と照合を使い、プロセス起動だけをスタブにする箇所です。
    useRealManager();
    const configs = {
      first: { command: 'first' },
      second: { command: 'second' },
    };
    writeLspConfig(configs);
    const unchanged = createConnection();
    // SAFETY: Supply READY connections without launching processes.
    //
    // 日本語
    // SAFETY はプロセスを起動せず、READY 状態の接続を用意する箇所です。
    stubReadyServers((name) =>
      name === 'second' ? unchanged : createConnection(),
    );
    await service.discoverAndPrepare();
    await service.start();
    await hover(uri, 'first');
    await hover(uri, 'second');
    unchanged.send.mockClear();
    writeLspConfig({
      ...configs,
      first: { ...configs.first, settings: { changed: true } },
    });
    const result = await run(service.reinitialize());
    expect(result.reconcile).toMatchObject({
      restarted: ['first'],
      unchanged: ['second'],
    });
    expect(unchanged.send).not.toHaveBeenCalled();
    await hover(uri, 'second');
    expect(unchanged.send).not.toHaveBeenCalled();
    fs.writeFileSync(file, 'changed');
    await hover(uri, 'second');
    expect(unchanged.send).toHaveBeenCalledExactlyOnceWith(
      didChange('changed'),
    );
  });

  it.each(['warmup', 'reopen'])(
    'preserves replayed workspace snapshots after reload during %s',
    async (phase) => {
      useRealManager();
      writeLspConfig({ typescript: { command: 'typescript' } });
      const connections = [connection, createConnection()];
      stubReadyServers(() => connections.shift()!);
      await service.discoverAndPrepare();
      await service.start();
      await hover();
      const active = manager.getHandles().get('typescript')!;
      const replacement = connections[0]!;
      if (phase === 'warmup') active.warmedUp = false;
      else active.connection = createConnection();
      const obsolete = active.connection!;
      const pending = caught(service.workspaceDiagnostics());
      await vi.advanceTimersByTimeAsync(0);
      writeLspConfig({
        typescript: { command: 'typescript', settings: { changed: true } },
      });
      const replayed = nextSend(replacement);
      const reload = service.reinitialize();
      await replayed;
      await vi.runAllTimersAsync();
      await reload;
      expect(await pending).toBeInstanceOf(Error);
      expect(obsolete.request).not.toHaveBeenCalledWith(
        'workspace/diagnostic',
        expect.anything(),
      );
      expect(replacement.request).not.toHaveBeenCalled();
      await hover();
      expect(replacement.send).toHaveBeenCalledOnce();
    },
  );

  it.each(queryMethods)(
    'preserves replayed snapshots when stale %s resumes after reload',
    async (method) => {
      // SAFETY: Access the service's real manager; only process startup is stubbed.
      //
      // 日本語
      // SAFETY はサービスの実際のマネージャーにアクセスし、プロセス起動だけをスタブにする箇所です。
      useRealManager();
      const config = {
        ...handle.config,
        name: 'typescript',
        command: 'typescript',
      };
      manager.setServerConfigs([config]);
      const replacement = createConnection();
      connection.shutdown.mockResolvedValue(undefined);
      // SAFETY: This private method only supplies READY connection fixtures;
      // real reconcile, stop, warmup, and service replay run unchanged.
      //
      // 日本語
      // SAFETY はこのプライベートメソッドで READY 状態の接続フィクスチャだけを用意する箇所です。
      // 照合、停止、ウォームアップ、サービスの再送は実際の処理を実行します。
      stubReadyServers(() =>
        manager.getHandles().get('typescript') === handle
          ? connection
          : replacement,
      );
      handle = manager.getHandles().get('typescript')!;
      await manager.startAll();
      const traversal =
        method === 'incomingCalls' || method === 'outgoingCalls';
      const [oldItem] = traversal ? await prepare() : [];
      if (traversal) {
        expect(oldItem?.documentRevision).toEqual(expect.any(String));
        connection.request.mockClear();
        handle.warmedUp = false;
      }
      const pending = (
        traversal ? service[method](oldItem!) : query(method)
      ).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      );
      expect(connection.send).toHaveBeenCalledOnce();
      expect(connection.request).not.toHaveBeenCalled();

      writeLspConfig({
        typescript: { command: 'typescript', settings: { changed: true } },
      });
      const replayed = nextSend(replacement);
      const reload = service.reinitialize();
      await replayed;
      expect(handle.connection).toBeUndefined();
      expect(manager.getHandles().get('typescript')).not.toBe(handle);
      expect(replacement.send).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(DEFAULT_LSP_WARMUP_DELAY_MS);
      const stale = await pending;
      await run(reload);
      await run(query(method));
      expect(replacement.send).toHaveBeenCalledOnce();
      fs.writeFileSync(file, 'after reload');
      await run(query(method));
      expectLastSent(didChange('after reload'), replacement);
      expect(connection.request).not.toHaveBeenCalled();
      if (traversal) {
        expect(stale.error).toMatchObject(againError());
        await expect(service[method](oldItem!)).rejects.toThrow(AGAIN);
      } else if (method === 'prepareCallHierarchy') {
        expect(stale.error).toMatchObject(againError());
      } else if (method === 'diagnostics') {
        expect(stale.error).toEqual(
          new Error('LSP server typescript connection is no longer active'),
        );
      } else {
        expect(stale.error).toBeUndefined();
        expect(stale.result).toEqual(method === 'hover' ? null : []);
      }
    },
  );

  function queryDiagnosticsTool(
    operation: 'diagnostics' | 'workspaceDiagnostics' = 'diagnostics',
    serverName?: string,
  ) {
    return lspTool()
      .build({
        operation,
        ...(operation === 'diagnostics' ? { filePath: file } : {}),
        ...(serverName ? { serverName } : {}),
      })
      .execute(new AbortController().signal);
  }

  it.each(['unsupported change', 'read failure', 'notification failure'])(
    'reports diagnostics synchronization %s through the actual client and tool',
    async (failure) => {
      if (failure === 'unsupported change') {
        handle.textDocumentSync = { openClose: true, change: 0 };
      }
      connection.request.mockResolvedValue({ kind: 'full', items: [] });
      expect((await run(queryDiagnosticsTool())).llmContent).toMatch(
        /^No diagnostics found/,
      );
      connection.request.mockClear();
      fs.writeFileSync(file, 'new');
      let message: string;
      if (failure === 'read failure') {
        fs.unlinkSync(file);
        message = 'ENOENT';
      } else if (failure === 'notification failure') {
        failNextSend();
        message = 'send failed';
      } else {
        message = 'cannot synchronize changed document';
      }
      const result = await run(queryDiagnosticsTool());
      expect(result.llmContent).toMatch(/^LSP diagnostics failed:/);
      expect(result.llmContent).toContain(message);
      expect(result.returnDisplay).toBe(result.llmContent);
      expect(result.llmContent).not.toContain('No diagnostics found');
      expect(connection.request).not.toHaveBeenCalled();
    },
  );

  it.each(['EBUSY', 'ENOENT', 'unsupported change'])(
    'reopens a document after %s before reporting workspace diagnostics',
    async (failure) => {
      if (failure === 'unsupported change')
        handle.textDocumentSync = { openClose: true, change: 0 };
      let serverText: string | undefined;
      connection.send.mockImplementation((message) => {
        const document = (message.params as { textDocument: { text?: string } })
          .textDocument;
        if (message.method === 'textDocument/didOpen')
          serverText = document.text;
        if (message.method === 'textDocument/didClose') serverText = undefined;
        connection.events.push(message.method!);
      });
      connection.request.mockImplementation(async (method) => {
        connection.events.push(method);
        return method === 'workspace/diagnostic'
          ? {
              items:
                serverText === undefined
                  ? []
                  : [
                      {
                        uri,
                        kind: 'full',
                        items: [
                          {
                            range,
                            severity: 1,
                            message: `error in ${serverText}`,
                          },
                        ],
                      },
                    ],
            }
          : { contents: serverText };
      });
      await hover();
      const read = vi.spyOn(fs, 'readFileSync');
      if (failure === 'EBUSY')
        read.mockImplementationOnce(() => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        });
      else if (failure === 'ENOENT') fs.unlinkSync(file);
      else fs.writeFileSync(file, 'new');
      try {
        const result = await run(queryDiagnosticsTool('workspaceDiagnostics'));
        expect(result.llmContent).toContain(
          'LSP workspace diagnostics failed:',
        );
        expect(result.llmContent).not.toContain('No diagnostics found');
      } finally {
        read.mockRestore();
      }
      expect(serverText).toBeUndefined();
      expectLastSent(
        expect.objectContaining({ method: 'textDocument/didClose' }),
      );
      fs.writeFileSync(file, 'new');
      connection.events.length = 0;
      const recovered = await run(queryDiagnosticsTool('workspaceDiagnostics'));
      expect(recovered.llmContent).toContain('error in new');
      expect(connection.events).toEqual([
        'textDocument/didOpen',
        'workspace/diagnostic',
      ]);
      expectLastSent(withParams(openParams('new', 2)));
    },
  );

  it.each([false, true])(
    'bounds consecutive read failures and preserves siblings after connection replacement: %s',
    async (replace) => {
      const [, otherUri] = await trackOther();
      const active = replace ? createConnection() : connection;
      handle.connection = active;
      fs.unlinkSync(file);
      await expect(run(service.diagnostics(uri))).rejects.toThrow('ENOENT');
      await expect(run(service.diagnostics(uri))).rejects.toThrow('ENOENT');
      await workspaceDiagnostics();
      expect(
        active.requests.some(({ method }) => method === 'workspace/diagnostic'),
      ).toBe(true);
      expect(active.send).toHaveBeenCalledWith(didOpen('other', 1, otherUri));
      fs.writeFileSync(file, 'restored');
      active.send.mockClear();
      await workspaceDiagnostics();
      expect(active.send).not.toHaveBeenCalled();
      await run(service.diagnostics(uri));
      expect(active.send).toHaveBeenCalledWith(
        didOpen('restored', replace ? 1 : 2),
      );
    },
  );

  it('does not track an unreadable first query', async () => {
    fs.unlinkSync(file);
    await expect(run(service.diagnostics(uri))).rejects.toThrow('ENOENT');
    await workspaceDiagnostics();
    expect(connection.send).not.toHaveBeenCalled();
  });

  it('resets read failures after a successful read even when the reopen send fails', async () => {
    await hover();
    fs.unlinkSync(file);
    await expect(run(service.diagnostics(uri))).rejects.toThrow('ENOENT');
    fs.writeFileSync(file, 'restored');
    failNextSend();
    await expect(run(service.diagnostics(uri))).rejects.toThrow('send failed');
    fs.unlinkSync(file);
    await expect(run(service.diagnostics(uri))).rejects.toThrow('ENOENT');
    fs.writeFileSync(file, 'restored');
    connection.send.mockClear();
    await workspaceDiagnostics();
    expect(connection.send).toHaveBeenCalledWith(didOpen('restored', 2));
  });

  it.each([
    { items: [] },
    { items: [{ range, severity: 1, message: 'first server diagnostic' }] },
  ])(
    'rejects partial diagnostics after an earlier server returned $items',
    async ({ items }) => {
      const secondConnection = createConnection();
      const secondHandle = {
        ...handle,
        connection: secondConnection,
        textDocumentSync: { openClose: true, change: 0 as const },
      };
      useHandles([
        ['test', handle],
        ['second', secondHandle],
      ]);
      connection.request.mockResolvedValue({ kind: 'full', items });
      secondConnection.request.mockResolvedValue({ kind: 'full', items: [] });
      await run(service.diagnostics(uri));
      connection.request.mockClear();
      secondConnection.request.mockClear();
      fs.writeFileSync(file, 'new');
      const result = await run(queryDiagnosticsTool());
      expect(connection.request).toHaveBeenCalledOnce();
      expect(secondConnection.request).not.toHaveBeenCalled();
      expect(result.llmContent).toMatch(/^LSP diagnostics failed:/);
      expect(result.llmContent).toContain(
        'LSP server second cannot synchronize',
      );
      expect(result.llmContent).not.toContain('first server diagnostic');
      expect(result.llmContent).not.toContain('No diagnostics found');
    },
  );

  describe.each([false, true])(
    'workspace diagnostics synchronization with earlier results: %s',
    (withEarlierResults) => {
      it.each(['deleted file', 'notification failure', 'unsupported change'])(
        'rejects %s through the actual client and tool',
        async (failure) => {
          if (failure === 'unsupported change') {
            handle.textDocumentSync = { openClose: true, change: 0 };
          }
          await hover();
          const earlierConnection = createConnection();
          useHandles([
            ['earlier', { ...handle, connection: earlierConnection }],
            ['test', handle],
          ]);
          earlierConnection.request.mockResolvedValue({
            items: withEarlierResults
              ? [
                  {
                    uri,
                    kind: 'full',
                    items: [
                      { range, severity: 1, message: 'earlier diagnostic' },
                    ],
                  },
                ]
              : [],
          });
          connection.request.mockClear();
          fs.writeFileSync(file, 'new');
          let message: string;
          if (failure === 'deleted file') {
            fs.unlinkSync(file);
            message = 'ENOENT';
          } else if (failure === 'notification failure') {
            connection.send.mockImplementation(() => {
              throw new Error('send failed');
            });
            message = 'send failed';
          } else {
            message = 'cannot synchronize changed document';
          }

          await expect(
            run(new NativeLspClient(service).workspaceDiagnostics()),
          ).rejects.toThrow(message);
          // Recreate the failure for the tool after checking recovery independently.
          //
          // 日本語
          // 復旧を単独で確認した後、ツール側のテスト用に障害を再現します。
          if (failure !== 'notification failure') {
            if (failure === 'deleted file') fs.writeFileSync(file, 'new');
            await workspaceDiagnostics();
            expect(connection.request).toHaveBeenCalledOnce();
            if (failure === 'deleted file') fs.unlinkSync(file);
            else fs.writeFileSync(file, 'another edit');
            connection.request.mockClear();
          }
          const result = await run(
            queryDiagnosticsTool('workspaceDiagnostics'),
          );
          expect(result.llmContent).toMatch(
            /^LSP workspace diagnostics failed:/,
          );
          expect(result.llmContent).toContain(message);
          expect(result.returnDisplay).toBe(result.llmContent);
          expect(result.llmContent).not.toContain('No diagnostics found');
          expect(result.llmContent).not.toContain('earlier diagnostic');
          expect(connection.request).not.toHaveBeenCalled();
          expect(earlierConnection.request).toHaveBeenCalledTimes(
            failure === 'notification failure' ? 2 : 3,
          );
          if (withEarlierResults) {
            expect(earlierConnection.request).toHaveBeenCalledWith(
              'workspace/diagnostic',
              { previousResultIds: [] },
            );
          }
        },
      );
    },
  );

  it('rejects a failed workspace diagnostics pull instead of reporting clean', async () => {
    await hover();
    const error = new Error('unsupported workspace pull diagnostics');
    connection.request.mockRejectedValue(error);
    await expect(workspaceDiagnostics()).rejects.toThrow(
      'unsupported workspace pull diagnostics',
    );
    expect(logger.warn).toHaveBeenLastCalledWith(
      'LSP workspace/diagnostic failed for test:',
      error,
    );
  });

  it('rejects a failed diagnostics pull instead of reporting clean', async () => {
    const error = new Error('unsupported pull diagnostics');
    connection.request.mockRejectedValue(error);
    await expect(run(service.diagnostics(uri))).rejects.toThrow(
      'unsupported pull diagnostics',
    );
    expect(logger.warn).toHaveBeenLastCalledWith(
      'LSP textDocument/diagnostic failed for test:',
      error,
    );
  });

  it('does not issue a document request on an initial read failure', async () => {
    fs.unlinkSync(file);
    expect(await hover()).toBeNull();
    expect(connection.send).not.toHaveBeenCalled();
    expect(connection.request).not.toHaveBeenCalled();
  });

  it('does not advance state when a change notification throws', async () => {
    await hover();
    connection.request.mockClear();
    fs.writeFileSync(file, 'new');
    failNextSend();
    expect(await hover()).toBeNull();
    expect(connection.request).not.toHaveBeenCalled();
    expect(await hover()).toMatchObject({ contents: 'new' });
    expectLastSent(withParams(changeParams('new')));
  });

  it.each(queryMethods)(
    'skips %s when disk reads fail and retries sync after recovery',
    async (method) => {
      await run(query(method));
      const traversal =
        method === 'incomingCalls' || method === 'outgoingCalls';
      const [oldItem] = traversal ? await prepare() : [];
      connection.request.mockClear();
      fs.unlinkSync(file);
      if (traversal) {
        await expect(service[method](oldItem!)).rejects.toThrow(AGAIN);
        await expect(query(method)).rejects.toThrow();
      } else if (method === 'diagnostics') {
        await expect(query(method)).rejects.toThrow('ENOENT');
      } else {
        await run(query(method));
      }
      expect(connection.request).not.toHaveBeenCalled();
      fs.writeFileSync(file, 'recovered');
      await run(query(method));
      expectLastSent(withParams(openParams('recovered', 2)));
    },
  );
  it('preserves own __proto__ keys in canonical JSON', () => {
    const value = JSON.parse('{"__proto__":{"x":1},"kind":12}');
    expect(Object.hasOwn(sortJsonValue(value) as object, '__proto__')).toBe(
      true,
    );
    expect(JSON.stringify(sortJsonValue(value))).toBe(
      '{"__proto__":{"x":1},"kind":12}',
    );
  });

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'signs previously delivered cross-file prepare for %s without a supplemental request',
    async (method) => {
      const [, secondUri] = addFile('decl.ts', 'declaration');
      await hover(secondUri);
      connection.send.mockClear();
      connection.request.mockClear();
      connection.request.mockImplementation(async (name) =>
        name === 'textDocument/prepareCallHierarchy'
          ? [
              {
                name: 'fn',
                kind: 12,
                uri: secondUri,
                range,
                selectionRange: range,
              },
            ]
          : [],
      );
      const [item] = await prepare();
      expect(item?.documentRevision).toEqual(expect.any(String));
      expect(connection.request.mock.calls).toEqual([
        [
          'textDocument/prepareCallHierarchy',
          { textDocument: { uri }, position: range.start },
        ],
      ]);
      // Certifying a result's own file is read-only: the query target's own open
      // is the only notification the signing path may produce.
      //
      // 日本語
      // 結果項目自身のファイルの証明は読み取り専用です。
      // 署名経路が送信できる通知は、クエリ対象自身を開く通知だけです。
      expect(
        connection.send.mock.calls.map(([message]) => [
          message.method,
          docUri(message),
        ]),
      ).toEqual([['textDocument/didOpen', uri]]);
      await run<unknown>(service[method](JSON.parse(JSON.stringify(item))));
      expect(connection.request).toHaveBeenLastCalledWith(
        `callHierarchy/${method}`,
        expect.any(Object),
      );
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'leaves an unobserved cross-file response unsigned and guides %s recovery',
    async (method) => {
      const [, declUri] = addFile('decl.ts', '\n\nfunction current() {}');
      connection.request.mockImplementation(async (name, params) =>
        name === 'textDocument/prepareCallHierarchy'
          ? [
              {
                name:
                  (params as { textDocument: { uri: string } }).textDocument
                    .uri === declUri
                    ? 'current'
                    : 'old',
                kind: 12,
                uri: declUri,
                range,
                selectionRange: range,
              },
            ]
          : [],
      );
      const [item] = await prepare();
      expect(item?.documentRevision).toBeUndefined();
      expect(connection.send).toHaveBeenCalledOnce();
      expect(connection.send).toHaveBeenCalledWith(didOpen('old'));
      expect(connection.request).toHaveBeenCalledOnce();
      connection.request.mockClear();
      await expect(run<unknown>(service[method](item!))).rejects.toThrow(
        declUri,
      );
      expect(connection.request).not.toHaveBeenCalled();
      const [fresh] = await prepare(declUri);
      expect(fresh?.documentRevision).toEqual(expect.any(String));
      await run<unknown>(service[method](fresh!));
      expect(connection.request).toHaveBeenLastCalledWith(
        `callHierarchy/${method}`,
        expect.any(Object),
      );
    },
  );

  it('names the unobserved file for a delivered-then-closed cross-file item', async () => {
    const [decl, declUri] = addFile('decl.ts', 'declaration');
    // Track decl.ts, then make it unreadable so synchronization closes it while
    // retaining its lifecycle version, then restore it byte-identical.
    //
    // 日本語
    // decl.ts を追跡してから読み取り不可にし、同期で閉じられる状態にします。
    // ライフサイクルのバージョンを維持したまま、後でファイルを同じバイト列に復元します。
    await hover(declUri);
    fs.unlinkSync(decl);
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    fs.writeFileSync(decl, 'declaration');
    // A prepare rooted at main.ts returns a cross-file item pointing at decl.ts.
    //
    // 日本語
    // main.ts を起点に準備すると、decl.ts を指す別ファイルの項目が返ります。
    connection.request.mockImplementation(async (name) =>
      name === 'textDocument/prepareCallHierarchy'
        ? [{ name: 'fn', kind: 12, uri: declUri, range, selectionRange: range }]
        : [],
    );
    const [item] = await prepare();
    expect(item?.documentRevision).toBeUndefined();
    connection.request.mockClear();
    // The rejection must name decl.ts (the item's own file) so the model prepares
    // there; a generic stale error only re-syncs main.ts and reproduces the item.
    //
    // 日本語
    // 拒否時に項目自身のファイル decl.ts を示し、モデルがそこで準備し直せるようにします。
    // 汎用の無効化エラーだけでは main.ts が再同期されるだけで、同じ項目が返ります。
    const error = await service.incomingCalls(item!).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(error?.message).toContain(declUri);
    expect(error?.message).toContain(AGAIN);
    expect(connection.request).not.toHaveBeenCalled();
    // Loop exit: preparing inside decl.ts re-opens it, so traversal then succeeds.
    //
    // 日本語
    // decl.ts 内で準備し直すと再度開かれるので、たどる操作が成功してループを抜けます。
    const [fresh] = await prepare(declUri);
    expect(fresh?.documentRevision).toEqual(expect.any(String));
    await run(service.incomingCalls(fresh!));
  });

  it.each(
    (['incomingCalls', 'outgoingCalls'] as const).flatMap((method) =>
      ['drift', 'delete'].map((change) => ({ method, change })),
    ),
  )(
    'keeps healthy siblings and leaves $change nested $method items unsigned',
    async ({ method, change }) => {
      const [second, secondUri] = addFile('other.ts', 'other');
      await hover(secondUri);
      const [item] = await prepare();
      if (change === 'delete') fs.unlinkSync(second);
      else fs.writeFileSync(second, 'changed');
      const key = method === 'incomingCalls' ? 'from' : 'to';
      connection.request.mockResolvedValueOnce([
        { [key]: { ...item, kind: 12, uri: secondUri }, fromRanges: [range] },
        { [key]: { ...item, kind: 12 }, fromRanges: [range] },
      ]);
      const calls = (await run<unknown>(service[method](item!))) as Array<
        Record<string, LspCallHierarchyItem>
      >;
      expect(calls).toHaveLength(2);
      expect(calls[0]![key]!.documentRevision).toBeUndefined();
      expect(calls[1]![key]!.documentRevision).toEqual(expect.any(String));
    },
  );

  it.each(
    (['incomingCalls', 'outgoingCalls'] as const).flatMap((method) =>
      [0, 2].map((count) => ({ method, count })),
    ),
  )(
    'rejects $method routing with $count ready servers and accepts explicit routing',
    async ({ method, count }) => {
      const [item] = await prepare();
      const second = createConnection();
      useHandles(
        count === 0
          ? []
          : [
              ['test', handle],
              ['second', { ...handle, connection: second }],
            ],
      );
      connection.request.mockClear();
      await expect(
        service[method]({ ...item!, serverName: undefined }),
      ).rejects.toThrow(AGAIN);
      expect(connection.request).not.toHaveBeenCalled();
      expect(second.request).not.toHaveBeenCalled();
      if (count === 2) {
        await run<unknown>(service[method](item!, 'test'));
        expect(connection.request).toHaveBeenCalledOnce();
        expect(second.request).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'gives non-retryable guidance for non-file %s',
    async (method) => {
      const [item] = await run(
        service.prepareCallHierarchy({
          uri: 'jdt://contents/Foo.class',
          range,
        }),
      );
      expect(item?.documentRevision).toBeUndefined();
      await expect(service[method](item!)).rejects.toThrow(
        'cannot be traversed',
      );
      await expect(service[method](item!)).rejects.not.toThrow(AGAIN);
      expect(connection.send).not.toHaveBeenCalled();
      expect(connection.request).toHaveBeenCalledOnce();
    },
  );

  it.each(['hover', 'references', 'diagnostics'] as const)(
    'passes non-file URIs to %s without reading or notifying',
    async (method) => {
      const virtualUri = 'jdt://contents/Foo.java?=%2Fsrc';
      const read = vi.spyOn(fs, 'readFileSync');
      try {
        await run<unknown>(
          method === 'diagnostics'
            ? service.diagnostics(virtualUri)
            : service[method]({ uri: virtualUri, range }),
        );
        expect(read).not.toHaveBeenCalled();
        expect(connection.send).not.toHaveBeenCalled();
        expect(connection.request).toHaveBeenCalledWith(
          `textDocument/${method === 'diagnostics' ? 'diagnostic' : method}`,
          expect.objectContaining({ textDocument: { uri: virtualUri } }),
        );
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each([undefined, { change: 1 }, { openClose: false, change: 2 }])(
    'does not read discarded target text with sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync;
      const read = vi.spyOn(fs, 'readFileSync');
      try {
        await hover();
        expect(read).not.toHaveBeenCalled();
        fs.unlinkSync(file);
        await hover();
        expect(connection.request).toHaveBeenCalledTimes(2);
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each([1, undefined])(
    'continues workspace symbols after optional warmup read failure with sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync;
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(directory, 'missing'), file);
      connection.request.mockResolvedValue([]);
      const before = Date.now();
      expect(await run(service.workspaceSymbols('fn'))).toHaveLength(0);
      // A failed warmup must not enable the empty-result retry: one request and no
      // DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS spent on a document never delivered.
      //
      // 日本語
      // ウォームアップが失敗したときは空応答を再試行しません。リクエストは1回だけです。
      // 未送信のドキュメントについて DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS の間待つこともありません。
      expect(Date.now() - before).toBe(0);
      expect(connection.request).toHaveBeenCalledExactlyOnceWith(
        'workspace/symbol',
        { query: 'fn' },
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('workspace symbol warmup skipped'),
        expect.anything(),
      );
    },
  );

  it('caches successful disk-reading discovery but recovers removed candidates and replacement connections', async () => {
    handle.textDocumentSync = undefined;
    const discovery = spyDiscovery();
    await run(service.workspaceSymbols('fn'));
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(1);
    fs.unlinkSync(file);
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(2);
    fs.writeFileSync(file, 'restored');
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(3);
    handle.connection = createConnection();
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(4);
    expect(connection.send).not.toHaveBeenCalled();
  });

  it('takes the tracking-server warmed fast path and reopens after replacement', async () => {
    const discovery = spyDiscovery();
    let before = Date.now();
    await run(service.workspaceSymbols('fn'));
    expect(Date.now() - before).toBe(
      DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS +
        2 * DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS,
    );
    connection.request.mockClear();
    connection.send.mockClear();
    before = Date.now();
    await run(service.workspaceSymbols('fn'));
    expect(Date.now() - before).toBe(
      DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS,
    );
    expect(connection.request).toHaveBeenCalledTimes(2);
    expect(connection.send).not.toHaveBeenCalled();
    expect(discovery).toHaveBeenCalledTimes(1);
    const replacement = replaceConnection();
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(2);
    expect(replacement.send).toHaveBeenCalledOnce();
    expect(replacement.request).toHaveBeenCalledTimes(2);
  });

  it('reports a connection replaced during the symbol warmup delay as not warmed', async () => {
    const pending = service.workspaceSymbols('fn');
    // Advance past the open delay so the warmup delay is the pending await, then
    // replace the connection inside that window.
    //
    // 日本語
    // ドキュメントを開くまでの遅延を終わらせ、ウォームアップの待ち時間に入るまで進めます。
    // その待ち時間中に接続を差し替えます。
    await vi.advanceTimersByTimeAsync(DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS);
    const replacement = replaceConnection();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual([]);
    // The replacement received no document, so it must not be reported warm: the
    // empty-result retry is skipped and workspace/symbol is requested exactly once.
    //
    // 日本語
    // 差し替え先にはドキュメントが届いていないため、ウォームアップ済みにはできません。
    // 空応答の再試行は行わず、workspace/symbol をちょうど1回だけ要求します。
    expect(
      replacement.request.mock.calls.filter(
        ([method]) => method === 'workspace/symbol',
      ),
    ).toHaveLength(1);
  });

  it('rediscovers when a cached symbol warmup candidate stops being a file', async () => {
    // openClose:false leaves the warmup candidate untracked, so the warmed fast
    // path does not short-circuit and the cache is revalidated on the next call.
    //
    // 日本語
    // openClose:false ではウォームアップ候補が追跡対象に入りません。
    // ウォームアップ済みとして早期に返さず、次の呼び出しでキャッシュを再検証します。
    handle.textDocumentSync = { change: 1 };
    const discovery = spyDiscovery();
    // Only main.ts exists, so the first discovery caches it deterministically
    // (readdir order is not alphabetical; a pre-seeded sibling could win).
    //
    // 日本語
    // main.ts だけが存在するので、最初の探索で確実にキャッシュされます。
    // readdir はアルファベット順とは限らず、同じ階層に別のファイルを置くとそちらが選ばれることがあります。
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(1);
    // main.ts becomes a directory of the same name: accessSync(R_OK) still passes
    // for a readable directory, but it is no longer a usable file. other.ts gives
    // the re-run discovery a readable candidate to settle on.
    //
    // 日本語
    // main.ts を同名のディレクトリに置き換えます。読み取り可能なディレクトリは accessSync(R_OK) を通過しますが、
    // ファイルとしては使えません。other.ts を用意することで、
    // 再探索で選べる読み取り可能な候補ができます。
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(directory, 'other.ts'), 'other');
    discovery.mockClear();
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(1);
  });

  it('drops a cached symbol warmup candidate outside the current workspace roots', async () => {
    handle.textDocumentSync = { change: 1 };
    const discovery = spyDiscovery();
    await run(service.workspaceSymbols('fn'));
    expect(discovery).toHaveBeenCalledTimes(1);
    // A runtime directory removal does not replace the connection, so the WeakMap
    // entry survives and must be revalidated against the current roots.
    //
    // 日本語
    // 実行中にディレクトリを取り除いても接続は差し替わりません。
    // WeakMap の項目は残るため、現在のルートに照らして再検証が必要です。
    const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-root-'));
    fs.writeFileSync(path.join(secondRoot, 'other.ts'), 'other');
    (
      service as unknown as { workspaceContext: WorkspaceContext }
    ).workspaceContext = {
      getDirectories: () => [secondRoot],
    } as unknown as WorkspaceContext;
    discovery.mockClear();
    await run(service.workspaceSymbols('fn'));
    // main.ts is still a readable file but no longer under a workspace root, so
    // the stale entry is dropped and discovery re-runs inside the remaining root.
    //
    // 日本語
    // main.ts は読み取れますが、現在はワークスペースルートの配下にありません。
    // 古い項目を破棄し、残っているルート内で探索し直します。
    expect(discovery).toHaveBeenCalledTimes(1);
    fs.rmSync(secondRoot, { recursive: true, force: true });
  });

  it.each([1, { openClose: true, change: 0 }])(
    'settles already-current TypeScript warmup without unsupported warning %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync;
      await hover();
      useTypescriptManager();
      const before = Date.now();
      await run(service.workspaceSymbols('fn'));
      expect(Date.now() - before).toBe(DEFAULT_LSP_WARMUP_DELAY_MS);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(handle.warmedUp).toBe(true);
      expect(connection.send).toHaveBeenCalledOnce();
    },
  );

  it.each([{ openClose: true, change: 0 }, { openClose: true }])(
    'latches unsupported forced unchanged No Project warmup %j',
    async (sync) => {
      useTypescriptManager();
      handle.textDocumentSync = sync as LspTextDocumentSync;
      await run(service.workspaceSymbols('fn'));
      connection.request.mockResolvedValueOnce({ message: 'No Project' });
      await run(service.workspaceSymbols('fn'));
      expect(connection.request).toHaveBeenCalledTimes(3);
      expect(connection.send).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('warm-up delivered no notification'),
      );
      expect(handle.warmedUp).toBe(true);
    },
  );

  it('retries genuine TypeScript callback failures instead of latching them', async () => {
    useTypescriptManager();
    failNextSend();
    await run(service.workspaceSymbols('fn'));
    expect(handle.warmedUp).not.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'TypeScript server warm-up failed:',
      expect.any(Error),
    );
    await run(service.workspaceSymbols('fn'));
    expect(handle.warmedUp).toBe(true);
    expect(connection.send).toHaveBeenCalledTimes(2);
  });

  it.each(['read', 'unsupported'])(
    'closes %s failures and never revives old same-text hierarchy tokens',
    async (failure) => {
      if (failure === 'unsupported')
        handle.textDocumentSync = { openClose: true, change: 0 };
      const [item] = await prepare();
      if (failure === 'read') fs.unlinkSync(file);
      else fs.writeFileSync(file, 'changed');
      await expect(workspaceDiagnostics()).rejects.toThrow();
      expectLastSent({
        jsonrpc: '2.0',
        method: 'textDocument/didClose',
        params: { textDocument: { uri } },
      });
      fs.writeFileSync(file, 'old');
      const [fresh] = await prepare();
      expect(fresh?.documentRevision).not.toBe(item?.documentRevision);
      expectLastSent(didOpen('old', 2));
      await expect(service.incomingCalls(item!)).rejects.toThrow(AGAIN);
      await run(service.incomingCalls(fresh!));
    },
  );

  it.each(['recover', 'replace'])(
    'retries failed closes without duplicate opens then %s',
    async (action) => {
      const [item] = await prepare();
      fs.unlinkSync(file);
      const send = connection.send.getMockImplementation()!;
      connection.send.mockImplementation((message) => {
        if (message.method === 'textDocument/didClose')
          throw new Error('close failed');
        send(message);
      });
      await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
      fs.writeFileSync(file, 'old');
      await expect(workspaceDiagnostics()).rejects.toThrow(
        /still cannot close/,
      );
      expect(await hover()).toBeNull();
      expect(
        connection.send.mock.calls.filter(
          ([message]) => message.method === 'textDocument/didOpen',
        ),
      ).toHaveLength(1);
      expect(openedDocuments().get('test')?.has(uri)).toBeFalsy();
      if (action === 'recover') connection.send.mockImplementation(send);
      else handle.connection = createConnection();
      await workspaceDiagnostics();
      await hover();
      await expect(service.incomingCalls(item!)).rejects.toThrow(AGAIN);
      if (action === 'replace')
        expect(handle.connection!.send).not.toHaveBeenCalledWith(
          expect.objectContaining({ method: 'textDocument/didClose' }),
        );
    },
  );

  it('settles all workspace reopened documents once but not ordinary changes', async () => {
    const [other] = await trackOther();
    const replacement = replaceConnection();
    const sentAt: number[] = [];
    const requestedAt: number[] = [];
    const send = replacement.send.getMockImplementation()!;
    replacement.send.mockImplementation((message) => {
      sentAt.push(Date.now());
      send(message);
    });
    replacement.request.mockImplementation(async () => {
      requestedAt.push(Date.now());
      return { items: [] };
    });
    const before = Date.now();
    await workspaceDiagnostics();
    expect(replacement.send).toHaveBeenCalledTimes(2);
    expect(Date.now() - before).toBe(DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS);
    expect(requestedAt[0]! - sentAt[1]!).toBe(
      DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS,
    );
    expect(replacement.request).toHaveBeenCalledOnce();
    fs.writeFileSync(file, 'new');
    fs.writeFileSync(other, 'new');
    const changed = Date.now();
    await workspaceDiagnostics();
    expect(Date.now() - changed).toBe(0);
    expect(replacement.send).toHaveBeenCalledTimes(4);
    expect(requestedAt[1]! - sentAt[3]!).toBe(0);
  });

  it('delivers workspace survivors before rejecting an unreadable tracked file', async () => {
    // Track main.ts first, then other.ts, so main.ts is the first-tracked URI.
    //
    // 日本語
    // main.ts、other.ts の順に追跡し、main.ts の URI を最初に登録します。
    const [, otherUri] = await trackOther();
    fs.unlinkSync(file);
    const replacement = replaceConnection();
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    // The survivor must still reach the replacement connection even though the
    // first-tracked file aborted its own sync; without per-URI isolation the
    // throw strands every URI queued behind it and the sweep reports clean.
    //
    // 日本語
    // 最初に追跡したファイルの同期が中断しても、残りのファイルは差し替え先の接続に届く必要があります。
    // URI ごとに失敗を隔離しなければ、例外を投げたファイルより後ろの URI がすべて取り残され、
    // 一括確認が問題なしと報告してしまいます。
    expect(
      replacement.send.mock.calls.map(([message]) => [
        message.method,
        docUri(message),
      ]),
    ).toEqual([['textDocument/didOpen', otherUri]]);
    // A second sweep must still track the survivor rather than strand it.
    //
    // 日本語
    // 2回目の一括確認でも残ったファイルを追跡し続ける必要があります。
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    await workspaceDiagnostics();
    expect(openedDocuments().get('test')?.has(otherUri)).toBe(true);
  });

  it('replays every tracked document after a TypeScript crash restart', async () => {
    useTypescriptManager();
    // Pin the warmup candidate so the assertion cannot be satisfied by the warmup
    // opening the file the durable replay set is also expected to re-deliver.
    //
    // 日本語
    // 検証対象をウォームアップで開いただけでもアサーションが通らないように、ウォームアップ候補を固定します。
    // このテストでは対象ファイルを保持済みの再送集合から改めて送ることを確認します。
    vi.spyOn(
      manager as unknown as { findFirstTypescriptFile(): string | undefined },
      'findFirstTypescriptFile',
    ).mockReturnValue(file);
    const [, otherUri] = await trackOther();
    // Simulate an in-place crash restart: a new connection on the same handle and
    // a cleared warmup latch, without notifying the service.
    //
    // 日本語
    // サービスに通知せず、同じハンドルでクラッシュ後の再起動を再現します。
    // 接続を更新し、ウォームアップ済みのフラグを解除します。
    const replacement = replaceConnection();
    // An ordinary query after the restart parks the pre-swap URIs in the durable
    // set and re-opens only its own target; the sweep must replay the rest from there.
    //
    // 日本語
    // 再起動後の通常クエリでは、差し替え前の URI を保持済みの再送集合へ移します。
    // クエリは自分の対象だけを開き直します。一括確認が集合の残りを再送する必要があります。
    await hover();
    handle.warmedUp = false;
    await workspaceDiagnostics();
    // The warmup's own connection-change reset must not wipe the tracked set: both
    // previously tracked URIs reach the replacement before workspace/diagnostic is issued.
    //
    // 日本語
    // ウォームアップ中に接続が変わって状態をリセットしても、追跡集合は保持される必要があります。
    // workspace/diagnostic の要求前に、追跡済みの2つの URI が差し替え先へ届きます。
    expect(new Set(openedUris(replacement))).toEqual(new Set([uri, otherUri]));
    expect(replacement.events.indexOf('workspace/diagnostic')).toBeGreaterThan(
      replacement.events.lastIndexOf('textDocument/didOpen'),
    );
  });

  it('replays tracked documents wiped by an earlier query on a replaced connection', async () => {
    const [, otherUri] = await trackOther();
    const replacement = replaceConnection();
    // An ordinary non-TypeScript workspaceSymbol query on the replaced connection
    // triggers the connection-change reset; the replay set must survive it so a
    // later workspaceDiagnostics still re-opens both documents.
    //
    // 日本語
    // 差し替え後に TypeScript 以外の通常の workspaceSymbol クエリを実行すると、
    // 接続変更によるリセットが発生します。再送集合はこのリセット後も残り、
    // 後続の workspaceDiagnostics で両方のドキュメントが開き直されます。
    await run(service.workspaceSymbols('fn'));
    await workspaceDiagnostics();
    expect(new Set(openedUris(replacement))).toEqual(new Set([uri, otherUri]));
  });

  it('re-delivers a URI whose first send failed on a replaced connection', async () => {
    await trackOther();
    const replacement = replaceConnection();
    // The replacement connection's first didOpen throws once: the reset inside
    // workspaceDiagnostics must park the wiped URIs for the next sweep.
    //
    // 日本語
    // 差し替え先の接続への最初の didOpen だけが例外を投げます。
    // workspaceDiagnostics 内のリセットは、消去された URI を次の一括確認用に保持する必要があります。
    failNextSend('write EPIPE', replacement);
    await expect(workspaceDiagnostics()).rejects.toThrow('write EPIPE');
    const afterFirst = replacement.send.mock.calls.length;
    await workspaceDiagnostics();
    expect(
      replacement.send.mock.calls
        .slice(afterFirst)
        .map(([message]) => [message.method, docUri(message)]),
    ).toEqual([['textDocument/didOpen', uri]]);
  });

  it('evicts a never-delivered unreadable URI so later sweeps resolve', async () => {
    const [, otherUri] = await trackOther();
    const replacement = replaceConnection();
    // An ordinary query parks both pre-swap URIs, then only its own target is
    // delivered; the unreadable one must be evicted instead of wedging every sweep.
    //
    // 日本語
    // 通常クエリは差し替え前の2つの URI を保留し、自分の対象だけを配信します。
    // 読み取れない方は、後続の一括確認を毎回止めないよう追跡から除外します。
    await hover(otherUri);
    fs.unlinkSync(file);
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    await workspaceDiagnostics();
    expect(replacement.requests.map(({ method }) => method)).toContain(
      'workspace/diagnostic',
    );
  });

  it('rejects workspace connection replacement during reopen settling', async () => {
    await hover();
    const replacement = replaceConnection();
    const pending = caught(service.workspaceDiagnostics());
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.send).toHaveBeenCalledOnce();
    const third = createConnection();
    handle.connection = third;
    await vi.runAllTimersAsync();
    expect(await pending).toBeInstanceOf(Error);
    expect(replacement.request).not.toHaveBeenCalled();
    expect(third.request).not.toHaveBeenCalled();
  });

  it.each([1, undefined])(
    'bounds hierarchy reads per checkpoint not per result with sync %j',
    async (sync) => {
      handle.textDocumentSync = sync as LspTextDocumentSync;
      fs.writeFileSync(file, 'x'.repeat(300 * 1024));
      const [item] = await prepare();
      connection.request.mockResolvedValueOnce(
        Array.from({ length: 20 }, (_, index) => ({
          from: { ...item, name: `fn${index}`, kind: 12 },
          fromRanges: [range],
        })),
      );
      const read = vi.spyOn(fs, 'readFileSync');
      const hash = vi.spyOn(crypto, 'createHash');
      const hmac = vi.spyOn(crypto, 'createHmac');
      try {
        const calls = await run(service.incomingCalls(item!));
        expect(hash).toHaveBeenCalledTimes(sync === 1 ? 0 : 1);
        expect(hmac).toHaveBeenCalledTimes(23);
        expect(calls).toHaveLength(20);
        expect(
          calls.every((call) => typeof call.from.documentRevision === 'string'),
        ).toBe(true);
        expect(
          read.mock.calls.filter(([target]) => target === file),
        ).toHaveLength(3);
      } finally {
        read.mockRestore();
        hash.mockRestore();
        hmac.mockRestore();
      }
    },
  );
  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'fails loudly when the %s test helper cannot prepare',
    async (method) => {
      connection.request.mockResolvedValue([]);
      await expect(run(query(method))).rejects.toThrow(
        `prepareCallHierarchy returned no item for ${method}`,
      );
      expect(
        connection.request.mock.calls.every(
          ([name]) => name === 'textDocument/prepareCallHierarchy',
        ),
      ).toBe(true);
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'invalidates in-flight %s on same-text close and reopen',
    async (method) => {
      const [item] = await prepare();
      const respond = deferNextRequest();
      const pending = caught(service[method](item!));
      await vi.runAllTimersAsync();
      fs.unlinkSync(file);
      await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
      fs.writeFileSync(file, 'old');
      await hover();
      respond([]);
      expect(await pending).toMatchObject(againError());
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'reobserves root across %s warmup awaits',
    async (method) => {
      const [item] = await prepare();
      useTypescriptManager();
      const pending = caught(service[method](item!));
      await vi.advanceTimersByTimeAsync(0);
      fs.writeFileSync(file, 'changed during warmup');
      connection.request.mockClear();
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject(againError());
      expect(connection.request).not.toHaveBeenCalled();
    },
  );

  it('does not certify unreadable cross-file prepare items or lose healthy siblings', async () => {
    const missing = pathToFileURL(
      path.join(directory, 'missing.ts'),
    ).toString();
    connection.request.mockResolvedValue([
      { name: 'missing', kind: 12, uri: missing, range, selectionRange: range },
      { name: 'root', kind: 12, uri, range, selectionRange: range },
    ]);
    const items = await prepare();
    expect(items).toHaveLength(2);
    expect(items[0]!.documentRevision).toBeUndefined();
    expect(items[1]!.documentRevision).toEqual(expect.any(String));
    expect(connection.request).toHaveBeenCalledOnce();
  });

  it('keeps other URI and server versions independent during close cleanup', async () => {
    const [other, otherUri] = addFile('other.ts', 'other');
    const second = createConnection();
    useHandles([
      ['test', handle],
      ['second', { ...handle, connection: second }],
    ]);
    await hover(uri, 'test');
    await hover(otherUri, 'test');
    await hover(otherUri, 'second');
    fs.unlinkSync(file);
    await expect(run(service.workspaceDiagnostics('test'))).rejects.toThrow(
      'ENOENT',
    );
    fs.writeFileSync(other, 'changed');
    await expect(workspaceDiagnostics()).rejects.toThrow('ENOENT');
    await workspaceDiagnostics();
    for (const target of [connection, second])
      expectLastSent(didChange('changed', 2, otherUri), target);
    expect(second.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: 'textDocument/didClose' }),
    );
  });
  it('retries a genuine forced No Project warmup failure without a warm latch', async () => {
    useTypescriptManager();
    await run(service.workspaceSymbols('fn'));
    connection.request.mockResolvedValueOnce({ message: 'No Project' });
    failNextSend('forced send failed');
    await run(service.workspaceSymbols('fn'));
    expect(handle.warmedUp).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      'TypeScript server warm-up failed:',
      expect.objectContaining({ message: 'forced send failed' }),
    );
    const before = Date.now();
    await run(service.workspaceSymbols('fn'));
    expect(Date.now() - before).toBe(DEFAULT_LSP_WARMUP_DELAY_MS);
    expect(handle.warmedUp).toBe(true);
  });

  describe('diagnostics failure visibility', () => {
    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'rejects at the service layer when every %s pull fails',
      async (operation) => {
        connection.request.mockRejectedValue(new Error('server exploded'));
        await expect(
          operation === 'diagnostics'
            ? run(service.diagnostics(uri))
            : run(service.workspaceDiagnostics()),
        ).rejects.toThrow('server exploded');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'reports a rejected %s pull as a tool error, not a clean result',
      async (operation) => {
        connection.request.mockRejectedValue(new Error('server exploded'));
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('server exploded');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'reports %s as a tool error when no server is ready',
      async (operation) => {
        // A FAILED handle whose admission path recorded no cause must render
        // as the bare state — the test must describe what the service
        // actually renders, not hand-set a cause production never recorded.
        //
        // 日本語
        // 受け入れ時に原因を記録していない FAILED ハンドルは、
        // 状態名だけを表示します。テストはサービスの実際の表示を検証します。
        // 実装が記録しない原因を手動で設定したケースは使いません。
        handle.status = 'FAILED';
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        // The state word, not the tool's `LSP diagnostics failed:` prefix.
        //
        // 日本語
        // ツールの `LSP diagnostics failed:` という接頭辞ではなく、状態名です。
        expect(result.error?.message).toContain('test is failed');
        expect(result.llmContent).not.toContain('No diagnostics found');
        expect(connection.request).not.toHaveBeenCalled();
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'renders the cause the manager recorded for a failed server in %s',
      async (operation) => {
        // Mirrors what doStartServer records on the command-not-found
        // admission path (pinned in lsp-server-manager.test.ts).
        //
        // 日本語
        // doStartServer が実行コマンドを見つけられなかった場合に記録する内容を再現します。
        // その挙動は lsp-server-manager.test.ts で検証しています。
        handle.status = 'FAILED';
        handle.error = new Error('command not found: test-server');
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('test is failed');
        expect(result.error?.message).toContain(
          'command not found: test-server',
        );
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'names a starting server as pending for %s instead of reporting clean',
      async (operation) => {
        handle.status = 'IN_PROGRESS';
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('in progress');
        expect(result.llmContent).not.toContain('No diagnostics found');
        expect(connection.request).not.toHaveBeenCalled();
      },
    );

    it('names a starting server for goToDefinition instead of reporting no definitions', async () => {
      handle.status = 'IN_PROGRESS';
      const result = await execute(lspTool(), {
        operation: 'goToDefinition',
        filePath: file,
        line: 1,
        character: 1,
      });
      expect(result.llmContent).toContain(
        'No LSP server is ready to provide definitions (test is in progress)',
      );
      expect(result.llmContent).not.toContain('No definitions found');
      expect(connection.request).not.toHaveBeenCalled();
    });

    it.each([
      ['definitions', () => service.definitions({ uri, range })],
      ['references', () => service.references({ uri, range })],
      ['hover', () => service.hover({ uri, range })],
      ['document symbols', () => service.documentSymbols(uri)],
      ['implementations', () => service.implementations({ uri, range })],
      ['call hierarchy', () => service.prepareCallHierarchy({ uri, range })],
      [
        'code actions',
        () =>
          service.codeActions(uri, range, {
            diagnostics: [],
            triggerKind: 'invoked',
          }),
      ],
      ['workspace symbols', () => service.workspaceSymbols('fn')],
    ] as Array<[string, () => Promise<unknown>]>)(
      'rejects %s when no server is ready',
      async (operation, query) => {
        handle.status = 'IN_PROGRESS';
        await expect(run(query())).rejects.toThrow(
          `No LSP server is ready to provide ${operation} (test is in progress)`,
        );
        expect(connection.request).not.toHaveBeenCalled();
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'still displays a successful empty %s report as clean',
      async (operation) => {
        connection.request.mockResolvedValue({ kind: 'full', items: [] });
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toMatch(/^No diagnostics found/);
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'keeps a valid %s diagnostic with an empty-string message',
      async (operation) => {
        const emptyMessageDiagnostic = { range, severity: 1, message: '' };
        mockDiagnosticsResponses(connection, [emptyMessageDiagnostic]);
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('1 issues');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'keeps partial %s results when another server fails',
      async (operation) => {
        const healthyConnection = createConnection();
        mockDiagnosticsResponses(healthyConnection, [
          { range, severity: 2, message: 'real warning' },
        ]);
        withServers([
          ['test', handle],
          [
            'healthy',
            {
              ...handle,
              config: { ...handle.config, name: 'healthy' },
              connection: healthyConnection,
            },
          ],
        ]);
        connection.request.mockRejectedValue(new Error('server exploded'));
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('real warning');
      },
    );

    /** Swap in an explicit server map so a test can drive two servers. （サーバーを明示したマップに差し替え、テストで2つのサーバーを操作できるようにします。） */
    function withServers(servers: Array<[string, LspServerHandle]>) {
      (service as unknown as { serverManager: unknown }).serverManager = {
        getHandles: () => new Map(servers),
        warmupTypescriptServer: vi.fn(),
        isTypescriptServer: () => false,
      };
    }

    /**
     * Answer every diagnostics pull on the connection with a report carrying
     * the given items (wrapped in a file entry for a workspace pull).
     *
     * 日本語
     * 接続への診断プル要求には毎回、指定項目を含むレポートを返します。
     * ワークスペース全体の要求ではファイルの項目で包みます。
     */
    function mockDiagnosticsResponses(
      target: ReturnType<typeof createConnection>,
      items: unknown[] = [],
    ) {
      target.request.mockImplementation(async (method: string) =>
        method === 'workspace/diagnostic'
          ? { items: items.length ? [{ uri, kind: 'full', items }] : [] }
          : { kind: 'full', items },
      );
    }

    /** A READY server that answers every pull with a valid empty report. （プル要求のたびに有効な空レポートを返す、READY 状態のサーバーです。） */
    function emptyReportHandle(name: string): LspServerHandle {
      const emptyConnection = createConnection();
      mockDiagnosticsResponses(emptyConnection);
      return {
        ...handle,
        config: { ...handle.config, name },
        connection: emptyConnection,
      };
    }

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'reports a failed %s pull when the surviving server retrieves nothing',
      async (operation) => {
        withServers([
          ['test', handle],
          ['healthy', emptyReportHandle('healthy')],
        ]);
        connection.request.mockRejectedValue(new Error('server exploded'));
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('server exploded');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'names a server that was never queried when %s retrieves nothing',
      async (operation) => {
        mockDiagnosticsResponses(connection);
        const pendingHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'pyright' },
          status: 'IN_PROGRESS',
          connection: undefined,
        };
        withServers([
          ['test', handle],
          ['pyright', pendingHandle],
        ]);
        const result = await run(queryDiagnosticsTool(operation));
        // The ready server was queried; the pending one is named, not dropped.
        //
        // 日本語
        // READY のサーバーに問い合わせ、保留中のサーバーも除外せず名前を表示します。
        expect(connection.request).toHaveBeenCalled();
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('pyright is in progress');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'rejects %s when a connection answers with no response',
      async (operation) => {
        // `sendRequest` resolves `undefined` once disposed instead of
        // rejecting, and a JSON-RPC success can carry `result: null`; both
        // leave the handle looking READY and answerable.
        //
        // 日本語
        // 破棄済みの sendRequest は拒否せずに undefined で解決します。
        // JSON-RPC の成功応答にも result: null が入ることがあります。
        // どちらの場合も、ハンドルは READY で応答可能に見えます。
        for (const response of [undefined, null]) {
          connection.request.mockResolvedValue(response);
          await expect(
            operation === 'diagnostics'
              ? run(service.diagnostics(uri))
              : run(service.workspaceDiagnostics()),
          ).rejects.toThrow('server returned no response');
        }
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'rejects %s when every reported item fails normalization',
      async (operation) => {
        // A severity-1 finding without a range cannot be normalized; dropping
        // it must not certify the file clean. The workspace twin drops a file
        // report that carries no uri.
        //
        // 日本語
        // 範囲がない重大度1の指摘は正規化できません。
        // その指摘を除外しても、ファイルに問題がないとは判定できません。
        // ワークスペース版のテストでは、uri がないファイルレポートを除外します。
        connection.request.mockImplementation(async (method: string) =>
          method === 'workspace/diagnostic'
            ? {
                items: [
                  {
                    kind: 'full',
                    items: [{ range, severity: 1, message: 'Type error' }],
                  },
                ],
              }
            : {
                kind: 'full',
                items: [{ severity: 1, message: 'Type error' }],
              },
        );
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('unusable');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'caps a huge %s rejection message instead of flooding the tool result',
      async (operation) => {
        // Two failing servers: per-entry caps alone leave the aggregate
        // unbounded, so the join must shrink entries to a shared budget
        // without dropping a server name.
        //
        // 日本語
        // 2つのサーバーが失敗すると、項目ごとの上限だけでは連結後の長さが制限されません。
        // 共通の上限に収まるよう、連結処理で各項目を短くします。
        // サーバー名はすべて残します。
        const secondConnection = createConnection();
        secondConnection.request.mockRejectedValue(new Error('y'.repeat(5000)));
        withServers([
          ['test', handle],
          [
            'healthy',
            {
              ...handle,
              config: { ...handle.config, name: 'healthy' },
              connection: secondConnection,
            },
          ],
        ]);
        connection.request.mockRejectedValue(new Error('x'.repeat(5000)));
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        // getErrorMessage caps each entry's detail; the rendered message
        // must stay bounded even with the wrapper text around it.
        //
        // 日本語
        // getErrorMessage は項目ごとの詳細の長さを制限します。
        // 前後の文言を加えた表示メッセージ全体にも上限を適用します。
        expect(result.error!.message.length).toBeLessThan(1100);
        expect(result.error!.message).toContain('test:');
        expect(result.error!.message).toContain('healthy:');
        expect(result.llmContent).not.toContain('x'.repeat(1001));
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'caps a huge cause in the %s rejection when no server is ready',
      async (operation) => {
        // A FAILED handle records its cause, and the render must bound it:
        // 8 KB of message cannot reach the tool result verbatim.
        //
        // 日本語
        // FAILED ハンドルは原因を記録します。表示には長さの上限が必要です。
        // 8 KB のメッセージをそのままツール結果に含めないことを確認します。
        handle.status = 'FAILED';
        handle.connection = undefined;
        handle.error = new Error('y'.repeat(8192));
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error!.message.length).toBeLessThan(1100);
        expect(result.llmContent).not.toContain('y'.repeat(1001));
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'keeps the %s rejection bounded when many servers fail at once',
      async (operation) => {
        // Thirty failing servers: per-entry caps leave a 30 KB join, so the
        // aggregate budget must divide what the separators leave — without
        // dropping a server name.
        //
        // 日本語
        // 30個のサーバーが失敗すると、項目ごとの上限を適用しても連結結果は30 KB になります。
        // 全体の上限から区切り分を差し引き、残りを各項目に配分します。
        // サーバー名はすべて残します。
        const servers: Array<[string, LspServerHandle]> = [['test', handle]];
        connection.request.mockRejectedValue(new Error('x'.repeat(5000)));
        for (let i = 0; i < 29; i++) {
          const failing = createConnection();
          failing.request.mockRejectedValue(new Error('y'.repeat(5000)));
          servers.push([
            `extra-${i}`,
            {
              ...handle,
              config: { ...handle.config, name: `extra-${i}` },
              connection: failing,
            },
          ]);
        }
        withServers(servers);
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error!.message.length).toBeLessThan(1100);
        expect(result.error!.message).toContain('extra-28');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'keeps the %s no-server-ready rejection bounded over many failed servers',
      async (operation) => {
        // Thirty FAILED handles each carrying an 8 KB cause: the skipped
        // join answers to the same aggregate budget as the failures join.
        //
        // 日本語
        // それぞれ8 KB の原因を持つ FAILED ハンドルが30個あります。
        // スキップの一覧にも、失敗一覧と同じ合計の上限が適用されます。
        withServers(
          Array.from({ length: 30 }, (_, i): [string, LspServerHandle] => [
            `down-${i}`,
            {
              ...handle,
              config: { ...handle.config, name: `down-${i}` },
              status: 'FAILED',
              connection: undefined,
              error: new Error('y'.repeat(8192)),
            },
          ]),
        );
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error!.message.length).toBeLessThan(1100);
        expect(result.error!.message).toContain('down-29');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'caps a huge cause rendered for a failed server in %s',
      async (operation) => {
        // The skipped arm renders the recorded cause next to the failures
        // arm; an 8 KB message must not reach the tool result whole.
        //
        // 日本語
        // スキップ側の表示でも、失敗側と並べて記録済みの原因を出します。
        // 8 KB のメッセージがすべてツール結果へ入らないことを確認します。
        mockDiagnosticsResponses(connection);
        const crashedHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'crashed' },
          status: 'FAILED',
          connection: undefined,
          error: new Error('x'.repeat(8192)),
        };
        withServers([
          ['test', handle],
          ['crashed', crashedHandle],
        ]);
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error!.message.length).toBeLessThan(1100);
        expect(result.error!.message).toContain('crashed is failed');
        expect(result.llmContent).not.toContain('x'.repeat(201));
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'keeps the cause chain of a rejected %s pull',
      async (operation) => {
        connection.request.mockRejectedValue(
          new Error('outer', { cause: new Error('inner root cause') }),
        );
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('(cause: inner root cause)');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'names every failing server when all %s pulls fail',
      async (operation) => {
        const secondConnection = createConnection();
        secondConnection.request.mockRejectedValue(
          new Error('second exploded'),
        );
        withServers([
          ['test', handle],
          [
            'healthy',
            {
              ...handle,
              config: { ...handle.config, name: 'healthy' },
              connection: secondConnection,
            },
          ],
        ]);
        connection.request.mockRejectedValue(new Error('first exploded'));
        await expect(
          operation === 'diagnostics'
            ? run(service.diagnostics(uri))
            : run(service.workspaceDiagnostics()),
        ).rejects.toThrow(/test: first exploded; healthy: second exploded/);
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'names every unreachable server when %s retrieves nothing',
      async (operation) => {
        mockDiagnosticsResponses(connection);
        const failedHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'failedone' },
          status: 'FAILED',
          connection: undefined,
        };
        const pendingHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'pendingtwo' },
          status: 'IN_PROGRESS',
          connection: undefined,
        };
        withServers([
          ['test', handle],
          ['failedone', failedHandle],
          ['pendingtwo', pendingHandle],
        ]);
        const result = await run(queryDiagnosticsTool(operation));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('failedone is failed');
        expect(result.error?.message).toContain('pendingtwo is in progress');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'rejects a %s query naming a server that is not configured',
      async (operation) => {
        await expect(
          operation === 'diagnostics'
            ? run(service.diagnostics(uri, 'missing'))
            : run(service.workspaceDiagnostics('missing')),
        ).rejects.toThrow(
          'No LSP server named missing is configured or running',
        );
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'does not name other servers as skipped for a server-scoped %s query',
      async (operation) => {
        mockDiagnosticsResponses(connection);
        const pendingHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'pyright' },
          status: 'IN_PROGRESS',
          connection: undefined,
        };
        withServers([
          ['test', handle],
          ['pyright', pendingHandle],
        ]);
        const result = await run(queryDiagnosticsTool(operation, 'test'));
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toMatch(/^No diagnostics found/);
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'does not let a server that cannot own the file veto a clean %s answer',
      async (operation) => {
        mockDiagnosticsResponses(connection);
        const failedPythonHandle: LspServerHandle = {
          ...handle,
          config: {
            ...handle.config,
            name: 'pyright',
            languages: ['python'],
          },
          status: 'FAILED',
          connection: undefined,
          error: new Error('command not found: pyright-langserver'),
        };
        withServers([
          ['test', handle],
          ['pyright', failedPythonHandle],
        ]);
        const result = await run(queryDiagnosticsTool(operation));
        if (operation === 'diagnostics') {
          // pyright could never own main.ts, so the ready server's
          // authoritative empty report stands.
          //
          // 日本語
          // pyright は main.ts を担当しないため、
          // 正常に応答したサーバーの、担当ファイルの空レポートが有効です。
          expect(result.error).toBeUndefined();
          expect(result.llmContent).toMatch(/^No diagnostics found/);
        } else {
          // A workspace report would silently certify pyright's slice clean.
          //
          // 日本語
          // ワークスペース全体の結果を返すと、pyright の担当範囲まで暗黙に問題なしと判定してしまいます。
          expect(result.error).toMatchObject({
            type: ToolErrorType.EXECUTION_FAILED,
          });
          expect(result.error?.message).toContain('pyright is failed');
        }
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'asks a server that became ready during the %s query before deciding',
      async (operation) => {
        const lateConnection = createConnection();
        mockDiagnosticsResponses(lateConnection, [
          { range, severity: 1, message: 'late report' },
        ]);
        const lateHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'late' },
          status: 'IN_PROGRESS',
          connection: undefined,
        };
        withServers([
          ['test', handle],
          ['late', lateHandle],
        ]);
        connection.request.mockImplementation(async (method: string) => {
          // The pending server finishes starting while the ready server
          // answers, so the pre-loop snapshot is stale by the decision point.
          //
          // 日本語
          // 準備済みのサーバーが応答している間に、起動待ちだったサーバーも起動を終えます。
          // 結果を判定する時点では、ループ開始前に取得した状態は古くなっています。
          lateHandle.status = 'READY';
          lateHandle.connection = lateConnection;
          return method === 'workspace/diagnostic'
            ? { items: [] }
            : { kind: 'full', items: [] };
        });
        const result = await run(queryDiagnosticsTool(operation));
        // The startup race must not discard that server's slice: it is asked
        // before the gate reads the unreachable list, so its report backs the
        // result instead of vetoing as a server that was never asked.
        //
        // 日本語
        // 起動の競合でこのサーバーの担当範囲を捨てないことを確認します。
        // 判定処理が到達不能の一覧を読む前に問い合わせるため、
        // 未問い合わせのサーバーとして結果を無効にせず、そのレポートも結果の根拠にできます。
        expect(lateConnection.request).toHaveBeenCalledWith(
          operation === 'workspaceDiagnostics'
            ? 'workspace/diagnostic'
            : 'textDocument/diagnostic',
          expect.anything(),
        );
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('late report');
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'rejects %s when a connection answers an unusable report shape',
      async (operation) => {
        // A non-null response that is not an object carrying an `items`
        // array answered nothing usable and must not be certified clean.
        //
        // 日本語
        // null 以外でも、items 配列を持つオブジェクトでなければ有効な応答として扱えません。
        // その応答で問題なしと判定しないことを確認します。
        for (const response of [
          {},
          [],
          { items: null },
          { kind: 'unchanged' },
          42,
          'a bare string',
        ]) {
          connection.request.mockResolvedValue(response);
          const result = await run(queryDiagnosticsTool(operation));
          expect(result.error).toMatchObject({
            type: ToolErrorType.EXECUTION_FAILED,
          });
          expect(result.error?.message).toContain(
            'server returned an unusable diagnostic report',
          );
          expect(result.llmContent).not.toContain('No diagnostics found');
        }
      },
    );

    it.each([
      {
        scenario: 'an extensionless file',
        file: 'Dockerfile',
        languages: ['dockerfile'],
      },
      {
        scenario: 'a language ID that is not the file extension',
        file: 'main.rs',
        languages: ['rust'],
      },
    ])(
      'lets a failed server veto a clean answer for $scenario',
      async ({ file: name, languages }) => {
        // Row one is an extensionless file: nothing can be attributed there,
        // so no relevance test can excuse the failed server. Row two's `rust`
        // alias row places `rs` and positively owns main.rs, so its failure is
        // a relevant one that must veto. Either way the ready server's empty
        // report must not stand alone.
        //
        // 日本語
        // 1行目のファイルには拡張子がなく、担当をどのサーバーにも割り当てられません。
        // 失敗したサーバーを無関係として除外できません。
        // 2行目は rust の別名として rs を対応づけるため、main.rs の担当を明確に特定できます。
        // このサーバーの失敗は対象ファイルに関係するため、問題なしの判定を阻みます。
        // どちらの場合も、準備済みサーバーの空レポートだけで判定できません。
        addFile(name, 'content');
        mockDiagnosticsResponses(connection);
        const failedHandle: LspServerHandle = {
          ...handle,
          config: { ...handle.config, name: 'failed', languages },
          status: 'FAILED',
          connection: undefined,
        };
        withServers([
          ['test', handle],
          ['failed', failedHandle],
        ]);
        const tool = lspTool();
        const result = await run(
          tool
            .build({
              operation: 'diagnostics',
              filePath: path.join(directory, name),
            })
            .execute(new AbortController().signal),
        );
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('failed is failed');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it('lets a failed server veto a clean answer its partial extension mapping hid', async () => {
      // extensionToLanguage covering only .tsx must not hide the declared
      // `typescript` language, which still owns the queried .ts file.
      //
      // 日本語
      // extensionToLanguage が .tsx だけを列挙していても、
      // 宣言された typescript は照会対象の .ts を引き続き担当します。
      mockDiagnosticsResponses(connection);
      const failedHandle: LspServerHandle = {
        ...handle,
        config: {
          ...handle.config,
          name: 'failed',
          languages: ['typescript'],
          extensionToLanguage: { '.tsx': 'typescriptreact' },
        },
        status: 'FAILED',
        connection: undefined,
      };
      withServers([
        ['test', handle],
        ['failed', failedHandle],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('failed is failed');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it("does not let an irrelevant server's failed pull veto a clean document answer", async () => {
      // A ready python server that rejects textDocument/diagnostic (e.g. it
      // never implemented pull diagnostics) says nothing about main.ts; the
      // typescript server's authoritative empty report stands.
      //
      // 日本語
      // READY の Python サーバーが textDocument/diagnostic を拒否しても、main.ts の状態は分かりません。
      // たとえばプル診断を実装していない場合です。
      // 担当する TypeScript サーバーの空レポートが有効です。
      mockDiagnosticsResponses(connection);
      const failingConnection = createConnection();
      failingConnection.request.mockRejectedValue(
        new Error('method not found'),
      );
      withServers([
        ['test', handle],
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
            connection: failingConnection,
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    /** A READY server named `name`, serving `languages`, on connection `target`. （接続 target 上で languages を担当する、名前が name の READY サーバーです。） */
    function serverOn(
      name: string,
      languages: string[],
      target: ReturnType<typeof createConnection>,
      extra?: Partial<LspServerHandle['config']>,
    ): LspServerHandle {
      return {
        ...handle,
        config: { ...handle.config, name, languages, ...extra },
        connection: target,
      };
    }

    /** A connection that refuses every request with JSON-RPC error `code`. （すべての要求を JSON-RPC エラー code で拒否する接続です。） */
    function refusingConnection(
      code: number,
      method = 'textDocument/diagnostic',
    ): ReturnType<typeof createConnection> {
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError(`Unhandled method ${method}`, code),
      );
      return target;
    }

    it('keeps a clean Go file a push-only TypeScript sibling answers -32601 for', async () => {
      // gopls serves textDocument/diagnostic without advertising it, while
      // typescript-language-server answers -32601. `.go` is placeable, and the
      // refusal lands in `unsupported`, which never vetoes a sibling's answer;
      // gopls's own answer then positively owns `.go`, so the clean file stays
      // clean instead of reading as a tool error naming a server that never
      // could have owned it.
      //
      // 日本語
      // gopls は対応を宣言せずに textDocument/diagnostic を処理します。
      // typescript-language-server は -32601 を返します。.go の担当は特定できます。
      // 非対応の拒否は unsupported に分類され、別のサーバーの応答を無効にしません。
      // gopls が自身の担当である .go に応答したので、ファイルは問題なしと判定されます。
      // 担当し得ないサーバーを挙げてツールエラーにする必要はありません。
      const [goPath] = addFile('main.go', 'package main\n');
      const gopls = createConnection();
      mockDiagnosticsResponses(gopls);
      withServers([
        ['go', serverOn('gopls', ['go'], gopls)],
        [
          'typescript',
          serverOn(
            'typescript-language-server',
            ['typescript'],
            refusingConnection(-32601),
          ),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: goPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('keeps a clean TypeScript file from the pull-capable of two TS servers', async () => {
      // Both servers declare `typescript`, so both really could own clean.ts
      // and no relevance test excuses either. Only the -32601 reply stops the
      // push-only server from vetoing its sibling's authoritative empty report.
      //
      // 日本語
      // 両方のサーバーが typescript を宣言しているため、どちらも clean.ts を担当する可能性があります。
      // いずれも無関係としては除外できませんが、-32601 だけは非対応を表します。
      // その応答なら、プッシュ専用サーバーはもう一方の担当サーバーの空レポートを無効にしません。
      const [cleanPath] = addFile('clean.ts', 'export const value = 1;\n');
      const tsgo = createConnection();
      mockDiagnosticsResponses(tsgo);
      withServers([
        ['tsgo', serverOn('tsgo', ['typescript'], tsgo)],
        ['tsls', serverOn('tsls', ['typescript'], refusingConnection(-32601))],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: cleanPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('keeps a clean workspace report from the pull-capable of two servers', async () => {
      // `workspace/diagnostic` is optional, so a push-only server answers
      // -32601 for it; that refusal says nothing about the workspace and
      // cannot veto its sibling's authoritative empty report.
      //
      // 日本語
      // workspace/diagnostic は任意の機能です。
      // プッシュ専用サーバーは -32601 を返すため、その応答からワークスペースの状態は分かりません。
      // 別の担当サーバーが返した空レポートを無効にする理由にはなりません。
      const tsgo = createConnection();
      mockDiagnosticsResponses(tsgo);
      withServers([
        ['tsgo', serverOn('tsgo', ['typescript'], tsgo)],
        [
          'tsls',
          serverOn(
            'tsls',
            ['typescript'],
            refusingConnection(-32601, 'workspace/diagnostic'),
          ),
        ],
      ]);
      await expect(workspaceDiagnostics()).resolves.toEqual([]);
    });

    it('does not treat a lone -32601 workspace refusal as a failed pull', async () => {
      // With no other server there is nothing to veto: the workspace reads
      // clean rather than as a tool error naming a server that was never
      // asked a question it implements.
      //
      // 日本語
      // 他のサーバーがない場合は無効にする結果がありません。
      // ワークスペースは問題なしと表示されます。
      // サーバーが実装していない要求を送っただけで、そのサーバー名を含むツールエラーにはなりません。
      withServers([
        [
          'tsls',
          serverOn(
            'tsls',
            ['typescript'],
            refusingConnection(-32601, 'workspace/diagnostic'),
          ),
        ],
      ]);
      await expect(workspaceDiagnostics()).resolves.toEqual([]);
    });

    it('lets a -32601 refusal from the rust owner veto a non-owner empty answer', async () => {
      // rust-analyzer declares `rust`, which serves `.rs` — the mapping must
      // know that, or the refusal reads as no-owner and the non-owner's empty
      // report certifies a broken file clean.
      //
      // 日本語
      // rust-analyzer が宣言する rust は .rs を担当します。
      // マッピングにその対応がなければ、拒否したサーバーが担当不明と判定され、
      // 担当外のサーバーからの空レポートで、問題のあるファイルが問題なしと見なされます。
      const [rsPath] = addFile('main.rs', 'fn main() { let x: i32 = ""; }\n');
      const pyright = createConnection();
      mockDiagnosticsResponses(pyright);
      withServers([
        [
          'rust',
          serverOn('rust-analyzer', ['rust'], refusingConnection(-32601)),
        ],
        ['python', serverOn('pyright', ['python'], pyright)],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: rsPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'does not support pull diagnostics',
      );
    });

    it('keeps the refusal veto when a partial extensionToLanguage mapping exists', async () => {
      // The mapping lists only .ts/.tsx; its values still declare the
      // typescriptreact language, which owns .jsx — the refusal on App.jsx
      // must not be excused as irrelevant. (languages is empty, so only
      // the mapping can attribute anything.)
      //
      // 日本語
      // マッピングのキーには .ts と .tsx しかありませんが、
      // 値に宣言された typescriptreact は .jsx も担当します。
      // そのため App.jsx への拒否を無関係として除外できません。
      // languages は空なので、担当を特定できるのはマッピングだけです。
      const [jsxPath] = addFile('App.jsx', 'export const x = "";\n');
      const pyright = createConnection();
      mockDiagnosticsResponses(pyright);
      withServers([
        [
          'tsls',
          serverOn('tsls', [], refusingConnection(-32601), {
            extensionToLanguage: {
              '.ts': 'typescript',
              '.tsx': 'typescriptreact',
            },
          }),
        ],
        ['python', serverOn('pyright', ['python'], pyright)],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: jsxPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
    });

    it('clears a clean answer through a partial extensionToLanguage mapping', async () => {
      // Same server-name-keyed mapping, but the server ANSWERS: its values
      // declare the typescriptreact language, whose family owns .jsx, so the
      // empty report for App.jsx is relevant and authoritative — the query
      // must return clean, not reject as uncovered.
      //
      // 日本語
      // キーがサーバー名の同じマッピングですが、今回はサーバーが応答します。
      // 値に typescriptreact があり、その言語と同じ系統の .jsx は対象に含まれます。
      // App.jsx に対する空のレポートは担当サーバーの有効な応答なので、
      // 対象外として拒否せず、問題なしと返す必要があります。
      const [jsxPath] = addFile('App.jsx', 'export const x = "";\n');
      const tsls = createConnection();
      mockDiagnosticsResponses(tsls);
      withServers([
        [
          'tsls',
          serverOn('tsls', [], tsls, {
            extensionToLanguage: {
              '.ts': 'typescript',
              '.tsx': 'typescriptreact',
            },
          }),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: jsxPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('names the failed owner a partial mapping leaves unanswered', async () => {
      // Same mapping, but the owner FAILS outright: the server-name-keyed
      // sibling's empty report attributes nothing, so it must not excuse the
      // failure — the rejection names tsls, the server that owns App.jsx.
      //
      // 日本語
      // 同じマッピングで、今回は担当サーバーが失敗します。
      // キーがサーバー名の別サーバーからの空レポートでは具体的な担当を特定できません。
      // その応答で失敗を打ち消さず、App.jsx を担当する tsls を拒否理由に含めます。
      const [jsxPath] = addFile('App.jsx', 'export const x = "";\n');
      const remote = createConnection();
      mockDiagnosticsResponses(remote);
      const failing = createConnection();
      failing.request.mockRejectedValue(new Error('connection lost'));
      withServers([
        [
          'tsls',
          serverOn('tsls', [], failing, {
            extensionToLanguage: {
              '.ts': 'typescript',
              '.tsx': 'typescriptreact',
            },
          }),
        ],
        ['remote', serverOn('remote-lsp', ['remote-lsp'], remote)],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: jsxPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('tsls');
    });

    it('does not let a javascript-only answerer back a typescript refusal', async () => {
      // The JS/TS family widening is a relevance device only: a server
      // declaring `javascript` does not OWN `.ts`, so its empty report must
      // not back the typescript server's -32601 refusal on main.ts.
      //
      // 日本語
      // JavaScript と TypeScript を同じ系統に広げる処理は、関連性の判定だけに使います。
      // javascript を宣言したサーバーの担当に .ts は含まれません。
      // その空レポートは、main.ts に対する TypeScript サーバーの -32601 の応答を補う根拠にはなりません。
      const [tsPath] = addFile('main.ts', 'const x: number = "";\n');
      const jsTools = createConnection();
      mockDiagnosticsResponses(jsTools);
      withServers([
        ['js', serverOn('js-tools', ['javascript'], jsTools)],
        [
          'ts',
          serverOn(
            'typescript-language-server',
            ['typescript'],
            refusingConnection(-32601),
          ),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: tsPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'does not support pull diagnostics',
      );
    });

    it('lets a typescript answerer back a javascript refusal for a .jsx file', async () => {
      const [jsxPath] = addFile('main.jsx', 'const value = "";\n');
      const typescript = createConnection();
      mockDiagnosticsResponses(typescript);
      withServers([
        [
          'typescript',
          serverOn('typescript-language-server', ['typescript'], typescript),
        ],
        [
          'javascript',
          serverOn(
            'javascript-language-server',
            ['javascript'],
            refusingConnection(-32601),
          ),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: jsxPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it.each([
      ['pyright', 'python', 'main.go'],
      ['kotlin', 'kotlin', 'main.ts'],
    ] as const)(
      'refuses an empty answer with no attributable owner from %s',
      async (name, language, fileName) => {
        const [targetPath] = addFile(fileName, 'const value = "";\n');
        const answerer = createConnection();
        mockDiagnosticsResponses(answerer);
        withServers([[name, serverOn(name, [language], answerer)]]);
        const result = await execute(lspTool(), {
          operation: 'diagnostics',
          filePath: targetPath,
        });
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain('could not be attributed');
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it('lets an excused -32601 refusal veto when no answering server owns the file', async () => {
      // clangd is the only server that can own main.cpp and answers -32601;
      // pyright returns an empty report for a file it never declared. The
      // refusal excused out of `failures` must still veto when nothing that
      // could own the file answered — otherwise a broken file certifies
      // clean.
      //
      // 日本語
      // main.cpp を担当できるのは clangd だけで、応答は -32601 です。
      // pyright は担当を宣言していないファイルに空のレポートを返します。
      // 非対応は failures から除外されますが、担当し得るサーバーからの有効な応答がない場合は、
      // 問題なしの判定を防ぐ必要があります。
      // その判定がなければ、問題のあるファイルが問題なしと表示されます。
      const [cppPath] = addFile('main.cpp', 'int main() { return 1 }\n');
      const pyright = createConnection();
      mockDiagnosticsResponses(pyright);
      withServers([
        ['cpp', serverOn('clangd', ['cpp'], refusingConnection(-32601))],
        ['pyright', serverOn('pyright', ['python'], pyright)],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: cppPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'does not support pull diagnostics',
      );
    });

    it('lets an excused -32601 refusal veto when the answering sibling is keyed by server name', async () => {
      // The pyright entry is keyed by server name, so its derived extension
      // set is unattributable and it counts as relevant — but it declares
      // `pyright`, not `typescript`, so it is no owner of main.ts either.
      //
      // 日本語
      // pyright の項目はサーバー名がキーになっています。
      // そこから担当拡張子を特定できないため関連するものとして扱いますが、
      // 宣言しているのは pyright なので、typescript の main.ts は担当しません。
      const [tsPath] = addFile('main.ts', 'const value: number = "";\n');
      const pyright = createConnection();
      mockDiagnosticsResponses(pyright);
      withServers([
        ['pyright', serverOn('pyright', ['pyright'], pyright)],
        [
          'typescript',
          serverOn(
            'typescript-language-server',
            ['typescript'],
            refusingConnection(-32601),
          ),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: tsPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
    });

    it('keeps a clean Rust file a TypeScript sibling answers -32601 for', async () => {
      // The owner test keys on the *answering* server's declaration and on the
      // table's ability to place the extension. `rust`'s alias row carries
      // `rs`, so rust-analyzer IS a countable owner of main.rs and its
      // authoritative empty report stands, while the push-only sibling's
      // `-32601` refusal is excused out of `failures` instead of vetoing.
      // `.rs` and `.yml` are placeable this way, through their alias rows;
      // `.mts` is not placeable at all, so it falls back to the relevance
      // ledger rather than to a hard refusal.
      //
      // 日本語
      // 担当の判定では、実際に応答したサーバーの言語宣言と、
      // 対応表で該当の拡張子を特定できるかどうかを見ます。
      // rust の別名に rs があるため、rust-analyzer は main.rs の担当サーバーです。
      // 担当サーバーが返した空レポートが判定の根拠になります。
      // プッシュ専用の別サーバーからの -32601 は非対応として failures から除外され、判定を無効にしません。
      // .rs と .yml は別名の行から対応する言語を特定できます。
      // .mts は対応を特定できないため、直ちに拒否するのではなく、
      // 関連性の記録に基づいて判定します。
      const [rsPath] = addFile('main.rs', 'fn main() {}\n');
      const rustAnalyzer = createConnection();
      mockDiagnosticsResponses(rustAnalyzer);
      withServers([
        ['rust', serverOn('rust-analyzer', ['rust'], rustAnalyzer)],
        [
          'typescript',
          serverOn(
            'typescript-language-server',
            ['typescript'],
            refusingConnection(-32601),
          ),
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: rsPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('still reports a real problem when a push-only sibling answers -32601', async () => {
      // Excusing the refusal must not blunt the answer that was retrieved.
      //
      // 日本語
      // 非対応の拒否を除外しても、取得した応答の内容は失わないことを確認します。
      const [brokenPath] = addFile('broken.ts', 'const value: number = "";\n');
      const tsgo = createConnection();
      mockDiagnosticsResponses(tsgo, [
        { range, severity: 1, message: 'Type error' },
      ]);
      withServers([
        ['tsgo', serverOn('tsgo', ['typescript'], tsgo)],
        ['tsls', serverOn('tsls', ['typescript'], refusingConnection(-32601))],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: brokenPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Type error');
    });

    it.each([-32600, -32603])(
      'still lets a %d reply veto a clean document answer',
      async (code) => {
        // -32601 is the only code that proves the method is not implemented.
        // An invalid request or an internal error means the server could own
        // the file and did not analyze it, so the veto stands.
        //
        // 日本語
        // メソッドが未実装と判断できるコードは -32601 だけです。
        // 不正なリクエストや内部エラーの場合、担当できるサーバーが
        // ファイルを解析できなかった可能性があるので、問題なしの判定はできません。
        const tsgo = createConnection();
        mockDiagnosticsResponses(tsgo);
        withServers([
          ['tsgo', serverOn('tsgo', ['typescript'], tsgo)],
          ['tsls', serverOn('tsls', ['typescript'], refusingConnection(code))],
        ]);
        const result = await run(queryDiagnosticsTool('diagnostics'));
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain(
          'Unhandled method textDocument/diagnostic',
        );
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );

    it('names a lone push-only server instead of reporting the file clean', async () => {
      // Nothing else answered, so the refusal cannot be excused: an empty
      // result would certify a file no server analyzed. The wording says what
      // the server actually did rather than reporting an opaque failure.
      //
      // 日本語
      // 他に応答したサーバーがないため、この拒否は無視できません。
      // 空の結果では、どのサーバーも解析していないファイルを問題なしと判定してしまいます。
      // 理由が分からない汎用エラーの代わりに、サーバーで実際に起きたことを伝えます。
      withServers([
        ['tsls', serverOn('tsls', ['typescript'], refusingConnection(-32601))],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'tsls: does not support pull diagnostics',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('names a push-only TypeScript server that refuses a JS-family file', async () => {
      // A `typescript` declaration answers for the JS family, so tsls was a
      // legitimate candidate for App.jsx and its refusal explains the empty
      // result. Without the family widening the refusal reads as no-owner and
      // the message claims no configured server covers a file tsls was asked
      // about.
      //
      // 日本語
      // typescript の宣言は JavaScript 系にも対応するため、tsls は App.jsx の妥当な候補です。
      // tsls が拒否したことは、結果が空だった理由になります。
      // 同じ言語系まで判定を広げなければ、この拒否は担当なしと見なされます。
      // すると、実際には tsls に照会したファイルについて、
      // 設定済みサーバーが対応していないというメッセージが出ます。
      const [jsxPath] = addFile('App.jsx', 'export const x = "";\n');
      withServers([
        ['tsls', serverOn('tsls', ['typescript'], refusingConnection(-32601))],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: jsxPath,
      });
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'tsls: does not support pull diagnostics',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('names a -32601 workspace refusal beside the failure that did veto', async () => {
      // A refusal is not a hard failure, but when the gate rejects for another
      // reason the refusal still has to appear: it explains why that server
      // said nothing, and dropping it would name only the sibling that
      // crashed.
      //
      // 日本語
      // 非対応はハードエラーではありませんが、別の理由で判定が拒否される場合には記載が必要です。
      // そのサーバーが診断結果を返さなかった理由が分かるためです。
      // 省略すれば、クラッシュした別のサーバーの名前しか伝わりません。
      const dead = createConnection();
      dead.request.mockRejectedValue(new Error('crash on startup'));
      withServers([
        [
          'gopls',
          serverOn(
            'gopls',
            ['go'],
            refusingConnection(-32601, 'workspace/diagnostic'),
          ),
        ],
        ['pyright', serverOn('pyright', ['python'], dead)],
      ]);
      const result = await run(queryDiagnosticsTool('workspaceDiagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('pyright: crash on startup');
      expect(result.error?.message).toContain(
        'gopls: does not support pull diagnostics',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it("lets an irrelevant server's failed pull veto an unbacked workspace report", async () => {
      // The workspace leg stays unqualified: with no queried file there is
      // no relevance test, so any failed pull vetoes an empty report.
      //
      // 日本語
      // ワークスペース全体の経路では対象ファイルを指定しないため、
      // 関連性の判定は行わず、いずれかのプル要求が失敗した時点で空レポートを確定できません。
      mockDiagnosticsResponses(connection);
      const failingConnection = createConnection();
      failingConnection.request.mockRejectedValue(
        new Error('method not found'),
      );
      withServers([
        ['test', handle],
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
            connection: failingConnection,
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('workspaceDiagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('method not found');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('rejects workspaceDiagnostics when a clean sibling entry masks a dropped report', async () => {
      // One entry normalizes to an empty report while a uri-less sibling
      // carrying a severity-1 error is dropped: the clean entry must not
      // absorb the loss.
      //
      // 日本語
      // ある項目は空レポートに正規化されますが、別の項目には重大度1のエラーと uri の欠落があります。
      // 後者の項目は除外されるため、前者の空レポートだけで
      // 欠落した報告まで問題なしと判定しないことを確認します。
      connection.request.mockImplementation(async (method: string) =>
        method === 'workspace/diagnostic'
          ? {
              items: [
                { uri, kind: 'full', items: [] },
                {
                  kind: 'full',
                  items: [{ range, severity: 1, message: 'Type error' }],
                },
              ],
            }
          : { kind: 'full', items: [] },
      );
      const result = await run(queryDiagnosticsTool('workspaceDiagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('unusable');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('rejects workspaceDiagnostics when every inner item fails normalization', async () => {
      // The file entry has a uri, so the outer entry survives, but its only
      // reported problem lacks a range and normalizes away.
      //
      // 日本語
      // ファイル項目に uri があるため、外側の項目は残ります。
      // その唯一の指摘には範囲がなく、正規化で除外されます。
      connection.request.mockImplementation(async (method: string) =>
        method === 'workspace/diagnostic'
          ? {
              items: [
                {
                  uri,
                  kind: 'full',
                  items: [{ severity: 1, message: 'Type error' }],
                },
              ],
            }
          : { kind: 'full', items: [] },
      );
      const result = await run(queryDiagnosticsTool('workspaceDiagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('unusable');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('rejects a document query whose only server was excused and retrieved nothing', async () => {
      // The sole configured server declares python only, so the relevance
      // rule excuses its failed pull for main.ts — but nothing else was asked
      // and nothing answered, so the empty result would certify a file no
      // server analyzed. The rejection states the coverage fact rather than
      // blaming a server that could never own the file.
      //
      // 日本語
      // 設定済みの唯一のサーバーは python だけを宣言しています。
      // main.ts へのプル要求の失敗は無関係として除外されますが、ほかには問い合わせていません。
      // どこからも有効な応答がなく、空の結果では未解析のファイルを問題なしと判定してしまいます。
      // 拒否の文言は担当範囲の状況を伝えます。
      // もともとファイルを担当できないサーバーの障害としては伝えません。
      const failingConnection = createConnection();
      failingConnection.request.mockRejectedValue(
        new Error('method not found'),
      );
      withServers([
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
            connection: failingConnection,
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'no configured server covers the queried file',
      );
      expect(result.error?.message).not.toContain('pyright');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('does not blame an irrelevant server whose pull resolved to nothing', async () => {
      // A disposed connection resolves `undefined` instead of rejecting; the
      // excused server's non-answer must not suppress the coverage fallback
      // either.
      //
      // 日本語
      // 破棄済みの接続は拒否の代わりに undefined で解決します。
      // 無関係として除外したサーバーから有効な応答がなければ、
      // 担当範囲のフォールバック判定を抑止しないことを確認します。
      const silentConnection = createConnection();
      silentConnection.request.mockResolvedValue(undefined);
      withServers([
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
            connection: silentConnection,
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'no configured server covers the queried file',
      );
      expect(result.error?.message).not.toContain('pyright');
    });

    it('keeps a clean answer from the only queried server that answered', async () => {
      // The queried server is READY, owns the JS/TS family, and returned an
      // authoritative empty report, so its answer is the backing the gate
      // requires: for a placeable extension the gate demands a positively
      // owning answerer, and this one provides it.
      //
      // 日本語
      // 照会先のサーバーは READY で、JavaScript と TypeScript 系の担当です。
      // 担当サーバーとして有効な空レポートを返すので、必要な判定根拠が揃います。
      // 拡張子から言語を特定できる場合、明確に担当するサーバーの応答が必要です。
      // このサーバーはその条件を満たします。
      const jsFile = path.join(directory, 'index.js');
      fs.writeFileSync(jsFile, 'const a = 1;\n');
      mockDiagnosticsResponses(connection);
      const result = await run(
        lspTool()
          .build({ operation: 'diagnostics', filePath: jsFile })
          .execute(new AbortController().signal),
      );
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('refuses a clean answer whose only backer could never own the file', async () => {
      // The sole configured server is READY and returns an authoritative empty
      // report, so nothing failed and nothing was skipped — but it declares
      // python only, so its report says nothing about main.ts.
      //
      // 日本語
      // 設定済みサーバーは1台だけで、READY 状態で有効な空レポートを返します。
      // 失敗やスキップはありませんが、宣言する言語は python だけです。
      // このレポートから main.ts の状態は判断できません。
      withServers([
        [
          'pyright',
          {
            ...emptyReportHandle('pyright'),
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'could not be attributed to the queried file',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('refuses a clean answer whose only backer is keyed by a language ID', async () => {
      // The `cpp` twin of the python-only refusal above. `cpp` is absent from
      // LANGUAGE_ID_TO_EXTENSIONS only because the ID already equals the
      // extension, so it is just as attributable: a lone clangd still cannot
      // certify main.ts clean.
      //
      // 日本語
      // 前の Python 専用サーバーと同じ検証を cpp について行います。
      // LANGUAGE_ID_TO_EXTENSIONS に cpp がないのは、言語 ID と拡張子がすでに一致するためです。
      // この場合も担当は同じように特定できるので、clangd だけでは
      // main.ts を問題なしと判定できません。
      withServers([
        [
          'clangd',
          {
            ...emptyReportHandle('clangd'),
            config: { ...handle.config, name: 'clangd', languages: ['cpp'] },
          },
        ],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'could not be attributed to the queried file',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it.each([
      ['cpp', 'clangd', 'header.h'],
      ['typescript', 'tsls', 'main.mts'],
      ['dockerfile', 'docker-ls', 'Dockerfile'],
    ] as const)(
      'keeps a clean answer from the declared owner for %s',
      async (language, name, fileName) => {
        // The diagnostics-local tables place `.h` and `.mts`; an extensionless
        // name remains undecidable. In both cases the declared server's
        // authoritative empty report must stand.
        //
        // 日本語
        // 診断用の対応表では .h と .mts の言語を特定できます。拡張子がない場合は特定できません。
        // どちらの場合も、対象言語を宣言したサーバーからの
        // 空レポートを有効な判定根拠として扱います。
        const [targetPath] = addFile(fileName, 'export const value = 1;\n');
        const answerer = createConnection();
        mockDiagnosticsResponses(answerer);
        withServers([[name, serverOn(name, [language], answerer)]]);
        const result = await execute(lspTool(), {
          operation: 'diagnostics',
          filePath: targetPath,
        });
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toMatch(/^No diagnostics found/);
      },
    );

    it('keeps a clean answer for a non-file URI the tables cannot place', async () => {
      // The non-`file:` half of the same gate: a `jdt://…` virtual document is
      // never sent a `didOpen`, so its pass-through answer is surfaced on
      // relevance alone. That is the residue recorded in
      // docs/design/lsp-disk-document-sync.md — pinned here so a later change
      // to the ownership rule cannot silently turn it into a refusal.
      //
      // 日本語
      // 同じ判定の file: 以外のケースです。jdt://… の仮想ドキュメントには
      // didOpen を送らないため、関連性の判定だけでサーバーの応答をそのまま返します。
      // この例外は docs/design/lsp-disk-document-sync.md に記録されています。
      // 将来の担当判定ルールの変更によって、
      // 意図せず拒否されるようにならないことを確認します。
      const virtualUri = 'jdt://contents/Foo.java?=%2Fsrc';
      mockDiagnosticsResponses(connection);
      await expect(run(service.diagnostics(virtualUri))).resolves.toEqual([]);
      expect(connection.request).toHaveBeenCalledWith(
        'textDocument/diagnostic',
        expect.objectContaining({ textDocument: { uri: virtualUri } }),
      );
    });

    it('does not let a failed sibling veto a clean answer for a placeable extension', async () => {
      // `.go` is placeable through DIAGNOSTIC_LANGUAGE_IDS, so a downed python
      // server provably cannot own main.go and is excused from the veto list
      // rather than counted as unreachable; gopls's authoritative empty report
      // stands.
      //
      // 日本語
      // DIAGNOSTIC_LANGUAGE_IDS から .go の言語を特定できます。
      // 停止中の Python サーバーは main.go を担当しないと判断できるため、
      // 到達不能によって判定を阻むサーバーの一覧から除外します。
      // 担当する gopls の空レポートは有効です。
      const [goPath] = addFile('main.go', 'package main\n');
      const gopls = createConnection();
      mockDiagnosticsResponses(gopls);
      withServers([
        ['go', serverOn('gopls', ['go'], gopls)],
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['python'],
            },
            status: 'FAILED',
            connection: undefined,
            error: new Error('command not found: pyright'),
          },
        ],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: goPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it.each([
      'python',
      'cpp',
      'java',
      'go',
      'javascript',
      'javascriptreact',
      'kotlin',
    ])(
      'does not let a downed %s sibling veto a clean answer it cannot own',
      async (languageId) => {
        // The ready server holds the `.ts` answer, and each downed sibling
        // provably cannot own it: `python` shows the excuse needs the queried
        // URI (drop the third argument to `unreachableDiagnosticServers` and
        // this row vetoes again), `cpp`, `java` and `go` are identity-mapped,
        // `javascript`/`javascriptreact` serve no `.ts` at all while the
        // family widening stays one-directional, and `kotlin` reaches `.kt`
        // only through an alias row.
        //
        // 日本語
        // 準備済みのサーバーが .ts に応答し、停止中の他のサーバーはどれも担当しないと判断できます。
        // python のケースを無関係として除外するには、照会した URI が必要です。
        // unreachableDiagnosticServers の第3引数を削除すると、
        // このケースではふたたび判定が拒否されます。cpp、java、go は拡張子と同じ ID です。
        // javascript と javascriptreact は .ts を担当しません。
        // 言語系を広げる方向は一方向だけで、kotlin は
        // 別名の行から .kt に対応します。
        mockDiagnosticsResponses(connection);
        const failedSibling: LspServerHandle = {
          ...handle,
          config: {
            ...handle.config,
            name: languageId,
            languages: [languageId],
          },
          status: 'FAILED',
          connection: undefined,
          error: new Error(`command not found: ${languageId}`),
        };
        withServers([
          ['test', handle],
          [languageId, failedSibling],
        ]);
        const result = await run(queryDiagnosticsTool('diagnostics'));
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toMatch(/^No diagnostics found/);
      },
    );

    it('does not let a downed rust sibling with an explicit mapping veto a clean answer it cannot own', async () => {
      // The `extensionToLanguage` twin of the identity-mapped cases above: the
      // mapping sends extension derivation down its keys branch, so `rust`
      // reaches the owner set only through its alias row. That row carries the
      // language ID as well as `.rs`, so the downed sibling is still provably
      // unable to own main.ts and the ready server's empty report stands.
      //
      // 日本語
      // 上の言語 ID と拡張子が一致するケースについて、extensionToLanguage 側も検証します。
      // マッピングがあると拡張子の取得にはキーを使うため、
      // rust が担当集合に入る根拠は別名の行だけです。
      // この行には言語 ID と .rs の両方があるため、停止中のサーバーは
      // main.ts を担当しないと判断できます。準備済みのサーバーの空レポートは有効です。
      mockDiagnosticsResponses(connection);
      const failedSibling: LspServerHandle = {
        ...handle,
        config: {
          ...handle.config,
          name: 'rust',
          languages: ['rust'],
          extensionToLanguage: { '.rs': 'rust' },
        },
        status: 'FAILED',
        connection: undefined,
        error: new Error('command not found: rust-analyzer'),
      };
      withServers([
        ['test', handle],
        ['rust', failedSibling],
      ]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('does not excuse a failed server whose config key is capitalized', async () => {
      // `.lsp.json` keys reach `languages` unnormalized. `"Python"` derives
      // no attributable extension, so the relevance rule fails CLOSED: the
      // downed server keeps its veto on the `.py` query and its failure is
      // named, instead of the sibling's empty report certifying the file.
      //
      // 日本語
      // .lsp.json のキーは正規化されずに languages に入ります。
      // "Python" からは担当拡張子を特定できず、安全側に倒すため、
      // 停止中のサーバーは .py への照会の判定を引き続き阻み、その失敗を表示します。
      // 別のサーバーの空レポートだけで問題なしとは判定しません。
      addFile('main.py', 'x = 1\n');
      mockDiagnosticsResponses(connection);
      const failingConnection = createConnection();
      failingConnection.request.mockRejectedValue(
        new Error('method not found'),
      );
      withServers([
        ['test', handle],
        [
          'pyright',
          {
            ...handle,
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['Python'],
            },
            connection: failingConnection,
          },
        ],
      ]);
      const result = await run(
        lspTool()
          .build({
            operation: 'diagnostics',
            filePath: path.join(directory, 'main.py'),
          })
          .execute(new AbortController().signal),
      );
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('method not found');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('counts a capitalized TypeScript key as owning the .ts file it answered', async () => {
      // The case the lowercase normalization actually decides: `TypeScript`
      // must derive `ts` on the OWNER side exactly like `typescript` does, or
      // its authoritative empty report stops backing main.ts and the
      // sibling's -32601 refusal flips a clean file to a hard tool error.
      //
      // 日本語
      // 小文字への正規化で結果が変わるケースです。TypeScript が
      // typescript と同じように、担当判定で ts に対応する必要があります。
      // そうならなければ、担当サーバーの空レポートが main.ts の判定根拠から外れ、
      // 別のサーバーの -32601 によって問題のないファイルがツールエラーになります。
      const [tsPath] = addFile('main.ts', 'const x: number = 1;\n');
      const answerer = createConnection();
      mockDiagnosticsResponses(answerer);
      withServers([
        [
          'TypeScript',
          serverOn('typescript-language-server', ['TypeScript'], answerer),
        ],
        ['ts', serverOn('tsls', ['typescript'], refusingConnection(-32601))],
      ]);
      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: tsPath,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('does not excuse a downed typescript server from a .js query it serves', async () => {
      // `typescript-language-server` answers for `.js` as well, so a FAILED
      // `typescript` handle keeps its veto on an `index.js` query instead of
      // being excused by a `{ts,tsx}` declaration; the sibling's empty report
      // is no backing for a file the downed server owned.
      //
      // 日本語
      // typescript-language-server は .js も担当します。
      // そのため typescript のハンドルが FAILED なら、index.js の照会の判定は成立しません。
      // 宣言上の拡張子が {ts,tsx} でも無関係にはできません。
      // 別のサーバーの空レポートでは、停止中のサーバーが担当するファイルの状態を判断できません。
      addFile('index.js', 'const a = 1;\n');
      const failedHandle: LspServerHandle = {
        ...handle,
        config: { ...handle.config, name: 'typescript' },
        status: 'FAILED',
        connection: undefined,
      };
      withServers([
        [
          'healthy',
          {
            ...emptyReportHandle('healthy'),
            config: { ...handle.config, name: 'healthy', languages: ['yaml'] },
          },
        ],
        ['typescript', failedHandle],
      ]);
      const result = await run(
        lspTool()
          .build({
            operation: 'diagnostics',
            filePath: path.join(directory, 'index.js'),
          })
          .execute(new AbortController().signal),
      );
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain('typescript is failed');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('does not blame a server that could never own the file when no server is ready', async () => {
      // Only a python server is configured and it is down; querying main.ts
      // must still fail hard, but must name the real state instead of
      // pointing at pyright.
      //
      // 日本語
      // 設定済みのサーバーは Python 専用で、停止しています。main.ts への照会は失敗する必要があります。
      // エラーには実際の担当範囲を示します。
      // pyright の停止を原因として挙げる必要はありません。
      const failedPythonHandle: LspServerHandle = {
        ...handle,
        config: { ...handle.config, name: 'pyright', languages: ['python'] },
        status: 'FAILED',
        connection: undefined,
      };
      withServers([['pyright', failedPythonHandle]]);
      const result = await run(queryDiagnosticsTool('diagnostics'));
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'no configured server covers the queried file',
      );
      expect(result.error?.message).not.toContain('pyright');
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it('refuses a clean answer from a ready server keyed only by its server name', async () => {
      // `.lsp.json` keys reach `languages` unvalidated, so a `pyright` key
      // derives the guess `{'pyright'}`. That set proves nothing about
      // main.py, so its authoritative empty report cannot certify the file.
      //
      // 日本語
      // .lsp.json のキーは検証されずに languages に入ります。
      // キーが pyright の場合、推測した拡張子集合は {'pyright'} です。
      // この集合では main.py を担当すると判断できないため、サーバーの空レポートで問題なしとは判定できません。
      addFile('main.py', 'x = 1\n');
      withServers([
        [
          'pyright',
          {
            ...emptyReportHandle('pyright'),
            config: {
              ...handle.config,
              name: 'pyright',
              languages: ['pyright'],
            },
          },
        ],
      ]);
      const result = await run(
        lspTool()
          .build({
            operation: 'diagnostics',
            filePath: path.join(directory, 'main.py'),
          })
          .execute(new AbortController().signal),
      );
      expect(result.error).toMatchObject({
        type: ToolErrorType.EXECUTION_FAILED,
      });
      expect(result.error?.message).toContain(
        'could not be attributed to the queried file',
      );
      expect(result.llmContent).not.toContain('No diagnostics found');
    });

    it.each(['pyright', 'remote-lsp'])(
      'names a downed %s server keyed by its server name',
      async (key) => {
        // The unattributed guess must not excuse the failed server from the
        // veto: it really could own main.py, so the sibling's empty report is
        // no backing and the recorded cause has to reach the user.
        //
        // 日本語
        // 推測だけで担当不明になっている場合は、失敗したサーバーを無関係として除外できません。
        // 実際には main.py を担当する可能性があり、別のサーバーの空レポートは判定の根拠になりません。
        // 記録した原因をユーザーに伝える必要があります。
        addFile('main.py', 'x = 1\n');
        withServers([
          [
            'healthy',
            {
              ...emptyReportHandle('healthy'),
              config: {
                ...handle.config,
                name: 'healthy',
                languages: ['python'],
              },
            },
          ],
          [
            key,
            {
              ...handle,
              config: { ...handle.config, name: key, languages: [key] },
              status: 'FAILED',
              connection: undefined,
              error: new Error(`command not found: ${key}`),
            },
          ],
        ]);
        const result = await run(
          lspTool()
            .build({
              operation: 'diagnostics',
              filePath: path.join(directory, 'main.py'),
            })
            .execute(new AbortController().signal),
        );
        expect(result.error).toMatchObject({
          type: ToolErrorType.EXECUTION_FAILED,
        });
        expect(result.error?.message).toContain(`${key} is failed`);
        expect(result.llmContent).not.toContain('No diagnostics found');
      },
    );
  });
});
