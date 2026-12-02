/**
 * Tests for npm registry extension support.
 *
 * 日本語
 * npm レジストリ経由の拡張機能サポートのテスト。
 */

// 【補足】このファイルの役割: npm.ts（npm パッケージとして公開された拡張機能を、npm コマンドを使わず
// レジストリの HTTP API から直接取得・展開する処理）の単体テスト。対象は次のとおり:
// - parseNpmPackageSource / isScopedNpmPackage / isNpmPackage: インストール元文字列が npm パッケージかの判定と分解
//   （marketplace.ts の parseInstallSource() が種類判定に使う）。
// - resolveNpmRegistry: .npmrc からのレジストリ URL 決定。
// - downloadFromNpmRegistry: メタデータ取得 → tarball ダウンロード → 危険なリンクの検査 → 展開
//   （extensionManager.ts のインストール処理、managed-package.ts から呼ばれる）。
// - checkNpmUpdate: 更新有無の判定（github.ts の checkForExtensionUpdate() から呼ばれる）。
// node:fs / node:https / node:http / tar / node:stream/promises をすべてモックし、
// 実ネットワーク・実ファイルに触れずにリダイレクト・タイムアウト・サイズ上限・中断などの異常系を再現している。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseNpmPackageSource,
  isScopedNpmPackage,
  isNpmPackage,
  resolveNpmRegistry,
  checkNpmUpdate,
  downloadFromNpmRegistry,
} from './npm.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { ExtensionUpdateState } from './extensionManager.js';
import * as fs from 'node:fs';
import { promises as dns } from 'node:dns';

// 【補足】node:fs のモック。readFileSync は .npmrc の読み込み、existsSync / createWriteStream は tarball の保存、
// createReadStream は tar 検査用の読み込みストリーム（destroy() を持たせる理由は下の 'bounds rejected tar link collection' を参照）。
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
  createReadStream: vi.fn(() => ({ destroy: vi.fn() }) as never),
  createWriteStream: vi.fn(),
  promises: {
    readdir: vi.fn(),
    rename: vi.fn(),
    rmdir: vi.fn(),
    unlink: vi.fn(),
    mkdir: vi.fn(),
  },
}));

// 【補足】レスポンスをファイルへ流し込む pipeline() は即座に成功したことにする。
vi.mock('node:stream/promises', () => ({
  pipeline: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】parseNpmPackageSource(): `名前[@バージョン/タグ/範囲]` を name と version に分解する処理の検証。
describe('parseNpmPackageSource', () => {
  // 【補足】`it.each<[...]>` はジェネリクスで各行のタプル型（説明, 名前, バージョン）を明示している。
  // スコープ無し/付き、バージョン・タグ・semver 範囲（^1.0.0）の各パターンで分解結果を確認する。
  it.each<[string, string, string | undefined]>([
    ['unscoped', 'some-package', undefined],
    ['unscoped version', 'some-package', '1.2.0'],
    ['unscoped tag', 'some-package', 'beta'],
    ['without version', '@ali/openclaw-tmcp-dingtalk', undefined],
    ['with version', '@ali/openclaw-tmcp-dingtalk', '1.2.0'],
    ['with latest tag', '@scope/pkg', 'latest'],
    ['with semver range', '@scope/pkg', '^1.0.0'],
  ])('should parse package %s', (_, name, version) => {
    const result = parseNpmPackageSource(version ? `${name}@${version}` : name);
    expect(result.name).toBe(name);
    expect(result.version).toBe(version);
  });

  // 【補足】ローカルパスのような npm 名として不正な文字列は例外になること。
  it('should throw for invalid source', () => {
    expect(() => parseNpmPackageSource('./missing')).toThrow(
      'Invalid npm package source',
    );
  });

  // 【補足】不正なソースのエラーメッセージに含まれる URL の認証情報（user / token）が伏せ字になり、漏れないこと。
  it('should redact URL credentials in invalid source errors', () => {
    const source = 'https://user:token@example.com/some-package';

    let message = '';
    try {
      parseNpmPackageSource(source);
    } catch (error: unknown) {
      message = String(error);
    }

    expect(message).toContain(
      'https://***REDACTED***@example.com/some-package',
    );
    expect(message).not.toContain('user');
    expect(message).not.toContain('token');
  });
});

// 【補足】isScopedNpmPackage(): `@scope/name` 形式かどうかの判定。owner/repo や URL、ローカルパスとは区別する。
describe('isScopedNpmPackage', () => {
  it.each([
    ['scoped package', '@ali/openclaw-tmcp-dingtalk'],
    ['scoped package with version', '@ali/openclaw-tmcp-dingtalk@1.2.0'],
    ['scoped package with dots', '@my.org/my.pkg'],
  ])('should return true for %s', (_, source) => {
    expect(isScopedNpmPackage(source)).toBe(true);
  });

  it.each([
    ['owner/repo format', 'owner/repo'],
    ['unscoped package', 'some-package'],
    ['git URL', 'https://github.com/owner/repo'],
    ['local path', '/path/to/extension'],
  ])('should return false for %s', (_, source) => {
    expect(isScopedNpmPackage(source)).toBe(false);
  });
});

// 【補足】isNpmPackage(): スコープ有無を問わず npm パッケージ名として妥当かの判定。
// `.` や `_` で始まる名前（npm の命名規則で不可）、相対/絶対パス、Windows パス、owner/repo、URL、git@、
// 空白入り、`pkg@`（バージョン部が空）は npm パッケージとみなさないこと。
describe('isNpmPackage', () => {
  it.each([
    'some-package',
    'some-package@1.2.0',
    'some-package@beta',
    '@scope/pkg',
    '@scope/pkg@latest',
  ])('accepts %s', (source) => expect(isNpmPackage(source)).toBe(true));
  it.each([
    '.',
    '..',
    '.hidden',
    '_private',
    './missing',
    '../missing',
    '/absolute/path',
    'C:\\missing',
    'owner/repo',
    'https://example.com/pkg',
    'git@github.com:owner/repo',
    'some package',
    'pkg@',
  ])('rejects %s', (source) => expect(isNpmPackage(source)).toBe(false));
});

// 【補足】resolveNpmRegistry(): 使用するレジストリ URL の決定順序を検証する。
// 優先順位: CLI の明示指定 > .npmrc のスコープ別 registry > .npmrc の既定 registry > registry.npmjs.org。
// いずれも末尾の `/` は取り除かれる。.npmrc の内容は fs.readFileSync のモックで与える。
describe('resolveNpmRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return CLI override when provided', () => {
    const result = resolveNpmRegistry(
      '@ali',
      'https://registry.npmmirror.com/',
    );
    expect(result).toBe('https://registry.npmmirror.com');
  });

  it('should return scoped registry from .npmrc', () => {
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      '@ali:registry=https://registry.npmmirror.com/\nregistry=https://custom.registry.com/',
    );

    const result = resolveNpmRegistry('@ali');
    expect(result).toBe('https://registry.npmmirror.com');
  });

  it('should return default registry from .npmrc when no scoped match', () => {
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      'registry=https://custom.registry.com/',
    );

    const result = resolveNpmRegistry('@other');
    expect(result).toBe('https://custom.registry.com');
  });

  // 【補足】スコープ無しパッケージでは、`@scope:registry` や（npm の仕様に無い）`pkg:registry` の行を使わず、
  // 既定の registry だけを使うこと。
  it('uses only the default registry for an unscoped package', () => {
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      '@scope:registry=https://scoped.example.com/\npkg:registry=https://wrong.example.com/\nregistry=https://default.example.com/',
    );
    expect(resolveNpmRegistry(undefined)).toBe('https://default.example.com');
  });

  // 【補足】.npmrc が読めない（ENOENT）場合は公式レジストリにフォールバックすること。
  it('should return npmjs.org as fallback', () => {
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });

    const result = resolveNpmRegistry('@ali');
    expect(result).toBe('https://registry.npmjs.org');
  });
});

// Mock https/http for checkNpmUpdate tests
// checkNpmUpdate のテスト用に https / http をモックする
// 【補足】vi.mock はファイルのどこに書いても先頭に巻き上げられるため、ここに書いても上の describe にも効く。
// tar の t（一覧＝検査）と x（展開）もモックし、実アーカイブ無しでリンク検査の流れを再現する。
vi.mock('node:https', () => ({
  get: vi.fn(),
}));

vi.mock('node:http', () => ({
  get: vi.fn(),
}));

vi.mock('tar', () => ({
  t: vi.fn(),
  x: vi.fn(),
}));

// We need to import https after mocking
// モックした後に https を import する必要がある
// 【補足】トップレベル await（ESM のモジュール直下で await が使える機能）による動的 import で、
// モック済みモジュールの参照を取得している。vi.mocked(https.get) で設定するために必要。
const https = await import('node:https');
const http = await import('node:http');
const tar = await import('tar');

/**
 * Answers the n-th https.get call (1-based) with the response `reply` returns
 * (none when it returns undefined; it may answer later through `respond`),
 * and returns `request(n)` as the client request.
 *
 * 日本語
 * n 回目（1 始まり）の https.get 呼び出しに、`reply` が返すレスポンスで応答する
 * （undefined を返した場合は応答しない。後から `respond` 経由で応答してもよい）。
 * クライアントのリクエストとしては `request(n)` を返す。
 * 【補足】呼び出し回数 n で応答を変えられるので、「1 回目はメタデータ、2 回目はリダイレクト、3 回目は tarball」
 * のような一連の HTTP のやり取りを表現できる。
 */
function mockGet(
  reply: (n: number, respond: (res: object) => void) => object | void,
  request: (n: number) => object = () => ({
    on: vi.fn().mockReturnThis(),
    destroy: vi.fn(),
  }),
) {
  let n = 0;
  vi.mocked(https.get).mockImplementation(
    (_url: unknown, _options: unknown, callback: unknown) => {
      n += 1;
      const respond = (res: object) => {
        if (typeof callback === 'function') callback(res as never);
      };
      const res = reply(n, respond);
      if (res) respond(res);
      return request(n) as never;
    },
  );
}

/** `{ statusCode, headers: {}, on }`, with `extra` adding or replacing fields. （`extra` でフィールドを追加・上書きしたレスポンスのスタブ） */
const response = <T extends object>(statusCode: number, extra: T) => ({
  statusCode,
  headers: {},
  on: vi.fn(),
  ...extra,
});

/** Metadata redirects are drained with `resume`, tarball ones `destroy`ed. （メタデータのリダイレクトは `resume` で読み捨て、tarball のものは `destroy` で破棄される） */
// 【補足】`[cleanup]: vi.fn()` は計算プロパティ名で、引数の文字列（'resume' か 'destroy'）をキーにしている。
const redirect = (location: string, cleanup: 'resume' | 'destroy') =>
  response(302, { headers: { location }, [cleanup]: vi.fn() });

// 【補足】ステータス 200 の tarball レスポンス（pipe でファイルへ流す想定）。
const tarball = (destroy = vi.fn()) =>
  response(200, { pipe: vi.fn(), destroy });

/** A 200 response that emits `data` as one JSON chunk and then ends. （`data` を 1 つの JSON チャンクとして送出して終了するステータス 200 のレスポンス） */
const jsonResponse = (data: object) =>
  response(200, {
    on: vi.fn((event: string, handler: (data?: Buffer) => void) => {
      if (event === 'data') handler(Buffer.from(JSON.stringify(data)));
      if (event === 'end') handler();
    }),
  });

/** Metadata whose only version, 1.0.0 (latest), has this tarball. （唯一のバージョン 1.0.0（latest）がこの tarball を持つメタデータ） */
const npmMetadataResponse = (tarball: string) =>
  jsonResponse({
    'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { dist: { tarball } } },
  });

const TGZ = 'https://registry.example.com/pkg.tgz';

// 【補足】正常系のダウンロードを準備する: 1 回目の get にメタデータ、2 回目以降に tarball を返す。
// tarballBytes を指定すると、その長さを持つ data チャンクを 1 つ送出する（サイズ上限の検証用。実データは確保しない）。
function mockNpmDownload(tarballUrl: string, tarballBytes?: number) {
  mockGet((n) =>
    n === 1
      ? npmMetadataResponse(tarballUrl)
      : response(200, {
          on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
            if (event === 'data' && tarballBytes !== undefined) {
              handler({ length: tarballBytes } as Buffer);
            }
          }),
          pipe: vi.fn(),
          destroy: vi.fn(),
        }),
  );
}

/** Downloads @scope/pkg from registry.example.com; `meta` overrides fields. （registry.example.com から @scope/pkg をダウンロードする。`meta` でフィールドを上書きできる） */
const download = (
  meta: Partial<ExtensionInstallMetadata> = {},
  signal?: AbortSignal,
) =>
  downloadFromNpmRegistry(
    {
      source: '@scope/pkg',
      type: 'npm',
      registryUrl: 'https://registry.example.com',
      ...meta,
    },
    '/tmp/qwen-extension',
    signal,
  );

/** Serves one tar entry list to the next tar.t inspection. （次回の tar.t による検査に、指定した tar エントリ一覧を返す） */
// 【補足】tar.t の onReadEntry コールバックにエントリを 1 件ずつ渡し、アーカイブを読んだかのように見せる。
function mockTarEntries(...entries: Array<{ type: string; path: string }>) {
  mockNpmDownload(TGZ);
  vi.mocked(tar.t).mockImplementationOnce(async (options) => {
    for (const entry of entries) options.onReadEntry?.(entry as never);
  });
}

/** Crosses the 120s download deadline; `outcome` must reject with it. （120 秒のダウンロード期限を越えさせ、`outcome` がそのタイムアウトで reject されることを検証する） */
// 【補足】先に .catch() でエラーを値に変換しておくのは、タイマーを進めている間に reject が
// 未処理の Promise 拒否（unhandled rejection）として報告されるのを防ぐため。
async function expectTimedOut(outcome: Promise<unknown>) {
  const settled = outcome.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(120_000);
  await expect(settled).resolves.toMatchObject({
    message: 'npm tarball download timed out after 120000ms',
  });
}

// 【補足】downloadFromNpmRegistry() の正常系と、認証トークンの送信先、エラー時の後始末、リダイレクト、
// 中断（AbortSignal）、tar のリンク検査、サイズ上限、タイムアウトを検証する。
describe('downloadFromNpmRegistry', () => {
  // 【補足】書き込みストリームは on('finish') 登録時に即座に完了を通知し、tar の検査・展開は成功させる既定設定。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.createWriteStream).mockReturnValue({
      on: vi.fn((event: string, handler: () => void) => {
        if (event === 'finish') {
          handler();
        }
      }),
      close: vi.fn((callback: () => void) => callback()),
      destroy: vi.fn(),
    } as never);
    vi.mocked(tar.t).mockResolvedValue(undefined);
    vi.mocked(tar.x).mockResolvedValue(undefined);
  });

  // 【補足】偽タイマーと vi.stubEnv で差し替えた環境変数（NPM_TOKEN）を元に戻す。
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // 【補足】スコープ無しパッケージのメタデータを `<registry>/<name>` から取得し、latest の 1.0.0 を採用すること。
  it('downloads an unscoped package from its registry metadata', async () => {
    mockNpmDownload(TGZ);
    const result = await download({ source: 'some-package' });
    expect(result).toMatchObject({ type: 'npm', version: '1.0.0' });
    expect(vi.mocked(https.get).mock.calls[0]?.[0]).toBe(
      'https://registry.example.com/some-package',
    );
  });

  // 【補足】環境変数 NPM_TOKEN は設定済みのレジストリ（ここでは既定の npmjs.org）向けのもの。
  // 別のレジストリ（registry.example.com）を指定した場合は送らない（第三者へのトークン漏洩防止）。
  it('does not send the ambient npm token to an override registry', async () => {
    vi.stubEnv('NPM_TOKEN', 'ambient-secret');
    mockNpmDownload(TGZ);

    await download();

    expect(vi.mocked(https.get).mock.calls[0]?.[1]).toMatchObject({
      headers: {},
    });
  });

  // 【補足】指定レジストリのオリジン（スキーム+ホスト+ポート）が設定済みレジストリと同じなら、パスが違っても
  // Authorization: Bearer ヘッダーで NPM_TOKEN を送ること。
  it('sends the ambient npm token to the configured registry origin', async () => {
    vi.stubEnv('NPM_TOKEN', 'ambient-secret');
    mockNpmDownload('https://registry.npmjs.org/pkg.tgz');

    await download({ registryUrl: 'https://registry.npmjs.org/custom-path' });

    expect(vi.mocked(https.get).mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer ambient-secret' },
    });
  });

  // 【補足】メタデータ取得が 404 の場合、エラーメッセージの URL の認証情報が伏せ字になり（スコープ名の `/` は %2f にエンコード）、
  // レスポンスは resume() で読み捨てられる（ソケットを解放するため）こと。
  it('redacts credentialed registry URLs in metadata request errors', async () => {
    const res = response(404, { resume: vi.fn() });
    mockGet(() => res);

    await expect(
      download({ registryUrl: 'https://user:token@registry.example.com' }),
    ).rejects.toThrow(
      'npm registry request failed with status 404: https://***REDACTED***@registry.example.com/@scope%2fpkg',
    );
    expect(res.resume).toHaveBeenCalled();
  });

  // 【補足】レスポンスストリームで 'error' が発生したら、そのエラーオブジェクトのまま reject されること。
  // queueMicrotask() でハンドラー登録後に非同期でエラーを発火させている。
  it('rejects npm metadata response stream errors', async () => {
    const responseError = new Error('metadata response interrupted');
    mockGet(() =>
      response(200, {
        on: vi.fn((event: string, handler: (error?: Error) => void) => {
          if (event === 'error') queueMicrotask(() => handler(responseError));
        }),
      }),
    );

    await expect(download()).rejects.toBe(responseError);
  });

  // 【補足】メタデータが上限（10 MiB）を超えたら（6 MiB × 2）レスポンスを 1 回だけ destroy() して失敗すること。
  it('destroys npm metadata responses that exceed the size limit', async () => {
    const res = response(200, {
      destroy: vi.fn(),
      on: vi.fn((event: string, handler: (data?: Buffer) => void) => {
        if (event === 'data') {
          handler(Buffer.alloc(6 * 1024 * 1024));
          handler(Buffer.alloc(6 * 1024 * 1024));
        }
        if (event === 'end') handler();
      }),
    });
    mockGet(() => res);

    await expect(download()).rejects.toThrow(
      'npm package metadata exceeded maximum size',
    );
    expect(res.destroy).toHaveBeenCalledOnce();
  });

  // 【補足】tarball の取得が 200 以外（503）なら、レスポンスを破棄してから失敗すること（接続を放置しない）。
  it('destroys non-200 npm tarball responses before rejecting', async () => {
    const res = response(503, { destroy: vi.fn() });
    mockGet((n) => (n === 1 ? npmMetadataResponse(TGZ) : res));

    await expect(download()).rejects.toThrow(
      'Failed to download npm tarball: status 503',
    );
    expect(res.destroy).toHaveBeenCalled();
  });

  // 【補足】開始前に中断済みの AbortSignal なら、通信も tar 処理も行わずに中断理由そのもので reject されること。
  it('preserves the original reason for a pre-aborted npm download', async () => {
    const controller = new AbortController();
    const reason = new Error('download cancelled');
    controller.abort(reason);

    await expect(download({}, controller.signal)).rejects.toBe(reason);
    expect(https.get).not.toHaveBeenCalled();
    expect(tar.t).not.toHaveBeenCalled();
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】大文字の HTTPS:// でも https クライアントを選ぶこと（http.get が呼ばれたら例外になるよう仕掛けている）。
  it('uses the HTTPS client for uppercase HTTPS tarball URLs', async () => {
    vi.mocked(http.get).mockImplementation(() => {
      throw new Error('wrong client');
    });
    mockNpmDownload('HTTPS://registry.example.com/@scope/pkg/-/pkg-1.0.0.tgz');

    await expect(
      download({ registryUrl: 'HTTPS://registry.example.com' }),
    ).resolves.toEqual({ version: '1.0.0', type: 'npm' });
    expect(https.get).toHaveBeenCalledTimes(2);
    expect(http.get).not.toHaveBeenCalled();
  });

  // 【補足】'public' ネットワークポリシーでは、メタデータが指す tarball URL が http（しかもループバック）なら
  // 'must use HTTPS' で拒否し、tarball の取得は行わないこと（悪意あるメタデータによる SSRF の防止）。
  it('rejects a public-policy tarball URL targeting the private network', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
    ] as never);
    mockGet(() => npmMetadataResponse('http://127.0.0.1/internal.tgz'));

    await expect(download({ networkPolicy: 'public' })).rejects.toThrow(
      'must use HTTPS',
    );

    expect(https.get).toHaveBeenCalledTimes(1);
    expect(http.get).not.toHaveBeenCalled();
  });

  // 【補足】メタデータ取得時の相対パスのリダイレクト（Location: /redirected-metadata）を元の URL 基準で解決して追うこと。
  it('resolves relative npm metadata redirects', async () => {
    mockGet((n) =>
      n === 1
        ? redirect('/redirected-metadata', 'resume')
        : n === 2
          ? npmMetadataResponse(TGZ)
          : tarball(),
    );

    await expect(download()).resolves.toEqual({
      version: '1.0.0',
      type: 'npm',
    });
    expect(vi.mocked(https.get).mock.calls[1]?.[0]).toBe(
      'https://registry.example.com/redirected-metadata',
    );
  });

  // 【補足】非同期に返されたリダイレクトの Location が URL として不正（http://[）なら、例外を投げて
  // 未処理のまま落ちるのではなく、Promise の reject として 'Invalid npm redirect URL' を返すこと。
  it('rejects an invalid npm metadata redirect from an async response', async () => {
    mockGet((_n, respond) => {
      queueMicrotask(() => respond(redirect('http://[', 'resume')));
    });

    await expect(download()).rejects.toThrow(
      'Invalid npm redirect URL: http://[',
    );
    expect(tar.t).not.toHaveBeenCalled();
  });

  // 【補足】メタデータのリダイレクトが無限ループする場合、上限（10 回）を超えた時点で打ち切ること。
  // 呼び出し回数 11 = 最初の 1 回 + リダイレクト 10 回。
  it('stops following npm metadata redirect loops', async () => {
    mockGet(() => redirect('/metadata-loop', 'resume'));

    await expect(download()).rejects.toThrow(
      'Too many redirects while fetching npm package metadata',
    );
    expect(https.get).toHaveBeenCalledTimes(11);
  });

  // 【補足】tarball 取得時の相対パスのリダイレクトも同様に解決して追うこと（3 回目の get が解決後の URL）。
  it('resolves relative npm tarball redirects', async () => {
    mockGet((n) =>
      n === 1
        ? npmMetadataResponse(TGZ)
        : n === 2
          ? redirect('/pkg-final.tgz', 'destroy')
          : tarball(),
    );

    await expect(download()).resolves.toEqual({
      version: '1.0.0',
      type: 'npm',
    });
    expect(vi.mocked(https.get).mock.calls[2]?.[0]).toBe(
      'https://registry.example.com/pkg-final.tgz',
    );
  });

  // 【補足】tarball のリダイレクトループも打ち切ること。呼び出し回数 12 = メタデータ 1 回 + tarball 側 11 回。
  it('stops following npm tarball redirect loops', async () => {
    mockGet((n) =>
      n === 1 ? npmMetadataResponse(TGZ) : redirect('/tarball-loop', 'destroy'),
    );

    await expect(download()).rejects.toThrow(
      'Too many redirects while downloading npm package',
    );
    expect(https.get).toHaveBeenCalledTimes(12);
  });

  // 【補足】リダイレクト後の 3 回目のリクエスト中に中断された場合を再現する。
  // 1. 3 回目の get が呼ばれるまで vi.waitFor() で待ち、その時点では signal が未中断であることを確認。
  // 2. controller.abort(reason) の後、リクエストの 'error' ハンドラーに一般的なエラーを送る。
  // 3. 結果は一般的なエラーではなく元の中断理由（reason）で reject され、tar 処理は行われないこと。
  // `function (this: unknown, ...)` はアロー関数ではない通常関数で、`return this` により on() のメソッドチェーンを可能にしている。
  it('preserves the original abort reason during a redirected npm download', async () => {
    const controller = new AbortController();
    const reason = new Error('download cancelled');
    let finalRequestError: ((error: Error) => void) | undefined;
    mockGet(
      (n) =>
        n === 1
          ? npmMetadataResponse(TGZ)
          : n === 2
            ? redirect('/pkg-final.tgz', 'destroy')
            : undefined,
      (n) => ({
        on: vi.fn(function (
          this: unknown,
          event: string,
          handler: (error: Error) => void,
        ) {
          if (n === 3 && event === 'error') finalRequestError = handler;
          return this;
        }),
        destroy: vi.fn(),
      }),
    );

    const outcome = download({}, controller.signal);
    await vi.waitFor(() => expect(https.get).toHaveBeenCalledTimes(3));
    expect(
      (vi.mocked(https.get).mock.calls[2]?.[1] as { signal?: AbortSignal })
        .signal?.aborted,
    ).toBe(false);

    controller.abort(reason);
    finalRequestError?.(new Error('request aborted'));

    await expect(outcome).rejects.toBe(reason);
    expect(tar.t).not.toHaveBeenCalled();
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】tarball にシンボリックリンク／ハードリンクのエントリがあれば、展開（tar.x）前に拒否すること。
  // リンクを展開すると展開先ディレクトリの外のファイルを指したり上書きしたりできてしまうため（パストラバーサル対策）。
  it.each(['SymbolicLink', 'Link'] as const)(
    'rejects npm tarballs containing %s entries before extraction',
    async (type) => {
      mockTarEntries({ type, path: 'package/escape' });

      await expect(download()).rejects.toThrow(
        'Tar archive contains unsupported link entry: package/escape',
      );
      expect(tar.x).not.toHaveBeenCalled();
    },
  );

  // 【補足】拒否したエントリのパスをエラーメッセージに含める際、改行・ESC・BEL などの制御文字（OSC 8 ハイパーリンク等の
  // 端末エスケープシーケンス）を除去し、200 文字に切り詰めて末尾を '...' にすること（ログ/端末の汚染防止）。
  it('sanitizes and bounds rejected tar entry paths', async () => {
    mockTarEntries({
      type: 'SymbolicLink',
      path: `escape\n\u001b]8;;https://example.com\u0007${'x'.repeat(300)}`,
    });

    let message = '';
    try {
      await download();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).not.toContain('\n');
    expect(message).not.toContain('\r');
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u0007');
    expect(message).toContain('Tar archive contains unsupported link entry:');
    expect(message).toHaveLength(
      'Tar archive contains unsupported link entry: '.length + 200,
    );
    expect(message.endsWith('...')).toBe(true);
  });

  // 【補足】制御文字を除去した結果パスが空になる場合も、'<sanitized empty path>' と表示して拒否すること。
  it('rejects tar links whose sanitized path is empty', async () => {
    mockTarEntries({ type: 'SymbolicLink', path: '\u001b[31m\u001b[0m\u0007' });

    await expect(download()).rejects.toThrow(
      'Tar archive contains unsupported link entry: <sanitized empty path>',
    );
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】リンクが複数あれば、件数とすべてのパスをまとめて報告すること。
  it('reports every rejected tar link', async () => {
    mockTarEntries(
      { type: 'SymbolicLink', path: 'package/first-link' },
      { type: 'Link', path: 'package/second-link' },
    );

    await expect(download()).rejects.toThrow(
      'Tar archive contains 2 unsupported link entries: package/first-link, package/second-link',
    );
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】リンクが 100 件を超えたら収集を打ち切り（メモリ消費の上限）、'more than 100' と報告すること。
  it('bounds rejected tar link collection', async () => {
    mockTarEntries(
      ...Array.from({ length: 101 }, (_, index) => ({
        type: 'SymbolicLink',
        path: `package/link-${index}`,
      })),
    );

    await expect(download()).rejects.toThrow(
      'more than 100 unsupported link entries',
    );
    expect(tar.x).not.toHaveBeenCalled();

    // Tripping the link-count cap makes failValidation destroy the read
    // stream, so the mocked stream must be destroyable: before it was, this
    // path raised a TypeError inside the tar.t mock instead of completing.
    // リンク数の上限に達すると failValidation が読み込みストリームを破棄するので、モックのストリームは
    // destroy できなければならない。そうなる前は、この経路が完了せずに tar.t のモック内で TypeError を起こしていた。
    const createdStream = vi.mocked(fs.createReadStream).mock.results[0]
      ?.value as { destroy: ReturnType<typeof vi.fn> } | undefined;
    expect(createdStream?.destroy).toHaveBeenCalled();
    await expect(
      vi.mocked(tar.t).mock.results[0]?.value as Promise<unknown>,
    ).resolves.toBeUndefined();
  });

  // 【補足】tar の検査中に中断された場合、検査と展開の間で中断を確認し、展開（tar.x）に進まないこと。
  it('stops between tar inspection and extraction when cancelled', async () => {
    const controller = new AbortController();
    const reason = new Error('inspection cancelled');
    mockNpmDownload(TGZ);
    vi.mocked(tar.t).mockImplementationOnce(async () => {
      controller.abort(reason);
    });

    await expect(download({}, controller.signal)).rejects.toBe(reason);
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】tarball が 100 MiB を 1 バイトでも超えたら失敗し、検査（tar.t）に進まないこと。
  it('rejects npm tarballs larger than 100 MB', async () => {
    mockNpmDownload(TGZ, 100 * 1024 * 1024 + 1);

    await expect(download()).rejects.toThrow(
      'npm extension archive download exceeded maximum size of 104857600 bytes',
    );
    expect(tar.t).not.toHaveBeenCalled();
  });

  // 【補足】tarball のリクエストに応答が無い（2 回目の get が応答しない）場合、120 秒でタイムアウトし
  // リクエストを 1 回だけ destroy() すること。
  it('times out a stalled npm tarball download', async () => {
    vi.useFakeTimers();
    const destroy = vi.fn();
    mockGet(
      (n) => (n === 1 ? npmMetadataResponse(TGZ) : undefined),
      () => ({ on: vi.fn().mockReturnThis(), destroy }),
    );

    await expectTimedOut(download());
    expect(destroy).toHaveBeenCalledOnce();
  });

  // 【補足】'public' ポリシーでは tarball のホスト（cdn.example.com）も接続前に DNS 解決・検査する。
  // その 2 回目の DNS 解決が期限を過ぎても終わらない場合、タイムアウトで失敗し、
  // 後から DNS が解決しても tarball の https.get は開始されない（get はメタデータの 1 回のみ）ことを確認する。
  it('does not start a tarball request when DNS outlives the deadline', async () => {
    vi.useFakeTimers();
    let resolveTarballDns: ((value: unknown) => void) | undefined;
    const lookup = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }] as never)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveTarballDns = resolve;
          }) as never,
      );
    mockGet(() => npmMetadataResponse('https://cdn.example.com/pkg.tgz'));

    const outcome = download({ networkPolicy: 'public' }).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    await expectTimedOut(outcome);
    expect(https.get).toHaveBeenCalledOnce();
    resolveTarballDns?.([{ address: '8.8.4.4', family: 4 }]);
    await Promise.resolve();
    expect(https.get).toHaveBeenCalledOnce();
  });

  // 【補足】tarball のレスポンスが途中で止まった場合、期限でレスポンスと書き込み中のファイルストリームの両方を
  // destroy() し、検査・展開に進まないこと（中途半端なファイルやソケットを残さない）。
  it('destroys a stalled npm response and file at the download deadline', async () => {
    vi.useFakeTimers();
    const responseDestroy = vi.fn();
    const fileDestroy = vi.fn();
    vi.mocked(fs.createWriteStream).mockReturnValue({
      on: vi.fn(),
      close: vi.fn(),
      destroy: fileDestroy,
    } as never);
    mockGet((n) =>
      n === 1 ? npmMetadataResponse(TGZ) : tarball(responseDestroy),
    );

    await expectTimedOut(download());
    expect(responseDestroy).toHaveBeenCalledOnce();
    expect(fileDestroy).toHaveBeenCalledOnce();
    expect(tar.t).not.toHaveBeenCalled();
    expect(tar.x).not.toHaveBeenCalled();
  });

  // 【補足】期限はリダイレクトごとにリセットされず、ダウンロード全体で 120 秒であることを確認する。
  // 2 回目の get が 119,999 ms 後にリダイレクトを返し、3 回目（リダイレクト先）が応答しないまま期限を迎えると、
  // その時点で実行中の 3 回目のリクエスト（childDestroy）が破棄される。
  it('times out the active request across npm tarball redirects', async () => {
    vi.useFakeTimers();
    const childDestroy = vi.fn();
    mockGet(
      (n, respond) => {
        if (n === 2) {
          setTimeout(
            () =>
              respond(redirect('https://cdn.example.com/pkg.tgz', 'destroy')),
            119_999,
          );
        }
        return n === 1 ? npmMetadataResponse(TGZ) : undefined;
      },
      (n) => ({
        on: vi.fn().mockReturnThis(),
        destroy: n === 3 ? childDestroy : vi.fn(),
      }),
    );

    await expectTimedOut(download());
    expect(childDestroy).toHaveBeenCalledOnce();
    expect(tar.t).not.toHaveBeenCalled();
    expect(tar.x).not.toHaveBeenCalled();
  });
});

// 【補足】checkNpmUpdate() の判定を、スコープ付き・スコープ無しの両方のパッケージ名で同じテスト群として実行する
// （describe.each によるパラメータ化）。releaseTag はインストール済みのバージョンを表す。
// .npmrc は読めない状態にし、registryUrl を明示して判定ロジックだけを検証する。
describe.each(['@scope/pkg', 'some-package'])(
  'checkNpmUpdate(%s)',
  (packageName) => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** Serves these dist-tags and versions, then checks `source`@`releaseTag`. （指定の dist-tags とバージョン一覧を返すようにして、`source`@`releaseTag` の更新を確認する） */
    const check = (
      source: string,
      releaseTag: string,
      tags: Record<string, string>,
      versions: string[],
      registryUrl = 'https://registry.npmjs.org',
    ) => {
      mockGet(() =>
        jsonResponse({
          'dist-tags': tags,
          versions: Object.fromEntries(
            versions.map((v) => [v, { dist: { tarball: '' } }]),
          ),
        }),
      );
      return checkNpmUpdate({ source, type: 'npm', releaseTag, registryUrl });
    };

    // 【補足】インストール済み 1.0.0 に対し latest が 2.0.0 なら「更新あり」。
    it('should report UPDATE_AVAILABLE when latest is newer', async () => {
      const result = await check(packageName, '1.0.0', { latest: '2.0.0' }, [
        '2.0.0',
      ]);
      expect(result).toBe(ExtensionUpdateState.UPDATE_AVAILABLE);
    });

    // 【補足】大文字の HTTPS:// のレジストリ URL でも https クライアントを使うこと。
    it('uses the HTTPS client for uppercase HTTPS registry URLs', async () => {
      vi.mocked(http.get).mockImplementation(() => {
        throw new Error('wrong client');
      });

      const result = await check(
        packageName,
        '1.0.0',
        { latest: '1.0.0' },
        ['1.0.0'],
        'HTTPS://registry.npmjs.org',
      );

      expect(result).toBe(ExtensionUpdateState.UP_TO_DATE);
      expect(https.get).toHaveBeenCalled();
      expect(http.get).not.toHaveBeenCalled();
    });

    // 【補足】latest とインストール済みが同じなら「最新」。
    it('should report UP_TO_DATE when latest matches', async () => {
      const result = await check(packageName, '1.0.0', { latest: '1.0.0' }, [
        '1.0.0',
      ]);
      expect(result).toBe(ExtensionUpdateState.UP_TO_DATE);
    });

    // 【補足】`@1.0.0` のように正確なバージョンを固定してインストールした場合は、latest が新しくても更新対象にしない。
    it('should report UP_TO_DATE for pinned exact version', async () => {
      const result = await check(
        `${packageName}@1.0.0`,
        '1.0.0',
        { latest: '2.0.0' },
        ['1.0.0', '2.0.0'],
      );
      expect(result).toBe(ExtensionUpdateState.UP_TO_DATE);
    });

    // 【補足】`@beta` でインストールした場合は latest ではなく beta の dist-tag と比較すること
    // （beta.1 → beta.2 で更新あり。latest の 1.0.0 にダウングレードしない）。
    it('should check correct dist-tag for non-latest tag installs', async () => {
      const result = await check(
        `${packageName}@beta`,
        '2.0.0-beta.1',
        { latest: '1.0.0', beta: '2.0.0-beta.2' },
        ['1.0.0', '2.0.0-beta.1', '2.0.0-beta.2'],
      );
      expect(result).toBe(ExtensionUpdateState.UPDATE_AVAILABLE);
    });

    // 【補足】beta タグの最新版を使っていれば「最新」。
    it('should report UP_TO_DATE for beta tag when on latest beta', async () => {
      const result = await check(
        `${packageName}@beta`,
        '2.0.0-beta.2',
        { latest: '1.0.0', beta: '2.0.0-beta.2' },
        ['1.0.0', '2.0.0-beta.2'],
      );
      expect(result).toBe(ExtensionUpdateState.UP_TO_DATE);
    });
  },
);
