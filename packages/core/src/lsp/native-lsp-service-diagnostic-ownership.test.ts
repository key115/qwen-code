/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: NativeLspService.diagnostics()（packages/core/src/lsp/native-lsp-service.ts）が
// 複数の LSP サーバーの診断結果を集約する際の「担当（ownership）」と「拒否権（veto）」の判定を検証する。
// 用語:
// - 担当（owner）: 宣言（languages や extensionToLanguage）から、問い合わせファイルの拡張子を
//   扱うと証明できるサーバー。担当サーバーの空の回答だけが「診断なし（クリーン）」を保証できる。
// - 拒否権（veto）: 失敗・未起動のサーバーのうち、そのファイルと無関係だと証明できないもの。
//   1 つでもあれば「診断なし」と答えずにエラーにする（失敗を「問題なし」と誤報しないため）。
// - attributable（帰属可能）な拡張子: 診断用の対応表か、いずれかのサーバーの明示的な
//   extensionToLanguage キーで言語を特定できる拡張子。それ以外（未知の拡張子・拡張子なし）は
//   関連性（relevance）だけで判定する従来のフォールバックになる。
// 実際の利用経路は LspTool（packages/core/src/tools/lsp.ts）の operation: 'diagnostics' で、
// テストもツール経由（document()）で呼び、結果の error と llmContent（LLM に返す文字列）を確認する。
// LSP サーバー本体は起動せず、ソケット接続生成（LspConnectionFactory.createSocketConnection）を
// モック化して、テストごとに用意した偽の接続オブジェクトを順番に返す。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NativeLspService } from './native-lsp-service.js';
import { NativeLspClient } from './NativeLspClient.js';
import {
  LspConnectionFactory,
  LspJsonRpcError,
} from './LspConnectionFactory.js';
import { LspTool } from '../tools/lsp.js';
import type { LspServerManager } from './lsp-server-manager.js';
import type { Config } from '../config/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { IdeContextStore } from '../ide/ideContext.js';
import type {
  LspConnectionInterface,
  LspServerConfig,
  LspServerHandle,
} from './types.js';

// 【補足】デバッグログ出力を何もしないモックに置き換え、テスト出力を汚さないようにする。
// vi.mock は import より先に評価される（vitest が巻き上げる）ため、本体モジュールもこのモックを使う。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

// 【補足】テスト間で共有する状態。connections は createSocketConnection のモックが先頭から
// 1 つずつ取り出す偽接続のキュー。fullPull はプル型診断（textDocument/diagnostic）対応を示す
// サーバー能力（diagnosticProvider）の既定値。
let directory: string;
let service: NativeLspService;
let manager: LspServerManager;
const connections: LspConnectionInterface[] = [];
const fullPull = { interFileDependencies: false, workspaceDiagnostics: true };

// 【補足】各テストの前準備:
// 1. フェイクタイマーを有効化（起動・同期待ちのタイマーを vi.runAllTimersAsync で即時に進めるため）
// 2. 一時ディレクトリをプロジェクトルート兼ワークスペースとして作成
// 3. 必要最小限のメソッドだけ持つ Config 等のスタブで NativeLspService を生成
//    （isTrustedFolder: true にして信頼済みワークスペース扱いにする）
// 4. private な serverManager を型アサーションで取り出し、テストから直接設定・起動できるようにする
// 5. ソケット接続の生成をモック化し、connections キューから偽接続を返す
beforeEach(() => {
  vi.useFakeTimers();
  directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-diagnostics-issues-'),
  );
  service = new NativeLspService(
    {
      getProjectRoot: () => directory,
      isTrustedFolder: () => true,
    } as unknown as Config,
    { getDirectories: () => [directory] } as unknown as WorkspaceContext,
    new EventEmitter(),
    { shouldIgnoreFile: () => false } as unknown as FileDiscoveryService,
    {} as IdeContextStore,
  );
  manager = (service as unknown as { serverManager: LspServerManager })
    .serverManager;
  connections.length = 0;
  vi.spyOn(LspConnectionFactory, 'createSocketConnection').mockImplementation(
    async () =>
      ({
        connection: connections.shift()!,
      }) as Awaited<
        ReturnType<typeof LspConnectionFactory.createSocketConnection>
      >,
  );
});

// 【補足】後片付け: 全サーバーを停止し、スパイ/モックと実タイマーを戻して一時ディレクトリを削除する。
afterEach(async () => {
  await manager.stopAll();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});

// 【補足】偽の LSP 接続を作る。initialize は指定された diagnosticProvider を能力として返し
// （null なら能力を広告しない）、request は 'textDocument/diagnostic' に対して空の完全レポート
// （kind: 'full', items: []）＝「このファイルに診断なし」を返す。各テストは request を
// mockRejectedValue で差し替えて、失敗や未対応（-32601）を再現する。
function connection(diagnosticProvider: unknown = fullPull) {
  return {
    listen: vi.fn(),
    send: vi.fn(),
    onNotification: vi.fn(),
    onRequest: vi.fn(),
    initialize: vi.fn(async () => ({
      capabilities: {
        textDocumentSync: 0,
        ...(diagnosticProvider === null ? {} : { diagnosticProvider }),
      },
    })),
    shutdown: vi.fn(async () => {}),
    end: vi.fn(),
    request: vi.fn(
      async (method: string): Promise<unknown> =>
        method === 'textDocument/diagnostic'
          ? { kind: 'full', items: [] }
          : { items: [] },
    ),
  };
}

// 【補足】指定された行（サーバー定義）でサーバー群を設定・起動するヘルパー。
// - name 省略時は `server-<index>` という名前になる（エラーメッセージの検証で使う）
// - language はそのサーバーの languages、mapping は extensionToLanguage（拡張子→言語 ID）
// - 全サーバーがいったん READY になることを確認した後、failed: true の行だけハンドルを直接
//   FAILED に書き換えて「起動に失敗したサーバー」を再現する
async function start(
  rows: Array<{
    name?: string;
    language: string;
    connection: ReturnType<typeof connection>;
    mapping?: Record<string, string>;
    failed?: boolean;
  }>,
) {
  connections.push(...rows.map((row) => row.connection));
  manager.setServerConfigs(
    rows.map(
      (row, index): LspServerConfig => ({
        name: row.name ?? `server-${index}`,
        languages: [row.language],
        transport: 'socket',
        socket: { port: 12000 + index },
        rootUri: pathToFileURL(directory).toString(),
        extensionToLanguage: row.mapping,
      }),
    ),
  );
  await manager.startAll();
  for (const [index, row] of rows.entries()) {
    const handle = manager.getHandles().get(row.name ?? `server-${index}`)!;
    expect(handle.status).toBe('READY');
    if (row.failed) {
      handle.status = 'FAILED';
      handle.error = new Error('fixture unavailable');
    }
  }
}

// 【補足】フェイクタイマー下で Promise を完了させるヘルパー。先に then で成功/失敗を値に包んで
// おくことで、タイマーを進めている最中に reject されても未処理の拒否（unhandled rejection）にならない。
// その後 vi.runAllTimersAsync() で保留中のタイマーをすべて実行し、結果を取り出す（失敗なら再 throw）。
async function settle<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  const result = await settled;
  if ('error' in result) throw result.error;
  return result.value;
}

// 【補足】一時ディレクトリにファイルを作り、LspTool の diagnostics 操作を実行して結果を返す。
// serverName を渡すと、そのサーバーだけに問い合わせる「スコープ付き」の問い合わせになる。
// 戻り値の error が undefined かつ llmContent に 'No diagnostics found' があれば「クリーン」と判定された状態。
async function document(fileName: string, serverName?: string) {
  const filePath = path.join(directory, fileName);
  fs.writeFileSync(filePath, 'fixture');
  const tool = new LspTool({
    getProjectRoot: () => directory,
    isLspEnabled: () => true,
    getLspClient: () => new NativeLspClient(service),
  } as unknown as Config);
  return settle(
    tool
      .build({ operation: 'diagnostics', filePath, serverName })
      .execute(new AbortController().signal),
  );
}

// 【補足】以下の各テストは、明示的な宣言（languages / extensionToLanguage）だけから担当と拒否権を
// 決めること、そして不確かなときは安全側（エラー）に倒すこと（fail closed）を確認する。
// 'characterization:' は既存挙動を固定化する特性テスト、'control:' は判定ロジックが過剰に
// 許可しないことを確かめる対照テストを意味する。
describe('diagnostic ownership from explicit declarations', () => {
  // 【補足】対応表にも明示マッピングにもない拡張子（.ps1/.unknown/.sql/.custom）や拡張子なし
  // （Dockerfile）は帰属不能なので、関連性だけで判定するフォールバックになる。python サーバーが
  // 空の回答をすれば「診断なし」として扱われる、という設計文書どおりの既存挙動を固定する。
  // it.each の '%s' には各要素が埋め込まれる（パラメータ化テスト）。
  it.each([
    'main.ps1',
    'main.unknown',
    'main.sql',
    'main.custom',
    'Dockerfile',
  ])(
    'characterization: preserves the documented unknown-extension fallback for %s',
    async (fileName) => {
      await start([{ language: 'python', connection: connection() }]);
      const result = await document(fileName);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('No diagnostics found');
    },
  );

  // 【補足】remote-lsp が明示マッピングでその拡張子を担当している場合、失敗した python サーバー
  // （担当拡張子は .py/.pyi で、問い合わせ拡張子を含まない）は無関係と証明できるので拒否権を持たない。
  // よって担当サーバーの空回答で成功することを検証する。
  it.each(['main.custom', 'main.sql'])(
    'accepts an explicit owner despite a failed foreign sibling for %s',
    async (fileName) => {
      await start([
        {
          language: 'remote-lsp',
          mapping: { [path.extname(fileName)]: 'custom' },
          connection: connection(),
        },
        { language: 'python', connection: connection(), failed: true },
      ]);
      expect((await document(fileName)).error).toBeUndefined();
    },
  );

  // 【補足】診断用の言語 ID 一覧（DIAGNOSTIC_LANGUAGE_IDS 等）に無い言語でも、言語 ID が拡張子と
  // 同名（自己命名: bicep → .bicep）でサーバー名とも異なれば、その拡張子の担当とみなせることを検証する。
  // 別サーバーの明示マッピングで拡張子が帰属可能になり、そのサーバー自身は -32601（Method not found
  // ＝プル型診断を未実装）を返すが、未実装の拒否は他サーバーの回答を無効にしない。
  it.each([
    'bicep',
    'cmake',
    'graphql',
    'less',
    'nim',
    'nix',
    'prisma',
    'scss',
    'sql',
    'toml',
  ])(
    'accepts self-naming %s ownership omitted from the attribution allowlist',
    async (language) => {
      const unsupported = connection();
      unsupported.request.mockRejectedValue(
        new LspJsonRpcError('Method not found', -32601),
      );
      await start([
        { language, connection: connection() },
        {
          language: 'remote-lsp',
          mapping: { [`.${language}`]: language },
          connection: unsupported,
        },
      ]);
      const result = await document(`schema.${language}`);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('No diagnostics found');
    },
  );

  // 【補足】'constructor' や '__proto__' はどの JS オブジェクトにも継承されているプロパティ名。
  // マッピングの判定が `in` 演算子ではなく Object.hasOwn（自身のプロパティのみ）を使っていることで、
  // これらの拡張子が帰属可能と誤判定されず、未知拡張子のフォールバック（クリーン）になることを検証する。
  it.each(['main.constructor', 'main.__proto__'])(
    'does not treat inherited mapping key %s as attributable',
    async (fileName) => {
      await start([
        { language: 'typescript', connection: connection() },
        {
          language: 'remote-lsp',
          mapping: { '.custom': 'custom' },
          connection: connection(),
        },
      ]);
      const result = await document(fileName);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('No diagnostics found');
    },
  );

  // 【補足】言語 ID が 'constructor' 等でも、言語→拡張子表（オブジェクトリテラル）の継承プロパティ
  // （Object.prototype.constructor 関数など）を拾わず、未知の言語として ID そのもの（[language]）を
  // 拡張子とすることを、private メソッド getWorkspaceSymbolExtensions を直接呼んで確認する。
  // さらに診断問い合わせでも例外にならずクリーンに終わることを確認する。
  it.each(['constructor', '__proto__'])(
    'treats inherited language ID %s as unknown',
    async (language) => {
      await start([{ language, connection: connection() }]);
      const handle = manager.getHandles().get('server-0')!;
      const extensions = (
        service as unknown as {
          getWorkspaceSymbolExtensions(handle: LspServerHandle): string[];
        }
      ).getWorkspaceSymbolExtensions(handle);
      expect(extensions).toEqual([language]);
      const result = await document('main.unknown');
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('No diagnostics found');
    },
  );

  // 【補足】スコープ付き問い合わせ（serverName: 'custom'）でも、「その拡張子が帰属可能か」は全サーバーの
  // 設定（グローバル）で決まることを検証する。
  // 1. 最初は .custom を明示マッピングするサーバーがないので帰属不能 → 関連性だけでクリーン
  // 2. 選択されていない server-1 に .custom のマッピングを追加すると帰属可能になる。'custom' サーバーは
  //    言語 ID がサーバー名と同じなので担当の証明にならず、'could not be attributed' エラーになる
  it('uses global attribution to certify a scoped clean answer', async () => {
    await start([
      { name: 'custom', language: 'custom', connection: connection() },
      { language: 'remote-lsp', connection: connection() },
    ]);

    expect((await document('main.custom', 'custom')).error).toBeUndefined();

    manager.getHandles().get('server-1')!.config.extensionToLanguage = {
      '.custom': 'custom',
    };
    const result = await document('main.custom', 'custom');
    expect(result.error?.message).toContain('could not be attributed');
    expect(result.llmContent).not.toContain('No diagnostics found');
  });

  // 【補足】.dsl は my-dsl が明示的に担当している。pyright だけにスコープした問い合わせで pyright が
  // 空回答しても、pyright は .dsl の担当ではないため「診断なし」を保証できないことを検証する。
  it('does not let a scoped foreign server certify an explicitly owned extension', async () => {
    await start([
      { name: 'pyright', language: 'python', connection: connection() },
      {
        name: 'my-dsl',
        language: 'mydsl',
        mapping: { '.dsl': 'mydsl' },
        connection: connection(),
      },
    ]);

    const result = await document('main.dsl', 'pyright');
    expect(result.error?.message).toContain('could not be attributed');
    expect(result.llmContent).not.toContain('No diagnostics found');
  });

  // 【補足】スコープ先の pyright が失敗している場合、エラーは 'no configured server covers'（担当なし）
  // ではなく pyright の名前を挙げる必要がある。選択されていない別サーバーのマッピングを理由に
  // pyright を無関係と判断してはいけない（スコープ内の判定ではスコープ内の宣言だけを使う）ことを検証する。
  it('names a failed scoped server despite an unselected mapping', async () => {
    await start([
      {
        name: 'pyright',
        language: 'python',
        connection: connection(),
        failed: true,
      },
      {
        language: 'remote-lsp',
        mapping: { '.custom': 'custom' },
        connection: connection(),
      },
    ]);

    const result = await document('main.custom', 'pyright');
    expect(result.error?.message).toContain('pyright');
    expect(result.error?.message).not.toContain('no configured server covers');
  });

  // 【補足】言語 ID が空文字のサーバーは何も担当を宣言していないので、無関係とも証明できない。
  // 失敗していれば帰属可能なファイル（.custom）に対しても拒否権を保つことを検証する。
  // 【推測】隣のサーバーの '.' キー（ドットのみ→空の拡張子）が空言語と結びつかないことも兼ねて確認している。
  it('keeps an empty language ID as a veto for an attributable file', async () => {
    await start([
      {
        name: 'empty-language',
        language: '',
        connection: connection(),
        failed: true,
      },
      {
        language: 'remote-lsp',
        mapping: { '.custom': 'custom', '.': 'dot' },
        connection: connection(),
      },
    ]);
    expect((await document('main.custom')).error?.message).toContain(
      'empty-language',
    );
  });

  // 【補足】「ローダー由来の形」（サーバー名 pyright-langserver、言語 ID 'pyright' のように、言語として
  // 認識できない ID を持つ設定）の失敗サーバーは、自身の担当を証明できないため .py に対する拒否権を保つ。
  // 健全な python サーバーが空回答しても、エラー（失敗サーバー名を含む）になることを検証する。
  it('keeps a loader-shaped pyright server as a veto for Python', async () => {
    await start([
      {
        name: 'pyright-langserver',
        language: 'pyright',
        connection: connection(),
        failed: true,
      },
      { language: 'python', connection: connection() },
    ]);
    const result = await document('main.py');
    expect(result.error?.message).toContain('pyright-langserver');
    expect(result.llmContent).not.toContain('No diagnostics found');
  });

  // 【補足】失敗サーバーの言語 ID（bicep / pyright）を、別サーバー（remote-lsp）のマッピングが
  // 拡張子として登録していても、それは失敗サーバー自身の担当宣言にはならないことを検証する。
  // つまり兄弟サーバーのマッピングを根拠に失敗サーバーを「無関係」として免除してはいけない。
  // '$failedName' はオブジェクト形式の it.each でプロパティ値を埋め込む書式。
  it.each([
    {
      failedName: 'bicep-langserver',
      failedLanguage: 'bicep',
      mappingKey: '.bicep',
      mappingLanguage: 'bicep',
      ownerLanguage: 'typescript',
      fileName: 'main.ts',
    },
    {
      failedName: 'pyright-langserver',
      failedLanguage: 'pyright',
      mappingKey: 'pyright',
      mappingLanguage: 'python',
      ownerLanguage: 'python',
      fileName: 'main.py',
    },
  ])(
    'does not let a sibling mapping certify $failedName ownership',
    async ({
      failedName,
      failedLanguage,
      mappingKey,
      mappingLanguage,
      ownerLanguage,
      fileName,
    }) => {
      await start([
        {
          name: failedName,
          language: failedLanguage,
          connection: connection(),
          failed: true,
        },
        {
          language: 'remote-lsp',
          mapping: { [mappingKey]: mappingLanguage },
          connection: connection(),
        },
        { language: ownerLanguage, connection: connection() },
      ]);
      const result = await document(fileName);
      expect(result.error?.message).toContain(failedName);
      expect(result.llmContent).not.toContain('No diagnostics found');
    },
  );

  // 【補足】起動時は READY でも、問い合わせ中に失敗（connection reset）したサーバーも同様に
  // 拒否権を保ち、エラーメッセージに「サーバー名: 原因」の形で含まれることを検証する。
  it('does not let a sibling mapping excuse a loader-shaped server that fails mid-query', async () => {
    const failed = connection();
    failed.request.mockRejectedValue(new Error('connection reset by peer'));
    await start([
      {
        name: 'bicep-langserver',
        language: 'bicep',
        connection: failed,
      },
      {
        language: 'remote-lsp',
        mapping: { '.bicep': 'bicep' },
        connection: connection(),
      },
      { language: 'typescript', connection: connection() },
    ]);
    const result = await document('main.ts');
    expect(result.error?.message).toContain(
      'bicep-langserver: connection reset by peer',
    );
    expect(result.llmContent).not.toContain('No diagnostics found');
  });

  // 【補足】全サーバーが失敗している場合、ready なサーバーが無い経路（requireReadyHandles）でも、
  // 無関係と証明できない bicep-langserver の名前がエラーに出ることを検証する。.bicep を自身で
  // マッピングしている bicep-mapper は .ts と無関係と証明できるので除外され、
  // 'no configured server covers' という誤った説明にはならない。
  it('names a loader-shaped failed server when every server is down', async () => {
    await start([
      {
        name: 'bicep-langserver',
        language: 'bicep',
        connection: connection(),
        failed: true,
      },
      {
        name: 'bicep-mapper',
        language: 'remote-lsp',
        mapping: { '.bicep': 'bicep' },
        connection: connection(),
        failed: true,
      },
    ]);
    const result = await document('main.ts');
    expect(result.error?.message).toContain('bicep-langserver');
    expect(result.error?.message).not.toContain('no configured server covers');
  });

  // 【補足】診断専用の別名表（DIAGNOSTIC_LANGUAGE_ALIASES）により、typescript は .mts/.cts、
  // cpp は .h/.hpp/.cc 等を担当する。その担当言語のサーバーが失敗していれば、別サーバーが同じ拡張子を
  // 'custom' としてマッピングしていても拒否権が残る（エラーに server-0 が含まれる）ことを検証する。
  it.each([
    ['typescript', 'main.mts'],
    ['typescript', 'main.cts'],
    ['javascript', 'main.mjs'],
    ['javascript', 'main.cjs'],
    ['cpp', 'main.h'],
    ['cpp', 'main.hpp'],
    ['cpp', 'main.cc'],
    ['cpp', 'main.cxx'],
    ['cpp', 'main.cu'],
    ['c', 'main.h'],
    ['python', 'main.pyi'],
    ['objective-c', 'main.h'],
    ['objectivec', 'main.h'],
    ['swift', 'main.h'],
    ['javascriptreact', 'main.mjs'],
    ['javascriptreact', 'main.cjs'],
  ])(
    'keeps a failed %s owner as a veto for mapped %s',
    async (language, fileName) => {
      await start([
        { language, connection: connection(), failed: true },
        {
          language: 'remote-lsp',
          mapping: { [path.extname(fileName)]: 'custom' },
          connection: connection(),
        },
      ]);
      expect((await document(fileName)).error?.message).toContain('server-0');
    },
  );

  // 【補足】上のテストの裏返し。正しい担当サーバーが単独で空回答した場合はクリーンになることを検証する。
  it.each([
    ['typescript', 'main.ts'],
    ['typescript', 'main.tsx'],
    ['objective-c', 'main.h'],
    ['objectivec', 'main.h'],
    ['swift', 'main.h'],
    ['javascriptreact', 'main.mjs'],
    ['javascriptreact', 'main.cjs'],
  ])(
    'keeps a clean answer from the real %s owner for %s',
    async (language, fileName) => {
      await start([{ language, connection: connection() }]);
      const result = await document(fileName);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('No diagnostics found');
    },
  );

  // 【補足】.mts を担当する typescript サーバーが空回答し、別サーバーが -32601（未実装）で拒否した
  // 場合、未実装の拒否は拒否権を持たないため成功することを検証する。
  it('accepts the TypeScript owner despite a foreign .mts refusal', async () => {
    const unsupported = connection();
    unsupported.request.mockRejectedValue(
      new LspJsonRpcError('Method not found', -32601),
    );
    await start([
      { language: 'typescript', connection: connection() },
      {
        language: 'remote-lsp',
        mapping: { '.mts': 'custom-mts' },
        connection: unsupported,
      },
    ]);
    expect((await document('main.mts')).error).toBeUndefined();
  });

  // 【補足】マッピングのキーは前後の空白を削らず（trim せず）そのまま比較することを検証する。
  // path.extname('report. csv') は '. csv' なので、キー '. csv' と一致して担当と判定される。
  it('matches ownership to an untrimmed mapping key', async () => {
    await start([
      {
        language: 'remote-lsp',
        mapping: { '. csv': 'custom' },
        connection: connection(),
      },
    ]);
    const result = await document('report. csv');
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('No diagnostics found');
  });

  // 【補足】設定ローダーが先頭のドット無しのキー（'custom'）を渡してきても '.custom' と同様に
  // 担当として扱うことを検証する（declaredOwnerExtensions が先頭の '.' の有無を吸収する）。
  it('accepts a dotless mapping key from the config loader', async () => {
    await start([
      {
        language: 'remote-lsp',
        mapping: { custom: 'custom' },
        connection: connection(),
      },
      { language: 'python', connection: connection(), failed: true },
    ]);
    expect((await document('main.custom')).error).toBeUndefined();
  });

  // 【補足】.custom だけを担当する remote-lsp に .ts を問い合わせると、回答はあるが .ts の担当ではない。
  // その場合は「担当なし」ではなく 'could not be attributed'（回答を帰属できない）と報告することを検証する。
  it('reports an answering foreign server as unattributed', async () => {
    await start([
      {
        language: 'remote-lsp',
        mapping: { '.custom': 'custom' },
        connection: connection(),
      },
    ]);
    expect((await document('main.ts')).error?.message).toContain(
      'could not be attributed',
    );
  });

  // 【補足】'Python '（末尾空白付き）のような正規化されていない言語 ID は、python として認識せず
  // 担当を証明できないものとして扱う。失敗していれば .ts に対しても拒否権を保つ（server-1 の名前が出る）。
  it('preserves the veto of an unnormalized language declaration', async () => {
    await start([
      { language: 'typescript', connection: connection() },
      { language: 'Python ', connection: connection(), failed: true },
    ]);
    expect((await document('main.ts')).error?.message).toContain('server-1');
  });

  // 【補足】空白を含む不正な言語 ID（先頭空白・途中空白・タブ）も同様に保守的（拒否権あり）に扱う。
  // '%j' は値を JSON 形式でテスト名に埋め込む書式（空白やタブが見えるようにするため）。
  it.each([' Python', 'Py thon', 'Python\t'])(
    'keeps malformed whitespace language declaration %j conservative',
    async (language) => {
      await start([
        { language: 'typescript', connection: connection() },
        { language, connection: connection(), failed: true },
      ]);
      expect((await document('main.ts')).error?.message).toContain('server-1');
    },
  );

  // 【補足】失敗サーバーが .custom（ドット有無どちらのキーでも）を明示的に担当していれば、.ts とは
  // 無関係と証明できるため、typescript サーバーのクリーンな回答を拒否できないことを検証する。
  it.each(['.custom', 'custom'])(
    'does not let a failed server with mapping key %s veto the TypeScript owner',
    async (mappingKey) => {
      await start([
        { language: 'typescript', connection: connection() },
        {
          language: 'remote-lsp',
          mapping: { [mappingKey]: 'custom' },
          connection: connection(),
          failed: true,
        },
      ]);
      expect((await document('main.ts')).error).toBeUndefined();
    },
  );

  // 【補足】マッピングのキー ' .CUSTOM ' や値 ' TypeScript ' を、文書同期で必要な範囲を超えて
  // 正規化（trim・小文字化）しないことを検証する。正規化しないので、
  // - main.custom: どのキーにも一致せず帰属不能 → 失敗した python を無関係と証明できず拒否権が残る
  // - main.ts: remote-lsp の値 ' TypeScript ' は typescript と認められず .ts の担当にならない
  // という理由で、どちらの問い合わせもエラーになる。
  it('does not normalize mapping keys or values beyond document synchronization', async () => {
    await start([
      {
        language: 'remote-lsp',
        mapping: { ' .CUSTOM ': ' TypeScript ' },
        connection: connection(),
      },
      { language: 'python', connection: connection(), failed: true },
    ]);
    expect((await document('main.custom')).error).toBeDefined();
    expect((await document('main.ts')).error).toBeDefined();
  });

  // 【補足】問い合わせの途中で明示的な担当サーバー（late-owner）が追加されるケースを検証する。
  // 1. getHandles をスパイして、テストが操作できる Map を返すようにする
  // 2. 最初のサーバー（original）の request 実行中に late-owner を Map へ追加する
  // 3. 問い合わせループは各プル後に最新のハンドルを読み直すので、late-owner にも問い合わせが行く
  // supportsPull が true なら late-owner の空回答で担当が成立して成功、false（-32601）なら
  // 担当の回答が無いので late-owner を名指しするエラーになる。
  it.each([true, false])(
    'accounts for an explicit owner added during a pull (supports pull: %s)',
    async (supportsPull) => {
      const original = connection();
      const owner = connection();
      if (!supportsPull) {
        owner.request.mockRejectedValue(
          new LspJsonRpcError('Method not found', -32601),
        );
      }
      await start([{ language: 'remote-lsp', connection: original }]);
      const handles = new Map(manager.getHandles());
      vi.spyOn(manager, 'getHandles').mockReturnValue(handles);
      original.request.mockImplementationOnce(async () => {
        handles.set('late-owner', {
          config: {
            name: 'late-owner',
            languages: ['custom'],
            transport: 'socket',
            socket: { port: 12002 },
            rootUri: pathToFileURL(directory).toString(),
            extensionToLanguage: { '.custom': 'custom' },
          },
          status: 'READY',
          connection: owner,
          textDocumentSync: 0,
        });
        return { kind: 'full', items: [] };
      });
      const result = await document('main.custom');
      expect(owner.request).toHaveBeenCalledWith(
        'textDocument/diagnostic',
        expect.anything(),
      );
      if (supportsPull) {
        expect(result.error).toBeUndefined();
      } else {
        expect(result.error?.message).toContain('late-owner');
        expect(result.llmContent).not.toContain('No diagnostics found');
      }
    },
  );

  // 【補足】言語 ID がサーバー名と同じ（'unknown-server'）＝何も証明できない失敗サーバーは、
  // 他サーバーが明示的にマッピングしたファイルに対しても拒否権を保つことを検証する。
  it('keeps an unknown failed server as a veto for an explicitly mapped file', async () => {
    await start([
      {
        language: 'remote-lsp',
        mapping: { '.custom': 'custom' },
        connection: connection(),
      },
      {
        name: 'unknown-server',
        language: 'unknown-server',
        connection: connection(),
        failed: true,
      },
    ]);
    expect((await document('main.custom')).error?.message).toContain(
      'unknown-server',
    );
  });

  // 【補足】サービスの diagnostics() を直接呼ぶテスト。'custom' サーバーは言語 ID 'custom' がサーバー名と
  // 同じなので担当とみなされず、明示マッピングを持つ server-1 は -32601 を返す。担当の回答が無いので、
  // 担当を宣言している server-1 の未実装理由（does not support pull diagnostics）で reject される。
  it('does not infer custom ownership from an unrecognized language ID', async () => {
    const explicitOwner = connection();
    explicitOwner.request.mockRejectedValue(
      new LspJsonRpcError('Method not found', -32601),
    );
    await start([
      { name: 'custom', language: 'custom', connection: connection() },
      {
        language: 'remote-lsp',
        mapping: { '.custom': 'custom' },
        connection: explicitOwner,
      },
    ]);
    // The explicit mapping makes this extension attributable, but the other
    // server's matching language ID alone is not evidence that it owns the file.
    //
    // 日本語
    // 明示的なマッピングでこの拡張子の担当サーバーを特定できます。
    // もう一方のサーバーは言語 ID が一致するだけでは、このファイルの担当とは判断できません。
    const filePath = path.join(directory, 'main.custom');
    fs.writeFileSync(filePath, 'fixture');
    await expect(
      settle(service.diagnostics(pathToFileURL(filePath).toString())),
    ).rejects.toThrow('server-1: does not support pull diagnostics');
  });

  // 【補足】対照テスト: 担当外の言語のサーバーしか無い場合（typescript で .go、javascript で .ts 等）は
  // 回答があってもエラーになることを確認する。javascript は .ts を担当しない（JS/TS 系列の拡張は
  // typescript → JavaScript 側の一方向のみ）点も含む。
  it.each([
    ['typescript', 'main.go'],
    ['lua', 'main.ts'],
    ['javascript', 'main.ts'],
    ['remote-lsp', 'main.ts'],
  ])('control: refuses %s backing %s', async (language, fileName) => {
    await start([{ language, connection: connection() }]);
    expect((await document(fileName)).error).toBeDefined();
  });

  // 【補足】対照テスト: 失敗した python（.py 担当）は .go と無関係と証明できるため、go サーバーの
  // クリーンな回答を拒否しないことを確認する（go は ID がそのまま拡張子になる言語）。
  it('control: failed python does not veto a clean go owner', async () => {
    await start([
      { language: 'go', connection: connection() },
      { language: 'python', connection: connection(), failed: true },
    ]);
    expect((await document('main.go')).error).toBeUndefined();
  });
});
