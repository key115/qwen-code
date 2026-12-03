/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MANUAL smoke test: drives the real qodercli binary (`qodercli --acp`,
 * hidden flag) through the AcpAdaptor. NOT part of CI — qodercli must be
 * installed and logged in on the machine, and it talks to Qoder's real
 * model backend. Run explicitly:
 *
 *   npx vitest run src/manual/qodercli-acp.test.ts
 *
 * Mirrors the README's manual ACP-agent checklist.
 *
 * 日本語
 * 手動スモークテスト: 本物の qodercli バイナリ（`qodercli --acp`、隠しフラグ）を AcpAdaptor 経由で操作する。
 * CI の対象外。実行するマシンに qodercli がインストール済みかつログイン済みである必要があり、
 * Qoder の実際のモデルバックエンドと通信する。明示的に次のコマンドで実行する:
 *
 *   npx vitest run src/manual/qodercli-acp.test.ts
 *
 * README にある「ACP エージェントの手動確認チェックリスト」と同じ内容を確認する。
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol: エディタ等のクライアントとコーディングエージェントが
// 標準入出力上の JSON-RPC でやりとりするプロトコル）で外部エージェントを操作する AcpAdaptor
// （adaptor/acp-adaptor.ts）が、実在の別製品 qodercli とも正しく接続できるかを確かめる結合テスト。
// Qwen Live は音声会話からコーディング作業を ACP バックエンドに依頼するため、その経路を実機で検証する。
// qodercli が見つからない環境では describe.skip になり、自動的にスキップされる。

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { AcpAdaptor } from '../adaptor/acp-adaptor.js';
import type { BackendEvent } from '../adaptor/types.js';
import type { LiveLogger } from '../logger.js';

// 【補足】実行するバイナリ。環境変数 QODERCLI_BIN で別パスを指定できる。
// `qodercli --version` が成功しなければ（未インストール等）テスト群全体をスキップする。
const QODERCLI = process.env['QODERCLI_BIN'] ?? 'qodercli';

const available = spawnSync(QODERCLI, ['--version'], { encoding: 'utf8' });
const skip = available.status !== 0;
const describeManual = skip ? describe.skip : describe;

// 【補足】最小限のロガー。エラーだけを表示する。テストでは LiveLogger の一部メソッドしか使わないため、
// `as unknown as LiveLogger` で型を強制変換している（Java の無検査キャストに近い）。
const logger: LiveLogger = {
  info: () => {},
  warn: () => {},
  error: (msg: string) => console.error('[qodercli-acp]', msg),
} as unknown as LiveLogger;

describeManual('AcpAdaptor against real qodercli --acp', () => {
  let adaptor: AcpAdaptor;
  const adaptors: AcpAdaptor[] = [];

  // 【補足】全テストで共有するアダプターを 1 つ作り、afterAll で close() して子プロセスを確実に終了させる。
  beforeAll(() => {
    adaptor = new AcpAdaptor({
      name: 'qodercli',
      command: QODERCLI,
      args: ['--acp'],
      defaultCwd: '/tmp',
      logger,
    });
    adaptors.push(adaptor);
  });

  afterAll(async () => {
    for (const a of adaptors.splice(0)) await a.close();
  });

  // 【補足】指定セッションのバックエンドイベントを集めるヘルパー。
  // 1. adaptor.events() は非同期イテレーター（for await で順に受け取るストリーム）を返す。
  //    void を付けた即時実行 async 関数でバックグラウンドに読み続け、events 配列へ溜める。
  // 2. waitFor(predicate) は 100ms ごとに配列を調べ、条件を満たすまで待つ。
  //    期限切れなら直近 5 件のイベントを含めて例外にする（失敗時の原因調査用）。
  function collector(sessionId: string) {
    const events: BackendEvent[] = [];
    void (async () => {
      for await (const event of adaptor.events({
        id: sessionId,
        adaptor: 'qodercli',
      })) {
        events.push(event);
      }
    })();
    const waitFor = async (
      predicate: (events: readonly BackendEvent[]) => boolean,
      timeoutMs = 60_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(events)) return events;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(
        `timeout; events so far: ${JSON.stringify(events.slice(-5))}`,
      );
    };
    return { events, waitFor };
  }

  // 【補足】初期化（preflight）→ 能力（capabilities）確認 → セッション作成 → プロンプト送信 →
  // turn_complete（1 ターン完了）イベントで応答に 'PONG' が含まれる、までの一往復を確認する。
  // 実モデルを呼ぶため待ち時間は長め（イベント待ち 90 秒、テスト全体 120 秒）。
  it('initializes, creates a session, and completes a round-trip', async () => {
    await adaptor.preflight();
    // qodercli advertises image support.
    // qodercli は画像入力に対応していると広告（advertise）している。
    expect(adaptor.capabilities().imageInput).toBe(true);
    // qodercli never drains (no craft/drainMidTurnQueue): steering must
    // honestly report 'queued'.
    //
    // 日本語
    // qodercli はターン途中のキューを処理（drain）しない（craft/drainMidTurnQueue が無い）ので、
    // 実行中ターンへの割り込み指示（steering）は正直に 'queued'（次のターンまで保留）と報告しなければならない。
    expect(adaptor.capabilities().steering).toBe('queued');

    const handle = await adaptor.createSession({ cwd: '/tmp' });
    expect(handle.adaptor).toBe('qodercli');

    const collect = collector(handle.id);
    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'Reply with exactly: PONG' },
    ]);
    expect(receipt.status).toBe('accepted');

    const events = await collect.waitFor(
      (collected) => collected.some((event) => event.type === 'turn_complete'),
      90_000,
    );
    const complete = events.find(
      (event) => event.type === 'turn_complete',
    ) as Extract<BackendEvent, { type: 'turn_complete' }>;
    expect(complete.detail ?? complete.summary).toContain('PONG');
  }, 120_000);

  // 【補足】createSession で付けたラベルが listSessions() の結果に反映されることを確認する
  // （Live 側がセッション一覧を表示・選択するときに使う情報）。
  it('tracks the session in listSessions with its label', async () => {
    const handle = await adaptor.createSession({
      cwd: '/tmp',
      label: 'manual smoke',
    });
    const sessions = await adaptor.listSessions();
    const row = sessions.find((s) => s.handle.id === handle.id);
    expect(row).toBeDefined();
    expect(row?.label).toBe('manual smoke');
  });
});
