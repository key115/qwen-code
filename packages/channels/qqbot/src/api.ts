/**
 * QQ Bot HTTP API client.
 *
 * Encapsulates all REST calls to the QQ Bot API:
 *  - Access token issuance
 *  - WebSocket Gateway URL resolution
 *  - Message sending (text / markdown)
 *  - Message recall
 *  - Rich-media (image / video / voice / file) upload
 *
 * 日本語
 * QQ Bot の HTTP API クライアント。
 *
 * QQ Bot API へのすべての REST 呼び出しをカプセル化する:
 *  - アクセストークンの発行
 *  - WebSocket ゲートウェイ URL の解決
 *  - メッセージ送信（テキスト / markdown）
 *  - メッセージの撤回（recall）
 *  - リッチメディア（画像 / 動画 / 音声 / ファイル）のアップロード
 */

// 【補足】このファイルの役割: QQ Bot プラットフォームとの HTTP 通信を担う関数群（状態を持たない）。
// 主な呼び出し元は packages/channels/qqbot/src/QQChannel.ts:
//  - fetchToken() → fetchAccessToken()、ゲートウェイ接続 → fetchGatewayUrl()
//  - ストリーミング返信や cron 送信 → sendQQMessage()
//  - sendQQMedia()（file-tools.ts の qq_send_file などから利用）→ uploadQQRichMedia()
//  - requestModerationApi()（moderation-tools.ts のグループ管理ツールから利用）→ requestQQApi()
// 認証ヘッダーは `Authorization: QQBot <accessToken>` 形式。fetch はすべてタイムアウト付き。
// 【補足】【注意: 実装との差異】冒頭の英語コメントは「メッセージ撤回」を挙げているが、撤回専用の関数は
// このファイルには無く、汎用の requestQQApi() を通して呼び出し側（QQChannel.ts）でパスを組み立てる形になっている。

import { createHash } from 'node:crypto';

// 【補足】トークン発行 URL と、本番／サンドボックスの API ホスト（index.ts の sandbox 設定で切り替え）。
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_HOST = 'https://api.sgroup.qq.com';
const SANDBOX_HOST = 'https://sandbox.api.sgroup.qq.com';

/** Standard fetch timeout to avoid hanging on network failures. （ネットワーク障害時にハングしないための標準 fetch タイムアウト（15 秒）） */
const FETCH_TIMEOUT = 15_000;

// 【補足】アクセストークンと有効期間（秒）。QQChannel.ts は expiresIn から期限を計算し、
// 期限前にトークンを再取得するタイマーを設定する（scheduleTokenRefresh）。
export interface TokenResponse {
  accessToken: string;
  expiresIn: number;
}

/**
 * Obtain an access token via appId + clientSecret.
 * Throws on HTTP errors or missing token in the response.
 *
 * 日本語
 * appId + clientSecret でアクセストークンを取得する。
 * HTTP エラーやレスポンスにトークンが無い場合は例外を投げる。
 * 【補足】API のリクエストボディではキー名が `clientSecret` だが、このコードベースでは appSecret と呼んでいる。
 * expires_in が無い場合は 7200 秒（2 時間）とみなす。
 */
export async function fetchAccessToken(
  appId: string,
  appSecret: string,
): Promise<TokenResponse> {
  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });

  if (!resp.ok) {
    // 【補足】失敗時もレスポンス本体を cancel() して接続を解放する。cancel 自体の失敗は無視する。
    await resp.body?.cancel().catch(() => {});
    process.stderr.write(`[QQ] Token request failed (HTTP ${resp.status})\n`);
    throw new Error(`QQ Bot token request failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error('QQ Bot token response missing access_token');
  }
  return {
    accessToken: data.access_token,
    expiresIn: data.expires_in ?? 7200,
  };
}

/**
 * Validate the WebSocket Gateway URL to enforce TLS and known hostname.
 * - Enforces wss:// protocol (hard boundary — throws on non-wss).
 * - Rejects hostnames outside `*.qq.com` (hard boundary).
 *
 * The QQ Bot Open Platform documents all endpoints under qq.com domains
 * (api.sgroup.qq.com, sandbox.api.sgroup.qq.com, bots.qq.com). Broader
 * suffixes like *.tencentcs.com would accept attacker-controlled Tencent
 * Cloud API Gateway default domains, creating a token-exfiltration vector
 * if /gateway is tampered with or misdirected.
 *
 * 日本語
 * WebSocket ゲートウェイ URL を検証し、TLS と既知のホスト名を強制する。
 * - wss:// プロトコルを強制する（厳格な境界 — wss 以外なら例外を投げる）。
 * - `*.qq.com` 以外のホスト名を拒否する（厳格な境界）。
 *
 * QQ Bot オープンプラットフォームは全エンドポイントを qq.com ドメイン配下として文書化している
 * （api.sgroup.qq.com、sandbox.api.sgroup.qq.com、bots.qq.com）。*.tencentcs.com のような
 * より広いサフィックスを許すと、攻撃者が管理できる Tencent Cloud API Gateway の既定ドメインを
 * 受け入れてしまい、/gateway が改ざんされたり誤誘導されたりした場合にトークン流出の経路になる。
 * 【補足】ゲートウェイ接続後に IDENTIFY でアクセストークンを送るため、接続先の検証が重要になる。
 * 戻り値は URL 内のユーザー名・パスワード（userinfo 部）を取り除いた正規化済み URL。
 */
export function validateGatewayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'wss:') {
      throw new Error(
        `QQ Bot gateway URL must use wss:// protocol, got: ${parsed.protocol}`,
      );
    }
    // Hard reject: only allow documented QQ gateway hostnames
    // 日本語: 厳格に拒否する。文書化された QQ ゲートウェイのホスト名のみ許可する。
    if (!parsed.hostname.toLowerCase().endsWith('.qq.com')) {
      throw new Error(
        `QQ Bot gateway URL has unexpected hostname: ${parsed.hostname} (expected *.qq.com)`,
      );
    }
    const clean = new URL(url);
    clean.username = '';
    clean.password = '';
    return clean.href;
  } catch (e) {
    // 【補足】new URL() は不正な文字列に対して TypeError を投げる。それだけを分かりやすい
    // メッセージに置き換え、上で投げた検証エラーはそのまま再送出する。
    if (e instanceof TypeError) {
      throw new Error('QQ Bot gateway URL is not a valid URL');
    }
    throw e;
  }
}

/**
 * Resolve the WebSocket Gateway URL.
 * Throws on HTTP errors or missing URL in the response.
 *
 * 日本語
 * WebSocket ゲートウェイ URL を解決する。
 * HTTP エラーやレスポンスに URL が無い場合は例外を投げる。
 * 【補足】GET /gateway の結果は validateGatewayUrl() で検証してから返す。
 */
export async function fetchGatewayUrl(
  accessToken: string,
  sandbox: boolean,
): Promise<string> {
  const gw = sandbox ? `${SANDBOX_HOST}/gateway` : `${API_HOST}/gateway`;

  const resp = await fetch(gw, {
    headers: { Authorization: `QQBot ${accessToken}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`QQ Bot gateway request failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as { url?: string };
  if (!data['url']) {
    throw new Error('QQ Bot gateway response missing WebSocket URL');
  }
  return validateGatewayUrl(data['url']);
}

/** Determine the API base URL from the sandbox flag. （sandbox フラグから API のベース URL を決める） */
export function getApiBase(sandbox: boolean): string {
  return sandbox ? SANDBOX_HOST : API_HOST;
}

/**
 * Send a message chunk to a QQ chat.
 * Resolves on success; caller should handle errors and msg_seq tracking.
 *
 * 日本語
 * QQ のチャットにメッセージのチャンクを送信する。
 * 成功時に resolve する。エラー処理と msg_seq の管理は呼び出し側が行うこと。
 * 【補足】【注意: 実装との差異】実際には HTTP エラー（4xx/5xx）でも reject せず Response を返す
 * （fetch は HTTP ステータスでは例外を投げないため）。呼び出し側（QQChannel.ts）が resp.ok を確認する。
 * msg_seq は同じ msg_id への複数返信を区別する連番で、重複送信と判定されないために必要【推測】。
 */
export async function sendQQMessage(
  base: string,
  path: string,
  accessToken: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return requestQQApi(base, 'POST', path, accessToken, body);
}

/** HTTP methods the QQ Bot REST API uses for group management. （QQ Bot REST API がグループ管理で使う HTTP メソッド） */
export type QQApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Call a QQ Bot REST endpoint. Used for the group-management surface, where
 * one thin wrapper per endpoint would only restate the path: callers own the
 * path and interpret the status code and error body themselves.
 *
 * 日本語
 * QQ Bot の REST エンドポイントを呼ぶ。グループ管理系で使う。そこではエンドポイントごとに薄い
 * ラッパーを作ってもパスを言い直すだけになるので、パスの組み立てと、ステータスコード・エラー本体の
 * 解釈は呼び出し側が担う。
 * 【補足】`...(cond ? {} : {...})` はスプレッド構文で、body があるときだけ Content-Type ヘッダーと
 * body プロパティをオブジェクトに含める書き方（GET/DELETE ではボディを付けない）。
 */
export async function requestQQApi(
  base: string,
  method: QQApiMethod,
  path: string,
  accessToken: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `QQBot ${accessToken}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
}

/** A presigned part carries up to `block_size` (10 MiB in practice) and the
 *  platform asks callers to allow at least 5s, so FETCH_TIMEOUT is too tight.
 *
 *  日本語: 署名付き URL（presigned URL）のパート 1 つは最大 `block_size`（実際には 10 MiB）を運び、
 *  プラットフォームは少なくとも 5 秒の猶予を求めているので、FETCH_TIMEOUT（15 秒）では短すぎる。
 *  そのためアップロードは 120 秒にしている。 */
const UPLOAD_TIMEOUT = 120_000;

/** The platform's retryable upload failure (40093001) is real, not theoretical:
 *  a live probe hit it once on an otherwise identical request and the retry
 *  succeeded.
 *
 *  日本語: プラットフォームのリトライ可能なアップロード失敗（40093001）は理論上のものではなく実際に起きる:
 *  実環境での試験で、他は同一のリクエストで一度発生し、リトライで成功した。
 *  【補足】そのため 1 ステップあたり最大 3 回まで試行する（retrying() を参照）。 */
const UPLOAD_ATTEMPTS = 3;

/** `md5_10m` covers only the first 10002432 bytes, not the whole file. （`md5_10m` はファイル全体ではなく先頭 10002432 バイトだけを対象にする） */
const MD5_10M_BYTES = 10002432;

/** Backoff for the retryable failures reported before the response can name a
 *  delay of its own (upload_prepare).
 *
 *  日本語: レスポンスが独自の待ち時間を指定できるより前（upload_prepare）に報告された
 *  リトライ可能な失敗に対するバックオフ時間。 */
const RETRY_DELAY_FALLBACK_MS = 1000;

/** Platform rich-media types. An image, video, or voice file is rendered by the
 *  client; a file (`4`) is a downloadable card and the only type that accepts
 *  any format.
 *
 *  日本語: プラットフォームのリッチメディア種別。画像・動画・音声はクライアントで描画される。
 *  ファイル（`4`）はダウンロード可能なカードで、任意の形式を受け付ける唯一の種別。 */
export const QQ_FILE_TYPE = {
  image: 1,
  video: 2,
  voice: 3,
  file: 4,
} as const;

// 【補足】`(typeof X)[keyof typeof X]` は「オブジェクト X の値の型のユニオン」を取り出す TypeScript の
// イディオム。ここでは 1 | 2 | 3 | 4 になる（as const により数値リテラル型が保たれる）。
export type QQFileType = (typeof QQ_FILE_TYPE)[keyof typeof QQ_FILE_TYPE];

// 【補足】アップロード先の API パス区分。C2C（個人チャット）は 'users'、グループは 'groups'。

export type QQRichMediaScope = 'users' | 'groups';

// 【補足】uploadQQRichMedia() の入力。chatId は user_openid または group_openid、bytes はファイル内容全体。
export interface QQRichMediaUploadInput {
  base: string;
  accessToken: string;
  scope: QQRichMediaScope;
  chatId: string;
  fileName: string;
  bytes: Buffer;
  /** `file_type` sent with both the prepare and the merge call. （prepare と merge の両方の呼び出しで送る `file_type`） */
  fileType: QQFileType;
}

export interface QQRichMediaUploadResult {
  /** Opaque handle for the send call's `media.file_info`; the platform says
   *  callers never need to parse it.
   *  日本語: 送信呼び出しの `media.file_info` に渡す不透明なハンドル。プラットフォームによれば
   *  呼び出し側がこれを解析する必要はない。 */
  fileInfo: string;
  /** Seconds the handle stays valid; 0 means it does not expire. （ハンドルが有効な秒数。0 は期限なしを意味する） */
  ttl: number;
}

// 【補足】チャンクアップロードのどの段階で失敗したかを表す（エラーメッセージや診断用）。
export type QQRichMediaStage = 'prepare' | 'part' | 'finish' | 'merge';

/** A failed rich-media call, carrying the platform's `err_code` when the body
 *  has one so the caller can decide whether a retry could help.
 *
 *  日本語: 失敗したリッチメディア呼び出し。本体にプラットフォームの `err_code` があればそれを保持し、
 *  呼び出し側がリトライで解決し得るかを判断できるようにする。
 *  【補足】status は HTTP ステータス（ネットワーク以外の論理エラーでは 200）、code はプラットフォーム固有の
 *  エラーコード。Java のカスタム例外クラスと同様に Error を継承し、name を設定して判別しやすくしている。 */
export class QQRichMediaError extends Error {
  readonly stage: QQRichMediaStage;
  readonly status: number;
  readonly code: number | undefined;

  constructor(
    stage: QQRichMediaStage,
    status: number,
    code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'QQRichMediaError';
    this.stage = stage;
    this.status = status;
    this.code = code;
  }
}

/**
 * Upload local bytes to a QQ chat as rich media and return the `file_info`
 * handle the send call needs.
 *
 * The platform's chunked path is the only one that fits local files (the URL
 * path needs a public origin; the ≤5 MiB binary path cannot carry a larger
 * file), so this always goes: upload_prepare → PUT each part → part_finish →
 * merge with srv_send_msg=false. Nothing is delivered to the user here.
 *
 * 日本語
 * ローカルのバイト列を QQ チャットにリッチメディアとしてアップロードし、送信呼び出しに必要な
 * `file_info` ハンドルを返す。
 *
 * ローカルファイルに使えるのはプラットフォームのチャンク（分割）アップロード経路だけである
 * （URL 経路は公開されたオリジンが必要で、5 MiB 以下のバイナリ経路はそれより大きいファイルを運べない）。
 * そのため常に次の順で処理する: upload_prepare → 各パートを PUT → part_finish →
 * srv_send_msg=false で merge。ここではユーザーには何も届かない。
 *
 * 【補足】具体的な手順:
 *  1. upload_prepare: サイズ・md5・sha1・md5_10m を送り、upload_id・block_size・パート一覧（署名付き URL）を得る
 *  2. パートを index 順に並べ、累積オフセットでファイルを切り出して署名付き URL に PUT する
 *  3. パートごとに upload_part_finish で md5 を報告する
 *  4. 全パートでファイル全体を覆えたことを確認し、/files で merge して file_info を得る
 * 各ステップは retrying() でリトライされる。送信自体は呼び出し元（QQChannel.ts の sendQQMedia()）が
 * file_info を使って別途行う。
 */
export async function uploadQQRichMedia(
  input: QQRichMediaUploadInput,
): Promise<QQRichMediaUploadResult> {
  // 【補足】分割代入（destructuring）。input オブジェクトの各プロパティを同名のローカル定数に取り出す。
  const { base, accessToken, scope, chatId, fileName, bytes, fileType } = input;
  const scopePath = `/v2/${scope}/${encodeURIComponent(chatId)}`;

  // prepare is retried too: the platform marks 40093001 and 850027 ("try again
  // later") as retryable on this endpoint, and the delay is not known until the
  // response arrives, so it uses the same bounded backoff.
  //
  // 日本語
  // prepare もリトライする: プラットフォームはこのエンドポイントで 40093001 と 850027
  // （「後でもう一度試して」）をリトライ可能としており、待ち時間はレスポンスが来るまで分からないので、
  // 同じ上限付きバックオフ（固定の RETRY_DELAY_FALLBACK_MS）を使う。
  const prepared = await retrying(
    () =>
      uploadJson(
        base,
        accessToken,
        `${scopePath}/upload_prepare`,
        {
          file_type: fileType,
          file_size: String(bytes.length),
          file_name: fileName,
          md5: digest('md5', bytes),
          sha1: digest('sha1', bytes),
          md5_10m: digest('md5', bytes.subarray(0, MD5_10M_BYTES)),
        },
        'prepare',
      ),
    RETRY_DELAY_FALLBACK_MS,
  );

  const uploadId = stringField(prepared, 'upload_id');
  const blockSize = numberField(prepared, 'block_size');
  const parts = (
    Array.isArray(prepared['parts']) ? prepared['parts'] : []
  ).filter(
    (part): part is Record<string, unknown> =>
      typeof part === 'object' && part !== null,
  );
  if (!uploadId || blockSize <= 0 || parts.length === 0) {
    throw new QQRichMediaError(
      'prepare',
      200,
      undefined,
      'upload_prepare returned no upload_id, block_size or parts',
    );
  }
  // 【補足】prepare のレスポンスの upload_config.retry_delay（秒）を以降のリトライ間隔に使う。
  // 未指定・0 の場合は 1 秒、最低 1 秒。
  const retryDelayMs =
    Math.max(1, numberField(prepared['upload_config'], 'retry_delay') || 1) *
    1000;

  // Cumulative offsets rather than `index * block_size`: the parts array is the
  // authority on the split, and the last part may be short.
  //
  // 日本語
  // `index * block_size` ではなく累積オフセットを使う: 分割の正解はパート配列であり、
  // 最後のパートは短いことがあるため。
  const ordered = [...parts].sort(
    (a, b) => numberField(a, 'index') - numberField(b, 'index'),
  );
  let offset = 0;
  for (const part of ordered) {
    const url = stringField(part, 'url') || stringField(part, 'presigned_url');
    const length = numberField(part, 'block_size') || blockSize;
    const slice = bytes.subarray(offset, offset + length);
    offset += length;
    if (!url || slice.length === 0) {
      throw new QQRichMediaError(
        'prepare',
        200,
        undefined,
        'upload_prepare returned a part without a URL or payload',
      );
    }
    await retrying(async () => {
      // Presigned URLs carry their own signature — the bot token must not be
      // attached here.
      // 日本語: 署名付き URL は自前の署名を持つので、ここに Bot のトークンを付けてはならない。
      const resp = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(slice),
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT),
      });
      // 【補足】本体を読み切って接続を解放する（内容は使わない）。
      await resp.text().catch(() => '');
      if (!resp.ok) {
        throw new QQRichMediaError(
          'part',
          resp.status,
          undefined,
          `part upload failed (HTTP ${resp.status})`,
        );
      }
    }, retryDelayMs);

    await retrying(
      () =>
        uploadJson(
          base,
          accessToken,
          `${scopePath}/upload_part_finish`,
          {
            upload_id: uploadId,
            part_index: numberField(part, 'index'),
            block_size: length,
            md5: digest('md5', slice),
          },
          'finish',
        ),
      retryDelayMs,
    );
  }
  // 【補足】パートの合計長がファイルサイズと一致しない（一部しか送れていない）場合は、
  // 壊れたファイルを merge しないよう失敗させる。
  if (offset !== bytes.length) {
    throw new QQRichMediaError(
      'prepare',
      200,
      undefined,
      `upload_prepare parts cover ${offset} of ${bytes.length} bytes`,
    );
  }

  const merged = await retrying(
    () =>
      uploadJson(
        base,
        accessToken,
        `${scopePath}/files`,
        {
          upload_id: uploadId,
          file_type: fileType,
          file_name: fileName,
          srv_send_msg: false,
        },
        'merge',
      ),
    retryDelayMs,
  );
  const fileInfo = stringField(merged, 'file_info');
  if (!fileInfo) {
    throw new QQRichMediaError(
      'merge',
      200,
      undefined,
      'file upload returned no file_info',
    );
  }
  return { fileInfo, ttl: numberField(merged, 'ttl') };
}

/** POST a JSON body and return the parsed response, or a typed failure. （JSON ボディを POST して解析済みレスポンスを返す。失敗時は型付きの QQRichMediaError を投げる） */
async function uploadJson(
  base: string,
  accessToken: string,
  path: string,
  body: Record<string, unknown>,
  stage: QQRichMediaStage,
): Promise<Record<string, unknown>> {
  const resp = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `QQBot ${accessToken}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  const text = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw new QQRichMediaError(
      stage,
      resp.status,
      parseQQErrorCode(text),
      text.slice(0, 200) || `HTTP ${resp.status}`,
    );
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new QQRichMediaError(
      stage,
      resp.status,
      undefined,
      'response was not JSON',
    );
  }
}

/** Retry the failures the platform marks retryable, plus transport errors. （プラットフォームがリトライ可能と示す失敗と、通信層のエラーをリトライする） */
// 【補足】ジェネリクス `<T>` で fn の戻り値型をそのまま返す（Java のジェネリックメソッドと同様）。
// リトライ対象: QQRichMediaError 以外の例外（ネットワーク断・タイムアウト等）、コード 40093001 / 850027、
// HTTP 429（レート制限）、5xx。最大 UPLOAD_ATTEMPTS（3）回まで、試行間は固定の delayMs 待つ。
// setTimeout を Promise で包んで await することで、非同期に一定時間待機している。
async function retrying<T>(fn: () => Promise<T>, delayMs: number): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const retryable =
        !(error instanceof QQRichMediaError) ||
        error.code === 40093001 ||
        error.code === 850027 ||
        error.status === 429 ||
        error.status >= 500;
      if (!retryable || attempt >= UPLOAD_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// 【補足】Node.js の crypto でハッシュを計算し 16 進文字列で返す（アップロードの整合性検証用）。
function digest(algorithm: 'md5' | 'sha1', data: Buffer): string {
  return createHash(algorithm).update(data).digest('hex');
}

/** The platform's error code from a JSON error body, when it carries one. （JSON のエラー本体にプラットフォームのエラーコードがあれば取り出す） */
// 【補足】エンドポイントによって `code` と `err_code` のどちらで返るかが異なるため両方を見る。
export function parseQQErrorCode(text: string): number | undefined {
  try {
    const body = JSON.parse(text) as { code?: unknown; err_code?: unknown };
    const code = body.code ?? body.err_code;
    return typeof code === 'number' ? code : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】unknown 型の JSON から安全に文字列／数値フィールドを取り出すヘルパー。型が合わなければ
// '' や 0 を返す（例外にしない）。numberField は数値文字列（例: "1048576"）も数値に変換する。
function stringField(source: unknown, key: string): string {
  if (typeof source !== 'object' || source === null) return '';
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function numberField(source: unknown, key: string): number {
  if (typeof source !== 'object' || source === null) return 0;
  const value = (source as Record<string, unknown>)[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}
