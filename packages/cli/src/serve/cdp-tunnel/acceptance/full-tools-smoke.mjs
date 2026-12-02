/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CDP トンネル経由で、外部 CDP MCP アダプター（chrome-devtools-mcp 等。
// 環境変数 QWEN_CDP_MCP_COMMAND で指定）の主要ツールが実ブラウザを操作できるかを一通り検証する
// スモークテスト（smoke test）。run-real-chrome.mjs から子プロセスとして実行される。
// 流れ:
//  1. アダプターを `--wsEndpoint <ws://.../cdp>` で起動し、stdin/stdout の改行区切り JSON-RPC（MCP stdio）で通信。
//  2. initialize → tools/list → list_pages で元の URL を記録 → navigate_page でフィクスチャへ遷移。
//  3. take_snapshot でボタン／リンクの uid を取得し、click、コンソール、ネットワーク、リンク遷移を確認。
//  4. finally で元の URL に戻し、別のアダプタープロセス（verifyCurrentPage）で復元を確認する。
// 結果は checks オブジェクトに集約し、すべて満たせば PASS（終了コード 0）。
// ユーザーの実タブを使うため、テスト後に元のページへ戻すことを重視している。

import { spawn } from 'node:child_process';
import {
  cdpEndpoint,
  parseSelectedPageUrl,
  stopChild,
} from './acceptance-helpers.mjs';

const endpoint = cdpEndpoint();
const fixtureUrl = process.env.FIXTURE_URL || 'http://127.0.0.1:4180';
const command = process.env.QWEN_CDP_MCP_COMMAND;
if (!command) {
  console.error('Set QWEN_CDP_MCP_COMMAND to an external adapter binary.');
  process.exit(2);
}

const child = spawn(command, ['--wsEndpoint', endpoint], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
// 【補足】子プロセスが先に終了した後の stdin 書き込みで EPIPE 等が未処理例外にならないよう、エラーを握りつぶす。
child.stdin.on('error', () => {});
let stderr = '';
let buffer = '';
let nextId = 1;
const responses = new Map();
child.stderr.on('data', (chunk) => (stderr += chunk));
// 【補足】stdout はチャンク単位で届くので、バッファに貯めて改行ごとに 1 メッセージとして JSON 解析し、
// id を持つ応答だけを responses（id → 応答）に保存する。
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      if (message.id != null) responses.set(message.id, message);
    } catch {
      // Adapter logs may share stdout; only JSON-RPC responses matter here.
      // アダプターのログが stdout に混ざることがある。ここで必要なのは JSON-RPC の応答だけ。
    }
  }
});

// 【補足】send: 1 行の JSON を書き込む。waitFor: 指定 id の応答が届くまで 50ms 間隔でポーリングする。
// request: id を採番して送信し、応答の result を返す（error なら例外）。
const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
const waitFor = async (id, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (responses.has(id)) return responses.get(id);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeout id=${id}; stderr=${stderr.slice(-500)}`);
};
const request = async (method, params = {}) => {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method, params });
  const response = await waitFor(id);
  if (response.error) throw new Error(JSON.stringify(response.error));
  return response.result;
};
// 【補足】MCP ツール結果の content 配列からテキスト部分だけを連結する。
const textOf = (result) =>
  (result?.content || []).map((part) => part.text || '').join('\n');
// chrome-devtools-mcp emits each node as `- role "label" [uid=...]`, so the
// uid trails the label; find the labelled line, then pull the trailing uid.
// chrome-devtools-mcp は各ノードを `- role "label" [uid=...]` の形で出力するので、uid はラベルの後ろに
// 付く。ラベルを含む行を探し、末尾の uid を取り出す。
const uidFor = (snapshotText, label) =>
  snapshotText
    .split('\n')
    .find((line) => line.includes(label))
    ?.match(/\[uid=([^\]]+)\]/)?.[1];
// 【補足】MCP の tools/call を呼ぶ。ツール側のエラー（result.isError）も例外に変換する。
const call = async (name, args = {}) => {
  const result = await request('tools/call', { name, arguments: args });
  if (result?.isError) throw new Error(`${name}: ${textOf(result)}`);
  return result;
};
// 【補足】read() を 100ms 間隔で呼び、predicate を満たす値が得られるまで待つ（既定 5 秒）。
// ページ遷移やイベント反映の遅れを吸収するためのポーリング。
const waitUntil = async (read, predicate, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  let value;
  let lastError;
  while (Date.now() < deadline) {
    try {
      value = await read();
      if (predicate(value)) return value;
    } catch (error) {
      // Transient CDP errors (page navigating, target destroyed) are expected
      // while polling; retry until the deadline instead of failing the run.
      // ポーリング中の一時的な CDP エラー（ページ遷移中、ターゲット破棄など）は想定内。
      // 実行全体を失敗させず、期限まで再試行する。
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (value === undefined) {
    throw new Error(`waitUntil: read never succeeded: ${lastError?.message}`);
  }
  if (!predicate(value)) {
    throw new Error(
      `waitUntil: timed out after ${timeoutMs}ms without matching predicate`,
    );
  }
  return value;
};
// 【補足】元のページへの復元を、メインのアダプターを止めた後に「新しい別のアダプタープロセス」で
// list_pages して確認する。選択中ページの URL が expectedUrl と一致すれば true。
// 新しい接続で確認することで、トンネルの再接続（/cdp の 2 回目の結び付け）も同時に検証している。【推測】
const verifyCurrentPage = async (expectedUrl) => {
  const verifier = spawn(command, ['--wsEndpoint', endpoint], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  verifier.stdin.on('error', () => {});
  let verifierBuffer = '';
  let verifierStderr = '';
  const verifierResponses = new Map();
  verifier.stderr.on('data', (chunk) => (verifierStderr += chunk));
  verifier.stdout.on('data', (chunk) => {
    verifierBuffer += chunk;
    let newline;
    while ((newline = verifierBuffer.indexOf('\n')) >= 0) {
      const line = verifierBuffer.slice(0, newline).trim();
      verifierBuffer = verifierBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.id != null) verifierResponses.set(message.id, message);
      } catch {
        // Adapter logs may share stdout; only JSON-RPC responses matter here.
        // アダプターのログが stdout に混ざることがある。ここで必要なのは JSON-RPC の応答だけ。
      }
    }
  });
  const verifierRequest = async (id, method, params = {}) => {
    verifier.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
    );
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const response = verifierResponses.get(id);
      if (response) {
        if (response.error) throw new Error(JSON.stringify(response.error));
        return response.result;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `verification timeout; stderr=${verifierStderr.slice(-500)}`,
    );
  };
  try {
    await verifierRequest(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'qwen-cdp-restore-verifier', version: '1' },
    });
    verifier.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    const pages = textOf(
      await verifierRequest(2, 'tools/call', {
        name: 'list_pages',
        arguments: {},
      }),
    );
    return parseSelectedPageUrl(pages) === new URL(expectedUrl).href;
  } finally {
    await stopChild(verifier);
  }
};

// 【補足】ここからがテスト本体。各検証結果を checks に記録する（例外は checks.error に入れて続行判定）。
// トップレベル await は ESM（.mjs）なので使える。
const checks = {};
let originalUrl;
let verifyRestoredPage = false;
try {
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'qwen-cdp-full-smoke', version: '1' },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const tools = await request('tools/list');
  checks.toolCount = tools.tools?.length || 0;

  const pages = textOf(await call('list_pages'));
  originalUrl = process.env.RESTORE_URL || parseSelectedPageUrl(pages);
  if (!originalUrl) {
    throw new Error('Cannot capture a restorable URL for the selected page');
  }
  checks.originalUrlCaptured = true;
  await call('navigate_page', { type: 'url', url: fixtureUrl });

  const snapshot = textOf(await call('take_snapshot'));
  const buttonUid = uidFor(snapshot, 'button "Run fixture action"');
  const linkUid = uidFor(snapshot, 'link "Open fixture target"');
  checks.snapshot = snapshot.includes('Qwen CDP Fixture');
  checks.buttonFound = Boolean(buttonUid);
  checks.linkFound = Boolean(linkUid);

  if (buttonUid) {
    try {
      await call('click', { uid: buttonUid });
      checks.clickReturned = true;
    } catch (error) {
      checks.clickError = error.message;
    }
  }
  const afterClick = await waitUntil(
    async () => textOf(await call('take_snapshot')),
    (text) => text.includes('clicked'),
  );
  const freshLinkUid = uidFor(afterClick, 'link "Open fixture target"');
  checks.linkAppeared = Boolean(freshLinkUid);
  checks.buttonClick = afterClick.includes('clicked');

  const consoleMessages = await waitUntil(
    async () => textOf(await call('list_console_messages')),
    (text) => text.includes('qwen-fixture-clicked'),
  );
  checks.console = consoleMessages.includes('qwen-fixture-clicked');
  const networkRequests = await waitUntil(
    async () => textOf(await call('list_network_requests')),
    (text) => text.includes('/api/click'),
  );
  checks.network = networkRequests.includes('/api/click');
  // 【補足】1 回のクリックで /api/click がちょうど 1 回だけ記録されること（イベントの重複配信が無いこと）を確認する。
  checks.networkExactlyOnce =
    (networkRequests.match(/\/api\/click/g) || []).length === 1;

  if (freshLinkUid) await call('click', { uid: freshLinkUid });
  const targetSnapshot = await waitUntil(
    async () => textOf(await call('take_snapshot')),
    (text) => text.includes('Target reached'),
  );
  checks.linkNavigation = targetSnapshot.includes('Target reached');
} catch (error) {
  checks.error = error.message;
} finally {
  // 【補足】成否にかかわらず、ユーザーのタブを元の URL に戻してからアダプターを停止し、復元を検証する。
  if (originalUrl) {
    try {
      await call('navigate_page', { type: 'url', url: originalUrl });
    } catch {
      checks.restoreCommandFailed = true;
    }
    verifyRestoredPage = true;
  }
  await stopChild(child);
  if (verifyRestoredPage) {
    try {
      checks.restoredOriginalUrl = await verifyCurrentPage(originalUrl);
    } catch {
      checks.restoreVerificationFailed = true;
    }
  }
}

const passed =
  checks.toolCount >= 20 &&
  checks.snapshot &&
  checks.buttonFound &&
  checks.linkFound &&
  checks.clickReturned &&
  checks.buttonClick &&
  checks.console &&
  checks.network &&
  checks.linkAppeared &&
  checks.linkNavigation &&
  checks.networkExactlyOnce &&
  checks.restoredOriginalUrl &&
  !checks.error &&
  !checks.restoreCommandFailed &&
  !checks.restoreVerificationFailed;

console.log(JSON.stringify(checks, null, 2));
console.log(`FULL-CDP-SMOKE: ${passed ? 'PASS' : 'FAIL'}`);
process.exitCode = passed ? 0 : 1;
