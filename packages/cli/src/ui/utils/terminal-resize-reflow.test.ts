/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ansiEscapes from 'ansi-escapes';
import {
  buildWakeRepaint,
  installTerminalResizeReflow,
} from './terminal-resize-reflow.js';
import { installTerminalRedrawOptimizer } from './terminalRedrawOptimizer.js';
import { installSynchronizedOutput } from './synchronizedOutput.js';

// 【補足】このファイルの役割: ./terminal-resize-reflow.ts のテスト（issue #8557 の対策の検証）。
// 背景: 端末の幅を縮めると、端末は表示済みの長い行を新しい幅で折り返し直す（リフロー）ので物理行数が増える。
// Ink は次の再描画で「古い幅で数えた行数」だけ消すため消し残しが出て、バナー等が重複表示される。
// installTerminalResizeReflow() は stdout.write をラップし、Ink の出力から最後のフレームをモデル化して、
//   - Static モード: 縮小直後の消去行数を「リフロー後の行数」まで増幅（amplify）する
//   - VP（仮想ビューポート/代替スクリーン）モード: 縮小後 600ms は消去を画面全消去（ESC[2J ESC[H）に置き換える
// テストの読み方: eraseLines(n) は Ink が出す n 行消去シーケンス、frame(w, r) は幅 w 文字 × r 行のフレーム。
// 例: 幅 60 × 10 行を書いた後に幅 30 へ縮めると 1 行が 2 行に折り返るので、次の 10 行消去は 20 行消去に化けるはず。
// 本体は packages/cli/src/ui/startInteractiveUI.tsx、buildWakeRepaint は packages/cli/src/ui/AppContainer.tsx から使われる。

const ESC = '\u001B[';
const BSU = `${ESC}?2026h`;

// 【補足】ansi-escapes.eraseLines() と同じ形の n 行消去シーケンス（行消去 + 1 行上 を繰り返し、最後に行頭へ）を作る。
function eraseLines(count: number): string {
  let clear = '';
  for (let i = 0; i < count; i++) {
    clear += `${ESC}2K` + (i < count - 1 ? `${ESC}1A` : '');
  }
  if (count) clear += `${ESC}G`;
  return clear;
}

// 【補足】幅 width の 'x' 行を rows 行並べたフレーム文字列。trailingNewline なら末尾に改行（Ink のカーソル下の行）を付ける。
function frame(width: number, rows: number, trailingNewline = false): string {
  const s = Array.from({ length: rows }, () => 'x'.repeat(width)).join('\n');
  return trailingNewline ? s + '\n' : s;
}

// 【補足】偽の stdout。columns を書き換えて emit('resize') すれば端末リサイズを再現でき、write された内容は written に記録される。
class FakeStdout extends EventEmitter {
  columns = 120;
  rows = 40;
  isTTY = true;
  written: string[] = [];
  write(chunk: string | Uint8Array, cb?: unknown): boolean {
    this.written.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(),
    );
    if (typeof cb === 'function') (cb as () => void)();
    return true;
  }
}

describe('installTerminalResizeReflow', () => {
  // The PR's legacy escape hatches short-circuit the wrappers; keep the
  // suite deterministic when a developer runs it with a hatch exported.
  // この PR の旧挙動への退避手段（環境変数）が設定されているとラッパーが素通りになる。
  // 開発者がそれらを export したまま実行しても結果が変わらないよう、空文字にスタブしておく。
  beforeEach(() => {
    vi.stubEnv('QWEN_CODE_LEGACY_RESIZE_ERASE', '');
    vi.stubEnv('QWEN_CODE_LEGACY_ERASE_LINES', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】基本ケース: 60 幅 10 行のフレーム → 幅 30 に縮小 → 次の 10 行消去が 20 行消去に増幅される。
  it('amplifies the post-shrink erase to the reflowed frame height', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】VP モードでは行数を数えず、縮小後の消去を画面全消去（2J）＋カーソルをホーム（H）へ置き換える。
  it('VP mode replaces the stale clear with a viewport clear', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
      { virtualViewport: true },
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10) + frame(30, 20));
      expect(stdout.written.at(-1)).toBe(`${ESC}2J${ESC}H` + frame(30, 20));
    } finally {
      restore();
    }
  });

  // 【補足】縮小後に再び元の幅へ広げた場合は、保留中の増幅を取り消して元の消去をそのまま通す。
  it('a grow before the next erase resets a pending amplification', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.columns = 120;
      stdout.emit('resize');
      stdout.write(eraseLines(10) + frame(60, 10));
      expect(stdout.written.at(-1)).toBe(eraseLines(10) + frame(60, 10));
    } finally {
      restore();
    }
  });

  // 【補足】消去だけの書き込みの後に続く「素の（消去プレフィックスなし）フレーム」も新しいモデルとして取り込むことを確認。
  it('models the bare post-shrink redraw (divergent geometry)', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10)); // clear, amplified 10 -> 20 （消去。10 行 → 20 行に増幅される）
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
      // Bare redraw re-models with a row count the width model did not
      // predict; deleting the expectFrame branch would keep the stale 20-row
      // model and amplify to 40 instead of 44 below.
      // 素の再描画は、幅モデルからは予測できない行数でモデルを作り直す。expectFrame の分岐を消すと
      // 古い 20 行のモデルが残り、下では 44 ではなく 40 に増幅されてしまう。
      stdout.write(frame(30, 22));
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(22));
      expect(stdout.written.at(-1)).toBe(eraseLines(44));
    } finally {
      restore();
    }
  });

  // 【補足】消去とフレームの間に同期出力の BSU だけの書き込みが挟まっても、それをフレームと誤認しないことを確認。
  it('ignores standalone synchronized-output writes between clear and frame', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10)); // clear arms the handoff （消去により引き継ぎ待ち状態になる）
      stdout.write(BSU); // control write must not consume it （制御シーケンスだけの書き込みで引き継ぎを消費してはならない）
      stdout.write(frame(30, 22)); // live frame models (last wins) （ライブフレームがモデルになる。最後の書き込みが勝つ）
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(22));
      expect(stdout.written.at(-1)).toBe(eraseLines(44));
    } finally {
      restore();
    }
  });

  // 【補足】Ink は Static 領域（確定済み履歴）への追記とライブフレームを続けて書く。モデルにすべきは最後のライブフレーム。
  it('static-commit sequences model the live frame, not the transcript', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10)); // clear arms the handoff （消去により引き継ぎ待ち状態になる）
      stdout.write(frame(60, 12)); // static append (>= 8 rows) models first... （Static 追記（8 行以上）がまずモデルになるが…）
      stdout.write(frame(30, 20)); // ...live frame wins (last bare write) （…最後の素の書き込みであるライブフレームが勝つ）
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(20));
      // From the 20-row live frame (30-wide rows -> 2 rows each at 15).
      // 20 行のライブフレームから計算（幅 30 の行は幅 15 でそれぞれ 2 行になる）。
      expect(stdout.written.at(-1)).toBe(eraseLines(40));
    } finally {
      restore();
    }
  });

  // 【補足】末尾改行付きフレームでは、Ink のカーソルがある最下行（1 行）も消去行数に含める（10×2 + 1 = 21）。
  it('includes Ink cursor-below line for frames ending with a newline', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(11) + frame(60, 10, true));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(11));
      expect(stdout.written.at(-1)).toBe(eraseLines(21));
    } finally {
      restore();
    }
  });

  // 【補足】全角文字は行末に収まらなければ丸ごと次行へ送られる（端末と同じ貪欲な詰め方）ことを確認。
  it('greedy-packs wide characters like the terminal reflow', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      const cjk = Array.from({ length: 10 }, () => '中'.repeat(3)).join('\n');
      stdout.write(eraseLines(10) + cjk); // 3 wide chars (6 cells) per row （1 行に全角 3 文字＝6 セル）
      stdout.columns = 3; // greedy: one wide char per row -> 3 rows each （貪欲詰め: 1 行に全角 1 文字 → 各行 3 行に）
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(30));
    } finally {
      restore();
    }
  });

  // 【補足】消去プレフィックス付きの書き込みは Ink 自身の再描画なので、8 行未満でも正しいモデルとして採用する。
  it('erase-prefixed printable writes authoritatively re-model small frames', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      // Ink replacing its live region with a <8-row render is authoritative;
      // rejecting it would freeze the target on the stale 10-row frame.
      // Ink がライブ領域を 8 行未満の描画で置き換えたものは正規の内容として扱う。
      // これを拒否すると目標行数が古い 10 行のフレームのまま固まってしまう。
      stdout.write(eraseLines(3) + frame(60, 3));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(3));
      expect(stdout.written.at(-1)).toBe(eraseLines(6));
    } finally {
      restore();
    }
  });

  // 【補足】console.log 等の短い素の出力（8 行未満）はフレームとみなさず、モデルを上書きしない。
  it('bare console-style bursts below MIN_FRAME_LINES do not clobber the model', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.write('short console noise');
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】消去直後の引き継ぎ待ち中に来た短いノイズも、最小行数の関門で弾かれることを確認。
  it('short console noise captured mid-handoff does not become the model', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.write(eraseLines(10)); // clear-only: arms the handoff （消去のみ: 引き継ぎ待ち状態にする）
      stdout.write('short console noise'); // <8 rows: MIN gate rejects （8 行未満: 最小行数の関門で弾かれる）
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      // Amplification still targets the real frame; with the MIN gate
      // removed the noise (1 row) would become the model and no amplification
      // would fire.
      // 増幅は依然として本物のフレームを目標にする。最小行数の関門を外すと、
      // ノイズ（1 行）がモデルになってしまい増幅が起きなくなる。
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】ライブフレーム取り込み後に来た通知ベル等の書き込みはモデルに影響しないことを確認。
  it('stray bare writes after the live frame cannot clobber the model', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.write(eraseLines(10)); // arms the handoff （引き継ぎ待ち状態にする）
      stdout.write(frame(60, 12)); // static append （Static への追記）
      stdout.write(frame(30, 20)); // live frame: consumed, handoff disarms （ライブフレーム: 取り込まれ、引き継ぎ待ちが解除される）
      stdout.write('\x07'); // notification bell during idle: ignored （待機中の通知ベル: 無視される）
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(6));
      expect(stdout.written.at(-1)).toBe(eraseLines(40));
    } finally {
      restore();
    }
  });

  // 【補足】vi.useFakeTimers() で時間を偽装し、引き継ぎ期間（50ms）を過ぎた素の書き込みは無視されることを確認。
  it('bare writes arriving after the handoff window are ignored', () => {
    vi.useFakeTimers();
    try {
      const stdout = new FakeStdout();
      const { restore } = installTerminalResizeReflow(
        stdout as unknown as NodeJS.WriteStream,
      );
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.write(eraseLines(10)); // arms the handoff （引き継ぎ待ち状態にする）
      vi.advanceTimersByTime(60); // past HANDOFF_WINDOW_MS （引き継ぎ期間 50ms を過ぎる）
      stdout.write('\x07'); // stray bell: disarms, not modeled （はぐれたベル: 待ちを解除し、モデル化しない）
      stdout.write(frame(20, 10)); // late bare write: also ignored （遅れて来た素の書き込み: これも無視）
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(6));
      // Model is still the original frame (40 rows at 15 cols); a wrongly
      // modeled late write would target 20.
      // モデルは元のフレームのまま（幅 15 で 40 行）。遅れた書き込みを誤ってモデル化すると目標が 20 になる。
      expect(stdout.written.at(-1)).toBe(eraseLines(40));
      restore();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】VP の全消去置き換えは縮小後 600ms（CLEAR_WINDOW_MS）だけ有効で、期限後は通常の消去に戻る。
  it('the VP clear window expires', () => {
    vi.useFakeTimers();
    try {
      const stdout = new FakeStdout();
      const { restore } = installTerminalResizeReflow(
        stdout as unknown as NodeJS.WriteStream,
        { virtualViewport: true },
      );
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10) + frame(30, 20));
      expect(stdout.written.at(-1)).toBe(`${ESC}2J${ESC}H` + frame(30, 20));
      vi.advanceTimersByTime(601);
      stdout.write(eraseLines(20) + frame(30, 20));
      expect(stdout.written.at(-1)).toBe(eraseLines(20) + frame(30, 20));
      restore();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】repaint()（SIGCONT 等の復帰時に使う）は画面を全消去してから最後のフレームを再出力する。
  // `repaint!()` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
  it('repaint replays the last frame over a clean viewport', () => {
    const stdout = new FakeStdout();
    const { restore, repaint } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
      { virtualViewport: true },
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.written.length = 0;
      repaint!();
      expect(stdout.written).toEqual([`${ESC}2J${ESC}H` + frame(60, 10)]);
    } finally {
      restore();
    }
  });

  // 【補足】幅が変わっていたら古いフレームは崩れるので再出力せず、全消去だけ行う。
  it('repaint falls back to a bare clear when the width changed', () => {
    const stdout = new FakeStdout();
    const { restore, repaint } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
      { virtualViewport: true },
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 80;
      stdout.written.length = 0;
      repaint!();
      expect(stdout.written).toEqual([`${ESC}2J${ESC}H`]);
    } finally {
      restore();
    }
  });

  // 【補足】まだフレームが無ければ全消去のみ。
  it('repaint before any frame is a bare clear', () => {
    const stdout = new FakeStdout();
    const { restore, repaint } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
      { virtualViewport: true },
    );
    try {
      repaint!();
      expect(stdout.written).toEqual([`${ESC}2J${ESC}H`]);
    } finally {
      restore();
    }
  });

  // 【補足】退避用環境変数 QWEN_CODE_LEGACY_RESIZE_ERASE=1 ならラップせず、repaint も提供しない。
  it('QWEN_CODE_LEGACY_RESIZE_ERASE disables the wrapper', () => {
    vi.stubEnv('QWEN_CODE_LEGACY_RESIZE_ERASE', '1');
    try {
      const stdout = new FakeStdout();
      const handle = installTerminalResizeReflow(
        stdout as unknown as NodeJS.WriteStream,
      );
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(10));
      // No repaint: the VP wake path stays write-free (static remount bump
      // only) — a bare viewport clear would blank the screen.
      // repaint なし: VP の復帰経路は書き込みをしない（Static の再マウントキーを進めるだけ）。
      // ビューポートを消すだけだと画面が真っ白になってしまうため。
      expect(handle.repaint).toBeUndefined();
      handle.restore();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】restore() 後は一切書き換えない（元の write に戻っている）ことを確認。
  it('passes writes through untouched after restore', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    restore();
    stdout.write(eraseLines(10) + frame(60, 10));
    stdout.columns = 30;
    stdout.emit('resize');
    stdout.write(eraseLines(10) + frame(30, 20));
    expect(stdout.written.at(-1)).toBe(eraseLines(10) + frame(30, 20));
  });

  // 【補足】色付け（SGR）のエスケープ文字は画面上の幅を持たないので、除去してから幅を数えることを確認。
  it('models widths from ANSI-stripped content (SGR bytes are not cells)', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      const styled = Array.from(
        { length: 10 },
        () => `\x1b[31m${'x'.repeat(60)}\x1b[39m`,
      ).join('\n');
      stdout.write(eraseLines(10) + styled);
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】フレーム末尾にカーソル非表示シーケンス（ESC[?25l）が付いていても、可視行＋カーソル行で数える。
  it('cursor-suffixed frames pack to visible rows plus the cursor-below line', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(11) + frame(20, 10) + '\n' + '\x1b[?25l');
      stdout.columns = 10;
      stdout.emit('resize');
      stdout.write(eraseLines(11));
      expect(stdout.written.at(-1)).toBe(eraseLines(21));
    } finally {
      restore();
    }
  });

  // 【補足】タブは 8 桁ごとのタブストップまで進む幅として数える。
  it('expands tabs to 8-column stops when packing', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      const tabbed = Array.from(
        { length: 10 },
        () => '\t'.repeat(3) + 'x'.repeat(70),
      ).join('\n');
      stdout.write(eraseLines(10) + tabbed);
      stdout.columns = 80; // 24 tab cells + 70 = 94 -> 2 rows per line （タブ 24 セル + 70 = 94 → 1 行あたり 2 行）
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】ZWJ（ゼロ幅接合子）で結合した家族の絵文字は 1 書記素クラスタ＝2 セルとして数え、コードポイントごとに数えない。
  it('packs grapheme clusters as one block (ZWJ emoji)', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
      const emoji = Array.from({ length: 10 }, () => family.repeat(6)).join(
        '\n',
      );
      stdout.write(eraseLines(10) + emoji);
      stdout.columns = 30; // 12 cells per line -> 1 row; per-code-point gives 2 （1 行 12 セル → 1 行。コードポイント単位で数えると誤って 2 行）
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(10));
    } finally {
      restore();
    }
  });

  // 【補足】Ink が画面全消去＋全履歴を出し直す経路（overflow）の出力はライブフレームではないのでモデルにしない。
  // モデルが破棄されるため、次の縮小では増幅されず元の消去がそのまま通る。
  it('overflow full-reset redraws reset the model instead of poisoning it', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10)); // amplified, arms the handoff （増幅され、引き継ぎ待ち状態になる）
      // Ink's overflow path: clearTerminal + full static history + live
      // frame as one bare write. Must not become the frame model.
      // Ink のあふれ（overflow）経路: 全消去＋Static 全履歴＋ライブフレームを 1 回の素の書き込みで出す。
      // これをフレームのモデルにしてはならない。
      stdout.write(ansiEscapes.clearTerminal + frame(60, 30));
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(5));
      expect(stdout.written.at(-1)).toBe(eraseLines(5));
    } finally {
      restore();
    }
  });

  // 【補足】消去プレフィックスなしで全消去が来た場合（よくある状態）もモデルを破棄する。
  it('drops the model on unarmed full-reset writes (the common state)', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      // Ink's shouldClearTerminal path writes clearTerminal + full static +
      // live frame with NO preceding log.clear(), i.e. while unarmed.
      // Ink の shouldClearTerminal 経路は、先行する log.clear() なしで（＝引き継ぎ待ちでない状態で）
      // 全消去＋Static 全体＋ライブフレームを書き込む。
      stdout.write(ansiEscapes.clearTerminal + frame(60, 30));
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(5));
      expect(stdout.written.at(-1)).toBe(eraseLines(5));
    } finally {
      restore();
    }
  });

  // 【補足】引き継ぎ中は Static 追記の後に来たライブフレームが 8 行未満でもモデルを置き換える（6 行 × 2 = 12）。
  it('the live frame replaces a static append even below MIN_FRAME_LINES', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10)); // arms the handoff （引き継ぎ待ち状態にする）
      stdout.write(frame(60, 25)); // static append models first （Static 追記がまずモデルになる）
      stdout.write(frame(30, 6)); // <8-row live frame still wins （8 行未満のライブフレームでも勝つ）
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(6));
      expect(stdout.written.at(-1)).toBe(eraseLines(12));
    } finally {
      restore();
    }
  });

  // 【補足】消去の前に付く「最下部へ戻る」カーソル下移動（ESC[2B）も、増えた行数（10）分だけ足して ESC[12B に直す。
  it('adjusts the return-to-bottom prefix when amplifying', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      // The prefix cursorDown was computed pre-reflow; the screen grew by
      // delta = target - count rows, so the amplified write must advance the
      // cursor by count+delta or the erase window shifts into scrollback.
      // プレフィックスのカーソル下移動はリフロー前に計算されたもの。画面は delta = 目標 - 元の行数 だけ
      // 行が増えたので、増幅後の書き込みではカーソルを (元の移動量 + delta) 進めないと、
      // 消去範囲がスクロールバックにずれ込む。
      const prefix = '\x1b[?25l\x1b[2B\x1b[0G';
      stdout.write(prefix + eraseLines(10));
      expect(stdout.written.at(-1)).toBe(
        '\x1b[?25l\x1b[12B\x1b[0G' + eraseLines(20),
      );
    } finally {
      restore();
    }
  });

  // 【補足】プレフィックス付きの描画でも消去シーケンスとして認識され、続くフレームでモデルが更新されることを確認。
  it('return-prefixed renders still match and re-model', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      const prefix = '\x1b[?25l\x1b[2B\x1b[0G';
      stdout.write(prefix + eraseLines(10) + frame(30, 20));
      stdout.columns = 15;
      stdout.emit('resize');
      stdout.write(eraseLines(20));
      expect(stdout.written.at(-1)).toBe(eraseLines(40));
    } finally {
      restore();
    }
  });

  // 【補足】再描画を挟まずに 2 回縮小しても、最後に実際に描かれたフレーム基準で正しく計算される。
  it('consecutive shrinks without a redraw between them stay exact', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 50;
      stdout.emit('resize');
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】拡大してもモデルは保持され、その後の縮小で再び増幅される。
  it('the model survives a grow and re-amplifies the next shrink', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.columns = 120;
      stdout.emit('resize');
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
    } finally {
      restore();
    }
  });

  // 【補足】増幅は縮小 1 回につき 1 度だけ。2 回目の消去はそのまま通す（消し過ぎてスクロールバックを食わないため）。
  it('amplification is one-shot per shrink', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(20));
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(eraseLines(10));
    } finally {
      restore();
    }
  });

  // 【補足】VP モードでは、フレームを伴わない消去だけの書き込みも期間内なら全消去に置き換える。
  it('VP replaces erase-only post-shrink clears inside the window', () => {
    vi.useFakeTimers();
    try {
      const stdout = new FakeStdout();
      const { restore } = installTerminalResizeReflow(
        stdout as unknown as NodeJS.WriteStream,
        { virtualViewport: true },
      );
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10));
      expect(stdout.written.at(-1)).toBe(`${ESC}2J${ESC}H`);
      restore();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】元の消去行数が計算上の目標より多い場合は減らさない（増幅のみで、縮めることはしない）。
  it('never clamps an erase that already exceeds the target', () => {
    const stdout = new FakeStdout();
    const { restore } = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(5, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(12));
      expect(stdout.written.at(-1)).toBe(eraseLines(12));
    } finally {
      restore();
    }
  });

  // 【補足】本番と同じく再描画最適化器の外側に重ねても、増幅後（20 行 → 上移動 19 回 = ESC[19A）が最適化器で圧縮されることを確認。
  it('amplifies end-to-end when stacked inside the redraw optimizer', () => {
    const stdout = new FakeStdout();
    // Production install order: optimizer innermost, reflow outermost.
    // 本番でのインストール順: 最適化器が最も内側、リフローが最も外側。
    const optimizer = installTerminalRedrawOptimizer(
      stdout as unknown as NodeJS.WriteStream,
    );
    const reflow = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    try {
      stdout.write(eraseLines(10) + frame(60, 10));
      stdout.columns = 30;
      stdout.emit('resize');
      stdout.write(eraseLines(10) + frame(30, 20));
      // Reflow amplified to 20 before the optimizer compressed the prefix.
      // 最適化器がプレフィックスを圧縮する前に、リフローが 20 行へ増幅している。
      expect(stdout.written.at(-1)).toContain(`${ESC}19A`);
      expect(stdout.written.at(-1)).toContain(frame(30, 20));
    } finally {
      reflow.restore();
      optimizer();
    }
  });

  // 【補足】3 つの write ラッパー（最適化器・同期出力・リフロー）は後入れ先出し（LIFO）の順で restore する必要がある。
  // 正しい順なら元の write に戻り、順序を誤るとラッパーが残ってしまうこと（の仕様）を固定する。
  it('wrapper restores unwind in LIFO order only', () => {
    const stdout = new FakeStdout();
    const original = stdout.write;
    const optimizer = installTerminalRedrawOptimizer(
      stdout as unknown as NodeJS.WriteStream,
    );
    // Force the sync wrapper on regardless of the host terminal's
    // TERM_PROGRAM so the LIFO contract is tested identically in CI.
    // ホスト端末の TERM_PROGRAM に関係なく同期出力ラッパーを強制的に有効にし、CI でも同じ条件で LIFO の約束を検証する。
    const sync = installSynchronizedOutput(
      stdout as unknown as NodeJS.WriteStream,
      { QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT: '1' },
    );
    const reflow = installTerminalResizeReflow(
      stdout as unknown as NodeJS.WriteStream,
    );
    reflow.restore();
    sync();
    optimizer();
    expect(stdout.write).toBe(original);

    // Out-of-order restore leaks wrappers silently (identity guards no-op).
    // 順序を誤った restore は、ラッパーを黙って残してしまう（同一性チェックのガードで何もしなくなるため）。
    const stdout2 = new FakeStdout();
    const original2 = stdout2.write;
    const optimizer2 = installTerminalRedrawOptimizer(
      stdout2 as unknown as NodeJS.WriteStream,
    );
    const sync2 = installSynchronizedOutput(
      stdout2 as unknown as NodeJS.WriteStream,
      { QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT: '1' },
    );
    const reflow2 = installTerminalResizeReflow(
      stdout2 as unknown as NodeJS.WriteStream,
    );
    sync2(); // wrong order: middle layer restored before the outer one （誤った順序: 外側より先に中間層を戻す）
    reflow2.restore(); // re-installs syncWrapper as "original" （syncWrapper を「元の write」として再設定してしまう）
    optimizer2();
    expect(stdout2.write).not.toBe(original2);
  });
});

// 【補足】buildWakeRepaint(deps) は、プロセス再開（SIGCONT など）時に呼ぶ再描画関数を組み立てる。
// 依存関数をすべて vi.fn() で渡し、モードごとにどれが呼ばれるかだけを検証する。
describe('buildWakeRepaint', () => {
  const deps = () => ({
    isVP: true,
    repaintViewport: vi.fn(),
    refreshStatic: vi.fn(),
    remountStaticHistory: vi.fn(),
  });

  it('VP with prop: calls it and bumps the static remount key', () => {
    const d = deps();
    buildWakeRepaint(d)();
    expect(d.repaintViewport).toHaveBeenCalledTimes(1);
    expect(d.remountStaticHistory).toHaveBeenCalledTimes(1);
    expect(d.refreshStatic).not.toHaveBeenCalled();
  });

  it('VP without prop (legacy hatch): write-free, bump only', () => {
    const d = deps();
    buildWakeRepaint({ ...d, repaintViewport: undefined })();
    // A bare viewport clear would blank the screen (Ink writes zero bytes
    // for unchanged output); pre-PR behavior was stale-but-visible.
    // ビューポートを消すだけだと画面が真っ白になる（Ink は変化のない出力には 0 バイトしか書かない）。
    // PR 以前の挙動は「古いが見える」だった。
    expect(d.remountStaticHistory).toHaveBeenCalledTimes(1);
    expect(d.refreshStatic).not.toHaveBeenCalled();
  });

  it('static mode: uses refreshStatic (which clears and bumps)', () => {
    const d = deps();
    buildWakeRepaint({ ...d, isVP: false })();
    expect(d.refreshStatic).toHaveBeenCalledTimes(1);
    expect(d.repaintViewport).not.toHaveBeenCalled();
    expect(d.remountStaticHistory).not.toHaveBeenCalled();
  });
});
