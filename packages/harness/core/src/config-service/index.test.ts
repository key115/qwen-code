/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 設定サービスのシングルトン管理（./index.ts）のテスト。次の 3 つの観点を検証する:
// 1. ライフサイクル: 機能ゲートの登録（registerBuiltInFeatures）が start() より前に 1 回だけ行われ、stop 後の再初期化で再登録されること
// 2. ソース導入前の読み取り: 起動処理の途中で設定を読んでも例外にならず「まだ値なし」として振る舞うこと
// 3. リクエスト前の準備待ち（ensureConfigReadyForRequest）: 通信の開始完了と「設定が揃った」ことを区別し、中断や同時呼び出しを正しく扱うこと
// 機能ゲートの登録処理とログはモック化し、ConfigService はテスト内でオブジェクトリテラルとして手作りしている
// （TypeScript ではインターフェースを満たすオブジェクトを直接書ける。Java のような implements 付きクラスは不要）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigKey, ConfigService, ConfigReadiness } from './config-service.js';

const mocks = vi.hoisted(() => ({
  registerBuiltInFeatures: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('./features/index.js', () => ({
  registerBuiltInFeatures: mocks.registerBuiltInFeatures,
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    debug: mocks.debug,
    log: vi.fn(),
    warn: mocks.warn,
    error: vi.fn(),
  },
}));

import {
  initializeConfigService,
  installConfigService,
  stopConfigService,
} from './index.js';

describe('config-service source lifecycle', () => {
  // 【補足】1. initializeConfigService() を 2 回呼ぶと、登録は 1 回だけで start() は 2 回（登録済みフラグで二重登録を防ぐ）。
  // 2. stopConfigService() でソースが外れ登録済みフラグもリセットされるので、再導入・再初期化すると再び register → start の順になる。
  // events 配列に呼び出し順を記録して順序を検証している。
  it('registers features before start and registers again after stop', async () => {
    const events: string[] = [];
    const source: ConfigService = {
      start: async () => {
        events.push('start');
      },
      stop: async () => {
        events.push('stop');
      },
      getValue: () => undefined,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    mocks.registerBuiltInFeatures.mockImplementation(() => {
      events.push('register');
    });
    installConfigService(source);

    await initializeConfigService();
    await initializeConfigService();

    expect(events).toEqual(['register', 'start', 'start']);

    await stopConfigService();
    // 最终释放解除全局安装；新的应用显式安装它要使用的来源。
    // （訳）最後の解放（stop）でグローバルな導入状態が解除される。新しいアプリは自分が使うソースを明示的に導入し直す。
    installConfigService(source);
    await initializeConfigService();

    expect(events).toEqual([
      'register',
      'start',
      'start',
      'stop',
      'register',
      'start',
    ]);
  });
});

// Regression guard: startup paths (fetch diagnostics, experiments) read gates
// before a source is installed, because bringing the source up itself requires
// network requests. Throwing there failed the in-flight request and surfaced as
// a network error, so reads must degrade to "no value yet".
//
// 日本語
// 回帰防止: 起動時の処理（fetch の診断、実験フラグ）は、ソースが導入される前に機能ゲートを読む。
// ソースを立ち上げること自体にネットワーク要求が必要だからである。以前はここで例外を投げていたため、
// 実行中のリクエストが失敗してネットワークエラーとして表面化していた。そのため、読み取りは「まだ値がない」状態へ穏やかに縮退（degrade）しなければならない。
describe('config-service reads before a source is installed', () => {
  beforeEach(() => {
    mocks.warn.mockReset();
  });

  /** A pristine copy of the module, so the installed source stays undefined. （導入済みソースが undefined のままになるよう、モジュールのまっさらなコピーを得る） */
  // 【補足】vi.resetModules() でモジュールキャッシュを破棄して index.js を読み直すと、モジュールレベル変数（導入済みソース）が
  // 初期状態の新しいコピーが得られる。他のテストで導入したソースの影響を受けずに「未導入」の状態を作るためのヘルパー。
  async function importWithoutSource() {
    vi.resetModules();
    return await import('./index.js');
  }

  // 【補足】未導入でも getConfigValue() は例外を投げず undefined を返すことを確認する。
  it('getConfigValue returns undefined instead of throwing', async () => {
    const fresh = await importWithoutSource();

    expect(() => fresh.getConfigValue('echo')).not.toThrow();
    expect(fresh.getConfigValue('echo')).toBeUndefined();
  });

  // 【補足】未導入での購読は登録できない（値の通知元が無い）ので警告ログを出し、呼んでも安全な何もしない解除関数を返すことを確認する。
  it('subscribeConfigValue warns and returns a callable no-op', async () => {
    const fresh = await importWithoutSource();

    const unsubscribe = fresh.subscribeConfigValue('echo', () => {});

    expect(typeof unsubscribe).toBe('function');
    expect(() => unsubscribe()).not.toThrow();
    expect(mocks.warn).toHaveBeenCalledWith(
      '[config-service] Dropped subscribeConfigValue before a source was installed',
      { key: 'echo' },
    );
  });

  // 【補足】ソースを導入した後は getConfigValue() がそのソースの値を返し、警告も出ないことを確認する。
  it('reads through to the source once one is installed', async () => {
    const fresh = await importWithoutSource();
    const source: ConfigService = {
      start: async () => {},
      stop: async () => {},
      getValue: <T>(key: ConfigKey): T | undefined =>
        (key === 'echo' ? { enabled: true } : undefined) as T | undefined,
      onValueChange: () => () => {},
      onError: () => () => {},
    };

    fresh.installConfigService(source);

    expect(fresh.getConfigValue('echo')).toEqual({ enabled: true });
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});

describe('request configuration readiness', () => {
  // 【補足】ensureReady() を持つソースを作るヘルパー。ensureReady() は外から finish() を呼ぶまで完了しない Promise（pending）を返す。
  // `let finish!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション（Promise のコンストラクタ内で代入されるため）。
  async function createSource() {
    vi.resetModules();
    const service = await import('./index.js');
    let finish!: (result: ConfigReadiness) => void;
    const pending = new Promise<ConfigReadiness>((resolve) => {
      finish = resolve;
    });
    const source: ConfigService = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      getValue: () => undefined,
      onValueChange: () => () => {},
      onError: () => () => {},
      ensureReady: vi.fn(() => pending),
    };
    service.installConfigService(source);
    return { service, source, finish };
  }

  // 【補足】start() が完了しても、ensureReady() が完了するまでは ensureConfigReadyForRequest() は待ち続けることを確認する。
  // setImmediate を 1 回待ってイベントループを進め、まだ settled（完了）していないことを見る。
  // finish() で degraded（縮退: オフラインで既定値を使用）の結果を返すと、それがそのまま呼び出し元に届く。
  it('does not mistake a completed transport start for request readiness', async () => {
    const { service, source, finish } = await createSource();
    await service.initializeConfigService();
    let settled = false;
    const request = service.ensureConfigReadyForRequest().then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(source.start).toHaveBeenCalledOnce();
    finish({
      status: 'degraded',
      source: 'defaults',
      reason: 'offline',
      revision: '1',
    });
    await expect(request).resolves.toMatchObject({ status: 'degraded' });
  });

  // 【補足】2 つの呼び出しが同じ準備処理を待っているとき、片方を AbortController で中断しても:
  // - 中断した方だけ AbortError で reject し、
  // - 共有の準備処理やソース自体は止めず（stop() は呼ばれない）、
  // - もう片方は準備完了の結果を受け取れることを確認する。
  it('cancels only one waiter while another still receives the shared result', async () => {
    const { service, source, finish } = await createSource();
    const controller = new AbortController();
    const cancelled = service.ensureConfigReadyForRequest({
      signal: controller.signal,
    });
    const active = service.ensureConfigReadyForRequest();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(source.stop).not.toHaveBeenCalled();
    finish({ status: 'ready', source: 'remote', revision: '2' });
    await expect(active).resolves.toMatchObject({
      status: 'ready',
      revision: '2',
    });
  });

  // 【補足】ensureReady() を持たないソースでは、事前起動（prewarm）中の initializeConfigService() に合流し、
  // start() は 1 回だけ呼ばれること、完了後は 'local' から ready になったとみなされることを確認する。
  it('joins concurrent initialization for sources without a readiness capability', async () => {
    vi.resetModules();
    const service = await import('./index.js');
    let finish!: () => void;
    const source: ConfigService = {
      start: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
      stop: vi.fn(async () => {}),
      getValue: () => undefined,
      onValueChange: () => () => {},
      onError: () => () => {},
    };
    service.installConfigService(source);
    const prewarm = service.initializeConfigService();
    const request = service.ensureConfigReadyForRequest();
    await new Promise((resolve) => setImmediate(resolve));
    expect(source.start).toHaveBeenCalledOnce();
    finish();
    await prewarm;
    await expect(request).resolves.toMatchObject({
      status: 'ready',
      source: 'local',
    });
  });
});
