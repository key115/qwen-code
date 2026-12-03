/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod written for Claude Code 2.1.332 in a real terminal: the band above
 * the prompt draws its maxLines, clip, sideways-scroller and Progress
 * elements, and a command runs by its alias under its own name.
 *
 * 日本語
 * Claude Code 2.1.332 向けに書かれた Mod を実際の端末で動かす。入力プロンプトの上の帯（band）領域に、
 * maxLines（最大行数）、clip（はみ出しの切り捨て）、横スクロール領域、Progress（進捗バー）の各要素が
 * 描画されること、そしてコマンドが別名（alias）で呼ばれても本来の名前で実行されることを確認する。
 */

// 【補足】このファイルの役割:
// 他ツール（Claude Code）向けに書かれた Mod がそのまま動くか（互換性）を確かめる E2E テスト。
// beforeAll で一度だけ拡張機能をインストールして CLI を起動し、2 つの it で同じセッションを使い回す。
// Mod（下の MOD 文字列。拡張機能の hooks/register.js として書き出す）は次のことを行う:
// - session.start: 起動時に /hello コマンド（別名 /hi）を登録する。
// - command.run: /hello が実行されたら 'ran <コマンド名> <引数>' を表示する。
// - ui.render（AbovePrompt）: プロンプト上の帯に Box / Text / Progress の UI 部品を並べて描画する
//   （$.ui.resolve(e) で現在のレンダラー用の部品を取得する。Ink の Box/Text に相当）。
// Mods の実装は packages/core/src/mods/ にある。

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InteractiveSession } from './interactive-session.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const renderer = pickE2eRenderer();
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

// 【補足】Mod 本体のソース（文字列）。帯に描画する 5 つの要素と、期待される見え方:
// 1. maxLines: 2 の 3 行テキスト → 2 行目まで表示、3 行目は表示されない
// 2. maxLines: 1 の 2 行テキスト → 1 行目だけ
// 3. wrap: 'clip' の長い 1 行 → 折り返さず、画面幅で切り捨て
// 4. overflowX: 'scroll' の Box 内の長い 1 行 → 横スクロール領域なので 1 行のまま
// 5. Progress（3/10）→ 「Indexing ███░░░░░░░ 30%」と表示
// テンプレートリテラル内の '\\n' は、生成される JS ソース上で '\n'（改行のエスケープ）になる。
const MOD = `export function register(on) {
  on('session.stop', ($, e, next) => next(e));
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'hello', description: 'Say hello', aliases: ['hi'] });
    return next(e);
  });
  on('command.run', { command: 'hello' }, ($, e) => ({ text: 'ran ' + e.command + ' ' + e.args }));
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box, Text, Progress } = $.ui.resolve(e);
    return Box({ flexDirection: 'column', children: [
      Text({ maxLines: 2, children: 'Band row one\\nBand row two\\nBand row three' }),
      Text({ maxLines: 1, children: 'One visible row\\nHidden extra row' }),
      Text({ wrap: 'clip', children: 'Clipped ' + 'x'.repeat(300) }),
      Box({ overflowX: 'scroll', mono: true, children: [Text({ children: 'Scrolled ' + 'y'.repeat(300) })] }),
      Progress({ label: 'Indexing', value: 3, max: 10, color: 'success' }),
    ] });
  });
}`;

describe(`A Claude Code 2.1.332 Mod in the ${renderer} terminal`, () => {
  let server: FakeOpenAIServer;
  let session: InteractiveSession;
  let scratch: string;

  // 【補足】準備（全テストで 1 回だけ）:
  // 1. 一時ディレクトリにワークスペース・QWEN_HOME・OS の HOME・拡張機能のひな形を作る。
  //    env は親の環境変数を引き継がない最小構成（cron・更新確認・サンドボックスは無効）。
  // 2. settings.json で Mods を有効化し、拡張機能（plugin.json + hooks.json + register.js）を書き出す。
  // 3. 偽の OpenAI 互換サーバーを起動し、`qwen extensions install <path> --consent` で Mod をインストールする。
  // 4. InteractiveSession で CLI を 100x40 の端末で起動し、出力が落ち着くまで待つ。
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), `qwen-mods-band-332-${renderer}-`));
    const workspace = join(scratch, 'workspace');
    const qwenHome = join(scratch, 'home');
    const plugin = join(scratch, 'band-332-mod');
    const env = {
      PATH: process.env['PATH'],
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
      HOME: join(scratch, 'os-home'),
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      QWEN_SANDBOX: 'false',
    };
    for (const directory of [
      workspace,
      qwenHome,
      env.HOME,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: { enableAutoUpdate: false, showSessionRecap: false },
      ui: { enableFollowupSuggestions: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'band-332-mod',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    writeFileSync(join(plugin, 'hooks/register.js'), MOD);
    server = await startFakeOpenAIServer(() => ({ content: 'Answer' }));
    const cli = resolveE2eCliCommand(renderer);
    execFileSync(cli, [bundle, 'extensions', 'install', plugin, '--consent'], {
      cwd: workspace,
      env,
      timeout: 60_000,
      stdio: 'pipe',
    });
    session = await InteractiveSession.start({
      cols: 100,
      rows: 40,
      cwd: workspace,
      env,
      inheritEnv: false,
      command: {
        bin: cli,
        args: [
          bundle,
          '--auth-type',
          'openai',
          '--model',
          'fixture',
          '--openai-base-url',
          server.baseUrl,
          '--openai-api-key',
          'fixture',
        ],
      },
    });
    await session.idle(1000, 20_000);
  });

  afterAll(async () => {
    await session?.close();
    await server?.close();
    if (scratch) await removeScratchDir(scratch);
  });

  // 【補足】帯の各要素が期待どおりに描画されることを確認する。line(start) は、先頭の空白を除いて
  // 指定文字列で始まる画面行を探す。clip / scroll の行は 100 列（端末幅）以内に収まり、
  // はみ出した 'xxxx' / 'yyyy' が次の行に折り返されていないことを確かめる。
  it('draws maxLines, clip, a sideways scroller and Progress in the band', async () => {
    await session.waitForScreen(
      (screen) => screen.includes('Indexing ███░░░░░░░ 30%'),
      'the band',
      30_000,
    );
    const lines = (await session.screen()).split('\n');
    const line = (start: string) =>
      lines.find((row) => row.trimStart().startsWith(start));
    expect(line('Band row one')).toBeDefined();
    expect(line('Band row two')).toBeDefined();
    expect(line('Band row three')).toBeUndefined();
    expect(line('One visible row')).toBeDefined();
    expect(lines.some((row) => row.includes('Hidden extra row'))).toBe(false);
    // Each cut Text keeps to one row within the band's columns.
    // 切り詰められた各 Text は、帯の列幅に収まる 1 行のままである。
    for (const start of ['Clipped', 'Scrolled']) {
      expect(line(start)).toBeDefined();
      expect(line(start)!.trimEnd().length).toBeLessThanOrEqual(100);
    }
    expect(lines.some((row) => row.trimStart().startsWith('xxxx'))).toBe(false);
    expect(lines.some((row) => row.trimStart().startsWith('yyyy'))).toBe(false);
  });

  // 【補足】別名 /hi で呼んでも、command.run ハンドラーには本来の名前 'hello' が渡ることを確認する。
  it('runs a command by its alias under its own name', async () => {
    await session.send('/hi there');
    await session.waitFor('ran hello there', 30_000);
  });
});
