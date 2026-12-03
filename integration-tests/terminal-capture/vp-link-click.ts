#!/usr/bin/env npx tsx
/**
 * E2E visual + behavioral regression for VP-mode native mouse parity.
 *
 * Spawns the bundled CLI against a fake OpenAI server that replies with a
 * markdown link, then injects raw SGR mouse bytes while the app is in
 * Virtualized History with mouse tracking on:
 *   - a plain left-click on the link label opens the URL (recorded via a
 *     BROWSER wrapper script);
 *   - a right-click on the link label raises the in-app context menu;
 *   - Escape dismisses the menu.
 *
 * Run after build:
 *   npx tsx integration-tests/terminal-capture/vp-link-click.ts
 *
 * 日本語
 * VP モード（Virtualized History: 仮想化された履歴表示）での、ネイティブなマウス操作との同等性（parity）を確かめる
 * E2E の見た目＋挙動の回帰テスト。
 *
 * バンドル済みの CLI を、Markdown のリンクを返す偽 OpenAI サーバーに接続して起動し、アプリが
 * マウストラッキング有効の Virtualized History 状態にある間に、生の SGR マウスのバイト列を注入する:
 *   - リンクのラベルを普通に左クリックすると URL が開かれる（BROWSER のラッパースクリプトで記録する）
 *   - リンクのラベルを右クリックすると、アプリ内のコンテキストメニューが出る
 *   - Escape でメニューが閉じる
 *
 * ビルド後に上記のコマンドで実行する。
 */

// 【補足】このファイルの役割: 端末内でリンクをクリックしたときの動作を確かめる単発の回帰スクリプト（vitest ではない）。
// - terminal-capture.ts の TerminalCapture で実 CLI を起動し、画面テキストからリンクの位置（行・桁）を探す。
// - その位置に SGR 形式のマウスイベント（ESC[<ボタン;桁;行M/m）を PTY に書き込んでクリックを再現する。
// - 環境変数 BROWSER を記録用スクリプトに差し替え、CLI が開こうとした URL をファイルに書かせて検証する
//   （実際のブラウザは起動しない）。合否は summary.json と終了コードで返す。
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalCapture } from './terminal-capture.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';

const TERMINAL_COLS = 120;
const TERMINAL_ROWS = 40;
const LINK_LABEL = 'Example Domain';
const LINK_URL = 'https://example.com/';
const RESPONSE = `See [${LINK_LABEL}](${LINK_URL}) for details.`;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(scriptDir, '../..');
const repoRoot = resolve(process.env['QWEN_TUI_E2E_REPO'] ?? defaultRepoRoot);
const outputDir = resolve(
  process.env['QWEN_TUI_E2E_OUT'] ??
    join(tmpdir(), 'qwen-vp-link-click', basename(repoRoot)),
);
// 【補足】既定では合格を期待する。'false' にすると不合格を期待する（修正前のコードで不具合を再現確認する用）。
const expectedPass = process.env['QWEN_TUI_E2E_EXPECT_PASS'] !== 'false';

function qwenArgs(baseUrl: string): string[] {
  return [
    'dist/cli.js',
    '--no-chat-recording',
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 【補足】画面テキストを下の行から探して、リンクラベルの中央の位置を返す。
// 端末のマウス座標は 1 始まりなので、0 始まりのインデックスに +1 している。見つからなければ null。
function findLabelPosition(
  screenText: string,
): { col: number; row: number } | null {
  const lines = screenText.split('\n');
  for (let rowIndex = lines.length - 1; rowIndex >= 0; rowIndex--) {
    const line = lines[rowIndex] ?? '';
    const index = line.indexOf(LINK_LABEL);
    if (index !== -1) {
      const mid = Math.floor(LINK_LABEL.length / 2);
      return { col: index + mid + 1, row: rowIndex + 1 };
    }
  }
  return null;
}

// 【補足】SGR 拡張マウスモードのイベント文字列を作る。形式は ESC[<ボタン;桁;行 に、押下なら 'M'、離したら 'm'。
// ボタン番号: 0 = 左、2 = 右。xterm 系の端末がアプリに送るのと同じバイト列を PTY に直接書き込むことで、
// 実際のマウスクリックを再現する。
function sgrMouse(
  button: number,
  col: number,
  row: number,
  release: boolean,
): string {
  const trailing = release ? 'm' : 'M';
  return `\x1b[<${button};${col};${row}${trailing}`;
}

async function main(): Promise<void> {
  if (existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true });
  }
  mkdirSync(outputDir, { recursive: true });

  const fakeServer = await startFakeOpenAIServer(() => ({
    content: RESPONSE,
    usage: {
      prompt_tokens: 24,
      completion_tokens: 16,
      total_tokens: 40,
    },
  }));

  const homeDir = join(outputDir, 'home');
  mkdirSync(homeDir, { recursive: true });

  // Browser wrapper that records the URL passed by openBrowserSecurely(). （openBrowserSecurely() が渡す URL を記録するブラウザのラッパー）
  // 【補足】CLI は環境変数 BROWSER のコマンドに URL を引数として渡してブラウザを開く。ここでは
  // 「最後の引数（URL）を LINK_RECORD_FILE に書くだけ」の Node.js スクリプトを作り、BROWSER に指定する。
  const linkRecordFile = join(outputDir, 'opened-link.txt');
  const browserWrapper = join(outputDir, 'record-browser.cjs');
  writeFileSync(
    browserWrapper,
    `const fs = require('fs');\n` +
      `const url = process.argv[process.argv.length - 1];\n` +
      `fs.writeFileSync(process.env.LINK_RECORD_FILE, url);\n`,
  );

  // 【補足】NO_COLOR・プロキシ関連に加え、CI 系の環境変数も削除する。CI 環境と判定されると
  // CLI が対話的な機能（マウスやブラウザ起動など）を抑止する可能性があるため【推測】。
  const baseEnv = { ...process.env };
  delete baseEnv['NO_COLOR'];
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'CI',
    'CONTINUOUS_INTEGRATION',
  ]) {
    delete baseEnv[key];
  }

  // 【補足】FORCE_HYPERLINK=1 で端末ハイパーリンク（OSC 8）の出力を強制する【推測】。
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    BROWSER: `node ${browserWrapper}`,
    LINK_RECORD_FILE: linkRecordFile,
    FORCE_COLOR: '1',
    FORCE_HYPERLINK: '1',
    HOME: homeDir,
    NODE_NO_WARNINGS: '1',
    QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT: '1',
    QWEN_CODE_NO_RELAUNCH: '1',
    QWEN_SANDBOX: 'false',
    TERM: 'xterm-256color',
    USERPROFILE: homeDir,
  };

  const terminal = await TerminalCapture.create({
    chrome: true,
    cols: TERMINAL_COLS,
    cwd: repoRoot,
    env,
    fontSize: 14,
    outputDir,
    rows: TERMINAL_ROWS,
    theme: 'dracula',
    title: 'qwen-code — VP link click',
  });

  const screenshots: string[] = [];
  let linkOpened = false;
  try {
    await terminal.spawn('node', qwenArgs(fakeServer.baseUrl));
    await terminal.waitFor('Type your message', { timeout: 30000 });

    await terminal.type('Reply with the example link.\n');
    await terminal.waitFor(LINK_LABEL, { timeout: 30000 });
    await terminal.idle(500, 10000);

    const screenText = await terminal.getScreenText();
    const pos = findLabelPosition(screenText);
    if (!pos) {
      throw new Error(
        `Could not locate "${LINK_LABEL}" on screen.\nLast screen:\n${screenText}`,
      );
    }
    console.log(`🔗 link label at col=${pos.col}, row=${pos.row}`);

    screenshots.push(await terminal.capture('01-link-visible.png'));

    // Plain left-click on the link should open it after the multi-click window.
    // 日本語: リンクを普通に左クリックすると、マルチクリック（ダブルクリック等）の判定時間が過ぎた後に開かれるはず。
    // 【補足】そのため押下・解放の後に 900ms 待ってから、記録ファイルの有無を確認する。
    await terminal.type(sgrMouse(0, pos.col, pos.row, false));
    await terminal.type(sgrMouse(0, pos.col, pos.row, true));
    await sleep(900);

    if (existsSync(linkRecordFile)) {
      const recorded = readFileSync(linkRecordFile, 'utf8');
      linkOpened = recorded === LINK_URL;
      console.log(`📂 BROWSER wrapper recorded: ${recorded}`);
    }
    screenshots.push(await terminal.capture('02-after-left-click.png'));

    // Right-click on the link label should raise the in-app context menu.
    // 日本語: リンクのラベルを右クリックすると、アプリ内のコンテキストメニューが出るはず。
    await terminal.type(sgrMouse(2, pos.col, pos.row, false));
    await terminal.type(sgrMouse(2, pos.col, pos.row, true));
    await sleep(300);
    screenshots.push(await terminal.capture('03-context-menu-open.png'));

    // Escape dismisses the menu.
    // 日本語: Escape でメニューを閉じる。
    await terminal.type('\x1b');
    await sleep(300);
    screenshots.push(await terminal.capture('04-context-menu-closed.png'));

    screenshots.push(await terminal.captureFull('05-full-flow.png'));

    // 【補足】合格条件: 偽サーバーにリクエストが届き、かつ左クリックで正しい URL が開かれたこと。
    // 右クリックのメニューはスクリーンショットでの目視確認のみで、自動判定はしていない。
    const pass = fakeServer.requests.length > 0 && linkOpened;
    const summary = {
      repoRoot,
      outputDir,
      requestCount: fakeServer.requests.length,
      linkOpened,
      screenshots,
      pass,
      expectedPass,
    };
    writeFileSync(
      join(outputDir, 'summary.json'),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    console.log(JSON.stringify(summary, null, 2));

    // 【補足】期待（expectedPass）と結果が違えばエラーにして終了コード 1 にする。
    if (pass !== expectedPass) {
      throw new Error(
        `Expected pass=${expectedPass} but observed pass=${pass}. ` +
          `See ${join(outputDir, 'summary.json')}`,
      );
    }
  } finally {
    await terminal.close();
    await fakeServer.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
