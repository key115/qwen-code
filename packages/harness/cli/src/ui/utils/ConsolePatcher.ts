/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable no-console */

// 【補足】このファイルの役割: グローバルな console.log / warn / error / debug / info を一時的に差し替え（モンキーパッチ）、
// 出力を Ink の画面に横取りする。Ink が端末全体を描画している最中に console.log が直接 stdout に書くと
// 画面が崩れるため、出力を onNewMessage コールバック経由で UI のデバッグコンソール欄に流す（または stderr に逃がす）。
// 主な利用元: interactiveCli.tsx（対話モード起動時）、startup/rootCommandHandler.ts。
// 終了時には cleanup() で元の console メソッドに戻す。
import util from 'node:util';
import type { ConsoleMessageItem } from '../types.js';

// 【補足】onNewMessage: 横取りした出力を UI に渡すコールバック（id は受け取り側で採番）。
// debugMode: true なら console.debug も表示する。stderr: true なら UI に渡さず標準エラー出力へ書く。
// interactive: false（非対話モード）なら log/info を基本的に捨てる。
interface ConsolePatcherParams {
  onNewMessage?: (message: Omit<ConsoleMessageItem, 'id'>) => void;
  debugMode: boolean;
  stderr?: boolean;
  interactive?: boolean;
}

export class ConsolePatcher {
  // 【補足】差し替える前の元のメソッドを保存しておき、cleanup() で戻したり stderr 出力に使ったりする。
  private originalConsoleLog = console.log;
  private originalConsoleWarn = console.warn;
  private originalConsoleError = console.error;
  private originalConsoleDebug = console.debug;
  private originalConsoleInfo = console.info;

  private params: ConsolePatcherParams;

  constructor(params: ConsolePatcherParams) {
    this.params = params;
  }

  patch() {
    console.log = this.patchConsoleMethod('log');
    console.warn = this.patchConsoleMethod('warn');
    console.error = this.patchConsoleMethod('error');
    console.debug = this.patchConsoleMethod('debug');
    console.info = this.patchConsoleMethod('info');
  }

  // 【補足】cleanup はメソッドではなくアロー関数のプロパティとして定義されている。
  // こうすると this が常にこのインスタンスに固定されるので、`process.on('exit', patcher.cleanup)` のように
  // 関数だけを渡しても正しく動く（Java のメソッド参照と違い、JS の通常メソッドは渡すと this を失う）。
  cleanup = () => {
    console.log = this.originalConsoleLog;
    console.warn = this.originalConsoleWarn;
    console.error = this.originalConsoleError;
    console.debug = this.originalConsoleDebug;
    console.info = this.originalConsoleInfo;
  };

  // 【補足】util.format は console.log と同じ書式で複数の引数を 1 つの文字列にまとめる（'%s' の置換やオブジェクトの整形など）。
  private formatArgs = (args: unknown[]): string => util.format(...args);

  // 【補足】種類（'log' など）を受け取り、「その種類用の置き換え関数」を返す関数（カリー化された高階関数）。
  // 返された関数が実際に console.xxx として呼ばれる。
  private patchConsoleMethod =
    (type: 'log' | 'warn' | 'error' | 'debug' | 'info') =>
    (...args: unknown[]) => {
      const content = this.formatArgs(args);

      // When it is non interactive mode, do not show info logging unless
      // it is debug mode. default to true if it is undefined.
      // 非対話モードでは、デバッグモードのときだけ情報ログを表示する。
      // 対話モードの指定が undefined なら既定で true とする。
      if (this.params.interactive === false) {
        if ((type === 'info' || type === 'log') && !this.params.debugMode) {
          return;
        }
      }
      // When it is in the debug mode, redirect console output to stderr
      // depending on if it is stderr only mode.
      // デバッグモードでは、標準エラー出力のみを使用する設定に従ってコンソール出力を標準エラー出力に振り向ける。
      if (type !== 'debug' || this.params.debugMode) {
        if (this.params.stderr) {
          this.originalConsoleError(content);
        } else {
          this.params.onNewMessage?.({
            type,
            content,
            count: 1,
          });
        }
      }
    };
}
