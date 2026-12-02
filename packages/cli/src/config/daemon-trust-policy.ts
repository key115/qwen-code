/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が使う「フォルダー信頼（folder trust）」ポリシーを
// ディスクから読み、ワークスペースが信頼済みかを判定する。
// - readDaemonTrustPolicySnapshot(): システム/ユーザー設定の security.folderTrust.enabled と
//   trustedFolders.json を読み、変更検知用のハッシュ（revision）付きスナップショットを作る。
// - evaluateDaemonWorkspaceTrust(): スナップショットからワークスペースの信頼状態を判定する。
// - evaluateDaemonWorkflowAncestorTrust(): ワークフローの祖先ディレクトリが信頼できるかを判定する。
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts、packages/cli/src/serve/workflow-ancestor-trust.ts、
// 変更監視は packages/cli/src/config/daemon-trust-policy-monitor.ts。
// 基本方針はフェイルクローズ（fail-closed）: 設定が読めない・壊れている場合は「信頼しない」側に倒す。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { ideContextStore } from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import { parseJsoncObject } from '../utils/jsonc-editor.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
} from './settings.js';
import {
  getExplicitTrustLevel,
  getTrustedFoldersPath,
  LoadedTrustedFolders,
  TrustLevel,
  type WorkspaceTrustSource,
  type WorkspaceTrustState,
} from './trustedFolders.js';
import { arePathsEquivalent } from './path-comparison.js';
import { v1ToV2Migration } from './migration/versions/v1-to-v2.js';
import { isWorkflowAncestorDirectorySafe } from './workflow-ancestor-directory-safety.js';

// 【補足】読み込むファイルサイズの上限。巨大なファイルによるメモリ枯渇を防ぐ。
const MAX_TRUSTED_FOLDERS_BYTES = 1024 * 1024;
const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;

// 【補足】エラー種別。'trust_policy_unreadable' はファイル情報の取得（lstat/stat）の失敗（権限など）、
// 'trust_policy_invalid' は内容や形式の不正（JSON 不正、シンボリックリンク、サイズ超過など）。
// readFile() 自体の失敗（ENOENT 以外）も、実装上は 'trust_policy_invalid' に分類される。
export type DaemonTrustPolicyErrorCode =
  | 'trust_policy_invalid'
  | 'trust_policy_unreadable';

export interface DaemonTrustPolicyError {
  readonly code: DaemonTrustPolicyErrorCode;
  readonly path: string;
  readonly message: string;
}

// 【補足】ある時点の信頼ポリシーの読み取り結果。readonly で不変オブジェクトとして扱う。
// - revision: 意味のある内容から計算した SHA-256 ハッシュ。変化したかどうかの比較に使う。
// - ideTrust: IDE 連携から通知されたワークスペースの信頼状態（無ければ undefined）。
// - settingsError / trustedFoldersError: 読み取り失敗時のみ付く（オプショナルプロパティ）。
export interface DaemonTrustPolicySnapshot {
  readonly revision: string;
  readonly folderTrustEnabled: boolean;
  readonly ideTrust: boolean | undefined;
  readonly trustedFolders: Readonly<Record<string, TrustLevel>>;
  readonly settingsError?: DaemonTrustPolicyError;
  readonly trustedFoldersError?: DaemonTrustPolicyError;
}

// 【補足】ワークスペースの信頼判定結果。state は 'trusted' / 'untrusted' / 'unknown' / 'error' 等、
// source は判定の根拠（'disabled' = 機能無効、'ide' = IDE の判断、'file' = trustedFolders.json、'none'）。
export interface DaemonWorkspaceTrustDecision {
  readonly state: WorkspaceTrustState | 'error';
  readonly targetTrusted: boolean;
  readonly source: WorkspaceTrustSource;
  readonly explicitTrustLevel: TrustLevel | null;
  readonly error?: DaemonTrustPolicyError;
}

// 【補足】ワークフロー祖先ディレクトリの信頼判定の問い合わせ内容。
// canonicalTargetDir は対象ディレクトリの正規化済みパス、ancestorDirs はその祖先ディレクトリ群。
interface DaemonWorkflowAncestorTrustQuery {
  readonly workspaceCwd: string;
  readonly canonicalTargetDir: string;
  readonly ancestorDirs: readonly string[];
  readonly ideScopeCwd: string;
}

// 【補足】ancestorDirs の各要素が信頼できるかを、同じ順序の boolean 配列で返す。判定順:
// 1. 設定の読み取りエラー → すべて false（フェイルクローズ）。
// 2. フォルダー信頼が無効 → 権限チェックだけ行う（他ユーザーが書き込める world-writable なディレクトリは false）。
// 3. trustedFolders.json のエラー、または IDE が未信頼と判断したワークスペースに関わる → すべて false。
// 4. 対象ディレクトリ自体が信頼済みでなければすべて false、信頼済みなら各祖先を個別に判定する。
// 呼び出し元: packages/cli/src/serve/workflow-ancestor-trust.ts。
export function evaluateDaemonWorkflowAncestorTrust(
  snapshot: DaemonTrustPolicySnapshot,
  query: DaemonWorkflowAncestorTrustQuery,
): readonly boolean[] {
  const denied = () => query.ancestorDirs.map(() => false);
  if (snapshot.settingsError) return denied();
  if (!snapshot.folderTrustEnabled) {
    return query.ancestorDirs.map(isWorkflowAncestorDirectorySafe);
  }
  if (
    snapshot.trustedFoldersError ||
    (snapshot.ideTrust === false &&
      (arePathsEquivalent(query.workspaceCwd, query.ideScopeCwd) ||
        arePathsEquivalent(query.canonicalTargetDir, query.ideScopeCwd)))
  ) {
    return denied();
  }
  // 【補足】スナップショットの規則から判定用オブジェクトを作り直す（ファイルは再読み込みしない）。
  // `{ ...obj }` はスプレッド構文による浅いコピー。スナップショットの trustedFolders は Object.freeze 済みなので、
  // 判定用オブジェクト側に変更可能なコピーを渡すため【推測】。
  const folders = new LoadedTrustedFolders(
    { path: getTrustedFoldersPath(), config: { ...snapshot.trustedFolders } },
    [],
  );
  if (folders.isPathTrusted(query.canonicalTargetDir) !== true) {
    return denied();
  }
  return query.ancestorDirs.map(
    (directory) => folders.isPathTrusted(directory) === true,
  );
}

// 【補足】JSON 読み取りの結果。missing はファイルが存在しない（空の設定として扱う）ことを表す。
interface ReadJsonResult {
  readonly value?: Record<string, unknown>;
  readonly error?: DaemonTrustPolicyError;
  readonly missing?: boolean;
}

function policyError(
  code: DaemonTrustPolicyErrorCode,
  filePath: string,
  error: unknown,
): DaemonTrustPolicyError {
  return {
    code,
    path: filePath,
    message: error instanceof Error ? error.message : String(error),
  };
}

// 【補足】JSON ファイルを読む。別プロセスが書き換え中で一時的に壊れて見える場合に備えて、
// 失敗時は 50ms、200ms 待って最大 3 回試す。retryMissing が true なら「ファイルが無い」場合も再試行する
// （書き換えの途中でファイルが一瞬消えるケースを想定【推測】）。
// `await new Promise((resolve) => setTimeout(resolve, delay))` は Java の Thread.sleep に相当する非同期の待機。
async function readJsonObject(
  filePath: string,
  maxBytes: number,
  requireRegularFile: boolean,
  retryMissing = false,
  allowTrailingComma = false,
): Promise<ReadJsonResult> {
  const delays = [0, 50, 200];
  let result: ReadJsonResult = {};
  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    result = await readJsonObjectOnce(
      filePath,
      maxBytes,
      requireRegularFile,
      allowTrailingComma,
    );
    if (!result.error && (!result.missing || !retryMissing)) return result;
  }
  return result;
}

// 【補足】1 回分の読み取り。fs.lstat() はシンボリックリンク自体の情報を返す（リンク先を辿らない）。
// - requireRegularFile=true（trustedFolders.json）: シンボリックリンクを拒否する。リンクで別ファイルを
//   信頼リストに見せかける攻撃を防ぐため【推測】。
// - requireRegularFile=false（設定ファイル）: リンクならリンク先を stat し直して通常ファイルか確認する。
// サイズ上限を超えるもの、通常ファイルでないもの、トップレベルが JSON オブジェクトでないものはエラー。
// allowTrailingComma が true のときは末尾カンマも許す JSONC パーサーを使う。
async function readJsonObjectOnce(
  filePath: string,
  maxBytes: number,
  requireRegularFile: boolean,
  allowTrailingComma: boolean,
): Promise<ReadJsonResult> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return { value: {}, missing: true };
    }
    return {
      error: policyError('trust_policy_unreadable', filePath, error),
    };
  }

  if (!requireRegularFile && stat.isSymbolicLink()) {
    try {
      stat = (await fs.stat(filePath)) as typeof stat;
    } catch (error) {
      return {
        error: policyError('trust_policy_unreadable', filePath, error),
      };
    }
  }
  if ((requireRegularFile && stat.isSymbolicLink()) || !stat.isFile()) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('Trust policy input must be a regular file.'),
      ),
    };
  }
  if (stat.size > maxBytes) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error(`Trust policy input exceeds ${maxBytes} bytes.`),
      ),
    };
  }

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = allowTrailingComma
      ? parseJsoncObject(raw)
      : JSON.parse(stripJsonComments(raw));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error('Trust policy input must contain a JSON object.');
    }
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return { value: {}, missing: true };
    }
    return { error: policyError('trust_policy_invalid', filePath, error) };
  }
}

// 【補足】旧形式（v1）の設定ファイルなら v2 形式に変換してから読む。ファイル自体は書き換えない。
function migrateFolderTrustSettings(
  value: Record<string, unknown> | undefined,
  scope: string,
): Record<string, unknown> | undefined {
  if (!value || !v1ToV2Migration.shouldMigrate(value)) return value;
  return v1ToV2Migration.migrate(value, scope).settings as Record<
    string,
    unknown
  >;
}

// 【補足】設定から security.folderTrust.enabled を取り出す。キーが無ければ {}（未指定）、
// 途中の値の型が不正ならエラーを返す。`'key' in obj` はプロパティの存在確認（値が undefined でも true）。
function folderTrustSetting(
  value: Record<string, unknown> | undefined,
  filePath: string,
): { value?: boolean; error?: DaemonTrustPolicyError } {
  if (!value || !('security' in value)) return {};
  const security = value?.['security'];
  if (
    typeof security !== 'object' ||
    security === null ||
    Array.isArray(security)
  ) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('`security` must be an object.'),
      ),
    };
  }
  if (!('folderTrust' in security)) return {};
  const folderTrust = (security as Record<string, unknown>)['folderTrust'];
  if (
    typeof folderTrust !== 'object' ||
    folderTrust === null ||
    Array.isArray(folderTrust)
  ) {
    return {
      error: policyError(
        'trust_policy_invalid',
        filePath,
        new Error('`security.folderTrust` must be an object.'),
      ),
    };
  }
  if (!('enabled' in folderTrust)) return {};
  const enabled = (folderTrust as Record<string, unknown>)['enabled'];
  if (typeof enabled === 'boolean') return { value: enabled };
  return {
    error: policyError(
      'trust_policy_invalid',
      filePath,
      new Error('`security.folderTrust.enabled` must be a boolean.'),
    ),
  };
}

// 【補足】trustedFolders.json の「パス → 信頼レベル」を検証する。1 件でも不正な信頼レベルがあれば、
// 部分的に採用せず全体をエラーにする（フェイルクローズ）。
function parseTrustedFolders(
  value: Record<string, unknown> | undefined,
  filePath: string,
): {
  config: Record<string, TrustLevel>;
  error?: DaemonTrustPolicyError;
} {
  const config: Record<string, TrustLevel> = {};
  for (const [rulePath, rawLevel] of Object.entries(value ?? {})) {
    if (!Object.values(TrustLevel).includes(rawLevel as TrustLevel)) {
      return {
        config: {},
        error: policyError(
          'trust_policy_invalid',
          filePath,
          new Error(`Invalid trust level for ${JSON.stringify(rulePath)}.`),
        ),
      };
    }
    config[rulePath] = rawLevel as TrustLevel;
  }
  return { config };
}

// 【補足】判定に影響する内容だけから revision ハッシュを作る。規則をパスでソートしてから JSON 化するので、
// ファイル内の並び順や空白が変わっただけでは revision は変わらない。エラーはコードのみを含める
// （メッセージ文言の違いで不要な再評価が起きないようにするため【推測】）。
function semanticRevision(input: {
  folderTrustEnabled: boolean;
  ideTrust: boolean | undefined;
  trustedFolders: Readonly<Record<string, TrustLevel>>;
  settingsError?: DaemonTrustPolicyError;
  trustedFoldersError?: DaemonTrustPolicyError;
}): string {
  const sortedRules = Object.entries(input.trustedFolders).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return createHash('sha256')
    .update(
      JSON.stringify({
        folderTrustEnabled: input.folderTrustEnabled,
        ideTrust: input.ideTrust ?? null,
        trustedFolders: sortedRules,
        settingsError: input.settingsError?.code ?? null,
        trustedFoldersError: input.trustedFoldersError?.code ?? null,
      }),
    )
    .digest('hex');
}

// 【補足】信頼ポリシーのスナップショットを読む。手順:
// 1. ユーザー設定・システム設定・システム既定値の 3 ファイルを Promise.all で並列に読む。
// 2. 各ファイルの folderTrust.enabled を取り出す。優先順位は システム設定 > ユーザー設定 > システム既定値 > false。
// 3. trustedFolders.json を読む（フォルダー信頼が有効なときは、ファイルが無い場合も再試行する）。
// 4. IDE から通知された信頼状態（ideContextStore）を取り込み、revision を計算して返す。
// `...(cond ? { key } : {})` は、条件が真のときだけプロパティを追加するための書き方。
export async function readDaemonTrustPolicySnapshot(): Promise<DaemonTrustPolicySnapshot> {
  const [user, system, systemDefaults] = await Promise.all([
    readJsonObject(getUserSettingsPath(), MAX_SETTINGS_BYTES, false),
    readJsonObject(getSystemSettingsPath(), MAX_SETTINGS_BYTES, false),
    readJsonObject(getSystemDefaultsPath(), MAX_SETTINGS_BYTES, false),
  ]);

  const systemFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(system.value, 'System'),
    getSystemSettingsPath(),
  );
  const userFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(user.value, 'User'),
    getUserSettingsPath(),
  );
  const defaultsFolderTrust = folderTrustSetting(
    migrateFolderTrustSettings(systemDefaults.value, 'SystemDefaults'),
    getSystemDefaultsPath(),
  );
  const settingsError =
    system.error ??
    systemFolderTrust.error ??
    user.error ??
    userFolderTrust.error ??
    systemDefaults.error ??
    defaultsFolderTrust.error;
  const folderTrustEnabled =
    systemFolderTrust.value ??
    userFolderTrust.value ??
    defaultsFolderTrust.value ??
    false;
  const trustedFoldersFile = await readJsonObject(
    getTrustedFoldersPath(),
    MAX_TRUSTED_FOLDERS_BYTES,
    true,
    folderTrustEnabled,
    true,
  );
  const parsedTrustedFolders = parseTrustedFolders(
    trustedFoldersFile.value,
    getTrustedFoldersPath(),
  );
  const trustedFoldersError =
    trustedFoldersFile.error ?? parsedTrustedFolders.error;
  const ideTrust = ideContextStore.get()?.workspaceState?.isTrusted;
  const revision = semanticRevision({
    folderTrustEnabled,
    ideTrust,
    trustedFolders: parsedTrustedFolders.config,
    ...(settingsError ? { settingsError } : {}),
    ...(trustedFoldersError ? { trustedFoldersError } : {}),
  });

  return {
    revision,
    folderTrustEnabled,
    ideTrust,
    trustedFolders: Object.freeze({ ...parsedTrustedFolders.config }),
    ...(settingsError ? { settingsError } : {}),
    ...(trustedFoldersError ? { trustedFoldersError } : {}),
  };
}

function explicitTrustLevel(
  snapshot: DaemonTrustPolicySnapshot,
  workspaceCwd: string,
): TrustLevel | null {
  return getExplicitTrustLevel(snapshot.trustedFolders, workspaceCwd);
}

// 【補足】ワークスペース（workspaceCwd）の信頼状態を判定する。判定順:
// 1. 設定の読み取りエラー → 'error'（未信頼扱い）。
// 2. フォルダー信頼が無効 → 常に信頼（source: 'disabled'）。
// 3. IDE が信頼状態を通知しており、ワークスペースがデーモンのプロセスの cwd と同じ → IDE の判断に従う。
// 4. trustedFolders.json のエラー → 'error'。
// 5. trustedFolders.json の規則で判定。どの規則にも当たらなければ 'unknown'。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（起動時、追加ワークスペースの受け入れ時など）。
export function evaluateDaemonWorkspaceTrust(
  snapshot: DaemonTrustPolicySnapshot,
  workspaceCwd: string,
  processCwd = process.cwd(),
): DaemonWorkspaceTrustDecision {
  if (snapshot.settingsError) {
    return {
      state: 'error',
      targetTrusted: false,
      source: 'none',
      explicitTrustLevel: null,
      error: snapshot.settingsError,
    };
  }
  if (!snapshot.folderTrustEnabled) {
    return {
      state: 'trusted',
      targetTrusted: true,
      source: 'disabled',
      explicitTrustLevel: null,
    };
  }
  if (
    snapshot.ideTrust !== undefined &&
    arePathsEquivalent(workspaceCwd, processCwd)
  ) {
    return {
      state: snapshot.ideTrust ? 'trusted' : 'untrusted',
      targetTrusted: snapshot.ideTrust,
      source: 'ide',
      explicitTrustLevel: null,
    };
  }
  if (snapshot.trustedFoldersError) {
    return {
      state: 'error',
      targetTrusted: false,
      source: 'none',
      explicitTrustLevel: null,
      error: snapshot.trustedFoldersError,
    };
  }

  const folders = new LoadedTrustedFolders(
    {
      path: getTrustedFoldersPath(),
      config: { ...snapshot.trustedFolders },
    },
    [],
  );
  const trusted = folders.isPathTrusted(workspaceCwd);
  return {
    state:
      trusted === true
        ? 'trusted'
        : trusted === false
          ? 'untrusted'
          : 'unknown',
    targetTrusted: trusted === true,
    source: trusted === undefined ? 'none' : 'file',
    explicitTrustLevel: explicitTrustLevel(snapshot, workspaceCwd),
  };
}
