/**
 * Standalone Node.js E2E test: drives a REAL cua-driver runtime through this
 * high-level wrapper — no Qwen Code, no Node REPL, no Skill, no callTool.
 *
 * Gated behind two target variables so unit CI stays hermetic:
 *
 *   COMPUTER_USE_PID     pid of an already-running observable app.
 *   COMPUTER_USE_WINDOW  window_id of that app's window.
 *   COMPUTER_USE_SOCKET  optional compatible daemon socket. When omitted the
 *                        wrapper creates its configured in-process runtime.
 *
 * The test proves the wrapper against the versioned revision protocol:
 * full → (no_change | diff) with an automatically managed base. Every request
 * goes through the wrapper's named typed methods.
 *
 * 日本語
 * 単体で動く Node.js の E2E テスト: この高水準ラッパーを通して本物の cua-driver ランタイムを動かす。
 * Qwen Code も Node REPL も Skill も callTool も使わない。
 *
 * 単体テストの CI を外部環境に依存させない（hermetic）よう、2 つの対象変数で実行を制御する:
 *
 *   COMPUTER_USE_PID     既に起動している観測可能なアプリの PID。
 *   COMPUTER_USE_WINDOW  そのアプリのウィンドウの window_id。
 *   COMPUTER_USE_SOCKET  任意。互換性のあるデーモンのソケット。省略すると、ラッパーが
 *                        設定済みのプロセス内ランタイムを作る。
 *
 * このテストは、ラッパーがバージョン付きのリビジョンプロトコル（full → (no_change | diff)、
 * 比較の基準（base）は自動管理）に従うことを証明する。すべての要求はラッパーの名前付き・型付きメソッドを通る。
 *
 * 【注意: 実装との差異】上の説明では COMPUTER_USE_PID / COMPUTER_USE_WINDOW で実行を制御するとあるが、
 * 実際のコードはこの 2 つを読んでいない。ライブアプリのテストは COMPUTER_USE_APP（アプリ名）が
 * 設定されているときだけ実行され、最初の 2 つのテスト（認可の有効期間）は条件なしで実行される
 * （ComputerUse.create() で実ランタイムを作るため、ドライバーが使えない環境では失敗する）。
 * また、現在のテストは diff / no_change の詳細な検証ではなく mode の種類だけを確認している。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ComputerUse } from "../index.js";

const socketPath = process.env.COMPUTER_USE_SOCKET;

// 【補足】既定では認可（セッション）の有効期間が ComputerUse インスタンスの寿命に従う＝実質無期限であること。
// 残り有効期間が 24 時間を超えていることで確認する。`24n` などの末尾 n は BigInt リテラル
// （ネイティブ側の u64 が BigInt で返るため、Number ではなく BigInt 同士で比較している）。

test("default authorization follows the ComputerUse owner lifetime", async () => {
  const computer = await ComputerUse.create({
    session: `computer-use-owner-lifetime-${process.pid}`,
  });
  try {
    await computer.getState();
    const session = await computer.sessionInfo();
    assert.ok(
      session.expiresInSeconds > 24n * 60n * 60n,
      `default session unexpectedly has a short TTL: ${session.expiresInSeconds}`,
    );
  } finally {
    await computer.close();
  }
});

// 【補足】有効期間を有限にするのは明示指定したときだけ。sessionTtlSeconds=60 / idleTtlSeconds=30 を
// 指定すると、残り期間は短いほう（アイドル期限 30 秒）以下になる。
test("finite authorization remains an explicit opt-in", async () => {
  const computer = await ComputerUse.create({
    session: `computer-use-finite-lifetime-${process.pid}`,
    sessionTtlSeconds: 60,
    idleTtlSeconds: 30,
  });
  try {
    await computer.getState();
    const session = await computer.sessionInfo();
    assert.ok(session.expiresInSeconds <= 30n);
  } finally {
    await computer.close();
  }
});

// 【補足】実アプリの観測テスト（COMPUTER_USE_APP 未設定ならスキップ）。COMPUTER_USE_SOCKET があれば
// 既存デーモンに接続し、無ければプロセス内ランタイムを作る。確認する内容:
//   1. getApp の初回結果は full（全体）で、画像は含まない
//   2. 2 回目の get_ax_state は diff / no_change / full のいずれか（前回との差分を返せる）
//   3. force_full で強制的に full を取れ、構造化結果に生の elements 配列は含まれない（状態はテキストで返す設計）
test('runtime observes a live native app without SDK window resolution', { skip: !process.env.COMPUTER_USE_APP && 'set COMPUTER_USE_APP to run' }, async () => {
  const computer = socketPath ? await ComputerUse.connect({ socketPath }) : await ComputerUse.create();
  try {
    const { app, initial } = await computer.getApp(process.env.COMPUTER_USE_APP);
    assert.equal(initial.structured.mode, 'full');
    assert.equal(initial.images.length, 0);
    const second = await app.call('get_ax_state');
    assert.ok(['diff','no_change','full'].includes(second.structured.mode));
    const full = await app.call('get_ax_state', { force_full: true });
    assert.equal(full.structured.mode, 'full');
    assert.equal(full.structured.elements, undefined);
  } finally { await computer.close(); }
});
