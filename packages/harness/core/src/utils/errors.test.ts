/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { UnauthorizedError as McpSdkUnauthorizedError  } from '@modelcontextprotocol/client';
import {
  collectErrorCodes,
  collectErrorMessages,
  collectErrorNamesAndCodes,
  isAuthenticationError,
  isAbortError,
  isCancellationError,
  UnauthorizedError,
  toFriendlyError,
  BadRequestError,
  ForbiddenError,
  AccountSuspendedError,
  getErrorMessage,
  getErrorType,
  FatalAuthenticationError,
  FatalCancellationError,
  FatalInputError,
  FatalConfigError,
  FatalTurnLimitedError,
  FatalToolExecutionError,
} from './errors.js';

// 【補足】このファイルの役割: errors.ts（エラー関連の共通ユーティリティ）のテスト。
// 対象: cause / AggregateError をたどる情報収集、getErrorMessage、中断判定（isAbortError / isCancellationError）、
// 認証エラー判定（isAuthenticationError。MCP サーバーの OAuth 再認証フローの起点になる）、
// HTTP 応答エラーを専用クラスに変換する toFriendlyError、テレメトリ用の型名取得 getErrorType。
// errors.ts の関数はエージェントループ・ツール実行・MCP クライアントなど core 全体から使われる。

// 【補足】「エラーグラフ」= cause（原因）と AggregateError.errors（複数エラーの束）でつながったエラーの木構造。
describe('error graph collection', () => {
  // 【補足】ネットワークエラーは undici → fetch → SDK と何重にも包まれ、本当の原因（ECONNREFUSED 等）が
  // 奥に隠れることが多い。木全体を幅優先でたどり、message / code / name を漏れなく集められることを確認する。
  // 期待する順序: 自身 → cause → AggregateError の各要素。
  it('collects metadata from causes and AggregateError branches', () => {
    const nested = Object.assign(new Error('nested'), {
      name: 'NestedError',
      code: 'ECONNREFUSED',
    });
    const error = new AggregateError(
      [new Error('first'), nested],
      'aggregate',
      { cause: Object.assign(new Error('cause'), { code: 'EAI_AGAIN' }) },
    );

    expect(collectErrorMessages(error)).toEqual([
      'aggregate',
      'cause',
      'first',
      'nested',
    ]);
    expect(collectErrorCodes(error)).toEqual(['EAI_AGAIN', 'ECONNREFUSED']);
    expect(collectErrorNamesAndCodes(error)).toContain('NestedError');
  });
});

// 【補足】getErrorMessage() は任意の値（unknown）から表示用メッセージ文字列を取り出す。
// TypeScript の catch 節の変数は unknown 型（Java と違い Error 以外も throw できる）なので、この種の関数が必須。
describe('getErrorMessage', () => {
  it('should return plain error message', () => {
    expect(getErrorMessage(new Error('plain error'))).toBe('plain error');
  });

  it('should handle non-Error inputs', () => {
    expect(getErrorMessage('string error')).toBe('string error');
    expect(getErrorMessage(123)).toBe('123');
  });

  // 【補足】HTTP クライアント（Gaxios 形式）のエラー { response: { data: { error } } } は、
  // toFriendlyError で専用エラーに変換された上で、その message が返る。
  it('should handle structured HTTP errors via toFriendlyError', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 400,
            message: 'Bad Request Message',
          },
        },
      },
    };
    expect(getErrorMessage(error)).toBe('Bad Request Message');
  });
});

// 【補足】isAbortError() は AbortController.abort() で発生した中断エラーかを判定する。
// name が 'AbortError' の Error / DOMException だけが対象で、同じ name を持つ普通のオブジェクトは対象外。
// 中断はユーザー操作（Esc / Ctrl+C）由来なので、エラー表示やリトライの対象から外すのに使われる。
describe('isAbortError', () => {
  it('should return true for AbortError', () => {
    const error = new Error('Aborted');
    error.name = 'AbortError';
    expect(isAbortError(error)).toBe(true);
  });

  it('should return true for DOMException AbortError', () => {
    const error = new DOMException('Aborted', 'AbortError');
    expect(isAbortError(error)).toBe(true);
  });

  it('should return false for other errors', () => {
    expect(isAbortError(new Error('Other error'))).toBe(false);
  });

  it('should return false for non-error objects', () => {
    expect(isAbortError({ name: 'AbortError' })).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });
});

// 【補足】isCancellationError() は isAbortError() より広い「キャンセル」判定。
// (1) cause の奥の AbortError、(2) ホスト（IDE 連携などの呼び出し側）が返す "cancelled/canceled by user" という文言、
// (3) 渡された AbortSignal が既に中断済み、のいずれかなら true。英米の綴り違い（cancelled / canceled）両方に対応する。
describe('isCancellationError', () => {
  it('detects direct and wrapped AbortErrors', () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';

    expect(isCancellationError(abortError)).toBe(true);
    expect(
      isCancellationError(new Error('wrapper', { cause: abortError })),
    ).toBe(true);
  });

  it.each([
    'Operation cancelled by user',
    'Operation canceled by user',
    'request cancelled by user',
    'request canceled by user',
  ])('detects host cancellation message %s', (message) => {
    expect(isCancellationError(new Error(message))).toBe(true);
  });

  it('detects cancellation through an already-aborted signal', () => {
    const controller = new AbortController();
    controller.abort();

    expect(
      isCancellationError(new Error('ordinary failure'), controller.signal),
    ).toBe(true);
  });

  it('does not classify an ordinary error as cancellation', () => {
    expect(isCancellationError(new Error('service unavailable'))).toBe(false);
  });
});

// 【補足】isAuthenticationError() は 401（認証が必要）系のエラーかを判定する。MCP サーバー接続で
// true になると OAuth 認証フローに進むため、誤判定（偽陽性）も見逃し（偽陰性）も問題になる。
describe('isAuthenticationError', () => {
  it('should detect error with code: 401 property (MCP SDK style)', () => {
    const error = { code: 401, message: 'Unauthorized' };
    expect(isAuthenticationError(error)).toBe(true);
  });

  it('should detect UnauthorizedError instance', () => {
    const error = new UnauthorizedError('Authentication required');
    expect(isAuthenticationError(error)).toBe(true);
  });

  // 【補足】MCP SDK の UnauthorizedError は name を設定しない（'Error' のまま）ため、
  // コンストラクタ名（クラス名）で判定できることを確認する。
  it('should detect an MCP SDK UnauthorizedError by constructor name', () => {
    const SdkUnauthorizedError = class UnauthorizedError extends Error {};
    const error = new SdkUnauthorizedError('Unauthorized');

    expect(error.name).toBe('Error');
    expect(error.constructor.name).toBe('UnauthorizedError');
    expect(isAuthenticationError(error)).toBe(true);
  });

  // 【補足】バンドル（esbuild）時の minify でクラス名が 'sW' のように短縮されても判定できること。
  // クラス名に頼らず instanceof（プロトタイプチェーン）で SDK のクラスを判定する必要がある理由を示すテスト。
  it('should detect an MCP SDK UnauthorizedError after class-name minification', () => {
    class sW extends McpSdkUnauthorizedError {}
    const error = new sW();

    expect(error.name).toBe('Error');
    expect(error.constructor.name).toBe('sW');
    expect(isAuthenticationError(error)).toBe(true);
  });

  // 【補足】'Unauthorized' という単語だけでは認証エラーとみなさない（誤って OAuth フローを始めないため）。
  // 一方、下のテストのように "401" という数値を含むメッセージは認証エラーとみなす。
  it('should not treat a plain Unauthorized message as an authentication error', () => {
    expect(isAuthenticationError(new Error('Unauthorized'))).toBe(false);
  });

  it('should return false for 404 errors', () => {
    const error = { code: 404, message: 'Not Found' };
    expect(isAuthenticationError(error)).toBe(false);
  });

  it('should handle null and undefined gracefully', () => {
    expect(isAuthenticationError(null)).toBe(false);
    expect(isAuthenticationError(undefined)).toBe(false);
  });

  it('should handle non-error objects', () => {
    expect(isAuthenticationError('string error')).toBe(false);
    expect(isAuthenticationError(123)).toBe(false);
    expect(isAuthenticationError({})).toBe(false);
  });

  it('should detect 401 in various message formats', () => {
    expect(isAuthenticationError(new Error('401 Unauthorized'))).toBe(true);
    expect(isAuthenticationError(new Error('HTTP 401'))).toBe(true);
    expect(isAuthenticationError(new Error('Status code: 401'))).toBe(true);
  });
});

// 【補足】toFriendlyError() は HTTP クライアント（Gaxios = Google の HTTP ライブラリ）形式のエラー
// { response: { data: { error: { code, message, details? } } } } を、ステータスに応じた専用クラスに変換する。
// 400 → BadRequestError、401 → UnauthorizedError、403 → ForbiddenError（規約違反なら AccountSuspendedError）。
// 変換できない場合は元のオブジェクトをそのまま（同一参照で）返す。
describe('toFriendlyError', () => {
  it('should return BadRequestError for 400', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 400,
            message: 'Bad Request',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(BadRequestError);
    expect((result as BadRequestError).message).toBe('Bad Request');
  });

  it('should return UnauthorizedError for 401', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 401,
            message: 'Unauthorized',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(UnauthorizedError);
    expect((result as UnauthorizedError).message).toBe('Unauthorized');
  });

  it('should return ForbiddenError for 403', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message: 'Forbidden',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
    expect((result as ForbiddenError).message).toBe('Forbidden');
  });

  // 【補足】403 で details に reason='TOS_VIOLATION'（利用規約違反）がある場合だけ AccountSuspendedError にし、
  // 異議申し立て URL（appeal_url）とリンク文言を取り出す。AccountSuspendedError は ForbiddenError のサブクラス。
  // 続く 2 テストは、メッセージが似ていても details が無い／reason が違う場合は通常の ForbiddenError になることの確認。
  it('should return AccountSuspendedError for 403 with TOS_VIOLATION reason in details', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message:
              'This service has been disabled in this account for violation of Terms of Service.',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'TOS_VIOLATION',
                domain: 'example.googleapis.com',
                metadata: {
                  uiMessage: 'true',
                  appeal_url_link_text: 'Appeal Here',
                  appeal_url: 'https://example.com/appeal',
                },
              },
            ],
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(AccountSuspendedError);
    expect(result).toBeInstanceOf(ForbiddenError);
    const suspended = result as AccountSuspendedError;
    expect(suspended.message).toBe(
      'This service has been disabled in this account for violation of Terms of Service.',
    );
    expect(suspended.appealUrl).toBe('https://example.com/appeal');
    expect(suspended.appealLinkText).toBe('Appeal Here');
  });

  it('should return ForbiddenError for 403 with violation message but no TOS_VIOLATION detail', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message:
              'This service has been disabled in this account for violation of Terms of Service.',
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
  });

  it('should return ForbiddenError for 403 with non-TOS_VIOLATION detail', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 403,
            message: 'Forbidden',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'ACCESS_DENIED',
                domain: 'googleapis.com',
                metadata: {},
              },
            ],
          },
        },
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(ForbiddenError);
    expect(result).not.toBeInstanceOf(AccountSuspendedError);
  });

  // 【補足】response.data が JSON 文字列のままの場合も解析して変換する。
  it('should parse stringified JSON data', () => {
    const error = {
      response: {
        data: JSON.stringify({
          error: {
            code: 400,
            message: 'Parsed Message',
          },
        }),
      },
    };
    const result = toFriendlyError(error);
    expect(result).toBeInstanceOf(BadRequestError);
    expect((result as BadRequestError).message).toBe('Parsed Message');
  });

  // 【補足】ここから下は変換できないケース。data 無し・error 無し・code/message 欠落・未対応コード（500）・
  // そもそも Gaxios 形式でない普通の Error は、すべて元の値をそのまま返す（toBe で同一参照を確認）。
  it('should return original error if response data is undefined', () => {
    const error = {
      response: {
        data: undefined,
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if error object is missing in data', () => {
    const error = {
      response: {
        data: {
          somethingElse: 'value',
        },
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if error code or message is missing', () => {
    const errorNoCode = {
      response: {
        data: {
          error: {
            message: 'No Code',
          },
        },
      },
    };
    expect(toFriendlyError(errorNoCode)).toBe(errorNoCode);

    const errorNoMessage = {
      response: {
        data: {
          error: {
            code: 400,
          },
        },
      },
    };
    expect(toFriendlyError(errorNoMessage)).toBe(errorNoMessage);
  });

  it('should return original error for unknown codes', () => {
    const error = {
      response: {
        data: {
          error: {
            code: 500,
            message: 'Internal Server Error',
          },
        },
      },
    };
    expect(toFriendlyError(error)).toBe(error);
  });

  it('should return original error if not a Gaxios error object', () => {
    const error = new Error('Regular Error');
    expect(toFriendlyError(error)).toBe(error);
  });
});

// 【補足】getErrorType() はエラーの「型名」を返す（テレメトリやログでエラーの種類を集計するため【推測】）。
// name が設定されていればそれを、汎用の 'Error' ならコンストラクタ名を使い、Error でなければ 'unknown'。
describe('getErrorType', () => {
  it('should return error name for standard errors', () => {
    expect(getErrorType(new Error('test'))).toBe('Error');
    expect(getErrorType(new TypeError('test'))).toBe('TypeError');
    expect(getErrorType(new SyntaxError('test'))).toBe('SyntaxError');
  });

  // 【補足】Fatal*Error は CLI を特定の終了コードで終わらせるための致命的エラー群（errors.ts で定義）。
  // 独自エラークラスでもそれぞれのクラス名が返ること。
  it('should return constructor name for custom errors', () => {
    expect(getErrorType(new FatalAuthenticationError('test'))).toBe(
      'FatalAuthenticationError',
    );
    expect(getErrorType(new FatalInputError('test'))).toBe('FatalInputError');
    expect(getErrorType(new FatalConfigError('test'))).toBe('FatalConfigError');
    expect(getErrorType(new FatalTurnLimitedError('test'))).toBe(
      'FatalTurnLimitedError',
    );
    expect(getErrorType(new FatalToolExecutionError('test'))).toBe(
      'FatalToolExecutionError',
    );
    expect(getErrorType(new FatalCancellationError('test'))).toBe(
      'FatalCancellationError',
    );
    expect(getErrorType(new ForbiddenError('test'))).toBe('ForbiddenError');
    expect(getErrorType(new AccountSuspendedError('test'))).toBe(
      'AccountSuspendedError',
    );
    expect(getErrorType(new UnauthorizedError('test'))).toBe(
      'UnauthorizedError',
    );
    expect(getErrorType(new BadRequestError('test'))).toBe('BadRequestError');
  });

  it('should return "unknown" for non-Error objects', () => {
    expect(getErrorType('string error')).toBe('unknown');
    expect(getErrorType(123)).toBe('unknown');
    expect(getErrorType({})).toBe('unknown');
    expect(getErrorType(null)).toBe('unknown');
    expect(getErrorType(undefined)).toBe('unknown');
  });

  // 【補足】クラス名と this.name が違う場合は、明示的に設定された name を優先すること
  // （例: クラス _GaxiosError でも name='GaxiosError' なら 'GaxiosError'）。
  it('should use explicitly set error names', () => {
    class _GaxiosError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'GaxiosError';
      }
    }
    expect(getErrorType(new _GaxiosError('test'))).toBe('GaxiosError');

    class BadRequestError3 extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'BadRequestError';
      }
    }
    expect(getErrorType(new BadRequestError3('test'))).toBe('BadRequestError');

    class _AbortError2 extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'AbortError';
      }
    }
    expect(getErrorType(new _AbortError2('test'))).toBe('AbortError');
  });
});
