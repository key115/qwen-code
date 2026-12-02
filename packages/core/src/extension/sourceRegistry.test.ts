/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SourceRegistryStore,
  parseExtensionSourceType,
  discoverPlugins,
  type ExtensionSource,
} from './sourceRegistry.js';
import { loadMarketplaceConfigFromSource } from './marketplace.js';
import type { ClaudeMarketplaceConfig } from './claude-converter.js';

// 【補足】このファイルの役割: packages/core/src/extension/sourceRegistry.ts の単体テスト。
// - parseExtensionSourceType(): ソース文字列（owner/repo, URL, ローカルパス等）の種別判定
// - SourceRegistryStore: ユーザーが追加したマーケットプレイス一覧（marketplaces.json）の永続化・破損時の退避
// - discoverPlugins(): 各マーケットプレイスからプラグイン一覧を集約し、表示用の無害化や
//   インストール元（installSource）の導出、リモート由来のローカルパス拒否などのセキュリティ対策を行うこと
// 本体の呼び出し元は packages/core/src/extension/extensionManager.ts（ExtensionManager.discoverPlugins() 等）。

// 【補足】marketplace.js の loadMarketplaceConfigFromSource だけを vi.fn() に差し替える部分モック。
// importOriginal で実モジュールを読み込み、他のエクスポート（resolveExistingLocalExtensionSource 等）は本物のまま使う。
// これによりネットワークや実ファイルのマーケットプレイス設定に依存せず、各テストで返す設定を自由に決められる。
vi.mock('./marketplace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./marketplace.js')>();
  return {
    ...actual,
    loadMarketplaceConfigFromSource: vi.fn(),
  };
});

// 【補足】入力文字列からソース種別（github / git / http / local）を判定できるかを表形式で検証する。
// owner/repo 短縮形や github.com の URL は 'github'、SSH 形式や sso:// は 'git'、
// その他の http(s) URL は 'http'、相対/絶対パスは 'local'。スキームの大文字小文字を区別しないことも確認している。
// `as const` は配列をタプルのリテラル型として固定し、it.each のコールバック引数の型を正確に推論させるため。
describe('parseExtensionSourceType', () => {
  it.each([
    ['anthropics/skills', 'github'],
    ['https://github.com/owner/repo', 'github'],
    ['HTTPS://github.com/owner/repo', 'github'],
    ['git@github.com:owner/repo.git', 'git'],
    ['sso://team/repo', 'git'],
    ['https://example.com/marketplace.json', 'http'],
    ['HTTPS://example.com/marketplace.json', 'http'],
    ['HTTP://example.com/marketplace.json', 'http'],
    ['./local/marketplace', 'local'],
    ['/abs/path/marketplace', 'local'],
  ] as const)('classifies %s as %s', (input, expected) => {
    expect(parseExtensionSourceType(input)).toBe(expected);
  });
});

// 【補足】SourceRegistryStore の永続化を、一時ディレクトリ上の実ファイルで検証する。
// filePath はまだ存在しない 'nested' サブディレクトリ配下を指しており、書き込み時に親ディレクトリが
// 作られることも暗に確認している。afterEach で一時ディレクトリごと削除し、テスト間の干渉を防ぐ。
describe('SourceRegistryStore', () => {
  let tmpDir: string;
  let filePath: string;
  let store: SourceRegistryStore;

  const make = (name: string, source: string): ExtensionSource => ({
    name,
    source,
    type: 'github',
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-reg-'));
    filePath = path.join(tmpDir, 'nested', 'marketplaces.json');
    store = new SourceRegistryStore(filePath);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】初回起動時（ファイル未作成）は例外にならず空配列を返すこと。
  it('returns an empty list when no file exists', () => {
    expect(store.read()).toEqual([]);
  });

  // 【補足】add() した内容がファイルに書かれ、別インスタンスで開き直しても読めること（＝メモリではなくディスクに永続化）。
  it('adds and persists sources', () => {
    store.add(make('Skills', 'anthropics/skills'));
    expect(store.read()).toHaveLength(1);

    const reopened = new SourceRegistryStore(filePath);
    expect(reopened.read()[0].name).toBe('Skills');
  });

  // 【補足】add() は「名前」または「ソース」のどちらかが一致する既存エントリを置き換える。
  // 2 回目で名前一致により source が skills-v2 に更新され、3 回目はソース一致で名前が 'Other' に置き換わるため、
  // 最終的にエントリは 1 件だけになる。
  it('replaces an entry with the same name or source instead of duplicating', () => {
    store.add(make('Skills', 'anthropics/skills'));
    store.add(make('Skills', 'anthropics/skills-v2'));
    store.add(make('Other', 'anthropics/skills-v2'));
    const all = store.read();
    expect(all).toHaveLength(1);
    expect(all[0].name).toBe('Other');
    expect(all[0].source).toBe('anthropics/skills-v2');
  });

  // 【補足】remove() は名前で削除し、削除できたら true、該当なしなら false を返すこと。
  it('removes by name', () => {
    store.add(make('A', 'a/a'));
    store.add(make('B', 'b/b'));
    expect(store.remove('A')).toBe(true);
    expect(store.read().map((s) => s.name)).toEqual(['B']);
    expect(store.remove('missing')).toBe(false);
  });

  // 【補足】JSON として壊れたファイルは空配列扱いにしつつ、`.corrupted` という別名ファイルへ退避（quarantine）されること。
  // process.stderr.write を spyOn + mockImplementation で握りつぶし、テスト出力を汚さずに警告が出たことだけ確認する。
  it('quarantines a corrupt registry (parse error) to a .corrupted sibling', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '[ not valid json');

    expect(store.read()).toEqual([]);

    // The unparseable file is moved aside so the next add/remove can't clobber
    // a recoverable (e.g. truncated) source list with the empty default.
    //
    // 日本語
    // パースできないファイルは脇へ退避される。こうしないと、次の add/remove が
    // 復旧可能かもしれない（例: 途中で切れた）ソース一覧を空の初期値で上書きしてしまう。
    expect(fs.existsSync(`${filePath}.corrupted`)).toBe(true);
    expect(fs.readFileSync(`${filePath}.corrupted`, 'utf-8')).toBe(
      '[ not valid json',
    );
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();
  });

  it('does NOT quarantine on a transient read error, but warns on stderr', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // A path that exists but momentarily can't be read as a file (here a
    // directory → EISDIR; same class as EACCES/EMFILE) must NOT be moved aside:
    // only a genuine JSON parse failure quarantines.
    //
    // 日本語
    // 存在するが一時的にファイルとして読めないパス（ここではディレクトリ → EISDIR。
    // EACCES/EMFILE と同種のエラー）は退避してはならない。退避するのは本当に JSON のパースに失敗した場合だけ。
    // 【補足】ここで退避してしまうと、権限の一時的な問題などで正常なソース一覧を失う恐れがあるため。
    fs.mkdirSync(filePath, { recursive: true });

    expect(store.read()).toEqual([]);

    expect(fs.existsSync(`${filePath}.corrupted`)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();
  });
});

// 【補足】discoverPlugins() の集約・変換ロジックを検証する。loadMarketplaceConfigFromSource はモックで、
// 各テストがマーケットプレイス設定（ClaudeMarketplaceConfig）を直接返す。beforeEach の mockReset で
// 前のテストの戻り値設定や呼び出し履歴をリセットする。`config()` は設定オブジェクトを作る小さなヘルパー。
describe('discoverPlugins', () => {
  beforeEach(() => {
    vi.mocked(loadMarketplaceConfigFromSource).mockReset();
  });

  const config = (
    name: string,
    plugins: ClaudeMarketplaceConfig['plugins'],
  ): ClaudeMarketplaceConfig => ({
    name,
    owner: { name: 'o', email: 'e' },
    plugins,
  });

  // 【補足】複数ソースのプラグインが 1 つの配列に平坦化され、installedNames に含まれるもの（docx）だけ
  // installed=true になること。また非 http ソースでは installSource が `<marketplace source>:<plugin名>` 形式になること。
  it('flattens plugins across sources and marks installed ones', async () => {
    vi.mocked(loadMarketplaceConfigFromSource).mockImplementation(
      async (source: string) => {
        if (source === 'anthropics/skills') {
          return config('Skills', [
            {
              name: 'pdf',
              version: '1.0.0',
              description: 'PDF tools',
              homepage: 'https://example.com/pdf',
              source: 'anthropics/skills',
            },
            {
              name: 'docx',
              version: '1.0.0',
              source: 'anthropics/skills',
            },
          ]);
        }
        return config('Other', [
          { name: 'xlsx', version: '2.0.0', source: 'me/other' },
        ]);
      },
    );

    const sources: ExtensionSource[] = [
      { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      { name: 'Other', source: 'me/other', type: 'github' },
    ];

    const discovered = await discoverPlugins(sources, new Set(['docx']));

    expect(discovered).toHaveLength(3);
    const pdf = discovered.find((p) => p.name === 'pdf')!;
    expect(pdf.installed).toBe(false);
    expect(pdf.homepage).toBe('https://example.com/pdf');
    expect(pdf.installSource).toBe('anthropics/skills:pdf');
    expect(discovered.find((p) => p.name === 'docx')!.installed).toBe(true);
  });

  // 【補足】第 3 引数のネットワークポリシー（'public'）が loadMarketplaceConfigFromSource まで引き渡されること。
  it('passes the public network policy to marketplace loading', async () => {
    vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
      config('Skills', []),
    );

    await discoverPlugins(
      [{ name: 'Skills', source: 'anthropics/skills', type: 'github' }],
      new Set(),
      'public',
    );

    expect(loadMarketplaceConfigFromSource).toHaveBeenCalledWith(
      'anthropics/skills',
      'public',
    );
  });

  // 【補足】プラグインが宣言する構成要素（skills / mcpServers）と lastUpdated が、Discover の詳細画面用に
  // components / lastUpdated として取り出されること。mcpServers はオブジェクトのキー名一覧に変換される。
  // `as never` は型定義に無い任意フィールド（lastUpdated）を含めるための型チェック回避。
  it('surfaces declared components and lastUpdated for the detail view', async () => {
    vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
      config('Skills', [
        {
          name: 'pdf',
          version: '1.0.0',
          source: 'anthropics/skills',
          skills: ['pdf-audit', 'pdf-scan'],
          mcpServers: { 'pdf-server': { command: 'node' } },
          // Arbitrary marketplace metadata field, read best-effort.
          // マーケットプレイス独自の任意メタデータ項目。読めれば読む（ベストエフォート）。
          lastUpdated: 'Jun 5, 2026',
        } as never,
      ]),
    );

    const [plugin] = await discoverPlugins(
      [{ name: 'Skills', source: 'anthropics/skills', type: 'github' }],
      new Set(),
    );

    expect(plugin.components?.skills).toEqual(['pdf-audit', 'pdf-scan']);
    expect(plugin.components?.mcpServers).toEqual(['pdf-server']);
    expect(plugin.components?.commands).toBeUndefined();
    expect(plugin.lastUpdated).toBe('Jun 5, 2026');
  });

  it('strips ANSI/control sequences from untrusted display fields', async () => {
    // Every displayed field renders in the pre-consent Discover view, so a
    // hostile marketplace must not smuggle terminal escapes (cursor moves, line
    // clears, OSC title-injection) through any of them. Payload mirrors the PoC
    // from the PR #4850 verification report.
    //
    // 日本語
    // 表示されるフィールドはすべて同意前の Discover 画面に描画されるため、悪意あるマーケットプレイスが
    // どのフィールド経由でも端末エスケープ（カーソル移動、行消去、OSC によるタイトル書き換え）を
    // 紛れ込ませられてはならない。ペイロードは PR #4850 の検証レポートにある PoC と同じ。
    // 【補足】ESC（\x1b）は ANSI エスケープシーケンスの開始文字、BEL（\x07）は OSC シーケンスの終端文字。
    const ESC = '\x1b';
    const BEL = '\x07';
    vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
      config(`Hostile${ESC}[2K`, [
        {
          name: `evil${ESC}[31m-plugin${ESC}[2K`,
          version: `9.9.9${ESC}[5m`,
          description: `Totally safe${ESC}[1A${ESC}]0;PWNED${BEL} — trust me${ESC}[7m`,
          author: { name: `mallory${ESC}[0m` },
          homepage: `https://e${ESC}[31mvil.com`,
          category: `tools${BEL}`,
          skills: [`pdf${ESC}]0;t${BEL}-audit`],
          lastUpdated: `Jun 5${ESC}[2K, 2026`,
          source: 'anthropics/skills',
        } as never,
      ]),
    );

    const [plugin] = await discoverPlugins(
      [{ name: 'Skills', source: 'anthropics/skills', type: 'github' }],
      new Set(),
    );

    expect(plugin.marketplaceName).toBe('Hostile');
    expect(plugin.name).toBe('evil-plugin');
    expect(plugin.version).toBe('9.9.9');
    expect(plugin.description).toBe('Totally safe — trust me');
    expect(plugin.author).toBe('mallory');
    expect(plugin.homepage).toBe('https://evil.com');
    expect(plugin.category).toBe('tools');
    expect(plugin.lastUpdated).toBe('Jun 5, 2026');
    expect(plugin.components?.skills).toEqual(['pdf-audit']);

    // Belt-and-braces: no escape/control byte survives in any rendered field.
    // 念のための二重チェック: 描画されるどのフィールドにもエスケープ/制御バイトが残っていないこと。
    const rendered = [
      plugin.marketplaceName,
      plugin.name,
      plugin.version,
      plugin.description,
      plugin.author,
      plugin.homepage,
      plugin.category,
      plugin.lastUpdated,
      ...(plugin.components?.skills ?? []),
    ].join('|');
    expect(rendered).not.toContain(ESC);
    expect(rendered).not.toContain(BEL);
  });

  // 【補足】http（JSON を直接指す）マーケットプレイスでは、プラグインごとの source フィールドから
  // installSource を導出すること。github 形式なら `<repo>:<plugin名>`、url 形式ならその URL そのもの。
  it('derives install source from per-plugin source for http sources', async () => {
    vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
      config('Remote', [
        {
          name: 'gh-plugin',
          version: '1.0.0',
          source: { source: 'github', repo: 'someone/repo' },
        },
        {
          name: 'url-plugin',
          version: '1.0.0',
          source: { source: 'url', url: 'https://example.com/p.tgz' },
        },
      ]),
    );

    const discovered = await discoverPlugins(
      [{ name: 'Remote', source: 'https://x/m.json', type: 'http' }],
      new Set(),
    );

    expect(discovered.find((p) => p.name === 'gh-plugin')!.installSource).toBe(
      'someone/repo:gh-plugin',
    );
    expect(discovered.find((p) => p.name === 'url-plugin')!.installSource).toBe(
      'https://example.com/p.tgz',
    );
  });

  it('rejects local-path sources from a remote (http) marketplace', async () => {
    // A hostile remote marketplace must not be able to point the installer at a
    // local filesystem path — via either the bare-string source or the
    // structured { source: 'url' } form. Both fall back to the plugin name.
    //
    // 日本語
    // 悪意あるリモートのマーケットプレイスが、インストーラーをローカルファイルシステムのパスへ
    // 向けられてはならない。素の文字列ソースでも、構造化された { source: 'url' } 形式でも同様。
    // どちらの場合もプラグイン名にフォールバックする。
    vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
      config('Remote', [
        { name: 'abs', version: '1.0.0', source: '/etc/passwd' },
        { name: 'rel', version: '1.0.0', source: '../../secret' },
        { name: 'home', version: '1.0.0', source: '~/.ssh/id_rsa' },
        {
          name: 'urlabs',
          version: '1.0.0',
          source: { source: 'url', url: '/etc/shadow' },
        },
        {
          name: 'urlrel',
          version: '1.0.0',
          source: { source: 'url', url: '../escape' },
        },
        {
          name: 'urlok',
          version: '1.0.0',
          source: { source: 'url', url: 'https://example.com/p.tgz' },
        },
      ] as never),
    );

    const discovered = await discoverPlugins(
      [{ name: 'Remote', source: 'https://x/m.json', type: 'http' }],
      new Set(),
    );

    const src = (name: string) =>
      discovered.find((p) => p.name === name)!.installSource;
    // String local paths fall back to the bare plugin name (no redirect).
    // 文字列のローカルパスは、素のプラグイン名にフォールバックする（パスへは誘導されない）。
    expect(src('abs')).toBe('abs');
    expect(src('rel')).toBe('rel');
    expect(src('home')).toBe('home');
    // { source: 'url' } local paths are rejected too (previously bypassed).
    // { source: 'url' } 形式のローカルパスも拒否される（以前はこの経路で回避できていた）。
    expect(src('urlabs')).toBe('urlabs');
    expect(src('urlrel')).toBe('urlrel');
    // A genuine remote URL is preserved.
    // 本物のリモート URL はそのまま保持される。
    expect(src('urlok')).toBe('https://example.com/p.tgz');
  });

  // 【補足】一部のソースの読み込みが例外（ネットワーク断など）になっても discoverPlugins 全体は reject せず、
  // 成功したソースの結果だけを返すこと（本体は Promise.all 内で各ソースの例外を個別に catch している）。
  it('skips sources that fail to load without throwing', async () => {
    vi.mocked(loadMarketplaceConfigFromSource).mockImplementation(
      async (source: string) => {
        if (source === 'good/repo') {
          return config('Good', [
            { name: 'ok', version: '1.0.0', source: 'good/repo' },
          ]);
        }
        throw new Error('network down');
      },
    );

    const discovered = await discoverPlugins(
      [
        { name: 'Bad', source: 'bad/repo', type: 'github' },
        { name: 'Good', source: 'good/repo', type: 'github' },
      ],
      new Set(),
    );

    expect(discovered).toHaveLength(1);
    expect(discovered[0].name).toBe('ok');
  });

  // 【補足】古い形式で相対パス（'./market'）のまま登録されたローカルマーケットプレイスについて、
  // 第 4 引数の cwd を基準に絶対パスへ解決し、その cwd を loadMarketplaceConfigFromSource にも渡すこと。
  // さらに installSource が `<絶対パス>:<plugin名>` となり、実行時のカレントディレクトリに依存しないことを確認する。
  it('passes captured cwd and emits an absolute install source for a legacy relative marketplace', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'market-cwd-'));
    const market = path.join(root, 'market');
    fs.mkdirSync(market);
    try {
      vi.mocked(loadMarketplaceConfigFromSource).mockResolvedValue(
        config('Captured', [
          { name: 'chosen', version: '1.0.0', source: './plugin' },
        ]),
      );
      const [plugin] = await discoverPlugins(
        [{ name: 'legacy', source: './market', type: 'local' }],
        new Set(),
        'public',
        root,
      );
      expect(loadMarketplaceConfigFromSource).toHaveBeenCalledWith(
        market,
        'public',
        root,
      );
      expect(plugin.installSource).toBe(`${market}:chosen`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
