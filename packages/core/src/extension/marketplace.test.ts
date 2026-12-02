/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseInstallSource,
  loadMarketplaceConfigFromSource,
} from './marketplace.js';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { promises as dns } from 'node:dns';

// 【補足】このファイルの役割: marketplace.ts の parseInstallSource()（インストール元文字列を解析して
// type: local / git / npm / archive-url と pluginName を決める関数）と loadMarketplaceConfigFromSource()
// （Claude 形式の marketplace.json を取得する関数）の単体テスト。
// 本番では packages/cli/src/commands/extensions/install.ts、packages/cli/src/ui/commands/extensionsCommand.ts、
// extensionManager.ts などから呼ばれ、ユーザーが入力した `owner/repo:plugin` 等の解釈を決める。
// ファイルシステム（fs.stat / readFile）と HTTP(S) 通信は vi.mock で差し替え、ネットワークやディスクに依存しない。
// 【補足】vi.mock() は vitest によってファイル先頭に巻き上げ（hoist）られ、import より先に実行される。

// Mock dependencies
// 依存モジュールをモックする
// 【補足】fs.stat はローカルパスの存在判定、fs.promises.readFile はローカルの marketplace.json 読み込み、
// http.get / https.get はリモートの marketplace.json 取得に使われる。各テストで戻り値を設定する。
vi.mock('node:fs/promises', () => ({
  stat: vi.fn(),
}));

vi.mock('node:fs', () => ({
  promises: {
    readFile: vi.fn(),
  },
}));

vi.mock('node:http', () => ({
  get: vi.fn(),
}));

vi.mock('node:https', () => ({
  get: vi.fn(),
}));

vi.mock('./github.js', async (importOriginal) => {
  // Real pure URL predicates (isSupportedArchiveUrl / isArchiveShapedUrl):
  // they do no I/O, so there is nothing to isolate and the suite that owns
  // the new policy asserts against the actual classifier, not a copy.
  //
  // 日本語
  // 純粋な URL 判定関数（isSupportedArchiveUrl / isArchiveShapedUrl）は本物を使う:
  // I/O を行わないので分離すべきものが無く、新しいポリシーを担うこのテストスイートは
  // 判定ロジックのコピーではなく実際の分類器に対して検証する。
  // 【補足】importOriginal() で実モジュールを読み込み、スプレッド `...actual` で全エクスポートを引き継いだうえで
  // parseGitHubRepoForReleases だけを簡易な正規表現実装に差し替える（部分モック）。
  const actual = await importOriginal<typeof import('./github.js')>();
  return {
    ...actual,
    parseGitHubRepoForReleases: vi.fn((url: string) => {
      const match = url.match(/github\.com\/([^/]+)\/([^/]+)/);
      if (match) {
        return { owner: match[1], repo: match[2] };
      }
      throw new Error('Not a GitHub URL');
    }),
  };
});

// 【補足】http.get と https.get のどちらの型も受け付けるユニオン型（`|`）。`typeof 値` で関数の型を取り出している。
type Get = typeof http.get | typeof https.get;

/**
 * Makes `get` hand a fresh `makeRes()` to the response callback synchronously
 * and return a stub request whose `destroy` is `destroy`.
 *
 * 日本語
 * `get` が呼ばれたら新しい `makeRes()` を同期的にレスポンスコールバックへ渡し、
 * `destroy` を持つスタブのリクエストを返すようにする。
 * 【補足】本物の http.get はコールバックを非同期に呼ぶが、ここでは単純化のため同期で呼ぶ。
 * destroy を差し替え可能にしているのは、タイムアウトやサイズ超過時にリクエストが中断されたかを検証するため。
 */
function mockGet(get: Get, makeRes: () => object, destroy = vi.fn()) {
  vi.mocked(get as typeof http.get).mockImplementation(
    (_url, _options, callback) => {
      if (typeof callback === 'function') {
        callback(makeRes() as never);
      }
      return { on: vi.fn(), setTimeout: vi.fn(), destroy } as never;
    },
  );
}

/** A 200 response that emits `body` as JSON; `resume: false` omits it. （`body` を JSON として送出するステータス 200 のレスポンス。`resume: false` なら resume メソッドを持たせない） */
// 【補足】on('data') と on('end') の登録時に即座にハンドラーを呼び、ストリームの受信を模擬する。
const jsonRes =
  (body: unknown, { resume = true } = {}) =>
  () => ({
    statusCode: 200,
    ...(resume ? { resume: vi.fn() } : {}),
    on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
      if (event === 'data') {
        handler(Buffer.from(JSON.stringify(body)));
      }
      if (event === 'end') {
        handler();
      }
    }),
  });

// 【補足】最小限の marketplace.json の内容（名前・所有者・プラグイン 1 件）を作るヘルパー。
const marketplace = (name: string, owner = 'Owner', plugin = 'p1') => ({
  name,
  owner: { name: owner },
  plugins: [{ name: plugin }],
});

/** `fs.stat` fails once, so the source is not a local path. （`fs.stat` を 1 回だけ失敗させ、ソースがローカルパスではない状態にする） */
const statMissing = () =>
  vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

/**
 * Parses `input` with `fs.stat` reporting an existing local path (`local`) or
 * none, and checks each listed field; a key set to undefined asserts absence.
 *
 * 日本語
 * `fs.stat` がローカルパスの存在（`local`）または不在を報告する状態で `input` を解析し、
 * 列挙されたフィールドを検証する。値が undefined のキーは「存在しないこと」を検証する。
 * 【補足】`key in expected` で「キーが指定されたか」を判定しているため、`pluginName: undefined` と書くと
 * 「pluginName が設定されないこと」の検証になり、キー自体を省くと検証しない。
 */
async function expectParsed(
  input: string,
  expected: { source?: string; type?: string; pluginName?: string },
  local = false,
) {
  if (local) {
    vi.mocked(fs.stat).mockResolvedValueOnce({} as never);
  } else {
    statMissing();
  }
  const result = await parseInstallSource(input);
  for (const key of ['source', 'type', 'pluginName'] as const) {
    if (key in expected) {
      expect(result[key]).toBe(expected[key]);
    }
  }
  return result;
}

// 【補足】parseInstallSource() の入力形式ごとの解釈を網羅的に検証する。
describe('parseInstallSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: HTTPS requests fail (no marketplace config)
    // 既定: HTTPS リクエストは失敗する（マーケットプレイス設定が存在しない）
    // 【補足】git 型と判定されたソースは marketplace.json の有無を取得しに行くため、既定では 404 を返して
    // 「マーケットプレイスではない普通のリポジトリ」として扱わせる。
    const notFound = () => ({ statusCode: 404, resume: vi.fn(), on: vi.fn() });
    mockGet(https.get, notFound);
    mockGet(http.get, notFound);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】GitHub の短縮記法 `owner/repo[:plugin]` が https://github.com/owner/repo の git ソースに展開されること。
  describe('owner/repo format parsing', () => {
    it('should parse owner/repo format without plugin name', () =>
      expectParsed('owner/repo', {
        source: 'https://github.com/owner/repo',
        type: 'git',
        pluginName: undefined,
      }));

    it('should parse owner/repo format with plugin name', () =>
      expectParsed('owner/repo:my-plugin', {
        source: 'https://github.com/owner/repo',
        type: 'git',
        pluginName: 'my-plugin',
      }));

    it('should handle owner/repo with dashes and underscores', () =>
      expectParsed('my-org/my_repo:plugin-name', {
        source: 'https://github.com/my-org/my_repo',
        pluginName: 'plugin-name',
      }));
  });

  // 【補足】HTTPS URL の解析。末尾の `:plugin` の切り出し、ポート番号との区別、大文字スキーム、
  // アーカイブ URL（.tar.gz / .zip）の archive-url 判定、http のアーカイブ URL の拒否などを検証する。
  describe('HTTPS URL parsing', () => {
    it('should parse HTTPS GitHub URL without plugin name', () =>
      expectParsed('https://github.com/owner/repo', {
        source: 'https://github.com/owner/repo',
        type: 'git',
        pluginName: undefined,
      }));

    it('should parse HTTPS GitHub URL with plugin name', () =>
      expectParsed('https://github.com/owner/repo:my-plugin', {
        source: 'https://github.com/owner/repo',
        type: 'git',
        pluginName: 'my-plugin',
      }));

    // 【補足】`:8080` はホスト部のポート番号であり、プラグイン名の区切りとして誤解釈しないこと。
    it('should not treat port number as plugin name', () =>
      expectParsed('https://example.com:8080/repo', {
        source: 'https://example.com:8080/repo',
        pluginName: undefined,
      }));

    // The uppercase scheme must be recognized as a URL, so the colon in the
    // scheme is not mistaken for a pluginName separator.
    // 大文字のスキームも URL として認識されなければならない。そうでないと、
    // スキームのコロンが pluginName の区切りと誤解釈されてしまう。
    it('should parse an uppercase HTTPS URL scheme as a git source', () =>
      expectParsed('HTTPS://github.com/owner/repo:my-plugin', {
        source: 'HTTPS://github.com/owner/repo',
        type: 'git',
        pluginName: 'my-plugin',
      }));

    // 【補足】https のアーカイブ URL は git clone ではなくアーカイブのダウンロード（archive-url）として扱われること。
    it('should parse supported archive URLs as archive-url installs', () =>
      expectParsed('https://example.com/releases/extension.tar.gz', {
        source: 'https://example.com/releases/extension.tar.gz',
        type: 'archive-url',
        pluginName: undefined,
      }));

    it('should parse supported archive URLs with plugin name', () =>
      expectParsed('https://example.com/releases/extension.zip:my-plugin', {
        source: 'https://example.com/releases/extension.zip',
        type: 'archive-url',
        pluginName: 'my-plugin',
      }));

    // 【補足】以下 4 件: 暗号化されていない http でアーカイブをダウンロードすると改ざんされうるため拒否する。
    // クエリ文字列・大文字スキーム・フラグメントで拡張子判定をすり抜けられないことも確認する。
    it('should reject http archive URLs with an actionable error', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      await expect(
        parseInstallSource('http://example.com/releases/extension.zip'),
      ).rejects.toThrow('Archive URLs must use https://');
    });

    it('should reject http archive URLs even when a query string hides the extension', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      await expect(
        parseInstallSource('http://example.com/releases/extension.zip?token=1'),
      ).rejects.toThrow('Archive URLs must use https://');
    });

    it('should reject an uppercase HTTP scheme with an archive extension', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      await expect(
        parseInstallSource('HTTP://example.com/releases/extension.tar.gz'),
      ).rejects.toThrow('Archive URLs must use https://');
    });

    it('should reject http archive URLs when a fragment follows the extension', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      await expect(
        parseInstallSource('http://example.com/releases/extension.zip#v1'),
      ).rejects.toThrow('Archive URLs must use https://');
    });

    // 【補足】拒否時のエラーメッセージに含まれる URL の認証情報が伏せ字（***REDACTED***）になること。
    it('should redact credentials in the https-required error', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      await expect(
        parseInstallSource(
          'http://user:ghp_s3cr3t@example.com/releases/extension.zip',
        ),
      ).rejects.toThrow(
        'http://***REDACTED***@example.com/releases/extension.zip',
      );
    });
  });

  // 【補足】http URL のうちアーカイブでないものは従来どおり git ソースとして扱う、という境界の検証。
  describe('HTTP URL parsing', () => {
    it('should still parse plain http git URLs as git installs', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      const result = await parseInstallSource('http://example.com:8080/repo');

      expect(result.source).toBe('http://example.com:8080/repo');
      expect(result.type).toBe('git');
      expect(result.pluginName).toBeUndefined();
    });

    it('should keep non-http git transports with archive-shaped paths installable', async () => {
      // isArchiveShapedUrl is scheme-agnostic, so an sso:// URL whose
      // pathname ends in an archive extension is archive-shaped — but the
      // insecure-scheme rejection narrows to http:// only, because isGitUrl
      // admits other non-https transports that may legitimately serve git
      // repositories with such names. This case discriminates on that
      // conjunct: deleting the startsWith('http://') guard turns it red.
      //
      // 日本語
      // isArchiveShapedUrl はスキームを問わないので、パス名がアーカイブ拡張子で終わる sso:// URL は
      // 「アーカイブ形」と判定される。しかし安全でないスキームの拒否は http:// のみに絞っている。
      // isGitUrl は https 以外の他のトランスポートも受け付けており、それらはそのような名前の
      // git リポジトリを正当に提供している可能性があるからだ。このケースはその条件（AND の片方）を
      // 区別するためのもので、startsWith('http://') のガードを削除するとこのテストが失敗する。
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      const result = await parseInstallSource('sso://git.corp/team/tools.zip');

      expect(result.source).toBe('sso://git.corp/team/tools.zip');
      expect(result.type).toBe('git');
      expect(result.pluginName).toBeUndefined();
    });

    // 【補足】空白を含むなど URL として解析できない http 文字列でも、new URL() の例外（Invalid URL）を
    // 投げずに git ソースとして扱う（後続の git 側で適切にエラーにさせる）こと。
    it('should keep unparseable http URLs on the git path instead of throwing Invalid URL', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      const result = await parseInstallSource('http://exa mple.com/plugin.zip');

      expect(result.type).toBe('git');
      expect(result.source).toBe('http://exa mple.com/plugin.zip');
    });

    it('should mention the git-remote reading for http URLs that end in an archive extension', async () => {
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));

      // Only the git@/SSH remote (or a local clone into a non-archive-named
      // directory) actually reaches the git path — an https:// URL with an
      // archive pathname is classified as an archive download first — so the
      // message must not recommend it. The assertion pins the message
      // end-to-end (^…$): appends (M10), mid-message insertions and any
      // rewording that re-adds an https:// recommendation all go red here.
      //
      // 日本語
      // 実際に git の経路に到達するのは git@/SSH リモート（またはアーカイブ名でないディレクトリへの
      // ローカル clone）だけである。アーカイブのパス名を持つ https:// URL は先にアーカイブのダウンロードとして
      // 分類されるため、メッセージでそれを勧めてはならない。このアサーションはメッセージを先頭から末尾まで
      // （^…$）固定している。末尾への追記（M10）、途中への挿入、https:// の推奨を再び加えるような
      // 言い換えは、いずれもここで失敗する。
      // 【補足】「M10」は過去のレビュー指摘番号と思われる【推測】。
      await expect(
        parseInstallSource('http://example.com:8080/team/tools.zip'),
      ).rejects.toThrow(
        /^Archive URLs must use https:\/\/ \(got [^)]*\)\. Re-download the archive from an HTTPS URL — or, if this is a Git repository whose name ends in an archive extension, use its git@\/SSH remote, or clone it into a directory whose name does not end in \.zip or \.tar\.gz and install from that local path\.$/,
      );
    });
  });

  // 【補足】SSH 形式 `git@host:owner/repo.git[:plugin]` の解析。ホストの後のコロンを区切りと誤解しないこと。
  describe('git@ URL parsing', () => {
    it('should parse git@ URL without plugin name', () =>
      expectParsed('git@github.com:owner/repo.git', {
        source: 'git@github.com:owner/repo.git',
        type: 'git',
        pluginName: undefined,
      }));

    it('should parse git@ URL with plugin name', () =>
      expectParsed('git@github.com:owner/repo.git:my-plugin', {
        source: 'git@github.com:owner/repo.git',
        type: 'git',
        pluginName: 'my-plugin',
      }));
  });

  // 【補足】ローカルパスの解析。fs.stat が成功（存在する）ならローカルとみなし、入力文字列をそのまま source にする。
  describe('local path parsing', () => {
    const local = (source: string) =>
      expectParsed(
        source,
        { source, type: 'local', pluginName: undefined },
        true,
      );

    it('should parse relative path with ../ correctly', () =>
      local('../claude-code'));

    it('should parse relative path with ./../ correctly', () =>
      local('./../claude-code'));

    it('should parse relative path with ./ correctly', () =>
      local('./my-extension'));

    it('should parse local path without plugin name', () =>
      local('/path/to/extension'));

    it('should parse local path with plugin name', () =>
      expectParsed(
        '/path/to/extension:my-plugin',
        {
          source: '/path/to/extension',
          type: 'local',
          pluginName: 'my-plugin',
        },
        true,
      ));

    // stat fails (path doesn't exist), so this falls through to the owner/repo
    // check and converts to a GitHub URL.
    // stat が失敗する（パスが存在しない）ので owner/repo の判定に進み、GitHub の URL に変換される。
    // 【補足】【注意: 実装との差異】テスト名は「エラーを投げる」だが、実際にはエラーにならず git ソースとして解析されることを検証している。
    it('should throw error for non-existent path that looks like owner/repo', () =>
      expectParsed('some-org/some-repo', {
        source: 'https://github.com/some-org/some-repo',
        type: 'git',
      }));

    // 【補足】ローカルにも存在せず、どの形式（owner/repo, URL, npm 名など）にも当てはまらない場合は
    // 'Install source not found' で失敗すること。
    it('should throw error for non-existent path that is not valid format', async () => {
      statMissing();

      await expect(parseInstallSource('invalid package name')).rejects.toThrow(
        'Install source not found: invalid package name',
      );
    });

    // The colon after C should not be treated as plugin separator.
    // C の後のコロンをプラグイン名の区切りとして扱ってはならない。
    it('should handle Windows drive letter correctly', () =>
      local('C:\\path\\to\\extension'));
  });

  // 【補足】スコープ無しの npm パッケージ名（バージョン・タグ指定付きを含む）が npm 型と判定されること。
  // ただし同名のローカルパスが存在する場合はローカルが優先される。
  describe('unscoped npm package parsing', () => {
    it.each([
      'some-package',
      'some-package@1.2.0',
      'some-package@latest',
      'some-package@beta',
    ])('parses %s', async (source) => {
      await expectParsed(source, { source, type: 'npm' });
    });
    it('preserves plugin selectors', () =>
      expectParsed('some-package:my-plugin', {
        source: 'some-package',
        type: 'npm',
        pluginName: 'my-plugin',
      }));
    it('keeps an existing bare local path local', () =>
      expectParsed(
        'some-package',
        { source: 'some-package', type: 'local' },
        true,
      ));
  });

  // 【補足】スコープ付き npm パッケージ（`@scope/name[@version][:plugin]`）の解析。
  // 先頭の `@` やバージョン指定の `@` をプラグイン区切りや git@ と混同しないこと。
  describe('scoped npm package parsing', () => {
    it('should parse scoped npm package without version', () =>
      expectParsed('@ali/openclaw-tmcp-dingtalk', {
        source: '@ali/openclaw-tmcp-dingtalk',
        type: 'npm',
        pluginName: undefined,
      }));

    it('should parse scoped npm package with version', () =>
      expectParsed('@ali/openclaw-tmcp-dingtalk@1.2.0', {
        source: '@ali/openclaw-tmcp-dingtalk@1.2.0',
        type: 'npm',
      }));

    it('should parse scoped npm package with latest tag', () =>
      expectParsed('@scope/my-extension@latest', {
        source: '@scope/my-extension@latest',
        type: 'npm',
      }));

    it('should parse scoped npm package with plugin name', () =>
      expectParsed('@ali/openclaw-tmcp-dingtalk:my-plugin', {
        source: '@ali/openclaw-tmcp-dingtalk',
        type: 'npm',
        pluginName: 'my-plugin',
      }));
  });

  // 【補足】git ソースのリポジトリに marketplace.json がある場合、Claude 形式のマーケットプレイスとして検出し
  // originSource を 'Claude'、marketplaceConfig に取得内容を設定すること。
  describe('marketplace config detection', () => {
    it('should detect marketplace type when config exists', async () => {
      statMissing();
      const mockMarketplaceConfig = marketplace(
        'test-marketplace',
        'Test Owner',
        'plugin1',
      );
      // Mock successful API response
      // API が成功レスポンスを返すようにモックする
      mockGet(https.get, jsonRes(mockMarketplaceConfig, { resume: false }));

      const result = await parseInstallSource('owner/repo');

      expect(result.originSource).toBe('Claude');
      expect(result.marketplaceConfig).toEqual(mockMarketplaceConfig);
    });

    it('should remain git type when marketplace config not found', async () => {
      // HTTPS returns 404 (default mock behavior)
      // HTTPS は 404 を返す（既定のモック動作）
      const result = await expectParsed('owner/repo', { type: 'git' });

      expect(result.marketplaceConfig).toBeUndefined();
    });
  });

  // 【補足】loadMarketplaceConfigFromSource() の取得経路（http/https の使い分け、SSH や大文字 URL からの解決）と、
  // 取得処理 fetchUrl の安全装置（サイズ上限・全体のタイムアウト・DNS 待ちのタイムアウト）を検証する。
  describe('loadMarketplaceConfigFromSource', () => {
    /** Serves marketplace `name` as JSON over `get`, then loads `source`. （`get` 経由でマーケットプレイス `name` を JSON として返すようにし、`source` を読み込む） */
    async function expectServedLoad(get: Get, name: string, source: string) {
      statMissing();
      const cfg = marketplace(name);
      mockGet(get, jsonRes(cfg));

      const result = await loadMarketplaceConfigFromSource(source);

      expect(result).toEqual(cfg);
    }

    // 【補足】http:// の JSON URL は https ではなく http クライアントで取得し、User-Agent ヘッダーと
    // 中断シグナル（AbortSignal）が渡されること。
    it('fetches direct HTTP marketplace JSON with the HTTP client', async () => {
      await expectServedLoad(
        http.get,
        'http-marketplace',
        'http://example.com/marketplace.json',
      );
      expect(http.get).toHaveBeenCalledWith(
        'http://example.com/marketplace.json',
        {
          headers: { 'User-Agent': 'qwen-code' },
          signal: expect.any(AbortSignal),
        },
        expect.any(Function),
      );
      expect(https.get).not.toHaveBeenCalled();
    });

    // 【補足】SSH 形式や大文字スキームの GitHub URL からも、GitHub 上の marketplace.json を https で取得できること。
    it('resolves a marketplace from a git@ SSH source', () =>
      expectServedLoad(
        https.get,
        'ssh-marketplace',
        'git@github.com:owner/repo.git',
      ));

    it('resolves a marketplace from an uppercase HTTPS GitHub source', () =>
      expectServedLoad(
        https.get,
        'uppercase-url-marketplace',
        'HTTPS://github.com/owner/repo',
      ));

    it('resolves a direct JSON marketplace from an uppercase HTTPS source', () =>
      expectServedLoad(
        https.get,
        'uppercase-direct-marketplace',
        'HTTPS://example.com/marketplace.json',
      ));

    // 【補足】大文字の HTTP:// でもスキームを正しく判定し、https クライアントで取得しようとしないこと。
    it('resolves a direct JSON marketplace from an uppercase HTTP source', async () => {
      await expectServedLoad(
        http.get,
        'uppercase-http-marketplace',
        'HTTP://example.com/marketplace.json',
      );
      expect(https.get).not.toHaveBeenCalledWith(
        'HTTP://example.com/marketplace.json',
        expect.anything(),
        expect.anything(),
      );
    });

    // A non-GitHub https URL reaches fetchUrl via a single direct-JSON fetch,
    // so these exercise the fetchUrl security guards in isolation.
    // GitHub 以外の https URL は 1 回の JSON 直接取得で fetchUrl に到達するので、
    // 以下のテストは fetchUrl の安全装置を単独で検証できる。
    // 【補足】レスポンス本体がサイズ上限を超えたら、リクエストを destroy() で中断して null を返すこと（巨大応答によるメモリ枯渇の防止）。
    it('aborts and returns null when the response body exceeds the size cap', async () => {
      vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));
      const destroy = vi.fn();
      vi.mocked(https.get).mockImplementation((_url, _options, callback) => {
        const handlers: Record<string, (chunk?: Buffer) => void> = {};
        const res = {
          statusCode: 200,
          resume: vi.fn(),
          on: vi.fn((event: string, handler: (chunk?: Buffer) => void) => {
            handlers[event] = handler;
          }),
        };
        if (typeof callback === 'function') callback(res as never);
        // Emit one chunk past the 10 MB cap AFTER `req` is assigned in fetchUrl
        // (the real `https.get` invokes the response callback asynchronously);
        // 'end' never fires, so the guard must abort mid-stream.
        // fetchUrl 内で `req` が代入された「後」に、10 MB の上限を超えるチャンクを 1 つ送出する
        // （本物の `https.get` はレスポンスコールバックを非同期に呼ぶため）。
        // 'end' は発火しないので、安全装置はストリームの途中で中断しなければならない。
        // 【補足】process.nextTick() は現在の処理が終わった直後（他の I/O より前）にコールバックを実行する Node.js の仕組み。
        process.nextTick(() =>
          handlers['data']?.(Buffer.alloc(11 * 1024 * 1024)),
        );
        return { on: vi.fn(), setTimeout: vi.fn(), destroy } as never;
      });

      const result = await loadMarketplaceConfigFromSource(
        'https://example.com/marketplace.json',
      );
      expect(result).toBeNull();
      expect(destroy).toHaveBeenCalled();
    });

    // 【補足】vi.useFakeTimers() で時間を仮想化し、advanceTimersByTimeAsync() で 10 秒を一気に進めて、
    // 少しずつしか送ってこない/止まったサーバーでも全体の期限で打ち切られることを確認する。
    // try/finally で必ず実時間のタイマーに戻し、他のテストに影響させない。
    it('aborts and returns null when the wall-clock deadline elapses', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));
        const destroy = vi.fn();
        // A stalled/trickling server: connects with 200 but never emits 'data'
        // or 'end'. The socket-idle req.setTimeout (mocked no-op) would never
        // fire, so only the absolute wall-clock deadline can resolve it.
        // 停止した/少しずつ送ってくるサーバー: 200 で接続するが 'data' も 'end' も送出しない。
        // ソケットのアイドル検出 req.setTimeout（モックで何もしない）は決して発火しないので、
        // 絶対的な実時間の期限だけがこれを決着させられる。
        mockGet(
          https.get,
          () => ({ statusCode: 200, resume: vi.fn(), on: vi.fn() }),
          destroy,
        );

        const promise = loadMarketplaceConfigFromSource(
          'https://example.com/marketplace.json',
        );
        // MARKETPLACE_FETCH_TIMEOUT_MS is 10s; advance just past it.
        // MARKETPLACE_FETCH_TIMEOUT_MS は 10 秒なので、それを少し過ぎるまで時間を進める。
        await vi.advanceTimersByTimeAsync(10_000 + 50);
        await expect(promise).resolves.toBeNull();
        expect(destroy).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】'public' ネットワークポリシーでは接続前に DNS 解決（SSRF 検査）を行う。その DNS が期限内に終わらない場合、
    // 期限切れで null を返し、HTTP リクエスト自体を開始しないこと（期限後に遅れて接続しない）を確認する。
    it('does not start a request when DNS outlives the deadline', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));
        vi.spyOn(dns, 'lookup').mockImplementation(
          () => new Promise(() => undefined),
        );

        const promise = loadMarketplaceConfigFromSource(
          'https://packages.example/marketplace.json',
          'public',
        );
        await vi.advanceTimersByTimeAsync(10_000);

        await expect(promise).resolves.toBeNull();
        expect(https.get).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】parseInstallSource() に cwd（呼び出し側が固定した基準ディレクトリ）を渡した場合の挙動。
  // qwen serve のように、プロセスのカレントディレクトリではなくワークスペースを基準に相対パスを解決したい場面向け。
  describe('explicit local cwd', () => {
    // 【補足】リモートを表す構文（https URL, git@ SSH, npm スコープ名）は、cwd 配下に同名のファイルが
    // 有り得るとしてもファイルシステム上の候補に置き換えず、そのままリモートとして解釈すること。
    // また marketplace.json の取得のための HTTP 通信も行わないこと。
    it.each([
      [
        'https://owned.invalid/repo.git:chosen',
        'https://owned.invalid/repo.git',
        'git',
        'chosen',
      ],
      [
        'git@owned.invalid:owner/repo.git:chosen',
        'git@owned.invalid:owner/repo.git',
        'git',
        'chosen',
      ],
      ['@owned/package', '@owned/package', 'npm', undefined],
    ] as const)(
      'does not replace remote syntax %s with a resolved filesystem candidate',
      async (input, source, type, pluginName) => {
        vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));
        const parsed = await parseInstallSource(input, {
          cwd: path.resolve('/owned-captured'),
        });
        expect(parsed).toMatchObject({ source, type });
        expect(parsed.pluginName).toBe(pluginName);
        expect(http.get).not.toHaveBeenCalled();
        expect(https.get).not.toHaveBeenCalled();
      },
    );

    // 【補足】相対パス `./market` は cwd を基準に解決され、存在確認（stat）・source の値・marketplace.json の
    // 読み込みのすべてが同じ解決済みパスで行われることを確認する（確認と使用で別のパスを見る不整合の防止）。
    it('uses the captured root for the stat, metadata source and marketplace read', async () => {
      const captured = path.resolve('/owned-captured');
      const local = path.join(captured, 'market');
      vi.mocked(fs.stat).mockResolvedValueOnce({} as never);
      const fileFs = await import('node:fs');
      vi.mocked(fileFs.promises.readFile).mockResolvedValueOnce(
        JSON.stringify(marketplace('captured', 'Owned', 'chosen')),
      );

      const parsed = await parseInstallSource('./market:chosen', {
        cwd: captured,
      });

      expect(fs.stat).toHaveBeenCalledWith(local);
      expect(fileFs.promises.readFile).toHaveBeenCalledWith(
        path.join(local, '.claude-plugin', 'marketplace.json'),
        'utf-8',
      );
      expect(parsed).toMatchObject({
        source: local,
        type: 'local',
        pluginName: 'chosen',
        marketplaceConfig: { name: 'captured' },
      });
    });

    // 【補足】cwd 基準のパスが存在しない場合に、プロセスのカレントディレクトリ基準で探し直す（フォールバックする）ことなく
    // 失敗すること。stat は 1 回だけ cwd 基準のパスで呼ばれ、readFile は追加で呼ばれないことを確認する。
    it('does not fall back to an ambient relative file when the captured path is absent', async () => {
      const captured = path.resolve('/owned-captured');
      vi.mocked(fs.stat).mockRejectedValueOnce(new Error('ENOENT'));
      const fileFs = await import('node:fs');
      const before = vi.mocked(fileFs.promises.readFile).mock.calls.length;

      await expect(
        parseInstallSource('./missing/market', { cwd: captured }),
      ).rejects.toThrow('Install source not found');

      expect(fs.stat).toHaveBeenCalledTimes(1);
      expect(fs.stat).toHaveBeenCalledWith(
        path.join(captured, 'missing', 'market'),
      );
      expect(fileFs.promises.readFile).toHaveBeenCalledTimes(before);
    });
  });
});
