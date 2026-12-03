/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_OUTPUT_STYLE_NAME,
  BUILTIN_OUTPUT_STYLES,
} from './builtin.js';
import { loadOutputStylesFromDir } from './loader.js';
import {
  getAvailableOutputStyleDefinitions,
  getAvailableOutputStyles,
  getAllOutputStyles,
  resolveOutputStyleWithForce,
} from './resolve.js';
import { CONFIG_DIR } from '../../utils/paths.js';
import type { LoadedPlugin } from '../../plugins/types.js';
import type { OutputStyleConfig } from './types.js';

// 【補足】このファイルの役割: 出力スタイル（output style）機能の単体テスト。
// 出力スタイルとは、システムプロンプトに追加して応答の書き方を変える指示セット
// （例: 組み込みの Explanatory=解説多め、Learning=学習向け）。次の出所があり、名前で選択される:
// - built-in: 組み込み（builtin.ts）。'default' は「追加指示なし」を表し値は null
// - product: 製品側が提供する組み込み扱いのスタイル（isUserVisible=false なら一覧に出ない隠しスタイル）
// - userSettings / projectSettings: ユーザーやプロジェクトの設定ディレクトリ配下の output-styles/*.md
// - plugin: プラグインが提供するもの（名前は「プラグイン名:スタイル名」で名前空間付け）
// 検証対象: loader.ts（Markdown ファイルの読み込み）と resolve.ts（一覧の合成・名前解決・強制スタイル）。
// 解決結果は prompts/sections などでシステムプロンプトに反映される【推測】。

// 【補足】以下はテスト用ヘルパー:
// - mkTmpWorkspace(): 一時的な作業ディレクトリを作る
// - writeStyle(): スタイル定義の Markdown（先頭に --- で囲んだ YAML フロントマター）を書き出す
// - fakeLoadedPlugin(): output-styles ディレクトリを持つ偽のプラグイン情報を作る
// - productStyle(): 製品提供スタイルの設定オブジェクトを作る（Partial<T> は T の全項目を省略可能にした型）
function mkTmpWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'outputstyle-test-'));
}

function writeStyle(dir: string, fileName: string, content: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), content, 'utf-8');
}

function fakeLoadedPlugin(
  name: string,
  outputStylesPath?: string,
): LoadedPlugin {
  return {
    name,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    manifest: { name, version: 'local', description: '' } as any,
    path: outputStylesPath ? path.dirname(outputStylesPath) : '/fake',
    source: 'local',
    repository: 'local',
    enabled: true,
    outputStylesPath,
  };
}

function productStyle(
  name: string,
  overrides: Partial<OutputStyleConfig> = {},
): OutputStyleConfig {
  return {
    name,
    source: 'built-in',
    description: `${name} description`,
    prompt: `${name} body`,
    ...overrides,
  };
}

// Shared fixture scaffolding: gives every test its own tmp cwd plus a
// separate tmp home used as the "user" settings root.
//
// 日本語
// 共通のテスト用足場: 各テストに専用の一時カレントディレクトリ（プロジェクト側）と、
// 「ユーザー」設定のルートとして使う別の一時ホームディレクトリを用意する。
interface TestFixtures {
  tmpCwd: string;
  tmpHome: string;
}

function setupFixtures(): TestFixtures {
  const tmpCwd = mkTmpWorkspace();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'outputstyle-home-'));
  return { tmpCwd, tmpHome };
}

function teardownFixtures(f: TestFixtures): void {
  fs.rmSync(f.tmpCwd, { recursive: true, force: true });
  fs.rmSync(f.tmpHome, { recursive: true, force: true });
}

// 【補足】組み込みスタイルの定義そのものを確認: default は null（追加指示なし）、
// Explanatory / Learning は built-in として正しい本文を持つ。
describe('built-in output styles', () => {
  it('has default as null', () => {
    expect(BUILTIN_OUTPUT_STYLES[DEFAULT_OUTPUT_STYLE_NAME]).toBeNull();
  });

  it('exposes Explanatory and Learning with well-formed configs', () => {
    const explanatory = BUILTIN_OUTPUT_STYLES['Explanatory'];
    expect(explanatory).not.toBeNull();
    expect(explanatory?.source).toBe('built-in');
    expect(explanatory?.keepCodingInstructions).toBe(true);
    expect(explanatory?.prompt).toContain('Explanatory Style Active');

    const learning = BUILTIN_OUTPUT_STYLES['Learning'];
    expect(learning).not.toBeNull();
    expect(learning?.source).toBe('built-in');
    expect(learning?.prompt).toContain('Learning Style Active');
  });
});

// 【補足】複数の出所のスタイルを 1 つの一覧に合成する際の優先順位と、名前解決の規則を検証する。
describe('output style merging', () => {
  let tmpCwd: string;
  let fixtures: TestFixtures;

  beforeEach(() => {
    fixtures = setupFixtures();
    tmpCwd = fixtures.tmpCwd;
  });

  afterEach(() => teardownFixtures(fixtures));

  it('merges built-ins + injected project styles', async () => {
    const dir = path.join(tmpCwd, CONFIG_DIR, 'output-styles');
    writeStyle(dir, 'Mine.md', `---\nname: Mine\n---\nBody.`);
    const resourceOutputStyles = await loadOutputStylesFromDir(
      dir,
      'projectSettings',
    );
    const all = await getAllOutputStyles({ resourceOutputStyles });
    expect(all['default']).toBeNull();
    expect(all['Explanatory']).not.toBeNull();
    expect(all['Learning']).not.toBeNull();
    expect(all['Mine']?.source).toBe('projectSettings');
  });

  // 【補足】同名ならプロジェクト設定がユーザー設定に勝つ（より具体的な設定を優先する、という一般的な規則）。
  it('project-level styles override user-level on name collision', async () => {
    const userDir = path.join(fixtures.tmpHome, CONFIG_DIR, 'output-styles');
    writeStyle(
      userDir,
      'Shared.md',
      `---\nname: Shared\ndescription: user\n---\nuser body`,
    );
    const projectDir = path.join(tmpCwd, CONFIG_DIR, 'output-styles');
    writeStyle(
      projectDir,
      'Shared.md',
      `---\nname: Shared\ndescription: project\n---\nproject body`,
    );
    const userStyles = await loadOutputStylesFromDir(userDir, 'userSettings');
    const projectStyles = await loadOutputStylesFromDir(
      projectDir,
      'projectSettings',
    );
    const all = await getAllOutputStyles({
      resourceOutputStyles: [...userStyles, ...projectStyles],
    });
    expect(all['Shared']?.description).toBe('project');
    expect(all['Shared']?.source).toBe('projectSettings');
  });

  // 【補足】ただし「定義の一覧」（getAvailableOutputStyleDefinitions）では、同名でも両方を残す。
  // どこに何が定義されているかを UI などで見せる用途のため、上書きで消してはいけない。
  it('preserves same-name project and user definitions for discovery', async () => {
    const userDir = path.join(fixtures.tmpHome, CONFIG_DIR, 'output-styles');
    writeStyle(
      userDir,
      'Shared.md',
      `---\nname: Shared\ndescription: user\n---\nuser body`,
    );
    const projectDir = path.join(tmpCwd, CONFIG_DIR, 'output-styles');
    writeStyle(
      projectDir,
      'Shared.md',
      `---\nname: Shared\ndescription: project\n---\nproject body`,
    );
    const userStyles = await loadOutputStylesFromDir(userDir, 'userSettings');
    const projectStyles = await loadOutputStylesFromDir(
      projectDir,
      'projectSettings',
    );

    const definitions = await getAvailableOutputStyleDefinitions({
      resourceOutputStyles: [...userStyles, ...projectStyles],
    });
    const sharedDefinitions = definitions.filter(
      (style) => style.name === 'Shared',
    );

    expect(sharedDefinitions).toHaveLength(2);
    expect(sharedDefinitions.map((style) => style.source)).toEqual([
      'userSettings',
      'projectSettings',
    ]);
  });

  it('returns null for default / unknown / undefined', async () => {
    expect(await resolveOutputStyleWithForce(undefined)).toBeNull();
    expect(await resolveOutputStyleWithForce('default')).toBeNull();
    expect(await resolveOutputStyleWithForce('does-not-exist')).toBeNull();
  });

  it('resolves a built-in by name', async () => {
    const learning = await resolveOutputStyleWithForce('Learning');
    expect(learning).not.toBeNull();
    expect(learning?.source).toBe('built-in');
  });

  // 【補足】隠し製品スタイル（isUserVisible: false）は、正確な名前を指定すれば使えるが、
  // 選択肢の一覧（available / definitions）には載らないこと。
  it('resolves a hidden product style by exact name without advertising it', async () => {
    const productOutputStyles = [
      productStyle('Product-Hidden', {
        isUserVisible: false,
        keepCodingInstructions: true,
        prompt: 'hidden product body',
      }),
    ];

    const resolved = await resolveOutputStyleWithForce('Product-Hidden', {
      productOutputStyles,
    });
    const available = await getAvailableOutputStyles({ productOutputStyles });
    const definitions = await getAvailableOutputStyleDefinitions({
      productOutputStyles,
    });

    expect(resolved?.name).toBe('Product-Hidden');
    expect(resolved?.prompt).toBe('hidden product body');
    expect(available['Product-Hidden']).toBeUndefined();
    expect(available[DEFAULT_OUTPUT_STYLE_NAME]).toBeNull();
    expect(available['Explanatory']).toBeDefined();
    expect(
      definitions.some((style) => style.name === 'Product-Hidden'),
    ).toBe(false);
  });

  // 【補足】プロジェクト側に同名のスタイルを置いても、隠し製品スタイルを上書きしたり一覧に露出させたりできないこと。
  // 外部ファイルで製品の内部用スタイルを乗っ取られないようにするため。
  it('does not allow external styles to expose or replace a hidden product style', async () => {
    const productOutputStyles = [
      productStyle('Product-Hidden', {
        isUserVisible: false,
        prompt: 'hidden product body',
      }),
    ];
    const projectDir = path.join(tmpCwd, CONFIG_DIR, 'output-styles');
    writeStyle(
      projectDir,
      'Product.md',
      `---\nname: Product-Hidden\n---\nexternal body`,
    );
    const resourceOutputStyles = await loadOutputStylesFromDir(
      projectDir,
      'projectSettings',
    );

    const resolved = await resolveOutputStyleWithForce('Product-Hidden', {
      productOutputStyles,
      resourceOutputStyles,
    });
    const available = await getAvailableOutputStyles({
      productOutputStyles,
      resourceOutputStyles,
    });
    const definitions = await getAvailableOutputStyleDefinitions({
      productOutputStyles,
      resourceOutputStyles,
    });

    expect(resolved?.source).toBe('built-in');
    expect(resolved?.prompt).toBe('hidden product body');
    expect(available['Product-Hidden']).toBeUndefined();
    expect(
      definitions.some((style) => style.name === 'Product-Hidden'),
    ).toBe(false);
  });

  // 【補足】一方、表示される製品スタイルは通常の組み込みと同じ扱いで、プロジェクト側の同名定義で上書きできる。
  it('treats visible product styles as built-ins that external styles may override', async () => {
    const productOutputStyles = [
      productStyle('Product-Visible', { prompt: 'product body' }),
    ];

    const available = await getAvailableOutputStyles({ productOutputStyles });
    expect(available['Product-Visible']?.source).toBe('built-in');
    expect(available['Product-Visible']?.prompt).toBe('product body');

    const projectDir = path.join(tmpCwd, CONFIG_DIR, 'output-styles');
    writeStyle(
      projectDir,
      'Visible.md',
      `---\nname: Product-Visible\ndescription: external\n---\nexternal body`,
    );
    const resourceOutputStyles = await loadOutputStylesFromDir(
      projectDir,
      'projectSettings',
    );

    const resolved = await resolveOutputStyleWithForce('Product-Visible', {
      productOutputStyles,
      resourceOutputStyles,
    });
    expect(resolved?.source).toBe('projectSettings');
    expect(resolved?.prompt).toContain('external body');
  });
});

// 【補足】loadOutputStylesFromDir() の名前付け規則: source が 'plugin' のときだけ
// 「プラグイン名:スタイル名」で名前空間を付け、他プラグインや利用者のスタイルと衝突しないようにする。
describe('extension-contributed output styles', () => {
  it('loadOutputStylesFromDir tags source=plugin and pluginName with namespace', async () => {
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-fixture-'));
    try {
      writeStyle(
        extDir,
        'Thing.md',
        `---\nname: Thing\ndescription: from ext\n---\nBody`,
      );
      const styles = await loadOutputStylesFromDir(extDir, 'plugin', 'my-ext');
      expect(styles).toHaveLength(1);
      expect(styles[0]?.name).toBe('my-ext:Thing');
      expect(styles[0]?.source).toBe('plugin');
      expect(styles[0]?.pluginName).toBe('my-ext');
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it('non-plugin styles are NOT namespaced', async () => {
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-fixture-'));
    try {
      writeStyle(extDir, 'MyStyle.md', `---\nname: MyStyle\n---\nBody`);
      const styles = await loadOutputStylesFromDir(extDir, 'userSettings');
      expect(styles).toHaveLength(1);
      expect(styles[0]?.name).toBe('MyStyle');
    } finally {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });
});

// 【補足】getAllOutputStyles({ plugins }) にプラグイン情報を渡したときの読み込み:
// outputStylesPath（ディレクトリ、サブディレクトリも再帰的に探索）と outputStylesPaths（個別ファイル）、
// および無効化されたプラグインを読み飛ばすことを検証する。
describe('plugin output styles via LoadedPlugin path', () => {
  let fixtures: TestFixtures;

  beforeEach(() => {
    fixtures = setupFixtures();
  });

  afterEach(() => teardownFixtures(fixtures));

  it('loads plugin output styles from LoadedPlugin outputStylesPath', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-os-'));
    const osDir = path.join(pluginDir, 'output-styles');
    try {
      writeStyle(
        osDir,
        'PlugStyle.md',
        `---\nname: PlugStyle\ndescription: from plugin\n---\nplugin body`,
      );
      const plugin = fakeLoadedPlugin('my-plugin', osDir);
      const all = await getAllOutputStyles({ plugins: [plugin] });
      expect(all['my-plugin:PlugStyle']).not.toBeNull();
      expect(all['my-plugin:PlugStyle']?.source).toBe('plugin');
      expect(all['my-plugin:PlugStyle']?.pluginName).toBe('my-plugin');
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });

  it('recursively loads plugin output styles from subdirectories', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-rec-'));
    const osDir = path.join(pluginDir, 'output-styles');
    try {
      writeStyle(osDir, 'TopLevel.md', `---\nname: TopLevel\n---\ntop body`);
      writeStyle(
        path.join(osDir, 'sub'),
        'Nested.md',
        `---\nname: Nested\n---\nnested body`,
      );
      const plugin = fakeLoadedPlugin('rec-plugin', osDir);
      const all = await getAllOutputStyles({ plugins: [plugin] });
      expect(all['rec-plugin:TopLevel']).not.toBeNull();
      expect(all['rec-plugin:Nested']).not.toBeNull();
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });

  it('disabled plugins are skipped', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-dis-'));
    const osDir = path.join(pluginDir, 'output-styles');
    try {
      writeStyle(osDir, 'Ghost.md', `---\nname: Ghost\n---\nbody`);
      const plugin = fakeLoadedPlugin('disabled', osDir);
      plugin.enabled = false;
      const all = await getAllOutputStyles({ plugins: [plugin] });
      expect(all['disabled:Ghost']).toBeUndefined();
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });

  it('loads a single-file output style declared via outputStylesPaths', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sf-'));
    const styleFile = path.join(pluginDir, 'extra.md');
    try {
      fs.writeFileSync(
        styleFile,
        `---\nname: ExtraStyle\ndescription: from manifest single file\n---\nextra body`,
      );
      const plugin = fakeLoadedPlugin('sf-plugin');
      plugin.outputStylesPaths = [styleFile];
      const all = await getAllOutputStyles({ plugins: [plugin] });
      expect(all['sf-plugin:ExtraStyle']).toBeDefined();
      expect(all['sf-plugin:ExtraStyle']?.source).toBe('plugin');
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });
});

// 【補足】「強制スタイル」の解決。プラグインのスタイル定義でフロントマターに force-for-plugin: true があると、
// ユーザーがどのスタイルを選んでいても、そのプラグインのスタイルが優先して使われる。
// 強制スタイルが無ければ通常どおり名前で解決する。
describe('resolveOutputStyleWithForce', () => {
  let fixtures: TestFixtures;

  beforeEach(() => {
    fixtures = setupFixtures();
  });

  afterEach(() => teardownFixtures(fixtures));

  it('returns forced plugin style even when user picks a different name', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-force-'));
    const osDir = path.join(pluginDir, 'output-styles');
    try {
      writeStyle(
        osDir,
        'Forced.md',
        `---\nname: Forced\nforce-for-plugin: true\n---\nforced body`,
      );
      const plugin = fakeLoadedPlugin('force-plugin', osDir);
      const resolved = await resolveOutputStyleWithForce(
        'Learning', // user wants Learning （ユーザーは Learning を選んでいる）
        { plugins: [plugin] },
      );
      expect(resolved).not.toBeNull();
      expect(resolved?.name).toBe('force-plugin:Forced');
      expect(resolved?.forceForPlugin).toBe(true);
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });

  it('falls back to normal resolution when no forced styles exist', async () => {
    const resolved = await resolveOutputStyleWithForce('Learning');
    expect(resolved).not.toBeNull();
    expect(resolved?.source).toBe('built-in');
    expect(resolved?.name).toBe('Learning');
  });

  it('returns null for default style when no forced styles exist', async () => {
    const resolved = await resolveOutputStyleWithForce('default');
    expect(resolved).toBeNull();
  });

  it('picks first forced style when multiple plugins force', async () => {
    const pluginDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-f1-'));
    const osDir1 = path.join(pluginDir1, 'output-styles');
    const pluginDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-f2-'));
    const osDir2 = path.join(pluginDir2, 'output-styles');
    try {
      writeStyle(
        osDir1,
        'First.md',
        `---\nname: First\nforce-for-plugin: true\n---\nfirst body`,
      );
      writeStyle(
        osDir2,
        'Second.md',
        `---\nname: Second\nforce-for-plugin: true\n---\nsecond body`,
      );
      const plugin1 = fakeLoadedPlugin('p1', osDir1);
      const plugin2 = fakeLoadedPlugin('p2', osDir2);
      const resolved = await resolveOutputStyleWithForce('default', {
        plugins: [plugin1, plugin2],
      });
      expect(resolved).not.toBeNull();
      // First plugin's forced style should win
      // 日本語: 最初のプラグインの強制スタイルが勝つべき（複数あればプラグインの並び順で先のもの）
      expect(resolved?.name).toBe('p1:First');
    } finally {
      fs.rmSync(pluginDir1, { recursive: true, force: true });
      fs.rmSync(pluginDir2, { recursive: true, force: true });
    }
  });

  it('force-for-plugin: false does NOT force the style', async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-nf-'));
    const osDir = path.join(pluginDir, 'output-styles');
    try {
      writeStyle(
        osDir,
        'NotForced.md',
        `---\nname: NotForced\nforce-for-plugin: false\n---\nnot forced body`,
      );
      const plugin = fakeLoadedPlugin('nf-plugin', osDir);
      const resolved = await resolveOutputStyleWithForce('default', {
        plugins: [plugin],
      });
      // No forced style, and 'default' maps to null
      // 日本語: 強制スタイルは無く、'default' は null に対応する（＝追加指示なし）
      expect(resolved).toBeNull();
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });
});
