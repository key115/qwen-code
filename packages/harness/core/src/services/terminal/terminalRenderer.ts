/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PTY から来た生の出力（カーソル移動・色などの ANSI エスケープを含む）を、
// 画面を持たない仮想端末エミュレータ（@xterm/headless）に流し込み、「今ターミナル画面に何が
// 見えているか」をプレーンテキストとして取り出す。vim や top のような全画面アプリでも、
// モデルが人間と同じ画面内容を読めるようにするための仕組み。
// 呼び出し元: packages/harness/core/src/services/pty/ptySessionService.ts
// （出力ごとに write()、画面取得時に snapshot()、端末サイズ変更時に resize()、終了時に dispose()）。

import xtermHeadless from '@xterm/headless';
import type { Terminal as XtermTerminal } from '@xterm/headless';

// 【補足】@xterm/headless は CommonJS パッケージのため、ESM からは default import して
// Terminal クラスを取り出している。`typeof import('...')` はそのモジュールの型を参照する書き方。
const { Terminal } = xtermHeadless as typeof import('@xterm/headless');

// 【補足】画面のスナップショット。screen は画面の各行を改行で連結したテキスト、cursor はカーソル位置、
// bufferType は通常画面（normal）か、全画面アプリが使う代替画面（alternate）か。
export interface TerminalScreenSnapshot {
  screen: string;
  cursor: {
    x: number;
    y: number;
  };
  bufferType: 'normal' | 'alternate';
}

// 【補足】仮想端末のラッパー。xterm の write() は非同期に処理されるため、書き込みを Promise の
// チェーン（renderQueue）に直列につなぎ、flush() でその完了を待てるようにしている。
// これにより「書き込んだ内容がまだ画面に反映されていないのにスナップショットを取る」ことを防ぐ。
export class TerminalRenderer {
  private readonly terminal: XtermTerminal;
  private renderQueue: Promise<void> = Promise.resolve();
  private rows: number;

  // 【補足】cols×rows の仮想端末を作る。スクロールバック（画面外に流れた履歴）は 10000 行。
  constructor(cols: number, rows: number) {
    this.rows = rows;
    this.terminal = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 10000,
    });
  }

  // 【補足】データを書き込みキューに追加する（即座には反映されない。完了を待つには flush()）。
  write(data: string): void {
    this.renderQueue = this.renderQueue.then(
      () =>
        new Promise<void>((resolve) => {
          this.terminal.write(data, resolve);
        }),
    );
  }

  async flush(): Promise<void> {
    await this.renderQueue;
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.flush();
    this.terminal.resize(cols, rows);
    this.rows = rows;
  }

  // 【補足】現在の画面内容を取得する。
  //  1. 保留中の書き込みをすべて反映（flush）
  //  2. バッファの最後の rows 行（＝現在見えている画面）をテキスト化
  //     （translateToString(true) は行末の空白を削る指定）
  //  3. 末尾の空行を取り除き、maxLines > 0 なら最後の maxLines 行に絞る
  async snapshot(maxLines = 80): Promise<TerminalScreenSnapshot> {
    await this.flush();
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    const start = Math.max(0, buffer.length - this.rows);

    for (let i = start; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      lines.push(line?.translateToString(true) ?? '');
    }

    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    const visibleLines =
      maxLines > 0 ? lines.slice(-maxLines) : lines;

    return {
      screen: visibleLines.join('\n'),
      cursor: {
        x: buffer.cursorX,
        y: buffer.cursorY,
      },
      bufferType: buffer.type,
    };
  }

  dispose(): void {
    this.terminal.dispose();
  }
}
