/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { build } from 'esbuild';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ScriptRuntime } from './runtime.js';
import { ScriptWorkers } from './workers.js';
import {
  SCRIPT_LIMIT_ERRORS,
  SCRIPT_LIMITS,
  SCRIPT_RESULT_TOO_LARGE_ERROR,
  STORE_LIMITS,
  ScriptToolError,
  type JsonObject,
  type ScriptHost,
  type ScriptNamespace,
  type ScriptStartMessage,
  type ScriptToolDescription,
  type ScriptWorkerData,
  type WorkerMessage,
} from './types.js';
import { ToolSearchIndex } from './tool-search.js';
import { ScriptToolDiscovery } from './discovery.js';

// 【補足】このファイルの役割: runtime.ts の ScriptRuntime（CodeMode スクリプトの実行エンジン）の結合テスト。
// CodeMode とは、モデルが書いた JavaScript を QuickJS（WASM 版 JS エンジン）上で隔離実行し、
// スクリプト内から tools.Read(...) などのツールを呼べるようにする仕組み。構成は次のとおり:
//   - ホスト側（runtime.ts）: Worker スレッドを起動し、メッセージで来る call / output / done などを検証・処理し、
//     呼び出し回数・出力量・画像・実行時間などの予算（budget）を強制する
//   - Worker 側（worker.ts）: QuickJS VM 上でゲスト（スクリプト）コードを実行する
//   - ScriptHost: 実際のツール実行を担う（本番は host.ts の CodeModeHost。このテストでは vi.fn() などのモック）
// ツール結果だけをモックし、Worker・QuickJS ブリッジ・制限処理は本番コードを使うことで、
// 「ゲストのスクリプトがホストを壊せない／予算を回避できない」ことを実際の VM で検証している。
// 呼び出し元の本番コードは tools/code-mode.ts の execute()（ScriptRuntime.shared().execute(...)）。

// 【補足】beforeAll で worker.ts を esbuild で 1 ファイルの ESM にバンドルし、一時ディレクトリに出力する。
// Worker スレッドは TypeScript を直接読めないため、テスト開始前に JS へ変換しておく必要がある。
// 以降のテストは同じ runtime インスタンス（＝Worker プール）を共有する。
let directory: string;
let runtime: ScriptRuntime;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'test-codemode-'));
  const outfile = join(directory, 'worker.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('./worker.ts', import.meta.url))],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
  });
  runtime = new ScriptRuntime(outfile);
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
/**
 * Answers discovery over the admitted catalog with the same class CodeModeHost uses.
 *
 * 日本語
 * 許可されたカタログ（admitted catalog）に対するツール探索（discovery）要求に、CodeModeHost と同じクラスで応答する。
 * 【補足】スクリプト内の searchTools() / describeTool() / describeNamespace() はホストの discover に届く。
 * catalog のうち tools に含まれる（＝このスクリプトで呼べる）ものだけを探索対象にし、本番と同じ
 * ScriptToolDiscovery / ToolSearchIndex（BM25 検索）で答えることで、探索の挙動を本物に近づけている。
 */
const catalogDiscovery = (
  catalog: readonly ScriptToolDescription[],
  tools: readonly string[],
  namespaces: readonly ScriptNamespace[] = [],
): NonNullable<ScriptHost['discover']> => {
  const admitted = catalog.filter((entry) => tools.includes(entry.name));
  const discovery = new ScriptToolDiscovery(
    admitted,
    namespaces,
    () => new ToolSearchIndex(admitted, namespaces),
  );
  return (request) => discovery.discover(request);
};
// 【補足】テスト用の実行ヘルパー。引数:
//   code: ゲストのスクリプト本文 / host: ツール実行のモック（既定は常に null を返す）/
//   tools: tools.X(...) で呼べるツール名 / directTools: スクリプトからは呼べずモデルが直接呼ぶべきツール名 /
//   toolCatalog: 探索用のツール説明一覧。タイムアウトは 5 秒。
// `{ discover: ..., ...host }` はスプレッド構文で、host に discover があればそちらが優先（後勝ち）になる。
const execute = (
  code: string,
  host: ScriptHost = { call: async () => null },
  tools: string[] = [],
  directTools: string[] = [],
  toolCatalog: ScriptToolDescription[] = [],
) =>
  runtime.execute(
    {
      code,
      tools,
      directTools,
      toolCatalog,
      signal: new AbortController().signal,
      timeoutMs: 5000,
    },
    { discover: catalogDiscovery(toolCatalog, tools), ...host },
  );

// Original scripts from the nine benchmark failures; tool results are mocked,
// while the Worker, QuickJS bridge and session memo use production code.
//
// 日本語
// ベンチマークで失敗した 9 本の実スクリプトをそのまま使う。ツール結果だけはモックし、
// Worker・QuickJS ブリッジ・セッションメモ（store/load）は本番コードを使う。
// 【補足】トップレベル await（モジュール直下での await）で JSON フィクスチャを読み込んでいる（ESM の機能）。
const memoScripts: Array<{ name: string; code: string }> = JSON.parse(
  await readFile(
    new URL('./fixtures/memo-pending-scripts.json', import.meta.url),
    'utf8',
  ),
);

describe('isolated script runtime', () => {
  // 【補足】JSON 化できない引数（undefined、BigInt の 1n、循環参照）でツールを呼ぶと、その呼び出しだけが
  // reject されスクリプト全体は止まらないこと。正常な tools.Read({}) は実行され、ホストの call は 1 回だけ。
  it('returns rejected promises for unserializable arguments without abandoning other calls', async () => {
    const call = vi.fn(async () => 'ok');
    const result = await execute(
      `
      const cycle = {}; cycle.self = cycle;
      const results = await Promise.allSettled([tools.Read(undefined), tools.Read({value: 1n}), tools.Read(cycle), tools.Read({})]);
      text(results.map(r => r.status));
    `,
      { call },
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['["rejected","rejected","rejected","fulfilled"]'],
    });
    expect(call).toHaveBeenCalledOnce();
  });

  // 【補足】prewarm（事前起動）した予備 Worker（spare）が、取得される前に初期化失敗を報告したら
  // その Worker を捨てて新しいものを使うこと。テスト用の偽 Worker スクリプトを書き出し、
  // Reflect.get で private な内部フィールド（workers.spare）を覗いて失敗を注入している。
  it('discards a spare worker that reports initialization failure before acquisition', async () => {
    const path = join(directory, 'failing-spare.mjs');
    await writeFile(
      path,
      `import {parentPort} from 'node:worker_threads';
      let failed = false;
      parentPort.on('message', message => {
        if (message.type === 'fail') { failed = true; parentPort.postMessage({type:'done',status:'error',errorKind:'runtime_start'}); }
        else if (message.type === 'start' && !failed) parentPort.postMessage({type:'done',status:'completed'});
      });`,
    );
    const warm = new ScriptRuntime(path, { prewarm: true });
    const run = () =>
      warm.execute(
        {
          code: '',
          tools: [],
          signal: new AbortController().signal,
          timeoutMs: 1000,
        },
        { call: async () => null },
      );
    expect((await run()).status).toBe('completed');
    const spare = Reflect.get(Reflect.get(warm, 'workers'), 'spare') as {
      worker: Worker;
    };
    const failed = once(spare.worker, 'message');
    spare.worker.postMessage({ type: 'fail' });
    await failed;
    expect((await run()).status).toBe('completed');
    const next = Reflect.get(Reflect.get(warm, 'workers'), 'spare') as {
      worker: Worker;
    };
    await next.worker.terminate();
  });

  // 【補足】不正な（中身が空の）WASM モジュールを渡すと VM 初期化に失敗し、'start' を待たずに
  // errorKind: 'runtime_start' の done を送って Worker が終了すること（ゾンビ Worker を残さない）。
  it('exits after VM initialization fails even without a start message', async () => {
    const wasm = await WebAssembly.compile(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    );
    const worker = new Worker(join(directory, 'worker.mjs'), {
      workerData: { wasm },
      execArgv: [],
    });
    const exited = once(worker, 'exit');
    try {
      const [message] = await once(worker, 'message');
      expect(message).toMatchObject({
        type: 'done',
        status: 'error',
        errorKind: 'runtime_start',
      });
      await exited;
    } finally {
      await worker.terminate();
    }
  });
  // 【補足】text() に undefined / null / 0 / false / '' を渡しても、それぞれの文字列表現が出力されること。
  // 一方 `return undefined;` は出力を増やさない（戻り値なしと同じ扱い）。
  it('prints undefined fields without changing empty script return behavior', async () => {
    const result = await execute(
      'const r = await tools.Read({}); text(r.missing); text(null); text(0); text(false); text("");',
      { call: async () => ({ content: 'read' }) },
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['undefined', 'null', '0', 'false', ''],
    });
    expect(await execute('return undefined;')).toEqual({
      status: 'completed',
      output: [],
    });
  });

  // 【補足】探索系 API の検証:
  //   - ALL_TOOLS（呼べるツール一覧）は凍結（Object.freeze）されていて書き換えできない
  //   - 呼べないツール（Hidden）は describeTool で undefined、searchTools にも出ない
  //   - 探索だけではツールは実行されない（call は呼ばれない）
  //   - 次のスクリプト実行には前回のカタログが残らない（実行ごとに独立）
  it('discovers only callable tools without executing them or allowing catalog mutation', async () => {
    const call = vi.fn(async () => null);
    const catalog = [
      {
        name: 'Read',
        description: 'Read a file: Promise<{ content: string }>',
      },
      {
        name: 'Bash',
        description: 'Run a shell command: Promise<{ output: string }>',
      },
      { name: 'Hidden', description: 'private hidden tool' },
      { name: '$private', description: 'private host helper' },
    ];
    const result = await execute(
      `
      ALL_TOOLS[0].description = 'changed';
      text([Object.isFrozen(ALL_TOOLS), Object.isFrozen(ALL_TOOLS[0])]);
      text(ALL_TOOLS.map(t => t.name));
      text(await describeTool('Read'));
      text(await describeTool('Hidden'));
      text(await searchTools('shell command', {limit: 1}));
      text(await searchTools('missing'));
      text((await searchTools('')).length);
      `,
      { call },
      ['Read', 'Bash'],
      ['TaskCreate'],
      catalog,
    );
    expect(result).toEqual({
      status: 'completed',
      output: [
        '[true,true]',
        '["Read","Bash"]',
        catalog[0].description,
        'undefined',
        JSON.stringify([catalog[1]]),
        '[]',
        '2',
      ],
    });
    expect(call).not.toHaveBeenCalled();
    const next = await execute(
      'text(ALL_TOOLS); text(await describeTool("Read"));',
    );
    expect(next.output).toEqual(['[]', 'undefined']);
  });

  // 【補足】searchTools の format: 'compact'（名前・概要・入力型の要約）と describeTool の format: 'schema'
  // （JSON Schema 全体）の検証。返されたスキーマを書き換えても次回の取得結果は変わらない（毎回新しいコピー）。
  // 名前空間（namespace）での絞り込み、空白だけ・ストップワードだけのクエリが空配列になることも確認する。
  it('returns compact matches and fresh, scoped schema details without calling tools', async () => {
    const name = 'mcp__docs__search_documents';
    const inputSchema = {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'An absolute document path.' },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    };
    const definition = { description: 'Search documents. Returns matching paths.', inputSchema };
    const call = vi.fn(async () => null);
    const result = await execute(`
      const compact = {format: "compact", namespace: "docs"};
      const [match] = await searchTools("search documents", compact);
      text(match);
      const detail = await describeTool(match.name, {format: "schema"});
      detail.inputSchema.required.pop();
      text(await describeTool(match.name, {format: "schema"}));
      text(await describeTool("Hidden", {format: "schema"}));
      text(await searchTools("   ", compact));
      text(await searchTools("the", compact));
      text(await searchTools("unavailable", compact));
      text(await searchTools("search documents", {...compact, namespace: "other"}));
      text(await searchTools("search documents"));
      text(await describeTool(match.name));
    `, { call }, [name], [], [
      { name, namespace: 'docs', description: 'legacy signature', definition },
      { name: 'Hidden', description: 'private', definition },
    ]);
    expect(result.status).toBe('completed');
    expect(result.output.slice(0, -1).map(s => JSON.parse(s))).toEqual([
      { name, about: 'Search documents.', input: '{ path: string; limit?: number; }' },
      { name, ...definition },
      { error: expect.stringContaining('Hidden') },
      { error: expect.stringContaining('describeNamespace') },
      [], [], [], [{ name, description: 'legacy signature' }],
    ]);
    expect(result.output.at(-1)).toBe('legacy signature');
    expect(call).not.toHaveBeenCalled();
  });

  // 【補足】ツール名と完全一致するものを説明文の一致より上位にすること、
  // および不正な引数（null や limit: 0 / 1.5）は reject されること。
  it('validates discovery queries and ranks exact tool names before description matches', async () => {
    const result = await execute(
      `
      text((await searchTools('Read', {limit: 1})).map(t => t.name));
      const invalid = await Promise.allSettled([
        describeTool(null), searchTools(null), searchTools('read', null),
        searchTools('read', {limit: 0}), searchTools('read', {limit: 1.5}),
      ]);
      text(invalid.map(r => r.status));
      `,
      undefined,
      ['Grep', 'Read'],
      [],
      [
        { name: 'Grep', description: 'Read search results' },
        { name: 'Read', description: 'Read a file' },
      ],
    );
    expect(result).toEqual({
      status: 'completed',
      output: [
        '["Read"]',
        '["rejected","rejected","rejected","rejected","rejected"]',
      ],
    });
  });

  // 【補足】探索（ホストへの問い合わせ）回数には上限（SCRIPT_LIMITS.lookups）があり、超えると status: 'limit'。
  // 無限ループで探索し続けるスクリプトがホストに負荷をかけ続けるのを防ぐ。
  it('limits the number of host lookups per script', async () => {
    const result = await execute(
      `for (let i = 0; i <= ${SCRIPT_LIMITS.lookups}; i++) await searchTools('x');`,
    );
    expect(result).toMatchObject({
      status: 'limit',
      error: SCRIPT_LIMIT_ERRORS.lookups,
    });
  });

  // 【補足】BM25（全文検索の代表的なスコアリング手法）によるツール探索、MCP サーバー単位の名前空間、
  // 画像出力 API（image()）のテスト群。中国語の説明文を持つツールで CJK（漢字圏）の bigram 分割も検証する。
  describe('BM25 discovery, namespaces and images', () => {
    const catalog: ScriptToolDescription[] = [
      {
        name: 'Read',
        description: 'Read a file from disk. Reads the file path.',
      },
      {
        name: 'mcp__github__search_issues',
        description: 'Search issues in a repository',
        namespace: 'github',
      },
      {
        name: 'mcp__github__get_file',
        description: 'Get file contents of a repository file',
        namespace: 'github',
      },
      {
        name: 'mcp__dev-docs__search',
        description: 'Search documentation pages',
        namespace: 'dev-docs',
      },
      { name: 'Grep', description: '搜索代码仓库中的问题' },
      { name: 'Glob', description: '读取文件内容' },
    ];
    const namespaces = [
      {
        name: 'github',
        description: 'GitHub issues and pull requests',
        instructions: 'Use owner/repo names.',
        tools: [
          'mcp__github__search_issues',
          'mcp__github__get_file',
          'mcp__github__hidden',
        ],
      },
      { name: 'dev-docs', tools: ['mcp__dev-docs__search'] },
    ];
    const run = (code: string) =>
      runtime.execute(
        {
          code,
          tools: catalog.map((entry) => entry.name),
          toolCatalog: catalog,
          signal: new AbortController().signal,
          timeoutMs: 5000,
        },
        {
          call: async () => null,
          discover: catalogDiscovery(
            catalog,
            catalog.map((entry) => entry.name),
            namespaces,
          ),
        },
      );
    // 【補足】各テストのスクリプト冒頭に差し込む小さなヘルパー定義（結果からツール名だけを取り出す）。
    const names = 'const names = r => r.map(t => t.name);';

    // 【補足】語幹処理（stemming: 'issue' と 'issues' を同一視）、名前空間フィルター（'mcp__dev_docs' や
    // 'GitHub' のような表記ゆれでも一致）、名前空間の説明文の寄与、CJK bigram 検索を確認する。
    it('ranks by BM25 with stemming, namespace filters and CJK bigrams', async () => {
      const result = await run(`${names}
        text(names(await searchTools('search issues', {limit: 2})));
        text(names(await searchTools('issue', {limit: 1})));
        text(names(await searchTools('pull requests', {limit: 1})));
        text(names(await searchTools('search', {namespace: 'mcp__dev_docs'})));
        text(names(await searchTools('file', {namespace: 'GitHub'})));
        text(names(await searchTools('搜索问题', {limit: 1})));
        text((await searchTools('', {limit: 3})).length);
        text(names(await searchTools('zzz')));
        text((await Promise.allSettled([searchTools('x', {namespace: 1})]))[0].status);
      `);
      expect(result.status).toBe('completed');
      expect(result.output).toEqual([
        '["mcp__github__search_issues","mcp__dev-docs__search"]',
        '["mcp__github__search_issues"]',
        // Server metadata contributes to ranking.
        // サーバー（名前空間）のメタデータも順位付けに寄与する。
        '["mcp__github__search_issues"]',
        '["mcp__dev-docs__search"]',
        '["mcp__github__get_file"]',
        '["Grep"]',
        '3',
        '[]',
        'rejected',
      ]);
    });

    // 【補足】describeNamespace はどの表記（'mcp__github' / 'dev_docs'）でも名前空間を見つけ、
    // そのうち呼べるツールだけを列挙する（'mcp__github__hidden' は呼べないので出ない）。
    it('describes namespaces by any server spelling, listing only callable tools', async () => {
      const result = await run(`
        text(await describeNamespace('mcp__github'));
        text((await describeNamespace('dev_docs')).tools);
        text(await describeNamespace('missing'));
        text((await Promise.allSettled([describeNamespace(1)]))[0].status);
      `);
      expect(result.output).toEqual([
        JSON.stringify({
          name: 'github',
          description: 'GitHub issues and pull requests',
          instructions: 'Use owner/repo names.',
          tools: ['mcp__github__search_issues', 'mcp__github__get_file'],
        }),
        '["mcp__dev-docs__search"]',
        'undefined',
        'rejected',
      ]);
    });

    // 【補足】image() に渡した正しい画像は順番どおりホストに渡り、出力には '[image N: mime]' の目印が入る。
    // 'image/jpg' は 'image/jpeg' に正規化。対応外の形式・不正な base64・URL は catch 可能なエラーになる。
    it('forwards valid images in order and rejects malformed ones catchably', async () => {
      const result = await run(`
        text('before');
        image({type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png'});
        image('data:image/jpg;base64,/9j/4AAQ');
        const bad = await Promise.allSettled([
          (async () => image({type: 'image', data: 'abc', mimeType: 'image/tiff'}))(),
          (async () => image({type: 'image', data: 'not base64!', mimeType: 'image/png'}))(),
          (async () => image('https://example.com/a.png'))(),
        ]);
        text(bad.map(r => r.status));
      `);
      expect(result).toEqual({
        status: 'completed',
        output: [
          'before',
          '[image 1: image/png]',
          '[image 2: image/jpeg]',
          '["rejected","rejected","rejected"]',
        ],
        images: [
          { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { mimeType: 'image/jpeg', data: '/9j/4AAQ' },
        ],
      });
    });

    // 【補足】画像枚数の上限を超えるとスクリプトを止め（status: 'limit'）、上限枚数までは結果に残す。
    it('stops the script when the image count limit is exceeded', async () => {
      const result = await run(`
        for (let i = 0; i <= ${SCRIPT_LIMITS.images}; i++)
          image({type: 'image', data: 'AAAA', mimeType: 'image/png'});
      `);
      expect(result.status).toBe('limit');
      expect(result.images).toHaveLength(SCRIPT_LIMITS.images);
    });

    // 【補足】image({path}) はホストの readImage() でファイルを読み、インライン画像と通し番号で並べる。
    // ホストの読み取りエラー（画像でない）、空パス、data にパスを渡す誤用は、それぞれ分かりやすいエラーになる。
    it('shows a local image file through the host and numbers it with inline images', async () => {
      const readImage = vi.fn(async (path: string) => {
        if (path.endsWith('.txt'))
          throw new ScriptToolError({
            kind: 'execution',
            toolName: 'Read',
            message: 'Not an image file',
          });
        return { mimeType: 'image/jpeg', data: '/9j/4AAQ' };
      });
      const result = await execute(
        `
        image({type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png'});
        text(await image({path: '/tmp/a.jpg'}));
        const failed = await Promise.allSettled([
          image({path: '/tmp/notes.txt'}),
          image({path: ''}),
          (async () => image({type: 'image', data: '/tmp/a.jpg', mimeType: 'image/jpeg'}))(),
        ]);
        text(failed.map(r => r.status === 'rejected' ? r.reason.name + ': ' + r.reason.message : r.status));
        `,
        { call: async () => null, readImage },
      );
      expect(result).toEqual({
        status: 'completed',
        output: [
          '[image 1: image/png]',
          '[image 2: image/jpeg]',
          'null',
          expect.stringContaining(
            '["ToolCallError: Not an image file","Error: image() path must be a non-empty file path","Error: image() data must be base64 without whitespace; to show a file, await image({path})"]',
          ),
        ],
        images: [
          { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { mimeType: 'image/jpeg', data: '/9j/4AAQ' },
        ],
      });
      expect(readImage.mock.calls.map(([path]) => path)).toEqual([
        '/tmp/a.jpg',
        '/tmp/notes.txt',
      ]);
    });

    // 【補足】インライン画像とファイル画像は同じバイト予算（SCRIPT_LIMITS.imageBytes）を共有する。
    // overflow=0 ならちょうど予算内で完了、4 バイト超過なら 'limit' で止まり 1 枚目だけ残る。
    it.each([0, 4])(
      'shares local and inline image byte budgets at overflow=%s',
      async (overflow) => {
        const result = await execute(
          `image({type: 'image', data: 'AAAA', mimeType: 'image/png'}); await image({path: '/tmp/large.png'}); text('done');`,
          {
            call: async () => null,
            readImage: async () => ({
              mimeType: 'image/png',
              data: 'A'.repeat(SCRIPT_LIMITS.imageBytes - 4 + overflow),
            }),
          },
        );
        expect(result.status).toBe(overflow ? 'limit' : 'completed');
        expect(result.images).toHaveLength(overflow ? 1 : 2);
        if (overflow) expect(result.limitKind).toBe('images');
        else expect(result.output).toContain('done');
      },
    );

    // 【補足】引数サイズ上限を超える長いパスでも VM 側で弾かずホストに渡し、ホストのエラー
    // （ENAMETOOLONG）をそのままスクリプトに伝える。パスの妥当性判断はファイルを読む側に任せる。
    it('forwards long image paths to the host and propagates its read error', async () => {
      const pathLength = SCRIPT_LIMITS.argumentBytes + 1;
      const readImage = vi
        .fn<NonNullable<ScriptHost['readImage']>>()
        .mockRejectedValue(new Error('ENAMETOOLONG: file name too long'));
      const result = await execute(
        `try { await image({path: 'x'.repeat(${pathLength})}); } catch (error) { text(error.message); }`,
        { call: async () => null, readImage },
      );
      expect(readImage).toHaveBeenCalledExactlyOnceWith('x'.repeat(pathLength));
      expect(result).toEqual({
        status: 'completed',
        output: ['ENAMETOOLONG: file name too long'],
      });
    });

    // 【補足】ホストが readImage を持たない（ファイル画像非対応）場合は catch 可能なエラーになる。
    it('rejects image({path}) catchably when the host cannot read files', async () => {
      const result = await execute(`
        try { await image({path: '/tmp/a.png'}); } catch (error) { text(error.message); }
      `);
      expect(result).toEqual({
        status: 'completed',
        output: ['Image files are not available to this script'],
      });
    });

    // 【補足】ファイルから読んだ画像も枚数上限に数えられる。
    it('counts image files against the image budget', async () => {
      const result = await execute(
        `for (let i = 0; i <= ${SCRIPT_LIMITS.images}; i++) await image({path: '/tmp/' + i + '.png'});`,
        {
          call: async () => null,
          readImage: async () => ({ mimeType: 'image/png', data: 'AAAA' }),
        },
      );
      expect(result.status).toBe('limit');
      expect(result.limitKind).toBe('images');
      expect(result.images).toHaveLength(SCRIPT_LIMITS.images);
    });
  });

  // 【補足】ツール呼び出しは Promise を返すので Promise.all / Promise.allSettled と組み合わせられる。
  // allSettled ではホストの例外が reason.message としてそのまま見えることを確認する。
  it('uses direct results with Promise.all and preserves failures with Promise.allSettled', async () => {
    const result = await execute(
      `
      const [r] = await Promise.all([tools.Read({})]);
      text(r.content);
      const results = await Promise.allSettled([tools.Read({}), tools.Read({fail: true})]);
      text(results.map(r => r.status === 'fulfilled' ? r.value.content : r.reason.message));
      `,
      {
        call: async (_name, args) => {
          if (args['fail']) throw new Error('read failed');
          return { content: 'read' };
        },
      },
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['read', '["read","read failed"]'],
    });
  });

  // 【補足】ベンチマークの実スクリプトを、旧 API の memo.set( を store( に置き換えて実行し、
  // 完了すること・保留中の呼び出しが残らないこと・ストア書き込みが記録されることを確認する（回帰テスト）。
  // テスト名の $name はフィクスチャの name フィールドで置き換えられる。
  it.each(memoScripts)(
    'completes benchmark script $name after replacing async memo with store',
    async ({ code }) => {
      const result = await execute(
        code.replace(/\bmemo\.set\(/g, 'store('),
        {
          call: async () => ({
            content: 'example\n',
            totalLines: 1,
            complete: true,
            filenames: [],
            output: 'example',
            stderr: '',
            exitCode: 0,
          }),
        },
        ['Read', 'Grep', 'Bash'],
      );
      expect(result.status).toBe('completed');
      expect(result.pendingCalls).toBeUndefined();
      expect(result.storeWrites?.length).toBeGreaterThan(0);
    },
  );

  // 【補足】store(key, value) / load(key) はスクリプト実行をまたいで値を保存する同期 API。検証内容:
  //   - 旧 API の memo はもう存在しない（typeof memo === 'undefined'）
  //   - 保存時・読込時の両方でコピーされ、元オブジェクトや読込結果を変更しても保存値は変わらない
  //   - '__proto__' もただのキーとして扱う、未保存（undefined）と null を区別、undefined の保存は削除
  //   - Promise・undefined を含むオブジェクト・NaN・Date は JSON 値でないので拒否、合計サイズ上限超過も拒否
  //   - storeWrites（ホストに返す書き込み記録）には最終的に残った値だけが入る
  it('copies synchronous state, distinguishes missing/null, and rejects promises and oversized state', async () => {
    const result = await execute(`
      text(typeof memo);
      text(load('missing'));
      const value = {items: [1]}; store('__proto__', value); value.items.push(2);
      const copy = load('__proto__'); copy.items.push(3); text(load('__proto__'));
      store('null', null); text(load('null')); store('deleted', 1); store('deleted', undefined);
      for (const value of [Promise.resolve(1), {x: undefined}, NaN, new Date()]) {
        try { store('bad', value); } catch (e) { text(e.message); }
      }
      try { store('large', '中'.repeat(${Math.floor(STORE_LIMITS.totalBytes / 2)})); } catch (e) { text(e.message); }
    `);
    expect(result.status).toBe('completed');
    expect(result.output.slice(0, 4)).toEqual([
      'undefined',
      'undefined',
      '{"items":[1]}',
      'null',
    ]);
    expect(
      result.output.slice(4, 8).every((item) => item.includes('JSON value')),
    ).toBe(true);
    expect(result.output[8]).toContain('size limit');
    expect(result.storeWrites).toEqual([
      { key: '__proto__', value: { items: [1] } },
      { key: 'null', value: null },
    ]);
  });

  // 【補足】エラー情報が失われないことの検証:
  //   - 未処理の Promise reject はスクリプトのエラー（unhandled_rejection）になり、原因文を含む
  //   - catch 済みの reject は問題にならない
  //   - ToolCallError を text() / console.error / ネストした値で出力しても kind・toolName・callId が残る
  //   - 存在しないツール名（タイプミス 'Raed'）には「似た名前の呼べるツール」を提案する
  it('preserves rejection reasons and error fields in printed and thrown diagnostics', async () => {
    const unhandled = await execute(
      'Promise.reject(new Error("rejection detail"));',
    );
    expect(unhandled).toMatchObject({
      status: 'error',
      errorKind: 'unhandled_rejection',
      error: expect.stringContaining('rejection detail'),
    });
    const handled = await execute(
      'const p = Promise.reject(new Error("handled")); await p.catch(() => {});',
    );
    expect(handled.status).toBe('completed');
    const printed = await execute(
      'try { await tools.Read({}); } catch (e) { text(e); console.error(e); text([{reason:e}]); }',
      {
        call: async () => {
          throw new ScriptToolError({
            kind: 'invalid_args',
            toolName: 'Read',
            message: 'bad path',
            callId: 'child',
          });
        },
      },
      ['Read'],
    );
    expect(JSON.parse(printed.output[0])).toEqual({
      name: 'ToolCallError',
      message: 'bad path',
      kind: 'invalid_args',
      toolName: 'Read',
      callId: 'child',
    });
    expect(printed.output[1]).toBe(printed.output[0]);
    expect(printed.output[2]).toContain('bad path');
    const unavailable = await execute('tools.Raed({});', undefined, ['Read']);
    expect(unavailable.error).toContain('Similar callable tools: Read');
  });

  // 【補足】オブジェクトの中に入れた Promise は Promise.all が待たないため、ツール呼び出しが
  // 終わらないままスクリプトが終了する。その場合 status: 'incomplete' と pendingCalls で報告し、
  // 中途半端な状態の store 書き込みは破棄する（storeWrites を返さない）。
  it.each(['all', 'allSettled'])(
    'reports nested tool promises left pending by Promise.%s',
    async (method) => {
      const nested = await execute(
        `store("discard", true); await Promise.${method}([{p: tools.Read({})}]);`,
        {
          call: () => new Promise(() => {}),
        },
        ['Read'],
      );
      expect(nested).toMatchObject({
        status: 'incomplete',
        pendingCalls: [{ name: 'Read' }],
      });
      expect(nested).not.toHaveProperty('storeWrites');
    },
  );

  // 【補足】スクリプトから呼べないツール（TaskCreate）を呼んだとき、そのツールがモデルから直接呼べる
  // （directTools にある）場合だけ「TaskCreate を直接呼んでください」と案内する。呼べないものを案内しないため。
  it.each([true, false])(
    'only suggests a direct tool when exposed (%s)',
    async (available) => {
      const call = vi.fn(async () => null);
      const result = await execute(
        `
      try { await tools.TaskCreate({}); }
      catch (e) { text([e.name, e.kind, e.toolName, e.message]); }
    `,
        { call },
        ['Read'],
        available ? ['TaskCreate'] : [],
      );
      expect(result.status).toBe('completed');
      expect(result.output[0]).toContain('ToolCallError');
      expect(result.output[0]).toContain('unavailable');
      expect(result.output[0]).toContain('TaskCreate');
      expect(result.output[0].includes('Call TaskCreate directly')).toBe(
        available,
      );
      expect(call).not.toHaveBeenCalled();
    },
  );

  // 【補足】tools オブジェクトはキー列挙・in 演算子で調べられ、凍結されている。JSON 化すると '{}' になり、
  // then メソッドを持たないので await しても Promise として扱われない（Promise assimilation の誤動作防止）。
  it('preserves tool introspection, JSON formatting and Promise assimilation', async () => {
    const result = await execute(
      `
      text([Object.keys(tools), 'Read' in tools, 'Missing' in tools, Object.isFrozen(tools)]);
      text(await Promise.resolve(tools));
      return tools;
    `,
      undefined,
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['[["Read"],true,false,true]', '{}'],
      returnValue: '{}',
    });
  });

  // 【補足】ここから数件は、テスト用の「偽 Worker」スクリプトを一時ディレクトリに書き出して
  // ScriptRuntime に渡し、Worker が異常・悪意あるメッセージを送ったときのホスト側の防御を検証する。
  // このテスト: 結果を Worker に届けたが受領確認（received）が来ないまま done になった呼び出しは、
  // phase: 'awaiting_delivery' の保留呼び出しとして報告し、ホストの discardResult() で結果を破棄させる
  // （スクリプトが見ていない結果を「使われた」とみなさないため）。
  it('reports calls that are delivered to the worker but not acknowledged before done', async () => {
    const path = join(directory, 'done-before-ack.mjs');
    await writeFile(
      path,
      `
      import { parentPort } from 'node:worker_threads';
      parentPort.on('message', (m) => {
        if (m.type === 'start') parentPort.postMessage({type:'call',id:1,name:'Read',args:'{}'});
        else parentPort.postMessage({type:'done',status:'completed'});
      });
    `,
    );
    const value = { content: 'read' };
    const host = { call: async () => value, discardResult: vi.fn() };
    const result = await new ScriptRuntime(path).execute(
      {
        code: '',
        tools: ['Read'],
        signal: new AbortController().signal,
        timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
      },
      host,
    );
    expect(result).toMatchObject({
      status: 'incomplete',
      pendingCalls: [{ id: 1, name: 'Read', phase: 'awaiting_delivery' }],
    });
    expect(host.discardResult).toHaveBeenCalledExactlyOnceWith(value);
  });

  // 【補足】ツールが失敗（reject）した結果を送っている途中で Worker が「ID 1 はまだ保留中」と報告した場合も、
  // その呼び出しを保留として報告に残すこと（エラー結果でも受け渡し未確認なら完了扱いにしない）。
  it('retains worker-side pending IDs when a rejected result is in transit', async () => {
    const path = join(directory, 'pending-rejection.mjs');
    await writeFile(
      path,
      `
      import { parentPort } from 'node:worker_threads';
      parentPort.on('message', (m) => {
        if (m.type === 'start') parentPort.postMessage({type:'call',id:1,name:'Read',args:'{}'});
        else parentPort.postMessage({type:'done',status:'incomplete',pendingCallIds:[1]});
      });
    `,
    );
    const result = await new ScriptRuntime(path).execute(
      {
        code: '',
        tools: ['Read'],
        signal: new AbortController().signal,
        timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
      },
      {
        call: async () => {
          throw new Error('invalid value');
        },
      },
    );
    expect(result).toMatchObject({
      status: 'incomplete',
      pendingCalls: [{ id: 1, name: 'Read', phase: 'awaiting_delivery' }],
    });
  });

  // 【補足】`-n:true` のような不正なキー（モデルが grep のフラグをそのまま書きがちなミス）は構文エラーとし、
  // 1 つもツールを実行しない。エラー位置は投稿されたコード上の行番号（'code:1' / 'code:2'）で示し、
  // 内部ファイル名（worker.mjs）は出さない。%j は引数を JSON 形式でテスト名に埋め込む書式。
  it.each(['', 'await tools.Grep({pattern: "before"});\n'])(
    'reports the submitted source location for invalid object keys after %j without executing any calls',
    async (prefix) => {
      const call = vi.fn(async () => null);
      const invalid = 'await tools.Grep({pattern: "x", -n:true});';
      const result = await execute(prefix + invalid, { call }, ['Grep']);
      expect(result.status).toBe('error');
      expect(result.output).toEqual([]);
      expect(result.error).toContain('SyntaxError: invalid property name');
      expect(result.error).toMatch(
        new RegExp(`at code:${prefix ? 2 : 1}:\\d+\\n`),
      );
      expect(result.error).toContain(invalid);
      expect(result.error).not.toContain('worker.mjs');
      expect(call).not.toHaveBeenCalled();
    },
  );
  // 【補足】引用符付きの "-n" / "-A" キーなら正しい JS なので、そのままの名前でホストに渡ること。
  it('passes quoted Grep flags unchanged through the real VM', async () => {
    const call = vi.fn(async () => ({ content: 'file.java:1:match' }));
    const result = await execute(
      'text(await tools.Grep({pattern: "match", "-n": true, "-A": 2}));',
      { call },
      ['Grep'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['{"content":"file.java:1:match"}'],
    });
    expect(call).toHaveBeenCalledExactlyOnceWith('Grep', {
      pattern: 'match',
      '-n': true,
      '-A': 2,
    });
  });
  // 【補足】スクリプト終了後に遅れて届いたツール結果は、ホストの discardResult() で破棄されること。
  // `let release!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション
  // （definite assignment assertion）。vi.waitFor は条件が満たされるまで再試行して待つ。
  it('discards results that arrive after execution has already stopped', async () => {
    let release!: (value: { value: string }) => void;
    const host = {
      call: () =>
        new Promise<{ value: string }>((resolve) => {
          release = resolve;
        }),
      discardResult: vi.fn(),
    };
    expect((await execute('tools.Read({});', host, ['Read'])).status).toBe(
      'incomplete',
    );
    const value = { value: 'unseen' };
    release(value);
    await vi.waitFor(() =>
      expect(host.discardResult).toHaveBeenCalledWith(value),
    );
  });
  // 【補足】受領確認を一切返さない Worker ではタイムアウト（250ms）となり、送信中だった結果は破棄される。
  it('discards in-flight results unless the worker acknowledges delivery', async () => {
    const path = join(directory, 'no-ack-worker.mjs');
    await writeFile(
      path,
      `import { parentPort } from 'node:worker_threads'; parentPort.postMessage({type:'call',id:1,name:'Read',args:'{}'}); parentPort.on('message', () => {});`,
    );
    const value = { value: 'unseen' };
    const host = { call: async () => value, discardResult: vi.fn() };
    const result = await new ScriptRuntime(path).execute(
      {
        code: '',
        tools: ['Read'],
        signal: new AbortController().signal,
        timeoutMs: 250,
      },
      host,
    );
    expect(result.status).toBe('timeout');
    expect(host.discardResult).toHaveBeenCalledExactlyOnceWith(value);
  });
  // 【補足】逆に本物の VM が受領確認した結果は破棄しない（正常系の確認）。
  it('does not discard results acknowledged by the real VM', async () => {
    const host = {
      call: async () => ({ value: 'seen' }),
      discardResult: vi.fn(),
    };
    expect(
      (await execute('await tools.Read({});', host, ['Read'])).status,
    ).toBe('completed');
    expect(host.discardResult).not.toHaveBeenCalled();
  });
  // 【補足】同じ ID の call メッセージが 2 回来たら不正メッセージとしてエラーにし、ツールは 1 回しか実行しない。
  // 壊れた・乗っ取られた Worker によるツールの二重実行（例: ファイル書き込みの重複）を防ぐ。
  it('rejects duplicate worker calls without executing a tool twice', async () => {
    const path = join(directory, 'invalid-worker.mjs');
    await writeFile(
      path,
      `import { parentPort } from 'node:worker_threads'; const call = {type:'call',id:1,name:'Read',args:'{}'}; parentPort.postMessage(call); parentPort.postMessage(call);`,
    );
    const call = vi.fn(() => new Promise<null>(() => {}));
    const result = await new ScriptRuntime(path).execute(
      {
        code: '',
        tools: ['Read'],
        signal: new AbortController().signal,
        timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
      },
      { call },
    );
    expect(result).toMatchObject({
      status: 'error',
      error: 'Invalid or duplicate worker message',
    });
    expect(call).toHaveBeenCalledOnce();
  });
  // 【補足】done を報告した後に来た call は無視する（完了後にツールが走らないこと）。
  it('ignores tool calls after the worker reports completion', async () => {
    const path = join(directory, 'late-worker.mjs');
    await writeFile(
      path,
      `import { parentPort } from 'node:worker_threads'; parentPort.postMessage({type:'done',status:'completed'}); parentPort.postMessage({type:'call',id:1,name:'Read',args:'{}'});`,
    );
    const call = vi.fn(async () => null);
    expect(
      (
        await new ScriptRuntime(path).execute(
          {
            code: '',
            tools: ['Read'],
            signal: new AbortController().signal,
            timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
          },
          { call },
        )
      ).status,
    ).toBe('completed');
    expect(call).not.toHaveBeenCalled();
  });
  // 【補足】ここからは本物の VM でのサンドボックス性の検証。eval / Function で作ったコードからも
  // Node.js の process や require は見えず、import('node:fs') のようなモジュール読み込みは拒否される。
  it('keeps eval and Function isolated and rejects module loading', async () => {
    const result = await execute(
      `text(eval('typeof process')); text(Function('return typeof require')()); try { await import('node:fs'); } catch { text('blocked'); }`,
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['undefined', 'undefined', 'blocked'],
    });
  });
  // 【補足】引数サイズ上限を超える呼び出しはホストへ送る前に拒否（call は呼ばれない）。
  // 結果サイズ上限を超える結果は catch 可能なエラー（SCRIPT_RESULT_TOO_LARGE_ERROR）になり、スクリプトは続行できる。
  it('enforces argument and result byte limits before forwarding values', async () => {
    const call = vi.fn(async () => 'x'.repeat(SCRIPT_LIMITS.resultBytes));
    const args = await execute(
      `try { await tools.Read({ value: 'x'.repeat(${SCRIPT_LIMITS.argumentBytes}) }); } catch (e) { text(e.message); }`,
      { call },
      ['Read'],
    );
    expect(args.output[0]).toMatch(/arguments.*byte limit/);
    expect(call).not.toHaveBeenCalled();
    const result = await execute(
      `try { await tools.Read({}); } catch (e) { text(e.message); }`,
      { call },
      ['Read'],
    );
    expect(result.output[0]).toBe(SCRIPT_RESULT_TOO_LARGE_ERROR);
    expect(result.status).toBe('completed');
  });
  // 【補足】ただし大きすぎる結果を catch して握りつぶしても累積量には加算され、累積上限に達すると
  // スクリプトは 'limit' で止まる。catch で予算を回避するループを防ぐため。
  it('counts oversized results toward the cumulative hard limit even when caught', async () => {
    const call = vi.fn(async () => 'x'.repeat(SCRIPT_LIMITS.resultBytes));
    const result = await execute(
      'for (let i = 0; i < 12; i++) { try { await tools.Read({}); } catch {} }',
      { call },
      ['Read'],
    );
    expect(result.status).toBe('limit');
    expect(call.mock.calls.length).toBeLessThan(12);
    expect(result.error).toBe(SCRIPT_LIMIT_ERRORS.result);
  });
  // 【補足】ゲストがメモリを使い果たしてもエラーになるのはそのスクリプトだけで、ホストは生き残り
  // 次のスクリプト（return 1）は正常に動くこと。
  it('isolates memory exhaustion from the host', async () => {
    expect(
      (
        await execute(
          'const buffers = []; while (true) buffers.push(new ArrayBuffer(8 * 1024 * 1024));',
        )
      ).status,
    ).toBe('error');
    expect((await execute('return 1')).returnValue).toBe('1');
  });
  // 【補足】テンプレートリテラル（バッククォート）を含むコードの構文エラーにだけ、
  // 「埋め込みのバッククォートをエスケープして」というヒントを付ける。無関係な構文エラーには付けない。
  it('hints at template literal escaping only for syntax errors in code that uses them', async () => {
    const withTemplate = await execute('const s = `a ${ b`; text(s);');
    expect(withTemplate).toMatchObject({
      status: 'error',
      errorKind: 'syntax',
    });
    expect(withTemplate.error).toContain('escape embedded backticks');
    const plain = await execute('const = 1;');
    expect(plain).toMatchObject({ status: 'error', errorKind: 'syntax' });
    expect(plain.error).not.toContain('escape embedded backticks');
  });

  // 【補足】スクリプト本体で await・text()・console.log・return が使え、ホストのグローバル
  // （process / require / fetch / setTimeout）は存在しないこと。戻り値は JSON 文字列（'42'）で返る。
  it('supports async bodies, text, console and return without host globals', async () => {
    expect(
      await execute(`
      text([typeof process, typeof require, typeof fetch, typeof setTimeout]);
      console.log('hello', { n: 2 });
      return await Promise.resolve(42);
    `),
    ).toEqual({
      status: 'completed',
      output: [
        '["undefined","undefined","undefined","undefined"]',
        'hello {"n":2}',
      ],
      returnValue: '42',
    });
  });
  // 【補足】'x.y' や '__proto__' のような特殊なツール名でも tools['...'] で呼べ、引数が JSON として正しく渡ること。
  it('passes JSON and preserves tool names including prototype names', async () => {
    const call = vi.fn(async (_name, args) => ({ result: args }));
    const result = await execute(
      `
      const values = await Promise.all([
        tools['x.y']({ a: 1 }), tools['__proto__']({ b: 2 })
      ]);
      text(values);
    `,
      { call },
      ['x.y', '__proto__'],
    );
    expect(result.status).toBe('completed');
    expect(JSON.parse(result.output[0])).toEqual([
      { result: { a: 1 } },
      { result: { b: 2 } },
    ]);
    expect(call).toHaveBeenCalledTimes(2);
  });
  // 【補足】ホストが投げた ScriptToolError（例: 権限拒否 denied）は、ゲスト側で ToolCallError として catch でき、
  // kind / callId が保持されること。
  it('returns bounded catchable tool errors', async () => {
    const result = await execute(
      `try { await tools.Read({}); } catch (e) { text([e.name, e.kind, e.callId]); }`,
      {
        call: async () => {
          throw new ScriptToolError({
            kind: 'denied',
            toolName: 'Read',
            callId: 'child1',
            message: 'denied',
          });
        },
      },
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['["ToolCallError","denied","child1"]'],
    });
  });
  // 【補足】引数の JSON 化中（toJSON() 内）に別のツール呼び出しをしても、両方とも正しく実行されること
  // （再入（reentrancy）による内部状態の破損が無いこと）。
  it('allows nested calls during JSON argument serialization', async () => {
    const call = vi.fn(async (_name, args) => args);
    const result = await execute(
      `
      let inner;
      const outer = tools.Read({ toJSON() {
        inner = tools.Read({ value: 'inner' });
        return { value: 'outer' };
      } });
      text(await Promise.all([outer, inner]));
      `,
      { call },
      ['Read'],
    );
    expect(result).toEqual({
      status: 'completed',
      output: ['[{"value":"outer"},{"value":"inner"}]'],
    });
    expect(call).toHaveBeenCalledTimes(2);
  });
  // 【補足】await せずに放置したツール呼び出しも、決して解決しない Promise を待つスクリプトも、
  // 'incomplete' として検出する（永遠に待ち続けない）。
  it('detects both abandoned calls and stalled promises', async () => {
    const call = vi.fn(() => new Promise<null>(() => {}));
    expect(
      (await execute('tools.Read({}); return 1;', { call }, ['Read'])).status,
    ).toBe('incomplete');
    expect(call).toHaveBeenCalledOnce();
    expect((await execute('await new Promise(() => {});')).status).toBe(
      'incomplete',
    );
  });
  // 【補足】未処理の reject はエラー（Unhandled）として報告、catch 済みなら正常完了。
  it('reports unhandled rejections but permits handled errors', async () => {
    expect((await execute('Promise.reject(new Error("lost"));')).error).toMatch(
      /Unhandled/,
    );
    expect(
      (await execute('await Promise.reject(1).catch(() => {});')).status,
    ).toBe('completed');
  });
  // 【補足】同期の無限ループも、マイクロタスクを回し続ける非同期の無限ループも、タイムアウトで中断でき、
  // その後の別スクリプトは正常に動く（Worker が回復または入れ替えられる）。
  it.each(['while (true) {}', 'while (true) { await Promise.resolve(); }'])(
    'interrupts %s',
    async (code) => {
      const result = await runtime.execute(
        {
          code,
          tools: [],
          signal: new AbortController().signal,
          timeoutMs: 250,
        },
        { call: async () => null },
      );
      expect(result.status).toBe('timeout');
      expect((await execute('return 7;')).status).toBe('completed');
    },
  );
  // Bun cannot terminate a worker spinning in WASM, so the shared flag alone must stop the VM.
  // Bun は WASM 内で回り続ける Worker を terminate できないため、共有フラグだけで VM を止められなければならない。
  // 【補足】SharedArrayBuffer（スレッド間で共有するメモリ）上のフラグを Atomics.store で 1 にすると、
  // QuickJS の割り込みハンドラーがそれを見て実行を止める。ScriptRuntime を介さず Worker を直接起動し、
  // フラグを立ててから 1 秒以内に done が届くことを確認する。`satisfies` はオブジェクトが型に適合するかを
  // 検査しつつ、変数の型自体は推論結果のまま保つ TypeScript の演算子（as によるキャストと違い型を偽らない）。
  it.each([
    'while (true) {}',
    'while (true) await null;',
    'const f = () => Promise.resolve().then(f); f(); await new Promise(() => {});',
  ])('stops %s through the interrupt flag without terminate', async (code) => {
    const wasm = await WebAssembly.compile(
      new Uint8Array(
        await readFile(
          createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm'),
        ),
      ),
    );
    const worker = new Worker(join(directory, 'worker.mjs'), {
      workerData: { wasm } satisfies ScriptWorkerData,
      execArgv: [],
    });
    try {
      const interrupt = new SharedArrayBuffer(4);
      const done = new Promise<WorkerMessage>((resolve) =>
        worker.on('message', (message: WorkerMessage) => {
          if (message.type === 'done') resolve(message);
        }),
      );
      worker.postMessage({
        type: 'start',
        code,
        tools: [],
        interrupt,
      } satisfies ScriptStartMessage);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const raised = performance.now();
      Atomics.store(new Int32Array(interrupt), 0, 1);
      expect((await done).type).toBe('done');
      expect(performance.now() - raised).toBeLessThan(1000);
    } finally {
      await worker.terminate();
    }
  });
  // 【補足】呼び出し元の AbortSignal を中断すると、無限ループ中のスクリプトも 'cancelled' で止まる。
  it('cancels a spinning VM from the host', async () => {
    const controller = new AbortController();
    const result = runtime.execute(
      {
        code: 'while (true) {}',
        tools: [],
        signal: controller.signal,
        timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
      },
      { call: async () => null },
    );
    setTimeout(() => controller.abort(), 100);
    expect((await result).status).toBe('cancelled');
  });
  // 【補足】出力回数の上限や、（引数不正で失敗した分も含む）呼び出し試行回数の上限は、
  // try/catch で例外を握りつぶしても回避できず 'limit' で止まること。
  it('does not let catch bypass output or attempted-call limits', async () => {
    const output = await execute(
      `for (let i = 0; i < 1002; i++) { try { text('x'); } catch {} }`,
    );
    expect(output).toMatchObject({
      status: 'limit',
      error: SCRIPT_LIMIT_ERRORS.output,
    });
    const calls = await execute(
      `const x = {}; x.x = x; for (let i = 0; i < 130; i++) { try { tools.Read(x); } catch {} }`,
      { call: async () => null },
      ['Read'],
    );
    expect(calls).toMatchObject({
      status: 'limit',
      error: SCRIPT_LIMIT_ERRORS.calls,
    });
  });
  // 【補足】ゲストが JSON.parse / JSON.stringify / Object.hasOwn を書き換えても、ランタイム内部の
  // 受け渡し処理は影響を受けない（事前に保存した元の関数を使う）ことを確認する。
  it('continues safely when guest intrinsics are overwritten', async () => {
    const result = await execute(
      `
      const p = tools.Read({ value: 1 });
      JSON.parse = () => { throw 0; };
      JSON.stringify = () => 'wrong';
      Object.hasOwn = () => false;
      text(await p);
    `,
      { call: async () => ({ value: 2 }) },
      ['Read'],
    );
    expect(result).toEqual({ status: 'completed', output: ['{"value":2}'] });
  });
  // 【補足】allSettled で一部の呼び出しだけ失敗した場合にエラー情報が残ること、および assert() の失敗が
  // 「ゲストのコード上の行番号（code:4）と該当行のソース」付きで報告されることを確認する。
  it('preserves settled tool errors and assert() guest line numbers', async () => {
    const call = vi.fn(async (_name, args: { n: number }) => {
      if (args.n === 2)
        throw new ScriptToolError({
          kind: 'execution',
          toolName: 'Read',
          callId: 'c2',
          message: 'two failed',
        });
      return { n: args.n };
    });
    const result = await execute(
      `
      const settled = await Promise.allSettled([1, 2, 3].map(n => tools.Read({ n })));
      text(settled.map(r => r.status === 'fulfilled' ? r.value : [r.reason.message, r.reason.kind, r.reason.toolName, r.reason.name]));
      assert(settled[1].status === 'fulfilled', 'second failed');
      `,
      { call },
      ['Read'],
    );
    expect(JSON.parse(result.output[0])).toEqual([
      { n: 1 },
      ['two failed', 'execution', 'Read', 'ToolCallError'],
      { n: 3 },
    ]);
    expect(result.status).toBe('error');
    expect(result.error).toMatch(
      /^Error: second failed\nat code:4:\d+\n {6}assert\(settled\[1\]\.status === 'fulfilled', 'second failed'\);$/,
    );
  });
  // 【補足】MCP ツール（mcp__server__tool 形式の名前）も tools 経由で呼ぶ。旧 API の mcp グローバルや
  // memo グローバルは存在しないこと。
  it('calls MCP tools through tools without an mcp global', async () => {
    const call = vi.fn(async (name: string, args: JsonObject) => ({
      name,
      args,
    }));
    const result = await execute(
      `
      text([Object.keys(tools), typeof store, typeof mcp]);
      text(await tools.mcp__s__t({ a: 1 }));
      `,
      { call },
      ['mcp__s__t'],
    );
    expect(result.status).toBe('completed');
    expect(result.output.map((item) => JSON.parse(item))).toEqual([
      [['mcp__s__t'], 'function', 'undefined'],
      { name: 'mcp__s__t', args: { a: 1 } },
    ]);
    expect((await execute('text([typeof memo, typeof mcp]);')).output).toEqual([
      '["undefined","undefined"]',
    ]);
  });
  // 【補足】事前起動した Worker を使い回しても、前のスクリプトが globalThis に置いた値（leak）は
  // 次のスクリプトから見えないこと（スクリプト間の情報漏えい防止）。タイムアウト後も次の実行は正常。
  it('reuses a prewarmed worker without sharing guest state between scripts', async () => {
    const warm = new ScriptRuntime(join(directory, 'worker.mjs'), {
      prewarm: true,
    });
    const run = (code: string) =>
      warm.execute(
        {
          code,
          tools: [],
          signal: new AbortController().signal,
          timeoutMs: 5000,
        },
        { call: async () => null },
      );
    expect(
      (await run('globalThis.leak = 1; return typeof leak;')).returnValue,
    ).toBe('number');
    const results = await Promise.all([
      run('return typeof leak;'),
      run('return typeof leak;'),
    ]);
    expect(results.map((item) => item.returnValue)).toEqual([
      'undefined',
      'undefined',
    ]);
    const spinning = await warm.execute(
      {
        code: 'while (true) {}',
        tools: [],
        signal: new AbortController().signal,
        timeoutMs: 200,
      },
      { call: async () => null },
    );
    expect(spinning.status).toBe('timeout');
    expect((await run('return 3;')).returnValue).toBe('3');
  });
  // 【補足】ツール実行にユーザーの承認待ちが入る場合、その待ち時間はスクリプトの制限時間から除外する。
  // subscribeApprovalWait でホストが「承認待ち開始/終了」を通知し、ランタイムがタイマーを一時停止する。
  // 400ms 待つツールでも制限 250ms 内で完了し（購読あり）、購読なしならタイムアウトする。
  // 終了後にリスナーが解除されている（listeners.size === 0）ことも確認する。
  it('pauses the script timeout while the host waits for an approval', async () => {
    const listeners = new Set<(waiting: boolean) => void>();
    const host: ScriptHost = {
      call: async () => {
        listeners.forEach((listener) => listener(true));
        await new Promise((resolve) => setTimeout(resolve, 400));
        listeners.forEach((listener) => listener(false));
        return 'approved';
      },
      subscribeApprovalWait: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const run = (subscribe: boolean) =>
      runtime.execute(
        {
          code: 'return await tools.Write({});',
          tools: ['Write'],
          signal: new AbortController().signal,
          timeoutMs: 250,
        },
        subscribe ? host : { call: host.call },
      );
    expect(await run(true)).toEqual({
      status: 'completed',
      output: [],
      returnValue: 'approved',
    });
    expect(listeners.size).toBe(0);
    expect((await run(false)).status).toBe('timeout');
  });
  // 【補足】承認待ちで全体の予算が止まっている間でも、同期処理が続けて maxSyncMs（200ms）を超えたら
  // Worker 側のガードで中断する。承認待ちを悪用した無限ループでのハング防止。
  it('interrupts a loop that never yields while the budget is paused', async () => {
    const guarded = new ScriptRuntime(join(directory, 'worker.mjs'), {
      maxSyncMs: 200,
    });
    const listeners = new Set<(waiting: boolean) => void>();
    const host: ScriptHost = {
      // The approval never resolves, so only the worker guard can end the script.
      // 承認は永遠に解決しないので、スクリプトを終わらせられるのは Worker のガードだけ。
      call: () => {
        listeners.forEach((listener) => listener(true));
        return new Promise(() => {});
      },
      subscribeApprovalWait: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const run = (code: string, signal = new AbortController().signal) =>
      guarded.execute(
        { code, tools: ['Write'], signal, timeoutMs: 1000 },
        host,
      );
    const spinning = await run('void tools.Write({}); while (true) {}');
    expect(spinning.status).toBe('timeout');
    expect(spinning.error).toContain(
      'Uninterrupted JavaScript exceeded 0.2 seconds. Time spent waiting for tools is excluded.',
    );
    expect(spinning.pendingCalls).toEqual([
      { id: 1, name: 'Write', phase: 'executing' },
    ]);
    // An idle await outlives both the guard and the paused budget until the host cancels.
    // 何もせず await しているだけなら、ガードにも一時停止中の予算にも引っかからず、ホストが中断するまで続く。
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 600);
    const idle = await run('await tools.Write({});', controller.signal);
    expect(idle.status).toBe('cancelled');
  });
});

// 【補足】AsyncLocalStorage（Java の ThreadLocal に近い、非同期処理の流れに沿って値を引き継ぐ仕組み）の
// コンテキストが、ホストへのコールバック（search / call / readImage / onOutput / onImage）実行時に
// 「スクリプトを実行した側のコンテキスト」に正しく復元されることを検証する。
// Worker のメッセージ受信は別の非同期経路から来るため、何もしないと事前起動時の（別ターンの）
// コンテキストや空のコンテキストでコールバックが走り、ログやトレースが別のターンに紐づいてしまう。
// turn はターン ID、trace はトレース ID を模した 2 つのストレージ。
describe('runtime async context', () => {
  const turn = new AsyncLocalStorage<string>();
  const trace = new AsyncLocalStorage<string>();
  const withContext = <T,>(id: string, fn: () => T): T =>
    turn.run(id, () => trace.run(`trace-${id}`, fn));
  const request = (code: string) => ({
    code,
    tools: ['Probe'],
    signal: new AbortController().signal,
    timeoutMs: 5000,
  });

  // 【補足】Worker を「コンテキスト無し」または「別のターン（earlier）」で事前起動した後、
  // 'first' / 'second' / コンテキスト無しの各実行で、全コールバックが実行側の turn / trace を見ること。
  // 実行後に外側のコンテキストが漏れていない（getStore() が undefined）ことも確認する。
  it.each(['no turn', 'another turn'])(
    'restores execution context for host callbacks after prewarming in %s',
    async (warmupContext) => {
      const warm = new ScriptRuntime(join(directory, 'worker.mjs'), {
        prewarm: true,
      });
      const warmup = () =>
        warm.execute(request(''), { call: async () => null });
      const warmed = await (warmupContext === 'another turn'
        ? withContext('earlier', warmup)
        : warmup());
      expect(warmed.status).toBe('completed');

      for (const id of ['first', 'second', undefined]) {
        const observed: Array<
          [string, string | undefined, string | undefined]
        > = [];
        const observe = (callback: string) => {
          observed.push([callback, turn.getStore(), trace.getStore()]);
        };
        const run = () =>
          warm.execute(
            {
              ...request(
                'await searchTools("probe"); await tools.Probe({}); await image({path:"/probe.png"}); text("done");',
              ),
              onOutput: () => observe('output'),
              onImage: () => observe('image'),
            },
            {
              discover: () => {
                observe('search');
                return ['Probe'];
              },
              call: async () => {
                observe('call');
                await new Promise<void>((resolve) => setImmediate(resolve));
                observe('call resumed');
                return null;
              },
              readImage: async () => {
                observe('readImage');
                return { mimeType: 'image/png', data: 'AAAA' };
              },
            },
          );
        const result = await (id === undefined ? run() : withContext(id, run));
        expect(result.status).toBe('completed');
        expect(observed.map(([callback]) => callback)).toEqual([
          'search',
          'call',
          'call resumed',
          'readImage',
          'image',
          'output',
          'output',
        ]);
        for (const [, actualTurn, actualTrace] of observed) {
          expect(actualTurn).toBe(id);
          expect(actualTrace).toBe(
            id === undefined ? undefined : `trace-${id}`,
          );
        }
        expect(turn.getStore()).toBeUndefined();
        expect(trace.getStore()).toBeUndefined();
      }
    },
  );

  // 【補足】Worker 数の上限（maxWorkers）が 1 / 2 のときに 2 つのセッションを同時に実行しても、
  // それぞれのコールバックが自分のコンテキストを見ること。Promise とその resolve 関数を外に取り出す
  // 「ゲート」で、1 本目のツール実行を意図的に止めて実行順序を制御している。
  it.each([1, 2])(
    'isolates concurrent sessions with a worker capacity of %i',
    async (maxWorkers) => {
      const shared = new ScriptRuntime(join(directory, 'worker.mjs'), {
        prewarm: true,
        maxWorkers,
      });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstStarted!: () => void;
      const firstReady = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      let secondStarted!: () => void;
      const secondReady = new Promise<void>((resolve) => {
        secondStarted = resolve;
      });
      const observed: Array<[string, string | undefined, string | undefined]> =
        [];
      const run = (id: string) =>
        withContext(id, () =>
          shared.execute(request('await tools.Probe({});'), {
            call: async () => {
              observed.push([id, turn.getStore(), trace.getStore()]);
              if (id === 'first') {
                firstStarted();
                await firstGate;
              } else secondStarted();
              observed.push([id, turn.getStore(), trace.getStore()]);
              return null;
            },
          }),
        );
      const first = run('first');
      await firstReady;
      const second = run('second');
      try {
        // At capacity one the second execution is queued behind the first;
        // at capacity two both host calls must overlap before either finishes.
        //
        // 日本語
        // 上限 1 なら 2 本目は 1 本目の後ろで待ち行列に入る。上限 2 なら両方のホスト呼び出しが
        // どちらかが終わる前に重なって実行されていなければならない。
        if (maxWorkers === 2) await secondReady;
      } finally {
        releaseFirst();
      }
      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.status)).toEqual([
        'completed',
        'completed',
      ]);
      expect(observed).toHaveLength(4);
      for (const [id, actualTurn, actualTrace] of observed) {
        expect(actualTurn).toBe(id);
        expect(actualTrace).toBe(`trace-${id}`);
      }
    },
  );

  // 【補足】Worker が正常完了（done）・例外（error）・プロセス終了（exit）のどれで終わっても、
  // 後始末処理（subscribeApprovalWait が返す購読解除関数）が実行側のコンテキスト（'current'）で 1 回だけ呼ばれること。
  it.each(['done', 'error', 'exit'])(
    'keeps cleanup in the execution context on worker %s',
    async (event) => {
      const path = join(directory, `context-${event}.mjs`);
      await writeFile(
        path,
        `
        import { parentPort } from 'node:worker_threads';
        parentPort.on('message', message => {
          if (message.type !== 'start') return;
          if (message.code === 'error') throw new Error('worker failed');
          if (message.code === 'exit') process.exit(0);
          parentPort.postMessage({ type: 'done', status: 'completed' });
        });
      `,
      );
      const warm = new ScriptRuntime(path, { prewarm: true });
      await withContext('earlier', () =>
        warm.execute(request(''), { call: async () => null }),
      );
      const cleanup = vi.fn(() => [turn.getStore(), trace.getStore()]);
      const result = await withContext('current', () =>
        warm.execute(request(event), {
          call: async () => null,
          subscribeApprovalWait: () => cleanup,
        }),
      );
      expect(result.status).toBe(event === 'done' ? 'completed' : 'error');
      expect(cleanup).toHaveBeenCalledOnce();
      expect(cleanup.mock.results[0].value).toEqual([
        'current',
        'trace-current',
      ]);
    },
  );
});

// 【補足】Worker の寿命と容量（capacity）管理のテスト群。
// Worker.prototype.terminate をモックして「終了要求しても永遠に終わらない Worker」を再現し
// （Bun で割り込みフラグを確認しない組み込み関数を待っている状況）、その間もスクリプトの結果は
// すぐ返す一方、Worker が実際に終了するまで容量（枠）を解放しないことを確認する。
// afterEach で本物の terminate（退避しておいた元の関数）を呼んで後始末する。
describe('runtime worker lifetime', () => {
  const terminate = Worker.prototype.terminate;
  const stopping = new Set<Worker>();
  const controllers: AbortController[] = [];
  const controller = () => {
    const value = new AbortController();
    controllers.push(value);
    return value;
  };
  const request = (code: string, abort = controller(), timeoutMs = 5000) => ({
    code,
    tools: ['Ready'],
    signal: abort.signal,
    timeoutMs,
  });

  beforeEach(() => {
    vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (
      this: Worker,
    ) {
      stopping.add(this);
      // Model Bun waiting for a built-in that does not poll the interrupt flag.
      // 割り込みフラグを確認しない組み込み関数を待っている Bun の状態を模倣する。
      this.ref();
      return new Promise<number>(() => {});
    });
  });
  afterEach(async () => {
    for (const value of controllers) value.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
    await Promise.all([...stopping].map((worker) => terminate.call(worker)));
    controllers.length = 0;
    stopping.clear();
  });

  // 【補足】成功・中断・タイムアウトのどの終わり方でも結果はすぐ返るが、Worker は「停止中」として枠を占有し続ける。
  // 検証の流れ:
  //   1. maxWorkers: 1 で 1 本目を実行し、終了方法に応じた status を確認。停止中 Worker は 1 個で unref 済み
  //      （unref によりこの Worker がプロセス終了を妨げない）
  //   2. 2 本目（return 2）は枠が空くまで待たされる（admitted が false のまま）
  //   3. 待ち行列中に中断された 3 本目は 'cancelled'、待ち時間 20ms の 4 本目は「空き Worker 待ち」でタイムアウト
  //   4. 1 本目の Worker を本当に終了させると、2 本目が実行されて完了する
  it.each(['success', 'abort', 'timeout'] as const)(
    'returns %s promptly but holds capacity until the worker exits',
    async (how) => {
      const limited = new ScriptRuntime(join(directory, 'worker.mjs'), {
        maxWorkers: 1,
      });
      const unref = vi.spyOn(Worker.prototype, 'unref');
      const abort = controller();
      let ready!: () => void;
      const called = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const pending = limited.execute(
        request(
          `await tools.Ready({}); ${how === 'success' ? 'return 1;' : 'while (true) {}'}`,
          abort,
          how === 'timeout' ? 1000 : 5000,
        ),
        {
          call: async () => {
            ready();
            return null;
          },
        },
      );
      await called;
      if (how === 'abort') abort.abort();
      expect((await pending).status).toBe(
        how === 'success'
          ? 'completed'
          : how === 'abort'
            ? 'cancelled'
            : 'timeout',
      );
      expect(stopping.size).toBe(1);
      expect(unref).toHaveBeenCalledOnce();
      const first = [...stopping][0];
      expect(first.threadId).not.toBe(-1);

      let admitted = false;
      const next = limited
        .execute(request('return 2;'), { call: async () => null })
        .then((result) => {
          admitted = true;
          return result;
        });
      const queuedAbort = controller();
      const cancelled = limited.execute(request('return 3;', queuedAbort), {
        call: async () => null,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      queuedAbort.abort();
      expect((await cancelled).status).toBe('cancelled');
      expect(
        await limited.execute(request('return 4;', controller(), 20), {
          call: async () => null,
        }),
      ).toMatchObject({
        status: 'timeout',
        error: expect.stringContaining('while waiting for a free worker'),
      });
      expect(admitted).toBe(false);
      expect(stopping.size).toBe(1);

      await terminate.call(first);
      expect(await next).toMatchObject({
        status: 'completed',
        returnValue: '2',
      });
      expect(stopping.size).toBe(2);
    },
  );

  // 【補足】Worker を取得した後、ストアの復元（storeSnapshot）が終わらないまま中断・タイムアウトした場合でも
  // Worker を停止し、後から復元が終わっても 'start' メッセージ（postMessage）を送らないこと。
  it.each(['abort', 'timeout'] as const)(
    'terminates an acquired worker on %s even while store restoration is stuck',
    async (how) => {
      const limited = new ScriptRuntime(join(directory, 'worker.mjs'), {
        maxWorkers: 1,
      });
      const ref = vi.spyOn(Worker.prototype, 'ref');
      const post = vi.spyOn(Worker.prototype, 'postMessage');
      const abort = controller();
      let restore!: (value: JsonObject) => void;
      const snapshot = new Promise<JsonObject>((resolve) => {
        restore = resolve;
      });
      const pending = limited.execute(
        request('return 1;', abort, how === 'timeout' ? 200 : 5000),
        {
          call: async () => null,
          storeSnapshot: () => snapshot,
        },
      );
      await vi.waitFor(() => expect(ref).toHaveBeenCalled());
      if (how === 'abort') abort.abort();
      expect((await pending).status).toBe(
        how === 'abort' ? 'cancelled' : 'timeout',
      );
      expect(stopping.size).toBe(1);
      expect(post).not.toHaveBeenCalled();
      restore({});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(post).not.toHaveBeenCalled();
    },
  );

  // 【補足】Worker の取得（acquire）が遅れている間にスクリプトが中断されたら、後から取得できても
  // その Worker を使い始めない（ref されず、停止対象にもならない）こと。中断済みの処理が枠を奪うのを防ぐ。
  it('does not start a late acquisition after the script was cancelled', async () => {
    const limited = new ScriptRuntime(join(directory, 'worker.mjs'), {
      maxWorkers: 1,
      prewarm: true,
    });
    const acquire = ScriptWorkers.prototype.acquire;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const delayed = vi
      .spyOn(ScriptWorkers.prototype, 'acquire')
      .mockImplementation(async function (this: ScriptWorkers, ...args) {
        await gate;
        return acquire.apply(this, args);
      });
    const ref = vi.spyOn(Worker.prototype, 'ref');
    const abort = controller();
    const pending = limited.execute(request('return 1;', abort), {
      call: async () => null,
    });
    await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce());
    abort.abort();
    expect((await pending).status).toBe('cancelled');
    resume();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ref).not.toHaveBeenCalled();
    expect(stopping.size).toBe(0);
  });
});
