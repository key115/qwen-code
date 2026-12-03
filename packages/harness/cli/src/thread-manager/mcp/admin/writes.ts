/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes to the user-level `mcpServers`: validate, create (batch), update,
 * delete and enable/disable.
 *
 * Every write runs inside the settings file lock and first compares the
 * caller's `expectedVersion` with the `mcpServers` on disk; on a mismatch
 * nothing is written (`VERSION_CONFLICT`). A batch is written all or nothing.
 * Replacing an existing entry needs the `confirmToken` from validation, bound
 * to the version and the exact items.
 *
 * After writing, the pool is synced before the call returns, so a host can
 * query a server's tools right after adding it (bounded wait; a server still
 * connecting by then shows as `connecting`).
 */
// ユーザースコープの `mcpServers` に対し、検証、一括作成、更新、削除、
// 有効・無効の切り替えを行う。
// 書き込みごとに設定ファイルをロックし、最初に呼び出し側の `expectedVersion` と
// ディスク上の `mcpServers` を比較する。
// 不一致なら `VERSION_CONFLICT` として何も書かない。バッチは全項目をまとめて確定する。
// 既存項目を置き換えるには、検証時に取得した `confirmToken` が必要。
// このトークンはバージョンと対象項目の内容に結び付く。
// 書き込み後は呼び出しから戻る前にプールを同期し、ホストが追加直後からサーバーの
// ツールを問い合わせられるようにする。待ち時間には上限があり、接続が終わらなければ
// `connecting` と表示する。
//
// 【補足】このファイルの役割: デーモンの MCP 管理 API のうち「書き込み系」の操作
// （検証・一括作成・更新・削除・有効/無効切替）を提供する。ユーザー設定ファイルの
// mcpServers を、楽観的ロック（expectedVersion とハッシュの比較）と確認トークン
// （HMAC 署名）で安全に書き換える。
// 呼び出し元: 同ディレクトリの daemonMcpService.ts（DaemonMcpService の各書き込みメソッド）。
// 典型的な流れ: validateUserMcpServers() で検証＋必要なら confirmToken を取得 →
// createUserMcpServers() に expectedVersion と confirmToken を付けて書き込む。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isRecord } from '@qwen-code/core';
import type { SettingsMutationEditor } from '@qwen-code/resource';
import type { DaemonMcpContext } from './context.js';
import { DaemonMcpError } from './errors.js';
import { describeUserMcpServer, type McpServerSummary } from './queries.js';
import { parseServerId, userMcpServerId } from './serverIds.js';
import {
  canonicalJson,
  configIssues,
  mcpConfigVersion,
  rawUserMcpServers,
  requireReadable,
} from './userSettings.js';

// 【補足】1 回に書ける項目数の上限、設定キーの最大長、確認トークンの有効期間（5 分）。
// CONFIRM_TOKEN_SECRET はプロセス起動時に生成するランダムな HMAC 鍵。
export const MAX_MCP_WRITE_ITEMS = 100;
const MAX_CONFIG_KEY_LENGTH = 200;
const CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Per process: tokens do not survive a daemon restart. */
// トークンはプロセス単位で保持し、デーモンを再起動すると失効する。
const CONFIRM_TOKEN_SECRET = randomBytes(32);

/** A user-level entry: by `serverId`, or by `configKey` for one that does not load. */
// ユーザースコープの１項目。`serverId` で指定し、読み込めない項目には `configKey` を使う。
// 【補足】「serverId か configKey のどちらか一方だけ」を型で表すユニオン。もう一方を
// `?: never` にすることで、両方同時に指定するとコンパイルエラーになる（排他的な引数の定石）。
export type UserServerTarget =
  | { readonly serverId: string; readonly configKey?: never }
  | { readonly configKey: string; readonly serverId?: never };

export interface McpValidateItem {
  readonly configKey: string;
  readonly config: unknown;
  readonly intent: 'create' | 'update';
}

export interface McpValidateResult {
  readonly valid: boolean;
  readonly configVersion: string;
  readonly items: ReadonlyArray<{
    readonly configKey: string;
    readonly ok: boolean;
    readonly issues: readonly string[];
    readonly preview?: 'create' | 'replace' | 'update';
  }>;
  /** Present when the batch is valid and would replace an existing entry. */
  // バッチが有効で、既存の項目を置き換える場合に値が入る。
  readonly confirmToken?: string;
}

export interface McpCreateItem {
  readonly configKey: string;
  readonly config: unknown;
  readonly onConflict?: 'reject' | 'replace';
}

export interface McpCreateResult {
  readonly configVersion: string;
  readonly items: ReadonlyArray<{
    readonly configKey: string;
    readonly serverId: string;
    readonly action: 'created' | 'replaced';
  }>;
}

export interface McpUpdateResult {
  readonly configVersion: string;
  readonly serverId: string;
}

export interface McpDeleteResult {
  readonly configVersion: string;
  /** The config key removed. */
  // 削除された設定キー。
  readonly deleted: string;
  readonly credentialsDeleted: boolean;
}

export interface McpSetEnabledResult {
  readonly configVersion: string;
  readonly server: McpServerSummary;
}

/** Clock for confirm-token expiry; tests pin it. */
// 確認トークンの有効期限を判定する時計。テストでは時刻を固定する。
export type Clock = () => number;

// 【補足】書き込まずに検証だけ行う。各項目について問題点と、書き込んだ場合の動作
// （create＝新規 / replace＝既存を置換 / update＝更新）を返す。全項目が有効で、かつ既存項目の
// 置換を含む場合だけ、現在のバージョンと create 項目に結び付いた confirmToken を発行する。
export function validateUserMcpServers(
  context: DaemonMcpContext,
  items: readonly McpValidateItem[],
  now: Clock = Date.now,
): McpValidateResult {
  requireItemCount(items.length);
  const current = rawUserMcpServers(
    requireReadable(context.readUserSettings()),
  );
  const configVersion = mcpConfigVersion(current);
  const seen = new Set<string>();
  const results = items.map((item) => {
    const issues = itemIssues(item, seen);
    const exists = Object.hasOwn(current, item.configKey);
    if (item.intent === 'update' && !exists) {
      issues.push(`MCP server "${item.configKey}" does not exist.`);
    }
    const preview: 'create' | 'replace' | 'update' =
      item.intent === 'update' ? 'update' : exists ? 'replace' : 'create';
    return {
      configKey: item.configKey,
      ok: issues.length === 0,
      issues,
      ...(issues.length === 0 ? { preview } : {}),
    } as const;
  });
  const valid = results.every((result) => result.ok);
  const replaces = results.some((result) => result.preview === 'replace');
  return {
    valid,
    configVersion,
    items: results,
    ...(valid && replaces
      ? {
          confirmToken: issueConfirmToken(
            configVersion,
            items.filter((item) => item.intent === 'create'),
            now(),
          ),
        }
      : {}),
  };
}

// 【補足】一括作成。手順: (1) 全項目を検証し 1 件でも不正なら何も書かない (2) 置換
// （onConflict: 'replace'）を含むなら確認トークンを検証 (3) ロック内でバージョン確認後、
// 置換指定の無い既存キーがあれば ALREADY_EXISTS、無ければ全件を書き込む。
export async function createUserMcpServers(
  context: DaemonMcpContext,
  request: {
    readonly expectedVersion: string;
    readonly items: readonly McpCreateItem[];
    readonly confirmToken?: string;
  },
  now: Clock = Date.now,
): Promise<McpCreateResult> {
  requireItemCount(request.items.length);
  const seen = new Set<string>();
  const invalid = request.items
    .map((item) => ({
      config_key: item.configKey,
      issues: itemIssues(item, seen),
    }))
    .filter((item) => item.issues.length > 0);
  if (invalid.length > 0) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      'Some MCP server configurations are invalid; nothing was written.',
      { items: invalid },
    );
  }
  if (request.items.some((item) => item.onConflict === 'replace')) {
    verifyConfirmToken(
      request.confirmToken,
      request.expectedVersion,
      request.items,
      now(),
    );
  }

  const items: Array<McpCreateResult['items'][number]> = [];
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      const conflicts = request.items.filter(
        (item) =>
          Object.hasOwn(current, item.configKey) &&
          item.onConflict !== 'replace',
      );
      if (conflicts.length > 0) {
        return new DaemonMcpError(
          'ALREADY_EXISTS',
          'Some MCP servers already exist; nothing was written.',
          { config_keys: conflicts.map((item) => item.configKey) },
        );
      }
      for (const item of request.items) {
        items.push({
          configKey: item.configKey,
          serverId: userMcpServerId(item.configKey),
          action: Object.hasOwn(current, item.configKey)
            ? 'replaced'
            : 'created',
        });
        editor.set(['mcpServers', item.configKey], item.config);
      }
      return undefined;
    },
  );
  return { configVersion, items };
}

/**
 * `replace` swaps the editable fields and keeps `disabled`; `merge` is a
 * shallow top-level merge (a given `env` replaces the old one). An entry that
 * is not an object can only be replaced.
 */
// `replace` は編集可能なフィールドを入れ替えて `disabled` を残す。
// `merge` は最上位だけをマージする（`env` を与えれば従来の値全体を置き換える）。
// オブジェクトでない項目には置換だけを許す。
export async function updateUserMcpServer(
  context: DaemonMcpContext,
  request: UserServerTarget & {
    readonly expectedVersion: string;
    readonly mode: 'replace' | 'merge';
    readonly config: unknown;
  },
): Promise<McpUpdateResult> {
  const configKey = configKeyOf(request);
  const patch = request.config;
  if (!isRecord(patch)) {
    throw invalidConfig(configKey, ['config must be an object.']);
  }
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      if (!Object.hasOwn(current, configKey)) return notFound(configKey);
      const existing = current[configKey];
      let next: Record<string, unknown>;
      if (request.mode === 'replace') {
        const disabled = isRecord(existing) && existing['disabled'] === true;
        next = { ...patch, ...(disabled ? { disabled: true } : {}) };
      } else if (isRecord(existing)) {
        next = { ...existing, ...patch };
      } else {
        return invalidConfig(configKey, [
          'The entry is not an object; use mode "replace".',
        ]);
      }
      const issues = configIssues(configKey, next);
      if (issues.length > 0) return invalidConfig(configKey, issues);
      editor.set(['mcpServers', configKey], next);
      return undefined;
    },
  );
  return { configVersion, serverId: userMcpServerId(configKey) };
}

/** Removes the entry from settings only; credentials are the caller's. */
// 設定の項目だけを削除する。認証情報の処理は呼び出し側が担う。
export async function deleteUserMcpServer(
  context: DaemonMcpContext,
  request: UserServerTarget & { readonly expectedVersion: string },
): Promise<Omit<McpDeleteResult, 'credentialsDeleted'>> {
  const configKey = configKeyOf(request);
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      if (!Object.hasOwn(current, configKey)) return notFound(configKey);
      editor.delete(['mcpServers', configKey]);
      return undefined;
    },
  );
  return { configVersion, deleted: configKey };
}

/** Writes only `disabled`; config and credentials are kept. */
// `disabled` だけを書き換え、他の設定や認証情報は維持する。
// 【補足】expectedVersion が省略可能なのはこの操作だけで、省略時はバージョン確認を
// 行わない（writeUserMcpServers() の expectedVersion !== undefined の条件）。
// 【注意: 実装との差異】ファイル冒頭の「すべての書き込みで expectedVersion を比較する」という
// 説明は、expectedVersion 省略時のこの操作には当てはまらない。
export async function setUserMcpServerEnabled(
  context: DaemonMcpContext,
  request: {
    readonly serverId: string;
    readonly enabled: boolean;
    readonly expectedVersion?: string;
  },
): Promise<McpSetEnabledResult> {
  const configKey = configKeyOf(request);
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      if (!isRecord(current[configKey])) return notFound(configKey);
      if (request.enabled) {
        editor.delete(['mcpServers', configKey, 'disabled']);
      } else {
        editor.set(['mcpServers', configKey, 'disabled'], true);
      }
      return undefined;
    },
  );
  return {
    configVersion,
    server: await describeUserMcpServer(context, configKey),
  };
}

// ── internals ──────────────────────────────────────────────────────────────
// ── 内部実装 ──────────────────────────────────────────────────────────────
// （ここから下はこのファイル内だけで使う内部関数）

/**
 * Runs `apply` inside the settings lock against the `mcpServers` on disk.
 * `apply` must not edit when it returns an error, so a rejected write leaves
 * the file untouched. Then syncs the pool. Returns the new version.
 */
// 設定をロックし、ディスク上の `mcpServers` に `apply` を実行する。
// `apply` はエラーを返す場合に値を編集してはならない。拒否した書き込みで
// ファイルを変更しないため。その後プールを同期し、新しいバージョンを返す。
async function writeUserMcpServers(
  context: DaemonMcpContext,
  expectedVersion: string | undefined,
  apply: (
    current: Record<string, unknown>,
    editor: SettingsMutationEditor,
  ) => DaemonMcpError | undefined,
): Promise<string> {
  // 【補足】settings.mutateScope() はユーザー設定ファイルをロックしてコールバック内の編集を
  // 書き込み、成否を返す。コールバックは例外を投げずに failure 変数へエラーを記録し、
  // ロックの外で投げる（apply がエラーを返した場合は編集しないのでファイルは変わらない）。
  const settings = requireReadable(context.readUserSettings());
  let failure: DaemonMcpError | undefined;
  const written = settings.mutateScope('user', (editor) => {
    const raw = editor.get(['mcpServers']);
    const current = isRecord(raw) ? raw : {};
    if (
      expectedVersion !== undefined &&
      mcpConfigVersion(current) !== expectedVersion
    ) {
      failure = new DaemonMcpError(
        'VERSION_CONFLICT',
        'MCP settings changed since they were read; reload and try again.',
      );
      return;
    }
    failure = apply(current, editor);
  });
  if (failure) throw failure;
  if (!written) {
    throw new DaemonMcpError(
      'WRITE_FAILED',
      'MCP settings could not be saved.',
    );
  }
  const configVersion = mcpConfigVersion(rawUserMcpServers(settings));
  await context.syncPool();
  return configVersion;
}

/** The config key a write targets; plugin servers are read-only. */
// 書き込み対象の設定キー。プラグインサーバーは読み取り専用。
// 【補足】enterprise の serverId も NOT_WRITABLE になるが、エラーメッセージは「プラグイン由来」
// の文言を共用している。
function configKeyOf(target: UserServerTarget): string {
  if (target.configKey !== undefined) return target.configKey;
  const parsed = parseServerId(target.serverId);
  if (parsed?.kind === 'plugin' || parsed?.kind === 'enterprise') {
    throw new DaemonMcpError(
      'NOT_WRITABLE',
      `MCP server "${target.serverId}" comes from a plugin; only user-level servers can be changed here.`,
    );
  }
  if (!parsed) {
    throw new DaemonMcpError(
      'NOT_FOUND',
      `Unknown MCP server "${target.serverId}".`,
    );
  }
  return parsed.configKey;
}

function itemIssues(
  item: { readonly configKey: string; readonly config: unknown },
  seen: Set<string>,
): string[] {
  return [
    ...configKeyIssues(item.configKey, seen),
    ...configIssues(item.configKey, item.config),
  ];
}

// 【補足】設定キーの検証: 空でない、前後に空白が無い、長さ上限以内、同じバッチ内で重複しない。
// seen はバッチ全体で共有され、ここで登録していく（副作用あり）。
function configKeyIssues(configKey: string, seen: Set<string>): string[] {
  if (typeof configKey !== 'string' || configKey.length === 0) {
    return ['config_key must be a non-empty string.'];
  }
  const issues: string[] = [];
  if (configKey.trim() !== configKey) {
    issues.push('config_key must not start or end with whitespace.');
  }
  if (configKey.length > MAX_CONFIG_KEY_LENGTH) {
    issues.push(
      `config_key must be at most ${MAX_CONFIG_KEY_LENGTH} characters.`,
    );
  }
  if (seen.has(configKey)) {
    issues.push(`config_key "${configKey}" appears more than once.`);
  }
  seen.add(configKey);
  return issues;
}

function requireItemCount(count: number): void {
  if (count < 1 || count > MAX_MCP_WRITE_ITEMS) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      `items must contain 1 to ${MAX_MCP_WRITE_ITEMS} entries.`,
    );
  }
}

function notFound(configKey: string): DaemonMcpError {
  return new DaemonMcpError(
    'NOT_FOUND',
    `Unknown MCP server "${userMcpServerId(configKey)}".`,
  );
}

function invalidConfig(configKey: string, issues: string[]): DaemonMcpError {
  return new DaemonMcpError(
    'INVALID_CONFIG',
    'The MCP server configuration is invalid; nothing was written.',
    { items: [{ config_key: configKey, issues }] },
  );
}

// ── confirm token ──────────────────────────────────────────────────────────
// ── 確認トークン ──────────────────────────────────────────────────────────
// 【補足】トークン形式は `<有効期限(ms)>.<HMAC-SHA256 署名(base64url)>`。署名対象は
// 「設定バージョン＋キー順に並べた項目の正規化 JSON＋有効期限」なので、validate 後に
// 設定や項目の内容が変わるとトークンが一致しなくなる。サーバー側に状態を持たない
// （ステートレス）確認の仕組み。

type TokenItems = ReadonlyArray<{ configKey: string; config: unknown }>;

function tokenSubject(version: string, items: TokenItems, expiresAt: number) {
  const canonicalItems = items
    .map((item) => ({ k: item.configKey, c: item.config }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return `${version}\n${canonicalJson(canonicalItems)}\n${expiresAt}`;
}

function sign(payload: string): string {
  return createHmac('sha256', CONFIRM_TOKEN_SECRET)
    .update(payload)
    .digest('base64url');
}

function issueConfirmToken(
  version: string,
  items: TokenItems,
  now: number,
): string {
  const expiresAt = now + CONFIRM_TOKEN_TTL_MS;
  return `${expiresAt}.${sign(tokenSubject(version, items, expiresAt))}`;
}

function verifyConfirmToken(
  token: string | undefined,
  version: string,
  items: TokenItems,
  now: number,
): void {
  if (!token) {
    throw new DaemonMcpError(
      'CONFIRM_REQUIRED',
      'Replacing an existing MCP server needs the confirm_token from validate.',
    );
  }
  // 【補足】timingSafeEqual は比較時間が内容に依存しない比較で、署名を 1 文字ずつ推測する
  // タイミング攻撃を防ぐ。長さが違うと例外になるため、先に長さを確認している。
  const [expiresAtText, signature] = token.split('.');
  const expiresAt = Number(expiresAtText);
  const expected = sign(tokenSubject(version, items, expiresAt));
  const matches =
    signature !== undefined &&
    signature.length === expected.length &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  if (!matches || !Number.isFinite(expiresAt) || now > expiresAt) {
    throw new DaemonMcpError(
      'CONFIRM_EXPIRED',
      'The confirm_token is expired or does not match these items; validate again.',
    );
  }
}
