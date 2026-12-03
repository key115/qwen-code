/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: write_file ツール（packages/core/src/tools/write-file.ts の WriteFileTool）の単体テスト。
// write_file は LLM がファイルを新規作成・全体上書きするためのツール。このテストでは主に次を検証する:
// 1. build()（パラメータ検証）: 絶対パス必須、ディレクトリ拒否、エスケープされたパスの解釈など
// 2. 確認ダイアログ（getConfirmationDetails）: 差分（diff）表示、権限判定（memory / team-memory / autofix ワークツリー）
// 3. execute(): 実際の書き込み、成果物（artifact）の自動記録、エラー種別（EACCES/ENOSPC/EISDIR 等）の分類
// 4. BOM・エンコーディングの維持、コミット帰属（commit attribution）への記録
// 5. 「事前読み取りの強制（prior-read enforcement）」: モデルが読んでいない既存ファイルを盲目的に上書きさせない仕組み
// 実ファイルは一時ディレクトリに書き、Config は必要なメソッドだけを持つモックで代用している。
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mocked,
} from 'vitest';
import type { WriteFileToolParams } from './write-file.js';
import { WriteFileTool } from './write-file.js';
import {
  buildRecordArtifactReminder,
  buildWorkspaceArtifactMetadata,
} from './artifact/workspace-auto-record.js';
import { ToolErrorType } from './tool-error.js';
import type {
  FileDiff,
  ToolEditConfirmationDetails,
  ToolResult,
} from './tools.js';
import { ToolConfirmationOutcome } from './tools.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import { clearAutoMemoryRootCache } from '../memory/paths.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { LlmClient } from '../core/client.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { TextFileIo } from '../services/fileSystemService.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import {
  canonicalWorktreePath,
  grantUnattendedFixes,
  openBackgroundFix,
  recordConfirmedWatch,
  recordWatchTask,
  resetUnattendedFixGrantsForTests,
} from './autofix-pr-grants.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';

// A unique per-run root: a fixed path under os.tmpdir() breaks whenever a
// previous run by another user (e.g. a sandboxed root run on a shared CI
// runner) leaves the directory behind, EACCES-ing every write into it.
//
// 日本語
// 実行ごとに一意なルートディレクトリを作る。os.tmpdir() 配下に固定パスを使うと、別ユーザーによる
// 過去の実行（例: 共有 CI ランナー上でサンドボックス化された root 実行）がディレクトリを残した場合に、
// そこへの書き込みがすべて EACCES（権限エラー）で失敗してしまう。
// 【補足】p(...) はルート配下のパスを組み立てる短縮ヘルパー（`...segments` は Java の可変長引数に相当）。
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-test-root-'));
const p = (...segments: string[]) => path.join(rootDir, ...segments);

// --- MOCKS ---
// （日本語）--- モック定義 ---
// 【補足】LLM クライアント（../core/client.js）を自動モック化し、テスト中に本物の API 通信が起きないようにする。
vi.mock('../core/client.js');

let mockLlmClientInstance: Mocked<LlmClient>;

// Mock Config
// （日本語）Config のモック
// 【補足】ファイルシステムサービスと読み取りキャッシュ（FileReadCache）は本物を使い、実際のファイル I/O で検証する。
// fileReadCache はモジュールスコープで全テスト共有のため、beforeEach で clear() している。
// mockConfigInternal は WriteFileTool が参照する Config のメソッドだけを実装した素のオブジェクトで、
// テスト中に一部メソッド（getTargetDir 等）を差し替えて条件を変えることがある。
const fsService = new StandardFileSystemService();
const fileReadCache = new FileReadCache();
const mockFileHistoryService = { trackEdit: vi.fn() };
const mockConfigInternal = {
  getTargetDir: () => rootDir,
  getProjectRoot: () => rootDir,
  getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
  setApprovalMode: vi.fn(),
  getLlmClient: vi.fn(), // Initialize as a plain mock function （単純なモック関数として初期化）
  getBaseLlmClient: vi.fn(), // Initialize as a plain mock function （単純なモック関数として初期化）
  getFileSystemService: () => fsService,
  getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
  getApiKey: () => 'test-key',
  getModel: () => 'test-model',
  getSandbox: () => false,
  getDebugMode: () => false,
  getQuestion: () => undefined,
  getFullContext: () => false,
  getToolDiscoveryCommand: () => undefined,
  getToolCallCommand: () => undefined,
  getMcpServerCommand: () => undefined,
  getMcpServers: () => undefined,
  getUserAgent: () => 'test-agent',
  getUserMemory: () => '',
  setUserMemory: vi.fn(),
  getMemoryFileCount: () => 0,
  setMemoryFileCount: vi.fn(),
  getToolRegistry: () =>
    ({
      registerTool: vi.fn(),
      discoverTools: vi.fn(),
    }) as unknown as ToolRegistry,
  getDefaultFileEncoding: () => 'utf-8',
  getFileReadCache: () => fileReadCache,
  getFileReadCacheDisabled: () => false,
  getFileHistoryService: () => mockFileHistoryService,
  isRecordArtifactEnabled: vi.fn(() => false),
};
// 【補足】`as unknown as Config` は型チェックを回避して Config として扱うためのキャスト（実行時の検査は無い）。
const mockConfig = mockConfigInternal as unknown as Config;

// 【補足】テレメトリ（ファイル操作ログ）の送信を無効化するモック。
vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

// --- END MOCKS ---
// （日本語）--- モック定義ここまで ---

// 【補足】以下はテスト共通の小さなヘルパー群:
// - ReadOpts: 読み取りキャッシュに記録する「全体を読んだか（full）」「キャッシュ可能か（cacheable）」
// - errno(): Node.js の fs エラーのような `code` 付き Error を作る（Object.assign で code プロパティを追加）
// - CREATED: 新規作成成功時の LLM 向けメッセージに一致する正規表現
// - html(): 成果物（HTML）テスト用の最小 HTML 文書
// - utf8Meta / newFileMeta / writeCall: writeTextFile に渡されるはずの引数（BOM・エンコーディング等のメタ情報）の期待値を組み立てる

type ReadOpts = { full: boolean; cacheable: boolean };
const errno = (message: string, code: string) =>
  Object.assign(new Error(message), { code });
const CREATED = /Successfully created and wrote to new file/;
const html = (body: string) =>
  `<!doctype html><html><body>${body}</body></html>`;
// Kept verbatim from the original assertions (the pattern only matches a
// special character followed by `\]`, so it rarely changes anything).
//
// 日本語
// 元のアサーションからそのまま残している（このパターンは「特殊文字の後に `\]` が続く」場合にしか
// 一致しないので、実質ほとんど何も変えない）。
// 【補足】本来の目的は正規表現のエスケープだが、文字クラスの書き方の都合で期待どおりには働かない。
// テストの互換性のため意図的にそのままにしている。
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
const utf8Meta = (bom: boolean) => ({
  bom,
  encoding: 'utf-8',
  lineEnding: 'lf',
});
const newFileMeta = (bom: boolean) => ({ bom, encoding: undefined });
const writeCall = (filePath: string, content: string, _meta: object) => ({
  path: filePath,
  content,
  toolWriteOrigin: 'write_file',
  _meta,
});

describe('WriteFileTool', () => {
  let tool: WriteFileTool;
  let tempDir: string;
  // Never aborted, so one signal serves every invocation.
  // （日本語）中断されることはないので、1 つのシグナルを全 Invocation で使い回せる。
  const abortSignal = new AbortController().signal;

  beforeEach(() => {
    // 【補足】vi.clearAllMocks() で各モックの呼び出し履歴をリセットする（実装は残る）。
    vi.clearAllMocks();
    // fileReadCache is module-scope and shared by every test here, so clear
    // it to start each test from an empty cache. CI surfaced the leak on
    // Linux only because file-creation order across tests differs by platform.
    //
    // 日本語
    // fileReadCache はモジュールスコープで、このファイルの全テストで共有されるので、各テストを空のキャッシュから
    // 始めるためにクリアする。CI ではプラットフォームごとにテスト間のファイル作成順が異なるため、
    // Linux でだけこの状態の漏れ（leak）が表面化した。
    fileReadCache.clear();
    // A unique directory for files created outside the root.
    // （日本語）ルート外に作成するファイル用の一意なディレクトリ。
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'write-file-test-external-'),
    );
    fs.mkdirSync(rootDir, { recursive: true });

    // 【補足】モック化された LlmClient のインスタンスを作り、Config.getLlmClient() がそれを返すよう設定する。
    // そのうえで毎回新しい WriteFileTool を作り、承認モード・成果物記録フラグを既定値に戻す。
    mockLlmClientInstance = new (vi.mocked(LlmClient))(
      mockConfig,
    ) as Mocked<LlmClient>;
    vi.mocked(LlmClient).mockImplementation(() => mockLlmClientInstance);
    mockConfigInternal.getLlmClient.mockReturnValue(mockLlmClientInstance);

    tool = new WriteFileTool(mockConfig);

    mockConfigInternal.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
    mockConfigInternal.setApprovalMode.mockClear();
    mockConfigInternal.isRecordArtifactEnabled.mockReturnValue(false);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  // Simulates the model having read `filePath` earlier in the session (by
  // default fully) so prior-read enforcement does not reject the subsequent
  // overwrite. New-file creation paths do not need this.
  //
  // 日本語
  // モデルがこのセッション中に `filePath` を（既定では全体を）以前読んだ状態を模擬する。これにより
  // 事前読み取りの強制（prior-read enforcement）が後続の上書きを拒否しなくなる。新規作成のパスでは不要。
  // 【補足】FileReadCache.recordRead() に stat（inode・mtime・サイズ等）を記録しておくと、書き込み時の
  // チェックで「読んだときから変更されていない」と判定される。
  function seedPriorRead(
    filePath: string,
    opts: ReadOpts = { full: true, cacheable: true },
  ) {
    fileReadCache.recordRead(filePath, fs.statSync(filePath), opts);
  }

  /** Writes `name` under the root without recording a read of it. */
  // （日本語）読み取り記録を残さずに、ルート配下に `name` を書き込む。
  function unread(name: string, content: string) {
    const filePath = p(name);
    fs.writeFileSync(filePath, content, 'utf-8');
    return filePath;
  }

  /** Like {@link unread}, then seeds a prior read (default: full). */
  // （日本語）{@link unread} と同様に書き込んだ後、事前読み取りを記録する（既定: 全体読み取り）。
  function seeded(name: string, content: string, opts?: ReadOpts) {
    const filePath = unread(name, content);
    seedPriorRead(filePath, opts);
    return filePath;
  }

  // 【補足】build: Invocation を作るだけ（実行しない）。run: build して即 execute する（確認ダイアログは経由しない）。
  // `Partial<T>` は T の全プロパティを省略可能にした型（record_as_artifact / modified_by_user 等の追加指定用）。
  const build = (filePath: string, content: string) =>
    tool.build({ file_path: filePath, content });
  const run = (
    filePath: string,
    content: string,
    extra?: Partial<WriteFileToolParams>,
  ) =>
    tool.build({ file_path: filePath, content, ...extra }).execute(abortSignal);

  // 【補足】ファイル I/O 層（TextFileIo.withMutation）が AbortError を投げた場合の分類テスト。
  // - シグナルが実際に中断済み（aborted=true）なら、ツールエラーにせず同じエラーで reject する（中断として上位に伝える）
  // - 中断されていないのに AbortError が来た場合は、通常の書き込み失敗（FILE_WRITE_FAILURE）として返す
  // いずれの場合もファイルは作成されないこと、withMutation が (パス, シグナル, コールバック) で呼ばれることを確認する。
  // it.each([true, false]) は同じテストを引数違いで 2 回実行する（%s にパラメータ値が入る）。
  it.each([true, false])(
    'classifies scoped mutation failure when aborted=%s',
    async (aborted) => {
      const controller = new AbortController();
      const error = new DOMException('Mutation cancelled', 'AbortError');
      if (aborted) controller.abort(error);
      const withMutation = vi.fn(async () => {
        throw error;
      });
      const io: TextFileIo = { inspect: vi.fn(), withMutation };
      const scopedService = Object.assign(new StandardFileSystemService(), {
        textFileIo: io,
      });
      const config = {
        ...mockConfigInternal,
        getFileSystemService: () => scopedService,
      } as unknown as Config;
      const file = p('cancelled.txt');
      const execution = new WriteFileTool(config)
        .build({ file_path: file, content: 'new content' })
        .execute(controller.signal);

      if (aborted) await expect(execution).rejects.toBe(error);
      else
        expect((await execution).error?.type).toBe(
          ToolErrorType.FILE_WRITE_FAILURE,
        );
      expect(withMutation).toHaveBeenCalledWith(
        file,
        controller.signal,
        expect.any(Function),
      );
      expect(fs.existsSync(file)).toBe(false);
    },
  );

  // 【補足】親パスが「ディレクトリではなくファイル」のため、書き込み前の準備（ディレクトリ作成）で EEXIST が起きるケース。
  // この種の通常エラーは中断の有無にかかわらずそのまま reject されること、既存ファイルが壊れないことを確認する。
  // 事前読み取りチェックを無効化（getFileReadCacheDisabled: true）して、そちらで先に弾かれないようにしている。
  it.each([true, false])(
    'propagates an ordinary pre-write error when aborted=%s',
    async (aborted) => {
      const parent = unread('parent.txt', 'original bytes');
      const controller = new AbortController();
      if (aborted) controller.abort();
      const config = {
        ...mockConfigInternal,
        getFileReadCacheDisabled: () => true,
      } as unknown as Config;

      await expect(
        new WriteFileTool(config)
          .build({ file_path: path.join(parent, 'child.txt'), content: 'new' })
          .execute(controller.signal),
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(fs.readFileSync(parent, 'utf8')).toBe('original bytes');
    },
  );

  // 【補足】確認ダイアログ作成時の inspect() が EISDIR を返したら、構造化されたツールエラー
  // （StructuredToolError、errorType = TARGET_IS_DIRECTORY）として reject されること。
  // 構造化しておくとスケジューラ側が UNHANDLED_EXCEPTION ではなく正しいエラー種別を表示できる。
  it('reports a scoped directory confirmation as a structured target error', async () => {
    const io: TextFileIo = {
      inspect: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Directory target'), { code: 'EISDIR' }),
        ),
      withMutation: vi.fn(),
    };
    const config = {
      ...mockConfigInternal,
      getFileSystemService: () =>
        Object.assign(new StandardFileSystemService(), { textFileIo: io }),
    } as unknown as Config;
    await expect(
      new WriteFileTool(config)
        .build({ file_path: p('directory'), content: 'new' })
        .getConfirmationDetails(abortSignal),
    ).rejects.toMatchObject({
      name: 'StructuredToolError',
      errorType: ToolErrorType.TARGET_IS_DIRECTORY,
    });
  });

  /** Builds, approves the confirmation when it offers one, then executes. */
  // （日本語）build し、確認ダイアログが提示されればそれを承認（ProceedOnce）してから実行する。
  // 【補足】ユーザーが確認ダイアログで「今回のみ許可」を押した流れを再現するヘルパー。
  async function confirmAndRun(filePath: string, content: string) {
    const invocation = build(filePath, content);
    const confirmDetails = await invocation.getConfirmationDetails(abortSignal);
    if (
      typeof confirmDetails === 'object' &&
      'onConfirm' in confirmDetails &&
      confirmDetails.onConfirm
    ) {
      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    }
    return invocation.execute(abortSignal);
  }

  // 【補足】書き込まれたファイルをファイルシステムサービス経由で読み戻す（BOM・エンコーディングを考慮した内容）。
  const readBack = async (filePath: string) =>
    (await fsService.readTextFile({ path: filePath })).content;

  describe('description', () => {
    // 【補足】ツール説明文（LLM に提示される）に「既存かどうか不明なファイルは先に read_file で読め」という
    // 指示が含まれていることを確認する。説明文の文言変更で事前読み取りの指示が消えるのを防ぐ。
    it('requires uncertain targets to be read before writing', () => {
      for (const phrase of [
        'A request to create or generate a file does not establish that the target path is new.',
        "Unless the target's absence or current text contents have already been established in this session",
        'MUST use the read_file tool first',
        'if the file does not exist, then create it',
        'With prior-read enforcement enabled, blind overwrites are rejected.',
      ]) {
        expect(tool.schema.description).toContain(phrase);
      }
    });
  });

  describe('build', () => {
    // 【補足】build() の検証テスト群: 有効な絶対パス、相対パスの拒否、ルート外パスの許可（外部パス対応）、
    // ディレクトリの拒否、null 内容の扱い、空パスの拒否、シェルエスケープされた空白の解除。
    it('should return an invocation for a valid absolute path within root', () => {
      const params = { file_path: p('test.txt'), content: 'hello' };
      const invocation = tool.build(params);
      expect(invocation).toBeDefined();
      expect(invocation.params).toEqual(params);
    });

    it('should throw an error for a relative path', () => {
      const params = { file_path: 'test.txt', content: 'hello' };
      expect(() => tool.build(params)).toThrow(/File path must be absolute/);
    });

    it('should allow a path outside root (external path support)', () => {
      const outsidePath = path.resolve(tempDir, 'outside-root.txt');
      const invocation = build(outsidePath, 'hello');
      expect(invocation).toBeDefined();
    });

    it('should throw an error if path is a directory', () => {
      const dirAsFilePath = p('a_directory');
      fs.mkdirSync(dirAsFilePath);
      expect(() => build(dirAsFilePath, 'hello')).toThrow(
        `Path is a directory, not a file: ${dirAsFilePath}`,
      );
    });

    it('should coerce null content into an empty string', () => {
      const params = {
        file_path: p('test.txt'),
        content: null,
      } as unknown as WriteFileToolParams; // Intentionally non-conforming （意図的に型に合わない値）
      expect(() => tool.build(params)).toBeDefined();
    });

    it('should throw error if the file_path is empty', () => {
      fs.mkdirSync(p('a_directory'));
      const params = { file_path: '', content: '' };
      expect(() => tool.build(params)).toThrow(`Missing or empty "file_path"`);
    });

    // On Windows, unescapePath is a no-op and backslashes are path
    // separators, so the expected unescape behavior doesn't apply.
    //
    // 日本語
    // Windows では unescapePath は何もせず、バックスラッシュはパス区切りなので、期待するアンエスケープ動作は当てはまらない。
    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped spaces in file_path',
      () => {
        const invocation = build(p('my\\ file.txt'), 'hello');
        expect(invocation).toBeDefined();
        expect(invocation.params.file_path).toBe(p('my file.txt'));
      },
    );
  });

  describe('shouldConfirmExecute', () => {
    /** Asserts the confirmation's title, file name and proposed content. */
    // （日本語）確認ダイアログのタイトル、ファイル名、提案内容を検証する。
    async function expectWriteConfirmation(filePath: string, content: string) {
      const confirmation = (await build(
        filePath,
        content,
      ).getConfirmationDetails(abortSignal)) as ToolEditConfirmationDetails;
      expect(confirmation).toEqual(
        expect.objectContaining({
          title: `Confirm Write: ${path.basename(filePath)}`,
          fileName: path.basename(filePath),
          fileDiff: expect.stringContaining(content),
        }),
      );
      return confirmation;
    }

    // 【補足】PR の自動修正（autofix）用バックグラウンド修正エージェントのワークツリーへの書き込み判定を検証する。
    // - メインのセッション（エージェント文脈なし）や無関係なエージェント（session-agent）からの書き込み → ユーザー確認が必要（true）
    // - 修正エージェント本人（fix-agent）や、その子エージェント（fix-agent-child）からの書き込み → 確認不要（false）
    // - ワークツリー外のファイル → この仕組みの対象外なので false
    // runWithAgentContext() で「どのエージェントとして実行中か」の文脈を設定している。openFixAt() はファイル末尾のヘルパー。
    it("asks the user for a write into a background fix's worktree, but for its own agent", async () => {
      const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-wt-'));
      try {
        await openFixAt(worktree, 'fix-agent');
        const file = path.join(worktree, 'src', 'a.ts');
        expect(
          tool
            .build({ file_path: file, content: 'x' })
            .requiresUserInteraction?.(),
        ).toBe(true);
        expect(
          await runWithAgentContext('fix-agent', async () =>
            tool
              .build({ file_path: file, content: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(false);
        // An agent the fix agent started is its own; another agent is not.
        // （日本語）修正エージェントが起動したエージェントは身内とみなす。別のエージェントは違う。
        expect(
          await runWithAgentContext('fix-agent-child', async () =>
            tool
              .build({ file_path: file, content: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(false);
        expect(
          await runWithAgentContext('session-agent', async () =>
            tool
              .build({ file_path: file, content: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(true);
        const outside = path.join(path.dirname(worktree), 'elsewhere.ts');
        expect(
          tool
            .build({ file_path: outside, content: 'x' })
            .requiresUserInteraction?.(),
        ).toBe(false);
      } finally {
        resetUnattendedFixGrantsForTests();
        fs.rmSync(worktree, { recursive: true, force: true });
      }
    });

    // 【補足】write_file の既定権限は常に 'ask'（ユーザー確認）。ファイル変更は副作用が大きいため。
    it('should always return ask from getDefaultPermission', async () => {
      const params = {
        file_path: p('confirm_permission_file.txt'),
        content: 'test content',
      };
      const permission = await tool.build(params).getDefaultPermission();
      expect(permission).toBe('ask');
    });

    // 【補足】自動メモリ（auto memory）領域への書き込みの権限判定:
    // 個人用メモリ（.qwen/memory/...）は 'allow'（自動許可）、チーム共有メモリ（.qwen/team-memory/...）は 'ask'。
    // QWEN_CODE_MEMORY_LOCAL 環境変数でメモリのルートをプロジェクト内に切り替え、キャッシュをクリアしてから判定する。
    // finally で環境変数を元に戻し、他テストへの影響を防ぐ。
    it('auto-allows private memory writes but proposes team memory writes', async () => {
      const prev = process.env['QWEN_CODE_MEMORY_LOCAL'];
      process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
      clearAutoMemoryRootCache();
      try {
        const permissionFor = (filePath: string) =>
          build(filePath, 'c').getDefaultPermission();
        expect(await permissionFor(p('.qwen', 'memory', 'user', 'x.md'))).toBe(
          'allow',
        );
        expect(
          await permissionFor(p('.qwen', 'team-memory', 'feedback', 'x.md')),
        ).toBe('ask');
      } finally {
        if (prev === undefined) {
          delete process.env['QWEN_CODE_MEMORY_LOCAL'];
        } else {
          process.env['QWEN_CODE_MEMORY_LOCAL'] = prev;
        }
        clearAutoMemoryRootCache();
      }
    });

    // 【補足】チームメモリはリポジトリ協力者全員と共有されるため、GitHub トークン（ghp_...）のような
    // 秘密情報を含む書き込みは build() の段階で拒否されること。
    it('blocks writing a secret to a team-memory path', () => {
      const params = {
        file_path: p('.qwen', 'team-memory', 'feedback.md'),
        content: `token = ghp_${'a'.repeat(36)}`,
      };
      expect(() => tool.build(params)).toThrow(
        /shared with all repository collaborators/i,
      );
    });

    // 【補足】build() 後に params.content を書き換えて秘密情報を混入させても、execute() で再チェックされ
    // 書き込まれないこと（確認ダイアログでユーザーが内容を変更するケースなどを想定）。
    it('blocks a secret added to team-memory content before execute', async () => {
      const filePath = p('.qwen', 'team-memory', 'feedback.md');
      const invocation = build(filePath, 'clean content');
      invocation.params.content = `token = ghp_${'a'.repeat(36)}`;

      const result = await invocation.execute(abortSignal);

      expect(JSON.stringify(result)).toMatch(
        /shared with all repository collaborators/i,
      );
      // The blocked write must carry an `error` field so the framework
      // treats it as a failure, not a silent success.
      // （日本語）ブロックされた書き込みには `error` フィールドが必要。そうしないとフレームワークは
      // 失敗ではなく「黙った成功」として扱ってしまう。
      expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
      expect(result.error?.message).toMatch(
        /shared with all repository collaborators/i,
      );
      expect(fs.existsSync(filePath)).toBe(false);
    });

    // 【補足】確認ダイアログ作成時に既存ファイルの読み取りが失敗したら、分かりやすいメッセージで reject されること。
    // readTextFile を spyOn で 1 回だけ失敗させている（mode 0o000 は念のため読めない権限にしている）。
    it('should throw if _getCorrectedFileContent returns an error', async () => {
      const filePath = p('confirm_error_file.txt');
      fs.writeFileSync(filePath, 'original', { mode: 0o000 });
      seedPriorRead(filePath);
      const readError = new Error('Simulated read error for confirmation');
      vi.spyOn(fsService, 'readTextFile').mockImplementationOnce(() =>
        Promise.reject(readError),
      );

      const invocation = build(filePath, 'test content');
      await expect(
        invocation.getConfirmationDetails(abortSignal),
      ).rejects.toThrow('Error reading existing file for confirmation');

      fs.chmodSync(filePath, 0o600);
    });

    // 【補足】新規ファイルの確認ダイアログ: unified diff のヘッダが "Current" → "Proposed" になっていること。
    it('should request confirmation with diff for a new file', async () => {
      const confirmation = await expectWriteConfirmation(
        p('confirm_new_file.txt'),
        'Proposed new content for confirmation.',
      );
      expect(confirmation.fileDiff).toMatch(
        /--- confirm_new_file.txt\tCurrent/,
      );
      expect(confirmation.fileDiff).toMatch(
        /\+\+\+ confirm_new_file.txt\tProposed/,
      );
    });

    // 【補足】既存ファイルの確認ダイアログ: diff に元の内容が含まれていること（事前読み取り済みにしてから実行）。
    it('should request confirmation with diff for an existing file', async () => {
      const originalContent = 'Original content for confirmation.';
      const filePath = seeded('confirm_existing_file.txt', originalContent);
      const confirmation = await expectWriteConfirmation(
        filePath,
        'Proposed replacement for confirmation.',
      );
      expect(confirmation.fileDiff).toMatch(escapeRe(originalContent));
    });
  });

  describe('execute', () => {
    /** Enables artifact recording, then writes `content` to `filePath`. */
    // （日本語）成果物の記録を有効にしてから、`filePath` に `content` を書き込む。
    // 【補足】成果物（artifact）とは、HTML レポートやノートブックなど、ユーザーに見せる成果として UI に記録されるファイル。
    function writeArtifact(
      filePath: string,
      content: string,
      extra?: Partial<WriteFileToolParams>,
    ) {
      mockConfigInternal.isRecordArtifactEnabled.mockReturnValue(true);
      return run(filePath, content, extra);
    }

    // 【補足】「自動的に記録された」旨のヒントと workspacePath が LLM 向けメッセージに含まれることを確認する。
    function expectRecordedHint(result: ToolResult, workspacePath: string) {
      expect(result.llmContent).toContain('automatically recorded');
      expect(result.llmContent).toContain(`workspacePath "${workspacePath}"`);
    }

    /** `created` also asserts the write reported a new file. */
    // （日本語）`created` が true なら、新規作成として報告されたことも合わせて確認する。
    // 【補足】成果物として記録されなかった（ヒントも artifacts も無い）ことを確認するヘルパー。
    function expectNotRecorded(result: ToolResult, created: boolean) {
      if (created) expect(result.llmContent).toContain('Successfully created');
      expect(result.llmContent).not.toContain('automatically recorded');
      expect(result.artifacts).toBeUndefined();
    }

    // 【補足】「更新のみ（updateOnly: true）」: 新規記録はしないが、既に成果物として登録済みなら内容を更新する扱い。
    function expectUpdateOnly(result: ToolResult, workspacePath: string) {
      expect(result.llmContent).not.toContain('automatically recorded');
      expect(result.artifacts).toEqual([
        expect.objectContaining({
          storage: 'workspace',
          workspacePath,
          updateOnly: true,
        }),
      ]);
    }

    // 【補足】execute 中に既存ファイルの読み取りが失敗した場合、例外ではなく FILE_WRITE_FAILURE の
    // ツールエラーとして返す（llmContent / returnDisplay / error すべてにメッセージが入る）ことを確認する。
    it('should return error if _getCorrectedFileContent returns an error during execute', async () => {
      const filePath = p('execute_error_file.txt');
      fs.writeFileSync(filePath, 'original', { mode: 0o000 });
      seedPriorRead(filePath);
      vi.spyOn(fsService, 'readTextFile').mockImplementationOnce(() => {
        const readError = new Error('Simulated read error for execute');
        return Promise.reject(readError);
      });

      const result = await run(filePath, 'test content');
      expect(result.llmContent).toContain('Error checking existing file');
      expect(result.returnDisplay).toMatch(
        /Error checking existing file: Simulated read error for execute/,
      );
      expect(result.error).toEqual({
        message:
          'Error checking existing file: Simulated read error for execute',
        type: ToolErrorType.FILE_WRITE_FAILURE,
      });

      fs.chmodSync(filePath, 0o600);
    });

    // 【補足】新規作成の正常系: 成功メッセージ、ファイル履歴（巻き戻し用）への trackEdit 呼び出し、
    // 実ファイルの内容、UI 表示用 diff（"Original" → "Written"）を確認する。
    it('should write a new file and return diff', async () => {
      const filePath = p('execute_new_file.txt');
      const proposedContent = 'Proposed new content for execute.';

      const result = await confirmAndRun(filePath, proposedContent);

      expect(result.llmContent).toMatch(CREATED);
      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(await readBack(filePath)).toBe(proposedContent);
      const display = result.returnDisplay as FileDiff;
      expect(display.fileName).toBe('execute_new_file.txt');
      expect(display.filePath).toBe(filePath);
      expect(display.fileDiff).toMatch(/--- execute_new_file.txt\tOriginal/);
      expect(display.fileDiff).toMatch(/\+\+\+ execute_new_file.txt\tWritten/);
      expect(display.fileDiff).toMatch(escapeRe(proposedContent));
    });

    // 【補足】成果物の自動記録テスト群。拡張子からの種別推定（html / notebook / pdf / image / file / document）、
    // record_as_artifact: false の扱い、.qwen/tmp 配下の除外、危険なマークアップを含む名前・長すぎる名前の除外、
    // ワークスペース外の除外、ワークツリー内でのパス計算などを検証する。
    // 実装は packages/core/src/tools/artifact/workspace-auto-record.ts。
    it('records artifact-like workspace files in the tool result', async () => {
      const content = html('Weather');
      const result = await writeArtifact(p('reports', 'weather.html'), content);

      expectRecordedHint(result, 'reports/weather.html');
      expect(result.artifacts).toEqual([
        {
          title: 'weather.html',
          kind: 'html',
          storage: 'workspace',
          workspacePath: 'reports/weather.html',
          mimeType: 'text/html',
          sizeBytes: Buffer.byteLength(content),
        },
      ]);
    });

    it('records case-insensitive artifact extensions', async () => {
      const result = await writeArtifact(
        p('reports', 'dashboard.HTML'),
        html('Dashboard'),
      );

      expectRecordedHint(result, 'reports/dashboard.HTML');
      expect(result.artifacts?.[0]).toMatchObject({
        title: 'dashboard.HTML',
        kind: 'html',
        storage: 'workspace',
        workspacePath: 'reports/dashboard.HTML',
        mimeType: 'text/html',
      });
    });

    it.each([
      ['page.htm', 'html'],
      ['notebook.ipynb', 'notebook'],
      ['paper.pdf', 'pdf'],
      ['photo.png', 'image'],
      ['photo.jpeg', 'image'],
      ['photo.jpg', 'image'],
      ['diagram.svg', 'image'],
      ['photo.webp', 'image'],
      ['table.csv', 'file'],
      ['query.sql', 'file'],
      ['analysis.py', 'file'],
      ['notes.md', 'file'],
      ['data.json', 'file'],
      ['table.xlsx', 'document'],
      ['brief.docx', 'document'],
      ['deck.pptx', 'document'],
    ])('infers artifact kind for %s as %s', async (fileName, expectedKind) => {
      const result = await writeArtifact(
        p('reports', fileName),
        'artifact content',
      );

      expect(result.artifacts?.[0]).toMatchObject({
        title: fileName,
        kind: expectedKind,
        storage: 'workspace',
        workspacePath: `reports/${fileName}`,
      });
    });

    it('sets application/x-ipynb+json mimeType for notebooks', async () => {
      const result = await writeArtifact(
        p('notes', 'analysis.ipynb'),
        '{"cells":[]}',
      );

      expect(result.artifacts?.[0]).toMatchObject({
        kind: 'notebook',
        mimeType: 'application/x-ipynb+json',
      });
    });

    // 【補足】record_as_artifact: false（中間ファイル）を指定すると新規記録はされず、更新のみの扱いになること。
    it('only refreshes intermediate files when record_as_artifact is false', async () => {
      const result = await writeArtifact(p('alibaba.html'), html('Alibaba'), {
        record_as_artifact: false,
      });
      expect(result.llmContent).toMatch(CREATED);
      expectUpdateOnly(result, 'alibaba.html');
    });

    it('does not record intermediate files written under .qwen/tmp', async () => {
      const result = await writeArtifact(
        p('.qwen', 'tmp', 'alibaba.html'),
        html('Alibaba'),
      );
      expectNotRecorded(result, true);
    });

    it('does not record artifact-like files when artifact recording is disabled', async () => {
      mockConfigInternal.isRecordArtifactEnabled.mockReturnValue(false);
      const result = await run(p('reports', 'weather.html'), html('Weather'));
      expectNotRecorded(result, false);
    });

    // 【補足】ファイル名に HTML 属性のようなマークアップ（onerror=...）を含むものは、UI での XSS
    // （クロスサイトスクリプティング）を避けるため成果物として記録しない。
    it('does not record artifacts whose filename contains unsafe markup', async () => {
      const result = await writeArtifact(
        p('reports', 'chart onerror=alert(1).html'),
        html('XSS'),
      );
      expectNotRecorded(result, true);
    });

    it('does not record artifacts whose title exceeds 200 characters', async () => {
      const result = await writeArtifact(
        p('reports', 'a'.repeat(196) + '.html'),
        html('Long'),
      );
      expectNotRecorded(result, true);
    });

    it('does not record artifacts whose workspace path contains unsafe markup', async () => {
      fs.mkdirSync(p('Q&amp;A'), { recursive: true });
      const result = await writeArtifact(
        p('Q&amp;A', 'summary.html'),
        html('Summary'),
      );
      expectNotRecorded(result, true);
    });

    // 【補足】通常のソースファイル（.ts など）は新規の成果物にはならず、既存成果物の更新のみ行う。
    it('only refreshes ordinary source files that are already artifacts', async () => {
      const result = await writeArtifact(
        p('src', 'index.ts'),
        'export const value = 1;\n',
      );
      expectUpdateOnly(result, 'src/index.ts');
    });

    it('does not record files outside the workspace as artifacts', async () => {
      const result = await writeArtifact(
        path.join(tempDir, 'outside.html'),
        html('Outside'),
      );
      expectNotRecorded(result, false);
    });

    // 【補足】作業ディレクトリ（getTargetDir）がワークツリー（.qwen/worktrees/...）のとき、
    // workspacePath はワークツリー相対ではなくワークスペースルート相対になること。
    // テスト中だけ getTargetDir を差し替え、finally で元に戻す。
    it('records workspace-root-relative path inside a worktree', async () => {
      const worktreeDir = p('.qwen', 'worktrees', 'my-feature');
      fs.mkdirSync(worktreeDir, { recursive: true });
      const originalGetTargetDir = mockConfigInternal.getTargetDir;
      mockConfigInternal.getTargetDir = () => worktreeDir;
      try {
        const result = await writeArtifact(
          path.join(worktreeDir, 'report.html'),
          html('Report'),
        );

        expectRecordedHint(result, '.qwen/worktrees/my-feature/report.html');
        expect(result.artifacts?.[0]).toMatchObject({
          title: 'report.html',
          kind: 'html',
          storage: 'workspace',
          workspacePath: '.qwen/worktrees/my-feature/report.html',
          mimeType: 'text/html',
        });
      } finally {
        mockConfigInternal.getTargetDir = originalGetTargetDir;
      }
    });

    // trackEdit is best-effort: a FileHistoryService failure (disk full,
    // permissions, corrupted state) must never break the write_file tool.
    //
    // 日本語
    // trackEdit はベストエフォート: FileHistoryService の失敗（ディスクフル、権限、状態の破損）が
    // write_file ツールを壊してはならない。
    // 【補足】trackEdit は巻き戻し（undo/rewind）用に編集前の内容を退避する処理。
    it('completes the write even when trackEdit throws', async () => {
      const filePath = p('write_when_trackedit_fails.txt');
      const proposedContent = 'Content that survives trackEdit failure.';
      mockFileHistoryService.trackEdit.mockRejectedValueOnce(
        new Error('disk full'),
      );

      const result = await confirmAndRun(filePath, proposedContent);

      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      expect(result.llmContent).toMatch(CREATED);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(await readBack(filePath)).toBe(proposedContent);
    });

    // Pins the upstream-aligned ordering: trackEdit MUST run before the
    // pre-write checkPriorRead. Upstream `claude-code/src/tools/FileEditTool`:
    // "These awaits must stay OUTSIDE the critical section below — a yield
    // between the staleness check and writeTextContent lets concurrent edits
    // interleave." A multi-hundred-ms trackEdit between checkPriorRead and
    // writeTextFile widens the stat-then-write race window. Here trackEdit
    // mutates the file; only the correct order catches it (the broken order
    // checks pre-mutation stats, then silently clobbers the change).
    // Asserting `result.error` pins the invariant, not a call-order proxy, so
    // it survives refactors that shift the number of `cache.check` calls.
    //
    // 日本語
    // 上流（upstream）と揃えた順序を固定する: trackEdit は書き込み前の checkPriorRead より「前に」走らなければならない。
    // 上流 `claude-code/src/tools/FileEditTool` には「これらの await は下のクリティカルセクションの外に置くこと —
    // 鮮度チェックと writeTextContent の間に yield があると、並行する編集が割り込める」とある。
    // checkPriorRead と writeTextFile の間に数百 ms かかる trackEdit を挟むと、stat してから書く間の
    // 競合（race）の窓が広がる。ここでは trackEdit がファイルを変更する。正しい順序の場合だけそれを検出できる
    // （誤った順序だと変更前の stat をチェックし、その変更を黙って上書きしてしまう）。
    // 呼び出し順の代理指標ではなく `result.error` を検証することで不変条件そのものを固定しているので、
    // `cache.check` の呼び出し回数が変わるようなリファクタリングにも耐える。
    // 【補足】TOCTOU（Time Of Check To Time Of Use: 確認時点と使用時点のずれ）による上書き事故を防ぐための順序。
    it('backs up before the pre-write freshness check (TOCTOU ordering)', async () => {
      const initialContent = 'pre-existing content';
      const filePath = seeded('toctou_ordering.txt', initialContent);

      mockFileHistoryService.trackEdit.mockImplementation(async () => {
        // An external write landing while trackEdit copies the file. +5 s
        // is reliably "newer" under the cache's ~1 s macOS mtime granularity.
        //
        // 日本語
        // trackEdit がファイルをコピーしている最中に外部からの書き込みが入った状況。+5 秒にしておけば、
        // キャッシュが扱う macOS の約 1 秒の mtime 粒度でも確実に「より新しい」と判定される。
        const newTime = new Date(Date.now() + 5000);
        fs.utimesSync(filePath, newTime, newTime);
      });

      const result = await confirmAndRun(filePath, 'new content');

      // trackEdit fired, the pre-write check caught its mutation (proving
      // the order), and the file was rejected rather than overwritten.
      //
      // 日本語
      // trackEdit が実行され、書き込み前チェックがその変更を捕捉し（＝順序の証明）、
      // ファイルは上書きされずに拒否された。
      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(initialContent);
    });

    // 【補足】既存ファイル上書きの正常系: "Successfully overwrote file" と diff に新旧両方の内容が含まれること。
    it('should overwrite an existing file and return diff', async () => {
      const initialContent = 'Initial content for execute.';
      const proposedContent = 'Proposed overwrite for execute.';
      const filePath = seeded('execute_existing_file.txt', initialContent);

      const result = await confirmAndRun(filePath, proposedContent);

      expect(result.llmContent).toMatch(/Successfully overwrote file/);
      expect(await readBack(filePath)).toBe(proposedContent);
      const display = result.returnDisplay as FileDiff;
      expect(display.fileName).toBe('execute_existing_file.txt');
      expect(display.filePath).toBe(filePath);
      expect(display.fileDiff).toMatch(escapeRe(initialContent));
      expect(display.fileDiff).toMatch(escapeRe(proposedContent));
    });

    // 【補足】ACP（エディタ連携）経由のように、readTextFile が ENOENT を投げる「存在しないファイル」を
    // 新規作成として扱えること。writeTextFile に新規ファイル用のメタ情報（BOM なし、エンコーディング未指定）が渡ることも確認する。
    it('should treat metadata ENOENT as new file when readTextFile returned empty content', async () => {
      const filePath = p('execute_acp_like_missing_file.txt');
      const proposedContent = 'content from acp-like flow';
      const writeSpy = vi.spyOn(fsService, 'writeTextFile');
      // The file does not exist and readTextFile throws ENOENT.
      // （日本語）ファイルは存在せず、readTextFile は ENOENT を投げる。
      vi.spyOn(fsService, 'readTextFile').mockRejectedValueOnce(
        errno('File not found', 'ENOENT'),
      );

      const result = await run(filePath, proposedContent);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(CREATED);
      expect(writeSpy).toHaveBeenCalledWith(
        writeCall(filePath, proposedContent, newFileMeta(false)),
      );
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(proposedContent);
    });

    // 【補足】親ディレクトリが無ければ作成してから書き込むこと。
    it('should create directory if it does not exist', async () => {
      const dirPath = p('new_dir_for_write');
      const filePath = path.join(dirPath, 'file_in_new_dir.txt');
      const content = 'Content in new directory';

      await confirmAndRun(filePath, content);

      expect(fs.existsSync(dirPath)).toBe(true);
      expect(fs.statSync(dirPath).isDirectory()).toBe(true);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
    });

    // 【補足】modified_by_user: true（確認ダイアログでユーザーが内容を編集した）の場合だけ、
    // LLM 向けメッセージに「ユーザーが content を変更した」旨が含まれること。false / 未指定では含まれない。
    // モデルが自分の書いた内容と実際の内容の違いを認識できるようにするため。
    it('should include modification message when proposed content is modified', async () => {
      const result = await run(
        p('new_file_modified.txt'),
        'New file content modified by user',
        { modified_by_user: true },
      );
      expect(result.llmContent).toMatch(/User modified the `content`/);
    });

    it('should not include modification message when proposed content is not modified', async () => {
      const result = await run(
        p('new_file_unmodified.txt'),
        'New file content not modified',
        { modified_by_user: false },
      );
      expect(result.llmContent).not.toMatch(/User modified the `content`/);
    });

    it('should not include modification message when modified_by_user is not provided', async () => {
      const result = await run(
        p('new_file_unmodified.txt'),
        'New file content not modified',
      );
      expect(result.llmContent).not.toMatch(/User modified the `content`/);
    });

    // On Windows, unescapePath is a no-op and backslashes are path
    // separators, so shell-escaping behavior doesn't apply.
    //
    // 日本語
    // Windows では unescapePath は何もせず、バックスラッシュはパス区切りなので、シェルエスケープの挙動は当てはまらない。
    it.skipIf(process.platform === 'win32')(
      'should write to a file with spaces in its name when given an escaped path',
      async () => {
        const realPath = p('my spaced write.txt');
        const content = 'Written via escaped path.';

        const result = await confirmAndRun(
          p('my\\ spaced\\ write.txt'),
          content,
        );

        // Succeeds, creating the file at the unescaped (real) path.
        // （日本語）成功し、アンエスケープされた（実際の）パスにファイルが作られる。
        expect(result.llmContent).toMatch(/Successfully created and wrote/);
        expect(fs.existsSync(realPath)).toBe(true);
        expect(fs.readFileSync(realPath, 'utf8')).toBe(content);
      },
    );
  });

  describe('workspace boundary validation', () => {
    // 【補足】write_file はワークスペース外のパスも build() 時点では拒否しない（権限判定・確認ダイアログで扱う）。
    it('should validate paths are within workspace root', () => {
      const params = { file_path: p('file.txt'), content: 'test content' };
      expect(() => tool.build(params)).not.toThrow();
    });

    it('should allow paths outside workspace root (external path support)', () => {
      const invocation = build('/etc/passwd', 'test');
      expect(invocation).toBeDefined();
    });
  });

  describe('specific error types for write failures', () => {
    /** Makes the next writeTextFile reject with `error`, then writes. */
    // （日本語）次の writeTextFile 呼び出しを `error` で reject させてから書き込む。
    function runWithWriteError(filePath: string, error: unknown) {
      vi.spyOn(fsService, 'writeTextFile').mockRejectedValueOnce(error);
      return run(filePath, 'test content');
    }

    // 【補足】書き込み失敗時に、エラー種別と、LLM 向け・UI 向け両方のメッセージを検証するヘルパー。
    // 以下のテストで Node.js のエラーコード（EACCES / ENOSPC / EISDIR）がそれぞれ専用の ToolErrorType に
    // 変換されることを確認する。モデルが原因に応じて対処を変えられるようにするための分類。
    async function expectWriteFailure(
      filePath: string,
      error: unknown,
      type: ToolErrorType,
      message: string,
    ) {
      const result = await runWithWriteError(filePath, error);
      expect(result.error?.type).toBe(type);
      expect(result.llmContent).toContain(message);
      expect(result.returnDisplay).toContain(message);
    }

    it('should return PERMISSION_DENIED error when write fails with EACCES', async () => {
      const filePath = p('permission_denied_file.txt');
      await expectWriteFailure(
        filePath,
        errno('Permission denied', 'EACCES'),
        ToolErrorType.PERMISSION_DENIED,
        `Permission denied writing to file: ${filePath} (EACCES)`,
      );
    });

    it('should return NO_SPACE_LEFT error when write fails with ENOSPC', async () => {
      const filePath = p('no_space_file.txt');
      await expectWriteFailure(
        filePath,
        errno('No space left on device', 'ENOSPC'),
        ToolErrorType.NO_SPACE_LEFT,
        `No space left on device: ${filePath} (ENOSPC)`,
      );
    });

    it('should return TARGET_IS_DIRECTORY error when write fails with EISDIR', async () => {
      const dirPath = p('test_directory');
      // Pretend the directory doesn't exist to bypass validation.
      // （日本語）事前検証をすり抜けるため、ディレクトリが存在しないふりをする。
      const originalExistsSync = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation((target) =>
        target === dirPath ? false : originalExistsSync(target as string),
      );

      await expectWriteFailure(
        dirPath,
        errno('Is a directory', 'EISDIR'),
        ToolErrorType.TARGET_IS_DIRECTORY,
        `Target is a directory, not a file: ${dirPath} (EISDIR)`,
      );

      vi.spyOn(fs, 'existsSync').mockImplementation(originalExistsSync);
    });

    it('should return FILE_WRITE_FAILURE for generic write errors', async () => {
      // Ensure fs.existsSync is not mocked for this test
      // （日本語）このテストでは fs.existsSync がモックされていないことを保証する。
      vi.restoreAllMocks();
      await expectWriteFailure(
        p('generic_error_file.txt'),
        new Error('Generic write error'),
        ToolErrorType.FILE_WRITE_FAILURE,
        'Error writing to file: Generic write error',
      );
    });

    // 【補足】Node.js 以外のエラー（fetch 失敗など）では、cause のコードもメッセージに含めて原因を追えるようにする。
    it('should include cause details for non-Node write errors', async () => {
      vi.restoreAllMocks();
      const cause = errno('', 'ECONNREFUSED');
      await expectWriteFailure(
        p('write_error_with_cause.txt'),
        new TypeError('fetch failed', { cause }),
        ToolErrorType.FILE_WRITE_FAILURE,
        'Error writing to file: fetch failed (cause: ECONNREFUSED)',
      );
    });

    // 【補足】Error インスタンスでない素のオブジェクトが投げられても、"[object Object]" ではなく message を表示すること。
    it('should surface plain object write error messages without object stringification', async () => {
      vi.restoreAllMocks();
      const result = await runWithWriteError(p('plain_object_error_file.txt'), {
        message: 'Plain object write error',
      });

      expect(result.error?.type).toBe(ToolErrorType.FILE_WRITE_FAILURE);
      expect(result.llmContent).toContain(
        'Error writing to file: Plain object write error',
      );
      expect(result.llmContent).not.toContain('[object Object]');
    });
  });

  // 【補足】BOM（Byte Order Mark: UTF-8 ファイル先頭の EF BB BF）の維持に関するテスト（Issue #1672）。
  // 既存ファイルに BOM があれば上書き後も維持し、無ければ付けない。新規ファイルは設定（defaultFileEncoding）に従う。
  // Windows のエディタなどで BOM 付きファイルを使っている場合に、勝手に BOM を消して差分を出さないため。
  describe('BOM preservation (Issue #1672)', () => {
    /** Writes 'new content' and asserts writeTextFile received `_meta`. */
    // （日本語）'new content' を書き込み、writeTextFile が `_meta` を受け取ったことを検証する。
    async function expectWrittenWithMeta(filePath: string, _meta: object) {
      const writeSpy = vi.spyOn(fsService, 'writeTextFile');
      await run(filePath, 'new content');
      expect(writeSpy).toHaveBeenCalledWith(
        writeCall(filePath, 'new content', _meta),
      );
    }

    it('should preserve BOM when overwriting existing file with BOM', async () => {
      // U+FEFF is written as the UTF-8 BOM bytes EF BB BF.
      // （日本語）U+FEFF は UTF-8 の BOM バイト EF BB BF として書き込まれる。
      const filePath = seeded('bom_file.txt', '\ufefforiginal content');
      await expectWrittenWithMeta(filePath, utf8Meta(true));
    });

    it('should not add BOM when overwriting existing file without BOM', async () => {
      const filePath = seeded('no_bom_file.txt', 'original content');
      await expectWrittenWithMeta(filePath, utf8Meta(false));
    });

    it('should use default encoding for new files', async () => {
      // The default is utf-8, so no BOM.
      // （日本語）既定は utf-8 なので BOM なし。
      await expectWrittenWithMeta(p('new_file.txt'), newFileMeta(false));
    });

    it('should use BOM for new files when defaultFileEncoding is utf-8-bom', async () => {
      const originalGetDefaultFileEncoding =
        mockConfigInternal.getDefaultFileEncoding;
      mockConfigInternal.getDefaultFileEncoding = () => 'utf-8-bom';

      await expectWrittenWithMeta(p('new_file_bom.txt'), newFileMeta(true));

      mockConfigInternal.getDefaultFileEncoding =
        originalGetDefaultFileEncoding;
    });

    it('records a write into the FileReadCache', async () => {
      // Symmetric with EditTool's "records a write" test: ReadFile's
      // post-write guard must observe lastWriteAt and skip the
      // file_unchanged placeholder for files these tools just mutated.
      //
      // 日本語
      // EditTool の「書き込みを記録する」テストと対になるもの: ReadFile の書き込み後ガードは lastWriteAt を見て、
      // これらのツールが直前に変更したファイルに対しては file_unchanged プレースホルダを返さないようにする必要がある。
      // 【補足】file_unchanged プレースホルダ: 同じファイルを再読み込みしたとき「変更なし」とだけ返してトークンを節約する仕組み。
      fileReadCache.clear();
      const filePath = p('cache-marker.txt');

      const result = await run(filePath, 'fresh bytes');
      expect(result.error).toBeUndefined();

      const status = fileReadCache.check(fs.statSync(filePath));
      expect(status.state).toBe('fresh');
      if (status.state === 'fresh') {
        expect(status.entry.lastWriteAt).toBeDefined();
      }
    });
  });

  // Same as edit.test's wiring guard: the WriteFileTool feeds the
  // commit-attribution singleton on success. recordEdit distinguishes a
  // true file creation (`null` old content) from overwriting an existing
  // empty file (`''` old content); these tests pin both shapes so the
  // distinction can't drift silently.
  //
  // 日本語
  // edit.test の配線ガードと同じ: WriteFileTool は成功時にコミット帰属（commit-attribution）のシングルトンへ情報を渡す。
  // recordEdit は、本当のファイル新規作成（旧内容が `null`）と、既存の空ファイルの上書き（旧内容が `''`）を区別する。
  // これらのテストで両方の形を固定し、その区別が気づかれないまま崩れないようにする。
  // 【補足】コミット帰属は AI と人間の文字単位の貢献比率をファイルごとに追跡し、コミット時に git notes として
  // 保存する仕組み（packages/core/src/services/commitAttribution.ts）。
  describe('commit-attribution wiring', () => {
    beforeEach(() => {
      CommitAttributionService.resetInstance();
    });

    const attributionFor = (filePath: string) =>
      CommitAttributionService.getInstance().getFileAttribution(filePath);

    it('records AI-originated writes in the attribution service', async () => {
      const filePath = p('attr_write.txt');
      await run(filePath, 'fresh content');

      const attribution = attributionFor(filePath);
      expect(attribution).toBeDefined();
      expect(attribution!.aiContribution).toBeGreaterThan(0);
      // A truly new file is flagged so later deletions in the session can
      // be reconciled.
      //
      // 日本語
      // 真に新規のファイルは印を付けておき、セッション中に後で削除された場合に整合を取れるようにする。
      expect(attribution!.aiCreated).toBe(true);

      fs.unlinkSync(filePath);
    });

    // 【補足】ユーザーが内容を編集した（modified_by_user）書き込みは AI の寄与として記録しない。
    it('skips attribution when modified_by_user', async () => {
      const filePath = p('attr_skip.txt');
      await run(filePath, 'human-edited', { modified_by_user: true });

      expect(attributionFor(filePath)).toBeUndefined();

      fs.unlinkSync(filePath);
    });

    it('marks aiCreated=false when overwriting an existing empty file', async () => {
      // Overwriting an empty existing file must NOT count as a creation,
      // even though both old contents are length-0. The seeded read
      // satisfies prior-read enforcement (origin/main #3774).
      //
      // 日本語
      // 空の既存ファイルの上書きは、旧内容がどちらも長さ 0 であっても「新規作成」と数えてはならない。
      // seeded による読み取り記録は、事前読み取りの強制（origin/main #3774）を満たすためのもの。
      const filePath = seeded('attr_existing_empty.txt', '');
      await run(filePath, 'overwrite content');

      const attribution = attributionFor(filePath);
      expect(attribution).toBeDefined();
      expect(attribution!.aiCreated).toBe(false);

      fs.unlinkSync(filePath);
    });
  });

  // 【補足】事前読み取りの強制（prior-read enforcement）のテスト群。
  // 目的: モデルが一度も読んでいない、または読んだ後に外部で変更された既存ファイルを、盲目的に上書きさせないこと。
  // FileReadCache（packages/core/src/services/fileReadCache.ts）に記録された読み取り時の stat と、
  // 書き込み直前の stat を比較して判定する。主なエラー種別:
  // - EDIT_REQUIRES_PRIOR_READ: 読んでいない（または非キャッシュ対象として読んだ）
  // - FILE_CHANGED_SINCE_READ: 読んだ後に変更された（mtime / サイズのずれ）
  // - PRIOR_READ_VERIFICATION_FAILED: 読んだかどうかを検証できない（inode 0、stat 失敗など）
  describe('prior-read enforcement', () => {
    it('rejects a write that would overwrite an unread existing file', async () => {
      // No seedPriorRead: the model has not Read this file in the session.
      // （日本語）seedPriorRead なし: モデルはこのセッションでこのファイルを読んでいない。
      const filePath = unread('enforce-overwrite.txt', 'untouched bytes');
      // Enforcement must run *before* any I/O against the file's contents
      // (see the L4 review comment).
      //
      // 日本語
      // 強制チェックは、ファイル内容に対するいかなる I/O よりも「前に」走らなければならない（L4 のレビューコメント参照）。
      const readSpy = vi.spyOn(fsService, 'readTextFile');

      const result = await run(filePath, 'clobber attempt');

      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      expect(result.error?.message).toMatch(
        /has not been read in this session/,
      );
      // The file keeps its content and was never slurped into memory.
      // （日本語）ファイルは内容を保ち、メモリに読み込まれることもなかった。
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('untouched bytes');
      expect(readSpy).not.toHaveBeenCalled();

      readSpy.mockRestore();
    });

    it('rejects an overwrite terminally when the filesystem reports ino 0', async () => {
      // As in the EditTool case: `ino: 0` means the cache cannot prove which
      // file was read, and re-reading cannot change that, so the rejection
      // must be terminal rather than an instruction to re-read.
      //
      // 日本語
      // EditTool のケースと同様: `ino: 0` はキャッシュがどのファイルを読んだのか証明できないことを意味し、
      // 再読み込みしてもそれは変わらないので、「読み直せ」という指示ではなく終端的な（打ち切りの）拒否でなければならない。
      // 【補足】一部のファイルシステム（ネットワーク FS など）では inode 番号が 0 になることがある。
      // fs.promises.stat を spyOn して対象ファイルの ino だけ 0 に書き換えている。
      const filePath = seeded('enforce-zero-inode.txt', 'untouched bytes');
      const nativeStat = fs.promises.stat;
      const stat = vi
        .spyOn(fs.promises, 'stat')
        .mockImplementation(async (target: fs.PathLike) => {
          const stats = await nativeStat(target);
          if (target === filePath) {
            Object.defineProperty(stats, 'ino', { value: 0 });
          }
          return stats;
        });

      try {
        const result = await run(filePath, 'clobber attempt');

        expect(result.error?.type).toBe(
          ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
        );
        expect(result.error?.message).toMatch(/does not provide a verifiable/);
        expect(result.error?.message).toMatch(/overwrite this file/);
        expect(result.error?.message).not.toMatch(/Re-read it with/);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('untouched bytes');
      } finally {
        stat.mockRestore();
      }
    });

    it('allows a write after a ranged (offset/limit) read', async () => {
      // Aligns WriteFile with EditTool and Claude Code's `readFileState`:
      // any prior read clears enforcement. Requiring a full read for
      // overwrite deadlocked files larger than the truncate-tool-output
      // limit, where read_file without offset/limit still truncates and the
      // "fully read" precondition was unsatisfiable (issue #3945). The
      // mtime/size drift check distinguishes "model has seen current bytes"
      // from "older bytes", identically for Edit and WriteFile.
      //
      // 日本語
      // WriteFile を EditTool や Claude Code の `readFileState` と揃える: どんな形でも事前に読んでいれば強制は解除される。
      // 上書きに全体読み取りを要求すると、truncate-tool-output の上限より大きなファイルでデッドロックしていた。
      // そうしたファイルでは offset/limit なしの read_file でも切り詰められ、「全体を読んだ」という前提条件を
      // 満たせなかったため（issue #3945）。mtime/サイズのずれのチェックが「モデルは現在のバイト列を見た」と
      // 「古いバイト列を見た」を区別し、その扱いは Edit と WriteFile で同一。
      const filePath = seeded('enforce-ranged.txt', 'unchanged', {
        full: false,
        cacheable: true,
      });

      const result = await run(filePath, 'clobber');
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('clobber');
    });

    it('allows a write after a truncated full read (issue #3945 deadlock fix)', async () => {
      // Pre-fix, read_file without offset/limit past the truncate-tool-output
      // limit recorded `lastReadWasFull: false` (the model saw only the
      // head), WriteFile's `requireFullRead: true` rejected the overwrite
      // ("only been partially read … re-read without offset / limit /
      // pages"), and a re-read truncated again: deadlock. With it dropped
      // (aligning with Claude Code) the truncated read clears enforcement;
      // the mtime/size drift check still separates current from older bytes.
      // This seeds the cache directly: mockConfig lacks the ReadFileTool
      // wiring (getFileService, getTruncateToolOutputLines/Threshold,
      // getContentGeneratorConfig). read-file.test.ts "records truncated full
      // reads with lastReadCacheable=true (issue #3964)" covers the side that
      // produces `{ full: false, cacheable: true }`; a cache-entry schema
      // change must update both halves to keep the guarantee end-to-end.
      //
      // 日本語
      // 修正前は、truncate-tool-output の上限を超えるファイルを offset/limit なしで read_file すると
      // `lastReadWasFull: false` が記録され（モデルは先頭しか見ていない）、WriteFile の `requireFullRead: true` が
      // 上書きを拒否し（「部分的にしか読まれていない … offset / limit / pages なしで読み直せ」）、
      // 読み直しても再び切り詰められる、というデッドロックになっていた。この要件を外したことで（Claude Code と揃えて）
      // 切り詰められた読み取りでも強制は解除される。現在と古いバイト列の区別は引き続き mtime/サイズのずれで行う。
      // ここではキャッシュに直接記録している: mockConfig には ReadFileTool の配線
      // （getFileService, getTruncateToolOutputLines/Threshold, getContentGeneratorConfig）が無いため。
      // read-file.test.ts の「records truncated full reads with lastReadCacheable=true (issue #3964)」が
      // `{ full: false, cacheable: true }` を生成する側をカバーしている。キャッシュエントリのスキーマを変える場合は、
      // 端から端まで保証を保つために両方を更新すること。
      const filePath = seeded('enforce-truncated-full.txt', 'unchanged', {
        // What a truncated full read records
        // (read-file.ts: `full: isFullRead && !result.isTruncated`).
        // （日本語）切り詰められた全体読み取りが記録する値
        // （read-file.ts: `full: isFullRead && !result.isTruncated`）。
        full: false,
        cacheable: true,
      });

      const result = await run(filePath, 'rewritten');
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('rewritten');
    });

    // 【補足】非キャッシュ対象（バイナリ等）として読まれたファイルは、読んだことにならず上書きを拒否する。
    // エラーメッセージで notebook_edit など代替手段を案内すること、動詞が "edit" ではなく "overwrite" であることを確認する。
    it('rejects a write when the previous read was non-cacheable', async () => {
      const filePath = seeded('enforce-noncacheable.txt', 'pretend binary', {
        full: true,
        cacheable: false,
      });

      const result = await run(filePath, 'clobber');
      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      expect(result.error?.message).toContain('notebook_edit');
      // The dead-end guidance's verb must fit overwrite (WriteFile), not
      // "edit".
      // （日本語）行き止まりの案内の動詞は「edit」ではなく、上書き（WriteFile）に合うものでなければならない。
      expect(result.error?.message).toMatch(/if you need to overwrite it\./);

      fs.unlinkSync(filePath);
    });

    it('confirmation falls back to a new-file diff when the file disappears mid-flight', async () => {
      // isFilefileExists() saw the file, then an external process deleted
      // it before getConfirmationDetails' readTextFile. Pre-fix the ENOENT
      // collapsed the confirmation into UNHANDLED_EXCEPTION; the catch now
      // falls back to fileExists=false so the user sees a new-file diff.
      //
      // 日本語
      // isFilefileExists() はファイルを確認したが、getConfirmationDetails の readTextFile より前に外部プロセスが
      // 削除した。修正前はその ENOENT によって確認処理が UNHANDLED_EXCEPTION に潰れていた。
      // 現在は catch で fileExists=false にフォールバックし、ユーザーには新規ファイルとしての diff が表示される。
      const filePath = seeded('enforce-disappear.txt', 'will disappear');
      const readSpy = vi
        .spyOn(fsService, 'readTextFile')
        .mockRejectedValueOnce(errno('ENOENT', 'ENOENT'));

      const confirmation = await build(
        filePath,
        'new content',
      ).getConfirmationDetails(abortSignal);
      // A confirmation diff (not a throw) proposing the new content.
      // （日本語）throw ではなく、新しい内容を提案する確認用 diff であること。
      expect(confirmation).toEqual(
        expect.objectContaining({
          type: 'edit',
          newContent: 'new content',
        }),
      );

      readSpy.mockRestore();
    });

    // 【補足】読んでいない既存ファイルに対しては、確認ダイアログで diff を見せる前に拒否すること
    // （ユーザーに承認させても結局書き込めないため）。
    it('rejects confirmation requests on an unread existing file before showing a diff', async () => {
      const filePath = unread('enforce-confirm.txt', 'unread current bytes');
      const invocation = build(filePath, 'replacement content');
      await expect(
        invocation.getConfirmationDetails(abortSignal),
      ).rejects.toThrow(/has not been read in this session/);

      fs.unlinkSync(filePath);
    });

    it('attaches a structured ToolErrorType when getConfirmationDetails rejects', async () => {
      // The thrown error must carry `errorType` so the scheduler surfaces
      // EDIT_REQUIRES_PRIOR_READ instead of UNHANDLED_EXCEPTION on
      // approval-required flows.
      //
      // 日本語
      // 投げられたエラーは `errorType` を持たなければならない。そうすれば、承認が必要なフローでもスケジューラが
      // UNHANDLED_EXCEPTION ではなく EDIT_REQUIRES_PRIOR_READ を表に出せる。
      const filePath = unread(
        'enforce-confirm-type.txt',
        'unread current bytes',
      );
      const invocation = build(filePath, 'replacement content');
      let caught: unknown;
      try {
        await invocation.getConfirmationDetails(abortSignal);
      } catch (err) {
        caught = err;
      }
      expect((caught as { errorType?: string })?.errorType).toBe(
        ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      );
      fs.unlinkSync(filePath);
    });

    it('rejects a write with a stat failure other than ENOENT (fail-closed)', async () => {
      // checkPriorRead must NOT default to ok:true when stat fails for
      // reasons other than a disappearance race (EACCES, EBUSY, NFS hiccup,
      // ...): that reopens the blind-write path on transient metadata errors.
      //
      // 日本語
      // ENOENT（消えた競合）以外の理由で stat が失敗したとき（EACCES、EBUSY、NFS の一時的な不調など）、
      // checkPriorRead は ok:true を既定にしてはならない。そうすると一時的なメタデータエラーで盲目的な書き込みの経路が再び開いてしまう。
      // 【補足】fail-closed: 判定できないときは安全側（拒否）に倒す設計。
      const filePath = unread('enforce-stat-fail.txt', 'untouched');
      const statSpy = vi
        .spyOn(fs.promises, 'stat')
        .mockRejectedValueOnce(errno('EACCES', 'EACCES'));

      const result = await run(filePath, 'clobber');
      // A distinct code: the model may have read the file, we just cannot
      // verify it; EDIT_REQUIRES_PRIOR_READ would imply "definitely not read".
      //
      // 日本語
      // 別のエラーコードにする: モデルはファイルを読んだかもしれないが、それを検証できないだけ。
      // EDIT_REQUIRES_PRIOR_READ だと「確実に読んでいない」という意味になってしまう。
      expect(result.error?.type).toBe(
        ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      );
      expect(result.error?.message).toMatch(/Could not stat .*\(EACCES\)/);
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('untouched');

      statSpy.mockRestore();
    });

    // 【補足】読んだ後に内容・サイズ・mtime を変更すると FILE_CHANGED_SINCE_READ で拒否され、変更後の内容が守られること。
    it('rejects a write when the file has been modified since the last read', async () => {
      const filePath = seeded('enforce-stale.txt', 'one');
      fs.writeFileSync(filePath, 'two with more bytes', 'utf-8');
      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(filePath, future, future);

      const result = await run(filePath, 'clobber the stale file');

      expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      expect(result.error?.message).toMatch(/has been modified since/);
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('two with more bytes');
    });

    it('exempts new-file creation from prior-read enforcement', async () => {
      // The file does not exist; the model has nothing to read first.
      // （日本語）ファイルは存在しないので、モデルが先に読むべきものは無い。
      const filePath = p('enforce-new.txt');
      const result = await run(filePath, 'fresh content');

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('fresh content');
    });

    // 【補足】設定で読み取りキャッシュを無効にした場合（getFileReadCacheDisabled: true）は強制チェック自体を行わない。
    it('bypasses enforcement entirely when fileReadCacheDisabled is true', async () => {
      const filePath = unread('enforce-bypass.txt', 'untouched');
      const original = mockConfigInternal.getFileReadCacheDisabled;
      mockConfigInternal.getFileReadCacheDisabled = () => true;

      try {
        const result = await run(filePath, 'clobbered');
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('clobbered');
      } finally {
        mockConfigInternal.getFileReadCacheDisabled = original;
      }
    });
  });
});

// 【補足】成果物メタデータ生成（buildWorkspaceArtifactMetadata）の安全ガードを直接テストする describe。
// シンボリックリンクは実体（realpath）で判定すること、ワークスペース外を指すリンクの除外、
// パス長・制御文字・マークアップを含むパスの除外などを確認する。
describe('workspace artifact metadata guard', () => {
  beforeEach(() => {
    mockConfigInternal.isRecordArtifactEnabled.mockReturnValue(true);
  });

  /** Links root/`linkName` to data/payload.csv; identity follows the target. */
  // （日本語）root/`linkName` を data/payload.csv へのリンクにする。識別情報（タイトル・種別・パス）はリンク先に従う。
  function expectTargetIdentity(linkName: string) {
    fs.mkdirSync(p('data'), { recursive: true });
    const target = p('data', 'payload.csv');
    const link = p(linkName);
    fs.writeFileSync(target, 'a,b\n');
    fs.symlinkSync(target, link);
    try {
      expect(buildWorkspaceArtifactMetadata(mockConfig, link)).toMatchObject({
        title: 'payload.csv',
        kind: 'file',
        workspacePath: 'data/payload.csv',
      });
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(p('data'), { recursive: true, force: true });
    }
  }

  // Pins the delegation: buildRecordArtifactReminder must agree with
  // buildWorkspaceArtifactMetadata. A reminder that computed the path
  // independently (without the safety guard) would still hint for this
  // markup-bearing filename while the artifact is correctly skipped,
  // reintroducing the false "automatically recorded" claim.
  //
  // 日本語
  // 委譲関係を固定する: buildRecordArtifactReminder は buildWorkspaceArtifactMetadata と結果が一致しなければならない。
  // リマインダーが（安全ガードなしで）独自にパスを計算していると、このマークアップ入りファイル名に対して
  // 成果物は正しくスキップされるのにヒントは出てしまい、誤った「自動的に記録された」という主張が復活してしまう。
  it('keeps the reminder and the artifact in lockstep when the guard rejects', () => {
    const rejected = path.resolve(
      rootDir,
      'reports',
      'chart onerror=alert(1).html',
    );
    expect(buildWorkspaceArtifactMetadata(mockConfig, rejected)).toBeNull();
    expect(buildRecordArtifactReminder(mockConfig, rejected)).toBeNull();
  });

  it('skips artifacts whose workspace path exceeds the store limit', () => {
    // A short filename in a deep directory: the workspace path passes the
    // 500-char store limit while the title stays well under its own, so
    // this exercises the path-length clause on its own.
    //
    // 日本語
    // 深いディレクトリ内の短いファイル名: ワークスペースパスは 500 文字の保存上限を超えるが、タイトルは自身の上限を
    // 十分下回るので、パス長の条件だけを単独で検証できる。
    const filePath = path.resolve(rootDir, 'a'.repeat(510), 'x.html');
    expect(buildWorkspaceArtifactMetadata(mockConfig, filePath)).toBeNull();
  });

  it('derives auto-record identity from the realpath target', () => {
    expectTargetIdentity('report.csv');
  });

  it('infers kind from the realpath target, not the link name', () => {
    expectTargetIdentity('preview.png');
  });

  // 【補足】リンク名は .csv でも、実体が許可リストにない種別（.bin）なら自動記録しない（拡張子偽装対策）。
  it('skips auto-record when the realpath target is not a whitelisted kind', () => {
    const target = p('dropped.bin');
    const link = p('report.csv');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(target, 'bin');
    fs.symlinkSync(target, link);
    try {
      expect(buildWorkspaceArtifactMetadata(mockConfig, link)).toBeNull();
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(target, { force: true });
    }
  });

  // 【補足】ワークスペース内のディレクトリ名でも、実体がワークスペース外（symlink 経由）なら自動記録しない。
  it('does not auto-record a file whose realpath is outside the workspace', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'write-file-out-'));
    const linkDir = p('output');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.symlinkSync(outside, linkDir);
    const filePath = path.join(linkDir, 'report.csv');
    fs.writeFileSync(filePath, 'a,b\n');
    try {
      expect(buildWorkspaceArtifactMetadata(mockConfig, filePath)).toBeNull();
    } finally {
      fs.rmSync(linkDir, { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('skips artifacts whose workspace path contains a control character', () => {
    // The control character sits in a directory segment, not the basename:
    // the title is path.basename(filePath), so a control character in the
    // title would also appear in the path and could not prove the path-side
    // check on its own.
    //
    // 日本語
    // 制御文字はベース名ではなくディレクトリ部分に置く: タイトルは path.basename(filePath) なので、
    // タイトルに制御文字があればパスにも現れてしまい、パス側のチェックを単独で証明できない。
    const filePath = path.resolve(rootDir, 'reports\u000b', 'chart.html');
    expect(buildWorkspaceArtifactMetadata(mockConfig, filePath)).toBeNull();
  });
});

// 【補足】autofix テスト用ヘルパー: PR #3 の自動修正をセッション 's-write' に許可し（grantUnattendedFixes）、
// 監視の確認・タスクを記録したうえでバックグラウンド修正を `worktree` で開き、`agentId` をその修正エージェントとして紐付ける。
// 実装は packages/core/src/tools/autofix-pr-grants.ts。
async function openFixAt(worktree: string, agentId: string) {
  grantUnattendedFixes('s-write', {
    pr: 3,
    worktree: canonicalWorktreePath(worktree),
    check: async () => true,
    open: async () => ({ task: 't' }),
    close: async () => {},
  });
  recordConfirmedWatch('s-write', {
    pr: 3,
    repo: 'o/r',
    host: null,
    targetDir: path.dirname(worktree),
    preparedAt: null,
    worktree: canonicalWorktreePath(worktree),
    authorCanPush: true,
  });
  recordWatchTask('s-write', 3, { task: 't', reply: true, instructions: '' });
  const fix = await openBackgroundFix(
    's-write',
    worktree,
    new AbortController().signal,
  );
  // The fix agent started `${agentId}-child`.
  // （日本語）修正エージェントは `${agentId}-child` を起動した（その子エージェントも身内とみなす判定関数を渡す）。
  fix.attach(
    agentId,
    () => {},
    (id) => id === `${agentId}-child`,
  );
  return fix;
}
