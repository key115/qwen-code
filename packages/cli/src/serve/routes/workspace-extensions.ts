/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「拡張機能（extensions）」関連 HTTP ルートを
// まとめて登録する（registerWorkspaceExtensionRoutes）。大きく 3 系統ある:
//   1. 従来の単数形ルート `/workspace/extensions/...`（プライマリワークスペース専用。registerFor()）
//      一覧・概要・詳細・オペレーション照会・対話応答・アーカイブ/ソースからのインストール・
//      更新確認・再読み込み・有効化/無効化・更新・アンインストール
//   2. デーモン全体のカタログ `/extensions/...`（拡張 ID＝64 桁 hex で指定。既定の有効化状態・
//      インストール・更新・削除）
//   3. ワークスペース単位 `/workspaces/:workspace/extensions/...`（ワークスペースごとの有効化上書き、
//      拡張内スキルの有効/無効、再読み込み）。workspaceRegistry がある場合のみ登録。
// 変更系はすべて非同期「オペレーション」として受け付け（202 + operationId）、実処理は
// ./workspace-extensions-controller.ts の ExtensionsController.runQueuedExtensionMutation() に委ねる。
// 実際の拡張のダウンロード・展開・ストア更新は core の ExtensionManager が行う。
// 呼び出し元: packages/cli/src/serve/server.ts の createServeApp()。
// また 30 秒ごとに拡張ストアの世代（generation）を監視し、他プロセスによる変更を
// 各ワークスペースのセッションへ反映する（reconcileExternalGeneration）。

import { registerManagedPackagePreparation } from './managed-package-preparation.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  parseInstallSource,
  redactUrlCredentials,
  getErrorMessage,
  SettingScope,
  type Extension,
  type ExtensionInstallMetadata,
  type ExtensionManager,
  type ExtensionStoreSnapshot,
  type ClaudeMarketplaceConfig,
  type ExtensionSetting,
  type ExtensionCredentialPersistence,
  type ExtensionGitCredential,
  ExtensionNotUpdatableError,
  isSupportedArchiveUrl,
  qualifySkillName,
  validateSkillName,
} from '@qwen-code/qwen-code-core';
import { isNpmPackage } from '@qwen-code/qwen-code-core/extension/npm.js';
import express, {
  type Application,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { loadSettings } from '../../config/settings.js';
import {
  lookupSkillDisablement,
  resolveSkillSettings,
} from '../../config/skill-settings.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { createFifoTaskQueue } from '../extension-operation-scheduler.js';
import { isBlockedAuthProviderHost } from '../server/auth-provider-helpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { safeBody as safeBodyType } from '../server/request-helpers.js';
import {
  MAX_SKILL_NAME_LENGTH,
  parseRefreshSessionIds,
} from '../server/request-helpers.js';
import {
  isPortableAbsolutePath,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  createExtensionsController,
  redactExtensionDisplaySource,
  type ExtensionPendingInteraction,
  type ExtensionOperationContext,
  type ExtensionMutationEvent,
  type ExtensionsController,
  type RuntimeReconciliationReservation,
} from './workspace-extensions-controller.js';

// 【補足】`typeof safeBodyType` は「関数 safeBody の型」を取り出す型クエリ。
// import type で値を読み込まずに型だけを参照している（Java にはない TypeScript 固有の機能）。
type SafeBody = typeof safeBodyType;

// 【補足】各種期限・上限:
//   - 準備（ダウンロード・展開等）の期限 10 分、ユーザー対話（設定値入力・プラグイン選択）待ちの期限 10 分。
//     対話がありうる操作はその合計 20 分を期限にする。
//   - 更新確認の期限 2 分、アップロードされるアーカイブの上限 10MB、一括操作の最大件数 100。
const EXTENSION_PREPARE_DEADLINE_MS = 10 * 60_000;
const EXTENSION_INTERACTION_DEADLINE_MS = 10 * 60_000;
const EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS =
  EXTENSION_PREPARE_DEADLINE_MS + EXTENSION_INTERACTION_DEADLINE_MS;
const EXTENSION_UPDATE_CHECK_DEADLINE_MS = 2 * 60_000;
const EXTENSION_ARCHIVE_UPLOAD_LIMIT = '10mb';
const MAX_EXTENSION_BATCH_SIZE = 100;

const extensionArchiveBodyParser = express.raw({
  type: 'application/octet-stream',
  limit: EXTENSION_ARCHIVE_UPLOAD_LIMIT,
});

// 【補足】デーモン経由で許可するインストール元の種類を検証する。
// local（ローカルパス）はデーモンホスト上の絶対パスのみ許可し、ref/autoUpdate は指定不可。
// git / github-release / npm は許可。それ以外（例: archive-url 等）は拒否して例外を投げる。
const assertDaemonExtensionInstallSource = (
  installMetadata: ExtensionInstallMetadata,
  source: string,
  ref: string | undefined,
  autoUpdate: boolean | undefined,
): void => {
  if (installMetadata.type === 'local') {
    if (!path.isAbsolute(source)) {
      throw new Error(
        'Local extension sources must be absolute daemon-host paths; relative paths are not supported over the daemon endpoint.',
      );
    }
    if (ref || autoUpdate) {
      throw new Error(
        '`ref` and `autoUpdate` are not applicable for local extensions.',
      );
    }
    return;
  }
  if (
    installMetadata.type === 'git' ||
    installMetadata.type === 'github-release' ||
    installMetadata.type === 'npm'
  ) {
    return;
  }
  throw new Error(
    'Only GitHub, Git, npm, and absolute local path extension installs are supported over the daemon endpoint.',
  );
};

// 【補足】アップロードされるアーカイブのファイル名を検証し、拡張子（.zip / .tar.gz）を判定する。
// パス区切り文字（/ \）や制御文字を含むもの、空文字、255 バイト超は null（不正）。
const parseExtensionArchiveFilename = (
  value: unknown,
): { filename: string; suffix: '.zip' | '.tar.gz' } | null => {
  const invalidCharacter =
    typeof value === 'string' &&
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return (
        character === '/' || character === '\\' || code < 32 || code === 127
      );
    });
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 255 ||
    invalidCharacter
  ) {
    return null;
  }
  const lower = value.toLowerCase();
  if (lower.endsWith('.tar.gz')) return { filename: value, suffix: '.tar.gz' };
  if (lower.endsWith('.zip')) return { filename: value, suffix: '.zip' };
  return null;
};

// Runs before the body parser so invalid uploads are rejected without
// buffering up to the full archive limit.
// ボディパーサーより前に実行し、不正なアップロードはアーカイブ上限いっぱいまで
// バッファリングすることなく拒否する。
// 【補足】?consent=true（ユーザーの明示的同意）と ?filename の妥当性を確認する。
const extensionArchiveUploadMetadata: RequestHandler = (req, res, next) => {
  if (req.query['consent'] !== 'true') {
    res.status(400).json({
      error: 'Extension installation requires explicit consent',
    });
    return;
  }
  if (!parseExtensionArchiveFilename(req.query['filename'])) {
    res.status(400).json({
      error: '`filename` must name a .zip or .tar.gz archive',
    });
    return;
  }
  next();
};

// 【補足】有効化/無効化の適用範囲（"user" = ユーザー全体、"workspace" = このワークスペースのみ）を
// core の SettingScope 列挙値へ変換する。不正なら 400 を送って null。
const parseExtensionScope = (
  body: Record<string, unknown>,
  res: Response,
): SettingScope | null => {
  const scope = body['scope'];
  if (scope !== 'user' && scope !== 'workspace') {
    res
      .status(400)
      .json({ error: '`scope` must be either "user" or "workspace"' });
    return null;
  }
  return scope === 'user' ? SettingScope.User : SettingScope.Workspace;
};

// 【補足】一括操作用の `extensionNames` 配列を検証する（1〜100 件、英数字と - _ . のみ）。
// 大文字小文字を無視して重複を除き、最初に出現した表記を残す。不正なら 400 を送って undefined。
const parseExtensionBatchNames = (
  req: Request,
  res: Response,
  safeBody: SafeBody,
): string[] | undefined => {
  const rawNames = safeBody(req)['extensionNames'];
  if (
    !Array.isArray(rawNames) ||
    rawNames.length === 0 ||
    rawNames.length > MAX_EXTENSION_BATCH_SIZE ||
    !rawNames.every((name) => typeof name === 'string')
  ) {
    res.status(400).json({
      error: `\`extensionNames\` must be a non-empty string array (max ${MAX_EXTENSION_BATCH_SIZE})`,
      code: 'invalid_extension_names',
    });
    return undefined;
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of rawNames as string[]) {
    if (!/^[a-zA-Z0-9-_.]+$/.test(name)) {
      res.status(400).json({
        error: `Invalid extension name "${name}"`,
        code: 'invalid_extension_name',
      });
      return undefined;
    }
    const normalizedName = name.toLowerCase();
    if (seen.has(normalizedName)) continue;
    seen.add(normalizedName);
    names.push(name);
  }
  return names;
};

// 【補足】npm 拡張用の `registry` URL を検証する（SSRF・資格情報漏えい対策）。
// https のみ、URL 内の認証情報（user:pass@）は禁止、ブロック対象ホスト
// （isBlockedAuthProviderHost: localhost やループバック等の内部宛先）は禁止。末尾の `/` を除いて返す。
const parseExtensionRegistryUrl = (
  value: string,
  res: Response,
): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    res.status(400).json({ error: '`registry` must be a valid URL' });
    return null;
  }
  if (parsed.protocol !== 'https:') {
    res.status(400).json({ error: '`registry` must use https' });
    return null;
  }
  if (parsed.username || parsed.password) {
    res.status(400).json({ error: '`registry` must not include credentials' });
    return null;
  }
  if (isBlockedAuthProviderHost(parsed.hostname)) {
    res.status(400).json({ error: '`registry` host is not allowed' });
    return null;
  }
  return parsed.toString().replace(/\/$/, '');
};

// 【補足】インストール元文字列を「URL かもしれないもの」として解析する。
//   - Windows のドライブパス（C:\...）は URL ではないので null。
//   - 普通に URL として解析できればそれを返す。
//   - 解析できない場合、scp 形式の SSH 記法（例: git@github.com:owner/repo）なら
//     ホスト部分を取り出して ssh:// URL として返す（後続でホスト判定・https 強制に使う）。
//   - コロンより前に `/` がある（ローカルパスらしい）等は null。
const parsePotentialSourceUrl = (source: string): URL | null => {
  if (/^[a-zA-Z]:[\\/]/.test(source)) return null;
  try {
    return new URL(source);
  } catch {
    const colonIndex = source.indexOf(':');
    if (colonIndex >= 0 && source.slice(0, colonIndex).includes('/')) {
      return null;
    }
    const sshMatch = /^(?:[^@]+@)?(\[[^\]]+\]|[^:]+):/.exec(source);
    if (!sshMatch?.[1]) return null;
    try {
      return new URL(`ssh://${sshMatch[1]}`);
    } catch {
      return null;
    }
  }
};

interface ParsedExtensionInstallSource {
  source: string;
  gitCredential?: ExtensionGitCredential;
}

// 【補足】インストール元を検証し、URL に埋め込まれた Git 資格情報（https://user:token@host/...）を
// 分離する。手順:
//   1. credentialPersistence は "stored"（保存）/"one_time"（一度だけ使う）/未指定のみ。
//   2. URL でなければ（ローカルパスや npm 名）そのまま返す。資格情報の永続化指定は不可。
//   3. URL ならブロック対象ホストを拒否し、https を必須にする。
//   4. ユーザー情報（@）が無ければそのまま返す。
//   5. 制御文字・不正なパーセントエンコード・長すぎる値（ユーザー名 256B、パスワード 4096B）を拒否。
//   6. URL から資格情報を取り除いた source と、gitCredential（既定は one_time）に分けて返す。
// これにより資格情報がオペレーション履歴やログに source として残らないようにしている。
const parseExtensionInstallSource = (
  source: string,
  persistence: unknown,
  res: Response,
): ParsedExtensionInstallSource | null => {
  if (
    persistence !== undefined &&
    persistence !== 'stored' &&
    persistence !== 'one_time'
  ) {
    res.status(400).json({
      error: '`credentialPersistence` must be "stored" or "one_time"',
    });
    return null;
  }
  const parsed = parsePotentialSourceUrl(source);
  if (!parsed) {
    if (persistence !== undefined) {
      res.status(400).json({
        error: '`credentialPersistence` requires source URL credentials',
      });
      return null;
    }
    return { source };
  }
  if (isBlockedAuthProviderHost(parsed.hostname)) {
    res.status(400).json({ error: '`source` host is not allowed' });
    return null;
  }
  if (parsed.protocol !== 'https:') {
    res.status(400).json({ error: '`source` must use https' });
    return null;
  }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(source)?.[1];
  const hasUserInfo =
    !!parsed.username || !!parsed.password || authority?.includes('@') === true;
  if (!hasUserInfo) {
    if (persistence !== undefined) {
      res.status(400).json({
        error: '`credentialPersistence` requires source URL credentials',
      });
      return null;
    }
    return { source };
  }
  const hasControlCharacter = (value: string): boolean =>
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    });
  if (hasControlCharacter(source)) {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  const invalidText = (value: string, maxBytes: number): boolean =>
    Buffer.byteLength(value, 'utf8') > maxBytes || hasControlCharacter(value);
  if (
    (!username && !password) ||
    invalidText(username, 256) ||
    invalidText(password, 4096)
  ) {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  parsed.username = '';
  parsed.password = '';
  const credentialPersistence = (persistence ??
    'one_time') as ExtensionCredentialPersistence;
  return {
    source: parsed.toString(),
    gitCredential: {
      username,
      password,
      persistence: credentialPersistence,
    },
  };
};

// 【補足】parseInstallSource() で判定された git 型のインストール元について、
// https かつ許可ホストであることを再確認する（git 以外は true）。
const validateExtensionSourceMetadata = (
  installMetadata: ExtensionInstallMetadata,
): boolean => {
  if (installMetadata.type !== 'git') return true;
  const parsed = parsePotentialSourceUrl(installMetadata.source);
  return (
    !!parsed &&
    parsed.protocol === 'https:' &&
    !isBlockedAuthProviderHost(parsed.hostname)
  );
};

// 【補足】読み込み済み拡張を名前（大文字小文字無視）で探す。見つからず、指定値が URL や
// `@` を含む（インストール元らしい）場合は installMetadata.source との一致でも探す。
const findLoadedExtension = (
  extensionManager: ExtensionManager,
  extensionName: string,
): Extension | undefined => {
  const requested = extensionName.toLowerCase();
  const extensions = extensionManager.getLoadedExtensions();
  const byName = extensions.find(
    (extension) => extension.name.toLowerCase() === requested,
  );
  if (byName) return byName;
  if (!extensionName.includes('://') && !extensionName.includes('@')) {
    return undefined;
  }
  return extensions.find(
    (extension) =>
      extension.installMetadata?.source?.toLowerCase() === requested,
  );
};

// 【補足】PUT .../extensions/:extensionId/state のボディ `{ skills: [{ name, state }] }` を検証する。
// skills 以外のキーは拒否（将来の他リソースグループ用に予約【推測】）、件数は 1〜100、
// スキル名は validateSkillName と長さ上限で検証し、大文字小文字無視で重複を禁止する。
// ここでは safeBody を使わず req.body を直接見ている（未知キーの検出が必要なため【推測】）。
const parseExtensionSkillStates = (
  req: Request,
  res: Response,
): Array<{ name: string; state: 'enabled' | 'disabled' }> | undefined => {
  const rawBody: unknown = req.body;
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    res.status(400).json({
      error: 'Extension state update must be an object',
      code: 'invalid_extension_skill_states',
    });
    return undefined;
  }
  const body = rawBody as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== 'skills')) {
    res.status(400).json({
      error: 'Only the skills resource group is supported',
      code: 'unsupported_extension_state_group',
    });
    return undefined;
  }
  const skills = body['skills'];
  if (
    !Array.isArray(skills) ||
    skills.length < 1 ||
    skills.length > MAX_EXTENSION_BATCH_SIZE
  ) {
    res.status(400).json({
      error: `\`skills\` must contain between 1 and ${MAX_EXTENSION_BATCH_SIZE} states`,
      code: 'invalid_extension_skill_states',
    });
    return undefined;
  }
  const updates: Array<{ name: string; state: 'enabled' | 'disabled' }> = [];
  const names = new Set<string>();
  for (const raw of skills as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'Invalid skill state' });
      return undefined;
    }
    const item = raw as Record<string, unknown>;
    const name = typeof item['name'] === 'string' ? item['name'].trim() : '';
    const state = item['state'];
    try {
      validateSkillName(name);
      if (name.length > MAX_SKILL_NAME_LENGTH) {
        throw new Error(
          `Skill name exceeds ${MAX_SKILL_NAME_LENGTH} characters`,
        );
      }
      if (state !== 'enabled' && state !== 'disabled') {
        throw new Error('Skill state must be enabled or disabled');
      }
      const normalized = name.toLowerCase();
      if (names.has(normalized))
        throw new Error(`Duplicate skill name "${name}"`);
      names.add(normalized);
      updates.push({ name, state });
    } catch (error) {
      res.status(400).json({
        error: getErrorMessage(error),
        code: 'invalid_extension_skill_states',
      });
      return undefined;
    }
  }
  return updates;
};

// 【補足】拡張に含まれる各スキルについて、このワークスペースでの実効的な有効/無効と、
// 無効の理由（disabledReason）を計算する。
//   - 親の拡張自体が無効 → 'inactive_extension'
//   - settings の無効化指定（disablements）に一致 → その理由（ロックされた範囲 lockedScope も返す）
//   - settings の有効化名（enabledNames）に無く、拡張ストア側の既定/ワークスペース設定も無効 → 'default'
// loadSettings は未信頼ワークスペースではワークスペース設定を読まない（skipWorkspaceSettings）。
// `NonNullable<X['resourceStates']>['skills']` は型の一部を取り出すインデックスアクセス型。
const buildExtensionSkillStates = (
  manager: ExtensionManager,
  extension: Extension,
  snapshot: ExtensionStoreSnapshot,
  runtime: WorkspaceRuntime,
): NonNullable<ExtensionMutationEvent['resourceStates']>['skills'] => {
  const settings = resolveSkillSettings(
    loadSettings(runtime.workspaceCwd, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !runtime.trusted,
      workspaceTrusted: runtime.trusted,
    }),
  );
  const parentEnabled =
    extension.isActive &&
    manager.getExtensionActivationFromSnapshot(
      extension.id,
      snapshot,
      runtime.workspaceCwd,
    ).effective === 'enabled';
  return (extension.skills ?? []).map((skill) => {
    // The registry identity this skill will have once registered. The store
    // and the manifest defaults below keep using the authored name.
    // このスキルが登録された後に持つレジストリ上の識別名。ストアと下のマニフェスト既定値は
    // 作者が付けた名前（authored name）を引き続き使う。
    // 【補足】qualifySkillName は拡張名で修飾した名前 `<拡張名>:<スキル名>` を作る（core の skills/types.ts）。
    const registryName = qualifySkillName(extension.name, skill.name);
    const internal = manager.getExtensionSkillState(
      extension.id,
      skill.name,
      runtime.workspaceCwd,
      snapshot,
    );
    const disablement = lookupSkillDisablement(settings.disablements, {
      name: registryName,
      authoredName: skill.name,
    });
    const disabledReason = !parentEnabled
      ? 'inactive_extension'
      : (disablement?.reason ??
        // A grant matches the registry identity only, so a legacy bare
        // `skills.enabled` entry no longer opts an extension skill in.
        // 許可（grant）はレジストリ上の識別名にしか一致しないので、旧来の修飾なしの
        // `skills.enabled` エントリでは、もはや拡張のスキルを有効化（オプトイン）できない。
        (!settings.enabledNames.has(registryName.trim().toLowerCase()) &&
        !(internal.workspaceEnabled ?? internal.defaultEnabled)
          ? 'default'
          : undefined));
    return {
      name: skill.name,
      ...internal,
      effectiveEnabled: !disabledReason,
      ...(disabledReason ? { disabledReason } : {}),
      ...(parentEnabled && disablement?.lockedScope
        ? { lockedScope: disablement.lockedScope }
        : {}),
    };
  });
};

// 【補足】server.ts の createServeApp() から渡される依存。
//   - boundWorkspace / bridge / workspace: プライマリワークスペースのパス・ACP ブリッジ・サービス
//   - mutate: 変更系ルートの認可ゲート、safeBody: ボディ取り出し、sendBridgeError: エラー応答
//   - isWorkspaceTrusted / captureGenerationAssertion: プライマリの信頼判定と世代ガード
//   - workspaceRegistry: マルチワークスペース用レジストリ（あれば /workspaces/... ルートを有効化）
//   - conversationRuntimeActivity: 会話ランタイムの活動ゲート。反映処理をその中で実行する
//     （実行中ターンとの競合回避のため【推測】）
interface RegisterWorkspaceExtensionRoutesDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: SafeBody;
  sendBridgeError: SendBridgeError;
  maxExtensionOperationHistory?: number;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  /**
   * The primary runtime's resolved environment, forwarded to the primary
   * workspace's controller so its telemetry consent and proxy reads resolve
   * against that runtime instead of the daemon's shared `process.env`.
   *
   * 日本語
   * プライマリランタイムの解決済み環境変数。プライマリワークスペースのコントローラーに
   * 渡され、テレメトリの同意とプロキシの読み取りを、デーモン共有の `process.env` ではなく
   * そのランタイムに対して解決させる。
   */
  env?: Readonly<NodeJS.ProcessEnv>;
  // Enables V2 workspace projection and targeted reconciliation routes.
  // V2 のワークスペース単位の投影（projection）と、対象を絞った反映（reconciliation）ルートを有効にする。
  workspaceRegistry?: WorkspaceRegistry;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

/**
 * Resolves the extensions controller for a request. Returns `null` (after
 * emitting the appropriate error) when the workspace selector is unknown, or
 * when a mutation targets an untrusted workspace.
 *
 * 日本語
 * リクエストに対応する拡張コントローラーを解決する。ワークスペースの指定が不明な場合や、
 * 変更操作が未信頼ワークスペースを対象とする場合は、適切なエラーを送信した後に `null` を返す。
 * 【補足】requireTrust=true は変更系ルート。現状 registerFor() は従来の
 * `/workspace/extensions` に対してのみ呼ばれ、常にプライマリのコントローラーを返す
 * （ワークスペース指定の解決は行っていない）。
 */
type ResolveController = (
  req: Request,
  res: Response,
  requireTrust: boolean,
) => ExtensionsController | null;

export function registerWorkspaceExtensionRoutes(
  app: Application,
  deps: RegisterWorkspaceExtensionRoutesDeps,
): void {
  const {
    boundWorkspace,
    bridge,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    workspaceRegistry,
  } = deps;
  const maxExtensionOperationHistory = deps.maxExtensionOperationHistory;
  // 【補足】createExtensionsController() に渡す依存を組み立てる。ws がプライマリなら
  // deps の信頼判定・世代ガード・env を使い、それ以外ならレジストリから信頼状態を引く。
  // 条件付きスプレッド `...(cond ? {...} : {})` で、該当しないプロパティはキーごと省く。
  const controllerDeps = (
    ws: string,
    wsBridge: AcpSessionBridge,
    wsService: DaemonWorkspaceService,
  ) => {
    const isWorkspaceTrusted =
      ws === boundWorkspace
        ? deps.isWorkspaceTrusted
        : workspaceRegistry
          ? () => workspaceRegistry.getByWorkspaceCwd(ws)?.trusted ?? false
          : undefined;
    return {
      boundWorkspace: ws,
      bridge: wsBridge,
      workspace: wsService,
      ...(isWorkspaceTrusted ? { isWorkspaceTrusted } : {}),
      ...(ws === boundWorkspace && deps.captureGenerationAssertion
        ? { captureGenerationAssertion: deps.captureGenerationAssertion }
        : {}),
      // `deps.env` is the PRIMARY runtime's environment. Restricting it to the
      // primary controller is a construction-time guard, not the whole
      // scoping: that one controller also builds managers for OTHER hosted
      // workspaces (`createExtensionManager(runtime.workspaceCwd, …)`), and it
      // re-checks per manager, applying the env only when `workspaceDir ===
      // boundWorkspace`. A secondary workspace therefore never resolves
      // anything from the primary's env: its proxy comes from its own settings
      // alone, and its consent from its own settings plus a daemon-wide
      // ambient opt-out — an ambient opt-IN is not its choice and is refused
      // (see `consentEnv` in `workspace-extensions-controller.ts`). It does
      // not get its own runtime env either, which is not visible from here.
      //
      // 日本語
      // `deps.env` はプライマリランタイムの環境変数。これをプライマリのコントローラーに限定するのは
      // 構築時のガードであって、スコープ制御のすべてではない。その 1 つのコントローラーは
      // 他のホストされたワークスペース用のマネージャーも生成し
      // （`createExtensionManager(runtime.workspaceCwd, …)`）、マネージャーごとに再確認して
      // `workspaceDir === boundWorkspace` のときだけ env を適用する。したがって、セカンダリの
      // ワークスペースはプライマリの env から何も解決しない: プロキシは自身の設定のみから、
      // 同意は自身の設定とデーモン全体の環境によるオプトアウトから決まる — 環境による
      // オプトイン（opt-IN）はそのワークスペース自身の選択ではないので拒否される
      // （`workspace-extensions-controller.ts` の `consentEnv` を参照）。セカンダリは自身の
      // ランタイム env も受け取らない（ここからは見えないため）。
      ...(ws === boundWorkspace && deps.env ? { env: deps.env } : {}),
      ...(maxExtensionOperationHistory === undefined
        ? {}
        : { maxExtensionOperationHistory }),
    };
  };

  // 【補足】プライマリワークスペース用のコントローラー。このファイルではコントローラーは
  // これ 1 つだけで、他ワークスペース向けの操作も createExtensionManager(runtime.workspaceCwd, …)
  // でワークスペースを指定したマネージャーを作って処理する。
  const primaryController = createExtensionsController(
    controllerDeps(boundWorkspace, bridge, workspace),
  );
  // 【補足】ユーザー対話（インストール中に必要になる設定値の入力 / マーケットプレイスの
  // プラグイン選択）の仕組み:
  //   1. ExtensionManager が requestSetting / requestChoicePlugin を呼ぶと、
  //      waitForExtensionInteraction() が Promise を作り、オペレーションを
  //      'waiting_for_input' にして interaction を公開する（クライアントはポーリングで知る）。
  //   2. クライアントは POST .../operations/:operationId/interactions/:interactionId で回答し、
  //      保存しておいた resolve(value) が呼ばれて ExtensionManager の処理が再開する。
  //   3. 10 分の期限切れ・キャンセル・新しいインストール要求による置き換え（supersede）時は reject する。
  // `Extract<Union, {kind: 'x'}>` はユニオン型から該当メンバーを抜き出す型、`Omit<T, 'id'>` は
  // id プロパティを除いた型（id はサーバー側で crypto.randomUUID() により採番する）。
  type ExtensionInteractionRequest =
    | Omit<
        Extract<ExtensionPendingInteraction, { kind: 'marketplace_plugin' }>,
        'id'
      >
    | Omit<Extract<ExtensionPendingInteraction, { kind: 'setting' }>, 'id'>;
  const pendingExtensionInteractions = new Map<
    string,
    {
      interaction: ExtensionPendingInteraction;
      resolve: (value: string) => void;
      reject: (reason: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  // 【補足】新しいインストール要求によって置き換えられた（もう続行すべきでない）インストールの
  // operationId 集合。まだ対話待ちに入っていない操作も、対話要求時点でここを見て中止される。
  const supersededInstallOperations = new Set<string>();
  const cancelPendingExtensionInteraction = (
    operationId: string,
    reason: string,
  ): void => {
    const pending = pendingExtensionInteractions.get(operationId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    pendingExtensionInteractions.delete(operationId);
    pending.reject(new Error(reason));
  };
  const supersedeActiveInstallOperations = (
    controller: ExtensionsController,
    currentOperationId: string,
  ): void => {
    for (const operation of controller.getActiveOperations()) {
      if (
        operation.operation !== 'install' ||
        operation.operationId === currentOperationId
      ) {
        continue;
      }
      supersededInstallOperations.add(operation.operationId);
      cancelPendingExtensionInteraction(
        operation.operationId,
        'Extension installation cancelled by a new install request',
      );
    }
  };
  const waitForExtensionInteraction = (
    controller: ExtensionsController,
    operationId: string,
    interaction: ExtensionInteractionRequest,
  ): Promise<string> => {
    if (supersededInstallOperations.delete(operationId)) {
      return Promise.reject(
        new Error('Extension installation superseded by a new install request'),
      );
    }
    const operation = controller.getOperation(operationId);
    if (
      operation &&
      operation.status !== 'queued' &&
      operation.status !== 'running' &&
      operation.status !== 'waiting_for_input'
    ) {
      return Promise.reject(new Error('Extension operation already completed'));
    }
    const pendingInteraction = {
      ...interaction,
      id: crypto.randomUUID(),
    } as ExtensionPendingInteraction;
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingExtensionInteractions.delete(operationId);
        controller.updateOperation(operationId, {
          status: 'failed',
          phase: undefined,
          interaction: undefined,
          error: 'Extension interaction timed out',
        });
        reject(new Error('Extension interaction timed out'));
      }, EXTENSION_INTERACTION_DEADLINE_MS);
      // 【補足】unref() はこのタイマーだけが残っている場合に Node.js プロセスの終了を妨げないようにする。
      timeout.unref?.();
      pendingExtensionInteractions.set(operationId, {
        interaction: pendingInteraction,
        resolve,
        reject,
        timeout,
      });
      controller.updateOperation(operationId, {
        status: 'waiting_for_input',
        phase: undefined,
        interaction: pendingInteraction,
      });
    });
  };
  const extensionInteractionHandlers = (
    controller: ExtensionsController,
    operationId: string,
  ) => ({
    requestSetting: (setting: ExtensionSetting) =>
      waitForExtensionInteraction(controller, operationId, {
        kind: 'setting',
        setting: {
          name: setting.name,
          description: setting.description,
          sensitive: setting.sensitive === true,
        },
      }),
    requestChoicePlugin: (marketplace: ClaudeMarketplaceConfig) => {
      if (marketplace.plugins.length === 0) {
        return Promise.reject(
          new Error(`Marketplace "${marketplace.name}" has no plugins`),
        );
      }
      return waitForExtensionInteraction(controller, operationId, {
        kind: 'marketplace_plugin',
        marketplace: { name: marketplace.name },
        plugins: marketplace.plugins.map((plugin) => ({
          name: plugin.name,
          ...(plugin.description ? { description: plugin.description } : {}),
          source: redactExtensionDisplaySource(
            typeof plugin.source === 'string'
              ? plugin.source
              : plugin.source.source === 'github'
                ? plugin.source.repo
                : plugin.source.url,
          ),
          ...(plugin.category ? { category: plugin.category } : {}),
          ...(plugin.tags ? { tags: plugin.tags } : {}),
        })),
      });
    },
  });
  // 【補足】ランタイム反映（各セッションへの拡張再読み込み）を直列化する同時実行数 1 の FIFO キュー。
  // reserveRuntimeReconciliation() は「先に席だけ取り、実行内容は後で渡す」予約を返す:
  //   1. まだ中身の無い Promise（task）を作り、キューには「task の解決を待ってから実行する」関数を積む。
  //   2. 呼び出し側（コントローラー）がストア確定直後に予約し、後で run(fn) で中身を渡す
  //      （release() なら何もしない）。これで反映が確定順に実行されることを保証する。
  //   3. conversationRuntimeActivity があれば、その run() の中で反映処理を行う。
  // `let provideTask!: ...` の `!` は「代入前に使わない」ことをコンパイラーに約束する確定代入アサーション。
  const runtimeReconciliationQueue = createFifoTaskQueue(1);
  const reserveRuntimeReconciliation = (): RuntimeReconciliationReservation => {
    let provideTask!: (task?: () => Promise<unknown>) => void;
    const task = new Promise<(() => Promise<unknown>) | undefined>(
      (resolve) => {
        provideTask = resolve;
      },
    );
    const queued = runtimeReconciliationQueue.run(async () => {
      const run = await task;
      return run ? await run() : undefined;
    });
    let used = false;
    return {
      run: async <T>(run: () => Promise<T>): Promise<T> => {
        if (used) throw new Error('Runtime reconciliation already released');
        used = true;
        provideTask(
          deps.conversationRuntimeActivity
            ? () => deps.conversationRuntimeActivity!.run(run)
            : run,
        );
        return (await queued) as T;
      },
      release: () => {
        if (used) return;
        used = true;
        provideTask(undefined);
      },
    };
  };
  // 【補足】ワークスペース ID → そのランタイムに反映済みの拡張ストア世代番号。
  // GET /workspaces/:workspace/extensions の appliedGeneration として返し、
  // ストアの desiredGeneration と比べて未反映かどうかをクライアントが判断できる。
  const appliedGenerationByWorkspaceId = new Map<string, number>();
  const onRuntimeReconciled = (
    runtime: WorkspaceRuntime,
    generation: number,
  ): void => {
    appliedGenerationByWorkspaceId.set(runtime.workspaceId, generation);
  };
  const globalReconciliationOptions = () =>
    workspaceRegistry
      ? {
          refreshRuntimes: () => workspaceRegistry.listAll(),
          reserveRuntimeReconciliation,
          onRuntimeReconciled,
        }
      : {};
  // 【補足】変更要求のクライアント ID を検証する対象のブリッジ一覧を返す。
  // 引数（配列 or 配列を返す関数）があればその各ランタイムのブリッジ、無ければ
  // レジストリ全体、レジストリも無ければプライマリのブリッジのみ。
  const mutationClientBridges = (
    runtimes?:
      | readonly WorkspaceRuntime[]
      | (() => readonly WorkspaceRuntime[]),
  ): readonly AcpSessionBridge[] =>
    (typeof runtimes === 'function'
      ? runtimes()
      : (runtimes ?? workspaceRegistry?.listAll())
    )?.map((runtime) => runtime.bridge) ?? [bridge];

  // 【補足】外部変更の反映ポーラー（workspaceRegistry がある場合のみ）。
  // CLI など別プロセスが拡張ストアを書き換えた場合に備え、30 秒ごとに:
  //   1. ストアの現在の世代番号を読む。
  //   2. 反映済み世代が異なるランタイムを抽出（無く、世代も既知なら終了）。
  //   3. 各ランタイムでスキル状態キャッシュを無効化し、全セッションの拡張を再読み込みする
  //      （反映キューで直列化、Promise.allSettled で一部失敗しても他は続行）。
  //   4. 成功したランタイムの反映済み世代を更新し、失敗は stderr に（URL 資格情報を伏せて）記録。
  // reconciling フラグで多重実行を防ぐ。setInterval は unref() し、停止関数を
  // app.locals.stopExtensionGenerationReconciler に置く（server.ts / run-qwen-serve.ts の終了処理で呼ばれる）。
  if (workspaceRegistry) {
    let observedGeneration: number | undefined;
    let reconciling = false;
    const reconcileExternalGeneration = async (): Promise<void> => {
      if (reconciling) return;
      reconciling = true;
      try {
        const manager = primaryController.createExtensionManager(
          boundWorkspace,
          true,
        );
        const generation = (await manager.getExtensionStoreSnapshot())
          .generation;
        const pendingRuntimes = workspaceRegistry
          .listAll()
          .filter(
            (runtime) =>
              (appliedGenerationByWorkspaceId.get(runtime.workspaceId) ?? 0) !==
              generation,
          );
        if (generation === observedGeneration && pendingRuntimes.length === 0)
          return;
        const runtimes = pendingRuntimes;
        if (runtimes.length === 0) return;
        const reconcile = () =>
          runtimeReconciliationQueue.run(
            async () =>
              await Promise.allSettled(
                runtimes.map(async (runtime) => {
                  runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                  try {
                    const result =
                      await runtime.bridge.refreshExtensionsForAllSessions();
                    if (result.failed > 0) {
                      throw new Error(
                        `${result.failed} extension session refresh(es) failed`,
                      );
                    }
                  } finally {
                    runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                  }
                }),
              ),
          );
        const results = deps.conversationRuntimeActivity
          ? await deps.conversationRuntimeActivity.run(reconcile)
          : await reconcile();
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            const workspaceId = runtimes[index]!.workspaceId;
            appliedGenerationByWorkspaceId.set(workspaceId, generation);
          } else {
            writeStderrLine(
              `qwen serve: extension generation reconciliation failed for workspace ${runtimes[index]!.workspaceId}: ${redactUrlCredentials(
                result.reason instanceof Error
                  ? result.reason.message
                  : String(result.reason),
              )}`,
            );
          }
        });
        if (
          runtimes.length === pendingRuntimes.length &&
          results.every((result) => result.status === 'fulfilled')
        ) {
          observedGeneration = generation;
        }
      } catch (error) {
        writeStderrLine(
          `qwen serve: extension generation reconciliation failed: ${redactUrlCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      } finally {
        reconciling = false;
      }
    };
    const generationPoller = setInterval(
      () => void reconcileExternalGeneration(),
      30_000,
    );
    generationPoller.unref();
    (
      app.locals as { stopExtensionGenerationReconciler?: () => void }
    ).stopExtensionGenerationReconciler = () => clearInterval(generationPoller);
  }

  // 【補足】base（現状 '/workspace/extensions' のみ）配下の従来ルート群を登録する。
  // 読み取り系は resolve(req, res, false)、変更系は resolve(req, res, true)（信頼必須）でコントローラーを得る。
  // 読み取り系では captureGenerationAssertion() で得た関数を処理の前後で呼び、
  // 途中でワークスペースのランタイム世代が閉じられていないか（再起動等）を確認する。
  // 先頭の registerManagedPackagePreparation() は {base}/managed-packages/... の 2 ルートを登録する
  // （./managed-package-preparation.ts）。
  const registerFor = (base: string, resolve: ResolveController): void => {
    registerManagedPackagePreparation(app, base, resolve, mutate);
    // GET {base} — read-only installed extension status.
    // GET {base} — インストール済み拡張の状態を返す読み取り専用ルート。
    app.get(base, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const status = await ctrl.buildLocalExtensionsStatus();
        assertGenerationOpen?.();
        res.status(200).json(status);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}` });
      }
    });

    app.get(`${base}/summary`, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const status = await ctrl.buildLocalExtensionSummaries();
        assertGenerationOpen?.();
        res.status(200).json(status);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}/summary` });
      }
    });

    app.get(`${base}/:name/details`, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const extension = await ctrl.buildLocalExtensionDetails(
          req.params['name']!,
        );
        assertGenerationOpen?.();
        if (!extension) {
          res.status(404).json({
            error: 'Extension not found',
            code: 'extension_not_found',
          });
          return;
        }
        res.status(200).json(extension);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}/:name/details` });
      }
    });

    app.get(`${base}/operations`, async (req, res) => {
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      res.status(200).json({ v: 1, operations: ctrl.getActiveOperations() });
    });

    app.get(`${base}/operations/:operationId`, async (req, res) => {
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        const operationId = req.params['operationId'];
        if (!operationId) {
          res.status(400).json({ error: 'Missing extension operation id' });
          return;
        }
        const operation = ctrl.getOperation(operationId);
        if (!operation) {
          res.status(404).json({
            error: `Extension operation "${operationId}" not found`,
            code: 'extension_operation_not_found',
          });
          return;
        }
        // 【補足】後方互換: 従来ルートのクライアントは新しい 'succeeded_with_warnings' を知らないため、
        // 旧ステータス 'succeeded_with_refresh_error' に変換し、警告メッセージを error に載せ替えて返す。
        if (
          base === '/workspace/extensions' &&
          operation.status === 'succeeded_with_warnings'
        ) {
          const warningError =
            operation.warnings?.find((warning) => warning.code === undefined)
              ?.error ??
            operation.warnings?.[0]?.error ??
            operation.result?.error;
          const legacyOperation = {
            ...operation,
            status: 'succeeded_with_refresh_error' as const,
          };
          if (operation.result && warningError) {
            legacyOperation.result = {
              ...operation.result,
              error: warningError,
            };
          } else if (warningError) {
            legacyOperation.error = warningError;
          }
          res.status(200).json(legacyOperation);
          return;
        }
        res.status(200).json(operation);
      } catch (err) {
        sendBridgeError(res, err, {
          route: `GET ${base}/operations/:operationId`,
        });
      }
    });

    // 【補足】対話待ちオペレーションへの回答。operationId と interactionId が保留中の対話と
    // 一致しなければ 404。{ cancelled: true } ならオペレーションを失敗にして reject、
    // それ以外はプラグイン名（選択肢に含まれるもののみ）または設定値（文字列）を resolve に渡し、
    // オペレーションを status 'running'・phase 'preparing' に戻す。
    app.post(
      `${base}/operations/:operationId/interactions/:interactionId`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, false);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const operationId = req.params['operationId'];
          const interactionId = req.params['interactionId'];
          const pending = operationId
            ? pendingExtensionInteractions.get(operationId)
            : undefined;
          if (!operationId || !interactionId || !pending) {
            res.status(404).json({ error: 'Extension interaction not found' });
            return;
          }
          if (pending.interaction.id !== interactionId) {
            res.status(404).json({ error: 'Extension interaction not found' });
            return;
          }
          const body = safeBody(req);
          let value: string;
          if (body['cancelled'] === true) {
            clearTimeout(pending.timeout);
            pendingExtensionInteractions.delete(operationId);
            ctrl.updateOperation(operationId, {
              status: 'failed',
              phase: undefined,
              interaction: undefined,
              error: 'Extension operation cancelled',
            });
            pending.reject(new Error('Extension operation cancelled'));
            res.status(200).json({ accepted: true });
            return;
          }
          if (pending.interaction.kind === 'marketplace_plugin') {
            const pluginName = body['pluginName'];
            if (
              typeof pluginName !== 'string' ||
              !pending.interaction.plugins.some(
                (plugin) => plugin.name === pluginName,
              )
            ) {
              res
                .status(400)
                .json({ error: 'Invalid marketplace plugin name' });
              return;
            }
            value = pluginName;
          } else {
            const settingValue = body['value'];
            if (typeof settingValue !== 'string') {
              res
                .status(400)
                .json({ error: 'Extension setting value must be a string' });
              return;
            }
            value = settingValue;
          }
          clearTimeout(pending.timeout);
          pendingExtensionInteractions.delete(operationId);
          ctrl.updateOperation(operationId, {
            status: 'running',
            phase: 'preparing',
            interaction: undefined,
            error: undefined,
          });
          pending.resolve(value);
          res.status(200).json({ accepted: true });
        } catch (err) {
          sendBridgeError(res, err, {
            route: `POST ${base}/operations/:operationId/interactions/:interactionId`,
          });
        }
      },
    );

    // 【補足】POST {base}/install-archive: .zip / .tar.gz の拡張アーカイブを直接アップロードして
    // インストールする。ミドルウェア順: 認可 → クエリ検証（同意・ファイル名）→ 10MB までバッファ → 本体。
    // 本体の流れ（バックグラウンドのオペレーション内）:
    //   1. OS の一時ディレクトリに mkdtemp し、アーカイブを書き出す（メモリ上の Buffer はすぐ解放）。
    //   2. context.prepare() で local 型としてインストール準備（展開・検証）。
    //   3. context.commit() で拡張ストアに確定し、最後に準備物を破棄（dispose）。
    //   4. 一時ディレクトリを削除。エラーメッセージ中の一時パスは '<extension-upload-dir>' に置換する
    //      （サーバー内部のパスをクライアントに漏らさないため）。
    // source は 'upload:v1:<UUID>:<ファイル名>' という合成識別子。
    app.post(
      `${base}/install-archive`,
      mutate({ strict: true }),
      extensionArchiveUploadMetadata,
      extensionArchiveBodyParser,
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const archiveName = parseExtensionArchiveFilename(
            req.query['filename'],
          )!;
          if (!req.is('application/octet-stream')) {
            res.status(415).json({
              error:
                'Extension archive uploads require application/octet-stream',
            });
            return;
          }
          if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            res.status(400).json({ error: 'Extension archive is empty' });
            return;
          }
          let archive: Buffer | undefined = req.body;
          const source = `upload:v1:${crypto.randomUUID()}:${archiveName.filename}`;

          ctrl.runQueuedExtensionMutation(
            'install',
            { source },
            res,
            async (extensionManager, _signal, context, operationId) => {
              let uploadDir: string | undefined;
              const sanitizeUploadError = (error: unknown): Error => {
                const sanitized = new Error(
                  uploadDir
                    ? getErrorMessage(error).replaceAll(
                        uploadDir,
                        '<extension-upload-dir>',
                      )
                    : 'Could not create the temporary extension upload directory',
                );
                const code =
                  typeof error === 'object' &&
                  error !== null &&
                  'code' in error &&
                  typeof error.code === 'string'
                    ? error.code
                    : undefined;
                if (code) Object.assign(sanitized, { code });
                return sanitized;
              };
              let result:
                | {
                    status: 'installed';
                    source: string;
                    name: string;
                    version: string;
                  }
                | undefined;
              let failure: Error | undefined;
              try {
                uploadDir = await fs.mkdtemp(
                  path.join(os.tmpdir(), 'qwen-extension-upload-'),
                );
                const archivePath = path.join(
                  uploadDir,
                  `extension${archiveName.suffix}`,
                );
                await fs.writeFile(archivePath, archive!);
                archive = undefined;
                const prepared = await context!.prepare(async (signal) => {
                  supersedeActiveInstallOperations(ctrl, operationId!);
                  return await extensionManager.prepareExtensionInstall({
                    installMetadata: { type: 'local', source },
                    localSourcePath: archivePath,
                    initialActivation: { scope: 'user' },
                    requestConsent: () => Promise.resolve(),
                    signal,
                  });
                });
                try {
                  const committed = await context!.commit(
                    async (onCommitted) =>
                      await extensionManager.commitPreparedExtension(
                        prepared,
                        onCommitted,
                      ),
                  );
                  result = {
                    status: 'installed',
                    source,
                    name: committed.identity.name,
                    version: committed.version,
                  };
                } finally {
                  await extensionManager.disposePreparedExtension(prepared);
                }
              } catch (error) {
                failure = sanitizeUploadError(error);
              }
              if (uploadDir) {
                try {
                  await fs.rm(uploadDir, { recursive: true, force: true });
                } catch (error) {
                  failure ??= sanitizeUploadError(error);
                }
              }
              if (failure) throw failure;
              return result!;
            },
            {
              createManager: (operationId) =>
                ctrl.createExtensionManager(
                  undefined,
                  undefined,
                  extensionInteractionHandlers(ctrl, operationId),
                ),
              onSettled: (operationId) => {
                supersededInstallOperations.delete(operationId);
                cancelPendingExtensionInteraction(
                  operationId,
                  'Extension operation ended',
                );
              },
              deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
              ...globalReconciliationOptions(),
            },
          );
        } catch (err) {
          sendBridgeError(res, err, {
            route: `POST ${base}/install-archive`,
          });
        }
      },
    );

    // POST {base}/install — install an extension and refresh all active
    // sessions asynchronously.
    // POST {base}/install — 拡張をインストールし、稼働中の全セッションを非同期に再読み込みする。
    // 【補足】流れ:
    //   1. ボディ（source / ref / autoUpdate / allowPreRelease / registry / consent /
    //      credentialPersistence）を同期的に検証し、不正なら即 400。consent: true は必須。
    //   2. parseExtensionInstallSource で資格情報を分離。one_time 資格情報では autoUpdate 不可
    //      （資格情報が保存されず後で再取得できないため【推測】）。ローカルパスなら事前に parseInstallSource で妥当性確認。
    //   3. npm / https / owner/repo 形式のいずれでもなければ 400。ref は npm 不可、registry は npm 専用。
    //   4. runQueuedExtensionMutation でオペレーション化（202）。prepare 内で種別を再検証し、
    //      他の進行中インストールを置き換え（supersede）、prepareExtensionInstall → commit。
    //   one_time 資格情報の場合はオペレーション履歴・結果に source を残さない。
    app.post(`${base}/install`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const body = safeBody(req);
        const source = body['source'];
        const ref = body['ref'];
        const autoUpdate = body['autoUpdate'];
        const allowPreRelease = body['allowPreRelease'];
        const registry = body['registry'];
        const consent = body['consent'];
        const credentialPersistence = body['credentialPersistence'];

        if (!source || typeof source !== 'string') {
          res.status(400).json({ error: 'Missing or invalid source' });
          return;
        }
        if (ref !== undefined && (typeof ref !== 'string' || ref === '')) {
          res.status(400).json({ error: '`ref` must be a string' });
          return;
        }
        if (typeof ref === 'string' && ref.startsWith('-')) {
          res.status(400).json({ error: '`ref` must not start with "-"' });
          return;
        }
        if (autoUpdate !== undefined && typeof autoUpdate !== 'boolean') {
          res.status(400).json({ error: '`autoUpdate` must be a boolean' });
          return;
        }
        if (
          allowPreRelease !== undefined &&
          typeof allowPreRelease !== 'boolean'
        ) {
          res
            .status(400)
            .json({ error: '`allowPreRelease` must be a boolean' });
          return;
        }
        if (registry !== undefined && typeof registry !== 'string') {
          res.status(400).json({ error: '`registry` must be a string' });
          return;
        }
        const refValue = typeof ref === 'string' ? ref : undefined;
        const autoUpdateValue =
          typeof autoUpdate === 'boolean' ? autoUpdate : undefined;
        const allowPreReleaseValue =
          typeof allowPreRelease === 'boolean' ? allowPreRelease : undefined;
        const registryValue =
          typeof registry === 'string' ? registry : undefined;
        const registryUrl =
          registryValue !== undefined
            ? parseExtensionRegistryUrl(registryValue, res)
            : undefined;
        if (registryUrl === null) return;
        if (consent !== true) {
          res.status(400).json({
            error: 'Extension installation requires explicit consent',
          });
          return;
        }
        const parsedSource = parseExtensionInstallSource(
          source,
          credentialPersistence,
          res,
        );
        if (!parsedSource) return;
        const sourceValue = parsedSource.source;
        body['source'] = sourceValue;
        const gitCredential = parsedSource.gitCredential;
        if (gitCredential?.persistence === 'one_time' && autoUpdateValue) {
          res.status(400).json({
            error: '`autoUpdate` is not supported with one-time credentials',
          });
          return;
        }
        if (gitCredential && isSupportedArchiveUrl(sourceValue)) {
          res.status(400).json({
            error: 'Git credentials require an HTTPS Git install source.',
          });
          return;
        }
        const localSource =
          isPortableAbsolutePath(sourceValue) || sourceValue.startsWith('.');
        if (localSource) {
          try {
            const metadata = await parseInstallSource(sourceValue);
            assertDaemonExtensionInstallSource(
              metadata,
              sourceValue,
              refValue,
              autoUpdateValue,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Invalid install source';
            res.status(400).json({
              error: redactUrlCredentials(
                message.replaceAll(
                  sourceValue,
                  redactExtensionDisplaySource(sourceValue),
                ),
              ),
            });
            return;
          }
        }
        const npmSource =
          sourceValue.startsWith('@') || isNpmPackage(sourceValue);
        const remoteSource =
          npmSource ||
          sourceValue.startsWith('https://') ||
          /^[^/\s]+\/[^/\s]+/.test(sourceValue);
        if (!localSource && !remoteSource) {
          res.status(400).json({
            error: `Install source not found: ${redactExtensionDisplaySource(
              sourceValue,
            )}`,
          });
          return;
        }
        if (npmSource && refValue) {
          res
            .status(400)
            .json({ error: '--ref is not applicable for npm extensions.' });
          return;
        }
        if (!npmSource && registryValue) {
          res.status(400).json({
            error: '--registry is only applicable for npm extensions.',
          });
          return;
        }

        ctrl.runQueuedExtensionMutation(
          'install',
          gitCredential?.persistence === 'one_time'
            ? {}
            : { source: sourceValue },
          res,
          async (extensionManager, _signal, context, operationId) => {
            const prepared = await context!.prepare(async (signal) => {
              const installMetadata = await parseInstallSource(sourceValue);

              assertDaemonExtensionInstallSource(
                installMetadata,
                sourceValue,
                refValue,
                autoUpdateValue,
              );
              if (
                gitCredential &&
                installMetadata.type !== 'git' &&
                installMetadata.type !== 'github-release'
              ) {
                throw new Error(
                  'Git credentials require an HTTPS Git install source.',
                );
              }
              if (installMetadata.type === 'npm' && refValue) {
                throw new Error('--ref is not applicable for npm extensions.');
              }
              if (installMetadata.type !== 'npm' && registryValue) {
                throw new Error(
                  '--registry is only applicable for npm extensions.',
                );
              }
              if (!validateExtensionSourceMetadata(installMetadata)) {
                throw new Error('`source` host is not allowed');
              }
              if (installMetadata.type === 'npm' && registryUrl) {
                installMetadata.registryUrl = registryUrl;
              }
              supersedeActiveInstallOperations(ctrl, operationId!);
              return await extensionManager.prepareExtensionInstall({
                installMetadata: {
                  ...installMetadata,
                  ref: refValue,
                  autoUpdate: autoUpdateValue,
                  allowPreRelease: allowPreReleaseValue,
                },
                initialActivation: { scope: 'user' },
                requestConsent: () => Promise.resolve(),
                signal,
                ...(gitCredential ? { gitCredential } : {}),
              });
            });
            try {
              const committed = await context!.commit(
                async (onCommitted) =>
                  await extensionManager.commitPreparedExtension(
                    prepared,
                    onCommitted,
                  ),
              );
              return {
                status: 'installed',
                ...(gitCredential?.persistence === 'one_time'
                  ? {}
                  : { source: sourceValue }),
                name: committed.identity.name,
                version: committed.version,
                ...(gitCredential
                  ? {
                      credentialPersistence: gitCredential.persistence,
                      ...(prepared.credentialStorage
                        ? { credentialStorage: prepared.credentialStorage }
                        : {}),
                    }
                  : {}),
              };
            } finally {
              await extensionManager.disposePreparedExtension(prepared);
            }
          },
          {
            createManager: (operationId) =>
              ctrl.createExtensionManager(
                undefined,
                undefined,
                extensionInteractionHandlers(ctrl, operationId),
              ),
            onSettled: (operationId) => {
              supersededInstallOperations.delete(operationId);
              cancelPendingExtensionInteraction(
                operationId,
                'Extension operation ended',
              );
            },
            deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
            ...globalReconciliationOptions(),
          },
        );
      } catch (err) {
        sendBridgeError(res, err, { route: `POST ${base}/install` });
      }
    });

    // 【補足】POST {base}/check-updates: 全拡張の更新有無を同期的に確認し、{ states } を 200 で返す
    // （オペレーション化しない）。
    //   - acquireOperationSlot() で同時実行枠を確保（取れなければ 429 送信済み）。
    //   - AbortController + setTimeout で 2 分の期限を作り、期限切れで abort。
    //   - refreshCache() と「abort で reject する Promise」を Promise.race で競わせ、期限で打ち切る。
    //   - 個々の確認は preparationQueue（準備キュー）上で実行し、同時実行数を抑える。
    //   - finally でタイマー解除と枠の返却を必ず行う。
    app.post(
      `${base}/check-updates`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let releaseOperationSlot: (() => void) | undefined;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          releaseOperationSlot = ctrl.acquireOperationSlot(res);
          if (!releaseOperationSlot) return;
          const extensionManager = ctrl.createExtensionManager();
          const updateStates: Record<string, string> = Object.create(null);
          const deadline = new AbortController();
          timer = setTimeout(() => {
            const error = new Error(
              'Extension update check exceeded its preparation deadline.',
            ) as Error & { code: string };
            error.code = 'extension_prepare_timeout';
            deadline.abort(error);
          }, EXTENSION_UPDATE_CHECK_DEADLINE_MS);
          timer.unref();
          let rejectRefreshOnAbort: (() => void) | undefined;
          try {
            await Promise.race([
              extensionManager.refreshCache(),
              new Promise<never>((_resolve, reject) => {
                rejectRefreshOnAbort = () => reject(deadline.signal.reason);
                deadline.signal.addEventListener(
                  'abort',
                  rejectRefreshOnAbort,
                  { once: true },
                );
              }),
            ]);
          } finally {
            if (rejectRefreshOnAbort) {
              deadline.signal.removeEventListener(
                'abort',
                rejectRefreshOnAbort,
              );
            }
          }
          await extensionManager.checkForAllExtensionUpdates(
            (name, state) => {
              updateStates[name] = state;
            },
            deadline.signal,
            async (task) =>
              await ctrl.preparationQueue.run(task, {
                signal: deadline.signal,
              }),
          );
          const states = updateStates;
          res.status(200).json({ states });
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/check-updates` });
        } finally {
          if (timer) clearTimeout(timer);
          releaseOperationSlot?.();
        }
      },
    );

    // 【補足】POST {base}/refresh: 指定（または全）セッションの拡張を再読み込みし、結果を同期的に返す。
    app.post(`${base}/refresh`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        const input = parseRefreshSessionIds(req.body, res, bridge);
        if (!input) return;
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const releaseOperationSlot = ctrl.acquireOperationSlot(res);
        if (!releaseOperationSlot) return;
        try {
          const result = await ctrl.refreshExtensionsForAllSessions(
            input.sessionIds,
          );
          res.status(200).json(result);
        } finally {
          releaseOperationSlot();
        }
      } catch (err) {
        sendBridgeError(res, err, { route: `POST ${base}/refresh` });
      }
    });

    // 【補足】POST {base}/:name/enable と /disable: scope（user / workspace）を指定して有効化・無効化する。
    // skipRefresh: true なので、オペレーション側でのセッション再読み込みは行わない。
    app.post(
      `${base}/:name/enable`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          const scope = parseExtensionScope(safeBody(req), res);
          if (scope === null) return;
          ctrl.runQueuedExtensionMutation(
            'enable',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              await context!.commit(
                async (onCommitted) =>
                  await extensionManager.enableExtension(
                    extension.name,
                    scope,
                    ctrl.boundWorkspace,
                    onCommitted,
                  ),
              );
              return { status: 'enabled', name: extension.name };
            },
            {
              skipRefresh: true,
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/enable` });
        }
      },
    );

    app.post(
      `${base}/:name/disable`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          const scope = parseExtensionScope(safeBody(req), res);
          if (scope === null) return;
          ctrl.runQueuedExtensionMutation(
            'disable',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              await context!.commit(
                async (onCommitted) =>
                  await extensionManager.disableExtension(
                    extension.name,
                    scope,
                    ctrl.boundWorkspace,
                    onCommitted,
                  ),
              );
              return { status: 'disabled', name: extension.name };
            },
            {
              skipRefresh: true,
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/disable` });
        }
      },
    );

    // 【補足】POST {base}/:name/update: 拡張を更新する。prepare で新版の取得・準備を行い、
    // 失敗時は元のエラーの code を保ったまま「Update check failed ...」に包み直す
    // （Error の第 2 引数 { cause } で原因を連鎖させる。Java の例外チェーンに相当）。
    // 既に最新なら「has no update」エラー（従来ルートの互換仕様）。
    app.post(
      `${base}/:name/update`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          ctrl.runQueuedExtensionMutation(
            'update',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              let preparedResult: Awaited<
                ReturnType<ExtensionManager['prepareExtensionUpdate']>
              >;
              try {
                preparedResult = await context!.prepare(
                  async (signal) =>
                    await extensionManager.prepareExtensionUpdate({
                      extension,
                      signal,
                    }),
                );
              } catch (error) {
                const wrapped = new Error(
                  `Update check failed for extension "${extension.name}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                  { cause: error },
                ) as Error & { code?: string };
                if (
                  error &&
                  typeof error === 'object' &&
                  typeof (error as { code?: unknown }).code === 'string'
                ) {
                  wrapped.code = (error as { code: string }).code;
                }
                throw wrapped;
              }
              if (preparedResult.upToDate) {
                throw new Error(`Extension "${extension.name}" has no update`);
              }
              try {
                const committed = await context!.commit(
                  async (onCommitted) =>
                    await extensionManager.commitPreparedExtension(
                      preparedResult.prepared,
                      onCommitted,
                    ),
                );
                return {
                  status: 'updated',
                  name: extension.name,
                  version: committed.version,
                };
              } finally {
                await extensionManager.disposePreparedExtension(
                  preparedResult.prepared,
                );
              }
            },
            {
              createManager: (operationId) =>
                ctrl.createExtensionManager(
                  undefined,
                  undefined,
                  extensionInteractionHandlers(ctrl, operationId),
                ),
              onSettled: (operationId) => {
                cancelPendingExtensionInteraction(
                  operationId,
                  'Extension operation ended',
                );
              },
              deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
              ...globalReconciliationOptions(),
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/update` });
        }
      },
    );

    // 【補足】DELETE {base}/:name: 拡張をアンインストールする（オペレーション化、完了後に全ランタイムへ反映）。
    app.delete(`${base}/:name`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const name = req.params['name'];
        if (!name) {
          res.status(400).json({ error: 'Missing extension name' });
          return;
        }
        ctrl.runQueuedExtensionMutation(
          'uninstall',
          { name },
          res,
          async (extensionManager, _signal, context) => {
            const extension = findLoadedExtension(extensionManager, name);
            if (!extension) {
              throw new Error(`Extension "${name}" not found`);
            }
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.uninstallExtension(
                  extension.name,
                  false,
                  ctrl.boundWorkspace,
                  onCommitted,
                ),
            );
            return { status: 'uninstalled', name: extension.name };
          },
          {
            ...globalReconciliationOptions(),
          },
        );
      } catch (err) {
        sendBridgeError(res, err, { route: `DELETE ${base}/:name` });
      }
    });
  };

  // Legacy singular routes bound to the primary workspace (behavior unchanged).
  // プライマリワークスペースに束縛された従来の単数形ルート（挙動は変更なし）。
  // 【補足】resolve 関数: まず世代ガードを実行し、ランタイムが閉じていれば
  // sendGenerationClosedError で応答して null。変更系で未信頼なら 403 で null。
  // `deps.captureGenerationAssertion?.()?.()` は「関数があれば呼び、返った関数があればさらに呼ぶ」の意。
  registerFor('/workspace/extensions', (_req, res, requireTrust) => {
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return null;
      throw error;
    }
    if (requireTrust && deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return null;
    }
    return primaryController;
  });

  // 【補足】ここから下は ID ベースの新ルート（/extensions, /workspaces/:workspace/extensions）用ヘルパー。
  // 拡張 ID は 64 桁の小文字 16 進数（SHA-256 由来と【推測】）で、parseExtensionId で形式を検証する。
  const extensionById = (
    manager: ExtensionManager,
    extensionId: string,
  ): Extension | undefined =>
    manager
      .getLoadedExtensions()
      .find((extension) => extension.id === extensionId);

  const parseExtensionId = (req: Request, res: Response): string | null => {
    const extensionId = req.params['extensionId'];
    if (!extensionId || !/^[a-f0-9]{64}$/.test(extensionId)) {
      res.status(400).json({
        error: 'Invalid extension id',
        code: 'invalid_extension_id',
      });
      return null;
    }
    return extensionId;
  };

  const parseActivationState = (
    req: Request,
    res: Response,
  ): 'enabled' | 'disabled' | null => {
    const state = safeBody(req)['state'];
    if (state !== 'enabled' && state !== 'disabled') {
      res.status(400).json({
        error: '`state` must be either "enabled" or "disabled"',
        code: 'invalid_extension_activation',
      });
      return null;
    }
    return state;
  };

  const parseWorkspaceBatchActivationState = (
    req: Request,
    res: Response,
  ): 'enabled' | 'disabled' | 'inherit' | null => {
    const state = safeBody(req)['state'];
    if (state !== 'enabled' && state !== 'disabled' && state !== 'inherit') {
      res.status(400).json({
        error: '`state` must be "enabled", "disabled", or "inherit"',
        code: 'invalid_extension_activation',
      });
      return null;
    }
    return state;
  };

  // 【補足】新ルート共通のオペレーション開始ヘルパー。
  //   1. 変更要求のクライアント ID を、対象ランタイムのブリッジ群に対して検証する。
  //   2. ?waitForTurnDrainMs（0〜300000 ms。実行中の会話ターンが終わるのを待つ時間）を検証。
  //   3. primaryController.runQueuedExtensionMutation() で 202 + operationId を返し、
  //      オペレーション照会パスは '/extensions/operations' 配下にする。
  //   4. 反映完了時に appliedGenerationByWorkspaceId を更新する。ただし skillsOnly（スキルだけの
  //      部分的な再読み込み）は、直前の世代まで完全反映済みのときに限って記録する。
  // 引数 route は現在このヘルパー内では使われていない。
  const sendOperation = (
    req: Request,
    res: Response,
    route: string,
    manager: ExtensionManager,
    operation: string,
    failureContext: { source?: string; name?: string },
    run: (
      extensionManager: ExtensionManager,
      signal?: AbortSignal,
      context?: ExtensionOperationContext,
    ) => Promise<ExtensionMutationEvent>,
    options: {
      // Also selects the bridges the mutation client id is validated against,
      // so it stays load-bearing on routes that pass `skipRefresh: true`.
      // 変更要求のクライアント ID を検証する対象のブリッジもこれで選ぶので、
      // `skipRefresh: true` を渡すルートでも意味を持ち続ける（省略できない）。
      refreshRuntimes?:
        | readonly WorkspaceRuntime[]
        | (() => readonly WorkspaceRuntime[]);
      skipRefresh?: boolean;
      skillsOnly?: boolean;
      sessionIds?: readonly string[];
      deadlineMs?: number;
      assertGenerationOpen?: () => void;
    } = {},
  ): void => {
    if (
      !primaryController.validateExtensionMutationClient(req, res, {
        requireClientId: false,
        bridges: mutationClientBridges(options.refreshRuntimes),
      })
    ) {
      return;
    }
    const rawWait = req.query['waitForTurnDrainMs'];
    if (
      rawWait !== undefined &&
      (typeof rawWait !== 'string' ||
        !/^\d{1,6}$/.test(rawWait) ||
        Number(rawWait) > 300_000)
    ) {
      res.status(400).json({
        code: 'invalid_turn_drain_wait',
        error: 'waitForTurnDrainMs must be an integer between 0 and 300000',
      });
      return;
    }
    primaryController.runQueuedExtensionMutation(
      operation,
      failureContext,
      res,
      run,
      {
        manager,
        waitForTurnDrainMs: Number(rawWait ?? 0),
        operationBasePath: '/extensions/operations',
        onRuntimeReconciled: (runtime, generation) => {
          const applied = appliedGenerationByWorkspaceId.get(
            runtime.workspaceId,
          );
          // A skill refresh cannot certify an earlier failed full refresh.
          // スキルだけの再読み込みでは、それ以前に失敗した完全な再読み込みを「反映済み」と認定できない。
          if (
            options.skillsOnly &&
            applied !== generation - 1 &&
            applied !== generation
          )
            return;
          onRuntimeReconciled(runtime, generation);
        },
        reserveRuntimeReconciliation,
        ...options,
      },
    );
  };

  // 【補足】GET /extensions: デーモン全体の拡張カタログ（インストール済み一覧）を返す。
  // 各拡張について ID・名前・版・インストール種別・資格情報の保存方式・既定の有効化状態・
  // ワークスペース上書き（inherit 以外）の件数を返す。generation はストアの世代番号。
  app.get('/extensions', async (_req, res) => {
    try {
      // Catalog-scoped and single-use: the manifest-only catalog never
      // touches the manager's cache or fingerprint baseline, so nothing here
      // may read skills/commands/agents/hooks off the returned entries.
      // カタログ専用かつ使い捨て: マニフェストのみのカタログはマネージャーのキャッシュや
      // フィンガープリントの基準値に一切触れないので、ここでは返されたエントリから
      // スキル・コマンド・エージェント・フックを読み取ってはならない。
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      const { snapshot, extensions } = await manager.refreshCatalogSnapshot();
      res.status(200).json({
        v: 1,
        generation: snapshot.generation,
        extensions: extensions.map((extension) => {
          const policy = snapshot.extensions[extension.id];
          return {
            id: extension.id,
            name: extension.name,
            version: extension.version,
            ...(extension.installMetadata?.type
              ? { installType: extension.installMetadata.type }
              : {}),
            ...(extension.installMetadata?.type === 'snapshot'
              ? { credentialPersistence: 'one_time' as const }
              : extension.installMetadata?.credentialPersistence === 'stored'
                ? { credentialPersistence: 'stored' as const }
                : {}),
            defaultActivation: policy?.defaultActivation ?? 'enabled',
            workspaceOverrideCount: Object.values(
              policy?.workspaceOverrides ?? {},
            ).filter((activation) => activation !== 'inherit').length,
          };
        }),
      });
    } catch (error) {
      sendBridgeError(res, error, { route: 'GET /extensions' });
    }
  });

  // 【補足】GET /extensions/operations/:operationId: 新ルートで開始したオペレーションの状態照会
  // （クライアントは 202 応答の後、これをポーリングして完了・対話要求を知る）。
  app.get('/extensions/operations/:operationId', (req, res) => {
    const operationId = req.params['operationId'];
    if (!operationId) {
      res.status(400).json({ error: 'Missing extension operation id' });
      return;
    }
    const operation = primaryController.getOperation(operationId);
    if (!operation) {
      res.status(404).json({
        error: `Extension operation "${operationId}" not found`,
        code: 'extension_operation_not_found',
      });
      return;
    }
    res.status(200).json(operation);
  });

  // 【補足】PUT /extensions/activation: 複数拡張（名前指定）の「既定の有効化状態」を一括設定する。
  // 次の PUT /extensions/:extensionId/activation は ID 指定の単体版。どちらも全ランタイムの
  // ブリッジに対してクライアント ID を検証するが、セッション再読み込みは行わない（skipRefresh）。
  app.put('/extensions/activation', mutate({ strict: true }), (req, res) => {
    const names = parseExtensionBatchNames(req, res, safeBody);
    if (!names) return;
    const state = parseActivationState(req, res);
    if (!state) return;
    const manager = primaryController.createExtensionManager(
      boundWorkspace,
      true,
    );
    sendOperation(
      req,
      res,
      'PUT /extensions/activation',
      manager,
      'set_default_activation_batch',
      {},
      async (extensionManager, _signal, context) => {
        await context!.commit(
          async (onCommitted) =>
            await extensionManager.setExtensionDefaultActivations(
              names,
              state,
              onCommitted,
            ),
        );
        return {
          status: 'updated',
          results: names.map((name) => ({
            name,
            defaultActivation: state,
          })),
        };
      },
      {
        skipRefresh: true,
        ...(workspaceRegistry
          ? { refreshRuntimes: () => workspaceRegistry.listAll() }
          : {}),
      },
    );
  });

  app.put(
    '/extensions/:extensionId/activation',
    mutate({ strict: true }),
    async (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const state = parseActivationState(req, res);
      if (!state) return;
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'PUT /extensions/:extensionId/activation',
        manager,
        'activation',
        { name: extensionId },
        async (extensionManager, _signal, context) => {
          const extension = extensionById(extensionManager, extensionId);
          if (!extension)
            throw new Error(`Extension "${extensionId}" not found`);
          await context!.commit(
            async (onCommitted) =>
              await extensionManager.setExtensionDefaultActivation(
                extensionId,
                state,
                onCommitted,
              ),
          );
          return {
            status: state === 'enabled' ? 'enabled' : 'disabled',
            name: extension.name,
          };
        },
        {
          skipRefresh: true,
          ...(workspaceRegistry
            ? { refreshRuntimes: () => workspaceRegistry.listAll() }
            : {}),
        },
      );
    },
  );

  // 【補足】POST /extensions/install: 新しいインストールルート。従来の {base}/install とほぼ同じ検証に加え、
  // 初期の有効化範囲 activation（{ scope: 'user' } または { scope: 'workspace', workspaceId }）が必須。
  // workspace 指定時はレジストリでランタイムを引き、信頼済みであることを要求する。
  // こちらは対話ハンドラーを渡さないので、インストール中のユーザー対話は発生しない【推測】。
  app.post('/extensions/install', mutate({ strict: true }), (req, res) => {
    const body = safeBody(req);
    const source = body['source'];
    const activation = body['activation'];
    const ref = body['ref'];
    const autoUpdate = body['autoUpdate'];
    const allowPreRelease = body['allowPreRelease'];
    const registry = body['registry'];
    const credentialPersistence = body['credentialPersistence'];
    if (typeof source !== 'string' || !source) {
      res.status(400).json({ error: 'Missing or invalid source' });
      return;
    }
    if (ref !== undefined && (typeof ref !== 'string' || !ref)) {
      res.status(400).json({ error: '`ref` must be a non-empty string' });
      return;
    }
    if (typeof ref === 'string' && ref.startsWith('-')) {
      res.status(400).json({ error: '`ref` must not start with "-"' });
      return;
    }
    if (autoUpdate !== undefined && typeof autoUpdate !== 'boolean') {
      res.status(400).json({ error: '`autoUpdate` must be a boolean' });
      return;
    }
    if (allowPreRelease !== undefined && typeof allowPreRelease !== 'boolean') {
      res.status(400).json({ error: '`allowPreRelease` must be a boolean' });
      return;
    }
    if (registry !== undefined && typeof registry !== 'string') {
      res.status(400).json({ error: '`registry` must be a string' });
      return;
    }
    const registryUrl =
      typeof registry === 'string'
        ? parseExtensionRegistryUrl(registry, res)
        : undefined;
    if (registryUrl === null) return;
    if (body['consent'] !== true) {
      res.status(400).json({
        error: 'Extension installation requires explicit consent',
      });
      return;
    }
    const parsedSource = parseExtensionInstallSource(
      source,
      credentialPersistence,
      res,
    );
    if (!parsedSource) return;
    const sourceValue = parsedSource.source;
    body['source'] = sourceValue;
    const gitCredential = parsedSource.gitCredential;
    if (gitCredential?.persistence === 'one_time' && autoUpdate === true) {
      res.status(400).json({
        error: '`autoUpdate` is not supported with one-time credentials',
      });
      return;
    }
    if (gitCredential && isSupportedArchiveUrl(sourceValue)) {
      res.status(400).json({
        error: 'Git credentials require an HTTPS Git install source.',
      });
      return;
    }
    if (!activation || typeof activation !== 'object') {
      res.status(400).json({ error: 'Missing initial activation' });
      return;
    }
    const activationRecord = activation as Record<string, unknown>;
    let initialActivation:
      | { scope: 'user' }
      | { scope: 'workspace'; workspacePath: string };
    if (activationRecord['scope'] === 'user') {
      initialActivation = { scope: 'user' };
    } else if (
      activationRecord['scope'] === 'workspace' &&
      typeof activationRecord['workspaceId'] === 'string' &&
      workspaceRegistry
    ) {
      const runtime = workspaceRegistry.getByWorkspaceId(
        activationRecord['workspaceId'],
      );
      if (!runtime) {
        res.status(400).json({
          error: 'Unknown activation workspace',
          code: 'workspace_mismatch',
        });
        return;
      }
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      initialActivation = {
        scope: 'workspace',
        workspacePath: runtime.workspaceCwd,
      };
    } else {
      res.status(400).json({ error: 'Invalid initial activation' });
      return;
    }
    const manager = primaryController.createExtensionManager(
      boundWorkspace,
      true,
    );
    sendOperation(
      req,
      res,
      'POST /extensions/install',
      manager,
      'install',
      gitCredential?.persistence === 'one_time' ? {} : { source: sourceValue },
      async (extensionManager, _signal, context) => {
        const prepared = await context!.prepare(async (signal) => {
          const metadata = await parseInstallSource(sourceValue);
          assertDaemonExtensionInstallSource(
            metadata,
            sourceValue,
            typeof ref === 'string' ? ref : undefined,
            typeof autoUpdate === 'boolean' ? autoUpdate : undefined,
          );
          if (
            gitCredential &&
            metadata.type !== 'git' &&
            metadata.type !== 'github-release'
          ) {
            throw new Error(
              'Git credentials require an HTTPS Git install source.',
            );
          }
          if (!validateExtensionSourceMetadata(metadata)) {
            throw new Error('`source` host is not allowed');
          }
          if (metadata.type === 'npm' && ref !== undefined) {
            throw new Error('--ref is not applicable for npm extensions.');
          }
          if (metadata.type !== 'npm' && registryUrl !== undefined) {
            throw new Error(
              '--registry is only applicable for npm extensions.',
            );
          }
          if (metadata.type === 'npm' && registryUrl) {
            metadata.registryUrl = registryUrl;
          }
          return await extensionManager.prepareExtensionInstall({
            installMetadata: {
              ...metadata,
              ...(typeof ref === 'string' ? { ref } : {}),
              ...(typeof autoUpdate === 'boolean' ? { autoUpdate } : {}),
              ...(typeof allowPreRelease === 'boolean'
                ? { allowPreRelease }
                : {}),
            },
            requestConsent: () => Promise.resolve(),
            cwd: boundWorkspace,
            initialActivation,
            signal,
            ...(gitCredential ? { gitCredential } : {}),
          });
        });
        try {
          const committed = await context!.commit(
            async (onCommitted) =>
              await extensionManager.commitPreparedExtension(
                prepared,
                onCommitted,
              ),
          );
          return {
            status: 'installed',
            ...(gitCredential?.persistence === 'one_time'
              ? {}
              : { source: sourceValue }),
            name: committed.identity.name,
            version: committed.version,
            ...(gitCredential
              ? {
                  credentialPersistence: gitCredential.persistence,
                  ...(prepared.credentialStorage
                    ? { credentialStorage: prepared.credentialStorage }
                    : {}),
                }
              : {}),
          };
        } finally {
          await extensionManager.disposePreparedExtension(prepared);
        }
      },
      {
        deadlineMs: EXTENSION_PREPARE_DEADLINE_MS,
        ...(workspaceRegistry
          ? { refreshRuntimes: () => workspaceRegistry.listAll() }
          : {}),
      },
    );
  });

  // 【補足】POST /extensions/check-updates: 更新確認をオペレーション化した版（従来版は同期応答）。
  // 個々の確認は context.prepare() 経由で準備キュー上で実行する。
  app.post(
    '/extensions/check-updates',
    mutate({ strict: true }),
    (req, res) => {
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'POST /extensions/check-updates',
        manager,
        'check-updates',
        {},
        async (extensionManager, signal, context) => {
          const states: Record<string, string> = Object.create(null);
          await extensionManager.checkForAllExtensionUpdates(
            (name, state) => {
              states[name] = state;
            },
            signal,
            async (task) => await context!.prepare(async () => await task()),
          );
          return { status: 'checked', states };
        },
        {
          skipRefresh: true,
          deadlineMs: EXTENSION_UPDATE_CHECK_DEADLINE_MS,
        },
      );
    },
  );

  // 【補足】POST /extensions/:extensionId/update: 更新可能な種別（git / archive-url / github-release / npm）
  // のみ対象。従来版と異なり、最新なら失敗ではなく { status: 'checked', updated: false } を返す。
  app.post(
    '/extensions/:extensionId/update',
    mutate({ strict: true }),
    (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'POST /extensions/:extensionId/update',
        manager,
        'update',
        { name: extensionId },
        async (extensionManager, _signal, context) => {
          const extension = extensionById(extensionManager, extensionId);
          if (!extension)
            throw new Error(`Extension "${extensionId}" not found`);
          if (
            extension.installMetadata?.type !== 'git' &&
            extension.installMetadata?.type !== 'archive-url' &&
            extension.installMetadata?.type !== 'github-release' &&
            extension.installMetadata?.type !== 'npm'
          ) {
            throw new ExtensionNotUpdatableError(extension.name);
          }
          const preparedResult = await context!.prepare(
            async (signal) =>
              await extensionManager.prepareExtensionUpdate({
                extension,
                signal,
              }),
          );
          if (preparedResult.upToDate) {
            return {
              status: 'checked',
              name: extension.name,
              updated: false,
              reason: 'up_to_date',
            };
          }
          try {
            const committed = await context!.commit(
              async (onCommitted) =>
                await extensionManager.commitPreparedExtension(
                  preparedResult.prepared,
                  onCommitted,
                ),
            );
            return {
              status: 'updated',
              name: extension.name,
              updated: true,
              version: committed.version,
            };
          } finally {
            await extensionManager.disposePreparedExtension(
              preparedResult.prepared,
            );
          }
        },
        {
          deadlineMs: EXTENSION_PREPARE_DEADLINE_MS,
          ...(workspaceRegistry
            ? { refreshRuntimes: () => workspaceRegistry.listAll() }
            : {}),
        },
      );
    },
  );

  // 【補足】DELETE /extensions/:extensionId: 拡張を ID で削除する。ストアに存在しない、または
  // 宣言のみ（declarationOnly: 未インストールで有効/無効設定だけが宣言されたエントリ）の場合は
  // 何もせず 204 を返す（冪等な削除）。
  app.delete(
    '/extensions/:extensionId',
    mutate({ strict: true }),
    async (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const route = 'DELETE /extensions/:extensionId';
      if (
        !primaryController.validateExtensionMutationClient(req, res, {
          requireClientId: false,
          bridges: mutationClientBridges(),
        })
      ) {
        return;
      }
      try {
        const manager = primaryController.createExtensionManager(
          boundWorkspace,
          true,
        );
        const snapshot = await manager.getExtensionStoreSnapshot();
        const policy = snapshot.extensions[extensionId];
        if (!policy || policy.declarationOnly) {
          res.status(204).end();
          return;
        }
        sendOperation(
          req,
          res,
          route,
          manager,
          'uninstall',
          { name: policy.name },
          async (extensionManager, _signal, context) => {
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.uninstallExtensionById(
                  extensionId,
                  false,
                  undefined,
                  onCommitted,
                ),
            );
            return { status: 'uninstalled', name: policy.name };
          },
          {
            ...(workspaceRegistry
              ? { refreshRuntimes: () => workspaceRegistry.listAll() }
              : {}),
          },
        );
      } catch (error) {
        sendBridgeError(res, error, { route });
      }
    },
  );

  // 【補足】ワークスペース単位のルート（レジストリがある場合のみ）。各ルートは
  // resolveWorkspaceRuntimeFromParam で :workspace を稼働中ランタイムに解決し（不明なら
  // エラー応答。プライマリへのフォールバックはしない）、変更系は requireTrustedWorkspaceRuntime で
  // 信頼済みを要求する。マネージャーは createExtensionManager(runtime.workspaceCwd, trusted) で
  // そのワークスペース用に作り、反映対象も [runtime] に限定する。
  // generationGuard?.assertOpen() はランタイムが途中で閉じられていないかの確認。
  // `const registry = workspaceRegistry;` は、コールバック内で型が絞り込まれた（undefined でない）
  // 値として使うためのローカル変数。
  if (workspaceRegistry) {
    const registry = workspaceRegistry;
    // 【補足】GET: このワークスペースから見た各拡張の有効化状態（既定・ワークスペース上書き・実効値・
    // その由来）と、ストアの世代（desired）/反映済み世代（applied）を返す。
    app.get('/workspaces/:workspace/extensions', async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
      if (!runtime) return;
      try {
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          runtime.trusted,
        );
        const { snapshot, extensions: catalog } =
          await manager.refreshCatalogSnapshot();
        runtime.generationGuard?.assertOpen();
        const extensions = catalog.map((extension) => {
          const activation =
            manager.getExtensionActivationForIdentityFromSnapshot(
              { id: extension.id, name: extension.name },
              snapshot,
              runtime.workspaceCwd,
            );
          return {
            extensionId: extension.id,
            name: extension.name,
            version: extension.version,
            defaultActivation: activation.default,
            workspaceActivation:
              activation.workspace === 'inherit' ? null : activation.workspace,
            effectiveActivation: activation.effective,
            activationSource: activation.source,
          };
        });
        res.status(200).json({
          v: 1,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
          trusted: runtime.trusted,
          desiredGeneration: snapshot.generation,
          appliedGeneration:
            appliedGenerationByWorkspaceId.get(runtime.workspaceId) ?? 0,
          extensions,
        });
      } catch (error) {
        sendBridgeError(res, error, {
          route: 'GET /workspaces/:workspace/extensions',
        });
      }
    });

    // 【補足】PUT .../:extensionId/state: 拡張内の個々のスキルの有効/無効をこのワークスペースで設定する。
    // 確定後に buildExtensionSkillStates で最新の実効状態を計算し、要求されたスキル分だけを
    // resourceStates.skills として返す。反映はスキルのみ（skillsOnly）・このランタイムのみ。
    app.put(
      '/workspaces/:workspace/extensions/:extensionId/state',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const updates = parseExtensionSkillStates(req, res);
        if (!updates) return;
        try {
          const assertGenerationOpen = () =>
            runtime.generationGuard?.assertOpen();
          assertGenerationOpen();
          const manager = primaryController.createExtensionManager(
            runtime.workspaceCwd,
            true,
          );
          sendOperation(
            req,
            res,
            'PUT /workspaces/:workspace/extensions/:extensionId/state',
            manager,
            'set_extension_state',
            { name: extensionId },
            async (extensionManager, _signal, context) => {
              const snapshot = await context!.commit(
                async (onCommitted) =>
                  await extensionManager.setExtensionSkillStates(
                    extensionId,
                    runtime.workspaceCwd,
                    updates,
                    onCommitted,
                    assertGenerationOpen,
                  ),
              );
              const extension = extensionById(extensionManager, extensionId)!;
              const states = new Map(
                buildExtensionSkillStates(
                  extensionManager,
                  extension,
                  snapshot,
                  runtime,
                ).map((skill) => [skill.name.trim().toLowerCase(), skill]),
              );
              return {
                status: 'updated',
                name: extension.name,
                resourceStates: {
                  skills: updates.map(
                    ({ name }) => states.get(name.toLowerCase())!,
                  ),
                },
              };
            },
            {
              refreshRuntimes: [runtime],
              skillsOnly: true,
              assertGenerationOpen,
            },
          );
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'PUT /workspaces/:workspace/extensions/:extensionId/state',
          });
        }
      },
    );

    // 【補足】GET .../:extensionId/state: 拡張内スキルの状態一覧を返す（読み取りなので信頼は不要だが、
    // 未信頼ワークスペースではワークスペース設定を読まない）。
    app.get(
      '/workspaces/:workspace/extensions/:extensionId/state',
      async (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        try {
          runtime.generationGuard?.assertOpen();
          const manager = primaryController.createExtensionManager(
            runtime.workspaceCwd,
            runtime.trusted,
          );
          const snapshot = await manager.refreshCacheWithSnapshot();
          runtime.generationGuard?.assertOpen();
          const extension = extensionById(manager, extensionId);
          if (!extension) {
            res.status(404).json({
              error: `Extension "${extensionId}" not found`,
              code: 'extension_not_found',
            });
            return;
          }
          res.status(200).json({
            v: 1,
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
            extensionId,
            name: extension.name,
            skills: buildExtensionSkillStates(
              manager,
              extension,
              snapshot,
              runtime,
            ),
          });
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'GET /workspaces/:workspace/extensions/:extensionId/state',
          });
        }
      },
    );

    // 【補足】PUT .../extensions/activation: このワークスペースでの有効化上書きを一括設定する。
    // state は enabled / disabled / inherit（上書きを解除して既定に従う）。
    // 以降の PUT / DELETE .../:extensionId/activation は ID 指定の単体設定・上書き解除。
    app.put(
      '/workspaces/:workspace/extensions/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const names = parseExtensionBatchNames(req, res, safeBody);
        if (!names) return;
        const state = parseWorkspaceBatchActivationState(req, res);
        if (!state) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'PUT /workspaces/:workspace/extensions/activation',
          manager,
          'set_workspace_activation_batch',
          {},
          async (extensionManager, _signal, context) => {
            const snapshot = await context!.commit(
              async (onCommitted) =>
                await extensionManager.setExtensionWorkspaceActivations(
                  names,
                  runtime.workspaceCwd,
                  state,
                  onCommitted,
                ),
            );
            return {
              status: 'updated',
              updated: snapshot.updated,
              results: names.map((name) => ({
                name,
                workspaceActivation: state === 'inherit' ? null : state,
                effectiveActivation:
                  extensionManager.getExtensionActivationForNameFromSnapshot(
                    name,
                    snapshot,
                    runtime.workspaceCwd,
                  ).effective,
              })),
            };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    app.put(
      '/workspaces/:workspace/extensions/:extensionId/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const state = parseActivationState(req, res);
        if (!state) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'PUT /workspaces/:workspace/extensions/:extensionId/activation',
          manager,
          'activation',
          { name: extensionId },
          async (extensionManager, _signal, context) => {
            const extension = extensionById(extensionManager, extensionId);
            if (!extension) {
              throw new Error(`Extension "${extensionId}" not found`);
            }
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.setExtensionWorkspaceActivation(
                  extensionId,
                  runtime.workspaceCwd,
                  state,
                  onCommitted,
                ),
            );
            return {
              status: state === 'enabled' ? 'enabled' : 'disabled',
              name: extension.name,
            };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    app.delete(
      '/workspaces/:workspace/extensions/:extensionId/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'DELETE /workspaces/:workspace/extensions/:extensionId/activation',
          manager,
          'activation',
          { name: extensionId },
          async (extensionManager, _signal, context) => {
            const extension = extensionById(extensionManager, extensionId);
            if (!extension) {
              throw new Error(`Extension "${extensionId}" not found`);
            }
            const snapshot = await context!.commit(
              async (onCommitted) =>
                await extensionManager.clearExtensionWorkspaceActivation(
                  extensionId,
                  runtime.workspaceCwd,
                  onCommitted,
                ),
            );
            const activation =
              extensionManager.getExtensionActivationFromSnapshot(
                extensionId,
                snapshot,
                runtime.workspaceCwd,
              );
            return { status: activation.effective, name: extension.name };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    // 【補足】POST .../extensions/refresh: ストアは変更せず、このランタイムのセッション
    // （sessionIds 指定時はそれらのみ）の拡張を再読み込みするだけのオペレーション。
    app.post(
      '/workspaces/:workspace/extensions/refresh',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        let input: { sessionIds?: string[] } | undefined;
        try {
          input = parseRefreshSessionIds(req.body, res, runtime.bridge);
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'POST /workspaces/:workspace/extensions/refresh',
          });
          return;
        }
        if (!input) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'POST /workspaces/:workspace/extensions/refresh',
          manager,
          'refresh',
          {},
          async () => ({ status: 'refreshed' }),
          {
            refreshRuntimes: [runtime],
            ...(input.sessionIds !== undefined
              ? { sessionIds: input.sessionIds }
              : {}),
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );
  }
}
