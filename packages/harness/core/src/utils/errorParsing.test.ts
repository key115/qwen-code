/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  CONNECTION_INTERRUPTED_MESSAGE,
  formatApiErrorDisplayMessage,
  getApiErrorDisplayMetadata,
  parseAndFormatApiError,
  parseAndFormatApiErrorMessage,
} from './errorParsing.js';
import { AuthType } from '@qwen-code/resource';
import type { StructuredError } from '../core/turn-events.js';
import { BRAND_CLI_BIN } from '../config/brand.js';

// 【補足】このファイルの役割: errorParsing.ts のテスト。parseAndFormatApiError() は LLM API 呼び出しや
// ファイル操作で起きたエラー（Error / 文字列 / StructuredError / 不明な値）を、ユーザーに見せる
// "[API Error: ...]" 形式の 1 行メッセージに整形する。
// 主な呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（TUI でのストリーミング失敗表示）、
// packages/harness/cli/src/utils/errors.ts（非対話モードのエラー出力）。
// 検証している主な観点:
//   - OS のファイルシステムエラー（ENOSPC 等）は "API Error" と書かず、分類コード付きの分かりやすい文言にする
//   - サーバー応答 JSON（{"error":{...}} や Qoder の業務エラー {code, message}）からメッセージを取り出す
//   - 429（レート制限）では「軽量モデルに切り替える」旨の案内を追加する
//   - ネットワーク失敗の段階（DNS / プロキシ / TLS / タイムアウト）ごとの案内文
//   - プロキシ環境変数（HTTPS_PROXY 等）が原因と思われる場合の具体的な説明
// 一部のテスト名は中国語（上流の開発チームが書いたもの）なので、各テストの上に日本語で意味を補う。

// 【補足】i18n（多言語化）サービスの代役。本物は error.code.<コード> キーで翻訳済みメッセージを返すが、
// ここでは既定で「渡されたデフォルト文言（params.message）をそのまま返す」動きにし、
// テストごとに mockImplementation で「特定コードだけ別の文言を返す」よう差し替えて優先順位を検証する。
const mocks = vi.hoisted(() => ({
  getErrorCodeMessage: vi.fn(
    (_code: string | number | undefined, defaultMessage = '') => defaultMessage,
  ),
}));

vi.mock('../i18n/index.js', () => ({
  getI18nService: () => ({
    get: (key: string, params?: { message?: string }) =>
      mocks.getErrorCodeMessage(
        key.replace(/^error\.code\./, ''),
        params?.message,
      ),
  }),
}));

describe('parseAndFormatApiError', () => {
  // 【補足】テスト名の意味:「ファイルシステムエラー %s ではストレージ不足の案内を表示し、エラー分類のメタデータを保持する」。
  // ディスク容量不足（ENOSPC）やクォータ超過（EDQUOT）は API の問題ではないので、
  // 'storage_insufficient' に分類し、"API Error" という誤解を招く表記を含めないこと。
  // Object.assign(new Error(...), { code }) は Node.js のシステムエラー（err.code を持つ）を模擬する常套手段。
  it.each(['EDQUOT', 'ENOSPC'])(
    '文件系统错误 %s 展示存储提示并保留错误分类元数据',
    (code) => {
      const error = Object.assign(new Error(`${code}: write failed, write`), {
        code,
      });
      const metadata = getApiErrorDisplayMetadata(error);
      expect(metadata?.displayErrorCode).toBe('storage_insufficient');
      expect(parseAndFormatApiError(error)).toBe(metadata?.fallbackMessage);
      expect(parseAndFormatApiErrorMessage(error)).toBe(
        metadata?.fallbackMessage,
      );
      expect(parseAndFormatApiError(error)).not.toContain('API Error');
    },
  );
  // 【補足】テスト名の意味:「システムエラー %s の整形結果とメタデータが同じ分類を使う」。
  // 権限エラー・ファイルディスクリプタ上限・I/O エラー・メモリ不足・使用中などの errno と分類コードの対応表。
  // Error オブジェクトを渡した場合と、message 文字列だけを渡した場合で同じ文言になることも確認する。
  it.each([
    ['EACCES', 'filesystem_access_denied'],
    ['EPERM', 'filesystem_access_denied'],
    ['EROFS', 'filesystem_access_denied'],
    ['EMFILE', 'open_files_limit_reached'],
    ['ENFILE', 'open_files_limit_reached'],
    ['EIO', 'filesystem_io_failed'],
    ['ESTALE', 'filesystem_io_failed'],
    ['ENOMEM', 'memory_insufficient'],
    ['EBUSY', 'filesystem_busy'],
    ['ETXTBSY', 'filesystem_busy'],
  ])('系统错误 %s 的解析提示和元数据使用同一分类', (code, expected) => {
    const error = Object.assign(
      new Error(`${code}: operation failed, open '/private/session'`),
      { code, syscall: 'open' },
    );
    const metadata = getApiErrorDisplayMetadata(error);
    expect(metadata?.displayErrorCode).toBe(expected);
    expect(parseAndFormatApiError(error)).toBe(metadata?.fallbackMessage);
    expect(parseAndFormatApiErrorMessage(error.message)).toBe(
      metadata?.fallbackMessage,
    );
  });
  // 【補足】テスト名の意味:「エラーオブジェクトが持つファイル監視（watch）の情報は、テキストを再帰的に
  // 解析する過程で失われてはならない」。同じ ENOSPC でも syscall が 'watch' の場合は、ディスク容量ではなく
  // inotify の監視数上限が原因なので「ストレージ不足」に分類してはいけない。
  // メッセージ文字列だけを見て判定すると syscall 情報が落ちて誤分類するため、その回帰を防ぐ。
  it('错误对象的文件监听信息不能在递归解析文本时丢失', () => {
    const error = Object.assign(new Error('ENOSPC: no space left on device'), {
      code: 'ENOSPC',
      syscall: 'watch',
    });
    expect(getApiErrorDisplayMetadata(error)?.displayErrorCode).not.toBe(
      'storage_insufficient',
    );
    expect(parseAndFormatApiError(error)).toBe(
      '[API Error: ENOSPC: no space left on device]',
    );
  });
  // 【補足】429 エラー時に付加される「軽量モデル（lite）に切り替える」案内文の先頭部分。toContain で部分一致確認に使う。
  const rateLimitFallbackMessage =
    'Possible quota limitations in place or slow response times detected. Switching to the lite model';

  // 【補足】i18n モックを各テスト前に既定の動き（デフォルト文言をそのまま返す）に戻す。
  // afterEach の vi.unstubAllEnvs() は vi.stubEnv で設定したプロキシ環境変数を元に戻す。
  beforeEach(() => {
    mocks.getErrorCodeMessage.mockReset();
    mocks.getErrorCodeMessage.mockImplementation(
      (_code: string | number | undefined, defaultMessage = '') =>
        defaultMessage,
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】i18n が空白だけの文言を返した場合や、フォールバック文言自体が空白の場合でも、
  // 空のエラー表示にならず、読める文言（最終的には汎用の「もう一度お試しください」）を返すこと。
  it('uses a nonempty fallback when dynamic error text is blank', () => {
    mocks.getErrorCodeMessage.mockReturnValueOnce('  ');
    expect(formatApiErrorDisplayMessage(500, 'Readable fallback')).toBe(
      'Readable fallback',
    );
    expect(formatApiErrorDisplayMessage(undefined, '  ')).toBe(
      'The request could not be completed. Please try again.',
    );
  });

  // 【補足】"got status: 400 ... {JSON}" のように前置き付きで埋め込まれた API エラー JSON から
  // message と status を取り出して "[API Error: <message> (Status: <status>)]" に整形する。
  it('should format a valid API error JSON', () => {
    const errorMessage =
      'got status: 400 Bad Request. {"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}';
    const expected =
      '[API Error: API key not valid. Please pass a valid API key. (Status: INVALID_ARGUMENT)]';
    expect(parseAndFormatApiError(errorMessage)).toBe(expected);
  });

  // 【補足】429 のときは第 3 引数のフォールバックモデル名（'lite'）を使った切り替え案内が付くこと。
  // 次のテストは認証方式（AuthType.QODER_PAT = 個人アクセストークン）を指定した場合も同じ案内が付くことの確認。
  it('should format a 429 API error with the default message', () => {
    const errorMessage =
      'got status: 429 Too Many Requests. {"error":{"code":429,"message":"Rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}';
    const result = parseAndFormatApiError(errorMessage, undefined, 'lite');
    expect(result).toContain('[API Error: Rate limit exceeded');
    expect(result).toContain(
      'Possible quota limitations in place or slow response times detected. Switching to the lite model',
    );
  });

  it('should format a 429 API error with the fallback message for PAT auth', () => {
    const errorMessage =
      'got status: 429 Too Many Requests. {"error":{"code":429,"message":"Rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}';
    const result = parseAndFormatApiError(errorMessage, AuthType.QODER_PAT);
    expect(result).toContain('[API Error: Rate limit exceeded');
    expect(result).toContain(rateLimitFallbackMessage);
  });

  // 【補足】JSON を含まない普通の文字列はそのまま "[API Error: ...]" で包むだけ。
  it('should return the original message if it is not a JSON error', () => {
    const errorMessage = 'This is a plain old error message';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  // 【補足】NetworkAttemptError は HTTP クライアント層（client/utils/networkUtils.ts 周辺）が投げる
  // ネットワーク試行失敗のエラーで、どの段階（phase）で失敗したかを持つ。段階ごとに
  // ユーザーが取るべき対処（DNS・プロキシ・証明書・時刻など）を示した文言に変換されることを確認する。
  it.each([
    [
      'dns',
      'Unable to resolve the model service address. Check your DNS or network connection, then try again.',
    ],
    [
      'proxy_connect',
      'Unable to connect through the configured proxy. Check your proxy settings and try again.',
    ],
    [
      'connect',
      'Unable to connect to the model service. Check your network or proxy settings, then try again.',
    ],
    [
      'tls',
      'Unable to establish a secure connection to the model service. Check your network, proxy, system time, and certificates.',
    ],
    [
      'timeout',
      'The model service did not respond in time. Check your network and try again.',
    ],
  ])('formats NetworkAttemptError phase %s for users', (phase, message) => {
    const error = Object.assign(
      new Error(`Network attempt failed at ${phase}`),
      {
        name: 'NetworkAttemptError',
        phase,
        attempts: [{}],
      },
    );

    expect(parseAndFormatApiError(error)).toBe(`[API Error: ${message}]`);
  });

  // 【補足】phase が 'request_build'（リクエスト組み立て失敗）の場合はネットワークのせいにしないこと。
  // 例: HTTP ヘッダーに日本語・中国語などの非 ASCII 文字（コード 27611）が入ると、fetch が
  // ByteString に変換できず送信前に失敗する。「ネットワークを確認して」と案内すると誤誘導になる。
  it('formats a local request-build failure without blaming the network', () => {
    const error = Object.assign(
      new Error(
        'Request could not be built locally: Cannot convert argument to a ByteString because the character at index 3 has a value of 27611 which is greater than 255.',
        {
          cause: new TypeError(
            'Cannot convert argument to a ByteString because the character at index 3 has a value of 27611 which is greater than 255.',
          ),
        },
      ),
      {
        name: 'NetworkAttemptError',
        phase: 'request_build',
        attempts: [{}],
      },
    );

    const result = parseAndFormatApiError(error);

    expect(result).toContain('could not be built on your machine');
    expect(result).toContain('not a network failure');
    expect(result).toContain('ByteString');
    expect(result).not.toContain('Check your network');
  });

  // 【補足】接続候補（route）が 1 つも無く試行回数 0 の場合、内部メッセージ
  // "No route candidates available" をそのまま見せず、利用者向けの説明に置き換える。
  it('formats an empty route set without exposing the internal error', () => {
    const error = Object.assign(new Error('No route candidates available'), {
      name: 'NetworkAttemptError',
      attempts: [],
    });

    expect(parseAndFormatApiError(error)).toBe(
      '[API Error: No network route to the model service is currently available. Check your network, DNS, or proxy settings.]',
    );
  });

  // 【補足】壊れた JSON や、API エラーの形をしていない JSON は解析を諦めて元の文字列をそのまま包む（例外にしない）。
  it('should return the original message for malformed JSON', () => {
    const errorMessage = '[Stream Error: {"error": "malformed}';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  it('should handle JSON that does not match the ApiError structure', () => {
    const errorMessage = '[Stream Error: {"not_an_error": "some other json"}]';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  // 【補足】error.message の中にさらに JSON 文字列のエラーが入っている（二重にラップされた）ケース。
  // 内側まで再帰的に解析して本当のメッセージ（"Gemini 2.5 Pro Preview ..."）を取り出すこと。
  it('should format a nested API error', () => {
    const nestedErrorMessage = JSON.stringify({
      error: {
        code: 429,
        message:
          "Gemini 2.5 Pro Preview doesn't have a free quota tier. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
        status: 'RESOURCE_EXHAUSTED',
      },
    });

    const errorMessage = JSON.stringify({
      error: {
        code: 429,
        message: nestedErrorMessage,
        status: 'Too Many Requests',
      },
    });

    const result = parseAndFormatApiError(errorMessage, AuthType.QODER_BROWSER);
    expect(result).toContain('Gemini 2.5 Pro Preview');
    expect(result).toContain(rateLimitFallbackMessage);
  });

  // 【補足】Qoder（モデル提供サービス）の業務エラー: "Qoder API error: FORBIDDEN - {code, message, ...}"。
  // HTTP ステータス名ではなく、サーバーが返した人間向けメッセージ（クレジット上限到達など）を表示すること。
  // Error で渡す場合・文字列で渡す場合・別の業務コード（116）の場合を続く 3 テストで確認する。
  it('should format structured business errors with the server message', () => {
    const serverMessage =
      'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue.';
    const body = JSON.stringify({
      code: '122',
      message: serverMessage,
      pricingUrl: 'https://example.com/pricing',
    });
    const error = new Error(`Qoder API error: FORBIDDEN - ${body}`);

    expect(parseAndFormatApiError(error)).toBe(`[API Error: ${serverMessage}]`);
  });

  it('should format string-only business errors with the server message', () => {
    const serverMessage =
      'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue.';
    const body = JSON.stringify({
      code: '122',
      message: serverMessage,
      pricingUrl: 'https://example.com/pricing',
    });

    expect(parseAndFormatApiError(`Qoder API error: FORBIDDEN - ${body}`)).toBe(
      `[API Error: ${serverMessage}]`,
    );
  });

  it('should use the server message for other business codes too', () => {
    const serverMessage = 'Teams admin credits are exhausted.';
    const body = JSON.stringify({
      code: '116',
      message: serverMessage,
    });

    expect(parseAndFormatApiError(`Qoder API error: FORBIDDEN - ${body}`)).toBe(
      `[API Error: ${serverMessage}]`,
    );
  });

  // 【補足】i18n にそのエラーコード（116）用の文言（動的に配信される翻訳など）があれば、
  // サーバーのメッセージよりそちらを優先すること。
  it('should prefer dynamic error-code text when available', () => {
    mocks.getErrorCodeMessage.mockImplementation((code, defaultMessage = '') =>
      code === '116' ? 'Dynamic Teams admin credits text' : defaultMessage,
    );
    const body = JSON.stringify({
      code: '116',
      message: 'Teams admin credits are exhausted.',
    });

    expect(parseAndFormatApiError(`Qoder API error: FORBIDDEN - ${body}`)).toBe(
      '[API Error: Dynamic Teams admin credits text]',
    );
  });

  // 【補足】code が 'provider_error' のような汎用コードだと文言を引き当てられないので、代わりに
  // HTTP ステータス（416）を i18n のキーとして使う。サーバーのメッセージ（'Session blocked'）は
  // i18n にキーが無かったときのデフォルト文言として渡される（toHaveBeenCalledWith で確認）。
  it('should use provider status for a generic provider error code', () => {
    mocks.getErrorCodeMessage.mockImplementation((code, defaultMessage = '') =>
      String(code) === '416'
        ? 'The current model declined this request.'
        : defaultMessage,
    );
    const body = JSON.stringify({
      code: 'provider_error',
      message: 'Session blocked',
      type: 'provider_error',
    });
    const error = Object.assign(
      new Error(`Qoder API error: REQUESTED_RANGE_NOT_SATISFIABLE - ${body}`),
      { status: 416 },
    );

    expect(parseAndFormatApiError(error)).toBe(
      '[API Error: The current model declined this request.]',
    );
    expect(mocks.getErrorCodeMessage).toHaveBeenCalledWith(
      '416',
      'Session blocked',
    );
  });

  // 【補足】status プロパティが無い文字列だけのエラーでも、"REQUESTED_RANGE_NOT_SATISFIABLE" という
  // ステータス名から 416 を復元して同じ文言を引くこと（次の it.each は 429 / 500 の場合）。
  it('should recover provider status from a string-only error', () => {
    mocks.getErrorCodeMessage.mockImplementation((code, defaultMessage = '') =>
      String(code) === '416'
        ? 'The current model declined this request.'
        : defaultMessage,
    );
    const body = JSON.stringify({
      code: 'provider_error',
      message: 'Session blocked',
      type: 'provider_error',
    });

    expect(
      parseAndFormatApiError(
        `Qoder API error: REQUESTED_RANGE_NOT_SATISFIABLE - ${body}`,
      ),
    ).toBe('[API Error: The current model declined this request.]');
  });

  it.each([
    ['TOO_MANY_REQUESTS', 429],
    ['INTERNAL_SERVER_ERROR', 500],
  ])(
    'should recover standard HTTP status %s from a string-only Qoder error',
    (statusName, statusCode) => {
      mocks.getErrorCodeMessage.mockImplementation(
        (code, defaultMessage = '') =>
          String(code) === String(statusCode)
            ? `Dynamic HTTP ${statusCode}`
            : defaultMessage,
      );
      const body = JSON.stringify({
        code: 'provider_error',
        message: 'Provider fallback',
      });

      expect(
        parseAndFormatApiError(`Qoder API error: ${statusName} - ${body}`),
      ).toBe(`[API Error: Dynamic HTTP ${statusCode}]`);
    },
  );

  // 【補足】ストリーミング中にサーバー側から接続が切られた場合（undici の UND_ERR_SOCKET や
  // 'other side closed' などのメッセージ）は、技術的な文言の代わりに
  // 「接続が中断されました。もう一度お試しください」（CONNECTION_INTERRUPTED_MESSAGE）を出す。
  it.each([
    Object.assign(new Error('other side closed'), {
      name: 'SocketError',
      code: 'UND_ERR_SOCKET',
    }),
    new Error('other side closed'),
    new Error('socket connection was closed unexpectedly'),
  ])('uses a friendly message for an interrupted connection', (error) => {
    expect(getApiErrorDisplayMetadata(error)).toEqual({
      fallbackMessage: CONNECTION_INTERRUPTED_MESSAGE,
    });
  });

  // 【補足】StructuredError（core/turn-events.ts で定義される {message, status} 形式。
  // エージェントのターン処理がイベントとして流すエラー）の整形。
  it('should format a StructuredError', () => {
    const error: StructuredError = {
      message: 'A structured error occurred',
      status: 500,
    };
    const expected = '[API Error: A structured error occurred]';
    expect(parseAndFormatApiError(error)).toBe(expected);
  });

  // 【補足】ここから 4 つはプロキシ設定が原因のエラーの説明。vi.stubEnv で環境変数を一時的に設定し、
  // 「どの環境変数のどの値が問題か」と対処法を含むメッセージになることを確認する。
  // 1 つ目: ポート番号 78901 は範囲外（0〜65535）なので URL として解析できない、と説明する。
  it('should clarify invalid proxy URL parse errors', () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:78901');

    const result = parseAndFormatApiError(
      '"http://127.0.0.1:78901" cannot be parsed as a URL.',
    );

    expect(result).toBe(
      '[API Error: Invalid proxy URL in HTTPS_PROXY: "http://127.0.0.1:78901". Port 78901 is outside the valid range of 0-65535. Check your proxy environment variable and use a valid http://, https://, socks5://, socks5h://, or socks:// proxy address.]',
    );
  });

  // 【補足】ECONNREFUSED の接続先がプロキシのホスト:ポートと一致したら「プロキシに接続できない」と説明する。
  it('should clarify proxy connection errors', () => {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:7890');

    const result = parseAndFormatApiError(
      new Error('connect ECONNREFUSED 127.0.0.1:7890'),
    );

    expect(result).toBe(
      '[API Error: Proxy connection failed for HTTP_PROXY: "http://127.0.0.1:7890". Check that the proxy server is running and reachable. Original error: connect ECONNREFUSED 127.0.0.1:7890]',
    );
  });

  // 【補足】プロキシ URL にポートが無い socks5h の場合、SOCKS の既定ポート 1080 を補って照合すること。
  it('should clarify socks5h proxy connection errors with the default socks port', () => {
    vi.stubEnv('HTTPS_PROXY', 'socks5h://proxy.example.com');

    const result = parseAndFormatApiError(
      new Error('connect ECONNREFUSED proxy.example.com:1080'),
    );

    expect(result).toBe(
      '[API Error: Proxy connection failed for HTTPS_PROXY: "socks5h://proxy.example.com". Check that the proxy server is running and reachable. Original error: connect ECONNREFUSED proxy.example.com:1080]',
    );
  });

  // 【補足】よくある設定ミス: Clash などローカルの混合プロキシ（HTTP/SOCKS 兼用ポート）に
  // https:// を付けると、プロキシ自体と TLS 接続しようとして失敗する。http:// か socks5:// を使うよう案内する。
  // 小文字の https_proxy も対象であること、メッセージに CLI 名（BRAND_CLI_BIN）が入ることも確認している。
  it('should clarify HTTPS proxy TLS handshake errors for local mixed proxy ports', () => {
    vi.stubEnv('https_proxy', 'https://127.0.0.1:7890');

    const result = parseAndFormatApiError(
      new Error(
        'Client network socket disconnected before secure TLS connection was established',
      ),
    );

    expect(result).toBe(
      `[API Error: Proxy TLS handshake failed for https_proxy: "https://127.0.0.1:7890". The proxy URL starts with https://, which means ${BRAND_CLI_BIN} will use TLS to connect to the proxy server itself. If 127.0.0.1:7890 is a local mixed proxy port such as Clash/ClashX, use "http://127.0.0.1:7890" or "socks5://127.0.0.1:7890" instead. Original error: Client network socket disconnected before secure TLS connection was established]`,
    );
  });

  it('should format a 429 StructuredError with the fallback message for PAT auth', () => {
    const error: StructuredError = {
      message: 'Rate limit exceeded',
      status: 429,
    };
    const result = parseAndFormatApiError(error, AuthType.QODER_PAT);
    expect(result).toContain('[API Error: Rate limit exceeded]');
    expect(result).toContain(rateLimitFallbackMessage);
  });

  // 【補足】数値など想定外の型が投げられても例外にせず、汎用メッセージを返す。
  it('should handle an unknown error type', () => {
    const error = 12345;
    const expected = '[API Error: An unknown error occurred.]';
    expect(parseAndFormatApiError(error)).toBe(expected);
  });
});

// 【補足】parseAndFormatApiErrorMessage() は parseAndFormatApiError() の結果から
// "[API Error: ...]" の外枠を外した本文だけを返す版。UI 側で独自の見出しを付けて表示する場合に使う【推測】。
// 正規表現で外す実装の場合、複数行の本文が途中で切れないことが重要。
describe('parseAndFormatApiErrorMessage', () => {
  it('strips the [API Error: …] wrapper from the formatted message', () => {
    expect(parseAndFormatApiErrorMessage('boom')).toBe('boom');
  });

  it('preserves multi-line content inside the wrapper', () => {
    const message = 'line one\nline two';
    expect(parseAndFormatApiErrorMessage(message)).toBe(message);
  });
});
