/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: installedPluginsManager.ts（インストール済みプラグイン台帳
// installed_plugins_v2.json の読み書き）のテスト。主に次の観点を検証する:
//   1. V2 ファイル分離プロトコル: 旧 installed_plugins.json（兄弟製品の IDE と共有）から CLI 形式の
//      エントリだけを移行し、旧ファイルには決して書き込まないこと。
//   2. 壊れたエントリがあっても正常なエントリを救出する「しなやかな読み込み」。
//   3. 複数プロセスが同時に書き換える状況での安全性（古いキャッシュで上書きしない）。
//   4. 読めないファイル・壊れた JSON 時の挙動、診断ログ、プロセス間のキャッシュ鮮度判定。
// すべて実ファイルを一時ディレクトリに作って検証する（fs はモックしない）。
import { ENV_PLUGIN_CACHE_DIR } from "../../config/brand.js";

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runLogger } from '../../utils/runLogger.js';

import {
  addPluginInstallation,
  invalidateInstalledPluginsCache,
  loadInstalledPluginsFromDisk,
  removeAllPluginsForMarketplace,
  removePluginInstallation,
} from './installedPluginsManager.js';

// `pluginDirectories.getPluginsDirectory()` reads ENV_PLUGIN_CACHE_DIR
// before falling back to ~/.qwen/plugins; override it per-test so we never
// touch the real home dir.
//
// 日本語
// `pluginDirectories.getPluginsDirectory()` は ~/.qwen/plugins にフォールバックする前に
// 環境変数 ENV_PLUGIN_CACHE_DIR を読む。テストごとにこれを上書きし、実際のホームディレクトリに
// 決して触れないようにする。


let workspaceRoot: string;
let pluginsDir: string;
const originalCacheDir = process.env[ENV_PLUGIN_CACHE_DIR];

function legacyPath(): string {
  return join(pluginsDir, 'installed_plugins.json');
}
function v2Path(): string {
  return join(pluginsDir, 'installed_plugins_v2.json');
}

// 【補足】chmod 0o000 で読み取り不可にしたファイルが、それでも読めるかを確認する。
// root 権限で実行していると権限を無視して読めてしまうため、その場合はテストを実質スキップする判定に使う。
function canStillRead(path: string): boolean {
  try {
    readFileSync(path, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

// 【補足】旧形式（version: 1）の installed_plugins.json を作るヘルパー。IDE が書く V1 形式の
// オブジェクトや、古い CLI が書いた配列形式を混在させて移行ロジックを試すのに使う。
function seedLegacy(plugins: Record<string, unknown>): void {
  writeFileSync(legacyPath(), JSON.stringify({ version: 1, plugins }));
}

// 【補足】CLI 専用の新形式 installed_plugins_v2.json を作るヘルパー。値はインストール記録の配列。
function seedV2(plugins: Record<string, unknown[]>): void {
  writeFileSync(v2Path(), JSON.stringify({ version: 2, plugins }));
}

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'iplugins-mgr-'));
  // pluginDirectories: getPluginsDirectory() returns env override directly.
  // pluginDirectories の getPluginsDirectory() は、環境変数による上書き値をそのまま返す。
  pluginsDir = workspaceRoot;
  process.env[ENV_PLUGIN_CACHE_DIR] = pluginsDir;
  mkdirSync(pluginsDir, { recursive: true });
  // 【補足】モジュール内キャッシュを毎回破棄し、前のテストの読み込み結果を持ち越さない。
  invalidateInstalledPluginsCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateInstalledPluginsCache();
  if (originalCacheDir === undefined) {
    delete process.env[ENV_PLUGIN_CACHE_DIR];
  } else {
    process.env[ENV_PLUGIN_CACHE_DIR] = originalCacheDir;
  }
  rmSync(workspaceRoot, { recursive: true, force: true });
});

// 【補足】V2 ファイル分離プロトコルのテスト群。旧ファイルは IDE の所有物なので CLI からは読み取り専用、
// CLI の書き込みはすべて V2 ファイルへ、という約束が守られているかを確認する。
describe('installedPluginsManager — V2 file split protocol', () => {
  it('migrates only array-shaped entries from legacy installed_plugins.json; leaves object entries alone', () => {
    // Legacy file with mixed shapes (sibling IDE writes V1 objects; an
    // older CLI build wrote V2 arrays).
    // 形が混在した旧ファイル（兄弟製品の IDE は V1 のオブジェクト形式で書き、
    // 古い CLI ビルドは V2 の配列形式で書いていた）。
    // 【補足】判定は「値が配列かどうか」という形だけで行い、中身は見ない。配列＝CLI 由来として移行する。
    seedLegacy({
      'cli-array@mp': [
        {
          scope: 'user',
          installPath: '/tmp/cli-array/1.0.0',
          version: '1.0.0',
        },
      ],
      'ide-object@mp': {
        scope: 'user',
        installPath: '/tmp/ide-object/1.0.0',
        version: '1.0.0',
        // IDE-specific fields the CLI wouldn't write — proof we didn't
        // misclassify by examining content.
        // CLI が書かない IDE 固有のフィールド。内容を見て誤分類していないことの証拠になる。
        ideOnlyField: 'whatever',
      },
    });

    const state = loadInstalledPluginsFromDisk();

    // Only the array entry was migrated.
    // 移行されたのは配列形式のエントリだけ。
    expect(Object.keys(state.plugins)).toEqual(['cli-array@mp']);
    expect(state.plugins['cli-array@mp']).toHaveLength(1);

    // V2 file was written with just the array entries.
    // V2 ファイルには配列形式のエントリだけが書き込まれた。
    const v2Content = readJson(v2Path()) as {
      version: number;
      plugins: Record<string, unknown[]>;
    };
    expect(v2Content.version).toBe(2);
    expect(Object.keys(v2Content.plugins)).toEqual(['cli-array@mp']);

    // Legacy file is bytewise untouched — IDE's object entry is intact.
    // 旧ファイルはバイト単位で無変更。IDE のオブジェクト形式エントリはそのまま残っている。
    const legacy = readJson(legacyPath()) as {
      plugins: Record<string, unknown>;
    };
    expect(legacy.plugins['ide-object@mp']).toMatchObject({
      ideOnlyField: 'whatever',
      installPath: '/tmp/ide-object/1.0.0',
    });
    // Legacy file still has the array entry too — we did NOT delete it from
    // the legacy file; only mirrored it into V2. This is intentional: the
    // legacy file is read-only from CLI's perspective.
    // 旧ファイルには配列エントリも残ったまま。旧ファイルから削除はせず、V2 へ複製しただけ。
    // これは意図的で、CLI から見て旧ファイルは読み取り専用だから。
    expect(Array.isArray(legacy.plugins['cli-array@mp'])).toBe(true);
  });

  // 【補足】追加・削除の書き込み先は V2 のみで、旧ファイルの内容（文字列）が前後で完全一致することを確認する。
  it('add/remove/update only writes to V2; never touches legacy installed_plugins.json', () => {
    seedLegacy({
      'ide@mp': { scope: 'user', installPath: '/ide', version: '1.0.0' },
    });
    const legacyBefore = readFileSync(legacyPath(), 'utf-8');

    addPluginInstallation('foo@mp', {
      scope: 'user',
      installPath: '/tmp/foo/1.0.0',
      version: '1.0.0',
    });

    expect(existsSync(v2Path())).toBe(true);
    const v2 = readJson(v2Path()) as {
      plugins: Record<string, unknown[]>;
    };
    expect(v2.plugins['foo@mp']).toBeDefined();

    // Remove + assert legacy unchanged.
    // 削除してから、旧ファイルが変わっていないことを確認する。
    removePluginInstallation('foo@mp', 'user');
    const legacyAfter = readFileSync(legacyPath(), 'utf-8');
    expect(legacyAfter).toBe(legacyBefore);
  });

  // 【補足】refreshPluginDisplayName() の検証: 表示名（displayName）を更新でき、installPath が一致しない
  // （別バージョンの）呼び出しは無視され、undefined を渡すとプロパティごと消えること。
  // 他のメタデータ（version）は変わらない。動的 import でテスト内から関数を取得している。
  it('persists, refreshes and clears a regular plugin display name without changing other metadata', async () => {
    const { refreshPluginDisplayName } = await import('./installedPluginsManager.js');
    addPluginInstallation('demo@mp', {
      scope: 'user', installPath: '/demo', version: '1', displayName: '旧名称',
    });
    refreshPluginDisplayName('demo@mp', '/demo', '新名称');
    expect((readJson(v2Path()) as { plugins: Record<string, unknown[]> }).plugins['demo@mp'][0]).toMatchObject({
      version: '1', displayName: '新名称',
    });
    refreshPluginDisplayName('demo@mp', '/different-version', '错误名称');
    expect(loadInstalledPluginsFromDisk().plugins['demo@mp'][0].displayName).toBe('新名称');
    refreshPluginDisplayName('demo@mp', '/demo', undefined);
    expect((readJson(v2Path()) as { plugins: Record<string, unknown[]> }).plugins['demo@mp'][0]).not.toHaveProperty('displayName');
  });

  // 【補足】managed スコープ（企業管理者が配布するプラグイン）の記録も V2 に書かれ、旧ファイルは作られない。
  it('writes managed (enterprise) entries to V2 file, not legacy', () => {
    addPluginInstallation('p@qoder-enterprise-acme', {
      scope: 'managed',
      installPath: '/cache/p/1.0.0',
      version: '1.0.0',
      orgId: 'acme',
      userVisible: true,
      userCanDisable: false,
      fileHash: 'sha256:abc',
      fileSize: 1,
    });

    const v2 = readJson(v2Path()) as {
      plugins: Record<string, unknown[]>;
    };
    expect(v2.plugins['p@qoder-enterprise-acme']).toBeDefined();
    expect(existsSync(legacyPath())).toBe(false);
  });

  // 【補足】移行は 1 回限り。V2 が存在すれば、旧ファイルが後から変わっても読み込まない（二重移行の防止）。
  it('once V2 exists, never re-reads legacy installed_plugins.json (even if it changes)', () => {
    seedV2({
      'only-v2@mp': [
        { scope: 'user', installPath: '/v2/path', version: '1.0.0' },
      ],
    });
    // Put a totally different array entry in the legacy file.
    // 旧ファイルにまったく別の配列エントリを入れておく。
    seedLegacy({
      'leaked-from-legacy@mp': [
        { scope: 'user', installPath: '/legacy/path', version: '1.0.0' },
      ],
    });

    const state = loadInstalledPluginsFromDisk();
    expect(Object.keys(state.plugins)).toEqual(['only-v2@mp']);
    expect(state.plugins['leaked-from-legacy@mp']).toBeUndefined();
  });

  // 【補足】旧ファイルの値が null・文字列・数値など想定外の形なら、移行対象から外す（例外にしない）。
  it('skips legacy entries with unexpected value shapes (null, string, number)', () => {
    seedLegacy({
      'good@mp': [
        { scope: 'user', installPath: '/good/1.0.0', version: '1.0.0' },
      ],
      'string-junk@mp': 'oops',
      'number-junk@mp': 42,
      'null-junk@mp': null,
    });

    const state = loadInstalledPluginsFromDisk();
    expect(Object.keys(state.plugins)).toEqual(['good@mp']);
  });

  // 【補足】配列形式でも V2 のスキーマ（zod による検証）に合わないエントリは移行しない。
  it('skips array entries that fail V2 schema (malformed)', () => {
    seedLegacy({
      'good@mp': [
        { scope: 'user', installPath: '/good/1.0.0', version: '1.0.0' },
      ],
      // Array, but the entry is missing required installPath → reject.
      // 配列ではあるが、必須の installPath が欠けている → 拒否。
      'bad@mp': [{ scope: 'user', version: '1.0.0' }],
    });

    const state = loadInstalledPluginsFromDisk();
    expect(state.plugins['good@mp']).toBeDefined();
    expect(state.plugins['bad@mp']).toBeUndefined();
  });

  // 【補足】CLI が知らないフィールド（IDE が付けた source など）も、ファイル全体の書き直しで消さないこと。
  // スキーマ検証で未知フィールドを捨ててしまうと、他製品のデータを壊すため。
  it('preserves unknown sibling-owned fields (e.g. source) across add/remove rewrites', () => {
    // Sibling IDE wrote entries carrying a `source` marker the CLI doesn't
    // model. These must survive a whole-state rewrite triggered by unrelated
    // install/uninstall operations.
    // 兄弟製品の IDE は、CLI がモデル化していない `source` マーカー付きのエントリを書いた。
    // これらは、無関係なインストール/アンインストールで起きる状態全体の書き直しを経ても残らなければならない。
    seedV2({
      'kept@mp': [
        {
          scope: 'user',
          installPath: '/kept/1.0.0',
          version: '1.0.0',
          source: 'marketplace',
        },
      ],
    });

    // Installing a different plugin rewrites the whole V2 file.
    // 別のプラグインをインストールすると、V2 ファイル全体が書き直される。
    addPluginInstallation('other@mp', {
      scope: 'user',
      installPath: '/other/1.0.0',
      version: '1.0.0',
    });

    let v2 = readJson(v2Path()) as {
      plugins: Record<string, Array<Record<string, unknown>>>;
    };
    expect(v2.plugins['kept@mp'][0]['source']).toBe('marketplace');

    // Uninstalling the unrelated plugin also rewrites the file — source stays.
    // 無関係なプラグインのアンインストールでもファイルは書き直されるが、source は残る。
    invalidateInstalledPluginsCache();
    removePluginInstallation('other@mp', 'user');

    v2 = readJson(v2Path()) as {
      plugins: Record<string, Array<Record<string, unknown>>>;
    };
    expect(v2.plugins['kept@mp'][0]['source']).toBe('marketplace');
  });

  // 【補足】removeAllPluginsForMarketplace() はマーケットプレイス削除時にそのマーケットプレイス由来の
  // プラグイン記録をまとめて消す。第 2 引数の除外関数（ホスト製品が管理するプラグインを判定）で true になった
  // 記録は残し、戻り値の removedPluginIds / orphanedPaths（後で消すべきキャッシュのパス）にも含めない。
  it('preserves manager-excluded records and paths during marketplace-wide removal', () => {
    const owned = [
      {
        scope: 'user',
        installPath: '/host/owned',
        version: '1',
        source: 'host-marker',
      },
    ];
    seedV2({
      'host-owned@mp': owned,
      'ordinary@mp': [
        { scope: 'user', installPath: '/cli/ordinary', version: '1' },
      ],
    });
    const result = removeAllPluginsForMarketplace(
      'mp',
      (id) => id === 'host-owned@mp',
    );
    expect(result).toEqual({
      removedPluginIds: ['ordinary@mp'],
      orphanedPaths: ['/cli/ordinary'],
    });
    expect(readJson(v2Path())).toEqual({
      version: 2,
      plugins: { 'host-owned@mp': owned },
    });
  });

  // 【補足】除外関数を渡さなければ、該当マーケットプレイスの記録はすべて削除される。
  // `?.` はオプショナルチェーン（戻り値が null なら undefined を返す。Java の null チェックの省略形）。
  it('removes every matching record when no product exclusion is supplied', () => {
    seedV2({
      'host-owned@host-market': [
        { scope: 'user', installPath: '/host/owned', version: '1' },
      ],
      'ordinary@host-market': [
        { scope: 'user', installPath: '/cli/ordinary', version: '1' },
      ],
    });
    expect(
      removeAllPluginsForMarketplace('host-market')?.removedPluginIds,
    ).toEqual(['host-owned@host-market', 'ordinary@host-market']);
    expect(loadInstalledPluginsFromDisk().plugins).toEqual({});
  });

  // 【補足】どちらのファイルもなければ空状態を返し、読み込みだけでファイルを作らないこと。
  it('returns empty state when neither V2 nor legacy file exists', () => {
    const state = loadInstalledPluginsFromDisk();
    expect(state).toEqual({ version: 2, plugins: {} });
    expect(existsSync(v2Path())).toBe(false);
  });
});

// 【補足】V2 ファイルの一部が不正でも、全体を捨てずに正しい部分を救出できるかを検証するテスト群。
// 全体を捨てると、1 件の不正データで全プラグインが「未インストール」扱いになってしまう。
describe('installedPluginsManager — resilient V2 load', () => {
  it("loads legacy QoderCLI ids whose marketplace segment contains '/'", () => {
    // Old marketplace-add flows used the source string as the marketplace
    // identity, before manifest-name normalization was added.
    // 古いマーケットプレイス追加処理は、マニフェスト名による正規化が導入される前、
    // ソース文字列（例: thedotmack/claude-mem）をそのままマーケットプレイスの識別子に使っていた。
    // 【補足】そのため ID に '/' を含む古い記録も読み込めなければならない（後方互換）。
    seedV2({
      'claude-mem@thedotmack/claude-mem': [
        { scope: 'user', installPath: '/cache/claude-mem', version: '1.0.0' },
      ],
      'normal@mp': [
        { scope: 'user', installPath: '/cache/normal', version: '2.0.0' },
      ],
    });

    const state = loadInstalledPluginsFromDisk();

    expect(Object.keys(state.plugins).sort()).toEqual([
      'claude-mem@thedotmack/claude-mem',
      'normal@mp',
    ]);
    expect(state.plugins['claude-mem@thedotmack/claude-mem']).toHaveLength(1);
  });

  // 【補足】キー（プラグイン ID）が不正なものだけ飛ばし、正しいものは残す。読み込みでファイルは書き換えない。
  it('salvages valid entries when a single key is invalid, instead of starting fresh', () => {
    seedV2({
      'good@mp': [
        { scope: 'user', installPath: '/cache/good', version: '1.0.0' },
      ],
      // Space in the plugin name → rejected by PluginIdSchema.
      // プラグイン名に空白 → PluginIdSchema で拒否される。
      'bad id@mp': [
        { scope: 'user', installPath: '/cache/bad', version: '1.0.0' },
      ],
    });
    const rawBefore = readFileSync(v2Path(), 'utf-8');

    const state = loadInstalledPluginsFromDisk();

    // Valid entry survives; only the offending key is skipped.
    // 正しいエントリは残り、問題のキーだけが飛ばされる。
    expect(Object.keys(state.plugins)).toEqual(['good@mp']);
    // Load never rewrites the file — the invalid key stays on disk.
    // 読み込みは決してファイルを書き直さない。不正なキーもディスク上には残る。
    expect(readFileSync(v2Path(), 'utf-8')).toBe(rawBefore);
  });

  // 【補足】キーは正しいが値（記録の中身）が不正な場合も、そのキーだけを飛ばす。
  it('salvages valid keys when another key has a malformed entry value', () => {
    seedV2({
      'good@mp': [
        { scope: 'user', installPath: '/cache/good', version: '1.0.0' },
      ],
      // Missing required installPath → entry schema rejects.
      // 必須の installPath がない → エントリのスキーマで拒否される。
      'broken-entry@mp': [{ scope: 'user', version: '1.0.0' }],
    });

    const state = loadInstalledPluginsFromDisk();
    expect(Object.keys(state.plugins)).toEqual(['good@mp']);
  });

  // 【補足】ただしルートの形そのもの（version: 2 でない等）が違う場合は救出せず、空状態から始める。
  it('still starts fresh when the V2 root shape is not a v2 state', () => {
    writeFileSync(
      v2Path(),
      JSON.stringify({ version: 3, plugins: { 'x@mp': [] } }),
    );
    const state = loadInstalledPluginsFromDisk();
    expect(state).toEqual({ version: 2, plugins: {} });
  });
});

// 【補足】複数プロセス（別の CLI、IDE、デーモン）が同じファイルを書き換える前提での安全性テスト。
// 書き込み前に必ずディスクから最新状態を読み直す（loadInstalledPluginsFresh）設計を検証する。
describe('installedPluginsManager — concurrent write safety', () => {
  it('does not resurrect an entry another process removed', () => {
    seedV2({
      'keeper@mp': [
        { scope: 'user', installPath: '/cache/keeper/1.0.0', version: '1.0.0' },
      ],
      'removed-elsewhere@mp': [
        { scope: 'user', installPath: '/cache/removed/1.0.0', version: '1.0.0' },
      ],
    });

    // Pull both entries into this process's cache, the way any read-only
    // listing would.
    // 読み取り専用の一覧表示と同じように、両方のエントリをこのプロセスのキャッシュに読み込む。
    expect(
      Object.keys(loadInstalledPluginsFromDisk().plugins).sort(),
    ).toEqual(['keeper@mp', 'removed-elsewhere@mp']);

    // Another process uninstalls one of them.
    // 別のプロセスがそのうち 1 つをアンインストールする（ファイルを直接書き換えて再現）。
    seedV2({
      'keeper@mp': [
        { scope: 'user', installPath: '/cache/keeper/1.0.0', version: '1.0.0' },
      ],
    });

    // A write in this process must not carry the stale snapshot back to disk.
    // このプロセスでの書き込みが、古いスナップショットをディスクに書き戻してはならない
    // （書き戻すと、削除されたはずの removed-elsewhere@mp が「復活」してしまう）。
    addPluginInstallation('newcomer@mp', {
      scope: 'user',
      installPath: '/cache/newcomer/1.0.0',
      version: '1.0.0',
    });

    const onDisk = readJson(v2Path()) as {
      plugins: Record<string, unknown[]>;
    };
    expect(Object.keys(onDisk.plugins).sort()).toEqual([
      'keeper@mp',
      'newcomer@mp',
    ]);
  });

  // 【補足】削除も同様に、キャッシュではなくディスク上の最新状態を基準に行う。
  // キャッシュ基準だと、他プロセスが追加した b@mp が消えてしまう。
  it('removal targets the current on-disk state, not a cached snapshot', () => {
    seedV2({
      'a@mp': [
        { scope: 'user', installPath: '/cache/a/1.0.0', version: '1.0.0' },
      ],
    });
    loadInstalledPluginsFromDisk();

    // Another process installs something new.
    // 別のプロセスが新しいプラグインをインストールする。
    seedV2({
      'a@mp': [
        { scope: 'user', installPath: '/cache/a/1.0.0', version: '1.0.0' },
      ],
      'b@mp': [
        { scope: 'user', installPath: '/cache/b/2.0.0', version: '2.0.0' },
      ],
    });

    expect(removePluginInstallation('a@mp', 'user')).toBe(true);

    const onDisk = readJson(v2Path()) as {
      plugins: Record<string, unknown[]>;
    };
    expect(Object.keys(onDisk.plugins)).toEqual(['b@mp']);
  });

  // 【補足】無関係な書き込みでファイル全体を書き直しても、企業管理プラグインのメタデータ
  // （orgId、userCanDisable、fileHash など）が欠落しないことを確認する。
  it('preserves enterprise metadata when rewriting a managed entry', () => {
    seedV2({
      'ent@qoder-enterprise-acme': [
        {
          scope: 'managed',
          installPath: '/cache/ent/1.0.0',
          version: '1.0.0',
          orgId: 'acme',
          userVisible: true,
          userCanDisable: false,
          fileHash: 'sha256:abc',
          fileSize: 42,
        },
      ],
    });

    addPluginInstallation('other@mp', {
      scope: 'user',
      installPath: '/cache/other/1.0.0',
      version: '1.0.0',
    });

    const onDisk = readJson(v2Path()) as {
      plugins: Record<string, Array<Record<string, unknown>>>;
    };
    expect(onDisk.plugins['ent@qoder-enterprise-acme'][0]).toMatchObject({
      scope: 'managed',
      orgId: 'acme',
      userVisible: true,
      userCanDisable: false,
      fileHash: 'sha256:abc',
      fileSize: 42,
    });
  });
});

// 【補足】ファイルが権限などで読めない場合のテスト群。読めないのを「空」とみなして書き込むと、
// 既存の全記録を消してしまうため、書き込み自体を中止することを検証する。
describe('installedPluginsManager — unreadable state file', () => {
  it('abandons the write instead of erasing every record', () => {
    seedV2({
      'a@mp': [
        { scope: 'user', installPath: '/cache/a/1.0.0', version: '1.0.0' },
      ],
      'b@mp': [
        { scope: 'user', installPath: '/cache/b/1.0.0', version: '1.0.0' },
      ],
    });

    // Unreadable, but the parent dir stays writable — an atomic
    // write-then-rename would happily replace the file it could not read.
    // ファイルは読めないが、親ディレクトリは書き込み可能なまま。アトミック書き込み
    // （一時ファイルに書いてからリネーム）は、読めなかったファイルでも平然と置き換えてしまう。
    chmodSync(v2Path(), 0o000);
    if (canStillRead(v2Path())) return; // running as root; nothing to assert （root で実行中なので検証できない）

    addPluginInstallation('c@mp', {
      scope: 'user',
      installPath: '/cache/c/1.0.0',
      version: '1.0.0',
    });
    expect(removePluginInstallation('a@mp', 'user')).toBe(false);

    chmodSync(v2Path(), 0o600);
    invalidateInstalledPluginsCache();
    expect(Object.keys(loadInstalledPluginsFromDisk().plugins).sort()).toEqual([
      'a@mp',
      'b@mp',
    ]);
  });

  // 【補足】書き込みを中止したとき、成功したふりをせず呼び出し元に失敗を伝えること
  // （addPluginInstallation は false、removeAllPluginsForMarketplace は null を返す）。
  it('reports the failure instead of pretending the write landed', () => {
    seedV2({
      'a@mp': [
        { scope: 'user', installPath: '/cache/a/1.0.0', version: '1.0.0' },
      ],
    });
    chmodSync(v2Path(), 0o000);
    if (canStillRead(v2Path())) return; // running as root; nothing to assert （root で実行中なので検証できない）

    expect(
      addPluginInstallation('c@mp', {
        scope: 'user',
        installPath: '/cache/c/1.0.0',
        version: '1.0.0',
      }),
    ).toBe(false);
    // null, not an empty result: callers must not read this as "no plugins".
    // 空の結果ではなく null。呼び出し側がこれを「プラグインなし」と読み違えてはならない。
    expect(removeAllPluginsForMarketplace('mp')).toBeNull();

    chmodSync(v2Path(), 0o600);
  });
});

// 【補足】ファイルは読めるが JSON として壊れている場合は、読めない場合と違い書き込みを許す。
// 壊れた内容に守るべきデータはなく、書き込みを止めると永久に回復できなくなるため。
describe('installedPluginsManager — corrupt JSON', () => {
  it('still lets a write through when the file cannot be parsed at all', () => {
    writeFileSync(v2Path(), '{ this is not json');

    addPluginInstallation('fresh@mp', {
      scope: 'user',
      installPath: '/cache/fresh/1.0.0',
      version: '1.0.0',
    });

    const onDisk = readJson(v2Path()) as {
      plugins: Record<string, unknown[]>;
    };
    expect(Object.keys(onDisk.plugins)).toEqual(['fresh@mp']);
  });
});

// 【補足】describe 名（中国語）の訳: 「インストール台帳の診断」。
describe('安装登记诊断', () => {
  // 【補足】it 名の訳: 「インストール・アンインストールのログには理由とローカルの実行主体（pid / threadId）を
  // 記録し、プラグイン ID やパスは含めない」。診断ログに利用者の私的な情報を漏らさないためのテスト。
  it('安装与卸载日志记录原因和本地执行身份，不包含插件身份或路径', () => {
    const log = vi.spyOn(runLogger, 'log');
    addPluginInstallation('private-plugin@private-market', {
      scope: 'user',
      installPath: join(workspaceRoot, 'private-content'),
      version: '1.0',
    });
    removePluginInstallation('private-plugin@private-market', 'user');
    const writes = log.mock.calls.filter(
      ([message]) => message === '[InstalledPlugins] State write',
    );
    expect(writes).toContainEqual([
      '[InstalledPlugins] State write',
      expect.objectContaining({
        event: 'begin',
        reason: 'plugin-install',
        pid: expect.any(Number),
        threadId: expect.any(Number),
      }),
    ]);
    expect(writes).toContainEqual([
      '[InstalledPlugins] State write',
      expect.objectContaining({
        event: 'complete',
        reason: 'plugin-uninstall',
      }),
    ]);
    expect(JSON.stringify(writes)).not.toContain('private-plugin');
    expect(JSON.stringify(writes)).not.toContain(workspaceRoot);
  });

  // 【補足】it 名の訳: 「空ファイルと不完全な JSON の読み込み診断でも、従来どおり空状態へのフォールバックを保つ」。
  // 読み込み失敗時に warn ログ（エラー種別・バイト数・空かどうか・更新時刻）を出しつつ、結果は空状態になることを確認。
  it('空文件与不完整 JSON 的读取诊断保持原有空状态降级', () => {
    const warn = vi.spyOn(runLogger, 'warn');
    for (const content of ['', '{"version":2,']) {
      writeFileSync(v2Path(), content);
      invalidateInstalledPluginsCache();
      expect(loadInstalledPluginsFromDisk()).toEqual({
        version: 2,
        plugins: {},
      });
      expect(warn).toHaveBeenCalledWith(
        '[InstalledPlugins] State read failed',
        expect.objectContaining({
          errorCode: 'JSON_INVALID',
          readByteLength: Buffer.byteLength(content),
          empty: content.length === 0,
          mtimeMs: expect.any(Number),
        }),
      );
    }
  });
});

describe('installedPluginsManager — cross-process cache freshness', () => {
  // daemon 常驻进程里，installed_plugins_v2.json 的写者可以在别的进程（app main
  // 插件事务、sibling IDE）。它们没有通道调 invalidateInstalledPluginsCache()，
  // 读侧指纹自校验是唯一的失效通道：下列用例全程不显式 invalidate。
  //
  // 日本語
  // 常駐するデーモンプロセスでは、installed_plugins_v2.json を書き込む主体が別プロセス（アプリ本体の
  // プラグイン処理や兄弟製品の IDE）にいることがある。それらには invalidateInstalledPluginsCache() を
  // 呼ぶ手段がないため、読み込み側でのディスク指紋（mtime + size）の自己チェックが唯一の無効化手段になる。
  // 以下のテストは一貫して明示的な invalidate を呼ばない。
  // 【補足】外部プロセスが V2 を書き換えたら、invalidate なしでも次の読み込みで新しい内容が見える。
  it('external V2 rewrite invalidates the cache without an explicit invalidate', () => {
    seedV2({ 'a@mp': [{ scope: 'user', installPath: '/cache/a/1.0.0' }] });
    expect(Object.keys(loadInstalledPluginsFromDisk().plugins)).toEqual([
      'a@mp',
    ]);

    seedV2({
      'a@mp': [{ scope: 'user', installPath: '/cache/a/1.0.0' }],
      'b@mp': [{ scope: 'user', installPath: '/cache/b/1.0.0' }],
    });

    expect(
      Object.keys(loadInstalledPluginsFromDisk().plugins).sort(),
    ).toEqual(['a@mp', 'b@mp']);
  });

  // 【補足】「ファイルなし（空状態）」をキャッシュした後に外部で V2 が作られても検知できる。
  it('external V2 creation invalidates a cached empty state', () => {
    expect(loadInstalledPluginsFromDisk().plugins).toEqual({});

    seedV2({ 'a@mp': [{ scope: 'user', installPath: '/cache/a/1.0.0' }] });

    expect(Object.keys(loadInstalledPluginsFromDisk().plugins)).toEqual([
      'a@mp',
    ]);
  });

  // 【補足】V2 がまだない間は旧ファイルの変化も指紋の対象で、外部書き込みが反映される。
  it('external legacy write is picked up while V2 is still absent', () => {
    expect(loadInstalledPluginsFromDisk().plugins).toEqual({});

    seedLegacy({ 'a@mp': [{ scope: 'user', installPath: '/cache/a/1.0.0' }] });

    expect(Object.keys(loadInstalledPluginsFromDisk().plugins)).toEqual([
      'a@mp',
    ]);
  });

  // 【補足】逆に両ファイルが変わっていなければキャッシュを再利用する。toBe は参照の同一性（Java の ==）を検査。
  it('keeps the cached snapshot while both protocol files are untouched', () => {
    seedV2({ 'a@mp': [{ scope: 'user', installPath: '/cache/a/1.0.0' }] });
    const first = loadInstalledPluginsFromDisk();
    const second = loadInstalledPluginsFromDisk();
    expect(second).toBe(first);
  });
});
