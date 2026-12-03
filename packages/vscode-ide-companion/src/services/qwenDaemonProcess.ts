/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';

// 【補足】このファイルの役割: VS Code 拡張から `qwen serve`（Qwen Code の HTTP デーモン）を
// 子プロセスとして起動・管理する。デーモンは 127.0.0.1 のランダムポートで待ち受け、
// 拡張はその URL とランダム生成したトークンで HTTP 接続する（接続側は daemonIdeConnection.ts など）。
// 主な呼び出し元: webview/providers/WebViewProvider.ts の getDaemonProcess()（拡張全体で 1 インスタンスを共有）。
// 重要な性質:
// - デーモンは起動時に 1 つのワークスペースに固定される。別のワークスペースで start() されたら作り直す
// - 同時に start() されても起動処理は 1 回だけ（startup Promise を共有）
// - 起動完了後にデーモンが落ちたら exit リスナーへ通知し、次回 start() で再起動できるようにする

// 【補足】起動済みデーモンへの接続情報。baseUrl は "http://127.0.0.1:<port>"、token は認証用の共有秘密。
export interface QwenDaemonRuntime {
  baseUrl: string;
  token: string;
}

// 【補足】リスナー登録の解除用ハンドル（VS Code の Disposable と同じ考え方）。dispose() で登録を外す。
export interface QwenDaemonListenerHandle {
  dispose(): void;
}

// 【補足】デーモンが待ち受け URL を出力するまで待つ上限（30 秒）。超えたら起動失敗として扱う。
const STARTUP_TIMEOUT_MS = 30_000;
// 【補足】`qwen serve` が標準出力に書く「qwen serve listening on http://...」から URL を取り出す正規表現。
// --port 0（OS に空きポートを選ばせる）で起動するため、実際のポートはこの出力からしか分からない。
const LISTENING_URL = /qwen serve listening on (http:\/\/[^\s]+)/;

export class QwenDaemonProcess {
  // 【補足】起動中/起動済みの子プロセス。null なら存在しない。
  private child: ChildProcess | null = null;
  // 【補足】起動が完了したデーモンの接続情報。起動完了前や停止後は null。
  private runtime: QwenDaemonRuntime | null = null;
  // 【補足】起動処理中の Promise。起動中に再度 start() が呼ばれたら、これを返して二重起動を防ぐ。
  private startup: Promise<QwenDaemonRuntime> | null = null;
  /** Workspace the live daemon was bound to via `serve --workspace`. （`serve --workspace` で稼働中のデーモンを紐付けたワークスペース） */
  private boundWorkspaceCwd: string | null = null;
  /** Notified when the live daemon exits after a successful start. （起動に成功した後でデーモンが終了したときに通知されるリスナー） */
  private exitListeners = new Set<() => void>();
  /**
   * Notified when the live daemon is replaced by a workspace switch, so
   * hosts still bound to the old runtime can surface the failure instead of
   * hanging against a dead port.
   *
   * 日本語
   * ワークスペースの切り替えで稼働中のデーモンが置き換えられたときに通知されるリスナー。
   * 古いデーモンに接続したままのホスト（チャット画面など）が、終了したポートに対して応答待ちで固まるのではなく、
   * エラーとしてユーザーに表示できるようにするため。
   */
  private supersededListeners = new Set<() => void>();

  // 【補足】デーモンの異常終了（起動成功後）を知りたい側が登録する。戻り値の dispose() で解除する。
  addExitListener(listener: () => void): QwenDaemonListenerHandle {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  // 【補足】ワークスペース切り替えによるデーモン置き換えを知りたい側が登録する。
  addSupersededListener(listener: () => void): QwenDaemonListenerHandle {
    this.supersededListeners.add(listener);
    return { dispose: () => this.supersededListeners.delete(listener) };
  }

  // 【補足】デーモンを起動（または起動済みのものを再利用）し、接続情報を返す。
  // cliEntryPath: CLI のエントリースクリプト（拡張に同梱された cli.js 等）のパス
  // workspaceCwd: デーモンを紐付けるワークスペースのルートディレクトリ
  // 判定の順序:
  // 1. 別のワークスペースに紐付いたデーモンがあれば破棄し、superseded リスナーに通知
  // 2. 同じワークスペースで生きているデーモンがあれば、その runtime をそのまま返す
  // 3. 起動処理中ならその Promise を返す（二重起動防止）
  // 4. それ以外は新しく子プロセスを起動する
  start(
    cliEntryPath: string,
    workspaceCwd: string,
  ): Promise<QwenDaemonRuntime> {
    // A daemon is bound to one workspace at spawn. Reusing it for a different
    // root — which a multi-root window hits as soon as a second chat opens
    // against another folder — would silently scope every session, history
    // page, and prompt to the first root instead.
    //
    // 日本語
    // デーモンは起動時に 1 つのワークスペースに紐付けられる。別のルートで使い回すと
    // （マルチルートのウィンドウで別フォルダ向けに 2 つ目のチャットを開いた時点で起きる）、
    // すべてのセッション・履歴ページ・プロンプトが、気付かないうちに最初のルートを対象にしてしまう。
    // 【補足】`[...this.supersededListeners]` で配列にコピーしてから呼ぶのは、リスナー内で
    // 自身を解除（Set を変更）されても反復が壊れないようにするため。
    if (
      this.boundWorkspaceCwd !== null &&
      this.boundWorkspaceCwd !== workspaceCwd
    ) {
      this.dispose();
      for (const listener of [...this.supersededListeners]) listener();
    }
    if (
      this.runtime &&
      this.child &&
      this.child.exitCode === null &&
      this.boundWorkspaceCwd === workspaceCwd
    ) {
      return Promise.resolve(this.runtime);
    }
    if (this.startup) return this.startup;
    this.boundWorkspaceCwd = workspaceCwd;

    // 【補足】認証トークンを 32 バイトの乱数（16 進 64 文字）で毎回生成する。環境変数 QWEN_SERVER_TOKEN で
    // デーモンに渡し、--require-auth により同じトークンを持つクライアントだけが接続できる。
    // 127.0.0.1 限定でも、同じマシンの他プロセスやブラウザからの不正アクセスを防ぐ目的がある。
    const token = randomBytes(32).toString('hex');
    // 【補足】new Promise((resolve, reject) => ...) はコールバック型の処理を Promise に変換する定番の書き方。
    // 子プロセスの出力やイベントを見て、成功なら resolve、失敗なら reject を（finish 経由で一度だけ）呼ぶ。
    this.startup = new Promise<QwenDaemonRuntime>((resolve, reject) => {
      // 【補足】起動コマンドの意味:
      // - process.execPath: VS Code（Electron）自身の実行ファイル。ELECTRON_RUN_AS_NODE=1 で Node.js として動かす
      // - serve --hostname 127.0.0.1 --port 0: ローカルのみ・空きポートで HTTP サーバーを起動
      // - --workspace: 対象ワークスペースを固定 / --no-web: Web UI を無効化
      // - --require-auth: トークン認証を必須にする / --allow-origin '*': Webview など任意オリジンからの CORS を許可
      // - QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE: 【推測】CLI がさらに子プロセスを起動するとき、
      //   ELECTRON_RUN_AS_NODE を引き継がないよう消させるためのフラグ
      // - stdio: 標準入力は使わず、標準出力/エラーはパイプで受け取る（URL 検出とエラー表示用）
      const child = spawn(
        process.execPath,
        [
          cliEntryPath,
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          '0',
          '--workspace',
          workspaceCwd,
          '--no-web',
          '--require-auth',
          '--allow-origin',
          '*',
        ],
        {
          cwd: workspaceCwd,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE: '1',
            QWEN_SERVER_TOKEN: token,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      this.child = child;

      // 【補足】settled: 起動の成否が確定したか（finish が一度呼ばれたか）。二重確定を防ぐ。
      // output: 起動中の標準出力/エラーを溜めたもの。URL の検出と、失敗時のエラーメッセージ（末尾 500 文字）に使う。
      let settled = false;
      let output = '';
      // 【補足】データはチャンク単位で届き、1 行が分割されることもあるため、溜めた output 全体に対して正規表現を当てる。
      const onStdout = (chunk: Buffer) => {
        output += chunk.toString();
        const match = LISTENING_URL.exec(output);
        if (match?.[1]) finish(undefined, match[1]);
      };
      const onStderr = (chunk: Buffer) => {
        output += chunk.toString();
      };
      // 【補足】起動の成否を確定させる共通処理。成功（baseUrl あり）・失敗（error あり）・タイムアウト・
      // 起動前の終了のいずれからも呼ばれるが、settled フラグで最初の 1 回だけ有効にする。
      // `timeout` はこの関数より後で宣言されているが、finish が呼ばれるのは宣言後なので問題ない。
      const finish = (error?: Error, baseUrl?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        // The daemon lives for the whole IDE session and logs continuously;
        // once startup settles, the stdio handlers must stop retaining every
        // byte it writes.
        //
        // 日本語
        // デーモンは IDE セッションの間ずっと動き続け、ログを出し続ける。
        // 起動が確定したら、標準入出力のハンドラーが書き出された全バイトを保持し続けないよう外す必要がある
        // （外さないと output が際限なく大きくなりメモリリークになる）。
        child.stdout?.removeListener('data', onStdout);
        child.stderr?.removeListener('data', onStderr);
        // `dispose()` clears the shared fields, so an attempt that was already
        // replaced (a workspace switch kills the old child while it is still
        // starting) must not run it — that would tear down its successor.
        //
        // 日本語
        // `dispose()` は共有フィールドをクリアする。そのため、既に置き換えられた起動試行
        // （ワークスペース切り替えで、まだ起動中の古い子プロセスが kill された場合）がそれを呼んではいけない。
        // 呼ぶと後継の新しいデーモンまで破棄してしまう。
        // 【補足】this.child が自分の child と違えば「自分は置き換えられた」と判断し、自分だけ kill して reject する。
        if (this.child !== child) {
          child.kill();
          reject(
            error ?? new Error('Qwen daemon was superseded during startup'),
          );
          return;
        }
        this.startup = null;
        if (error || !baseUrl) {
          this.dispose();
          reject(error ?? new Error('Qwen daemon did not report its URL'));
          return;
        }
        this.runtime = { baseUrl, token };
        resolve(this.runtime);
      };

      // 【補足】一定時間内に URL が出力されなければタイムアウトとして失敗させる。
      const timeout = setTimeout(
        () =>
          finish(
            new Error(
              `Timed out starting Qwen daemon${output ? `: ${output.slice(-500)}` : ''}`,
            ),
          ),
        STARTUP_TIMEOUT_MS,
      );

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      // 【補足】'error' は起動自体の失敗（実行ファイルが見つからない等）、'exit' はプロセスの終了。
      // once は一度だけ発火するリスナー登録。
      child.once('error', (error) => finish(error));
      child.once('exit', (code, signal) => {
        if (settled) {
          // Died after a successful start. Retract the runtime so the next
          // start() respawns instead of handing out a dead base URL, and
          // report the exit — but only while this child is still the live
          // one. A superseded child (a workspace switch kills it) and a
          // dispose() kill both still fire exit; reporting those would show
          // a crash banner for a healthy replacement daemon or a panel that
          // is tearing down on purpose.
          //
          // 日本語
          // 起動に成功した後で終了した。runtime を取り消して、次の start() が終了済みのベース URL を
          // 渡すのではなく再起動するようにし、終了を通知する。ただし、この子プロセスがまだ現役の場合に限る。
          // 置き換えられた子プロセス（ワークスペース切り替えで kill される）や dispose() による kill でも
          // exit は発火するが、それらを通知すると、正常な後継デーモンや意図的に閉じようとしているパネルに
          // クラッシュのバナーを表示してしまう。
          if (this.child === child) {
            this.child = null;
            this.runtime = null;
            this.boundWorkspaceCwd = null;
            for (const listener of [...this.exitListeners]) listener();
          }
          return;
        }
        // 【補足】URL を出力する前に終了した = 起動失敗。終了コード・シグナルと出力の末尾をエラーに含める。
        finish(
          new Error(
            `Qwen daemon exited before startup (code=${String(code)}, signal=${String(signal)})${output ? `: ${output.slice(-500)}` : ''}`,
          ),
        );
      });
    });
    return this.startup;
  }

  // 【補足】デーモンを停止し、状態をすべて初期化する。拡張機能の終了時やワークスペース切り替え時に呼ばれる。
  // exit イベントは発火するが、this.child を先に null にしているので exit リスナーへは通知されない。
  dispose(): void {
    this.child?.kill();
    this.child = null;
    this.runtime = null;
    this.startup = null;
    this.boundWorkspaceCwd = null;
  }
}
