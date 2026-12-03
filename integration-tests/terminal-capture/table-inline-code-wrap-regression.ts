#!/usr/bin/env npx tsx
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown の表のセル内にある長いインラインコード（`...`）が折り返されたとき、
// 折り返し後の続きの行にもインラインコードの色（24bit カラー ESC[38;2;R;G;Bm）が付いているかを確かめる回帰スクリプト。
// - 偽 OpenAI サーバーが、非常に長いテーブル名をインラインコードで含む表（中国語の見出し）を返す。
//   見出しの意味:「権限のあるテーブルが 1 件見つかりました」「テーブル名 / ライフサイクル / 備考」「テスト用ビュー」。
// - terminal-capture.ts で 100 桁の端末に実 CLI を表示し、PTY の生出力を解析する。
// - 合格条件: 最終画面でテーブル名が折り返されている（末尾 "244650615" だけの行がある）、かつ
//   生出力中のその末尾部分がすべて色付き（前景色が 38;2;... の状態）で出力されている。
// - QWEN_TUI_E2E_EXPECT_PASS=false にすると「失敗するはず」を期待でき、修正前のコードで不具合を再現確認できる。
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalCapture } from './terminal-capture.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';

const TERMINAL_COLS = 100;
const TERMINAL_ROWS = 32;
const TABLE_NAME =
  'deleted_t_spark_odps_sql_type_system2_test_view_more_times_expand_view_f44c82c06096_244650615';
// 【補足】テーブル名の末尾部分。100 桁では折り返されて次の行に来るので、続きの行の色を判定する目印にする。
const TABLE_NAME_SUFFIX = '244650615';
const PROMPT_TEXT = 'Render the table inline-code wrap regression fixture.';
const MARKDOWN_RESPONSE = [
  '已找到您有权限的 1 张表：',
  '',
  '| 表名 | 生命周期 | 备注 |',
  '| --- | --- | --- |',
  `| \`${TABLE_NAME}\` | N/A | 测试视图 |`,
  '',
  'REGRESSION_TABLE_DONE',
].join('\n');

type Summary = {
  repoRoot: string;
  outputDir: string;
  requestCount: number;
  rawBytes: number;
  finalScreenLines: number;
  continuationOccurrences: number;
  coloredContinuationOccurrences: number;
  uncoloredContinuationOccurrences: number;
  continuationForegrounds: Array<string | null>;
  finalScreenWrappedTableName: boolean;
  pass: boolean;
  expectedPass: boolean;
  screenshots: string[];
};

// 【補足】CLI の起動引数。会話記録を無効にし、yolo モードで偽サーバー（ダミーのキー・モデル名）に接続する。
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

// 【補足】ANSI の SGR（Select Graphic Rendition: ESC[...m）のパラメーターを解釈して、現在の前景色を更新する。
//   0（全リセット）/ 39（既定の前景色）→ 色なし
//   30〜37 / 90〜97 → 16 色の前景色
//   38;5;n → 256 色、38;2;r;g;b → 24bit カラー（後続のパラメーターを読み飛ばす）
// 背景色や太字などその他のコードは無視する。
function updateForeground(
  currentForeground: string | undefined,
  paramsText: string,
): string | undefined {
  const params =
    paramsText.length > 0
      ? paramsText.split(';').map((param) => Number(param))
      : [0];
  let foreground = currentForeground;

  for (let index = 0; index < params.length; index++) {
    const code = params[index];
    if (code === 0 || code === 39) {
      foreground = undefined;
    } else if (
      typeof code === 'number' &&
      ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))
    ) {
      foreground = String(code);
    } else if (code === 38) {
      const mode = params[index + 1];
      if (mode === 5 && Number.isFinite(params[index + 2])) {
        foreground = `38;5;${params[index + 2]}`;
        index += 2;
      } else if (
        mode === 2 &&
        Number.isFinite(params[index + 2]) &&
        Number.isFinite(params[index + 3]) &&
        Number.isFinite(params[index + 4])
      ) {
        foreground = `38;2;${params[index + 2]};${params[index + 3]};${params[index + 4]}`;
        index += 4;
      }
    }
  }

  return foreground;
}

// 【補足】生の出力を先頭から 1 文字ずつ走査し、SGR シーケンスで前景色の状態を追跡しながら、
// needle が出現した時点の前景色を順に集める（色なしは空文字列）。
// SGR 以外の CSI シーケンス（カーソル移動など）は 1 文字ずつ読み飛ばす。
function foregroundsAtOccurrences(raw: string, needle: string): string[] {
  const foregrounds: string[] = [];
  let foreground: string | undefined;
  let index = 0;

  while (index < raw.length) {
    if (raw.startsWith(needle, index)) {
      foregrounds.push(foreground ?? '');
      index += needle.length;
      continue;
    }

    if (raw[index] === '\x1b' && raw[index + 1] === '[') {
      const sgrEnd = raw.indexOf('m', index + 2);
      if (sgrEnd !== -1) {
        const paramsText = raw.slice(index + 2, sgrEnd);
        if (/^[0-9;]*$/.test(paramsText)) {
          foreground = updateForeground(foreground, paramsText);
          index = sgrEnd + 1;
          continue;
        }
        index += 1;
        continue;
      }
    }

    index += 1;
  }

  return foregrounds;
}

async function main(): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const defaultRepoRoot = resolve(scriptDir, '../..');
  const repoRoot = resolve(process.env['QWEN_TUI_E2E_REPO'] ?? defaultRepoRoot);
  const outputDir = resolve(
    process.env['QWEN_TUI_E2E_OUT'] ??
      join(tmpdir(), 'qwen-table-wrap-ansi', basename(repoRoot)),
  );
  // 【補足】既定では合格を期待する。'false' を指定したときだけ不合格を期待する（修正前の再現用）。
  const expectedPass = process.env['QWEN_TUI_E2E_EXPECT_PASS'] !== 'false';

  if (existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true });
  }
  mkdirSync(outputDir, { recursive: true });

  // 【補足】偽サーバーはどのリクエストにも同じ Markdown の表を返す。
  const fakeServer = await startFakeOpenAIServer(() => ({
    content: MARKDOWN_RESPONSE,
    usage: {
      prompt_tokens: 24,
      completion_tokens: 16,
      total_tokens: 40,
    },
  }));
  const homeDir = join(outputDir, 'home');
  mkdirSync(homeDir, { recursive: true });

  // 【補足】CLI の環境変数: 色を強制し、HOME を隔離し、同期出力・再起動・サンドボックスを無効化。
  // NO_COLOR とプロキシ関連の変数は削除し、偽サーバー（localhost）へ直接つながるようにする。
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '1',
    HOME: homeDir,
    NODE_NO_WARNINGS: '1',
    QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT: '1',
    QWEN_CODE_NO_RELAUNCH: '1',
    QWEN_SANDBOX: 'false',
    TERM: 'xterm-256color',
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
    chrome: false,
    cols: TERMINAL_COLS,
    cwd: repoRoot,
    env,
    fontSize: 14,
    outputDir,
    rows: TERMINAL_ROWS,
    theme: 'github-dark',
    title: 'table inline-code wrap regression',
  });

  const screenshots: string[] = [];
  try {
    await terminal.spawn('node', qwenArgs(fakeServer.baseUrl));
    await terminal.waitFor('Type your message', { timeout: 30000 });
    await terminal.type(PROMPT_TEXT, { delay: 12, slow: true });
    await terminal.idle(400, 4000);
    await terminal.type('\n');
    // 【補足】まずテーブル名の末尾が出るまで待ち、次に最後の目印が出て出力が 1 秒落ち着くまで待つ。
    await terminal.waitFor(TABLE_NAME_SUFFIX, { timeout: 30000 });
    await terminal.waitForAndIdle('REGRESSION_TABLE_DONE', {
      stableMs: 1000,
      timeout: 30000,
    });

    screenshots.push(await terminal.capture('table-inline-code-wrap.png'));
    screenshots.push(
      await terminal.captureFull('table-inline-code-wrap-full.png'),
    );

    const raw = terminal.getRawOutput();
    const finalScreen = await terminal.getScreenText();
    // 【補足】判定:
    //   - coloredContinuationOccurrences: 末尾部分が 24bit カラー付きで出力された回数
    //   - uncoloredContinuationOccurrences: 色なし（または 16/256 色）で出力された回数。0 でなければ不具合
    //   - finalScreenWrappedTableName: 画面上でテーブル名全体が 1 行に収まっておらず、折り返されていること
    // TUI は再描画のたびに同じ文字列を出すので、出現は複数回ありうる。
    const foregrounds = foregroundsAtOccurrences(raw, TABLE_NAME_SUFFIX);
    const coloredContinuationOccurrences = foregrounds.filter((foreground) =>
      foreground.startsWith('38;2;'),
    ).length;
    const uncoloredContinuationOccurrences =
      foregrounds.length - coloredContinuationOccurrences;
    const finalScreenWrappedTableName =
      finalScreen.includes(TABLE_NAME_SUFFIX) &&
      !finalScreen.includes(TABLE_NAME);
    const pass =
      fakeServer.requests.length > 0 &&
      finalScreenWrappedTableName &&
      foregrounds.length > 0 &&
      uncoloredContinuationOccurrences === 0;

    writeFileSync(join(outputDir, 'raw.ansi.log'), raw);
    writeFileSync(join(outputDir, 'final-screen.txt'), finalScreen);

    const summary: Summary = {
      repoRoot,
      outputDir,
      requestCount: fakeServer.requests.length,
      rawBytes: raw.length,
      finalScreenLines: finalScreen.split('\n').length,
      continuationOccurrences: foregrounds.length,
      coloredContinuationOccurrences,
      uncoloredContinuationOccurrences,
      continuationForegrounds: foregrounds.map((foreground) =>
        foreground.length > 0 ? foreground : null,
      ),
      finalScreenWrappedTableName,
      pass,
      expectedPass,
      screenshots,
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
