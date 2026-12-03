/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  extractRememberErrorCode,
  extractRememberErrorDetails,
  extractRememberErrorStack,
  shouldSuppressRememberErrorDetails,
  workspaceMemoryFailureCode,
  workspaceMemoryFailureDiagnostics,
} from './workspace-remember-errors.js';

// 【補足】このファイルの役割: workspace-remember-errors.ts（ワークスペースメモリの remember/forget/dream 操作が
// 失敗したとき、エラーオブジェクトからエラーコード・詳細文字列・スタックトレースを安全に取り出す関数群）の単体テスト。
// 取り出した文字列はクライアントへの応答やログに出るため、主に次を検証する:
// 1. さまざまな形のエラー（code / data.errorKind / cause の入れ子 など）からコードや詳細を取り出せること
// 2. 認証情報（Bearer トークン、sk-/ghp_ 等の API キー、AWS キー、URL 内パスワード）が <redacted> に伏せられること。
//    特に、ゼロ幅文字・制御文字・特殊空白などの「見えない区切り」をトークンに挟んで伏せ字をすり抜ける手口にも対応していること
// 3. 循環参照・深すぎる cause 連鎖・getter が例外を投げる異常なオブジェクトでも落ちずにフォールバックすること
// 4. 長すぎる文字列はサロゲートペア（絵文字など）を壊さずに切り詰めること
// 呼び出し元は serve/workspace-remember.ts、serve/acp-http/dispatch.ts など。

// 【補足】エラーコードの抽出。見つからなければ既定の 'remember_failed'（または第 2 引数のフォールバック）を返す。
describe('extractRememberErrorCode', () => {
  // 【補足】code 直下、JSON-RPC 風の data.errorKind / data.code、cause の入れ子（2 段まで例示）のいずれからも取れること。
  it('extracts remember error codes from common error shapes', () => {
    expect(extractRememberErrorCode({ code: 'remember_queue_full' })).toBe(
      'remember_queue_full',
    );
    expect(
      extractRememberErrorCode({
        data: { errorKind: 'managed_memory_unavailable' },
      }),
    ).toBe('managed_memory_unavailable');
    expect(
      extractRememberErrorCode({ data: { code: 'remember_path_escape' } }),
    ).toBe('remember_path_escape');
    expect(
      extractRememberErrorCode({
        cause: { code: 'remember_timeout' },
      }),
    ).toBe('remember_timeout');
    expect(
      extractRememberErrorCode({
        cause: { cause: { code: 'remember_path_escape' } },
      }),
    ).toBe('remember_path_escape');
    expect(extractRememberErrorCode(new Error('boom'))).toBe('remember_failed');
    expect(extractRememberErrorCode(new Error('boom'), 'forget_failed')).toBe(
      'forget_failed',
    );
  });

  // 【補足】cause を 60 段つないだ先のコードは、探索深さの上限（50）を超えるため拾わずフォールバックすること。
  // 異常に深い（悪意ある）エラーで処理が長引くのを防ぐ。
  it('limits cause traversal depth', () => {
    const root: Record<string, unknown> = {};
    let current = root;
    for (let index = 0; index < 60; index += 1) {
      const next: Record<string, unknown> = {};
      current['cause'] = next;
      current = next;
    }
    current['code'] = 'too_deep';

    expect(extractRememberErrorCode(root)).toBe('remember_failed');
  });

  // 【補足】Proxy を使い、どのプロパティを読んでも例外を投げる異常なエラーオブジェクトを模擬する。
  // その場合もフォールバックコード（'dream_failed'）を返し、抽出失敗はコールバックで報告されること。
  it('falls back when code extraction throws', () => {
    const extractionErrors: Array<{ target: string; message: string }> = [];
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('code getter failed');
        },
      },
    );

    expect(
      workspaceMemoryFailureCode(err, 'dream_failed', (target, cause) =>
        extractionErrors.push({
          target,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      ),
    ).toBe('dream_failed');
    expect(extractionErrors).toEqual([
      { target: 'code', message: 'code getter failed' },
    ]);
  });

  // 【補足】報告用のコールバック（ロガー）自体が例外を投げても、フォールバック結果は変わらないこと。
  it('keeps fallback behavior when code extraction logging throws', () => {
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('code getter failed');
        },
      },
    );

    expect(
      workspaceMemoryFailureCode(err, 'dream_failed', () => {
        throw new Error('logger failed');
      }),
    ).toBe('dream_failed');
  });
});

// 【補足】クライアントに見せる詳細文字列の抽出。無害化（伏せ字・制御文字除去・長さ制限）も合わせて検証する。
describe('extractRememberErrorDetails', () => {
  // 【補足】Error.message、data.details、data（文字列）、data.message、cause、素の文字列など多様な形から取り出せること。
  // data が 'ERR_BRIDGE_INTERNAL' のようなコード風の文字列なら message の方を優先する点にも注意。
  it('extracts details from common error shapes', () => {
    expect(extractRememberErrorDetails(new Error('boom'))).toBe('boom');
    expect(
      extractRememberErrorDetails({
        data: { details: 'agent stopped because max turns exceeded' },
      }),
    ).toBe('agent stopped because max turns exceeded');
    expect(extractRememberErrorDetails({ data: 'raw data detail' })).toBe(
      'raw data detail',
    );
    expect(
      extractRememberErrorDetails({
        data: 'ERR_BRIDGE_INTERNAL',
        message: 'Connection to memory service refused',
      }),
    ).toBe('Connection to memory service refused');
    expect(
      extractRememberErrorDetails({
        data: { message: 'provider rejected the request' },
      }),
    ).toBe('provider rejected the request');
    expect(
      extractRememberErrorDetails({
        cause: new Error('nested failure reason'),
      }),
    ).toBe('nested failure reason');
    expect(extractRememberErrorDetails({ cause: 'string cause reason' })).toBe(
      'string cause reason',
    );
    expect(extractRememberErrorDetails('raw string error')).toBe(
      'raw string error',
    );
  });

  // 【補足】ブリッジ（ACP 子プロセス）が付けた具体的な data.details を、汎用の message より優先すること。
  it('prefers bridge details over generic messages', () => {
    expect(
      extractRememberErrorDetails({
        data: { details: 'specific bridge reason' },
        message: 'generic message',
      }),
    ).toBe('specific bridge reason');
  });

  // 【補足】最も基本的な伏せ字: 「Authorization: Bearer <トークン>」のトークン部分が <redacted> に置き換わること。
  it('redacts credentials before exposing details', () => {
    const details = extractRememberErrorDetails(
      new Error('Authorization: Bearer secret-token-value'),
    );

    expect(details).toBe('Authorization: <redacted>');
    expect(details).not.toContain('secret-token-value');
  });

  // 【補足】ここから下は伏せ字（redaction）のすり抜け対策の検証が続く。
  // ソフトハイフン（\u00ad）、ゼロ幅スペース（\u200b）などの不可視文字を「Bearer」とトークンの間に挟んでも検出できること。
  it('normalizes hidden separators before redacting credentials', () => {
    for (const separator of [
      '\u00ad',
      '\u061c',
      '\u180e',
      '\u200b',
      '\u2060',
      '\u2064',
    ]) {
      const details = extractRememberErrorDetails(
        new Error(`Authorization: Bearer${separator}secret-token-value`),
      );

      expect(details).toBe('Authorization: <redacted>');
      expect(details).not.toContain('secret-token-value');
    }
  });

  // 【補足】不可視文字をトークン値の途中に挟んだ場合も、トークン全体（前半・後半とも）が伏せられること。
  it('redacts credentials with hidden separators inside token values', () => {
    for (const separator of [
      '\u00ad',
      '\u061c',
      '\u180e',
      '\u200b',
      '\u2060',
      '\u2064',
    ]) {
      const details = extractRememberErrorDetails(
        new Error(`Authorization: Bearer secret${separator}token-value`),
      );

      expect(details).toBe('Authorization: <redacted>');
      expect(details).not.toContain('secret');
      expect(details).not.toContain('token-value');
    }
  });

  // 【補足】以下の一連のテストは、区切りの種類（制御文字 \x01、特殊空白、不可視文字など）や
  // トークンの種類（Bearer、sk- 等の素のトークン、AWS キー、key=value 形式、環境変数形式、QQBot）を変えた同種の検証。
  it('redacts bearer tokens split by control characters', () => {
    const details = extractRememberErrorDetails(
      new Error('Authorization: Bearer secret\x01token-value'),
    );

    expect(details).toBe('Authorization: <redacted>');
    expect(details).not.toContain('secret');
    expect(details).not.toContain('token-value');
  });

  it('redacts bearer tokens split by unicode space separators', () => {
    for (const separator of [
      '\u00a0',
      '\u1680',
      '\u2000',
      '\u2009',
      '\u200a',
      '\u202f',
      '\u205f',
      '\u3000',
    ]) {
      const details = extractRememberErrorDetails(
        new Error(`Bearer sk-AAAAAAAAAA${separator}BBBBBBBBBBBBBBB`),
      );

      expect(details).toBe('Bearer <redacted>');
      expect(details).not.toContain('AAAAAAAAAA');
      expect(details).not.toContain('BBBBBBBBBBBBBBB');
    }
  });

  it('redacts bearer tokens after unicode space separators', () => {
    for (const separator of ['\u00a0', '\u2009', '\u202f']) {
      const details = extractRememberErrorDetails(
        new Error(`Bearer${separator}secret-token-value`),
      );

      expect(details).toBe('Bearer <redacted>');
      expect(details).not.toContain('secret-token-value');
    }
  });

  // 【補足】特殊空白（ノーブレークスペース等）は通常の空白に置き換えるだけで、単語同士をくっつけないこと（誤検出による文の破壊を防ぐ）。
  it('normalizes unicode space separators without collapsing words', () => {
    const details = extractRememberErrorDetails(
      new Error('missing column\u00a0name'),
    );

    expect(details).toBe('missing column name');
  });

  it('redacts bare tokens split by invisible characters', () => {
    const details = extractRememberErrorDetails(
      new Error('OpenAI key sk-AAAAAAAAAA\u2062BBBBBBBBBBBBBBB'),
    );

    expect(details).toBe('OpenAI key sk-<redacted>');
    expect(details).not.toContain('AAAAAAAAAA');
    expect(details).not.toContain('BBBBBBBBBBBBBBB');
  });

  // 【補足】GitHub（ghp_ 等）・GitLab（glpat-）・Slack（xoxb-/xoxp-）など既知の接頭辞を持つトークンの検出。
  it('redacts platform tokens split by invisible characters', () => {
    for (const prefix of [
      'ghp_',
      'gho_',
      'ghs_',
      'ghu_',
      'github_pat_',
      'glpat-',
      'xoxb-',
      'xoxp-',
    ]) {
      const details = extractRememberErrorDetails(
        new Error(`Platform token ${prefix}AAAAAAAAAA\u200bBBBBBBBBBBBBBBB`),
      );

      expect(details).toBe('Platform token <redacted>');
      expect(details).not.toContain('AAAAAAAAAA');
      expect(details).not.toContain('BBBBBBBBBBBBBBB');
    }
  });

  it('redacts platform tokens split by unicode space separators', () => {
    const details = extractRememberErrorDetails(
      new Error('Platform token ghp_AAAAAAAAAA\u00a0BBBBBBBBBBBBBBB'),
    );

    expect(details).toBe('Platform token <redacted>');
    expect(details).not.toContain('AAAAAAAAAA');
    expect(details).not.toContain('BBBBBBBBBBBBBBB');
  });

  it('redacts AWS access keys split by credential separators', () => {
    for (const separator of ['\x01', '\u00a0', '\u200b']) {
      const details = extractRememberErrorDetails(
        new Error(`AWS key AKIA12345678${separator}90123456`),
      );

      expect(details).toBe('AWS key <redacted>');
      expect(details).not.toContain('12345678');
      expect(details).not.toContain('90123456');
    }
  });

  it('redacts secret assignments split by credential separators', () => {
    for (const separator of ['\x01', '\u00a0', '\u200b']) {
      const details = extractRememberErrorDetails(
        new Error(`token=aaaaaaaaaa${separator}bbbbbbbb`),
      );

      expect(details).toBe('token=<redacted>');
      expect(details).not.toContain('aaaaaaaaaa');
      expect(details).not.toContain('bbbbbbbb');
    }
  });

  it('redacts env secret assignments split by credential separators', () => {
    const details = extractRememberErrorDetails(
      new Error('QWEN_DAEMON_TOKEN=AAAAAAAAAA\u00a0BBBBBBBB'),
    );

    expect(details).toBe('QWEN_DAEMON_TOKEN=<redacted>');
    expect(details).not.toContain('AAAAAAAAAA');
    expect(details).not.toContain('BBBBBBBB');
  });

  // 【補足】接続文字列 scheme://user:password@host の user:password 部分が伏せられ、ホスト以降は残ること。
  it('redacts URL credentials split by credential separators', () => {
    for (const separator of ['\x01', '\u00a0', '\u200b']) {
      const details = extractRememberErrorDetails(
        new Error(
          `postgresql://admin:S3cret${separator}P4ssw0rd@db.internal:5432/mydb`,
        ),
      );

      expect(details).toBe('postgresql://<redacted>@db.internal:5432/mydb');
      expect(details).not.toContain('admin');
      expect(details).not.toContain('S3cret');
      expect(details).not.toContain('P4ssw0rd');
    }
  });

  it('redacts bare bearer tokens separated by invisible characters', () => {
    const details = extractRememberErrorDetails(
      new Error('Bearer\u200BeyJhbGciOiABCDEFGHIJKLMN'),
    );

    expect(details).toBe('Bearer <redacted>');
    expect(details).not.toContain('eyJhbGciOiABCDEFGHIJKLMN');
  });

  it('redacts QQBot tokens separated by invisible characters', () => {
    const details = extractRememberErrorDetails(
      new Error('QQBot\u200Bsecret-token-value'),
    );

    expect(details).toBe('QQBot <redacted>');
    expect(details).not.toContain('secret-token-value');
  });

  it('normalizes line separators before redacting credentials', () => {
    for (const separator of ['\u2028', '\u2029']) {
      const details = extractRememberErrorDetails(
        new Error(`Authorization: Bearer${separator}secret-token-value`),
      );

      expect(details).toBe('Authorization: <redacted>');
      expect(details).not.toContain('secret-token-value');
    }
  });

  // 【補足】双方向テキスト（bidi）の分離制御文字（\u2066〜\u2069）も区切りとして扱えること。
  it('normalizes bidi isolation characters before redacting credentials', () => {
    for (const separator of ['\u2066', '\u2067', '\u2068', '\u2069']) {
      const details = extractRememberErrorDetails(
        new Error(`Authorization: Bearer${separator}secret-token-value`),
      );

      expect(details).toBe('Authorization: <redacted>');
      expect(details).not.toContain('secret-token-value');
    }
  });

  it('normalizes BOM before redacting credentials', () => {
    const details = extractRememberErrorDetails(
      new Error('Authorization: Bearer\ufeffsecret-token-value'),
    );

    expect(details).toBe('Authorization: <redacted>');
    expect(details).not.toContain('secret-token-value');
  });

  // 【補足】改行やタブなどの制御文字は空白に置き換え、詳細を 1 行の文字列にすること（ログや UI の表示崩れ・偽装を防ぐ）。
  it('sanitizes control characters', () => {
    expect(extractRememberErrorDetails(new Error('line1\nline2\ttab'))).toBe(
      'line1 line2 tab',
    );
  });

  // 【補足】無害化した結果が空になったら、空文字ではなく undefined（詳細なし）を返すこと。
  it('omits empty details after sanitization', () => {
    expect(extractRememberErrorDetails(new Error('\u200b'))).toBeUndefined();
  });

  // 【補足】自分自身を cause に持つ循環参照でも無限ループにならないこと。
  it('guards against circular causes', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['cause'] = cyclic;

    expect(extractRememberErrorDetails(cyclic)).toBeUndefined();
  });

  // 【補足】コード抽出と同じく、詳細抽出でも cause を辿る深さに上限があり、60 段先のメッセージは拾わないこと。
  it('limits cause traversal depth', () => {
    const root: Record<string, unknown> = {};
    let current = root;
    for (let index = 0; index < 60; index += 1) {
      const next: Record<string, unknown> = {};
      current['cause'] = next;
      current = next;
    }
    current['message'] = 'too deep';

    expect(extractRememberErrorDetails(root)).toBeUndefined();
  });

  // 【補足】1000 文字を超える詳細は「... [truncated]」付きで、ちょうど 1000 文字に切り詰められること。
  it('caps long details', () => {
    const details = extractRememberErrorDetails(new Error('x'.repeat(1100)));

    expect(details).toMatch(/^x+\.{3} \[truncated\]$/);
    expect(details).toHaveLength(1000);
  });

  // 【補足】切れ目が絵文字（UTF-16 で 2 コード単位のサロゲートペア）の途中に来る場合は、
  // その絵文字ごと落とすので 999 文字になる（片割れの文字化けを残さない）。
  it('does not split surrogate pairs when capping long details', () => {
    const details = extractRememberErrorDetails(
      new Error(`${'x'.repeat(984)}${'😀'.repeat(100)}`),
    );

    expect(details).toBe(`${'x'.repeat(984)}... [truncated]`);
    expect(details).toHaveLength(999);
  });

  // 【補足】切れ目がちょうどサロゲートペアの直前に来る場合は、手前の文字を余計に削らず 1000 文字ちょうどになること（境界値の確認）。
  it('keeps the full prefix when the cut point falls before a surrogate pair', () => {
    const details = extractRememberErrorDetails(
      new Error(`${'x'.repeat(985)}${'😀'.repeat(100)}`),
    );

    expect(details).toBe(`${'x'.repeat(985)}... [truncated]`);
    expect(details).toHaveLength(1000);
  });
});

// 【補足】ログ用のスタックトレース抽出。詳細と同じく伏せ字・長さ制限を行うが、改行やタブは残して読みやすさを保つ。
describe('extractRememberErrorStack', () => {
  // 【補足】スタックでも認証情報は伏せ字にし、改行 + タブ（\n\tat ...）は残し、全体を 1000 文字に制限すること。
  it('redacts and caps error stacks before logging', () => {
    const err = new Error('Authorization: Bearer secret-token-value');
    err.stack = `Error: Authorization: Bearer secret-token-value\n\tat handler (/workspace/file.ts:1:1)\n${'x'.repeat(1100)}`;

    const stack = extractRememberErrorStack(err);

    expect(stack).toContain('Authorization: <redacted>');
    expect(stack).toContain('\n\tat handler');
    expect(stack).not.toContain('secret-token-value');
    expect(stack).toHaveLength(1000);
  });

  // 【補足】Windows 由来の改行（\r\n）を壊さずそのまま残すこと。
  it('preserves CRLF stack line endings before logging', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\r\n\tat handler (/workspace/file.ts:1:1)';

    const stack = extractRememberErrorStack(err);

    expect(stack).toBe('Error: boom\r\n\tat handler (/workspace/file.ts:1:1)');
  });

  it('normalizes unicode space separators in stacks without collapsing words', () => {
    const err = new Error('boom');
    err.stack =
      'Error: missing column\u202fname\n\tat handler (/workspace/file.ts:1:1)';

    const stack = extractRememberErrorStack(err);

    expect(stack).toBe(
      'Error: missing column name\n\tat handler (/workspace/file.ts:1:1)',
    );
  });

  it('redacts stack bearer tokens split by control characters', () => {
    const err = new Error('Authorization: Bearer secret\x01token-value');
    err.stack =
      'Error: Authorization: Bearer secret\x01token-value\n\tat handler (/workspace/file.ts:1:1)';

    const stack = extractRememberErrorStack(err);

    expect(stack).toContain('Authorization: <redacted>');
    expect(stack).not.toContain('secret');
    expect(stack).not.toContain('token-value');
  });
});

// 【補足】workspaceMemoryFailureDiagnostics() は details（クライアント向け）と debugDetails（ログ向け）をまとめて作る。
// 各抽出が例外を投げてもフォールバック値で診断情報を返し、失敗した対象（'details' / 'stack'）をコールバックで報告することを検証する。
describe('workspaceMemoryFailureDiagnostics', () => {
  // 【補足】詳細の抽出が例外を投げたら、debugDetails を '<details unavailable>' にし、失敗対象 'details' を報告すること。
  it('falls back when detail extraction throws', () => {
    const extractionErrors: Array<{ target: string; message: string }> = [];
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('detail getter failed');
        },
      },
    );

    const diagnostics = workspaceMemoryFailureDiagnostics(
      err,
      (target, cause) =>
        extractionErrors.push({
          target,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    );

    expect(diagnostics).toEqual({ debugDetails: '<details unavailable>' });
    expect(extractionErrors).toEqual([
      { target: 'details', message: 'detail getter failed' },
    ]);
  });

  it('keeps fallback diagnostics when detail extraction logging throws', () => {
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('detail getter failed');
        },
      },
    );

    const diagnostics = workspaceMemoryFailureDiagnostics(err, () => {
      throw new Error('logger failed');
    });

    expect(diagnostics).toEqual({ debugDetails: '<details unavailable>' });
  });

  // 【補足】本物の Error を Proxy で包み、stack の読み取りだけ例外を投げるようにしている。
  // その場合も message 由来の details は取れ、stack の抽出失敗だけが報告されること。
  // Reflect.get は「元のオブジェクトの通常のプロパティ取得」をそのまま行う標準 API。
  it('falls back when stack extraction throws', () => {
    const extractionErrors: Array<{ target: string; message: string }> = [];
    const err = new Proxy(new Error('boom'), {
      get(target, property, receiver) {
        if (property === 'stack') {
          throw new Error('stack getter failed');
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const diagnostics = workspaceMemoryFailureDiagnostics(
      err,
      (target, cause) =>
        extractionErrors.push({
          target,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    );

    expect(diagnostics).toEqual({
      details: 'boom',
      debugDetails: 'boom',
    });
    expect(extractionErrors).toEqual([
      { target: 'stack', message: 'stack getter failed' },
    ]);
  });

  it('keeps fallback diagnostics when stack extraction logging throws', () => {
    const err = new Proxy(new Error('boom'), {
      get(target, property, receiver) {
        if (property === 'stack') {
          throw new Error('stack getter failed');
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const diagnostics = workspaceMemoryFailureDiagnostics(err, () => {
      throw new Error('logger failed');
    });

    expect(diagnostics).toEqual({
      details: 'boom',
      debugDetails: 'boom',
    });
  });
});

// 【補足】特定の公開エラー（例: managed_memory_unavailable）では、内部事情を漏らさないよう詳細をクライアントに返さない。
describe('shouldSuppressRememberErrorDetails', () => {
  it('suppresses details only for configured public errors', () => {
    expect(
      shouldSuppressRememberErrorDetails('managed_memory_unavailable'),
    ).toBe(true);
    expect(shouldSuppressRememberErrorDetails('remember_failed')).toBe(false);
  });
});
