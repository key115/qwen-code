#!/usr/bin/env npx tsx
/**
 * Deterministic TUI ratchet for SubAgent display rendering.
 *
 * Drives an end-to-end run with a mock OpenAI server that:
 *   1. answers the main loop with an `agent` tool_call dispatching the
 *      built-in `general-purpose` subagent;
 *   2. answers each subagent turn with one `read_file` tool_call against a
 *      known-existing file (`package.json`) so the SubAgent's runtime display
 *      accumulates real tool entries one round-trip at a time;
 *   3. answers the subagent's follow-up turn with a final assistant message;
 *   4. answers the main loop's follow-up turn with another final message.
 *
 * Then we read every byte the PTY produced inside the SubAgent display window
 * and count the ANSI sequences Ink emits when redrawing — clear-terminal
 * triples (`\x1b[2J\x1b[3J\x1b[H`), erase-line, cursor-up.
 *
 * Scope: this is an end-to-end *ratchet*, not a full flicker stress test. It
 * exercises the streaming SubAgent path with a fixed-size terminal, so it
 * does NOT directly cover resize-time flicker (the parent repo's
 * TerminalCapture in this branch lacks a public `resize()` method). The
 * targeted coverage map is:
 *
 *   - Resize-time clear:       AppContainer.test.tsx
 *     ("does not clear the terminal just because width changed")
 *   - Visual-height budgeting: AgentExecutionDisplay.test.tsx
 *     ("keeps the rendered running/completed frame within availableHeight")
 *   - End-to-end byte trail:   *this script* — catches regressions that
 *                              slip past the unit-level assertions.
 *
 * Reference numbers (M2 Pro Mac, 60-col / 18-row terminal, 5 tool calls,
 * compact → default → verbose mode transitions):
 *
 *   With visual-height fix (current):
 *     clearTerminalPair=5, clearScreen=10, eraseLine=434, cursorUp=130
 *   Without the fix (sliceTextByVisualHeight + overhead-aware budget removed):
 *     clearTerminalPair=2, clearScreen=4,  eraseLine=469, cursorUp=134
 *
 * The clear-pair / clear-screen counts go *up* with the fix in this scenario
 * — the new "Showing N visual lines" footer + bounded slicing trigger extra
 * commits to Ink's static area, which are committed pieces of the static
 * area, not flicker churn. The signal that *does* separate fix from no-fix
 * is `eraseLine` — the in-place-update count drops by ~7% because Ink no
 * longer needs to repaint individual rows when the SubAgent display stays
 * inside its assigned slot. That's why this script asserts an upper bound
 * on `eraseLine` in addition to the clear-screen ratchets.
 *
 * Default thresholds are calibrated so the build fails if the visual-height
 * fix is reverted to the old hard-coded behavior:
 *   - eraseLine > 460        → fix is broken (no-fix observed at 469).
 *   - clearTerminalPair > 10 → unrelated regression (e.g. width-driven
 *                              refreshStatic comes back).
 *   - clearScreen > 20       → unrelated regression.
 *
 * Usage:
 *   npm run build && npm run bundle
 *   cd integration-tests/terminal-capture
 *   npx tsx subagent-flicker-regression.ts
 *
 * Useful env:
 *   QWEN_TUI_E2E_REPO=/path/to/qwen-code
 *   QWEN_TUI_E2E_OUT=/tmp/qwen-tui-subagent-flicker
 *   QWEN_TUI_E2E_MAX_CLEAR_PAIRS=10       (default: 10)
 *   QWEN_TUI_E2E_MAX_CLEAR_SCREEN=20      (default: 20)
 *   QWEN_TUI_E2E_MAX_ERASE_LINE=460       (default: 460 — separates fix from
 *                                          no-fix; reverting the fix raises
 *                                          this counter to ~469)
 *   QWEN_TUI_E2E_SUBAGENT_TOOL_CALLS=5
 *
 * 日本語
 * SubAgent 表示の描画に対する、決定的な（毎回同じ結果になる）TUI のラチェット（ratchet: 悪化を許さない上限チェック）。
 *
 * 偽の OpenAI サーバーを相手に end-to-end の実行を行う。偽サーバーは:
 *   1. メインループには、組み込みの `general-purpose` サブエージェントを起動する `agent` ツール呼び出しで応答する
 *   2. サブエージェントの各ターンには、確実に存在するファイル（`package.json`）に対する `read_file` ツール呼び出しを
 *      1 つずつ返す。これで SubAgent の実行中表示に、1 往復ごとに実際のツール項目が積み上がっていく
 *   3. サブエージェントの後続ターンには、最終的なアシスタントメッセージで応答する
 *   4. メインループの後続ターンにも、別の最終メッセージで応答する
 *
 * その後、SubAgent 表示の期間中に PTY が出力した全バイトを読み、Ink が再描画時に出す ANSI シーケンスを数える —
 * 端末クリアの 3 つ組（`\x1b[2J\x1b[3J\x1b[H`）、行消去（erase-line）、カーソル上移動（cursor-up）。
 *
 * 範囲: これは end-to-end の「ラチェット」であり、完全なちらつき（flicker）の負荷テストではない。
 * 固定サイズの端末でストリーミング中の SubAgent 経路を動かすだけなので、リサイズ時のちらつきは直接は
 * カバーしない（このブランチの親リポジトリの TerminalCapture には公開の `resize()` メソッドが無い）。
 * 対象ごとのカバー範囲は次のとおり:
 *   - リサイズ時のクリア:       AppContainer.test.tsx（「幅が変わっただけでは端末をクリアしない」）
 *   - 見た目の高さの予算管理:   AgentExecutionDisplay.test.tsx（「実行中/完了のフレームを availableHeight 内に収める」）
 *   - end-to-end のバイト列:    このスクリプト — 単体レベルの検証をすり抜けた回帰を捕まえる
 *
 * 参考値（M2 Pro Mac、60 桁 × 18 行の端末、ツール呼び出し 5 回、compact → default → verbose のモード遷移）:
 *   見た目の高さの修正あり（現在）: clearTerminalPair=5, clearScreen=10, eraseLine=434, cursorUp=130
 *   修正なし（sliceTextByVisualHeight と、オーバーヘッドを考慮した予算計算を取り除いた場合）:
 *                                   clearTerminalPair=2, clearScreen=4,  eraseLine=469, cursorUp=134
 *
 * このシナリオでは、修正ありの方が clear-pair / clear-screen の回数は「増える」 — 新しい
 * 「Showing N visual lines」のフッターと上限付きの切り出しが、Ink の static 領域への追加コミットを
 * 引き起こすためで、これは static 領域に確定した部分であって、ちらつきによる無駄な再描画ではない。
 * 修正の有無を実際に分けるシグナルは `eraseLine` で、その場更新の回数が約 7% 減る。SubAgent 表示が
 * 割り当てられた枠内に収まっていれば、Ink は個々の行を描き直す必要がなくなるからだ。そのため
 * このスクリプトは clear-screen のラチェットに加えて `eraseLine` の上限も検証する。
 *
 * 既定のしきい値は、見た目の高さの修正が以前のハードコードされた挙動に戻されたらビルドが失敗するよう調整してある:
 *   - eraseLine > 460        → 修正が壊れている（修正なしでは 469 を観測）
 *   - clearTerminalPair > 10 → 無関係の回帰（例: 幅の変化で refreshStatic が走る問題の再発）
 *   - clearScreen > 20       → 無関係の回帰
 *
 * 使い方: 上記のとおり build と bundle の後、このディレクトリで tsx 実行する。
 * 便利な環境変数: 上記のとおり（リポジトリの場所、出力先、各しきい値、サブエージェントのツール呼び出し回数）。
 */

// 【補足】このファイルの役割: SubAgent 表示のちらつき（不要な全画面再描画）に対する回帰チェックの単発スクリプト。
// - terminal-capture.ts の TerminalCapture で実 CLI を 60×18 の狭い端末上で動かし、PTY の生出力を記録する。
// - 偽サーバーの台本でサブエージェントに read_file を 1 回ずつ実行させ、表示が少しずつ伸びる状況を作る。
// - 出力中の ANSI 制御シーケンスの回数を数え、しきい値を超えたら終了コード 1 にする（summary.json などを出力）。
// - 関連する単体テスト: packages/cli の AppContainer.test.tsx、AgentExecutionDisplay.test.tsx。
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TerminalCapture } from './terminal-capture.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
} from '../fake-openai-server.js';

const TERMINAL_COLS = 60;
const TERMINAL_ROWS = 18;
const PROMPT_TEXT = 'Use the general-purpose subagent to inspect package.json';
const SUBAGENT_DESCRIPTION = 'flicker probe';
const SUBAGENT_PROMPT_MARKER = 'SUBAGENT_FLICKER_PROBE';
const SUBAGENT_DONE_MARKER = 'SUBAGENT_FLICKER_DONE';
const MAIN_DONE_MARKER = 'MAIN_FLICKER_DONE';
// 【補足】ESC はエスケープ文字そのもの（文字列比較用）。ESC_PATTERN は正規表現のソース中に書くための
// エスケープ表記（new RegExp に渡すと \u001B として解釈される）。
const ESC = '\u001B';
const ESC_PATTERN = '\\u001B';

// 【補足】数える ANSI シーケンスの種類:
//   clearTerminalPair: 画面クリア＋スクロールバック消去＋カーソルを左上へ（全画面の描き直し）
//   clearScreenCode:   画面クリア系（2J / 3J / c）の個別の出現回数
//   eraseLine:         行消去（ESC[K, ESC[0K〜2K）。Ink がその場で行を書き換えるときに出す
//   cursorUp:          カーソルを n 行上へ（ESC[nA）。Ink が前のフレームの位置へ戻るときに出す
type Counts = {
  clearTerminalPairCount: number;
  clearScreenCodeCount: number;
  eraseLineCount: number;
  cursorUpCount: number;
};

// 【補足】`Counts & {...}` は交差型（intersection type）: Counts のプロパティに追加の項目を合わせた型。
// Java のクラス継承と違い、型の合成だけを行う。
type Summary = Counts & {
  repoRoot: string;
  outputDir: string;
  rawBytes: number;
  subagentDeltaBytes: number;
  finalScreenLines: number;
  subagentToolCalls: number;
  requestCount: number;
  limits: {
    maxClearTerminalPairs: number;
    maxClearScreen: number;
    maxEraseLine: number;
  };
  pass: boolean;
};

// 【補足】環境変数を数値として読む。未設定・空・数値でない場合は既定値を返す。
function envNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// 【補足】部分文字列の出現回数を数える（重ならない数え方）。
function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function countPattern(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function captureCounts(raw: string): Counts {
  return {
    clearTerminalPairCount: countOccurrences(raw, `${ESC}[2J${ESC}[3J${ESC}[H`),
    clearScreenCodeCount:
      countOccurrences(raw, `${ESC}[2J`) +
      countOccurrences(raw, `${ESC}[3J`) +
      countOccurrences(raw, `${ESC}c`),
    eraseLineCount: countPattern(
      raw,
      new RegExp(`${ESC_PATTERN}\\[[0-2]?K`, 'g'),
    ),
    cursorUpCount: countPattern(
      raw,
      new RegExp(`${ESC_PATTERN}\\[[0-9]+A`, 'g'),
    ),
  };
}

// 【補足】メインエージェント 1 回目の応答: general-purpose サブエージェントを起動する agent ツール呼び出し。
// プロンプトに目印（SUBAGENT_PROMPT_MARKER）を入れ、後のリクエストがサブエージェント由来か判定できるようにする。
function buildMainAgentToolCall(packageJsonPath: string): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        'agent',
        {
          description: SUBAGENT_DESCRIPTION,
          prompt: `${SUBAGENT_PROMPT_MARKER}: read ${packageJsonPath} a few times to drive the SubAgent display, then reply with "${SUBAGENT_DONE_MARKER}"`,
          subagent_type: 'general-purpose',
        },
        'call_dispatch_main',
      ),
    ],
    usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
  };
}

// 【補足】サブエージェントの各ターンの応答: package.json の読む位置を少しずつ変えた read_file を 1 つだけ返す。
function buildSubagentSingleToolCall(
  packageJsonPath: string,
  index: number,
): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        'read_file',
        {
          absolute_path: packageJsonPath,
          offset: index * 2,
          limit: 6,
        },
        `call_subagent_read_${index}`,
      ),
    ],
    usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
  };
}

function buildSubagentFinal(): FakeOpenAIResponse {
  return {
    content: SUBAGENT_DONE_MARKER,
    usage: { prompt_tokens: 80, completion_tokens: 8, total_tokens: 88 },
  };
}

function buildMainFinal(): FakeOpenAIResponse {
  return {
    content: MAIN_DONE_MARKER,
    usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 },
  };
}

function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return content === undefined ? '' : JSON.stringify(content);
}

// 【補足】リクエストの system / user メッセージの内容を連結して返す（サブエージェント判定用）。
function roleContentMessages(body: Record<string, unknown>): string {
  const messages = body['messages'];
  if (!Array.isArray(messages)) {
    return '';
  }

  return messages
    .filter(
      (message): message is Record<string, unknown> =>
        typeof message === 'object' && message !== null,
    )
    .filter(
      (message) => message['role'] === 'system' || message['role'] === 'user',
    )
    .map((message) => messageText(message['content']))
    .join('\n');
}

// 【補足】台本付きの偽 OpenAI サーバーを起動する。メインとサブエージェントのターン数を別々に数え、
// それぞれの段階に応じた応答を返す。QWEN_TUI_E2E_VERBOSE=1 でリクエストのログを出す。
function startSubagentFakeOpenAIServer(
  packageJsonPath: string,
  subagentToolCalls: number,
): ReturnType<typeof startFakeOpenAIServer> {
  let mainTurnCount = 0;
  let subagentTurnCount = 0;

  const verbose = process.env['QWEN_TUI_E2E_VERBOSE'] === '1';
  const log = (...args: unknown[]) => {
    if (verbose) {
      console.error('[fake-openai]', ...args);
    }
  };

  return startFakeOpenAIServer(({ body, requestIndex }) => {
    const bodyText = JSON.stringify(body);
    log('request', requestIndex + 1, 'first 200:', bodyText.slice(0, 200));
    // SubAgent loop is identified by the marker we planted in the prompt.
    // Main-loop tool-call arguments and tool results can also contain the
    // marker, so only `system`/`user` content participates in this check.
    // 日本語: SubAgent のループは、プロンプトに仕込んだ目印で識別する。メインループのツール呼び出し引数や
    // ツール結果にも目印が含まれうるので、この判定には `system`/`user` の内容だけを使う。
    const roleContent = roleContentMessages(body);
    const isSubagentLoop =
      roleContent.includes('general-purpose agent') &&
      roleContent.includes(SUBAGENT_PROMPT_MARKER);

    const isStream = body['stream'] === true;

    if (isSubagentLoop) {
      subagentTurnCount += 1;
      log('subagent turn', subagentTurnCount, 'stream', isStream);
      // Emit one tool_call per turn so the SubAgent display has to commit
      // and re-render between roundtrips. Sending all tool_calls in a
      // single response lets the CLI batch the renders and hides the
      // streaming-flicker pattern we want to expose.
      // 日本語: 1 ターンにつきツール呼び出しを 1 つだけ出して、往復ごとに SubAgent 表示が確定・再描画
      // しなければならないようにする。全ツール呼び出しを 1 回の応答で送ると CLI が描画をまとめてしまい、
      // 暴きたいストリーミング時のちらつきのパターンが隠れてしまう。
      if (subagentTurnCount <= subagentToolCalls) {
        return buildSubagentSingleToolCall(packageJsonPath, subagentTurnCount);
      }
      return buildSubagentFinal();
    }

    mainTurnCount += 1;
    log('main turn', mainTurnCount, 'stream', isStream);
    if (mainTurnCount === 1) {
      return buildMainAgentToolCall(packageJsonPath);
    }
    return buildMainFinal();
  });
}

function qwenArgs(baseUrl: string): string[] {
  // NOTE: --bare is intentionally omitted. Bare mode hard-codes the registered
  // tool set to read_file / edit / shell, which means the model's `agent`
  // tool_call is rejected as "Tool not found in registry" and the SubAgent
  // path never runs. Instead we redirect HOME to a scratch dir below so the
  // child process doesn't pick up real user settings.
  // 日本語: 注意: --bare は意図的に付けない。bare モードは登録ツールを read_file / edit / shell に固定するので、
  // モデルの `agent` ツール呼び出しが「Tool not found in registry」で拒否され、SubAgent の経路が一度も動かない。
  // 代わりに下で HOME を一時ディレクトリへ向け、子プロセスが実際のユーザー設定を拾わないようにしている。
  return [
    'dist/cli.js',
    '--approval-mode',
    'yolo',
    '--auth-type',
    'openai',
    '--openai-api-key',
    'dummy',
    '--openai-base-url',
    baseUrl,
    '--model',
    'dummy',
  ];
}

async function main(): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const defaultRepoRoot = resolve(scriptDir, '../..');
  const repoRoot = resolve(process.env['QWEN_TUI_E2E_REPO'] ?? defaultRepoRoot);
  const defaultOut = join(
    tmpdir(),
    'qwen-tui-subagent-flicker',
    basename(repoRoot),
  );
  const outputDir = resolve(process.env['QWEN_TUI_E2E_OUT'] ?? defaultOut);
  const maxClearPairs = envNumber('QWEN_TUI_E2E_MAX_CLEAR_PAIRS', 10);
  const maxClearScreen = envNumber('QWEN_TUI_E2E_MAX_CLEAR_SCREEN', 20);
  // The eraseLine ceiling is the metric that actually distinguishes the
  // visual-height fix from no-fix. With the fix in place we observe ~434;
  // reverting to the old hard-coded budget pushes it to ~469. 460 sits in
  // between so a full regression trips the ratchet.
  // 日本語: eraseLine の上限こそが、見た目の高さの修正あり/なしを実際に区別する指標。修正ありでは約 434、
  // 以前のハードコードされた予算に戻すと約 469 になる。460 はその中間なので、完全な回帰ならラチェットに引っかかる。
  const maxEraseLine = envNumber('QWEN_TUI_E2E_MAX_ERASE_LINE', 460);
  const subagentToolCalls = envNumber('QWEN_TUI_E2E_SUBAGENT_TOOL_CALLS', 5);
  const packageJsonPath = join(repoRoot, 'package.json');

  if (existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true });
  }
  mkdirSync(outputDir, { recursive: true });

  const fakeServer = await startSubagentFakeOpenAIServer(
    packageJsonPath,
    subagentToolCalls,
  );
  console.error('[fake-openai] baseUrl =', fakeServer.baseUrl);

  // Sandbox HOME to keep ~/.qwen settings out of the run. （~/.qwen の設定が実行に混ざらないよう HOME を隔離する）
  const homeDir = join(outputDir, 'home');
  mkdirSync(homeDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT: '1',
    QWEN_CODE_NO_RELAUNCH: '1',
    // Intentionally NOT setting QWEN_CODE_SIMPLE so the agent tool stays in
    // the registry — see comment in qwenArgs() above.
    // 日本語: QWEN_CODE_SIMPLE は意図的に設定しない。agent ツールを登録済みのままにするため — 上の qwenArgs() のコメント参照。
    QWEN_SANDBOX: 'false',
    TERM: 'xterm-256color',
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
  delete env['NO_COLOR'];
  delete env['QWEN_CODE_SIMPLE'];
  // OpenAI SDK / undici routes through HTTP_PROXY even when NO_PROXY lists
  // 127.0.0.1, so the fake-server traffic would go to the corp proxy instead
  // of our loopback. Strip every proxy variable so the child process talks
  // straight to the fake server.
  // 日本語: OpenAI SDK / undici は、NO_PROXY に 127.0.0.1 があっても HTTP_PROXY を経由してしまうので、
  // 偽サーバーへの通信がループバックではなく社内プロキシに行ってしまう。プロキシ関連の変数をすべて消して、
  // 子プロセスが偽サーバーと直接通信するようにする。
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
  ]) {
    delete env[key];
  }

  const terminal = await TerminalCapture.create({
    cols: TERMINAL_COLS,
    rows: TERMINAL_ROWS,
    cwd: repoRoot,
    outputDir,
    title: 'subagent flicker regression',
    theme: 'github-dark',
    chrome: false,
    fontSize: 14,
    env,
  });

  try {
    await terminal.spawn('node', qwenArgs(fakeServer.baseUrl));
    await terminal.waitFor('Type your message', { timeout: 30000 });

    // 【補足】プロンプト送信前の出力長を記録し、以降に出た分（SubAgent 表示の期間）だけを数える。
    const rawBefore = terminal.getRawOutput().length;

    // Mirror the official scenario-runner: type the body first, let the input
    // area settle, then send Enter as its own write so the CLI sees a single
    // submit keypress instead of bulk paste.
    // 日本語: 公式の scenario-runner と同じ手順: 本文を先に入力して入力欄を落ち着かせ、Enter は別の書き込みで送る。
    // こうすると CLI は一括の貼り付けではなく、1 回の送信キー入力として受け取る。
    await terminal.type(PROMPT_TEXT, { slow: true, delay: 12 });
    await terminal.idle(400, 4000);
    await terminal.type('\n');

    // As soon as the SubAgent display materialises, expand to "default" then
    // "verbose" so the tool-call list is fully rendered. This is where the
    // height-bounded slicing matters — without the fix, soft wraps caused by
    // the narrow column count make every new tool_call shift the rendered
    // height and Ink commits a fresh full-screen draw.
    // 日本語: SubAgent 表示が現れたらすぐ「default」、続いて「verbose」に展開して、ツール呼び出しの一覧を
    // 全部描画させる。ここが高さ上限付きの切り出しが効く場面だ — 修正がないと、狭い桁数による折り返しのせいで
    // 新しいツール呼び出しのたびに描画の高さがずれ、Ink が全画面の描き直しを確定してしまう。
    // 【補足】下の type('') の中身は見えない制御文字（Ctrl+E = \x05、Ctrl+F = \x06）。行末コメントの訳: Ctrl+E → default、Ctrl+F → verbose。
    await terminal.waitFor('flicker probe', { timeout: 30000 });
    await terminal.type(''); // Ctrl+E → default （default 表示に切り替える）
    await terminal.idle(150, 1000);
    await terminal.type(''); // Ctrl+F → verbose （verbose 表示に切り替える）

    // Wait for the SubAgent run to finish — main loop's final assistant
    // message lands once the subagent reports done and the parent's tool
    // result is returned. If anything stalls, idle() will time out and we
    // still capture whatever raw bytes accumulated.
    // 日本語: SubAgent の実行完了を待つ — サブエージェントが完了を報告し、親にツール結果が返されると、
    // メインループの最終メッセージが届く。どこかで止まった場合は待機がタイムアウトするが、それまでに
    // 溜まった生バイトは取得できる。
    // 【注意: 実装との差異】実装の waitFor() はタイムアウト時に例外を投げるので、その場合は以降の集計は行われない。
    await terminal.waitFor(MAIN_DONE_MARKER, { timeout: 60000 });
    await terminal.idle(1500, 5000);

    const raw = terminal.getRawOutput();
    const subagentDelta = raw.slice(rawBefore);
    const counts = captureCounts(subagentDelta);
    const finalScreen = await terminal.getScreenText();
    // 【補足】3 つの指標がすべて上限以下なら合格。結果は summary.json、最終画面、生の ANSI ログとしてファイルに残す。
    const pass =
      counts.clearTerminalPairCount <= maxClearPairs &&
      counts.clearScreenCodeCount <= maxClearScreen &&
      counts.eraseLineCount <= maxEraseLine;

    const summary: Summary = {
      repoRoot,
      outputDir,
      rawBytes: raw.length,
      subagentDeltaBytes: subagentDelta.length,
      ...counts,
      finalScreenLines: finalScreen.split('\n').length,
      subagentToolCalls,
      requestCount: fakeServer.requests.length,
      limits: {
        maxClearTerminalPairs: maxClearPairs,
        maxClearScreen,
        maxEraseLine,
      },
      pass,
    };

    writeFileSync(
      join(outputDir, 'summary.json'),
      JSON.stringify(summary, null, 2),
    );
    writeFileSync(join(outputDir, 'final.screen.txt'), finalScreen);
    writeFileSync(join(outputDir, 'subagent.raw.ansi.log'), subagentDelta);

    console.log(JSON.stringify(summary, null, 2));

    // 【補足】process.exit() ではなく exitCode を設定し、finally の後片付けを終えてから終了コード 1 で終わらせる。
    if (!pass) {
      process.exitCode = 1;
    }
  } finally {
    await terminal.close();
    await fakeServer.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
