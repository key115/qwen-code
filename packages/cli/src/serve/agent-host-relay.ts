/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview `session_send` relay on a Host daemon (session-multi-agent design §9.3).
 *
 * A Claude / Codex turn running on a Host gets a stdio MCP server
 * (`qwen agents session-send-mcp --url <relay>`) that posts the agent's
 * outbound message here, over loopback. The handler pushes it into that run's
 * event stream as a `session_send` event, which the Host forwards to the
 * coordinator with the rest of the run's events.
 *
 * Wire contract (the MCP command must match):
 *   POST /agent-host-relay/runs/:runId/send
 *   Authorization: Bearer $QWEN_SESSION_SEND_TOKEN
 *   {"text": "..."}  → 200 {"ok": true}
 *
 * Mounted before the daemon's bearer gate: the MCP child holds only the
 * per-run token. Loopback peers only.
 *
 * 日本語
 * Host デーモン上の `session_send` 中継（relay）（session-multi-agent 設計 §9.3）。
 *
 * Host 上で動く Claude / Codex のターンには stdio MCP サーバー
 * （`qwen agents session-send-mcp --url <relay>`）が与えられ、エージェントが送信したいメッセージを
 * ループバック経由でここへ POST する。ハンドラーはそれを `session_send` イベントとしてその実行（run）の
 * イベントストリームに流し込み、Host は run の他のイベントと一緒にコーディネーターへ転送する。
 *
 * 通信契約（MCP コマンド側と一致している必要がある）:
 *   POST /agent-host-relay/runs/:runId/send
 *   Authorization: Bearer $QWEN_SESSION_SEND_TOKEN
 *   {"text": "..."}  → 200 {"ok": true}
 *
 * デーモンの Bearer 認証ゲートより前にマウントされる: MCP 子プロセスは run 単位のトークンしか
 * 持たないため。接続元はループバックのみ許可。
 */

// 【補足】このファイルの役割: 外部エージェント（Claude Code / Codex）からの「他メンバーへの送信」を
// Host デーモンが受け取るための小さな HTTP ルートと、run ごとのトークン管理を提供する。
// ルート登録は packages/cli/src/serve/server.ts の registerAgentHostRelayRoutes() 呼び出し、
// run ごとのリレー開設は packages/cli/src/serve/agent-host-client.ts の openAgentHostRelayRun()。
// 状態（runs, baseUrlGetter）はモジュールスコープのシングルトンとして保持される。

import { randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { Application, Request, Response } from 'express';
import {
  formatHostForAuthority,
  isLoopbackAddress,
  isLoopbackBind,
  isWildcardBind,
} from './loopback-binds.js';
import { MAX_EXTERNAL_RECORD_TEXT_LENGTH } from '../acp-integration/session-external-record-params.js';

export const AGENT_HOST_RELAY_PATH = '/agent-host-relay/runs';
// The record writer refuses a longer post; refusing here tells the model the
// send failed instead of answering "sent" for a post that is then dropped.
// レコード書き込み側はこれより長い投稿を拒否する。ここで先に拒否すれば、後で捨てられる投稿に
// 「送信済み」と答えてしまう代わりに、送信失敗をモデルに伝えられる。
const MAX_SEND_TEXT = MAX_EXTERNAL_RECORD_TEXT_LENGTH;

interface RelayRun {
  token: Buffer;
  push(text: string): void;
}

// 【補足】runId → { トークン, イベント投入コールバック }。openAgentHostRelayRun() で登録し、close() で削除する。
const runs = new Map<string, RelayRun>();
// 【補足】ルート登録時に設定される「リレーのベース URL を返す関数」。未登録（undefined）なら
// このデーモンはリレーを提供しない。
let baseUrlGetter: (() => string | undefined) | undefined;

/**
 * The URL a local process reaches this daemon on, or undefined when the
 * daemon is bound to one non-loopback address (nothing local can reach a
 * loopback-only route then).
 *
 * 日本語
 * ローカルのプロセスがこのデーモンに到達するための URL。デーモンがループバックでない単一の
 * アドレスにバインドされている場合は undefined（その場合ローカルからループバック限定ルートに届かない）。
 *
 * 【補足】判定: localhost → 127.0.0.1、ループバックアドレス → そのまま、
 * ワイルドカード（0.0.0.0 / ::）→ IPv6 なら [::1]、IPv4 なら 127.0.0.1。それ以外は undefined。
 */
export function relayBaseUrl(options: {
  hostname: string;
  port: number;
  tls: boolean;
}): string | undefined {
  // TODO(multi-agent): under TLS the MCP child's fetch would reject the
  // daemon's (typically self-signed) certificate on 127.0.0.1, so no relay;
  // a plain loopback listener or a trusted CA would lift this.
  // TODO(multi-agent): TLS 有効時は、MCP 子プロセスの fetch が 127.0.0.1 上のデーモンの
  // （通常は自己署名の）証明書を拒否するため、リレーは提供しない。平文のループバック用リスナーか
  // 信頼された CA があればこの制限は外せる。
  if (!options.port || options.tls) return undefined;
  const scheme = 'http';
  let authority: string | undefined;
  if (options.hostname.toLowerCase() === 'localhost') {
    // TODO(multi-agent): a `localhost` bind that resolved to ::1 only is not
    // reachable on 127.0.0.1; unverified on such a machine.
    // TODO(multi-agent): `localhost` へのバインドが ::1 のみに解決された場合、127.0.0.1 では
    // 到達できない。そのような環境では未検証。
    authority = '127.0.0.1';
  } else if (isLoopbackBind(options.hostname)) {
    authority = formatHostForAuthority(options.hostname);
  } else if (isWildcardBind(options.hostname)) {
    authority = options.hostname.includes(':') ? '[::1]' : '127.0.0.1';
  }
  return authority ? `${scheme}://${authority}:${options.port}` : undefined;
}

// 【補足】接続元ソケットのアドレスがループバックかを判定する。IPv4 射影 IPv6 アドレス
// （`::ffff:127.0.0.1`）の接頭辞を除いてから判定する。
function isLoopbackPeer(req: Request): boolean {
  const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
  return isLoopbackAddress(address);
}

function bearer(req: Request): Buffer | undefined {
  const match = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(
    req.get('authorization') ?? '',
  );
  return match ? Buffer.from(match[1]) : undefined;
}

export function registerAgentHostRelayRoutes(
  app: Application,
  options: { hostname: string; getPort: () => number; tls: boolean },
): void {
  // Read lazily: the port is 0 until `listen()` resolves.
  // 遅延評価する: `listen()` が完了するまでポートは 0 のため。
  baseUrlGetter = () =>
    relayBaseUrl({
      hostname: options.hostname,
      port: options.getPort(),
      tls: options.tls,
    });
  app.post(
    `${AGENT_HOST_RELAY_PATH}/:runId/send`,
    // The daemon's body parser is installed after its bearer gate.
    // デーモン全体のボディパーサーは Bearer ゲートの後に組み込まれるため、このルート専用に用意する。
    express.json({ limit: '512kb' }),
    (req: Request, res: Response) => {
      if (!isLoopbackPeer(req)) {
        res.status(403).json({ error: 'loopback_only' });
        return;
      }
      const run = runs.get(String(req.params['runId']));
      const token = bearer(req);
      if (
        !run ||
        !token ||
        token.length !== run.token.length ||
        !timingSafeEqual(token, run.token)
      ) {
        // One answer for "no such run" and "wrong token".
        // 「該当 run なし」と「トークン不一致」に同じ応答を返す。
        // 【推測】run の存在有無を外部から推測させないため。
        // 【補足】timingSafeEqual は比較時間が一致位置に依存しない定数時間比較で、タイミング攻撃を防ぐ。
        // 長さが異なると例外を投げるため、先に長さを比較している。
        res.status(401).json({ error: 'invalid_session_send_token' });
        return;
      }
      const text = (req.body as { text?: unknown } | undefined)?.text;
      if (
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > MAX_SEND_TEXT
      ) {
        res.status(400).json({ error: 'invalid_text' });
        return;
      }
      run.push(text);
      res.json({ ok: true });
    },
  );
}

export interface AgentHostRelayRun {
  /** For `--url`: `<base>/agent-host-relay/runs/<runId>/send`. （MCP コマンドの `--url` に渡す URL） */
  url: string;
  /** For `QWEN_SESSION_SEND_TOKEN`. （環境変数 `QWEN_SESSION_SEND_TOKEN` に渡すトークン） */
  token: string;
  close(): void;
}

/** Whether this daemon can offer agent-host relays at all (an addressable base URL). （このデーモンがそもそもリレーを提供できるか＝到達可能なベース URL があるか） */
export function hasAgentHostRelay(): boolean {
  return Boolean(baseUrlGetter?.());
}

/**
 * Opens the relay for one run. Undefined when this daemon has no relay
 * route mounted or no loopback address (the turn then runs without
 * `session_send`).
 *
 * 日本語
 * 1 つの run のためにリレーを開く。このデーモンにリレールートがマウントされていない、または
 * ループバックアドレスが無い場合は undefined（そのターンは `session_send` 無しで実行される）。
 *
 * 【補足】32 バイトの乱数トークンを生成して runs に登録する。close() は、同じ runId で後から
 * 別のエントリが登録されていた場合に誤って消さないよう、自分のエントリであるときだけ削除する。
 */
export function openAgentHostRelayRun(
  runId: string,
  push: (text: string) => void,
): AgentHostRelayRun | undefined {
  const base = baseUrlGetter?.();
  if (!base) return undefined;
  const token = randomBytes(32).toString('base64url');
  const entry: RelayRun = { token: Buffer.from(token), push };
  runs.set(runId, entry);
  return {
    url: `${base}${AGENT_HOST_RELAY_PATH}/${encodeURIComponent(runId)}/send`,
    token,
    close: () => {
      if (runs.get(runId) === entry) runs.delete(runId);
    },
  };
}

/** Test seam. （テスト用の差し込み口。モジュールスコープの状態をリセットする） */
export function resetAgentHostRelayForTests(): void {
  runs.clear();
  baseUrlGetter = undefined;
}
