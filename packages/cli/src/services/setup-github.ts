/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/setup-github` コマンドの本体。GitHub リポジトリに
// Qwen Code の GitHub Actions ワークフロー（qwen-code-action リポジトリの最新リリースの examples）を
// ダウンロードして .github/workflows/ に書き込み、.gitignore に必要なエントリを追加する。
// 処理の流れ: 1. GitHub リポジトリか確認 → 2. Git ルート取得（デーモンならワークスペースルートと一致確認）
//   → 3. 最新リリースタグ取得 → 4. 全ワークフローを並列ダウンロード（サイズ上限・タイムアウト付き）
//   → 5. .gitignore 更新 → 6. ワークフロー書き込み → 結果（SetupGithubResult）を返す。
// 呼び出し元: packages/cli/src/ui/commands/setupGithubCommand.ts（TUI のスラッシュコマンド）、
// packages/cli/src/serve/routes/workspace-setup-github.ts（デーモンの HTTP ルート。fileOps を差し替える）、
// packages/cli/src/serve/acp-http/dispatch.ts（ACP over HTTP からの呼び出し）。
// 失敗は SetupGithubError（code と HTTP ステータス相当の status を持つ）で表し、HTTP 応答に変換しやすくしている。

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

import {
  getGitHubRepoInfoAsync,
  getGitRepoRootAsync,
  getLatestGitHubRelease,
  isGitHubRepositoryAsync,
} from '../utils/gitUtils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { loadUndici } from '../utils/load-undici.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

const debugLogger = createDebugLogger('SETUP_GITHUB');

// 【補足】qwen-code-action リポジトリの examples/workflows/ 配下からダウンロードするファイルの相対パス。
// 書き込み時はディレクトリ部分を落とし、ファイル名だけを .github/workflows/ に置く。
export const GITHUB_WORKFLOW_PATHS = [
  'qwen-dispatch/qwen-dispatch.yml',
  'qwen-assistant/qwen-invoke.yml',
  'issue-triage/qwen-triage.yml',
  'issue-triage/qwen-scheduled-triage.yml',
  'pr-review/qwen-review.yml',
];

// 【補足】.gitignore に追加するエントリ。gha-creds-*.json は Actions 実行時に生成されうる認証情報ファイル【推測】で、
// 誤ってコミットしないようにする。MAX_WORKFLOW_DOWNLOAD_BYTES（5 MiB）は 1 ファイルあたりのダウンロード上限。
const GITIGNORE_ENTRIES = ['.qwen/', 'gha-creds-*.json'];
export const MAX_WORKFLOW_DOWNLOAD_BYTES = 5 * 1024 * 1024;

export type GithubSetupGitignoreStatus =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'failed'
  | 'skipped';

export interface GithubSetupWriteMetadata {
  sizeBytes: number;
}

// 【補足】ファイル操作の抽象（Strategy パターン）。既定は下の nodeFileOps（node:fs を直接使用）だが、
// デーモン（serve）ではワークスペースのファイルシステム抽象を使う実装に差し替え、信頼境界や
// 世代（generation）管理を守る。assertCanWrite?() はオプションのメソッドで、書き込み可否を事前に検査する。
export interface SetupGithubFileOps {
  assertCanWrite?(): void;
  ensureWorkflowDirectory(gitRepoRoot: string): Promise<void>;
  writeTextFile(
    gitRepoRoot: string,
    relativePath: string,
    content: string,
  ): Promise<GithubSetupWriteMetadata>;
  readTextFile(
    gitRepoRoot: string,
    relativePath: string,
  ): Promise<string | undefined>;
}

export interface GithubSetupWorkflowResult {
  sourcePath: string;
  path: string;
  status: 'written' | 'failed';
  sizeBytes?: number;
  error?: string;
}

export interface GithubSetupGitignoreResult {
  path: '.gitignore';
  status: GithubSetupGitignoreStatus;
  added?: string[];
  error?: string;
}

// 【補足】処理結果。partial: true は「途中まで書き込んだが失敗した」ことを示す。
// secretsUrl は API キー等をシークレット登録する GitHub 設定画面の URL（取得できた場合のみ）。
export interface SetupGithubResult {
  kind: 'github_setup';
  workspaceCwd: string;
  gitRepoRoot: string;
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: GithubSetupWorkflowResult[];
  gitignore: GithubSetupGitignoreResult;
  warnings: string[];
  partial?: boolean;
}

export interface SetupGithubOptions {
  cwd?: string;
  workspaceRoot?: string;
  proxy?: string;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
  fileOps?: SetupGithubFileOps;
}

// 【補足】機械可読なエラーコード（code）と HTTP ステータス（status: 400/500/502）を持つ例外。
// 途中まで処理が進んでいた場合は partialResult にその時点の結果を持たせ、呼び出し側が何が書かれたかを報告できる。
export class SetupGithubError extends Error {
  readonly code: string;
  readonly status: number;
  readonly partial: boolean;
  readonly partialResult?: SetupGithubResult;

  constructor(
    code: string,
    message: string,
    status: number,
    partialResult?: SetupGithubResult,
  ) {
    super(message);
    this.name = 'SetupGithubError';
    this.code = code;
    this.status = status;
    this.partial = partialResult !== undefined;
    this.partialResult = partialResult;
  }
}

// 【補足】デーモンのワークスペースが閉じられた（世代が終了した）ことを示すエラーかを判定する。
// このエラーは SetupGithubError に包まずにそのまま再スローし、上位（serve 側）に専用の扱いをさせる。
// 定義元: packages/cli/src/serve/workspace-registry.ts（code = 'workspace_generation_closed'）。
// `'code' in error` は in 演算子による型ガードで、以降 error.code へのアクセスが型的に許される。
function isWorkspaceGenerationClosed(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'workspace_generation_closed',
  );
}

// 【補足】既定のファイル操作実装（ローカルの CLI 実行用）。readTextFile はファイルが無ければ undefined を返し、
// それ以外のエラーは再スローする。
const nodeFileOps: SetupGithubFileOps = {
  assertCanWrite(): void {},

  async ensureWorkflowDirectory(gitRepoRoot: string): Promise<void> {
    await fsp.mkdir(path.join(gitRepoRoot, '.github', 'workflows'), {
      recursive: true,
    });
  },

  async writeTextFile(
    gitRepoRoot: string,
    relativePath: string,
    content: string,
  ): Promise<GithubSetupWriteMetadata> {
    const target = path.join(gitRepoRoot, relativePath);
    await fsp.writeFile(target, content, { mode: 0o644 });
    return { sizeBytes: Buffer.byteLength(content, 'utf8') };
  },

  async readTextFile(
    gitRepoRoot: string,
    relativePath: string,
  ): Promise<string | undefined> {
    try {
      return await fsp.readFile(path.join(gitRepoRoot, relativePath), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  },
};

export async function setupGithub(
  options: SetupGithubOptions = {},
): Promise<SetupGithubResult> {
  const cwd = options.cwd ?? process.cwd();
  const fileOps = options.fileOps ?? nodeFileOps;

  if (!(await isGitHubRepositoryAsync({ cwd }))) {
    throw new SetupGithubError(
      'github_repository_not_found',
      'Unable to determine the GitHub repository. /setup-github must be run from a git repository.',
      400,
    );
  }

  let gitRepoRoot: string;
  try {
    gitRepoRoot = await getGitRepoRootAsync({ cwd });
  } catch (error) {
    debugLogger.debug('Failed to get git repo root:', error);
    throw new SetupGithubError(
      'github_repository_not_found',
      'Unable to determine the GitHub repository. /setup-github must be run from a git repository.',
      400,
    );
  }

  // 【補足】デーモンから呼ばれた場合（workspaceRoot 指定あり）は、Git ルートとワークスペースルートが
  // 実パス（シンボリックリンク解決後）で一致することを要求する。サブディレクトリをワークスペースにした場合に
  // ワークスペース外（親の Git ルート）へ書き込むのを防ぐため。
  if (options.workspaceRoot) {
    const [gitRootReal, workspaceReal] = await Promise.all([
      realpathOrResolve(gitRepoRoot),
      realpathOrResolve(options.workspaceRoot),
    ]);
    if (gitRootReal !== workspaceReal) {
      throw new SetupGithubError(
        'github_git_root_mismatch',
        'The Git repository root must match the daemon workspace root.',
        400,
      );
    }
  }

  fileOps.assertCanWrite?.();

  let releaseTag: string;
  try {
    releaseTag = await getLatestGitHubRelease(options.proxy);
  } catch (error) {
    writeStderrLine(
      `qwen setup-github: failed to determine latest qwen-code-action release: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    debugLogger.debug(
      'Failed to determine latest qwen-code-action release:',
      error,
    );
    throw new SetupGithubError(
      'github_release_lookup_failed',
      'Unable to determine the latest qwen-code-action release on GitHub.',
      502,
    );
  }

  const readmeUrl = `https://github.com/QwenLM/qwen-code-action/blob/${releaseTag}/README.md#quick-start`;
  const secretsUrl = await resolveSecretsUrl(cwd);
  const downloads = await downloadWorkflows({
    releaseTag,
    proxy: options.proxy,
    abortSignal: options.abortSignal,
    fetchImpl: options.fetchImpl ?? fetch,
  });

  // 【補足】ここまでで全ダウンロードが成功している（1 つでも失敗すれば例外）ので、書き込み前に部分書き込みは起きない。
  const result: SetupGithubResult = {
    kind: 'github_setup',
    workspaceCwd: options.workspaceRoot ?? gitRepoRoot,
    gitRepoRoot,
    releaseTag,
    readmeUrl,
    ...(secretsUrl ? { secretsUrl } : {}),
    workflows: [],
    gitignore: { path: '.gitignore', status: 'skipped' },
    warnings: [],
  };

  // 【補足】.gitignore の更新失敗は致命的ではないので警告に留め、ワークフローの書き込みは続行する。
  result.gitignore = await updateGitignore(gitRepoRoot, fileOps);
  if (result.gitignore.status === 'failed') {
    result.warnings.push('Failed to update .gitignore.');
  }

  try {
    await fileOps.ensureWorkflowDirectory(gitRepoRoot);
    for (const workflow of downloads) {
      const relativePath = path.posix.join(
        '.github',
        'workflows',
        path.posix.basename(workflow.sourcePath),
      );
      try {
        const write = await fileOps.writeTextFile(
          gitRepoRoot,
          relativePath,
          workflow.content,
        );
        result.workflows.push({
          sourcePath: workflow.sourcePath,
          path: relativePath,
          status: 'written',
          sizeBytes: write.sizeBytes,
        });
      } catch (error) {
        // 【補足】1 ファイルでも書き込みに失敗したら、そこで中断して partial な結果付きの例外を投げる。
        if (isWorkspaceGenerationClosed(error)) throw error;
        result.partial = true;
        result.workflows.push({
          sourcePath: workflow.sourcePath,
          path: relativePath,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw new SetupGithubError(
          'github_workflow_write_failed',
          `Unable to write ${relativePath}.`,
          500,
          result,
        );
      }
    }
  } catch (error) {
    if (isWorkspaceGenerationClosed(error)) throw error;
    if (error instanceof SetupGithubError) throw error;
    throw new SetupGithubError(
      'github_workflow_write_failed',
      'Unable to create .github/workflows.',
      500,
      result,
    );
  }

  return result;
}

// 【補足】.gitignore に GITIGNORE_ENTRIES を追加する。
//   - ファイルが無い → 新規作成（'created'）
//   - 全エントリがすでにある → 何もしない（'unchanged'）。行の `#` 以降のコメントや前後空白は無視して比較する。
//   - 足りないものがある → 末尾に追記（'updated'）
//   - 例外 → 'failed'（ワークスペース閉鎖エラーだけは再スロー）
export async function updateGitignore(
  gitRepoRoot: string,
  fileOps: SetupGithubFileOps = nodeFileOps,
): Promise<GithubSetupGitignoreResult> {
  try {
    const existingContent = await fileOps.readTextFile(
      gitRepoRoot,
      '.gitignore',
    );
    if (existingContent === undefined) {
      const content = GITIGNORE_ENTRIES.join('\n') + '\n';
      await fileOps.writeTextFile(gitRepoRoot, '.gitignore', content);
      return {
        path: '.gitignore',
        status: 'created',
        added: [...GITIGNORE_ENTRIES],
      };
    }

    const missingEntries = GITIGNORE_ENTRIES.filter(
      (entry) =>
        !existingContent
          .split(/\r?\n/)
          .some((line) => line.split('#')[0].trim() === entry),
    );
    if (missingEntries.length === 0) {
      return { path: '.gitignore', status: 'unchanged' };
    }

    const nextContent =
      existingContent + '\n' + missingEntries.join('\n') + '\n';
    await fileOps.writeTextFile(gitRepoRoot, '.gitignore', nextContent);
    return {
      path: '.gitignore',
      status: 'updated',
      added: missingEntries,
    };
  } catch (error) {
    if (isWorkspaceGenerationClosed(error)) throw error;
    debugLogger.debug('Failed to update .gitignore:', error);
    return {
      path: '.gitignore',
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function downloadWorkflows(options: {
  releaseTag: string;
  proxy?: string;
  abortSignal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<Array<{ sourcePath: string; content: string }>> {
  // 【補足】internalAbort は「1 つのダウンロードが失敗したら残りの並列ダウンロードもまとめて止める」ための
  // 内部用 AbortController。AbortSignal.any() で、30 秒タイムアウト・内部中断・呼び出し元からの中断の
  // いずれかが起きたら fetch を中断する合成シグナルを作っている。
  const internalAbort = new AbortController();
  try {
    // Lazy-load undici so it stays out of the eager startup closure
    // (issue #7264).
    // undici は遅延読み込みし、起動時に即座に読み込まれるモジュール群に含めないようにする（issue #7264）。
    // 【補足】undici の ProxyAgent を fetch の dispatcher に渡すと、プロキシ経由で通信できる。
    // dispatcher は標準の RequestInit 型に無いプロパティなので `as RequestInit` で型を合わせている。
    const dispatcher = options.proxy
      ? new (await loadUndici()).ProxyAgent(options.proxy)
      : undefined;
    return await Promise.all(
      GITHUB_WORKFLOW_PATHS.map(async (workflow) => {
        const endpoint = `https://raw.githubusercontent.com/QwenLM/qwen-code-action/refs/tags/${options.releaseTag}/examples/workflows/${workflow}`;
        const response = await options.fetchImpl(endpoint, {
          method: 'GET',
          dispatcher,
          signal: AbortSignal.any([
            AbortSignal.timeout(30_000),
            internalAbort.signal,
            ...(options.abortSignal ? [options.abortSignal] : []),
          ]),
        } as RequestInit);

        if (!response.ok) {
          throw new Error(
            `Invalid response code downloading ${endpoint}: ${response.status} - ${response.statusText}`,
          );
        }
        return {
          sourcePath: workflow,
          content: await readResponseTextWithLimit(response, workflow),
        };
      }),
    );
  } catch (error) {
    internalAbort.abort();
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.debug('Failed to download qwen-code-action workflows:', error);
    throw new SetupGithubError(
      'github_workflow_download_failed',
      `Unable to download qwen-code-action workflows from GitHub. ${message}`,
      502,
    );
  }
}

// 【補足】レスポンス本文をサイズ上限付きで読む。
//   1. Content-Length ヘッダーがあれば、読み始める前に上限超過を検出して拒否する。
//   2. ヘッダーが無い/偽りの場合に備え、ストリームを少しずつ読みながら累計バイト数を数え、超えたら cancel して例外。
//   3. 集めたチャンク（Uint8Array）を 1 つのバッファに連結し、UTF-8 としてデコードする。
// 巨大なレスポンスでメモリを使い果たすのを防ぐための防御。
async function readResponseTextWithLimit(
  response: Response,
  sourcePath: string,
): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (
      Number.isFinite(parsedLength) &&
      parsedLength > MAX_WORKFLOW_DOWNLOAD_BYTES
    ) {
      throw new Error(
        `${sourcePath} exceeds download limit of ${MAX_WORKFLOW_DOWNLOAD_BYTES} bytes`,
      );
    }
  }

  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_WORKFLOW_DOWNLOAD_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `${sourcePath} exceeds download limit of ${MAX_WORKFLOW_DOWNLOAD_BYTES} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

// 【補足】リモート URL から owner/repo を求め、Actions シークレット設定画面の URL を作る。失敗したら undefined。
async function resolveSecretsUrl(cwd: string): Promise<string | undefined> {
  try {
    const repoInfo = await getGitHubRepoInfoAsync({ cwd });
    return `https://github.com/${repoInfo.owner}/${repoInfo.repo}/settings/secrets/actions`;
  } catch {
    return undefined;
  }
}

// 【補足】シンボリックリンクを解決した実パスを返す。パスが存在しない等で失敗したら path.resolve() の絶対パスで代用する。
async function realpathOrResolve(input: string): Promise<string> {
  try {
    return await fsp.realpath(input);
  } catch {
    return path.resolve(input);
  }
}
