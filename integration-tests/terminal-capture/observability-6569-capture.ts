#!/usr/bin/env npx tsx
/**
 * PR #6580 evidence capture — subagent observability (issue #6569).
 *
 * Drives two deterministic scenarios against a fake OpenAI server and
 * captures PNG screenshots for the PR's Before/After section:
 *
 *   detail  (yolo): the subagent performs 11 read_file calls, then runs a
 *           long shell command that sleeps. While it sleeps we open the
 *           background-tasks dialog detail view and capture:
 *             - Progress rows (5 truncated on main vs 10 + wrapped live
 *               row on the branch)
 *             - Transcript section (branch only)
 *   approval (default approval mode): the subagent performs 2 read_file
 *           calls, then a shell command that parks an approval. We capture
 *           the inline "Approval requested by" banner (bare on main vs
 *           with prior-call context lines on the branch).
 *
 * Usage:
 *   npm run build && npm run bundle
 *   cd integration-tests/terminal-capture
 *   npx tsx observability-6569-capture.ts <detail|approval> <outputDir> <label>
 *
 * 日本語
 * PR #6580 の証拠画像の撮影スクリプト — サブエージェントの可観測性（issue #6569）。
 *
 * 偽の OpenAI サーバーに対して決定的な（毎回同じ結果になる）2 つのシナリオを実行し、
 * PR の Before/After 欄に載せる PNG スクリーンショットを撮る:
 *
 *   detail（yolo モード）: サブエージェントが read_file を 11 回呼び、続いて sleep を含む長い
 *           シェルコマンドを実行する。sleep の間にバックグラウンドタスクのダイアログの詳細画面を開いて撮影する:
 *             - Progress 行（main ブランチでは 5 行で切り詰め、PR ブランチでは 10 行＋折り返されたライブ行）
 *             - Transcript セクション（PR ブランチのみ）
 *   approval（既定の承認モード）: サブエージェントが read_file を 2 回呼び、続いて承認待ちで止まる
 *           シェルコマンドを実行する。インラインの "Approval requested by" バナーを撮影する
 *           （main ではバナーのみ、PR ブランチではそれまでの呼び出しの文脈行が付く）。
 *
 * 使い方: 上記のとおり build と bundle の後、<detail|approval> <出力先> <ラベル> を指定して実行する。
 * 【補足】ラベルは "before" / "after" のように付け、main ブランチと PR ブランチでそれぞれ実行して比較する想定【推測】。
 */

// 【補足】このファイルの役割: PR 用の比較画像を作るための単発スクリプト（vitest のテストではない）。
// - fake-openai-server.js の偽サーバーが、メインエージェントとサブエージェントそれぞれに台本どおり応答する。
// - terminal-capture.ts の TerminalCapture で実 CLI（dist/cli.js）を擬似端末上で動かし、画面を PNG とテキストで保存する。
// - 撮影対象の UI は packages/cli/src/ui/components/background-view 周辺（LiveAgentPanel・詳細画面・承認バナー）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalCapture } from './terminal-capture.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
} from '../fake-openai-server.js';

const COLS = 100;
const ROWS = 34;
// 【補足】SUBAGENT_MARKER はサブエージェントへのプロンプトに埋め込む目印で、偽サーバーが
// 「このリクエストはサブエージェントからか」を判定するのに使う。*_DONE は各エージェントの最終応答。
const SUBAGENT_MARKER = 'OBSERVABILITY_6569_PROBE';
const SUBAGENT_DONE = 'OBSERVABILITY_6569_SUBAGENT_DONE';
const MAIN_DONE = 'OBSERVABILITY_6569_MAIN_DONE';
const DOWN_ARROW = '[B'; // 【補足】ESC 文字（\x1b、表示されない制御文字）＋ "[B" = 下矢印キー

// Long enough to exceed the detail view's content width (~96 cols) so the
// live-row wrap vs truncate difference is visible, and slow enough (sleep)
// to give the capture flow a stable window.
// 日本語: 詳細画面の内容幅（約 96 桁）を超える長さにして、ライブ行の「折り返し」と「切り詰め」の違いが
// 見えるようにし、かつ sleep で遅くして撮影フローに安定した時間を与える。
const LONG_COMMAND =
  'git log --format="%h %an %ad %s" --date=iso --since="6 months ago" -- ' +
  'packages/core/src/agents packages/cli/src/ui/components/background-view ' +
  '> /dev/null && sleep 45 && echo LONG_COMMAND_FINISHED';

// 【補足】サブエージェント用の応答: package.json を少しずつ位置をずらして読む read_file ツール呼び出し。
// usage（トークン数）も返し、UI のトークン表示が現実的になるようにしている。
function subagentRead(
  packageJsonPath: string,
  index: number,
): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        'read_file',
        { file_path: packageJsonPath, offset: index * 3, limit: 5 },
        `call_sub_read_${index}`,
      ),
    ],
    usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
  };
}

// 【補足】サブエージェント用の応答: 長いシェルコマンド（LONG_COMMAND）を実行させるツール呼び出し。
function subagentShell(): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        'run_shell_command',
        { command: LONG_COMMAND, description: 'Scan recent agent history' },
        'call_sub_shell',
      ),
    ],
    usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
  };
}

// 【補足】メッセージの content は文字列か、パーツの配列などの構造体。文字列でなければ JSON 化して検索できるようにする。
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  return content === undefined ? '' : JSON.stringify(content);
}

// 【補足】リクエスト本文の system / user メッセージを連結して返す。偽サーバーがサブエージェントかどうかを判定するのに使う。
// `(m): m is Record<string, unknown>` は型ガード（type guard）: filter 後の要素型を絞り込む TypeScript の構文。
function roleContent(body: Record<string, unknown>): string {
  const messages = body['messages'];
  if (!Array.isArray(messages)) return '';
  return messages
    .filter(
      (m): m is Record<string, unknown> => typeof m === 'object' && m !== null,
    )
    .filter((m) => m['role'] === 'system' || m['role'] === 'user')
    .map((m) => messageText(m['content']))
    .join('\n');
}

// 【補足】処理の流れ:
//   1. 引数（シナリオ名・出力先・ラベル）を検証
//   2. 偽サーバーを起動（メインは 1 回目に agent ツールでサブエージェントを起動し、2 回目以降は完了応答）
//   3. 隔離した HOME とプロキシ無しの環境変数で CLI を起動
//   4. プロンプトを入力し、シナリオごとに UI 操作と撮影を行う
//   5. finally で端末と偽サーバーを必ず閉じる
async function main(): Promise<void> {
  const scenario = process.argv[2];
  const outputDir = resolve(process.argv[3] ?? '/tmp/obs-6569');
  const label = process.argv[4] ?? 'run';
  if (scenario !== 'detail' && scenario !== 'approval') {
    throw new Error(
      'usage: observability-6569-capture.ts <detail|approval> <outputDir> <label>',
    );
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../..');
  const packageJsonPath = join(repoRoot, 'package.json');
  const readCalls = scenario === 'detail' ? 11 : 2;

  let mainTurns = 0;
  let subTurns = 0;
  // 【補足】偽サーバーの台本。サブエージェントのリクエストなら subTurns を数え、
  // 1〜readCalls 回目は read_file、その次はシェル、それ以降は完了応答を返す。
  // サブエージェントの判定は「general-purpose agent（サブエージェントのシステムプロンプト）」と目印の両方を含むか。
  const fakeServer = await startFakeOpenAIServer(({ body }) => {
    const rc = roleContent(body);
    const isSubagent =
      rc.includes('general-purpose agent') && rc.includes(SUBAGENT_MARKER);
    if (isSubagent) {
      subTurns += 1;
      if (subTurns <= readCalls) return subagentRead(packageJsonPath, subTurns);
      if (subTurns === readCalls + 1) return subagentShell();
      return {
        content: SUBAGENT_DONE,
        usage: { prompt_tokens: 80, completion_tokens: 8, total_tokens: 88 },
      };
    }
    mainTurns += 1;
    if (mainTurns === 1) {
      return {
        toolCalls: [
          fakeToolCall(
            'agent',
            {
              description: 'Audit agent runtime sources',
              prompt: `${SUBAGENT_MARKER}: read ${packageJsonPath} several times, then run the scan command, then reply "${SUBAGENT_DONE}"`,
              subagent_type: 'general-purpose',
            },
            'call_dispatch_main',
          ),
        ],
        usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
      };
    }
    return {
      content: MAIN_DONE,
      usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 },
    };
  });

  const homeDir = join(outputDir, 'home');
  mkdirSync(homeDir, { recursive: true });

  // 【補足】CLI 用の環境変数。色出力を強制し、同期出力（synchronized output）・再起動（relaunch）・サンドボックスを無効化し、
  // HOME を出力先の下に隔離する。NO_COLOR やプロキシ関連の変数は削除して、偽サーバー（localhost）に直接つながるようにする。
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT: '1',
    QWEN_CODE_NO_RELAUNCH: '1',
    QWEN_SANDBOX: 'false',
    TERM: 'xterm-256color',
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
  delete env['NO_COLOR'];
  delete env['QWEN_CODE_SIMPLE'];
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
    cols: COLS,
    rows: ROWS,
    cwd: repoRoot,
    outputDir,
    title: `qwen-code — subagent observability (${label})`,
    theme: 'github-dark',
    chrome: true,
    fontSize: 14,
    env,
  });

  // 【補足】detail は yolo（ツール実行を確認なしで許可）、approval は default（確認が必要）で起動する。
  const approvalMode = scenario === 'detail' ? 'yolo' : 'default';
  try {
    await terminal.spawn('node', [
      'dist/cli.js',
      '--approval-mode',
      approvalMode,
      '--auth-type',
      'openai',
      '--openai-api-key',
      'dummy',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--model',
      'dummy',
    ]);
    // The composer placeholder doesn't reach the raw PTY stream as one
    // contiguous string at wider terminal sizes, so key readiness off the
    // footer (model name) plus an idle window instead.
    // 日本語: 広い端末サイズでは入力欄のプレースホルダーが生の PTY ストリームに連続した 1 つの文字列として
    // 現れないので、代わりにフッター（モデル名 "dummy"）の表示とアイドル時間で準備完了を判断する。
    await terminal.waitFor('dummy', { timeout: 30000 });
    await terminal.idle(1200, 15000);

    await terminal.type(
      'Use the general-purpose subagent to audit the agent runtime sources',
      { slow: true, delay: 8 },
    );
    await terminal.idle(400, 4000);
    await terminal.type('\n');

    if (scenario === 'detail') {
      // The long shell command's activity label reaches the LiveAgentPanel
      // once the subagent starts executing it; from then we have ~45s.
      // 日本語: サブエージェントが長いシェルコマンドの実行を始めると、その動作ラベルが LiveAgentPanel に出る。
      // そこから約 45 秒（sleep 45）の猶予がある。
      try {
        // The panel truncates the activity row, so wait on the command's
        // head (always visible) rather than its tail.
        // 日本語: パネルは動作行を切り詰めるので、末尾ではなく（常に見える）コマンドの先頭で待つ。
        await terminal.waitFor('git log --format', { timeout: 60000 });
      } catch (err) {
        // 【補足】タイムアウト時はデバッグ用に画面を撮影し、リクエスト数と画面テキストを出力してから再スローする。
        await terminal.capture(`${label}-timeout-debug.png`);
        console.error(
          `[debug] server requests=${fakeServer.requests.length} mainTurns=${mainTurns} subTurns=${subTurns}`,
        );
        console.error('[debug] screen:\n' + (await terminal.getScreenText()));
        throw err;
      }
      await terminal.idle(800, 5000);
      await terminal.capture(`${label}-panel.png`);
      // 【補足】PNG に加えて画面テキストも .txt で保存する（PR で内容を文字で確認できるように）。
      writeFileSync(
        join(outputDir, `${label}-panel.txt`),
        await terminal.getScreenText(),
      );
      // Down focuses the live panel (row 0 = main), a second Down selects
      // the agent row, Enter opens its detail view.
      // 日本語: 1 回目の下矢印でライブパネルにフォーカス（0 行目 = main）、2 回目でエージェントの行を選び、
      // Enter でその詳細画面を開く。
      await terminal.type(DOWN_ARROW, { delay: 600 });
      await terminal.type(DOWN_ARROW, { delay: 600 });
      await terminal.type('\r', { delay: 1000 });
      await terminal.idle(800, 5000);
      await terminal.capture(`${label}-detail.png`);
      writeFileSync(
        join(outputDir, `${label}-detail.txt`),
        await terminal.getScreenText(),
      );
    } else {
      // Default mode gates the Agent tool launch itself first — approve it
      // so the subagent starts; its read_file calls are auto-allowed and
      // the shell call then parks the subagent-side approval we're after.
      // 日本語: 既定モードでは、まず Agent ツールの起動そのものが承認待ちになる — それを承認して
      // サブエージェントを開始させる。サブエージェントの read_file は自動で許可され、その後のシェル呼び出しが
      // 目的のサブエージェント側の承認待ちを発生させる。
      await terminal.waitFor('Do you want to proceed', { timeout: 30000 });
      await terminal.idle(600, 5000);
      await terminal.type('\r', { delay: 500 });
      try {
        await terminal.waitFor('Approval requested', { timeout: 60000 });
      } catch (err) {
        await terminal.capture(`${label}-approval-timeout.png`);
        console.error(
          `[debug] requests=${fakeServer.requests.length} mainTurns=${mainTurns} subTurns=${subTurns}`,
        );
        console.error('[debug] screen:\n' + (await terminal.getScreenText()));
        throw err;
      }
      await terminal.idle(800, 5000);
      await terminal.capture(`${label}-approval.png`);
      writeFileSync(
        join(outputDir, `${label}-approval.txt`),
        await terminal.getScreenText(),
      );
    }
    console.log(`[capture] ${scenario}/${label} done`);
  } finally {
    // 【補足】close() が失敗しても偽サーバーの停止は必ず行うよう、catch で握りつぶしている。
    await terminal.close().catch(() => {});
    await fakeServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
