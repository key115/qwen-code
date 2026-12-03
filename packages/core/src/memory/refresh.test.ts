/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  setMemoryFilename,
} from '../utils/memory-constants.js';
import {
  didWriteManagedMemory,
  didWriteProjectContextFile,
  refreshMemoryAfterManagedWrite,
  refreshMemoryInstruction,
  type MemoryWriteCandidate,
} from './refresh.js';

// 【補足】このファイルの役割: refresh.ts のユニットテスト。refresh.ts は、ツール呼び出し
// （write_file / edit）がメモリファイルやプロジェクトのコンテキストファイル（QWEN.md 等）を
// 書き換えたかを判定し、書き換えていれば (1) メモリのインデックスを再構築 (2) 階層メモリと
// システム指示（system instruction）を再読み込みする。
// 本番の呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts、
// packages/cli/src/ui/opentui/live-session.ts、packages/cli/src/services/interactive-mod-tool-observer.ts。
// テストでは一時ディレクトリと環境変数 QWEN_CODE_MEMORY_BASE_DIR でメモリの保存先を隔離する。

// 【補足】indexer.js は部分モック: importOriginal で本物のモジュールを取り込み、インデックス
// 再構築の 2 関数だけ vi.fn() に差し替える（実際のファイル書き込みを避け、呼び出し有無・順序だけ見る）。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より前に評価される。
vi.mock('./indexer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./indexer.js')>()),
  rebuildManagedAutoMemoryIndex: vi.fn(),
  rebuildUserAutoMemoryIndex: vi.fn(),
}));

// 【補足】refresh.ts が使う Config のメソッドだけを持つ最小のフェイク。
// `as unknown as Config` は一度 unknown を経由する二段キャスト（TypeScript は構造的型付けなので、
// 必要なメンバーが足りないオブジェクトを直接 Config にキャストするとエラーになるため）。
// managed=false で「管理メモリが使えない」環境を再現する。
function createConfig(projectRoot: string, managed = true): Config {
  return {
    isManagedMemoryAvailable: vi.fn().mockReturnValue(managed),
    getProjectRoot: vi.fn().mockReturnValue(projectRoot),
    refreshHierarchicalMemory: vi.fn().mockResolvedValue(undefined),
    getLlmClient: vi.fn().mockReturnValue({
      refreshSystemInstruction: vi.fn().mockResolvedValue(undefined),
    }),
  } as unknown as Config;
}

// 【補足】MemoryWriteCandidate（ツール名・引数・実行ステータス）を組み立てるヘルパー。
// writeFile は write_file ツールの成功（既定）呼び出しを作る短縮形。
const toolCall = (
  toolName: string,
  args: Record<string, unknown>,
  status = 'success',
): MemoryWriteCandidate => ({ toolName, args, status });
const writeFile = (file_path: string, status = 'success') =>
  toolCall('write_file', { file_path }, status);

// 【補足】「階層メモリの再読み込み」と「システム指示の再生成」がそれぞれちょうど 1 回呼ばれたことを確認する。
function expectRefreshedOnce(config: Config) {
  expect(config.refreshHierarchicalMemory).toHaveBeenCalledTimes(1);
  expect(config.getLlmClient().refreshSystemInstruction).toHaveBeenCalledTimes(
    1,
  );
}

function expectNotRefreshed(config: Config) {
  expect(config.refreshHierarchicalMemory).not.toHaveBeenCalled();
  expect(rebuildManagedAutoMemoryIndex).not.toHaveBeenCalled();
}

describe('managed memory refresh helper', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  // 【補足】単一の候補で didWriteManagedMemory / didWriteProjectContextFile を呼ぶ短縮ヘルパー。
  // projectRoot は beforeEach で毎回再代入されるため、クロージャで実行時に参照する。
  const wroteMemory = (call: MemoryWriteCandidate) =>
    didWriteManagedMemory([call], projectRoot);
  const wroteContext = (call: MemoryWriteCandidate) =>
    didWriteProjectContextFile([call], projectRoot);
  const memoryPath = (name: string) =>
    path.join(getAutoMemoryRoot(projectRoot), name);

  // 【補足】準備: 一時ディレクトリ作成 → メモリ保存先の環境変数を一時ディレクトリへ向ける →
  // パス解決キャッシュをクリア（環境変数変更を反映させるため）→ モックを初期化 →
  // コンテキストファイル名を既定（QWEN.md と AGENTS.md）に戻す。afterEach で環境変数を元に戻す。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-refresh-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    vi.mocked(rebuildManagedAutoMemoryIndex).mockReset();
    vi.mocked(rebuildUserAutoMemoryIndex).mockReset();
    vi.mocked(rebuildManagedAutoMemoryIndex).mockResolvedValue('');
    vi.mocked(rebuildUserAutoMemoryIndex).mockResolvedValue('');
    setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】成功した書き込みかつ個人（private）の管理メモリ配下のパスだけを true と判定することを検証。
  // 失敗ステータス、プロジェクトの通常ファイル、チーム共有メモリ（.qwen/team-memory）は false。
  it('detects successful private managed-memory writes only', () => {
    const memoryFile = memoryPath('project.md');
    const teamFile = path.join(
      projectRoot,
      '.qwen',
      'team-memory',
      'shared.md',
    );

    expect(wroteMemory(writeFile(memoryFile))).toBe(true);
    expect(
      wroteMemory(toolCall('edit', { file_path: memoryFile }, 'error')),
    ).toBe(false);
    expect(wroteMemory(writeFile(path.join(projectRoot, 'src/file.ts')))).toBe(
      false,
    );
    expect(wroteMemory(writeFile(teamFile))).toBe(false);
  });

  // 【補足】旧ツール名 'replace'（edit の別名）や、引数名 target_file（file_path の代替）でも判定できることを検証。
  it('supports legacy edit names and alternate file path arguments', () => {
    const memoryFile = memoryPath('project.md');

    expect(wroteMemory(toolCall('replace', { target_file: memoryFile }))).toBe(
      true,
    );
  });

  // 【補足】プロジェクト直下のコンテキストファイル（QWEN.md / AGENTS.md）への成功した書き込みだけを検出する。
  // 相対パスはプロジェクトルート基準で解決される。サブディレクトリ（docs/QWEN.md）や
  // プロジェクト外（../QWEN.md）、失敗ステータス、無関係なファイルは false。
  it('detects successful project context file writes only', () => {
    const contextFile = path.join(projectRoot, DEFAULT_CONTEXT_FILENAME);

    expect(wroteContext(writeFile(contextFile))).toBe(true);
    expect(
      wroteContext(toolCall('edit', { file_path: DEFAULT_CONTEXT_FILENAME })),
    ).toBe(true);
    expect(
      wroteContext(
        toolCall('replace', { target_file: DEFAULT_CONTEXT_FILENAME }),
      ),
    ).toBe(true);
    expect(
      wroteContext(writeFile(path.join(projectRoot, AGENT_CONTEXT_FILENAME))),
    ).toBe(true);
    expect(wroteContext(writeFile(contextFile, 'error'))).toBe(false);
    expect(wroteContext(writeFile(path.join(projectRoot, 'notes.md')))).toBe(
      false,
    );
    expect(
      wroteContext(writeFile(path.join('docs', DEFAULT_CONTEXT_FILENAME))),
    ).toBe(false);
    expect(
      wroteContext(
        writeFile(path.join(projectRoot, '..', DEFAULT_CONTEXT_FILENAME)),
      ),
    ).toBe(false);
  });

  // 【補足】setMemoryFilename で設定したファイル名だけが対象になり、既定名は対象外になることを検証。
  it('detects configured project context file writes', () => {
    setMemoryFilename('PROJECT_CONTEXT.md');

    expect(
      wroteContext(writeFile(path.join(projectRoot, 'PROJECT_CONTEXT.md'))),
    ).toBe(true);
    expect(
      wroteContext(writeFile(path.join(projectRoot, DEFAULT_CONTEXT_FILENAME))),
    ).toBe(false);
  });

  // 【補足】プロジェクトメモリとユーザーメモリの両方に書き込んだ場合、両方のインデックスを再構築し、
  // その後で指示を再読み込みすることを検証する。owner（起動ディレクトリ・メモリ基準ディレクトリ）が
  // rebuildManagedAutoMemoryIndex に引き渡されること、invocationCallOrder（モック呼び出しの
  // 通し番号）で「再構築 → 再読み込み」の順序であることも確認する。順序が逆だと古いインデックスが
  // システム指示に入ってしまう。
  it('rebuilds touched indexes before refreshing the live instruction', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', undefined);
    const config = createConfig(projectRoot);
    const owner = {
      cwd: path.join(tempDir, 'launch'),
      memoryBaseDir: path.join(tempDir, 'launch-memory'),
    };
    config.getProjectMemoryOwner = () => owner;
    const projectFile = path.join(
      getAutoMemoryRoot(projectRoot, owner),
      'project.md',
    );
    const userFile = path.join(getUserAutoMemoryRoot(), 'user.md');

    await expect(
      refreshMemoryAfterManagedWrite(config, [
        writeFile(projectFile),
        toolCall('edit', { file_path: userFile }),
      ]),
    ).resolves.toBe(true);

    expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
      projectRoot,
      owner,
    );
    expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);
    expectRefreshedOnce(config);
    expect(
      vi.mocked(rebuildManagedAutoMemoryIndex).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(config.refreshHierarchicalMemory).mock.invocationCallOrder[0],
    );
  });

  // 【補足】インデックス再構築が失敗（reject）しても、例外を握りつぶして再読み込みは続行することを検証。
  it('keeps refreshing when index rebuild fails', async () => {
    vi.mocked(rebuildManagedAutoMemoryIndex).mockRejectedValueOnce(
      new Error('index failed'),
    );
    const config = createConfig(projectRoot);

    await expect(
      refreshMemoryAfterManagedWrite(config, [writeFile(memoryPath('x.md'))]),
    ).resolves.toBe(true);

    expectRefreshedOnce(config);
  });

  // 【補足】階層メモリの再読み込みが失敗しても、システム指示の再生成は実行されることを検証（2 段階は独立した try/catch）。
  it('keeps refreshing the system instruction when hierarchical refresh fails', async () => {
    const config = createConfig(projectRoot);
    vi.mocked(config.refreshHierarchicalMemory).mockRejectedValueOnce(
      new Error('hierarchical refresh failed'),
    );

    await expect(refreshMemoryInstruction(config)).resolves.toBeUndefined();

    expectRefreshedOnce(config);
  });

  // 【補足】管理メモリが利用不可なら何もせず false を返すことを検証。
  it('returns false without refreshing when managed memory is unavailable', async () => {
    const config = createConfig(projectRoot, false);

    await expect(
      refreshMemoryAfterManagedWrite(config, [writeFile(memoryPath('x.md'))]),
    ).resolves.toBe(false);

    expectNotRefreshed(config);
  });

  // 【補足】事前判定（ここでは getProjectRoot）で例外が出ても呼び出し元へ投げず、false を返すことを検証。
  // mockImplementationOnce は次の 1 回だけ実装を差し替える。
  it('returns false when refresh guard evaluation throws', async () => {
    const config = createConfig(projectRoot);
    vi.mocked(config.getProjectRoot).mockImplementationOnce(() => {
      throw new Error('project root unavailable');
    });

    await expect(
      refreshMemoryAfterManagedWrite(config, [writeFile(memoryPath('x.md'))]),
    ).resolves.toBe(false);

    expectNotRefreshed(config);
  });
});
