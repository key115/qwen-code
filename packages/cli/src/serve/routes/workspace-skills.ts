/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「スキル（Skills）管理」REST API を登録する。スキルとは SKILL.md などで定義される、
// エージェントが必要に応じて読み込む手順書・ツール群のパッケージ。スコープは 2 種類:
// - global（ユーザー全体、~/.qwen 配下）/ workspace（プロジェクトの .qwen 配下）
// ルートは大きく 3 系統ある:
// 1. 設定系 `/workspace/config/skills...`（global スコープ専用）と `/workspaces/:workspace/config/skills...`
//    （workspace スコープ専用）… ディスク上のスキル構成の一覧・インストール・削除・有効化。
//    変更後はランタイムに再照合（reconcile）を依頼し、activation（'reconciling' | 'deferred'）を返す
// 2. ランタイム系 `/workspace/runtime/skills`, `/workspaces/:workspace/runtime/skills`
//    … 稼働中ランタイムが実際に読み込んでいるスキルの状態
// 3. 従来系 `/workspace/skills/...`, `/workspaces/:workspace/skills/...`（refresh / install / delete / enable）
//    … ワークスペースサービス経由で直接操作する旧来の API
// 加えて `PUT /skills/activation` でユーザー設定のスキル有効/無効を一括保存し、全ランタイムへ伝播する。
// ZIP アーカイブからのインストールは routes/skill-archive-install.ts に委譲し、結果は受領証（receipt）として
// install-attempts/:attemptId で後から確認できる。
// 同じスキルへの同時変更は PathMutexRegistry（キーごとの非同期ミューテックス）で直列化する。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceSkillsRoutes() /
// registerWorkspaceQualifiedSkillsRoutes()。実処理: serve/workspace-skill-management.ts、
// serve/workspace-skills-status.ts、serve/workspace-runtime-coordinator.ts。

import type { Application, Request, RequestHandler, Response } from 'express';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';
import {
  evaluateDaemonWorkspaceTrust,
  type DaemonTrustPolicySnapshot,
} from '../../config/daemon-trust-policy.js';
import {
  type SkillInstallAttemptStore,
  validateSkillInstallAttemptId,
} from '../skill-install-attempts.js';
import {
  parseSkillArchiveRequest,
  runSkillArchiveInstall,
  sendSkillArchiveError,
} from './skill-archive-install.js';
import type { SendBridgeError } from '../server/error-response.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
  parseRefreshSessionIds,
} from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceEntry,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import {
  WorkspaceSkillNotFoundError,
  type PersistUserSkillsActivationResult,
} from '../workspace-service/types.js';
import type { UserSkillActivation } from '../../config/skill-settings.js';
import {
  MAX_WORKSPACE_SKILL_NAME_LENGTH,
  WorkspaceSkillManagementError,
  WorkspaceSkillRecoveryError,
  validateWorkspaceSkillName,
  workspaceSkillBaseDir,
  type WorkspaceSkillInstallRequest,
  type WorkspaceSkillInstallOptions,
  type WorkspaceSkillMutationResult,
  type WorkspaceSkillScope,
} from '../workspace-skill-management.js';
// 【補足】一括有効化/無効化で一度に指定できるスキル数の上限と、スキル変更用のロック表（モジュール全体で共有）。
const MAX_WORKSPACE_SKILL_BATCH_SIZE = 100;
const skillConfigMutationLocks = new PathMutexRegistry();

// Keying on the resolved base directory serializes aliased scopes
// (QWEN_HOME inside the workspace) that mutate the same skills directory.
// 解決済みのベースディレクトリをキーにすることで、同じスキルディレクトリを変更する別名のスコープ
// （ワークスペース内に QWEN_HOME がある場合など）も直列化される。
// 【補足】キーは「ベースディレクトリ + NUL 文字 + 小文字化したスキル名」。大文字小文字違いの同名スキルも同じロックになる。
function skillMutationLockKey(
  workspace: string,
  scope: WorkspaceSkillScope,
  name: string,
): string {
  return `${workspaceSkillBaseDir(workspace, scope)}\0${name.trim().toLowerCase()}`;
}

// 【補足】server.ts から注入される依存。
// - archiveInstalls: ZIP インストール試行の受領証ストア
// - getWorkspaceTrustPolicySnapshot: デーモンの信頼ポリシー（受領証参照時の信頼判定に使う）
// - workspaceRuntime: primary ワークスペースのランタイム（単数形ルートの対象）
// - workspaceRegistry: 複数ワークスペースのレジストリ（無い構成もある）
// - getSkillsSnapshot / getSkillsConfigStatus / invalidateSkillsConfigStatus:
//   ディスク上のスキル構成のスナップショット・状態取得（キャッシュ付き）とキャッシュ無効化
// - installSkillConfig / deleteSkillConfig: 設定系ルートでのインストール・削除の実処理
// - persistUserSkillsActivation: ユーザー設定へのスキル有効/無効の保存
interface RegisterWorkspaceSkillsRoutesDeps {
  archiveInstalls: SkillInstallAttemptStore;
  getWorkspaceTrustPolicySnapshot?: () =>
    | DaemonTrustPolicySnapshot
    | Promise<DaemonTrustPolicySnapshot>;
  workspaceRuntime: WorkspaceRuntime;
  workspaceRegistry?: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  getSkillsSnapshot?: (workspaceCwd: string) => Promise<unknown>;
  getSkillsConfigStatus: (
    workspaceCwd: string,
    trusted: boolean,
  ) => Promise<ServeWorkspaceSkillsStatus>;
  invalidateSkillsConfigStatus: (workspaceCwd: string) => void;
  installSkillConfig: (
    workspaceCwd: string,
    request: WorkspaceSkillInstallRequest,
    options?: WorkspaceSkillInstallOptions,
  ) => Promise<WorkspaceSkillMutationResult>;
  deleteSkillConfig: (
    workspaceCwd: string,
    scope: WorkspaceSkillScope,
    skillName: string,
    installedPath: string,
  ) => Promise<WorkspaceSkillMutationResult>;
  persistUserSkillsActivation?: (
    skillNames: readonly string[],
    activation: UserSkillActivation,
  ) => Promise<PersistUserSkillsActivationResult>;
}

// 【補足】JSON 本文が `source.type === 'zip-file'`（ローカル ZIP ファイルのパス指定）かを判定する。
// `'type' in source` で、unknown 型の source を type プロパティを持つ型へ絞り込んでいる。
function isZipFileRequest(body: Record<string, unknown>): boolean {
  const source = body['source'];
  return (
    !!source &&
    typeof source === 'object' &&
    'type' in source &&
    source.type === 'zip-file'
  );
}

// 【補足】ZIP インストール中に「対象ワークスペースがまだ有効か」を検査する関数を作る（クロージャで現世代を捕捉）。
// 世代ガードが閉じていれば guard.assertOpen() が世代クローズの例外を投げ、ランタイムが未信頼になった、
// レジストリ上のエントリが差し替わった・非 active になった場合は 409（workspace_generation_closed）を投げる。
// これにより、長時間のインストールが古いワークスペースに書き込むのを防ぐ。
function bindArchiveGeneration(
  registry: WorkspaceRegistry | undefined,
  entry: WorkspaceEntry | undefined,
  runtime: WorkspaceRuntime,
) {
  const guard = entry?.current?.guard;
  return () => {
    guard?.assertOpen();
    if (
      !runtime.trusted ||
      (registry &&
        (!entry ||
          registry.getEntryByWorkspaceId(entry.workspaceId) !== entry ||
          entry.state !== 'active' ||
          entry.current?.guard !== guard))
    ) {
      throw new WorkspaceSkillManagementError(
        'workspace_generation_closed',
        'The selected workspace is no longer active and trusted',
        409,
      );
    }
  };
}

// 【補足】ZIP インストール試行の受領証（結果）を返す。
// 1. 所有者（エントリまたはランタイム）を特定（いなければ 404）
// 2. 信頼判定: 管理下スクラッチワークスペースならランタイムの信頼状態、信頼ポリシーがあればそれで評価、
//    無ければランタイムの trusted。await 後にエントリが差し替わっていないかも再確認する
// 3. 未信頼なら 403、受領証 ID を検証してストアから取得（無ければ 404）
// Cache-Control: no-store で、途中経過の受領証がキャッシュされないようにする。
async function sendArchiveAttempt(
  req: Request,
  res: Response,
  scope: WorkspaceSkillScope,
  deps: Pick<
    RegisterWorkspaceSkillsRoutesDeps,
    'archiveInstalls' | 'getWorkspaceTrustPolicySnapshot' | 'workspaceRegistry'
  >,
  entry: WorkspaceEntry | undefined,
  runtime: WorkspaceRuntime | undefined,
): Promise<void> {
  try {
    if (!entry && deps.workspaceRegistry) {
      throw new WorkspaceSkillManagementError(
        'workspace_mismatch',
        'Workspace owner is no longer available',
        404,
      );
    }
    const identity = entry ?? runtime;
    if (!identity)
      throw new WorkspaceSkillManagementError(
        'workspace_mismatch',
        'Workspace owner is unavailable',
        404,
      );
    const current = entry ? entry.current?.runtime : runtime;
    const trusted =
      current?.provenance === 'managed-scratch' && current.trusted
        ? true
        : deps.getWorkspaceTrustPolicySnapshot
          ? evaluateDaemonWorkspaceTrust(
              await deps.getWorkspaceTrustPolicySnapshot(),
              identity.workspaceCwd,
            ).targetTrusted
          : current?.trusted === true;
    if (
      entry &&
      deps.workspaceRegistry?.getEntryByWorkspaceId(entry.workspaceId) !== entry
    ) {
      throw new WorkspaceSkillManagementError(
        'workspace_mismatch',
        'Workspace owner is no longer available',
        404,
      );
    }
    if (!trusted) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    const id = validateSkillInstallAttemptId(req.params['attemptId']);
    const receipt = deps.archiveInstalls.get(
      deps.archiveInstalls.owner(scope, identity),
      id,
    );
    res.setHeader('Cache-Control', 'no-store');
    if (!receipt) {
      res.status(404).json({
        code: 'skill_install_attempt_unknown',
        error:
          'No receipt is available; the installation result cannot be confirmed',
      });
      return;
    }
    res.status(200).json(receipt);
  } catch (error) {
    sendSkillArchiveError(res, error);
  }
}

type WorkspaceSkillActivation = 'deferred' | 'reconciling';

// 【補足】スキル構成の変更後、各ランタイムのスキル状態キャッシュを無効化し、信頼済みランタイムには
// コーディネーター経由で再照合（スキルの再読み込み）を依頼する。
// どれか 1 つでもすぐに再照合を開始したら 'reconciling'、すべて後回し（ランタイム停止中など）なら 'deferred'。
// クライアントはこの値で「反映中」か「次回起動時に反映」かを表示できる。
function reconcileSkills(
  runtimes: readonly WorkspaceRuntime[],
): WorkspaceSkillActivation {
  let reconciling = false;
  for (const runtime of runtimes) {
    runtime.workspaceService.invalidateWorkspaceSkillsStatus();
    if (!runtime.trusted) continue;
    const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
    if (coordinator?.reconcileSkillsConfiguration() === 'reconciling') {
      reconciling = true;
    }
  }
  return reconciling ? 'reconciling' : 'deferred';
}

// 【補足】スコープとルートの所有関係を強制するガード 2 つ:
// - 複数形（:workspace 指定）の設定系ルートでは global スコープを拒否（global は単数形で扱う）
// - 単数形の設定系ルートでは workspace スコープを拒否（どのワークスペースか曖昧にしないため）
// 応答済みなら true を返す。
function rejectQualifiedGlobalScope(
  scope: WorkspaceSkillScope,
  res: Response,
): boolean {
  if (scope !== 'global') return false;
  res.status(400).json({
    error: 'Global Skill scope must use /workspace/config/skills',
    code: 'global_scope_requires_singular_owner',
  });
  return true;
}

function rejectSingularWorkspaceScope(
  scope: WorkspaceSkillScope,
  res: Response,
): boolean {
  if (scope !== 'workspace') return false;
  res.status(400).json({
    error:
      'Workspace Skill scope must use /workspaces/:workspace/config/skills',
    code: 'workspace_scope_requires_qualified_workspace',
  });
  return true;
}

// 【補足】ランタイムのコーディネーター取得（非対応なら 501 を返して null）。
function requireRuntimeCoordinator(runtime: WorkspaceRuntime, res: Response) {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  if (coordinator) return coordinator;
  res.status(501).json({
    error: 'Workspace runtime lifecycle is not supported',
    code: 'workspace_runtime_not_supported',
  });
  return null;
}

function rejectSkillNameTooLong(skillName: string, res: Response): boolean {
  if (skillName.length <= MAX_WORKSPACE_SKILL_NAME_LENGTH) return false;
  res.status(400).json({
    error: `Skill name exceeds ${MAX_WORKSPACE_SKILL_NAME_LENGTH}-character limit`,
    code: 'invalid_skill_name',
  });
  return true;
}

// 【補足】以下はリクエストの解析・検証ヘルパー群。いずれも不正なら 400 を返して undefined を返す。
// - parseEnabledFlag: body.enabled（boolean 必須）
// - parseSkillToggleRequest: URL の :name + enabled
// - parseSkillBatchToggleRequest: body.skillNames + enabled
// - parseSkillNames: 1〜100 件の文字列配列。前後空白を除去し、大文字小文字を無視して重複を除く
// - parseSkillScope: 'workspace' | 'global'
// - parseSkillInstallRequest: name / scope / source。source は github（URL）、zip（Base64 本文）、
//   folder（ローカルパス）の 3 種。zip-file は設定系ルート専用なのでここでは 400
function parseEnabledFlag(
  body: Record<string, unknown>,
  res: Response,
): { enabled: boolean } | undefined {
  const enabled = body['enabled'];
  if (typeof enabled === 'boolean') return { enabled };
  res.status(400).json({
    error: '`enabled` is required and must be a boolean',
    code: 'invalid_enabled_flag',
  });
  return undefined;
}

function parseSkillToggleRequest(
  req: Request,
  res: Response,
  safeBody: (req: Request) => Record<string, unknown>,
): { skillName: string; enabled: boolean } | undefined {
  const rawSkillName = req.params['name'];
  if (!rawSkillName || typeof rawSkillName !== 'string') {
    res.status(400).json({
      error: 'Skill name path parameter is required',
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  const skillName = rawSkillName.trim();
  if (skillName.length === 0) {
    res.status(400).json({
      error: 'Skill name path parameter is required',
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  if (rejectSkillNameTooLong(skillName, res)) return undefined;
  const flag = parseEnabledFlag(safeBody(req), res);
  return flag ? { skillName, enabled: flag.enabled } : undefined;
}

function parseSkillBatchToggleRequest(
  req: Request,
  res: Response,
  safeBody: (req: Request) => Record<string, unknown>,
): { skillNames: string[]; enabled: boolean } | undefined {
  const body = safeBody(req);
  const skillNames = parseSkillNames(body, res);
  if (!skillNames) return undefined;
  const flag = parseEnabledFlag(body, res);
  return flag ? { skillNames, enabled: flag.enabled } : undefined;
}

function parseSkillNames(
  body: Record<string, unknown>,
  res: Response,
): string[] | undefined {
  const rawSkillNames = body['skillNames'];
  if (
    !Array.isArray(rawSkillNames) ||
    rawSkillNames.length === 0 ||
    rawSkillNames.length > MAX_WORKSPACE_SKILL_BATCH_SIZE ||
    !rawSkillNames.every((name) => typeof name === 'string')
  ) {
    res.status(400).json({
      error: `\`skillNames\` must be a non-empty string array (max ${MAX_WORKSPACE_SKILL_BATCH_SIZE})`,
      code: 'invalid_skill_names',
    });
    return undefined;
  }

  const skillNames: string[] = [];
  const seen = new Set<string>();
  for (const rawSkillName of rawSkillNames as string[]) {
    const skillName = rawSkillName.trim();
    if (skillName.length === 0) {
      res.status(400).json({
        error: 'Skill names must not be empty',
        code: 'invalid_skill_name',
      });
      return undefined;
    }
    if (rejectSkillNameTooLong(skillName, res)) return undefined;
    const normalizedName = skillName.toLowerCase();
    if (seen.has(normalizedName)) continue;
    seen.add(normalizedName);
    skillNames.push(skillName);
  }

  return skillNames;
}

function parseSkillScope(
  value: unknown,
  res: Response,
): WorkspaceSkillScope | undefined {
  if (value === 'workspace' || value === 'global') return value;
  res.status(400).json({
    error: '`scope` must be "workspace" or "global"',
    code: 'invalid_skill_scope',
  });
  return undefined;
}

function parseSkillInstallRequest(
  req: Request,
  res: Response,
  safeBody: (req: Request) => Record<string, unknown>,
): WorkspaceSkillInstallRequest | undefined {
  const body = safeBody(req);
  const name = body['name'];
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({
      error: '`name` is required and must be a string',
      code: 'invalid_skill_name',
    });
    return undefined;
  }
  if (rejectSkillNameTooLong(name.trim(), res)) return undefined;
  const scope = parseSkillScope(body['scope'], res);
  if (!scope) return undefined;
  const rawSource = body['source'];
  if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource)) {
    res.status(400).json({
      error: '`source` is required',
      code: 'invalid_skill_source',
    });
    return undefined;
  }
  const source = rawSource as Record<string, unknown>;
  if (source['type'] === 'zip-file') {
    res.status(400).json({
      error: 'zip-file must use the modern config installation routes',
      code: 'skill_source_requires_config_route',
    });
    return undefined;
  }
  if (source['type'] === 'github' && typeof source['url'] === 'string') {
    return { name, scope, source: { type: 'github', url: source['url'] } };
  }
  if (source['type'] === 'zip' && typeof source['contentBase64'] === 'string') {
    return {
      name,
      scope,
      source: { type: 'zip', contentBase64: source['contentBase64'] },
    };
  }
  if (source['type'] === 'folder' && typeof source['path'] === 'string') {
    return {
      name,
      scope,
      source: { type: 'folder', path: source['path'] },
    };
  }
  res.status(400).json({
    error: 'Invalid Skill install source',
    code: 'invalid_skill_source',
  });
  return undefined;
}

// 【補足】削除時のスコープはクエリ文字列 `?scope=` で受け取る（DELETE は本文を持たないことが多いため）。
function parseDeleteScope(req: Request, res: Response) {
  return parseSkillScope(req.query['scope'], res);
}

// 【補足】スキル管理系の既知のエラーを HTTP 応答に変換する。変換できたら true、
// 未知のエラーなら false（呼び出し側が sendBridgeError にフォールバックする）。
// 復旧エラー（WorkspaceSkillRecoveryError）では、退避して残したパス（retainedPaths）も返す。
function sendSkillManagementError(res: Response, error: unknown): boolean {
  if (error instanceof WorkspaceSkillNotFoundError) {
    res.status(404).json({ error: error.message, code: 'skill_not_found' });
    return true;
  }
  if (!(error instanceof WorkspaceSkillManagementError)) return false;
  res.status(error.statusCode).json({
    error: error.message,
    code: error.code,
    ...(error instanceof WorkspaceSkillRecoveryError
      ? { retainedPaths: error.retainedPaths }
      : {}),
  });
  return true;
}

// 【補足】設定系ルートでのスキル削除。
// 1. 状態キャッシュを無効化して最新のスキル一覧を取得（列挙に失敗していたら 503）
// 2. 名前（大文字小文字無視）で候補を探し、スコープに対応するレベル（workspace → 'project', global → 'user'）で絞る
// 3. 完全一致を優先し、無ければ候補が 1 つの場合だけ採用。管理対象（installedPath あり）でなければ 409
// 4. deleteSkillConfig() で削除。途中でファイルが消えていた（ENOENT）なら 404 に変換
async function deleteConfiguredSkill(
  deps: RegisterWorkspaceSkillsRoutesDeps,
  workspaceCwd: string,
  trusted: boolean,
  skillName: string,
  scope: WorkspaceSkillScope,
): Promise<WorkspaceSkillMutationResult> {
  deps.invalidateSkillsConfigStatus(workspaceCwd);
  const status = await deps.getSkillsConfigStatus(workspaceCwd, trusted);
  if (!status.initialized || status.errors?.length) {
    throw new WorkspaceSkillManagementError(
      'skills_config_unavailable',
      'Skills configuration could not be enumerated',
      503,
    );
  }
  const normalizedName = skillName.trim().toLowerCase();
  const matches = status.skills.filter(
    (candidate) => candidate.name.trim().toLowerCase() === normalizedName,
  );
  if (matches.length === 0) {
    throw new WorkspaceSkillManagementError(
      'skill_not_found',
      `Skill not found: ${skillName}`,
      404,
    );
  }
  const expectedLevel = scope === 'workspace' ? 'project' : 'user';
  const scopedMatches = matches.filter(
    (candidate) => candidate.level === expectedLevel,
  );
  const skill =
    scopedMatches.find((candidate) => candidate.name === skillName.trim()) ??
    (scopedMatches.length === 1 ? scopedMatches[0] : undefined);
  if (!skill?.installedPath) {
    throw new WorkspaceSkillManagementError(
      'skill_not_managed',
      'Skill is not managed in the requested scope',
      409,
    );
  }
  try {
    return await deps.deleteSkillConfig(
      workspaceCwd,
      scope,
      skill.name,
      skill.installedPath,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceSkillManagementError(
        'skill_not_found',
        `Skill not found: ${skillName}`,
        404,
      );
    }
    throw error;
  }
}

// 【補足】単数形（primary ワークスペース / global スコープ）のスキルルートを登録する。
export function registerWorkspaceSkillsRoutes(
  app: Application,
  deps: RegisterWorkspaceSkillsRoutesDeps,
): void {
  const buildWorkspaceCtx = createBuildWorkspaceCtx(
    deps.workspaceRuntime.workspaceCwd,
  );
  // 【補足】global スコープ設定の「所有者」となるワークスペース（primary）とその信頼状態を返す。
  // global スコープの変更は全ワークスペースに影響するので、invalidateGlobalConfigStatus() は
  // 登録済みの全ワークスペースの状態キャッシュを無効化する。
  const globalConfigOwner = () => {
    const entry = deps.workspaceRegistry?.primaryEntry;
    return {
      workspaceCwd: entry?.workspaceCwd ?? deps.workspaceRuntime.workspaceCwd,
      trusted: entry
        ? entry.state === 'active' && entry.current?.runtime.trusted === true
        : deps.workspaceRuntime.trusted,
    };
  };
  const invalidateGlobalConfigStatus = (ownerWorkspaceCwd: string) => {
    const entries = deps.workspaceRegistry?.listAllEntries();
    if (!entries) {
      deps.invalidateSkillsConfigStatus(ownerWorkspaceCwd);
      return;
    }
    for (const entry of entries) {
      deps.invalidateSkillsConfigStatus(entry.workspaceCwd);
    }
  };
  app.get(
    '/workspace/config/skills/install-attempts/:attemptId',
    async (req, res) => {
      await sendArchiveAttempt(
        req,
        res,
        'global',
        deps,
        deps.workspaceRegistry?.primaryEntry,
        deps.workspaceRegistry ? undefined : deps.workspaceRuntime,
      );
    },
  );
  // 【補足】ユーザー設定でのスキル有効/無効を一括保存する。
  // body: { skillNames: [...], state: 'enabled'|'disabled', mode?: 'hard'|'default' }（mode は disabled のときのみ、既定 'hard'）。
  // 保存で設定が実際に変わったら、全ランタイムのキャッシュ無効化・再照合依頼・settings_changed 通知を行う。
  // propagation: 'queued'（どこかで再照合開始）/ 'deferred'（後で反映）/ 'not_required'（変化なし）。
  app.put(
    '/skills/activation',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!deps.persistUserSkillsActivation) {
        res.status(501).json({
          error: 'User Skill settings persistence is not available',
          code: 'user_skill_activation_unsupported',
        });
        return;
      }
      const body = deps.safeBody(req);
      const skillNames = parseSkillNames(body, res);
      if (!skillNames) return;
      const state = body['state'];
      const mode = body['mode'];
      if (state !== 'enabled' && state !== 'disabled') {
        res.status(400).json({
          error: '`state` must be enabled or disabled',
          code: 'invalid_skill_activation_state',
        });
        return;
      }
      if (
        mode !== undefined &&
        (state !== 'disabled' || (mode !== 'hard' && mode !== 'default'))
      ) {
        res.status(400).json({
          error: '`mode` must be hard or default and only applies to disabled',
          code: 'invalid_skill_activation_mode',
        });
        return;
      }
      const activation: UserSkillActivation =
        state === 'enabled' ? { state } : { state, mode: mode ?? 'hard' };
      const managedRuntimes = () =>
        deps.workspaceRegistry?.listManaged() ?? [deps.workspaceRuntime];
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        managedRuntimes().map((runtime) => runtime.bridge),
      );
      if (clientId === null) return;
      try {
        const persisted = await deps.persistUserSkillsActivation(
          skillNames,
          activation,
        );
        let propagation: 'queued' | 'deferred' | 'not_required' =
          'not_required';
        if (persisted.settingsChanges.length) {
          invalidateGlobalConfigStatus(globalConfigOwner().workspaceCwd);
          propagation = 'deferred';
          for (const runtime of managedRuntimes()) {
            runtime.workspaceService.invalidateWorkspaceSkillsStatus();
            const coordinator =
              getWorkspaceRuntimeCoordinatorIfSupported(runtime);
            if (
              coordinator?.reconcileSkillsConfiguration({
                userSettings: true,
              }) === 'reconciling'
            ) {
              propagation = 'queued';
            }
            for (const change of persisted.settingsChanges) {
              try {
                runtime.bridge.publishWorkspaceEvent({
                  type: 'settings_changed',
                  data: { ...change, scope: 'user' },
                  ...(clientId ? { originatorClientId: clientId } : {}),
                });
              } catch {
                // A disconnected event consumer cannot undo a durable write.
                // 切断済みのイベント購読者がいても、永続化済みの書き込みを取り消すことはできない（だから無視する）。
              }
            }
          }
        }
        res.status(200).json({
          scope: 'user',
          ...activation,
          results: persisted.outcomes,
          propagation,
        });
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        deps.sendBridgeError(res, error, { route: 'PUT /skills/activation' });
      }
    },
  );
  // 【補足】global スコープ所有者から見たスキル構成の状態（ディスク上の構成）を返す。
  app.get('/workspace/config/skills', async (_req, res) => {
    const configRoute = 'GET /workspace/config/skills';
    try {
      const owner = globalConfigOwner();
      res
        .status(200)
        .json(
          await deps.getSkillsConfigStatus(owner.workspaceCwd, owner.trusted),
        );
    } catch (error) {
      deps.sendBridgeError(res, error, { route: configRoute });
    }
  });
  app.get('/workspace/runtime/skills', async (_req, res) => {
    if (!requireTrustedWorkspaceRuntime(deps.workspaceRuntime, res)) return;
    const runtimeRoute = 'GET /workspace/runtime/skills';
    try {
      res
        .status(200)
        .json(
          await deps.workspaceRuntime.workspaceService.getWorkspaceSkillsRuntimeStatus(
            buildWorkspaceCtx(runtimeRoute),
          ),
        );
    } catch (error) {
      deps.sendBridgeError(res, error, { route: runtimeRoute });
    }
  });
  // 【補足】global スコープへのスキルインストール。Express ではパスを配列で渡すと複数パスに同じハンドラーを登録できる。
  // - install-archive（本文が ZIP そのもの）または source.type === 'zip-file' → runSkillArchiveInstall() に委譲
  //   （受領証・ロック・世代チェック・インストール後のキャッシュ無効化と再照合を渡す）
  // - それ以外（github / zip(Base64) / folder）→ ロック内で installSkillConfig() を実行し、再照合結果を添えて返す
  app.post(
    [
      '/workspace/config/skills/install',
      '/workspace/config/skills/install-archive',
    ],
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const rawArchive = /\/install-archive\/?$/.test(req.path);
      const body = deps.safeBody(req);
      if (rawArchive || isZipFileRequest(body)) {
        try {
          const entry = deps.workspaceRegistry?.primaryEntry;
          const runtime = deps.workspaceRegistry
            ? entry?.current?.runtime
            : deps.workspaceRuntime;
          if (!runtime)
            throw new WorkspaceSkillManagementError(
              'workspace_runtime_unavailable',
              'The global config owner is unavailable',
              503,
            );
          const input = parseSkillArchiveRequest(
            req,
            body,
            'global',
            rawArchive,
          );
          await runSkillArchiveInstall(req, res, input, {
            store: deps.archiveInstalls,
            owner: deps.archiveInstalls.owner('global', entry ?? runtime),
            workspaceId: runtime.workspaceId,
            generationId: entry?.current?.generationId,
            locks: skillConfigMutationLocks,
            lockKey: skillMutationLockKey(
              owner.workspaceCwd,
              'global',
              input.name,
            ),
            assertActive: bindArchiveGeneration(
              deps.workspaceRegistry,
              entry,
              runtime,
            ),
            install: async (request, options) => {
              try {
                return await deps.installSkillConfig(
                  owner.workspaceCwd,
                  request,
                  options,
                );
              } finally {
                invalidateGlobalConfigStatus(owner.workspaceCwd);
              }
            },
            reconcile: () =>
              reconcileSkills(
                deps.workspaceRegistry?.listManaged() ?? [runtime],
              ),
          });
        } catch (error) {
          sendSkillArchiveError(res, error);
        }
        return;
      }
      const input = parseSkillInstallRequest(req, res, deps.safeBody);
      if (!input || rejectSingularWorkspaceScope(input.scope, res)) return;
      const configRoute = 'POST /workspace/config/skills/install';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(owner.workspaceCwd, 'global', input.name),
          () => deps.installSkillConfig(owner.workspaceCwd, input),
        );
        invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: reconcileSkills(runtimes),
        });
      } catch (error) {
        invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route: configRoute });
        }
      }
    },
  );
  app.delete(
    '/workspace/config/skills/:name',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const owner = globalConfigOwner();
      if (!owner.trusted) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const scope = parseDeleteScope(req, res);
      const rawSkillName = req.params['name'];
      if (!rawSkillName || !scope || rejectSingularWorkspaceScope(scope, res)) {
        return;
      }
      const configRoute = 'DELETE /workspace/config/skills/:name';
      try {
        const skillName = validateWorkspaceSkillName(rawSkillName);
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(owner.workspaceCwd, scope, skillName),
          () =>
            deleteConfiguredSkill(
              deps,
              owner.workspaceCwd,
              owner.trusted,
              skillName,
              scope,
            ),
        );
        invalidateGlobalConfigStatus(owner.workspaceCwd);
        const runtimes = deps.workspaceRegistry?.listManaged() ?? [
          deps.workspaceRuntime,
        ];
        res.status(200).json({
          ...result,
          activation: reconcileSkills(runtimes),
        });
      } catch (error) {
        invalidateGlobalConfigStatus(owner.workspaceCwd);
        if (!sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route: configRoute });
        }
      }
    },
  );
  // 【補足】ここから従来系 `/workspace/skills/...`（primary ランタイムのワークスペースサービスを直接呼ぶ）。
  // refresh は稼働中セッション（sessionIds 指定可）にスキルを再読み込みさせる。
  // install / delete はスキル単位のロック（skillMutationLockKey: ベースディレクトリ + スキル名）で直列化する。
  // install / delete / enable はいずれも成否にかかわらず状態キャッシュを無効化する。
  const route = 'POST /workspace/skills/:name/enable';
  const batchRoute = 'POST /workspace/skills/enable';
  app.post(
    '/workspace/skills/refresh',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = deps.workspaceRuntime;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      const clientId = deps.parseAndValidateClientId(req, res);
      if (clientId === null) return;
      const refreshRoute = 'POST /workspace/skills/refresh';
      try {
        const input = parseRefreshSessionIds(req.body, res, runtime.bridge);
        if (!input) return;
        const result = await runtime.workspaceService.refreshWorkspaceSkills(
          buildWorkspaceCtx(refreshRoute, clientId),
          input.sessionIds,
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json(result);
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        deps.sendBridgeError(res, error, { route: refreshRoute });
      }
    },
  );
  app.post(
    '/workspace/skills/install',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!requireTrustedWorkspaceRuntime(deps.workspaceRuntime, res)) return;
      const input = parseSkillInstallRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = deps.parseAndValidateClientId(req, res);
      if (clientId === null) return;
      const installRoute = 'POST /workspace/skills/install';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(
            deps.workspaceRuntime.workspaceCwd,
            input.scope,
            input.name,
          ),
          () =>
            deps.workspaceRuntime.workspaceService.installWorkspaceSkill(
              buildWorkspaceCtx(installRoute, clientId),
              input,
            ),
        );
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        res.status(200).json(result);
      } catch (err) {
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        if (!sendSkillManagementError(res, err))
          deps.sendBridgeError(res, err, { route: installRoute });
      }
    },
  );
  app.delete(
    '/workspace/skills/:name',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!requireTrustedWorkspaceRuntime(deps.workspaceRuntime, res)) return;
      const rawSkillName = req.params['name'];
      const scope = parseDeleteScope(req, res);
      if (!rawSkillName || !scope) return;
      let skillName: string;
      try {
        skillName = validateWorkspaceSkillName(rawSkillName);
      } catch (error) {
        sendSkillManagementError(res, error);
        return;
      }
      const clientId = deps.parseAndValidateClientId(req, res);
      if (clientId === null) return;
      const deleteRoute = 'DELETE /workspace/skills/:name';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(
            deps.workspaceRuntime.workspaceCwd,
            scope,
            skillName,
          ),
          () =>
            deps.workspaceRuntime.workspaceService.deleteWorkspaceSkill(
              buildWorkspaceCtx(deleteRoute, clientId),
              skillName,
              scope,
            ),
        );
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        res.status(200).json(result);
      } catch (err) {
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        if (!sendSkillManagementError(res, err))
          deps.sendBridgeError(res, err, { route: deleteRoute });
      }
    },
  );
  app.post(
    '/workspace/skills/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!requireTrustedWorkspaceRuntime(deps.workspaceRuntime, res)) return;
      const input = parseSkillBatchToggleRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = deps.parseAndValidateClientId(req, res);
      if (clientId === null) return;
      try {
        const result =
          await deps.workspaceRuntime.workspaceService.setWorkspaceSkillsEnabled(
            buildWorkspaceCtx(batchRoute, clientId),
            input.skillNames,
            input.enabled,
          );
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        res.status(200).json(result);
      } catch (err) {
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        deps.sendBridgeError(res, err, { route: batchRoute });
      }
    },
  );
  app.post(
    '/workspace/skills/:name/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!requireTrustedWorkspaceRuntime(deps.workspaceRuntime, res)) return;
      const input = parseSkillToggleRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = deps.parseAndValidateClientId(req, res);
      if (clientId === null) return;
      try {
        const result =
          await deps.workspaceRuntime.workspaceService.setWorkspaceSkillEnabled(
            buildWorkspaceCtx(route, clientId),
            input.skillName,
            input.enabled,
          );
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        res.status(200).json(result);
      } catch (err) {
        invalidateGlobalConfigStatus(deps.workspaceRuntime.workspaceCwd);
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}

// 【補足】複数ワークスペース対応版（`/workspaces/:workspace/...`）。単数形との主な違い:
// - 対象ランタイムを `:workspace` から解決し、未信頼なら 403
// - 設定系の変更はコーディネーターの runManagementOperation() で管理操作として実行し
//   （ランタイム停止判定などが「管理操作中」を把握できるようにする）、refreshRuntime: false で
//   即時再読み込みを抑えて、代わりに reconcileSkills() で再照合を依頼する
// - snapshot ルート（スキル構成のスナップショット）がある
export function registerWorkspaceQualifiedSkillsRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceSkillsRoutesDeps,
    | 'mutate'
    | 'safeBody'
    | 'sendBridgeError'
    | 'getSkillsConfigStatus'
    | 'getSkillsSnapshot'
    | 'invalidateSkillsConfigStatus'
    | 'archiveInstalls'
    | 'getWorkspaceTrustPolicySnapshot'
  > & { workspaceRegistry: WorkspaceRegistry },
): void {
  app.get(
    '/workspaces/:workspace/config/skills/install-attempts/:attemptId',
    async (req, res) => {
      const entry = resolveWorkspaceEntryFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!entry) return;
      await sendArchiveAttempt(req, res, 'workspace', deps, entry, undefined);
    },
  );
  // 【補足】状態キャッシュの無効化。workspace スコープならそのワークスペースだけ、
  // global スコープなら全ワークスペースを無効化する（global の変更は全員に見えるため）。
  const invalidateConfigStatus = (
    runtime: WorkspaceRuntime,
    scope: WorkspaceSkillScope = 'workspace',
  ) => {
    if (scope === 'workspace') {
      deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
      return;
    }
    for (const entry of deps.workspaceRegistry.listAllEntries()) {
      deps.invalidateSkillsConfigStatus(entry.workspaceCwd);
    }
  };
  app.post(
    '/workspaces/:workspace/skills/refresh',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const refreshRoute = 'POST /workspaces/:workspace/skills/refresh';
      try {
        const input = parseRefreshSessionIds(req.body, res, runtime.bridge);
        if (!input) return;
        const result = await runtime.workspaceService.refreshWorkspaceSkills(
          createBuildWorkspaceCtx(runtime.workspaceCwd)(refreshRoute, clientId),
          input.sessionIds,
        );
        invalidateConfigStatus(runtime);
        res.status(200).json(result);
      } catch (error) {
        invalidateConfigStatus(runtime);
        deps.sendBridgeError(res, error, { route: refreshRoute });
      }
    },
  );
  app.get('/workspaces/:workspace/config/skills/snapshot', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    const entry = resolveWorkspaceEntryFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!entry) return;
    // 【補足】スナップショット取得前の世代を覚えておき、await 後に世代・状態・信頼が変わっていたら 409 を返す
    // （取得中にワークスペースが差し替わった場合に古い内容を返さないため）。
    const generation = entry.current;
    if (!deps.getSkillsSnapshot) {
      res.status(501).json({ code: 'skills_snapshot_unavailable' });
      return;
    }
    try {
      const snapshot = await deps.getSkillsSnapshot(runtime.workspaceCwd);
      generation?.guard.assertOpen();
      if (
        entry.state !== 'active' ||
        entry.current !== generation ||
        !runtime.trusted
      ) {
        res.status(409).json({ code: 'workspace_generation_closed' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(snapshot);
    } catch (error) {
      deps.sendBridgeError(res, error, {
        route: 'GET /workspaces/:workspace/config/skills/snapshot',
      });
    }
  });
  app.get('/workspaces/:workspace/config/skills', async (req, res) => {
    const entry = resolveWorkspaceEntryFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!entry) return;
    const configRoute = 'GET /workspaces/:workspace/config/skills';
    try {
      // 【補足】構成一覧はランタイムが非 active でも返せる（信頼フラグだけ渡して、未信頼時の扱いは下位に任せる）。
      res
        .status(200)
        .json(
          await deps.getSkillsConfigStatus(
            entry.workspaceCwd,
            entry.state === 'active' && entry.current?.runtime.trusted === true,
          ),
        );
    } catch (error) {
      deps.sendBridgeError(res, error, { route: configRoute });
    }
  });
  app.get('/workspaces/:workspace/runtime/skills', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    const runtimeRoute = 'GET /workspaces/:workspace/runtime/skills';
    try {
      res
        .status(200)
        .json(
          await runtime.workspaceService.getWorkspaceSkillsRuntimeStatus(
            createBuildWorkspaceCtx(runtime.workspaceCwd)(runtimeRoute),
          ),
        );
    } catch (error) {
      deps.sendBridgeError(res, error, { route: runtimeRoute });
    }
  });
  app.post(
    [
      '/workspaces/:workspace/config/skills/install',
      '/workspaces/:workspace/config/skills/install-archive',
    ],
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const rawArchive = /\/install-archive\/?$/.test(req.path);
      const body = deps.safeBody(req);
      if (rawArchive || isZipFileRequest(body)) {
        try {
          const coordinator = requireRuntimeCoordinator(runtime, res);
          if (!coordinator) return;
          const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
            runtime.workspaceId,
          );
          const input = parseSkillArchiveRequest(
            req,
            body,
            'workspace',
            rawArchive,
          );
          await runSkillArchiveInstall(req, res, input, {
            store: deps.archiveInstalls,
            owner: deps.archiveInstalls.owner('workspace', entry ?? runtime),
            workspaceId: runtime.workspaceId,
            generationId: entry?.current?.generationId,
            locks: skillConfigMutationLocks,
            lockKey: skillMutationLockKey(
              runtime.workspaceCwd,
              'workspace',
              input.name,
            ),
            assertActive: bindArchiveGeneration(
              deps.workspaceRegistry,
              entry,
              runtime,
            ),
            install: async (request, options) => {
              try {
                return await coordinator.runManagementOperation(() =>
                  runtime.workspaceService.installWorkspaceSkill(
                    createBuildWorkspaceCtx(runtime.workspaceCwd)(
                      'POST /workspaces/:workspace/config/skills/install-archive',
                    ),
                    request,
                    { ...options, refreshRuntime: false },
                  ),
                );
              } finally {
                deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
              }
            },
            reconcile: () => reconcileSkills([runtime]),
          });
        } catch (error) {
          sendSkillArchiveError(res, error);
        }
        return;
      }
      const input = parseSkillInstallRequest(req, res, deps.safeBody);
      if (!input || rejectQualifiedGlobalScope(input.scope, res)) return;
      const coordinator = requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const configRoute = 'POST /workspaces/:workspace/config/skills/install';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(runtime.workspaceCwd, 'workspace', input.name),
          () =>
            coordinator.runManagementOperation(() =>
              runtime.workspaceService.installWorkspaceSkill(
                createBuildWorkspaceCtx(runtime.workspaceCwd)(configRoute),
                input,
                { refreshRuntime: false },
              ),
            ),
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route: configRoute });
        }
      }
    },
  );
  app.delete(
    '/workspaces/:workspace/config/skills/:name',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const scope = parseDeleteScope(req, res);
      const rawSkillName = req.params['name'];
      if (!rawSkillName || !scope || rejectQualifiedGlobalScope(scope, res)) {
        return;
      }
      const coordinator = requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const configRoute = 'DELETE /workspaces/:workspace/config/skills/:name';
      try {
        const skillName = validateWorkspaceSkillName(rawSkillName);
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(runtime.workspaceCwd, 'workspace', skillName),
          () =>
            coordinator.runManagementOperation(() =>
              runtime.workspaceService.deleteWorkspaceSkill(
                createBuildWorkspaceCtx(runtime.workspaceCwd)(configRoute),
                skillName,
                scope,
                { refreshRuntime: false },
              ),
            ),
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          activation: reconcileSkills([runtime]),
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        if (!sendSkillManagementError(res, error)) {
          deps.sendBridgeError(res, error, { route: configRoute });
        }
      }
    },
  );
  app.post(
    '/workspaces/:workspace/config/skills/:name/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const input = parseSkillToggleRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const coordinator = requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const configRoute =
        'POST /workspaces/:workspace/config/skills/:name/enable';
      try {
        const result = await coordinator.runManagementOperation(() =>
          runtime.workspaceService.setWorkspaceSkillEnabled(
            createBuildWorkspaceCtx(runtime.workspaceCwd)(
              configRoute,
              clientId,
            ),
            input.skillName,
            input.enabled,
            { refreshRuntime: false },
          ),
        );
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        res.status(200).json({
          ...result,
          // 【補足】実際に変化があったときだけ再照合を依頼し、変化なしなら既存の activation をそのまま返す。
          activation: result.changed
            ? reconcileSkills([runtime])
            : result.activation,
        });
      } catch (error) {
        deps.invalidateSkillsConfigStatus(runtime.workspaceCwd);
        deps.sendBridgeError(res, error, { route: configRoute });
      }
    },
  );
  const route = 'POST /workspaces/:workspace/skills/:name/enable';
  const batchRoute = 'POST /workspaces/:workspace/skills/enable';
  app.post(
    '/workspaces/:workspace/skills/install',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const input = parseSkillInstallRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const installRoute = 'POST /workspaces/:workspace/skills/install';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(runtime.workspaceCwd, input.scope, input.name),
          () =>
            runtime.workspaceService.installWorkspaceSkill(
              createBuildWorkspaceCtx(runtime.workspaceCwd)(
                installRoute,
                clientId,
              ),
              input,
            ),
        );
        invalidateConfigStatus(runtime, input.scope);
        res.status(200).json(result);
      } catch (err) {
        invalidateConfigStatus(runtime, input.scope);
        if (!sendSkillManagementError(res, err))
          deps.sendBridgeError(res, err, { route: installRoute });
      }
    },
  );
  app.delete(
    '/workspaces/:workspace/skills/:name',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const rawSkillName = req.params['name'];
      const scope = parseDeleteScope(req, res);
      if (!rawSkillName || !scope) return;
      let skillName: string;
      try {
        skillName = validateWorkspaceSkillName(rawSkillName);
      } catch (error) {
        sendSkillManagementError(res, error);
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const deleteRoute = 'DELETE /workspaces/:workspace/skills/:name';
      try {
        const result = await skillConfigMutationLocks.runExclusive(
          skillMutationLockKey(runtime.workspaceCwd, scope, skillName),
          () =>
            runtime.workspaceService.deleteWorkspaceSkill(
              createBuildWorkspaceCtx(runtime.workspaceCwd)(
                deleteRoute,
                clientId,
              ),
              skillName,
              scope,
            ),
        );
        invalidateConfigStatus(runtime, scope);
        res.status(200).json(result);
      } catch (err) {
        invalidateConfigStatus(runtime, scope);
        if (!sendSkillManagementError(res, err))
          deps.sendBridgeError(res, err, { route: deleteRoute });
      }
    },
  );
  app.post(
    '/workspaces/:workspace/skills/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const input = parseSkillBatchToggleRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      try {
        const result = await runtime.workspaceService.setWorkspaceSkillsEnabled(
          createBuildWorkspaceCtx(runtime.workspaceCwd)(batchRoute, clientId),
          input.skillNames,
          input.enabled,
        );
        invalidateConfigStatus(runtime);
        res.status(200).json(result);
      } catch (err) {
        invalidateConfigStatus(runtime);
        deps.sendBridgeError(res, err, { route: batchRoute });
      }
    },
  );
  app.post(
    '/workspaces/:workspace/skills/:name/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const input = parseSkillToggleRequest(req, res, deps.safeBody);
      if (!input) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      try {
        const result = await runtime.workspaceService.setWorkspaceSkillEnabled(
          createBuildWorkspaceCtx(runtime.workspaceCwd)(route, clientId),
          input.skillName,
          input.enabled,
        );
        invalidateConfigStatus(runtime);
        res.status(200).json(result);
      } catch (err) {
        invalidateConfigStatus(runtime);
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}
