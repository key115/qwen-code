/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Aliyun（Alibaba Cloud）OSS へアーティファクトを直接アップロードする
// 「oss」バックエンド（ArtifactPublisher 実装）。SDK を使わず、OSS V1 署名（HMAC-SHA1）を自前で計算し、
// Node.js 組み込みの fetch で PUT Object リクエストを送る。認証情報は環境変数からのみ取得する。
// create-publisher.ts の createArtifactPublisher() から生成される。設定型は publisher.ts の ArtifactOssConfig。
import { createHash, createHmac } from 'node:crypto';
import type {
  ArtifactOssConfig,
  ArtifactPublisher,
  PublishArtifactInput,
  PublishedArtifact,
} from './publisher.js';

/** OSS access credentials, read from the environment by default. （OSS のアクセス認証情報。既定では環境変数から読む） */
export interface OssCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  /** STS security token (optional). （STS の一時セキュリティトークン。任意） */
  securityToken?: string;
}

/** Performs the HTTP PUT. Injectable so tests don't hit the network. （HTTP PUT を実行する。テストでネットワークに出ないよう差し替え可能） */
export type HttpPut = (
  url: string,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
) => Promise<void>;

// 【補足】既定の PUT 実装。60 秒のタイムアウト用 AbortSignal と呼び出し側の中断シグナルを
// AbortSignal.any() で合成し、どちらかが発火したら fetch を中断する。
// ネットワーク例外は URL 付きのメッセージに包み直し、HTTP エラー（2xx 以外）はステータス付きで投げる。
// レスポンス本文は使わないが、body.cancel() で読み捨てて接続（ストリーム）を解放している。
const defaultHttpPut: HttpPut = async (url, headers, body, signal) => {
  const timeout = AbortSignal.timeout(60_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers,
      body,
      signal: combinedSignal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`OSS upload to ${url} failed: ${message}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`OSS upload failed: ${res.status} ${res.statusText}`);
  }
  await res.body?.cancel().catch(() => {});
};

/** Reads OSS credentials from the environment (OSS_* or ALIBABA_CLOUD_*). （環境変数 OSS_* または ALIBABA_CLOUD_* から OSS の認証情報を読む。キー ID かシークレットが無ければ undefined） */
export function ossCredentialsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OssCredentials | undefined {
  const accessKeyId =
    env['OSS_ACCESS_KEY_ID'] || env['ALIBABA_CLOUD_ACCESS_KEY_ID'];
  const accessKeySecret =
    env['OSS_ACCESS_KEY_SECRET'] || env['ALIBABA_CLOUD_ACCESS_KEY_SECRET'];
  if (!accessKeyId || !accessKeySecret) return undefined;
  const securityToken =
    env['OSS_SESSION_TOKEN'] ||
    env['ALIBABA_CLOUD_SECURITY_TOKEN'] ||
    undefined;
  return { accessKeyId, accessKeySecret, securityToken };
}

/**
 * Builds the OSS V1 (HMAC-SHA1) Authorization header and the x-oss-* headers
 * for a PUT Object request. Pure — separated out so the signature is unit
 * testable against a known vector.
 *
 * 日本語
 * PUT Object リクエスト用に、OSS V1（HMAC-SHA1）の Authorization ヘッダーと x-oss-* ヘッダー群を作る。
 * 純粋関数であり、既知のテストベクタに対して署名を単体テストできるよう分離している。
 *
 * 【補足】署名手順:
 *   1. ACL や STS トークンを x-oss-* ヘッダーとして組み立てる
 *   2. x-oss-* をキー順に並べ "k:v\n" で連結（CanonicalizedOSSHeaders）
 *   3. "PUT\nMD5\nContent-Type\nDate\n" + 2 + "/bucket/key" を署名対象文字列にする
 *   4. AccessKeySecret で HMAC-SHA1 → Base64 し、"OSS <AccessKeyId>:<署名>" を返す
 * 返した ossHeaders は実際のリクエストにも同じ値で付ける必要がある（署名と一致させるため）。
 */
export function signOssPut(params: {
  credentials: OssCredentials;
  bucket: string;
  key: string;
  contentMd5: string;
  contentType: string;
  date: string;
  acl?: string;
}): { authorization: string; ossHeaders: Record<string, string> } {
  const ossHeaders: Record<string, string> = {};
  if (params.acl) ossHeaders['x-oss-object-acl'] = params.acl;
  if (params.credentials.securityToken) {
    ossHeaders['x-oss-security-token'] = params.credentials.securityToken;
  }
  // CanonicalizedOSSHeaders: x-oss-* lowercased, sorted, each "k:v\n".
  // CanonicalizedOSSHeaders: x-oss-* を小文字化・ソートし、それぞれ "k:v\n" とする。
  // 【補足】ここで設定するキーは最初から小文字のリテラルなので、明示的な小文字化処理はしていない。
  const canonicalizedHeaders = Object.keys(ossHeaders)
    .sort()
    .map((k) => `${k}:${ossHeaders[k]}\n`)
    .join('');
  const canonicalizedResource = `/${params.bucket}/${params.key}`;
  // PUT \n Content-MD5 \n Content-Type \n Date \n CanonHeaders + CanonResource
  // （署名対象文字列の構成: メソッド・MD5・Content-Type・日付・正規化ヘッダー・正規化リソースの順）
  const stringToSign = `PUT\n${params.contentMd5}\n${params.contentType}\n${params.date}\n${canonicalizedHeaders}${canonicalizedResource}`;
  const signature = createHmac('sha1', params.credentials.accessKeySecret)
    .update(stringToSign, 'utf8')
    .digest('base64');
  return {
    authorization: `OSS ${params.credentials.accessKeyId}:${signature}`,
    ossHeaders,
  };
}

const CONTENT_TYPE = 'text/html';

// 【補足】エンドポイントからスキームと末尾スラッシュを除き、*.aliyuncs.com 形式であることを検証する。
// 認証情報付きリクエストを任意のホストへ送ってしまわないための制限でもある【推測】。
function normalizeEndpoint(raw: string): string {
  const endpoint = raw
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  if (!/^[a-z0-9.-]+\.aliyuncs\.com$/i.test(endpoint)) {
    throw new Error(
      `artifact.oss.endpoint does not look like a valid Aliyun OSS endpoint: ${endpoint}`,
    );
  }
  return endpoint;
}

// 【補足】host-publisher.ts の同名関数と同じ規則（既定 'artifacts'、前後の '/' 除去、#?% と空白を禁止）。
// エラーメッセージの設定キー名（artifact.oss.*）だけが異なる。
function normalizeKeyPrefix(raw: string | undefined): string {
  const prefix = (raw || 'artifacts').replace(/^\/+|\/+$/g, '');
  if (!prefix) {
    throw new Error(
      'artifact.oss.keyPrefix must not be empty or "/" after stripping slashes.',
    );
  }
  if (/[#?%\s]/.test(prefix)) {
    throw new Error(
      'artifact.oss.keyPrefix must not contain #, ?, %, or whitespace.',
    );
  }
  return prefix;
}

// 【補足】CDN 等の公開用ベース URL を正規化する。未指定なら undefined（PUT 先 URL をそのまま返す）。
function normalizePublicBaseUrl(raw: string | undefined): string | undefined {
  const base = raw?.trim().replace(/\/+$/, '');
  if (!base) return undefined;
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(
      'artifact.oss.publicBaseUrl must start with http:// or https://.',
    );
  }
  return base;
}

/**
 * Option C, native Aliyun OSS backend (zero new dependencies). Uploads the
 * artifact with a self-signed PUT Object request over the built-in fetch and
 * returns the public URL. Credentials come from the environment — never stored.
 * The object key is deterministic (`{prefix}/{id}/index.html`), so re-publishing
 * overwrites in place and the URL stays stable.
 *
 * 日本語
 * 方式 C の、ネイティブ Aliyun OSS バックエンド（新たな依存ゼロ）。組み込みの fetch を使い、
 * 自前署名の PUT Object リクエストでアーティファクトをアップロードし、公開 URL を返す。
 * 認証情報は環境変数から取得し、保存はしない。オブジェクトキーは決定的（`{prefix}/{id}/index.html`）なので、
 * 再公開するとその場で上書きされ、URL は変わらない。
 *
 * 【補足】deps はテスト用の依存注入（httpPut・認証情報の取得関数・現在時刻）。
 * 省略時は defaultHttpPut / ossCredentialsFromEnv / new Date() を使う。
 */
export class OssPublisher implements ArtifactPublisher {
  readonly kind = 'oss';

  constructor(
    private readonly config: ArtifactOssConfig,
    private readonly deps: {
      httpPut?: HttpPut;
      credentials?: () => OssCredentials | undefined;
      now?: () => Date;
    } = {},
  ) {}

  // 【補足】処理手順: 設定・認証情報の検証 → キーと Date・Content-MD5 の計算 → signOssPut() で署名 →
  // https://<bucket>.<endpoint>/<key> へ PUT → publicBaseUrl があればそれを基に、なければ PUT 先を URL として返す。
  // Content-MD5 はサーバー側での改ざん・破損検知に使われ、署名対象にも含まれる。
  async publish(
    input: PublishArtifactInput,
    signal?: AbortSignal,
  ): Promise<PublishedArtifact> {
    const bucket = this.config.bucket?.trim();
    const rawEndpoint = this.config.endpoint?.trim();
    if (!bucket) {
      throw new Error('artifact.oss.bucket is not configured.');
    }
    if (!rawEndpoint) {
      throw new Error(
        'artifact.oss.endpoint is not configured (e.g. "oss-cn-hangzhou.aliyuncs.com").',
      );
    }
    const endpoint = normalizeEndpoint(rawEndpoint);
    const credentials = (this.deps.credentials ?? ossCredentialsFromEnv)();
    if (!credentials) {
      throw new Error(
        'OSS credentials not found. Set OSS_ACCESS_KEY_ID and OSS_ACCESS_KEY_SECRET (or ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET).',
      );
    }

    const prefix = normalizeKeyPrefix(this.config.keyPrefix);
    const key = `${prefix}/${input.id}/index.html`;
    const base = normalizePublicBaseUrl(this.config.publicBaseUrl);
    const acl = this.config.acl ?? 'public-read';
    const date = (this.deps.now ? this.deps.now() : new Date()).toUTCString();
    const contentMd5 = createHash('md5')
      .update(input.html, 'utf8')
      .digest('base64');

    const { authorization, ossHeaders } = signOssPut({
      credentials,
      bucket,
      key,
      contentMd5,
      contentType: CONTENT_TYPE,
      date,
      acl,
    });

    const putUrl = `https://${bucket}.${endpoint}/${key}`;
    const httpPut = this.deps.httpPut ?? defaultHttpPut;
    await httpPut(
      putUrl,
      {
        Date: date,
        'Content-MD5': contentMd5,
        'Content-Type': CONTENT_TYPE,
        Authorization: authorization,
        ...ossHeaders,
      },
      input.html,
      signal,
    );

    const url = base ? `${base}/${key}` : putUrl;
    return { id: input.id, url };
  }
}
