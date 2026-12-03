/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type RefObject } from 'react';
import type { LiveInputLevel } from './useLiveBrowserHost';
import styles from './LiveVoiceButton.module.css';

/**
 * Microphone level while this tab is the Live Voice endpoint: the one thing
 * that tells a caller whether the daemon is hearing them at all, when a call
 * that looks connected produces no answer.
 *
 * Reads a ref on an animation frame and writes the DOM directly. Turning ~16
 * audio frames a second into React state would re-render the whole dialog at
 * that rate and compete with the capture callback for the main thread.
 *
 * 日本語
 * このタブが Live Voice のエンドポイント（音声の入出力元）になっている間のマイク入力レベル表示。
 * 接続済みに見えるのに返事が来ないとき、「そもそもデーモンに声が届いているか」を利用者に伝える唯一の手掛かり。
 *
 * アニメーションフレームごとに ref を読み、DOM を直接書き換える。毎秒約 16 回届く音声フレームを
 * React の state に変換すると、ダイアログ全体がその頻度で再描画され、音声取り込みのコールバックと
 * メインスレッドを奪い合ってしまうため。
 *
 * 【補足】このファイルの役割: 呼び出し元は live/LiveVoiceButton.tsx の通話ダイアログ。
 * level（ref）は live/useLiveBrowserHost.ts が音声フレーム受信のたびに更新する { level, at, dropping }。
 * バーの長さは CSS 変数 --live-input-level で表し、CSS（LiveVoiceButton.module.css）側で幅に反映する。
 * 【補足】ref（useRef）は再描画を起こさずに値を保持できる「箱」。Java のフィールド変数に近い。
 */
export const LIVE_LEVEL_PROPERTY = '--live-input-level';
// Raw speech RMS sits well under 0.2; the same gain dictation's meter uses.
// 生の音声 RMS は 0.2 を大きく下回るので増幅する。音声入力（dictation）のメーターと同じゲイン値。
const LEVEL_GAIN = 8;
// Peak-and-decay: rises instantly, falls smoothly, so the bar reads as a
// voice rather than flickering once per audio frame. Expressed per 60 Hz
// frame and scaled by elapsed time: decaying once per animation frame would
// fall 2.4x faster on a 144 Hz display and saw-tooth between audio frames.
// ピーク保持と減衰（peak-and-decay）: 上がるときは即座に、下がるときは滑らかに。こうすると
// 音声フレームごとにちらつかず、声らしい動きに見える。減衰率は 60Hz の 1 フレームあたりで表し、
// 経過時間に応じて換算する。アニメーションフレームごとに一定率で減衰させると、144Hz のディスプレイでは
// 2.4 倍速く下がり、音声フレームの間でノコギリ波のようにギザギザになってしまうため。
const DECAY_PER_60HZ_FRAME = 0.85;
const FRAME_60HZ_MS = 1000 / 60;
// Audio frames arrive every 64 ms. After a few missed ones the capture
// callback has stopped (suspended AudioContext, device change) and the last
// level is no longer a measurement.
// 音声フレームは 64ms ごとに届く。数回分届かなければ取り込みコールバックは止まっている
// （AudioContext の一時停止やデバイス変更など）と見なし、最後のレベル値はもう測定値として扱わない。
const STALE_AFTER_MS = 250;

export function LiveLevelMeter({
  level,
  muted,
  label,
  droppingLabel,
  onDroppingChange,
}: {
  level: RefObject<LiveInputLevel>;
  /** Input is muted: hold the meter at zero instead of animating it. （入力がミュート中。アニメーションさせずメーターを 0 に固定する） */
  muted: boolean;
  label: string;
  /** Shown while frames are being dropped instead of sent. （フレームが送信されず破棄されている間に表示するラベル） */
  droppingLabel: string;
  /**
   * Called when the dropping state flips, never per frame. The bar is
   * decorative and hidden from assistive technology; "the daemon is not
   * hearing you" is status, and the dialog says it in text.
   *
   * 日本語
   * 破棄（dropping）状態が切り替わったときだけ呼ばれ、フレームごとには呼ばれない。バーは装飾であり
   * 支援技術（スクリーンリーダー等）からは隠している。「デーモンに声が届いていない」は状態情報なので、
   * ダイアログがテキストで伝える。
   */
  onDroppingChange?: (dropping: boolean) => void;
}): React.JSX.Element {
  // 【補足】コールバックを ref に入れておくことで、親が毎回新しい関数を渡しても
  // 下の useEffect（アニメーションループ）を作り直さずに最新の関数を呼べる。
  const onDroppingChangeRef = useRef(onDroppingChange);
  onDroppingChangeRef.current = onDroppingChange;
  const meterRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let painted = -1;
    const paint = (value: number) => {
      // Silence would otherwise rewrite the same property 60 times a second.
      // こうしないと無音時にも同じプロパティを毎秒 60 回書き換えてしまう。
      if (Math.abs(value - painted) < 0.005) return;
      painted = value;
      barRef.current?.style.setProperty(LIVE_LEVEL_PROPERTY, value.toFixed(3));
    };
    let shownDropping: boolean | undefined;
    const paintDropping = (dropping: boolean) => {
      if (dropping === shownDropping) return;
      // Not on the first paint: "not dropping" is the state the dialog
      // already assumes, and announcing it would be noise.
      // 初回描画では通知しない。「破棄していない」はダイアログが最初から前提としている状態で、
      // それを通知するのは雑音になるだけだから。
      if (shownDropping !== undefined || dropping) {
        onDroppingChangeRef.current?.(dropping);
      }
      shownDropping = dropping;
      const meter = meterRef.current;
      if (!meter) return;
      meter.dataset['dropping'] = String(dropping);
      meter.title = dropping ? droppingLabel : label;
    };
    if (muted) {
      paint(0);
      paintDropping(false);
      return undefined;
    }
    let shown = 0;
    let previous: number | undefined;
    // 【補足】requestAnimationFrame は画面のリフレッシュごと（通常 60Hz）にコールバックを呼ぶブラウザ API。
    // tick の処理:
    // 1. 最新の入力レベルが STALE_AFTER_MS 以内のものなら有効値（ゲイン適用・0〜1 に制限）、古ければ 0。
    // 2. 前回表示値を経過時間に応じて減衰させ、新しい値と大きいほうを表示する（ピーク保持）。
    // 3. 次のフレームを再予約する。
    let frame = requestAnimationFrame(function tick(now) {
      const input = level.current;
      const live = now - input.at <= STALE_AFTER_MS;
      const raw = live ? Math.min(1, Math.max(0, input.level * LEVEL_GAIN)) : 0;
      const elapsed = previous === undefined ? FRAME_60HZ_MS : now - previous;
      previous = now;
      const decayed =
        shown * Math.pow(DECAY_PER_60HZ_FRAME, elapsed / FRAME_60HZ_MS);
      shown = raw > decayed ? raw : decayed;
      // Settle at exactly zero instead of decaying forever towards it.
      // 0 に向かって永遠に減衰し続けるのではなく、ちょうど 0 に落ち着かせる。
      if (shown < 0.005) shown = 0;
      paint(shown);
      paintDropping(live && input.dropping);
      frame = requestAnimationFrame(tick);
    });
    return () => {
      cancelAnimationFrame(frame);
      // Muting, or the meter going away, ends the report with it.
      // ミュートやメーターの消滅に伴い、破棄状態の報告も終える（false を通知する）。
      if (shownDropping) onDroppingChangeRef.current?.(false);
    };
  }, [level, muted, label, droppingLabel]);

  return (
    <div
      ref={meterRef}
      className={styles.levelMeter}
      data-muted={muted}
      data-dropping="false"
      data-live-level-meter
      // Decorative: the call state beside it is the accessible information,
      // and a value changing 60 times a second is noise to a screen reader.
      // 装飾扱い: 横にある通話状態の表示がアクセシブルな情報であり、毎秒 60 回変わる値は
      // スクリーンリーダーにとって雑音でしかない。
      aria-hidden="true"
      title={label}
    >
      <div ref={barRef} className={styles.levelMeterFill} />
    </div>
  );
}
