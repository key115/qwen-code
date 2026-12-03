/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  OssPublisher,
  signOssPut,
  ossCredentialsFromEnv,
  type HttpPut,
  type OssCredentials,
} from './oss-publisher.js';

// 【補足】このファイルの役割: oss-publisher.ts のテスト。OssPublisher はアーティファクトの HTML を
// Alibaba Cloud OSS（Object Storage Service: AWS S3 相当のオブジェクトストレージ）へ HTTP PUT で
// アップロードし、公開 URL を返す公開先実装（設定で公開先が 'oss' のとき create-publisher.ts から生成）。
// 依存性注入で httpPut（HTTP 送信）・credentials（認証情報の取得）・now（現在時刻）を差し替え、
// 実際の通信なしに署名ヘッダーや URL を検証する。一部テストはグローバル fetch をスタブしている。

// 【補足】テスト用のダミー認証情報・入力・固定時刻。時刻を固定するのは、署名に Date ヘッダーが
// 含まれるため（時刻が変わると署名も変わり、結果が再現できなくなる）。
const creds: OssCredentials = {
  accessKeyId: 'AKID',
  accessKeySecret: 'SECRET',
};
const input = { id: 'cafe1234', title: 'T', html: '<p>hi</p>' };
const fixedNow = () => new Date('2026-06-21T00:00:00Z');

// 【補足】signOssPut は OSS の PUT リクエスト用署名（HMAC 方式の Authorization: OSS <AccessKeyId>:<署名>）を作る。
// 秘密鍵そのものは送らず、リクエスト内容から計算した署名だけを送ることで認証する仕組み。
describe('signOssPut', () => {
  const base = {
    credentials: creds,
    bucket: 'bkt',
    key: 'artifacts/cafe1234/index.html',
    contentMd5: '2jmj7l5rSw0yVb/vlWAYkK/YBwk=',
    contentType: 'text/html',
    date: 'Sun, 21 Jun 2026 00:00:00 GMT',
    acl: 'public-read',
  };

  it('produces an OSS Authorization header and the acl header', () => {
    const { authorization, ossHeaders } = signOssPut(base);
    expect(authorization).toMatch(/^OSS AKID:.+/);
    // base64 signature after the colon
    // コロンの後ろは Base64 形式の署名
    expect(authorization.split(':')[1]).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(ossHeaders['x-oss-object-acl']).toBe('public-read');
  });

  // 【補足】同じ入力なら同じ署名（決定的: deterministic）、オブジェクトキーが変われば署名も変わること。
  // キーが署名に含まれないと、1 つの署名で別のパスに書き込めてしまう。
  it('is deterministic and key-sensitive', () => {
    expect(signOssPut(base).authorization).toBe(signOssPut(base).authorization);
    const other = signOssPut({ ...base, key: 'artifacts/other/index.html' });
    expect(other.authorization).not.toBe(signOssPut(base).authorization);
  });

  // 【補足】STS（一時的な認証情報）を使う場合は、セキュリティトークンをヘッダーに付けること。
  it('includes the security token header when present', () => {
    const { ossHeaders } = signOssPut({
      ...base,
      credentials: { ...creds, securityToken: 'STS' },
    });
    expect(ossHeaders['x-oss-security-token']).toBe('STS');
  });
});

// 【補足】環境変数から認証情報を読み取る関数の検証。OSS_* を優先し、無ければ ALIBABA_CLOUD_* を使い、
// どちらも無ければ undefined を返す。`as NodeJS.ProcessEnv` は通常のオブジェクトを
// process.env と同じ型として扱うためのキャスト（本物の環境変数を汚さずにテストできる）。
describe('ossCredentialsFromEnv', () => {
  it('reads OSS_* names', () => {
    expect(
      ossCredentialsFromEnv({
        OSS_ACCESS_KEY_ID: 'a',
        OSS_ACCESS_KEY_SECRET: 'b',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      accessKeyId: 'a',
      accessKeySecret: 'b',
      securityToken: undefined,
    });
  });
  it('falls back to ALIBABA_CLOUD_* names', () => {
    expect(
      ossCredentialsFromEnv({
        ALIBABA_CLOUD_ACCESS_KEY_ID: 'a',
        ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'b',
        ALIBABA_CLOUD_SECURITY_TOKEN: 'STS',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      accessKeyId: 'a',
      accessKeySecret: 'b',
      securityToken: 'STS',
    });
  });
  it('returns undefined when missing', () => {
    expect(ossCredentialsFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});

describe('OssPublisher', () => {
  // 【補足】正常系。https://<bucket>.<endpoint>/<key> 形式（仮想ホスト形式: virtual-hosted style）の URL へ、
  // 署名・Content-MD5（改ざん検知用のハッシュ）・Content-Type・公開読み取り ACL・Date ヘッダー付きで
  // HTML 本文を PUT し、同じ URL を公開 URL として返すことを確認する。
  it('PUTs to the virtual-hosted URL with signed headers and returns the public url', async () => {
    let captured:
      | { url: string; headers: Record<string, string>; body: string }
      | undefined;
    const httpPut: HttpPut = async (url, headers, body) => {
      captured = { url, headers, body };
    };
    const pub = new OssPublisher(
      { bucket: 'bkt', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
      { httpPut, credentials: () => creds, now: fixedNow },
    );

    const res = await pub.publish(input);

    const expectedUrl =
      'https://bkt.oss-cn-hangzhou.aliyuncs.com/artifacts/cafe1234/index.html';
    expect(captured?.url).toBe(expectedUrl);
    expect(captured?.headers['Authorization']).toMatch(/^OSS AKID:/);
    expect(captured?.headers['Content-MD5']).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(captured?.headers['Content-Type']).toBe('text/html');
    expect(captured?.headers['x-oss-object-acl']).toBe('public-read');
    expect(captured?.headers['Date']).toBeTruthy();
    expect(captured?.body).toBe('<p>hi</p>');
    expect(res.url).toBe(expectedUrl);
  });

  // 【補足】publicBaseUrl（CDN など別ドメインの公開 URL）が設定されていれば、返す URL はそちらを使う。
  // スキーム（https://）が無い値は設定ミスとして、アップロード前に拒否する。
  it('uses publicBaseUrl for the returned url when set', async () => {
    const httpPut: HttpPut = async () => {};
    const res = await new OssPublisher(
      {
        bucket: 'bkt',
        endpoint: 'oss-cn-hangzhou.aliyuncs.com',
        publicBaseUrl: 'https://cdn.example.com/',
      },
      { httpPut, credentials: () => creds, now: fixedNow },
    ).publish(input);
    expect(res.url).toBe(
      'https://cdn.example.com/artifacts/cafe1234/index.html',
    );
  });

  it('rejects publicBaseUrl without a URL scheme', async () => {
    const httpPut = vi.fn<HttpPut>(async () => {});
    await expect(
      new OssPublisher(
        {
          bucket: 'bkt',
          endpoint: 'oss-cn-hangzhou.aliyuncs.com',
          publicBaseUrl: 'cdn.example.com',
        },
        { httpPut, credentials: () => creds, now: fixedNow },
      ).publish(input),
    ).rejects.toThrow(/publicBaseUrl/i);
    expect(httpPut).not.toHaveBeenCalled();
  });

  // 【補足】httpPut を注入しない既定の送信処理はグローバル fetch を使う。vi.stubGlobal で fetch を差し替え、
  // AbortSignal（タイムアウト用）が渡されることを確認する。タイムアウトが無いと、
  // ネットワーク障害時にツール呼び出しが永遠に終わらなくなる。finally で元に戻す。
  it('uses a timeout signal for default uploads', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response('', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await new OssPublisher(
        { bucket: 'bkt', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
        { credentials: () => creds, now: fixedNow },
      ).publish(input);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】OSS のエラー応答本文には AccessKeyId などの機微情報が含まれうるため、
  // 例外メッセージにはステータスコード（403）だけを入れ、本文は含めないこと。
  // 例外メッセージは LLM やログに渡るので、そこから認証情報が漏れるのを防ぐ。
  it('hides OSS error response bodies from thrown errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('secret AccessKeyId', { status: 403 })),
    );
    try {
      await expect(
        new OssPublisher(
          { bucket: 'bkt', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
          { credentials: () => creds, now: fixedNow },
        ).publish(input),
      ).rejects.toThrow('OSS upload failed: 403');
      await expect(
        new OssPublisher(
          { bucket: 'bkt', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
          { credentials: () => creds, now: fixedNow },
        ).publish(input),
      ).rejects.not.toThrow('AccessKeyId');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('honors a custom keyPrefix', async () => {
    let url = '';
    const httpPut: HttpPut = async (u) => {
      url = u;
    };
    await new OssPublisher(
      { bucket: 'bkt', endpoint: 'e.aliyuncs.com', keyPrefix: '/pages/' },
      { httpPut, credentials: () => creds, now: fixedNow },
    ).publish(input);
    expect(url).toBe('https://bkt.e.aliyuncs.com/pages/cafe1234/index.html');
  });

  // 【補足】不正な keyPrefix（'/' のみ、空白入り）はアップロード前に拒否すること。
  it('rejects invalid keyPrefix values', async () => {
    const httpPut = vi.fn<HttpPut>(async () => {});
    await expect(
      new OssPublisher(
        {
          bucket: 'bkt',
          endpoint: 'oss-cn-hangzhou.aliyuncs.com',
          keyPrefix: '/',
        },
        { httpPut, credentials: () => creds, now: fixedNow },
      ).publish(input),
    ).rejects.toThrow(/keyPrefix/i);
    await expect(
      new OssPublisher(
        {
          bucket: 'bkt',
          endpoint: 'oss-cn-hangzhou.aliyuncs.com',
          keyPrefix: 'bad prefix',
        },
        { httpPut, credentials: () => creds, now: fixedNow },
      ).publish(input),
    ).rejects.toThrow(/keyPrefix/i);
    expect(httpPut).not.toHaveBeenCalled();
  });

  // 【補足】bucket・endpoint・認証情報のいずれかが欠けていれば、どれが足りないか分かるエラーで失敗すること。
  it('rejects when bucket/endpoint/credentials are missing', async () => {
    const httpPut = vi.fn<HttpPut>(async () => {});
    await expect(
      new OssPublisher(
        { bucket: '', endpoint: 'e' },
        { httpPut, credentials: () => creds },
      ).publish(input),
    ).rejects.toThrow(/bucket/i);
    await expect(
      new OssPublisher(
        { bucket: 'b', endpoint: '' },
        { httpPut, credentials: () => creds },
      ).publish(input),
    ).rejects.toThrow(/endpoint/i);
    await expect(
      new OssPublisher(
        { bucket: 'b', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
        { httpPut, credentials: () => undefined },
      ).publish(input),
    ).rejects.toThrow(/credentials/i);
    expect(httpPut).not.toHaveBeenCalled();
  });

  // 【補足】endpoint が Alibaba Cloud（aliyuncs.com）以外なら、署名を作る前に拒否すること。
  // 任意のホストを許すと、署名付きリクエスト（認証情報由来のヘッダー）を攻撃者のサーバーへ送ってしまう恐れがある。
  it('rejects non-Aliyun OSS endpoints before signing credentials', async () => {
    const httpPut = vi.fn<HttpPut>(async () => {});
    await expect(
      new OssPublisher(
        { bucket: 'b', endpoint: 'evil.example.com' },
        { httpPut, credentials: () => creds },
      ).publish(input),
    ).rejects.toThrow(/aliyun oss endpoint/i);
    expect(httpPut).not.toHaveBeenCalled();
  });

  it('propagates upload failure', async () => {
    const httpPut: HttpPut = async () => {
      throw new Error('403 Forbidden');
    };
    await expect(
      new OssPublisher(
        { bucket: 'b', endpoint: 'oss-cn-hangzhou.aliyuncs.com' },
        { httpPut, credentials: () => creds, now: fixedNow },
      ).publish(input),
    ).rejects.toThrow(/403/);
  });
});
