/**
 * HTTP API wrapper for WeChat iLink Bot API.
 *
 * 日本語
 * WeChat iLink Bot API の HTTP API ラッパー。
 */

// 【補足】このファイルの役割: iLink Bot の各エンドポイント（getupdates / sendmessage / getconfig /
// sendtyping / getuploadurl）と CDN アップロードを、型付きの関数として提供する低レベル層。
// - すべて POST + JSON。共通処理は post()（タイムアウト・中断・エラー本文の解析）にまとめている。
// - 送信系（sendMessage, getUploadUrl, uploadToCdn）は retryWithBackoff() で一時的な失敗を再試行する。
// - 呼び出し元: monitor.ts（getUpdates）、send.ts（sendMessage/getUploadUrl/uploadToCdn）、
//   WeixinAdapter.ts（getConfig/sendTyping）、login.ts（buildHeaders）。
// `import type` は型だけを読み込む構文で、コンパイル後の JS からは消える（実行時の依存にならない）。

import type {
  GetUpdatesReq,
  GetUpdatesResp,
  SendMessageReq,
  GetConfigResp,
  SendTypingReq,
  SendTypingResp,
  BaseInfo,
} from './types.js';

// ── Error handling ────────────────────────────────────────────────
// ── エラー処理 ──

/** Structured error from WeChat iLink Bot API. （WeChat iLink Bot API の構造化エラー） */
// 【補足】iLink は HTTP 200 でも本文の ret/errcode で失敗を返すことがあるため、HTTP ステータスと
// API レベルのコードを両方保持する。WeixinAdapter.ts の画像送信失敗ログや isRetryableError() で参照される。
export class WeixinApiError extends Error {
  /** HTTP status code (0 if network/timeout error). （HTTP ステータスコード。ネットワーク/タイムアウトエラーなら 0） */
  status: number;
  /** API-level return code (ret field in response body). （API レベルの戻りコード。レスポンス本文の ret フィールド） */
  ret?: number;
  /** API-level error code (errcode field in response body). （API レベルのエラーコード。レスポンス本文の errcode フィールド） */
  errcode?: number;

  constructor(message: string, status: number, ret?: number, errcode?: number) {
    super(message);
    this.name = 'WeixinApiError';
    this.status = status;
    this.ret = ret;
    this.errcode = errcode;
  }
}

/** Errors that are safe to retry (transient / network). （再試行しても安全なエラー: 一時的なもの/ネットワーク系） */
// 【補足】判定は上から順に評価され、最初に当てはまった条件で決まる。errcode の個別判定を ret の判定より
// 先に置いているので、ret が非 0 でも errcode が -1/45011 なら再試行対象になる。
function isRetryableError(err: unknown): boolean {
  if (err instanceof WeixinApiError) {
    // Session expired — not retryable (needs re-login)
    // セッション期限切れ。再ログインが必要なので再試行しない
    if (err.errcode === -14) return false;
    // API-level transient errors (system busy, rate limit)
    // API レベルの一時的なエラー（システム混雑、レート制限）
    if (err.errcode === -1 || err.errcode === 45011) return true;
    // ret field is used by getUploadUrl and other endpoints
    // ret フィールドは getUploadUrl などのエンドポイントで使われる（非 0 は恒久的な失敗として扱う）
    if (err.ret !== undefined && err.ret !== 0) return false;
    // Client errors (4xx except 429) — not retryable
    // クライアントエラー（429 を除く 4xx）は再試行しない
    if (err.status >= 400 && err.status < 500) return err.status === 429;
    // Server errors (5xx) or network errors (status 0) — retryable
    // サーバーエラー（5xx）またはネットワークエラー（status 0）は再試行する
    return err.status === 0 || err.status >= 500;
  }
  // 【補足】`err as NodeJS.ErrnoException` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  // Node のシステムエラーは code（'ECONNRESET' 等）を持つので、その有無で判定している。
  if (err instanceof TypeError || (err as NodeJS.ErrnoException).code) {
    // Network errors (fetch TypeError, ECONNRESET, ETIMEDOUT, etc.)
    // ネットワークエラー（fetch の TypeError、ECONNRESET、ETIMEDOUT など）
    return true;
  }
  return false;
}

/** Exponential backoff retry wrapper. （指数バックオフ（exponential backoff）による再試行ラッパー） */
// 【補足】fn を最大 maxRetries + 1 回（初回 + 再試行 3 回）実行する。待ち時間は 1s → 2s → 4s と倍増する。
// 再試行不可のエラー、または回数上限に達したら最後のエラーをそのまま投げる。
// `<T>` はジェネリクス（Java と同様）。fn の戻り値の型がそのまま retryWithBackoff の戻り値の型になる。
async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 1000,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (err: unknown) {
      lastError = err;
      if (attempt > maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  throw lastError;
}

// iLink Bot API protocol version we are compatible with.
// Used both in the request body (base_info.channel_version) and in the
// iLink-App-ClientVersion header (encoded as 0x00MMNNPP).
//
// 日本語
// 互換性のある iLink Bot API のプロトコルバージョン。
// リクエスト本文（base_info.channel_version）と iLink-App-ClientVersion ヘッダー（0x00MMNNPP 形式に
// エンコード）の両方で使う。
const ILINK_PROTOCOL_VERSION = '2.1.3';

// 【補足】"2.1.3" → (2<<16)|(1<<8)|3 = 0x00020103 = 131331 のように、各要素を 1 バイトずつ詰めた整数にする。
function buildClientVersion(version: string): number {
  const parts = version.split('.').map((p) => parseInt(p, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

function baseInfo(): BaseInfo {
  return { channel_version: ILINK_PROTOCOL_VERSION };
}

// 【補足】X-WECHAT-UIN ヘッダー用に、ランダムな 4 バイトを Base64 化した値を毎回生成する。
// crypto はグローバルの Web Crypto API（node:crypto の import ではない）。
function randomUin(): string {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf));
}

// 【補足】全リクエスト共通の HTTP ヘッダーを組み立てる。token があれば Bot トークンで認証する
// （ログイン前の QR コード取得では token なしで呼ばれる: login.ts）。
export function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-WECHAT-UIN': randomUin(),
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(
      buildClientVersion(ILINK_PROTOCOL_VERSION),
    ),
  };
  if (token) {
    headers['AuthorizationType'] = 'ilink_bot_token';
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

// 【補足】共通の POST 処理。
//   - 独自の AbortController を作り、timeoutMs 経過で中断する（既定 40 秒）
//   - 呼び出し元の signal が中断されたら、それも内部の controller に伝播させる
//   - HTTP エラー時は本文の ret/errcode/errmsg を可能な範囲で読み取り WeixinApiError にする
//   - 成功時はレスポンス JSON を T 型として返す（`as T` は実行時の検証をしない型アサーション）
async function post<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  token?: string,
  timeoutMs = 40000,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    const resp = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(token),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      // Try to parse the API error body for ret/errcode/errmsg
      // API のエラー本文から ret/errcode/errmsg の解析を試みる
      let ret: number | undefined;
      let errcode: number | undefined;
      let errmsg: string | undefined;
      try {
        const errBody = (await resp.json()) as {
          ret?: number;
          errcode?: number;
          errmsg?: string;
        };
        ret = errBody.ret;
        errcode = errBody.errcode;
        errmsg = errBody.errmsg;
      } catch {
        // ignore parse errors — use status-based message
        // 解析エラーは無視し、ステータスに基づくメッセージを使う
      }
      const message = errmsg
        ? `WeChat API error (HTTP ${resp.status}, ret=${ret}, errcode=${errcode}): ${errmsg}`
        : `WeChat API error (HTTP ${resp.status})`;
      throw new WeixinApiError(message, resp.status, ret, errcode);
    }
    return (await resp.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

// 【補足】新着メッセージをロングポーリングで取得する（monitor.ts の startPollLoop() から呼ばれる）。
// getUpdatesBuf は「どこまで受信したか」を表すサーバー発行のカーソル。
// 中断（AbortError: タイムアウトまたは呼び出し元の abort）は「新着なし」として空の結果を返し、
// カーソルは変えない。ロングポーリングでは時間切れが正常系なので、エラー扱いにしない。
export async function getUpdates(
  baseUrl: string,
  token: string,
  getUpdatesBuf: string,
  timeoutMs = 40000,
  signal?: AbortSignal,
): Promise<GetUpdatesResp> {
  const body: GetUpdatesReq = {
    get_updates_buf: getUpdatesBuf,
    base_info: baseInfo(),
  };
  try {
    return await post<GetUpdatesResp>(
      baseUrl,
      '/ilink/bot/getupdates',
      body,
      token,
      timeoutMs,
      signal,
    );
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
    }
    throw err;
  }
}

// 【補足】メッセージ送信（send.ts の sendText/sendImage から呼ばれる）。HTTP 200 でも本文の ret/errcode が
// 非 0 なら失敗として WeixinApiError（status=200）を投げ、retryWithBackoff の判定に委ねる。
// `SendMessageReq['msg']` はインデックスアクセス型: SendMessageReq 型の msg プロパティの型を取り出す。
export async function sendMessage(
  baseUrl: string,
  token: string,
  msg: SendMessageReq['msg'],
): Promise<void> {
  const body: SendMessageReq = { msg, base_info: baseInfo() };

  await retryWithBackoff(async (_attempt) => {
    const resp = await post<{
      ret?: number;
      errcode?: number;
      errmsg?: string;
    }>(baseUrl, '/ilink/bot/sendmessage', body, token);
    if (
      (resp.ret !== undefined && resp.ret !== 0) ||
      (resp.errcode !== undefined && resp.errcode !== 0)
    ) {
      throw new WeixinApiError(
        `sendMessage failed: ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg || ''}`,
        200,
        resp.ret,
        resp.errcode,
      );
    }
  });
}

// 【補足】ユーザーごとの Bot 設定を取得する。現状は typing_ticket（入力中表示を送るためのチケット）の取得に使う
// （WeixinAdapter.ts の setTyping()）。sendTyping は ticket を添えて TYPING/CANCEL を送る。
// `Omit<SendTypingReq, 'base_info'>` は「base_info を除いた型」を作るユーティリティ型（base_info はここで付与する）。
export async function getConfig(
  baseUrl: string,
  token: string,
  userId: string,
  contextToken?: string,
): Promise<GetConfigResp> {
  const body = {
    ilink_user_id: userId,
    context_token: contextToken,
    base_info: baseInfo(),
  };
  return post<GetConfigResp>(baseUrl, '/ilink/bot/getconfig', body, token);
}

export async function sendTyping(
  baseUrl: string,
  token: string,
  req: Omit<SendTypingReq, 'base_info'>,
): Promise<SendTypingResp> {
  const body: SendTypingReq = { ...req, base_info: baseInfo() };
  return post<SendTypingResp>(baseUrl, '/ilink/bot/sendtyping', body, token);
}

// 【補足】getuploadurl のリクエスト/レスポンス型（このファイル内でのみ使うので export していない）。
// rawsize/rawfilemd5 は暗号化前のサイズと MD5、filesize は AES 暗号化後のサイズ、aeskey は 16 進文字列の鍵。
interface GetUploadUrlReq {
  filekey: string;
  media_type: number;
  to_user_id: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number;
  no_need_thumb: boolean;
  aeskey: string;
  base_info: BaseInfo;
}

interface GetUploadUrlResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  upload_full_url?: string;
  upload_param?: string;
  thumb_upload_param?: string;
}

/**
 * Request an upload URL and CDN credentials for media.
 *
 * 日本語
 * メディア用のアップロード URL と CDN 認証情報を要求する。
 * 【補足】send.ts の sendImage() の手順 2 で呼ばれる。media_type: 1 は画像を表す。
 *
 * @param aeskeyHex 16-byte AES key as 32-char hex string (e.g. "00112233445566778899aabbccddeeff")
 *   （16 バイトの AES 鍵を 32 文字の 16 進文字列にしたもの）
 * @returns Either the full CDN upload URL or the upload_param string
 *   （CDN の完全なアップロード URL、または upload_param 文字列のいずれか）
 */
export async function getUploadUrl(
  baseUrl: string,
  token: string,
  toUserId: string,
  filekey: string,
  rawsize: number,
  rawfilemd5: string,
  encryptedSize: number,
  aeskeyHex: string,
): Promise<string> {
  const body: GetUploadUrlReq = {
    filekey,
    media_type: 1,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize: encryptedSize,
    no_need_thumb: true,
    aeskey: aeskeyHex,
    base_info: baseInfo(),
  };

  return retryWithBackoff(async (_attempt) => {
    const resp = await post<GetUploadUrlResp>(
      baseUrl,
      '/ilink/bot/getuploadurl',
      body,
      token,
    );

    // Check API-level error first
    // まず API レベルのエラーを確認する
    if (
      (resp.ret !== undefined && resp.ret !== 0) ||
      (resp.errcode !== undefined && resp.errcode !== 0)
    ) {
      throw new WeixinApiError(
        `getuploadurl failed: ret=${resp.ret} errcode=${resp.errcode ?? '(none)'} errmsg=${resp.errmsg || '(none)'}`,
        200,
        resp.ret,
        resp.errcode,
      );
    }

    // upload_full_url: CDN upload URL with all params embedded
    // upload_full_url: 全パラメータが埋め込まれた CDN アップロード URL
    if (resp.upload_full_url) {
      return resp.upload_full_url;
    }

    // upload_param: CDN upload params only (must construct URL with filekey)
    // upload_param: CDN アップロード用パラメータのみ（filekey と組み合わせて URL を組み立てる必要がある）
    if (resp.upload_param) {
      return resp.upload_param;
    }

    throw new WeixinApiError(
      `getuploadurl returned no URL: ret=${resp.ret} errcode=${resp.errcode ?? '(none)'} errmsg=${resp.errmsg || '(none)'}`,
      200,
      resp.ret,
      resp.errcode,
    );
  });
}

/** Upload encrypted media to CDN.
 *  If urlOrParam is a full URL, use it directly (host must match).
 *  If it's just a param, construct the URL.
 *
 *  日本語
 *  暗号化済みメディアを CDN にアップロードする。
 *  urlOrParam が完全な URL ならそのまま使う（ホストが一致する必要がある）。
 *  パラメータだけなら URL を組み立てる。
 *  【補足】サーバーが返した URL をそのまま信用せず、HTTPS かつ既知の CDN ホストであることを確認してから
 *  送る（画像データを任意のホストへ送らされないための防御）。戻り値はレスポンスヘッダー
 *  x-encrypted-param の値で、sendImage() の手順 4 でメッセージの media に埋め込まれる。 */
export async function uploadToCdn(
  urlOrParam: string,
  filekey: string,
  encryptedData: Buffer<ArrayBuffer>,
): Promise<string> {
  const CDN_HOST = 'novac2c.cdn.weixin.qq.com';

  let url: string;
  const lowerUrlOrParam = urlOrParam.toLowerCase();
  if (lowerUrlOrParam.startsWith('https://')) {
    const parsed = new URL(urlOrParam);
    if (parsed.hostname !== CDN_HOST) {
      throw new Error(`CDN upload URL has unexpected host: ${parsed.hostname}`);
    }
    url = urlOrParam;
  } else if (lowerUrlOrParam.startsWith('http://')) {
    throw new Error('CDN upload URL must use HTTPS');
  } else {
    url = `https://${CDN_HOST}/c2c/upload?encrypted_query_param=${encodeURIComponent(urlOrParam)}&filekey=${encodeURIComponent(filekey)}`;
  }

  return retryWithBackoff(async (_attempt) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 40000);

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encryptedData,
        signal: controller.signal,
      });
      if (!resp.ok) {
        // Try to extract error details from CDN response
        // CDN のレスポンスからエラー詳細の抽出を試みる
        let cdnErrMsg: string | undefined;
        let cdnRet: number | undefined;
        let cdnErrCode: number | undefined;
        try {
          const errBody = (await resp.json()) as {
            errmsg?: string;
            ret?: number;
            errcode?: number;
          };
          cdnErrMsg = errBody.errmsg;
          cdnRet = errBody.ret;
          cdnErrCode = errBody.errcode;
        } catch {
          // ignore
          // （無視する）
        }
        throw new WeixinApiError(
          cdnErrMsg
            ? `CDN upload failed: HTTP ${resp.status} — ${cdnErrMsg}`
            : `CDN upload failed: HTTP ${resp.status}`,
          resp.status,
          cdnRet,
          cdnErrCode,
        );
      }
      // Extract x-encrypted-param from response header
      // レスポンスヘッダーから x-encrypted-param を取り出す
      const encryptParam = resp.headers.get('x-encrypted-param');
      if (!encryptParam) {
        throw new WeixinApiError(
          'CDN upload succeeded but missing x-encrypted-param header',
          resp.status,
        );
      }
      return encryptParam;
    } finally {
      clearTimeout(timeout);
    }
  });
}
