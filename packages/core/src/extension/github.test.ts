/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOADER_ALLOWED_ENVIRONMENT_KEYS } from '../utils/load-simple-git.js';
import {
  checkForExtensionUpdate,
  cloneFromGit,
  downloadFromArchiveUrl,
  downloadFromGitHubRelease,
  downloadPublicGitHubArchiveFallback,
  extractArchiveFile,
  extractFile,
  findReleaseAsset,
  isArchiveShapedUrl,
  isSupportedArchivePath,
  isSupportedArchiveUrl,
  parseGitHubRepoForReleases,
  resetLocalGitVersionCacheForTesting,
  shouldUsePublicGitHubArchiveFallback,
} from './github.js';
import { simpleGit, type SimpleGit } from 'simple-git';
import * as os from 'node:os';
import type * as https from 'node:https';
import type { IncomingMessage } from 'node:http';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { promises as dns } from 'node:dns';
import { gzipSync } from 'node:zlib';
import * as tar from 'tar';
import * as archiver from 'archiver';
import {
  ExtensionUpdateState,
  copyExtension,
  type Extension,
  type ExtensionManager,
} from './extensionManager.js';
import { convertCompatibleExtension } from './extension-converter.js';
import { getErrorMessage } from '../utils/errors.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { EXTENSIONS_CONFIG_FILENAME } from './variables.js';
import { QODER_PLUGIN_MANIFEST } from './qoder-converter.js';
import { ExtensionStorage } from './storage.js';
import { assertTarArchiveLinksAreSafe } from './archive-safety.js';
import { AGENT_PLUGIN_SCHEMA } from './agent-plugins-v1/index.js';
import { prepareStoredGitCredential } from './extension-git-credentials.js';

// 【補足】このファイルの役割: github.ts（拡張機能を Git / GitHub Release / アーカイブ URL から取得・展開し、
// 更新を確認する処理群）の単体テスト。主な対象:
// - cloneFromGit(): git clone → ref の fetch → checkout。simple-git をモックし、渡すオプション（安全な git 設定、
//   認証ヘッダー、環境変数の許可リスト）を厳密に検証する。
// - downloadPublicGitHubArchiveFallback() / shouldUsePublicGitHubArchiveFallback(): 古い Git では 'public'
//   ネットワークポリシー（SSRF 対策の接続先固定）を守れないため、codeload.github.com のアーカイブで代替する経路。
// - checkForExtensionUpdate(): インストール種別ごとの更新確認。
// - downloadFromGitHubRelease() / findReleaseAsset() / parseGitHubRepoForReleases(): GitHub Release からの取得。
// - extractFile() / extractArchiveFile() / downloadFromArchiveUrl(): アーカイブの安全な展開とダウンロード。
// 本番の主な呼び出し元は extensionManager.ts のインストール・更新処理と managed-package.ts。
// https.get は mockHttpsGet、os.platform/arch は mockPlatform/mockArch で差し替え、アーカイブは tar / archiver で
// 実際に作って一時ディレクトリに展開する（展開処理の安全性は実ファイルで検証する）。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。vi.mock() は import より前に
// 巻き上げられるため、通常の const をファクトリ内で参照すると未初期化エラーになる。これを避けるために使う。
const mockPlatform = vi.hoisted(() => vi.fn());
const mockArch = vi.hoisted(() => vi.fn());
const mockHttpsGet = vi.hoisted(() => vi.fn());
// 【補足】node:os と node:https は実モジュールを読み込んだうえで platform / arch / get だけを差し替える部分モック。
// simple-git は自動モック（全エクスポートが vi.fn() になる）。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    platform: mockPlatform,
    arch: mockArch,
  };
});
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof https>();
  return {
    ...actual,
    get: mockHttpsGet,
  };
});
vi.mock('simple-git');

describe('git extension helpers', () => {
  beforeEach(() => {
    // 【補足】GITHUB_TOKEN を空にし、開発者の環境のトークンが Authorization ヘッダーに混入しないようにする。
    vi.stubEnv('GITHUB_TOKEN', '');
    // The simple-git loader enumerates the ambient indexed operator config
    // (GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS — CI runners set these for
    // safe.directory) into every client's allowlist, so clear it here: the
    // pinned-options assertions must not depend on the runner's environment.
    //
    // 日本語
    // simple-git のローダーは、環境にある番号付きの運用者設定（GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS。
    // CI ランナーは safe.directory のためにこれらを設定する）をすべてのクライアントの許可リストに列挙する。
    // そのためここで消しておく。固定オプションのアサーションが実行環境に依存してはならないからだ。
    for (const key of Object.keys(process.env)) {
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
    // 【補足】ローカル Git のバージョン判定結果はモジュール内でキャッシュされるため、テストごとにリセットする。
    resetLocalGitVersionCacheForTesting();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mockHttpsGet.mockReset();
  });

  // 【補足】以下はテスト用のヘルパー群。https.get のモック応答を組み立てるものと、一時ディレクトリ・アーカイブ作成用のもの。
  type GetOptions = https.RequestOptions | undefined;
  type Body = IncomingMessage | string | Buffer;

  // 【補足】本文を 1 チャンクだけ流す Readable ストリームに statusCode / headers を付け、IncomingMessage に見せかける。
  function createResponse(
    responseBody: string | Buffer | undefined,
    statusCode = 200,
    headers: IncomingMessage['headers'] = {},
  ): IncomingMessage {
    const response = Readable.from([
      typeof responseBody === 'string'
        ? Buffer.from(responseBody)
        : (responseBody ?? Buffer.alloc(0)),
    ]) as IncomingMessage;
    Object.assign(response, { statusCode, headers });
    return response;
  }

  // 【補足】read() を自前で実装したストリーミング応答。少しずつ流す・止まる・巨大な応答などを再現するのに使う。
  function streamingResponse(read: (this: Readable) => void): IncomingMessage {
    return Object.assign(new Readable({ read }), {
      statusCode: 200,
      headers: {},
    }) as IncomingMessage;
  }

  // A redirect response; omit `location` to model a missing header.
  // リダイレクト応答。`location` を省略すると Location ヘッダーが無い状態を表す。
  function redirect(location?: string, statusCode = 302): IncomingMessage {
    return createResponse(
      undefined,
      statusCode,
      location === undefined ? {} : { location },
    );
  }

  // 【補足】https.get は get(url, callback) と get(url, options, callback) の 2 通りで呼べるため、
  // どちらの形でもレスポンスコールバックを呼べるようにする。
  function callResponseCallback(
    _options: GetOptions | ((res: IncomingMessage) => void),
    callback: ((res: IncomingMessage) => void) | undefined,
    response: IncomingMessage,
  ): void {
    (typeof _options === 'function' ? _options : callback)?.(response);
  }

  // 【補足】ClientRequest のスタブ。on / setTimeout / destroy はメソッドチェーンできるよう自身を返す。
  function createRequestMock(): ReturnType<typeof https.get> {
    return {
      on: vi.fn().mockReturnThis(),
      setTimeout: vi.fn().mockReturnThis(),
      destroy: vi.fn().mockReturnThis(),
    } as unknown as ReturnType<typeof https.get>;
  }

  // Header names are case-insensitive, so anonymity checks must not depend
  // on the exact casing the client used for a header key.
  // ヘッダー名は大文字小文字を区別しないので、匿名性（認証ヘッダーを送らないこと）の検査は
  // クライアントがヘッダーキーに使った大文字小文字の違いに依存してはならない。
  function headerNames(
    options: GetOptions | ((res: IncomingMessage) => void),
  ): string[] {
    const headers =
      typeof options === 'function' ? undefined : options?.headers;
    return Object.keys(headers ?? {}).map((key) => key.toLowerCase());
  }

  // 【補足】呼ばれるたびに配列の先頭から順に応答本文を返す。
  const mockHttpsResponses = (...responses: Array<string | Buffer>) =>
    replyAlways(() => createResponse(responses.shift()));

  // Queues one https.get answer; `inspect` (asserts, aborts) runs first.
  // https.get の応答を 1 件キューに積む。`inspect`（アサーションや中断）が先に実行される。
  // 【補足】mockImplementationOnce は 1 回分の実装を積むので、replyOnce を複数回呼ぶと呼び出し順に消費される。
  function replyOnce(
    response: Body,
    inspect?: (url: string, options: GetOptions) => void,
    request = createRequestMock(),
  ): void {
    mockHttpsGet.mockImplementationOnce(((url, options, callback) => {
      inspect?.(String(url), options);
      callResponseCallback(
        options,
        callback,
        typeof response === 'string' || Buffer.isBuffer(response)
          ? createResponse(response)
          : response,
      );
      return request;
    }) as typeof https.get);
  }

  // 【補足】複数の応答を順番どおりに積む。replyAlways は以降すべての呼び出しに同じ作り方の応答を返す。
  const replyEach = (...responses: Body[]) =>
    responses.forEach((response) => replyOnce(response));

  function replyAlways(makeResponse: () => IncomingMessage): void {
    mockHttpsGet.mockImplementation(((_url, options, callback) => {
      callResponseCallback(options, callback, makeResponse());
      return createRequestMock();
    }) as typeof https.get);
  }

  // Serves `response` once; the returned resume() spy shows it was drained.
  // `response` を 1 回返す。戻り値の resume() のスパイで、応答が読み捨てられたことを確認できる。
  function replyDrained(response: IncomingMessage) {
    const resumeSpy = vi.spyOn(response, 'resume');
    replyOnce(response);
    return resumeSpy;
  }

  // 【補足】call 回目（0 始まり）の https.get に渡された options を取り出す。
  const getOptions = (call: number) =>
    mockHttpsGet.mock.calls[call][1] as GetOptions;

  // Resolves every host to a public address so network-policy checks pass.
  // すべてのホストを公開アドレスに解決させ、ネットワークポリシーの検査を通過させる。
  const mockPublicDns = () =>
    vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);

  // 【補足】偽タイマーを有効にして fn を実行し、例外の有無にかかわらず実タイマーに戻す。
  async function withFakeTimers(fn: () => Promise<void>): Promise<void> {
    vi.useFakeTimers();
    try {
      await fn();
    } finally {
      vi.useRealTimers();
    }
  }

  // 【補足】一時ディレクトリを作って fn に渡し、終了後に必ず削除する（Java の try-with-resources に近い使い方）。
  async function withTempDir<T>(
    prefix: string,
    fn: (dir: string) => Promise<T>,
  ): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // 【補足】fn が投げた例外を戻り値として返す（投げなければ undefined）。例外オブジェクトの中身を細かく検査するため。
  async function caught(fn: () => unknown): Promise<unknown> {
    try {
      await fn();
    } catch (error: unknown) {
      return error;
    }
    return undefined;
  }

  // 【補足】メッセージに伏せ字済み URL が含まれ、元の認証情報（'user' / 'token'）が含まれないことを検証する。
  function expectRedacted(message: string, redactedUrl: string): void {
    expect(message).toContain(redactedUrl);
    expect(message).not.toContain('user');
    expect(message).not.toContain('token');
  }

  // 【補足】cwd 配下の entries から gzip 圧縮の tar（.tar.gz）を作る。
  const tgz = (file: string, cwd: string, entries: string[]) =>
    tar.c({ gzip: true, file, cwd }, entries);

  // 【補足】archiver で ZIP（既定）や tar のアーカイブをファイルに書き出す。出力ストリームの 'close' を待って完了とする。
  async function writeArchive(
    file: string,
    add: (archive: archiver.Archiver) => void,
    format: archiver.Format = 'zip',
    options?: archiver.ArchiverOptions,
  ): Promise<void> {
    const output = fsSync.createWriteStream(file);
    const archive = archiver.create(format, options);
    const streamFinished = new Promise((resolve, reject) => {
      output.on('close', () => resolve(null));
      archive.on('error', reject);
    });
    archive.pipe(output);
    add(archive);
    await archive.finalize();
    await streamFinished;
  }

  type ZipEntry = { name: string; content: string };

  // 【補足】指定エントリの ZIP を作ってバイト列（Buffer）として返す。https.get の応答本文に使う。
  async function createZipBuffer(
    tempDir: string,
    entries: ZipEntry[],
  ): Promise<Buffer> {
    const archivePath = path.join(tempDir, `archive-${Date.now()}.zip`);
    await writeArchive(archivePath, (archive) => {
      for (const entry of entries) {
        archive.append(entry.content, { name: entry.name });
      }
    });
    return fs.readFile(archivePath);
  }

  const zipManifest = (
    dir: string,
    config: object,
    name = EXTENSIONS_CONFIG_FILENAME,
  ) => createZipBuffer(dir, [{ name, content: JSON.stringify(config) }]);

  // 【補足】OLD_GIT は 'public' ポリシーに必要な機能を持たない古い Git のバージョン（2.34.1）。
  // PINNED_GIT_OPTIONS は 'public' ポリシーで git を実行するときに simple-git へ渡されるべき安全なオプション:
  // - http.curloptResolve で github.com を検証済み IP（8.8.8.8）に固定し、DNS の再解決による接続先すり替えを防ぐ。
  // - リダイレクト追従を無効化、プロキシを無効化、https 以外のプロトコルを禁止。
  // - core.fsmonitor を空にし、リポジトリ側の設定で任意コマンドが実行されるのを防ぐ。
  // - unsafe: simple-git が既定で拒否する危険な設定を、上記の安全化のために明示的に許可するフラグ。
  const exampleZip = 'https://example.com/extension.zip';
  const OLD_GIT = { major: 2, minor: 34, patch: 1 };
  const PINNED_GIT_OPTIONS = {
    config: [
      'http.curloptResolve=github.com:443:8.8.8.8',
      'http.followRedirects=false',
      'http.proxy=',
      'protocol.allow=never',
      'protocol.https.allow=always',
      'core.fsmonitor=',
      'log.showSignature=false',
    ],
    unsafe: {
      allowUnsafeConfigPaths: true,
      allowUnsafeProtocolOverride: true,
      allowUnsafeFsMonitor: true,
    },
    // simple-git v4 throws on guarded env keys unless the client names them;
    // the loader unions in the keys gitEnv() restores.
    // simple-git v4 は、保護対象の環境変数キーをクライアントが明示しない限り例外を投げる。
    // ローダーは gitEnv() が復元するキーを和集合として加える。
    allowEnvironment: [
      ...LOADER_ALLOWED_ENVIRONMENT_KEYS,
      'GIT_CONFIG_NOSYSTEM',
      'GIT_CONFIG_GLOBAL',
      'GIT_TERMINAL_PROMPT',
    ],
  };
  // 【補足】保存済みの Git 認証情報を使う場合の unsafe フラグ。認証ヘッダーを GIT_CONFIG_COUNT 系の環境変数で
  // 渡すため allowUnsafeConfigEnvCount も必要になる。basicAuth は期待される Basic 認証ヘッダーの文字列を作る。
  const CREDENTIALED_UNSAFE = {
    allowUnsafeConfigPaths: true,
    allowUnsafeProtocolOverride: true,
    allowUnsafeConfigEnvCount: true,
    allowUnsafeFsMonitor: true,
  };
  const basicAuth = (userPass: string) =>
    `Authorization: Basic ${Buffer.from(userPass).toString('base64')}`;
  // 【補足】git clone に渡される引数。core.symlinks でシンボリックリンクをリンクとして作るか（false なら
  // リンク先パスを書いた通常ファイルになる）を指定し、--depth 1 で最新コミットだけの浅いクローンにする。
  const cloneArgs = (symlinks: boolean) => [
    '-c',
    `core.symlinks=${symlinks}`,
    '--depth',
    '1',
  ];

  // 【補足】cloneFromGit() の検証。simple-git のメソッドをすべてモックし、呼び出し引数を検査する。
  describe('cloneFromGit', () => {
    const mockGit = {
      clone: vi.fn(),
      getRemotes: vi.fn(),
      fetch: vi.fn(),
      checkout: vi.fn(),
      revparse: vi.fn(),
      version: vi.fn(),
      env: vi.fn(),
    };

    // 【補足】simpleGit() が常に mockGit を返すようにし、env() はチェーンできるよう自身を返す。
    // 既定の Git バージョンは十分新しい 2.52、revparse（コミット SHA の取得）は 'local-hash' を返す。
    beforeEach(() => {
      vi.mocked(simpleGit).mockReturnValue(mockGit as unknown as SimpleGit);
      mockGit.env.mockReturnValue(mockGit);
      mockGit.version.mockResolvedValue({ major: 2, minor: 52 });
      mockGit.revparse.mockResolvedValue('local-hash');
    });

    // 【補足】テストで使うリポジトリ URL。credentialedRepo は認証情報入り、redactedRepo はその伏せ字化後の期待値。
    const myRepo = 'http://my-repo.com';
    const githubRepo = 'https://github.com/owner/repo.git';
    const scpRepo = 'git@github.com:owner/repo.git';
    const credentialedRepo = 'https://user:token@my-repo.com/org/repo.git';
    const redactedRepo = 'https://***REDACTED***@my-repo.com/org/repo.git';

    // Clones into /dest with getRemotes reporting the source as origin.
    // getRemotes が source を origin として報告する状態で /dest にクローンする。
    // 【補足】`...rest: [AbortSignal?, ...]` はオプショナル要素付きのタプル型の可変長引数。
    // Parameters<typeof cloneFromGit>[3] で cloneFromGit の第 4 引数（認証情報）の型を取り出している。
    function cloneOrigin(
      metadata: Omit<ExtensionInstallMetadata, 'type'>,
      ...rest: [AbortSignal?, Parameters<typeof cloneFromGit>[3]?]
    ): Promise<string> {
      mockGit.getRemotes.mockResolvedValue([
        { name: 'origin', refs: { fetch: metadata.source } },
      ]);
      return cloneFromGit({ ...metadata, type: 'git' }, '/dest', ...rest);
    }

    // 【補足】基本の流れ: simple-git を最小限の安全設定（core.fsmonitor 無効化など）で作成し、
    // clone → getRemotes → 指定 ref を fetch → FETCH_HEAD を checkout → revparse で得た SHA を返すこと。
    // AbortSignal が simple-git の abort オプションに渡されることも確認する。
    it('should clone, fetch and checkout a repo', async () => {
      mockPlatform.mockReturnValue('linux');
      const controller = new AbortController();

      const commit = await cloneOrigin(
        { source: myRepo, ref: 'my-ref' },
        controller.signal,
      );

      expect(simpleGit).toHaveBeenCalledWith('/dest', {
        abort: controller.signal,
        config: ['core.fsmonitor=', 'log.showSignature=false'],
        unsafe: { allowUnsafeFsMonitor: true },
        allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
      });
      expect(mockGit.clone).toHaveBeenCalledWith(myRepo, './', cloneArgs(true));
      expect(mockGit.getRemotes).toHaveBeenCalledWith(true);
      expect(mockGit.fetch).toHaveBeenCalledWith(myRepo, 'my-ref');
      expect(mockGit.checkout).toHaveBeenCalledWith('FETCH_HEAD');
      expect(commit).toBe('local-hash');
    });

    // 【補足】Windows ではシンボリックリンク作成に特権が要ることが多いため core.symlinks=false、他の OS では true になること。
    it.each([
      [
        'should use core.symlinks=false on Windows to avoid permission errors',
        'win32',
        false,
      ],
      [
        'should use core.symlinks=true on non-Windows platforms',
        'darwin',
        true,
      ],
    ] as const)('%s', async (_title, platform, symlinks) => {
      mockPlatform.mockReturnValue(platform);
      await cloneOrigin({ source: myRepo, ref: 'my-ref' });
      expect(mockGit.clone).toHaveBeenCalledWith(
        myRepo,
        './',
        cloneArgs(symlinks),
      );
    });

    // 【補足】ref 未指定ならデフォルトブランチの HEAD を fetch すること。
    it('should use HEAD if ref is not provided', async () => {
      await cloneOrigin({ source: myRepo });
      expect(mockGit.fetch).toHaveBeenCalledWith(myRepo, 'HEAD');
    });

    // 【補足】'public' ポリシーでは PINNED_GIT_OPTIONS で接続先 IP を固定し、リダイレクトとプロキシを無効化すること。
    // また git の子プロセス環境ではシステム設定・グローバル設定を無効化（GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL）し、
    // 環境に存在した GIT_CONFIG_COUNT は引き継がない（任意の git 設定を注入させない）ことを確認する。
    it('pins public HTTPS Git traffic and disables redirects and proxies', async () => {
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      mockPublicDns();

      await cloneOrigin({ source: githubRepo, networkPolicy: 'public' });

      expect(simpleGit).toHaveBeenLastCalledWith('/dest', {
        ...PINNED_GIT_OPTIONS,
        allowEnvironment: [
          ...LOADER_ALLOWED_ENVIRONMENT_KEYS,
          // The stubbed ambient GIT_CONFIG_COUNT is enumerated into the
          // loader's allowance — permits-only, so the restricted child
          // environment below still never carries it.
          // スタブで設定した環境の GIT_CONFIG_COUNT はローダーの許可リストに列挙される。
          // これは許可するだけなので、下の制限された子プロセス環境には決して含まれない。
          'git_config_count',
          'GIT_CONFIG_NOSYSTEM',
          'GIT_CONFIG_GLOBAL',
          'GIT_TERMINAL_PROMPT',
        ],
      });
      expect(mockGit.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: expect.any(String),
        }),
      );
      expect(mockGit.env.mock.calls[0]?.[0]).not.toHaveProperty(
        'GIT_CONFIG_COUNT',
      );
      expect(mockGit.fetch).toHaveBeenCalledWith(githubRepo, 'HEAD');
    });

    // 【補足】Git 2.37 未満では接続先固定（http.curloptResolve）が使えないため、'public' ポリシーでは clone せずに
    // 対処方法（Git の更新、または匿名の公開 GitHub リポジトリなら代替経路が使える旨）を説明するエラーにすること。
    it('explains how to install public extensions when Git is too old for DNS pinning', async () => {
      mockGit.version.mockResolvedValue(OLD_GIT);

      await expect(
        cloneFromGit(
          { source: githubRepo, type: 'git', networkPolicy: 'public' },
          '/dest',
        ),
      ).rejects.toThrow(
        'Public extension Git installs require Git 2.37 or newer unless the source is an anonymous public GitHub root repository; found Git 2.34.1. Upgrade Git for credentialed, non-GitHub, nested, submodule, or Git LFS installs.',
      );
      expect(mockGit.clone).not.toHaveBeenCalled();
    });

    // 【補足】境界値: Git 2.37.0 ちょうどなら受け付け、接続先固定のオプションも付けること。
    it('accepts Git 2.37 while preserving public network pinning', async () => {
      mockGit.version.mockResolvedValue({ major: 2, minor: 37, patch: 0 });
      mockPublicDns();

      await cloneOrigin({ source: githubRepo, networkPolicy: 'public' });

      expect(simpleGit).toHaveBeenLastCalledWith('/dest', PINNED_GIT_OPTIONS);
      expect(mockGit.clone).toHaveBeenCalled();
    });

    // 【補足】明示的に渡された認証情報（ユーザー名・パスワード）は URL に埋め込まず、そのリポジトリ URL にだけ効く
    // `http.<URL>.extraHeader` の Basic 認証ヘッダーとして GIT_CONFIG_COUNT/KEY_0/VALUE_0 環境変数で渡すこと。
    // URL に入れるとプロセス一覧やログに漏れるため。さらに HOME やプロキシなど不要な環境変数を引き継がず、
    // clone の引数のどこにもトークンが現れないことを確認する。
    it('passes explicit credentials through scoped Git config without changing the URL', async () => {
      mockPublicDns();
      const source = 'https://git.example.com/owner/repo.git';

      await cloneOrigin({ source, networkPolicy: 'public' }, undefined, {
        username: 'user',
        password: 'fine-grained-token',
      });

      expect(mockGit.clone).toHaveBeenCalledWith(source, './', cloneArgs(true));
      expect(simpleGit).toHaveBeenLastCalledWith(
        '/dest',
        expect.objectContaining({ unsafe: CREDENTIALED_UNSAFE }),
      );
      expect(mockGit.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `http.${source}.extraHeader`,
          GIT_CONFIG_VALUE_0: basicAuth('user:fine-grained-token'),
        }),
      );
      const gitEnvironment = mockGit.env.mock.calls.at(-1)?.[0];
      for (const key of [
        'GIT_CONFIG_PARAMETERS',
        'GIT_CONFIG_SYSTEM',
        'HOME',
        'HTTP_PROXY',
      ]) {
        expect(gitEnvironment).not.toHaveProperty(key);
      }
      expect(JSON.stringify(mockGit.clone.mock.calls)).not.toContain(
        'fine-grained-token',
      );
    });

    // 【補足】`-` で始まる ref（例: --upload-pack=任意コマンド）は git のオプションとして解釈され任意コマンド実行に
    // つながるため（引数インジェクション）、Git クライアントを作る前の段階で拒否すること。
    it('rejects an option-shaped ref before creating a credentialed Git client', async () => {
      await expect(
        cloneFromGit(
          {
            source: 'https://git.example.com/owner/remote.uploadpack.git',
            ref: '--upload-pack=attacker-command',
            type: 'git',
          },
          '/dest',
          undefined,
          { username: 'user', password: 'token' },
        ),
      ).rejects.toThrow('Git refs must not start with "-".');
      expect(simpleGit).not.toHaveBeenCalled();
      expect(mockGit.clone).not.toHaveBeenCalled();
    });

    // 【補足】環境変数 GITHUB_TOKEN がある場合も、URL ではなく Basic 認証ヘッダー（`トークン:` 形式）として渡すこと。
    it('injects GITHUB_TOKEN without adding it to the clone URL', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'ambient-token');
      mockPublicDns();

      await cloneOrigin({ source: githubRepo, networkPolicy: 'public' });

      expect(mockGit.clone).toHaveBeenCalledWith(
        githubRepo,
        './',
        expect.any(Array),
      );
      expect(simpleGit).toHaveBeenLastCalledWith(
        '/dest',
        expect.objectContaining({ unsafe: CREDENTIALED_UNSAFE }),
      );
      expect(mockGit.env).toHaveBeenCalledWith(
        expect.objectContaining({
          GIT_CONFIG_VALUE_0: basicAuth('ambient-token:'),
        }),
      );
      expect(JSON.stringify(mockGit.clone.mock.calls)).not.toContain(
        'ambient-token',
      );
    });

    // 【補足】'public' ポリシーでは SSH（git@）は接続先検査ができないため拒否し、HTTPS を要求すること。
    it('rejects SSH Git traffic under the public network policy', async () => {
      await expect(
        cloneFromGit(
          { source: scpRepo, type: 'git', networkPolicy: 'public' },
          '/dest',
        ),
      ).rejects.toThrow('must use HTTPS');
      expect(mockGit.clone).not.toHaveBeenCalled();
    });

    // 【補足】ポリシー無しなら SCP 形式（git@host:path）の SSH ソースもそのまま clone できること。
    it('allows SCP-like SSH Git sources without the public network policy', async () => {
      await cloneOrigin({ source: scpRepo });

      expect(mockGit.clone).toHaveBeenCalledWith(
        scpRepo,
        './',
        cloneArgs(true),
      );
      expect(mockGit.fetch).toHaveBeenCalledWith(scpRepo, 'HEAD');
    });

    // 【補足】clone 後にリモートが見つからなければ失敗扱いにすること。
    it('should throw if no remotes are found', async () => {
      mockGit.getRemotes.mockResolvedValue([]);

      await expect(
        cloneFromGit({ source: myRepo, type: 'git' }, '/dest'),
      ).rejects.toThrow(
        'Failed to clone Git repository from http://my-repo.com',
      );
    });

    // 【補足】以下 3 件は、clone 失敗時のエラーメッセージと、その原因（cause）となった git のエラーのメッセージの
    // どちらでも URL の認証情報が伏せられることを確認する。原因エラーは伏せ字化した複製に置き換えるが、
    // code や task などの診断用プロパティは保持する（元のエラーオブジェクトはそのまま渡さない）。
    it('should redact URL credentials in clone failures', async () => {
      mockGit.getRemotes.mockResolvedValue([]);

      const error = await caught(() =>
        cloneFromGit({ source: credentialedRepo, type: 'git' }, '/dest'),
      );

      expectRedacted(String(error), redactedRepo);
    });

    it('should redact URL credentials in clone failure causes', async () => {
      mockGit.clone.mockRejectedValue(
        new Error(`fatal: Authentication failed for '${credentialedRepo}'`),
      );

      const error = await caught(() =>
        cloneFromGit({ source: credentialedRepo, type: 'git' }, '/dest'),
      );

      expectRedacted(getErrorMessage(error), redactedRepo);
    });

    it('should preserve clone failure cause diagnostics while redacting its message', async () => {
      const gitError = Object.assign(
        new Error(`fatal: Authentication failed for '${credentialedRepo}'`),
        { code: 'ENOTFOUND', task: { commands: ['clone'] } },
      );
      mockGit.clone.mockRejectedValue(gitError);

      const error = await caught(() =>
        cloneFromGit({ source: credentialedRepo, type: 'git' }, '/dest'),
      );
      const cause = error instanceof Error ? error.cause : undefined;

      expect(cause).toBeInstanceOf(Error);
      expect(cause).not.toBe(gitError);
      expect((cause as Error).message).toContain(redactedRepo);
      expect((cause as Error).message).not.toContain('user');
      expect((cause as { code?: string }).code).toBe('ENOTFOUND');
      expect((cause as { task?: { commands: string[] } }).task).toEqual({
        commands: ['clone'],
      });
    });

    // 【補足】clone 自体が失敗した場合も、リポジトリ URL を含む分かりやすいメッセージで失敗すること。
    it('should throw on clone error', async () => {
      mockGit.clone.mockRejectedValue(new Error('clone failed'));

      await expect(
        cloneFromGit({ source: myRepo, type: 'git' }, '/dest'),
      ).rejects.toThrow(
        'Failed to clone Git repository from http://my-repo.com',
      );
    });

    // 【補足】git 操作の直後に中断された場合は、一般的な clone 失敗ではなく中断理由（reason）そのもので reject されること。
    it('preserves abort errors raised after a git operation', async () => {
      const controller = new AbortController();
      const reason = new Error('download cancelled');
      mockGit.clone.mockImplementationOnce(async () => {
        controller.abort(reason);
      });

      await expect(
        cloneFromGit(
          { source: myRepo, type: 'git' },
          '/dest',
          controller.signal,
        ),
      ).rejects.toBe(reason);
    });

    // 【補足】逆に、git が本当に失敗し、その副作用として signal が中断された場合（理由無しの abort()）は、
    // 中断ではなく git の失敗として報告されること（本当の原因を隠さない）。
    it('preserves a git failure when the signal aborts as a side effect', async () => {
      const controller = new AbortController();
      mockGit.clone.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('authentication failed');
      });

      await expect(
        cloneFromGit(
          { source: myRepo, type: 'git' },
          '/dest',
          controller.signal,
        ),
      ).rejects.toThrow(
        'Failed to clone Git repository from http://my-repo.com authentication failed',
      );
    });
  });

  // 【補足】古い Git（2.37 未満）で 'public' ポリシーを守るための代替経路 downloadPublicGitHubArchiveFallback() の検証。
  // 流れ: 1) GitHub API で ref をコミット SHA に解決 → 2) git tree API で全ファイル一覧を取得してサブモジュール等を検査
  // → 3) codeload.github.com から SHA 指定の tar.gz を匿名で取得・展開。
  // git clone と同じ内容にならないもの（サブモジュール、Git LFS、一覧の切り詰め、外へ出るシンボリックリンク）は
  // 安全側に倒して拒否（fail closed）する。
  describe('old-Git public GitHub archive fallback', () => {
    // 【補足】テスト共通の値: 解決後のコミット SHA、tree API と codeload の期待 URL、空の tree 一覧、
    // マニフェストの有無判定、Git LFS のポインタファイル（実体の代わりにハッシュとサイズだけを書いたテキスト）の例。
    const fallbackSha = 'abcdef0123456789abcdef0123456789abcdef01';
    const treeUrl = `https://api.github.com/repos/owner/repo/git/trees/${fallbackSha}?recursive=1`;
    const codeloadUrl = `https://codeload.github.com/owner/repo/tar.gz/${fallbackSha}`;
    const emptyTree = JSON.stringify({ tree: [], truncated: false });
    const hasManifest = (dir: string) =>
      fsSync.existsSync(path.join(dir, EXTENSIONS_CONFIG_FILENAME));
    const gitLfsPointer = [
      'version https://git-lfs.github.com/spec/v1',
      'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
      'size 12345',
      '',
    ].join('\n');

    // Tars `source/repo-archive` (a manifest plus what `populate` adds) and
    // creates an empty `destination`, both under `tempDir`.
    // `source/repo-archive`（マニフェストと `populate` が追加するもの）を tar にし、
    // 空の `destination` を作る。どちらも `tempDir` 配下に作る。
    // 【補足】codeload のアーカイブは `<repo>-<sha>/` のような 1 階層のディレクトリで包まれているため、それを再現している。
    async function tarRepoArchive(
      tempDir: string,
      populate?: (root: string, sourceDir: string) => Promise<void>,
      {
        manifestName = EXTENSIONS_CONFIG_FILENAME,
        entries = ['repo-archive'],
      } = {},
    ): Promise<{ archive: Buffer; destination: string }> {
      const sourceDir = path.join(tempDir, 'source');
      const root = path.join(sourceDir, 'repo-archive');
      const destination = path.join(tempDir, 'destination');
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(destination);
      await fs.writeFile(
        path.join(root, manifestName),
        JSON.stringify({ name: 'archive-extension', version: '1.0.0' }),
      );
      await populate?.(root, sourceDir);
      const archivePath = path.join(tempDir, 'source.tar.gz');
      await tgz(archivePath, sourceDir, entries);
      return { archive: await fs.readFile(archivePath), destination };
    }

    // 【補足】runFallback は既定で匿名の公開 GitHub リポジトリを 'public' ポリシーで取得する。
    // serveFallback は 3 回の https.get（コミット SHA → tree 一覧 → アーカイブ）への応答を順に用意する。
    const runFallback = (
      destination: string,
      metadata: Partial<ExtensionInstallMetadata> = {},
      signal?: AbortSignal,
    ) =>
      downloadPublicGitHubArchiveFallback(
        {
          type: 'git',
          source: 'https://github.com/owner/repo',
          networkPolicy: 'public',
          ...metadata,
        },
        destination,
        signal,
      );

    const serveFallback = (
      archive: Buffer,
      tree: object = { tree: [], truncated: false },
    ) =>
      mockHttpsResponses(
        JSON.stringify({ sha: fallbackSha }),
        JSON.stringify(tree),
        archive,
      );

    // 【補足】匿名（Authorization ヘッダー無し）で、接続先固定用の lookup 関数が設定され、
    // 接続を使い回すエージェント（agent: false）を使わないことを検証する。
    function expectAnonymousPinned(options: GetOptions): void {
      expect(headerNames(options)).not.toContain('authorization');
      expect(typeof options?.lookup).toBe('function');
      expect(options?.agent).toBe(false);
    }

    // 【補足】ref が HEAD / ブランチ / タグ / コミット SHA のいずれでも、まず commits API で SHA に解決し
    // （ref は URL エンコードされる）、tree と codeload を順に取得して展開できること。
    // GITHUB_TOKEN が設定されていても 3 回とも匿名で送ること（公開リポジトリ専用の経路なのでトークンを外部に出さない）。
    it.each([
      ['HEAD', undefined],
      ['branch', 'feature/test'],
      ['tag', 'v1.2.3'],
      ['commit', '0123456789abcdef0123456789abcdef01234567'],
    ])(
      'resolves %s to a commit and downloads anonymously',
      async (_kind, ref) => {
        vi.stubEnv('GITHUB_TOKEN', 'must-not-be-sent');
        mockPublicDns();
        await withTempDir('old-git-fallback-test-', async (tempDir) => {
          const { archive, destination } = await tarRepoArchive(tempDir);
          replyOnce(JSON.stringify({ sha: fallbackSha }), (url, options) => {
            expect(url).toContain(
              `/commits/${encodeURIComponent(ref || 'HEAD')}`,
            );
            expectAnonymousPinned(options);
          });
          replyOnce(emptyTree, (url, options) => {
            expect(url).toBe(treeUrl);
            expectAnonymousPinned(options);
          });
          replyOnce(archive, (url, options) => {
            expect(url).toBe(codeloadUrl);
            expectAnonymousPinned(options);
          });

          await expect(
            runFallback(destination, {
              source: 'https://github.com/owner/repo.git',
              ...(ref ? { ref } : {}),
            }),
          ).resolves.toBe(fallbackSha);
          expect(hasManifest(destination)).toBe(true);
        });
      },
    );

    // 【補足】リポジトリ名変更などで commits API が 301 リダイレクトを返した場合、回数制限付きで追い、
    // 追った先にも認証ヘッダーを付けないこと。
    it('follows a limited GitHub API redirect when resolving the commit SHA', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'must-not-be-sent');
      mockPublicDns();
      await withTempDir('old-git-fallback-redirect-test-', async (tempDir) => {
        const { archive, destination } = await tarRepoArchive(tempDir);
        const renamed =
          'https://api.github.com/repos/owner/renamed/commits/HEAD';
        replyOnce(redirect(renamed, 301));
        replyOnce(JSON.stringify({ sha: fallbackSha }), (url, options) => {
          expect(url).toBe(renamed);
          expect(headerNames(options)).not.toContain('authorization');
        });
        // The tree check targets the source owner/repo; rename redirects
        // are followed inside fetchJson, not by the caller.
        // tree の検査は元の owner/repo を対象にする。名前変更のリダイレクトは
        // 呼び出し側ではなく fetchJson の内部で追われる。
        replyOnce(emptyTree, (url, options) => {
          expect(url).toBe(treeUrl);
          expect(headerNames(options)).not.toContain('authorization');
        });
        replyOnce(archive, (url) => expect(url).toBe(codeloadUrl));

        await expect(runFallback(destination)).resolves.toBe(fallbackSha);
        expect(hasManifest(destination)).toBe(true);
      });
    });

    // 【補足】API が SHA として不正な値を返したら、以降の通信をせずに失敗すること（https.get は 1 回のみ）。
    it('rejects an invalid commit SHA before downloading the archive', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'must-not-be-sent');
      mockPublicDns();
      replyOnce(JSON.stringify({ sha: 'not-a-valid-sha' }), (url, options) => {
        expect(url).toContain('/commits/HEAD');
        expect(headerNames(options)).not.toContain('authorization');
      });

      await expect(runFallback('/dest')).rejects.toThrow(
        'GitHub returned an invalid commit SHA.',
      );
      expect(mockHttpsGet).toHaveBeenCalledTimes(1);
    });

    // 【補足】コミット SHA の取得中に中断された場合、リクエストを destroy() して中断理由で reject し、
    // 後続の通信を行わないこと。
    it('aborts the commit SHA resolution when the signal aborts mid-request', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'must-not-be-sent');
      mockPublicDns();
      const controller = new AbortController();
      const reason = new Error('download cancelled');
      // A response body that never completes: only the abort wiring can
      // settle this request, so a dropped signal hangs instead of aborting.
      // 決して完了しない応答本文: このリクエストを決着させられるのは中断の配線だけなので、
      // signal の受け渡しが抜けていれば中断されずにハングする。
      const hangingResponse = streamingResponse(() => {});
      const request = createRequestMock();
      mockHttpsGet.mockImplementationOnce(((_url, options, callback) => {
        expect(String(_url)).toContain('/commits/HEAD');
        callResponseCallback(options, callback, hangingResponse);
        // Abort while the commit SHA request is still in flight.
        // コミット SHA のリクエストがまだ実行中のうちに中断する。
        controller.abort(reason);
        return request;
      }) as typeof https.get);

      await expect(runFallback('/dest', {}, controller.signal)).rejects.toBe(
        reason,
      );
      expect(request.destroy).toHaveBeenCalled();
      // The archive download and every later request must be skipped.
      // アーカイブのダウンロードとそれ以降のすべてのリクエストは行われてはならない。
      expect(mockHttpsGet).toHaveBeenCalledTimes(1);
    });

    // 【補足】代替経路の対象外のソース（http、GitHub 以外、認証情報付き、ポート指定、サブパス、クエリ、フラグメント）は
    // ネットワークに一切アクセスせずに拒否すること。代替経路は「匿名の公開 GitHub リポジトリのルート」専用。
    it.each([
      'http://github.com/owner/repo',
      'https://gitlab.com/owner/repo',
      'https://user:pass@github.com/owner/repo',
      'https://github.com:8443/owner/repo',
      'https://github.com/owner/repo/path',
      'https://github.com/owner/repo?ref=main',
      'https://github.com/owner/repo#readme',
    ])(
      'rejects an ineligible source without network access: %s',
      async (source) => {
        await expect(runFallback('/dest', { source })).rejects.toThrow(
          'Older-Git fallback',
        );
        expect(mockHttpsGet).not.toHaveBeenCalled();
      },
    );

    // Runs the real fallback download against an archive whose repo root holds
    // `files`. The mocked commit-tree listing mirrors `files` unless
    // overridden, e.g. to model `export-ignore` hiding a path from the archive.
    // リポジトリのルートに `files` を持つアーカイブに対して、実際の代替ダウンロードを実行する。
    // モックのコミット tree 一覧は、上書きしない限り `files` と同じ内容になる。上書きは、例えば
    // `export-ignore` によってアーカイブからパスが隠されている状況を表すのに使う。
    async function runFallbackAgainstArchive(
      files: Record<string, string>,
      treeOverride?: {
        tree: Array<{ path: string; type: string }>;
        truncated?: boolean;
      },
    ): Promise<string> {
      mockPublicDns();
      return withTempDir('old-git-fallback-files-test-', async (tempDir) => {
        const { archive, destination } = await tarRepoArchive(
          tempDir,
          async (root) => {
            for (const [relativePath, contents] of Object.entries(files)) {
              const filePath = path.join(root, relativePath);
              await fs.mkdir(path.dirname(filePath), { recursive: true });
              await fs.writeFile(filePath, contents);
            }
          },
        );
        serveFallback(
          archive,
          treeOverride ?? {
            tree: Object.keys(files).map((filePath) => ({
              path: filePath.split(path.sep).join('/'),
              type: 'blob',
            })),
            truncated: false,
          },
        );
        return runFallback(destination);
      });
    }

    // 【補足】git clone なら取得されるはずの内容がアーカイブでは欠けるケースを拒否する:
    // ルートの .gitmodules（サブモジュール）、Git LFS のポインタファイル（ルート直下・入れ子の両方）。
    it.each([
      [
        'a root .gitmodules file',
        {
          '.gitmodules':
            '[submodule "nested"]\n\tpath = nested\n\turl = https://github.com/owner/nested.git',
        },
        'submodules',
      ],
      [
        // codeload archives honor `.gitattributes` `export-ignore`, so a
        // repository can hide its attributes file from the archive; the raw
        // pointer content must still be rejected (and no `.gitattributes`
        // means no grammar-only check could have seen the LFS config).
        // codeload のアーカイブは `.gitattributes` の `export-ignore` に従うので、リポジトリは
        // 属性ファイルをアーカイブから隠せる。それでもポインタの生の内容は拒否しなければならない
        // （`.gitattributes` が無ければ、構文だけを見る検査では LFS 設定に気付けなかったはず）。
        'a Git LFS pointer file without any .gitattributes',
        { 'payload.bin': gitLfsPointer },
        'Git LFS',
      ],
      [
        'a nested Git LFS pointer file',
        { 'assets/payload.bin': gitLfsPointer },
        'Git LFS',
      ],
    ])(
      'rejects archives containing %s',
      async (_label, files, expectedError) => {
        await expect(runFallbackAgainstArchive(files)).rejects.toThrow(
          expectedError,
        );
      },
    );

    it('rejects a repo whose root .gitmodules is hidden from the archive via export-ignore', async () => {
      // codeload strips `export-ignore` paths from the archive, so the
      // extracted tree carries no `.gitmodules`; the commit tree still lists
      // it (with the submodule gitlink) and the tree check must fail closed.
      // codeload は `export-ignore` のパスをアーカイブから取り除くので、展開後のツリーには
      // `.gitmodules` が無い。コミットの tree 一覧には（サブモジュールの gitlink とともに）まだ載っているので、
      // tree の検査で安全側に失敗しなければならない。
      await expect(
        runFallbackAgainstArchive(
          {},
          {
            tree: [
              { path: '.gitmodules', type: 'blob' },
              { path: 'nested', type: 'commit' },
            ],
          },
        ),
      ).rejects.toThrow('submodules');
    });

    // 【補足】.gitmodules が無くても tree 一覧に type: 'commit'（サブモジュールを指す gitlink）があれば拒否すること。
    it('rejects a repo with a bare submodule gitlink and no .gitmodules', async () => {
      await expect(
        runFallbackAgainstArchive(
          {},
          { tree: [{ path: 'vendor/nested', type: 'commit' }] },
        ),
      ).rejects.toThrow('submodules');
    });

    // 【補足】GitHub が tree 一覧を切り詰めた（truncated: true）場合は全体を検査できないので拒否すること。
    it('rejects a repo when GitHub truncates the tree listing', async () => {
      await expect(
        runFallbackAgainstArchive({}, { tree: [], truncated: true }),
      ).rejects.toThrow('tree listing');
    });

    it('still rejects a root .gitmodules absent from the tree listing', async () => {
      // Defense in depth: even if the tree listing under-reports, the
      // extracted-tree scan must keep rejecting a root `.gitmodules`.
      // 多層防御: tree 一覧が過少報告しても、展開後のツリーの走査でルートの `.gitmodules` を拒否し続けなければならない。
      await expect(
        runFallbackAgainstArchive(
          { '.gitmodules': '[submodule "nested"]\n\tpath = nested\n' },
          { tree: [] },
        ),
      ).rejects.toThrow('submodules');
    });

    // Issue #8993's repro repository (obra/superpowers) carries a root
    // symlink `AGENTS.md -> CLAUDE.md`, and GitHub codeload archives
    // preserve repository symlinks. Issue #9724 lifted the blanket link ban
    // for this fallback: a target that resolves inside the archive root now
    // installs, while anything escaping it still fails closed. The escape
    // case below must fail if that containment is ever silently removed.
    //
    // 日本語
    // Issue #8993 の再現用リポジトリ（obra/superpowers）はルートにシンボリックリンク
    // `AGENTS.md -> CLAUDE.md` を持ち、GitHub codeload のアーカイブはリポジトリのシンボリックリンクを保持する。
    // Issue #9724 で、この代替経路でのリンクの一律禁止を解除した: アーカイブのルート内に解決されるリンク先なら
    // インストールでき、外に出るものは引き続き安全側に失敗する。もしこの封じ込めが黙って削除されたら、
    // 下の脱出ケースのテストが失敗しなければならない。
    // 【補足】it.runIf() は条件が真のときだけ実行する（Windows はシンボリックリンク作成に特権が要るため除外）。
    // 展開後はリンクのまま残り、Gemini 形式への変換と copyExtension() によるインストールの後は
    // 実体ファイル（中身は CLAUDE.md と同じ）としてコピーされることまで確認する。
    it.runIf(process.platform !== 'win32')(
      'installs an archive with a root symlink like the issue #8993 repro repo',
      async () => {
        mockPublicDns();
        await withTempDir('old-git-fallback-symlink-test-', async (tempDir) => {
          const { archive, destination } = await tarRepoArchive(
            tempDir,
            async (root) => {
              await fs.writeFile(path.join(root, 'CLAUDE.md'), '# agents\n');
              await fs.symlink('CLAUDE.md', path.join(root, 'AGENTS.md'));
            },
            { manifestName: 'gemini-extension.json' },
          );
          serveFallback(archive);

          let convertedDir: string | undefined;
          try {
            await expect(runFallback(destination)).resolves.toBe(fallbackSha);
            // The extracted tree preserves the repository symlink for the
            // format converter and installer to process.
            // 展開後のツリーは、形式変換器とインストーラーが処理できるよう、リポジトリのシンボリックリンクを保持する。
            const installedLink = path.join(destination, 'AGENTS.md');
            expect((await fs.lstat(installedLink)).isSymbolicLink()).toBe(true);
            expect(await fs.readlink(installedLink)).toBe('CLAUDE.md');

            const converted = await convertCompatibleExtension(destination);
            convertedDir = converted.extensionDir;
            expect(converted.originSource).toBe('Gemini');
            const installed = path.join(tempDir, 'installed');
            await copyExtension(converted.extensionDir, installed);
            const installedAgents = path.join(installed, 'AGENTS.md');
            expect((await fs.lstat(installedAgents)).isFile()).toBe(true);
            expect(await fs.readFile(installedAgents, 'utf8')).toBe(
              '# agents\n',
            );
          } finally {
            if (convertedDir && convertedDir !== destination) {
              await fs.rm(convertedDir, { recursive: true, force: true });
            }
          }
        });
      },
    );

    it.runIf(process.platform !== 'win32')(
      'rejects an archive whose symlink escapes the archive root',
      async () => {
        mockPublicDns();
        await withTempDir('old-git-fallback-escape-test-', async (tempDir) => {
          // Contained before flattening because `pwn` is an archive entry,
          // but moving the link out of the wrapper makes `../pwn` escape the
          // destination. The post-flatten check must reject it.
          // `pwn` はアーカイブのエントリなので、平坦化（包んでいるディレクトリを外す処理）の前はアーカイブ内に収まっている。
          // しかしリンクを包みディレクトリの外へ移すと `../pwn` は展開先から外に出てしまう。
          // 平坦化後の検査でこれを拒否しなければならない。
          const { archive, destination } = await tarRepoArchive(
            tempDir,
            async (root, sourceDir) => {
              await fs.writeFile(
                path.join(sourceDir, 'pwn'),
                'planted content\n',
              );
              await fs.symlink('../pwn', path.join(root, 'escape'));
            },
            { entries: ['repo-archive', 'pwn'] },
          );
          serveFallback(archive);

          await expect(runFallback(destination)).rejects.toThrow(
            /Extension archive could not be extracted.*Extracted directory tree contains unsupported link entry: .*escape/,
          );
        });
      },
    );

    // 【補足】以下 2 件は誤検出しないことの確認: 入れ子の .gitmodules（git は無視する）や、
    // コメントアウトされた LFS 設定だけでポインタの実体が無い場合は受け付ける。
    it('accepts an archive whose only .gitmodules file is nested', async () => {
      await expect(
        runFallbackAgainstArchive({
          'fixtures/.gitmodules': '[submodule "inert"]',
        }),
      ).resolves.toBe(fallbackSha);
    });

    it('accepts an archive with commented-out LFS attributes and no pointer content', async () => {
      await expect(
        runFallbackAgainstArchive({
          '.gitattributes': '# *.bin filter=lfs diff=lfs merge=lfs -text\n',
        }),
      ).resolves.toBe(fallbackSha);
    });

    // A ustar header for a zero-content file (as in archive-safety.test.ts):
    // `tar.t` parses headers without entry content, so a header declaring a
    // huge size exercises the expanded-size ceiling without gigabytes of data.
    // 中身ゼロのファイルの ustar ヘッダー（archive-safety.test.ts と同じ）:
    // `tar.t` はエントリの中身無しでヘッダーを解析するので、巨大なサイズを宣言したヘッダーだけで
    // 何 GB ものデータを用意せずに展開後サイズの上限を検証できる。
    // 【補足】tar のヘッダーは 512 バイト固定長で、各フィールドは 8 進数の文字列。チェックサム欄を空白で埋めて
    // 全バイトの和を計算し、最後にその値を書き込む（tar の仕様どおり）。
    function createTarFileHeader(name: string, size: number): Buffer {
      const header = Buffer.alloc(512);
      header.write(name, 0, 100, 'utf8');
      header.write('0000644\0', 100, 8); // mode （パーミッション）
      header.write('0000000\0', 108, 8); // uid （所有者のユーザー ID）
      header.write('0000000\0', 116, 8); // gid （所有グループ ID）
      header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
      header.write('14763423360\0', 136, 12); // mtime （更新日時）
      header.write('        ', 148, 8); // checksum placeholder (spaces) （チェックサム欄の仮埋め。空白）
      header.write('0', 156, 1); // typeflag: regular file （種別フラグ: 通常ファイル）
      header.write('ustar\0', 257, 6);
      header.write('00', 263, 2);
      let checksum = 0;
      for (const byte of header) {
        checksum += byte;
      }
      header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
      return header;
    }

    // 【補足】展開後のサイズ上限（1 GiB）を超えるアーカイブを拒否すること。ヘッダーで巨大サイズを宣言するだけで
    // 実データは持たない tar を gzip して渡し、実際に巨大データを作らずに上限チェックを検証している（zip bomb 対策）。
    it('enforces the expanded-size limit on the downloaded fallback archive', async () => {
      mockPublicDns();
      await withTempDir('old-git-fallback-size-test-', async (tempDir) => {
        const destination = path.join(tempDir, 'destination');
        await fs.mkdir(destination);
        const maxExpandedBytes = 1024 * 1024 * 1024;
        serveFallback(
          gzipSync(
            Buffer.concat([
              createTarFileHeader('big.bin', maxExpandedBytes + 1),
              Buffer.alloc(1024), // tar trailer （tar の終端ブロック）
            ]),
          ),
        );

        await expect(runFallback(destination)).rejects.toThrow(
          `Tar archive expands beyond ${maxExpandedBytes} bytes.`,
        );
      });
    });
  });

  // 【補足】shouldUsePublicGitHubArchiveFallback(): 代替経路を使うかの判定。古い Git かつ
  // 「匿名・公開 GitHub のルートリポジトリ・'public' ポリシー・git 型」のすべてを満たすときだけ true。
  describe('shouldUsePublicGitHubArchiveFallback', () => {
    const gateGit = { version: vi.fn() };

    beforeEach(() => {
      vi.mocked(simpleGit).mockReturnValue(gateGit as unknown as SimpleGit);
    });

    afterEach(() => {
      gateGit.version.mockReset();
    });

    function createMetadata(
      overrides: Partial<ExtensionInstallMetadata> = {},
    ): ExtensionInstallMetadata {
      return {
        type: 'git',
        source: 'https://github.com/owner/repo',
        networkPolicy: 'public',
        ...overrides,
      };
    }

    // 【補足】古い Git で条件を満たせば代替経路を使い、新しい Git なら通常の（接続先固定付き）git を使う。
    it('uses the fallback for old Git with an anonymous public GitHub root', async () => {
      gateGit.version.mockResolvedValue(OLD_GIT);
      await expect(
        shouldUsePublicGitHubArchiveFallback(createMetadata()),
      ).resolves.toBe(true);
    });

    it('stays on pinned Git when Git is modern enough', async () => {
      gateGit.version.mockResolvedValue({ major: 2, minor: 52, patch: 0 });
      await expect(
        shouldUsePublicGitHubArchiveFallback(createMetadata()),
      ).resolves.toBe(false);
    });

    // 【補足】古い Git でも代替経路を使わない（＝ cloneFromGit 側で Git 更新を促すエラーになる）条件の一覧:
    // 保存済み認証情報、マーケットプレイス設定、プラグイン名指定、外部コンテンツ、ポリシー無し、git 以外の型、
    // GitHub 以外、サブパス。アーカイブでは git clone と同じ結果を保証できないため安全側に倒す。
    const failClosedCases: Array<[string, Partial<ExtensionInstallMetadata>]> =
      [
        ['stored credentials', { credentialPersistence: 'stored' }],
        [
          'a Claude marketplace config',
          {
            marketplaceConfig: {
              name: 'marketplace',
              owner: { name: 'owner', email: 'owner@example.com' },
              plugins: [],
            },
          },
        ],
        ['a plugin name', { pluginName: 'sample-plugin' }],
        ['external content', { externalContent: true }],
        ['a missing public network policy', { networkPolicy: undefined }],
        ['a non-git install type', { type: 'github-release' }],
        ['a non-GitHub source', { source: 'https://gitlab.com/owner/repo' }],
        [
          'a nested GitHub path',
          { source: 'https://github.com/owner/repo/nested' },
        ],
      ];

    it.each(failClosedCases)(
      'stays fail-closed on old Git for %s',
      async (_label, overrides) => {
        gateGit.version.mockResolvedValue(OLD_GIT);
        await expect(
          shouldUsePublicGitHubArchiveFallback(createMetadata(overrides)),
        ).resolves.toBe(false);
      },
    );
  });

  // 【補足】checkForExtensionUpdate(): インストール種別（local / git / github-release / archive-url / npm 等）ごとに
  // 更新の有無を判定する処理の検証。戻り値は ExtensionUpdateState の UP_TO_DATE / UPDATE_AVAILABLE /
  // NOT_UPDATABLE / ERROR のいずれか。ExtensionManager は loadExtensionConfig だけを持つスタブで代用する。
  describe('checkForExtensionUpdate', () => {
    const { UP_TO_DATE, UPDATE_AVAILABLE, NOT_UPDATABLE, ERROR } =
      ExtensionUpdateState;

    // 【補足】常に指定の設定を返す ExtensionManager のスタブ。
    const managerReturning = (config: { name: string; version: string }) =>
      ({
        loadExtensionConfig: vi.fn().mockReturnValue(config),
      }) as unknown as ExtensionManager;

    // Reads the real extracted/converted manifest (asserting it exists first).
    // 実際に展開・変換されたマニフェストを読む（先に存在することを検証する）。
    function readingManager(checkExtracted = false): ExtensionManager {
      const loadExtensionConfig = vi.fn(
        ({ extensionDir }: { extensionDir: string }) => {
          const manifest = path.join(extensionDir, EXTENSIONS_CONFIG_FILENAME);
          if (checkExtracted) expect(fsSync.existsSync(manifest)).toBe(true);
          return JSON.parse(fsSync.readFileSync(manifest, 'utf-8'));
        },
      );
      return { loadExtensionConfig } as unknown as ExtensionManager;
    }

    // 【補足】アップロード由来のソース（`upload:v1:<ID>:<名前>`）は、同名のファイルがカレントディレクトリにあっても
    // ローカルパスとして展開・読み込みせず NOT_UPDATABLE とすること（アップロードは再取得できない一回限りのソース）。
    // process.chdir() でカレントディレクトリを一時的に変え、finally で必ず元に戻している。
    it.skipIf(process.platform === 'win32')(
      'does not try to extract uploaded archive metadata sources',
      async () => {
        const source = `upload:v1:${randomBytes(8).toString('hex')}:extension.zip`;
        await withTempDir('uploaded-archive-update-test-', async (tempDir) => {
          const previousCwd = process.cwd();
          process.chdir(tempDir);
          try {
            const uploaded = { name: 'uploaded', version: '2.0.0' };
            await fs.writeFile(source, await zipManifest(tempDir, uploaded));
            const extension = {
              name: 'uploaded',
              version: '1.0.0',
              installMetadata: { type: 'local' as const, source },
            } as Extension;
            const mockManager = managerReturning({ ...uploaded });

            await expect(
              checkForExtensionUpdate(extension, mockManager),
            ).resolves.toBe(NOT_UPDATABLE);
            expect(mockManager.loadExtensionConfig).not.toHaveBeenCalled();
          } finally {
            await fs.rm(source, { force: true });
            process.chdir(previousCwd);
          }
        });
      },
    );

    // 【補足】更新確認で使う simple-git のメソッド（リモート一覧、ls-remote、ローカルの SHA、バージョン、環境変数）のモック。
    const mockGit = {
      getRemotes: vi.fn(),
      listRemote: vi.fn(),
      revparse: vi.fn(),
      version: vi.fn(),
      env: vi.fn(),
    };

    const mockExtensionManager = {
      loadExtensionConfig: vi.fn(),
    } as unknown as ExtensionManager;

    beforeEach(() => {
      vi.mocked(simpleGit).mockReturnValue(mockGit as unknown as SimpleGit);
      mockGit.version.mockResolvedValue({ major: 2, minor: 52 });
      mockGit.env.mockReturnValue(mockGit);
    });

    // 【補足】createExtension はインストール済み拡張機能（バージョン 1.0.0）のスタブを作り、
    // check はそれに installMetadata を付けて checkForExtensionUpdate() を呼ぶヘルパー。
    function createExtension(overrides: Partial<Extension> = {}): Extension {
      return {
        id: 'test-id',
        name: 'test',
        path: '/ext',
        version: '1.0.0',
        isActive: true,
        config: { name: 'test', version: '1.0.0' },
        contextFiles: [],
        ...overrides,
      };
    }

    function check(
      installMetadata: ExtensionInstallMetadata,
      manager = mockExtensionManager,
      signal?: AbortSignal,
      overrides: Partial<Extension> = {},
    ): Promise<ExtensionUpdateState> {
      return checkForExtensionUpdate(
        createExtension({ ...overrides, installMetadata }),
        manager,
        signal,
      );
    }

    // 【補足】通常の git 更新確認の準備: origin の URL、ls-remote が返すリモートの HEAD の SHA、
    // ローカルの SHA（revparse）を設定する。両者が一致すれば最新、異なれば更新あり。
    function mockRemoteCheck(fetch: string, remote: string, local: string) {
      mockGit.getRemotes.mockResolvedValue([
        { name: 'origin', refs: { fetch } },
      ]);
      mockGit.listRemote.mockResolvedValue(`${remote}\tHEAD`);
      mockGit.revparse.mockResolvedValue(local);
    }

    const pinnedCommit = '0123456789abcdef0123456789abcdef01234567';
    // Old Git: the remote HEAD SHA comes from the GitHub API, not ls-remote.
    // 古い Git の場合: リモートの HEAD の SHA は ls-remote ではなく GitHub API から得る。
    // 【補足】古い Git では接続先固定ができないので、更新確認でも git コマンドを使わず API で確認する。
    function checkOldGitSha(remoteSha: string) {
      mockGit.version.mockResolvedValue(OLD_GIT);
      mockPublicDns();
      mockHttpsResponses(JSON.stringify({ sha: remoteSha }));
      return check({
        type: 'git',
        source: 'https://github.com/owner/repo',
        gitCommit: pinnedCommit,
        networkPolicy: 'public',
      });
    }

    // 【補足】古い Git の代替経路でインストールしたものは、記録済みのコミット（pinnedCommit）と API の SHA を比べて判定し、
    // ls-remote は使わないこと。
    it.each([
      ['same', pinnedCommit, UP_TO_DATE],
      [
        'different',
        '89abcdef0123456789abcdef0123456789abcdef',
        UPDATE_AVAILABLE,
      ],
    ])(
      'checks old-Git public GitHub SHA when remote is %s',
      async (_case, remoteSha, expected) => {
        expect(await checkOldGitSha(remoteSha)).toBe(expected);
        expect(mockGit.listRemote).not.toHaveBeenCalled();
      },
    );

    // 【補足】API が不正な SHA を返したら ERROR。
    it('returns ERROR when the old-Git update check receives an invalid SHA', async () => {
      expect(await checkOldGitSha('not-a-valid-sha')).toBe(ERROR);
      expect(mockGit.listRemote).not.toHaveBeenCalled();
    });

    // 【補足】比較元のコミットが記録されていなければ判定できないので NOT_UPDATABLE とし、通信もしない。
    it('returns NOT_UPDATABLE when the old-Git install has no stored commit', async () => {
      mockGit.version.mockResolvedValue(OLD_GIT);
      const result = await check({
        type: 'git',
        source: 'https://github.com/owner/repo',
        networkPolicy: 'public',
      });

      expect(result).toBe(NOT_UPDATABLE);
      expect(mockHttpsGet).not.toHaveBeenCalled();
      expect(mockGit.listRemote).not.toHaveBeenCalled();
    });

    // 【補足】シンボリックリンクでインストールした（type: 'link'）拡張機能は更新確認の対象外。
    it('should return NOT_UPDATABLE for non-git extensions', async () => {
      expect(await check({ type: 'link', source: '' })).toBe(NOT_UPDATABLE);
    });

    // 【補足】以下は通常の git 更新確認の基本ケース（リモート無しは ERROR、SHA が異なれば更新あり）。
    it('should return ERROR if no remotes found', async () => {
      mockGit.getRemotes.mockResolvedValue([]);
      expect(await check({ type: 'git', source: '' })).toBe(ERROR);
    });

    it('should return UPDATE_AVAILABLE when remote hash is different', async () => {
      mockRemoteCheck('http://my-repo.com', 'remote-hash', 'local-hash');
      expect(await check({ type: 'git', source: 'my/ext' })).toBe(
        UPDATE_AVAILABLE,
      );
    });

    // 【補足】保存済みの Git 認証情報（credentialPersistence: 'stored'）を使う更新確認。
    // QWEN_HOME を一時ディレクトリに向け、ファイル保存方式を強制して実際に認証情報を保存・確定（commit）してから、
    // ls-remote がそのリポジトリ URL 限定の extraHeader（Basic 認証）付きで実行され、引数にトークンが現れないことを確認する。
    it('uses stored credentials for a clean exact-scope remote check', async () => {
      await withTempDir('stored-git-update-test-', async (tempDir) => {
        vi.stubEnv('QWEN_HOME', path.join(tempDir, 'qwen-home'));
        vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
        mockPublicDns();
        const source = 'https://git.example.com/owner/repo.git';
        const extensionPath = path.join(tempDir, 'extension');
        await fs.mkdir(extensionPath);
        const stored = await prepareStoredGitCredential(extensionPath, {
          username: 'user',
          password: 'fine-grained-token',
        });
        stored.commit();
        mockGit.listRemote.mockResolvedValue('remote-hash\tHEAD');

        const result = await check(
          {
            type: 'git',
            source,
            gitCommit: 'local-hash',
            credentialPersistence: 'stored',
            networkPolicy: 'public',
          },
          undefined,
          undefined,
          { path: extensionPath },
        );

        expect(result).toBe(UPDATE_AVAILABLE);
        expect(mockGit.listRemote).toHaveBeenCalledWith([source, 'HEAD']);
        expect(simpleGit).toHaveBeenLastCalledWith(
          extensionPath,
          expect.objectContaining({ unsafe: CREDENTIALED_UNSAFE }),
        );
        expect(mockGit.env).toHaveBeenLastCalledWith(
          expect.objectContaining({
            GIT_CONFIG_KEY_0: `http.${source}.extraHeader`,
            GIT_CONFIG_VALUE_0: basicAuth('user:fine-grained-token'),
          }),
        );
        expect(JSON.stringify(mockGit.listRemote.mock.calls)).not.toContain(
          'fine-grained-token',
        );
      });
    });

    // 【補足】`-` で始まる ref は引数インジェクションになるため、Git クライアントを作る前に ERROR とすること。
    it('rejects an option-shaped ref before a credentialed remote check', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'ambient-token');
      const result = await check({
        type: 'git',
        source: 'https://github.com/owner/remote.uploadpack.git',
        gitCommit: 'local-hash',
        ref: '--upload-pack=attacker-command',
      });

      expect(result).toBe(ERROR);
      expect(simpleGit).not.toHaveBeenCalled();
      expect(mockGit.listRemote).not.toHaveBeenCalled();
    });

    // 【補足】'stored' なのに保存済み認証情報が見つからない場合は、git を実行せずに
    // code 'extension_credential_unavailable' のエラーで失敗すること（認証無しで試行して誤判定しない）。
    it('fails a stored update check before Git when its selector is missing', async () => {
      await withTempDir('missing-git-credential-test-', async (tempDir) => {
        await expect(
          check(
            {
              type: 'git',
              source: 'https://git.example.com/owner/repo.git',
              gitCommit: 'local-hash',
              credentialPersistence: 'stored',
              networkPolicy: 'public',
            },
            undefined,
            undefined,
            { path: tempDir },
          ),
        ).rejects.toMatchObject({ code: 'extension_credential_unavailable' });
        expect(mockGit.listRemote).not.toHaveBeenCalled();
      });
    });

    const qoderPlugin = 'https://github.com/example/sample-qoder-plugin';

    // 【補足】Qoder / Claude 形式から変換してインストールしたものは、インストール先が git の作業ツリーではないため
    // getRemotes を使わず、記録済みのコミットと元ソース URL への ls-remote の結果を比べること。
    it.each(['Qoder', 'Claude'] as const)(
      'checks a converted %s Git extension using its recorded commit',
      async (originSource) => {
        mockGit.listRemote.mockResolvedValue('remote-hash\tHEAD');

        const result = await check({
          type: 'git',
          source: qoderPlugin,
          originSource,
          gitCommit: 'local-hash',
        });

        expect(result).toBe(UPDATE_AVAILABLE);
        expect(mockGit.getRemotes).not.toHaveBeenCalled();
        expect(mockGit.listRemote).toHaveBeenCalledWith([qoderPlugin, 'HEAD']);
      },
    );

    // 【補足】注釈付きタグ（annotated tag）の場合、ls-remote はタグオブジェクト自体の SHA と、`^{}` 付きの
    // 「剥がした（peeled）」コミットの SHA の両方を返す。比較にはコミット側（local-hash）を使うこと。
    it('uses the peeled commit when checking a recorded annotated tag', async () => {
      mockGit.listRemote.mockResolvedValue(
        'tag-hash\trefs/tags/v1.0.0\nlocal-hash\trefs/tags/v1.0.0^{}',
      );

      const result = await check({
        type: 'git',
        source: qoderPlugin,
        originSource: 'Qoder',
        gitCommit: 'local-hash',
        ref: 'v1.0.0',
      });

      expect(result).toBe(UP_TO_DATE);
      expect(mockGit.listRemote).toHaveBeenCalledWith([
        qoderPlugin,
        'v1.0.0',
        'v1.0.0^{}',
      ]);
    });

    // 【補足】コミットを記録していなかった旧バージョンでのインストールは判定できないので NOT_UPDATABLE。
    it.each(['Qoder', 'Claude'] as const)(
      'does not update-check legacy %s Git installs without a recorded commit',
      async (originSource) => {
        const result = await check({
          type: 'git',
          source: qoderPlugin,
          originSource,
        });

        expect(result).toBe(NOT_UPDATABLE);
        expect(mockGit.listRemote).not.toHaveBeenCalled();
      },
    );

    const marketplace = 'https://github.com/example/sample-marketplace';

    // 【補足】マーケットプレイス経由で外部リポジトリの内容（externalContent: true）をインストールしたものは、
    // マーケットプレイスのリポジトリを調べても正しく判定できないため更新確認しない（通信も行わない）。
    it.each(['git', 'github-release'] as const)(
      'does not update-check external marketplace content installed through %s',
      async (type) => {
        const result = await check({
          type,
          source: marketplace,
          originSource: 'Claude',
          releaseTag: 'v1.0.0',
          externalContent: true,
        });

        expect(result).toBe(NOT_UPDATABLE);
        expect(mockGit.getRemotes).not.toHaveBeenCalled();
        expect(mockGit.listRemote).not.toHaveBeenCalled();
        expect(mockHttpsGet).not.toHaveBeenCalled();
      },
    );

    const marketplaceRelease = {
      type: 'github-release',
      source: marketplace,
      originSource: 'Claude',
      pluginName: 'sample-plugin',
      releaseTag: 'v1.0.0',
    } as const;

    // 【補足】内容の出所（externalContent）が記録されていない旧形式のマーケットプレイス由来リリースも判定しない。
    it('does not update-check legacy Claude marketplace releases without content provenance', async () => {
      expect(await check({ ...marketplaceRelease })).toBe(NOT_UPDATABLE);
      expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    // 【補足】出所がそのリポジトリ自身と確認できる（externalContent: false）場合は、最新リリースのタグを API で取得して比較する。
    it('update-checks marketplace releases with confirmed repository content', async () => {
      mockHttpsResponses(JSON.stringify({ tag_name: 'v2.0.0' }));

      const result = await check({
        ...marketplaceRelease,
        externalContent: false,
      });

      expect(result).toBe(UPDATE_AVAILABLE);
      expect(mockHttpsGet).toHaveBeenCalledOnce();
    });

    // 【補足】'public' ポリシーの更新確認でも、clone と同じ接続先固定のオプションで ls-remote を実行すること。
    it('pins public Git update checks and disables redirects and proxies', async () => {
      mockPublicDns();
      const source = 'https://github.com/owner/repo.git';
      mockRemoteCheck(source, 'same-hash', 'same-hash');

      const result = await check({
        type: 'git',
        source,
        networkPolicy: 'public',
      });

      expect(result).toBe(UP_TO_DATE);
      expect(simpleGit).toHaveBeenLastCalledWith('/ext', PINNED_GIT_OPTIONS);
      expect(mockGit.listRemote).toHaveBeenCalledWith([source, 'HEAD']);
    });

    // 【補足】ポリシー無しなら SSH のリモートでも更新確認できること。
    it('checks SCP-like SSH Git remotes without the public network policy', async () => {
      const source = 'git@github.com:owner/repo.git';
      mockRemoteCheck(source, 'same-hash', 'same-hash');

      expect(await check({ type: 'git', source })).toBe(UP_TO_DATE);
      expect(mockGit.listRemote).toHaveBeenCalledWith([source, 'HEAD']);
    });

    it('should return UP_TO_DATE when remote and local hashes are the same', async () => {
      mockRemoteCheck('http://my-repo.com', 'same-hash', 'same-hash');
      expect(await check({ type: 'git', source: 'my/ext' })).toBe(UP_TO_DATE);
    });

    // 【補足】git 操作が例外を投げたら ERROR（例外は外に伝えない）。
    it('should return ERROR on git error', async () => {
      mockGit.getRemotes.mockRejectedValue(new Error('git error'));
      expect(await check({ type: 'git', source: 'my/ext' })).toBe(ERROR);
    });

    // 【補足】ローカルパスからのインストールは、ソース側のマニフェストのバージョンと比較して判定する。
    it.each([
      [
        'should return UPDATE_AVAILABLE for local extension with different version',
        '2.0.0',
        UPDATE_AVAILABLE,
      ],
      [
        'should return UP_TO_DATE for local extension with same version',
        '1.0.0',
        UP_TO_DATE,
      ],
    ])('%s', async (_title, sourceVersion, expected) => {
      const manager = managerReturning({
        name: 'test',
        version: sourceVersion,
      });
      expect(
        await check({ type: 'local', source: '/path/to/source' }, manager),
      ).toBe(expected);
    });

    // 【補足】ローカルの Qoder プラグインは一時ディレクトリに変換してからバージョンを読むこと。
    // ソースディレクトリには何も書き込まない（.qoder-plugin だけが残っている）ことも確認する。
    it('should convert a local Qoder plugin before checking for updates', async () => {
      await withTempDir('local-qoder-update-test-', async (tempDir) => {
        await fs.mkdir(path.join(tempDir, '.qoder-plugin'));
        await fs.writeFile(
          path.join(tempDir, QODER_PLUGIN_MANIFEST),
          JSON.stringify({ name: 'sample-qoder-plugin', version: '2.0.0' }),
        );

        const result = await check(
          { type: 'local', source: tempDir, originSource: 'Qoder' },
          readingManager(),
        );

        expect(result).toBe(UPDATE_AVAILABLE);
        expect(await fs.readdir(tempDir)).toEqual(['.qoder-plugin']);
      });
    });

    // 【補足】ローカルのマーケットプレイス（pluginName 指定あり）は変換せず、ソースディレクトリを直接読んで判定する。
    it('does not convert a local marketplace checkout during update checks', async () => {
      await withTempDir('local-marketplace-update-test-', async (tempDir) => {
        const manager = managerReturning({
          name: 'sample-plugin',
          version: '1.0.0',
        });

        const result = await check(
          {
            type: 'local',
            source: tempDir,
            originSource: 'Claude',
            pluginName: 'sample-plugin',
          },
          manager,
        );

        expect(result).toBe(UP_TO_DATE);
        expect(manager.loadExtensionConfig).toHaveBeenCalledWith({
          extensionDir: tempDir,
        });
        expect(await fs.readdir(tempDir)).toEqual([]);
      });
    });

    // 【補足】ソースのマニフェストが読めない（移動・削除された等）場合は NOT_UPDATABLE。
    it('should return NOT_UPDATABLE for local extension when source cannot be loaded', async () => {
      const manager = {
        loadExtensionConfig: vi.fn().mockImplementation(() => {
          throw new Error('Cannot load config');
        }),
      } as unknown as ExtensionManager;

      expect(
        await check({ type: 'local', source: '/path/to/source' }, manager),
      ).toBe(NOT_UPDATABLE);
    });

    // 【補足】マニフェストだけを含む ZIP を作るヘルパー群（Gemini 形式と Qwen 形式）。
    async function writeManifestZip(
      dir: string,
      file: string,
      config: object,
      manifestName?: string,
    ): Promise<string> {
      const archivePath = path.join(dir, file);
      await fs.writeFile(
        archivePath,
        await zipManifest(dir, config, manifestName),
      );
      return archivePath;
    }

    const geminiArchive = (dir: string) =>
      writeManifestZip(
        dir,
        'gemini-extension.zip',
        { name: 'gemini-archive-extension', version: '2.0.0' },
        'gemini-extension.json',
      );
    const qwenArchive = (dir: string) =>
      writeManifestZip(dir, 'qwen-extension.zip', {
        name: 'local-archive-extension',
        version: '2.0.0',
      });

    // 【補足】throwIfAborted() が n 回目に呼ばれたときに error を投げる偽の AbortSignal。
    // 処理の途中の特定のチェックポイントで中断された状況を再現するために使う。
    function abortOnCheck(n: number, error: unknown): AbortSignal {
      let abortChecks = 0;
      return {
        throwIfAborted: () => {
          abortChecks += 1;
          if (abortChecks >= n) throw error;
        },
      } as unknown as AbortSignal;
    }

    // 【補足】ローカルのアーカイブ（.zip）も一時ディレクトリに展開（Gemini 形式なら変換も）してからバージョンを比較する。
    it('should convert a local Gemini archive before checking for updates', async () => {
      await withTempDir('local-archive-update-test-', async (tempDir) => {
        const source = await geminiArchive(tempDir);
        expect(
          await check({ type: 'local', source }, readingManager(true)),
        ).toBe(UPDATE_AVAILABLE);
      });
    });

    it('should return UPDATE_AVAILABLE for local archive extension with different version', async () => {
      await withTempDir('local-archive-update-test-', async (tempDir) => {
        const source = await qwenArchive(tempDir);
        const manager = managerReturning({
          name: 'local-archive-extension',
          version: '2.0.0',
        });

        expect(await check({ type: 'local', source }, manager)).toBe(
          UPDATE_AVAILABLE,
        );
        expect(manager.loadExtensionConfig).toHaveBeenCalledWith({
          extensionDir: expect.stringContaining('extension-archive-update-'),
        });
      });
    });

    // 【補足】ローカルアーカイブの展開後（3 回目のチェック）に中断が検出されたら、その中断エラーで reject し、
    // マニフェストの読み込みに進まないこと。
    it('should propagate an abort observed after extracting a local archive', async () => {
      await withTempDir('local-archive-abort-test-', async (tempDir) => {
        const source = await qwenArchive(tempDir);
        const manager = {
          loadExtensionConfig: vi.fn(),
        } as unknown as ExtensionManager;
        const abortError = new DOMException('Aborted', 'AbortError');

        await expect(
          check(
            { type: 'local', source },
            manager,
            abortOnCheck(3, abortError),
          ),
        ).rejects.toBe(abortError);
        expect(manager.loadExtensionConfig).not.toHaveBeenCalled();
      });
    });

    // 【補足】変換後（4 回目のチェック）に中断された場合、変換用に作った一時ディレクトリを削除して後始末すること。
    // ExtensionStorage.createTmpDir を spyOn で差し替え、作成された一時ディレクトリの場所を把握している。
    it('should clean up a converted local archive when aborted after conversion', async () => {
      await withTempDir('converted-archive-abort-test-', async (tempDir) => {
        const convertedDir = path.join(tempDir, 'converted');
        const source = await geminiArchive(tempDir);
        vi.spyOn(ExtensionStorage, 'createTmpDir').mockImplementation(
          async () => {
            await fs.mkdir(convertedDir);
            return convertedDir;
          },
        );
        const abortError = new DOMException('Aborted', 'AbortError');

        await expect(
          check(
            { type: 'local', source },
            {} as ExtensionManager,
            abortOnCheck(4, abortError),
          ),
        ).rejects.toBe(abortError);
        await expect(fs.stat(convertedDir)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
    });

    // 【補足】アーカイブ URL（type: 'archive-url'）の更新確認: ダウンロードした ZIP を展開してバージョンを比較する。
    const checkArchiveUrl = (
      source: string,
      config: { name: string; version: string },
      manager: ExtensionManager,
      manifestName?: string,
    ) =>
      withTempDir('archive-url-update-test-', async (tempDir) => {
        mockHttpsResponses(await zipManifest(tempDir, config, manifestName));
        return check({ type: 'archive-url', source }, manager);
      });

    it('should return UPDATE_AVAILABLE for archive URL extension with different version', async () => {
      const config = { name: 'archive-url-extension', version: '2.0.0' };
      const manager = managerReturning({ ...config });

      expect(await checkArchiveUrl(exampleZip, config, manager)).toBe(
        UPDATE_AVAILABLE,
      );
      expect(manager.loadExtensionConfig).toHaveBeenCalledWith({
        extensionDir: expect.stringContaining('extension-archive-update-'),
      });
    });

    it('should convert an archive URL Gemini archive before checking for updates', async () => {
      expect(
        await checkArchiveUrl(
          'https://example.com/gemini-extension.zip',
          { name: 'gemini-archive-url-extension', version: '2.0.0' },
          readingManager(true),
          'gemini-extension.json',
        ),
      ).toBe(UPDATE_AVAILABLE);
    });

    it('should return UP_TO_DATE for archive URL extension with same version', async () => {
      const config = { name: 'archive-url-extension', version: '1.0.0' };
      expect(
        await checkArchiveUrl(
          exampleZip,
          config,
          managerReturning({ ...config }),
        ),
      ).toBe(UP_TO_DATE);
    });
  });

  // 【補足】downloadFromGitHubRelease()（GitHub API でリリース情報を取得し、アセットまたはソースのアーカイブを
  // ダウンロード・展開）と downloadFromArchiveUrl() / extractArchiveFile()（https アーカイブの取得と展開）の検証。
  // 主な観点: 中断理由の保持、タイムアウト、リダイレクト（回数上限・Location 欠落・http への格下げ拒否・
  // 別ホストへのトークン非転送）、各ホップごとの DNS 再検査、サイズ上限、展開時の「平坦化」規則。
  // 各テストは専用の一時ディレクトリを展開先にする。
  describe('downloadFromGitHubRelease', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'github-release-archive-test-'),
      );
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    // 【補足】tokenHeader は GITHUB_TOKEN 設定時に GitHub API へ送られる認証ヘッダーの期待値。
    // fromRelease / fromUrl はそれぞれ GitHub Release / アーカイブ URL からのダウンロードを tempDir に行うヘルパー。
    // releaseJson は GitHub の「最新リリース」API の応答（アセット 1 件とタグ名）を模したもの。
    const releasesZip = 'https://example.com/releases/extension.zip';
    const tokenHeader = { Authorization: 'token secret-token' };
    const MISSING_MANIFEST =
      'Extension archive is missing a supported extension manifest.';

    const fromRelease = (
      overrides: Partial<ExtensionInstallMetadata> = {},
      signal?: AbortSignal,
    ) =>
      downloadFromGitHubRelease(
        { source: 'owner/repo', type: 'github-release', ...overrides },
        tempDir,
        signal,
      );
    const publicPolicy = { networkPolicy: 'public' } as const;

    const fromUrl = (
      source: string,
      signal?: AbortSignal,
      overrides: Partial<ExtensionInstallMetadata> = {},
    ) =>
      downloadFromArchiveUrl(
        { source, type: 'archive-url', ...overrides },
        tempDir,
        signal,
      );

    const readText = (...segments: string[]) =>
      fs.readFile(path.join(tempDir, ...segments), 'utf-8');

    const releaseJson = (
      url = 'https://github.com/owner/repo/releases/download/v1.0.0/extension.zip',
    ) =>
      JSON.stringify({
        assets: [{ name: 'extension.zip', browser_download_url: url }],
        tag_name: 'v1.0.0',
      });

    // 【補足】リリース情報の受信中に中断され、同時にストリームがエラーになった場合でも、ストリームのエラーではなく
    // 呼び出し元の中断理由で reject されること（以下のテストも同様に、状態コードエラーより中断理由を優先する）。
    // `function () { this.destroy(...) }` の this は Readable ストリーム自身（アロー関数では this を受け取れない）。
    it('preserves the abort reason for release metadata response errors', async () => {
      const responseError = new Error('response interrupted');
      const controller = new AbortController();
      const abortReason = new Error('release check cancelled');
      replyOnce(
        streamingResponse(function () {
          controller.abort(abortReason);
          this.destroy(responseError);
        }),
      );

      await expect(fromRelease({}, controller.signal)).rejects.toBe(
        abortReason,
      );
    });

    it('preserves the abort reason for release metadata status errors', async () => {
      const controller = new AbortController();
      const abortReason = new Error('release check cancelled');
      replyOnce(createResponse('missing', 404), () =>
        controller.abort(abortReason),
      );

      await expect(fromRelease({}, controller.signal)).rejects.toBe(
        abortReason,
      );
    });

    // 【補足】リリース情報のリクエストが応答しない場合、120 秒でタイムアウトしてリクエストを破棄し、
    // 残留タイマーが無い（vi.getTimerCount() が 0）こと＝タイマーの後始末漏れが無いことを確認する。
    it('times out release metadata requests', async () => {
      await withFakeTimers(async () => {
        const request = {
          on: vi.fn().mockReturnThis(),
          destroy: vi.fn().mockReturnThis(),
        } as unknown as ReturnType<typeof https.get>;
        mockHttpsGet.mockImplementationOnce(() => request);

        const outcome = fromRelease().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(120_000);

        await expect(outcome).resolves.toMatchObject({
          message: 'Timed out fetching GitHub API response',
        });
        expect(request.destroy).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    // 【補足】API の応答が JSON として不正なら SyntaxError で失敗すること。
    it('rejects invalid release metadata JSON', async () => {
      mockHttpsResponses('{ invalid json');
      await expect(fromRelease()).rejects.toBeInstanceOf(SyntaxError);
    });

    // The release-metadata fetch exercises fetchJson's redirect handling
    // (mirrors the downloadFile redirect matrix below).
    // リリース情報の取得で fetchJson のリダイレクト処理を検証する
    // （下にある downloadFile のリダイレクトの組み合わせと対になっている）。
    async function downloadViaApiRedirect(location: string) {
      vi.stubEnv('GITHUB_TOKEN', 'secret-token');
      const lookupSpy = mockPublicDns();
      replyEach(
        redirect(location),
        releaseJson(),
        await zipManifest(tempDir, {
          name: 'redirected-metadata-extension',
          version: '1.0.0',
        }),
      );
      await fromRelease(publicPolicy);
      return lookupSpy;
    }

    // 【補足】GitHub API のリダイレクトループは 5 回の追従で打ち切ること（各ホップで DNS 再検査）。
    it('stops following GitHub API redirect loops', async () => {
      // With a network policy every hop must be re-resolved through DNS, so
      // the lookup spy counts the per-hop re-validations.
      // ネットワークポリシーがある場合、各ホップは DNS で再解決されなければならないので、
      // lookup のスパイでホップごとの再検証の回数を数える。
      const lookupSpy = mockPublicDns();
      replyAlways(() =>
        redirect('https://api.github.com/repos/owner/repo/releases/next'),
      );

      await expect(fromRelease(publicPolicy)).rejects.toThrow(
        'Too many redirects while fetching GitHub API data',
      );
      // The initial request plus MAX_API_REDIRECTS follow-ups.
      // 最初のリクエストに加えて MAX_API_REDIRECTS 回の追従。
      expect(mockHttpsGet).toHaveBeenCalledTimes(6);
      expect(lookupSpy).toHaveBeenCalledTimes(6);
    });

    // 【補足】Location の無いリダイレクトは失敗とし、応答の読み捨てとタイマー解除を行うこと。
    it('rejects GitHub API redirects without a location and clears the timeout', async () => {
      await withFakeTimers(async () => {
        const lookupSpy = mockPublicDns();
        const resumeSpy = replyDrained(redirect());

        await expect(fromRelease(publicPolicy)).rejects.toThrow(
          'Redirect response missing location header',
        );
        expect(resumeSpy).toHaveBeenCalled();
        // The single hop is resolved once against the network policy.
        // 1 回だけのホップは、ネットワークポリシーに照らして 1 回解決される。
        expect(lookupSpy).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    // 【補足】API の https → http への格下げリダイレクトは追わずに拒否すること。
    it('rejects GitHub API redirect scheme downgrades before following them', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'secret-token');
      const lookupSpy = mockPublicDns();
      replyOnce(
        redirect('http://api.github.com/repos/owner/repo/releases/latest'),
      );

      await expect(fromRelease(publicPolicy)).rejects.toThrow(
        'Unsupported redirect URL protocol: http:',
      );

      // The downgrade is rejected before any request to the http: URL, so
      // only the initial hop is resolved against the network policy.
      // 格下げは http: の URL へリクエストする前に拒否されるので、
      // ネットワークポリシーに照らして解決されるのは最初のホップだけである。
      expect(mockHttpsGet).toHaveBeenCalledTimes(1);
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(getOptions(0)?.headers).toMatchObject(tokenHeader);
    });

    // 【補足】API のリダイレクト先が別ホストならトークンを外したヘッダーで要求し、同じホストなら付けたままにすること。
    it('does not forward the GitHub token to cross-host GitHub API redirects', async () => {
      const lookupSpy = await downloadViaApiRedirect(
        'https://objects.githubusercontent.com/metadata',
      );

      expect(getOptions(0)?.headers).toMatchObject(tokenHeader);
      expect(getOptions(1)?.headers).toEqual({ 'User-Agent': 'gemini-cli' });
      // Every hop (initial API, redirected API, archive download) is
      // re-resolved against the network policy and carries the pinned lookup,
      // so a redirect can never escape to a freshly resolved blocked address.
      // すべてのホップ（最初の API、リダイレクト後の API、アーカイブのダウンロード）はネットワークポリシーに
      // 照らして再解決され、固定済みの lookup を持つ。そのためリダイレクトによって、新たに解決された
      // 禁止アドレスへ抜け出すことは決してない。
      expect(lookupSpy).toHaveBeenCalledTimes(3);
      for (const call of mockHttpsGet.mock.calls) {
        const hopOptions = call[1] as GetOptions;
        expect(typeof hopOptions?.lookup).toBe('function');
        expect(hopOptions?.agent).toBe(false);
      }
    });

    it('keeps the GitHub token for same-host GitHub API redirects', async () => {
      const lookupSpy = await downloadViaApiRedirect(
        'https://api.github.com/repos/owner/renamed/releases/latest',
      );

      expect(getOptions(1)?.headers).toMatchObject(tokenHeader);
      // Initial API hop + redirected hop + archive download, each
      // re-resolved against the network policy.
      // 最初の API ホップ + リダイレクト後のホップ + アーカイブのダウンロード。それぞれネットワークポリシーに照らして再解決される。
      expect(lookupSpy).toHaveBeenCalledTimes(3);
    });

    // 【補足】リリースのアーカイブに拡張機能のマニフェストが無ければ、その旨の分かりやすいエラーにすること。
    it('should explain when a release archive is missing an extension manifest', async () => {
      const invalidArchive = await createZipBuffer(tempDir, [
        { name: 'README.md', content: 'not an extension' },
      ]);
      mockHttpsResponses(releaseJson(exampleZip), invalidArchive);

      await expect(fromRelease({ type: 'git' })).rejects.toThrow(
        MISSING_MANIFEST,
      );
    });

    // 【補足】アーカイブ URL からの正常なダウンロードと展開。
    it('should download and extract an archive URL', async () => {
      mockHttpsResponses(
        await zipManifest(tempDir, {
          name: 'archive-extension',
          version: '1.0.0',
        }),
      );

      await fromUrl(exampleZip);

      await expect(readText(EXTENSIONS_CONFIG_FILENAME)).resolves.toContain(
        'archive-extension',
      );
    });

    // 【補足】307 / 308 リダイレクトの相対パス（../download/...）を元 URL 基準で解決して追うこと。
    it.each([307, 308])(
      'should follow %i redirects with relative locations',
      async (statusCode) => {
        const archive = await zipManifest(tempDir, {
          name: 'redirected-archive-extension',
          version: '1.0.0',
        });
        replyEach(redirect('../download/extension.zip', statusCode), archive);

        await fromUrl(releasesZip);

        expect(mockHttpsGet).toHaveBeenCalledTimes(2);
        expect(mockHttpsGet.mock.calls[1][0].toString()).toBe(
          'https://example.com/download/extension.zip',
        );
      },
    );

    // 【補足】Location が URL として不正でも同期的な例外にせず reject とし、応答は resume() で読み捨てること。
    it('should reject malformed redirect locations without throwing', async () => {
      const resumeSpy = replyDrained(redirect('https://[::1'));

      await expect(fromUrl(releasesZip)).rejects.toThrow(
        'Invalid redirect URL:',
      );
      expect(resumeSpy).toHaveBeenCalled();
    });

    // 【補足】200 以外の応答は本文を読み捨ててから（ソケット解放のため）失敗すること。
    it('should drain non-200 archive URL responses before rejecting', async () => {
      const resumeSpy = replyDrained(createResponse('missing', 404));

      await expect(fromUrl(releasesZip)).rejects.toThrow(
        'Request failed with status code 404',
      );
      expect(resumeSpy).toHaveBeenCalled();
    });

    // 【補足】ソケットのアイドルタイムアウト（req.setTimeout に登録されたコールバック）が発火したら、
    // リクエストを破棄してタイムアウトのエラーにすること。コールバックを捕まえて手動で呼び出している。
    it('should time out archive URL downloads', async () => {
      let timeoutCallback: (() => void) | undefined;
      const request = {
        on: vi.fn().mockReturnThis(),
        setTimeout: vi.fn((_ms: number, callback?: () => void) => {
          timeoutCallback = callback;
          return request;
        }),
        destroy: vi.fn().mockReturnThis(),
      } as unknown as ReturnType<typeof https.get>;
      mockHttpsGet.mockImplementationOnce(() => request);

      const download = fromUrl(releasesZip);
      timeoutCallback?.();

      await expect(download).rejects.toThrow(
        'Timed out downloading extension archive',
      );
      expect(request.destroy).toHaveBeenCalled();
    });

    // 【補足】'public' ポリシーで DNS 解決が期限（120 秒）内に終わらない場合、タイムアウトで失敗し
    // https.get を一度も呼ばないこと。
    it('does not start an archive request when DNS outlives the deadline', async () => {
      await withFakeTimers(async () => {
        vi.spyOn(dns, 'lookup').mockImplementation(
          () => new Promise(() => undefined),
        );

        const outcome = fromUrl(
          'https://packages.example/extension.zip',
          undefined,
          publicPolicy,
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(120_000);

        await expect(outcome).resolves.toMatchObject({
          message:
            'Failed to download archive from https://packages.example/extension.zip: Timed out downloading extension archive',
        });
        expect(mockHttpsGet).not.toHaveBeenCalled();
      });
    });

    // 【補足】ダウンロード中に呼び出し元が中断した場合、リクエストの 'error' ではなく中断理由で reject されること。
    it('preserves the caller abort reason for archive URL downloads', async () => {
      let errorHandler: ((error: Error) => void) | undefined;
      const request = {
        on: vi.fn((event: string, handler: (error: Error) => void) => {
          if (event === 'error') errorHandler = handler;
          return request;
        }),
        setTimeout: vi.fn().mockReturnThis(),
        destroy: vi.fn().mockReturnThis(),
      } as unknown as ReturnType<typeof https.get>;
      mockHttpsGet.mockImplementationOnce(() => request);
      const controller = new AbortController();
      const reason = new Error('download cancelled');

      const download = fromUrl(releasesZip, controller.signal);
      controller.abort(reason);
      errorHandler?.(reason);

      await expect(download).rejects.toBe(reason);
    });

    // 【補足】受信量が上限（100 MiB）を超えたら応答を破棄して失敗すること。length だけ持つ偽のチャンクで再現している。
    it('should reject oversized archive URL downloads', async () => {
      let dataHandler: ((chunk: Buffer) => void) | undefined;
      const response = {
        statusCode: 200,
        headers: {},
        on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
          if (event === 'data') {
            dataHandler = handler;
          }
          return response;
        }),
        pipe: vi.fn(),
        resume: vi.fn(),
        destroy: vi.fn(),
      } as unknown as IncomingMessage;
      replyOnce(response);

      const download = fromUrl(releasesZip);
      dataHandler?.({ length: 101 * 1024 * 1024 } as Buffer);

      await expect(download).rejects.toThrow(
        'Extension archive download exceeded maximum size',
      );
      expect(response.destroy).toHaveBeenCalled();
    });

    // 【補足】任意のアーカイブ URL のダウンロードでは GITHUB_TOKEN を送らないこと（GitHub 以外へのトークン漏洩防止）。
    it('should not include the GitHub token for archive URL downloads', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'secret-token');
      mockHttpsResponses(
        await zipManifest(tempDir, {
          name: 'public-archive-extension',
          version: '1.0.0',
        }),
      );

      await fromUrl(exampleZip);

      expect(getOptions(0)?.headers).toEqual({ 'User-agent': 'gemini-cli' });
    });

    // 【補足】github.com のアセット URL にはトークンを付けるが、別ホスト（objects.githubusercontent.com）への
    // リダイレクト先には付けないこと。
    it('should not forward the GitHub token to cross-host redirects', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'secret-token');
      const archive = await zipManifest(tempDir, {
        name: 'redirected-release-extension',
        version: '1.0.0',
      });
      replyEach(
        releaseJson(),
        redirect('https://objects.githubusercontent.com/extension.zip'),
        archive,
      );

      await fromRelease({ type: 'git' });

      expect(getOptions(1)?.headers).toMatchObject(tokenHeader);
      expect(getOptions(2)?.headers).toEqual({ 'User-agent': 'gemini-cli' });
    });

    // 【補足】同じホストでも https → http への格下げリダイレクトは、http へリクエストする前に拒否すること
    // （平文でトークンを送らない）。
    it('should reject same-host scheme downgrade redirects before sending a token', async () => {
      vi.stubEnv('GITHUB_TOKEN', 'secret-token');
      replyEach(
        releaseJson(),
        redirect(
          'http://github.com/owner/repo/releases/download/v1.0.0/extension.zip',
        ),
      );

      await expect(fromRelease()).rejects.toThrow(
        'Unsupported download URL protocol: http:',
      );

      expect(mockHttpsGet).toHaveBeenCalledTimes(2);
      expect(getOptions(1)?.headers).toMatchObject(tokenHeader);
    });

    // 【補足】ダウンロードのリダイレクトループは上限で打ち切ること。
    it('should stop following redirect loops', async () => {
      replyAlways(() => redirect(exampleZip));

      await expect(fromUrl(exampleZip)).rejects.toThrow(
        'Too many redirects while downloading extension archive',
      );
    });

    // 【補足】Location の無いリダイレクトは失敗とし、応答の読み捨てとタイマーの解除を行うこと。
    it('should reject redirects without a location and clear the timeout', async () => {
      await withFakeTimers(async () => {
        const resumeSpy = replyDrained(redirect());

        await expect(fromUrl(exampleZip)).rejects.toThrow(
          'Redirect response missing location header',
        );
        expect(resumeSpy).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    // 【補足】受信中にストリームがエラーになったら、URL と原因を含むメッセージで失敗すること。
    it('should reject when an archive URL response stream errors', async () => {
      replyOnce(
        streamingResponse(function () {
          this.destroy(new Error('connection lost'));
        }),
      );

      await expect(fromUrl(exampleZip)).rejects.toThrow(
        'Failed to download archive from https://example.com/extension.zip: connection lost',
      );
    });

    // 【補足】アーカイブとして壊れている（ZIP でない）場合は、有効な形式を案内するエラーにすること。
    it('should explain when an archive URL cannot be extracted', async () => {
      mockHttpsResponses(Buffer.from('not a zip'));

      await expect(fromUrl(exampleZip)).rejects.toThrow(
        'Extension archive could not be extracted. Make sure it is a valid .zip or .tar.gz file.',
      );
    });

    // A `buildDir` (removed afterwards) keeps createZipBuffer's scratch zip
    // out of the extraction root.
    // `buildDir`（後で削除される）を使うと、createZipBuffer の作業用 ZIP が展開先のルートに置かれずに済む。
    async function stageZip(
      file: string,
      entries: ZipEntry[],
      buildDir?: string,
    ): Promise<string> {
      const archivePath = path.join(tempDir, file);
      const buildPath = buildDir ? path.join(tempDir, buildDir) : tempDir;
      if (buildDir) await fs.mkdir(buildPath);
      const archive = await createZipBuffer(buildPath, entries);
      if (buildDir) await fs.rm(buildPath, { recursive: true, force: true });
      await fs.writeFile(archivePath, archive);
      return archivePath;
    }

    // 【補足】dir 配下に qwen-extension.json を置く ZIP エントリを作る。
    const manifestEntry = (name: string, dir = ''): ZipEntry => ({
      name: `${dir}${EXTENSIONS_CONFIG_FILENAME}`,
      content: JSON.stringify({ name, version: '1.0.0' }),
    });

    // 【補足】以下は extractArchiveFile() の「平坦化（flatten）」規則の検証。
    // 平坦化とは、アーカイブが 1 つのディレクトリで包まれていて、その中にマニフェストがある場合に、
    // 中身を展開先の直下へ移す処理（GitHub のソースアーカイブ等は `repo-xxx/` で包まれているため）。
    // まずマニフェストが無いアーカイブはエラーになることを確認する。
    it('should explain when a local archive is missing an extension manifest', async () => {
      const invalidArchivePath = await stageZip('invalid.zip', [
        { name: 'README.md', content: 'not an extension' },
      ]);

      await expect(
        extractArchiveFile(invalidArchivePath, tempDir),
      ).rejects.toThrow(MISSING_MANIFEST);
    });

    // 【補足】tar.gz で包まれた拡張機能ディレクトリが平坦化されること。
    it('should extract and flatten a tar.gz archive with a wrapped extension directory', async () => {
      const archivePath = path.join(tempDir, 'wrapped-extension.tar.gz');
      const sourceRoot = path.join(tempDir, 'tar-source');
      const wrappedDir = path.join(sourceRoot, 'wrapped-extension');
      await fs.mkdir(wrappedDir, { recursive: true });
      await fs.writeFile(
        path.join(wrappedDir, EXTENSIONS_CONFIG_FILENAME),
        JSON.stringify({ name: 'tar-wrapped-extension', version: '1.0.0' }),
      );
      await tgz(archivePath, sourceRoot, ['wrapped-extension']);
      await fs.rm(sourceRoot, { recursive: true, force: true });

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText(EXTENSIONS_CONFIG_FILENAME)).resolves.toContain(
        'tar-wrapped-extension',
      );
    });

    // 【補足】Qoder プラグイン・Agent Plugin のマニフェストも「対応マニフェスト」として平坦化の判定に使われること。
    it('should extract and flatten a wrapped Qoder plugin archive', async () => {
      const archivePath = await stageZip('wrapped-qoder-plugin.zip', [
        {
          name: `wrapped/${QODER_PLUGIN_MANIFEST}`,
          content: JSON.stringify({ name: 'sample-qoder-plugin' }),
        },
        { name: 'wrapped/system-prompt.md', content: '# System context' },
      ]);

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText(QODER_PLUGIN_MANIFEST)).resolves.toContain(
        'sample-qoder-plugin',
      );
      await expect(readText('system-prompt.md')).resolves.toBe(
        '# System context',
      );
    });

    it('should extract and flatten a wrapped Agent Plugin archive', async () => {
      const manifest = JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA,
        name: 'portable-plugin',
      });
      const skill =
        '---\nname: direct\ndescription: Direct skill\n---\nPortable instructions.';
      const archivePath = await stageZip('wrapped-agent-plugin.zip', [
        { name: 'wrapped/plugin.json', content: manifest },
        { name: 'wrapped/skills/direct/SKILL.md', content: skill },
      ]);

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText('plugin.json')).resolves.toBe(manifest);
      await expect(readText('skills', 'direct', 'SKILL.md')).resolves.toBe(
        skill,
      );
    });

    // 【補足】アーカイブファイル自体が展開先ディレクトリ内にあっても（ダウンロード直後の状態）、
    // それを「トップレベルのエントリ」と誤認せずに平坦化し、アーカイブファイルは残っていること。
    it('should flatten wrapped archives when the archive file is in the destination', async () => {
      const archivePath = await stageZip(
        'downloaded-extension.zip',
        [
          manifestEntry('wrapped-with-readme-extension', 'wrapped/'),
          { name: 'README.md', content: 'readme' },
        ],
        'archive-build',
      );

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText(EXTENSIONS_CONFIG_FILENAME)).resolves.toContain(
        'wrapped-with-readme-extension',
      );
      await expect(readText('README.md')).resolves.toBe('readme');
      await expect(fs.stat(archivePath)).resolves.toBeDefined();
    });

    // 【補足】ルート直下に既にマニフェストがあれば平坦化しない（包みディレクトリの方はそのまま残る）。
    it('should not flatten when the archive root already has a manifest', async () => {
      const archivePath = await stageZip('root-and-wrapper.zip', [
        manifestEntry('root-extension'),
        manifestEntry('wrapped-extension', 'wrapped/'),
      ]);

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText(EXTENSIONS_CONFIG_FILENAME)).resolves.toContain(
        'root-extension',
      );
      await expect(
        readText('wrapped', EXTENSIONS_CONFIG_FILENAME),
      ).resolves.toContain('wrapped-extension');
    });

    // 【補足】包みディレクトリの中身とルートのファイル名が衝突する場合は、上書きせずにエラーとし、
    // 既存ファイルの内容が保たれていることを確認する。
    it('should reject flattening when wrapper contents collide with root files', async () => {
      const archivePath = await stageZip(
        'colliding-wrapper.zip',
        [
          manifestEntry('wrapped-extension', 'wrapped/'),
          { name: 'wrapped/README.md', content: 'wrapped readme' },
          { name: 'README.md', content: 'root readme' },
        ],
        'collision-build',
      );

      await expect(extractArchiveFile(archivePath, tempDir)).rejects.toThrow(
        /Extension archive could not be extracted.*Extension archive cannot be flattened because "README.md" exists at both the archive root and inside "wrapped"\./,
      );
      await expect(readText('README.md')).resolves.toBe('root readme');
      await expect(
        readText('wrapped', EXTENSIONS_CONFIG_FILENAME),
      ).resolves.toContain('wrapped-extension');
    });

    // 【補足】トップレベルに複数のエントリがある場合は平坦化せず、ルートにマニフェストが無いのでエラーになる。
    it('should not flatten archives with multiple top-level entries', async () => {
      const archivePath = await stageZip('multiple-entries.zip', [
        manifestEntry('wrapped-extension', 'wrapped/'),
        { name: 'README.md', content: 'readme' },
        { name: 'LICENSE', content: 'license' },
      ]);

      await expect(extractArchiveFile(archivePath, tempDir)).rejects.toThrow(
        MISSING_MANIFEST,
      );
      await expect(
        readText('wrapped', EXTENSIONS_CONFIG_FILENAME),
      ).resolves.toContain('wrapped-extension');
    });

    // 【補足】トップレベルがファイルだけ（ディレクトリで包まれていない）なら平坦化不要でそのまま使える。
    it('should not flatten archives without a top-level directory', async () => {
      const archivePath = await stageZip('files-only.zip', [
        manifestEntry('files-only-extension'),
        { name: 'README.md', content: 'readme' },
      ]);

      await extractArchiveFile(archivePath, tempDir);

      await expect(readText(EXTENSIONS_CONFIG_FILENAME)).resolves.toContain(
        'files-only-extension',
      );
    });

    // 【補足】包みディレクトリにも対応マニフェストが無ければ平坦化せず、エラーにする。
    it('should not flatten a top-level directory without a supported manifest', async () => {
      const archivePath = await stageZip('unsupported-wrapper.zip', [
        { name: 'wrapped/README.md', content: 'not an extension' },
      ]);

      await expect(extractArchiveFile(archivePath, tempDir)).rejects.toThrow(
        MISSING_MANIFEST,
      );
      await expect(readText('wrapped', 'README.md')).resolves.toBe(
        'not an extension',
      );
    });

    // 【補足】isSupportedArchivePath / isSupportedArchiveUrl: 対応拡張子は .zip と .tar.gz のみ（.tgz は対象外）、
    // URL は https のみ対応、クエリ文字列があっても拡張子を判定でき、git@ 形式は対象外。
    it('should identify supported archive paths and URLs', () => {
      expect(isSupportedArchivePath('/tmp/extension.zip')).toBe(true);
      expect(isSupportedArchivePath('/tmp/extension.tar.gz')).toBe(true);
      expect(isSupportedArchivePath('/tmp/extension.tgz')).toBe(false);
      expect(isSupportedArchiveUrl(exampleZip)).toBe(true);
      expect(isSupportedArchiveUrl('http://example.com/extension.zip')).toBe(
        false,
      );
      expect(
        isSupportedArchiveUrl('https://example.com/extension.tar.gz'),
      ).toBe(true);
      // A query string must not hide the archive extension.
      // クエリ文字列でアーカイブの拡張子が隠れてはならない。
      expect(
        isSupportedArchiveUrl('https://example.com/extension.zip?token=1'),
      ).toBe(true);
      expect(isSupportedArchiveUrl('git@github.com:owner/repo.git')).toBe(
        false,
      );
    });

    // 【補足】isArchiveShapedUrl: スキームを問わず（http や大文字も含む）パスがアーカイブ拡張子で終わるかを判定する。
    // marketplace.ts の parseInstallSource() が http のアーカイブ URL を拒否する判定に使う。
    it('should classify archive-shaped URLs regardless of scheme', () => {
      expect(isArchiveShapedUrl('http://example.com/extension.zip')).toBe(true);
      expect(isArchiveShapedUrl('https://example.com/extension.tar.gz')).toBe(
        true,
      );
      expect(isArchiveShapedUrl('HTTP://example.com/ext.zip#frag')).toBe(true);
      // A query string must not hide the archive extension.
      // クエリ文字列でアーカイブの拡張子が隠れてはならない。
      expect(isArchiveShapedUrl('http://example.com/ext.zip?token=1')).toBe(
        true,
      );
      expect(isArchiveShapedUrl('http://example.com/extension.tgz')).toBe(
        false,
      );
      expect(isArchiveShapedUrl('http://example.com/repo')).toBe(false);
      // Unparseable URLs classify as false, never throw.
      // 解析できない URL は false と分類され、決して例外を投げない。
      expect(isArchiveShapedUrl('http://exa mple.com/plugin.zip')).toBe(false);
    });
  });

  // 【補足】findReleaseAsset(): GitHub Release のアセット一覧から、実行環境（os.platform / os.arch のモック値）に
  // 合うものを選ぶ規則の検証。優先順位: 「platform.arch」一致 > platform のみ一致 > 汎用アセットが 1 つだけならそれ。
  describe('findReleaseAsset', () => {
    const assets = [
      { name: 'darwin.arm64.extension.tar.gz', browser_download_url: 'url1' },
      { name: 'darwin.x64.extension.tar.gz', browser_download_url: 'url2' },
      { name: 'linux.x64.extension.tar.gz', browser_download_url: 'url3' },
      { name: 'win32.x64.extension.tar.gz', browser_download_url: 'url4' },
      { name: 'extension-generic.tar.gz', browser_download_url: 'url5' },
    ];

    // Expects `list[index]` (or undefined) on the given platform and arch.
    // 指定した platform と arch で、`list[index]`（または undefined）が選ばれることを期待する。
    function expectAsset(
      platform: string,
      arch: string,
      list: typeof assets,
      index?: number,
    ): void {
      mockPlatform.mockReturnValue(platform);
      mockArch.mockReturnValue(arch);
      expect(findReleaseAsset(list)).toEqual(
        index === undefined ? undefined : list[index],
      );
    }

    it('should find asset matching platform and architecture', () =>
      expectAsset('darwin', 'arm64', assets, 0));

    it('should find asset matching platform if arch does not match', () =>
      expectAsset('linux', 'arm64', assets, 2));

    it('should return undefined if no matching asset is found', () =>
      expectAsset('sunos', 'x64', assets));

    it('should find generic asset if it is the only one', () =>
      expectAsset(
        'darwin',
        'arm64',
        [{ name: 'extension.tar.gz', browser_download_url: 'url' }],
        0,
      ));

    // 【補足】汎用アセットが複数あるとどれを選ぶべきか決められないので undefined を返す。
    it('should return undefined if multiple generic assets exist', () =>
      expectAsset('darwin', 'arm64', [
        { name: 'extension-1.tar.gz', browser_download_url: 'url1' },
        { name: 'extension-2.tar.gz', browser_download_url: 'url2' },
      ]));
  });

  // 【補足】parseGitHubRepoForReleases(): GitHub の URL / `owner/repo` 短縮形から owner と repo を取り出す処理の検証。
  // 末尾の .git だけを除去し、名前の途中の .git（GitHub Pages の owner.github.io 等）は残す。
  // SSH 形式・GitHub 以外・パスが多すぎる場合は、案内付きのエラーにする。
  describe('parseGitHubRepoForReleases', () => {
    function expectParsed(source: string, expectedRepo = 'repo'): void {
      const { owner, repo } = parseGitHubRepoForReleases(source);
      expect(owner).toBe('owner');
      expect(repo).toBe(expectedRepo);
    }

    const expectInvalid = (
      source: string,
      message = `Invalid GitHub repository source: ${source}. Expected "owner/repo" or a github repo uri.`,
    ) => expect(() => parseGitHubRepoForReleases(source)).toThrow(message);

    it('should parse owner and repo from a full GitHub URL', () =>
      expectParsed('https://github.com/owner/repo.git'));

    it('should parse owner and repo from a full GitHub UR without .git', () =>
      expectParsed('https://github.com/owner/repo'));

    it('should not strip .git from the middle of a repo name (GitHub Pages)', () =>
      expectParsed(
        'https://github.com/owner/owner.github.io',
        'owner.github.io',
      ));

    it('should only strip a trailing .git, not an embedded one', () => {
      const { repo } = parseGitHubRepoForReleases(
        'owner/my.gitignore-tools.git',
      );
      expect(repo).toBe('my.gitignore-tools');
    });

    it('should fail on a GitHub SSH URL', () =>
      expectInvalid(
        'git@github.com:owner/repo.git',
        'GitHub release-based extensions are not supported for SSH. You must use an HTTPS URI with a personal access token to download releases from private repositories. You can set your personal access token in the GITHUB_TOKEN environment variable and install the extension via SSH.',
      ));

    it('should fail on a non-GitHub URL', () =>
      expectInvalid('https://example.com/owner/repo.git'));

    // 【補足】エラーメッセージに含まれる URL の認証情報が伏せ字になること。
    it('should redact URL credentials in invalid source errors', async () => {
      const error = await caught(() =>
        parseGitHubRepoForReleases(
          'https://user:token@example.com/owner/repo.git',
        ),
      );

      expectRedacted(
        String(error),
        'https://***REDACTED***@example.com/owner/repo.git',
      );
    });

    it('should parse owner and repo from a shorthand string', () =>
      expectParsed('owner/repo'));

    it('should handle .git suffix in repo name', () =>
      expectParsed('owner/repo.git'));

    it('should throw error for invalid source format', () =>
      expectInvalid('invalid-format'));

    it('should throw error for source with too many parts', () =>
      expectInvalid('https://github.com/owner/repo/extra'));
  });

  // 【補足】extractFile(): .tar.gz / .zip を展開先ディレクトリに安全に展開する処理の検証。
  // 実際に大きなアーカイブを作り、展開途中での中断、シンボリックリンク（外へ出るもの・既存リンク経由の書き込み）の拒否、
  // 許可オプション allowContainedSymlinks 指定時の「展開先内に収まるリンク」の扱いを確認する。
  describe('extractFile', () => {
    let tempDir: string;

    // 【補足】ファイルサイズを返す（まだ存在しなければ 0）。`(error as NodeJS.ErrnoException).code` は
    // Node.js のシステムエラーが持つエラーコード（ENOENT = ファイルが存在しない）を参照するための型アサーション。
    async function getFileSize(filePath: string): Promise<number> {
      try {
        return (await fs.stat(filePath)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    }

    async function waitForFileData(filePath: string): Promise<void> {
      // Poll on a wall-clock budget (~10s, under the 15s test ceiling), not an
      // iteration count: 1_000 sub-millisecond setImmediate turns could elapse
      // while tar I/O lags on a contended runner, the source of the "Timed out
      // waiting for extracted data" flake.
      //
      // 日本語
      // 反復回数ではなく実時間の予算（約 10 秒。テストの上限 15 秒未満）でポーリングする:
      // 負荷の高いランナーで tar の I/O が遅れている間に、1 ミリ秒未満の setImmediate を 1,000 回
      // 回し切ってしまうことがあり、それが「Timed out waiting for extracted data」という不安定な失敗（flake）の原因だった。
      // 【補足】5 ms 間隔 × 2,000 回 ≒ 10 秒。展開先のファイルにデータが書かれ始めるまで待つ。
      for (let attempt = 0; attempt < 2_000; attempt += 1) {
        if ((await getFileSize(filePath)) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Timed out waiting for extracted data at ${filePath}`);
    }

    // 【補足】ファイルサイズが 3 回連続で変化しなくなるまで待ち、そのサイズを返す（中断後に書き込みが止まったことの確認用）。
    async function waitForStableFileSize(filePath: string): Promise<number> {
      let previousSize = -1;
      let stableChecks = 0;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        const size = await getFileSize(filePath);
        if (size === previousSize) {
          stableChecks += 1;
          if (stableChecks === 3) return size;
        } else {
          previousSize = size;
          stableChecks = 0;
        }
      }
      throw new Error(`Extracted data did not stop changing at ${filePath}`);
    }

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-test-'));
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    const inTemp = (name: string) => path.join(tempDir, name);

    async function makeDest(name = 'extracted'): Promise<string> {
      await fs.mkdir(inTemp(name));
      return inTemp(name);
    }

    // 【補足】展開先の内側に収まるシンボリックリンクだけを許可するオプション付きで展開する
    // （古い Git の代替経路 downloadPublicGitHubArchiveFallback() が使うモード）。
    const extractAllowingLinks = (archivePath: string, dest: string) =>
      extractFile(archivePath, dest, undefined, {
        allowContainedSymlinks: true,
      });

    // Aborts once extraction has written data; the file must stay partial.
    // 展開でデータが書き込まれ始めたら中断する。ファイルは途中までの状態のままでなければならない。
    // 【補足】手順: 1) 展開を開始 2) 出力ファイルにデータが現れるまで待つ（待ちに失敗したら中断して再 throw）
    // 3) 中断 4) 中断理由で reject されること、サイズが安定した後も完全なサイズ未満であること（途中で本当に止まったこと）を確認。
    async function expectCancelledMidway(
      archivePath: string,
      extractionDest: string,
      fullSize: number,
      reasonMessage: string,
    ): Promise<void> {
      const extractedFilePath = path.join(extractionDest, 'large.bin');
      const controller = new AbortController();
      const abortReason = new Error(reasonMessage);
      const extraction = extractFile(
        archivePath,
        extractionDest,
        controller.signal,
      );
      try {
        await waitForFileData(extractedFilePath);
      } catch (error) {
        controller.abort(error);
        await extraction.catch(() => undefined);
        throw error;
      }
      controller.abort(abortReason);
      await expect(extraction).rejects.toBe(abortReason);
      expect(await waitForStableFileSize(extractedFilePath)).toBeLessThan(
        fullSize,
      );
    }

    // 【補足】CLAUDE.md と、それを指す相対シンボリックリンク AGENTS.md を含む tar.gz を作る（展開先内に収まるリンクの例）。
    async function tarAgentsSymlink(
      stageName: string,
      archiveName: string,
    ): Promise<string> {
      const stage = inTemp(stageName);
      await fs.mkdir(stage);
      await fs.writeFile(path.join(stage, 'CLAUDE.md'), '# guide\n');
      await fs.symlink('CLAUDE.md', path.join(stage, 'AGENTS.md'));
      const archivePath = inTemp(archiveName);
      await tgz(archivePath, stage, ['CLAUDE.md', 'AGENTS.md']);
      return archivePath;
    }

    // 【補足】.tar.gz の基本的な展開。
    it('should extract a .tar.gz file', async () => {
      const archivePath = inTemp('test.tar.gz');
      const extractionDest = await makeDest();
      await fs.writeFile(inTemp('test.txt'), 'hello tar');
      await tgz(archivePath, tempDir, ['test.txt']);

      await extractFile(archivePath, extractionDest);

      expect(
        await fs.readFile(path.join(extractionDest, 'test.txt'), 'utf-8'),
      ).toBe('hello tar');
    });

    // 【補足】展開前のリンク検査（assertTarArchiveLinksAreSafe）中でも、中断すれば中断理由で reject されること。
    // setImmediate で検査開始直後に中断している。
    it('should cancel while scanning a tar archive', async () => {
      const archivePath = inTemp('scan-cancel.tar.gz');
      await fs.writeFile(inTemp('large.bin'), randomBytes(16 * 1024 * 1024));
      await tgz(archivePath, tempDir, ['large.bin']);

      const controller = new AbortController();
      const abortReason = new Error('cancel tar scan');
      const scan = assertTarArchiveLinksAreSafe(archivePath, controller.signal);
      setImmediate(() => controller.abort(abortReason));
      await expect(scan).rejects.toBe(abortReason);
    });

    // 【補足】32 MiB のランダムデータ（圧縮が効かず展開に時間がかかる）を含む tar.gz の展開を途中で中断できること。
    it('should cancel while extracting a tar archive', async () => {
      const archivePath = inTemp('extract-cancel.tar.gz');
      const content = randomBytes(32 * 1024 * 1024);
      const extractionDest = await makeDest();
      await fs.writeFile(inTemp('large.bin'), content);
      await tgz(archivePath, tempDir, ['large.bin']);

      await expectCancelledMidway(
        archivePath,
        extractionDest,
        content.length,
        'cancel tar extraction',
      );
    });

    // 【補足】既定では tar 内のシンボリックリンクを拒否し、展開先にリンクが作られていないこと。
    it.skipIf(process.platform === 'win32')(
      'should reject symlink entries in tar archives',
      async () => {
        const archivePath = inTemp('symlink.tar.gz');
        const extractionDest = await makeDest();
        const sourceDir = await makeDest('source');
        const outsideDir = await makeDest('outside');
        await fs.symlink(outsideDir, path.join(sourceDir, 'escape-link'));
        await tgz(archivePath, sourceDir, ['escape-link']);

        await expect(extractFile(archivePath, extractionDest)).rejects.toThrow(
          'Tar archive contains unsupported link entry: escape-link',
        );
        await expect(
          fs.lstat(path.join(extractionDest, 'escape-link')),
        ).rejects.toThrow();
      },
    );

    // 【補足】.zip の基本的な展開。
    it('should extract a .zip file', async () => {
      const archivePath = inTemp('test.zip');
      const extractionDest = await makeDest();
      const dummyFilePath = inTemp('test.txt');
      await fs.writeFile(dummyFilePath, 'hello zip');
      await writeArchive(archivePath, (archive) =>
        archive.file(dummyFilePath, { name: 'test.txt' }),
      );

      await extractFile(archivePath, extractionDest);

      expect(
        await fs.readFile(path.join(extractionDest, 'test.txt'), 'utf-8'),
      ).toBe('hello zip');
    });

    // 【補足】64 MiB の ZIP の展開も途中で中断できること。
    it('should cancel while extracting a zip archive', async () => {
      const archivePath = inTemp('extract-cancel.zip');
      const content = Buffer.alloc(64 * 1024 * 1024, 0x61);
      const extractionDest = await makeDest();
      await writeArchive(archivePath, (archive) =>
        archive.append(content, { name: 'large.bin' }),
      );

      await expectCancelledMidway(
        archivePath,
        extractionDest,
        content.length,
        'cancel zip extraction',
      );
    });

    // 【補足】ZIP 内のシンボリックリンクのエントリも拒否すること。
    it('should reject symlink entries in zip archives', async () => {
      const archivePath = inTemp('symlink.zip');
      const extractionDest = await makeDest();
      await writeArchive(archivePath, (archive) =>
        archive.symlink('escape-link', '/tmp/outside-target'),
      );

      await expect(extractFile(archivePath, extractionDest)).rejects.toThrow(
        'Zip archive contains unsupported symbolic link entry: escape-link',
      );
      await expect(
        fs.lstat(path.join(extractionDest, 'escape-link')),
      ).rejects.toThrow();
    });

    // 【補足】展開先に既に存在するシンボリックリンク（escape → 外部ディレクトリ）を経由して書き込もうとする
    // ZIP エントリ（escape/file.txt）を拒否し、外部にファイルが作られないこと（リンク経由の書き込み攻撃の防止）。
    it.skipIf(process.platform === 'win32')(
      'should reject zip extraction through an existing symlink',
      async () => {
        const archivePath = inTemp('existing-symlink.zip');
        const extractionDest = await makeDest();
        const outsideDir = await makeDest('outside');
        await fs.symlink(outsideDir, path.join(extractionDest, 'escape'));
        await writeArchive(archivePath, (archive) =>
          archive.append('outside write', { name: 'escape/file.txt' }),
        );

        await expect(extractFile(archivePath, extractionDest)).rejects.toThrow(
          'Refusing to extract through non-directory path',
        );
        await expect(
          fs.lstat(path.join(outsideDir, 'file.txt')),
        ).rejects.toThrow();
      },
    );

    // Issue #9724: the older-Git fallback installs public repositories that
    // carry in-repo symlinks. Containment is asserted here through the real
    // extraction path, not inferred from the tar library's own behaviour.
    // Issue #9724: 古い Git 向けの代替経路は、リポジトリ内にシンボリックリンクを持つ公開リポジトリをインストールする。
    // 封じ込め（リンクが展開先内に収まること）は、tar ライブラリ自体の挙動から推測するのではなく、
    // 実際の展開経路を通してここで検証する。
    it.skipIf(process.platform === 'win32')(
      'extracts a tar.gz carrying a contained symlink when allowed',
      async () => {
        const extractionDest = await makeDest('extracted-contained');
        const archivePath = await tarAgentsSymlink(
          'superpowers-stage',
          'contained.tar.gz',
        );

        await extractAllowingLinks(archivePath, extractionDest);

        const link = await fs.lstat(path.join(extractionDest, 'AGENTS.md'));
        expect(link.isSymbolicLink()).toBe(true);
        expect(await fs.readlink(path.join(extractionDest, 'AGENTS.md'))).toBe(
          'CLAUDE.md',
        );
      },
    );

    // 【補足】展開先の同名パスに既にディレクトリがありリンクを作れない場合は、黙って飛ばさずに失敗すること。
    it.skipIf(process.platform === 'win32')(
      'fails when a contained symlink cannot be extracted',
      async () => {
        const extractionDest = inTemp('strict-symlink-dest');
        await fs.mkdir(path.join(extractionDest, 'AGENTS.md'), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(extractionDest, 'AGENTS.md', 'blocking-file'),
          'block replacement\n',
        );
        const archivePath = await tarAgentsSymlink(
          'strict-symlink-stage',
          'strict-symlink.tar.gz',
        );

        await expect(
          extractAllowingLinks(archivePath, extractionDest),
        ).rejects.toThrow();
      },
    );

    // 【補足】リンク許可モードでも、展開先の外を指すリンクは拒否し、展開先には何も書かず、外部のファイル（canary）も無傷であること。
    it.skipIf(process.platform === 'win32')(
      'refuses a tar.gz whose symlink escapes the destination, writing nothing',
      async () => {
        const stage = await makeDest('escape-stage');
        const extractionDest = await makeDest('extracted-escape');
        const outsideDir = await makeDest('outside-escape');
        await fs.writeFile(path.join(outsideDir, 'canary.txt'), 'ORIGINAL\n');
        await fs.symlink('../outside-escape', path.join(stage, 'escape'));
        const archivePath = inTemp('escape.tar.gz');
        await tgz(archivePath, stage, ['escape']);

        await expect(
          extractAllowingLinks(archivePath, extractionDest),
        ).rejects.toThrow('unsupported link entry');
        // The escaping link is refused before extraction begins, so the
        // destination stays empty and the file outside it is untouched.
        // 外へ出るリンクは展開開始前に拒否されるので、展開先は空のままで、その外のファイルも無傷である。
        expect(await fs.readdir(extractionDest)).toEqual([]);
        expect(
          await fs.readFile(path.join(outsideDir, 'canary.txt'), 'utf8'),
        ).toBe('ORIGINAL\n');
      },
    );

    // 【補足】先に作られたシンボリックリンク（alias → target）の「下」に書き込む後続エントリ（alias/child）があれば、
    // リンクを辿った書き込みになりうるため、展開開始前に拒否して何も書かないこと。
    it.skipIf(process.platform === 'win32')(
      'rejects a later entry beneath an earlier symlink before extraction',
      async () => {
        const archivePath = inTemp('symlink-descendant.tar.gz');
        const extractionDest = await makeDest('symlink-descendant-dest');
        await writeArchive(
          archivePath,
          (archive) => {
            archive.append('target', { name: 'target' });
            archive.symlink('alias', 'target');
            archive.append('must not be written', { name: 'alias/child' });
          },
          'tar',
          { gzip: true },
        );

        await expect(
          extractAllowingLinks(archivePath, extractionDest),
        ).rejects.toThrow('unsupported link entry');
        expect(await fs.readdir(extractionDest)).toEqual([]);
      },
    );

    // 【補足】.zip / .tar.gz 以外の拡張子は展開を拒否すること。
    it('should throw an error for unsupported file types', async () => {
      const unsupportedFilePath = inTemp('test.txt');
      await fs.writeFile(unsupportedFilePath, 'some content');
      const extractionDest = await makeDest();

      await expect(
        extractFile(unsupportedFilePath, extractionDest),
      ).rejects.toThrow('Unsupported file extension for extraction:');
    });
  });
});
