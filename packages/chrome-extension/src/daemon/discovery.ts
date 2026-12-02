/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Daemon discovery: probe `GET /health` to decide whether a local `qwen serve`
 * daemon is reachable before the side panel opens a session — so the UI can show
 * a "start `qwen serve`" hint instead of a broken chat.
 */

// 【補足】このファイルの役割: ローカルの `qwen serve` デーモンが起動しているかを `GET /health` で確認する。
// （ヘッダー英語説明の訳）デーモン検出: サイドパネルがセッションを開く前に `GET /health` を叩いて
// ローカルの `qwen serve` デーモンに到達できるか判定する。到達できなければ壊れたチャット画面ではなく
// 「`qwen serve` を起動してください」というヒントを UI に出せるようにするため。
// 主な呼び出し元: packages/chrome-extension/src/background/service-worker.ts の start()
// （到達不能なら WebSocket 接続を始めずアイドルのままにし、無駄な再接続ループを防ぐ）。

// 【補足】`import type` は型情報だけを取り込む ESM の構文で、コンパイル後の JS からは消える
// （実行時の依存関係を作らない）。Java の import と違い、値の import と型の import を区別できる。
import type { DaemonConfig } from './config.js';

// 【補足】判別可能なユニオン型（discriminated union）。`reachable` の true/false で
// どちらの形かが決まり、`if (health.reachable)` で分岐すると TypeScript が残りのプロパティ
// （status か error か）を自動で絞り込む。Java の sealed interface + record に近い使い方。
export type DaemonHealth =
  | { reachable: true; status: string }
  | { reachable: false; error: string };

/** Probe the daemon's `/health` endpoint with a short timeout. （デーモンの `/health` エンドポイントを短いタイムアウト付きで確認する） */
// 【補足】処理の流れ:
//   1. AbortController を作り、timeoutMs（既定 2 秒）後に abort() してフェッチを打ち切る。
//   2. baseUrl 末尾のスラッシュを除去して `/health` を付け、トークンがあれば Bearer ヘッダーを付与。
//   3. HTTP エラーは reachable:false、本文が JSON でなくても到達はできたので status は 'ok' 扱い。
//   4. ネットワークエラーや中断（AbortError）は例外として捕まえ reachable:false で返す（例外は投げない）。
//   5. finally でタイマーを必ず解除する。
export async function checkDaemonHealth(
  config: DaemonConfig,
  timeoutMs = 2_000,
): Promise<DaemonHealth> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.baseUrl.replace(/\/+$/, '')}/health`, {
      headers: config.token ? { Authorization: `Bearer ${config.token}` } : {},
      signal: controller.signal,
    });
    if (!res.ok) {
      return { reachable: false, error: `health returned ${res.status}` };
    }
    const body = (await res.json().catch(() => ({}))) as { status?: string };
    return { reachable: true, status: body?.status ?? 'ok' };
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
