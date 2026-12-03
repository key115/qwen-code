/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  normalizeSdkErrorResult,
  buildTurnFailureResult,
  resolveErrorPresentation,
  REQUEST_FAILED_MESSAGE,
  REQUEST_REJECTED_MESSAGE,
  EMPTY_ASSISTANT_COMPLETION_MESSAGES,
} from './errorPresentation.js';
import { ModelInferenceError } from '../provider/modelInferenceError.js';
import { EmptyAssistantCompletionError } from '../model-request/empty-assistant-completion.js';
import { CONTENT_FILTERED_MESSAGE } from '../core/query-event.js';
import {
  getResultErrorCode,
  getResultErrorCodeFromMessages,
} from './resultErrorCode.js';
import { formatApiErrorDisplayMessage } from './errorParsing.js';

// 【補足】このファイルの役割: errorPresentation.ts のテスト。エラーを「ユーザー/SDK 利用者に見せる形」に
// 変換する 3 つの関数を検証する。
//   - resolveErrorPresentation(error, providerSource?):
//       表示用のエラーコード（displayErrorCode）と安全な既定文言（fallbackMessage）を決める。
//   - normalizeSdkErrorResult(result, error?):
//       SDK / ヘッドレスモードが出力する result イベント（type:'result'）の error_code / errors を正規化する。
//   - buildTurnFailureResult(sessionId, error):
//       1 ターン（ユーザー入力 1 回分のエージェント処理）が失敗したときの result イベントを組み立てる。
// 呼び出し元: packages/harness/cli/src/headless/headlessSession.ts、
// thread-manager/thread-session/threadSession.ts、ui/hooks/useLocalTuiSessionOrchestrator.ts など。
// 重要な方針（テスト全体で繰り返し確認される）:
//   1. プロバイダー（モデル提供元）が返した元のエラーコードは変えずに保持する（SDK 利用者の分岐に使われる）。
//   2. サーバーの生の診断文やファイルパスなど内部情報は表示文言に漏らさない（'private ...' という文字列で検査）。
//   3. 中断（AbortError / aborted_*）はサービス障害として扱わず、エラーコードを付けない。
//   4. 不明なエラーは 500 + 汎用文言（REQUEST_FAILED_MESSAGE）に安全に倒す。
// テスト名の一部は中国語のため、各テストの上に日本語で意味を補う。

// 【補足】i18n の代役。どのコードでも "Configured: <既定文言>" を返すので、
// 期待値にこの接頭辞があれば「i18n を経由して表示文言が組み立てられた」ことが分かる。
const getErrorCodeMessage = vi.hoisted(() =>
  vi.fn((_code: unknown, message: string) => `Configured: ${message}`),
);

vi.mock('../i18n/index.js', () => ({
  getI18nService: () => ({
    get: (key: string, params?: { message?: string }) =>
      getErrorCodeMessage(
        key.replace(/^error\.code\./, ''),
        params?.message ?? '',
      ),
  }),
}));

// 【補足】SDK の失敗 result イベントの最小形。各テストでスプレッド構文 `{ ...failure, 追加項目 }` で拡張して使う
// （Java でいえばビルダーの共通初期値に相当）。
const failure = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
};

// 【補足】ModelInferenceError（provider/modelInferenceError.ts。モデル推論呼び出しの失敗を
// kind=原因の種類・phase=出力前/後・code・status で表すエラー）の表示に関する回帰テスト。
describe('Provider display regression', () => {
  // 【補足】メッセージ本文（'Session blocked'）より、既知のエラーコード 403 から決まる「権限」の文言を優先する。
  it('keeps a known error code ahead of conflicting diagnostic text', () => {
    const error = new ModelInferenceError('Session blocked', {
      code: '403',
      status: 403,
      kind: 'auth',
      phase: 'before_output',
    });
    expect(resolveErrorPresentation(error).fallbackMessage).toContain(
      'permissions',
    );
    expect(getResultErrorCode(error)).toBe('403');
  });

  it.each([
    {
      code: 'insufficient_quota',
      providerSource: 'qoder',
      status: 429,
      kind: 'quota_exhausted' as const,
      expected: 'check your quota',
    },
    {
      code: 'rate_limit_error',
      providerSource: 'qoder',
      status: 429,
      kind: 'rate_limited' as const,
      expected: 'check your quota',
    },
    {
      code: 'authentication_error',
      providerSource: 'qoder',
      status: 401,
      kind: 'auth' as const,
      expected: 'sign in again',
    },
    {
      code: 'permission_error',
      status: 403,
      kind: 'auth' as const,
      expected: 'permissions',
    },
    {
      code: undefined,
      status: 503,
      kind: 'server' as const,
      expected: 'temporarily unavailable',
    },
    {
      code: undefined,
      status: 408,
      kind: 'server' as const,
      expected: 'did not respond in time',
    },
    {
      code: undefined,
      status: 413,
      kind: 'prompt_too_long' as const,
      expected: 'input is too long',
    },
  ])(
    'restores the $status message while retaining the original $code',
    // 【補足】it.each にオブジェクトの配列を渡すと、テスト名の $status / $code が各値に置き換わる。
    // HTTP ステータス・kind ごとに適切な案内文（クォータ確認・再ログイン・権限・一時停止・タイムアウト・入力過大）
    // を選びつつ、表示コード・result のエラーコード・SDK result の error_code はすべて元の code のまま、を確認する。
    // `as const` は kind をリテラル型（'auth' など）に固定し、ModelInferenceError の kind 型に適合させるため。
    ({ code, status, kind, providerSource, expected }) => {
      const error = new ModelInferenceError('private provider diagnostic', {
        code,
        status,
        kind,
        phase: 'before_output',
      });
      const presentation = resolveErrorPresentation(error, providerSource);
      expect(presentation.fallbackMessage).toContain(expected);
      expect(presentation.displayErrorCode).toBe(code);
      expect(getResultErrorCode(error)).toBe(code);
      expect(
        normalizeSdkErrorResult(
          { ...failure, error_code: code, errors: [error.message] },
          error,
        ).error_code,
      ).toBe(code);
    },
  );

  // 【補足】cause（原因エラー）の連鎖をたどって、内側の通信エラー（ETIMEDOUT）からタイムアウトの文言を、
  // また code='insufficient_quota' からクォータの文言を導けること。既存の解析処理（errorParsing.ts）を再利用している。
  it('uses the existing nested transport and message parsers for display', () => {
    const timeout = new ModelInferenceError('private diagnostic', {
      code: 'network_failure',
      kind: 'network',
      phase: 'before_output',
      cause: Object.assign(new Error('private transport detail'), {
        code: 'ETIMEDOUT',
      }),
    });
    expect(resolveErrorPresentation(timeout).fallbackMessage).toContain(
      'did not respond in time',
    );
    const quota = new ModelInferenceError('User quota exhausted', {
      code: 'insufficient_quota',
      kind: 'quota_exhausted',
      phase: 'before_output',
    });
    expect(resolveErrorPresentation(quota, 'qoder').fallbackMessage).toContain(
      'check your quota',
    );
  });
});

// 【補足】認証エラーの表示。providerSource（どのプロバイダー経由か）で案内が変わる:
// - 'qoder' などログイン型 → 「もう一度サインインしてください」
// - 'custom-provider'（ユーザーが自分で API キーを設定したプロバイダー）→ 「認証情報（credentials）を確認してください」
describe('Custom Provider authentication presentation', () => {
  it('shows a sign-in prompt for a server authentication failure while preserving its code', () => {
    const error = new ModelInferenceError('Login expired', {
      kind: 'auth',
      code: '105',
      status: 401,
      phase: 'before_output',
    });
    const presentation = resolveErrorPresentation(error, 'qoder');
    expect(presentation.displayErrorCode).toBe('105');
    expect(presentation.fallbackMessage).toContain('Please sign in again');
    expect(error.code).toBe('105');
    expect(getResultErrorCode(error)).toBe('105');
  });

  it.each([undefined, 'invalid_api_key', '401', 'authentication_error'])(
    'selects credentials text without changing original code %s',
    // 【補足】カスタムプロバイダーでは code が何であれ credentials の案内を出し、
    // しかもエラーオブジェクト自体（code・message）を書き換えない（表示用の変換は副作用なしであるべき）。
    (code) => {
      const error = new ModelInferenceError('private provider diagnostic', {
        code,
        kind: 'auth',
        status: 401,
        phase: 'before_output',
      });
      const originalResultCode = getResultErrorCode(error);
      const presentation = resolveErrorPresentation(error, 'custom-provider');
      expect(presentation.displayErrorCode).toBe(code);
      expect(presentation.fallbackMessage).toContain('credentials');
      expect(error.code).toBe(code);
      expect(getResultErrorCode(error)).toBe(originalResultCode);
      expect(error.message).toBe('private provider diagnostic');
    },
  );

  it.each([
    {
      providerSource: 'qoder',
      status: 401,
      code: '401',
      expected: 'sign in again',
    },
    {
      providerSource: 'qwen-subscription',
      status: 403,
      code: '403',
      expected: 'permissions',
    },
  ])(
    'preserves auth semantics for $code (provider=$providerSource)',
    // 【補足】401 は「再サインイン」、403 は「権限不足」という意味の違いをプロバイダーをまたいで保つこと。
    ({ providerSource, status, code, expected }) => {
      const error = new ModelInferenceError('private diagnostic', {
        code,
        kind: 'auth',
        status,
        phase: 'before_output',
      });
      const presentation = resolveErrorPresentation(error, providerSource);
      expect(presentation.fallbackMessage).toContain(expected);
    },
  );

  // 【補足】別の Error で包まれ（cause に入り）、HTTP ステータスも無い認証エラーでも、kind='auth' から認識できること。
  it('recognizes a wrapped auth error frame without an HTTP status', () => {
    const cause = new ModelInferenceError('Invalid API key', {
      code: 'invalid_api_key',
      kind: 'auth',
      phase: 'before_output',
    });
    expect(
      resolveErrorPresentation(
        new Error('wrapper', { cause }),
        'custom-provider',
      ).fallbackMessage,
    ).toContain('credentials');
    expect(cause.code).toBe('invalid_api_key');
  });

  // 【補足】外側が AbortError（ユーザーの中断）なら、内側に認証エラーがあっても「中断」を優先して表示する。
  // 中断したのに「API キーを確認して」と出るとユーザーが混乱するため。
  it('keeps cancellation ahead of a nested credentials error', () => {
    const cause = new ModelInferenceError('Invalid API key', {
      code: 'invalid_api_key',
      kind: 'auth',
      status: 401,
      phase: 'before_output',
    });
    const error = Object.assign(new Error('Cancelled', { cause }), {
      name: 'AbortError',
    });
    expect(resolveErrorPresentation(error, 'custom-provider')).toEqual({
      fallbackMessage: 'Operation aborted',
    });
  });
});

// 【補足】describe 名の意味:「SDK のエラー表示」。SDK（プログラムから CLI を使う利用者）向け result の正規化と、
// 各種エラーの表示文言・コードの対応を網羅的に検証する。
describe('SDK 错误呈现', () => {
  // 【補足】SDK 利用者には、プロバイダーの診断文を加工せず errors にそのまま渡す（デバッグに必要なため）。
  it('keeps Provider diagnostic text raw for SDK consumers', () => {
    const error = new ModelInferenceError(
      'Malformed tool call stream: raw detail',
      {
        code: 'malformed_response',
        kind: 'protocol',
        phase: 'after_output',
      },
    );
    expect(
      normalizeSdkErrorResult({ ...failure, errors: [error.message] }, error),
    ).toMatchObject({
      error_code: error.code,
      errors: [error.message],
    });
  });

  // 【補足】テスト名の意味:「個人 Credits の業務コード 112 は、表示でも SDK result でも元の値を保つ」。
  // HTTP 403 から推測した別コードに置き換えず、'112' のまま、文言は「個人 Credits 不足」になること。
  it('个人 Credits 业务码 112 在展示和 SDK 结果中保持原值', () => {
    const error = new ModelInferenceError('Personal Credits exhausted', {
      kind: 'quota_exhausted',
      phase: 'before_output',
      code: '112',
      status: 403,
    });
    const presentation = resolveErrorPresentation(error, 'qoder');
    expect(presentation.displayErrorCode).toBe('112');
    expect(presentation.fallbackMessage).toContain('personal Credits');
    expect(buildTurnFailureResult('session', error)).toMatchObject({
      error_code: '112',
    });
    expect(
      normalizeSdkErrorResult({
        ...failure,
        error_code: getResultErrorCode(error),
        errors: [presentation.fallbackMessage],
      }),
    ).toMatchObject({ error_code: '112' });
  });

  it.each(['140', 'EXTERNAL_TOKEN_RATE_LIMITED'])(
    'Provider code %s survives presentation and SDK result without HTTP fallback',
    // 【補足】result に既に入っている汎用コード（10500 = HTTP 503 由来の内部コード）より、
    // エラーオブジェクトが持つプロバイダー固有コード（'140' など）を優先すること。
    (code) => {
      const error = new ModelInferenceError('HTTP 503', {
        code,
        kind: 'server',
        status: 503,
        phase: 'before_output',
      });
      expect(resolveErrorPresentation(error).displayErrorCode).toBe(code);
      expect(
        normalizeSdkErrorResult(
          { ...failure, error_code: 10500, errors: ['HTTP 503'] },
          error,
        ).error_code,
      ).toBe(code);
    },
  );

  // 【補足】プロバイダーがコードを返さなかった場合は、勝手にコードを作らずプロパティ自体を付けない。
  it('keeps a missing Provider code missing in SDK results', () => {
    const error = new ModelInferenceError('HTTP 503', {
      kind: 'server',
      status: 503,
      phase: 'before_output',
    });
    expect(resolveErrorPresentation(error)).not.toHaveProperty(
      'displayErrorCode',
    );
    expect(
      normalizeSdkErrorResult({ ...failure, errors: ['HTTP 503'] }, error),
    ).not.toHaveProperty('error_code');
  });

  // 【補足】モデルの出力が最大トークン数（max_output_tokens）に達して打ち切られた場合は、汎用の
  // 「リクエスト失敗」ではなく専用の文言と安定したコード 'max_output_tokens' を使い、内部診断文は出さない。
  it('max output tokens uses a dedicated safe fallback with its stable code', () => {
    const error = Object.assign(new Error('private provider diagnostic'), {
      code: 'max_output_tokens',
      error_code: 'max_output_tokens',
    });
    const presentation = resolveErrorPresentation(
      new Error('Display wrapper', { cause: error }),
    );
    expect(presentation.displayErrorCode).toBe('max_output_tokens');
    expect(presentation.fallbackMessage).not.toBe(REQUEST_FAILED_MESSAGE);
    expect(presentation.fallbackMessage).not.toContain(
      'private provider diagnostic',
    );
    expect(
      formatApiErrorDisplayMessage(
        presentation.displayErrorCode,
        presentation.fallbackMessage,
      ),
    ).toBe(`Configured: ${presentation.fallbackMessage}`);
  });

  it.each([
    ['EDQUOT', 'storage_insufficient', 'enough available disk space'],
    ['ENOSPC', 'storage_insufficient', 'enough available disk space'],
  ])('存储故障 %s 提供明确的环境错误文案', (code, expected, text) => {
    // 【補足】テスト名の意味:「ストレージ障害 %s には明確な環境エラー文言を出す」。
    // ディスク不足なら「ディスクの空き容量を確保して」と案内し、ファイルパス（/private/session.jsonl）は表示しない。
    // 表示文言から逆にエラーコードを判定できる（getResultErrorCodeFromMessages）ことも確認する。
    const error = Object.assign(
      new Error(`${code}: write failed, /private/session.jsonl`),
      { code },
    );
    const presentation = resolveErrorPresentation(error);
    expect(presentation.displayErrorCode).toBe(expected);
    expect(presentation.fallbackMessage).toContain(text);
    expect(presentation.fallbackMessage).not.toContain(
      '/private/session.jsonl',
    );
    expect(getResultErrorCodeFromMessages([presentation.fallbackMessage])).toBe(
      expected,
    );
  });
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
  ])('执行环境错误 %s 在呈现和 SDK result 中保留可读提示', (code, expected) => {
    // 【補足】テスト名の意味:「実行環境エラー %s は表示でも SDK result でも読める案内を保つ」。
    // 確認すること:
    //   1. 表示コードが分類コード（filesystem_access_denied 等）になり、パスは表示しない
    //   2. SDK result の errors が生メッセージから案内文に置き換わり、他の項目（duration_ms）は保たれる
    //   3. error_code だけあって errors が空でも、案内文を補う
    //   4. 同じエラーが AbortError に包まれていれば「中断」として扱う
    const error = Object.assign(
      new Error(`${code}: operation failed, open '/private/session'`),
      { code, syscall: 'open' },
    );
    const presentation = resolveErrorPresentation(error);
    expect(presentation.displayErrorCode).toBe(expected);
    expect(presentation.fallbackMessage).not.toContain('/private/session');
    expect(getResultErrorCodeFromMessages([presentation.fallbackMessage])).toBe(
      expected,
    );
    expect(
      normalizeSdkErrorResult({
        ...failure,
        errors: [error.message],
        duration_ms: 23,
      }),
    ).toMatchObject({
      error_code: expected,
      errors: [presentation.fallbackMessage],
      duration_ms: 23,
    });
    expect(
      normalizeSdkErrorResult({ ...failure, error_code: expected, errors: [] }),
    ).toMatchObject({
      error_code: expected,
      errors: [presentation.fallbackMessage],
    });
    const aborted = Object.assign(
      new Error('Operation aborted', { cause: error }),
      { name: 'AbortError' },
    );
    expect(resolveErrorPresentation(aborted)).toEqual({
      fallbackMessage: 'Operation aborted',
    });
  });
  it.each(['aborted_streaming', 'aborted_tools'])(
    '取消终态 %s 不从伴随的系统异常文本推断环境错误码',
    // 【補足】テスト名の意味:「中断で終わった状態 %s では、付随するシステム例外の文言から環境エラーコードを推測しない」。
    // ストリーミング中・ツール実行中の中断（terminal_reason）なら、errors に ENOMEM があっても error_code を付けない。
    (terminal_reason) => {
      const result = normalizeSdkErrorResult({
        ...failure,
        terminal_reason,
        errors: ['ENOMEM: not enough memory'],
      });
      expect(result).not.toHaveProperty('error_code');
      expect(result.terminal_reason).toBe(terminal_reason);
    },
  );
  it.each(['reasoning_only', 'no_visible_content'] as const)(
    '空补全（%s）使用专用文案与错误码，不走通用 500',
    // 【補足】テスト名の意味:「空の応答（%s）には専用の文言とエラーコードを使い、汎用の 500 にしない」。
    // EmptyAssistantCompletionError はモデルが思考（reasoning）だけ返した、または表示できる内容を何も返さなかった場合のエラー。
    // ModelInferenceError に包まれても同じ表示になることも確認する。
    (reason) => {
      const error = new EmptyAssistantCompletionError({
        reason,
        finishReason: 'end_turn',
        contentBlockCount: reason === 'reasoning_only' ? 1 : 0,
        reasoningBlockCount: reason === 'reasoning_only' ? 1 : 0,
        textCharacterCount: 0,
        model: 'auto',
        transport: 'legacy',
        serverRequestId: 'srv-empty-completion',
      });
      expect(resolveErrorPresentation(error)).toEqual({
        displayErrorCode: 'empty_assistant_completion',
        fallbackMessage: EMPTY_ASSISTANT_COMPLETION_MESSAGES[reason],
      });
      const wrapped = new ModelInferenceError('empty completion', {
        kind: 'unknown',
        phase: 'after_output',
        code: error.code,
        cause: error,
      });
      expect(resolveErrorPresentation(wrapped)).toEqual(
        resolveErrorPresentation(error),
      );
      expect(EMPTY_ASSISTANT_COMPLETION_MESSAGES[reason]).not.toBe(
        REQUEST_FAILED_MESSAGE,
      );
      // 专用错误码没有远端动态文案，展示文案必须原样保留。
      // （訳）専用エラーコードにはリモートから配信される動的文言が無いので、表示文言はそのまま保持されなければならない。
      expect(
        formatApiErrorDisplayMessage(
          resolveErrorPresentation(error).displayErrorCode,
          resolveErrorPresentation(error).fallbackMessage,
        ),
      ).toBe(`Configured: ${EMPTY_ASSISTANT_COMPLETION_MESSAGES[reason]}`);
    },
  );
  it.each([
    new Error('internal assertion failed'),
    new Error(''),
    null,
    undefined,
    { privateData: 'secret' },
  ])('未知异常有安全兜底：%s', (error) => {
    // 【補足】テスト名の意味:「未知の例外には安全なフォールバックがある」。
    // 内部のアサーション文言や、秘密情報を含みうる任意オブジェクトは表示せず、500 + 汎用文言にする。
    expect(resolveErrorPresentation(error)).toEqual({
      displayErrorCode: 500,
      fallbackMessage: REQUEST_FAILED_MESSAGE,
    });
  });
  // 【補足】テスト名の意味:「業務エラーコードを保持し、CLI 側で用意した文言を使う」。
  // 既知コード 122（請求グループのクレジット上限）は数値 122 に変換して CLI の文言を出す。
  // 未知コード 987654 の SDK result は error_code・errors・uuid を変更せずに通す。
  it('保留业务错误码并使用 CLI 文案', () => {
    expect(
      resolveErrorPresentation({
        providerCode: '122',
      }),
    ).toEqual({
      displayErrorCode: 122,
      fallbackMessage:
        'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue.',
    });
    expect(
      normalizeSdkErrorResult({
        ...failure,
        error_code: 987654,
        errors: ['Custom provider detail'],
        uuid: 'original',
      }),
    ).toMatchObject({
      error_code: 987654,
      errors: ['Custom provider detail'],
      uuid: 'original',
    });
  });
  // 【補足】テスト名の意味:「Credits 枯渇コード 130 は CLI の文言を使い、サーバーの原文をそのまま流さない」。
  it('Credits 耗尽码 130 使用 CLI 文案，不透传服务端原文', () => {
    expect(
      resolveErrorPresentation({
        providerCode: '130',
      }),
    ).toEqual({
      displayErrorCode: 130,
      fallbackMessage:
        'Your Credits have been exhausted. Please check your plan or contact your administrator.',
    });
    expect(getResultErrorCode({ providerCode: '130' })).toBe(130);
  });
  it.each(['USER_PHONE_EMPTY', 'EXTERNAL_TOKEN_RATE_LIMITED', 'constructor'])(
    '保留字符串业务码 %s，并使用安全兜底文案',
    // 【補足】テスト名の意味:「文字列の業務コード %s を保持し、安全なフォールバック文言を使う」。
    // 'constructor' が含まれるのは、コード→文言の対応表をプレーンオブジェクトで引くと
    // Object.prototype.constructor に誤ヒットする罠があるため（その回帰防止）。
    (code) => {
      expect(
        resolveErrorPresentation({
          providerCode: code,
        }),
      ).toEqual({
        displayErrorCode: code,
        fallbackMessage: REQUEST_FAILED_MESSAGE,
      });
      const result = normalizeSdkErrorResult({
        ...failure,
        error_code: code,
        errors: [],
        duration_ms: 123,
        session_id: 'original-session',
      });
      expect(result).toMatchObject({
        error_code: code,
        errors: [REQUEST_FAILED_MESSAGE],
        duration_ms: 123,
        session_id: 'original-session',
      });
    },
  );
  // 【補足】テスト名の意味:「無効なエラーコード %s にはフォールバック（500）を使う」。空文字・空白・NaN・Infinity。
  it.each(['', '  ', NaN, Infinity])('无效错误码 %s 使用兜底', (code) => {
    expect(
      normalizeSdkErrorResult({ ...failure, error_code: code }),
    ).toMatchObject({
      error_code: 500,
      errors: [REQUEST_FAILED_MESSAGE],
    });
  });
  it.each([
    ['Bad Request', 500],
    [JSON.stringify({ code: 400, message: 'raw-provider-detail' }), 500],
    [JSON.stringify({ message: 'raw-provider-detail' }), 500],
    [
      JSON.stringify({
        error: {
          message: 'raw-provider-detail',
          type: 'invalid_request_error',
        },
      }),
      500,
    ],
  ])(
    'HTTP 400 的正文和动态文案参数都不包含服务端原文：%s',
    // 【補足】テスト名の意味:「HTTP 400 では、表示本文にも動的文言（i18n）の引数にもサーバーの原文を含めない」。
    // 応答本文の形式（プレーン文字列・各種 JSON）によらず「リクエストが拒否された」という固定文言になり、
    // 元の Error の message 自体は書き換えない（ログ等で原因を追えるように）。
    (body, resultCode) => {
      const error = Object.assign(new Error(`HTTP 400: ${body}`), {
        code: 'http_error',
        status: 400,
      });
      const presentation = resolveErrorPresentation(error);
      expect(presentation.fallbackMessage).toBe(REQUEST_REJECTED_MESSAGE);
      expect(
        formatApiErrorDisplayMessage(
          presentation.displayErrorCode,
          presentation.fallbackMessage,
        ),
      ).toBe(`Configured: ${REQUEST_REJECTED_MESSAGE}`);
      expect(getResultErrorCode(error)).toBe(resultCode);
      expect(error.message).toContain(body);
    },
  );
  // 【補足】テスト名の意味:「未知の業務コードは保持するが、元のメッセージは外部に表示しない」。
  it('未知业务码保留，原始提示不对外展示', () => {
    const error = Object.assign(new Error('raw-provider-detail'), {
      providerCode: '987654',
    });
    expect(resolveErrorPresentation(error)).toEqual({
      displayErrorCode: 987654,
      fallbackMessage: REQUEST_FAILED_MESSAGE,
    });
    expect(getResultErrorCode(error)).toBe(987654);
  });
  it.each([[[]], [['']], [['  ', 'Unknown error', '[object Object]']]])(
    '空错误列表有稳定兜底：%s',
    // 【補足】テスト名の意味:「空のエラー一覧には安定したフォールバックがある」。
    // 空配列・空文字・'Unknown error' や '[object Object]' のような意味のない文言しか無い場合も 500 + 汎用文言にする。
    (errors) => {
      expect(normalizeSdkErrorResult({ ...failure, errors })).toMatchObject({
        error_code: 500,
        errors: [REQUEST_FAILED_MESSAGE],
      });
    },
  );
  // 【補足】テスト名の意味:「サーバー文言が無いコンテンツ拒否（HTTP 406）でも、拒否の案内を保つ」。
  // 406 はコンテンツフィルター（安全性チェック）で弾かれたことを示し、専用の CONTENT_FILTERED_MESSAGE を使う。
  it('保留没有服务端文案的内容拒绝提示', () => {
    expect(
      resolveErrorPresentation(
        Object.assign(new Error('HTTP 406'), { status: 406 }),
      ),
    ).toEqual({
      displayErrorCode: 406,
      fallbackMessage: CONTENT_FILTERED_MESSAGE,
    });
  });
  // 【補足】テスト名の意味:「中断をサービス障害に見せかけない」。errors は 'Operation aborted' で、error_code は付けない。
  it('取消不伪装成服务故障', () => {
    const result = normalizeSdkErrorResult({
      ...failure,
      terminal_reason: 'aborted_tools',
      errors: [],
    });
    expect(result.errors).toEqual(['Operation aborted']);
    expect(result).not.toHaveProperty('error_code');
    expect(
      resolveErrorPresentation(
        Object.assign(new Error('cancelled'), { name: 'AbortError' }),
      ),
    ).toEqual({ fallbackMessage: 'Operation aborted' });
  });
  // 【補足】テスト名の意味:「ターン数上限超過を識別し、未知のエラー扱いにしない」。
  // subtype 'error_max_turns'（エージェントのループ回数が上限に達した）には専用コード 47902 を付ける。
  it('识别超轮次而不归为未知错误', () => {
    expect(
      normalizeSdkErrorResult({
        ...failure,
        subtype: 'error_max_turns',
        errors: ['Turn limit reached'],
      }),
    ).toHaveProperty('error_code', 47902);
  });
  // 【補足】テスト名の意味:「成功の result と result 以外のイベントはそのまま返す」。
  // toBe（同一参照）で検査しているので、コピーすら作らないことを確認している。
  it('成功结果和非 result 事件保持原样', () => {
    const success = {
      ...failure,
      subtype: 'success',
      is_error: false,
      result: 'done',
    };
    expect(normalizeSdkErrorResult(success)).toBe(success);
    const message = { type: 'assistant' };
    expect(normalizeSdkErrorResult(message)).toBe(message);
  });
});

// 【補足】buildTurnFailureResult() は、ターン失敗時に SDK / ヘッドレス出力へ流す result イベントを作る。
describe('buildTurnFailureResult', () => {
  // 【補足】ターン失敗の result では具体的なエラー文（EPERM とパス）を result / errors にそのまま入れ、
  // error_code は分類コード（filesystem_access_denied）、uuid は新規生成の UUID 形式になること。
  // ※ 'C:\tmpsession.jsonl' の \t は JavaScript ではタブ文字になる（テスト上は任意の文字列として扱われる）。
  it('keeps the concrete turn error in the display field', () => {
    const error = Object.assign(
      new Error("EPERM: operation not permitted, open 'C:\tmpsession.jsonl'"),
      {
        code: 'EPERM',
        syscall: 'open',
        path: 'C:\tmpsession.jsonl',
      },
    );

    const result = buildTurnFailureResult('session-1', error);

    expect(result).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 'session-1',
      result: error.message,
    });
    expect(result.errors).toEqual([error.message]);
    expect(result).not.toHaveProperty('error_message');
    expect(result.error_code).toBe('filesystem_access_denied');
    expect(result.uuid).toMatch(/^[0-9a-f-]{36}$/);
  });

  // 【補足】汎用 500 への正規化より前に、既存の業務コード（providerCode 115）や
  // 認証コード（job_token_invalid）を拾って保持すること。
  it('preserves existing business and authentication codes before the 500 normalizer', () => {
    expect(
      buildTurnFailureResult(
        'session-business',
        Object.assign(new Error('quota exhausted'), {
          providerCode: '115',
          providerStatus: 429,
        }),
      ).error_code,
    ).toBe(115);
    expect(
      buildTurnFailureResult(
        'session-auth',
        Object.assign(new Error('host token rejected'), {
          code: 'job_token_invalid',
        }),
      ).error_code,
    ).toBe('job_token_invalid');
  });

  // 【補足】中断エラーには、原因（cause）にディスクフルがあってもエラーコードを付けない。
  it('never assigns a cancellation code', () => {
    const cancelled = Object.assign(
      new Error('Operation aborted', {
        cause: Object.assign(new Error('disk full'), {
          code: 'ENOSPC',
          syscall: 'write',
        }),
      }),
      { name: 'AbortError' },
    );
    expect(
      buildTurnFailureResult('session-cancel', cancelled),
    ).not.toHaveProperty('error_code');
  });

  // 【補足】qoderApiError.message（サーバーの説明）があれば error_message に入れ、
  // メッセージが空のエラーなら errors を ['Unknown error'] にすること。
  it('preserves the server explanation and falls back for an empty error', () => {
    const serverError = Object.assign(new Error('initialization failed'), {
      qoderApiError: { message: 'Service rejected initialization' },
    });

    expect(buildTurnFailureResult('session-2', serverError).error_message).toBe(
      'Service rejected initialization',
    );
    expect(buildTurnFailureResult('session-3', new Error('')).errors).toEqual([
      'Unknown error',
    ]);
  });
});
