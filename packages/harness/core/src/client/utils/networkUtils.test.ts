/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isClientRequestFailurePhase,
  isPreRequestFailurePhase,
  isTlsCertRouteFailure,
  readNetworkFailurePhase,
  readNetworkFailurePhaseFromErrorCodes,
} from './networkUtils.js';
import { ProtocolLimitError } from '../../utils/protocol-limits.js';

// 【補足】このファイルの役割: networkUtils.ts の「ネットワーク失敗の段階（phase）判定」のテスト。
// readNetworkFailurePhase() はエラー（fetch / undici / Bun / gRPC など実行環境ごとに形が違う）から
// 'dns' / 'connect' / 'tls' / 'response_headers' / 'timeout' / 'abort' などの段階名を推定する。
// この結果は client/pipeline/valve/retryValve.ts（再試行判定）や provider/impl/customModelInference.ts
// （別アドレス・別経路へのフェイルオーバー判定）で使われる。
// 判定を誤ると「既に相手に届いた要求を再送して二重実行」や「直らないエラーを全経路で無駄に再試行」が起きるため、
// エラーコード・メッセージの組み合わせごとに期待する段階を細かく固定している。

// 【補足】Node.js の fetch（undici）は失敗時に TypeError('fetch failed') を投げ、本当の原因を
// cause プロパティに入れる。その形を再現するヘルパー。Object.assign で既存オブジェクトにプロパティを足している。

function fetchFailedWithCause(cause: Error): TypeError {
  return Object.assign(new TypeError('fetch failed'), { cause });
}

// 【補足】Node のシステムエラーのように code（例: 'ECONNREFUSED'）を持つ cause 付き fetch エラーを作るヘルパー。
function fetchFailedWithCode(code: string, message: string): TypeError {
  return fetchFailedWithCause(Object.assign(new Error(message), { code }));
}

describe('network-error-classifier', () => {
  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  // DOMException('TimeoutError') が直接でも cause に包まれていても 'timeout' と判定されることを確認。
  it.each([false, true])(
    'classifies a runtime TimeoutError as timeout (wrapped=%s)',
    (wrapped) => {
      const timeout = new DOMException('transport deadline', 'TimeoutError');
      expect(
        readNetworkFailurePhase(
          wrapped ? new Error('fetch failed', { cause: timeout }) : timeout,
        ),
      ).toBe('timeout');
    },
  );

  // 【補足】Bun 実行環境は接続拒否を code: 'ConnectionRefused' で表す。Node の ECONNREFUSED と同様に
  // 'connect' と判定され、コードだけを見る readNetworkFailurePhaseFromErrorCodes() でも同じ結果になること。
  it.each([false, true])(
    'classifies Bun ConnectionRefused as connect (wrapped=%s)',
    (wrapped) => {
      const cause = Object.assign(
        new TypeError(
          'Unable to connect. Is the computer able to access the url?',
        ),
        { code: 'ConnectionRefused' },
      );
      const error = wrapped ? new Error('request failed', { cause }) : cause;

      expect(readNetworkFailurePhase(error)).toBe('connect');
      expect(readNetworkFailurePhaseFromErrorCodes(error)).toBe('connect');
    },
  );

  // 【補足】逆に、コード無しで Bun の汎用メッセージだけでは 'connect' と決めつけない（誤判定防止）。
  it('does not infer a connect failure from generic Bun wording alone', () => {
    const error = new TypeError(
      'Unable to connect. Is the computer able to access the url?',
    );

    expect(readNetworkFailurePhase(error)).toBe('unknown');
    expect(readNetworkFailurePhaseFromErrorCodes(error)).toBeUndefined();
  });

  // 【補足】応答ヘッダーのサイズ上限超過（ProtocolLimitError）は cause に包まれていても 'protocol'。
  // 別アドレスに切り替えても直らないため、接続系の段階に分類してはいけない。
  it('keeps wrapped protocol limits out of address fallback', () => {
    const error = fetchFailedWithCause(
      new ProtocolLimitError(
        'HTTP response headers exceed 16384 bytes',
        'http_response_headers',
        16_384,
        16_385,
      ),
    );

    expect(readNetworkFailurePhase(error)).toBe('protocol');
  });

  // 【補足】プロキシへの接続タイムアウトは 'proxy_connect'。要求は相手に届いていないので
  // 送信前失敗（pre-request）扱いとなり、別経路へのフォールバックが許される。
  it('treats proxy connect timeout as a transport fallback reason', () => {
    const error = fetchFailedWithCause(
      new Error('proxy connect timed out after 65000ms'),
    );

    expect(readNetworkFailurePhase(error)).toBe('proxy_connect');
    expect(isPreRequestFailurePhase('proxy_connect')).toBe(true);
  });

  // 【補足】期限シグナル（deadlineSignal）が中断済みでも、エラー自体が ECONNREFUSED という具体的な
  // 原因を持つならそちら（'connect'）を優先する。原因がより正確に分かる情報を捨てないため。
  it('keeps concrete network phase when deadline also expires', () => {
    const deadline = new AbortController();
    deadline.abort(new DOMException('deadline', 'TimeoutError'));
    const error = fetchFailedWithCode('ECONNREFUSED', 'connection refused');

    expect(
      readNetworkFailurePhase(error, { deadlineSignal: deadline.signal }),
    ).toBe('connect');
  });

  // 【補足】具体的な原因が無い AbortError で、期限シグナルが中断済みなら 'timeout' と判定。
  it('classifies a pure deadline abort as timeout', () => {
    const deadline = new AbortController();
    deadline.abort(new DOMException('deadline', 'TimeoutError'));
    const error = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });

    expect(
      readNetworkFailurePhase(error, { deadlineSignal: deadline.signal }),
    ).toBe('timeout');
  });

  // 【補足】「Request timed out after …」は要求送信後に応答ヘッダーを待つ間のタイムアウトなので
  // 'response_headers'（＝相手に届いた可能性あり、安易に再送できない）となる。
  it('classifies local request timeout as response header timeout', () => {
    const error = fetchFailedWithCause(
      new Error('Request timed out after 120000ms'),
    );

    expect(readNetworkFailurePhase(error)).toBe('response_headers');
  });

  // 【補足】証明書検証エラーは 'tls' かつ isTlsCertRouteFailure() が true。その経路（ルート）の健全性を
  // 個別に記録し、他の経路と切り分ける（route-health isolation）ために使われる。
  it('identifies TLS certificate validation failures for route-health isolation', () => {
    const error = fetchFailedWithCode(
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'unable to verify the first certificate',
    );

    const phase = readNetworkFailurePhase(error);
    expect(phase).toBe('tls');
    expect(isTlsCertRouteFailure(phase, error)).toBe(true);
  });

  // 【補足】メッセージに "certificate" という単語が偶然含まれるだけのエラーは TLS 失敗としない。
  it('does not classify incidental certificate text as a TLS failure', () => {
    const error = new Error(
      'upstream certificate check pending, retry after capacity recovers',
    );

    expect(readNetworkFailurePhase(error)).toBe('unknown');
    expect(isTlsCertRouteFailure('tls', error)).toBe(false);
  });

  // 【補足】証明書系のエラーコードはメッセージに手掛かりが無くてもコードだけで 'tls' と判定できること。
  it.each([
    'CERT_HAS_EXPIRED',
    'CERT_UNTRUSTED',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  ])('classifies certificate code %s as TLS without message hints', (code) => {
    const error = fetchFailedWithCode(code, 'validation failed');

    const phase = readNetworkFailurePhase(error);
    expect(phase).toBe('tls');
    expect(isTlsCertRouteFailure(phase, error)).toBe(true);
  });

  // 【補足】TLS ハンドシェイクのタイムアウトは 'tls' だが証明書の問題ではないので、
  // 送信前失敗としてフォールバック可能、かつ証明書ルート失敗ではない、という区別を確認。
  it('keeps TLS handshake failures eligible for transport fallback', () => {
    const error = fetchFailedWithCode(
      'ERR_TLS_HANDSHAKE_TIMEOUT',
      'tls handshake timeout',
    );

    const phase = readNetworkFailurePhase(error);
    expect(phase).toBe('tls');
    expect(isPreRequestFailurePhase(phase)).toBe(true);
    expect(isTlsCertRouteFailure(phase, error)).toBe(false);
  });

  // 【補足】ホスト名に "ssl" が含まれていても、ECONNREFUSED なら 'connect'。メッセージの単語より
  // エラーコードを優先する。次のテストも同じ優先順位（コード > メッセージ）の確認。
  it('does not classify connection errors to ssl-named hosts as TLS failures', () => {
    const error = fetchFailedWithCode(
      'ECONNREFUSED',
      'connect ECONNREFUSED ssl-gw.internal:443',
    );

    expect(readNetworkFailurePhase(error)).toBe('connect');
  });

  it('keeps connection error codes above incidental certificate text', () => {
    const error = fetchFailedWithCode(
      'ECONNREFUSED',
      'connect ECONNREFUSED certificate gateway:443',
    );

    expect(readNetworkFailurePhase(error)).toBe('connect');
  });

  // 【補足】文脈の無い ETIMEDOUT は TCP 接続段階のタイムアウトとみなし 'connect'（フォールバック可）。
  it('treats a bare ETIMEDOUT as a connect failure eligible for fallback', () => {
    const error = fetchFailedWithCode('ETIMEDOUT', 'operation timed out');

    expect(readNetworkFailurePhase(error)).toBe('connect');
  });

  // 【補足】接続リセット系は「要求が相手に届いた後か前か」が曖昧。再送で二重実行になる危険を避けるため、
  // 安全側に倒して送信後（post-commit）の 'response_headers' と判定する（replay safety）。
  it.each(['ECONNRESET', 'ECONNABORTED', 'UND_ERR_SOCKET'])(
    'treats ambiguous socket code %s as post-commit for replay safety',
    (code) => {
      const error = fetchFailedWithCode(code, 'socket reset');

      expect(readNetworkFailurePhase(error)).toBe('response_headers');
    },
  );

  // 【補足】undici の SocketError（相手側が切断）が fetch failed に包まれず直接来た場合も同じ判定になること。
  it('classifies an unwrapped undici mid-stream peer close', () => {
    const error = Object.assign(new Error('other side closed'), {
      name: 'SocketError',
      code: 'UND_ERR_SOCKET',
    });

    expect(readNetworkFailurePhase(error)).toBe('response_headers');
    expect(readNetworkFailurePhaseFromErrorCodes(error)).toBe(
      'response_headers',
    );
  });

  // 【補足】エラーコードが無くても、相手側切断を示す定型メッセージから 'response_headers' と判定できること。
  it.each(['other side closed', 'socket connection was closed unexpectedly'])(
    'recognizes the socket close wording %s without an error code',
    (message) => {
      expect(readNetworkFailurePhase(new Error(message))).toBe(
        'response_headers',
      );
    },
  );

  // 【補足】readNetworkFailurePhaseFromErrorCodes() はコードだけで判定する関数なので、
  // メッセージからの推測はしない（判定できなければ undefined）。2 種類の関数の役割分担の確認。
  it('keeps the code-only classifier free of message fallbacks', () => {
    expect(
      readNetworkFailurePhaseFromErrorCodes(new Error('other side closed')),
    ).toBeUndefined();
    expect(
      readNetworkFailurePhaseFromErrorCodes(new TypeError('fetch failed')),
    ).toBeUndefined();
  });

  // 【補足】原因（cause）が無い 'fetch failed' だけでは送信前と断定せず 'unknown' にする（安全側）。
  it('does not assume a context-free fetch failure happened before send', () => {
    const error = new TypeError('fetch failed');

    expect(readNetworkFailurePhase(error)).toBe('unknown');
  });

  // 【補足】gRPC（grpc-js）は code: 14（UNAVAILABLE）とし、詳細をメッセージ内に埋め込む。
  // その中の "connect ECONNREFUSED" / "getaddrinfo ENOTFOUND" を拾って 'connect' / 'dns' と判定する。
  it('recognizes grpc-js connection failures embedded in status details', () => {
    const error = Object.assign(
      new Error(
        '14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 203.0.113.1:443',
      ),
      { code: 14 },
    );

    expect(readNetworkFailurePhase(error)).toBe('connect');
  });

  it('recognizes grpc-js DNS failures embedded in status details', () => {
    const error = Object.assign(
      new Error(
        '14 UNAVAILABLE: Name resolution failed for target: getaddrinfo ENOTFOUND api.example.com',
      ),
      { code: 14 },
    );

    expect(readNetworkFailurePhase(error)).toBe('dns');
  });

  // 【補足】同じ UNAVAILABLE でも「モデルの容量不足」のようなアプリ層の理由なら、IP レベルの失敗にはしない。
  it('keeps an application-level gRPC unavailable status out of IP failure phases', () => {
    const error = Object.assign(
      new Error('14 UNAVAILABLE: model capacity temporarily unavailable'),
      { code: 14 },
    );

    expect(readNetworkFailurePhase(error)).toBe('unknown');
  });

  // 【補足】ETIMEDOUT でもメッセージの文脈で段階が変わる: 要求タイムアウト → 'response_headers'、
  // TLS ハンドシェイク → 'tls'（次のテスト）。
  it('keeps ETIMEDOUT with request-timeout context in response headers', () => {
    const error = fetchFailedWithCode(
      'ETIMEDOUT',
      'Request timed out after 120000ms',
    );

    expect(readNetworkFailurePhase(error)).toBe('response_headers');
  });

  it('keeps ETIMEDOUT with TLS-handshake context in TLS', () => {
    const error = fetchFailedWithCode('ETIMEDOUT', 'TLS handshake timed out');

    expect(readNetworkFailurePhase(error)).toBe('tls');
  });

  it('classifies a non-ASCII header value as a local request-build failure', () => {
    // What a machine named "CLP毛衣" produces: undici refuses to build the
    // request, so this is not a network failure and must not read as one.
    //
    // 日本語
    // ホスト名が "CLP毛衣"（非 ASCII 文字を含む）のマシンで起きる例: undici は要求の組み立て自体を拒否する。
    // したがってネットワーク障害ではなく、ネットワーク障害として扱ってもいけない。
    // 【補足】HTTP ヘッダー値は ByteString（Latin-1 範囲）である必要があり、new Request() が TypeError を投げる。
    // それが 'request_build'（ローカルの要求組み立て失敗）と判定されることを確認する。
    let error: unknown;
    try {
      new Request('https://infer.example.com/chat', {
        headers: { 'Cosy-MachineHostname': 'CLP毛衣' },
      });
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(TypeError);
    expect(readNetworkFailurePhase(error)).toBe('request_build');
    expect(isClientRequestFailurePhase('request_build')).toBe(true);
  });

  // 【補足】同じ原因を Node は ERR_INVALID_CHAR コードで報告する。この形でも 'request_build' になること。
  it('classifies illegal header content reported by Node as request_build', () => {
    const error = fetchFailedWithCode(
      'ERR_INVALID_CHAR',
      'Invalid character in header content ["Cosy-MachineHostname"]',
    );

    expect(readNetworkFailurePhase(error)).toBe('request_build');
    expect(readNetworkFailurePhaseFromErrorCodes(error)).toBe('request_build');
  });

  it('classifies an invalid header value reported by Bun as request_build', () => {
    // Bun emits a code-less TypeError with this word order, which differs from
    // undici's ByteString message and Node's ERR_INVALID_CHAR errors.
    //
    // 日本語
    // Bun はコードの無い TypeError をこの語順で出す。undici の ByteString メッセージや
    // Node の ERR_INVALID_CHAR エラーとは形が異なるため、個別に認識する必要がある。
    const error = new TypeError(
      "Header 'Cosy-MachineHostname' has invalid value: 'CLP毛衣'",
    );

    expect(readNetworkFailurePhase(error)).toBe('request_build');
  });

  // 【補足】gRPC ではヘッダーに相当するメタデータ（metadata）の不正文字として報告される。これも 'request_build'。
  it('classifies gRPC metadata rejection as request_build', () => {
    const error = new Error(
      'Metadata value "CLP毛衣" contains illegal characters',
    );

    expect(readNetworkFailurePhase(error)).toBe('request_build');
  });

  it('keeps request_build out of pre-request address failover', () => {
    // Nothing was sent, but the failure is deterministic: replaying it on every
    // candidate route would only repeat the same local error.
    //
    // 日本語
    // 何も送信されていないが、失敗は決定的（何度やっても同じ）。候補経路すべてで再実行しても
    // 同じローカルエラーを繰り返すだけなので、送信前フェイルオーバーの対象にしない。
    expect(isPreRequestFailurePhase('request_build')).toBe(false);
  });

  // 【補足】本物のネットワーク障害（ECONNREFUSED）がクライアント側失敗と誤判定されないことの確認。
  it('leaves genuine network failures unclassified as request_build', () => {
    expect(
      readNetworkFailurePhase(
        fetchFailedWithCode('ECONNREFUSED', 'connection refused'),
      ),
    ).toBe('connect');
    expect(isClientRequestFailurePhase('connect')).toBe(false);
  });

  // 【補足】エラーに phase プロパティが明示されていれば、コード（ETIMEDOUT）より優先してそれを使う。
  // sseUtils.ts などが自前で付けた段階情報を失わないため。次のテストは cause の中にある場合。
  it('preserves an explicit stream-idle phase instead of treating it as connect', () => {
    const error = Object.assign(new Error('model stream idle timeout'), {
      code: 'ETIMEDOUT',
      phase: 'stream_idle',
    });

    expect(readNetworkFailurePhase(error)).toBe('stream_idle');
  });

  it('prefers a structured phase from a nested runtime cause', () => {
    const error = fetchFailedWithCause(
      Object.assign(new Error('operation timed out'), {
        code: 'ETIMEDOUT',
        phase: 'tls',
      }),
    );

    expect(readNetworkFailurePhase(error)).toBe('tls');
  });

  // 【補足】呼び出し元（ユーザー操作など）が中断した場合は 'abort'。フォールバックや再試行の対象にしない。
  it('does not map caller abort to fallback when caller signal is available', () => {
    const caller = new AbortController();
    caller.abort(new DOMException('user abort', 'AbortError'));
    const error = fetchFailedWithCause(
      Object.assign(new Error('request aborted'), { name: 'AbortError' }),
    );

    expect(
      readNetworkFailurePhase(error, { callerSignal: caller.signal }),
    ).toBe('abort');
  });

  // 【補足】AbortController.abort(reason) の reason は任意の値を取れる。普通の Error が理由でも、
  // 呼び出し元シグナルが中断済みなら 'unknown' ではなく 'abort' と判定する。
  it('treats an aborted caller signal as authoritative for a plain Error reason', () => {
    const caller = new AbortController();
    const reason = new Error('cancelled by caller');
    caller.abort(reason);

    expect(
      readNetworkFailurePhase(reason, { callerSignal: caller.signal }),
    ).toBe('abort');
  });

  // 【補足】ただし中断理由に phase（'first_payload'）が明示されていれば、'abort' よりそちらを優先する。
  it('preserves a structured first-payload timeout carried by the caller signal', () => {
    const caller = new AbortController();
    const reason = Object.assign(new Error('first payload timed out'), {
      code: 'ETIMEDOUT',
      phase: 'first_payload',
    });
    caller.abort(reason);

    expect(
      readNetworkFailurePhase(reason, { callerSignal: caller.signal }),
    ).toBe('first_payload');
  });

  // 【補足】送信前失敗（pre-request）とみなす段階の一覧を固定する。`as const` は配列要素を
  // リテラル型（'dns' など）として扱わせ、NetworkFailurePhase 型の引数に渡せるようにする TypeScript の構文。
  it.each(['dns', 'proxy_connect', 'connect', 'tls'] as const)(
    'treats %s as a pre-request failure phase',
    (phase) => {
      expect(isPreRequestFailurePhase(phase)).toBe(true);
    },
  );

  // 【補足】要求が相手に届いた可能性がある段階は送信前失敗に含めない（再送で二重実行になり得るため）。
  it.each([
    'request_write',
    'response_headers',
    'first_payload',
    'body',
    'timeout',
  ] as const)('does not treat %s as a pre-request failure phase', (phase) => {
    expect(isPreRequestFailurePhase(phase)).toBe(false);
  });
});
