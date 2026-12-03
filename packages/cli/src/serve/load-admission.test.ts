/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: load-admission.ts（`qwen serve` デーモンの負荷に基づく新規セッション受け入れ制御）の単体テスト。
// readSignals（テスト用差し替え口）で CPU 負荷比率・イベントループ遅延 p99 を自由に与え、偽タイマーで tick を進めて、
// - ヒステリシス（入る閾値と抜ける閾値が別）と連続サンプル数（sustain = 3 回）の判定
// - CPU 判定にはループ遅延の裏付け（corroboration）が必要なこと
// - イベントループ停止を検出する「観測ギャップ（observation_gap）」ラッチ
// - 閾値がドキュメントどおりの値であること
// を細かく検証する。observation_gap の一部では total-session-admission.ts と組み合わせ、過負荷時に新規セッションが
// SystemOverloadedError で拒否される流れも確認する。実際の os / perf_hooks からの読み取りは load-admission-signals.test.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLoadAdmissionMonitor,
  DISABLED_LOAD_ADMISSION_SNAPSHOT,
  EVENT_LOOP_LAG_ENTER_MS,
  EVENT_LOOP_LAG_EXIT_MS,
  LOAD_ADMISSION_SAMPLE_MS,
  LOAD_ADMISSION_SUSTAIN_SAMPLES,
  LOAD_CORROBORATION_ENTER_MS,
  LOAD_CORROBORATION_EXIT_MS,
  LOAD_RATIO_ENTER,
  LOAD_RATIO_EXIT,
  type LoadAdmissionSignals,
} from './load-admission.js';
import { SystemOverloadedError } from './acp-session-bridge.js';
import { createTotalSessionAdmissionController } from './total-session-admission.js';

// 【補足】基本の判定ロジック（ヒステリシス・連続サンプル・裏付け・境界値）を検証するグループ。
// signals は各 tick で readSignals が返す値で、テスト内で代入し直して負荷状況を切り替える。
describe('createLoadAdmissionMonitor', () => {
  let signals: LoadAdmissionSignals;

  beforeEach(() => {
    vi.useFakeTimers();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 5 };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】makeMonitor: 上の signals を読むモニターを作る。tick(n): サンプリング間隔 n 回分だけ偽タイマーを進める。
  const makeMonitor = () =>
    createLoadAdmissionMonitor({ readSignals: () => signals });

  const tick = (times = 1) => {
    for (let i = 0; i < times; i++) {
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
  };

  // 【補足】まだ 1 回もサンプリングしていない起動直後は「過負荷でない（受け入れ許可）」側に倒す（fail-open）ことを確認。
  // 起動直後にセッション作成が拒否されるのを避けるため。
  it('starts fail-open with an unsampled snapshot', () => {
    const monitor = makeMonitor();
    expect(monitor.snapshot()).toEqual({
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0,
      eventLoopLagP99Ms: 0,
      sampledAtMs: 0,
    });
    monitor.dispose();
  });

  // 【補足】CPU 比率が閾値（2.0）以上かつループ遅延が裏付け閾値（250ms）以上の読み取りが 3 回連続して初めて
  // 過負荷（reason='cpu_load'）になること。2 回目まではまだ false。
  it('engages the CPU signal only after sustained enter readings', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: LOAD_RATIO_ENTER,
    });
    monitor.dispose();
  });

  // 【補足】高い値が 2 回続いた後に低い値が 1 回入ると連続カウントが 0 に戻り、また 3 回連続が必要になること。
  it('resets the enter streak on a single low reading', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    signals = { loadRatio: 0.5, eventLoopLagP99Ms: 300 };
    tick(1);
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  // 【補足】過負荷解除は「比率 < 1.0 が 3 回連続」で起きる。1.0〜2.0 の間（ヒステリシス帯）では
  // 何回続いても過負荷のまま。これで閾値付近で状態がばたつくのを防ぐ。
  it('releases the CPU signal only below the exit threshold, sustained', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Inside the hysteresis band: stays overloaded.
    // 日本語: ヒステリシス帯の内側なので過負荷のまま。
    signals = {
      loadRatio: (LOAD_RATIO_ENTER + LOAD_RATIO_EXIT) / 2,
      eventLoopLagP99Ms: 300,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  // 【補足】境界値テスト: 比率ちょうど 1.0 では解除しない（解除条件は厳密な `<`）。
  it('holds at the exact ratio exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 1.0 pins the documented ratio exit: the strict `<` matters.
    // At exactly 1.0 with the loop still pressured (300 ms, inside the
    // corroboration hold band) neither exit operand holds, so the gate
    // stays engaged — a `<=` or a raised exit threshold would release here.
    // 日本語: リテラルの 1.0 で、ドキュメントに記載した比率の解除閾値を固定する。厳密な `<` が重要。
    // ちょうど 1.0 でループがまだ圧迫されている（300ms、裏付けの保持帯の内側）場合、解除条件の
    // どちらのオペランドも成立しないのでゲートはかかったまま。`<=` にしたり解除閾値を上げたりすると、ここで解除されてしまう。
    signals = { loadRatio: 1.0, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  // 【補足】比率 0.9（< 1.0）なら、ループ遅延 300ms で裏付け側の解除条件（< 100ms）が不成立でも、比率側の条件だけで解除されること。
  it('releases at the literal ratio exit boundary with the loop pressured', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 0.9 < 1.0 releases via the ratio operand even though 300 ms
    // keeps the corroboration exit false; a lowered exit threshold would
    // stick here instead of releasing as the docs promise.
    // 日本語: リテラルの 0.9 < 1.0 は、300ms のため裏付け側の解除条件が false のままでも、比率側のオペランドで解除される。
    // 解除閾値を下げてしまうと、ドキュメントの約束どおりに解除されずここで張り付く。
    signals = { loadRatio: 0.9, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  // 【補足】ループ遅延信号は CPU 比率と無関係に単独で過負荷判定（reason='event_loop_lag'）を行う。
  // 1000ms 以上が 3 回で入り、250ms ちょうどでは抜けず、249ms（< 250）が 3 回で抜けることを確認。
  it('engages and releases the lag signal independently of CPU load', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_EXIT_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = {
      loadRatio: 0.2,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_EXIT_MS - 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  // 【補足】境界値テスト: 999ms では何回続いても入らず、1000ms ちょうどで（3 回連続後に）入る（>= 判定）。
  it('uses the documented one-second lag enter boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 999 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 1000 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  // 【補足】境界値テスト: ループ遅延 250ms では解除せず、249ms で解除する。定数ではなくリテラル値で書いているのは、
  // 定数自体が変更されてもテストが一緒に動いてしまわないようにするため。
  it('holds and releases at the literal lag exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().reason).toBe('event_loop_lag');

    // Literal 250 holds / 249 releases pin the documented lag exit
    // independently of the exported constant; a lowered exit would release
    // at 250 instead of holding.
    // 日本語: リテラルの「250 で保持 / 249 で解除」により、エクスポートされた定数とは独立に、ドキュメント上の
    // ループ遅延の解除閾値を固定する。解除閾値を下げると 250 で保持されずに解除されてしまう。
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 250 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 249 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  // 【補足】2 つの信号は OR で結合される（どちらかが過負荷なら過負荷）。両方とも過負荷なら理由は cpu_load を優先し、
  // CPU だけ回復すると理由が event_loop_lag に切り替わることを確認する。
  it('ORs the two signals and prefers cpu_load when both are active', () => {
    const monitor = makeMonitor();
    signals = {
      loadRatio: LOAD_RATIO_ENTER + 1,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS + 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().reason).toBe('cpu_load');

    // CPU recovers while lag stays high: still overloaded, reason flips.
    // 日本語: CPU は回復したがループ遅延は高いまま。過負荷は継続し、理由だけが切り替わる。
    signals = {
      loadRatio: 0.2,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS + 1,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  // 【補足】スナップショットに最新の読み取り値が入り、sampledAtMs が tick ごとに進むことを確認。
  it('reports the latest readings and a moving sample timestamp', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 1.25, eventLoopLagP99Ms: 42 };
    tick(1);
    const first = monitor.snapshot();
    expect(first.loadRatio).toBe(1.25);
    expect(first.eventLoopLagP99Ms).toBe(42);
    expect(first.sampledAtMs).toBeGreaterThan(0);
    // sampledAtMs is a public wire field carrying wall-clock epoch ms, not
    // the monotonic uptime — pin it so a switch to the monotonic clock fails.
    // 日本語: sampledAtMs は外部に公開される（wire）フィールドで、単調時計の稼働時間ではなく
    // 壁時計のエポックミリ秒を持つ。単調時計に切り替えたらここで失敗するよう固定しておく。
    expect(first.sampledAtMs).toBe(Date.now());
    tick(1);
    expect(monitor.snapshot().sampledAtMs).toBeGreaterThan(first.sampledAtMs);
    monitor.dispose();
  });

  // 【補足】dispose 後はサンプリングが止まり、スナップショットは最後の判定で固定されること。
  // dispose を 2 回呼んでも例外にならない（冪等）ことも確認する。
  it('stops sampling after dispose and tolerates double dispose', () => {
    const monitor = makeMonitor();
    tick(1);
    const frozen = monitor.snapshot();
    monitor.dispose();
    monitor.dispose();
    signals = { loadRatio: 99, eventLoopLagP99Ms: 99_999 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toEqual(frozen);
  });

  // 【補足】状態が反転したら反対側の連続カウントもリセットされること。リセットされないと、
  // 前回の残りカウントのせいで 1 回の読み取りだけで再び過負荷になったり解除されたりする。
  it('cross-resets both streaks so a re-engage or re-release needs full sustain', () => {
    const monitor = makeMonitor();
    // Engage, then release: leaves stale enter/exit streaks behind unless
    // each flip clears the opposite counter.
    // 日本語: 過負荷に入ってから解除する。反転のたびに反対側のカウンターを消さないと、
    // 古い enter / exit の連続カウントが残ってしまう。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(false);

    // One high reading must not re-engage immediately (stale enter streak).
    // 日本語: 高い値 1 回ですぐ再び過負荷になってはいけない（古い enter カウントが残っている場合の不具合）。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);

    // One low reading must not release immediately (stale exit streak).
    // 日本語: 低い値 1 回ですぐ解除されてはいけない（古い exit カウントが残っている場合の不具合）。
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 300 };
    tick(1);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  // 【補足】sampleMs オプションでサンプリング間隔を 500ms に変えた場合、その間隔で tick が進むこと。
  it('honors a custom sample cadence', () => {
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => signals,
      sampleMs: 500,
    });
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    vi.advanceTimersByTime(500 * (LOAD_ADMISSION_SUSTAIN_SAMPLES - 1));
    expect(monitor.snapshot().overloaded).toBe(false);
    vi.advanceTimersByTime(500);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  // 【補足】readSignals を渡さない場合に、本物の os / perf_hooks で読み取る実装が組み立てられ、
  // 妥当な範囲の値（有限・非負、ns→ms 変換済み）を返すことをざっくり確認するスモークテスト。
  it('builds the real os/perf_hooks reader when no seam is injected', () => {
    const monitor = createLoadAdmissionMonitor();
    // Tick the real reader: the initial zero snapshot would make every
    // assertion below vacuously true.
    // 日本語: 本物の読み取り処理を 1 回 tick させる。初期のゼロのスナップショットのままだと、
    // 以下の検証がすべて無意味に成立してしまう。
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    const snapshot = monitor.snapshot();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.overloaded).toBe(false);
    expect(snapshot.sampledAtMs).toBeGreaterThan(0);
    expect(Number.isFinite(snapshot.loadRatio)).toBe(true);
    expect(snapshot.loadRatio).toBeGreaterThanOrEqual(0);
    // perf_hooks reports nanoseconds; a missing ns→ms conversion would
    // surface here as a multi-million "ms" p99.
    // 日本語: perf_hooks はナノ秒で報告する。ns→ms 変換が抜けていれば、ここで数百万「ms」の p99 として表れる。
    expect(snapshot.eventLoopLagP99Ms).toBeGreaterThanOrEqual(0);
    expect(snapshot.eventLoopLagP99Ms).toBeLessThan(60_000);
    monitor.dispose();
  });

  // 【補足】`--no-load-admission` 等でモニターを動かさない場合に状態表示で使う、無効時スナップショットの形を固定する。
  it('publishes a disabled snapshot shape for opt-out status reporting', () => {
    expect(DISABLED_LOAD_ADMISSION_SNAPSHOT).toEqual({
      enabled: false,
      overloaded: false,
      reason: null,
      loadRatio: 0,
      eventLoopLagP99Ms: 0,
      sampledAtMs: 0,
    });
  });

  // 【補足】実際の障害（macOS の Spotlight インデックス作成でホスト負荷比率 10.8、ループは健全 25ms）の再現。
  // ループ遅延の裏付けがないので、何 tick 続いても拒否しないことを確認する回帰テスト。
  it('never engages on the 2026-11-26 Spotlight storm shape', () => {
    // Incident replay: load ratio 10.8 with a healthy 25 ms loop must not
    // refuse creations, no matter how long the storm lasts.
    // 日本語: 障害の再現。負荷比率 10.8 でもループが 25ms と健全なら、騒動がどれだけ続いても作成を拒否してはならない。
    const monitor = makeMonitor();
    signals = { loadRatio: 10.8, eventLoopLagP99Ms: 25 };
    tick(30);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      loadRatio: 10.8,
    });
    monitor.dispose();
  });

  // 【補足】エクスポートされた閾値定数がユーザー向けドキュメントの値と一致することを固定する。
  it('pins the admission thresholds to the documented contract', () => {
    // The user-facing docs promise these exact values; pin every exported
    // constant so a drift fails here rather than silently moving the
    // constant-relative boundary cells along with the implementation.
    // 日本語: ユーザー向けドキュメントはこの正確な値を約束している。すべてのエクスポート定数を固定し、
    // 値がずれたら、定数基準の境界テストが実装と一緒に黙って動いてしまうのではなく、ここで失敗させる。
    expect(LOAD_RATIO_ENTER).toBe(2.0);
    expect(LOAD_RATIO_EXIT).toBe(1.0);
    expect(LOAD_CORROBORATION_ENTER_MS).toBe(250);
    expect(LOAD_CORROBORATION_EXIT_MS).toBe(100);
    expect(EVENT_LOOP_LAG_ENTER_MS).toBe(1000);
    expect(EVENT_LOOP_LAG_EXIT_MS).toBe(250);
    expect(LOAD_ADMISSION_SAMPLE_MS).toBe(2000);
    expect(LOAD_ADMISSION_SUSTAIN_SAMPLES).toBe(3);
  });

  // 【補足】境界値テスト: 比率 1.9 では入らず、2.0 ちょうどで入る（ループ遅延 300ms で裏付けあり）。
  it('engages at the literal ratio enter boundary and stays inert below it', () => {
    const monitor = makeMonitor();
    // Literal 1.9/2.0 pin the documented ratio enter independently of the
    // exported constant; 300 ms corroborates so the CPU signal is the gate.
    // 日本語: リテラルの 1.9 / 2.0 で、エクスポート定数とは独立にドキュメント上の比率の突入閾値を固定する。
    // 300ms は裏付けを満たすので、判定を左右するのは CPU 信号になる。
    signals = { loadRatio: 1.9, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: 2.0, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  // 【補足】CPU 比率が高くても、ループ遅延が裏付け閾値 250ms 未満（249ms）なら過負荷にならない。
  // 250ms ちょうどで裏付けが成立し、3 回連続で cpu_load になる。
  it('engages only when the lag corroborates the high ratio', () => {
    const monitor = makeMonitor();
    // Literal 249/250 ms pin the documented enter boundary independently
    // of the exported constant.
    // 日本語: リテラルの 249 / 250ms で、エクスポート定数とは独立にドキュメント上の突入閾値を固定する。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 249 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(false);

    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 250 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(false);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  // 【補足】比率が 2.0 未満ならループ遅延が極端でも CPU 信号は動かない。過負荷になるのはループ遅延信号の方（event_loop_lag）。
  it('leaves the CPU signal inert below the ratio enter even with extreme lag', () => {
    const monitor = makeMonitor();
    signals = {
      loadRatio: LOAD_RATIO_ENTER - 0.1,
      eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'event_loop_lag',
    });
    monitor.dispose();
  });

  // 【補足】Spotlight 障害の教訓: ホスト負荷が高いままでも、ループ遅延が解除閾値（< 100ms）まで回復すれば
  // 裏付け側の解除条件で cpu_load の過負荷を解除できること。
  it('releases when the loop turns healthy even while host load stays high', () => {
    const monitor = makeMonitor();
    // 300 ms corroborates the CPU enter but is far below the lag signal's
    // 1000 ms enter, so only cpu_load is armed here — the release below is
    // the corroboration exit path, not the lag signal draining.
    // 日本語: 300ms は CPU の突入を裏付けるが、ループ遅延信号の突入閾値 1000ms よりずっと低いので、
    // ここで成立するのは cpu_load だけ。以下の解除は、ループ遅延信号が下がったからではなく、裏付け側の解除経路によるもの。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });

    // Literal 99 ms pins the documented exit boundary.
    // 日本語: リテラルの 99ms で、ドキュメント上の解除閾値を固定する。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 99 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES - 1);
    expect(monitor.snapshot().overloaded).toBe(true);
    tick(1);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  // 【補足】比率が 2.0 を超えたままでも、ループ遅延が 50ms に下がれば裏付け側の解除条件だけで cpu_load が解除されること。
  it('releases a cpu_load-only gate at 50 ms with the ratio still above enter', () => {
    // Arm at 260 ms: corroborates the CPU enter (>= 250) yet stays inside
    // the lag signal's inactive band (< 1000), so the lag signal never
    // engages. Dropping to 50 ms must release via the corroboration exit
    // alone while the ratio remains above 2.0.
    // 日本語: 260ms で成立させる。CPU の突入を裏付け（>= 250）つつ、ループ遅延信号の非活性帯（< 1000）に収まるので
    // ループ遅延信号は成立しない。50ms に下がったら、比率が 2.0 を超えたままでも裏付け側の解除だけで解除されなければならない。
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 260 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });

    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 50 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      loadRatio: LOAD_RATIO_ENTER + 1,
    });
    monitor.dispose();
  });

  // 【補足】ループ遅延が裏付けの保持帯（100〜250ms の間、ここでは 175ms）にある間は、比率が高い限り過負荷のまま。
  it('stays engaged while the lag hovers inside the corroboration band', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    signals = {
      loadRatio: LOAD_RATIO_ENTER + 1,
      eventLoopLagP99Ms:
        (LOAD_CORROBORATION_ENTER_MS + LOAD_CORROBORATION_EXIT_MS) / 2,
    };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot().overloaded).toBe(true);
    monitor.dispose();
  });

  // 【補足】ループ遅延が 300ms と 5ms を交互に繰り返すと、裏付けが毎回途切れて連続カウントがリセットされ、過負荷にならない
  // （瞬間的な遅延スパイクでゲートがかからないことの確認）。
  it('debounces the corroboration: alternating healthy lag resets the streak', () => {
    const monitor = makeMonitor();
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES * 2; i++) {
      signals = {
        loadRatio: LOAD_RATIO_ENTER + 1,
        eventLoopLagP99Ms: i % 2 === 0 ? 300 : 5,
      };
      tick(1);
      expect(monitor.snapshot().overloaded).toBe(false);
    }
    monitor.dispose();
  });

  // 【補足】境界値テスト: ループ遅延ちょうど 100ms は裏付け解除条件（< 100ms）を満たさないので過負荷のまま。
  it('holds at the exact corroboration exit boundary', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    // Literal 100 ms is inside the hold band: the strict `<` matters, a
    // `<=` here would release the gate early.
    // 日本語: リテラルの 100ms は保持帯の内側。厳密な `<` が重要で、ここが `<=` だとゲートが早く解除されてしまう。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 100 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES * 2);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'cpu_load',
    });
    monitor.dispose();
  });

  // 【補足】解除側も同様に、99ms（解除条件成立）と 300ms（不成立）が交互なら exit の連続カウントがリセットされ続け、解除されない。
  it('debounces the corroboration exit: a non-exit reading resets the streak', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    tick(LOAD_ADMISSION_SUSTAIN_SAMPLES);
    expect(monitor.snapshot().overloaded).toBe(true);

    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES * 2; i++) {
      signals = {
        loadRatio: LOAD_RATIO_ENTER + 1,
        eventLoopLagP99Ms: i % 2 === 0 ? 99 : 300,
      };
      tick(1);
      expect(monitor.snapshot().overloaded).toBe(true);
    }
    monitor.dispose();
  });
});

// 【補足】「観測ギャップ」ラッチのテスト群。イベントループが詰まると setInterval の tick 自体が実行されないため、
// キャッシュ済みの「健全」判定が残ってしまう。その対策として、最後の tick から単調時計で 3 間隔を超えたら
// observation_gap として過負荷扱いにし、時間どおりの健全な tick が 3 回続いたら解除する。
// ここでは now オプションに monoNow を返す関数を注入し、単調時計を偽タイマーとは別に自由に進める
// （monoNow だけ進めて tick を起こさない＝ループ停止の再現）。
describe('load admission observation-gap latch', () => {
  let signals: LoadAdmissionSignals;
  let monoNow: number;

  beforeEach(() => {
    vi.useFakeTimers();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: 5 };
    monoNow = 1_000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeMonitor = () =>
    createLoadAdmissionMonitor({
      readSignals: () => signals,
      now: () => monoNow,
    });

  // 【補足】プロセスの稼働時間が長くても、最初の tick 前は observation_gap をラッチせず fail-open のままであること。
  it('stays fail-open before the first tick even at a large process uptime', () => {
    // A runtime rebuild creates a fresh monitor in a long-lived daemon
    // whose monotonic clock is already far past three intervals. The
    // cold-start null guard must keep the pre-tick snapshot fail-open
    // instead of latching observation_gap from (uptime - 0); fake-timer
    // clocks start at 0 and cannot expose that, so inject a large epoch.
    // 日本語: ランタイムの再構築では、長時間動いているデーモン内で新しいモニターが作られ、その単調時計は既に
    // 3 間隔をはるかに超えている。コールドスタート時の null ガードにより、tick 前のスナップショットを
    // （稼働時間 − 0）から observation_gap とラッチせず、fail-open のまま保たなければならない。
    // 偽タイマーの時計は 0 から始まるのでこれを露呈できないため、大きな起点値を注入する。
    monoNow = 100_000;
    const monitor = makeMonitor();
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
      sampledAtMs: 0,
    });
    monitor.dispose();
  });

  // 【補足】tick が来ないまま単調時計が 3 間隔以上進むと、snapshot() の時点で observation_gap になり、
  // total-session-admission の admit()（新規セッション作成の可否判定）が SystemOverloadedError を投げることを確認する。
  it('latches a sampling blackout as non-admissible with its own reason', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);

    // Monotonic clock jumps past three intervals without any tick firing
    // (a stalled event loop): the cached healthy verdict must not admit.
    // 日本語: tick が一度も実行されないまま単調時計が 3 間隔を超えて進む（イベントループの停止）。キャッシュ済みの健全判定で受け入れてはならない。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    const gap = monitor.snapshot();
    expect(gap.overloaded).toBe(true);
    expect(gap.reason).toBe('observation_gap');

    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: monitor,
    });
    let caught: unknown;
    try {
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SystemOverloadedError);
    expect(caught).toMatchObject({ reason: 'observation_gap' });
    monitor.dispose();
  });

  // 【補足】停止明けの最初の tick は「遅れた tick」なので数えず、その後の時間どおりの健全な tick が 3 回でようやく解除されること。
  it('clears the latch only after three timely healthy ticks', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // The first tick after the stall is untimely (its age spans the gap) and
    // must not count; three timely healthy ticks then clear the latch.
    // 日本語: 停止後最初の tick は時間どおりではない（その経過時間がギャップをまたぐ）ので数えない。その後、時間どおりの健全な tick 3 回でラッチが外れる。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  // 【補足】遅れた tick 1 回だけでは解除されないことを確認する。
  it('does not count an untimely tick as a healthy reading', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // One late tick (the stall ended) is not enough to clear the latch.
    // 日本語: 遅れた tick 1 回（停止が終わった）ではラッチ解除に足りない。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    monitor.dispose();
  });

  // 【補足】snapshot() が呼ばれる前に遅れた tick が先に実行されても、tick 側でラッチされること。
  // Node.js のイベントループではタイマーフェーズが溜まった HTTP ハンドラより先に動くため、tick で lastTickMono が更新されると
  // snapshot() 側では停止を検出できなくなる。そのため tick 側でもラッチが必要。
  it('latches on the overdue tick itself even when no read precedes it', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);

    // Tick-first ordering (timers phase runs before queued HTTP handlers):
    // do NOT read snapshot() before the overdue tick fires.
    // 日本語: tick が先の順序（タイマーフェーズはキューに溜まった HTTP ハンドラより先に動く）。遅れた tick の前に snapshot() を読まない。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    const afterTick = monitor.snapshot();
    expect(afterTick.overloaded).toBe(true);
    expect(afterTick.reason).toBe('observation_gap');

    const admission = createTotalSessionAdmissionController({
      getBridges: () => [],
      loadAdmission: monitor,
    });
    let caught: unknown;
    try {
      admission.admit({ operation: 'spawn', workspaceCwd: '/work/a' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SystemOverloadedError);
    expect(caught).toMatchObject({ reason: 'observation_gap' });
    monitor.dispose();
  });

  // 【補足】now を注入しない既定の時計が Date.now()（壁時計）ではなく performance.now()（単調時計）であることを確認する。
  // Date.now だけを 60 秒進めて（NTP の時刻補正を再現）も、ギャップと誤判定しないこと。
  it('uses a monotonic default clock that ignores wall-clock jumps', () => {
    const dateNowSpy = vi.spyOn(Date, 'now');
    let wall = 1_700_000_000_000;
    dateNowSpy.mockImplementation(() => wall);
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => signals,
    });
    try {
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().overloaded).toBe(false);

      // Step ONLY wall clock forward by 60 s (NTP jump) without moving
      // monotonic time: an idle daemon must not latch observation_gap.
      // 日本語: 単調時計は動かさず、壁時計だけを 60 秒進める（NTP による時刻の飛び）。暇なデーモンが observation_gap をラッチしてはならない。
      wall += 60_000;
      const verdict = monitor.snapshot();
      expect(verdict.overloaded).toBe(false);
      expect(verdict.reason).toBeNull();
    } finally {
      monitor.dispose();
      dateNowSpy.mockRestore();
    }
  });

  // 【補足】CPU が過負荷のままの間は、時間どおりの tick が続いてもギャップのラッチは解除されない（健全な tick として数えない）。
  it('keeps the gap latch while CPU load stays overloaded across timely ticks', () => {
    const monitor = makeMonitor();
    // Arm CPU overload first, then stall to also latch observation_gap.
    // 日本語: まず CPU の過負荷を成立させ、その後停止させて observation_gap もラッチする。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('cpu_load');

    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely ticks while CPU is still overloaded must not release the latch.
    // 日本語: CPU がまだ過負荷の間の時間どおりの tick でラッチを解除してはならない。
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES + 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monitor.dispose();
  });

  // 【補足】同様に、ループ遅延信号が過負荷のままの間もギャップのラッチは解除されない。
  it('keeps the gap latch while event-loop lag stays overloaded across timely ticks', () => {
    const monitor = makeMonitor();
    signals = { loadRatio: 0.2, eventLoopLagP99Ms: EVENT_LOOP_LAG_ENTER_MS };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('event_loop_lag');

    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES + 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monitor.dispose();
  });

  // 【補足】1 回目の停止→解除の後、2 回目の停止が起きたら、前回の健全カウントを使い回さず再び 3 回の健全 tick が必要なこと。
  it('requires three fresh timely ticks after a second stall following release', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // First stall and release.
    // 日本語: 1 回目の停止と解除。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().overloaded).toBe(false);

    // Second stall (tick-first): must still require three full timely ticks
    // to clear, never reusing the streak from the first release.
    // 日本語: 2 回目の停止（tick が先）。解除には改めて時間どおりの tick が 3 回必要で、1 回目の解除時の連続カウントを再利用してはならない。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
      expect(monitor.snapshot().reason).toBe('observation_gap');
    }
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().overloaded).toBe(false);
    monitor.dispose();
  });

  // 【補足】境界値テスト: 経過がちょうど 3 間隔なら「時間どおり」（snapshot は `> 3 * sampleMs`、tick は `<= 3 * sampleMs` で判定）、
  // 3 間隔 + 1ms ならラッチ。新しいモニターで 4 間隔遅れの tick が来た場合も tick 側でラッチされることを確認する。
  it('enforces the exact three-interval timeliness bound (four intervals latches)', () => {
    const monitor = makeMonitor();
    // Build a pre-stall healthy streak of 3 timely ticks.
    // 日本語: 停止前に、時間どおりの健全な tick を 3 回積んでおく。
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().overloaded).toBe(false);

    // Exactly three intervals is still timely (inclusive bound) on both
    // snapshot() (> 3 * sampleMs) and tick() (<= 3 * sampleMs).
    // 日本語: ちょうど 3 間隔は、snapshot()（> 3 * sampleMs）でも tick()（<= 3 * sampleMs）でもまだ時間どおり（境界を含む）。
    monoNow += 3 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });

    // One millisecond past three intervals latches on snapshot().
    // 日本語: 3 間隔を 1 ミリ秒でも超えれば snapshot() でラッチされる。
    monoNow += 3 * LOAD_ADMISSION_SAMPLE_MS + 1;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'observation_gap',
    });

    // And a fresh monitor with a 4-interval overdue tick latches on tick().
    // 日本語: さらに、新しいモニターで 4 間隔遅れた tick が来ると tick() 側でラッチされる。
    monitor.dispose();
    const monitor2 = makeMonitor();
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor2.snapshot()).toMatchObject({
      overloaded: true,
      reason: 'observation_gap',
    });
    monitor2.dispose();
  });

  // 【補足】解除途中（健全 tick 2 回）で再び遅れた tick が来たら、途中までのカウントを 0 に戻すこと。
  // 戻さないと、その後 1 回の健全 tick で誤って解除されてしまう。
  it('resets a partial post-gap healthy streak on an untimely tick', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // Latch gap via an overdue tick.
    // 日本語: 遅れた tick でギャップをラッチする。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Two timely healthy ticks (one short of release).
    // 日本語: 時間どおりの健全な tick を 2 回（解除まであと 1 回）。
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES - 1; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // One untimely tick interrupts recovery and must zero the partial streak.
    // 日本語: 遅れた tick 1 回で回復が中断され、途中までの連続カウントは 0 にならなければならない。
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // One more timely tick must NOT complete the earlier 2-tick streak.
    // 日本語: 時間どおりの tick がもう 1 回来ても、先ほどの 2 回分と合わせて解除が完了してはならない。
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');
    monitor.dispose();
  });

  // 【補足】解除途中で CPU 信号が過負荷になったら、健全カウントを 0 に戻すこと。手順（コメント内の enterStreak 等は本体の内部カウンター）:
  // 1. 遅れた tick（高 CPU）でギャップをラッチ、CPU の enterStreak=1
  // 2. 時間どおりの tick #1: CPU はまだ過負荷でない（enterStreak=2）ので健全カウント=1
  // 3. tick #2: CPU が過負荷に反転（enterStreak=3）→ 健全カウントは 0 に戻るべき
  // 4. 低負荷の tick 3 回で CPU が解除され、その 3 回目が健全 #1 → 続く #2 ではまだ解除されず、#3 で解除
  it('resets a partial post-gap healthy streak when a signal overloads mid-recovery', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);

    // Overdue tick lands with high CPU: latches gap (streak 0) and starts
    // CPU enterStreak = 1.
    // 日本語: 遅れた tick が高 CPU のまま到着: ギャップをラッチ（健全カウント 0）し、CPU の enterStreak = 1 が始まる。
    signals = { loadRatio: LOAD_RATIO_ENTER + 1, eventLoopLagP99Ms: 300 };
    monoNow += 4 * LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely tick #1 with high CPU: cpu.overloaded is still false (enterStreak
    // = 2), so healthyTimelyStreak advances to 1.
    // 日本語: 高 CPU のまま時間どおりの tick #1: cpu.overloaded はまだ false（enterStreak = 2）なので、healthyTimelyStreak は 1 に進む。
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Timely tick #2 with high CPU: cpu.overloaded flips true (enterStreak = 3),
    // which MUST reset healthyTimelyStreak from 1 back to 0.
    // 日本語: 高 CPU のまま時間どおりの tick #2: cpu.overloaded が true に反転（enterStreak = 3）し、healthyTimelyStreak は必ず 1 から 0 に戻らなければならない。
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // CPU exits over 3 low ticks: on the 3rd exit tick cpu.overloaded flips
    // false, counting as healthy tick #1 (not #2).
    // 日本語: 低い値の tick 3 回で CPU が解除される。3 回目の解除 tick で cpu.overloaded が false に反転し、これが健全 tick #1（#2 ではない）として数えられる。
    signals = { loadRatio: LOAD_RATIO_EXIT - 0.1, eventLoopLagP99Ms: 5 };
    for (let i = 0; i < LOAD_ADMISSION_SUSTAIN_SAMPLES; i++) {
      monoNow += LOAD_ADMISSION_SAMPLE_MS;
      vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    }
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Next timely healthy tick is #2: without the overload reset, the streak
    // carried from before cpu.overloaded would reach 3 and release early here.
    // 日本語: 次の時間どおりの健全 tick は #2。過負荷時のリセットがなければ、cpu.overloaded 以前から持ち越したカウントが 3 に達し、ここで早すぎる解除が起きる。
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot().reason).toBe('observation_gap');

    // Third fresh timely healthy tick completes release.
    // 日本語: 新たに数えて 3 回目の時間どおりの健全 tick で解除が完了する。
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
    monitor.dispose();
  });

  // 【補足】一度も snapshot() を呼ばずに dispose しても、その時点の判定で固定され、後で時計が進んでも observation_gap にならないこと。
  it('freezes on dispose even if snapshot() was never called beforehand', () => {
    const monitor = makeMonitor();
    monoNow += LOAD_ADMISSION_SAMPLE_MS;
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monitor.dispose();
    monoNow += 10 * LOAD_ADMISSION_SAMPLE_MS;
    expect(monitor.snapshot()).toMatchObject({
      overloaded: false,
      reason: null,
    });
  });
});

// 【補足】偽タイマーではなく本物のタイマーと performance.now() を使い、同期的なビジーウェイトで実際に
// イベントループを止めて observation_gap がラッチされることを確かめる結合寄りのテスト。
describe('load admission real event-loop stall', () => {
  it('latches observation_gap across a genuine synchronous busy-wait stall', async () => {
    // 【補足】1. 160ms 待って健全な状態を確認 → 2. 360ms のビジーウェイトで同期停止 → 3. setTimeout(0) で一度制御を譲る → 4. observation_gap を確認。
    // Real timers + real monotonic performance.now() on a 100 ms cadence:
    // 3 * sampleMs = 300 ms gives generous scheduler headroom for the
    // healthy precondition under CI load, while a 360 ms synchronous stall
    // reliably exceeds it even when the overdue tick fires before the read.
    // 日本語: 本物のタイマー＋本物の単調時計 performance.now() を 100ms 間隔で使う。3 * sampleMs = 300ms あれば、
    // CI 負荷下でも「健全」という前提条件に十分なスケジューラの余裕がある。一方 360ms の同期的な停止は、
    // 読み取り前に遅れた tick が実行される場合でも確実にそれを超える。
    const monitor = createLoadAdmissionMonitor({
      readSignals: () => ({ loadRatio: 0.1, eventLoopLagP99Ms: 1 }),
      sampleMs: 100,
    });
    try {
      await new Promise((r) => setTimeout(r, 160));
      expect(monitor.snapshot().overloaded).toBe(false);

      const stallEnd = performance.now() + 360;
      while (performance.now() < stallEnd) {
        // deliberate synchronous stall
        // 日本語: 意図的な同期停止（この間イベントループは何も処理できない）
      }
      // Yield once so the overdue timer callback runs before the read
      // (matching Node's real timers-before-poll ordering).
      // 日本語: 一度だけ制御を譲り、読み取りの前に遅れたタイマーのコールバックを実行させる（Node の実際の「タイマー → poll」の順序に合わせる）。
      await new Promise((r) => setTimeout(r, 0));
      expect(monitor.snapshot()).toMatchObject({
        overloaded: true,
        reason: 'observation_gap',
      });
    } finally {
      monitor.dispose();
    }
  });
});
