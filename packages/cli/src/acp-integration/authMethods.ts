/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）クライアント（IDE 拡張など）に提示する
// 認証方法（AuthMethod）の一覧を組み立てる。現状は「OpenAI 互換 API キー（OPENAI_API_KEY）」の 1 種類のみ。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts と session-model-persistence.ts で、
// RequestError.authRequired（認証が必要なエラー）を返す際に pickAuthMethodsForAuthRequired() で
// 認証方法の候補を添える。
import { AuthType } from '@qwen-code/qwen-code-core';
import type { AuthMethod } from '@agentclientprotocol/sdk';

// 【補足】ACP の AuthMethod 配列を返す。`_meta` は ACP 仕様上の拡張用フィールドで、
// type: 'terminal' と args は「ターミナルで `--auth-type=openai` を付けて CLI を起動すれば認証できる」
// ことをクライアントに伝えるためのヒント。【推測】クライアント側がこの情報で起動コマンドを組み立てる。
export function buildAuthMethods(): AuthMethod[] {
  return [
    {
      id: AuthType.USE_OPENAI,
      name: 'Use OpenAI API key',
      description: 'Requires setting the `OPENAI_API_KEY` environment variable',
      _meta: {
        type: 'terminal',
        args: ['--auth-type=openai'],
      },
    },
  ];
}

// 【補足】認証要求エラーに添える認証方法を選ぶ。selectedType（現在選択中の認証種別）が
// 一覧に一致すればそれだけを返し、一致しなければ（または未指定なら）全候補を返す。
// `AuthType | string` は列挙型の値か任意の文字列を受け付けるユニオン型。
export function pickAuthMethodsForAuthRequired(
  selectedType?: AuthType | string,
): AuthMethod[] {
  const authMethods = buildAuthMethods();
  if (selectedType) {
    const matched = authMethods.filter((method) => method.id === selectedType);
    return matched.length ? matched : authMethods;
  }

  return authMethods;
}
