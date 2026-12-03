/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部プロバイダーへの HTTP 通信の共通部分。
// - validateProviderBaseUrl(): 接続先 URL の安全性チェック（HTTPS 強制、資格情報やパス付き URL の拒否）
// - postJson(): JSON を POST し、サイズ上限付きで JSON 応答を読む
// 呼び出し元は providers.ts の各アダプター（GenericHttpSearchV1Adapter / Mem0CompatibleAdapter）。
// 外部サービスは信頼できない前提なので、リダイレクト追従禁止・応答サイズ上限・UTF-8 厳格デコードなど
// 防御的な実装になっている。

// 【補足】応答本文の最大サイズ（1 MiB）。巨大な応答でメモリを使い果たさないための上限。
export const MAX_RESPONSE_BYTES = 1024 * 1024;

// 【補足】応答が不正（リダイレクト、サイズ超過、JSON/UTF-8 として不正など）なことを表す内部用の例外。
class ProviderResponseError extends Error {
  constructor() {
    super('External context provider returned an invalid response.');
    this.name = 'ProviderResponseError';
  }
}

// 【補足】プロバイダーが 4xx/5xx を返したことを表す例外。HTTP ステータスを保持する。
// providers.ts の classifyWriteRejection() が、書き込みの「明確な拒否（failed）」と
// 「成否不明（unknown）」を区別するのに status を使う。
// `constructor(readonly status: number)` は引数プロパティ（parameter property）という TS の構文で、
// 同名の readonly フィールドを宣言して代入までしてくれる（Java の record コンポーネントに近い）。
export class ProviderHttpStatusError extends Error {
  constructor(readonly status: number) {
    super('External context provider rejected the request.');
    this.name = 'ProviderHttpStatusError';
  }
}

// 【補足】プロバイダーのベース URL（origin のみ）を検証して URL オブジェクトを返す。手順:
//   1. 制御文字・空白（コード 32 以下）、DEL（127）、バックスラッシュを含む文字列を拒否
//      （URL パーサーが黙って補正・除去する文字で、見た目と実際の接続先がずれるのを防ぐ）
//   2. URL として解析できるか確認
//   3. ユーザー名/パスワード、パス（"/" 以外）、クエリ、フラグメントを含むものを拒否
//   4. https: なら許可。http: はループバック（localhost / 127.0.0.1 / [::1]）か
//      allowInsecureHttp=true のときだけ許可（資格情報を平文でネットワークに流さないため）
// allowInsecureHttpHint は、拒否時のエラーメッセージに「allowInsecureHttp を設定すれば許可できる」
// というヒントを含めるかどうか（設定項目を持つ Mem0 互換プロバイダーだけが true を渡す）。
export function validateProviderBaseUrl(
  value: string,
  options?: { allowInsecureHttp?: boolean; allowInsecureHttpHint?: boolean },
): URL {
  if (
    [...value].some(
      (char) =>
        char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || char === '\\',
    )
  ) {
    throw new Error('Provider URL is invalid.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Provider URL is invalid.');
  }
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Provider URL must not contain credentials, path, query, or fragment.',
    );
  }
  if (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' &&
      (url.hostname === 'localhost' ||
        url.hostname === '127.0.0.1' ||
        url.hostname === '[::1]' ||
        options?.allowInsecureHttp === true))
  ) {
    return url;
  }
  throw new Error(
    options?.allowInsecureHttpHint === true && url.protocol === 'http:'
      ? 'Provider URL must use HTTPS or loopback HTTP; set "allowInsecureHttp": true to permit plain HTTP for this provider.'
      : 'Provider URL must use HTTPS or loopback HTTP.',
  );
}
// 【補足】JSON を POST して、応答を JSON として返す共通関数。手順:
//   1. fetch で送信。credentialHeader（authorization または x-api-key）に資格情報を載せる。
//      redirect: 'manual' でリダイレクトを自動追従しない（別ホストへ資格情報を送らないため）
//   2. 3xx は不正応答、4xx/5xx は ProviderHttpStatusError として扱う
//   3. Content-Length が上限超過なら本文を読まずに打ち切る
//   4. readBoundedBody() で上限付きに本文を読み、JSON.parse して返す
// 失敗時のメッセージは固定文言にし、URL や応答本文を含めない（ログ経由の情報漏えい防止）。
// 不要になった応答本文は cancelResponseBody() で破棄し、コネクションを解放する。
export async function postJson(input: {
  url: URL;
  credentialHeader: {
    name: 'authorization' | 'x-api-key';
    value: string;
  };
  body: unknown;
  signal: AbortSignal;
}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        [input.credentialHeader.name]: input.credentialHeader.value,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input.body),
      redirect: 'manual',
      signal: input.signal,
    });
  } catch {
    throw new Error('External context provider request did not complete.');
  }

  if (response.status >= 300 && response.status < 400) {
    cancelResponseBody(response);
    throw new ProviderResponseError();
  }
  if (!response.ok) {
    cancelResponseBody(response);
    throw new ProviderHttpStatusError(response.status);
  }

  const declaredLength = response.headers.get('content-length');
  if (
    declaredLength !== null &&
    Number.parseInt(declaredLength, 10) > MAX_RESPONSE_BYTES
  ) {
    cancelResponseBody(response);
    throw new ProviderResponseError();
  }

  let text: string;
  try {
    text = await readBoundedBody(response);
  } catch (error) {
    if (error instanceof ProviderResponseError) {
      throw error;
    }
    throw new Error('External context provider request did not complete.');
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderResponseError();
  }
}

// 【補足】応答本文のストリームを破棄する。`void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
// `?.` はオプショナルチェーンで、body が null なら何もしない。cancel 失敗は無視する。
function cancelResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

// 【補足】応答本文をチャンク単位で読み、合計が MAX_RESPONSE_BYTES を超えた時点で打ち切る。
// response.text() を使うと全量をメモリに読み込んでからしかサイズが分からないため、自前で読んでいる。
// 最後に TextDecoder の fatal: true で UTF-8 として厳密にデコードし、不正なバイト列はエラーにする。
async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) {
    throw new ProviderResponseError();
  }

  // getReader(), not `for await`: async-iterating a ReadableStream needs
  // [Symbol.asyncIterator] on the TYPE, and whether it is there depends on
  // which lib set the program resolves — @types/node's stream has it, the
  // DOM lib's needs lib.dom.asynciterable. That resolution flipped
  // underneath this file once: installing @types/jsdom at the root (#8693)
  // dragged lib.dom into this program and failed the build with TS2504 on
  // this exact line. The reader API types identically in every lib set, so
  // the build no longer depends on that resolution.
  //
  // 日本語
  // `for await` ではなく getReader() を使う理由: ReadableStream を非同期イテレート（for await）するには
  // その「型」に [Symbol.asyncIterator] が必要だが、それがあるかはプログラムが解決する lib の組み合わせ次第。
  // @types/node の stream 型にはあるが、DOM lib の型では lib.dom.asynciterable が必要になる。
  // 実際に一度この解決結果が変わったことがある: ルートに @types/jsdom を入れた（#8693）ことで
  // lib.dom がこのプログラムに取り込まれ、まさにこの行が TS2504 でビルドエラーになった。
  // reader API はどの lib でも同じ型になるので、ビルドがその解決結果に左右されなくなる。
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (value === undefined) {
        continue;
      }
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new ProviderResponseError();
      }
      chunks.push(value);
    }
  } finally {
    // Parity with `for await`, whose implicit iterator return() cancels the
    // stream when the loop exits early (the oversize throw above) and is
    // awaited before the error propagates — an immediate retry must not
    // overlap this response's still-settling teardown.
    //
    // 日本語
    // `for await` と同じ振る舞いにするための処理。`for await` はループを途中で抜けると
    // （上のサイズ超過での throw など）暗黙にイテレーターの return() を呼んでストリームをキャンセルし、
    // その完了を待ってからエラーを伝播させる。すぐに再試行した場合に、この応答の後始末（teardown）が
    // まだ終わっていない状態と重ならないよう、ここでも cancel を await する。
    // 【補足】finished が true（最後まで読んだ）ならキャンセル不要。どちらの場合もロックは解放する。
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new ProviderResponseError();
  }
}
