/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink インスタンス（ink.tsx の Ink クラス）を作成・取得して React ツリーを描画する
// 低レベルの入口 API を定義する。
// - renderSync(): 同期的にマウントして Instance を返す。render.ts の render()（GMN 互換アダプター）と
//   ui/utils/staticRender.tsx から呼ばれる。
// - wrappedRender()（default エクスポート）/ createRoot(): マイクロタスク 1 つ分遅らせてから作る非同期版。
//   createRoot は index.ts から公開されるが、現時点の UI コードからの直接利用は見当たらない。
// - instances.ts の Map<stdout, Ink> で「同じ stdout には同じ Ink インスタンス」を保証する（シングルトン管理）。

import type { ReactNode } from 'react';
import { logForDebugging } from './stubs/debug.js';
import { Stream } from 'stream';
import type { FrameEvent } from './frame.js';
import Ink, { type Options as InkOptions } from './ink.js';
import instances from './instances.js';

export type RenderOptions = {
  /**
   * Output stream where app will be rendered.
   *
   * @default process.stdout
   */
  // アプリを描画する出力ストリーム。
  // 既定は process.stdout。
  stdout?: NodeJS.WriteStream;
  /**
   * Input stream where app will listen for input.
   *
   * @default process.stdin
   */
  // アプリが入力を受け取るストリーム。
  // 既定は process.stdin。
  stdin?: NodeJS.ReadStream;
  /**
   * Error stream.
   * @default process.stderr
   */
  // エラーストリーム。
  stderr?: NodeJS.WriteStream;
  /**
   * Configure whether Ink should listen to Ctrl+C keyboard input and exit the app. This is needed in case `process.stdin` is in raw mode, because then Ctrl+C is ignored by default and process is expected to handle it manually.
   *
   * @default true
   */
  // Ink が Ctrl+C を受け取ってアプリを終了するかを設定する。
  // process.stdin が raw モードの場合は Ctrl+C が既定で無視され、プロセス側で処理する必要がある。
  // 既定は true。
  exitOnCtrlC?: boolean;

  /**
   * Patch console methods to ensure console output doesn't mix with Ink output.
   *
   * @default true
   */
  // コンソール出力と Ink の描画が混ざらないよう console のメソッドを差し替える。
  // 既定は true。
  patchConsole?: boolean;

  /**
   * Called after each frame render with timing and flicker information.
   */
  // 各フレームの描画後、計測時間とちらつきの情報を渡して呼ぶ。
  onFrame?: (event: FrameEvent) => void;
};

// 【補足】`Ink['render']` はインデックスアクセス型で、「Ink クラスの render メソッドの型」をそのまま取り出す。
// メソッドのシグネチャを二重に書かずに済む（Java には直接対応する構文がない）。
export type Instance = {
  /**
   * Replace previous root node with a new one or update props of the current root node.
   */
  // 以前のルートノードを新しいノードに置き換えるか、現在のルートノードのプロパティを更新する。
  rerender: Ink['render'];
  /**
   * Manually unmount the whole Ink app.
   */
  // Ink アプリ全体を明示的にアンマウントする。
  unmount: Ink['unmount'];
  /**
   * Returns a promise, which resolves when app is unmounted.
   */
  // アプリのアンマウントが完了すると解決する Promise を返す。
  waitUntilExit: Ink['waitUntilExit'];
  cleanup: () => void;
};

/**
 * A managed Ink root, similar to react-dom's createRoot API.
 * Separates instance creation from rendering so the same root
 * can be reused for multiple sequential screens.
 */
// react-dom の createRoot に似た管理用の Ink ルート。
// インスタンス作成と描画を分けることで、順に表示する複数の画面で同じルートを再利用できる。
export type Root = {
  render: (node: ReactNode) => void;
  unmount: () => void;
  waitUntilExit: () => Promise<void>;
};

/**
 * Mount a component and render the output.
 */
// コンポーネントをマウントして出力を描画する。
export const renderSync = (
  node: ReactNode,
  options?: NodeJS.WriteStream | RenderOptions,
): Instance => {
  // 【補足】既定値を先に並べ、`...opts`（スプレッド構文）で利用側の指定を後から上書きする。
  // 注意: opts に `stdout: undefined` のように明示的な undefined があると既定値も undefined で上書きされる。
  const opts = getOptions(options);
  const inkOptions: InkOptions = {
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    exitOnCtrlC: true,
    patchConsole: true,
    ...opts,
  };

  const instance: Ink = getInstance(
    inkOptions.stdout,
    () => new Ink(inkOptions),
  );

  // If the caller provided a custom stdout (e.g. a Proxy from createWorkingStdio),
  // also register the instance under process.stdout so that components like
  // <AlternateScreen> which look up `instances.get(process.stdout)` can find it.
  // This must happen BEFORE instance.render() because useInsertionEffect runs
  // synchronously during the first render pass.
  // createWorkingStdio で作った Proxy などの独自の stdout が渡された場合も、インスタンスを process.stdout のキーで登録する。
  // AlternateScreen などが instances.get(process.stdout) で見つけられるようにするため。
  // 最初の描画で useInsertionEffect が同期実行されるので、instance.render() より前に登録する。
  if (inkOptions.stdout !== process.stdout && !instances.has(process.stdout)) {
    instances.set(process.stdout, instance);
  }

  instance.render(node);

  // 【補足】Ink のメソッドを関数として直接渡している（rerender / waitUntilExit）。JavaScript では通常
  // メソッドを取り出すと this が外れるが、ink.tsx のコンストラクターが autoBind(this) で全メソッドを
  // インスタンスに束縛済みなので、このまま呼んでも正しく動く。
  return {
    rerender: instance.render,
    unmount() {
      instance.unmount();
    },
    waitUntilExit: instance.waitUntilExit,
    cleanup: () => instances.delete(inkOptions.stdout),
  };
};

const wrappedRender = async (
  node: ReactNode,
  options?: NodeJS.WriteStream | RenderOptions,
): Promise<Instance> => {
  // Preserve the microtask boundary that `await loadYoga()` used to provide.
  // Without it, the first render fires synchronously before async startup work
  // (e.g. useReplBridge notification state) settles, and the subsequent Static
  // write overwrites scrollback instead of appending below the logo.
  // 以前 await loadYoga() が設けていたマイクロタスクの区切りを保つ。
  // これがないと useReplBridge の通知状態などの非同期の起動処理が落ち着く前に最初の描画が同期実行され、後続の Static の書き込みがロゴの下に追記されずスクロール履歴を上書きする。
  await Promise.resolve();
  const instance = renderSync(node, options);
  logForDebugging(
    `[render] first ink render: ${Math.round(process.uptime() * 1000)}ms since process start`,
  );
  return instance;
};

export default wrappedRender;

/**
 * Create an Ink root without rendering anything yet.
 * Like react-dom's createRoot — call root.render() to mount a tree.
 */
// まだ何も描画せずに Ink ルートを作る。
// react-dom の createRoot と同様、root.render() でツリーをマウントする。
export async function createRoot({
  stdout = process.stdout,
  stdin = process.stdin,
  stderr = process.stderr,
  exitOnCtrlC = true,
  patchConsole = true,
  onFrame,
}: RenderOptions = {}): Promise<Root> {
  // See wrappedRender — preserve microtask boundary from the old WASM await.
  // wrappedRender と同様、以前 WASM の読み込みを待つ await が設けていたマイクロタスクの区切りを残す。
  await Promise.resolve();
  const instance = new Ink({
    stdout,
    stdin,
    stderr,
    exitOnCtrlC,
    patchConsole,
    onFrame,
  });

  // Register in the instances map so that code that looks up the Ink
  // instance by stdout (e.g. external editor pause/resume) can find it.
  // 外部エディター利用時の一時停止・再開など、stdout から Ink インスタンスを検索する処理が見つけられるよう instances に登録する。
  instances.set(stdout, instance);

  return {
    render: (node) => instance.render(node),
    unmount: () => instance.unmount(),
    waitUntilExit: () => instance.waitUntilExit(),
  };
}

// 【補足】第 2 引数の互換処理。npm 版 Ink は render(node, stdout) のようにストリームを直接渡す書き方も
// 受け付けるため、Stream のインスタンスなら { stdout, stdin } の形に変換する。
const getOptions = (
  stdout: NodeJS.WriteStream | RenderOptions | undefined = {},
): RenderOptions => {
  if (stdout instanceof Stream) {
    return {
      stdout,
      stdin: process.stdin,
    };
  }

  return stdout;
};

// 【補足】stdout をキーに既存インスタンスを探し、なければ createInstance() で作って登録する（遅延生成）。
// 同じ stdout に 2 回 render() しても Ink が 2 つ作られず、同じインスタンスで再描画される。
const getInstance = (
  stdout: NodeJS.WriteStream,
  createInstance: () => Ink,
): Ink => {
  let instance = instances.get(stdout);

  if (!instance) {
    instance = createInstance();
    instances.set(stdout, instance);
  }

  return instance;
};
