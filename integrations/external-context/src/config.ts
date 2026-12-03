/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse } from 'node:path';
import { z } from 'zod';
import { getMem0Preset, isValidMem0Scope } from './mem0-presets.js';
import type {
  ExternalContextConfig,
  GenericHttpProviderConfig,
  Mem0CompatibleProviderConfig,
  Mem0ProviderConfig,
} from './types.js';
import { MEM0_PRESET_IDS } from './types.js';

// 【補足】このファイルの役割: 外部コンテキスト設定（JSON）の読み込み・検証・解決を行う。
// - loadConfig(): 環境変数 QWEN_EXTERNAL_CONTEXT_CONFIG が指す設定ファイルを読む
//   （mcp.ts の runMcp()、auto-recall.ts の runAutoRecall() から呼ばれる）
// - resolveConfig(): パース済み JSON を zod で検証し、資格情報を環境変数から読み込んで
//   types.ts の ExternalContextConfig に変換する（bundled-mem0.ts からも直接呼ばれる）
// - ConfigurationError: 「利用者に見せてよい」設定エラー。main.ts 等はこのメッセージだけを表示する。
// zod はスキーマ定義から検証と型推論を同時に行うライブラリ（Java の Bean Validation に近い）。

// 【補足】設定ファイルサイズの上限（64 KiB）と、環境変数名として妥当な文字列の正規表現。
const MAX_CONFIG_BYTES = 64 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// 【補足】プロバイダー設定のスキーマ。discriminatedUnion('type', ...) は type フィールドの値で
// どのオブジェクト定義を使うかを切り替える。`.strict()` は未知のキーをエラーにする
// （タイプミスや想定外の設定を黙って無視しないため）。
// ここでは資格情報そのものは受け取らず、「環境変数名（*Env）」だけを受け取る。
const providerSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('mem0-platform-v3'),
      apiKeyEnv: z.string().regex(ENV_NAME),
      appId: z.string().trim().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal('mem0'),
      preset: z.enum(MEM0_PRESET_IDS),
      endpoint: z
        .object({
          origin: z.string().url(),
          basePath: z.string().default(''),
          allowInsecureHttp: z.boolean().optional(),
        })
        .strict(),
      credentialEnv: z.string().regex(ENV_NAME),
      scope: z
        .object({
          userId: z.string().trim().min(1).max(256).optional(),
          agentId: z.string().trim().min(1).max(256).optional(),
          appId: z.string().trim().min(1).max(256).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('generic-http-search-v1'),
      baseUrl: z.string().url(),
      tokenEnv: z.string().regex(ENV_NAME),
    })
    .strict(),
]);

// 【補足】設定全体のスキーマ。version で 1（MCP オンデマンド検索）と 2（自動検索フック）を切り替える。
// `.default(5000)` は値が無いときの既定値。timeoutMs の上限は 30 秒、自動検索は 5 秒。
const configSchema = z.discriminatedUnion('version', [
  z
    .object({
      version: z.literal(1),
      timeoutMs: z.number().int().min(1).max(30_000).default(5000),
      provider: providerSchema,
      write: z
        .object({
          enabled: z.literal(true),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      version: z.literal(2),
      // Retained for compatibility with existing v2 configuration files. The
      // auto-recall Hook uses autoRecall.timeoutMs, and the MCP rejects v2.
      //
      // 日本語
      // 既存の v2 設定ファイルとの互換性のために残しているフィールド。
      // 自動検索（auto-recall）フックは autoRecall.timeoutMs を使い、MCP サーバーは v2 を拒否するため、
      // 実際にはこの値はどこでも使われない。
      timeoutMs: z.number().int().min(1).max(30_000).default(5000),
      autoRecall: z
        .object({
          repositoryRoot: z.string().min(1),
          timeoutMs: z.number().int().min(1).max(5000).default(1500),
        })
        .strict(),
      provider: providerSchema,
    })
    .strict(),
]);

// 【補足】設定不備を表す例外。メッセージには秘密情報を含めない前提で、そのまま stderr に表示される
// （main.ts / bundled-mem0.ts）。それ以外の例外は汎用メッセージに置き換えられる。
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

// 【補足】設定ファイルを読み込んで解決済み設定を返す。手順:
//   1. QWEN_EXTERNAL_CONTEXT_CONFIG を読む。Object.hasOwn で「自前のプロパティ」だけを見て、
//      プロトタイプ経由の値を拾わないようにしている。相対パスは cwd 依存になるので拒否
//   2. stat で通常ファイルかつ 64 KiB 以下であることを確認してから読み込む
//   3. JSON.parse → resolveConfig()
// どの段階の失敗も、パスや中身を含まない固定メッセージの ConfigurationError にする。
// env を引数で受け取るのはテストで環境変数を差し替えるため（既定値は process.env）。
export async function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExternalContextConfig> {
  const configPath = Object.hasOwn(env, 'QWEN_EXTERNAL_CONTEXT_CONFIG')
    ? env['QWEN_EXTERNAL_CONTEXT_CONFIG']
    : undefined;
  if (!configPath || !isAbsolute(configPath)) {
    throw new ConfigurationError(
      'QWEN_EXTERNAL_CONTEXT_CONFIG must name an absolute file path.',
    );
  }

  let source: string;
  try {
    const fileStat = await stat(configPath);
    if (!fileStat.isFile() || fileStat.size > MAX_CONFIG_BYTES) {
      throw new ConfigurationError(
        'External context config is not a valid file.',
      );
    }
    source = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError('External context config could not be read.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new ConfigurationError('External context config is not valid JSON.');
  }

  return resolveConfig(parsed, env);
}

// 【補足】パース済み JSON（unknown 型 = 何が入っているか分からない値）を検証・解決する。手順:
//   1. zod の safeParse で検証（例外ではなく success フラグで結果を返す）
//   2. Mem0 互換設定なら、プリセットごとの scope 必須/禁止ルールを確認
//   3. version 1 で write が有効な場合、書き込み API を持つ Mem0 プロバイダーか確認
//      （generic-http や書き込み未対応プリセットで write を指定すると設定エラー）
//   4. resolveProvider() で資格情報を環境変数から読み込む
//   5. version 2 なら repositoryRoot を realpath で正規化する
// 戻り値の write は、元の設定に無ければプロパティ自体を付けない（スプレッド `...{}` で条件付き追加）。
export async function resolveConfig(
  parsed: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExternalContextConfig> {
  const result = configSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigurationError('External context config is invalid.');
  }

  if (
    result.data.provider.type === 'mem0' &&
    !isValidMem0Scope(result.data.provider)
  ) {
    throw new ConfigurationError('External context Mem0 scope is invalid.');
  }

  if (result.data.version === 1) {
    if (
      result.data.write !== undefined &&
      result.data.provider.type !== 'mem0-platform-v3' &&
      (result.data.provider.type !== 'mem0' ||
        getMem0Preset(result.data.provider.preset).write === undefined)
    ) {
      throw new ConfigurationError(
        'External context memory writes require a Mem0 provider.',
      );
    }
    const provider = resolveProvider(result.data.provider, env);
    return {
      version: 1,
      timeoutMs: result.data.timeoutMs,
      provider,
      ...(result.data.write === undefined ? {} : { write: result.data.write }),
    };
  }

  const provider = resolveProvider(result.data.provider, env);
  return {
    version: 2,
    timeoutMs: result.data.timeoutMs,
    autoRecall: {
      repositoryRoot: await resolveRepositoryRoot(
        result.data.autoRecall.repositoryRoot,
      ),
      timeoutMs: result.data.autoRecall.timeoutMs,
    },
    provider,
  };
}

// 【補足】検証済みのプロバイダー設定に、環境変数から読んだ資格情報を足して返す。
// `z.infer<typeof providerSchema>` は zod スキーマから TypeScript の型を推論する書き方。
// switch は type ごとに分岐し、TypeScript が各 case 内で provider の型を自動的に絞り込む（narrowing）。
function resolveProvider(
  provider: z.infer<typeof providerSchema>,
  env: NodeJS.ProcessEnv,
):
  | Mem0ProviderConfig
  | Mem0CompatibleProviderConfig
  | GenericHttpProviderConfig {
  switch (provider.type) {
    case 'mem0-platform-v3': {
      const apiKey = readCredential(env, provider.apiKeyEnv);
      return { ...provider, apiKey };
    }
    case 'mem0': {
      const credential = readCredential(env, provider.credentialEnv);
      return { ...provider, credential };
    }
    case 'generic-http-search-v1': {
      const token = readCredential(env, provider.tokenEnv);
      return { ...provider, token };
    }
    // no default
    // default 節は置かない（全 type を網羅していれば型チェックが通り、新しい type を追加して
    // case を書き忘れると戻り値の型エラーで気付ける）
  }
}

// 【補足】自動検索の対象リポジトリのルートを検証・正規化する。
// realpath でシンボリックリンクを解決し、ディレクトリであること・ファイルシステムのルート（/ や C:\）
// ではないことを確認する。ルートを許すと「どのディレクトリでも自動検索する」設定になってしまうため。
async function resolveRepositoryRoot(value: string): Promise<string> {
  if (!isAbsolute(value)) {
    throw new ConfigurationError(
      'External context repository root is invalid.',
    );
  }

  try {
    const resolved = await realpath(value);
    const rootStat = await stat(resolved);
    if (!rootStat.isDirectory() || isFilesystemRoot(resolved)) {
      throw new ConfigurationError(
        'External context repository root is invalid.',
      );
    }
    return resolved;
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError(
      'External context repository root is invalid.',
    );
  }
}

function isFilesystemRoot(value: string): boolean {
  return parse(value).root === value;
}

// 【補足】環境変数 name から資格情報を読む。未設定・空文字に加え、`${NAME}` という文字列そのものも拒否する。
// 後者は、設定ファイル側の変数展開が行われずにプレースホルダーがそのまま渡ってきたケースを検出するため
// （そのまま送ると誤った資格情報で外部サービスへアクセスしてしまう）。
function readCredential(env: NodeJS.ProcessEnv, name: string): string {
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '${' + name + '}'
  ) {
    throw new ConfigurationError(
      'Configured external context credential is unavailable.',
    );
  }
  return value;
}
