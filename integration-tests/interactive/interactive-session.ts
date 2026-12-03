/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * InteractiveSession — lightweight terminal session driver for interactive
 * integration tests.
 *
 * Architecture:
 *   node-pty (pseudo-terminal)
 *     ↓  raw ANSI byte stream
 *   @xterm/headless (pure Node.js terminal emulator)
 *     ↓  proper ANSI processing: cursor movement, line clearing, scrollback
 *   buffer.active.getLine()  →  rendered screen text
 *
 * No browser, no Playwright — runs entirely in Node.js.
 *
 * 日本語
 * InteractiveSession — 対話モード（interactive）の結合テスト用の、軽量なターミナルセッション操作クラス。
 *
 * 構成:
 *   node-pty（疑似ターミナル / pseudo-terminal）
 *     ↓  加工前の ANSI エスケープ付きバイト列
 *   @xterm/headless（Node.js だけで動くターミナルエミュレーター）
 *     ↓  カーソル移動・行消去・スクロールバックなどの ANSI 処理を正しく適用
 *   buffer.active.getLine()  →  画面に描画された状態のテキスト
 *
 * ブラウザも Playwright も使わず、Node.js だけで完結する。
 */

// 【補足】このファイルの役割:
// integration-tests/interactive/*.test.ts のほぼすべてが使う「CLI を本物の端末で動かす」ドライバー。
// 1. node-pty で dist/cli.js（npm run bundle で作られる成果物）を疑似端末上に起動する。
// 2. CLI が出力した ANSI 付きの文字列を xterm（ヘッドレス版）に流し込み、人間が見る画面を再現する。
// 3. テストは send()/pressKey() でキー入力し、waitFor()/waitForScreen()/screen() で表示を検査する。
// Ink（React ベースの TUI）は差分描画でカーソルを動かしながら上書きするため、生の出力文字列だけでは
// 「最終的に画面に何が見えているか」が分からない。そのためターミナルエミュレーターを挟んでいる。
// 関連: ../renderer-matrix.ts（Ink / OpenTUI のどちらのレンダラーで起動するか）、
// ../ready-prompt-budget.ts（起動待ちのタイムアウト値）。

import * as pty from '@lydell/node-pty';
import stripAnsi from 'strip-ansi';
// @xterm/headless is CJS — use default import + destructure
// @xterm/headless は CommonJS 形式のため、default import してから分割代入（destructure）で取り出す。
// 【補足】ESM から CJS モジュールを読むと named export が取れない場合があるので、この形にしている。
// 下の `type Terminal = InstanceType<typeof Terminal>` は「Terminal クラスのインスタンス型」を
// 同名の型として定義する TypeScript の書き方（Java と違い値と型の名前空間が別なので同名にできる）。
import xtermHeadless from '@xterm/headless';
import unicode11 from '@xterm/addon-unicode11';
const { Terminal } = xtermHeadless;
const { Unicode11Addon } = unicode11;
type Terminal = InstanceType<typeof Terminal>;
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  e2eRendererEnv,
  pickE2eRenderer,
  resolveE2eCliCommand,
} from '../renderer-matrix.js';
import { readyPromptBudgetMs } from '../ready-prompt-budget.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A field label only `/about` renders, spelled the same by both renderers. （`/about` の出力にだけ現れる項目名。Ink / OpenTUI どちらのレンダラーでも同じ表記） */
export const ABOUT_FIELD = 'Memory Usage';
// 【補足】スラッシュコマンドの読み込みが終わる前に /about を送ると、CLI はこのエラーを表示する。
const ABOUT_UNKNOWN = 'Unknown command: /about';

/**
 * Ink loads commands after the prompt appears; parallel CLI boots can keep
 * winning that race for several attempts. Retry only this read-only command
 * for up to 90 seconds so readiness does not invoke the workflow twice.
 * A missing transcript row still fails via waitForScreen rather than retrying.
 *
 * 日本語
 * Ink 版 CLI は、入力プロンプトが表示された「後」にスラッシュコマンドを読み込む。CLI を並列で多数起動していると、
 * 「コマンド読み込み完了前に入力が届く」競合（race）が何回も続くことがある。そこで、副作用のない読み取り専用
 * コマンドである /about に限って最大 90 秒まで再送し、準備完了を確認する（副作用のあるコマンドで再試行すると
 * 処理が 2 回走ってしまうため、/about だけを使う）。
 * 「Unknown command」も /about の結果も出ない場合は、再試行せず waitForScreen のタイムアウトで失敗させる。
 *
 * 【補足】テスト側は InteractiveSession.start() の直後にこれを呼び、「コマンドが使える状態」になってから
 * 本題のコマンド（/hooks や /context など）を送る。
 */
export async function sendAboutUntilRendered(
  session: InteractiveSession,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    await session.idle(500);
    await session.send('/about');
    const screen = await session.waitForScreen(
      (s) => s.includes(ABOUT_FIELD) || s.includes(ABOUT_UNKNOWN),
      `neither the /about row ("${ABOUT_FIELD}") nor "${ABOUT_UNKNOWN}" reached the screen`,
      20_000,
    );
    if (screen.includes(ABOUT_FIELD)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `the /about transcript row ("${ABOUT_FIELD}") never reached the screen: ` +
          `ink still reported "${ABOUT_UNKNOWN}" at the end of the retry window.\n` +
          `Screen (last 600):\n${screen.slice(-600)}`,
      );
    }
  }
}

// 【補足】start() に渡す起動オプション。`?` 付きのプロパティは省略可能（Java の Optional 引数に近い）。
export interface InteractiveSessionOptions {
  /** Terminal columns, default 100 （端末の列数。既定 100） */
  cols?: number;
  /** Terminal rows, default 40 （端末の行数。既定 40） */
  rows?: number;
  /** Working directory, default project root （作業ディレクトリ。既定はリポジトリのルート） */
  cwd?: string;
  /** Environment variables （子プロセスに渡す環境変数） */
  env?: NodeJS.ProcessEnv;
  /** Extra CLI arguments (e.g. ['--approval-mode', 'yolo']) （CLI に追加で渡す引数） */
  args?: string[];
  /** Spawn this instead of the built CLI bundle (drives stub processes in tests). （ビルド済み CLI の代わりに起動するコマンド。テストでスタブプロセスを動かすときに使う） */
  command?: { bin: string; args: string[] };
  /**
   * Replace inherited environment for deterministic, credential-free
   * fixtures. The two agent-loop switches are still forwarded from the parent
   * so the nightly loop legs reach the child; a test pins its own arm by
   * setting them in `env`, which overrides the forwarded values.
   *
   * 日本語
   * false にすると親プロセスの環境変数を引き継がず、認証情報を含まない再現性のある環境で起動する。
   * ただしエージェントループ切り替え用の 2 つの環境変数だけは親から転送するので、nightly の各ループ構成
   * （leg）は子プロセスまで届く。テストが特定の構成に固定したい場合は `env` で同じ変数を指定すれば上書きできる。
   */
  inheritEnv?: boolean;
  /** Preserve raw startup evidence when no session can be returned. （起動に失敗してセッションを返せないとき、生の起動ログを受け取るコールバック） */
  onStartupFailure?: (output: string) => void;
}

export class InteractiveSession {
  // 【補足】各フィールドの役割:
  // - ptyProcess: 疑似端末上で動いている CLI の子プロセス
  // - terminal: 画面状態を再現する xterm ヘッドレス端末
  // - rawOutput: CLI が出力した全バイト列（ANSI 付き）。waitFor()/idle() はこちらを見る
  // - pendingWrite: xterm への書き込み完了を順番に待つための Promise チェーン
  // - closed: close() 済みか。waitFor() のポーリングを止めるのに使う
  // - exited / exitStatus: 子プロセス終了の通知と終了コード
  private ptyProcess: pty.IPty;
  private terminal: Terminal;
  private rawOutput = '';
  private pendingWrite: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly exited: Promise<void>;
  private exitStatus: { exitCode: number; signal?: number } | undefined;

  // 【補足】コンストラクタは private。外部からは静的ファクトリ start() 経由でのみ生成する
  // （起動完了待ちという非同期処理をコンストラクタでは書けないため）。
  private constructor(ptyProcess: pty.IPty, terminal: Terminal) {
    this.ptyProcess = ptyProcess;
    this.terminal = terminal;
    this.exited = new Promise((resolve) => {
      ptyProcess.onExit((status) => {
        this.exitStatus = status;
        resolve();
      });
    });

    ptyProcess.onData((data) => {
      this.rawOutput += data;
      // Chain writes so flush() can await all pending data
      // 書き込みを Promise で数珠つなぎにし、flush() で未処理データをすべて待てるようにする。
      // 【補足】terminal.write() は非同期で、完了時にコールバックが呼ばれる。順序を保ったまま
      // 「最後の書き込みが画面バッファに反映された」時点を知るためにチェーンしている。
      this.pendingWrite = this.pendingWrite.then(
        () =>
          new Promise<void>((resolve) => {
            terminal.write(data, resolve);
          }),
      );
    });
  }

  /** Wait for all pending PTY data to be processed by xterm. （PTY から受け取った未処理データが xterm にすべて反映されるまで待つ） */
  private async flush(): Promise<void> {
    await this.pendingWrite;
  }

  /**
   * Start a new interactive session with the CLI.
   *
   * 日本語
   * CLI を対話モードで起動し、入力プロンプト（"Type your message"）が出るまで待ってからセッションを返す。
   *
   * 【補足】処理の流れ:
   * 1. 環境変数を組み立てる（inheritEnv、テスト指定の env、レンダラー固定用の変数の順に重ねる）。
   * 2. xterm ヘッドレス端末を作り、node-pty で CLI を起動する。
   * 3. 「プロンプト表示」と「起動中の異常終了」を Promise.race で競わせ、先に決まった方で成否を判定する。
   * 4. 失敗時は onStartupFailure にログを渡し、子プロセスを片付けてから元のエラーを投げ直す。
   *
   * @example
   * ```ts
   * const session = await InteractiveSession.start({
   *   env: { QWEN_CODE_DISABLE_CRON: '1' },
   *   args: ['--approval-mode', 'yolo'],
   * });
   * ```
   */
  static async start(
    options?: InteractiveSessionOptions,
  ): Promise<InteractiveSession> {
    const cols = options?.cols ?? 100;
    const rows = options?.rows ?? 40;
    const cwd = options?.cwd ?? join(__dirname, '..', '..');
    const args = options?.args ?? [];

    const baseEnv = options?.inheritEnv === false ? {} : { ...process.env };
    // 【補足】NO_COLOR があると色付き出力が無効になり、色を検査するテスト（viewportCells）が成り立たないため消す。
    delete baseEnv['NO_COLOR'];
    // The nightly loop arms export these two switches. Forward just them into
    // the isolated env so the shared-loop/kernel legs reach the suites that
    // keep the operator environment out (inheritEnv: false); a test's own
    // options.env still overrides them below.
    //
    // 日本語
    // nightly CI の各ループ構成（arm）はこの 2 つの切り替え用環境変数を export している。
    // 実行者の環境を持ち込まない（inheritEnv: false の）テストにも shared-loop / kernel 構成が届くよう、
    // この 2 つだけを隔離環境へ転送する。テスト自身の options.env があれば下で上書きされる。
    if (options?.inheritEnv === false) {
      for (const key of [
        'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
        'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
      ]) {
        if (process.env[key] !== undefined) baseEnv[key] = process.env[key];
      }
    }
    // The renderer matrix pins QWEN_TUI_RENDERER last so a test's own env
    // cannot silently switch the renderer mid-matrix.
    //
    // 日本語
    // レンダラーマトリクス（Ink / OpenTUI の切り替え）は QWEN_TUI_RENDERER を最後に固定する。
    // こうしておけば、テストが自分の env で知らないうちにレンダラーを切り替えてしまうことがない。
    // 【補足】オブジェクトのスプレッド構文 `...` は後に書いたものが優先される（右側が勝つ）。
    const env = {
      ...baseEnv,
      ...options?.env,
      ...e2eRendererEnv(pickE2eRenderer()),
    };

    const terminal = new Terminal({
      cols,
      rows,
      scrollback: 1000,
      allowProposedApi: true,
    });
    // 【補足】Unicode 11 の文字幅表を使うことで、日本語や絵文字などの全角文字の幅を CLI 側と揃える。
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = '11';

    // 【補足】既定では「node（または bun）で dist/cli.js を実行」する。options.command があればそれを起動する。
    const target = options?.command ?? {
      bin: resolveE2eCliCommand(pickE2eRenderer()),
      args: [join(__dirname, '..', '..', 'dist/cli.js'), ...args],
    };
    const ptyProcess = pty.spawn(target.bin, target.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: env as Record<string, string>,
    });

    const session = new InteractiveSession(ptyProcess, terminal);
    // A child that dies during startup fails fast with its exit code instead
    // of waiting the budget out; only a live-but-slow boot (#13552) pays the
    // full readyPromptBudgetMs window. The tail reuses waitFor's spelling so
    // both failure paths grep the same in a job log — the catch below closes
    // the session, which disposes the terminal and would otherwise discard
    // the boot log unread.
    //
    // 日本語
    // 起動中に子プロセスが落ちた場合は、待ち時間を使い切らずに終了コード付きで即座に失敗させる。
    // 「生きているが起動が遅い」場合（#13552）だけが readyPromptBudgetMs の全時間を待つ。
    // エラーメッセージ末尾の書式は waitFor と同じにしてあり、どちらの失敗経路でもジョブログを同じ文字列で
    // grep できる。下の catch はセッションを close するが、close は端末を破棄するので、
    // ここで出力を拾っておかないと起動ログが読まれないまま捨てられてしまう。
    let startupUndecided = true;
    // 【補足】Promise<never> は「resolve されることがなく、reject だけする」Promise を表す型。
    const exited = new Promise<never>((_, reject) => {
      ptyProcess.onExit(({ exitCode, signal }) => {
        // close()'s kill() fires this handler on every healthy session's
        // teardown; the strip pass over an unbounded transcript and the
        // rejection a settled race never observes are waste once startup is
        // decided.
        //
        // 日本語
        // 正常なセッションでも、後片付けの close() → kill() でこのハンドラーは必ず呼ばれる。
        // 起動の成否が決まった後では、際限なく長くなりうる出力への ANSI 除去処理や、
        // 決着済みの race が誰も受け取らない reject は無駄なので、ここで抜ける。
        if (!startupUndecided) return;
        // Worded neutrally: whether the prompt reached rawOutput is not
        // decidable here — a child that out-writes the parent's read loop
        // loses every byte past the first 4095-byte chunk — so the tail is
        // best-effort, not necessarily the fatal lines.
        //
        // 日本語
        // メッセージはあえて中立的な表現にしている。プロンプトが rawOutput に届いたかどうかはここでは
        // 判定できない（親の読み取りより速く書き込んだ子プロセスは、最初の 4095 バイトのチャンク以降を
        // 失うことがある）。そのため末尾ログはベストエフォートで、致命的なエラー行が含まれるとは限らない。
        reject(
          new Error(
            `CLI exited during startup (code ${exitCode}, signal ${signal})\n` +
              `Last 500 chars: ${stripAnsi(session.rawOutput).slice(-500)}`,
          ),
        );
      });
    });
    try {
      await Promise.race([
        session.waitFor('Type your message', readyPromptBudgetMs(process.env)),
        exited,
      ]);
      startupUndecided = false;
    } catch (err) {
      startupUndecided = false;
      // start() must not orphan the child, pty, and terminal it refuses to
      // hand out.
      // start() は呼び出し元に返さない子プロセス・pty・端末を放置（孤児化）してはならない。
      // 【補足】`options?.onStartupFailure?.(...)` はオプショナルチェーン。options やコールバックが
      // undefined なら何もしない（Java なら null チェックを 2 回書くところ）。
      try {
        try {
          options?.onStartupFailure?.(session.output());
        } finally {
          await session.close();
        }
      } catch {
        // Evidence capture and cleanup must not mask the startup failure.
        // ログの保存や後片付けで起きた例外で、本来の起動失敗エラーを覆い隠してはいけない。
      }
      throw err;
    }
    return session;
  }

  /** Send text followed by Enter. （テキストを入力して Enter を押す） */
  async send(text: string): Promise<void> {
    // Type character by character to avoid paste detection
    // 貼り付け（paste）と判定されないよう、1 文字ずつ打ち込む。
    // 【補足】一度に書き込むと CLI はペースト入力とみなし、改行の扱いなどが変わる。
    // 300ms 待ってから '\r'（Enter）を送るのも、入力欄への反映を待ってから送信するため。
    for (const char of text) {
      this.ptyProcess.write(char);
      await sleep(5);
    }
    await sleep(300);
    this.ptyProcess.write('\r');
  }

  /** Send a terminal key sequence without typing text or pressing Enter. （文字入力や Enter を伴わず、キーのエスケープシーケンスだけを送る。例: '\x03' = Ctrl+C、'\x1b' = Esc） */
  pressKey(sequence: string): void {
    this.ptyProcess.write(sequence);
  }

  /** Wait for text to appear in raw output. （生の出力にテキストが現れるまで待つ） */
  // 【補足】ANSI を除去した rawOutput 全体を大文字小文字を区別せずに検索する。画面から消えた
  // （上書きされた）文字列でも一度出力されていればヒットする点が screen()/waitForScreen() との違い。
  async waitFor(text: string, timeout = 120_000): Promise<void> {
    const start = Date.now();
    while (!this.closed && Date.now() - start < timeout) {
      if (
        stripAnsi(this.rawOutput).toLowerCase().includes(text.toLowerCase())
      ) {
        return;
      }
      await sleep(200);
    }
    if (this.closed) {
      throw new Error(`Session closed while waiting for text: "${text}"`);
    }
    throw new Error(
      `Timeout (${timeout}ms) waiting for text: "${text}"\n` +
        `Last 500 chars: ${stripAnsi(this.rawOutput).slice(-500)}`,
    );
  }

  /** Wait for output to stabilize (no new output for `stableMs`). （出力が落ち着くまで待つ。`stableMs` の間、新しい出力がなければ戻る） */
  // 【補足】ANSI 出力は非同期に流れてくるため、テストでは send() の間に idle() を挟むのが決まり
  // （AGENTS.md の Gotcha 参照）。timeout を過ぎても例外は投げずにそのまま戻る点に注意。
  async idle(stableMs = 5000, timeout = 120_000): Promise<void> {
    const start = Date.now();
    let lastLength = this.rawOutput.length;
    let lastChangeTime = Date.now();

    while (Date.now() - start < timeout) {
      await sleep(100);
      if (this.rawOutput.length !== lastLength) {
        lastLength = this.rawOutput.length;
        lastChangeTime = Date.now();
      } else if (Date.now() - lastChangeTime >= stableMs) {
        return;
      }
    }
  }

  /**
   * Read the rendered terminal screen — what a user would actually see.
   * Uses @xterm/headless buffer to get properly processed output,
   * handling cursor movement, line clearing, and scrollback.
   *
   * 日本語
   * 描画済みのターミナル画面（ユーザーが実際に目にする内容）を読み取る。
   * @xterm/headless のバッファを使うので、カーソル移動・行消去・スクロールバックが正しく処理された結果になる。
   * 【補足】スクロールバック（画面外に流れた行）も含めたバッファ全体を返す。今見えている範囲だけが
   * 欲しい場合は viewport() を使う。
   */
  async screen(): Promise<string> {
    await this.flush();
    const buf = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : '');
    }
    // Trim trailing empty lines
    // 末尾の空行を取り除く。
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    return lines.join('\n');
  }

  // 【補足】現在端末に表示されている範囲（rows 行ぶん）だけをテキストで返す。viewportY は表示位置の先頭行。
  // スクロールして見えなくなった行は含まれないので、「今画面に見えているか」の検査に使う。
  async viewport(): Promise<string> {
    await this.flush();
    const buffer = this.terminal.buffer.active;
    return Array.from(
      { length: this.terminal.rows },
      (_, row) =>
        buffer
          .getLine(buffer.viewportY + row)
          ?.translateToString(true, 0, this.terminal.cols) ?? '',
    ).join('\n');
  }

  // 【補足】viewport() のセル単位版。各セルの文字・前景色（fg）・RGB 指定か・dim（淡色）かを返し、
  // ステータスラインの色付けなど「見た目」を検査するテスト（statusline-parity など）で使う。
  async viewportCells() {
    await this.flush();
    const buffer = this.terminal.buffer.active;
    return Array.from({ length: this.terminal.rows }, (_, row) => {
      const line = buffer.getLine(buffer.viewportY + row);
      return {
        text: line?.translateToString(true, 0, this.terminal.cols) ?? '',
        cells: Array.from({ length: this.terminal.cols }, (_, col) => {
          const cell = line?.getCell(col);
          return cell
            ? {
                text: cell.getChars(),
                fg: cell.getFgColor(),
                rgb: cell.isFgRGB(),
                dim: Boolean(cell.isDim()),
              }
            : null;
        }),
      };
    });
  }

  // 【補足】端末サイズの変更。xterm と pty の両方を変えないと、CLI が描く幅と再現画面の幅がずれる。
  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
    this.ptyProcess.resize(cols, rows);
  }

  output(): string {
    return this.rawOutput;
  }

  exitResult(): { exitCode: number; signal?: number } | undefined {
    return this.exitStatus;
  }

  /**
   * Poll the screen until `predicate` returns true.
   * Returns the screen text when matched.
   *
   * 日本語
   * `predicate` が true を返すまで画面をポーリング（定期的に確認）する。一致したらその時点の画面テキストを返す。
   * 【補足】3 秒ごとに screen() を読む。タイムアウト時は description と画面末尾 600 文字を含むエラーを投げ、
   * CI ログから失敗原因を追えるようにしている。
   */
  async waitForScreen(
    predicate: (screen: string) => boolean,
    description: string,
    timeout = 120_000,
  ): Promise<string> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      await sleep(3000);
      const s = await this.screen();
      if (predicate(s)) return s;
    }
    const finalScreen = await this.screen();
    throw new Error(
      `Timeout (${timeout}ms) waiting for: ${description}\n` +
        `Screen (last 600):\n${finalScreen.slice(-600)}`,
    );
  }

  /** Kill the PTY process and dispose the terminal. （PTY プロセスを終了させ、端末を破棄する） */
  // 【補足】終了処理の手順:
  // 1. closed フラグを立て、kill()（既定は SIGHUP）で終了を依頼する。
  // 2. 最大 10 秒、子プロセスの終了を待つ（製品側のクリーンアップ猶予が 5 秒なので余裕を持たせている）。
  // 3. 終わらなければプロセスグループごと SIGKILL で強制終了し、さらに 5 秒待ってから
  //    「猶予時間超過」のエラーを投げる（テスト失敗として検出するため）。
  // 4. どの経路でも最後に terminal.dispose() で xterm を解放する。
  async close(): Promise<void> {
    // Set the flag first so a waitFor poll abandoned by start()'s fail-fast
    // race stops at its next tick instead of re-scanning a dead pty's output
    // until its own budget expires.
    //
    // 日本語
    // 最初にフラグを立てる。start() の早期失敗 race で置き去りにされた waitFor のポーリングが、
    // 自分のタイムアウトまで死んだ pty の出力を走査し続けるのではなく、次の周回で止まるようにするため。
    this.closed = true;
    try {
      this.ptyProcess.kill();
    } catch {
      // Process may have already exited
      // プロセスがすでに終了している可能性がある。
    }
    // 【補足】「プロセス終了」と「タイマーによる reject」を競わせ、指定時間内に終了しなければ例外にする
    // ヘルパー。finally で clearTimeout し、タイマーがイベントループを引き止めないようにしている。
    const waitForExit = async (milliseconds: number) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.exited,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () =>
                reject(new Error(`PTY did not exit within ${milliseconds}ms`)),
              milliseconds,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    };
    try {
      try {
        // The product's cleanup budget is 5s; allow time for signal delivery.
        // 製品側のクリーンアップ猶予は 5 秒。シグナルが届くまでの時間も見込んで 10 秒待つ。
        await waitForExit(10_000);
      } catch (error) {
        if (!this.exitStatus) {
          try {
            if (process.platform === 'win32') {
              this.ptyProcess.kill('SIGKILL');
            } else {
              // forkpty owns a session/process group, including its children.
              // forkpty で作られたプロセスは子プロセスを含むセッション/プロセスグループを持つ。
              // 【補足】PID を負数で渡すとプロセスグループ全体にシグナルが届き、孫プロセスも残さず終了できる。
              process.kill(-this.ptyProcess.pid, 'SIGKILL');
            }
          } catch (killError) {
            // 【補足】ESRCH は「該当プロセスなし」＝すでに終了済みなので無視してよい。
            if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') {
              throw killError;
            }
          }
          await waitForExit(5_000);
        }
        await this.flush();
        throw new Error('PTY exceeded its close grace period', {
          cause: error,
        });
      }
      await this.flush();
    } finally {
      this.terminal.dispose();
    }
  }
}
