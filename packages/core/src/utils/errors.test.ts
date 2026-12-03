/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { APIUserAbortError as AnthropicAPIUserAbortError } from '@anthropic-ai/sdk';
import { APIConnectionError, APIUserAbortError } from 'openai';
import {
  getErrorMessage,
  getModuleNotFoundError,
  isAbortError,
  isNodeError,
  wrapLazyModuleLoadError,
} from './errors.js';

// 【補足】このファイルの役割: errors.ts のエラー処理ユーティリティの単体テスト。
// - getErrorMessage: 任意の値（Error・プレーンオブジェクト・文字列等）から表示用メッセージを作る。
//   `cause`（原因エラー）の連鎖を辿り、ECONNREFUSED などの根本原因をメッセージに付け足し、1000 文字で切り詰める。
//   LLM API 接続失敗時に「Connection error.」だけでなく原因が分かるようにするためのもの。
// - isAbortError: ユーザーによる中断（Esc キャンセル等）を判定する。中断はリトライ対象外として扱われるため、
//   接続エラーなどを誤って中断と判定しないことが重要。
// - isNodeError / getModuleNotFoundError / wrapLazyModuleLoadError: Node.js の code 付きエラーや、
//   バックグラウンド更新後に遅延 import したモジュールが見つからない場合の判定・ラップ
//   （packages/core/src/core/contentGenerator.ts や tools/mcp-client.ts で使用）。
// 【補足】JavaScript の Error は ES2022 から `new Error(msg, { cause })` で原因エラーを保持できる
// （Java の Throwable の cause に相当）。

/** An Error with a Node-style `code`, like undici's syscall errors. （undici のシステムコールエラーのような、Node 形式の `code` を持つ Error。） */
const coded = (message: string, code: string) =>
  Object.assign(new Error(message), { code });

/** An Error whose `name` is overridden, like DOMException-style errors. （DOMException 形式のエラーのように `name` を上書きした Error。） */
const named = (message: string, name: string) =>
  Object.assign(new Error(message), { name });

/** OpenAI's `Connection error.` wrapping undici's `fetch failed` over `cause`. （undici の `fetch failed` を `cause` で包んだ、OpenAI SDK の `Connection error.` を再現する。） */
const connectionError = (cause: unknown) =>
  new Error('Connection error.', {
    cause: new TypeError('fetch failed', { cause }),
  });

// 【補足】getErrorMessage が cause の連鎖を辿って根本原因を表示する挙動のテスト群。
// 形式は「外側メッセージ (cause: 原因)」。AggregateError（複数エラーの集合）、空メッセージで code だけの原因、
// 循環した cause、外側と同一メッセージの原因（重複表示しない）、プレーンオブジェクトのエラー
// （JSON-RPC 形式の { code, message } など）、JSON 化できない循環オブジェクトなどの境界を確認する。
describe('getErrorMessage cause unwrapping', () => {
  it('returns the plain message when there is no cause', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
  });

  it.each([
    ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:29900'],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND nonexistent.example'],
  ])(
    'surfaces %s from the real OpenAI and undici error chain',
    (code, message) => {
      const err = connectionError(coded(message, code));
      expect(getErrorMessage(err)).toContain(code);
    },
  );

  it('surfaces coded causes from an undici AggregateError', () => {
    const refused = new TypeError('fetch failed', {
      cause: coded('connect ECONNREFUSED ::1:29900', 'ECONNREFUSED'),
    });
    const timedOut = new TypeError('fetch failed', {
      cause: coded('connect ETIMEDOUT 127.0.0.1:29900', 'ETIMEDOUT'),
    });
    const aggregate = new AggregateError([refused, timedOut]);

    const msg = getErrorMessage(connectionError(aggregate));
    expect(msg).toContain('ECONNREFUSED');
    expect(msg).toContain('ETIMEDOUT');
  });

  it('surfaces a single Error cause that has a code but empty message', () => {
    const cause = coded('', 'ECONNREFUSED');
    const err = new TypeError('fetch failed', { cause });
    expect(getErrorMessage(err)).toBe('fetch failed (cause: ECONNREFUSED)');
  });

  it('does not loop on a cyclic cause chain', () => {
    const cause = new TypeError('fetch failed');
    Object.defineProperty(cause, 'cause', { value: cause });

    expect(getErrorMessage(new Error('Connection error.', { cause }))).toBe(
      'Connection error. (cause: fetch failed)',
    );
  });

  it('keeps the existing behavior for a cause with a meaningful message', () => {
    const err = new Error('outer', { cause: new Error('inner detail') });
    expect(getErrorMessage(err)).toBe('outer (cause: inner detail)');
  });

  it('bounds Error messages that include long cause details', () => {
    const expectedPrefix = 'outer (cause: ';
    const err = new Error('outer', {
      cause: { message: 'x'.repeat(2000) },
    });
    const message = getErrorMessage(err);

    expect(message).toBe(
      `${expectedPrefix}${'x'.repeat(1000 - expectedPrefix.length - 3)}...`,
    );
    expect(message.length).toBe(1000);
  });

  it('does not append a redundant cause equal to the message', () => {
    const err = new Error('same', { cause: new Error('same') });
    expect(getErrorMessage(err)).toBe('same');
  });

  it('uses the message from plain error-like objects', () => {
    expect(
      getErrorMessage({
        code: -32603,
        message: 'path escapes workspace: /root/.qwen/skills/example.md',
        data: { errorKind: 'path_outside_workspace' },
      }),
    ).toBe('path escapes workspace: /root/.qwen/skills/example.md');
  });

  it('surfaces cause details from plain error-like objects', () => {
    expect(
      getErrorMessage({
        message: 'fetch failed',
        cause: { code: 'ECONNREFUSED' },
      }),
    ).toBe('fetch failed (cause: ECONNREFUSED)');
  });

  it('surfaces message and numeric code from plain object causes', () => {
    expect(
      getErrorMessage({
        message: 'fetch failed',
        cause: { code: -32603, message: 'connection refused' },
      }),
    ).toBe('fetch failed (cause: -32603: connection refused)');
  });

  it('surfaces message-only plain object causes', () => {
    expect(
      getErrorMessage({
        message: 'fetch failed',
        cause: { message: 'connection refused' },
      }),
    ).toBe('fetch failed (cause: connection refused)');
  });

  it('bounds long messages from plain error-like objects', () => {
    const message = getErrorMessage({ message: 'x'.repeat(2000) });

    expect(message).toBe(`${'x'.repeat(997)}...`);
  });

  it('stringifies plain objects without a message', () => {
    expect(getErrorMessage({ code: -32603 })).toBe('{"code":-32603}');
  });

  it('bounds stringified plain objects without a message', () => {
    const message = getErrorMessage({ detail: 'x'.repeat(2000) });

    expect(message.length).toBeLessThanOrEqual(1000);
    expect(message).toContain('"detail"');
  });

  it('uses plain object code when JSON stringification fails', () => {
    const circular: Record<string, unknown> = { code: -32603 };
    circular['self'] = circular;

    expect(getErrorMessage(circular)).toBe('-32603');
  });

  it('uses String formatting when circular plain objects have no error details', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(getErrorMessage(circular)).toBe('[object Object]');
  });

  it('uses String formatting for arrays', () => {
    expect(getErrorMessage([1, 2, 3])).toBe('1,2,3');
  });

  it('uses String formatting for null and undefined', () => {
    expect(getErrorMessage(null)).toBe('null');
    expect(getErrorMessage(undefined)).toBe('undefined');
  });
});

// 【補足】isAbortError は次のいずれかで「中断」と判定する: name が 'AbortError'、code が 'ABORT_ERR'、
// または OpenAI / Anthropic SDK の APIUserAbortError。それ以外（タイムアウト・接続エラー等）は false。
describe('isAbortError', () => {
  it('should return true for DOMException-style AbortError', () => {
    const abortError = named('The operation was aborted', 'AbortError');
    expect(isAbortError(abortError)).toBe(true);
  });

  it('should return true for custom AbortError class', () => {
    class AbortError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'AbortError';
      }
    }

    const error = new AbortError('Custom abort error');
    expect(isAbortError(error)).toBe(true);
  });

  it('should return true for Node.js abort error (ABORT_ERR code)', () => {
    expect(isAbortError(coded('Request aborted', 'ABORT_ERR'))).toBe(true);
  });

  it.each([
    ['regular errors', new Error('Regular error')],
    ['null', null],
    ['undefined', undefined],
  ])('should return false for %s', (_label, value) => {
    expect(isAbortError(value)).toBe(false);
  });

  it('should return false for non-object values', () => {
    expect(isAbortError('string error')).toBe(false);
    expect(isAbortError(123)).toBe(false);
    expect(isAbortError(true)).toBe(false);
  });

  it('should return false for errors with different names', () => {
    const timeoutError = named('Request timed out', 'TimeoutError');
    expect(isAbortError(timeoutError)).toBe(false);
  });

  it('should return false for errors with other error codes', () => {
    expect(isAbortError(coded('Network error', 'ECONNREFUSED'))).toBe(false);
  });

  // Both SDK cases assert the requirement (the name-based branch can't match)
  // rather than the SDK-internal `.name === 'Error'`, which would break if
  // OpenAI/Anthropic ever set a name without changing the correct behavior.
  //
  // 日本語
  // 2 つの SDK のケースはどちらも、SDK 内部の `.name === 'Error'` という実装詳細ではなく
  // 「要件」（name に基づく分岐では一致しえないこと）を検証している。前者を検証すると、
  // OpenAI/Anthropic が将来 name を設定した場合に、正しい挙動は変わらないのにテストが壊れてしまうため。
  it('should return true for the OpenAI SDK APIUserAbortError (user cancel)', () => {
    // The OpenAI SDK is the request path for auth_type=openai; a user cancel
    // surfaces as APIUserAbortError. It does not set `.name` (stays 'Error')
    // and has no ABORT_ERR code, so the checks above miss it.
    //
    // 日本語
    // auth_type=openai のときリクエストは OpenAI SDK を通り、ユーザーのキャンセルは
    // APIUserAbortError として現れる。このクラスは `.name` を設定せず（'Error' のまま）、
    // ABORT_ERR コードも持たないので、上のチェックだけでは検出できない。
    const error = new APIUserAbortError({ message: 'Request was aborted.' });
    expect(error.name).not.toBe('AbortError');
    expect(isAbortError(error)).toBe(true);
  });

  it('should return true for the Anthropic SDK APIUserAbortError', () => {
    // Both SDKs this package depends on are Stainless-generated and share the
    // abort class name, so the same check covers auth_type=anthropic. Pinned so
    // the cross-SDK coverage is intentional rather than incidental.
    //
    // 日本語
    // このパッケージが依存する 2 つの SDK はどちらも Stainless で自動生成されており、中断クラスの
    // 名前が共通なので、同じチェックで auth_type=anthropic もカバーできる。SDK をまたいだ対応が
    // 偶然ではなく意図的なものだと分かるよう、テストで固定している。
    const error = new AnthropicAPIUserAbortError({
      message: 'Request was aborted.',
    });
    expect(error.name).not.toBe('AbortError');
    expect(isAbortError(error)).toBe(true);
  });

  it('should return false for other SDK errors such as APIConnectionError', () => {
    // Guards the abort match against being broadened (e.g. to any `API*`
    // class): a transient connection failure must stay retryable, not be
    // reported as a user cancellation.
    //
    // 日本語
    // 中断判定が（例えば `API*` クラス全般へと）広げられてしまうのを防ぐ。一時的な接続失敗は
    // リトライ可能なままでなければならず、ユーザーのキャンセルとして報告してはいけない。
    const error = new APIConnectionError({ message: 'Connection error.' });

    expect(error.constructor.name).toBe('APIConnectionError');
    expect(isAbortError(error)).toBe(false);
  });
});

// 【補足】isNodeError は「Error のインスタンスであり、かつ code プロパティを持つ」かを判定する型ガード。
// プレーンオブジェクト { code } は Error ではないので false になる。
describe('isNodeError', () => {
  it('should return true for Error with code property', () => {
    expect(isNodeError(coded('File not found', 'ENOENT'))).toBe(true);
  });

  it('should return false for Error without code property', () => {
    expect(isNodeError(new Error('Regular error'))).toBe(false);
  });

  it('should return false for non-Error objects', () => {
    expect(isNodeError({ code: 'ENOENT' })).toBe(false);
    expect(isNodeError('string')).toBe(false);
    expect(isNodeError(null)).toBe(false);
  });
});

// 【補足】getModuleNotFoundError は、エラー自身または cause 連鎖の中から code が ERR_MODULE_NOT_FOUND の
// Error を探して返す（見つからなければ undefined）。CLI 実行中にバックグラウンドで更新され、
// 遅延 import（動的 import()）するチャンクファイルが消えた状況を検出するために使う。
describe('getModuleNotFoundError', () => {
  it('finds ERR_MODULE_NOT_FOUND on the error itself or in its cause chain', () => {
    const missing = coded(
      "Cannot find module './chunk.js'",
      'ERR_MODULE_NOT_FOUND',
    );
    expect(getModuleNotFoundError(missing)).toBe(missing);
    const wrapped = new Error('outer', {
      cause: new Error('middle', { cause: missing }),
    });
    expect(getModuleNotFoundError(wrapped)).toBe(missing);
  });

  it('ignores other codes and non-Error values', () => {
    expect(
      getModuleNotFoundError(coded('File not found', 'ENOENT')),
    ).toBeUndefined();
    expect(
      getModuleNotFoundError({ code: 'ERR_MODULE_NOT_FOUND' }),
    ).toBeUndefined();
    expect(getModuleNotFoundError(undefined)).toBeUndefined();
  });
});

// 【補足】wrapLazyModuleLoadError は、モジュール欠落エラーなら「バックグラウンドで更新されたので再起動して
// ください」という利用者向けメッセージの Error に包み直し（元のエラーは cause に保持）、それ以外のエラーは
// そのまま返す。分かりにくい「Cannot find module」をユーザーに見せないための処理。
describe('wrapLazyModuleLoadError', () => {
  it('asks for a restart and keeps the missing-module error as cause', () => {
    const missing = coded(
      "Cannot find module './chunk.js'",
      'ERR_MODULE_NOT_FOUND',
    );
    const wrapped = wrapLazyModuleLoadError(
      new Error('import failed', { cause: missing }),
      'the feature',
    ) as Error;

    expect(wrapped.message).toBe(
      'Qwen Code was updated in the background and needs to be restarted.\n' +
        'Please exit and restart Qwen Code to use the feature.',
    );
    expect(wrapped.cause).toBe(missing);
  });

  it('returns any other error unchanged', () => {
    const other = new Error('network timeout');
    expect(wrapLazyModuleLoadError(other, 'the feature')).toBe(other);
  });
});

describe('getErrorMessage length cap', () => {
  // `MAX_STRINGIFIED_ERROR_MESSAGE_LENGTH` is 1000 and is not exported; the
  // truncated form is the first 997 characters plus an ellipsis.
  // （`MAX_STRINGIFIED_ERROR_MESSAGE_LENGTH` は 1000 で export されていない。切り詰め後の形は
  // 先頭 997 文字＋省略記号 '...'。）
  // 【補足】API のエラーレスポンス本文など巨大なメッセージが UI やログを埋め尽くさないための上限。
  const CAP = 1000;
  const big = 'x'.repeat(5000);

  it('caps a bare Error whose message carries a response body', () => {
    const message = getErrorMessage(new Error(big));

    expect(message).toHaveLength(CAP);
    expect(message.endsWith('...')).toBe(true);
  });

  // The cap used to depend on things unrelated to length: the same string was
  // capped in every other shape and uncapped only for a bare Error. Each of
  // these is the same message reached by a different branch.
  //
  // 日本語
  // 以前は上限が長さと無関係な要素に左右されていた: 同じ文字列でも、他のすべての形では切り詰められるのに、
  // 素の Error のときだけ切り詰められなかった。以下はどれも同じメッセージが異なる分岐を通るケース。
  it.each([
    ['bare Error', () => new Error(big)],
    ['Error with a distinct cause', () => new Error(big, { cause: 'boom' })],
    ['object with a message', () => ({ message: big })],
    [
      'object with a message and cause',
      () => ({ message: big, cause: 'boom' }),
    ],
    ['object serialised as JSON', () => ({ blob: big })],
  ])('caps %s at the same length', (_label, makeError) => {
    expect(getErrorMessage(makeError()).length).toBeLessThanOrEqual(CAP);
  });

  // Guards against over-correcting: a message inside the limit must come back
  // whole, with no ellipsis. Passes both before and after the change.
  // （修正のしすぎを防ぐ: 上限以内のメッセージは省略記号なしでそのまま返らなければならない。
  // このテストは修正の前後どちらでも通る。）
  it.each([
    ['short', 'boom'],
    ['exactly at the cap', 'y'.repeat(CAP)],
    ['one under the cap', 'y'.repeat(CAP - 1)],
  ])('returns a %s message unchanged', (_label, message) => {
    expect(getErrorMessage(new Error(message))).toBe(message);
  });
});
