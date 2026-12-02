/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: routes/workspace-local-control.ts の registerWorkspaceLocalControlRoutes()
// が登録する Local Control（同一 LAN 内のスマートフォン等から Web Shell を操作するための LAN リスナー）の
// ルート（`GET /workspace/local-control`、`POST .../enable`、`POST .../disable`）の単体テスト。
// LocalControlService はモックし、ルート層の責務を検証する:
// - 有効化の前提条件（ループバックバインド、Web Shell の有無）と、バインド失敗の HTTP エラー変換・ログ出力
// - ペアリング用シークレット（URL フラグメントのトークンと QR コード）を誰に返し、誰には伏せるか（#9106）
// - HTTP で指定された LAN アドレスを「由来（provenance）」で許可する関門（#14136）
// 一部のテストは実際に http.Server を 127.0.0.1 の空きポートで listen し、tagListener() で
// リスナー種別（local-control / remote-access）を付与して、リスナーごとの扱いの違いを再現する。
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestHandler } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTHENTICATED_REQUEST } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import {
  findExplicitCandidate,
  listLanCandidates,
} from '../local-control/lan-interfaces.js';
import {
  InvalidLocalControlTargetError,
  LocalControlBindError,
  type LocalControlService,
} from '../local-control/service.js';
import { registerWorkspaceLocalControlRoutes } from './workspace-local-control.js';
import {
  writeStderrLineSafe,
  writeStdoutLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】stdout / stderr 出力関数だけをモックに差し替え、他の関数は実物を使う（importOriginal で元モジュールを取得）。
// ペアリング URL を端末に出したか、エラーを stderr に出したかの検証に使う。
vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/stdioHelpers.js')>();
  return {
    ...actual,
    writeStderrLineSafe: vi.fn(),
    writeStdoutLineSafe: vi.fn(),
  };
});

// The enable route gates posted addresses on the live candidate list and the
// withUiData payload checks whether the granted address is still held; both
// are stubbed per test so no host interface state leaks in.
//
// 日本語
// enable ルートは送信されたアドレスを現在の候補一覧と照合して通すか判断し、withUiData のペイロードは
// 許可済みアドレスがまだホストに存在するかを確認する。どちらもテストごとにスタブ化し、
// 実行マシンのネットワークインターフェースの状態がテストに漏れ込まないようにする。
vi.mock('../local-control/lan-interfaces.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../local-control/lan-interfaces.js')>();
  return {
    ...actual,
    listLanCandidates: vi.fn(() => []),
    findExplicitCandidate: vi.fn(() => undefined),
  };
});

/** Marks the request bearer-authenticated the way `bearerAuth` does after
 *  verifying a token — the routes key the pairing-secret redaction on it
 *  (#9106).
 *
 *  日本語
 *  `bearerAuth` がトークン検証後に行うのと同じ方法で、リクエストに「Bearer 認証済み」の印を付ける。
 *  ルートはこの印を見てペアリング用シークレットを伏せるかどうかを決める（#9106）。
 *  【補足】AUTHENTICATED_REQUEST は Symbol キー。文字列キーと衝突しない隠しプロパティとして使われる。 */
const asAuthenticated: RequestHandler = (req, _res, next) => {
  (req as unknown as Record<symbol, true>)[AUTHENTICATED_REQUEST] = true;
  next();
};

describe('Local Control routes', () => {
  // 【補足】各テストの前に LAN 候補を空、明示アドレスの存在確認を「存在しない」に戻す。
  // vi.mocked() はモック関数としての型を付けるだけのヘルパー（実行時は同じ関数）。
  beforeEach(() => {
    vi.mocked(listLanCandidates).mockReturnValue([]);
    vi.mocked(findExplicitCandidate).mockClear();
    vi.mocked(findExplicitCandidate).mockReturnValue(undefined);
  });

  // 【補足】Local Control リスナー自身から disable が来た場合、service.disable() が接続を閉じても
  // 先に 200 { active: false } の応答が届くことを検証する。モックの disable は closeAllConnections() で
  // 全接続を即座に切るので、ルートが停止完了を待ってから応答する実装だと応答が失われてテストが失敗する。
  it('flushes a LAN disable response before closing its connection', async () => {
    const app = express();
    const server = createServer(app);
    const disable = vi.fn(async () => {
      server.closeAllConnections();
      return { active: false };
    });
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        disable,
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    tagListener(server, {
      kind: 'local-control',
      authority: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
    });

    try {
      const response = await request(server)
        .post('/workspace/local-control/disable')
        .set('Host', `127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ active: false });
      expect(disable).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】enable ルートは strict でない mutate() を使うので、トークン無しのループバック要求でも
  // 有効化できることを検証する（モックの mutate は strict 指定時だけ 401 を返す）。
  it('allows tokenless loopback enable through the route listener gate', async () => {
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
      } as unknown as LocalControlService,
      mutate: (opts) => (_req, res, next) => {
        if (opts?.strict) {
          res.status(401).json({ code: 'token_required' });
          return;
        }
        next();
      },
      safeBody: () => ({}),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(response.body.active).toBe(true);
    expect(enable).toHaveBeenCalledOnce();
  });

  it('rejects runtime enable when the primary bind is not loopback', async () => {
    // The runtime route preserves the same documented deployment boundary as
    // the `--local-control` CLI flag.
    // 実行時の有効化ルートも、`--local-control` CLI フラグと同じ文書化されたデプロイ境界を守る。
    // 【補足】デーモン本体が 0.0.0.0（全インターフェース）にバインドされているなら 409 で拒否し、
    // service.enable() を呼ばないことを検証する。
    const app = express();
    const enable = vi.fn();
    registerWorkspaceLocalControlRoutes(app, {
      service: { enable } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      primaryBindHostname: '0.0.0.0',
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('local_control_non_loopback_bind');
    expect(enable).not.toHaveBeenCalled();
  });

  // 【補足】プライマリが 127.0.0.1 にバインドされていれば有効化が通ることを検証する（前テストの対になる正常系）。
  it('allows runtime enable on a loopback primary bind', async () => {
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: { enable } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      primaryBindHostname: '127.0.0.1',
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(enable).toHaveBeenCalledOnce();
  });

  // 【補足】Local Control はスマートフォンに Web Shell を配信する機能なので、Web Shell が無い構成では
  // 409 local_control_web_shell_unavailable で拒否することを検証する。
  it('rejects enable when the Web Shell is unavailable', async () => {
    const app = express();
    const enable = vi.fn();
    registerWorkspaceLocalControlRoutes(app, {
      service: { enable } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      webShellAvailable: false,
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('local_control_web_shell_unavailable');
    expect(enable).not.toHaveBeenCalled();
  });

  // 【補足】サービスが InvalidLocalControlTargetError（不正な target）を投げたら 400 の入力エラーに
  // 変換されることを検証する。
  it('maps malformed Local Control targets to input errors', async () => {
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable: vi.fn(async () => {
          throw new InvalidLocalControlTargetError();
        }),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ target: 'http://%' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_local_control_target');
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // バインド権限エラー（EACCES）の LocalControlBindError が 403 bind_denied に変換されること、
  // および診断ログの出し先を 3 パターンで検証する:
  // - stderr: daemonLog 無し → stderr に出す
  // - daemon: daemonLog あり → daemonLog.error のみ（stderr には出さない）
  // - broken-daemon: daemonLog.error 自体が例外 → stderr にフォールバックし、応答は壊れない
  it.each(['stderr', 'daemon', 'broken-daemon'])(
    'logs unexpected enable failures with %s logging',
    async (logging) => {
      const app = express();
      const bindCause = Object.assign(
        new Error('listen EACCES: permission denied'),
        { code: 'EACCES' },
      );
      const failure = new LocalControlBindError(
        'bind_denied',
        'EACCES',
        'Local Control does not have permission to bind the selected address. Check system network permissions and try again.',
        bindCause,
      );
      const daemonLog = logging === 'stderr' ? undefined : { error: vi.fn() };
      if (logging === 'broken-daemon') {
        daemonLog!.error.mockImplementation(() => {
          throw new Error('Log sink closed');
        });
      }
      registerWorkspaceLocalControlRoutes(app, {
        service: {
          enable: vi.fn(async () => {
            throw failure;
          }),
        } as unknown as LocalControlService,
        daemonLog,
        mutate: () => (_req, _res, next) => next(),
        safeBody: () => ({}),
      });
      vi.mocked(writeStderrLineSafe).mockClear();

      const response = await request(app).post(
        '/workspace/local-control/enable',
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: failure.message,
        code: 'bind_denied',
      });
      const diagnostic = `Local Control enable failed (EACCES): ${failure.message}`;
      if (daemonLog) {
        expect(daemonLog.error).toHaveBeenCalledExactlyOnceWith(
          diagnostic,
          failure,
          {
            route: 'POST /workspace/local-control/enable',
            errno: 'EACCES',
          },
        );
      }
      if (logging === 'daemon') {
        expect(writeStderrLineSafe).not.toHaveBeenCalled();
      } else {
        expect(writeStderrLineSafe).toHaveBeenCalledWith(
          `qwen serve: ${diagnostic}`,
        );
      }
    },
  );

  // 【補足】bind 失敗の errno ごとに、型付きのエラーコード（address_in_use / invalid_address）と
  // ユーザー向けメッセージを持つ 409 応答に変換されることを検証する。`$errno` はテスト名へのプレースホルダー。
  it.each([
    {
      errno: 'EADDRINUSE',
      code: 'address_in_use',
      message:
        'The selected Local Control address is already in use. Release the conflicting listener and try again.',
    },
    {
      errno: 'EADDRNOTAVAIL',
      code: 'invalid_address',
      message:
        'The selected Local Control address is no longer available. Refresh the network selection and try again.',
    },
  ] as const)('maps $errno to the typed $code response', async (entry) => {
    const app = express();
    const failure = new LocalControlBindError(
      entry.code,
      entry.errno,
      entry.message,
      Object.assign(new Error(`listen ${entry.errno}`), {
        code: entry.errno,
      }),
    );
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable: vi.fn(async () => {
          throw failure;
        }),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: entry.message, code: entry.code });
  });

  // 【補足】バインド以外の想定外エラーは汎用の 500 local_control_enable_failed になることを検証する。
  it('keeps the generic code for non-bind enable failures', async () => {
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable: vi.fn(async () => {
          throw new Error('Unexpected setup failure');
        }),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('local_control_enable_failed');
  });

  it('keeps serving status when the pairing URL exceeds the QR capacity', async () => {
    // The pairing URL is caller-influenced (`target` deep-links) and can grow
    // past the QR encoder's limit. The QR block is best-effort: the request
    // must stay 200 with the raw URL intact instead of 500ing for as long as
    // Local Control is active (which would wedge the card with no way to
    // disable).
    //
    // 日本語
    // ペアリング URL は呼び出し元の影響を受け（`target` のディープリンク）、QR エンコーダーの上限を
    // 超えて長くなりうる。QR ブロックはベストエフォート: Local Control が有効な間ずっと 500 を返す
    // （無効化する手段のないままカードが固まる）のではなく、200 のまま生の URL をそのまま返す必要がある。
    const oversizedUrl = `http://192.168.1.10:4170/?t=${'a'.repeat(2000)}`;
    const app = express();
    app.use(asAuthenticated);
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url: oversizedUrl })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(response.body.active).toBe(true);
    expect(response.body.url).toBe(oversizedUrl);
    expect(response.body.qrText).toBeUndefined();
  });

  it('renders the QR block for an in-capacity pairing URL', async () => {
    // Happy path must stay covered: the QR block is the primary phone-pairing
    // affordance, and a regression that silently stops assigning `qrText`
    // (encoder upgrade, refactor) should not ship with green tests.
    //
    // 日本語
    // 正常系もカバーし続ける必要がある: QR ブロックはスマートフォンとのペアリングの主要手段であり、
    // `qrText` の設定を黙って止めてしまう退行（エンコーダー更新やリファクタリング）が
    // テストが緑のまま出荷されてはならない。
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    app.use(asAuthenticated);
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(typeof response.body.qrText).toBe('string');
    expect(response.body.qrText.length).toBeGreaterThan(0);
    expect(response.body.urlRedacted).toBeUndefined();
  });

  it('withholds the pairing secret when operator authority is omitted', async () => {
    // Isolated route mounts default trustedLoopbackMode to false. The pairing
    // token (in `url`'s fragment and encoded in `qrText`) must remain redacted
    // unless the mount explicitly supplies trusted authority or middleware
    // verifies a listener credential.
    //
    // 日本語
    // 単体でマウントしたルートでは trustedLoopbackMode の既定値は false。ペアリングトークン
    // （`url` のフラグメント内、および `qrText` にエンコードされたもの）は、マウント側が明示的に
    // 信頼された権限を与えるか、ミドルウェアがリスナーの認証情報を検証しない限り、伏せたままにしなければならない。
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(response.body.active).toBe(true);
    expect(response.body.url).toBeUndefined();
    expect(response.body.qrText).toBeUndefined();
    expect(response.body.urlRedacted).toBe(true);
  });

  it('redacts the pairing secret from a remote-access bearer', async () => {
    // The secondary listeners serve this same app and each verifies only its
    // own token, so "some credential was verified" would hand the Local
    // Control pairing secret to a remote-access client; nothing revokes
    // `#pairing` when remote access is turned off.
    //
    // 日本語
    // セカンダリリスナーも同じアプリを提供し、それぞれ自分のトークンしか検証しない。そのため
    // 「何らかの認証情報が検証された」だけで判断すると、リモートアクセスのクライアントに Local Control の
    // ペアリングシークレットを渡してしまう。リモートアクセスを無効にしても `#pairing` を失効させる仕組みはない。
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    app.use(asAuthenticated);
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      trustedLoopbackMode: true,
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    tagListener(server, { kind: 'remote-access' });

    try {
      const response = await request(server).get('/workspace/local-control');

      expect(response.status).toBe(200);
      expect(response.body.active).toBe(true);
      expect(response.body.url).toBeUndefined();
      expect(response.body.qrText).toBeUndefined();
      expect(response.body.urlRedacted).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】Local Control リスナー自身（ペアリング済みのスマートフォン側）からの要求には、
  // ペアリング URL をそのまま返すことを検証する。
  it('returns the pairing secret to the listener that owns it', async () => {
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    app.use(asAuthenticated);
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    tagListener(server, {
      kind: 'local-control',
      authority: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
    });

    try {
      const response = await request(server)
        .get('/workspace/local-control')
        .set('Host', `127.0.0.1:${port}`);

      expect(response.status).toBe(200);
      expect(response.body.url).toBe(url);
      expect(response.body.urlRedacted).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】trustedLoopbackMode（ループバックのプライマリを信頼する構成）では、Bearer 認証が無くても
  // url と qrText を返すことを検証する。
  it('returns the pairing secret to a trusted-loopback primary caller', async () => {
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      trustedLoopbackMode: true,
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(response.body.url).toBe(url);
    expect(typeof response.body.qrText).toBe('string');
    expect(response.body.urlRedacted).toBeUndefined();
  });

  // 【補足】プライマリで Bearer 認証済みの要求には、ペアリング情報一式を返すことを検証する（#9106 の退行防止）。
  it('still returns the full pairing payload to authenticated callers (#9106)', async () => {
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    app.use(asAuthenticated);
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(response.body.url).toBe(url);
    expect(response.body.urlRedacted).toBeUndefined();
  });

  // 【補足】未認証の enable 応答では url / qrText を伏せ（urlRedacted: true）、代わりにデーモンの
  // 端末（stdout）にペアリング URL を出力することを検証する。
  it('redacts an unauthenticated enable response and prints the URL to the daemon terminal (#9106)', async () => {
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable: vi.fn(async () => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      primaryBindHostname: '127.0.0.1',
    });
    vi.mocked(writeStdoutLineSafe).mockClear();

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(response.body.active).toBe(true);
    expect(response.body.url).toBeUndefined();
    expect(response.body.qrText).toBeUndefined();
    expect(response.body.urlRedacted).toBe(true);
    // The operator still needs the URL to pair; the daemon terminal is the one
    // channel a local attacker cannot read over HTTP.
    // 運用者はペアリングのために URL を必要とする。デーモンの端末は、ローカルの攻撃者が HTTP 経由では
    // 読めない唯一の経路である。
    expect(writeStdoutLineSafe).toHaveBeenCalledWith(
      expect.stringContaining(url),
    );
  });

  // 【補足】trustedLoopbackMode では応答で URL を返すため、端末への重複出力はしないことを検証する。
  it('returns a trusted-loopback enable secret without duplicate terminal output', async () => {
    const url = 'http://192.168.1.10:4170/#token=abc123';
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable: vi.fn(async () => ({ active: true, url })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
      primaryBindHostname: '127.0.0.1',
      trustedLoopbackMode: true,
    });
    vi.mocked(writeStdoutLineSafe).mockClear();

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(response.body.url).toBe(url);
    expect(typeof response.body.qrText).toBe('string');
    expect(writeStdoutLineSafe).not.toHaveBeenCalled();
  });

  it('rejects an HTTP-posted address that is neither a current candidate nor the operator grant (#14136)', async () => {
    // The explicit opt-in belongs to the CLI flag: a local process posting a
    // non-candidate address must not move the listener onto it and walk away
    // with the pairing credential.
    //
    // 日本語
    // 明示的なオプトインは CLI フラグだけの権限: 候補にないアドレスを POST したローカルプロセスが、
    // リスナーをそのアドレスへ移してペアリング認証情報を持ち去ることがあってはならない。
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '203.0.113.10' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('unknown_lan_interface');
    expect(response.body.interfaces).toEqual([]);
    expect(enable).not.toHaveBeenCalled();
  });

  it('answers a re-post of the currently served address instead of gating it', async () => {
    // The served address may have left the candidate list (DHCP reassigned
    // the adapter) while the listener stays bound. The service no-ops an
    // enable while active, so gating the re-post would 409 a client that
    // should get the live pairing material back.
    //
    // 日本語
    // 提供中のアドレスは、リスナーがバインドしたまま候補一覧から外れていることがある（DHCP がアダプターに
    // 別アドレスを割り当てた等）。サービスは有効中の enable を何もしない操作として扱うので、この再送を
    // 関門で止めると、現在のペアリング情報を受け取るべきクライアントに 409 を返してしまう。
    const app = express();
    const enable = vi.fn(async () => ({
      active: true,
      address: '192.168.1.10',
    }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: true, address: '192.168.1.10' })),
        enable,
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '192.168.1.10' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(enable).toHaveBeenCalledOnce();
  });

  it('names --local-control-address when the posted address is held but never granted (#14136)', async () => {
    // The host HAS the address (a tunnel or a routable pick the automatic
    // filter excludes), so the absence wording would mislead; the remedy is
    // the CLI grant, and the card renders this message verbatim.
    //
    // 日本語
    // ホストはそのアドレスを「持っている」（トンネルや、自動フィルタが除外するルーティング可能なアドレス）ので、
    // 「存在しない」という文言は誤解を招く。対処法は CLI での許可であり、カードはこのメッセージをそのまま表示する。
    vi.mocked(findExplicitCandidate).mockReturnValue({
      interfaceName: 'utun4',
      address: '10.8.0.2',
    });
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '10.8.0.2' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('local_control_address_not_granted');
    expect(response.body.error).toContain('--local-control-address');
    expect(response.body.interfaces).toEqual([]);
    expect(enable).not.toHaveBeenCalled();
    // The gate's held/absent classification must consult the live interface
    // table — a substituted one would mis-classify the refusal.
    // 関門の「保持している／存在しない」の分類は実際のインターフェース表を参照しなければならない —
    // 差し替えた表を使うと拒否理由を誤分類してしまう。
    expect(findExplicitCandidate).toHaveBeenCalledWith(
      '10.8.0.2',
      networkInterfaces(),
    );
  });

  it('classifies a reserved address shape as never acceptable, not absent (#14136)', async () => {
    // Every host holds 127.0.0.1, yet no host can expose it; the refusal must
    // name the shape rule rather than claim the address is missing.
    // どのホストも 127.0.0.1 を持っているが、それを公開できるホストはない。拒否理由は「アドレスが無い」
    // と主張するのではなく、アドレス形式の規則を示さなければならない。
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '127.0.0.1' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('reserved_lan_address');
    expect(response.body.error).toContain('reserved address shape');
    expect(enable).not.toHaveBeenCalled();
  });

  it('still refuses a different non-candidate address while a grant is recorded', async () => {
    // The grant admits exactly the granted address; its existence must not
    // relax the gate into a blanket admit for anything else.
    // 許可は許可されたアドレスちょうど 1 つだけを通す。許可が存在することで、関門が他の任意のアドレスまで
    // 一律に通すように緩んではならない。
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
        grantedExplicitCandidate: {
          interfaceName: 'utun4',
          address: '10.8.0.2',
        },
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '203.0.113.99' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('unknown_lan_interface');
    expect(enable).not.toHaveBeenCalled();
  });

  // 【補足】現在の自動候補（listLanCandidates が返すアドレス）は関門を通り、service.enable() に
  // address と target だけが渡されることを検証する。
  it('passes a current automatic candidate through to enable', async () => {
    vi.mocked(listLanCandidates).mockReturnValue([
      { interfaceName: 'en0', address: '192.168.1.10' },
    ]);
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '192.168.1.10' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    // Exact args: the HTTP route must never forward allowExplicitAddress —
    // minting the standing grant is the CLI flag path's alone.
    // 引数を厳密に検証する: HTTP ルートは allowExplicitAddress を決して転送してはならない —
    // 恒常的な許可を作れるのは CLI フラグ経由だけである。
    expect(enable).toHaveBeenCalledWith({
      address: '192.168.1.10',
      target: undefined,
    });
  });

  it('passes the operator-granted explicit address through to enable', async () => {
    // The Web Shell card re-posts the CLI-granted address after a disable;
    // the gate admits exactly that address and no other non-candidate.
    // Web Shell のカードは、無効化した後に CLI で許可されたアドレスを再送する。関門はそのアドレスちょうどだけを通し、
    // 他の候補外アドレスは通さない。
    const app = express();
    const enable = vi.fn(async () => ({ active: true }));
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        enable,
        status: vi.fn(() => ({ active: false })),
        grantedExplicitCandidate: {
          interfaceName: 'utun4',
          address: '10.8.0.2',
        },
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({ address: '10.8.0.2' }),
    });

    const response = await request(app).post('/workspace/local-control/enable');

    expect(response.status).toBe(200);
    expect(enable).toHaveBeenCalledWith({
      address: '10.8.0.2',
      target: undefined,
    });
  });

  it('surfaces the operator-granted explicit address only while the host still holds it', async () => {
    // The card renders explicitCandidate as a labelled row and re-posts it on
    // re-enable; once the host stops holding the address the field must
    // disappear so the card can drop the stale grant.
    // カードは explicitCandidate をラベル付きの行として表示し、再有効化時に再送する。ホストがそのアドレスを
    // 持たなくなったらこのフィールドは消えなければならない。そうすればカードは古い許可を捨てられる。
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: false })),
        grantedExplicitCandidate: {
          interfaceName: 'utun4',
          address: '10.8.0.2',
        },
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });
    vi.mocked(findExplicitCandidate).mockReturnValue({
      interfaceName: 'utun4',
      address: '10.8.0.2',
    });

    const held = await request(app).get('/workspace/local-control');
    expect(held.status).toBe(200);
    expect(held.body.explicitCandidate).toEqual({
      interfaceName: 'utun4',
      address: '10.8.0.2',
    });
    // The recorded grant is provenance, reported beside the liveness probe.
    // 記録された許可は「由来」の情報であり、存在確認（liveness）の結果と並べて報告される。
    expect(held.body.grantedAddress).toBe('10.8.0.2');
    // The grant is surfaced as its own field, never folded into the
    // automatic-candidate list the QR button resolves against.
    // 許可は独立したフィールドとして返し、QR ボタンが参照する自動候補の一覧には決して混ぜない。
    expect(held.body.interfaces).toEqual([]);
    // The held check must pass the live interface table: findExplicitCandidate
    // has no default for it, so dropping the argument throws inside the GET.
    // 保持確認には実際のインターフェース表を渡す必要がある: findExplicitCandidate はその引数に既定値を
    // 持たないので、引数を省くと GET の中で例外が投げられる。
    expect(findExplicitCandidate).toHaveBeenCalledWith(
      '10.8.0.2',
      networkInterfaces(),
    );

    vi.mocked(findExplicitCandidate).mockClear();
    vi.mocked(findExplicitCandidate).mockReturnValue(undefined);
    const gone = await request(app).get('/workspace/local-control');
    expect(gone.status).toBe(200);
    expect(gone.body.explicitCandidate).toBeUndefined();
    // Provenance outlives the host's hold on the address: the card needs it
    // to keep offering the granted pick after a VPN/DHCP flap.
    // 由来の情報は、ホストがアドレスを保持しなくなった後も残る: VPN や DHCP が一時的に揺らいだ後も、
    // カードが許可済みの選択肢を提示し続けるために必要になる。
    expect(gone.body.grantedAddress).toBe('10.8.0.2');
    expect(findExplicitCandidate).toHaveBeenCalledWith(
      '10.8.0.2',
      networkInterfaces(),
    );
  });

  // 【補足】自動候補（en0）と CLI で許可されたアドレス（utun4）が、それぞれ interfaces と
  // explicitCandidate に分かれて返り、混ざらないことを検証する。
  it('keeps the granted address out of the automatic-candidate list', async () => {
    vi.mocked(listLanCandidates).mockReturnValue([
      { interfaceName: 'en0', address: '192.168.1.10' },
    ]);
    vi.mocked(findExplicitCandidate).mockReturnValue({
      interfaceName: 'utun4',
      address: '10.8.0.2',
    });
    const app = express();
    registerWorkspaceLocalControlRoutes(app, {
      service: {
        status: vi.fn(() => ({ active: false })),
        grantedExplicitCandidate: {
          interfaceName: 'utun4',
          address: '10.8.0.2',
        },
      } as unknown as LocalControlService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: () => ({}),
    });

    const response = await request(app).get('/workspace/local-control');

    expect(response.status).toBe(200);
    expect(response.body.interfaces).toEqual([
      { interfaceName: 'en0', address: '192.168.1.10' },
    ]);
    expect(response.body.explicitCandidate).toEqual({
      interfaceName: 'utun4',
      address: '10.8.0.2',
    });
  });
});
