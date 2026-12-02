/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッション専用の「モデル接続設定」（プロトコル・モデル名・
// ベース URL・API キー・生成パラメータ）を、セッションストアから取得した JSON から厳格に検証して
// core の ContentGeneratorConfig 形式に変換する。設定はダイジェスト（sha256:...）で識別され、
// 取得した内容が期待したダイジェストの封筒（envelope）に入っていることも確認する。
// 主な呼び出し元: hosted-harness-session/session-open.ts（modelConfig リーダー関数の中で
// parseHostedModelConfig() を呼ぶ、parseHostedModelConfigDigest() で定義を検証）、
// hosted-side-query.ts（parseHostedModelConfig()）、hosted-harness-session/workspace-restore.ts
// （parseHostedModelConfigDigest()）。HostedModelConfigReader 型は
// hosted-hook-model.ts / hosted-workflow-turn.ts / session-state.ts で使われる。
// 【補足】検証に失敗した場合は理由を区別せずすべて HostedModelUnavailableError にする
// （API キーなど機微な設定の内容をエラーメッセージから漏らさないため【推測】）。
import {
  AuthType,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';

// 【補足】`&` は交差型（intersection type）。ContentGeneratorConfig の全プロパティに加えて、
// authType/apiKey/baseUrl を必須（optional でない）にした型になる。
export type HostedModelConfig = ContentGeneratorConfig & {
  authType: AuthType;
  apiKey: string;
  baseUrl: string;
};
// 【補足】モデル設定を非同期に読み出す関数の型。kind='legacy-close' は旧来の close 経路から
// 呼ぶ場合の区別に使われる（hosted-harness-session/lifecycle-routes.ts 参照）。
export type HostedModelConfigReader = (
  kind?: 'legacy-close',
) => Promise<HostedModelConfig>;

// 【補足】セッション定義に保存された modelConfigDigest を検証する。未指定なら undefined、
// 'sha256:' + 16 進 64 桁の形式でなければ例外。
export function parseHostedModelConfigDigest(
  value: unknown,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value)) {
    throw new HostedModelUnavailableError();
  }
  return value;
}

// 【補足】ストアから取得した { digest, config } 形式の封筒を検証して HostedModelConfig を返す。
// 検証内容:
// 1. 封筒のキーがちょうど 2 つで、digest が期待値と一致する
// 2. config のキーが許可リスト内、JSON 全体が 8KB 以下、protocol が対応する 4 種のいずれか
// 3. 文字列項目は空でなく、バイト長上限内で、制御文字（\p{Cc}）を含まない
// 4. base_url は http/https で、ユーザー名・パスワード・クエリ・フラグメントを含まない
//    （URL に資格情報を埋め込ませない、余計なパラメータを付けさせない）
// 5. generation_config は既知のサンプリングパラメータのみで、それぞれ型と値域が正しい
export function parseHostedModelConfig(
  value: unknown,
  expectedDigest: string,
): HostedModelConfig {
  const object = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HostedModelUnavailableError();
    }
    return value as Record<string, unknown>;
  };
  const envelope = object(value);
  if (
    Object.keys(envelope).length !== 2 ||
    envelope['digest'] !== expectedDigest
  ) {
    throw new HostedModelUnavailableError();
  }
  const config = object(envelope['config']);
  const fields = [
    'protocol',
    'model',
    'base_url',
    'api_key',
    'generation_config',
  ];
  if (
    Object.keys(config).some((key) => !fields.includes(key)) ||
    Buffer.byteLength(JSON.stringify(config)) > 8192 ||
    ![
      AuthType.USE_OPENAI,
      AuthType.USE_OPENAI_RESPONSES,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
    ].includes(config['protocol'] as AuthType)
  ) {
    throw new HostedModelUnavailableError();
  }
  const text = (key: string, bytes: number): string => {
    const value = config[key];
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      Buffer.byteLength(value) > bytes ||
      /[\p{Cc}]/u.test(value)
    ) {
      throw new HostedModelUnavailableError();
    }
    return value;
  };
  const baseUrl = text('base_url', 2048);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HostedModelUnavailableError();
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new HostedModelUnavailableError();
  }
  const samplingParams: Record<string, number> = {};
  if (config['generation_config'] !== undefined) {
    const generation = object(config['generation_config']);
    for (const [key, value] of Object.entries(generation)) {
      const integer = ['top_k', 'max_tokens', 'seed'].includes(key);
      if (
        ![
          'temperature',
          'top_p',
          'top_k',
          'max_tokens',
          'presence_penalty',
          'frequency_penalty',
          'seed',
        ].includes(key) ||
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        (integer &&
          (!Number.isInteger(value) ||
            value < (key === 'seed' ? -2147483648 : 1) ||
            value > 2147483647)) ||
        (key === 'temperature' && (value < 0 || value > 2)) ||
        (key === 'top_p' && (value < 0 || value > 1)) ||
        (key.endsWith('_penalty') && (value < -2 || value > 2))
      ) {
        throw new HostedModelUnavailableError();
      }
      samplingParams[key] = value;
    }
  }
  return {
    authType: config['protocol'] as AuthType,
    // The Gemini SDK otherwise inherits the host's Vertex/Enterprise mode.
    // 【補足】（上の行の訳）こうしないと Gemini SDK がホスト側の Vertex/Enterprise モードを引き継いでしまう。
    ...(config['protocol'] === AuthType.USE_GEMINI ? { vertexai: false } : {}),
    model: text('model', 512),
    apiKey: text('api_key', 4096),
    baseUrl,
    ...(config['generation_config'] !== undefined ? { samplingParams } : {}),
  };
}
