/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CDP トンネル（Plan C, issue #5626）の受け入れテスト用スクリプト群
// （同じ acceptance/ ディレクトリ）で共有する小さなヘルパー関数集。
// - cdp-mcp-smoke.mjs / full-tools-smoke.mjs: cdpEndpoint, isCdpSmokePassed, stopChild, parseSelectedPageUrl など
// - run-real-chrome.mjs: waitForJson, stopChild
// 型定義は acceptance-helpers.d.mts、単体テストは acceptance-helpers.test.ts にある。
// 素の JavaScript（.mjs = ES Modules）なので型注釈は無い。

// 【補足】`/cdp` トンネルの WebSocket URL を返す。環境変数 WS があればそれを優先し、
// 無ければ PORT（既定 4170）から `ws://127.0.0.1:<port>/cdp` を組み立てる。
export const cdpEndpoint = (env = process.env) =>
  env.WS || `ws://127.0.0.1:${env.PORT || 4170}/cdp`;

// 【補足】chrome-devtools-mcp 系の list_pages ツールが返すテキストから、`[selected]` が付いた行の
// ページ URL を取り出す。行形式は 2 通りに対応する:
//   (a) `... (https://example.com/) [selected]` のように括弧内に URL がある形式
//   (b) `1: https://example.com/ [selected]` のように番号の直後に URL がある形式
// URL として解釈できなければ undefined を返す（new URL() が例外を投げるため try/catch）。
export const parseSelectedPageUrl = (pages) => {
  const selected =
    pages.split('\n').find((line) => line.includes('[selected]')) || '';
  const parenthesized = selected.match(
    /\(([\w-]+:\S*)\)\s*\[selected\]\s*$/,
  )?.[1];
  const direct = selected.match(/^\s*\d+:\s+(\S+)/)?.[1];
  const candidate = parenthesized || direct;
  if (!candidate) return undefined;
  try {
    return new URL(candidate).href;
  } catch {
    return undefined;
  }
};

// 【補足】url を繰り返し fetch し、JSON 応答が predicate を満たすまで待つ（ポーリング）。
// - 各リクエストには残り時間を上限とする AbortSignal.timeout() を付け、全体の期限を超えないようにする。
// - 失敗（接続エラー・非 2xx・predicate 不一致）時は最大 250ms 待って再試行する。
// - 期限切れ時は最後のエラー内容を含めて例外を投げる。fetchImpl はテストで差し替えるための引数。
// run-real-chrome.mjs でデーモンやフィクスチャサーバーの起動待ちに使われる。
export const waitForJson = async (
  url,
  predicate,
  timeoutMs = 30_000,
  fetchImpl = fetch,
) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(1, deadline - Date.now());
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(remaining),
      });
      if (response.ok) {
        const value = await response.json();
        if (predicate(value)) return value;
      }
    } catch (error) {
      lastError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, remaining)),
      );
    }
  }
  throw new Error(
    `Timed out waiting for ${url}: ${lastError?.message || 'predicate never matched'}`,
  );
};

// Wait for 'close' rather than 'exit': a child that fails to spawn never
// emits 'exit', but it always emits 'close' (after the 'error' event).
// 'exit' ではなく 'close' を待つ: 起動（spawn）に失敗した子プロセスは 'exit' を発行しないが、
// 'close' は（'error' イベントの後に）必ず発行するため。
const waitForExit = (child) => {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    child.once('close', resolve);
  });
};

// 【補足】子プロセスを穏やかに停止する。手順:
//  1. 起動失敗・既に終了済みなら何もしない。
//  2. SIGTERM を送り、終了か graceMs（既定 3 秒）経過のどちらか早い方まで待つ（Promise.race）。
//  3. まだ生きていれば SIGKILL で強制終了し、終了を待つ。
export const stopChild = async (child, { graceMs = 3_000 } = {}) => {
  // A failed spawn leaves pid undefined with exitCode/signalCode both null,
  // and its 'close' already fired — there is nothing to stop or wait for.
  // 起動に失敗した場合は pid が undefined で exitCode/signalCode はどちらも null、
  // かつ 'close' は既に発行済み — 止めるものも待つものも無い。
  if (!child || child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  let graceTimer;
  await Promise.race([
    waitForExit(child),
    new Promise((resolve) => {
      graceTimer = setTimeout(resolve, graceMs);
    }),
  ]);
  clearTimeout(graceTimer);
  if (child.exitCode === null && child.signalCode === null) {
    // kill() returning false means the process is already gone.
    // kill() が false を返したら、プロセスは既に居ない。
    if (!child.kill('SIGKILL')) return;
    await waitForExit(child);
  }
};

// 【補足】cdp-mcp-smoke.mjs の結果判定: MCP ツールが 20 個以上見え、list_pages の結果があり、
// エラーが無ければ合格。
export const isCdpSmokePassed = (out) =>
  out.tools >= 20 && Boolean(out.listPages) && !out.error;
