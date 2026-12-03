/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: telemetry.ts の legacySessionTelemetryRoutes（テレメトリ用に列挙した
// 旧来の `/session...` 系ルート一覧）と、実際に Express に登録されるルートが一致しているかを検査する
// 「ドリフトガード（drift guard）」テスト。ルートを追加・削除したのに一覧を更新し忘れると、
// そのリクエストのスパンに正しいルート名やワークスペース帰属が付かなくなるため、双方向で一致を要求する。
// 各 register*Routes 関数（serve/routes/ 配下）を本物の express アプリに対して呼び、
// ハンドラーは実行せずにルーターのスタック（登録情報）だけを読む。
import express, { type RequestHandler } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { registerA2uiActionRoutes } from '../routes/a2ui-action.js';
import { registerPermissionRoutes } from '../routes/permission.js';
import { registerSessionCatalogRoutes } from '../routes/session-catalog.js';
import { registerSessionRoutes } from '../routes/session.js';
import { registerSseEventsRoutes } from '../routes/sse-events.js';
import { legacySessionTelemetryRoutes } from './telemetry.js';

// 【補足】Express 内部のルーター層（Layer）のうち、このテストが読むフィールドだけを抜き出した型。
// Express は公開型を提供していないため、必要最小限の形を自前で宣言し unknown からキャストして使う。
// route: app.get() 等で登録された個別ルート / handle.stack: ネストした Router の子レイヤー。
interface RouterLayer {
  route?: {
    path?: unknown;
    methods?: Record<string, boolean>;
  };
  handle?: {
    stack?: RouterLayer[];
  };
}

// 【補足】レイヤー配列を再帰的に辿り、`/session`・`/sessions`・`/permission` で始まる明示的なルートを
// "METHOD /path" 形式の文字列として集める。path が配列で登録されている場合にも対応する。
// `(path): path is string => ...` は型ガード（type predicate）で、filter 後の配列を string[] に絞り込む。
function collectExplicitRoutes(layers: RouterLayer[]): string[] {
  const routes: string[] = [];
  for (const layer of layers) {
    const routePath = layer.route?.path;
    const paths =
      typeof routePath === 'string'
        ? [routePath]
        : Array.isArray(routePath)
          ? routePath.filter((path): path is string => typeof path === 'string')
          : [];
    for (const [method, enabled] of Object.entries(
      layer.route?.methods ?? {},
    )) {
      if (!enabled) continue;
      for (const path of paths) {
        if (/^\/(session|sessions|permission)(?:\/|$)/.test(path)) {
          routes.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    if (layer.handle?.stack) {
      routes.push(...collectExplicitRoutes(layer.handle.stack));
    }
  }
  return routes;
}

describe('legacy session telemetry route drift guard', () => {
  // 【補足】登録済みルート集合とカタログをソートして完全一致で比較する。toEqual なので
  // 「カタログにあるが未登録」「登録済みだがカタログにない」のどちらも失敗になる（双方向の検査）。
  it('matches the explicit Express route registrations in both directions', () => {
    const app = express();
    const pass: RequestHandler = (_req, _res, next) => next();
    const mutate = () => pass;
    // 【補足】依存オブジェクトはルート登録時に参照されないので、空オブジェクトを型だけ合わせて渡す。
    // `Parameters<typeof fn>[1]` は「関数 fn の第 2 引数の型」を取り出すユーティリティ型。

    registerSessionCatalogRoutes(
      app,
      {} as Parameters<typeof registerSessionCatalogRoutes>[1],
    );
    registerSessionRoutes(app, {
      boundWorkspace: '/workspace/primary',
      bridge: {} as Parameters<typeof registerSessionRoutes>[1]['bridge'],
      workspaceRegistry: {} as Parameters<
        typeof registerSessionRoutes
      >[1]['workspaceRegistry'],
      archiveCoordinator: {} as Parameters<
        typeof registerSessionRoutes
      >[1]['archiveCoordinator'],
      mutate,
      sendBridgeError: vi.fn(),
      sessionShellCommandEnabled: true,
      languageCodes: [],
    });
    registerPermissionRoutes(app, {
      bridge: {} as Parameters<typeof registerPermissionRoutes>[1]['bridge'],
      workspaceRegistry: {} as Parameters<
        typeof registerPermissionRoutes
      >[1]['workspaceRegistry'],
      mutate,
      sendPermissionVoteError: vi.fn(),
    });
    registerSseEventsRoutes(app, {
      bridge: {} as Parameters<typeof registerSseEventsRoutes>[1]['bridge'],
      workspaceRegistry: {} as Parameters<
        typeof registerSseEventsRoutes
      >[1]['workspaceRegistry'],
      sendBridgeError: vi.fn(),
      resolveSubagentSessionRuntime: vi.fn(),
    });
    registerA2uiActionRoutes(app, {
      boundWorkspace: '/workspace/primary',
      mutate,
      safeBody: () => ({}),
      getMcpServers: async () => [],
    });

    // 【補足】Express 5 ではアプリのルーターが `app.router` に公開されている。型定義には無いため
    // unknown 経由でキャストして内部のスタックを読む。
    const router = (app as unknown as { router: { stack: RouterLayer[] } })
      .router;
    const registered = collectExplicitRoutes(router.stack).sort();
    const catalog = legacySessionTelemetryRoutes
      .map(({ method, path }) => `${method} ${path}`)
      .sort();

    expect(registered).toEqual(catalog);
  });
});
