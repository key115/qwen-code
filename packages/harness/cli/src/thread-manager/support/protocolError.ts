/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * control_response 错误体归一，与 wire 请求体的字段判别。
 *
 * 会话链与 sdk 接入层共用这一份（sdk 可以 import thread-manager，反过来不行）。
 * 同一失败在不同入口给出的 `code` 必须一致，SDK 侧按 `code` 分支。
 * 本文件的契约由 `protocolError.test.ts` 的黄金用例钉住。
 *
 * 日本語
 * control_response のエラー本体の正規化と、wire（通信路上の）リクエスト本体のフィールド判定。
 *
 * セッション処理チェーンと SDK 接続層の双方がこの 1 つを共有する（sdk 側は thread-manager を
 * import できるが、逆はできない）。同じ失敗に対しては入口が違っても同じ `code` を返さなければ
 * ならず、SDK 側は `code` で分岐する。本ファイルの契約は `protocolError.test.ts` の
 * ゴールデンテストで固定されている。
 *
 * 【補足】このファイルの役割: 主な呼び出し元は
 * - packages/harness/cli/src/headless/permission.ts（normalizeProtocolError）
 * - thread-session/handlers/configurationHandlers.ts（normalizeProtocolError）
 * - thread-session/threadSession.ts、handlers/metaHandlers.ts、host/sessionHostMcpServers.ts（isStringProp）
 * control_response は SDK ⇔ CLI 間の制御プロトコル（control_request への応答）のメッセージ。
 */

/**
 * 把异常归一成 control_response 错误体 `{error, code?}`。`code` 有两个来源：异常对象
 * 自己的 `code` 属性，以及消息文本里的 `some_code: 正文` 前缀；命中前缀时正文会被剥掉
 * 前缀，SDK 侧按 `code` 分支、按 `error` 展示。
 *
 * 日本語
 * 例外を control_response のエラー本体 `{error, code?}` に正規化する。`code` の出どころは
 * 2 つ: 例外オブジェクト自身の `code` プロパティと、メッセージ文字列先頭の
 * `some_code: 本文` という接頭辞。接頭辞に一致した場合は本文から接頭辞を取り除く。
 * SDK 側は `code` で分岐し、`error` を表示に使う。
 *
 * 【補足】処理手順:
 * 1. Error ならその message、それ以外は String() で文字列化する。
 * 2. `code` プロパティが空でない文字列ならそれを優先候補にする。
 * 3. メッセージが `小文字_識別子: 本文` 形式なら、プロパティ由来 code が無いか接頭辞と同じ
 *    場合に限り本文だけを残す（プロパティ由来と接頭辞が食い違う場合は元メッセージを保持）。
 * 例: new Error('model_not_found: no such model') → { error: 'no such model', code: 'model_not_found' }
 * 戻り値型 `code?: string` は省略可能プロパティ（Java の Optional に近いが、キー自体が無い形）。
 */
export function normalizeProtocolError(error: unknown): {
  error: string;
  code?: string;
} {
  let message = error instanceof Error ? error.message : String(error);
  const rawCode =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  const codeFromProperty =
    typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : undefined;
  const prefixedCodeMatch = /^([a-z][a-z0-9_]*):\s*(.*)$/.exec(message);

  if (prefixedCodeMatch) {
    const code = codeFromProperty ?? prefixedCodeMatch[1];
    if (!codeFromProperty || codeFromProperty === prefixedCodeMatch[1]) {
      message = prefixedCodeMatch[2] || message;
    }
    return { error: message, code };
  }

  return codeFromProperty
    ? { error: message, code: codeFromProperty }
    : { error: message };
}

/**
 * wire 请求体的字符串字段判别：`key in obj` 保证「显式传了空串」不被当成缺失。
 * （wire リクエスト本体の文字列フィールド判定。`key in obj` により「明示的に空文字列を渡した」場合を欠落扱いしない。）
 * 【補足】戻り値型 `obj is ...` は TypeScript の型ガード（type predicate）。true を返した分岐では
 * コンパイラが `obj[key]` を string 型として扱えるようになる（Java の instanceof パターンに近い）。
 */
export function isStringProp<K extends string>(
  obj: Record<string, unknown>,
  key: K,
): obj is Record<string, unknown> & Record<K, string> {
  const val = obj[key];
  return key in obj && typeof val === 'string';
}
