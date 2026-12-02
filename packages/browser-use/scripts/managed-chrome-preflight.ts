#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import { ChromeExtensionTransport } from '../src/bridge/index.js';
import { PlaywrightRuntime } from '../src/playwright/playwright-runtime.js';
import { jpegDimensions } from '../src/playwright/runtime-helpers.js';
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_IDS,
} from '../src/bridge/protocol.js';
import { withManagedChrome } from './managed-chrome.js';

// 【補足】このファイルの役割: 管理下 Chrome（scripts/managed-chrome.ts）上で Browser Use の
// 主要機能を一通り通す事前チェック（preflight）スモークテスト。package.json の
// "smoke:managed-chrome-preflight" から、ビルド済みの dist/scripts/managed-chrome-preflight.js として実行される。
// SDK を経由せず、ChromeExtensionTransport（Native Host への接続）と PlaywrightRuntime を直接使い、
// runtime.dispatch('<メソッド名>', 引数) で SDK 内部の RPC を 1 つずつ呼んで検証する。検証内容:
//   ping による拡張 ID・プロトコル版の一致 → タブ作成・遷移 → ユーザータブの発見と claim →
//   DOM スナップショットと ref による操作 → スクロール後のクリップ付きスクリーンショット →
//   CDP 入力が isTrusted なイベントになるか → ログインフォーム送信と遷移 → ダウンロード →
//   履歴 API → finalize 後のタブ再 claim → 65 秒無通信後も接続が生きているか（MV3 のアイドル対策）。
// 成功時は観測できた項目を JSON で標準出力に書く。
// トップレベル await を使っているのは ESM モジュールだから。
const fixture = await startFixture();
try {
  await withManagedChrome('preflight', async (chrome) => {
    const transport = new ChromeExtensionTransport({
      socketPath: chrome.socketPath,
    });
    const runtime = new PlaywrightRuntime({ bridge: transport });
    try {
      await transport.start();
      const ping = asRecord(await transport.request('ping', {}, 20_000));
      assert(
        // Any trusted id, so this runs against a store-keyed build too; the
        // harness registers the same set.
        // 信頼済みの ID ならどれでもよいとすることで、ストア版の key でビルドした拡張でも
        // 実行できる。テストハーネス（managed-chrome.ts）も同じ ID 集合を登録している。
        CHROME_EXTENSION_IDS.includes(String(ping['extensionId'])) &&
          ping['protocolVersion'] === CHROME_BRIDGE_PROTOCOL_VERSION,
        'Chrome extension identity did not match',
      );
      await runtime.dispatch('browsers.get', { id: 'chrome' });
      const created = asRecord(
        await runtime.dispatch('tabs.new', { browserId: 'chrome' }),
      );
      await runtime.dispatch('tab.goto', {
        tabId: created['id'],
        url: fixture.origin + '/',
      });
      const openTabs = await runtime.dispatch('browser.user.openTabs', {
        browserId: 'chrome',
      });
      assert(
        Array.isArray(openTabs) && openTabs.length === 1,
        'Tab discovery failed',
      );
      const claimed = asRecord(
        await runtime.dispatch('browser.user.claimTab', {
          browserId: 'chrome',
          tab: asRecord(openTabs[0]),
        }),
      );
      const snapshot = await runtime.dispatch('playwright.domSnapshot', {
        tabId: claimed['id'],
      });
      assert(
        typeof snapshot === 'string' && snapshot.includes('Username'),
        'Fixture DOM snapshot was not observed: ' + String(snapshot),
      );
      // 【補足】AI 向けスナップショットは `textbox "Username" [ref=e12]` のような形式で、
      // 要素ごとの ref（参照 ID）を含む。その ref で dom_cua.click できるかを後で検証する。
      const usernameRef =
        typeof snapshot === 'string'
          ? /textbox "Username".*\[ref=([^\]]+)\]/.exec(snapshot)?.[1]
          : undefined;
      assert(
        usernameRef !== undefined,
        'Username ref was not present in the AI snapshot: ' + String(snapshot),
      );
      // 【補足】ページを縦に伸ばして 900px スクロールし、スクロール後でも clip（CSS ピクセル座標）
      // どおりのサイズ（100x50）で JPEG が撮れるかを確認する。
      const scrollY = await runtime.dispatch('playwright.evaluate', {
        tabId: claimed['id'],
        script:
          'document.body.style.minHeight = "2400px"; scrollTo(0, 900); return window.scrollY;',
      });
      assert(
        typeof scrollY === 'number' && scrollY >= 800,
        'Fixture did not reach the screenshot scroll position',
      );
      const screenshot = asRecord(
        await runtime.dispatch('tab.screenshot', {
          tabId: claimed['id'],
          clip: { x: 0, y: 0, width: 100, height: 50 },
        }),
      );
      const screenshotBytes = Buffer.from(
        String(screenshot['base64']),
        'base64',
      );
      const dimensions = jpegDimensions(screenshotBytes);
      assert(
        screenshot['mimeType'] === 'image/jpeg' &&
          dimensions.width === 100 &&
          dimensions.height === 50,
        'Screenshot did not preserve the CSS-pixel clip contract',
      );
      // 【補足】ページ側にイベントリスナーを仕込み、event.isTrusted を sessionStorage に記録する。
      // isTrusted=true は「ユーザーの実操作（またはブラウザー本体由来）」を意味し、JS の
      // dispatchEvent で作った合成イベントは false になる。CDP 経由の入力が本物の操作として
      // 扱われることを確かめるため。
      await runtime.dispatch('playwright.evaluate', {
        tabId: claimed['id'],
        script: `
        for (const type of ['pointerdown', 'click', 'keydown', 'input']) {
          sessionStorage.removeItem('__qbu_' + type);
          document.addEventListener(type, (event) => {
            sessionStorage.setItem('__qbu_' + type, String(event.isTrusted));
          }, { capture: true });
        }
        return true;`,
      });
      await runtime.dispatch('dom_cua.click', {
        tabId: claimed['id'],
        node_id: usernameRef,
      });
      const focusedId = await runtime.dispatch('playwright.evaluate', {
        tabId: claimed['id'],
        script: 'return document.activeElement?.id;',
      });
      assert(
        focusedId === 'user-name',
        'Snapshot ref did not focus the username input',
      );
      await runtime.dispatch('locator.type', {
        tabId: claimed['id'],
        steps: [{ kind: 'locator', selector: '#user-name' }],
        value: 'qwen',
      });
      await runtime.dispatch('locator.type', {
        tabId: claimed['id'],
        steps: [{ kind: 'locator', selector: '#password' }],
        value: 'browser-use',
      });
      const trusted = asRecord(
        await runtime.dispatch('playwright.evaluate', {
          tabId: claimed['id'],
          script: `return ({
          pointer: sessionStorage.getItem('__qbu_pointerdown'),
          click: sessionStorage.getItem('__qbu_click'),
          keydown: sessionStorage.getItem('__qbu_keydown'),
          input: sessionStorage.getItem('__qbu_input'),
          username: document.querySelector('#user-name')?.value,
          password: document.querySelector('#password')?.value,
        });`,
        }),
      );
      assert(
        trusted['pointer'] === 'true' &&
          trusted['click'] === 'true' &&
          trusted['keydown'] === 'true' &&
          trusted['input'] === 'true',
        'CDP input did not produce trusted page events: ' +
          JSON.stringify(trusted),
      );
      assert(
        trusted['username'] === 'qwen' && trusted['password'] === 'browser-use',
        'CDP input did not set the requested values',
      );
      await runtime.dispatch('locator.click', {
        tabId: claimed['id'],
        steps: [{ kind: 'locator', selector: '#login-button' }],
      });
      await runtime.dispatch('playwright.waitForURL', {
        tabId: claimed['id'],
        url: fixture.origin + '/inventory.html',
      });
      const inventory = await runtime.dispatch('locator.innerText', {
        tabId: claimed['id'],
        steps: [{ kind: 'locator', selector: 'h1' }],
      });
      assert(inventory === 'Inventory', 'Fixture navigation was not observed');
      const mediaDownload = runtime.dispatch('playwright.waitForEvent', {
        tabId: claimed['id'],
        event: 'download',
        timeoutMs: 5_000,
      });
      // The waiter is only awaited after the click succeeds; if downloadMedia
      // rejects first, this keeps the waiter's own rejection from surfacing
      // as an unhandled rejection while the later await still reports it.
      //
      // 日本語
      // この待機 Promise はクリック成功後にしか await されない。downloadMedia が先に reject した
      // 場合でも、待機側の reject が「未処理の reject（unhandled rejection）」として表面化しない
      // ようにここで catch を付けておく。後の await では引き続きエラーとして報告される。
      mediaDownload.catch(() => undefined);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      await runtime.dispatch('locator.downloadMedia', {
        tabId: claimed['id'],
        steps: [{ kind: 'locator', selector: '#download-link' }],
        timeoutMs: 5_000,
      });
      await mediaDownload;
      const history = await runtime.dispatch('browser.user.history', {
        browserId: 'chrome',
        options: { queries: ['inventory'], limit: 10 },
      });
      assert(
        Array.isArray(history),
        'Required History permission did not return a result list',
      );
      await runtime.dispatch('tabs.finalize', {
        browserId: 'chrome',
        keep: [{ tabId: claimed['id'], status: 'deliverable' }],
      });
      const deliveredTabs = await runtime.dispatch('browser.user.openTabs', {
        browserId: 'chrome',
      });
      assert(
        Array.isArray(deliveredTabs),
        'Deliverable tab discovery returned an invalid result',
      );
      const delivered = deliveredTabs.find(
        (tab) =>
          typeof tab === 'object' &&
          tab !== null &&
          'url' in tab &&
          tab.url === fixture.origin + '/inventory.html',
      );
      assert(delivered, 'Finalization did not leave the deliverable tab open');
      const reclaimed = asRecord(
        await runtime.dispatch('browser.user.claimTab', {
          browserId: 'chrome',
          tab: delivered,
        }),
      );
      assert(
        (await runtime.dispatch('tab.url', { tabId: reclaimed['id'] })) ===
          fixture.origin + '/inventory.html',
        'Finalized deliverable tab could not be reclaimed',
      );
      // 【補足】65 秒間あえて何も通信しない。Manifest V3 の拡張サービスワーカーは無通信だと
      // 約 30 秒で停止されうるため、keepalive によって接続が維持されることを確認する。
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 65_000));
      const titleAfterIdle = await runtime.dispatch('tab.title', {
        tabId: reclaimed['id'],
      });
      assert(
        titleAfterIdle === 'Inventory',
        'Browser Use did not survive 65 seconds without traffic',
      );
      await runtime.dispatch('tabs.finalize', {
        browserId: 'chrome',
        keep: [],
      });
      process.stdout.write(
        JSON.stringify({
          ok: true,
          chromeVersion: chrome.chromeVersion,
          extensionId: ping['extensionId'],
          mv3IdleKeepaliveObserved: true,
          snapshotObserved: true,
          snapshotRefActionObserved: true,
          screenshotObserved: true,
          scrolledClipObserved: true,
          trustedPointerObserved: true,
          trustedKeyboardObserved: true,
          trustedInputObserved: true,
          historyPermissionAvailable: true,
          fixtureNavigationObserved: true,
          downloadObserved: true,
          finalizationObserved: true,
        }) + '\n',
      );
    } finally {
      await runtime.stop();
    }
  });
} finally {
  await fixture.close();
}

// 【補足】unknown を「プレーンなオブジェクト」に絞り込むヘルパー。配列や null は拒否する。
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object');
  }
  return value as Record<string, unknown>;
}

// 【補足】127.0.0.1 のランダムポートで動くテスト用 HTTP サーバー。
// '/' はログインフォーム、'/inventory.html' は見出しとダウンロードリンク、
// '/fixture.txt' は attachment としてダウンロードされるテキストを返す。
async function startFixture(): Promise<{
  origin: string;
  close(): Promise<void>;
}> {
  const server = createServer((request, response) => {
    if (request.url === '/fixture.txt') {
      response.setHeader('content-type', 'text/plain; charset=utf-8');
      response.setHeader(
        'content-disposition',
        'attachment; filename="fixture.txt"',
      );
      response.end('browser-use download fixture');
      return;
    }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(
      request.url === '/inventory.html'
        ? [
            '<!doctype html><title>Inventory</title><h1>Inventory</h1>',
            '<a id="download-link" href="/fixture.txt" download>Download</a>',
          ].join('')
        : [
            '<!doctype html><title>Browser Use fixture</title>',
            '<form id="login">',
            '<label>Username <input id="user-name"></label>',
            '<label>Password <input id="password" type="password"></label>',
            '<button id="login-button" type="submit">Login</button>',
            '</form>',
            '<script>login.addEventListener("submit", event => {',
            'event.preventDefault(); location.href = "/inventory.html";',
            '});</script>',
          ].join(''),
    );
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  assert(address && typeof address === 'object', 'Fixture did not start');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () =>
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) =>
          error ? rejectPromise(error) : resolvePromise(),
        );
      }),
  };
}

// 【補足】`asserts condition` はアサーション関数の戻り値型。この関数が例外を投げずに戻れば、
// 以降のコードで condition が truthy だと TypeScript が型を絞り込む（Java には無い仕組み）。
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
