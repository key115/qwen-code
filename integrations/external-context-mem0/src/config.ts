/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute, parse, relative, sep } from 'node:path';
import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import {
  ConfigurationError,
  parseAutoRecallInstanceConfig,
  parseDialect,
  parseInstanceConfig,
} from './schemas.js';
import type {
  AutoRecallRuntimeConfiguration,
  DialectV1,
  InstanceConfigV2,
  InstanceConfigV3,
  InstanceConfigBase,
  RuntimeConfiguration,
  ScopeLocation,
} from './types.js';

// 【補足】このファイルの役割: 検索用（v2 オンデマンド / v3 自動検索）設定の読み込みと、
// 書き込み・削除用の設定読み込み（write-config.ts / delete-config.ts）でも共有する検証ヘルパー群。
// 主な呼び出し元:
//   - main.ts → loadRuntimeConfiguration()（v2）
//   - auto-recall.ts → loadAutoRecallRuntimeConfiguration()（v3）
//   - request-engine.ts → buildSearchUrl()
// 設定の読み込み手順（loadConfiguration）:
//   1. 環境変数 QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG からインスタンスファイルの絶対パスを得る
//   2. インスタンスファイルを読み、JSON Schema（ajv）で形を検証
//   3. dialectPath のダイアレクトファイルを読み、同様に検証
//   4. URL・パス・GET/POST の整合性・scope の有無を意味的に検証
//   5. 最後に資格情報を環境変数から読む（設定がすべて正しいと分かってから秘密情報に触れる）

// 【補足】設定ファイルのパスを渡す環境変数名と、設定ファイルの最大サイズ（64 KiB）。
const CONFIG_ENV = 'QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG';
const MAX_CONFIG_BYTES = 64 * 1024;

// 【補足】オンデマンド検索（v2）用の実行時設定を読み込む。options.env はテスト用の差し替え口。
export async function loadRuntimeConfiguration(
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<RuntimeConfiguration> {
  const env = options.env ?? process.env;
  return loadConfiguration(env, parseInstanceConfig);
}

// 【補足】自動検索（v3）用の実行時設定を読み込む。通常の読み込みに加えて、repositoryRoot を
// realpath で正規化した値に差し替える（シンボリックリンク経由でも正しく配下判定できるように）。
// スプレッド構文 `{ ...runtime, instance: {...} }` で、元のオブジェクトを変更せずに一部だけ置き換えたコピーを作る。
export async function loadAutoRecallRuntimeConfiguration(
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<AutoRecallRuntimeConfiguration> {
  const env = options.env ?? process.env;
  const runtime = await loadConfiguration(env, parseAutoRecallInstanceConfig);
  const repositoryRoot = await resolveRepositoryRoot(
    runtime.instance.autoRecall.repositoryRoot,
  );
  return {
    ...runtime,
    instance: {
      ...runtime.instance,
      autoRecall: { repositoryRoot },
    },
  };
}

// 【補足】v2 / v3 共通の読み込み処理。ジェネリクス `<T extends ...>` で、渡したパーサー（parseInstance）に応じて
// 戻り値の instance の型が InstanceConfigV2 か InstanceConfigV3 に決まる（Java の境界付き型パラメータと同じ考え方）。
async function loadConfiguration<T extends InstanceConfigV2 | InstanceConfigV3>(
  env: NodeJS.ProcessEnv,
  parseInstance: (value: unknown) => T,
): Promise<{ instance: T; dialect: DialectV1; credential: string }> {
  const configPath = readRequiredEnvironment(env, CONFIG_ENV);
  if (!isAbsolute(configPath)) {
    throw new ConfigurationError(
      'Mem0 extension configuration path must be absolute.',
    );
  }

  const instance = parseInstance(await readConfigFile(configPath, 'instance'));
  if (!isAbsolute(instance.dialectPath)) {
    throw new ConfigurationError(
      'Mem0 extension dialect path must be absolute.',
    );
  }
  const dialect = parseDialect(
    await readConfigFile(instance.dialectPath, 'dialect'),
  );

  validateInstance(instance, dialect);
  return {
    instance,
    dialect,
    credential: readRequiredEnvironment(env, instance.credentialEnv),
  };
}

// 【補足】設定ファイルを安全に読んで JSON として返す。手順:
//   1. O_NONBLOCK 付きで open（FIFO などの特殊ファイルで open がブロックし続けるのを防ぐ）
//   2. 開いたファイルが通常ファイルか確認（stat ではなく開いたハンドルで確認するので、確認と読み込みの間に
//      ファイルを差し替えられる TOCTOU 問題を避けられる）
//   3. 上限 + 1 バイトのバッファに読み込む。上限を超えて読めたら「大きすぎる」と判定できる
//   4. JSON.parse
// エラーメッセージにはパスを含めず、kind（instance / dialect）だけを含める。
export async function readConfigFile(
  path: string,
  kind: 'instance' | 'dialect',
): Promise<unknown> {
  let source: Buffer;
  let file: FileHandle | undefined;
  try {
    // A blocked FIFO open can outlive even the Hook's explicit process exit.
    // ブロックした FIFO の open は、フックが明示的に process.exit() した後でさえ生き残ることがある。
    // 【補足】`constants.O_NONBLOCK ?? 0` は、O_NONBLOCK が定義されていない OS（Windows）では 0 を使う指定。
    file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!(await file.stat()).isFile()) throw new Error('Not a regular file.');
    source = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset < source.byteLength) {
      const { bytesRead } = await file.read(
        source,
        offset,
        source.byteLength - offset,
        null,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    source = source.subarray(0, offset);
  } catch {
    throw new ConfigurationError(
      `Mem0 extension ${kind} configuration is unavailable.`,
    );
  } finally {
    await file?.close().catch(() => undefined);
  }
  if (source.byteLength > MAX_CONFIG_BYTES) {
    throw new ConfigurationError(
      `Mem0 extension ${kind} configuration is invalid.`,
    );
  }
  try {
    return JSON.parse(source.toString('utf8')) as unknown;
  } catch {
    throw new ConfigurationError(
      `Mem0 extension ${kind} configuration is invalid.`,
    );
  }
}

// 【補足】JSON Schema だけでは表せない、インスタンスとダイアレクトの組み合わせの検証。
function validateInstance(
  instance: InstanceConfigV2 | InstanceConfigV3,
  dialect: DialectV1,
): void {
  validateEndpoint(instance);
  validateStaticPath(instance.endpoint.basePath, true);
  validateStaticPath(dialect.search.path, false);
  validateDialectSemantics(dialect);
  validateScope(instance, dialect);
}

// 【補足】endpoint.origin を検証する。ユーザー名/パスワード・クエリ・フラグメント・パス付きは拒否。
// HTTPS は常に許可、HTTP は allowInsecureHttp が true のときだけ許可（本体 external-context と違い、
// ループバックでも明示的な許可が必要）。write-config.ts / delete-config.ts からも使われる。
export function validateEndpoint(instance: InstanceConfigBase): void {
  let origin: URL;
  try {
    origin = new URL(instance.endpoint.origin);
  } catch {
    throw new ConfigurationError('Mem0 extension endpoint is invalid.');
  }
  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    (origin.pathname !== '' && origin.pathname !== '/')
  ) {
    throw new ConfigurationError('Mem0 extension endpoint is invalid.');
  }
  if (origin.protocol === 'https:') return;
  if (
    origin.protocol === 'http:' &&
    instance.endpoint.allowInsecureHttp === true
  ) {
    return;
  }
  throw new ConfigurationError('Mem0 extension endpoint is invalid.');
}

// 【補足】静的な URL パス（basePath やダイアレクトの API パス）を検証する。
// "/" 始まりで、"//"・?・#・バックスラッシュ・%・制御文字・"." / ".." セグメントを含まないこと。
// URL の正規化やエンコードで意図しないパスにアクセスするのを防ぐ。allowEmpty は空文字を許すか（basePath 用）。
export function validateStaticPath(path: string, allowEmpty: boolean): void {
  if (path === '' && allowEmpty) return;
  if (
    !path.startsWith('/') ||
    path.includes('//') ||
    path.includes('?') ||
    path.includes('#') ||
    path.includes('\\') ||
    path.includes('%') ||
    hasControlCharacter(path)
  ) {
    throw new ConfigurationError('Mem0 extension path is invalid.');
  }
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new ConfigurationError('Mem0 extension path is invalid.');
  }
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

// 【補足】GET の検索では本文を送らないため、query や scope の置き場所に json / json.filters を使えない。
function validateDialectSemantics(dialect: DialectV1): void {
  if (dialect.search.method !== 'GET') return;
  const locations = [
    dialect.search.queryLocation,
    dialect.search.userIdLocation,
    dialect.search.agentIdLocation,
    dialect.search.appIdLocation,
  ];
  if (locations.some((location) => location.startsWith('json'))) {
    throw new ConfigurationError('Mem0 extension dialect is invalid.');
  }
}

function validateScope(
  instance: InstanceConfigV2 | InstanceConfigV3,
  dialect: DialectV1,
): void {
  requireScopeValue(instance.scope.userId, dialect.search.userIdLocation);
  requireScopeValue(instance.scope.agentId, dialect.search.agentIdLocation);
  requireScopeValue(instance.scope.appId, dialect.search.appIdLocation);
}

// 【補足】repositoryRoot を検証・正規化する。絶対パスで、realpath 後に存在するディレクトリであり、
// ファイルシステムのルート（/ など）ではないこと。ルートを許すと「どこでも対象」になってしまうため拒否する。
export async function resolveRepositoryRoot(value: string): Promise<string> {
  if (!isAbsolute(value)) {
    throw new ConfigurationError('Mem0 extension repository root is invalid.');
  }
  try {
    const resolved = await realpath(value);
    if (
      !(await stat(resolved)).isDirectory() ||
      parse(resolved).root === resolved
    ) {
      throw new ConfigurationError(
        'Mem0 extension repository root is invalid.',
      );
    }
    return resolved;
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError('Mem0 extension repository root is invalid.');
  }
}

// 【補足】candidate（cwd など）が repositoryRoot と同じかその配下かを判定する。
// realpath でシンボリックリンクを解決してから path.relative で比較するので、リンク経由でリポジトリ外へ
// 抜ける（symlink escape）ケースも配下外と判定される。エラー時は false（安全側）。
export async function isWithinRepository(
  repositoryRoot: string,
  candidate: string,
): Promise<boolean> {
  if (!isAbsolute(candidate)) return false;
  try {
    const resolved = await realpath(candidate);
    if (!(await stat(resolved)).isDirectory()) return false;
    const pathFromRoot = relative(repositoryRoot, resolved);
    return (
      pathFromRoot === '' ||
      (!pathFromRoot.startsWith(`..${sep}`) &&
        pathFromRoot !== '..' &&
        !isAbsolute(pathFromRoot))
    );
  } catch {
    return false;
  }
}

// 【補足】scope の値と置き場所の整合性を確認する。
// 「location が omit」と「値が無い」が一致していれば OK（omit なら値は不要、omit 以外なら値が必須）。
// 例: userIdLocation が 'json.filters' なのに scope.userId が無い → エラー。
export function requireScopeValue(
  value: string | undefined,
  location: ScopeLocation,
): void {
  if ((location === 'omit') === (value === undefined)) return;
  throw new ConfigurationError('Mem0 extension scope is invalid.');
}

// 【補足】必須の環境変数を読む。未設定・空白のみ・`${NAME}` のまま（展開されていないプレースホルダー）を拒否。
// 値自体は trim せずにそのまま返す。エラーメッセージは変数名を含まない固定文言。
export function readRequiredEnvironment(
  env: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = env[name];
  const trimmed = value?.trim();
  if (!value || !trimmed || trimmed === '${' + name + '}') {
    throw new ConfigurationError(
      'Mem0 extension instance configuration is unavailable.',
    );
  }
  return value;
}

// 【補足】検索 API の URL を組み立てる: origin + basePath（末尾 / を除去）+ ダイアレクトの search.path。
// 例: "https://memory.example.com" + "/api" + "/memories/search" → https://memory.example.com/api/memories/search
export function buildSearchUrl(
  instance: InstanceConfigV2 | InstanceConfigV3,
  dialect: DialectV1,
): URL {
  const url = new URL(instance.endpoint.origin);
  const basePath = instance.endpoint.basePath.replace(/\/$/u, '');
  url.pathname = `${basePath}${dialect.search.path}`;
  return url;
}
