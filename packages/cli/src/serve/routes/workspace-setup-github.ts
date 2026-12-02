/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの `POST /workspace/setup-github` を登録する。これは CLI の `/setup-github`
// コマンドの HTTP 版で、GitHub リポジトリに Qwen Code 用の GitHub Actions ワークフロー
// （qwen-code-action の最新リリースから取得）を `.github/workflows/` に書き込み、`.gitignore` を更新する。
// 本体ロジックは packages/cli/src/services/setup-github.ts の setupGithub()。このファイルは
// - 認可（strict）・同意（consent: true）・クライアント ID の検証
// - デーモンのワークスペースファイルシステム（信頼・書き込み可否・世代を検査する fs 抽象）経由の書き込み
// - シンボリックリンク経由でワークスペース外に書かせない検査
// - エラー/結果からワークスペースの絶対パスを伏せる（情報漏えい防止）
// - プロキシ設定の解決、完了イベント（github_setup_completed）の配信
// を担う。export された補助関数は packages/cli/src/serve/acp-http/dispatch.ts（ACP over HTTP 経路）でも再利用される。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceSetupGithubRoutes(app, {...})。

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import type { WorkspaceEventBridge } from '../acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { isFsError, type WorkspaceFileSystemFactory } from '../fs/index.js';
import {
  SetupGithubError,
  setupGithub,
  type SetupGithubFileOps,
  type SetupGithubResult,
} from '../../services/setup-github.js';
import { loadSettings, type Settings } from '../../config/settings.js';
import { getWorkspaceTrustStatus } from '../../config/trustedFolders.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  isGenerationClosedError,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';

const ROUTE = 'POST /workspace/setup-github';

// 【補足】server.ts から注入される依存。
// - boundWorkspace: primary ワークスペースの絶対パス
// - bridge: ワークスペースイベントの配信と、登録済みクライアント ID の参照に使う
// - env: プロキシ環境変数（HTTPS_PROXY 等）の読み取り元（テストで差し替え可能にするため process.env を直接読まない）
// - parseClientId: ヘッダーのクライアント ID 解析（null は 400 応答済み、undefined は未指定）
// - captureGenerationAssertion: ワークスペース世代が変わっていないことを検査する関数を返す
interface RegisterDeps {
  boundWorkspace: string;
  bridge: WorkspaceEventBridge;
  env: Readonly<NodeJS.ProcessEnv>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

export function registerWorkspaceSetupGithubRoutes(
  app: Application,
  deps: RegisterDeps,
): void {
  app.post(
    '/workspace/setup-github',
    deps.mutate({ strict: true }),
    (req, res) => handleSetupGithub(req, res, deps),
  );
}

// 【補足】リクエスト処理本体。流れ:
// 1. app.locals からファイルシステムファクトリを取得（未設定なら 500）
// 2. body.consent === true を必須にする（リポジトリへファイルを書き込むため、明示的な同意を要求）
// 3. クライアント ID を解析し、このワークスペースに登録済みか確認
// 4. 世代チェック → 書き込み可否チェック（未信頼なら 403）→ setupGithub() 実行
//    （クライアント切断時は AbortSignal でワークフローのダウンロードを中断する）
// 5. 再度世代チェックしてから完了イベントを配信し、結果を 200 で返す
// 失敗時は sendSetupGithubError() がエラーコード付きの JSON に変換する。
async function handleSetupGithub(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const factory = getFsFactory(req, res);
  if (!factory) return;

  const body = deps.safeBody(req);
  if (body['consent'] !== true) {
    applyReadHeaders(res);
    res.status(400).json({
      error: '`consent` must be true',
      code: 'github_setup_consent_required',
      status: 400,
    });
    return;
  }

  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const originatorClientId = validateClientId(clientId, deps, res);
  if (originatorClientId === null) return;

  try {
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    assertGenerationOpen?.();
    const fileOps = createSetupGithubFileOps(
      factory,
      ROUTE,
      originatorClientId,
      assertGenerationOpen,
    );
    fileOps.assertCanWrite();
    const result = await setupGithub({
      cwd: deps.boundWorkspace,
      workspaceRoot: deps.boundWorkspace,
      proxy: resolveSetupGithubProxy(
        deps.boundWorkspace,
        deps.env,
        deps.isWorkspaceTrusted?.(),
      ),
      abortSignal: requestAbortSignal(req, res),
      fileOps,
    });
    assertGenerationOpen?.();
    deps.bridge.publishWorkspaceEvent({
      type: 'github_setup_completed',
      data: setupGithubEventData(result),
      ...(originatorClientId ? { originatorClientId } : {}),
    } as BridgeEvent);
    applyReadHeaders(res);
    res.status(200).json(result);
  } catch (error) {
    sendSetupGithubError(res, error, deps.boundWorkspace);
  }
}

// 【補足】Express の app.locals（アプリ全体で共有する値の置き場）に server.ts が格納した
// ワークスペースファイルシステムのファクトリを取り出す。型が付いていないので型アサーションで読む。
function getFsFactory(
  req: Request,
  res: Response,
): WorkspaceFileSystemFactory | null {
  const factory = (req.app.locals as { fsFactory?: WorkspaceFileSystemFactory })
    .fsFactory;
  if (!factory) {
    applyReadHeaders(res);
    res.status(500).json({
      error: 'workspace filesystem factory is not configured',
      code: 'internal_error',
      status: 500,
    });
    return null;
  }
  return factory;
}

// 【補足】クライアント ID が指定されていれば、ブリッジに登録済みの ID かを確認する。
// 未登録なら 400 を返して null。未指定なら undefined（イベントに originatorClientId を付けない）。
function validateClientId(
  clientId: string | undefined,
  deps: RegisterDeps,
  res: Response,
): string | undefined | null {
  if (clientId === undefined) return undefined;
  if (!deps.bridge.knownClientIds().has(clientId)) {
    applyReadHeaders(res);
    res.status(400).json({
      error: `Client id "${clientId}" is not registered for this workspace`,
      code: 'invalid_client_id',
      clientId,
    });
    return null;
  }
  return clientId;
}

// 【補足】setupGithub() に渡すファイル操作（SetupGithubFileOps）をデーモンの fs 抽象で実装する。
// 素の node:fs ではなく factory.forRequest() 経由にすることで、パス解決時のワークスペース外アクセス防止・
// 信頼状態の検査・監査用の route/クライアント ID の付与が効く。
// - assertCanWrite: 世代チェック + 書き込み可否チェック。未信頼なら 403 の SetupGithubError に変換
// - ensureWorkflowDirectory: `.github/workflows` をシンボリックリンクを辿らずに作成
// - writeTextFile / readTextFile: 相対パスを fs.resolve() で検証してから読み書き。
//   読み取りでファイルが無ければ undefined を返す（.gitignore 未作成時など）
// 戻り値型 `SetupGithubFileOps & { assertCanWrite(): void }` は交差型で、インターフェースに
// メソッドを 1 つ追加した型を表す。
export function createSetupGithubFileOps(
  factory: WorkspaceFileSystemFactory,
  route: string,
  originatorClientId: string | undefined,
  assertGenerationOpen?: () => void,
): SetupGithubFileOps & { assertCanWrite(): void } {
  const fs = factory.forRequest({
    route,
    ...(originatorClientId ? { originatorClientId } : {}),
  });
  const assertCanWrite = (): void => {
    assertGenerationOpen?.();
    try {
      factory.assertCanWrite();
    } catch (error) {
      if (isGenerationClosedError(error)) throw error;
      throw new SetupGithubError(
        'github_setup_untrusted_workspace',
        error instanceof Error
          ? error.message
          : 'workspace is not trusted; write operations are forbidden',
        403,
      );
    }
  };
  return {
    assertCanWrite,
    async ensureWorkflowDirectory(gitRepoRoot: string): Promise<void> {
      assertCanWrite();
      await ensureDirectoryWithoutSymlink(
        gitRepoRoot,
        ['.github', 'workflows'],
        assertCanWrite,
      );
    },
    async writeTextFile(
      _gitRepoRoot: string,
      relativePath: string,
      content: string,
    ): Promise<{ sizeBytes: number }> {
      const resolved = await fs.resolve(relativePath, 'write');
      const out = await fs.writeTextOverwrite(resolved, content);
      return { sizeBytes: out.sizeBytes };
    },
    async readTextFile(
      _gitRepoRoot: string,
      relativePath: string,
    ): Promise<string | undefined> {
      try {
        const resolved = await fs.resolve(relativePath, 'read');
        const out = await fs.readText(resolved);
        return out.content;
      } catch (error) {
        if (isFsError(error) && error.kind === 'path_not_found') {
          return undefined;
        }
        throw error;
      }
    },
  };
}

// 【補足】root 配下に segments のディレクトリを 1 段ずつ作る（mkdir -p 相当）が、各段で lstat() し、
// シンボリックリンクやディレクトリ以外のものがあれば 400 にする。
// 目的: `.github` がワークスペース外を指すシンボリックリンクだった場合に、外部へファイルを書かれる攻撃
// （symlink attack）を防ぐ。lstat はリンク自体の情報を返す（stat はリンク先を辿る）。
// ENOENT（存在しない）なら作成し、作成後にもう一度 lstat して、競合（TOCTOU: 検査と使用の間の差し替え）
// でリンクに置き換えられていないかを確認する。EEXIST（同時に作られた）は許容して再検査に進む。
async function ensureDirectoryWithoutSymlink(
  root: string,
  segments: string[],
  assertCanWrite?: () => void,
): Promise<void> {
  await assertDirectoryWithoutSymlink(root, 'Repository root');
  let current = root;
  const checkedSegments: string[] = [];
  for (const segment of segments) {
    current = path.join(current, segment);
    checkedSegments.push(segment);
    const label = `Workspace path "${checkedSegments.join('/')}"`;
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new SetupGithubError(
          'github_setup_invalid_workspace',
          `${label} must not be a symlink.`,
          400,
        );
      }
      if (!stat.isDirectory()) {
        throw new SetupGithubError(
          'github_setup_invalid_workspace',
          `${label} must be a directory.`,
          400,
        );
      }
    } catch (error) {
      if (error instanceof SetupGithubError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        assertCanWrite?.();
        await fsp.mkdir(current, { mode: 0o755 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw mkdirError;
        }
      }
      const postStat = await fsp.lstat(current);
      if (postStat.isSymbolicLink()) {
        throw new SetupGithubError(
          'github_setup_invalid_workspace',
          `${label} must not be a symlink.`,
          400,
        );
      }
      if (!postStat.isDirectory()) {
        throw new SetupGithubError(
          'github_setup_invalid_workspace',
          `${label} must be a directory.`,
          400,
        );
      }
    }
  }
}

// 【補足】target がシンボリックリンクでない実ディレクトリであることを確認する（違えば 400）。
async function assertDirectoryWithoutSymlink(
  target: string,
  label: string,
): Promise<void> {
  const stat = await fsp.lstat(target);
  if (stat.isSymbolicLink()) {
    throw new SetupGithubError(
      'github_setup_invalid_workspace',
      `${label} must not be a symlink.`,
      400,
    );
  }
  if (!stat.isDirectory()) {
    throw new SetupGithubError(
      'github_setup_invalid_workspace',
      `${label} must be a directory.`,
      400,
    );
  }
}

// 【補足】メッセージ中のワークスペース絶対パスを `<workspace>` に置換する（split/join で全置換）。
// クライアントにサーバー側のディレクトリ構成（ユーザー名を含むパス等）を漏らさないため。
export function sanitizeSetupGithubMessage(
  message: string,
  boundWorkspace: string,
): string {
  return message.split(boundWorkspace).join('<workspace>');
}

// 【補足】部分的な結果（partialResult）に含まれる各ワークフロー/.gitignore のエラーメッセージを同様に伏せる。
export function sanitizeSetupGithubResult(
  result: SetupGithubResult,
  boundWorkspace: string,
): SetupGithubResult {
  return {
    ...result,
    workflows: result.workflows.map((workflow) => ({
      ...workflow,
      ...(workflow.error
        ? {
            error: sanitizeSetupGithubMessage(workflow.error, boundWorkspace),
          }
        : {}),
    })),
    gitignore: {
      ...result.gitignore,
      ...(result.gitignore.error
        ? {
            error: sanitizeSetupGithubMessage(
              result.gitignore.error,
              boundWorkspace,
            ),
          }
        : {}),
    },
  };
}

// 【補足】例外を HTTP 応答に変換する。
// - 世代が閉じている（ワークスペース差し替え済み）→ 専用エラー
// - SetupGithubError → その status/code。途中まで書けていれば partial: true と部分結果を添える
// - fs の untrusted_workspace → 403
// - それ以外 → 詳細は stderr にだけ出し、クライアントには汎用の 500
function sendSetupGithubError(
  res: Response,
  error: unknown,
  boundWorkspace: string,
): void {
  applyReadHeaders(res);
  if (sendGenerationClosedError(res, error)) return;
  if (error instanceof SetupGithubError) {
    res.status(error.status).json({
      error: sanitizeSetupGithubMessage(error.message, boundWorkspace),
      code: error.code,
      status: error.status,
      ...(error.partial
        ? {
            partial: true,
            result: error.partialResult
              ? sanitizeSetupGithubResult(error.partialResult, boundWorkspace)
              : null,
          }
        : {}),
    });
    return;
  }
  if (isFsError(error) && error.kind === 'untrusted_workspace') {
    res.status(403).json({
      error: 'Workspace is not trusted.',
      code: 'untrusted_workspace',
      status: 403,
    });
    return;
  }
  writeStderrLine(
    `[setup-github] unexpected error: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  res.status(500).json({
    error: 'An internal error occurred during GitHub setup.',
    code: 'github_setup_failed',
    status: 500,
  });
}

// 【補足】`github_setup_completed` イベントのペイロードを作る。
// workspaceCwd / gitRepoRoot（絶対パス）はイベントに含めない（購読クライアントへのパス漏えいを避ける【推測】）。
export function setupGithubEventData(
  result: SetupGithubResult,
): Record<string, unknown> {
  return {
    releaseTag: result.releaseTag,
    readmeUrl: result.readmeUrl,
    ...(result.secretsUrl ? { secretsUrl: result.secretsUrl } : {}),
    workflows: result.workflows,
    gitignore: result.gitignore,
    warnings: result.warnings,
  };
}

// 【補足】ワークフロー取得（GitHub へのアクセス）に使う HTTP プロキシを決める。優先順位:
// 1. 設定ファイルの proxy（信頼済みワークスペースならマージ後の設定、未信頼ならワークスペース設定を除いた
//    user → system → systemDefaults の順。未信頼リポジトリの設定でプロキシを差し替えて通信を盗聴されないため）
// 2. 環境変数 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy
// workspaceTrusted が未指定なら、ユーザー/システム設定の folderTrust から信頼状態を計算する。
// `a ?? b` は a が null/undefined のときだけ b を使う。`||` は空文字なども偽として次へ進む点が異なる。
export function resolveSetupGithubProxy(
  boundWorkspace: string,
  env: Readonly<NodeJS.ProcessEnv>,
  workspaceTrusted?: boolean,
): string | undefined {
  const settings = loadSettings(boundWorkspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: workspaceTrusted === false,
    workspaceTrusted,
  });
  const trusted =
    workspaceTrusted ??
    getWorkspaceTrustStatus(
      settingsForSetupGithubTrust(settings),
      boundWorkspace,
    ).effective.state === 'trusted';
  const settingsProxy = trusted
    ? settings.merged.proxy
    : settings.user.settings.proxy ||
      settings.system.settings.proxy ||
      settings.systemDefaults.settings.proxy;
  return (
    settingsProxy ||
    env['HTTPS_PROXY'] ||
    env['https_proxy'] ||
    env['HTTP_PROXY'] ||
    env['http_proxy']
  );
}

// 【補足】信頼判定に使う設定だけを組み立てる。ワークスペース設定は信頼判定の材料にしない
// （未信頼のワークスペースが自分自身を信頼済みと宣言できてしまうのを防ぐ）。
// user の folderTrust が system を上書きする（後ろのスプレッドが優先）。
function settingsForSetupGithubTrust(
  settings: ReturnType<typeof loadSettings>,
): Settings {
  const userFolderTrust = settings.user.settings.security?.folderTrust;
  const systemFolderTrust = settings.system.settings.security?.folderTrust;
  if (!userFolderTrust && !systemFolderTrust) return {};
  return {
    security: {
      folderTrust: {
        ...systemFolderTrust,
        ...userFolderTrust,
      },
    },
  };
}

// 【補足】HTTP リクエストの中断を AbortSignal（中断シグナル）に変換する。
// クライアントがリクエストを中断した（'aborted'）か、応答を書き終える前に接続が閉じた（'close' かつ
// writableEnded=false）場合に abort() し、setupGithub() 内のダウンロードを止める。
// Java でいえば Future.cancel() 用のフラグを接続状態に連動させるイメージ。
function requestAbortSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', () => {
    if (!res.writableEnded) abort();
  });
  return controller.signal;
}
