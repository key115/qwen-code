/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: edit.ts の EditTool（ファイル内の文字列を完全一致で置換する Edit ツール）のテスト。
// Edit はモデルがコードを書き換える中心的なツールで、安全のために次の性質を持つ。それぞれをここで検証する:
// 1. 「先に Read したファイルだけ編集できる」: utils/fileStateCache.ts の fileReadState に
//    Read 時の内容と mtime（更新時刻）を記録し、それと照合して未読・古い（stale）状態の編集を拒否する。
// 2. 条件付きの回復（recovery）: 未読や外部変更があっても、Read が確認なしで許可される状況で、
//    old_string が一意に完全一致するなら編集を通す（その際 contentNotInModelContext を立てる）。
// 3. cwd（Bash で cd した後の作業ディレクトリ）基準の相対パス解決、BOM・CRLF・文字コードの保持、
//    同一ファイルへの同時編集の直列化、プランモード時の書き込み先制限など。
// テストは一時ディレクトリ上の実ファイルで行い、Config は必要なメソッドだけを持つモックを使う。
/* eslint-disable @typescript-eslint/no-explicit-any */

import { constrainAgentPermissions } from '../permissions/agent-tool-constraints.js';
import { WriteFileTool } from './write-file.js';
import { recordShellFileReads } from './shell.js';
import {
  createPermissionManager,
  emptyPermissionRules,
} from '../test-utils/config.js';
import { PermissionModes } from '../permissions/manager/decision/index.js';
import type { ToolUseContext } from './tool-types.js';
import {
  createToolFileStateCache,
  getFileStateResult,
} from '../utils/fileStateCache.js';
// 【補足】Read / Edit / Write が共有する「どのファイルをどの内容・時刻で読んだか」のキャッシュ。
// 全テストで 1 つを共有し、beforeEach / afterEach で clear() してテスト間の干渉を防ぐ。
const fileReadState = createToolFileStateCache();
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  EditTool,
  type EditToolParams,
  applyReplacement,
  calculateReplacement,
} from './edit.js';
import { type FileDiff } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import path from 'node:path';
import { isSubpath } from '../utils/paths.js';
import fs from 'node:fs';
import os from 'node:os';
import type { Config } from '../config/config.js';
import {
  initializeShellSession,
  runWithShellSession,
  runWithCwdOverride,
  setCwd,
} from '../utils/Shell.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { setTestSessionPermission } from '../test-utils/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { ReadFileTool } from './read-file.js';
import { notTextWriteRefusal } from '../utils/fileWriteUtils.js';
import type { PermissionRules } from '../permissions/manager/decision/index.js';

// 【補足】編集したファイルのパスに応じて追加コンテキスト（ディレクトリ固有の指示ファイルや条件付きスキル）を
// 読み込む JIT（Just-In-Time）処理をモックし、テストがその副作用に左右されないようにする。
vi.mock('./jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
  discoverJitContext: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】「このファイルを content の内容で全体 Read 済み」という状態をキャッシュに直接書き込むヘルパー。
// 実際に ReadFileTool を実行せずに「Read 済み」の前提を作るために使う。
// timestamp には現在のファイルの mtime（ミリ秒、整数化）を入れ、offset/limit 未指定＝ファイル全体を読んだ扱いにする。
function seedFileStateCache(filePath: string, content: string): void {
  const fileStat = fs.statSync(filePath);
  fileReadState.set(filePath, {
    content,
    timestamp: Math.floor(fileStat.mtimeMs),
    offset: undefined,
    limit: undefined,
  });
}

describe('EditTool', () => {
  let tool: EditTool;
  let tempDir: string;
  let rootDir: string;
  let memoryDir: string;
  let mockConfig: Config;
  let fileSystemService: StandardFileSystemService;

  // 【補足】各テストの準備:
  // 1. 一時ディレクトリ配下にワークスペース root と、自動メモリ（memory）用ディレクトリを作る。
  // 2. 実ファイルを読み書きする StandardFileSystemService を使う。
  // 3. Config のモックを作る。isPathAllowed / validatePathAccess は本物に近いロジック
  //    （ワークスペース内かプロジェクト一時ディレクトリ内なら許可）を再現している。
  // 4. initializeShellSession で Bash セッションの cwd を root に初期化する（相対パス解決の基準になる）。
  beforeEach(() => {
    vi.restoreAllMocks();
    fileReadState.clear();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-tool-test-'));
    rootDir = path.join(tempDir, 'root');
    memoryDir = path.join(tempDir, '.qwen', 'projects', 'test', 'memory');
    fs.mkdirSync(rootDir);
    fs.mkdirSync(memoryDir, { recursive: true });

    fileSystemService = new StandardFileSystemService();

    mockConfig = {
      fileReadState,
      getTargetDir: () => rootDir,
      getPermissionMode: vi.fn(() => 'default'),
      setPermissionMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => fileSystemService,
      getApiKey: () => 'test-api-key',
      getModel: () => 'test-model',
      getDebugMode: () => false,
      getQuestion: () => undefined,
              getMcpServerCommand: () => undefined,
      getMcpServers: () => undefined,
      getUserAgent: () => 'test-agent',
      getUserMemory: () => '',
      getMemoryMdFileCount: () => 0,
      getToolRegistry: () => ({}) as any,
      isInteractive: () => false,
      getHookSystem: () => undefined,
      isPlanMode: vi.fn(() => false),
      isAutoMemoryUserScopeEnabled: vi.fn(() => false),
      isAutoMemoryEnabled: vi.fn(() => false),
      validateSettingsContent: vi.fn(() => null),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
        getPlansDir: vi.fn().mockReturnValue('/tmp/plans'),
        getProjectMemoryTempDir: vi.fn().mockReturnValue(memoryDir),
      },
      isPathAllowed(this: Config, absolutePath: string): boolean {
        const workspaceContext = this.getWorkspaceContext();
        if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        return isSubpath(path.resolve(projectTempDir), absolutePath);
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
    } as unknown as Config;

    initializeShellSession(mockConfig, rootDir);
    tool = new EditTool(mockConfig);
  });

  // 【補足】cd 後の cwd（root/sub）で相対パス same.txt を Read → Edit すると、build() 時点の cwd で
  // パスが確定し（toolLocations が child 側）、その後 cwd が root に戻っても child 側だけが編集されることを確認する。
  it('edits the file under the effective cwd after cd without touching its root namesake', async () => {
    const child = path.join(fs.realpathSync(rootDir), 'sub');
    fs.mkdirSync(child);
    const childFile = path.join(child, 'same.txt');
    const rootFile = path.join(rootDir, 'same.txt');
    fs.writeFileSync(childFile, 'old child');
    fs.writeFileSync(rootFile, 'old root');
    runWithShellSession(mockConfig, () => setCwd(child));
    const read = await new ReadFileTool(mockConfig)
      .build({ file_path: 'same.txt' })
      .execute(new AbortController().signal);
    expect(read.error).toBeUndefined();
    const invocation = tool.build({
      file_path: 'same.txt',
      old_string: 'old child',
      new_string: 'new child',
    });
    expect(invocation.toolLocations()[0].path).toBe(childFile);
    runWithShellSession(mockConfig, () => setCwd(rootDir));
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(childFile, 'utf8')).toBe('new child');
    expect(fs.readFileSync(rootFile, 'utf8')).toBe('old root');
  });

  // 【補足】runWithCwdOverride でサブエージェント等の独立した cwd を与えた場合、その cwd 基準でパスが解決される。
  // override の外では通常どおり root 基準になる。
  it('resolves edits against an isolated agent cwd', () => {
    const child = path.join(rootDir, 'agent');
    const params = { file_path: 'new.txt', old_string: '', new_string: 'new' };
    const invocation = runWithCwdOverride(child, () =>
      tool.build({ ...params }),
    );
    expect(invocation.toolLocations()[0].path).toBe(
      path.join(child, 'new.txt'),
    );
    expect(tool.build(params).toolLocations()[0].path).toBe(
      path.join(rootDir, 'new.txt'),
    );
  });

  // 【補足】executeWithContext() に渡すツール実行文脈（ToolUseContext）を作るヘルパー。
  // 実物の権限マネージャー（rules で allow/deny/ask を指定）と、Read ツールが存在する toolRegistry を持つ
  // エージェント文脈を用意する。Object.create(mockConfig) で Config を継承したオブジェクトに上書きしている。
  // modelKey はモデルの識別子で、回復処理がモデルに依存しないことの確認に使う。
  function recoveryContext(
    rules = emptyPermissionRules(),
    modelKey = 'model-a',
  ): ToolUseContext {
    const permission = createPermissionManager({
      cwd: rootDir,
      rules,
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    return {
      signal: new AbortController().signal,
      fileReadState,
      modelKey,
      agentLoopContext: Object.assign(Object.create(mockConfig), {
        permission,
        toolRegistry: { getTool: () => ({}) },
      }),
    };
  }
  // 【補足】Read 済み（有効な記録あり）のファイルは、独自の権限チェッカー（toolCheckerMap の check）を
  // 呼ばずに編集できる。ただし Read の明示的な deny ルールがあれば編集はエラーになる（denied=true の場合）。
  it.each([false, true])(
    'keeps valid reads with a custom checker while enforcing explicit deny (%s)',
    async (denied) => {
      const file = path.join(rootDir, 'custom-check.txt');
      fs.writeFileSync(file, 'old');
      seedFileStateCache(file, 'old');
      const ctx = recoveryContext({
        allow: {},
        ask: {},
        deny: denied ? { userSettings: ['Read'] } : {},
      });
      const check = vi.fn(() => ({ kind: 'allow' as const }));
      Object.defineProperty(ctx.agentLoopContext, 'checkPermissionOptions', {
        value: () => ({ toolCheckerMap: new Map([['Read', { check }]]) }),
      });
      const result = await tool.build({
        file_path: file,
        old_string: 'old',
        new_string: 'new',
      }).executeWithContext!(ctx);
      expect(Boolean(result.error)).toBe(denied);
      expect(fs.readFileSync(file, 'utf8')).toBe(denied ? 'old' : 'new');
      expect(check).not.toHaveBeenCalled();
    },
  );

  // 【補足】未読ファイルでも、Read が確認なしで許可され old_string が一意に一致するなら編集を通す（回復）。
  // ただしモデルはファイル全体を見たわけではないので、contentNotInModelContext: true を記録する。
  // モデル名に依存しない挙動であることを 2 種類のモデル名で確認する。
  it.each(['model-a', 'arbitrary-vendor-model'])(
    'recovers an unread exact edit for %s without claiming the entire file was seen',
    async (model) => {
      const file = path.join(rootDir, 'recover.txt');
      fs.writeFileSync(file, 'old\nuntouched');
      const result = await tool.build({
        file_path: file,
        old_string: 'old',
        new_string: 'new',
      }).executeWithContext!(recoveryContext(undefined, model));
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe('new\nuntouched');
      expect(fileReadState.get(file)?.contentNotInModelContext).toBe(true);
    },
  );
  // 【補足】編集履歴の記録（fileHistory.trackEdit、非同期）の最中に外部でファイルが変更された場合、
  // 置換を再計算し、外部の無関係な変更（2 行目 'external'）を上書きせずに残すことを確認する。
  // utimesSync で mtime を未来にずらし、「Read 後に変更された」状態を作っている。
  it('recalculates after history preparation and preserves unrelated external changes', async () => {
    const file = path.join(rootDir, 'race.txt');
    fs.writeFileSync(file, 'old\noriginal');
    seedFileStateCache(file, 'old\noriginal');
    const ctx: ToolUseContext = {
      ...recoveryContext(),
      messageId: 'message',
      fileHistory: {
        trackEdit: async () => {
          fs.writeFileSync(file, 'old\nexternal');
          fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
        },
      } as any,
    };
    const result = await tool.build({
      file_path: file,
      old_string: 'old',
      new_string: 'new',
    }).executeWithContext!(ctx);
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('new\nexternal');
    expect(fileReadState.get(file)?.contentNotInModelContext).toBe(true);
  });
  // 【補足】未読ファイルで、old_string が見つからない（missing）・複数一致する（ambiguous）場合は回復しない。
  it.each(['missing', 'ambiguous'])(
    'does not recover a %s replacement',
    async (kind) => {
      const file = path.join(rootDir, 'no-recovery.txt');
      const text = kind === 'missing' ? 'other' : 'old old';
      fs.writeFileSync(file, text);
      const result = await tool.build({
        file_path: file,
        old_string: 'old',
        new_string: 'new',
      }).executeWithContext!(recoveryContext());
      expect(result.error).toBeDefined();
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    },
  );
  // 【補足】権限ルールの尊重:
  // 1. Read 済みでも、後から Read の deny ルールが追加されたら編集を拒否する。
  // 2. Read が ask（要確認）の場合、yolo モードでも未読ファイルの回復は行わない（確認なしで読めないため）。
  // 3. ただし Read 済みの記録があれば、ask ルールでも編集できる。
  it('honors new Read deny on a valid baseline and preserves explicit ask even in Yolo', async () => {
    const file = path.join(rootDir, 'denied.txt');
    fs.writeFileSync(file, 'old');
    seedFileStateCache(file, 'old');
    const deny = recoveryContext({
      allow: {},
      deny: { userSettings: ['Read'] },
      ask: {},
    });
    expect(
      (
        await tool.build({
          file_path: file,
          old_string: 'old',
          new_string: 'new',
        }).executeWithContext!(deny)
      ).error,
    ).toBeDefined();
    const ask = recoveryContext({
      allow: {},
      deny: {},
      ask: { userSettings: ['Read'] },
    });
    ask.agentLoopContext!.permission!.setPermissionMode(PermissionModes.Yolo);
    fileReadState.clear();
    expect(
      (
        await tool.build({
          file_path: file,
          old_string: 'old',
          new_string: 'new',
        }).executeWithContext!(ask)
      ).error,
    ).toBeDefined();
    seedFileStateCache(file, 'old');
    expect(
      (
        await tool.build({
          file_path: file,
          old_string: 'old',
          new_string: 'new',
        }).executeWithContext!(ask)
      ).error,
    ).toBeUndefined();
  });
  // 【補足】エージェントに Read ツール自体が無い場合は回復しない（モデルが読めないファイルを編集させない）。
  // ただし既に有効な Read 記録があれば編集できる。
  it('does not internally recover without the actual Read tool but accepts a valid record', async () => {
    const file = path.join(rootDir, 'no-read.txt');
    fs.writeFileSync(file, 'old');
    const ctx = recoveryContext();
    vi.spyOn(ctx.agentLoopContext!.toolRegistry, 'getTool').mockReturnValue(
      undefined,
    );
    expect(
      (
        await tool.build({
          file_path: file,
          old_string: 'old',
          new_string: 'new',
        }).executeWithContext!(ctx)
      ).error,
    ).toBeDefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    seedFileStateCache(file, 'old');
    expect(
      (
        await tool.build({
          file_path: file,
          old_string: 'old',
          new_string: 'new',
        }).executeWithContext!(ctx)
      ).error,
    ).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
  });
  // 【補足】ファイル上の文字と、モデルが書いた \uXXXX エスケープ表記を同一視して照合し、
  // 置換後はディスク上の表記スタイル（生の文字 or エスケープ、大文字/小文字の 16 進）を保つことを確認する。
  // String.raw はバックスラッシュをエスケープとして解釈せず、そのままの文字列にするタグ付きテンプレート。
  it.each([
    ['你好', String.raw`\u4f60\u597d`, String.raw`\u4f60\u4eec`, '你们'],
    [String.raw`\u4F60\u597D`, '你好', '你们', String.raw`\u4F60\u4EEC`],
  ])(
    'matches Unicode representations and preserves disk style',
    async (disk, old_string, new_string, expected) => {
      const file = path.join(rootDir, 'unicode.txt');
      fs.writeFileSync(file, disk);
      seedFileStateCache(file, disk);
      const result = await tool
        .build({ file_path: file, old_string, new_string })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe(expected);
    },
  );

  afterEach(() => {
    fileReadState.clear();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】実際に ReadFileTool で読んだ後の「古さ（staleness）」判定のテスト群。
  // 判定は mtime だけでなく内容も比べる: mtime が進んでも内容が同じなら許可、内容が変わっていれば
  // FILE_UNEXPECTEDLY_MODIFIED で拒否する。外部（ユーザーのエディタ等）の変更を上書きしないための仕組み。
  describe('staleness after a real Read', () => {
    // 【補足】書き込み直前のチェック（fs.promises.stat の呼び出し時）に外部変更を割り込ませ、
    // Edit / Write が一時ファイルの準備中に起きた変更を検出して書き込みを中止し、外部変更を残すことを確認する。
    // spyOn で stat を差し替え、最初の 1 回だけファイルを書き換えている（mockRestore で finally で元に戻す）。
    it.each(['Edit', 'Write'])(
      'preserves a concurrent change during %s temporary-file preparation',
      async (name) => {
        const file = path.join(rootDir, 'late-write.txt');
        fs.writeFileSync(file, 'hello world');
        seedFileStateCache(file, 'hello world');
        const stat = fs.promises.stat;
        let changed = false;
        const spy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
          ...args: Parameters<typeof stat>
        ) => {
          const result = await stat(...args);
          if (
            !changed &&
            fs.realpathSync(String(args[0])) === fs.realpathSync(file)
          ) {
            changed = true;
            fs.writeFileSync(file, 'external concurrent change');
          }
          return result;
        }) as typeof stat);
        try {
          const invocation =
            name === 'Edit'
              ? tool.build({
                  file_path: file,
                  old_string: 'hello',
                  new_string: 'goodbye',
                })
              : new WriteFileTool(mockConfig).build({
                  file_path: file,
                  content: 'replacement',
                });
          const result = await invocation.execute(new AbortController().signal);
          expect(changed).toBe(true);
          expect(result.error?.type).toBe(
            ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
          );
          expect(fs.readFileSync(file, 'utf8')).toBe(
            'external concurrent change',
          );
        } finally {
          spy.mockRestore();
        }
      },
    );

    // 【補足】BOM（Byte Order Mark、先頭の \uFEFF）付き・CRLF のファイルでも、内容が変わっていなければ
    // mtime が進んでいても編集でき、書き込み時は BOM と CRLF を保つ。キャッシュ上の内容は BOM なし・LF に正規化される。
    it('accepts unchanged BOM content after Read and preserves BOM on Edit', async () => {
      const filePath = path.join(rootDir, 'bom-edit.txt');
      fs.writeFileSync(filePath, '\uFEFFhello world\r\nsecond line');
      const signal = new AbortController().signal;
      await new ReadFileTool(mockConfig)
        .build({ file_path: filePath })
        .execute(signal);
      const timestamp = fileReadState.get(filePath)!.timestamp;
      fs.utimesSync(filePath, new Date(), new Date(timestamp + 2000));
      const result = await tool
        .build({
          file_path: filePath,
          old_string: 'hello',
          new_string: 'goodbye',
        })
        .execute(signal);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        '\uFEFFgoodbye world\r\nsecond line',
      );
      expect(fileReadState.get(filePath)?.content).toBe(
        'goodbye world\nsecond line',
      );
    });

    // 【補足】offset 未指定・0・1（いずれもファイル先頭から読んだ扱い）の Read 後、mtime だけ進んだ場合は編集を許可する。
    it.each([undefined, 0, 1])(
      'allows unchanged content after mtime advances (offset=%s)',
      async (offset) => {
        const filePath = path.join(rootDir, 'read-then-edit.txt');
        fs.writeFileSync(filePath, 'hello world\nsecond line');
        const read = await new ReadFileTool(mockConfig)
          .build({
            file_path: filePath,
            ...(offset === undefined ? {} : { offset }),
          })
          .execute(new AbortController().signal);
        expect(read.error).toBeUndefined();
        const timestamp = fileReadState.get(filePath)!.timestamp;
        fs.utimesSync(filePath, new Date(), new Date(timestamp + 2000));

        const result = await tool
          .build({
            file_path: filePath,
            old_string: 'hello',
            new_string: 'goodbye',
          })
          .execute(new AbortController().signal);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(filePath, 'utf8')).toBe(
          'goodbye world\nsecond line',
        );
      },
    );

    // 【補足】次の場合は mtime が進んでいれば拒否する:
    // - 全体を読んだが内容が外部で変わった
    // - limit: 1 や offset: 2 の部分的な Read（ファイル全体の内容を比較できないので安全側で拒否）
    it.each([
      { range: {}, content: 'hello world\nchanged externally' },
      { range: { limit: 1 }, content: 'hello world\nsecond line' },
      { range: { offset: 2 }, content: 'hello world\nsecond line' },
    ])(
      'still rejects stale or partial reads: %j',
      async ({ range, content }) => {
        const filePath = path.join(rootDir, 'read-then-edit.txt');
        fs.writeFileSync(filePath, 'hello world\nsecond line');
        const read = await new ReadFileTool(mockConfig)
          .build({ file_path: filePath, ...range })
          .execute(new AbortController().signal);
        expect(read.error).toBeUndefined();
        const timestamp = fileReadState.get(filePath)!.timestamp;
        fs.writeFileSync(filePath, content);
        fs.utimesSync(filePath, new Date(), new Date(timestamp + 2000));

        const result = await tool
          .build({
            file_path: filePath,
            old_string: 'world',
            new_string: 'moon',
          })
          .execute(new AbortController().signal);
        expect(result.error?.type).toBe(
          ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
        );
        expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
      },
    );
  });

  // 【補足】BOM を保ったまま編集・書き込みできることのテスト群。
  describe('BOM preservation', () => {
    // 【補足】自動メモリ（memory ディレクトリ配下の Markdown）は、front matter の type で保存先スコープが決まる。
    // BOM 付きファイルでも、project スコープのメモリを user タイプに書き換える編集は
    // 「user スコープ側に保存せよ」と拒否される（BOM 処理がこの検証をすり抜けないこと）を確認する。
    it('keeps the memory scope guard when preserving an existing BOM', async () => {
      const filePath = path.join(memoryDir, 'pinned.md');
      const original = '\uFEFF---\nname: pinned\ntype: project\n---\nproject fact\n';
      fs.writeFileSync(filePath, original);
      seedFileStateCache(filePath, original);
      const result = await tool.build({
        file_path: filePath,
        old_string: original,
        new_string: '---\nname: pinned\ntype: user\n---\nuser fact\n',
      }).execute(new AbortController().signal);
      expect(result.error).toBeDefined();
      expect(result.llmContent).toContain('must be saved in the user-scope');
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
    });

    // 【補足】UTF-8 / UTF-16LE の BOM 付きファイルで、Read（文字化けなし）→ Write（BOM の有無に関係なく BOM と CRLF を保持）
    // → Edit（BOM を含む old_string も扱える）→ 再 Read の一連の流れで、元の文字コード・BOM・改行コードが保たれることを確認する。
    // writtenContent（ツール結果に記録される書き込み内容）は LF で記録される。
    it.each(['utf8', 'utf16le'] as const)(
      'reads and preserves %s BOM through Write and Edit',
      async (encoding) => {
        const filePath = path.join(rootDir, 'bom-preserved.cs');
        const signal = new AbortController().signal;
        fs.writeFileSync(filePath, '\uFEFF刷新时间\r\nfooter\r\n', encoding);
        const read = await new ReadFileTool(mockConfig)
          .build({ file_path: filePath }).execute(signal);
        expect(read.error).toBeUndefined();
        expect(read.llmContent).toContain('刷新时间');
        expect(read.llmContent).not.toContain('\uFFFD');

        const writeTool = new WriteFileTool(mockConfig);
        for (const content of ['开始时间\nfooter\n', '\uFEFF再次开始\nfooter\n']) {
          const written = await writeTool.build({ file_path: filePath, content }).execute(signal);
          expect(written.error).toBeUndefined();
          const expected = content.startsWith('\uFEFF') ? content : `\uFEFF${content}`;
          expect(fs.readFileSync(filePath)).toEqual(Buffer.from(expected.replaceAll('\n', '\r\n'), encoding));
          expect(written.fileWrite?.writtenContent).toBe(expected);
        }

        const edited = await tool.build({
          file_path: filePath,
          old_string: '\uFEFF再次开始',
          new_string: '修改时间',
        }).execute(signal);
        expect(edited.error).toBeUndefined();
        expect(fs.readFileSync(filePath)).toEqual(Buffer.from('\uFEFF修改时间\r\nfooter\r\n', encoding));
        expect(edited.fileWrite?.writtenContent).toBe('\uFEFF修改时间\nfooter\n');

        const reread = await new ReadFileTool(mockConfig)
          .build({ file_path: filePath }).execute(signal);
        expect(reread.error).toBeUndefined();
        expect(reread.llmContent).toContain('修改时间');
        expect(reread.llmContent).not.toContain('Edit and Write will refuse it');
      },
    );

    // 【補足】BOM だけの（実質空の）ファイルに old_string: '' で内容を書き込む場合も BOM を保つ。
    it.each(['utf8', 'utf16le'] as const)(
      'preserves a BOM-only %s file on an empty-old-string Edit',
      async (encoding) => {
        const filePath = path.join(rootDir, 'bom-only.cs');
        fs.writeFileSync(filePath, '\uFEFF', encoding);
        const result = await tool.build({
          file_path: filePath,
          old_string: '',
          new_string: '刷新时间',
        }).execute(new AbortController().signal);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(filePath)).toEqual(Buffer.from('\uFEFF刷新时间', encoding));
      },
    );
  });

  describe('non-UTF-8 files', () => {
    // '// 刷新时间' followed by an ASCII line, encoded as GBK (CP936).
    // 「// 刷新时间」の後に ASCII の行が続く内容を、GBK（CP936、中国語の旧来の文字コード）でエンコードしたバイト列。
    // 【補足】UTF-8 として不正なバイトを含むファイルを作るためのテストデータ。
    const gbk = Buffer.concat([
      Buffer.from('// '),
      Buffer.from([0xcb, 0xa2, 0xd0, 0xc2, 0xca, 0xb1, 0xbc, 0xe4]),
      Buffer.from('\r\nhello world\r\n'),
    ]);

    // 【補足】UTF-8 でないファイルは、Read では U+FFFD（置換文字）と警告文付きで表示するが、
    // Edit / Write は FILE_NOT_TEXT で拒否し、元のバイト列を一切変更しない。
    // UTF-8 として書き戻すと元の文字コードの文字が壊れてしまうため。
    // validateBeforePermission（権限確認の前の事前検証）の段階でも拒否されることを確認する。
    it('Read flags the file and Edit/Write refuse without touching its bytes', async () => {
      const filePath = path.join(rootDir, 'legacy.cs');
      fs.writeFileSync(filePath, gbk);
      const signal = new AbortController().signal;

      const read = await new ReadFileTool(mockConfig)
        .build({ file_path: filePath })
        .execute(signal);
      expect(read.error).toBeUndefined();
      expect(read.llmContent).toContain('\uFFFD');
      expect(read.llmContent).toContain(
        '[This file is not valid UTF-8: it uses a legacy encoding such as Windows-1252, Shift-JIS or GBK, or it is binary. Its undecodable bytes show above as U+FFFD.',
      );

      const edit = tool.build({
        file_path: filePath,
        old_string: 'hello',
        new_string: 'goodbye',
      });
      const validation = await edit.validateBeforePermission!({
        signal,
        fileReadState,
      });
      expect(validation?.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
      const edited = await edit.execute(signal);
      expect(edited.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
      expect(edited.llmContent).toContain('so nothing was written');

      const written = await new WriteFileTool(mockConfig)
        .build({ file_path: filePath, content: 'replacement' })
        .execute(signal);
      expect(written.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
      expect(written.llmContent).toContain('so nothing was written');

      expect(fs.readFileSync(filePath)).toEqual(gbk);
    });

    // 【補足】書き込み直前（stat の時点）にファイルが非 UTF-8 に差し替えられた場合も、それを検出して拒否する。
    it.each(['Edit', 'Write'])(
      '%s refuses when the file turns non-UTF-8 just before the write',
      async (name) => {
        const filePath = path.join(rootDir, 'turns-legacy.cs');
        fs.writeFileSync(filePath, 'hello world');
        seedFileStateCache(filePath, 'hello world');
        const stat = fs.promises.stat;
        let changed = false;
        const spy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
          ...args: Parameters<typeof stat>
        ) => {
          const result = await stat(...args);
          if (
            !changed &&
            fs.realpathSync(String(args[0])) === fs.realpathSync(filePath)
          ) {
            changed = true;
            fs.writeFileSync(filePath, gbk);
          }
          return result;
        }) as typeof stat);
        try {
          const invocation =
            name === 'Edit'
              ? tool.build({
                  file_path: filePath,
                  old_string: 'hello',
                  new_string: 'goodbye',
                })
              : new WriteFileTool(mockConfig).build({
                  file_path: filePath,
                  content: 'replacement',
                });
          const result = await invocation.execute(new AbortController().signal);
          expect(changed).toBe(true);
          expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
          expect(result.llmContent).toBe(notTextWriteRefusal('not_utf8'));
          expect(fs.readFileSync(filePath)).toEqual(gbk);
        } finally {
          spy.mockRestore();
        }
      },
    );
  });

  // 【補足】「条件付きの回復（recovery）」のテスト群。
  // 未読、または Read 後に外部変更された（stale）ファイルでも、次の条件をすべて満たせば編集を通す:
  //   - Read ツールが存在し、確認なしで Read が許可される（deny / ask ルールが無い）
  //   - old_string が現在の内容に完全一致し、一意である（replace_all なら複数可）
  // 条件を満たさない、または権限の問い合わせ自体が失敗した場合は拒否する（fail closed）。
  // 外部の無関係な変更（footer 行）は上書きせずに残す。
  describe('conditional unread/stale recovery', () => {
    let filePath: string;
    let rules: PermissionRules;
    let recoveryCtx: ToolUseContext;

    beforeEach(() => {
      filePath = path.join(rootDir, 'recover.txt');
      fs.writeFileSync(filePath, 'hello world\noriginal footer');
      rules = { allow: {}, deny: {}, ask: {} };
      recoveryCtx = recoveryContext(rules);
      setTestSessionPermission(
        mockConfig,
        recoveryCtx.agentLoopContext!.permission,
      );
    });

    // 【補足】Read で記録を作った後、ファイルを content に書き換えて mtime を 2 秒進め、「stale」状態を作るヘルパー。
    async function changeAfterRead(content: string): Promise<void> {
      const read = await new ReadFileTool(mockConfig).build({
        file_path: filePath,
      }).executeWithContext!(recoveryCtx);
      expect(read.error).toBeUndefined();
      const timestamp = fileReadState.get(filePath)!.timestamp;
      fs.writeFileSync(filePath, content);
      fs.utimesSync(filePath, new Date(), new Date(timestamp + 2000));
    }

    // 【補足】'hello' → 'goodbye' の Edit を回復用コンテキストで実行するヘルパー。
    async function edit(replace_all = false) {
      return tool.build({
        file_path: filePath,
        old_string: 'hello',
        new_string: 'goodbye',
        replace_all,
      }).executeWithContext!(recoveryCtx);
    }

    it('recovers a unique exact edit while preserving unrelated external changes', async () => {
      await changeAfterRead('hello world\nexternal footer');
      expect((await edit()).error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'goodbye world\nexternal footer',
      );
    });

    it('allows an exact edit without a previous Read only when Read is allowed', async () => {
      expect((await edit()).error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'goodbye world\noriginal footer',
      );
    });

    // 【補足】Read が deny / ask の場合は回復しない。rules オブジェクトを直接書き換えて権限マネージャーに反映させている。
    it.each(['deny', 'ask'] as const)(
      'does not bypass a Read %s on a stale file',
      async (behavior) => {
        await changeAfterRead('hello world\nexternal footer');
        rules[behavior] = { session: ['Read'] };
        expect((await edit()).error).toBeDefined();
        expect(fs.readFileSync(filePath, 'utf8')).toBe(
          'hello world\nexternal footer',
        );
      },
    );

    // 【補足】Read 全体ではなく、このファイルのパスだけを対象にした deny ルールでも回復しない。
    // `Read(//abs/path)` のように先頭 '/' を重ねると絶対パス指定になる。
    it('does not bypass a path-specific read denial', async () => {
      rules.deny = { session: [`Read(/${filePath})`] };
      expect((await edit()).error).toBeDefined();
    });

    it('rejects ambiguous stale matches for a single replacement', async () => {
      await changeAfterRead('hello world\nhello from another writer');
      expect((await edit()).error).toBeDefined();
    });

    it('recovers all stale matches when replace_all is true', async () => {
      await changeAfterRead('hello world\nhello from another writer');
      expect((await edit(true)).error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'goodbye world\ngoodbye from another writer',
      );
    });

    // 【補足】置換対象自体が変わった（'hello' → 'HELLO'）場合、大文字小文字を無視するような曖昧な一致はせず拒否する。
    it('rejects a changed target rather than applying a fuzzy stale edit', async () => {
      await changeAfterRead('HELLO world\nexternal footer');
      expect((await edit()).error).toBeDefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'HELLO world\nexternal footer',
      );
    });

    // 【補足】権限ルールの取得で例外が出たら、回復せず拒否する（fail closed）。
    it('fails closed when the permission probe fails', async () => {
      await changeAfterRead('hello world\nexternal footer');
      mockConfig.permission!.getRules = vi.fn(() => {
        throw new Error('permission unavailable');
      });
      expect((await edit()).error).toBeDefined();
    });

    // 【補足】実行中のエージェントが Read を禁止されている（constrainAgentPermissions）場合は、
    // 親セッションで Read が許可されていても回復しない。
    it('does not recover an unread Edit when the active agent forbids Read', async () => {
      const permission = constrainAgentPermissions(mockConfig.permission!, [
        'Read',
      ]);
      const result = await tool.build({
        file_path: filePath,
        old_string: 'hello',
        new_string: 'goodbye',
      }).executeWithContext!({
        ...recoveryCtx,
        signal: new AbortController().signal,
        agentLoopContext: {
          permission,
          toolRegistry: { getTool: () => ({ name: 'Read' }) },
        },
      } as unknown as ToolUseContext);
      expect(result.error).toBeDefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'hello world\noriginal footer',
      );
    });

    // 【補足】ReadFileTool による全体の Read 記録は、後で Bash の `head -n 1` のような部分読み
    // （recordShellFileReads がシェルコマンドからファイル読み取りを推定して記録する）によって
    // 部分的な記録へ上書きされず、そのまま保持されることを確認する（toBe で同一オブジェクトを確認）。
    // そのため mtime だけ変わった状態では、Read が ask でも（回復の許可なしで）既存の完全な記録で編集できる。
    it('preserves a real full Read across a Bash slice and an mtime-only change', async () => {
      fs.writeFileSync(filePath, 'hello\nhello\n');
      await new ReadFileTool(mockConfig).build({ file_path: filePath })
        .executeWithContext!(recoveryCtx);
      const previous = fileReadState.get(filePath)!;
      expect(previous.offset).toBe(1);
      await recordShellFileReads(
        'head -n 1 recover.txt',
        rootDir,
        fileReadState,
        0,
        recoveryCtx.signal,
      );
      expect(fileReadState.get(filePath)).toBe(previous);
      fs.utimesSync(filePath, new Date(), new Date(previous.timestamp + 2000));
      // This must use the existing complete view, without a recovery grant.
      // ここでは回復の許可を使わず、既存の完全な Read 記録を使って編集できなければならない。
      rules.ask = { session: ['Read'] };
      expect((await edit(true)).error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('goodbye\ngoodbye\n');
    });

    // 【補足】回復時も通常の編集と同じ引用符の正規化（ファイル上の “ ” とモデルが書いた " " を同一視）で照合する。
    it('uses normal quote matching when recovering a stale edit', async () => {
      await changeAfterRead('say “hello”\nexternal footer');
      const result = await tool.build({
        file_path: filePath,
        old_string: '"hello"',
        new_string: '"goodbye"',
      }).executeWithContext!(recoveryCtx);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toContain('external footer');
      expect(fs.readFileSync(filePath, 'utf8')).toContain('goodbye');
    });

    // 【補足】同じファイルへの 2 つの Edit が並行して走った場合に、ファイル単位のロックで直列化されることを確認する。
    // 手順:
    // 1. 1 つ目の Edit の履歴記録（trackEdit）の中で entered() を呼び、blocked が解決されるまで待たせる。
    // 2. 1 つ目が確実にロック内に入った（started 解決）後、2 つ目の Edit を開始する。
    // 3. release() で 1 つ目を再開させ、両方が成功して両方の変更が反映されていることを確認する。
    // ロックが無いと、2 つ目が古い内容をもとに書き込み、1 つ目の変更が失われる（lost update）。
    // `let entered!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
    it('serializes same-file edits across asynchronous history work', async () => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = tool.build({
        file_path: filePath,
        old_string: 'hello',
        new_string: 'goodbye',
      }).executeWithContext!({
        ...recoveryCtx,
        signal: new AbortController().signal,
        messageId: 'first',
        fileHistory: {
          trackEdit: async () => {
            entered();
            await blocked;
          },
        },
      } as unknown as ToolUseContext);
      await started;
      const second = tool.build({
        file_path: filePath,
        old_string: 'original footer',
        new_string: 'updated footer',
      }).executeWithContext!(recoveryCtx);
      release();
      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.error)).toEqual([
        undefined,
        undefined,
      ]);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'goodbye world\nupdated footer',
      );
    });

    // 【補足】上と同じ仕組みで、Write と Edit も同じパスのロックを共有し、互いの変更を失わないことを確認する。
    it('shares the same path lock between Write and Edit', async () => {
      seedFileStateCache(filePath, fs.readFileSync(filePath, 'utf8'));
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = new WriteFileTool(mockConfig).build({
        file_path: filePath,
        content: 'hello world\nwritten footer',
      }).executeWithContext!({
        ...recoveryCtx,
        signal: new AbortController().signal,
        messageId: 'write',
        fileHistory: {
          trackEdit: async () => {
            entered();
            await blocked;
          },
        },
      } as unknown as ToolUseContext);
      await started;
      const second = edit();
      release();
      expect(
        (await Promise.all([first, second])).map((result) => result.error),
      ).toEqual([undefined, undefined]);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'goodbye world\nwritten footer',
      );
    });

    // 【補足】offset/limit 付きの Read でも、実際にはファイル全体（2 行 < limit 100）を読めていれば
    // 完全な Read として扱い、mtime だけの変更なら Read が ask でも編集できる。
    it('recognizes a complete limited Read for mtime-only changes', async () => {
      await new ReadFileTool(mockConfig).build({
        file_path: filePath,
        offset: 1,
        limit: 100,
      }).executeWithContext!(recoveryCtx);
      const previous = fileReadState.get(filePath)!;
      fs.utimesSync(filePath, new Date(), new Date(previous.timestamp + 2000));
      rules.ask = { session: ['Read'] };
      expect((await edit()).error).toBeUndefined();
    });

    // 【補足】回復による編集でも、非同期の履歴記録の間にファイルが完全に書き換えられたら、
    // 書き込み直前に内容を再確認して拒否し、外部の内容を残す。
    it('rechecks contents after an asynchronous history hook', async () => {
      await changeAfterRead('hello world\nexternal footer');
      const result = await tool.build({
        file_path: filePath,
        old_string: 'hello',
        new_string: 'goodbye',
      }).executeWithContext!({
        ...recoveryCtx,
        signal: new AbortController().signal,
        messageId: 'recover-message',
        fileHistory: {
          trackEdit: async () => {
            fs.writeFileSync(filePath, 'concurrent content');
          },
        },
      } as unknown as ToolUseContext);
      expect(result.error).toBeDefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('concurrent content');
    });
  });

  // 【補足】applyReplacement(現在の内容, old, new, 新規ファイルか) は置換の純粋関数。
  describe('applyReplacement', () => {
    it('returns newString for a new file', () => {
      expect(applyReplacement(null, 'old', 'new', true)).toBe('new');
    });

    it('replaces only the first occurrence when editing an existing file', () => {
      expect(applyReplacement('hello old world old', 'old', 'new', false)).toBe(
        'hello new world old',
      );
    });

    // 【補足】JavaScript の String.replace は置換文字列中の $' や $& を特殊なパターンとして解釈するが、
    // ここではそれを文字どおりに挿入することを確認する（コード中の $ を壊さないため）。
    it('preserves literal dollar sequences', () => {
      expect(
        applyReplacement('foo bar foo baz', 'foo', "test$'end", false),
      ).toBe("test$'end bar foo baz");
    });
  });

  // 【補足】calculateReplacement() はファイル内容と引数から、置換後の内容・一致数・最終的な old/new 文字列を計算する。
  // 書き込みはせず計算だけを行う（確認ダイアログ用の差分作成や実行前の検証にも使われる）。
  describe('calculateReplacement', () => {
    const abortSignal = new AbortController().signal;

    it('performs an exact replacement', async () => {
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'world',
          new_string: 'moon',
        },
        currentContent: 'hello world',
        abortSignal,
      });

      expect(result.newContent).toBe('hello moon');
      expect(result.occurrences).toBe(1);
      expect(result.finalOldString).toBe('world');
      expect(result.finalNewString).toBe('moon');
    });

    // 【補足】モデルは通常のダブルクォート " を書きがちだが、ファイルには全角風の “ ” がある場合、
    // 照合時には同一視し、置換後はファイル側の “ ” のスタイルを保つ。
    it('normalizes quotes during matching and preserves curly quote style', async () => {
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: '"hello"',
          new_string: '"world"',
        },
        currentContent: 'She said “hello” to him',
        abortSignal,
      });

      expect(result.newContent).toBe('She said “world” to him');
      expect(result.occurrences).toBe(1);
    });

    it('replaces all matches when replace_all is enabled', async () => {
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'foo',
          new_string: 'bar',
          replace_all: true,
        },
        currentContent: 'foo foo foo',
        abortSignal,
      });

      expect(result.newContent).toBe('bar bar bar');
      expect(result.occurrences).toBe(3);
    });

    // 【補足】複数一致かつ replace_all なしの場合は内容を変えず、一致数（2）だけ返す。呼び出し側がこれをエラーにする。
    it('returns the original content when multiple matches exist but replace_all is omitted', async () => {
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'foo',
          new_string: 'bar',
        },
        currentContent: 'foo foo',
        abortSignal,
      });

      expect(result.newContent).toBe('foo foo');
      expect(result.occurrences).toBe(2);
    });

    it('returns zero occurrences when no match is found', async () => {
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'nomatch',
          new_string: 'moon',
        },
        currentContent: 'hello world',
        abortSignal,
      });

      expect(result.newContent).toBe('hello world');
      expect(result.occurrences).toBe(0);
    });
  });

  describe('validateToolParams', () => {
    it('accepts a valid path', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        old_string: 'old',
        new_string: 'new',
      };
      expect(tool.validateToolParams(params)).toBeNull();
    });

    it('builds using only the required parameters', () => {
      expect(() =>
        tool.build({
          file_path: path.join(rootDir, 'test.txt'),
          old_string: 'old',
          new_string: 'new',
        }),
      ).not.toThrow();
    });

    // 【補足】スキーマに無い引数（キャメルケースの replaceAll や旧名 allow_multiple）は黙って無視せず拒否する。
    // 無視すると、モデルが「全置換した」つもりで 1 箇所しか置換されない事故が起きるため。
    it.each(['replaceAll', 'allow_multiple'])(
      'rejects undeclared argument %s',
      (name) => {
        const params = {
          file_path: path.join(rootDir, 'test.txt'),
          old_string: 'old',
          new_string: 'new',
          [name]: true,
        };
        expect(() => tool.build(params)).toThrow(
          `unexpected parameter \`${name}\``,
        );
      },
    );

    it('rejects identical old_string and new_string', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        old_string: 'same',
        new_string: 'same',
      };
      expect(tool.validateToolParams(params)).toBe(
        'No changes to make: old_string and new_string are exactly the same.',
      );
    });

    // 【補足】.ipynb（Jupyter notebook、JSON 形式）は Edit では編集させず、NotebookEdit ツールを使うよう案内する。
    it('rejects notebook files', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.ipynb'),
        old_string: 'old',
        new_string: 'new',
      };
      expect(tool.validateToolParams(params)).toBe(
        'File must be a Jupyter notebook (.ipynb file). Use the NotebookEdit tool to edit notebook files.',
      );
    });
  });

  // 【補足】getDescription() は UI に表示するツール呼び出しの説明。ワークスペース内は相対パスで表示し、
  // ワークスペース外を '../..' のような分かりにくい相対表記にしないことを確認する。
  // createInvocation は protected なので `as any` で呼んでいる。
  describe('getDescription', () => {
    it('displays workspace-internal path as relative', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'src', 'app.ts'),
        old_string: 'a',
        new_string: 'b',
      };
      const invocation = (tool as any).createInvocation(params);
      expect(invocation.getDescription()).not.toContain('..');
      expect(invocation.getDescription()).toContain('src');
    });

    it('does not display ../.. for workspace-external paths', () => {
      const externalPath = path.resolve(rootDir, '..', '..', 'external.ts');
      const params: EditToolParams = {
        file_path: externalPath,
        old_string: 'a',
        new_string: 'b',
      };
      const invocation = (tool as any).createInvocation(params);
      const desc = invocation.getDescription();
      expect(desc).not.toMatch(/\.\.[/\\]\.\./);
    });
  });

  describe('execute', () => {
    const testFile = 'execute_me.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    // 【補足】基本の正常系。fileWrite（書き込み記録: 元の内容・AI の提案・実際の書き込み内容）と、
    // UI 表示用の returnDisplay（FileDiff: 差分とファイル名）が正しく設定されることを確認する。
    it('edits an existing file after the file has been read', async () => {
      const initialContent = 'This is some old text.';
      const newContent = 'This is some new text.';
      fs.writeFileSync(filePath, initialContent, 'utf8');
      seedFileStateCache(filePath, initialContent);

      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toMatch(/Successfully modified file/);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(newContent);
      expect(result.fileWrite).toEqual({
        filePath,
        workspacePath: rootDir,
        originalContent: initialContent,
        proposedContent: newContent,
        writtenContent: newContent,
      });
      const display = result.returnDisplay as FileDiff;
      expect(display.fileDiff).toMatch(initialContent);
      expect(display.fileDiff).toMatch(newContent);
      expect(display.fileName).toBe(testFile);
    });

    // 【補足】ユーザーが確認ダイアログで new_string を手直しした場合（modified_by_user: true）、
    // AI の元の提案（ai_proposed_content）からファイル全体の提案内容を復元して proposedContent に、
    // 実際に書いたユーザー修正版を writtenContent に、別々に記録する（diffStat の model/user 区別に使う）。
    it('reconstructs the complete AI proposal separately from user-modified edit content', async () => {
      const initialContent = 'This is old text.';
      fs.writeFileSync(filePath, initialContent, 'utf8');
      seedFileStateCache(filePath, initialContent);

      const result = await tool
        .build({
          file_path: filePath,
          old_string: 'old',
          new_string: 'user modified',
          modified_by_user: true,
          ai_proposed_content: 'AI proposed',
        })
        .execute(new AbortController().signal);

      expect(result.fileWrite).toEqual({
        filePath,
        workspacePath: rootDir,
        originalContent: initialContent,
        proposedContent: 'This is AI proposed text.',
        writtenContent: 'This is user modified text.',
      });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'This is user modified text.',
      );
    });

    // 【補足】回復用コンテキストなしの execute() では、未読ファイルの編集は「まだ読んでいない」エラーになる。
    it('rejects editing an existing unread file', async () => {
      fs.writeFileSync(filePath, 'Some content.', 'utf8');

      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'Some',
        new_string: 'Other',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED);
      expect(result.llmContent).toMatch(/File has not been read yet/);
    });

    // 【補足】未読チェックは権限確認（ユーザーへのダイアログ）より前の validateBeforePermission でも行い、
    // 無駄な確認をユーザーに出さない。execute が呼ばれず、ファイルも変わらないことを確認する。
    it('rejects an unread file during pre-permission validation', async () => {
      fs.writeFileSync(filePath, 'Some content.', 'utf8');
      const invocation = tool.build({
        file_path: filePath,
        old_string: 'Some',
        new_string: 'Other',
      });
      const execute = vi.spyOn(invocation, 'execute');

      const result = await invocation.validateBeforePermission!({
        signal: new AbortController().signal,
        fileReadState,
      });

      expect(result?.error?.type).toBe(
        ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
      );
      expect(result?.llmContent).toMatch(/File has not been read yet/);
      expect(execute).not.toHaveBeenCalled();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('Some content.');
    });

    it('passes pre-permission validation after the file has been read', async () => {
      const initialContent = 'Some content.';
      fs.writeFileSync(filePath, initialContent, 'utf8');
      seedFileStateCache(filePath, initialContent);
      const invocation = tool.build({
        file_path: filePath,
        old_string: 'Some',
        new_string: 'Other',
      });

      const result = await invocation.validateBeforePermission!({
        signal: new AbortController().signal,
        fileReadState,
      });

      expect(result).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(initialContent);
    });

    // 【補足】複数一致も権限確認前に検出し、「周辺の文脈を含めるか replace_all を使え」と修正方法を案内する。
    it('rejects ambiguous matches before permission', async () => {
      fs.writeFileSync(filePath, 'same same');
      seedFileStateCache(filePath, 'same same');
      const result = await tool.build({ file_path: filePath, old_string: 'same', new_string: 'other' })
        .validateBeforePermission!({ signal: new AbortController().signal, fileReadState });
      expect(result?.error?.type).toBe(ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH);
      expect(result?.llmContent).toContain('include enough surrounding context');
      expect(result?.llmContent).toContain('set replace_all to true');
    });

    // 【補足】大きな置換をした場合、モデルへの返答（llmContent、受領メッセージ）は 500 文字未満に抑え、
    // 新しい内容そのものは含めない（モデルは自分で書いた内容を知っているのでトークンの無駄）。
    // 一方 UI 表示用の差分と、toolUseResult（構造化パッチ等）には完全な内容を残す。
    // 'no need to read it back' は「読み直す必要はない」という案内で、無駄な Read を防ぐ。
    it.each([false, true])(
      'keeps large edit receipts short while preserving patches (replace all: %s)',
      async (replaceAll) => {
        const original = replaceAll ? 'old\nmiddle\nold\n' : 'old\n';
        const replacement = 'const value = "new-code";\n'.repeat(1000);
        fs.writeFileSync(filePath, original);
        seedFileStateCache(filePath, original);
        const result = await tool
          .build({
            file_path: filePath,
            old_string: 'old',
            new_string: replacement,
            replace_all: replaceAll,
          })
          .execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain(`(${replaceAll ? 2 : 1} replacements)`);
        expect(result.llmContent).toContain('no need to read it back');
        expect(String(result.llmContent).length).toBeLessThan(500);
        expect(result.llmContent).not.toContain('new-code');
        expect((result.returnDisplay as FileDiff).fileDiff).toContain('new-code');
        expect(result.toolUseResult).toMatchObject({
          newString: replacement,
          structuredPatch: expect.any(Array),
          replaceAll,
        });
        expect(fs.readFileSync(filePath, 'utf8')).toBe(
          original.replaceAll('old', replacement),
        );
      },
    );

    // 【補足】新規ファイル作成時も、作成した内容をモデルへの返答に含めない。
    it('does not echo new-file content in the model receipt', async () => {
      const content = 'new-file-content\n'.repeat(1000);
      const result = await tool
        .build({
          file_path: filePath,
          old_string: '',
          new_string: content,
        })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Created new file:');
      expect(result.llmContent).toContain('no need to read it back');
      expect(result.llmContent).not.toContain('new-file-content');
      expect(String(result.llmContent).length).toBeLessThan(500);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
    });

    // 【補足】編集後のファイル変更イベント（フック）の中でキャッシュが別の内容に更新された場合、
    // 編集の返答は「この内容が最新なので読み直し不要」と主張せず、後から入ったキャッシュ状態も上書きしない。
    // getFileStateResult(result) が undefined ＝ 結果にファイル状態を添付していないことを意味する。
    it('does not borrow a later cache state when building edit feedback', async () => {
      fs.writeFileSync(filePath, 'old');
      seedFileStateCache(filePath, 'old');
      let laterState: ReturnType<typeof fileReadState.get>;
      vi.spyOn(mockConfig, 'getHookSystem').mockReturnValue({
        fireFileChangedEvent: async () => {
          fileReadState.set(filePath, {
            ...fileReadState.get(filePath)!,
            content: 'later state',
          });
          laterState = fileReadState.get(filePath);
        },
      } as unknown as ReturnType<Config['getHookSystem']>);
      const result = await tool.build({
        file_path: filePath,
        old_string: 'old',
        new_string: 'new',
      }).executeWithContext!({ signal: new AbortController().signal });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).not.toContain('no need to read it back');
      expect(getFileStateResult(result)).toBeUndefined();
      expect(fileReadState.get(filePath)).toBe(laterState);
    });

    // 【補足】1 行目だけ読んだ（limit: 1）ファイルを編集した後は、contentNotInModelContext を立てて
    // 「モデルは全体を見ていない」と記録し、続けて別の範囲（2 行目）を Read できることを確認する。
    // （「編集直後なので読み直し不要」としてしまうと、未読部分を読めなくなってしまうため）
    it('allows another range to be read after editing a partially read file', async () => {
      fs.writeFileSync(filePath, 'old\nunseen footer');
      const ctx = recoveryContext();
      const readTool = new ReadFileTool(mockConfig);
      const initialRead = await readTool.build({
        file_path: filePath,
        limit: 1,
      }).executeWithContext!(ctx);
      expect(initialRead.error).toBeUndefined();
      const result = await tool.build({
        file_path: filePath,
        old_string: 'old',
        new_string: 'new',
      }).executeWithContext!(ctx);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).not.toContain('no need to read it back');
      expect(fileReadState.get(filePath)?.contentNotInModelContext).toBe(true);
      const nextRead = await readTool.build({
        file_path: filePath,
        offset: 2,
        limit: 1,
      }).executeWithContext!(ctx);
      expect(nextRead.error).toBeUndefined();
      expect(nextRead.llmContent).toContain('unseen footer');
    });

    // 【補足】次の 4 つのケースでは、モデルが知らない内容がファイルに含まれるため、
    // 「読み直し不要」と案内せず contentNotInModelContext: true を記録する:
    // - user: ユーザーが確認ダイアログで編集内容を修正した
    // - hook: フックが入力を書き換えた
    // - stale: Read 後に外部で変更されていた（回復による編集）
    // - partial-read: 部分的にしか読んでいない
    // user / hook / stale の場合は、その理由もモデルに伝える。
    it.each(['user', 'hook', 'stale', 'partial-read'] as const)(
      'does not claim unseen content is current after %s changes',
      async (source) => {
        const original = 'old\n';
        fs.writeFileSync(filePath, original);
        seedFileStateCache(filePath, original);
        if (source === 'stale') {
          fileReadState.set(filePath, {
            ...fileReadState.get(filePath)!,
            timestamp: 0,
          });
          fs.writeFileSync(filePath, 'old\nunseen surrounding change\n');
        }
        if (source === 'partial-read') {
          fileReadState.set(filePath, {
            ...fileReadState.get(filePath)!,
            isPartialView: true,
          });
        }
        const result = await tool.build({
          file_path: filePath,
          old_string: 'old',
          new_string: 'new',
          modified_by_user: source === 'user',
        }).executeWithContext!({
          ...recoveryContext(),
          inputModifiedByHook: source === 'hook',
        });
        expect(result.error).toBeUndefined();
        expect(result.llmContent).not.toContain('no need to read it back');
        if (source === 'user') expect(result.llmContent).toContain('user modified');
        if (source === 'hook') expect(result.llmContent).toContain('hook modified');
        if (source === 'stale')
          expect(result.llmContent).toContain('file changed since your last read');
        expect(fileReadState.get(filePath)?.contentNotInModelContext).toBe(true);
      },
    );

    // 【補足】Windows 形式の改行（CRLF）のファイルは、LF で書かれた old/new_string でも照合でき、CRLF のまま保存される。
    it('preserves CRLF line endings when editing a file', async () => {
      const initialContent = 'line one\r\nline two\r\n';
      const newContent = 'line one\r\nline three\r\n';
      fs.writeFileSync(filePath, Buffer.from(initialContent));
      seedFileStateCache(filePath, initialContent);

      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'line two',
        new_string: 'line three',
      };

      const invocation = tool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(fs.readFileSync(filePath, 'utf8')).toBe(newContent);
    });

    // 【補足】old_string が空で、ファイルが存在しなければ新規作成になる（Read 不要）。
    it('creates a new file when old_string is empty', async () => {
      const newContent = 'new line one\r\nnew line two\r\n';
      const params: EditToolParams = {
        file_path: filePath,
        old_string: '',
        new_string: newContent,
      };

      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(newContent);
    });
  });

  // 【補足】相対パスの解決ルールのテスト群。相対パスは常に cwd 基準で解決し、
  // 「見つからないから他のワークスペースディレクトリにある同名ファイルを探す」ような推測はしない。
  // 推測でパスを差し替えると、モデルが意図しない別ファイルを書き換えてしまう危険があるため。
  describe('path resolution', () => {
    // 【補足】cwd 直下に shared.ts が無く、サブディレクトリや追加ワークスペースに同名ファイルがある場合でも、
    // そちらへリダイレクトせず FILE_NOT_FOUND とし、どちらのファイルも変更・作成しない。
    it.each(['nested directory', 'trusted directory'])(
      'does not redirect a missing relative target to a same-named file in a %s',
      async (location) => {
        const otherDir = path.join(
          location === 'nested directory' ? rootDir : tempDir,
          'other',
        );
        fs.mkdirSync(otherDir);
        const otherFile = path.join(otherDir, 'shared.ts');
        fs.writeFileSync(otherFile, 'old content');
        seedFileStateCache(otherFile, 'old content');
        mockConfig.getWorkspaceContext = () =>
          createMockWorkspaceContext(rootDir, [otherDir]);

        const invocation = tool.build({
          file_path: 'shared.ts',
          old_string: 'old',
          new_string: 'new',
        });
        expect(invocation.toolLocations()).toEqual([
          { path: path.join(rootDir, 'shared.ts') },
        ]);
        const result = await invocation.execute(new AbortController().signal);

        expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
        expect(fs.readFileSync(otherFile, 'utf8')).toBe('old content');
        expect(fs.existsSync(path.join(rootDir, 'shared.ts'))).toBe(false);
      },
    );

    // 【補足】前後の空白や './src/../src/' のような冗長な表記は正規化して解決する。
    it('edits an explicitly requested relative path after normalization', async () => {
      const nestedDir = path.join(rootDir, 'src');
      fs.mkdirSync(nestedDir);
      const filePath = path.join(nestedDir, 'shared.ts');
      fs.writeFileSync(filePath, 'old content');
      seedFileStateCache(filePath, 'old content');
      const invocation = tool.build({
        file_path: '  ./src/../src/shared.ts  ',
        old_string: 'old',
        new_string: 'new',
      });

      const result = await invocation.execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('new content');
    });

    // 【補足】'~/' はホームディレクトリに展開する。normalize('NFC') は Unicode 正規化（macOS のファイル名対策）。
    it('expands home-relative paths without searching workspace directories', () => {
      const invocation = tool.build({
        file_path: '~/shared.ts',
        old_string: 'old',
        new_string: 'new',
      });
      expect(invocation.toolLocations()).toEqual([
        { path: path.join(os.homedir(), 'shared.ts').normalize('NFC') },
      ]);
    });

    it('creates the requested relative file even when a nested file has the same name', async () => {
      const otherDir = path.join(rootDir, 'other');
      fs.mkdirSync(otherDir);
      const otherFile = path.join(otherDir, 'shared.ts');
      fs.writeFileSync(otherFile, 'existing content');
      const invocation = tool.build({
        file_path: 'shared.ts',
        old_string: '',
        new_string: 'new content',
      });

      const result = await invocation.execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(path.join(rootDir, 'shared.ts'), 'utf8')).toBe(
        'new content',
      );
      expect(fs.readFileSync(otherFile, 'utf8')).toBe('existing content');
    });
  });

  // 【補足】エラー種別（ToolErrorType）ごとのテスト群。エラー種別はテレメトリや再試行の判断に使われ、
  // llmContent にはモデルが自力で修正できるような具体的な案内を入れる。
  describe('error scenarios', () => {
    const testFile = 'error_test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('returns FILE_NOT_FOUND when editing a missing file', async () => {
      const invocation = tool.build({
        file_path: filePath,
        old_string: 'any',
        new_string: 'new',
      });
      const result = await invocation.execute(new AbortController().signal);
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    });

    // 【補足】old_string が空（新規作成の意味）なのに、中身のある既存ファイルを指定した場合は上書きせずエラーにする。
    it('returns ATTEMPT_TO_CREATE_EXISTING_FILE when old_string is empty on a non-empty file', async () => {
      fs.writeFileSync(filePath, 'existing content', 'utf8');

      const invocation = tool.build({
        file_path: filePath,
        old_string: '',
        new_string: 'new content',
      });
      const result = await invocation.execute(new AbortController().signal);
      expect(result.error?.type).toBe(
        ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
      );
    });

    // 【補足】一致なしの場合は「Read で確認し、タブ・空白・改行を保ち、Read 出力の行番号とタブを除いて写せ」と案内する。
    it('returns EDIT_NO_OCCURRENCE_FOUND when the target text is absent', async () => {
      fs.writeFileSync(filePath, 'content', 'utf8');
      seedFileStateCache(filePath, 'content');

      const invocation = tool.build({
        file_path: filePath,
        old_string: 'not-found',
        new_string: 'new',
      });
      const result = await invocation.execute(new AbortController().signal);
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(result.llmContent).toContain('Use Read to inspect the target lines');
      expect(result.llmContent).toContain(
        'preserving tabs, spaces, and line breaks',
      );
      expect(result.llmContent).toContain('Strip the line number and tab prefix');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('content');
    });

    // 【補足】モデルが '\\u2603' のような Unicode エスケープを書いて一致しなかった場合は、
    // Read が表示したとおりの文字やエスケープを写すよう案内する。buildAndExecute は build と execute をまとめて行う。
    it('explains how to retry an unmatched Unicode escape', async () => {
      fs.writeFileSync(filePath, 'content', 'utf8');
      seedFileStateCache(filePath, 'content');

      const result = await tool.buildAndExecute(
        {
          file_path: filePath,
          old_string: '\\u2603',
          new_string: 'new',
        },
        new AbortController().signal,
      );

      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(result.llmContent).toContain(
        'copy the characters or escape sequences as shown by Read',
      );
    });

    it('returns EDIT_EXPECTED_OCCURRENCE_MISMATCH when multiple matches exist', async () => {
      fs.writeFileSync(filePath, 'one one two', 'utf8');
      seedFileStateCache(filePath, 'one one two');

      const invocation = tool.build({
        file_path: filePath,
        old_string: 'one',
        new_string: 'new',
      });
      const result = await invocation.execute(new AbortController().signal);
      expect(result.error?.type).toBe(
        ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      );
      expect(result.llmContent).toContain('Found 2 matches');
      expect(result.llmContent).toContain('include enough surrounding context');
      expect(result.llmContent).toContain('set replace_all to true');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('one one two');
    });
  });

  // 【補足】new_string を空にした「削除」の境界条件のテスト群。
  // 一致した文字列だけを削除し、その後ろの改行は（old_string に含まれていない限り）残す。
  // 行ごと削除のつもりで改行まで消してしまったり、逆に余計な行を消したりしないことを確認する。
  describe('empty replacement', () => {
    it('preserves all four lines when deleting the two reported substrings', async () => {
      const filePath = path.join(rootDir, 'reported-deletion.txt');
      const content = '第一行 删除我\n第二行\nHello REMOVE\nWorld\n';
      fs.writeFileSync(filePath, content, 'utf8');
      seedFileStateCache(filePath, content);

      for (const old_string of ['删除我', 'REMOVE']) {
        const result = await tool.buildAndExecute(
          { file_path: filePath, old_string, new_string: '' },
          new AbortController().signal,
        );
        expect(result.error).toBeUndefined();
      }

      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        '第一行 \n第二行\nHello \nWorld\n',
      );
    });

    // 【補足】$name はテストケースオブジェクトの name プロパティをテスト名に埋め込む vitest の書き方。
    it.each([
      {
        name: 'preserves the newline after a whole-line match',
        content: 'foo\nkeep\n',
        oldString: 'foo',
        expected: '\nkeep\n',
      },
      {
        name: 'deletes a newline only when it is part of the match',
        content: 'foo\n\nkeep\n',
        oldString: 'foo\n',
        expected: '\nkeep\n',
      },
      {
        name: 'preserves CRLF line endings and the BOM',
        content: '\uFEFFprefix foo\r\nkeep\r\n',
        oldString: 'foo',
        expected: '\uFEFFprefix \r\nkeep\r\n',
      },
      {
        name: 'deletes a final substring without a trailing newline',
        content: 'keep\nfoo',
        oldString: 'foo',
        expected: 'keep\n',
      },
      {
        name: 'preserves newlines after adjacent replace_all matches',
        content: 'foofoo\nfoo\nkeep foo here\nfoo',
        oldString: 'foo',
        replaceAll: true,
        expected: '\n\nkeep  here\n',
      },
    ])('$name', async ({ content, oldString, replaceAll, expected }) => {
      const filePath = path.join(rootDir, 'deletion-boundary.txt');
      fs.writeFileSync(filePath, content, 'utf8');
      seedFileStateCache(filePath, content);

      const result = await tool.buildAndExecute(
        {
          file_path: filePath,
          old_string: oldString,
          new_string: '',
          replace_all: replaceAll,
        },
        new AbortController().signal,
      );

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(expected);
    });

    // 【補足】実際の書き込みと、calculateReplacement（差分表示・事前計算用）が同じ削除結果になることを確認する。
    it('uses the same exact deletion in replacement calculation', async () => {
      const result = await calculateReplacement(mockConfig, {
        currentContent: 'foo\nkeep foo here\nfoo',
        params: {
          file_path: path.join(rootDir, 'calculated-deletion.txt'),
          old_string: 'foo',
          new_string: '',
          replace_all: true,
        },
        abortSignal: new AbortController().signal,
      });

      expect(result.occurrences).toBe(3);
      expect(result.newContent).toBe('\nkeep  here\n');
    });
  });

  // 【補足】replace_all の成否をテーブル駆動で確認する。失敗ケースではファイル内容が変わらないことも確認する。
  // 分割代入の `replacement = 'bar'` は、ケースに replacement が無い場合の既定値。
  describe('replace_all', () => {
    const testFile = 'replacements_test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it.each([
      {
        name: 'succeeds when replace_all is true and there are multiple occurrences',
        content: 'foo foo foo',
        replace_all: true,
        shouldSucceed: true,
        finalContent: 'bar bar bar',
      },
      {
        name: 'deletes every occurrence when matches have different line endings',
        content: 'foo\nkeep foo here\nfoo',
        replace_all: true,
        replacement: '',
        shouldSucceed: true,
        finalContent: '\nkeep  here\n',
      },
      {
        name: 'rejects multiple matches when replace_all is false',
        content: 'foo foo foo',
        replace_all: false,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      },
      {
        name: 'fails when there are no occurrences',
        content: 'baz',
        replace_all: true,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
      },
    ])(
      'should $name',
      async ({
        content,
        replace_all,
        replacement = 'bar',
        shouldSucceed,
        finalContent,
        expectedError,
      }) => {
        fs.writeFileSync(filePath, content, 'utf8');
        seedFileStateCache(filePath, content);

        const params: EditToolParams = {
          file_path: filePath,
          old_string: 'foo',
          new_string: replacement,
          replace_all,
        };
        const invocation = tool.build(params);
        const result = await invocation.execute(new AbortController().signal);

        if (shouldSucceed) {
          expect(result.error).toBeUndefined();
          expect(fs.readFileSync(filePath, 'utf8')).toBe(finalContent);
        } else {
          expect(result.error?.type).toBe(expectedError);
          expect(fs.readFileSync(filePath, 'utf8')).toBe(content);
        }
      },
    );
  });

  // 【補足】JIT コンテキスト探索（編集したファイルの場所に応じた追加指示の読み込み）は、
  // 編集が成功したときだけ行い、失敗した編集では呼ばないことを確認する。
  describe('JIT context discovery', () => {
    it('does not trigger JIT discovery on a failed edit', async () => {
      const { discoverJitContext } = await import('./jit-context.js');
      vi.mocked(discoverJitContext).mockClear();

      const filePath = path.join(rootDir, 'jit-disabled-edit-test.txt');
      fs.writeFileSync(filePath, 'some old text here', 'utf8');
      seedFileStateCache(filePath, 'some old text here');

      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'nonexistent',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(discoverJitContext).not.toHaveBeenCalled();
    });
  });

  // 【補足】プランモード中の書き込み先のテスト群。
  // プランモードではソースコードを変更させないため、通常のファイルへの編集は plans ディレクトリ内の
  // 同名ファイルへリダイレクトされる。一方、自動メモリへの編集はリダイレクトせずそのまま許可する。
  describe('plan mode', () => {
    // 【補足】root/test-file.txt を編集しようとすると、実際には plans/test-file.txt が編集されることを確認する。
    it('allows edits to the plans directory when plan mode is enabled', async () => {
      const mockProjectTempDir = path.join(tempDir, 'project');
      fs.mkdirSync(mockProjectTempDir);
      vi.mocked(mockConfig.storage.getProjectTempDir).mockReturnValue(
        mockProjectTempDir,
      );

      const plansDir = path.join(mockProjectTempDir, 'plans');
      fs.mkdirSync(plansDir);

      vi.mocked(mockConfig.isPlanMode).mockReturnValue(true);
      vi.mocked(mockConfig.storage.getPlansDir).mockReturnValue(plansDir);

      const filePath = path.join(rootDir, 'test-file.txt');
      const planFilePath = path.join(plansDir, 'test-file.txt');
      const initialContent = 'some initial content';
      fs.writeFileSync(planFilePath, initialContent, 'utf8');
      seedFileStateCache(planFilePath, initialContent);

      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'initial',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toMatch(/Successfully modified file/);
      expect(fs.readFileSync(planFilePath, 'utf8')).toBe('some new content');
    });

    // 【補足】メモリファイルはプランモード中でも直接編集され、plans 側の同名ファイル（draft plan）は変わらない。
    it('allows memory edits and bypasses the plan-file redirect', async () => {
      const mockProjectTempDir = path.join(tempDir, 'project');
      fs.mkdirSync(mockProjectTempDir);
      vi.mocked(mockConfig.storage.getProjectTempDir).mockReturnValue(
        mockProjectTempDir,
      );

      const plansDir = path.join(mockProjectTempDir, 'plans');
      fs.mkdirSync(plansDir);

      vi.mocked(mockConfig.isPlanMode).mockReturnValue(true);
      vi.mocked(mockConfig.storage.getPlansDir).mockReturnValue(plansDir);

      const memoryFilePath = path.join(memoryDir, 'preference.md');
      const planFilePath = path.join(plansDir, 'preference.md');
      fs.writeFileSync(memoryFilePath, 'some old memory', 'utf8');
      fs.writeFileSync(planFilePath, 'draft plan', 'utf8');
      seedFileStateCache(memoryFilePath, 'some old memory');

      const params: EditToolParams = {
        file_path: memoryFilePath,
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toMatch(/Successfully modified file/);
      expect(fs.readFileSync(memoryFilePath, 'utf8')).toBe('some new memory');
      expect(fs.readFileSync(planFilePath, 'utf8')).toBe('draft plan');
    });
  });
});
