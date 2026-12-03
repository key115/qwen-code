/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 任意の「エラーらしき値」からユーザーに表示できるメッセージ文字列を作る getErrorMessage() を提供する。
// - JS の catch で受け取る値は Error とは限らない（文字列や、JSON-RPC のエラーオブジェクト
//   { code, message, data: { details } } など何でも throw できる）ため、形ごとに読み分ける。
//   Java のように必ず Throwable が来るわけではない点に注意。
// - 呼び出し元: packages/vscode-ide-companion/src/services/qwenAgentManager.ts、qwenConnectionHandler.ts、
//   acpFileHandler.ts、webview/providers/WebViewProvider.ts など。
//
// 判定順:
// 1. Error インスタンスで message があれば、それ
// 2. 空でない文字列なら、それ自体
// 3. オブジェクトなら message と data.details を "message: details" の形で結合したもの
// 4. 3 が無ければ、ネストした error の message と data.details
// 5. それでも無ければ JSON 文字列化したもの（循環参照などで失敗したら fallback）
// 6. どれにも当たらなければ fallback（既定 'Unknown error'）
export function getErrorMessage(
  error: unknown,
  fallback = 'Unknown error',
): string {
  // 【補足】message と details が両方あり、かつ異なれば "message: details" に結合する（同じなら重複させない）。
  const combineMessageAndDetails = (
    message: string | null,
    detailsMessage: string | null,
  ): string | null => {
    if (message && detailsMessage) {
      return message === detailsMessage
        ? message
        : `${message}: ${detailsMessage}`;
    }
    return message ?? detailsMessage;
  };

  // 【補足】JSON-RPC エラーの data 部分から詳細メッセージを取り出す。
  // data が文字列ならそのまま、data.details が文字列ならそれ、オブジェクトなら details.message か JSON 文字列。
  const extractDetailsMessage = (value: unknown): string | null => {
    if (typeof value === 'string' && value) {
      return value;
    }

    if (typeof value !== 'object' || value === null) {
      return null;
    }

    const record = value as Record<string, unknown>;
    const details = record['details'];
    if (typeof details === 'string' && details) {
      return details;
    }
    if (typeof details === 'object' && details !== null) {
      const detailsRecord = details as Record<string, unknown>;
      if (
        typeof detailsRecord['message'] === 'string' &&
        detailsRecord['message']
      ) {
        return detailsRecord['message'];
      }
      try {
        return JSON.stringify(details);
      } catch {
        return null;
      }
    }
    return null;
  };

  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const topLevelMessage =
      typeof record['message'] === 'string' && record['message']
        ? record['message']
        : null;
    const topLevelDetailsMessage = extractDetailsMessage(record['data']);
    const combinedTopLevelMessage = combineMessageAndDetails(
      topLevelMessage,
      topLevelDetailsMessage,
    );
    if (combinedTopLevelMessage) {
      return combinedTopLevelMessage;
    }
    const nested = record['error'];
    if (typeof nested === 'object' && nested !== null) {
      const nestedRecord = nested as Record<string, unknown>;
      const nestedMessage =
        typeof nestedRecord['message'] === 'string' && nestedRecord['message']
          ? nestedRecord['message']
          : null;
      const nestedDetailsMessage = extractDetailsMessage(nestedRecord['data']);
      const combinedNestedMessage = combineMessageAndDetails(
        nestedMessage,
        nestedDetailsMessage,
      );
      if (combinedNestedMessage) {
        return combinedNestedMessage;
      }
    }
    try {
      return JSON.stringify(error);
    } catch {
      return fallback;
    }
  }
  return fallback;
}
