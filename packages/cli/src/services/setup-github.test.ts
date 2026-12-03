/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitUtils from '../utils/gitUtils.js';
import {
  GITHUB_WORKFLOW_PATHS,
  MAX_WORKFLOW_DOWNLOAD_BYTES,
  SetupGithubError,
  setupGithub,
  updateGitignore,
  type SetupGithubFileOps,
} from './setup-github.js';

// 【補足】このファイルの役割: ./setup-github.ts（`/setup-github` コマンドの本体）の単体テスト。
// setupGithub() は「GitHub リポジトリ確認 → Git ルート取得 → 最新リリースタグ取得 → ワークフローを全件ダウンロード
// → .gitignore 更新 → .github/workflows/ へ書き込み」を行う。ここでは次を検証する:
//   - プロキシ設定がリリース取得とダウンロードの両方に使われること
//   - 失敗（リリース取得・ダウンロード・サイズ超過）時は何も書き込まないこと（中途半端な状態を残さない）
//   - 書き込み可否チェック、ワークスペース外の Git ルート拒否、部分失敗の報告、.gitignore の冪等な更新
// 呼び出し元: packages/cli/src/ui/commands/setupGithubCommand.ts（TUI）と
// packages/cli/src/serve/routes/workspace-setup-github.ts（デーモンの HTTP ルート）。
//
// 【補足】モックの構成:
//   - gitUtils: Git/GitHub への問い合わせ（実際の git コマンドや GitHub API 呼び出し）をすべて差し替える
//   - undici の ProxyAgent: プロキシ経由通信用のエージェント。生成回数と引数を検証するため { proxy } を返す偽物にする
//   - writeStderrLine: 標準エラー出力への警告。出力内容の検証用
//   - fetch は setupGithub の fetchImpl オプションで注入する（グローバル fetch を書き換えずに済む依存性注入）
const mockProxyAgent = vi.hoisted(() => vi.fn((proxy: string) => ({ proxy })));
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../utils/gitUtils.js', () => ({
  isGitHubRepositoryAsync: vi.fn(),
  getGitRepoRootAsync: vi.fn(),
  getLatestGitHubRelease: vi.fn(),
  getGitHubRepoInfoAsync: vi.fn(),
}));

vi.mock('undici', () => ({
  ProxyAgent: mockProxyAgent,
}));

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

// 【補足】HTTP 200 で指定テキストを返す Response を作るヘルパー（Response は Node.js 組み込みの Fetch API クラス）。
function okResponse(text: string): Response {
  return new Response(text, { status: 200 });
}

describe('setupGithub service', () => {
  let scratchDir = '';

  // 【補足】各テストの前にモックをリセットし、「GitHub リポジトリで、Git ルートは一時ディレクトリ、
  // 最新リリースは v1.2.3、リポジトリは owner/repo」という成功前提の状態を作る。
  // vi.resetAllMocks() は実装まで消すので、ProxyAgent のモック実装はここで再設定している。
  beforeEach(async () => {
    vi.resetAllMocks();
    mockProxyAgent.mockImplementation((proxy: string) => ({ proxy }));
    scratchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'setup-github-service-'),
    );
    vi.mocked(gitUtils.isGitHubRepositoryAsync).mockResolvedValue(true);
    vi.mocked(gitUtils.getGitRepoRootAsync).mockResolvedValue(scratchDir);
    vi.mocked(gitUtils.getLatestGitHubRelease).mockResolvedValue('v1.2.3');
    vi.mocked(gitUtils.getGitHubRepoInfoAsync).mockResolvedValue({
      owner: 'owner',
      repo: 'repo',
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (scratchDir) await fsp.rm(scratchDir, { recursive: true, force: true });
  });

  // 【補足】正常系。プロキシ指定時に次を確認する:
  //   1. リリース取得にもプロキシが渡される
  //   2. ProxyAgent は 1 回だけ作られ、全ダウンロードで同じ dispatcher（通信エージェント）が共有される
  //   3. 全ワークフローがダウンロードされ、.github/workflows/ に書き込まれる
  //   4. 結果に Secrets 設定ページの URL と .gitignore の作成結果（created）が入る
  // dispatcher は undici 独自の fetch オプションなので、標準の RequestInit 型に足した型で取り出している。
  it('downloads latest release workflows with configured proxy', async () => {
    const dispatchers: unknown[] = [];
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        dispatchers.push(
          (init as RequestInit & { dispatcher?: unknown }).dispatcher,
        );
        return okResponse(`body:${path.basename(String(input))}`);
      },
    ) as unknown as typeof fetch;

    const result = await setupGithub({
      cwd: scratchDir,
      workspaceRoot: scratchDir,
      proxy: 'http://proxy.local:8080',
      fetchImpl,
    });

    expect(gitUtils.getLatestGitHubRelease).toHaveBeenCalledWith(
      'http://proxy.local:8080',
    );
    expect(mockProxyAgent).toHaveBeenCalledTimes(1);
    expect(mockProxyAgent).toHaveBeenCalledWith('http://proxy.local:8080');
    expect(fetchImpl).toHaveBeenCalledTimes(GITHUB_WORKFLOW_PATHS.length);
    expect(dispatchers).toHaveLength(GITHUB_WORKFLOW_PATHS.length);
    expect(
      dispatchers.every((dispatcher) => dispatcher === dispatchers[0]),
    ).toBe(true);
    expect(result.releaseTag).toBe('v1.2.3');
    expect(result.secretsUrl).toBe(
      'https://github.com/owner/repo/settings/secrets/actions',
    );
    expect(result.gitignore.status).toBe('created');
    for (const workflow of GITHUB_WORKFLOW_PATHS) {
      const target = path.join(
        scratchDir,
        '.github',
        'workflows',
        path.basename(workflow),
      );
      await expect(fsp.readFile(target, 'utf8')).resolves.toContain(
        path.basename(workflow),
      );
    }
  });

  // 【補足】最新リリースの取得に失敗したら、ダウンロードも書き込みもせずに
  // code=github_release_lookup_failed / status=502（上流サービスの失敗）で中止し、原因を stderr に出すことを確認。
  // toMatchObject は「指定したプロパティだけ一致すればよい」部分一致の検証。
  it('fails before writing when release lookup fails', async () => {
    vi.mocked(gitUtils.getLatestGitHubRelease).mockRejectedValue(
      new Error('offline'),
    );
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    await expect(
      setupGithub({ cwd: scratchDir, workspaceRoot: scratchDir, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'github_release_lookup_failed',
      status: 502,
    });
    await expect(
      fsp.access(path.join(scratchDir, '.github')),
    ).rejects.toBeDefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
    );
  });

  // 【補足】fileOps（デーモンではワークスペースのファイル抽象に差し替わる）の assertCanWrite が
  // 「信頼されていないワークスペース」として拒否した場合、ネットワークアクセス（リリース取得・ダウンロード）より
  // 前に中止されることを確認する。書けないと分かっている場所のために外部通信をしない、という順序の保証。
  it('checks write permission before release lookup and downloads', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const fileOps: SetupGithubFileOps = {
      assertCanWrite: vi.fn(() => {
        throw new SetupGithubError(
          'github_setup_untrusted_workspace',
          'workspace is not trusted',
          403,
        );
      }),
      ensureWorkflowDirectory: vi.fn(async () => {}),
      writeTextFile: vi.fn(async () => ({ sizeBytes: 1 })),
      readTextFile: vi.fn(async () => undefined),
    };

    await expect(
      setupGithub({
        cwd: scratchDir,
        workspaceRoot: scratchDir,
        fetchImpl,
        fileOps,
      }),
    ).rejects.toMatchObject({
      code: 'github_setup_untrusted_workspace',
      status: 403,
    });

    expect(fileOps.assertCanWrite).toHaveBeenCalled();
    expect(gitUtils.getLatestGitHubRelease).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // 【補足】2 つ目のワークフローが 404 になったら、1 つ目が成功していても何も書き込まずに中止することを確認。
  // 全件ダウンロードが揃ってから書き込む設計なので、一部のワークフローだけ入った状態にならない。
  it('does not write when workflow download fails', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(okResponse('first'))
      .mockResolvedValueOnce(
        new Response('missing', { status: 404, statusText: 'Not Found' }),
      ) as unknown as typeof fetch;

    await expect(
      setupGithub({ cwd: scratchDir, workspaceRoot: scratchDir, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'github_workflow_download_failed',
      status: 502,
    });
    await expect(
      fsp.access(path.join(scratchDir, '.github')),
    ).rejects.toBeDefined();
  });

  // 【補足】ダウンロードサイズの上限（MAX_WORKFLOW_DOWNLOAD_BYTES）を 1 バイト超える応答を返し、拒否されることを確認。
  // 2 回目以降の fetch は中断シグナル（abort）が来るまで完了しない Promise を返し、
  // 1 件目の失敗で残りのダウンロードが中断されないとテストが終わらない作りになっている。
  it('rejects oversized workflow downloads before writing', async () => {
    const oversizedChunk = new Uint8Array(MAX_WORKFLOW_DOWNLOAD_BYTES + 1);
    let callCount = 0;
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(oversizedChunk);
                controller.close();
              },
            }),
            { status: 200 },
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      },
    ) as unknown as typeof fetch;

    await expect(
      setupGithub({ cwd: scratchDir, workspaceRoot: scratchDir, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'github_workflow_download_failed',
      status: 502,
    });
    await expect(
      fsp.access(path.join(scratchDir, '.github')),
    ).rejects.toBeDefined();
  });

  // 【補足】並列ダウンロードのうち qwen-invoke.yml が失敗したら、他の進行中のダウンロードに
  // AbortSignal で中断が伝わることを確認（無駄な通信を続けない）。abortedEndpoints に中断された URL が記録される。
  it('aborts sibling workflow downloads after the first download failure', async () => {
    const abortedEndpoints: string[] = [];
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const endpoint = String(input);
        if (endpoint.includes('qwen-invoke.yml')) {
          return new Response('missing', {
            status: 404,
            statusText: 'Not Found',
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedEndpoints.push(endpoint);
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      },
    ) as unknown as typeof fetch;

    await expect(
      setupGithub({ cwd: scratchDir, workspaceRoot: scratchDir, fetchImpl }),
    ).rejects.toThrow(/qwen-invoke\.yml/);

    expect(abortedEndpoints.length).toBeGreaterThan(0);
  });

  // 【補足】.gitignore の更新後にワークフローの書き込みが一部失敗した場合、
  // code=github_workflow_write_failed、partial: true と、そこまでの結果（partialResult、.gitignore は created）を
  // 含む例外になることを確認。呼び出し元がどこまで反映されたかをユーザーに伝えられるようにするため。
  it('reports partial workflow write failure after updating gitignore', async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse('workflow'),
    ) as unknown as typeof fetch;
    const readGitignore = vi.fn(async () => undefined);
    const fileOps: SetupGithubFileOps = {
      ensureWorkflowDirectory: vi.fn(async () => {}),
      writeTextFile: vi.fn(async (_gitRepoRoot, relativePath) => {
        if (relativePath.endsWith('qwen-invoke.yml')) {
          throw new Error('disk full');
        }
        return { sizeBytes: 8 };
      }),
      readTextFile: readGitignore,
    };

    await expect(
      setupGithub({
        cwd: scratchDir,
        workspaceRoot: scratchDir,
        fetchImpl,
        fileOps,
      }),
    ).rejects.toMatchObject({
      code: 'github_workflow_write_failed',
      status: 500,
      partial: true,
      partialResult: expect.objectContaining({
        gitignore: expect.objectContaining({
          path: '.gitignore',
          status: 'created',
        }),
      }),
    });
    expect(readGitignore).toHaveBeenCalled();
  });

  // 【補足】デーモンでワークスペースの世代（generation）が閉じられた（ワークスペースが切り替わった・破棄された）場合、
  // .gitignore 書き込み時のそのエラーは「.gitignore 更新失敗の警告」に握りつぶされず、そのまま再スローされることを確認。
  // 以降のワークフロー用ディレクトリ作成にも進まない（閉じたワークスペースへ書き込み続けない）。
  it('preserves a closed-generation error from the gitignore commit', async () => {
    const generationError = Object.assign(new Error('generation closed'), {
      code: 'workspace_generation_closed',
    });
    const fileOps: SetupGithubFileOps = {
      ensureWorkflowDirectory: vi.fn(async () => {}),
      writeTextFile: vi.fn(async () => {
        throw generationError;
      }),
      readTextFile: vi.fn(async () => undefined),
    };

    await expect(
      setupGithub({
        cwd: scratchDir,
        workspaceRoot: scratchDir,
        fetchImpl: vi.fn(async () =>
          okResponse('workflow'),
        ) as unknown as typeof fetch,
        fileOps,
      }),
    ).rejects.toBe(generationError);
    expect(fileOps.ensureWorkflowDirectory).not.toHaveBeenCalled();
  });

  // 【補足】updateGitignore を 2 回呼んでも結果が同じ（冪等）であることを確認。
  // 1 回目は不足エントリ（gha-creds-*.json）を空行の後に追記して updated、2 回目は全て揃っているので unchanged。
  it('updates gitignore idempotently', async () => {
    const gitignorePath = path.join(scratchDir, '.gitignore');
    await fsp.writeFile(gitignorePath, '.qwen/\nnode_modules/\n');

    const first = await updateGitignore(scratchDir);
    const second = await updateGitignore(scratchDir);

    expect(first.status).toBe('updated');
    expect(second.status).toBe('unchanged');
    await expect(fsp.readFile(gitignorePath, 'utf8')).resolves.toBe(
      '.qwen/\nnode_modules/\n\ngha-creds-*.json\n',
    );
  });

  // 【補足】Git ルートがバインドされたワークスペース（workspaceRoot）と一致しない場合は、
  // code=github_git_root_mismatch / status=400 で拒否することを確認。ワークスペース外への書き込みを防ぐ安全策。
  it('rejects when git root is outside bound workspace', async () => {
    const otherWorkspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'setup-github-other-'),
    );
    try {
      await expect(
        setupGithub({
          cwd: scratchDir,
          workspaceRoot: otherWorkspace,
          fetchImpl: vi.fn() as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({
        code: 'github_git_root_mismatch',
        status: 400,
      });
    } finally {
      await fsp.rm(otherWorkspace, { recursive: true, force: true });
    }
  });

  // 【補足】GitHub リポジトリでない等の失敗も、生の Error ではなく SetupGithubError に包んで投げることを確認
  // （呼び出し側が code/status で HTTP 応答やメッセージに変換できるようにするため）。
  it('wraps setup failures with SetupGithubError', async () => {
    vi.mocked(gitUtils.isGitHubRepositoryAsync).mockResolvedValue(false);

    await expect(
      setupGithub({
        cwd: scratchDir,
        workspaceRoot: scratchDir,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SetupGithubError);
  });
});
