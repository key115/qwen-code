/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画像生成 API（DashScope の multimodal-generation 互換エンドポイント、
// および MiniMax の image_generation API）を呼び出し、生成された PNG 画像のバイト列を返すサービス。
// 主な呼び出し元:
//   - packages/core/src/tools/image-gen.ts の ImageGenTool / ImageGenInvocation（LLM が呼ぶ画像生成ツール）
//   - packages/core/src/config/config.ts（設定値 baseUrl の検証に normalizeImageGenerationBaseUrl を使用）
// セキュリティ上の要点:
//   - API 応答と画像ダウンロードのサイズ上限、タイムアウトを強制する
//   - 生成結果の画像 URL は外部サーバーが返す値なので、HTTPS かつ公開ホストであることを検証し、
//     DNS 解決結果を固定（lookup のピン留め）して SSRF / DNS リバインディングを防ぐ
//   - リダイレクトは手動で追跡し、各ホップで同じ検証をやり直す
import { isPrivateHost } from '../utils/fetch.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  resolveNetworkTarget,
  type ResolvedNetworkTarget,
} from '../extension/network-policy.js';
import { loadUndici } from '../utils/runtimeFetchOptions.js';

// 【補足】各種上限値。生成リクエストは最大 4 分、画像ダウンロードは最大 2 分、
// API の JSON 応答は 1 MiB、画像本体は 10 MiB、リダイレクトは 3 回まで。
// PNG_SIGNATURE は PNG ファイル先頭 8 バイトの固定シグネチャで、受信データが本当に PNG かの判定に使う。
const GENERATION_TIMEOUT_MS = 240_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_API_RESPONSE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const MINIMAX_IMAGE_GENERATION_PATH = '/v1/image_generation';
const MINIMAX_IMAGE_GENERATION_SUFFIX = '/image_generation';

// 【補足】サイズ上限超過を他の通信エラーと区別するための専用エラー型。
// downloadPng() では instanceof で判定し、このエラーだけは汎用メッセージに包まずそのまま投げ直す。
class ResponseSizeLimitError extends Error {}

// 【補足】画像生成リクエストの入力。signal は中断シグナル（AbortSignal）で、ユーザーのキャンセル時に
// 通信を止めるために使う。fetchFn はテストでモックの fetch を差し込むための注入口（省略時はグローバル fetch）。
export interface ImageGenerationRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  size?: string;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface GeneratedImage {
  bytes: Buffer;
  mimeType: 'image/png';
  requestId?: string;
}

// 【補足】画像生成関数の型（関数型エイリアス）。Java の関数型インターフェースに相当し、
// ImageGenTool のコンストラクタでテスト用の差し替え実装を受け取れるようにしている。
export type GenerateImage = (
  request: ImageGenerationRequest,
) => Promise<GeneratedImage>;

// 【補足】ユーザー設定の baseUrl を正規化する。HTTPS 以外、URL 内に認証情報（user:pass@）、
// クエリ文字列、フラグメント（#...）を含むものは不正として undefined を返す。
// 末尾のスラッシュは除去して、後続のパス連結（`${baseUrl}/...`）で二重スラッシュにならないようにする。
export function normalizeImageGenerationBaseUrl(
  value: string | undefined,
): string | undefined {
  const baseUrl = value?.trim();
  if (!baseUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  return parsed.toString().replace(/\/+$/, '');
}

// 【補足】画像生成のエントリーポイント。処理の流れ:
//   1. baseUrl を検証・正規化（不正なら例外）
//   2. MiniMax のホストなら generateMiniMaxImage() に委譲
//   3. それ以外は DashScope 形式（/services/aigc/multimodal-generation/generation）へ POST
//   4. 応答 JSON から画像 URL を探し、downloadPng() で安全にダウンロードして PNG を検証
//   5. バイト列と（あれば）request_id を返す
// `redirect: 'error'` は API 呼び出し自体のリダイレクトを禁止し、API キー付きリクエストが
// 別ホストへ転送されるのを防ぐ。
export async function generateImage(
  request: ImageGenerationRequest,
): Promise<GeneratedImage> {
  const fetchFn = request.fetchFn ?? fetch;
  const baseUrl = normalizeImageGenerationBaseUrl(request.baseUrl);
  if (!baseUrl) {
    throw new Error(
      'Image generation baseUrl must be a valid HTTPS URL without credentials, query, or fragment.',
    );
  }
  if (isMiniMaxImageGenerationBaseUrl(baseUrl)) {
    return generateMiniMaxImage({ ...request, baseUrl, fetchFn });
  }
  const generationUrl = baseUrl.endsWith(
    '/services/aigc/multimodal-generation/generation',
  )
    ? baseUrl
    : `${baseUrl}/services/aigc/multimodal-generation/generation`;
  // 【補足】生成パラメータ。n=1（1 枚だけ生成）、prompt_extend=true（サーバー側でプロンプトを拡張）、
  // watermark=false（透かしなし）。size はユーザー指定があるときだけ付ける。
  const parameters: Record<string, string | number | boolean> = {
    n: 1,
    prompt_extend: true,
    watermark: false,
  };
  if (request.size) {
    parameters['size'] = request.size;
  }

  let response: Response;
  try {
    response = await fetchFn(generationUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: request.model,
        input: {
          messages: [
            {
              role: 'user',
              content: [{ text: request.prompt }],
            },
          ],
        },
        parameters,
      }),
      redirect: 'error',
      signal: combineWithTimeout(request.signal, GENERATION_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Image generation request failed: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    let payload: unknown = {};
    try {
      payload = await readJsonResponse(response, MAX_API_RESPONSE_BYTES);
    } catch {
      // non-JSON error body — formatImageGenerationError handles missing fields
      // エラー本文が JSON でない場合。欠けたフィールドは formatImageGenerationError 側で処理する
    }
    throw new Error(formatImageGenerationError(response.status, payload));
  }
  const payload = await readJsonResponse(response, MAX_API_RESPONSE_BYTES);

  const imageUrl = findGeneratedImageUrl(payload);
  if (!imageUrl) {
    throw new Error('Image generation response did not contain an image URL.');
  }

  const bytes = await downloadPng(imageUrl, fetchFn, request.signal);
  const requestId = readString(payload, 'request_id', 'requestId');
  return {
    bytes,
    mimeType: 'image/png',
    ...(requestId ? { requestId } : {}),
  };
}

// 【補足】MiniMax の画像生成 API 用の実装。DashScope とはリクエスト/レスポンス形式が異なる:
//   - リクエスト: { model, prompt, n, prompt_optimizer, response_format, width?, height? }
//   - 応答: data.image_urls に URL または base64 文字列、base_resp.status_code が '0' 以外ならエラー
//     （HTTP 200 でも業務エラーを返すため、status_code を別途確認する）
// 画像が base64 で返った場合はダウンロード不要で、直接デコードして PNG を検証する。
async function generateMiniMaxImage(
  request: ImageGenerationRequest & { baseUrl: string; fetchFn: typeof fetch },
): Promise<GeneratedImage> {
  const generationUrl = request.baseUrl.endsWith(MINIMAX_IMAGE_GENERATION_PATH)
    ? request.baseUrl
    : `${request.baseUrl}${MINIMAX_IMAGE_GENERATION_SUFFIX}`;
  const body: Record<string, unknown> = {
    model: request.model,
    prompt: request.prompt,
    n: 1,
    prompt_optimizer: true,
    response_format: 'url',
  };
  const dimensions = parseImageSize(request.size);
  if (dimensions) {
    body['width'] = dimensions.width;
    body['height'] = dimensions.height;
  }

  let response: Response;
  try {
    response = await request.fetchFn(generationUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: combineWithTimeout(request.signal, GENERATION_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Image generation request failed: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    let payload: unknown = {};
    try {
      payload = await readJsonResponse(response, MAX_API_RESPONSE_BYTES);
    } catch {
      // non-JSON error body — formatImageGenerationError handles missing fields
      // エラー本文が JSON でない場合。欠けたフィールドは formatImageGenerationError 側で処理する
    }
    throw new Error(formatImageGenerationError(response.status, payload));
  }
  const payload = await readJsonResponse(response, MAX_API_RESPONSE_BYTES);
  const baseResponse = isRecord(payload) ? payload['base_resp'] : undefined;
  const statusCode = readStringOrNumber(baseResponse, 'status_code');
  if (statusCode && statusCode !== '0') {
    throw new Error(formatImageGenerationError(response.status, payload));
  }
  const image = findMiniMaxGeneratedImage(payload);
  if (!image) {
    throw new Error('Image generation response did not contain an image URL.');
  }

  const requestId =
    readString(payload, 'request_id', 'requestId') ??
    readString(
      isRecord(payload) ? payload['base_resp'] : undefined,
      'request_id',
    );
  if (image.kind === 'base64') {
    return {
      bytes: decodePngBase64Image(image.value),
      mimeType: 'image/png',
      ...(requestId ? { requestId } : {}),
    };
  }

  const bytes = await downloadPng(image.value, request.fetchFn, request.signal);
  return {
    bytes,
    mimeType: 'image/png',
    ...(requestId ? { requestId } : {}),
  };
}

// 【補足】応答本文をサイズ上限付きで読み、JSON として解析する。空の本文は {} として扱う。
async function readJsonResponse(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readBoundedBody(response, maxBytes);
  if (bytes.length === 0) {
    return {};
  }
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new Error(
      `Image generation endpoint returned malformed JSON (HTTP ${response.status}).`,
    );
  }
}

// 【補足】応答本文を最大 maxBytes まで読み込む。悪意あるサーバーが巨大な応答を返してメモリを
// 食い尽くすのを防ぐため、2 段階で制限する:
//   1. Content-Length ヘッダーが上限超えなら本文を読まずにキャンセルして例外
//   2. ヘッダーが無い/偽りの場合に備え、ストリーム（ReadableStream）をチャンク単位で読みながら累計を監視
// finally で reader をキャンセル・ロック解放し、途中で例外になっても接続を確実に閉じる。
async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseSizeLimitError(
      `Response exceeds the ${maxBytes}-byte limit.`,
    );
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ResponseSizeLimitError(
          `Response exceeds the ${maxBytes}-byte limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

// 【補足】HTTP ステータスとエラー応答 JSON から、ユーザー向けのエラーメッセージを組み立てる。
// DashScope 形式（code / message）と MiniMax 形式（base_resp.status_code / status_msg）の両方に対応し、
// レート制限（429）、認証・権限エラー（401/403）、コンテンツ審査による拒否（DataInspectionFailed）を
// 個別のメッセージに振り分ける。
function formatImageGenerationError(status: number, payload: unknown): string {
  const baseResponse = isRecord(payload) ? payload['base_resp'] : undefined;
  const code =
    readStringOrNumber(payload, 'code') ??
    readStringOrNumber(baseResponse, 'status_code');
  const message =
    readString(payload, 'message') ?? readString(baseResponse, 'status_msg');
  const suffix = [code, message].filter(Boolean).join(': ');

  if (status === 429 || /throttl|rate.?limit/i.test(`${code} ${message}`)) {
    return `Image generation rate limit reached${suffix ? ` (${suffix})` : ''}.`;
  }
  if (
    status === 401 ||
    status === 403 ||
    /access|permission/i.test(code ?? '')
  ) {
    return `Image generation access denied${suffix ? ` (${suffix})` : ''}. Check the API key, endpoint, and model access.`;
  }
  if (/DataInspectionFailed/i.test(code ?? '')) {
    return `The image generation endpoint blocked the prompt during content moderation${message ? `: ${message}` : '.'}`;
  }
  const statusText =
    status >= 200 && status < 300 ? '' : ` with HTTP ${status}`;
  return `Image generation failed${statusText}${suffix ? ` (${suffix})` : ''}.`;
}

// 【補足】DashScope 形式の応答 output.choices[].message.content[].image から最初の画像 URL を探す。
// 応答は unknown 型なので、isRecord / Array.isArray で 1 段ずつ型を絞り込みながら辿る
// （TypeScript の型ガードによる安全なナローイング。Java の instanceof チェック＋キャストに相当）。
function findGeneratedImageUrl(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const output = payload['output'];
  if (!isRecord(output) || !Array.isArray(output['choices'])) return undefined;

  for (const choice of output['choices']) {
    if (!isRecord(choice)) continue;
    const message = choice['message'];
    if (!isRecord(message) || !Array.isArray(message['content'])) continue;
    for (const part of message['content']) {
      if (!isRecord(part)) continue;
      const image = part['image'];
      if (typeof image === 'string' && image.trim()) {
        return image.trim();
      }
    }
  }
  return undefined;
}

// 【補足】baseUrl が MiniMax の公式ホスト（api.minimax.io / api.minimaxi.com）で、
// パスが /v1 か /v1/image_generation のときだけ MiniMax 形式とみなす。
function isMiniMaxImageGenerationBaseUrl(baseUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return (
    (parsed.hostname === 'api.minimax.io' ||
      parsed.hostname === 'api.minimaxi.com') &&
    (normalizedPath === '/v1' ||
      normalizedPath === MINIMAX_IMAGE_GENERATION_PATH)
  );
}

// 【補足】"1024*1024" / "1024x768" / "1024 X 768" のようなサイズ文字列を幅・高さに分解する。
function parseImageSize(
  value: string | undefined,
): { width: number; height: number } | undefined {
  const match = value?.trim().match(/^(\d+)\s*[*xX]\s*(\d+)$/);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    return undefined;
  }
  return { width, height };
}

// 【補足】MiniMax 応答 data.image_urls から最初の有効な要素を取り出す。https:// で始まれば URL、
// それ以外は base64 データとして扱う。戻り値の kind は判別可能ユニオン（discriminated union）の判別子。
function findMiniMaxGeneratedImage(
  payload: unknown,
): { kind: 'url' | 'base64'; value: string } | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload['data'];
  if (!isRecord(data)) return undefined;
  const imageUrls = data['image_urls'];
  if (!Array.isArray(imageUrls)) return undefined;

  for (const candidate of imageUrls) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const value = candidate.trim();
    if (/^https:\/\//i.test(value)) {
      return { kind: 'url', value };
    }
    return { kind: 'base64', value };
  }
  return undefined;
}

// 【補足】base64 文字列（data:image/png;base64, 接頭辞付きでも可）をデコードし、
// 先頭が PNG シグネチャでなければ例外にする。
function decodePngBase64Image(value: string): Buffer {
  const match = value.match(/^data:image\/png;base64,(.+)$/i);
  const base64 = (match?.[1] ?? value).trim();
  const bytes = Buffer.from(base64, 'base64');
  if (
    bytes.length < PNG_SIGNATURE.length ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error(
      'Image generation response did not contain a valid PNG image.',
    );
  }
  return bytes;
}

// 【補足】生成結果の画像 URL から PNG を安全にダウンロードする。手順:
//   1. URL を検証し、DNS 解決済みのターゲット（lookup 関数付き）を得る
//   2. lookup がある場合は undici の Agent を作り、接続時の DNS 解決を検証済みアドレスに固定する
//      （検証後に DNS が書き換わり内部ネットワークへ接続される DNS リバインディング攻撃の対策）
//   3. `redirect: 'manual'` で fetch し、3xx なら Location を検証し直して次のループへ（最大 3 回）
//   4. 2xx なら本文をサイズ上限付きで読み、PNG シグネチャを確認して返す
// 各ループの finally で Agent（コネクションプール）を必ず close し、リソースリークを防ぐ。
async function downloadPng(
  imageUrl: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<Buffer> {
  const combinedSignal = combineWithTimeout(signal, DOWNLOAD_TIMEOUT_MS);
  let currentTarget = await validateResultUrl(imageUrl, combinedSignal);

  for (
    let redirectCount = 0;
    redirectCount <= MAX_DOWNLOAD_REDIRECTS;
    redirectCount++
  ) {
    let dispatcher: import('undici').Dispatcher | undefined;
    if (currentTarget.lookup) {
      const undici = await loadUndici();
      const { Agent } = undici as unknown as typeof import('undici');
      dispatcher = new Agent({ connect: { lookup: currentTarget.lookup } });
    }
    let response: Response;
    try {
      response = await fetchFn(currentTarget.url.toString(), {
        method: 'GET',
        headers: { Accept: 'image/png' },
        redirect: 'manual',
        signal: combinedSignal,
        ...(dispatcher ? { dispatcher } : {}),
      } as RequestInit);
    } catch (error) {
      await dispatcher?.close();
      throw new Error('Generated image download failed before completion.', {
        cause: error,
      });
    }

    try {
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(
            'Generated image redirect is missing a Location header.',
          );
        }
        let redirectUrl: string;
        try {
          redirectUrl = new URL(
            location,
            currentTarget.url.toString(),
          ).toString();
        } catch {
          throw new Error('Generated image redirect URL is invalid.');
        }
        currentTarget = await validateResultUrl(redirectUrl, combinedSignal);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(
          `Generated image download failed with HTTP ${response.status}.`,
        );
      }

      let bytes: Buffer;
      try {
        bytes = await readBoundedBody(response, MAX_IMAGE_BYTES);
      } catch (error) {
        if (error instanceof ResponseSizeLimitError) {
          throw error;
        }
        throw new Error('Generated image download failed before completion.', {
          cause: error,
        });
      }
      if (
        bytes.length < PNG_SIGNATURE.length ||
        !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
      ) {
        throw new Error('Downloaded result is not a valid PNG image.');
      }
      return bytes;
    } finally {
      await dispatcher?.close();
    }
  }

  throw new Error(
    `Generated image download exceeded ${MAX_DOWNLOAD_REDIRECTS} redirects.`,
  );
}

// 【補足】外部から返された画像 URL を検証する。HTTPS 以外、認証情報付き、プライベートホスト
// （localhost や 10.x などの内部アドレス）は拒否。さらに resolveNetworkTarget(..., 'public') で
// DNS 解決後のアドレスも公開アドレスかを確認する。中断（abort）が原因の失敗は
// throwIfAborted() で中断エラーとしてそのまま伝え、それ以外は汎用の「安全でない URL」エラーにする。
async function validateResultUrl(
  value: string,
  signal: AbortSignal,
): Promise<ResolvedNetworkTarget> {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Image generation returned an invalid image URL.');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    isPrivateHost(parsed.toString())
  ) {
    throw new Error(
      'Image generation returned an image URL that is not a safe public HTTPS URL.',
    );
  }
  try {
    return await resolveNetworkTarget(parsed, 'public', signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(
      'Image generation returned an image URL that is not a safe public HTTPS URL.',
      { cause: error },
    );
  }
}

// 【補足】呼び出し元の中断シグナルとタイムアウトを合成する。AbortSignal.any は
// どちらか一方が発火した時点で中断される新しいシグナルを返す。
function combineWithTimeout(
  signal: AbortSignal,
  timeoutMs: number,
): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

// 【補足】以下は unknown な JSON から安全に値を取り出す小さなヘルパー群。
// readString は候補キーを順に見て、最初に見つかった空でない文字列を返す（...keys は可変長引数）。
function readString(value: unknown, ...keys: string[]): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function readStringOrNumber(
  value: unknown,
  ...keys: string[]
): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate);
    }
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

// 【補足】`value is Record<...>` はユーザー定義型ガード。true を返した分岐では value が
// オブジェクト（配列・null 以外）として扱える。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
