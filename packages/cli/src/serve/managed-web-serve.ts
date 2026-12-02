/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「Managed Web ゲートウェイ」モードの HTTP サーバーを起動する。
// ブラウザ向けに Web Shell の静的アセットを配信し、Bearer トークン認証の後ろで
// mountManagedLocalWeb()（managed-local-web.ts）によりループバック上の Java 制御プレーン（apiUrl）へ
// 署名付きで中継する。ターミナルの WebSocket アップグレードも Java 側へ転送する。
// 呼び出し元: packages/cli/src/commands/serve.ts（動的 import で runManagedWebServe() を呼ぶ）。
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { isAbsolute } from 'node:path';
import express from 'express';
import {
  allowOriginCors,
  bearerAuth,
  hostAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import {
  forwardManagedTerminalUpgrade,
  isManagedTerminalUpgradePath,
  mountManagedLocalWeb,
} from './managed-local-web.js';
import { resolveServeToken } from './serve-token.js';
import { isLoopbackAddress } from './loopback-binds.js';
import {
  installRemoteSelfOriginMiddleware,
  installSelfOriginStripMiddleware,
} from './server/self-origin.js';
import { mountWebShellAssets } from './web-shell-static.js';
import { resolveWebShellDir } from './web-shell-resolver.js';

// 【補足】JSON 設定ファイルの内容。apiUrl は Java 制御プレーンのループバック origin、
// tenantId/actorId は中継時の識別子、signingKeyFile は要求署名用の鍵ファイルの絶対パス。
interface ManagedWebConfig {
  apiUrl: string;
  tenantId: string;
  actorId: string;
  signingKeyFile: string;
}

interface ManagedWebServeOptions {
  configFile: string;
  hostname: string;
  port: number;
  token?: string;
  allowOrigins?: string[];
}

// 【補足】設定ファイルを読み、厳格に検証する。4 つのキーちょうど（すべて文字列）であること、
// apiUrl が認証情報・パス・クエリ・フラグメントを持たないループバックの http origin であること、
// tenantId/actorId が安全な文字 1〜128 文字であること、signingKeyFile が絶対パスであることを要求する。
// 外部ホストへ署名付き要求を流してしまう事故を防ぐための制限。
async function readConfig(file: string): Promise<ManagedWebConfig> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new Error('Cannot read the Managed Web gateway JSON configuration.');
  }
  const keys = ['apiUrl', 'tenantId', 'actorId', 'signingKeyFile'];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some(
      (key) =>
        !(key in value) ||
        typeof (value as Record<string, unknown>)[key] !== 'string',
    )
  ) {
    throw new Error(
      `Managed Web configuration requires only ${keys.join(', ')}.`,
    );
  }
  const config = value as ManagedWebConfig;
  let api: URL;
  try {
    api = new URL(config.apiUrl);
  } catch {
    throw new Error('Managed Web apiUrl must be a loopback HTTP origin.');
  }
  if (
    api.protocol !== 'http:' ||
    !isLoopbackAddress(api.hostname) ||
    api.username ||
    api.password ||
    api.pathname !== '/' ||
    api.search ||
    api.hash
  ) {
    throw new Error('Managed Web apiUrl must be a loopback HTTP origin.');
  }
  if (
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(config.tenantId) ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(config.actorId)
  ) {
    throw new Error(
      'Managed Web tenantId and actorId require 1-128 safe characters.',
    );
  }
  if (!isAbsolute(config.signingKeyFile)) {
    throw new Error('Managed Web signingKeyFile must be an absolute path.');
  }
  return config;
}

// 【補足】ゲートウェイを起動し、{ url, finished, close } を返す。処理の流れ:
// 1. 設定と署名鍵を読み、ブラウザ用トークンが空でないこと・署名鍵（32 バイト以上）と別物であることを確認
//    【推測】同じ値だとブラウザに渡したトークンで署名付き要求を偽造できてしまうため。
// 2. Express を組み立てる: 自己 origin ヘッダーの除去 → Host ヘッダー許可リスト → リモート自己 origin の扱い → CORS →
//    静的アセット（認証前に配信）→ bearerAuth → /health・/capabilities → Java 中継 → 404。
// 3. HTTP サーバーを listen し（port=0 なら OS が割り当てた実ポートを後から反映）、
//    'upgrade' イベントでターミナル用パスだけを Java へ転送、それ以外のアップグレードは切断する。
// 4. close() は一度だけ実行され（`??=` でメモ化）、全接続とアップグレード済みソケットを破棄する。
//    finished はサーバー終了時に終了コード（0/1）で解決する Promise。
// deps はテスト用の差し替え口（Web Shell ディレクトリ、シグナルハンドラーの登録有無）。
export async function runManagedWebServe(
  options: ManagedWebServeOptions,
  deps: { webShellDir?: string; installSignalHandlers?: boolean } = {},
) {
  const config = await readConfig(options.configFile);
  const signingKey = await readFile(config.signingKeyFile, 'utf8');
  const token = resolveServeToken(options.token);
  if (
    !token ||
    Buffer.byteLength(signingKey) < 32 ||
    token === signingKey ||
    token === signingKey.trim()
  ) {
    throw new Error(
      'Managed Web requires a non-empty browser token and an independent signing key of at least 32 bytes.',
    );
  }
  if (
    !options.hostname.trim() ||
    !Number.isInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535
  ) {
    throw new Error(
      'Managed Web requires a hostname and a port between 0 and 65535.',
    );
  }
  const webShellDir = deps.webShellDir ?? resolveWebShellDir();
  if (!webShellDir)
    throw new Error('Managed Web requires built Web Shell assets.');

  const app = express();
  app.disable('x-powered-by');
  let port = options.port;
  installSelfOriginStripMiddleware(app, () => port, options.hostname);
  app.use(hostAllowlist(options.hostname, () => port));
  installRemoteSelfOriginMiddleware(app, options.hostname, token);
  app.use(
    allowOriginCors(parseAllowOriginPatterns(options.allowOrigins ?? [])),
  );

  const assets = express();
  mountWebShellAssets(assets, webShellDir, [], false, true);
  app.use((req, res, next) => {
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (['/', '/manifest.webmanifest', '/sw.js'].includes(req.path) ||
        req.path.startsWith('/assets/'))
    ) {
      assets(req, res, next);
    } else next();
  });
  app.use(bearerAuth(token));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/capabilities', (_req, res) => res.json({ mode: 'managed' }));
  mountManagedLocalWeb(app, {
    javaUrl: config.apiUrl,
    signingKey,
    tenantId: config.tenantId,
    actorId: config.actorId,
    productScope: `gateway:${createHash('sha256')
      .update(JSON.stringify([config.apiUrl, config.tenantId, config.actorId]))
      .digest('hex')}`,
    agentId: 'qwen-code',
    managedOnly: true,
  });
  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

  const server = createServer(app);
  server.maxConnections = 256;
  const java = new URL(config.apiUrl);
  const upgradedSockets = new Set<Duplex>();
  server.on('upgrade', (request, socket, head) => {
    const path = (request.url ?? '').split('?')[0] ?? '';
    if (isManagedTerminalUpgradePath(path)) {
      forwardManagedTerminalUpgrade(
        java,
        request,
        socket,
        head,
        upgradedSockets,
      );
    } else {
      socket.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.hostname, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Managed Web has no TCP listener.');
  port = address.port;
  // 【補足】`let finish!:` の `!` は「確定代入アサーション」。直後の Promise コンストラクタ内で
  // 同期的に代入されることをコンパイラに伝える（Java には無い TypeScript 固有の構文）。
  let finish!: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve, reject) => {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
        process.removeListener(signal, stop);
      server.close((error) => {
        finish(error ? 1 : 0);
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
      // Upgraded terminal sockets are not covered by closeAllConnections();
      // destroy them so a connected terminal cannot block shutdown.
      // アップグレード済みのターミナルソケットは closeAllConnections() の対象外なので、
      // 接続中のターミナルが終了処理を妨げないよう明示的に破棄する。
      for (const socket of upgradedSockets) socket.destroy();
      upgradedSockets.clear();
    });
    return closing;
  };
  const stop = () => {
    void close().catch(() => {});
  };
  if (deps.installSignalHandlers !== false) {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
      process.once(signal, stop);
  }
  // 【補足】IPv6 アドレス（':' を含む）は URL 上で `[::1]` のように角括弧で囲む必要がある。
  const host = options.hostname.includes(':')
    ? `[${options.hostname.replace(/^\[|\]$/gu, '')}]`
    : options.hostname;
  return { url: `http://${host}:${port}`, finished, close };
}
