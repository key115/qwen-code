/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveCapabilityStatus } from './capability-status.js';

// 【補足】このファイルの役割: Chrome 拡張機能のサイドパネルを構成する静的アセット
// （public/sidepanel.html、public/manifest.json、public/sidepanel.js）を検証するテスト。
// sidepanel.js はビルドされない素の JavaScript なので、ファイルを文字列で読み込み Function(script)() で
// 実行し、jsdom 上の DOM がどう変化するかを確認する（簡易的な結合テスト）。
// 主な検証点: HTML の読み込み順、権限一覧、デーモンの状態に応じた画面遷移（ウェルカム画面 ↔ チャット iframe）、
// 一時的な通信失敗への耐性、/workspace/mcp スナップショットのキャッシュの扱い。
// 状態判定そのものは capability-status.ts の deriveCapabilityStatus() を本物のまま使っている。

// 【補足】パッケージのルート（packages/chrome-extension）。このファイルから 2 階層上。
const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// The panel scripts below are executed through Function(script)(), which only
// accepts classic scripts: an import/export statement added to a public/*.js
// file surfaces here as a SyntaxError in a test, not as a build error.
//
// 日本語
// 以下のパネル用スクリプトは Function(script)() で実行する。これはクラシックスクリプト
// （ES モジュールではない従来形式）しか受け付けないため、public/*.js に import/export 文を
// 追加するとビルドエラーではなく、このテストの SyntaxError として表面化する。

// 【補足】画面遷移テストの共通パターン:
//   1. document.body.innerHTML に sidepanel.html と同じ id を持つ最小の DOM を用意する。
//   2. vi.stubGlobal で chrome / QwenCapabilityStatus / fetch / setInterval を差し替える。
//      setInterval は即時実行せず、渡されたハンドラーを `poll` に保存するだけにして、
//      テストから `await poll?.()` で 1 tick（本来は約 2 秒ごと）ずつ手動で進める。
//   3. sidepanel.js を実行し、DOM の hidden クラスや警告文を確認する。
describe('side panel capability status assets', () => {
  // 【補足】スタブしたグローバルと DOM を毎回元に戻し、テスト間で状態が漏れないようにする。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  // 【補足】ビルドで生成される capability-status.js（グローバル QwenCapabilityStatus を定義）が、
  // それを使う sidepanel.js より前に <script> で読み込まれていること。順序が逆だと未定義エラーになる。
  it('loads the generated capability model before the panel host', () => {
    const html = readFileSync(
      path.join(packageRoot, 'public/sidepanel.html'),
      'utf8',
    );

    expect(html).toContain('src="sidepanel/capability-status.js"');
    expect(html.indexOf('sidepanel/capability-status.js')).toBeLessThan(
      html.indexOf('src="sidepanel.js"'),
    );
  });

  // 【補足】警告表示領域が role="status"（ライブリージョン）を持ち、スクリーンリーダーが
  // 警告の変化を読み上げられること（アクセシビリティ）。
  it('provides a live region for browser automation warnings', () => {
    const html = readFileSync(
      path.join(packageRoot, 'public/sidepanel.html'),
      'utf8',
    );

    expect(html).toContain('id="capability-warning"');
    expect(html).toContain('role="status"');
  });

  // 【補足】manifest.json の権限が、実際に使うものだけに限られていること。
  // 不要な権限の追加はストア審査やユーザーの信頼に影響するため、一覧を固定して変更を検知する。
  it('requests only permissions used by the extension', () => {
    const manifest = JSON.parse(
      readFileSync(path.join(packageRoot, 'public/manifest.json'), 'utf8'),
    ) as { permissions?: string[] };

    expect(manifest.permissions).toEqual([
      'tabs',
      'tabGroups',
      'webNavigation',
      'storage',
      'debugger',
      'history',
      'alarms',
      'sidePanel',
      'nativeMessaging',
    ]);
  });

  // 【補足】デーモン停止 → ウェルカム画面（'Start qwen serve'）、起動（chat-only）→ iframe 表示＋警告、
  // 再停止 → ウェルカム画面に戻り警告は非表示、という一連の遷移を確認する。
  // 再停止後に poll を 3 回呼ぶのは、表示中の失敗を FRAMED_MISS_LIMIT（=2）回までは許容するため。
  it('transitions between welcome, shell, and warning states', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
    });
    vi.stubGlobal('QwenCapabilityStatus', { deriveCapabilityStatus });

    // 【補足】この変数を書き換えると、偽 fetch の振る舞い（例外を投げる／正常応答）が切り替わる。
    let daemonState: 'down' | 'chat-only' = 'down';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (daemonState === 'down') throw new Error('daemon unavailable');
        const url = String(input);
        return {
          ok: true,
          json: async () =>
            url.endsWith('/capabilities')
              ? { features: ['allow_origin'] }
              : { status: 'ok' },
        };
      }),
    );
    let poll: (() => void | Promise<void>) | undefined;
    vi.stubGlobal('setInterval', (handler: () => void | Promise<void>) => {
      poll = handler;
      return 1;
    });

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    await vi.waitFor(() =>
      expect(document.getElementById('welcome-title')?.textContent).toBe(
        'Start qwen serve',
      ),
    );

    daemonState = 'chat-only';
    await poll?.();
    expect(document.getElementById('ui')?.classList.contains('hidden')).toBe(
      false,
    );
    expect(document.getElementById('capability-warning')?.textContent).toBe(
      'Browser bridge is disabled for this daemon.',
    );

    daemonState = 'down';
    await poll?.();
    await poll?.();
    await poll?.();
    expect(
      document.getElementById('welcome')?.classList.contains('hidden'),
    ).toBe(false);
    expect(
      document
        .getElementById('capability-warning')
        ?.classList.contains('hidden'),
    ).toBe(true);
  });
  // 【補足】チャット表示中に状態判定が例外を投げても、FRAMED_MISS_LIMIT 回までは iframe を維持し、
  // それを超えたらウェルカム画面に戻すこと。一時的な遅延でチャット画面が消えるのを防ぐ。
  it('tolerates transient probe errors without tearing down the shell', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
    });
    const deriveSpy = vi.fn(deriveCapabilityStatus);
    vi.stubGlobal('QwenCapabilityStatus', {
      deriveCapabilityStatus: deriveSpy,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        return {
          ok: true,
          json: async () =>
            url.endsWith('/capabilities')
              ? { features: ['allow_origin'] }
              : { status: 'ok' },
        };
      }),
    );
    let poll: (() => void | Promise<void>) | undefined;
    vi.stubGlobal('setInterval', (handler: () => void | Promise<void>) => {
      poll = handler;
      return 1;
    });

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    // Wait for the shell to frame.
    // （シェル（チャット UI の iframe）が表示されるまで待つ）
    await vi.waitFor(() =>
      expect(document.getElementById('ui')?.classList.contains('hidden')).toBe(
        false,
      ),
    );

    // Make probeState throw on every tick (simulates a broken capability model).
    // （毎 tick で probeState が例外を投げるようにする。状態判定モデルが壊れた状況の模擬）
    deriveSpy.mockImplementation(() => {
      throw new Error('capability model failed to load');
    });

    // The shell must survive FRAMED_MISS_LIMIT transient failures.
    // （シェルは FRAMED_MISS_LIMIT 回の一時的な失敗には耐えなければならない）
    await poll?.();
    expect(document.getElementById('ui')?.classList.contains('hidden')).toBe(
      false,
    );
    await poll?.();
    expect(document.getElementById('ui')?.classList.contains('hidden')).toBe(
      false,
    );

    // After exceeding the tolerance the welcome screen appears.
    // （許容回数を超えるとウェルカム画面が表示される）
    await poll?.();
    expect(
      document.getElementById('welcome')?.classList.contains('hidden'),
    ).toBe(false);
  });

  // 【補足】/workspace/mcp の応答を順に切り替え、警告バナーが
  // 取得失敗 → 状態不明 → 未接続 → 既存設定が優先 → 接続済み（警告非表示）と変わることを確認する。
  // deriveCapabilityStatus 単体テストの内容が、実際のパネルの表示まで届いていることの確認。
  it('renders runtime MCP diagnostics from the live status endpoint', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
    });
    vi.stubGlobal('QwenCapabilityStatus', { deriveCapabilityStatus });

    let mcpResponse:
      | { ok: false }
      | { ok: true; value: Record<string, unknown> } = { ok: false };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                'allow_origin',
                'cdp_tunnel_over_ws',
                'browser_automation_mcp',
              ],
            }),
          };
        }
        if (url.endsWith('/workspace/mcp')) {
          return {
            ok: mcpResponse.ok,
            json: async () =>
              mcpResponse.ok ? mcpResponse.value : { error: 'unavailable' },
          };
        }
        return { ok: true, json: async () => ({ status: 'ok' }) };
      }),
    );
    let poll: (() => void | Promise<void>) | undefined;
    vi.stubGlobal('setInterval', (handler: () => void | Promise<void>) => {
      poll = handler;
      return 1;
    });

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    // `/workspace/mcp` is only re-probed every MCP_POLL_EVERY ticks, so drive
    // the poll until the banner reflects the freshly fetched snapshot.
    //
    // 日本語
    // `/workspace/mcp` は MCP_POLL_EVERY tick ごとにしか再取得されないので、
    // 新しく取得したスナップショットがバナーに反映されるまで poll を回し続ける。
    // 【補足】vi.waitFor は渡した関数が例外を投げなくなるまで繰り返し呼ぶので、
    // 「1 tick 進める → 確認」を条件成立までループする形になる。
    const pollUntil = (assertion: () => void) =>
      vi.waitFor(async () => {
        await poll?.();
        assertion();
      });

    await vi.waitFor(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools status could not be verified.',
      ),
    );

    mcpResponse = {
      ok: true,
      value: { initialized: false, discoveryState: 'not_started', servers: [] },
    };
    await pollUntil(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools status is unknown until a chat session starts.',
      ),
    );

    mcpResponse = { ok: true, value: { servers: [] } };
    await pollUntil(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools are configured but the adapter is not connected.',
      ),
    );

    mcpResponse = {
      ok: true,
      value: {
        servers: [
          {
            name: 'chrome-devtools',
            mcpStatus: 'connected',
            config: { args: ['--autoConnect'] },
          },
        ],
      },
    };
    await pollUntil(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'An existing chrome-devtools MCP configuration is taking precedence. Disable or rename it to use the extension tunnel.',
      ),
    );

    mcpResponse = {
      ok: true,
      value: {
        servers: [
          {
            name: 'chrome-devtools',
            mcpStatus: 'connected',
            config: { args: ['--wsEndpoint', 'ws://127.0.0.1:4170/cdp'] },
          },
        ],
      },
    };
    await pollUntil(() =>
      expect(
        document
          .getElementById('capability-warning')
          ?.classList.contains('hidden'),
      ).toBe(true),
    );
  });

  // 【補足】HTTP 200 でも本文が JSON でない（例: 同じポートで別の Web サーバーが HTML を返す）場合は、
  // デーモンに到達できていないものとして扱い、ウェルカム画面を出すこと。
  it('treats a non-JSON 200 health response as unreachable', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
    });
    vi.stubGlobal('QwenCapabilityStatus', { deriveCapabilityStatus });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      })),
    );
    vi.stubGlobal('setInterval', () => 1);

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    await vi.waitFor(() =>
      expect(document.getElementById('welcome-title')?.textContent).toBe(
        'Start qwen serve',
      ),
    );
  });

  // 【補足】一度 /workspace/mcp の取得に成功した後は、一時的な取得失敗で警告を
  // 「確認できません」に切り替えず、前回のスナップショットに基づく表示を保つこと（表示のちらつき防止）。
  it('retains the previous MCP snapshot across a transient probe failure', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: { local: { get: vi.fn().mockResolvedValue({}) } },
    });
    vi.stubGlobal('QwenCapabilityStatus', { deriveCapabilityStatus });

    let mcpOk = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                'allow_origin',
                'cdp_tunnel_over_ws',
                'browser_automation_mcp',
              ],
            }),
          };
        }
        if (url.endsWith('/workspace/mcp')) {
          return {
            ok: mcpOk,
            json: async () => (mcpOk ? { servers: [] } : { error: 'down' }),
          };
        }
        return { ok: true, json: async () => ({ status: 'ok' }) };
      }),
    );
    let poll: (() => void | Promise<void>) | undefined;
    vi.stubGlobal('setInterval', (handler: () => void | Promise<void>) => {
      poll = handler;
      return 1;
    });

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    await vi.waitFor(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools are configured but the adapter is not connected.',
      ),
    );

    mcpOk = false;
    // Drive past the next MCP re-probe tick (MCP_POLL_EVERY = 5).
    // （次の MCP 再取得 tick（MCP_POLL_EVERY = 5）を確実に通過するまで poll を進める）
    for (let i = 0; i < 6; i++) await poll?.();
    expect(document.getElementById('capability-warning')?.textContent).toBe(
      'Browser tools are configured but the adapter is not connected.',
    );
  });

  // 【補足】上の「前回スナップショット保持」はデーモンの URL が同じ場合に限ること。
  // 接続先が変わったらキャッシュを捨てる。そうしないと旧デーモンの状態を新デーモンのものとして表示してしまう。
  it('resets the MCP cache when the daemon URL changes', async () => {
    document.body.innerHTML = `
      <iframe id="ui" class="hidden"></iframe>
      <main id="welcome"><h1 id="welcome-title"></h1><p id="welcome-desc"></p></main>
      <code id="cmd"></code><button id="cmd-row"></button>
      <button id="copy"></button><span id="copy-label"></span>
      <div id="capability-warning" class="hidden"></div>
    `;
    let storedBaseUrl = 'http://127.0.0.1:4170';
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension' },
      storage: {
        local: {
          get: vi.fn().mockImplementation(async () => ({
            'qwen.daemon': { baseUrl: storedBaseUrl },
          })),
        },
      },
    });
    vi.stubGlobal('QwenCapabilityStatus', { deriveCapabilityStatus });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                'allow_origin',
                'cdp_tunnel_over_ws',
                'browser_automation_mcp',
              ],
            }),
          };
        }
        if (url.endsWith('/workspace/mcp')) {
          // The first URL returns a valid snapshot; the second fails.
          // （最初の URL は有効なスナップショットを返し、2 つ目の URL は失敗する）
          const ok = url.startsWith('http://127.0.0.1:4170');
          return {
            ok,
            json: async () => (ok ? { servers: [] } : { error: 'down' }),
          };
        }
        return { ok: true, json: async () => ({ status: 'ok' }) };
      }),
    );
    let poll: (() => void | Promise<void>) | undefined;
    vi.stubGlobal('setInterval', (handler: () => void | Promise<void>) => {
      poll = handler;
      return 1;
    });

    const script = readFileSync(
      path.join(packageRoot, 'public/sidepanel.js'),
      'utf8',
    );
    Function(script)();

    await vi.waitFor(() =>
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools are configured but the adapter is not connected.',
      ),
    );

    storedBaseUrl = 'http://127.0.0.1:5999';
    // The URL change resets the cache; the new URL's MCP probe fails, so the
    // banner must flip to automation-unavailable rather than reuse the stale
    // snapshot from the old URL.
    //
    // 日本語
    // URL の変更でキャッシュがリセットされる。新しい URL の MCP 取得は失敗するので、
    // 古い URL の古いスナップショットを使い回さず、バナーは automation-unavailable
    // （'Browser tools status could not be verified.'）に切り替わらなければならない。
    await vi.waitFor(async () => {
      await poll?.();
      expect(document.getElementById('capability-warning')?.textContent).toBe(
        'Browser tools status could not be verified.',
      );
    });
  });
});
