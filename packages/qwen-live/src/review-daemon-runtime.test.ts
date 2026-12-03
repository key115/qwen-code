/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendAdaptor } from './adaptor/types.js';
import { BackendRegistry } from './adaptor/registry.js';
import { loadConfig } from './config.js';
import { LiveDaemon } from './daemon.js';
import { getLiveDiscoveryPath } from './host/discovery.js';
import { LiveLogger } from './logger.js';

// 【補足】このファイルの役割: PR #11369 のレビュー第 2 ラウンド（R2-*）で指摘された
// LiveDaemon（qwen-live の常駐プロセス、src/daemon.ts）の不具合を再現・固定する回帰テスト。
// - 設定ファイル（config.json）の未知キー検出（src/config.ts の loadConfig）
// - メモリ無効時の起動と discovery ファイル（~/.qwen/live/daemon.json 相当）の書き出し
// - 終了時のクリーンアップ失敗の扱い（ログ出力・エラー・discovery の削除）
// - CLI エントリ（src/index.ts）の SIGINT/SIGTERM ハンドラの挙動
// 実ネットワークには接続せず、BackendAdaptor をスタブ化して daemon 単体の挙動だけを見る。

// 【補足】テストごとに作った一時ディレクトリと daemon を記録し、afterEach でまとめて後始末する。
const directories: string[] = [];
const daemons: Array<{ daemon: LiveDaemon; close: ReturnType<typeof vi.fn> }> =
  [];

// 【補足】テスト用の LiveDaemon を組み立てるヘルパー。
// 1. 一時ディレクトリに config.json を書く（ダミーの API キー・エンドポイント、メモリ無効。
//    overrides で任意のキーを上書き/追加できる）。
// 2. 環境変数相当のオブジェクトを渡して loadConfig() で読み込む（ここで設定検証エラーが出得る）。
// 3. port=0 で OS に空きポートを選ばせ、テストの並列実行でも衝突しないようにする。
// 4. バックエンドは preflight/close だけ持つ最小のスタブ（close は vi.fn で失敗も注入可能）。
// 5. logger.warn をスパイして、警告ログの内容を検証できるようにする。
async function fixture(overrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-live-r2-runtime-'));
  directories.push(directory);
  await writeFile(
    join(directory, 'config.json'),
    JSON.stringify({
      realtimeApiKey: 'synthetic-key',
      realtimeEndpoint: 'https://dashscope.example.invalid',
      memory: { enabled: false },
      ...overrides,
    }),
  );
  const config = loadConfig({
    QWEN_LIVE_DATA_DIR: directory,
    QWEN_LIVE_DISCOVERY_DIR: join(directory, 'discovery'),
  });
  config.port = 0;
  const close = vi.fn(async () => {});
  const logger = new LiveLogger('error');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const daemon = new LiveDaemon(config, {
    registry: new BackendRegistry([
      {
        adaptor: {
          name: 'qwen-code',
          preflight: async () => {},
          close,
        } as unknown as BackendAdaptor,
        isDefault: true,
      },
    ]),
    logger,
  });
  daemons.push({ daemon, close });
  return { config, daemon, close, warn };
}

// 【補足】後始末。close を成功するよう戻してから stop() し（失敗注入したままだと
// afterEach 自体が失敗するため）、一時ディレクトリ・スパイ・環境変数スタブを元に戻す。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
afterEach(async () => {
  for (const { daemon, close } of daemons.splice(0)) {
    close.mockResolvedValue(undefined);
    await daemon.stop();
  }
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('PR #11369 round 2 daemon runtime reproduction', () => {
  // 【補足】R2-6: visualInput のキーを typo（sourc / cameraResoluton）した場合、
  // 黙って無視して既定値（デスクトップ画面キャプチャ）にフォールバックすると、
  // ユーザーはカメラを指定したつもりで画面を送ってしまう。未知キーは起動時エラーにすることを確認する。
  it('R2-6 rejects unknown visual input keys instead of selecting the desktop', async () => {
    await expect(
      fixture({
        visualInput: { sourc: 'camera', cameraResoluton: 'native' },
      }),
    ).rejects.toThrow('unknown key');
  });

  // 【補足】R2-8: メモリ機能が無効なら、realtimeEndpoint がスキーム無しのホスト名や
  // 認証情報付き wss URL のような「メモリ用の URL 解析では扱いにくい形式」でも起動できること。
  // 起動後に discovery ファイルへ http://127.0.0.1:<port> が書かれる（＝Host が接続できる）ことも見る。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  it.each([
    'dashscope.aliyuncs.com',
    'wss://user:pass@proxy.example.invalid/realtime',
  ])(
    'R2-8 keeps disabled-memory startup available for realtime endpoint %s',
    async (realtimeEndpoint) => {
      const { daemon, config } = await fixture({ realtimeEndpoint });
      await expect(daemon.start()).resolves.toMatchObject({
        port: expect.any(Number),
      });
      await expect(
        readFile(getLiveDiscoveryPath(config.discoveryDir), 'utf8'),
      ).resolves.toContain('http://127.0.0.1:');
    },
  );

  // 【補足】R2-7: バックエンドの close() が失敗したとき、stop() が投げるエラーは
  // 利用者向けの汎用メッセージ（'Live shutdown cleanup failed.'）のまま保ちつつ、
  // 根本原因（元のエラーメッセージ）は warn ログに残すこと。原因が消えると障害調査ができない。
  // mockRejectedValueOnce は「次の 1 回だけ reject する」設定。
  it('R2-7 logs the resource cleanup cause without changing the shutdown error', async () => {
    const { daemon, close, warn } = await fixture();
    await daemon.start();
    close.mockRejectedValueOnce(new Error('Synthetic backend cleanup failure'));
    await expect(daemon.stop()).rejects.toThrow(
      'Live shutdown cleanup failed.',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Synthetic backend cleanup failure'),
    );
  });

  // 【補足】R2-9: CLI（src/index.ts）がシグナルを受けて終了する際、クリーンアップが失敗しても
  // process.exit の前に discovery ファイルを削除すること。残っていると Host アプリが
  // 既に死んだ daemon に接続しようとしてしまう。
  // 手順:
  // 1. 既存のシグナル/unhandledRejection リスナーを控え、process.exit をスタブ化（テストランナーごと終了させない）。
  // 2. vi.resetModules() + vi.doMock() で daemon.js / config.js を差し替え、index.js を動的 import して
  //    CLI の main 処理を実際に走らせる（コンストラクタが fixture の daemon を返す細工）。
  // 3. start() 完了を待ち、index.js が新たに登録したシグナルハンドラを探して直接呼び出す。
  // 4. exit が呼ばれた時点で discovery ファイルが読めない（削除済み）ことを確認する。
  // 5. finally で argv・追加されたリスナー・モックを必ず元に戻し、他テストへの影響を防ぐ。
  it.each(['SIGINT', 'SIGTERM'] as const)(
    'R2-9 removes discovery before the CLI %s handler exits after a cleanup failure',
    async (signalName) => {
      const { daemon, config, close } = await fixture();
      close.mockRejectedValueOnce(
        new Error('Synthetic backend cleanup failure'),
      );
      const start = vi.spyOn(daemon, 'start');
      const originalArguments = process.argv;
      const events = ['SIGINT', 'SIGTERM'] as const;
      const originalListeners = events.map((event) => process.listeners(event));
      const originalRejections = process.listeners('unhandledRejection');
      const exit = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      vi.spyOn(LiveLogger.prototype, 'error').mockImplementation(() => {});
      vi.stubEnv('QWEN_LIVE_LOG_LEVEL', 'error');
      vi.resetModules();
      vi.doMock('./daemon.js', () => ({
        LiveDaemon: class {
          constructor() {
            return daemon;
          }
        },
      }));
      vi.doMock('./config.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('./config.js')>()),
        loadConfig: () => config,
      }));
      process.argv = [
        process.execPath,
        fileURLToPath(new URL('./index.ts', import.meta.url)),
      ];
      try {
        await import('./index.js');
        await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
        await start.mock.results[0]!.value;
        const signal = process
          .listeners(signalName)
          .find(
            (listener) =>
              !originalListeners[events.indexOf(signalName)]!.includes(
                listener,
              ),
          );
        expect(signal).toBeTypeOf('function');
        signal!(signalName);
        await vi.waitFor(() => expect(exit).toHaveBeenCalled());
        await expect(
          readFile(getLiveDiscoveryPath(config.discoveryDir), 'utf8'),
        ).rejects.toThrow();
      } finally {
        process.argv = originalArguments;
        for (const [index, event] of events.entries()) {
          for (const listener of process.listeners(event)) {
            if (!originalListeners[index]!.includes(listener))
              process.removeListener(event, listener);
          }
        }
        for (const listener of process.listeners('unhandledRejection')) {
          if (!originalRejections.includes(listener))
            process.removeListener('unhandledRejection', listener);
        }
        vi.doUnmock('./daemon.js');
        vi.doUnmock('./config.js');
        vi.resetModules();
      }
    },
  );
});
