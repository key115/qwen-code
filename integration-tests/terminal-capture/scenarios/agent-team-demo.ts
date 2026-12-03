#!/usr/bin/env npx tsx
/**
 * Full agent-team feature demo — one continuous streaming GIF.
 *
 * Merges the team-lifecycle streaming capture and the tab-navigation demo into
 * a single engine-driven run so the GIF tells the whole story end to end:
 *
 *   create team → spawn two teammates in parallel (tab bar appears)
 *     → DIVE INTO each teammate's own tab to watch their live tool-call stream
 *     → return to Main → teammates report → leader's combined summary → cleanup
 *
 * This is a standalone driver script, NOT a declarative scenario-runner
 * scenario: the scenario format only supports fixed `sleep` waits, which can't
 * reliably hit the tab-navigation window when glm-5.1's reason→create→spawn
 * varies ~20-40s. Here we drive the engine directly: stream frames while
 * polling, but gate the tab navigation on the teammates actually spawning
 * (`waitFor` on the Agent tool's deterministic "is now running concurrently"
 * text). Static stretches (the leader idling while teammates read) are
 * de-duplicated so the GIF stays tight. It lives under scenarios/ for
 * discoverability but guards its own entrypoint so the batch runner
 * (run.ts) skips it instead of executing it on import.
 *
 * Run:
 *   QWEN_CODE_ENABLE_AGENT_TEAM=1 npx tsx \
 *     integration-tests/terminal-capture/scenarios/agent-team-demo.ts
 * Auth: glm-5.1 via the openai provider (DASHSCOPE_API_KEY in env).
 * Output: scenarios/screenshots/agent-team-demo/ (frames + demo.gif).
 *
 * 日本語
 * agent-team 機能の総合デモ — 1 本の連続したストリーミング GIF にまとめる。
 *
 * チームのライフサイクルのストリーミング撮影と、タブ移動のデモを、エンジンを直接駆動する
 * 1 回の実行に統合し、GIF が最初から最後まで一続きの流れを見せるようにしている:
 *
 *   チーム作成 → 2 人のチームメイトを並列に起動（タブバーが現れる）
 *     → 各チームメイト専用のタブに入って、ライブのツール呼び出しの流れを見る
 *     → Main に戻る → チームメイトが報告 → リーダーがまとめを出す → 後片付け（チーム削除）
 *
 * これは独立した駆動スクリプトであり、scenario-runner の宣言的シナリオではない。シナリオ形式は
 * 固定時間の `sleep` しか使えないが、glm-5.1 の「推論→作成→起動」は 20〜40 秒ほどばらつくので、
 * 固定待ちではタブ移動のタイミングを確実に捉えられない。そこでエンジンを直接操作し、ポーリングしながら
 * フレームを撮りつつ、タブ移動はチームメイトが実際に起動したこと（Agent ツールが必ず出す
 * "is now running concurrently" のテキストを `waitFor` 相当で検知）を条件にしている。
 * 画面が変化しない区間（チームメイトがファイルを読む間、リーダーが待機している区間）は重複除去して
 * GIF を短く保つ。見つけやすいよう scenarios/ に置いているが、エントリポイントの判定を自前で行うので、
 * 一括実行の run.ts は import 時に実行せず読み飛ばす。
 *
 * 実行方法: 上記のとおり QWEN_CODE_ENABLE_AGENT_TEAM=1 を付けて tsx で実行する。
 * 認証: openai プロバイダー経由の glm-5.1（環境変数に DASHSCOPE_API_KEY が必要）。
 * 出力: scenarios/screenshots/agent-team-demo/（各フレームと demo.gif）。
 */
// 【補足】このファイルの役割: 上の JSDoc のとおり、agent-team（リーダーが複数のサブエージェント
// "チームメイト" を並列に動かす機能）のデモ GIF を作る独立スクリプト。terminal-capture.ts の
// TerminalCapture を直接使い、フェーズ A（作成・起動）→ B（タブ移動）→ C（報告・まとめ・削除）の順に撮影する。
// デフォルトエクスポートが無いので scenario-runner.ts の loadScenarios() からは空として扱われる。
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  rmSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { execSync } from 'node:child_process';
import stripAnsi from 'strip-ansi';
import { TerminalCapture } from '../terminal-capture.js';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../../..');
const outputDir = resolve(scriptDir, 'screenshots/agent-team-demo');

// 【補足】LLM（リーダー）に与える指示。チーム "explorers" を作り、2 人（scout-core / scout-cli）を並列起動し、
// それぞれにファイルを 1 つずつ読ませて要約させ、両者の報告後にまとめてからチームを削除させる。
const PROMPT =
  'Use the agent team tools to create a team "explorers" with two teammates ' +
  '"scout-core" and "scout-cli". Spawn BOTH in parallel right away, then end ' +
  'your turn and wait for their reports. scout-core: read README.md, ' +
  'package.json, and packages/core/package.json one at a time, then write a ' +
  'concise summary of the core package. scout-cli: read ' +
  'packages/cli/package.json, tsconfig.json, and eslint.config.js one at a ' +
  'time, then write a concise summary of the CLI package. After BOTH have ' +
  'reported back, give a short combined summary, then delete the team.';

// Raw ANSI escape sequences for arrow keys (sent straight to the PTY). （矢印キーの生の ANSI エスケープシーケンス（PTY に直接送る））
const ARROW = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
};

// 【補足】フレームの表示時間の種別。'fast' はストリーミング中の短い表示、'slow' はタブ移動など
// 読ませたい場面の長めの表示（generateGif で秒数に変換する）。
type FrameHold = 'fast' | 'slow';
interface Frame {
  path: string;
  hold: FrameHold;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  if (existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true });
  }
  mkdirSync(outputDir, { recursive: true });

  const terminal = await TerminalCapture.create({
    cols: 120,
    rows: 40,
    cwd: repoRoot,
    outputDir,
    title: 'qwen-code',
    theme: 'dracula',
    chrome: true,
  });

  const frames: Frame[] = [];
  let frameNo = 0;
  // 【補足】snap: 連番のファイル名でスクリーンショットを撮り、表示時間の種別と一緒に frames に記録する。
  const snap = async (hold: FrameHold): Promise<void> => {
    frameNo += 1;
    const name = `frame-${String(frameNo).padStart(4, '0')}.png`;
    await terminal.capture(name);
    frames.push({ path: join(outputDir, name), hold });
  };

  // 【補足】seen: これまでの出力全体（ANSI 除去・小文字化）に marker が含まれるかを調べる。
  const seen = (marker: string): boolean =>
    stripAnsi(terminal.getRawOutput())
      .toLowerCase()
      .includes(marker.toLowerCase());

  /**
   * Poll at `intervalMs`, capturing a frame only when the output actually
   * changed since the last capture (so idle stretches don't bloat the GIF).
   * Stops when `marker` appears, after `maxFrames` captures, or `maxPolls`.
   *
   * 日本語
   * `intervalMs` 間隔でポーリングし、前回の撮影から出力が実際に変化したときだけフレームを撮る
   * （変化の無い区間で GIF が膨らまないように）。
   * `marker` が現れたとき、`maxFrames` 枚撮ったとき、または `maxPolls` 回に達したときに終了する。
   */
  const stream = async (
    marker: string | null,
    opts: { intervalMs: number; maxFrames: number; maxPolls: number },
  ): Promise<void> => {
    let prevLen = -1;
    let captured = 0;
    for (let i = 0; i < opts.maxPolls; i += 1) {
      const len = terminal.getRawOutput().length;
      if (len !== prevLen) {
        await snap('fast');
        prevLen = len;
        captured += 1;
        if (captured >= opts.maxFrames) return;
      }
      if (marker && seen(marker)) return;
      await sleep(opts.intervalMs);
    }
  };

  /** Send a key, let the UI settle, then take a (held) navigation frame. （キーを送り、UI が落ち着くのを待ってから、長めに表示するナビゲーション用フレームを撮る） */
  const press = async (key: string): Promise<void> => {
    await terminal.type(key);
    await terminal.idle(500, 3000);
    await snap('slow');
  };

  try {
    await terminal.spawn('node', [
      'dist/cli.js',
      '--yolo',
      '--auth-type',
      'openai',
      '--model',
      'glm-5.1',
    ]);
    await terminal.waitFor('Type your message', { timeout: 30000 });

    // 【補足】プロンプトは slow（1 文字ずつ 8ms 間隔）で入力し、人間が打っているように見せる。
    await terminal.type(PROMPT, { slow: true, delay: 8 });
    await terminal.idle(400, 4000);
    await terminal.type('\n');

    // ── Phase A: stream team creation + teammate spawning ── （フェーズ A: チーム作成とチームメイト起動をストリーミング撮影）
    // Stop once a teammate's tab has registered (tab bar is up).
    // 日本語: チームメイトのタブが登録された（タブバーが表示された）ら止める。
    await stream('is now running concurrently', {
      intervalMs: 1100,
      maxFrames: 22,
      maxPolls: 45,
    });
    // Give the second parallel spawn + the tab bar a moment to settle.
    // 日本語: 2 人目の並列起動とタブバーが落ち着くまで少し待つ。
    await terminal.idle(1200, 5000);
    // 【補足】下の行末コメントの訳: Main 画面（2 人とも実行中、タブバー表示）。
    await snap('slow'); // Main view: both teammates running, tab bar visible （Main 画面: 2 人とも実行中で、タブバーが見えている）

    // ── Phase B: dive into each teammate's tab and back ── （フェーズ B: 各チームメイトのタブに入って戻る）
    // 【補足】以下の行末コメントの訳（順に）: タブバーにフォーカス（ヒントが「←/→ switch」になる）→
    // 1 人目の画面 → ライブのツール呼び出しの流れをしばらく見せる → 2 人目の画面 →
    // 1 人目に戻る → Main に戻る → タブバーのフォーカスを外す。
    await press(ARROW.down); // focus the tab bar (hint → "←/→ switch") （タブバーにフォーカス（ヒントが「←/→ switch」になる））
    await press(ARROW.right); // first teammate's own view （1 人目のチームメイト専用の画面）
    await sleep(1600);
    await snap('slow'); // linger on their live tool-call stream （ライブのツール呼び出しの流れをしばらく見せる）
    await press(ARROW.right); // second teammate's view （2 人目のチームメイトの画面）
    await sleep(1600);
    await snap('slow');
    await press(ARROW.left); // back to the first teammate （1 人目に戻る）
    await press(ARROW.left); // back to Main （Main に戻る）
    await press(ARROW.up); // release tab-bar focus （タブバーのフォーカスを外す）

    // ── Phase C: stream reports → combined summary → cleanup ── （フェーズ C: 報告 → まとめ → 後片付けをストリーミング撮影）
    // The leader sits idle (no Main-view output) while teammates read
    // their files, so this stretch captures no frames until a report
    // lands. `maxPolls` is therefore the real wall-clock budget: it must
    // outlast the *slowest* scout plus the combined summary and delete,
    // or the GIF cuts off mid-run. ~200 polls (~5min) tolerates glm-5.1's
    // per-teammate latency variance; the loop exits early the instant it
    // sees `deleted`, and idle polls capture no frames, so a generous cap
    // doesn't bloat the GIF.
    //
    // 日本語
    // チームメイトがファイルを読んでいる間、リーダーは待機していて Main 画面に出力が無いので、
    // 報告が届くまでフレームは撮られない。したがって `maxPolls` が実際の経過時間の予算になる:
    // 「最も遅い」チームメイトと、まとめ・削除までを含めて足りる長さでないと、GIF が途中で切れる。
    // 約 200 回（約 5 分）あれば glm-5.1 のチームメイトごとの遅延のばらつきに耐えられる。
    // ループは `deleted` を見た瞬間に早期終了し、変化の無いポーリングではフレームを撮らないので、
    // 上限を大きめにしても GIF は膨らまない。
    await stream('deleted', {
      intervalMs: 1400,
      maxFrames: 40,
      maxPolls: 200,
    });
    await terminal.idle(1500, 8000);
    // 【補足】下の行末コメントの訳: 最終的なまとめの状態（最新の末尾までスクロール済み）。
    await snap('slow'); // final consolidated state (scrolled to live bottom) （最終的なまとめの状態（最新の末尾までスクロール済み））

    const gifPath = generateGif(frames, outputDir);
    console.log(`\n✅ Agent-team demo: ${frames.length} frames`);
    if (gifPath) {
      console.log(`   GIF: ${gifPath}`);
    }
    // 【補足】成功・失敗にかかわらず PTY とブラウザを必ず閉じる。
  } finally {
    await terminal.close();
  }
}

/**
 * Assemble frames into a single looping GIF via ffmpeg (concat demuxer +
 * palettegen). Streaming frames play quickly; navigation frames are held so
 * each tab switch is readable; the final frame lingers so the combined summary
 * can be read before the loop restarts.
 *
 * 日本語
 * ffmpeg（concat demuxer + palettegen）でフレームを 1 本のループ GIF にまとめる。
 * ストリーミング中のフレームは速く流し、ナビゲーションのフレームはタブ切り替えが読めるよう長めに表示し、
 * 最後のフレームはループが最初に戻る前にまとめを読めるよう長く留める。
 */
function generateGif(frames: Frame[], dir: string): string | null {
  if (frames.length === 0) return null;
  const gifPath = join(dir, 'demo.gif');
  const listFile = join(dir, 'frames.txt');
  // 【補足】各フレームの表示秒数: fast 0.5 秒 / slow 1.3 秒 / 最後のフレーム 3 秒。
  const FAST = 0.5;
  const SLOW = 1.3;
  const FINAL_HOLD = 3.0;

  const lines: string[] = [];
  frames.forEach((f, i) => {
    const isLast = i === frames.length - 1;
    const dur = isLast ? FINAL_HOLD : f.hold === 'fast' ? FAST : SLOW;
    lines.push(`file '${f.path}'`, `duration ${dur}`);
  });
  // concat demuxer needs the final frame repeated without a duration.
  // 日本語: concat demuxer の仕様で、最後のフレームを duration なしでもう一度書く必要がある。
  lines.push(`file '${frames[frames.length - 1]!.path}'`);
  writeFileSync(listFile, lines.join('\n'));

  try {
    execSync(
      `ffmpeg -y -f concat -safe 0 -i "${listFile}" ` +
        `-vf "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse" ` +
        `-loop 0 "${gifPath}"`,
      { stdio: 'pipe' },
    );
    return gifPath;
  } catch {
    console.log('   ⚠️  GIF generation requires ffmpeg');
    return null;
  } finally {
    try {
      unlinkSync(listFile);
    } catch {
      // ignore （無視する）
    }
  }
}

// Run only when invoked directly (e.g. `npx tsx scenarios/agent-team-demo.ts`),
// NOT when the scenario-runner's batch loader imports this file looking for a
// ScenarioConfig — this is a driver script, not a declarative scenario.
// 日本語: 直接実行されたとき（例: `npx tsx scenarios/agent-team-demo.ts`）だけ動かす。
// scenario-runner の一括ローダーが ScenarioConfig を探してこのファイルを import したときには動かさない —
// これは駆動スクリプトであって、宣言的シナリオではないから。
// 【補足】Java の `public static void main` に相当する判定。ESM には CommonJS の `require.main === module`
// が無いため、process.argv[1]（実行されたスクリプトのパス）と import.meta.url（このファイルのパス）を比較する。
const invokedDirectly =
  process.argv[1] != null &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
