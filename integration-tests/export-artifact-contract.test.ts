// @vitest-environment jsdom

/**
 * Cross-package contract for `/export` artifacts in the Web Shell.
 *
 * The descriptor a slash command produces crosses a JSON `_meta` hop between
 * the CLI's nominal `ToolArtifact` type and the Web Shell's independently
 * written reader; neither side's own tests see the other. Likewise, the
 * export HTML document's renderer asset URLs embed the root package version
 * while the Web Shell preview's allow-list injects the web-shell package
 * version — the two only agree because the release script bumps them in
 * lockstep. These tests run the real producer and the real consumer against
 * each other so a drift on either side turns red here.
 *
 * 日本語
 * Web Shell における `/export` 成果物（artifact）のパッケージ横断の契約テスト。
 *
 * スラッシュコマンドが生成する記述子（descriptor）は、CLI 側の名目上の `ToolArtifact` 型と、
 * 独立して書かれた Web Shell 側の読み取り処理との間を、JSON の `_meta` を経由して渡る。どちらの
 * 側のテストも相手側を見ていない。同様に、エクスポート HTML 文書のレンダラー資産 URL にはルート
 * パッケージのバージョンが埋め込まれる一方、Web Shell のプレビューの許可リスト（allow-list）には
 * web-shell パッケージのバージョンが注入される。両者が一致するのはリリーススクリプトが同時に
 * 上げているからにすぎない。これらのテストは本物の生成側と本物の消費側を突き合わせて実行し、
 * どちらかがずれたらここで失敗（赤）になるようにする。
 *
 * 【補足】このファイルの役割: 統合テスト（integration-tests 配下、vitest）。
 * 生成側: packages/cli/src/ui/commands/exportCommand.ts（/export md|html）と
 * packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts（ACP の更新フレームへの載せ替え）、
 * packages/cli/src/ui/utils/export/formatters/html.ts（エクスポート HTML）。
 * 消費側: packages/web-shell/client/adapters/reported-artifacts.ts（_meta から成果物一覧を読む）と
 * packages/web-shell/client/components/artifacts/artifactUtils.ts（プレビュー用文書の構築）。
 * 先頭の `@vitest-environment jsdom` は、ブラウザ用コード（DOMParser 等）を動かすため
 * このファイルだけ jsdom 環境で実行する指定。
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPORT_TRANSCRIPT_RENDERER_VERSION } from '@qwen-code/web-templates';
import type { SessionEmitterContext } from '../packages/cli/src/acp-integration/session/types.js';
import type { CommandContext } from '../packages/cli/src/ui/commands/types.js';
import type { ExportSessionData } from '../packages/cli/src/ui/utils/export/types.js';
import type { ToolArtifact } from '@qwen-code/qwen-code-core';

// The contract under test is the descriptor shape and the wire key, not the
// session log or the formatters — those are replaced, while the descriptor
// construction, path canonicalization, validation, and emission all run for
// real.
// 検証対象の契約は記述子の形とワイヤー上のキーであり、セッションログやフォーマッターではない。
// それらは差し替えるが、記述子の構築・パスの正規化・検証・送出はすべて本物が動く。
// 【補足】vi.mock() は vitest がファイル先頭へ巻き上げ（hoist）て、import より前にモジュールを差し替える。
// importOriginal で本物を読み込み、SessionService だけを固定の会話を返すフェイククラスに置き換えている。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    SessionService: class {
      constructor(_cwd: string) {}
      async loadSession(_sessionId: string) {
        return {
          conversation: {
            sessionId: 'contract-session',
            startTime: '2026-09-18T00:00:00.000Z',
            messages: [],
          },
        };
      }
    },
  };
});

// 【補足】エクスポートの収集・整形関数をすべて固定値を返すモックにする。exportCommand は
// これらの戻り値をファイルに書き、成果物の記述子だけを本物のロジックで組み立てる。
vi.mock('../packages/cli/src/ui/utils/export/index.js', () => ({
  collectSessionData: vi.fn(async () => ({
    sessionId: 'contract-session',
    startTime: '2026-09-18T00:00:00.000Z',
    messages: [],
  })),
  normalizeSessionData: vi.fn((data: unknown) => data),
  toMarkdown: vi.fn(() => '# Contract export'),
  toHtml: vi.fn(() => '<html>contract</html>'),
  toJson: vi.fn(() => '{"messages":[]}'),
  toJsonl: vi.fn(() => '{"type":"session_metadata"}'),
  generateExportFilename: vi.fn((ext: string) => `contract-export.${ext}`),
}));

// 【補足】モック登録後に動的 import（トップレベル await）で読み込むことで、上のモックが確実に効いた
// 状態のモジュールを得る。なお html.js の toHtml は、上でモックした index.js を経由せず直接読むので本物が使われる。
const { exportCommand } = await import(
  '../packages/cli/src/ui/commands/exportCommand.js'
);
const { MessageEmitter } = await import(
  '../packages/cli/src/acp-integration/session/emitters/MessageEmitter.js'
);
const { readReportedArtifacts } = await import(
  '../packages/web-shell/client/adapters/reported-artifacts.js'
);
const { loadArtifactPreviewDocument } = await import(
  '../packages/web-shell/client/components/artifacts/artifactUtils.js'
);
const { toHtml } = await import(
  '../packages/cli/src/ui/utils/export/formatters/html.js'
);

declare global {
  // Mirrors the vite define in packages/web-shell/vite.config.ts; the
  // integration program never sees packages/web-shell/client/vite-env.d.ts.
  // packages/web-shell/vite.config.ts の vite の define に合わせた宣言。統合テストのプログラムは
  // packages/web-shell/client/vite-env.d.ts を参照しないため、ここで宣言する。
  // 【補足】declare global は型だけの宣言で、実際の値は各テストで vi.stubGlobal() により注入する。
  var __WEB_SHELL_VERSION__: string;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 【補足】各テスト後に vi.stubGlobal() で差し替えたグローバル（fetch, __WEB_SHELL_VERSION__）を元に戻す。
afterEach(() => {
  vi.unstubAllGlobals();
});

// 【補足】md / html それぞれについて、(1) /export サブコマンドを ACP 実行モードで実行し成果物が 1 件返ること、
// (2) MessageEmitter.emitSlashCommandOutput() が送る更新フレームの _meta を JSON 往復（シリアライズ→パース）
// させても、Web Shell の readReportedArtifacts() が元と同じ成果物を読み取れること、を検証する。
// CLI 側と Web Shell 側で記述子の形やキー名が食い違うとここで失敗する。
describe('export artifact wire contract', () => {
  let workDir: string | undefined;

  afterEach(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  });

  it.each(['md', 'html'] as const)(
    'a produced %s descriptor survives the _meta hop into the Web Shell reader',
    async (format) => {
      workDir = await mkdtemp(join(tmpdir(), 'export-artifact-contract-'));
      const context = {
        executionMode: 'acp',
        services: {
          config: {
            getWorkingDir: () => workDir,
            getTargetDir: () => workDir,
            getProjectRoot: () => workDir,
            getSessionId: () => 'contract-session',
          },
        },
      } as unknown as CommandContext;
      const command = exportCommand.subCommands?.find(
        (subCommand) => subCommand.name === format,
      );
      const result = await command?.action?.(context, '');
      expect(result).toMatchObject({ type: 'message', messageType: 'info' });
      const artifacts = (result as { artifacts?: ToolArtifact[] }).artifacts;
      expect(artifacts).toHaveLength(1);

      const sendUpdate = vi.fn(async (_update: unknown) => undefined);
      const emitter = new MessageEmitter({
        sessionId: 'contract-session',
        sendUpdate,
      } as unknown as SessionEmitterContext);
      await emitter.emitSlashCommandOutput('Exported.', undefined, artifacts);
      const frame = sendUpdate.mock.calls[0]?.[0] as {
        _meta?: Record<string, unknown>;
      };

      // The wire is JSON: the frame reaches the Web Shell as plain data.
      // ワイヤー上は JSON なので、フレームは素のデータとして Web Shell に届く。
      const wireMeta = JSON.parse(JSON.stringify(frame._meta)) as Record<
        string,
        unknown
      >;
      expect(readReportedArtifacts(wireMeta)).toEqual(artifacts);
    },
  );
});

// 【補足】本物の toHtml() で作ったエクスポート HTML を、Web Shell のプレビュー処理
// loadArtifactPreviewDocument() に通し、(1) web-shell の package.json のバージョンとレンダラーの
// バージョン（`+` 以降のビルドメタデータを除く）が一致すること、(2) 許可された unpkg の JS/CSS の 2 つだけが
// fetch されること、(3) それらが data: URL として文書に埋め込まれること、を検証する。
// fetch はモックなので実際のネットワーク通信は発生しない。
describe('export preview resource contract', () => {
  it('loads a real export document under the Web Shell resource allow-list', async () => {
    // The consumer side injects its version from packages/web-shell's own
    // manifest (packages/web-shell/vite.config.ts), while the producer embeds
    // the root version in the asset URLs; the release script keeps the two in
    // lockstep, and this test is where a drift fails.
    // 消費側は packages/web-shell 自身のマニフェスト（packages/web-shell/vite.config.ts）からバージョンを
    // 注入し、生成側は資産 URL にルートのバージョンを埋め込む。リリーススクリプトが両者を揃えて
    // 上げており、ずれたときに失敗するのがこのテストである。
    const webShellVersion = (
      JSON.parse(
        readFileSync(
          resolve(repoRoot, 'packages/web-shell/package.json'),
          'utf8',
        ),
      ) as { version: string }
    ).version;
    vi.stubGlobal('__WEB_SHELL_VERSION__', webShellVersion);
    expect(EXPORT_TRANSCRIPT_RENDERER_VERSION.split('+')[0]).toBe(
      webShellVersion,
    );

    const sessionData: ExportSessionData = {
      sessionId: 'contract-session',
      startTime: '2026-09-18T00:00:00.000Z',
      messages: [],
      metadata: {
        sessionId: 'contract-session',
        startTime: '2026-09-18T00:00:00.000Z',
        exportTime: '2026-09-18T01:00:00.000Z',
        cwd: '/tmp/export-contract',
        gitRepo: 'qwen-code',
        gitBranch: 'main',
        model: 'qwen-test',
        channel: 'cli',
        promptCount: 1,
        contextUsagePercent: 25,
        contextWindowSize: 128_000,
        totalTokens: 32_000,
        filesWritten: 0,
        linesAdded: 0,
        linesRemoved: 0,
        uniqueFiles: [],
      },
    };
    const records = [
      {
        uuid: 'user-record',
        parentUuid: null,
        sessionId: 'contract-session',
        timestamp: '2026-09-18T00:00:00.000Z',
        cwd: '/tmp/export-contract',
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: 'Hello from the export contract test.' }],
        },
      },
    ];
    const html = toHtml(sessionData, records);
    const fetchMock = vi.fn(async (input: unknown) =>
      String(input).endsWith('.css')
        ? new Response('/* contract */')
        : new Response('// contract'),
    );
    vi.stubGlobal('fetch', fetchMock);

    const previewDocument = await loadArtifactPreviewDocument(
      html,
      'Export',
      new AbortController().signal,
    );

    const rendererBase = `https://unpkg.com/@qwen-code/qwen-code@${EXPORT_TRANSCRIPT_RENDERER_VERSION.split('+')[0]}`;
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${rendererBase}/export-transcript-document.js`,
      `${rendererBase}/export-transcript-document.css`,
    ]);
    expect(previewDocument).toContain('data:text/javascript;base64,');
    expect(previewDocument).toContain('data:text/css;base64,');
  });
});
