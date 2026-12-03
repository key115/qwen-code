#!/usr/bin/env node
/**
 * API Preconnect Latency Benchmark
 *
 * Measures the real TCP+TLS connection reuse benefit of preconnect by using
 * undici (the same library as apiPreconnect.ts) within a single process.
 *
 * Unlike the previous curl-based approach, this correctly measures connection
 * pool reuse: the same dispatcher instance is shared between the preconnect
 * HEAD request and the subsequent measured request, just like in production.
 *
 * Usage:
 *   node scripts/benchmark-api-latency.mjs
 *
 * Environment variables:
 *   ITERATIONS=3              Number of cold/warm pairs per endpoint (default: 3)
 *   REQUEST_TIMEOUT_MS=5000   Per-request timeout in ms (default: 5000)
 *   BENCHMARK_URLS            Space-separated extra URLs to benchmark
 *
 * 日本語
 * API 事前接続（preconnect）のレイテンシーベンチマーク。
 *
 * 単一プロセス内で undici（apiPreconnect.ts と同じライブラリ）を使い、preconnect による
 * TCP + TLS 接続の再利用効果を実測する。
 *
 * 以前の curl ベースの方式と違い、コネクションプールの再利用を正しく測れる。
 * 本番と同じく、preconnect の HEAD リクエストとその後に計測するリクエストで
 * 同じ dispatcher インスタンスを共有するため。
 *
 * 使い方: `node scripts/benchmark-api-latency.mjs`
 *
 * 環境変数:
 *   ITERATIONS          エンドポイントごとの cold/warm 計測ペア数（既定 3）
 *   REQUEST_TIMEOUT_MS  リクエストごとのタイムアウト（ミリ秒、既定 5000）
 *   BENCHMARK_URLS      追加で計測する URL（空白区切り）
 *
 * 【補足】このファイルの役割: CLI 起動時に LLM API サーバーへ先に接続しておく最適化
 * （packages/cli/src/utils/apiPreconnect.ts。startup-prefetch.ts から使われる）が
 * どれだけ初回リクエストを速くするかを手動で確かめるための開発者向けスクリプト。
 * CI では実行されない。「cold（新規接続）」と「warm（接続済みプールを再利用）」の
 * 平均時間差を表で出力する。
 */

import { createRequire } from 'module';
import { performance } from 'perf_hooks';

// Resolve undici from the core package (same version used by preconnect)
// undici は core パッケージから解決する（preconnect が使うのと同じバージョン）
// 【補足】ESM では `require` が使えないため createRequire() で CommonJS 用の require を作っている。
// packages/core/node_modules を直接指すので、依存インストール済みであることが前提。
const require = createRequire(import.meta.url);
const { Agent } = require('../packages/core/node_modules/undici/index.js');

const ITERATIONS = parseInt(process.env['ITERATIONS'] ?? '3', 10);
const REQUEST_TIMEOUT_MS = parseInt(
  process.env['REQUEST_TIMEOUT_MS'] ?? '5000',
  10,
);

const DEFAULT_ENDPOINTS = [
  { url: 'https://api.openai.com', label: 'OpenAI' },
  { url: 'https://api.anthropic.com', label: 'Anthropic' },
  {
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    label: 'DashScope (openai-compatible)',
  },
];

const extraUrls = process.env['BENCHMARK_URLS']
  ? process.env['BENCHMARK_URLS']
      .split(' ')
      .filter(Boolean)
      .map((url) => ({ url, label: url }))
  : [];

const ENDPOINTS = [...DEFAULT_ENDPOINTS, ...extraUrls];

// ---------------------------------------------------------------------------

// 【補足】undici の Agent（= コネクションプール。Java の HttpClient の接続プールに相当）を新規作成する。
// keepAliveTimeout を 60 秒にして、preconnect で張った接続が計測リクエストまで生き残るようにする。
function newDispatcher() {
  return new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
  });
}

// 【補足】指定 dispatcher（接続プール）経由で 1 回リクエストし、かかった時間（ミリ秒）を返す。
// Node 組み込みの fetch に `dispatcher` オプションを渡すと、その undici Agent の接続が使われる。
async function fetchOnce(url, dispatcher, method = 'HEAD') {
  const start = performance.now();
  try {
    await fetch(url, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'User-Agent': 'QwenCode-Benchmark/1.0' },
      dispatcher,
    });
  } catch (err) {
    // Timeouts and non-2xx are fine — we only care about connection timing
    // タイムアウトや 2xx 以外の応答でも構わない。関心があるのは接続にかかる時間だけ
    if (err?.name === 'TimeoutError') {
      return performance.now() - start; // still records the time spent （かかった時間は記録する）
    }
  }
  return performance.now() - start;
}

/**
 * Cold measurement: brand-new dispatcher, no preconnect.
 * Returns elapsed ms of the measured request.
 *
 * 日本語
 * cold 計測: 新品の dispatcher を使い、preconnect なしで 1 回リクエストする。
 * 計測したリクエストの経過ミリ秒を返す。
 */
async function measureCold(url) {
  const dispatcher = newDispatcher();
  return fetchOnce(url, dispatcher, 'HEAD');
}

/**
 * Warm measurement: same dispatcher for preconnect HEAD + measured request.
 * Returns elapsed ms of the measured request only (not the preconnect time).
 *
 * 日本語
 * warm 計測: preconnect の HEAD と計測リクエストで同じ dispatcher を使う。
 * 計測リクエストのみの経過ミリ秒を返す（preconnect にかかった時間は含めない）。
 */
async function measureWarm(url) {
  const dispatcher = newDispatcher();
  // Preconnect — mirrors apiPreconnect.ts behaviour
  // preconnect（事前接続）。apiPreconnect.ts の動作を再現する
  await fetchOnce(url, dispatcher, 'HEAD').catch(() => {});
  // Measured request reuses the warmed connection from the same pool
  // 計測リクエストは、同じプール内の温まった（接続済みの）コネクションを再利用する
  return fetchOnce(url, dispatcher, 'HEAD');
}

// ---------------------------------------------------------------------------

function fmt(ms) {
  return `${ms.toFixed(1)}ms`;
}

function avg(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// 【補足】1 つのエンドポイントについて cold / warm を ITERATIONS 回ずつ交互に計測し、
// 平均値・短縮時間・改善率（%）を返す。
async function benchmarkEndpoint({ url, label }) {
  console.log(`\n  ${label}`);
  console.log(`  ${url}`);

  const coldTimes = [];
  const warmTimes = [];

  for (let i = 0; i < ITERATIONS; i++) {
    const cold = await measureCold(url);
    coldTimes.push(cold);

    // Brief pause so the OS can release the cold connection
    // OS が cold 計測の接続を解放できるよう、少し待つ
    await new Promise((r) => setTimeout(r, 500));

    const warm = await measureWarm(url);
    warmTimes.push(warm);

    console.log(`    run ${i + 1}: cold=${fmt(cold)}  warm=${fmt(warm)}`);

    await new Promise((r) => setTimeout(r, 500));
  }

  const avgCold = avg(coldTimes);
  const avgWarm = avg(warmTimes);
  const saved = avgCold - avgWarm;
  const pct = avgCold > 0 ? (saved / avgCold) * 100 : 0;

  return { label, url, avgCold, avgWarm, saved, pct };
}

// ---------------------------------------------------------------------------

// 【補足】ここからがメイン処理。.mjs（ESM）なのでトップレベル await が使え、
// エンドポイントを 1 つずつ順番に（並列ではなく）計測する。並列にすると計測同士が干渉するため。
console.log('=== Qwen Code API Preconnect Latency Benchmark ===');
console.log(`Iterations per endpoint : ${ITERATIONS}`);
console.log(`Request timeout         : ${REQUEST_TIMEOUT_MS}ms`);
console.log('\nRunning...');

const results = [];
for (const endpoint of ENDPOINTS) {
  const result = await benchmarkEndpoint(endpoint);
  results.push(result);
}

// Summary table
// 結果の集計表。改善率 30% 以上は ✓、10〜30% は ~、10% 未満は ✗
console.log('\n\n=== Results ===\n');
console.log(
  'Endpoint'.padEnd(36) +
    'Cold (avg)'.padStart(12) +
    'Warm (avg)'.padStart(12) +
    'Saved'.padStart(10) +
    'Improvement'.padStart(13),
);
console.log('─'.repeat(83));

for (const r of results) {
  const status = r.pct >= 30 ? '✓' : r.pct >= 10 ? '~' : '✗';
  console.log(
    r.label.slice(0, 35).padEnd(36) +
      fmt(r.avgCold).padStart(12) +
      fmt(r.avgWarm).padStart(12) +
      fmt(r.saved).padStart(10) +
      `${r.pct.toFixed(1)}% ${status}`.padStart(13),
  );
}

console.log('\nLegend: ✓ ≥30% improvement   ~ 10–30%   ✗ <10%');
