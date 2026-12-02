/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleInstall, installCommand } from './install.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: install.ts（`qwen extensions install <source>`）のテスト。
// 処理本体 handleInstall() が、インストール元の種類（http / https / git / sso / local / archive-url）ごとに
// ExtensionManager.installExtension() を呼び、成功・失敗・警告付き確定・スコープ保存を正しく扱うかを検証する。
// install.ts は utils.ts の getExtensionManager() を使わず自前で ExtensionManager を new するため、
// core パッケージ全体をモックして ExtensionManager コンストラクタ自体を差し替えている。
// 呼び出しの流れ: parseInstallSource()（入力文字列の種類判定）→ new ExtensionManager() → refreshCache()
// → installExtension() → --scope 指定時に setExtensionScope()。

// 【補足】vi.mock() のファクトリから参照するため、モック関数はすべて vi.hoisted() で先に作る。
const mockInstallExtension = vi.hoisted(() => vi.fn());
const mockRefreshCache = vi.hoisted(() => vi.fn());
const mockSetExtensionScope = vi.hoisted(() => vi.fn());
const mockParseInstallSource = vi.hoisted(() => vi.fn());
const mockRequestConsentNonInteractive = vi.hoisted(() => vi.fn());
const mockRequestConsentOrFail = vi.hoisted(() => vi.fn());
const mockIsWorkspaceTrusted = vi.hoisted(() => vi.fn());
const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
// Recording pass-throughs rather than inline arrows: the stub keeps the
// settings term as the whole story for this file, so the assertions below pin
// that `install.ts` still routes through the resolvers at all.
// その場で作ったアロー関数の代わりに、呼び出しを記録して値をそのまま返す代替実装を使う。
// ここでは設定値だけが結果を決めるので、後のアサーションで install.ts が実際に値の決定用の関数を経由していることを確かめる。
const mockResolveUsageStatisticsEnabled = vi.hoisted(() =>
  vi.fn((settingsValue?: boolean) => settingsValue ?? true),
);
const mockResolveExtensionTelemetryProxy = vi.hoisted(() =>
  vi.fn((settingsProxy?: string) => settingsProxy),
);

// 【補足】core パッケージを丸ごと置き換えるモック（importOriginal を使わないので、ここに無い export は存在しない扱い）。
// ExtensionManager は「new されるとモック関数を持つオブジェクトを返す」コンストラクタになる。
// isExtensionCommittedWithWarningsError は「インストール自体は確定したが再読み込みで警告が出た」エラーの判定を
// 本物と同じ条件（code と committed フラグ）で再現している。
vi.mock('@qwen-code/qwen-code-core', () => ({
  ExtensionManager: vi.fn().mockImplementation(() => ({
    installExtension: mockInstallExtension,
    refreshCache: mockRefreshCache,
    setExtensionScope: mockSetExtensionScope,
  })),
  parseInstallSource: mockParseInstallSource,
  resolveUsageStatisticsEnabled: mockResolveUsageStatisticsEnabled,
  resolveExtensionTelemetryProxy: mockResolveExtensionTelemetryProxy,
  isExtensionCommittedWithWarningsError: (error: unknown) =>
    error instanceof Error &&
    (error as Error & { code?: string; committed?: boolean }).code ===
      'extension_committed_with_warnings' &&
    (error as Error & { committed?: boolean }).committed === true,
}));

vi.mock('./consent.js', () => ({
  requestConsentNonInteractive: mockRequestConsentNonInteractive,
  requestConsentOrFail: mockRequestConsentOrFail,
  requestChoicePluginNonInteractive: vi.fn(),
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: mockIsWorkspaceTrusted,
}));

// 【補足】設定読み込みをモック化。SettingScope 列挙もここで文字列の定数として再定義している。
vi.mock('../../config/settings.js', () => ({
  loadSettings: mockLoadSettings,
  SettingScope: {
    User: 'User',
    Workspace: 'Workspace',
    System: 'System',
    SystemDefaults: 'SystemDefaults',
  },
}));

vi.mock('../../utils/errors.js', () => ({
  getErrorMessage: vi.fn((error: Error) => error.message),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

describe('extensions install command', () => {
  it('should fail if no source is provided', () => {
    const validationParser = yargs([])
      .locale('en')
      .command(installCommand)
      .fail(false);
    expect(() => validationParser.parse('install')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });
});

// 【補足】handleInstall() は失敗時に process.exit(1) を呼ぶので、多くのテストで process.exit をスパイして無害化している。
// beforeEach で既定値（キャッシュ更新成功、設定は空、ワークスペースは信頼済み）を与え、afterEach で履歴を消す。
describe('handleInstall', () => {
  beforeEach(() => {
    mockRefreshCache.mockResolvedValue(undefined);
    mockLoadSettings.mockReturnValue({ merged: {} });
    mockIsWorkspaceTrusted.mockReturnValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should install an extension from a http source', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'http',
      url: 'http://google.com',
    });
    mockInstallExtension.mockResolvedValue({ name: 'http-extension' });

    await handleInstall({
      source: 'http://google.com',
    });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "http-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  // 【補足】利用統計の送信可否（usageStatisticsEnabled）とプロキシ設定が、resolve* 関数を経由して
  // ExtensionManager のコンストラクタ引数に渡ることを確認する。拡張機能のインストール時にもテレメトリーや
  // 外部通信の設定を尊重させるためのテスト。
  it('forwards the resolved telemetry opt-out and proxy to the ExtensionManager', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    mockLoadSettings.mockReturnValue({
      merged: {
        privacy: { usageStatisticsEnabled: false },
        proxy: 'http://settings-proxy:8080',
      },
    });
    mockParseInstallSource.mockResolvedValue({
      type: 'http',
      url: 'http://google.com',
    });
    mockInstallExtension.mockResolvedValue({ name: 'http-extension' });

    await handleInstall({
      source: 'http://google.com',
    });

    expect(ExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        usageStatisticsEnabled: false,
        proxy: 'http://settings-proxy:8080',
      }),
    );
    // The stubbed resolvers make the settings term the whole story above, so
    // pin the routing itself: replacing the two calls in `install.ts` with raw
    // `settings.privacy?.usageStatisticsEnabled ?? true` / `settings.proxy`
    // reads must red here. The env-vs-settings precedence each resolver
    // implements is pinned where the real ones run (core's `config.test.ts`,
    // and `uninstall.test.ts` / `utils.test.ts` for the call-site env term).
    // 代替実装では設定値だけが結果を決めるため、ここで確認するのは関数の呼び出し経路。
    // install.ts の2つの呼び出しを settings.privacy?.usageStatisticsEnabled ?? true と settings.proxy の直接参照に変えたら失敗する必要がある。
    // 環境変数と設定の優先順位は実装を使う core の config.test.ts で、呼び出し元の環境変数の扱いは uninstall.test.ts と utils.test.ts で確認する。
    expect(mockResolveUsageStatisticsEnabled).toHaveBeenCalledWith(false);
    expect(mockResolveExtensionTelemetryProxy).toHaveBeenCalledWith(
      'http://settings-proxy:8080',
    );

    processSpy.mockRestore();
  });

  it('should install an extension from a https source', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'https',
      url: 'https://google.com',
    });
    mockInstallExtension.mockResolvedValue({ name: 'https-extension' });

    await handleInstall({
      source: 'https://google.com',
    });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "https-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  it('should install an extension from a git source', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockResolvedValue({ name: 'git-extension' });

    await handleInstall({
      source: 'git@some-url',
    });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "git-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  // 【補足】未対応のインストール元は parseInstallSource() が拒否し、エラーメッセージを stderr に出して終了コード 1 で終わる。
  it('throws an error from an unknown source', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockRejectedValue(
      new Error('Install source not found.'),
    );
    await handleInstall({
      source: 'test://google.com',
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Install source not found.',
    );
    expect(processSpy).toHaveBeenCalledWith(1);

    processSpy.mockRestore();
  });

  it('should install an extension from a sso source', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'sso',
      url: 'sso://google.com',
    });
    mockInstallExtension.mockResolvedValue({ name: 'sso-extension' });

    await handleInstall({
      source: 'sso://google.com',
    });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "sso-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  it('should install an extension from a local path', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'local',
      path: '/some/path',
    });
    mockInstallExtension.mockResolvedValue({ name: 'local-extension' });

    await handleInstall({
      source: '/some/path',
    });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "local-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  // 【補足】installExtension() の 6 つの位置引数（メタデータ, 同意関数, 設定入力関数, 作業ディレクトリ, 旧設定, 有効化範囲）を
  // まとめて検証する。expect.any(Function) / expect.any(String) は「型さえ合えば値は問わない」マッチャー。
  it('should install an extension from an archive URL', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'archive-url',
      source: 'https://example.com/extension.zip',
    });
    mockInstallExtension.mockResolvedValue({ name: 'archive-extension' });

    await handleInstall({
      source: 'https://example.com/extension.zip',
      autoUpdate: true,
    });

    expect(mockInstallExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'https://example.com/extension.zip',
        type: 'archive-url',
        autoUpdate: true,
      }),
      expect.any(Function),
      undefined,
      expect.any(String),
      undefined,
      { scope: 'user' },
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "archive-extension" installed successfully and enabled.',
    );

    processSpy.mockRestore();
  });

  // 【補足】--ref（git のブランチ・タグ指定）は zip などのアーカイブには意味がないので、インストール前に拒否する。
  it('should reject --ref for archive URL extensions', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'archive-url',
      source: 'https://example.com/extension.zip',
    });

    await handleInstall({
      source: 'https://example.com/extension.zip',
      ref: 'v1.0.0',
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '--ref is not applicable for archive URL extensions.',
    );
    expect(mockInstallExtension).not.toHaveBeenCalled();
    expect(processSpy).toHaveBeenCalledWith(1);

    processSpy.mockRestore();
  });

  it('should throw an error if install extension fails', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockRejectedValue(
      new Error('Install extension failed'),
    );

    await handleInstall({ source: 'git@some-url' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Install extension failed',
    );
    expect(processSpy).toHaveBeenCalledWith(1);

    processSpy.mockRestore();
  });

  // 【補足】installExtension() が「確定済み・警告あり」のエラーを投げた場合は失敗扱いにせず、
  // 警告を表示したうえでスコープ設定も保存し、process.exit は呼ばない。
  // Object.assign で Error オブジェクトに code / committed / identity などのプロパティを後付けしている。
  it('reports a committed install warning without failing', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockRejectedValue(
      Object.assign(
        new Error('Extension committed but could not be reloaded.'),
        {
          code: 'extension_committed_with_warnings',
          committed: true,
          identity: { id: 'extension-id', name: 'scoped-extension' },
          warnings: [],
        },
      ),
    );

    await handleInstall({ source: 'git@some-url', scope: 'project' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Warning: Extension committed but could not be reloaded.',
    );
    expect(mockSetExtensionScope).toHaveBeenCalledWith(
      'scoped-extension',
      'project',
    );
    expect(processSpy).not.toHaveBeenCalled();

    processSpy.mockRestore();
  });

  // 【補足】--scope project ではインストールと同時に「このワークスペースだけで有効」として確定させる
  // （第 6 引数が { scope: 'workspace', workspacePath }）。別操作で後から有効範囲を変えると途中失敗時に不整合が出るため【推測】。
  it('commits project-scope activation with the install', async () => {
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockResolvedValue({ name: 'scoped-extension' });

    await handleInstall({ source: 'git@some-url', scope: 'project' });

    expect(mockSetExtensionScope).toHaveBeenCalledWith(
      'scoped-extension',
      'project',
    );
    expect(mockInstallExtension).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Function),
      undefined,
      expect.any(String),
      undefined,
      {
        scope: 'workspace',
        workspacePath: expect.any(String),
      },
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "scoped-extension" installed successfully and enabled for the current workspace.',
    );
  });

  // 【補足】インストール確定後にスコープ設定の保存だけが失敗しても、インストール成功の表示は維持し、警告を追加で出す。
  it('keeps a committed install successful when saving scope preference fails', async () => {
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockResolvedValue({ name: 'scoped-extension' });
    mockSetExtensionScope.mockImplementationOnce(() => {
      throw new Error('preference denied');
    });

    await handleInstall({ source: 'git@some-url', scope: 'project' });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "scoped-extension" installed successfully and enabled for the current workspace.',
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Warning: Extension installed, but failed to save scope preference: preference denied',
    );
  });

  // 【補足】インストール自体が失敗したら、スコープ設定の保存は行わない（存在しない拡張機能の設定を残さない）。
  it('reports a failed project-scope install without a follow-up scope mutation', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockRejectedValue(new Error('atomic install failed'));

    await handleInstall({ source: 'git@some-url', scope: 'project' });

    expect(mockSetExtensionScope).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith('atomic install failed');
    expect(processSpy).toHaveBeenCalledWith(1);
    processSpy.mockRestore();
  });

  // 【補足】--scope workspace は project の別名として扱われ、保存されるスコープ名は 'project' に正規化される。
  it('should accept workspace as an alias of project scope', async () => {
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockResolvedValue({ name: 'scoped-extension' });

    await handleInstall({ source: 'git@some-url', scope: 'workspace' });

    expect(mockSetExtensionScope).toHaveBeenCalledWith(
      'scoped-extension',
      'project',
    );
    expect(mockInstallExtension).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Function),
      undefined,
      expect.any(String),
      undefined,
      expect.objectContaining({ scope: 'workspace' }),
    );
  });

  it('should record user scope without re-scoping enablement', async () => {
    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      url: 'git@some-url',
    });
    mockInstallExtension.mockResolvedValue({ name: 'user-extension' });

    await handleInstall({ source: 'git@some-url', scope: 'user' });

    expect(mockSetExtensionScope).toHaveBeenCalledWith(
      'user-extension',
      'user',
    );
    expect(mockInstallExtension).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Function),
      undefined,
      expect.any(String),
      undefined,
      { scope: 'user' },
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "user-extension" installed successfully and enabled.',
    );
  });

  // 【補足】アーカイブ内にマニフェスト（qwen-extension.json 等）が無いなど、ExtensionManager の検証エラーが
  // そのまま利用者に表示されることを確認。
  it('should print archive validation errors from the extension manager', async () => {
    const processSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    mockParseInstallSource.mockResolvedValue({
      type: 'git',
      source: 'owner/repo',
    });
    mockInstallExtension.mockRejectedValue(
      new Error(
        'Extension archive is missing a supported extension manifest. Expected qwen-extension.json, gemini-extension.json, .claude-plugin/marketplace.json, or .claude-plugin/plugin.json at the archive root, or inside a single top-level extension directory.',
      ),
    );

    await handleInstall({ source: 'owner/repo' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Extension archive is missing a supported extension manifest. Expected qwen-extension.json, gemini-extension.json, .claude-plugin/marketplace.json, or .claude-plugin/plugin.json at the archive root, or inside a single top-level extension directory.',
    );
    expect(processSpy).toHaveBeenCalledWith(1);

    processSpy.mockRestore();
  });
});
