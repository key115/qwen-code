/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: changelog/changelogFetch.ts（変更履歴＝リリースノートの取得・ディスクキャッシュ・
// メモリ上のスナップショット公開）を検証する。主な観点:
//   - キャッシュの鮮度判定: 有効期間（4 時間）内か、取得した CLI バージョンが現在と一致するか、
//     現在バージョンの項目が本文にあるか。どれかを満たさなければネットワークから取り直す。
//   - 言語別取得: zh-CN を取得するときは、英語（en）を代替（fallback）として補完・保存する。
//   - 複数プロセス対策: 他プロセスがディスクに書いたより新しいキャッシュを取り込む。
//   - 同時実行: 同じ言語の取得は 1 本にまとめ（重複排除）、強制更新（force）は進行中の処理の後に 1 回だけ走らせる。
//   - スナップショットの参照は内容や状態が変わったときだけ新しくする（React の再描画を抑えるため）。
// 実ファイルは OS の一時ディレクトリに作り、ネットワークは globalThis.fetch のスタブで置き換える。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetChangelogSnapshotForTest,
  fetchChangelog,
  fetchChangelogForLocale,
  findChangelogEntryForCliVersion,
  getChangelogUrl,
  getChangelogSnapshot,
  refreshChangelog,
  subscribeChangelog,
} from './changelogFetch.js';

// 【補足】'@qwen-code/core' から使う機能のモック:
//   getGlobalConfigDir: キャッシュ置き場（テストごとの一時ディレクトリを返す）
//   getVersion: 実行中の CLI バージョン（テストで自由に変える）
//   runLogger: 警告ログの記録用
const getGlobalConfigDir = vi.hoisted(() => vi.fn());
const getVersion = vi.hoisted(() => vi.fn());
const runLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
}));

// 【補足】unmanagedRequest（core の HTTP 取得関数）を globalThis.fetch に直結し、fetch のスタブで応答を制御できるようにする。
vi.mock('@qwen-code/core', () => ({
  Storage: {
    getGlobalConfigDir,
  },
  runLogger,
  getVersion,
  unmanagedRequest: (input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(input, init),
}));

// 【補足】取得先 URL をテスト用のダミー（英語版と中国語版）に固定し、どの URL が呼ばれたかを検証しやすくする。
vi.mock('./changelogUrls.js', () => ({
  CHANGELOG_URL: 'https://cdn.example.test/qwencode/changelog',
  CHANGELOG_ZH_CN_URL: 'https://cdn.example.test/qwencode/changelog-zh-CN',
}));

describe('changelogFetch', () => {
  // 【補足】zh-CN のキャッシュが古い（0.9.0 の項目しかない）状態で取得を始め、取得中に別プロセスが
  // 最新の英語キャッシュを書き込んだケース。zh-CN の取得が 503 で失敗しても、
  // 処理の最後に代替を選び直し、ディスクに現れた英語の最新内容を表示することを確認する。
  // getVersion の 2 回目の呼び出しの中でキャッシュを書き換えることで「処理の途中」を再現している。
  it('reselects the localized fallback when English becomes cached during dispatch', async () => {
    const chinese = {
      fetchedAt: Date.now(),
      cliVersion: '1.0.0',
      content: '## CLI 0.9.0\nOld Chinese',
    };
    writeCache({ schemaVersion: 2, byLocale: { 'zh-CN': chinese } });
    getVersion
      .mockResolvedValueOnce('1.0.0')
      .mockImplementationOnce(async () => {
        writeCache({
          schemaVersion: 2,
          byLocale: {
            'zh-CN': chinese,
            en: {
              fetchedAt: Date.now(),
              cliVersion: '1.0.0',
              content: '## CLI 1.0.0\nCached English',
            },
          },
        });
        return '1.0.0';
      });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Unavailable',
    });
    await fetchChangelogForLocale('zh-CN');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe(
      'Cached English',
    );
  });
  // 【補足】単一言語 API（fetchChangelog）は渡された URL だけを 1 回取得し、英語の補完などは行わない。
  it('fetches only the requested locale and URL in the single-language API', async () => {
    const url = 'https://custom.example/zh/changelog';
    await fetchChangelog('zh-CN', url);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(url, undefined);
  });
  // 【補足】fetchChangelogForLocale に URL 生成関数を渡すと、zh-CN 本体と英語の補完の両方でその関数の URL が使われる。
  it('uses resolved URLs for localized fetches and English fallback', async () => {
    const getUrl = (locale: 'en' | 'zh-CN') =>
      `https://custom.example/${locale}/changelog`;
    await fetchChangelogForLocale('zh-CN', getUrl);
    expect(fetchMock).toHaveBeenNthCalledWith(1, getUrl('zh-CN'), undefined);
    expect(fetchMock).toHaveBeenNthCalledWith(2, getUrl('en'), undefined);
  });

  // 【補足】強制更新（refreshChangelog）でも、渡した URL がそのまま使われる。
  it('uses a resolved URL for a forced refresh', async () => {
    const getUrl = () => 'https://custom.example/changelog';
    await refreshChangelog('en', getUrl());
    expect(fetchMock).toHaveBeenCalledWith(getUrl(), undefined);
  });

  // 【補足】以下はテスト共通の状態とヘルパー（describe 内で宣言しているが、上のテストも beforeEach で準備された状態で実行される）。
  let tempDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  const oldChangelog = '## CLI 1.0.0\nOld notes\n';
  const newChangelog = '## CLI 1.0.1\nNew notes\n';

  function cachePath(): string {
    return path.join(tempDir, 'cache', 'changelog.json');
  }

  // 【補足】キャッシュファイル（<一時ディレクトリ>/cache/changelog.json）を直接書く。他プロセスによる書き込みの再現にも使う。
  function writeCache(cache: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(cache), 'utf-8');
  }

  function readCache(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(cachePath(), 'utf-8')) as Record<
      string,
      unknown
    >;
  }

  // 【補足】スキーマ v2（{ schemaVersion: 2, byLocale: { en, 'zh-CN' } }）形式のキャッシュから指定言語の項目を取り出す。無ければ例外。
  function readLocaleCache(locale: 'en' | 'zh-CN' = 'en') {
    const cache = readCache() as {
      schemaVersion?: number;
      byLocale?: Record<string, Record<string, unknown>>;
    };
    const entry = cache.byLocale?.[locale];
    if (!entry) throw new Error(`Missing ${locale} changelog cache`);
    return entry;
  }

  // 【補足】各テスト前: モックとモジュール内のスナップショット状態をリセットし、新しい一時ディレクトリを用意する。
  // CLI バージョンは既定で 1.0.0、fetch は既定で 200 OK と newChangelog（1.0.1 の項目）を返す。
  // vi.stubGlobal() でグローバルの fetch をスタブに差し替える（afterEach の unstubAllGlobals で戻す）。
  beforeEach(() => {
    vi.resetAllMocks();
    _resetChangelogSnapshotForTest();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-changelog-'));
    getGlobalConfigDir.mockReturnValue(tempDir);
    getVersion.mockResolvedValue('1.0.0');

    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue(newChangelog),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    _resetChangelogSnapshotForTest();
    vi.unstubAllGlobals();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】有効期間内・同じ CLI バージョン・現在バージョンの項目ありのキャッシュなら、ネットワークに取りに行かない。（旧形式＝v1 のキャッシュでも読める）
  it('skips fetch when the cache is fresh for the current CLI version', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.0.0',
      content: oldChangelog,
    });

    await fetchChangelog();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(readCache()['content']).toBe(oldChangelog);
  });

  // 【補足】別プロセスがディスクのキャッシュをより新しい内容で更新した場合、次の取得時（ネットワークは使わずに）その内容を読み込んで公開する。
  it('publishes a newer cache written by another process before the next fetch', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now() - 1_000,
          cliVersion: '1.0.0',
          content: '## CLI 1.0.0\nFirst process snapshot\n',
        },
      },
    });
    await fetchChangelog('en');
    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'First process snapshot',
    );

    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: '## CLI 1.0.0\nSecond process snapshot\n',
        },
      },
    });

    await fetchChangelog('en');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'Second process snapshot',
    );
  });

  // 【補足】CLI バージョンが取得できない場合、キャッシュの本文に有効な項目が無ければ（'## CLI 1.0.0' の見出しだけで中身が空）
  // 新しいとみなさず取り直す。
  it('refetches a fresh invalid cache when the CLI version cannot be resolved', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.0.0',
      content: '## CLI 1.0.0\n',
    });
    getVersion.mockRejectedValueOnce(new Error('version unavailable'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nRecovered notes\n'),
    });

    await fetchChangelog('en');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'Recovered notes',
    );
  });

  // 【補足】有効期間内でも、CLI が更新されてバージョンが変わっていれば取り直し、v2 形式で新しいバージョンを記録する。
  it('fetches despite a fresh cache when the CLI version changed', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.0.0',
      content: oldChangelog,
    });
    getVersion.mockResolvedValue('1.0.1');

    await fetchChangelog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const cache = readLocaleCache();
    expect(readCache()['schemaVersion']).toBe(2);
    expect(cache['cliVersion']).toBe('1.0.1');
    expect(cache['content']).toBe(newChangelog);
  });

  // 【補足】cliVersion を記録していない古い形式のキャッシュは、有効期間内でも取り直す（どの版の情報か判断できないため）。
  it('fetches fresh legacy caches that do not record a CLI version', async () => {
    writeCache({
      fetchedAt: Date.now(),
      content: oldChangelog,
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nFresh notes\n'),
    });
    await fetchChangelog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const cache = readLocaleCache();
    expect(cache['cliVersion']).toBe('1.0.0');
    expect(cache['content']).toBe('## CLI 1.0.0\nFresh notes\n');
  });

  // 【補足】'v1.0.0' のような v 付きのバージョン表記も '1.0.0' と同じとみなす（正規化）。
  it('treats v-prefixed cached versions as matching', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: 'v1.0.0',
      content: oldChangelog,
    });

    await fetchChangelog();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】メタデータ上のバージョンは一致しても、本文に現在バージョン（1.0.1）の項目が無ければ内容が古いとみなして取り直す。
  it('refetches when the cache metadata matches but its content is behind', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.0.1',
      content: oldChangelog,
    });
    getVersion.mockResolvedValue('1.0.1');

    await fetchChangelog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readLocaleCache()['content']).toBe(newChangelog);
  });

  // 【補足】プレリリース版（'1.1.42-ui-i18n-feat' のような変更履歴に載らないバージョン）では、取得し直した上で、
  // 該当項目が無くても取得した履歴を表示可能な状態（status: 'ready'）として公開する。
  it('keeps fetched history usable for a prerelease build absent from the changelog', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.1.42-ui-i18n-feat',
      content: oldChangelog,
    });
    getVersion.mockResolvedValue('1.1.42-ui-i18n-feat');

    await fetchChangelog('en');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getChangelogSnapshot('en')).toMatchObject({
      entries: [expect.objectContaining({ content: 'New notes' })],
      status: 'ready',
    });
  });

  // 【補足】取得前はキャッシュ内容（latestVersion 1.0.0）のスナップショット、取得後は新しい内容で公開し、subscribeChangelog() の購読者に通知する。
  it('publishes a new snapshot after a background refresh', async () => {
    writeCache({
      fetchedAt: Date.now(),
      cliVersion: '1.0.0',
      content: oldChangelog,
    });
    getVersion.mockResolvedValue('1.0.1');

    expect(getChangelogSnapshot().latestVersion).toBe('1.0.0');
    const listener = vi.fn();
    const unsubscribe = subscribeChangelog(listener);

    await fetchChangelog();

    expect(getChangelogSnapshot()).toMatchObject({
      latestVersion: '1.0.1',
      cliVersion: '1.0.1',
      status: 'ready',
    });
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  // 【補足】CLI が 2.0.0 に上がって取り直しが必要でも、取得に失敗（503）したら既存の履歴をそのまま表示し続ける。
  it('keeps history when the current-version fetch fails', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: oldChangelog,
        },
      },
    });
    expect(getChangelogSnapshot('en').latestVersion).toBe('1.0.0');
    getVersion.mockResolvedValue('2.0.0');
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Unavailable',
      text: vi.fn(),
    });

    await fetchChangelog('en');

    expect(getChangelogSnapshot('en').entries[0]?.content).toBe('Old notes');
  });

  // 【補足】findChangelogEntryForCliVersion() の仕様: 一致するバージョンの項目を返し、無ければ undefined。
  // プレリリース版（'-ui-i18n-feat' 付き）も undefined。'dev-build' のようなバージョン形式でない値なら先頭（最新）の項目を返す。
  it('selects release notes for the running CLI version', () => {
    const entries = [
      { version: '1.0.38', content: 'Newer notes' },
      { version: '1.0.37', content: 'Current notes' },
      { version: '1.0.33', content: 'Older notes' },
    ];

    expect(findChangelogEntryForCliVersion(entries, '1.0.37')).toEqual(
      entries[1],
    );
    expect(findChangelogEntryForCliVersion(entries, '1.0.36')).toBeUndefined();
    expect(
      findChangelogEntryForCliVersion(entries, '1.0.37-ui-i18n-feat'),
    ).toBeUndefined();
    expect(findChangelogEntryForCliVersion(entries, 'dev-build')).toEqual(
      entries[0],
    );
    expect(findChangelogEntryForCliVersion([], '1.0.37')).toBeUndefined();
  });

  // 【補足】中国語版の取得前は英語キャッシュを代替として表示し、取得後は中国語版を表示する。
  // 英語・中国語それぞれが別の言語キーでキャッシュに保存されることも確認する。
  it('fetches and selects a localized changelog with English fallback', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    const chinese = '## CLI 1.0.0\n中文更新\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
      },
    });
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe(
      'English notes',
    );
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue(chinese),
    });

    await fetchChangelogForLocale('zh-CN');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.test/qwencode/changelog-zh-CN',
      undefined,
    );
    expect(getChangelogUrl('en')).toBe(
      'https://cdn.example.test/qwencode/changelog',
    );
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe('中文更新');
    expect(readLocaleCache('en')['content']).toBe(english);
    expect(readLocaleCache('zh-CN')['content']).toBe(chinese);
  });

  // 【補足】中国語版の取得先が 404 のときは英語版を取得して代替表示し、英語版をキャッシュに保存する。
  it('fetches English when the Chinese changelog endpoint has no data', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: vi.fn(),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: vi.fn().mockResolvedValue(english),
      });

    await fetchChangelogForLocale('zh-CN');

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://cdn.example.test/qwencode/changelog-zh-CN',
      undefined,
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example.test/qwencode/changelog',
      undefined,
    );
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe(
      'English notes',
    );
    expect(readLocaleCache('en')['content']).toBe(english);
  });

  // 【補足】中国語版を取り直しても現在バージョン（1.0.0）の項目が無い場合は、中国語の古い履歴を混ぜずに
  // 英語版の履歴全体をそのまま表示する。ただし中国語の取得結果自体はキャッシュに保存する。
  it('keeps the entire English snapshot when localized content lacks the current version', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    const staleChinese = '## CLI 0.9.0\n旧中文缓存\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
        'zh-CN': {
          fetchedAt: Date.now(),
          cliVersion: '0.9.0',
          content: staleChinese,
        },
      },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 0.9.0\n旧中文\n'),
    });

    await fetchChangelogForLocale('zh-CN');

    expect(getChangelogSnapshot('zh-CN').entries).toEqual(
      getChangelogSnapshot('en').entries,
    );
    expect(readLocaleCache('zh-CN')['content']).toBe('## CLI 0.9.0\n旧中文\n');
  });

  // 【補足】古い中国語キャッシュを表示中に中国語の取得を開始すると、取得中（status: 'refreshing'）は
  // 現在バージョンを含む英語版に切り替えて表示し、取得完了後に新しい中国語版を表示することを確認する。
  // text() を手動で解決する Promise にして「取得の途中」を作っている。
  it('reselects the current-version fallback while a localized fetch is in flight', async () => {
    const english = '## CLI 1.0.0\nCurrent English\n';
    const staleChinese = '## CLI 0.9.0\n旧中文缓存\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
        'zh-CN': {
          fetchedAt: Date.now(),
          cliVersion: '0.9.0',
          content: staleChinese,
        },
      },
    });
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe(
      '旧中文缓存',
    );
    let resolveChinese: ((content: string) => void) | undefined;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveChinese = resolve;
          }),
      ),
    });

    const task = fetchChangelogForLocale('zh-CN');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(getChangelogSnapshot('zh-CN')).toMatchObject({
      entries: [expect.objectContaining({ content: 'Current English' })],
      status: 'refreshing',
    });

    resolveChinese?.('## CLI 1.0.0\n当前中文\n');
    await task;
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe('当前中文');
  });

  // 【補足】中国語版の現在バージョンの本文が空なら英語版の履歴全体で代替し、空の中国語版はキャッシュに保存しない。
  it('falls back to the entire English snapshot when Chinese current-version content is empty', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
      },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\n'),
    });

    await fetchChangelogForLocale('zh-CN');

    expect(getChangelogSnapshot('zh-CN').entries).toEqual(
      getChangelogSnapshot('en').entries,
    );
    expect(readCache()).toEqual({
      schemaVersion: 2,
      byLocale: {
        en: expect.objectContaining({ content: english }),
      },
    });
  });

  // 【補足】有効期間内の中国語キャッシュでも、現在バージョンの本文が空なら有効とみなさず取り直し、失敗したら英語版を表示する。
  it('rejects a fresh Chinese cache with empty current-version content', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
        'zh-CN': {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: '## CLI 1.0.0\n',
        },
      },
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Unavailable',
      text: vi.fn(),
    });

    await fetchChangelogForLocale('zh-CN');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getChangelogSnapshot('zh-CN').entries).toEqual(
      getChangelogSnapshot('en').entries,
    );
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe(
      'English notes',
    );
  });

  // 【補足】初回（キャッシュなし）で中国語版の取得に成功した場合も、英語版を追加で取得して代替用に保存しておく（計 2 回の取得）。
  it('persists English fallback after a successful first Chinese fetch', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    const chinese = '## CLI 1.0.0\n中文更新\n';
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi
        .fn()
        .mockResolvedValue(url.endsWith('changelog-zh-CN') ? chinese : english),
    }));

    await fetchChangelogForLocale('zh-CN');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readLocaleCache('zh-CN')['content']).toBe(chinese);
    expect(readLocaleCache('en')['content']).toBe(english);
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe('中文更新');
  });

  // 【補足】有効な中国語キャッシュだけがある場合は、中国語は取り直さず、不足している英語版だけを取得して補う。
  it('backfills English when only a fresh Chinese cache exists', async () => {
    const chinese = '## CLI 1.0.0\n中文缓存\n';
    const english = '## CLI 1.0.0\nEnglish notes\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        'zh-CN': {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: chinese,
        },
      },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue(english),
    });

    await fetchChangelogForLocale('zh-CN');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.test/qwencode/changelog',
      undefined,
    );
    expect(readLocaleCache('en')['content']).toBe(english);
    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe('中文缓存');
  });

  // 【補足】型が壊れたキャッシュ項目（fetchedAt が文字列、content が配列）は無視し、取得し直した正しい内容で置き換える。
  it('ignores malformed v2 locale entries and replaces them with a valid fetch', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: 'not-a-number', content: ['broken'] },
      },
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nRecovered\n'),
    });

    await fetchChangelog('en');

    expect(getChangelogSnapshot('en').entries[0]?.content).toBe('Recovered');
    expect(readLocaleCache('en')['content']).toContain('Recovered');
  });

  // 【補足】鮮度は言語ごとに独立して判定する（英語は新しい、中国語は 5 時間前で期限切れ）。
  // 同じ言語の取得を同時に 2 回呼んでも fetch は 1 回だけ（進行中の Promise を共有）で、
  // 新しい英語キャッシュは取り直さないことを確認する。
  it('tracks freshness independently and deduplicates refreshes per locale', async () => {
    const english = '## CLI 1.0.0\nEnglish notes\n';
    const chinese = '## CLI 1.0.0\n中文更新\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
        'zh-CN': {
          fetchedAt: Date.now() - 5 * 60 * 60 * 1000,
          cliVersion: '1.0.0',
          content: chinese,
        },
      },
    });
    let resolveText: ((value: string) => void) | undefined;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveText = resolve;
          }),
      ),
    });

    const first = fetchChangelogForLocale('zh-CN');
    const second = fetchChangelogForLocale('zh-CN');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveText?.('## CLI 1.0.0\n新中文\n');
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchChangelog('en');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readLocaleCache('en')['content']).toBe(english);
    expect(readLocaleCache('zh-CN')['content']).toContain('新中文');
  });

  // 【補足】getChangelogSnapshot() は内容・状態が変わらない限り同じオブジェクトを返す。
  // useSyncExternalStore などの React 連携では参照が毎回変わると無限再描画になるため重要。
  it('keeps snapshot references stable until content or status is published', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: oldChangelog,
        },
      },
    });
    const first = getChangelogSnapshot('en');
    expect(getChangelogSnapshot('en')).toBe(first);

    await fetchChangelog('en');

    const ready = getChangelogSnapshot('en');
    expect(ready).not.toBe(first);
    expect(getChangelogSnapshot('en')).toBe(ready);
  });

  // 【補足】取得中に別プロセスがより新しい（fetchedAt が後の）キャッシュを書いた場合、自分の古い応答より、ディスク上の新しい方を採用して公開・保存する。
  it('publishes the newer disk winner when another process writes during fetch', async () => {
    const otherProcess = '## CLI 1.0.0\nNewer process notes\n';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockImplementation(async () => {
        writeCache({
          schemaVersion: 2,
          byLocale: {
            en: {
              fetchedAt: Date.now() + 60_000,
              cliVersion: '1.0.0',
              content: otherProcess,
            },
          },
        });
        return '## CLI 1.0.0\nOlder local response\n';
      }),
    });

    await fetchChangelog('en');

    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'Newer process notes',
    );
    expect(readLocaleCache('en')['content']).toBe(otherProcess);
  });

  // 【補足】ただしディスク上の新しい項目が無効（本文が空）なら採用せず、有効なネットワーク応答を優先する。
  it('does not let a newer invalid disk entry replace a valid network response', async () => {
    const network = '## CLI 1.0.0\nValid network notes\n';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockImplementation(async () => {
        writeCache({
          schemaVersion: 2,
          byLocale: {
            en: {
              fetchedAt: Date.now() + 60_000,
              cliVersion: '1.0.0',
              content: '## CLI 1.0.0\n',
            },
          },
        });
        return network;
      }),
    });

    await fetchChangelog('en');

    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'Valid network notes',
    );
    expect(readLocaleCache('en')['content']).toBe(network);
  });

  // 【補足】キャッシュの保存（一時ファイル → rename による原子的な置き換え）が失敗しても、
  // 有効なネットワーク応答はメモリ上で公開する。メモリ上にあるより新しいが無効な項目に負けないことも確認する。
  it('publishes a valid network response when persistence fails beside a newer invalid memory entry', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now() + 60_000,
          cliVersion: '1.0.0',
          content: '## CLI 1.0.0\n',
        },
      },
    });
    const network = '## CLI 1.0.0\nValid network notes\n';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue(network),
    });
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('rename failed');
    });

    try {
      await fetchChangelog('en');
    } finally {
      renameSpy.mockRestore();
    }

    expect(getChangelogSnapshot('en').entries[0]?.content).toBe(
      'Valid network notes',
    );
  });

  // 【補足】通常の取得（キャッシュ確認中）が進行している間に強制更新が要求された場合、
  // 通常の処理が終わった後に強制更新を 1 回だけ実行する（キャッシュが新しくても取得し、fetch は計 1 回）。
  it('runs a queued force refresh after an in-flight normal cache check', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: oldChangelog,
        },
      },
    });
    let resolveVersion: ((version: string) => void) | undefined;
    getVersion
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveVersion = resolve;
          }),
      )
      .mockResolvedValue('1.0.0');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nForced notes\n'),
    });

    const normal = fetchChangelog('en');
    const forced = refreshChangelog('en');
    resolveVersion?.('1.0.0');
    await Promise.all([normal, forced]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getChangelogSnapshot('en').entries[0]?.content).toBe('Forced notes');
  });

  // 【補足】同じ言語の強制更新を同時に 2 回呼んでも fetch は 1 回だけ。
  it('deduplicates concurrent force refreshes for one locale', async () => {
    let resolveText: ((content: string) => void) | undefined;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveText = resolve;
          }),
      ),
    });

    const first = refreshChangelog('en');
    const second = refreshChangelog('en');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveText?.('## CLI 1.0.0\nForced once\n');
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】購読者（リスナー）の 1 つが例外を投げても、他の購読者への通知と強制更新は続行され、
  // 例外は 'Changelog listener failed:' として警告ログに記録されるだけであることを確認する。
  it('isolates listener errors while a queued force refresh succeeds', async () => {
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: {
          fetchedAt: Date.now(),
          cliVersion: '1.0.0',
          content: oldChangelog,
        },
      },
    });
    let resolveVersion: ((version: string) => void) | undefined;
    getVersion
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveVersion = resolve;
          }),
      )
      .mockResolvedValue('1.0.0');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nForced after error\n'),
    });
    const unsubscribeFailing = subscribeChangelog(() => {
      throw new Error('listener failed');
    });
    const laterListener = vi.fn();
    const unsubscribeLater = subscribeChangelog(laterListener);

    const normal = fetchChangelog('en');
    const forced = refreshChangelog('en');
    resolveVersion?.('1.0.0');
    await Promise.all([normal, forced]);
    unsubscribeFailing();
    unsubscribeLater();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(laterListener).toHaveBeenCalled();
    expect(getChangelogSnapshot('en')).toMatchObject({
      entries: [expect.objectContaining({ content: 'Forced after error' })],
      status: 'ready',
    });
    expect(runLogger.warn).toHaveBeenCalledWith(
      'Changelog listener failed:',
      expect.any(Error),
    );
  });

  // 【補足】英語の強制更新が止まっている（応答待ち）間でも、中国語の強制更新は独立して完了できる（言語ごとに別の状態を持つ）。
  it('runs different locale refresh states independently', async () => {
    const english = '## CLI 1.0.0\nCached English\n';
    writeCache({
      schemaVersion: 2,
      byLocale: {
        en: { fetchedAt: Date.now(), cliVersion: '1.0.0', content: english },
      },
    });
    let resolveEnglish: ((content: string) => void) | undefined;
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn(() => {
        if (url.endsWith('changelog-zh-CN')) {
          return Promise.resolve('## CLI 1.0.0\n独立中文\n');
        }
        return new Promise<string>((resolve) => {
          resolveEnglish = resolve;
        });
      }),
    }));

    const englishTask = refreshChangelog('en');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await refreshChangelog('zh-CN');

    expect(getChangelogSnapshot('zh-CN').entries[0]?.content).toBe('独立中文');
    resolveEnglish?.('## CLI 1.0.0\nFresh English\n');
    await englishTask;
  });

  // 【補足】前の強制更新が完了した後に再度呼べば、新しく取得し直す（完了済みの Promise を使い回さない）。
  it('starts a new force refresh after the previous task completes', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: vi.fn().mockResolvedValue('## CLI 1.0.0\nForced notes\n'),
    });

    await refreshChangelog('en');
    await refreshChangelog('en');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
