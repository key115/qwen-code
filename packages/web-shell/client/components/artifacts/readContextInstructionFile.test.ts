// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities, DaemonClient } from '@qwen-code/sdk/daemon';
import { readContextInstructionFile } from './readContextInstructionFile';

// 【補足】このファイルの役割: readContextInstructionFile.ts の readContextInstructionFile()（QWEN.md や
// AGENTS.md などのコンテキスト指示ファイルを読み取り専用プレビュー用に読み込む関数。App.tsx の
// openMemoryFilePreview() から呼ばれる）のテスト。読み込み経路の振り分けが正しいかを中心に検証する:
// - セッションが属するワークスペースのファイル → そのワークスペースのファイル読み込みルート
//   （主ワークスペースなら client.readWorkspaceFile、副ワークスペースなら client.workspaceByCwd(cwd) 経由）
// - ワークスペース外のパス → グローバルなメモリファイルとして client.workspaceMemory() 経由
// 別ワークスペースのファイルを主ワークスペースのルートで読もうとしない（サンドボックス境界を越えない）ことが要点。
//
// 【補足】capabilities は主 '/a' と副 '/b' の 2 ワークスペースを持つ daemon を模倣する。
// `as unknown as 型` は必要なプロパティだけ持つオブジェクトを型に合わせる二段キャスト（テスト用の割り切り）。

const capabilities = {
  workspaceCwd: '/a',
  workspaces: [
    { id: 'a', cwd: '/a', primary: true, trusted: true },
    { id: 'b', cwd: '/b', primary: false, trusted: true },
  ],
} as unknown as DaemonCapabilities;

interface ClientOptions {
  workspaceTruncated?: boolean;
  memoryFiles?: Array<{ path: string; content?: string; truncated?: boolean }>;
}

// 【補足】DaemonClient のモックを作る。主/副ワークスペースの読み込み関数は「どちらのルートで読んだか」が
// 内容（'primary:' / 'secondary:' 接頭辞）から分かるようにしてある。各 vi.fn() を返すので、
// テスト側で「どのルートが呼ばれ、どれが呼ばれなかったか」を検証できる。
function makeClient(options: ClientOptions = {}) {
  const primaryRead = vi.fn(async (path: string) => ({
    content: `primary:${path}`,
    truncated: options.workspaceTruncated ?? false,
  }));
  const secondaryRead = vi.fn(async (path: string) => ({
    content: `secondary:${path}`,
    truncated: options.workspaceTruncated ?? false,
  }));
  const memory = vi.fn(async () => ({
    files: options.memoryFiles ?? [
      { path: '/home/u/.qwen/QWEN.md', content: 'global content' },
    ],
  }));
  const byCwd = vi.fn(() => ({ readWorkspaceFile: secondaryRead }));
  const client = {
    readWorkspaceFile: primaryRead,
    workspaceMemory: memory,
    workspaceByCwd: byCwd,
  } as unknown as DaemonClient;
  return { client, primaryRead, secondaryRead, memory, byCwd };
}

describe('readContextInstructionFile', () => {
  // 【補足】副ワークスペース '/b' のファイルは workspaceByCwd('/b') の読み込みルートで読み、
  // 上限 256 KiB を指定すること、主ルートやメモリルートは呼ばれないことを確認する。
  it('reads a secondary workspace file through its own route, never the primary', async () => {
    const { client, primaryRead, secondaryRead, byCwd, memory } = makeClient();
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/b',
      '/b/AGENTS.md',
    );
    expect(result.content).toBe('secondary:/b/AGENTS.md');
    expect(result.truncated).toBe(false);
    expect(byCwd).toHaveBeenCalledWith('/b');
    expect(secondaryRead).toHaveBeenCalledWith('/b/AGENTS.md', {
      maxBytes: 256 * 1024,
    });
    expect(primaryRead).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
  });

  // 【補足】副ワークスペース配下の深い階層のファイルも同じ副ワークスペースのルートで読むことを確認する。
  it('reads a nested secondary workspace file through the same qualified route', async () => {
    const { client, primaryRead, secondaryRead } = makeClient();
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/b',
      '/b/packages/foo/AGENTS.md',
    );
    expect(result.content).toBe('secondary:/b/packages/foo/AGENTS.md');
    expect(primaryRead).not.toHaveBeenCalled();
    expect(secondaryRead).toHaveBeenCalledOnce();
  });

  // 【補足】主ワークスペースのファイルは client.readWorkspaceFile（主ルート）で読み、workspaceByCwd は使わない。
  it('reads a primary workspace file through the primary route', async () => {
    const { client, primaryRead, byCwd } = makeClient();
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/a',
      '/a/AGENTS.md',
    );
    expect(result.content).toBe('primary:/a/AGENTS.md');
    expect(primaryRead).toHaveBeenCalledOnce();
    expect(byCwd).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース外のグローバルメモリファイル（~/.qwen/QWEN.md）は workspaceMemory({ includeContent: true })
  // で取得した一覧から内容を取り出すことを確認する。
  it('reads a global memory file through the memory route', async () => {
    const { client, primaryRead, secondaryRead, memory } = makeClient();
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/a',
      '/home/u/.qwen/QWEN.md',
    );
    expect(result.content).toBe('global content');
    expect(result.truncated).toBe(false);
    expect(memory).toHaveBeenCalledWith({ includeContent: true });
    expect(primaryRead).not.toHaveBeenCalled();
    expect(secondaryRead).not.toHaveBeenCalled();
  });

  // 【補足】登録されていないワークスペース '/c' を指定した場合は、どのルートも呼ばずにエラーにする（fail closed）。
  it('rejects a file whose workspace is not a registered owner', async () => {
    const { client, primaryRead, secondaryRead, memory } = makeClient();
    await expect(
      readContextInstructionFile(client, capabilities, '/c', '/c/AGENTS.md'),
    ).rejects.toThrow('workspace');
    expect(primaryRead).not.toHaveBeenCalled();
    expect(secondaryRead).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース外のパスでも、読み込み済みメモリファイル一覧に無いものは読ませない（任意ファイル読み取りの防止）。
  it('fails when a global path is not a loaded memory file', async () => {
    const { client } = makeClient();
    await expect(
      readContextInstructionFile(
        client,
        capabilities,
        '/a',
        '/home/u/.qwen/other.md',
      ),
    ).rejects.toThrow('No readable memory file');
  });

  // 【補足】git worktree（.qwen/worktrees/ 配下）にある指示ファイルは、登録済みのワークスペース '/repo' を
  // 所有者として主ルートで読めること、一方 worktree のディレクトリ自体は登録ワークスペースではないので
  // それを cwd として指定するとエラーになることを確認する。
  it('opens a worktree instruction file through the registered admission root', async () => {
    const repoCapabilities = {
      workspaceCwd: '/repo',
      workspaces: [{ id: 'repo', cwd: '/repo', primary: true, trusted: true }],
    } as unknown as DaemonCapabilities;
    const worktreeFile = '/repo/.qwen/worktrees/task/AGENTS.md';
    const { client, primaryRead, byCwd } = makeClient();

    const result = await readContextInstructionFile(
      client,
      repoCapabilities,
      '/repo',
      worktreeFile,
    );
    expect(result.content).toBe(`primary:${worktreeFile}`);
    expect(primaryRead).toHaveBeenCalledWith(worktreeFile, {
      maxBytes: 256 * 1024,
    });
    expect(byCwd).not.toHaveBeenCalled();

    await expect(
      readContextInstructionFile(
        client,
        repoCapabilities,
        '/repo/.qwen/worktrees/task',
        worktreeFile,
      ),
    ).rejects.toThrow('workspace');
  });

  it('reads a file under a filesystem-root workspace through the file route', async () => {
    // owner.cwd '/' must not double the separator and miss every file.
    // 所有ワークスペースの cwd が '/'（ファイルシステムのルート）のとき、区切り文字を二重（'//'）にして
    // すべてのファイルを「配下ではない」と誤判定してはならない。
    const rootCapabilities = {
      workspaceCwd: '/',
      workspaces: [{ id: 'root', cwd: '/', primary: true, trusted: true }],
    } as unknown as DaemonCapabilities;
    const { client, primaryRead, memory } = makeClient();
    const result = await readContextInstructionFile(
      client,
      rootCapabilities,
      '/',
      '/x/AGENTS.md',
    );
    expect(result.content).toBe('primary:/x/AGENTS.md');
    expect(primaryRead).toHaveBeenCalledWith('/x/AGENTS.md', {
      maxBytes: 256 * 1024,
    });
    expect(memory).not.toHaveBeenCalled();
  });

  // 【補足】ファイルルートが返した truncated（先頭だけ返した）フラグが結果に引き継がれることを確認する。
  it('surfaces truncation from the workspace file route', async () => {
    const { client } = makeClient({ workspaceTruncated: true });
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/a',
      '/a/AGENTS.md',
    );
    expect(result.content).toBe('primary:/a/AGENTS.md');
    expect(result.truncated).toBe(true);
  });

  // 【補足】メモリルート経由でも truncated フラグが結果に引き継がれることを確認する。
  it('surfaces truncation from the memory route', async () => {
    const { client } = makeClient({
      memoryFiles: [
        { path: '/home/u/.qwen/QWEN.md', content: 'global', truncated: true },
      ],
    });
    const result = await readContextInstructionFile(
      client,
      capabilities,
      '/a',
      '/home/u/.qwen/QWEN.md',
    );
    expect(result.content).toBe('global');
    expect(result.truncated).toBe(true);
  });

  it('distinguishes a listed memory file whose text is withheld from a missing one', async () => {
    // The route keeps the entry but omits content for non-UTF-8 bytes.
    // メモリルートは、UTF-8 として読めないバイト列のファイルについてはエントリを残したまま content を省く。
    // 【補足】そのため「一覧に無い」場合とは別の、UTF-8 で読めない旨のエラーメッセージになることを確認する。
    const { client } = makeClient({
      memoryFiles: [{ path: '/home/u/.qwen/QWEN.md' }],
    });
    await expect(
      readContextInstructionFile(
        client,
        capabilities,
        '/a',
        '/home/u/.qwen/QWEN.md',
      ),
    ).rejects.toThrow('could not be read as UTF-8');
  });
});
