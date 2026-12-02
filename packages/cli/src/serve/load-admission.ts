/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「負荷に基づく新規セッション受け入れ制御
// （load admission）」用モニター。ホストの CPU 負荷（loadavg / コア数）とデーモン自身の
// イベントループ遅延（event loop lag）の p99 を一定間隔でサンプリングし、過負荷かどうかの判定を
// 同期的に取り出せるスナップショットとしてキャッシュする。
// - 生成: run-qwen-serve.ts が動的 import で読み込み createLoadAdmissionMonitor() を呼ぶ
//   （`--no-load-admission` 指定時は DISABLED_LOAD_ADMISSION_SNAPSHOT を使う）。
// - 利用: total-session-admission.ts（新規セッション作成可否の判定）、daemon-status.ts /
//   routes/daemon-status.ts（状態表示）、routes/session.ts、server.ts。
// - 判定はヒステリシス（入る閾値と抜ける閾値が別）＋連続サンプル数（sustain）で揺れを抑える。
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// 【補足】各定数の意味:
// - LOAD_ADMISSION_SAMPLE_MS: サンプリング間隔（2 秒）。
// - LOAD_RATIO_ENTER / EXIT: 1 分平均 loadavg ÷ コア数 の比率。2.0 以上で過負荷に入り、1.0 未満で抜ける。
// - EVENT_LOOP_LAG_ENTER_MS / EXIT_MS: イベントループ遅延 p99 の閾値（1000ms で入り、250ms 未満で抜ける）。
// - LOAD_CORROBORATION_ENTER_MS / EXIT_MS: CPU 負荷判定を裏付ける（corroborate）ためのループ遅延閾値。
//   CPU 比率が高くても、ループ遅延が 250ms 以上でなければ過負荷とみなさない。
// - LOAD_ADMISSION_SUSTAIN_SAMPLES: 状態を反転させるのに必要な連続サンプル数（3 回 = 約 6 秒）。
export const LOAD_ADMISSION_SAMPLE_MS = 2_000;
export const LOAD_RATIO_ENTER = 2.0;
export const LOAD_RATIO_EXIT = 1.0;
export const EVENT_LOOP_LAG_ENTER_MS = 1_000;
export const EVENT_LOOP_LAG_EXIT_MS = 250;
export const LOAD_CORROBORATION_ENTER_MS = 250;
export const LOAD_CORROBORATION_EXIT_MS = 100;
export const LOAD_ADMISSION_SUSTAIN_SAMPLES = 3;

// 【補足】過負荷と判定した理由を表す文字列リテラルのユニオン型（Java の enum に近いが、
// 実体はただの文字列で、JSON にそのまま出せる）。observation_gap は「サンプリング自体が
// 遅延した（＝イベントループが詰まっていた）」ことを表す。
export type LoadAdmissionReason =
  | 'cpu_load'
  | 'event_loop_lag'
  | 'observation_gap';

// 【補足】snapshot() が返す判定結果。enabled=false はモニター無効（オプトアウト等）、
// overloaded=true なら新規セッション作成を拒否する側（total-session-admission.ts）が使う。
// readonly はプロパティの再代入を型レベルで禁止する（Java の final フィールドに相当）。
export interface LoadAdmissionSnapshot {
  readonly enabled: boolean;
  readonly overloaded: boolean;
  readonly reason: LoadAdmissionReason | null;
  readonly loadRatio: number;
  readonly eventLoopLagP99Ms: number;
  /** 0 until the first interval tick lands. （最初のサンプリング tick が実行されるまでは 0） */
  readonly sampledAtMs: number;
}

// 【補足】1 回のサンプリングで読み取る生の値（CPU 負荷比率とループ遅延 p99 ミリ秒）。
export interface LoadAdmissionSignals {
  readonly loadRatio: number;
  readonly eventLoopLagP99Ms: number;
}

/** Status shape reported when no monitor runs (opt-out or injected bridge). （モニターが動いていない場合（オプトアウト時や外部注入ブリッジ使用時）に報告する状態） */
export const DISABLED_LOAD_ADMISSION_SNAPSHOT: LoadAdmissionSnapshot = {
  enabled: false,
  overloaded: false,
  reason: null,
  loadRatio: 0,
  eventLoopLagP99Ms: 0,
  sampledAtMs: 0,
};

export interface LoadAdmissionMonitorOptions {
  /** Test seam: replaces the real os/perf_hooks reads. （テスト用の差し替え口: 実際の os/perf_hooks の読み取りを置き換える） */
  readonly readSignals?: () => LoadAdmissionSignals;
  readonly sampleMs?: number;
  /**
   * Monotonic millisecond clock for the observation-gap latch. Deliberately
   * not Date.now(): an NTP step or suspend must not fake a sampling gap.
   *
   * 日本語
   * 観測ギャップのラッチ（observation-gap latch）用の単調増加（monotonic）ミリ秒時計。
   * あえて Date.now() は使わない: NTP による時刻の飛びやスリープ復帰で、
   * 偽のサンプリング間隔の空きが生じてはならないため。
   */
  readonly now?: () => number;
}

// 【補足】モニターの公開インターフェース。snapshot() は同期で最新判定を返し、
// dispose() でタイマーとヒストグラムを停止する（デーモン終了時に呼ばれる）。
export interface LoadAdmissionMonitor {
  readonly snapshot: () => LoadAdmissionSnapshot;
  readonly dispose: () => void;
}

// 【補足】信号 1 種類ぶん（CPU 用・ループ遅延用）の状態。overloaded が現在の判定、
// enterStreak / exitStreak は「閾値を超えた／下回った」連続回数のカウンター。
interface SignalState {
  overloaded: boolean;
  enterStreak: number;
  exitStreak: number;
}

function freshSignalState(): SignalState {
  return { overloaded: false, enterStreak: 0, exitStreak: 0 };
}

// Hysteresis + sustain: a flip needs LOAD_ADMISSION_SUSTAIN_SAMPLES
// consecutive readings past the flip threshold, so a single heavy parse or
// a momentary dip neither engages nor releases the gate. An optional
// corroboration couples the flip to a second signal: enter additionally
// requires it, exit is satisfied by either the value draining or the
// corroboration clearing.
//
// 日本語
// ヒステリシス（hysteresis）＋持続（sustain）: 状態の反転には、反転閾値を越えた読み取り値が
// LOAD_ADMISSION_SUSTAIN_SAMPLES 回連続する必要がある。これにより一度の重いパース処理や
// 瞬間的な落ち込みでゲートがかかったり外れたりしない。任意の裏付け（corroboration）は反転を
// 2 つ目の信号と結び付ける: 過負荷に入るにはそれも必要で、抜けるには値が下がるか
// 裏付け条件が解消されるかのどちらかで足りる。
// 【補足】例: enter=2.0, exit=1.0 の場合、比率 2.5 が 3 回続いて初めて overloaded=true。
// その後は「比率 < 1.0 または裏付け exit 成立」の tick が 3 回連続すると false に戻る
// （裏付けが無ければ 1.5 では抜けない）。
// `corroborate?.enter ?? true` はオプショナルチェーンと null 合体演算子で、
// 裏付けが渡されなければ enter 側は常に成立、exit 側は常に不成立として扱う。
function advanceSignal(
  state: SignalState,
  value: number,
  enter: number,
  exit: number,
  corroborate?: { enter: boolean; exit: boolean },
): void {
  if (!state.overloaded) {
    const enterOk = value >= enter && (corroborate?.enter ?? true);
    state.enterStreak = enterOk ? state.enterStreak + 1 : 0;
    if (state.enterStreak >= LOAD_ADMISSION_SUSTAIN_SAMPLES) {
      state.overloaded = true;
      state.exitStreak = 0;
    }
    return;
  }
  const exitOk = value < exit || (corroborate?.exit ?? false);
  state.exitStreak = exitOk ? state.exitStreak + 1 : 0;
  if (state.exitStreak >= LOAD_ADMISSION_SUSTAIN_SAMPLES) {
    state.overloaded = false;
    state.enterStreak = 0;
  }
}

/**
 * Samples host load and daemon event-loop lag on an unref'd interval and
 * caches a synchronous snapshot for fresh-session admission. The admission
 * contract forbids async probes, so the reading is always the last tick's —
 * never a per-request measurement.
 *
 * 日本語
 * unref されたインターバルタイマーでホスト負荷とデーモンのイベントループ遅延をサンプリングし、
 * 新規セッションの受け入れ判定用に同期スナップショットをキャッシュする。受け入れ判定の契約上
 * 非同期のプローブは禁止なので、読み取り値は常に直前の tick のものであり、リクエストごとに
 * 計測することはない。
 * 【補足】unref() したタイマーは Node.js プロセスの終了を妨げない（他に処理が無ければ
 * タイマーが残っていてもプロセスは終了できる）。
 */
export function createLoadAdmissionMonitor(
  options: LoadAdmissionMonitorOptions = {},
): LoadAdmissionMonitor {
  const sampleMs = options.sampleMs ?? LOAD_ADMISSION_SAMPLE_MS;
  const now = options.now ?? (() => performance.now());
  const cpu = freshSignalState();
  const lag = freshSignalState();
  let latest: LoadAdmissionSignals = { loadRatio: 0, eventLoopLagP99Ms: 0 };
  let sampledAtMs = 0;
  let disposed = false;
  // Observation-gap latch: a stalled event loop runs no ticks, so the cached
  // verdict would stay healthy exactly when the lag signal matters. Latch
  // when the monotonic age of the last tick exceeds three intervals; clear
  // only after three timely healthy ticks. Cold start (no tick yet) stays
  // fail-open by design.
  //
  // 日本語
  // 観測ギャップのラッチ: イベントループが停止していると tick 自体が実行されないため、
  // まさにループ遅延信号が重要な場面でキャッシュ済みの判定が「健全」のまま残ってしまう。
  // 最後の tick からの単調時計上の経過がサンプリング間隔の 3 倍を超えたらラッチし、
  // 時間どおりの健全な tick が 3 回続いて初めて解除する。コールドスタート（まだ tick が無い）は
  // 設計上フェイルオープン（受け入れ許可側）のままとする。
  let lastTickMono: number | null = null;
  let gapLatched = false;
  let healthyTimelyStreak = 0;

  let histogram: ReturnType<typeof monitorEventLoopDelay> | undefined;
  let readSignals = options.readSignals;
  // 【補足】テストで readSignals が注入されていなければ、実際の計測器を用意する。
  // monitorEventLoopDelay は Node.js 組み込みのイベントループ遅延ヒストグラム（単位はナノ秒、
  // resolution は 20ms ごとに計測するという意味）。
  if (!readSignals) {
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();
    histogram = loopDelay;
    // Host scope on both sides: /proc/loadavg is not namespaced, while
    // availableParallelism() honours cgroup quota/affinity — dividing one by
    // the other latches a CPU-limited daemon into permanent refusals.
    // Container-level starvation is the event-loop-lag signal's job.
    //
    // 日本語
    // 分子・分母ともホスト全体のスコープにそろえる: /proc/loadavg は名前空間で分離されないが、
    // availableParallelism() は cgroup のクォータや CPU アフィニティを反映する。両者で割ると
    // CPU 制限付きのデーモンが恒久的に拒否状態にラッチされてしまう。
    // コンテナ単位の CPU 枯渇の検出はイベントループ遅延信号の役目とする。
    const cores = os.cpus().length;
    readSignals = () => {
      const loadRatio = os.loadavg()[0] / cores;
      // Window-scoped p99: reset after each read so the figure describes
      // the last interval, not the since-start average.
      // 区間単位の p99: 読み取りごとにリセットし、起動以来の平均ではなく直近区間の値にする。
      // 【補足】percentile() はナノ秒を返すので 1_000_000 で割ってミリ秒に変換している。
      const eventLoopLagP99Ms = loopDelay.percentile(99) / 1_000_000;
      loopDelay.reset();
      return { loadRatio, eventLoopLagP99Ms };
    };
  }

  // 【補足】tick: sampleMs ごとに呼ばれる 1 回のサンプリング処理。
  // 1) 前回 tick からの経過で「時間どおりか（timely）」を判定し、遅れていればギャップをラッチ
  // 2) 信号を読み取り、CPU 用・ループ遅延用の状態をそれぞれ advanceSignal で更新
  // 3) ギャップがラッチ中なら、健全かつ時間どおりの tick の連続回数で解除を判断
  const tick = () => {
    const mono = now();
    const timely = lastTickMono === null || mono - lastTickMono <= 3 * sampleMs;
    if (!timely) {
      // Overdue ticks often fire before queued HTTP handlers on the timers
      // phase; latch here too so refreshing lastTickMono does not erase the
      // stall before snapshot() sees it.
      //
      // 日本語
      // 遅延した tick は、タイマーフェーズでキューに溜まった HTTP ハンドラより先に実行されることが多い。
      // ここでもラッチしておかないと、lastTickMono の更新によって snapshot() が見る前に
      // 停止の痕跡が消えてしまう。
      gapLatched = true;
      healthyTimelyStreak = 0;
    }
    lastTickMono = mono;
    latest = readSignals!();
    sampledAtMs = Date.now();
    // Linux loadavg counts uninterruptible IO wait, so an IO storm refuses
    // creations with idle CPUs; macOS (XNU) loadavg samples runnable
    // threads, but its decaying average still rides high after a boot or
    // indexing CPU burst while CPUs and this loop have gone idle
    // (2026-11-26 Spotlight storm: ratio 10.8, 63% idle CPU, p99 21–30 ms,
    // ~13 min of false refusals). Either way host load alone misreads
    // daemon capacity: engage only when the loop already feels the
    // pressure; release once it is healthy again, even if host load stays
    // high.
    //
    // 日本語
    // Linux の loadavg は割り込み不可能な IO 待ちも数えるため、IO が集中すると CPU が空いていても
    // セッション作成を拒否してしまう。macOS（XNU）の loadavg は実行可能スレッドを数えるが、
    // 減衰平均なので起動直後やインデックス作成で CPU が一時的に忙しくなった後、CPU もこのループも
    // 暇になっても高い値が残る（2026-11-26 の Spotlight 騒動: 比率 10.8、CPU 63% アイドル、
    // p99 21〜30ms、約 13 分間の誤拒否）。いずれにせよホスト負荷だけではデーモンの余力を読み誤る。
    // そこで、ループ自体が既に圧迫を感じているときだけゲートをかけ、ループが健全に戻れば
    // ホスト負荷が高いままでも解除する。
    advanceSignal(cpu, latest.loadRatio, LOAD_RATIO_ENTER, LOAD_RATIO_EXIT, {
      enter: latest.eventLoopLagP99Ms >= LOAD_CORROBORATION_ENTER_MS,
      exit: latest.eventLoopLagP99Ms < LOAD_CORROBORATION_EXIT_MS,
    });
    advanceSignal(
      lag,
      latest.eventLoopLagP99Ms,
      EVENT_LOOP_LAG_ENTER_MS,
      EVENT_LOOP_LAG_EXIT_MS,
    );
    // Skipped intervals are not healthy readings: only timely ticks with
    // both signals clear count toward releasing an active gap latch.
    // 飛ばされた区間は健全な読み取りとはみなさない: 両信号とも正常で時間どおりの tick だけが、
    // ラッチ中のギャップ解除のカウントに数えられる。
    if (gapLatched) {
      if (timely && !cpu.overloaded && !lag.overloaded) {
        healthyTimelyStreak += 1;
        if (healthyTimelyStreak >= LOAD_ADMISSION_SUSTAIN_SAMPLES) {
          gapLatched = false;
          healthyTimelyStreak = 0;
        }
      } else {
        healthyTimelyStreak = 0;
      }
    }
  };
  const timer = setInterval(tick, sampleMs);
  timer.unref();

  // 【補足】snapshot(): 受け入れ判定の呼び出し元から同期で呼ばれる。最後の tick から 3 間隔以上
  // 経っていれば（＝今まさにループが停止中）その場でもギャップをラッチする。理由の優先順位は
  // observation_gap > cpu_load > event_loop_lag（三項演算子の入れ子で表現）。
  let frozen: LoadAdmissionSnapshot | null = null;
  const snapshot = (): LoadAdmissionSnapshot => {
    // A disposed monitor is dead: freeze its last verdict instead of
    // re-deriving a gap from a clock that keeps moving.
    // 破棄済みのモニターは停止している: 進み続ける時計からギャップを再計算せず、最後の判定を固定して返す。
    if (disposed && frozen) return frozen;
    if (lastTickMono !== null && now() - lastTickMono > 3 * sampleMs) {
      gapLatched = true;
    }
    const overloaded = gapLatched || cpu.overloaded || lag.overloaded;
    const verdict: LoadAdmissionSnapshot = {
      enabled: true,
      overloaded,
      reason: gapLatched
        ? 'observation_gap'
        : cpu.overloaded
          ? 'cpu_load'
          : lag.overloaded
            ? 'event_loop_lag'
            : null,
      loadRatio: latest.loadRatio,
      eventLoopLagP99Ms: latest.eventLoopLagP99Ms,
      sampledAtMs,
    };
    frozen = verdict;
    return verdict;
  };
  return {
    snapshot,
    dispose() {
      if (disposed) return;
      frozen = snapshot();
      disposed = true;
      clearInterval(timer);
      histogram?.disable();
    },
  };
}
