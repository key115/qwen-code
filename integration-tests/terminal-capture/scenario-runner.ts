/**
 * Scenario Runner v3 — TypeScript Configuration-Driven Terminal Screenshots
 *
 * Configuration has only two core concepts: type (input) and capture (screenshot).
 * All intelligent waiting is handled automatically by the Runner.
 *
 * Usage:
 *   npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/about.ts
 *   npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/
 *
 * 日本語
 * Scenario Runner v3 — TypeScript の設定ファイルで駆動するターミナルスクリーンショット取得ツール。
 *
 * 設定の中心概念は 2 つだけ: type（入力）と capture（スクリーンショット）。
 * 「出力が落ち着くまで待つ」といった賢い待機はすべて Runner が自動で行う。
 *
 * 使い方（Usage）: 上記のように run.ts にシナリオファイル、またはシナリオのディレクトリを渡す。
 */

// 【補足】このファイルの役割:
// - シナリオ設定（ScenarioConfig）の型定義と、それを読み込んで実行するランナー本体。
// - run.ts（CLI エントリポイント）が loadScenarios() → runScenario() の順に呼ぶ。
// - 実際の端末操作・描画・PNG 化は terminal-capture.ts の TerminalCapture が担当する
//   （node-pty で CLI を起動し、xterm.js + Playwright でレンダリングして撮影する）。
// - scenarios/*.ts はこのファイルの ScenarioConfig を `satisfies` で型チェックしている。
// - 撮影結果は scenarios/screenshots/<シナリオ名>/ に保存され、ffmpeg があれば GIF も作る。
// UI の見た目の回帰確認や、PR 用のスクリーンショット作成に使うツールで、vitest のテストではない。
import { TerminalCapture, THEMES } from './terminal-capture.js';
import { dirname, resolve, isAbsolute, join } from 'node:path';
import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync, rmSync, existsSync } from 'node:fs';

// ─────────────────────────────────────────────
// Schema — Minimal
// スキーマ定義（最小限）
// ─────────────────────────────────────────────

export interface FlowStep {
  /** Input text (auto-press Enter, auto-wait for output to stabilize, auto-screenshot before/after) （入力テキスト。Enter の自動送信、出力が安定するまでの自動待機、送信前後の自動撮影が行われる） */
  type?: string;
  /**
   * Send special key presses (no auto-Enter, no auto-screenshot)
   * Supported: ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Enter, Tab, Escape, Backspace, Space
   * Can also pass ANSI escape sequence strings
   *
   * 日本語
   * 特殊キーを送信する（Enter の自動送信も自動撮影もしない）。
   * 対応キー: ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Enter, Tab, Escape, Backspace, Space
   * （実装上は下の KEY_MAP にある Home/End/PageUp/PageDown/Delete も使える）。
   * ANSI エスケープシーケンスの文字列をそのまま渡すこともできる。
   */
  key?: string | string[];
  /** Explicit screenshot: current viewport (standalone capture when no type) （明示的な撮影: 現在の表示領域。type が無いステップでは単独の撮影ステップになる） */
  capture?: string;
  /** Explicit screenshot: full scrollback buffer long image (standalone capture when no type) （明示的な撮影: スクロールバック全体を縦長の 1 枚画像にする。type が無ければ単独撮影） */
  captureFull?: string;
  /**
   * Explicit sleep before executing this step (milliseconds).
   *
   * The runner's built-in idle detection (`idle(2000, 60000)`) works well for
   * synchronous streaming, but cannot anticipate async responses that arrive
   * after output has already stabilized (e.g., a /btw side-question whose API
   * response is serialized behind a main streaming task). In such cases, the
   * idle detector triggers too early and the async response is missed.
   *
   * Use `sleep` to bridge that gap — it inserts a fixed delay before the step
   * runs, giving async operations time to complete. Optional; omitting it (or
   * setting it to 0) has no effect on existing scenarios.
   *
   *
   * 日本語
   * このステップを実行する前に入れる明示的な待機時間（ミリ秒）。
   *
   * Runner 組み込みのアイドル検知（`idle(2000, 60000)`）は、同期的なストリーミング出力には
   * うまく機能する。しかし、出力がいったん落ち着いた「後」に届く非同期の応答は予測できない
   * （例: /btw のサイド質問で、その API 応答がメインのストリーミング処理の後ろに直列化される場合）。
   * このときアイドル検知が早すぎるタイミングで成立し、非同期の応答を撮り逃してしまう。
   *
   * `sleep` はその隙間を埋めるためのもので、ステップ実行前に固定の遅延を入れて非同期処理の
   * 完了を待つ。省略可能で、省略（または 0 を指定）しても既存シナリオには影響しない。
   *
   * 例（@example）: /btw の応答を 20 秒待ってから結果を撮影する。
   * @example
   * // Wait 20s for a /btw response before capturing the result
   * { sleep: 20000, capture: 'btw-answered.png' }
   */
  sleep?: number;
  /**
   * Streaming capture: capture multiple screenshots during execution at intervals.
   * Useful for demonstrating real-time output like progress bars.
   *
   * 日本語
   * ストリーミング撮影: 実行中に一定間隔で複数枚のスクリーンショットを撮る。
   * プログレスバーのようなリアルタイム出力を見せたいときに使う。
   * 【補足】Enter 送信後にのみ有効。出力長が 3 回連続で変化しなければ途中で打ち切る（runScenario 参照）。
   */
  streaming?: {
    /** Delay before starting captures in milliseconds (skip initial waiting phase) （撮影開始までの待ち時間（ミリ秒）。最初の待ち時間を飛ばすため） */
    delayMs?: number;
    /** Interval between captures in milliseconds （撮影間隔（ミリ秒）） */
    intervalMs: number;
    /** Maximum number of captures （撮影する最大の枚数） */
    count: number;
  };
}

// 【補足】1 つのシナリオ全体の設定。scenarios/*.ts が `export default { ... } satisfies ScenarioConfig`
// の形で書く。`satisfies` は「型に合っているかを検査するが、値の型推論は具体的なまま残す」
// TypeScript の演算子（Java には無い）。
export interface ScenarioConfig {
  /** Scenario name （シナリオ名。出力サブディレクトリ名にも使われる） */
  name: string;
  /** Launch command, e.g., ["node", "dist/cli.js", "--yolo"] （起動コマンド。例: ["node", "dist/cli.js", "--yolo"]） */
  spawn: string[];
  /** Execution flow: array, each item can contain type / capture / captureFull （実行フロー: 配列で、各要素に type / capture / captureFull などを書く） */
  flow: FlowStep[];
  /** Terminal configuration (all optional) （ターミナル設定。すべて省略可能） */
  terminal?: {
    cols?: number;
    rows?: number;
    theme?: string;
    chrome?: boolean;
    title?: string;
    fontSize?: number;
    // 【補足】CLI を起動する作業ディレクトリ。シナリオファイルのディレクトリからの相対パス
    cwd?: string;
  };
  /** Screenshot output directory (relative to config file) （スクリーンショットの出力先ディレクトリ。設定ファイルからの相対パス） */
  outputDir?: string;
  /** Generate animated GIF from all screenshots in order (default: true) （全スクリーンショットを順番に並べたアニメーション GIF を生成するか。既定は true） */
  gif?: boolean;
}

// ─────────────────────────────────────────────
// Runner
// 実行ランナー（Runner）
// ─────────────────────────────────────────────

// 【補足】1 シナリオの実行結果。run.ts が集計して成功/失敗のサマリーを表示する。
export interface RunResult {
  name: string;
  screenshots: string[];
  success: boolean;
  error?: string;
  durationMs: number;
}

/** Dynamically load configuration from .ts file (supports single object or array) （.ts ファイルから設定を動的に読み込む。単一オブジェクトと配列の両方に対応） */
export async function loadScenarios(
  tsPath: string,
): Promise<{ configs: ScenarioConfig[]; basedir: string }> {
  // 【補足】ESM の動的 import（`await import(path)`）でシナリオファイルをモジュールとして読み込む。
  // tsx 経由で実行されるので .ts ファイルをそのまま import できる。
  const absPath = isAbsolute(tsPath) ? tsPath : resolve(tsPath);
  const mod = (await import(absPath)) as {
    default?: ScenarioConfig | ScenarioConfig[];
  };
  const raw = mod.default;
  if (raw == null) {
    // A .ts file in scenarios/ with no default export is not a declarative
    // scenario — e.g. agent-team-demo.ts, a standalone driver script that
    // guards its own entrypoint. Skip it so batch runs don't choke on it.
    // 日本語: scenarios/ にあってもデフォルトエクスポートが無い .ts ファイルは宣言的シナリオではない
    // （例: agent-team-demo.ts は自分でエントリポイントを判定する独立した駆動スクリプト）。
    // ディレクトリ一括実行で失敗しないよう、こうしたファイルは読み飛ばす。
    return { configs: [], basedir: dirname(absPath) };
  }
  const configs = Array.isArray(raw) ? raw : [raw];

  // 【補足】必須項目（name / spawn / flow）の簡易バリデーション。欠けていれば即エラーにする。
  for (const config of configs) {
    if (!config?.name) throw new Error(`Missing 'name': ${absPath}`);
    if (!config.spawn?.length) throw new Error(`Missing 'spawn': ${absPath}`);
    if (!config.flow?.length) throw new Error(`Missing 'flow': ${absPath}`);
  }

  return { configs, basedir: dirname(absPath) };
}

/** Execute a single scenario （1 つのシナリオを実行する） */
// 【補足】処理の流れ:
//   1. 出力先ディレクトリを決めて前回分を削除
//   2. TerminalCapture を作成し、spawn のコマンドを擬似端末（PTY）で起動
//   3. CLI の起動完了（出力が 1.5 秒静かになる）を待つ
//   4. flow の各ステップを順に実行（type / key / 単独 capture の 3 種類）し、撮影
//   5. 全フレームから GIF を生成（gif: false でなければ）
//   6. 成否・所要時間を RunResult で返す。例外は握りつぶして success: false で返す
export async function runScenario(
  config: ScenarioConfig,
  basedir: string,
): Promise<RunResult> {
  const startTime = Date.now();
  const screenshots: string[] = [];
  const t = config.terminal ?? {};

  // 【補足】cwd 未指定時はシナリオファイルの 1 つ上（terminal-capture/）で起動する。
  const cwd = t.cwd ? resolve(basedir, t.cwd) : resolve(basedir, '..');
  // Use scenario name as subdirectory to isolate screenshot outputs from different scenarios
  // 日本語: シナリオ名をサブディレクトリ名にして、シナリオごとに撮影結果を分ける。
  // 【補足】先頭の "/" を除き、英数字・漢字（一-鿿）・_ - 以外を "-" に置換して
  // ファイル名に安全な文字列へ変換する（例: "/export (tab select)" → "export-tab-select"）。
  const scenarioDir =
    config.name
      .replace(/^\//, '')
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'unnamed';
  const outputDir = config.outputDir
    ? resolve(basedir, config.outputDir, scenarioDir)
    : resolve(basedir, 'screenshots', scenarioDir);

  // Clean previous screenshots （前回のスクリーンショットを削除）
  if (existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true });
  }

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`▶ ${config.name}`);
  console.log('═'.repeat(60));

  const terminal = await TerminalCapture.create({
    cols: t.cols ?? 100,
    rows: t.rows ?? 28,
    theme: (t.theme ?? 'dracula') as keyof typeof THEMES,
    chrome: t.chrome ?? true,
    title: t.title ?? 'Terminal',
    fontSize: t.fontSize,
    cwd,
    outputDir,
  });

  try {
    // ── Spawn ── （起動）
    const [command, ...args] = config.spawn;
    console.log(`  spawn: ${config.spawn.join(' ')}`);
    await terminal.spawn(command, args);

    // ── Auto-wait for CLI readiness ── （CLI の準備完了を自動で待つ）
    console.log('  ⏳ waiting for ready...');
    // 【補足】1500ms 出力が止まれば準備完了とみなす。最大 30 秒待つ
    await terminal.idle(1500, 30000);
    console.log('  ✅ ready');

    // ── Execute flow ── （フローを実行）
    let seq = 0; // Global screenshot sequence number （全体通しのスクリーンショット連番）

    for (let i = 0; i < config.flow.length; i++) {
      const step = config.flow[i];
      const label = `[${i + 1}/${config.flow.length}]`;

      // 【補足】sleep はステップ種別に関係なく、各ステップの最初に適用される。
      if (step.sleep && step.sleep > 0) {
        console.log(`  ${label} 💤 sleep: ${step.sleep}ms`);
        await sleep(step.sleep);
      }

      if (step.type) {
        const display =
          step.type.length > 60 ? step.type.slice(0, 60) + '...' : step.type;

        // If next step is key, there's more interaction to do, so don't auto-press Enter
        // 日本語: 次のステップが key なら、まだ操作が続くので Enter を自動送信しない。
        // 【補足】例: { type: '/export' } の次に { key: 'Tab' } があれば、/export を入力しただけで
        // Enter は押さず、後続の key ステップに操作を任せる。
        const nextStep = config.flow[i + 1];
        const autoEnter = !nextStep?.key;

        console.log(
          `  ${label} type: "${display}"${autoEnter ? '' : ' (no auto-enter)'}`,
        );

        // 【補足】末尾の改行は除去する（Enter はこの後 Runner が自分で送るため）。
        const text = step.type.replace(/\n$/, '');
        await terminal.type(text);
        await sleep(300);

        // Only send Escape for / commands to close auto-complete, not for regular text
        // 日本語: 入力補完（auto-complete）を閉じるため、/ コマンドのときだけ Escape を送る。通常テキストには送らない。
        if (text.startsWith('/') && autoEnter) {
          await terminal.type('\x1b');
          await sleep(100);
        }

        // ── 01: Text input complete ── （01: テキスト入力完了の時点を撮影）
        // 【補足】ファイル名は "<連番>-01.png"。capture 指定があればその名前に "-01" を付けて使う。
        seq++;
        const inputName = step.capture
          ? step.capture.replace(/\.png$/, '-01.png')
          : `${pad(seq)}-01.png`;
        console.log(`  ${label} 📸 input:  ${inputName}`);
        screenshots.push(await terminal.capture(inputName));

        if (autoEnter) {
          // ── Auto-press Enter → Wait for stabilization → 02 screenshot ── （Enter を自動送信 → 安定を待つ → 02 として撮影）
          await terminal.type('\n');

          // Streaming capture: capture multiple screenshots during execution （ストリーミング撮影: 実行中に複数枚撮る）
          if (step.streaming) {
            const { delayMs = 0, intervalMs, count } = step.streaming;
            console.log(
              `         🎬 streaming capture: ${count} shots @ ${intervalMs}ms intervals${delayMs ? ` (delay ${delayMs}ms)` : ''}`,
            );

            // Wait before starting captures (skip initial waiting phase) （撮影開始前に待つ。最初の待機フェーズを飛ばす）
            if (delayMs > 0) {
              await sleep(delayMs);
            }

            // Capture frames at intervals (stop early if output stabilizes) （一定間隔でフレームを撮る。出力が安定したら早めに終了）
            // 【補足】getRawOutput() は PTY から受信した生データの累積。その長さが変わらなければ
            // 画面も変わっていないと判断し、重複フレームを撮らない。3 回連続で変化なしなら打ち切る。
            const streamingShots: string[] = [];
            let prevOutputLen = terminal.getRawOutput().length;
            let stableCount = 0;
            let shotNum = 0;
            for (let j = 0; j < count; j++) {
              await sleep(intervalMs);
              const curOutputLen = terminal.getRawOutput().length;
              if (curOutputLen === prevOutputLen) {
                stableCount++;
                if (stableCount >= 3) {
                  console.log(
                    `         ⏹️  streaming stopped early: output stable for ${stableCount} intervals`,
                  );
                  break;
                }
                continue; // skip duplicate frame （重複フレームは撮らない）
              }
              stableCount = 0;
              prevOutputLen = curOutputLen;
              shotNum++;
              const shotName = `${pad(seq)}-streaming-${pad(shotNum)}.png`;
              console.log(
                `         📸 streaming [${shotNum}/${count}]: ${shotName}`,
              );
              const shot = await terminal.capture(shotName);
              streamingShots.push(shot);
              screenshots.push(shot);
            }

            // Wait for completion after streaming captures （ストリーミング撮影後、完了を待つ）
            console.log(`         ⏳ waiting for output to settle...`);
            await terminal.idle(2000, 60000);
            console.log(`         ✅ settled`);

            const resultName = step.capture ?? `${pad(seq)}-02.png`;
            console.log(`  ${label} 📸 result: ${resultName}`);
            screenshots.push(await terminal.capture(resultName));
          } else {
            console.log(`         ⏳ waiting for output to settle...`);
            await terminal.idle(2000, 60000);
            console.log(`         ✅ settled`);

            const resultName = step.capture ?? `${pad(seq)}-02.png`;
            console.log(`  ${label} 📸 result: ${resultName}`);
            screenshots.push(await terminal.capture(resultName));
          }

          // full-flow: Only the last type step auto-captures full-length image （全体画像: 最後の type ステップだけが縦長の全体画像を自動で撮る）
          const isLastType = !config.flow.slice(i + 1).some((s) => s.type);
          if (isLastType || step.captureFull) {
            const fullName = step.captureFull ?? 'full-flow.png';
            console.log(`  ${label} 📸 full:   ${fullName}`);
            screenshots.push(await terminal.captureFull(fullName));
          }
        }
        // When not autoEnter, only captured before state, subsequent key steps take over interaction （autoEnter でない場合は入力直後の状態だけ撮り、以降の操作は後続の key ステップに任せる）
      } else if (step.key) {
        // ── key: Send special key presses (arrow keys, Tab, Enter, etc.) ── （key: 矢印キー・Tab・Enter などの特殊キーを送る）
        const keys = Array.isArray(step.key) ? step.key : [step.key];
        console.log(`  ${label} key: ${keys.join(', ')}`);

        for (const k of keys) {
          await terminal.type(resolveKey(k));
          await sleep(150);
        }
        // Wait for UI response to key press （キー入力に対する UI の反応を待つ）
        await terminal.idle(500, 5000);

        // If key step has explicit capture/captureFull （key ステップに capture/captureFull が明示されていれば撮影する）
        if (step.capture || step.captureFull) {
          seq++;
          if (step.capture) {
            console.log(`  ${label} 📸 capture: ${step.capture}`);
            screenshots.push(await terminal.capture(step.capture));
          }
          if (step.captureFull) {
            console.log(`  ${label} 📸 captureFull: ${step.captureFull}`);
            screenshots.push(await terminal.captureFull(step.captureFull));
          }
        }

        // After key sequence ends (next step is not key), auto-add result + full screenshots （key の連続が終わったら（次が key でなければ）結果と全体画像を自動で追加する）
        const nextStep = config.flow[i + 1];
        if (!nextStep?.key) {
          console.log(`         ⏳ waiting for output to settle...`);
          await terminal.idle(2000, 60000);
          console.log(`         ✅ settled`);

          const resultName = `${pad(seq)}-02.png`;
          console.log(`  ${label} 📸 result: ${resultName}`);
          screenshots.push(await terminal.capture(resultName));

          // If this is the last interaction step, add full-length image （これが最後の操作ステップなら全体画像も撮る）
          const isLastType = !config.flow.slice(i + 1).some((s) => s.type);
          if (isLastType) {
            console.log(`  ${label} 📸 full:   full-flow.png`);
            screenshots.push(await terminal.captureFull('full-flow.png'));
          }
        }
      } else {
        // ── Standalone screenshot step (no type/key) ── （単独の撮影ステップ（type も key も無い））
        seq++;
        if (step.capture) {
          console.log(`  ${label} 📸 capture: ${step.capture}`);
          screenshots.push(await terminal.capture(step.capture));
        }
        if (step.captureFull) {
          console.log(`  ${label} 📸 captureFull: ${step.captureFull}`);
          screenshots.push(await terminal.captureFull(step.captureFull));
        }
      }
    }

    // Generate animated GIF from all screenshots (excluding full-flow captures) （全スクリーンショットから GIF を生成する。full-flow の全体画像は除外）
    // 【補足】`!== false` なので、gif 未指定（undefined）でも生成される（既定 true）。
    if (config.gif !== false) {
      const gifFrames = screenshots.filter(
        (s) => !s.endsWith('full-flow.png') && !s.includes('-full-'),
      );
      if (gifFrames.length > 0) {
        const gifPath = generateGif(gifFrames, outputDir);
        if (gifPath) {
          console.log(`  🎞️  GIF: ${gifPath}`);
        }
      }
    }

    const duration = Date.now() - startTime;
    console.log(
      `\n  ✅ ${config.name} — ${screenshots.length} screenshots, ${(duration / 1000).toFixed(1)}s`,
    );
    return {
      name: config.name,
      screenshots,
      success: true,
      durationMs: duration,
    };
    // 【補足】シナリオ失敗時も例外は投げずに結果として返し、run.ts が次のシナリオを続行できるようにする。
  } catch (err) {
    const duration = Date.now() - startTime;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n  ❌ ${config.name} — ${msg}`);
    return {
      name: config.name,
      screenshots,
      success: false,
      error: msg,
      durationMs: duration,
    };
    // 【補足】finally で必ず端末（PTY プロセスとブラウザ）を閉じ、プロセスのリークを防ぐ。
  } finally {
    await terminal.close();
  }
}

// 【補足】setTimeout を Promise で包んだ待機関数（Java の Thread.sleep に相当するが、スレッドは止めない）。
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Pad sequence number with zero: 1 → "01" （連番を 0 埋めする: 1 → "01"） */
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Key name → PTY escape sequence （キー名 → PTY に送るエスケープシーケンスの対応表） */
const KEY_MAP: Record<string, string> = {
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
  Enter: '\r',
  Tab: '\t',
  Escape: '\x1b',
  Backspace: '\x7f',
  Space: ' ',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  Delete: '\x1b[3~',
};

/** Parse key name to PTY-recognizable character sequence （キー名を PTY が解釈できる文字列に変換する。表に無ければ文字列をそのまま送る） */
function resolveKey(key: string): string {
  return KEY_MAP[key] ?? key;
}

/** Generate animated GIF from PNG frames using ffmpeg (concat demuxer). （ffmpeg の concat demuxer を使い、PNG フレームからアニメーション GIF を生成する） */
function generateGif(frames: string[], outputDir: string): string | null {
  if (frames.length === 0) return null;

  const STREAMING_DURATION = 0.3; // 300ms for streaming frames （ストリーミングフレームは 300ms 表示）
  const STATIC_DURATION = 1.0; // 1s for non-streaming and edge frames （通常フレームと端のフレームは 1 秒表示）

  const gifPath = join(outputDir, 'streaming.gif');
  const listFile = join(outputDir, 'frames.txt');

  try {
    // 【補足】concat demuxer 用のリストファイル（"file '<path>'" と "duration <秒>" の繰り返し）を作る。
    const lines: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const isStreaming = frames[i].includes('-streaming-');
      const duration = isStreaming ? STREAMING_DURATION : STATIC_DURATION;
      lines.push(`file '${resolve(frames[i])}'`, `duration ${duration}`);
    }
    // Concat demuxer requires last frame repeated without duration （concat demuxer の仕様で、最後のフレームは duration なしでもう一度書く必要がある）
    lines.push(`file '${resolve(frames[frames.length - 1])}'`);
    writeFileSync(listFile, lines.join('\n'));

    // 【補足】palettegen/paletteuse の 2 パスで GIF 用の 256 色パレットを作り、色の劣化を抑える。
    // -loop 0 は無限ループ。ffmpeg が無い環境では例外になり、下の catch で警告だけ出す。
    execSync(
      `ffmpeg -y -f concat -safe 0 -i "${listFile}" -vf "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse" -loop 0 "${gifPath}"`,
      { stdio: 'pipe' },
    );
    return gifPath;
  } catch {
    console.log('         ⚠️  GIF generation requires ffmpeg');
    return null;
  } finally {
    try {
      unlinkSync(listFile);
    } catch {
      // ignore （無視する）
    }
  }
}
