/**
 * TerminalCapture - Terminal Screenshot Tool
 *
 * Terminal screenshot solution based on xterm.js + Playwright + node-pty.
 * Core philosophy: WYSIWYG — let xterm.js complete terminal simulation and rendering
 * inside the browser. Screenshots always capture the terminal's current real state,
 * no manual output cleaning needed.
 *
 * Architecture:
 *   node-pty (pseudo-terminal)
 *     ↓  raw ANSI byte stream
 *   xterm.js (running inside Playwright headless Chromium)
 *     ↓  perfect rendering: colors, bold, cursor, scrolling
 *   Playwright element screenshot
 *     ↓  pixel-perfect screenshots (optional macOS window decorations)
 *
 * 日本語
 * TerminalCapture — ターミナルのスクリーンショット取得ツール。
 *
 * xterm.js + Playwright + node-pty を組み合わせたスクリーンショットの仕組み。
 * 基本方針は WYSIWYG（見たままを撮る）: 端末エミュレーションと描画はブラウザ内の xterm.js に
 * 任せるので、スクリーンショットは常に「その時点の端末の実際の状態」になり、出力を手作業で
 * 整形（ANSI の除去など）する必要がない。
 *
 * 構成（Architecture）:
 *   node-pty（擬似端末 / pseudo-terminal）
 *     ↓  生の ANSI バイト列
 *   xterm.js（Playwright のヘッドレス Chromium 内で動作）
 *     ↓  色・太字・カーソル・スクロールまで正確に描画
 *   Playwright の要素スクリーンショット
 *     ↓  ピクセル単位で正確な画像（macOS 風のウィンドウ装飾は任意）
 */

// 【補足】このファイルの役割:
// - 実 CLI（node dist/cli.js）を擬似端末（PTY）上で起動し、その出力を xterm.js で描画して PNG に保存する。
// - scenario-runner.ts（宣言的シナリオ）や、*-regression.ts / *-capture.ts などの独立スクリプトから使われる。
// - 主な API: create() → spawn() → type()/idle()/waitFor() → capture()/captureFull() → close()。
// - PTY 出力はまず rawOutput に溜め、撮影直前に flush() でまとめて xterm.js に流し込む設計。
//   （毎回の onData ごとにブラウザへ送ると遅いため【推測】）
// Java で例えると、外部プロセス（ProcessBuilder）＋ヘッドレスブラウザでのレンダリングをまとめたユーティリティ。
import { chromium, type Browser, type Page } from 'playwright';
import * as pty from '@lydell/node-pty';
import stripAnsi from 'strip-ansi';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';

// 【補足】ESM では `require` が使えないため、createRequire で CommonJS 風の require を作り、
// node_modules 内の @xterm/xterm のパッケージ位置を解決するのに使う（resolveXtermDir 参照）。
const _require = createRequire(import.meta.url);

// ─────────────────────────────────────────────
// Theme definitions
// テーマ定義
// ─────────────────────────────────────────────

// 【補足】xterm.js の配色設定（ITheme 相当）。ANSI 16 色と背景・前景・カーソル色を指定する。
export interface XtermTheme {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

// 【補足】組み込みテーマの一覧。ScenarioConfig.terminal.theme にこのキー名を指定する。
export const THEMES: Record<string, XtermTheme> = {
  dracula: {
    background: '#282a36',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    selectionBackground: '#44475a',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff',
  },

  'one-dark': {
    background: '#282c34',
    foreground: '#abb2bf',
    cursor: '#528bff',
    selectionBackground: '#3e4451',
    black: '#545862',
    red: '#e06c75',
    green: '#98c379',
    yellow: '#e5c07b',
    blue: '#61afef',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#abb2bf',
    brightBlack: '#545862',
    brightRed: '#e06c75',
    brightGreen: '#98c379',
    brightYellow: '#e5c07b',
    brightBlue: '#61afef',
    brightMagenta: '#c678dd',
    brightCyan: '#56b6c2',
    brightWhite: '#c8ccd4',
  },

  'github-dark': {
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#c9d1d9',
    selectionBackground: '#264f78',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#b1bac4',
    brightBlack: '#6e7681',
    brightRed: '#ffa198',
    brightGreen: '#56d364',
    brightYellow: '#e3b341',
    brightBlue: '#79c0ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#f0f6fc',
  },

  monokai: {
    background: '#272822',
    foreground: '#f8f8f2',
    cursor: '#f8f8f0',
    selectionBackground: '#49483e',
    black: '#272822',
    red: '#f92672',
    green: '#a6e22e',
    yellow: '#f4bf75',
    blue: '#66d9ef',
    magenta: '#ae81ff',
    cyan: '#a1efe4',
    white: '#f8f8f2',
    brightBlack: '#75715e',
    brightRed: '#f92672',
    brightGreen: '#a6e22e',
    brightYellow: '#f4bf75',
    brightBlue: '#66d9ef',
    brightMagenta: '#ae81ff',
    brightCyan: '#a1efe4',
    brightWhite: '#f9f8f5',
  },

  'night-owl': {
    background: '#011627',
    foreground: '#d6deeb',
    cursor: '#80a4c2',
    selectionBackground: '#1d3b53',
    black: '#011627',
    red: '#ef5350',
    green: '#22da6e',
    yellow: '#addb67',
    blue: '#82aaff',
    magenta: '#c792ea',
    cyan: '#21c7a8',
    white: '#d6deeb',
    brightBlack: '#575656',
    brightRed: '#ef5350',
    brightGreen: '#22da6e',
    brightYellow: '#ffeb95',
    brightBlue: '#82aaff',
    brightMagenta: '#c792ea',
    brightCyan: '#7fdbca',
    brightWhite: '#ffffff',
  },
};

// ─────────────────────────────────────────────
// Options
// オプション
// ─────────────────────────────────────────────

export interface TerminalCaptureOptions {
  /** Number of terminal columns, default 120 （端末の列数。既定 120） */
  cols?: number;
  /** Number of terminal rows, default 40 （端末の行数。既定 40） */
  rows?: number;
  /** Working directory （作業ディレクトリ） */
  cwd?: string;
  /** Environment variables （子プロセスに渡す環境変数） */
  env?: NodeJS.ProcessEnv;
  /** Theme name or custom theme object, default 'dracula' （テーマ名、または独自のテーマオブジェクト。既定 'dracula'） */
  theme?: keyof typeof THEMES | XtermTheme;
  /** Whether to show macOS window decorations (traffic lights + title bar), default true （macOS 風のウィンドウ装飾（信号機ボタン＋タイトルバー）を表示するか。既定 true） */
  chrome?: boolean;
  /** Window title (only effective when chrome=true), default 'Terminal' （ウィンドウタイトル。chrome=true のときのみ有効。既定 'Terminal'） */
  title?: string;
  /** Font size, default 14 （フォントサイズ。既定 14） */
  fontSize?: number;
  /** Font family, default system monospace font （フォントファミリー。既定はシステムの等幅フォント） */
  fontFamily?: string;
  /** Default screenshot output directory （スクリーンショットの既定の出力先ディレクトリ） */
  outputDir?: string;
}

// ─────────────────────────────────────────────
// Main class
// メインクラス
// ─────────────────────────────────────────────

export class TerminalCapture {
  // 【補足】状態を表すフィールド:
  // - browser / page: Playwright のヘッドレス Chromium とそのページ（xterm.js が動く場所）
  // - ptyProcess: node-pty で起動した子プロセス（テスト対象の CLI）
  // - rawOutput: PTY から受け取った出力の累積（ANSI 付きの生データ）。idle() の判定にも使う
  // - lastFlushedLength: rawOutput のうち、どこまで xterm.js に送ったか
  private browser: Browser | null = null;
  private page: Page | null = null;
  private ptyProcess: pty.IPty | null = null;
  private rawOutput = '';
  private lastFlushedLength = 0;

  private readonly cols: number;
  private readonly rows: number;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly theme: XtermTheme;
  private readonly showChrome: boolean;
  private readonly windowTitle: string;
  private readonly fontSize: number;
  private readonly fontFamily: string;
  private readonly outputDir: string;

  // ── Factory ────────────────────────────── （ファクトリ）

  /**
   * Create and initialize a TerminalCapture instance
   *
   * 日本語
   * TerminalCapture インスタンスを生成して初期化する。
   * 【補足】コンストラクタは private。ブラウザ起動などの非同期初期化が必要なため、
   * `new` ではなくこの async ファクトリメソッドで生成する（コンストラクタは async にできないため）。
   *
   * @example
   * ```ts
   * const t = await TerminalCapture.create({
   *   theme: 'dracula',
   *   chrome: true,
   *   title: 'qwen-code',
   * });
   * ```
   */
  static async create(
    options?: TerminalCaptureOptions,
  ): Promise<TerminalCapture> {
    const instance = new TerminalCapture(options);
    await instance.init();
    return instance;
  }

  private constructor(options?: TerminalCaptureOptions) {
    this.cols = options?.cols ?? 120;
    this.rows = options?.rows ?? 40;
    this.cwd = options?.cwd ?? process.cwd();
    // Build a clean env for optimal terminal rendering:
    // - Remove NO_COLOR (conflicts with FORCE_COLOR, can crash gradient components)
    // - Suppress Node.js warnings (noisy in screenshots)
    // - Force color output and 256-color terminal
    //
    // 日本語
    // 端末描画に最適なクリーンな環境変数を組み立てる:
    // - NO_COLOR を削除（FORCE_COLOR と競合し、グラデーション表示のコンポーネントがクラッシュしうる）
    // - Node.js の警告を抑止（スクリーンショットに写り込んで邪魔になる）
    // - カラー出力と 256 色端末を強制する
    // 【補足】options.env を渡した場合はそれがそのまま使われ、下の既定値（FORCE_COLOR 等）は付かない点に注意。
    const baseEnv = { ...process.env };
    delete baseEnv['NO_COLOR'];
    this.env = options?.env ?? {
      ...baseEnv,
      FORCE_COLOR: '1',
      TERM: 'xterm-256color',
      NODE_NO_WARNINGS: '1',
    };
    this.showChrome = options?.chrome ?? true;
    this.windowTitle = options?.title ?? 'Terminal';
    this.fontSize = options?.fontSize ?? 14;
    this.fontFamily =
      options?.fontFamily ??
      "'Menlo', 'Monaco', 'Consolas', 'Courier New', monospace";
    this.outputDir = options?.outputDir ?? join(process.cwd(), 'screenshots');

    // Resolve theme （テーマを決定する）
    if (typeof options?.theme === 'string') {
      this.theme = THEMES[options.theme] ?? THEMES['dracula'];
    } else if (options?.theme && typeof options.theme === 'object') {
      this.theme = options.theme;
    } else {
      this.theme = THEMES['dracula'];
    }
  }

  // ── Lifecycle ──────────────────────────── （ライフサイクル）

  // 【補足】ブラウザを起動し、xterm.js を読み込んだページを用意する。create() からのみ呼ばれる。
  private async init(): Promise<void> {
    // 1. Launch browser （1. ブラウザを起動）
    this.browser = await chromium.launch({ headless: true });
    this.page = await this.browser.newPage({
      viewport: { width: 1600, height: 1000 },
    });

    // 2. Set base HTML (with chrome decoration, container, etc.) （2. 土台の HTML（ウィンドウ装飾やコンテナなど）を設定）
    await this.page.setContent(this.buildHTML());

    // 3. Load xterm.js from node_modules （3. node_modules から xterm.js を読み込む）
    const xtermDir = this.resolveXtermDir();
    await this.page.addStyleTag({ path: join(xtermDir, 'css', 'xterm.css') });
    await this.page.addScriptTag({ path: join(xtermDir, 'lib', 'xterm.js') });

    // 4. Create xterm Terminal instance inside the page （4. ページ内に xterm の Terminal インスタンスを作成）

    // 【補足】page.evaluate() に渡した関数は Node.js ではなく「ブラウザ内」で実行される。
    // そのため外側の変数は直接参照できず、第 2 引数で値（シリアライズ可能なもの）を渡している。
    // window.Terminal は addScriptTag で読み込んだ xterm.js が定義するグローバル。
    await this.page.evaluate(
      ({ cols, rows, theme, fontSize, fontFamily }) => {
        const W = window as unknown as Record<string, unknown>;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const Terminal = W['Terminal'] as new (opts: unknown) => any;
        const term = new Terminal({
          cols,
          rows,
          theme,
          fontFamily,
          fontSize,
          lineHeight: 1.2,
          cursorBlink: false,
          allowProposedApi: true,
          scrollback: 1000,
        });

        const container = document.getElementById('xterm-container')!;

        term.open(container);

        // Expose to outer scope （外側（他の evaluate 呼び出し）から参照できるよう window に公開する）
        W['term'] = term;
        W['termReady'] = true;
      },
      {
        cols: this.cols,
        rows: this.rows,
        theme: this.theme as unknown as Record<string, string>,
        fontSize: this.fontSize,
        fontFamily: this.fontFamily,
      },
    );

    // 5. Wait until terminal is ready （5. 端末の準備完了まで待つ）
    await this.page.waitForFunction(
      () =>
        (window as unknown as Record<string, unknown>)['termReady'] === true,
    );
  }

  /**
   * Spawn a command (via pseudo-terminal)
   *
   * 日本語
   * 擬似端末（PTY）経由でコマンドを起動する。
   * 【補足】子プロセスの出力は onData で rawOutput に追記されるだけで、この時点では画面に描画しない。
   * 描画は capture() 時の flush() で行う。
   *
   * @example
   * ```ts
   * await terminal.spawn('node', ['dist/cli.js', '--yolo']);
   * ```
   */
  async spawn(command: string, args: string[] = []): Promise<void> {
    if (!this.page) {
      throw new Error(
        'Not initialized. Use TerminalCapture.create() factory method.',
      );
    }

    this.ptyProcess = pty.spawn(command, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      env: this.env,
    });

    this.ptyProcess.onData((data) => {
      this.rawOutput += data;
    });
  }

  // ── Input ──────────────────────────────── （入力）

  /**
   * Input text. Supports `\n` as Enter.
   *
   * @param text   Text to input
   * @param options.delay  Delay after input (ms), default 10
   * @param options.slow   Type character by character (simulate real typing), default false
   *
   * 日本語
   * テキストを入力する。`\n` は Enter として扱う。
   * text: 入力するテキスト / options.delay: 入力後の待ち時間（ms、既定 10）/
   * options.slow: 1 文字ずつ入力して実際のタイピングを再現する（既定 false）
   *
   * @example
   * ```ts
   * await terminal.type('Hello world\n');          // Input + Enter
   * await terminal.type('ls -la\n', { slow: true, delay: 80 });
   * ```
   */
  async type(
    text: string,
    options?: { delay?: number; slow?: boolean },
  ): Promise<void> {
    if (!this.ptyProcess) {
      throw new Error('No process running. Call spawn() first.');
    }

    // Convert \n to \r for PTY （PTY 向けに \n を \r に変換する）
    // 【補足】端末では Enter キーは CR（\r）として送られるため。\n のままだと TUI（Ink）は改行入力と解釈しない。
    const translated = text.replace(/\n/g, '\r');

    if (options?.slow) {
      for (const char of translated) {
        this.ptyProcess.write(char);
        await this.sleep(options.delay ?? 50);
      }
    } else {
      this.ptyProcess.write(translated);
      await this.sleep(options?.delay ?? 10);
    }
  }

  // ── Wait ───────────────────────────────── （待機）

  /**
   * Wait for specific text to appear in terminal output
   *
   * 日本語
   * 端末出力に特定のテキストが現れるまで待つ（大文字小文字は無視、ANSI は除去して比較）。
   * タイムアウト時は Error を投げる（既定 15 秒）。
   * 【補足】rawOutput は画面の再描画分も含む累積なので、「一度でも出力されたか」を見ている。
   *
   * @throws Error on timeout
   *
   * @example
   * ```ts
   * await terminal.waitFor('Type your message');
   * await terminal.waitFor('tokens', { timeout: 30000 });
   * ```
   */
  async waitFor(text: string, options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 15000;
    const start = Date.now();

    while (Date.now() - start < timeout) {
      if (
        stripAnsi(this.rawOutput).toLowerCase().includes(text.toLowerCase())
      ) {
        return;
      }
      await this.sleep(200);
    }

    throw new Error(
      `Timeout (${timeout}ms) waiting for text: "${text}"\n` +
        `Last 500 chars of output: ${stripAnsi(this.rawOutput).slice(-500)}`,
    );
  }

  /**
   * Wait for output to stabilize (no new output within specified time)
   *
   * 日本語
   * 出力が安定する（指定時間、新しい出力が無い）まで待つ。
   * stableMs: 安定とみなすまでの無出力時間（ms、既定 500）/ timeout: 最大待ち時間（ms、既定 30000）
   * 【補足】100ms ごとに rawOutput の長さを確認するポーリング方式。
   *
   * @param stableMs  Stability detection duration (ms), default 500
   * @param timeout   Maximum wait time (ms), default 30000
   *
   * @example
   * ```ts
   * await terminal.idle();           // Default: 500ms with no new output considered stable
   * await terminal.idle(2000);       // 2s with no new output
   * ```
   */
  async idle(stableMs: number = 500, timeout: number = 30000): Promise<void> {
    const start = Date.now();
    let lastLength = this.rawOutput.length;
    let lastChangeTime = Date.now();

    while (Date.now() - start < timeout) {
      await this.sleep(100);
      if (this.rawOutput.length !== lastLength) {
        lastLength = this.rawOutput.length;
        lastChangeTime = Date.now();
      } else if (Date.now() - lastChangeTime >= stableMs) {
        return;
      }
    }
    // Timeout for idle() is not an error — just means output kept coming （idle() のタイムアウトはエラーではない。出力が流れ続けていただけ、という意味）
  }

  /**
   * Wait for text to appear, then wait for output to stabilize (common combination)
   * 日本語
   * テキストの出現を待ち、その後出力の安定を待つ（よく使う組み合わせ）。
   */
  async waitForAndIdle(
    text: string,
    options?: { timeout?: number; stableMs?: number },
  ): Promise<void> {
    await this.waitFor(text, { timeout: options?.timeout });
    await this.idle(options?.stableMs ?? 300, 5000);
  }

  // ── Capture ────────────────────────────── （スクリーンショットの撮影）

  /**
   * Capture and save a screenshot. Filenames are deterministic (no timestamps) for easy regression comparison.
   *
   * 日本語
   * スクリーンショットを撮って保存する。ファイル名は決定的（タイムスタンプなし）なので回帰比較しやすい。
   * filename: ファイル名（例 'initial.png'）/ outputDir: 出力先（既定は生成時の outputDir）/
   * 戻り値: 保存したファイルのフルパス
   *
   * @param filename   Filename, e.g., 'initial.png'
   * @param outputDir  Output directory, defaults to the outputDir from construction
   * @returns          Full path to the screenshot file
   *
   * @example
   * ```ts
   * await terminal.capture('01-initial.png');
   * await terminal.capture('02-output.png', '/tmp/screenshots');
   * ```
   */
  async capture(filename: string, outputDir?: string): Promise<string> {
    if (!this.page) {
      throw new Error('Not initialized');
    }

    // 1. Flush all accumulated PTY data to xterm.js （1. 溜まっている PTY データをすべて xterm.js に流す）
    await this.flush();

    // 2. Wait for xterm.js rendering to complete （2. xterm.js の描画完了を待つ）
    await this.sleep(150);

    // 2b. Anchor the viewport to the live bottom. xterm.js does not re-scroll
    //     to the latest output once the viewport has drifted up — which happens
    //     after an idle period or a full-screen repaint (e.g. the agent-team
    //     leader goes idle waiting for teammate reports, then repaints a long
    //     summary). Without this, a plain viewport screenshot can show stale
    //     scrollback (the banner / start of the session) instead of the current
    //     state. Mirrors captureFull's scrollToTop().
    //
    //     日本語
    //     2b. 表示領域を最新の末尾に固定する。xterm.js は、表示領域がいったん上にずれると
    //     最新出力へ自動で戻らない。これはアイドル後や全画面の再描画後に起こる（例: agent-team の
    //     リーダーがメンバーの報告待ちでアイドルになり、その後長いまとめを再描画した場合）。
    //     これが無いと、通常のスクリーンショットに現在の状態ではなく古いスクロールバック
    //     （バナーやセッション冒頭）が写ることがある。captureFull の scrollToTop() と対になる処理。
    await this.page.evaluate(() => {
      const W = window as unknown as Record<string, unknown>;
      const term = W['term'] as { scrollToBottom?: () => void } | undefined;
      term?.scrollToBottom?.();
    });
    await this.sleep(50);

    // 3. Prepare output directory （3. 出力先ディレクトリを用意）
    const dir = outputDir ?? this.outputDir;
    mkdirSync(dir, { recursive: true });
    const filepath = join(dir, filename);

    // 4. Screenshot the capture root (terminal + optional chrome) （4. capture-root 要素（端末＋任意の装飾）を撮影）
    const element = await this.page.$('#capture-root');
    if (element) {
      await element.screenshot({ path: filepath });
    } else {
      await this.page.screenshot({ path: filepath });
    }

    console.log(`📸 Captured: ${filepath}`);
    return filepath;
  }

  /**
   * Capture full terminal output (including scrollback buffer) as a long image.
   * Suitable for scenarios where output exceeds the visible area, e.g., detailed token lists from /context.
   *
   * Principle: Temporarily expand xterm.js rows to show complete scrollback, then restore original dimensions after screenshot.
   * Note: Only resizes xterm.js inside the browser, not the PTY dimensions, so it won't trigger CLI re-render.
   * 日本語
   * スクロールバックを含む端末の全出力を、縦長の 1 枚画像として撮影する。
   * 表示領域に収まらない出力（例: /context の詳細なトークン一覧）を撮りたいときに使う。
   *
   * 仕組み: xterm.js の行数を一時的に増やしてスクロールバック全体を表示し、撮影後に元のサイズへ戻す。
   * 注意: リサイズするのはブラウザ内の xterm.js だけで PTY のサイズは変えないため、CLI の再描画は起きない。
   *
   *
   * @param filename   Filename
   * @param outputDir  Output directory
   * @returns          Full path to the screenshot file
   *
   * @example
   * ```ts
   * // Regular screenshot (only current viewport)
   * await terminal.capture('output.png');
   * // Full-length image (including scrollback buffer)
   * await terminal.captureFull('output-full.png');
   * ```
   */
  async captureFull(filename: string, outputDir?: string): Promise<string> {
    if (!this.page) {
      throw new Error('Not initialized');
    }

    // 1. Flush all accumulated PTY data to xterm.js （1. 溜まっている PTY データをすべて xterm.js に流す）
    await this.flush();
    await this.sleep(150);

    // 2. Query xterm.js for the actual content height (skip trailing empty lines) （2. 実際の内容の高さを xterm.js に問い合わせる（末尾の空行は除く））
    const contentLines = await this.page.evaluate(() => {
      const W = window as unknown as Record<string, unknown>;
      const term = W['term'] as {
        buffer: {
          active: {
            length: number;
            getLine: (i: number) =>
              | {
                  translateToString: (trimRight?: boolean) => string;
                }
              | undefined;
          };
        };
      };
      const buf = term.buffer.active;
      let lastNonEmpty = 0;
      for (let i = buf.length - 1; i >= 0; i--) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).trim().length > 0) {
          lastNonEmpty = i;
          break;
        }
      }
      return lastNonEmpty + 1;
    });

    // 【補足】内容の行数 + 余白 2 行。ただし元の行数より小さくはしない。
    const expandedRows = Math.max(contentLines + 2, this.rows);

    // 3. Temporarily resize xterm.js only (NOT the PTY) to show all content
    //    This avoids sending SIGWINCH to the child process, so the CLI won't re-render
    //
    //    日本語
    //    3. xterm.js だけを一時的にリサイズし（PTY は変えない）、全内容を表示する。
    //    こうすると子プロセスに SIGWINCH（端末サイズ変更シグナル）が送られないので、CLI は再描画しない。
    await this.page.evaluate(
      ({ cols, rows }: { cols: number; rows: number }) => {
        const W = window as unknown as Record<string, unknown>;
        const term = W['term'] as {
          resize: (c: number, r: number) => void;
          scrollToTop: () => void;
        };
        term.resize(cols, rows);
        // Scroll to top to ensure rendering starts from scrollback beginning position （スクロールバックの先頭から描画されるよう最上部へスクロールする）
        term.scrollToTop();
      },
      { cols: this.cols, rows: expandedRows },
    );

    // 4. Expand viewport to accommodate the taller terminal （4. 高くなった端末が収まるようにブラウザの表示領域を広げる）
    await this.page.setViewportSize({
      width: 1600,
      // 【補足】下の行末コメントの訳: 1 行あたり約 22px（fontSize 14 × lineHeight 1.2 ＋余白）。
      height: Math.max(expandedRows * 22, 1000), // ~22px per row (fontSize 14 * lineHeight 1.2 + padding) （1 行あたり約 22px: fontSize 14 × lineHeight 1.2 ＋余白）
    });

    await this.sleep(300);

    // 5. Screenshot the full content （5. 全内容を撮影）
    const dir = outputDir ?? this.outputDir;
    mkdirSync(dir, { recursive: true });
    const filepath = join(dir, filename);

    const element = await this.page.$('#capture-root');
    if (element) {
      await element.screenshot({ path: filepath });
    } else {
      await this.page.screenshot({ path: filepath, fullPage: true });
    }

    // 6. Restore original xterm.js dimensions and viewport （6. xterm.js のサイズと表示領域を元に戻す）
    await this.page.evaluate(
      ({ cols, rows }: { cols: number; rows: number }) => {
        const W = window as unknown as Record<string, unknown>;
        const term = W['term'] as { resize: (c: number, r: number) => void };
        term.resize(cols, rows);
      },
      { cols: this.cols, rows: this.rows },
    );

    await this.page.setViewportSize({ width: 1600, height: 1000 });

    console.log(`📸 Captured (full): ${filepath}`);
    return filepath;
  }

  // ── Output access ──────────────────────── （出力の取得）

  /**
   * Get cleaned terminal output (without ANSI escape sequences)
   * 日本語: ANSI エスケープシーケンスを除去した端末出力を返す
   */
  getOutput(): string {
    return stripAnsi(this.rawOutput);
  }

  /**
   * Get raw terminal output (with ANSI escape sequences)
   * 日本語: ANSI エスケープシーケンス付きの生の端末出力を返す
   */
  getRawOutput(): string {
    return this.rawOutput;
  }

  /**
   * Get the current rendered terminal screen text from xterm.js.
   *
   * Unlike getOutput() which returns the accumulated raw PTY stream (with
   * duplicates from Ink TUI redraws), this returns the actual screen content
   * as rendered by xterm.js — what a user would see right now.
   *
   * Includes scrollback buffer content.
   *
   * 日本語
   * xterm.js が描画している現在の画面テキストを取得する。
   *
   * getOutput() は PTY から受け取った生ストリームの累積（Ink TUI の再描画による重複を含む）を
   * 返すのに対し、こちらは xterm.js が実際に描画している画面内容、つまり今ユーザーに見えるものを返す。
   *
   * スクロールバックの内容も含む。
   * 【補足】回帰テストで「画面に最終的に何が残っているか」を検証するのに使う（subagent-flicker-regression.ts 等）。
   */
  async getScreenText(): Promise<string> {
    if (!this.page) throw new Error('Not initialized');
    await this.flush();
    return this.page.evaluate(() => {
      const W = window as unknown as Record<string, unknown>;
      const term = W['term'] as {
        buffer: {
          active: {
            length: number;
            getLine: (
              i: number,
            ) =>
              | { translateToString: (trimRight?: boolean) => string }
              | undefined;
          };
        };
      };
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      // Trim trailing empty lines （末尾の空行を取り除く）
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
        lines.pop();
      }
      return lines.join('\n');
    });
  }

  // ── Cleanup ────────────────────────────── （後片付け）

  /**
   * Release all resources (PTY process, browser)
   * 日本語: すべてのリソース（PTY プロセスとブラウザ）を解放する
   */
  async close(): Promise<void> {
    if (this.ptyProcess) {
      try {
        this.ptyProcess.kill();
      } catch {
        // Process may have already exited （プロセスが既に終了している場合がある）
      }
      this.ptyProcess = null;
    }

    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }

  // ── Internal: flush PTY → xterm.js ────── （内部処理: PTY → xterm.js への flush）

  /**
   * Flush accumulated PTY raw output to xterm.js inside the browser.
   * Uses xterm.js's write callback to ensure data is fully parsed,
   * then waits one requestAnimationFrame to ensure rendering is complete.
   *
   * 日本語
   * 溜まった PTY の生出力を、ブラウザ内の xterm.js に流し込む。
   * xterm.js の write コールバックでデータが完全に解析されたことを確認し、
   * さらに requestAnimationFrame を 1 回待って描画の完了を保証する。
   * 【補足】lastFlushedLength で送信済み位置を管理し、差分だけを送る。
   */
  private async flush(): Promise<void> {
    if (!this.page || this.rawOutput.length <= this.lastFlushedLength) {
      return;
    }

    const newData = this.rawOutput.slice(this.lastFlushedLength);
    this.lastFlushedLength = this.rawOutput.length;

    // Send data in chunks to avoid hitting string size limits （文字列サイズの上限に当たらないよう、データを分割して送る）
    const CHUNK_SIZE = 64 * 1024;
    for (let i = 0; i < newData.length; i += CHUNK_SIZE) {
      const chunk = newData.slice(i, i + CHUNK_SIZE);
      await this.page.evaluate((data: string) => {
        return new Promise<void>((resolve) => {
          const W = window as unknown as Record<string, unknown>;
          const term = W['term'] as {
            write: (d: string, cb: () => void) => void;
          };
          term.write(data, () => {
            // Data parsed → wait one frame for rendering （データ解析済み → 描画のため 1 フレーム待つ）
            requestAnimationFrame(() => resolve());
          });
        });
      }, chunk);
    }
  }

  // ── Internal: resolve xterm.js path ───── （内部処理: xterm.js のパスを解決）

  private resolveXtermDir(): string {
    try {
      const pkgJsonPath = _require.resolve('@xterm/xterm/package.json');
      return dirname(pkgJsonPath);
    } catch {
      throw new Error(
        '@xterm/xterm is not installed.\n' +
          'Run: npm install --save-dev @xterm/xterm',
      );
    }
  }

  // ── Internal: build HTML ──────────────── （内部処理: HTML の組み立て）

  // 【補足】xterm.js を載せる HTML を生成する。#capture-root が撮影対象の要素で、
  // showChrome のときは macOS 風タイトルバー（赤・黄・緑の信号機ボタン）を付ける。
  private buildHTML(): string {
    const bg = this.theme.background;

    // Title bar color: slightly lighter than background
    // Use a manual approximation instead of color-mix for compatibility
    // 日本語: タイトルバーの色は背景より少し明るくする。互換性のため color-mix ではなく手計算で近似する。
    const titleBarBg = this.lighten(bg, 0.08);

    const chromeHTML = this.showChrome
      ? `
      <div class="title-bar" style="background: ${titleBarBg};">
        <div class="traffic-lights">
          <span class="tl tl-close"></span>
          <span class="tl tl-minimize"></span>
          <span class="tl tl-maximize"></span>
        </div>
        <span class="title-text">${this.escapeHtml(this.windowTitle)}</span>
        <div class="traffic-lights-spacer"></div>
      </div>`
      : '';

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      background: #0e0e1a;
      display: flex;
      justify-content: center;
      align-items: flex-start;
      padding: 40px;
      min-height: 100vh;
    }

    #capture-root {
      display: inline-block;
      border-radius: ${this.showChrome ? '10px' : '6px'};
      overflow: hidden;
      background: ${bg};
      box-shadow:
        0 25px 70px rgba(0, 0, 0, 0.6),
        0 0 0 1px rgba(255, 255, 255, 0.08);
    }

    /* ── Title bar (macOS chrome) ── */
    .title-bar {
      height: 40px;
      display: flex;
      align-items: center;
      padding: 0 16px;
      user-select: none;
    }

    .traffic-lights {
      display: flex;
      gap: 8px;
      width: 56px;
    }

    .traffic-lights-spacer {
      width: 56px;
    }

    .tl {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      display: block;
    }

    .tl-close    { background: #ff5f57; }
    .tl-minimize { background: #ffbd2e; }
    .tl-maximize { background: #28c840; }

    .title-text {
      flex: 1;
      text-align: center;
      color: rgba(255, 255, 255, 0.45);
      font-size: 13px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
      font-weight: 500;
    }

    /* ── Terminal container ── */
    #xterm-container {
      padding: 4px 8px 8px 8px;
    }

    /* Hide scrollbar in xterm */
    .xterm-viewport::-webkit-scrollbar { display: none; }
    .xterm-viewport { scrollbar-width: none; }

    /* Ensure xterm canvas renders sharply */
    .xterm canvas { image-rendering: pixelated; }
  </style>
</head>
<body>
  <div id="capture-root">
    ${chromeHTML}
    <div id="xterm-container"></div>
  </div>
</body>
</html>`;
  }

  // ── Internal: utils ───────────────────── （内部処理: ユーティリティ）

  // 【補足】ウィンドウタイトルを HTML に埋め込むときのエスケープ（HTML インジェクション防止）。
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Lighten a hex color by a factor (0-1)
   * 日本語: 16 進カラーを指定の係数（0〜1）だけ明るくする
   */
  // 【補足】R/G/B それぞれに 255×factor を足して 255 で頭打ちにする単純な近似。
  private lighten(hex: string, factor: number): string {
    const h = hex.replace('#', '');
    const r = Math.min(
      255,
      parseInt(h.slice(0, 2), 16) + Math.round(255 * factor),
    );
    const g = Math.min(
      255,
      parseInt(h.slice(2, 4), 16) + Math.round(255 * factor),
    );
    const b = Math.min(
      255,
      parseInt(h.slice(4, 6), 16) + Math.round(255 * factor),
    );
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
